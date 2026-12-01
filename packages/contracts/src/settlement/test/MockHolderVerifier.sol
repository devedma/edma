// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {IHolderVerifier} from "../../interfaces/IEDSD.sol";

/// @notice Test-only allow-list implementing IHolderVerifier.
contract MockHolderVerifier is IHolderVerifier {
    mapping(address => bool) public isVerified;

    function setVerified(address holder, bool verified) external {
        isVerified[holder] = verified;
    }
}
