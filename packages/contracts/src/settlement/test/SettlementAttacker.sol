// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {PoVTypes} from "../../libraries/PoVTypes.sol";
import {IPoVGate} from "../../interfaces/IPoVGate.sol";
import {ITradeSettlement} from "../../interfaces/ITradeSettlement.sol";

/// @title SettlementAttacker — test-only contract replaying the review's attacks on the new design
/// @notice The old design let a contract obtain a gate pass for one (order, milestone) and spend
///         it on another in the same transaction. Here the same shape of attack is attempted
///         against PoVGate + TradeSettlement. Not for deployment.
contract SettlementAttacker {
    uint256 public passes;

    /// @notice Call the gate directly, as if this contract were an application consumer.
    function verifyDirect(
        address gate,
        PoVTypes.Claim calldata claim,
        PoVTypes.Attestation[] calldata attestations
    ) external returns (PoVTypes.Result memory result) {
        result = IPoVGate(gate).verify(claim, attestations);
        if (result.outcome == PoVTypes.Outcome.PASS) passes += 1;
    }

    /// @notice The old PoC: obtain a pass for one subject, then settle a different milestone.
    function passThenSettle(
        address gate,
        address settlement,
        PoVTypes.Claim calldata claim,
        PoVTypes.Attestation[] calldata attestations,
        bytes32 targetOrder,
        bytes32 targetMilestone
    ) external returns (bool settled) {
        PoVTypes.Result memory r = IPoVGate(gate).verify(claim, attestations);
        require(r.outcome == PoVTypes.Outcome.PASS, r.reason);
        passes += 1;
        (settled, , ) =
            ITradeSettlement(settlement).settle(targetOrder, targetMilestone, claim.povHash, claim.factHash, attestations);
    }

    /// @notice Settle through the front door and report the result (no revert on rejection).
    function settleVia(
        address settlement,
        bytes32 orderId,
        bytes32 milestoneId,
        bytes32 povHash,
        bytes32 factHash,
        PoVTypes.Attestation[] calldata attestations
    ) external returns (bool settled, PoVTypes.Outcome outcome) {
        (settled, outcome, ) = ITradeSettlement(settlement).settle(orderId, milestoneId, povHash, factHash, attestations);
    }
}
