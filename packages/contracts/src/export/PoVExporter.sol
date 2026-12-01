// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {PoVTypes} from "../libraries/PoVTypes.sol";
import {IPoVGate} from "../interfaces/IPoVGate.sol";
import {IPoVExporter} from "../interfaces/IPoVExporter.sol";
import {IPoVMirror} from "../interfaces/IPoVMirror.sol";
import {ICrossDomainMessenger} from "./interfaces/ICrossDomainMessenger.sol";

/// @title PoVExporter — sends PoV records from EDMA L2 to the PoVMirror on Ethereum L1
/// @notice Spec §2.4 (X-1, X-2), decision D-20: the first export path is a native OP Stack
///         message to Ethereum. See IPoVExporter for the integrator documentation.
/// @dev Deployed on L2. Not upgradeable, no owner. The only privileged action is `setMirror`,
///      once, by the deployer (the exporter and the mirror reference each other, so one of the
///      two addresses has to be set after deployment).
///
///      OP Stack behaviour relied on (optimism/packages/contracts-bedrock, checked in source):
///        - `CrossDomainMessenger.sendMessage` records `msg.sender` (this contract) as the
///          sender of the message; on L1 `xDomainMessageSender()` returns it during the relay.
///        - `relayMessage` gives the target at least `_minGasLimit` gas (SafeCall.hasMinGas)
///          or marks the message failed; a failed message can be replayed by anyone with more
///          gas (`failedMessages` branch of `relayMessage`); a successful one cannot be
///          relayed again (`successfulMessages`).
///        - The withdrawal itself is finalized by `OptimismPortal2.finalizeWithdrawalTransaction`
///          with `SafeCall.callWithMinGas(target, gasLimit, …)`, which REVERTS when the
///          finalizing transaction cannot supply `gasLimit`. A message whose gas limit exceeds
///          what one L1 transaction can carry could therefore never be finalized — the reason
///          for MAX_GAS_LIMIT.
contract PoVExporter is IPoVExporter {
    /// @inheritdoc IPoVExporter
    /// @dev Worst case measured for `PoVMirror.receiveRecord` (first receipt, all storage slots
    ///      fresh) with the mock messenger: 278,195 gas including the CALL itself
    ///      (test/export/PoVExport.test.js, "gas"; 255,695 before the record carried
    ///      `attestorsHash` and a version). The real L1 messenger is behind a proxy, so
    ///      the mirror's `xDomainMessageSender()` call costs several thousand gas more there.
    ///      400,000 leaves ~44% headroom over the measured figure; the test fails if the
    ///      measurement exceeds 300,000 or the headroom drops below 30%.
    uint32 public constant MIN_RECORD_GAS_LIMIT = 400_000;

    /// @inheritdoc IPoVExporter
    /// @dev Worst case measured for `PoVMirror.receiveStatus`: 29,003 gas (status arriving
    ///      before the record, fresh slot).
    uint32 public constant MIN_STATUS_GAS_LIMIT = 100_000;

    /// @inheritdoc IPoVExporter
    /// @dev Worst case measured for `PoVMirror.receiveAttestors`: a record with 16 attestors
    ///      (the gate's MAX_ATTESTATIONS), all 33 storage slots fresh — 756,622 gas including the
    ///      CALL itself (test/export/PoVExport.test.js, "gas"; 123,574 for two attestors).
    ///      1,200,000 leaves ~58% headroom; same rule as the record floor: the test fails if
    ///      the measurement exceeds 900,000 or the headroom drops below 30%.
    uint32 public constant MIN_ATTESTORS_GAS_LIMIT = 1_200_000;

    /// @inheritdoc IPoVExporter
    /// @dev Far below the L1 transaction gas cap, so every accepted message can be finalized.
    uint32 public constant MAX_GAS_LIMIT = 2_000_000;

    IPoVGate private immutable _gate;
    ICrossDomainMessenger private immutable _messenger;
    address private immutable _deployer;

    /// @inheritdoc IPoVExporter
    address public mirror;

    struct ExportState {
        uint64 count;                      // messages sent for the record = last nonce
        PoVTypes.RecordStatus lastStatus;  // status carried by the last message
    }

    mapping(bytes32 recordId => ExportState) private _exports;

    /// @param gate_      The PoV gate on this chain.
    /// @param messenger_ The L2CrossDomainMessenger (predeploy 0x4200…0007 on OP Stack chains).
    constructor(IPoVGate gate_, ICrossDomainMessenger messenger_) {
        if (address(gate_) == address(0) || address(messenger_) == address(0)) revert ZeroAddress();
        _gate = gate_;
        _messenger = messenger_;
        _deployer = msg.sender;
    }

    // ─── One-time setup ─────────────────────────────────────────────────────────
    /// @inheritdoc IPoVExporter
    function setMirror(address mirror_) external {
        if (msg.sender != _deployer) revert NotDeployer(msg.sender);
        if (mirror != address(0)) revert MirrorAlreadySet();
        if (mirror_ == address(0)) revert ZeroAddress();
        mirror = mirror_;
        emit MirrorSet(mirror_);
    }

    // ─── Export ─────────────────────────────────────────────────────────────────
    /// @inheritdoc IPoVExporter
    function exportRecord(bytes32 recordId, uint32 minGasLimit) external returns (uint64 nonce) {
        address target = _target();
        _checkGas(minGasLimit, MIN_RECORD_GAS_LIMIT);

        PoVTypes.Record memory rec = _gate.getRecord(recordId);
        if (rec.status == PoVTypes.RecordStatus.NONE) revert RecordNotFound(recordId);
        bytes32 hash = _gate.recordHash(recordId);

        nonce = _bump(recordId, rec.status);
        emit RecordExported(recordId, hash, rec.status, nonce, msg.sender);

        _messenger.sendMessage(
            target, abi.encodeCall(IPoVMirror.receiveRecord, (rec, _gate.RECORD_VERSION(), hash, nonce)), minGasLimit
        );
    }

    /// @inheritdoc IPoVExporter
    function exportStatus(bytes32 recordId, uint32 minGasLimit) external returns (uint64 nonce) {
        address target = _target();
        _checkGas(minGasLimit, MIN_STATUS_GAS_LIMIT);
        if (_exports[recordId].count == 0) revert RecordNotExported(recordId);

        // An exported record exists on the gate forever, so the status is VALID or REVOKED.
        PoVTypes.RecordStatus status = _gate.getRecord(recordId).status;

        nonce = _bump(recordId, status);
        emit StatusExported(recordId, status, nonce, msg.sender);

        _messenger.sendMessage(target, abi.encodeCall(IPoVMirror.receiveStatus, (recordId, status, nonce)), minGasLimit);
    }

    /// @inheritdoc IPoVExporter
    function exportAttestors(bytes32 recordId, uint32 minGasLimit) external {
        address target = _target();
        _checkGas(minGasLimit, MIN_ATTESTORS_GAS_LIMIT);
        if (_exports[recordId].count == 0) revert RecordNotExported(recordId);

        (address[] memory attestors, bytes32[] memory roles) = _gate.getRecordAttestors(recordId);
        emit AttestorsExported(recordId, keccak256(abi.encode(attestors, roles)), attestors.length, msg.sender);

        _messenger.sendMessage(
            target, abi.encodeCall(IPoVMirror.receiveAttestors, (recordId, attestors, roles)), minGasLimit
        );
    }

    // ─── Views ──────────────────────────────────────────────────────────────────
    /// @inheritdoc IPoVExporter
    function exportCount(bytes32 recordId) external view returns (uint64) {
        return _exports[recordId].count;
    }

    /// @inheritdoc IPoVExporter
    function lastExportedStatus(bytes32 recordId) external view returns (PoVTypes.RecordStatus) {
        return _exports[recordId].lastStatus;
    }

    /// @inheritdoc IPoVExporter
    function GATE() external view returns (address) {
        return address(_gate);
    }

    /// @inheritdoc IPoVExporter
    function MESSENGER() external view returns (address) {
        return address(_messenger);
    }

    // ─── Internals ──────────────────────────────────────────────────────────────
    function _target() private view returns (address target) {
        target = mirror;
        if (target == address(0)) revert MirrorNotSet();
    }

    function _checkGas(uint32 given, uint32 minimum) private pure {
        if (given < minimum) revert GasLimitTooLow(given, minimum);
        if (given > MAX_GAS_LIMIT) revert GasLimitTooHigh(given, MAX_GAS_LIMIT);
    }

    function _bump(bytes32 recordId, PoVTypes.RecordStatus status) private returns (uint64 nonce) {
        ExportState storage s = _exports[recordId];
        nonce = s.count + 1;
        s.count = nonce;
        s.lastStatus = status;
    }
}
