// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {CentMath} from "../CentMath.sol";

/// @title CentMathHarness — test only: the internal library CentMath, callable
/// @notice Every function forwards to CentMath unchanged. `feeBatch` and `splitBatch` evaluate many
///         inputs in one call, for the randomised tests and the comparison with the SDK.
contract CentMathHarness {
    uint256 public constant CENT = CentMath.CENT;
    uint256 public constant BPS = CentMath.BPS;

    function fee(uint256 amount, uint256 bps) external pure returns (uint256) {
        return CentMath.fee(amount, bps);
    }

    function floorCent(uint256 x) external pure returns (uint256) {
        return CentMath.floorCent(x);
    }

    function split(uint256 f) external pure returns (uint256 treasury, uint256 burn) {
        return CentMath.split(f);
    }

    function isWholeCents(uint256 x) external pure returns (bool) {
        return CentMath.isWholeCents(x);
    }

    function requireWholeCents(uint256 x) external pure {
        CentMath.requireWholeCents(x);
    }

    /// @notice `fees[i] = CentMath.fee(amounts[i], bps[i])`; the two arrays have equal length.
    function feeBatch(uint256[] calldata amounts, uint256[] calldata bps) external pure returns (uint256[] memory fees) {
        require(amounts.length == bps.length, "length mismatch");
        fees = new uint256[](amounts.length);
        for (uint256 i = 0; i < amounts.length; ++i) {
            fees[i] = CentMath.fee(amounts[i], bps[i]);
        }
    }

    /// @notice `(treasury[i], burn[i]) = CentMath.split(fees[i])`.
    function splitBatch(uint256[] calldata fees) external pure returns (uint256[] memory treasury, uint256[] memory burn) {
        treasury = new uint256[](fees.length);
        burn = new uint256[](fees.length);
        for (uint256 i = 0; i < fees.length; ++i) {
            (treasury[i], burn[i]) = CentMath.split(fees[i]);
        }
    }
}
