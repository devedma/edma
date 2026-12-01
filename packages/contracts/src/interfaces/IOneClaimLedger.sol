// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

/// @title IOneClaimLedger — one fact, one valid record, for every application and network
/// @notice The reason the PoV core lives on its own chain: attestor signatures can be checked
///         anywhere, but only one ledger can say that a fact has not been used before.
///         Written only by the gate. A claimed key is never released.
interface IOneClaimLedger {
    event FactClaimed(bytes32 indexed uniquenessKey, bytes32 indexed recordId, bytes32 indexed appId);

    /// @notice Claim `uniquenessKey` for `recordId`. Only the gate. Reverts if already claimed.
    function claim(bytes32 uniquenessKey, bytes32 recordId, bytes32 appId) external;

    function isClaimed(bytes32 uniquenessKey) external view returns (bool);
    /// @notice The record that claimed the key; zero if free.
    function claimedBy(bytes32 uniquenessKey) external view returns (bytes32 recordId);
    function claimCount() external view returns (uint256);
    function gate() external view returns (address);
}
