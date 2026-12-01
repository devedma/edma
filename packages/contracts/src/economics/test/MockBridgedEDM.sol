// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Test-only stand-in for EDM as it exists on L2: an OP Stack OptimismMintableERC20.
///         Only the bridge can mint or burn; there is no `burn(uint256)` for holders.
contract MockBridgedEDM is ERC20 {
    address public immutable BRIDGE;

    error OnlyBridge();

    constructor(address bridge) ERC20("EDMA (bridged)", "EDM") {
        BRIDGE = bridge;
    }

    modifier onlyBridge() {
        if (msg.sender != BRIDGE) revert OnlyBridge();
        _;
    }

    function mint(address to, uint256 amount) external onlyBridge {
        _mint(to, amount);
    }

    function burn(address from, uint256 amount) external onlyBridge {
        _burn(from, amount);
    }
}
