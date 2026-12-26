// Gas of the market-order functions, measured on a warm system (fee recipients and attestors
// already used, as on a live network). Ceilings fail the build if a change makes them noticeably
// dearer; the figures are printed.
//
// Figures (hardhat, optimizer 200 runs, viaIR), first measurement: see the printed output and
// CHANGES-market-orders.md. Ceilings are about 15–20% above the measured value.
const { expect } = require("chai");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const m = require("../helpers/market");

const { id, u, SCHEMA_MARKET, ORG_INSPECTOR, M1, M2, marketFixture, createMarket, fundMarket, settleMarket, allocate } = m;

const CEILING = {
  create2: 540_000,
  fund2: 300_000,
  allocateFirst: 140_000,
  allocateLater: 120_000,
  accept: 60_000,
  revoke: 60_000,
  settle0: 760_000,
  settle3: 980_000,
  settle16: 1_900_000,
  create32: 8_000_000,
  create64: 9_500_000,
  fund64: 5_000_000,
  cancel64: 2_500_000,
};

describe("Marketplace / gas", function () {
  this.timeout(300_000);

  async function warm() {
    const f = await marketFixture();
    const w = id("MKT-warm");
    await createMarket(f, w);
    await fundMarket(f, w);
    for (let i = 0; i < 3; i++) await allocate(f, w, M1, f.subs[i], u(10_000), true);
    await settleMarket(f, w, M1);
    await settleMarket(f, w, M2);
    return f;
  }

  const gasOf = async (p) => (await (await p).wait()).gasUsed;

  it("createMarketOrder, fundMarketOrder, allocate, accept, revoke (two lots)", async function () {
    const f = await loadFixture(warm);
    const o = id("MKT-g1");
    const g = {};
    g.create2 = await gasOf(createMarket(f, o));
    g.fund2 = await gasOf(fundMarket(f, o));
    g.allocateFirst = await gasOf(allocate(f, o, M1, f.subs[5], u(1_000), false));
    g.allocateLater = await gasOf(allocate(f, o, M1, f.subs[6], u(1_000), false));
    g.accept = await gasOf(f.settlement.connect(f.operator).acceptAllocation(o, M1, 0, id("a")));
    g.revoke = await gasOf(f.settlement.connect(f.operator).revokeAllocation(o, M1, 1, 0, id("r")));
    console.log(`        ${JSON.stringify(Object.fromEntries(Object.entries(g).map(([k, v]) => [k, Number(v)])))}`);
    for (const k of Object.keys(g)) expect(g[k], k).to.be.lessThan(CEILING[k]);
  });

  for (const [k, count] of [["settle0", 0], ["settle3", 3], ["settle16", 16]]) {
    it(`settle of a market milestone with ${count} accepted allocations (new recipients)`, async function () {
      const f = await loadFixture(warm);
      const o = id(`MKT-${k}`);
      await createMarket(f, o);
      await fundMarket(f, o);
      // sub-suppliers that never received USDvf before (a first balance slot each: the dearest case)
      for (let i = 0; i < count; i++) await allocate(f, o, M1, f.subs[4 + (i % 16)], u(1_000) + BigInt(i) * 10_000n, true);
      const gas = await gasOf((await settleMarket(f, o, M1)).tx);
      console.log(`        settle, 2 attestations, ${count} allocations: ${gas} gas`);
      expect(gas).to.be.lessThan(CEILING[k]);
    });
  }

  it("growth with the number of milestones: create (market and ordinary), fund, cancelOrder", async function () {
    const f = await loadFixture(warm);
    const lots = (n) => Array.from({ length: n }, (_, i) => ({ milestoneId: id(`lot-${i}`), amount: u(10_000), schemaId: SCHEMA_MARKET, independentOrg: ORG_INSPECTOR }));
    const rows = [];
    for (const n of [1, 8, 32]) {
      const o = id(`MKT-n${n}`);
      const create = await gasOf(createMarket(f, o, { milestones: lots(n) }));
      const fund = await gasOf(fundMarket(f, o));
      const cancel = await gasOf(f.settlement.connect(f.operator).cancelOrder(o, id("refund")));
      rows.push({ n, create: Number(create), fund: Number(fund), cancel: Number(cancel) });
    }
    // ordinary createOrder with 32 milestones, for comparison
    const ordinary = Array.from({ length: 32 }, (_, i) => ({ milestoneId: id(`po-${i}`), weightBps: i === 31 ? 10_000 - 31 * 312 : 312, schemaId: m.SCHEMA_ON_BOARD }));
    const po = Number(await gasOf(m.createOrder(f, id("PO-32"), { milestones: ordinary, totalValue: u(1_000_000) })));
    console.log(`        ${JSON.stringify(rows)}; ordinary createOrder, 32 milestones: ${po}`);
    const per = (rows[2].create - rows[1].create) / 24;
    console.log(`        per additional market milestone: create ≈ ${Math.round(per)}, fund ≈ ${Math.round((rows[2].fund - rows[1].fund) / 24)}, cancel ≈ ${Math.round((rows[2].cancel - rows[1].cancel) / 24)}`);
    expect(rows[2].create).to.be.lessThan(CEILING.create32);
  });

  it("a 64-milestone market order: create, fund, cancelOrder (each within the 16,777,216 transaction gas cap)", async function () {
    const f = await loadFixture(warm);
    const o = id("MKT-64");
    const lots = Array.from({ length: 64 }, (_, i) => ({ milestoneId: id(`lot-${i}`), amount: u(10_000), schemaId: SCHEMA_MARKET, independentOrg: ORG_INSPECTOR }));
    const g = {};
    // Explicit gas limits: Hardhat's estimate for these calls overshoots the 2^24 cap it enforces on a
    // transaction's gas limit (EIP-7825), although the gas used is far below it.
    const limit = { gasLimit: 16_000_000 };
    g.create64 = await gasOf(createMarket(f, o, { milestones: lots, ...limit }));
    g.fund64 = await gasOf(fundMarket(f, o, limit));
    g.cancel64 = await gasOf(f.settlement.connect(f.operator).cancelOrder(o, id("refund"), limit));
    console.log(`        64 milestones: ${JSON.stringify(Object.fromEntries(Object.entries(g).map(([k, v]) => [k, Number(v)])))}`);
    for (const k of Object.keys(g)) expect(g[k], k).to.be.lessThan(CEILING[k]);
  });
});
