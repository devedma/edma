// CentMath (src/libraries/CentMath.sol): fees rounded half up to the cent, the burn/treasury split
// at cent granularity, floorCent, and the whole-cent checks, through CentMathHarness
// (src/libraries/test). The golden vectors in test/fixtures/cent-math.vectors.json are shared with
// the SDK's test (test/sdk/Cents.test.js), so the two implementations cannot disagree.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const vectors = require("../fixtures/cent-math.vectors.json");

const CENT = 10_000n;
const BPS = 10_000n;
const UINT160_MAX = (1n << 160n) - 1n;
const UINT256_MAX = (1n << 256n) - 1n;

// The formula of the design (section 4.4), as an independent reference in BigInt.
const refFee = (amount, bps) => ((amount * bps + (BPS * CENT) / 2n) / (BPS * CENT)) * CENT;
const refSplit = (f) => {
  const burn = (f / CENT / 2n) * CENT;
  return [f - burn, burn];
};

// USDvf base units from a display string: usd("333,333.33") = 333333330000n.
const usd = (s) => ethers.parseUnits(s.replace(/,/g, ""), 6);

// Deterministic pseudo-random numbers (mulberry32), so every run checks the same inputs.
function rng(seed) {
  let a = seed >>> 0;
  const next32 = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return BigInt(((t ^ (t >>> 14)) >>> 0));
  };
  const bits = (n) => {
    let x = 0n;
    for (let i = 0; i < n; i += 32) x = (x << 32n) | next32();
    return x & ((1n << BigInt(n)) - 1n);
  };
  // A uniformly random bit length in [lo, hi], then a uniform value below 2^length: small and
  // huge amounts are equally represented.
  const magnitude = (lo, hi) => {
    const len = lo + Number(next32() % BigInt(hi - lo + 1));
    return bits(len);
  };
  const below = (n) => next32() % BigInt(n);
  return { bits, magnitude, below };
}

// Evaluates many fees in one eth_call; chunks keep each call well under the block gas limit.
async function feesOf(harness, amounts, bps) {
  const out = [];
  for (let i = 0; i < amounts.length; i += 1000) {
    out.push(...(await harness.feeBatch(amounts.slice(i, i + 1000), bps.slice(i, i + 1000))));
  }
  return out;
}

describe("CentMath", function () {
  // The randomised tests evaluate thousands of inputs through eth_call batches.
  this.timeout(180000);

  async function deploy() {
    const harness = await (await ethers.getContractFactory("CentMathHarness")).deploy();
    return { harness };
  }

  it("CENT is 10^4 base units (one cent of a 6-decimal token) and BPS is 10,000", async function () {
    const { harness } = await loadFixture(deploy);
    expect(await harness.CENT()).to.equal(CENT);
    expect(await harness.BPS()).to.equal(BPS);
    expect(BigInt(vectors.cent)).to.equal(CENT);
    expect(BigInt(vectors.bps)).to.equal(BPS);
  });

  describe("golden vectors (shared with the SDK)", function () {
    it("fee: every vector, and every vector equals the design's formula", async function () {
      const { harness } = await loadFixture(deploy);
      expect(vectors.fee.length).to.be.greaterThan(40);
      for (const v of vectors.fee) {
        const [amount, bps, expected] = [BigInt(v.amount), BigInt(v.bps), BigInt(v.fee)];
        expect(refFee(amount, bps), v.name).to.equal(expected);
        expect(await harness.fee(amount, bps), v.name).to.equal(expected);
      }
    });

    it("split: every vector", async function () {
      const { harness } = await loadFixture(deploy);
      for (const v of vectors.split) {
        const [treasury, burn] = [...(await harness.split(BigInt(v.fee)))];
        expect([treasury, burn], v.name).to.deep.equal([BigInt(v.treasury), BigInt(v.burn)]);
        expect(refSplit(BigInt(v.fee)), v.name).to.deep.equal([BigInt(v.treasury), BigInt(v.burn)]);
      }
    });

    it("floorCent and isWholeCents: every vector", async function () {
      const { harness } = await loadFixture(deploy);
      for (const v of vectors.floorCent) {
        expect(await harness.floorCent(BigInt(v.x)), v.x).to.equal(BigInt(v.floor));
      }
      for (const v of vectors.isWholeCents) {
        expect(await harness.isWholeCents(BigInt(v.x)), v.x).to.equal(v.whole);
      }
    });
  });

  describe("fee", function () {
    it("the design's examples", async function () {
      const { harness } = await loadFixture(deploy);
      expect(await harness.fee(usd("333,333.33"), 100)).to.equal(usd("3,333.33"));
      expect(await harness.fee(usd("0.50"), 100)).to.equal(usd("0.01"));
      expect(await harness.fee(usd("0.49"), 100)).to.equal(0n);
      expect(await harness.fee(usd("356,400.00"), 50)).to.equal(usd("1,782.00"));
      expect(await harness.fee(usd("100,000.00"), 50)).to.equal(usd("500.00"));
      expect(await harness.fee(usd("0.01"), 50)).to.equal(0n);
      expect(await harness.fee(usd("600,000.00"), 100)).to.equal(usd("6,000.00"));
    });

    it("exact half cents round up, one base unit less rounds down, for every rate 1..1000 bps", async function () {
      const { harness } = await loadFixture(deploy);
      // For each rate and k = 1, 2, 3: `at` is the least amount whose fee reaches k cents
      // (amount × bps ≥ (k − ½) cent × BPS); `at − 1` must still give k − 1 cents.
      const amounts = [];
      const rates = [];
      const expected = [];
      let exactHalves = 0;
      for (let b = 1n; b <= 1000n; b++) {
        for (let k = 1n; k <= 3n; k++) {
          const threshold = (2n * k - 1n) * ((BPS * CENT) / 2n);
          const at = (threshold + b - 1n) / b;
          if (at * b === threshold) exactHalves++;
          amounts.push(at, at - 1n);
          rates.push(b, b);
          expected.push(k * CENT, (k - 1n) * CENT);
        }
      }
      expect(exactHalves).to.be.greaterThan(100); // many rates hit the half cent exactly
      const got = await feesOf(harness, amounts, rates);
      const wrong = got.flatMap((g, i) => (g === expected[i] ? [] : [`${amounts[i]} at ${rates[i]} bps: ${g}, expected ${expected[i]}`]));
      expect(wrong).to.deep.equal([]);
      expect(got.length).to.equal(6000);
    });

    it("named half-cent boundaries: 1% of 0.50 / 0.499999 / 0.500001, 0.5% of 1.00 / 0.999999", async function () {
      const { harness } = await loadFixture(deploy);
      expect(await harness.fee(500_000n, 100)).to.equal(CENT);
      expect(await harness.fee(499_999n, 100)).to.equal(0n);
      expect(await harness.fee(500_001n, 100)).to.equal(CENT);
      expect(await harness.fee(1_000_000n, 50)).to.equal(CENT);
      expect(await harness.fee(999_999n, 50)).to.equal(0n);
      expect(await harness.fee(1_500_000n, 100)).to.equal(2n * CENT);
      expect(await harness.fee(1_499_999n, 100)).to.equal(CENT);
    });

    it("zero amount or zero rate gives zero", async function () {
      const { harness } = await loadFixture(deploy);
      expect(await harness.fee(0, 0)).to.equal(0n);
      expect(await harness.fee(0, 100)).to.equal(0n);
      expect(await harness.fee(0, 1000)).to.equal(0n);
      expect(await harness.fee(usd("1,000,000.00"), 0)).to.equal(0n);
      expect(await harness.fee(UINT160_MAX, 0)).to.equal(0n);
    });

    it("amounts that are not whole cents: defined, whole cents out, equal to the formula", async function () {
      const { harness } = await loadFixture(deploy);
      const r = rng(0xc3a7);
      const amounts = [];
      const rates = [];
      for (let i = 0; i < 2000; i++) {
        let a = r.magnitude(1, 80);
        if (a % CENT === 0n) a += 1n + r.below(9999);
        amounts.push(a);
        rates.push(r.below(1001));
      }
      const got = await feesOf(harness, amounts, rates);
      expect(amounts.every((a) => a % CENT !== 0n)).to.equal(true);
      const wrong = got.flatMap((g, i) =>
        g % CENT === 0n && g === refFee(amounts[i], rates[i]) ? [] : [`${amounts[i]} at ${rates[i]} bps: ${g}`]
      );
      expect(wrong).to.deep.equal([]);
      expect(got.length).to.equal(2000);
    });

    it("fee ≤ amount for every amount ≥ 1 cent and rate ≤ 1000 bps: 10,000 random pairs (fixed seed)", async function () {
      const { harness } = await loadFixture(deploy);
      const r = rng(20261208);
      const amounts = [];
      const rates = [];
      for (let i = 0; i < 10_000; i++) {
        amounts.push(CENT + r.magnitude(0, 160) % (UINT160_MAX - CENT + 1n));
        rates.push(r.below(1001));
      }
      const got = await feesOf(harness, amounts, rates);
      const wrong = got.flatMap((g, i) =>
        g <= amounts[i] && g === refFee(amounts[i], rates[i]) ? [] : [`${amounts[i]} at ${rates[i]} bps: ${g}`]
      );
      expect(wrong).to.deep.equal([]);
      expect(got.length).to.equal(10_000);
    });

    it("fee ≤ amount in the worst cases: the smallest amounts at every rate up to 1000 bps", async function () {
      const { harness } = await loadFixture(deploy);
      // The ratio fee / amount is largest just where the fee steps up to a new cent, and for the
      // smallest amounts. Every rate 1..1000 with: 1 cent, 1 cent + 1, and the least amount ≥ 1
      // cent giving 1, 2, 3 cents.
      const amounts = [];
      const rates = [];
      for (let b = 1n; b <= 1000n; b++) {
        const candidates = [CENT, CENT + 1n];
        for (let k = 1n; k <= 3n; k++) {
          const at = ((2n * k - 1n) * ((BPS * CENT) / 2n) + b - 1n) / b;
          if (at >= CENT) candidates.push(at);
        }
        for (const a of candidates) {
          amounts.push(a);
          rates.push(b);
        }
      }
      const got = await feesOf(harness, amounts, rates);
      let worst = 0;
      const wrong = got.flatMap((g, i) => (g <= amounts[i] ? [] : [`${amounts[i]} at ${rates[i]} bps: ${g}`]));
      expect(wrong).to.deep.equal([]);
      for (let i = 0; i < got.length; i++) worst = Math.max(worst, Number((got[i] * 1_000_000n) / amounts[i]));
      // At 1000 bps the least amount charged one cent is 0.05 (0.005 rounds up): 20% of it.
      expect(await harness.fee(50_000n, 1000)).to.equal(CENT);
      expect(worst).to.equal(200_000); // 0.2 in millionths: the largest ratio found
    });

    it("no overflow at type(uint160).max with 1000 bps (and 10,000 bps); the full uint256 range panics", async function () {
      const { harness } = await loadFixture(deploy);
      expect(await harness.fee(UINT160_MAX, 1000)).to.equal(refFee(UINT160_MAX, 1000n));
      expect(await harness.fee(UINT160_MAX, 10_000)).to.equal(refFee(UINT160_MAX, 10_000n));
      expect((await harness.fee(UINT160_MAX, 1000)) % CENT).to.equal(0n);
      // Beyond the documented domain the checked multiplication reverts instead of wrapping.
      await expect(harness.fee(UINT256_MAX, 2)).to.be.revertedWithPanic(0x11);
    });
  });

  describe("split", function () {
    it("even and odd cent fees: the odd cent goes to the treasury", async function () {
      const { harness } = await loadFixture(deploy);
      expect([...(await harness.split(0))]).to.deep.equal([0n, 0n]);
      expect([...(await harness.split(CENT))]).to.deep.equal([CENT, 0n]);
      expect([...(await harness.split(2n * CENT))]).to.deep.equal([CENT, CENT]);
      expect([...(await harness.split(3n * CENT))]).to.deep.equal([2n * CENT, CENT]);
      expect([...(await harness.split(usd("6,000.00")))]).to.deep.equal([usd("3,000.00"), usd("3,000.00")]);
      expect([...(await harness.split(usd("3,333.33")))]).to.deep.equal([usd("1,666.67"), usd("1,666.66")]);
    });

    it("treasury + burn == fee, both whole cents, treasury − burn ∈ {0, 1 cent}: 4,000 random fees", async function () {
      const { harness } = await loadFixture(deploy);
      const r = rng(0x5911);
      const fees = [];
      for (let i = 0; i < 4000; i++) fees.push(r.magnitude(0, 140) * CENT);
      for (let i = 0; i < fees.length; i += 1000) {
        const chunk = fees.slice(i, i + 1000);
        const [treasury, burn] = await harness.splitBatch(chunk);
        const wrong = chunk.flatMap((f, j) => {
          const [t, b] = [treasury[j], burn[j]];
          const [rt, rb] = refSplit(f);
          const ok =
            t + b === f &&
            t % CENT === 0n &&
            b % CENT === 0n &&
            t - b === ((f / CENT) % 2n === 0n ? 0n : CENT) &&
            t === rt &&
            b === rb;
          return ok ? [] : [`${f}: treasury ${t}, burn ${b}`];
        });
        expect(wrong).to.deep.equal([]);
        expect(chunk.length).to.equal(1000);
      }
    });
  });

  describe("floorCent, isWholeCents, requireWholeCents", function () {
    it("floorCent rounds down to the cent", async function () {
      const { harness } = await loadFixture(deploy);
      expect(await harness.floorCent(0)).to.equal(0n);
      expect(await harness.floorCent(9_999)).to.equal(0n);
      expect(await harness.floorCent(10_000)).to.equal(CENT);
      expect(await harness.floorCent(19_999)).to.equal(CENT);
      expect(await harness.floorCent(usd("333,333.33") + 9_999n)).to.equal(usd("333,333.33"));
      expect(await harness.floorCent(UINT256_MAX)).to.equal(UINT256_MAX - (UINT256_MAX % CENT));
    });

    it("isWholeCents: multiples of 10^4, zero included", async function () {
      const { harness } = await loadFixture(deploy);
      expect(await harness.isWholeCents(0)).to.equal(true);
      expect(await harness.isWholeCents(1)).to.equal(false);
      expect(await harness.isWholeCents(9_999)).to.equal(false);
      expect(await harness.isWholeCents(10_000)).to.equal(true);
      expect(await harness.isWholeCents(10_001)).to.equal(false);
      expect(await harness.isWholeCents(usd("333,333.33"))).to.equal(true);
    });

    it("requireWholeCents reverts NotWholeCents(amount) with the offending amount, passes whole cents", async function () {
      const { harness } = await loadFixture(deploy);
      for (const x of [1n, 9_999n, 10_001n, usd("0.01") + 1n, UINT256_MAX]) {
        await expect(harness.requireWholeCents(x)).to.be.revertedWithCustomError(harness, "NotWholeCents").withArgs(x);
      }
      for (const x of [0n, CENT, usd("333,333.33"), UINT256_MAX - (UINT256_MAX % CENT)]) {
        await expect(harness.requireWholeCents(x)).to.not.be.reverted;
      }
      // The selector later contracts share: NotWholeCents(uint256).
      const fragment = harness.interface.getError("NotWholeCents");
      expect(fragment.format()).to.equal("NotWholeCents(uint256)");
      expect(fragment.selector).to.equal(ethers.id("NotWholeCents(uint256)").slice(0, 10));
    });
  });
});
