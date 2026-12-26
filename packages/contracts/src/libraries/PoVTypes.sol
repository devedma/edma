// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

/// @title PoVTypes — shared types of the Proof-of-Verification core
/// @notice The PoV core is generic: it verifies claims about any subject and knows
///         nothing about purchase orders, milestones or energy. Applications give
///         meaning to `appId`, `subject` and `schemaId`.
///         Spec: docs/EDMA_L2_Specification.md §2.
library PoVTypes {
    /// @notice Upper bound on the attestations of one claim (the gate refuses more), and therefore
    ///         on a schema's `minAttestations` and on the number of its required roles.
    uint256 internal constant MAX_ATTESTATIONS = 16;

    /// @notice Verdict of the gate. The first eight values keep the order used in the
    ///         protocol documents. FAIL_PENDING_FUNDS is reserved for applications; the
    ///         gate itself never returns it.
    enum Outcome {
        PASS,
        FAIL_INCOMPLETE,     // schema missing/inactive (E_SCHEMA_NOT_FOUND), shared fact type not allowed for
                             // the application (E_FACT_TYPE_NOT_ALLOWED), too few attestations, required
                             // role missing
        FAIL_SIG,            // bad signature (or one made for another consumer), signer not admitted for
                             // this application or not network-approved for a shared fact type, role not held
        FAIL_CONFLICT,       // same attestor twice, or two attestors of the same organisation
        FAIL_DUPLICATE,      // the subject already has a VALID record, or the fact's uniqueness key was
                             // ever claimed: a key stays claimed for ever, also after the record that
                             // claimed it was REVOKED
        FAIL_STALE,          // attestation expired, not yet valid, older than the schema allows, or
                             // issued before the attestor (last) became active
        FAIL_PENDING_FUNDS,  // application-level
        FAIL_REVOKED         // attestor suspended or revoked (by the application or network-wide)
    }

    enum RecordStatus { NONE, VALID, REVOKED }

    enum AttestorStatus { NONE, ACTIVE, SUSPENDED, REVOKED }

    /// @notice What is being verified. Every field is covered by each attestor's signature.
    struct Claim {
        bytes32 appId;     // application space the claim belongs to
        bytes32 subject;   // application-defined identifier of the event being proven
        bytes32 schemaId;  // schema, within the application, the claim must satisfy
        bytes32 povHash;   // hash of the normalised evidence (documents stay off-chain)
        bytes32 factHash;  // hash of the fact pattern; with the schema it yields the uniqueness key
    }

    /// @notice One attestor's statement. `signature` is EIP-712 over
    ///         Attestation(bytes32 appId,bytes32 subject,bytes32 schemaId,bytes32 povHash,
    ///                     bytes32 factHash,bytes32 role,address consumer,uint64 issuedAt,
    ///                     uint64 expiresAt)
    ///         in the gate's domain (name "EDMA PoV", version "1", chainId, gate address).
    ///         `consumer` is not a field of this struct: it is the contract that calls
    ///         `IPoVGate.verify` (msg.sender there), so a signature counts for exactly one
    ///         consumer. There is no wildcard.
    struct Attestation {
        address attestor;
        bytes32 role;
        uint64 issuedAt;
        uint64 expiresAt;
        bytes signature;
    }

    /// @notice Rules a claim must meet. Owned by an application.
    struct Schema {
        bytes32[] requiredRoles;  // each must be covered by a distinct attestation; 1 to 16, non-zero, distinct
        uint32 minAttestations;   // >= requiredRoles.length and <= 16
        uint32 maxAgeSeconds;     // an attestation is stale when block.timestamp > issuedAt + maxAgeSeconds
        bytes32 factType;         // kind of fact, e.g. keccak256("BILL_OF_LADING")
        bytes32 purpose;          // what the fact is used for, e.g. keccak256("ON_BOARD"):
                                  // a fact can back one valid record per purpose
        bool globalFact;          // true: uniqueness is shared by all applications (factType and
                                  // (factType, purpose) must be registered network-wide, and every
                                  // attestor must be network-approved for factType);
                                  // false: uniqueness is local to the application
        bool active;
    }

    /// @notice The permanent result of a PASS.
    struct Record {
        bytes32 recordId;
        bytes32 appId;
        bytes32 subject;
        bytes32 schemaId;
        bytes32 povHash;
        bytes32 factHash;
        bytes32 uniquenessKey;
        bytes32 attestorsHash; // keccak256(abi.encode(address[] attestors, bytes32[] roles)): who signed,
                               // and as what, in submission order (the arrays getRecordAttestors returns)
        address consumer;    // the application contract that verified and acted on the claim
        uint64 verifiedAt;
        RecordStatus status;
    }

    /// @notice What `verify` returns. On failure `recordId` is zero and `reason` is an E_* code.
    struct Result {
        Outcome outcome;
        bytes32 recordId;
        bytes32 uniquenessKey;
        string reason;
    }

    /// @notice An attestor as admitted by one application.
    struct AttestorInfo {
        bytes32 orgId;            // organisation identity (e.g. hash of the LEI); never zero
        AttestorStatus status;    // within the application
        bool networkSuspended;    // network-wide emergency suspension
        uint64 admittedAt;
        uint64 passCount;
        uint64 failCount;
        uint64 reversalCount;
    }
}
