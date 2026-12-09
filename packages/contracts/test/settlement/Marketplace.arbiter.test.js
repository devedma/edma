// Arbiter path of market orders (design 5.5, M-8): a FROZEN market milestone settles with exactly
// one attestation of the order's arbiter organisation under `arbitrationSchemaId`; otherwise it is
// rejected E_MILESTONE_FROZEN. The arbiter must be a separate organisation (not the client, not the
// supplier's organisation when known on-chain, not an independent party of a milestone); an order
// without an arbiter has no arbiter path.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const { anyValue: anyReason } = require("@nomicfoundation/hardhat-chai-matchers/withArgs");
const m = require("../helpers/market");

const {
  id, u, Outcome, OrderStatus, MilestoneStatus, TRADE_APP, MARKET_FACT, CORRIDOR,
  ROLE_CLIENT, ROLE_INDEPENDENT, ROLE_ARBITER, ORG_CLIENT, ORG_INSPECTOR, ORG_ARBITER,
  SCHEMA_MARKET, SCHEMA_DISPUTE, M1, M2, AllocationStatus: AS, RevokeReason: RR,
  marketFixture, createMarket, createAndFundMarket, marketEvidence, settleWith, settleResult, moneyState,
  allocate, subjectOf, key, centFee,
} = m;

const ORDER = id("MKT-ARB");
const ORDER_NO_ARB = id("MKT-ARB-none");
const ORG_ARBITER2 = id("org:arbiter-2");
const ORG_SUPPLIER = id("org:supplier");
const ref = (s) => id(`ref:${s}`);
const disputeFact = (s) => ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["string", "bytes32"], ["DISPUTE", id(s)]));

async function frozen() {
  const f = await marketFixture();
  const s = f.settlement;
  await s.connect(f.admin).setArbitrationSchema(SCHEMA_DISPUTE);
  // a second arbiter organisation (an arbiter of other orders) and a second key of ORG_ARBITER
  f.keys.arbiter2 = key("arbiter-other-org");
  f.keys.arbiterB = key("arbiter-second-key");
  for (const [k, org] of [[f.keys.arbiter2, ORG_ARBITER2], [f.keys.arbiterB, ORG_ARBITER]]) {
    await f.registry.connect(f.appOwner).admitAttestor(TRADE_APP, k.address, org, [ROLE_ARBITER]);
    await f.registry.connect(f.admin).setFactTypeAttestor(MARKET_FACT, k.address, true);
  }
  await createAndFundMarket(f, ORDER); // arbiter ORG_ARBITER; M1 (inspector-1), M2 (inspector-2), 500,000.00 each
  await createAndFundMarket(f, ORDER_NO_ARB, { arbiterOrg: ethers.ZeroHash });
  await allocate(f, ORDER, M1, f.subs[0], u(100_000), true);
  await allocate(f, ORDER, M1, f.subs[1], u(50_000), false);
  for (const o of [ORDER, ORDER_NO_ARB]) await s.connect(f.operator).setFrozen(o, M1, true, "dispute");
  return f;
}

/// Evidence for the arbiter path: claim under the arbitration schema, signed as ARBITER.
const arbiterEvidence = (f, orderId, milestoneId, opts = {}) =>
  marketEvidence(f, orderId, milestoneId, {
    schemaId: SCHEMA_DISPUTE,
    signers: [[f.keys.arbiter, ROLE_ARBITER]],
    factHash: disputeFact(`${orderId}:${milestoneId}`),
    ...opts,
  });

describe("Marketplace / arbiter path on frozen milestones (D-41)", function () {
  async function expectFrozen(f, orderId, milestoneId, ev) {
    const before = await moneyState(f, [orderId], f.subs.slice(0, 2));
    const r = await settleResult(f, orderId, milestoneId, ev);
    expect([r.settled, r.outcome]).to.deep.equal([false, BigInt(Outcome.FAIL_REVOKED)]);
    await expect(settleWith(f, orderId, milestoneId, ev))
      .to.emit(f.settlement, "SettlementRejected").withArgs(orderId, milestoneId, Outcome.FAIL_REVOKED, "E_MILESTONE_FROZEN");
    expect(await moneyState(f, [orderId], f.subs.slice(0, 2))).to.deep.equal(before);
  }

  it("one attestation of the order's arbiter organisation under the arbitration schema settles the frozen milestone; allocations paid as usual", async function () {
    const f = await loadFixture(frozen);
    const s = f.settlement;
    const ev = await arbiterEvidence(f, ORDER, M1);
    const tx = settleWith(f, ORDER, M1, ev);
    await expect(tx).to.emit(s, "AllocationPaid").withArgs(ORDER, M1, 0, f.subs[0], u(100_000), u(1_000), u(99_000));
    await expect(tx).to.emit(s, "AllocationLapsed").withArgs(ORDER, M1, 1, f.subs[1], u(50_000));
    await expect(tx).to.emit(s, "MilestoneSettled");
    const ms = await s.getMilestone(ORDER, M1);
    expect(ms.status).to.equal(MilestoneStatus.SETTLED);
    expect(ms.frozen).to.equal(true); // the flag stays as it was; the milestone is final
    // the PoV record is the arbiter's, under the arbitration schema; the milestone's own schema is unchanged
    const rec = await f.gate.getRecord(ms.recordId);
    expect([rec.subject, rec.schemaId]).to.deep.equal([subjectOf(ORDER, M1), SCHEMA_DISPUTE]);
    expect(ms.schemaId).to.equal(SCHEMA_MARKET);
    expect(await f.edsd.balanceOf(f.subs[0])).to.equal(u(99_000));
    expect(await f.edsd.balanceOf(f.supplier.address)).to.equal(u(2_000_000) - u(100_000)); // both orders, minus the paid allocation
    // a second key of the arbiter organisation works the same (binding by organisation)
    await s.connect(f.operator).setFrozen(ORDER, M2, true, "dispute 2");
    await expect(settleWith(f, ORDER, M2, await arbiterEvidence(f, ORDER, M2, { signers: [[f.keys.arbiterB, ROLE_ARBITER]] })))
      .to.emit(s, "MilestoneSettled");
    expect((await s.getOrder(ORDER)).status).to.equal(OrderStatus.COMPLETED);
  });

  it("wrong organisation or wrong set on a frozen milestone: E_MILESTONE_FROZEN, nothing spent", async function () {
    const f = await loadFixture(frozen);
    const { arbiter, arbiter2, arbiterB, client, inspector } = f.keys;
    // an arbiter of another organisation
    await expectFrozen(f, ORDER, M1, await arbiterEvidence(f, ORDER, M1, { signers: [[arbiter2, ROLE_ARBITER]] }));
    // the client, alone, under the arbitration schema
    await expectFrozen(f, ORDER, M1, await arbiterEvidence(f, ORDER, M1, { signers: [[client, ROLE_CLIENT]] }));
    // the ordinary approvers
    await expectFrozen(f, ORDER, M1, await marketEvidence(f, ORDER, M1));
    // the arbiter plus anyone (two attestations), and two keys of the arbiter organisation
    await expectFrozen(f, ORDER, M1, await arbiterEvidence(f, ORDER, M1, { signers: [[arbiter, ROLE_ARBITER], [inspector, ROLE_INDEPENDENT]] }));
    await expectFrozen(f, ORDER, M1, await arbiterEvidence(f, ORDER, M1, { signers: [[arbiter, ROLE_ARBITER], [arbiterB, ROLE_ARBITER]] }));
    // an unknown key
    await expectFrozen(f, ORDER, M1, await arbiterEvidence(f, ORDER, M1, { signers: [[key("nobody"), ROLE_ARBITER]] }));
  });

  it("no arbiter path when the order names no arbiter (arbiterOrg 0)", async function () {
    const f = await loadFixture(frozen);
    await expectFrozen(f, ORDER_NO_ARB, M1, await arbiterEvidence(f, ORDER_NO_ARB, M1));
    // unfrozen, the ordinary approvers settle it
    await f.settlement.connect(f.operator).setFrozen(ORDER_NO_ARB, M1, false, "resolved");
    await expect(settleWith(f, ORDER_NO_ARB, M1, await marketEvidence(f, ORDER_NO_ARB, M1))).to.emit(f.settlement, "MilestoneSettled");
  });

  it("no arbiter path while the arbitration schema is 0; it opens when the admin sets it", async function () {
    const f = await loadFixture(frozen);
    const s = f.settlement;
    await s.connect(f.admin).setArbitrationSchema(ethers.ZeroHash);
    const ev = await arbiterEvidence(f, ORDER, M1);
    await expectFrozen(f, ORDER, M1, ev);
    await s.connect(f.admin).setArbitrationSchema(SCHEMA_DISPUTE);
    await expect(settleWith(f, ORDER, M1, ev)).to.emit(s, "MilestoneSettled");
  });

  it("the arbiter on a milestone that is not frozen: E_APPROVER_MISMATCH, no fact spent", async function () {
    const f = await loadFixture(frozen);
    const s = f.settlement;
    for (const ev of [
      await arbiterEvidence(f, ORDER, M2), // claim under the arbitration schema
      await marketEvidence(f, ORDER, M2, { signers: [[f.keys.arbiter, ROLE_ARBITER]] }), // under the milestone's schema
    ]) {
      const before = await moneyState(f, [ORDER]);
      await expect(settleWith(f, ORDER, M2, ev))
        .to.emit(s, "SettlementRejected").withArgs(ORDER, M2, Outcome.FAIL_SIG, "E_APPROVER_MISMATCH");
      expect(await moneyState(f, [ORDER])).to.deep.equal(before);
    }
    // and after unfreezing M1, the arbiter no longer settles it
    await s.connect(f.operator).setFrozen(ORDER, M1, false, "resolved");
    await expect(settleWith(f, ORDER, M1, await arbiterEvidence(f, ORDER, M1)))
      .to.emit(s, "SettlementRejected").withArgs(ORDER, M1, Outcome.FAIL_SIG, "E_APPROVER_MISMATCH");
  });

  it("the claim is under the arbitration schema: an arbiter attestation signed for the milestone's schema fails at the gate", async function () {
    const f = await loadFixture(frozen);
    const s = f.settlement;
    // signed for SCHEMA_MARKET, submitted on the arbiter path (claim built with SCHEMA_DISPUTE)
    const ev = await marketEvidence(f, ORDER, M1, { signers: [[f.keys.arbiter, ROLE_ARBITER]], factHash: disputeFact("x") });
    const r = await settleResult(f, ORDER, M1, ev);
    expect(r.settled).to.equal(false);
    expect(r.outcome).to.not.equal(BigInt(Outcome.FAIL_REVOKED)); // past the frozen check: the gate's verdict
    await expect(settleWith(f, ORDER, M1, ev)).to.emit(s, "SettlementRejected");
    expect((await s.getMilestone(ORDER, M1)).status).to.equal(MilestoneStatus.PENDING);
  });

  it("the checks after the frozen one still apply on the arbiter path: removed sub-supplier, reclaimed lock, fact uniqueness", async function () {
    const f = await loadFixture(frozen);
    const s = f.settlement;
    await f.edsd.connect(f.admin).removeParticipant(f.subs[0]);
    const ev = await arbiterEvidence(f, ORDER, M1);
    await expect(settleWith(f, ORDER, M1, ev))
      .to.emit(s, "SettlementRejected").withArgs(ORDER, M1, Outcome.FAIL_PENDING_FUNDS, "E_SUBSUPPLIER_NOT_PARTICIPANT");
    await s.connect(f.operator).revokeAllocation(ORDER, M1, 0, RR.DISPUTE_DECISION, ref("decision"));
    await expect(settleWith(f, ORDER, M1, ev)).to.emit(s, "MilestoneSettled");
    // the same decision document cannot release a second milestone
    await s.connect(f.operator).setFrozen(ORDER, M2, true, "dispute 2");
    const again = await arbiterEvidence(f, ORDER, M2, { factHash: ev.factHash });
    await expect(settleWith(f, ORDER, M2, again)).to.emit(s, "SettlementRejected").withArgs(ORDER, M2, Outcome.FAIL_DUPLICATE, anyReason);
    // reclaimFor: reported before the gate
    const sAddr = await s.getAddress();
    await f.edsd.connect(f.admin).revokeRole(await f.edsd.CONTROLLER_ROLE(), sAddr);
    await f.edsd.connect(f.admin).reclaimFor(sAddr, subjectOf(ORDER, M2), ref("admin-refund"));
    await expect(settleWith(f, ORDER, M2, await arbiterEvidence(f, ORDER, M2)))
      .to.emit(s, "SettlementRejected").withArgs(ORDER, M2, Outcome.FAIL_PENDING_FUNDS, "E_LOCK_RECLAIMED");
  });

  it("an ordinary (non-market) frozen milestone has no arbiter path", async function () {
    const f = await loadFixture(frozen);
    const s = f.settlement;
    await m.createAndFund(f, id("PO-ARB"));
    const mid = (await s.getMilestoneIds(id("PO-ARB")))[0];
    await s.connect(f.operator).setFrozen(id("PO-ARB"), mid, true, "x");
    const ev = await m.evidenceFor(f, id("PO-ARB"), mid, { schemaId: SCHEMA_DISPUTE, signers: [[f.keys.arbiter, ROLE_ARBITER]] });
    await expect(settleWith(f, id("PO-ARB"), mid, ev))
      .to.emit(s, "SettlementRejected").withArgs(id("PO-ARB"), mid, Outcome.FAIL_REVOKED, "E_MILESTONE_FROZEN");
  });

  describe("createMarketOrder: the arbiter is a separate organisation", function () {
    it("refuses arbiterOrg = clientOrg, = the supplier's organisation (supplier admitted as attestor), = an independent organisation", async function () {
      const f = await loadFixture(marketFixture);
      const s = f.settlement;
      const o = id("MKT-ARB-new");
      await expect(createMarket(f, o, { arbiterOrg: ORG_CLIENT })).to.be.revertedWithCustomError(s, "ArbiterOrgNotDistinct").withArgs(ORG_CLIENT);
      await expect(createMarket(f, o, { arbiterOrg: ORG_INSPECTOR })).to.be.revertedWithCustomError(s, "ApproverOrgsNotDistinct").withArgs(M1);
      // the supplier's organisation is known on-chain only when its address is an attestor here
      await expect(createMarket(f, o, { arbiterOrg: ORG_SUPPLIER })).to.emit(s, "MarketOrderCreated");
      await f.registry.connect(f.appOwner).admitAttestor(TRADE_APP, f.supplier.address, ORG_SUPPLIER, [ROLE_CLIENT]);
      await expect(createMarket(f, id("MKT-ARB-new2"), { arbiterOrg: ORG_SUPPLIER })).to.be.revertedWithCustomError(s, "ArbiterOrgNotDistinct").withArgs(ORG_SUPPLIER);
      // another supplier is unaffected
      await expect(createMarket(f, id("MKT-ARB-new3"), { arbiterOrg: ORG_SUPPLIER, supplier: f.supplier2.address })).to.emit(s, "MarketOrderCreated");
      // no arbiter: allowed whatever the other organisations are
      await expect(createMarket(f, id("MKT-ARB-new4"), { arbiterOrg: ethers.ZeroHash })).to.emit(s, "MarketOrderCreated");
    });

    it("setArbitrationSchema also requires exactly one attestation", async function () {
      const f = await loadFixture(marketFixture);
      const s = f.settlement;
      const two = id("schema.dispute.two");
      await f.registry.connect(f.appOwner).setSchema(TRADE_APP, two, {
        requiredRoles: [ROLE_ARBITER], minAttestations: 2, maxAgeSeconds: 3600, factType: MARKET_FACT, purpose: m.P_DISPUTE, globalFact: true, active: true,
      });
      await expect(s.connect(f.admin).setArbitrationSchema(two)).to.be.revertedWithCustomError(s, "InvalidArbitrationSchema").withArgs(two);
    });
  });

  describe("gas", function () {
    for (const count of [0, 3]) {
      it(`arbiter settle of a frozen milestone with ${count} accepted allocations`, async function () {
        const f = await loadFixture(frozen);
        const s = f.settlement;
        // warm the fee recipients and the arbiter's counters with one arbiter settlement first
        await settleWith(f, ORDER, M1, await arbiterEvidence(f, ORDER, M1));
        const o = id(`MKT-ARB-gas-${count}`);
        await createAndFundMarket(f, o);
        for (let i = 0; i < count; i++) await allocate(f, o, M1, f.subs[4 + i], u(1_000), true);
        await s.connect(f.operator).setFrozen(o, M1, true, "dispute");
        const gas = (await (await settleWith(f, o, M1, await arbiterEvidence(f, o, M1))).wait()).gasUsed;
        console.log(`        arbiter settle, 1 attestation, ${count} allocations: ${gas} gas`);
        expect(gas).to.be.lessThan(count === 0 ? 700_000n : 900_000n);
      });
    }
  });
});
