// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {PoVTypes} from "../libraries/PoVTypes.sol";
import {CentMath} from "../libraries/CentMath.sol";
import {IPoVRegistry} from "../interfaces/IPoVRegistry.sol";
import {IEDSD} from "../interfaces/IEDSD.sol";
import {ITradeSettlement} from "../interfaces/ITradeSettlement.sol";
import {TradeSettlementStorage} from "./TradeSettlementStorage.sol";

/// @title TradeSettlementMarket — operator functions of market orders, run inside TradeSettlement
/// @notice Holds the code of `createMarketOrder`, `allocate`, `acceptAllocation`,
///         `revokeAllocation`, `setMaxAdvanceBps` and `setArbitrationSchema` so that `TradeSettlement` stays within the contract size limit.
///         `TradeSettlement` creates this contract in its constructor (its address is an
///         immutable there, `marketModule()`) and runs these functions only by DELEGATECALL,
///         after its own role and pause checks: the code acts on `TradeSettlement`'s storage
///         (same layout, `TradeSettlementStorage`), at `TradeSettlement`'s address, and emits
///         `ITradeSettlement` events and errors from there. Called directly, every function
///         reverts (`OnlyDelegateCall`); this contract holds no funds and no role anywhere.
///
///         None of these functions moves USDvf: they only read EDSD (participant list) and the PoV
///         registry (schemas), and write order, milestone and allocation records.
/// @dev Not upgradeable. The function signatures equal those of `ITradeSettlement`, so
///      `TradeSettlement` forwards its calldata unchanged.
contract TradeSettlementMarket is TradeSettlementStorage {
    /// @dev A function of this module was called directly instead of by DELEGATECALL from its
    ///      TradeSettlement.
    error OnlyDelegateCall();

    address private immutable _self;
    address private immutable _edsd;
    address private immutable _registry;
    bytes32 private immutable _appId;

    /// @param edsd_     EDSD token of the TradeSettlement that creates this module
    /// @param registry_ PoV registry behind its gate
    /// @param appId_    its PoV application
    constructor(address edsd_, address registry_, bytes32 appId_) {
        _self = address(this);
        _edsd = edsd_;
        _registry = registry_;
        _appId = appId_;
    }

    modifier onlyDelegateCall() {
        if (address(this) == _self) revert OnlyDelegateCall();
        _;
    }

    // ─── createMarketOrder ──────────────────────────────────────────────────────

    /// @notice See ITradeSettlement.createMarketOrder. Role and pause checked by TradeSettlement.
    function createMarketOrder(
        bytes32 orderId,
        address supplier,
        bytes32 corridorId,
        uint256 totalValue,
        bytes32 clientOrg,
        bytes32 arbiterOrg,
        bytes32 groupRef,
        ITradeSettlement.MarketMilestoneInput[] calldata milestones
    ) external onlyDelegateCall {
        if (orderId == bytes32(0)) revert ITradeSettlement.ZeroOrderId();
        OrderData storage o = _orders[orderId];
        if (o.status != ITradeSettlement.OrderStatus.NONE) revert ITradeSettlement.OrderExists(orderId);
        // The supplier rules of createOrder.
        if (supplier == address(0)) revert ITradeSettlement.ZeroAddress();
        if (supplier == _treasury || supplier == _burnReserve) revert ITradeSettlement.SupplierIsFeeRecipient(supplier);
        if (_cannotUseEdsd(supplier, _edsd)) revert ITradeSettlement.SupplierNotAllowed(supplier);
        if (totalValue == 0) revert ITradeSettlement.ZeroTotalValue();
        if (totalValue > type(uint160).max) revert ITradeSettlement.TotalValueTooLarge(totalValue);
        CentMath.requireWholeCents(totalValue);
        uint256 n = milestones.length;
        if (n == 0 || n > _MAX_MARKET_MILESTONES) revert ITradeSettlement.InvalidMilestoneCount(n);
        if (clientOrg == bytes32(0)) revert ITradeSettlement.ZeroOrg();

        uint16 maxAdvance = _maxAdvanceBps;
        o.supplier = supplier;
        o.corridorId = corridorId;
        o.totalValue = totalValue;
        o.status = ITradeSettlement.OrderStatus.CREATED;
        o.milestoneCount = uint16(n);
        o.openCount = uint16(n);
        o.market = true;
        MarketOrderData storage mo = _marketOrders[orderId];
        mo.clientOrg = clientOrg;
        mo.arbiterOrg = arbiterOrg;
        mo.maxAdvanceBps = maxAdvance;
        _orderCount += 1;

        emit ITradeSettlement.OrderCreated(orderId, supplier, corridorId, totalValue, uint16(n));
        emit ITradeSettlement.MarketOrderCreated(orderId, clientOrg, arbiterOrg, groupRef, maxAdvance);

        uint256 sum;
        uint256 advance;
        for (uint256 i = 0; i < n; ++i) {
            ITradeSettlement.MarketMilestoneInput calldata m = milestones[i];
            uint256 amount = _checkMilestone(orderId, m, totalValue, clientOrg, arbiterOrg);
            sum += amount; // ≤ 64 amounts, each ≤ totalValue ≤ type(uint160).max: no overflow
            if (m.independentOrg == bytes32(0)) advance += amount;
        }
        if (sum != totalValue) revert ITradeSettlement.AmountsNotTotal(sum, totalValue);
        uint256 maxAmount = (uint256(maxAdvance) * totalValue) / _BPS;
        if (advance > maxAmount) revert ITradeSettlement.AdvanceCapExceeded(advance, maxAmount);
    }

    /// @dev Checks one milestone of `createMarketOrder`, stores it and returns its amount.
    function _checkMilestone(
        bytes32 orderId,
        ITradeSettlement.MarketMilestoneInput calldata m,
        uint256 totalValue,
        bytes32 clientOrg,
        bytes32 arbiterOrg
    ) private returns (uint256 amount) {
        bytes32 milestoneId = m.milestoneId;
        if (milestoneId == bytes32(0)) revert ITradeSettlement.ZeroMilestoneId();
        amount = m.amount;
        if (amount == 0) revert ITradeSettlement.ZeroTranche(milestoneId);
        // Checked here so that the sum of the caller cannot overflow; the exact sum is checked there.
        if (amount > totalValue) revert ITradeSettlement.AmountsNotTotal(amount, totalValue);
        CentMath.requireWholeCents(amount);
        MilestoneData storage ms = _milestones[orderId][milestoneId];
        if (ms.status != ITradeSettlement.MilestoneStatus.NONE) revert ITradeSettlement.DuplicateMilestone(milestoneId);

        bytes32 schemaId = m.schemaId;
        PoVTypes.Schema memory schema = IPoVRegistry(_registry).getSchema(_appId, schemaId);
        if (!schema.active) revert ITradeSettlement.SchemaNotActive(schemaId);
        // As in createOrder: money is released only on shared ("global") facts.
        if (!schema.globalFact) revert ITradeSettlement.SchemaNotGlobal(schemaId);

        // The approvers of the milestone: the client and an independent organisation, or the
        // client alone (advance). settle accepts exactly these organisations, so the schema must
        // ask for exactly that many attestations.
        bytes32 independentOrg = m.independentOrg;
        if (independentOrg == clientOrg || (independentOrg != bytes32(0) && independentOrg == arbiterOrg)) {
            revert ITradeSettlement.ApproverOrgsNotDistinct(milestoneId);
        }
        uint256 approvers = independentOrg == bytes32(0) ? 1 : 2;
        if (schema.requiredRoles.length != approvers || schema.minAttestations != approvers) {
            revert ITradeSettlement.SchemaApproverMismatch(milestoneId, schemaId);
        }

        ms.weightBps = uint16((amount * _BPS) / totalValue); // informational; ≤ 10000
        ms.schemaId = schemaId;
        ms.status = ITradeSettlement.MilestoneStatus.PENDING;
        ms.amount = uint160(amount); // amount <= totalValue <= type(uint160).max
        if (independentOrg != bytes32(0)) _marketMilestones[orderId][milestoneId].independentOrg = independentOrg;
        _milestoneIds[orderId].push(milestoneId);

        emit ITradeSettlement.MarketMilestoneSet(orderId, milestoneId, amount, schemaId, independentOrg);
    }

    // ─── Allocations ────────────────────────────────────────────────────────────

    /// @notice See ITradeSettlement.allocate. Role and pause checked by TradeSettlement.
    function allocate(bytes32 orderId, bytes32 milestoneId, address subSupplier, uint256 amount, bool accepted, bytes32 ref)
        external
        onlyDelegateCall
        returns (uint8 index)
    {
        OrderData storage o = _marketOrder(orderId);
        if (o.status != ITradeSettlement.OrderStatus.FUNDED) revert ITradeSettlement.OrderNotFunded(orderId, o.status);
        MilestoneData storage ms = _pendingMilestone(orderId, milestoneId);

        // Who can receive a part of the tranche at settlement: not a party that already takes a
        // share of it (the supplier, the fee recipients), and not an address that could never
        // move USDvf; and, while transfers are closed, only a participant (checked again at
        // settlement, where it counts).
        if (
            subSupplier == address(0) || subSupplier == o.supplier || subSupplier == _treasury
                || subSupplier == _burnReserve || subSupplier == _self || _cannotUseEdsd(subSupplier, _edsd)
        ) revert ITradeSettlement.SubSupplierNotAllowed(subSupplier);
        if (!_canReceive(subSupplier)) revert ITradeSettlement.SubSupplierNotParticipant(subSupplier);

        if (amount == 0) revert ITradeSettlement.ZeroAmount();
        if (amount > type(uint88).max) revert ITradeSettlement.AllocationTooLarge(amount);
        CentMath.requireWholeCents(amount);
        if (accepted && ref == bytes32(0)) revert ITradeSettlement.ZeroReference();

        MarketMilestoneData storage mm = _marketMilestones[orderId][milestoneId];
        uint8 count = mm.allocationCount;
        if (count >= _MAX_ALLOCATIONS) revert ITradeSettlement.AllocationLimitReached(milestoneId);
        AllocationData[16] storage list = _allocations[orderId][milestoneId];
        for (uint256 i = 0; i < count; ++i) {
            AllocationData storage a = list[i];
            if (a.subSupplier == subSupplier && _isLive(a.status)) {
                revert ITradeSettlement.DuplicateSubSupplier(subSupplier);
            }
        }

        // Capacity (M-1): what is allocated never exceeds the tranche minus the release fee at
        // the order's rate (uncapped, so never below the fee actually taken at settlement).
        uint256 tranche = ms.amount;
        uint256 live = mm.allocatedLive;
        uint256 available = tranche - CentMath.fee(tranche, o.feeRateBps) - live;
        if (amount > available) revert ITradeSettlement.AllocationExceedsTranche(amount, available);

        index = count;
        list[index] = AllocationData({
            subSupplier: subSupplier,
            status: accepted ? ITradeSettlement.AllocationStatus.ACCEPTED : ITradeSettlement.AllocationStatus.OFFERED,
            amount: uint88(amount)
        });
        mm.allocatedLive = uint160(live + amount); // ≤ tranche
        mm.allocationCount = count + 1;

        emit ITradeSettlement.AllocationOffered(orderId, milestoneId, index, subSupplier, amount, accepted, ref);
    }

    /// @notice See ITradeSettlement.acceptAllocation. Role and pause checked by TradeSettlement.
    function acceptAllocation(bytes32 orderId, bytes32 milestoneId, uint8 index, bytes32 ref) external onlyDelegateCall {
        _marketOrder(orderId);
        _pendingMilestone(orderId, milestoneId);
        if (ref == bytes32(0)) revert ITradeSettlement.ZeroReference();
        AllocationData storage a = _allocation(orderId, milestoneId, index);
        if (a.status != ITradeSettlement.AllocationStatus.OFFERED) revert ITradeSettlement.AllocationNotOffered(index, a.status);
        a.status = ITradeSettlement.AllocationStatus.ACCEPTED;
        emit ITradeSettlement.AllocationAccepted(orderId, milestoneId, index, a.subSupplier, ref);
    }

    /// @notice See ITradeSettlement.revokeAllocation. Role checked by TradeSettlement; works while paused.
    function revokeAllocation(
        bytes32 orderId,
        bytes32 milestoneId,
        uint8 index,
        ITradeSettlement.RevokeReason reason,
        bytes32 ref
    ) external onlyDelegateCall {
        _marketOrder(orderId);
        _pendingMilestone(orderId, milestoneId);
        AllocationData storage a = _allocation(orderId, milestoneId, index);
        ITradeSettlement.AllocationStatus status = a.status;
        if (!_isLive(status)) revert ITradeSettlement.AllocationNotLive(index, status);
        if (status == ITradeSettlement.AllocationStatus.ACCEPTED) {
            // An accepted allocation is the sub-supplier's: it goes only with its consent or a
            // dispute decision, and the reference of that record.
            if (reason == ITradeSettlement.RevokeReason.OFFER_WITHDRAWN) {
                revert ITradeSettlement.RevokeReasonNotAllowed(index, reason);
            }
            if (ref == bytes32(0)) revert ITradeSettlement.ZeroReference();
        }
        a.status = ITradeSettlement.AllocationStatus.REVOKED;
        uint256 amount = a.amount;
        MarketMilestoneData storage mm = _marketMilestones[orderId][milestoneId];
        mm.allocatedLive -= uint160(amount);
        emit ITradeSettlement.AllocationRevoked(orderId, milestoneId, index, a.subSupplier, amount, reason, ref);
    }

    // ─── Admin parameters ───────────────────────────────────────────────────────

    /// @notice See ITradeSettlement.setMaxAdvanceBps. Role checked by TradeSettlement.
    function setMaxAdvanceBps(uint16 bps) external onlyDelegateCall {
        if (bps > _MAX_ADVANCE_BPS) revert ITradeSettlement.AdvanceLimitTooHigh(bps);
        _maxAdvanceBps = bps;
        emit ITradeSettlement.MaxAdvanceBpsSet(bps);
    }

    /// @notice See ITradeSettlement.setArbitrationSchema. Role checked by TradeSettlement.
    function setArbitrationSchema(bytes32 schemaId) external onlyDelegateCall {
        if (schemaId != bytes32(0)) {
            PoVTypes.Schema memory schema = IPoVRegistry(_registry).getSchema(_appId, schemaId);
            if (!schema.active || !schema.globalFact || schema.requiredRoles.length != 1) {
                revert ITradeSettlement.InvalidArbitrationSchema(schemaId);
            }
        }
        _arbitrationSchemaId = schemaId;
        emit ITradeSettlement.ArbitrationSchemaSet(schemaId);
    }

    // ─── Internal ───────────────────────────────────────────────────────────────

    function _marketOrder(bytes32 orderId) private view returns (OrderData storage o) {
        o = _orders[orderId];
        if (o.status == ITradeSettlement.OrderStatus.NONE) revert ITradeSettlement.OrderNotFound(orderId);
        if (!o.market) revert ITradeSettlement.NotMarketOrder(orderId);
    }

    function _pendingMilestone(bytes32 orderId, bytes32 milestoneId) private view returns (MilestoneData storage ms) {
        ms = _milestones[orderId][milestoneId];
        ITradeSettlement.MilestoneStatus status = ms.status;
        if (status == ITradeSettlement.MilestoneStatus.NONE) revert ITradeSettlement.MilestoneNotFound(orderId, milestoneId);
        if (status != ITradeSettlement.MilestoneStatus.PENDING) {
            revert ITradeSettlement.MilestoneNotPending(orderId, milestoneId, status);
        }
    }

    function _allocation(bytes32 orderId, bytes32 milestoneId, uint8 index) private view returns (AllocationData storage) {
        if (index >= _marketMilestones[orderId][milestoneId].allocationCount) {
            revert ITradeSettlement.AllocationNotFound(milestoneId, index);
        }
        return _allocations[orderId][milestoneId][index];
    }

    function _isLive(ITradeSettlement.AllocationStatus status) private pure returns (bool) {
        return status == ITradeSettlement.AllocationStatus.OFFERED || status == ITradeSettlement.AllocationStatus.ACCEPTED;
    }

    /// @dev Whether EDSD would let `account` receive: transfers open, or a participant.
    function _canReceive(address account) private view returns (bool) {
        return IEDSD(_edsd).transfersOpen() || IEDSD(_edsd).isParticipant(account);
    }
}
