// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @title IBurnReserve — the EDM buyback-and-burn reserve
/// @notice Spec §9, F-6 / F-7 (decided 1 Dec 2026).
///   B-1 The reserve is the `burnReserve` address of TradeSettlement: half of every protocol
///       fee arrives here as a plain EDSD transfer.
///   B-2 Periodically an operator takes EDSD out (a "buyback"), converts it off-chain, buys EDM
///       on the market, brings the EDM to L2 and burns it through `closeBuyback`, which records
///       how much EDSD the burn covered.
///   B-3 The price is the real purchase price, implied by (EDSD covered, EDM bought). There is
///       no oracle. There IS a price bound set by the admin: `minEdmPerEdsd()`, the least EDM a
///       close must bring per EDSD taken out (that is, a maximum price). A close below it reverts.
///   B-4 The EDM is destroyed on L2 (the L1 original stays locked in the L1 bridge).
///   B-5 Burning stops after `BURN_CAP` (400,000,000 EDM) in total: 500M supply − 100M floor.
///
/// Limits on the operator (who is NOT trusted beyond them):
///   L-1 One buyback takes at most `maxBuybackAmount()` EDSD (admin-set, never zero, never above
///       `periodCap()`).
///   L-2 At most MAX_OPEN_BUYBACKS buybacks are OPEN at once.
///   L-3 Every buyback has a deadline, `dueAt = openedAt + buybackWindow()` (the window in
///       force when it was opened; never longer than `periodLength()`). An OPEN buyback whose
///       deadline has passed (block.timestamp > dueAt) is OVERDUE. While ANY buyback is overdue,
///       `openBuyback` reverts with `BuybackOverdue(id)`: nothing more can be taken out until the
///       overdue one is closed or cancelled, which stays possible (and is flagged `late` in the
///       event).
///   L-4 A pauser can stop `openBuyback`. Closing, cancelling, `burnStray` and `sweepAfterCap`
///       are never stopped by the reserve's OWN pause. Only the admin unpauses. A pause of the
///       EDSD token is another matter: `cancelBuyback`, `sweepAfterCap` and a `closeBuyback`
///       that returns EDSD move EDSD and revert while EDSD is paused (BurnReserve notes, "EDSD
///       paused"); `burnStray` and the other closes move only EDM and keep working.
///   L-5 Period cap. The EDSD of all buybacks OPENED in the last `periodLength()` seconds
///       (openedAt + periodLength >= now), plus the new one, may not exceed `periodCap()`.
///       A buyback counts from the moment it is opened until it is `periodLength` old, whether
///       it is still open, closed or cancelled: cancelling and reopening does not reset anything.
///       At most MAX_BUYBACKS_PER_PERIOD buybacks can be opened within one period, and one
///       buyback is at least `minBuybackAmount()` = ceil(periodCap / MAX_BUYBACKS_PER_PERIOD)
///       (`BuybackTooSmall`): the count limit is thus reached only together with the cap itself,
///       never with dust. Independently of the period, the new buyback plus `edsdOutstanding()`
///       may not exceed `periodCap()` (`OutstandingAboveCap`).
///   L-6 Price bound. `closeBuyback` reverts with `PriceAboveBound` unless the declared EDM is at
///       least `minEdmFor(edsdAmount)` = ceil(edsdAmount × minEdmPerEdsd / 1e6), using the bound
///       in force at the close. While the bound is unset (zero, as deployed) `openBuyback`
///       reverts with `PriceBoundNotSet`. What is declared is what is burned, except on the one
///       close that reaches BURN_CAP: there only the EDM that still fits is burned, the EDSD is
///       covered in the same proportion, and the rest of the EDSD is pulled back from the caller
///       in the same call.
///
/// Worst case for a compromised operator, with unchanged limits:
///   - `edsdOutstanding()` never exceeds the `periodCap()` in force when the latest buyback was
///     opened (checked at every open, so also after the admin changed the limits; a cap lowered
///     below what is already out stops new opens, it returns nothing): that is the most it can keep by simply
///     not coming back, and it can do so once (the overdue buyback then blocks every open);
///   - in any `periodLength()` seconds it can take out at most `periodCap()` EDSD, and each EDSD
///     it does not return costs it at least `minEdmPerEdsd()` / 1e6 EDM burned: its gain is the
///     gap between the bound and the market price on at most `periodCap()` per period.
///
/// The EDSD token's own pause: `openBuyback`, `cancelBuyback` and `sweepAfterCap` transfer EDSD
/// and revert while EDSD is paused; `closeBuyback` and `burnStray` do not (they move EDM), except
/// the cap-reaching close that has EDSD to return. Deadlines keep running during an EDSD pause,
/// so a buyback may become OVERDUE while it cannot be cancelled. Being overdue only blocks
/// `openBuyback` (blocked by the pause anyway) and sets `late` in the resolving event; it carries
/// no penalty, and the buyback is resolved normally after the unpause.
///
/// Roles (OpenZeppelin AccessControl): DEFAULT_ADMIN_ROLE (one account, a multisig; two-step
/// hand-over with a delay; cannot be renounced or handed to the zero address:
/// `DefaultAdminRequired`) grants and revokes, with immediate effect, OPERATOR_ROLE
/// (`openBuyback`, `closeBuyback`, `cancelBuyback`) and PAUSER_ROLE (`pause`); it sets the limits,
/// unpauses and sweeps after the cap.
///
/// Accounting, EDSD in base units (6 decimals), EDM in base units (18 decimals). At every moment:
///   totalEdsdReceived()  == EDSD.balanceOf(reserve) + edsdOutstanding() + totalEdsdCovered() + totalEdsdSwept()
///   totalEdsdWithdrawn() == edsdOutstanding() + totalEdsdCovered() + totalEdsdReturned()
///   edsdOutstanding()    == sum of edsdAmount over OPEN buybacks
///   edsdOverdue()        == sum of edsdAmount over OVERDUE buybacks <= edsdOutstanding()
///   totalEdsdCovered()   == sum of edsdCovered over CLOSED buybacks
///   totalEdsdReturned()  == sum of edsdAmount over CANCELLED buybacks
///                           + sum of (edsdAmount − edsdCovered) over CLOSED buybacks
///   edsdCovered == edsdAmount for every CLOSED buyback except the one whose close reached the cap
///   withdrawnInPeriod()  <= periodCap()   (with unchanged limits)
///   totalEdmBurned()     == sum of edmBurned over CLOSED buybacks + totalEdmBurnedStray() <= BURN_CAP
///   totalEdmBurned()     == totalEdmSunk() + totalEdmDestroyedInSupply()
/// Stray EDM (sent to the reserve directly and destroyed by `burnStray`) counts towards the cap
/// but covers no EDSD: it is in totalEdmBurned() and totalEdmBurnedStray() and in no buyback.
interface IBurnReserve {
    enum BuybackState { NONE, OPEN, CLOSED, CANCELLED }

    /// @param state      OPEN after `openBuyback`, then CLOSED or CANCELLED, never anything else
    /// @param to         the off-ramp wallet the EDSD was sent to
    /// @param openedAt   block timestamp of `openBuyback`
    /// @param dueAt      openedAt + the buyback window at opening; OPEN after it means OVERDUE
    /// @param resolvedAt block timestamp of `closeBuyback` / `cancelBuyback` (0 while OPEN)
    /// @param edsdAmount EDSD taken out of the reserve (6 decimals)
    /// @param edmBought  EDM the operator declared as bought with that EDSD (18 decimals; 0 unless CLOSED)
    /// @param edmBurned  EDM actually destroyed; equals `edmBought` except for the one close
    ///                   that reaches the cap, where it is smaller
    /// @param priceE18   implied purchase price, see `PRICE_SCALE` (0 unless CLOSED)
    /// @param ref        the operator's reference given at opening
    /// @param resolveRef the purchase reference (CLOSED) or the reason (CANCELLED)
    /// @param edsdCovered EDSD covered by the burn (0 unless CLOSED): `edsdAmount`, except for the
    ///                   close that reaches the cap, where it is edsdAmount × edmBurned / edmBought
    ///                   (rounded down) and the rest was returned
    struct Buyback {
        BuybackState state;
        address to;
        uint64 openedAt;
        uint64 dueAt;
        uint64 resolvedAt;
        uint256 edsdAmount;
        uint256 edmBought;
        uint256 edmBurned;
        uint256 priceE18;
        bytes32 ref;
        bytes32 resolveRef;
        uint256 edsdCovered;
    }

    /// @notice EDSD left the reserve for an off-chain purchase of EDM.
    /// @param dueAt the buyback must be closed or cancelled by this time
    event BuybackOpened(
        uint256 indexed id,
        address indexed operator,
        address indexed to,
        uint256 edsdAmount,
        bytes32 ref,
        uint64 dueAt
    );

    /// @notice EDM was destroyed and the buyback's EDSD is now covered.
    /// @param edsdCovered       EDSD covered by this burn: the buyback's whole `edsdAmount`, less
    ///                          only when the cap was reached (see BuybackRemainderReturned)
    /// @param edmBought         EDM declared as bought with the buyback's whole `edsdAmount`
    /// @param edmBurned         EDM destroyed by this call (< edmBought only when the cap was reached)
    /// @param priceE18          buyback's edsdAmount / edmBought as EDSD per 1 EDM, scaled by 1e18
    /// @param destroyedInSupply true: the token's own `burn` reduced its total supply;
    ///                          false: the EDM was moved to the sink
    /// @param late              true: the buyback was OVERDUE when it was closed
    event BuybackClosed(
        uint256 indexed id,
        address indexed operator,
        uint256 edsdCovered,
        uint256 edmBought,
        uint256 edmBurned,
        uint256 priceE18,
        bytes32 purchaseRef,
        bool destroyedInSupply,
        bool late
    );

    /// @notice The buyback's EDSD came back into the reserve; nothing was burned.
    /// @param late true: the buyback was OVERDUE when it was cancelled
    event BuybackCancelled(
        uint256 indexed id, address indexed operator, uint256 edsdAmount, bytes32 reason, bool late
    );

    /// @notice Cumulative burned EDM reached `BURN_CAP`; no EDM will be burned any more.
    /// @param id        the buyback whose close reached the cap; 0 when `burnStray` reached it
    /// @param edmBurned EDM burned by that call
    /// @param edmLeft   EDM of that call that was NOT burned: it stays with the caller (close)
    ///                  or in the reserve, for good (stray)
    event SupplyFloorReached(uint256 indexed id, uint256 edmBurned, uint256 edmLeft, uint256 totalEdmBurned);

    /// @notice EDM that had been sent to the reserve directly was destroyed. It covers no EDSD.
    event StrayBurned(address indexed caller, uint256 edmBurned, bool destroyedInSupply);

    /// @notice The close that reached the cap could burn only part of the EDM; the EDSD that
    ///         part did not cover came back into the reserve from the caller, in the same call.
    event BuybackRemainderReturned(uint256 indexed id, address indexed operator, uint256 edsdReturned);

    event MaxBuybackAmountSet(uint256 previous, uint256 current);
    event BuybackWindowSet(uint64 previous, uint64 current);
    event PeriodLimitSet(uint256 previousCap, uint64 previousLength, uint256 currentCap, uint64 currentLength);
    /// @param current least EDM base units (18 decimals) per one whole EDSD (1e6 base units)
    event MinEdmPerEdsdSet(uint256 previous, uint256 current);

    /// @notice After the cap, the reserve's EDSD was moved to the treasury.
    event SweptAfterCap(address indexed treasury, uint256 edsdAmount);

    error ZeroAddress();
    error ZeroAmount();
    error ZeroReference();
    error NotAContract(address account);
    error WrongDecimals(address token, uint8 expected, uint8 actual);
    error InvalidRecipient(address account);
    error InsufficientReserve(uint256 available, uint256 needed);
    error TooManyOpenBuybacks(uint256 limit);
    /// @dev `openBuyback` asked for more than `maxBuybackAmount()`.
    error BuybackTooLarge(uint256 edsdAmount, uint256 max);
    /// @dev `openBuyback` asked for less than `minBuybackAmount()`.
    error BuybackTooSmall(uint256 edsdAmount, uint256 min);
    /// @dev `openBuyback` is blocked: buyback `id` (the lowest overdue id) is past its deadline.
    error BuybackOverdue(uint256 id);
    error InvalidBuybackWindow(uint256 window, uint256 min, uint256 max);
    error InvalidPeriod(uint256 period, uint256 min, uint256 max);
    /// @dev `maxBuybackAmount` would be above `periodCap` (raise the cap first, or lower the maximum first).
    error MaxBuybackAbovePeriodCap(uint256 maxBuybackAmount, uint256 periodCap);
    /// @dev `buybackWindow` would be longer than `periodLength`.
    error WindowLongerThanPeriod(uint256 window, uint256 period);
    /// @dev `openBuyback`: the admin has not set `minEdmPerEdsd` yet.
    error PriceBoundNotSet();
    /// @dev `openBuyback`: `used` EDSD was already opened in the current period; `requested` more
    ///      would pass `cap`.
    error PeriodCapExceeded(uint256 used, uint256 requested, uint256 cap);
    /// @dev `openBuyback`: `outstanding` EDSD is out in OPEN buybacks; `requested` more would
    ///      pass `cap` (possible only after the admin shortened the period or lowered the cap
    ///      while buybacks were open; otherwise PeriodCapExceeded comes first).
    error OutstandingAboveCap(uint256 outstanding, uint256 requested, uint256 cap);
    /// @dev `openBuyback`: MAX_BUYBACKS_PER_PERIOD buybacks were already opened in the current period.
    error TooManyBuybacksInPeriod(uint256 limit);
    /// @dev `closeBuyback`: the declared EDM is below the price bound for this buyback's EDSD.
    error PriceAboveBound(uint256 edmAmount, uint256 minEdm);
    /// @dev `burnStray` found no EDM in the reserve.
    error NothingToBurn();
    error UnknownBuyback(uint256 id);
    error BuybackNotOpen(uint256 id, BuybackState state);
    /// @dev Burning is over: `openBuyback` and `closeBuyback` revert with this once the cap is reached.
    error BurnCapReached();
    error BurnCapNotReached(uint256 totalEdmBurned, uint256 cap);
    error NothingToSweep();
    /// @dev A token transfer did not change this contract's balance by the expected amount.
    error TransferMismatch(address token, uint256 expected, uint256 actual);
    /// @dev The EDM token's `burn` left the reserve in a state that is neither "burned" nor "untouched".
    error BurnInconsistent();

    // ─── Operator ───────────────────────────────────────────────────────────────

    /// @notice Take `edsdAmount` EDSD out of the reserve to buy EDM off-chain.
    /// @dev OPERATOR_ROLE. Reverts with the first of these that applies (after the role check and
    ///      the reentrancy guard): this contract is paused (EnforcedPause); the amount is zero
    ///      (ZeroAmount); the recipient is zero (ZeroAddress), this contract or the EDSD token
    ///      (InvalidRecipient); the reference is zero (ZeroReference); the cap is reached
    ///      (BurnCapReached); no price bound is set (PriceBoundNotSet); the amount exceeds
    ///      `maxBuybackAmount()` (BuybackTooLarge) or is below `minBuybackAmount()`
    ///      (BuybackTooSmall); any buyback is overdue (BuybackOverdue);
    ///      MAX_OPEN_BUYBACKS are open (TooManyOpenBuybacks); MAX_BUYBACKS_PER_PERIOD were opened
    ///      in the current period (TooManyBuybacksInPeriod); the period cap would be exceeded
    ///      (PeriodCapExceeded); the EDSD of the OPEN buybacks plus the amount would exceed the
    ///      period cap (OutstandingAboveCap); the reserve holds less than the amount
    ///      (InsufficientReserve);
    ///      and last, the EDSD transfer itself (e.g. EDSD is paused).
    ///      Records `dueAt = block.timestamp + buybackWindow()`.
    /// @param to  the off-ramp wallet that will redeem the EDSD
    /// @param ref non-zero reference of the operation (e.g. hash of the internal ticket)
    /// @return id the new buyback's id (ids start at 1)
    function openBuyback(uint256 edsdAmount, address to, bytes32 ref) external returns (uint256 id);

    /// @notice Burn the EDM bought with an OPEN buyback's EDSD and mark it CLOSED.
    /// @dev The caller must have approved this contract for `edmAmount` EDM (or the part of it
    ///      that still fits under the cap). Only what is burned is pulled.
    ///      Reverts with PriceAboveBound if `edmAmount < minEdmFor(buyback.edsdAmount)`.
    ///      If `edmAmount` exceeds the remaining burn capacity, only the capacity is burned, the
    ///      EDSD is covered pro rata and the caller must also have approved this contract for the
    ///      uncovered EDSD, which is pulled back (BuybackRemainderReturned).
    ///      Not affected by a pause of this contract; allowed after the deadline (the event says `late`).
    /// @param edmAmount   EDM bought with the buyback's whole `edsdAmount`
    /// @param purchaseRef non-zero reference of the purchase (e.g. hash of the trade confirmations)
    /// @return edmBurned  EDM destroyed by this call
    function closeBuyback(uint256 id, uint256 edmAmount, bytes32 purchaseRef) external returns (uint256 edmBurned);

    /// @notice Return an OPEN buyback's whole `edsdAmount` to the reserve and mark it CANCELLED.
    /// @dev The caller must have approved this contract for that EDSD. No partial cancel.
    ///      Not affected by a pause of this contract; allowed after the deadline (the event says
    ///      `late`). Reverts while the EDSD token is paused (its transfer fails): see the note on
    ///      the EDSD pause at the top.
    function cancelBuyback(uint256 id, bytes32 reason) external;

    // ─── Anyone ─────────────────────────────────────────────────────────────────

    /// @notice Destroy the EDM that sits in the reserve outside a close (sent here directly, by
    ///         mistake or on purpose). Callable by anyone, paused or not.
    /// @dev Same path as a close: the token's own burn if it really reduces the supply,
    ///      otherwise the sink. Counts in `totalEdmBurned()` and `totalEdmBurnedStray()`; covers
    ///      no EDSD and belongs to no buyback. Respects the cap: burns at most the remaining
    ///      capacity (what does not fit stays in the reserve for good), reverts with
    ///      BurnCapReached once the cap is reached and with NothingToBurn when there is no EDM.
    ///      If this burn reaches the cap it emits SupplyFloorReached with id 0.
    /// @return edmBurned EDM destroyed by this call
    function burnStray() external returns (uint256 edmBurned);

    // ─── Pauser ─────────────────────────────────────────────────────────────────

    /// @notice Stop `openBuyback`. PAUSER_ROLE. Nothing else is affected.
    function pause() external;

    // ─── Admin ──────────────────────────────────────────────────────────────────

    /// @notice Let `openBuyback` work again. DEFAULT_ADMIN_ROLE.
    function unpause() external;

    /// @notice Set the most EDSD (6 decimals) one buyback may take out. DEFAULT_ADMIN_ROLE.
    /// @dev Reverts with ZeroAmount for 0: the admin must choose a bound; and with
    ///      MaxBuybackAbovePeriodCap above `periodCap()`. Buybacks already open are not affected.
    function setMaxBuybackAmount(uint256 newMax) external;

    /// @notice Set the time, in seconds, a buyback has to be closed or cancelled. DEFAULT_ADMIN_ROLE.
    /// @dev MIN_BUYBACK_WINDOW (1 hour) to MAX_BUYBACK_WINDOW (90 days), else InvalidBuybackWindow.
    ///      WindowLongerThanPeriod above `periodLength()`.
    ///      Applies to buybacks opened afterwards; the deadline of an open one does not move.
    function setBuybackWindow(uint64 newWindow) external;

    /// @notice Set the period cap: at most `newCap` EDSD (6 decimals) opened within any
    ///         `newLength` seconds. DEFAULT_ADMIN_ROLE.
    /// @dev Reverts with ZeroAmount for a zero cap; InvalidPeriod outside MIN_PERIOD (1 hour) to
    ///      MAX_PERIOD (365 days); MaxBuybackAbovePeriodCap if `newCap < maxBuybackAmount()`;
    ///      WindowLongerThanPeriod if `newLength < buybackWindow()`. Takes effect at once and
    ///      looks back: buybacks already opened count against the new limit.
    function setPeriodLimit(uint256 newCap, uint64 newLength) external;

    /// @notice Set the price bound: the least EDM, in base units (18 decimals), a close must
    ///         declare per one whole EDSD (1e6 base units) taken out. DEFAULT_ADMIN_ROLE.
    ///         Example: EDM may cost at most 0.25 EDSD → at least 4 EDM per EDSD → 4e18.
    /// @dev Reverts with ZeroAmount for 0 (the bound cannot be removed once set). Applies to every
    ///      close from now on, including buybacks already open.
    function setMinEdmPerEdsd(uint256 newMin) external;

    /// @notice Once the cap is reached, move all EDSD held by the reserve to `treasury`.
    /// @return amount EDSD moved
    function sweepAfterCap(address treasury) external returns (uint256 amount);

    // ─── Views ──────────────────────────────────────────────────────────────────

    /// @notice All EDSD that ever entered the reserve other than as a return of its own money:
    ///         neither a cancelled buyback's return nor the uncovered part returned by the close
    ///         that reaches BURN_CAP counts (both are in `totalEdsdReturned`). Computed as
    ///         balance + withdrawn − returned + swept.
    function totalEdsdReceived() external view returns (uint256);

    /// @notice All EDSD ever taken out by `openBuyback` (including buybacks cancelled later).
    function totalEdsdWithdrawn() external view returns (uint256);

    /// @notice EDSD covered by CLOSED buybacks: fee money that has been turned into burned EDM.
    function totalEdsdCovered() external view returns (uint256);

    /// @notice EDSD that came back: CANCELLED buybacks, plus the uncovered part of the close that
    ///         reached the cap (it is back in the reserve, or was withdrawn again).
    function totalEdsdReturned() external view returns (uint256);

    /// @notice EDSD moved to the treasury by `sweepAfterCap`.
    function totalEdsdSwept() external view returns (uint256);

    /// @notice EDSD of OPEN buybacks: taken out, neither covered by a burn nor returned.
    function edsdOutstanding() external view returns (uint256);

    /// @notice Most EDSD one buyback may take out.
    function maxBuybackAmount() external view returns (uint256);

    /// @notice Seconds a newly opened buyback has before it is overdue.
    function buybackWindow() external view returns (uint64);

    /// @notice Most EDSD that may be opened within any `periodLength()` seconds.
    function periodCap() external view returns (uint256);

    /// @notice Length, in seconds, of the period `periodCap()` applies to.
    function periodLength() external view returns (uint64);

    /// @notice The price bound: least EDM base units per one whole EDSD; 0 = not set yet (no
    ///         buyback can be opened).
    function minEdmPerEdsd() external view returns (uint256);

    /// @notice EDSD of the buybacks opened in the last `periodLength()` seconds, whatever their
    ///         state now. (If MAX_BUYBACKS_PER_PERIOD or more were opened in that time, which
    ///         can only follow a lengthening of the period, the sum covers the latest
    ///         MAX_BUYBACKS_PER_PERIOD of them.)
    function withdrawnInPeriod() external view returns (uint256);

    /// @notice Number of buybacks opened in the last `periodLength()` seconds, whatever their
    ///         state now; counting stops at MAX_BUYBACKS_PER_PERIOD (the value at which
    ///         `openBuyback` reverts with `TooManyBuybacksInPeriod`).
    function openedInPeriod() external view returns (uint256);

    /// @notice The most EDSD one `openBuyback` could take now as far as the period rules go:
    ///         periodCap − max(withdrawnInPeriod, edsdOutstanding). It is 0 when that difference
    ///         is zero or negative, when it is below `minBuybackAmount()` (nothing that small can
    ///         be opened), and when MAX_BUYBACKS_PER_PERIOD buybacks were already opened in the
    ///         current period. That last case is rare since buybacks have a minimum size: 64
    ///         buybacks of at least periodCap / 64 each use up the cap anyway, so the count binds
    ///         before the sum only for buybacks opened under a SMALLER cap that the admin raised
    ///         since, or when the admin lengthened the period so that more than 64 earlier
    ///         buybacks fall into it. A non-zero answer is exact for these rules: an
    ///         `openBuyback` of any amount from `minBuybackAmount()` up to it passes them. The
    ///         other conditions are not looked at here: `maxBuybackAmount()`, the pause, the
    ///         price bound being set, an overdue buyback, MAX_OPEN_BUYBACKS, the burn cap and the
    ///         reserve's EDSD balance.
    function periodAllowance() external view returns (uint256);

    /// @notice Least EDSD one buyback may take out: ceil(periodCap / MAX_BUYBACKS_PER_PERIOD).
    ///         It follows `periodCap` (the deployment requires nothing of `maxBuybackAmount`
    ///         against it; an admin who sets `maxBuybackAmount` below it closes the reserve).
    function minBuybackAmount() external view returns (uint256);

    /// @notice Least EDM a close must declare for `edsdAmount` EDSD under the current bound:
    ///         ceil(edsdAmount × minEdmPerEdsd / 1e6).
    function minEdmFor(uint256 edsdAmount) external view returns (uint256);

    /// @notice True when buyback `id` is OPEN and past its deadline (block.timestamp > dueAt).
    ///         False for a closed or cancelled one. Reverts for an id that was never issued.
    function isOverdue(uint256 id) external view returns (bool);

    /// @notice Ids of the OVERDUE buybacks (at most MAX_OPEN_BUYBACKS, in no particular order).
    ///         While this is not empty `openBuyback` reverts.
    function overdueBuybacks() external view returns (uint256[] memory);

    /// @notice EDSD of OVERDUE buybacks: the part of `edsdOutstanding()` that is late.
    function edsdOverdue() external view returns (uint256);

    /// @notice EDM destroyed through this contract, by either method, closes and stray together.
    function totalEdmBurned() external view returns (uint256);

    /// @notice Part of `totalEdmBurned` destroyed by `burnStray` (it covered no EDSD).
    function totalEdmBurnedStray() external view returns (uint256);

    /// @notice Part of `totalEdmBurned` that was moved to the sink.
    function totalEdmSunk() external view returns (uint256);

    /// @notice Part of `totalEdmBurned` that was removed from the token's total supply.
    function totalEdmDestroyedInSupply() external view returns (uint256);

    /// @notice EDM that can still be burned before the supply floor: BURN_CAP − totalEdmBurned.
    function remainingBurnCapacity() external view returns (uint256);

    /// @notice True once `totalEdmBurned() == BURN_CAP`.
    function burnCapReached() external view returns (bool);

    /// @notice EDM held by the sink: `EDM.balanceOf(sink)`. At least `totalEdmSunk()`; larger
    ///         only if somebody sent EDM to the sink directly.
    function burnedBalance() external view returns (uint256);

    /// @notice The record of buyback `id`. Reverts for an id that was never issued.
    function getBuyback(uint256 id) external view returns (Buyback memory);

    /// @notice Number of buybacks ever opened; ids are 1..buybackCount().
    function buybackCount() external view returns (uint256);

    /// @notice Ids of the buybacks that are OPEN now (at most MAX_OPEN_BUYBACKS, in no particular order).
    function openBuybacks() external view returns (uint256[] memory);

    /// @notice The implied price for a pair of amounts: EDSD per 1 EDM scaled by PRICE_SCALE,
    ///         i.e. `edsdAmount × 1e30 / edmAmount`, rounded down. Reverts if `edmAmount` is 0.
    function impliedPrice(uint256 edsdAmount, uint256 edmAmount) external pure returns (uint256);

    // ─── Constants and immutables ───────────────────────────────────────────────
    function OPERATOR_ROLE() external view returns (bytes32);
    function PAUSER_ROLE() external view returns (bytes32);
    /// @notice EDM that can ever be burned: 400,000,000e18.
    function BURN_CAP() external view returns (uint256);
    /// @notice Buybacks that can be OPEN at the same time (8).
    function MAX_OPEN_BUYBACKS() external view returns (uint256);
    /// @notice Buybacks that can be opened within one period (64).
    function MAX_BUYBACKS_PER_PERIOD() external view returns (uint256);
    function MIN_BUYBACK_WINDOW() external view returns (uint64);
    function MAX_BUYBACK_WINDOW() external view returns (uint64);
    function MIN_PERIOD() external view returns (uint64);
    function MAX_PERIOD() external view returns (uint64);
    /// @notice One whole EDSD in base units (1e6).
    function EDSD_UNIT() external view returns (uint256);
    /// @notice Scale of `priceE18` (1e18).
    function PRICE_SCALE() external view returns (uint256);
    /// @notice The settlement dollar the reserve accumulates (6 decimals).
    function edsd() external view returns (IERC20);
    /// @notice The EDM token on this chain (18 decimals).
    function edm() external view returns (IERC20);
    /// @notice The contract, deployed by the reserve, that holds EDM which could not be burned in
    ///         supply. It has no function that moves tokens.
    function sink() external view returns (address);
}
