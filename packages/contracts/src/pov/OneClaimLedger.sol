// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {IOneClaimLedger} from "../interfaces/IOneClaimLedger.sol";

/// @title OneClaimLedger — one fact, one record
/// @notice Maps a uniqueness key to the record that claimed it. Written only by the gate.
///         A claimed key is never released, not even when its record is revoked.
/// @dev Every error and event is declared in IOneClaimLedger.
///      Deploy order is Registry → Ledger → Gate, so the gate address is set once by the
///      deployer after the gate exists and can never be changed afterwards.
contract OneClaimLedger is IOneClaimLedger {
    /// @inheritdoc IOneClaimLedger
    address public immutable deployer;
    /// @inheritdoc IOneClaimLedger
    address public gate;
    /// @inheritdoc IOneClaimLedger
    uint256 public claimCount;

    mapping(bytes32 uniquenessKey => bytes32 recordId) private _claimedBy;

    constructor() {
        deployer = msg.sender;
    }

    /// @inheritdoc IOneClaimLedger
    function setGate(address gate_) external {
        if (msg.sender != deployer) revert NotDeployer();
        if (gate_ == address(0)) revert ZeroAddress();
        if (gate != address(0)) revert GateAlreadySet();
        // The gate names its ledger at construction (immutable); it must be this one, or the
        // gate would claim keys in another ledger while this one would never be written.
        (bool ok, bytes memory data) = gate_.staticcall(abi.encodeWithSignature("ledger()"));
        if (!ok || data.length != 32 || abi.decode(data, (uint256)) != uint256(uint160(address(this)))) {
            revert GateLedgerMismatch(gate_);
        }
        gate = gate_;
        emit GateSet(gate_);
    }

    /// @inheritdoc IOneClaimLedger
    function claim(bytes32 uniquenessKey, bytes32 recordId, bytes32 appId) external {
        if (msg.sender != gate) revert NotGate();
        if (recordId == bytes32(0)) revert ZeroRecordId();
        bytes32 existing = _claimedBy[uniquenessKey];
        if (existing != bytes32(0)) revert AlreadyClaimed(uniquenessKey, existing);
        _claimedBy[uniquenessKey] = recordId;
        claimCount += 1;
        emit FactClaimed(uniquenessKey, recordId, appId);
    }

    /// @inheritdoc IOneClaimLedger
    function isClaimed(bytes32 uniquenessKey) external view returns (bool) {
        return _claimedBy[uniquenessKey] != bytes32(0);
    }

    /// @inheritdoc IOneClaimLedger
    function claimedBy(bytes32 uniquenessKey) external view returns (bytes32 recordId) {
        return _claimedBy[uniquenessKey];
    }
}
