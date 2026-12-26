// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Test-only stand-in for EDM on Ethereum: a plain ERC-20 with 18 decimals and a fixed
///         supply minted to the deployer, and NO burn function — the least favourable
///         assumption about the real L1 EDM, which is not in this repository. Used by the tests
///         and by the devnet proof (script/bridge). Never deploy it on a public network.
contract StandInL1EDM is ERC20 {
    constructor(uint256 supply) ERC20("EDMA (stand-in, test only)", "EDM") {
        _mint(msg.sender, supply);
    }
}

/// @notice Test-only: calls a bridge from a contract, to exercise `onlyEOA`.
contract BridgeCaller {
    function call(address target, bytes calldata data) external returns (bytes memory) {
        (bool ok, bytes memory ret) = target.call(data);
        if (!ok) {
            assembly {
                revert(add(ret, 0x20), mload(ret))
            }
        }
        return ret;
    }
}
