// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {ITradeSettlement} from "../interfaces/ITradeSettlement.sol";

/// @title TradeSettlementStorage — the state of TradeSettlement, shared with its market module
/// @notice Abstract: declares the storage of `TradeSettlement` and nothing else. Both
///         `TradeSettlement` and `TradeSettlementMarket` inherit it FIRST, so every variable here
///         has the same slot in both; `TradeSettlement` runs the module's code with DELEGATECALL
///         on its own storage. A contract inheriting this must not declare state of its own
///         before it (the order of the bases decides the slots).
/// @dev Not upgradeable; the layout is fixed per deployment.
///
///      Storage is laid out for the cost of `settle`: an order's supplier, status, counters, fee
///      terms and market flag share one slot; a milestone's tranche and its per-tranche fee cap
///      share one slot; a settled milestone keeps only what cannot be derived (record, receipt id,
///      fee and, packed with its status, treasury share and time); a receipt is stored as a
///      pointer to its milestone. The market data of an order and of a milestone live in their
///      own mappings, so an ordinary order reads no extra slot.
abstract contract TradeSettlementStorage {
    // ─── Constants shared with the module ───────────────────────────────────────
    uint256 internal constant _BPS = 10_000;
    uint256 internal constant _MAX_ALLOCATIONS = 16;
    uint256 internal constant _MAX_MARKET_MILESTONES = 64;
    uint256 internal constant _MAX_MILESTONE_ENTRIES = 128;
    uint256 internal constant _MAX_ADVANCE_BPS = 5000;
    /// @dev The OP Stack predeploy range on L2 (L2StandardBridge, L2CrossDomainMessenger,
    ///      L2ToL1MessagePasser, fee vaults, …): 0x4200…0000 to 0x4200…07ff.
    uint160 internal constant _PREDEPLOY_FIRST = uint160(0x4200000000000000000000000000000000000000);
    uint160 internal constant _PREDEPLOY_LAST = _PREDEPLOY_FIRST + 0x7ff;

    /// @dev An order as stored (`getOrder` returns the public `Order`).
    struct OrderData {
        // slot 0
        address supplier;
        ITradeSettlement.OrderStatus status; // NONE ⇔ the order does not exist
        uint16 milestoneCount;
        uint16 openCount;        // milestones still PENDING
        uint16 settledCount;     // milestones SETTLED
        uint16 feeRateBps;          // fee terms, copied from the fee router at funding and
        uint16 feeCumulativeCapBps; // never written again (both zero until the order is funded)
        bool market;             // created with createMarketOrder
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
        ITradeSettlement.MilestoneStatus status; // NONE ⇔ the milestone does not exist
        bool frozen;
        uint64 settledAt;
        uint160 treasuryAmount;  // treasury share of the (release) fee; the burn-reserve share is
                                 // fee - treasuryAmount. Fits: treasuryAmount <= fee <= amount <=
                                 // order total <= type(uint160).max
        // slot 1
        uint160 amount;          // the tranche; fits: amount <= order total <= type(uint160).max
        uint96 feeCap;           // per-tranche fee cap, copied from the fee router at funding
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

    /// @dev The market part of an order (3 slots).
    struct MarketOrderData {
        bytes32 clientOrg;
        bytes32 arbiterOrg;
        uint16 maxAdvanceBps;
        uint16 transferFeeBps;       // fixed at funding
        uint16 transferFeeCapBps;    // fixed at funding
        uint160 transferFeesCharged; // ≤ Σ allocations ≤ order total ≤ type(uint160).max
    }

    /// @dev The market part of a milestone (3 slots).
    struct MarketMilestoneData {
        bytes32 independentOrg;
        uint160 allocatedLive;       // Σ OFFERED + ACCEPTED; ≤ tranche ≤ type(uint160).max
        uint8 allocationCount;       // entries ever created, revoked included; ≤ 16
        uint96 transferFee;          // ≤ 16 × type(uint88).max < 2^92
    }

    /// @dev One allocation, one slot. Stored statuses: OFFERED, ACCEPTED, REVOKED.
    struct AllocationData {
        address subSupplier;
        ITradeSettlement.AllocationStatus status;
        uint88 amount;
    }

    // ─── State ──────────────────────────────────────────────────────────────────
    address internal _treasury;
    address internal _burnReserve;
    uint256 internal _receiptCount;
    uint256 internal _orderCount;

    mapping(bytes32 orderId => OrderData) internal _orders;
    mapping(bytes32 orderId => bytes32[]) internal _milestoneIds;
    mapping(bytes32 orderId => mapping(bytes32 milestoneId => MilestoneData)) internal _milestones;
    mapping(bytes32 receiptId => ReceiptRef) internal _receiptRefs;

    // Market orders.
    uint16 internal _maxAdvanceBps;
    bytes32 internal _arbitrationSchemaId;
    mapping(bytes32 orderId => MarketOrderData) internal _marketOrders;
    mapping(bytes32 orderId => mapping(bytes32 milestoneId => MarketMilestoneData)) internal _marketMilestones;
    mapping(bytes32 orderId => mapping(bytes32 milestoneId => AllocationData[16])) internal _allocations;

    // ─── Shared helpers ─────────────────────────────────────────────────────────

    /// @dev True for an address that could never move EDSD it holds: an OP Stack predeploy
    ///      (the L2StandardBridge, for one, holds tokens only against its `deposits` accounting
    ///      and has no function that sends its own balance), the EDSD contract itself, or this
    ///      contract (TradeSettlement; also when run by DELEGATECALL from the module), which has
    ///      no function that moves EDSD.
    function _cannotUseEdsd(address account, address edsd_) internal view returns (bool) {
        uint160 a = uint160(account);
        return (a >= _PREDEPLOY_FIRST && a <= _PREDEPLOY_LAST) || account == edsd_ || account == address(this);
    }
}
