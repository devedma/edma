// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

/// @title EnergySerial — the canonical form of a registry serial, and its key
/// @notice A registry serial is accepted on-chain only in ONE spelling, and two spellings that
///         a person reads as the same serial can never be two different keys.
///
///         Canonical spelling (`isCanonical`):
///           - ASCII digits `0-9`, upper-case letters `A-Z` and the hyphen `-`, nothing else
///             (no lower case, no whitespace, no other punctuation, no non-ASCII bytes);
///           - at least one character, and at least one that is not a hyphen;
///           - a hyphen only BETWEEN two alphanumeric characters: none at the start, none at the
///             end, never two in a row.
///         (The caller bounds the length from above.)
///
///         Key (`keyHash`). The hyphen is a separator a registry print-out may show, drop or
///         replace, so it does not take part in identity: uniqueness keys and PoV fact hashes
///         are computed over the serial WITH ITS HYPHENS REMOVED. `ABC-123`, `AB-C123` and
///         `ABC123` are three canonical spellings of one key; the first one registered holds it
///         and the other two are refused as already used. The certificate stores, and the
///         attestors sign (in the claim's subject), the spelling that was submitted.
///
///         Conversion, the off-chain convention the attestors of a registry must share. Whoever
///         submits a serial converts the registry's print-out first:
///           1. trim whitespace at both ends;
///           2. upper-case the letters;
///           3. write every separator inside the serial — whitespace, `/`, `_`, `.` — as `-`;
///           4. collapse a run of hyphens to one and drop hyphens at the two ends.
///         The chain converts nothing: it refuses everything that is not already canonical.
///         Because of `keyHash`, two converters that disagree on steps 3–4 still name the same
///         key; a converter that disagrees on the alphanumeric characters names another serial.
///
///         Per-registry format (`fitsFormat`, `keyHashFor`). The rules above are the FREE format
///         (`fieldCount == 0`, the default). The energy application's admin can give a registry a
///         fixed format instead (`EnergyApplication.setRegistryFormat`), before its first serial:
///           - `fieldCount == 1`: no hyphen at all; the key is the serial itself (identical to the
///             free-format key, as there is no hyphen to remove);
///           - `fieldCount >= 2`: exactly `fieldCount - 1` hyphens, i.e. `fieldCount` non-empty
///             fields (canonical spelling already forbids empty fields), and the key is computed
///             over the serial WITH its hyphens: `AB-1-23` and `AB-12-3` are two different units,
///             and a spelling with another number of hyphens is refused, not merged.
///
///         KNOWN LIMIT. The check is about spelling, not meaning. A serial that names a RANGE of
///         units (`…-82392411-82392660-…`) is one string: two different strings whose ranges
///         overlap are two different keys here. That a new serial does not overlap a range
///         already issued is a duty of the registry attestor, off-chain. Likewise, in the FREE
///         format, two serials that differ only in where a hyphen stands (`12-345` and `123-45`)
///         are ONE key: a registry whose serials have fields of no fixed width must be given a
///         fixed format (`fieldCount >= 2`) or must not rely on separators to tell serials apart.
library EnergySerial {
    /// @notice True when the canonical `serial` fits the registry format `fieldCount`:
    ///         0 (free) any canonical serial; 1 no hyphen; n >= 2 exactly n - 1 hyphens.
    ///         Assumes `serial` is canonical (checked separately), so no field is empty.
    function fitsFormat(bytes calldata serial, uint8 fieldCount) internal pure returns (bool) {
        if (fieldCount == 0) return true;
        uint256 hyphens;
        uint256 length = serial.length;
        for (uint256 i = 0; i < length; ++i) {
            if (serial[i] == 0x2D) ++hyphens;
        }
        return hyphens + 1 == fieldCount;
    }

    /// @notice The hash the uniqueness key and the fact hash of a serial are built on, for a
    ///         registry of format `fieldCount`: `keyHash(serial)` (hyphens removed) for the free
    ///         format (0) and for 1 (no hyphen to remove), keccak256 of the serial as spelled,
    ///         hyphens included, for n >= 2.
    function keyHashFor(bytes calldata serial, uint8 fieldCount) internal pure returns (bytes32) {
        return fieldCount >= 2 ? keccak256(serial) : keyHash(serial);
    }

    /// @notice True when `serial` is in canonical spelling: every byte is `0-9`, `A-Z` or `-`,
    ///         there is at least one byte, the first and the last byte are not `-`, and no two
    ///         `-` are adjacent (so at least one byte is alphanumeric).
    function isCanonical(bytes calldata serial) internal pure returns (bool) {
        uint256 length = serial.length;
        if (length == 0) return false;
        bool previousHyphen = true; // as if a hyphen preceded the serial: a leading one is refused
        for (uint256 i = 0; i < length; ++i) {
            bytes1 c = serial[i];
            if (c == 0x2D) {
                if (previousHyphen) return false; // leading or doubled
                previousHyphen = true;
            } else {
                bool alphanumeric = (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5A);
                if (!alphanumeric) return false;
                previousHyphen = false;
            }
        }
        return !previousHyphen; // trailing
    }

    /// @notice keccak256 of `serial` with every hyphen (0x2D) removed: what uniqueness keys and
    ///         fact hashes are built on. Pure hashing: it does not check that the serial is
    ///         canonical.
    function keyHash(bytes calldata serial) internal pure returns (bytes32 hash) {
        // Byte by byte in assembly: the bytes that are not hyphens are written, packed, to the
        // scratch space after the free memory pointer (not allocated: nothing is kept) and hashed.
        // In Solidity the same loop costs several times more, three times per claim.
        assembly ("memory-safe") {
            let start := mload(0x40)
            let out := start
            let offset := serial.offset
            let end := add(offset, serial.length)
            for {} lt(offset, end) { offset := add(offset, 1) } {
                let c := byte(0, calldataload(offset))
                if iszero(eq(c, 0x2d)) {
                    mstore8(out, c)
                    out := add(out, 1)
                }
            }
            hash := keccak256(start, sub(out, start))
        }
    }
}
