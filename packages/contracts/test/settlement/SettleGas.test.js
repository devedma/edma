// Gas of TradeSettlement.settle, the one transaction every milestone release pays for.
//
// Measured on a system that has already settled another order (treasury and burn-reserve balances,
// counters and attestor figures are non-zero), which is the steady state of a live network. The
// ceilings fail the build if a change makes a settlement noticeably more expensive.
const { expect } = require("chai");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const {
  id, ON_BOARD, CUSTOMS, ARRIVAL_QA,
  deployFixture, createAndFund, evidenceFor, settleWith, settleOk,
} = require("../helpers/fixture");

// Figures (hardhat, optimizer 200 runs, viaIR), first / later milestone of an order:
//                      before the gas work     after it             after the review fixes
//   1 attestation       899,292 / 865,092      587,193 / 570,129    582,654 / 565,578
//   2 attestations      978,292 / 948,298      659,803 / 644,039    658,670 / 642,918
// What is left is mostly new storage: 18 fresh slots with two attestations (the PoV record 7,
// its attestors 4, record-of-subject 1, the One-Claim key 1, the milestone's record, receipt and
// fee 3, the receipt pointer 2).
// The review fixes added no storage to a settlement: the fee terms fixed at funding live in the
// order's first slot (next to supplier, status and counters) and the per-tranche cap in the slot
// of the tranche amount, both of which `settle` reads anyway; the fee is computed by the fee
// router's pure `computeFee`, so the router's two configuration slots are no longer read.
// Ceilings are about 15% above the dearest case of each kind.
const CEILING_ONE_ATTESTATION = 670_000;
const CEILING_TWO_ATTESTATIONS = 757_000;

describe("TradeSettlement.settle gas", function () {
  async function warmFixture() {
    const f = await deployFixture();
    const warm = id("order.gas.warm-up");
    await createAndFund(f, warm);
    await settleOk(f, warm, ON_BOARD);
    await settleOk(f, warm, CUSTOMS);
    await settleOk(f, warm, ARRIVAL_QA);
    return f;
  }

  async function gasOfSettle(f, orderId, milestoneId) {
    const ev = await evidenceFor(f, orderId, milestoneId);
    const tx = await settleWith(f, orderId, milestoneId, ev);
    const receipt = await tx.wait();
    await expect(tx).to.emit(f.settlement, "MilestoneSettled");
    return receipt.gasUsed;
  }

  it("settle with one attestation stays under its ceiling", async function () {
    const f = await loadFixture(warmFixture);
    const order = id("order.gas.1");
    await createAndFund(f, order);
    const first = await gasOfSettle(f, order, ON_BOARD);
    const second = await gasOfSettle(f, order, CUSTOMS);
    console.log(`        settle, 1 attestation: first milestone of the order ${first} gas, second ${second} gas`);
    expect(first).to.be.lessThan(CEILING_ONE_ATTESTATION);
    expect(second).to.be.lessThan(CEILING_ONE_ATTESTATION);
  });

  it("settle with two attestations stays under its ceiling", async function () {
    const f = await loadFixture(warmFixture);
    const order = id("order.gas.2");
    await createAndFund(f, order);
    // As the first milestone settled on the order (the dearest position) …
    const asFirst = await gasOfSettle(f, order, ARRIVAL_QA);
    // … and as the last one, which also completes the order.
    const order2 = id("order.gas.3");
    await createAndFund(f, order2);
    await settleOk(f, order2, ON_BOARD);
    await settleOk(f, order2, CUSTOMS);
    const asLast = await gasOfSettle(f, order2, ARRIVAL_QA);
    console.log(`        settle, 2 attestations: first milestone of the order ${asFirst} gas, last ${asLast} gas`);
    expect(asFirst).to.be.lessThan(CEILING_TWO_ATTESTATIONS);
    expect(asLast).to.be.lessThan(CEILING_TWO_ATTESTATIONS);
  });
});
