// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {PoVTypes} from "../../libraries/PoVTypes.sol";
import {IPoVMirror} from "../../interfaces/IPoVMirror.sol";

/// @dev The one view of the rollup's L1CrossDomainMessenger this example reads: true while the
///      rollup is paused (SuperchainConfig), when no message — revocations included — reaches
///      the mirror.
interface IL1MessengerPaused {
    function paused() external view returns (bool);
}

/// @title PoVGatedEscrowExample — EXAMPLE ONLY, NOT FOR PRODUCTION
/// @notice A minimal escrow on Ethereum L1 that pays out when a PoV record issued on EDMA L2
///         says the agreed event happened. It shows a third party how to consume the
///         `PoVMirror` (spec §2.4, X-1): the escrow holds an ERC-20 for one (appId, subject) and
///         releases it to the beneficiary only if the mirror reports a VALID record for exactly
///         that application and subject under the expected schema. A REVOKED record never
///         releases.
///
/// WARNING — the mirror is delayed. Its view lags the L2 by the L2→L1 message time: a record
/// revoked on L2 still reads VALID on L1 until somebody exports the new status
/// (`PoVExporter.exportStatus`) and that message is proven, finalized and relayed — days on a
/// mainnet configuration, and longer while the rollup's L1 contracts are paused (see IPoVMirror).
/// The protections in `release` narrow that window; they do not close it (see `release`).
///
/// ONE RULE FOR THE DEADLINE — no race between `release` and `refund`. Before `refundAfter`
/// only `release` can pay (to the beneficiary); from `refundAfter` on only `refund` can (to the
/// depositor), and `release` reverts with EscrowReleaseClosed even for a record that is VALID.
/// The refund wins after the deadline because the risk of paying on a stale VALID only grows
/// with time, and because neither party can then front-run the other at the boundary. A
/// beneficiary must release before the deadline; a depositor should set `refundAfter` with a
/// margin for the L2→L1 message time and for a rollup pause (during which `release` refuses).
///
/// Not audited; no fee handling, no partial release, no support for rebasing or
/// fee-on-transfer tokens. Copy the pattern in `release`, not the contract.
///
/// The events and errors carry an `Escrow` prefix on purpose: `Released` and `RecordNotValid`
/// exist elsewhere in the EDMA contracts (IEDSD, IPoVGate) with other parameters, and an example
/// that is copied around should not be mistaken for them in logs or in a decoder.
contract PoVGatedEscrowExample {
    using SafeERC20 for IERC20;

    IPoVMirror public immutable mirror;
    IERC20 public immutable token;
    bytes32 public immutable appId;
    bytes32 public immutable subject;
    bytes32 public immutable expectedSchemaId;
    address public immutable beneficiary;
    address public immutable depositor;
    /// @notice From this L1 time on the depositor may take back whatever was not released, and
    ///         `release` is closed.
    uint64 public immutable refundAfter;
    /// @notice Seconds a record must have been on L1 (`mirror.receivedAt`) before it can release.
    uint64 public immutable releaseDelay;

    /// @notice True once a record has released funds here; it cannot release again.
    mapping(bytes32 recordId => bool) public recordUsed;

    event EscrowFunded(address indexed from, uint256 amount);
    event EscrowReleased(bytes32 indexed recordId, bytes32 recordHash, address indexed beneficiary, uint256 amount);
    event EscrowRefunded(address indexed depositor, uint256 amount);

    error ZeroAddress();
    error EscrowRecordUnknown(bytes32 recordId);
    error EscrowRecordNotValid(bytes32 recordId, PoVTypes.RecordStatus status);
    error EscrowRecordAlreadyUsed(bytes32 recordId);
    /// @notice `recordId` is not the record the mirror holds for the escrow's subject (`current`).
    error EscrowRecordNotCurrent(bytes32 recordId, bytes32 current);
    /// @notice The record has not been on L1 for `releaseDelay` yet; it can release from `releasableAt`.
    error EscrowReleaseDelayNotOver(bytes32 recordId, uint64 releasableAt);
    error WrongApplication(bytes32 expected, bytes32 actual);
    error WrongSubject(bytes32 expected, bytes32 actual);
    error WrongSchema(bytes32 expected, bytes32 actual);
    error NothingToRelease();
    error NotDepositor(address caller);
    error RefundNotOpen(uint64 refundAfter);
    /// @notice `release` at or after `refundAfter`: from then on only `refund` can pay.
    error EscrowReleaseClosed(uint64 refundAfter);
    /// @notice The rollup's L1 messenger is paused: no revocation can reach the mirror now.
    error EscrowMessengerPaused(address messenger);
    error NothingToRefund();

    /// @param releaseDelay_ Seconds between a record's arrival on L1 and the earliest release
    ///                      against it. Choose it longer than the time a revocation needs to get
    ///                      from L2 to L1 (export + proof + finality window + relay), or the
    ///                      delay protects nothing. Zero disables the wait.
    constructor(
        IPoVMirror mirror_,
        IERC20 token_,
        bytes32 appId_,
        bytes32 subject_,
        bytes32 expectedSchemaId_,
        address beneficiary_,
        address depositor_,
        uint64 refundAfter_,
        uint64 releaseDelay_
    ) {
        if (
            address(mirror_) == address(0) || address(token_) == address(0) || beneficiary_ == address(0)
                || depositor_ == address(0)
        ) revert ZeroAddress();
        mirror = mirror_;
        token = token_;
        appId = appId_;
        subject = subject_;
        expectedSchemaId = expectedSchemaId_;
        beneficiary = beneficiary_;
        depositor = depositor_;
        refundAfter = refundAfter_;
        releaseDelay = releaseDelay_;
    }

    /// @notice Put tokens into the escrow (approve first). Anyone may fund.
    function fund(uint256 amount) external {
        token.safeTransferFrom(msg.sender, address(this), amount);
        emit EscrowFunded(msg.sender, amount);
    }

    /// @notice Pay the whole balance to the beneficiary, given the id of a PoV record that
    ///         proves the event. Anyone may call; the record decides.
    /// @dev The pattern to copy:
    ///        1. read the record from the mirror by id — never trust fields from the caller;
    ///        2. require that it is known and that its status is VALID (the mirror reports
    ///           REVOKED for a record that a later record of the same subject superseded, even
    ///           when no revocation message arrived);
    ///        3. compare every field that matters to you (here: application, subject, schema),
    ///           and require that the record is the one the mirror holds for the subject NOW
    ///           (`mirror.recordOf(appId, subject) == recordId`);
    ///        4. PROTECTION ONE — use a record once. Mark the record as used before paying and
    ///           refuse a used one. A record proves one event; without this the same record
    ///           releases every later funding, including one made after the record was revoked
    ///           on L2;
    ///        5. PROTECTION TWO — wait. Require that `releaseDelay` has passed since
    ///           `mirror.receivedAt(recordId)`, the L1 time the record arrived. A revocation made
    ///           on L2 in the meantime then has time to arrive and stop the release;
    ///        6. PROTECTION THREE — refuse while the rollup is paused. Read `paused()` on the
    ///           mirror's `MESSENGER()` (as IPoVMirror recommends): during a pause no revocation
    ///           can arrive, so the mirror's VALID cannot be trusted to be current;
    ///        7. pay only before the deadline (`refundAfter`, see the contract's notice).
    ///      The id comes from the caller, so one subject having several records over time
    ///      (revoked and verified again on L2) needs no special handling: only the subject's
    ///      current record passes, and only while it is VALID, unused and of the right
    ///      application, subject and schema.
    ///
    ///      RESIDUAL RISK — revocation lag across the bridge. Neither protection makes the
    ///      mirror current. A revocation reaches L1 only if somebody sends it from L2
    ///      (`PoVExporter.exportStatus`; nothing does so automatically — `isStatusStale` there
    ///      shows what is unsent) and only after the message was proven, finalized and relayed;
    ///      no message arrives at all while the rollup's L1 contracts are paused. A record
    ///      revoked on L2 later than `releaseDelay` minus that travel time before the release,
    ///      or whose revocation nobody sent, still pays. The delay bounds the exposure to
    ///      records revoked "too late to arrive"; it does not remove it. An integration that
    ///      cannot accept this needs something stronger than a delay (a dispute period with a
    ///      challenger who can cancel, or a pay-out that can be reversed).
    function release(bytes32 recordId) external {
        if (block.timestamp >= refundAfter) revert EscrowReleaseClosed(refundAfter);
        address messenger = mirror.MESSENGER();
        if (IL1MessengerPaused(messenger).paused()) revert EscrowMessengerPaused(messenger);

        PoVTypes.Record memory rec = mirror.getRecord(recordId);

        if (rec.status == PoVTypes.RecordStatus.NONE) revert EscrowRecordUnknown(recordId);
        if (rec.status != PoVTypes.RecordStatus.VALID) revert EscrowRecordNotValid(recordId, rec.status);
        if (rec.appId != appId) revert WrongApplication(appId, rec.appId);
        if (rec.subject != subject) revert WrongSubject(subject, rec.subject);
        if (rec.schemaId != expectedSchemaId) revert WrongSchema(expectedSchemaId, rec.schemaId);
        bytes32 current = mirror.recordOf(appId, subject);
        if (current != recordId) revert EscrowRecordNotCurrent(recordId, current);

        if (recordUsed[recordId]) revert EscrowRecordAlreadyUsed(recordId);
        uint64 releasableAt = mirror.receivedAt(recordId) + releaseDelay;
        if (block.timestamp < releasableAt) revert EscrowReleaseDelayNotOver(recordId, releasableAt);

        uint256 amount = token.balanceOf(address(this));
        if (amount == 0) revert NothingToRelease();

        recordUsed[recordId] = true;
        emit EscrowReleased(recordId, mirror.recordHashOf(recordId), beneficiary, amount);
        token.safeTransfer(beneficiary, amount);
    }

    /// @notice From `refundAfter` on, the depositor takes back what was not released. From that
    ///         moment `release` is closed, so the two cannot race. Reverts with NothingToRefund
    ///         when the escrow holds nothing. It does not read the mirror or the messenger: a
    ///         rollup pause does not hold a refund back.
    function refund() external {
        if (msg.sender != depositor) revert NotDepositor(msg.sender);
        if (block.timestamp < refundAfter) revert RefundNotOpen(refundAfter);
        uint256 amount = token.balanceOf(address(this));
        if (amount == 0) revert NothingToRefund();
        emit EscrowRefunded(depositor, amount);
        token.safeTransfer(depositor, amount);
    }
}
