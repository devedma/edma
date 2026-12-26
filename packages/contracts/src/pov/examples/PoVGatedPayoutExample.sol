// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {PoVTypes} from "../../libraries/PoVTypes.sol";
import {IPoVGate} from "../../interfaces/IPoVGate.sol";

/// @title PoVGatedPayoutExample — EXAMPLE ONLY, NOT FOR PRODUCTION
/// @notice A minimal application ("consumer") on EDMA L2 that performs an action only after the
///         PoV gate has passed a claim for it: a payer locks an ERC-20 amount for a job, and the
///         amount goes to the payee in the same transaction in which the gate returns PASS for
///         the job's subject under the application's schema.
///
///         What an application builder has to arrange before this works (see the integration
///         guide, "Building your own application on the verification layer"):
///           - an application space in `PoVRegistry` (`registerApplication`, by the network admin
///             while registration is closed) owned by the builder;
///           - this contract registered as a consumer of that application (`setConsumer`);
///           - a schema (`setSchema`) and the attestor keys admitted with their roles
///             (`admitAttestor`); for a schema on a shared fact type also the network's approval
///             of every key (`setFactTypeAttestor`) and of the purpose (`registerFactPurpose`);
///           - attestations signed for THIS contract as consumer: the gate binds every signature
///             to the contract that calls `verify`.
///
///         If the token is USDvf while it is in its closed loop, this contract must be admitted as
///         a participant before it can receive it (`EDSD.admitParticipant`), and the payee too.
///
///         Not audited; no fee handling, no partial payout, no support for fee-on-transfer or
///         rebasing tokens. Copy the pattern in `complete`, not the contract.
contract PoVGatedPayoutExample {
    using SafeERC20 for IERC20;

    struct Job {
        address payer;
        address payee;
        uint256 amount;
        bytes32 recordId; // the PoV record that released the payout; zero until paid
        bool paid;
        bool cancelled;
    }

    IPoVGate public immutable gate;
    bytes32 public immutable appId;
    bytes32 public immutable schemaId;
    IERC20 public immutable token;

    mapping(bytes32 jobId => Job) private _jobs;

    event JobOpened(bytes32 indexed jobId, address indexed payer, address indexed payee, uint256 amount);
    event JobPaid(bytes32 indexed jobId, bytes32 indexed recordId, address indexed payee, uint256 amount);
    /// @notice The gate did not pass the claim; nothing moved. The job can be completed later with
    ///         other evidence.
    event JobRejected(bytes32 indexed jobId, PoVTypes.Outcome outcome, string reason);
    event JobCancelled(bytes32 indexed jobId, address indexed payer, uint256 amount);

    error ZeroAddress();
    error ZeroAmount();
    error ZeroJobId();
    error JobExists(bytes32 jobId);
    error JobUnknown(bytes32 jobId);
    error JobClosed(bytes32 jobId);
    error NotPayer(address caller);

    constructor(IPoVGate gate_, bytes32 appId_, bytes32 schemaId_, IERC20 token_) {
        if (address(gate_) == address(0) || address(token_) == address(0)) revert ZeroAddress();
        gate = gate_;
        appId = appId_;
        schemaId = schemaId_;
        token = token_;
    }

    /// @notice Lock `amount` for `payee` until the job's claim passes (approve first).
    function openJob(bytes32 jobId, address payee, uint256 amount) external {
        if (jobId == bytes32(0)) revert ZeroJobId();
        if (payee == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        if (_jobs[jobId].payee != address(0)) revert JobExists(jobId);
        _jobs[jobId] = Job({payer: msg.sender, payee: payee, amount: amount, recordId: bytes32(0), paid: false, cancelled: false});
        emit JobOpened(jobId, msg.sender, payee, amount);
        token.safeTransferFrom(msg.sender, address(this), amount);
    }

    // #region subject
    /// @notice The PoV subject of a job: what the attestors sign. It names the chain, this
    ///         contract and the job, so it can never be the subject of another consumer's claim
    ///         in the same application, nor of a job of another deployment of this contract.
    function subjectOf(bytes32 jobId) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), jobId));
    }
    // #endregion subject

    // #region complete
    /// @notice Verify the evidence for a job and, on PASS, pay the payee — one transaction.
    ///         Anyone may submit. The contract builds the claim itself: the caller supplies only
    ///         the two hashes and the attestations, which sign them.
    /// @dev A rejected claim does not revert: it is a verdict, emitted and returned. A caller
    ///      error reverts (unknown or closed job), and so does a paused gate (`GatePaused`), a
    ///      caller that is not a registered consumer (`NotConsumer`) or more than 16 attestations.
    function complete(
        bytes32 jobId,
        bytes32 povHash,
        bytes32 factHash,
        PoVTypes.Attestation[] calldata attestations
    ) external returns (bool paid, PoVTypes.Outcome outcome, bytes32 recordId) {
        Job storage job = _jobs[jobId];
        if (job.payee == address(0)) revert JobUnknown(jobId);
        if (job.paid || job.cancelled) revert JobClosed(jobId);

        PoVTypes.Claim memory claim = PoVTypes.Claim({
            appId: appId,
            subject: subjectOf(jobId),
            schemaId: schemaId,
            povHash: povHash,
            factHash: factHash
        });
        PoVTypes.Result memory result = gate.verify(claim, attestations);
        if (result.outcome != PoVTypes.Outcome.PASS) {
            emit JobRejected(jobId, result.outcome, result.reason);
            return (false, result.outcome, bytes32(0));
        }

        // Effects before the transfer: the job is closed before any token moves.
        job.paid = true;
        job.recordId = result.recordId;
        emit JobPaid(jobId, result.recordId, job.payee, job.amount);
        token.safeTransfer(job.payee, job.amount);
        return (true, PoVTypes.Outcome.PASS, result.recordId);
    }
    // #endregion complete

    /// @notice The payer takes the amount back from a job that was not paid.
    function cancelJob(bytes32 jobId) external {
        Job storage job = _jobs[jobId];
        if (job.payee == address(0)) revert JobUnknown(jobId);
        if (msg.sender != job.payer) revert NotPayer(msg.sender);
        if (job.paid || job.cancelled) revert JobClosed(jobId);
        job.cancelled = true;
        emit JobCancelled(jobId, job.payer, job.amount);
        token.safeTransfer(job.payer, job.amount);
    }

    function getJob(bytes32 jobId) external view returns (Job memory) {
        return _jobs[jobId];
    }

    // #region revocation
    /// @notice Whether the record that paid a job is still VALID on the gate. The application
    ///         owner (or the network admin) can revoke a record after the payout; the gate does
    ///         not call back, and nothing here reverses a payout. An application that must react
    ///         to a revocation reads this (or follows the gate's `RecordRevoked` event) and acts
    ///         through its own procedures.
    function jobRecordValid(bytes32 jobId) external view returns (bool) {
        bytes32 recordId = _jobs[jobId].recordId;
        return recordId != bytes32(0) && gate.isValid(recordId);
    }
    // #endregion revocation
}
