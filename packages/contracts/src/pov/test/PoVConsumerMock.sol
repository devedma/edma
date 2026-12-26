// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {PoVTypes} from "../../libraries/PoVTypes.sol";
import {IPoVGate} from "../../interfaces/IPoVGate.sol";

/// @title PoVConsumerMock — test-only application contract
/// @notice Calls the gate and acts on the verdict in the same transaction, the way a real
///         application consumer does. Not for deployment.
contract PoVConsumerMock {
    IPoVGate public immutable gate;

    PoVTypes.Outcome public lastOutcome;
    bytes32 public lastRecordId;
    bytes32 public lastUniquenessKey;
    string public lastReason;
    uint256 public actedCount;

    event Verified(PoVTypes.Outcome outcome, bytes32 recordId, bytes32 uniquenessKey, string reason);

    constructor(IPoVGate gate_) {
        gate = gate_;
    }

    function submit(
        PoVTypes.Claim calldata claim,
        PoVTypes.Attestation[] calldata attestations
    ) external returns (PoVTypes.Result memory result) {
        result = gate.verify(claim, attestations);
        lastOutcome = result.outcome;
        lastRecordId = result.recordId;
        lastUniquenessKey = result.uniquenessKey;
        lastReason = result.reason;
        if (result.outcome == PoVTypes.Outcome.PASS) actedCount += 1;
        emit Verified(result.outcome, result.recordId, result.uniquenessKey, result.reason);
    }
}
