// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {PoVTypes} from "../../libraries/PoVTypes.sol";

/// @title MockEnergyGate — TEST ONLY. A gate that answers whatever the test tells it to.
/// @notice Used to reach the branches of EnergyApplication that the real gate never takes
///         (a PASS without a record id) and to prove that a path does not call the gate at all
///         (`verifyCalls` stays unchanged). Never deploy.
contract MockEnergyGate {
    address public immutable registry;
    uint256 public verifyCalls;

    PoVTypes.Outcome public nextOutcome;
    bytes32 public nextRecordId;
    bool public autoRecordId;
    string public nextReason;

    constructor(address registry_) {
        registry = registry_;
    }

    /// @notice Answer every `verify` with this outcome and record id.
    function setResult(PoVTypes.Outcome outcome, bytes32 recordId, string calldata reason) external {
        nextOutcome = outcome;
        nextRecordId = recordId;
        nextReason = reason;
        autoRecordId = false;
    }

    /// @notice Answer every `verify` with PASS and a fresh, non-zero record id.
    function setPassWithFreshRecords() external {
        nextOutcome = PoVTypes.Outcome.PASS;
        autoRecordId = true;
    }

    function verify(
        PoVTypes.Claim calldata claim,
        PoVTypes.Attestation[] calldata
    ) external returns (PoVTypes.Result memory result) {
        verifyCalls += 1;
        result.outcome = nextOutcome;
        result.recordId = autoRecordId ? keccak256(abi.encode(claim, verifyCalls)) : nextRecordId;
        result.reason = nextReason;
    }
}
