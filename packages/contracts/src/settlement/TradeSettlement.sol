// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {AccessControlDefaultAdminRules} from
    "@openzeppelin/contracts/access/extensions/AccessControlDefaultAdminRules.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {PoVTypes} from "../libraries/PoVTypes.sol";
import {CentMath} from "../libraries/CentMath.sol";
import {IPoVGate} from "../interfaces/IPoVGate.sol";
import {IPoVRegistry} from "../interfaces/IPoVRegistry.sol";
import {IEDSD} from "../interfaces/IEDSD.sol";
import {IFeeRouter} from "../interfaces/IFeeRouter.sol";
import {ITradeSettlement} from "../interfaces/ITradeSettlement.sol";
import {PermanentAdmin} from "./PermanentAdmin.sol";
import {TradeSettlementStorage} from "./TradeSettlementStorage.sol";
import {TradeSettlementMarket} from "./TradeSettlementMarket.sol";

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
///      Storage (TradeSettlementStorage, inherited first) is laid out for the cost of `settle`;
///      `getReceipt` rebuilds the public `Receipt` from the order, the milestone and the gate's
///      record (for `povHash`). Every value so rebuilt is fixed for ever once the milestone settled.
///
///      Market orders: the operator functions `createMarketOrder`, `allocate`,
///      `acceptAllocation`, `revokeAllocation` and `amendMilestones` run the code of `marketModule`
///      (TradeSettlementMarket, created by the constructor) by DELEGATECALL, after this
///      contract's role and pause checks: same storage, same address, so EDSD and the gate see
///      this contract and no lock rule changes. It keeps the deployed code of this contract
///      within the size limit. `fundMarketOrder`, `settle` and every view are here.
contract TradeSettlement is ITradeSettlement, TradeSettlementStorage, PermanentAdmin, Pausable, ReentrancyGuard {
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
    /// @inheritdoc ITradeSettlement
    bytes32 public constant FEE_MARKET_RELEASE = keccak256("MARKET_RELEASE_FEE");
    /// @inheritdoc ITradeSettlement
    bytes32 public constant FEE_TRANSFER = keccak256("TRANSFER_FEE");
    /// @inheritdoc ITradeSettlement
    uint256 public constant MAX_ALLOCATIONS_PER_MILESTONE = _MAX_ALLOCATIONS;
    /// @inheritdoc ITradeSettlement
    uint256 public constant MAX_MARKET_MILESTONES = _MAX_MARKET_MILESTONES;
    /// @inheritdoc ITradeSettlement
    uint256 public constant MAX_MILESTONE_ENTRIES = _MAX_MILESTONE_ENTRIES;
    /// @inheritdoc ITradeSettlement
    uint256 public constant MAX_ADVANCE_BPS_LIMIT = _MAX_ADVANCE_BPS;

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
    /// @inheritdoc ITradeSettlement
    address public immutable marketModule;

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
        marketModule = address(new TradeSettlementMarket(edsd_, registry_, appId_));

        _checkFeeRecipient(treasury_, edsd_);
        _checkFeeRecipient(burnReserve_, edsd_);
        _treasury = treasury_;
        _burnReserve = burnReserve_;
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
        if (supplier == _treasury || supplier == _burnReserve) revert SupplierIsFeeRecipient(supplier);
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
            uint256 amount = i == n - 1 ? totalValue - allocated : (totalValue * m.weightBps) / _BPS;
            if (amount == 0) revert ZeroTranche(m.milestoneId);
            allocated += amount;

            ms.weightBps = m.weightBps;
            ms.schemaId = m.schemaId;
            ms.status = MilestoneStatus.PENDING;
            ms.amount = uint160(amount); // amount <= totalValue <= type(uint160).max
            _milestoneIds[orderId].push(m.milestoneId);
        }
        if (sumBps != _BPS) revert WeightsNotHundredPercent(sumBps);

        o.supplier = supplier;
        o.corridorId = corridorId;
        o.totalValue = totalValue;
        o.status = OrderStatus.CREATED;
        o.milestoneCount = uint16(n);
        o.openCount = uint16(n);
        _orderCount += 1;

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
        if (o.market) revert UseFundMarketOrder(orderId);
        _fund(o, orderId, paymentRef, false, 0, 0);
    }

    /// @inheritdoc ITradeSettlement
    function fundMarketOrder(
        bytes32 orderId,
        bytes32 paymentRef,
        uint16 expectedReleaseRateBps,
        uint16 expectedTransferFeeBps
    ) external onlyRole(OPERATOR_ROLE) whenNotPaused nonReentrant {
        OrderData storage o = _order(orderId);
        if (!o.market) revert NotMarketOrder(orderId);
        _fund(o, orderId, paymentRef, true, expectedReleaseRateBps, expectedTransferFeeBps);
    }

    /// @dev `fundOrder` and `fundMarketOrder`. A market order reads its release fee under
    ///      FEE_MARKET_RELEASE instead of the router's milestone fee code, and also fixes the
    ///      transfer-fee terms; both rates must equal the expected ones.
    function _fund(
        OrderData storage o,
        bytes32 orderId,
        bytes32 paymentRef,
        bool market,
        uint16 expectedReleaseRateBps,
        uint16 expectedTransferFeeBps
    ) private {
        if (o.status != OrderStatus.CREATED) revert OrderNotCreated(orderId, o.status);
        if (paymentRef == bytes32(0)) revert ZeroReference();

        // The fee terms of this order, as of now and for good (the router reverts if the fee
        // code is not active).
        bytes32 corridorId = o.corridorId;
        bytes32 feeCode = market ? FEE_MARKET_RELEASE : _feeCode;
        (uint16 rateBps, uint16 cumulativeCapBps) = IFeeRouter(feeRouter).feeTerms(corridorId, feeCode);
        uint16 transferFeeBps;
        uint16 transferFeeCapBps;
        if (market) {
            if (rateBps != expectedReleaseRateBps) revert FeeTermsMismatch(feeCode, expectedReleaseRateBps, rateBps);
            (transferFeeBps, transferFeeCapBps) = IFeeRouter(feeRouter).feeTerms(corridorId, FEE_TRANSFER);
            if (transferFeeBps != expectedTransferFeeBps) {
                revert FeeTermsMismatch(FEE_TRANSFER, expectedTransferFeeBps, transferFeeBps);
            }
            MarketOrderData storage mo = _marketOrders[orderId];
            mo.transferFeeBps = transferFeeBps;
            mo.transferFeeCapBps = transferFeeCapBps;
        }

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
        if (market) emit TransferFeeTermsFixed(orderId, transferFeeBps, transferFeeCapBps);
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

    // ─── Operator: market orders (code in marketModule) ───────────────────────

    /// @inheritdoc ITradeSettlement
    function createMarketOrder(
        bytes32 orderId,
        address supplier,
        bytes32 corridorId,
        uint256 totalValue,
        bytes32 clientOrg,
        bytes32 arbiterOrg,
        bytes32 groupRef,
        MarketMilestoneInput[] calldata milestones
    ) external onlyRole(OPERATOR_ROLE) whenNotPaused {
        _delegateToMarketModule();
    }

    /// @inheritdoc ITradeSettlement
    function allocate(bytes32 orderId, bytes32 milestoneId, address subSupplier, uint256 amount, bool accepted, bytes32 ref)
        external
        onlyRole(OPERATOR_ROLE)
        whenNotPaused
        returns (uint8 index)
    {
        _delegateToMarketModule();
    }

    /// @inheritdoc ITradeSettlement
    function acceptAllocation(bytes32 orderId, bytes32 milestoneId, uint8 index, bytes32 ref)
        external
        onlyRole(OPERATOR_ROLE)
        whenNotPaused
    {
        _delegateToMarketModule();
    }

    /// @inheritdoc ITradeSettlement
    /// @dev Available while paused.
    function revokeAllocation(bytes32 orderId, bytes32 milestoneId, uint8 index, RevokeReason reason, bytes32 ref)
        external
        onlyRole(OPERATOR_ROLE)
    {
        _delegateToMarketModule();
    }

    /// @inheritdoc ITradeSettlement
    function amendMilestones(bytes32 orderId, AmendedMilestoneInput[] calldata replacement, bytes32 amendRef, bytes32 topUpRef)
        external
        onlyRole(OPERATOR_ROLE)
        whenNotPaused
        nonReentrant
    {
        // Not _delegateToMarketModule: its assembly `return` would end the call before the
        // nonReentrant modifier resets the guard. This returns normally (no return value).
        _delegateToMarketModuleNoReturn();
    }

    // ─── Admin ──────────────────────────────────────────────────────────────────

    /// @inheritdoc ITradeSettlement
    function setTreasury(address treasury_) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _checkFeeRecipient(treasury_, edsd);
        _treasury = treasury_;
        emit TreasurySet(treasury_);
    }

    /// @inheritdoc ITradeSettlement
    function setBurnReserve(address burnReserve_) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _checkFeeRecipient(burnReserve_, edsd);
        _burnReserve = burnReserve_;
        emit BurnReserveSet(burnReserve_);
    }

    /// @inheritdoc ITradeSettlement
    /// @dev Code in marketModule.
    function setMaxAdvanceBps(uint16 bps) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _delegateToMarketModule();
    }

    /// @inheritdoc ITradeSettlement
    /// @dev Code in marketModule.
    function setArbitrationSchema(bytes32 schemaId) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _delegateToMarketModule();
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
        // A frozen milestone settles only on the arbiter path (market orders): then the claim is
        // made under the arbitration schema, and the arbiter's organisation is the approver check.
        bytes32 schemaId = ms.schemaId;
        bool frozen = ms.frozen;
        if (frozen) {
            schemaId = o.market ? _arbitrationSchemaFor(orderId, attestations) : bytes32(0);
            if (schemaId == bytes32(0)) {
                emit SettlementRejected(orderId, milestoneId, PoVTypes.Outcome.FAIL_REVOKED, "E_MILESTONE_FROZEN");
                return (false, PoVTypes.Outcome.FAIL_REVOKED, bytes32(0));
            }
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
        // Market milestone: who approves and who is paid are checked here, before the gate, so a
        // mismatch spends no fact and moves no attestor counter.
        if (o.market) {
            if (!frozen && !_approversMatch(orderId, milestoneId, attestations)) {
                emit SettlementRejected(orderId, milestoneId, PoVTypes.Outcome.FAIL_SIG, "E_APPROVER_MISMATCH");
                return (false, PoVTypes.Outcome.FAIL_SIG, bytes32(0));
            }
            if (!_subSuppliersCanReceive(orderId, milestoneId)) {
                emit SettlementRejected(
                    orderId, milestoneId, PoVTypes.Outcome.FAIL_PENDING_FUNDS, "E_SUBSUPPLIER_NOT_PARTICIPANT"
                );
                return (false, PoVTypes.Outcome.FAIL_PENDING_FUNDS, bytes32(0));
            }
        }
        PoVTypes.Result memory result = IPoVGate(gate).verify(
            PoVTypes.Claim({
                appId: appId,
                subject: subject,
                schemaId: schemaId,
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
        // Market milestone: what the main supplier kept; the paid allocations are in getAllocations.
        if (o.market) r.netToSupplier -= _paidAllocations(orderId, milestoneId);
        r.settledAt = ms.settledAt;
    }

    /// @inheritdoc ITradeSettlement
    function treasury() external view returns (address) {
        return _treasury;
    }

    /// @inheritdoc ITradeSettlement
    function burnReserve() external view returns (address) {
        return _burnReserve;
    }

    /// @inheritdoc ITradeSettlement
    function receiptCount() external view returns (uint256) {
        return _receiptCount;
    }

    /// @inheritdoc ITradeSettlement
    function orderCount() external view returns (uint256) {
        return _orderCount;
    }

    /// @inheritdoc ITradeSettlement
    function maxAdvanceBps() external view returns (uint16) {
        return _maxAdvanceBps;
    }

    /// @inheritdoc ITradeSettlement
    function arbitrationSchemaId() external view returns (bytes32) {
        return _arbitrationSchemaId;
    }

    /// @inheritdoc ITradeSettlement
    function isMarketOrder(bytes32 orderId) external view returns (bool) {
        return _orders[orderId].market;
    }

    /// @inheritdoc ITradeSettlement
    function getMarketOrder(bytes32 orderId) external view returns (MarketOrder memory) {
        MarketOrderData storage mo = _marketOrders[orderId];
        return MarketOrder({
            clientOrg: mo.clientOrg,
            arbiterOrg: mo.arbiterOrg,
            maxAdvanceBps: mo.maxAdvanceBps,
            transferFeeBps: mo.transferFeeBps,
            transferFeeCapBps: mo.transferFeeCapBps,
            transferFeesCharged: mo.transferFeesCharged
        });
    }

    /// @inheritdoc ITradeSettlement
    function getMarketMilestone(bytes32 orderId, bytes32 milestoneId) external view returns (MarketMilestone memory) {
        MarketMilestoneData storage mm = _marketMilestones[orderId][milestoneId];
        return MarketMilestone({
            independentOrg: mm.independentOrg,
            allocatedLive: mm.allocatedLive,
            allocationCount: mm.allocationCount,
            transferFee: mm.transferFee
        });
    }

    /// @inheritdoc ITradeSettlement
    function getAllocations(bytes32 orderId, bytes32 milestoneId) external view returns (Allocation[] memory list) {
        uint256 count = _marketMilestones[orderId][milestoneId].allocationCount;
        MilestoneStatus ms = _milestones[orderId][milestoneId].status;
        AllocationData[16] storage stored = _allocations[orderId][milestoneId];
        list = new Allocation[](count);
        for (uint256 i = 0; i < count; ++i) {
            AllocationData storage a = stored[i];
            AllocationStatus status = a.status;
            if (status == AllocationStatus.ACCEPTED || status == AllocationStatus.OFFERED) {
                if (ms == MilestoneStatus.SETTLED) {
                    status = status == AllocationStatus.ACCEPTED ? AllocationStatus.PAID : AllocationStatus.LAPSED;
                } else if (ms == MilestoneStatus.CANCELLED || ms == MilestoneStatus.REPLACED) {
                    status = AllocationStatus.VOID;
                }
            }
            list[i] = Allocation({subSupplier: a.subSupplier, status: status, amount: a.amount});
        }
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
        bool market = o.market;

        uint256 fee;
        uint256 treasuryAmount;
        uint256 burnReserveAmount;
        if (market) {
            // Whole cents (M-12): CentMath on the terms fixed at funding, every cap rounded down
            // to whole cents, split at cent granularity (odd cent to the treasury).
            fee = CentMath.fee(gross, o.feeRateBps);
            uint256 capped = CentMath.floorCent(_room(o.totalValue, o.feeCumulativeCapBps, feesCharged));
            if (fee > capped) fee = capped;
            capped = CentMath.floorCent(ms.feeCap);
            if (fee > capped) fee = capped;
            if (fee > gross) fee = gross;
            (treasuryAmount, burnReserveAmount) = CentMath.split(fee);
        } else {
            // The terms stored at funding, through the router's pure arithmetic: the router's
            // current configuration is not read.
            (fee, treasuryAmount, burnReserveAmount) = IFeeRouter(feeRouter).computeFee(
                gross, o.feeRateBps, ms.feeCap, o.feeCumulativeCapBps, o.totalValue, feesCharged
            );
            if (fee > gross || treasuryAmount + burnReserveAmount != fee) {
                revert InvalidFeeQuote(fee, treasuryAmount, burnReserveAmount, gross);
            }
        }
        uint256 net = gross - fee;

        // Effects.
        receiptId = keccak256(abi.encode(block.chainid, address(this), orderId, milestoneId, ++_receiptCount));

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

        // Interaction: the lock becomes free in the supplier's wallet, fees go to their recipients
        // (and, for a market milestone, each accepted allocation to its sub-supplier).
        if (market) {
            net = _payOutMarket(o, orderId, milestoneId, subject, treasuryAmount, burnReserveAmount, net);
        } else {
            _payOut(subject, treasuryAmount, burnReserveAmount, net);
        }

        emit MilestoneSettled(orderId, milestoneId, receiptId, recordId, supplier, gross, fee, net);
        if (completed) emit OrderCompleted(orderId);
    }

    /// @dev Market milestone: one `release` paying the fee shares and every ACCEPTED allocation.
    ///      Writes the transfer fees to storage before EDSD is called. Returns the main
    ///      supplier's share: `netAfterReleaseFee` − Σ ACCEPTED allocations (≥ 0 by M-1).
    function _payOutMarket(
        OrderData storage o,
        bytes32 orderId,
        bytes32 milestoneId,
        bytes32 lockId,
        uint256 treasuryShare,
        uint256 burnShare,
        uint256 netAfterReleaseFee
    ) private returns (uint256 mainNet) {
        MarketMilestoneData storage mm = _marketMilestones[orderId][milestoneId];
        MarketOrderData storage mo = _marketOrders[orderId];
        AllocationData[16] storage list = _allocations[orderId][milestoneId];
        uint256 count = mm.allocationCount;

        address[] memory recipients = new address[](2 + count);
        uint256[] memory amounts = new uint256[](2 + count);
        recipients[0] = _treasury;
        recipients[1] = _burnReserve;

        uint256 transferFeeBps = mo.transferFeeBps;
        uint256 charged = mo.transferFeesCharged;
        uint256 room = _room(o.totalValue, mo.transferFeeCapBps, charged);
        uint256 transferFees;
        uint256 paid; // Σ gross of the ACCEPTED allocations
        uint256 k = 2;
        mainNet = netAfterReleaseFee;
        for (uint256 i = 0; i < count; ++i) {
            AllocationData storage a = list[i];
            AllocationStatus status = a.status;
            if (status == AllocationStatus.ACCEPTED) {
                uint256 amount = a.amount;
                uint256 tf = CentMath.fee(amount, transferFeeBps);
                uint256 capped = CentMath.floorCent(room);
                if (tf > capped) tf = capped;
                if (tf > amount) tf = amount;
                room -= tf;
                (uint256 t, uint256 b) = CentMath.split(tf);
                treasuryShare += t;
                burnShare += b;
                transferFees += tf;
                paid += amount;
                recipients[k] = a.subSupplier;
                amounts[k] = amount - tf;
                ++k;
                emit AllocationPaid(orderId, milestoneId, uint8(i), a.subSupplier, amount, tf, amount - tf);
            } else if (status == AllocationStatus.OFFERED) {
                emit AllocationLapsed(orderId, milestoneId, uint8(i), a.subSupplier, a.amount);
            }
        }
        amounts[0] = treasuryShare;
        amounts[1] = burnShare;
        // Only the paid allocations are recipients.
        assembly ("memory-safe") {
            mstore(recipients, k)
            mstore(amounts, k)
        }
        // Allocations never exceed the tranche minus the release fee (allocate's capacity rule).
        mainNet -= paid;

        // Effects before the interaction.
        if (transferFees != 0) {
            mm.transferFee = uint96(transferFees); // ≤ Σ allocations ≤ 16 × type(uint88).max
            mo.transferFeesCharged = uint160(charged + transferFees); // ≤ order total
        }

        uint256 released = IEDSD(edsd).release(lockId, recipients, amounts);
        if (released != mainNet) revert ReleaseMismatch(mainNet, released);
    }

    /// @dev Σ amounts of the ACCEPTED allocations of a milestone (on a SETTLED milestone: the
    ///      paid ones; an ACCEPTED allocation of a settled milestone is never written again).
    function _paidAllocations(bytes32 orderId, bytes32 milestoneId) private view returns (uint256 paid) {
        uint256 count = _marketMilestones[orderId][milestoneId].allocationCount;
        AllocationData[16] storage list = _allocations[orderId][milestoneId];
        for (uint256 i = 0; i < count; ++i) {
            if (list[i].status == AllocationStatus.ACCEPTED) paid += list[i].amount;
        }
    }

    /// @dev What a cumulative cap of `capBps` of `total` still allows after `charged`.
    function _room(uint256 total, uint256 capBps, uint256 charged) private pure returns (uint256) {
        uint256 max = (total * capBps) / _BPS;
        return max > charged ? max - charged : 0;
    }

    /// @dev Approver binding of a market milestone (spec of market orders, M-8): the attestations
    ///      come from exactly the order's client organisation and the milestone's independent
    ///      organisation, one each (the two differ, createMarketOrder made sure), or from the
    ///      client organisation alone for an advance milestone. Organisations are read from the
    ///      registry; an unknown attestor has organisation 0, which matches neither.
    function _approversMatch(bytes32 orderId, bytes32 milestoneId, PoVTypes.Attestation[] calldata attestations)
        private
        view
        returns (bool)
    {
        bytes32 clientOrg = _marketOrders[orderId].clientOrg;
        bytes32 independentOrg = _marketMilestones[orderId][milestoneId].independentOrg;
        if (independentOrg == bytes32(0)) {
            return attestations.length == 1 && _orgOf(attestations[0].attestor) == clientOrg;
        }
        if (attestations.length != 2) return false;
        bytes32 first = _orgOf(attestations[0].attestor);
        bytes32 second = _orgOf(attestations[1].attestor);
        return (first == clientOrg && second == independentOrg) || (first == independentOrg && second == clientOrg);
    }

    /// @dev Arbiter path of a frozen market milestone (M-8): exactly one attestation, of the
    ///      order's arbiter organisation, while an arbitration schema is set. Returns that schema,
    ///      or 0 when the path is closed (no arbiter named, no schema set, or other attestations).
    function _arbitrationSchemaFor(bytes32 orderId, PoVTypes.Attestation[] calldata attestations)
        private
        view
        returns (bytes32 schemaId)
    {
        bytes32 arbiterOrg = _marketOrders[orderId].arbiterOrg;
        schemaId = _arbitrationSchemaId;
        if (
            arbiterOrg == bytes32(0) || schemaId == bytes32(0) || attestations.length != 1
                || _orgOf(attestations[0].attestor) != arbiterOrg
        ) return bytes32(0);
    }

    function _orgOf(address attestor) private view returns (bytes32) {
        return IPoVRegistry(registry).getAttestor(appId, attestor).orgId;
    }

    /// @dev Every ACCEPTED sub-supplier of the milestone can receive USDvf now (transfers open, or
    ///      a participant). OFFERED ones lapse at settlement and are not paid, so not checked.
    function _subSuppliersCanReceive(bytes32 orderId, bytes32 milestoneId) private view returns (bool) {
        uint256 count = _marketMilestones[orderId][milestoneId].allocationCount;
        if (count == 0) return true;
        if (IEDSD(edsd).transfersOpen()) return true;
        AllocationData[16] storage list = _allocations[orderId][milestoneId];
        for (uint256 i = 0; i < count; ++i) {
            AllocationData storage a = list[i];
            if (a.status == AllocationStatus.ACCEPTED && !IEDSD(edsd).isParticipant(a.subSupplier)) return false;
        }
        return true;
    }

    /// @dev Run the calldata of this call in `marketModule` by DELEGATECALL and return or revert
    ///      with its result. The module's functions have this contract's signatures.
    function _delegateToMarketModule() private {
        address module = marketModule;
        // Memory-safe: it uses memory from the free memory pointer on as scratch space and ends
        // the call (return or revert) right after.
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            calldatacopy(ptr, 0, calldatasize())
            let ok := delegatecall(gas(), module, ptr, calldatasize(), 0, 0)
            returndatacopy(ptr, 0, returndatasize())
            if iszero(ok) { revert(ptr, returndatasize()) }
            return(ptr, returndatasize())
        }
    }

    /// @dev Like `_delegateToMarketModule`, for a function without return value guarded by a
    ///      modifier with code after the body (nonReentrant): reverts with the module's revert
    ///      data, otherwise returns to the caller normally so that the modifier completes.
    function _delegateToMarketModuleNoReturn() private {
        (bool ok, bytes memory ret) = marketModule.delegatecall(msg.data);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 0x20), mload(ret))
            }
        }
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
        recipients[0] = _treasury;
        recipients[1] = _burnReserve;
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
}
