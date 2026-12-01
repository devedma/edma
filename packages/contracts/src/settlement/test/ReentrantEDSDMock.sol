// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {PoVTypes} from "../../libraries/PoVTypes.sol";
import {ITradeSettlement} from "../../interfaces/ITradeSettlement.sol";
import {IEDSD} from "../../interfaces/IEDSD.sol";

/// @title ReentrantEDSDMock — test-only stand-in for EDSD that calls back into TradeSettlement
/// @notice Implements only what TradeSettlement calls. During `release` it tries to re-enter the
///         configured TradeSettlement function and records whether the call was refused.
///         Not for deployment.
contract ReentrantEDSDMock {
    enum Mode { NONE, SETTLE, CANCEL_MILESTONE, CANCEL_ORDER, FUND }

    Mode public mode;
    bytes32 public targetOrder;
    bytes32 public targetMilestone;
    bool public reentryAttempted;
    bool public reentrySucceeded;
    bytes public reentryError;

    mapping(bytes32 => uint256) public lockAmount;
    uint256 public releases;

    function arm(Mode mode_, bytes32 order, bytes32 milestone) external {
        mode = mode_;
        targetOrder = order;
        targetMilestone = milestone;
    }

    function mintLocked(address, bytes32 lockId, uint256 amount, bytes32) external {
        lockAmount[lockId] = amount;
    }

    function reclaim(bytes32, bytes32) external {}

    /// @dev TradeSettlement reads the lock state before `settle` asks the gate and before it
    ///      reclaims. This mock reports every minted lock as LOCKED.
    function getLock(address controller, bytes32 lockId) external view returns (IEDSD.Lock memory) {
        uint256 amount = lockAmount[lockId];
        return IEDSD.Lock({
            controller: amount == 0 ? address(0) : controller,
            holder: address(0),
            amount: amount,
            state: amount == 0 ? IEDSD.LockState.NONE : IEDSD.LockState.LOCKED
        });
    }

    function release(bytes32 lockId, address[] calldata, uint256[] calldata feeAmounts) external returns (uint256 net) {
        releases += 1;
        if (mode != Mode.NONE) {
            reentryAttempted = true;
            ITradeSettlement ts = ITradeSettlement(msg.sender);
            bytes memory data;
            if (mode == Mode.SETTLE) {
                PoVTypes.Attestation[] memory none = new PoVTypes.Attestation[](0);
                data = abi.encodeCall(ts.settle, (targetOrder, targetMilestone, bytes32(0), bytes32(0), none));
            } else if (mode == Mode.CANCEL_MILESTONE) {
                data = abi.encodeCall(ts.cancelMilestone, (targetOrder, targetMilestone, bytes32(uint256(1))));
            } else if (mode == Mode.CANCEL_ORDER) {
                data = abi.encodeCall(ts.cancelOrder, (targetOrder, bytes32(uint256(1))));
            } else {
                data = abi.encodeCall(ts.fundOrder, (targetOrder, bytes32(uint256(1))));
            }
            (bool ok, bytes memory ret) = msg.sender.call(data);
            reentrySucceeded = ok;
            reentryError = ret;
        }
        uint256 fees;
        for (uint256 i = 0; i < feeAmounts.length; ++i) fees += feeAmounts[i];
        net = lockAmount[lockId] - fees;
    }
}
