// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {IEnergyLedger} from "../interfaces/IEnergyLedger.sol";

/// @title EnergyLedger — the ETT ledger (spec §8, B-2…B-4)
/// @notice See IEnergyLedger. Balances of non-transferable energy units, one unit per 10 kWh.
///         This is deliberately NOT an ERC-20: it has no transfer, approve or allowance, so a
///         unit can never leave the producer it was minted to except by being consumed.
///
///         Trust: the admin's only power is to name the energy application, once. After that
///         nobody, the admin included, can mint, consume or re-point the ledger.
/// @dev Not upgradeable. Makes no external calls, so it has no reentrancy surface.
contract EnergyLedger is IEnergyLedger {
    // ─── Errors ─────────────────────────────────────────────────────────────────
    error ZeroAddress();
    error NotAdmin(address caller);
    error NotApplication(address caller);
    error ApplicationAlreadySet();
    error ZeroDeviceId();
    error ZeroRecordId();
    error ZeroReason();
    error ZeroUnits();
    error InvalidWindow(uint64 windowStart, uint64 windowEnd);
    error InvalidKWh(uint256 kWh);
    error WindowAlreadyMinted(bytes32 deviceId, uint64 windowStart, uint64 windowEnd, uint256 entryId);
    error RecordAlreadyUsed(bytes32 recordId, uint256 entryId);
    error InsufficientBalance(address producer, uint256 available, uint256 required);

    // ─── Storage layout ─────────────────────────────────────────────────────────
    /// @dev An Entry as stored: four slots. The id is the mapping key and the units are
    ///      kWh / 10, so neither is stored.
    struct StoredEntry {
        bytes32 deviceId;
        bytes32 recordId;
        address producer;
        uint64 windowStart;
        uint64 windowEnd;
        uint64 mintedAt;
        uint128 kWh;
    }

    /// @dev A Consumption as stored: three slots. The id is the mapping key.
    struct StoredConsumption {
        address producer;
        uint64 consumedAt;
        uint256 units;
        bytes32 reason;
    }

    // ─── Constants and immutables ───────────────────────────────────────────────
    /// @inheritdoc IEnergyLedger
    uint256 public constant KWH_PER_UNIT = 10;
    /// @inheritdoc IEnergyLedger
    address public immutable admin;

    // ─── State ──────────────────────────────────────────────────────────────────
    /// @inheritdoc IEnergyLedger
    address public application;
    /// @inheritdoc IEnergyLedger
    uint256 public totalMinted;
    /// @inheritdoc IEnergyLedger
    uint256 public totalConsumed;
    /// @inheritdoc IEnergyLedger
    uint256 public entryCount;
    /// @inheritdoc IEnergyLedger
    uint256 public consumptionCount;

    mapping(address producer => uint256) private _balances;
    mapping(address producer => uint256) private _minted;
    mapping(address producer => uint256) private _consumed;
    mapping(uint256 entryId => StoredEntry) private _entries;
    mapping(uint256 consumptionId => StoredConsumption) private _consumptions;
    mapping(bytes32 windowKey => uint256 entryId) private _entryOfWindow;
    mapping(bytes32 recordId => uint256 entryId) private _entryOfRecord;

    modifier onlyApplication() {
        if (msg.sender != application) revert NotApplication(msg.sender);
        _;
    }

    /// @param admin_ May call `setApplication` once; has no other power. Non-zero.
    constructor(address admin_) {
        if (admin_ == address(0)) revert ZeroAddress();
        admin = admin_;
    }

    // ─── Admin ──────────────────────────────────────────────────────────────────

    /// @inheritdoc IEnergyLedger
    function setApplication(address application_) external {
        if (msg.sender != admin) revert NotAdmin(msg.sender);
        if (application != address(0)) revert ApplicationAlreadySet();
        if (application_ == address(0)) revert ZeroAddress();
        application = application_;
        emit ApplicationSet(application_);
    }

    // ─── Energy application only ────────────────────────────────────────────────

    /// @inheritdoc IEnergyLedger
    function mint(
        address producer,
        bytes32 deviceId,
        uint64 windowStart,
        uint64 windowEnd,
        uint256 kWh,
        bytes32 recordId
    ) external onlyApplication returns (uint256 entryId) {
        if (producer == address(0)) revert ZeroAddress();
        if (deviceId == bytes32(0)) revert ZeroDeviceId();
        if (recordId == bytes32(0)) revert ZeroRecordId();
        if (windowEnd <= windowStart) revert InvalidWindow(windowStart, windowEnd);
        if (kWh == 0 || kWh % KWH_PER_UNIT != 0 || kWh > type(uint128).max) revert InvalidKWh(kWh);

        bytes32 key = windowKey(deviceId, windowStart, windowEnd);
        uint256 existing = _entryOfWindow[key];
        if (existing != 0) revert WindowAlreadyMinted(deviceId, windowStart, windowEnd, existing);
        existing = _entryOfRecord[recordId];
        if (existing != 0) revert RecordAlreadyUsed(recordId, existing);

        uint256 units = kWh / KWH_PER_UNIT;
        entryId = ++entryCount;
        _entries[entryId] = StoredEntry({
            deviceId: deviceId,
            recordId: recordId,
            producer: producer,
            windowStart: windowStart,
            windowEnd: windowEnd,
            mintedAt: uint64(block.timestamp),
            kWh: uint128(kWh)
        });
        _entryOfWindow[key] = entryId;
        _entryOfRecord[recordId] = entryId;

        _balances[producer] += units;
        _minted[producer] += units;
        totalMinted += units;

        emit ETTMinted(entryId, deviceId, producer, windowStart, windowEnd, kWh, units, recordId);
    }

    /// @inheritdoc IEnergyLedger
    function consume(
        address producer,
        uint256 units,
        bytes32 reason
    ) external onlyApplication returns (uint256 consumptionId) {
        if (units == 0) revert ZeroUnits();
        if (reason == bytes32(0)) revert ZeroReason();
        uint256 available = _balances[producer];
        if (available < units) revert InsufficientBalance(producer, available, units);

        unchecked {
            _balances[producer] = available - units;
        }
        _consumed[producer] += units;
        totalConsumed += units;

        consumptionId = ++consumptionCount;
        _consumptions[consumptionId] = StoredConsumption({
            producer: producer,
            consumedAt: uint64(block.timestamp),
            units: units,
            reason: reason
        });

        emit ETTConsumed(consumptionId, producer, units, reason);
    }

    // ─── Views ──────────────────────────────────────────────────────────────────

    /// @inheritdoc IEnergyLedger
    function balanceOf(address producer) external view returns (uint256) {
        return _balances[producer];
    }

    /// @inheritdoc IEnergyLedger
    function mintedOf(address producer) external view returns (uint256) {
        return _minted[producer];
    }

    /// @inheritdoc IEnergyLedger
    function consumedOf(address producer) external view returns (uint256) {
        return _consumed[producer];
    }

    /// @inheritdoc IEnergyLedger
    function totalAvailable() external view returns (uint256) {
        return totalMinted - totalConsumed;
    }

    /// @inheritdoc IEnergyLedger
    function getEntry(uint256 entryId) external view returns (Entry memory e) {
        StoredEntry storage s = _entries[entryId];
        if (s.producer == address(0)) return e;
        e.id = entryId;
        e.deviceId = s.deviceId;
        e.producer = s.producer;
        e.windowStart = s.windowStart;
        e.windowEnd = s.windowEnd;
        e.kWh = s.kWh;
        e.units = s.kWh / KWH_PER_UNIT;
        e.recordId = s.recordId;
        e.mintedAt = s.mintedAt;
    }

    /// @inheritdoc IEnergyLedger
    function getConsumption(uint256 consumptionId) external view returns (Consumption memory c) {
        StoredConsumption storage s = _consumptions[consumptionId];
        if (s.units == 0) return c;
        c.id = consumptionId;
        c.producer = s.producer;
        c.units = s.units;
        c.reason = s.reason;
        c.consumedAt = s.consumedAt;
    }

    /// @inheritdoc IEnergyLedger
    function entryOfWindow(bytes32 deviceId, uint64 windowStart, uint64 windowEnd) external view returns (uint256) {
        return _entryOfWindow[windowKey(deviceId, windowStart, windowEnd)];
    }

    /// @inheritdoc IEnergyLedger
    function entryOfRecord(bytes32 recordId) external view returns (uint256) {
        return _entryOfRecord[recordId];
    }

    /// @inheritdoc IEnergyLedger
    function windowKey(bytes32 deviceId, uint64 windowStart, uint64 windowEnd) public pure returns (bytes32) {
        return keccak256(abi.encode(deviceId, windowStart, windowEnd));
    }
}
