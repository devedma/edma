// @edma/sdk against real deployed contracts in the Hardhat network: the energy stream.
// EnergyClient: device registration, meter window claim building and submission (with the
// `prevEntryId` hint lookup), ETT, CLE mint, serial binding, carbon claims, and the failure
// paths (rejected claims decoded, paused contracts, wrong signer, caller errors).
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const E = require("../energy/_fixture");
const sdk = require("./_sdk");

const { EnergyClient, AttestorSigner, Outcome, CertificateFamily, RecordStatus } = sdk;
const id = (s) => ethers.id(s);
const HOUR = 3600;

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
      out.push(await new AttestorSigner(signer, chainId, addresses.gate).attest(claim, role, { issuedAt, ttlSeconds: opts.ttlSeconds }));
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
        maxWindowSeconds: BigInt(31 * 86400), wattSecondsPerKWh: 3_600_000n,
        meterWindowFactType: E.FACT_METER_WINDOW, ettMintPurpose: E.PURPOSE_ETT_MINT,
        registrySerialFactType: E.FACT_REGISTRY_SERIAL, groIssuePurpose: E.PURPOSE_GRO_ISSUE,
        cleBindPurpose: E.PURPOSE_CLE_BIND, cleMintReason: E.CLE_MINT_REASON,
      });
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

  describe("device registration", function () {
    const DEVICE = id("device.sdk-1");

    it("registerDevice, getDevice, the device lists, setDeviceActive and setDeviceMaxPower", async function () {
      const tx = await as(f.operator).registerDevice(DEVICE, f.producer2.address, id("file"), 5000);
      expect(tx.events).to.have.length(1);
      expect(tx.events[0]).to.include({ contract: "EnergyApplication", name: "DeviceRegistered" });
      expect(tx.events[0].args).to.deep.equal({
        deviceId: DEVICE, producer: f.producer2.address, metadataHash: id("file"), maxPowerWatts: 5000n,
      });
      expect(await reader.getDevice(DEVICE)).to.deep.equal({
        producer: f.producer2.address, metadataHash: id("file"), active: true, maxPowerWatts: 5000,
        registeredAt: await time.latest(), firstEntryId: 0n, lastEntryId: 0n, lastWindowEnd: 0, windowCount: 0n,
        totalKWh: 0n,
      });
      expect((await reader.getDevice(id("device.none"))).producer).to.equal(ethers.ZeroAddress);
      expect(await reader.deviceCount()).to.equal(4n);
      expect(await reader.deviceIdAt(3)).to.equal(DEVICE);
      expect(await reader.devicesOf(f.producer.address)).to.deep.equal([E.DEVICE_1, E.DEVICE_2]);
      expect(await reader.devicesOf(f.producer2.address)).to.deep.equal([E.DEVICE_3, DEVICE]);
      expect(await reader.devicesOf(f.stranger.address)).to.deep.equal([]);

      // The default maximum power is 0: no bound.
      await as(f.operator).registerDevice(id("device.sdk-2"), f.producer.address, id("file2"));
      expect((await reader.getDevice(id("device.sdk-2"))).maxPowerWatts).to.equal(0);

      const off = await as(f.operator).setDeviceActive(DEVICE, false);
      expect(off.events[0].args).to.deep.equal({ deviceId: DEVICE, active: false });
      expect((await reader.getDevice(DEVICE)).active).to.equal(false);
      const power = await as(f.operator).setDeviceMaxPower(DEVICE, 7000);
      expect(power.events[0].args).to.deep.equal({ deviceId: DEVICE, maxPowerWatts: 7000n });
      expect((await reader.getDevice(DEVICE)).maxPowerWatts).to.equal(7000);
    });

    it("failure paths: not the operator, duplicate, zero id, zero producer, unknown device", async function () {
      let e = await revertOf(() => as(f.stranger).registerDevice(DEVICE, f.producer.address, id("file")));
      expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");
      expect(e.errorArgs).to.deep.equal({ account: f.stranger.address, neededRole: await f.app.OPERATOR_ROLE() });
      e = await revertOf(() => as(f.operator).registerDevice(E.DEVICE_1, f.producer.address, id("file")));
      expect(e.errorName).to.equal("DeviceExists");
      expect(e.errorArgs).to.deep.equal({ deviceId: E.DEVICE_1 });
      e = await revertOf(() => as(f.operator).registerDevice(ethers.ZeroHash, f.producer.address, id("file")));
      expect(e.errorName).to.equal("ZeroDeviceId");
      e = await revertOf(() => as(f.operator).registerDevice(DEVICE, ethers.ZeroAddress, id("file")));
      expect(e.errorName).to.equal("ZeroAddress");
      e = await revertOf(() => as(f.operator).setDeviceActive(DEVICE, false));
      expect(e.errorName).to.equal("DeviceNotFound");
    });
  });

  describe("meter windows", function () {
    it("meterClaimFor builds exactly the claim the contract builds", async function () {
      const w = windowAt(E.DEVICE_1, 0, 120n);
      const claim = await reader.meterClaimFor(w, id("pov"));
      expect(claim).to.deep.equal({
        appId: E.ENERGY_APP,
        subject: await f.app.meterSubjectOf(w.deviceId, w.windowStart, w.windowEnd, w.kWh),
        schemaId: await f.app.meterSchemaId(),
        povHash: id("pov"),
        factHash: await f.app.meterFactOf(w.deviceId, w.windowStart, w.windowEnd),
      });
      expect(claim).to.deep.equal(E.meterClaim(w, { povHash: id("pov") }));
    });

    it("submitMeterWindow: ONE transaction verifies and mints kWh/10 ETT to the device's producer", async function () {
      const w = windowAt(E.DEVICE_1, 0, 120n);
      const ev = await meterEvidence(w);
      const sim = await as(f.stranger).simulateMeterWindow(w, ev.povHash, ev.attestations);
      expect(sim).to.deep.equal({ minted: true, outcome: Outcome.PASS, outcomeName: "PASS", entryId: 1n, prevEntryId: 0n });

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
      expect(record.subject).to.equal(sdk.meterSubjectOf(w.deviceId, w.windowStart, w.windowEnd, w.kWh));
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
      async function expectRejected(window, ev, outcome, reason) {
        const before = await reader.ettTotals();
        const sim = await as(f.stranger).simulateMeterWindow(window, ev.povHash, ev.attestations);
        expect(sim).to.include({ minted: false, outcome, outcomeName: Outcome[outcome], entryId: 0n });
        const result = await as(f.stranger).submitMeterWindow(window, ev.povHash, ev.attestations);
        expect(result).to.include({
          minted: false, outcome, outcomeName: Outcome[outcome], reason, entryId: 0n, units: 0n, recordId: ethers.ZeroHash,
        });
        expect(result.explanation).to.contain(sdk.REASONS[reason]);
        const rejected = sdk.findEvent(result.events, "MeterWindowRejected");
        expect(rejected.args).to.deep.equal({
          deviceId: window.deviceId, windowStart: BigInt(window.windowStart), windowEnd: BigInt(window.windowEnd),
          kWh: window.kWh, outcome: BigInt(outcome), reason,
        });
        expect(sdk.findEvent(result.events, "ClaimFailed", "PoVGate").args.reason).to.equal(reason);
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
        await expectRejected(w, await meterEvidence(w, { signers: [[f.verifier, E.ROLE_METER_OPERATOR]] }), Outcome.FAIL_SIG, "E_ROLE_NOT_ASSIGNED");
      });

      it("no attestation → FAIL_INCOMPLETE; an expired one → FAIL_STALE", async function () {
        const w = windowAt(E.DEVICE_1, 0, 120n);
        await expectRejected(w, await meterEvidence(w, { signers: [] }), Outcome.FAIL_INCOMPLETE, "E_INSUFFICIENT_ATTESTATIONS");
        const t = await time.latest();
        await expectRejected(w, await meterEvidence(w, { issuedAt: t - 600, ttlSeconds: 60 }), Outcome.FAIL_STALE, "E_EXPIRED_ATTESTATION");
      });

      it("the exact window again, with another reading → FAIL_DUPLICATE, E_FACT_ALREADY_CLAIMED", async function () {
        const w = windowAt(E.DEVICE_1, 0, 120n);
        expect((await mint(w)).minted).to.equal(true);
        const again = { ...w, kWh: 130n };
        const result = await expectRejected(again, await meterEvidence(again), Outcome.FAIL_DUPLICATE, "E_FACT_ALREADY_CLAIMED");
        expect(result.prevEntryId).to.equal(1n); // the hint of an exact duplicate is that entry
      });
    });

    describe("caller errors revert and are decoded", function () {
      it("unknown and inactive devices", async function () {
        const unknown = { ...windowAt(E.DEVICE_1, 0, 10n), deviceId: id("device.none") };
        let e = await revertOf(() => as(f.stranger).submitMeterWindow(unknown, id("pov"), []));
        expect(e.errorName).to.equal("DeviceNotFound");
        await as(f.operator).setDeviceActive(E.DEVICE_1, false);
        e = await revertOf(() => as(f.stranger).submitMeterWindow(windowAt(E.DEVICE_1, 0, 10n), id("pov"), []));
        expect(e.errorName).to.equal("DeviceInactive");
        expect(e.errorArgs).to.deep.equal({ deviceId: E.DEVICE_1 });
        expect(e.method).to.equal("EnergyApplication.submitMeterWindow");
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
        await bare.app.connect(bare.operator).registerDevice(E.DEVICE_1, bare.producer.address, E.META_1, 0);
        const t = await time.latest();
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
      await as(f.operator).registerDevice(id("device.during-pause"), f.producer.address, id("file"));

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
        subject: await f.app.bindSubjectOf(1n, E.REG_IREC, SERIAL),
        schemaId: E.SCHEMA_BIND,
        povHash,
        factHash: await f.app.bindFactOf(E.REG_IREC, SERIAL),
      });
      const atts = await sign(claim, [[f.registryAtt, E.ROLE_REGISTRY]]);
      const result = await as(f.stranger).bindSerial(binding, povHash, atts);
      expect(result).to.include({ bound: true, outcome: Outcome.PASS, reason: "PASS" });
      expect(result.events.map((e) => `${e.contract}.${e.name}`)).to.include.members([
        "PoVGate.ClaimPassed", "EnergyCertificate.SerialBound", "EnergyApplication.SerialBound",
      ]);
      // The two SerialBound events have different layouts; each is decoded with its own ABI.
      const certEvent = sdk.findEvent(result.events, "SerialBound", "EnergyCertificate");
      const appEvent = sdk.findEvent(result.events, "SerialBound", "EnergyApplication");
      expect(certEvent.args).to.deep.equal({ tokenId: 1n, registryId: E.REG_IREC, serial: SERIAL, bindRecordId: result.recordId });
      expect(appEvent.args).to.deep.equal({ tokenId: 1n, registryId: E.REG_IREC, recordId: result.recordId, serial: SERIAL });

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
      expect(e.errorArgs).to.deep.equal({ registryId: E.REG_IREC, serial: SERIAL });
    });

    it("bindSerial: a rejected claim is decoded (wrong signer, signed for another token)", async function () {
      await as(f.producer).mintCLE(2);
      const binding = { tokenId: 1n, registryId: E.REG_IREC, serial: SERIAL };
      const claim = await reader.bindClaimFor(binding, id("pov"));

      let result = await as(f.stranger).bindSerial(binding, id("pov"), await sign(claim, [[f.stranger, E.ROLE_REGISTRY]]));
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
      // The meter operator does not hold the registry role.
      result = await as(f.stranger).bindSerial(binding, id("pov"), await sign(claim, [[f.meterOp, E.ROLE_REGISTRY]]));
      expect(result).to.include({ bound: false, reason: "E_ROLE_NOT_ASSIGNED" });
      expect((await reader.getCertificate(1n)).serial).to.equal("");
    });

    it("bindSerial caller errors: unknown token, zero registry, empty and too long serial", async function () {
      await as(f.producer).mintCLE(1);
      const client = as(f.stranger);
      let e = await revertOf(() => client.bindSerial({ tokenId: 9n, registryId: E.REG_IREC, serial: SERIAL }, id("pov"), []));
      expect(e.errorName).to.equal("ERC721NonexistentToken");
      expect(e.errorArgs).to.deep.equal({ tokenId: 9n });
      e = await revertOf(() => client.bindSerial({ tokenId: 1n, registryId: ethers.ZeroHash, serial: SERIAL }, id("pov"), []));
      expect(e.errorName).to.equal("ZeroRegistryId");
      e = await revertOf(() => client.bindSerial({ tokenId: 1n, registryId: E.REG_IREC, serial: "" }, id("pov"), []));
      expect(e.errorName).to.equal("EmptySerial");
      const max = Number(await f.certificate.MAX_SERIAL_LENGTH());
      e = await revertOf(() => client.bindSerial({ tokenId: 1n, registryId: E.REG_IREC, serial: "x".repeat(max + 1) }, id("pov"), []));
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
      expect(e.errorName).to.equal("CertificateRetired");
      expect(e.errorArgs).to.deep.equal({ tokenId: 1n });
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
      const result = await as(f.stranger).submitCarbonClaim(p, povHash, await sign(claim, carbonSigners()));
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
      const e = await revertOf(() => as(f.stranger).submitCarbonClaim(p, povHash, []));
      expect(e.errorName).to.equal("SerialAlreadyUsed");
    });

    it("a rejected carbon claim is decoded: changed programme type, one organisation in both seats", async function () {
      const p = E.carbonParams(f);
      const claim = await reader.carbonClaimFor(p, id("pov"));
      const atts = await sign(claim, carbonSigners());
      // The programme type is attested: another value does not match the signatures.
      let result = await as(f.stranger).submitCarbonClaim({ ...p, programmeType: E.PROG_REC }, id("pov"), atts);
      expect(result).to.include({ issued: false, outcome: Outcome.FAIL_SIG, reason: "E_SIG_INVALID", tokenId: 0n });
      expect(sdk.findEvent(result.events, "CarbonClaimRejected").args).to.include({
        registryId: p.registryId, serialHash: sdk.serialHashOf(p.serial), beneficiary: p.beneficiary, tCO2Amount: 250n,
        reason: "E_SIG_INVALID",
      });
      const sameOrg = await sign(claim, [[f.verifier, E.ROLE_VERIFIER], [f.verifierOrgRegistry, E.ROLE_REGISTRY]]);
      result = await as(f.stranger).submitCarbonClaim(p, id("pov"), sameOrg);
      expect(result).to.include({ issued: false, outcome: Outcome.FAIL_CONFLICT, reason: "E_SAME_ORG_DUPLICATE" });
      expect(result.explanation).to.contain("same organisation");
      result = await as(f.stranger).submitCarbonClaim(p, id("pov"), [atts[0]]);
      expect(result).to.include({ issued: false, outcome: Outcome.FAIL_INCOMPLETE, reason: "E_INSUFFICIENT_ATTESTATIONS" });

      const e = await revertOf(() => as(f.stranger).submitCarbonClaim({ ...p, tCO2Amount: 0n }, id("pov"), atts));
      expect(e.errorName).to.equal("ZeroAmount");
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
