// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

/// @title ICrossDomainMessenger — the part of the OP Stack messenger the PoV export uses
/// @notice Subset of `CrossDomainMessenger` (optimism: packages/contracts-bedrock/src/universal/
///         CrossDomainMessenger.sol), implemented by `L2CrossDomainMessenger` (predeploy
///         0x4200000000000000000000000000000000000007 on every OP Stack L2) and by
///         `L1CrossDomainMessenger` (a proxy on L1, one per rollup).
interface ICrossDomainMessenger {
    /// @notice Send `message` to `target` on the other chain. The call on the other chain is
    ///         made by that chain's messenger with at least `minGasLimit` gas.
    function sendMessage(address target, bytes calldata message, uint32 minGasLimit) external payable;

    /// @notice The account that called `sendMessage` on the other chain for the message being
    ///         executed right now. Reverts when no message is being executed.
    function xDomainMessageSender() external view returns (address);
}
