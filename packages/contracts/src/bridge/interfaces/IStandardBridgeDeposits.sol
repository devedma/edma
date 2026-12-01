// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

/// @notice The one getter of the OP Stack StandardBridge that EDMA contracts read: the amount of
///         `localToken` the bridge holds in escrow for the pair (localToken, remoteToken).
///         (`mapping(address => mapping(address => uint256)) public deposits` in
///         src/universal/StandardBridge.sol.)
interface IStandardBridgeDeposits {
    function deposits(address localToken, address remoteToken) external view returns (uint256);
}
