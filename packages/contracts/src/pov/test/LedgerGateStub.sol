// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

/// @title LedgerGateStub — test only: a "gate" that names a given ledger
/// @notice OneClaimLedger.setGate accepts only a contract whose `ledger()` is that ledger. The
///         ledger's unit tests use this stub as the gate and call `claim` from its address
///         (impersonated), so the ledger can be tested without a full PoVGate.
contract LedgerGateStub {
    address public immutable ledger;

    constructor(address ledger_) {
        ledger = ledger_;
    }
}
