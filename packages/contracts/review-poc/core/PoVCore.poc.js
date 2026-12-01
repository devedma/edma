// Adversarial review, 1 Dec 2026 — proof-of-concept tests for the PoV core.
// Each test PASSES while the flaw it names exists. Not part of the main suite.
//
// Run (from edma-contracts/):
//   scripts/docker-hardhat.sh --only "src test/helpers test/pov/_fixture.js test/export/_fixture.js review-poc" \
//     -- test review-poc/core/PoVCore.poc.js review-poc/core/PoVExport.poc.js
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const {
  id, Outcome, RecordStatus, AttestorStatus,
  APP_A, APP_B, ROLE_INSPECTOR, ROLE_CARRIER, ORG_4,
  FACT_BOL, PURPOSE_ON_BOARD, SCHEMA_ON_BOARD, SCHEMA_GLOBAL,
  schema, makeClaim, attest, deployWithApps,
} = require("../../test/pov/_fixture");

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/// verify as `consumer`: returns the static result, then sends the transaction.
async function verify(f, consumer, claim, atts) {
  const res = await f.gate.connect(consumer).verify.staticCall(claim, atts);
  await f.gate.connect(consumer).verify(claim, atts);
  return res;
}

async function genuineAtts(f, claim) {
  return [
    await attest(f.gate, f.inspector, claim, ROLE_INSPECTOR),
    await attest(f.gate, f.carrier, claim, ROLE_CARRIER),
  ];
}

describe("review-poc/core — PoV core", function () {
  describe("shared (global) facts", function () {
    it("MEDIUM: the owner of any allow-listed application burns another application's shared fact with keys it admitted itself, and revoking its own record leaves the fact dead for ever", async function () {
      const f = await loadFixture(deployWithApps);
      const { registry, gate, ledger, admin, ownerB, consumer } = f;
      const VICTIM_FACT = id("bill of lading MSKU1234567 of application A");

      // The attacker is ONE key: the owner of application B (allowed for BILL_OF_LADING, like A).
      // It makes itself a consumer and admits two throw-away keys under two made-up organisations.
      const k1 = ethers.Wallet.createRandom();
      const k2 = ethers.Wallet.createRandom();
      await registry.connect(ownerB).setConsumer(APP_B, ownerB.address, true);
      await registry.connect(ownerB).admitAttestor(APP_B, k1.address, id("made-up org 1"), [ROLE_INSPECTOR]);
      await registry.connect(ownerB).admitAttestor(APP_B, k2.address, id("made-up org 2"), [ROLE_CARRIER]);

      // It sees A's fact (in the mempool, or in any earlier FAIL of A) and claims it first.
      const squat = makeClaim({ appId: APP_B, schemaId: SCHEMA_GLOBAL, subject: id("anything"), factHash: VICTIM_FACT });
      const squatRes = await verify(f, ownerB, squat, [
        await attest(gate, k1, squat, ROLE_INSPECTOR),
        await attest(gate, k2, squat, ROLE_CARRIER),
      ]);
      expect(squatRes.outcome).to.equal(Outcome.PASS);

      // Covering its tracks does not help the victim: the key stays spent (D-23).
      await gate.connect(ownerB).revoke(squatRes.recordId, "oops");

      // Application A now presents the genuine evidence, signed by its real attestors.
      const real = makeClaim({ schemaId: SCHEMA_GLOBAL, factHash: VICTIM_FACT });
      let res = await verify(f, consumer, real, await genuineAtts(f, real));
      expect(res.outcome).to.equal(Outcome.FAIL_DUPLICATE);
      expect(res.reason).to.equal("E_FACT_ALREADY_CLAIMED");

      // Nothing the network admin can do brings the fact back: disallow B, deactivate B, revoke.
      await registry.connect(admin).setFactTypeApplication(FACT_BOL, APP_B, false);
      await registry.connect(admin).setApplicationActive(APP_B, false);
      res = await verify(f, consumer, real, await genuineAtts(f, real));
      expect(res.outcome).to.equal(Outcome.FAIL_DUPLICATE);
      expect(await ledger.claimedBy(res.uniquenessKey)).to.equal(squatRes.recordId);
      expect(await gate.isValid(squatRes.recordId)).to.equal(false);
    });

    it("MEDIUM: global One-Claim is per (factType, purpose) and the purpose is free text of each application: a second allow-listed application gets a VALID record for a fact already used under the 'same' purpose", async function () {
      const f = await loadFixture(deployWithApps);
      const { registry, gate, ownerB, consumer, consumerB, bInspector, bCarrier } = f;
      const BOL = id("bill of lading MSKU7654321");

      // Application A uses the bill of lading for ON_BOARD under the shared fact type.
      const a = makeClaim({ schemaId: SCHEMA_GLOBAL, factHash: BOL });
      const resA = await verify(f, consumer, a, await genuineAtts(f, a));
      expect(resA.outcome).to.equal(Outcome.PASS);

      // Application B's existing shared ON_BOARD schema is correctly refused…
      const b1 = makeClaim({ appId: APP_B, schemaId: SCHEMA_GLOBAL, factHash: BOL });
      const refused = await verify(f, consumerB, b1, [
        await attest(gate, bInspector, b1, ROLE_INSPECTOR),
        await attest(gate, bCarrier, b1, ROLE_CARRIER),
      ]);
      expect(refused.reason).to.equal("E_FACT_ALREADY_CLAIMED");

      // …so B's owner publishes one more shared schema on the same fact type whose purpose is
      // spelled differently. Nobody approves purposes; setSchema only checks factType + allow-list.
      const SCHEMA_TWIN = id("schema.global.twin");
      await registry.connect(ownerB).setSchema(
        APP_B, SCHEMA_TWIN, schema({ factType: FACT_BOL, globalFact: true, purpose: id("on_board") })
      );
      const b2 = makeClaim({ appId: APP_B, schemaId: SCHEMA_TWIN, factHash: BOL });
      const resB = await verify(f, consumerB, b2, [
        await attest(gate, bInspector, b2, ROLE_INSPECTOR),
        await attest(gate, bCarrier, b2, ROLE_CARRIER),
      ]);
      expect(resB.outcome).to.equal(Outcome.PASS);

      // Two VALID records, same shared fact type, same bill of lading.
      const recA = await gate.getRecord(resA.recordId);
      const recB = await gate.getRecord(resB.recordId);
      expect(recA.status).to.equal(RecordStatus.VALID);
      expect(recB.status).to.equal(RecordStatus.VALID);
      expect(recA.factHash).to.equal(recB.factHash);
      expect(recA.uniquenessKey).to.not.equal(recB.uniquenessKey);
      expect((await registry.getSchema(APP_A, SCHEMA_GLOBAL)).purpose).to.equal(PURPOSE_ON_BOARD);
    });
  });

  describe("consumer binding", function () {
    it("LOW: an attestation is not bound to a consumer: a second consumer of the same application takes a claim signed for the first; the record names the wrong consumer and the intended one is locked out even after revocation", async function () {
      const f = await loadFixture(deployWithApps);
      const { registry, gate, ownerA, consumer, stranger } = f;
      // Application A has two consumers (e.g. a settlement contract and any other module).
      await registry.connect(ownerA).setConsumer(APP_A, stranger.address, true);

      const claim = makeClaim();
      const atts = await genuineAtts(f, claim); // produced for `consumer`'s workflow

      const stolen = await verify(f, stranger, claim, atts);
      expect(stolen.outcome).to.equal(Outcome.PASS);
      expect((await gate.getRecord(stolen.recordId)).consumer).to.equal(stranger.address);

      // The intended consumer can never act on this evidence…
      let res = await verify(f, consumer, claim, atts);
      expect(res.reason).to.equal("E_SUBJECT_ALREADY_VERIFIED");
      // …and the owner's only remedy (revoke) burns the fact for good.
      await gate.connect(ownerA).revoke(stolen.recordId, "wrong consumer");
      res = await verify(f, consumer, claim, atts);
      expect(res.outcome).to.equal(Outcome.FAIL_DUPLICATE);
      expect(res.reason).to.equal("E_FACT_ALREADY_CLAIMED");
    });
  });

  describe("attestor lifecycle", function () {
    it("LOW: what a key signed while it was SUSPENDED (or before it was admitted) is honoured once it is active", async function () {
      const f = await loadFixture(deployWithApps);
      const { registry, gate, ownerA, consumer, inspector, carrier } = f;

      // The inspector's key is reported compromised: the application suspends it.
      await registry.connect(ownerA).setAttestorStatus(APP_A, inspector.address, AttestorStatus.SUSPENDED, "key leak?");
      // During the suspension whoever holds the key signs a claim…
      const claim = makeClaim({ subject: id("signed during suspension"), factHash: id("fact.suspended") });
      const during = await attest(gate, inspector, claim, ROLE_INSPECTOR);
      const other = await attest(gate, carrier, claim, ROLE_CARRIER);
      let res = await verify(f, consumer, claim, [during, other]);
      expect(res.outcome).to.equal(Outcome.FAIL_REVOKED);
      // …the investigation ends, the key is reinstated, and the very same signature passes.
      await registry.connect(ownerA).setAttestorStatus(APP_A, inspector.address, AttestorStatus.ACTIVE, "cleared");
      res = await verify(f, consumer, claim, [during, other]);
      expect(res.outcome).to.equal(Outcome.PASS);

      // Same before admission: a signature made by a key nobody had vetted yet counts afterwards.
      const fresh = ethers.Wallet.createRandom();
      const claim2 = makeClaim({ subject: id("signed before admission"), factHash: id("fact.early") });
      const early = await attest(gate, fresh, claim2, ROLE_INSPECTOR);
      const other2 = await attest(gate, carrier, claim2, ROLE_CARRIER);
      await time.increase(600);
      await registry.connect(ownerA).admitAttestor(APP_A, fresh.address, ORG_4, [ROLE_INSPECTOR]);
      const info = await registry.getAttestor(APP_A, fresh.address);
      expect(BigInt(early.issuedAt)).to.be.lessThan(info.admittedAt);
      res = await verify(f, consumer, claim2, [early, other2]);
      expect(res.outcome).to.equal(Outcome.PASS);
    });
  });

  describe("schema validation", function () {
    it("INFORMATIONAL: setSchema accepts schemas that can never pass (minAttestations above the gate's 16, a zero role) and a schema can never be corrected", async function () {
      const f = await loadFixture(deployWithApps);
      const { registry, gate, ownerA, consumer } = f;

      const S17 = id("schema.seventeen");
      await registry.connect(ownerA).setSchema(APP_A, S17, schema({ minAttestations: 17 }));
      const claim = makeClaim({ schemaId: S17 });
      const junk = (n) => Array.from({ length: n }, (_, i) => ({
        attestor: ethers.Wallet.createRandom().address, role: ROLE_INSPECTOR, issuedAt: 0, expiresAt: 0, signature: "0x",
      }));
      const res = await gate.connect(consumer).verify.staticCall(claim, junk(16));
      expect(res.reason).to.equal("E_INSUFFICIENT_ATTESTATIONS"); // 16 is the most the gate takes
      await expect(gate.connect(consumer).verify(claim, junk(17))).to.be.revertedWithCustomError(gate, "TooManyAttestations");
      await expect(registry.connect(ownerA).setSchema(APP_A, S17, schema())).to.be.revertedWithCustomError(registry, "SchemaExists");

      // A required role of zero: no attestor can hold it (admitAttestor refuses a zero role).
      const SZ = id("schema.zero.role");
      await registry.connect(ownerA).setSchema(APP_A, SZ, schema({ requiredRoles: [ethers.ZeroHash], minAttestations: 1 }));
      await expect(
        registry.connect(ownerA).admitAttestor(APP_A, ethers.Wallet.createRandom().address, ORG_4, [ethers.ZeroHash])
      ).to.be.revertedWithCustomError(registry, "ZeroValue");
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
        await attest(gate2, f.inspector, claim, ROLE_INSPECTOR),
        await attest(gate2, f.carrier, claim, ROLE_CARRIER),
      ];
      await expect(gate2.connect(consumer).verify(claim, atts)).to.be.revertedWithCustomError(registry, "NotGate");
      await expect(registry.connect(stranger).recordPasses(APP_A, [inspector.address])).to.be.revertedWithCustomError(registry, "NotGate");
      await expect(ledger.connect(stranger).claim(id("k"), id("r"), APP_A)).to.be.revertedWithCustomError(ledger, "NotGate");
      expect(SCHEMA_ON_BOARD).to.equal(claim.schemaId);
    });
  });
});
