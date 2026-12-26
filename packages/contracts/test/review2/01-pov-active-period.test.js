// Round 2 of the internal adversarial review — PoV core, findings L-1 and L-2, as regression tests.
// Each test replays the review's proof of concept (review-poc/round2/01) and asserts that the
// attack now FAILS; the one residual that was accepted is asserted as such, with its remedy.
const { expect } = require("chai");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const {
  id, Outcome, AttestorStatus,
  APP_A, APP_B, ROLE_INSPECTOR, ROLE_CARRIER, ORG_2, FACT_BOL, SCHEMA_ON_BOARD, SCHEMA_GLOBAL,
  makeClaim, attest, deployWithApps,
} = require("../pov/_fixture");

/// verify as `consumer`: returns the static result, then sends the transaction.
async function verify(f, consumer, claim, atts) {
  const res = await f.gate.connect(consumer).verify.staticCall(claim, atts);
  await f.gate.connect(consumer).verify(claim, atts);
  return res;
}

describe("ROUND 2 regression — PoV core: what a key signs while it must not count", function () {
  it("L-1: a key that signs WHILE SUSPENDED by the application with a post-dated issuedAt is never honoured — the key cannot be reinstated (ReinstatementNotAllowed); the organisation returns with a new key", async function () {
    const f = await loadFixture(deployWithApps);
    const { registry, gate, ownerA, consumer, inspector, carrier, outsider } = f;

    await registry.connect(ownerA).setAttestorStatus(APP_A, carrier.address, AttestorStatus.SUSPENDED, "under investigation");
    const suspendedAt = await time.latest();

    // While suspended the key signs an honestly dated statement and a post-dated one.
    const honest = makeClaim({ subject: id("r2.honest"), factHash: id("r2.fact.honest") });
    const postDated = makeClaim({ subject: id("r2.postdated"), factHash: id("r2.fact.postdated") });
    const honestAtt = await attest(gate, carrier, honest, ROLE_CARRIER, { issuedAt: suspendedAt, expiresAt: suspendedAt + 7200 });
    const postDatedAtt = await attest(gate, carrier, postDated, ROLE_CARRIER, {
      issuedAt: suspendedAt + 3600, expiresAt: suspendedAt + 7200,
    });

    // Half an hour later the application wants the key back: refused, by anyone, for good.
    await time.increase(1800);
    await expect(registry.connect(ownerA).setAttestorStatus(APP_A, carrier.address, AttestorStatus.ACTIVE, "cleared"))
      .to.be.revertedWithCustomError(registry, "ReinstatementNotAllowed");
    await expect(registry.connect(f.admin).setAttestorStatus(APP_A, carrier.address, AttestorStatus.ACTIVE, "cleared"))
      .to.be.revertedWithCustomError(registry, "NotApplicationOwner");
    await expect(registry.connect(ownerA).admitAttestor(APP_A, carrier.address, ORG_2, [ROLE_CARRIER]))
      .to.be.revertedWithCustomError(registry, "AttestorAlreadyAdmitted");
    expect((await registry.getAttestor(APP_A, carrier.address)).status).to.equal(AttestorStatus.SUSPENDED);
    // The active period did not move: it starts at admission and never restarts.
    expect(await registry.activeSince(APP_A, carrier.address))
      .to.equal((await registry.getAttestor(APP_A, carrier.address)).admittedAt);

    // Neither statement counts, before or after the clock reaches the post-dated issuedAt.
    const r1 = await verify(f, consumer, honest, [await attest(gate, inspector, honest, ROLE_INSPECTOR), honestAtt]);
    expect(r1.outcome).to.equal(Outcome.FAIL_REVOKED);
    expect(r1.reason).to.equal("E_ATTESTOR_NOT_ACTIVE");
    await time.increaseTo(suspendedAt + 3600);
    const r2 = await verify(f, consumer, postDated, [await attest(gate, inspector, postDated, ROLE_INSPECTOR), postDatedAtt]);
    expect(r2.outcome).to.equal(Outcome.FAIL_REVOKED);
    expect(r2.reason).to.equal("E_ATTESTOR_NOT_ACTIVE");
    expect(await gate.recordOf(APP_A, postDated.subject)).to.equal("0x" + "0".repeat(64));
    expect(await f.ledger.claimCount()).to.equal(0n);

    // The way back: the old key is revoked, the organisation is admitted with a NEW key. What the
    // old key signed is no use to the new one; what the new key signs from now on passes.
    await registry.connect(ownerA).setAttestorStatus(APP_A, carrier.address, AttestorStatus.REVOKED, "replaced");
    await registry.connect(ownerA).admitAttestor(APP_A, outsider.address, ORG_2, [ROLE_CARRIER]);
    const r3 = await verify(f, consumer, postDated, [await attest(gate, inspector, postDated, ROLE_INSPECTOR), postDatedAtt]);
    expect(r3.outcome).to.equal(Outcome.FAIL_REVOKED);
    const r4 = await verify(f, consumer, postDated, [
      await attest(gate, inspector, postDated, ROLE_INSPECTOR),
      await attest(gate, outsider, postDated, ROLE_CARRIER),
    ]);
    expect(r4.outcome).to.equal(Outcome.PASS);
  });

  it("L-1, network level (accepted and documented residual): lifting a NETWORK-wide suspension refuses everything dated before the lift, honours a signature post-dated beyond it — and the documented remedy (revoke instead of lifting) closes that too", async function () {
    const f = await loadFixture(deployWithApps);
    const { registry, gate, admin, ownerA, consumer, inspector, carrier } = f;

    await registry.connect(admin).setNetworkSuspended(carrier.address, true, "key reported stolen");
    const suspendedAt = await time.latest();
    expect(await registry.networkSuspensionLiftedAt(carrier.address)).to.equal(0n);
    const dated = makeClaim({ subject: id("r2.net.dated"), factHash: id("r2.fact.net.dated") });
    const claim = makeClaim({ subject: id("r2.net"), factHash: id("r2.fact.net") });
    const second = makeClaim({ subject: id("r2.net.2"), factHash: id("r2.fact.net.2") });
    const honestlyDated = await attest(gate, carrier, dated, ROLE_CARRIER, { issuedAt: suspendedAt, expiresAt: suspendedAt + 7200 });
    const window = { issuedAt: suspendedAt + 3600, expiresAt: suspendedAt + 7200 };
    const signedWhileSuspended = await attest(gate, carrier, claim, ROLE_CARRIER, window);
    const signedWhileSuspended2 = await attest(gate, carrier, second, ROLE_CARRIER, window);

    await time.increase(600);
    await registry.connect(admin).setNetworkSuspended(carrier.address, false, "false alarm");
    const liftedAt = BigInt(await time.latest());
    expect(await registry.networkSuspensionLiftedAt(carrier.address)).to.equal(liftedAt);
    expect(await registry.activeSince(APP_A, carrier.address)).to.equal(liftedAt);

    // Dated before the lift: refused.
    const r0 = await verify(f, consumer, dated, [await attest(gate, inspector, dated, ROLE_INSPECTOR), honestlyDated]);
    expect(r0.reason).to.equal("E_SIGNED_WHILE_INACTIVE");
    // Post-dated beyond the lift: not yet valid now, honoured once the clock reaches it. This is
    // the residual IPoVRegistry.setNetworkSuspended documents: the chain sees only `issuedAt`.
    const early = await verify(f, consumer, claim, [await attest(gate, inspector, claim, ROLE_INSPECTOR), signedWhileSuspended]);
    expect(early.reason).to.equal("E_NOT_YET_VALID");
    await time.increaseTo(suspendedAt + 3600);
    const res = await verify(f, consumer, claim, [await attest(gate, inspector, claim, ROLE_INSPECTOR), signedWhileSuspended]);
    expect(res.outcome).to.equal(Outcome.PASS);

    // The remedy when the key may really be compromised: the application revokes it (final).
    await registry.connect(ownerA).setAttestorStatus(APP_A, carrier.address, AttestorStatus.REVOKED, "compromised");
    const after = await verify(f, consumer, second, [await attest(gate, inspector, second, ROLE_INSPECTOR), signedWhileSuspended2]);
    expect(after.outcome).to.equal(Outcome.FAIL_REVOKED);
    expect(after.reason).to.equal("E_ATTESTOR_NOT_ACTIVE");
  });

  it("L-2: the network's approval of a key for a shared fact type has an active period — what the key signed while the approval was WITHDRAWN is refused once it is restored (E_SIGNED_WHILE_INACTIVE); local schemas and other applications' admissions are untouched", async function () {
    const f = await loadFixture(deployWithApps);
    const { registry, gate, admin, consumer, inspector, carrier, stranger } = f;
    const firstApproval = await registry.approvedSince(FACT_BOL, carrier.address);
    expect(firstApproval).to.be.greaterThan(0n);
    expect(await registry.approvedSince(FACT_BOL, stranger.address)).to.equal(0n);

    // The network withdraws the carrier key's approval for the shared fact type.
    await registry.connect(admin).setFactTypeAttestor(FACT_BOL, carrier.address, false);
    expect(await registry.isFactTypeAttestor(FACT_BOL, carrier.address)).to.equal(false);
    expect(await registry.approvedSince(FACT_BOL, carrier.address)).to.equal(firstApproval); // kept while withdrawn
    const activeSinceBefore = await registry.activeSince(APP_A, carrier.address);

    // While unapproved the key signs a shared-fact claim and a local one, honestly dated.
    const claim = makeClaim({ schemaId: SCHEMA_GLOBAL, subject: id("r2.shared"), factHash: id("r2.fact.shared") });
    const local = makeClaim({ schemaId: SCHEMA_ON_BOARD, subject: id("r2.local"), factHash: id("r2.fact.local") });
    const now = await time.latest();
    const window = { issuedAt: now, expiresAt: now + 3600 };
    const signedWhileUnapproved = await attest(gate, carrier, claim, ROLE_CARRIER, window);
    const inspectorAtt = await attest(gate, inspector, claim, ROLE_INSPECTOR, window);
    const blocked = await verify(f, consumer, claim, [inspectorAtt, signedWhileUnapproved]);
    expect(blocked.reason).to.equal("E_ATTESTOR_NOT_NETWORK_APPROVED");

    // Ten minutes later the approval is restored: a new approved period starts …
    await time.increase(600);
    await registry.connect(admin).setFactTypeAttestor(FACT_BOL, carrier.address, true);
    const restoredAt = BigInt(await time.latest());
    expect(await registry.approvedSince(FACT_BOL, carrier.address)).to.equal(restoredAt);
    // (approving an approved key again does not move it)
    await time.increase(5);
    await registry.connect(admin).setFactTypeAttestor(FACT_BOL, carrier.address, true);
    expect(await registry.approvedSince(FACT_BOL, carrier.address)).to.equal(restoredAt);
    // … which the gate sees for the shared fact type only: the application's own period is unchanged.
    expect(await registry.activeSince(APP_A, carrier.address)).to.equal(activeSinceBefore);
    const shared = await registry.attestorContext(APP_A, carrier.address, ROLE_CARRIER, FACT_BOL);
    expect(shared.networkApproved).to.equal(true);
    expect(shared.activeSince_).to.equal(restoredAt);
    const own = await registry.attestorContext(APP_A, carrier.address, ROLE_CARRIER, "0x" + "0".repeat(64));
    expect(own.activeSince_).to.equal(activeSinceBefore);

    // The statement made while the network did NOT vouch for the key creates nothing.
    const res = await verify(f, consumer, claim, [inspectorAtt, signedWhileUnapproved]);
    expect(res.outcome).to.equal(Outcome.FAIL_STALE);
    expect(res.reason).to.equal("E_SIGNED_WHILE_INACTIVE");
    expect(await f.ledger.claimCount()).to.equal(0n);
    // One second before the restoration is refused, the restoration second itself passes.
    const edge = async (issuedAt) => verify(f, consumer, claim, [
      inspectorAtt, await attest(gate, carrier, claim, ROLE_CARRIER, { issuedAt, expiresAt: now + 3600 }),
    ]);
    expect((await edge(Number(restoredAt) - 1)).reason).to.equal("E_SIGNED_WHILE_INACTIVE");
    // A local claim signed over the same minutes is not concerned by the network's approval.
    const localRes = await verify(f, consumer, local, [
      await attest(gate, inspector, local, ROLE_INSPECTOR, window), await attest(gate, carrier, local, ROLE_CARRIER, window),
    ]);
    expect(localRes.outcome).to.equal(Outcome.PASS);
    const ok = await edge(Number(restoredAt));
    expect(ok.outcome).to.equal(Outcome.PASS);
    expect(await f.ledger.isClaimed(ok.uniquenessKey)).to.equal(true);
  });

  it("L-2: a key approved for a shared fact type only AFTER it signed is refused for what it signed before (first approval, another application)", async function () {
    const f = await loadFixture(deployWithApps);
    const { registry, gate, admin, ownerB, consumerB, bInspector, outsider } = f;
    await registry.connect(ownerB).admitAttestor(APP_B, outsider.address, id("org.b.new"), [ROLE_CARRIER]);
    const claim = makeClaim({ appId: APP_B, schemaId: SCHEMA_GLOBAL, subject: id("r2.b"), factHash: id("r2.fact.b") });
    const early = await attest(gate, outsider, claim, ROLE_CARRIER);
    const other = await attest(gate, bInspector, claim, ROLE_INSPECTOR);
    expect((await verify(f, consumerB, claim, [other, early])).reason).to.equal("E_ATTESTOR_NOT_NETWORK_APPROVED");
    await time.increase(60);
    await registry.connect(admin).setFactTypeAttestor(FACT_BOL, outsider.address, true);
    expect((await verify(f, consumerB, claim, [other, early])).reason).to.equal("E_SIGNED_WHILE_INACTIVE");
    const res = await verify(f, consumerB, claim, [other, await attest(gate, outsider, claim, ROLE_CARRIER)]);
    expect(res.outcome).to.equal(Outcome.PASS);
  });
});
