// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

/// @title IBurnReserve — the EDM buyback-and-burn reserve
/// @notice Spec §9, F-6 / F-7 (decided 1 Dec 2026).
///   B-1 The reserve is the `burnReserve` address of TradeSettlement: half of every protocol
///       fee arrives here as a plain EDSD transfer.
///   B-2 Periodically an operator takes EDSD out (a "buyback"), converts it off-chain, buys EDM
///       on the market, brings the EDM to L2 and burns it through `closeBuyback`, which records
///       how much EDSD the burn covered.
///   B-3 The price is the real purchase price, implied by (EDSD covered, EDM bought). There is
///       no oracle and no price floor.
///   B-4 The EDM is destroyed on L2 (the L1 original stays locked in the L1 bridge).
///   B-5 Burning stops after `BURN_CAP` (400,000,000 EDM) in total: 500M supply − 100M floor.
///
/// Limits on the operator (who is trusted to come back with EDM):
///   L-1 One buyback takes at most `maxBuybackAmount()` EDSD (admin-set, never zero).
///   L-2 At most MAX_OPEN_BUYBACKS buybacks are OPEN at once, so at most
///       MAX_OPEN_BUYBACKS x maxBuybackAmount() is ever outstanding (with the bound in force
///       when each was opened).
///   L-3 Every buyback has a deadline, `dueAt = openedAt + buybackWindow()` (the window in
///       force when it was opened). An OPEN buyback whose deadline has passed
///       (block.timestamp > dueAt) is OVERDUE. While ANY buyback is overdue, `openBuyback`
///       reverts with `BuybackOverdue(id)`: nothing more can be taken out until the overdue
///       one is closed or cancelled, which stays possible (and is flagged `late` in the event).
///   L-4 A pauser can stop `openBuyback`. Closing, cancelling, `burnStray` and `sweepAfterCap`
///       are never paused. Only the admin unpauses.
///
/// Accounting, EDSD in base units (6 decimals), EDM in base units (18 decimals). At every moment:
///   totalEdsdReceived()  == EDSD.balanceOf(reserve) + edsdOutstanding() + totalEdsdCovered() + totalEdsdSwept()
///   totalEdsdWithdrawn() == edsdOutstanding() + totalEdsdCovered() + totalEdsdReturned()
///   edsdOutstanding()    == sum of edsdAmount over OPEN buybacks
///   edsdOverdue()        == sum of edsdAmount over OVERDUE buybacks <= edsdOutstanding()
///   totalEdsdCovered()   == sum of edsdAmount over CLOSED buybacks
///   totalEdsdReturned()  == sum of edsdAmount over CANCELLED buybacks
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
    /// @param edmBought         EDM declared as bought with `edsdAmount`
    /// @param edmBurned         EDM destroyed by this call (< edmBought only when the cap was reached)
    /// @param priceE18          edsdAmount / edmBought as EDSD per 1 EDM, scaled by 1e18
    /// @param destroyedInSupply true: the token's own `burn` reduced its total supply;
    ///                          false: the EDM was moved to the sink
    /// @param late              true: the buyback was OVERDUE when it was closed
    event BuybackClosed(
        uint256 indexed id,
        address indexed operator,
        uint256 edsdAmount,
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

    event MaxBuybackAmountSet(uint256 previous, uint256 current);
    event BuybackWindowSet(uint64 previous, uint64 current);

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
    /// @dev `openBuyback` is blocked: buyback `id` (the lowest overdue id) is past its deadline.
    error BuybackOverdue(uint256 id);
    error InvalidBuybackWindow(uint256 window, uint256 min, uint256 max);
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
    /// @dev OPERATOR_ROLE. Reverts, in this order, when: paused (EnforcedPause); the amount, the
    ///      recipient or the reference is invalid; the cap is reached (BurnCapReached); the
    ///      amount exceeds `maxBuybackAmount()` (BuybackTooLarge); any buyback is overdue
    ///      (BuybackOverdue); MAX_OPEN_BUYBACKS are open (TooManyOpenBuybacks); the reserve
    ///      holds less than the amount (InsufficientReserve).
    ///      Records `dueAt = block.timestamp + buybackWindow()`.
    /// @param to  the off-ramp wallet that will redeem the EDSD
    /// @param ref non-zero reference of the operation (e.g. hash of the internal ticket)
    /// @return id the new buyback's id (ids start at 1)
    function openBuyback(uint256 edsdAmount, address to, bytes32 ref) external returns (uint256 id);

    /// @notice Burn the EDM bought with an OPEN buyback's EDSD and mark it CLOSED.
    /// @dev The caller must have approved this contract for `edmAmount` EDM (or the part of it
    ///      that still fits under the cap). Only what is burned is pulled.
    ///      Not affected by a pause; allowed after the deadline (the event says `late`).
    /// @param edmAmount   EDM bought with the buyback's whole `edsdAmount`
    /// @param purchaseRef non-zero reference of the purchase (e.g. hash of the trade confirmations)
    /// @return edmBurned  EDM destroyed by this call
    function closeBuyback(uint256 id, uint256 edmAmount, bytes32 purchaseRef) external returns (uint256 edmBurned);

    /// @notice Return an OPEN buyback's whole `edsdAmount` to the reserve and mark it CANCELLED.
    /// @dev The caller must have approved this contract for that EDSD. No partial cancel.
    ///      Not affected by a pause; allowed after the deadline (the event says `late`).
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
    /// @dev Reverts with ZeroAmount for 0: the admin must choose a bound. Buybacks already open
    ///      are not affected.
    function setMaxBuybackAmount(uint256 newMax) external;

    /// @notice Set the time, in seconds, a buyback has to be closed or cancelled. DEFAULT_ADMIN_ROLE.
    /// @dev MIN_BUYBACK_WINDOW (1 hour) to MAX_BUYBACK_WINDOW (90 days), else InvalidBuybackWindow.
    ///      Applies to buybacks opened afterwards; the deadline of an open one does not move.
    function setBuybackWindow(uint64 newWindow) external;

    /// @notice Once the cap is reached, move all EDSD held by the reserve to `treasury`.
    /// @return amount EDSD moved
    function sweepAfterCap(address treasury) external returns (uint256 amount);

    // ─── Views ──────────────────────────────────────────────────────────────────

    /// @notice All EDSD that ever entered the reserve other than as a cancelled buyback's return.
    function totalEdsdReceived() external view returns (uint256);

    /// @notice All EDSD ever taken out by `openBuyback` (including buybacks cancelled later).
    function totalEdsdWithdrawn() external view returns (uint256);

    /// @notice EDSD of CLOSED buybacks: fee money that has been turned into burned EDM.
    function totalEdsdCovered() external view returns (uint256);

    /// @notice EDSD of CANCELLED buybacks (it is back in the reserve, or was withdrawn again).
    function totalEdsdReturned() external view returns (uint256);

    /// @notice EDSD moved to the treasury by `sweepAfterCap`.
    function totalEdsdSwept() external view returns (uint256);

    /// @notice EDSD of OPEN buybacks: taken out, neither covered by a burn nor returned.
    function edsdOutstanding() external view returns (uint256);

    /// @notice Most EDSD one buyback may take out.
    function maxBuybackAmount() external view returns (uint256);

    /// @notice Seconds a newly opened buyback has before it is overdue.
    function buybackWindow() external view returns (uint64);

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
}
