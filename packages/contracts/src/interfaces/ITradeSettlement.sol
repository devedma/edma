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
///                               `cancelOrder`; `createMarketOrder`, `fundMarketOrder`,
///                               `allocate`, `acceptAllocation`, `revokeAllocation`,
///                               `amendMilestones`.
///                               Cannot release a tranche. (Default admin also:
///                               `setMaxAdvanceBps`, `setArbitrationSchema`.)
///           PAUSER_ROLE         `pause` (not `unpause`).
///         `settle` needs no role.
///
///         Emergency pause (decision D-17). While paused `createOrder`, `fundOrder` and `settle` revert with
///         `EnforcedPause`; `cancelMilestone`, `cancelOrder` and `setFrozen` keep working so the
///         operator can unwind during an incident. Market orders: `createMarketOrder`,
///         `fundMarketOrder`, `allocate`, `acceptAllocation` and `amendMilestones` revert while paused;
///         `revokeAllocation` keeps working (it reduces what will move).
///
///         Market orders (marketplace). Created with `createMarketOrder` (explicit whole-cent
///         milestone amounts, a client organisation, an optional arbiter organisation, and per
///         milestone the independent organisation that approves it with the client, or none for
///         an advance milestone approved by the client alone) and funded with `fundMarketOrder`
///         (release fee under FEE_MARKET_RELEASE, transfer fee under FEE_TRANSFER, both checked
///         against the expected terms and fixed). The main supplier assigns parts of a
///         milestone's tranche to sub-suppliers (`allocate`, `acceptAllocation`,
///         `revokeAllocation`, operator-only, with a consent reference); nothing moves until
///         `settle`, which releases the milestone's one lock with the fee shares going to the
///         treasury and the burn reserve, each ACCEPTED allocation minus its transfer fee going
///         to its sub-supplier, and the rest staying free with the main supplier. Before the gate
///         is asked, `settle` of a market milestone checks that the attestations come from
///         exactly the order's client organisation and the milestone's independent organisation
///         (or the client alone for an advance milestone), and that every ACCEPTED sub-supplier
///         can still receive USDvf; otherwise it returns a recorded rejection and no fact is spent.
///         A frozen market milestone settles only on the arbiter path: one attestation of the
///         order's arbiter organisation under `arbitrationSchemaId`. `amendMilestones` replaces
///         every unsettled milestone of a funded market order in one transaction (term change);
///         settled milestones are final.
interface ITradeSettlement {
    enum OrderStatus { NONE, CREATED, FUNDED, COMPLETED, CANCELLED }
    /// @dev REPLACED: a PENDING milestone of a market order replaced by `amendMilestones` (its
    ///      lock reclaimed under the amendment reference); final, like SETTLED and CANCELLED.
    enum MilestoneStatus { NONE, PENDING, SETTLED, CANCELLED, REPLACED }

    /// @notice Status of a sub-supplier allocation. Stored: OFFERED, ACCEPTED, REVOKED. Reported
    ///         by `getAllocations`, never stored:
    ///           PAID   = ACCEPTED on a SETTLED milestone
    ///           LAPSED = OFFERED  on a SETTLED milestone (the amount stayed with the main supplier)
    ///           VOID   = OFFERED or ACCEPTED on a CANCELLED or REPLACED milestone (refunded with it)
    enum AllocationStatus { NONE, OFFERED, ACCEPTED, REVOKED, PAID, LAPSED, VOID }

    /// @notice Why an allocation is revoked. An ACCEPTED allocation can be revoked only with
    ///         SUB_SUPPLIER_CONSENT or DISPUTE_DECISION and a non-zero reference.
    enum RevokeReason { OFFER_WITHDRAWN, SUB_SUPPLIER_CONSENT, DISPUTE_DECISION }

    /// @notice One milestone of a market order.
    struct MarketMilestoneInput {
        bytes32 milestoneId;
        uint256 amount;          // explicit, whole cents (multiple of 1e4 base units); Σ = totalValue
        bytes32 schemaId;        // active global schema with 2 required roles (1 for an advance)
        bytes32 independentOrg;  // PoV orgId of the independent party; 0 = advance (client only)
    }

    /// @notice One allocation of a milestone created by `amendMilestones` (created ACCEPTED).
    struct AllocationInput {
        address subSupplier;
        uint256 amount;          // whole cents
    }

    /// @notice One new milestone of `amendMilestones`.
    struct AmendedMilestoneInput {
        bytes32 milestoneId;     // new, never used in this order
        uint256 amount;          // absolute, whole cents
        bytes32 schemaId;        // as for MarketMilestoneInput
        bytes32 independentOrg;  // 0 = advance (client only)
        bool frozen;             // created frozen (carries a dispute over to the new milestone)
        AllocationInput[] allocations; // created ACCEPTED, consent recorded under amendRef
    }

    /// @notice The market part of an order (`getMarketOrder`).
    struct MarketOrder {
        bytes32 clientOrg;
        bytes32 arbiterOrg;          // 0 = no arbiter
        uint16 maxAdvanceBps;        // snapshot of maxAdvanceBps at creation
        uint16 transferFeeBps;       // fixed at funding (FEE_TRANSFER); 0 until funded
        uint16 transferFeeCapBps;    // fixed at funding; 0 until funded
        uint256 transferFeesCharged; // transfer fees taken so far on this order
    }

    /// @notice The market part of a milestone (`getMarketMilestone`).
    struct MarketMilestone {
        bytes32 independentOrg;      // 0 = advance milestone (client only)
        uint256 allocatedLive;       // Σ amounts of OFFERED and ACCEPTED allocations
        uint8 allocationCount;       // allocations ever created on it, revoked ones included
        uint256 transferFee;         // total transfer fee taken at its settlement
    }

    /// @notice One allocation, with its derived status (`getAllocations`).
    struct Allocation {
        address subSupplier;
        AllocationStatus status;
        uint256 amount;
    }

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

    // ─── Market orders ──────────────────────────────────────────────────────────
    event MarketOrderCreated(bytes32 indexed orderId, bytes32 indexed clientOrg, bytes32 arbiterOrg, bytes32 indexed groupRef, uint16 maxAdvanceBps);
    event MarketMilestoneSet(bytes32 indexed orderId, bytes32 indexed milestoneId, uint256 amount, bytes32 schemaId, bytes32 independentOrg);
    /// @notice Emitted by `fundMarketOrder` after OrderFeeTermsFixed: the transfer-fee terms
    ///         every settlement of this order uses.
    event TransferFeeTermsFixed(bytes32 indexed orderId, uint16 transferFeeBps, uint16 transferFeeCapBps);
    event AllocationOffered(bytes32 indexed orderId, bytes32 indexed milestoneId, uint8 index, address indexed subSupplier, uint256 amount, bool accepted, bytes32 ref);
    event AllocationAccepted(bytes32 indexed orderId, bytes32 indexed milestoneId, uint8 index, address indexed subSupplier, bytes32 ref);
    event AllocationRevoked(bytes32 indexed orderId, bytes32 indexed milestoneId, uint8 index, address indexed subSupplier, uint256 amount, RevokeReason reason, bytes32 ref);
    /// @notice Emitted by `settle` for each ACCEPTED allocation: `gross` = allocation amount,
    ///         `fee` = transfer fee, `net` = what the sub-supplier received.
    event AllocationPaid(bytes32 indexed orderId, bytes32 indexed milestoneId, uint8 index, address indexed subSupplier, uint256 gross, uint256 fee, uint256 net);
    /// @notice Emitted by `settle` for each allocation still OFFERED: the amount stays with the main supplier.
    event AllocationLapsed(bytes32 indexed orderId, bytes32 indexed milestoneId, uint8 index, address indexed subSupplier, uint256 amount);
    /// @notice Emitted by `amendMilestones` after the replaced and the new milestones:
    ///         `oldRemaining` = Σ amounts of the replaced (PENDING) milestones, `newRemaining` =
    ///         Σ amounts of the new ones, `newTotalValue` = the order's total after the amendment.
    event MilestonesAmended(bytes32 indexed orderId, bytes32 amendRef, bytes32 topUpRef, uint256 oldRemaining, uint256 newRemaining, uint256 newTotalValue);
    /// @notice Emitted by `amendMilestones` for each replaced milestone (its lock was reclaimed
    ///         with refundRef = `amendRef`; its live allocations are VOID).
    event MilestoneReplaced(bytes32 indexed orderId, bytes32 indexed milestoneId, uint256 amount, bytes32 amendRef);
    event MaxAdvanceBpsSet(uint16 bps);
    event ArbitrationSchemaSet(bytes32 schemaId);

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

    // ─── Market orders ──────────────────────────────────────────────────────────
    // (An amount that must be whole cents and is not reverts with CentMath's NotWholeCents(amount).)
    /// @dev A market-order function was called for an ordinary order.
    error NotMarketOrder(bytes32 orderId);
    /// @dev `fundOrder` was called for a market order.
    error UseFundMarketOrder(bytes32 orderId);
    /// @dev `createMarketOrder`: the milestone amounts do not sum to the total (`sum` is the sum
    ///      so far, or the single amount that already exceeds the total).
    error AmountsNotTotal(uint256 sum, uint256 totalValue);
    /// @dev `fundMarketOrder`: the fee router's rate under `feeCode` is not the expected one.
    error FeeTermsMismatch(bytes32 feeCode, uint16 expectedRateBps, uint16 actualRateBps);
    error ZeroOrg();
    /// @dev The milestone's independent organisation equals the client or the arbiter organisation.
    error ApproverOrgsNotDistinct(bytes32 milestoneId);
    /// @dev The schema's required roles (and minimum attestations) are not 2 for a milestone with
    ///      an independent organisation, or not 1 for an advance milestone.
    error SchemaApproverMismatch(bytes32 milestoneId, bytes32 schemaId);
    error AdvanceCapExceeded(uint256 advanceAmount, uint256 maxAmount);
    error AdvanceLimitTooHigh(uint256 bps);
    error InvalidArbitrationSchema(bytes32 schemaId);
    error ZeroAmount();
    /// @dev An allocation above type(uint88).max.
    error AllocationTooLarge(uint256 amount);
    error AllocationExceedsTranche(uint256 requested, uint256 available);
    error AllocationLimitReached(bytes32 milestoneId);
    /// @dev The sub-supplier is the zero address, the order's supplier, the treasury, the burn
    ///      reserve, the EDSD contract, this contract or an OP Stack predeploy.
    error SubSupplierNotAllowed(address account);
    /// @dev The sub-supplier cannot receive USDvf (not a participant while transfers are closed).
    error SubSupplierNotParticipant(address account);
    /// @dev The sub-supplier already has a live (OFFERED or ACCEPTED) allocation on this milestone.
    error DuplicateSubSupplier(address account);
    error AllocationNotFound(bytes32 milestoneId, uint8 index);
    error AllocationNotOffered(uint8 index, AllocationStatus status);
    error AllocationNotLive(uint8 index, AllocationStatus status);
    error RevokeReasonNotAllowed(uint8 index, RevokeReason reason);
    /// @dev `createMarketOrder`: the arbiter organisation equals the client organisation, the
    ///      supplier's organisation (when the supplier's address is an attestor of this
    ///      application). The arbiter must be a separate organisation (an independent
    ///      organisation equal to it reverts `ApproverOrgsNotDistinct`).
    error ArbiterOrgNotDistinct(bytes32 arbiterOrg);
    /// @dev `amendMilestones`: entries of the order (replaced ones included) would exceed
    ///      MAX_MILESTONE_ENTRIES.
    error TooManyMilestoneEntries(uint256 entries);
    /// @dev `amendMilestones`: no replacement given, or no PENDING milestone to replace.
    error NothingToAmend(bytes32 orderId);
    /// @dev `amendMilestones`: the new milestones total more than the replaced ones and no
    ///      top-up reference was given.
    error TopUpRefRequired();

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

    // ─── Operator: market orders ────────────────────────────────────────────────
    /// @notice Create a market order. Same checks as `createOrder` (orderId, supplier, total,
    ///         global active schemas) except that amounts are explicit: totalValue and every
    ///         amount whole cents (`NotWholeCents`), every amount > 0 (`ZeroTranche`), Σ amounts ==
    ///         totalValue (`AmountsNotTotal`), 1..64 milestones (`InvalidMilestoneCount`). Plus:
    ///         clientOrg ≠ 0 (`ZeroOrg`); every independentOrg ≠ clientOrg and, when non-zero,
    ///         ≠ arbiterOrg (`ApproverOrgsNotDistinct`); a non-zero arbiterOrg ≠ clientOrg and ≠
    ///         the supplier's organisation when the supplier's address is an attestor of this
    ///         application (`ArbiterOrgNotDistinct`); arbiterOrg 0 = no arbiter path; the schema's required roles and minimum
    ///         attestations are 2 when independentOrg ≠ 0 and 1 when it is 0
    ///         (`SchemaApproverMismatch`); Σ amounts of advance milestones (independentOrg == 0)
    ///         ≤ maxAdvanceBps × totalValue / 10000 (`AdvanceCapExceeded`; maxAdvanceBps is
    ///         snapshotted into the order). The stored `weightBps` of each milestone is
    ///         informational: ⌊amount × 10000 / totalValue⌋. `groupRef` links orders of one
    ///         contract for display (emitted, not stored). Order CREATED. Operator; not while paused.
    function createMarketOrder(
        bytes32 orderId,
        address supplier,
        bytes32 corridorId,
        uint256 totalValue,
        bytes32 clientOrg,
        bytes32 arbiterOrg,
        bytes32 groupRef,
        MarketMilestoneInput[] calldata milestones
    ) external;

    /// @notice Fund a market order (`fundOrder` reverts `UseFundMarketOrder` for one). Same effect
    ///         as `fundOrder`, except that the release fee terms are read under FEE_MARKET_RELEASE,
    ///         and the transfer-fee terms under FEE_TRANSFER are copied into the order
    ///         (`TransferFeeTermsFixed`). Reverts `FeeTermsMismatch` unless the router's release
    ///         rate equals `expectedReleaseRateBps` and its transfer rate equals
    ///         `expectedTransferFeeBps`. Operator; not while paused.
    function fundMarketOrder(bytes32 orderId, bytes32 paymentRef, uint16 expectedReleaseRateBps, uint16 expectedTransferFeeBps) external;

    /// @notice Assign `amount` of a milestone's tranche to `subSupplier`. Market order FUNDED,
    ///         milestone PENDING (frozen allowed). subSupplier not zero, the supplier, the treasury,
    ///         the burn reserve, EDSD, this contract or an OP Stack predeploy
    ///         (`SubSupplierNotAllowed`); a participant of EDSD unless transfers are open
    ///         (`SubSupplierNotParticipant`); no other OFFERED or ACCEPTED allocation of it on this
    ///         milestone (`DuplicateSubSupplier`). 0 < amount ≤ type(uint88).max, whole cents;
    ///         allocatedLive + amount ≤ tranche − CentMath.fee(tranche, release rate)
    ///         (`AllocationExceedsTranche`); fewer than 16 allocations so far
    ///         (`AllocationLimitReached`). `accepted` creates it ACCEPTED and needs ref ≠ 0. No
    ///         USDvf moves. Returns the allocation's index. Operator; not while paused.
    function allocate(bytes32 orderId, bytes32 milestoneId, address subSupplier, uint256 amount, bool accepted, bytes32 ref)
        external
        returns (uint8 index);

    /// @notice OFFERED → ACCEPTED, recording the sub-supplier's consent `ref` (≠ 0). Milestone
    ///         PENDING. Operator; not while paused.
    function acceptAllocation(bytes32 orderId, bytes32 milestoneId, uint8 index, bytes32 ref) external;

    /// @notice OFFERED → REVOKED with any reason; ACCEPTED → REVOKED only with SUB_SUPPLIER_CONSENT
    ///         or DISPUTE_DECISION and ref ≠ 0. Milestone PENDING (frozen allowed). The amount
    ///         returns to the main supplier's share. Operator; available while paused.
    function revokeAllocation(bytes32 orderId, bytes32 milestoneId, uint8 index, RevokeReason reason, bytes32 ref) external;

    /// @notice Term change of a market order: replace EVERY PENDING milestone (frozen ones
    ///         included) by `replacement` (≥ 1 entry, else `NothingToAmend`). Market order FUNDED
    ///         (`NotMarketOrder`, `OrderNotFunded`); amendRef ≠ 0 (`ZeroReference`).
    ///         Replaced milestones: status REPLACED, lock reclaimed with refundRef = amendRef,
    ///         their allocations VOID (`MilestoneReplaced` each). SETTLED and CANCELLED milestones
    ///         are not touched. New milestones: the checks of `createMarketOrder` for each entry
    ///         (non-zero id never used in this order, `DuplicateMilestone`; amount > 0
    ///         (`ZeroTranche`) and whole cents; active global schema of the right shape; approver
    ///         organisations distinct), `weightBps` 0, `frozen` as given, a lock minted in the
    ///         supplier's wallet with paymentRef = amendRef and the per-tranche fee cap of the fee
    ///         router; each allocation created ACCEPTED (ref = amendRef) under the rules of
    ///         `allocate` (allowed and receiving sub-supplier, no duplicate on the milestone,
    ///         0 < amount ≤ type(uint88).max, whole cents, Σ ≤ amount − CentMath.fee(amount,
    ///         release rate fixed at funding), at most 16). newRemaining = Σ new amounts,
    ///         oldRemaining = Σ replaced amounts: newRemaining > oldRemaining requires
    ///         topUpRef ≠ 0 (`TopUpRefRequired`; the client paid the difference); a decrease is
    ///         refunded off-chain under amendRef. totalValue := totalValue − oldRemaining +
    ///         newRemaining (≤ type(uint160).max). The advance cap of the order is checked again on
    ///         the new total, over every milestone not REPLACED (`AdvanceCapExceeded`). Entries
    ///         of the order, replaced ones included, ≤ MAX_MILESTONE_ENTRIES
    ///         (`TooManyMilestoneEntries`); milestones not REPLACED ≤ MAX_MARKET_MILESTONES
    ///         (`InvalidMilestoneCount`). Emits `MilestonesAmended` last. Operator; not while
    ///         paused; reverts as a whole while EDSD is paused (it mints).
    function amendMilestones(bytes32 orderId, AmendedMilestoneInput[] calldata replacement, bytes32 amendRef, bytes32 topUpRef)
        external;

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

    /// @notice Default admin: the most a market order created from now on may put into advance
    ///         milestones, in basis points of its total. ≤ MAX_ADVANCE_BPS_LIMIT
    ///         (`AdvanceLimitTooHigh`); 0 refuses every advance milestone.
    function setMaxAdvanceBps(uint16 bps) external;

    /// @notice Default admin: the schema of arbiter decisions on frozen market milestones. Must
    ///         be an active global schema of this application with exactly one required role and
    ///         one attestation (`InvalidArbitrationSchema`); 0 disables the arbiter path for every
    ///         order. Read by `settle` at settlement time (not snapshotted into orders).
    function setArbitrationSchema(bytes32 schemaId) external;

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
    ///          except on the arbiter path: a market milestone whose order names an arbiter
    ///          organisation (≠ 0), while `arbitrationSchemaId` ≠ 0, with exactly one attestation
    ///          whose organisation is that arbiter organisation. On that path the claim's schema
    ///          is `arbitrationSchemaId` (not the milestone's schema), the approver check below is
    ///          the arbiter check just made, and everything else (lock, sub-suppliers, gate,
    ///          payout of the ACCEPTED allocations) is as for any market milestone. An arbiter
    ///          attestation on a milestone that is not frozen fails the approver check.
    ///        - EDSD reports the milestone's lock RECLAIMED (burned by EDSD's admin with
    ///          `reclaimFor` while this contract had lost CONTROLLER_ROLE; the tranche no longer
    ///          exists)                          → FAIL_PENDING_FUNDS, "E_LOCK_RECLAIMED"
    ///          (the gate is not asked, no fact is spent; the operator then cancels the milestone)
    ///        - market milestone: the attestations are not exactly one of the order's client
    ///          organisation and one of the milestone's independent organisation (for an advance
    ///          milestone: exactly one, of the client organisation), organisations read from the
    ///          registry (`getAttestor(appId, attestor).orgId`)
    ///                                           → FAIL_SIG, "E_APPROVER_MISMATCH"
    ///        - market milestone: an ACCEPTED sub-supplier cannot receive USDvf (not a participant
    ///          while transfers are closed)    → FAIL_PENDING_FUNDS, "E_SUBSUPPLIER_NOT_PARTICIPANT"
    ///          (both before the gate: no fact is spent, no attestor counter moves)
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
    ///      Market milestone: step 1 computes the release fee with CentMath from the rate fixed at
    ///      funding (bounded by the per-tranche cap and the cumulative cap, both rounded down to
    ///      whole cents) and split with CentMath.split; for each ACCEPTED allocation in index order
    ///      the transfer fee is min(CentMath.fee(amount, transferFeeBps), what the order's
    ///      cumulative transfer-fee cap still allows, rounded down to whole cents), split with
    ///      CentMath.split. Step 3 is one `release` with recipients [treasury, burn reserve,
    ///      each ACCEPTED sub-supplier]: treasury and burn reserve receive the release-fee share
    ///      plus the transfer-fee shares, each sub-supplier its allocation minus its transfer fee;
    ///      the main supplier keeps tranche − release fee − Σ ACCEPTED allocations. OFFERED
    ///      allocations lapse (AllocationLapsed; their amount stays with the main supplier).
    ///      MilestoneSettled.netToSupplier and the receipt's netToSupplier are the main
    ///      supplier's share; their `fee` is the release fee.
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

    // ─── Views: market orders ───────────────────────────────────────────────────
    /// @notice Fee code of the release fee of market orders: keccak256("MARKET_RELEASE_FEE").
    function FEE_MARKET_RELEASE() external view returns (bytes32);
    /// @notice Fee code of the transfer fee on allocations: keccak256("TRANSFER_FEE").
    function FEE_TRANSFER() external view returns (bytes32);
    /// @notice Most allocations per milestone, revoked ones included (16).
    function MAX_ALLOCATIONS_PER_MILESTONE() external view returns (uint256);
    /// @notice Most milestones of a market order (64), not counting REPLACED ones.
    function MAX_MARKET_MILESTONES() external view returns (uint256);
    /// @notice Most entries of a market order, REPLACED milestones included (128).
    function MAX_MILESTONE_ENTRIES() external view returns (uint256);
    /// @notice Highest value `setMaxAdvanceBps` accepts (5000).
    function MAX_ADVANCE_BPS_LIMIT() external view returns (uint256);
    function maxAdvanceBps() external view returns (uint16);
    function arbitrationSchemaId() external view returns (bytes32);
    /// @notice The contract that holds the code of `createMarketOrder`, `allocate`,
    ///         `acceptAllocation`, `revokeAllocation`, `amendMilestones`, `setMaxAdvanceBps` and
    ///         `setArbitrationSchema`, created by this contract's constructor
    ///         and run only by DELEGATECALL from this contract (same storage, same address).
    function marketModule() external view returns (address);
    function isMarketOrder(bytes32 orderId) external view returns (bool);
    /// @notice All zero for an order that is not a market order.
    function getMarketOrder(bytes32 orderId) external view returns (MarketOrder memory);
    function getMarketMilestone(bytes32 orderId, bytes32 milestoneId) external view returns (MarketMilestone memory);
    /// @notice The allocations of a milestone in index order, with derived statuses (PAID, LAPSED, VOID).
    function getAllocations(bytes32 orderId, bytes32 milestoneId) external view returns (Allocation[] memory);
}
