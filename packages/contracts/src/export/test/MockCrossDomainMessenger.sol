// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

/// @title MockCrossDomainMessenger — test-only model of an OP Stack CrossDomainMessenger
/// @notice Hardhat runs one chain, so the tests deploy two of these: one plays the
///         L2CrossDomainMessenger (the exporter sends into it), the other the
///         L1CrossDomainMessenger together with the OptimismPortal in front of it (it calls the
///         mirror). The "L1" instance relays messages that were sent into its `other` instance.
///         Not for deployment.
/// @dev Modelled on optimism/packages/contracts-bedrock (the copy in this workspace):
///      src/universal/CrossDomainMessenger.sol, src/L1/L1CrossDomainMessenger.sol,
///      src/L1/OptimismPortal2.sol (finalizeWithdrawalTransaction) and src/libraries/SafeCall.sol.
///
///      What is the same as the real thing:
///        - sendMessage records (sender, target, minGasLimit, message) and emits SentMessage;
///        - FIRST delivery of a message (`relayMessage` for an index that was not delivered yet)
///          is the portal finalizing the withdrawal: it reverts unless the transaction can give
///          the messenger `baseGas(message, minGasLimit)` (SafeCall.callWithMinGas), marks the
///          withdrawal finalized, calls the messenger and IGNORES whether that call reverted;
///        - the messenger's part, in the order of `CrossDomainMessenger.relayMessage`:
///            · reverts while paused;
///            · a call that does not come from the portal is a replay and reverts unless the
///              message is marked failed ("message cannot be replayed"); anyone may replay;
///            · reverts for an unsafe target (the messenger itself);
///            · reverts if the message already succeeded;
///            · with too little gas to give the target `minGasLimit` and still finish
///              (SafeCall.hasMinGas(minGasLimit, RELAY_RESERVED_GAS + RELAY_GAS_CHECK_BUFFER)),
///              or when re-entered during a relay, marks the message FAILED and RETURNS — it
///              does not revert;
///            · otherwise sets xDomainMsgSender, calls the target with all gas but
///              RELAY_RESERVED_GAS, resets xDomainMsgSender to 0x…dEaD, and marks the message
///              successful or failed. A failing target never reverts the relay;
///        - xDomainMessageSender() reverts while no message is being relayed;
///        - baseGas() and the RELAY_* / MIN_GAS_* constants: same formula, same values;
///        - consequence copied faithfully: a first delivery whose messenger call REVERTS (unsafe
///          target) leaves the withdrawal finalized and the message neither successful nor
///          failed — it is lost for ever.
///      What is different or missing: a message is identified by its index in the other
///      instance's list, not by a hash; one `paused` flag stands for SuperchainConfig.paused()
///      (which pauses portal and messenger together); no proving, no finality delay, no ETH
///      value, no message versions, no gas-estimation address; the messenger's own execution
///      costs differ from the real contract's (only what the TARGET is given and uses is
///      comparable, and the real L1 messenger sits behind a proxy).
///      Test-only additions, none of which exists on a real messenger: `setPaused`,
///      `relayWithBaseGas`, `relayWithExactGas`, `relayStrict` (bubbles the target's revert so
///      tests can assert the error), `forceRelay` (delivers a message again even after success)
///      and `relayCrafted` (delivers arbitrary calldata with an arbitrary cross-domain sender);
///      the last two ignore the pause and all bookkeeping.
contract MockCrossDomainMessenger {
    address internal constant DEFAULT_SENDER = 0x000000000000000000000000000000000000dEaD;

    // Same names and values as CrossDomainMessenger.
    uint64 public constant RELAY_CONSTANT_OVERHEAD = 200_000;
    uint64 public constant MIN_GAS_DYNAMIC_OVERHEAD_NUMERATOR = 64;
    uint64 public constant MIN_GAS_DYNAMIC_OVERHEAD_DENOMINATOR = 63;
    uint64 public constant MIN_GAS_CALLDATA_OVERHEAD = 16;
    uint64 public constant RELAY_CALL_OVERHEAD = 40_000;
    uint64 public constant RELAY_RESERVED_GAS = 40_000;
    uint64 public constant RELAY_GAS_CHECK_BUFFER = 5_000;

    struct Message {
        address sender;
        address target;
        uint32 minGasLimit;
        bytes message;
    }

    /// @dev Gas figures of the last call to a target, in one slot that is never zero, so that
    ///      updating it fits in RELAY_RESERVED_GAS like the real messenger's bookkeeping does.
    struct LastRelay {
        uint128 gasUsed;
        uint128 gasGiven;
    }

    Message[] private _sent;
    MockCrossDomainMessenger public other;

    address private _xDomainMsgSender = DEFAULT_SENDER;
    mapping(uint256 index => bool) public successfulMessages;
    mapping(uint256 index => bool) public failedMessages;
    /// @notice OptimismPortal2.finalizedWithdrawals: the first delivery was made.
    mapping(uint256 index => bool) public finalizedWithdrawals;
    /// @notice Stands for SuperchainConfig.paused(), which L1CrossDomainMessenger.paused() returns.
    bool public paused;

    LastRelay private _last = LastRelay({gasUsed: 0, gasGiven: 1});

    event SentMessage(address indexed target, address sender, bytes message, uint256 messageNonce, uint256 gasLimit);
    event RelayedMessage(uint256 indexed index);
    event FailedRelayedMessage(uint256 indexed index);
    /// @notice The portal's event: `success` is false when the messenger's call reverted.
    event WithdrawalFinalized(uint256 indexed index, bool success);

    function setOther(MockCrossDomainMessenger other_) external {
        other = other_;
    }

    /// @notice Test control: pause or unpause, as the rollup's guardian would.
    function setPaused(bool paused_) external {
        paused = paused_;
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

    /// @notice CrossDomainMessenger.baseGas: the gas limit the messenger asks the portal for, so
    ///         that the target can be given `minGasLimit`.
    function baseGas(bytes memory message, uint32 minGasLimit) public pure returns (uint64) {
        return RELAY_CONSTANT_OVERHEAD + (uint64(message.length) * MIN_GAS_CALLDATA_OVERHEAD)
            + ((uint64(minGasLimit) * MIN_GAS_DYNAMIC_OVERHEAD_NUMERATOR) / MIN_GAS_DYNAMIC_OVERHEAD_DENOMINATOR)
            + RELAY_CALL_OVERHEAD + RELAY_RESERVED_GAS + RELAY_GAS_CHECK_BUFFER;
    }

    // ─── Receiving side ─────────────────────────────────────────────────────────
    function xDomainMessageSender() external view returns (address) {
        require(_xDomainMsgSender != DEFAULT_SENDER, "CrossDomainMessenger: xDomainMessageSender is not set");
        return _xDomainMsgSender;
    }

    /// @notice Gas consumed by the last call to a target (the CALL and everything inside it).
    function lastRelayGasUsed() external view returns (uint256) {
        return _last.gasUsed;
    }

    /// @notice Gas limit of the last call to a target (what the target was given).
    function lastRelayGasGiven() external view returns (uint256) {
        return _last.gasGiven;
    }

    /// @notice Deliver message `index` of the other messenger. The first call for an index is
    ///         the portal finalizing the withdrawal; every later call is a replay made directly
    ///         on the messenger, which anyone may do for a failed message.
    /// @return success True if the target's call succeeded.
    function relayMessage(uint256 index) external returns (bool success) {
        Message memory m = other.sentMessage(index);
        if (!finalizedWithdrawals[index]) return _finalize(index, m, 0);
        return _relay(index, m, false);
    }

    /// @notice First delivery in which the messenger gets exactly `baseGas(message, minGasLimit)`
    ///         — the least the portal can hand it. With that, the real gas accounting gives the
    ///         target at least `minGasLimit`.
    function relayWithBaseGas(uint256 index) external returns (bool success) {
        Message memory m = other.sentMessage(index);
        require(!finalizedWithdrawals[index], "OptimismPortal: withdrawal has already been finalized");
        return _finalize(index, m, baseGas(m.message, m.minGasLimit));
    }

    /// @dev The messenger's `relayMessage` as the portal calls it. Callable by this contract only.
    function relayFromPortal(uint256 index, Message calldata m) external returns (bool) {
        require(msg.sender == address(this), "MockMessenger: portal only");
        return _relay(index, m, true);
    }

    /// @notice Test-only: like a relay, but reverts with the target's revert data (and so leaves
    ///         no trace when the target fails).
    function relayStrict(uint256 index) external {
        Message memory m = other.sentMessage(index);
        require(!paused, "CrossDomainMessenger: paused");
        require(!successfulMessages[index], "CrossDomainMessenger: message has already been relayed");
        (bool success, bytes memory ret) = _call(m.sender, m.target, m.message, gasleft() - RELAY_RESERVED_GAS);
        if (!success) _bubble(ret);
        finalizedWithdrawals[index] = true;
        _mark(index, true);
    }

    /// @notice Test-only: relay giving the target exactly the message's minGasLimit — the least
    ///         the real messenger guarantees. Marks the message failed (replayable) if that is
    ///         too little.
    function relayWithExactGas(uint256 index) external returns (bool success) {
        Message memory m = other.sentMessage(index);
        require(!paused, "CrossDomainMessenger: paused");
        require(!successfulMessages[index], "CrossDomainMessenger: message has already been relayed");
        finalizedWithdrawals[index] = true;
        (success, ) = _call(m.sender, m.target, m.message, m.minGasLimit);
        _mark(index, success);
    }

    /// @notice Test-only: deliver message `index` again, even if it already succeeded.
    function forceRelay(uint256 index) external {
        Message memory m = other.sentMessage(index);
        (bool success, bytes memory ret) = _call(m.sender, m.target, m.message, gasleft() - RELAY_RESERVED_GAS);
        if (!success) _bubble(ret);
    }

    /// @notice Test-only: deliver arbitrary calldata as if `sender` had sent it on the other chain.
    function relayCrafted(address sender, address target, bytes calldata message) external {
        (bool success, bytes memory ret) = _call(sender, target, message, gasleft() - RELAY_RESERVED_GAS);
        if (!success) _bubble(ret);
    }

    // ─── Internals ──────────────────────────────────────────────────────────────
    /// @dev OptimismPortal2.finalizeWithdrawalTransaction, reduced to what matters here.
    ///      `exactGas` = 0 passes all remaining gas to the messenger, as the portal does.
    function _finalize(uint256 index, Message memory m, uint256 exactGas) private returns (bool success) {
        require(!paused, "OptimismPortal: paused");
        // SafeCall.callWithMinGas(messenger, gasLimit = baseGas, …) reverts when the transaction
        // cannot supply the gas limit of the withdrawal. Nothing is marked: try again with more.
        require(_hasMinGas(baseGas(m.message, m.minGasLimit), 0), "SafeCall: Not enough gas");
        finalizedWithdrawals[index] = true;
        try this.relayFromPortal{gas: exactGas == 0 ? gasleft() : exactGas}(index, m) returns (bool ok) {
            success = ok;
            emit WithdrawalFinalized(index, true);
        } catch {
            // The portal does not revert: the withdrawal stays finalized, the message is neither
            // successful nor failed, and so can never be delivered.
            emit WithdrawalFinalized(index, false);
        }
    }

    /// @dev CrossDomainMessenger.relayMessage, same checks in the same order.
    function _relay(uint256 index, Message memory m, bool fromPortal) private returns (bool success) {
        require(!paused, "CrossDomainMessenger: paused");
        if (fromPortal) {
            assert(!failedMessages[index]);
        } else {
            require(failedMessages[index], "CrossDomainMessenger: message cannot be replayed");
        }
        require(!_isUnsafeTarget(m.target), "CrossDomainMessenger: cannot send message to blocked system address");
        require(!successfulMessages[index], "CrossDomainMessenger: message has already been relayed");

        if (
            !_hasMinGas(m.minGasLimit, RELAY_RESERVED_GAS + RELAY_GAS_CHECK_BUFFER)
                || _xDomainMsgSender != DEFAULT_SENDER
        ) {
            failedMessages[index] = true;
            emit FailedRelayedMessage(index);
            return false;
        }

        (success, ) = _call(m.sender, m.target, m.message, gasleft() - RELAY_RESERVED_GAS);
        _mark(index, success);
    }

    /// @dev L1CrossDomainMessenger._isUnsafeTarget: the messenger itself or the portal (here one
    ///      contract plays both).
    function _isUnsafeTarget(address target) private view returns (bool) {
        return target == address(this);
    }

    /// @dev SafeCall.hasMinGas: gas × 63 ≥ minGas × 64 + 63 × (40_000 + reservedGas).
    function _hasMinGas(uint256 minGas, uint256 reservedGas) private view returns (bool) {
        return gasleft() * 63 >= minGas * 64 + 63 * (40_000 + reservedGas);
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
        _last = LastRelay({gasUsed: uint128(before - gasleft()), gasGiven: uint128(gasForTarget)});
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
