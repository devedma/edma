// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {PoVTypes} from "../libraries/PoVTypes.sol";

/// @title IPoVRegistry — applications, their schemas and their attestors
/// @notice Each application owns a space (`appId`) in which it defines schemas and admits
///         attestors. An application's attestors count only for that application's schemas
///         (spec P-15, P-16). The network keeps a floor: every attestor has an organisation,
///         public figures, and can be suspended network-wide in an emergency (P-18).
interface IPoVRegistry {
    // ─── Events ─────────────────────────────────────────────────────────────────
    event ApplicationRegistered(bytes32 indexed appId, address indexed owner, string name);
    /// @notice The owner of `appId` named `pendingOwner` as its successor (zero: the pending
    ///         hand-over was cancelled). Nothing changes until `pendingOwner` accepts.
    event ApplicationTransferStarted(bytes32 indexed appId, address indexed currentOwner, address indexed pendingOwner);
    /// @notice `newOwner` accepted the application and now owns it.
    event ApplicationOwnerChanged(bytes32 indexed appId, address indexed newOwner);
    event ApplicationStatusChanged(bytes32 indexed appId, bool active);
    event ConsumerSet(bytes32 indexed appId, address indexed consumer, bool allowed);
    event SchemaSet(bytes32 indexed appId, bytes32 indexed schemaId, bytes32 factType, bytes32 purpose, bool globalFact);
    event SchemaDeactivated(bytes32 indexed appId, bytes32 indexed schemaId);
    event AttestorAdmitted(bytes32 indexed appId, address indexed attestor, bytes32 orgId, bytes32[] roles);
    event AttestorStatusChanged(bytes32 indexed appId, address indexed attestor, PoVTypes.AttestorStatus status, string reason);
    event AttestorNetworkSuspended(address indexed attestor, bool suspended, string reason);
    event FactTypeRegistered(bytes32 indexed factType, bool registered);
    event FactTypeApplicationSet(bytes32 indexed factType, bytes32 indexed appId, bool allowed);
    event OpenRegistrationSet(bool open);
    event GateSet(address indexed gate);
    event GuardianSet(address indexed guardian);

    // ─── Network administration ─────────────────────────────────────────────────
    /// @notice The gate allowed to write attestor figures. Settable once.
    function setGate(address gate) external;

    /// @notice Set the guardian: an address that can pause the gate (`IPoVGate.pause`) in an
    ///         emergency and nothing else. It cannot unpause; only the network admin can. Zero
    ///         removes the guardian. Only the network admin.
    function setGuardian(address guardian) external;

    /// @notice When open, anyone can register an application; otherwise only the network admin.
    function setOpenRegistration(bool open) external;

    /// @notice Register (or unregister) a fact type whose uniqueness is shared by all applications.
    function registerFactType(bytes32 factType, bool registered) external;

    /// @notice Allow (or disallow) an application to define schemas on a shared fact type.
    ///         Without this an application cannot use `globalFact` for that type, so it cannot
    ///         occupy facts that belong to other applications. Fact type and application must exist.
    ///         The gate checks this at every verification (IPoVGate.verify, check 1b): disallowing
    ///         an application, or unregistering the fact type, stops its existing global schemas
    ///         from passing claims until the allowance is restored. Records already written stay.
    function setFactTypeApplication(bytes32 factType, bytes32 appId, bool allowed) external;

    /// @notice Emergency, network-wide suspension of an attestor key across every application.
    function setNetworkSuspended(address attestor, bool suspended, string calldata reason) external;

    /// @notice Network admin can deactivate or reactivate an application.
    function setApplicationActive(bytes32 appId, bool active) external;

    // ─── Applications ───────────────────────────────────────────────────────────
    /// @notice Create an application space. Callable by the network admin, or by anyone when
    ///         registration is open. `appId` must be unused and non-zero; `owner` non-zero.
    function registerApplication(bytes32 appId, address owner, string calldata name) external;

    /// @notice Start handing the application to `newOwner`. Only the current owner. Nothing
    ///         changes until `newOwner` calls `acceptApplication`; until then the current owner
    ///         keeps every power and may name somebody else, or pass zero to cancel.
    function transferApplication(bytes32 appId, address newOwner) external;

    /// @notice Complete a hand-over started with `transferApplication`. Only the pending owner.
    function acceptApplication(bytes32 appId) external;

    /// @notice Allow or disallow an address to call `IPoVGate.verify` for this application.
    function setConsumer(bytes32 appId, address consumer, bool allowed) external;

    /// @notice Create a schema. A schema is immutable: attestors sign its id, so it can never be
    ///         replaced, only deactivated (a new version needs a new id). Reverts if the id is
    ///         already used, and unless: at least one required role, no duplicate required roles,
    ///         minAttestations >= requiredRoles.length, maxAgeSeconds >= 60, factType and purpose
    ///         non-zero, and (if globalFact) factType registered network-wide AND this application
    ///         allowed for it. Stored active regardless of the `active` field passed in.
    function setSchema(bytes32 appId, bytes32 schemaId, PoVTypes.Schema calldata schema) external;

    /// @notice Deactivate a schema. Final: it cannot be reactivated.
    function deactivateSchema(bytes32 appId, bytes32 schemaId) external;

    /// @notice Admit an attestor key for this application with an organisation and roles.
    ///         Reverts on zero key, zero orgId, no roles, or a key already admitted here.
    function admitAttestor(bytes32 appId, address attestor, bytes32 orgId, bytes32[] calldata roles) external;

    /// @notice Suspend, reinstate (ACTIVE) or revoke an attestor within the application.
    ///         REVOKED is final. NONE is not a valid target.
    function setAttestorStatus(bytes32 appId, address attestor, PoVTypes.AttestorStatus status, string calldata reason) external;

    // ─── Written by the gate ────────────────────────────────────────────────────
    function recordPass(bytes32 appId, address attestor) external;
    /// @notice `recordPass` for every attestor of one claim, in one call. Reverts if any of them
    ///         is not admitted in the application.
    function recordPasses(bytes32 appId, address[] calldata attestors) external;
    function recordFail(bytes32 appId, address attestor) external;
    function recordReversal(bytes32 appId, address attestor) external;

    // ─── Views ──────────────────────────────────────────────────────────────────
    function networkAdmin() external view returns (address);
    function gate() external view returns (address);
    function openRegistration() external view returns (bool);
    /// @notice The address that may pause the gate besides the network admin; zero if none.
    function guardian() external view returns (address);
    function applicationOwner(bytes32 appId) external view returns (address);
    /// @notice The address that may accept the application; zero when no hand-over is pending.
    function pendingApplicationOwner(bytes32 appId) external view returns (address);
    function isApplicationActive(bytes32 appId) external view returns (bool);
    function isConsumer(bytes32 appId, address consumer) external view returns (bool);
    function isFactTypeRegistered(bytes32 factType) external view returns (bool);
    function isFactTypeAllowed(bytes32 factType, bytes32 appId) external view returns (bool);
    function getSchema(bytes32 appId, bytes32 schemaId) external view returns (PoVTypes.Schema memory);
    function getAttestor(bytes32 appId, address attestor) external view returns (PoVTypes.AttestorInfo memory);
    function hasRole(bytes32 appId, address attestor, bytes32 role) external view returns (bool);
    /// @notice True when the attestor is ACTIVE in the application and not suspended network-wide.
    function isAttestorActive(bytes32 appId, address attestor) external view returns (bool);

    // ─── Views made for the gate (one call instead of several) ──────────────────
    /// @notice What the gate needs to know before it looks at a claim's attestations.
    /// @return consumerOk  `consumer` is a registered consumer of `appId` AND the application is
    ///                     active (isConsumer && isApplicationActive). When false, the other two
    ///                     return values are empty.
    /// @return factTypeOk  the schema's uniqueness is local to the application, or the application
    ///                     is allowed, right now, to use the schema's shared fact type
    ///                     (`isFactTypeAllowed(schema.factType, appId)`).
    /// @return schema      same as `getSchema(appId, schemaId)`: empty (no required roles) when
    ///                     the schema does not exist.
    function claimContext(bytes32 appId, bytes32 schemaId, address consumer)
        external
        view
        returns (bool consumerOk, bool factTypeOk, PoVTypes.Schema memory schema);

    /// @notice What the gate needs to know about one attestation's signer.
    /// @return orgId            the attestor's organisation in this application
    /// @return status           NONE when the key is not admitted in this application (the other
    ///                          return values are then empty)
    /// @return networkSuspended the network-wide suspension flag of the key
    /// @return holdsRole        same as `hasRole(appId, attestor, role)`
    function attestorContext(bytes32 appId, address attestor, bytes32 role)
        external
        view
        returns (bytes32 orgId, PoVTypes.AttestorStatus status, bool networkSuspended, bool holdsRole);
}
