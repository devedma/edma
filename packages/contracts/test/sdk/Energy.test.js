// @edma/sdk against real deployed contracts in the Hardhat network: the energy stream.
// EnergyClient: devices (registration with a validity interval, retirement, hand-over), meter
// window claim building and submission (with the `prevEntryId` hint lookup), ETT, CLE mint,
// canonical registry serials, the registry and programme allow-lists, serial binding, carbon
// claims, simulations with their E_* reason, roles, and the failure paths (rejected claims
// decoded, paused contracts, wrong signer, wrong consumer, caller errors, a non-canonical serial
// refused before sending and by the chain when forced).
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const E = require("../energy/_fixture");
const sdk = require("./_sdk");

const { EnergyClient, AttestorSigner, Outcome, CertificateFamily, RecordStatus } = sdk;
const id = (s) => ethers.id(s);
const HOUR = 3600;
const DAY = 86400;
const POWER = E.DEVICE_POWER;

async function revertOf(fn) {
  try {
    await fn();
  } catch (e) {
    expect(e, String(e)).to.be.instanceOf(sdk.EdmaRevertError);
    return e;
  }
  throw new Error("expected a revert");
}

describe("SDK EnergyClient: devices, meter windows, ETT and certificates", function () {
  let f, chainId, addresses, reader;
  const as = (signer) => new EnergyClient(addresses, signer);

  /** Sign a claim with the SDK's AttestorSigner. */
  async function sign(claim, signers, opts = {}) {
    const issuedAt = opts.issuedAt ?? (await reader.latestBlockTimestamp());
    const out = [];
    for (const [signer, role] of signers) {
      // The client's signer is bound to its own EnergyApplication as consumer; opts.consumer signs for another one.
      const attestor = opts.consumer
        ? new AttestorSigner(signer, chainId, addresses.gate, opts.consumer)
        : await reader.attestorSigner(signer);
      out.push(await attestor.attest(claim, role, { issuedAt, ttlSeconds: opts.ttlSeconds }));
    }
    return out;
  }

  const povOf = (window) => sdk.povHashOf({ kind: "meter", ...window, kWh: window.kWh.toString() });

  /** Claim + attestations for a window, built and signed with the SDK. */
  async function meterEvidence(window, opts = {}) {
    const povHash = opts.povHash ?? povOf(window);
    const claim = await reader.meterClaimFor(opts.signedWindow ?? window, povHash);
    return { povHash, claim, attestations: await sign(claim, opts.signers ?? [[f.meterOp, E.ROLE_METER_OPERATOR]], opts) };
  }

  /** Mint a window through the SDK and return the result. */
  async function mint(window, opts = {}) {
    const ev = await meterEvidence(window, opts);
    return as(f.stranger).submitMeterWindow(window, ev.povHash, ev.attestations, opts.options);
  }

  const windowAt = (deviceId, hourIndex, kWh, hours = 1) => ({
    deviceId, windowStart: f.t0 + hourIndex * HOUR, windowEnd: f.t0 + (hourIndex + hours) * HOUR, kWh,
  });

  beforeEach(async function () {
    f = await loadFixture(E.deployFixture);
    chainId = (await ethers.provider.getNetwork()).chainId;
    addresses = {
      application: await f.app.getAddress(),
      gate: await f.gate.getAddress(),
      ledger: await f.ledger.getAddress(),
      certificate: await f.certificate.getAddress(),
    };
    reader = new EnergyClient(addresses, ethers.provider);
  });

  describe("construction and configuration", function () {
    it("connect discovers gate, ledger and certificate from the application", async function () {
      const c = await EnergyClient.connect(addresses.application, ethers.provider);
      expect(c.addresses).to.deep.equal(addresses);
      expect(c.contractName).to.equal("EnergyApplication");
      expect(await c.appId()).to.equal(E.ENERGY_APP);
      expect(await c.appId()).to.equal(E.ENERGY_APP);
      expect(await c.paused()).to.equal(false);
    });

    it("schemas and constants equal the contract's", async function () {
      expect(await reader.schemas()).to.deep.equal({ meter: E.SCHEMA_METER, carbon: E.SCHEMA_CARBON, serialBind: E.SCHEMA_BIND });
      expect(await reader.constants()).to.deep.equal({
        kWhPerEtt: 10n, ettPerCle: 100n, maxClePerCall: await f.app.MAX_CLE_PER_CALL(),
        maxWindowSeconds: BigInt(31 * 86400), maxValidFromLead: await f.app.MAX_VALID_FROM_LEAD(),
        maxSerialLength: await f.certificate.MAX_SERIAL_LENGTH(), wattSecondsPerKWh: 3_600_000n,
        meterWindowFactType: E.FACT_METER_WINDOW, ettMintPurpose: E.PURPOSE_ETT_MINT,
        registrySerialFactType: E.FACT_REGISTRY_SERIAL, groIssuePurpose: E.PURPOSE_GRO_ISSUE,
        cleBindPurpose: E.PURPOSE_CLE_BIND, cleMintReason: E.CLE_MINT_REASON,
      });
      expect((await reader.constants()).maxValidFromLead).to.equal(BigInt(DAY));
      expect(await reader.maxSerialLength()).to.equal(sdk.MAX_SERIAL_LENGTH);
      expect(reader.consumer).to.equal(addresses.application);
      const signer = await reader.attestorSigner(f.meterOp);
      expect(signer).to.include({ consumer: addresses.application, gateAddress: addresses.gate, chainId });
    });

    it("allow-lists: registries whose serials are accepted, energy programmes a CLE may carry", async function () {
      const admin = as(f.energyAdmin);
      expect(await reader.registryAllowed(E.REG_VERRA)).to.equal(true);
      expect(await reader.registryAllowed(id("registry.GOLD-STANDARD"))).to.equal(false);
      expect(await reader.energyProgrammeAllowed(E.PROG_REC)).to.equal(true);
      expect(await reader.energyProgrammeAllowed(E.PROG_VCU)).to.equal(false);
      expect(await reader.energyProgrammeAllowed(ethers.ZeroHash)).to.equal(false); // zero is "unlabelled"

      const reg = await admin.setRegistryAllowed(id("registry.GOLD-STANDARD"), true);
      expect(reg.events.map((e) => `${e.contract}.${e.name}`)).to.deep.equal(["EnergyApplication.RegistryAllowedSet"]);
      expect(reg.events[0].args).to.deep.equal({ registryId: id("registry.GOLD-STANDARD"), allowed: true });
      expect(await reader.registryAllowed(id("registry.GOLD-STANDARD"))).to.equal(true);
      expect(await f.app.registryAllowed(id("registry.GOLD-STANDARD"))).to.equal(true);
      await admin.setRegistryAllowed(E.REG_VERRA, false);
      expect(await reader.registryAllowed(E.REG_VERRA)).to.equal(false);

      const prog = await admin.setEnergyProgramme(id("I-REC"), true);
      expect(prog.events[0]).to.include({ contract: "EnergyApplication", name: "EnergyProgrammeSet" });
      expect(prog.events[0].args).to.deep.equal({ programmeType: id("I-REC"), allowed: true });
      expect(await reader.energyProgrammeAllowed(id("I-REC"))).to.equal(await f.app.energyProgrammeAllowed(id("I-REC")));
      await admin.setEnergyProgramme(E.PROG_GO, false);
      expect(await reader.energyProgrammeAllowed(E.PROG_GO)).to.equal(false);

      let e = await revertOf(() => admin.setRegistryAllowed(ethers.ZeroHash, true));
      expect(e.errorName).to.equal("ZeroRegistryId");
      e = await revertOf(() => admin.setEnergyProgramme(ethers.ZeroHash, true));
      expect(e.errorName).to.equal("ZeroProgrammeType");
      e = await revertOf(() => as(f.operator).setRegistryAllowed(E.REG_IREC, false));
      expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");
      e = await revertOf(() => as(f.operator).setEnergyProgramme(E.PROG_REC, false));
      expect(e.errorArgs).to.deep.equal({ account: f.operator.address, neededRole: ethers.ZeroHash });
    });

    it("admin: schemas can be replaced by a new id only; operator and stranger cannot", async function () {
      await f.registry.connect(f.appOwner).setSchema(E.ENERGY_APP, E.SCHEMA_METER_V2, E.meterSchema({ maxAgeSeconds: 7200 }));
      await f.registry.connect(f.appOwner).setSchema(E.ENERGY_APP, E.SCHEMA_CARBON_V2, E.carbonSchema());
      await f.registry.connect(f.appOwner).setSchema(E.ENERGY_APP, E.SCHEMA_BIND_V2, E.bindSchema());
      const admin = as(f.energyAdmin);
      expect((await admin.setMeterSchema(E.SCHEMA_METER_V2)).events[0]).to.include({ name: "MeterSchemaSet" });
      expect((await admin.setCarbonSchema(E.SCHEMA_CARBON_V2)).events[0].args).to.deep.equal({ schemaId: E.SCHEMA_CARBON_V2 });
      expect((await admin.setSerialBindSchema(E.SCHEMA_BIND_V2)).events[0].name).to.equal("SerialBindSchemaSet");
      expect(await reader.schemas()).to.deep.equal({
        meter: E.SCHEMA_METER_V2, carbon: E.SCHEMA_CARBON_V2, serialBind: E.SCHEMA_BIND_V2,
      });
      // The claim builder follows the configured schema.
      expect((await reader.meterClaimFor(windowAt(E.DEVICE_1, 0, 10n), id("pov"))).schemaId).to.equal(E.SCHEMA_METER_V2);

      // A carbon schema is not a meter schema.
      let e = await revertOf(() => admin.setMeterSchema(E.SCHEMA_CARBON_V2));
      expect(e.errorName).to.equal("SchemaMismatch");
      expect(e.errorArgs).to.deep.equal({ schemaId: E.SCHEMA_CARBON_V2 });
      e = await revertOf(() => admin.setMeterSchema(id("schema.none")));
      expect(e.errorName).to.equal("SchemaNotActive");
      e = await revertOf(() => as(f.operator).setMeterSchema(E.SCHEMA_METER));
      expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");
    });
  });

  describe("devices: registration, validity interval, retirement and hand-over", function () {
    const DEVICE = id("device.sdk-1");
    const FILE = id("device-file.sdk-1");
    const device = (overrides = {}) => ({
      deviceId: DEVICE, producer: f.producer2.address, metadataHash: FILE, maxPowerWatts: 5000n, validFrom: f.validFrom,
      ...overrides,
    });

    it("registerDevice, getDevice (fourteen fields), the device lists and setDeviceMaxPower", async function () {
      const tx = await as(f.operator).registerDevice(device());
      expect(tx.events).to.have.length(1);
      expect(tx.events[0]).to.include({ contract: "EnergyApplication", name: "DeviceRegistered" });
      expect(tx.events[0].args).to.deep.equal({
        deviceId: DEVICE, producer: f.producer2.address, replaces: ethers.ZeroHash, metadataHash: FILE,
        maxPowerWatts: 5000n, validFrom: BigInt(f.validFrom),
      });
      const read = await reader.getDevice(DEVICE);
      expect(read).to.deep.equal({
        producer: f.producer2.address, metadataHash: FILE, retired: false, maxPowerWatts: 5000n,
        registeredAt: await time.latest(), validFrom: f.validFrom, validUntil: 0, replaces: ethers.ZeroHash,
        replacedBy: ethers.ZeroHash, firstEntryId: 0n, lastEntryId: 0n, lastWindowEnd: 0, windowCount: 0n, totalKWh: 0n,
      });
      // Every field of the contract's struct, by name.
      const raw = await f.app.getDevice(DEVICE);
      expect(raw.length).to.equal(Object.keys(read).length);
      for (const key of Object.keys(read)) {
        expect(typeof read[key] === "number" ? BigInt(read[key]) : read[key], key).to.equal(raw[key]);
      }
      expect((await reader.getDevice(id("device.none"))).producer).to.equal(ethers.ZeroAddress);
      expect(await reader.deviceCount()).to.equal(4n);
      expect(await reader.deviceIdAt(3)).to.equal(DEVICE);
      expect(await reader.devicesOf(f.producer.address)).to.deep.equal([E.DEVICE_1, E.DEVICE_2]);
      expect(await reader.devicesOf(f.producer2.address)).to.deep.equal([E.DEVICE_3, DEVICE]);
      expect(await reader.devicesOf(f.stranger.address)).to.deep.equal([]);
      expect(await reader.deviceOfMetadata(FILE)).to.equal(DEVICE);
      expect(await reader.deviceOfMetadata(FILE)).to.equal(await f.app.deviceOfMetadata(FILE));
      expect(await reader.deviceOfMetadata(id("no such file"))).to.equal(ethers.ZeroHash);

      // uint64 watts: a 5 GW plant does not fit in uint32.
      const power = await as(f.operator).setDeviceMaxPower(DEVICE, 5_000_000_000n);
      expect(power.events[0].args).to.deep.equal({ deviceId: DEVICE, maxPowerWatts: 5_000_000_000n });
      expect((await reader.getDevice(DEVICE)).maxPowerWatts).to.equal(5_000_000_000n);
      await as(f.operator).setDeviceMaxPower(DEVICE, 7000);
      expect((await reader.getDevice(DEVICE)).maxPowerWatts).to.equal(7000n);
      // There is no temporary switch-off any more.
      expect(as(f.operator).setDeviceActive).to.equal(undefined);
    });

    it("registration failure paths, each decoded by name", async function () {
      const operator = as(f.operator);
      let e = await revertOf(() => as(f.stranger).registerDevice(device()));
      expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");
      expect(e.errorArgs).to.deep.equal({ account: f.stranger.address, neededRole: await f.app.OPERATOR_ROLE() });
      const cases = [
        [{ deviceId: E.DEVICE_1 }, "DeviceExists", { deviceId: E.DEVICE_1 }],
        [{ deviceId: ethers.ZeroHash }, "ZeroDeviceId", {}],
        [{ producer: ethers.ZeroAddress }, "ZeroAddress", {}],
        [{ metadataHash: ethers.ZeroHash }, "ZeroMetadataHash", {}],
        [{ maxPowerWatts: 0 }, "ZeroMaxPower", {}],
        [{ validFrom: 0 }, "ZeroValidFrom", {}],
        // The device file of a device in service cannot be registered again.
        [{ metadataHash: E.META_1 }, "MetadataInUse", { metadataHash: E.META_1, deviceId: E.DEVICE_1 }],
        // A predecessor must be retired.
        [{ replaces: E.DEVICE_2 }, "ReplacedDeviceNotRetired", { replaces: E.DEVICE_2 }],
      ];
      for (const [overrides, errorName, args] of cases) {
        e = await revertOf(() => operator.registerDevice(device(overrides)));
        expect(e.errorName, errorName).to.equal(errorName);
        expect(e.errorArgs, errorName).to.deep.equal(args);
        expect(e.method).to.equal("EnergyApplication.registerDevice");
      }
      // validFrom at most one day ahead of the chain.
      const now = await time.latest();
      e = await revertOf(() => operator.registerDevice(device({ validFrom: now + 2 * DAY })));
      expect(e.errorName).to.equal("ValidFromTooLate");
      expect(e.errorArgs.validFrom).to.equal(BigInt(now + 2 * DAY));
      // `latest` is the time of the block the call ran in plus one day: later than the latest block, earlier than validFrom.
      expect(Number(e.errorArgs.latest)).to.be.greaterThan(now + DAY);
      expect(Number(e.errorArgs.latest)).to.be.lessThan(now + 2 * DAY);
      expect(e.errorArgs.latest - (await f.app.MAX_VALID_FROM_LEAD())).to.be.greaterThan(BigInt(now));
      await operator.registerDevice(device({ validFrom: (await time.latest()) + DAY })); // the day before switch-on: fine

      e = await revertOf(() => operator.setDeviceMaxPower(id("device.none"), 1));
      expect(e.errorName).to.equal("DeviceNotFound");
      e = await revertOf(() => operator.setDeviceMaxPower(E.DEVICE_1, 0));
      expect(e.errorName).to.equal("ZeroMaxPower");
      e = await revertOf(() => as(f.stranger).setDeviceMaxPower(E.DEVICE_1, 1));
      expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");
    });

    it("retireDevice is final: windows inside the interval still mint, later ones never", async function () {
      const operator = as(f.operator);
      await mint(windowAt(E.DEVICE_1, 0, 10n)); // hour 0-1
      const validUntil = f.t0 + 4 * HOUR;
      // Not before the end of the latest minted window, and not in the future.
      let e = await revertOf(() => operator.retireDevice(E.DEVICE_1, f.t0 + HOUR - 1));
      expect(e.errorName).to.equal("InvalidValidUntil");
      expect(e.errorArgs).to.include({ deviceId: E.DEVICE_1, validUntil: BigInt(f.t0 + HOUR - 1), earliest: BigInt(f.t0 + HOUR) });
      const tomorrow = (await time.latest()) + DAY;
      e = await revertOf(() => operator.retireDevice(E.DEVICE_1, tomorrow));
      expect(e.errorName).to.equal("InvalidValidUntil");
      e = await revertOf(() => as(f.stranger).retireDevice(E.DEVICE_1, validUntil));
      expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");
      e = await revertOf(() => operator.retireDevice(id("device.none"), validUntil));
      expect(e.errorName).to.equal("DeviceNotFound");

      const retired = await operator.retireDevice(E.DEVICE_1, validUntil);
      expect(retired.events.map((x) => `${x.contract}.${x.name}`)).to.deep.equal(["EnergyApplication.DeviceRetired"]);
      expect(retired.events[0].args).to.deep.equal({ deviceId: E.DEVICE_1, validUntil: BigInt(validUntil) });
      expect(await reader.getDevice(E.DEVICE_1)).to.include({ retired: true, validUntil, validFrom: f.validFrom });
      expect((await f.app.getDevice(E.DEVICE_1)).validUntil).to.equal(BigInt(validUntil));

      // No way back, and no reconfiguration.
      e = await revertOf(() => operator.retireDevice(E.DEVICE_1, validUntil));
      expect(e.errorName).to.equal("DeviceIsRetired");
      expect(e.errorArgs).to.deep.equal({ deviceId: E.DEVICE_1 });
      e = await revertOf(() => operator.setDeviceMaxPower(E.DEVICE_1, 1));
      expect(e.errorName).to.equal("DeviceIsRetired");

      // A late reading that lies inside the interval is still accepted…
      expect((await mint(windowAt(E.DEVICE_1, 3, 10n))).minted).to.equal(true);
      // …one that ends after validUntil never is.
      const after = windowAt(E.DEVICE_1, 4, 10n);
      e = await revertOf(() => as(f.stranger).submitMeterWindow(after, id("pov"), []));
      expect(e.errorName).to.equal("WindowAfterValidUntil");
      expect(e.errorArgs).to.deep.equal({ deviceId: E.DEVICE_1, windowEnd: BigInt(after.windowEnd), validUntil: BigInt(validUntil) });
      // And none before the commissioning time.
      const early = { deviceId: E.DEVICE_2, windowStart: f.validFrom - HOUR, windowEnd: f.validFrom, kWh: 10n };
      e = await revertOf(() => as(f.stranger).submitMeterWindow(early, id("pov"), []));
      expect(e.errorName).to.equal("WindowBeforeValidFrom");
      expect(e.errorArgs).to.deep.equal({ deviceId: E.DEVICE_2, windowStart: BigInt(early.windowStart), validFrom: BigInt(f.validFrom) });
    });

    it("hand-over: a successor replaces a retired device; the two intervals never share a second", async function () {
      const operator = as(f.operator);
      const validUntil = f.t0 + 4 * HOUR;
      await operator.retireDevice(E.DEVICE_1, validUntil);
      const NEXT = id("device.sdk-successor");
      const next = (overrides = {}) =>
        device({
          deviceId: NEXT, producer: f.buyer.address, metadataHash: id("device-file.next"), maxPowerWatts: POWER,
          validFrom: validUntil, replaces: E.DEVICE_1, ...overrides,
        });

      let e = await revertOf(() => operator.registerDevice(next({ validFrom: validUntil - 1 })));
      expect(e.errorName).to.equal("ValidFromBeforePredecessorEnd");
      expect(e.errorArgs).to.deep.equal({
        predecessor: E.DEVICE_1, validFrom: BigInt(validUntil - 1), predecessorValidUntil: BigInt(validUntil),
      });
      // The device file of a retired device IS a hand-over from it: `replaces` must not name another device.
      await operator.retireDevice(E.DEVICE_2, validUntil);
      e = await revertOf(() => operator.registerDevice(next({ metadataHash: E.META_1, replaces: E.DEVICE_2 })));
      expect(e.errorName).to.equal("ReplacesMismatch");
      expect(e.errorArgs).to.deep.equal({ replaces: E.DEVICE_2, metadataCarrier: E.DEVICE_1 });

      const registered = await operator.registerDevice(next());
      expect(registered.events[0].args).to.include({ deviceId: NEXT, producer: f.buyer.address, replaces: E.DEVICE_1 });
      expect(await reader.getDevice(NEXT)).to.include({ replaces: E.DEVICE_1, replacedBy: ethers.ZeroHash, validFrom: validUntil, retired: false });
      expect((await reader.getDevice(E.DEVICE_1)).replacedBy).to.equal(NEXT);
      expect((await f.app.getDevice(E.DEVICE_1)).replacedBy).to.equal(NEXT);

      // One successor only.
      e = await revertOf(() => operator.registerDevice(next({ deviceId: id("device.second-successor"), metadataHash: id("file.x") })));
      expect(e.errorName).to.equal("DeviceAlreadyReplaced");
      expect(e.errorArgs).to.deep.equal({ replaces: E.DEVICE_1, replacedBy: NEXT });

      // The successor mints from its validFrom, to ITS producer; the claim names that producer.
      const w = { deviceId: NEXT, windowStart: validUntil, windowEnd: validUntil + HOUR, kWh: 10n };
      const claim = await reader.meterClaimFor(w, id("pov"));
      expect(claim.subject).to.equal(await f.app.meterSubjectOf(NEXT, f.buyer.address, w.windowStart, w.windowEnd, w.kWh));
      expect((await mint(w)).minted).to.equal(true);
      expect((await reader.ettOf(f.buyer.address)).balance).to.equal(1n);
      // A metadata hash last carried by a retired device, with no `replaces` given: the predecessor is implied.
      const implied = await operator.registerDevice(
        device({ deviceId: id("device.implied"), metadataHash: id("device-file.2"), validFrom: validUntil })
      );
      expect(implied.events[0].args.replaces).to.equal(E.DEVICE_2);
      expect((await reader.getDevice(id("device.implied"))).replaces).to.equal(E.DEVICE_2);
    });
  });

  describe("meter windows", function () {
    it("meterClaimFor builds exactly the claim the contract builds", async function () {
      const w = windowAt(E.DEVICE_1, 0, 120n);
      const claim = await reader.meterClaimFor(w, id("pov"));
      expect(claim).to.deep.equal({
        appId: E.ENERGY_APP,
        subject: await f.app.meterSubjectOf(w.deviceId, f.producer.address, w.windowStart, w.windowEnd, w.kWh),
        schemaId: await f.app.meterSchemaId(),
        povHash: id("pov"),
        factHash: await f.app.meterFactOf(w.deviceId, w.windowStart, w.windowEnd),
      });
      expect(claim).to.deep.equal(E.meterClaim(w, { povHash: id("pov"), producer: f.producer.address }));
      // The producer in the subject is the one the device is registered to: another device, another producer.
      const other = await reader.meterClaimFor({ ...w, deviceId: E.DEVICE_3 }, id("pov"));
      expect(other.subject).to.equal(await f.app.meterSubjectOf(E.DEVICE_3, f.producer2.address, w.windowStart, w.windowEnd, w.kWh));
      let message = "";
      await reader.meterClaimFor({ ...w, deviceId: id("device.none") }, id("pov")).catch((e) => (message = e.message));
      expect(message).to.contain("is not registered");
    });

    it("submitMeterWindow: ONE transaction verifies and mints kWh/10 ETT to the device's producer", async function () {
      const w = windowAt(E.DEVICE_1, 0, 120n);
      const ev = await meterEvidence(w);
      const sim = await as(f.stranger).simulateMeterWindow(w, ev.povHash, ev.attestations);
      expect(sim).to.deep.equal({
        minted: true, outcome: Outcome.PASS, outcomeName: "PASS", reason: "PASS",
        explanation: "the claim was verified and its record written", reasonFrom: "gate",
        blockNumber: await ethers.provider.getBlockNumber(), entryId: 1n, prevEntryId: 0n,
      });
      expect(await reader.checkSignatures(ev.claim, ev.attestations)).to.deep.equal([true]);

      const before = await ethers.provider.getBlockNumber();
      const result = await as(f.stranger).submitMeterWindow(w, ev.povHash, ev.attestations);
      expect(await ethers.provider.getBlockNumber()).to.equal(before + 1);
      expect(result).to.include({
        minted: true, outcome: Outcome.PASS, outcomeName: "PASS", reason: "PASS", entryId: 1n, units: 12n, prevEntryId: 0n,
      });
      expect(result.events.map((e) => `${e.contract}.${e.name}`)).to.include.members([
        "PoVGate.ClaimPassed", "EnergyLedger.ETTMinted", "EnergyApplication.MeterWindowMinted",
      ]);
      expect(result.recordId).to.equal(sdk.recordIdOf(chainId, addresses.gate, E.ENERGY_APP, ev.claim.subject, 1n));

      // Ledger, device and window list.
      expect(await reader.ettOf(f.producer.address)).to.deep.equal({ balance: 12n, minted: 12n, consumed: 0n });
      expect(await reader.ettTotals()).to.deep.equal({ balance: 12n, minted: 12n, consumed: 0n });
      expect(await reader.entryCount()).to.equal(1n);
      expect(await reader.getEntry(1n)).to.deep.equal({
        id: 1n, deviceId: E.DEVICE_1, producer: f.producer.address, windowStart: w.windowStart, windowEnd: w.windowEnd,
        kWh: 120n, units: 12n, recordId: result.recordId, mintedAt: await time.latest(),
      });
      expect((await reader.getEntry(99n)).id).to.equal(0n);
      expect(await reader.entryOfWindow(w.deviceId, w.windowStart, w.windowEnd)).to.equal(1n);
      expect(await reader.entryOfRecord(result.recordId)).to.equal(1n);
      const device = await reader.getDevice(E.DEVICE_1);
      expect(device).to.include({ firstEntryId: 1n, lastEntryId: 1n, lastWindowEnd: w.windowEnd, windowCount: 1n, totalKWh: 120n });
      expect(await reader.getWindow(E.DEVICE_1, 1n)).to.deep.equal({
        windowStart: w.windowStart, windowEnd: w.windowEnd, prevEntryId: 0n, nextEntryId: 0n,
      });
      expect((await reader.getWindow(E.DEVICE_2, 1n)).windowEnd).to.equal(0); // not a window of that device

      // The PoV record names the application as consumer and the meter operator as attestor.
      const record = await f.gate.getRecord(result.recordId);
      expect(record.consumer).to.equal(addresses.application);
      expect(record.subject).to.equal(sdk.meterSubjectOf(w.deviceId, f.producer.address, w.windowStart, w.windowEnd, w.kWh));
      expect(record.factHash).to.equal(sdk.meterFactOf(w.deviceId, w.windowStart, w.windowEnd));
      expect(Number(record.status)).to.equal(RecordStatus.VALID);
    });

    it("the prevEntryId hint: looked up for windows submitted in any order, and equal to the contract's view", async function () {
      // Mint hours 0, 4 and 2, in that order: the list must come out sorted by start.
      const a = await mint(windowAt(E.DEVICE_1, 0, 10n));
      const c = await mint(windowAt(E.DEVICE_1, 4, 30n));
      const b = await mint(windowAt(E.DEVICE_1, 2, 20n));
      expect([a.prevEntryId, c.prevEntryId, b.prevEntryId]).to.deep.equal([0n, 1n, 1n]);
      expect([a.entryId, c.entryId, b.entryId]).to.deep.equal([1n, 2n, 3n]);

      const list = await reader.windowsOf(E.DEVICE_1);
      expect(list.map((w) => w.entryId)).to.deep.equal([1n, 3n, 2n]);
      expect(list.map((w) => w.windowStart)).to.deep.equal([f.t0, f.t0 + 2 * HOUR, f.t0 + 4 * HOUR]);
      expect(list[1]).to.deep.equal({
        entryId: 3n, windowStart: f.t0 + 2 * HOUR, windowEnd: f.t0 + 3 * HOUR, prevEntryId: 1n, nextEntryId: 2n,
      });
      expect(await reader.windowsOf(E.DEVICE_1, 2)).to.have.length(2);
      expect(await reader.windowsOf(E.DEVICE_2)).to.deep.equal([]);

      // findWindowHint: the entry with the greatest start <= windowStart, or 0.
      const hints = [[-1, 0n], [0, 1n], [1, 1n], [2, 3n], [3, 3n], [4, 2n], [9, 2n]];
      for (const [hour, expected] of hints) {
        const start = f.t0 + hour * HOUR;
        expect(await reader.findWindowHint(E.DEVICE_1, start), `hour ${hour}`).to.equal(expected);
        expect(await reader.findWindowHint(E.DEVICE_1, start)).to.equal(await f.app.findWindowHint(E.DEVICE_1, start));
      }
      expect(await reader.findWindowHint(id("device.none"), f.t0)).to.equal(0n);

      // A window before all others (hint 0) and one between two (hint looked up) both mint.
      expect((await mint(windowAt(E.DEVICE_1, -1, 10n))).prevEntryId).to.equal(0n);
      expect((await mint(windowAt(E.DEVICE_1, 3, 10n))).prevEntryId).to.equal(3n);
      expect((await reader.windowsOf(E.DEVICE_1)).map((w) => w.entryId)).to.deep.equal([4n, 1n, 3n, 5n, 2n]);
      expect((await reader.getDevice(E.DEVICE_1)).windowCount).to.equal(5n);
    });

    it("an explicit hint is used as given: a wrong one reverts InvalidWindowHint", async function () {
      await mint(windowAt(E.DEVICE_1, 0, 10n));
      await mint(windowAt(E.DEVICE_1, 4, 10n));
      const w = windowAt(E.DEVICE_1, 2, 10n);
      const ev = await meterEvidence(w);
      const e = await revertOf(() => as(f.stranger).submitMeterWindow(w, ev.povHash, ev.attestations, { prevEntryId: 2n }));
      expect(e.errorName).to.equal("InvalidWindowHint");
      expect(e.errorArgs).to.deep.equal({ deviceId: E.DEVICE_1, prevEntryId: 2n });
      const sim = await as(f.stranger).simulateMeterWindow(w, ev.povHash, ev.attestations, { prevEntryId: 1n });
      expect(sim).to.include({ minted: true, prevEntryId: 1n });
      const ok = await as(f.stranger).submitMeterWindow(w, ev.povHash, ev.attestations, { prevEntryId: 1n });
      expect(ok).to.include({ minted: true, prevEntryId: 1n, entryId: 3n });
    });

    it("a looked-up hint that went stale is looked up again and the window is sent once more", async function () {
      await mint(windowAt(E.DEVICE_1, 0, 10n));
      const w = windowAt(E.DEVICE_1, 4, 10n);
      const ev = await meterEvidence(w);
      // Between the hint lookup and the transaction somebody mints hour 2: the hint (entry 1) is stale.
      const client = as(f.stranger);
      const between = windowAt(E.DEVICE_1, 2, 10n);
      const betweenEv = await meterEvidence(between);
      const realHint = client.findWindowHint.bind(client);
      let lookups = 0;
      client.findWindowHint = async (deviceId, windowStart) => {
        const hint = await realHint(deviceId, windowStart);
        if (lookups++ === 0) await as(f.attacker).submitMeterWindow(between, betweenEv.povHash, betweenEv.attestations);
        return hint;
      };
      const result = await client.submitMeterWindow(w, ev.povHash, ev.attestations);
      expect(lookups).to.equal(2);
      expect(result).to.include({ minted: true, prevEntryId: 2n, entryId: 3n });
      expect((await reader.windowsOf(E.DEVICE_1)).map((x) => x.entryId)).to.deep.equal([1n, 2n, 3n]);
    });

    describe("rejected claims are decoded, not thrown", function () {
      async function expectRejected(window, ev, outcome, reason, reasonFrom = "gate") {
        const before = await reader.ettTotals();
        // Simulated by a signer and by a read-only client: the outcome AND the reason, nothing sent.
        const block = await ethers.provider.getBlockNumber();
        const sim = await as(f.stranger).simulateMeterWindow(window, ev.povHash, ev.attestations);
        expect(sim).to.include({ minted: false, outcome, outcomeName: Outcome[outcome], reason, reasonFrom, entryId: 0n });
        expect(sim.blockNumber).to.equal(block);
        expect(await reader.simulateMeterWindow(window, ev.povHash, ev.attestations)).to.deep.equal(sim);
        expect(await ethers.provider.getBlockNumber()).to.equal(block);
        const result = await as(f.stranger).submitMeterWindow(window, ev.povHash, ev.attestations);
        // The oracle is the mined transaction: same outcome, same reason, same sentence.
        expect(sim.explanation).to.equal(result.explanation);
        expect(sim.prevEntryId).to.equal(result.prevEntryId);
        expect(result).to.include({
          minted: false, outcome, outcomeName: Outcome[outcome], reason, entryId: 0n, units: 0n, recordId: ethers.ZeroHash,
        });
        expect(result.explanation).to.contain(sdk.REASONS[reason]);
        const rejected = sdk.findEvent(result.events, "MeterWindowRejected");
        expect(rejected.args).to.deep.equal({
          deviceId: window.deviceId, windowStart: BigInt(window.windowStart), windowEnd: BigInt(window.windowEnd),
          kWh: window.kWh, outcome: BigInt(outcome), reason,
        });
        const gateEvent = sdk.findEvent(result.events, "ClaimFailed", "PoVGate");
        if (reasonFrom === "gate") expect(gateEvent.args.reason).to.equal(reason);
        else expect(gateEvent).to.equal(undefined); // the application answered itself: the gate was not asked
        expect(await reader.ettTotals()).to.deep.equal(before);
        return result;
      }

      it("wrong signer: not an attestor of the application → FAIL_SIG, E_ATTESTOR_UNKNOWN", async function () {
        const w = windowAt(E.DEVICE_1, 0, 120n);
        await expectRejected(w, await meterEvidence(w, { signers: [[f.stranger, E.ROLE_METER_OPERATOR]] }), Outcome.FAIL_SIG, "E_ATTESTOR_UNKNOWN");
        // An attestor of ANOTHER application does not count here either.
        await expectRejected(w, await meterEvidence(w, { signers: [[f.foreignAttestor, E.ROLE_METER_OPERATOR]] }), Outcome.FAIL_SIG, "E_ATTESTOR_UNKNOWN");
      });

      it("a reading other than the one attested → FAIL_SIG, E_SIG_INVALID", async function () {
        const attested = windowAt(E.DEVICE_1, 0, 120n);
        const submitted = { ...attested, kWh: 990n };
        const ev = await meterEvidence(submitted, { signedWindow: attested, povHash: povOf(attested) });
        await expectRejected(submitted, ev, Outcome.FAIL_SIG, "E_SIG_INVALID");
      });

      it("an attestor without the meter-operator role → FAIL_SIG, E_ROLE_NOT_ASSIGNED", async function () {
        const w = windowAt(E.DEVICE_1, 0, 120n);
        // The verifier is admitted here but the network has not approved it for meter windows: that comes first.
        await expectRejected(w, await meterEvidence(w, { signers: [[f.verifier, E.ROLE_METER_OPERATOR]] }), Outcome.FAIL_SIG, "E_ATTESTOR_NOT_NETWORK_APPROVED");
        await f.registry.connect(f.netAdmin).setFactTypeAttestor(E.FACT_METER_WINDOW, f.verifier.address, true);
        await expectRejected(w, await meterEvidence(w, { signers: [[f.verifier, E.ROLE_METER_OPERATOR]] }), Outcome.FAIL_SIG, "E_ROLE_NOT_ASSIGNED");
      });

      it("no attestation → FAIL_INCOMPLETE; an expired one → FAIL_STALE", async function () {
        const w = windowAt(E.DEVICE_1, 0, 120n);
        await expectRejected(w, await meterEvidence(w, { signers: [] }), Outcome.FAIL_INCOMPLETE, "E_INSUFFICIENT_ATTESTATIONS");
        const t = await time.latest();
        await expectRejected(w, await meterEvidence(w, { issuedAt: t - 600, ttlSeconds: 60 }), Outcome.FAIL_STALE, "E_EXPIRED_ATTESTATION");
      });

      it("the exact window again → FAIL_DUPLICATE, E_WINDOW_ALREADY_MINTED, answered by the application (no gate call)", async function () {
        const w = windowAt(E.DEVICE_1, 0, 120n);
        const first = await meterEvidence(w);
        expect((await as(f.stranger).submitMeterWindow(w, first.povHash, first.attestations)).minted).to.equal(true);
        const fails = (await f.registry.getAttestor(E.ENERGY_APP, f.meterOp.address)).failCount;
        // Replaying the very calldata of the mint, and the same window with another reading.
        let result = await expectRejected(w, first, Outcome.FAIL_DUPLICATE, "E_WINDOW_ALREADY_MINTED", "application");
        expect(result.prevEntryId).to.equal(1n); // the hint of an exact duplicate is that entry
        const again = { ...w, kWh: 130n };
        result = await expectRejected(again, await meterEvidence(again), Outcome.FAIL_DUPLICATE, "E_WINDOW_ALREADY_MINTED", "application");
        expect(result.explanation).to.contain("this exact meter window of the device was already minted");
        // No attestor counter moved.
        expect((await f.registry.getAttestor(E.ENERGY_APP, f.meterOp.address)).failCount).to.equal(fails);
      });

      it("the same window claimed first through another consumer → FAIL_DUPLICATE from the gate (E_FACT_ALREADY_CLAIMED)", async function () {
        // The other application spends the shared fact (device window) with its own attestor and consumer.
        const w = windowAt(E.DEVICE_1, 0, 120n);
        const otherClaim = {
          appId: E.OTHER_APP, subject: id("other subject"), schemaId: E.OTHER_SCHEMA_METER, povHash: id("pov"),
          factHash: sdk.meterFactOf(w.deviceId, w.windowStart, w.windowEnd),
        };
        const otherAtts = await sign(otherClaim, [[f.foreignAttestor, E.ROLE_METER_OPERATOR]], { consumer: f.rawConsumer.address });
        await f.gate.connect(f.rawConsumer).verify(otherClaim, otherAtts);
        // Here the window is not in the application's list, so the gate is asked, and it is the gate that refuses.
        await expectRejected(w, await meterEvidence(w), Outcome.FAIL_DUPLICATE, "E_FACT_ALREADY_CLAIMED", "gate");
      });

      it("signed for another consumer → FAIL_SIG, E_SIG_INVALID; caught locally by checkSignatures", async function () {
        const w = windowAt(E.DEVICE_1, 0, 120n);
        const ev = await meterEvidence(w, { consumer: f.rawConsumer.address });
        expect(ev.attestations[0].consumer).to.equal(f.rawConsumer.address);
        expect(await reader.checkSignatures(ev.claim, ev.attestations)).to.deep.equal([false]);
        const a = ev.attestations[0];
        const digest = await f.gate.attestationDigest(ev.claim, a.role, f.rawConsumer.address, a.issuedAt, a.expiresAt);
        expect(ethers.recoverAddress(digest, a.signature)).to.equal(f.meterOp.address);
        await expectRejected(w, ev, Outcome.FAIL_SIG, "E_SIG_INVALID");
      });

      it("an attestor the network has not approved for the fact type → FAIL_SIG, E_ATTESTOR_NOT_NETWORK_APPROVED", async function () {
        await f.registry.connect(f.netAdmin).setFactTypeAttestor(E.FACT_METER_WINDOW, f.meterOp.address, false);
        const w = windowAt(E.DEVICE_1, 0, 120n);
        await expectRejected(w, await meterEvidence(w), Outcome.FAIL_SIG, "E_ATTESTOR_NOT_NETWORK_APPROVED");
      });

      it("signed for a device registered to another producer → FAIL_SIG, E_SIG_INVALID", async function () {
        // The attestor vouched for DEVICE_3's producer; the same reading submitted for DEVICE_1 does not verify.
        const w = windowAt(E.DEVICE_1, 0, 120n);
        const claim = await reader.meterClaimFor(w, povOf(w));
        const forOther = { ...claim, subject: sdk.meterSubjectOf(w.deviceId, f.producer2.address, w.windowStart, w.windowEnd, w.kWh) };
        const attestations = await sign(forOther, [[f.meterOp, E.ROLE_METER_OPERATOR]]);
        await expectRejected(w, { povHash: povOf(w), attestations }, Outcome.FAIL_SIG, "E_SIG_INVALID");
      });
    });

    describe("caller errors revert and are decoded", function () {
      it("an unknown device; the simulation reverts the same way", async function () {
        const unknown = { ...windowAt(E.DEVICE_1, 0, 10n), deviceId: id("device.none") };
        let e = await revertOf(() => as(f.stranger).submitMeterWindow(unknown, id("pov"), []));
        expect(e.errorName).to.equal("DeviceNotFound");
        expect(e.errorArgs).to.deep.equal({ deviceId: id("device.none") });
        expect(e.method).to.equal("EnergyApplication.submitMeterWindow");
        e = await revertOf(() => reader.simulateMeterWindow(unknown, id("pov"), []));
        expect(e.errorName).to.equal("DeviceNotFound");
      });

      it("the window: empty, too long, not ended, overlapping", async function () {
        const client = as(f.stranger);
        const base = windowAt(E.DEVICE_1, 0, 10n);
        let e = await revertOf(() => client.submitMeterWindow({ ...base, windowEnd: base.windowStart }, id("pov"), []));
        expect(e.errorName).to.equal("InvalidWindow");
        expect(e.errorArgs).to.deep.equal({ windowStart: BigInt(base.windowStart), windowEnd: BigInt(base.windowStart) });
        expect(e.decoded.contracts).to.include("EnergyApplication");

        const long = { ...base, windowStart: base.windowStart - 40 * 86400 };
        e = await revertOf(() => client.submitMeterWindow(long, id("pov"), []));
        expect(e.errorName).to.equal("WindowTooLong");
        expect(e.errorArgs.max).to.equal(BigInt(31 * 86400));

        const t = await time.latest();
        const future = { ...base, windowStart: t, windowEnd: t + HOUR };
        e = await revertOf(() => client.submitMeterWindow(future, id("pov"), []));
        expect(e.errorName).to.equal("WindowNotEnded");
        expect(e.errorArgs.windowEnd).to.equal(BigInt(t + HOUR));

        await mint(windowAt(E.DEVICE_1, 0, 10n, 2)); // hours 0-2
        const overlapping = windowAt(E.DEVICE_1, 1, 10n, 2); // hours 1-3
        e = await revertOf(() => client.submitMeterWindow(overlapping, id("pov"), []));
        expect(e.errorName).to.equal("WindowOverlap");
        expect(e.errorArgs).to.deep.equal({
          deviceId: E.DEVICE_1, windowStart: BigInt(overlapping.windowStart), windowEnd: BigInt(overlapping.windowEnd),
          conflictingEntryId: 1n,
        });
        // Touching boundaries are fine.
        expect((await mint(windowAt(E.DEVICE_1, 2, 10n))).minted).to.equal(true);
      });

      it("the reading: zero, not a multiple of 10, above the device's capacity", async function () {
        const client = as(f.stranger);
        let e = await revertOf(() => client.submitMeterWindow(windowAt(E.DEVICE_1, 0, 0n), id("pov"), []));
        expect(e.errorName).to.equal("ZeroKWh");
        e = await revertOf(() => client.submitMeterWindow(windowAt(E.DEVICE_1, 0, 125n), id("pov"), []));
        expect(e.errorName).to.equal("KWhNotMultipleOfTen");
        expect(e.errorArgs).to.deep.equal({ kWh: 125n });

        // 25 kW for one hour is at most 25 kWh: 30 kWh is refused, with the bound the SDK also computes.
        expect((await reader.getDevice(E.DEVICE_1)).maxPowerWatts).to.equal(POWER);
        await as(f.operator).setDeviceMaxPower(E.DEVICE_1, 25_000);
        const w = windowAt(E.DEVICE_1, 0, 30n);
        e = await revertOf(() => client.submitMeterWindow(w, id("pov"), []));
        expect(e.errorName).to.equal("ReadingAboveCapacity");
        expect(e.errorArgs).to.deep.equal({ deviceId: E.DEVICE_1, kWh: 30n, maxKWh: sdk.maxKWhOf(25_000, HOUR) });
        expect(e.errorArgs.maxKWh).to.equal(25n);
        expect((await mint(windowAt(E.DEVICE_1, 0, 20n))).minted).to.equal(true);
      });

      it("no meter schema configured: the claim builder and the contract both refuse", async function () {
        const bare = await E.deployBare();
        const c = await EnergyClient.connect(await bare.app.getAddress(), bare.stranger);
        let message = "";
        await c.meterClaimFor(windowAt(E.DEVICE_1, 0, 10n), id("pov")).catch((err) => (message = err.message));
        expect(message).to.equal("EnergyApplication has no meter schema configured");
        await c.bindClaimFor({ tokenId: 1n, registryId: E.REG_VERRA, serial: "S" }, id("pov")).catch((err) => (message = err.message));
        expect(message).to.equal("EnergyApplication has no serial-binding schema configured");
        await c.carbonClaimFor(E.carbonParams(bare), id("pov")).catch((err) => (message = err.message));
        expect(message).to.equal("EnergyApplication has no carbon schema configured");

        await bare.app.connect(bare.energyAdmin).grantRole(await bare.app.OPERATOR_ROLE(), bare.operator.address);
        const t = await time.latest();
        await new EnergyClient(c.addresses, bare.operator).registerDevice({
          deviceId: E.DEVICE_1, producer: bare.producer.address, metadataHash: E.META_1, maxPowerWatts: POWER, validFrom: t - DAY,
        });
        const w = { deviceId: E.DEVICE_1, windowStart: t - 2 * HOUR, windowEnd: t - HOUR, kWh: 10n };
        const e = await revertOf(() => c.submitMeterWindow(w, id("pov"), []));
        expect(e.errorName).to.equal("SchemaNotConfigured");
      });
    });
  });

  describe("pause state", function () {
    it("paused application: the asset-creating calls revert EnforcedPause; only the admin unpauses", async function () {
      await mint(windowAt(E.DEVICE_1, 0, 1000n));
      await f.app.connect(f.energyAdmin).grantRole(await f.app.PAUSER_ROLE(), f.operator.address);
      const paused = await as(f.operator).pause();
      expect(paused.events[0]).to.include({ contract: "EnergyApplication", name: "Paused" });
      expect(await reader.paused()).to.equal(true);

      const w = windowAt(E.DEVICE_1, 2, 10n);
      const ev = await meterEvidence(w);
      for (const call of [
        () => as(f.stranger).submitMeterWindow(w, ev.povHash, ev.attestations),
        () => as(f.stranger).simulateMeterWindow(w, ev.povHash, ev.attestations),
        () => as(f.producer).mintCLE(1),
        () => as(f.stranger).bindSerial({ tokenId: 1n, registryId: E.REG_IREC, serial: "S" }, id("pov"), []),
        () => as(f.stranger).submitCarbonClaim(E.carbonParams(f), id("pov"), []),
      ]) {
        const e = await revertOf(call);
        expect(e.errorName).to.equal("EnforcedPause");
      }
      // Configuration still works while paused.
      await as(f.operator).registerDevice({
        deviceId: id("device.during-pause"), producer: f.producer.address, metadataHash: id("file"), maxPowerWatts: 1000,
        validFrom: f.validFrom,
      });
      await as(f.operator).retireDevice(E.DEVICE_3, await time.latest());

      let e = await revertOf(() => as(f.operator).unpause());
      expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");
      e = await revertOf(() => as(f.stranger).pause());
      expect(e.errorArgs).to.deep.equal({ account: f.stranger.address, neededRole: await f.app.PAUSER_ROLE() });
      await as(f.energyAdmin).unpause();
      expect(await reader.paused()).to.equal(false);
      expect((await as(f.stranger).submitMeterWindow(w, ev.povHash, ev.attestations)).minted).to.equal(true);
    });

    it("paused gate: submitMeterWindow reverts GatePaused and nothing is minted", async function () {
      await f.gate.connect(f.netAdmin).pause();
      const w = windowAt(E.DEVICE_1, 0, 10n);
      const ev = await meterEvidence(w);
      const e = await revertOf(() => as(f.stranger).submitMeterWindow(w, ev.povHash, ev.attestations));
      expect(e.errorName).to.equal("GatePaused");
      expect(e.message).to.equal("EnergyApplication.submitMeterWindow reverted: GatePaused()");
      expect(await reader.entryCount()).to.equal(0n);
    });
  });

  describe("CLE certificates and serial binding", function () {
    const SERIAL = "IREC-2025-000123";

    beforeEach(async function () {
      // 3,000 kWh → 300 ETT for the producer.
      await mint(windowAt(E.DEVICE_1, 0, 3000n));
    });

    it("mintCLE consumes exactly 100 ETT per certificate and mints consecutive tokens", async function () {
      const result = await as(f.producer).mintCLE(2, E.PROG_REC);
      expect(result).to.include({ firstTokenId: 1n, count: 2n, consumptionId: 1n, unitsConsumed: 200n });
      expect(result.tokenIds).to.deep.equal([1n, 2n]);
      expect(result.events.map((e) => `${e.contract}.${e.name}`)).to.include.members([
        "EnergyLedger.ETTConsumed", "EnergyCertificate.CertificateMinted", "EnergyApplication.CLEMinted",
      ]);
      expect(await reader.ettOf(f.producer.address)).to.deep.equal({ balance: 100n, minted: 300n, consumed: 200n });
      expect(await reader.ettConsumedForCLE()).to.equal(200n);
      expect(await reader.getConsumption(1n)).to.deep.equal({
        id: 1n, producer: f.producer.address, units: 200n, reason: E.CLE_MINT_REASON, consumedAt: await time.latest(),
      });

      const cert = await reader.getCertificate(2n);
      expect(cert).to.deep.equal({
        family: CertificateFamily.CLE, quantity: 100n, programmeType: E.PROG_REC, registryId: ethers.ZeroHash, serial: "",
        recordId: ethers.ZeroHash, bindRecordId: ethers.ZeroHash, sourceConsumptionId: 1n, issuedTo: f.producer.address,
        mintedAt: await time.latest(), retired: false, retirementRef: ethers.ZeroHash, retiredAt: 0,
        retiredBy: ethers.ZeroAddress,
      });
      expect(await reader.ownerOfCertificate(2n)).to.equal(f.producer.address);
      expect(await reader.certificateTotals(CertificateFamily.CLE)).to.deep.equal({
        count: 2n, quantity: 200n, retiredCount: 0n, retiredQuantity: 0n,
      });
      // The programme type defaults to none.
      const third = await as(f.producer).mintCLE(1n);
      expect(third.tokenIds).to.deep.equal([3n]);
      expect((await reader.getCertificate(3n)).programmeType).to.equal(ethers.ZeroHash);
    });

    it("mintCLE: the label must be zero or an allowed ENERGY programme (ProgrammeNotAllowed)", async function () {
      // VCU is a carbon programme; an invented label is not on the list either.
      for (const label of [E.PROG_VCU, id("MADE-UP")]) {
        const e = await revertOf(() => as(f.producer).mintCLE(1, label));
        expect(e.errorName).to.equal("ProgrammeNotAllowed");
        expect(e.errorArgs).to.deep.equal({ programmeType: label });
        expect(e.method).to.equal("EnergyApplication.mintCLE");
      }
      expect(await reader.ettConsumedForCLE()).to.equal(0n);
      expect((await as(f.producer).mintCLE(1, E.PROG_GO)).tokenIds).to.deep.equal([1n]);
      // Taken off the list: no new CLE with that label; the existing one keeps it.
      await as(f.energyAdmin).setEnergyProgramme(E.PROG_GO, false);
      const e = await revertOf(() => as(f.producer).mintCLE(1, E.PROG_GO));
      expect(e.errorName).to.equal("ProgrammeNotAllowed");
      expect((await reader.getCertificate(1n)).programmeType).to.equal(E.PROG_GO);
    });

    it("mintCLE failure paths: short balance, zero and too many", async function () {
      let e = await revertOf(() => as(f.producer).mintCLE(4));
      expect(e.errorName).to.equal("InsufficientBalance");
      expect(e.errorArgs).to.deep.equal({ producer: f.producer.address, available: 300n, required: 400n });
      expect(e.decoded.contracts).to.deep.equal(["EnergyLedger"]);
      e = await revertOf(() => as(f.producer).mintCLE(0));
      expect(e.errorName).to.equal("InvalidCount");
      const max = (await reader.constants()).maxClePerCall;
      e = await revertOf(() => as(f.producer).mintCLE(max + 1n));
      expect(e.errorArgs).to.deep.equal({ count: max + 1n, max });
      e = await revertOf(() => as(f.stranger).mintCLE(1));
      expect(e.errorName).to.equal("InsufficientBalance");
    });

    it("bindSerial: the claim the SDK builds is the contract's; on PASS the serial is attached, once", async function () {
      await as(f.producer).mintCLE(2, E.PROG_REC);
      const binding = { tokenId: 1n, registryId: E.REG_IREC, serial: SERIAL };
      const povHash = sdk.povHashOf({ kind: "bind", tokenId: "1", serial: SERIAL });
      const claim = await reader.bindClaimFor(binding, povHash);
      expect(claim).to.deep.equal({
        appId: E.ENERGY_APP,
        // The programme type is the certificate's own label, read from the chain.
        subject: await f.app.bindSubjectOf(1n, E.REG_IREC, SERIAL, E.PROG_REC),
        schemaId: E.SCHEMA_BIND,
        povHash,
        factHash: await f.app.bindFactOf(E.REG_IREC, SERIAL),
      });
      expect(claim.subject).to.equal(sdk.bindSubjectOf(1n, E.REG_IREC, SERIAL, (await f.certificate.getCertificate(1n)).programmeType));
      const atts = await sign(claim, [[f.registryAtt, E.ROLE_REGISTRY]]);
      const sim = await reader.simulateBindSerial(binding, povHash, atts);
      expect(sim).to.include({ bound: true, outcome: Outcome.PASS, reason: "PASS", reasonFrom: "gate" });
      const result = await as(f.stranger).bindSerial(binding, povHash, atts);
      expect(result).to.include({ bound: true, outcome: Outcome.PASS, reason: "PASS", programmeType: E.PROG_REC });
      expect(result.events.map((e) => `${e.contract}.${e.name}`)).to.include.members([
        "PoVGate.ClaimPassed", "EnergyCertificate.SerialBound", "EnergyApplication.CLESerialBound",
      ]);
      // The certificate's SerialBound and the application's CLESerialBound: two names, two layouts.
      const certEvent = sdk.findEvent(result.events, "SerialBound", "EnergyCertificate");
      const appEvent = sdk.findEvent(result.events, "CLESerialBound", "EnergyApplication");
      expect(sdk.findEvent(result.events, "SerialBound", "EnergyApplication")).to.equal(undefined);
      expect(certEvent.args).to.deep.equal({ tokenId: 1n, registryId: E.REG_IREC, serial: SERIAL, bindRecordId: result.recordId });
      expect(appEvent.args).to.deep.equal({
        tokenId: 1n, registryId: E.REG_IREC, recordId: result.recordId, programmeType: E.PROG_REC, serial: SERIAL,
      });

      const cert = await reader.getCertificate(1n);
      expect(cert).to.include({ registryId: E.REG_IREC, serial: SERIAL, bindRecordId: result.recordId, programmeType: E.PROG_REC });
      expect(await reader.serialUsed(E.REG_IREC, SERIAL)).to.equal(true);
      expect(await reader.tokenOfSerial(E.REG_IREC, SERIAL)).to.equal(1n);
      expect(await reader.serialUsed(E.REG_VERRA, SERIAL)).to.equal(false);

      // Once: the token has its serial, and the serial has its token.
      let e = await revertOf(() => as(f.stranger).bindSerial({ ...binding, serial: "OTHER" }, povHash, atts));
      expect(e.errorName).to.equal("SerialAlreadyBound");
      expect(e.errorArgs).to.deep.equal({ tokenId: 1n });
      e = await revertOf(() => as(f.stranger).bindSerial({ ...binding, tokenId: 2n }, povHash, atts));
      expect(e.errorName).to.equal("SerialAlreadyUsed");
      expect(e.errorArgs).to.deep.equal({ registryId: E.REG_IREC, serial: SERIAL, tokenId: 1n });
      // The same serial cannot back a GRO either: one serial, one certificate, of either family.
      e = await revertOf(() =>
        as(f.stranger).submitCarbonClaim(E.carbonParams(f, { registryId: E.REG_IREC, serial: SERIAL }), povHash, [])
      );
      expect(e.errorName).to.equal("SerialAlreadyUsed");
      expect(e.errorArgs.tokenId).to.equal(1n);
    });

    it("bindSerial: a serial of another programme than the certificate's label → FAIL_SIG (the label is attested)", async function () {
      await as(f.producer).mintCLE(1, E.PROG_REC);
      const binding = { tokenId: 1n, registryId: E.REG_IREC, serial: SERIAL };
      const claim = await reader.bindClaimFor(binding, id("pov"));
      // The registry attests the serial as a GO; the certificate says REC.
      const asGo = { ...claim, subject: sdk.bindSubjectOf(1n, E.REG_IREC, SERIAL, E.PROG_GO) };
      expect(asGo.subject).to.equal(await f.app.bindSubjectOf(1n, E.REG_IREC, SERIAL, E.PROG_GO));
      expect(asGo.subject).to.not.equal(claim.subject);
      const atts = await sign(asGo, [[f.registryAtt, E.ROLE_REGISTRY]]);
      const sim = await reader.simulateBindSerial(binding, id("pov"), atts);
      expect(sim).to.include({ bound: false, outcome: Outcome.FAIL_SIG, reason: "E_SIG_INVALID", reasonFrom: "gate" });
      const result = await as(f.stranger).bindSerial(binding, id("pov"), atts);
      expect(result).to.include({ bound: false, outcome: Outcome.FAIL_SIG, reason: "E_SIG_INVALID", programmeType: ethers.ZeroHash });
      expect(result.explanation).to.equal(sim.explanation);
      expect((await reader.getCertificate(1n)).serial).to.equal("");
    });

    it("bindSerial: a rejected claim is decoded (wrong signer, signed for another token)", async function () {
      await as(f.producer).mintCLE(2);
      const binding = { tokenId: 1n, registryId: E.REG_IREC, serial: SERIAL };
      const claim = await reader.bindClaimFor(binding, id("pov"));

      const wrong = await sign(claim, [[f.stranger, E.ROLE_REGISTRY]]);
      const sim = await reader.simulateBindSerial(binding, id("pov"), wrong);
      expect(sim).to.include({ bound: false, outcome: Outcome.FAIL_SIG, reason: "E_ATTESTOR_UNKNOWN", reasonFrom: "gate" });
      let result = await as(f.stranger).bindSerial(binding, id("pov"), wrong);
      expect(result.explanation).to.equal(sim.explanation);
      expect(result).to.include({
        bound: false, outcome: Outcome.FAIL_SIG, outcomeName: "FAIL_SIG", reason: "E_ATTESTOR_UNKNOWN",
        recordId: ethers.ZeroHash,
      });
      expect(sdk.findEvent(result.events, "SerialBindRejected").args).to.deep.equal({
        tokenId: 1n, registryId: E.REG_IREC, serialHash: sdk.serialHashOf(SERIAL), outcome: BigInt(Outcome.FAIL_SIG),
        reason: "E_ATTESTOR_UNKNOWN",
      });

      // Genuine attestations for token 1 cannot bind the serial to token 2.
      const atts = await sign(claim, [[f.registryAtt, E.ROLE_REGISTRY]]);
      result = await as(f.stranger).bindSerial({ ...binding, tokenId: 2n }, id("pov"), atts);
      expect(result).to.include({ bound: false, outcome: Outcome.FAIL_SIG, reason: "E_SIG_INVALID" });
      // The meter operator is not approved by the network for registry serials, and (once it is) does not hold the registry role.
      result = await as(f.stranger).bindSerial(binding, id("pov"), await sign(claim, [[f.meterOp, E.ROLE_REGISTRY]]));
      expect(result).to.include({ bound: false, reason: "E_ATTESTOR_NOT_NETWORK_APPROVED" });
      await f.registry.connect(f.netAdmin).setFactTypeAttestor(E.FACT_REGISTRY_SERIAL, f.meterOp.address, true);
      const noRole = await sign(claim, [[f.meterOp, E.ROLE_REGISTRY]]);
      expect(await reader.simulateBindSerial(binding, id("pov"), noRole)).to.include({ bound: false, reason: "E_ROLE_NOT_ASSIGNED" });
      result = await as(f.stranger).bindSerial(binding, id("pov"), noRole);
      expect(result).to.include({ bound: false, reason: "E_ROLE_NOT_ASSIGNED" });
      expect((await reader.getCertificate(1n)).serial).to.equal("");
    });

    it("bindSerial caller errors: unknown token, zero and unlisted registry, empty and too long serial", async function () {
      await as(f.producer).mintCLE(1);
      const client = as(f.stranger);
      let e = await revertOf(() => client.bindSerial({ tokenId: 9n, registryId: E.REG_IREC, serial: SERIAL }, id("pov"), []));
      expect(e.errorName).to.equal("ERC721NonexistentToken");
      expect(e.errorArgs).to.deep.equal({ tokenId: 9n });
      e = await revertOf(() => client.bindSerial({ tokenId: 1n, registryId: ethers.ZeroHash, serial: SERIAL }, id("pov"), []));
      expect(e.errorName).to.equal("ZeroRegistryId");
      // A registry the admin has not listed (one registry, one id).
      e = await revertOf(() => client.bindSerial({ tokenId: 1n, registryId: id("registry.irec"), serial: SERIAL }, id("pov"), []));
      expect(e.errorName).to.equal("RegistryNotAllowed");
      expect(e.errorArgs).to.deep.equal({ registryId: id("registry.irec") });
      // Sent as given (the client-side check switched off): the chain's own errors.
      const force = { skipSerialCheck: true };
      e = await revertOf(() => client.bindSerial({ tokenId: 1n, registryId: E.REG_IREC, serial: "" }, id("pov"), [], force));
      expect(e.errorName).to.equal("EmptySerial");
      const max = Number(await f.certificate.MAX_SERIAL_LENGTH());
      e = await revertOf(() =>
        client.bindSerial({ tokenId: 1n, registryId: E.REG_IREC, serial: "X".repeat(max + 1) }, id("pov"), [], force)
      );
      expect(e.errorName).to.equal("SerialTooLong");
      expect(e.errorArgs).to.deep.equal({ length: BigInt(max + 1), max: BigInt(max) });
      e = await revertOf(() => reader.getCertificate(9n));
      expect(e.errorName).to.equal("ERC721NonexistentToken");
      expect(e.method).to.equal("EnergyCertificate.getCertificate");
    });

    it("transfer and retire a certificate; a retired one no longer moves and cannot be bound", async function () {
      await as(f.producer).mintCLE(1);
      const moved = await as(f.producer).transferCertificate(f.producer.address, f.buyer.address, 1n);
      expect(moved.events[0]).to.include({ contract: "EnergyCertificate", name: "Transfer" });
      expect(await reader.ownerOfCertificate(1n)).to.equal(f.buyer.address);

      let e = await revertOf(() => as(f.producer).retireCertificate(1n, id("statement")));
      expect(e.errorName).to.equal("ERC721InsufficientApproval");
      const retired = await as(f.buyer).retireCertificate(1n, id("statement"));
      expect(retired.events[0].args).to.deep.equal({
        tokenId: 1n, owner: f.buyer.address, retiredBy: f.buyer.address, family: BigInt(CertificateFamily.CLE),
        quantity: 100n, retirementRef: id("statement"),
      });
      expect(await reader.isRetired(1n)).to.equal(true);
      expect(await reader.getCertificate(1n)).to.include({
        retired: true, retirementRef: id("statement"), retiredBy: f.buyer.address, retiredAt: await time.latest(),
      });
      expect(await reader.certificateTotals(CertificateFamily.CLE)).to.deep.equal({
        count: 1n, quantity: 100n, retiredCount: 1n, retiredQuantity: 100n,
      });
      e = await revertOf(() => as(f.buyer).transferCertificate(f.buyer.address, f.producer.address, 1n));
      expect(e.errorName).to.equal("CertificateIsRetired");
      e = await revertOf(() => as(f.buyer).retireCertificate(1n, id("again")));
      expect(e.errorName).to.equal("CertificateRetiredAlready");
      e = await revertOf(() => as(f.stranger).bindSerial({ tokenId: 1n, registryId: E.REG_IREC, serial: SERIAL }, id("pov"), []));
      expect(e.errorName).to.equal("CertificateIsRetired");
      expect(e.errorArgs).to.deep.equal({ tokenId: 1n });
      expect(e.decoded.contracts).to.include.members(["EnergyApplication", "EnergyCertificate"]);
    });
  });

  describe("carbon claims (GRO certificates)", function () {
    const carbonSigners = () => [[f.verifier, E.ROLE_VERIFIER], [f.registryAtt, E.ROLE_REGISTRY]];

    it("carbonClaimFor is the contract's claim; submitCarbonClaim mints one GRO on PASS", async function () {
      const p = E.carbonParams(f);
      const povHash = sdk.povHashOf({ kind: "carbon", serial: p.serial });
      const claim = await reader.carbonClaimFor(p, povHash);
      expect(claim).to.deep.equal({
        appId: E.ENERGY_APP,
        subject: await f.app.carbonSubjectOf(p.projectId, p.vintage, p.registryId, p.serial, p.tCO2Amount, p.beneficiary, p.programmeType),
        schemaId: E.SCHEMA_CARBON,
        povHash,
        factHash: await f.app.carbonFactOf(p.registryId, p.serial),
      });
      const atts = await sign(claim, carbonSigners());
      expect(await reader.simulateCarbonClaim(p, povHash, atts)).to.include({
        issued: true, tokenId: 1n, outcome: Outcome.PASS, reason: "PASS", reasonFrom: "gate",
      });
      const result = await as(f.stranger).submitCarbonClaim(p, povHash, atts);
      expect(result).to.include({ issued: true, outcome: Outcome.PASS, reason: "PASS", tokenId: 1n });
      expect(sdk.findEvent(result.events, "CarbonCertificateIssued").args).to.include({
        tokenId: 1n, beneficiary: p.beneficiary, recordId: result.recordId, tCO2Amount: 250n, serial: p.serial,
      });
      expect(await reader.getCertificate(1n)).to.include({
        family: CertificateFamily.GRO, quantity: 250n, programmeType: p.programmeType, registryId: p.registryId,
        serial: p.serial, recordId: result.recordId, issuedTo: p.beneficiary,
      });
      expect(await reader.getCarbonIssue(1n)).to.deep.equal({
        projectId: p.projectId, vintage: 2025, povHash, recordId: result.recordId, beneficiary: p.beneficiary,
      });
      expect((await reader.getCarbonIssue(9n)).recordId).to.equal(ethers.ZeroHash);
      expect(await reader.certificateTotals(CertificateFamily.GRO)).to.deep.equal({
        count: 1n, quantity: 250n, retiredCount: 0n, retiredQuantity: 0n,
      });

      // The serial now belongs to that certificate: a second claim on it is a caller error.
      let e = await revertOf(() => as(f.stranger).submitCarbonClaim(p, povHash, []));
      expect(e.errorName).to.equal("SerialAlreadyUsed");
      expect(e.errorArgs).to.deep.equal({ registryId: p.registryId, serial: p.serial, tokenId: 1n });
      e = await revertOf(() => reader.simulateCarbonClaim(p, povHash, []));
      expect(e.errorName).to.equal("SerialAlreadyUsed");
      // A registry that is not on the admin's list.
      e = await revertOf(() => as(f.stranger).submitCarbonClaim({ ...p, registryId: id("registry.verra") }, povHash, []));
      expect(e.errorName).to.equal("RegistryNotAllowed");
      expect(e.errorArgs).to.deep.equal({ registryId: id("registry.verra") });
    });

    it("a rejected carbon claim is decoded: changed programme type, one organisation in both seats", async function () {
      const p = E.carbonParams(f);
      const claim = await reader.carbonClaimFor(p, id("pov"));
      const atts = await sign(claim, carbonSigners());
      // The programme type is attested: another value does not match the signatures.
      const changed = { ...p, programmeType: E.PROG_REC };
      const sim = await reader.simulateCarbonClaim(changed, id("pov"), atts);
      expect(sim).to.include({ issued: false, tokenId: 0n, outcome: Outcome.FAIL_SIG, reason: "E_SIG_INVALID", reasonFrom: "gate" });
      let result = await as(f.stranger).submitCarbonClaim(changed, id("pov"), atts);
      expect(result.explanation).to.equal(sim.explanation);
      expect(result).to.include({ issued: false, outcome: Outcome.FAIL_SIG, reason: "E_SIG_INVALID", tokenId: 0n });
      expect(sdk.findEvent(result.events, "CarbonClaimRejected").args).to.include({
        registryId: p.registryId, serialHash: sdk.serialHashOf(p.serial), beneficiary: p.beneficiary, tCO2Amount: 250n,
        reason: "E_SIG_INVALID",
      });
      const sameOrg = await sign(claim, [[f.verifier, E.ROLE_VERIFIER], [f.verifierOrgRegistry, E.ROLE_REGISTRY]]);
      expect(await reader.simulateCarbonClaim(p, id("pov"), sameOrg)).to.include({ issued: false, reason: "E_SAME_ORG_DUPLICATE" });
      result = await as(f.stranger).submitCarbonClaim(p, id("pov"), sameOrg);
      expect(result).to.include({ issued: false, outcome: Outcome.FAIL_CONFLICT, reason: "E_SAME_ORG_DUPLICATE" });
      expect(result.explanation).to.contain("same organisation");
      result = await as(f.stranger).submitCarbonClaim(p, id("pov"), [atts[0]]);
      expect(result).to.include({ issued: false, outcome: Outcome.FAIL_INCOMPLETE, reason: "E_INSUFFICIENT_ATTESTATIONS" });

      const e = await revertOf(() => as(f.stranger).submitCarbonClaim({ ...p, tCO2Amount: 0n }, id("pov"), atts));
      expect(e.errorName).to.equal("ZeroAmount");
    });
  });

  describe("registry serials: one canonical spelling", function () {
    const REG = E.REG_IREC;

    it("isCanonicalSerial mirrors EnergyCertificate.isCanonicalSerial exactly, byte by byte", async function () {
      // Every single ASCII byte (and a few beyond) on its own, and inside a serial.
      for (let c = 0; c <= 0x7f; c++) {
        const ch = String.fromCharCode(c);
        const onChain = await f.certificate.isCanonicalSerial(ch);
        expect(sdk.isCanonicalSerial(ch), `byte ${c}`).to.equal(onChain);
        expect(sdk.isCanonicalSerial(`A${ch}9`), `byte ${c} inside`).to.equal(await f.certificate.isCanonicalSerial(`A${ch}9`));
        expect(onChain).to.equal(/^[0-9A-Z]$/.test(ch)); // a lone hyphen is not a serial
        expect(await f.certificate.isCanonicalSerial(`A${ch}9`)).to.equal(/^[0-9A-Z-]$/.test(ch));
        for (const around of [`${ch}A`, `A${ch}`, `A${ch}${ch}9`, `A-${ch}9`]) {
          expect(sdk.isCanonicalSerial(around), `byte ${c} in ${JSON.stringify(around)}`).to.equal(await f.certificate.isCanonicalSerial(around));
        }
      }
      // A hyphen only between two alphanumeric characters: none leading, trailing or doubled.
      for (const [serial, canonical] of [["A-9", true], ["A-B-C", true], ["-A", false], ["A-", false], ["A--9", false], ["-", false], ["--", false], ["-A-", false]]) {
        expect(await f.certificate.isCanonicalSerial(serial), serial).to.equal(canonical);
        expect(sdk.isCanonicalSerial(serial), serial).to.equal(canonical);
      }
      const samples = [
        "", "-", "0", "IREC-2025-000123", "9344-82392411-82392660-VCS-VCU-262-VER-BR-14-1686-01012025-31122025-0",
        "irec-2025-000123", "IREC 2025", " IREC-2025", "IREC-2025 ", "IREC_2025", "IREC/2025", "IREC.2025", "IREC\t2025",
        "IREC\n", "É", "SÉRIE-1", "Ａ", "A\u0301", "A\u200b1", "✓", "𝟙", "A".repeat(128), "A".repeat(129), "A".repeat(1000),
      ];
      for (const serial of samples) {
        const onChain = await f.certificate.isCanonicalSerial(serial);
        expect(sdk.isCanonicalSerial(serial), JSON.stringify(serial)).to.equal(onChain);
        expect(await reader.isCanonicalSerialOnChain(serial)).to.equal(onChain);
      }
      // Like the chain's function, it does not look at the length limit…
      expect(sdk.isCanonicalSerial("A".repeat(1000))).to.equal(true);
      // …serialProblem does, in the order the application checks: empty, too long, not canonical.
      const max = Number(await f.certificate.MAX_SERIAL_LENGTH());
      expect(sdk.MAX_SERIAL_LENGTH).to.equal(max);
      expect(sdk.serialProblem("")).to.equal("EmptySerial");
      expect(sdk.serialProblem("A".repeat(max))).to.equal(null);
      expect(sdk.serialProblem("A".repeat(max + 1))).to.equal("SerialTooLong");
      expect(sdk.serialProblem("a".repeat(max + 1))).to.equal("SerialTooLong");
      expect(sdk.serialProblem("é".repeat(max / 2 + 1))).to.equal("SerialTooLong"); // bytes, not characters
      expect(sdk.serialProblem("é".repeat(max / 2))).to.equal("SerialNotCanonical");
      expect(sdk.serialProblem("irec")).to.equal("SerialNotCanonical");
      expect(sdk.serialProblem("ABC", 2)).to.equal("SerialTooLong");
      expect(sdk.serialProblem(undefined)).to.equal("SerialNotCanonical");
      expect(sdk.isCanonicalSerial(undefined)).to.equal(false);
    });

    it("serialProblem names the error the chain reverts with, for every kind of bad serial", async function () {
      await mint(windowAt(E.DEVICE_1, 0, 1000n));
      await as(f.producer).mintCLE(1);
      const max = Number(await f.certificate.MAX_SERIAL_LENGTH());
      const bad = [
        "", "A".repeat(max + 1), "a".repeat(max + 1), "irec-1", "IREC 1", "IREC_1", "SÉRIE-1", "é".repeat(max),
        "-", "-IREC-1", "IREC-1-", "IREC--1", "-".repeat(max + 1),
      ];
      for (const serial of bad) {
        const predicted = sdk.serialProblem(serial, max);
        expect(predicted, JSON.stringify(serial)).to.not.equal(null);
        const binding = { tokenId: 1n, registryId: REG, serial };
        const e = await revertOf(() => as(f.stranger).bindSerial(binding, id("pov"), [], { skipSerialCheck: true }));
        expect(e.errorName, JSON.stringify(serial)).to.equal(predicted);
        const c = await revertOf(() =>
          as(f.stranger).submitCarbonClaim(E.carbonParams(f, { serial }), id("pov"), [], { skipSerialCheck: true })
        );
        expect(c.errorName, JSON.stringify(serial)).to.equal(predicted);
      }
    });

    it("canonicalSerial normalises what can be normalised and throws on what cannot; the result is always canonical on-chain", async function () {
      const cases = [
        ["IREC-2025-000123", "IREC-2025-000123"], // already canonical: unchanged
        ["irec-2025-000123", "IREC-2025-000123"],
        ["  IRec-2025-000123\n", "IREC-2025-000123"],
        ["IREC 2025 000123", "IREC-2025-000123"],
        ["IREC   2025\t000123", "IREC-2025-000123"],
        ["irec/2025_000123.a", "IREC-2025-000123-A"],
        ["9344-82392411-82392660-vcs-vcu-262-ver-br-14-1686-01012025-31122025-0", "9344-82392411-82392660-VCS-VCU-262-VER-BR-14-1686-01012025-31122025-0"],
        ["a--b", "A-B"], // a run of hyphens is one separator
        ["-a-b-", "A-B"], // hyphens at the ends are dropped
        ["irec / 2025 _ 000123", "IREC-2025-000123"],
      ];
      for (const [raw, wanted] of cases) {
        const out = sdk.canonicalSerial(raw);
        expect(out, JSON.stringify(raw)).to.equal(wanted);
        expect(await f.certificate.isCanonicalSerial(out), JSON.stringify(raw)).to.equal(true);
        expect(sdk.canonicalSerial(out)).to.equal(out); // idempotent
        expect(await reader.canonicalSerial(raw)).to.equal(wanted);
      }
      // What cannot be written in the canonical alphabet is refused, never silently dropped.
      const refused = [
        ["", "EmptySerial"], ["   ", "EmptySerial"], ["-", "EmptySerial"], [" / ", "EmptySerial"], ["SÉRIE-1", "SerialNotCanonical"], ["IREC#1", "SerialNotCanonical"],
        ["IREC:1", "SerialNotCanonical"], ["ＩＲＥＣ-1", "SerialNotCanonical"], ["A\u200b1", "SerialNotCanonical"],
        ["A".repeat(129), "SerialTooLong"], [undefined, "SerialNotCanonical"],
      ];
      for (const [raw, errorName] of refused) {
        let caught;
        try {
          sdk.canonicalSerial(raw);
        } catch (e) {
          caught = e;
        }
        expect(caught, JSON.stringify(raw)).to.be.instanceOf(sdk.SerialNotCanonicalError);
        expect(caught.errorName, JSON.stringify(raw)).to.equal(errorName);
        expect(caught.name).to.equal("SerialNotCanonicalError");
      }
      let message = "";
      try {
        sdk.canonicalSerial("SÉRIE#1");
      } catch (e) {
        message = e.message;
      }
      expect(message).to.contain('offending: "É", "#"');
      // assertCanonicalSerial converts nothing: a lower-case serial is refused with a pointer to canonicalSerial.
      expect(() => sdk.assertCanonicalSerial("IREC-1")).to.not.throw();
      expect(() => sdk.assertCanonicalSerial("irec-1")).to.throw("convert it with canonicalSerial() first");
      // The keys of two spellings differ; after normalisation they are one key, the chain's.
      expect(sdk.serialKeyOf(REG, "irec-1")).to.not.equal(sdk.serialKeyOf(REG, "IREC-1"));
      expect(sdk.serialKeyOf(REG, sdk.canonicalSerial("irec 1"))).to.equal(await f.certificate.serialKey(REG, "IREC-1"));
    });

    it("registry formats: setRegistryFormat / registryFormat; a serial that does not fit is refused client-side, and by the chain when forced", async function () {
      await mint(windowAt(E.DEVICE_1, 0, 1000n));
      await as(f.producer).mintCLE(1, E.PROG_REC);
      const set = await as(f.energyAdmin).setRegistryFormat(REG, 3);
      expect(sdk.findEvent(set.events, "RegistryFormatSet").args).to.deep.equal({ registryId: REG, fieldCount: 3n });
      expect(await reader.registryFormat(REG)).to.equal(3);
      expect(await reader.registryFormat(REG)).to.equal(Number(await f.app.registryFormat(REG)));
      const binding = { tokenId: 1n, registryId: REG, serial: "IREC-2025000123" }; // 2 fields, format wants 3
      const client = as(f.stranger);
      for (const call of [() => client.bindSerial(binding, id("pov"), []), () => reader.bindClaimFor(binding, id("pov"))]) {
        let caught;
        await call().catch((e) => (caught = e));
        expect(caught).to.be.instanceOf(sdk.SerialNotCanonicalError);
        expect(caught.errorName).to.equal("SerialFormatMismatch");
      }
      const e = await revertOf(() => client.bindSerial(binding, id("pov"), [], { skipSerialCheck: true }));
      expect(e.errorName).to.equal("SerialFormatMismatch");
      expect(e.errorArgs).to.deep.equal({ registryId: REG, fieldCount: 3n });
      // A fitting serial: the claim's fact hash is the chain's (keyed WITH the hyphens).
      const good = { ...binding, serial: "IREC-2025-000123" };
      const claim = await reader.bindClaimFor(good, id("pov"));
      expect(claim.factHash).to.equal(await f.app.bindFactOf(REG, good.serial));
      expect(claim.factHash).to.equal(sdk.serialKeyOf(REG, good.serial, 3));
      expect(claim.factHash).to.not.equal(sdk.serialKeyOf(REG, good.serial));
      // Only the admin sets it.
      expect((await revertOf(() => as(f.stranger).setRegistryFormat(REG, 2))).errorName).to.equal("AccessControlUnauthorizedAccount");
    });

    it("a non-canonical serial is refused client-side BEFORE anything is sent — and by the chain when forced", async function () {
      await mint(windowAt(E.DEVICE_1, 0, 1000n));
      await as(f.producer).mintCLE(1, E.PROG_REC);
      const raw = "irec-2025-000123";
      const binding = { tokenId: 1n, registryId: REG, serial: raw };
      const carbon = E.carbonParams(f, { serial: "vcs 1686/2025" });
      const client = as(f.stranger);
      const block = await ethers.provider.getBlockNumber();
      const nonce = await ethers.provider.getTransactionCount(f.stranger.address);

      const calls = [
        () => client.bindSerial(binding, id("pov"), []),
        () => client.simulateBindSerial(binding, id("pov"), []),
        () => reader.bindClaimFor(binding, id("pov")),
        () => client.submitCarbonClaim(carbon, id("pov"), []),
        () => client.simulateCarbonClaim(carbon, id("pov"), []),
        () => reader.carbonClaimFor(carbon, id("pov")),
      ];
      for (const call of calls) {
        let caught;
        await call().catch((e) => (caught = e));
        expect(caught).to.be.instanceOf(sdk.SerialNotCanonicalError);
        expect(caught).to.not.be.instanceOf(sdk.EdmaRevertError);
        expect(caught.errorName).to.equal("SerialNotCanonical");
      }
      // Nothing reached the chain.
      expect(await ethers.provider.getBlockNumber()).to.equal(block);
      expect(await ethers.provider.getTransactionCount(f.stranger.address)).to.equal(nonce);

      // Forced: the chain refuses with its own error, in both entry points and in the simulations.
      const force = { skipSerialCheck: true };
      for (const call of [
        () => client.bindSerial(binding, id("pov"), [], force),
        () => client.simulateBindSerial(binding, id("pov"), [], force),
        () => client.submitCarbonClaim(carbon, id("pov"), [], force),
        () => client.simulateCarbonClaim(carbon, id("pov"), [], force),
      ]) {
        const e = await revertOf(call);
        expect(e.errorName).to.equal("SerialNotCanonical");
        expect(e.errorArgs).to.deep.equal({});
        expect(e.decoded.contracts).to.include.members(["EnergyApplication", "EnergyCertificate"]);
      }
      // A forced claim can still be BUILT (it hashes the bytes given), e.g. to show an attestor what not to sign.
      const forcedClaim = await reader.bindClaimFor(binding, id("pov"), force);
      expect(forcedClaim.subject).to.equal(await f.app.bindSubjectOf(1n, REG, raw, E.PROG_REC));

      // Normalised, the same serial goes through.
      const serial = await reader.canonicalSerial(raw);
      const good = { ...binding, serial };
      const claim = await reader.bindClaimFor(good, id("pov"));
      const result = await client.bindSerial(good, id("pov"), await sign(claim, [[f.registryAtt, E.ROLE_REGISTRY]]));
      expect(result.bound).to.equal(true);
      expect((await reader.getCertificate(1n)).serial).to.equal("IREC-2025-000123");
      // And another spelling of it cannot become a second key: it is refused here and on the chain.
      expect(await reader.serialUsed(REG, sdk.canonicalSerial("IRec 2025 000123"))).to.equal(true);
      expect(await reader.tokenOfSerial(REG, serial)).to.equal(1n);
    });
  });

  describe("roles of the energy application (RoleAdmin)", function () {
    it("named roles and ids; operator and pauser granted, used and revoked; the default admin handed over", async function () {
      const roles = reader.roles;
      expect(roles.contractName).to.equal("EnergyApplication");
      expect(roles.address).to.equal(addresses.application);
      expect(roles.roles.map((r) => r.name)).to.deep.equal(["DEFAULT_ADMIN_ROLE", "OPERATOR_ROLE", "PAUSER_ROLE"]);
      expect(roles.roleId("OPERATOR_ROLE")).to.equal(await f.app.OPERATOR_ROLE());
      expect(roles.roleId("PAUSER_ROLE")).to.equal(await f.app.PAUSER_ROLE());
      expect(roles.roleId("DEFAULT_ADMIN_ROLE")).to.equal(await f.app.DEFAULT_ADMIN_ROLE());
      expect(await roles.roleHolders()).to.deep.equal({
        DEFAULT_ADMIN_ROLE: [f.energyAdmin.address], OPERATOR_ROLE: [f.operator.address], PAUSER_ROLE: [],
      });

      const admin = as(f.energyAdmin).roles;
      await admin.grantRole("PAUSER_ROLE", f.buyer.address);
      expect(await f.app.hasRole(await f.app.PAUSER_ROLE(), f.buyer.address)).to.equal(true);
      await as(f.buyer).pause();
      expect(await reader.paused()).to.equal(true);
      let e = await revertOf(() => as(f.buyer).unpause());
      expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");
      await as(f.energyAdmin).unpause();
      await admin.revokeRole("PAUSER_ROLE", f.buyer.address);
      e = await revertOf(() => as(f.buyer).pause());
      expect(e.errorArgs).to.deep.equal({ account: f.buyer.address, neededRole: await f.app.PAUSER_ROLE() });

      await admin.grantRole("OPERATOR_ROLE", f.buyer.address);
      await admin.revokeRole("OPERATOR_ROLE", f.operator.address);
      expect(await roles.holdersOf("OPERATOR_ROLE")).to.deep.equal([f.buyer.address]);
      expect(await roles.rolesOf(f.buyer.address)).to.deep.equal(["OPERATOR_ROLE"]);
      e = await revertOf(() => as(f.operator).retireDevice(E.DEVICE_1, f.t0));
      expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");
      await as(f.buyer).retireDevice(E.DEVICE_1, f.t0);
      e = await revertOf(() => as(f.operator).roles.grantRole("OPERATOR_ROLE", f.operator.address));
      expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");
      expect(e.method).to.equal("EnergyApplication.grantRole");

      // The default admin: never renounced, never to zero; two steps (this fixture's delay is 0 seconds).
      e = await revertOf(() => admin.renounceRole("DEFAULT_ADMIN_ROLE"));
      expect(e.errorName).to.equal("DefaultAdminRequired");
      e = await revertOf(() => admin.beginDefaultAdminTransfer(ethers.ZeroAddress));
      expect(e.errorName).to.equal("DefaultAdminRequired");
      expect(await admin.defaultAdminDelay()).to.equal(0);
      const begun = await admin.beginDefaultAdminTransfer(f.stranger.address);
      expect(begun.acceptSchedule).to.equal(await time.latest());
      expect(await roles.pendingDefaultAdmin()).to.deep.equal({ newAdmin: f.stranger.address, acceptSchedule: begun.acceptSchedule });
      e = await revertOf(() => as(f.buyer).roles.acceptDefaultAdminTransfer());
      expect(e.errorName).to.equal("AccessControlInvalidDefaultAdmin");
      await as(f.stranger).roles.acceptDefaultAdminTransfer();
      expect(await f.app.defaultAdmin()).to.equal(f.stranger.address);
      expect(await roles.defaultAdmin()).to.equal(f.stranger.address);
      await as(f.stranger).setRegistryAllowed(id("registry.NEW"), true);
      e = await revertOf(() => as(f.energyAdmin).setRegistryAllowed(id("registry.NEW"), false));
      expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");
    });
  });

  it("a client built on a provider is read-only", async function () {
    expect(reader.canWrite).to.equal(false);
    let message = "";
    await reader.mintCLE(1).catch((e) => (message = e.message));
    expect(message).to.equal("EnergyApplication.mintCLE needs a signer: this client was built on a provider and is read-only");
    await reader.retireCertificate(1n, id("r")).catch((e) => (message = e.message));
    expect(message).to.contain("EnergyCertificate.retire needs a signer");
  });
});
