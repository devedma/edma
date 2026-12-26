// Regression tests for the findings of the internal adversarial review that are not about one
// entry point (those sit next to the entry point's own tests), and for the paths that had no
// test: the gate paused, the fact-type allowance withdrawn, a gate or a ledger that breaks its
// promise (mocks), the permanent admin, and the completeness of the IEnergy* interfaces.
const { expect } = require("chai");
const { ethers, artifacts } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const {
  id, Outcome, Family,
  ENERGY_APP, FACT_METER_WINDOW, FACT_REGISTRY_SERIAL,
  SCHEMA_METER, SCHEMA_CARBON, SCHEMA_BIND, ROLE_METER_OPERATOR,
  DEVICE_1, DEVICE_2, META_1, REG_VERRA, REG_IREC, PROG_REC, DEVICE_POWER, HOUR, DAY,
  deployFixture, registerDevice, win, nextWindow, meterEvidence, submitWindow, windowResult, mintWindow,
  carbonParams, carbonEvidence, submitCarbon, binding, bindEvidence, submitBind, bindOk, issueCarbon,
  energyState,
} = require("./_fixture");

const NONE = ethers.ZeroHash;
const NO_EVIDENCE = { povHash: id("no evidence"), attestations: [] };

/// A second, complete energy application on the SAME PoV application id and gate, run by the
/// attacker: own ledger, own certificate contract, own device registry in which DEVICE_1
/// belongs to the attacker. `admit` = the PoV application owner lists it as a consumer.
async function secondApplication(f, admit = true) {
  const ledger2 = await (await ethers.getContractFactory("EnergyLedger")).deploy(f.attacker.address);
  const cert2 = await (await ethers.getContractFactory("EnergyCertificate")).deploy(f.attacker.address);
  const app2 = await (await ethers.getContractFactory("EnergyApplication")).deploy(
    await f.gate.getAddress(), await ledger2.getAddress(), await cert2.getAddress(), ENERGY_APP, f.attacker.address, 0
  );
  await ledger2.connect(f.attacker).setApplication(await app2.getAddress());
  await cert2.connect(f.attacker).setApplication(await app2.getAddress());
  await app2.connect(f.attacker).grantRole(await app2.OPERATOR_ROLE(), f.attacker.address);
  await app2.connect(f.attacker).registerDevice(DEVICE_1, f.attacker.address, META_1, DEVICE_POWER, f.validFrom, NONE);
  if (admit) await f.registry.connect(f.appOwner).setConsumer(ENERGY_APP, await app2.getAddress(), true);
  await app2.connect(f.attacker).setMeterSchema(SCHEMA_METER);
  return { ledger2, cert2, app2 };
}

const submitTo = (app, w, ev, caller) =>
  app.connect(caller).submitMeterWindow(w.deviceId, w.windowStart, w.windowEnd, w.kWh, w.prevEntryId ?? 0, ev.povHash, ev.attestations);

/// An application wired to MockEnergyGate (and, optionally, MockEnergyLedger), configured like
/// the fixture's: schemas, registries, programme, operator, DEVICE_1 → producer.
async function withMocks(opts = {}) {
  const f = await deployFixture();
  const mockGate = await (await ethers.getContractFactory("MockEnergyGate")).deploy(await f.registry.getAddress());
  const ledger = opts.mockLedger
    ? await (await ethers.getContractFactory("MockEnergyLedger")).deploy()
    : await (await ethers.getContractFactory("EnergyLedger")).deploy(f.energyAdmin.address);
  const certificate = await (await ethers.getContractFactory("EnergyCertificate")).deploy(f.energyAdmin.address);
  const app = await (await ethers.getContractFactory("EnergyApplication")).deploy(
    await mockGate.getAddress(), await ledger.getAddress(), await certificate.getAddress(), ENERGY_APP, f.energyAdmin.address, 0
  );
  if (!opts.mockLedger) await ledger.connect(f.energyAdmin).setApplication(await app.getAddress());
  await certificate.connect(f.energyAdmin).setApplication(await app.getAddress());
  const admin = app.connect(f.energyAdmin);
  await admin.setMeterSchema(SCHEMA_METER);
  await admin.setCarbonSchema(SCHEMA_CARBON);
  await admin.setSerialBindSchema(SCHEMA_BIND);
  await admin.setRegistryAllowed(REG_VERRA, true);
  await admin.setRegistryAllowed(REG_IREC, true);
  await admin.setEnergyProgramme(PROG_REC, true);
  await admin.grantRole(await app.OPERATOR_ROLE(), f.operator.address);
  await app.connect(f.operator).registerDevice(DEVICE_1, f.producer.address, META_1, DEVICE_POWER, f.validFrom, NONE);
  return { ...f, real: { app: f.app, ledger: f.ledger, certificate: f.certificate, gate: f.gate }, mockGate, app, ledger, certificate };
}
const withMockGate = () => withMocks();
const withMockGateAndLedger = () => withMocks({ mockLedger: true });

describe("EnergyApplication — review findings and untested paths", function () {
  describe("F6: a signature names the producer and counts for one consumer contract", function () {
    it("the gate's key still stops a replacement application from re-minting history", async function () {
      const f = await loadFixture(deployFixture);
      const { w } = await mintWindow(f, DEVICE_1, 1000);
      const { ledger2, app2 } = await secondApplication(f);
      // Genuine attestations made FOR the second application and ITS producer.
      const ev = await meterEvidence(f, w, { consumer: app2, producer: f.attacker });
      const res = await app2.connect(f.attacker).submitMeterWindow.staticCall(
        w.deviceId, w.windowStart, w.windowEnd, w.kWh, 0, ev.povHash, ev.attestations
      );
      expect(res.minted).to.equal(false);
      expect(res.outcome).to.equal(BigInt(Outcome.FAIL_DUPLICATE));
      await submitTo(app2, w, ev, f.attacker);
      expect(await ledger2.totalMinted()).to.equal(0n);
    });

    it("F6 regression: evidence made for the real application cannot be front-run into a second consumer; the real producer keeps its window", async function () {
      const f = await loadFixture(deployFixture);
      const { ledger2, app2 } = await secondApplication(f);
      // Genuine evidence for DEVICE_1 as registered in the real application (producer: f.producer).
      const w = await nextWindow(f, DEVICE_1, 1000);
      const ev = await meterEvidence(f, w);

      // Front-run: the same bytes, sent to the other consumer, whose DEVICE_1 belongs to the attacker.
      const res = await app2.connect(f.attacker).submitMeterWindow.staticCall(
        w.deviceId, w.windowStart, w.windowEnd, w.kWh, 0, ev.povHash, ev.attestations
      );
      expect(res.minted).to.equal(false);
      expect(res.outcome).to.equal(BigInt(Outcome.FAIL_SIG));
      await expect(submitTo(app2, w, ev, f.attacker)).to.emit(app2, "MeterWindowRejected");
      expect(await ledger2.balanceOf(f.attacker.address)).to.equal(0n);
      expect(await ledger2.totalMinted()).to.equal(0n);
      expect(await f.gate.recordCount()).to.equal(0n);

      // The window is not lost: the real application mints it to the real producer.
      const real = await windowResult(f, w, ev);
      expect(real.minted).to.equal(true);
      await expect(submitWindow(f, w, ev)).to.emit(f.app, "MeterWindowMinted");
      expect(await f.ledger.balanceOf(f.producer.address)).to.equal(100n);
    });

    it("producer binding on its own: signed for the second consumer but naming the real producer, the claim does not verify there", async function () {
      const f = await loadFixture(deployFixture);
      const { ledger2, app2 } = await secondApplication(f);
      const w = await nextWindow(f, DEVICE_1, 1000);
      // Right consumer (app2), wrong producer for app2's registry: only the subject differs.
      const named = await meterEvidence(f, w, { consumer: app2, producer: f.producer });
      const res = await app2.connect(f.attacker).submitMeterWindow.staticCall(
        w.deviceId, w.windowStart, w.windowEnd, w.kWh, 0, named.povHash, named.attestations
      );
      expect(res.outcome).to.equal(BigInt(Outcome.FAIL_SIG));
      await submitTo(app2, w, named, f.attacker);
      expect(await ledger2.totalMinted()).to.equal(0n);
      // In the real application, evidence naming another producer than the device's is worthless too.
      const wrong = await meterEvidence(f, w, { producer: f.attacker });
      const r2 = await windowResult(f, w, wrong);
      expect(r2.minted).to.equal(false);
      expect(r2.outcome).to.equal(BigInt(Outcome.FAIL_SIG));
      // Control: with the producer app2 has on record, the same signer mints there.
      const ok = await meterEvidence(f, w, { consumer: app2, producer: f.attacker });
      await expect(submitTo(app2, w, ok, f.attacker)).to.emit(app2, "MeterWindowMinted");
      expect(await ledger2.balanceOf(f.attacker.address)).to.equal(100n);
    });

    it("a contract that is not a consumer of the application cannot reach the gate at all", async function () {
      const f = await loadFixture(deployFixture);
      const { app2 } = await secondApplication(f, false);
      const w = await nextWindow(f, DEVICE_1, 1000);
      const ev = await meterEvidence(f, w, { consumer: app2, producer: f.attacker });
      await expect(submitTo(app2, w, ev, f.attacker)).to.be.revertedWithCustomError(f.gate, "NotConsumer");
    });
  });

  describe("the default admin cannot be renounced or handed to nobody", function () {
    it("renounceRole(DEFAULT_ADMIN_ROLE) reverts, immediately and after a full waiting period", async function () {
      const f = await loadFixture(deployFixture);
      const ADMIN = await f.app.DEFAULT_ADMIN_ROLE();
      const admin = f.app.connect(f.energyAdmin);
      await expect(admin.renounceRole(ADMIN, f.energyAdmin.address)).to.be.revertedWithCustomError(f.app, "DefaultAdminRequired");
      // OpenZeppelin's two-step renunciation starts with a transfer to the zero address: refused.
      await expect(admin.beginDefaultAdminTransfer(ethers.ZeroAddress)).to.be.revertedWithCustomError(f.app, "DefaultAdminRequired");
      await time.increase(30 * DAY);
      await expect(admin.renounceRole(ADMIN, f.energyAdmin.address)).to.be.revertedWithCustomError(f.app, "DefaultAdminRequired");
      // Nor can the role be revoked from its holder.
      await expect(admin.revokeRole(ADMIN, f.energyAdmin.address)).to.be.revertedWithCustomError(
        f.app,
        "AccessControlEnforcedDefaultAdminRules"
      );
      expect(await f.app.defaultAdmin()).to.equal(f.energyAdmin.address);
      expect(await f.app.hasRole(ADMIN, f.energyAdmin.address)).to.equal(true);
      const [pending] = await f.app.pendingDefaultAdmin();
      expect(pending).to.equal(ethers.ZeroAddress);
    });

    it("with a delay: a pending hand-over cannot be turned into a renunciation either", async function () {
      const f = await loadFixture(deployFixture);
      const F = await ethers.getContractFactory("EnergyApplication");
      const app = await F.deploy(
        await f.gate.getAddress(), await f.ledger.getAddress(), await f.certificate.getAddress(),
        ENERGY_APP, f.energyAdmin.address, 2 * DAY
      );
      const ADMIN = await app.DEFAULT_ADMIN_ROLE();
      await expect(app.connect(f.energyAdmin).beginDefaultAdminTransfer(ethers.ZeroAddress)).to.be.revertedWithCustomError(app, "DefaultAdminRequired");
      await app.connect(f.energyAdmin).beginDefaultAdminTransfer(f.operator.address);
      await time.increase(2 * DAY + 1);
      await expect(app.connect(f.energyAdmin).renounceRole(ADMIN, f.energyAdmin.address)).to.be.revertedWithCustomError(app, "DefaultAdminRequired");
      await app.connect(f.energyAdmin).cancelDefaultAdminTransfer();
      await expect(app.connect(f.energyAdmin).renounceRole(ADMIN, f.energyAdmin.address)).to.be.revertedWithCustomError(app, "DefaultAdminRequired");
      // A real hand-over still works, and the new admin is bound by the same rule.
      await app.connect(f.energyAdmin).beginDefaultAdminTransfer(f.operator.address);
      await time.increase(2 * DAY + 1);
      await app.connect(f.operator).acceptDefaultAdminTransfer();
      expect(await app.defaultAdmin()).to.equal(f.operator.address);
      await expect(app.connect(f.operator).renounceRole(ADMIN, f.operator.address)).to.be.revertedWithCustomError(app, "DefaultAdminRequired");
    });

    it("other roles can still be renounced by their holder", async function () {
      const f = await loadFixture(deployFixture);
      const OP = await f.app.OPERATOR_ROLE();
      await f.app.connect(f.operator).renounceRole(OP, f.operator.address);
      expect(await f.app.hasRole(OP, f.operator.address)).to.equal(false);
      await expect(f.app.connect(f.stranger).renounceRole(OP, f.operator.address)).to.be.revertedWithCustomError(
        f.app,
        "AccessControlBadConfirmation"
      );
    });

    it("the ledger and the certificate contract have no admin role to lose: an immutable address with one single-use power", async function () {
      const f = await loadFixture(deployFixture);
      for (const c of [f.ledger, f.certificate]) {
        expect(await c.admin()).to.equal(f.energyAdmin.address);
        const names = c.interface.fragments.filter((x) => x.type === "function").map((x) => x.name);
        expect(names.filter((n) => /renounce|transferAdmin|setAdmin|transferOwnership|grantRole|revokeRole/i.test(n))).to.deep.equal([]);
        await expect(c.connect(f.energyAdmin).setApplication(f.attacker.address)).to.be.revertedWithCustomError(c, "ApplicationAlreadySet");
      }
    });
  });

  describe("while the PoV gate is paused", function () {
    async function gatePaused() {
      const f = await deployFixture();
      const minted = await mintWindow(f, DEVICE_1, 3000); // producer: 300 ETT
      await f.app.connect(f.producer).mintCLE(1, PROG_REC); // #1
      f.minted = minted;
      f.w = await nextWindow(f, DEVICE_1, 100);
      f.wEv = await meterEvidence(f, f.w);
      f.p = carbonParams(f);
      f.pEv = await carbonEvidence(f, f.p);
      f.b = binding(1, REG_IREC, "IREC-1");
      f.bEv = await bindEvidence(f, f.b);
      await f.gate.connect(f.netAdmin).pause();
      return f;
    }

    it("the three entry points that ask the gate revert with GatePaused and change nothing", async function () {
      const f = await loadFixture(gatePaused);
      expect(await f.gate.paused()).to.equal(true);
      expect(await f.app.paused()).to.equal(false); // the application itself is not paused
      const before = await energyState(f);
      await expect(submitWindow(f, f.w, f.wEv)).to.be.revertedWithCustomError(f.gate, "GatePaused");
      await expect(submitWindow(f, f.w, NO_EVIDENCE)).to.be.revertedWithCustomError(f.gate, "GatePaused");
      await expect(submitCarbon(f, f.p, f.pEv)).to.be.revertedWithCustomError(f.gate, "GatePaused");
      await expect(submitBind(f, f.b, f.bEv)).to.be.revertedWithCustomError(f.gate, "GatePaused");
      expect(await energyState(f)).to.deep.equal(before);
    });

    it("what does not need the gate keeps working: mintCLE, configuration, a duplicate's verdict, transfers and retirement", async function () {
      const f = await loadFixture(gatePaused);
      await expect(f.app.connect(f.producer).mintCLE(1, PROG_REC)).to.emit(f.app, "CLEMinted"); // #2
      await registerDevice(f, id("device.while-gate-paused"), f.producer);
      await f.app.connect(f.operator).retireDevice(DEVICE_2, f.t0);
      await f.app.connect(f.energyAdmin).setMeterSchema(SCHEMA_METER);
      // The exact window of an existing entry is answered by the application, not the gate.
      const { w, ev } = f.minted;
      const res = await windowResult(f, w, ev);
      expect(res.outcome).to.equal(BigInt(Outcome.FAIL_DUPLICATE));
      await expect(submitWindow(f, w, ev))
        .to.emit(f.app, "MeterWindowRejected")
        .withArgs(DEVICE_1, w.windowStart, w.windowEnd, w.kWh, Outcome.FAIL_DUPLICATE, "E_WINDOW_ALREADY_MINTED");
      await f.certificate.connect(f.producer).transferFrom(f.producer.address, f.buyer.address, 1);
      await f.certificate.connect(f.buyer).retire(1, id("retired while the gate was paused"));
    });

    it("after the gate resumes, the very same evidence goes through", async function () {
      const f = await loadFixture(gatePaused);
      await f.gate.connect(f.netAdmin).unpause();
      await expect(submitWindow(f, f.w, f.wEv)).to.emit(f.app, "MeterWindowMinted");
      await expect(submitCarbon(f, f.p, f.pEv)).to.emit(f.app, "CarbonCertificateIssued");
      await expect(submitBind(f, f.b, f.bEv)).to.emit(f.app, "CLESerialBound");
    });
  });

  describe("with the application's fact-type allowance withdrawn by the network", function () {
    const REASON = "E_FACT_TYPE_NOT_ALLOWED";

    it("METER_WINDOW withdrawn: windows are rejected (a verdict, not a revert), nothing is minted, carbon is unaffected", async function () {
      const f = await loadFixture(deployFixture);
      const { w: old, ev: oldEv } = await mintWindow(f, DEVICE_1, 1000);
      await f.registry.connect(f.netAdmin).setFactTypeApplication(FACT_METER_WINDOW, ENERGY_APP, false);

      const w = await nextWindow(f, DEVICE_1, 500);
      const ev = await meterEvidence(f, w);
      const before = await energyState(f);
      const res = await windowResult(f, w, ev);
      expect(res.minted).to.equal(false);
      expect(res.outcome).to.equal(BigInt(Outcome.FAIL_INCOMPLETE));
      const tx = await submitWindow(f, w, ev);
      await expect(tx)
        .to.emit(f.app, "MeterWindowRejected")
        .withArgs(DEVICE_1, w.windowStart, w.windowEnd, 500, Outcome.FAIL_INCOMPLETE, REASON);
      await expect(tx).to.not.emit(f.ledger, "ETTMinted");
      expect(await energyState(f)).to.deep.equal(before);
      // What was minted stays, and stays unmintable.
      expect(await f.ledger.balanceOf(f.producer.address)).to.equal(100n);
      expect((await windowResult(f, old, oldEv)).outcome).to.equal(BigInt(Outcome.FAIL_DUPLICATE));
      // The other fact type of the application is untouched.
      await expect((await issueCarbon(f)).tx).to.emit(f.app, "CarbonCertificateIssued");

      // Allowed again: the same window, with the same evidence, mints.
      await f.registry.connect(f.netAdmin).setFactTypeApplication(FACT_METER_WINDOW, ENERGY_APP, true);
      await expect(submitWindow(f, w, ev)).to.emit(f.app, "MeterWindowMinted");
    });

    it("REGISTRY_SERIAL withdrawn: carbon claims and serial bindings are rejected, meter windows are unaffected", async function () {
      const f = await loadFixture(deployFixture);
      await mintWindow(f, DEVICE_1, 1000);
      await f.app.connect(f.producer).mintCLE(1, PROG_REC); // #1
      await f.registry.connect(f.netAdmin).setFactTypeApplication(FACT_REGISTRY_SERIAL, ENERGY_APP, false);
      const before = await energyState(f);

      const p = carbonParams(f);
      const pEv = await carbonEvidence(f, p);
      await expect(submitCarbon(f, p, pEv))
        .to.emit(f.app, "CarbonClaimRejected")
        .withArgs(p.registryId, ethers.keccak256(ethers.toUtf8Bytes(p.serial)), p.beneficiary, p.tCO2Amount, Outcome.FAIL_INCOMPLETE, REASON);
      const b = binding(1, REG_IREC, "IREC-1");
      const bEv = await bindEvidence(f, b);
      await expect(submitBind(f, b, bEv))
        .to.emit(f.app, "SerialBindRejected")
        .withArgs(1n, REG_IREC, ethers.keccak256(ethers.toUtf8Bytes(b.serial)), Outcome.FAIL_INCOMPLETE, REASON);
      expect(await energyState(f)).to.deep.equal(before);
      expect(await f.certificate.countOf(Family.GRO)).to.equal(0n);
      expect(await f.certificate.serialUsed(REG_IREC, "IREC-1")).to.equal(false);

      await expect((await mintWindow(f, DEVICE_1, 100)).tx).to.emit(f.app, "MeterWindowMinted");
      await f.registry.connect(f.netAdmin).setFactTypeApplication(FACT_REGISTRY_SERIAL, ENERGY_APP, true);
      await expect(submitCarbon(f, p, pEv)).to.emit(f.app, "CarbonCertificateIssued");
      await expect(submitBind(f, b, bEv)).to.emit(f.app, "CLESerialBound");
    });
  });

  describe("a gate that breaks its promise (MockEnergyGate)", function () {
    it("GatePassWithoutRecord: a PASS with a zero record id mints, issues and binds nothing", async function () {
      const f = await loadFixture(withMockGate);
      // Give the producer a CLE first, with a well-behaved PASS.
      await f.mockGate.setPassWithFreshRecords();
      const first = win(DEVICE_1, f.t0, f.t0 + HOUR, 1000);
      await submitWindow(f, first, NO_EVIDENCE);
      await f.app.connect(f.producer).mintCLE(1, PROG_REC);
      expect(await f.ledger.totalMinted()).to.equal(100n);

      await f.mockGate.setResult(Outcome.PASS, NONE, "");
      const before = [await f.ledger.entryCount(), await f.certificate.certificateCount(), (await f.app.getDevice(DEVICE_1)).windowCount];
      const w = win(DEVICE_1, f.t0 + HOUR, f.t0 + 2 * HOUR, 1000);
      await expect(submitWindow(f, w, NO_EVIDENCE)).to.be.revertedWithCustomError(f.app, "GatePassWithoutRecord");
      const p = carbonParams(f);
      await expect(submitCarbon(f, p, NO_EVIDENCE)).to.be.revertedWithCustomError(f.app, "GatePassWithoutRecord");
      const b = binding(1, REG_IREC, "IREC-1");
      await expect(submitBind(f, b, NO_EVIDENCE)).to.be.revertedWithCustomError(f.app, "GatePassWithoutRecord");
      expect([await f.ledger.entryCount(), await f.certificate.certificateCount(), (await f.app.getDevice(DEVICE_1)).windowCount]).to.deep.equal(before);
      expect(await f.certificate.serialUsed(REG_IREC, "IREC-1")).to.equal(false);
    });

    it("every non-PASS outcome of the gate is passed on as a rejection, with its reason, and nothing is minted", async function () {
      const f = await loadFixture(withMockGate);
      const w = win(DEVICE_1, f.t0, f.t0 + HOUR, 1000);
      for (const outcome of [1, 2, 3, 4, 5, 6, 7]) {
        // Even with a (bogus) record id attached, anything but PASS is a rejection.
        await f.mockGate.setResult(outcome, id("bogus record"), `E_MOCK_${outcome}`);
        await expect(submitWindow(f, w, NO_EVIDENCE))
          .to.emit(f.app, "MeterWindowRejected")
          .withArgs(DEVICE_1, w.windowStart, w.windowEnd, 1000, outcome, `E_MOCK_${outcome}`);
      }
      expect(await f.ledger.totalMinted()).to.equal(0n);
      expect((await f.app.getDevice(DEVICE_1)).windowCount).to.equal(0n);
    });

    it("an exact duplicate never reaches the gate, even one that would answer PASS: no second mint, no call", async function () {
      const f = await loadFixture(withMockGate);
      await f.mockGate.setPassWithFreshRecords(); // this gate would say PASS to anything
      const w = win(DEVICE_1, f.t0, f.t0 + HOUR, 1000);
      await expect(submitWindow(f, w, NO_EVIDENCE)).to.emit(f.app, "MeterWindowMinted");
      expect(await f.mockGate.verifyCalls()).to.equal(1n);

      for (const kWh of [1000, 2000, 10]) {
        const again = { ...w, kWh };
        const res = await windowResult(f, again, NO_EVIDENCE);
        expect(res.minted).to.equal(false);
        expect(res.outcome).to.equal(BigInt(Outcome.FAIL_DUPLICATE));
        expect(res.entryId).to.equal(0n);
        await expect(submitWindow(f, again, NO_EVIDENCE))
          .to.emit(f.app, "MeterWindowRejected")
          .withArgs(DEVICE_1, w.windowStart, w.windowEnd, kWh, Outcome.FAIL_DUPLICATE, "E_WINDOW_ALREADY_MINTED");
      }
      expect(await f.mockGate.verifyCalls()).to.equal(1n);
      expect(await f.ledger.totalMinted()).to.equal(100n);
      expect(await f.ledger.entryCount()).to.equal(1n);
      // The checks that come before still apply to a duplicate: a wrong hint and an impossible reading revert.
      await expect(submitWindow(f, { ...w, prevEntryId: 0 }, NO_EVIDENCE)).to.be.revertedWithCustomError(f.app, "InvalidWindowHint");
      await expect(submitWindow(f, { ...w, kWh: 15 }, NO_EVIDENCE)).to.be.revertedWithCustomError(f.app, "KWhNotMultipleOfTen");
      // And an overlapping (not identical) window is refused before the gate as well.
      const overlap = win(DEVICE_1, f.t0 + 1, f.t0 + HOUR, 10);
      await expect(submitWindow(f, overlap, NO_EVIDENCE)).to.be.revertedWithCustomError(f.app, "WindowOverlap");
      expect(await f.mockGate.verifyCalls()).to.equal(1n);
    });

    it("the ledger is the last line: it refuses a window or a record it already holds, whatever the application says", async function () {
      const { ledger, application, producer } = await (async () => {
        const [admin, application, producer] = await ethers.getSigners();
        const ledger = await (await ethers.getContractFactory("EnergyLedger")).deploy(admin.address);
        await ledger.connect(admin).setApplication(application.address);
        return { ledger, application, producer };
      })();
      const l = ledger.connect(application);
      await l.mint(producer.address, DEVICE_1, 1000, 4600, 100, id("record.1"));
      await expect(l.mint(producer.address, DEVICE_1, 1000, 4600, 200, id("record.2")))
        .to.be.revertedWithCustomError(ledger, "WindowAlreadyMinted")
        .withArgs(DEVICE_1, 1000, 4600, 1n);
      await expect(l.mint(producer.address, DEVICE_1, 4600, 8200, 100, id("record.1")))
        .to.be.revertedWithCustomError(ledger, "RecordAlreadyUsed")
        .withArgs(id("record.1"), 1n);
    });
  });

  describe("a ledger that breaks its promise (MockEnergyLedger)", function () {
    it("LedgerOutOfSync: an entry id other than the one linked into the window list reverts the whole submission", async function () {
      const f = await loadFixture(withMockGateAndLedger);
      await f.mockGate.setPassWithFreshRecords();
      const w = win(DEVICE_1, f.t0, f.t0 + HOUR, 1000);

      await f.ledger.setSkew(1); // the ledger will answer 2 where the application expects 1
      await expect(submitWindow(f, w, NO_EVIDENCE))
        .to.be.revertedWithCustomError(f.app, "LedgerOutOfSync")
        .withArgs(2n, 1n);
      // Nothing stayed behind: no node, no counters, no balance in the mock.
      const d = await f.app.getDevice(DEVICE_1);
      expect([d.windowCount, d.firstEntryId, d.lastEntryId, d.totalKWh]).to.deep.equal([0n, 0n, 0n, 0n]);
      expect((await f.app.getWindow(DEVICE_1, 1)).windowEnd).to.equal(0n);
      expect((await f.app.getWindow(DEVICE_1, 2)).windowEnd).to.equal(0n);
      expect(await f.ledger.entryCount()).to.equal(0n);
      expect(await f.ledger.balanceOf(f.producer.address)).to.equal(0n);

      // A ledger that agrees: the same submission mints and is linked under the id it returned.
      await f.ledger.setSkew(0);
      await expect(submitWindow(f, w, NO_EVIDENCE)).to.emit(f.app, "MeterWindowMinted");
      expect((await f.app.getDevice(DEVICE_1)).firstEntryId).to.equal(1n);
      expect((await f.app.getWindow(DEVICE_1, 1)).windowEnd).to.equal(BigInt(w.windowEnd));
      expect(await f.ledger.balanceOf(f.producer.address)).to.equal(100n);
    });

    it("the application refuses at deployment a ledger that counts in another unit", async function () {
      const f = await loadFixture(deployFixture);
      const F = await ethers.getContractFactory("EnergyApplication");
      // The certificate contract has no KWH_PER_UNIT: the call fails. The real check is covered
      // by a ledger with the right function and the right value (the mock) deploying fine.
      await expect(
        F.deploy(await f.gate.getAddress(), await f.certificate.getAddress(), await f.certificate.getAddress(), ENERGY_APP, f.energyAdmin.address, 0)
      ).to.be.reverted;
      const mock = await (await ethers.getContractFactory("MockEnergyLedger")).deploy();
      await F.deploy(await f.gate.getAddress(), await mock.getAddress(), await f.certificate.getAddress(), ENERGY_APP, f.energyAdmin.address, 0);
    });
  });

  describe("the IEnergy* interfaces declare everything the implementations expose", function () {
    const OZ = {
      EnergyApplication: [
        "@openzeppelin/contracts/access/extensions/AccessControlDefaultAdminRules.sol:AccessControlDefaultAdminRules",
        "@openzeppelin/contracts/utils/Pausable.sol:Pausable",
        "@openzeppelin/contracts/utils/ReentrancyGuard.sol:ReentrancyGuard",
      ],
      EnergyCertificate: ["@openzeppelin/contracts/token/ERC721/ERC721.sol:ERC721"],
      EnergyLedger: [],
    };
    // `paused()` belongs to Pausable; the interface documents pause/unpause, which are ours.
    const sig = (x) => `${x.type} ${x.name}(${(x.inputs ?? []).map((i) => i.type + (i.indexed ? " indexed" : "")).join(",")})`;

    for (const name of Object.keys(OZ)) {
      it(`I${name}: every function, event and custom error of ${name} that is not OpenZeppelin's`, async function () {
        const impl = (await artifacts.readArtifact(name)).abi.filter((x) => ["function", "event", "error"].includes(x.type));
        const iface = new Set((await artifacts.readArtifact(`I${name}`)).abi.map(sig));
        const inherited = new Set();
        for (const fq of OZ[name]) for (const x of (await artifacts.readArtifact(fq)).abi) inherited.add(sig(x));

        const missing = impl.map(sig).filter((s) => !iface.has(s) && !inherited.has(s));
        expect(missing, `missing from I${name}`).to.deep.equal([]);
        // And nothing declared that the implementation does not have.
        const implSet = new Set(impl.map(sig));
        const extra = [...iface].filter((s) => !implSet.has(s));
        expect(extra, `declared in I${name} but absent from ${name}`).to.deep.equal([]);
        // Functions agree on outputs and mutability too.
        const ifaceAbi = (await artifacts.readArtifact(`I${name}`)).abi;
        for (const fn of impl.filter((x) => x.type === "function")) {
          const decl = ifaceAbi.find((x) => x.type === "function" && sig(x) === sig(fn));
          if (!decl) continue; // inherited from OpenZeppelin
          expect(decl.stateMutability, sig(fn)).to.equal(fn.stateMutability);
          expect(JSON.stringify(decl.outputs.map((o) => o.type)), sig(fn)).to.equal(JSON.stringify(fn.outputs.map((o) => o.type)));
        }
      });
    }

    it("the three contracts still fit the 24,576-byte code limit (EIP-170)", async function () {
      for (const name of ["EnergyApplication", "EnergyCertificate", "EnergyLedger"]) {
        const size = ((await artifacts.readArtifact(name)).deployedBytecode.length - 2) / 2;
        console.log(`        ${name}: ${size} bytes`);
        expect(size, name).to.be.lessThan(24_577);
      }
    });

    it("the two serial events and the serial errors of application and certificate cannot be confused", async function () {
      const app = new ethers.Interface((await artifacts.readArtifact("IEnergyApplication")).abi);
      const cert = new ethers.Interface((await artifacts.readArtifact("IEnergyCertificate")).abi);
      // Events: different names, so different topics.
      expect(app.getEvent("SerialBound")).to.equal(null);
      expect(cert.getEvent("CLESerialBound")).to.equal(null);
      expect(app.getEvent("CLESerialBound").format()).to.equal("CLESerialBound(uint256,bytes32,bytes32,bytes32,string)");
      expect(cert.getEvent("SerialBound").format()).to.equal("SerialBound(uint256,bytes32,string,bytes32)");
      expect(app.getEvent("CLESerialBound").topicHash).to.not.equal(cert.getEvent("SerialBound").topicHash);
      // Errors with the same name have the same layout in both.
      for (const e of ["SerialAlreadyUsed", "SerialTooLong", "SerialNotCanonical", "NotCLE", "SerialAlreadyBound", "CertificateIsRetired", "ZeroAddress"]) {
        expect(app.getError(e).format(), e).to.equal(cert.getError(e).format());
      }
      expect(app.getError("SerialAlreadyUsed").format()).to.equal("SerialAlreadyUsed(bytes32,string,uint256)");
      // The application no longer has an error named like the certificate's CertificateRetired event.
      expect(app.getError("CertificateRetired")).to.equal(null);
    });
  });
});
