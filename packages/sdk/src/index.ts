// ── @edma/sdk ──────────────────────────────────────────────────────────────────
// TypeScript client (ethers v6) for the EDMA L2 contracts:
//   evidence.ts  deterministic hashing: povHash, factHash, subject, uniqueness key, record hash,
//                attestors hash, the subjects and facts of the energy application
//   signer.ts    EIP-712 attestations for the PoV gate
//   decode.ts    verdicts (Outcome + E_* reason), custom errors and events of every contract
//   client.ts    EdmaClient: TradeSettlement / EDSD / FeeRouter; `settle` is one transaction;
//                the closed loop of USDvf (D-30): participants, transfersOpen, canReceive;
//                market orders (0.8.0): create / fund / allocate / amend, arbiter claims,
//                explicit gas limits (marketGasLimit)
//   roles.ts     RoleAdmin: grant / revoke / hasRole, default-admin hand-over, who holds what
//   gate.ts      GateClient: records, attestors, pause, revoke, record-hash checks
//   registry.ts  RegistryClient: applications, schemas, attestors, guardian, fact types
//   burn.ts      BurnReserveClient: EDM buyback and burn
//   energy.ts    EnergyClient: devices, meter windows, ETT, CLE and GRO certificates
//   export.ts    ExporterClient (L2) and MirrorClient (L1): PoV records on Ethereum
//   bridge.ts    EdsdBridgeClient (EDSD ↔ Ethereum) and EdmClient (L2EDM + L1EDMBurnLedger)
//   opstack.ts   the OP Stack contracts the bridge tokens use; withdrawal hashes and stages
//   deployment.ts  reading deployments/<network>/addresses.json (every client's fromDeployment)
//   events.ts    paginated log scans and EventIndexer (decoded events, checkpoints, reorgs)
//   base.ts      write options (withTxOptions), waitForFinality, block tags
//   cents.ts     whole cents of USDvf: centFee (half up to the cent), centSplit, floorCent,
//                isWholeCents — the same functions as the contracts' CentMath library
//   abis.ts      the ABIs, generated from the compiled contracts

export * from "./types";
export * from "./abis";
export {
  AttestorSigner,
  ATTESTATION_TYPE,
  ATTESTATION_TYPEHASH,
  ATTESTATION_TYPES,
  POV_DOMAIN_NAME,
  POV_DOMAIN_VERSION,
  povDomain,
  domainSeparator,
  attestationDigest,
  recoverAttestor,
  isSignedFor,
  requireConsumer,
  DEFAULT_ATTESTATION_TTL_SECONDS,
  type AttestOptions,
} from "./signer";
export {
  canonicalJson,
  sortedSet,
  povHashOf,
  billOfLadingFactHash,
  normalizeBillOfLading,
  subjectOf,
  uniquenessKeyOf,
  idOf,
  RECORD_TYPE,
  RECORD_TYPEHASH,
  RECORD_VERSION,
  attestorsHashOf,
  recordHashOf,
  recordIdOf,
  receiptIdOf,
  serialHashOf,
  serialKeyHashOf,
  sameSerialKey,
  fitsSerialFormat,
  serialKeyOf,
  meterSubjectOf,
  meterFactOf,
  bindSubjectOf,
  bindFactOf,
  carbonSubjectOf,
  carbonFactOf,
  maxKWhOf,
  MAX_SERIAL_LENGTH,
  isCanonicalSerial,
  serialProblem,
  canonicalSerial,
  assertCanonicalSerial,
  SerialNotCanonicalError,
  impliedPrice,
  minEdmFor,
  type BillOfLading,
  type JsonValue,
  type RecordFields,
} from "./evidence";
export {
  CONTRACT_NAMES,
  OP_STACK_CONTRACT_NAMES,
  REASONS,
  ERROR_EXPLANATIONS,
  explainError,
  EdmaRevertError,
  interfaceOf,
  outcomeName,
  explainReason,
  describeOutcome,
  decodeErrorData,
  decodeError,
  extractRevertData,
  isRevert,
  knownErrorSignatures,
  decodeLog,
  decodeLogs,
  findEvent,
  eventSignatures,
  plainValue,
  type AddressBook,
  type RawLog,
} from "./decode";
export {
  ContractClient,
  contractOf,
  checkWriteOptions,
  waitForFinality,
  resolveBlockNumber,
  TransactionReorgedError,
  FinalityTimeoutError,
  type Runner,
  type TxOverrides,
  type WaitPolicy,
  type WriteOptions,
  type Finality,
  type MinedRef,
  type FinalityReached,
} from "./base";
export {
  EventIndexer,
  DEFAULT_LOG_CHUNK_SIZE,
  logPages,
  scanLogs,
  type LogRange,
  type LogFilter,
  type LogPage,
  type IndexedEvent,
  type BlockRef,
  type IndexerCheckpoint,
  type IndexerHead,
  type IndexerPoll,
  type ReorgReport,
  type EventIndexerOptions,
} from "./events";
export { CENT, BPS, centFee, centSplit, floorCent, isWholeCents, type CentSplit } from "./cents";
export { RoleAdmin, CONTRACT_ROLES, DEFAULT_ADMIN_ROLE, roleId } from "./roles";
export {
  EdmaClient,
  canBeParticipant,
  OP_STACK_PREDEPLOY_FIRST,
  OP_STACK_PREDEPLOY_LAST,
  MARKET_GAS_LIMIT_CAP,
  marketGasLimit,
  type MarketLimits,
  type EdsdTotals,
  type SimulatedSettle,
} from "./client";
export { GateClient, simulateVerifyAs, type VerifyResult, type SimulatedVerify } from "./gate";
export { RegistryClient, type SchemaInput, type AttestorContext } from "./registry";
export {
  BurnReserveClient,
  type BurnLimits,
  type OpenBuybackResult,
  type CloseBuybackResult,
  type CancelBuybackResult,
  type BurnStrayResult,
} from "./burn";
export {
  EnergyClient,
  type EnergyAddresses,
  type EnergyConstants,
  type EnergySchemas,
  type EttBalance,
  type SerialOptions,
  type SimulatedMeterWindow,
  type SimulatedBindSerial,
  type SimulatedCarbonClaim,
} from "./energy";
export { ExporterClient, MirrorClient, type MirrorConfig, type MirrorStatusDetail } from "./export";
export {
  EdsdBridgeClient,
  EdmClient,
  BridgeRefusedError,
  type BridgeRunners,
  type BridgeOptions,
  type BridgePreflight,
  type BridgeResult,
  type EdsdBridgeAddresses,
  type EdsdSupplyCheck,
  type EdmAddresses,
  type EdmCounters,
  type EdmLedgerState,
  type EdmConsistency,
  type EdmBurnResult,
  type ReportBurnedResult,
} from "./bridge";
export {
  L2_STANDARD_BRIDGE,
  L2_CROSS_DOMAIN_MESSENGER,
  L2_TO_L1_MESSAGE_PASSER,
  DEFAULT_BRIDGE_GAS_LIMIT,
  DEFAULT_DEPOSIT_GAS_LIMIT,
  STANDARD_BRIDGE_ABI,
  CROSS_DOMAIN_MESSENGER_ABI,
  L2_TO_L1_MESSAGE_PASSER_ABI,
  OPTIMISM_PORTAL_ABI,
  DISPUTE_GAME_ABI,
  OP_STACK_ABIS,
  GAME_STATUS,
  hashWithdrawal,
  hashCrossDomainMessage,
  decodeVersionedNonce,
  decodeWithdrawalMessage,
  parseWithdrawals,
  withdrawalStatus,
  type WithdrawalTx,
  type CrossDomainMessage,
  type InitiatedWithdrawal,
  type WithdrawalStage,
  type WithdrawalProof,
  type WithdrawalStatus,
  type WithdrawalStatusOptions,
} from "./opstack";
export {
  DeploymentKeyError,
  EdsdNotBridgedError,
  closedLoopFromDeployment,
  isEdsdBridged,
  type ClosedLoopFromDeployment,
  deploymentAddress,
  optionalDeploymentAddress,
  edsdBridgeAddressesFromDeployment,
  edmAddressesFromDeployment,
} from "./deployment";
