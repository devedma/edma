// Whole cents of USDvf: the same functions as the contracts' CentMath library
// (packages/contracts/src/libraries/CentMath.sol), checked against the same golden vectors
// (packages/contracts/test/fixtures/cent-math.vectors.json).

/** One cent in base units of USDvf (6 decimals): 10^4. Equals `CentMath.CENT`. */
export const CENT = 10_000n;

/** Basis points in one whole: a rate of `BPS` is 100%. Equals `CentMath.BPS`. */
export const BPS = 10_000n;

const HALF_CENT_BPS = (BPS * CENT) / 2n;
const UINT256_MAX = (1n << 256n) - 1n;

function uint256(name: string, value: bigint): bigint {
  if (typeof value !== "bigint") throw new TypeError(`${name}: expected a bigint, got ${typeof value}`);
  if (value < 0n || value > UINT256_MAX) throw new RangeError(`${name}: ${value} is not a uint256`);
  return value;
}

function rate(bps: bigint | number): bigint {
  if (typeof bps === "number") {
    if (!Number.isSafeInteger(bps)) throw new RangeError(`bps: ${bps} is not a safe integer`);
    return uint256("bps", BigInt(bps));
  }
  return uint256("bps", bps);
}

/**
 * Fee on `amount` (base units) at `bps` basis points, rounded half up to the cent:
 * `((amount × bps + BPS × CENT / 2) / (BPS × CENT)) × CENT`. An exact half cent rounds up;
 * anything below half a cent rounds down. Defined for any amount, whole cents or not; the result
 * is always whole cents. Equals `CentMath.fee`.
 *
 * For `amount ≥ CENT` and `bps ≤ 5000` the fee never exceeds the amount. Throws a `RangeError`
 * for a negative input and where the contract reverts: when `amount × bps` (plus the half cent)
 * does not fit in a uint256 (never for `amount ≤ 2^160 − 1` and `bps ≤ 10_000`).
 *
 * ```ts
 * centFee(333_333_330_000n, 100); // 3_333_330_000n  (1% of 333,333.33 → 3,333.33)
 * centFee(500_000n, 100);         // 10_000n         (1% of 0.50 → 0.01)
 * centFee(490_000n, 100);         // 0n              (1% of 0.49 → 0.00)
 * ```
 */
export function centFee(amount: bigint, bps: bigint | number): bigint {
  const a = uint256("amount", amount);
  const b = rate(bps);
  const product = a * b + HALF_CENT_BPS;
  if (product > UINT256_MAX) throw new RangeError(`centFee: amount × bps overflows uint256 (the contract reverts)`);
  return (product / (BPS * CENT)) * CENT;
}

/** `x` rounded down to whole cents. Equals `CentMath.floorCent`. */
export function floorCent(x: bigint): bigint {
  return (uint256("x", x) / CENT) * CENT;
}

/** True when `x` is a multiple of `CENT` (zero included). Equals `CentMath.isWholeCents`. */
export function isWholeCents(x: bigint): boolean {
  return uint256("x", x) % CENT === 0n;
}

/** The two halves of a fee, as `CentMath.split` returns them. */
export interface CentSplit {
  /** The rest of the fee: the larger half when the fee is an odd number of cents. */
  treasury: bigint;
  /** The fee's cents halved and rounded down, in base units. */
  burn: bigint;
}

/**
 * Split of a whole-cent fee: `burn` = the fee's cents halved and rounded down, `treasury` = the
 * rest, so an odd cent goes to the treasury. `treasury + burn === fee` always; both are whole
 * cents when `fee` is (otherwise `treasury` carries the sub-cent remainder). Equals
 * `CentMath.split`.
 *
 * ```ts
 * centSplit(3_333_330_000n); // { treasury: 1_666_670_000n, burn: 1_666_660_000n }
 * ```
 */
export function centSplit(fee: bigint): CentSplit {
  const f = uint256("fee", fee);
  const burn = (f / CENT / 2n) * CENT;
  return { treasury: f - burn, burn };
}
