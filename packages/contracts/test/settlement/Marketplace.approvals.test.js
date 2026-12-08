// Approvals of market milestones bound to organisations (design task L1.4): the client of the
// order and the independent party named for the milestone, checked by TradeSettlement before the
// gate is asked, so that a mismatch spends no fact and moves no attestor counter; the advance
// milestone approved by the client alone; staleness and uniqueness through the gate as usual.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const m = require("../helpers/market");

const {
  id, u, Outcome, MilestoneStatus, TRADE_APP, SEVEN_DAYS,
  ROLE_CLIENT, ROLE_INDEPENDENT, ORG_CLIENT, ORG_INSPECTOR, MARKET_FACT, SCHEMA_MARKET,
  M1, M2, ADV, marketFixture, withAdvance, createAndFundMarket, marketEvidence, marketFact,
  settleWith, settleResult, moneyState, allocate, subjectOf, signAttestation, claimFor,
} = m;

const ORDER = id("MKT-AP");
const ORDER2 = id("MKT-AP-2");

async function funded() {
  const f = await marketFixture();
  await createAndFundMarket(f, ORDER, { milestones: withAdvance() }); // ADV 300k, M1 350k (inspector-1), M2 350k (inspector-2)
  return f;
}

async function counters(f, keys) {
  const out = [];
  for (const k of keys) {
    const a = await f.registry.getAttestor(TRADE_APP, k.address);
    out.push([a.passCount, a.failCount]);
  }
  return out;
}

describe("Marketplace / approvals bound to organisations (L1.4)", function () {
  async function expectMismatch(f, orderId, milestoneId, signers) {
    const ev = await marketEvidence(f, orderId, milestoneId, { signers });
    const keys = [f.keys.client, f.keys.client2, f.keys.clientB, f.keys.inspector, f.keys.inspector2];
    const before = await moneyState(f, [orderId]);
    const c = await counters(f, keys);
    const r = await settleResult(f, orderId, milestoneId, ev);
    expect([r.settled, r.outcome]).to.deep.equal([false, BigInt(Outcome.FAIL_SIG)]);
    await expect(settleWith(f, orderId, milestoneId, ev))
      .to.emit(f.settlement, "SettlementRejected").withArgs(orderId, milestoneId, Outcome.FAIL_SIG, "E_APPROVER_MISMATCH");
    // no record, no claimed fact, no counter moved, nothing settled
    expect(await moneyState(f, [orderId])).to.deep.equal(before);
    expect(await counters(f, keys)).to.deep.equal(c);
    expect(await f.ledger.isClaimed(await uniquenessKey(f, ev))).to.equal(false);
    return ev;
  }

  const uniquenessKey = (f, ev) => f.gate.uniquenessKeyFor(TRADE_APP, ev.claim.schemaId, ev.factHash);

  it("client + the milestone's independent party → PASS, in either order of attestations", async function () {
    const f = await loadFixture(funded);
    const { client, inspector, inspector2 } = f.keys;
    await expect(settleWith(f, ORDER, M1, await marketEvidence(f, ORDER, M1, { signers: [[inspector, ROLE_INDEPENDENT], [client, ROLE_CLIENT]] })))
      .to.emit(f.settlement, "MilestoneSettled");
    await expect(settleWith(f, ORDER, M2, await marketEvidence(f, ORDER, M2, { signers: [[client, ROLE_CLIENT], [inspector2, ROLE_INDEPENDENT]] })))
      .to.emit(f.settlement, "MilestoneSettled");
  });

  it("client only, or independent only → E_APPROVER_MISMATCH (FAIL_SIG), before the gate: nothing spent", async function () {
    const f = await loadFixture(funded);
    await expectMismatch(f, ORDER, M1, [[f.keys.client, ROLE_CLIENT]]);
    await expectMismatch(f, ORDER, M1, [[f.keys.inspector, ROLE_INDEPENDENT]]);
    await expectMismatch(f, ORDER, M1, []);
  });

  it("the independent party of another milestone, the client of another order, an unknown key → mismatch", async function () {
    const f = await loadFixture(funded);
    const { client, client2, inspector, inspector2 } = f.keys;
    await expectMismatch(f, ORDER, M1, [[client, ROLE_CLIENT], [inspector2, ROLE_INDEPENDENT]]);
    await expectMismatch(f, ORDER, M1, [[client2, ROLE_CLIENT], [inspector, ROLE_INDEPENDENT]]);
    const unknown = m.key("not-admitted");
    await expectMismatch(f, ORDER, M1, [[client, ROLE_CLIENT], [unknown, ROLE_INDEPENDENT]]);
  });

  it("three attestations → mismatch; two keys of the client's organisation → mismatch (and the gate's E_SAME_ORG_DUPLICATE if submitted directly)", async function () {
    const f = await loadFixture(funded);
    const { client, clientB, inspector, inspector2 } = f.keys;
    await expectMismatch(f, ORDER, M1, [[client, ROLE_CLIENT], [inspector, ROLE_INDEPENDENT], [inspector2, ROLE_INDEPENDENT]]);
    await expectMismatch(f, ORDER, M1, [[client, ROLE_CLIENT], [clientB, ROLE_INDEPENDENT]]);
    // Submitted to the gate directly by another consumer of the application, the gate itself
    // refuses two attestations of one organisation.
    await f.registry.connect(f.appOwner).setConsumer(TRADE_APP, f.stranger.address, true);
    const claim = await claimFor(f, ORDER, M1, { factHash: marketFact(ORDER, M1) });
    const now = await time.latest();
    const atts = [
      await signAttestation(client, f.gate, claim, ROLE_CLIENT, now, now + 3600, f.stranger.address),
      await signAttestation(clientB, f.gate, claim, ROLE_INDEPENDENT, now, now + 3600, f.stranger.address),
    ];
    const r = await f.gate.connect(f.stranger).verify.staticCall(claim, atts);
    expect([r.outcome, r.reason]).to.deep.equal([BigInt(Outcome.FAIL_CONFLICT), "E_SAME_ORG_DUPLICATE"]);
  });

  it("key rotation: a new key of the same organisation approves an open order", async function () {
    const f = await loadFixture(funded);
    const fresh = m.key("client-rotated");
    await f.registry.connect(f.appOwner).admitAttestor(TRADE_APP, fresh.address, ORG_CLIENT, [ROLE_CLIENT]);
    await f.registry.connect(f.admin).setFactTypeAttestor(MARKET_FACT, fresh.address, true);
    const ev = await marketEvidence(f, ORDER, M1, { signers: [[fresh, ROLE_CLIENT], [f.keys.inspector, ROLE_INDEPENDENT]] });
    await expect(settleWith(f, ORDER, M1, ev)).to.emit(f.settlement, "MilestoneSettled");
  });

  it("advance: the client alone → PASS; client + independent, or anyone else alone → mismatch", async function () {
    const f = await loadFixture(funded);
    const { client, client2, inspector } = f.keys;
    await expectMismatch(f, ORDER, ADV, [[client, ROLE_CLIENT], [inspector, ROLE_INDEPENDENT]]);
    await expectMismatch(f, ORDER, ADV, [[client2, ROLE_CLIENT]]);
    await expectMismatch(f, ORDER, ADV, [[inspector, ROLE_INDEPENDENT]]);
    await allocate(f, ORDER, ADV, f.subs[0], u(100_000), true);
    await expect(settleWith(f, ORDER, ADV, await marketEvidence(f, ORDER, ADV, { signers: [[client, ROLE_CLIENT]] })))
      .to.emit(f.settlement, "AllocationPaid").withArgs(ORDER, ADV, 0, f.subs[0], u(100_000), u(1_000), u(99_000));
    expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(u(200_000));
  });

  it("stale: the second approval more than 7 days after the first → FAIL_STALE from the gate; re-signed → PASS", async function () {
    const f = await loadFixture(funded);
    const claim = await claimFor(f, ORDER, M1, { factHash: marketFact(ORDER, M1) });
    const t0 = await time.latest();
    const clientAtt = await signAttestation(f.keys.client, f.gate, claim, ROLE_CLIENT, t0, t0 + 30 * 86400);
    await time.increase(SEVEN_DAYS + 3600);
    const t1 = await time.latest();
    const inspAtt = await signAttestation(f.keys.inspector, f.gate, claim, ROLE_INDEPENDENT, t1, t1 + 86400);
    const stale = { povHash: claim.povHash, factHash: claim.factHash, attestations: [clientAtt, inspAtt] };
    await expect(settleWith(f, ORDER, M1, stale))
      .to.emit(f.settlement, "SettlementRejected").withArgs(ORDER, M1, Outcome.FAIL_STALE, "E_STALE_ATTESTATION");
    const again = await signAttestation(f.keys.client, f.gate, claim, ROLE_CLIENT, t1, t1 + 86400);
    await expect(settleWith(f, ORDER, M1, { ...stale, attestations: [again, inspAtt] })).to.emit(f.settlement, "MilestoneSettled");
  });

  it("uniqueness: the same evidence fact on another milestone (same order or another) → FAIL_DUPLICATE", async function () {
    const f = await loadFixture(funded);
    await createAndFundMarket(f, ORDER2);
    const fact = id("EVIDENCE:one-report");
    await expect(settleWith(f, ORDER, M1, await marketEvidence(f, ORDER, M1, { factHash: fact }))).to.emit(f.settlement, "MilestoneSettled");
    await expect(settleWith(f, ORDER, M2, await marketEvidence(f, ORDER, M2, { factHash: fact })))
      .to.emit(f.settlement, "SettlementRejected").withArgs(ORDER, M2, Outcome.FAIL_DUPLICATE, "E_FACT_ALREADY_CLAIMED");
    await expect(settleWith(f, ORDER2, M1, await marketEvidence(f, ORDER2, M1, { factHash: fact })))
      .to.emit(f.settlement, "SettlementRejected").withArgs(ORDER2, M1, Outcome.FAIL_DUPLICATE, "E_FACT_ALREADY_CLAIMED");
  });

  it("the right organisations but a role missing on the schema: the gate's own outcome (E_QUORUM_MISSING) is returned", async function () {
    const f = await loadFixture(funded);
    // A key of the inspector's organisation that also holds CLIENT signs as CLIENT: the
    // organisations match, the schema's INDEPENDENT role is not covered.
    const dual = m.key("inspector-dual");
    await f.registry.connect(f.appOwner).admitAttestor(TRADE_APP, dual.address, ORG_INSPECTOR, [ROLE_CLIENT, ROLE_INDEPENDENT]);
    await f.registry.connect(f.admin).setFactTypeAttestor(MARKET_FACT, dual.address, true);
    const ev = await marketEvidence(f, ORDER, M1, { signers: [[f.keys.client, ROLE_CLIENT], [dual, ROLE_CLIENT]] });
    await expect(settleWith(f, ORDER, M1, ev))
      .to.emit(f.settlement, "SettlementRejected").withArgs(ORDER, M1, Outcome.FAIL_INCOMPLETE, "E_QUORUM_MISSING");
  });

  it("an attestor of the right organisation that the application suspended: the gate decides (FAIL_REVOKED)", async function () {
    const f = await loadFixture(funded);
    await f.registry.connect(f.appOwner).setAttestorStatus(TRADE_APP, f.keys.inspector.address, m.AttestorStatus.SUSPENDED, "review");
    const ev = await marketEvidence(f, ORDER, M1);
    const r = await settleResult(f, ORDER, M1, ev);
    expect(r.outcome).to.equal(BigInt(Outcome.FAIL_REVOKED));
  });

  it("order of the checks: approver mismatch before the sub-supplier check; both after E_MILESTONE_FROZEN", async function () {
    const f = await loadFixture(funded);
    await allocate(f, ORDER, M1, f.subs[0], u(1_000), true);
    await f.edsd.connect(f.admin).removeParticipant(f.subs[0]);
    const wrong = await marketEvidence(f, ORDER, M1, { signers: [[f.keys.client, ROLE_CLIENT]] });
    await expect(settleWith(f, ORDER, M1, wrong)).to.emit(f.settlement, "SettlementRejected").withArgs(ORDER, M1, Outcome.FAIL_SIG, "E_APPROVER_MISMATCH");
    await f.settlement.connect(f.operator).setFrozen(ORDER, M1, true, "x");
    await expect(settleWith(f, ORDER, M1, wrong)).to.emit(f.settlement, "SettlementRejected").withArgs(ORDER, M1, Outcome.FAIL_REVOKED, "E_MILESTONE_FROZEN");
    expect((await f.settlement.getMilestone(ORDER, M1)).status).to.equal(MilestoneStatus.PENDING);
    expect(await f.gate.recordOf(TRADE_APP, subjectOf(ORDER, M1))).to.equal(ethers.ZeroHash);
  });

  it("ordinary orders are not bound: any admitted keys holding the roles settle them, as before", async function () {
    const f = await loadFixture(funded);
    await m.createAndFund(f, id("PO-1"));
    const { tx } = await m.settleOk(f, id("PO-1"), m.ARRIVAL_QA);
    await expect(tx).to.emit(f.settlement, "MilestoneSettled");
  });

  it("the attestations sign this order's schema: one signed for an advance schema cannot settle an inspected lot", async function () {
    const f = await loadFixture(funded);
    // Signed over the advance schema id: the claim TradeSettlement builds uses M1's schema, so the
    // signatures do not verify (the gate's FAIL_SIG), although the organisations match.
    const ev = await marketEvidence(f, ORDER, M1, { schemaId: m.SCHEMA_ADVANCE });
    const r = await settleResult(f, ORDER, M1, ev);
    expect(r.outcome).to.equal(BigInt(Outcome.FAIL_SIG));
    expect((await f.settlement.getMilestone(ORDER, M1)).schemaId).to.equal(SCHEMA_MARKET);
  });
});
