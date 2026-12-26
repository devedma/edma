// Pure helpers of the L2→L1 relayer: hashing, log parsing, proof construction and message
// decoding. Nothing here talks to a chain, so everything is unit-tested against fixtures
// captured from real withdrawals (test/relay/): the local devnet (October 2024 contracts) and the
// testnet rehearsal chain (op-contracts v9.0.0).
//
// Two generations of the L1 contracts are supported; relay.js finds out which one it faces by
// calling the contracts, never from a version string alone:
//   "portal"    OptimismPortal2 of October 2024 (the ops-bedrock devnet). The portal itself keeps
//               the respected game type and the blacklist; errors are bare names (Unproven,
//               ProposalNotValidated, …) or require strings; games are FaultDisputeGames keyed by
//               L2 BLOCK NUMBER (l2BlockNumber(), rootClaim() = the output root).
//   "registry"  op-contracts v9.0.0 (OptimismPortal2 6.x). The portal asks its
//               AnchorStateRegistry (isGameProper / isGameRespected / isGameClaimValid); errors
//               are prefixed (OptimismPortal_Unproven, …); the respected games are SUPER-ROOT
//               games keyed by L2 TIMESTAMP (l2SequenceNumber(); rootClaim() is the super root,
//               rootClaimByChainId(l2ChainId) the output root of one chain).
//
// References (OP monorepo, packages/contracts-bedrock/src):
//   libraries/Hashing.sol            hashWithdrawal, hashOutputRootProof, hashCrossDomainMessageV1
//   libraries/Encoding.sol           versioned nonces
//   L1/OptimismPortal2.sol           proveWithdrawalTransaction (storage key, value 0x01)
//   dispute/AnchorStateRegistry.sol  isGameProper, isGameRespected, isGameClaimValid (v9)
//   dispute/SuperPermissionedDisputeGame.sol, SuperFaultDisputeGame.sol   super-root games (v9)
//   libraries/trie/MerkleTrie.sol    how the portal walks the proof
//   L2/L2ToL1MessagePasser.sol       MessagePassed, sentMessages mapping at slot 0
//   universal/CrossDomainMessenger.sol   SentMessage, relayMessage
"use strict";

const { ethers } = require("ethers");

const coder = ethers.AbiCoder.defaultAbiCoder();

// ─── Predeploys and constants ────────────────────────────────────────────────
const L2_TO_L1_MESSAGE_PASSER = "0x4200000000000000000000000000000000000016";
const L2_CROSS_DOMAIN_MESSENGER = "0x4200000000000000000000000000000000000007";
const L2_STANDARD_BRIDGE = "0x4200000000000000000000000000000000000010";
/// tx.origin the OP contracts treat as "this is a gas estimation": a failing inner call
/// reverts instead of being swallowed, so eth_estimateGas returns the gas a SUCCESSFUL relay needs.
const ESTIMATION_ADDRESS = "0x0000000000000000000000000000000000000001";
const OUTPUT_ROOT_VERSION = ethers.ZeroHash;
const GAME_STATUS = ["IN_PROGRESS", "CHALLENGER_WINS", "DEFENDER_WINS"];
const RECORD_STATUS = ["NONE", "VALID", "REVOKED"];

// ─── ABIs (hand-written fragments; nothing is compiled) ──────────────────────
const MESSAGE_PASSER_ABI = [
  "event MessagePassed(uint256 indexed nonce, address indexed sender, address indexed target, uint256 value, uint256 gasLimit, bytes data, bytes32 withdrawalHash)",
  "function sentMessages(bytes32) view returns (bool)",
];

const MESSENGER_ABI = [
  "event SentMessage(address indexed target, address sender, bytes message, uint256 messageNonce, uint256 gasLimit)",
  "event SentMessageExtension1(address indexed sender, uint256 value)",
  "event RelayedMessage(bytes32 indexed msgHash)",
  "event FailedRelayedMessage(bytes32 indexed msgHash)",
  "function relayMessage(uint256 _nonce, address _sender, address _target, uint256 _value, uint256 _minGasLimit, bytes _message) payable",
  "function successfulMessages(bytes32) view returns (bool)",
  "function failedMessages(bytes32) view returns (bool)",
  "function portal() view returns (address)",
  "function PORTAL() view returns (address)",
  "function paused() view returns (bool)",
];

const WITHDRAWAL_TUPLE = "tuple(uint256 nonce, address sender, address target, uint256 value, uint256 gasLimit, bytes data)";
const OUTPUT_ROOT_PROOF_TUPLE = "tuple(bytes32 version, bytes32 stateRoot, bytes32 messagePasserStorageRoot, bytes32 latestBlockhash)";

const PORTAL_ABI = [
  `function proveWithdrawalTransaction(${WITHDRAWAL_TUPLE} _tx, uint256 _disputeGameIndex, ${OUTPUT_ROOT_PROOF_TUPLE} _outputRootProof, bytes[] _withdrawalProof)`,
  `function finalizeWithdrawalTransaction(${WITHDRAWAL_TUPLE} _tx)`,
  `function finalizeWithdrawalTransactionExternalProof(${WITHDRAWAL_TUPLE} _tx, address _proofSubmitter)`,
  "function checkWithdrawal(bytes32 _withdrawalHash, address _proofSubmitter) view",
  "function provenWithdrawals(bytes32, address) view returns (address disputeGameProxy, uint64 timestamp)",
  "function finalizedWithdrawals(bytes32) view returns (bool)",
  "function numProofSubmitters(bytes32) view returns (uint256)",
  "function proofSubmitters(bytes32, uint256) view returns (address)",
  "function disputeGameFactory() view returns (address)",
  "function disputeGameBlacklist(address) view returns (bool)",
  "function respectedGameType() view returns (uint32)",
  "function respectedGameTypeUpdatedAt() view returns (uint64)",
  "function proofMaturityDelaySeconds() view returns (uint256)",
  "function disputeGameFinalityDelaySeconds() view returns (uint256)",
  "function paused() view returns (bool)",
  "function version() view returns (string)",
  // op-contracts v9 only (absent on the October 2024 portal: the probe relay.js makes)
  "function anchorStateRegistry() view returns (address)",
  "function systemConfig() view returns (address)",
  "function deleteProvenWithdrawal(bytes32 _withdrawalHash, address _proofSubmitter)",
  "event WithdrawalProven(bytes32 indexed withdrawalHash, address indexed from, address indexed to)",
  "event WithdrawalFinalized(bytes32 indexed withdrawalHash, bool success)",
  "error CallPaused()",
  "error BadTarget()",
  "error InvalidGameType()",
  "error InvalidProof()",
  "error InvalidDisputeGame()",
  "error InvalidMerkleProof()",
  "error Blacklisted()",
  "error Unproven()",
  "error ProposalNotValidated()",
  "error AlreadyFinalized()",
  "error NonReentrant()",
  "error GasEstimation()",
  // op-contracts v9.0.0 (OptimismPortal2 6.x): the same conditions under prefixed names, and some new ones
  "error OptimismPortal_AlreadyFinalized()",
  "error OptimismPortal_BadTarget()",
  "error OptimismPortal_CalldataTooLarge()",
  "error OptimismPortal_CallPaused()",
  "error OptimismPortal_NotAllowedOnCGTMode()",
  "error OptimismPortal_GasEstimation()",
  "error OptimismPortal_GasLimitTooLow()",
  "error OptimismPortal_ImproperDisputeGame()",
  "error OptimismPortal_InvalidDisputeGame()",
  "error OptimismPortal_InvalidInteropState()",
  "error OptimismPortal_InvalidMerkleProof()",
  "error OptimismPortal_InvalidOutputRootProof()",
  "error OptimismPortal_InvalidProofTimestamp()",
  "error OptimismPortal_InvalidRootClaim()",
  "error OptimismPortal_L1CDMCallFailed()",
  "error OptimismPortal_NoReentrancy()",
  "error OptimismPortal_ProofNotOldEnough()",
  "error OptimismPortal_Unproven()",
  "error OptimismPortal_InvalidLockboxState()",
  "error OptimismPortal_DisputeGameNotInvalidated()",
];

/// AnchorStateRegistry of op-contracts v9: what the portal asks before it accepts a game.
const ANCHOR_STATE_REGISTRY_ABI = [
  "function isGameProper(address) view returns (bool)",
  "function isGameRespected(address) view returns (bool)",
  "function isGameBlacklisted(address) view returns (bool)",
  "function isGameRetired(address) view returns (bool)",
  "function isGameResolved(address) view returns (bool)",
  "function isGameFinalized(address) view returns (bool)",
  "function isGameClaimValid(address) view returns (bool)",
  "function respectedGameType() view returns (uint32)",
  "function retirementTimestamp() view returns (uint64)",
  "function disputeGameFinalityDelaySeconds() view returns (uint256)",
  "function paused() view returns (bool)",
];

const FACTORY_ABI = [
  "function gameCount() view returns (uint256)",
  "function gameAtIndex(uint256) view returns (uint32 gameType, uint64 timestamp, address proxy)",
];

const GAME_ABI = [
  "function l2BlockNumber() view returns (uint256)",
  "function rootClaim() view returns (bytes32)",
  // super-root games (op-contracts v9): keyed by L2 timestamp, one output root per chain
  "function l2SequenceNumber() view returns (uint256)",
  "function rootClaimByChainId(uint256) view returns (bytes32)",
  "function wasRespectedGameTypeWhenCreated() view returns (bool)",
  "function status() view returns (uint8)",
  "function gameType() view returns (uint32)",
  "function createdAt() view returns (uint64)",
  "function resolvedAt() view returns (uint64)",
  "function claimDataLen() view returns (uint256)",
  "function maxClockDuration() view returns (uint64)",
  "function getChallengerDuration(uint256) view returns (uint64)",
  "function resolvedSubgames(uint256) view returns (bool)",
  "function resolveClaim(uint256 _claimIndex, uint256 _numToResolve)",
  "function resolve() returns (uint8)",
  "event Resolved(uint8 indexed status)",
  "error ClockNotExpired()",
  "error ClaimAlreadyResolved()",
  "error GameNotInProgress()",
  "error OutOfOrderResolution()",
  "error UnknownChainId()",
  "error NoChainIdNeeded()",
];

// ─── StandardBridge and the EDM burn report (script/bridge, src/bridge) ──────
const L2_BRIDGE_ABI = [
  "event ERC20BridgeInitiated(address indexed localToken, address indexed remoteToken, address indexed from, address to, uint256 amount, bytes extraData)",
  "event WithdrawalInitiated(address indexed l1Token, address indexed l2Token, address indexed from, address to, uint256 amount, bytes extraData)",
  "function deposits(address localToken, address remoteToken) view returns (uint256)",
];
/// What an L2→L1 bridge message makes the L1StandardBridge do.
const L1_BRIDGE_ABI = [
  "function finalizeBridgeERC20(address _localToken, address _remoteToken, address _from, address _to, uint256 _amount, bytes _extraData)",
  "function finalizeBridgeETH(address _from, address _to, uint256 _amount, bytes _extraData) payable",
  "function deposits(address localToken, address remoteToken) view returns (uint256)",
];
/// The USDvf closed loop of the EDSD contract (decision D-30): while transfersOpen() is false
/// nothing can be bridged (the L2StandardBridge is never a participant).
const EDSD_CLOSED_LOOP_ABI = ["function transfersOpen() view returns (bool)"];
const L2_EDM_ABI = [
  "event BurnReported(uint256 totalBurned, address indexed ledger, uint32 minGasLimit)",
  "function reportBurned(uint32 minGasLimit) returns (uint256 reported)",
  "function totalBurned() view returns (uint256)",
  "function lastReportedBurned() view returns (uint256)",
  "function BURN_LEDGER() view returns (address)",
  "function MIN_REPORT_GAS_LIMIT() view returns (uint32)",
];
const BURN_LEDGER_ABI = [
  "function receiveTotalBurned(uint256 totalBurned)",
  "function burnedOnL2() view returns (uint256)",
  "function l2Token() view returns (address)",
  "function escrowed() view returns (uint256)",
  "function effectiveTotalSupply() view returns (uint256)",
  "error NotMessenger(address caller)",
  "error NotL2Token(address xDomainSender)",
  "error BurnedExceedsEscrow(uint256 reported, uint256 escrowed)",
  "error L2TokenNotSet()",
];
const ERC20_ABI = [
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
];

const RECORD_TUPLE =
  "tuple(bytes32 recordId, bytes32 appId, bytes32 subject, bytes32 schemaId, bytes32 povHash, bytes32 factHash, bytes32 uniquenessKey, bytes32 attestorsHash, address consumer, uint64 verifiedAt, uint8 status)";
/// The eleven fields of PoVTypes.Record, in order.
const RECORD_FIELDS = [
  "recordId", "appId", "subject", "schemaId", "povHash", "factHash", "uniquenessKey", "attestorsHash", "consumer", "verifiedAt", "status",
];

const MIRROR_ABI = [
  `function receiveRecord(${RECORD_TUPLE} record, uint8 version, bytes32 recordHash, uint64 nonce)`,
  "function receiveStatus(bytes32 recordId, uint8 status, uint64 nonce)",
  "function receiveAttestors(bytes32 recordId, address[] attestors, bytes32[] roles)",
  `function getRecord(bytes32 recordId) view returns (${RECORD_TUPLE})`,
  "function statusOf(bytes32) view returns (uint8)",
  // statusOf / isValid / getRecord report REVOKED for a record superseded by a newer one of the
  // same subject; storedStatusOf is what the messages delivered (compare THAT with the gate).
  "function storedStatusOf(bytes32) view returns (uint8)",
  "function isSuperseded(bytes32) view returns (bool)",
  "function isValid(bytes32) view returns (bool)",
  "function isKnown(bytes32) view returns (bool)",
  "function recordHashOf(bytes32) view returns (bytes32)",
  "function attestorsHashOf(bytes32) view returns (bytes32)",
  "function getRecordAttestors(bytes32) view returns (address[] attestors, bytes32[] roles)",
  "function attestorsKnown(bytes32) view returns (bool)",
  "function recordVersionOf(bytes32) view returns (uint8)",
  "function recordOf(bytes32 appId, bytes32 subject) view returns (bytes32)",
  "function claimedBy(bytes32) view returns (bytes32)",
  "function receivedAt(bytes32) view returns (uint64)",
  "function lastNonce(bytes32) view returns (uint64)",
  "function MESSENGER() view returns (address)",
  "function EXPORTER() view returns (address)",
  "function L2_CHAIN_ID() view returns (uint256)",
  "function L2_GATE() view returns (address)",
  "function RECORD_TYPEHASH() view returns (bytes32)",
  "function RECORD_VERSION() view returns (uint8)",
  "event RecordMirrored(bytes32 indexed recordId, bytes32 indexed recordHash, bytes32 indexed appId, bytes32 subject, bytes32 schemaId, bytes32 uniquenessKey, uint8 status, uint64 nonce)",
  "event StatusMirrored(bytes32 indexed recordId, uint8 previousStatus, uint8 newStatus, uint64 nonce)",
  "event AttestorsMirrored(bytes32 indexed recordId, bytes32 indexed attestorsHash, uint256 count)",
  "event StaleStatusIgnored(bytes32 indexed recordId, uint64 nonce, uint64 lastNonce)",
  "error NotMessenger(address caller)",
  "error NotExporter(address xDomainSender)",
  "error InvalidStatus()",
  "error InvalidNonce()",
  "error RecordHashMismatch(bytes32 recordId, bytes32 computed, bytes32 sentHash)",
  "error RecordFieldsMismatch(bytes32 recordId, bytes32 storedHash, bytes32 sentHash)",
  "error UnsupportedRecordVersion(uint8 version)",
  "error RecordNotMirrored(bytes32 recordId)",
  "error InvalidAttestorList(uint256 attestors, uint256 roles)",
  "error AttestorsHashMismatch(bytes32 recordId, bytes32 computed, bytes32 expected)",
  "error UniquenessKeyConflict(bytes32 uniquenessKey, bytes32 heldBy, bytes32 recordId)",
];

const EXPORTER_ABI = [
  "event RecordExported(bytes32 indexed recordId, bytes32 indexed recordHash, uint8 status, uint64 nonce, address indexed sender)",
  "event StatusExported(bytes32 indexed recordId, uint8 status, uint64 nonce, address indexed sender)",
  "event AttestorsExported(bytes32 indexed recordId, bytes32 indexed attestorsHash, uint256 count, address indexed sender)",
  "function exportCount(bytes32) view returns (uint64)",
  "function lastExportedStatus(bytes32) view returns (uint8)",
  "function mirror() view returns (address)",
  "function GATE() view returns (address)",
  "function MESSENGER() view returns (address)",
  "function MIN_RECORD_GAS_LIMIT() view returns (uint32)",
  "function MIN_STATUS_GAS_LIMIT() view returns (uint32)",
  "function MIN_ATTESTORS_GAS_LIMIT() view returns (uint32)",
  "function MAX_GAS_LIMIT() view returns (uint32)",
];

const GATE_ABI = [
  `function getRecord(bytes32 recordId) view returns (${RECORD_TUPLE})`,
  "function getRecordAttestors(bytes32) view returns (address[] attestors, bytes32[] roles)",
  "function recordHash(bytes32) view returns (bytes32)",
  "function attestorsHashOf(address[] attestors, bytes32[] roles) pure returns (bytes32)",
  "function RECORD_TYPEHASH() view returns (bytes32)",
  "function RECORD_VERSION() view returns (uint8)",
];

const messagePasserInterface = new ethers.Interface(MESSAGE_PASSER_ABI);
const l2BridgeInterface = new ethers.Interface(L2_BRIDGE_ABI);
const l1BridgeInterface = new ethers.Interface(L1_BRIDGE_ABI);
const l2EdmInterface = new ethers.Interface(L2_EDM_ABI);
const burnLedgerInterface = new ethers.Interface(BURN_LEDGER_ABI);
const messengerInterface = new ethers.Interface(MESSENGER_ABI);
const mirrorInterface = new ethers.Interface(MIRROR_ABI);
const exporterInterface = new ethers.Interface(EXPORTER_ABI);

const RECORD_TYPEHASH = ethers.id(
  "PoVRecord(uint8 version,uint256 chainId,address gate,bytes32 recordId,bytes32 appId,bytes32 subject,bytes32 schemaId,bytes32 povHash,bytes32 factHash,bytes32 uniquenessKey,bytes32 attestorsHash,address consumer,uint64 verifiedAt)"
);

// ─── Hashing ─────────────────────────────────────────────────────────────────
/// Hashing.hashWithdrawal: keccak256(abi.encode(nonce, sender, target, value, gasLimit, data)).
function hashWithdrawal(w) {
  return ethers.keccak256(
    coder.encode(
      ["uint256", "address", "address", "uint256", "uint256", "bytes"],
      [w.nonce, w.sender, w.target, w.value, w.gasLimit, w.data]
    )
  );
}

/// Storage slot of `sentMessages[withdrawalHash]` in L2ToL1MessagePasser (mapping at slot 0).
function messagePasserStorageSlot(withdrawalHash) {
  return ethers.keccak256(coder.encode(["bytes32", "uint256"], [withdrawalHash, 0]));
}

/// Hashing.hashOutputRootProof: keccak256(abi.encode(version, stateRoot, messagePasserStorageRoot, latestBlockhash)).
function hashOutputRootProof(p) {
  return ethers.keccak256(
    coder.encode(["bytes32", "bytes32", "bytes32", "bytes32"], [p.version, p.stateRoot, p.messagePasserStorageRoot, p.latestBlockhash])
  );
}

/// The output root proof of an L2 block: `block` is the eth_getBlockByNumber result and
/// `messagePasserStorageRoot` the `storageHash` eth_getProof returned for the message passer
/// at that same block.
function buildOutputRootProof(block, messagePasserStorageRoot) {
  for (const [name, value] of [["stateRoot", block && block.stateRoot], ["hash", block && block.hash], ["messagePasserStorageRoot", messagePasserStorageRoot]]) {
    if (!ethers.isHexString(value, 32)) throw new Error(`output root proof: ${name} is not a 32-byte hex string`);
  }
  return {
    version: OUTPUT_ROOT_VERSION,
    stateRoot: block.stateRoot,
    messagePasserStorageRoot,
    latestBlockhash: block.hash,
  };
}

/// Encoding.decodeVersionedNonce: the top 16 bits are the message version.
function decodeVersionedNonce(nonce) {
  const n = BigInt(nonce);
  return { version: Number(n >> 240n), nonce: n & ((1n << 240n) - 1n) };
}

function encodeVersionedNonce(nonce, version) {
  return (BigInt(version) << 240n) | BigInt(nonce);
}

/// Hashing.hashCrossDomainMessageV1: keccak256 of the relayMessage calldata. This is the key of
/// successfulMessages / failedMessages on the L1CrossDomainMessenger.
function hashCrossDomainMessageV1(m) {
  return ethers.keccak256(encodeRelayMessage(m));
}

function encodeRelayMessage(m) {
  return messengerInterface.encodeFunctionData("relayMessage", [m.nonce, m.sender, m.target, m.value, m.minGasLimit, m.message]);
}

/// CrossDomainMessenger.baseGas of the October 2024 contracts: the gas limit the L2 messenger
/// puts on the withdrawal for a message of `messageLength` bytes with `minGasLimit`. It is what
/// the portal must be able to forward to the L1 messenger, and so (plus the portal's own
/// overhead) the least gas a finalize transaction needs, however little the target uses.
function messengerBaseGas(messageLength, minGasLimit) {
  const RELAY_CONSTANT_OVERHEAD = 200_000n;
  const MIN_GAS_CALLDATA_OVERHEAD = 16n;
  const RELAY_CALL_OVERHEAD = 40_000n;
  const RELAY_RESERVED_GAS = 40_000n;
  const RELAY_GAS_CHECK_BUFFER = 5_000n;
  return (
    RELAY_CONSTANT_OVERHEAD + BigInt(messageLength) * MIN_GAS_CALLDATA_OVERHEAD + (BigInt(minGasLimit) * 64n) / 63n +
    RELAY_CALL_OVERHEAD + RELAY_RESERVED_GAS + RELAY_GAS_CHECK_BUFFER
  );
}

// ─── Logs ────────────────────────────────────────────────────────────────────
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

/// All withdrawals initiated by a transaction: its MessagePassed logs, in order, each with
/// the hash recomputed (and checked against the hash the event carries) and its storage slot.
function parseMessagePassed(receipt) {
  const out = [];
  for (const log of receipt.logs) {
    if (!same(log.address, L2_TO_L1_MESSAGE_PASSER)) continue;
    let parsed;
    try {
      parsed = messagePasserInterface.parseLog({ topics: [...log.topics], data: log.data });
    } catch (_) {
      parsed = null;
    }
    if (!parsed || parsed.name !== "MessagePassed") continue;
    const a = parsed.args;
    const withdrawal = {
      nonce: a.nonce, sender: a.sender, target: a.target, value: a.value, gasLimit: a.gasLimit, data: a.data,
    };
    const withdrawalHash = hashWithdrawal(withdrawal);
    if (withdrawalHash !== a.withdrawalHash) {
      throw new Error(`MessagePassed: computed withdrawal hash ${withdrawalHash} differs from the event's ${a.withdrawalHash}`);
    }
    out.push({
      withdrawal,
      withdrawalHash,
      storageSlot: messagePasserStorageSlot(withdrawalHash),
      logIndex: Number(log.index ?? log.logIndex ?? 0),
    });
  }
  return out;
}

/// SentMessage logs of the L2CrossDomainMessenger in a receipt (with the value from the
/// SentMessageExtension1 log that follows each of them).
function parseSentMessages(receipt) {
  const out = [];
  for (const log of receipt.logs) {
    if (!same(log.address, L2_CROSS_DOMAIN_MESSENGER)) continue;
    let parsed;
    try {
      parsed = messengerInterface.parseLog({ topics: [...log.topics], data: log.data });
    } catch (_) {
      parsed = null;
    }
    if (!parsed) continue;
    if (parsed.name === "SentMessage") {
      const a = parsed.args;
      out.push({ nonce: a.messageNonce, sender: a.sender, target: a.target, value: 0n, minGasLimit: a.gasLimit, message: a.message });
    } else if (parsed.name === "SentMessageExtension1" && out.length) {
      out[out.length - 1].value = parsed.args.value;
    }
  }
  return out;
}

/// If the withdrawal is a cross-domain message (sender is the L2 messenger and the data is a
/// relayMessage call), the decoded message and its hash; otherwise null.
function decodeRelayMessage(withdrawal) {
  if (!same(withdrawal.sender, L2_CROSS_DOMAIN_MESSENGER)) return null;
  let d;
  try {
    d = messengerInterface.decodeFunctionData("relayMessage", withdrawal.data);
  } catch (_) {
    return null;
  }
  const message = { nonce: d[0], sender: d[1], target: d[2], value: d[3], minGasLimit: d[4], message: d[5] };
  return { ...message, messageHash: ethers.keccak256(withdrawal.data), version: decodeVersionedNonce(message.nonce).version };
}

/// Decode the payload the exporter sends to the mirror. Returns { kind, recordId, ... } or
/// null when the payload is not one of the three mirror calls.
function decodeMirrorMessage(data) {
  let parsed;
  try {
    parsed = mirrorInterface.parseTransaction({ data });
  } catch (_) {
    parsed = null;
  }
  if (!parsed) return null;
  const a = parsed.args;
  if (parsed.name === "receiveRecord") {
    const record = {};
    RECORD_FIELDS.forEach((f, i) => (record[f] = a.record[i]));
    return { kind: "record", recordId: record.recordId, record, version: Number(a.version), recordHash: a.recordHash, nonce: a.nonce };
  }
  if (parsed.name === "receiveStatus") {
    return { kind: "status", recordId: a.recordId, status: Number(a.status), nonce: a.nonce };
  }
  if (parsed.name === "receiveAttestors") {
    return { kind: "attestors", recordId: a.recordId, attestors: [...a.attestors], roles: [...a.roles] };
  }
  return null;
}

/// Decode a message that is not for the mirror: a StandardBridge withdrawal (the L2 bridge tells
/// the L1 bridge to release or mint) or the EDM burn report (L2EDM tells L1EDMBurnLedger its
/// counter). `message` is a decoded relayMessage ({ sender, target, message }). Returns
/// { kind: "bridge-erc20" | "bridge-eth" | "burn-report", … } or null.
///   bridge-erc20: l1Token / l2Token are named from L1's point of view (the call runs on L1, so
///                 its `_localToken` is the L1 token and `_remoteToken` the L2 one).
function decodeBridgeMessage(message) {
  if (!message || typeof message.message !== "string") return null;
  if (same(message.sender, L2_STANDARD_BRIDGE)) {
    let parsed = null;
    try {
      parsed = l1BridgeInterface.parseTransaction({ data: message.message });
    } catch (_) { /* not a bridge call */ }
    if (parsed && parsed.name === "finalizeBridgeERC20") {
      const a = parsed.args;
      return { kind: "bridge-erc20", l1Token: a._localToken, l2Token: a._remoteToken, from: a._from, to: a._to, amount: a._amount, extraData: a._extraData };
    }
    if (parsed && parsed.name === "finalizeBridgeETH") {
      const a = parsed.args;
      return { kind: "bridge-eth", from: a._from, to: a._to, amount: a._amount, extraData: a._extraData };
    }
    return null;
  }
  let parsed = null;
  try {
    parsed = burnLedgerInterface.parseTransaction({ data: message.message });
  } catch (_) { /* not a report */ }
  if (parsed && parsed.name === "receiveTotalBurned") {
    return { kind: "burn-report", l2Token: message.sender, ledger: message.target, totalBurned: parsed.args.totalBurned };
  }
  return null;
}

/// "1234.5" from base units, without float arithmetic and without trailing zeros.
function formatUnits(value, decimals) {
  const v = BigInt(value), base = 10n ** BigInt(decimals);
  const frac = (v % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${v / base}${frac ? "." + frac : ""}`;
}

const shortHex = (h) => (typeof h === "string" && h.length > 20 ? `${h.slice(0, 10)}…${h.slice(-6)}` : String(h));

/// Which --all-pending source a withdrawal belongs to and what to call it in the output.
///   payload  decodeMirrorMessage(...) or null       bridge  decodeBridgeMessage(...) or null
///   known    { edsd, l1Edsd, l2Edm } addresses when the relayer knows them (any may be null)
/// Returns { source, label }. Sources: "export" (PoVExporter → PoVMirror), "edsd-bridge" (EDSD
/// through the StandardBridge), "edm-burn" (L2EDM.reportBurned), "bridge" (another token or ETH
/// through the StandardBridge), "other".
function describeWithdrawal({ withdrawal, message, payload, bridge, known = {} }) {
  if (payload) return { source: "export", label: `${payload.kind} of ${shortHex(payload.recordId)}` };
  if (bridge && bridge.kind === "bridge-erc20") {
    const isEdsd = known.edsd && same(bridge.l2Token, known.edsd);
    const isEdm = known.l2Edm && same(bridge.l2Token, known.l2Edm);
    const amount = isEdsd ? `${formatUnits(bridge.amount, 6)} USDvf` : isEdm ? `${formatUnits(bridge.amount, 18)} EDM` : `${bridge.amount} units of L2 token ${shortHex(bridge.l2Token)}`;
    const wrongPair = isEdsd && known.l1Edsd && !same(bridge.l1Token, known.l1Edsd) ? ` (L1 token ${bridge.l1Token} is NOT L1EDSD)` : "";
    return { source: isEdsd ? "edsd-bridge" : "bridge", label: `bridge withdrawal of ${amount} to ${shortHex(bridge.to)}${wrongPair}` };
  }
  if (bridge && bridge.kind === "bridge-eth") {
    return { source: "bridge", label: `bridge withdrawal of ${formatUnits(bridge.amount, 18)} ETH to ${shortHex(bridge.to)}` };
  }
  if (bridge && bridge.kind === "burn-report") {
    return { source: "edm-burn", label: `EDM burn report: ${formatUnits(bridge.totalBurned, 18)} EDM burned on L2 in total` };
  }
  if (message) return { source: "other", label: `message to ${message.target}` };
  return { source: "other", label: `withdrawal to ${withdrawal.target}` };
}

// ─── Portal generations ──────────────────────────────────────────────────────
/// The bare name of a portal error as relay.js prints it: "OptimismPortal_Unproven()" and
/// "Unproven()" both give "Unproven". Anything else (a require string, raw revert data) is
/// returned unchanged.
function portalErrorName(reason) {
  const m = /^(?:OptimismPortal_)?([A-Za-z0-9]+)\(/.exec(String(reason));
  return m ? m[1] : String(reason);
}

/// What a revert of checkWithdrawal (or of the prove simulation) means for the relayer, on
/// either generation. Returns one of
///   "maturity"   the proof is younger than the proof maturity delay: wait
///   "game"       the game is not (yet) accepted: unresolved, inside the finality delay, or
///                invalidated — the caller must look at the game to tell which
///   "reprove"    this proof can never be finalized: prove again against another game
///   "next-block" (prove only) the proof would land in the game's own L1 block: wait one block
///   "paused"     the rollup's L1 contracts are paused: wait
///   "unproven"   the portal knows no proof of this submitter
///   "done"       already finalized
///   "unknown"    none of the above
/// `stage` is "prove" or "finalize": OptimismPortal_InvalidProofTimestamp means "wait one L1
/// block" while proving (the simulation runs in the game's block) and "prove again" while
/// finalizing (the stored proof has the game's own timestamp and will never be accepted).
function classifyPortalError(reason, stage = "finalize") {
  const text = String(reason);
  const name = portalErrorName(text);
  if (name === "ProofNotOldEnough" || /not matured/i.test(text)) return "maturity";
  if (name === "ProposalNotValidated" || name === "InvalidRootClaim" || /air-gap|has not been validated|not resolved/i.test(text)) return "game";
  if (name === "InvalidProofTimestamp" || /timestamp less than dispute game creation/i.test(text)) return stage === "prove" ? "next-block" : "reprove";
  if (["Blacklisted", "InvalidGameType", "InvalidDisputeGame", "ImproperDisputeGame"].includes(name) || /created before respected game type|blacklisted/i.test(text)) return "reprove";
  if (name === "CallPaused" || /\bpaused\b/i.test(text)) return "paused";
  if (name === "Unproven" || /has not been proven/i.test(text)) return "unproven";
  if (name === "AlreadyFinalized" || /already been finalized/i.test(text)) return "done";
  return "unknown";
}

/// The kind of a dispute game from what its contract answered (relay.js probes each game type
/// once): `probe` = { l2BlockNumber, l2SequenceNumber, rootClaimByChainId } where each is the
/// value the call returned, or null when the call reverted.
///   "output"  keyed by L2 block number, rootClaim() is the output root (FaultDisputeGame and
///             PermissionedDisputeGame; later releases also answer l2SequenceNumber() with the
///             same number, which is why l2BlockNumber() is asked first)
///   "super"   keyed by L2 timestamp, the output root is rootClaimByChainId(l2ChainId)
/// Throws when the answers fit neither.
function gameKindOf(probe) {
  if (probe.l2BlockNumber !== null && probe.l2BlockNumber !== undefined) return "output";
  if (probe.l2SequenceNumber !== null && probe.l2SequenceNumber !== undefined && probe.rootClaimByChainId) return "super";
  if (probe.l2SequenceNumber !== null && probe.l2SequenceNumber !== undefined) {
    throw new Error("the dispute game answers l2SequenceNumber() but has no output root for this L2 chain id (rootClaimByChainId reverts): it does not cover this chain");
  }
  throw new Error("the dispute game answers neither l2BlockNumber() nor l2SequenceNumber(): unknown game interface");
}

/// The L2 block a super-root game at L2 timestamp `timestamp` commits to for one chain: the
/// last block whose timestamp is not after it, on a chain with a constant block time that
/// started at `genesisTime` with block `genesisNumber`. Null when the timestamp is before genesis.
function l2BlockAtTimestamp(timestamp, genesisTime, blockTime, genesisNumber = 0n) {
  const [t, g, b] = [BigInt(timestamp), BigInt(genesisTime), BigInt(blockTime)];
  if (b <= 0n) throw new Error("block time must be positive");
  if (t < g) return null;
  return BigInt(genesisNumber) + (t - g) / b;
}

/// PoVGate.recordHash recomputed off-chain (RECORD_VERSION 1).
function computeRecordHash(record, version, chainId, gate) {
  return ethers.keccak256(
    coder.encode(
      ["bytes32", "uint8", "uint256", "address", "bytes32", "bytes32", "bytes32", "bytes32", "bytes32", "bytes32", "bytes32", "bytes32", "address", "uint64"],
      [
        RECORD_TYPEHASH, version, chainId, gate, record.recordId, record.appId, record.subject, record.schemaId, record.povHash,
        record.factHash, record.uniquenessKey, record.attestorsHash, record.consumer, record.verifiedAt,
      ]
    )
  );
}

/// keccak256(abi.encode(address[] attestors, bytes32[] roles)).
function computeAttestorsHash(attestors, roles) {
  return ethers.keccak256(coder.encode(["address[]", "bytes32[]"], [attestors, roles]));
}

// ─── Merkle-Patricia proof ───────────────────────────────────────────────────
function toNibbles(hex) {
  return ethers.getBytes(hex).reduce((acc, b) => (acc.push(b >> 4, b & 15), acc), []);
}

/// Hex-prefix decoding of the first item of a leaf or extension node.
function decodeNodePath(hex) {
  const nibbles = toNibbles(hex);
  const flag = nibbles[0];
  if (flag > 3) throw new Error(`trie: invalid hex-prefix flag ${flag}`);
  return { isLeaf: flag >= 2, path: nibbles.slice(flag % 2 === 1 ? 1 : 2) };
}

/// geth's eth_getProof stops at the last node that is hashed. When the leaf is shorter than
/// 32 bytes it is embedded in its parent branch and is not a separate proof element, but the
/// portal's MerkleTrie expects it as one. Same fix as the Optimism SDK (`maybeAddProofNode`),
/// a little stricter: if the last element is a branch that embeds a leaf in the child slot this
/// key goes through, and the leaf's path is the rest of the key, append the leaf.
function maybeAddProofNode(hashedKey, proof) {
  const out = [...proof];
  if (out.length === 0) return out;
  const last = ethers.decodeRlp(out[out.length - 1]);
  if (!Array.isArray(last) || last.length !== 17) return out;
  const key = toNibbles(hashedKey);
  for (let index = 0; index < 16; index++) {
    const item = last[index];
    if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== "string") continue;
    const { isLeaf, path } = decodeNodePath(item[0]);
    const branchDepth = key.length - path.length - 1;
    if (!isLeaf || branchDepth < 0 || key[branchDepth] !== index) continue;
    if (path.every((n, k) => n === key[branchDepth + 1 + k])) {
      out.push(ethers.encodeRlp(item));
      break;
    }
  }
  return out;
}

/// The `_withdrawalProof` argument of proveWithdrawalTransaction, from an eth_getProof result
/// for [storageSlot] on the L2ToL1MessagePasser.
function buildWithdrawalProof(storageSlot, getProofResult) {
  const entry = (getProofResult.storageProof || []).find((p) => BigInt(p.key) === BigInt(storageSlot));
  if (!entry) throw new Error(`eth_getProof returned no storage proof for slot ${storageSlot}`);
  if (BigInt(entry.value) !== 1n) {
    throw new Error(`the message passer slot ${storageSlot} holds ${entry.value}, not 1: the withdrawal is not in this block's state`);
  }
  return maybeAddProofNode(ethers.keccak256(storageSlot), entry.proof);
}

/// Walk a proof the way the portal's MerkleTrie does (SecureMerkleTrie: the path is
/// keccak256(key)). Returns the stored value (RLP string payload, e.g. "0x01") or throws.
/// A node of 32 bytes or more is referenced by its hash; a shorter one is embedded, and must
/// be given as its own proof element equal to the embedded bytes.
function verifyStorageProof(root, storageSlot, proof) {
  const path = toNibbles(ethers.keccak256(storageSlot));
  let expected = root; // node id: a 32-byte hash, or the raw RLP of an embedded node
  let at = 0;
  for (let i = 0; i < proof.length; i++) {
    const node = ethers.hexlify(proof[i]);
    if (ethers.dataLength(node) >= 32) {
      if (ethers.keccak256(node) !== expected) throw new Error(`trie: proof element ${i} does not hash to the expected node id`);
    } else if (node !== expected) {
      throw new Error(`trie: embedded proof element ${i} differs from the node its parent references`);
    }
    const decoded = ethers.decodeRlp(node);
    if (!Array.isArray(decoded)) throw new Error(`trie: proof element ${i} is not a list`);
    let child;
    if (decoded.length === 17) {
      if (at === path.length) return checkValue(decoded[16], i, proof.length);
      child = decoded[path[at]];
      at += 1;
    } else if (decoded.length === 2) {
      const { isLeaf, path: nodePath } = decodeNodePath(decoded[0]);
      const rest = path.slice(at, at + nodePath.length);
      if (rest.length !== nodePath.length || rest.some((n, k) => n !== nodePath[k])) {
        throw new Error(`trie: proof element ${i} is on a different path (the key is not in the trie)`);
      }
      at += nodePath.length;
      if (isLeaf) {
        if (at !== path.length) throw new Error(`trie: leaf at proof element ${i} ends before the key does`);
        return checkValue(decoded[1], i, proof.length);
      }
      child = decoded[1];
    } else {
      throw new Error(`trie: proof element ${i} has ${decoded.length} items`);
    }
    if (Array.isArray(child)) expected = ethers.encodeRlp(child);
    else if (child === "0x") throw new Error(`trie: the path ends at proof element ${i} (the key is not in the trie)`);
    else expected = child;
  }
  throw new Error("trie: the proof ends before reaching a value");
}

function checkValue(value, index, length) {
  if (index !== length - 1) throw new Error("trie: the proof has elements after the value");
  if (typeof value !== "string" || value === "0x") throw new Error("trie: empty value");
  return value;
}

// ─── Small formatting helpers ────────────────────────────────────────────────
/// A JSON-friendly copy (bigint → decimal string) of any value built here.
function toPlain(value) {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(toPlain);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toPlain(v)]));
  return value;
}

module.exports = {
  L2_TO_L1_MESSAGE_PASSER,
  L2_CROSS_DOMAIN_MESSENGER,
  L2_STANDARD_BRIDGE,
  ANCHOR_STATE_REGISTRY_ABI,
  L2_BRIDGE_ABI,
  L1_BRIDGE_ABI,
  L2_EDM_ABI,
  EDSD_CLOSED_LOOP_ABI,
  BURN_LEDGER_ABI,
  ERC20_ABI,
  l2BridgeInterface,
  l1BridgeInterface,
  l2EdmInterface,
  burnLedgerInterface,
  decodeBridgeMessage,
  describeWithdrawal,
  formatUnits,
  portalErrorName,
  classifyPortalError,
  gameKindOf,
  l2BlockAtTimestamp,
  ESTIMATION_ADDRESS,
  OUTPUT_ROOT_VERSION,
  GAME_STATUS,
  RECORD_STATUS,
  RECORD_FIELDS,
  RECORD_TYPEHASH,
  MESSAGE_PASSER_ABI,
  MESSENGER_ABI,
  PORTAL_ABI,
  FACTORY_ABI,
  GAME_ABI,
  MIRROR_ABI,
  EXPORTER_ABI,
  GATE_ABI,
  mirrorInterface,
  messengerInterface,
  exporterInterface,
  hashWithdrawal,
  messagePasserStorageSlot,
  hashOutputRootProof,
  buildOutputRootProof,
  decodeVersionedNonce,
  encodeVersionedNonce,
  hashCrossDomainMessageV1,
  encodeRelayMessage,
  messengerBaseGas,
  parseMessagePassed,
  parseSentMessages,
  decodeRelayMessage,
  decodeMirrorMessage,
  computeRecordHash,
  computeAttestorsHash,
  toNibbles,
  decodeNodePath,
  maybeAddProofNode,
  buildWithdrawalProof,
  verifyStorageProof,
  toPlain,
};
