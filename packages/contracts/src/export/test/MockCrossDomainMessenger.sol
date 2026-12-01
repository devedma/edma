// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

/// @title MockCrossDomainMessenger — test-only model of an OP Stack CrossDomainMessenger
/// @notice Hardhat runs one chain, so the tests deploy two of these: one plays the
///         L2CrossDomainMessenger (the exporter sends into it), the other the
///         L1CrossDomainMessenger (it calls the mirror). The "L1" instance relays messages that
///         were sent into its `other` instance. Not for deployment.
/// @dev Semantics copied from optimism/packages/contracts-bedrock/src/universal/
///      CrossDomainMessenger.sol:
///        - sendMessage stores (nonce, msg.sender, target, minGasLimit, message) and emits
///          SentMessage;
///        - relayMessage sets xDomainMsgSender to the original sender for the duration of the
///          call to the target and resets it to 0x…dEaD; xDomainMessageSender() reverts while
///          no message is being relayed;
///        - a failed call does not revert the relay: the message is marked failed and can be
///          relayed again; a successful message cannot be relayed again;
///        - the target is given at least minGasLimit gas (the relay reverts if the transaction
///          cannot afford that, as the portal's callWithMinGas does on the first relay).
///      Not modelled: proving and finalizing the withdrawal on the portal, the delay, pausing,
///      ETH value, message hashing/versioning.
///      Test-only additions: `relayStrict` (bubbles the target's revert so tests can assert the
///      error), `relayWithExactGas`, `forceRelay` (delivers a message again even after success)
///      and `relayCrafted` (delivers arbitrary calldata with an arbitrary cross-domain sender).
contract MockCrossDomainMessenger {
    address internal constant DEFAULT_SENDER = 0x000000000000000000000000000000000000dEaD;

    struct Message {
        address sender;
        address target;
        uint32 minGasLimit;
        bytes message;
    }

    Message[] private _sent;
    MockCrossDomainMessenger public other;

    address private _xDomainMsgSender = DEFAULT_SENDER;
    mapping(uint256 index => bool) public successfulMessages;
    mapping(uint256 index => bool) public failedMessages;

    /// @notice Gas consumed by the last call to a target (the CALL and everything inside it).
    uint256 public lastRelayGasUsed;

    event SentMessage(address indexed target, address sender, bytes message, uint256 messageNonce, uint256 gasLimit);
    event RelayedMessage(uint256 indexed index);
    event FailedRelayedMessage(uint256 indexed index);

    function setOther(MockCrossDomainMessenger other_) external {
        other = other_;
    }

    // ─── Sending side ───────────────────────────────────────────────────────────
    function sendMessage(address target, bytes calldata message, uint32 minGasLimit) external payable {
        require(msg.value == 0, "MockMessenger: value not modelled");
        _sent.push(Message({sender: msg.sender, target: target, minGasLimit: minGasLimit, message: message}));
        emit SentMessage(target, msg.sender, message, _sent.length - 1, minGasLimit);
    }

    function sentCount() external view returns (uint256) {
        return _sent.length;
    }

    function sentMessage(uint256 index) external view returns (Message memory) {
        return _sent[index];
    }

    // ─── Receiving side ─────────────────────────────────────────────────────────
    function xDomainMessageSender() external view returns (address) {
        require(_xDomainMsgSender != DEFAULT_SENDER, "CrossDomainMessenger: xDomainMessageSender is not set");
        return _xDomainMsgSender;
    }

    /// @notice Relay message `index` of the other messenger the way the real messenger does:
    ///         never reverts because the target reverted.
    function relayMessage(uint256 index) external returns (bool success) {
        Message memory m = other.sentMessage(index);
        require(!successfulMessages[index], "CrossDomainMessenger: message has already been relayed");
        _requireMinGas(m.minGasLimit);
        (success, ) = _call(m.sender, m.target, m.message, gasleft() - 40_000);
        _mark(index, success);
    }

    /// @notice Like relayMessage, but reverts with the target's revert data.
    function relayStrict(uint256 index) external {
        Message memory m = other.sentMessage(index);
        require(!successfulMessages[index], "CrossDomainMessenger: message has already been relayed");
        _requireMinGas(m.minGasLimit);
        (bool success, bytes memory ret) = _call(m.sender, m.target, m.message, gasleft() - 40_000);
        if (!success) _bubble(ret);
        _mark(index, true);
    }

    /// @notice Relay giving the target exactly the message's minGasLimit — the least the real
    ///         messenger guarantees. Marks the message failed (replayable) if that is too little.
    function relayWithExactGas(uint256 index) external returns (bool success) {
        Message memory m = other.sentMessage(index);
        require(!successfulMessages[index], "CrossDomainMessenger: message has already been relayed");
        (success, ) = _call(m.sender, m.target, m.message, m.minGasLimit);
        _mark(index, success);
    }

    /// @notice Test-only: deliver message `index` again, even if it already succeeded.
    function forceRelay(uint256 index) external {
        Message memory m = other.sentMessage(index);
        (bool success, bytes memory ret) = _call(m.sender, m.target, m.message, gasleft() - 40_000);
        if (!success) _bubble(ret);
    }

    /// @notice Test-only: deliver arbitrary calldata as if `sender` had sent it on the other chain.
    function relayCrafted(address sender, address target, bytes calldata message) external {
        (bool success, bytes memory ret) = _call(sender, target, message, gasleft() - 40_000);
        if (!success) _bubble(ret);
    }

    // ─── Internals ──────────────────────────────────────────────────────────────
    /// @dev The first relay of a real message is made by OptimismPortal2.finalizeWithdrawalTransaction
    ///      through SafeCall.callWithMinGas, which reverts when the transaction cannot give the
    ///      messenger the gas the message asked for. Same inequality as SafeCall.hasMinGas. It
    ///      also keeps eth_estimateGas honest: without it the estimator would settle on a gas
    ///      amount at which the relay "succeeds" by marking the message failed.
    function _requireMinGas(uint256 minGasLimit) private view {
        require(
            gasleft() * 63 >= minGasLimit * 64 + 63 * (40_000 + 45_000),
            "MockMessenger: not enough gas to honour minGasLimit"
        );
    }

    function _call(
        address sender,
        address target,
        bytes memory message,
        uint256 gasForTarget
    ) private returns (bool success, bytes memory ret) {
        require(_xDomainMsgSender == DEFAULT_SENDER, "MockMessenger: reentrant relay");
        _xDomainMsgSender = sender;
        uint256 before = gasleft();
        (success, ret) = target.call{gas: gasForTarget}(message);
        lastRelayGasUsed = before - gasleft();
        _xDomainMsgSender = DEFAULT_SENDER;
    }

    function _mark(uint256 index, bool success) private {
        if (success) {
            successfulMessages[index] = true;
            emit RelayedMessage(index);
        } else {
            failedMessages[index] = true;
            emit FailedRelayedMessage(index);
        }
    }

    function _bubble(bytes memory ret) private pure {
        assembly {
            revert(add(ret, 0x20), mload(ret))
        }
    }
}
