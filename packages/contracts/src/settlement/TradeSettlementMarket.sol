// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {PoVTypes} from "../libraries/PoVTypes.sol";
import {CentMath} from "../libraries/CentMath.sol";
import {IPoVRegistry} from "../interfaces/IPoVRegistry.sol";
import {IEDSD} from "../interfaces/IEDSD.sol";
import {IFeeRouter} from "../interfaces/IFeeRouter.sol";
import {ITradeSettlement} from "../interfaces/ITradeSettlement.sol";
import {TradeSettlementStorage} from "./TradeSettlementStorage.sol";

/// @title TradeSettlementMarket — operator functions of market orders, run inside TradeSettlement
/// @notice Holds the code of `createMarketOrder`, `allocate`, `acceptAllocation`,
///         `revokeAllocation`, `amendMilestones`, `setMaxAdvanceBps` and `setArbitrationSchema`
///         so that `TradeSettlement` stays within the contract size limit.
///         `TradeSettlement` creates this contract in its constructor (its address is an
///         immutable there, `marketModule()`) and runs these functions only by DELEGATECALL,
///         after its own role and pause checks: the code acts on `TradeSettlement`'s storage
///         (same layout, `TradeSettlementStorage`), at `TradeSettlement`'s address, and emits
///         `ITradeSettlement` events and errors from there. Called directly, every function
///         reverts (`OnlyDelegateCall`); this contract holds no funds and no role anywhere.
///
///         None of these functions moves USDvf to anyone: they read EDSD (participant list, locks)
///         and the PoV registry (schemas, attestor organisations) and write order, milestone and
///         allocation records; `amendMilestones` also reclaims the locks of the milestones it
///         replaces and mints the locks of the new ones, in the supplier's wallet, as
///         `cancelOrder` and `fundMarketOrder` do.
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
        // The arbiter, when there is one, is a separate organisation: not the client, and not
        // the supplier when the supplier's address is an attestor of this application (the only
        // organisation of a supplier known on-chain). Independent organisations: per milestone.
        if (arbiterOrg != bytes32(0)) {
            if (arbiterOrg == clientOrg || arbiterOrg == IPoVRegistry(_registry).getAttestor(_appId, supplier).orgId) {
                revert ITradeSettlement.ArbiterOrgNotDistinct(arbiterOrg);
            }
        }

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
            uint256 amount = m.amount;
            _addMilestone(orderId, m.milestoneId, amount, m.schemaId, m.independentOrg, clientOrg, arbiterOrg, totalValue);
            sum += amount; // ≤ 64 amounts, each ≤ totalValue ≤ type(uint160).max: no overflow
            if (m.independentOrg == bytes32(0)) advance += amount;
        }
        if (sum != totalValue) revert ITradeSettlement.AmountsNotTotal(sum, totalValue);
        uint256 maxAmount = (uint256(maxAdvance) * totalValue) / _BPS;
        if (advance > maxAmount) revert ITradeSettlement.AdvanceCapExceeded(advance, maxAmount);
    }

    /// @dev Checks one new milestone (of `createMarketOrder`, or of `amendMilestones` when
    ///      `totalValue` is 0) and stores it as PENDING. `totalValue` bounds the amount and gives
    ///      the informational weight; an amendment's milestone has weight 0 and is bounded by
    ///      type(uint160).max.
    function _addMilestone(
        bytes32 orderId,
        bytes32 milestoneId,
        uint256 amount,
        bytes32 schemaId,
        bytes32 independentOrg,
        bytes32 clientOrg,
        bytes32 arbiterOrg,
        uint256 totalValue
    ) private {
        if (milestoneId == bytes32(0)) revert ITradeSettlement.ZeroMilestoneId();
        if (amount == 0) revert ITradeSettlement.ZeroTranche(milestoneId);
        if (totalValue == 0) {
            if (amount > type(uint160).max) revert ITradeSettlement.TotalValueTooLarge(amount);
        } else if (amount > totalValue) {
            // Checked here so that the sum of the caller cannot overflow; the exact sum is checked there.
            revert ITradeSettlement.AmountsNotTotal(amount, totalValue);
        }
        CentMath.requireWholeCents(amount);
        MilestoneData storage ms = _milestones[orderId][milestoneId];
        if (ms.status != ITradeSettlement.MilestoneStatus.NONE) revert ITradeSettlement.DuplicateMilestone(milestoneId);

        PoVTypes.Schema memory schema = IPoVRegistry(_registry).getSchema(_appId, schemaId);
        if (!schema.active) revert ITradeSettlement.SchemaNotActive(schemaId);
        // As in createOrder: money is released only on shared ("global") facts.
        if (!schema.globalFact) revert ITradeSettlement.SchemaNotGlobal(schemaId);

        // The approvers of the milestone: the client and an independent organisation, or the
        // client alone (advance). settle accepts exactly these organisations, so the schema must
        // ask for exactly that many attestations.
        if (independentOrg == clientOrg || (independentOrg != bytes32(0) && independentOrg == arbiterOrg)) {
            revert ITradeSettlement.ApproverOrgsNotDistinct(milestoneId);
        }
        uint256 approvers = independentOrg == bytes32(0) ? 1 : 2;
        if (schema.requiredRoles.length != approvers || schema.minAttestations != approvers) {
            revert ITradeSettlement.SchemaApproverMismatch(milestoneId, schemaId);
        }

        // informational; ≤ 10000; 0 for a milestone created by an amendment
        if (totalValue != 0) ms.weightBps = uint16((amount * _BPS) / totalValue);
        ms.schemaId = schemaId;
        ms.status = ITradeSettlement.MilestoneStatus.PENDING;
        ms.amount = uint160(amount); // amount <= type(uint160).max (checked above or by the caller)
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

        // Who can receive a part of the tranche at settlement, and how much (see _checkAllocation).
        _checkAllocation(o, subSupplier, amount);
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

    // ─── Term change ────────────────────────────────────────────────────────────

    /// @notice See ITradeSettlement.amendMilestones. Role, pause and reentrancy checked by
    ///         TradeSettlement.
    /// @dev Order of work: (1) every PENDING milestone becomes REPLACED and its lock is reclaimed
    ///      (as `cancelOrder` does); (2) the new milestones and their allocations are checked and
    ///      written; (3) the order-level rules (top-up reference, total, advance cap, counts) are
    ///      checked and the order written; (4) only then the new locks are minted. Any revert
    ///      undoes the whole call.
    function amendMilestones(
        bytes32 orderId,
        ITradeSettlement.AmendedMilestoneInput[] calldata replacement,
        bytes32 amendRef,
        bytes32 topUpRef
    ) external onlyDelegateCall {
        OrderData storage o = _marketOrder(orderId);
        if (o.status != ITradeSettlement.OrderStatus.FUNDED) revert ITradeSettlement.OrderNotFunded(orderId, o.status);
        if (amendRef == bytes32(0)) revert ITradeSettlement.ZeroReference();
        uint256 n = replacement.length;
        // A FUNDED order always has a PENDING milestone (the last one to leave PENDING closes it).
        if (n == 0 || o.openCount == 0) revert ITradeSettlement.NothingToAmend(orderId);
        uint256 entries = uint256(o.milestoneCount) + n;
        if (entries > _MAX_MILESTONE_ENTRIES) revert ITradeSettlement.TooManyMilestoneEntries(entries);

        // (1) Replace.
        (uint256 oldRemaining, uint256 kept, uint256 advance) = _replacePending(orderId, amendRef);
        if (kept + n > _MAX_MARKET_MILESTONES) revert ITradeSettlement.InvalidMilestoneCount(kept + n);

        // (2) The new milestones.
        uint256 newRemaining;
        {
            MarketOrderData storage mo = _marketOrders[orderId];
            bytes32 clientOrg = mo.clientOrg;
            bytes32 arbiterOrg = mo.arbiterOrg;
            address feeRouter = ITradeSettlement(address(this)).feeRouter();
            for (uint256 i = 0; i < n; ++i) {
                ITradeSettlement.AmendedMilestoneInput calldata m = replacement[i];
                bytes32 milestoneId = m.milestoneId;
                uint256 amount = m.amount;
                _addMilestone(orderId, milestoneId, amount, m.schemaId, m.independentOrg, clientOrg, arbiterOrg, 0);
                newRemaining += amount; // ≤ 64 amounts ≤ type(uint160).max each: no overflow
                if (m.independentOrg == bytes32(0)) advance += amount;
                MilestoneData storage ms = _milestones[orderId][milestoneId];
                // The per-tranche cap, as fundMarketOrder stores it (the router's tiers are constants).
                uint256 cap = IFeeRouter(feeRouter).trancheCap(amount);
                ms.feeCap = cap > type(uint96).max ? type(uint96).max : uint96(cap);
                if (m.frozen) {
                    ms.frozen = true;
                    emit ITradeSettlement.MilestoneFrozen(orderId, milestoneId, true, "amendment");
                }
                _amendAllocations(o, orderId, milestoneId, amount, m.allocations, amendRef);
            }
        }

        // (3) The order.
        if (newRemaining > oldRemaining && topUpRef == bytes32(0)) revert ITradeSettlement.TopUpRefRequired();
        uint256 total = o.totalValue - oldRemaining + newRemaining;
        if (total > type(uint160).max) revert ITradeSettlement.TotalValueTooLarge(total);
        uint256 maxAmount = (uint256(_marketOrders[orderId].maxAdvanceBps) * total) / _BPS;
        if (advance > maxAmount) revert ITradeSettlement.AdvanceCapExceeded(advance, maxAmount);
        o.totalValue = total;
        o.milestoneCount = uint16(entries); // ≤ 128
        o.openCount = uint16(n);

        // (4) The new locks, in the supplier's wallet, against the amendment reference.
        address supplier = o.supplier;
        for (uint256 i = 0; i < n; ++i) {
            bytes32 milestoneId = replacement[i].milestoneId;
            IEDSD(_edsd).mintLocked(supplier, _subject(orderId, milestoneId), replacement[i].amount, amendRef);
        }

        emit ITradeSettlement.MilestonesAmended(orderId, amendRef, topUpRef, oldRemaining, newRemaining, total);
    }

    /// @dev Marks every PENDING milestone of the order REPLACED and reclaims its lock under
    ///      `amendRef`. Returns the sum of their amounts, and, over the milestones that stay
    ///      (SETTLED, CANCELLED), their number and the sum of the advance ones.
    function _replacePending(bytes32 orderId, bytes32 amendRef)
        private
        returns (uint256 oldRemaining, uint256 kept, uint256 keptAdvance)
    {
        bytes32[] storage ids = _milestoneIds[orderId];
        uint256 count = ids.length;
        for (uint256 i = 0; i < count; ++i) {
            bytes32 milestoneId = ids[i];
            MilestoneData storage ms = _milestones[orderId][milestoneId];
            ITradeSettlement.MilestoneStatus status = ms.status;
            if (status == ITradeSettlement.MilestoneStatus.REPLACED) continue;
            uint256 amount = ms.amount;
            if (status == ITradeSettlement.MilestoneStatus.PENDING) {
                ms.status = ITradeSettlement.MilestoneStatus.REPLACED;
                oldRemaining += amount;
                // A lock EDSD's admin already burned (`reclaimFor`) is not burned again (as in cancel).
                bytes32 lockId = _subject(orderId, milestoneId);
                if (IEDSD(_edsd).getLock(address(this), lockId).state != IEDSD.LockState.RECLAIMED) {
                    IEDSD(_edsd).reclaim(lockId, amendRef);
                }
                emit ITradeSettlement.MilestoneReplaced(orderId, milestoneId, amount, amendRef);
            } else {
                ++kept;
                if (_marketMilestones[orderId][milestoneId].independentOrg == bytes32(0)) keptAdvance += amount;
            }
        }
    }

    /// @dev The allocations of a milestone created by an amendment: each ACCEPTED (consent under
    ///      `ref`), under the rules of `allocate`.
    function _amendAllocations(
        OrderData storage o,
        bytes32 orderId,
        bytes32 milestoneId,
        uint256 tranche,
        ITradeSettlement.AllocationInput[] calldata list,
        bytes32 ref
    ) private {
        uint256 k = list.length;
        if (k == 0) return;
        if (k > _MAX_ALLOCATIONS) revert ITradeSettlement.AllocationLimitReached(milestoneId);
        uint256 capacity = tranche - CentMath.fee(tranche, o.feeRateBps);
        AllocationData[16] storage stored = _allocations[orderId][milestoneId];
        uint256 live;
        for (uint256 i = 0; i < k; ++i) {
            address sub = list[i].subSupplier;
            uint256 amount = list[i].amount;
            _checkAllocation(o, sub, amount);
            for (uint256 j = 0; j < i; ++j) {
                if (list[j].subSupplier == sub) revert ITradeSettlement.DuplicateSubSupplier(sub);
            }
            if (amount > capacity - live) revert ITradeSettlement.AllocationExceedsTranche(amount, capacity - live);
            live += amount;
            stored[i] = AllocationData({
                subSupplier: sub,
                status: ITradeSettlement.AllocationStatus.ACCEPTED,
                amount: uint88(amount)
            });
            emit ITradeSettlement.AllocationOffered(orderId, milestoneId, uint8(i), sub, amount, true, ref);
        }
        MarketMilestoneData storage mm = _marketMilestones[orderId][milestoneId];
        mm.allocatedLive = uint160(live); // ≤ tranche
        mm.allocationCount = uint8(k); // ≤ 16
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
            if (!schema.active || !schema.globalFact || schema.requiredRoles.length != 1 || schema.minAttestations != 1) {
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

    /// @dev The rules of `allocate` (and of an amendment's allocations) for who can receive a part
    ///      of a tranche and how much: not a party that already takes a share of it (the
    ///      supplier, the fee recipients), not an address that could never move USDvf; while
    ///      transfers are closed, only a participant (checked again at settlement, where it
    ///      counts); 0 < amount ≤ type(uint88).max, whole cents.
    function _checkAllocation(OrderData storage o, address subSupplier, uint256 amount) private view {
        if (
            subSupplier == address(0) || subSupplier == o.supplier || subSupplier == _treasury
                || subSupplier == _burnReserve || subSupplier == _self || _cannotUseEdsd(subSupplier, _edsd)
        ) revert ITradeSettlement.SubSupplierNotAllowed(subSupplier);
        if (!_canReceive(subSupplier)) revert ITradeSettlement.SubSupplierNotParticipant(subSupplier);
        if (amount == 0) revert ITradeSettlement.ZeroAmount();
        if (amount > type(uint88).max) revert ITradeSettlement.AllocationTooLarge(amount);
        CentMath.requireWholeCents(amount);
    }

    /// @dev PoV subject and EDSD lock id of a milestone (TradeSettlement.subjectOf).
    function _subject(bytes32 orderId, bytes32 milestoneId) private pure returns (bytes32) {
        return keccak256(abi.encode(orderId, milestoneId));
    }

    function _isLive(ITradeSettlement.AllocationStatus status) private pure returns (bool) {
        return status == ITradeSettlement.AllocationStatus.OFFERED || status == ITradeSettlement.AllocationStatus.ACCEPTED;
    }

    /// @dev Whether EDSD would let `account` receive: transfers open, or a participant.
    function _canReceive(address account) private view returns (bool) {
        return IEDSD(_edsd).transfersOpen() || IEDSD(_edsd).isParticipant(account);
    }
}
