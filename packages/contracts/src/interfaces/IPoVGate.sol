// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {PoVTypes} from "../libraries/PoVTypes.sol";

/// @title IPoVGate — verifies claims and keeps the permanent record of verdicts
/// @notice Spec §2. Properties the gate must hold:
///   V-1 Authenticity — a PASS exists only if the attestors required by the schema signed
///       exactly this claim (every field of it) and none of the signatures is expired or stale.
///   V-2 One claim   — one uniqueness key has at most one valid record.
///   V-3 Binding     — a record is created by, and names, the application consumer that
///       verified the claim; nobody else can create records in that application's space.
///   V-4 Permanence  — every PASS, FAIL and revocation is emitted; a PASS is stored.
///   V-5 Neutrality  — the verdict depends only on signed content and chain state.
interface IPoVGate {
    event ClaimPassed(
        bytes32 indexed appId,
        bytes32 indexed subject,
        bytes32 indexed recordId,
        bytes32 schemaId,
        bytes32 povHash,
        bytes32 uniquenessKey,
        address consumer
    );
    event ClaimFailed(
        bytes32 indexed appId,
        bytes32 indexed subject,
        bytes32 schemaId,
        PoVTypes.Outcome outcome,
        string reason
    );
    event RecordRevoked(
        bytes32 indexed recordId,
        bytes32 indexed appId,
        bytes32 indexed subject,
        string reason,
        address by
    );

    /// @notice Verify a claim and, on PASS, write its permanent record.
    /// @dev Reverts with `GatePaused` while the gate is paused.
    ///      Caller MUST be a registered consumer of `claim.appId` on an active application;
    ///      otherwise this reverts (a caller error, not a verdict).
    ///      A failed verification does NOT revert: it emits ClaimFailed and returns the outcome,
    ///      leaving no state behind except attestor fail counters.
    ///      Checks, in this order (first failure wins):
    ///        1. schema exists and is active                      → FAIL_INCOMPLETE  E_SCHEMA_NOT_FOUND
    ///        1b. if the schema uses a shared ("global") fact type: the application is allowed for
    ///            that fact type NOW (`IPoVRegistry.isFactTypeAllowed`), not only when the schema
    ///            was created                                      → FAIL_INCOMPLETE  E_FACT_TYPE_NOT_ALLOWED
    ///        2. attestations.length >= schema.minAttestations    → FAIL_INCOMPLETE  E_INSUFFICIENT_ATTESTATIONS
    ///        3. per attestation, in array order:
    ///           a. signature recovers to `attestor`               → FAIL_SIG         E_SIG_INVALID
    ///              (a malformed signature is a failure, not a revert)
    ///           b. attestor admitted for this application         → FAIL_SIG         E_ATTESTOR_UNKNOWN
    ///           c. attestor active here and not network-suspended → FAIL_REVOKED     E_ATTESTOR_NOT_ACTIVE
    ///           d. attestor holds `role` in this application      → FAIL_SIG         E_ROLE_NOT_ASSIGNED
    ///           e. issuedAt <= block.timestamp                    → FAIL_STALE       E_NOT_YET_VALID
    ///           f. block.timestamp <= expiresAt                   → FAIL_STALE       E_EXPIRED_ATTESTATION
    ///           g. block.timestamp <= issuedAt + maxAgeSeconds    → FAIL_STALE       E_STALE_ATTESTATION
    ///           h. attestor not already seen in this claim        → FAIL_CONFLICT    E_DUPLICATE_ATTESTOR
    ///           i. organisation not already seen in this claim    → FAIL_CONFLICT    E_SAME_ORG_DUPLICATE
    ///        4. every required role covered by a distinct attestation → FAIL_INCOMPLETE E_QUORUM_MISSING
    ///        5. (appId, subject) has no VALID record              → FAIL_DUPLICATE   E_SUBJECT_ALREADY_VERIFIED
    ///        6. uniqueness key is free in the One-Claim ledger    → FAIL_DUPLICATE   E_FACT_ALREADY_CLAIMED
    ///      On PASS: claim the key, store the record (with `attestorsHash`) and its attestors, bump pass counters,
    ///      emit ClaimPassed, return (PASS, recordId, key, "PASS").
    ///      Fail counters: bumped only for an attestor whose own attestation failed checks c–g
    ///      (its signature was valid, so the failure is attributable to it).
    function verify(
        PoVTypes.Claim calldata claim,
        PoVTypes.Attestation[] calldata attestations
    ) external returns (PoVTypes.Result memory);

    /// @notice Mark a VALID record REVOKED. Callable by the owner of the record's application
    ///         or by the network admin. Counts a reversal for each attestor of the record.
    ///         The uniqueness key stays claimed (a revoked fact cannot be claimed again).
    ///         Available while the gate is paused.
    function revoke(bytes32 recordId, string calldata reason) external;

    // ─── Emergency stop ─────────────────────────────────────────────────────────
    /// @notice Stop `verify` for every application. Callable by the registry's guardian
    ///         (`IPoVRegistry.guardian`) or by the network admin. Reverts if already paused.
    function pause() external;

    /// @notice Resume `verify`. Only the network admin (the guardian cannot). Reverts if not paused.
    function unpause() external;

    function paused() external view returns (bool);

    // ─── Views ──────────────────────────────────────────────────────────────────
    function getRecord(bytes32 recordId) external view returns (PoVTypes.Record memory);
    /// @notice The attestors of a record and the role each signed as, in submission order.
    ///         `keccak256(abi.encode(attestors, roles))` equals the record's `attestorsHash`.
    function getRecordAttestors(bytes32 recordId) external view returns (address[] memory attestors, bytes32[] memory roles);
    /// @notice `keccak256(abi.encode(attestors, roles))`: the value a record stores as
    ///         `attestorsHash` for these attestors and roles, in this order.
    function attestorsHashOf(address[] calldata attestors, bytes32[] calldata roles) external pure returns (bytes32);
    function isValid(bytes32 recordId) external view returns (bool);
    /// @notice The record currently held by (appId, subject), valid or revoked; zero if none.
    function recordOf(bytes32 appId, bytes32 subject) external view returns (bytes32);
    function recordCount() external view returns (uint256);

    /// @notice Uniqueness key for a fact under a schema:
    ///         keccak256(abi.encode(scope, factType, purpose, factHash)) where scope is bytes32(0)
    ///         for a global fact type and `appId` otherwise. Reverts if the schema does not exist.
    function uniquenessKeyFor(bytes32 appId, bytes32 schemaId, bytes32 factHash) external view returns (bytes32);

    /// @notice EIP-712 digest an attestor signs for this claim, role and validity window.
    function attestationDigest(
        PoVTypes.Claim calldata claim,
        bytes32 role,
        uint64 issuedAt,
        uint64 expiresAt
    ) external view returns (bytes32);

    /// @notice Chain-independent commitment to a record, for carrying it to other networks:
    ///         keccak256(abi.encode(RECORD_TYPEHASH, RECORD_VERSION, block.chainid, address(this),
    ///         recordId, appId, subject, schemaId, povHash, factHash, uniquenessKey, attestorsHash,
    ///         consumer, verifiedAt)), where RECORD_TYPEHASH = keccak256("PoVRecord(uint8 version,
    ///         uint256 chainId,address gate,bytes32 recordId,bytes32 appId,bytes32 subject,
    ///         bytes32 schemaId,bytes32 povHash,bytes32 factHash,bytes32 uniquenessKey,
    ///         bytes32 attestorsHash,address consumer,uint64 verifiedAt)") (no spaces after commas).
    ///         Through `attestorsHash` it also commits to who attested and in which role.
    ///         Status is deliberately excluded (it changes on revocation). Reverts for unknown records.
    function recordHash(bytes32 recordId) external view returns (bytes32);

    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function ATTESTATION_TYPEHASH() external view returns (bytes32);
    function RECORD_TYPEHASH() external view returns (bytes32);
    /// @notice Version of the record format `recordHash` commits to. 1 today.
    function RECORD_VERSION() external view returns (uint8);
}
