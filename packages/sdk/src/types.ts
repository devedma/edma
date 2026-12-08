// ── EDMA SDK types ─────────────────────────────────────────────────────────────
// Mirrors of the Solidity structs and enums (packages/contracts/src/libraries/PoVTypes.sol and
// the interfaces in src/interfaces/).
// bytes32 / address / bytes values are 0x-prefixed hex strings; uint256 values are bigint;
// uint64 timestamps and uint16/uint32 values are number.

/** 0x-prefixed hex string. */
export type Hex = string;

/**
 * Public name and symbol of the settlement token (the `EDSD` contract on EDMA L2), as its
 * `name()` / `symbol()` return them. Identifiers in this SDK (`EdsdBridgeClient`, `edsd` fields,
 * deployment keys) keep the internal name `EDSD`; only the displayed name changed (SDK 0.5.1).
 */
export const TOKEN_NAME = "USD Verified";
export const TOKEN_SYMBOL = "USDvf";
/** Name of the bridged token on Ethereum (`L1EDSD`); its symbol is `TOKEN_SYMBOL` as well. */
export const BRIDGED_TOKEN_NAME = "USD Verified (bridged)";

/** PoVTypes.Outcome — the verdict of the gate (FAIL_PENDING_FUNDS is application-level). */
export enum Outcome {
  PASS = 0,
  FAIL_INCOMPLETE = 1,
  FAIL_SIG = 2,
  FAIL_CONFLICT = 3,
  FAIL_DUPLICATE = 4,
  FAIL_STALE = 5,
  FAIL_PENDING_FUNDS = 6,
  FAIL_REVOKED = 7,
}

/** PoVTypes.RecordStatus */
export enum RecordStatus {
  NONE = 0,
  VALID = 1,
  REVOKED = 2,
}

/** PoVTypes.AttestorStatus */
export enum AttestorStatus {
  NONE = 0,
  ACTIVE = 1,
  SUSPENDED = 2,
  REVOKED = 3,
}

/** ITradeSettlement.OrderStatus */
export enum OrderStatus {
  NONE = 0,
  CREATED = 1,
  FUNDED = 2,
  COMPLETED = 3,
  CANCELLED = 4,
}

/** ITradeSettlement.MilestoneStatus */
export enum MilestoneStatus {
  NONE = 0,
  PENDING = 1,
  SETTLED = 2,
  CANCELLED = 3,
  /** a milestone of a market order replaced by `amendMilestones` (final) */
  REPLACED = 4,
}

/**
 * ITradeSettlement.AllocationStatus. Stored: OFFERED, ACCEPTED, REVOKED. Derived by
 * `getAllocations`, never stored: PAID (ACCEPTED on a SETTLED milestone), LAPSED (OFFERED on a
 * SETTLED milestone), VOID (OFFERED or ACCEPTED on a CANCELLED or REPLACED milestone).
 */
export enum AllocationStatus {
  NONE = 0,
  OFFERED = 1,
  ACCEPTED = 2,
  REVOKED = 3,
  PAID = 4,
  LAPSED = 5,
  VOID = 6,
}

/** ITradeSettlement.RevokeReason. An ACCEPTED allocation needs SUB_SUPPLIER_CONSENT or DISPUTE_DECISION. */
export enum RevokeReason {
  OFFER_WITHDRAWN = 0,
  SUB_SUPPLIER_CONSENT = 1,
  DISPUTE_DECISION = 2,
}

/** PoVTypes.Claim — what is being verified. Every field is covered by each attestor's signature. */
export interface Claim {
  appId: Hex;
  subject: Hex;
  schemaId: Hex;
  povHash: Hex;
  factHash: Hex;
}

/** PoVTypes.Attestation — one attestor's EIP-712 statement about a claim. */
export interface Attestation {
  attestor: Hex;
  role: Hex;
  /** unix seconds */
  issuedAt: number;
  /** unix seconds */
  expiresAt: number;
  signature: Hex;
}

/**
 * An attestation as `AttestorSigner.attest` returns it: the on-chain struct plus the consumer it
 * was signed for. `consumer` is not part of PoVTypes.Attestation and is not sent to the chain;
 * it is covered by the signature (the gate recomputes the digest with its caller as consumer).
 */
export interface SignedAttestation extends Attestation {
  /** the contract that must call `PoVGate.verify` for this signature to count */
  consumer: Hex;
}

/** PoVTypes.Schema — the rules a claim must meet. */
export interface Schema {
  requiredRoles: Hex[];
  minAttestations: number;
  maxAgeSeconds: number;
  factType: Hex;
  purpose: Hex;
  globalFact: boolean;
  active: boolean;
}

/** PoVTypes.Record — the permanent result of a PASS. */
export interface Record {
  recordId: Hex;
  appId: Hex;
  subject: Hex;
  schemaId: Hex;
  povHash: Hex;
  factHash: Hex;
  uniquenessKey: Hex;
  /** keccak256(abi.encode(address[] attestors, bytes32[] roles)), in submission order */
  attestorsHash: Hex;
  consumer: Hex;
  /** unix seconds */
  verifiedAt: number;
  status: RecordStatus;
}

/** The attestors of a record and the role each signed as, in submission order. */
export interface RecordAttestors {
  attestors: Hex[];
  roles: Hex[];
}

/** PoVTypes.Result — what `PoVGate.verify` returns. */
export interface Result {
  outcome: Outcome;
  recordId: Hex;
  uniquenessKey: Hex;
  reason: string;
}

/** PoVTypes.AttestorInfo — an attestor as admitted by one application. */
export interface AttestorInfo {
  orgId: Hex;
  status: AttestorStatus;
  networkSuspended: boolean;
  /** unix seconds */
  admittedAt: number;
  passCount: bigint;
  failCount: bigint;
  reversalCount: bigint;
}

/** IEDSD.LockState */
export enum LockState {
  NONE = 0,
  LOCKED = 1,
  RELEASED = 2,
  RECLAIMED = 3,
}

/** IEDSD.RedemptionState */
export enum RedemptionState {
  NONE = 0,
  PENDING = 1,
  SETTLED = 2,
  REJECTED = 3,
}

/**
 * IEDSD.Lock — the locked USDvf of one milestone. A lock is identified by (controller, lockId):
 * the controller is the contract that minted it (TradeSettlement), the lock id is the subject of
 * the milestone. The same lock id under another controller is an unrelated lock.
 */
export interface Lock {
  /** the controller that minted the lock; zero for a lock that does not exist */
  controller: Hex;
  holder: Hex;
  amount: bigint;
  state: LockState;
}

/** IEDSD.Redemption */
export interface Redemption {
  holder: Hex;
  /** the whole amount escrowed at request; what `rejectRedemption` returns */
  amount: bigint;
  payoutRef: Hex;
  state: RedemptionState;
  /**
   * the redemption fee fixed at request (USDvf base units, whole cents; D-37): settlement burns
   * `amount − fee` and transfers `fee` to the fee recipient; a rejection charges nothing
   */
  fee: bigint;
}

/** The redemption fee of USDvf as the EDSD contract has it now (D-37). */
export interface RedemptionFee {
  /** rate in basis points applied to requests made from now on (0 at deployment) */
  bps: number;
  /** who receives the fee at settlement (zero address while unset) */
  recipient: Hex;
  /** `MAX_REDEMPTION_FEE_BPS`: the highest rate the contract accepts (100 = 1%) */
  maxBps: number;
}

/** What `EdmaClient.quoteRedemptionFee` returns: a request of `amount` made now. */
export interface RedemptionFeeQuote {
  amount: bigint;
  /** `centFee(amount, bps)`, or 0 when the holder is the fee recipient */
  fee: bigint;
  /** what settlement burns and what is paid out off-chain: `amount − fee` */
  net: bigint;
  bps: number;
  recipient: Hex;
  /** true when the holder is the fee recipient (it pays no fee) */
  recipientExempt: boolean;
}

/** IFeeRouter.FeeConfig */
export interface FeeConfig {
  rateBps: number;
  /** 1..MAX_CUMULATIVE_CAP_BPS for an active config (never "unlimited"); 0 only when inactive */
  cumulativeCapBps: number;
  active: boolean;
}

/** The terms a fee is computed on: what `IFeeRouter.feeTerms` returns. */
export interface FeeTerms {
  /** fee rate on each tranche, in basis points */
  rateBps: number;
  /** most an order pays in total, in basis points of its total value */
  cumulativeCapBps: number;
}

/** `ITradeSettlement.feeTermsOf`: the terms of an order, fixed when it is funded. */
export interface OrderFeeTerms extends FeeTerms {
  /** false (and both figures zero) until the order is funded; from then on they never change */
  fixed: boolean;
}

/** The fee of one milestone, with the terms it was computed on. */
export interface MilestoneFeeQuote extends FeeQuote, FeeTerms {
  /** "order": the terms fixed at funding; "router": the fee router's current terms (the order is not funded yet) */
  termsFrom: "order" | "router";
  /** the per-tranche cap applied (USDvf base units) */
  trancheCap: bigint;
  trancheGross: bigint;
  netToSupplier: bigint;
}

/** What IFeeRouter.quote returns, in USDvf base units. `fee = treasuryShare + burnShare`. */
export interface FeeQuote {
  fee: bigint;
  treasuryShare: bigint;
  burnShare: bigint;
}

/** Which of the contracts a client talks to are paused right now. */
export interface PauseState {
  /** TradeSettlement: createOrder, fundOrder and settle revert */
  settlement: boolean;
  /** USDvf: transfers, mintLocked, release, requestRedemption and settleRedemption revert */
  edsd: boolean;
  /** PoVGate: verify reverts for every application */
  gate: boolean;
}

/** ITradeSettlement.MilestoneInput */
export interface MilestoneInput {
  milestoneId: Hex;
  /** share of the order total; all weights of an order sum to 10000 */
  weightBps: number;
  schemaId: Hex;
}

/** ITradeSettlement.MarketMilestoneInput: one milestone of `createMarketOrder`. */
export interface MarketMilestoneInput {
  milestoneId: Hex;
  /** explicit, whole cents (a multiple of 10^4 base units); the amounts sum to the order total */
  amount: bigint;
  /** an active global schema with 2 required roles (1 for an advance milestone) */
  schemaId: Hex;
  /** PoV organisation id of the independent approver; zero hash = advance milestone (client alone) */
  independentOrg: Hex;
}

/** ITradeSettlement.AllocationInput: an allocation created ACCEPTED by `amendMilestones`. */
export interface AllocationInput {
  subSupplier: Hex;
  /** whole cents */
  amount: bigint;
}

/** ITradeSettlement.AmendedMilestoneInput: one new milestone of `amendMilestones`. */
export interface AmendedMilestoneInput extends MarketMilestoneInput {
  /** created frozen (a dispute carried over to the new milestone) */
  frozen: boolean;
  allocations: AllocationInput[];
}

/** ITradeSettlement.MarketOrder (`getMarketOrder`); all zero for an order that is not a market order. */
export interface MarketOrder {
  clientOrg: Hex;
  /** zero hash = no arbiter path */
  arbiterOrg: Hex;
  /** snapshot of maxAdvanceBps at creation */
  maxAdvanceBps: number;
  /** fixed at funding (FEE_TRANSFER); 0 until funded */
  transferFeeBps: number;
  transferFeeCapBps: number;
  transferFeesCharged: bigint;
}

/** ITradeSettlement.MarketMilestone (`getMarketMilestone`). */
export interface MarketMilestone {
  /** zero hash = advance milestone */
  independentOrg: Hex;
  /** Σ amounts of the OFFERED and ACCEPTED allocations */
  allocatedLive: bigint;
  /** allocations ever created on it, revoked ones included (at most 16) */
  allocationCount: number;
  /** total transfer fee taken at its settlement */
  transferFee: bigint;
}

/** ITradeSettlement.Allocation, with its derived status (`getAllocations`). */
export interface Allocation {
  /** index on the milestone (0…15): how `acceptAllocation` / `revokeAllocation` name it */
  index: number;
  subSupplier: Hex;
  status: AllocationStatus;
  amount: bigint;
}

/** ITradeSettlement.Order */
export interface Order {
  supplier: Hex;
  corridorId: Hex;
  /** in USDvf base units (6 decimals) */
  totalValue: bigint;
  status: OrderStatus;
  feesCharged: bigint;
  milestoneCount: number;
  openCount: number;
  paymentRef: Hex;
}

/** ITradeSettlement.Milestone */
export interface Milestone {
  weightBps: number;
  schemaId: Hex;
  status: MilestoneStatus;
  frozen: boolean;
  amount: bigint;
  recordId: Hex;
  receiptId: Hex;
}

/** ITradeSettlement.Receipt */
export interface Receipt {
  receiptId: Hex;
  recordId: Hex;
  orderId: Hex;
  milestoneId: Hex;
  corridorId: Hex;
  povHash: Hex;
  supplier: Hex;
  trancheGross: bigint;
  fee: bigint;
  treasuryAmount: bigint;
  burnReserveAmount: bigint;
  netToSupplier: bigint;
  /** unix seconds */
  settledAt: number;
}

/** USDvf balances of one holder: `total = locked + free`. */
export interface EdsdBalances {
  total: bigint;
  locked: bigint;
  free: bigint;
}

/** Result of `EdmaClient.settle`, read from the events of the mined transaction. */
export interface SettleResult {
  settled: boolean;
  outcome: Outcome;
  /** "PASS", "FAIL_SIG", ... */
  outcomeName: string;
  /** "PASS", or the E_* code of the rejection */
  reason: string;
  /** what the outcome and the reason mean, in one sentence */
  explanation: string;
  /** zero hash when not settled */
  receiptId: Hex;
  /** PoV record that released the milestone; zero hash when not settled */
  recordId: Hex;
  /** the receipt, when settled */
  receipt?: Receipt;
  txHash: Hex;
  blockNumber: number;
  /** every EDMA log of the transaction, decoded */
  events: DecodedEvent[];
}

/** Addresses the client needs (see `EdmaClient.connect` to discover them on-chain). */
export interface ContractAddresses {
  /** TradeSettlement */
  settlement: Hex;
  /** PoVGate */
  gate: Hex;
  /** `EDSD` (USDvf) */
  edsd: Hex;
  /** FeeRouter; read from TradeSettlement on first use when not given */
  feeRouter?: Hex;
}

/** What a simulated verification returns: the verdict with its E_* reason, nothing sent. */
export interface SimulatedVerdict extends Verdict {
  /**
   * Where the reason comes from: "application" (the application answered itself, the gate is not
   * asked: E_ORDER_NOT_FUNDED, E_MILESTONE_FROZEN, E_WINDOW_ALREADY_MINTED) or "gate" (the
   * result of `PoVGate.verify` simulated as the consumer contract, at the same block).
   */
  reasonFrom: "application" | "gate";
  /** block the simulation was made at */
  blockNumber: number;
}

/** A role of an AccessControl contract: its name (e.g. "OPERATOR_ROLE") and its bytes32 id. */
export interface RoleInfo {
  name: string;
  id: Hex;
}

/** A pending default-admin hand-over (AccessControlDefaultAdminRules). */
export interface PendingDefaultAdmin {
  /** zero address when no hand-over is pending */
  newAdmin: Hex;
  /** unix seconds from which `newAdmin` may accept; 0 when none is pending */
  acceptSchedule: number;
}

/** A pending change of the default-admin delay. */
export interface PendingDefaultAdminDelay {
  /** seconds; 0 when no change is pending */
  newDelay: number;
  /** unix seconds at which the new delay takes effect; 0 when none is pending */
  effectSchedule: number;
}

/** Who holds what on one AccessControl contract. */
export interface RoleHolders {
  /** role name → current holders (checked with `hasRole`) */
  [roleName: string]: Hex[];
}

/** One event of a mined transaction, decoded with the ABI of the contract that emitted it. */
export interface DecodedEvent {
  /** Solidity name of the emitting contract, e.g. "PoVGate" */
  contract: string;
  /** event name, e.g. "ClaimFailed" */
  name: string;
  /** e.g. "ClaimFailed(bytes32,bytes32,bytes32,uint8,string)" */
  signature: string;
  /** arguments by name; uint256 as bigint, smaller integers as bigint too (as ethers returns them) */
  args: { [name: string]: unknown };
  /** address that emitted the log */
  address: Hex;
  logIndex: number;
}

/** A custom error (or Error(string) / Panic(uint256)) decoded from revert data. */
export interface DecodedError {
  /** error name, e.g. "GatePaused"; "Error" for a revert string, "Panic" for a panic */
  name: string;
  /** e.g. "MilestoneNotPending(bytes32,bytes32,uint8)" */
  signature: string;
  /** first four bytes of the revert data */
  selector: Hex;
  /** arguments by name */
  args: { [name: string]: unknown };
  /** contracts whose ABI declares this error */
  contracts: string[];
  /**
   * one line for people: `Name(arg=value, ...)`, or the revert string; for an error listed in
   * `ERROR_EXPLANATIONS` followed by `: <explanation>`
   */
  message: string;
  /** a sentence saying what the error means, for the errors listed in `ERROR_EXPLANATIONS` (SDK 0.6.0) */
  explanation?: string;
  /** the raw revert data */
  data: Hex;
}

/** What a state-changing client call returns once its transaction is mined. */
export interface TxResult {
  txHash: Hex;
  blockNumber: number;
  /**
   * hash of the block the transaction was mined in (SDK 0.7.0): on an OP Stack chain that block
   * is first only in the unsafe head; `waitForFinality(provider, result, "safe")` checks it
   */
  blockHash: Hex;
  /** every log of the transaction that belongs to an EDMA contract, decoded, in log order */
  events: DecodedEvent[];
}

/** A verdict as a caller wants to read it. */
export interface Verdict {
  outcome: Outcome;
  /** "PASS", "FAIL_SIG", ... */
  outcomeName: string;
  /** "PASS", or the E_* code of the rejection */
  reason: string;
  /** what the outcome and the reason mean, in one sentence */
  explanation: string;
}

// ─── BurnReserve ───────────────────────────────────────────────────────────────

/** IBurnReserve.BuybackState */
export enum BuybackState {
  NONE = 0,
  OPEN = 1,
  CLOSED = 2,
  CANCELLED = 3,
}

/** IBurnReserve.Buyback. USDvf in base units (6 decimals), EDM in base units (18 decimals). */
export interface Buyback {
  state: BuybackState;
  to: Hex;
  openedAt: number;
  dueAt: number;
  resolvedAt: number;
  edsdAmount: bigint;
  edmBought: bigint;
  edmBurned: bigint;
  priceE18: bigint;
  ref: Hex;
  resolveRef: Hex;
  /**
   * USDvf covered by the burn (0 unless CLOSED): `edsdAmount`, except for the one close that
   * reached the cap, where it is smaller and the rest was returned.
   */
  edsdCovered: bigint;
}

/** Every counter of the reserve, read in one go. */
export interface BurnTotals {
  /** USDvf held by the reserve right now */
  edsdBalance: bigint;
  totalEdsdReceived: bigint;
  totalEdsdWithdrawn: bigint;
  totalEdsdCovered: bigint;
  totalEdsdReturned: bigint;
  totalEdsdSwept: bigint;
  edsdOutstanding: bigint;
  edsdOverdue: bigint;
  totalEdmBurned: bigint;
  totalEdmBurnedStray: bigint;
  totalEdmSunk: bigint;
  totalEdmDestroyedInSupply: bigint;
  remainingBurnCapacity: bigint;
  burnCapReached: boolean;
  /** EDM held by the sink */
  burnedBalance: bigint;
  buybackCount: bigint;
  maxBuybackAmount: bigint;
  /** seconds */
  buybackWindow: number;
  /** most USDvf that may be opened within any `periodLength` seconds */
  periodCap: bigint;
  /** seconds */
  periodLength: number;
  /** the price bound: least EDM base units per one whole USDvf; 0 = not set (no buyback can be opened) */
  minEdmPerEdsd: bigint;
  /** USDvf of the buybacks opened in the last `periodLength` seconds, whatever their state now */
  withdrawnInPeriod: bigint;
  /** the most USDvf one `openBuyback` could take now under the period rules (0: none) */
  periodAllowance: bigint;
  /** least USDvf one buyback may take out: ceil(periodCap / MAX_BUYBACKS_PER_PERIOD) */
  minBuybackAmount: bigint;
  paused: boolean;
}

/** One reason a call would revert, as a preflight check found it. */
export interface PreflightProblem {
  /** the custom error the contract (or a token) reverts with, e.g. "PeriodCapExceeded" */
  errorName: string;
  /** one sentence for the operator, with the figures */
  reason: string;
}

/**
 * Closed loop of USDvf (decision D-30), as `EdmaClient.closedLoopState` reads it. While
 * `transfersOpen` is false only participants can RECEIVE USDvf.
 */
export interface ClosedLoopState {
  /** `EDSD.transfersOpen()`: false at deployment, true for good once `openTransfers` was called */
  transfersOpen: boolean;
  /** for each account asked about: `isParticipant` and `canReceive` (= transfersOpen || isParticipant) */
  accounts: { account: Hex; isParticipant: boolean; canReceive: boolean }[];
}

/** Result of `EdmaClient.checkTransfer`: would a USDvf `transfer` pass, and if not, why. */
export interface TransferPreflight {
  /** true: the transfer would pass right now */
  ok: boolean;
  /** the error the transfer would revert with ("" when ok), e.g. "RecipientNotParticipant" */
  errorName: string;
  /** why it would not pass, in one sentence ("" when ok) */
  reason: string;
  /** every problem found from the token's views, in the order the token meets them */
  problems: PreflightProblem[];
  /** true when the transfer itself was also simulated (eth_call as `from`) */
  simulated: boolean;
  /** the error the simulation reverted with, decoded; undefined when it passed or was not run */
  simulationError?: DecodedError | null;
  /** the sender the check was made for (null: none known, only the views were read) */
  from: Hex | null;
}

/** Result of `BurnReserveClient.checkOpenBuyback` / `checkCloseBuyback` / `checkCancelBuyback`. */
export interface BuybackPreflight {
  /** true: the call would pass right now */
  ok: boolean;
  /** the error the call would revert with (the first that applies, in the contract's order); "" when ok */
  errorName: string;
  /** why it would not pass, in one sentence; "" when ok */
  reason: string;
  /** every problem found from the reserve's views, in the contract's order (the first is `errorName`) */
  problems: PreflightProblem[];
  /**
   * true when the call itself was also simulated (eth_call as the operator) and agrees;
   * false when only the views were read (no operator address was available).
   */
  simulated: boolean;
  /** the error the simulation reverted with, decoded; undefined when it passed or was not run */
  simulationError?: DecodedError | null;
  /** closeBuyback only: the least EDM the close must declare (`minEdmFor(edsdAmount)`) */
  minEdm?: bigint;
  /** closeBuyback only: EDM that would be pulled and burned */
  edmToBurn?: bigint;
  /** closeBuyback only: USDvf that would be pulled back (non-zero only for the close that reaches the cap) */
  edsdToReturn?: bigint;
  /**
   * openBuyback only, present when the period rule (`TooManyBuybacksInPeriod` or
   * `PeriodCapExceeded`) blocks the call ONLY because of buybacks that were opened in the
   * current period and then cancelled: cancelling gives nothing back, so an operator can shut
   * the reserve for a period this way (a known and accepted limit of BurnReserve). Without these
   * cancelled buybacks the period rule would pass.
   */
  shutByCancelledBuybacks?: CancelledInPeriod;
}

/** The cancelled buybacks that use up a period's allowance (see `BuybackPreflight.shutByCancelledBuybacks`). */
export interface CancelledInPeriod {
  /** ids of the buybacks opened in the current period and cancelled since */
  ids: bigint[];
  /** how many */
  count: number;
  /** the USDvf they still count for against the period cap */
  edsd: bigint;
  /** unix time from which enough of the period's buybacks have left it for this opening to pass the period rule */
  reopensAt: number;
}

// ─── Energy ────────────────────────────────────────────────────────────────────

/** IEnergyCertificate.Family */
export enum CertificateFamily {
  NONE = 0,
  CLE = 1,
  GRO = 2,
}

/** IEnergyApplication.Device */
export interface Device {
  /** receives the ETT of this device; fixed at registration; zero for an unknown device */
  producer: Hex;
  metadataHash: Hex;
  /** `validUntil` is set; final */
  retired: boolean;
  /** watts (uint64); never 0 for a registered device */
  maxPowerWatts: bigint;
  /** block time of the registration (not the commissioning time) */
  registeredAt: number;
  /** commissioning time: no window may start before it */
  validFrom: number;
  /** 0 = in service; otherwise no window may end after it */
  validUntil: number;
  /** the device this one succeeded; zero hash = none */
  replaces: Hex;
  /** the device that succeeded this one; zero hash = none */
  replacedBy: Hex;
  firstEntryId: bigint;
  lastEntryId: bigint;
  lastWindowEnd: number;
  windowCount: bigint;
  totalKWh: bigint;
}

/** IEnergyApplication.Window — a minted window as a node of the device's time-ordered list. */
export interface MeterWindow {
  /** unix seconds, inclusive */
  windowStart: number;
  /** unix seconds, exclusive; 0 = no such window */
  windowEnd: number;
  prevEntryId: bigint;
  nextEntryId: bigint;
}

/** IEnergyLedger.Entry */
export interface LedgerEntry {
  id: bigint;
  deviceId: Hex;
  producer: Hex;
  windowStart: number;
  windowEnd: number;
  kWh: bigint;
  units: bigint;
  recordId: Hex;
  mintedAt: number;
}

/** IEnergyLedger.Consumption */
export interface LedgerConsumption {
  id: bigint;
  producer: Hex;
  units: bigint;
  reason: Hex;
  consumedAt: number;
}

/** IEnergyCertificate.Certificate */
export interface Certificate {
  family: CertificateFamily;
  quantity: bigint;
  programmeType: Hex;
  registryId: Hex;
  serial: string;
  recordId: Hex;
  bindRecordId: Hex;
  sourceConsumptionId: bigint;
  issuedTo: Hex;
  mintedAt: number;
  retired: boolean;
  retirementRef: Hex;
  retiredAt: number;
  retiredBy: Hex;
}

/** IEnergyApplication.CarbonIssue */
export interface CarbonIssue {
  projectId: Hex;
  vintage: number;
  povHash: Hex;
  recordId: Hex;
  beneficiary: Hex;
}

/** What `EnergyClient.registerDevice` takes. */
export interface DeviceInput {
  /** non-zero, not registered before */
  deviceId: Hex;
  /** receives the ETT of the device; can never be changed */
  producer: Hex;
  /** hash of the device file; non-zero; must not belong to a device in service */
  metadataHash: Hex;
  /** the most the device can deliver, in watts; non-zero */
  maxPowerWatts: bigint | number;
  /** commissioning time, unix seconds; non-zero, at most one day ahead of the chain */
  validFrom: number;
  /** the retired device this one succeeds; omit (or zero hash) for none */
  replaces?: Hex;
}

/** One meter window of a device: what the attestors vouch for. */
export interface MeterWindowInput {
  deviceId: Hex;
  /** unix seconds, inclusive */
  windowStart: number;
  /** unix seconds, exclusive */
  windowEnd: number;
  /** whole kWh, a multiple of 10 */
  kWh: bigint;
}

/** A serial binding: a registry serial for an existing CLE certificate. */
export interface SerialBindingInput {
  tokenId: bigint;
  registryId: Hex;
  serial: string;
}

/** A carbon claim: one GRO certificate of `tCO2Amount` whole tonnes for `beneficiary`. */
export interface CarbonClaimInput {
  beneficiary: Hex;
  tCO2Amount: bigint;
  programmeType: Hex;
  registryId: Hex;
  serial: string;
  projectId: Hex;
  vintage: number;
}

/** Result of `EnergyClient.submitMeterWindow`. */
export interface MeterWindowResult extends TxResult, Verdict {
  minted: boolean;
  /** ledger entry of the window; 0 when not minted */
  entryId: bigint;
  /** ETT units credited to the producer; 0 when not minted */
  units: bigint;
  /** PoV record that authorised the mint; zero hash when not minted */
  recordId: Hex;
  /** the hint the transaction was sent with */
  prevEntryId: bigint;
}

/** Result of `EnergyClient.mintCLE`. */
export interface MintCLEResult extends TxResult {
  firstTokenId: bigint;
  count: bigint;
  /** token ids of the certificates minted, consecutive from `firstTokenId` */
  tokenIds: bigint[];
  consumptionId: bigint;
  unitsConsumed: bigint;
}

/** Result of `EnergyClient.bindSerial`. */
export interface BindSerialResult extends TxResult, Verdict {
  bound: boolean;
  /** PoV record of the binding; zero hash when not bound */
  recordId: Hex;
  /** the certificate's label, which the attestors confirmed; zero hash when not bound */
  programmeType: Hex;
}

/** Result of `EnergyClient.submitCarbonClaim`. */
export interface CarbonClaimResult extends TxResult, Verdict {
  issued: boolean;
  /** the GRO certificate; 0 when not issued */
  tokenId: bigint;
  recordId: Hex;
}

// ─── Export (L2 → L1) ──────────────────────────────────────────────────────────

/** Gas bounds of the exporter's three messages. */
export interface ExportGasLimits {
  minRecord: number;
  minStatus: number;
  /** the attestor floor of the longest list (16): enough for any record */
  minAttestors: number;
  /** the attestor floor of a record is `attestorsBase + perAttestor × n` (ExporterClient.minAttestorsGasLimit) */
  attestorsBase: number;
  perAttestor: number;
  max: number;
}

/** Result of `ExporterClient.exportRecord` / `exportStatus`. */
export interface ExportResult extends TxResult {
  recordId: Hex;
  /** the per-record nonce of the message */
  nonce: number;
  /** the status the message carries */
  status: RecordStatus;
  /** `gate.recordHash(recordId)` as sent (exportRecord only) */
  recordHash?: Hex;
}

/** A record whose last status SENT to L1 differs from the gate's current one. */
export interface StaleRecord {
  recordId: Hex;
  /** status carried by the latest message for the record */
  lastExportedStatus: RecordStatus;
  /** number of record/status messages sent so far */
  exportCount: number;
}

/** Result of `ExporterClient.exportAttestors`. */
export interface ExportAttestorsResult extends TxResult {
  recordId: Hex;
  attestorsHash: Hex;
  count: number;
}

/** Result of recomputing a record hash off-chain and comparing it with the chain's. */
export interface RecordHashCheck {
  ok: boolean;
  /** hash recomputed here from the record's fields */
  computed: Hex;
  /** hash the contract reports */
  onChain: Hex;
  record: Record;
}

/** Result of checking an attestor list against a record's `attestorsHash`. */
export interface AttestorsCheck {
  ok: boolean;
  computed: Hex;
  expected: Hex;
  attestors: Hex[];
  roles: Hex[];
}

/**
 * The address file written by packages/contracts/script/Deploy.s.js
 * (deployments/<network>/addresses.json).
 */
export interface DeploymentFile {
  chainId: number;
  network: string;
  deployer: Hex;
  deployedAt: string;
  blockNumber: number;
  contracts: { [name: string]: Hex };
  trade: {
    appId: Hex;
    schemas: { [name: string]: Hex };
    roles: { [name: string]: Hex };
    factTypes: { [name: string]: Hex };
    treasury: Hex;
    burnReserve: Hex;
  };
  /** the burn reserve's token and settings (`burn.edm`, `burn.edmKind`, …) */
  burn?: { edm?: Hex; edmKind?: string; [key: string]: unknown };
  /** the energy application's ids */
  energy?: { appId?: Hex; [key: string]: unknown };
  /** L1 export: `export.exporter` on L2, `export.mirror` / `export.l1.PoVMirror` on L1 */
  export?: { exporter?: Hex; mirror?: Hex | null; l1?: { chainId?: number; messenger?: Hex; PoVMirror?: Hex } | null; [key: string]: unknown };
  /**
   * The bridge tokens (null or absent when the deployment has none). Written by
   * script/lib/bridge.js `bridgeSection`; read by `bridgeAddressesFromDeployment`.
   */
  bridge?: DeploymentBridgeSection | null;
  /**
   * The closed loop of USDvf at deployment time (decision D-30): whether transfers were open and
   * the participants admitted by the deploy script. A snapshot — the chain is the authority
   * (`EdmaClient.transfersOpen`, `isParticipant`). Read by `closedLoopFromDeployment`.
   */
  closedLoop?: DeploymentClosedLoopSection | null;
}

/** The `closedLoop` section of the address file (SDK 0.6.0). */
export interface DeploymentClosedLoopSection {
  transfersOpen?: boolean;
  participants?: Hex[];
  [key: string]: unknown;
}

/** The `bridge` section of the address file (only the keys the SDK reads are typed). */
export interface DeploymentBridgeSection {
  l1ChainId?: number | string;
  l2ChainId?: number | string;
  l1StandardBridge?: Hex;
  l2StandardBridge?: Hex;
  l1Messenger?: Hex;
  l2Messenger?: Hex;
  L1EDSD?: Hex | null;
  L1EDM?: Hex | null;
  L2EDM?: Hex | null;
  L1EDMBurnLedger?: Hex | null;
  edsd?: { l2Token?: Hex; l1Token?: Hex; [key: string]: unknown } | null;
  edm?: { l1Token?: Hex; l2Token?: Hex; ledger?: Hex | null; [key: string]: unknown } | null;
  gasLimits?: { bridgeMessage?: number; burnReport?: number; [key: string]: unknown };
  [key: string]: unknown;
}
