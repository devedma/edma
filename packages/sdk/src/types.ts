// ── EDMA SDK types ─────────────────────────────────────────────────────────────
// Mirrors of the Solidity structs and enums (packages/contracts/src/libraries/PoVTypes.sol and
// the interfaces in src/interfaces/).
// bytes32 / address / bytes values are 0x-prefixed hex strings; uint256 values are bigint;
// uint64 timestamps and uint16/uint32 values are number.

/** 0x-prefixed hex string. */
export type Hex = string;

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

/** IEDSD.Lock — the locked EDSD of one milestone (lock id = subject of the milestone). */
export interface Lock {
  holder: Hex;
  amount: bigint;
  state: LockState;
}

/** IEDSD.Redemption */
export interface Redemption {
  holder: Hex;
  amount: bigint;
  payoutRef: Hex;
  state: RedemptionState;
}

/** IFeeRouter.FeeConfig */
export interface FeeConfig {
  rateBps: number;
  /** 0 = no cumulative cap */
  cumulativeCapBps: number;
  active: boolean;
}

/** What IFeeRouter.quote returns, in EDSD base units. `fee = treasuryShare + burnShare`. */
export interface FeeQuote {
  fee: bigint;
  treasuryShare: bigint;
  burnShare: bigint;
}

/** Which of the contracts a client talks to are paused right now. */
export interface PauseState {
  /** TradeSettlement: createOrder, fundOrder and settle revert */
  settlement: boolean;
  /** EDSD: transfers, mintLocked, release, requestRedemption and settleRedemption revert */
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

/** ITradeSettlement.Order */
export interface Order {
  supplier: Hex;
  corridorId: Hex;
  /** in EDSD base units (6 decimals) */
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

/** EDSD balances of one holder: `total = locked + free`. */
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
  /** EDSD */
  edsd: Hex;
  /** FeeRouter; read from TradeSettlement on first use when not given */
  feeRouter?: Hex;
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
  /** one line for people: `Name(arg=value, ...)`, or the revert string */
  message: string;
  /** the raw revert data */
  data: Hex;
}

/** What a state-changing client call returns once its transaction is mined. */
export interface TxResult {
  txHash: Hex;
  blockNumber: number;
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

/** IBurnReserve.Buyback. EDSD in base units (6 decimals), EDM in base units (18 decimals). */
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
}

/** Every counter of the reserve, read in one go. */
export interface BurnTotals {
  /** EDSD held by the reserve right now */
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
  paused: boolean;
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
  producer: Hex;
  metadataHash: Hex;
  active: boolean;
  /** watts; 0 = no plausibility bound */
  maxPowerWatts: number;
  registeredAt: number;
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
  minAttestors: number;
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
}
