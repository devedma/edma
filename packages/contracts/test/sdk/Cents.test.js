// @edma/sdk cents.ts: centFee, centSplit, floorCent, isWholeCents, CENT, BPS against the golden
// vectors shared with the Solidity test of CentMath (test/fixtures/cent-math.vectors.json), and
// against the library itself (through CentMathHarness) on 10,000 random (amount, bps) pairs.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const sdk = require("./_sdk");
const vectors = require("../fixtures/cent-math.vectors.json");

const { CENT, BPS, centFee, centSplit, floorCent, isWholeCents } = sdk;
const UINT160_MAX = (1n << 160n) - 1n;
const UINT256_MAX = (1n << 256n) - 1n;

// Deterministic pseudo-random numbers (mulberry32), as in test/libraries/CentMath.test.js.
function rng(seed) {
  let a = seed >>> 0;
  const next32 = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return BigInt((t ^ (t >>> 14)) >>> 0);
  };
  const bits = (n) => {
    let x = 0n;
    for (let i = 0; i < n; i += 32) x = (x << 32n) | next32();
    return x & ((1n << BigInt(n)) - 1n);
  };
  const magnitude = (lo, hi) => bits(lo + Number(next32() % BigInt(hi - lo + 1)));
  const below = (n) => next32() % BigInt(n);
  return { magnitude, below };
}

describe("SDK cents: whole-cent arithmetic (CentMath)", function () {
  this.timeout(180000);

  it("exports CENT = 10^4 and BPS = 10,000, as the vectors and the library", async function () {
    expect(CENT).to.equal(10_000n);
    expect(BPS).to.equal(10_000n);
    expect(CENT).to.equal(BigInt(vectors.cent));
    expect(BPS).to.equal(BigInt(vectors.bps));
    const harness = await (await ethers.getContractFactory("CentMathHarness")).deploy();
    expect(await harness.CENT()).to.equal(CENT);
    expect(await harness.BPS()).to.equal(BPS);
  });

  describe("golden vectors", function () {
    it("centFee: every vector (bps as bigint and as number)", function () {
      expect(vectors.fee.length).to.be.greaterThan(40);
      for (const v of vectors.fee) {
        expect(centFee(BigInt(v.amount), BigInt(v.bps)), v.name).to.equal(BigInt(v.fee));
        expect(centFee(BigInt(v.amount), Number(v.bps)), v.name).to.equal(BigInt(v.fee));
      }
    });

    it("centSplit: every vector", function () {
      for (const v of vectors.split) {
        expect(centSplit(BigInt(v.fee)), v.name).to.deep.equal({ treasury: BigInt(v.treasury), burn: BigInt(v.burn) });
      }
    });

    it("floorCent and isWholeCents: every vector", function () {
      for (const v of vectors.floorCent) expect(floorCent(BigInt(v.x)), v.x).to.equal(BigInt(v.floor));
      for (const v of vectors.isWholeCents) expect(isWholeCents(BigInt(v.x)), v.x).to.equal(v.whole);
    });
  });

  it("the design's examples", function () {
    const usd = (s) => ethers.parseUnits(s.replace(/,/g, ""), 6);
    expect(centFee(usd("333,333.33"), 100)).to.equal(usd("3,333.33"));
    expect(centFee(usd("0.50"), 100)).to.equal(usd("0.01"));
    expect(centFee(usd("0.49"), 100)).to.equal(0n);
    expect(centFee(usd("356,400.00"), 50)).to.equal(usd("1,782.00"));
    expect(centFee(usd("100,000.00"), 50)).to.equal(usd("500.00"));
    expect(centFee(usd("0.01"), 50)).to.equal(0n);
    expect(centSplit(usd("3,333.33"))).to.deep.equal({ treasury: usd("1,666.67"), burn: usd("1,666.66") });
  });

  it("equals CentMath on 10,000 random (amount, bps) pairs and 2,000 random splits (fixed seed)", async function () {
    const harness = await (await ethers.getContractFactory("CentMathHarness")).deploy();
    const r = rng(0xed0a);
    const amounts = [];
    const rates = [];
    for (let i = 0; i < 10_000; i++) {
      amounts.push(r.magnitude(0, 160) % (UINT160_MAX + 1n));
      rates.push(r.below(1001));
    }
    const wrong = [];
    for (let i = 0; i < amounts.length; i += 1000) {
      const a = amounts.slice(i, i + 1000);
      const b = rates.slice(i, i + 1000);
      const onChain = await harness.feeBatch(a, b);
      a.forEach((x, j) => {
        const mine = centFee(x, b[j]);
        if (mine !== onChain[j]) wrong.push(`${x} at ${b[j]} bps: sdk ${mine}, chain ${onChain[j]}`);
      });
    }
    expect(wrong).to.deep.equal([]);

    const fees = Array.from({ length: 2000 }, () => r.magnitude(0, 140) * CENT);
    const [treasury, burn] = await harness.splitBatch(fees);
    const wrongSplit = fees.flatMap((f, j) => {
      const s = centSplit(f);
      return s.treasury === treasury[j] && s.burn === burn[j] ? [] : [`${f}`];
    });
    expect(wrongSplit).to.deep.equal([]);
  });

  it("refuses what is not a uint256, and throws where the contract reverts", function () {
    expect(() => centFee(-1n, 100)).to.throw(RangeError);
    expect(() => centFee(1n, -1)).to.throw(RangeError);
    expect(() => centFee(1n, 1.5)).to.throw(RangeError);
    expect(() => centFee(100, 100)).to.throw(TypeError);
    expect(() => centFee(UINT256_MAX, 2)).to.throw(RangeError, /overflows uint256/);
    expect(centFee(UINT160_MAX, 1000)).to.equal(((UINT160_MAX * 1000n + 50_000_000n) / 100_000_000n) * CENT);
    expect(() => floorCent(-1n)).to.throw(RangeError);
    expect(() => isWholeCents(UINT256_MAX + 1n)).to.throw(RangeError);
    expect(() => centSplit(-10_000n)).to.throw(RangeError);
    expect(floorCent(UINT256_MAX)).to.equal(UINT256_MAX - (UINT256_MAX % CENT));
  });
});
