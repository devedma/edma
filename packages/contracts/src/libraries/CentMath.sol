// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

/// @title CentMath — fees and amounts in whole cents of USDvf
/// @notice USDvf has 6 decimals, so one cent is 10^4 base units (`CENT`). Every function here is
///         pure and works in base units; "whole cents" means a multiple of `CENT`.
///
///         `fee(amount, bps)` is the fee at `bps` basis points rounded HALF UP to the cent:
///         in cents, `(amount_cents × bps + 5000) div 10000`, where `amount_cents` may itself have
///         a fractional part (any amount is accepted, the result is always whole cents). An exact
///         half cent rounds up; anything below half a cent rounds down. The payer receives
///         `amount − fee`, so no residue is left anywhere.
///
///         Bounds. For `amount ≥ CENT` and `bps ≤ 5000`, `fee(amount, bps) ≤ amount`. The product
///         `amount × bps` is checked arithmetic: it cannot overflow for `amount ≤ type(uint160).max`
///         and `bps ≤ 10_000`; beyond `type(uint256).max` it reverts (panic 0x11). Callers bound
///         `bps` themselves and still check `fee ≤ amount` where a fee is taken from an amount.
///
///         The SDK (packages/sdk, `cents.ts`) implements the same functions; both are tested
///         against the same golden vectors (packages/contracts/test/fixtures/cent-math.vectors.json).
library CentMath {
    /// @notice One cent in base units of USDvf (6 decimals).
    uint256 internal constant CENT = 1e4;

    /// @notice Basis points in one whole: a rate of `BPS` is 100%.
    uint256 internal constant BPS = 10_000;

    /// @notice An amount that must be whole cents is not a multiple of `CENT`.
    error NotWholeCents(uint256 amount);

    /// @notice Fee on `amount` at `bps` basis points, rounded half up to the cent.
    /// @dev    `((amount × bps + (BPS × CENT) / 2) / (BPS × CENT)) × CENT`. Defined for any
    ///         `amount`, whole cents or not; the result is always a multiple of `CENT`. Zero for a
    ///         zero amount or a zero rate.
    function fee(uint256 amount, uint256 bps) internal pure returns (uint256) {
        return ((amount * bps + (BPS * CENT) / 2) / (BPS * CENT)) * CENT;
    }

    /// @notice `x` rounded down to whole cents.
    function floorCent(uint256 x) internal pure returns (uint256) {
        return (x / CENT) * CENT;
    }

    /// @notice Split of a whole-cent fee: `burn` is the fee's cents halved and rounded down,
    ///         `treasury` the rest, so an odd cent goes to the treasury. `treasury + burn == f`
    ///         always, and both are whole cents when `f` is. (For an `f` that is not whole cents,
    ///         `burn` is still whole cents and `treasury` carries the sub-cent remainder.)
    function split(uint256 f) internal pure returns (uint256 treasury, uint256 burn) {
        burn = ((f / CENT) / 2) * CENT;
        treasury = f - burn;
    }

    /// @notice True when `x` is a multiple of `CENT` (zero included).
    function isWholeCents(uint256 x) internal pure returns (bool) {
        return x % CENT == 0;
    }

    /// @notice Reverts with `NotWholeCents(x)` unless `x` is a multiple of `CENT`. Zero passes:
    ///         callers that refuse a zero amount check it separately.
    function requireWholeCents(uint256 x) internal pure {
        if (x % CENT != 0) revert NotWholeCents(x);
    }
}
