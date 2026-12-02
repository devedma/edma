// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";

import {IEnergyCertificate} from "../interfaces/IEnergyCertificate.sol";
import {EnergySerial} from "./EnergySerial.sol";

/// @dev The part of the energy application this contract reads: the serial format of a registry
///      (EnergyApplication.registryFormat), so that its uniqueness key is the application's.
interface IEnergySerialFormatSource {
    function registryFormat(bytes32 registryId) external view returns (uint8);
}

/// @title EnergyCertificate — CLE and GRO certificates (spec §8, B-4, B-5, B-8)
/// @notice See IEnergyCertificate. A plain ERC-721 with three additions: only the energy
///         application mints (and binds a registry serial to a CLE); a (registry, serial) pair
///         can be used once, network-wide and across both families, and only in its canonical
///         spelling (EnergySerial); and a certificate can be retired, after which it can never
///         move again.
///
///         Trust: the admin's only power is to name the energy application, once. The admin is
///         an immutable address, not a role: it cannot be renounced, transferred or lost.
///
///         Serial format. The application's admin sets a format per registry
///         (`EnergyApplication.setRegistryFormat`, locked after the registry's first serial).
///         This contract keeps no copy: it READS the format from the application whenever it
///         checks or keys a serial (`serialKey`, `mint`, `bindSerial`, `serialUsed`,
///         `tokenOfSerial`), so both contracts always compute the same key from one stored value.
///         Before the application is set, or if it has no code, every registry is free format.
/// @dev Not upgradeable. Its only external call is that `view` (STATICCALL) to the
///      application, set once by the admin (minting uses `_mint`, not `_safeMint`), so it has no
///      reentrancy surface. There is no burn: a retired certificate stays on record.
contract EnergyCertificate is ERC721, IEnergyCertificate {
    // ─── Storage layout ─────────────────────────────────────────────────────────
    /// @dev A Certificate as stored. The first two slots hold everything a plain CLE needs
    ///      besides its programme type; `retiredBy` and `retirementRef` are written only at
    ///      retirement, the registry fields only when the certificate has a serial, and
    ///      `bindRecordId` only when a serial is bound to a CLE.
    struct StoredCertificate {
        address issuedTo;
        uint64 mintedAt;
        Family family;
        bool retired;
        uint128 quantity;
        uint64 sourceConsumptionId;
        uint64 retiredAt;
        address retiredBy;
        bytes32 programmeType;
        bytes32 registryId;
        bytes32 recordId;
        bytes32 retirementRef;
        bytes32 bindRecordId;
        string serial;
    }

    // ─── Constants and immutables ───────────────────────────────────────────────
    /// @inheritdoc IEnergyCertificate
    uint256 public constant MAX_SERIAL_LENGTH = 128;
    /// @inheritdoc IEnergyCertificate
    address public immutable admin;

    // ─── State ──────────────────────────────────────────────────────────────────
    /// @inheritdoc IEnergyCertificate
    address public application;
    /// @inheritdoc IEnergyCertificate
    uint256 public certificateCount;
    /// @inheritdoc IEnergyCertificate
    uint256 public retiredCount;

    mapping(uint256 tokenId => StoredCertificate) private _certificates;
    mapping(bytes32 serialKey => uint256 tokenId) private _tokenOfSerial;
    mapping(Family => uint256) private _countOf;
    mapping(Family => uint256) private _retiredCountOf;
    mapping(Family => uint256) private _quantityOf;
    mapping(Family => uint256) private _retiredQuantityOf;

    /// @param admin_ May call `setApplication` once; has no other power. Non-zero.
    constructor(address admin_) ERC721("EDMA Energy Certificate", "EDMA-CERT") {
        if (admin_ == address(0)) revert ZeroAddress();
        admin = admin_;
    }

    // ─── Admin ──────────────────────────────────────────────────────────────────

    /// @inheritdoc IEnergyCertificate
    function setApplication(address application_) external {
        if (msg.sender != admin) revert NotAdmin(msg.sender);
        if (application != address(0)) revert ApplicationAlreadySet();
        if (application_ == address(0)) revert ZeroAddress();
        application = application_;
        emit ApplicationSet(application_);
    }

    // ─── Energy application only ────────────────────────────────────────────────

    /// @inheritdoc IEnergyCertificate
    function mint(address to, MintParams calldata p) external returns (uint256 tokenId) {
        if (msg.sender != application) revert NotApplication(msg.sender);
        if (to == address(0)) revert ZeroAddress();
        if (p.quantity == 0) revert ZeroQuantity();
        if (p.quantity > type(uint128).max || p.sourceConsumptionId > type(uint64).max) revert ValueOutOfRange();

        uint256 serialLength = bytes(p.serial).length;
        bool hasRegistry = p.registryId != bytes32(0);
        if (hasRegistry != (serialLength != 0)) revert RegistryReferenceIncomplete();
        if (serialLength > MAX_SERIAL_LENGTH) revert SerialTooLong(serialLength, MAX_SERIAL_LENGTH);
        if (hasRegistry && !EnergySerial.isCanonical(bytes(p.serial))) revert SerialNotCanonical();
        uint8 format = hasRegistry ? _formatOf(p.registryId) : 0;
        if (!EnergySerial.fitsFormat(bytes(p.serial), format)) revert SerialFormatMismatch(p.registryId, format);

        if (p.family == Family.CLE) {
            if (p.sourceConsumptionId == 0 || p.recordId != bytes32(0)) revert InvalidProvenance();
            // A CLE gets a registry serial only through `bindSerial`, never by declaration.
            if (hasRegistry) revert RegistryReferenceNotAllowed();
        } else if (p.family == Family.GRO) {
            if (p.recordId == bytes32(0) || p.sourceConsumptionId != 0) revert InvalidProvenance();
            if (!hasRegistry) revert RegistryReferenceRequired();
        } else {
            revert InvalidFamily();
        }

        tokenId = ++certificateCount;

        if (hasRegistry) {
            bytes32 key = _serialKey(p.registryId, p.serial, format);
            uint256 holder = _tokenOfSerial[key];
            if (holder != 0) revert SerialAlreadyUsed(p.registryId, p.serial, holder);
            _tokenOfSerial[key] = tokenId;
        }

        StoredCertificate storage c = _certificates[tokenId];
        c.issuedTo = to;
        c.mintedAt = uint64(block.timestamp);
        c.family = p.family;
        c.quantity = uint128(p.quantity);
        c.sourceConsumptionId = uint64(p.sourceConsumptionId);
        // Zero and empty values are not written: the slots are already clear.
        if (p.programmeType != bytes32(0)) c.programmeType = p.programmeType;
        if (p.recordId != bytes32(0)) c.recordId = p.recordId;
        if (hasRegistry) {
            c.registryId = p.registryId;
            c.serial = p.serial;
        }

        _countOf[p.family] += 1;
        _quantityOf[p.family] += p.quantity;

        _mint(to, tokenId);

        emit CertificateMinted(
            tokenId,
            to,
            p.family,
            p.quantity,
            p.programmeType,
            p.registryId,
            p.serial,
            p.recordId,
            p.sourceConsumptionId
        );
    }

    /// @inheritdoc IEnergyCertificate
    function bindSerial(
        uint256 tokenId,
        bytes32 registryId,
        string calldata serial,
        bytes32 bindRecordId
    ) external {
        if (msg.sender != application) revert NotApplication(msg.sender);
        _requireOwned(tokenId);
        StoredCertificate storage c = _certificates[tokenId];
        if (c.family != Family.CLE) revert NotCLE(tokenId);
        if (c.registryId != bytes32(0)) revert SerialAlreadyBound(tokenId);
        if (c.retired) revert CertificateIsRetired(tokenId);
        if (bindRecordId == bytes32(0)) revert ZeroRecordId();

        uint256 serialLength = bytes(serial).length;
        if (registryId == bytes32(0) || serialLength == 0) revert RegistryReferenceIncomplete();
        if (serialLength > MAX_SERIAL_LENGTH) revert SerialTooLong(serialLength, MAX_SERIAL_LENGTH);
        if (!EnergySerial.isCanonical(bytes(serial))) revert SerialNotCanonical();
        uint8 format = _formatOf(registryId);
        if (!EnergySerial.fitsFormat(bytes(serial), format)) revert SerialFormatMismatch(registryId, format);

        bytes32 key = _serialKey(registryId, serial, format);
        uint256 holder = _tokenOfSerial[key];
        if (holder != 0) revert SerialAlreadyUsed(registryId, serial, holder);
        _tokenOfSerial[key] = tokenId;

        c.registryId = registryId;
        c.serial = serial;
        c.bindRecordId = bindRecordId;

        emit SerialBound(tokenId, registryId, serial, bindRecordId);
    }

    // ─── Owner or approved ──────────────────────────────────────────────────────

    /// @inheritdoc IEnergyCertificate
    function retire(uint256 tokenId, bytes32 retirementRef) external {
        address owner = _requireOwned(tokenId);
        _checkAuthorized(owner, msg.sender, tokenId);
        StoredCertificate storage c = _certificates[tokenId];
        if (c.retired) revert CertificateRetiredAlready(tokenId);
        if (retirementRef == bytes32(0)) revert ZeroReference();

        // Drop the single-token approval before the flag is set (afterwards approvals revert).
        _approve(address(0), tokenId, address(0), false);

        c.retired = true;
        c.retirementRef = retirementRef;
        c.retiredAt = uint64(block.timestamp);
        c.retiredBy = msg.sender;

        retiredCount += 1;
        _retiredCountOf[c.family] += 1;
        _retiredQuantityOf[c.family] += c.quantity;

        emit CertificateRetired(tokenId, owner, msg.sender, c.family, c.quantity, retirementRef);
    }

    // ─── Views ──────────────────────────────────────────────────────────────────

    /// @inheritdoc IEnergyCertificate
    function getCertificate(uint256 tokenId) external view returns (Certificate memory c) {
        _requireOwned(tokenId);
        StoredCertificate storage s = _certificates[tokenId];
        c.family = s.family;
        c.quantity = s.quantity;
        c.programmeType = s.programmeType;
        c.registryId = s.registryId;
        c.serial = s.serial;
        c.recordId = s.recordId;
        c.bindRecordId = s.bindRecordId;
        c.sourceConsumptionId = s.sourceConsumptionId;
        c.issuedTo = s.issuedTo;
        c.mintedAt = s.mintedAt;
        c.retired = s.retired;
        c.retirementRef = s.retirementRef;
        c.retiredAt = s.retiredAt;
        c.retiredBy = s.retiredBy;
    }

    /// @inheritdoc IEnergyCertificate
    /// @dev False for a token that does not exist.
    function isRetired(uint256 tokenId) external view returns (bool) {
        return _certificates[tokenId].retired;
    }

    /// @inheritdoc IEnergyCertificate
    function serialUsed(bytes32 registryId, string calldata serial) external view returns (bool) {
        return _tokenOfSerial[serialKey(registryId, serial)] != 0;
    }

    /// @inheritdoc IEnergyCertificate
    function tokenOfSerial(bytes32 registryId, string calldata serial) external view returns (uint256) {
        return _tokenOfSerial[serialKey(registryId, serial)];
    }

    /// @inheritdoc IEnergyCertificate
    function isCanonicalSerial(string calldata serial) external pure returns (bool) {
        return EnergySerial.isCanonical(bytes(serial));
    }

    /// @inheritdoc IEnergyCertificate
    function serialKey(bytes32 registryId, string calldata serial) public view returns (bytes32) {
        return _serialKey(registryId, serial, _formatOf(registryId));
    }

    /// @inheritdoc IEnergyCertificate
    function registryFormatOf(bytes32 registryId) external view returns (uint8) {
        return _formatOf(registryId);
    }

    /// @inheritdoc IEnergyCertificate
    function countOf(Family family) external view returns (uint256) {
        return _countOf[family];
    }

    /// @inheritdoc IEnergyCertificate
    function retiredCountOf(Family family) external view returns (uint256) {
        return _retiredCountOf[family];
    }

    /// @inheritdoc IEnergyCertificate
    function quantityOf(Family family) external view returns (uint256) {
        return _quantityOf[family];
    }

    /// @inheritdoc IEnergyCertificate
    function retiredQuantityOf(Family family) external view returns (uint256) {
        return _retiredQuantityOf[family];
    }

    // ─── Internal ───────────────────────────────────────────────────────────────

    /// @dev The key of `serial` under the registry format `format` (EnergySerial.keyHashFor).
    function _serialKey(bytes32 registryId, string calldata serial, uint8 format) private pure returns (bytes32) {
        return keccak256(abi.encode(registryId, EnergySerial.keyHashFor(bytes(serial), format)));
    }

    /// @dev The application's format for `registryId`; free (0) while no application with code is
    ///      set. A set application that has code must answer: a failing read reverts, it never
    ///      falls back to another key.
    function _formatOf(bytes32 registryId) private view returns (uint8) {
        address app = application;
        if (app.code.length == 0) return 0;
        return IEnergySerialFormatSource(app).registryFormat(registryId);
    }

    /// @dev Every movement of a token goes through here (transfer, safeTransfer, and a burn if
    ///      one were ever added). A retired certificate cannot move. Minting is unaffected: a
    ///      token that does not exist yet is not retired.
    function _update(address to, uint256 tokenId, address auth) internal override returns (address) {
        if (_certificates[tokenId].retired) revert CertificateIsRetired(tokenId);
        return super._update(to, tokenId, auth);
    }

    /// @dev A retired certificate cannot be given a new approval (clearing one is allowed).
    function _approve(address to, uint256 tokenId, address auth, bool emitEvent) internal override {
        if (to != address(0) && _certificates[tokenId].retired) revert CertificateIsRetired(tokenId);
        super._approve(to, tokenId, auth, emitEvent);
    }
}
