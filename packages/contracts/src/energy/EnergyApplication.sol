// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {AccessControlDefaultAdminRules} from
    "@openzeppelin/contracts/access/extensions/AccessControlDefaultAdminRules.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {PoVTypes} from "../libraries/PoVTypes.sol";
import {IPoVGate} from "../interfaces/IPoVGate.sol";
import {IPoVRegistry} from "../interfaces/IPoVRegistry.sol";
import {IEnergyLedger} from "../interfaces/IEnergyLedger.sol";
import {IEnergyCertificate} from "../interfaces/IEnergyCertificate.sol";
import {IEnergyApplication} from "../interfaces/IEnergyApplication.sol";
import {EnergySerial} from "./EnergySerial.sol";

/// @dev The part of the gate, outside IPoVGate, this contract relies on to find the registry.
interface IEnergyGateRegistryView {
    function registry() external view returns (address);
}

/// @title EnergyApplication — verified energy to ETT to certificates (spec §8)
/// @notice See IEnergyApplication. The PoV consumer of the energy stream and the only contract
///         that can make the ledger mint or consume ETT, or the certificate contract mint.
///
///         Trust: the gate, the ledger and the certificate contract are fixed at deployment.
///         The operator registers and retires devices and sets their commissioning time and
///         maximum power; the admin chooses which of the application's PoV schemas is in force,
///         which registries and which energy programmes are accepted, and can unpause; a pauser
///         can only stop the stream. None of them can mint: ETT needs a PASS for a device
///         window, a GRO needs a PASS for a registry serial, a CLE needs 100 ETT, and a CLE's
///         registry serial needs a PASS for that token, serial and programme type.
///         What the admin and the PoV application owner CAN do together is decide who the
///         attestors are; that is where the trust of this stream sits. A device's validity
///         interval and maximum power bound what a compromised meter operator can attest for it.
///         The operator is trusted not to register one physical device under two unrelated
///         device files; everything else about a hand-over is enforced here.
/// @dev Not upgradeable. The admin role is OpenZeppelin's AccessControlDefaultAdminRules: one
///      admin, handed over in two steps after a delay, never renounced and never handed to the
///      zero address (both revert with DefaultAdminRequired). State-changing entry points that reach
///      other contracts are guarded against reentrancy (`nonReentrant`). The gate is asked first
///      (its verdict decides whether anything is written); after a PASS this contract writes its
///      own state before it calls the ledger or the certificate contract, with ONE exception:
///      `submitCarbonClaim` stores the GRO's issue data (`carbonIssueOf`) after the mint, because
///      it is keyed by the token id the certificate contract returns. That is safe: every entry
///      point is `nonReentrant`, the certificate contract is fixed at deployment and mints with
///      plain `_mint` (no `onERC721Received` callback, so no code of the recipient runs), and
///      nothing in between reads the data. Both calls are atomic with the gate's record: if a
///      mint or a binding reverts, the PASS is undone with it.
contract EnergyApplication is IEnergyApplication, AccessControlDefaultAdminRules, Pausable, ReentrancyGuard {
    // ─── Roles ──────────────────────────────────────────────────────────────────
    /// @inheritdoc IEnergyApplication
    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");
    /// @inheritdoc IEnergyApplication
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");
    /// @inheritdoc IEnergyApplication
    uint48 public constant MAX_DEFAULT_ADMIN_DELAY = 30 days;

    // ─── Constants ──────────────────────────────────────────────────────────────
    /// @inheritdoc IEnergyApplication
    uint256 public constant KWH_PER_ETT = 10;
    /// @inheritdoc IEnergyApplication
    uint256 public constant ETT_PER_CLE = 100;
    /// @inheritdoc IEnergyApplication
    uint256 public constant MAX_CLE_PER_CALL = 50;
    /// @inheritdoc IEnergyApplication
    uint256 public constant MAX_WINDOW_SECONDS = 31 days;
    /// @inheritdoc IEnergyApplication
    uint256 public constant MAX_VALID_FROM_LEAD = 1 days;
    /// @inheritdoc IEnergyApplication
    uint256 public constant WATT_SECONDS_PER_KWH = 3_600_000;
    /// @inheritdoc IEnergyApplication
    bytes32 public constant METER_WINDOW_FACT_TYPE = keccak256("METER_WINDOW");
    /// @inheritdoc IEnergyApplication
    bytes32 public constant ETT_MINT_PURPOSE = keccak256("ETT_MINT");
    /// @inheritdoc IEnergyApplication
    bytes32 public constant REGISTRY_SERIAL_FACT_TYPE = keccak256("REGISTRY_SERIAL");
    /// @inheritdoc IEnergyApplication
    bytes32 public constant GRO_ISSUE_PURPOSE = keccak256("GRO_ISSUE");
    /// @inheritdoc IEnergyApplication
    bytes32 public constant CLE_BIND_PURPOSE = keccak256("CLE_BIND");
    /// @inheritdoc IEnergyApplication
    bytes32 public constant CLE_MINT_REASON = keccak256("CLE_MINT");

    /// @dev Reason given with FAIL_DUPLICATE when this contract itself recognises the exact
    ///      window of an existing entry.
    string private constant E_WINDOW_ALREADY_MINTED = "E_WINDOW_ALREADY_MINTED";

    // ─── Storage layout ─────────────────────────────────────────────────────────
    /// @dev A Device as stored: seven slots, the last two written only for a hand-over.
    ///      `lastWindowEnd` is not stored (it is the end of the window `lastEntryId`), nor is
    ///      `retired` (validUntil != 0; validFrom is never 0, and validUntil >= validFrom).
    struct StoredDevice {
        address producer;
        uint64 firstEntryId;
        bytes32 metadataHash;
        uint64 maxPowerWatts;
        uint64 registeredAt;
        uint64 validFrom;
        uint64 validUntil;
        uint64 windowCount;
        uint64 lastEntryId;
        uint256 totalKWh;
        bytes32 replaces;
        bytes32 replacedBy;
    }

    // ─── Immutables ─────────────────────────────────────────────────────────────
    /// @inheritdoc IEnergyApplication
    address public immutable gate;
    /// @inheritdoc IEnergyApplication
    address public immutable registry;
    /// @inheritdoc IEnergyApplication
    address public immutable ledger;
    /// @inheritdoc IEnergyApplication
    address public immutable certificate;
    /// @inheritdoc IEnergyApplication
    bytes32 public immutable appId;
    /// @dev Longest registry serial the certificate contract accepts, read once at deployment.
    uint256 private immutable _maxSerialLength;

    // ─── State ──────────────────────────────────────────────────────────────────
    /// @inheritdoc IEnergyApplication
    bytes32 public meterSchemaId;
    /// @inheritdoc IEnergyApplication
    bytes32 public carbonSchemaId;
    /// @inheritdoc IEnergyApplication
    bytes32 public serialBindSchemaId;
    /// @inheritdoc IEnergyApplication
    uint256 public ettConsumedForCLE;
    /// @inheritdoc IEnergyApplication
    mapping(bytes32 registryId => bool) public registryAllowed;
    /// @inheritdoc IEnergyApplication
    mapping(bytes32 registryId => uint8) public registryFormat;
    /// @inheritdoc IEnergyApplication
    mapping(bytes32 registryId => uint256) public registrySerialsUsed;
    /// @inheritdoc IEnergyApplication
    mapping(bytes32 programmeType => bool) public energyProgrammeAllowed;
    /// @inheritdoc IEnergyApplication
    mapping(bytes32 metadataHash => bytes32 deviceId) public deviceOfMetadata;

    mapping(bytes32 deviceId => StoredDevice) private _devices;
    /// @dev The minted windows of each device: a doubly linked list ordered by window start,
    ///      keyed by ledger entry id. One slot per window.
    mapping(bytes32 deviceId => mapping(uint256 entryId => Window)) private _windows;
    bytes32[] private _deviceIds;
    mapping(address producer => bytes32[]) private _devicesOf;
    mapping(uint256 tokenId => CarbonIssue) private _carbonIssues;

    /// @param gate_        PoV gate (must expose `registry()`)
    /// @param ledger_      ETT ledger; must name this contract with `setApplication`
    /// @param certificate_ certificate contract; must name this contract with `setApplication`
    /// @param appId_       PoV application this contract is a consumer of
    /// @param admin        receives DEFAULT_ADMIN_ROLE (non-zero: a zero admin is rejected by
    ///                     AccessControlDefaultAdminRules with AccessControlInvalidDefaultAdmin)
    /// @param adminDelay   seconds a handover of the admin role must wait before it can be
    ///                     accepted; 0 is allowed, at most MAX_DEFAULT_ADMIN_DELAY (30 days)
    constructor(
        address gate_,
        address ledger_,
        address certificate_,
        bytes32 appId_,
        address admin,
        uint48 adminDelay
    ) AccessControlDefaultAdminRules(adminDelay, admin) {
        if (adminDelay > MAX_DEFAULT_ADMIN_DELAY) revert DefaultAdminDelayTooLong(adminDelay, MAX_DEFAULT_ADMIN_DELAY);
        if (gate_ == address(0) || ledger_ == address(0) || certificate_ == address(0)) revert ZeroAddress();
        if (appId_ == bytes32(0)) revert ZeroAppId();

        address registry_ = IEnergyGateRegistryView(gate_).registry();
        if (registry_ == address(0)) revert ZeroAddress();
        // This contract divides by its own constant; the ledger must agree on the unit.
        uint256 ledgerUnit = IEnergyLedger(ledger_).KWH_PER_UNIT();
        if (ledgerUnit != KWH_PER_ETT) revert LedgerUnitMismatch(ledgerUnit);

        gate = gate_;
        registry = registry_;
        ledger = ledger_;
        certificate = certificate_;
        appId = appId_;
        _maxSerialLength = IEnergyCertificate(certificate_).MAX_SERIAL_LENGTH();
    }

    // ─── Admin ──────────────────────────────────────────────────────────────────

    /// @inheritdoc IEnergyApplication
    function setMeterSchema(bytes32 schemaId) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _checkSchema(schemaId, METER_WINDOW_FACT_TYPE, ETT_MINT_PURPOSE);
        meterSchemaId = schemaId;
        emit MeterSchemaSet(schemaId);
    }

    /// @inheritdoc IEnergyApplication
    function setCarbonSchema(bytes32 schemaId) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _checkSchema(schemaId, REGISTRY_SERIAL_FACT_TYPE, GRO_ISSUE_PURPOSE);
        carbonSchemaId = schemaId;
        emit CarbonSchemaSet(schemaId);
    }

    /// @inheritdoc IEnergyApplication
    function setSerialBindSchema(bytes32 schemaId) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _checkSchema(schemaId, REGISTRY_SERIAL_FACT_TYPE, CLE_BIND_PURPOSE);
        serialBindSchemaId = schemaId;
        emit SerialBindSchemaSet(schemaId);
    }

    /// @inheritdoc IEnergyApplication
    function setRegistryAllowed(bytes32 registryId, bool allowed) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (registryId == bytes32(0)) revert ZeroRegistryId();
        registryAllowed[registryId] = allowed;
        emit RegistryAllowedSet(registryId, allowed);
    }

    /// @inheritdoc IEnergyApplication
    function setRegistryFormat(bytes32 registryId, uint8 fieldCount) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (registryId == bytes32(0)) revert ZeroRegistryId();
        // Keys and facts already written under the old format would not match the new one.
        if (registrySerialsUsed[registryId] != 0) revert RegistryFormatLocked(registryId);
        // n fields need n - 1 hyphens between n non-empty fields: at least 2n - 1 bytes. A format
        // no serial of at most `_maxSerialLength` bytes can fit would block the registry.
        uint256 maxFieldCount = (_maxSerialLength + 1) / 2;
        if (fieldCount > maxFieldCount) revert RegistryFormatUnsatisfiable(fieldCount, maxFieldCount);
        registryFormat[registryId] = fieldCount;
        emit RegistryFormatSet(registryId, fieldCount);
    }

    /// @inheritdoc IEnergyApplication
    function setEnergyProgramme(bytes32 programmeType, bool allowed) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (programmeType == bytes32(0)) revert ZeroProgrammeType();
        energyProgrammeAllowed[programmeType] = allowed;
        emit EnergyProgrammeSet(programmeType, allowed);
    }

    /// @notice The default admin role cannot be renounced; every other role can.
    /// @dev Without this, AccessControlDefaultAdminRules lets the admin renounce in two steps
    ///      (begin a transfer to the zero address, wait, renounce), which would leave the
    ///      contract unable to change a schema or unpause, for ever.
    function renounceRole(bytes32 role, address account) public override {
        if (role == DEFAULT_ADMIN_ROLE) revert DefaultAdminRequired();
        super.renounceRole(role, account);
    }

    /// @dev Bounds every delay scheduled with `changeDefaultAdminDelay`: above
    ///      MAX_DEFAULT_ADMIN_DELAY a hand-over could never complete and the role would be frozen
    ///      with its holder. Checked here, inside the public function's `onlyRole`, so a caller
    ///      without the role gets the access error whatever delay it asks for.
    function _changeDefaultAdminDelay(uint48 newDelay) internal override {
        if (newDelay > MAX_DEFAULT_ADMIN_DELAY) revert DefaultAdminDelayTooLong(newDelay, MAX_DEFAULT_ADMIN_DELAY);
        super._changeDefaultAdminDelay(newDelay);
    }

    /// @dev A hand-over of the default admin role must name a successor.
    function _beginDefaultAdminTransfer(address newAdmin) internal override {
        if (newAdmin == address(0)) revert DefaultAdminRequired();
        super._beginDefaultAdminTransfer(newAdmin);
    }

    /// @inheritdoc IEnergyApplication
    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    /// @inheritdoc IEnergyApplication
    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    // ─── Operator ───────────────────────────────────────────────────────────────

    /// @inheritdoc IEnergyApplication
    function registerDevice(
        bytes32 deviceId,
        address producer,
        bytes32 metadataHash,
        uint64 maxPowerWatts,
        uint64 validFrom,
        bytes32 replaces
    ) external onlyRole(OPERATOR_ROLE) {
        if (deviceId == bytes32(0)) revert ZeroDeviceId();
        if (producer == address(0)) revert ZeroAddress();
        if (metadataHash == bytes32(0)) revert ZeroMetadataHash();
        if (maxPowerWatts == 0) revert ZeroMaxPower();
        if (validFrom == 0) revert ZeroValidFrom();
        if (validFrom > block.timestamp + MAX_VALID_FROM_LEAD) {
            revert ValidFromTooLate(validFrom, block.timestamp + MAX_VALID_FROM_LEAD);
        }
        StoredDevice storage d = _devices[deviceId];
        if (d.producer != address(0)) revert DeviceExists(deviceId);

        // The device file identifies the physical device. It cannot be carried by two devices
        // in service; registering the file of a retired device again IS a hand-over from that
        // device, declared or not, and follows the same rules.
        bytes32 lastCarrier = deviceOfMetadata[metadataHash];
        if (lastCarrier != bytes32(0)) {
            if (_devices[lastCarrier].validUntil == 0) revert MetadataInUse(metadataHash, lastCarrier);
            if (replaces == bytes32(0)) replaces = lastCarrier;
            else if (replaces != lastCarrier) revert ReplacesMismatch(replaces, lastCarrier);
        }
        // A hand-over: the predecessor is retired, has no other successor, and its validity
        // ended before this device's begins. One successor per device: the devices that stand
        // for one physical device form a chain whose intervals never share a second.
        if (replaces != bytes32(0)) {
            StoredDevice storage old = _device(replaces);
            uint64 oldValidUntil = old.validUntil;
            if (oldValidUntil == 0) revert ReplacedDeviceNotRetired(replaces);
            if (old.replacedBy != bytes32(0)) revert DeviceAlreadyReplaced(replaces, old.replacedBy);
            if (validFrom < oldValidUntil) revert ValidFromBeforePredecessorEnd(replaces, validFrom, oldValidUntil);
            old.replacedBy = deviceId;
            d.replaces = replaces;
        }

        d.producer = producer;
        d.metadataHash = metadataHash;
        d.maxPowerWatts = maxPowerWatts;
        d.registeredAt = uint64(block.timestamp);
        d.validFrom = validFrom;
        deviceOfMetadata[metadataHash] = deviceId;
        _deviceIds.push(deviceId);
        _devicesOf[producer].push(deviceId);

        emit DeviceRegistered(deviceId, producer, replaces, metadataHash, maxPowerWatts, validFrom);
    }

    /// @inheritdoc IEnergyApplication
    function retireDevice(bytes32 deviceId, uint64 validUntil) external onlyRole(OPERATOR_ROLE) {
        StoredDevice storage d = _device(deviceId);
        if (d.validUntil != 0) revert DeviceIsRetired(deviceId);
        uint256 validFrom = d.validFrom;
        // Every minted window stays inside the interval; the interval does not reach into the
        // future (but a device with a future validFrom can be retired with an empty one).
        uint256 earliest = _windows[deviceId][d.lastEntryId].windowEnd;
        if (earliest < validFrom) earliest = validFrom;
        uint256 latest = block.timestamp < validFrom ? validFrom : block.timestamp;
        if (validUntil < earliest || validUntil > latest) {
            revert InvalidValidUntil(deviceId, validUntil, earliest, latest);
        }
        d.validUntil = validUntil;
        emit DeviceRetired(deviceId, validUntil);
    }

    /// @inheritdoc IEnergyApplication
    function setDeviceMaxPower(bytes32 deviceId, uint64 maxPowerWatts) external onlyRole(OPERATOR_ROLE) {
        StoredDevice storage d = _device(deviceId);
        if (d.validUntil != 0) revert DeviceIsRetired(deviceId);
        if (maxPowerWatts == 0) revert ZeroMaxPower();
        d.maxPowerWatts = maxPowerWatts;
        emit DeviceMaxPowerSet(deviceId, maxPowerWatts);
    }

    // ─── Anyone ─────────────────────────────────────────────────────────────────

    /// @inheritdoc IEnergyApplication
    function submitMeterWindow(
        bytes32 deviceId,
        uint64 windowStart,
        uint64 windowEnd,
        uint256 kWh,
        uint256 prevEntryId,
        bytes32 povHash,
        PoVTypes.Attestation[] calldata attestations
    ) external nonReentrant whenNotPaused returns (bool minted, PoVTypes.Outcome outcome, uint256 entryId) {
        StoredDevice storage d = _device(deviceId);
        if (windowEnd <= windowStart) revert InvalidWindow(windowStart, windowEnd);
        uint256 windowSeconds = uint256(windowEnd) - windowStart;
        if (windowSeconds > MAX_WINDOW_SECONDS) revert WindowTooLong(windowSeconds, MAX_WINDOW_SECONDS);
        if (windowEnd > block.timestamp) revert WindowNotEnded(windowEnd, block.timestamp);
        {
            // The window lies inside the device's validity interval: not before it was
            // commissioned and, once it is retired, not after it went out of service.
            uint64 validFrom = d.validFrom;
            if (windowStart < validFrom) revert WindowBeforeValidFrom(deviceId, windowStart, validFrom);
            uint64 validUntil = d.validUntil;
            if (validUntil != 0 && windowEnd > validUntil) {
                revert WindowAfterValidUntil(deviceId, windowEnd, validUntil);
            }
        }
        if (kWh == 0) revert ZeroKWh();
        if (kWh % KWH_PER_ETT != 0) revert KWhNotMultipleOfTen(kWh);
        {
            // Energy cannot exceed power x time: kWh * 3,600,000 <= watts * seconds. Written as
            // a division so that no reading, however large, overflows: for whole numbers
            // kWh * c > x is the same as kWh > floor(x / c). (watts * seconds < 2^64 * 2^22.)
            uint256 maxKWh = (uint256(d.maxPowerWatts) * windowSeconds) / WATT_SECONDS_PER_KWH;
            if (kWh > maxKWh) revert ReadingAboveCapacity(deviceId, kWh, maxKWh);
        }
        bytes32 schemaId = meterSchemaId;
        if (schemaId == bytes32(0)) revert SchemaNotConfigured();

        // True interval non-overlap, in any order of submission, checked against the two
        // neighbours the hint names.
        (uint256 nextEntryId, bool duplicate) = _locate(deviceId, d, windowStart, windowEnd, prevEntryId);
        if (duplicate) {
            // The exact window of an existing entry. It is a recorded verdict, not a revert, and
            // it is given here: the window list already knows the answer, and asking the gate
            // would let anyone replay the calldata of a successful mint (whose attestations
            // have since gone stale) to make the gate count failures against honest attestors.
            emit MeterWindowRejected(
                deviceId, windowStart, windowEnd, kWh, PoVTypes.Outcome.FAIL_DUPLICATE, E_WINDOW_ALREADY_MINTED
            );
            return (false, PoVTypes.Outcome.FAIL_DUPLICATE, 0);
        }

        // The claim is built here. The submitter chooses only the evidence hash, and the
        // attestors signed that too. The producer in the subject is the one this contract has
        // on record for the device: the attestors signed who receives the units.
        address producer = d.producer;
        PoVTypes.Result memory result = IPoVGate(gate).verify(
            PoVTypes.Claim({
                appId: appId,
                subject: meterSubjectOf(deviceId, producer, windowStart, windowEnd, kWh),
                schemaId: schemaId,
                povHash: povHash,
                factHash: meterFactOf(deviceId, windowStart, windowEnd)
            }),
            attestations
        );
        if (result.outcome != PoVTypes.Outcome.PASS) {
            emit MeterWindowRejected(deviceId, windowStart, windowEnd, kWh, result.outcome, result.reason);
            return (false, result.outcome, 0);
        }
        if (result.recordId == bytes32(0)) revert GatePassWithoutRecord();

        // Effects, then the mint. This contract is the ledger's only minter, so the id of the
        // entry about to be created is known; it is checked after the mint.
        uint256 expectedEntryId = IEnergyLedger(ledger).entryCount() + 1;
        _link(deviceId, d, expectedEntryId, windowStart, windowEnd, prevEntryId, nextEntryId);
        d.windowCount += 1;
        d.totalKWh += kWh;

        entryId = IEnergyLedger(ledger).mint(producer, deviceId, windowStart, windowEnd, kWh, result.recordId);
        if (entryId != expectedEntryId) revert LedgerOutOfSync(entryId, expectedEntryId);

        emit MeterWindowMinted(
            deviceId, producer, entryId, windowStart, windowEnd, kWh, kWh / KWH_PER_ETT, result.recordId
        );
        return (true, PoVTypes.Outcome.PASS, entryId);
    }

    /// @inheritdoc IEnergyApplication
    function submitCarbonClaim(
        address beneficiary,
        uint256 tCO2Amount,
        bytes32 programmeType,
        bytes32 registryId,
        string calldata serial,
        bytes32 projectId,
        uint32 vintage,
        bytes32 povHash,
        PoVTypes.Attestation[] calldata attestations
    ) external nonReentrant whenNotPaused returns (bool issued, PoVTypes.Outcome outcome, uint256 tokenId) {
        if (beneficiary == address(0)) revert ZeroAddress();
        if (tCO2Amount == 0) revert ZeroAmount();
        if (registryId == bytes32(0)) revert ZeroRegistryId();
        _checkSerial(registryId, serial);
        // `programmeType` is not checked against the energy-programme allow-list (that list is
        // for labels a producer declares on a CLE): a GRO's label is attested, it is part of the
        // signed subject below (IEnergyApplication.submitCarbonClaim, spec §8.3).
        bytes32 schemaId = carbonSchemaId;
        if (schemaId == bytes32(0)) revert SchemaNotConfigured();

        PoVTypes.Result memory result = IPoVGate(gate).verify(
            PoVTypes.Claim({
                appId: appId,
                subject: carbonSubjectOf(
                    projectId, vintage, registryId, serial, tCO2Amount, beneficiary, programmeType
                ),
                schemaId: schemaId,
                povHash: povHash,
                factHash: carbonFactOf(registryId, serial)
            }),
            attestations
        );
        if (result.outcome != PoVTypes.Outcome.PASS) {
            emit CarbonClaimRejected(
                registryId, keccak256(bytes(serial)), beneficiary, tCO2Amount, result.outcome, result.reason
            );
            return (false, result.outcome, 0);
        }
        if (result.recordId == bytes32(0)) revert GatePassWithoutRecord();

        // Effects before the mint; the issue data needs the token id, so it follows the mint
        // (see the contract's @dev: nonReentrant, and `_mint` makes no callback).
        registrySerialsUsed[registryId] += 1;
        tokenId = IEnergyCertificate(certificate).mint(
            beneficiary,
            IEnergyCertificate.MintParams({
                family: IEnergyCertificate.Family.GRO,
                quantity: tCO2Amount,
                programmeType: programmeType,
                registryId: registryId,
                serial: serial,
                recordId: result.recordId,
                sourceConsumptionId: 0
            })
        );
        _carbonIssues[tokenId] = CarbonIssue({
            projectId: projectId,
            vintage: vintage,
            povHash: povHash,
            recordId: result.recordId,
            beneficiary: beneficiary
        });

        emit CarbonCertificateIssued(
            tokenId, beneficiary, result.recordId, tCO2Amount, programmeType, registryId, serial, projectId, vintage
        );
        return (true, PoVTypes.Outcome.PASS, tokenId);
    }

    // ─── Producer ───────────────────────────────────────────────────────────────

    /// @inheritdoc IEnergyApplication
    function mintCLE(
        uint256 count,
        bytes32 programmeType
    ) external nonReentrant whenNotPaused returns (uint256 firstTokenId, uint256 consumptionId) {
        if (count == 0 || count > MAX_CLE_PER_CALL) revert InvalidCount(count, MAX_CLE_PER_CALL);
        // Zero is "unlabelled". Any other label must be an energy programme the admin listed:
        // not a carbon programme, not an invented one.
        if (programmeType != bytes32(0) && !energyProgrammeAllowed[programmeType]) {
            revert ProgrammeNotAllowed(programmeType);
        }

        // Consume first: the ledger reverts if the caller holds fewer than 100 * count units.
        uint256 units = ETT_PER_CLE * count;
        ettConsumedForCLE += units;
        consumptionId = IEnergyLedger(ledger).consume(msg.sender, units, CLE_MINT_REASON);

        // No registry reference: a CLE gets its serial only through `bindSerial`.
        for (uint256 i = 0; i < count; ++i) {
            uint256 tokenId = IEnergyCertificate(certificate).mint(
                msg.sender,
                IEnergyCertificate.MintParams({
                    family: IEnergyCertificate.Family.CLE,
                    quantity: ETT_PER_CLE,
                    programmeType: programmeType,
                    registryId: bytes32(0),
                    serial: "",
                    recordId: bytes32(0),
                    sourceConsumptionId: consumptionId
                })
            );
            if (i == 0) firstTokenId = tokenId;
        }

        emit CLEMinted(msg.sender, consumptionId, firstTokenId, count, units, programmeType);
    }

    // ─── Anyone: serial binding ─────────────────────────────────────────────────

    /// @inheritdoc IEnergyApplication
    function bindSerial(
        uint256 tokenId,
        bytes32 registryId,
        string calldata serial,
        bytes32 povHash,
        PoVTypes.Attestation[] calldata attestations
    ) external nonReentrant whenNotPaused returns (bool bound, PoVTypes.Outcome outcome) {
        if (registryId == bytes32(0)) revert ZeroRegistryId();
        bytes32 programmeType;
        {
            // Reverts with the certificate contract's ERC721NonexistentToken for an unknown token.
            IEnergyCertificate.Certificate memory c = IEnergyCertificate(certificate).getCertificate(tokenId);
            if (c.family != IEnergyCertificate.Family.CLE) revert NotCLE(tokenId);
            if (c.registryId != bytes32(0)) revert SerialAlreadyBound(tokenId);
            if (c.retired) revert CertificateIsRetired(tokenId);
            // The label the certificate carries goes into the claim: the registry attestor
            // signs it, so a serial of another programme cannot be bound to this certificate.
            programmeType = c.programmeType;
        }
        // Uniqueness across BOTH families: the certificate contract's serial mapping decides.
        _checkSerial(registryId, serial);
        bytes32 schemaId = serialBindSchemaId;
        if (schemaId == bytes32(0)) revert SchemaNotConfigured();

        PoVTypes.Result memory result = IPoVGate(gate).verify(
            PoVTypes.Claim({
                appId: appId,
                subject: bindSubjectOf(tokenId, registryId, serial, programmeType),
                schemaId: schemaId,
                povHash: povHash,
                factHash: bindFactOf(registryId, serial)
            }),
            attestations
        );
        if (result.outcome != PoVTypes.Outcome.PASS) {
            emit SerialBindRejected(tokenId, registryId, keccak256(bytes(serial)), result.outcome, result.reason);
            return (false, result.outcome);
        }
        if (result.recordId == bytes32(0)) revert GatePassWithoutRecord();

        // Effect first, then the certificate contract, which checks everything again and writes
        // the serial (a revert there undoes this count with the PASS).
        registrySerialsUsed[registryId] += 1;
        IEnergyCertificate(certificate).bindSerial(tokenId, registryId, serial, result.recordId);

        emit CLESerialBound(tokenId, registryId, result.recordId, programmeType, serial);
        return (true, PoVTypes.Outcome.PASS);
    }

    // ─── Views ──────────────────────────────────────────────────────────────────

    /// @inheritdoc IEnergyApplication
    function getDevice(bytes32 deviceId) external view returns (Device memory d) {
        StoredDevice storage s = _devices[deviceId];
        d.producer = s.producer;
        d.metadataHash = s.metadataHash;
        d.retired = s.validUntil != 0;
        d.maxPowerWatts = s.maxPowerWatts;
        d.registeredAt = s.registeredAt;
        d.validFrom = s.validFrom;
        d.validUntil = s.validUntil;
        d.replaces = s.replaces;
        d.replacedBy = s.replacedBy;
        d.firstEntryId = s.firstEntryId;
        d.lastEntryId = s.lastEntryId;
        d.lastWindowEnd = _windows[deviceId][s.lastEntryId].windowEnd;
        d.windowCount = s.windowCount;
        d.totalKWh = s.totalKWh;
    }

    /// @inheritdoc IEnergyApplication
    function getWindow(bytes32 deviceId, uint256 entryId) external view returns (Window memory) {
        return _windows[deviceId][entryId];
    }

    /// @inheritdoc IEnergyApplication
    /// @dev Unbounded loop: off-chain use only.
    function findWindowHint(bytes32 deviceId, uint64 windowStart) external view returns (uint256 prevEntryId) {
        mapping(uint256 => Window) storage nodes = _windows[deviceId];
        prevEntryId = _devices[deviceId].lastEntryId;
        while (prevEntryId != 0) {
            Window storage w = nodes[prevEntryId];
            if (w.windowStart <= windowStart) break;
            prevEntryId = w.prevEntryId;
        }
    }

    /// @inheritdoc IEnergyApplication
    function deviceCount() external view returns (uint256) {
        return _deviceIds.length;
    }

    /// @inheritdoc IEnergyApplication
    function deviceIdAt(uint256 index) external view returns (bytes32) {
        return _deviceIds[index];
    }

    /// @inheritdoc IEnergyApplication
    function deviceCountOf(address producer) external view returns (uint256) {
        return _devicesOf[producer].length;
    }

    /// @inheritdoc IEnergyApplication
    function deviceOfProducerAt(address producer, uint256 index) external view returns (bytes32) {
        return _devicesOf[producer][index];
    }

    /// @inheritdoc IEnergyApplication
    function getCarbonIssue(uint256 tokenId) external view returns (CarbonIssue memory) {
        return _carbonIssues[tokenId];
    }

    /// @inheritdoc IEnergyApplication
    function meterSubjectOf(
        bytes32 deviceId,
        address producer,
        uint64 windowStart,
        uint64 windowEnd,
        uint256 kWh
    ) public pure returns (bytes32) {
        return keccak256(abi.encode("METER_WINDOW", deviceId, producer, windowStart, windowEnd, kWh));
    }

    /// @inheritdoc IEnergyApplication
    function meterFactOf(bytes32 deviceId, uint64 windowStart, uint64 windowEnd) public pure returns (bytes32) {
        return keccak256(abi.encode(deviceId, windowStart, windowEnd));
    }

    /// @inheritdoc IEnergyApplication
    function carbonSubjectOf(
        bytes32 projectId,
        uint32 vintage,
        bytes32 registryId,
        string calldata serial,
        uint256 tCO2Amount,
        address beneficiary,
        bytes32 programmeType
    ) public pure returns (bytes32) {
        return keccak256(
            abi.encode(
                "CARBON",
                projectId,
                vintage,
                registryId,
                keccak256(bytes(serial)),
                tCO2Amount,
                beneficiary,
                programmeType
            )
        );
    }

    /// @inheritdoc IEnergyApplication
    function carbonFactOf(bytes32 registryId, string calldata serial) public view returns (bytes32) {
        return keccak256(abi.encode(registryId, EnergySerial.keyHashFor(bytes(serial), registryFormat[registryId])));
    }

    /// @inheritdoc IEnergyApplication
    function bindSubjectOf(
        uint256 tokenId,
        bytes32 registryId,
        string calldata serial,
        bytes32 programmeType
    ) public pure returns (bytes32) {
        return keccak256(abi.encode("CLE_BIND", tokenId, registryId, keccak256(bytes(serial)), programmeType));
    }

    /// @inheritdoc IEnergyApplication
    function bindFactOf(bytes32 registryId, string calldata serial) public view returns (bytes32) {
        return keccak256(abi.encode(registryId, EnergySerial.keyHashFor(bytes(serial), registryFormat[registryId])));
    }

    // ─── Internal ───────────────────────────────────────────────────────────────

    function _device(bytes32 deviceId) private view returns (StoredDevice storage d) {
        d = _devices[deviceId];
        if (d.producer == address(0)) revert DeviceNotFound(deviceId);
    }

    /// @dev Check the hint and the overlap rule for a new window [windowStart, windowEnd), reading
    ///      at most two list nodes.
    ///      The hint is right exactly when `prevEntryId` starts at or before the new window and
    ///      the node after it (the device's first node when the hint is 0) starts after it;
    ///      starts are strictly increasing along the list, so there is one such position.
    ///      With the right hint the new window can only collide with those two neighbours.
    ///      The exact window of `prevEntryId` is reported as a duplicate, not as an overlap.
    /// @return nextEntryId the node the new window goes in front of (0: it becomes the last)
    /// @return duplicate   the new window is exactly the window of `prevEntryId`
    function _locate(
        bytes32 deviceId,
        StoredDevice storage d,
        uint64 windowStart,
        uint64 windowEnd,
        uint256 prevEntryId
    ) private view returns (uint256 nextEntryId, bool duplicate) {
        mapping(uint256 => Window) storage nodes = _windows[deviceId];
        uint256 conflict;
        if (prevEntryId == 0) {
            nextEntryId = d.firstEntryId;
        } else {
            Window storage p = nodes[prevEntryId];
            uint64 prevStart = p.windowStart;
            uint64 prevEnd = p.windowEnd;
            // windowEnd is never 0 for a stored window: an entry of another device, or an id
            // that does not exist, is not a node of this list.
            if (prevEnd == 0 || prevStart > windowStart) revert InvalidWindowHint(deviceId, prevEntryId);
            nextEntryId = p.nextEntryId;
            if (prevEnd > windowStart) {
                if (prevStart == windowStart && prevEnd == windowEnd) duplicate = true;
                else conflict = prevEntryId;
            }
        }
        if (nextEntryId != 0) {
            uint64 nextStart = nodes[nextEntryId].windowStart;
            if (nextStart <= windowStart) revert InvalidWindowHint(deviceId, prevEntryId);
            if (conflict == 0 && nextStart < windowEnd) conflict = nextEntryId;
        }
        if (conflict != 0) revert WindowOverlap(deviceId, windowStart, windowEnd, conflict);
    }

    /// @dev Insert the window of `entryId` between `prevEntryId` and `nextEntryId` (0 = none).
    ///      Entry ids are a counter of the ledger and stay far below 2^64.
    function _link(
        bytes32 deviceId,
        StoredDevice storage d,
        uint256 entryId,
        uint64 windowStart,
        uint64 windowEnd,
        uint256 prevEntryId,
        uint256 nextEntryId
    ) private {
        mapping(uint256 => Window) storage nodes = _windows[deviceId];
        nodes[entryId] = Window({
            windowStart: windowStart,
            windowEnd: windowEnd,
            prevEntryId: uint64(prevEntryId),
            nextEntryId: uint64(nextEntryId)
        });
        if (prevEntryId == 0) d.firstEntryId = uint64(entryId);
        else nodes[prevEntryId].nextEntryId = uint64(entryId);
        if (nextEntryId == 0) d.lastEntryId = uint64(entryId);
        else nodes[nextEntryId].prevEntryId = uint64(entryId);
    }

    /// @dev A schema this contract will use must be active, global and of the expected fact type
    ///      and purpose: together these fix the uniqueness key, so a change of schema can never
    ///      open a second key space for the same window or serial.
    function _checkSchema(bytes32 schemaId, bytes32 factType, bytes32 purpose) private view {
        if (schemaId == bytes32(0)) revert ZeroSchemaId();
        PoVTypes.Schema memory s = IPoVRegistry(registry).getSchema(appId, schemaId);
        if (!s.active) revert SchemaNotActive(schemaId);
        if (!s.globalFact || s.factType != factType || s.purpose != purpose) revert SchemaMismatch(schemaId);
    }

    /// @dev Caller errors about a registry serial, checked before anything is consumed or
    ///      verified: the registry is one the admin accepts, the serial is in canonical form
    ///      (so case, whitespace or punctuation cannot make a second key for one serial), it fits
    ///      the registry's format (`registryFormat`), and no certificate of either family holds
    ///      its key (free format: under any hyphenation; fixed format: as spelled). Overlapping
    ///      serial RANGES are not detected here: that is the registry attestor's duty (see
    ///      EnergySerial).
    function _checkSerial(bytes32 registryId, string calldata serial) private view {
        if (!registryAllowed[registryId]) revert RegistryNotAllowed(registryId);
        uint256 length = bytes(serial).length;
        if (length == 0) revert EmptySerial();
        if (length > _maxSerialLength) revert SerialTooLong(length, _maxSerialLength);
        if (!EnergySerial.isCanonical(bytes(serial))) revert SerialNotCanonical();
        uint8 format = registryFormat[registryId];
        if (!EnergySerial.fitsFormat(bytes(serial), format)) revert SerialFormatMismatch(registryId, format);
        uint256 holder = IEnergyCertificate(certificate).tokenOfSerial(registryId, serial);
        if (holder != 0) revert SerialAlreadyUsed(registryId, serial, holder);
    }
}
