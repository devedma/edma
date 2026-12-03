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
///         Fees (spec §9). The fee terms of an order are fixed when it is funded: `fundOrder`
///         copies the rate and the cumulative cap in force for the order's corridor, and the
///         per-tranche cap of every milestone, from the fee router into the order
///         (`feeTermsOf`, `trancheFeeCapOf`, event `OrderFeeTermsFixed`). Every later `settle`
///         of that order computes its fee from the copy. A change of the fee router's
///         configuration affects only orders funded after it.
///
///         Roles (OpenZeppelin AccessControl; `hasRole`, `grantRole`, `revokeRole`,
///         `renounceRole`, `getRoleAdmin`):
///           DEFAULT_ADMIN_ROLE  one account (a multisig). Grants and revokes the two roles below
///                               with immediate effect, sets the treasury and the burn reserve,
///                               unpauses. Handed over in two steps with a delay
///                               (AccessControlDefaultAdminRules); it can NOT be renounced or
///                               handed to the zero address (`DefaultAdminRequired`).
///           OPERATOR_ROLE       `createOrder`, `fundOrder`, `setFrozen`, `cancelMilestone`,
///                               `cancelOrder`. Cannot release a tranche.
///           PAUSER_ROLE         `pause` (not `unpause`).
///         `settle` needs no role.
///
///         Emergency pause (decision D-17). While paused `createOrder`, `fundOrder` and `settle` revert with
///         `EnforcedPause`; `cancelMilestone`, `cancelOrder` and `setFrozen` keep working so the
///         operator can unwind during an incident.
interface ITradeSettlement {
    enum OrderStatus { NONE, CREATED, FUNDED, COMPLETED, CANCELLED }
    enum MilestoneStatus { NONE, PENDING, SETTLED, CANCELLED }

    struct MilestoneInput {
        bytes32 milestoneId;
        uint16 weightBps;   // share of the order total; all weights of an order sum to 10000
        bytes32 schemaId;   // must be an active schema of this application in the PoV registry,
                            // and a `globalFact` schema (`SchemaNotGlobal` otherwise)
    }

    /// @dev The number of SETTLED milestones is kept internally but not returned here (the
    ///      return shape stays as it is): count the milestones of `getMilestoneIds(orderId)` whose
    ///      `getMilestone(...).status` is SETTLED (at most MAX_MILESTONES reads). The SDK's
    ///      `EdmaClient.getMilestoneIds` / `getMilestone` read the same.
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
    /// @notice Emitted by `fundOrder` right after OrderFunded: the fee terms every settlement of
    ///         this order will use, whatever the fee router says later.
    event OrderFeeTermsFixed(bytes32 indexed orderId, uint16 rateBps, uint16 cumulativeCapBps);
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

    error ZeroAddress();
    error ZeroAppId();
    error ZeroOrderId();
    error ZeroMilestoneId();
    error ZeroTotalValue();
    /// @dev An order total must fit in 160 bits (about 1.4e42 EDSD), so that a milestone's
    ///      amounts can be stored packed.
    error TotalValueTooLarge(uint256 totalValue);
    error ZeroWeight(bytes32 milestoneId);
    error ZeroTranche(bytes32 milestoneId);
    error ZeroReference();
    /// @dev A fee recipient (constructor, `setTreasury`, `setBurnReserve`) cannot be the EDSD
    ///      contract, this contract or an OP Stack predeploy: none of them could move what it receives.
    error InvalidRecipient(address account);
    /// @dev `createOrder`: the supplier is the current treasury or burn reserve.
    error SupplierIsFeeRecipient(address supplier);
    /// @dev `createOrder`: the supplier is a system contract that could never use released EDSD —
    ///      an address in the OP Stack predeploy range 0x4200…0000–0x4200…07ff (e.g. the
    ///      L2StandardBridge 0x4200…0010), the EDSD contract, or this contract.
    error SupplierNotAllowed(address supplier);
    error OrderExists(bytes32 orderId);
    error OrderNotFound(bytes32 orderId);
    error MilestoneNotFound(bytes32 orderId, bytes32 milestoneId);
    error InvalidMilestoneCount(uint256 count);
    error DuplicateMilestone(bytes32 milestoneId);
    error WeightsNotHundredPercent(uint256 sumBps);
    error SchemaNotActive(bytes32 schemaId);
    /// @dev `createOrder`: a milestone's schema is not a `globalFact` schema. Settlement accepts
    ///      only schemas on shared fact types, where the network approves the attestor keys.
    error SchemaNotGlobal(bytes32 schemaId);
    error OrderNotCreated(bytes32 orderId, OrderStatus status);
    error OrderNotFunded(bytes32 orderId, OrderStatus status);
    error OrderNotOpen(bytes32 orderId, OrderStatus status);
    error OrderIsCancelled(bytes32 orderId);
    error MilestoneNotPending(bytes32 orderId, bytes32 milestoneId, MilestoneStatus status);
    /// @dev Defensive: the fee router returned a fee above the tranche or shares that do not add up.
    error InvalidFeeQuote(uint256 fee, uint256 treasuryShare, uint256 burnShare, uint256 tranche);
    /// @dev Defensive: EDSD reported a net amount different from tranche − fee.
    error ReleaseMismatch(uint256 expectedNet, uint256 actualNet);
    /// @dev Defensive: the gate returned PASS with a zero record id.
    error GatePassWithoutRecord();

    // ─── Operator ───────────────────────────────────────────────────────────────
    /// @notice Create an order with its full schedule. Reverts unless: orderId unused and non-zero,
    ///         supplier non-zero and neither the current treasury nor the current burn reserve
    ///         (`SupplierIsFeeRecipient`) nor a system contract — the OP Stack predeploy range
    ///         0x4200000000000000000000000000000000000000–0x42000000000000000000000000000000000007ff,
    ///         the EDSD contract or this contract (`SupplierNotAllowed`), 0 < totalValue <= type(uint160).max, 1..32 milestones, milestone ids non-zero and
    ///         distinct, every weight > 0, weights sum to exactly 10000, every schema active in the
    ///         registry for this application AND a `globalFact` schema (`SchemaNotGlobal`
    ///         otherwise: money is released only on shared facts, whose attestor keys and
    ///         purposes the network controls; the operator cannot opt out of that by choosing a
    ///         local schema). Tranche amounts are fixed here:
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
    ///         EDSD in the supplier's wallet (lock id = subjectOf(orderId, milestoneId), held under
    ///         this contract as EDSD controller), and fix the order's fee terms: the rate and the
    ///         cumulative cap the fee router has now for the order's corridor, and each
    ///         milestone's per-tranche cap. Order must be CREATED; `paymentRef` non-zero. Order
    ///         becomes FUNDED. Emits OrderFunded and OrderFeeTermsFixed.
    function fundOrder(bytes32 orderId, bytes32 paymentRef) external;

    /// @notice Freeze or unfreeze a PENDING milestone (e.g. upstream evidence was revoked).
    function setFrozen(bytes32 orderId, bytes32 milestoneId, bool frozen, string calldata reason) external;

    /// @notice Cancel one PENDING milestone of a FUNDED order: its locked EDSD is reclaimed (burned);
    ///         the refund is made off-chain under `refundRef`. If EDSD's admin already burned the
    ///         lock with `EDSD.reclaimFor` (this contract had lost CONTROLLER_ROLE; EDSD reports the
    ///         lock RECLAIMED), nothing is burned again: the milestone is still marked CANCELLED and
    ///         MilestoneCancelled is emitted with the tranche amount and `refundRef` as usual.
    function cancelMilestone(bytes32 orderId, bytes32 milestoneId, bytes32 refundRef) external;

    /// @notice Cancel an order. CREATED: just marks it CANCELLED. FUNDED: reclaims every PENDING
    ///         milestone; settled milestones stay settled. Order becomes CANCELLED. A PENDING
    ///         milestone whose lock EDSD already reports RECLAIMED (`EDSD.reclaimFor`) is marked
    ///         CANCELLED without a second burn, as in `cancelMilestone`.
    function cancelOrder(bytes32 orderId, bytes32 refundRef) external;

    // ─── Admin ──────────────────────────────────────────────────────────────────
    /// @notice Default admin: set the recipient of the treasury half of every fee. Reverts for
    ///         the zero address (ZeroAddress), and with InvalidRecipient for an address that could
    ///         never move what it receives: the EDSD contract, this contract, or an OP Stack
    ///         predeploy (0x4200…0000 to 0x4200…07ff; the same addresses `createOrder` refuses
    ///         as a supplier). The constructor applies the same rules to both recipients.
    /// @dev It takes effect for every later settlement, of old and new orders alike. It must not
    ///      be the supplier of an open order: EDSD refuses a fee paid to the lock's holder, so
    ///      `settle` of that supplier's milestones reverts (EDSD error FeeRecipientIsHolder) until
    ///      the admin sets another address. `cancelMilestone` and `cancelOrder` are not affected.
    function setTreasury(address treasury) external;

    /// @notice Default admin: set the recipient of the burn half of every fee. Same rules as `setTreasury`.
    function setBurnReserve(address burnReserve) external;

    /// @notice Stop `createOrder`, `fundOrder` and `settle`. PAUSER_ROLE only.
    function pause() external;

    /// @notice Resume. Default admin only (the pauser cannot unpause).
    function unpause() external;

    // ─── Anyone ─────────────────────────────────────────────────────────────────
    /// @notice Verify the evidence for a milestone and, on PASS, release its EDSD. One transaction.
    /// @dev Reverts (caller error) if this contract is paused (`EnforcedPause`), the order or
    ///      milestone does not exist, the milestone is already SETTLED or CANCELLED, or the order
    ///      is CANCELLED.
    ///      Returns settled=false WITHOUT reverting, emitting SettlementRejected, when (checked in
    ///      this order):
    ///        - the order is not FUNDED          → FAIL_PENDING_FUNDS, "E_ORDER_NOT_FUNDED"
    ///        - the milestone is frozen          → FAIL_REVOKED,       "E_MILESTONE_FROZEN"
    ///        - EDSD reports the milestone's lock RECLAIMED (burned by EDSD's admin with
    ///          `reclaimFor` while this contract had lost CONTROLLER_ROLE; the tranche no longer
    ///          exists)                          → FAIL_PENDING_FUNDS, "E_LOCK_RECLAIMED"
    ///          (the gate is not asked, no fact is spent; the operator then cancels the milestone)
    ///        - the gate does not return PASS    → the gate's outcome and reason
    ///      The pauses of the two contracts it calls act at different points:
    ///        - the PoV gate is asked only after the first three checks, so an unfunded order, a
    ///          frozen milestone or a reclaimed lock gets its verdict even while the gate is
    ///          paused; otherwise a paused gate reverts the call (`GatePaused`), whatever the evidence;
    ///        - before the gate, EDSD is only READ (`getLock`, a view that works while EDSD is
    ///          paused); its state is changed only on PASS (step 3 below). While EDSD is paused a claim the
    ///          gate REJECTS still returns settled=false and emits SettlementRejected (and the
    ///          gate's fail counters move) — it does not revert; only a claim that PASSES
    ///          reverts (`EnforcedPause` from EDSD), and then nothing is settled or recorded.
    ///      On PASS, in this order:
    ///        1. compute the fee from the terms fixed at funding (FeeRouter.computeFee: base =
    ///           tranche, the order's rate, the milestone's per-tranche cap, the order's cumulative
    ///           cap, orderTotal, feesCharged); revert InvalidFeeQuote if it does not add up;
    ///        2. write ALL state of this contract: milestone SETTLED with its record, receipt id,
    ///           fee, treasury share and time; the receipt pointer; the order's feesCharged and
    ///           counters; order COMPLETED if no milestone is left PENDING;
    ///        3. only then ask EDSD to release the lock, with the two fee shares going to the
    ///           treasury and the burn reserve; revert ReleaseMismatch if the net differs;
    ///        4. emit MilestoneSettled, and OrderCompleted if the order completed.
    ///      The call is atomic: a revert in step 3 undoes steps 1-2 and the gate's record.
    ///      No receipt is stored: `getReceipt` rebuilds it from the milestone, the order and the
    ///      gate's record, none of which can change after the settlement.
    function settle(
        bytes32 orderId,
        bytes32 milestoneId,
        bytes32 povHash,
        bytes32 factHash,
        PoVTypes.Attestation[] calldata attestations
    ) external returns (bool settled, PoVTypes.Outcome outcome, bytes32 receiptId);

    // ─── Views ──────────────────────────────────────────────────────────────────
    function OPERATOR_ROLE() external view returns (bytes32);
    function PAUSER_ROLE() external view returns (bytes32);
    /// @notice Most milestones an order can have (32).
    function MAX_MILESTONES() external view returns (uint256);
    /// @notice The PoV registry behind the gate; used to check schemas when an order is created.
    function registry() external view returns (address);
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
    /// @notice The fee terms of an order. `fixed_` is false, and both figures zero, until the
    ///         order is funded; from then on they never change.
    /// @return fixed_           true once `fundOrder` has copied the terms
    /// @return rateBps          fee rate on each tranche, in basis points
    /// @return cumulativeCapBps most the order pays in total, in basis points of its total value
    function feeTermsOf(bytes32 orderId) external view returns (bool fixed_, uint16 rateBps, uint16 cumulativeCapBps);
    /// @notice The most the fee of one milestone can be (EDSD, 6 decimals), fixed at funding;
    ///         zero until the order is funded and for an unknown milestone.
    function trancheFeeCapOf(bytes32 orderId, bytes32 milestoneId) external view returns (uint256);
    /// @notice The receipt of a settled milestone; all zero for an unknown id. `povHash` is read
    ///         from the PoV record that released the milestone.
    function getReceipt(bytes32 receiptId) external view returns (Receipt memory);
    function receiptCount() external view returns (uint256);
    function orderCount() external view returns (uint256);
}
