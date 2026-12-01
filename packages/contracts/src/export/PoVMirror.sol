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
    mapping(bytes32 appId => mapping(bytes32 subject => bytes32 recordId)) private _recordOf;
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
        bool first = meta.receivedAt == 0;
        if (first) {
            _storeFields(recordId, record, version, recordHash);
            meta.receivedAt = uint64(block.timestamp);
        } else {
            // The hash commits to every field, so equal hashes mean equal fields.
            bytes32 storedHash = _fields[recordId].recordHash;
            if (storedHash != recordHash) revert RecordFieldsMismatch(recordId, storedHash, recordHash);
        }

        PoVTypes.RecordStatus current = _applyStatus(recordId, meta, record.status, nonce);
        if (first) {
            emit RecordMirrored(
                recordId, recordHash, record.appId, record.subject, record.schemaId, record.uniquenessKey, current, nonce
            );
        }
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
            status: meta.status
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
        return meta.receivedAt == 0 ? PoVTypes.RecordStatus.NONE : meta.status;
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
        return _recordOf[appId][subject];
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

        // A subject can get a new record on L2 after the earlier one was revoked, and messages
        // arrive in any order: keep the record verified last, not the one received last.
        bytes32 current = _recordOf[record.appId][record.subject];
        if (current == bytes32(0)) {
            _recordOf[record.appId][record.subject] = recordId;
        } else {
            uint64 currentAt = _fields[current].verifiedAt;
            if (
                record.verifiedAt > currentAt
                    || (record.verifiedAt == currentAt && _meta[current].status == PoVTypes.RecordStatus.REVOKED)
            ) {
                _recordOf[record.appId][record.subject] = recordId;
            }
        }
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
            current = incoming;
        } else if (!fresh) {
            emit StaleStatusIgnored(recordId, nonce, last);
        }
    }
}
