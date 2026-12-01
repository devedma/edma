// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

/// @title MockEnergyLedger — TEST ONLY. A ledger whose entry ids can be made to skip.
/// @notice EnergyApplication links a window into its list under the id it EXPECTS the ledger to
///         give the entry (entryCount + 1) and checks the id the ledger returns. The real ledger
///         always agrees; this one can be told to return another id, to reach LedgerOutOfSync.
///         Never deploy.
contract MockEnergyLedger {
    uint256 public constant KWH_PER_UNIT = 10;
    uint256 public entryCount;
    /// @notice Added to the id `mint` returns (0 = behave like the real ledger).
    uint256 public skew;
    mapping(address => uint256) public balanceOf;

    function setSkew(uint256 skew_) external {
        skew = skew_;
    }

    function mint(address producer, bytes32, uint64, uint64, uint256 kWh, bytes32) external returns (uint256) {
        entryCount += 1;
        balanceOf[producer] += kWh / KWH_PER_UNIT;
        return entryCount + skew;
    }
}
