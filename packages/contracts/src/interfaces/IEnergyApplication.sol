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
///             subject  = keccak256(abi.encode("METER_WINDOW", deviceId, producer, windowStart,
///                                             windowEnd, kWh))
///             schemaId = meterSchemaId()
///             factHash = keccak256(abi.encode(deviceId, windowStart, windowEnd))
///           The reading (kWh) and the producer the device is registered to HERE are in the
///           subject, so the attestors sign who receives the units and how many; neither is in
///           the fact hash: a window that has been minted cannot be claimed again with another
///           reading or for another producer. A signature made for a device registered to one
///           producer does not verify where the same device id belongs to another. (The gate
///           additionally binds every signature to the consumer contract that calls it.)
///
///           Carbon claim
///             appId    = appId()
///             subject  = keccak256(abi.encode("CARBON", projectId, vintage, registryId,
///                                             keccak256(bytes(serial)), tCO2Amount, beneficiary,
///                                             programmeType))
///             schemaId = carbonSchemaId()
///             factHash = keccak256(abi.encode(registryId, keccak256(S)))
///           The programme type IS part of the subject: the attestors sign it, and a submitter
///           (a front-runner reusing genuine attestations included) cannot change it.
///
///           Serial binding (a registry serial for an existing CLE certificate)
///             appId    = appId()
///             subject  = keccak256(abi.encode("CLE_BIND", tokenId, registryId,
///                                             keccak256(bytes(serial)), programmeType))
///             schemaId = serialBindSchemaId()
///             factHash = keccak256(abi.encode(registryId, keccak256(S)))
///           S is the serial without its hyphens for a registry of format 0 (free, the default)
///           or 1, and the serial as spelled, hyphens included, for format n >= 2
///           (`setRegistryFormat`).
///           Serial in subject and fact. The SUBJECT carries the serial as submitted
///           (`keccak256(bytes(serial))`): the attestors sign one spelling, and that spelling
///           is what the certificate stores. The FACT, like the certificate's `serialKey`, is
///           built on S: for a registry of format 0 or 1 it ignores the hyphens
///           (EnergySerial.keyHash), so two spellings of one serial are one fact for the gate and
///           one key for the certificate contract (for format n >= 2 the hyphens count, and a
///           spelling with another number of hyphens is refused by the format check): the second spelling
///           reverts with `SerialAlreadyUsed` before the gate is asked, and would be
///           FAIL_DUPLICATE / E_FACT_ALREADY_CLAIMED at the gate under the same purpose.
///           `programmeType` is the label the certificate carries (read from the certificate
///           contract, never supplied by the submitter), so the registry attestor confirms it.
///           The fact hash is the same as a carbon claim's for the same serial, but the schema
///           purposes differ (GRO_ISSUE_PURPOSE and CLE_BIND_PURPOSE), so the gate's uniqueness
///           keys differ: the gate alone would let one serial back a GRO and a CLE. That a
///           (registry, serial) pair belongs to at most one certificate of EITHER family is
///           enforced by EnergyCertificate's serial mapping, the single source of truth; this
///           contract checks it before asking the gate and the certificate contract enforces it
///           again when it writes.
///
///         Programme type of a CLE. Declared by the producer in `mintCLE`, where it must be
///         zero (unlabelled) or an ENERGY programme on the admin's allow-list
///         (`setEnergyProgramme`): a carbon programme label, or an invented one, cannot be put
///         on a CLE. Until a serial is bound the label is only declared. `bindSerial` puts the
///         label into the claim the registry attestor signs, so a serial of one programme cannot
///         be bound to a CLE labelled with another (the gate answers FAIL_SIG), and a bound CLE
///         carries a confirmed label. A GRO's programme type is attested at issue.
///
///         Registry serials. A serial is accepted, in `submitCarbonClaim` and in `bindSerial`,
///         only when (a) its `registryId` is on the admin's allow-list (`setRegistryAllowed`),
///         so one registry cannot appear under two ids, and (b) the serial is in canonical form:
///         ASCII `0-9`, `A-Z` and `-` only, 1..MAX_SERIAL_LENGTH bytes, a hyphen only between
///         two alphanumeric characters. Lower case, whitespace, any other byte and a leading,
///         trailing or doubled hyphen revert (`SerialNotCanonical`), and (c) the serial fits the
///         registry's format (`setRegistryFormat`; `SerialFormatMismatch` otherwise). In the
///         default FREE format hyphens do not take part in the identity of a serial: a serial
///         already held under another hyphenation reverts with `SerialAlreadyUsed` (see
///         EnergySerial for the conversion rule submitters and attestors must share), and two
///         serials that differ only in where a hyphen stands are one serial. In a fixed format
///         of n >= 2 fields the serial is keyed WITH its hyphens and must have exactly n - 1.
///         KNOWN LIMIT: a serial that names a RANGE of units is one opaque string here. Two
///         different strings whose ranges overlap are two different keys; refusing the second is
///         a duty of the registry attestor, off-chain.
///
///         Devices and time. Every device has a validity interval [validFrom, validUntil]:
///           - `validFrom` is the commissioning time, given by the operator at registration. It
///             may lie in the past (a device can be registered after it started producing) and
///             at most MAX_VALID_FROM_LEAD in the future.
///           - `validUntil` is 0 while the device is in service and is set, once and for good,
///             by `retireDevice`. A retired device is never reactivated.
///           - a window is accepted only when validFrom <= windowStart and, for a retired
///             device, windowEnd <= validUntil. Retirement does not stop late submissions of
///             windows that lie INSIDE the interval (the last readings before a hand-over may
///             arrive after it); it stops everything after `validUntil` for ever.
///         There is no temporary switch-off. To take a device out of service for a while, retire
///         it and register its successor with `replaces`: the time in between belongs to neither
///         id and can never be minted. To stop a compromised meter key at once, suspend the
///         attestor in the PoV registry or pause this contract.
///         Hand-over. A device that changes hands, meter or device file is retired and its
///         successor registered with `replaces = <old id>`: the old device must be retired, must
///         not already have a successor, and the successor's validFrom must be >= the old
///         device's validUntil. The two intervals cannot share a second, so the same physical
///         window cannot be minted under both ids.
///         Device file. `metadataHash` identifies the physical device: a hash carried by a
///         device in service cannot be registered again, and registering the hash last carried
///         by a retired device IS a hand-over from that device, whether `replaces` says so or
///         not: the same three rules apply and the new device is recorded as its successor.
///         (So a device file whose carrier already has a successor cannot be registered again.)
///         What the chain cannot know is that two different device files describe the same
///         meter: giving one physical device two unrelated registrations remains something only
///         the operator can do, and must not.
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
///         Plausibility. A window is at most MAX_WINDOW_SECONDS long and lies inside the
///         device's validity interval, and no device can mint more energy than its maximum power
///         sustained over the whole window: kWh * 3,600,000 <= maxPowerWatts * windowSeconds.
///         Every device has a maximum power (non-zero, in watts, uint64: uint32 would stop at
///         4.29 GW, below the largest plants in operation). Together these bound what one
///         compromised meter key can mint for a device: its nameplate output from validFrom to
///         now, not from 1970.
///
///         Duplicates. The exact window of an existing entry (hint: that entry) is answered by
///         this contract itself: MeterWindowRejected with FAIL_DUPLICATE and the reason
///         "E_WINDOW_ALREADY_MINTED", no revert, and NO call to the gate. Replaying the calldata
///         of a successful mint therefore cannot touch the attestors' counters in the registry.
///
///         Roles. DEFAULT_ADMIN_ROLE (one holder, two-step hand-over after a delay): schemas,
///         allow-lists, roles, unpause. It can be handed over but never renounced or given to
///         the zero address: this contract cannot be left without an admin.
///         OPERATOR_ROLE: devices. PAUSER_ROLE: pause.
///
///         Emergency stop. PAUSER_ROLE can pause; only the admin can unpause. While paused,
///         `submitMeterWindow`, `mintCLE`, `bindSerial` and `submitCarbonClaim` revert. Nothing
///         else is affected: certificates still transfer and retire (EnergyCertificate has no
///         pause), and the admin and the operator can still configure. If the PoV GATE is
///         paused, the three entry points that ask it (`submitMeterWindow` for a new window,
///         `bindSerial`, `submitCarbonClaim`) revert with the gate's `GatePaused`; `mintCLE`
///         does not use the gate and keeps working.
///
///         The OpenZeppelin functions, events and errors this contract inherits
///         (AccessControlDefaultAdminRules, Pausable, ReentrancyGuard) are not repeated here.
///
///         Invariants:
///           E-1  ETT units are minted only inside `submitMeterWindow`, only after the gate
///                returned PASS for that device, producer, window and reading, and only to the
///                producer the device was registered to.
///           E-2  minted windows of a device never overlap, and all lie inside the device's
///                validity interval.
///           E-8  the validity intervals of a device and of its successor (`replaces`) never
///                share a second; a device has at most one successor and one predecessor. The
///                devices linked by `replaces` or by a shared metadata hash therefore form a
///                chain, and no two minted windows anywhere on a chain overlap.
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
        bool retired;           // validUntil is set; final
        uint64 maxPowerWatts;   // most the device can deliver, in watts; never 0 for a device
        uint64 registeredAt;    // block time of the registration (not the commissioning time)
        uint64 validFrom;       // commissioning time: no window may start before it
        uint64 validUntil;      // 0 = in service; otherwise no window may end after it
        bytes32 replaces;       // the device this one succeeded; zero = none
        bytes32 replacedBy;     // the device that succeeded this one; zero = none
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

    /// @param replaces the predecessor recorded for the device (given, or implied by the
    ///        metadata hash); zero = none
    event DeviceRegistered(
        bytes32 indexed deviceId,
        address indexed producer,
        bytes32 indexed replaces,
        bytes32 metadataHash,
        uint64 maxPowerWatts,
        uint64 validFrom
    );
    event DeviceRetired(bytes32 indexed deviceId, uint64 validUntil);
    event DeviceMaxPowerSet(bytes32 indexed deviceId, uint64 maxPowerWatts);
    event RegistryAllowedSet(bytes32 indexed registryId, bool allowed);
    event RegistryFormatSet(bytes32 indexed registryId, uint8 fieldCount);
    event EnergyProgrammeSet(bytes32 indexed programmeType, bool allowed);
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
    /// @notice A registry serial was verified and attached to a CLE certificate.
    /// @dev Named differently from IEnergyCertificate.SerialBound (emitted by the certificate
    ///      contract in the same transaction, with another layout) so the two cannot be confused.
    ///      `programmeType` is the certificate's label, which the attestors confirmed.
    event CLESerialBound(
        uint256 indexed tokenId,
        bytes32 indexed registryId,
        bytes32 indexed recordId,
        bytes32 programmeType,
        string serial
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

    error ZeroAddress();
    error ZeroAppId();
    error ZeroDeviceId();
    error ZeroSchemaId();
    error ZeroKWh();
    error ZeroAmount();
    error ZeroRegistryId();
    error ZeroProgrammeType();
    error ZeroMetadataHash();
    error ZeroMaxPower();
    error ZeroValidFrom();
    error EmptySerial();
    error LedgerUnitMismatch(uint256 ledgerKWhPerUnit);
    /// @dev The default admin role cannot be renounced or handed to the zero address.
    error DefaultAdminRequired();
    /// @dev A hand-over delay of the default admin above MAX_DEFAULT_ADMIN_DELAY (at construction
    ///      or in `changeDefaultAdminDelay`).
    error DefaultAdminDelayTooLong(uint48 delay, uint48 max);
    error DeviceExists(bytes32 deviceId);
    error DeviceNotFound(bytes32 deviceId);
    /// @dev The device is retired: it cannot be retired again or reconfigured.
    error DeviceIsRetired(bytes32 deviceId);
    /// @dev `validFrom` is later than block time + MAX_VALID_FROM_LEAD (`latest`).
    error ValidFromTooLate(uint64 validFrom, uint256 latest);
    /// @dev `validUntil` must lie in [earliest, latest]: not before validFrom or the end of the
    ///      device's latest minted window, and not in the future.
    error InvalidValidUntil(bytes32 deviceId, uint64 validUntil, uint256 earliest, uint256 latest);
    /// @dev `replaces` names a device that is not retired.
    error ReplacedDeviceNotRetired(bytes32 replaces);
    /// @dev The metadata hash was last carried by the retired device `metadataCarrier`, so the
    ///      registration is a hand-over from THAT device; `replaces` names another one.
    error ReplacesMismatch(bytes32 replaces, bytes32 metadataCarrier);
    /// @dev The predecessor (named by `replaces` or implied by the metadata hash) already has
    ///      the successor `replacedBy`.
    error DeviceAlreadyReplaced(bytes32 replaces, bytes32 replacedBy);
    /// @dev `validFrom` is before the end of validity of `predecessor` (the device named by
    ///      `replaces`, which is also the retired device that last carried the metadata hash).
    error ValidFromBeforePredecessorEnd(bytes32 predecessor, uint64 validFrom, uint64 predecessorValidUntil);
    /// @dev The metadata hash belongs to `deviceId`, which is still in service.
    error MetadataInUse(bytes32 metadataHash, bytes32 deviceId);
    error SchemaNotConfigured();
    error SchemaNotActive(bytes32 schemaId);
    error SchemaMismatch(bytes32 schemaId);
    error InvalidWindow(uint64 windowStart, uint64 windowEnd);
    error WindowNotEnded(uint64 windowEnd, uint256 nowTimestamp);
    error WindowTooLong(uint256 windowSeconds, uint256 max);
    error WindowBeforeValidFrom(bytes32 deviceId, uint64 windowStart, uint64 validFrom);
    error WindowAfterValidUntil(bytes32 deviceId, uint64 windowEnd, uint64 validUntil);
    /// @dev The window shares at least one second with the minted window `conflictingEntryId`.
    error WindowOverlap(bytes32 deviceId, uint64 windowStart, uint64 windowEnd, uint256 conflictingEntryId);
    /// @dev `prevEntryId` is not the device's window with the greatest start <= the new start.
    error InvalidWindowHint(bytes32 deviceId, uint256 prevEntryId);
    /// @dev More energy than the device's maximum power sustained over the whole window.
    error ReadingAboveCapacity(bytes32 deviceId, uint256 kWh, uint256 maxKWh);
    error KWhNotMultipleOfTen(uint256 kWh);
    error InvalidCount(uint256 count, uint256 max);
    error RegistryNotAllowed(bytes32 registryId);
    error ProgrammeNotAllowed(bytes32 programmeType);
    error SerialTooLong(uint256 length, uint256 max);
    /// @dev The serial has a byte outside `0-9`, `A-Z`, `-`, or a hyphen that is leading,
    ///      trailing or doubled.
    error SerialNotCanonical();
    /// @dev The canonical serial does not fit its registry's format (`registryFormat`): format 1
    ///      allows no hyphen, format n >= 2 exactly n - 1 hyphens. Same layout as
    ///      IEnergyCertificate.SerialFormatMismatch.
    error SerialFormatMismatch(bytes32 registryId, uint8 fieldCount);
    /// @dev `setRegistryFormat` after a serial of that registry was used
    ///      (`registrySerialsUsed(registryId) != 0`).
    error RegistryFormatLocked(bytes32 registryId);
    /// @dev `setRegistryFormat` with a field count no serial can fit: n fields need at least
    ///      2n - 1 bytes, so above (MAX_SERIAL_LENGTH + 1) / 2 = 64 for the certificate
    ///      contract's 128-byte limit.
    error RegistryFormatUnsatisfiable(uint8 fieldCount, uint256 maxFieldCount);
    /// @dev `tokenId` is the certificate that holds the serial. Same layout as
    ///      IEnergyCertificate.SerialAlreadyUsed.
    error SerialAlreadyUsed(bytes32 registryId, string serial, uint256 tokenId);
    error NotCLE(uint256 tokenId);
    error SerialAlreadyBound(uint256 tokenId);
    /// @dev Same name and layout as the certificate contract's error for a retired certificate.
    error CertificateIsRetired(uint256 tokenId);
    error GatePassWithoutRecord();
    /// @dev The ledger did not give the entry the id this contract linked into the window list.
    error LedgerOutOfSync(uint256 entryId, uint256 expected);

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

    /// @notice Put a registry id on, or take it off, the list of registries whose serials are
    ///         accepted by `submitCarbonClaim` and `bindSerial`. DEFAULT_ADMIN_ROLE.
    /// @dev Reverts on a zero id. One registry must have ONE id: the admin must not list two
    ///      spellings of the same registry. Taking an id off the list stops new serials of that
    ///      registry; certificates that already carry one keep it.
    function setRegistryAllowed(bytes32 registryId, bool allowed) external;

    /// @notice Set the serial format of a registry. DEFAULT_ADMIN_ROLE.
    ///           0  FREE (the default, and the behaviour of every registry never set): any
    ///              canonical serial; the key and fact are computed with the hyphens removed, so
    ///              `AB-1-23` and `AB-12-3` are ONE serial (documented limit of this format).
    ///           1  no hyphen allowed at all; key = the serial.
    ///           n >= 2  exactly n - 1 hyphens (n non-empty fields); the key and fact are computed
    ///              over the serial WITH its hyphens: `AB-1-23` and `AB-12-3` are two serials, and
    ///              a spelling with another number of hyphens reverts `SerialFormatMismatch`.
    ///         Independent of the allow-list (set both: `setRegistryAllowed(id, true)` and
    ///         `setRegistryFormat(id, n)`). Emits RegistryFormatSet.
    /// @dev Reverts on a zero id (`ZeroRegistryId`); with `RegistryFormatUnsatisfiable` when
    ///      `fieldCount` is above (MAX_SERIAL_LENGTH + 1) / 2 (64), as no serial of at most
    ///      MAX_SERIAL_LENGTH bytes could fit it; and with `RegistryFormatLocked` once a
    ///      serial of the registry was used (`registrySerialsUsed(registryId) != 0`): keys and
    ///      facts already written under one format would not match another. Set the format
    ///      BEFORE the registry's first serial. The certificate contract reads this value.
    function setRegistryFormat(bytes32 registryId, uint8 fieldCount) external;

    /// @notice Put a programme type on, or take it off, the list of ENERGY programmes a CLE may
    ///         be labelled with in `mintCLE`. DEFAULT_ADMIN_ROLE.
    /// @dev Reverts on zero (zero means "unlabelled" and is always accepted). The admin must
    ///      list energy-attribute programmes only (REC, GO, I-REC…), never a carbon programme.
    ///      Taking a programme off the list stops new CLEs with that label; existing ones keep it.
    function setEnergyProgramme(bytes32 programmeType, bool allowed) external;

    /// @notice Stop the four asset-creating entry points. PAUSER_ROLE.
    function pause() external;

    /// @notice Resume. DEFAULT_ADMIN_ROLE only: whoever can stop the stream cannot restart it.
    function unpause() external;

    // ─── Operator ───────────────────────────────────────────────────────────────
    /// @notice Register a device, bind it to the producer that will receive its ETT and state
    ///         when it was commissioned.
    /// @param deviceId      non-zero, not registered before
    /// @param producer      non-zero; can never be changed
    /// @param metadataHash  hash of the device file; non-zero. It must not belong to a device in
    ///                      service (MetadataInUse). If a retired device carried it last, the
    ///                      registration is a hand-over from that device: `replaces` must be
    ///                      zero or that device, and the rules of `replaces` apply.
    /// @param maxPowerWatts the most the device can deliver (nameplate capacity plus whatever
    ///                      margin the operator allows), in watts; non-zero
    /// @param validFrom     commissioning time, unix seconds; non-zero and at most
    ///                      block time + MAX_VALID_FROM_LEAD. No window of the device may start
    ///                      before it. It may lie in the past; how far back a device may be
    ///                      commissioned is the operator's responsibility.
    /// @param replaces      zero, or the id of the device this one succeeds: that device must be
    ///                      retired, must not have a successor yet, and `validFrom` must be >=
    ///                      its validUntil.
    /// @dev OPERATOR_ROLE. The DeviceRegistered event and `getDevice(...).replaces` carry the
    ///      predecessor that was recorded: the one given, or the one implied by the metadata hash.
    function registerDevice(
        bytes32 deviceId,
        address producer,
        bytes32 metadataHash,
        uint64 maxPowerWatts,
        uint64 validFrom,
        bytes32 replaces
    ) external;

    /// @notice Take a device out of service for good: no window ending after `validUntil` will
    ///         ever be minted for it. Windows inside its validity interval can still be
    ///         submitted. OPERATOR_ROLE.
    /// @dev Reverts if the device is unknown or already retired, or unless
    ///      max(validFrom, end of the latest minted window) <= validUntil <= max(block time, validFrom).
    ///      (A device registered by mistake with a future validFrom is retired with
    ///      validUntil == validFrom: an empty interval.) There is no way back.
    function retireDevice(bytes32 deviceId, uint64 validUntil) external;

    /// @notice Change a device's maximum power (non-zero). Applies to windows submitted from now
    ///         on; minted windows are not re-examined. Reverts for a retired device. OPERATOR_ROLE.
    function setDeviceMaxPower(bytes32 deviceId, uint64 maxPowerWatts) external;

    // ─── Anyone ─────────────────────────────────────────────────────────────────
    /// @notice Verify a device's meter window and, on PASS, mint `kWh / 10` ETT units to the
    ///         device's producer. One transaction. Anyone may submit: the result depends only on
    ///         the attestations, and the units always go to the registered producer.
    /// @param prevEntryId the hint: ledger entry id of the device's minted window with the
    ///        greatest windowStart <= `windowStart`, or 0 if the device has none. Get it from
    ///        `findWindowHint(deviceId, windowStart)`.
    /// @dev Reverts (caller error) if: the contract is paused; the device is unknown;
    ///      windowEnd <= windowStart; the window is longer than MAX_WINDOW_SECONDS; the window
    ///      ends in the future; it starts before the device's validFrom or, for a retired
    ///      device, ends after its validUntil; kWh is zero or not a multiple of 10;
    ///      kWh * 3,600,000 > maxPowerWatts * (windowEnd - windowStart); no meter schema is
    ///      configured; the hint is wrong (InvalidWindowHint); or the window overlaps a minted
    ///      window of the device (WindowOverlap) and is not exactly that window. Also reverts
    ///      with the gate's own errors (GatePaused, NotConsumer, TooManyAttestations…).
    ///      The exact window of an existing entry (hint: that entry), with any reading that
    ///      passes the checks above and ANY attestations, returns (false, FAIL_DUPLICATE, 0) and
    ///      emits MeterWindowRejected with the reason "E_WINDOW_ALREADY_MINTED". The gate is not
    ///      called, so nothing is recorded there and no attestor counter moves.
    ///      Otherwise returns minted=false WITHOUT reverting, emitting MeterWindowRejected with
    ///      the gate's outcome and reason, when the gate does not return PASS.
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
    ///      is zero; registryId is zero or not on the allow-list; the serial is empty, longer
    ///      than the certificate contract allows or not canonical; the serial does not fit the
    ///      registry's format (`SerialFormatMismatch`); no carbon schema is configured; or the
    ///      (registryId, serial) pair already belongs to a certificate of either family (a GRO,
    ///      or a CLE it was bound to).
    ///      The programme type is attested: a value other than the one the attestors signed
    ///      yields FAIL_SIG. It is deliberately NOT checked against the energy-programme
    ///      allow-list (`setEnergyProgramme`), unlike `mintCLE`: that list holds the labels a
    ///      producer may DECLARE on a CLE (REC, GO, …), and a GRO's label is a carbon programme
    ///      (e.g. VCU) that the registry attestor signs as part of the subject (spec §8.3, B-12).
    ///      Consequence (spec §16): a GRO's label is only as good as its attestors; any value,
    ///      zero included, is accepted if they signed it.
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
    /// @dev Reverts if: the contract is paused; count is 0 or above MAX_CLE_PER_CALL;
    ///      `programmeType` is neither zero nor an allowed energy programme
    ///      (ProgrammeNotAllowed); the caller's balance is short.
    ///      Token ids are consecutive from `firstTokenId`; all certificates of the call reference
    ///      the same ledger consumption (`consumptionId`, of 100 * count units).
    ///      The certificates carry NO registry serial: one can be attached later, per
    ///      certificate, with `bindSerial`.
    ///      The programme type is DECLARED by the producer, from the allow-list; it is
    ///      confirmed by the registry attestor when a serial is bound.
    function mintCLE(uint256 count, bytes32 programmeType)
        external
        returns (uint256 firstTokenId, uint256 consumptionId);

    /// @notice Verify that a registry serial belongs to an existing CLE certificate and, on PASS,
    ///         attach it. One transaction. Anyone may submit: the result depends only on the
    ///         attestations, which name the token, the serial and the token's programme type.
    /// @dev Reverts (caller error) if: the contract is paused; registryId is zero or not on the
    ///      allow-list; the token does not exist (the certificate contract's
    ///      ERC721NonexistentToken); it is not a CLE; it already has a serial; it is retired;
    ///      the serial is empty, longer than the certificate contract allows or not canonical;
    ///      the serial does not fit the registry's format (`SerialFormatMismatch`); the
    ///      (registryId, serial) pair already belongs to a certificate of either family; or no
    ///      binding schema is configured.
    ///      Returns bound=false WITHOUT reverting, emitting SerialBindRejected with the gate's
    ///      outcome and reason, when the gate does not return PASS. In particular attestations
    ///      made for another programme type than the certificate's label yield FAIL_SIG.
    ///      On PASS emits CLESerialBound. The certificate's programme type is not changed.
    function bindSerial(
        uint256 tokenId,
        bytes32 registryId,
        string calldata serial,
        bytes32 povHash,
        PoVTypes.Attestation[] calldata attestations
    ) external returns (bool bound, PoVTypes.Outcome outcome);

    // ─── Views ──────────────────────────────────────────────────────────────────
    /// @notice keccak256("OPERATOR_ROLE"): registers, retires and configures devices.
    function OPERATOR_ROLE() external view returns (bytes32);
    /// @notice Longest delay of a default-admin hand-over (30 days).
    function MAX_DEFAULT_ADMIN_DELAY() external view returns (uint48);
    /// @notice keccak256("PAUSER_ROLE"): may pause, not unpause.
    function PAUSER_ROLE() external view returns (bytes32);
    function KWH_PER_ETT() external view returns (uint256);
    function ETT_PER_CLE() external view returns (uint256);
    /// @notice Most certificates one `mintCLE` call may mint; chosen so that the largest call
    ///         stays under 8,000,000 gas.
    function MAX_CLE_PER_CALL() external view returns (uint256);
    /// @notice Longest meter window accepted, in seconds (31 days).
    function MAX_WINDOW_SECONDS() external view returns (uint256);
    /// @notice How far in the future a device's validFrom may lie at registration: 1 day, so a
    ///         device can be registered the day before it is switched on. (A window can never
    ///         end in the future, so a future validFrom mints nothing early.)
    function MAX_VALID_FROM_LEAD() external view returns (uint256);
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
    /// @notice Whether serials of this registry id are accepted.
    function registryAllowed(bytes32 registryId) external view returns (bool);
    /// @notice The serial format of this registry id (see `setRegistryFormat`): 0 free (default),
    ///         1 no hyphen, n >= 2 exactly n fields.
    function registryFormat(bytes32 registryId) external view returns (uint8);
    /// @notice Number of serials of this registry ever used here (GRO issued + CLE bound). The
    ///         format can be changed only while it is zero.
    function registrySerialsUsed(bytes32 registryId) external view returns (uint256);
    /// @notice Whether a CLE may be labelled with this programme type (zero is always accepted
    ///         by `mintCLE` and reads false here).
    function energyProgrammeAllowed(bytes32 programmeType) external view returns (bool);

    /// @notice Device data; `producer` is zero for an unknown device.
    function getDevice(bytes32 deviceId) external view returns (Device memory);
    function deviceCount() external view returns (uint256);
    /// @notice Device ids in registration order, 0-based. Reverts when out of range.
    function deviceIdAt(uint256 index) external view returns (bytes32);
    function deviceCountOf(address producer) external view returns (uint256);
    function deviceOfProducerAt(address producer, uint256 index) external view returns (bytes32);
    /// @notice The device that carries, or last carried, this metadata hash; zero if none.
    function deviceOfMetadata(bytes32 metadataHash) external view returns (bytes32);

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

    /// @notice PoV subject of a meter window (what the attestors sign): the device, the producer
    ///         that receives the units, the window and the reading.
    function meterSubjectOf(
        bytes32 deviceId,
        address producer,
        uint64 windowStart,
        uint64 windowEnd,
        uint256 kWh
    ) external pure returns (bytes32);
    /// @notice PoV fact hash of a meter window (device + window, without the reading).
    function meterFactOf(bytes32 deviceId, uint64 windowStart, uint64 windowEnd) external pure returns (bytes32);
    /// @notice PoV subject of a carbon claim (the serial as spelled, hyphens included, and the
    ///         programme type are part of it).
    function carbonSubjectOf(
        bytes32 projectId,
        uint32 vintage,
        bytes32 registryId,
        string calldata serial,
        uint256 tCO2Amount,
        address beneficiary,
        bytes32 programmeType
    ) external pure returns (bytes32);
    /// @notice PoV fact hash of a carbon claim: keccak256(abi.encode(registryId, keccak256(S))),
    ///         S being the serial with its hyphens removed for a registry of format 0 (free,
    ///         default) or 1, and the serial as spelled, hyphens included, for format n >= 2.
    ///         Equal to `IEnergyCertificate.serialKey(registryId, serial)`.
    /// @dev `view` (it was `pure` before per-registry formats): it reads `registryFormat`.
    function carbonFactOf(bytes32 registryId, string calldata serial) external view returns (bytes32);
    /// @notice PoV subject of a serial binding: the token, the serial (as spelled, hyphens
    ///         included) and the programme type the token is labelled with.
    function bindSubjectOf(uint256 tokenId, bytes32 registryId, string calldata serial, bytes32 programmeType)
        external
        pure
        returns (bytes32);
    /// @notice PoV fact hash of a serial binding; equal to `carbonFactOf` (same format rule).
    /// @dev `view` (it was `pure` before per-registry formats).
    function bindFactOf(bytes32 registryId, string calldata serial) external view returns (bytes32);
}
