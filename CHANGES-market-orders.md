# Market orders in `TradeSettlement`: interface and storage changes

For the task that updates the SDK, the specification, the guide, the explorer ABI and the devnet.
Source of the design: `marketplace/design/P1_L2_Contracts_Design.md` §3–§6 (tasks L1.1, L1.2, L1.4).
One line per item. Everything listed is on `TradeSettlement` (ABI of `src/settlement/TradeSettlement.sol`)
unless marked otherwise.

## New contracts and files

- `src/settlement/TradeSettlementStorage.sol` — abstract; the whole state of `TradeSettlement`, inherited first by it and by the module (same slots).
- `src/settlement/TradeSettlementMarket.sol` — the market module: code of `createMarketOrder`, `allocate`, `acceptAllocation`, `revokeAllocation`, `amendMilestones`, `setMaxAdvanceBps`, `setArbitrationSchema`; created by the `TradeSettlement` constructor (CREATE), run only by DELEGATECALL; error `OnlyDelegateCall()` when called directly. No linking: the deploy script, fixtures and verification are unchanged; the module's address is `marketModule()` (verify it with the same build input, contract `src/settlement/TradeSettlementMarket.sol:TradeSettlementMarket`, constructor arguments `(edsd, registry, appId)`).
- `src/settlement/test/ReentrantMarketEDSDMock.sol` — test-only mock. Amendment task: mode `AMEND` (re-enters `amendMilestones`), `armOnMint(bool)` (re-enters from `mintLocked` instead of `release`), `reclaim` now marks the lock RECLAIMED.

## Enums (in `ITradeSettlement`)

- `MilestoneStatus` gains `REPLACED` (value 4), set by `amendMilestones` on every milestone it replaces (final, like SETTLED and CANCELLED).
- `AllocationStatus { NONE, OFFERED, ACCEPTED, REVOKED, PAID, LAPSED, VOID }` — new; PAID, LAPSED, VOID are derived by `getAllocations`, never stored.
- `RevokeReason { OFFER_WITHDRAWN, SUB_SUPPLIER_CONSENT, DISPUTE_DECISION }` — new.

## Structs (in `ITradeSettlement`)

- `MarketMilestoneInput { bytes32 milestoneId; uint256 amount; bytes32 schemaId; bytes32 independentOrg; }` — input of `createMarketOrder`.
- `MarketOrder { bytes32 clientOrg; bytes32 arbiterOrg; uint16 maxAdvanceBps; uint16 transferFeeBps; uint16 transferFeeCapBps; uint256 transferFeesCharged; }` — `getMarketOrder`.
- `MarketMilestone { bytes32 independentOrg; uint256 allocatedLive; uint8 allocationCount; uint256 transferFee; }` — `getMarketMilestone`.
- `Allocation { address subSupplier; AllocationStatus status; uint256 amount; }` — `getAllocations`.

- `AllocationInput { address subSupplier; uint256 amount; }` — allocation created ACCEPTED by `amendMilestones`.
- `AmendedMilestoneInput { bytes32 milestoneId; uint256 amount; bytes32 schemaId; bytes32 independentOrg; bool frozen; AllocationInput[] allocations; }` — input of `amendMilestones`.

## Functions

- `createMarketOrder(bytes32 orderId, address supplier, bytes32 corridorId, uint256 totalValue, bytes32 clientOrg, bytes32 arbiterOrg, bytes32 groupRef, MarketMilestoneInput[] milestones)` — operator, not while paused.
- `fundMarketOrder(bytes32 orderId, bytes32 paymentRef, uint16 expectedReleaseRateBps, uint16 expectedTransferFeeBps)` — operator, not while paused.
- `allocate(bytes32 orderId, bytes32 milestoneId, address subSupplier, uint256 amount, bool accepted, bytes32 ref) returns (uint8 index)` — operator, not while paused.
- `acceptAllocation(bytes32 orderId, bytes32 milestoneId, uint8 index, bytes32 ref)` — operator, not while paused.
- `revokeAllocation(bytes32 orderId, bytes32 milestoneId, uint8 index, RevokeReason reason, bytes32 ref)` — operator, also while paused.
- `setMaxAdvanceBps(uint16 bps)` — default admin; ≤ 5000.
- `setArbitrationSchema(bytes32 schemaId)` — default admin; active, global, exactly one required role and `minAttestations == 1` (added by the arbiter task), or 0. Read by `settle` on the arbiter path (not snapshotted into orders).
- `amendMilestones(bytes32 orderId, AmendedMilestoneInput[] replacement, bytes32 amendRef, bytes32 topUpRef)` — operator, not while paused, nonReentrant; code in the module. Replaces every PENDING milestone of a FUNDED market order (REPLACED, lock reclaimed under `amendRef`), creates the new ones (locks minted under `amendRef`, allocations ACCEPTED with ref `amendRef`, `weightBps` 0, per-tranche fee cap from the router's tiers); increase needs `topUpRef ≠ 0`; total, advance cap (over every milestone not REPLACED) and limits re-checked.
- `createMarketOrder` (arbiter task): a non-zero `arbiterOrg` must differ from `clientOrg` and from the supplier's organisation when the supplier's address is an attestor of the trade application (`ArbiterOrgNotDistinct`); `arbiterOrg == 0` means no arbiter path.
- `settle` (arbiter task): a FROZEN market milestone settles on the arbiter path — exactly one attestation whose organisation is the order's `arbiterOrg` (≠ 0) while `arbitrationSchemaId ≠ 0`; the claim is built under `arbitrationSchemaId`; the approver check is skipped (the arbiter check replaces it); lock, sub-supplier and gate checks and the payout are unchanged. Otherwise still `E_MILESTONE_FROZEN`. An arbiter attestation on a milestone that is not frozen gets `E_APPROVER_MISMATCH`.
- `fundOrder` now reverts `UseFundMarketOrder(orderId)` for a market order (ordinary orders unchanged).

## Views

- `FEE_MARKET_RELEASE() → bytes32` = `keccak256("MARKET_RELEASE_FEE")`.
- `FEE_TRANSFER() → bytes32` = `keccak256("TRANSFER_FEE")`.
- `MAX_ALLOCATIONS_PER_MILESTONE() → uint256` = 16.
- `MAX_MARKET_MILESTONES() → uint256` = 64 (milestones not REPLACED).
- `MAX_MILESTONE_ENTRIES() → uint256` = 128 (entries of a market order, REPLACED included).
- `MAX_ADVANCE_BPS_LIMIT() → uint256` = 5000.
- `maxAdvanceBps() → uint16` (deployments start at 0 until the admin sets it).
- `arbitrationSchemaId() → bytes32`.
- `marketModule() → address` — not in the design; the module's address (see above).
- `isMarketOrder(bytes32 orderId) → bool`.
- `getMarketOrder(bytes32 orderId) → MarketOrder` (all zero for an ordinary order).
- `getMarketMilestone(bytes32 orderId, bytes32 milestoneId) → MarketMilestone`.
- `getAllocations(bytes32 orderId, bytes32 milestoneId) → Allocation[]` — index order, derived statuses.
- `getReceipt` (unchanged shape): for a market milestone `fee` is the release fee and `netToSupplier` = tranche − release fee − Σ paid allocations.
- `treasury()`, `burnReserve()`, `receiptCount()`, `orderCount()` are now explicit functions (same ABI as the former public variables).

## Events

- `MarketOrderCreated(bytes32 indexed orderId, bytes32 indexed clientOrg, bytes32 arbiterOrg, bytes32 indexed groupRef, uint16 maxAdvanceBps)` — after `OrderCreated`.
- `MarketMilestoneSet(bytes32 indexed orderId, bytes32 indexed milestoneId, uint256 amount, bytes32 schemaId, bytes32 independentOrg)` — one per milestone at creation.
- `TransferFeeTermsFixed(bytes32 indexed orderId, uint16 transferFeeBps, uint16 transferFeeCapBps)` — after `OrderFeeTermsFixed` in `fundMarketOrder`.
- `AllocationOffered(bytes32 indexed orderId, bytes32 indexed milestoneId, uint8 index, address indexed subSupplier, uint256 amount, bool accepted, bytes32 ref)`.
- `AllocationAccepted(bytes32 indexed orderId, bytes32 indexed milestoneId, uint8 index, address indexed subSupplier, bytes32 ref)`.
- `AllocationRevoked(bytes32 indexed orderId, bytes32 indexed milestoneId, uint8 index, address indexed subSupplier, uint256 amount, RevokeReason reason, bytes32 ref)`.
- `AllocationPaid(bytes32 indexed orderId, bytes32 indexed milestoneId, uint8 index, address indexed subSupplier, uint256 gross, uint256 fee, uint256 net)` — in `settle`, before `MilestoneSettled`.
- `AllocationLapsed(bytes32 indexed orderId, bytes32 indexed milestoneId, uint8 index, address indexed subSupplier, uint256 amount)` — in `settle`.
- `MilestonesAmended(bytes32 indexed orderId, bytes32 amendRef, bytes32 topUpRef, uint256 oldRemaining, uint256 newRemaining, uint256 newTotalValue)` — last event of `amendMilestones`.
- `MilestoneReplaced(bytes32 indexed orderId, bytes32 indexed milestoneId, uint256 amount, bytes32 amendRef)` — one per replaced milestone.
- `amendMilestones` also emits, per new milestone, `MarketMilestoneSet`, `MilestoneFrozen(…, true, "amendment")` when created frozen, and `AllocationOffered(…, accepted = true, ref = amendRef)` per allocation; EDSD emits `Reclaimed` / `LockedMint` with `amendRef`.
- `MaxAdvanceBpsSet(uint16 bps)`.
- `ArbitrationSchemaSet(bytes32 schemaId)`.
- `MilestoneSettled` of a market milestone: `fee` = release fee, `netToSupplier` = what the main supplier kept.
- The token's `Released.feeTotal` of a market milestone includes the sub-supplier payouts (paid out of the lock).

## Settlement rejections (returned, `SettlementRejected` emitted, before the gate)

- `E_APPROVER_MISMATCH`, outcome `FAIL_SIG` — attestations not exactly {client org, independent org} (advance: {client org}); checked after `E_LOCK_RECLAIMED`.
- `E_SUBSUPPLIER_NOT_PARTICIPANT`, outcome `FAIL_PENDING_FUNDS` — an ACCEPTED sub-supplier cannot receive (closed loop); checked after `E_APPROVER_MISMATCH`.

## Errors (in `ITradeSettlement`)

- `NotMarketOrder(bytes32 orderId)`
- `UseFundMarketOrder(bytes32 orderId)`
- `AmountsNotTotal(uint256 sum, uint256 totalValue)`
- `FeeTermsMismatch(bytes32 feeCode, uint16 expectedRateBps, uint16 actualRateBps)`
- `ZeroOrg()`
- `ApproverOrgsNotDistinct(bytes32 milestoneId)`
- `SchemaApproverMismatch(bytes32 milestoneId, bytes32 schemaId)`
- `AdvanceCapExceeded(uint256 advanceAmount, uint256 maxAmount)`
- `AdvanceLimitTooHigh(uint256 bps)`
- `InvalidArbitrationSchema(bytes32 schemaId)`
- `ZeroAmount()`
- `AllocationTooLarge(uint256 amount)`
- `AllocationExceedsTranche(uint256 requested, uint256 available)`
- `AllocationLimitReached(bytes32 milestoneId)`
- `SubSupplierNotAllowed(address account)`
- `SubSupplierNotParticipant(address account)`
- `DuplicateSubSupplier(address account)`
- `AllocationNotFound(bytes32 milestoneId, uint8 index)`
- `AllocationNotOffered(uint8 index, AllocationStatus status)`
- `AllocationNotLive(uint8 index, AllocationStatus status)`
- `RevokeReasonNotAllowed(uint8 index, RevokeReason reason)`
- `NotWholeCents(uint256 amount)` — `CentMath`'s error, raised by `createMarketOrder` and `allocate`. It is in the module's ABI, NOT in `TradeSettlement`'s ABI (the contract itself never raises it): decoders must add it.
- `OnlyDelegateCall()` — `TradeSettlementMarket` only.
- `ArbiterOrgNotDistinct(bytes32 arbiterOrg)` — `createMarketOrder` (arbiter task).
- `TooManyMilestoneEntries(uint256 entries)` — `amendMilestones`, entries > 128.
- `NothingToAmend(bytes32 orderId)` — `amendMilestones` with an empty replacement (or, defensively, no PENDING milestone).
- `TopUpRefRequired()` — `amendMilestones`, increase without `topUpRef`.
- `amendMilestones` reuses: `NotMarketOrder`, `OrderNotFound`, `OrderNotFunded`, `ZeroReference`, `InvalidMilestoneCount` (more than 64 milestones not REPLACED), `ZeroMilestoneId`, `ZeroTranche`, `TotalValueTooLarge` (an amount or the new total above 160 bits), `DuplicateMilestone`, `SchemaNotActive`, `SchemaNotGlobal`, `ApproverOrgsNotDistinct`, `SchemaApproverMismatch`, `AdvanceCapExceeded`, and the allocation errors of `allocate` (`SubSupplierNotAllowed`, `SubSupplierNotParticipant`, `DuplicateSubSupplier`, `ZeroAmount`, `AllocationTooLarge`, `NotWholeCents`, `AllocationExceedsTranche`, `AllocationLimitReached`).
- Reused: `ZeroReference`, `OrderNotFunded`, `MilestoneNotPending`, `DuplicateMilestone`, `SchemaNotActive`, `SchemaNotGlobal`, `ZeroMilestoneId`, `ZeroTranche`, `InvalidMilestoneCount`, `OrderExists`, `OrderNotFound`, `MilestoneNotFound`, `ZeroOrderId`, `ZeroAddress`, `ZeroTotalValue`, `TotalValueTooLarge`, `SupplierIsFeeRecipient`, `SupplierNotAllowed`, `ReleaseMismatch`.

## Storage (`TradeSettlementStorage`)

- Layout change: the state that was declared in `TradeSettlement` now lives in `TradeSettlementStorage`, which comes first in the inheritance (slots 0…), so its slot numbers changed; names `treasury`, `burnReserve`, `receiptCount`, `orderCount` became `_treasury`, `_burnReserve`, `_receiptCount`, `_orderCount` with explicit getters.
- `OrderData.market` (bool) — the free byte of the order's first slot.
- `_maxAdvanceBps` (uint16), `_arbitrationSchemaId` (bytes32).
- `_marketOrders[orderId]` — `MarketOrderData { clientOrg; arbiterOrg; uint16 maxAdvanceBps; uint16 transferFeeBps; uint16 transferFeeCapBps; uint160 transferFeesCharged }` (3 slots). `arbiterOrg` is stored for the arbiter task.
- `_marketMilestones[orderId][milestoneId]` — `MarketMilestoneData { independentOrg; uint160 allocatedLive; uint8 allocationCount; uint96 transferFee }` (3 slots).
- `_allocations[orderId][milestoneId]` — `AllocationData[16]`, one slot each: `address subSupplier; AllocationStatus status; uint88 amount`.
- `_MAX_MILESTONE_ENTRIES` = 128 (constant, no slot). No new storage variable for the amendment or the arbiter path: `REPLACED` is a `MilestoneData.status` value; `OrderData.milestoneCount` counts entries (REPLACED included), `openCount` the PENDING ones.

## Fee configuration (deploy script, `script/lib/deploy.js`)

- After `TradeSettlement` is deployed: `FeeRouter.setGlobalFee(TRANSFER_FEE, 100, 100)` and `FeeRouter.setGlobalFee(MARKET_RELEASE_FEE, 0, 1)` (constant `MARKET_FEES`, exported); `verifyWiring` checks both (active and terms). The deployment file's shape is unchanged (no `fees` entry added: the existing deploy test fixes that shape).
- Amendment/arbiter task: fact type `MARKET_MILESTONE` (allowed for the trade application), purposes `MILESTONE_RELEASE` / `ADVANCE` / `DISPUTE_RELEASE`, roles `CLIENT` / `INDEPENDENT` / `ARBITER`, schemas `MARKET_MILESTONE_V1` / `MARKET_ADVANCE_V1` / `MARKET_DISPUTE_V1` (global, 7 days), `setMaxAdvanceBps(3000)`, `setArbitrationSchema(MARKET_DISPUTE_V1)`, three demo approvers on local chains (dev accounts #60–#62: client, inspector, arbiter). The deployment file gains a `market` section: `module` (= `marketModule()`), `fees` (`transfer`, `marketRelease`), `factTypes`, `purposes`, `roles`, `schemas`, `factPurposes`, `maxAdvanceBps`, `arbitrationSchemaId`, `attestors`; `verifyWiring` checks all of it (a file without it fails). Constants in `script/lib/common.js`: `MARKET_FACT_TYPES`, `MARKET_PURPOSES`, `MARKET_ROLES`, `MARKET_SCHEMA_IDS`, `MARKET_SCHEMAS`, `MARKET_MAX_AGE_SECONDS`, `MARKET_MAX_ADVANCE_BPS`, `MARKET_FACT_PURPOSES`, `MARKET_DEMO_ATTESTORS`; `deploy.js` exports `marketSchema`.

## Gas (hardhat, optimizer 200, viaIR; warm system)

From `test/settlement/MarketplaceGas.test.js`:

- `createMarketOrder` 2 lots 464,545; 1 lot 343,256; each further lot ≈ 121,300 (32 lots 4,103,619; 64 lots 7,987,084).
- `fundMarketOrder` 2 lots 298,446; each further lot ≈ 61,800 (32 lots 2,151,833; 64 lots 4,128,842).
- `cancelOrder` of a funded market order: 32 lots 1,049,831; 64 lots 2,061,390.
- `allocate` first 102,013, later 87,205; `acceptAllocation` 45,994; `revokeAllocation` 47,840.
- `settle` (2 attestations, first-time sub-supplier recipients): 0 allocations 627,176; 3 allocations 793,328; 16 allocations 1,274,913.
- Amendment/arbiter task: `amendMilestones` 2 replaced by 2 (one allocation) 599,046; 2 replaced by 64: 11,540,224 (send with an explicit gas limit). `settle` on the arbiter path (1 attestation): 0 allocations 545,453; 3 allocations 711,734.
- Hardhat's `estimateGas` for a 64-lot `createMarketOrder` returns ≈ 24.0 M, above the 16,777,216 per-transaction gas cap Hardhat enforces, although the call uses 8.0 M: send it with an explicit gas limit (the tests use 16,000,000).

Sizes (market-orders task): `TradeSettlement` 21,754 bytes (was 14,995; budget 22,500, limit 24,576); `TradeSettlementMarket` 6,338; init code 30,026. After the amendment/arbiter task: `TradeSettlement` 22,228 bytes; `TradeSettlementMarket` 10,475; `TradeSettlement` init code 34,724 (limit 49,152).

## SDK 0.8.0 (`packages/sdk`, amendment/arbiter task)

- ABIs regenerated (`test/sdk/gen-abis.js`); `TradeSettlementMarket` added as the sixteenth contract (`TRADE_SETTLEMENT_MARKET_ABI`), so `NotWholeCents` and `OnlyDelegateCall` decode.
- `EdmaClient`: `createMarketOrder`, `fundMarketOrder`, `allocate` (returns `index`), `acceptAllocation`, `revokeAllocation`, `amendMilestones`, `setMaxAdvanceBps`, `setArbitrationSchema`; reads `isMarketOrder`, `getMarketOrder`, `getMarketMilestone`, `getAllocations`, `maxAdvanceBps`, `arbitrationSchemaId`, `marketModule`, `marketFeeCodes`, `marketLimits`, `arbiterClaimFor`.
- `marketGasLimit(kind, counts)`, `MARKET_GAS_LIMIT_CAP` = 16,000,000: create 600,000 + 160,000 × lots; fund 400,000 + 90,000 × lots; cancel 250,000 + 50,000 × entries; amend 400,000 + 60,000 × replaced + 230,000 × new + 50,000 × allocations. Sent by create/fund/amend and by `cancelOrder` of a market order unless `withTxOptions({ gasLimit })` is set.
- Types: `MilestoneStatus.REPLACED`, `AllocationStatus`, `RevokeReason`, `MarketMilestoneInput`, `AllocationInput`, `AmendedMilestoneInput`, `MarketOrder`, `MarketMilestone`, `Allocation`, `MarketLimits`.
- `REASONS`: `E_APPROVER_MISMATCH`, `E_SUBSUPPLIER_NOT_PARTICIPANT`; `ERROR_EXPLANATIONS` for the market errors; `simulateSettle` derives the two market reasons and follows the arbiter path.
- Tests: `test/sdk/Market.test.js`; `test/sdk/Abi.test.js` count 15 → 16.
