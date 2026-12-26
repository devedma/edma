// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {PoVTypes} from "../libraries/PoVTypes.sol";
import {IPoVRegistry} from "../interfaces/IPoVRegistry.sol";

/// @title PoVRegistry — applications, their schemas and their attestors
/// @notice Every application owns a space (`appId`). Schemas, consumers, attestors and attestor
///         roles are all stored under that space: admitting a key in one application gives it
///         nothing in another (spec P-15, P-16). The network keeps a floor (P-18): each attestor
///         has an organisation, public figures written by the gate, and can be suspended
///         network-wide by the network admin. For shared ("global") facts the network admin also
///         decides which applications, which purposes and which attestor keys count.
/// @dev Every error and event is declared in IPoVRegistry. Not upgradeable. The gate is set once
///      and is the only writer of attestor figures.
///      Both the network admin and every application owner change hands in two steps (the new
///      holder must accept), so neither can be handed to an address nobody controls.
contract PoVRegistry is IPoVRegistry {
    // ─── Constants ──────────────────────────────────────────────────────────────
    /// @inheritdoc IPoVRegistry
    uint32 public constant MIN_MAX_AGE_SECONDS = 60;
    /// @inheritdoc IPoVRegistry
    uint256 public constant MAX_ATTESTATIONS = PoVTypes.MAX_ATTESTATIONS;

    // ─── Storage ────────────────────────────────────────────────────────────────
    struct Application {
        address owner; // zero ⇔ the application does not exist
        bool active;
    }

    /// @dev Three slots. Status, `admittedAt` and `passCount` share the second one: it is the
    ///      slot the gate's `attestorContext` reads and `recordPasses` writes on a PASS.
    ///      `admittedAt` is also the start of the key's active period in the application: a key
    ///      that left ACTIVE never returns to it (`setAttestorStatus`), so the period never restarts.
    struct AttestorRecord {
        bytes32 orgId;
        PoVTypes.AttestorStatus status; // NONE ⇔ not admitted in this application
        uint64 admittedAt;
        uint64 passCount;
        uint64 failCount;
        uint64 reversalCount;
    }

    /// @dev One slot: the flag and the moment the last suspension was lifted.
    struct NetworkSuspension {
        bool suspended;
        uint64 liftedAt; // zero if the key was never suspended network-wide
    }

    /// @dev One slot: the network's approval of a key for a shared fact type and the moment it
    ///      was last given (a change from not approved to approved).
    struct FactTypeApproval {
        bool approved;
        uint64 since; // zero if the key was never approved for the fact type
    }

    /// @inheritdoc IPoVRegistry
    address public networkAdmin;
    /// @inheritdoc IPoVRegistry
    address public pendingNetworkAdmin;
    /// @inheritdoc IPoVRegistry
    address public gate;
    /// @inheritdoc IPoVRegistry
    bool public openRegistration;
    /// @inheritdoc IPoVRegistry
    address public guardian;

    mapping(bytes32 appId => Application) private _apps;
    mapping(bytes32 appId => address pendingOwner) private _pendingAppOwners;
    mapping(bytes32 appId => mapping(address consumer => bool)) private _consumers;
    mapping(bytes32 appId => mapping(bytes32 schemaId => PoVTypes.Schema)) private _schemas;
    mapping(bytes32 appId => mapping(address attestor => AttestorRecord)) private _attestors;
    mapping(bytes32 appId => mapping(address attestor => mapping(bytes32 role => bool))) private _roles;
    mapping(address attestor => NetworkSuspension) private _networkSuspended;
    mapping(bytes32 factType => bool) private _factTypes;
    mapping(bytes32 factType => mapping(bytes32 appId => bool)) private _factTypeApps;
    mapping(bytes32 factType => mapping(bytes32 purpose => bool)) private _factPurposes;
    mapping(bytes32 factType => mapping(address attestor => FactTypeApproval)) private _factTypeAttestors;

    // ─── Modifiers ──────────────────────────────────────────────────────────────
    modifier onlyNetworkAdmin() {
        if (msg.sender != networkAdmin) revert NotNetworkAdmin(msg.sender);
        _;
    }

    /// @dev Reverts ApplicationNotFound for an unknown application, whoever calls.
    modifier onlyAppOwner(bytes32 appId) {
        address owner = _apps[appId].owner;
        if (owner == address(0)) revert ApplicationNotFound();
        if (msg.sender != owner) revert NotApplicationOwner();
        _;
    }

    modifier onlyGate() {
        if (msg.sender != gate) revert NotGate();
        _;
    }

    /// @param networkAdmin_ Initial network admin; must be non-zero.
    constructor(address networkAdmin_) {
        if (networkAdmin_ == address(0)) revert ZeroAddress();
        networkAdmin = networkAdmin_;
        emit NetworkAdminChanged(address(0), networkAdmin_);
    }

    // ─── Network administration ─────────────────────────────────────────────────

    /// @inheritdoc IPoVRegistry
    function transferNetworkAdmin(address newAdmin) external onlyNetworkAdmin {
        pendingNetworkAdmin = newAdmin;
        emit NetworkAdminTransferStarted(msg.sender, newAdmin);
    }

    /// @inheritdoc IPoVRegistry
    function acceptNetworkAdmin() external {
        if (msg.sender != pendingNetworkAdmin || msg.sender == address(0)) revert NotPendingNetworkAdmin();
        address previous = networkAdmin;
        networkAdmin = msg.sender;
        pendingNetworkAdmin = address(0);
        emit NetworkAdminChanged(previous, msg.sender);
    }

    /// @inheritdoc IPoVRegistry
    function setGate(address gate_) external onlyNetworkAdmin {
        if (gate_ == address(0)) revert ZeroAddress();
        if (gate != address(0)) revert GateAlreadySet();
        // The gate names its registry at construction (immutable); it must be this one, or the
        // gate would read another registry's attestors while this one counts its passes.
        (bool ok, bytes memory data) = gate_.staticcall(abi.encodeWithSignature("registry()"));
        if (!ok || data.length != 32 || abi.decode(data, (uint256)) != uint256(uint160(address(this)))) {
            revert GateRegistryMismatch(gate_);
        }
        gate = gate_;
        emit GateSet(gate_);
    }

    /// @inheritdoc IPoVRegistry
    function setGuardian(address guardian_) external onlyNetworkAdmin {
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    /// @inheritdoc IPoVRegistry
    function setOpenRegistration(bool open) external onlyNetworkAdmin {
        openRegistration = open;
        emit OpenRegistrationSet(open);
    }

    /// @inheritdoc IPoVRegistry
    function registerFactType(bytes32 factType, bool registered) external onlyNetworkAdmin {
        if (factType == bytes32(0)) revert ZeroValue();
        _factTypes[factType] = registered;
        emit FactTypeRegistered(factType, registered);
    }

    /// @inheritdoc IPoVRegistry
    function setFactTypeApplication(bytes32 factType, bytes32 appId, bool allowed) external onlyNetworkAdmin {
        // Granting needs a registered fact type; withdrawing does not, so an allowance can be
        // taken away while the fact type is unregistered (it would otherwise come back with a
        // later re-registration).
        if (allowed && !_factTypes[factType]) revert FactTypeNotRegistered(factType);
        if (_apps[appId].owner == address(0)) revert ApplicationNotFound();
        _factTypeApps[factType][appId] = allowed;
        emit FactTypeApplicationSet(factType, appId, allowed);
    }

    /// @inheritdoc IPoVRegistry
    function isFactTypeAllowed(bytes32 factType, bytes32 appId) external view returns (bool) {
        return _factTypes[factType] && _factTypeApps[factType][appId];
    }

    /// @inheritdoc IPoVRegistry
    function registerFactPurpose(bytes32 factType, bytes32 purpose) external onlyNetworkAdmin {
        if (!_factTypes[factType]) revert FactTypeNotRegistered(factType);
        if (purpose == bytes32(0)) revert ZeroValue();
        _factPurposes[factType][purpose] = true;
        emit FactPurposeRegistered(factType, purpose);
    }

    /// @inheritdoc IPoVRegistry
    function isFactPurposeRegistered(bytes32 factType, bytes32 purpose) external view returns (bool) {
        return _factPurposes[factType][purpose];
    }

    /// @inheritdoc IPoVRegistry
    function setFactTypeAttestor(bytes32 factType, address attestor, bool approved) external onlyNetworkAdmin {
        // Approving needs a registered fact type; withdrawing does not (as for
        // setFactTypeApplication): a key can be withdrawn while the fact type is unregistered.
        if (approved && !_factTypes[factType]) revert FactTypeNotRegistered(factType);
        if (attestor == address(0)) revert ZeroAddress();
        FactTypeApproval storage fa = _factTypeAttestors[factType][attestor];
        // A new approval starts a new approved period: what the key signed before this moment
        // (in particular while the approval was withdrawn) does not count under global schemas
        // of the fact type. Repeating the current state changes nothing but emits again.
        if (approved && !fa.approved) fa.since = uint64(block.timestamp);
        fa.approved = approved;
        emit FactTypeAttestorSet(factType, attestor, approved);
    }

    /// @inheritdoc IPoVRegistry
    function isFactTypeAttestor(bytes32 factType, address attestor) external view returns (bool) {
        return _factTypes[factType] && _factTypeAttestors[factType][attestor].approved;
    }

    /// @inheritdoc IPoVRegistry
    function approvedSince(bytes32 factType, address attestor) external view returns (uint64) {
        return _factTypeAttestors[factType][attestor].since;
    }

    /// @inheritdoc IPoVRegistry
    /// @dev Lifting a suspension records the moment (`networkSuspensionLiftedAt`): whatever the key
    ///      signed with an `issuedAt` before it stops counting in every application (see
    ///      `activeSince`). Repeating the current state changes nothing but emits again.
    ///      RESIDUAL, see IPoVRegistry.setNetworkSuspended: `issuedAt` is chosen by the signer, so
    ///      a signature made during the suspension and post-dated beyond the lift is honoured.
    function setNetworkSuspended(address attestor, bool suspended, string calldata reason) external onlyNetworkAdmin {
        if (attestor == address(0)) revert ZeroAddress();
        NetworkSuspension storage ns = _networkSuspended[attestor];
        if (ns.suspended && !suspended) ns.liftedAt = uint64(block.timestamp);
        ns.suspended = suspended;
        emit AttestorNetworkSuspended(attestor, suspended, reason);
    }

    /// @inheritdoc IPoVRegistry
    function setApplicationActive(bytes32 appId, bool active) external onlyNetworkAdmin {
        Application storage app = _apps[appId];
        if (app.owner == address(0)) revert ApplicationNotFound();
        app.active = active;
        emit ApplicationStatusChanged(appId, active);
    }

    // ─── Applications ───────────────────────────────────────────────────────────

    /// @inheritdoc IPoVRegistry
    function registerApplication(bytes32 appId, address owner, string calldata name) external {
        if (!openRegistration && msg.sender != networkAdmin) revert NotAuthorizedToRegister();
        if (appId == bytes32(0)) revert ZeroValue();
        if (owner == address(0)) revert ZeroAddress();
        if (_apps[appId].owner != address(0)) revert ApplicationExists();
        _apps[appId] = Application({owner: owner, active: true});
        emit ApplicationRegistered(appId, owner, name);
    }

    /// @inheritdoc IPoVRegistry
    function transferApplication(bytes32 appId, address newOwner) external onlyAppOwner(appId) {
        _pendingAppOwners[appId] = newOwner;
        emit ApplicationTransferStarted(appId, msg.sender, newOwner);
    }

    /// @inheritdoc IPoVRegistry
    function acceptApplication(bytes32 appId) external {
        if (_apps[appId].owner == address(0)) revert ApplicationNotFound();
        if (msg.sender != _pendingAppOwners[appId] || msg.sender == address(0)) revert NotPendingApplicationOwner();
        _apps[appId].owner = msg.sender;
        delete _pendingAppOwners[appId];
        emit ApplicationOwnerChanged(appId, msg.sender);
    }

    /// @inheritdoc IPoVRegistry
    function setConsumer(bytes32 appId, address consumer, bool allowed) external onlyAppOwner(appId) {
        if (consumer == address(0)) revert ZeroAddress();
        _consumers[appId][consumer] = allowed;
        emit ConsumerSet(appId, consumer, allowed);
    }

    /// @inheritdoc IPoVRegistry
    function setSchema(
        bytes32 appId,
        bytes32 schemaId,
        PoVTypes.Schema calldata schema
    ) external onlyAppOwner(appId) {
        if (schemaId == bytes32(0)) revert ZeroValue();
        // Attestors sign the schema id, not its content, so a schema can never change once set.
        if (_schemas[appId][schemaId].requiredRoles.length != 0) revert SchemaExists();
        uint256 n = schema.requiredRoles.length;
        if (n == 0) revert SchemaNoRequiredRoles();
        // A claim carries at most MAX_ATTESTATIONS attestations, each covering one role: a schema
        // asking for more could never be satisfied (and could not be corrected either).
        if (n > MAX_ATTESTATIONS) revert SchemaTooManyRoles();
        for (uint256 i = 0; i < n; ++i) {
            // No attestor can hold the zero role (admitAttestor refuses it).
            if (schema.requiredRoles[i] == bytes32(0)) revert SchemaZeroRole();
            for (uint256 j = 0; j < i; ++j) {
                if (schema.requiredRoles[i] == schema.requiredRoles[j]) revert SchemaDuplicateRole();
            }
        }
        if (schema.minAttestations < n) revert SchemaMinAttestationsTooLow();
        if (schema.minAttestations > MAX_ATTESTATIONS) revert SchemaMinAttestationsTooHigh();
        if (schema.maxAgeSeconds < MIN_MAX_AGE_SECONDS) revert SchemaMaxAgeTooLow();
        if (schema.factType == bytes32(0)) revert SchemaZeroFactType();
        if (schema.purpose == bytes32(0)) revert SchemaZeroPurpose();
        if (schema.globalFact) {
            if (!_factTypes[schema.factType]) revert SchemaFactTypeNotRegistered();
            // A shared fact can be claimed only by applications the network allowed for that fact
            // type; otherwise any application could occupy other applications' facts.
            if (!_factTypeApps[schema.factType][appId]) revert SchemaFactTypeNotAllowed();
            // The shared key is (factType, purpose, factHash): purposes of a shared fact type are
            // the network's, or an application could reuse a fact under a purpose it made up.
            if (!_factPurposes[schema.factType][schema.purpose]) revert SchemaPurposeNotRegistered();
        }

        PoVTypes.Schema storage s = _schemas[appId][schemaId];
        s.requiredRoles = schema.requiredRoles;
        s.minAttestations = schema.minAttestations;
        s.maxAgeSeconds = schema.maxAgeSeconds;
        s.factType = schema.factType;
        s.purpose = schema.purpose;
        s.globalFact = schema.globalFact;
        s.active = true;
        emit SchemaSet(appId, schemaId, schema.factType, schema.purpose, schema.globalFact);
    }

    /// @inheritdoc IPoVRegistry
    /// @dev Reverts if the schema does not exist or is already inactive. Deactivation is final:
    ///      a schema cannot be replaced or reactivated; publish a new schema id instead.
    function deactivateSchema(bytes32 appId, bytes32 schemaId) external onlyAppOwner(appId) {
        PoVTypes.Schema storage s = _schemas[appId][schemaId];
        if (s.requiredRoles.length == 0) revert SchemaNotFound(appId, schemaId);
        if (!s.active) revert SchemaNotActive();
        s.active = false;
        emit SchemaDeactivated(appId, schemaId);
    }

    /// @inheritdoc IPoVRegistry
    function admitAttestor(
        bytes32 appId,
        address attestor,
        bytes32 orgId,
        bytes32[] calldata roles
    ) external onlyAppOwner(appId) {
        if (attestor == address(0)) revert ZeroAddress();
        if (orgId == bytes32(0)) revert ZeroValue();
        if (roles.length == 0) revert AttestorNoRoles();
        AttestorRecord storage a = _attestors[appId][attestor];
        if (a.status != PoVTypes.AttestorStatus.NONE) revert AttestorAlreadyAdmitted();

        a.orgId = orgId;
        a.status = PoVTypes.AttestorStatus.ACTIVE;
        a.admittedAt = uint64(block.timestamp);
        for (uint256 i = 0; i < roles.length; ++i) {
            if (roles[i] == bytes32(0)) revert ZeroValue();
            _roles[appId][attestor][roles[i]] = true;
        }
        emit AttestorAdmitted(appId, attestor, orgId, roles);
    }

    /// @inheritdoc IPoVRegistry
    function setAttestorStatus(
        bytes32 appId,
        address attestor,
        PoVTypes.AttestorStatus status,
        string calldata reason
    ) external onlyAppOwner(appId) {
        if (status == PoVTypes.AttestorStatus.NONE) revert InvalidAttestorStatus();
        AttestorRecord storage a = _attestors[appId][attestor];
        if (a.status == PoVTypes.AttestorStatus.NONE) revert AttestorNotFound();
        if (a.status == PoVTypes.AttestorStatus.REVOKED) revert AttestorIsRevoked();
        // A key that left ACTIVE never returns to it. The gate can compare an attestation's
        // `issuedAt` with the start of an active period, but `issuedAt` is written by the signer:
        // a key that signs while suspended and post-dates the signature would be honoured after
        // a reinstatement. So there is no reinstatement: the organisation is admitted again with
        // a NEW key (`admitAttestor`), one it generates for the purpose and that whoever held
        // the suspended key never had.
        if (status == PoVTypes.AttestorStatus.ACTIVE && a.status != PoVTypes.AttestorStatus.ACTIVE) {
            revert ReinstatementNotAllowed();
        }
        a.status = status;
        emit AttestorStatusChanged(appId, attestor, status, reason);
    }

    // ─── Written by the gate ────────────────────────────────────────────────────

    /// @inheritdoc IPoVRegistry
    function recordPasses(bytes32 appId, address[] calldata attestors) external onlyGate {
        for (uint256 i = 0; i < attestors.length; ++i) {
            _admitted(appId, attestors[i]).passCount += 1;
        }
    }

    /// @inheritdoc IPoVRegistry
    function recordFail(bytes32 appId, address attestor) external onlyGate {
        _admitted(appId, attestor).failCount += 1;
    }

    /// @inheritdoc IPoVRegistry
    function recordReversal(bytes32 appId, address attestor) external onlyGate {
        _admitted(appId, attestor).reversalCount += 1;
    }

    // ─── Views ──────────────────────────────────────────────────────────────────

    /// @inheritdoc IPoVRegistry
    function applicationOwner(bytes32 appId) external view returns (address) {
        return _apps[appId].owner;
    }

    /// @inheritdoc IPoVRegistry
    function pendingApplicationOwner(bytes32 appId) external view returns (address) {
        return _pendingAppOwners[appId];
    }

    /// @inheritdoc IPoVRegistry
    function isApplicationActive(bytes32 appId) external view returns (bool) {
        return _apps[appId].active;
    }

    /// @inheritdoc IPoVRegistry
    function isConsumer(bytes32 appId, address consumer) external view returns (bool) {
        return _consumers[appId][consumer];
    }

    /// @inheritdoc IPoVRegistry
    function isFactTypeRegistered(bytes32 factType) external view returns (bool) {
        return _factTypes[factType];
    }

    /// @inheritdoc IPoVRegistry
    /// @dev An unknown schema is returned empty (no required roles, inactive).
    function getSchema(bytes32 appId, bytes32 schemaId) external view returns (PoVTypes.Schema memory) {
        return _schemas[appId][schemaId];
    }

    /// @inheritdoc IPoVRegistry
    /// @dev `status` is NONE when the key is not admitted in this application; `networkSuspended`
    ///      reflects the network-wide flag of the key regardless of admission.
    function getAttestor(bytes32 appId, address attestor) external view returns (PoVTypes.AttestorInfo memory) {
        AttestorRecord storage a = _attestors[appId][attestor];
        return PoVTypes.AttestorInfo({
            orgId: a.orgId,
            status: a.status,
            networkSuspended: _networkSuspended[attestor].suspended,
            admittedAt: a.admittedAt,
            passCount: a.passCount,
            failCount: a.failCount,
            reversalCount: a.reversalCount
        });
    }

    /// @inheritdoc IPoVRegistry
    function hasRole(bytes32 appId, address attestor, bytes32 role) external view returns (bool) {
        return _roles[appId][attestor][role];
    }

    /// @inheritdoc IPoVRegistry
    function claimContext(
        bytes32 appId,
        bytes32 schemaId,
        address consumer
    ) external view returns (bool consumerOk, bool factTypeOk, PoVTypes.Schema memory schema) {
        Application storage app = _apps[appId];
        // Same condition, and the same answer, as isConsumer(appId, consumer) && isApplicationActive(appId).
        if (!app.active || !_consumers[appId][consumer]) return (false, false, schema);
        schema = _schemas[appId][schemaId];
        // Same answer as isFactTypeAllowed(schema.factType, appId) for a global schema.
        factTypeOk = !schema.globalFact || (_factTypes[schema.factType] && _factTypeApps[schema.factType][appId]);
        return (true, factTypeOk, schema);
    }

    /// @inheritdoc IPoVRegistry
    function activeSince(bytes32 appId, address attestor) external view returns (uint64) {
        AttestorRecord storage a = _attestors[appId][attestor];
        if (a.status == PoVTypes.AttestorStatus.NONE) return 0;
        return _later(a.admittedAt, _networkSuspended[attestor].liftedAt);
    }

    /// @inheritdoc IPoVRegistry
    function networkSuspensionLiftedAt(address attestor) external view returns (uint64) {
        return _networkSuspended[attestor].liftedAt;
    }

    /// @inheritdoc IPoVRegistry
    /// @dev Storage read per call: the attestor's two first slots, the network suspension slot,
    ///      the role flag, and (only for a global schema) the fact-type approval slot.
    function attestorContext(
        bytes32 appId,
        address attestor,
        bytes32 role,
        bytes32 sharedFactType
    )
        external
        view
        returns (
            bytes32 orgId,
            PoVTypes.AttestorStatus status,
            bool networkSuspended,
            bool holdsRole,
            bool networkApproved,
            uint64 activeSince_
        )
    {
        AttestorRecord storage a = _attestors[appId][attestor];
        status = a.status;
        // Not admitted: nothing else is read, the gate stops at this answer.
        if (status == PoVTypes.AttestorStatus.NONE) return (bytes32(0), status, false, false, false, 0);
        NetworkSuspension storage ns = _networkSuspended[attestor];
        orgId = a.orgId;
        networkSuspended = ns.suspended;
        holdsRole = _roles[appId][attestor][role];
        activeSince_ = _later(a.admittedAt, ns.liftedAt);
        if (sharedFactType == bytes32(0)) {
            networkApproved = true;
        } else {
            FactTypeApproval storage fa = _factTypeAttestors[sharedFactType][attestor];
            networkApproved = fa.approved;
            // Shared fact: the network's approval has its own period, and the latest start wins.
            activeSince_ = _later(activeSince_, fa.since);
        }
    }

    /// @inheritdoc IPoVRegistry
    function isAttestorActive(bytes32 appId, address attestor) external view returns (bool) {
        return _attestors[appId][attestor].status == PoVTypes.AttestorStatus.ACTIVE
            && !_networkSuspended[attestor].suspended;
    }

    // ─── Internal ───────────────────────────────────────────────────────────────

    function _later(uint64 a, uint64 b) private pure returns (uint64) {
        return a > b ? a : b;
    }

    function _admitted(bytes32 appId, address attestor) private view returns (AttestorRecord storage a) {
        a = _attestors[appId][attestor];
        if (a.status == PoVTypes.AttestorStatus.NONE) revert AttestorNotFound();
    }
}
