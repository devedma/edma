// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

import {PoVTypes} from "../libraries/PoVTypes.sol";
import {IPoVGate} from "../interfaces/IPoVGate.sol";
import {IPoVRegistry} from "../interfaces/IPoVRegistry.sol";
import {IOneClaimLedger} from "../interfaces/IOneClaimLedger.sol";

/// @title PoVGate — verifies claims and keeps the permanent record of verdicts
/// @notice Generic Proof-of-Verification gate (spec §2). A registered consumer contract of an
///         application submits a claim with attestor signatures; the gate returns the verdict in
///         the same call and, on PASS, writes a permanent record bound to that application,
///         subject and consumer.
/// @dev Every error and event is declared in IPoVGate.
///      Properties (see IPoVGate): V-1 every claim field, the role, the consumer (the caller of
///      `verify`) and the validity window are inside the EIP-712 signature, whose domain binds
///      chain id and this gate; V-2 the One-Claim ledger holds one record per uniqueness key;
///      V-3 only a consumer of `claim.appId` can create a record in that space; V-4 every verdict
///      is emitted and a PASS is stored; V-5 nothing supplied by the submitter outside the signed
///      content affects the verdict. Not upgradeable; the registry and the ledger are immutable.
///
///      Emergency stop (requirement P-23 of the spec, built beyond decision D-17, which it extends:
///      D-17 names a pause on settlement and USDvf only): the registry's guardian or network admin
///      can pause the gate; only the network admin can unpause. While paused `verify` reverts, so
///      no new record can be created anywhere; `revoke` and every view keep working.
///
///      Gas: `verify` asks the registry once for the claim (`claimContext`), once per attestation
///      (`attestorContext`) and once to count the passes (`recordPasses`). Under a global schema
///      `attestorContext` reads one more storage slot per attestation (the network's approval of
///      the key for the fact type); the active-period check reads nothing new. The note that a
///      failing attestation was counted is written on the failure path only. A record is stored
///      without its id (the mapping key); its attestors are stored once, as (attestor, role)
///      pairs, with their number packed next to the record's status; and `attestorsHash` is not
///      stored at all: the views compute it from the stored pairs, which never change.
contract PoVGate is IPoVGate, EIP712, Pausable {
    // ─── Constants ──────────────────────────────────────────────────────────────
    /// @inheritdoc IPoVGate
    /// @dev Duplicate checks are quadratic. The registry refuses schemas that need more.
    uint256 public constant MAX_ATTESTATIONS = PoVTypes.MAX_ATTESTATIONS;

    /// @inheritdoc IPoVGate
    uint8 public constant RECORD_VERSION = 1;

    /// @inheritdoc IPoVGate
    bytes32 public constant ATTESTATION_TYPEHASH = keccak256(
        "Attestation(bytes32 appId,bytes32 subject,bytes32 schemaId,bytes32 povHash,bytes32 factHash,bytes32 role,address consumer,uint64 issuedAt,uint64 expiresAt)"
    );

    /// @inheritdoc IPoVGate
    bytes32 public constant RECORD_TYPEHASH = keccak256(
        "PoVRecord(uint8 version,uint256 chainId,address gate,bytes32 recordId,bytes32 appId,bytes32 subject,bytes32 schemaId,bytes32 povHash,bytes32 factHash,bytes32 uniquenessKey,bytes32 attestorsHash,address consumer,uint64 verifiedAt)"
    );

    string private constant E_SCHEMA_NOT_FOUND = "E_SCHEMA_NOT_FOUND";
    string private constant E_FACT_TYPE_NOT_ALLOWED = "E_FACT_TYPE_NOT_ALLOWED";
    string private constant E_INSUFFICIENT_ATTESTATIONS = "E_INSUFFICIENT_ATTESTATIONS";
    string private constant E_SIG_INVALID = "E_SIG_INVALID";
    string private constant E_ATTESTOR_UNKNOWN = "E_ATTESTOR_UNKNOWN";
    string private constant E_ATTESTOR_NOT_NETWORK_APPROVED = "E_ATTESTOR_NOT_NETWORK_APPROVED";
    string private constant E_ATTESTOR_NOT_ACTIVE = "E_ATTESTOR_NOT_ACTIVE";
    string private constant E_ROLE_NOT_ASSIGNED = "E_ROLE_NOT_ASSIGNED";
    string private constant E_NOT_YET_VALID = "E_NOT_YET_VALID";
    string private constant E_EXPIRED_ATTESTATION = "E_EXPIRED_ATTESTATION";
    string private constant E_STALE_ATTESTATION = "E_STALE_ATTESTATION";
    string private constant E_SIGNED_WHILE_INACTIVE = "E_SIGNED_WHILE_INACTIVE";
    string private constant E_DUPLICATE_ATTESTOR = "E_DUPLICATE_ATTESTOR";
    string private constant E_SAME_ORG_DUPLICATE = "E_SAME_ORG_DUPLICATE";
    string private constant E_QUORUM_MISSING = "E_QUORUM_MISSING";
    string private constant E_SUBJECT_ALREADY_VERIFIED = "E_SUBJECT_ALREADY_VERIFIED";
    string private constant E_FACT_ALREADY_CLAIMED = "E_FACT_ALREADY_CLAIMED";

    // ─── Immutables and storage ─────────────────────────────────────────────────
    /// @inheritdoc IPoVGate
    IPoVRegistry public immutable registry;
    /// @inheritdoc IPoVGate
    IOneClaimLedger public immutable ledger;

    /// @inheritdoc IPoVGate
    uint256 public recordCount;

    /// @dev A record as stored: PoVTypes.Record without `recordId` (it is the mapping key) and
    ///      without `attestorsHash` (it is the hash of the record's stored attestations, which are
    ///      written once and never change), plus the number of attestations, packed with
    ///      consumer, time and status in one slot.
    struct StoredRecord {
        bytes32 appId;
        bytes32 subject;
        bytes32 schemaId;
        bytes32 povHash;
        bytes32 factHash;
        bytes32 uniquenessKey;
        address consumer;
        uint64 verifiedAt;
        PoVTypes.RecordStatus status; // NONE ⇔ no record with this id
        uint8 attestationCount;       // <= MAX_ATTESTATIONS
    }

    struct StoredAttestation {
        address attestor;
        bytes32 role;
    }

    mapping(bytes32 recordId => StoredRecord) private _records;
    /// @dev Attestations of a record, in submission order, at indexes 0 … attestationCount-1.
    mapping(bytes32 recordId => mapping(uint256 index => StoredAttestation)) private _recordAttestations;
    mapping(bytes32 appId => mapping(bytes32 subject => bytes32 recordId)) private _recordOf;
    /// @dev Attestation digests whose failure has been counted against their signer. A digest is
    ///      one signed statement (claim, role, consumer, window), so each failing attestation
    ///      raises its signer's fail counter once, however often it is submitted. Written on the
    ///      failure path only.
    mapping(bytes32 attestationDigest => bool) private _failCounted;

    /// @param registry_ The PoV registry; must be non-zero.
    /// @param ledger_ The One-Claim ledger; must be non-zero.
    constructor(IPoVRegistry registry_, IOneClaimLedger ledger_) EIP712("EDMA PoV", "1") {
        if (address(registry_) == address(0) || address(ledger_) == address(0)) revert ZeroAddress();
        registry = registry_;
        ledger = ledger_;
    }

    // ─── Verification ───────────────────────────────────────────────────────────

    /// @inheritdoc IPoVGate
    function verify(
        PoVTypes.Claim calldata claim,
        PoVTypes.Attestation[] calldata attestations
    ) external returns (PoVTypes.Result memory) {
        // Caller errors: revert, not a verdict.
        if (paused()) revert GatePaused();
        // One call: is the caller a consumer of an active application, the schema, and whether
        // the application may (still) use the schema's shared fact type.
        (bool consumerOk, bool factTypeOk, PoVTypes.Schema memory schema) =
            registry.claimContext(claim.appId, claim.schemaId, msg.sender);
        if (!consumerOk) revert NotConsumer(claim.appId, msg.sender);
        uint256 n = attestations.length;
        if (n > MAX_ATTESTATIONS) revert TooManyAttestations(n, MAX_ATTESTATIONS);

        // 1. schema exists and is active
        if (schema.requiredRoles.length == 0 || !schema.active) {
            return _fail(claim, PoVTypes.Outcome.FAIL_INCOMPLETE, E_SCHEMA_NOT_FOUND, bytes32(0));
        }
        bytes32 key = _uniquenessKey(claim.appId, schema, claim.factHash);

        // 1b. a schema on a shared fact type counts only while the network allows the application
        //     for that fact type: the allow-list is enforced here, not only when the schema is set.
        if (!factTypeOk) {
            return _fail(claim, PoVTypes.Outcome.FAIL_INCOMPLETE, E_FACT_TYPE_NOT_ALLOWED, key);
        }

        // 2. enough attestations
        if (n < schema.minAttestations) {
            return _fail(claim, PoVTypes.Outcome.FAIL_INCOMPLETE, E_INSUFFICIENT_ATTESTATIONS, key);
        }

        // 3. each attestation, in array order. Under a global schema every attestor must also be
        //    approved by the network for the schema's fact type.
        bytes32 sharedFactType = schema.globalFact ? schema.factType : bytes32(0);
        bytes32[] memory orgs = new bytes32[](n);
        for (uint256 i = 0; i < n; ++i) {
            (PoVTypes.Outcome outcome, string memory reason, bytes32 orgId) =
                _checkAttestation(claim, attestations[i], schema.maxAgeSeconds, sharedFactType);
            if (outcome != PoVTypes.Outcome.PASS) return _fail(claim, outcome, reason, key);

            // h, i: no attestor and no organisation twice in one claim
            for (uint256 j = 0; j < i; ++j) {
                if (attestations[j].attestor == attestations[i].attestor) {
                    return _fail(claim, PoVTypes.Outcome.FAIL_CONFLICT, E_DUPLICATE_ATTESTOR, key);
                }
            }
            for (uint256 j = 0; j < i; ++j) {
                if (orgs[j] == orgId) {
                    return _fail(claim, PoVTypes.Outcome.FAIL_CONFLICT, E_SAME_ORG_DUPLICATE, key);
                }
            }
            orgs[i] = orgId;
        }

        // 4. every required role covered by a distinct attestation. Each attestation carries one
        //    role and required roles are distinct, so attestations covering different required
        //    roles are necessarily distinct.
        for (uint256 r = 0; r < schema.requiredRoles.length; ++r) {
            bool covered = false;
            for (uint256 i = 0; i < n; ++i) {
                if (attestations[i].role == schema.requiredRoles[r]) {
                    covered = true;
                    break;
                }
            }
            if (!covered) return _fail(claim, PoVTypes.Outcome.FAIL_INCOMPLETE, E_QUORUM_MISSING, key);
        }

        // 5. the subject has no VALID record (a revoked one may be replaced)
        bytes32 previous = _recordOf[claim.appId][claim.subject];
        if (previous != bytes32(0) && _records[previous].status == PoVTypes.RecordStatus.VALID) {
            return _fail(claim, PoVTypes.Outcome.FAIL_DUPLICATE, E_SUBJECT_ALREADY_VERIFIED, key);
        }

        // 6. the fact has never been claimed
        if (ledger.isClaimed(key)) {
            return _fail(claim, PoVTypes.Outcome.FAIL_DUPLICATE, E_FACT_ALREADY_CLAIMED, key);
        }

        return _pass(claim, attestations, key);
    }

    /// @inheritdoc IPoVGate
    /// @dev Deliberately NOT stopped by a pause: withdrawing a wrong record must stay possible.
    function revoke(bytes32 recordId, string calldata reason) external {
        StoredRecord storage rec = _records[recordId];
        if (rec.status == PoVTypes.RecordStatus.NONE) revert RecordNotFound(recordId);
        if (msg.sender != registry.applicationOwner(rec.appId) && msg.sender != registry.networkAdmin()) {
            revert NotAuthorizedToRevoke(msg.sender);
        }
        if (rec.status != PoVTypes.RecordStatus.VALID) revert RecordNotValid(recordId);

        rec.status = PoVTypes.RecordStatus.REVOKED;
        // The uniqueness key stays claimed in the ledger: a revoked fact cannot be claimed again.
        bytes32 appId = rec.appId;
        uint256 n = rec.attestationCount;
        mapping(uint256 => StoredAttestation) storage atts = _recordAttestations[recordId];
        for (uint256 i = 0; i < n; ++i) {
            registry.recordReversal(appId, atts[i].attestor);
        }
        emit RecordRevoked(recordId, appId, rec.subject, reason, msg.sender);
    }

    // ─── Emergency stop ─────────────────────────────────────────────────────────

    /// @inheritdoc IPoVGate
    function pause() external {
        if (msg.sender != registry.guardian() && msg.sender != registry.networkAdmin()) {
            revert NotAuthorizedToPause(msg.sender);
        }
        _pause();
    }

    /// @inheritdoc IPoVGate
    function unpause() external {
        if (msg.sender != registry.networkAdmin()) revert NotNetworkAdmin(msg.sender);
        _unpause();
    }

    /// @inheritdoc IPoVGate
    function paused() public view override(IPoVGate, Pausable) returns (bool) {
        return super.paused();
    }

    // ─── Views ──────────────────────────────────────────────────────────────────

    /// @inheritdoc IPoVGate
    /// @dev Returns an empty record (status NONE) for an unknown id.
    function getRecord(bytes32 recordId) external view returns (PoVTypes.Record memory rec) {
        StoredRecord storage r = _records[recordId];
        if (r.status == PoVTypes.RecordStatus.NONE) return rec;
        rec = PoVTypes.Record({
            recordId: recordId,
            appId: r.appId,
            subject: r.subject,
            schemaId: r.schemaId,
            povHash: r.povHash,
            factHash: r.factHash,
            uniquenessKey: r.uniquenessKey,
            attestorsHash: _attestorsHash(recordId, r.attestationCount),
            consumer: r.consumer,
            verifiedAt: r.verifiedAt,
            status: r.status
        });
    }

    /// @inheritdoc IPoVGate
    /// @dev Empty arrays for an unknown id.
    function getRecordAttestors(
        bytes32 recordId
    ) external view returns (address[] memory attestors, bytes32[] memory roles) {
        return _attestationsOf(recordId, _records[recordId].attestationCount);
    }

    /// @inheritdoc IPoVGate
    function attestorsHashOf(
        address[] calldata attestors,
        bytes32[] calldata roles
    ) external pure returns (bytes32) {
        return keccak256(abi.encode(attestors, roles));
    }

    /// @inheritdoc IPoVGate
    function isValid(bytes32 recordId) external view returns (bool) {
        return _records[recordId].status == PoVTypes.RecordStatus.VALID;
    }

    /// @inheritdoc IPoVGate
    function recordOf(bytes32 appId, bytes32 subject) external view returns (bytes32) {
        return _recordOf[appId][subject];
    }

    /// @inheritdoc IPoVGate
    function uniquenessKeyFor(bytes32 appId, bytes32 schemaId, bytes32 factHash) external view returns (bytes32) {
        PoVTypes.Schema memory schema = registry.getSchema(appId, schemaId);
        if (schema.requiredRoles.length == 0) revert SchemaNotFound(appId, schemaId);
        return _uniquenessKey(appId, schema, factHash);
    }

    /// @inheritdoc IPoVGate
    function attestationDigest(
        PoVTypes.Claim calldata claim,
        bytes32 role,
        address consumer,
        uint64 issuedAt,
        uint64 expiresAt
    ) external view returns (bytes32) {
        return _attestationDigest(claim, role, consumer, issuedAt, expiresAt);
    }

    /// @inheritdoc IPoVGate
    function recordHash(bytes32 recordId) external view returns (bytes32) {
        StoredRecord storage rec = _records[recordId];
        if (rec.status == PoVTypes.RecordStatus.NONE) revert RecordNotFound(recordId);
        return keccak256(
            abi.encode(
                RECORD_TYPEHASH,
                RECORD_VERSION,
                block.chainid,
                address(this),
                recordId,
                rec.appId,
                rec.subject,
                rec.schemaId,
                rec.povHash,
                rec.factHash,
                rec.uniquenessKey,
                _attestorsHash(recordId, rec.attestationCount),
                rec.consumer,
                rec.verifiedAt
            )
        );
    }

    /// @inheritdoc IPoVGate
    /// @dev Recomputed if `block.chainid` differs from the chain the gate was deployed on.
    function DOMAIN_SEPARATOR() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    // ─── Internal ───────────────────────────────────────────────────────────────

    /// @dev Checks 3a–3g2 for one attestation. Returns PASS and the attestor's organisation, or
    ///      the failing outcome and reason. Counts a failure against the attestor for c–g2 only
    ///      (there the signature was valid and the key is admitted, so the failure is its own),
    ///      and only the first time this very attestation fails.
    function _checkAttestation(
        PoVTypes.Claim calldata claim,
        PoVTypes.Attestation calldata att,
        uint32 maxAgeSeconds,
        bytes32 sharedFactType
    ) private returns (PoVTypes.Outcome, string memory, bytes32 orgId) {
        // a. signature over every claim field, the role, the consumer (the caller) and the
        //    validity window: an attestation made for another consumer does not recover.
        bytes32 digest = _attestationDigest(claim, att.role, msg.sender, att.issuedAt, att.expiresAt);
        (address recovered, ECDSA.RecoverError err, ) = ECDSA.tryRecover(digest, att.signature);
        if (err != ECDSA.RecoverError.NoError || recovered == address(0) || recovered != att.attestor) {
            return (PoVTypes.Outcome.FAIL_SIG, E_SIG_INVALID, bytes32(0));
        }

        // b. admitted for this application (one registry call answers b, b2, c, d and g2)
        (
            bytes32 attestorOrg,
            PoVTypes.AttestorStatus status,
            bool networkSuspended,
            bool holdsRole,
            bool networkApproved,
            uint64 activeSince
        ) = registry.attestorContext(claim.appId, att.attestor, att.role, sharedFactType);
        if (status == PoVTypes.AttestorStatus.NONE) {
            return (PoVTypes.Outcome.FAIL_SIG, E_ATTESTOR_UNKNOWN, bytes32(0));
        }
        // b2. shared fact: the key must be one the network approved for the fact type. Like b this
        //     is about who the application admitted, not about the attestor: no failure counted.
        if (!networkApproved) {
            return (PoVTypes.Outcome.FAIL_SIG, E_ATTESTOR_NOT_NETWORK_APPROVED, bytes32(0));
        }

        PoVTypes.Outcome outcome = PoVTypes.Outcome.PASS;
        string memory reason;
        if (status != PoVTypes.AttestorStatus.ACTIVE || networkSuspended) {
            // c. active here and not suspended network-wide
            (outcome, reason) = (PoVTypes.Outcome.FAIL_REVOKED, E_ATTESTOR_NOT_ACTIVE);
        } else if (!holdsRole) {
            // d. holds the role it signed as, in this application
            (outcome, reason) = (PoVTypes.Outcome.FAIL_SIG, E_ROLE_NOT_ASSIGNED);
        } else if (att.issuedAt > block.timestamp) {
            // e.
            (outcome, reason) = (PoVTypes.Outcome.FAIL_STALE, E_NOT_YET_VALID);
        } else if (block.timestamp > att.expiresAt) {
            // f.
            (outcome, reason) = (PoVTypes.Outcome.FAIL_STALE, E_EXPIRED_ATTESTATION);
        } else if (block.timestamp > uint256(att.issuedAt) + maxAgeSeconds) {
            // g.
            (outcome, reason) = (PoVTypes.Outcome.FAIL_STALE, E_STALE_ATTESTATION);
        } else if (att.issuedAt < activeSince) {
            // g2. dated before admission, before the last network suspension was lifted or
            //     (shared fact) before the network's last approval of the key
            (outcome, reason) = (PoVTypes.Outcome.FAIL_STALE, E_SIGNED_WHILE_INACTIVE);
        }

        if (outcome != PoVTypes.Outcome.PASS) {
            if (!_failCounted[digest]) {
                _failCounted[digest] = true;
                registry.recordFail(claim.appId, att.attestor);
            }
            return (outcome, reason, bytes32(0));
        }
        return (PoVTypes.Outcome.PASS, "", attestorOrg);
    }

    function _pass(
        PoVTypes.Claim calldata claim,
        PoVTypes.Attestation[] calldata attestations,
        bytes32 key
    ) private returns (PoVTypes.Result memory) {
        uint256 nonce = ++recordCount;
        bytes32 recordId = keccak256(abi.encode(block.chainid, address(this), claim.appId, claim.subject, nonce));

        // Who signed, and as what, in submission order: stored once and never changed. The record
        // commits to this list (attestorsHash, and through it recordHash).
        uint256 n = attestations.length; // <= MAX_ATTESTATIONS, checked by verify
        address[] memory attestors = new address[](n);
        mapping(uint256 => StoredAttestation) storage stored = _recordAttestations[recordId];
        for (uint256 i = 0; i < n; ++i) {
            attestors[i] = attestations[i].attestor;
            stored[i] = StoredAttestation({attestor: attestors[i], role: attestations[i].role});
        }

        _records[recordId] = StoredRecord({
            appId: claim.appId,
            subject: claim.subject,
            schemaId: claim.schemaId,
            povHash: claim.povHash,
            factHash: claim.factHash,
            uniquenessKey: key,
            consumer: msg.sender,
            verifiedAt: uint64(block.timestamp),
            status: PoVTypes.RecordStatus.VALID,
            attestationCount: uint8(n)
        });
        _recordOf[claim.appId][claim.subject] = recordId;

        // Reverts if the key was claimed meanwhile; check 6 already established it is free.
        ledger.claim(key, recordId, claim.appId);
        registry.recordPasses(claim.appId, attestors);

        emit ClaimPassed(
            claim.appId,
            claim.subject,
            recordId,
            claim.schemaId,
            claim.povHash,
            key,
            msg.sender
        );
        return PoVTypes.Result({
            outcome: PoVTypes.Outcome.PASS,
            recordId: recordId,
            uniquenessKey: key,
            reason: "PASS"
        });
    }

    /// @dev The stored attestations of a record, as the two arrays the interface returns.
    function _attestationsOf(
        bytes32 recordId,
        uint256 n
    ) private view returns (address[] memory attestors, bytes32[] memory roles) {
        attestors = new address[](n);
        roles = new bytes32[](n);
        mapping(uint256 => StoredAttestation) storage atts = _recordAttestations[recordId];
        for (uint256 i = 0; i < n; ++i) {
            StoredAttestation storage a = atts[i];
            attestors[i] = a.attestor;
            roles[i] = a.role;
        }
    }

    /// @dev keccak256(abi.encode(attestors, roles)) over the stored attestations of a record.
    function _attestorsHash(bytes32 recordId, uint256 n) private view returns (bytes32) {
        (address[] memory attestors, bytes32[] memory roles) = _attestationsOf(recordId, n);
        return keccak256(abi.encode(attestors, roles));
    }

    function _fail(
        PoVTypes.Claim calldata claim,
        PoVTypes.Outcome outcome,
        string memory reason,
        bytes32 key
    ) private returns (PoVTypes.Result memory) {
        emit ClaimFailed(claim.appId, claim.subject, claim.schemaId, outcome, reason);
        return PoVTypes.Result({outcome: outcome, recordId: bytes32(0), uniquenessKey: key, reason: reason});
    }

    function _uniquenessKey(
        bytes32 appId,
        PoVTypes.Schema memory schema,
        bytes32 factHash
    ) private pure returns (bytes32) {
        bytes32 scope = schema.globalFact ? bytes32(0) : appId;
        return keccak256(abi.encode(scope, schema.factType, schema.purpose, factHash));
    }

    function _attestationDigest(
        PoVTypes.Claim calldata claim,
        bytes32 role,
        address consumer,
        uint64 issuedAt,
        uint64 expiresAt
    ) private view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    ATTESTATION_TYPEHASH,
                    claim.appId,
                    claim.subject,
                    claim.schemaId,
                    claim.povHash,
                    claim.factHash,
                    role,
                    consumer,
                    issuedAt,
                    expiresAt
                )
            )
        );
    }
}
