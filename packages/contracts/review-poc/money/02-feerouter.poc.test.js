// Adversarial review, money contracts — FeeRouter as used by TradeSettlement.
const { expect } = require("chai");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const h = require("../../test/helpers/fixture");
const { id, u } = h;

describe("PoC / FeeRouter", function () {
  it("MEDIUM: after an order is funded the FeeRouter admin, in one transaction with no delay, raises its fee from 0.50% to 10% and removes the 1.50% cap (cumulativeCapBps = 0)", async function () {
    const f = await loadFixture(h.deployFixture);
    const ORDER = id("PO-FEE");
    const TOTAL = u(30_000);
    await h.createAndFund(f, ORDER, { totalValue: TOTAL }); // supplier agreed to 0.50% / 1.50% max

    const FEE = await f.feeRouter.FEE_MILESTONE();
    await f.feeRouter.connect(f.admin).setGlobalFee(FEE, 1000, 0);

    for (const m of [h.ON_BOARD, h.CUSTOMS, h.ARRIVAL_QA]) {
      await h.settleOk(f, ORDER, m, { factHash: id("fact" + m) });
    }
    const fees = (await f.settlement.getOrder(ORDER)).feesCharged;
    expect(fees).to.equal(u(3_000)); // 10% of the order
    expect(fees).to.equal(((TOTAL * 150n) / 10_000n / 3n) * 20n); // 20x the agreed 0.50%
    expect(fees > (TOTAL * 150n) / 10_000n).to.equal(true); // above the "1.50% cumulative cap"
    expect(await f.edsd.balanceOf(f.supplier.address)).to.equal(TOTAL - u(3_000));
  });

  it("MEDIUM (same): the change can be aimed at one settlement — raised just before it, restored just after", async function () {
    const f = await loadFixture(h.deployFixture);
    const ORDER = id("PO-SANDWICH");
    await h.createAndFund(f, ORDER, { totalValue: u(30_000) });
    const FEE = await f.feeRouter.FEE_MILESTONE();
    const ev = await h.evidenceFor(f, ORDER, h.CUSTOMS);
    await f.feeRouter.connect(f.admin).setGlobalFee(FEE, 1000, 0);
    await h.settleWith(f, ORDER, h.CUSTOMS, ev);
    await f.feeRouter.connect(f.admin).setGlobalFee(FEE, 50, 150);
    const r = await f.settlement.getReceipt((await f.settlement.getMilestone(ORDER, h.CUSTOMS)).receiptId);
    expect(r.fee).to.equal(u(1_200)); // 10% of the 12,000 tranche instead of 60
    expect((await f.feeRouter.effectiveFee(h.CORRIDOR, FEE)).rateBps).to.equal(50n); // looks untouched
  });
});
