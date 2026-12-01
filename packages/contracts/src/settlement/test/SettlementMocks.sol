// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {PoVTypes} from "../../libraries/PoVTypes.sol";
import {IEDSD} from "../../interfaces/IEDSD.sol";

/// @title PassingGateMock — test-only gate that answers PASS with whatever record id it was given
/// @notice Used to reach TradeSettlement's defensive `GatePassWithoutRecord` (a real gate never
///         returns PASS with a zero record id). Not for deployment.
contract PassingGateMock {
    address public registry;
    bytes32 public nextRecordId;
    uint256 public verifyCalls;

    constructor(address registry_) {
        registry = registry_;
    }

    function setNextRecordId(bytes32 recordId) external {
        nextRecordId = recordId;
    }

    function verify(PoVTypes.Claim calldata, PoVTypes.Attestation[] calldata)
        external
        returns (PoVTypes.Result memory result)
    {
        verifyCalls += 1;
        result.outcome = PoVTypes.Outcome.PASS;
        result.recordId = nextRecordId;
    }

    function getRecord(bytes32) external pure returns (PoVTypes.Record memory record) {
        return record;
    }
}

/// @title FeeRouterMock — test-only fee router that returns exactly what the test tells it to
/// @notice Used to reach TradeSettlement's defensive `InvalidFeeQuote` (the real FeeRouter can
///         return neither a fee above the tranche nor shares that do not add up) and the clamp
///         of an oversized per-tranche cap. Not for deployment.
contract FeeRouterMock {
    bytes32 public constant FEE_MILESTONE = keccak256("MILESTONE_FEE");

    uint16 public rateBps = 50;
    uint16 public cumulativeCapBps = 150;
    uint256 public cap = 5_000e6;
    uint256 public fee;
    uint256 public treasuryShare;
    uint256 public burnShare;
    bool public termsUnavailable;

    error FeeCodeNotActive(bytes32 feeCode);

    function setTerms(uint16 rateBps_, uint16 cumulativeCapBps_, uint256 cap_) external {
        rateBps = rateBps_;
        cumulativeCapBps = cumulativeCapBps_;
        cap = cap_;
    }

    function setResult(uint256 fee_, uint256 treasuryShare_, uint256 burnShare_) external {
        fee = fee_;
        treasuryShare = treasuryShare_;
        burnShare = burnShare_;
    }

    function setTermsUnavailable(bool unavailable) external {
        termsUnavailable = unavailable;
    }

    function feeTerms(bytes32, bytes32 feeCode) external view returns (uint16, uint16) {
        if (termsUnavailable) revert FeeCodeNotActive(feeCode);
        return (rateBps, cumulativeCapBps);
    }

    function trancheCap(uint256) external view returns (uint256) {
        return cap;
    }

    function computeFee(uint256, uint256, uint256, uint256, uint256, uint256)
        external
        view
        returns (uint256, uint256, uint256)
    {
        return (fee, treasuryShare, burnShare);
    }
}

/// @title MisreportingEDSDMock — test-only stand-in for EDSD whose `release` reports a wrong net
/// @notice Used to reach TradeSettlement's defensive `ReleaseMismatch`. Implements only what
///         TradeSettlement calls. Not for deployment.
contract MisreportingEDSDMock {
    mapping(bytes32 => uint256) public lockAmount;
    /// @dev Subtracted from the true net in the value `release` returns.
    uint256 public shortfall;
    uint256 public releases;
    uint256 public reclaims;

    function setShortfall(uint256 shortfall_) external {
        shortfall = shortfall_;
    }

    function mintLocked(address, bytes32 lockId, uint256 amount, bytes32) external {
        lockAmount[lockId] = amount;
    }

    function reclaim(bytes32, bytes32) external {
        reclaims += 1;
    }

    /// @dev TradeSettlement reads the lock state before `settle` asks the gate and before it
    ///      reclaims. This mock reports every minted lock as LOCKED.
    function getLock(address controller, bytes32 lockId) external view returns (IEDSD.Lock memory) {
        uint256 amount = lockAmount[lockId];
        return IEDSD.Lock({
            controller: amount == 0 ? address(0) : controller,
            holder: address(0),
            amount: amount,
            state: amount == 0 ? IEDSD.LockState.NONE : IEDSD.LockState.LOCKED
        });
    }

    function release(bytes32 lockId, address[] calldata, uint256[] calldata feeAmounts) external returns (uint256 net) {
        releases += 1;
        uint256 fees;
        for (uint256 i = 0; i < feeAmounts.length; ++i) fees += feeAmounts[i];
        net = lockAmount[lockId] - fees - shortfall;
    }
}
