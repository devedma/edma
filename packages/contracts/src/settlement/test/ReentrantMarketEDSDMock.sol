// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {PoVTypes} from "../../libraries/PoVTypes.sol";
import {ITradeSettlement} from "../../interfaces/ITradeSettlement.sol";
import {IEDSD} from "../../interfaces/IEDSD.sol";

/// @title ReentrantMarketEDSDMock — test-only stand-in for EDSD that calls back into
///        TradeSettlement while a market milestone is released
/// @notice Implements only what TradeSettlement calls for market orders (every account is a
///         participant). During `release` it tries to re-enter the configured function and
///         records whether the call was refused and with what. Not for deployment.
contract ReentrantMarketEDSDMock {
    enum Mode { NONE, SETTLE, ALLOCATE, ACCEPT, REVOKE, CANCEL_MILESTONE }

    Mode public mode;
    bytes32 public targetOrder;
    bytes32 public targetMilestone;
    address public targetSub;
    bool public reentryAttempted;
    bool public reentrySucceeded;
    bytes public reentryError;

    mapping(bytes32 => uint256) public lockAmount;
    uint256 public releases;
    uint256 public lastRecipients;

    function arm(Mode mode_, bytes32 order, bytes32 milestone, address sub) external {
        mode = mode_;
        targetOrder = order;
        targetMilestone = milestone;
        targetSub = sub;
    }

    function transfersOpen() external pure returns (bool) {
        return false;
    }

    function isParticipant(address) external pure returns (bool) {
        return true;
    }

    function mintLocked(address, bytes32 lockId, uint256 amount, bytes32) external {
        lockAmount[lockId] = amount;
    }

    function reclaim(bytes32, bytes32) external {}

    function getLock(address controller, bytes32 lockId) external view returns (IEDSD.Lock memory) {
        uint256 amount = lockAmount[lockId];
        return IEDSD.Lock({
            controller: amount == 0 ? address(0) : controller,
            holder: address(0),
            amount: amount,
            state: amount == 0 ? IEDSD.LockState.NONE : IEDSD.LockState.LOCKED
        });
    }

    function release(bytes32 lockId, address[] calldata recipients, uint256[] calldata amounts)
        external
        returns (uint256 net)
    {
        releases += 1;
        lastRecipients = recipients.length;
        if (mode != Mode.NONE) {
            reentryAttempted = true;
            ITradeSettlement ts = ITradeSettlement(msg.sender);
            bytes memory data;
            if (mode == Mode.SETTLE) {
                PoVTypes.Attestation[] memory none = new PoVTypes.Attestation[](0);
                data = abi.encodeCall(ts.settle, (targetOrder, targetMilestone, bytes32(0), bytes32(0), none));
            } else if (mode == Mode.ALLOCATE) {
                data = abi.encodeCall(ts.allocate, (targetOrder, targetMilestone, targetSub, 1e4, true, bytes32(uint256(1))));
            } else if (mode == Mode.ACCEPT) {
                data = abi.encodeCall(ts.acceptAllocation, (targetOrder, targetMilestone, 0, bytes32(uint256(1))));
            } else if (mode == Mode.REVOKE) {
                data = abi.encodeCall(
                    ts.revokeAllocation,
                    (targetOrder, targetMilestone, 0, ITradeSettlement.RevokeReason.DISPUTE_DECISION, bytes32(uint256(1)))
                );
            } else {
                data = abi.encodeCall(ts.cancelMilestone, (targetOrder, targetMilestone, bytes32(uint256(1))));
            }
            (bool ok, bytes memory ret) = msg.sender.call(data);
            reentrySucceeded = ok;
            reentryError = ret;
        }
        uint256 paid;
        for (uint256 i = 0; i < amounts.length; ++i) paid += amounts[i];
        net = lockAmount[lockId] - paid;
    }
}
