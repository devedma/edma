const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const {
  id, Outcome, AttestorStatus, RecordStatus,
  ENERGY_APP, OTHER_APP,
  FACT_METER_WINDOW, FACT_REGISTRY_SERIAL, PURPOSE_ETT_MINT, PURPOSE_GRO_ISSUE, PURPOSE_CLE_BIND,
  SCHEMA_METER, SCHEMA_METER_V2, SCHEMA_CARBON, SCHEMA_CARBON_V2, SCHEMA_BIND, SCHEMA_BIND_V2, OTHER_SCHEMA_METER,
  ROLE_METER_OPERATOR, ROLE_VERIFIER, ORG_INSTALLER,
  DEVICE_1, DEVICE_2, DEVICE_3, META_1, HOUR, DAY, PROG_REC, REG_IREC, DEVICE_POWER,
  meterSchema, carbonSchema, bindSchema, deployBare, deployFixture, registerDevice,
  meterSubject, meterFact, win, nextWindow, meterClaim, meterEvidence, submitWindow, windowResult, mintWindow,
  windowList, carbonParams, carbonEvidence, submitCarbon, bindOk,
  energyState, signAttestation,
} = require("./_fixture");

const { ATTESTATION_TYPES } = require("../helpers/attestation");

const NEW_DEVICE = id("device.new");
const META_NEW = id("device-file.new");
const DUPLICATE = "E_WINDOW_ALREADY_MINTED";

/// A failed verification must not revert, must report the outcome, and must change nothing.
/// The exact window of an existing entry (reason E_WINDOW_ALREADY_MINTED) is answered by the
/// application itself: the gate is not called, so it records nothing and no attestor counter moves.
async function expectRejected(f, w, ev, outcome, reason, caller) {
  const before = await energyState(f);
  const counters = reason === DUPLICATE ? await attestorCounters(f) : null;
  const res = await windowResult(f, w, ev, caller);
  expect(res.minted).to.equal(false);
  expect(res.outcome).to.equal(BigInt(outcome));
  expect(res.entryId).to.equal(0n);

  const tx = await submitWindow(f, w, ev, caller);
  await expect(tx)
    .to.emit(f.app, "MeterWindowRejected")
    .withArgs(w.deviceId, w.windowStart, w.windowEnd, w.kWh, outcome, reason);
  if (reason === DUPLICATE) {
    await expect(tx).to.not.emit(f.gate, "ClaimFailed");
    expect(await attestorCounters(f)).to.deep.equal(counters);
  } else {
    await expect(tx).to.emit(f.gate, "ClaimFailed");
  }
  await expect(tx).to.not.emit(f.app, "MeterWindowMinted");
  await expect(tx).to.not.emit(f.ledger, "ETTMinted");
  expect(await energyState(f)).to.deep.equal(before);
}

/// passCount/failCount of the two meter operators in the registry.
async function attestorCounters(f) {
  const out = [];
  for (const a of [f.meterOp, f.meterOp2]) {
    const info = await f.registry.getAttestor(ENERGY_APP, a.address);
    out.push([info.passCount, info.failCount].map(String));
  }
  return out;
}

describe("EnergyApplication — setup, devices and meter windows", function () {
  describe("deployment", function () {
    it("stores its wiring and constants", async function () {
      const f = await loadFixture(deployFixture);
      expect(await f.app.gate()).to.equal(await f.gate.getAddress());
      expect(await f.app.registry()).to.equal(await f.registry.getAddress());
      expect(await f.app.ledger()).to.equal(await f.ledger.getAddress());
      expect(await f.app.certificate()).to.equal(await f.certificate.getAddress());
      expect(await f.app.appId()).to.equal(ENERGY_APP);
      expect(await f.app.appId()).to.equal(ethers.id("EDMA_ENERGY"));
      expect(await f.app.KWH_PER_ETT()).to.equal(10n);
      expect(await f.app.ETT_PER_CLE()).to.equal(100n);
      expect(await f.app.MAX_CLE_PER_CALL()).to.equal(50n);
      expect(await f.app.MAX_WINDOW_SECONDS()).to.equal(31n * 86400n);
      expect(await f.app.WATT_SECONDS_PER_KWH()).to.equal(3_600_000n);
      expect(await f.app.CLE_BIND_PURPOSE()).to.equal(PURPOSE_CLE_BIND);
      expect(await f.app.serialBindSchemaId()).to.equal(SCHEMA_BIND);
      expect(await f.app.PAUSER_ROLE()).to.equal(ethers.id("PAUSER_ROLE"));
      expect(await f.app.paused()).to.equal(false);
      expect(await f.app.defaultAdmin()).to.equal(f.energyAdmin.address);
      expect(await f.app.defaultAdminDelay()).to.equal(0n);
      expect(await f.app.METER_WINDOW_FACT_TYPE()).to.equal(FACT_METER_WINDOW);
      expect(await f.app.ETT_MINT_PURPOSE()).to.equal(PURPOSE_ETT_MINT);
      expect(await f.app.REGISTRY_SERIAL_FACT_TYPE()).to.equal(FACT_REGISTRY_SERIAL);
      expect(await f.app.GRO_ISSUE_PURPOSE()).to.equal(PURPOSE_GRO_ISSUE);
      expect(await f.app.CLE_MINT_REASON()).to.equal(ethers.id("CLE_MINT"));
      expect(await f.app.meterSchemaId()).to.equal(SCHEMA_METER);
      expect(await f.app.carbonSchemaId()).to.equal(SCHEMA_CARBON);
      expect(await f.app.hasRole(await f.app.DEFAULT_ADMIN_ROLE(), f.energyAdmin.address)).to.equal(true);
      expect(await f.registry.isConsumer(ENERGY_APP, await f.app.getAddress())).to.equal(true);
    });

    it("rejects zero addresses and a zero application id", async function () {
      const f = await loadFixture(deployFixture);
      const F = await ethers.getContractFactory("EnergyApplication");
      const g = await f.gate.getAddress();
      const l = await f.ledger.getAddress();
      const c = await f.certificate.getAddress();
      const a = f.energyAdmin.address;
      const Z = ethers.ZeroAddress;
      await expect(F.deploy(Z, l, c, ENERGY_APP, a, 0)).to.be.revertedWithCustomError(F, "ZeroAddress");
      await expect(F.deploy(g, Z, c, ENERGY_APP, a, 0)).to.be.revertedWithCustomError(F, "ZeroAddress");
      await expect(F.deploy(g, l, Z, ENERGY_APP, a, 0)).to.be.revertedWithCustomError(F, "ZeroAddress");
      await expect(F.deploy(g, l, c, ENERGY_APP, Z, 0))
        .to.be.revertedWithCustomError(F, "AccessControlInvalidDefaultAdmin")
        .withArgs(Z);
      await expect(F.deploy(g, l, c, ethers.ZeroHash, a, 0)).to.be.revertedWithCustomError(F, "ZeroAppId");
    });

    it("the admin role is handed over in two steps, after the delay given at deployment", async function () {
      const f = await loadFixture(deployFixture);
      const F = await ethers.getContractFactory("EnergyApplication");
      const app = await F.deploy(
        await f.gate.getAddress(), await f.ledger.getAddress(), await f.certificate.getAddress(),
        ENERGY_APP, f.energyAdmin.address, 2 * DAY
      );
      const ADMIN = await app.DEFAULT_ADMIN_ROLE();
      expect(await app.defaultAdminDelay()).to.equal(BigInt(2 * DAY));
      // The admin role cannot be granted directly, so there is never a second admin.
      await expect(app.connect(f.energyAdmin).grantRole(ADMIN, f.attacker.address)).to.be.revertedWithCustomError(
        app,
        "AccessControlEnforcedDefaultAdminRules"
      );
      await app.connect(f.energyAdmin).beginDefaultAdminTransfer(f.operator.address);
      await expect(app.connect(f.operator).acceptDefaultAdminTransfer()).to.be.revertedWithCustomError(
        app,
        "AccessControlEnforcedDefaultAdminDelay"
      );
      await time.increase(2 * DAY + 1);
      await expect(app.connect(f.attacker).acceptDefaultAdminTransfer()).to.be.revertedWithCustomError(
        app,
        "AccessControlInvalidDefaultAdmin"
      );
      await app.connect(f.operator).acceptDefaultAdminTransfer();
      expect(await app.defaultAdmin()).to.equal(f.operator.address);
      expect(await app.hasRole(ADMIN, f.energyAdmin.address)).to.equal(false);
    });

    it("exposes the claim hashes exactly as documented", async function () {
      const f = await loadFixture(deployFixture);
      const P = f.producer.address;
      expect(await f.app.meterSubjectOf(DEVICE_1, P, 1000, 4600, 1230)).to.equal(meterSubject(DEVICE_1, P, 1000, 4600, 1230));
      expect(await f.app.meterFactOf(DEVICE_1, 1000, 4600)).to.equal(meterFact(DEVICE_1, 1000, 4600));
      expect(await f.app.meterFactOf(DEVICE_1, 1000, 4600)).to.equal(await f.ledger.windowKey(DEVICE_1, 1000, 4600));
      // The reading changes the subject but not the fact.
      expect(await f.app.meterSubjectOf(DEVICE_1, P, 1000, 4600, 1240)).to.not.equal(meterSubject(DEVICE_1, P, 1000, 4600, 1230));
      // So does the producer: the attestors sign who receives the units.
      expect(await f.app.meterSubjectOf(DEVICE_1, f.producer2.address, 1000, 4600, 1230)).to.not.equal(
        meterSubject(DEVICE_1, P, 1000, 4600, 1230)
      );
    });
  });

  describe("access control", function () {
    it("only the admin chooses schemas", async function () {
      const f = await loadFixture(deployFixture);
      const admin = await f.app.DEFAULT_ADMIN_ROLE();
      for (const caller of [f.operator, f.appOwner, f.netAdmin, f.producer, f.stranger]) {
        await expect(f.app.connect(caller).setMeterSchema(SCHEMA_METER))
          .to.be.revertedWithCustomError(f.app, "AccessControlUnauthorizedAccount")
          .withArgs(caller.address, admin);
        await expect(f.app.connect(caller).setCarbonSchema(SCHEMA_CARBON))
          .to.be.revertedWithCustomError(f.app, "AccessControlUnauthorizedAccount")
          .withArgs(caller.address, admin);
        await expect(f.app.connect(caller).setSerialBindSchema(SCHEMA_BIND))
          .to.be.revertedWithCustomError(f.app, "AccessControlUnauthorizedAccount")
          .withArgs(caller.address, admin);
      }
    });

    it("only an operator manages devices (the admin is not an operator by default)", async function () {
      const f = await loadFixture(deployFixture);
      const role = await f.app.OPERATOR_ROLE();
      expect(role).to.equal(ethers.id("OPERATOR_ROLE"));
      for (const caller of [f.energyAdmin, f.appOwner, f.netAdmin, f.producer, f.meterOp, f.stranger]) {
        await expect(registerDevice(f, NEW_DEVICE, f.producer, { caller }))
          .to.be.revertedWithCustomError(f.app, "AccessControlUnauthorizedAccount")
          .withArgs(caller.address, role);
        await expect(f.app.connect(caller).setDeviceMaxPower(DEVICE_1, 1))
          .to.be.revertedWithCustomError(f.app, "AccessControlUnauthorizedAccount")
          .withArgs(caller.address, role);
        await expect(f.app.connect(caller).retireDevice(DEVICE_1, f.t0))
          .to.be.revertedWithCustomError(f.app, "AccessControlUnauthorizedAccount")
          .withArgs(caller.address, role);
      }
    });

    it("only the admin grants the operator role; a revoked operator loses it", async function () {
      const f = await loadFixture(deployFixture);
      const role = await f.app.OPERATOR_ROLE();
      await expect(f.app.connect(f.operator).grantRole(role, f.attacker.address)).to.be.revertedWithCustomError(
        f.app,
        "AccessControlUnauthorizedAccount"
      );
      await f.app.connect(f.energyAdmin).revokeRole(role, f.operator.address);
      await expect(registerDevice(f, NEW_DEVICE, f.producer)).to.be.revertedWithCustomError(
        f.app,
        "AccessControlUnauthorizedAccount"
      );
    });

    it("no role lets anyone mint ETT without a verified window", async function () {
      const f = await loadFixture(deployFixture);
      const w = await nextWindow(f, DEVICE_1, 1000);
      // Operator and admin submit with no attestations and with their own signatures.
      for (const caller of [f.operator, f.energyAdmin, f.appOwner, f.producer]) {
        const none = { povHash: id("x"), attestations: [] };
        await expectRejected(f, w, none, Outcome.FAIL_INCOMPLETE, "E_INSUFFICIENT_ATTESTATIONS", caller);
        const own = await meterEvidence(f, w, { signers: [[caller, ROLE_METER_OPERATOR]] });
        await expectRejected(f, w, own, Outcome.FAIL_SIG, "E_ATTESTOR_UNKNOWN", caller);
      }
      expect(await f.ledger.totalMinted()).to.equal(0n);
    });
  });

  describe("schemas", function () {
    it("submissions revert until a schema is configured", async function () {
      const f = await loadFixture(deployBare);
      await f.app.connect(f.energyAdmin).grantRole(await f.app.OPERATOR_ROLE(), f.operator.address);
      f.t0 = (await time.latest()) - 86400;
      f.validFrom = f.t0;
      await registerDevice(f, DEVICE_1, f.producer);
      expect(await f.app.meterSchemaId()).to.equal(ethers.ZeroHash);
      const w = await nextWindow(f, DEVICE_1, 1000);
      const ev = await meterEvidence(f, w);
      await expect(submitWindow(f, w, ev)).to.be.revertedWithCustomError(f.app, "SchemaNotConfigured");

      await expect(f.app.connect(f.energyAdmin).setMeterSchema(SCHEMA_METER))
        .to.emit(f.app, "MeterSchemaSet")
        .withArgs(SCHEMA_METER);
      await expect(submitWindow(f, w, ev)).to.emit(f.app, "MeterWindowMinted");
    });

    it("a schema must exist, be active, be global and have the energy fact type and purpose", async function () {
      const f = await loadFixture(deployFixture);
      const app = f.app.connect(f.energyAdmin);
      const reg = f.registry.connect(f.appOwner);
      await expect(app.setMeterSchema(ethers.ZeroHash)).to.be.revertedWithCustomError(f.app, "ZeroSchemaId");
      await expect(app.setMeterSchema(id("schema.unknown")))
        .to.be.revertedWithCustomError(f.app, "SchemaNotActive")
        .withArgs(id("schema.unknown"));
      // The carbon schema is not a meter schema, and the other way round.
      await expect(app.setMeterSchema(SCHEMA_CARBON)).to.be.revertedWithCustomError(f.app, "SchemaMismatch").withArgs(SCHEMA_CARBON);
      await expect(app.setCarbonSchema(SCHEMA_METER)).to.be.revertedWithCustomError(f.app, "SchemaMismatch").withArgs(SCHEMA_METER);
      // A schema of another application with the same id space is not ours.
      await expect(app.setMeterSchema(OTHER_SCHEMA_METER)).to.be.revertedWithCustomError(f.app, "SchemaNotActive");

      // Local (non-global) uniqueness, or another purpose, would open a second key space.
      const local = id("schema.energy.meter.local");
      await reg.setSchema(ENERGY_APP, local, meterSchema({ globalFact: false }));
      await expect(app.setMeterSchema(local)).to.be.revertedWithCustomError(f.app, "SchemaMismatch").withArgs(local);
      const otherPurpose = id("schema.energy.meter.other-purpose");
      await f.registry.connect(f.netAdmin).registerFactPurpose(FACT_METER_WINDOW, id("ETT_MINT_2"));
      await reg.setSchema(ENERGY_APP, otherPurpose, meterSchema({ purpose: id("ETT_MINT_2") }));
      await expect(app.setMeterSchema(otherPurpose)).to.be.revertedWithCustomError(f.app, "SchemaMismatch").withArgs(otherPurpose);
      // The three schemas are not interchangeable: same fact type, different purposes.
      await expect(app.setCarbonSchema(SCHEMA_BIND)).to.be.revertedWithCustomError(f.app, "SchemaMismatch").withArgs(SCHEMA_BIND);
      await expect(app.setSerialBindSchema(SCHEMA_CARBON)).to.be.revertedWithCustomError(f.app, "SchemaMismatch").withArgs(SCHEMA_CARBON);
      await expect(app.setSerialBindSchema(SCHEMA_METER)).to.be.revertedWithCustomError(f.app, "SchemaMismatch").withArgs(SCHEMA_METER);
      await expect(app.setSerialBindSchema(ethers.ZeroHash)).to.be.revertedWithCustomError(f.app, "ZeroSchemaId");
      await expect(app.setSerialBindSchema(id("schema.unknown"))).to.be.revertedWithCustomError(f.app, "SchemaNotActive");
      const bindLocal = id("schema.energy.bind.local");
      await reg.setSchema(ENERGY_APP, bindLocal, bindSchema({ factType: id("LOCAL_SERIAL"), globalFact: false }));
      await expect(app.setSerialBindSchema(bindLocal)).to.be.revertedWithCustomError(f.app, "SchemaMismatch").withArgs(bindLocal);
      await reg.setSchema(ENERGY_APP, SCHEMA_BIND_V2, bindSchema());
      await expect(app.setSerialBindSchema(SCHEMA_BIND_V2)).to.emit(f.app, "SerialBindSchemaSet").withArgs(SCHEMA_BIND_V2);
      await app.setSerialBindSchema(SCHEMA_BIND);
      const carbonLocal = id("schema.energy.carbon.local");
      await reg.setSchema(ENERGY_APP, carbonLocal, carbonSchema({ factType: id("LOCAL_SERIAL"), globalFact: false }));
      await expect(app.setCarbonSchema(carbonLocal)).to.be.revertedWithCustomError(f.app, "SchemaMismatch").withArgs(carbonLocal);

      // A deactivated schema cannot be chosen.
      await reg.setSchema(ENERGY_APP, SCHEMA_METER_V2, meterSchema());
      await reg.deactivateSchema(ENERGY_APP, SCHEMA_METER_V2);
      await expect(app.setMeterSchema(SCHEMA_METER_V2)).to.be.revertedWithCustomError(f.app, "SchemaNotActive");

      expect(await f.app.meterSchemaId()).to.equal(SCHEMA_METER);
      expect(await f.app.carbonSchemaId()).to.equal(SCHEMA_CARBON);
    });

    it("moving to a new schema version keeps every minted window unmintable", async function () {
      const f = await loadFixture(deployFixture);
      const { w } = await mintWindow(f, DEVICE_1, 1000);

      // v1 is retired in the registry: the stream stops (a verdict, not a revert) …
      await f.registry.connect(f.appOwner).deactivateSchema(ENERGY_APP, SCHEMA_METER);
      const w2 = await nextWindow(f, DEVICE_1, 500);
      await expectRejected(f, w2, await meterEvidence(f, w2), Outcome.FAIL_INCOMPLETE, "E_SCHEMA_NOT_FOUND");

      // … until the admin points the application at v2 (two operators required now).
      await f.registry
        .connect(f.appOwner)
        .setSchema(ENERGY_APP, SCHEMA_METER_V2, meterSchema({ minAttestations: 2, maxAgeSeconds: 600 }));
      await expect(f.app.connect(f.energyAdmin).setMeterSchema(SCHEMA_METER_V2))
        .to.emit(f.app, "MeterSchemaSet")
        .withArgs(SCHEMA_METER_V2);

      const both = [[f.meterOp, ROLE_METER_OPERATOR], [f.meterOp2, ROLE_METER_OPERATOR]];
      // Attestations for the old schema id no longer verify.
      await expectRejected(f, w2, await meterEvidence(f, w2, { signers: both }), Outcome.FAIL_SIG, "E_SIG_INVALID");
      // The already minted window is still a duplicate under v2 (same global key) …
      const dup = await meterEvidence(f, w, { schemaId: SCHEMA_METER_V2, signers: both });
      await expectRejected(f, w, dup, Outcome.FAIL_DUPLICATE, DUPLICATE);
      const dup2 = await meterEvidence(f, { ...w, kWh: 2000 }, { schemaId: SCHEMA_METER_V2, signers: both });
      await expectRejected(f, { ...w, kWh: 2000 }, dup2, Outcome.FAIL_DUPLICATE, DUPLICATE);
      // … and new windows mint under v2.
      const ok = await meterEvidence(f, w2, { schemaId: SCHEMA_METER_V2, signers: both });
      await expect(submitWindow(f, w2, ok)).to.emit(f.app, "MeterWindowMinted");
      expect(await f.ledger.totalMinted()).to.equal(150n);
    });
  });

  describe("devices", function () {
    it("registers a device bound to a producer, with its commissioning time and maximum power", async function () {
      const f = await loadFixture(deployFixture);
      const validFrom = f.t0 + 5 * DAY;
      const tx = await f.app
        .connect(f.operator)
        .registerDevice(NEW_DEVICE, f.producer2.address, META_NEW, 5000, validFrom, ethers.ZeroHash);
      await expect(tx)
        .to.emit(f.app, "DeviceRegistered")
        .withArgs(NEW_DEVICE, f.producer2.address, ethers.ZeroHash, META_NEW, 5000, validFrom);

      const d = await f.app.getDevice(NEW_DEVICE);
      expect(d.producer).to.equal(f.producer2.address);
      expect(d.metadataHash).to.equal(META_NEW);
      expect(d.retired).to.equal(false);
      expect(d.registeredAt).to.equal(BigInt(await time.latest()));
      expect(d.validFrom).to.equal(BigInt(validFrom));
      expect(d.validUntil).to.equal(0n);
      expect(d.replaces).to.equal(ethers.ZeroHash);
      expect(d.replacedBy).to.equal(ethers.ZeroHash);
      expect(d.maxPowerWatts).to.equal(5000n);
      expect(d.firstEntryId).to.equal(0n);
      expect(d.lastEntryId).to.equal(0n);
      expect(d.lastWindowEnd).to.equal(0n);
      expect(d.windowCount).to.equal(0n);
      expect(d.totalKWh).to.equal(0n);
      expect(await f.app.deviceOfMetadata(META_NEW)).to.equal(NEW_DEVICE);
      expect(await f.app.deviceOfMetadata(META_1)).to.equal(DEVICE_1);

      expect(await f.app.deviceCount()).to.equal(4n);
      expect(await f.app.deviceIdAt(0)).to.equal(DEVICE_1);
      expect(await f.app.deviceIdAt(3)).to.equal(NEW_DEVICE);
      expect(await f.app.deviceCountOf(f.producer.address)).to.equal(2n);
      expect(await f.app.deviceCountOf(f.producer2.address)).to.equal(2n);
      expect(await f.app.deviceOfProducerAt(f.producer.address, 1)).to.equal(DEVICE_2);
      expect(await f.app.deviceOfProducerAt(f.producer2.address, 1)).to.equal(NEW_DEVICE);
    });

    it("rejects a zero id, producer, device file, power or commissioning time, and a duplicate id", async function () {
      const f = await loadFixture(deployFixture);
      const app = f.app.connect(f.operator);
      const P = f.producer.address;
      const Z = ethers.ZeroHash;
      const vf = f.validFrom;
      await expect(app.registerDevice(Z, P, META_NEW, 1, vf, Z)).to.be.revertedWithCustomError(f.app, "ZeroDeviceId");
      await expect(app.registerDevice(NEW_DEVICE, ethers.ZeroAddress, META_NEW, 1, vf, Z)).to.be.revertedWithCustomError(f.app, "ZeroAddress");
      await expect(app.registerDevice(NEW_DEVICE, P, Z, 1, vf, Z)).to.be.revertedWithCustomError(f.app, "ZeroMetadataHash");
      await expect(app.registerDevice(NEW_DEVICE, P, META_NEW, 0, vf, Z)).to.be.revertedWithCustomError(f.app, "ZeroMaxPower");
      await expect(app.registerDevice(NEW_DEVICE, P, META_NEW, 1, 0, Z)).to.be.revertedWithCustomError(f.app, "ZeroValidFrom");
      await expect(app.registerDevice(DEVICE_1, P, META_NEW, 1, vf, Z))
        .to.be.revertedWithCustomError(f.app, "DeviceExists")
        .withArgs(DEVICE_1);
      expect(await f.app.deviceCount()).to.equal(3n);
    });

    it("the commissioning time may lie in the past, and at most one day in the future", async function () {
      const f = await loadFixture(deployFixture);
      expect(await f.app.MAX_VALID_FROM_LEAD()).to.equal(BigInt(DAY));
      const now = await time.latest();
      await time.setNextBlockTimestamp(now + 10);
      await expect(registerDevice(f, NEW_DEVICE, f.producer, { validFrom: now + 10 + DAY + 1 }))
        .to.be.revertedWithCustomError(f.app, "ValidFromTooLate")
        .withArgs(now + 10 + DAY + 1, now + 10 + DAY);
      await time.setNextBlockTimestamp(now + 20);
      await registerDevice(f, NEW_DEVICE, f.producer, { validFrom: now + 20 + DAY });
      await registerDevice(f, id("device.old"), f.producer, { validFrom: 1 });
      // A future commissioning time mints nothing early: a window cannot end in the future,
      // and nothing before validFrom is accepted.
      const w = win(NEW_DEVICE, now - HOUR, now, 10);
      await expect(submitWindow(f, w, await meterEvidence(f, w)))
        .to.be.revertedWithCustomError(f.app, "WindowBeforeValidFrom")
        .withArgs(NEW_DEVICE, now - HOUR, now + 20 + DAY);
    });

    it("the producer of a device cannot be changed, not even by re-registering", async function () {
      const f = await loadFixture(deployFixture);
      await expect(registerDevice(f, DEVICE_1, f.attacker)).to.be.revertedWithCustomError(f.app, "DeviceExists").withArgs(DEVICE_1);
      // Not after retirement either.
      await f.app.connect(f.operator).retireDevice(DEVICE_1, f.t0);
      await expect(registerDevice(f, DEVICE_1, f.attacker)).to.be.revertedWithCustomError(f.app, "DeviceExists");
      expect((await f.app.getDevice(DEVICE_1)).producer).to.equal(f.producer.address);
      // There is no function to do it, and none to switch a device off and on again.
      const names = f.app.interface.fragments.filter((x) => x.type === "function").map((x) => x.name);
      expect(
        names.filter((n) => /setProducer|transferDevice|setDeviceProducer|updateDevice|setDeviceActive|reactivate|unretire/i.test(n))
      ).to.deep.equal([]);
    });

    it("a device file (metadata hash) in service cannot be registered a second time", async function () {
      const f = await loadFixture(deployFixture);
      await expect(registerDevice(f, NEW_DEVICE, f.producer2, { metadataHash: META_1 }))
        .to.be.revertedWithCustomError(f.app, "MetadataInUse")
        .withArgs(META_1, DEVICE_1);
      // Once its carrier is retired the file can be registered again, but only from the end
      // of the carrier's validity onwards.
      const end = f.t0 + 10 * DAY;
      await f.app.connect(f.operator).retireDevice(DEVICE_1, end);
      await expect(registerDevice(f, NEW_DEVICE, f.producer2, { metadataHash: META_1, validFrom: end - 1 }))
        .to.be.revertedWithCustomError(f.app, "ValidFromBeforePredecessorEnd")
        .withArgs(DEVICE_1, end - 1, end);
      // Registering a retired device's file again IS a hand-over from it, declared or not.
      await expect(registerDevice(f, NEW_DEVICE, f.producer2, { metadataHash: META_1, validFrom: end, replaces: DEVICE_2 }))
        .to.be.revertedWithCustomError(f.app, "ReplacesMismatch")
        .withArgs(DEVICE_2, DEVICE_1);
      await expect(registerDevice(f, NEW_DEVICE, f.producer2, { metadataHash: META_1, validFrom: end }))
        .to.emit(f.app, "DeviceRegistered")
        .withArgs(NEW_DEVICE, f.producer2.address, DEVICE_1, META_1, DEVICE_POWER, end);
      expect(await f.app.deviceOfMetadata(META_1)).to.equal(NEW_DEVICE);
      expect((await f.app.getDevice(NEW_DEVICE)).replaces).to.equal(DEVICE_1);
      expect((await f.app.getDevice(DEVICE_1)).replacedBy).to.equal(NEW_DEVICE);
      // … and now the new carrier holds it.
      await expect(registerDevice(f, id("device.third"), f.producer2, { metadataHash: META_1, validFrom: end }))
        .to.be.revertedWithCustomError(f.app, "MetadataInUse")
        .withArgs(META_1, NEW_DEVICE);
    });

    it("retireDevice: operator only, known device, once, and the end of validity is bounded", async function () {
      const f = await loadFixture(deployFixture);
      const { w } = await mintWindow(f, DEVICE_1, 1000); // [t0, t0 + 1h)
      const op = f.app.connect(f.operator);
      await expect(op.retireDevice(NEW_DEVICE, f.t0)).to.be.revertedWithCustomError(f.app, "DeviceNotFound").withArgs(NEW_DEVICE);
      // Not before the end of the latest minted window, not in the future.
      const now = (await time.latest()) + 5;
      await time.setNextBlockTimestamp(now);
      await expect(op.retireDevice(DEVICE_1, w.windowEnd - 1))
        .to.be.revertedWithCustomError(f.app, "InvalidValidUntil")
        .withArgs(DEVICE_1, w.windowEnd - 1, w.windowEnd, now);
      await time.setNextBlockTimestamp(now + 1);
      await expect(op.retireDevice(DEVICE_1, now + 2))
        .to.be.revertedWithCustomError(f.app, "InvalidValidUntil")
        .withArgs(DEVICE_1, now + 2, w.windowEnd, now + 1);
      // A device without windows: not before its commissioning time.
      await expect(op.retireDevice(DEVICE_2, f.validFrom - 1)).to.be.revertedWithCustomError(f.app, "InvalidValidUntil");

      await expect(op.retireDevice(DEVICE_1, w.windowEnd)).to.emit(f.app, "DeviceRetired").withArgs(DEVICE_1, w.windowEnd);
      const d = await f.app.getDevice(DEVICE_1);
      expect(d.retired).to.equal(true);
      expect(d.validUntil).to.equal(BigInt(w.windowEnd));
      // Final: not again, with any value, and no reconfiguration.
      await expect(op.retireDevice(DEVICE_1, w.windowEnd + HOUR)).to.be.revertedWithCustomError(f.app, "DeviceIsRetired").withArgs(DEVICE_1);
      await expect(op.setDeviceMaxPower(DEVICE_1, 5)).to.be.revertedWithCustomError(f.app, "DeviceIsRetired").withArgs(DEVICE_1);
      // The producer keeps what was minted, history is kept, other devices are unaffected.
      expect(await f.ledger.balanceOf(f.producer.address)).to.equal(100n);
      expect((await f.app.getDevice(DEVICE_1)).windowCount).to.equal(1n);
      await mintWindow(f, DEVICE_2, 200);
    });

    it("a device registered by mistake with a future commissioning time can be retired (empty interval)", async function () {
      const f = await loadFixture(deployFixture);
      const now = await time.latest();
      const validFrom = now + DAY / 2;
      await registerDevice(f, NEW_DEVICE, f.producer, { validFrom });
      await expect(f.app.connect(f.operator).retireDevice(NEW_DEVICE, validFrom - 1)).to.be.revertedWithCustomError(f.app, "InvalidValidUntil");
      await expect(f.app.connect(f.operator).retireDevice(NEW_DEVICE, validFrom + 1)).to.be.revertedWithCustomError(f.app, "InvalidValidUntil");
      await f.app.connect(f.operator).retireDevice(NEW_DEVICE, validFrom);
      await time.increaseTo(validFrom + 2 * HOUR);
      const w = win(NEW_DEVICE, validFrom, validFrom + HOUR, 10);
      await expect(submitWindow(f, w, await meterEvidence(f, w))).to.be.revertedWithCustomError(f.app, "WindowAfterValidUntil");
    });
  });

  describe("validity interval: a device mints only between its commissioning and its retirement", function () {
    it("a window may not start before validFrom, to the second", async function () {
      const f = await loadFixture(deployFixture);
      const vf = f.t0 + DAY;
      await registerDevice(f, NEW_DEVICE, f.producer, { validFrom: vf });
      const before = await energyState(f);
      for (const w of [
        win(NEW_DEVICE, vf - 1, vf + HOUR, 10), // one second early
        win(NEW_DEVICE, vf - HOUR, vf, 10), // wholly before, touching
        win(NEW_DEVICE, vf - 10 * DAY, vf - 9 * DAY, 10),
      ]) {
        await expect(submitWindow(f, w, await meterEvidence(f, w)))
          .to.be.revertedWithCustomError(f.app, "WindowBeforeValidFrom")
          .withArgs(NEW_DEVICE, w.windowStart, vf);
      }
      expect(await energyState(f)).to.deep.equal(before);
      expect(await f.gate.recordCount()).to.equal(0n);
      const ok = win(NEW_DEVICE, vf, vf + HOUR, 10);
      await expect(submitWindow(f, ok, await meterEvidence(f, ok))).to.emit(f.app, "MeterWindowMinted");
    });

    it("F2 regression: a device registered a second ago cannot mint its nameplate output back to 1970", async function () {
      const f = await loadFixture(deployFixture);
      const DEV = id("device.new-1MW");
      const now = await time.latest();
      // 1 MW, commissioned an hour ago; the meter key (a genuine attestor) is compromised.
      await registerDevice(f, DEV, f.attacker, { maxPowerWatts: 1_000_000, validFrom: now - HOUR });
      const MAX = 31 * DAY;
      const full = 744_000; // kWh: 1 MW for 31 days, the cap of one window
      for (const start of [0, MAX, 2 * MAX, now - 2 * MAX, now - HOUR - 1]) {
        const w = win(DEV, start, Math.min(start + MAX, now), 10);
        await expect(submitWindow(f, w, await meterEvidence(f, { ...w, kWh: full })), `start ${start}`)
          .to.be.revertedWithCustomError(f.app, "WindowBeforeValidFrom");
      }
      expect(await f.ledger.balanceOf(f.attacker.address)).to.equal(0n);
      // All the key can mint is the device's output since it was commissioned: 1 MWh for the hour.
      const hour = win(DEV, now - HOUR, now, 1010);
      await expect(submitWindow(f, hour, await meterEvidence(f, hour)))
        .to.be.revertedWithCustomError(f.app, "ReadingAboveCapacity")
        .withArgs(DEV, 1010, 1000);
      await mintWindow(f, DEV, 1000, { window: { ...hour, kWh: 1000 } });
      expect(await f.ledger.totalMinted()).to.equal(100n);
    });

    it("a retired device mints nothing after validUntil, but late readings inside the interval are still accepted", async function () {
      const f = await loadFixture(deployFixture);
      await mintWindow(f, DEVICE_1, 1000); // [t0, t0+1h)
      const end = f.t0 + 5 * HOUR;
      await f.app.connect(f.operator).retireDevice(DEVICE_1, end);
      for (const w of [
        win(DEVICE_1, end - HOUR, end + 1, 10), // one second over
        win(DEVICE_1, end, end + HOUR, 10), // wholly after, touching
        win(DEVICE_1, end + DAY, end + DAY + HOUR, 10),
      ]) {
        await expect(submitWindow(f, w, await meterEvidence(f, w)))
          .to.be.revertedWithCustomError(f.app, "WindowAfterValidUntil")
          .withArgs(DEVICE_1, w.windowEnd, end);
      }
      // The last readings before the hand-over arrive after it: accepted, up to the second.
      const late = win(DEVICE_1, end - HOUR, end, 500);
      await expect(submitWindow(f, late, await meterEvidence(f, late))).to.emit(f.app, "MeterWindowMinted");
      expect(await f.ledger.balanceOf(f.producer.address)).to.equal(150n);
      // The exact window of an entry is still answered as a duplicate.
      await expectRejected(f, late, await meterEvidence(f, late), Outcome.FAIL_DUPLICATE, DUPLICATE);
    });
  });

  describe("hand-over: a device and its successor never cover the same second", function () {
    const NEW_ID = id("device.inverter-1.new-owner");

    it("replaces: the old device must exist, be retired, have no successor yet, and end before the new one begins", async function () {
      const f = await loadFixture(deployFixture);
      const end = f.t0 + 10 * DAY;
      await expect(registerDevice(f, NEW_ID, f.producer2, { replaces: id("device.unknown"), validFrom: end }))
        .to.be.revertedWithCustomError(f.app, "DeviceNotFound")
        .withArgs(id("device.unknown"));
      await expect(registerDevice(f, NEW_ID, f.producer2, { replaces: DEVICE_1, validFrom: end }))
        .to.be.revertedWithCustomError(f.app, "ReplacedDeviceNotRetired")
        .withArgs(DEVICE_1);
      await f.app.connect(f.operator).retireDevice(DEVICE_1, end);
      await expect(registerDevice(f, NEW_ID, f.producer2, { replaces: DEVICE_1, validFrom: end - 1 }))
        .to.be.revertedWithCustomError(f.app, "ValidFromBeforePredecessorEnd")
        .withArgs(DEVICE_1, end - 1, end);

      const tx = await registerDevice(f, NEW_ID, f.producer2, { replaces: DEVICE_1, validFrom: end });
      const meta = (await f.app.getDevice(NEW_ID)).metadataHash;
      await expect(tx)
        .to.emit(f.app, "DeviceRegistered")
        .withArgs(NEW_ID, f.producer2.address, DEVICE_1, meta, DEVICE_POWER, end);
      expect((await f.app.getDevice(NEW_ID)).replaces).to.equal(DEVICE_1);
      expect((await f.app.getDevice(DEVICE_1)).replacedBy).to.equal(NEW_ID);

      // One successor only: a second one could cover the same time again. Neither declared …
      await expect(registerDevice(f, id("device.second-successor"), f.attacker, { replaces: DEVICE_1, validFrom: end }))
        .to.be.revertedWithCustomError(f.app, "DeviceAlreadyReplaced")
        .withArgs(DEVICE_1, NEW_ID);
      // … nor through the old device file (NEW_ID was registered under a new one).
      expect(meta).to.not.equal(META_1);
      await expect(registerDevice(f, id("device.second-successor"), f.attacker, { metadataHash: META_1, validFrom: end }))
        .to.be.revertedWithCustomError(f.app, "DeviceAlreadyReplaced")
        .withArgs(DEVICE_1, NEW_ID);
    });

    it("F1 regression: the hand-over PoC (1,500 kWh physical, 3,000 kWh minted) is impossible in both directions", async function () {
      const f = await loadFixture(deployFixture);
      // The physical meter (device file META_1) produces 1,000 kWh in one hour. Producer A mints it.
      const { w } = await mintWindow(f, DEVICE_1, 1000);
      expect(await f.ledger.balanceOf(f.producer.address)).to.equal(100n);

      // Hand-over at the end of that hour: retire, then register the successor.
      const handOver = w.windowEnd;
      // The old way (a new id for the same device file while the old one is in service) is refused …
      await expect(registerDevice(f, NEW_ID, f.producer2, { metadataHash: META_1 }))
        .to.be.revertedWithCustomError(f.app, "MetadataInUse");
      await f.app.connect(f.operator).retireDevice(DEVICE_1, handOver);
      // … and after retirement the successor cannot be back-dated into the old device's time,
      // whether it is declared (replaces), recognised by its device file, or both.
      for (const opts of [
        { metadataHash: META_1 },
        { replaces: DEVICE_1 },
        { metadataHash: META_1, replaces: DEVICE_1 },
      ]) {
        await expect(registerDevice(f, NEW_ID, f.producer2, { ...opts, validFrom: f.validFrom }))
          .to.be.revertedWithCustomError(f.app, "ValidFromBeforePredecessorEnd")
          .withArgs(DEVICE_1, f.validFrom, handOver);
      }
      await registerDevice(f, NEW_ID, f.producer2, { metadataHash: META_1, replaces: DEVICE_1, validFrom: handOver });

      // Direction 1: the very same hour, same reading, under the new id.
      const again = win(NEW_ID, w.windowStart, w.windowEnd, w.kWh);
      await expect(submitWindow(f, again, await meterEvidence(f, again)))
        .to.be.revertedWithCustomError(f.app, "WindowBeforeValidFrom")
        .withArgs(NEW_ID, w.windowStart, handOver);
      expect(await f.ledger.balanceOf(f.producer2.address)).to.equal(0n);

      // The new owner mints the next hour (500 kWh).
      const later = win(NEW_ID, handOver, handOver + HOUR, 500);
      await expect(submitWindow(f, later, await meterEvidence(f, later))).to.emit(f.app, "MeterWindowMinted");

      // Direction 2: that hour under the old id. It cannot be switched back on …
      const names = f.app.interface.fragments.filter((x) => x.type === "function").map((x) => x.name);
      expect(names.includes("setDeviceActive")).to.equal(false);
      await expect(f.app.connect(f.operator).retireDevice(DEVICE_1, handOver + HOUR)).to.be.revertedWithCustomError(f.app, "DeviceIsRetired");
      // … and it mints nothing after its end.
      const laterOld = win(DEVICE_1, later.windowStart, later.windowEnd, 500);
      await expect(submitWindow(f, laterOld, await meterEvidence(f, laterOld)))
        .to.be.revertedWithCustomError(f.app, "WindowAfterValidUntil")
        .withArgs(DEVICE_1, later.windowEnd, handOver);
      // A window straddling the hand-over belongs to neither id.
      for (const dev of [DEVICE_1, NEW_ID]) {
        const straddle = win(dev, handOver - 1800, handOver + 1800 + HOUR, 10);
        await expect(submitWindow(f, straddle, await meterEvidence(f, straddle))).to.be.reverted;
      }

      // 1,500 kWh physical, 1,500 kWh minted.
      expect(await f.ledger.totalMinted()).to.equal(150n);
      expect(await f.ledger.balanceOf(f.producer.address)).to.equal(100n);
      expect(await f.ledger.balanceOf(f.producer2.address)).to.equal(50n);
    });

    it("F2 regression: time a device spent out of service (between retirement and its successor) can never be minted", async function () {
      const f = await loadFixture(deployFixture);
      // Taken out of service at `off`; its successor is commissioned three hours later.
      const off = f.t0 + DAY;
      const on = off + 3 * HOUR;
      await f.app.connect(f.operator).retireDevice(DEVICE_1, off);
      await registerDevice(f, NEW_ID, f.producer, { metadataHash: META_1, replaces: DEVICE_1, validFrom: on });

      const gap = [off + 60, off + 60 + HOUR];
      const old = win(DEVICE_1, ...gap, 1000);
      await expect(submitWindow(f, old, await meterEvidence(f, old))).to.be.revertedWithCustomError(f.app, "WindowAfterValidUntil");
      const neu = win(NEW_ID, ...gap, 1000);
      await expect(submitWindow(f, neu, await meterEvidence(f, neu))).to.be.revertedWithCustomError(f.app, "WindowBeforeValidFrom");
      expect(await f.ledger.totalMinted()).to.equal(0n);
      // Both sides of the gap still mint.
      await mintWindow(f, DEVICE_1, 10, { window: win(DEVICE_1, off - HOUR, off, 10) });
      await mintWindow(f, NEW_ID, 10, { window: win(NEW_ID, on, on + HOUR, 10) });
    });

    it("a chain of hand-overs keeps every interval apart", async function () {
      const f = await loadFixture(deployFixture);
      const ids = [DEVICE_1, id("gen.2"), id("gen.3"), id("gen.4")];
      const owners = [f.producer, f.producer2, f.buyer, f.attacker];
      let cut = f.t0;
      for (let i = 1; i < ids.length; i++) {
        cut += DAY;
        await mintWindow(f, ids[i - 1], 100, { window: win(ids[i - 1], cut - HOUR, cut, 100) });
        await f.app.connect(f.operator).retireDevice(ids[i - 1], cut);
        await registerDevice(f, ids[i], owners[i], { metadataHash: META_1, replaces: ids[i - 1], validFrom: cut });
      }
      await mintWindow(f, ids[3], 100, { window: win(ids[3], cut, cut + HOUR, 100) });
      // No id accepts a window of another generation.
      for (let i = 0; i < ids.length; i++) {
        for (let g = 0; g < ids.length; g++) {
          if (g === i) continue;
          const start = f.t0 + g * DAY + 2 * HOUR; // inside generation g, clear of its minted windows
          const w = win(ids[i], start, start + HOUR, 10);
          await expect(submitWindow(f, w, await meterEvidence(f, w)), `device ${i} in generation ${g}`).to.be.reverted;
        }
      }
      expect(await f.ledger.totalMinted()).to.equal(40n);
      for (let i = 0; i < owners.length; i++) expect(await f.ledger.balanceOf(owners[i].address)).to.equal(10n);
    });
  });

  describe("meter window: happy path", function () {
    it("mints exactly 1 ETT per 10 kWh to the device's producer, in one transaction", async function () {
      const f = await loadFixture(deployFixture);
      const w = await nextWindow(f, DEVICE_1, 1230);
      const ev = await meterEvidence(f, w);

      const res = await windowResult(f, w, ev);
      expect(res.minted).to.equal(true);
      expect(res.outcome).to.equal(BigInt(Outcome.PASS));
      expect(res.entryId).to.equal(1n);

      const tx = await submitWindow(f, w, ev);
      const recordId = await f.gate.recordOf(ENERGY_APP, ev.claim.subject);
      expect(recordId).to.not.equal(ethers.ZeroHash);

      await expect(tx)
        .to.emit(f.app, "MeterWindowMinted")
        .withArgs(DEVICE_1, f.producer.address, 1n, w.windowStart, w.windowEnd, 1230n, 123n, recordId);
      await expect(tx)
        .to.emit(f.ledger, "ETTMinted")
        .withArgs(1n, DEVICE_1, f.producer.address, w.windowStart, w.windowEnd, 1230n, 123n, recordId);
      await expect(tx).to.emit(f.gate, "ClaimPassed");
      await expect(tx).to.not.emit(f.app, "MeterWindowRejected");

      // Balances and totals.
      expect(await f.ledger.balanceOf(f.producer.address)).to.equal(123n);
      expect(await f.ledger.balanceOf(f.stranger.address)).to.equal(0n); // the submitter gets nothing
      expect(await f.ledger.totalMinted()).to.equal(123n);
      expect(await f.ledger.totalConsumed()).to.equal(0n);

      // The entry.
      const e = await f.ledger.getEntry(1);
      expect(e.deviceId).to.equal(DEVICE_1);
      expect(e.producer).to.equal(f.producer.address);
      expect(e.windowStart).to.equal(BigInt(w.windowStart));
      expect(e.windowEnd).to.equal(BigInt(w.windowEnd));
      expect(e.kWh).to.equal(1230n);
      expect(e.units).to.equal(123n);
      expect(e.recordId).to.equal(recordId);
      expect(e.mintedAt).to.equal(BigInt(await time.latest()));
      expect(await f.ledger.entryOfWindow(DEVICE_1, w.windowStart, w.windowEnd)).to.equal(1n);
      expect(await f.ledger.entryOfRecord(recordId)).to.equal(1n);

      // The device.
      const d = await f.app.getDevice(DEVICE_1);
      expect(d.lastWindowEnd).to.equal(BigInt(w.windowEnd));
      expect(d.firstEntryId).to.equal(1n);
      expect(d.lastEntryId).to.equal(1n);
      expect(d.windowCount).to.equal(1n);
      expect(d.totalKWh).to.equal(1230n);
      const node = await f.app.getWindow(DEVICE_1, 1);
      expect([node.windowStart, node.windowEnd, node.prevEntryId, node.nextEntryId]).to.deep.equal(
        [BigInt(w.windowStart), BigInt(w.windowEnd), 0n, 0n]
      );
      // The entry is a window of this device only.
      expect((await f.app.getWindow(DEVICE_2, 1)).windowEnd).to.equal(0n);

      // The PoV record: bound to this application, this consumer, this claim.
      const rec = await f.gate.getRecord(recordId);
      expect(rec.appId).to.equal(ENERGY_APP);
      expect(rec.subject).to.equal(meterSubject(DEVICE_1, f.producer.address, w.windowStart, w.windowEnd, 1230));
      expect(rec.schemaId).to.equal(SCHEMA_METER);
      expect(rec.povHash).to.equal(ev.povHash);
      expect(rec.factHash).to.equal(meterFact(DEVICE_1, w.windowStart, w.windowEnd));
      expect(rec.consumer).to.equal(await f.app.getAddress());
      expect(rec.status).to.equal(BigInt(RecordStatus.VALID));
      // Global key: scope zero, shared by every application.
      const key = ethers.keccak256(
        ethers.AbiCoder.defaultAbiCoder().encode(
          ["bytes32", "bytes32", "bytes32", "bytes32"],
          [ethers.ZeroHash, FACT_METER_WINDOW, PURPOSE_ETT_MINT, rec.factHash]
        )
      );
      expect(rec.uniquenessKey).to.equal(key);
      expect(await f.oneClaim.isClaimed(key)).to.equal(true);
      const [attestors, roles] = await f.gate.getRecordAttestors(recordId);
      expect(attestors).to.deep.equal([f.meterOp.address]);
      expect(roles).to.deep.equal([ROLE_METER_OPERATOR]);
    });

    it("anyone may submit; the units always go to the registered producer", async function () {
      const f = await loadFixture(deployFixture);
      const callers = [f.stranger, f.producer, f.meterOp, f.attacker, f.operator];
      for (const caller of callers) await mintWindow(f, DEVICE_1, 100, { caller });
      await mintWindow(f, DEVICE_3, 300, { caller: f.producer }); // producer 1 submits producer 2's window
      expect(await f.ledger.balanceOf(f.producer.address)).to.equal(50n);
      expect(await f.ledger.balanceOf(f.producer2.address)).to.equal(30n);
      for (const caller of [f.stranger, f.meterOp, f.attacker, f.operator]) {
        expect(await f.ledger.balanceOf(caller.address)).to.equal(0n);
      }
    });

    it("consecutive windows, gaps and several devices accumulate", async function () {
      const f = await loadFixture(deployFixture);
      await mintWindow(f, DEVICE_1, 500); // [t0, t0+1h)
      await mintWindow(f, DEVICE_1, 700); // adjacent: [t0+1h, t0+2h)
      // a gap is allowed
      await mintWindow(f, DEVICE_1, 10, { window: win(DEVICE_1, f.t0 + 5 * HOUR, f.t0 + 6 * HOUR, 10) });
      await mintWindow(f, DEVICE_2, 1000); // same producer, other device, same times as the first
      await mintWindow(f, DEVICE_3, 90, { length: 900 }); // 15-minute window, other producer

      expect(await f.ledger.balanceOf(f.producer.address)).to.equal(50n + 70n + 1n + 100n);
      expect(await f.ledger.balanceOf(f.producer2.address)).to.equal(9n);
      expect(await f.ledger.totalMinted()).to.equal(230n);
      expect(await f.ledger.entryCount()).to.equal(5n);
      const d1 = await f.app.getDevice(DEVICE_1);
      expect(d1.lastWindowEnd).to.equal(BigInt(f.t0 + 6 * HOUR));
      expect(d1.windowCount).to.equal(3n);
      expect(d1.totalKWh).to.equal(1210n);
    });

    it("a window that ended this very second is accepted", async function () {
      const f = await loadFixture(deployFixture);
      const now = await time.latest();
      const w = win(DEVICE_1, now - HOUR, now + 10, 100);
      const ev = await meterEvidence(f, w);
      await time.setNextBlockTimestamp(now + 9);
      await expect(submitWindow(f, w, ev)).to.be.revertedWithCustomError(f.app, "WindowNotEnded").withArgs(now + 10, now + 9);
      await time.setNextBlockTimestamp(now + 10);
      await expect(submitWindow(f, w, ev)).to.emit(f.app, "MeterWindowMinted");
    });

    it("extra attestors beyond the quorum are fine", async function () {
      const f = await loadFixture(deployFixture);
      const w = await nextWindow(f, DEVICE_1, 100);
      const ev = await meterEvidence(f, w, {
        signers: [[f.meterOp, ROLE_METER_OPERATOR], [f.meterOp2, ROLE_METER_OPERATOR]],
      });
      await expect(submitWindow(f, w, ev)).to.emit(f.app, "MeterWindowMinted");
    });
  });

  describe("meter window: caller errors revert", function () {
    it("unknown device", async function () {
      const f = await loadFixture(deployFixture);
      const w = win(NEW_DEVICE, f.t0, f.t0 + HOUR, 100);
      await expect(submitWindow(f, w, await meterEvidence(f, w)))
        .to.be.revertedWithCustomError(f.app, "DeviceNotFound")
        .withArgs(NEW_DEVICE);
    });

    it("a window outside the device's validity interval", async function () {
      const f = await loadFixture(deployFixture);
      const early = win(DEVICE_1, f.validFrom - HOUR, f.validFrom, 100);
      await expect(submitWindow(f, early, await meterEvidence(f, early)))
        .to.be.revertedWithCustomError(f.app, "WindowBeforeValidFrom")
        .withArgs(DEVICE_1, f.validFrom - HOUR, f.validFrom);
      await f.app.connect(f.operator).retireDevice(DEVICE_1, f.t0);
      const w = await nextWindow(f, DEVICE_1, 100);
      await expect(submitWindow(f, w, await meterEvidence(f, w)))
        .to.be.revertedWithCustomError(f.app, "WindowAfterValidUntil")
        .withArgs(DEVICE_1, w.windowEnd, f.t0);
    });

    it("window end not after its start", async function () {
      const f = await loadFixture(deployFixture);
      for (const w of [win(DEVICE_1, f.t0, f.t0, 100), win(DEVICE_1, f.t0, f.t0 - 1, 100), win(DEVICE_1, 0, 0, 100)]) {
        await expect(submitWindow(f, w, await meterEvidence(f, w)))
          .to.be.revertedWithCustomError(f.app, "InvalidWindow")
          .withArgs(w.windowStart, w.windowEnd);
      }
    });

    it("window ending in the future", async function () {
      const f = await loadFixture(deployFixture);
      const now = await time.latest();
      for (const w of [win(DEVICE_1, now - HOUR, now + HOUR, 100), win(DEVICE_1, now + HOUR, now + 2 * HOUR, 100)]) {
        await expect(submitWindow(f, w, await meterEvidence(f, w))).to.be.revertedWithCustomError(f.app, "WindowNotEnded");
      }
    });

    it("zero kWh", async function () {
      const f = await loadFixture(deployFixture);
      const w = await nextWindow(f, DEVICE_1, 0);
      await expect(submitWindow(f, w, await meterEvidence(f, w))).to.be.revertedWithCustomError(f.app, "ZeroKWh");
    });

    it("kWh that is not a whole multiple of 10, even when genuinely attested", async function () {
      const f = await loadFixture(deployFixture);
      for (const kWh of [1, 5, 9, 11, 19, 105, 1234, 99999]) {
        const w = await nextWindow(f, DEVICE_1, kWh);
        await expect(submitWindow(f, w, await meterEvidence(f, w)))
          .to.be.revertedWithCustomError(f.app, "KWhNotMultipleOfTen")
          .withArgs(kWh);
      }
      expect(await f.ledger.totalMinted()).to.equal(0n);
      expect(await f.gate.recordCount()).to.equal(0n);
    });

    it("the application removed as a PoV consumer", async function () {
      const f = await loadFixture(deployFixture);
      await f.registry.connect(f.appOwner).setConsumer(ENERGY_APP, await f.app.getAddress(), false);
      const w = await nextWindow(f, DEVICE_1, 100);
      await expect(submitWindow(f, w, await meterEvidence(f, w))).to.be.revertedWithCustomError(f.gate, "NotConsumer");
    });

    it("more attestations than the gate accepts", async function () {
      const f = await loadFixture(deployFixture);
      const w = await nextWindow(f, DEVICE_1, 100);
      const ev = await meterEvidence(f, w);
      ev.attestations = Array(17).fill(ev.attestations[0]);
      await expect(submitWindow(f, w, ev)).to.be.revertedWithCustomError(f.gate, "TooManyAttestations");
    });

    it("a window longer than 31 days", async function () {
      const f = await loadFixture(deployFixture);
      const now = await time.latest();
      const max = 31 * DAY;
      const tooLong = win(DEVICE_1, now - max - 1, now, 100);
      await expect(submitWindow(f, tooLong, await meterEvidence(f, tooLong)))
        .to.be.revertedWithCustomError(f.app, "WindowTooLong")
        .withArgs(max + 1, max);
      const year = win(DEVICE_1, now - 300 * DAY, now, 100);
      await expect(submitWindow(f, year, await meterEvidence(f, year))).to.be.revertedWithCustomError(f.app, "WindowTooLong");
      // Exactly 31 days is accepted, and it may start before the device was registered.
      const exact = win(DEVICE_1, now - max, now, 100);
      expect(BigInt(exact.windowStart) < (await f.app.getDevice(DEVICE_1)).registeredAt).to.equal(true);
      await expect(submitWindow(f, exact, await meterEvidence(f, exact))).to.emit(f.app, "MeterWindowMinted");
    });

    it("a reverted submission leaves no trace", async function () {
      const f = await loadFixture(deployFixture);
      const before = await energyState(f);
      const w = await nextWindow(f, DEVICE_1, 15);
      await expect(submitWindow(f, w, await meterEvidence(f, w))).to.be.reverted;
      expect(await energyState(f)).to.deep.equal(before);
    });
  });

  describe("meter window: rejections do not revert and change nothing", function () {
    it("no attestations", async function () {
      const f = await loadFixture(deployFixture);
      const w = await nextWindow(f, DEVICE_1, 1000);
      await expectRejected(f, w, { povHash: id("e"), attestations: [] }, Outcome.FAIL_INCOMPLETE, "E_INSUFFICIENT_ATTESTATIONS");
    });

    it("signature by a key that is not an attestor", async function () {
      const f = await loadFixture(deployFixture);
      const w = await nextWindow(f, DEVICE_1, 1000);
      for (const signer of [f.attacker, f.producer, f.operator, f.energyAdmin]) {
        const ev = await meterEvidence(f, w, { signers: [[signer, ROLE_METER_OPERATOR]] });
        await expectRejected(f, w, ev, Outcome.FAIL_SIG, "E_ATTESTOR_UNKNOWN");
      }
    });

    it("an attestor without the meter-operator role (a carbon verifier)", async function () {
      const f = await loadFixture(deployFixture);
      const w = await nextWindow(f, DEVICE_1, 1000);
      const asOperator = await meterEvidence(f, w, { signers: [[f.verifier, ROLE_METER_OPERATOR]] });
      // The verifier's key is not even approved by the network for the meter-window fact type …
      await expectRejected(f, w, asOperator, Outcome.FAIL_SIG, "E_ATTESTOR_NOT_NETWORK_APPROVED");
      // … and with that approval it still does not hold the role in the application.
      await f.registry.connect(f.netAdmin).setFactTypeAttestor(FACT_METER_WINDOW, f.verifier.address, true);
      const asOperator2 = await meterEvidence(f, w, { signers: [[f.verifier, ROLE_METER_OPERATOR]] });
      await expectRejected(f, w, asOperator2, Outcome.FAIL_SIG, "E_ROLE_NOT_ASSIGNED");
      const asVerifier = await meterEvidence(f, w, { signers: [[f.verifier, ROLE_VERIFIER]] });
      await expectRejected(f, w, asVerifier, Outcome.FAIL_INCOMPLETE, "E_QUORUM_MISSING");
    });

    it("a forged attestation naming a real attestor", async function () {
      const f = await loadFixture(deployFixture);
      const w = await nextWindow(f, DEVICE_1, 1000);
      const ev = await meterEvidence(f, w, { signers: [[f.attacker, ROLE_METER_OPERATOR]] });
      ev.attestations[0].attestor = f.meterOp.address;
      await expectRejected(f, w, ev, Outcome.FAIL_SIG, "E_SIG_INVALID");
      // a malformed signature is a verdict too, not a revert
      const junk = await meterEvidence(f, w);
      junk.attestations[0].signature = "0x1234";
      await expectRejected(f, w, junk, Outcome.FAIL_SIG, "E_SIG_INVALID");
    });

    it("stale, expired and not-yet-valid attestations", async function () {
      const f = await loadFixture(deployFixture);
      const w = await nextWindow(f, DEVICE_1, 1000);
      const now = await time.latest();
      const stale = await meterEvidence(f, w, { issuedAt: now - 3601, expiresAt: now + 3600 });
      await expectRejected(f, w, stale, Outcome.FAIL_STALE, "E_STALE_ATTESTATION");
      const expired = await meterEvidence(f, w, { issuedAt: now - 100, expiresAt: now - 1 });
      await expectRejected(f, w, expired, Outcome.FAIL_STALE, "E_EXPIRED_ATTESTATION");
      const early = await meterEvidence(f, w, { issuedAt: now + 3600, expiresAt: now + 7200 });
      await expectRejected(f, w, early, Outcome.FAIL_STALE, "E_NOT_YET_VALID");
    });

    it("a genuine attestation that was not used in time", async function () {
      const f = await loadFixture(deployFixture);
      const w = await nextWindow(f, DEVICE_1, 1000);
      const ev = await meterEvidence(f, w);
      await time.increase(3601);
      const before = await energyState(f);
      await expect(submitWindow(f, w, ev)).to.emit(f.app, "MeterWindowRejected");
      expect(await energyState(f)).to.deep.equal(before);
    });

    it("a suspended or revoked attestor, and a network-wide suspension", async function () {
      const f = await loadFixture(deployFixture);
      const w = await nextWindow(f, DEVICE_1, 1000);
      const ev = await meterEvidence(f, w);

      await f.registry.connect(f.netAdmin).setNetworkSuspended(f.meterOp.address, true, "key compromise");
      let res = await windowResult(f, w, ev);
      expect(res.minted).to.equal(false);
      expect(res.outcome).to.equal(BigInt(Outcome.FAIL_REVOKED));
      await submitWindow(f, w, ev);
      expect(await f.ledger.totalMinted()).to.equal(0n);
      expect(await f.gate.recordCount()).to.equal(0n);
      expect((await f.app.getDevice(DEVICE_1)).lastWindowEnd).to.equal(0n);
      expect((await f.app.getDevice(DEVICE_1)).firstEntryId).to.equal(0n);

      // Once reinstated, what the key signed before or during the suspension stays worthless …
      await f.registry.connect(f.netAdmin).setNetworkSuspended(f.meterOp.address, false, "resolved");
      await expect(submitWindow(f, w, ev))
        .to.emit(f.app, "MeterWindowRejected")
        .withArgs(DEVICE_1, w.windowStart, w.windowEnd, 1000n, Outcome.FAIL_STALE, "E_SIGNED_WHILE_INACTIVE");
      // … and a fresh attestation mints.
      await expect(submitWindow(f, w, await meterEvidence(f, w))).to.emit(f.app, "MeterWindowMinted");

      // Suspended by the application: refused, and the key cannot be made ACTIVE again.
      const w2 = await nextWindow(f, DEVICE_1, 1000);
      const ev2 = await meterEvidence(f, w2);
      await f.registry.connect(f.appOwner).setAttestorStatus(ENERGY_APP, f.meterOp.address, AttestorStatus.SUSPENDED, "audit");
      res = await windowResult(f, w2, ev2);
      expect(res.minted).to.equal(false);
      expect(res.outcome).to.equal(BigInt(Outcome.FAIL_REVOKED));
      await expect(submitWindow(f, w2, ev2))
        .to.emit(f.app, "MeterWindowRejected")
        .withArgs(DEVICE_1, w2.windowStart, w2.windowEnd, 1000n, Outcome.FAIL_REVOKED, "E_ATTESTOR_NOT_ACTIVE");
      await expect(
        f.registry.connect(f.appOwner).setAttestorStatus(ENERGY_APP, f.meterOp.address, AttestorStatus.ACTIVE, "cleared")
      ).to.be.revertedWithCustomError(f.registry, "ReinstatementNotAllowed");
    });

    it("a deactivated schema", async function () {
      const f = await loadFixture(deployFixture);
      await f.registry.connect(f.appOwner).deactivateSchema(ENERGY_APP, SCHEMA_METER);
      const w = await nextWindow(f, DEVICE_1, 1000);
      await expectRejected(f, w, await meterEvidence(f, w), Outcome.FAIL_INCOMPLETE, "E_SCHEMA_NOT_FOUND");
    });

    it("a rejected window can be submitted again with good evidence", async function () {
      const f = await loadFixture(deployFixture);
      const w = await nextWindow(f, DEVICE_1, 1000);
      await expectRejected(f, w, { povHash: id("e"), attestations: [] }, Outcome.FAIL_INCOMPLETE, "E_INSUFFICIENT_ATTESTATIONS");
      await expect(submitWindow(f, w, await meterEvidence(f, w))).to.emit(f.app, "MeterWindowMinted");
      expect(await f.ledger.balanceOf(f.producer.address)).to.equal(100n);
    });
  });

  describe("the same window cannot be minted twice", function () {
    it("resubmitting the identical evidence is FAIL_DUPLICATE", async function () {
      const f = await loadFixture(deployFixture);
      const { w, ev } = await mintWindow(f, DEVICE_1, 1000);
      await expectRejected(f, w, ev, Outcome.FAIL_DUPLICATE, DUPLICATE);
      // … also with a fresh signature, another evidence hash and another attestor.
      const fresh = await meterEvidence(f, w, { povHash: id("other evidence"), signers: [[f.meterOp2, ROLE_METER_OPERATOR]] });
      await expectRejected(f, w, fresh, Outcome.FAIL_DUPLICATE, DUPLICATE);
      expect(await f.ledger.balanceOf(f.producer.address)).to.equal(100n);
    });

    it("the same window with a DIFFERENT, genuinely attested reading is FAIL_DUPLICATE", async function () {
      const f = await loadFixture(deployFixture);
      const { w } = await mintWindow(f, DEVICE_1, 1000);
      for (const kWh of [1010, 990, 10, 500000]) {
        const again = { ...w, kWh };
        const ev = await meterEvidence(f, again);
        await expectRejected(f, again, ev, Outcome.FAIL_DUPLICATE, DUPLICATE);
      }
      expect(await f.ledger.balanceOf(f.producer.address)).to.equal(100n);
      expect(await f.ledger.entryCount()).to.equal(1n);
    });

    it("an older window stays a duplicate after later windows were minted", async function () {
      const f = await loadFixture(deployFixture);
      const first = await mintWindow(f, DEVICE_1, 1000);
      await mintWindow(f, DEVICE_1, 500);
      await mintWindow(f, DEVICE_1, 500);
      await expectRejected(f, first.w, await meterEvidence(f, first.w), Outcome.FAIL_DUPLICATE, DUPLICATE);
      const other = { ...first.w, kWh: 2000 };
      await expectRejected(f, other, await meterEvidence(f, other), Outcome.FAIL_DUPLICATE, DUPLICATE);
    });

    it("a duplicate is a duplicate whatever comes with it: bad signatures, no signatures (still no mint)", async function () {
      const f = await loadFixture(deployFixture);
      const { w } = await mintWindow(f, DEVICE_1, 1000);
      const ev = await meterEvidence(f, w, { signers: [[f.attacker, ROLE_METER_OPERATOR]] });
      await expectRejected(f, w, ev, Outcome.FAIL_DUPLICATE, DUPLICATE);
      await expectRejected(f, w, { povHash: id("e"), attestations: [] }, Outcome.FAIL_DUPLICATE, DUPLICATE);
    });

    it("F4 regression: replaying a successful mint after its attestation expired does not touch the attestor's fail counter", async function () {
      const f = await loadFixture(deployFixture);
      const { w, ev } = await mintWindow(f, DEVICE_1, 1000); // honest, successful
      const before = await f.registry.getAttestor(ENERGY_APP, f.meterOp.address);
      expect(before.failCount).to.equal(0n);
      expect(before.passCount).to.equal(1n);

      await time.increase(3601); // the attestation is stale now
      const state = await energyState(f);
      const res = await windowResult(f, w, ev, f.attacker);
      expect(res.minted).to.equal(false);
      expect(res.outcome).to.equal(BigInt(Outcome.FAIL_DUPLICATE)); // was FAIL_STALE, from the gate
      for (let i = 0; i < 25; i++) {
        await expect(submitWindow(f, w, ev, f.attacker)).to.not.emit(f.gate, "ClaimFailed");
      }
      const after = await f.registry.getAttestor(ENERGY_APP, f.meterOp.address);
      expect(after.failCount).to.equal(0n);
      expect(after.passCount).to.equal(1n);
      expect(await energyState(f)).to.deep.equal(state);
    });

    it("revoking the PoV record does not make the window mintable again", async function () {
      const f = await loadFixture(deployFixture);
      const { w, ev } = await mintWindow(f, DEVICE_1, 1000);
      const recordId = await f.gate.recordOf(ENERGY_APP, ev.claim.subject);
      await f.gate.connect(f.appOwner).revoke(recordId, "meter fault");
      expect(await f.gate.isValid(recordId)).to.equal(false);
      await expectRejected(f, w, await meterEvidence(f, w), Outcome.FAIL_DUPLICATE, DUPLICATE);
      const other = { ...w, kWh: 900 };
      await expectRejected(f, other, await meterEvidence(f, other), Outcome.FAIL_DUPLICATE, DUPLICATE);
    });

    it("anywhere: a window claimed through another application cannot be minted here", async function () {
      const f = await loadFixture(deployFixture);
      const w = await nextWindow(f, DEVICE_1, 1000);
      // The other application (allowed on the shared METER_WINDOW fact type) claims the fact first.
      const foreignClaim = {
        appId: OTHER_APP,
        subject: id("other subject"),
        schemaId: OTHER_SCHEMA_METER,
        povHash: id("other evidence"),
        factHash: meterFact(w.deviceId, w.windowStart, w.windowEnd),
      };
      const now = await time.latest();
      const att = await signAttestation(f.foreignAttestor, f.gate, foreignClaim, ROLE_METER_OPERATOR, now, now + 3600);
      await f.gate.connect(f.rawConsumer).verify(foreignClaim, [att]);
      expect(await f.gate.recordCount()).to.equal(1n);

      await expectRejected(f, w, await meterEvidence(f, w), Outcome.FAIL_DUPLICATE, "E_FACT_ALREADY_CLAIMED");
      expect(await f.ledger.totalMinted()).to.equal(0n);
    });

    it("the same times on another device are a different window", async function () {
      const f = await loadFixture(deployFixture);
      const { w } = await mintWindow(f, DEVICE_1, 1000);
      const twin = { ...w, deviceId: DEVICE_2 };
      await expect(submitWindow(f, twin, await meterEvidence(f, twin))).to.emit(f.app, "MeterWindowMinted");
      expect(await f.ledger.balanceOf(f.producer.address)).to.equal(200n);
    });
  });

  describe("overlapping and out-of-order windows", function () {
    // History of DEVICE_1 after setup: entry 1 = [t0+2h, t0+3h), entry 2 = [t0+3h, t0+4h),
    // entry 3 = [t0+6h, t0+7h). So: a free stretch before 2h, and a gap from 4h to 6h.
    async function withHistory() {
      const f = await deployFixture();
      await mintWindow(f, DEVICE_1, 500, { window: win(DEVICE_1, f.t0 + 2 * HOUR, f.t0 + 3 * HOUR, 500) });
      await mintWindow(f, DEVICE_1, 500);
      await mintWindow(f, DEVICE_1, 500, { window: win(DEVICE_1, f.t0 + 6 * HOUR, f.t0 + 7 * HOUR, 500) });
      return f;
    }
    const at = (f, hours) => f.t0 + Math.round(hours * HOUR);
    const S = 1 / 3600; // one second, in hours

    // [name, start, end, entry the window collides with]
    const overlaps = [
      ["contained: lies inside a minted window", 2.25, 2.75, 1],
      ["contained: lies inside the latest window", 6.25, 6.75, 3],
      ["containing: covers one minted window entirely", 5.5, 7.5, 3],
      ["containing: covers the whole history", 1, 8, 1],
      ["containing: covers a window and both gaps around it", 4.5, 7.5, 3],
      ["left-overlap: starts in a gap, ends inside the next window", 5, 6.5, 3],
      ["left-overlap: starts before the history, ends inside its first window", 1, 2.5, 1],
      ["left-overlap by one second", 5, 6 + S, 3],
      ["right-overlap: starts inside a window, ends in the gap after it", 3.5, 5, 2],
      ["right-overlap: starts inside the latest window, ends after it", 6.5, 8, 3],
      ["right-overlap by one second", 4 - S, 5, 2],
      ["straddles two adjacent minted windows", 2.5, 3.5, 1],
      ["bridges the gap, touching neither end cleanly", 3.5, 6.5, 2],
      ["same start as a minted window, longer", 3, 5, 2],
      ["same start as a minted window, shorter", 3, 3.5, 2],
      ["same end as a minted window, earlier start", 5, 7, 3],
      ["same end as a minted window, later start", 6.5, 7, 3],
      ["fills the gap exactly, plus one second on the right", 4, 6 + S, 3],
      ["fills the gap exactly, plus one second on the left", 4 - S, 6, 2],
    ];
    for (const [name, a, b, conflict] of overlaps) {
      it(`reverts: ${name}`, async function () {
        const f = await loadFixture(withHistory);
        const before = await energyState(f);
        const w = win(DEVICE_1, at(f, a), at(f, b), 100);
        await expect(submitWindow(f, w, await meterEvidence(f, w)))
          .to.be.revertedWithCustomError(f.app, "WindowOverlap")
          .withArgs(DEVICE_1, w.windowStart, w.windowEnd, conflict);
        expect(await energyState(f)).to.deep.equal(before);
      });
    }

    it("the overlap rule is checked before the gate: no verdict, no record, no fail counters", async function () {
      const f = await loadFixture(withHistory);
      const w = win(DEVICE_1, at(f, 3.5), at(f, 4.5), 100);
      const none = { povHash: id("e"), attestations: [] };
      await expect(submitWindow(f, w, none)).to.be.revertedWithCustomError(f.app, "WindowOverlap");
    });

    it("out of order: an EARLIER window can be minted after later ones (no lock-out)", async function () {
      const f = await loadFixture(withHistory);
      // Entirely before the history; this is the window the old chronological rule locked out.
      const early = win(DEVICE_1, at(f, 0), at(f, 1), 100);
      expect(await f.app.findWindowHint(DEVICE_1, early.windowStart)).to.equal(0n);
      const tx = await submitWindow(f, early, await meterEvidence(f, early));
      await expect(tx).to.emit(f.app, "MeterWindowMinted");
      expect(await f.ledger.entryOfWindow(DEVICE_1, early.windowStart, early.windowEnd)).to.equal(4n);

      // In the gap between two minted windows.
      const gap = win(DEVICE_1, at(f, 4.5), at(f, 5.5), 100);
      expect(await f.app.findWindowHint(DEVICE_1, gap.windowStart)).to.equal(2n);
      await expect(submitWindow(f, gap, await meterEvidence(f, gap))).to.emit(f.app, "MeterWindowMinted");

      const d = await f.app.getDevice(DEVICE_1);
      expect(d.firstEntryId).to.equal(4n); // the earliest window in time
      expect(d.lastEntryId).to.equal(3n); // still the latest in time
      expect(d.lastWindowEnd).to.equal(BigInt(at(f, 7)));
      expect(d.windowCount).to.equal(5n);
      expect((await windowList(f, DEVICE_1)).map((n) => n.entryId)).to.deep.equal([4n, 1n, 2n, 5n, 3n]);
      expect(await f.ledger.balanceOf(f.producer.address)).to.equal(170n);
    });

    it("someone minting a genuinely signed LATER window first cannot block the earlier ones", async function () {
      const f = await loadFixture(deployFixture);
      const jan = win(DEVICE_1, at(f, 0), at(f, 24), 1000);
      const feb = win(DEVICE_1, at(f, 24), at(f, 48), 1000);
      const mar = win(DEVICE_1, at(f, 48), at(f, 72), 1000);
      const ev = { jan: await meterEvidence(f, jan), feb: await meterEvidence(f, feb), mar: await meterEvidence(f, mar) };
      // An attacker holding the genuine attestations submits the last one first.
      await expect(submitWindow(f, mar, ev.mar, f.attacker)).to.emit(f.app, "MeterWindowMinted");
      await expect(submitWindow(f, jan, ev.jan)).to.emit(f.app, "MeterWindowMinted");
      await expect(submitWindow(f, feb, ev.feb)).to.emit(f.app, "MeterWindowMinted");
      expect(await f.ledger.balanceOf(f.producer.address)).to.equal(300n);
      expect((await windowList(f, DEVICE_1)).map((n) => n.entryId)).to.deep.equal([2n, 3n, 1n]);
    });

    it("touching boundaries are allowed on both sides, down to filling a gap exactly", async function () {
      const f = await loadFixture(withHistory);
      const cases = [
        win(DEVICE_1, at(f, 7), at(f, 7) + 1, 10), // starts exactly where the history ends
        win(DEVICE_1, at(f, 2) - 1, at(f, 2), 10), // ends exactly where the history starts
        win(DEVICE_1, at(f, 4), at(f, 6), 10), // fills the gap, touching both neighbours
      ];
      for (const w of cases) {
        await expect(submitWindow(f, w, await meterEvidence(f, w))).to.emit(f.app, "MeterWindowMinted");
      }
      const list = await windowList(f, DEVICE_1);
      expect(list.map((n) => n.entryId)).to.deep.equal([5n, 1n, 2n, 6n, 3n, 4n]);
      for (let i = 1; i < list.length; i++) expect(list[i].windowStart).to.equal(list[i - 1].windowEnd);
      expect((await f.app.getDevice(DEVICE_1)).lastWindowEnd).to.equal(BigInt(at(f, 7) + 1));
    });

    it("the identical window is a recorded FAIL_DUPLICATE, not a revert, wherever it sits (and the gate is not asked)", async function () {
      const f = await loadFixture(withHistory);
      // First, middle and last window of the list, each with the same and with another reading.
      for (const [a, b] of [[2, 3], [3, 4], [6, 7]]) {
        const same = win(DEVICE_1, at(f, a), at(f, b), 500);
        await expectRejected(f, same, await meterEvidence(f, same), Outcome.FAIL_DUPLICATE, DUPLICATE);
        const other = { ...same, kWh: 900 };
        await expectRejected(f, other, await meterEvidence(f, other), Outcome.FAIL_DUPLICATE, DUPLICATE);
      }
    });

    it("the rule is per device", async function () {
      const f = await loadFixture(withHistory);
      const w = win(DEVICE_2, f.t0, f.t0 + 8 * HOUR, 100); // overlaps DEVICE_1's history, not its own
      await expect(submitWindow(f, w, await meterEvidence(f, w))).to.emit(f.app, "MeterWindowMinted");
      expect((await windowList(f, DEVICE_2)).length).to.equal(1);
      expect((await windowList(f, DEVICE_1)).length).to.equal(3);
    });

    it("a rejected (not minted) window is not inserted", async function () {
      const f = await loadFixture(withHistory);
      const far = win(DEVICE_1, at(f, 10), at(f, 11), 100);
      await submitWindow(f, far, { povHash: id("e"), attestations: [] }); // FAIL_INCOMPLETE
      expect((await f.app.getDevice(DEVICE_1)).lastWindowEnd).to.equal(BigInt(at(f, 7)));
      expect((await windowList(f, DEVICE_1)).length).to.equal(3);
      // The same stretch, and one overlapping it, are still free.
      const w = win(DEVICE_1, at(f, 9.5), at(f, 10.5), 100);
      await expect(submitWindow(f, w, await meterEvidence(f, w))).to.emit(f.app, "MeterWindowMinted");
    });

    describe("the hint", function () {
      it("findWindowHint names the window with the greatest start at or before the new start", async function () {
        const f = await loadFixture(withHistory);
        const hint = (hours) => f.app.findWindowHint(DEVICE_1, at(f, hours));
        expect(await hint(0)).to.equal(0n);
        expect(await hint(2 - S)).to.equal(0n);
        expect(await hint(2)).to.equal(1n); // an existing start names its own window
        expect(await hint(2.5)).to.equal(1n);
        expect(await hint(3)).to.equal(2n);
        expect(await hint(5)).to.equal(2n);
        expect(await hint(6)).to.equal(3n);
        expect(await hint(100)).to.equal(3n);
        // A device without windows, and an unknown device.
        expect(await f.app.findWindowHint(DEVICE_2, at(f, 5))).to.equal(0n);
        expect(await f.app.findWindowHint(NEW_DEVICE, at(f, 5))).to.equal(0n);
      });

      it("every wrong hint reverts, for every position of a valid window", async function () {
        const f = await loadFixture(withHistory);
        const before = await energyState(f);
        // [start, end, the right hint]
        const valid = [[0, 1, 0n], [4.5, 5.5, 2n], [8, 9, 3n]];
        const candidates = [0n, 1n, 2n, 3n, 4n, 99n, 2n ** 64n, 2n ** 64n + 1n, ethers.MaxUint256];
        for (const [a, b, right] of valid) {
          const w = win(DEVICE_1, at(f, a), at(f, b), 100);
          const ev = await meterEvidence(f, w);
          for (const prevEntryId of candidates) {
            if (prevEntryId === right) continue;
            await expect(submitWindow(f, { ...w, prevEntryId }, ev), `window ${a}-${b}, hint ${prevEntryId}`)
              .to.be.revertedWithCustomError(f.app, "InvalidWindowHint")
              .withArgs(DEVICE_1, prevEntryId);
          }
          expect(await f.app.findWindowHint(DEVICE_1, w.windowStart)).to.equal(right);
        }
        expect(await energyState(f)).to.deep.equal(before);
      });

      it("a wrong hint cannot be used to slip an overlapping window in", async function () {
        const f = await loadFixture(withHistory);
        // [3.5h, 4.5h) overlaps entry 2. With every hint it is either a bad hint or an overlap.
        const w = win(DEVICE_1, at(f, 3.5), at(f, 4.5), 100);
        const ev = await meterEvidence(f, w);
        for (const prevEntryId of [0n, 1n, 3n, 7n]) {
          await expect(submitWindow(f, { ...w, prevEntryId }, ev)).to.be.revertedWithCustomError(f.app, "InvalidWindowHint");
        }
        await expect(submitWindow(f, { ...w, prevEntryId: 2n }, ev)).to.be.revertedWithCustomError(f.app, "WindowOverlap");
        // The identical window needs the right hint too (its own entry).
        const same = win(DEVICE_1, at(f, 3), at(f, 4), 500);
        const sameEv = await meterEvidence(f, same);
        for (const prevEntryId of [0n, 1n, 3n]) {
          await expect(submitWindow(f, { ...same, prevEntryId }, sameEv)).to.be.revertedWithCustomError(f.app, "InvalidWindowHint");
        }
        await expect(submitWindow(f, { ...same, prevEntryId: 2n }, sameEv)).to.emit(f.app, "MeterWindowRejected");
      });

      it("an entry of another device is not a valid hint", async function () {
        const f = await loadFixture(withHistory);
        await mintWindow(f, DEVICE_2, 100, { window: win(DEVICE_2, at(f, 0), at(f, 1), 100) }); // entry 4
        const w = win(DEVICE_1, at(f, 8), at(f, 9), 100);
        await expect(submitWindow(f, { ...w, prevEntryId: 4n }, await meterEvidence(f, w)))
          .to.be.revertedWithCustomError(f.app, "InvalidWindowHint")
          .withArgs(DEVICE_1, 4n);
        // … and DEVICE_1's entries are no hint for DEVICE_2.
        const w2 = win(DEVICE_2, at(f, 8), at(f, 9), 100);
        await expect(submitWindow(f, { ...w2, prevEntryId: 3n }, await meterEvidence(f, w2)))
          .to.be.revertedWithCustomError(f.app, "InvalidWindowHint")
          .withArgs(DEVICE_2, 3n);
      });

      it("a hint that went stale reverts; a fresh one works", async function () {
        const f = await loadFixture(withHistory);
        const a = win(DEVICE_1, at(f, 8), at(f, 9), 100);
        const b = win(DEVICE_1, at(f, 9), at(f, 10), 100);
        const stale = await f.app.findWindowHint(DEVICE_1, b.windowStart); // 3, computed before `a` lands
        await submitWindow(f, a, await meterEvidence(f, a));
        const ev = await meterEvidence(f, b);
        await expect(submitWindow(f, { ...b, prevEntryId: stale }, ev))
          .to.be.revertedWithCustomError(f.app, "InvalidWindowHint")
          .withArgs(DEVICE_1, 3n);
        await expect(submitWindow(f, b, ev)).to.emit(f.app, "MeterWindowMinted");
      });
    });

    for (const seed of [7, 20261201]) {
      it(`seed ${seed}: 120 windows in random order keep the list sorted and non-overlapping`, async function () {
        this.timeout(600000);
        const f = await loadFixture(deployFixture);
        let a = seed >>> 0;
        const rnd = () => {
          a = (a + 0x6d2b79f5) >>> 0;
          let t = a;
          t = Math.imul(t ^ (t >>> 15), t | 1);
          t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
          return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
        const int = (n) => Math.floor(rnd() * n);
        const SPAN = 20 * DAY; // all windows fall in [t0, t0 + 20 days)
        const model = []; // accepted windows: [start, end]
        let minted = 0;
        let refused = 0;

        for (let step = 0; step < 120; step++) {
          // Short and long windows at 5-minute granularity, so that collisions and exact
          // touches both happen often.
          const start = f.t0 + 300 * int(SPAN / 300);
          const end = start + 300 * (1 + int(rnd() < 0.2 ? 288 : 24));
          const w = win(DEVICE_1, start, end, 10 * (1 + int(50)));
          const ev = await meterEvidence(f, w);
          const overlapping = model.some(([s, e]) => s < end && start < e);
          const identical = model.some(([s, e]) => s === start && e === end);
          if (identical) {
            await expect(submitWindow(f, w, ev)).to.emit(f.app, "MeterWindowRejected");
            refused++;
          } else if (overlapping) {
            await expect(submitWindow(f, w, ev)).to.be.revertedWithCustomError(f.app, "WindowOverlap");
            refused++;
          } else {
            await expect(submitWindow(f, w, ev)).to.emit(f.app, "MeterWindowMinted");
            model.push([start, end]);
            minted++;
          }

          if (step % 20 === 19 || step === 119) {
            // The on-chain list is exactly the model, sorted by start, and never overlaps.
            const list = await windowList(f, DEVICE_1);
            const sorted = [...model].sort((x, y) => x[0] - y[0]);
            expect(list.map((n) => [Number(n.windowStart), Number(n.windowEnd)])).to.deep.equal(sorted);
            for (let i = 1; i < list.length; i++) {
              expect(list[i].windowStart >= list[i - 1].windowEnd, `overlap at ${i}`).to.equal(true);
            }
            const d = await f.app.getDevice(DEVICE_1);
            expect(d.windowCount).to.equal(BigInt(list.length));
            expect(d.lastWindowEnd).to.equal(BigInt(sorted[sorted.length - 1][1]));
            // Every node is the ledger entry of exactly that window.
            for (const n of list) {
              expect(await f.ledger.entryOfWindow(DEVICE_1, n.windowStart, n.windowEnd)).to.equal(n.entryId);
            }
          }
        }
        expect(await f.ledger.entryCount()).to.equal(BigInt(minted));
        expect(minted).to.be.greaterThan(30);
        expect(refused).to.be.greaterThan(15);
      });
    }
  });

  describe("plausibility: a device's maximum power bounds its readings", function () {
    // DEVICE_1 gets 5 kW: at most 5 kWh per hour.
    async function withCapacity() {
      const f = await deployFixture();
      await f.app.connect(f.operator).setDeviceMaxPower(DEVICE_1, 5000);
      return f;
    }

    it("setDeviceMaxPower: operator only, known device, emits, and never zero", async function () {
      const f = await loadFixture(deployFixture);
      await expect(f.app.connect(f.operator).setDeviceMaxPower(NEW_DEVICE, 1))
        .to.be.revertedWithCustomError(f.app, "DeviceNotFound")
        .withArgs(NEW_DEVICE);
      await expect(f.app.connect(f.operator).setDeviceMaxPower(DEVICE_1, 5000))
        .to.emit(f.app, "DeviceMaxPowerSet")
        .withArgs(DEVICE_1, 5000);
      expect((await f.app.getDevice(DEVICE_1)).maxPowerWatts).to.equal(5000n);
      expect((await f.app.getDevice(DEVICE_2)).maxPowerWatts).to.equal(DEVICE_POWER);
      await expect(f.app.connect(f.operator).setDeviceMaxPower(DEVICE_1, 0)).to.be.revertedWithCustomError(f.app, "ZeroMaxPower");
      expect((await f.app.getDevice(DEVICE_1)).maxPowerWatts).to.equal(5000n);
    });

    it("the boundary is exact: kWh * 3,600,000 <= watts * seconds", async function () {
      const f = await loadFixture(withCapacity);
      // 5 kW for 2 hours = 10 kWh exactly: 10 * 3.6e6 == 5000 * 7200.
      const exact = win(DEVICE_1, f.t0, f.t0 + 2 * HOUR, 10);
      // One second short of 2 hours: 5000 * 7199 < 10 * 3.6e6, so 10 kWh is too much.
      const short = win(DEVICE_1, f.t0 + 10 * HOUR, f.t0 + 12 * HOUR - 1, 10);
      await expect(submitWindow(f, short, await meterEvidence(f, short)))
        .to.be.revertedWithCustomError(f.app, "ReadingAboveCapacity")
        .withArgs(DEVICE_1, 10, 9);
      // The next step up (readings are in tens) is over the line for the exact window.
      const over = { ...exact, kWh: 20 };
      await expect(submitWindow(f, over, await meterEvidence(f, over)))
        .to.be.revertedWithCustomError(f.app, "ReadingAboveCapacity")
        .withArgs(DEVICE_1, 20, 10);
      await expect(submitWindow(f, exact, await meterEvidence(f, exact))).to.emit(f.app, "MeterWindowMinted");
      expect(await f.ledger.balanceOf(f.producer.address)).to.equal(1n);
    });

    it("the boundary at one watt-second: 3,600,000 W for 10 s is 10 kWh, 9 s is not", async function () {
      const f = await loadFixture(deployFixture);
      await f.app.connect(f.operator).setDeviceMaxPower(DEVICE_1, 3_600_000);
      const nine = win(DEVICE_1, f.t0, f.t0 + 9, 10);
      await expect(submitWindow(f, nine, await meterEvidence(f, nine)))
        .to.be.revertedWithCustomError(f.app, "ReadingAboveCapacity")
        .withArgs(DEVICE_1, 10, 9);
      const ten = win(DEVICE_1, f.t0, f.t0 + 10, 10);
      await expect(submitWindow(f, ten, await meterEvidence(f, ten))).to.emit(f.app, "MeterWindowMinted");
      // One watt less and the same ten seconds no longer carry 10 kWh.
      await f.app.connect(f.operator).setDeviceMaxPower(DEVICE_1, 3_599_999);
      const next = win(DEVICE_1, f.t0 + 10, f.t0 + 20, 10);
      await expect(submitWindow(f, next, await meterEvidence(f, next)))
        .to.be.revertedWithCustomError(f.app, "ReadingAboveCapacity")
        .withArgs(DEVICE_1, 10, 9);
    });

    it("a genuinely attested but impossible reading is refused before the gate; huge readings do not overflow", async function () {
      const f = await loadFixture(withCapacity);
      const before = await energyState(f);
      for (const kWh of [60n, 1_000_000n, 2n ** 128n - 6n, ethers.MaxUint256 - 5n]) {
        const w = win(DEVICE_1, f.t0, f.t0 + HOUR, kWh);
        await expect(submitWindow(f, w, await meterEvidence(f, w)))
          .to.be.revertedWithCustomError(f.app, "ReadingAboveCapacity")
          .withArgs(DEVICE_1, kWh, 5n);
      }
      expect(await energyState(f)).to.deep.equal(before);
      expect(await f.gate.recordCount()).to.equal(0n);
    });

    it("a plant above the old uint32 limit (4.29 GW) can be expressed: 22.5 GW", async function () {
      const f = await loadFixture(deployFixture);
      const watts = 22_500_000_000n;
      expect(watts > 2n ** 32n).to.equal(true);
      await expect(f.app.connect(f.operator).setDeviceMaxPower(DEVICE_1, watts))
        .to.emit(f.app, "DeviceMaxPowerSet")
        .withArgs(DEVICE_1, watts);
      expect((await f.app.getDevice(DEVICE_1)).maxPowerWatts).to.equal(watts);
      // One hour at full power is 22,500,000 kWh; ten more is refused.
      const over = win(DEVICE_1, f.t0, f.t0 + HOUR, 22_500_010n);
      await expect(submitWindow(f, over, await meterEvidence(f, over)))
        .to.be.revertedWithCustomError(f.app, "ReadingAboveCapacity")
        .withArgs(DEVICE_1, 22_500_010n, 22_500_000n);
      const ok = { ...over, kWh: 22_500_000n };
      await expect(submitWindow(f, ok, await meterEvidence(f, ok))).to.emit(f.app, "MeterWindowMinted");
      expect(await f.ledger.balanceOf(f.producer.address)).to.equal(2_250_000n);
    });

    it("the largest power and the longest window compute without overflow", async function () {
      const f = await loadFixture(deployFixture);
      const maxPower = 2n ** 64n - 1n;
      await f.app.connect(f.operator).setDeviceMaxPower(DEVICE_1, maxPower);
      const now = await time.latest();
      const seconds = 31 * DAY;
      const maxKWh = (BigInt(maxPower) * BigInt(seconds)) / 3_600_000n;
      const top = maxKWh - (maxKWh % 10n);
      const over = win(DEVICE_1, now - seconds, now, top + 10n);
      await expect(submitWindow(f, over, await meterEvidence(f, over)))
        .to.be.revertedWithCustomError(f.app, "ReadingAboveCapacity")
        .withArgs(DEVICE_1, top + 10n, maxKWh);
      const ok = { ...over, kWh: top };
      await expect(submitWindow(f, ok, await meterEvidence(f, ok))).to.emit(f.app, "MeterWindowMinted");
    });

    it("the bound is per device and applies from when it is set", async function () {
      const f = await loadFixture(withCapacity);
      const big = win(DEVICE_2, f.t0, f.t0 + HOUR, 1_000_000);
      await expect(submitWindow(f, big, await meterEvidence(f, big))).to.emit(f.app, "MeterWindowMinted");
      // Lowering the bound later does not touch what was minted.
      await mintWindow(f, DEVICE_1, 50, { window: win(DEVICE_1, f.t0, f.t0 + 10 * HOUR, 50) });
      await f.app.connect(f.operator).setDeviceMaxPower(DEVICE_1, 1);
      expect(await f.ledger.balanceOf(f.producer.address)).to.equal(100_005n);
      const w = win(DEVICE_1, f.t0 + 10 * HOUR, f.t0 + 11 * HOUR, 10);
      await expect(submitWindow(f, w, await meterEvidence(f, w))).to.be.revertedWithCustomError(f.app, "ReadingAboveCapacity");
    });
  });

  describe("emergency stop", function () {
    async function withPauser() {
      const f = await deployFixture();
      f.pauser = f.buyer;
      await f.app.connect(f.energyAdmin).grantRole(await f.app.PAUSER_ROLE(), f.pauser.address);
      await mintWindow(f, DEVICE_1, 3000); // producer: 300 ETT
      await f.app.connect(f.producer).mintCLE(1, PROG_REC); // certificate #1
      return f;
    }

    it("only a pauser pauses (the admin and the operator are not pausers by default)", async function () {
      const f = await loadFixture(withPauser);
      const role = await f.app.PAUSER_ROLE();
      for (const caller of [f.energyAdmin, f.operator, f.producer, f.stranger]) {
        await expect(f.app.connect(caller).pause())
          .to.be.revertedWithCustomError(f.app, "AccessControlUnauthorizedAccount")
          .withArgs(caller.address, role);
      }
      await expect(f.app.connect(f.pauser).pause()).to.emit(f.app, "Paused").withArgs(f.pauser.address);
      expect(await f.app.paused()).to.equal(true);
      await expect(f.app.connect(f.pauser).pause()).to.be.revertedWithCustomError(f.app, "EnforcedPause");
    });

    it("only the admin unpauses: the pauser cannot undo its own stop", async function () {
      const f = await loadFixture(withPauser);
      await expect(f.app.connect(f.energyAdmin).unpause()).to.be.revertedWithCustomError(f.app, "ExpectedPause");
      await f.app.connect(f.pauser).pause();
      const admin = await f.app.DEFAULT_ADMIN_ROLE();
      for (const caller of [f.pauser, f.operator, f.producer, f.stranger]) {
        await expect(f.app.connect(caller).unpause())
          .to.be.revertedWithCustomError(f.app, "AccessControlUnauthorizedAccount")
          .withArgs(caller.address, admin);
      }
      await expect(f.app.connect(f.energyAdmin).unpause()).to.emit(f.app, "Unpaused").withArgs(f.energyAdmin.address);
      expect(await f.app.paused()).to.equal(false);
    });

    it("paused: the four asset-creating entry points revert and nothing changes", async function () {
      const f = await loadFixture(withPauser);
      const w = await nextWindow(f, DEVICE_1, 100);
      const wEv = await meterEvidence(f, w);
      const p = carbonParams(f);
      const pEv = await carbonEvidence(f, p);

      await f.app.connect(f.pauser).pause();
      const before = await energyState(f);
      await expect(submitWindow(f, w, wEv)).to.be.revertedWithCustomError(f.app, "EnforcedPause");
      await expect(f.app.connect(f.producer).mintCLE(1, PROG_REC)).to.be.revertedWithCustomError(f.app, "EnforcedPause");
      await expect(bindOk(f, 1, REG_IREC, "IREC-1")).to.be.revertedWithCustomError(f.app, "EnforcedPause");
      await expect(submitCarbon(f, p, pEv)).to.be.revertedWithCustomError(f.app, "EnforcedPause");
      // Not even a submission that would only have been rejected goes to the gate.
      await expect(submitWindow(f, w, { povHash: id("e"), attestations: [] })).to.be.revertedWithCustomError(f.app, "EnforcedPause");
      expect(await energyState(f)).to.deep.equal(before);

      // After the admin resumes, the very same evidence goes through.
      await f.app.connect(f.energyAdmin).unpause();
      await expect(submitWindow(f, w, wEv)).to.emit(f.app, "MeterWindowMinted");
      await expect(f.app.connect(f.producer).mintCLE(1, PROG_REC)).to.emit(f.app, "CLEMinted");
      await expect((await bindOk(f, 1, REG_IREC, "IREC-1")).tx).to.emit(f.app, "CLESerialBound");
      await expect(submitCarbon(f, p, pEv)).to.emit(f.app, "CarbonCertificateIssued");
    });

    it("paused: certificates still transfer and retire, and configuration still works", async function () {
      const f = await loadFixture(withPauser);
      await f.app.connect(f.producer).mintCLE(1, PROG_REC); // #2
      await f.app.connect(f.pauser).pause();

      await f.certificate.connect(f.producer).transferFrom(f.producer.address, f.stranger.address, 2);
      await expect(f.certificate.connect(f.producer).retire(1, id("retired while paused"))).to.emit(f.certificate, "CertificateRetired");
      await expect(f.certificate.connect(f.stranger).retire(2, id("retired while paused"))).to.emit(f.certificate, "CertificateRetired");
      expect(await f.certificate.retiredCount()).to.equal(2n);

      await registerDevice(f, NEW_DEVICE, f.producer);
      await f.app.connect(f.operator).setDeviceMaxPower(DEVICE_1, 1000);
      await f.app.connect(f.operator).retireDevice(DEVICE_2, f.t0);
      await f.app.connect(f.energyAdmin).setMeterSchema(SCHEMA_METER);
      await f.app.connect(f.energyAdmin).setRegistryAllowed(id("registry.NEW"), true);
      await f.app.connect(f.energyAdmin).setEnergyProgramme(id("I-REC"), true);
      expect(await f.app.findWindowHint(DEVICE_1, f.t0)).to.equal(1n);
    });
  });

  describe("attestations cannot be replayed for anything else", function () {
    async function signedOnce() {
      const f = await deployFixture();
      f.w = await nextWindow(f, DEVICE_1, 1000);
      f.ev = await meterEvidence(f, f.w);
      return f;
    }

    it("for another device", async function () {
      const f = await loadFixture(signedOnce);
      await expectRejected(f, { ...f.w, deviceId: DEVICE_2 }, f.ev, Outcome.FAIL_SIG, "E_SIG_INVALID");
      await expectRejected(f, { ...f.w, deviceId: DEVICE_3 }, f.ev, Outcome.FAIL_SIG, "E_SIG_INVALID");
    });

    it("for another window", async function () {
      const f = await loadFixture(signedOnce);
      const { windowStart: s, windowEnd: e } = f.w;
      for (const [ws, we] of [[s, e + 1], [s + 1, e], [s + HOUR, e + HOUR], [s, e + 24 * HOUR]]) {
        await expectRejected(f, { ...f.w, windowStart: ws, windowEnd: we }, f.ev, Outcome.FAIL_SIG, "E_SIG_INVALID");
      }
    });

    it("for another reading (inflating the kWh)", async function () {
      const f = await loadFixture(signedOnce);
      for (const kWh of [1010, 10000, 990, 10]) {
        await expectRejected(f, { ...f.w, kWh }, f.ev, Outcome.FAIL_SIG, "E_SIG_INVALID");
      }
    });

    it("with another evidence hash", async function () {
      const f = await loadFixture(signedOnce);
      await expectRejected(f, f.w, { ...f.ev, povHash: id("swapped evidence") }, Outcome.FAIL_SIG, "E_SIG_INVALID");
    });

    it("after use: for the next window of the same device", async function () {
      const f = await loadFixture(signedOnce);
      await submitWindow(f, f.w, f.ev);
      const next = await nextWindow(f, DEVICE_1, 1000);
      await expectRejected(f, next, f.ev, Outcome.FAIL_SIG, "E_SIG_INVALID");
      expect(await f.ledger.balanceOf(f.producer.address)).to.equal(100n);
    });

    it("signed for another gate, chain or application", async function () {
      const f = await loadFixture(signedOnce);
      // another application id in the signed claim
      const otherApp = await meterEvidence(f, f.w, { appId: OTHER_APP });
      await expectRejected(f, f.w, otherApp, Outcome.FAIL_SIG, "E_SIG_INVALID");
      // another schema id in the signed claim
      const otherSchema = await meterEvidence(f, f.w, { schemaId: SCHEMA_CARBON });
      await expectRejected(f, f.w, otherSchema, Outcome.FAIL_SIG, "E_SIG_INVALID");
      // another verifying contract in the EIP-712 domain
      // (the attestation type is the fixture helper's; only the domain is wrong here)
      const claim = meterClaim(f.w, { producer: f.producer });
      const now = await time.latest();
      const { chainId } = await ethers.provider.getNetwork();
      const types = ATTESTATION_TYPES;
      const value = {
        ...claim, role: ROLE_METER_OPERATOR, consumer: await f.app.getAddress(), issuedAt: now, expiresAt: now + 3600,
      };
      for (const domain of [
        { name: "EDMA PoV", version: "1", chainId, verifyingContract: await f.app.getAddress() },
        { name: "EDMA PoV", version: "1", chainId: 1n, verifyingContract: await f.gate.getAddress() },
      ]) {
        const signature = await f.meterOp.signTypedData(domain, types, value);
        const ev = {
          povHash: claim.povHash,
          attestations: [{ attestor: f.meterOp.address, role: ROLE_METER_OPERATOR, issuedAt: now, expiresAt: now + 3600, signature }],
        };
        await expectRejected(f, f.w, ev, Outcome.FAIL_SIG, "E_SIG_INVALID");
      }
    });
  });

  describe("an attestor of another application cannot mint", function () {
    it("its signature on the energy claim is unknown here, whatever roles it holds there", async function () {
      const f = await loadFixture(deployFixture);
      expect(await f.registry.hasRole(OTHER_APP, f.foreignAttestor.address, ROLE_METER_OPERATOR)).to.equal(true);
      const w = await nextWindow(f, DEVICE_1, 1000);
      const ev = await meterEvidence(f, w, { signers: [[f.foreignAttestor, ROLE_METER_OPERATOR]] });
      await expectRejected(f, w, ev, Outcome.FAIL_SIG, "E_ATTESTOR_UNKNOWN");
    });

    it("its signature made for its own application does not verify here", async function () {
      const f = await loadFixture(deployFixture);
      const w = await nextWindow(f, DEVICE_1, 1000);
      const ev = await meterEvidence(f, w, {
        appId: OTHER_APP,
        schemaId: OTHER_SCHEMA_METER,
        signers: [[f.foreignAttestor, ROLE_METER_OPERATOR]],
      });
      await expectRejected(f, w, ev, Outcome.FAIL_SIG, "E_SIG_INVALID");
    });

    it("the other application's consumer cannot create records in the energy space", async function () {
      const f = await loadFixture(deployFixture);
      const w = await nextWindow(f, DEVICE_1, 1000);
      const ev = await meterEvidence(f, w);
      await expect(f.gate.connect(f.rawConsumer).verify(ev.claim, ev.attestations))
        .to.be.revertedWithCustomError(f.gate, "NotConsumer")
        .withArgs(ENERGY_APP, f.rawConsumer.address);
      // … and a genuine energy attestor is nobody in the other application.
      const foreign = { ...ev.claim, appId: OTHER_APP, schemaId: OTHER_SCHEMA_METER };
      const now = await time.latest();
      const att = await signAttestation(f.meterOp, f.gate, foreign, ROLE_METER_OPERATOR, now, now + 3600);
      const res = await f.gate.connect(f.rawConsumer).verify.staticCall(foreign, [att]);
      expect(res.outcome).to.equal(BigInt(Outcome.FAIL_SIG));
    });

    it("an energy attestor admitted later mints; one from the same organisation adds nothing", async function () {
      const f = await loadFixture(deployFixture);
      await f.registry.connect(f.appOwner).admitAttestor(ENERGY_APP, f.attacker.address, ORG_INSTALLER, [ROLE_METER_OPERATOR]);
      await f.registry.connect(f.netAdmin).setFactTypeAttestor(FACT_METER_WINDOW, f.attacker.address, true);
      const w = await nextWindow(f, DEVICE_1, 1000);
      const sameOrg = await meterEvidence(f, w, {
        signers: [[f.meterOp, ROLE_METER_OPERATOR], [f.attacker, ROLE_METER_OPERATOR]],
      });
      await expectRejected(f, w, sameOrg, Outcome.FAIL_CONFLICT, "E_SAME_ORG_DUPLICATE");
      const alone = await meterEvidence(f, w, { signers: [[f.attacker, ROLE_METER_OPERATOR]] });
      await expect(submitWindow(f, w, alone)).to.emit(f.app, "MeterWindowMinted");
    });
  });
});
