// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {AccessControlDefaultAdminRules} from
    "@openzeppelin/contracts/access/extensions/AccessControlDefaultAdminRules.sol";
import {IFeeRouter} from "../interfaces/IFeeRouter.sol";
import {PermanentAdmin} from "../settlement/PermanentAdmin.sol";

/// @title FeeRouter — protocol fee calculation
/// @notice See IFeeRouter. Pure calculation plus admin-set rates; it holds no funds and keeps
///         no per-order state. Half of every fee is earmarked for the EDM burn (invariant I-5);
///         that ratio is a constant and cannot be changed.
///
///         Who can change a fee: only the default admin (decision D-17: a multisig; two-step
///         hand-over with a delay; it cannot be renounced). There are no other roles. A change is
///         immediate, so it must not be able to hurt an order whose parties already agreed on a
///         fee: TradeSettlement copies the terms into the order when it is funded and computes
///         every later fee with `computeFee` on that copy. What a fee change can do is bounded
///         here for the orders funded after it: a rate of at most MAX_RATE_BPS, a cumulative cap
///         of at most MAX_CUMULATIVE_CAP_BPS and never absent, and per-tranche caps that are
///         constants.
/// @dev Not upgradeable.
contract FeeRouter is IFeeRouter, PermanentAdmin {
    // ─── Constants ──────────────────────────────────────────────────────────────
    /// @inheritdoc IFeeRouter
    uint256 public constant BURN_RATIO_BPS = 5000;
    /// @inheritdoc IFeeRouter
    /// @dev No fee code or corridor can charge more than 10%.
    uint256 public constant MAX_RATE_BPS = 1000;
    /// @inheritdoc IFeeRouter
    /// @dev No order can pay more than 10% of its total in fees of one code. Equal to
    ///      MAX_RATE_BPS: a larger cap could never bind, so it would be "no cap" under another name.
    uint256 public constant MAX_CUMULATIVE_CAP_BPS = 1000;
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
    mapping(bytes32 => FeeConfig) private _globalFees;
    mapping(bytes32 => mapping(bytes32 => FeeConfig)) private _corridorOverrides;

    /// @param admin      the default admin; must be non-zero (reverts AccessControlInvalidDefaultAdmin)
    /// @param adminDelay seconds between starting and being able to accept a transfer of the
    ///                   default admin; zero is allowed (devnets)
    constructor(address admin, uint48 adminDelay) AccessControlDefaultAdminRules(adminDelay, admin) {
        // Milestone release: 0.50% of the tranche, at most 1.50% of the order in total.
        _globalFees[FEE_MILESTONE] = FeeConfig({rateBps: 50, cumulativeCapBps: 150, active: true});
        emit GlobalFeeSet(FEE_MILESTONE, 50, 150);
    }

    // ─── Admin ──────────────────────────────────────────────────────────────────
    /// @inheritdoc IFeeRouter
    function setGlobalFee(bytes32 feeCode, uint16 rateBps, uint16 cumulativeCapBps)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
    {
        _checkTerms(rateBps, cumulativeCapBps);
        _globalFees[feeCode] = FeeConfig({rateBps: rateBps, cumulativeCapBps: cumulativeCapBps, active: true});
        emit GlobalFeeSet(feeCode, rateBps, cumulativeCapBps);
    }

    /// @inheritdoc IFeeRouter
    function setCorridorOverride(
        bytes32 corridorId,
        bytes32 feeCode,
        uint16 rateBps,
        uint16 cumulativeCapBps
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (!_globalFees[feeCode].active) revert FeeCodeNotActive(feeCode);
        _checkTerms(rateBps, cumulativeCapBps);
        _corridorOverrides[corridorId][feeCode] =
            FeeConfig({rateBps: rateBps, cumulativeCapBps: cumulativeCapBps, active: true});
        emit CorridorOverrideSet(corridorId, feeCode, rateBps, cumulativeCapBps);
    }

    /// @inheritdoc IFeeRouter
    function clearCorridorOverride(bytes32 corridorId, bytes32 feeCode) external onlyRole(DEFAULT_ADMIN_ROLE) {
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
    function feeTerms(bytes32 corridorId, bytes32 feeCode)
        external
        view
        returns (uint16 rateBps, uint16 cumulativeCapBps)
    {
        FeeConfig memory config = effectiveFee(corridorId, feeCode);
        if (!config.active) revert FeeCodeNotActive(feeCode);
        return (config.rateBps, config.cumulativeCapBps);
    }

    /// @inheritdoc IFeeRouter
    function trancheCap(uint256 baseAmount) public pure returns (uint256) {
        return baseAmount <= CAP_TIER1_THRESHOLD
            ? CAP_TIER1_MAX
            : (baseAmount <= CAP_TIER2_THRESHOLD ? CAP_TIER2_MAX : CAP_TIER3_MAX);
    }

    /// @inheritdoc IFeeRouter
    function computeFee(
        uint256 baseAmount,
        uint256 rateBps,
        uint256 trancheCap_,
        uint256 cumulativeCapBps,
        uint256 orderTotal,
        uint256 feesChargedSoFar
    ) public pure returns (uint256 fee, uint256 treasuryShare, uint256 burnShare) {
        fee = (baseAmount * rateBps) / BPS;

        // Per-tranche cap.
        if (fee > trancheCap_) fee = trancheCap_;

        // Cumulative cap, measured against the whole order. Always applied: a cap of 0 leaves no
        // room at all (it does NOT mean "unlimited"; the setters refuse it anyway).
        uint256 maxCumulative = (orderTotal * cumulativeCapBps) / BPS;
        uint256 room = maxCumulative > feesChargedSoFar ? maxCumulative - feesChargedSoFar : 0;
        if (fee > room) fee = room;

        // A fee can never exceed what it is charged on.
        if (fee > baseAmount) fee = baseAmount;

        burnShare = (fee * BURN_RATIO_BPS) / BPS;
        treasuryShare = fee - burnShare;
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
        return computeFee(
            baseAmount, config.rateBps, trancheCap(baseAmount), config.cumulativeCapBps, orderTotal, feesChargedSoFar
        );
    }

    // ─── Internal ───────────────────────────────────────────────────────────────
    function _checkTerms(uint16 rateBps, uint16 cumulativeCapBps) private pure {
        if (rateBps > MAX_RATE_BPS) revert RateTooHigh(rateBps);
        if (cumulativeCapBps == 0 || cumulativeCapBps > MAX_CUMULATIVE_CAP_BPS) {
            revert InvalidCumulativeCap(cumulativeCapBps);
        }
    }
}
