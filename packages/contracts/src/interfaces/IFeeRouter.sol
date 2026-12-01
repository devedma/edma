// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

/// @title IFeeRouter — protocol fee calculation
/// @notice Spec §9. Stateless about orders: the caller passes what the order has already paid.
///   F-1 a rate in basis points per fee code (milestone release: 50 bps)
///   F-2 a per-tranche cap by tranche size ($5k up to $1M, $25k up to $5M, $50k above; EDSD has 6 decimals)
///   F-3 a cumulative cap per order, measured against the ORDER TOTAL (150 bps for milestone fees)
///   F-4 corridor overrides, bounded: a rate can never exceed MAX_RATE_BPS
///   F-5/F-6 the fee splits exactly in half: `burnShare` = fee / 2 is set aside for the EDM burn,
///        `treasuryShare` = fee - burnShare goes to the treasury.
/// The EDM burn itself (decision D-7) is not performed here.
interface IFeeRouter {
    struct FeeConfig {
        uint16 rateBps;
        uint16 cumulativeCapBps; // 0 = no cumulative cap
        bool active;
    }

    event GlobalFeeSet(bytes32 indexed feeCode, uint16 rateBps, uint16 cumulativeCapBps);
    event CorridorOverrideSet(bytes32 indexed corridorId, bytes32 indexed feeCode, uint16 rateBps, uint16 cumulativeCapBps);
    event CorridorOverrideCleared(bytes32 indexed corridorId, bytes32 indexed feeCode);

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

    function setGlobalFee(bytes32 feeCode, uint16 rateBps, uint16 cumulativeCapBps) external;
    function setCorridorOverride(bytes32 corridorId, bytes32 feeCode, uint16 rateBps, uint16 cumulativeCapBps) external;
    function clearCorridorOverride(bytes32 corridorId, bytes32 feeCode) external;

    function effectiveFee(bytes32 corridorId, bytes32 feeCode) external view returns (FeeConfig memory);
    function BURN_RATIO_BPS() external view returns (uint256);
    function MAX_RATE_BPS() external view returns (uint256);
    function FEE_MILESTONE() external view returns (bytes32);
}
