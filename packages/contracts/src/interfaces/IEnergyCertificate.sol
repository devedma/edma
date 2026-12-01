// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

/// @title IEnergyCertificate — tradable, retirable energy and carbon certificates
/// @notice Spec §8 (B-4, B-5, B-8). An ERC-721 ("EDMA Energy Certificate", "EDMA-CERT"); the
///         ERC-721 functions themselves are not repeated here. Two families:
///
///           CLE (clean energy)  one certificate = 1 MWh. `quantity` is the number of ETT units
///                               consumed for it, always 100 (100 units x 10 kWh = 1 MWh).
///                               `sourceConsumptionId` names the consumption in the ETT ledger.
///           GRO (carbon)        one certificate = one external registry serial (or serial block).
///                               `quantity` is the number of WHOLE tonnes of CO2 it stands for
///                               (no decimals: registries issue whole-tonne units). `recordId`
///                               names the PoV record that authorised it.
///
///         Certificates are minted only by the energy application contract, which is set once.
///
///         Admin. `admin` is fixed at deployment (immutable) and has ONE power, usable once:
///         `setApplication`. There is no admin role to hand over, renounce or lose.
///
///         Registry reference (registry id + serial; both or neither). A serial is accepted only
///         in its canonical spelling: ASCII `0-9`, `A-Z` and `-`, 1..MAX_SERIAL_LENGTH bytes
///         (see `isCanonicalSerial`); anything else reverts with `SerialNotCanonical`.
///           GRO  mandatory, given at mint; the PoV record `recordId` vouches for it.
///           CLE  never given at mint. A CLE is minted WITHOUT an external registry binding; a
///                serial can be attached later, once, through `bindSerial`, which the application
///                calls only after a PoV PASS for exactly that token and that serial
///                (`bindRecordId` names the record). Nobody can attach a serial by declaring it.
///
///         Programme type (REC, SREC, GO, VCU, …).
///           GRO  attested: it is part of what the attestors of the carbon claim signed.
///           CLE  declared by the producer at mint, where the application accepts only an energy
///                programme from its admin's allow-list (or zero: unlabelled). It becomes
///                attested when a serial is bound: the registry attestor signs the label
///                together with the token and the serial, so a bound CLE (`bindRecordId` set)
///                carries a confirmed programme type and an unbound one only a declared one.
///                This contract stores what the application passes; the rules are enforced there.
///
///         Invariants:
///           C-1  a (registryId, serial) pair belongs to at most one certificate, of either
///                family, for ever (retirement does not free it). Serials are compared byte for
///                byte, and only canonical serials are stored, so letter case, whitespace and
///                other punctuation cannot make a second key for the same serial.
///                KNOWN LIMIT: a serial that names a range of units is one opaque string. Two
///                different strings with overlapping ranges are two keys; refusing the second is
///                a duty of the registry attestor, off-chain. Likewise two registry ids that
///                mean the same registry would be two key spaces: the application accepts only
///                registry ids on its admin's allow-list.
///           C-2  retirement is permanent; a retired certificate cannot be transferred, approved
///                or retired again. It is never burned: the token stays as the public record.
///           C-3  token ids are sequential from 1; certificateCount() is the highest id.
///           C-4  this contract's serial mapping is the SINGLE source of truth for the uniqueness
///                of a (registryId, serial) pair across both families. (The PoV gate keeps one
///                uniqueness key per purpose, and GRO issuance and CLE binding are different
///                purposes, so the gate alone would let one serial back one of each.)
///           C-5  a certificate's registry reference, once set, never changes.
interface IEnergyCertificate {
    enum Family { NONE, CLE, GRO }

    struct Certificate {
        Family family;
        uint256 quantity;             // CLE: ETT units consumed (100). GRO: whole tCO2.
        bytes32 programmeType;        // optional, e.g. keccak256("REC"); zero = none.
                                      // GRO: attested. CLE: declared at mint, attested once a
                                      // serial is bound (bindRecordId != 0).
        bytes32 registryId;           // external registry, e.g. keccak256("VERRA"); zero = none (unbound CLE)
        string serial;                // serial in that registry; empty exactly when registryId is zero
        bytes32 recordId;             // PoV record that authorised the issue (GRO); zero for CLE
        bytes32 bindRecordId;         // PoV record that bound the serial (bound CLE); zero otherwise
        uint256 sourceConsumptionId;  // EnergyLedger consumption (CLE); zero for GRO
        address issuedTo;             // first owner
        uint64 mintedAt;
        bool retired;
        bytes32 retirementRef;        // set at retirement, e.g. hash of the retirement statement
        uint64 retiredAt;
        address retiredBy;            // owner or approved operator that retired it
    }

    /// @notice What the application passes to `mint`.
    struct MintParams {
        Family family;
        uint256 quantity;
        bytes32 programmeType;
        bytes32 registryId;
        string serial;
        bytes32 recordId;
        uint256 sourceConsumptionId;
    }

    event ApplicationSet(address indexed application);
    event CertificateMinted(
        uint256 indexed tokenId,
        address indexed to,
        Family indexed family,
        uint256 quantity,
        bytes32 programmeType,
        bytes32 registryId,
        string serial,
        bytes32 recordId,
        uint256 sourceConsumptionId
    );
    /// @notice A registry serial was attached to an existing CLE certificate.
    /// @dev The application emits its own, differently named event for the same fact
    ///      (IEnergyApplication.CLESerialBound, which also carries the programme type).
    event SerialBound(
        uint256 indexed tokenId, bytes32 indexed registryId, string serial, bytes32 indexed bindRecordId
    );
    event CertificateRetired(
        uint256 indexed tokenId,
        address indexed owner,
        address indexed retiredBy,
        Family family,
        uint256 quantity,
        bytes32 retirementRef
    );

    error ZeroAddress();
    error NotAdmin(address caller);
    error NotApplication(address caller);
    error ApplicationAlreadySet();
    error InvalidFamily();
    error ZeroQuantity();
    error ZeroReference();
    /// @dev Registry id without a serial or a serial without a registry id.
    error RegistryReferenceIncomplete();
    error RegistryReferenceRequired();
    error RegistryReferenceNotAllowed();
    error ZeroRecordId();
    error NotCLE(uint256 tokenId);
    error SerialAlreadyBound(uint256 tokenId);
    error SerialTooLong(uint256 length, uint256 max);
    /// @dev The serial has a byte outside `0-9`, `A-Z`, `-`.
    error SerialNotCanonical();
    /// @dev `tokenId` is the certificate that holds the serial. Same layout as
    ///      IEnergyApplication.SerialAlreadyUsed.
    error SerialAlreadyUsed(bytes32 registryId, string serial, uint256 tokenId);
    error InvalidProvenance();
    /// @dev `retire` on a certificate that is already retired.
    error CertificateRetiredAlready(uint256 tokenId);
    /// @dev A retired certificate cannot move, be approved or get a serial.
    error CertificateIsRetired(uint256 tokenId);
    error ValueOutOfRange();

    // ─── Admin ──────────────────────────────────────────────────────────────────
    /// @notice Name the energy application: the only contract that may mint.
    ///         Callable once, by the admin fixed at deployment; non-zero. It cannot be changed.
    function setApplication(address application) external;

    // ─── Energy application only ────────────────────────────────────────────────
    /// @notice Mint one certificate to `to`.
    /// @dev Reverts unless: caller is the application; `to` non-zero; family is CLE or GRO;
    ///      0 < quantity < 2^128; registryId and serial are both set or both empty; the serial is at most
    ///      MAX_SERIAL_LENGTH bytes and canonical; the (registryId, serial) pair is unused;
    ///      CLE: sourceConsumptionId non-zero, recordId zero, NO registry reference;
    ///      GRO: recordId non-zero, sourceConsumptionId zero, registry reference present.
    ///      Uses plain `_mint` (no `onERC721Received` callback): minting never hands control to
    ///      the recipient.
    function mint(address to, MintParams calldata params) external returns (uint256 tokenId);

    /// @notice Attach a registry serial to an existing CLE certificate. Once per certificate.
    /// @dev Reverts unless: caller is the application; the token exists, is a CLE, has no serial
    ///      yet and is not retired; registryId and bindRecordId are non-zero; the serial is
    ///      1..MAX_SERIAL_LENGTH bytes and canonical; the (registryId, serial) pair is unused by any
    ///      certificate of either family. The contract does not look at the PoV gate: the
    ///      application is trusted to pass the record id of a PASS it has just obtained.
    function bindSerial(uint256 tokenId, bytes32 registryId, string calldata serial, bytes32 bindRecordId)
        external;

    // ─── Owner or approved ──────────────────────────────────────────────────────
    /// @notice Retire a certificate for good. Callable by the token's owner, the address approved
    ///         for the token, or an operator approved for all of the owner's tokens.
    /// @dev Reverts if the token does not exist, the caller is not authorised, the certificate is
    ///      already retired or `retirementRef` is zero. Clears the token's approval. From then on
    ///      every transfer and every new approval of the token reverts.
    function retire(uint256 tokenId, bytes32 retirementRef) external;

    // ─── Views ──────────────────────────────────────────────────────────────────
    function MAX_SERIAL_LENGTH() external view returns (uint256);
    function admin() external view returns (address);
    function application() external view returns (address);
    /// @notice Certificate data. Reverts for a token that does not exist.
    function getCertificate(uint256 tokenId) external view returns (Certificate memory);
    function isRetired(uint256 tokenId) external view returns (bool);
    /// @notice True when a certificate (of either family, retired or not) holds this serial.
    function serialUsed(bytes32 registryId, string calldata serial) external view returns (bool);
    /// @notice Token holding this serial, or 0.
    function tokenOfSerial(bytes32 registryId, string calldata serial) external view returns (uint256);
    /// @notice True when `serial` is non-empty and made only of ASCII `0-9`, `A-Z` and `-`
    ///         (upper case only, no whitespace). It does not look at the length limit.
    function isCanonicalSerial(string calldata serial) external pure returns (bool);
    /// @notice keccak256(abi.encode(registryId, keccak256(bytes(serial)))). Serials are compared
    ///         byte for byte; only canonical serials are ever stored. The function itself hashes
    ///         whatever it is given.
    function serialKey(bytes32 registryId, string calldata serial) external pure returns (bytes32);
    /// @notice Certificates ever minted (the highest token id).
    function certificateCount() external view returns (uint256);
    function countOf(Family family) external view returns (uint256);
    function retiredCount() external view returns (uint256);
    function retiredCountOf(Family family) external view returns (uint256);
    /// @notice Sum of `quantity` over all certificates of a family (retired ones included).
    function quantityOf(Family family) external view returns (uint256);
    /// @notice Sum of `quantity` over the retired certificates of a family.
    function retiredQuantityOf(Family family) external view returns (uint256);
}
