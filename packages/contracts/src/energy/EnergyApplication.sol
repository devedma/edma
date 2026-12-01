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

/// @dev The part of the gate, outside IPoVGate, this contract relies on to find the registry.
interface IEnergyGateRegistryView {
    function registry() external view returns (address);
}

/// @title EnergyApplication — verified energy to ETT to certificates (spec §8)
/// @notice See IEnergyApplication. The PoV consumer of the energy stream and the only contract
///         that can make the ledger mint or consume ETT, or the certificate contract mint.
///
///         Trust: the gate, the ledger and the certificate contract are fixed at deployment.
///         The operator registers and (de)activates devices and sets their maximum power; the
///         admin chooses which of the application's PoV schemas is in force and can unpause; a
///         pauser can only stop the stream. None of them can mint: ETT needs a PASS for a
///         device window, a GRO needs a PASS for a registry serial, a CLE needs 100 ETT, and a
///         CLE's registry serial needs a PASS for that token and serial.
///         What the admin and the PoV application owner CAN do together is decide who the
///         attestors are; that is where the trust of this stream sits. A device's maximum power
///         bounds what a compromised meter operator can attest for it.
/// @dev Not upgradeable. The admin role is OpenZeppelin's AccessControlDefaultAdminRules: one
///      admin, handed over in two steps after a delay. State-changing entry points that reach
///      other contracts are guarded against reentrancy, and this contract's own state is written
///      before the ledger or the certificate contract is called. Both calls are atomic with the
///      gate's record: if a mint or a binding reverts, the PASS is undone with it.
contract EnergyApplication is IEnergyApplication, AccessControlDefaultAdminRules, Pausable, ReentrancyGuard {
    // ─── Roles ──────────────────────────────────────────────────────────────────
    /// @notice May register devices, switch them on and off and set their maximum power.
    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");
    /// @notice May pause (not unpause) the asset-creating entry points.
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");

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

    // ─── Errors ─────────────────────────────────────────────────────────────────
    error ZeroAddress();
    error ZeroAppId();
    error ZeroDeviceId();
    error ZeroSchemaId();
    error ZeroKWh();
    error ZeroAmount();
    error ZeroRegistryId();
    error EmptySerial();
    error LedgerUnitMismatch(uint256 ledgerKWhPerUnit);
    error DeviceExists(bytes32 deviceId);
    error DeviceNotFound(bytes32 deviceId);
    error DeviceInactive(bytes32 deviceId);
    error SchemaNotConfigured();
    error SchemaNotActive(bytes32 schemaId);
    error SchemaMismatch(bytes32 schemaId);
    error InvalidWindow(uint64 windowStart, uint64 windowEnd);
    error WindowNotEnded(uint64 windowEnd, uint256 nowTimestamp);
    error WindowTooLong(uint256 windowSeconds, uint256 max);
    /// @dev The window shares at least one second with the minted window `conflictingEntryId`.
    error WindowOverlap(bytes32 deviceId, uint64 windowStart, uint64 windowEnd, uint256 conflictingEntryId);
    /// @dev `prevEntryId` is not the device's window with the greatest start <= the new start.
    error InvalidWindowHint(bytes32 deviceId, uint256 prevEntryId);
    /// @dev More energy than the device's maximum power sustained over the whole window.
    error ReadingAboveCapacity(bytes32 deviceId, uint256 kWh, uint256 maxKWh);
    error KWhNotMultipleOfTen(uint256 kWh);
    error InvalidCount(uint256 count, uint256 max);
    error SerialTooLong(uint256 length, uint256 max);
    error SerialAlreadyUsed(bytes32 registryId, string serial);
    error NotCLE(uint256 tokenId);
    error SerialAlreadyBound(uint256 tokenId);
    error CertificateRetired(uint256 tokenId);
    error GatePassWithoutRecord();
    /// @dev The ledger did not give the entry the id this contract linked into the window list.
    error LedgerOutOfSync(uint256 entryId, uint256 expected);

    // ─── Storage layout ─────────────────────────────────────────────────────────
    /// @dev A Device as stored: four slots. `lastWindowEnd` is not stored; it is the end of the
    ///      window `lastEntryId`.
    struct StoredDevice {
        address producer;
        uint64 firstEntryId;
        bytes32 metadataHash;
        bool active;
        uint32 maxPowerWatts;
        uint64 registeredAt;
        uint64 windowCount;
        uint64 lastEntryId;
        uint256 totalKWh;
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
    ///                     accepted; 0 is allowed
    constructor(
        address gate_,
        address ledger_,
        address certificate_,
        bytes32 appId_,
        address admin,
        uint48 adminDelay
    ) AccessControlDefaultAdminRules(adminDelay, admin) {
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
        uint32 maxPowerWatts
    ) external onlyRole(OPERATOR_ROLE) {
        if (deviceId == bytes32(0)) revert ZeroDeviceId();
        if (producer == address(0)) revert ZeroAddress();
        StoredDevice storage d = _devices[deviceId];
        if (d.producer != address(0)) revert DeviceExists(deviceId);

        d.producer = producer;
        d.metadataHash = metadataHash;
        d.active = true;
        d.maxPowerWatts = maxPowerWatts;
        d.registeredAt = uint64(block.timestamp);
        _deviceIds.push(deviceId);
        _devicesOf[producer].push(deviceId);

        emit DeviceRegistered(deviceId, producer, metadataHash, maxPowerWatts);
    }

    /// @inheritdoc IEnergyApplication
    function setDeviceActive(bytes32 deviceId, bool active) external onlyRole(OPERATOR_ROLE) {
        StoredDevice storage d = _device(deviceId);
        d.active = active;
        emit DeviceActiveSet(deviceId, active);
    }

    /// @inheritdoc IEnergyApplication
    function setDeviceMaxPower(bytes32 deviceId, uint32 maxPowerWatts) external onlyRole(OPERATOR_ROLE) {
        StoredDevice storage d = _device(deviceId);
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
        if (!d.active) revert DeviceInactive(deviceId);
        if (windowEnd <= windowStart) revert InvalidWindow(windowStart, windowEnd);
        uint256 windowSeconds = uint256(windowEnd) - windowStart;
        if (windowSeconds > MAX_WINDOW_SECONDS) revert WindowTooLong(windowSeconds, MAX_WINDOW_SECONDS);
        if (windowEnd > block.timestamp) revert WindowNotEnded(windowEnd, block.timestamp);
        if (kWh == 0) revert ZeroKWh();
        if (kWh % KWH_PER_ETT != 0) revert KWhNotMultipleOfTen(kWh);
        {
            // Energy cannot exceed power x time: kWh * 3,600,000 <= watts * seconds. Written as
            // a division so that no reading, however large, overflows: for whole numbers
            // kWh * c > x is the same as kWh > floor(x / c). (watts * seconds < 2^32 * 2^22.)
            uint256 maxPowerWatts = d.maxPowerWatts;
            if (maxPowerWatts != 0) {
                uint256 maxKWh = (maxPowerWatts * windowSeconds) / WATT_SECONDS_PER_KWH;
                if (kWh > maxKWh) revert ReadingAboveCapacity(deviceId, kWh, maxKWh);
            }
        }
        bytes32 schemaId = meterSchemaId;
        if (schemaId == bytes32(0)) revert SchemaNotConfigured();

        // True interval non-overlap, in any order of submission, checked against the two
        // neighbours the hint names. The one exception is the exact window of an existing
        // entry: it goes on to the gate, whose One-Claim ledger answers FAIL_DUPLICATE (the key
        // of a minted window is claimed for ever), so a duplicate is a recorded verdict, not a
        // revert.
        (uint256 nextEntryId, bool duplicate) = _locate(deviceId, d, windowStart, windowEnd, prevEntryId);

        // The claim is built here. The submitter chooses only the evidence hash, and the
        // attestors signed that too.
        PoVTypes.Result memory result = IPoVGate(gate).verify(
            PoVTypes.Claim({
                appId: appId,
                subject: meterSubjectOf(deviceId, windowStart, windowEnd, kWh),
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
        // Cannot happen while the gate keeps its promise (see above); if it ever did, the revert
        // undoes the record and the ledger would refuse the window anyway.
        if (duplicate) revert WindowOverlap(deviceId, windowStart, windowEnd, prevEntryId);

        // Effects, then the mint. This contract is the ledger's only minter, so the id of the
        // entry about to be created is known; it is checked after the mint.
        address producer = d.producer;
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
        {
            // Reverts with the certificate contract's ERC721NonexistentToken for an unknown token.
            IEnergyCertificate.Certificate memory c = IEnergyCertificate(certificate).getCertificate(tokenId);
            if (c.family != IEnergyCertificate.Family.CLE) revert NotCLE(tokenId);
            if (c.registryId != bytes32(0)) revert SerialAlreadyBound(tokenId);
            if (c.retired) revert CertificateRetired(tokenId);
        }
        // Uniqueness across BOTH families: the certificate contract's serial mapping decides.
        _checkSerial(registryId, serial);
        bytes32 schemaId = serialBindSchemaId;
        if (schemaId == bytes32(0)) revert SchemaNotConfigured();

        PoVTypes.Result memory result = IPoVGate(gate).verify(
            PoVTypes.Claim({
                appId: appId,
                subject: bindSubjectOf(tokenId, registryId, serial),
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

        // The certificate contract checks everything again and writes the serial.
        IEnergyCertificate(certificate).bindSerial(tokenId, registryId, serial, result.recordId);

        emit SerialBound(tokenId, registryId, result.recordId, serial);
        return (true, PoVTypes.Outcome.PASS);
    }

    // ─── Views ──────────────────────────────────────────────────────────────────

    /// @inheritdoc IEnergyApplication
    function getDevice(bytes32 deviceId) external view returns (Device memory d) {
        StoredDevice storage s = _devices[deviceId];
        d.producer = s.producer;
        d.metadataHash = s.metadataHash;
        d.active = s.active;
        d.maxPowerWatts = s.maxPowerWatts;
        d.registeredAt = s.registeredAt;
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
        uint64 windowStart,
        uint64 windowEnd,
        uint256 kWh
    ) public pure returns (bytes32) {
        return keccak256(abi.encode("METER_WINDOW", deviceId, windowStart, windowEnd, kWh));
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
    function carbonFactOf(bytes32 registryId, string calldata serial) public pure returns (bytes32) {
        return keccak256(abi.encode(registryId, keccak256(bytes(serial))));
    }

    /// @inheritdoc IEnergyApplication
    function bindSubjectOf(
        uint256 tokenId,
        bytes32 registryId,
        string calldata serial
    ) public pure returns (bytes32) {
        return keccak256(abi.encode("CLE_BIND", tokenId, registryId, keccak256(bytes(serial))));
    }

    /// @inheritdoc IEnergyApplication
    function bindFactOf(bytes32 registryId, string calldata serial) public pure returns (bytes32) {
        return keccak256(abi.encode(registryId, keccak256(bytes(serial))));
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

    /// @dev Caller errors about a registry serial, checked before anything is consumed or verified.
    function _checkSerial(bytes32 registryId, string calldata serial) private view {
        uint256 length = bytes(serial).length;
        if (length == 0) revert EmptySerial();
        if (length > _maxSerialLength) revert SerialTooLong(length, _maxSerialLength);
        if (IEnergyCertificate(certificate).serialUsed(registryId, serial)) {
            revert SerialAlreadyUsed(registryId, serial);
        }
    }
}
