// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {PoVTypes} from "../libraries/PoVTypes.sol";

/// @title IPoVRegistry — applications, their schemas and their attestors
/// @notice Each application owns a space (`appId`) in which it defines schemas and admits
///         attestors. An application's attestors count only for that application's schemas
///         (spec P-15, P-16). The network keeps a floor: every attestor has an organisation,
///         public figures, and can be suspended network-wide in an emergency (P-18).
///
///         Shared ("global") facts are the one place where an application's choices reach other
///         applications, so there the network admin decides three things, not the application:
///         which applications may use the fact type (`setFactTypeApplication`), which purposes
///         exist for it (`registerFactPurpose`) and which attestor keys may attest it
///         (`setFactTypeAttestor`). Local schemas need none of this.
/// @dev This interface declares every external function, event and custom error of PoVRegistry.
interface IPoVRegistry {
    // ─── Errors ─────────────────────────────────────────────────────────────────
    /// @dev Same signature as in IPoVGate.
    error NotNetworkAdmin(address caller);
    error NotPendingNetworkAdmin();
    error NotApplicationOwner();
    error NotPendingApplicationOwner();
    error NotGate();
    error NotAuthorizedToRegister();
    error ZeroAddress();
    error ZeroValue();
    error GateAlreadySet();
    /// @dev `setGate` with an address whose `registry()` is not this registry (or that has no
    ///      such function, an account without code included).
    error GateRegistryMismatch(address gate);
    error ApplicationExists();
    error ApplicationNotFound();
    /// @dev Same signature as in IPoVGate.
    error SchemaNotFound(bytes32 appId, bytes32 schemaId);
    error SchemaNotActive();
    error SchemaNoRequiredRoles();
    /// @dev More required roles than a claim can carry attestations (`MAX_ATTESTATIONS`).
    error SchemaTooManyRoles();
    error SchemaZeroRole();
    error SchemaDuplicateRole();
    error SchemaMinAttestationsTooLow();
    /// @dev `minAttestations` above `MAX_ATTESTATIONS`: no claim could ever satisfy the schema.
    error SchemaMinAttestationsTooHigh();
    error SchemaMaxAgeTooLow();
    error SchemaZeroFactType();
    error SchemaZeroPurpose();
    /// @dev `setSchema` of a `globalFact` schema on a fact type that is not registered.
    error SchemaFactTypeNotRegistered();
    /// @dev A network-admin grant on a fact type that is not registered: `registerFactPurpose`,
    ///      or `setFactTypeApplication` / `setFactTypeAttestor` with `allowed` / `approved` true.
    ///      Withdrawing (false) is accepted whether or not the fact type is registered.
    error FactTypeNotRegistered(bytes32 factType);
    error SchemaFactTypeNotAllowed();
    /// @dev A `globalFact` schema whose (factType, purpose) the network admin has not registered.
    error SchemaPurposeNotRegistered();
    error SchemaExists();
    error AttestorAlreadyAdmitted();
    error AttestorNotFound();
    error AttestorNoRoles();
    error AttestorIsRevoked();
    /// @dev `setAttestorStatus(…, ACTIVE, …)` on a SUSPENDED key. A key that left ACTIVE in an
    ///      application never returns to it: admit the organisation again with a new key.
    error ReinstatementNotAllowed();
    error InvalidAttestorStatus();

    // ─── Events ─────────────────────────────────────────────────────────────────
    /// @notice The network admin named `pendingAdmin` as its successor (zero: the pending
    ///         hand-over was cancelled). Nothing changes until `pendingAdmin` accepts.
    event NetworkAdminTransferStarted(address indexed currentAdmin, address indexed pendingAdmin);
    /// @notice `newAdmin` is now the network admin (`previousAdmin` is zero at deployment).
    event NetworkAdminChanged(address indexed previousAdmin, address indexed newAdmin);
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
    /// @notice `purpose` now exists for the shared fact type `factType`. Permanent.
    event FactPurposeRegistered(bytes32 indexed factType, bytes32 indexed purpose);
    /// @notice The network admin approved (or withdrew the approval of) `attestor` for claims
    ///         under global schemas of `factType`.
    event FactTypeAttestorSet(bytes32 indexed factType, address indexed attestor, bool approved);
    event OpenRegistrationSet(bool open);
    event GateSet(address indexed gate);
    event GuardianSet(address indexed guardian);

    // ─── Network administration ─────────────────────────────────────────────────
    /// @notice Start handing the network admin role to `newAdmin`. Only the network admin.
    ///         Nothing changes until `newAdmin` calls `acceptNetworkAdmin`; passing zero cancels
    ///         a pending hand-over.
    function transferNetworkAdmin(address newAdmin) external;

    /// @notice Complete a hand-over started with `transferNetworkAdmin`. Only the pending admin.
    function acceptNetworkAdmin() external;

    /// @notice The gate allowed to write attestor figures. Settable once, by the network admin.
    /// @dev Reverts with ZeroAddress for zero, GateAlreadySet the second time, and
    ///      GateRegistryMismatch unless `gate.registry()` returns this registry (the gate is
    ///      deployed after the registry and names it in its constructor).
    function setGate(address gate) external;

    /// @notice Set the guardian: an address that can pause the gate (`IPoVGate.pause`) in an
    ///         emergency and nothing else. It cannot unpause; only the network admin can. Zero
    ///         removes the guardian. Only the network admin.
    function setGuardian(address guardian) external;

    /// @notice When open, anyone can register an application; otherwise only the network admin.
    function setOpenRegistration(bool open) external;

    /// @notice Register (or unregister) a fact type whose uniqueness is shared by all applications.
    ///         Unregistering stops every global schema of the fact type from passing claims
    ///         (`isFactTypeAllowed` and `isFactTypeAttestor` read false) but clears nothing:
    ///         application allowances, attestor approvals (with their `approvedSince`) and
    ///         purposes stay stored. Registering the fact type again therefore brings back every
    ///         allowance and approval that was not withdrawn, with its old `approvedSince`. To
    ///         start afresh, withdraw them first (`setFactTypeApplication(…, false)`,
    ///         `setFactTypeAttestor(…, false)`: both accepted while the fact type is unregistered)
    ///         and then register it again. Clearing on unregistration is not done because the
    ///         sets are unbounded mappings (decision D-31).
    function registerFactType(bytes32 factType, bool registered) external;

    /// @notice Allow (or disallow) an application to define schemas on a shared fact type.
    ///         Without this an application cannot use `globalFact` for that type, so it cannot
    ///         occupy facts that belong to other applications. The application must exist; the
    ///         fact type must be registered to allow (`FactTypeNotRegistered`), not to disallow.
    ///         The gate checks this at every verification (IPoVGate.verify, check 1b): disallowing
    ///         an application, or unregistering the fact type, stops its existing global schemas
    ///         from passing claims until the allowance is restored. Records already written stay.
    function setFactTypeApplication(bytes32 factType, bytes32 appId, bool allowed) external;

    /// @notice Register a purpose of a shared fact type. Only the network admin; the fact type
    ///         must be registered and `purpose` non-zero. A `globalFact` schema can only be
    ///         created on a registered (factType, purpose): the shared uniqueness key is
    ///         (factType, purpose, factHash), so if applications could choose purposes freely a
    ///         second application could use the same fact again under a purpose of its own
    ///         spelling. Registration is permanent (schemas, and the keys already spent under
    ///         them, never change). Registering twice is a no-op that emits again.
    function registerFactPurpose(bytes32 factType, bytes32 purpose) external;

    /// @notice Approve `attestor` (or withdraw its approval) for claims under global schemas of
    ///         `factType`. Only the network admin; `attestor` non-zero; the fact type must be
    ///         registered to approve (`FactTypeNotRegistered`), not to withdraw. An application still admits the key and gives it roles
    ///         (`admitAttestor`); for a global schema the gate additionally requires this
    ///         approval for every attestation of the claim (IPoVGate.verify, check 3.b2).
    ///         Otherwise the owner of any allowed application could spend other applications'
    ///         shared facts with keys it admitted itself. The approval is per fact type, not per
    ///         application, and is read at every verification. Local schemas ignore it.
    ///         The approval has a period: every change from not approved to approved records the
    ///         moment (`approvedSince`), and under a global schema of the fact type the gate
    ///         refuses an attestation whose `issuedAt` is earlier (FAIL_STALE,
    ///         E_SIGNED_WHILE_INACTIVE; IPoVGate.verify, check 3.g2). So what a key signed before
    ///         it was approved, or while its approval was withdrawn, does not count once the
    ///         approval is (re)given. Approving an approved key, or withdrawing twice, changes
    ///         nothing but emits again.
    ///         RESIDUAL (same as `setNetworkSuspended`): `issuedAt` is written by the signer. A
    ///         key that signs while its approval is withdrawn and post-dates the signature beyond
    ///         the moment the approval is restored is honoured from that `issuedAt` on (within the
    ///         schema's `maxAgeSeconds` and the attestation's own expiry). When the approval was
    ///         withdrawn because the key may be compromised, do not restore it: approve a new key.
    function setFactTypeAttestor(bytes32 factType, address attestor, bool approved) external;

    /// @notice Emergency, network-wide suspension of an attestor key across every application.
    ///         Only the network admin; `attestor` non-zero. Lifting it (`suspended` false on a
    ///         suspended key) records the moment (`networkSuspensionLiftedAt`) and restarts the
    ///         key's active period in every application: the gate refuses every attestation of
    ///         the key whose `issuedAt` is before the lift (see `activeSince`).
    ///         RESIDUAL, precisely. The gate compares `issuedAt`, a value the signer writes, not
    ///         the moment the signature was really made (the chain cannot know it). A signature
    ///         made DURING the suspension with `issuedAt` set to a time after the lift is
    ///         therefore honoured once the chain reaches that `issuedAt` (the gate refuses it
    ///         earlier: E_NOT_YET_VALID), for as long as the schema's `maxAgeSeconds` and the
    ///         attestation's `expiresAt` allow. Lifting is safe for a suspension that was a
    ///         precaution or an administrative measure. When the key itself may be compromised,
    ///         do NOT lift: leave the network suspension in place for good and have every
    ///         application revoke the key (`setAttestorStatus(…, REVOKED, …)`, final) and admit a
    ///         new key of the organisation. Inside one application there is no such residual: a
    ///         key suspended by the application cannot be made ACTIVE again at all.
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
    ///         already used, and unless: between 1 and `MAX_ATTESTATIONS` required roles, none of
    ///         them zero, no duplicates, requiredRoles.length <= minAttestations <=
    ///         `MAX_ATTESTATIONS`, maxAgeSeconds >= 60, factType and purpose non-zero, and (if
    ///         globalFact) factType registered network-wide, this application allowed for it AND
    ///         (factType, purpose) registered by the network admin (`registerFactPurpose`).
    ///         Stored active regardless of the `active` field passed in.
    function setSchema(bytes32 appId, bytes32 schemaId, PoVTypes.Schema calldata schema) external;

    /// @notice Deactivate a schema. Final: it cannot be reactivated.
    function deactivateSchema(bytes32 appId, bytes32 schemaId) external;

    /// @notice Admit an attestor key for this application with an organisation and roles.
    ///         Reverts on zero key, zero orgId, no roles, a zero role, or a key already admitted
    ///         here. The key's active period in this application starts now (`activeSince`).
    function admitAttestor(bytes32 appId, address attestor, bytes32 orgId, bytes32[] calldata roles) external;

    /// @notice Suspend or revoke an attestor within the application. Only the application owner.
    ///         The transitions are one-way: ACTIVE → SUSPENDED, ACTIVE → REVOKED and
    ///         SUSPENDED → REVOKED. REVOKED is final (`AttestorIsRevoked`), NONE is not a valid
    ///         target (`InvalidAttestorStatus`), and a SUSPENDED key cannot be set back to ACTIVE
    ///         (`ReinstatementNotAllowed`): a key could sign while suspended and post-date the
    ///         signature, and the gate cannot tell. To bring the organisation back, admit a NEW
    ///         key for it with `admitAttestor` (the old key may be set to REVOKED); the new key's
    ///         active period starts at its admission. Repeating the current status (ACTIVE on an
    ///         ACTIVE key, SUSPENDED on a SUSPENDED one) changes nothing but emits again.
    function setAttestorStatus(bytes32 appId, address attestor, PoVTypes.AttestorStatus status, string calldata reason) external;

    // ─── Written by the gate ────────────────────────────────────────────────────
    /// @notice Count one pass for every attestor of one claim, in one call. Reverts if any of
    ///         them is not admitted in the application. (A single-attestor `recordPass` existed
    ///         until decision D-31; the gate never called it and it was removed.)
    function recordPasses(bytes32 appId, address[] calldata attestors) external;
    /// @notice Count one failed attestation of `attestor`. The gate calls it at most once per
    ///         attestation (per signed digest), so replaying a failing attestation does not
    ///         raise the figure.
    function recordFail(bytes32 appId, address attestor) external;
    function recordReversal(bytes32 appId, address attestor) external;

    // ─── Views ──────────────────────────────────────────────────────────────────
    /// @notice Largest `minAttestations`, and largest number of required roles, a schema may
    ///         have: the gate's `MAX_ATTESTATIONS` (16).
    function MAX_ATTESTATIONS() external view returns (uint256);
    /// @notice Smallest `maxAgeSeconds` a schema may set (60).
    function MIN_MAX_AGE_SECONDS() external view returns (uint32);
    function networkAdmin() external view returns (address);
    /// @notice The address that may accept the network admin role; zero when no hand-over is pending.
    function pendingNetworkAdmin() external view returns (address);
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
    /// @notice True when the network admin registered `purpose` for the shared fact type.
    function isFactPurposeRegistered(bytes32 factType, bytes32 purpose) external view returns (bool);
    /// @notice True when the fact type is registered and the network admin approved `attestor`
    ///         for it (what the gate requires of every attestor of a claim under a global schema).
    function isFactTypeAttestor(bytes32 factType, address attestor) external view returns (bool);
    function getSchema(bytes32 appId, bytes32 schemaId) external view returns (PoVTypes.Schema memory);
    function getAttestor(bytes32 appId, address attestor) external view returns (PoVTypes.AttestorInfo memory);
    function hasRole(bytes32 appId, address attestor, bytes32 role) external view returns (bool);
    /// @notice True when the attestor is ACTIVE in the application and not suspended network-wide.
    function isAttestorActive(bytes32 appId, address attestor) external view returns (bool);
    /// @notice Start of the attestor's current active period in the application: the later of
    ///         (a) its admission in the application (there is no reinstatement, so this never
    ///         moves) and (b) the last time a network-wide suspension of the key was lifted. The
    ///         gate refuses an attestation with `issuedAt` before this moment (FAIL_STALE,
    ///         E_SIGNED_WHILE_INACTIVE), so nothing dated before admission or before the lift of
    ///         a network suspension counts afterwards. For a claim under a global schema the gate
    ///         uses the later of this and `approvedSince(factType, attestor)`.
    ///         Zero for a key that is not admitted in the application.
    function activeSince(bytes32 appId, address attestor) external view returns (uint64);
    /// @notice The moment the network admin last approved `attestor` for the shared fact type
    ///         (the last change from not approved to approved by `setFactTypeAttestor`); zero if
    ///         it never did. It keeps its value while the approval is withdrawn: read
    ///         `isFactTypeAttestor` for whether the key is approved now.
    function approvedSince(bytes32 factType, address attestor) external view returns (uint64);
    /// @notice The last time a network-wide suspension of `attestor` was lifted; zero if none
    ///         ever was. It says nothing about whether the key is suspended now (`getAttestor`).
    function networkSuspensionLiftedAt(address attestor) external view returns (uint64);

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
    /// @param sharedFactType the schema's fact type when the schema is global, zero when it is
    ///                       local (no network approval is needed, and none is read).
    /// @return orgId            the attestor's organisation in this application
    /// @return status           NONE when the key is not admitted in this application (the other
    ///                          return values are then empty)
    /// @return networkSuspended the network-wide suspension flag of the key
    /// @return holdsRole        same as `hasRole(appId, attestor, role)`
    /// @return networkApproved  true when `sharedFactType` is zero; otherwise the approval flag the
    ///                          network admin set for the key and that fact type
    ///                          (`setFactTypeAttestor`). Unlike `isFactTypeAttestor` it does NOT
    ///                          look at whether the fact type is still registered: the gate has
    ///                          settled that for the whole claim before (check 1b).
    /// @return activeSince_     `activeSince(appId, attestor)` when `sharedFactType` is zero;
    ///                          otherwise the later of that and
    ///                          `approvedSince(sharedFactType, attestor)`
    function attestorContext(bytes32 appId, address attestor, bytes32 role, bytes32 sharedFactType)
        external
        view
        returns (
            bytes32 orgId,
            PoVTypes.AttestorStatus status,
            bool networkSuspended,
            bool holdsRole,
            bool networkApproved,
            uint64 activeSince_
        );
}
