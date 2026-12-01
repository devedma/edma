// Internal adversarial review of 1 Dec 2026 — the PoV core findings, as regression tests.
// Each "finding" test replays the review's proof of concept and asserts that the attack now
// FAILS. The "attempted, not broken" tests are the review's own, unchanged: attacks that never
// worked and still do not.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const {
  id, Outcome, RecordStatus, AttestorStatus,
  APP_A, APP_B, ROLE_INSPECTOR, ROLE_CARRIER, ORG_1, ORG_4,
  FACT_BOL, FACT_LOCAL, PURPOSE_ON_BOARD, PURPOSE_CUSTOMS, SCHEMA_ON_BOARD, SCHEMA_GLOBAL,
  schema, makeClaim, attest, deployWithApps,
} = require("./_fixture");

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/// verify as `consumer`: returns the static result, then sends the transaction.
async function verify(f, consumer, claim, atts) {
  const res = await f.gate.connect(consumer).verify.staticCall(claim, atts);
  await f.gate.connect(consumer).verify(claim, atts);
  return res;
}

async function genuineAtts(f, claim, opts = {}) {
  return [
    await attest(f.gate, f.inspector, claim, ROLE_INSPECTOR, opts),
    await attest(f.gate, f.carrier, claim, ROLE_CARRIER, opts),
  ];
}

const failCount = async (f, appId, who) => (await f.registry.getAttestor(appId, who.address)).failCount;

describe("PoV core — review of 1 Dec 2026", function () {
  describe("F-1 squatting a shared fact with self-admitted keys", function () {
    /// Application B's owner makes itself a consumer and admits two throw-away keys.
    async function squatter() {
      const f = await deployWithApps();
      f.k1 = ethers.Wallet.createRandom();
      f.k2 = ethers.Wallet.createRandom();
      await f.registry.connect(f.ownerB).setConsumer(APP_B, f.ownerB.address, true);
      await f.registry.connect(f.ownerB).admitAttestor(APP_B, f.k1.address, id("made-up org 1"), [ROLE_INSPECTOR]);
      await f.registry.connect(f.ownerB).admitAttestor(APP_B, f.k2.address, id("made-up org 2"), [ROLE_CARRIER]);
      return f;
    }
    const VICTIM_FACT = id("bill of lading MSKU1234567 of application A");

    it("the owner of an allow-listed application cannot spend another application's shared fact with keys only it admitted → FAIL_SIG / E_ATTESTOR_NOT_NETWORK_APPROVED; the genuine claim then passes", async function () {
      const f = await loadFixture(squatter);
      const { registry, gate, ledger, ownerB, consumer, k1, k2 } = f;

      const squat = makeClaim({ appId: APP_B, schemaId: SCHEMA_GLOBAL, subject: id("anything"), factHash: VICTIM_FACT });
      const squatAtts = [
        await attest(gate, k1, squat, ROLE_INSPECTOR, { consumer: ownerB }),
        await attest(gate, k2, squat, ROLE_CARRIER, { consumer: ownerB }),
      ];
      const res = await verify(f, ownerB, squat, squatAtts);
      expect(res.outcome).to.equal(Outcome.FAIL_SIG);
      expect(res.reason).to.equal("E_ATTESTOR_NOT_NETWORK_APPROVED");
      expect(res.recordId).to.equal(ethers.ZeroHash);
      // nothing was written: no record, the key is free, and it is not the keys' failure
      expect(await ledger.isClaimed(res.uniquenessKey)).to.equal(false);
      expect(await gate.recordOf(APP_B, squat.subject)).to.equal(ethers.ZeroHash);
      expect((await registry.getAttestor(APP_B, k1.address)).failCount).to.equal(0n);

      // Application A presents the genuine evidence, signed by network-approved attestors.
      const real = makeClaim({ schemaId: SCHEMA_GLOBAL, factHash: VICTIM_FACT });
      const realRes = await verify(f, consumer, real, await genuineAtts(f, real));
      expect(realRes.outcome).to.equal(Outcome.PASS);
      expect(realRes.uniquenessKey).to.equal(res.uniquenessKey);
      expect(await ledger.claimedBy(res.uniquenessKey)).to.equal(realRes.recordId);
    });

    it("the application owner cannot approve its own keys; one unapproved key among approved ones is enough to fail, in any position", async function () {
      const f = await loadFixture(squatter);
      const { registry, gate, admin, ownerB, k1, k2 } = f;
      for (const s of [ownerB, f.ownerA, f.stranger]) {
        await expect(registry.connect(s).setFactTypeAttestor(FACT_BOL, k1.address, true))
          .to.be.revertedWithCustomError(registry, "NotNetworkAdmin").withArgs(s.address);
      }
      expect(await registry.isFactTypeAttestor(FACT_BOL, k1.address)).to.equal(false);

      await registry.connect(admin).setFactTypeAttestor(FACT_BOL, k1.address, true);
      const squat = makeClaim({ appId: APP_B, schemaId: SCHEMA_GLOBAL, factHash: VICTIM_FACT });
      const a1 = await attest(gate, k1, squat, ROLE_INSPECTOR, { consumer: ownerB });
      const a2 = await attest(gate, k2, squat, ROLE_CARRIER, { consumer: ownerB });
      for (const atts of [[a1, a2], [a2, a1]]) {
        const res = await verify(f, ownerB, squat, atts);
        expect(res.reason).to.equal("E_ATTESTOR_NOT_NETWORK_APPROVED");
      }
      // an extra, unapproved attestation beyond the required roles counts too ("any counted attestor")
      const k3 = ethers.Wallet.createRandom();
      await registry.connect(ownerB).admitAttestor(APP_B, k3.address, id("made-up org 3"), [ROLE_CARRIER]);
      await registry.connect(admin).setFactTypeAttestor(FACT_BOL, k2.address, true);
      const a3 = await attest(gate, k3, squat, ROLE_CARRIER, { consumer: ownerB });
      // (k2 signs again: what it signed before its approval does not count, round 2 L-2)
      expect((await verify(f, ownerB, squat, [a1, a2, a3])).reason).to.equal("E_SIGNED_WHILE_INACTIVE");
      const a2b = await attest(gate, k2, squat, ROLE_CARRIER, { consumer: ownerB });
      expect((await verify(f, ownerB, squat, [a1, a2b, a3])).reason).to.equal("E_ATTESTOR_NOT_NETWORK_APPROVED");
      // with every attestor approved by the network the claim passes
      expect((await verify(f, ownerB, squat, [a1, a2b])).outcome).to.equal(Outcome.PASS);
    });

    it("the approval is read at every verification: withdrawn → fails, restored → what is signed from then on passes; records already made stay", async function () {
      const f = await loadFixture(deployWithApps);
      const { registry, gate, admin, consumer, carrier } = f;
      const first = makeClaim({ schemaId: SCHEMA_GLOBAL });
      const firstRes = await verify(f, consumer, first, await genuineAtts(f, first));
      expect(firstRes.outcome).to.equal(Outcome.PASS);

      await expect(registry.connect(admin).setFactTypeAttestor(FACT_BOL, carrier.address, false))
        .to.emit(registry, "FactTypeAttestorSet").withArgs(FACT_BOL, carrier.address, false);
      const next = makeClaim({ schemaId: SCHEMA_GLOBAL, subject: id("subject.2"), factHash: id("fact.2") });
      const atts = await genuineAtts(f, next);
      const res = await verify(f, consumer, next, atts);
      expect(res.outcome).to.equal(Outcome.FAIL_SIG);
      expect(res.reason).to.equal("E_ATTESTOR_NOT_NETWORK_APPROVED");
      expect(await failCount(f, APP_A, carrier)).to.equal(0n);
      expect(await gate.isValid(firstRes.recordId)).to.equal(true);

      await registry.connect(admin).setFactTypeAttestor(FACT_BOL, carrier.address, true);
      // what the key signed while the approval was withdrawn stays refused (round 2, L-2) …
      expect((await verify(f, consumer, next, atts)).reason).to.equal("E_SIGNED_WHILE_INACTIVE");
      // … a signature made under the restored approval passes
      expect((await verify(f, consumer, next, await genuineAtts(f, next))).outcome).to.equal(Outcome.PASS);
    });

    it("local schemas are unaffected: an application's own, unapproved keys still satisfy them, also on a registered fact type", async function () {
      const f = await loadFixture(squatter);
      const { registry, gate, ownerB, k1, k2 } = f;
      const S_LOCAL_BOL = id("schema.b.local.bol");
      await registry.connect(ownerB).setSchema(APP_B, S_LOCAL_BOL, schema({ factType: FACT_BOL, globalFact: false }));
      for (const schemaId of [SCHEMA_ON_BOARD, S_LOCAL_BOL]) {
        const claim = makeClaim({ appId: APP_B, schemaId, subject: id("s." + schemaId), factHash: VICTIM_FACT });
        const res = await verify(f, ownerB, claim, [
          await attest(gate, k1, claim, ROLE_INSPECTOR, { consumer: ownerB }),
          await attest(gate, k2, claim, ROLE_CARRIER, { consumer: ownerB }),
        ]);
        expect(res.outcome).to.equal(Outcome.PASS);
      }
      // ...and neither touches the shared key of that fact
      const sharedKey = await gate.uniquenessKeyFor(APP_A, SCHEMA_GLOBAL, VICTIM_FACT);
      expect(await f.ledger.isClaimed(sharedKey)).to.equal(false);
    });

    it("the approval is per fact type: approved for one shared fact type, a key does not count for another", async function () {
      const f = await loadFixture(deployWithApps);
      const { registry, admin, ownerA, consumer } = f;
      const FACT_OTHER = id("WAREHOUSE_RECEIPT");
      const S_OTHER = id("schema.global.other");
      await registry.connect(admin).registerFactType(FACT_OTHER, true);
      await registry.connect(admin).setFactTypeApplication(FACT_OTHER, APP_A, true);
      await registry.connect(admin).registerFactPurpose(FACT_OTHER, PURPOSE_ON_BOARD);
      await registry.connect(ownerA).setSchema(APP_A, S_OTHER, schema({ factType: FACT_OTHER, globalFact: true }));
      const claim = makeClaim({ schemaId: S_OTHER });
      const atts = await genuineAtts(f, claim);
      expect((await verify(f, consumer, claim, atts)).reason).to.equal("E_ATTESTOR_NOT_NETWORK_APPROVED");
      await registry.connect(admin).setFactTypeAttestor(FACT_OTHER, f.inspector.address, true);
      expect((await verify(f, consumer, claim, await genuineAtts(f, claim))).reason).to.equal("E_ATTESTOR_NOT_NETWORK_APPROVED");
      await registry.connect(admin).setFactTypeAttestor(FACT_OTHER, f.carrier.address, true);
      // signed before the approval for THIS fact type: refused; signed under it: passes
      expect((await verify(f, consumer, claim, atts)).reason).to.equal("E_SIGNED_WHILE_INACTIVE");
      expect((await verify(f, consumer, claim, await genuineAtts(f, claim))).outcome).to.equal(Outcome.PASS);
    });

    it("order of checks: unknown key (3b) before approval (3b2) before suspension (3c)", async function () {
      const f = await loadFixture(squatter);
      const { registry, gate, admin, ownerB, k1, k2 } = f;
      const claim = makeClaim({ appId: APP_B, schemaId: SCHEMA_GLOBAL });
      const unknown = ethers.Wallet.createRandom();
      const aUnknown = await attest(gate, unknown, claim, ROLE_INSPECTOR, { consumer: ownerB });
      const a2 = await attest(gate, k2, claim, ROLE_CARRIER, { consumer: ownerB });
      expect((await verify(f, ownerB, claim, [aUnknown, a2])).reason).to.equal("E_ATTESTOR_UNKNOWN");
      // suspended AND unapproved: the approval answer comes first and no failure is counted
      await registry.connect(ownerB).setAttestorStatus(APP_B, k1.address, AttestorStatus.SUSPENDED, "x");
      const a1 = await attest(gate, k1, claim, ROLE_INSPECTOR, { consumer: ownerB });
      expect((await verify(f, ownerB, claim, [a1, a2])).reason).to.equal("E_ATTESTOR_NOT_NETWORK_APPROVED");
      expect((await registry.getAttestor(APP_B, k1.address)).failCount).to.equal(0n);
      await registry.connect(admin).setFactTypeAttestor(FACT_BOL, k1.address, true);
      expect((await verify(f, ownerB, claim, [a1, a2])).reason).to.equal("E_ATTESTOR_NOT_ACTIVE");
    });
  });

  describe("F-2 a shared fact reused under a purpose the application made up", function () {
    it("a second allow-listed application cannot publish a shared schema under its own spelling of a purpose → SchemaPurposeNotRegistered; the fact stays used once", async function () {
      const f = await loadFixture(deployWithApps);
      const { registry, gate, ownerB, consumer, consumerB, bInspector, bCarrier } = f;
      const BOL = id("bill of lading MSKU7654321");

      const a = makeClaim({ schemaId: SCHEMA_GLOBAL, factHash: BOL });
      const resA = await verify(f, consumer, a, await genuineAtts(f, a));
      expect(resA.outcome).to.equal(Outcome.PASS);

      // B's existing shared ON_BOARD schema is refused…
      const b1 = makeClaim({ appId: APP_B, schemaId: SCHEMA_GLOBAL, factHash: BOL });
      const refused = await verify(f, consumerB, b1, [
        await attest(gate, bInspector, b1, ROLE_INSPECTOR),
        await attest(gate, bCarrier, b1, ROLE_CARRIER),
      ]);
      expect(refused.reason).to.equal("E_FACT_ALREADY_CLAIMED");

      // …and B can no longer publish a twin whose purpose is spelled differently.
      const SCHEMA_TWIN = id("schema.global.twin");
      for (const purpose of [id("on_board"), id("ON_BOARD "), id("ON_BOARD_2"), PURPOSE_CUSTOMS]) {
        await expect(
          registry.connect(ownerB).setSchema(APP_B, SCHEMA_TWIN, schema({ factType: FACT_BOL, globalFact: true, purpose }))
        ).to.be.revertedWithCustomError(registry, "SchemaPurposeNotRegistered");
      }
      expect((await registry.getSchema(APP_B, SCHEMA_TWIN)).requiredRoles.length).to.equal(0);
      const b2 = makeClaim({ appId: APP_B, schemaId: SCHEMA_TWIN, factHash: BOL });
      const resB = await verify(f, consumerB, b2, [
        await attest(gate, bInspector, b2, ROLE_INSPECTOR),
        await attest(gate, bCarrier, b2, ROLE_CARRIER),
      ]);
      expect(resB.outcome).to.equal(Outcome.FAIL_INCOMPLETE);
      expect(resB.reason).to.equal("E_SCHEMA_NOT_FOUND");
      expect(await gate.recordCount()).to.equal(1n);
      expect((await gate.getRecord(resA.recordId)).status).to.equal(RecordStatus.VALID);
    });

    it("only the network admin registers purposes; a purpose it registers is a different use of the fact, by design", async function () {
      const f = await loadFixture(deployWithApps);
      const { registry, gate, admin, ownerA, ownerB, consumer, stranger } = f;
      for (const s of [ownerA, ownerB, stranger]) {
        await expect(registry.connect(s).registerFactPurpose(FACT_BOL, PURPOSE_CUSTOMS))
          .to.be.revertedWithCustomError(registry, "NotNetworkAdmin").withArgs(s.address);
      }
      expect(await registry.isFactPurposeRegistered(FACT_BOL, PURPOSE_CUSTOMS)).to.equal(false);
      await expect(registry.connect(admin).registerFactPurpose(FACT_BOL, PURPOSE_CUSTOMS))
        .to.emit(registry, "FactPurposeRegistered").withArgs(FACT_BOL, PURPOSE_CUSTOMS);
      expect(await registry.isFactPurposeRegistered(FACT_BOL, PURPOSE_CUSTOMS)).to.equal(true);

      const S_CUSTOMS = id("schema.global.customs");
      await registry.connect(ownerA).setSchema(APP_A, S_CUSTOMS, schema({ factType: FACT_BOL, globalFact: true, purpose: PURPOSE_CUSTOMS }));
      const BOL = id("bill of lading X");
      const c1 = makeClaim({ schemaId: SCHEMA_GLOBAL, factHash: BOL });
      const c2 = makeClaim({ schemaId: S_CUSTOMS, factHash: BOL, subject: id("subject.customs") });
      expect((await verify(f, consumer, c1, await genuineAtts(f, c1))).outcome).to.equal(Outcome.PASS);
      expect((await verify(f, consumer, c2, await genuineAtts(f, c2))).outcome).to.equal(Outcome.PASS);
      expect(await gate.recordCount()).to.equal(2n);
    });

    it("local schemas keep free purposes", async function () {
      const f = await loadFixture(deployWithApps);
      await f.registry.connect(f.ownerB).setSchema(APP_B, id("schema.local.any"), schema({ purpose: id("whatever B likes") }));
      await f.registry.connect(f.ownerB).setSchema(
        APP_B, id("schema.local.bol"), schema({ factType: FACT_BOL, globalFact: false, purpose: id("on_board") })
      );
    });
  });

  describe("F-3 an attestation is bound to one consumer", function () {
    it("a second consumer of the same application cannot take a claim signed for the first → FAIL_SIG / E_SIG_INVALID; the intended consumer is not locked out", async function () {
      const f = await loadFixture(deployWithApps);
      const { registry, gate, ledger, ownerA, consumer, stranger } = f;
      // Application A has two consumers (e.g. a settlement contract and any other module).
      await registry.connect(ownerA).setConsumer(APP_A, stranger.address, true);

      const claim = makeClaim();
      const atts = await genuineAtts(f, claim); // produced for `consumer`'s workflow

      const stolen = await verify(f, stranger, claim, atts);
      expect(stolen.outcome).to.equal(Outcome.FAIL_SIG);
      expect(stolen.reason).to.equal("E_SIG_INVALID");
      expect(await gate.recordOf(APP_A, claim.subject)).to.equal(ethers.ZeroHash);
      expect(await ledger.isClaimed(stolen.uniquenessKey)).to.equal(false);
      expect(await failCount(f, APP_A, f.inspector)).to.equal(0n);

      // The intended consumer acts on its evidence; the record names it.
      const res = await verify(f, consumer, claim, atts);
      expect(res.outcome).to.equal(Outcome.PASS);
      expect((await gate.getRecord(res.recordId)).consumer).to.equal(consumer.address);
    });

    it("the same holds through a consumer contract, and across applications that share attestor keys", async function () {
      const f = await loadFixture(deployWithApps);
      const { registry, gate, ownerA, consumer } = f;
      const mock = await (await ethers.getContractFactory("PoVConsumerMock")).deploy(await gate.getAddress());
      await registry.connect(ownerA).setConsumer(APP_A, await mock.getAddress(), true);
      const claim = makeClaim();
      const forEoa = await genuineAtts(f, claim);
      const forMock = await genuineAtts(f, claim, { consumer: mock });

      expect((await mock.submit.staticCall(claim, forEoa)).reason).to.equal("E_SIG_INVALID");
      expect((await gate.connect(consumer).verify.staticCall(claim, forMock)).reason).to.equal("E_SIG_INVALID");
      expect((await mock.submit.staticCall(claim, forMock)).outcome).to.equal(Outcome.PASS);
      expect((await gate.connect(consumer).verify.staticCall(claim, forEoa)).outcome).to.equal(Outcome.PASS);

      // the digest the gate checks is the one for its caller
      const d1 = await gate.attestationDigest(claim, ROLE_INSPECTOR, consumer.address, forEoa[0].issuedAt, forEoa[0].expiresAt);
      const d2 = await gate.attestationDigest(claim, ROLE_INSPECTOR, await mock.getAddress(), forEoa[0].issuedAt, forEoa[0].expiresAt);
      expect(d1).to.not.equal(d2);
      expect(ethers.recoverAddress(d1, forEoa[0].signature)).to.equal(f.inspector.address);
      expect(ethers.recoverAddress(d2, forEoa[0].signature)).to.not.equal(f.inspector.address);
    });
  });

  describe("F-4 signatures from a period in which the key was not active", function () {
    it("what a key signed while SUSPENDED by the application never counts: the key cannot be reinstated (round 2, L-1); the organisation returns with a new key, whose signatures count", async function () {
      const f = await loadFixture(deployWithApps);
      const { registry, gate, ownerA, consumer, inspector, carrier, outsider } = f;

      await registry.connect(ownerA).setAttestorStatus(APP_A, inspector.address, AttestorStatus.SUSPENDED, "key leak?");
      // During the suspension whoever holds the key signs a claim, honestly dated and post-dated…
      const claim = makeClaim({ subject: id("signed during suspension"), factHash: id("fact.suspended") });
      const now = await time.latest();
      const during = await attest(gate, inspector, claim, ROLE_INSPECTOR);
      const postDated = await attest(gate, inspector, claim, ROLE_INSPECTOR, { issuedAt: now + 600, expiresAt: now + 3000 });
      const other = await attest(gate, carrier, claim, ROLE_CARRIER, { expiresAt: now + 3000 });
      let res = await verify(f, consumer, claim, [during, other]);
      expect(res.outcome).to.equal(Outcome.FAIL_REVOKED);
      // …the investigation ends. The key cannot be made ACTIVE again, so neither signature
      // can ever count: not now, and not when the clock reaches the post-dated issuedAt.
      await time.increase(10);
      await expect(registry.connect(ownerA).setAttestorStatus(APP_A, inspector.address, AttestorStatus.ACTIVE, "cleared"))
        .to.be.revertedWithCustomError(registry, "ReinstatementNotAllowed");
      expect(await registry.activeSince(APP_A, inspector.address))
        .to.equal((await registry.getAttestor(APP_A, inspector.address)).admittedAt);
      await time.increaseTo(now + 600);
      for (const att of [during, postDated]) {
        res = await verify(f, consumer, claim, [att, other]);
        expect(res.outcome).to.equal(Outcome.FAIL_REVOKED);
        expect(res.reason).to.equal("E_ATTESTOR_NOT_ACTIVE");
      }
      expect(await gate.recordOf(APP_A, claim.subject)).to.equal(ethers.ZeroHash);
      // the other attestor's signature is untouched by this: with a signature of the
      // organisation's NEW key the claim passes
      await registry.connect(ownerA).setAttestorStatus(APP_A, inspector.address, AttestorStatus.REVOKED, "replaced");
      await registry.connect(ownerA).admitAttestor(APP_A, outsider.address, ORG_1, [ROLE_INSPECTOR]);
      const fresh = await attest(gate, outsider, claim, ROLE_INSPECTOR);
      expect(BigInt(fresh.issuedAt)).to.be.greaterThanOrEqual(await registry.activeSince(APP_A, outsider.address));
      res = await verify(f, consumer, claim, [fresh, other]);
      expect(res.outcome).to.equal(Outcome.PASS);
    });

    it("what a key signed before it was admitted does not count after admission", async function () {
      const f = await loadFixture(deployWithApps);
      const { registry, gate, ownerA, consumer, carrier } = f;
      const fresh = ethers.Wallet.createRandom();
      const claim = makeClaim({ subject: id("signed before admission"), factHash: id("fact.early") });
      const early = await attest(gate, fresh, claim, ROLE_INSPECTOR);
      const other = await attest(gate, carrier, claim, ROLE_CARRIER);
      await time.increase(600);
      await registry.connect(ownerA).admitAttestor(APP_A, fresh.address, ORG_4, [ROLE_INSPECTOR]);
      const info = await registry.getAttestor(APP_A, fresh.address);
      expect(await registry.activeSince(APP_A, fresh.address)).to.equal(info.admittedAt);
      expect(BigInt(early.issuedAt)).to.be.lessThan(info.admittedAt);
      let res = await verify(f, consumer, claim, [early, other]);
      expect(res.outcome).to.equal(Outcome.FAIL_STALE);
      expect(res.reason).to.equal("E_SIGNED_WHILE_INACTIVE");
      res = await verify(f, consumer, claim, [await attest(gate, fresh, claim, ROLE_INSPECTOR), other]);
      expect(res.outcome).to.equal(Outcome.PASS);
    });

    it("lifting a network-wide suspension restarts the active period in every application", async function () {
      const f = await loadFixture(deployWithApps);
      const { registry, gate, admin, ownerB, consumer, consumerB, inspector, carrier, bCarrier } = f;
      // the same key is also an attestor of application B
      await registry.connect(ownerB).admitAttestor(APP_B, inspector.address, id("org.b.x"), [ROLE_INSPECTOR]);
      const admittedB = await registry.activeSince(APP_B, inspector.address);

      await registry.connect(admin).setNetworkSuspended(inspector.address, true, "compromised");
      const cA = makeClaim({ subject: id("a.during"), factHash: id("fact.a.during") });
      const cB = makeClaim({ appId: APP_B, subject: id("b.during"), factHash: id("fact.b.during") });
      const duringA = await attest(gate, inspector, cA, ROLE_INSPECTOR);
      const duringB = await attest(gate, inspector, cB, ROLE_INSPECTOR);
      const otherA = await attest(gate, carrier, cA, ROLE_CARRIER);
      const otherB = await attest(gate, bCarrier, cB, ROLE_CARRIER);
      // the suspension does not move activeSince; lifting it does
      expect(await registry.activeSince(APP_B, inspector.address)).to.equal(admittedB);
      await time.increase(30);
      await registry.connect(admin).setNetworkSuspended(inspector.address, false, "cleared");
      const lifted = BigInt(await time.latest());
      expect(await registry.activeSince(APP_A, inspector.address)).to.equal(lifted);
      expect(await registry.activeSince(APP_B, inspector.address)).to.equal(lifted);

      expect((await verify(f, consumer, cA, [duringA, otherA])).reason).to.equal("E_SIGNED_WHILE_INACTIVE");
      expect((await verify(f, consumerB, cB, [duringB, otherB])).reason).to.equal("E_SIGNED_WHILE_INACTIVE");
      expect((await verify(f, consumer, cA, [await attest(gate, inspector, cA, ROLE_INSPECTOR), otherA])).outcome)
        .to.equal(Outcome.PASS);
      expect((await verify(f, consumerB, cB, [await attest(gate, inspector, cB, ROLE_INSPECTOR), otherB])).outcome)
        .to.equal(Outcome.PASS);
    });

    it("boundary and bookkeeping: issuedAt == activeSince passes; only the lift of a network suspension moves activeSince; a key not admitted reads 0", async function () {
      const f = await loadFixture(deployWithApps);
      const { registry, gate, admin, ownerA, consumer, inspector, carrier, outsider } = f;
      const admitted = (await registry.getAttestor(APP_A, inspector.address)).admittedAt;
      expect(await registry.activeSince(APP_A, inspector.address)).to.equal(admitted);
      expect(await registry.activeSince(APP_A, outsider.address)).to.equal(0n);
      expect(await registry.activeSince(APP_B, inspector.address)).to.equal(0n);

      // ACTIVE → ACTIVE and "lifting" a suspension that is not in force change nothing
      await time.increase(100);
      await registry.connect(ownerA).setAttestorStatus(APP_A, inspector.address, AttestorStatus.ACTIVE, "still fine");
      await registry.connect(admin).setNetworkSuspended(inspector.address, false, "never was");
      expect(await registry.activeSince(APP_A, inspector.address)).to.equal(admitted);
      // a network suspension lifted for a key not admitted anywhere still reads 0 here
      await registry.connect(admin).setNetworkSuspended(outsider.address, true, "x");
      await registry.connect(admin).setNetworkSuspended(outsider.address, false, "x");
      expect(await registry.activeSince(APP_A, outsider.address)).to.equal(0n);

      // suspend network-wide and lift; the claim is signed with issuedAt exactly at the lift
      await registry.connect(admin).setNetworkSuspended(inspector.address, true, "x");
      expect(await registry.activeSince(APP_A, inspector.address)).to.equal(admitted);
      expect(await registry.networkSuspensionLiftedAt(inspector.address)).to.equal(0n);
      await registry.connect(admin).setNetworkSuspended(inspector.address, false, "ok");
      const since = Number(await registry.activeSince(APP_A, inspector.address));
      expect(since).to.equal(await time.latest());
      expect(await registry.networkSuspensionLiftedAt(inspector.address)).to.equal(BigInt(since));
      const claim = makeClaim();
      const other = await attest(gate, carrier, claim, ROLE_CARRIER);
      const oneBefore = await attest(gate, inspector, claim, ROLE_INSPECTOR, { issuedAt: since - 1 });
      const exactly = await attest(gate, inspector, claim, ROLE_INSPECTOR, { issuedAt: since });
      expect((await verify(f, consumer, claim, [oneBefore, other])).reason).to.equal("E_SIGNED_WHILE_INACTIVE");
      expect((await verify(f, consumer, claim, [exactly, other])).outcome).to.equal(Outcome.PASS);
    });

    it("order of checks: role (3d) and the time window (3e–3g) come before the active period (3g2)", async function () {
      const f = await loadFixture(deployWithApps);
      const { registry, gate, admin, consumer, inspector, carrier } = f;
      await registry.connect(admin).setNetworkSuspended(inspector.address, true, "x");
      const claim = makeClaim();
      const now = await time.latest();
      const wrongRole = await attest(gate, inspector, claim, ROLE_CARRIER);
      const expired = await attest(gate, inspector, claim, ROLE_INSPECTOR, { expiresAt: now + 5 });
      const other = await attest(gate, carrier, claim, ROLE_CARRIER);
      await time.increase(10);
      await registry.connect(admin).setNetworkSuspended(inspector.address, false, "ok");
      expect((await verify(f, consumer, claim, [wrongRole, other])).reason).to.equal("E_ROLE_NOT_ASSIGNED");
      expect((await verify(f, consumer, claim, [expired, other])).reason).to.equal("E_EXPIRED_ATTESTATION");
    });
  });

  describe("F-6 schemas that could never pass", function () {
    it("setSchema rejects minAttestations above the gate's maximum, more than 16 roles, a zero role and duplicate roles; the id stays free", async function () {
      const f = await loadFixture(deployWithApps);
      const { registry, gate, ownerA } = f;
      const S = id("schema.impossible");
      const roles = (n) => Array.from({ length: n }, (_, i) => id("ROLE." + i));
      expect(await registry.MAX_ATTESTATIONS()).to.equal(16n);
      expect(await registry.MAX_ATTESTATIONS()).to.equal(await gate.MAX_ATTESTATIONS());

      const cases = [
        [{ minAttestations: 17 }, "SchemaMinAttestationsTooHigh"],
        [{ minAttestations: 2 ** 32 - 1 }, "SchemaMinAttestationsTooHigh"],
        [{ requiredRoles: roles(17), minAttestations: 17 }, "SchemaTooManyRoles"],
        [{ requiredRoles: roles(17), minAttestations: 16 }, "SchemaTooManyRoles"],
        [{ requiredRoles: [ethers.ZeroHash], minAttestations: 1 }, "SchemaZeroRole"],
        [{ requiredRoles: [ROLE_INSPECTOR, ethers.ZeroHash], minAttestations: 2 }, "SchemaZeroRole"],
        [{ requiredRoles: [ROLE_INSPECTOR, ROLE_CARRIER, ROLE_INSPECTOR], minAttestations: 3 }, "SchemaDuplicateRole"],
        [{ requiredRoles: [ethers.ZeroHash, ethers.ZeroHash], minAttestations: 2 }, "SchemaZeroRole"],
      ];
      for (const [overrides, error] of cases) {
        await expect(registry.connect(ownerA).setSchema(APP_A, S, schema(overrides)), JSON.stringify(overrides).slice(0, 60))
          .to.be.revertedWithCustomError(registry, error);
      }
      expect((await registry.getSchema(APP_A, S)).requiredRoles.length).to.equal(0);
      // the rejected attempts did not use up the id
      await registry.connect(ownerA).setSchema(APP_A, S, schema());
    });

    it("the largest schema the registry accepts (16 roles, 16 attestations) can be satisfied at the gate", async function () {
      const f = await loadFixture(deployWithApps);
      const { registry, gate, ownerA, consumer } = f;
      const S16 = id("schema.sixteen");
      const roles = Array.from({ length: 16 }, (_, i) => id("ROLE." + i));
      await registry.connect(ownerA).setSchema(APP_A, S16, schema({ requiredRoles: roles, minAttestations: 16 }));
      const claim = makeClaim({ schemaId: S16 });
      const atts = [];
      for (const [i, role] of roles.entries()) {
        const w = ethers.Wallet.createRandom();
        await registry.connect(ownerA).admitAttestor(APP_A, w.address, id("org.sixteen." + i), [role]);
        atts.push(await attest(gate, w, claim, role));
      }
      expect((await gate.connect(consumer).verify.staticCall(claim, atts.slice(0, 15))).reason)
        .to.equal("E_INSUFFICIENT_ATTESTATIONS");
      expect((await gate.connect(consumer).verify.staticCall(claim, atts)).outcome).to.equal(Outcome.PASS);
    });
  });

  describe("O-1 fail counters cannot be inflated by replay", function () {
    it("an expired attestation resubmitted many times, by anyone the consumer lets through, counts one failure", async function () {
      const f = await loadFixture(deployWithApps);
      const { gate, consumer } = f;
      const now = await time.latest();
      const claim = makeClaim();
      const atts = await genuineAtts(f, claim, { issuedAt: now, expiresAt: now + 60 });
      await time.increase(120);
      for (let i = 0; i < 5; i++) {
        const res = await verify(f, consumer, claim, atts);
        expect(res.reason).to.equal("E_EXPIRED_ATTESTATION");
      }
      // the gate stops at the first failing attestation: the inspector's
      expect(await failCount(f, APP_A, f.inspector)).to.equal(1n);
      expect(await failCount(f, APP_A, f.carrier)).to.equal(0n);
      // in the other order the carrier's (different) attestation is counted, once
      for (let i = 0; i < 5; i++) await verify(f, consumer, claim, [atts[1], atts[0]]);
      expect(await failCount(f, APP_A, f.carrier)).to.equal(1n);
      expect(await failCount(f, APP_A, f.inspector)).to.equal(1n);
      expect(await gate.recordCount()).to.equal(0n);
    });

    it("replaying the attestations of a SUCCESSFUL claim after they went stale counts one failure, not one per replay", async function () {
      const f = await loadFixture(deployWithApps);
      const { gate, ownerA, consumer } = f;
      const claim = makeClaim();
      const atts = await genuineAtts(f, claim);
      expect((await verify(f, consumer, claim, atts)).outcome).to.equal(Outcome.PASS);
      // while the record stands, a replay is a duplicate and is nobody's failure
      for (let i = 0; i < 3; i++) expect((await verify(f, consumer, claim, atts)).reason).to.equal("E_SUBJECT_ALREADY_VERIFIED");
      expect(await failCount(f, APP_A, f.inspector)).to.equal(0n);
      await time.increase(3601 + 3600);
      for (let i = 0; i < 25; i++) await gate.connect(consumer).verify(claim, atts);
      const info = await f.registry.getAttestor(APP_A, f.inspector.address);
      expect(info.failCount).to.equal(1n);
      expect(info.passCount).to.equal(1n);
      expect(await f.gate.isValid(await gate.recordOf(APP_A, claim.subject))).to.equal(true);
      expect(ownerA.address).to.not.equal(consumer.address);
    });

    it("distinct failing attestations of the same attestor still count one each; the same attestation failing for two different reasons counts once", async function () {
      const f = await loadFixture(deployWithApps);
      const { registry, gate, ownerA, consumer, inspector, carrier } = f;
      const now = await time.latest();
      const claim = makeClaim();
      const other = await attest(gate, carrier, claim, ROLE_CARRIER, { expiresAt: now + 10 * 86400 });
      // one attestation: first not yet valid, later expired
      const a1 = await attest(gate, inspector, claim, ROLE_INSPECTOR, { issuedAt: now + 100, expiresAt: now + 200 });
      expect((await verify(f, consumer, claim, [a1, other])).reason).to.equal("E_NOT_YET_VALID");
      await time.increase(300);
      expect((await verify(f, consumer, claim, [a1, other])).reason).to.equal("E_EXPIRED_ATTESTATION");
      expect(await failCount(f, APP_A, inspector)).to.equal(1n);
      // a second, different attestation (another window) that fails: counted
      const a2 = await attest(gate, inspector, claim, ROLE_INSPECTOR, { issuedAt: now, expiresAt: now + 150 });
      expect((await verify(f, consumer, claim, [a2, other])).reason).to.equal("E_EXPIRED_ATTESTATION");
      expect(await failCount(f, APP_A, inspector)).to.equal(2n);
      // a third: signed as a role it does not hold, then replayed while suspended
      const a3 = await attest(gate, inspector, claim, ROLE_CARRIER);
      expect((await verify(f, consumer, claim, [a3, other])).reason).to.equal("E_ROLE_NOT_ASSIGNED");
      await registry.connect(ownerA).setAttestorStatus(APP_A, inspector.address, AttestorStatus.SUSPENDED, "x");
      expect((await verify(f, consumer, claim, [a3, other])).reason).to.equal("E_ATTESTOR_NOT_ACTIVE");
      expect(await failCount(f, APP_A, inspector)).to.equal(3n);
      expect(await failCount(f, APP_A, carrier)).to.equal(0n);
    });

    it("the same statement signed for two consumers is two attestations: each can be counted once", async function () {
      const f = await loadFixture(deployWithApps);
      const { registry, ownerA, consumer, stranger } = f;
      await registry.connect(ownerA).setConsumer(APP_A, stranger.address, true);
      const now = await time.latest();
      const claim = makeClaim();
      const window = { issuedAt: now, expiresAt: now + 60 };
      const forConsumer = await genuineAtts(f, claim, window);
      const forStranger = await genuineAtts(f, claim, { ...window, consumer: stranger });
      await time.increase(120);
      for (let i = 0; i < 3; i++) {
        await verify(f, consumer, claim, forConsumer);
        await verify(f, stranger, claim, forStranger);
        // the wrong consumer's copy is a bad signature: never counted
        await verify(f, stranger, claim, forConsumer);
      }
      expect(await failCount(f, APP_A, f.inspector)).to.equal(2n);
    });
  });

  // Attacks that did NOT work. These pass because the core holds; they document coverage that
  // the existing suite does not have in this form.
  describe("attempted, not broken", function () {
    it("signature malleability: the high-s twin, the 64-byte compact form and v = 0/1 are all FAIL_SIG", async function () {
      const f = await loadFixture(deployWithApps);
      const { gate, consumer, inspector, carrier } = f;
      const claim = makeClaim();
      const good = await attest(gate, inspector, claim, ROLE_INSPECTOR);
      const other = await attest(gate, carrier, claim, ROLE_CARRIER);
      const sig = ethers.Signature.from(good.signature);

      const highS = ethers.concat([
        sig.r, ethers.toBeHex(SECP256K1_N - BigInt(sig.s), 32), ethers.toBeHex(sig.v === 27 ? 28 : 27, 1),
      ]);
      const compact = sig.compactSerialized; // EIP-2098, 64 bytes
      const v01 = ethers.concat([sig.r, sig.s, ethers.toBeHex(sig.v - 27, 1)]);
      for (const signature of [highS, compact, v01]) {
        const res = await gate.connect(consumer).verify.staticCall(claim, [{ ...good, signature }, other]);
        expect(res.outcome).to.equal(Outcome.FAIL_SIG);
        expect(res.reason).to.equal("E_SIG_INVALID");
      }
      // The untouched signature passes: the three variants above were the only difference.
      expect((await gate.connect(consumer).verify.staticCall(claim, [good, other])).outcome).to.equal(Outcome.PASS);
    });

    it("role coverage: one attestor holding both required roles cannot cover them alone, with one attestation or with two", async function () {
      const f = await loadFixture(deployWithApps);
      const { gate, consumer, both } = f;
      const claim = makeClaim();
      const asInspector = await attest(gate, both, claim, ROLE_INSPECTOR);
      const asCarrier = await attest(gate, both, claim, ROLE_CARRIER);
      expect((await gate.connect(consumer).verify.staticCall(claim, [asInspector])).reason).to.equal("E_INSUFFICIENT_ATTESTATIONS");
      expect((await gate.connect(consumer).verify.staticCall(claim, [asInspector, asCarrier])).reason).to.equal("E_DUPLICATE_ATTESTOR");
      expect((await gate.connect(consumer).verify.staticCall(claim, [asCarrier, asInspector])).reason).to.equal("E_DUPLICATE_ATTESTOR");
    });

    it("a second gate over the same registry cannot produce records, and nobody but the gate reaches recordPasses / ledger.claim", async function () {
      const f = await loadFixture(deployWithApps);
      const { registry, ledger, consumer, stranger, inspector } = f;
      const ledger2 = await (await ethers.getContractFactory("OneClaimLedger")).deploy();
      const gate2 = await (await ethers.getContractFactory("PoVGate")).deploy(await registry.getAddress(), await ledger2.getAddress());
      await ledger2.setGate(await gate2.getAddress());
      const claim = makeClaim();
      const atts = [
        await attest(gate2, f.inspector, claim, ROLE_INSPECTOR, { consumer }),
        await attest(gate2, f.carrier, claim, ROLE_CARRIER, { consumer }),
      ];
      await expect(gate2.connect(consumer).verify(claim, atts)).to.be.revertedWithCustomError(registry, "NotGate");
      await expect(registry.connect(stranger).recordPasses(APP_A, [inspector.address])).to.be.revertedWithCustomError(registry, "NotGate");
      await expect(ledger.connect(stranger).claim(id("k"), id("r"), APP_A)).to.be.revertedWithCustomError(ledger, "NotGate");
      expect(SCHEMA_ON_BOARD).to.equal(claim.schemaId);
      expect(FACT_LOCAL).to.not.equal(FACT_BOL);
    });
  });
});
