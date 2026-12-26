// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title ExportTestToken — test-only ERC-20 for the export example tests. Not for deployment.
contract ExportTestToken is ERC20 {
    constructor() ERC20("Export Test Token", "XTT") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}
