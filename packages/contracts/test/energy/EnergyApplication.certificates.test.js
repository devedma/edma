const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const {
  id, Outcome, Family, AttestorStatus, RecordStatus,
  ENERGY_APP, OTHER_APP, FACT_REGISTRY_SERIAL, PURPOSE_GRO_ISSUE, PURPOSE_CLE_BIND,
  SCHEMA_CARBON, SCHEMA_CARBON_V2, SCHEMA_BIND, SCHEMA_BIND_V2, OTHER_SCHEMA_CARBON, OTHER_SCHEMA_BIND,
  ROLE_METER_OPERATOR, ROLE_VERIFIER, ROLE_REGISTRY,
  DEVICE_1, DEVICE_3, REG_VERRA, REG_IREC, PROG_REC, PROG_GO, PROG_VCU, CLE_MINT_REASON,
  carbonSchema, bindSchema, deployBare, deployFixture, registerDevice, mintWindow, nextWindow, meterEvidence, submitWindow,
  carbonSubject, carbonFact, carbonParams, carbonEvidence, submitCarbon, carbonResult, issueCarbon,
  bindSubject, binding, bindEvidence, submitBind, bindResult, bindOk,
  energyState, signAttestation,
} = require("./_fixture");

const NONE = ethers.ZeroHash;
const GAS_CEILING = 8_000_000n; // no single call of the stream may need more than this
const LONG_SERIAL = "9".repeat(128); // the longest serial the certificate contract accepts

/// producer holds 1000 ETT units (10 MWh), producer2 holds 99.
async function withETT() {
  const f = await deployFixture();
  await mintWindow(f, DEVICE_1, 10000);
  await mintWindow(f, DEVICE_3, 990);
  return f;
}

/// A failed carbon verification must not revert, must report the outcome, and must change nothing.
async function expectCarbonRejected(f, p, ev, outcome, reason, caller) {
  const before = await energyState(f);
  const res = await carbonResult(f, p, ev, caller);
  expect(res.issued).to.equal(false);
  expect(res.outcome).to.equal(BigInt(outcome));
  expect(res.tokenId).to.equal(0n);

  const tx = await submitCarbon(f, p, ev, caller);
  await expect(tx)
    .to.emit(f.app, "CarbonClaimRejected")
    .withArgs(p.registryId, ethers.keccak256(ethers.toUtf8Bytes(p.serial)), p.beneficiary, p.tCO2Amount, outcome, reason);
  await expect(tx).to.not.emit(f.app, "CarbonCertificateIssued");
  await expect(tx).to.not.emit(f.certificate, "CertificateMinted");
  expect(await energyState(f)).to.deep.equal(before);
  expect(await f.certificate.serialUsed(p.registryId, p.serial)).to.equal(false);
}

/// A failed binding must not revert, must report the outcome, and must change nothing.
async function expectBindRejected(f, b, ev, outcome, reason, caller) {
  const before = await energyState(f);
  const res = await bindResult(f, b, ev, caller);
  expect(res.bound).to.equal(false);
  expect(res.outcome).to.equal(BigInt(outcome));

  const tx = await submitBind(f, b, ev, caller);
  await expect(tx)
    .to.emit(f.app, "SerialBindRejected")
    .withArgs(b.tokenId, b.registryId, ethers.keccak256(ethers.toUtf8Bytes(b.serial)), outcome, reason);
  await expect(tx).to.not.emit(f.app, "CLESerialBound");
  await expect(tx).to.not.emit(f.certificate, "SerialBound");
  expect(await energyState(f)).to.deep.equal(before);
  expect(await f.certificate.serialUsed(b.registryId, b.serial)).to.equal(false);
  expect((await f.certificate.getCertificate(b.tokenId)).serial).to.equal("");
}

describe("EnergyApplication — certificates", function () {
  describe("CLE: 100 ETT (1 MWh) per certificate", function () {
    it("consumes exactly 100 units and mints one certificate to the caller", async function () {
      const f = await loadFixture(withETT);
      const res = await f.app.connect(f.producer).mintCLE.staticCall(1, PROG_REC);
      expect(res.firstTokenId).to.equal(1n);
      expect(res.consumptionId).to.equal(1n);

      const tx = await f.app.connect(f.producer).mintCLE(1, PROG_REC);
      await expect(tx).to.emit(f.app, "CLEMinted").withArgs(f.producer.address, 1n, 1n, 1n, 100n, PROG_REC);
      await expect(tx).to.emit(f.ledger, "ETTConsumed").withArgs(1n, f.producer.address, 100n, CLE_MINT_REASON);
      await expect(tx)
        .to.emit(f.certificate, "CertificateMinted")
        .withArgs(1n, f.producer.address, Family.CLE, 100n, PROG_REC, NONE, "", NONE, 1n);

      expect(await f.ledger.balanceOf(f.producer.address)).to.equal(900n);
      expect(await f.ledger.consumedOf(f.producer.address)).to.equal(100n);
      expect(await f.ledger.totalConsumed()).to.equal(100n);
      expect(await f.ledger.totalMinted()).to.equal(1099n);
      expect(await f.app.ettConsumedForCLE()).to.equal(100n);

      expect(await f.certificate.ownerOf(1)).to.equal(f.producer.address);
      const c = await f.certificate.getCertificate(1);
      expect(c.family).to.equal(BigInt(Family.CLE));
      expect(c.quantity).to.equal(100n);
      expect(c.programmeType).to.equal(PROG_REC);
      expect(c.registryId).to.equal(NONE);
      expect(c.serial).to.equal("");
      expect(c.recordId).to.equal(NONE);
      expect(c.bindRecordId).to.equal(NONE);
      expect(c.sourceConsumptionId).to.equal(1n);
      expect(c.issuedTo).to.equal(f.producer.address);
      expect(c.retired).to.equal(false);

      const consumption = await f.ledger.getConsumption(1);
      expect(consumption.producer).to.equal(f.producer.address);
      expect(consumption.units).to.equal(100n);
      expect(consumption.reason).to.equal(CLE_MINT_REASON);
      // A CLE needs no PoV claim of its own: its proof is the ETT it destroyed.
      expect(await f.gate.recordCount()).to.equal(2n);
    });

    it("several certificates in one call: 100 units each, consecutive ids, one consumption", async function () {
      const f = await loadFixture(withETT);
      await f.app.connect(f.producer).mintCLE(1, NONE);
      const tx = await f.app.connect(f.producer).mintCLE(4, PROG_REC);
      await expect(tx).to.emit(f.app, "CLEMinted").withArgs(f.producer.address, 2n, 2n, 4n, 400n, PROG_REC);

      expect(await f.ledger.balanceOf(f.producer.address)).to.equal(500n);
      expect(await f.ledger.totalConsumed()).to.equal(500n);
      expect(await f.ledger.consumptionCount()).to.equal(2n);
      expect((await f.ledger.getConsumption(2)).units).to.equal(400n);
      expect(await f.certificate.countOf(Family.CLE)).to.equal(5n);
      expect(await f.certificate.balanceOf(f.producer.address)).to.equal(5n);
      expect(await f.app.ettConsumedForCLE()).to.equal(500n);
      for (let i = 0; i < 4; i++) {
        const c = await f.certificate.getCertificate(2 + i);
        expect(c.quantity).to.equal(100n);
        expect(c.programmeType).to.equal(PROG_REC);
        expect(c.serial).to.equal("");
        expect(c.registryId).to.equal(NONE);
        expect(c.sourceConsumptionId).to.equal(2n);
      }
      // The first one carries no programme type either.
      expect((await f.certificate.getCertificate(1)).programmeType).to.equal(NONE);
    });

    it("spends the balance down to zero and not one unit further", async function () {
      const f = await loadFixture(withETT);
      await f.app.connect(f.producer).mintCLE(10, PROG_REC);
      expect(await f.ledger.balanceOf(f.producer.address)).to.equal(0n);
      await expect(f.app.connect(f.producer).mintCLE(1, PROG_REC))
        .to.be.revertedWithCustomError(f.ledger, "InsufficientBalance")
        .withArgs(f.producer.address, 0n, 100n);
      expect(await f.certificate.countOf(Family.CLE)).to.equal(10n);
      expect(await f.ledger.totalConsumed()).to.equal(1000n);
    });

    it("fails with an insufficient balance: 99 units, none, or fewer than the count needs", async function () {
      const f = await loadFixture(withETT);
      const before = await energyState(f);
      await expect(f.app.connect(f.producer2).mintCLE(1, PROG_REC))
        .to.be.revertedWithCustomError(f.ledger, "InsufficientBalance")
        .withArgs(f.producer2.address, 99n, 100n);
      await expect(f.app.connect(f.stranger).mintCLE(1, PROG_REC))
        .to.be.revertedWithCustomError(f.ledger, "InsufficientBalance")
        .withArgs(f.stranger.address, 0n, 100n);
      await expect(f.app.connect(f.producer).mintCLE(11, PROG_REC))
        .to.be.revertedWithCustomError(f.ledger, "InsufficientBalance")
        .withArgs(f.producer.address, 1000n, 1100n);
      expect(await energyState(f)).to.deep.equal(before);

      // One more unit-worth of energy tips producer 2 over the line.
      await mintWindow(f, DEVICE_3, 10);
      await f.app.connect(f.producer2).mintCLE(1, PROG_REC);
      expect(await f.ledger.balanceOf(f.producer2.address)).to.equal(0n);
    });

    it("a producer can only spend its own ETT, and cannot declare a registry serial", async function () {
      const f = await loadFixture(withETT);
      // No 'from', no delegation, and no registry or serial argument: a serial cannot be squatted.
      const fn = f.app.interface.getFunction("mintCLE");
      expect(fn.inputs.map((i) => i.type)).to.deep.equal(["uint256", "bytes32"]);
      expect(f.app.interface.fragments.filter((x) => x.type === "function" && x.name === "mintCLE").length).to.equal(1);
      // The operator, the admin and the meter operator hold nothing and can mint nothing.
      for (const caller of [f.operator, f.energyAdmin, f.meterOp, f.attacker]) {
        await expect(f.app.connect(caller).mintCLE(1, PROG_REC)).to.be.revertedWithCustomError(f.ledger, "InsufficientBalance");
      }
      expect(await f.ledger.balanceOf(f.producer.address)).to.equal(1000n);
    });

    it("bounds the count: 1 to MAX_CLE_PER_CALL per call", async function () {
      const f = await loadFixture(withETT);
      const max = await f.app.MAX_CLE_PER_CALL();
      await mintWindow(f, DEVICE_1, Number(max) * 1000); // enough for one full call on top of the 1000
      await expect(f.app.connect(f.producer).mintCLE(0, PROG_REC))
        .to.be.revertedWithCustomError(f.app, "InvalidCount")
        .withArgs(0, max);
      await expect(f.app.connect(f.producer).mintCLE(max + 1n, PROG_REC))
        .to.be.revertedWithCustomError(f.app, "InvalidCount")
        .withArgs(max + 1n, max);
      await f.app.connect(f.producer).mintCLE(max, PROG_REC, { gasLimit: GAS_CEILING });
      expect(await f.certificate.countOf(Family.CLE)).to.equal(max);
      expect(await f.ledger.balanceOf(f.producer.address)).to.equal(1000n);
    });

    it("selling the certificate does not give ETT back, and ETT cannot follow the certificate", async function () {
      const f = await loadFixture(withETT);
      await f.app.connect(f.producer).mintCLE(1, PROG_REC);
      await f.certificate.connect(f.producer).transferFrom(f.producer.address, f.buyer.address, 1);
      expect(await f.ledger.balanceOf(f.producer.address)).to.equal(900n);
      expect(await f.ledger.balanceOf(f.buyer.address)).to.equal(0n);
      await f.certificate.connect(f.buyer).retire(1, id("retired"));
      expect(await f.ledger.totalConsumed()).to.equal(100n);
      expect(await f.ledger.totalMinted()).to.equal(1099n);
    });
  });

  describe("gas ceilings (measured, worst case)", function () {
    const report = (name, gas) => console.log(`        gas  ${name}: ${gas}`);

    it("mintCLE at MAX_CLE_PER_CALL stays under 8,000,000 gas, cold and warm", async function () {
      const f = await loadFixture(deployFixture);
      const max = await f.app.MAX_CLE_PER_CALL();
      await mintWindow(f, DEVICE_1, Number(max) * 2000); // exactly two full calls
      // Worst case: the very first certificates ever (every counter slot is written for the
      // first time) with a non-zero programme type (one more slot per certificate).
      const cold = await (await f.app.connect(f.producer).mintCLE(max, PROG_REC, { gasLimit: GAS_CEILING })).wait();
      const warm = await (await f.app.connect(f.producer).mintCLE(max, PROG_REC, { gasLimit: GAS_CEILING })).wait();
      report(`mintCLE(${max}) first ever`, cold.gasUsed);
      report(`mintCLE(${max}) later`, warm.gasUsed);
      expect(cold.gasUsed < GAS_CEILING, `cold ${cold.gasUsed}`).to.equal(true);
      expect(warm.gasUsed < GAS_CEILING, `warm ${warm.gasUsed}`).to.equal(true);
      expect(warm.gasUsed <= cold.gasUsed).to.equal(true);
      expect(await f.certificate.countOf(Family.CLE)).to.equal(max * 2n);
      expect(await f.ledger.balanceOf(f.producer.address)).to.equal(0n);
      // One more certificate per call is refused, whatever gas is offered.
      await expect(f.app.connect(f.producer).mintCLE(max + 1n, PROG_REC)).to.be.revertedWithCustomError(f.app, "InvalidCount");
    });

    it("submitMeterWindow, bindSerial and submitCarbonClaim are far below the ceiling", async function () {
      const f = await loadFixture(deployFixture);
      // Meter window: first of a device, appended, and inserted between two neighbours.
      const first = await (await (await mintWindow(f, DEVICE_1, 2000)).tx).wait();
      const w3 = { deviceId: DEVICE_1, windowStart: f.t0 + 7200, windowEnd: f.t0 + 10800, kWh: 1000 };
      const appended = await (await (await mintWindow(f, DEVICE_1, 1000, { window: w3 })).tx).wait();
      const w2 = { deviceId: DEVICE_1, windowStart: f.t0 + 3600, windowEnd: f.t0 + 7200, kWh: 1000 };
      const inserted = await (await (await mintWindow(f, DEVICE_1, 1000, { window: w2 })).tx).wait();
      report("submitMeterWindow (first window of a device)", first.gasUsed);
      report("submitMeterWindow (appended)", appended.gasUsed);
      report("submitMeterWindow (inserted between two)", inserted.gasUsed);

      await f.app.connect(f.producer).mintCLE(2, PROG_REC);
      const shortBind = await (await (await bindOk(f, 1, REG_IREC, "IREC-0001")).tx).wait();
      const longBind = await (await (await bindOk(f, 2, REG_IREC, LONG_SERIAL)).tx).wait();
      report("bindSerial (9-byte serial)", shortBind.gasUsed);
      report("bindSerial (128-byte serial)", longBind.gasUsed);

      const carbon = await (await (await issueCarbon(f)).tx).wait();
      const longCarbon = await (await (await issueCarbon(f, { serial: "8".repeat(128) })).tx).wait();
      report("submitCarbonClaim (69-byte serial, 2 attestations)", carbon.gasUsed);
      report("submitCarbonClaim (128-byte serial, 2 attestations)", longCarbon.gasUsed);

      for (const r of [first, appended, inserted, shortBind, longBind, carbon, longCarbon]) {
        expect(r.gasUsed < 2_000_000n, `gas ${r.gasUsed}`).to.equal(true);
      }
    });
  });

  describe("CLE: binding a registry serial is a PoV-verified action", function () {
    /// producer holds certificates #1..#3 (CLE, REC), producer2 holds #4 (CLE), and 700 / 0 ETT.
    async function withCLE() {
      const f = await withETT();
      await mintWindow(f, DEVICE_3, 10); // producer 2: 100 units
      await f.app.connect(f.producer).mintCLE(3, PROG_REC);
      await f.app.connect(f.producer2).mintCLE(1, NONE);
      return f;
    }

    it("binds the attested serial to the token, in one transaction, without touching anything else", async function () {
      const f = await loadFixture(withCLE);
      const b = binding(2, REG_IREC, "IREC-2025-000042");
      const ev = await bindEvidence(f, b);
      const before = await f.certificate.getCertificate(2);
      const recordsBefore = await f.gate.recordCount();

      const res = await bindResult(f, b, ev);
      expect(res.bound).to.equal(true);
      expect(res.outcome).to.equal(BigInt(Outcome.PASS));

      const tx = await submitBind(f, b, ev);
      const recordId = await f.gate.recordOf(ENERGY_APP, ev.claim.subject);
      expect(recordId).to.not.equal(NONE);
      await expect(tx).to.emit(f.app, "CLESerialBound").withArgs(2n, REG_IREC, recordId, PROG_REC, b.serial);
      // The application and the certificate contract name their events differently.
      expect(f.app.interface.getEvent("SerialBound")).to.equal(null);
      expect(f.certificate.interface.getEvent("CLESerialBound")).to.equal(null);
      await expect(tx).to.emit(f.certificate, "SerialBound").withArgs(2n, REG_IREC, b.serial, recordId);
      await expect(tx).to.emit(f.gate, "ClaimPassed");
      await expect(tx).to.not.emit(f.app, "SerialBindRejected");

      const c = await f.certificate.getCertificate(2);
      expect(c.registryId).to.equal(REG_IREC);
      expect(c.serial).to.equal(b.serial);
      expect(c.bindRecordId).to.equal(recordId);
      expect(await f.certificate.tokenOfSerial(REG_IREC, b.serial)).to.equal(2n);
      // Everything else is as it was: family, quantity, provenance, owner and the programme
      // type, which the registry attestor has now confirmed (it is part of what it signed).
      expect(c.family).to.equal(BigInt(Family.CLE));
      expect(c.quantity).to.equal(100n);
      expect(c.recordId).to.equal(NONE);
      expect(c.sourceConsumptionId).to.equal(before.sourceConsumptionId);
      expect(c.programmeType).to.equal(PROG_REC);
      expect(await f.certificate.ownerOf(2)).to.equal(f.producer.address);
      expect(await f.certificate.balanceOf(f.stranger.address)).to.equal(0n); // the submitter gets nothing
      // No ETT moved and no certificate was created.
      expect(await f.ledger.totalConsumed()).to.equal(400n);
      expect(await f.certificate.certificateCount()).to.equal(4n);
      // The other certificates are untouched.
      expect((await f.certificate.getCertificate(1)).serial).to.equal("");
      expect((await f.certificate.getCertificate(3)).serial).to.equal("");

      // The PoV record: this application, this token and serial, the binding schema and purpose.
      expect(await f.gate.recordCount()).to.equal(recordsBefore + 1n);
      const rec = await f.gate.getRecord(recordId);
      expect(rec.appId).to.equal(ENERGY_APP);
      expect(rec.subject).to.equal(bindSubject(2, REG_IREC, b.serial, PROG_REC));
      expect(rec.subject).to.equal(await f.app.bindSubjectOf(2, REG_IREC, b.serial, PROG_REC));
      expect(rec.subject).to.not.equal(await f.app.bindSubjectOf(2, REG_IREC, b.serial, PROG_GO));
      expect(rec.schemaId).to.equal(SCHEMA_BIND);
      expect(rec.povHash).to.equal(ev.povHash);
      expect(rec.factHash).to.equal(carbonFact(REG_IREC, b.serial));
      expect(rec.factHash).to.equal(await f.app.bindFactOf(REG_IREC, b.serial));
      expect(await f.app.bindFactOf(REG_IREC, b.serial)).to.equal(await f.app.carbonFactOf(REG_IREC, b.serial));
      expect(rec.factHash).to.equal(await f.certificate.serialKey(REG_IREC, b.serial));
      expect(rec.consumer).to.equal(await f.app.getAddress());
      expect(rec.status).to.equal(BigInt(RecordStatus.VALID));
      expect(rec.uniquenessKey).to.equal(
        ethers.keccak256(
          ethers.AbiCoder.defaultAbiCoder().encode(
            ["bytes32", "bytes32", "bytes32", "bytes32"],
            [NONE, FACT_REGISTRY_SERIAL, PURPOSE_CLE_BIND, rec.factHash]
          )
        )
      );
      const [attestors, roles] = await f.gate.getRecordAttestors(recordId);
      expect(attestors).to.deep.equal([f.registryAtt.address]);
      expect(roles).to.deep.equal([ROLE_REGISTRY]);
    });

    it("anyone may submit, whoever owns the certificate; a sold certificate can still be bound", async function () {
      const f = await loadFixture(withCLE);
      await f.certificate.connect(f.producer).transferFrom(f.producer.address, f.buyer.address, 1);
      const callers = [f.attacker, f.producer, f.buyer, f.registryAtt];
      const tokens = [1, 2, 3, 4];
      for (let i = 0; i < 4; i++) await bindOk(f, tokens[i], REG_IREC, `S-${i}`, { caller: callers[i] });
      for (let i = 0; i < 4; i++) expect(await f.certificate.tokenOfSerial(REG_IREC, `S-${i}`)).to.equal(BigInt(tokens[i]));
      expect(await f.certificate.ownerOf(1)).to.equal(f.buyer.address);
    });

    it("the squatting attack is gone: a producer cannot attach a serial without the registry's attestation", async function () {
      const f = await loadFixture(withCLE);
      const victim = carbonParams(f); // a genuine VERRA serial that will back a GRO
      const squat = binding(1, victim.registryId, victim.serial);
      // Self-signed, signed by another role, or not signed at all: rejected, serial still free.
      await expectBindRejected(f, squat, { povHash: id("e"), attestations: [] }, Outcome.FAIL_INCOMPLETE, "E_INSUFFICIENT_ATTESTATIONS", f.producer);
      const own = await bindEvidence(f, squat, { signers: [[f.producer, ROLE_REGISTRY]] });
      await expectBindRejected(f, squat, own, Outcome.FAIL_SIG, "E_ATTESTOR_UNKNOWN", f.producer);
      const meter = await bindEvidence(f, squat, { signers: [[f.meterOp, ROLE_REGISTRY]] });
      await expectBindRejected(f, squat, meter, Outcome.FAIL_SIG, "E_ATTESTOR_NOT_NETWORK_APPROVED", f.producer);
      const verifierAsRegistry = await bindEvidence(f, squat, { signers: [[f.verifier, ROLE_REGISTRY]] });
      await expectBindRejected(f, squat, verifierAsRegistry, Outcome.FAIL_SIG, "E_ROLE_NOT_ASSIGNED", f.producer);
      const verifierOnly = await bindEvidence(f, squat, { signers: [[f.verifier, ROLE_VERIFIER]] });
      await expectBindRejected(f, squat, verifierOnly, Outcome.FAIL_INCOMPLETE, "E_QUORUM_MISSING", f.producer);
      // The genuine holder of the serial is not blocked.
      await expect(submitCarbon(f, victim, await carbonEvidence(f, victim))).to.emit(f.app, "CarbonCertificateIssued");
    });

    it("caller errors revert and leave no trace", async function () {
      const f = await loadFixture(withCLE);
      const { p } = await issueCarbon(f); // #5, a GRO
      await bindOk(f, 1, REG_IREC, "TAKEN-BY-CLE");
      await f.certificate.connect(f.producer).retire(3, id("retired"));
      const before = await energyState(f);

      const good = async (b) => [b, await bindEvidence(f, b)];
      const cases = [
        [await good(binding(99, REG_IREC, "S-1")), f.certificate, "ERC721NonexistentToken", [99n]],
        [await good(binding(0, REG_IREC, "S-1")), f.certificate, "ERC721NonexistentToken", [0n]],
        [await good(binding(5, REG_IREC, "S-1")), f.app, "NotCLE", [5n]],
        [await good(binding(1, REG_IREC, "S-1")), f.app, "SerialAlreadyBound", [1n]],
        [await good(binding(1, REG_IREC, "TAKEN-BY-CLE")), f.app, "SerialAlreadyBound", [1n]],
        [await good(binding(3, REG_IREC, "S-1")), f.app, "CertificateIsRetired", [3n]],
        [await good(binding(2, NONE, "S-1")), f.app, "ZeroRegistryId", []],
        [await good(binding(2, id("registry.unlisted"), "S-1")), f.app, "RegistryNotAllowed", [id("registry.unlisted")]],
        [await good(binding(2, REG_IREC, "")), f.app, "EmptySerial", []],
        [await good(binding(2, REG_IREC, "X".repeat(129))), f.app, "SerialTooLong", [129n, 128n]],
        [await good(binding(2, REG_IREC, "s-1")), f.app, "SerialNotCanonical", []],
        [await good(binding(2, REG_IREC, "TAKEN-BY-CLE")), f.app, "SerialAlreadyUsed", [REG_IREC, "TAKEN-BY-CLE", 1n]],
        [await good(binding(2, p.registryId, p.serial)), f.app, "SerialAlreadyUsed", [p.registryId, p.serial, 5n]],
      ];
      for (const [[b, ev], contract, error, args] of cases) {
        await expect(submitBind(f, b, ev), `${error} token ${b.tokenId}`)
          .to.be.revertedWithCustomError(contract, error)
          .withArgs(...args);
      }
      expect(await energyState(f)).to.deep.equal(before);
      // The longest serial the certificate contract accepts binds.
      await expect((await bindOk(f, 2, REG_IREC, LONG_SERIAL)).tx).to.emit(f.app, "CLESerialBound");
    });

    it("reverts until a binding schema is configured", async function () {
      const f = await loadFixture(deployBare);
      await f.app.connect(f.energyAdmin).setMeterSchema(ethers.id("schema.energy.meter_window.v1"));
      await f.app.connect(f.energyAdmin).grantRole(await f.app.OPERATOR_ROLE(), f.operator.address);
      await f.app.connect(f.energyAdmin).setRegistryAllowed(REG_IREC, true);
      await f.app.connect(f.energyAdmin).setEnergyProgramme(PROG_REC, true);
      f.t0 = (await time.latest()) - 86400;
      f.validFrom = f.t0;
      await registerDevice(f, DEVICE_1, f.producer);
      await mintWindow(f, DEVICE_1, 1000);
      await f.app.connect(f.producer).mintCLE(1, PROG_REC);

      const b = binding(1, REG_IREC, "S-1");
      const ev = await bindEvidence(f, b);
      expect(await f.app.serialBindSchemaId()).to.equal(NONE);
      await expect(submitBind(f, b, ev)).to.be.revertedWithCustomError(f.app, "SchemaNotConfigured");
      await expect(f.app.connect(f.energyAdmin).setSerialBindSchema(SCHEMA_BIND))
        .to.emit(f.app, "SerialBindSchemaSet")
        .withArgs(SCHEMA_BIND);
      await expect(submitBind(f, b, ev)).to.emit(f.app, "CLESerialBound");
    });

    it("attestations cannot be reused for another token, serial, registry or evidence", async function () {
      const f = await loadFixture(withCLE);
      const b = binding(2, REG_IREC, "IREC-7");
      const ev = await bindEvidence(f, b);
      const tampered = [
        { tokenId: 1 }, // the same producer's other certificate
        { tokenId: 4 }, // another producer's certificate: stealing the serial by front-running
        { serial: "IREC-8" },
        { serial: "IREC-70" },
        { registryId: REG_VERRA },
      ];
      for (const overrides of tampered) {
        await expectBindRejected(f, { ...b, ...overrides }, ev, Outcome.FAIL_SIG, "E_SIG_INVALID", f.attacker);
      }
      await expectBindRejected(f, b, { ...ev, povHash: id("swapped") }, Outcome.FAIL_SIG, "E_SIG_INVALID");
      // Attestations made for a GRO of the same serial do not bind it to a CLE, and vice versa.
      const p = carbonParams(f, { registryId: REG_IREC, serial: "IREC-7" });
      const groEv = await carbonEvidence(f, p);
      await expectBindRejected(f, b, groEv, Outcome.FAIL_SIG, "E_SIG_INVALID");
      const before = await energyState(f);
      await expect(submitCarbon(f, p, { povHash: ev.povHash, attestations: ev.attestations })).to.emit(f.app, "CarbonClaimRejected");
      expect(await energyState(f)).to.deep.equal(before);
      // The untouched claim still goes through.
      await expect(submitBind(f, b, ev)).to.emit(f.app, "CLESerialBound");
    });

    it("stale attestations, a suspended registry, another application's attestor and a deactivated schema are rejected", async function () {
      const f = await loadFixture(withCLE);
      const b = binding(1, REG_IREC, "IREC-9");
      const now = await time.latest();
      const stale = await bindEvidence(f, b, { issuedAt: now - 86401, expiresAt: now + 3600 });
      await expectBindRejected(f, b, stale, Outcome.FAIL_STALE, "E_STALE_ATTESTATION");
      const expired = await bindEvidence(f, b, { issuedAt: now - 10, expiresAt: now - 1 });
      await expectBindRejected(f, b, expired, Outcome.FAIL_STALE, "E_EXPIRED_ATTESTATION");
      const foreign = await bindEvidence(f, b, { signers: [[f.foreignAttestor, ROLE_REGISTRY]] });
      await expectBindRejected(f, b, foreign, Outcome.FAIL_SIG, "E_ATTESTOR_UNKNOWN");

      const ev = await bindEvidence(f, b);
      // (a network-wide suspension: it can be lifted again; an application's suspension cannot)
      await f.registry.connect(f.netAdmin).setNetworkSuspended(f.registryAtt.address, true, "audit");
      await expectBindRejected(f, b, ev, Outcome.FAIL_REVOKED, "E_ATTESTOR_NOT_ACTIVE");
      await f.registry.connect(f.netAdmin).setNetworkSuspended(f.registryAtt.address, false, "ok");

      await f.registry.connect(f.appOwner).deactivateSchema(ENERGY_APP, SCHEMA_BIND);
      await expectBindRejected(f, b, ev, Outcome.FAIL_INCOMPLETE, "E_SCHEMA_NOT_FOUND");
      // A new schema version (here: the verifier must co-sign) brings binding back.
      await f.registry
        .connect(f.appOwner)
        .setSchema(ENERGY_APP, SCHEMA_BIND_V2, bindSchema({ requiredRoles: [ROLE_VERIFIER, ROLE_REGISTRY], minAttestations: 2 }));
      await f.app.connect(f.energyAdmin).setSerialBindSchema(SCHEMA_BIND_V2);
      const alone = await bindEvidence(f, b, { schemaId: SCHEMA_BIND_V2 });
      await expectBindRejected(f, b, alone, Outcome.FAIL_INCOMPLETE, "E_INSUFFICIENT_ATTESTATIONS");
      const both = await bindEvidence(f, b, {
        schemaId: SCHEMA_BIND_V2,
        signers: [[f.verifier, ROLE_VERIFIER], [f.registryAtt, ROLE_REGISTRY]],
      });
      await expect(submitBind(f, b, both)).to.emit(f.app, "CLESerialBound");
    });

    it("a rejected binding can be submitted again with good evidence", async function () {
      const f = await loadFixture(withCLE);
      const b = binding(1, REG_IREC, "IREC-10");
      await expectBindRejected(f, b, { povHash: id("e"), attestations: [] }, Outcome.FAIL_INCOMPLETE, "E_INSUFFICIENT_ATTESTATIONS");
      await expect(submitBind(f, b, await bindEvidence(f, b))).to.emit(f.app, "CLESerialBound");
    });

    it("anywhere: a serial bound through another application under the same purpose is FAIL_DUPLICATE here", async function () {
      const f = await loadFixture(withCLE);
      const b = binding(1, REG_IREC, "IREC-11");
      const foreignClaim = {
        appId: OTHER_APP,
        subject: id("other subject"),
        schemaId: OTHER_SCHEMA_BIND,
        povHash: id("other evidence"),
        factHash: carbonFact(b.registryId, b.serial),
      };
      const now = await time.latest();
      const att = await signAttestation(f.foreignAttestor, f.gate, foreignClaim, ROLE_REGISTRY, now, now + 3600);
      await f.gate.connect(f.rawConsumer).verify(foreignClaim, [att]);
      await expectBindRejected(f, b, await bindEvidence(f, b), Outcome.FAIL_DUPLICATE, "E_FACT_ALREADY_CLAIMED");
    });

    it("a revoked binding record does not free the serial or the certificate", async function () {
      const f = await loadFixture(withCLE);
      const { b, ev } = await bindOk(f, 1, REG_IREC, "IREC-12");
      const recordId = await f.gate.recordOf(ENERGY_APP, ev.claim.subject);
      await f.gate.connect(f.appOwner).revoke(recordId, "registry cancelled the certificate");
      const again = binding(2, REG_IREC, "IREC-12");
      await expect(submitBind(f, again, await bindEvidence(f, again))).to.be.revertedWithCustomError(f.app, "SerialAlreadyUsed");
      await expect(submitBind(f, b, await bindEvidence(f, b))).to.be.revertedWithCustomError(f.app, "SerialAlreadyBound");
      expect((await f.certificate.getCertificate(1)).serial).to.equal("IREC-12");
    });

    it("the same serial text under two registries binds to two certificates", async function () {
      const f = await loadFixture(withCLE);
      await bindOk(f, 1, REG_IREC, "SHARED-1");
      await bindOk(f, 2, REG_VERRA, "SHARED-1");
      expect(await f.certificate.tokenOfSerial(REG_IREC, "SHARED-1")).to.equal(1n);
      expect(await f.certificate.tokenOfSerial(REG_VERRA, "SHARED-1")).to.equal(2n);
    });
  });

  describe("GRO: one certificate per attested registry serial", function () {
    it("issues one GRO carrying the attested tonnes to the beneficiary, in one transaction", async function () {
      const f = await loadFixture(deployFixture);
      const p = carbonParams(f);
      const ev = await carbonEvidence(f, p);

      const res = await carbonResult(f, p, ev);
      expect(res.issued).to.equal(true);
      expect(res.outcome).to.equal(BigInt(Outcome.PASS));
      expect(res.tokenId).to.equal(1n);

      const tx = await submitCarbon(f, p, ev);
      const recordId = await f.gate.recordOf(ENERGY_APP, ev.claim.subject);
      expect(recordId).to.not.equal(NONE);
      await expect(tx)
        .to.emit(f.app, "CarbonCertificateIssued")
        .withArgs(1n, p.beneficiary, recordId, 250n, PROG_VCU, REG_VERRA, p.serial, p.projectId, 2025);
      await expect(tx)
        .to.emit(f.certificate, "CertificateMinted")
        .withArgs(1n, p.beneficiary, Family.GRO, 250n, PROG_VCU, REG_VERRA, p.serial, recordId, 0n);
      await expect(tx).to.emit(f.gate, "ClaimPassed");

      expect(await f.certificate.ownerOf(1)).to.equal(f.beneficiary.address);
      expect(await f.certificate.balanceOf(f.stranger.address)).to.equal(0n); // the submitter gets nothing
      const c = await f.certificate.getCertificate(1);
      expect(c.family).to.equal(BigInt(Family.GRO));
      expect(c.quantity).to.equal(250n);
      expect(c.programmeType).to.equal(PROG_VCU);
      expect(c.registryId).to.equal(REG_VERRA);
      expect(c.serial).to.equal(p.serial);
      expect(c.recordId).to.equal(recordId);
      expect(c.sourceConsumptionId).to.equal(0n);
      expect(c.issuedTo).to.equal(f.beneficiary.address);
      expect(c.mintedAt).to.equal(BigInt(await time.latest()));
      expect(await f.certificate.countOf(Family.GRO)).to.equal(1n);
      expect(await f.certificate.quantityOf(Family.GRO)).to.equal(250n);
      expect(await f.certificate.serialUsed(REG_VERRA, p.serial)).to.equal(true);

      const issue = await f.app.getCarbonIssue(1);
      expect(issue.projectId).to.equal(p.projectId);
      expect(issue.vintage).to.equal(2025n);
      expect(issue.povHash).to.equal(ev.povHash);
      expect(issue.recordId).to.equal(recordId);
      expect(issue.beneficiary).to.equal(f.beneficiary.address);

      // No ETT is involved.
      expect(await f.ledger.totalMinted()).to.equal(0n);
      expect(await f.ledger.totalConsumed()).to.equal(0n);

      // The PoV record and its global key (registry + serial).
      const rec = await f.gate.getRecord(recordId);
      expect(rec.appId).to.equal(ENERGY_APP);
      expect(rec.subject).to.equal(carbonSubject(p));
      expect(rec.subject).to.equal(
        await f.app.carbonSubjectOf(
          p.projectId, p.vintage, p.registryId, p.serial, p.tCO2Amount, p.beneficiary, p.programmeType
        )
      );
      expect(rec.schemaId).to.equal(SCHEMA_CARBON);
      expect(rec.factHash).to.equal(carbonFact(REG_VERRA, p.serial));
      expect(rec.factHash).to.equal(await f.app.carbonFactOf(REG_VERRA, p.serial));
      expect(rec.consumer).to.equal(await f.app.getAddress());
      expect(rec.status).to.equal(BigInt(RecordStatus.VALID));
      expect(rec.uniquenessKey).to.equal(
        ethers.keccak256(
          ethers.AbiCoder.defaultAbiCoder().encode(
            ["bytes32", "bytes32", "bytes32", "bytes32"],
            [NONE, FACT_REGISTRY_SERIAL, PURPOSE_GRO_ISSUE, rec.factHash]
          )
        )
      );
      const [attestors, roles] = await f.gate.getRecordAttestors(recordId);
      expect(attestors).to.deep.equal([f.verifier.address, f.registryAtt.address]);
      expect(roles).to.deep.equal([ROLE_VERIFIER, ROLE_REGISTRY]);
    });

    it("anyone may submit; several serials, registries and beneficiaries", async function () {
      const f = await loadFixture(deployFixture);
      await issueCarbon(f, {}, { caller: f.beneficiary });
      await issueCarbon(f, { serial: "VCS-2", tCO2Amount: 1n, beneficiary: f.buyer.address }, { caller: f.attacker });
      await issueCarbon(f, { serial: "VCS-2", registryId: REG_IREC, tCO2Amount: 1_000_000n }, { caller: f.verifier });
      expect(await f.certificate.countOf(Family.GRO)).to.equal(3n);
      expect(await f.certificate.quantityOf(Family.GRO)).to.equal(1_000_251n);
      expect(await f.certificate.ownerOf(2)).to.equal(f.buyer.address);
      expect(await f.certificate.balanceOf(f.beneficiary.address)).to.equal(2n);
      expect(await f.certificate.balanceOf(f.attacker.address)).to.equal(0n);
    });

    it("caller errors revert", async function () {
      const f = await loadFixture(deployFixture);
      const before = await energyState(f);
      const cases = [
        [{ beneficiary: ethers.ZeroAddress }, "ZeroAddress"],
        [{ tCO2Amount: 0n }, "ZeroAmount"],
        [{ registryId: NONE }, "ZeroRegistryId"],
        [{ registryId: id("registry.unlisted") }, "RegistryNotAllowed"],
        [{ serial: "" }, "EmptySerial"],
        [{ serial: "X".repeat(129) }, "SerialTooLong"],
        [{ serial: "vcs-1" }, "SerialNotCanonical"],
      ];
      for (const [overrides, error] of cases) {
        const p = carbonParams(f, overrides);
        const ev = await carbonEvidence(f, p);
        await expect(submitCarbon(f, p, ev), error).to.be.revertedWithCustomError(f.app, error);
      }
      expect(await energyState(f)).to.deep.equal(before);
    });

    it("reverts until a carbon schema is configured", async function () {
      const f = await loadFixture(deployBare);
      const p = carbonParams(f);
      const ev = await carbonEvidence(f, p);
      // Nothing is accepted until the admin has listed the registry, either.
      await expect(submitCarbon(f, p, ev)).to.be.revertedWithCustomError(f.app, "RegistryNotAllowed").withArgs(REG_VERRA);
      await f.app.connect(f.energyAdmin).setRegistryAllowed(REG_VERRA, true);
      await expect(submitCarbon(f, p, ev)).to.be.revertedWithCustomError(f.app, "SchemaNotConfigured");
      await expect(f.app.connect(f.energyAdmin).setCarbonSchema(SCHEMA_CARBON))
        .to.emit(f.app, "CarbonSchemaSet")
        .withArgs(SCHEMA_CARBON);
      await expect(submitCarbon(f, p, ev)).to.emit(f.app, "CarbonCertificateIssued");
    });

    it("needs BOTH a verifier and a registry attestation", async function () {
      const f = await loadFixture(deployFixture);
      const p = carbonParams(f);
      await expectCarbonRejected(f, p, { povHash: id("e"), attestations: [] }, Outcome.FAIL_INCOMPLETE, "E_INSUFFICIENT_ATTESTATIONS");
      const onlyVerifier = await carbonEvidence(f, p, { signers: [[f.verifier, ROLE_VERIFIER]] });
      await expectCarbonRejected(f, p, onlyVerifier, Outcome.FAIL_INCOMPLETE, "E_INSUFFICIENT_ATTESTATIONS");
      const onlyRegistry = await carbonEvidence(f, p, { signers: [[f.registryAtt, ROLE_REGISTRY]] });
      await expectCarbonRejected(f, p, onlyRegistry, Outcome.FAIL_INCOMPLETE, "E_INSUFFICIENT_ATTESTATIONS");
    });

    it("the two attestations must come from two organisations", async function () {
      const f = await loadFixture(deployFixture);
      const p = carbonParams(f);
      const sameOrg = await carbonEvidence(f, p, {
        signers: [[f.verifier, ROLE_VERIFIER], [f.verifierOrgRegistry, ROLE_REGISTRY]],
      });
      await expectCarbonRejected(f, p, sameOrg, Outcome.FAIL_CONFLICT, "E_SAME_ORG_DUPLICATE");
      const twice = await carbonEvidence(f, p, { signers: [[f.verifier, ROLE_VERIFIER], [f.verifier, ROLE_VERIFIER]] });
      await expectCarbonRejected(f, p, twice, Outcome.FAIL_CONFLICT, "E_DUPLICATE_ATTESTOR");
    });

    it("roles cannot be borrowed: a meter operator or a verifier posing as the registry", async function () {
      const f = await loadFixture(deployFixture);
      const p = carbonParams(f);
      const meter = await carbonEvidence(f, p, { signers: [[f.verifier, ROLE_VERIFIER], [f.meterOp, ROLE_REGISTRY]] });
      await expectCarbonRejected(f, p, meter, Outcome.FAIL_SIG, "E_ATTESTOR_NOT_NETWORK_APPROVED");
      const verifierTwice = await carbonEvidence(f, p, {
        signers: [[f.registryAtt, ROLE_VERIFIER], [f.verifier, ROLE_REGISTRY]],
      });
      await expectCarbonRejected(f, p, verifierTwice, Outcome.FAIL_SIG, "E_ROLE_NOT_ASSIGNED");
      // Two genuine attestors (the meter operator now approved by the network for this fact
      // type as well), but the registry seat is not covered.
      await f.registry.connect(f.netAdmin).setFactTypeAttestor(FACT_REGISTRY_SERIAL, f.meterOp.address, true);
      const noRegistry = await carbonEvidence(f, p, {
        signers: [[f.verifier, ROLE_VERIFIER], [f.meterOp, ROLE_METER_OPERATOR]],
      });
      await expectCarbonRejected(f, p, noRegistry, Outcome.FAIL_INCOMPLETE, "E_QUORUM_MISSING");
      const strangers = await carbonEvidence(f, p, { signers: [[f.attacker, ROLE_VERIFIER], [f.stranger, ROLE_REGISTRY]] });
      await expectCarbonRejected(f, p, strangers, Outcome.FAIL_SIG, "E_ATTESTOR_UNKNOWN");
    });

    it("attestations cannot be reused for another amount, beneficiary, serial, registry, project, vintage or programme", async function () {
      const f = await loadFixture(deployFixture);
      const p = carbonParams(f);
      const ev = await carbonEvidence(f, p);
      const tampered = [
        { tCO2Amount: 251n },
        { tCO2Amount: 250_000n },
        { beneficiary: f.attacker.address }, // front-running the genuine submission
        { serial: p.serial + "1" },
        { registryId: REG_IREC },
        { projectId: id("project.other") },
        { vintage: 2024 },
        { programmeType: PROG_REC },
      ];
      for (const overrides of tampered) {
        await expectCarbonRejected(f, { ...p, ...overrides }, ev, Outcome.FAIL_SIG, "E_SIG_INVALID");
      }
      await expectCarbonRejected(f, p, { ...ev, povHash: id("swapped") }, Outcome.FAIL_SIG, "E_SIG_INVALID");
      // The untouched claim still goes through.
      await expect(submitCarbon(f, p, ev)).to.emit(f.app, "CarbonCertificateIssued");
    });

    it("the programme type is attested: a changed programmeType fails FAIL_SIG, also for a front-runner", async function () {
      const f = await loadFixture(deployFixture);
      const p = carbonParams(f); // attested as VCU
      const ev = await carbonEvidence(f, p);
      // The subject depends on the programme type …
      const subjectOf = (programmeType) =>
        f.app.carbonSubjectOf(p.projectId, p.vintage, p.registryId, p.serial, p.tCO2Amount, p.beneficiary, programmeType);
      expect(await subjectOf(PROG_VCU)).to.equal(ev.claim.subject);
      expect(await subjectOf(PROG_REC)).to.not.equal(ev.claim.subject);
      expect(await subjectOf(NONE)).to.not.equal(ev.claim.subject);

      // … so whoever submits the genuine attestations with another label gets a verdict, no
      // certificate: the label can no longer be fixed by submitting first.
      for (const programmeType of [id("SOMETHING_ELSE"), PROG_REC, NONE]) {
        await expectCarbonRejected(f, { ...p, programmeType }, ev, Outcome.FAIL_SIG, "E_SIG_INVALID", f.attacker);
      }
      expect(await f.certificate.certificateCount()).to.equal(0n);

      // The attested label still goes through afterwards, and is what the certificate carries.
      const tx = await submitCarbon(f, p, ev, f.attacker);
      const recordId = await f.gate.recordOf(ENERGY_APP, ev.claim.subject);
      await expect(tx)
        .to.emit(f.app, "CarbonCertificateIssued")
        .withArgs(1n, p.beneficiary, recordId, 250n, PROG_VCU, REG_VERRA, p.serial, p.projectId, 2025);
      expect(await f.certificate.ownerOf(1)).to.equal(f.beneficiary.address);
      expect((await f.certificate.getCertificate(1)).programmeType).to.equal(PROG_VCU);
      // Another programme for the same serial, genuinely attested, is too late: the serial is used.
      const other = { ...p, programmeType: PROG_REC };
      await expect(submitCarbon(f, other, await carbonEvidence(f, other))).to.be.revertedWithCustomError(f.app, "SerialAlreadyUsed");
    });

    it("a GRO's programme type is attested, deliberately not checked against the energy-programme allow-list (spec §8.3, D-31)", async function () {
      const f = await loadFixture(deployFixture);
      const p = carbonParams(f); // attested as VCU, a carbon programme
      // VCU is not (and must not need to be) an allowed ENERGY programme: that list is for CLE labels.
      expect(await f.app.energyProgrammeAllowed(PROG_VCU)).to.equal(false);
      await expect(submitCarbon(f, p, await carbonEvidence(f, p))).to.emit(f.app, "CarbonCertificateIssued");
      expect((await f.certificate.getCertificate(1)).programmeType).to.equal(PROG_VCU);
      // Withdrawing an energy programme from the list does not affect a GRO labelled with it either:
      // whatever the attestors signed is what the certificate carries.
      const q = { ...p, serial: p.serial.slice(0, -1) + "1", programmeType: PROG_REC };
      await f.app.connect(f.energyAdmin).setEnergyProgramme(PROG_REC, false);
      await expect(submitCarbon(f, q, await carbonEvidence(f, q))).to.emit(f.app, "CarbonCertificateIssued");
      expect((await f.certificate.getCertificate(2)).programmeType).to.equal(PROG_REC);
    });

    it("stale attestations, a suspended attestor and a deactivated schema are rejected", async function () {
      const f = await loadFixture(deployFixture);
      const p = carbonParams(f);
      const now = await time.latest();
      const stale = await carbonEvidence(f, p, { issuedAt: now - 86401, expiresAt: now + 3600 });
      await expectCarbonRejected(f, p, stale, Outcome.FAIL_STALE, "E_STALE_ATTESTATION");
      const expired = await carbonEvidence(f, p, { issuedAt: now - 10, expiresAt: now - 1 });
      await expectCarbonRejected(f, p, expired, Outcome.FAIL_STALE, "E_EXPIRED_ATTESTATION");

      const ev = await carbonEvidence(f, p);
      // (a network-wide suspension: it can be lifted again; an application's suspension cannot)
      await f.registry.connect(f.netAdmin).setNetworkSuspended(f.registryAtt.address, true, "audit");
      const res = await carbonResult(f, p, ev);
      expect(res.issued).to.equal(false);
      expect(res.outcome).to.equal(BigInt(Outcome.FAIL_REVOKED));
      await expect(submitCarbon(f, p, ev)).to.emit(f.app, "CarbonClaimRejected");
      expect(await f.certificate.certificateCount()).to.equal(0n);
      await f.registry.connect(f.netAdmin).setNetworkSuspended(f.registryAtt.address, false, "ok");

      await f.registry.connect(f.appOwner).deactivateSchema(ENERGY_APP, SCHEMA_CARBON);
      await expectCarbonRejected(f, p, ev, Outcome.FAIL_INCOMPLETE, "E_SCHEMA_NOT_FOUND");

      // A new schema version brings the stream back.
      await f.registry.connect(f.appOwner).setSchema(ENERGY_APP, SCHEMA_CARBON_V2, carbonSchema());
      await f.app.connect(f.energyAdmin).setCarbonSchema(SCHEMA_CARBON_V2);
      const ev2 = await carbonEvidence(f, p, { schemaId: SCHEMA_CARBON_V2 });
      await expect(submitCarbon(f, p, ev2)).to.emit(f.app, "CarbonCertificateIssued");
    });

    it("an attestor of another application cannot issue a GRO", async function () {
      const f = await loadFixture(deployFixture);
      const p = carbonParams(f);
      const foreign = await carbonEvidence(f, p, {
        signers: [[f.foreignAttestor, ROLE_VERIFIER], [f.registryAtt, ROLE_REGISTRY]],
      });
      await expectCarbonRejected(f, p, foreign, Outcome.FAIL_SIG, "E_ATTESTOR_UNKNOWN");
    });

    it("the same serial cannot be issued twice", async function () {
      const f = await loadFixture(deployFixture);
      const { p, ev } = await issueCarbon(f);
      const before = await energyState(f);
      // identical resubmission
      await expect(submitCarbon(f, p, ev))
        .to.be.revertedWithCustomError(f.app, "SerialAlreadyUsed")
        .withArgs(REG_VERRA, p.serial, 1n);
      // freshly attested, other amount, other beneficiary, other project
      const again = { ...p, tCO2Amount: 9n, beneficiary: f.buyer.address, projectId: id("project.2") };
      await expect(submitCarbon(f, again, await carbonEvidence(f, again)))
        .to.be.revertedWithCustomError(f.app, "SerialAlreadyUsed")
        .withArgs(REG_VERRA, p.serial, 1n);
      expect(await energyState(f)).to.deep.equal(before);
    });

    it("anywhere: a serial claimed through another application is FAIL_DUPLICATE here", async function () {
      const f = await loadFixture(deployFixture);
      const p = carbonParams(f);
      const foreignClaim = {
        appId: OTHER_APP,
        subject: id("other subject"),
        schemaId: OTHER_SCHEMA_CARBON,
        povHash: id("other evidence"),
        factHash: carbonFact(p.registryId, p.serial),
      };
      const now = await time.latest();
      const att = await signAttestation(f.foreignAttestor, f.gate, foreignClaim, ROLE_VERIFIER, now, now + 3600);
      await f.gate.connect(f.rawConsumer).verify(foreignClaim, [att]);
      expect(await f.gate.recordCount()).to.equal(1n);

      await expectCarbonRejected(f, p, await carbonEvidence(f, p), Outcome.FAIL_DUPLICATE, "E_FACT_ALREADY_CLAIMED");
    });

    it("a revoked GRO record does not free the serial", async function () {
      const f = await loadFixture(deployFixture);
      const { p, ev } = await issueCarbon(f);
      const recordId = await f.gate.recordOf(ENERGY_APP, ev.claim.subject);
      await f.gate.connect(f.appOwner).revoke(recordId, "registry cancelled the units");
      await expect(submitCarbon(f, p, await carbonEvidence(f, p))).to.be.revertedWithCustomError(f.app, "SerialAlreadyUsed");
      expect(await f.certificate.countOf(Family.GRO)).to.equal(1n);
    });
  });

  describe("a registry serial is unique across families (EnergyCertificate is the single source of truth)", function () {
    /// producer holds CLE #1 and #2.
    async function withTwoCLE() {
      const f = await withETT();
      await f.app.connect(f.producer).mintCLE(2, PROG_REC);
      return f;
    }

    it("GRO first: a serial that backs a GRO cannot be bound to a CLE, even with genuine attestations", async function () {
      const f = await loadFixture(withTwoCLE);
      const { p } = await issueCarbon(f); // #3
      const before = await energyState(f);
      const b = binding(1, p.registryId, p.serial);
      const ev = await bindEvidence(f, b); // the registry really signed it
      await expect(submitBind(f, b, ev))
        .to.be.revertedWithCustomError(f.app, "SerialAlreadyUsed")
        .withArgs(p.registryId, p.serial, 3n);
      expect(await energyState(f)).to.deep.equal(before);
      // The gate was not asked: no record under the binding purpose.
      expect(await f.gate.recordOf(ENERGY_APP, ev.claim.subject)).to.equal(NONE);
      expect(await f.certificate.tokenOfSerial(p.registryId, p.serial)).to.equal(3n);
      expect((await f.certificate.getCertificate(1)).serial).to.equal("");
    });

    it("CLE first: a serial bound to a CLE cannot be issued as a GRO, even with genuine attestations", async function () {
      const f = await loadFixture(withTwoCLE);
      const p = carbonParams(f);
      await bindOk(f, 1, p.registryId, p.serial);
      const before = await energyState(f);
      const ev = await carbonEvidence(f, p);
      await expect(submitCarbon(f, p, ev))
        .to.be.revertedWithCustomError(f.app, "SerialAlreadyUsed")
        .withArgs(p.registryId, p.serial, 1n);
      expect(await energyState(f)).to.deep.equal(before);
      // The gate was not asked: no record, and the GRO key of the serial is still free there.
      expect(await f.gate.recordOf(ENERGY_APP, ev.claim.subject)).to.equal(NONE);
      expect(await f.certificate.countOf(Family.GRO)).to.equal(0n);
      const holder = await f.certificate.tokenOfSerial(p.registryId, p.serial);
      expect(holder).to.equal(1n);
      expect((await f.certificate.getCertificate(holder)).family).to.equal(BigInt(Family.CLE));
    });

    it("the gate alone would allow both (different purposes, different keys): the certificate contract is what stops it", async function () {
      const f = await loadFixture(withTwoCLE);
      const p = carbonParams(f);
      const key = (purpose) =>
        ethers.keccak256(
          ethers.AbiCoder.defaultAbiCoder().encode(
            ["bytes32", "bytes32", "bytes32", "bytes32"],
            [NONE, FACT_REGISTRY_SERIAL, purpose, carbonFact(p.registryId, p.serial)]
          )
        );
      expect(key(PURPOSE_GRO_ISSUE)).to.not.equal(key(PURPOSE_CLE_BIND));
      await issueCarbon(f);
      expect(await f.oneClaim.isClaimed(key(PURPOSE_GRO_ISSUE))).to.equal(true);
      expect(await f.oneClaim.isClaimed(key(PURPOSE_CLE_BIND))).to.equal(false);
      // … and yet the binding is refused, by the serial mapping.
      const b = binding(1, p.registryId, p.serial);
      await expect(submitBind(f, b, await bindEvidence(f, b))).to.be.revertedWithCustomError(f.app, "SerialAlreadyUsed");
      expect(await f.oneClaim.isClaimed(key(PURPOSE_CLE_BIND))).to.equal(false);

      // The other order, on another serial.
      const q = carbonParams(f, { serial: "VCS-OTHER" });
      await bindOk(f, 2, q.registryId, q.serial);
      expect(await f.oneClaim.isClaimed(key(PURPOSE_CLE_BIND))).to.equal(false);
      await expect(submitCarbon(f, q, await carbonEvidence(f, q))).to.be.revertedWithCustomError(f.app, "SerialAlreadyUsed");
    });

    it("the same serial text under two registries can back one of each", async function () {
      const f = await loadFixture(withTwoCLE);
      await bindOk(f, 1, REG_IREC, "SHARED-1");
      await issueCarbon(f, { registryId: REG_VERRA, serial: "SHARED-1" });
      expect(await f.certificate.tokenOfSerial(REG_IREC, "SHARED-1")).to.equal(1n);
      expect(await f.certificate.tokenOfSerial(REG_VERRA, "SHARED-1")).to.equal(3n);
    });
  });
  describe("F3: registry ids are allow-listed and serials have one spelling", function () {
    const SERIAL = "9344-82392411-82392660-VCS-VCU-262-VER-BR-14-1686-01012025-31122025-0";

    it("only the admin lists registries; zero is refused; delisting stops new serials and keeps old ones", async function () {
      const f = await loadFixture(deployFixture);
      const NEW = id("registry.GOLD-STANDARD");
      const admin = await f.app.DEFAULT_ADMIN_ROLE();
      for (const caller of [f.operator, f.appOwner, f.netAdmin, f.registryAtt, f.stranger]) {
        await expect(f.app.connect(caller).setRegistryAllowed(NEW, true))
          .to.be.revertedWithCustomError(f.app, "AccessControlUnauthorizedAccount")
          .withArgs(caller.address, admin);
      }
      await expect(f.app.connect(f.energyAdmin).setRegistryAllowed(NONE, true)).to.be.revertedWithCustomError(f.app, "ZeroRegistryId");
      expect(await f.app.registryAllowed(NEW)).to.equal(false);
      expect(await f.app.registryAllowed(REG_VERRA)).to.equal(true);
      await expect(f.app.connect(f.energyAdmin).setRegistryAllowed(NEW, true)).to.emit(f.app, "RegistryAllowedSet").withArgs(NEW, true);
      await issueCarbon(f, { registryId: NEW, serial: "GS-1" });

      await expect(f.app.connect(f.energyAdmin).setRegistryAllowed(NEW, false)).to.emit(f.app, "RegistryAllowedSet").withArgs(NEW, false);
      const p = carbonParams(f, { registryId: NEW, serial: "GS-2" });
      await expect(submitCarbon(f, p, await carbonEvidence(f, p))).to.be.revertedWithCustomError(f.app, "RegistryNotAllowed").withArgs(NEW);
      expect(await f.certificate.tokenOfSerial(NEW, "GS-1")).to.equal(1n);
    });

    it("F3c regression: the same serial under another spelling of the registry id gets neither a GRO nor a bound CLE", async function () {
      const f = await loadFixture(withETT);
      const serial = "VCS-0001";
      await issueCarbon(f, { serial, registryId: REG_VERRA });
      await f.app.connect(f.producer).mintCLE(1, PROG_REC);
      const cle = await f.certificate.certificateCount();
      const other = id("registry.Verra"); // not id("registry.VERRA")
      const b = binding(cle, other, serial);
      await expect(submitBind(f, b, await bindEvidence(f, b))).to.be.revertedWithCustomError(f.app, "RegistryNotAllowed").withArgs(other);
      const p = carbonParams(f, { serial, registryId: other });
      await expect(submitCarbon(f, p, await carbonEvidence(f, p))).to.be.revertedWithCustomError(f.app, "RegistryNotAllowed").withArgs(other);
      expect(await f.certificate.tokenOfSerial(other, serial)).to.equal(0n);
      expect(await f.certificate.countOf(Family.GRO)).to.equal(1n);
    });

    it("F3a regression: letter case, whitespace and punctuation cannot make a second GRO for one registry unit", async function () {
      const f = await loadFixture(deployFixture);
      await issueCarbon(f, { serial: SERIAL });
      const variants = [
        SERIAL.toLowerCase(),
        SERIAL + " ",
        " " + SERIAL,
        SERIAL.replace("-VCS-", " VCS "),
        SERIAL.replace("-VCS-", "/VCS/"),
        SERIAL.replace("-VCS-", "_VCS_"),
        SERIAL.replace("VCS", "Vcs"),
        SERIAL + "\n",
        SERIAL + "\t",
        SERIAL + "\u0000",
        SERIAL.replace("VCS", "VСS"), // a Cyrillic letter that looks like C
        SERIAL + "​", // zero-width space
        SERIAL + ".",
      ];
      const before = await energyState(f);
      for (const serial of variants) {
        const p = carbonParams(f, { serial });
        await expect(submitCarbon(f, p, await carbonEvidence(f, p)), JSON.stringify(serial))
          .to.be.revertedWithCustomError(f.app, "SerialNotCanonical");
        expect(await f.certificate.isCanonicalSerial(serial)).to.equal(false);
      }
      expect(await energyState(f)).to.deep.equal(before);
      expect(await f.certificate.countOf(Family.GRO)).to.equal(1n);
      expect(await f.certificate.quantityOf(Family.GRO)).to.equal(250n); // 250 t exist, 250 t issued
      // The canonical spelling itself is taken.
      const again = carbonParams(f, { serial: SERIAL });
      await expect(submitCarbon(f, again, await carbonEvidence(f, again))).to.be.revertedWithCustomError(f.app, "SerialAlreadyUsed");
    });

    it("the canonical alphabet is exactly 0-9, A-Z and '-' (a hyphen only between two alphanumeric characters): every other single byte is refused, in binding too", async function () {
      const f = await loadFixture(withETT);
      await f.app.connect(f.producer).mintCLE(1, PROG_REC);
      const allowed = "0123456789-ABCDEFGHIJKLMNOPQRSTUVWXYZ";
      expect(await f.certificate.isCanonicalSerial(allowed)).to.equal(true);
      expect(await f.certificate.isCanonicalSerial("")).to.equal(false);
      const cert = f.certificate.interface;
      for (let c = 0; c < 256; c++) {
        // Raw calldata: the byte under test in the middle of an otherwise canonical serial.
        const raw = ethers.concat([ethers.toUtf8Bytes("A"), new Uint8Array([c]), ethers.toUtf8Bytes("9")]);
        const data = ethers.concat([
          cert.getFunction("isCanonicalSerial").selector,
          ethers.AbiCoder.defaultAbiCoder().encode(["bytes"], [raw]),
        ]);
        const out = await ethers.provider.call({ to: await f.certificate.getAddress(), data });
        const ok = allowed.includes(String.fromCharCode(c));
        expect(BigInt(out) === 1n, `byte 0x${c.toString(16)}`).to.equal(ok);
      }
      // The boundaries of the three ranges, through bindSerial.
      for (const ch of ["/", ":", "@", "[", "a", "z", " ", ",", ".", "_"]) {
        const b = binding(1, REG_IREC, `IREC${ch}1`);
        await expect(submitBind(f, b, await bindEvidence(f, b)), `'${ch}'`).to.be.revertedWithCustomError(f.app, "SerialNotCanonical");
      }
      // The hyphen is a separator: none at the start, none at the end, never two in a row.
      for (const serial of ["-", "--", "-IREC-1", "IREC-1-", "IREC--1", "-IREC-1-"]) {
        expect(await f.certificate.isCanonicalSerial(serial), serial).to.equal(false);
        const b = binding(1, REG_IREC, serial);
        await expect(submitBind(f, b, await bindEvidence(f, b)), serial).to.be.revertedWithCustomError(f.app, "SerialNotCanonical");
      }
      await expect((await bindOk(f, 1, REG_IREC, "IREC-09-AZ")).tx).to.emit(f.app, "CLESerialBound");
    });

    it("KNOWN LIMIT (documented): overlapping serial RANGES are different strings; refusing them is the registry attestor's duty", async function () {
      const f = await loadFixture(deployFixture);
      await issueCarbon(f, { serial: "9344-82392411-82392660-VCS-VCU-262", tCO2Amount: 250n });
      // Units 82392460…82392660 lie inside the first block; the chain cannot see that. Only
      // because the attestors signed it (which they must not) does this pass.
      await issueCarbon(f, { serial: "9344-82392460-82392660-VCS-VCU-262", tCO2Amount: 201n });
      expect(await f.certificate.quantityOf(Family.GRO)).to.equal(451n);
      // Without the registry's signature the overlapping range is just a rejected claim.
      const p = carbonParams(f, { serial: "9344-82392500-82392660-VCS-VCU-262", tCO2Amount: 161n });
      const ev = await carbonEvidence(f, p, { signers: [[f.verifier, ROLE_VERIFIER]] });
      await expectCarbonRejected(f, p, ev, Outcome.FAIL_INCOMPLETE, "E_INSUFFICIENT_ATTESTATIONS");
    });
  });

  describe("F5: the programme type of a CLE", function () {
    it("only the admin lists energy programmes; zero is refused", async function () {
      const f = await loadFixture(deployFixture);
      const IREC = id("I-REC");
      const admin = await f.app.DEFAULT_ADMIN_ROLE();
      for (const caller of [f.operator, f.producer, f.appOwner, f.netAdmin, f.stranger]) {
        await expect(f.app.connect(caller).setEnergyProgramme(IREC, true))
          .to.be.revertedWithCustomError(f.app, "AccessControlUnauthorizedAccount")
          .withArgs(caller.address, admin);
      }
      await expect(f.app.connect(f.energyAdmin).setEnergyProgramme(NONE, true)).to.be.revertedWithCustomError(f.app, "ZeroProgrammeType");
      expect(await f.app.energyProgrammeAllowed(IREC)).to.equal(false);
      await expect(f.app.connect(f.energyAdmin).setEnergyProgramme(IREC, true)).to.emit(f.app, "EnergyProgrammeSet").withArgs(IREC, true);
      expect(await f.app.energyProgrammeAllowed(IREC)).to.equal(true);
      expect(await f.app.energyProgrammeAllowed(NONE)).to.equal(false);
    });

    it("F5 regression: a CLE takes only an allowed energy programme or no label; a carbon programme or an invented one reverts", async function () {
      const f = await loadFixture(withETT);
      const before = await energyState(f);
      for (const label of [PROG_VCU, id("PLATINUM-AAA-CERTIFIED"), id("rec"), "0x" + "ff".repeat(32)]) {
        await expect(f.app.connect(f.producer).mintCLE(1, label))
          .to.be.revertedWithCustomError(f.app, "ProgrammeNotAllowed")
          .withArgs(label);
      }
      expect(await energyState(f)).to.deep.equal(before); // no ETT consumed
      // Allowed: REC, GO and no label.
      await f.app.connect(f.producer).mintCLE(1, PROG_REC);
      await f.app.connect(f.producer).mintCLE(1, PROG_GO);
      await f.app.connect(f.producer).mintCLE(1, NONE);
      expect((await f.certificate.getCertificate(1)).programmeType).to.equal(PROG_REC);
      expect((await f.certificate.getCertificate(2)).programmeType).to.equal(PROG_GO);
      expect((await f.certificate.getCertificate(3)).programmeType).to.equal(NONE);
      // Delisting stops new labels; existing certificates keep theirs.
      await f.app.connect(f.energyAdmin).setEnergyProgramme(PROG_GO, false);
      await expect(f.app.connect(f.producer).mintCLE(1, PROG_GO)).to.be.revertedWithCustomError(f.app, "ProgrammeNotAllowed");
      expect((await f.certificate.getCertificate(2)).programmeType).to.equal(PROG_GO);
    });

    it("F5 regression: the registry attests the label when it binds: a serial of one programme does not bind to a CLE labelled with another", async function () {
      const f = await loadFixture(withETT);
      await f.app.connect(f.producer).mintCLE(1, PROG_REC); // #1, labelled REC
      await f.app.connect(f.producer).mintCLE(1, NONE); // #2, unlabelled
      // The registry issued a GO serial and says so in what it signs.
      const b = binding(1, REG_IREC, "IREC-0000-0001");
      for (const signedProgramme of [PROG_GO, PROG_VCU, NONE]) {
        const ev = await bindEvidence(f, b, { programmeType: signedProgramme });
        await expectBindRejected(f, b, ev, Outcome.FAIL_SIG, "E_SIG_INVALID");
      }
      // Nor does an attestation for a REC serial bind to the unlabelled certificate.
      const b2 = binding(2, REG_IREC, "IREC-0000-0001");
      await expectBindRejected(f, b2, await bindEvidence(f, b2, { programmeType: PROG_REC }), Outcome.FAIL_SIG, "E_SIG_INVALID");

      // Signed for the label the certificate carries, it binds, and the event says which label was confirmed.
      const ok = await bindEvidence(f, b, { programmeType: PROG_REC });
      const tx = await submitBind(f, b, ok);
      const recordId = await f.gate.recordOf(ENERGY_APP, ok.claim.subject);
      await expect(tx).to.emit(f.app, "CLESerialBound").withArgs(1n, REG_IREC, recordId, PROG_REC, b.serial);
      const c = await f.certificate.getCertificate(1);
      expect(c.programmeType).to.equal(PROG_REC);
      expect(c.bindRecordId).to.equal(recordId);
      // A submitter cannot choose the programme: bindSerial has no such argument.
      expect(f.app.interface.getFunction("bindSerial").inputs.map((i) => i.name)).to.deep.equal(
        ["tokenId", "registryId", "serial", "povHash", "attestations"]
      );
    });
  });
});
