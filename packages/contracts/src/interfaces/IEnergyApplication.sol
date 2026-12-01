// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {PoVTypes} from "../libraries/PoVTypes.sol";

/// @title IEnergyApplication — verified energy to ETT to certificates, the second application on PoV
/// @notice Spec §8. This contract is a registered consumer of one PoV application (`appId`) and
///         the only entry point that creates energy assets:
///
///           meter window ──PoV──▶ ETT units (EnergyLedger, non-transferable, 1 per 10 kWh)
///           100 ETT units ──────▶ 1 CLE certificate (EnergyCertificate, 1 MWh), no registry serial
///           serial binding ─PoV─▶ a registry serial attached to one existing CLE certificate
///           carbon claim ──PoV──▶ 1 GRO certificate carrying N whole tCO2
///
///         PoV claims. The contract builds each claim itself; a submitter supplies only the data
///         of the event, the evidence hash and the attestations, never the application, the
///         subject, the schema or the fact hash.
///
///           Meter window
///             appId    = appId()
///             subject  = keccak256(abi.encode("METER_WINDOW", deviceId, windowStart, windowEnd, kWh))
///             schemaId = meterSchemaId()
///             factHash = keccak256(abi.encode(deviceId, windowStart, windowEnd))
///           The reading (kWh) is in the subject, so the attestors sign it, but NOT in the fact
///           hash: a window that has been minted cannot be claimed again with another reading.
///
///           Carbon claim
///             appId    = appId()
///             subject  = keccak256(abi.encode("CARBON", projectId, vintage, registryId,
///                                             keccak256(bytes(serial)), tCO2Amount, beneficiary,
///                                             programmeType))
///             schemaId = carbonSchemaId()
///             factHash = keccak256(abi.encode(registryId, keccak256(bytes(serial))))
///           The programme type IS part of the subject: the attestors sign it, and a submitter
///           (a front-runner reusing genuine attestations included) cannot change it.
///
///           Serial binding (a registry serial for an existing CLE certificate)
///             appId    = appId()
///             subject  = keccak256(abi.encode("CLE_BIND", tokenId, registryId, keccak256(bytes(serial))))
///             schemaId = serialBindSchemaId()
///             factHash = keccak256(abi.encode(registryId, keccak256(bytes(serial))))
///           The fact hash is the same as a carbon claim's for the same serial, but the schema
///           purposes differ (GRO_ISSUE_PURPOSE and CLE_BIND_PURPOSE), so the gate's uniqueness
///           keys differ: the gate alone would let one serial back a GRO and a CLE. That a
///           (registry, serial) pair belongs to at most one certificate of EITHER family is
///           enforced by EnergyCertificate's serial mapping, the single source of truth; this
///           contract checks it before asking the gate and the certificate contract enforces it
///           again when it writes.
///
///         Programme type of a CLE: NOT attested; a label. It is declared by the producer in
///         `mintCLE`, and binding a serial does not change or confirm it (the binding claim does
///         not contain it). Only a GRO's programme type is attested.
///
///         Units and rounding.
///           - kWh are whole kilowatt-hours. Exactly 1 ETT unit per 10 kWh: a reading that is not
///             a multiple of 10 is refused (nothing is rounded, nothing is carried over). The
///             meter operator must attest readings in whole tens, e.g. by carrying the remainder
///             of a window into the next one off-chain.
///           - 1 CLE = 1 MWh = 100 ETT units, consumed from the caller's own balance.
///           - GRO quantity is whole tonnes of CO2, no decimals.
///
///         Windows of a device must not overlap, and may be submitted in ANY order: minting a
///         later window never locks out an earlier one. A window [start, end) is accepted when no
///         minted window of the same device shares a second with it; touching boundaries
///         (one ends where the other starts) are allowed, and so are gaps. The PoV uniqueness key
///         alone would stop only the IDENTICAL window; this rule stops every overlapping one.
///
///         The minted windows of a device are kept in a doubly linked list ordered by start time
///         and keyed by ledger entry id. To insert in O(1) the submitter passes a hint,
///         `prevEntryId`: the entry of the device's window with the greatest windowStart that is
///         <= the new windowStart, or 0 if there is none. `findWindowHint` computes it off-chain.
///         The contract checks the hint against the two neighbours only; a wrong hint reverts.
///         A hint can go stale if another window of the same device is minted in between: the
///         submission then reverts and is simply sent again with a fresh hint.
///
///         Plausibility. A window is at most MAX_WINDOW_SECONDS long, and a device registered
///         with a maximum power cannot mint more energy than that power sustained over the
///         whole window: kWh * 3,600,000 <= maxPowerWatts * windowSeconds.
///
///         Emergency stop. PAUSER_ROLE can pause; only the admin can unpause. While paused,
///         `submitMeterWindow`, `mintCLE`, `bindSerial` and `submitCarbonClaim` revert. Nothing
///         else is affected: certificates still transfer and retire (EnergyCertificate has no
///         pause), and the admin and the operator can still configure.
///
///         Invariants:
///           E-1  ETT units are minted only inside `submitMeterWindow`, only after the gate
///                returned PASS for that device, window and reading, and only to the producer
///                the device was registered to.
///           E-2  minted windows of a device never overlap.
///           E-3  every CLE certificate is backed by exactly 100 consumed ETT units:
///                ettConsumedForCLE() == 100 * (number of CLE certificates).
///           E-4  a GRO certificate is minted only inside `submitCarbonClaim`, only after the gate
///                returned PASS for that registry serial, amount, beneficiary and programme type.
///           E-6  a CLE certificate gets a registry serial only inside `bindSerial`, only after
///                the gate returned PASS for that token and that serial, and at most once.
///           E-7  the window list of a device is sorted by start and holds exactly the device's
///                ledger entries; device.windowCount is its length.
///           E-5  a failed verification changes nothing here, in the ledger or in the certificate
///                contract.
interface IEnergyApplication {
    struct Device {
        address producer;       // receives the ETT of this device; fixed at registration
        bytes32 metadataHash;   // hash of the off-chain device file (make, model, site, capacity…)
        bool active;            // an inactive device cannot mint
        uint32 maxPowerWatts;   // most the device can deliver, in watts; 0 = no bound
        uint64 registeredAt;
        uint64 firstEntryId;    // ledger entry of the EARLIEST window in time; 0 = none
        uint64 lastEntryId;     // ledger entry of the LATEST window in time; 0 = none
        uint64 lastWindowEnd;   // end of the latest window in time (not of the last one submitted)
        uint64 windowCount;     // windows minted
        uint256 totalKWh;       // energy minted so far
    }

    /// @notice One minted window of a device, as a node of the device's time-ordered list.
    struct Window {
        uint64 windowStart;     // unix seconds, inclusive
        uint64 windowEnd;       // unix seconds, exclusive; 0 = no such window for this device
        uint64 prevEntryId;     // entry of the window before it in time; 0 = it is the first
        uint64 nextEntryId;     // entry of the window after it in time; 0 = it is the last
    }

    /// @notice What the attestors vouched for when a GRO certificate was issued.
    struct CarbonIssue {
        bytes32 projectId;
        uint32 vintage;         // e.g. the year 2025
        bytes32 povHash;
        bytes32 recordId;
        address beneficiary;
    }

    event DeviceRegistered(
        bytes32 indexed deviceId, address indexed producer, bytes32 metadataHash, uint32 maxPowerWatts
    );
    event DeviceActiveSet(bytes32 indexed deviceId, bool active);
    event DeviceMaxPowerSet(bytes32 indexed deviceId, uint32 maxPowerWatts);
    event MeterSchemaSet(bytes32 indexed schemaId);
    event CarbonSchemaSet(bytes32 indexed schemaId);
    event SerialBindSchemaSet(bytes32 indexed schemaId);
    event MeterWindowMinted(
        bytes32 indexed deviceId,
        address indexed producer,
        uint256 indexed entryId,
        uint64 windowStart,
        uint64 windowEnd,
        uint256 kWh,
        uint256 units,
        bytes32 recordId
    );
    event MeterWindowRejected(
        bytes32 indexed deviceId,
        uint64 windowStart,
        uint64 windowEnd,
        uint256 kWh,
        PoVTypes.Outcome outcome,
        string reason
    );
    event CLEMinted(
        address indexed producer,
        uint256 indexed consumptionId,
        uint256 firstTokenId,
        uint256 count,
        uint256 unitsConsumed,
        bytes32 programmeType
    );
    event SerialBound(
        uint256 indexed tokenId, bytes32 indexed registryId, bytes32 indexed recordId, string serial
    );
    event SerialBindRejected(
        uint256 indexed tokenId,
        bytes32 indexed registryId,
        bytes32 indexed serialHash,
        PoVTypes.Outcome outcome,
        string reason
    );
    event CarbonCertificateIssued(
        uint256 indexed tokenId,
        address indexed beneficiary,
        bytes32 indexed recordId,
        uint256 tCO2Amount,
        bytes32 programmeType,
        bytes32 registryId,
        string serial,
        bytes32 projectId,
        uint32 vintage
    );
    event CarbonClaimRejected(
        bytes32 indexed registryId,
        bytes32 indexed serialHash,
        address indexed beneficiary,
        uint256 tCO2Amount,
        PoVTypes.Outcome outcome,
        string reason
    );

    // ─── Admin ──────────────────────────────────────────────────────────────────
    /// @notice Choose the PoV schema meter-window claims must satisfy.
    /// @dev DEFAULT_ADMIN_ROLE. The schema must be active in the PoV registry for this
    ///      application, be a GLOBAL fact, and have fact type METER_WINDOW_FACT_TYPE and purpose
    ///      ETT_MINT_PURPOSE, so that every schema this contract ever uses yields the same
    ///      network-wide uniqueness key for a device window.
    ///      Settable more than once: registry schemas are immutable and can only be deactivated,
    ///      so changing the attestor roles or the maximum attestation age needs a new schema id,
    ///      and this contract (not upgradeable, and the only minter the ledger will ever accept)
    ///      must be able to follow.
    function setMeterSchema(bytes32 schemaId) external;

    /// @notice Choose the PoV schema carbon claims must satisfy.
    /// @dev As `setMeterSchema`, with fact type REGISTRY_SERIAL_FACT_TYPE and purpose GRO_ISSUE_PURPOSE.
    function setCarbonSchema(bytes32 schemaId) external;

    /// @notice Choose the PoV schema serial-binding claims must satisfy.
    /// @dev As `setMeterSchema`, with fact type REGISTRY_SERIAL_FACT_TYPE and purpose CLE_BIND_PURPOSE.
    function setSerialBindSchema(bytes32 schemaId) external;

    /// @notice Stop the four asset-creating entry points. PAUSER_ROLE.
    function pause() external;

    /// @notice Resume. DEFAULT_ADMIN_ROLE only: whoever can stop the stream cannot restart it.
    function unpause() external;

    // ─── Operator ───────────────────────────────────────────────────────────────
    /// @notice Register a device and bind it to the producer that will receive its ETT.
    /// @dev OPERATOR_ROLE. Reverts on a zero device id, a zero producer or a device id already
    ///      registered. The producer can never be changed: a device that changes hands is
    ///      deactivated and registered again under a new id. The device starts active.
    ///      `maxPowerWatts` is the most the device can deliver (its nameplate capacity, with
    ///      whatever margin the operator allows); 0 means no plausibility bound.
    ///      A device may be registered after it started producing: windows that began before
    ///      the registration are accepted.
    function registerDevice(bytes32 deviceId, address producer, bytes32 metadataHash, uint32 maxPowerWatts)
        external;

    /// @notice Activate or deactivate a device. An inactive device cannot mint; its history and
    ///         its producer's balance are untouched. OPERATOR_ROLE.
    function setDeviceActive(bytes32 deviceId, bool active) external;

    /// @notice Change a device's maximum power (0 = no bound). Applies to windows submitted from
    ///         now on; minted windows are not re-examined. OPERATOR_ROLE.
    function setDeviceMaxPower(bytes32 deviceId, uint32 maxPowerWatts) external;

    // ─── Anyone ─────────────────────────────────────────────────────────────────
    /// @notice Verify a device's meter window and, on PASS, mint `kWh / 10` ETT units to the
    ///         device's producer. One transaction. Anyone may submit: the result depends only on
    ///         the attestations, and the units always go to the registered producer.
    /// @param prevEntryId the hint: ledger entry id of the device's minted window with the
    ///        greatest windowStart <= `windowStart`, or 0 if the device has none. Get it from
    ///        `findWindowHint(deviceId, windowStart)`.
    /// @dev Reverts (caller error) if: the contract is paused; the device is unknown or inactive;
    ///      windowEnd <= windowStart; the window is longer than MAX_WINDOW_SECONDS; the window
    ///      ends in the future; kWh is zero or not a multiple of 10; the device has a maximum
    ///      power and kWh * 3,600,000 > maxPowerWatts * (windowEnd - windowStart); no meter
    ///      schema is configured; the hint is wrong (InvalidWindowHint); or the window overlaps a
    ///      minted window of the device (WindowOverlap) and is not exactly that window.
    ///      Returns minted=false WITHOUT reverting, emitting MeterWindowRejected with the gate's
    ///      outcome and reason, when the gate does not return PASS. In particular the exact
    ///      window of an existing entry (hint: that entry), resubmitted with correctly signed
    ///      attestations for any reading the device's maximum power allows, yields FAIL_DUPLICATE.
    ///      On PASS: insert the window in the device's list, mint in the ledger with the PoV
    ///      record id, emit MeterWindowMinted.
    function submitMeterWindow(
        bytes32 deviceId,
        uint64 windowStart,
        uint64 windowEnd,
        uint256 kWh,
        uint256 prevEntryId,
        bytes32 povHash,
        PoVTypes.Attestation[] calldata attestations
    ) external returns (bool minted, PoVTypes.Outcome outcome, uint256 entryId);

    /// @notice Verify a carbon claim and, on PASS, mint ONE GRO certificate carrying
    ///         `tCO2Amount` whole tonnes to `beneficiary`. One transaction. Anyone may submit.
    /// @dev Reverts (caller error) if: the contract is paused; beneficiary is zero; tCO2Amount
    ///      is zero; registryId is zero; the serial is empty or longer than the certificate
    ///      contract allows; no carbon schema is configured; or the (registryId, serial) pair
    ///      already belongs to a certificate of either family (a GRO, or a CLE it was bound to).
    ///      The programme type is attested: a value other than the one the attestors signed
    ///      yields FAIL_SIG.
    ///      Returns issued=false WITHOUT reverting, emitting CarbonClaimRejected with the gate's
    ///      outcome and reason, when the gate does not return PASS.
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
    ) external returns (bool issued, PoVTypes.Outcome outcome, uint256 tokenId);

    // ─── Producer ───────────────────────────────────────────────────────────────
    /// @notice Convert the caller's own ETT into CLE certificates: consumes exactly
    ///         `100 * count` units from the caller and mints `count` certificates to the caller.
    /// @dev Reverts if: the contract is paused; count is 0 or above MAX_CLE_PER_CALL; the
    ///      caller's balance is short.
    ///      Token ids are consecutive from `firstTokenId`; all certificates of the call reference
    ///      the same ledger consumption (`consumptionId`, of 100 * count units).
    ///      The certificates carry NO registry serial: one can be attached later, per
    ///      certificate, with `bindSerial`.
    ///      The programme type is DECLARED by the producer. It is not attested; a label.
    function mintCLE(uint256 count, bytes32 programmeType)
        external
        returns (uint256 firstTokenId, uint256 consumptionId);

    /// @notice Verify that a registry serial belongs to an existing CLE certificate and, on PASS,
    ///         attach it. One transaction. Anyone may submit: the result depends only on the
    ///         attestations, which name the token and the serial.
    /// @dev Reverts (caller error) if: the contract is paused; registryId is zero; the token does
    ///      not exist (the certificate contract's ERC721NonexistentToken); it is not a CLE; it
    ///      already has a serial; it is retired; the serial is empty or longer than the
    ///      certificate contract allows; the (registryId, serial) pair already belongs to a
    ///      certificate of either family; or no binding schema is configured.
    ///      Returns bound=false WITHOUT reverting, emitting SerialBindRejected with the gate's
    ///      outcome and reason, when the gate does not return PASS.
    ///      The certificate's programme type is not touched and stays unattested.
    function bindSerial(
        uint256 tokenId,
        bytes32 registryId,
        string calldata serial,
        bytes32 povHash,
        PoVTypes.Attestation[] calldata attestations
    ) external returns (bool bound, PoVTypes.Outcome outcome);

    // ─── Views ──────────────────────────────────────────────────────────────────
    function KWH_PER_ETT() external view returns (uint256);
    function ETT_PER_CLE() external view returns (uint256);
    /// @notice Most certificates one `mintCLE` call may mint; chosen so that the largest call
    ///         stays under 8,000,000 gas.
    function MAX_CLE_PER_CALL() external view returns (uint256);
    /// @notice Longest meter window accepted, in seconds (31 days).
    function MAX_WINDOW_SECONDS() external view returns (uint256);
    /// @notice Watt-seconds in one kWh: 3,600,000.
    function WATT_SECONDS_PER_KWH() external view returns (uint256);
    function METER_WINDOW_FACT_TYPE() external view returns (bytes32);
    function ETT_MINT_PURPOSE() external view returns (bytes32);
    function REGISTRY_SERIAL_FACT_TYPE() external view returns (bytes32);
    function GRO_ISSUE_PURPOSE() external view returns (bytes32);
    function CLE_BIND_PURPOSE() external view returns (bytes32);
    /// @notice Reason recorded in the ledger for units consumed by `mintCLE`.
    function CLE_MINT_REASON() external view returns (bytes32);

    function appId() external view returns (bytes32);
    function gate() external view returns (address);
    function registry() external view returns (address);
    function ledger() external view returns (address);
    function certificate() external view returns (address);
    function meterSchemaId() external view returns (bytes32);
    function carbonSchemaId() external view returns (bytes32);
    function serialBindSchemaId() external view returns (bytes32);

    /// @notice Device data; `producer` is zero for an unknown device.
    function getDevice(bytes32 deviceId) external view returns (Device memory);
    function deviceCount() external view returns (uint256);
    /// @notice Device ids in registration order, 0-based. Reverts when out of range.
    function deviceIdAt(uint256 index) external view returns (bytes32);
    function deviceCountOf(address producer) external view returns (uint256);
    function deviceOfProducerAt(address producer, uint256 index) external view returns (bytes32);

    /// @notice The window of ledger entry `entryId` in the device's list; all zero if that entry
    ///         is not a window of this device.
    function getWindow(bytes32 deviceId, uint256 entryId) external view returns (Window memory);

    /// @notice The hint `submitMeterWindow` needs for a window starting at `windowStart`: the
    ///         entry id of the device's minted window with the greatest start <= windowStart,
    ///         or 0 if there is none (also for an unknown device).
    /// @dev FOR OFF-CHAIN USE (eth_call). It walks the device's list from the latest window
    ///      backwards, so its cost grows with the number of windows after `windowStart`; it is
    ///      not meant to be called from a contract or inside a transaction.
    function findWindowHint(bytes32 deviceId, uint64 windowStart) external view returns (uint256 prevEntryId);

    /// @notice ETT units consumed by `mintCLE` so far; always 100 * the number of CLE certificates.
    function ettConsumedForCLE() external view returns (uint256);
    /// @notice Attested data of a GRO certificate; empty for a CLE or an unknown token.
    function getCarbonIssue(uint256 tokenId) external view returns (CarbonIssue memory);

    /// @notice PoV subject of a meter window (what the attestors sign, with the reading).
    function meterSubjectOf(bytes32 deviceId, uint64 windowStart, uint64 windowEnd, uint256 kWh)
        external
        pure
        returns (bytes32);
    /// @notice PoV fact hash of a meter window (device + window, without the reading).
    function meterFactOf(bytes32 deviceId, uint64 windowStart, uint64 windowEnd) external pure returns (bytes32);
    /// @notice PoV subject of a carbon claim (the programme type is part of it).
    function carbonSubjectOf(
        bytes32 projectId,
        uint32 vintage,
        bytes32 registryId,
        string calldata serial,
        uint256 tCO2Amount,
        address beneficiary,
        bytes32 programmeType
    ) external pure returns (bytes32);
    /// @notice PoV fact hash of a carbon claim (registry + serial).
    function carbonFactOf(bytes32 registryId, string calldata serial) external pure returns (bytes32);
    /// @notice PoV subject of a serial binding.
    function bindSubjectOf(uint256 tokenId, bytes32 registryId, string calldata serial)
        external
        pure
        returns (bytes32);
    /// @notice PoV fact hash of a serial binding (registry + serial; equal to `carbonFactOf`).
    function bindFactOf(bytes32 registryId, string calldata serial) external pure returns (bytes32);
}
