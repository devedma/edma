// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

/// @title EnergySerial — the canonical form of a registry serial
/// @notice A registry serial is accepted on-chain only in ONE spelling, so that two strings that
///         a person reads as the same serial can never be two different keys:
///
///           - ASCII digits `0-9`, upper-case letters `A-Z` and the hyphen `-`, nothing else
///             (no lower case, no whitespace, no other punctuation, no non-ASCII bytes);
///           - at least one character (the caller bounds the length from above).
///
///         Whoever submits a serial converts it first: upper-case it, drop whitespace, and write
///         every separator the registry uses (`/`, `_`, `.`, space) as `-`. That conversion is an
///         off-chain convention the attestors of a registry must share; the chain only refuses
///         everything that is not already in the canonical alphabet.
///
///         KNOWN LIMIT. The check is about spelling, not meaning. A serial that names a RANGE of
///         units (`…-82392411-82392660-…`) is one string: two different strings whose ranges
///         overlap are two different keys here. That a new serial does not overlap a range
///         already issued is a duty of the registry attestor, off-chain.
library EnergySerial {
    /// @notice True when every byte of `serial` is `0-9`, `A-Z` or `-` and there is at least one.
    function isCanonical(bytes calldata serial) internal pure returns (bool) {
        uint256 length = serial.length;
        if (length == 0) return false;
        for (uint256 i = 0; i < length; ++i) {
            bytes1 c = serial[i];
            bool ok = (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5A) || c == 0x2D;
            if (!ok) return false;
        }
        return true;
    }
}
