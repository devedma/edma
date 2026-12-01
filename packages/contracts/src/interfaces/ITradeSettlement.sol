// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {PoVTypes} from "../libraries/PoVTypes.sol";

/// @title ITradeSettlement — milestone escrow for purchase orders, the first application on PoV
/// @notice Spec §7. An order is a supplier, a total value and a fixed schedule of milestones.
///         Funding mints the whole order as locked EDSD in the supplier's wallet. Each milestone
///         is released by ONE transaction that verifies the evidence through the PoV gate and,
///         on PASS, releases that milestone's EDSD minus the protocol fee.
///
///         This contract is a registered consumer of one PoV application (`appId`). For a
///         milestone the PoV claim is:
///           appId    = appId()
///           subject  = subjectOf(orderId, milestoneId)
///           schemaId = the schema fixed for that milestone when the order was created
///           povHash, factHash = supplied by the submitter and signed by the attestors
///
///         Invariants (spec §11):
///           I-1/I-4  EDSD of a milestone is released only inside `settle`, only after the gate
///                    returned PASS for that milestone's own subject and schema.
///           I-3      a milestone can settle only when its order is FUNDED (every milestone locked).
///           A-8      a milestone settles at most once.
///
///         Administration and emergency pause (decision D-17). The default admin is a single
///         account (a multisig) that changes hands in two steps with a delay (OpenZeppelin
///         AccessControlDefaultAdminRules). PAUSER_ROLE can `pause`; only the default admin can
///         `unpause`. While paused `createOrder`, `fundOrder` and `settle` revert with
///         `EnforcedPause`; `cancelMilestone`, `cancelOrder` and `setFrozen` keep working so the
///         operator can unwind during an incident.
interface ITradeSettlement {
    enum OrderStatus { NONE, CREATED, FUNDED, COMPLETED, CANCELLED }
    enum MilestoneStatus { NONE, PENDING, SETTLED, CANCELLED }

    struct MilestoneInput {
        bytes32 milestoneId;
        uint16 weightBps;   // share of the order total; all weights of an order sum to 10000
        bytes32 schemaId;   // must be an active schema of this application in the PoV registry
    }

    struct Order {
        address supplier;
        bytes32 corridorId;
        uint256 totalValue;      // in EDSD (6 decimals)
        OrderStatus status;
        uint256 feesCharged;     // protocol fees taken so far on this order
        uint16 milestoneCount;
        uint16 openCount;        // milestones still PENDING
        bytes32 paymentRef;      // set at funding
    }

    struct Milestone {
        uint16 weightBps;
        bytes32 schemaId;
        MilestoneStatus status;
        bool frozen;
        uint256 amount;          // tranche, fixed at order creation
        bytes32 recordId;        // PoV record that released it
        bytes32 receiptId;
    }

    struct Receipt {
        bytes32 receiptId;
        bytes32 recordId;        // PoV record (the proof funds were authorised to move)
        bytes32 orderId;
        bytes32 milestoneId;
        bytes32 corridorId;
        bytes32 povHash;
        address supplier;
        uint256 trancheGross;
        uint256 fee;
        uint256 treasuryAmount;
        uint256 burnReserveAmount;
        uint256 netToSupplier;
        uint64 settledAt;
    }

    event OrderCreated(bytes32 indexed orderId, address indexed supplier, bytes32 corridorId, uint256 totalValue, uint16 milestoneCount);
    event OrderFunded(bytes32 indexed orderId, uint256 totalValue, bytes32 paymentRef);
    event MilestoneSettled(
        bytes32 indexed orderId,
        bytes32 indexed milestoneId,
        bytes32 indexed receiptId,
        bytes32 recordId,
        address supplier,
        uint256 trancheGross,
        uint256 fee,
        uint256 netToSupplier
    );
    event SettlementRejected(bytes32 indexed orderId, bytes32 indexed milestoneId, PoVTypes.Outcome outcome, string reason);
    event MilestoneFrozen(bytes32 indexed orderId, bytes32 indexed milestoneId, bool frozen, string reason);
    event MilestoneCancelled(bytes32 indexed orderId, bytes32 indexed milestoneId, uint256 amount, bytes32 refundRef);
    event OrderCancelled(bytes32 indexed orderId, bytes32 refundRef);
    event OrderCompleted(bytes32 indexed orderId);
    event TreasurySet(address indexed treasury);
    event BurnReserveSet(address indexed burnReserve);

    // ─── Operator ───────────────────────────────────────────────────────────────
    /// @notice Create an order with its full schedule. Reverts unless: orderId unused and non-zero,
    ///         supplier non-zero, 0 < totalValue <= type(uint160).max, 1..32 milestones, milestone ids non-zero and
    ///         distinct, every weight > 0, weights sum to exactly 10000, every schema active in the
    ///         registry for this application. Tranche amounts are fixed here:
    ///         amount_i = totalValue * weight_i / 10000, with the LAST milestone taking the
    ///         remainder so the amounts sum to totalValue exactly. The schedule cannot be changed.
    function createOrder(
        bytes32 orderId,
        address supplier,
        bytes32 corridorId,
        uint256 totalValue,
        MilestoneInput[] calldata milestones
    ) external;

    /// @notice Record that the buyer's funds arrived: mint every milestone's tranche as locked
    ///         EDSD in the supplier's wallet (lock id = subjectOf(orderId, milestoneId)).
    ///         Order must be CREATED; `paymentRef` non-zero. Order becomes FUNDED.
    function fundOrder(bytes32 orderId, bytes32 paymentRef) external;

    /// @notice Freeze or unfreeze a PENDING milestone (e.g. upstream evidence was revoked).
    function setFrozen(bytes32 orderId, bytes32 milestoneId, bool frozen, string calldata reason) external;

    /// @notice Cancel one PENDING milestone of a FUNDED order: its locked EDSD is reclaimed (burned);
    ///         the refund is made off-chain under `refundRef`.
    function cancelMilestone(bytes32 orderId, bytes32 milestoneId, bytes32 refundRef) external;

    /// @notice Cancel an order. CREATED: just marks it CANCELLED. FUNDED: reclaims every PENDING
    ///         milestone; settled milestones stay settled. Order becomes CANCELLED.
    function cancelOrder(bytes32 orderId, bytes32 refundRef) external;

    // ─── Admin ──────────────────────────────────────────────────────────────────
    function setTreasury(address treasury) external;
    function setBurnReserve(address burnReserve) external;

    /// @notice Stop `createOrder`, `fundOrder` and `settle`. PAUSER_ROLE only.
    function pause() external;

    /// @notice Resume. Default admin only (the pauser cannot unpause).
    function unpause() external;

    // ─── Anyone ─────────────────────────────────────────────────────────────────
    /// @notice Verify the evidence for a milestone and, on PASS, release its EDSD. One transaction.
    /// @dev Reverts (caller error) if this contract is paused, the order or milestone does not
    ///      exist, the milestone is already SETTLED or CANCELLED, or the order is CANCELLED. Also
    ///      reverts if the PoV gate or EDSD is paused (nothing is settled, nothing is recorded).
    ///      Returns settled=false WITHOUT reverting, emitting SettlementRejected, when:
    ///        - the order is not FUNDED          → FAIL_PENDING_FUNDS, "E_ORDER_NOT_FUNDED"
    ///        - the milestone is frozen          → FAIL_REVOKED,       "E_MILESTONE_FROZEN"
    ///        - the gate does not return PASS    → the gate's outcome and reason
    ///      On PASS, in this order: quote the fee (FeeRouter, fee code FEE_MILESTONE, base = tranche,
    ///      orderTotal, feesCharged); release the lock in EDSD with fees to treasury and burn
    ///      reserve; update order/milestone state; store the receipt; emit MilestoneSettled; if no
    ///      milestone is left PENDING and at least one settled, mark the order COMPLETED.
    function settle(
        bytes32 orderId,
        bytes32 milestoneId,
        bytes32 povHash,
        bytes32 factHash,
        PoVTypes.Attestation[] calldata attestations
    ) external returns (bool settled, PoVTypes.Outcome outcome, bytes32 receiptId);

    // ─── Views ──────────────────────────────────────────────────────────────────
    function appId() external view returns (bytes32);
    function gate() external view returns (address);
    function edsd() external view returns (address);
    function feeRouter() external view returns (address);
    function treasury() external view returns (address);
    function burnReserve() external view returns (address);
    /// @notice PoV subject and EDSD lock id of a milestone: keccak256(abi.encode(orderId, milestoneId)).
    function subjectOf(bytes32 orderId, bytes32 milestoneId) external pure returns (bytes32);
    function getOrder(bytes32 orderId) external view returns (Order memory);
    function getMilestone(bytes32 orderId, bytes32 milestoneId) external view returns (Milestone memory);
    function getMilestoneIds(bytes32 orderId) external view returns (bytes32[] memory);
    /// @notice The receipt of a settled milestone; all zero for an unknown id. `povHash` is read
    ///         from the PoV record that released the milestone.
    function getReceipt(bytes32 receiptId) external view returns (Receipt memory);
    function receiptCount() external view returns (uint256);
    function orderCount() external view returns (uint256);
}
