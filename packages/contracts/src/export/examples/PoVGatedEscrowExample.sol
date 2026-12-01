// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {PoVTypes} from "../../libraries/PoVTypes.sol";
import {IPoVMirror} from "../../interfaces/IPoVMirror.sol";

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
/// mainnet configuration. During that window this escrow WILL release against a record that is
/// already revoked on L2. A real integration must decide how to live with that (for example a
/// waiting period after `receivedAt`, during which a revocation can still arrive).
///
/// Not audited; no fee handling, no partial release, no support for rebasing or
/// fee-on-transfer tokens. Copy the pattern in `release`, not the contract.
contract PoVGatedEscrowExample {
    using SafeERC20 for IERC20;

    IPoVMirror public immutable mirror;
    IERC20 public immutable token;
    bytes32 public immutable appId;
    bytes32 public immutable subject;
    bytes32 public immutable expectedSchemaId;
    address public immutable beneficiary;
    address public immutable depositor;
    /// @notice From this L1 time on the depositor may take back whatever was not released.
    uint64 public immutable refundAfter;

    event Funded(address indexed from, uint256 amount);
    event Released(bytes32 indexed recordId, bytes32 recordHash, address indexed beneficiary, uint256 amount);
    event Refunded(address indexed depositor, uint256 amount);

    error ZeroAddress();
    error RecordUnknown(bytes32 recordId);
    error RecordNotValid(bytes32 recordId, PoVTypes.RecordStatus status);
    error WrongApplication(bytes32 expected, bytes32 actual);
    error WrongSubject(bytes32 expected, bytes32 actual);
    error WrongSchema(bytes32 expected, bytes32 actual);
    error NothingToRelease();
    error NotDepositor(address caller);
    error RefundNotOpen(uint64 refundAfter);

    constructor(
        IPoVMirror mirror_,
        IERC20 token_,
        bytes32 appId_,
        bytes32 subject_,
        bytes32 expectedSchemaId_,
        address beneficiary_,
        address depositor_,
        uint64 refundAfter_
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
    }

    /// @notice Put tokens into the escrow (approve first). Anyone may fund.
    function fund(uint256 amount) external {
        token.safeTransferFrom(msg.sender, address(this), amount);
        emit Funded(msg.sender, amount);
    }

    /// @notice Pay the whole balance to the beneficiary, given the id of a PoV record that
    ///         proves the event. Anyone may call; the record decides.
    /// @dev The pattern to copy:
    ///        1. read the record from the mirror by id — never trust fields from the caller;
    ///        2. require that it is known and that its status is VALID;
    ///        3. compare every field that matters to you (here: application, subject, schema).
    ///      The id comes from the caller, so one subject having several records over time
    ///      (revoked and verified again on L2) needs no special handling: only a VALID one of
    ///      the right application, subject and schema passes.
    function release(bytes32 recordId) external {
        PoVTypes.Record memory rec = mirror.getRecord(recordId);

        if (rec.status == PoVTypes.RecordStatus.NONE) revert RecordUnknown(recordId);
        if (rec.status != PoVTypes.RecordStatus.VALID) revert RecordNotValid(recordId, rec.status);
        if (rec.appId != appId) revert WrongApplication(appId, rec.appId);
        if (rec.subject != subject) revert WrongSubject(subject, rec.subject);
        if (rec.schemaId != expectedSchemaId) revert WrongSchema(expectedSchemaId, rec.schemaId);

        uint256 amount = token.balanceOf(address(this));
        if (amount == 0) revert NothingToRelease();

        emit Released(recordId, mirror.recordHashOf(recordId), beneficiary, amount);
        token.safeTransfer(beneficiary, amount);
    }

    /// @notice After `refundAfter`, the depositor takes back what was not released.
    function refund() external {
        if (msg.sender != depositor) revert NotDepositor(msg.sender);
        if (block.timestamp < refundAfter) revert RefundNotOpen(refundAfter);
        uint256 amount = token.balanceOf(address(this));
        emit Refunded(depositor, amount);
        token.safeTransfer(depositor, amount);
    }
}
