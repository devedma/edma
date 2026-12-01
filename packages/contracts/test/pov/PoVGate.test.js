const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const {
  id, Outcome, RecordStatus, AttestorStatus,
  APP_A, APP_B, ROLE_INSPECTOR, ROLE_CARRIER, ROLE_CUSTOMS, ORG_2, ORG_4,
  FACT_BOL, FACT_LOCAL, PURPOSE_ON_BOARD, PURPOSE_CUSTOMS,
  SCHEMA_ON_BOARD, SCHEMA_ON_BOARD_2, SCHEMA_CUSTOMS, SCHEMA_GLOBAL, MAX_AGE,
  ATTESTATION_TYPES, RECORD_VERSION, RECORD_TYPE, attestorsHashOf, offchainRecordHash,
  schema, makeClaim, domainOf, attest, deployWithApps,
} = require("./_fixture");

const ZERO32 = ethers.ZeroHash;
const coder = ethers.AbiCoder.defaultAbiCoder();

function keyOf(scope, factType, purpose, factHash) {
  return ethers.keccak256(coder.encode(["bytes32", "bytes32", "bytes32", "bytes32"], [scope, factType, purpose, factHash]));
}

async function counters(registry, appId, signer) {
  const a = await registry.getAttestor(appId, signer.address);
  return { pass: a.passCount, fail: a.failCount, reversal: a.reversalCount };
}

/// The standard two attestations (inspector + carrier) for a claim of application A.
async function standardAttestations(f, claim, opts = {}) {
  return [
    await attest(f.gate, f.inspector, claim, ROLE_INSPECTOR, opts),
    await attest(f.gate, f.carrier, claim, ROLE_CARRIER, opts),
  ];
}

/// Asserts a failed verification: exact outcome and reason, ClaimFailed emitted, the
/// transaction did not revert, and nothing was written (no record, no ledger claim).
async function expectFail(f, claim, atts, outcome, reason, consumer = f.consumer) {
  const { gate, ledger } = f;
  const recordsBefore = await gate.recordCount();
  const claimsBefore = await ledger.claimCount();
  const subjectRecordBefore = await gate.recordOf(claim.appId, claim.subject);

  const res = await gate.connect(consumer).verify.staticCall(claim, atts);
  expect(res.outcome).to.equal(outcome);
  expect(res.reason).to.equal(reason);
  expect(res.recordId).to.equal(ZERO32);

  const tx = await gate.connect(consumer).verify(claim, atts);
  const receipt = await tx.wait();
  expect(receipt.status).to.equal(1);
  await expect(tx).to.emit(gate, "ClaimFailed")
    .withArgs(claim.appId, claim.subject, claim.schemaId, outcome, reason);
  await expect(tx).to.not.emit(gate, "ClaimPassed");
  await expect(tx).to.not.emit(ledger, "FactClaimed");

  expect(await gate.recordCount()).to.equal(recordsBefore);
  expect(await ledger.claimCount()).to.equal(claimsBefore);
  expect(await gate.recordOf(claim.appId, claim.subject)).to.equal(subjectRecordBefore);
  return res;
}

/// Asserts a PASS and returns the record id.
async function expectPass(f, claim, atts, consumer = f.consumer) {
  const { gate } = f;
  const res = await gate.connect(consumer).verify.staticCall(claim, atts);
  expect(res.outcome, `expected PASS, got reason ${res.reason}`).to.equal(Outcome.PASS);
  expect(res.reason).to.equal("PASS");
  const tx = await gate.connect(consumer).verify(claim, atts);
  await expect(tx).to.emit(gate, "ClaimPassed");
  const recordId = await gate.recordOf(claim.appId, claim.subject);
  expect(recordId).to.not.equal(ZERO32);
  expect(await gate.isValid(recordId)).to.equal(true);
  return recordId;
}

describe("PoVGate", function () {
  describe("deployment", function () {
    it("has immutable registry and ledger and is wired as their gate", async function () {
      const f = await loadFixture(deployWithApps);
      expect(await f.gate.registry()).to.equal(await f.registry.getAddress());
      expect(await f.gate.ledger()).to.equal(await f.ledger.getAddress());
      expect(await f.registry.gate()).to.equal(await f.gate.getAddress());
      expect(await f.ledger.gate()).to.equal(await f.gate.getAddress());
      expect(await f.gate.recordCount()).to.equal(0);
      expect(await f.gate.MAX_ATTESTATIONS()).to.equal(16);
    });

    it("rejects zero addresses", async function () {
      const f = await loadFixture(deployWithApps);
      const Gate = await ethers.getContractFactory("PoVGate");
      await expect(Gate.deploy(ethers.ZeroAddress, await f.ledger.getAddress()))
        .to.be.revertedWithCustomError(Gate, "ZeroAddress");
      await expect(Gate.deploy(await f.registry.getAddress(), ethers.ZeroAddress))
        .to.be.revertedWithCustomError(Gate, "ZeroAddress");
    });

    it("exposes the EIP-712 domain separator and type hashes", async function () {
      const f = await loadFixture(deployWithApps);
      const domain = await domainOf(f.gate);
      expect(await f.gate.DOMAIN_SEPARATOR()).to.equal(ethers.TypedDataEncoder.hashDomain(domain));
      expect(await f.gate.ATTESTATION_TYPEHASH()).to.equal(
        ethers.id("Attestation(bytes32 appId,bytes32 subject,bytes32 schemaId,bytes32 povHash,bytes32 factHash,bytes32 role,address consumer,uint64 issuedAt,uint64 expiresAt)")
      );
      // written out here on purpose: this string is the cross-network format, version 1
      expect(await f.gate.RECORD_TYPEHASH()).to.equal(
        ethers.id("PoVRecord(uint8 version,uint256 chainId,address gate,bytes32 recordId,bytes32 appId,bytes32 subject,bytes32 schemaId,bytes32 povHash,bytes32 factHash,bytes32 uniquenessKey,bytes32 attestorsHash,address consumer,uint64 verifiedAt)")
      );
      expect(await f.gate.RECORD_TYPEHASH()).to.equal(ethers.id(RECORD_TYPE));
      expect(await f.gate.RECORD_VERSION()).to.equal(1);
    });

    it("starts unpaused, with the registry's guardian able to pause it", async function () {
      const f = await loadFixture(deployWithApps);
      expect(await f.gate.paused()).to.equal(false);
      expect(await f.registry.guardian()).to.equal(f.guardian.address);
    });
  });

  describe("happy path", function () {
    it("PASS writes a record with exactly the claimed fields", async function () {
      const f = await loadFixture(deployWithApps);
      const { gate, ledger, registry, consumer, inspector, carrier } = f;
      const claim = makeClaim();
      const atts = await standardAttestations(f, claim);

      const { chainId } = await ethers.provider.getNetwork();
      const expectedId = ethers.keccak256(coder.encode(
        ["uint256", "address", "bytes32", "bytes32", "uint256"],
        [chainId, await gate.getAddress(), claim.appId, claim.subject, 1]
      ));
      const expectedKey = keyOf(APP_A, FACT_LOCAL, PURPOSE_ON_BOARD, claim.factHash);

      const res = await gate.connect(consumer).verify.staticCall(claim, atts);
      expect(res.outcome).to.equal(Outcome.PASS);
      expect(res.recordId).to.equal(expectedId);
      expect(res.uniquenessKey).to.equal(expectedKey);
      expect(res.reason).to.equal("PASS");

      const tx = await gate.connect(consumer).verify(claim, atts);
      await expect(tx).to.emit(gate, "ClaimPassed")
        .withArgs(claim.appId, claim.subject, expectedId, claim.schemaId, claim.povHash, expectedKey, consumer.address);
      await expect(tx).to.emit(ledger, "FactClaimed").withArgs(expectedKey, expectedId, claim.appId);
      await expect(tx).to.not.emit(gate, "ClaimFailed");

      const rec = await gate.getRecord(expectedId);
      expect(rec.recordId).to.equal(expectedId);
      expect(rec.appId).to.equal(claim.appId);
      expect(rec.subject).to.equal(claim.subject);
      expect(rec.schemaId).to.equal(claim.schemaId);
      expect(rec.povHash).to.equal(claim.povHash);
      expect(rec.factHash).to.equal(claim.factHash);
      expect(rec.uniquenessKey).to.equal(expectedKey);
      expect(rec.attestorsHash).to.equal(
        attestorsHashOf([inspector.address, carrier.address], [ROLE_INSPECTOR, ROLE_CARRIER])
      );
      expect(rec.consumer).to.equal(consumer.address);
      expect(rec.verifiedAt).to.equal(await time.latest());
      expect(rec.status).to.equal(RecordStatus.VALID);
      // exactly these eleven fields, in this order (the cross-network message relies on it)
      expect(rec.toObject()).to.have.keys([
        "recordId", "appId", "subject", "schemaId", "povHash", "factHash", "uniquenessKey", "attestorsHash",
        "consumer", "verifiedAt", "status",
      ]);
      expect(Object.keys(rec.toObject())).to.deep.equal([
        "recordId", "appId", "subject", "schemaId", "povHash", "factHash", "uniquenessKey", "attestorsHash",
        "consumer", "verifiedAt", "status",
      ]);

      expect(await gate.recordOf(claim.appId, claim.subject)).to.equal(expectedId);
      expect(await gate.recordOf(APP_B, claim.subject)).to.equal(ZERO32);
      expect(await gate.isValid(expectedId)).to.equal(true);
      expect(await gate.recordCount()).to.equal(1);

      const [attestors, roles] = await gate.getRecordAttestors(expectedId);
      expect([...attestors]).to.deep.equal([inspector.address, carrier.address]);
      expect([...roles]).to.deep.equal([ROLE_INSPECTOR, ROLE_CARRIER]);

      expect(await ledger.isClaimed(expectedKey)).to.equal(true);
      expect(await ledger.claimedBy(expectedKey)).to.equal(expectedId);
      expect(await ledger.claimCount()).to.equal(1);

      expect(await counters(registry, APP_A, inspector)).to.deep.equal({ pass: 1n, fail: 0n, reversal: 0n });
      expect(await counters(registry, APP_A, carrier)).to.deep.equal({ pass: 1n, fail: 0n, reversal: 0n });
    });

    it("the order of attestations does not matter", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim();
      const [a, b] = await standardAttestations(f, claim);
      const recordId = await expectPass(f, claim, [b, a]);
      const [attestors, roles] = await f.gate.getRecordAttestors(recordId);
      expect([...attestors]).to.deep.equal([f.carrier.address, f.inspector.address]);
      expect([...roles]).to.deep.equal([ROLE_CARRIER, ROLE_INSPECTOR]);
      // … for the verdict. The record commits to the order that was submitted.
      const rec = await f.gate.getRecord(recordId);
      expect(rec.attestorsHash).to.equal(attestorsHashOf([f.carrier.address, f.inspector.address], [ROLE_CARRIER, ROLE_INSPECTOR]));
      expect(rec.attestorsHash).to.not.equal(attestorsHashOf([f.inspector.address, f.carrier.address], [ROLE_INSPECTOR, ROLE_CARRIER]));
    });

    it("an extra attestation beyond the required roles is accepted and recorded", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim();
      const atts = [...(await standardAttestations(f, claim)), await attest(f.gate, f.both, claim, ROLE_INSPECTOR)];
      const recordId = await expectPass(f, claim, atts);
      const [attestors, roles] = await f.gate.getRecordAttestors(recordId);
      expect(attestors.length).to.equal(3);
      expect([...attestors]).to.deep.equal([f.inspector.address, f.carrier.address, f.both.address]);
      expect([...roles]).to.deep.equal([ROLE_INSPECTOR, ROLE_CARRIER, ROLE_INSPECTOR]);
      expect((await f.gate.getRecord(recordId)).attestorsHash).to.equal(attestorsHashOf([...attestors], [...roles]));
      expect((await counters(f.registry, APP_A, f.both)).pass).to.equal(1n);
    });

    it("a record with the maximum of 16 attestations stores and commits to all of them", async function () {
      const f = await loadFixture(deployWithApps);
      const S16 = id("schema.sixteen");
      const role = id("WITNESS");
      const wallets = Array.from({ length: 16 }, () => ethers.Wallet.createRandom());
      await f.registry.connect(f.ownerA).setSchema(
        APP_A, S16, schema({ requiredRoles: [role], minAttestations: 16, purpose: id("SIXTEEN") })
      );
      for (const [i, w] of wallets.entries()) {
        await f.registry.connect(f.ownerA).admitAttestor(APP_A, w.address, id("org.witness." + i), [role]);
      }
      const claim = makeClaim({ schemaId: S16 });
      const atts = [];
      for (const w of wallets) atts.push(await attest(f.gate, w, claim, role));
      const recordId = await expectPass(f, claim, atts);

      const [attestors, roles] = await f.gate.getRecordAttestors(recordId);
      expect([...attestors]).to.deep.equal(wallets.map((w) => w.address));
      expect([...roles]).to.deep.equal(Array(16).fill(role));
      expect((await f.gate.getRecord(recordId)).attestorsHash).to.equal(attestorsHashOf([...attestors], [...roles]));
      for (const w of wallets) expect((await f.registry.getAttestor(APP_A, w.address)).passCount).to.equal(1n);

      // revocation reaches every one of them
      await f.gate.connect(f.ownerA).revoke(recordId, "x");
      for (const w of wallets) expect((await f.registry.getAttestor(APP_A, w.address)).reversalCount).to.equal(1n);
    });

    it("record ids are distinct for successive records", async function () {
      const f = await loadFixture(deployWithApps);
      const c1 = makeClaim();
      const c2 = makeClaim({ subject: id("subject.2"), factHash: id("fact.2") });
      const r1 = await expectPass(f, c1, await standardAttestations(f, c1));
      const r2 = await expectPass(f, c2, await standardAttestations(f, c2));
      expect(r1).to.not.equal(r2);
      expect(await f.gate.recordCount()).to.equal(2);
    });

    it("a consumer contract verifies and acts in a single transaction; the record names it", async function () {
      const f = await loadFixture(deployWithApps);
      const mock = await (await ethers.getContractFactory("PoVConsumerMock")).deploy(await f.gate.getAddress());
      await f.registry.connect(f.ownerA).setConsumer(APP_A, await mock.getAddress(), true);
      const claim = makeClaim();
      // signed for the consumer contract: it is the one that calls the gate
      const atts = await standardAttestations(f, claim, { consumer: mock });

      // anyone may submit through the consumer
      await expect(mock.connect(f.stranger).submit(claim, atts)).to.emit(mock, "Verified");
      const recordId = await f.gate.recordOf(claim.appId, claim.subject);
      expect(await mock.lastOutcome()).to.equal(Outcome.PASS);
      expect(await mock.lastRecordId()).to.equal(recordId);
      expect(await mock.lastReason()).to.equal("PASS");
      expect(await mock.actedCount()).to.equal(1);
      expect((await f.gate.getRecord(recordId)).consumer).to.equal(await mock.getAddress());

      // a failure reaches the consumer as a verdict, not a revert
      await mock.connect(f.stranger).submit(claim, atts);
      expect(await mock.lastOutcome()).to.equal(Outcome.FAIL_DUPLICATE);
      expect(await mock.lastReason()).to.equal("E_SUBJECT_ALREADY_VERIFIED");
      expect(await mock.lastRecordId()).to.equal(ZERO32);
      expect(await mock.actedCount()).to.equal(1);
    });
  });

  describe("caller errors (revert, not a verdict)", function () {
    it("a non-consumer calling verify reverts", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim();
      const atts = await standardAttestations(f, claim);
      for (const s of [f.stranger, f.ownerA, f.admin, f.inspector]) {
        await expect(f.gate.connect(s).verify(claim, atts))
          .to.be.revertedWithCustomError(f.gate, "NotConsumer").withArgs(APP_A, s.address);
      }
      expect(await f.gate.recordCount()).to.equal(0);
    });

    it("a consumer of application A cannot verify a claim whose appId is application B", async function () {
      const f = await loadFixture(deployWithApps);
      // a perfectly valid claim for application B, signed by B's attestors
      const claim = makeClaim({ appId: APP_B });
      const atts = [
        await attest(f.gate, f.bInspector, claim, ROLE_INSPECTOR),
        await attest(f.gate, f.bCarrier, claim, ROLE_CARRIER),
      ];
      await expect(f.gate.connect(f.consumer).verify(claim, atts))
        .to.be.revertedWithCustomError(f.gate, "NotConsumer").withArgs(APP_B, f.consumer.address);
      expect(await f.gate.recordOf(APP_B, claim.subject)).to.equal(ZERO32);
      // B's own consumer can
      await expectPass(f, claim, atts, f.consumerB);
    });

    it("a removed consumer can no longer verify", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim();
      const atts = await standardAttestations(f, claim);
      await f.registry.connect(f.ownerA).setConsumer(APP_A, f.consumer.address, false);
      await expect(f.gate.connect(f.consumer).verify(claim, atts))
        .to.be.revertedWithCustomError(f.gate, "NotConsumer");
    });

    it("verify reverts while the application is deactivated, and works again after reactivation", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim();
      const atts = await standardAttestations(f, claim);
      await f.registry.connect(f.admin).setApplicationActive(APP_A, false);
      await expect(f.gate.connect(f.consumer).verify(claim, atts))
        .to.be.revertedWithCustomError(f.gate, "NotConsumer");
      await f.registry.connect(f.admin).setApplicationActive(APP_A, true);
      await expectPass(f, claim, atts);
    });

    it("verify reverts for an unknown application", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim({ appId: id("app.unknown") });
      await expect(f.gate.connect(f.consumer).verify(claim, []))
        .to.be.revertedWithCustomError(f.gate, "NotConsumer");
    });

    it("more than 16 attestations reverts; 16 is evaluated", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim();
      const [a, b] = await standardAttestations(f, claim);
      const seventeen = Array(17).fill(a);
      await expect(f.gate.connect(f.consumer).verify(claim, seventeen))
        .to.be.revertedWithCustomError(f.gate, "TooManyAttestations").withArgs(17, 16);
      // 16 entries are processed: the repeated attestor is a verdict, not a revert
      const sixteen = [a, b, ...Array(14).fill(a)];
      await expectFail(f, claim, sixteen, Outcome.FAIL_CONFLICT, "E_DUPLICATE_ATTESTOR");
    });
  });

  describe("verify checks, one by one", function () {
    it("1. unknown schema → FAIL_INCOMPLETE / E_SCHEMA_NOT_FOUND", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim({ schemaId: id("schema.unknown") });
      const res = await expectFail(f, claim, await standardAttestations(f, claim), Outcome.FAIL_INCOMPLETE, "E_SCHEMA_NOT_FOUND");
      expect(res.uniquenessKey).to.equal(ZERO32);
    });

    it("1. deactivated schema → FAIL_INCOMPLETE / E_SCHEMA_NOT_FOUND", async function () {
      const f = await loadFixture(deployWithApps);
      await f.registry.connect(f.ownerA).deactivateSchema(APP_A, SCHEMA_ON_BOARD);
      const claim = makeClaim();
      await expectFail(f, claim, await standardAttestations(f, claim), Outcome.FAIL_INCOMPLETE, "E_SCHEMA_NOT_FOUND");
    });

    it("1. deactivation is final: the claim keeps failing, the id cannot be reused, and a new schema id is needed", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim();
      // attestations signed while the schema was still active
      const atts = await standardAttestations(f, claim);
      await f.registry.connect(f.ownerA).deactivateSchema(APP_A, SCHEMA_ON_BOARD);
      const res = await expectFail(f, claim, atts, Outcome.FAIL_INCOMPLETE, "E_SCHEMA_NOT_FOUND");
      expect(res.uniquenessKey).to.equal(ZERO32);

      // The owner cannot bring the id back, neither with the same content nor with weaker content
      // (attestors signed the schema id, not its content).
      await expect(f.registry.connect(f.ownerA).setSchema(APP_A, SCHEMA_ON_BOARD, schema()))
        .to.be.revertedWithCustomError(f.registry, "SchemaExists");
      await expect(f.registry.connect(f.ownerA).setSchema(APP_A, SCHEMA_ON_BOARD, schema({ requiredRoles: [ROLE_INSPECTOR], minAttestations: 1 })))
        .to.be.revertedWithCustomError(f.registry, "SchemaExists");
      await expect(f.registry.connect(f.ownerA).deactivateSchema(APP_A, SCHEMA_ON_BOARD))
        .to.be.revertedWithCustomError(f.registry, "SchemaNotActive");

      // still failing, with the old attestations and with fresh ones; nobody is blamed for it
      await expectFail(f, claim, atts, Outcome.FAIL_INCOMPLETE, "E_SCHEMA_NOT_FOUND");
      await expectFail(f, claim, await standardAttestations(f, claim), Outcome.FAIL_INCOMPLETE, "E_SCHEMA_NOT_FOUND");
      expect((await counters(f.registry, APP_A, f.inspector)).fail).to.equal(0n);
      expect((await counters(f.registry, APP_A, f.carrier)).fail).to.equal(0n);

      // A new schema id with the same content works, but only with attestations signed for
      // that id: the ones signed for the deactivated id do not carry over.
      const NEXT = id("schema.on_board.v2");
      await f.registry.connect(f.ownerA).setSchema(APP_A, NEXT, schema());
      const next = makeClaim({ schemaId: NEXT });
      await expectFail(f, next, atts, Outcome.FAIL_SIG, "E_SIG_INVALID");
      await expectPass(f, next, await standardAttestations(f, next));
    });

    it("1. deactivating a schema does not touch records already made under it", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim();
      const recordId = await expectPass(f, claim, await standardAttestations(f, claim));
      await f.registry.connect(f.ownerA).deactivateSchema(APP_A, SCHEMA_ON_BOARD);
      expect(await f.gate.isValid(recordId)).to.equal(true);
      expect(await f.gate.recordOf(APP_A, claim.subject)).to.equal(recordId);
      // and no further record can be made under it
      const second = makeClaim({ subject: id("subject.2"), factHash: id("fact.2") });
      await expectFail(f, second, await standardAttestations(f, second), Outcome.FAIL_INCOMPLETE, "E_SCHEMA_NOT_FOUND");
    });

    it("1b. global schema whose application is no longer allowed for the fact type → FAIL_INCOMPLETE / E_FACT_TYPE_NOT_ALLOWED", async function () {
      const f = await loadFixture(deployWithApps);
      await f.registry.connect(f.admin).setFactTypeApplication(FACT_BOL, APP_A, false);
      const claim = makeClaim({ schemaId: SCHEMA_GLOBAL });
      const res = await expectFail(
        f, claim, await standardAttestations(f, claim), Outcome.FAIL_INCOMPLETE, "E_FACT_TYPE_NOT_ALLOWED"
      );
      // the schema is known, so the key the claim would have taken is reported
      expect(res.uniquenessKey).to.equal(keyOf(ZERO32, FACT_BOL, PURPOSE_ON_BOARD, claim.factHash));
      expect(await f.ledger.isClaimed(res.uniquenessKey)).to.equal(false);
      // nobody's fault: no attestor counter moves
      expect(await counters(f.registry, APP_A, f.inspector)).to.deep.equal({ pass: 0n, fail: 0n, reversal: 0n });
      expect(await counters(f.registry, APP_A, f.carrier)).to.deep.equal({ pass: 0n, fail: 0n, reversal: 0n });
    });

    it("1b. it is a verdict, not a revert, and it precedes every attestation check", async function () {
      const f = await loadFixture(deployWithApps);
      await f.registry.connect(f.admin).setFactTypeApplication(FACT_BOL, APP_A, false);
      const claim = makeClaim({ schemaId: SCHEMA_GLOBAL });
      const badSig = { ...(await attest(f.gate, f.carrier, claim, ROLE_CARRIER)), signature: "0x" };
      // no attestations at all (check 2 would fail), and a broken signature (check 3a would fail)
      await expectFail(f, claim, [], Outcome.FAIL_INCOMPLETE, "E_FACT_TYPE_NOT_ALLOWED");
      await expectFail(f, claim, [badSig, badSig], Outcome.FAIL_INCOMPLETE, "E_FACT_TYPE_NOT_ALLOWED");
      // check 1 still comes first: a deactivated or unknown schema is reported as such
      await f.registry.connect(f.ownerA).deactivateSchema(APP_A, SCHEMA_GLOBAL);
      await expectFail(f, claim, [], Outcome.FAIL_INCOMPLETE, "E_SCHEMA_NOT_FOUND");
      const unknown = makeClaim({ schemaId: id("schema.unknown") });
      await expectFail(f, unknown, [], Outcome.FAIL_INCOMPLETE, "E_SCHEMA_NOT_FOUND");
    });

    it("1. a schema that exists only in another application → E_SCHEMA_NOT_FOUND", async function () {
      const f = await loadFixture(deployWithApps);
      const onlyInA = makeClaim({ appId: APP_B, schemaId: SCHEMA_CUSTOMS });
      await expectFail(f, onlyInA, [], Outcome.FAIL_INCOMPLETE, "E_SCHEMA_NOT_FOUND", f.consumerB);
    });

    it("2. too few attestations → FAIL_INCOMPLETE / E_INSUFFICIENT_ATTESTATIONS", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim();
      const [a] = await standardAttestations(f, claim);
      await expectFail(f, claim, [a], Outcome.FAIL_INCOMPLETE, "E_INSUFFICIENT_ATTESTATIONS");
      await expectFail(f, claim, [], Outcome.FAIL_INCOMPLETE, "E_INSUFFICIENT_ATTESTATIONS");
    });

    it("2. minAttestations above the number of required roles is enforced", async function () {
      const f = await loadFixture(deployWithApps);
      // a schema cannot be changed, so the stricter rule lives under its own schema id
      const S3 = id("schema.on_board.min3");
      await f.registry.connect(f.ownerA).setSchema(APP_A, S3, schema({ minAttestations: 3 }));
      const claim = makeClaim({ schemaId: S3 });
      const atts = await standardAttestations(f, claim);
      await expectFail(f, claim, atts, Outcome.FAIL_INCOMPLETE, "E_INSUFFICIENT_ATTESTATIONS");
      await expectPass(f, claim, [...atts, await attest(f.gate, f.both, claim, ROLE_CARRIER)]);
    });

    it("3a. signature by someone else → FAIL_SIG / E_SIG_INVALID", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim();
      const atts = await standardAttestations(f, claim);
      const forged = await attest(f.gate, f.stranger, claim, ROLE_CARRIER);
      atts[1] = { ...forged, attestor: f.carrier.address };
      await expectFail(f, claim, atts, Outcome.FAIL_SIG, "E_SIG_INVALID");
      expect((await counters(f.registry, APP_A, f.carrier)).fail).to.equal(0n);
      expect((await counters(f.registry, APP_A, f.inspector)).fail).to.equal(0n);
    });

    it("3a. malformed signatures are a failure, not a revert", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim();
      const atts = await standardAttestations(f, claim);
      const good = atts[1].signature;
      const sig = ethers.Signature.from(good);
      const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
      const highS = ethers.concat([sig.r, ethers.toBeHex(N - BigInt(sig.s), 32), sig.v === 27 ? "0x1c" : "0x1b"]);
      const malformed = [
        "0x",                                     // empty
        "0x1234",                                 // too short
        good + "00",                              // too long
        ethers.concat([sig.r, sig.s, "0x1d"]),    // invalid v
        ethers.zeroPadValue("0x00", 65),          // all zero (recovers to address(0))
        highS,                                    // malleable twin (high s)
        sig.compactSerialized,                    // 64-byte compact form is not accepted
      ];
      for (const signature of malformed) {
        const bad = [atts[0], { ...atts[1], signature }];
        await expectFail(f, claim, bad, Outcome.FAIL_SIG, "E_SIG_INVALID");
      }
      // the untouched pair still passes
      await expectPass(f, claim, atts);
    });

    it("3a. zero attestor address with a garbage signature → E_SIG_INVALID", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim();
      const atts = await standardAttestations(f, claim);
      atts[1] = { ...atts[1], attestor: ethers.ZeroAddress, signature: ethers.zeroPadValue("0x00", 65) };
      await expectFail(f, claim, atts, Outcome.FAIL_SIG, "E_SIG_INVALID");
    });

    it("3b. signer not admitted for this application → FAIL_SIG / E_ATTESTOR_UNKNOWN", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim();
      const atts = [
        await attest(f.gate, f.inspector, claim, ROLE_INSPECTOR),
        await attest(f.gate, f.outsider, claim, ROLE_CARRIER),
      ];
      await expectFail(f, claim, atts, Outcome.FAIL_SIG, "E_ATTESTOR_UNKNOWN");
    });

    it("3b. scoped trust: attestors of application B cannot satisfy a schema of application A", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim(); // application A
      const atts = [
        await attest(f.gate, f.bInspector, claim, ROLE_INSPECTOR),
        await attest(f.gate, f.bCarrier, claim, ROLE_CARRIER),
      ];
      await expectFail(f, claim, atts, Outcome.FAIL_SIG, "E_ATTESTOR_UNKNOWN");
      // nothing is written against the key in application B either
      expect((await counters(f.registry, APP_B, f.bInspector)).fail).to.equal(0n);
    });

    it("3c. attestor suspended by the application → FAIL_REVOKED / E_ATTESTOR_NOT_ACTIVE (+1 fail)", async function () {
      const f = await loadFixture(deployWithApps);
      await f.registry.connect(f.ownerA).setAttestorStatus(APP_A, f.carrier.address, AttestorStatus.SUSPENDED, "review");
      const claim = makeClaim();
      const atts = await standardAttestations(f, claim);
      await expectFail(f, claim, atts, Outcome.FAIL_REVOKED, "E_ATTESTOR_NOT_ACTIVE");
      expect(await counters(f.registry, APP_A, f.carrier)).to.deep.equal({ pass: 0n, fail: 1n, reversal: 0n });
      expect((await counters(f.registry, APP_A, f.inspector)).fail).to.equal(0n);
      // There is no reinstatement (round 2, L-1): the organisation comes back with a NEW key.
      await expect(f.registry.connect(f.ownerA).setAttestorStatus(APP_A, f.carrier.address, AttestorStatus.ACTIVE, "ok"))
        .to.be.revertedWithCustomError(f.registry, "ReinstatementNotAllowed");
      await f.registry.connect(f.ownerA).admitAttestor(APP_A, f.outsider.address, ORG_2, [ROLE_CARRIER]);
      await expectPass(f, claim, [atts[0], await attest(f.gate, f.outsider, claim, ROLE_CARRIER)]);
    });

    it("3c. attestor revoked by the application → FAIL_REVOKED / E_ATTESTOR_NOT_ACTIVE", async function () {
      const f = await loadFixture(deployWithApps);
      await f.registry.connect(f.ownerA).setAttestorStatus(APP_A, f.inspector.address, AttestorStatus.REVOKED, "fraud");
      const claim = makeClaim();
      await expectFail(f, claim, await standardAttestations(f, claim), Outcome.FAIL_REVOKED, "E_ATTESTOR_NOT_ACTIVE");
      expect((await counters(f.registry, APP_A, f.inspector)).fail).to.equal(1n);
    });

    it("3c. attestor suspended network-wide → FAIL_REVOKED / E_ATTESTOR_NOT_ACTIVE", async function () {
      const f = await loadFixture(deployWithApps);
      await f.registry.connect(f.admin).setNetworkSuspended(f.inspector.address, true, "fraud");
      const claim = makeClaim();
      const atts = await standardAttestations(f, claim);
      await expectFail(f, claim, atts, Outcome.FAIL_REVOKED, "E_ATTESTOR_NOT_ACTIVE");
      expect((await counters(f.registry, APP_A, f.inspector)).fail).to.equal(1n);
      await f.registry.connect(f.admin).setNetworkSuspended(f.inspector.address, false, "cleared");
      await expectPass(f, claim, await standardAttestations(f, claim));
    });

    it("3d. attestor signs as a role it does not hold → FAIL_SIG / E_ROLE_NOT_ASSIGNED (+1 fail)", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim();
      const atts = [
        await attest(f.gate, f.inspector, claim, ROLE_CARRIER), // inspector holds only INSPECTOR
        await attest(f.gate, f.carrier, claim, ROLE_CARRIER),
      ];
      await expectFail(f, claim, atts, Outcome.FAIL_SIG, "E_ROLE_NOT_ASSIGNED");
      expect((await counters(f.registry, APP_A, f.inspector)).fail).to.equal(1n);
    });

    it("3d. a role held in application B does not count in application A", async function () {
      const f = await loadFixture(deployWithApps);
      // the inspector key is admitted in B as CUSTOMS_BROKER
      await f.registry.connect(f.ownerB).admitAttestor(APP_B, f.inspector.address, ORG_4, [ROLE_CUSTOMS]);
      // a schema of application A (under a new id: schemas cannot be changed) that requires CUSTOMS_BROKER
      const S_CUSTOMS_ROLE = id("schema.on_board.customs_role");
      await f.registry.connect(f.ownerA).setSchema(APP_A, S_CUSTOMS_ROLE, schema({ requiredRoles: [ROLE_CUSTOMS, ROLE_CARRIER] }));
      expect(await f.registry.hasRole(APP_B, f.inspector.address, ROLE_CUSTOMS)).to.equal(true);
      expect(await f.registry.hasRole(APP_A, f.inspector.address, ROLE_CUSTOMS)).to.equal(false);
      const claim = makeClaim({ schemaId: S_CUSTOMS_ROLE });
      const atts = [
        await attest(f.gate, f.inspector, claim, ROLE_CUSTOMS),
        await attest(f.gate, f.carrier, claim, ROLE_CARRIER),
      ];
      await expectFail(f, claim, atts, Outcome.FAIL_SIG, "E_ROLE_NOT_ASSIGNED");
    });

    it("3e. issuedAt in the future → FAIL_STALE / E_NOT_YET_VALID (+1 fail)", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim();
      const now = await time.latest();
      const atts = [
        await attest(f.gate, f.inspector, claim, ROLE_INSPECTOR),
        await attest(f.gate, f.carrier, claim, ROLE_CARRIER, { issuedAt: now + 1000, expiresAt: now + 5000 }),
      ];
      await expectFail(f, claim, atts, Outcome.FAIL_STALE, "E_NOT_YET_VALID");
      expect((await counters(f.registry, APP_A, f.carrier)).fail).to.equal(1n);
      expect((await counters(f.registry, APP_A, f.inspector)).fail).to.equal(0n);
    });

    it("3e. boundary: valid exactly at issuedAt, not one second before", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim();
      const issuedAt = (await time.latest()) + 100;
      const atts = await standardAttestations(f, claim, { issuedAt, expiresAt: issuedAt + 1000 });
      await time.setNextBlockTimestamp(issuedAt - 1);
      await expect(f.gate.connect(f.consumer).verify(claim, atts))
        .to.emit(f.gate, "ClaimFailed").withArgs(APP_A, claim.subject, claim.schemaId, Outcome.FAIL_STALE, "E_NOT_YET_VALID");
      await time.setNextBlockTimestamp(issuedAt);
      await expect(f.gate.connect(f.consumer).verify(claim, atts)).to.emit(f.gate, "ClaimPassed");
    });

    it("3f. expired attestation → FAIL_STALE / E_EXPIRED_ATTESTATION (+1 fail)", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim();
      const now = await time.latest();
      const atts = [
        await attest(f.gate, f.inspector, claim, ROLE_INSPECTOR, { issuedAt: now - 100, expiresAt: now - 1 }),
        await attest(f.gate, f.carrier, claim, ROLE_CARRIER),
      ];
      await expectFail(f, claim, atts, Outcome.FAIL_STALE, "E_EXPIRED_ATTESTATION");
      expect((await counters(f.registry, APP_A, f.inspector)).fail).to.equal(1n);
    });

    it("3f. boundary: valid exactly at expiresAt, expired one second later", async function () {
      const f = await loadFixture(deployWithApps);
      const c1 = makeClaim();
      const c2 = makeClaim({ subject: id("subject.2"), factHash: id("fact.2") });
      const now = await time.latest();
      const expiresAt = now + 100;
      const a1 = await standardAttestations(f, c1, { issuedAt: now, expiresAt });
      const a2 = await standardAttestations(f, c2, { issuedAt: now, expiresAt });
      await time.setNextBlockTimestamp(expiresAt);
      await expect(f.gate.connect(f.consumer).verify(c1, a1)).to.emit(f.gate, "ClaimPassed");
      await time.setNextBlockTimestamp(expiresAt + 1);
      await expect(f.gate.connect(f.consumer).verify(c2, a2))
        .to.emit(f.gate, "ClaimFailed").withArgs(APP_A, c2.subject, c2.schemaId, Outcome.FAIL_STALE, "E_EXPIRED_ATTESTATION");
    });

    it("3g. older than the schema allows → FAIL_STALE / E_STALE_ATTESTATION (+1 fail)", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim();
      const now = await time.latest();
      const atts = [
        await attest(f.gate, f.inspector, claim, ROLE_INSPECTOR),
        // still within its own expiry, but issued longer ago than maxAgeSeconds
        await attest(f.gate, f.carrier, claim, ROLE_CARRIER, { issuedAt: now - MAX_AGE - 100, expiresAt: now + 100000 }),
      ];
      await expectFail(f, claim, atts, Outcome.FAIL_STALE, "E_STALE_ATTESTATION");
      expect((await counters(f.registry, APP_A, f.carrier)).fail).to.equal(1n);
    });

    it("3g. boundary: fresh exactly at issuedAt + maxAgeSeconds, stale one second later", async function () {
      const f = await loadFixture(deployWithApps);
      const c1 = makeClaim();
      const c2 = makeClaim({ subject: id("subject.2"), factHash: id("fact.2") });
      const issuedAt = await time.latest();
      const opts = { issuedAt, expiresAt: issuedAt + 10 * MAX_AGE };
      const a1 = await standardAttestations(f, c1, opts);
      const a2 = await standardAttestations(f, c2, opts);
      await time.setNextBlockTimestamp(issuedAt + MAX_AGE);
      await expect(f.gate.connect(f.consumer).verify(c1, a1)).to.emit(f.gate, "ClaimPassed");
      await time.setNextBlockTimestamp(issuedAt + MAX_AGE + 1);
      await expect(f.gate.connect(f.consumer).verify(c2, a2))
        .to.emit(f.gate, "ClaimFailed").withArgs(APP_A, c2.subject, c2.schemaId, Outcome.FAIL_STALE, "E_STALE_ATTESTATION");
    });

    it("3g. issuedAt near the uint64 maximum does not overflow", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim();
      const max = (1n << 64n) - 1n;
      const atts = [
        await attest(f.gate, f.inspector, claim, ROLE_INSPECTOR, { issuedAt: max, expiresAt: max }),
        await attest(f.gate, f.carrier, claim, ROLE_CARRIER),
      ];
      await expectFail(f, claim, atts, Outcome.FAIL_STALE, "E_NOT_YET_VALID");
    });

    it("3h. the same attestor twice → FAIL_CONFLICT / E_DUPLICATE_ATTESTOR (no fail counted)", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim();
      // one key holding both roles tries to fill both seats
      const atts = [
        await attest(f.gate, f.both, claim, ROLE_INSPECTOR),
        await attest(f.gate, f.both, claim, ROLE_CARRIER),
      ];
      await expectFail(f, claim, atts, Outcome.FAIL_CONFLICT, "E_DUPLICATE_ATTESTOR");
      expect((await counters(f.registry, APP_A, f.both)).fail).to.equal(0n);
    });

    it("3h. the identical attestation repeated → E_DUPLICATE_ATTESTOR", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim();
      const a = await attest(f.gate, f.inspector, claim, ROLE_INSPECTOR);
      await expectFail(f, claim, [a, a], Outcome.FAIL_CONFLICT, "E_DUPLICATE_ATTESTOR");
    });

    it("3i. two attestors of the same organisation → FAIL_CONFLICT / E_SAME_ORG_DUPLICATE (no fail counted)", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim();
      const atts = [
        await attest(f.gate, f.inspector, claim, ROLE_INSPECTOR), // ORG_1
        await attest(f.gate, f.sameOrg, claim, ROLE_CARRIER),     // ORG_1
      ];
      await expectFail(f, claim, atts, Outcome.FAIL_CONFLICT, "E_SAME_ORG_DUPLICATE");
      expect((await counters(f.registry, APP_A, f.inspector)).fail).to.equal(0n);
      expect((await counters(f.registry, APP_A, f.sameOrg)).fail).to.equal(0n);
    });

    it("4. a required role not covered → FAIL_INCOMPLETE / E_QUORUM_MISSING", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim();
      // two valid attestations from different organisations, both as INSPECTOR: CARRIER is missing
      const atts = [
        await attest(f.gate, f.inspector, claim, ROLE_INSPECTOR),
        await attest(f.gate, f.both, claim, ROLE_INSPECTOR),
      ];
      await expectFail(f, claim, atts, Outcome.FAIL_INCOMPLETE, "E_QUORUM_MISSING");
      expect((await counters(f.registry, APP_A, f.inspector)).fail).to.equal(0n);
    });

    it("5. the subject already has a valid record → FAIL_DUPLICATE / E_SUBJECT_ALREADY_VERIFIED", async function () {
      const f = await loadFixture(deployWithApps);
      const c1 = makeClaim();
      const first = await expectPass(f, c1, await standardAttestations(f, c1));
      // same subject, a different fact and evidence
      const c2 = makeClaim({ factHash: id("fact.2"), povHash: id("evidence.2") });
      await expectFail(f, c2, await standardAttestations(f, c2), Outcome.FAIL_DUPLICATE, "E_SUBJECT_ALREADY_VERIFIED");
      expect(await f.gate.recordOf(APP_A, c1.subject)).to.equal(first);
      expect(await f.ledger.isClaimed(keyOf(APP_A, FACT_LOCAL, PURPOSE_ON_BOARD, c2.factHash))).to.equal(false);
    });

    it("5. replaying the very same claim and signatures → E_SUBJECT_ALREADY_VERIFIED, counters unchanged", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim();
      const atts = await standardAttestations(f, claim);
      await expectPass(f, claim, atts);
      await expectFail(f, claim, atts, Outcome.FAIL_DUPLICATE, "E_SUBJECT_ALREADY_VERIFIED");
      // a replay cannot inflate pass counters
      expect(await counters(f.registry, APP_A, f.inspector)).to.deep.equal({ pass: 1n, fail: 0n, reversal: 0n });
    });

    it("6. the fact is already claimed → FAIL_DUPLICATE / E_FACT_ALREADY_CLAIMED", async function () {
      const f = await loadFixture(deployWithApps);
      const c1 = makeClaim();
      await expectPass(f, c1, await standardAttestations(f, c1));
      const c2 = makeClaim({ subject: id("subject.2") }); // same fact, same schema, new subject
      const res = await expectFail(f, c2, await standardAttestations(f, c2), Outcome.FAIL_DUPLICATE, "E_FACT_ALREADY_CLAIMED");
      expect(res.uniquenessKey).to.equal(keyOf(APP_A, FACT_LOCAL, PURPOSE_ON_BOARD, c1.factHash));
    });

    it("order: the first failing check wins", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim();
      const now = await time.latest();
      const expired = await attest(f.gate, f.inspector, claim, ROLE_INSPECTOR, { issuedAt: now - 100, expiresAt: now - 1 });
      const badSig = { ...(await attest(f.gate, f.carrier, claim, ROLE_CARRIER)), signature: "0x" };

      // array order decides between attestations
      await expectFail(f, claim, [badSig, expired], Outcome.FAIL_SIG, "E_SIG_INVALID");
      expect((await counters(f.registry, APP_A, f.inspector)).fail).to.equal(0n);
      await expectFail(f, claim, [expired, badSig], Outcome.FAIL_STALE, "E_EXPIRED_ATTESTATION");
      expect((await counters(f.registry, APP_A, f.inspector)).fail).to.equal(1n);

      // check 2 precedes check 3
      await expectFail(f, claim, [badSig], Outcome.FAIL_INCOMPLETE, "E_INSUFFICIENT_ATTESTATIONS");

      // within one attestation: not-active (c) precedes role (d) and time (e–g). (A network
      // suspension: it can be lifted again, an application's suspension cannot.)
      await f.registry.connect(f.admin).setNetworkSuspended(f.inspector.address, true, "x");
      const wrongRoleExpired = await attest(f.gate, f.inspector, claim, ROLE_CARRIER, { issuedAt: now - 100, expiresAt: now - 1 });
      await expectFail(f, claim, [wrongRoleExpired, badSig], Outcome.FAIL_REVOKED, "E_ATTESTOR_NOT_ACTIVE");
      await f.registry.connect(f.admin).setNetworkSuspended(f.inspector.address, false, "x");
      await expectFail(f, claim, [wrongRoleExpired, badSig], Outcome.FAIL_SIG, "E_ROLE_NOT_ASSIGNED");

      // check 3 precedes checks 5 and 6
      const ok = await standardAttestations(f, claim);
      await expectPass(f, claim, ok);
      await expectFail(f, claim, [ok[0], badSig], Outcome.FAIL_SIG, "E_SIG_INVALID");
      // check 4 precedes check 5
      await expectFail(f, claim, [ok[0], await attest(f.gate, f.both, claim, ROLE_INSPECTOR)], Outcome.FAIL_INCOMPLETE, "E_QUORUM_MISSING");
      // check 5 precedes check 6 (same subject and same fact)
      await expectFail(f, claim, ok, Outcome.FAIL_DUPLICATE, "E_SUBJECT_ALREADY_VERIFIED");
    });
  });

  describe("signature binding (every signed field)", function () {
    // Application B is set up as a mirror of A (same schema ids, same attestor keys, and the
    // consumer registered in both) so that the only thing wrong after tampering is the signature.
    async function mirrored() {
      const f = await deployWithApps();
      await f.registry.connect(f.ownerB).setConsumer(APP_B, f.consumer.address, true);
      await f.registry.connect(f.ownerB).admitAttestor(APP_B, f.inspector.address, id("org.b1"), [ROLE_INSPECTOR, ROLE_CARRIER]);
      await f.registry.connect(f.ownerB).admitAttestor(APP_B, f.carrier.address, id("org.b2"), [ROLE_INSPECTOR, ROLE_CARRIER]);
      // in A, let both standard attestors hold both roles so a swapped role is otherwise acceptable
      await f.registry.connect(f.ownerA).admitAttestor(APP_A, f.outsider.address, ORG_4, [ROLE_INSPECTOR, ROLE_CARRIER]);
      return f;
    }

    const claimFields = {
      appId: APP_B,
      subject: id("subject.other"),
      schemaId: SCHEMA_ON_BOARD_2,
      povHash: id("evidence.other"),
      factHash: id("fact.other"),
    };

    for (const [field, value] of Object.entries(claimFields)) {
      it(`changing ${field} after signing → FAIL_SIG / E_SIG_INVALID`, async function () {
        const f = await loadFixture(mirrored);
        const signed = makeClaim();
        const atts = await standardAttestations(f, signed);
        const tampered = { ...signed, [field]: value };
        await expectFail(f, tampered, atts, Outcome.FAIL_SIG, "E_SIG_INVALID");
        expect(await f.gate.recordOf(tampered.appId, tampered.subject)).to.equal(ZERO32);
        // control: the claim as signed passes
        await expectPass(f, signed, atts);
      });
    }

    it("changing role after signing → FAIL_SIG / E_SIG_INVALID", async function () {
      const f = await loadFixture(mirrored);
      const claim = makeClaim();
      // `both` and `outsider` each hold INSPECTOR and CARRIER in A
      const a = await attest(f.gate, f.both, claim, ROLE_INSPECTOR);
      const b = await attest(f.gate, f.outsider, claim, ROLE_INSPECTOR);
      // the submitter relabels b as CARRIER to complete the quorum
      await expectFail(f, claim, [a, { ...b, role: ROLE_CARRIER }], Outcome.FAIL_SIG, "E_SIG_INVALID");
      // control: signed as CARRIER it passes
      await expectPass(f, claim, [a, await attest(f.gate, f.outsider, claim, ROLE_CARRIER)]);
    });

    it("changing issuedAt after signing → FAIL_SIG / E_SIG_INVALID", async function () {
      const f = await loadFixture(mirrored);
      const claim = makeClaim();
      const now = await time.latest();
      // a stale attestation whose issuedAt the submitter tries to refresh
      const stale = await attest(f.gate, f.carrier, claim, ROLE_CARRIER, { issuedAt: now - MAX_AGE - 100, expiresAt: now + 100000 });
      const fresh = await attest(f.gate, f.inspector, claim, ROLE_INSPECTOR);
      await expectFail(f, claim, [fresh, { ...stale, issuedAt: now }], Outcome.FAIL_SIG, "E_SIG_INVALID");
      await expectFail(f, claim, [fresh, { ...fresh, attestor: f.inspector.address, issuedAt: fresh.issuedAt - 1 }], Outcome.FAIL_SIG, "E_SIG_INVALID");
    });

    it("changing expiresAt after signing → FAIL_SIG / E_SIG_INVALID", async function () {
      const f = await loadFixture(mirrored);
      const claim = makeClaim();
      const now = await time.latest();
      // an expired attestation whose expiry the submitter tries to extend
      const expired = await attest(f.gate, f.carrier, claim, ROLE_CARRIER, { issuedAt: now - 100, expiresAt: now - 1 });
      const fresh = await attest(f.gate, f.inspector, claim, ROLE_INSPECTOR);
      await expectFail(f, claim, [fresh, { ...expired, expiresAt: now + 3600 }], Outcome.FAIL_SIG, "E_SIG_INVALID");
    });

    it("naming a different attestor than the signer → FAIL_SIG / E_SIG_INVALID", async function () {
      const f = await loadFixture(mirrored);
      const claim = makeClaim();
      const a = await attest(f.gate, f.inspector, claim, ROLE_INSPECTOR);
      const b = await attest(f.gate, f.outsider, claim, ROLE_CARRIER);
      await expectFail(f, claim, [a, { ...b, attestor: f.carrier.address }], Outcome.FAIL_SIG, "E_SIG_INVALID");
    });

    it("a signature made for another gate address fails", async function () {
      const f = await loadFixture(mirrored);
      const otherGate = await (await ethers.getContractFactory("PoVGate")).deploy(
        await f.registry.getAddress(), await f.ledger.getAddress()
      );
      const claim = makeClaim();
      const forOther = await standardAttestations(f, claim, { domain: { verifyingContract: await otherGate.getAddress() } });
      await expectFail(f, claim, forOther, Outcome.FAIL_SIG, "E_SIG_INVALID");
      // one wrong-domain signature among good ones is enough to fail
      const good = await standardAttestations(f, claim);
      await expectFail(f, claim, [good[0], forOther[1]], Outcome.FAIL_SIG, "E_SIG_INVALID");
      expect(await otherGate.DOMAIN_SEPARATOR()).to.not.equal(await f.gate.DOMAIN_SEPARATOR());
    });

    it("a signature made for another chain id fails", async function () {
      const f = await loadFixture(mirrored);
      const claim = makeClaim();
      const forOtherChain = await standardAttestations(f, claim, { domain: { chainId: 1 } });
      await expectFail(f, claim, forOtherChain, Outcome.FAIL_SIG, "E_SIG_INVALID");
    });

    it("a signature made under another domain name or version fails", async function () {
      const f = await loadFixture(mirrored);
      const claim = makeClaim();
      await expectFail(f, claim, await standardAttestations(f, claim, { domain: { name: "EDMA PoVGate" } }), Outcome.FAIL_SIG, "E_SIG_INVALID");
      await expectFail(f, claim, await standardAttestations(f, claim, { domain: { version: "2" } }), Outcome.FAIL_SIG, "E_SIG_INVALID");
    });

    it("a plain personal_sign over the digest is not accepted", async function () {
      const f = await loadFixture(mirrored);
      const claim = makeClaim();
      const atts = await standardAttestations(f, claim);
      const digest = await f.gate.attestationDigest(claim, ROLE_CARRIER, f.consumer.address, atts[1].issuedAt, atts[1].expiresAt);
      const signature = await f.carrier.signMessage(ethers.getBytes(digest));
      await expectFail(f, claim, [atts[0], { ...atts[1], signature }], Outcome.FAIL_SIG, "E_SIG_INVALID");
    });

    it("consumer binding: a claim signed for one consumer is FAIL_SIG / E_SIG_INVALID through another consumer of the same application", async function () {
      const f = await loadFixture(mirrored);
      await f.registry.connect(f.ownerA).setConsumer(APP_A, f.stranger.address, true);
      const claim = makeClaim();
      const atts = await standardAttestations(f, claim); // signed for f.consumer
      await expectFail(f, claim, atts, Outcome.FAIL_SIG, "E_SIG_INVALID", f.stranger);
      // a bad signature is nobody's failure: no counter moved
      expect((await counters(f.registry, APP_A, f.inspector)).fail).to.equal(0n);
      // one attestation for the right consumer does not carry the other
      const forStranger = await standardAttestations(f, claim, { consumer: f.stranger });
      await expectFail(f, claim, [forStranger[0], atts[1]], Outcome.FAIL_SIG, "E_SIG_INVALID", f.stranger);
      await expectFail(f, claim, [atts[0], forStranger[1]], Outcome.FAIL_SIG, "E_SIG_INVALID", f.consumer);
      // the intended consumer is not locked out by the attempt, and the record names it
      const recordId = await expectPass(f, claim, atts);
      expect((await f.gate.getRecord(recordId)).consumer).to.equal(f.consumer.address);
    });

    it("consumer binding: there is no wildcard (a signature for the zero address or for the gate serves nobody)", async function () {
      const f = await loadFixture(mirrored);
      const claim = makeClaim();
      for (const consumer of [ethers.ZeroAddress, await f.gate.getAddress(), f.ownerA.address]) {
        const atts = await standardAttestations(f, claim, { consumer });
        await expectFail(f, claim, atts, Outcome.FAIL_SIG, "E_SIG_INVALID");
      }
    });

    it("neutrality: for the consumer it was signed for, the verdict does not depend on who sends the transaction", async function () {
      const f = await loadFixture(mirrored);
      const mock = await (await ethers.getContractFactory("PoVConsumerMock")).deploy(await f.gate.getAddress());
      await f.registry.connect(f.ownerA).setConsumer(APP_A, await mock.getAddress(), true);
      const claim = makeClaim();
      const atts = await standardAttestations(f, claim, { consumer: mock });
      const viaStranger = await mock.connect(f.stranger).submit.staticCall(claim, atts);
      const viaOwner = await mock.connect(f.ownerB).submit.staticCall(claim, atts);
      expect(viaStranger.outcome).to.equal(Outcome.PASS);
      expect(viaOwner.outcome).to.equal(viaStranger.outcome);
      expect(viaOwner.uniquenessKey).to.equal(viaStranger.uniquenessKey);
      expect(viaOwner.recordId).to.equal(viaStranger.recordId);
    });
  });

  describe("one claim", function () {
    it("same fact + same purpose under a second subject → FAIL_DUPLICATE", async function () {
      const f = await loadFixture(deployWithApps);
      const c1 = makeClaim();
      const r1 = await expectPass(f, c1, await standardAttestations(f, c1));
      // a different schema id with the same fact type and purpose shares the key
      const c2 = makeClaim({ subject: id("subject.2"), schemaId: SCHEMA_ON_BOARD_2, povHash: id("evidence.2") });
      await expectFail(f, c2, await standardAttestations(f, c2), Outcome.FAIL_DUPLICATE, "E_FACT_ALREADY_CLAIMED");
      const key = keyOf(APP_A, FACT_LOCAL, PURPOSE_ON_BOARD, c1.factHash);
      expect(await f.ledger.claimedBy(key)).to.equal(r1);
    });

    it("same fact under a schema with a different purpose → PASS", async function () {
      const f = await loadFixture(deployWithApps);
      const c1 = makeClaim();
      const r1 = await expectPass(f, c1, await standardAttestations(f, c1));
      const c2 = makeClaim({ subject: id("subject.customs"), schemaId: SCHEMA_CUSTOMS });
      const r2 = await expectPass(f, c2, await standardAttestations(f, c2));
      expect((await f.gate.getRecord(r1)).uniquenessKey).to.equal(keyOf(APP_A, FACT_LOCAL, PURPOSE_ON_BOARD, c1.factHash));
      expect((await f.gate.getRecord(r2)).uniquenessKey).to.equal(keyOf(APP_A, FACT_LOCAL, PURPOSE_CUSTOMS, c1.factHash));
      expect(await f.ledger.claimCount()).to.equal(2);
      // but never the same purpose twice
      const c3 = makeClaim({ subject: id("subject.customs.2"), schemaId: SCHEMA_CUSTOMS });
      await expectFail(f, c3, await standardAttestations(f, c3), Outcome.FAIL_DUPLICATE, "E_FACT_ALREADY_CLAIMED");
    });

    it("global fact type shared across two applications → the second application gets FAIL_DUPLICATE", async function () {
      const f = await loadFixture(deployWithApps);
      const cA = makeClaim({ schemaId: SCHEMA_GLOBAL });
      const rA = await expectPass(f, cA, await standardAttestations(f, cA));
      const globalKey = keyOf(ZERO32, FACT_BOL, PURPOSE_ON_BOARD, cA.factHash);
      expect((await f.gate.getRecord(rA)).uniquenessKey).to.equal(globalKey);

      const cB = makeClaim({ appId: APP_B, schemaId: SCHEMA_GLOBAL, subject: id("subject.b") });
      const attsB = [
        await attest(f.gate, f.bInspector, cB, ROLE_INSPECTOR),
        await attest(f.gate, f.bCarrier, cB, ROLE_CARRIER),
      ];
      const res = await expectFail(f, cB, attsB, Outcome.FAIL_DUPLICATE, "E_FACT_ALREADY_CLAIMED", f.consumerB);
      expect(res.uniquenessKey).to.equal(globalKey);
      expect(await f.ledger.claimedBy(globalKey)).to.equal(rA);
    });

    it("an application that is not allowed for a fact type cannot share (or occupy) its facts: only a local claim, which does not collide", async function () {
      const f = await loadFixture(deployWithApps);
      await f.registry.connect(f.admin).setFactTypeApplication(FACT_BOL, APP_B, false);
      const S_B = id("schema.b.bol");
      await expect(f.registry.connect(f.ownerB).setSchema(APP_B, S_B, schema({ factType: FACT_BOL, globalFact: true })))
        .to.be.revertedWithCustomError(f.registry, "SchemaFactTypeNotAllowed");
      await f.registry.connect(f.ownerB).setSchema(APP_B, S_B, schema({ factType: FACT_BOL, globalFact: false }));

      // B claims the fact first, under its local schema...
      const cB = makeClaim({ appId: APP_B, schemaId: S_B, subject: id("subject.b") });
      const rB = await expectPass(f, cB, [
        await attest(f.gate, f.bInspector, cB, ROLE_INSPECTOR),
        await attest(f.gate, f.bCarrier, cB, ROLE_CARRIER),
      ], f.consumerB);
      expect((await f.gate.getRecord(rB)).uniquenessKey).to.equal(keyOf(APP_B, FACT_BOL, PURPOSE_ON_BOARD, cB.factHash));

      // ...and A's global claim of the same fact still passes.
      const globalKey = keyOf(ZERO32, FACT_BOL, PURPOSE_ON_BOARD, cB.factHash);
      expect(await f.ledger.isClaimed(globalKey)).to.equal(false);
      const cA = makeClaim({ schemaId: SCHEMA_GLOBAL });
      const rA = await expectPass(f, cA, await standardAttestations(f, cA));
      expect(await f.ledger.claimedBy(globalKey)).to.equal(rA);
    });

    it("a global schema created while allowed stops verifying once the application is disallowed, until it is allowed again", async function () {
      // The allow-list is enforced when a schema is created AND every time a claim is verified.
      const f = await loadFixture(deployWithApps);
      await f.registry.connect(f.admin).setFactTypeApplication(FACT_BOL, APP_B, false);
      expect(await f.registry.isFactTypeAllowed(FACT_BOL, APP_B)).to.equal(false);
      // the schema itself is still stored, active and global
      const stored = await f.registry.getSchema(APP_B, SCHEMA_GLOBAL);
      expect([stored.active, stored.globalFact]).to.deep.equal([true, true]);

      const cB = makeClaim({ appId: APP_B, schemaId: SCHEMA_GLOBAL, subject: id("subject.b") });
      const attsB = [
        await attest(f.gate, f.bInspector, cB, ROLE_INSPECTOR),
        await attest(f.gate, f.bCarrier, cB, ROLE_CARRIER),
      ];
      const globalKey = keyOf(ZERO32, FACT_BOL, PURPOSE_ON_BOARD, cB.factHash);
      await expectFail(f, cB, attsB, Outcome.FAIL_INCOMPLETE, "E_FACT_TYPE_NOT_ALLOWED", f.consumerB);
      // the shared fact was NOT occupied by the disallowed application …
      expect(await f.ledger.isClaimed(globalKey)).to.equal(false);

      // … B's local schemas are unaffected …
      const local = makeClaim({ appId: APP_B, subject: id("subject.b.local") });
      await expectPass(f, local, [
        await attest(f.gate, f.bInspector, local, ROLE_INSPECTOR),
        await attest(f.gate, f.bCarrier, local, ROLE_CARRIER),
      ], f.consumerB);

      // … and application A, still allowed, can claim the very same shared fact.
      const cA = makeClaim({ schemaId: SCHEMA_GLOBAL, factHash: cB.factHash });
      const rA = await expectPass(f, cA, await standardAttestations(f, cA));
      expect(await f.ledger.claimedBy(globalKey)).to.equal(rA);

      // Restoring the allowance restores B's schema: the same attestations are judged again
      // (and now lose to A's record, which holds the fact).
      await f.registry.connect(f.admin).setFactTypeApplication(FACT_BOL, APP_B, true);
      await expectFail(f, cB, attsB, Outcome.FAIL_DUPLICATE, "E_FACT_ALREADY_CLAIMED", f.consumerB);
      const cB2 = makeClaim({ appId: APP_B, schemaId: SCHEMA_GLOBAL, subject: id("subject.b"), factHash: id("fact.b2") });
      const rB = await expectPass(f, cB2, [
        await attest(f.gate, f.bInspector, cB2, ROLE_INSPECTOR),
        await attest(f.gate, f.bCarrier, cB2, ROLE_CARRIER),
      ], f.consumerB);
      expect((await f.gate.getRecord(rB)).uniquenessKey).to.equal(keyOf(ZERO32, FACT_BOL, PURPOSE_ON_BOARD, cB2.factHash));
    });

    it("unregistering a shared fact type stops every application's global schemas; records already made stay valid", async function () {
      const f = await loadFixture(deployWithApps);
      const before = makeClaim({ schemaId: SCHEMA_GLOBAL });
      const recordId = await expectPass(f, before, await standardAttestations(f, before));

      await f.registry.connect(f.admin).registerFactType(FACT_BOL, false);
      const cA = makeClaim({ schemaId: SCHEMA_GLOBAL, subject: id("subject.2"), factHash: id("fact.2") });
      await expectFail(f, cA, await standardAttestations(f, cA), Outcome.FAIL_INCOMPLETE, "E_FACT_TYPE_NOT_ALLOWED");
      const cB = makeClaim({ appId: APP_B, schemaId: SCHEMA_GLOBAL, subject: id("subject.b"), factHash: id("fact.3") });
      const attsB = [
        await attest(f.gate, f.bInspector, cB, ROLE_INSPECTOR),
        await attest(f.gate, f.bCarrier, cB, ROLE_CARRIER),
      ];
      await expectFail(f, cB, attsB, Outcome.FAIL_INCOMPLETE, "E_FACT_TYPE_NOT_ALLOWED", f.consumerB);
      // local schemas keep working, and the earlier record is untouched
      const local = makeClaim({ subject: id("subject.local") });
      await expectPass(f, local, await standardAttestations(f, local));
      expect(await f.gate.isValid(recordId)).to.equal(true);

      // registering the type again restores the previous allow-list
      await f.registry.connect(f.admin).registerFactType(FACT_BOL, true);
      await expectPass(f, cA, await standardAttestations(f, cA));
      await expectPass(f, cB, attsB, f.consumerB);
    });

    it("local fact type in two applications → both PASS", async function () {
      const f = await loadFixture(deployWithApps);
      const cA = makeClaim();
      const rA = await expectPass(f, cA, await standardAttestations(f, cA));
      // same subject id, same schema id, same fact hash — in application B's own space
      const cB = makeClaim({ appId: APP_B });
      const attsB = [
        await attest(f.gate, f.bInspector, cB, ROLE_INSPECTOR),
        await attest(f.gate, f.bCarrier, cB, ROLE_CARRIER),
      ];
      const rB = await expectPass(f, cB, attsB, f.consumerB);
      expect(rA).to.not.equal(rB);
      expect((await f.gate.getRecord(rA)).uniquenessKey).to.not.equal((await f.gate.getRecord(rB)).uniquenessKey);
      expect(await f.gate.recordOf(APP_A, cA.subject)).to.equal(rA);
      expect(await f.gate.recordOf(APP_B, cB.subject)).to.equal(rB);
      expect(await f.ledger.claimCount()).to.equal(2);
    });

    it("a local and a global schema over the same fact type do not collide", async function () {
      const f = await loadFixture(deployWithApps);
      await f.registry.connect(f.ownerA).setSchema(APP_A, id("schema.bol.local"), schema({ factType: FACT_BOL, globalFact: false }));
      const c1 = makeClaim({ schemaId: SCHEMA_GLOBAL });
      const c2 = makeClaim({ schemaId: id("schema.bol.local"), subject: id("subject.2") });
      await expectPass(f, c1, await standardAttestations(f, c1));
      await expectPass(f, c2, await standardAttestations(f, c2));
    });
  });

  describe("revocation", function () {
    async function withRecord() {
      const f = await deployWithApps();
      const claim = makeClaim();
      const atts = await standardAttestations(f, claim);
      await f.gate.connect(f.consumer).verify(claim, atts);
      const recordId = await f.gate.recordOf(claim.appId, claim.subject);
      return { ...f, claim, recordId };
    }

    it("only the application owner or the network admin", async function () {
      const f = await loadFixture(withRecord);
      for (const s of [f.stranger, f.consumer, f.ownerB, f.inspector]) {
        await expect(f.gate.connect(s).revoke(f.recordId, "x"))
          .to.be.revertedWithCustomError(f.gate, "NotAuthorizedToRevoke").withArgs(s.address);
      }
      expect(await f.gate.isValid(f.recordId)).to.equal(true);
    });

    it("the application owner revokes: status, event, reversal counters, key stays claimed", async function () {
      const f = await loadFixture(withRecord);
      const key = (await f.gate.getRecord(f.recordId)).uniquenessKey;
      const hashBefore = await f.gate.recordHash(f.recordId);

      await expect(f.gate.connect(f.ownerA).revoke(f.recordId, "forged bill of lading"))
        .to.emit(f.gate, "RecordRevoked")
        .withArgs(f.recordId, APP_A, f.claim.subject, "forged bill of lading", f.ownerA.address);

      expect(await f.gate.isValid(f.recordId)).to.equal(false);
      const rec = await f.gate.getRecord(f.recordId);
      expect(rec.status).to.equal(RecordStatus.REVOKED);
      expect(rec.subject).to.equal(f.claim.subject); // content is kept
      expect(await f.gate.recordOf(APP_A, f.claim.subject)).to.equal(f.recordId);
      expect(await f.gate.recordHash(f.recordId)).to.equal(hashBefore); // status is not part of the hash

      expect(await counters(f.registry, APP_A, f.inspector)).to.deep.equal({ pass: 1n, fail: 0n, reversal: 1n });
      expect(await counters(f.registry, APP_A, f.carrier)).to.deep.equal({ pass: 1n, fail: 0n, reversal: 1n });
      expect((await counters(f.registry, APP_A, f.both)).reversal).to.equal(0n);

      expect(await f.ledger.isClaimed(key)).to.equal(true);
      expect(await f.ledger.claimedBy(key)).to.equal(f.recordId);
      expect(await f.ledger.claimCount()).to.equal(1);
    });

    it("the network admin can revoke", async function () {
      const f = await loadFixture(withRecord);
      await expect(f.gate.connect(f.admin).revoke(f.recordId, "network action"))
        .to.emit(f.gate, "RecordRevoked").withArgs(f.recordId, APP_A, f.claim.subject, "network action", f.admin.address);
      expect(await f.gate.isValid(f.recordId)).to.equal(false);
    });

    it("authority follows the current application owner and network admin", async function () {
      const f = await loadFixture(withRecord);
      await f.registry.connect(f.ownerA).transferApplication(APP_A, f.stranger.address);
      // a pending owner has no authority yet; the current owner still has it
      await expect(f.gate.connect(f.stranger).revoke(f.recordId, "x"))
        .to.be.revertedWithCustomError(f.gate, "NotAuthorizedToRevoke");
      await f.registry.connect(f.stranger).acceptApplication(APP_A);
      await expect(f.gate.connect(f.ownerA).revoke(f.recordId, "x"))
        .to.be.revertedWithCustomError(f.gate, "NotAuthorizedToRevoke");
      await f.gate.connect(f.stranger).revoke(f.recordId, "new owner");
      expect(await f.gate.isValid(f.recordId)).to.equal(false);
    });

    it("revoking twice reverts", async function () {
      const f = await loadFixture(withRecord);
      await f.gate.connect(f.ownerA).revoke(f.recordId, "first");
      await expect(f.gate.connect(f.ownerA).revoke(f.recordId, "second"))
        .to.be.revertedWithCustomError(f.gate, "RecordNotValid").withArgs(f.recordId);
      await expect(f.gate.connect(f.admin).revoke(f.recordId, "second"))
        .to.be.revertedWithCustomError(f.gate, "RecordNotValid");
      expect((await counters(f.registry, APP_A, f.inspector)).reversal).to.equal(1n);
    });

    it("revoking an unknown record reverts", async function () {
      const f = await loadFixture(withRecord);
      await expect(f.gate.connect(f.admin).revoke(id("record.unknown"), "x"))
        .to.be.revertedWithCustomError(f.gate, "RecordNotFound");
      await expect(f.gate.connect(f.admin).revoke(ZERO32, "x"))
        .to.be.revertedWithCustomError(f.gate, "RecordNotFound");
    });

    it("after revocation the same fact cannot be claimed again, by the same or another subject", async function () {
      const f = await loadFixture(withRecord);
      await f.gate.connect(f.ownerA).revoke(f.recordId, "x");
      const again = makeClaim({ povHash: id("evidence.again") });
      await expectFail(f, again, await standardAttestations(f, again), Outcome.FAIL_DUPLICATE, "E_FACT_ALREADY_CLAIMED");
      const other = makeClaim({ subject: id("subject.2") });
      await expectFail(f, other, await standardAttestations(f, other), Outcome.FAIL_DUPLICATE, "E_FACT_ALREADY_CLAIMED");
      // the revoked record is still what the subject points to
      expect(await f.gate.recordOf(APP_A, f.claim.subject)).to.equal(f.recordId);
    });

    it("after revocation the subject can be claimed again with a different fact", async function () {
      const f = await loadFixture(withRecord);
      await f.gate.connect(f.ownerA).revoke(f.recordId, "x");
      const reclaim = makeClaim({ factHash: id("fact.corrected"), povHash: id("evidence.corrected") });
      const newId = await expectPass(f, reclaim, await standardAttestations(f, reclaim));
      expect(newId).to.not.equal(f.recordId);
      expect(await f.gate.recordOf(APP_A, f.claim.subject)).to.equal(newId);
      // the revoked record remains readable and revoked
      expect((await f.gate.getRecord(f.recordId)).status).to.equal(RecordStatus.REVOKED);
      expect(await f.gate.isValid(f.recordId)).to.equal(false);
      expect(await f.gate.isValid(newId)).to.equal(true);
      // and the subject is blocked again while the new record is valid
      const third = makeClaim({ factHash: id("fact.third") });
      await expectFail(f, third, await standardAttestations(f, third), Outcome.FAIL_DUPLICATE, "E_SUBJECT_ALREADY_VERIFIED");
    });

    it("a record can be revoked after one of its attestors was revoked in the registry", async function () {
      const f = await loadFixture(withRecord);
      await f.registry.connect(f.ownerA).setAttestorStatus(APP_A, f.inspector.address, AttestorStatus.REVOKED, "fraud");
      await f.gate.connect(f.ownerA).revoke(f.recordId, "fraud");
      expect((await counters(f.registry, APP_A, f.inspector)).reversal).to.equal(1n);
    });
  });

  describe("views", function () {
    it("uniquenessKeyFor: local scope is the application, global scope is zero", async function () {
      const f = await loadFixture(deployWithApps);
      const fact = id("fact.x");
      expect(await f.gate.uniquenessKeyFor(APP_A, SCHEMA_ON_BOARD, fact)).to.equal(keyOf(APP_A, FACT_LOCAL, PURPOSE_ON_BOARD, fact));
      expect(await f.gate.uniquenessKeyFor(APP_B, SCHEMA_ON_BOARD, fact)).to.equal(keyOf(APP_B, FACT_LOCAL, PURPOSE_ON_BOARD, fact));
      expect(await f.gate.uniquenessKeyFor(APP_A, SCHEMA_CUSTOMS, fact)).to.equal(keyOf(APP_A, FACT_LOCAL, PURPOSE_CUSTOMS, fact));
      const global = keyOf(ZERO32, FACT_BOL, PURPOSE_ON_BOARD, fact);
      expect(await f.gate.uniquenessKeyFor(APP_A, SCHEMA_GLOBAL, fact)).to.equal(global);
      expect(await f.gate.uniquenessKeyFor(APP_B, SCHEMA_GLOBAL, fact)).to.equal(global);
      // two schema ids with the same fact type and purpose share a key
      expect(await f.gate.uniquenessKeyFor(APP_A, SCHEMA_ON_BOARD_2, fact))
        .to.equal(await f.gate.uniquenessKeyFor(APP_A, SCHEMA_ON_BOARD, fact));
    });

    it("uniquenessKeyFor: reverts for an unknown schema, works for a deactivated one", async function () {
      const f = await loadFixture(deployWithApps);
      await expect(f.gate.uniquenessKeyFor(APP_A, id("schema.unknown"), id("fact.x")))
        .to.be.revertedWithCustomError(f.gate, "SchemaNotFound");
      await expect(f.gate.uniquenessKeyFor(APP_B, SCHEMA_CUSTOMS, id("fact.x")))
        .to.be.revertedWithCustomError(f.gate, "SchemaNotFound");
      await f.registry.connect(f.ownerA).deactivateSchema(APP_A, SCHEMA_ON_BOARD);
      expect(await f.gate.uniquenessKeyFor(APP_A, SCHEMA_ON_BOARD, id("fact.x")))
        .to.equal(keyOf(APP_A, FACT_LOCAL, PURPOSE_ON_BOARD, id("fact.x")));
    });

    it("the key returned by verify equals uniquenessKeyFor", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim();
      const res = await f.gate.connect(f.consumer).verify.staticCall(claim, await standardAttestations(f, claim));
      expect(res.uniquenessKey).to.equal(await f.gate.uniquenessKeyFor(claim.appId, claim.schemaId, claim.factHash));
    });

    it("attestationDigest matches ethers TypedDataEncoder.hash", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim();
      const issuedAt = 1_700_000_000;
      const expiresAt = 1_700_003_600;
      const c = f.consumer.address;
      const expected = ethers.TypedDataEncoder.hash(await domainOf(f.gate), ATTESTATION_TYPES, {
        ...claim, role: ROLE_INSPECTOR, consumer: c, issuedAt, expiresAt,
      });
      expect(await f.gate.attestationDigest(claim, ROLE_INSPECTOR, c, issuedAt, expiresAt)).to.equal(expected);
      // every input changes the digest
      const variants = [
        [{ ...claim, appId: APP_B }, ROLE_INSPECTOR, c, issuedAt, expiresAt],
        [{ ...claim, subject: id("s") }, ROLE_INSPECTOR, c, issuedAt, expiresAt],
        [{ ...claim, schemaId: id("s") }, ROLE_INSPECTOR, c, issuedAt, expiresAt],
        [{ ...claim, povHash: id("s") }, ROLE_INSPECTOR, c, issuedAt, expiresAt],
        [{ ...claim, factHash: id("s") }, ROLE_INSPECTOR, c, issuedAt, expiresAt],
        [claim, ROLE_CARRIER, c, issuedAt, expiresAt],
        [claim, ROLE_INSPECTOR, f.stranger.address, issuedAt, expiresAt],
        [claim, ROLE_INSPECTOR, ethers.ZeroAddress, issuedAt, expiresAt],
        [claim, ROLE_INSPECTOR, c, issuedAt + 1, expiresAt],
        [claim, ROLE_INSPECTOR, c, issuedAt, expiresAt + 1],
      ];
      const seen = new Set([expected]);
      for (const v of variants) seen.add(await f.gate.attestationDigest(...v));
      expect(seen.size).to.equal(variants.length + 1);
    });

    it("a signature over attestationDigest's typed data recovers to the signer off-chain", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim();
      const att = await attest(f.gate, f.inspector, claim, ROLE_INSPECTOR);
      const digest = await f.gate.attestationDigest(claim, att.role, f.consumer.address, att.issuedAt, att.expiresAt);
      expect(ethers.recoverAddress(digest, att.signature)).to.equal(f.inspector.address);
    });

    it("recordHash matches an ethers-side recomputation and reverts for unknown records", async function () {
      const f = await loadFixture(deployWithApps);
      const claim = makeClaim();
      const recordId = await expectPass(f, claim, await standardAttestations(f, claim));
      const rec = await f.gate.getRecord(recordId);
      const { chainId } = await ethers.provider.getNetwork();
      const attestorsHash = attestorsHashOf([f.inspector.address, f.carrier.address], [ROLE_INSPECTOR, ROLE_CARRIER]);
      // written out field by field, from what the test knows, not from what the gate returns
      const expected = ethers.keccak256(coder.encode(
        [
          "bytes32", "uint8", "uint256", "address", "bytes32", "bytes32", "bytes32", "bytes32", "bytes32", "bytes32",
          "bytes32", "bytes32", "address", "uint64",
        ],
        [
          ethers.id(RECORD_TYPE), 1, chainId, await f.gate.getAddress(), recordId,
          claim.appId, claim.subject, claim.schemaId, claim.povHash, claim.factHash,
          keyOf(APP_A, FACT_LOCAL, PURPOSE_ON_BOARD, claim.factHash), attestorsHash, f.consumer.address, rec.verifiedAt,
        ]
      ));
      expect(await f.gate.recordHash(recordId)).to.equal(expected);
      expect(offchainRecordHash(chainId, await f.gate.getAddress(), rec)).to.equal(expected);
      // the version is inside the hash: the same fields under another version give another hash
      expect(offchainRecordHash(chainId, await f.gate.getAddress(), rec, 2)).to.not.equal(expected);
      expect(RECORD_VERSION).to.equal(1);
      await expect(f.gate.recordHash(id("record.unknown")))
        .to.be.revertedWithCustomError(f.gate, "RecordNotFound");
    });

    it("recordHash commits to who attested and in which role", async function () {
      const f = await loadFixture(deployWithApps);
      // Two claims that differ only in subject/fact, verified in one block-independent way: the
      // second is attested by `both` as inspector instead of `inspector`.
      const c1 = makeClaim();
      const r1 = await expectPass(f, c1, await standardAttestations(f, c1));
      const c2 = makeClaim({ subject: id("subject.2"), factHash: id("fact.2") });
      const r2 = await expectPass(f, c2, [
        await attest(f.gate, f.both, c2, ROLE_INSPECTOR),
        await attest(f.gate, f.carrier, c2, ROLE_CARRIER),
      ]);
      const rec1 = await f.gate.getRecord(r1);
      const rec2 = await f.gate.getRecord(r2);
      expect(rec1.attestorsHash).to.not.equal(rec2.attestorsHash);

      const { chainId } = await ethers.provider.getNetwork();
      const gateAddress = await f.gate.getAddress();
      const obj = rec1.toObject();
      expect(offchainRecordHash(chainId, gateAddress, obj)).to.equal(await f.gate.recordHash(r1));
      // any other attestor list, role list or order gives a different record hash
      const others = [
        attestorsHashOf([f.both.address, f.carrier.address], [ROLE_INSPECTOR, ROLE_CARRIER]),
        attestorsHashOf([f.inspector.address, f.carrier.address], [ROLE_CARRIER, ROLE_INSPECTOR]),
        attestorsHashOf([f.carrier.address, f.inspector.address], [ROLE_CARRIER, ROLE_INSPECTOR]),
        attestorsHashOf([f.inspector.address], [ROLE_INSPECTOR]),
        ZERO32,
      ];
      for (const attestorsHash of others) {
        expect(offchainRecordHash(chainId, gateAddress, { ...obj, attestorsHash })).to.not.equal(await f.gate.recordHash(r1));
      }
    });

    it("attestorsHashOf is keccak256(abi.encode(attestors, roles)) and matches every stored record", async function () {
      const f = await loadFixture(deployWithApps);
      const a = [f.inspector.address, f.carrier.address];
      const r = [ROLE_INSPECTOR, ROLE_CARRIER];
      expect(await f.gate.attestorsHashOf(a, r)).to.equal(attestorsHashOf(a, r));
      expect(await f.gate.attestorsHashOf([], [])).to.equal(attestorsHashOf([], []));
      expect(await f.gate.attestorsHashOf([a[0]], [r[0]])).to.equal(attestorsHashOf([a[0]], [r[0]]));
      // order and pairing matter
      expect(await f.gate.attestorsHashOf([a[1], a[0]], [r[1], r[0]])).to.not.equal(attestorsHashOf(a, r));
      expect(await f.gate.attestorsHashOf(a, [r[1], r[0]])).to.not.equal(attestorsHashOf(a, r));
      // the arrays are length-prefixed, so moving an element from one to the other changes the hash
      expect(await f.gate.attestorsHashOf(a, [r[0]])).to.not.equal(await f.gate.attestorsHashOf([a[0]], r));

      const claim = makeClaim();
      const recordId = await expectPass(f, claim, await standardAttestations(f, claim));
      const [attestors, roles] = await f.gate.getRecordAttestors(recordId);
      expect(await f.gate.attestorsHashOf([...attestors], [...roles]))
        .to.equal((await f.gate.getRecord(recordId)).attestorsHash);
    });

    it("unknown records read as empty", async function () {
      const f = await loadFixture(deployWithApps);
      const unknown = id("record.unknown");
      const rec = await f.gate.getRecord(unknown);
      expect(rec.status).to.equal(RecordStatus.NONE);
      expect(rec.recordId).to.equal(ZERO32);
      expect(rec.attestorsHash).to.equal(ZERO32);
      expect(await f.gate.isValid(unknown)).to.equal(false);
      expect(await f.gate.isValid(ZERO32)).to.equal(false);
      const [attestors, roles] = await f.gate.getRecordAttestors(unknown);
      expect(attestors.length).to.equal(0);
      expect(roles.length).to.equal(0);
      expect(await f.gate.recordOf(APP_A, id("subject.none"))).to.equal(ZERO32);
    });
  });

  describe("emergency stop", function () {
    async function withRecord() {
      const f = await deployWithApps();
      const claim = makeClaim();
      await f.gate.connect(f.consumer).verify(claim, await standardAttestations(f, claim));
      const recordId = await f.gate.recordOf(claim.appId, claim.subject);
      return { ...f, claim, recordId };
    }
    async function paused() {
      const f = await withRecord();
      await f.gate.connect(f.guardian).pause();
      return f;
    }

    it("pause: the guardian or the network admin, nobody else; emits Paused; cannot pause twice", async function () {
      const f = await loadFixture(withRecord);
      for (const s of [f.stranger, f.ownerA, f.consumer, f.inspector]) {
        await expect(f.gate.connect(s).pause())
          .to.be.revertedWithCustomError(f.gate, "NotAuthorizedToPause").withArgs(s.address);
      }
      expect(await f.gate.paused()).to.equal(false);
      await expect(f.gate.connect(f.guardian).pause()).to.emit(f.gate, "Paused").withArgs(f.guardian.address);
      expect(await f.gate.paused()).to.equal(true);
      await expect(f.gate.connect(f.guardian).pause()).to.be.revertedWithCustomError(f.gate, "EnforcedPause");
      await expect(f.gate.connect(f.admin).pause()).to.be.revertedWithCustomError(f.gate, "EnforcedPause");
    });

    it("pause by the network admin", async function () {
      const f = await loadFixture(withRecord);
      await expect(f.gate.connect(f.admin).pause()).to.emit(f.gate, "Paused").withArgs(f.admin.address);
      expect(await f.gate.paused()).to.equal(true);
    });

    it("unpause: only the network admin (the guardian cannot); emits Unpaused; cannot unpause twice", async function () {
      const f = await loadFixture(paused);
      for (const s of [f.guardian, f.stranger, f.ownerA, f.consumer]) {
        await expect(f.gate.connect(s).unpause())
          .to.be.revertedWithCustomError(f.gate, "NotNetworkAdmin").withArgs(s.address);
      }
      expect(await f.gate.paused()).to.equal(true);
      await expect(f.gate.connect(f.admin).unpause()).to.emit(f.gate, "Unpaused").withArgs(f.admin.address);
      expect(await f.gate.paused()).to.equal(false);
      await expect(f.gate.connect(f.admin).unpause()).to.be.revertedWithCustomError(f.gate, "ExpectedPause");
    });

    it("the right to pause follows the registry: a replaced or removed guardian loses it, a new admin gains it", async function () {
      const f = await loadFixture(withRecord);
      await f.registry.connect(f.admin).setGuardian(f.stranger.address);
      await expect(f.gate.connect(f.guardian).pause())
        .to.be.revertedWithCustomError(f.gate, "NotAuthorizedToPause").withArgs(f.guardian.address);
      await f.gate.connect(f.stranger).pause();
      await f.gate.connect(f.admin).unpause();

      await f.registry.connect(f.admin).setGuardian(ethers.ZeroAddress);
      await expect(f.gate.connect(f.stranger).pause()).to.be.revertedWithCustomError(f.gate, "NotAuthorizedToPause");

      // the network admin role moves (two steps): the old admin can neither pause nor unpause
      await f.registry.connect(f.admin).transferNetworkAdmin(f.ownerB.address);
      await f.registry.connect(f.ownerB).acceptNetworkAdmin();
      await expect(f.gate.connect(f.admin).pause()).to.be.revertedWithCustomError(f.gate, "NotAuthorizedToPause");
      await f.gate.connect(f.ownerB).pause();
      await expect(f.gate.connect(f.admin).unpause()).to.be.revertedWithCustomError(f.gate, "NotNetworkAdmin");
      await f.gate.connect(f.ownerB).unpause();
      expect(await f.gate.paused()).to.equal(false);
    });

    it("while paused verify reverts with GatePaused for every application, and writes nothing", async function () {
      const f = await loadFixture(paused);
      const claim = makeClaim({ subject: id("subject.2"), factHash: id("fact.2") });
      const atts = await standardAttestations(f, claim);
      await expect(f.gate.connect(f.consumer).verify(claim, atts)).to.be.revertedWithCustomError(f.gate, "GatePaused");

      const cB = makeClaim({ appId: APP_B });
      const attsB = [
        await attest(f.gate, f.bInspector, cB, ROLE_INSPECTOR),
        await attest(f.gate, f.bCarrier, cB, ROLE_CARRIER),
      ];
      await expect(f.gate.connect(f.consumerB).verify(cB, attsB)).to.be.revertedWithCustomError(f.gate, "GatePaused");

      // a claim that would only fail does not get a verdict either: nothing is judged while paused
      await expect(f.gate.connect(f.consumer).verify(claim, [])).to.be.revertedWithCustomError(f.gate, "GatePaused");
      // the pause is reported before the caller is looked at
      await expect(f.gate.connect(f.stranger).verify(claim, atts)).to.be.revertedWithCustomError(f.gate, "GatePaused");
      // through a consumer contract the whole transaction reverts
      const mock = await (await ethers.getContractFactory("PoVConsumerMock")).deploy(await f.gate.getAddress());
      await f.registry.connect(f.ownerA).setConsumer(APP_A, await mock.getAddress(), true);
      await expect(mock.submit(claim, atts)).to.be.revertedWithCustomError(f.gate, "GatePaused");

      expect(await f.gate.recordCount()).to.equal(1);
      expect(await f.ledger.claimCount()).to.equal(1);
      expect(await counters(f.registry, APP_A, f.inspector)).to.deep.equal({ pass: 1n, fail: 0n, reversal: 0n });
    });

    it("after unpause the same claim and attestations verify", async function () {
      const f = await loadFixture(paused);
      const claim = makeClaim({ subject: id("subject.2"), factHash: id("fact.2") });
      const atts = await standardAttestations(f, claim);
      await expect(f.gate.connect(f.consumer).verify(claim, atts)).to.be.revertedWithCustomError(f.gate, "GatePaused");
      await f.gate.connect(f.admin).unpause();
      await expectPass(f, claim, atts);
    });

    it("revoke stays available while paused, for the application owner and the network admin", async function () {
      const f = await loadFixture(paused);
      await expect(f.gate.connect(f.stranger).revoke(f.recordId, "x"))
        .to.be.revertedWithCustomError(f.gate, "NotAuthorizedToRevoke");
      await expect(f.gate.connect(f.guardian).revoke(f.recordId, "x"))
        .to.be.revertedWithCustomError(f.gate, "NotAuthorizedToRevoke");
      await expect(f.gate.connect(f.ownerA).revoke(f.recordId, "incident"))
        .to.emit(f.gate, "RecordRevoked").withArgs(f.recordId, APP_A, f.claim.subject, "incident", f.ownerA.address);
      expect(await f.gate.isValid(f.recordId)).to.equal(false);
      expect(await f.gate.paused()).to.equal(true);
      expect((await counters(f.registry, APP_A, f.inspector)).reversal).to.equal(1n);
    });

    it("the network admin can revoke while paused, and every view keeps answering", async function () {
      const f = await loadFixture(paused);
      const hash = await f.gate.recordHash(f.recordId);
      expect((await f.gate.getRecord(f.recordId)).status).to.equal(RecordStatus.VALID);
      expect((await f.gate.getRecordAttestors(f.recordId))[0].length).to.equal(2);
      expect(await f.gate.recordOf(APP_A, f.claim.subject)).to.equal(f.recordId);
      expect(await f.gate.uniquenessKeyFor(APP_A, SCHEMA_ON_BOARD, f.claim.factHash))
        .to.equal((await f.gate.getRecord(f.recordId)).uniquenessKey);
      await f.gate.connect(f.admin).revoke(f.recordId, "network action");
      expect((await f.gate.getRecord(f.recordId)).status).to.equal(RecordStatus.REVOKED);
      expect(await f.gate.recordHash(f.recordId)).to.equal(hash);
    });
  });
});
