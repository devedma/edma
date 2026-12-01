// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";

/// @title IOptimismMintableERC20
/// @notice The interface the OP Stack StandardBridge looks for (by ERC-165) to decide that a
///         token is minted and burned by the bridge instead of being escrowed. Copied without
///         change from optimism/packages/contracts-bedrock
///         src/universal/interfaces/IOptimismMintableERC20.sol (the function set, and therefore
///         the interface id 0xec4fc8e3, is the same in the October 2024 checkout the devnet runs
///         and on the `develop` branch read on 1 Dec 2026).
/// @dev `bridge()` is deliberately not `view` here, as upstream; implementations make it `view`.
interface IOptimismMintableERC20 is IERC165 {
    function remoteToken() external view returns (address);

    function bridge() external returns (address);

    function mint(address _to, uint256 _amount) external;

    function burn(address _from, uint256 _amount) external;
}

/// @title ILegacyMintableERC20
/// @notice The pre-Bedrock L2 token interface (interface id 0x1d1d8b63). The bridge still checks
///         it FIRST: a token that claims it is paired through `l1Token()`, and
///         `L2StandardBridge.withdraw` / `withdrawTo` read `l1Token()` unconditionally.
interface ILegacyMintableERC20 is IERC165 {
    function l1Token() external view returns (address);

    function mint(address _to, uint256 _amount) external;

    function burn(address _from, uint256 _amount) external;
}
