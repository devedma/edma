// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";

/// @notice Test-only EDM whose holders can really burn (ERC20Burnable). Anyone can mint.
contract MockBurnableEDM is ERC20Burnable {
    constructor() ERC20("EDMA (burnable)", "EDM") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}
