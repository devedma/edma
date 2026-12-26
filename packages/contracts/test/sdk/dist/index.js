"use strict";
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
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __exportStar = (this && this.__exportStar) || function(m, exports) {
    for (var p in m) if (p !== "default" && !Object.prototype.hasOwnProperty.call(exports, p)) __createBinding(exports, m, p);
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.OP_STACK_CONTRACT_NAMES = exports.CONTRACT_NAMES = exports.minEdmFor = exports.impliedPrice = exports.SerialNotCanonicalError = exports.assertCanonicalSerial = exports.canonicalSerial = exports.serialProblem = exports.isCanonicalSerial = exports.MAX_SERIAL_LENGTH = exports.maxKWhOf = exports.carbonFactOf = exports.carbonSubjectOf = exports.bindFactOf = exports.bindSubjectOf = exports.meterFactOf = exports.meterSubjectOf = exports.serialKeyOf = exports.fitsSerialFormat = exports.sameSerialKey = exports.serialKeyHashOf = exports.serialHashOf = exports.receiptIdOf = exports.recordIdOf = exports.recordHashOf = exports.attestorsHashOf = exports.RECORD_VERSION = exports.RECORD_TYPEHASH = exports.RECORD_TYPE = exports.idOf = exports.uniquenessKeyOf = exports.subjectOf = exports.normalizeBillOfLading = exports.billOfLadingFactHash = exports.povHashOf = exports.sortedSet = exports.canonicalJson = exports.DEFAULT_ATTESTATION_TTL_SECONDS = exports.requireConsumer = exports.isSignedFor = exports.recoverAttestor = exports.attestationDigest = exports.domainSeparator = exports.povDomain = exports.POV_DOMAIN_VERSION = exports.POV_DOMAIN_NAME = exports.ATTESTATION_TYPES = exports.ATTESTATION_TYPEHASH = exports.ATTESTATION_TYPE = exports.AttestorSigner = void 0;
exports.EnergyClient = exports.BurnReserveClient = exports.RegistryClient = exports.simulateVerifyAs = exports.GateClient = exports.marketGasLimit = exports.MARKET_GAS_LIMIT_CAP = exports.OP_STACK_PREDEPLOY_LAST = exports.OP_STACK_PREDEPLOY_FIRST = exports.canBeParticipant = exports.EdmaClient = exports.roleId = exports.DEFAULT_ADMIN_ROLE = exports.CONTRACT_ROLES = exports.RoleAdmin = exports.isWholeCents = exports.floorCent = exports.centSplit = exports.centFee = exports.BPS = exports.CENT = exports.scanLogs = exports.logPages = exports.DEFAULT_LOG_CHUNK_SIZE = exports.EventIndexer = exports.FinalityTimeoutError = exports.TransactionReorgedError = exports.resolveBlockNumber = exports.waitForFinality = exports.checkWriteOptions = exports.contractOf = exports.ContractClient = exports.plainValue = exports.eventSignatures = exports.findEvent = exports.decodeLogs = exports.decodeLog = exports.knownErrorSignatures = exports.isRevert = exports.extractRevertData = exports.decodeError = exports.decodeErrorData = exports.describeOutcome = exports.explainReason = exports.outcomeName = exports.interfaceOf = exports.EdmaRevertError = exports.explainError = exports.ERROR_EXPLANATIONS = exports.REASONS = void 0;
exports.edmAddressesFromDeployment = exports.edsdBridgeAddressesFromDeployment = exports.optionalDeploymentAddress = exports.deploymentAddress = exports.isEdsdBridged = exports.closedLoopFromDeployment = exports.EdsdNotBridgedError = exports.DeploymentKeyError = exports.withdrawalStatus = exports.parseWithdrawals = exports.decodeWithdrawalMessage = exports.decodeVersionedNonce = exports.hashCrossDomainMessage = exports.hashWithdrawal = exports.GAME_STATUS = exports.OP_STACK_ABIS = exports.DISPUTE_GAME_ABI = exports.OPTIMISM_PORTAL_ABI = exports.L2_TO_L1_MESSAGE_PASSER_ABI = exports.CROSS_DOMAIN_MESSENGER_ABI = exports.STANDARD_BRIDGE_ABI = exports.DEFAULT_DEPOSIT_GAS_LIMIT = exports.DEFAULT_BRIDGE_GAS_LIMIT = exports.L2_TO_L1_MESSAGE_PASSER = exports.L2_CROSS_DOMAIN_MESSENGER = exports.L2_STANDARD_BRIDGE = exports.BridgeRefusedError = exports.EdmClient = exports.EdsdBridgeClient = exports.MirrorClient = exports.ExporterClient = void 0;
__exportStar(require("./types"), exports);
__exportStar(require("./abis"), exports);
var signer_1 = require("./signer");
Object.defineProperty(exports, "AttestorSigner", { enumerable: true, get: function () { return signer_1.AttestorSigner; } });
Object.defineProperty(exports, "ATTESTATION_TYPE", { enumerable: true, get: function () { return signer_1.ATTESTATION_TYPE; } });
Object.defineProperty(exports, "ATTESTATION_TYPEHASH", { enumerable: true, get: function () { return signer_1.ATTESTATION_TYPEHASH; } });
Object.defineProperty(exports, "ATTESTATION_TYPES", { enumerable: true, get: function () { return signer_1.ATTESTATION_TYPES; } });
Object.defineProperty(exports, "POV_DOMAIN_NAME", { enumerable: true, get: function () { return signer_1.POV_DOMAIN_NAME; } });
Object.defineProperty(exports, "POV_DOMAIN_VERSION", { enumerable: true, get: function () { return signer_1.POV_DOMAIN_VERSION; } });
Object.defineProperty(exports, "povDomain", { enumerable: true, get: function () { return signer_1.povDomain; } });
Object.defineProperty(exports, "domainSeparator", { enumerable: true, get: function () { return signer_1.domainSeparator; } });
Object.defineProperty(exports, "attestationDigest", { enumerable: true, get: function () { return signer_1.attestationDigest; } });
Object.defineProperty(exports, "recoverAttestor", { enumerable: true, get: function () { return signer_1.recoverAttestor; } });
Object.defineProperty(exports, "isSignedFor", { enumerable: true, get: function () { return signer_1.isSignedFor; } });
Object.defineProperty(exports, "requireConsumer", { enumerable: true, get: function () { return signer_1.requireConsumer; } });
Object.defineProperty(exports, "DEFAULT_ATTESTATION_TTL_SECONDS", { enumerable: true, get: function () { return signer_1.DEFAULT_ATTESTATION_TTL_SECONDS; } });
var evidence_1 = require("./evidence");
Object.defineProperty(exports, "canonicalJson", { enumerable: true, get: function () { return evidence_1.canonicalJson; } });
Object.defineProperty(exports, "sortedSet", { enumerable: true, get: function () { return evidence_1.sortedSet; } });
Object.defineProperty(exports, "povHashOf", { enumerable: true, get: function () { return evidence_1.povHashOf; } });
Object.defineProperty(exports, "billOfLadingFactHash", { enumerable: true, get: function () { return evidence_1.billOfLadingFactHash; } });
Object.defineProperty(exports, "normalizeBillOfLading", { enumerable: true, get: function () { return evidence_1.normalizeBillOfLading; } });
Object.defineProperty(exports, "subjectOf", { enumerable: true, get: function () { return evidence_1.subjectOf; } });
Object.defineProperty(exports, "uniquenessKeyOf", { enumerable: true, get: function () { return evidence_1.uniquenessKeyOf; } });
Object.defineProperty(exports, "idOf", { enumerable: true, get: function () { return evidence_1.idOf; } });
Object.defineProperty(exports, "RECORD_TYPE", { enumerable: true, get: function () { return evidence_1.RECORD_TYPE; } });
Object.defineProperty(exports, "RECORD_TYPEHASH", { enumerable: true, get: function () { return evidence_1.RECORD_TYPEHASH; } });
Object.defineProperty(exports, "RECORD_VERSION", { enumerable: true, get: function () { return evidence_1.RECORD_VERSION; } });
Object.defineProperty(exports, "attestorsHashOf", { enumerable: true, get: function () { return evidence_1.attestorsHashOf; } });
Object.defineProperty(exports, "recordHashOf", { enumerable: true, get: function () { return evidence_1.recordHashOf; } });
Object.defineProperty(exports, "recordIdOf", { enumerable: true, get: function () { return evidence_1.recordIdOf; } });
Object.defineProperty(exports, "receiptIdOf", { enumerable: true, get: function () { return evidence_1.receiptIdOf; } });
Object.defineProperty(exports, "serialHashOf", { enumerable: true, get: function () { return evidence_1.serialHashOf; } });
Object.defineProperty(exports, "serialKeyHashOf", { enumerable: true, get: function () { return evidence_1.serialKeyHashOf; } });
Object.defineProperty(exports, "sameSerialKey", { enumerable: true, get: function () { return evidence_1.sameSerialKey; } });
Object.defineProperty(exports, "fitsSerialFormat", { enumerable: true, get: function () { return evidence_1.fitsSerialFormat; } });
Object.defineProperty(exports, "serialKeyOf", { enumerable: true, get: function () { return evidence_1.serialKeyOf; } });
Object.defineProperty(exports, "meterSubjectOf", { enumerable: true, get: function () { return evidence_1.meterSubjectOf; } });
Object.defineProperty(exports, "meterFactOf", { enumerable: true, get: function () { return evidence_1.meterFactOf; } });
Object.defineProperty(exports, "bindSubjectOf", { enumerable: true, get: function () { return evidence_1.bindSubjectOf; } });
Object.defineProperty(exports, "bindFactOf", { enumerable: true, get: function () { return evidence_1.bindFactOf; } });
Object.defineProperty(exports, "carbonSubjectOf", { enumerable: true, get: function () { return evidence_1.carbonSubjectOf; } });
Object.defineProperty(exports, "carbonFactOf", { enumerable: true, get: function () { return evidence_1.carbonFactOf; } });
Object.defineProperty(exports, "maxKWhOf", { enumerable: true, get: function () { return evidence_1.maxKWhOf; } });
Object.defineProperty(exports, "MAX_SERIAL_LENGTH", { enumerable: true, get: function () { return evidence_1.MAX_SERIAL_LENGTH; } });
Object.defineProperty(exports, "isCanonicalSerial", { enumerable: true, get: function () { return evidence_1.isCanonicalSerial; } });
Object.defineProperty(exports, "serialProblem", { enumerable: true, get: function () { return evidence_1.serialProblem; } });
Object.defineProperty(exports, "canonicalSerial", { enumerable: true, get: function () { return evidence_1.canonicalSerial; } });
Object.defineProperty(exports, "assertCanonicalSerial", { enumerable: true, get: function () { return evidence_1.assertCanonicalSerial; } });
Object.defineProperty(exports, "SerialNotCanonicalError", { enumerable: true, get: function () { return evidence_1.SerialNotCanonicalError; } });
Object.defineProperty(exports, "impliedPrice", { enumerable: true, get: function () { return evidence_1.impliedPrice; } });
Object.defineProperty(exports, "minEdmFor", { enumerable: true, get: function () { return evidence_1.minEdmFor; } });
var decode_1 = require("./decode");
Object.defineProperty(exports, "CONTRACT_NAMES", { enumerable: true, get: function () { return decode_1.CONTRACT_NAMES; } });
Object.defineProperty(exports, "OP_STACK_CONTRACT_NAMES", { enumerable: true, get: function () { return decode_1.OP_STACK_CONTRACT_NAMES; } });
Object.defineProperty(exports, "REASONS", { enumerable: true, get: function () { return decode_1.REASONS; } });
Object.defineProperty(exports, "ERROR_EXPLANATIONS", { enumerable: true, get: function () { return decode_1.ERROR_EXPLANATIONS; } });
Object.defineProperty(exports, "explainError", { enumerable: true, get: function () { return decode_1.explainError; } });
Object.defineProperty(exports, "EdmaRevertError", { enumerable: true, get: function () { return decode_1.EdmaRevertError; } });
Object.defineProperty(exports, "interfaceOf", { enumerable: true, get: function () { return decode_1.interfaceOf; } });
Object.defineProperty(exports, "outcomeName", { enumerable: true, get: function () { return decode_1.outcomeName; } });
Object.defineProperty(exports, "explainReason", { enumerable: true, get: function () { return decode_1.explainReason; } });
Object.defineProperty(exports, "describeOutcome", { enumerable: true, get: function () { return decode_1.describeOutcome; } });
Object.defineProperty(exports, "decodeErrorData", { enumerable: true, get: function () { return decode_1.decodeErrorData; } });
Object.defineProperty(exports, "decodeError", { enumerable: true, get: function () { return decode_1.decodeError; } });
Object.defineProperty(exports, "extractRevertData", { enumerable: true, get: function () { return decode_1.extractRevertData; } });
Object.defineProperty(exports, "isRevert", { enumerable: true, get: function () { return decode_1.isRevert; } });
Object.defineProperty(exports, "knownErrorSignatures", { enumerable: true, get: function () { return decode_1.knownErrorSignatures; } });
Object.defineProperty(exports, "decodeLog", { enumerable: true, get: function () { return decode_1.decodeLog; } });
Object.defineProperty(exports, "decodeLogs", { enumerable: true, get: function () { return decode_1.decodeLogs; } });
Object.defineProperty(exports, "findEvent", { enumerable: true, get: function () { return decode_1.findEvent; } });
Object.defineProperty(exports, "eventSignatures", { enumerable: true, get: function () { return decode_1.eventSignatures; } });
Object.defineProperty(exports, "plainValue", { enumerable: true, get: function () { return decode_1.plainValue; } });
var base_1 = require("./base");
Object.defineProperty(exports, "ContractClient", { enumerable: true, get: function () { return base_1.ContractClient; } });
Object.defineProperty(exports, "contractOf", { enumerable: true, get: function () { return base_1.contractOf; } });
Object.defineProperty(exports, "checkWriteOptions", { enumerable: true, get: function () { return base_1.checkWriteOptions; } });
Object.defineProperty(exports, "waitForFinality", { enumerable: true, get: function () { return base_1.waitForFinality; } });
Object.defineProperty(exports, "resolveBlockNumber", { enumerable: true, get: function () { return base_1.resolveBlockNumber; } });
Object.defineProperty(exports, "TransactionReorgedError", { enumerable: true, get: function () { return base_1.TransactionReorgedError; } });
Object.defineProperty(exports, "FinalityTimeoutError", { enumerable: true, get: function () { return base_1.FinalityTimeoutError; } });
var events_1 = require("./events");
Object.defineProperty(exports, "EventIndexer", { enumerable: true, get: function () { return events_1.EventIndexer; } });
Object.defineProperty(exports, "DEFAULT_LOG_CHUNK_SIZE", { enumerable: true, get: function () { return events_1.DEFAULT_LOG_CHUNK_SIZE; } });
Object.defineProperty(exports, "logPages", { enumerable: true, get: function () { return events_1.logPages; } });
Object.defineProperty(exports, "scanLogs", { enumerable: true, get: function () { return events_1.scanLogs; } });
var cents_1 = require("./cents");
Object.defineProperty(exports, "CENT", { enumerable: true, get: function () { return cents_1.CENT; } });
Object.defineProperty(exports, "BPS", { enumerable: true, get: function () { return cents_1.BPS; } });
Object.defineProperty(exports, "centFee", { enumerable: true, get: function () { return cents_1.centFee; } });
Object.defineProperty(exports, "centSplit", { enumerable: true, get: function () { return cents_1.centSplit; } });
Object.defineProperty(exports, "floorCent", { enumerable: true, get: function () { return cents_1.floorCent; } });
Object.defineProperty(exports, "isWholeCents", { enumerable: true, get: function () { return cents_1.isWholeCents; } });
var roles_1 = require("./roles");
Object.defineProperty(exports, "RoleAdmin", { enumerable: true, get: function () { return roles_1.RoleAdmin; } });
Object.defineProperty(exports, "CONTRACT_ROLES", { enumerable: true, get: function () { return roles_1.CONTRACT_ROLES; } });
Object.defineProperty(exports, "DEFAULT_ADMIN_ROLE", { enumerable: true, get: function () { return roles_1.DEFAULT_ADMIN_ROLE; } });
Object.defineProperty(exports, "roleId", { enumerable: true, get: function () { return roles_1.roleId; } });
var client_1 = require("./client");
Object.defineProperty(exports, "EdmaClient", { enumerable: true, get: function () { return client_1.EdmaClient; } });
Object.defineProperty(exports, "canBeParticipant", { enumerable: true, get: function () { return client_1.canBeParticipant; } });
Object.defineProperty(exports, "OP_STACK_PREDEPLOY_FIRST", { enumerable: true, get: function () { return client_1.OP_STACK_PREDEPLOY_FIRST; } });
Object.defineProperty(exports, "OP_STACK_PREDEPLOY_LAST", { enumerable: true, get: function () { return client_1.OP_STACK_PREDEPLOY_LAST; } });
Object.defineProperty(exports, "MARKET_GAS_LIMIT_CAP", { enumerable: true, get: function () { return client_1.MARKET_GAS_LIMIT_CAP; } });
Object.defineProperty(exports, "marketGasLimit", { enumerable: true, get: function () { return client_1.marketGasLimit; } });
var gate_1 = require("./gate");
Object.defineProperty(exports, "GateClient", { enumerable: true, get: function () { return gate_1.GateClient; } });
Object.defineProperty(exports, "simulateVerifyAs", { enumerable: true, get: function () { return gate_1.simulateVerifyAs; } });
var registry_1 = require("./registry");
Object.defineProperty(exports, "RegistryClient", { enumerable: true, get: function () { return registry_1.RegistryClient; } });
var burn_1 = require("./burn");
Object.defineProperty(exports, "BurnReserveClient", { enumerable: true, get: function () { return burn_1.BurnReserveClient; } });
var energy_1 = require("./energy");
Object.defineProperty(exports, "EnergyClient", { enumerable: true, get: function () { return energy_1.EnergyClient; } });
var export_1 = require("./export");
Object.defineProperty(exports, "ExporterClient", { enumerable: true, get: function () { return export_1.ExporterClient; } });
Object.defineProperty(exports, "MirrorClient", { enumerable: true, get: function () { return export_1.MirrorClient; } });
var bridge_1 = require("./bridge");
Object.defineProperty(exports, "EdsdBridgeClient", { enumerable: true, get: function () { return bridge_1.EdsdBridgeClient; } });
Object.defineProperty(exports, "EdmClient", { enumerable: true, get: function () { return bridge_1.EdmClient; } });
Object.defineProperty(exports, "BridgeRefusedError", { enumerable: true, get: function () { return bridge_1.BridgeRefusedError; } });
var opstack_1 = require("./opstack");
Object.defineProperty(exports, "L2_STANDARD_BRIDGE", { enumerable: true, get: function () { return opstack_1.L2_STANDARD_BRIDGE; } });
Object.defineProperty(exports, "L2_CROSS_DOMAIN_MESSENGER", { enumerable: true, get: function () { return opstack_1.L2_CROSS_DOMAIN_MESSENGER; } });
Object.defineProperty(exports, "L2_TO_L1_MESSAGE_PASSER", { enumerable: true, get: function () { return opstack_1.L2_TO_L1_MESSAGE_PASSER; } });
Object.defineProperty(exports, "DEFAULT_BRIDGE_GAS_LIMIT", { enumerable: true, get: function () { return opstack_1.DEFAULT_BRIDGE_GAS_LIMIT; } });
Object.defineProperty(exports, "DEFAULT_DEPOSIT_GAS_LIMIT", { enumerable: true, get: function () { return opstack_1.DEFAULT_DEPOSIT_GAS_LIMIT; } });
Object.defineProperty(exports, "STANDARD_BRIDGE_ABI", { enumerable: true, get: function () { return opstack_1.STANDARD_BRIDGE_ABI; } });
Object.defineProperty(exports, "CROSS_DOMAIN_MESSENGER_ABI", { enumerable: true, get: function () { return opstack_1.CROSS_DOMAIN_MESSENGER_ABI; } });
Object.defineProperty(exports, "L2_TO_L1_MESSAGE_PASSER_ABI", { enumerable: true, get: function () { return opstack_1.L2_TO_L1_MESSAGE_PASSER_ABI; } });
Object.defineProperty(exports, "OPTIMISM_PORTAL_ABI", { enumerable: true, get: function () { return opstack_1.OPTIMISM_PORTAL_ABI; } });
Object.defineProperty(exports, "DISPUTE_GAME_ABI", { enumerable: true, get: function () { return opstack_1.DISPUTE_GAME_ABI; } });
Object.defineProperty(exports, "OP_STACK_ABIS", { enumerable: true, get: function () { return opstack_1.OP_STACK_ABIS; } });
Object.defineProperty(exports, "GAME_STATUS", { enumerable: true, get: function () { return opstack_1.GAME_STATUS; } });
Object.defineProperty(exports, "hashWithdrawal", { enumerable: true, get: function () { return opstack_1.hashWithdrawal; } });
Object.defineProperty(exports, "hashCrossDomainMessage", { enumerable: true, get: function () { return opstack_1.hashCrossDomainMessage; } });
Object.defineProperty(exports, "decodeVersionedNonce", { enumerable: true, get: function () { return opstack_1.decodeVersionedNonce; } });
Object.defineProperty(exports, "decodeWithdrawalMessage", { enumerable: true, get: function () { return opstack_1.decodeWithdrawalMessage; } });
Object.defineProperty(exports, "parseWithdrawals", { enumerable: true, get: function () { return opstack_1.parseWithdrawals; } });
Object.defineProperty(exports, "withdrawalStatus", { enumerable: true, get: function () { return opstack_1.withdrawalStatus; } });
var deployment_1 = require("./deployment");
Object.defineProperty(exports, "DeploymentKeyError", { enumerable: true, get: function () { return deployment_1.DeploymentKeyError; } });
Object.defineProperty(exports, "EdsdNotBridgedError", { enumerable: true, get: function () { return deployment_1.EdsdNotBridgedError; } });
Object.defineProperty(exports, "closedLoopFromDeployment", { enumerable: true, get: function () { return deployment_1.closedLoopFromDeployment; } });
Object.defineProperty(exports, "isEdsdBridged", { enumerable: true, get: function () { return deployment_1.isEdsdBridged; } });
Object.defineProperty(exports, "deploymentAddress", { enumerable: true, get: function () { return deployment_1.deploymentAddress; } });
Object.defineProperty(exports, "optionalDeploymentAddress", { enumerable: true, get: function () { return deployment_1.optionalDeploymentAddress; } });
Object.defineProperty(exports, "edsdBridgeAddressesFromDeployment", { enumerable: true, get: function () { return deployment_1.edsdBridgeAddressesFromDeployment; } });
Object.defineProperty(exports, "edmAddressesFromDeployment", { enumerable: true, get: function () { return deployment_1.edmAddressesFromDeployment; } });
//# sourceMappingURL=index.js.map