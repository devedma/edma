// Fees of market orders (design tasks L1.2 and, for TradeSettlement, L1.3): the 1% transfer fee
// fixed at funding and taken at settlement from each accepted allocation (CentMath, half up to
// the cent, split with CentMath.split), its cumulative cap, no per-tranche cap; the market release
// fee read under MARKET_RELEASE_FEE (0), and a non-zero one computed in whole cents; ordinary
// orders on the same deployment unchanged.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const { anyValue } = require("@nomicfoundation/hardhat-chai-matchers/withArgs");
const m = require("../helpers/market");

const {
  id, u, SCHEMA_MARKET, ORG_INSPECTOR, FEE_TRANSFER, FEE_MARKET_RELEASE, M1,
  marketFixture, createMarket, fundMarket, createAndFundMarket, settleMarket, allocate, centFee, centSplit, CENT,
} = m;

const ORDER = id("MKT-F");
const oneLot = (amount) => [{ milestoneId: M1, amount, schemaId: SCHEMA_MARKET, independentOrg: ORG_INSPECTOR }];

async function fees(f) {
  return [await f.edsd.balanceOf(f.treasury.address), await f.edsd.balanceOf(f.burnReserve.address)];
}

/// Settle a one-lot order of `total` with one accepted allocation of `alloc`; returns what moved.
async function oneAllocation(f, orderId, total, alloc, opts = {}) {
  await createAndFundMarket(f, orderId, { milestones: oneLot(total), ...opts });
  await allocate(f, orderId, M1, f.subs[0], alloc, true);
  const [t0, b0] = await fees(f);
  const s0 = await f.edsd.balanceOf(f.subs[0]);
  const { tx } = await settleMarket(f, orderId, M1);
  const [t1, b1] = await fees(f);
  return { tx, treasury: t1 - t0, burn: b1 - b0, sub: (await f.edsd.balanceOf(f.subs[0])) - s0 };
}

describe("Marketplace / fees (L1.2, L1.3)", function () {
  it("1% of 600,000.00 is 6,000.00, split 3,000.00 / 3,000.00; destination balances", async function () {
    const f = await loadFixture(marketFixture);
    const r = await oneAllocation(f, ORDER, u(1_000_000), u(600_000));
    expect([r.sub, r.treasury, r.burn]).to.deep.equal([u(594_000), u(3_000), u(3_000)]);
    await expect(r.tx).to.emit(f.settlement, "AllocationPaid").withArgs(ORDER, M1, 0, f.subs[0], u(600_000), u(6_000), u(594_000));
  });

  it("no per-tranche cap: 1% of a 10,000,000.00 allocation is 100,000.00", async function () {
    const f = await loadFixture(marketFixture);
    const r = await oneAllocation(f, ORDER, u(20_000_000), u(10_000_000));
    expect([r.sub, r.treasury + r.burn]).to.deep.equal([u(9_900_000), u(100_000)]);
  });

  describe("rounding: half up to the cent (golden values)", function () {
    for (const [alloc, fee, treasury, burn] of [
      ["333333.33", "3333.33", "1666.67", "1666.66"], // odd cent to the treasury
      ["0.50", "0.01", "0.01", "0"],                  // exact half cent rounds up
      ["0.49", "0", "0", "0"],
      ["12.50", "0.13", "0.07", "0.06"],              // 0.125 → 0.13
      ["12.49", "0.12", "0.06", "0.06"],              // 0.1249 → 0.12
      ["356400", "3564", "1782", "1782"],
    ]) {
      it(`1% of ${alloc} → ${fee} (treasury ${treasury}, burn reserve ${burn})`, async function () {
        const f = await loadFixture(marketFixture);
        const r = await oneAllocation(f, ORDER, u(1_000_000), u(alloc));
        expect([r.treasury + r.burn, r.treasury, r.burn, r.sub]).to.deep.equal([u(fee), u(treasury), u(burn), u(alloc) - u(fee)]);
        expect(centFee(u(alloc), 100)).to.equal(u(fee));
        expect(centSplit(u(fee))).to.deep.equal([u(treasury), u(burn)]);
        // every amount moved is whole cents (M-12)
        for (const x of [r.treasury, r.burn, r.sub]) expect(x % CENT).to.equal(0n);
      });
    }
  });

  it("the split is per allocation: two allocations with odd-cent fees give the treasury both extra cents", async function () {
    const f = await loadFixture(marketFixture);
    await createAndFundMarket(f, ORDER, { milestones: oneLot(u(1_000_000)) });
    await allocate(f, ORDER, M1, f.subs[0], u("1.00"), true); // fee 0.01 → 0.01 / 0
    await allocate(f, ORDER, M1, f.subs[1], u("3.00"), true); // fee 0.03 → 0.02 / 0.01
    const [t0, b0] = await fees(f);
    await settleMarket(f, ORDER, M1);
    const [t1, b1] = await fees(f);
    expect([t1 - t0, b1 - b0]).to.deep.equal([u("0.03"), u("0.01")]);
  });

  it("terms are fixed at funding: a FEE_TRANSFER change after funding does not reach the order; an order funded after it pays the new rate", async function () {
    const f = await loadFixture(marketFixture);
    await createAndFundMarket(f, ORDER, { milestones: oneLot(u(1_000_000)) });
    await f.feeRouter.connect(f.admin).setGlobalFee(FEE_TRANSFER, 250, 300);
    await allocate(f, ORDER, M1, f.subs[0], u(100_000), true);
    const s0 = await f.edsd.balanceOf(f.subs[0]);
    await settleMarket(f, ORDER, M1);
    expect((await f.edsd.balanceOf(f.subs[0])) - s0).to.equal(u(99_000)); // old 1%
    const r = await oneAllocation(f, id("MKT-F2"), u(1_000_000), u(100_000), { transferBps: 250 });
    expect(r.treasury + r.burn).to.equal(u(2_500));
  });

  it("the cumulative cap of the transfer fee binds across milestones and is rounded down to whole cents", async function () {
    const f = await loadFixture(marketFixture);
    // 1% per allocation, at most 0.01% of the order in total: 1,000,000.03 × 1 / 10000 = 100.000003 → 100.00
    await f.feeRouter.connect(f.admin).setGlobalFee(FEE_TRANSFER, 100, 1);
    const lots = [
      { milestoneId: M1, amount: u("500000.03"), schemaId: SCHEMA_MARKET, independentOrg: ORG_INSPECTOR },
      { milestoneId: m.M2, amount: u(500_000), schemaId: SCHEMA_MARKET, independentOrg: m.ORG_INSPECTOR2 },
    ];
    await createAndFundMarket(f, ORDER, { milestones: lots });
    await allocate(f, ORDER, M1, f.subs[0], u("6000.00"), true);  // 60.00
    await allocate(f, ORDER, m.M2, f.subs[1], u("9000.00"), true); // 90.00, only 40.00 left
    await settleMarket(f, ORDER, M1);
    await settleMarket(f, ORDER, m.M2);
    expect(await f.edsd.balanceOf(f.subs[0])).to.equal(u(5_940));
    expect(await f.edsd.balanceOf(f.subs[1])).to.equal(u(9_000) - u(40));
    expect((await f.settlement.getMarketOrder(ORDER)).transferFeesCharged).to.equal(u(100));
    expect((await f.settlement.getMarketMilestone(ORDER, m.M2)).transferFee).to.equal(u(40));
  });

  describe("release fee of market orders (MARKET_RELEASE_FEE)", function () {
    it("0: Released carries only the transfer fees and sub-supplier payouts; feesCharged stays 0; receipt fee 0", async function () {
      const f = await loadFixture(marketFixture);
      const r = await oneAllocation(f, ORDER, u(1_000_000), u(100_000));
      await expect(r.tx).to.emit(f.edsd, "Released").withArgs(m.subjectOf(ORDER, M1), f.supplier.address, u(1_000_000), u(100_000), u(900_000), await f.settlement.getAddress());
      const o = await f.settlement.getOrder(ORDER);
      expect(o.feesCharged).to.equal(0n);
      const rc = await f.settlement.getReceipt((await f.settlement.getMilestone(ORDER, M1)).receiptId);
      expect([rc.fee, rc.netToSupplier]).to.deep.equal([0n, u(900_000)]);
    });

    it("non-zero (if ever set): computed with CentMath in whole cents, split with CentMath.split, capped by the per-tranche and cumulative caps", async function () {
      const f = await loadFixture(marketFixture);
      await f.feeRouter.connect(f.admin).setGlobalFee(FEE_MARKET_RELEASE, 50, 150);
      // 0.5% of 1,234.57 = 6.17285 → 6.17; split 3.09 / 3.08
      await createMarket(f, ORDER, { milestones: oneLot(u("1234.57")) });
      await fundMarket(f, ORDER, { releaseBps: 50 });
      const [t0, b0] = await fees(f);
      const { tx } = await settleMarket(f, ORDER, M1);
      const [t1, b1] = await fees(f);
      expect([t1 - t0, b1 - b0]).to.deep.equal([u("3.09"), u("3.08")]);
      await expect(tx).to.emit(f.settlement, "MilestoneSettled")
        .withArgs(ORDER, M1, anyValue, anyValue, f.supplier.address, u("1234.57"), u("6.17"), u("1228.40"));
      const ms = await f.settlement.getMilestone(ORDER, M1);
      const rc = await f.settlement.getReceipt(ms.receiptId);
      expect([rc.fee, rc.treasuryAmount, rc.burnReserveAmount, rc.netToSupplier]).to.deep.equal([u("6.17"), u("3.09"), u("3.08"), u("1228.40")]);
      expect((await f.settlement.getOrder(ORDER)).feesCharged).to.equal(u("6.17"));
    });

    it("non-zero release fee: the per-tranche cap of the fee router applies (1% of 1,000,000.00 capped at 5,000.00)", async function () {
      const f = await loadFixture(marketFixture);
      await f.feeRouter.connect(f.admin).setGlobalFee(FEE_MARKET_RELEASE, 100, 150);
      await createMarket(f, ORDER, { milestones: oneLot(u(1_000_000)) });
      await fundMarket(f, ORDER, { releaseBps: 100 });
      expect(await f.settlement.trancheFeeCapOf(ORDER, M1)).to.equal(u(5_000));
      await settleMarket(f, ORDER, M1);
      expect((await f.settlement.getOrder(ORDER)).feesCharged).to.equal(u(5_000));
      expect(await f.edsd.balanceOf(f.supplier.address)).to.equal(u(995_000));
    });

    it("non-zero release fee with allocations: treasury and burn reserve receive release share + transfer share in one release", async function () {
      const f = await loadFixture(marketFixture);
      await f.feeRouter.connect(f.admin).setGlobalFee(FEE_MARKET_RELEASE, 50, 150);
      await createMarket(f, ORDER, { milestones: oneLot(u(100_000)) });
      await fundMarket(f, ORDER, { releaseBps: 50 });
      await allocate(f, ORDER, M1, f.subs[0], u(99_500), true); // the whole capacity
      const [t0, b0] = await fees(f);
      await settleMarket(f, ORDER, M1);
      const [t1, b1] = await fees(f);
      // release fee 500.00 (250 / 250), transfer fee 995.00 (497.50 / 497.50)
      expect([t1 - t0, b1 - b0]).to.deep.equal([u("747.50"), u("747.50")]);
      expect(await f.edsd.balanceOf(f.subs[0])).to.equal(u("98505"));
      expect(await f.edsd.balanceOf(f.supplier.address)).to.equal(0n);
    });
  });

  it("an ordinary order on the same deployment still pays 0.5% with its caps under MILESTONE_FEE", async function () {
    const f = await loadFixture(marketFixture);
    await m.createAndFund(f, id("PO-1"));
    await m.settleOk(f, id("PO-1"), m.ON_BOARD);
    // 0.5% of 90,000.00 = 450.00
    expect((await f.settlement.getOrder(id("PO-1"))).feesCharged).to.equal(u(450));
    expect(await f.settlement.feeTermsOf(id("PO-1"))).to.deep.equal([true, 50n, 150n]);
  });

  it("FeeRouter accepts the market release terms (0, 1) and refuses a zero cumulative cap", async function () {
    const f = await loadFixture(marketFixture);
    await expect(f.feeRouter.connect(f.admin).setGlobalFee(FEE_MARKET_RELEASE, 0, 1)).to.emit(f.feeRouter, "GlobalFeeSet").withArgs(FEE_MARKET_RELEASE, 0, 1);
    await expect(f.feeRouter.connect(f.admin).setGlobalFee(FEE_MARKET_RELEASE, 0, 0)).to.be.revertedWithCustomError(f.feeRouter, "InvalidCumulativeCap");
  });
});
