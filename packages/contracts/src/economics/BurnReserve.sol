// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {AccessControlDefaultAdminRules} from
    "@openzeppelin/contracts/access/extensions/AccessControlDefaultAdminRules.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IBurnReserve} from "../interfaces/IBurnReserve.sol";
import {PermanentAdmin} from "../settlement/PermanentAdmin.sol";

/// @title EdmSink — where bridged EDM goes to die
/// @notice A bridged token (OP Stack `OptimismMintableERC20`) can be burned only by the bridge,
///         so on L2 "burning" means moving the token to an address nobody can ever control.
///         This contract is that address. It has no owner, no state-changing function, no
///         fallback and no receive function: it cannot approve, transfer or burn anything, and
///         it cannot be upgraded or destroyed. Whatever EDM it holds is out of circulation for
///         good, while the matching L1 EDM stays locked in the L1 bridge.
contract EdmSink {
    /// @notice The token this sink holds.
    IERC20 public immutable token;

    constructor(IERC20 token_) {
        token = token_;
    }

    /// @notice EDM held by the sink.
    function balance() external view returns (uint256) {
        return token.balanceOf(address(this));
    }
}

/// @title BurnReserve — EDM buyback and burn
/// @notice See IBurnReserve for the rules and the accounting identities. In short: EDSD from
///         fees accumulates here; an operator takes it out in recorded buybacks and comes back
///         with EDM, which this contract destroys while recording how much EDSD it covered.
///
/// @dev Design notes.
///  - Receiving. EDSD arrives by plain transfer, so there is no hook. "Received" is derived:
///    balance + withdrawn − returned + swept. EDSD sent here by anyone, for any reason, counts
///    as received. A buyback's EDSD must come back through `cancelBuyback`; sent back by a plain
///    transfer it would be counted as newly received while the buyback stays OPEN.
///  - Destroying. `closeBuyback` first tries `burn(uint256)` on the EDM token from this contract
///    (works for an ERC20Burnable token; an OptimismMintableERC20 has no such function, its
///    burn is `burn(address,uint256)` restricted to the bridge). The result of that call is not
///    trusted: the burn counts only if this contract's balance AND the token's total supply
///    both dropped by exactly the amount. If the tokens are still here untouched, they go to
///    the sink. Any other outcome reverts.
///  - Cap. `totalEdmBurned` never exceeds BURN_CAP. The close that reaches it burns only what
///    still fits and pulls only that EDM; it covers the buyback's EDSD in the same proportion
///    (edsdAmount x edmBurned / edmBought, rounded down) and pulls the uncovered EDSD back from
///    the caller in the same call. Afterwards nothing can be opened or closed; buybacks
///    still OPEN at that moment can only be cancelled (their EDSD returned), and the admin can
///    move the reserve's EDSD to the treasury.
///  - Stray EDM. EDM sent to the reserve directly (not through a close) is not pulled by any
///    close and would sit here for ever. `burnStray`, callable by anyone, destroys it by the
///    same path as a close and counts it separately (`totalEdmBurnedStray`). It covers no EDSD.
///  - Trust: what a compromised operator can do, and no more. Nothing on-chain can force an
///    operator to come back, and there is no price oracle; the contract bounds the damage with
///    four limits set by the admin (see IBurnReserve L-1 … L-6):
///      periodCap / periodLength  EDSD that all opens together may take out in any span of
///                                `periodLength` seconds. Counted when a buyback is OPENED and
///                                never given back by closing or cancelling it, so EDSD cannot be
///                                cycled through cancel-and-reopen to keep it out for ever.
///      maxBuybackAmount          one buyback; never above periodCap. A buyback is also never
///                                below periodCap / MAX_BUYBACKS_PER_PERIOD (`minBuybackAmount`).
///      buybackWindow             deadline of a buyback; never above periodLength. Once a
///                                buyback is overdue nothing more can be opened.
///      minEdmPerEdsd             the price bound: a close must declare, and burn, at least this
///                                much EDM per EDSD taken, else it reverts. Until the admin sets
///                                it no buyback can be opened.
///    Every EDSD that leaves therefore ends in exactly one of three ways:
///      (1) covered by a close that burned EDM at no worse than the bound price in force at
///          the close;
///      (2) returned in full by a cancel (or, for the one close that reaches BURN_CAP, the part
///          of the EDSD whose EDM no longer fits under the cap is returned in the same call);
///      (3) still outstanding, i.e. kept by the operator.
///    Worst case, with the limits unchanged:
///      - by trading at a bad price: in any `periodLength` seconds the operator takes out at
///        most `periodCap` EDSD and must burn at least periodCap x minEdmPerEdsd EDM for it.
///        Its gain per period is at most periodCap x (1 − bound price / market price): the gap
///        between the admin's bound and the market, never the whole amount;
///      - by not coming back: `edsdOutstanding()` never exceeds the `periodCap` in force when
///        the latest buyback was opened (`openBuyback` checks it directly, so this also holds
///        when the admin changes window, period or cap while buybacks are open; lowering the
///        cap below what is already out does not pull anything back, it only stops new
///        opens). So it can walk away with at most
///        `periodCap`, once; after that the reserve stays closed for withdrawals until an
///        operator returns that EDSD with `cancelBuyback` or covers it with `closeBuyback`.
///    The admin (not the operator) can change the limits, including the bound for buybacks
///    already open; the admin is trusted and must be a multisig.
///  - EDSD paused. `openBuyback`, `cancelBuyback` and `sweepAfterCap` move EDSD and revert while
///    the EDSD token is paused; `closeBuyback` (except the close that reaches the cap and has
///    EDSD to return) and `burnStray` move only EDM and keep working. The deadline clock does
///    NOT stop during an EDSD pause: a buyback can become overdue while it cannot be cancelled.
///    That is accepted, and harmless to the operator, because being overdue has exactly two
///    effects: it blocks `openBuyback`, which the EDSD pause blocks anyway, and it sets the
///    `late` flag of the eventual close or cancel event. There is no penalty attached, and the
///    buyback can be resolved normally as soon as EDSD is unpaused. (Stopping the clock would
///    need the history of EDSD's pauses, which EDSD does not keep; a monitor that sees `late`
///    should compare the buyback's `dueAt` with the EDSD `Paused` / `Unpaused` events.)
///  - Pause. PAUSER_ROLE can stop `openBuyback` (no EDSD leaves); closing, cancelling, burning
///    stray EDM and sweeping stay available, so a pause never traps money outside. Only the
///    admin unpauses.
///  - Not upgradeable. The admin (two-step handover with a delay, OpenZeppelin
///    AccessControlDefaultAdminRules; it cannot be renounced or handed to the zero address)
///    grants and revokes OPERATOR_ROLE and PAUSER_ROLE with immediate effect, sets the limits,
///    unpauses and sweeps after the cap. The deployment must hold it in a multisig.
contract BurnReserve is IBurnReserve, PermanentAdmin, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice May open, close and cancel buybacks.
    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");
    /// @notice May pause (not unpause) `openBuyback`.
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");

    /// @notice EDM that can ever be burned: 500,000,000 supply − 100,000,000 floor.
    uint256 public constant BURN_CAP = 400_000_000e18;

    /// @notice Buybacks that can be OPEN at the same time.
    uint256 public constant MAX_OPEN_BUYBACKS = 8;

    /// @notice Shortest and longest deadline the admin can give a buyback.
    uint64 public constant MIN_BUYBACK_WINDOW = 1 hours;
    uint64 public constant MAX_BUYBACK_WINDOW = 90 days;

    /// @notice Shortest and longest period the admin can give the period cap.
    uint64 public constant MIN_PERIOD = 1 hours;
    uint64 public constant MAX_PERIOD = 365 days;

    /// @notice Buybacks that can be opened within one period (bounds the cost of counting them).
    uint256 public constant MAX_BUYBACKS_PER_PERIOD = 64;

    /// @notice One whole EDSD in base units: the unit `minEdmPerEdsd` is expressed per.
    uint256 public constant EDSD_UNIT = 1e6;

    /// @notice Scale of every price in this contract: a price is EDSD per 1 whole EDM, as a
    ///         fixed-point number with 18 decimals. 1 EDM bought for 0.25 EDSD → 0.25e18.
    uint256 public constant PRICE_SCALE = 1e18;

    uint8 private constant EDSD_DECIMALS = 6;
    uint8 private constant EDM_DECIMALS = 18;
    /// @dev price = edsdUnits × PRICE_FACTOR / edmUnits, with
    ///      PRICE_FACTOR = PRICE_SCALE × 10^(EDM_DECIMALS − EDSD_DECIMALS).
    uint256 private constant PRICE_FACTOR = 1e30;

    /// @inheritdoc IBurnReserve
    IERC20 public immutable edsd;
    /// @inheritdoc IBurnReserve
    IERC20 public immutable edm;
    /// @inheritdoc IBurnReserve
    address public immutable sink;

    uint256 private _totalWithdrawn;
    uint256 private _totalCovered;
    uint256 private _totalReturned;
    uint256 private _totalSwept;
    uint256 private _totalEdmBurned;
    uint256 private _totalEdmSunk;
    uint256 private _totalEdmBurnedStray;

    /// @inheritdoc IBurnReserve
    uint256 public maxBuybackAmount;
    /// @inheritdoc IBurnReserve
    uint64 public buybackWindow;
    /// @inheritdoc IBurnReserve
    uint64 public periodLength;
    /// @inheritdoc IBurnReserve
    uint256 public periodCap;
    /// @inheritdoc IBurnReserve
    uint256 public minEdmPerEdsd;

    uint256 private _buybackCount;
    mapping(uint256 id => Buyback) private _buybacks;
    /// @dev Ids of OPEN buybacks, and each one's position + 1 in that array.
    uint256[] private _openIds;
    mapping(uint256 id => uint256) private _openIndexPlusOne;

    /// @param edsd_      the EDSD token (must be a contract with 6 decimals)
    /// @param edm_       the EDM token on this chain (must be a contract with 18 decimals)
    /// @param admin      receives DEFAULT_ADMIN_ROLE (grants OPERATOR_ROLE, sweeps after the cap)
    /// @param adminDelay seconds a handover of the admin role must wait before it can be accepted
    /// @param maxBuybackAmount_ most EDSD (6 decimals) one buyback may take out; not zero, at
    ///                          most `periodCap_`
    /// @param buybackWindow_    seconds a buyback has to be closed or cancelled;
    ///                          MIN_BUYBACK_WINDOW..MAX_BUYBACK_WINDOW, at most `periodLength_`
    /// @param periodCap_        most EDSD (6 decimals) all buybacks opened within any
    ///                          `periodLength_` seconds may take out together; not zero
    /// @param periodLength_     length of that period in seconds; MIN_PERIOD..MAX_PERIOD
    /// @dev The price bound (`minEdmPerEdsd`) is NOT set here: it starts at zero, and until the
    ///      admin calls `setMinEdmPerEdsd` no buyback can be opened.
    constructor(
        address edsd_,
        address edm_,
        address admin,
        uint48 adminDelay,
        uint256 maxBuybackAmount_,
        uint64 buybackWindow_,
        uint256 periodCap_,
        uint64 periodLength_
    ) AccessControlDefaultAdminRules(adminDelay, admin) {
        // (a zero `admin` is rejected by AccessControlDefaultAdminRules)
        if (edsd_ == address(0) || edm_ == address(0)) revert ZeroAddress();
        if (edsd_ == edm_) revert InvalidRecipient(edm_);
        _checkToken(edsd_, EDSD_DECIMALS);
        _checkToken(edm_, EDM_DECIMALS);
        edsd = IERC20(edsd_);
        edm = IERC20(edm_);
        sink = address(new EdmSink(IERC20(edm_)));
        _setPeriodLimit(periodCap_, periodLength_);
        _setMaxBuybackAmount(maxBuybackAmount_);
        _setBuybackWindow(buybackWindow_);
    }

    // ─── Operator ───────────────────────────────────────────────────────────────

    /// @inheritdoc IBurnReserve
    function openBuyback(uint256 edsdAmount, address to, bytes32 ref)
        external
        onlyRole(OPERATOR_ROLE)
        nonReentrant
        whenNotPaused
        returns (uint256 id)
    {
        if (edsdAmount == 0) revert ZeroAmount();
        if (to == address(0)) revert ZeroAddress();
        if (to == address(this) || to == address(edsd)) revert InvalidRecipient(to);
        if (ref == bytes32(0)) revert ZeroReference();
        if (_totalEdmBurned == BURN_CAP) revert BurnCapReached();
        // No price bound, no buyback: a close could not be held to any price.
        if (minEdmPerEdsd == 0) revert PriceBoundNotSet();
        if (edsdAmount > maxBuybackAmount) revert BuybackTooLarge(edsdAmount, maxBuybackAmount);
        // No dust: MAX_BUYBACKS_PER_PERIOD buybacks of the smallest size already add up to the
        // period cap, so the count limit cannot be reached with less than the cap itself (an
        // operator can no longer shut the reserve for a period with 64 base units).
        uint256 cap = periodCap;
        uint256 minAmount = _minBuybackAmount(cap);
        if (edsdAmount < minAmount) revert BuybackTooSmall(edsdAmount, minAmount);
        // Nothing more leaves while any buyback is past its deadline.
        uint256 overdueId = _firstOverdue();
        if (overdueId != 0) revert BuybackOverdue(overdueId);
        if (_openIds.length >= MAX_OPEN_BUYBACKS) revert TooManyOpenBuybacks(MAX_OPEN_BUYBACKS);
        // The period cap counts every buyback OPENED in the last `periodLength` seconds, whatever
        // became of it since: closing or cancelling one gives nothing back.
        (uint256 used, uint256 opened) = _periodUsage();
        if (opened >= MAX_BUYBACKS_PER_PERIOD) revert TooManyBuybacksInPeriod(MAX_BUYBACKS_PER_PERIOD);
        if (used + edsdAmount > cap) revert PeriodCapExceeded(used, edsdAmount, cap);
        // Whatever the admin did to the limits in the meantime (a shorter period lets earlier
        // buybacks leave the count while they are still open and not overdue): the EDSD out of
        // the reserve never exceeds the cap in force when a buyback is opened.
        uint256 outstanding = _totalWithdrawn - _totalCovered - _totalReturned;
        if (outstanding + edsdAmount > cap) revert OutstandingAboveCap(outstanding, edsdAmount, cap);
        uint256 available = edsd.balanceOf(address(this));
        if (edsdAmount > available) revert InsufficientReserve(available, edsdAmount);

        id = ++_buybackCount;
        uint64 dueAt = uint64(block.timestamp) + buybackWindow;
        Buyback storage b = _buybacks[id];
        b.state = BuybackState.OPEN;
        b.to = to;
        b.openedAt = uint64(block.timestamp);
        b.dueAt = dueAt;
        b.edsdAmount = edsdAmount;
        b.ref = ref;
        _openIds.push(id);
        _openIndexPlusOne[id] = _openIds.length;
        _totalWithdrawn += edsdAmount;

        emit BuybackOpened(id, msg.sender, to, edsdAmount, ref, dueAt);

        edsd.safeTransfer(to, edsdAmount);
    }

    /// @inheritdoc IBurnReserve
    function closeBuyback(uint256 id, uint256 edmAmount, bytes32 purchaseRef)
        external
        onlyRole(OPERATOR_ROLE)
        nonReentrant
        returns (uint256 edmBurned)
    {
        Buyback storage b = _openBuyback(id);
        if (edmAmount == 0) revert ZeroAmount();
        if (purchaseRef == bytes32(0)) revert ZeroReference();
        uint256 capacity = BURN_CAP - _totalEdmBurned;
        if (capacity == 0) revert BurnCapReached();

        uint256 edsdAmount = b.edsdAmount;
        // The price bound: at least `minEdmPerEdsd` EDM for every EDSD taken out (rounded up).
        uint256 minEdm = minEdmFor(edsdAmount);
        if (edmAmount < minEdm) revert PriceAboveBound(edmAmount, minEdm);

        // Normally everything declared is burned and all the EDSD is covered. The one close that
        // reaches the cap burns only what still fits; the EDSD is then covered in the same
        // proportion and the rest must come back with this call, so that no EDSD is ever covered
        // by EDM that was not burned.
        edmBurned = edmAmount;
        uint256 edsdCovered = edsdAmount;
        uint256 edsdBack;
        if (edmAmount > capacity) {
            edmBurned = capacity;
            edsdCovered = Math.mulDiv(edsdAmount, capacity, edmAmount);
            edsdBack = edsdAmount - edsdCovered;
        }
        // The price is the purchase price: all the EDSD for all the EDM bought.
        uint256 priceE18 = impliedPrice(edsdAmount, edmAmount);
        bool late = block.timestamp > b.dueAt;

        b.state = BuybackState.CLOSED;
        b.resolvedAt = uint64(block.timestamp);
        b.edmBought = edmAmount;
        b.edmBurned = edmBurned;
        b.edsdCovered = edsdCovered;
        b.priceE18 = priceE18;
        b.resolveRef = purchaseRef;
        _removeOpen(id);
        _totalCovered += edsdCovered;
        _totalReturned += edsdBack;
        _totalEdmBurned += edmBurned;

        // Pull exactly what is burned, then destroy it. EDM that was already sitting here
        // (stray) is not part of this close: `burnStray` deals with it.
        uint256 held = edm.balanceOf(address(this));
        edm.safeTransferFrom(msg.sender, address(this), edmBurned);
        uint256 got = edm.balanceOf(address(this)) - held;
        if (got != edmBurned) revert TransferMismatch(address(edm), edmBurned, got);
        bool destroyedInSupply = _destroyHeld(edmBurned);
        if (!destroyedInSupply) _totalEdmSunk += edmBurned;

        emit BuybackClosed(
            id, msg.sender, edsdCovered, edmAmount, edmBurned, priceE18, purchaseRef, destroyedInSupply, late
        );
        if (_totalEdmBurned == BURN_CAP) {
            emit SupplyFloorReached(id, edmBurned, edmAmount - edmBurned, BURN_CAP);
        }
        if (edsdBack != 0) {
            emit BuybackRemainderReturned(id, msg.sender, edsdBack);
            _pullEdsd(edsdBack);
        }
    }

    /// @inheritdoc IBurnReserve
    function cancelBuyback(uint256 id, bytes32 reason) external onlyRole(OPERATOR_ROLE) nonReentrant {
        Buyback storage b = _openBuyback(id);
        if (reason == bytes32(0)) revert ZeroReference();

        uint256 edsdAmount = b.edsdAmount;
        bool late = block.timestamp > b.dueAt;
        b.state = BuybackState.CANCELLED;
        b.resolvedAt = uint64(block.timestamp);
        b.resolveRef = reason;
        _removeOpen(id);
        _totalReturned += edsdAmount;

        emit BuybackCancelled(id, msg.sender, edsdAmount, reason, late);

        _pullEdsd(edsdAmount);
    }

    // ─── Anyone ─────────────────────────────────────────────────────────────────

    /// @inheritdoc IBurnReserve
    function burnStray() external nonReentrant returns (uint256 edmBurned) {
        // Outside a close (and this function cannot run inside one: both are nonReentrant) the
        // reserve is not meant to hold any EDM, so its whole balance is stray.
        uint256 stray = edm.balanceOf(address(this));
        if (stray == 0) revert NothingToBurn();
        uint256 capacity = BURN_CAP - _totalEdmBurned;
        if (capacity == 0) revert BurnCapReached();

        edmBurned = stray > capacity ? capacity : stray;
        _totalEdmBurned += edmBurned;
        _totalEdmBurnedStray += edmBurned;

        bool destroyedInSupply = _destroyHeld(edmBurned);
        if (!destroyedInSupply) _totalEdmSunk += edmBurned;

        emit StrayBurned(msg.sender, edmBurned, destroyedInSupply);
        if (_totalEdmBurned == BURN_CAP) {
            emit SupplyFloorReached(0, edmBurned, stray - edmBurned, BURN_CAP);
        }
    }

    // ─── Pauser ─────────────────────────────────────────────────────────────────

    /// @inheritdoc IBurnReserve
    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    // ─── Admin ──────────────────────────────────────────────────────────────────

    /// @inheritdoc IBurnReserve
    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    /// @inheritdoc IBurnReserve
    function setMaxBuybackAmount(uint256 newMax) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _setMaxBuybackAmount(newMax);
    }

    /// @inheritdoc IBurnReserve
    function setBuybackWindow(uint64 newWindow) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _setBuybackWindow(newWindow);
    }

    /// @inheritdoc IBurnReserve
    function setPeriodLimit(uint256 newCap, uint64 newLength) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _setPeriodLimit(newCap, newLength);
    }

    /// @inheritdoc IBurnReserve
    function setMinEdmPerEdsd(uint256 newMin) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (newMin == 0) revert ZeroAmount();
        emit MinEdmPerEdsdSet(minEdmPerEdsd, newMin);
        minEdmPerEdsd = newMin;
    }

    /// @inheritdoc IBurnReserve
    function sweepAfterCap(address treasury)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
        nonReentrant
        returns (uint256 amount)
    {
        if (treasury == address(0)) revert ZeroAddress();
        if (treasury == address(this) || treasury == address(edsd)) revert InvalidRecipient(treasury);
        if (_totalEdmBurned != BURN_CAP) revert BurnCapNotReached(_totalEdmBurned, BURN_CAP);
        amount = edsd.balanceOf(address(this));
        if (amount == 0) revert NothingToSweep();

        _totalSwept += amount;
        emit SweptAfterCap(treasury, amount);

        edsd.safeTransfer(treasury, amount);
    }

    // ─── Views ──────────────────────────────────────────────────────────────────

    /// @inheritdoc IBurnReserve
    function totalEdsdReceived() external view returns (uint256) {
        // Everything that left for good or is out (withdrawn − returned, swept) plus what is here.
        return edsd.balanceOf(address(this)) + _totalWithdrawn - _totalReturned + _totalSwept;
    }

    /// @inheritdoc IBurnReserve
    function totalEdsdWithdrawn() external view returns (uint256) {
        return _totalWithdrawn;
    }

    /// @inheritdoc IBurnReserve
    function totalEdsdCovered() external view returns (uint256) {
        return _totalCovered;
    }

    /// @inheritdoc IBurnReserve
    function totalEdsdReturned() external view returns (uint256) {
        return _totalReturned;
    }

    /// @inheritdoc IBurnReserve
    function totalEdsdSwept() external view returns (uint256) {
        return _totalSwept;
    }

    /// @inheritdoc IBurnReserve
    function edsdOutstanding() external view returns (uint256) {
        return _totalWithdrawn - _totalCovered - _totalReturned;
    }

    /// @inheritdoc IBurnReserve
    function withdrawnInPeriod() external view returns (uint256 used) {
        (used,) = _periodUsage();
    }

    /// @inheritdoc IBurnReserve
    function openedInPeriod() external view returns (uint256) {
        (, uint256 opened) = _periodUsage();
        return opened;
    }

    /// @inheritdoc IBurnReserve
    function periodAllowance() external view returns (uint256) {
        uint256 cap = periodCap;
        (uint256 used, uint256 opened) = _periodUsage();
        uint256 outstanding = _totalWithdrawn - _totalCovered - _totalReturned;
        if (opened >= MAX_BUYBACKS_PER_PERIOD || used >= cap || outstanding >= cap) return 0;
        uint256 allowance = cap - (used > outstanding ? used : outstanding);
        // Less than the smallest buyback is left: nothing can be opened with it.
        return allowance < _minBuybackAmount(cap) ? 0 : allowance;
    }

    /// @inheritdoc IBurnReserve
    function minBuybackAmount() external view returns (uint256) {
        return _minBuybackAmount(periodCap);
    }

    /// @inheritdoc IBurnReserve
    function minEdmFor(uint256 edsdAmount) public view returns (uint256) {
        return Math.mulDiv(edsdAmount, minEdmPerEdsd, EDSD_UNIT, Math.Rounding.Ceil);
    }

    /// @inheritdoc IBurnReserve
    function totalEdmBurned() external view returns (uint256) {
        return _totalEdmBurned;
    }

    /// @inheritdoc IBurnReserve
    function totalEdmSunk() external view returns (uint256) {
        return _totalEdmSunk;
    }

    /// @inheritdoc IBurnReserve
    function totalEdmBurnedStray() external view returns (uint256) {
        return _totalEdmBurnedStray;
    }

    /// @inheritdoc IBurnReserve
    function totalEdmDestroyedInSupply() external view returns (uint256) {
        return _totalEdmBurned - _totalEdmSunk;
    }

    /// @inheritdoc IBurnReserve
    function remainingBurnCapacity() external view returns (uint256) {
        return BURN_CAP - _totalEdmBurned;
    }

    /// @inheritdoc IBurnReserve
    function burnCapReached() external view returns (bool) {
        return _totalEdmBurned == BURN_CAP;
    }

    /// @inheritdoc IBurnReserve
    function burnedBalance() external view returns (uint256) {
        return edm.balanceOf(sink);
    }

    /// @inheritdoc IBurnReserve
    function getBuyback(uint256 id) external view returns (Buyback memory) {
        if (_buybacks[id].state == BuybackState.NONE) revert UnknownBuyback(id);
        return _buybacks[id];
    }

    /// @inheritdoc IBurnReserve
    function buybackCount() external view returns (uint256) {
        return _buybackCount;
    }

    /// @inheritdoc IBurnReserve
    function openBuybacks() external view returns (uint256[] memory) {
        return _openIds;
    }

    /// @inheritdoc IBurnReserve
    function isOverdue(uint256 id) external view returns (bool) {
        Buyback storage b = _buybacks[id];
        if (b.state == BuybackState.NONE) revert UnknownBuyback(id);
        return b.state == BuybackState.OPEN && block.timestamp > b.dueAt;
    }

    /// @inheritdoc IBurnReserve
    function overdueBuybacks() external view returns (uint256[] memory ids) {
        uint256 n = _openIds.length;
        ids = new uint256[](n);
        uint256 found;
        for (uint256 i = 0; i < n; ++i) {
            uint256 id = _openIds[i];
            if (block.timestamp > _buybacks[id].dueAt) ids[found++] = id;
        }
        // Shrink the array to the ids found.
        assembly ("memory-safe") {
            mstore(ids, found)
        }
    }

    /// @inheritdoc IBurnReserve
    function edsdOverdue() external view returns (uint256 total) {
        uint256 n = _openIds.length;
        for (uint256 i = 0; i < n; ++i) {
            Buyback storage b = _buybacks[_openIds[i]];
            if (block.timestamp > b.dueAt) total += b.edsdAmount;
        }
    }

    /// @inheritdoc IBurnReserve
    /// @dev Full-precision multiplication: no intermediate overflow for any inputs. The result
    ///      itself fits in 256 bits whenever edsdAmount < 2^156 (about 9 × 10^40 EDSD), whatever
    ///      the EDM amount; beyond that the call reverts.
    function impliedPrice(uint256 edsdAmount, uint256 edmAmount) public pure returns (uint256) {
        if (edmAmount == 0) revert ZeroAmount();
        return Math.mulDiv(edsdAmount, PRICE_FACTOR, edmAmount);
    }

    // ─── Internals ──────────────────────────────────────────────────────────────

    function _checkToken(address token, uint8 expected) private view {
        if (token.code.length == 0) revert NotAContract(token);
        uint8 actual = IERC20Metadata(token).decimals();
        if (actual != expected) revert WrongDecimals(token, expected, actual);
    }

    /// @dev ceil(cap / MAX_BUYBACKS_PER_PERIOD): the least `x` with x × MAX_BUYBACKS_PER_PERIOD >= cap.
    function _minBuybackAmount(uint256 cap) private pure returns (uint256) {
        return Math.ceilDiv(cap, MAX_BUYBACKS_PER_PERIOD);
    }

    function _openBuyback(uint256 id) private view returns (Buyback storage b) {
        b = _buybacks[id];
        if (b.state == BuybackState.NONE) revert UnknownBuyback(id);
        if (b.state != BuybackState.OPEN) revert BuybackNotOpen(id, b.state);
    }

    function _removeOpen(uint256 id) private {
        uint256 index = _openIndexPlusOne[id] - 1;
        uint256 lastId = _openIds[_openIds.length - 1];
        if (lastId != id) {
            _openIds[index] = lastId;
            _openIndexPlusOne[lastId] = index + 1;
        }
        _openIds.pop();
        delete _openIndexPlusOne[id];
    }

    /// @dev EDSD opened in the last `periodLength` seconds (openedAt + periodLength >= now) and
    ///      how many buybacks that is. Ids are issued in time order, so the scan runs backwards
    ///      from the latest and stops at the first one that is too old. It also stops after
    ///      MAX_BUYBACKS_PER_PERIOD entries (then `opened` equals that constant and `used` is a
    ///      lower bound; `openBuyback` reverts in that case whatever the sum).
    function _periodUsage() private view returns (uint256 used, uint256 opened) {
        uint256 period = periodLength;
        for (uint256 id = _buybackCount; id != 0 && opened < MAX_BUYBACKS_PER_PERIOD; --id) {
            Buyback storage b = _buybacks[id];
            if (uint256(b.openedAt) + period < block.timestamp) break;
            used += b.edsdAmount;
            ++opened;
        }
    }

    /// @dev Take `amount` EDSD from the caller; the balance must grow by exactly that.
    function _pullEdsd(uint256 amount) private {
        uint256 before = edsd.balanceOf(address(this));
        edsd.safeTransferFrom(msg.sender, address(this), amount);
        uint256 got = edsd.balanceOf(address(this)) - before;
        if (got != amount) revert TransferMismatch(address(edsd), amount, got);
    }

    function _setPeriodLimit(uint256 newCap, uint64 newLength) private {
        if (newCap == 0) revert ZeroAmount();
        if (newLength < MIN_PERIOD || newLength > MAX_PERIOD) {
            revert InvalidPeriod(newLength, MIN_PERIOD, MAX_PERIOD);
        }
        // Keep the two relations: one buyback <= the period cap, deadline <= the period.
        if (maxBuybackAmount > newCap) revert MaxBuybackAbovePeriodCap(maxBuybackAmount, newCap);
        if (buybackWindow > newLength) revert WindowLongerThanPeriod(buybackWindow, newLength);
        emit PeriodLimitSet(periodCap, periodLength, newCap, newLength);
        periodCap = newCap;
        periodLength = newLength;
    }

    function _setMaxBuybackAmount(uint256 newMax) private {
        if (newMax == 0) revert ZeroAmount();
        if (newMax > periodCap) revert MaxBuybackAbovePeriodCap(newMax, periodCap);
        emit MaxBuybackAmountSet(maxBuybackAmount, newMax);
        maxBuybackAmount = newMax;
    }

    function _setBuybackWindow(uint64 newWindow) private {
        if (newWindow < MIN_BUYBACK_WINDOW || newWindow > MAX_BUYBACK_WINDOW) {
            revert InvalidBuybackWindow(newWindow, MIN_BUYBACK_WINDOW, MAX_BUYBACK_WINDOW);
        }
        if (newWindow > periodLength) revert WindowLongerThanPeriod(newWindow, periodLength);
        emit BuybackWindowSet(buybackWindow, newWindow);
        buybackWindow = newWindow;
    }

    /// @dev The lowest id among the OPEN buybacks that are past their deadline, or 0.
    ///      At most MAX_OPEN_BUYBACKS iterations.
    function _firstOverdue() private view returns (uint256 overdueId) {
        uint256 n = _openIds.length;
        for (uint256 i = 0; i < n; ++i) {
            uint256 id = _openIds[i];
            if (block.timestamp > _buybacks[id].dueAt && (overdueId == 0 || id < overdueId)) overdueId = id;
        }
    }

    /// @dev Destroy `amount` EDM that this contract already holds (it must hold at least that).
    /// @return destroyedInSupply true if the token's own burn removed it from the total supply,
    ///         false if it was moved to the sink.
    function _destroyHeld(uint256 amount) private returns (bool destroyedInSupply) {
        uint256 balanceBefore = edm.balanceOf(address(this));
        uint256 supplyBefore = edm.totalSupply();
        // ERC20Burnable.burn(uint256). Whether it reverts, does not exist or claims success,
        // only the balances decide what happened.
        (bool ok,) = address(edm).call(abi.encodeWithSignature("burn(uint256)", amount));
        uint256 balanceAfter = edm.balanceOf(address(this));

        if (ok && balanceAfter + amount == balanceBefore && edm.totalSupply() + amount == supplyBefore) {
            return true;
        }
        if (balanceAfter != balanceBefore) revert BurnInconsistent();
        edm.safeTransfer(sink, amount);
        return false;
    }
}
