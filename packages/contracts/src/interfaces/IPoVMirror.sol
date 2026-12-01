// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {PoVTypes} from "../libraries/PoVTypes.sol";

/// @title IPoVMirror — PoV records of EDMA L2, readable on Ethereum L1
/// @notice The mirror holds a copy of every PoV record that somebody exported from EDMA L2
///         through `PoVExporter`, together with its latest known status. Any L1 contract can
///         read it (spec §2.4, X-1 and X-2). It has no owner, no admin and cannot be upgraded:
///         its state is a pure function of the messages of the L2 exporter that were delivered
///         to it (see "Order of delivery" below).
///
/// Trust model. A consumer on L1 that relies on this mirror trusts:
///   - Ethereum;
///   - the rollup's proof system and its challenge window: an L2→L1 message is executed on L1
///     only after the withdrawal was proven against an L2 output and the finality delay passed
///     (and, as for every OP Stack contract on L1, the parties who can upgrade or pause the
///     rollup's L1 contracts);
///   - the rules of the PoV gate on EDMA L2 — who may attest, what a schema requires, who may
///     revoke — because the mirror copies the gate's verdict and does not re-verify signatures.
/// It does NOT need to trust:
///   - any EDMA key: nobody signs the export, anybody can trigger it, and the mirror accepts
///     only what the L2 gate actually holds;
///   - any third-party bridge, relayer set or oracle.
///
/// Delay. The mirror is always behind the L2. A record appears on L1 only after someone exported
/// it and the message was proven, finalized and relayed (days on a mainnet configuration). The
/// same is true for a revocation: a record revoked on L2 keeps reading VALID here until someone
/// exports the new status and that message is finalized. Consumers that cannot tolerate this
/// window must add their own delay or dispute period.
///
/// Limit: a pause of the rollup's L1 contracts stops revocations too. `L1CrossDomainMessenger.
/// relayMessage` reverts while the rollup is paused (`SuperchainConfig.paused()`), and so do
/// proving and finalizing withdrawals on the OptimismPortal. During a pause NO message reaches
/// this mirror — neither new records nor revocations — however urgent, and whoever sends it.
/// The mirror itself gives no sign of this: every record keeps the status it had when the pause
/// began, so a record revoked on L2 during the pause reads VALID here until the pause ends and
/// the message is relayed (a relay attempted during the pause reverts and changes nothing; the
/// message is not lost). A consumer that pays out on VALID should therefore also read
/// `paused()` on the address `MESSENGER()` returns and refuse to act while it is true — and bear
/// in mind that the pause is controlled by the rollup's guardian, not by EDMA or the consumer.
///
/// Order of delivery. Messages may be relayed on L1 in any order, more than once (a failed
/// message can be replayed by anyone) or never. Everything the views return depends only on
/// WHICH messages were delivered, never on their order or on repetitions; the one exception is
/// `receivedAt`, which is the L1 time of the first delivery.
///
/// What is mirrored. The ten immutable fields of `PoVTypes.Record`, its status, the version of
/// the record format and the gate's `recordHash`. One of the fields is `attestorsHash`, so every
/// mirrored record commits to who attested and in which role. The attestor list itself arrives
/// only if somebody also calls `PoVExporter.exportAttestors`; the mirror accepts it only when it
/// hashes to the record's `attestorsHash`. A consumer that got the list some other way can check
/// it the same way: keccak256(abi.encode(address[] attestors, bytes32[] roles)) == attestorsHashOf(id).
interface IPoVMirror {
    // ─── Events ─────────────────────────────────────────────────────────────────
    /// @notice The fields of a record were stored (happens once per record).
    event RecordMirrored(
        bytes32 indexed recordId,
        bytes32 indexed recordHash,
        bytes32 indexed appId,
        bytes32 subject,
        bytes32 schemaId,
        bytes32 uniquenessKey,
        PoVTypes.RecordStatus status,
        uint64 nonce
    );
    /// @notice The mirrored status of a record changed. `previousStatus` is NONE the first time.
    event StatusMirrored(
        bytes32 indexed recordId,
        PoVTypes.RecordStatus previousStatus,
        PoVTypes.RecordStatus newStatus,
        uint64 nonce
    );
    /// @notice The attestor list of a record was stored (happens once per record).
    event AttestorsMirrored(bytes32 indexed recordId, bytes32 indexed attestorsHash, uint256 count);
    /// @notice An authentic message carried a status older than (or the same as) the one already
    ///         held, so its status was not applied. Not an error: L2→L1 messages may be relayed
    ///         in any order.
    event StaleStatusIgnored(bytes32 indexed recordId, uint64 nonce, uint64 lastNonce);

    // ─── Errors ─────────────────────────────────────────────────────────────────
    error ZeroAddress();
    error ZeroChainId();
    /// @notice The caller is not the L1 messenger.
    error NotMessenger(address caller);
    /// @notice The message being relayed was not sent by the L2 exporter.
    error NotExporter(address xDomainSender);
    /// @notice A message must carry VALID or REVOKED, and a nonce of at least 1.
    error InvalidStatus();
    error InvalidNonce();
    /// @notice The fields do not hash to `sentHash` under this mirror's L2 chain id and gate.
    error RecordHashMismatch(bytes32 recordId, bytes32 computed, bytes32 sentHash);
    /// @notice A record with this id is already stored with different fields.
    error RecordFieldsMismatch(bytes32 recordId, bytes32 storedHash, bytes32 sentHash);
    /// @notice The message carries a record format this mirror does not know.
    error UnsupportedRecordVersion(uint8 version);
    /// @notice `receiveAttestors` for a record whose fields have not arrived yet (replay the
    ///         message after the record was mirrored).
    error RecordNotMirrored(bytes32 recordId);
    /// @notice The list is empty, longer than MAX_ATTESTATIONS, or its two arrays differ in length.
    error InvalidAttestorList(uint256 attestors, uint256 roles);
    /// @notice The list does not hash to the record's `attestorsHash`.
    error AttestorsHashMismatch(bytes32 recordId, bytes32 computed, bytes32 expected);
    /// @notice The uniqueness key is already held by another record (cannot happen while the
    ///         L2 One-Claim ledger holds; refused so that one-claim also holds on L1).
    error UniquenessKeyConflict(bytes32 uniquenessKey, bytes32 heldBy, bytes32 recordId);

    // ─── Message entry points (L1 messenger only, sent by the L2 exporter only) ──
    /// @notice Store a record and/or update its status.
    /// @dev Message format (the calldata the exporter sends through the messenger):
    ///        abi.encodeCall(IPoVMirror.receiveRecord, (record, version, recordHash, nonce))
    ///      `record` is `PoVTypes.Record` exactly as the L2 gate returns it (eleven static fields,
    ///      so it is ABI-encoded inline: recordId, appId, subject, schemaId, povHash, factHash,
    ///      uniquenessKey, attestorsHash, consumer, verifiedAt, status). `version` is the gate's
    ///      RECORD_VERSION. `recordHash` is `gate.recordHash(id)` as computed on L2. `nonce` is
    ///      the exporter's per-record message counter (from 1).
    ///
    ///      Rules:
    ///        - reverts unless called by the L1 messenger while it relays a message whose
    ///          sender on L2 is the exporter;
    ///        - reverts with UnsupportedRecordVersion unless `version` == RECORD_VERSION;
    ///        - recomputes keccak256(abi.encode(RECORD_TYPEHASH, version, L2_CHAIN_ID, L2_GATE,
    ///          recordId, appId, subject, schemaId, povHash, factHash, uniquenessKey,
    ///          attestorsHash, consumer, verifiedAt)) and reverts if it differs from `recordHash`;
    ///        - first receipt stores the fields; they never change afterwards. A later message
    ///          for the same recordId with other fields reverts;
    ///        - status: VALID is applied only if `nonce` is greater than the last nonce seen
    ///          for the record; REVOKED is applied whenever it arrives and is never undone
    ///          (a record cannot return to VALID on L2). A stale message still stores the
    ///          fields if they were not known yet (a status message may overtake the record).
    function receiveRecord(
        PoVTypes.Record calldata record,
        uint8 version,
        bytes32 recordHash,
        uint64 nonce
    ) external;

    /// @notice Update only the status of a record.
    /// @dev Message format: abi.encodeCall(IPoVMirror.receiveStatus, (recordId, status, nonce)).
    ///      Same authentication and the same status rules as `receiveRecord`. If the record's
    ///      fields have not arrived yet the status is remembered and applies as soon as they do.
    function receiveStatus(bytes32 recordId, PoVTypes.RecordStatus status, uint64 nonce) external;

    /// @notice Store the attestor list of a mirrored record.
    /// @dev Message format: abi.encodeCall(IPoVMirror.receiveAttestors, (recordId, attestors, roles)),
    ///      the arrays being what `IPoVGate.getRecordAttestors(recordId)` returns on L2.
    ///      Same authentication as the other two entry points. Reverts unless the record's fields
    ///      are already mirrored (RecordNotMirrored), the list has 1 to MAX_ATTESTATIONS entries
    ///      with as many roles as attestors (InvalidAttestorList), and
    ///      keccak256(abi.encode(attestors, roles)) equals the record's `attestorsHash`
    ///      (AttestorsHashMismatch). The list is stored once; a repeated message changes nothing.
    function receiveAttestors(bytes32 recordId, address[] calldata attestors, bytes32[] calldata roles) external;

    // ─── Views for L1 consumers ─────────────────────────────────────────────────
    /// @notice The mirrored record, with its latest known status. All zero (status NONE) while
    ///         the record's fields are not known on L1.
    function getRecord(bytes32 recordId) external view returns (PoVTypes.Record memory);
    /// @notice NONE while the record is not known; otherwise VALID or REVOKED.
    function statusOf(bytes32 recordId) external view returns (PoVTypes.RecordStatus);
    /// @notice True only if the record is known and its latest known status is VALID.
    function isValid(bytes32 recordId) external view returns (bool);
    /// @notice True once the record's fields were received.
    function isKnown(bytes32 recordId) external view returns (bool);
    /// @notice The gate's `recordHash` for the record: the identity of the record across
    ///         networks. Zero while not known.
    function recordHashOf(bytes32 recordId) external view returns (bytes32);
    /// @notice The record's commitment to its attestors:
    ///         keccak256(abi.encode(address[] attestors, bytes32[] roles)). Zero while not known.
    function attestorsHashOf(bytes32 recordId) external view returns (bytes32);
    /// @notice The attestors of a record and the role each signed as, in submission order.
    ///         Empty until the list was received (see `attestorsKnown`), even for a known record.
    function getRecordAttestors(bytes32 recordId) external view returns (address[] memory attestors, bytes32[] memory roles);
    /// @notice True once the attestor list of the record was received.
    function attestorsKnown(bytes32 recordId) external view returns (bool);
    /// @notice Version of the record format the record was mirrored in; zero while not known.
    function recordVersionOf(bytes32 recordId) external view returns (uint8);
    /// @notice The record the mirror holds for (appId, subject); zero if none is mirrored. The
    ///         counterpart of `IPoVGate.recordOf` on L2. It can name a REVOKED record: always
    ///         check the status of what this returns, and prefer a record id you already know.
    /// @dev On L2 a subject has at most one VALID record at a time and gets a new one only after
    ///      the previous one was revoked; the gate's `recordOf` names the one created last. The
    ///      mirror does not see creation order, only `verifiedAt` (an L2 block time, equal for
    ///      records of one block). The rule, a function of the set of messages delivered so far
    ///      and of nothing else:
    ///        1. take the mirrored records of the subject with the highest `verifiedAt` (a record
    ///           verified later proves that every earlier one was revoked on L2, even if its
    ///           revocation has not reached L1 — so an earlier record is never returned, VALID
    ///           on the mirror or not);
    ///        2. if exactly one of them is VALID on the mirror, return it;
    ///        3. otherwise (all REVOKED; or several VALID, which means a revocation has not
    ///           arrived yet) return the one with the numerically lowest record id.
    ///      Agreement with L2: once the gate's current record of the subject is mirrored and
    ///      every revocation of the subject's records has been delivered, this returns what
    ///      `IPoVGate.recordOf` returns on L2 — with one exception. If the subject's last record
    ///      is REVOKED and an earlier record of the same subject was verified in the same L2
    ///      block (verify, revoke, verify again and revoke again, all within one block), the
    ///      mirror cannot tell which of the two was created last: both are REVOKED and carry the
    ///      same `verifiedAt`. Rule 3 then returns the lower id, which may be the earlier one.
    ///      The answer is still the same for every order of delivery, and it is a REVOKED record
    ///      of the right subject either way. (Closing this gap needs a creation sequence number
    ///      in the L2 record, which `PoVTypes.Record` does not carry.)
    function recordOf(bytes32 appId, bytes32 subject) external view returns (bytes32);
    /// @notice The record that claimed a uniqueness key, valid or revoked; zero if none is
    ///         mirrored. Lets an L1 contract check one-claim (X-3). A zero answer means "not
    ///         exported yet", not "free": only the L2 ledger knows whether a key is free.
    function claimedBy(bytes32 uniquenessKey) external view returns (bytes32);
    /// @notice L1 timestamp at which the record's fields were first received; zero if not known.
    function receivedAt(bytes32 recordId) external view returns (uint64);
    /// @notice Highest exporter nonce received for the record (can be non-zero before the
    ///         record is known, when a status message arrived first).
    function lastNonce(bytes32 recordId) external view returns (uint64);

    // ─── Configuration (immutable) ──────────────────────────────────────────────
    /// @notice The L1CrossDomainMessenger of the rollup.
    function MESSENGER() external view returns (address);
    /// @notice The PoVExporter on L2: the only accepted source of messages.
    function EXPORTER() external view returns (address);
    /// @notice Chain id of the L2 whose gate is mirrored.
    function L2_CHAIN_ID() external view returns (uint256);
    /// @notice Address of the PoV gate on that L2.
    function L2_GATE() external view returns (address);
    /// @notice Same value as `IPoVGate.RECORD_TYPEHASH` on L2.
    function RECORD_TYPEHASH() external view returns (bytes32);
    /// @notice The only record format version this mirror accepts; same value as
    ///         `IPoVGate.RECORD_VERSION` on L2.
    function RECORD_VERSION() external view returns (uint8);
    /// @notice Largest attestor list accepted; same value as the gate's MAX_ATTESTATIONS.
    function MAX_ATTESTATIONS() external view returns (uint256);
}
