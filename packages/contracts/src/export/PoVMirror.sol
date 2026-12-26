// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {PoVTypes} from "../libraries/PoVTypes.sol";
import {IPoVMirror} from "../interfaces/IPoVMirror.sol";
import {ICrossDomainMessenger} from "./interfaces/ICrossDomainMessenger.sol";

/// @title PoVMirror — PoV records of EDMA L2, readable on Ethereum L1
/// @notice Spec §2.4 (X-1, X-2, X-3), decision D-20. See IPoVMirror for the integrator
///         documentation and the trust model.
/// @dev Deployed on L1. No owner, no admin, not upgradeable: state changes only through
///      `receiveRecord` / `receiveStatus` / `receiveAttestors`, and those accept only messages
///      the L2 exporter sent through the rollup's messenger.
///
///      Authentication is the standard OP Stack pattern: `msg.sender` must be the
///      L1CrossDomainMessenger AND `messenger.xDomainMessageSender()` must be the L2 exporter.
///      (`CrossDomainMessenger.relayMessage` sets `xDomainMsgSender` to the L2 sender for the
///      duration of the call to the target and resets it afterwards; `xDomainMessageSender()`
///      reverts outside a relay. On L1, `relayMessage` itself is reachable only from the
///      OptimismPortal with `l2Sender == L2CrossDomainMessenger`, or as a replay of a message
///      that already arrived that way — `L1CrossDomainMessenger._isOtherMessenger`.)
///
///      Deployment notes.
///        - `messenger_` must be the rollup's L1CrossDomainMessenger PROXY, `exporter_` the
///          PoVExporter on the L2 with chain id `l2ChainId_`, `l2Gate_` the gate that exporter
///          reads. All four are immutable: a wrong value means a new mirror.
///        - Same address on both chains. On the local devnet the mirror on L1 has the address the
///          PoVRegistry has on L2, because one deployer key creates both with nonce 0 (a CREATE
///          address depends only on deployer and nonce, not on the chain). This does NOT matter
///          for security, and a deployment on public networks need not avoid it:
///            · the mirror takes orders from no address as such. It accepts a call only from the
///              L1 messenger while that relays a message whose L2 sender is the exporter; what
///              code lives at the mirror's own address on L2 (or at the exporter's address on L1)
///              is never consulted;
///            · the mirror sends no message and signs nothing, so nothing of it can be replayed
///              elsewhere; a message addressed to the mirror is executed by the L1 messenger of
///              this rollup only, and the record hash it carries commits to L2_CHAIN_ID and
///              L2_GATE (the gate's EIP-712 domain likewise names its chain id and the gate);
///            · an L1→L2 message "from the mirror" would arrive on L2 from the mirror's ALIASED
///              address (address + 0x1111…1111), not from the registry's address — and the mirror
///              has no function that sends one;
///            · the two contracts share no function selector that changes state, so a transaction
///              meant for one and sent to the other chain reverts; neither accepts ETH.
///          What remains is confusion for people: one address means two different contracts
///          depending on the chain in explorers, address books and configuration files. Deploying
///          the L1 side from another key, or from the same key at another nonce, avoids that; it
///          is a convenience, not a requirement. The one rule that is a requirement: never reuse
///          a deployer key in a way that lets somebody else decide what gets created at a given
///          nonce on the other chain (keep the deployer an EOA whose key signs chain-specific,
///          EIP-155 transactions only).
contract PoVMirror is IPoVMirror {
    /// @inheritdoc IPoVMirror
    bytes32 public constant RECORD_TYPEHASH = keccak256(
        "PoVRecord(uint8 version,uint256 chainId,address gate,bytes32 recordId,bytes32 appId,bytes32 subject,bytes32 schemaId,bytes32 povHash,bytes32 factHash,bytes32 uniquenessKey,bytes32 attestorsHash,address consumer,uint64 verifiedAt)"
    );

    /// @inheritdoc IPoVMirror
    uint8 public constant RECORD_VERSION = 1;

    /// @inheritdoc IPoVMirror
    uint256 public constant MAX_ATTESTATIONS = 16;

    /// @inheritdoc IPoVMirror
    address public immutable MESSENGER;
    /// @inheritdoc IPoVMirror
    address public immutable EXPORTER;
    /// @inheritdoc IPoVMirror
    uint256 public immutable L2_CHAIN_ID;
    /// @inheritdoc IPoVMirror
    address public immutable L2_GATE;

    /// @dev Immutable part of a record; written once. `recordId` is the mapping key.
    struct Fields {
        bytes32 appId;
        bytes32 subject;
        bytes32 schemaId;
        bytes32 povHash;
        bytes32 factHash;
        bytes32 uniquenessKey;
        bytes32 attestorsHash;
        bytes32 recordHash;
        address consumer;
        uint64 verifiedAt;
        uint8 version;
    }

    /// @dev One attestation of a record: who signed, and as what.
    struct Attestor {
        address attestor;
        bytes32 role;
    }

    /// @dev Mutable part. Can exist before the fields (a status message may arrive first).
    struct Meta {
        uint64 receivedAt;             // L1 time the fields were stored; 0 = fields not known
        uint64 lastNonce;              // highest exporter nonce seen
        PoVTypes.RecordStatus status;  // latest authenticated status
    }

    mapping(bytes32 recordId => Fields) private _fields;
    mapping(bytes32 recordId => Meta) private _meta;
    /// @dev What `recordOf` needs to know about one (appId, subject): the "top group" — the
    ///      mirrored records of the subject that share its highest `verifiedAt` — reduced to
    ///      values that every message updates in constant gas and in a way that does not depend
    ///      on the order of the messages:
    ///        - `topAt`    the highest `verifiedAt` (only grows);
    ///        - `count`    records in the top group (only grows while `topAt` stands);
    ///        - `valid`    how many of them are VALID on the mirror (a member is counted when it
    ///                     joins as VALID and discounted when its revocation is applied — once,
    ///                     because REVOKED is final);
    ///        - `lowest`   the numerically lowest record id in the group (a minimum);
    ///        - `xorValid` XOR of the ids of the VALID members. Kept only while `count` > 1; when
    ///                     exactly one member is VALID it is that member's id. XOR is used because
    ///                     a member can be taken out again (on revocation) without knowing the
    ///                     others, which a stored "best" pointer would not allow without a loop
    ///                     over the subject's records.
    struct SubjectTop {
        uint64 topAt;
        uint32 count;
        uint32 valid;
        bytes32 lowest;
        bytes32 xorValid;
    }

    mapping(bytes32 appId => mapping(bytes32 subject => SubjectTop)) private _top;
    mapping(bytes32 uniquenessKey => bytes32 recordId) private _claimedBy;
    /// @dev Empty until `receiveAttestors`; a record always has at least one attestor.
    mapping(bytes32 recordId => Attestor[]) private _attestors;

    /// @param messenger_ L1CrossDomainMessenger (proxy) of the rollup.
    /// @param exporter_  PoVExporter on L2.
    /// @param l2ChainId_ Chain id of the L2.
    /// @param l2Gate_    PoV gate on the L2 (the gate the exporter reads from).
    constructor(address messenger_, address exporter_, uint256 l2ChainId_, address l2Gate_) {
        if (messenger_ == address(0) || exporter_ == address(0) || l2Gate_ == address(0)) revert ZeroAddress();
        if (l2ChainId_ == 0) revert ZeroChainId();
        MESSENGER = messenger_;
        EXPORTER = exporter_;
        L2_CHAIN_ID = l2ChainId_;
        L2_GATE = l2Gate_;
    }

    modifier onlyExporter() {
        if (msg.sender != MESSENGER) revert NotMessenger(msg.sender);
        address xSender = ICrossDomainMessenger(MESSENGER).xDomainMessageSender();
        if (xSender != EXPORTER) revert NotExporter(xSender);
        _;
    }

    // ─── Message entry points ───────────────────────────────────────────────────
    /// @inheritdoc IPoVMirror
    function receiveRecord(
        PoVTypes.Record calldata record,
        uint8 version,
        bytes32 recordHash,
        uint64 nonce
    ) external onlyExporter {
        _checkMessage(record.status, nonce);
        if (version != RECORD_VERSION) revert UnsupportedRecordVersion(version);

        bytes32 recordId = record.recordId;
        bytes32 computed = keccak256(
            abi.encode(
                RECORD_TYPEHASH,
                version,
                L2_CHAIN_ID,
                L2_GATE,
                recordId,
                record.appId,
                record.subject,
                record.schemaId,
                record.povHash,
                record.factHash,
                record.uniquenessKey,
                record.attestorsHash,
                record.consumer,
                record.verifiedAt
            )
        );
        if (computed != recordHash) revert RecordHashMismatch(recordId, computed, recordHash);

        Meta storage meta = _meta[recordId];
        if (meta.receivedAt != 0) {
            // The hash commits to every field, so equal hashes mean equal fields.
            bytes32 storedHash = _fields[recordId].recordHash;
            if (storedHash != recordHash) revert RecordFieldsMismatch(recordId, storedHash, recordHash);
            _applyStatus(recordId, meta, record.status, nonce);
            return;
        }

        // First receipt. The status is settled first (a status message may have arrived before
        // the fields), then the record joins its subject with the status it now has.
        _storeFields(recordId, record, version, recordHash);
        PoVTypes.RecordStatus current = _applyStatus(recordId, meta, record.status, nonce);
        meta.receivedAt = uint64(block.timestamp);
        _joinSubject(recordId, record.appId, record.subject, record.verifiedAt, current == PoVTypes.RecordStatus.VALID);
        emit RecordMirrored(
            recordId, recordHash, record.appId, record.subject, record.schemaId, record.uniquenessKey, current, nonce
        );
    }

    /// @inheritdoc IPoVMirror
    function receiveStatus(bytes32 recordId, PoVTypes.RecordStatus status, uint64 nonce) external onlyExporter {
        _checkMessage(status, nonce);
        _applyStatus(recordId, _meta[recordId], status, nonce);
    }

    /// @inheritdoc IPoVMirror
    function receiveAttestors(
        bytes32 recordId,
        address[] calldata attestors,
        bytes32[] calldata roles
    ) external onlyExporter {
        if (_meta[recordId].receivedAt == 0) revert RecordNotMirrored(recordId);
        uint256 n = attestors.length;
        if (n == 0 || n != roles.length || n > MAX_ATTESTATIONS) revert InvalidAttestorList(n, roles.length);

        bytes32 expected = _fields[recordId].attestorsHash;
        bytes32 computed = keccak256(abi.encode(attestors, roles));
        if (computed != expected) revert AttestorsHashMismatch(recordId, computed, expected);

        // The list is fixed by the record's hash, so a repeated message can only carry the same
        // list: nothing to do.
        Attestor[] storage stored = _attestors[recordId];
        if (stored.length != 0) return;
        for (uint256 i = 0; i < n; ++i) {
            stored.push(Attestor({attestor: attestors[i], role: roles[i]}));
        }
        emit AttestorsMirrored(recordId, expected, n);
    }

    // ─── Views ──────────────────────────────────────────────────────────────────
    /// @inheritdoc IPoVMirror
    function getRecord(bytes32 recordId) external view returns (PoVTypes.Record memory rec) {
        Meta storage meta = _meta[recordId];
        if (meta.receivedAt == 0) return rec;
        Fields storage f = _fields[recordId];
        rec = PoVTypes.Record({
            recordId: recordId,
            appId: f.appId,
            subject: f.subject,
            schemaId: f.schemaId,
            povHash: f.povHash,
            factHash: f.factHash,
            uniquenessKey: f.uniquenessKey,
            attestorsHash: f.attestorsHash,
            consumer: f.consumer,
            verifiedAt: f.verifiedAt,
            status: _effectiveStatus(meta.status, f)
        });
    }

    /// @inheritdoc IPoVMirror
    function getRecordAttestors(
        bytes32 recordId
    ) external view returns (address[] memory attestors, bytes32[] memory roles) {
        Attestor[] storage stored = _attestors[recordId];
        uint256 n = stored.length;
        attestors = new address[](n);
        roles = new bytes32[](n);
        for (uint256 i = 0; i < n; ++i) {
            Attestor storage a = stored[i];
            attestors[i] = a.attestor;
            roles[i] = a.role;
        }
    }

    /// @inheritdoc IPoVMirror
    function attestorsHashOf(bytes32 recordId) external view returns (bytes32) {
        return _fields[recordId].attestorsHash;
    }

    /// @inheritdoc IPoVMirror
    function attestorsKnown(bytes32 recordId) external view returns (bool) {
        return _attestors[recordId].length != 0;
    }

    /// @inheritdoc IPoVMirror
    function recordVersionOf(bytes32 recordId) external view returns (uint8) {
        return _fields[recordId].version;
    }

    /// @inheritdoc IPoVMirror
    function statusOf(bytes32 recordId) public view returns (PoVTypes.RecordStatus) {
        Meta storage meta = _meta[recordId];
        if (meta.receivedAt == 0) return PoVTypes.RecordStatus.NONE;
        return _effectiveStatus(meta.status, _fields[recordId]);
    }

    /// @inheritdoc IPoVMirror
    function storedStatusOf(bytes32 recordId) external view returns (PoVTypes.RecordStatus) {
        Meta storage meta = _meta[recordId];
        return meta.receivedAt == 0 ? PoVTypes.RecordStatus.NONE : meta.status;
    }

    /// @inheritdoc IPoVMirror
    function isSuperseded(bytes32 recordId) external view returns (bool) {
        if (_meta[recordId].receivedAt == 0) return false;
        Fields storage f = _fields[recordId];
        return f.verifiedAt < _top[f.appId][f.subject].topAt;
    }

    /// @inheritdoc IPoVMirror
    function isValid(bytes32 recordId) external view returns (bool) {
        return statusOf(recordId) == PoVTypes.RecordStatus.VALID;
    }

    /// @inheritdoc IPoVMirror
    function isKnown(bytes32 recordId) external view returns (bool) {
        return _meta[recordId].receivedAt != 0;
    }

    /// @inheritdoc IPoVMirror
    function recordHashOf(bytes32 recordId) external view returns (bytes32) {
        return _fields[recordId].recordHash;
    }

    /// @inheritdoc IPoVMirror
    function recordOf(bytes32 appId, bytes32 subject) external view returns (bytes32) {
        SubjectTop storage top = _top[appId][subject];
        // One record in the group: that one (`lowest`). Several: the single VALID one if exactly
        // one is VALID, else the lowest id. Zero while the subject has no mirrored record.
        if (top.count > 1 && top.valid == 1) return top.xorValid;
        return top.lowest;
    }

    /// @inheritdoc IPoVMirror
    function claimedBy(bytes32 uniquenessKey) external view returns (bytes32) {
        return _claimedBy[uniquenessKey];
    }

    /// @inheritdoc IPoVMirror
    function receivedAt(bytes32 recordId) external view returns (uint64) {
        return _meta[recordId].receivedAt;
    }

    /// @inheritdoc IPoVMirror
    function lastNonce(bytes32 recordId) external view returns (uint64) {
        return _meta[recordId].lastNonce;
    }

    // ─── Internals ──────────────────────────────────────────────────────────────
    /// @dev The status the views report for a mirrored record whose stored status is `stored`.
    ///      A record stored as VALID is reported REVOKED when
    ///        - its subject has a mirrored record verified LATER (superseded): on L2 a subject
    ///          gets a new record only after the previous one was revoked, so the later record
    ///          proves the revocation even if its message never arrived; or
    ///        - it is in its subject's top group (`verifiedAt == topAt`) together with at least
    ///          one OTHER record stored as VALID (`top.valid > 1`): on L2 at most one of them is
    ///          VALID, and the mirror cannot tell which (records of one L2 block carry the same
    ///          `verifiedAt`), so it fails closed for all of them until the missing revocation
    ///          arrives; then `top.valid` drops to 1 and the survivor reads VALID again.
    ///      Both conditions depend only on the set of delivered messages. Nothing is written:
    ///      the stored status changes only through a status message.
    function _effectiveStatus(
        PoVTypes.RecordStatus stored,
        Fields storage f
    ) private view returns (PoVTypes.RecordStatus) {
        if (stored == PoVTypes.RecordStatus.VALID) {
            SubjectTop storage top = _top[f.appId][f.subject];
            uint64 topAt = top.topAt;
            if (f.verifiedAt < topAt || (f.verifiedAt == topAt && top.valid > 1)) {
                return PoVTypes.RecordStatus.REVOKED;
            }
        }
        return stored;
    }

    function _checkMessage(PoVTypes.RecordStatus status, uint64 nonce) private pure {
        if (status == PoVTypes.RecordStatus.NONE) revert InvalidStatus();
        if (nonce == 0) revert InvalidNonce();
    }

    function _storeFields(
        bytes32 recordId,
        PoVTypes.Record calldata record,
        uint8 version,
        bytes32 recordHash
    ) private {
        // One-claim on L1: a key belongs to one record for ever (it stays claimed after a
        // revocation on L2, so it stays here too).
        bytes32 holder = _claimedBy[record.uniquenessKey];
        if (holder != bytes32(0)) revert UniquenessKeyConflict(record.uniquenessKey, holder, recordId);
        _claimedBy[record.uniquenessKey] = recordId;

        _fields[recordId] = Fields({
            appId: record.appId,
            subject: record.subject,
            schemaId: record.schemaId,
            povHash: record.povHash,
            factHash: record.factHash,
            uniquenessKey: record.uniquenessKey,
            attestorsHash: record.attestorsHash,
            recordHash: recordHash,
            consumer: record.consumer,
            verifiedAt: record.verifiedAt,
            version: version
        });
    }

    /// @dev A record whose fields were just stored joins its subject. See `SubjectTop` and
    ///      `IPoVMirror.recordOf` for the rule this implements.
    function _joinSubject(bytes32 recordId, bytes32 appId, bytes32 subject, uint64 verifiedAt, bool valid) private {
        SubjectTop storage top = _top[appId][subject];
        uint32 count = top.count;

        if (count == 0 || verifiedAt > top.topAt) {
            // First record of the subject, or one verified later than everything known: it is
            // the whole top group. (`xorValid` may hold a stale value; it is not read while
            // `count` is 1 and is rebuilt below when a second member joins.)
            top.topAt = verifiedAt;
            top.count = 1;
            top.valid = valid ? 1 : 0;
            top.lowest = recordId;
            return;
        }
        // Verified earlier than a record already known: on L2 it was revoked before that one
        // could be verified, so it cannot be the subject's record.
        if (verifiedAt < top.topAt) return;

        // Same `verifiedAt` as the top group: it joins.
        bytes32 xorValid = count == 1 ? (top.valid == 1 ? top.lowest : bytes32(0)) : top.xorValid;
        if (valid) {
            xorValid ^= recordId;
            top.valid += 1;
        }
        top.xorValid = xorValid;
        top.count = count + 1;
        if (uint256(recordId) < uint256(top.lowest)) top.lowest = recordId;
    }

    /// @dev A mirrored record (fields known) went from VALID to REVOKED.
    function _leaveValid(bytes32 recordId) private {
        Fields storage f = _fields[recordId];
        SubjectTop storage top = _top[f.appId][f.subject];
        // Only members of the top group are counted; a record below it never joins later,
        // because `topAt` only grows.
        if (f.verifiedAt != top.topAt) return;
        top.valid -= 1;
        if (top.count > 1) top.xorValid ^= recordId;
    }

    /// @dev Status rule: VALID counts only if the message's nonce is newer than every nonce seen
    ///      for the record; REVOKED is final on L2, so it is applied whenever it arrives and is
    ///      never undone, whatever the nonces say.
    function _applyStatus(
        bytes32 recordId,
        Meta storage meta,
        PoVTypes.RecordStatus incoming,
        uint64 nonce
    ) private returns (PoVTypes.RecordStatus current) {
        current = meta.status;
        uint64 last = meta.lastNonce;
        bool fresh = nonce > last;
        if (fresh) meta.lastNonce = nonce;

        if (
            current != PoVTypes.RecordStatus.REVOKED && incoming != current
                && (fresh || incoming == PoVTypes.RecordStatus.REVOKED)
        ) {
            meta.status = incoming;
            emit StatusMirrored(recordId, current, incoming, nonce);
            // VALID → REVOKED of a record whose fields are known: its subject must hear of it.
            // (NONE → anything happens before the record joined its subject, or in the call in
            // which it joins, and `_joinSubject` reads the status after this function ran.)
            if (current == PoVTypes.RecordStatus.VALID && meta.receivedAt != 0) _leaveValid(recordId);
            current = incoming;
        } else if (!fresh) {
            emit StaleStatusIgnored(recordId, nonce, last);
        }
    }
}
