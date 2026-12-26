// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

/// @title IFeeRouter — protocol fee calculation
/// @notice Spec §9. Stateless about orders: the caller passes what the order has already paid.
///   F-1 a rate in basis points per fee code (milestone release: 50 bps)
///   F-2 a per-tranche cap by tranche size ($5k up to $1M, $25k up to $5M, $50k above; EDSD has 6 decimals)
///   F-3 a cumulative cap per order, measured against the ORDER TOTAL (150 bps for milestone fees).
///       Every fee code has one: it is never zero and never above MAX_CUMULATIVE_CAP_BPS, so
///       "no cumulative cap" cannot be configured.
///   F-4 corridor overrides, bounded: a rate can never exceed MAX_RATE_BPS
///   F-5/F-6 the fee splits exactly in half: `burnShare` = fee / 2 is set aside for the EDM burn,
///        `treasuryShare` = fee - burnShare goes to the treasury.
/// The EDM burn itself (decision D-7) is not performed here.
///
/// Fixed terms. A consumer that must not re-price a funded order (TradeSettlement) reads the terms
/// once with `feeTerms` and `trancheCap`, stores them, and later computes each fee with the pure
/// `computeFee`, which is the same arithmetic `quote` uses. `quote` always uses the CURRENT
/// configuration and is meant for previews.
///
/// Administration. One default admin (a multisig), handed over in two steps with a delay
/// (OpenZeppelin AccessControlDefaultAdminRules); it cannot be renounced or sent to the zero
/// address (`DefaultAdminRequired`). Only the default admin changes fees. A change takes
/// effect at once for `quote` and for orders funded afterwards; it never touches terms a consumer
/// has already stored.
interface IFeeRouter {
    struct FeeConfig {
        uint16 rateBps;
        uint16 cumulativeCapBps; // 1..MAX_CUMULATIVE_CAP_BPS for an active config; never "unlimited"
        bool active;
    }

    event GlobalFeeSet(bytes32 indexed feeCode, uint16 rateBps, uint16 cumulativeCapBps);
    event CorridorOverrideSet(bytes32 indexed corridorId, bytes32 indexed feeCode, uint16 rateBps, uint16 cumulativeCapBps);
    event CorridorOverrideCleared(bytes32 indexed corridorId, bytes32 indexed feeCode);

    /// @dev A rate above MAX_RATE_BPS.
    error RateTooHigh(uint256 rateBps);
    /// @dev A cumulative cap of 0 (it would have meant "no cap") or above MAX_CUMULATIVE_CAP_BPS.
    error InvalidCumulativeCap(uint256 cumulativeCapBps);
    /// @dev The fee code has never been set with `setGlobalFee`.
    error FeeCodeNotActive(bytes32 feeCode);

    /// @notice The fee on `baseAmount` under the CURRENT configuration of (corridor, fee code).
    ///         Reverts with FeeCodeNotActive for an unknown fee code.
    /// @param baseAmount        amount the fee is charged on (the tranche)
    /// @param orderTotal        total value of the order (basis of the cumulative cap)
    /// @param feesChargedSoFar  fees of this code already charged on the order
    /// @return fee            total fee, never more than baseAmount
    /// @return treasuryShare  fee - burnShare
    /// @return burnShare      fee / 2
    function quote(
        bytes32 corridorId,
        bytes32 feeCode,
        uint256 baseAmount,
        uint256 orderTotal,
        uint256 feesChargedSoFar
    ) external view returns (uint256 fee, uint256 treasuryShare, uint256 burnShare);

    /// @notice The terms in force now for (corridor, fee code): the corridor override if there is
    ///         one, else the global fee. Reverts with FeeCodeNotActive for an unknown fee code.
    function feeTerms(bytes32 corridorId, bytes32 feeCode)
        external
        view
        returns (uint16 rateBps, uint16 cumulativeCapBps);

    /// @notice The most a single tranche of `baseAmount` can pay (F-2): CAP_TIER1_MAX up to
    ///         CAP_TIER1_THRESHOLD, CAP_TIER2_MAX up to CAP_TIER2_THRESHOLD, CAP_TIER3_MAX above.
    function trancheCap(uint256 baseAmount) external pure returns (uint256);

    /// @notice The fee arithmetic, on explicit terms. Pure: the result depends on nothing but the
    ///         arguments. fee = min(baseAmount × rateBps / 10000, trancheCap_,
    ///         room left under orderTotal × cumulativeCapBps / 10000, baseAmount);
    ///         burnShare = fee / 2 (rounded down); treasuryShare = fee − burnShare.
    ///         No argument is validated: with terms obtained from `feeTerms` and `trancheCap` the
    ///         result equals `quote` under the configuration those terms were read from.
    function computeFee(
        uint256 baseAmount,
        uint256 rateBps,
        uint256 trancheCap_,
        uint256 cumulativeCapBps,
        uint256 orderTotal,
        uint256 feesChargedSoFar
    ) external pure returns (uint256 fee, uint256 treasuryShare, uint256 burnShare);

    /// @notice Default admin: set (or create) the global fee of a fee code. `rateBps` at most
    ///         MAX_RATE_BPS; `cumulativeCapBps` from 1 to MAX_CUMULATIVE_CAP_BPS.
    function setGlobalFee(bytes32 feeCode, uint16 rateBps, uint16 cumulativeCapBps) external;

    /// @notice Default admin: override an active fee code in one corridor. Same bounds as `setGlobalFee`.
    function setCorridorOverride(bytes32 corridorId, bytes32 feeCode, uint16 rateBps, uint16 cumulativeCapBps) external;

    /// @notice Default admin: remove a corridor override; the corridor falls back to the global fee.
    function clearCorridorOverride(bytes32 corridorId, bytes32 feeCode) external;

    /// @notice Like `feeTerms` but never reverts: `active` is false for an unknown fee code.
    function effectiveFee(bytes32 corridorId, bytes32 feeCode) external view returns (FeeConfig memory);

    /// @notice Share of every fee set aside for the EDM burn: 5000 (half). Constant.
    function BURN_RATIO_BPS() external view returns (uint256);
    /// @notice Highest rate any fee code or corridor can have: 1000 (10%). Constant.
    function MAX_RATE_BPS() external view returns (uint256);
    /// @notice Highest cumulative cap any fee code or corridor can have: 1000 (10% of the order). Constant.
    function MAX_CUMULATIVE_CAP_BPS() external view returns (uint256);
    /// @notice The fee code charged on a milestone release: keccak256("MILESTONE_FEE").
    function FEE_MILESTONE() external view returns (bytes32);
    function CAP_TIER1_THRESHOLD() external view returns (uint256);
    function CAP_TIER1_MAX() external view returns (uint256);
    function CAP_TIER2_THRESHOLD() external view returns (uint256);
    function CAP_TIER2_MAX() external view returns (uint256);
    function CAP_TIER3_MAX() external view returns (uint256);
}
