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
///      once, by the network admin of the gate's registry (the exporter and the mirror reference
///      each other, so one of the two addresses has to be set after deployment).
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
    // How the floors are sized (decision D-27 of the specification; re-sized for Ethereum's
    // Glamsterdam/Amsterdam fork, live on Sepolia since 6 Oct 2026).
    //
    // Amsterdam (EIP-8037) charges state creation as "state gas": 1,530 gas per byte of new
    // state, so a storage slot written for the first time costs ≈ 88,000 gas more than before
    // (64 bytes × 1,530 = 97,920 state gas, less the old SSTORE-set price; measured: 87,950 to
    // 88,670 per fresh slot across the six message types). The mirror's handlers write almost
    // only fresh slots, so their cost on L1 grew 3–5 ×. The figures below are the L1 target's
    // gas measured on a local post-Amsterdam L1 (geth v1.17.10 + Lighthouse v8.3.3, Gloas from
    // epoch 1, op-contracts v9.0.0, real L1CrossDomainMessenger behind its proxy) on
    // 2 Dec 2026 — testnet/README.md section 8.1, `testnet/smoke/message-gas.js`, call traces
    // of the finalize transactions. "Worst case" is the case that writes the most fresh slots.
    //
    // Rule: floor ≥ 1.5 × the Amsterdam worst case, rounded up (to 50,000 below 1 M, 100,000
    // above; per attestor to 5,000). test/export/PoVExport.test.js ("gas") holds the measured
    // figures, checks the rule, and checks on the local EVM (pre-Amsterdam) that the handlers
    // still cost what they cost when the Amsterdam figures were taken — a code change that makes
    // them dearer fails there and calls for a new measurement on an Amsterdam L1.
    // If a later fork raises the price of state again, these floors must be re-measured.
    //
    // Effect on L2: none worth counting. On L2 the messenger only folds `minGasLimit` into the
    // withdrawal's gas limit (`baseGas`, pure arithmetic) and the L2ToL1MessagePasser stores one
    // hash whatever the value; nothing is charged per unit of `minGasLimit` (unlike L1→L2
    // deposits, which are metered). What a larger floor costs is on L1: the finalizing
    // transaction must carry a gas LIMIT of at least ≈ minGasLimit × (64/63)² + 0.3 M.

    /// @inheritdoc IPoVExporter
    /// @dev Worst case of `PoVMirror.receiveRecord`: the first record of a subject with every
    ///      field non-zero — 13 fresh slots (one-claim key, nine slots of fields, meta, two of
    ///      the subject's top group). Amsterdam: 1,443,929 gas measured (300,569 before the
    ///      fork, the same message); a record joining or replacing an earlier one of its subject
    ///      writes fewer fresh slots and costs less. 2,200,000 = 1.52 × 1,443,929.
    ///      (Pre-Amsterdam floor: 450,000.)
    uint32 public constant MIN_RECORD_GAS_LIMIT = 2_200_000;

    /// @inheritdoc IPoVExporter
    /// @dev Worst case of `PoVMirror.receiveStatus`: a status that arrives before its record
    ///      (one fresh slot, the record's meta): 117,146 gas on Amsterdam (rehearsal of
    ///      2 Dec 2026, relayed at the floor; before measuring it was bounded at 133,004 =
    ///      local-EVM 29,304 + one fresh slot 88,700 + 15,000 for dearer cold accesses, and the
    ///      floor was set on that bound). A revocation of a mirrored record (no fresh slot):
    ///      38,396 (23,996 before the fork). 250,000 = 2.13 × 117,146 (1.88 × the bound); the
    ///      rule alone would give 200,000; the higher value is the one proven at the floor on
    ///      the Amsterdam L1 and costs nothing on L2. (Pre-Amsterdam floor: 100,000 — below the
    ///      status-first case on Amsterdam.)
    uint32 public constant MIN_STATUS_GAS_LIMIT = 250_000;

    /// @inheritdoc IPoVExporter
    /// @dev `PoVMirror.receiveAttestors` writes 1 + 2 × n fresh slots for n attestors (the
    ///      array length, then attestor and role of each), so its cost is linear in n:
    ///      Amsterdam measured 342,348 gas for one attestor and 3,659,803 for 16, i.e.
    ///      121,184 + 221,164 × n. The floor of a call is
    ///      ATTESTORS_BASE_GAS_LIMIT + ATTESTOR_GAS_LIMIT × n: 1.5 × the slope rounded up to
    ///      335,000, 1.5 × the intercept rounded up to 200,000 — 1.56 × at n = 1, 1.54 × at
    ///      n = 2, 1.52 × at n = 16. n is bounded by the gate's MAX_ATTESTATIONS (16).
    uint32 public constant ATTESTORS_BASE_GAS_LIMIT = 200_000;

    /// @inheritdoc IPoVExporter
    uint32 public constant ATTESTOR_GAS_LIMIT = 335_000;

    /// @inheritdoc IPoVExporter
    /// @dev The per-call floor for the longest list the gate allows (16 attestors):
    ///      200,000 + 16 × 335,000 = 5,560,000 = 1.52 × 3,659,803. Enough for any record.
    ///      (Pre-Amsterdam: a flat 1,200,000.)
    uint32 public constant MIN_ATTESTORS_GAS_LIMIT = ATTESTORS_BASE_GAS_LIMIT + ATTESTOR_GAS_LIMIT * 16;

    /// @inheritdoc IPoVExporter
    /// @dev Bound so that every accepted message can be finalized by one L1 transaction: at
    ///      10,000,000 the portal must forward ≈ 10.2 M + 0.3 M to the messenger, the finalize
    ///      transaction needs ≈ 10.9 M, below EIP-7825's per-transaction cap of 16,777,216 (on
    ///      Amsterdam that cap bounds execution gas only, so this holds under either reading).
    ///      (Pre-Amsterdam: 2,000,000, which no longer admits the 16-attestor floor.)
    uint32 public constant MAX_GAS_LIMIT = 10_000_000;

    IPoVGate private immutable _gate;
    ICrossDomainMessenger private immutable _messenger;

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
    }

    // ─── One-time setup ─────────────────────────────────────────────────────────
    /// @inheritdoc IPoVExporter
    function setMirror(address mirror_) external {
        // The registry's network admin of the moment, not the deployer: if the mirror is not
        // set at deployment, the power to set it follows the network admin hand-over instead of
        // staying with a deployer key for ever.
        if (msg.sender != _gate.registry().networkAdmin()) revert NotNetworkAdmin(msg.sender);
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
        if (_exports[recordId].count == 0) revert RecordNotExported(recordId);

        (address[] memory attestors, bytes32[] memory roles) = _gate.getRecordAttestors(recordId);
        _checkGas(minGasLimit, _attestorsFloor(attestors.length));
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
    function isStatusStale(bytes32 recordId) external view returns (bool) {
        ExportState storage s = _exports[recordId];
        if (s.count == 0) return false;
        return _gate.getRecord(recordId).status != s.lastStatus;
    }

    /// @inheritdoc IPoVExporter
    function minAttestorsGasLimit(bytes32 recordId) external view returns (uint32) {
        (address[] memory attestors, ) = _gate.getRecordAttestors(recordId);
        return _attestorsFloor(attestors.length);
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

    /// @dev Floor for a list of `count` attestors. The gate holds at most MAX_ATTESTATIONS (16),
    ///      so the result is at most MIN_ATTESTORS_GAS_LIMIT and never overflows.
    function _attestorsFloor(uint256 count) private pure returns (uint32) {
        return uint32(ATTESTORS_BASE_GAS_LIMIT + ATTESTOR_GAS_LIMIT * count);
    }

    function _bump(bytes32 recordId, PoVTypes.RecordStatus status) private returns (uint64 nonce) {
        ExportState storage s = _exports[recordId];
        nonce = s.count + 1;
        s.count = nonce;
        s.lastStatus = status;
    }
}
