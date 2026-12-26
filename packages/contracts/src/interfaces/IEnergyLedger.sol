// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

/// @title IEnergyLedger — the ETT ledger: non-transferable energy tracking units
/// @notice Spec §8 (B-2, B-3, B-4). One ETT unit stands for exactly 10 kWh of production that a
///         PoV record vouches for. Units are a record, not a token: there is no transfer, no
///         approval and no allowance, by design. A producer's units can only
///           - appear, through `mint`, one entry per attested meter window, and
///           - disappear, through `consume`, when they are converted into a certificate.
///         Both are callable only by the energy application contract, which is set once.
///
///         Admin. `admin` is fixed at deployment (immutable) and has ONE power, usable once:
///         `setApplication`. There is no admin role to hand over, renounce or lose.
///
///         Invariants:
///           L-1  totalMinted == sum over producers of balanceOf(producer) + totalConsumed.
///           L-2  totalMinted == sum over entries of entry.units, and entry.units * 10 == entry.kWh.
///           L-3  a (device, windowStart, windowEnd) triple has at most one entry, and a PoV record
///                backs at most one entry.
///           L-4  consumed units never come back: there is no function that raises a balance
///                other than `mint`.
interface IEnergyLedger {
    /// @notice One mint: the energy of one meter window of one device.
    struct Entry {
        uint256 id;           // sequential, starting at 1
        bytes32 deviceId;
        address producer;     // who received the units
        uint64 windowStart;   // unix seconds, inclusive
        uint64 windowEnd;     // unix seconds, exclusive
        uint256 kWh;          // attested reading for the window; a multiple of 10
        uint256 units;        // kWh / 10
        bytes32 recordId;     // PoV record that authorised the mint
        uint64 mintedAt;
    }

    /// @notice One consumption: units of one producer destroyed for a stated reason.
    struct Consumption {
        uint256 id;           // sequential, starting at 1
        address producer;
        uint256 units;
        bytes32 reason;       // application-defined, e.g. keccak256("CLE_MINT")
        uint64 consumedAt;
    }

    event ApplicationSet(address indexed application);
    event ETTMinted(
        uint256 indexed entryId,
        bytes32 indexed deviceId,
        address indexed producer,
        uint64 windowStart,
        uint64 windowEnd,
        uint256 kWh,
        uint256 units,
        bytes32 recordId
    );
    event ETTConsumed(uint256 indexed consumptionId, address indexed producer, uint256 units, bytes32 indexed reason);

    error ZeroAddress();
    error NotAdmin(address caller);
    error NotApplication(address caller);
    error ApplicationAlreadySet();
    error ZeroDeviceId();
    error ZeroRecordId();
    error ZeroReason();
    error ZeroUnits();
    error InvalidWindow(uint64 windowStart, uint64 windowEnd);
    /// @dev Zero, not a multiple of 10, or 2^128 and above.
    error InvalidKWh(uint256 kWh);
    error WindowAlreadyMinted(bytes32 deviceId, uint64 windowStart, uint64 windowEnd, uint256 entryId);
    error RecordAlreadyUsed(bytes32 recordId, uint256 entryId);
    error InsufficientBalance(address producer, uint256 available, uint256 required);

    // ─── Admin ──────────────────────────────────────────────────────────────────
    /// @notice Name the energy application: the only contract that may mint and consume.
    ///         Callable once, by the admin fixed at deployment; non-zero. It cannot be changed.
    function setApplication(address application) external;

    // ─── Energy application only ────────────────────────────────────────────────
    /// @notice Record one attested meter window and credit `kWh / 10` units to `producer`.
    /// @dev Reverts unless: caller is the application; producer, deviceId and recordId are
    ///      non-zero; windowEnd > windowStart; kWh > 0, kWh % 10 == 0 and kWh < 2^128; the window has no entry
    ///      yet; the record backs no entry yet. The ledger does not look at the PoV gate: the
    ///      application is trusted to pass the record id of a PASS it has just obtained.
    function mint(
        address producer,
        bytes32 deviceId,
        uint64 windowStart,
        uint64 windowEnd,
        uint256 kWh,
        bytes32 recordId
    ) external returns (uint256 entryId);

    /// @notice Destroy `units` of `producer`'s available balance.
    /// @dev Reverts unless: caller is the application; units > 0; reason non-zero;
    ///      balanceOf(producer) >= units.
    function consume(address producer, uint256 units, bytes32 reason) external returns (uint256 consumptionId);

    // ─── Views ──────────────────────────────────────────────────────────────────
    /// @notice ETT has no decimals: 1 unit = 10 kWh.
    function KWH_PER_UNIT() external view returns (uint256);
    function admin() external view returns (address);
    function application() external view returns (address);
    /// @notice Units the producer holds and has not consumed.
    function balanceOf(address producer) external view returns (uint256);
    /// @notice Units ever minted to the producer.
    function mintedOf(address producer) external view returns (uint256);
    /// @notice Units of the producer ever consumed.
    function consumedOf(address producer) external view returns (uint256);
    function totalMinted() external view returns (uint256);
    function totalConsumed() external view returns (uint256);
    /// @notice Units in existence: totalMinted - totalConsumed.
    function totalAvailable() external view returns (uint256);
    /// @notice Entry by id (1..entryCount). An unknown id returns an empty entry (id 0).
    function getEntry(uint256 entryId) external view returns (Entry memory);
    function entryCount() external view returns (uint256);
    /// @notice Consumption by id (1..consumptionCount). An unknown id returns an empty one (id 0).
    function getConsumption(uint256 consumptionId) external view returns (Consumption memory);
    function consumptionCount() external view returns (uint256);
    /// @notice Entry id of a device's window, or 0 if that exact window was never minted.
    function entryOfWindow(bytes32 deviceId, uint64 windowStart, uint64 windowEnd) external view returns (uint256);
    /// @notice Entry id authorised by a PoV record, or 0.
    function entryOfRecord(bytes32 recordId) external view returns (uint256);
    /// @notice keccak256(abi.encode(deviceId, windowStart, windowEnd)): the key of a window here,
    ///         and the PoV fact hash of the meter-window claim.
    function windowKey(bytes32 deviceId, uint64 windowStart, uint64 windowEnd) external pure returns (bytes32);
}
