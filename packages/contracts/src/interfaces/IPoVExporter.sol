// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {PoVTypes} from "../libraries/PoVTypes.sol";

/// @title IPoVExporter — sends PoV records and their status from EDMA L2 to Ethereum L1
/// @notice Lives on EDMA L2. Anyone may call it: whoever wants a record (or its revocation) to
///         be visible on L1 pays the L2 gas. The exporter reads the record from the PoV gate and
///         sends it to the `PoVMirror` on L1 through the rollup's own messenger
///         (`L2CrossDomainMessenger`). It cannot be made to send anything the gate does not hold.
///
/// Trust model. A consumer on L1 trusts Ethereum, the rollup's proof system with its challenge
/// window (plus whoever can upgrade or pause the rollup's L1 contracts), and the rules of the L2
/// gate. It does not trust any EDMA key (the exporter has no privileged caller once the mirror
/// address is set) nor any third-party bridge. See `IPoVMirror` for the consumer's side.
///
/// Speed and delivery. An L2→L1 message becomes executable on L1 only after the withdrawal was
/// proven and finalized there (two L1 transactions that anyone can send; days in between on a
/// mainnet configuration). The exporter does not do this: the caller, or anyone else, must.
/// If the first execution on L1 fails (for example the relayer supplied too little gas), the
/// message is not lost: anyone can replay it with more gas by calling
/// `L1CrossDomainMessenger.relayMessage` again with the same arguments
/// (CrossDomainMessenger.relayMessage, the `failedMessages` branch).
///
/// Revocations do not travel by themselves. The gate does not call the exporter: when a record
/// is revoked on L2 nothing is sent until somebody calls `exportStatus` (or `exportRecord`) for
/// it. Anyone may, for any record that was exported — the application owner who revoked, a
/// counterparty who would lose from a stale VALID on L1, or a keeper. `isStatusStale(recordId)`
/// tells whether the last status SENT for a record differs from the gate's current one; a keeper
/// watches the gate's `RecordRevoked` events (or the `RecordExported` events of this contract)
/// and calls `exportStatus` for every record for which it returns true. Sending is only the
/// first step: the message still has to be proven, finalized and relayed on L1.
///
/// Ordering. Messages may be executed on L1 in any order. Every message carries a per-record
/// nonce that grows by one with each export of that record (first message: 1), so the mirror
/// can ignore a status that is older than the one it holds.
interface IPoVExporter {
    // ─── Events ─────────────────────────────────────────────────────────────────
    event MirrorSet(address indexed mirror);
    event RecordExported(
        bytes32 indexed recordId,
        bytes32 indexed recordHash,
        PoVTypes.RecordStatus status,
        uint64 nonce,
        address indexed sender
    );
    event StatusExported(
        bytes32 indexed recordId,
        PoVTypes.RecordStatus status,
        uint64 nonce,
        address indexed sender
    );
    /// @notice The attestor list of a record was sent. `attestorsHash` is the hash of the list
    ///         sent, equal to the record's `attestorsHash`; `count` is the number of attestors.
    event AttestorsExported(
        bytes32 indexed recordId,
        bytes32 indexed attestorsHash,
        uint256 count,
        address indexed sender
    );

    // ─── Errors ─────────────────────────────────────────────────────────────────
    error ZeroAddress();
    /// @dev `setMirror` called by an address that is not the network admin of the gate's
    ///      registry. Same signature as in IPoVRegistry and IPoVGate.
    error NotNetworkAdmin(address caller);
    error MirrorAlreadySet();
    error MirrorNotSet();
    /// @notice The gate holds no record with this id.
    error RecordNotFound(bytes32 recordId);
    /// @notice `exportStatus` is only for records whose fields were exported before.
    error RecordNotExported(bytes32 recordId);
    error GasLimitTooLow(uint32 given, uint32 minimum);
    error GasLimitTooHigh(uint32 given, uint32 maximum);

    // ─── One-time setup ─────────────────────────────────────────────────────────
    /// @notice Fix the address of the mirror on L1. Callable once, by the network admin of the
    ///         gate's registry (`IPoVGate.registry().networkAdmin()`, read at the call: during a
    ///         deployment that is still the deployer, after the hand-over it is the multisig);
    ///         afterwards nobody has any power over the exporter. Exports revert until this is
    ///         done. Nothing on L2 can check the address: the caller must pass a `PoVMirror`
    ///         whose `EXPORTER()` is this contract, on the L1 of this rollup. A wrong address
    ///         cannot be corrected (deploy a new exporter and mirror).
    function setMirror(address mirror) external;

    // ─── Export ─────────────────────────────────────────────────────────────────
    /// @notice Send a record with all its fields and its current status to L1. Anyone may call.
    /// @dev The record must exist on the gate; VALID and REVOKED records are both exportable.
    ///      Sends `abi.encodeCall(IPoVMirror.receiveRecord, (record, version, recordHash, nonce))`
    ///      to the mirror, where `version` is the gate's RECORD_VERSION. May be called again for the same record at any time (each call is a new
    ///      message with the next nonce).
    /// @param recordId    Record to export.
    /// @param minGasLimit Gas the L1 messenger must give the mirror's call. Must be within
    ///                    [MIN_RECORD_GAS_LIMIT, MAX_GAS_LIMIT].
    /// @return nonce The per-record nonce of the message.
    function exportRecord(bytes32 recordId, uint32 minGasLimit) external returns (uint64 nonce);

    /// @notice Send only the current status of an already exported record to L1 — the cheap way
    ///         to propagate a revocation. Anyone may call, for any record that was exported, at
    ///         any time and any number of times; there is no other condition (in particular the
    ///         status need not have changed: see `isStatusStale` to find the records for which
    ///         it has).
    /// @dev Sends `abi.encodeCall(IPoVMirror.receiveStatus, (recordId, status, nonce))`.
    ///      Reverts with RecordNotExported if `exportRecord` was never called for the record
    ///      (a record L1 has never seen has no status to correct; export the record instead).
    /// @param minGasLimit Must be within [MIN_STATUS_GAS_LIMIT, MAX_GAS_LIMIT].
    function exportStatus(bytes32 recordId, uint32 minGasLimit) external returns (uint64 nonce);

    /// @notice Send the attestor list of an already exported record to L1: who signed, and in
    ///         which role, in submission order. Optional: a record on L1 already commits to the
    ///         list through `attestorsHash`; this makes the list itself readable there. Anyone
    ///         may call.
    /// @dev Sends `abi.encodeCall(IPoVMirror.receiveAttestors, (recordId, attestors, roles))`
    ///      with the arrays `IPoVGate.getRecordAttestors(recordId)` returns. The message carries
    ///      no status and no nonce and does not count in `exportCount`. Reverts with
    ///      RecordNotExported if `exportRecord` was never called for the record. On L1 the mirror
    ///      accepts the list only after the record itself arrived; if the two messages are
    ///      relayed in the other order this one fails and can be replayed later. May be called
    ///      again at any time (the mirror ignores a list it already holds).
    ///      The gas floor depends on the length n of the list:
    ///      ATTESTORS_BASE_GAS_LIMIT + ATTESTOR_GAS_LIMIT × n (`minAttestorsGasLimit(recordId)`);
    ///      MIN_ATTESTORS_GAS_LIMIT, the floor for the longest list, is enough for any record.
    /// @param minGasLimit Must be within [minAttestorsGasLimit(recordId), MAX_GAS_LIMIT].
    function exportAttestors(bytes32 recordId, uint32 minGasLimit) external;

    // ─── Views ──────────────────────────────────────────────────────────────────
    /// @notice Number of messages sent for the record (= nonce of the latest one). Counts
    ///         messages sent on L2, not messages executed on L1.
    function exportCount(bytes32 recordId) external view returns (uint64);
    /// @notice Status carried by the latest message for the record; NONE if never exported.
    function lastExportedStatus(bytes32 recordId) external view returns (PoVTypes.RecordStatus);
    /// @notice True if the record was exported and the status carried by the latest message for
    ///         it differs from the gate's current status — that is, the record was revoked on L2
    ///         after its last export and nobody has sent the revocation yet. A keeper calls
    ///         `exportStatus` for every record for which this returns true.
    /// @dev False for a record that was never exported (L1 holds nothing that could be behind)
    ///      and for an unknown record id. This compares with what was SENT from L2, which this
    ///      contract knows; it cannot know whether the message was relayed on L1 yet — for that
    ///      compare `IPoVMirror.lastNonce(recordId)` on L1 with `exportCount(recordId)` here.
    function isStatusStale(bytes32 recordId) external view returns (bool);

    /// @notice The PoV gate records are read from.
    function GATE() external view returns (address);
    /// @notice The L2CrossDomainMessenger.
    function MESSENGER() external view returns (address);
    /// @notice The PoVMirror on L1; zero until `setMirror`.
    function mirror() external view returns (address);

    /// @notice Lower bound for `minGasLimit` of `exportRecord`.
    function MIN_RECORD_GAS_LIMIT() external view returns (uint32);
    /// @notice Lower bound for `minGasLimit` of `exportStatus`.
    function MIN_STATUS_GAS_LIMIT() external view returns (uint32);
    /// @notice Lower bound for `minGasLimit` of `exportAttestors` for a record with the gate's
    ///         maximum of 16 attestors; enough for every record. The floor of a given record is
    ///         `minAttestorsGasLimit(recordId)`, lower for shorter lists.
    function MIN_ATTESTORS_GAS_LIMIT() external view returns (uint32);
    /// @notice Part of the `exportAttestors` floor that does not depend on the list's length.
    function ATTESTORS_BASE_GAS_LIMIT() external view returns (uint32);
    /// @notice Part of the `exportAttestors` floor added per attestor in the list.
    function ATTESTOR_GAS_LIMIT() external view returns (uint32);
    /// @notice Least `minGasLimit` that `exportAttestors(recordId, …)` accepts now:
    ///         ATTESTORS_BASE_GAS_LIMIT + ATTESTOR_GAS_LIMIT × (attestors of the record on the
    ///         gate). For an unknown record the list is empty and the result is the base.
    function minAttestorsGasLimit(bytes32 recordId) external view returns (uint32);
    /// @notice Upper bound for `minGasLimit` of all three.
    function MAX_GAS_LIMIT() external view returns (uint32);
}
