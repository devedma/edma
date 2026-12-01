// DRILL — ops/runbooks/emergency-attestor-compromise.md, performed step by step on the system as
// the deploy script builds it (test/ops/_drill.js). Each `it` is cited by name in the runbook.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time, takeSnapshot } = require("@nomicfoundation/hardhat-network-helpers");
const {
  describeDrill, id, Outcome, RecordStatus, AttestorStatus, MilestoneStatus,
  deployProduction, createAndFund, tradeEvidence, settle, settleOk, relayAll,
} = require("./_drill");

/// Before the incident: order A has two settled milestones, one of them attested by the customs
/// key that will be compromised, and that record is on the L1 mirror. Order B waits for customs.
async function beforeIncident() {
  const f = await deployProduction();
  f.orderA = id("ops.attestor.A");
  f.orderB = id("ops.attestor.B");
  await createAndFund(f, f.orderA);
  await createAndFund(f, f.orderB);
  await settleOk(f, f.orderA, f.purposes.ON_BOARD);
  f.badRecord = await settleOk(f, f.orderA, f.purposes.CUSTOMS);
  await f.exporter.connect(f.stranger).exportRecord(f.badRecord, await f.exporter.MIN_RECORD_GAS_LIMIT());
  await relayAll(f);
  f.customsOrg = f.deployment.trade.attestors.find((a) => a.role === "CUSTOMS").orgId;
  return f;
}

describeDrill("DRILL emergency-attestor-compromise", function () {
  this.timeout(600000);

  it("attestor compromise: suspend network-wide, revoke in the application, withdraw the approval, revoke its records, carry the revocations to L1, admit a new key — the old key ends powerless, settled money stays where it is", async function () {
    const f = await loadFixture(beforeIncident);
    const { registry, gate, exporter, mirror, settlement, edsd, ledger, safe, customs, newKey, stranger } = f;
    const supplierBalance = await edsd.balanceOf(f.supplier.address);
    expect(await mirror.isValid(f.badRecord)).to.equal(true);

    // Step 1 — network admin (Safe): network-wide suspension. Effective in the next block, everywhere.
    await expect(registry.connect(safe).setNetworkSuspended(customs.address, true, "INC-001 suspected key compromise"))
      .to.emit(registry, "AttestorNetworkSuspended").withArgs(customs.address, true, "INC-001 suspected key compromise");
    const evB = await tradeEvidence(f, f.orderB, f.purposes.CUSTOMS);
    const r = await settlement.connect(stranger).settle.staticCall(f.orderB, f.purposes.CUSTOMS, evB.claim.povHash, evB.claim.factHash, evB.attestations);
    expect(r.settled).to.equal(false);
    expect(r.outcome).to.equal(Outcome.FAIL_REVOKED);

    // Step 2 — application owner (Safe): REVOKED in the application. Final.
    await registry.connect(safe).setAttestorStatus(f.TRADE_APP, customs.address, AttestorStatus.REVOKED, "INC-001");
    // Step 3 — network admin (Safe): withdraw the approval for the shared fact type.
    await registry.connect(safe).setFactTypeAttestor(f.BOL, customs.address, false);
    expect((await registry.getAttestor(f.TRADE_APP, customs.address)).status).to.equal(AttestorStatus.REVOKED);
    expect(await registry.isFactTypeAttestor(f.BOL, customs.address)).to.equal(false);
    await expect(registry.connect(safe).setAttestorStatus(f.TRADE_APP, customs.address, AttestorStatus.ACTIVE, "undo"))
      .to.be.revertedWithCustomError(registry, "AttestorIsRevoked");

    // Step 4 — find every record the key signed (ClaimPassed of the application, then its attestors).
    const passed = await gate.queryFilter(gate.filters.ClaimPassed(f.TRADE_APP));
    const signedByKey = [];
    for (const ev of passed) {
      const [attestors] = await gate.getRecordAttestors(ev.args.recordId);
      if (attestors.map((a) => a.toLowerCase()).includes(customs.address.toLowerCase())) signedByKey.push(ev.args.recordId);
    }
    expect(signedByKey).to.deep.equal([f.badRecord]);

    // Step 5 — application owner (Safe): revoke each record judged bad.
    const recordBefore = await gate.getRecord(f.badRecord);
    await expect(gate.connect(safe).revoke(f.badRecord, "INC-001 signed by a compromised key"))
      .to.emit(gate, "RecordRevoked");
    expect(await gate.isValid(f.badRecord)).to.equal(false);
    // What revocation does NOT do: the milestone stays settled, the supplier keeps the EDSD, the fact stays spent.
    expect((await settlement.getMilestone(f.orderA, f.purposes.CUSTOMS)).status).to.equal(MilestoneStatus.SETTLED);
    expect(await edsd.balanceOf(f.supplier.address)).to.equal(supplierBalance);
    expect(await ledger.isClaimed(recordBefore.uniquenessKey)).to.equal(true);

    // Step 6 — anyone (the keeper): send the status to L1. Until it is delivered L1 still says VALID.
    expect(await exporter.isStatusStale(f.badRecord)).to.equal(true);
    await exporter.connect(stranger).exportStatus(f.badRecord, await exporter.MIN_STATUS_GAS_LIMIT());
    expect(await exporter.isStatusStale(f.badRecord)).to.equal(false);
    expect(await mirror.isValid(f.badRecord)).to.equal(true); // the revocation lag
    expect(await mirror.storedStatusOf(f.badRecord)).to.equal(RecordStatus.VALID);
    await relayAll(f);
    expect(await mirror.storedStatusOf(f.badRecord)).to.equal(RecordStatus.REVOKED);
    expect(await mirror.isValid(f.badRecord)).to.equal(false);

    // Step 7 — the organisation returns with a NEW key: admitted by the application, approved by the network.
    await registry.connect(safe).admitAttestor(f.TRADE_APP, newKey.address, f.customsOrg, [f.roles.CUSTOMS]);
    await registry.connect(safe).setFactTypeAttestor(f.BOL, newKey.address, true);
    const evNew = await tradeEvidence(f, f.orderB, f.purposes.CUSTOMS, { signers: [[newKey, f.roles.CUSTOMS]] });
    await settle(f, f.orderB, f.purposes.CUSTOMS, evNew);
    expect((await settlement.getMilestone(f.orderB, f.purposes.CUSTOMS)).status).to.equal(MilestoneStatus.SETTLED);

    // Step 8 — verification: the old key is powerless, also with a post-dated signature, also later.
    const order = id("ops.attestor.C");
    await createAndFund(f, order);
    const now = await time.latest();
    const evOld = await tradeEvidence(f, order, f.purposes.CUSTOMS, { issuedAt: now + 7200, expiresAt: now + 10800 });
    await time.increaseTo(now + 7300);
    const r2 = await settlement.connect(stranger).settle.staticCall(order, f.purposes.CUSTOMS, evOld.claim.povHash, evOld.claim.factHash, evOld.attestations);
    expect(r2.settled).to.equal(false);
    expect(await registry.isAttestorActive(f.TRADE_APP, customs.address)).to.equal(false);
  });

  it("attestor compromise, what NOT to do: lifting the network suspension of a key that is still ACTIVE in its application honours a signature it made while suspended and post-dated", async function () {
    const f = await loadFixture(beforeIncident);
    const { registry, settlement, safe, customs, stranger } = f;
    const snap = await takeSnapshot();
    await registry.connect(safe).setNetworkSuspended(customs.address, true, "INC-002 precaution");
    const order = id("ops.attestor.D");
    await createAndFund(f, order);
    const now = await time.latest();
    // Signed DURING the suspension, dated after the lift that the attacker expects.
    const ev = await tradeEvidence(f, order, f.purposes.CUSTOMS, { issuedAt: now + 3600, expiresAt: now + 7200 });
    await time.increaseTo(now + 1800);
    await registry.connect(safe).setNetworkSuspended(customs.address, false, "lifted");   // ← the mistake
    await time.increaseTo(now + 3700);
    const r = await settlement.connect(stranger).settle.staticCall(order, f.purposes.CUSTOMS, ev.claim.povHash, ev.claim.factHash, ev.attestations);
    expect(r.settled).to.equal(true); // honoured: this is why the runbook says "never lift; revoke and replace"
    await snap.restore();
  });

  it("attestor compromise, application-level suspension is one-way: a SUSPENDED key cannot be made ACTIVE again (ReinstatementNotAllowed)", async function () {
    const f = await loadFixture(beforeIncident);
    const { registry, safe, customs } = f;
    await registry.connect(safe).setAttestorStatus(f.TRADE_APP, customs.address, AttestorStatus.SUSPENDED, "INC-003");
    await expect(registry.connect(safe).setAttestorStatus(f.TRADE_APP, customs.address, AttestorStatus.ACTIVE, "back"))
      .to.be.revertedWithCustomError(registry, "ReinstatementNotAllowed");
    // The only next step is REVOKED.
    await registry.connect(safe).setAttestorStatus(f.TRADE_APP, customs.address, AttestorStatus.REVOKED, "INC-003");
    expect((await registry.getAttestor(f.TRADE_APP, customs.address)).status).to.equal(AttestorStatus.REVOKED);
  });

  it("attestor compromise: a revoked record's fact can never be verified again — a genuine re-attestation of the same milestone fact gets FAIL_DUPLICATE", async function () {
    const f = await loadFixture(beforeIncident);
    const { registry, gate, safe, customs, newKey } = f;
    await gate.connect(safe).revoke(f.badRecord, "INC-004");
    await registry.connect(safe).admitAttestor(f.TRADE_APP, newKey.address, f.customsOrg, [f.roles.CUSTOMS]);
    await registry.connect(safe).setFactTypeAttestor(f.BOL, newKey.address, true);
    // Same bill of lading, same purpose, in another order: the shared key is spent for good.
    const order = id("ops.attestor.E");
    await createAndFund(f, order);
    const ev = await tradeEvidence(f, order, f.purposes.CUSTOMS, { factHash: id(`bol:${f.orderA}`), signers: [[newKey, f.roles.CUSTOMS]] });
    const r = await f.settlement.connect(f.stranger).settle.staticCall(order, f.purposes.CUSTOMS, ev.claim.povHash, ev.claim.factHash, ev.attestations);
    expect(r.settled).to.equal(false);
    expect(r.outcome).to.equal(Outcome.FAIL_DUPLICATE);
    expect(customs.address).to.not.equal(newKey.address);
  });
});
