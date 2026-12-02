// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {AccessControlDefaultAdminRules} from
    "@openzeppelin/contracts/access/extensions/AccessControlDefaultAdminRules.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {PoVTypes} from "../libraries/PoVTypes.sol";
import {IPoVGate} from "../interfaces/IPoVGate.sol";
import {IPoVRegistry} from "../interfaces/IPoVRegistry.sol";
import {IEDSD} from "../interfaces/IEDSD.sol";
import {IFeeRouter} from "../interfaces/IFeeRouter.sol";
import {ITradeSettlement} from "../interfaces/ITradeSettlement.sol";
import {PermanentAdmin} from "./PermanentAdmin.sol";

/// @dev The part of the gate, outside IPoVGate, this contract relies on to find the registry.
interface IPoVGateRegistryView {
    function registry() external view returns (address);
}

/// @title TradeSettlement — milestone escrow for purchase orders (spec §7)
/// @notice See ITradeSettlement. An order is funded once, as locked EDSD in the supplier's
///         wallet, one lock per milestone. The only way a lock is released is `settle`, which
///         asks the PoV gate to verify a claim this contract builds itself from stored order
///         data: the submitter supplies only the evidence hash, the fact hash and the
///         attestations, never the application, the subject or the schema.
///
///         Trust: the gate, EDSD and the fee router are fixed at deployment. The operator can
///         create, fund, freeze and cancel, but cannot release a tranche: that needs a PASS.
///
///         Fees are fixed at funding. `fundOrder` copies the fee terms in force for the order's
///         corridor — the rate, the cumulative cap, and each milestone's per-tranche cap — from
///         the fee router into the order. `settle` computes the fee from that copy with the
///         router's pure `computeFee` (one implementation of the arithmetic) and never reads the
///         router's configuration again, so a later change of the fee by the router's admin
///         reaches only orders funded after it.
///
///         Administration (decision D-17: multisig + pause, no upgradeability). One default
///         admin, handed over in two steps with a delay (OpenZeppelin
///         AccessControlDefaultAdminRules); it cannot be renounced or handed to the zero address
///         (PermanentAdmin). The default admin grants and revokes OPERATOR_ROLE and PAUSER_ROLE
///         with immediate effect (the delay covers only the hand-over of the admin role), sets
///         the two fee recipients and unpauses: the deployment must hold it in a multisig.
///         PAUSER_ROLE can pause; only the default admin can
///         unpause. While paused `createOrder`, `fundOrder` and `settle` revert; `cancelMilestone`,
///         `cancelOrder` and `setFrozen` stay available so the operator can unwind.
/// @dev Not upgradeable. `settle` is guarded against reentrancy and
///      writes all of its own state before it asks EDSD to move anything.
///
///      Storage is laid out for the cost of `settle`: an order's supplier, status, counters and
///      fee terms share one slot; a milestone's tranche and its per-tranche fee cap share one slot; a settled milestone keeps only what cannot be derived (record, receipt id,
///      fee and, packed with its status, treasury share and time); a receipt is stored as a pointer to its milestone and
///      `getReceipt` rebuilds the public `Receipt` from the order, the milestone and the gate's
///      record (for `povHash`). Every value so rebuilt is fixed for ever once the milestone settled.
contract TradeSettlement is ITradeSettlement, PermanentAdmin, Pausable, ReentrancyGuard {
    // ─── Roles ──────────────────────────────────────────────────────────────────
    /// @notice May create, fund, freeze and cancel orders and milestones. Granted and revoked by
    ///         the default admin.
    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");
    /// @notice May call `pause` (a fast "guardian" key). Cannot unpause. Granted and revoked by
    ///         the default admin.
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");

    // ─── Constants ──────────────────────────────────────────────────────────────
    /// @inheritdoc ITradeSettlement
    uint256 public constant MAX_MILESTONES = 32;
    uint256 private constant BPS = 10_000;
    /// @dev The OP Stack predeploy range on L2 (L2StandardBridge, L2CrossDomainMessenger,
    ///      L2ToL1MessagePasser, fee vaults, …): 0x4200…0000 to 0x4200…07ff.
    uint160 private constant PREDEPLOY_FIRST = uint160(0x4200000000000000000000000000000000000000);
    uint160 private constant PREDEPLOY_LAST = PREDEPLOY_FIRST + 0x7ff;

    // ─── Immutables ─────────────────────────────────────────────────────────────
    /// @inheritdoc ITradeSettlement
    address public immutable gate;
    /// @inheritdoc ITradeSettlement
    address public immutable edsd;
    /// @inheritdoc ITradeSettlement
    address public immutable feeRouter;
    /// @inheritdoc ITradeSettlement
    bytes32 public immutable appId;
    /// @inheritdoc ITradeSettlement
    address public immutable registry;
    /// @dev Fee code charged on every milestone release, read once from the fee router.
    bytes32 private immutable _feeCode;

    // ─── State ──────────────────────────────────────────────────────────────────
    /// @inheritdoc ITradeSettlement
    address public treasury;
    /// @inheritdoc ITradeSettlement
    address public burnReserve;
    /// @inheritdoc ITradeSettlement
    uint256 public receiptCount;
    /// @inheritdoc ITradeSettlement
    uint256 public orderCount;

    /// @dev An order as stored (`getOrder` returns the public `Order`).
    struct OrderData {
        // slot 0
        address supplier;
        OrderStatus status;      // NONE ⇔ the order does not exist
        uint16 milestoneCount;
        uint16 openCount;        // milestones still PENDING
        uint16 settledCount;     // milestones SETTLED
        uint16 feeRateBps;          // fee terms, copied from the fee router by fundOrder and
        uint16 feeCumulativeCapBps; // never written again (both zero until the order is funded)
        // one slot each
        bytes32 corridorId;
        uint256 totalValue;
        uint256 feesCharged;
        bytes32 paymentRef;
    }

    /// @dev A milestone as stored (`getMilestone` returns the public `Milestone`). settledAt,
    ///      treasuryAmount, recordId, receiptId and fee are written once, when the milestone settles.
    struct MilestoneData {
        // slot 0
        uint16 weightBps;
        MilestoneStatus status;  // NONE ⇔ the milestone does not exist
        bool frozen;
        uint64 settledAt;
        uint160 treasuryAmount;  // treasury share of the fee; the burn-reserve share is fee - treasuryAmount.
                                 // Fits: treasuryAmount <= fee <= amount <= order total <= type(uint160).max
        // slot 1
        uint160 amount;          // the tranche; fits: amount <= order total <= type(uint160).max
        uint96 feeCap;           // per-tranche fee cap, copied from the fee router by fundOrder
                                 // (zero until the order is funded)
        // one slot each
        bytes32 schemaId;
        bytes32 recordId;
        bytes32 receiptId;
        uint256 fee;
    }

    /// @dev A receipt as stored: which milestone it belongs to. orderId is never zero.
    struct ReceiptRef {
        bytes32 orderId;
        bytes32 milestoneId;
    }

    mapping(bytes32 orderId => OrderData) private _orders;
    mapping(bytes32 orderId => bytes32[]) private _milestoneIds;
    mapping(bytes32 orderId => mapping(bytes32 milestoneId => MilestoneData)) private _milestones;
    mapping(bytes32 receiptId => ReceiptRef) private _receiptRefs;

    /// @param gate_        PoV gate (must expose `registry()`)
    /// @param edsd_        EDSD token; this contract needs its CONTROLLER_ROLE
    /// @param feeRouter_   fee calculator
    /// @param appId_       PoV application this contract is a consumer of
    /// @param admin        the default admin; must be non-zero (reverts AccessControlInvalidDefaultAdmin)
    /// @param adminDelay   seconds between starting and being able to accept a transfer of the
    ///                     default admin; zero is allowed (devnets)
    /// @param treasury_    receives the treasury half of every fee
    /// @param burnReserve_ receives the half of every fee set aside for the EDM burn
    constructor(
        address gate_,
        address edsd_,
        address feeRouter_,
        bytes32 appId_,
        address admin,
        uint48 adminDelay,
        address treasury_,
        address burnReserve_
    ) AccessControlDefaultAdminRules(adminDelay, admin) {
        if (gate_ == address(0) || edsd_ == address(0) || feeRouter_ == address(0)) {
            revert ZeroAddress();
        }
        if (appId_ == bytes32(0)) revert ZeroAppId();

        address registry_ = IPoVGateRegistryView(gate_).registry();
        if (registry_ == address(0)) revert ZeroAddress();

        gate = gate_;
        edsd = edsd_;
        feeRouter = feeRouter_;
        appId = appId_;
        registry = registry_;
        _feeCode = IFeeRouter(feeRouter_).FEE_MILESTONE();

        _checkFeeRecipient(treasury_, edsd_);
        _checkFeeRecipient(burnReserve_, edsd_);
        treasury = treasury_;
        burnReserve = burnReserve_;
        emit TreasurySet(treasury_);
        emit BurnReserveSet(burnReserve_);
    }

    // ─── Operator ───────────────────────────────────────────────────────────────

    /// @inheritdoc ITradeSettlement
    /// @dev Also reverts if a tranche would be zero (an order that small could never be funded).
    function createOrder(
        bytes32 orderId,
        address supplier,
        bytes32 corridorId,
        uint256 totalValue,
        MilestoneInput[] calldata milestones
    ) external onlyRole(OPERATOR_ROLE) whenNotPaused {
        if (orderId == bytes32(0)) revert ZeroOrderId();
        OrderData storage o = _orders[orderId];
        if (o.status != OrderStatus.NONE) revert OrderExists(orderId);
        if (supplier == address(0)) revert ZeroAddress();
        // A supplier that is also a fee recipient would "pay" fees to itself (EDSD refuses that
        // at release, so the order could never settle).
        if (supplier == treasury || supplier == burnReserve) revert SupplierIsFeeRecipient(supplier);
        // A system contract cannot be a supplier: released EDSD would sit in it for good (the
        // L2StandardBridge, for one, holds tokens only against its `deposits` accounting and has
        // no function that sends its own balance). EDSD itself refuses a lock for itself, and this
        // contract has no function that moves EDSD.
        if (_cannotUseEdsd(supplier, edsd)) revert SupplierNotAllowed(supplier);
        if (totalValue == 0) revert ZeroTotalValue();
        if (totalValue > type(uint160).max) revert TotalValueTooLarge(totalValue);
        uint256 n = milestones.length;
        if (n == 0 || n > MAX_MILESTONES) revert InvalidMilestoneCount(n);

        uint256 sumBps;
        uint256 allocated;
        for (uint256 i = 0; i < n; ++i) {
            MilestoneInput calldata m = milestones[i];
            if (m.milestoneId == bytes32(0)) revert ZeroMilestoneId();
            if (m.weightBps == 0) revert ZeroWeight(m.milestoneId);
            MilestoneData storage ms = _milestones[orderId][m.milestoneId];
            if (ms.status != MilestoneStatus.NONE) revert DuplicateMilestone(m.milestoneId);
            PoVTypes.Schema memory schema = IPoVRegistry(registry).getSchema(appId, m.schemaId);
            if (!schema.active) revert SchemaNotActive(m.schemaId);
            // Money is released only on shared ("global") facts: there the network, not the
            // application owner, decides which keys may attest and which purposes exist, and a
            // fact spent here is spent for every application. That protection must not depend
            // on which schema the operator picks for a milestone.
            if (!schema.globalFact) revert SchemaNotGlobal(m.schemaId);

            sumBps += m.weightBps;
            // The last milestone takes the remainder, so the tranches sum to the total exactly.
            // (If the weights do not sum to 10000 the whole call reverts below.)
            uint256 amount = i == n - 1 ? totalValue - allocated : (totalValue * m.weightBps) / BPS;
            if (amount == 0) revert ZeroTranche(m.milestoneId);
            allocated += amount;

            ms.weightBps = m.weightBps;
            ms.schemaId = m.schemaId;
            ms.status = MilestoneStatus.PENDING;
            ms.amount = uint160(amount); // amount <= totalValue <= type(uint160).max
            _milestoneIds[orderId].push(m.milestoneId);
        }
        if (sumBps != BPS) revert WeightsNotHundredPercent(sumBps);

        o.supplier = supplier;
        o.corridorId = corridorId;
        o.totalValue = totalValue;
        o.status = OrderStatus.CREATED;
        o.milestoneCount = uint16(n);
        o.openCount = uint16(n);
        orderCount += 1;

        emit OrderCreated(orderId, supplier, corridorId, totalValue, uint16(n));
    }

    /// @inheritdoc ITradeSettlement
    function fundOrder(bytes32 orderId, bytes32 paymentRef)
        external
        onlyRole(OPERATOR_ROLE)
        whenNotPaused
        nonReentrant
    {
        OrderData storage o = _order(orderId);
        if (o.status != OrderStatus.CREATED) revert OrderNotCreated(orderId, o.status);
        if (paymentRef == bytes32(0)) revert ZeroReference();

        // The fee terms of this order, as of now and for good (the router reverts if the fee
        // code is not active).
        (uint16 rateBps, uint16 cumulativeCapBps) = IFeeRouter(feeRouter).feeTerms(o.corridorId, _feeCode);

        o.status = OrderStatus.FUNDED;
        o.paymentRef = paymentRef;
        o.feeRateBps = rateBps;
        o.feeCumulativeCapBps = cumulativeCapBps;

        bytes32[] storage ids = _milestoneIds[orderId];
        uint256 n = ids.length;
        address supplier = o.supplier;
        for (uint256 i = 0; i < n; ++i) {
            bytes32 milestoneId = ids[i];
            MilestoneData storage ms = _milestones[orderId][milestoneId];
            uint256 amount = ms.amount;
            uint256 cap = IFeeRouter(feeRouter).trancheCap(amount);
            // A cap that does not fit is stored as the largest that does: a cap can only lower a fee.
            ms.feeCap = cap > type(uint96).max ? type(uint96).max : uint96(cap);
            IEDSD(edsd).mintLocked(supplier, subjectOf(orderId, milestoneId), amount, paymentRef);
        }

        emit OrderFunded(orderId, o.totalValue, paymentRef);
        emit OrderFeeTermsFixed(orderId, rateBps, cumulativeCapBps);
    }

    /// @inheritdoc ITradeSettlement
    /// @dev The order must be CREATED or FUNDED. Available while paused.
    function setFrozen(bytes32 orderId, bytes32 milestoneId, bool frozen, string calldata reason)
        external
        onlyRole(OPERATOR_ROLE)
    {
        OrderData storage o = _order(orderId);
        MilestoneData storage ms = _milestone(orderId, milestoneId);
        if (o.status != OrderStatus.CREATED && o.status != OrderStatus.FUNDED) {
            revert OrderNotOpen(orderId, o.status);
        }
        if (ms.status != MilestoneStatus.PENDING) revert MilestoneNotPending(orderId, milestoneId, ms.status);
        ms.frozen = frozen;
        emit MilestoneFrozen(orderId, milestoneId, frozen, reason);
    }

    /// @inheritdoc ITradeSettlement
    /// @dev When this was the last PENDING milestone the order reaches its final state:
    ///      COMPLETED if at least one milestone settled, otherwise CANCELLED. Available while paused.
    function cancelMilestone(bytes32 orderId, bytes32 milestoneId, bytes32 refundRef)
        external
        onlyRole(OPERATOR_ROLE)
        nonReentrant
    {
        OrderData storage o = _order(orderId);
        MilestoneData storage ms = _milestone(orderId, milestoneId);
        if (o.status != OrderStatus.FUNDED) revert OrderNotFunded(orderId, o.status);
        if (ms.status != MilestoneStatus.PENDING) revert MilestoneNotPending(orderId, milestoneId, ms.status);
        if (refundRef == bytes32(0)) revert ZeroReference();

        uint256 amount = ms.amount;
        ms.status = MilestoneStatus.CANCELLED;
        uint16 open = o.openCount - 1;
        o.openCount = open;
        bool completed;
        bool cancelled;
        if (open == 0) {
            if (o.settledCount > 0) {
                o.status = OrderStatus.COMPLETED;
                completed = true;
            } else {
                o.status = OrderStatus.CANCELLED;
                cancelled = true;
            }
        }

        _reclaimUnlessReclaimed(subjectOf(orderId, milestoneId), refundRef);

        emit MilestoneCancelled(orderId, milestoneId, amount, refundRef);
        if (completed) emit OrderCompleted(orderId);
        if (cancelled) emit OrderCancelled(orderId, refundRef);
    }

    /// @inheritdoc ITradeSettlement
    /// @dev `refundRef` must be non-zero for a FUNDED order (EDSD is burned against it).
    ///      Available while paused.
    function cancelOrder(bytes32 orderId, bytes32 refundRef) external onlyRole(OPERATOR_ROLE) nonReentrant {
        OrderData storage o = _order(orderId);
        OrderStatus status = o.status;
        if (status != OrderStatus.CREATED && status != OrderStatus.FUNDED) revert OrderNotOpen(orderId, status);

        o.status = OrderStatus.CANCELLED;

        if (status == OrderStatus.FUNDED) {
            if (refundRef == bytes32(0)) revert ZeroReference();
            bytes32[] storage ids = _milestoneIds[orderId];
            uint256 n = ids.length;
            o.openCount = 0;
            for (uint256 i = 0; i < n; ++i) {
                bytes32 milestoneId = ids[i];
                MilestoneData storage ms = _milestones[orderId][milestoneId];
                if (ms.status != MilestoneStatus.PENDING) continue;
                ms.status = MilestoneStatus.CANCELLED;
                _reclaimUnlessReclaimed(subjectOf(orderId, milestoneId), refundRef);
                emit MilestoneCancelled(orderId, milestoneId, ms.amount, refundRef);
            }
        }

        emit OrderCancelled(orderId, refundRef);
    }

    // ─── Admin ──────────────────────────────────────────────────────────────────

    /// @inheritdoc ITradeSettlement
    function setTreasury(address treasury_) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _checkFeeRecipient(treasury_, edsd);
        treasury = treasury_;
        emit TreasurySet(treasury_);
    }

    /// @inheritdoc ITradeSettlement
    function setBurnReserve(address burnReserve_) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _checkFeeRecipient(burnReserve_, edsd);
        burnReserve = burnReserve_;
        emit BurnReserveSet(burnReserve_);
    }

    /// @inheritdoc ITradeSettlement
    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    /// @inheritdoc ITradeSettlement
    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    // ─── Anyone ─────────────────────────────────────────────────────────────────

    /// @inheritdoc ITradeSettlement
    /// @dev The fee is computed and every piece of this contract's state is written BEFORE EDSD is
    ///      asked to release the lock (checks-effects-interactions); the whole call is atomic, so
    ///      a revert in the release undoes the gate's record too.
    function settle(
        bytes32 orderId,
        bytes32 milestoneId,
        bytes32 povHash,
        bytes32 factHash,
        PoVTypes.Attestation[] calldata attestations
    ) external whenNotPaused nonReentrant returns (bool settled, PoVTypes.Outcome outcome, bytes32 receiptId) {
        OrderData storage o = _order(orderId);
        MilestoneData storage ms = _milestone(orderId, milestoneId);
        OrderStatus orderStatus = o.status;
        if (orderStatus == OrderStatus.CANCELLED) revert OrderIsCancelled(orderId);
        if (ms.status != MilestoneStatus.PENDING) revert MilestoneNotPending(orderId, milestoneId, ms.status);

        // Must-fund (I-3): nothing settles unless the whole order is locked in EDSD.
        if (orderStatus != OrderStatus.FUNDED) {
            emit SettlementRejected(orderId, milestoneId, PoVTypes.Outcome.FAIL_PENDING_FUNDS, "E_ORDER_NOT_FUNDED");
            return (false, PoVTypes.Outcome.FAIL_PENDING_FUNDS, bytes32(0));
        }
        if (ms.frozen) {
            emit SettlementRejected(orderId, milestoneId, PoVTypes.Outcome.FAIL_REVOKED, "E_MILESTONE_FROZEN");
            return (false, PoVTypes.Outcome.FAIL_REVOKED, bytes32(0));
        }

        // The claim is built here, from stored data. The submitter chooses only the two hashes,
        // and the attestors signed those too.
        bytes32 subject = subjectOf(orderId, milestoneId);

        // The tranche must still exist. EDSD's admin can burn the lock of a retired controller
        // (`reclaimFor`) without this contract knowing; such a milestone can never be paid, so it
        // is rejected before the gate is asked (no fact is spent) and the operator cancels it.
        if (IEDSD(edsd).getLock(address(this), subject).state == IEDSD.LockState.RECLAIMED) {
            emit SettlementRejected(orderId, milestoneId, PoVTypes.Outcome.FAIL_PENDING_FUNDS, "E_LOCK_RECLAIMED");
            return (false, PoVTypes.Outcome.FAIL_PENDING_FUNDS, bytes32(0));
        }
        PoVTypes.Result memory result = IPoVGate(gate).verify(
            PoVTypes.Claim({
                appId: appId,
                subject: subject,
                schemaId: ms.schemaId,
                povHash: povHash,
                factHash: factHash
            }),
            attestations
        );
        if (result.outcome != PoVTypes.Outcome.PASS) {
            emit SettlementRejected(orderId, milestoneId, result.outcome, result.reason);
            return (false, result.outcome, bytes32(0));
        }
        if (result.recordId == bytes32(0)) revert GatePassWithoutRecord();

        receiptId = _release(o, ms, orderId, milestoneId, subject, result.recordId);
        return (true, PoVTypes.Outcome.PASS, receiptId);
    }

    // ─── Views ──────────────────────────────────────────────────────────────────

    /// @inheritdoc ITradeSettlement
    function subjectOf(bytes32 orderId, bytes32 milestoneId) public pure returns (bytes32) {
        return keccak256(abi.encode(orderId, milestoneId));
    }

    /// @inheritdoc ITradeSettlement
    function getOrder(bytes32 orderId) external view returns (Order memory) {
        OrderData storage o = _orders[orderId];
        return Order({
            supplier: o.supplier,
            corridorId: o.corridorId,
            totalValue: o.totalValue,
            status: o.status,
            feesCharged: o.feesCharged,
            milestoneCount: o.milestoneCount,
            openCount: o.openCount,
            paymentRef: o.paymentRef
        });
    }

    /// @inheritdoc ITradeSettlement
    function getMilestone(bytes32 orderId, bytes32 milestoneId) external view returns (Milestone memory) {
        MilestoneData storage ms = _milestones[orderId][milestoneId];
        return Milestone({
            weightBps: ms.weightBps,
            schemaId: ms.schemaId,
            status: ms.status,
            frozen: ms.frozen,
            amount: ms.amount,
            recordId: ms.recordId,
            receiptId: ms.receiptId
        });
    }

    /// @inheritdoc ITradeSettlement
    function feeTermsOf(bytes32 orderId)
        external
        view
        returns (bool fixed_, uint16 rateBps, uint16 cumulativeCapBps)
    {
        OrderData storage o = _orders[orderId];
        return (o.paymentRef != bytes32(0), o.feeRateBps, o.feeCumulativeCapBps);
    }

    /// @inheritdoc ITradeSettlement
    function trancheFeeCapOf(bytes32 orderId, bytes32 milestoneId) external view returns (uint256) {
        return _milestones[orderId][milestoneId].feeCap;
    }

    /// @inheritdoc ITradeSettlement
    function getMilestoneIds(bytes32 orderId) external view returns (bytes32[] memory) {
        return _milestoneIds[orderId];
    }

    /// @inheritdoc ITradeSettlement
    /// @dev All zero for an unknown id. Rebuilt from the settled milestone, its order and the
    ///      gate's record; none of these can change after the settlement (a revoked PoV record
    ///      keeps its fields).
    function getReceipt(bytes32 receiptId) external view returns (Receipt memory r) {
        ReceiptRef storage ref = _receiptRefs[receiptId];
        bytes32 orderId = ref.orderId;
        if (orderId == bytes32(0)) return r;
        bytes32 milestoneId = ref.milestoneId;
        OrderData storage o = _orders[orderId];
        MilestoneData storage ms = _milestones[orderId][milestoneId];

        r.receiptId = receiptId;
        r.recordId = ms.recordId;
        r.orderId = orderId;
        r.milestoneId = milestoneId;
        r.corridorId = o.corridorId;
        r.povHash = IPoVGate(gate).getRecord(r.recordId).povHash;
        r.supplier = o.supplier;
        r.trancheGross = ms.amount;
        r.fee = ms.fee;
        r.treasuryAmount = ms.treasuryAmount;
        r.burnReserveAmount = r.fee - r.treasuryAmount;
        r.netToSupplier = r.trancheGross - r.fee;
        r.settledAt = ms.settledAt;
    }

    // ─── Internal ───────────────────────────────────────────────────────────────

    /// @dev Called only from `settle`, after the gate returned PASS for this milestone's subject.
    function _release(
        OrderData storage o,
        MilestoneData storage ms,
        bytes32 orderId,
        bytes32 milestoneId,
        bytes32 subject,
        bytes32 recordId
    ) private returns (bytes32 receiptId) {
        uint256 gross = ms.amount;
        uint256 feesCharged = o.feesCharged;

        // The terms stored at funding, through the router's pure arithmetic: the router's current
        // configuration is not read.
        (uint256 fee, uint256 treasuryAmount, uint256 burnReserveAmount) = IFeeRouter(feeRouter).computeFee(
            gross, o.feeRateBps, ms.feeCap, o.feeCumulativeCapBps, o.totalValue, feesCharged
        );
        if (fee > gross || treasuryAmount + burnReserveAmount != fee) {
            revert InvalidFeeQuote(fee, treasuryAmount, burnReserveAmount, gross);
        }
        uint256 net = gross - fee;

        // Effects.
        receiptId = keccak256(abi.encode(block.chainid, address(this), orderId, milestoneId, ++receiptCount));

        ms.status = MilestoneStatus.SETTLED;
        ms.settledAt = uint64(block.timestamp);
        ms.recordId = recordId;
        ms.receiptId = receiptId;
        ms.fee = fee;
        // No truncation: treasuryAmount <= fee <= gross (checked above) <= the order's total,
        // which createOrder bounds by type(uint160).max.
        ms.treasuryAmount = uint160(treasuryAmount);
        _receiptRefs[receiptId] = ReceiptRef({orderId: orderId, milestoneId: milestoneId});

        if (fee != 0) o.feesCharged = feesCharged + fee;
        uint16 open = o.openCount - 1;
        o.openCount = open;
        o.settledCount += 1;
        bool completed = open == 0;
        if (completed) o.status = OrderStatus.COMPLETED;
        address supplier = o.supplier;

        // Interaction: the lock becomes free in the supplier's wallet, fees go to their recipients.
        _payOut(subject, treasuryAmount, burnReserveAmount, net);

        emit MilestoneSettled(orderId, milestoneId, receiptId, recordId, supplier, gross, fee, net);
        if (completed) emit OrderCompleted(orderId);
    }

    /// @dev Burn the EDSD lock `lockId` of this contract, unless EDSD's admin already burned it
    ///      with `reclaimFor` (this contract had lost CONTROLLER_ROLE): then there is nothing left
    ///      to burn and the milestone is only marked CANCELLED. This read keeps such a milestone,
    ///      and with it its order, from being impossible to close. Any other state than LOCKED or
    ///      RECLAIMED still reverts in EDSD (`LockNotLocked`).
    function _reclaimUnlessReclaimed(bytes32 lockId, bytes32 refundRef) private {
        if (IEDSD(edsd).getLock(address(this), lockId).state == IEDSD.LockState.RECLAIMED) return;
        IEDSD(edsd).reclaim(lockId, refundRef);
    }

    /// @dev Release the EDSD lock `lockId`, sending the two fee shares to their recipients.
    function _payOut(bytes32 lockId, uint256 treasuryShare, uint256 burnShare, uint256 expectedNet) private {
        address[] memory recipients = new address[](2);
        uint256[] memory amounts = new uint256[](2);
        recipients[0] = treasury;
        recipients[1] = burnReserve;
        amounts[0] = treasuryShare;
        amounts[1] = burnShare;
        uint256 released = IEDSD(edsd).release(lockId, recipients, amounts);
        if (released != expectedNet) revert ReleaseMismatch(expectedNet, released);
    }

    function _order(bytes32 orderId) private view returns (OrderData storage o) {
        o = _orders[orderId];
        if (o.status == OrderStatus.NONE) revert OrderNotFound(orderId);
    }

    function _milestone(bytes32 orderId, bytes32 milestoneId) private view returns (MilestoneData storage ms) {
        ms = _milestones[orderId][milestoneId];
        if (ms.status == MilestoneStatus.NONE) revert MilestoneNotFound(orderId, milestoneId);
    }

    /// @dev A fee recipient cannot be zero or the EDSD contract (EDSD refuses both at release,
    ///      which would block every settlement), nor any other address this contract knows could
    ///      never move the EDSD it receives: this contract (it has no function that moves EDSD)
    ///      and the OP Stack predeploys (the same rule as for a supplier, `_cannotUseEdsd`).
    ///      It cannot be checked against the suppliers of open orders: if the admin points a
    ///      recipient at one of them, `settle` of that supplier's milestones reverts (EDSD:
    ///      FeeRecipientIsHolder) until the admin points it elsewhere; cancelling is not affected.
    function _checkFeeRecipient(address account, address edsd_) private view {
        if (account == address(0)) revert ZeroAddress();
        if (_cannotUseEdsd(account, edsd_)) revert InvalidRecipient(account);
    }

    /// @dev True for an address that could never move EDSD it holds: an OP Stack predeploy
    ///      (the L2StandardBridge, for one, holds tokens only against its `deposits` accounting
    ///      and has no function that sends its own balance), the EDSD contract itself, or this
    ///      contract, which has no function that moves EDSD.
    function _cannotUseEdsd(address account, address edsd_) private view returns (bool) {
        uint160 a = uint160(account);
        return (a >= PREDEPLOY_FIRST && a <= PREDEPLOY_LAST) || account == edsd_ || account == address(this);
    }
}
