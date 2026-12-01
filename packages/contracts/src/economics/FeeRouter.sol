// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {IFeeRouter} from "../interfaces/IFeeRouter.sol";

/// @title FeeRouter — protocol fee calculation
/// @notice See IFeeRouter. Pure calculation plus admin-set rates; it holds no funds and keeps
///         no per-order state. Half of every fee is earmarked for the EDM burn (invariant I-5);
///         that ratio is a constant and cannot be changed.
contract FeeRouter is IFeeRouter {
    // ─── Constants ──────────────────────────────────────────────────────────────
    /// @inheritdoc IFeeRouter
    uint256 public constant BURN_RATIO_BPS = 5000;
    /// @inheritdoc IFeeRouter
    /// @dev No fee code or corridor can charge more than 10%.
    uint256 public constant MAX_RATE_BPS = 1000;
    uint256 private constant BPS = 10_000;

    /// @inheritdoc IFeeRouter
    bytes32 public constant FEE_MILESTONE = keccak256("MILESTONE_FEE");

    // Per-tranche caps. EDSD has 6 decimals.
    uint256 public constant CAP_TIER1_THRESHOLD = 1_000_000e6; // tranches up to $1M
    uint256 public constant CAP_TIER1_MAX = 5_000e6;           // pay at most $5k
    uint256 public constant CAP_TIER2_THRESHOLD = 5_000_000e6; // tranches up to $5M
    uint256 public constant CAP_TIER2_MAX = 25_000e6;          // pay at most $25k
    uint256 public constant CAP_TIER3_MAX = 50_000e6;          // larger tranches pay at most $50k

    // ─── State ──────────────────────────────────────────────────────────────────
    address public admin;
    address public pendingAdmin;

    mapping(bytes32 => FeeConfig) private _globalFees;
    mapping(bytes32 => mapping(bytes32 => FeeConfig)) private _corridorOverrides;

    event AdminTransferStarted(address indexed currentAdmin, address indexed pendingAdmin);
    event AdminTransferred(address indexed previousAdmin, address indexed newAdmin);

    error NotAdmin();
    error NotPendingAdmin();
    error ZeroAddress();
    error RateTooHigh(uint256 rateBps);
    error FeeCodeNotActive(bytes32 feeCode);

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAdmin();
        _;
    }

    constructor(address admin_) {
        if (admin_ == address(0)) revert ZeroAddress();
        admin = admin_;
        emit AdminTransferred(address(0), admin_);

        // Milestone release: 0.50% of the tranche, at most 1.50% of the order in total.
        _globalFees[FEE_MILESTONE] = FeeConfig({rateBps: 50, cumulativeCapBps: 150, active: true});
        emit GlobalFeeSet(FEE_MILESTONE, 50, 150);
    }

    // ─── Admin ──────────────────────────────────────────────────────────────────
    function transferAdmin(address newAdmin) external onlyAdmin {
        if (newAdmin == address(0)) revert ZeroAddress();
        pendingAdmin = newAdmin;
        emit AdminTransferStarted(admin, newAdmin);
    }

    function acceptAdmin() external {
        if (msg.sender != pendingAdmin) revert NotPendingAdmin();
        emit AdminTransferred(admin, msg.sender);
        admin = msg.sender;
        pendingAdmin = address(0);
    }

    /// @inheritdoc IFeeRouter
    function setGlobalFee(bytes32 feeCode, uint16 rateBps, uint16 cumulativeCapBps) external onlyAdmin {
        if (rateBps > MAX_RATE_BPS) revert RateTooHigh(rateBps);
        _globalFees[feeCode] = FeeConfig({rateBps: rateBps, cumulativeCapBps: cumulativeCapBps, active: true});
        emit GlobalFeeSet(feeCode, rateBps, cumulativeCapBps);
    }

    /// @inheritdoc IFeeRouter
    function setCorridorOverride(
        bytes32 corridorId,
        bytes32 feeCode,
        uint16 rateBps,
        uint16 cumulativeCapBps
    ) external onlyAdmin {
        if (!_globalFees[feeCode].active) revert FeeCodeNotActive(feeCode);
        if (rateBps > MAX_RATE_BPS) revert RateTooHigh(rateBps);
        _corridorOverrides[corridorId][feeCode] =
            FeeConfig({rateBps: rateBps, cumulativeCapBps: cumulativeCapBps, active: true});
        emit CorridorOverrideSet(corridorId, feeCode, rateBps, cumulativeCapBps);
    }

    /// @inheritdoc IFeeRouter
    function clearCorridorOverride(bytes32 corridorId, bytes32 feeCode) external onlyAdmin {
        delete _corridorOverrides[corridorId][feeCode];
        emit CorridorOverrideCleared(corridorId, feeCode);
    }

    // ─── Calculation ────────────────────────────────────────────────────────────
    /// @inheritdoc IFeeRouter
    function effectiveFee(bytes32 corridorId, bytes32 feeCode) public view returns (FeeConfig memory config) {
        config = _corridorOverrides[corridorId][feeCode];
        if (!config.active) config = _globalFees[feeCode];
    }

    /// @inheritdoc IFeeRouter
    function quote(
        bytes32 corridorId,
        bytes32 feeCode,
        uint256 baseAmount,
        uint256 orderTotal,
        uint256 feesChargedSoFar
    ) external view returns (uint256 fee, uint256 treasuryShare, uint256 burnShare) {
        FeeConfig memory config = effectiveFee(corridorId, feeCode);
        if (!config.active) revert FeeCodeNotActive(feeCode);

        fee = (baseAmount * config.rateBps) / BPS;

        // Per-tranche cap, by tranche size.
        uint256 trancheCap = baseAmount <= CAP_TIER1_THRESHOLD
            ? CAP_TIER1_MAX
            : (baseAmount <= CAP_TIER2_THRESHOLD ? CAP_TIER2_MAX : CAP_TIER3_MAX);
        if (fee > trancheCap) fee = trancheCap;

        // Cumulative cap, measured against the whole order.
        if (config.cumulativeCapBps > 0) {
            uint256 maxCumulative = (orderTotal * config.cumulativeCapBps) / BPS;
            uint256 room = maxCumulative > feesChargedSoFar ? maxCumulative - feesChargedSoFar : 0;
            if (fee > room) fee = room;
        }

        // A fee can never exceed what it is charged on (MAX_RATE_BPS already guarantees this).
        if (fee > baseAmount) fee = baseAmount;

        burnShare = (fee * BURN_RATIO_BPS) / BPS;
        treasuryShare = fee - burnShare;
    }
}
