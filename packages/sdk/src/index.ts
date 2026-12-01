// ── @edma/sdk ──────────────────────────────────────────────────────────────────
// TypeScript client (ethers v6) for the EDMA L2 contracts:
//   evidence.ts  deterministic hashing: povHash, factHash, subject, uniqueness key, record hash,
//                attestors hash, the subjects and facts of the energy application
//   signer.ts    EIP-712 attestations for the PoV gate
//   decode.ts    verdicts (Outcome + E_* reason), custom errors and events of every contract
//   client.ts    EdmaClient: TradeSettlement / EDSD / FeeRouter; `settle` is one transaction
//   roles.ts     RoleAdmin: grant / revoke / hasRole, default-admin hand-over, who holds what
//   gate.ts      GateClient: records, attestors, pause, revoke, record-hash checks
//   registry.ts  RegistryClient: applications, schemas, attestors, guardian, fact types
//   burn.ts      BurnReserveClient: EDM buyback and burn
//   energy.ts    EnergyClient: devices, meter windows, ETT, CLE and GRO certificates
//   export.ts    ExporterClient (L2) and MirrorClient (L1): PoV records on Ethereum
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
  REASONS,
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
export { ContractClient, contractOf, type Runner } from "./base";
export { RoleAdmin, CONTRACT_ROLES, DEFAULT_ADMIN_ROLE, roleId } from "./roles";
export { EdmaClient, type EdsdTotals, type SimulatedSettle } from "./client";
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
export { ExporterClient, MirrorClient, type MirrorConfig } from "./export";
