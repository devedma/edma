// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

/// @title IOneClaimLedger — one record per uniqueness key, for ever, for every application and network
/// @notice The reason the PoV core lives on its own chain: attestor signatures can be checked
///         anywhere, but only one ledger can say that a fact has not been used before.
///         Written only by the gate. A claimed key is never released, not even when the record
///         that claimed it is REVOKED: a revoked fact cannot be claimed again.
/// @dev This interface declares every external function, event and custom error of OneClaimLedger.
interface IOneClaimLedger {
    error NotDeployer();
    error NotGate();
    error ZeroAddress();
    error ZeroRecordId();
    error GateAlreadySet();
    /// @notice `setGate` was given a contract whose `ledger()` is not this ledger (or that has
    ///         no `ledger()` at all, such as an account without code).
    error GateLedgerMismatch(address gate);
    error AlreadyClaimed(bytes32 uniquenessKey, bytes32 recordId);

    event FactClaimed(bytes32 indexed uniquenessKey, bytes32 indexed recordId, bytes32 indexed appId);
    event GateSet(address indexed gate);

    /// @notice Fix the gate allowed to claim keys. Only the deployer, only once, non-zero, and
    ///         only a gate whose `ledger()` is this ledger (`GateLedgerMismatch` otherwise).
    function setGate(address gate) external;

    /// @notice Claim `uniquenessKey` for `recordId`. Only the gate. Reverts if already claimed.
    function claim(bytes32 uniquenessKey, bytes32 recordId, bytes32 appId) external;

    function isClaimed(bytes32 uniquenessKey) external view returns (bool);
    /// @notice The record that claimed the key; zero if free.
    function claimedBy(bytes32 uniquenessKey) external view returns (bytes32 recordId);
    function claimCount() external view returns (uint256);
    function gate() external view returns (address);
    /// @notice The account that deployed the ledger; its only power is the one-time `setGate`.
    function deployer() external view returns (address);
}
