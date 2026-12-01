const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const {
  id, Outcome, Family,
  DEVICE_1, DEVICE_2, DEVICE_3, REG_VERRA, REG_IREC, PROG_REC, HOUR,
  deployFixture, win, nextWindow, meterEvidence, submitWindow, windowResult, windowList,
  carbonParams, carbonEvidence, submitCarbon, serialKey,
  binding, bindEvidence, submitBind,
} = require("./_fixture");

// Deterministic pseudo-random numbers (mulberry32): the sequence is the same on every run.
function prng(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DEVICES = [DEVICE_1, DEVICE_2, DEVICE_3];
const REGISTRIES = [REG_VERRA, REG_IREC];

/// The cheap conservation checks, run after every step.
async function checkConservation(f, model) {
  const totalMinted = await f.ledger.totalMinted();
  const totalConsumed = await f.ledger.totalConsumed();
  let sumBalances = 0n;
  for (const h of model.holders) sumBalances += await f.ledger.balanceOf(h.address);

  // total ETT minted == sum of available balances + total consumed
  expect(totalMinted, "minted == balances + consumed").to.equal(sumBalances + totalConsumed);
  expect(await f.ledger.totalAvailable()).to.equal(sumBalances);
  // CLE count * 100 == ETT consumed for CLE (and nothing else consumes)
  const cleCount = await f.certificate.countOf(Family.CLE);
  expect(cleCount * 100n, "CLE * 100 == consumed for CLE").to.equal(await f.app.ettConsumedForCLE());
  expect(totalConsumed).to.equal(cleCount * 100n);
  expect(await f.certificate.quantityOf(Family.CLE)).to.equal(cleCount * 100n);

  // The contracts agree with the model kept by the test.
  expect(totalMinted).to.equal(model.minted);
  expect(totalConsumed).to.equal(model.consumed);
  expect(cleCount).to.equal(model.cle);
  expect(await f.certificate.countOf(Family.GRO)).to.equal(model.gro);
  expect(await f.certificate.quantityOf(Family.GRO)).to.equal(model.groTonnes);
  expect(await f.certificate.certificateCount()).to.equal(model.cle + model.gro);
  expect(await f.certificate.retiredCount()).to.equal(BigInt(model.retired.size));
  for (const h of model.holders) {
    expect(await f.ledger.balanceOf(h.address), `balance ${h.address}`).to.equal(model.balance[h.address] ?? 0n);
  }
}

/// The full audit, reading every entry, consumption and certificate back from the chain.
async function fullAudit(f, model) {
  await checkConservation(f, model);

  // Entries: units sum to the total, 1 unit per 10 kWh, windows of a device never overlap,
  // every entry has its own valid PoV record made by the application.
  const entryCount = Number(await f.ledger.entryCount());
  let sumUnits = 0n;
  const perDevice = {};
  const records = new Set();
  const windows = new Set();
  for (let i = 1; i <= entryCount; i++) {
    const e = await f.ledger.getEntry(i);
    expect(e.id).to.equal(BigInt(i));
    expect(e.units * 10n).to.equal(e.kWh);
    expect(e.windowEnd > e.windowStart).to.equal(true);
    sumUnits += e.units;
    (perDevice[e.deviceId] ??= []).push([e.windowStart, e.windowEnd]);
    expect(records.has(e.recordId), "record used once").to.equal(false);
    records.add(e.recordId);
    const wk = `${e.deviceId}:${e.windowStart}:${e.windowEnd}`;
    expect(windows.has(wk), "window minted once").to.equal(false);
    windows.add(wk);
    const dev = await f.app.getDevice(e.deviceId);
    expect(e.producer).to.equal(dev.producer);
    // Every minted window lies inside its device's validity interval.
    expect(e.windowStart >= dev.validFrom, "window starts at or after validFrom").to.equal(true);
    if (dev.retired) expect(e.windowEnd <= dev.validUntil, "window ends at or before validUntil").to.equal(true);
    const rec = await f.gate.getRecord(e.recordId);
    expect(rec.consumer).to.equal(await f.app.getAddress());
    // The attestors signed the producer that received the units.
    expect(rec.subject).to.equal(await f.app.meterSubjectOf(e.deviceId, e.producer, e.windowStart, e.windowEnd, e.kWh));
  }
  expect(sumUnits, "sum of entries == total minted").to.equal(await f.ledger.totalMinted());
  for (const [deviceId, list] of Object.entries(perDevice)) {
    list.sort((a, b) => (a[0] < b[0] ? -1 : 1));
    for (let i = 1; i < list.length; i++) {
      expect(list[i][0] >= list[i - 1][1], `device ${deviceId} windows overlap`).to.equal(true);
    }
    const d = await f.app.getDevice(deviceId);
    expect(d.lastWindowEnd).to.equal(list[list.length - 1][1]);
    expect(d.windowCount).to.equal(BigInt(list.length));
    // The application's linked list holds exactly the device's ledger entries, sorted by start,
    // whatever order they were submitted in (windowList also checks the back links).
    const linked = await windowList(f, deviceId);
    expect(linked.map((n) => [n.windowStart, n.windowEnd])).to.deep.equal(list);
    for (const n of linked) {
      expect(await f.ledger.entryOfWindow(deviceId, n.windowStart, n.windowEnd)).to.equal(n.entryId);
    }
  }

  // Consumptions sum to the total consumed.
  const consumptionCount = Number(await f.ledger.consumptionCount());
  let sumConsumed = 0n;
  for (let i = 1; i <= consumptionCount; i++) sumConsumed += (await f.ledger.getConsumption(i)).units;
  expect(sumConsumed).to.equal(await f.ledger.totalConsumed());

  // Certificates: no (registry, serial) pair twice; each CLE is 100 units from a real
  // consumption; each GRO has its own PoV record; retirement matches the model.
  const count = Number(await f.certificate.certificateCount());
  const serials = new Set();
  const cleByConsumption = {};
  let cle = 0n;
  let groTonnes = 0n;
  for (let tokenId = 1; tokenId <= count; tokenId++) {
    const c = await f.certificate.getCertificate(tokenId);
    if (c.serial !== "") {
      const key = serialKey(c.registryId, c.serial);
      expect(serials.has(key), `serial ${c.serial} used twice`).to.equal(false);
      serials.add(key);
      expect(await f.certificate.tokenOfSerial(c.registryId, c.serial)).to.equal(BigInt(tokenId));
    } else {
      expect(c.registryId).to.equal(ethers.ZeroHash);
    }
    expect(c.serial !== "", `token ${tokenId} bound`).to.equal(model.bound.has(tokenId) || model.family[tokenId] === "GRO");
    if (c.family === BigInt(Family.CLE)) {
      cle += 1n;
      expect(model.family[tokenId]).to.equal("CLE");
      expect(c.quantity).to.equal(100n);
      expect(c.recordId).to.equal(ethers.ZeroHash);
      cleByConsumption[c.sourceConsumptionId] = (cleByConsumption[c.sourceConsumptionId] ?? 0n) + 1n;
      // A CLE has a serial exactly when a PoV record bound it, and that record is its own.
      expect(c.bindRecordId !== ethers.ZeroHash).to.equal(c.serial !== "");
      if (c.serial !== "") {
        expect(records.has(c.bindRecordId), "record used once").to.equal(false);
        records.add(c.bindRecordId);
        const rec = await f.gate.getRecord(c.bindRecordId);
        expect(rec.consumer).to.equal(await f.app.getAddress());
        expect(rec.subject).to.equal(await f.app.bindSubjectOf(tokenId, c.registryId, c.serial, c.programmeType));
      }
    } else {
      expect(c.family).to.equal(BigInt(Family.GRO));
      expect(c.bindRecordId).to.equal(ethers.ZeroHash);
      groTonnes += c.quantity;
      expect(c.serial).to.not.equal("");
      expect(records.has(c.recordId), "record used once").to.equal(false);
      records.add(c.recordId);
      expect((await f.gate.getRecord(c.recordId)).consumer).to.equal(await f.app.getAddress());
    }
    expect(c.retired).to.equal(model.retired.has(tokenId));
    expect(await f.certificate.ownerOf(tokenId)).to.equal(model.owner[tokenId]);
  }
  expect(serials.size).to.equal(model.serials.size);
  expect(cle * 100n).to.equal(await f.ledger.totalConsumed());
  expect(groTonnes).to.equal(model.groTonnes);
  // Every consumption paid for exactly units / 100 certificates.
  for (let i = 1; i <= consumptionCount; i++) {
    const c = await f.ledger.getConsumption(i);
    expect(c.units).to.equal((cleByConsumption[BigInt(i)] ?? 0n) * 100n);
  }
  // One PoV record per entry, per GRO and per bound serial, and no others.
  expect(await f.gate.recordCount()).to.equal(BigInt(records.size));
}

describe("Energy stream — conservation under a seeded random sequence", function () {
  for (const seed of [0xed3a, 20261201]) {
    it(`seed ${seed}: 200 random operations keep every invariant`, async function () {
      this.timeout(600000);
      const f = await loadFixture(deployFixture);
      const rnd = prng(seed);
      const int = (n) => Math.floor(rnd() * n); // 0..n-1
      const pick = (arr) => arr[int(arr.length)];

      const producers = [f.producer, f.producer2];
      const traders = [f.producer, f.producer2, f.beneficiary, f.buyer];
      const model = {
        holders: [f.producer, f.producer2, f.beneficiary, f.buyer, f.stranger, f.attacker, f.operator],
        balance: {},
        minted: 0n,
        consumed: 0n,
        cle: 0n,
        gro: 0n,
        groTonnes: 0n,
        serials: new Set(),
        serialList: [],
        owner: {},
        family: {},
        bound: new Set(),
        cleTokens: [],
        retired: new Set(),
        windows: [],
        earliest: {}, // per device: start of its earliest window in time
      };
      const producerOf = { [DEVICE_1]: f.producer, [DEVICE_2]: f.producer, [DEVICE_3]: f.producer2 };
      const byAddress = Object.fromEntries(traders.map((s) => [s.address, s]));
      let nextSerial = 0;
      let nextToken = 1;
      const stats = {};
      const count = (k) => (stats[k] = (stats[k] ?? 0) + 1);

      for (let step = 0; step < 200; step++) {
        const roll = rnd();

        if (roll < 0.32) {
          // A genuine new window: 10..4000 kWh, 15 min..3 h. Usually after the device's latest
          // window (sometimes after a gap); one time in three OUT OF ORDER, before its earliest.
          const deviceId = pick(DEVICES);
          const kWh = 10 * (1 + int(400));
          const length = 900 * (1 + int(12));
          let w;
          if (model.earliest[deviceId] !== undefined && rnd() < 0.34) {
            const end = model.earliest[deviceId] - (rnd() < 0.5 ? 0 : 600 * (1 + int(6)));
            w = win(deviceId, end - length, end, kWh);
            count("window minted out of order");
          } else {
            w = await nextWindow(f, deviceId, kWh, length);
            if (rnd() < 0.3) {
              const gap = 600 * (1 + int(6));
              w.windowStart += gap;
              w.windowEnd += gap;
            }
          }
          await expect(submitWindow(f, w, await meterEvidence(f, w), pick(model.holders))).to.emit(f.app, "MeterWindowMinted");
          const p = producerOf[deviceId].address;
          model.balance[p] = (model.balance[p] ?? 0n) + BigInt(kWh / 10);
          model.minted += BigInt(kWh / 10);
          model.windows.push(w);
          model.earliest[deviceId] = Math.min(model.earliest[deviceId] ?? w.windowStart, w.windowStart);
          count("window minted");
        } else if (roll < 0.40 && model.windows.length > 0) {
          // The same window again, with the same or another reading: a verdict, no mint.
          const old = pick(model.windows);
          const again = { ...old, kWh: rnd() < 0.5 ? old.kWh : 10 * (1 + int(900)) };
          const ev = await meterEvidence(f, again);
          const res = await windowResult(f, again, ev);
          expect(res.minted).to.equal(false);
          expect(res.outcome).to.equal(BigInt(Outcome.FAIL_DUPLICATE));
          await expect(submitWindow(f, again, ev)).to.emit(f.app, "MeterWindowRejected");
          count("duplicate window rejected");
        } else if (roll < 0.45 && model.windows.length > 0) {
          // A window overlapping the device's history: reverts.
          const old = pick(model.windows);
          const w = win(old.deviceId, old.windowStart + 1 + int(60), old.windowEnd + 1 + int(HOUR), 10 * (1 + int(50)));
          await expect(submitWindow(f, w, await meterEvidence(f, w))).to.be.revertedWithCustomError(f.app, "WindowOverlap");
          count("overlap reverted");
        } else if (roll < 0.48) {
          // Bad evidence: forged signer, or a reading that is not a multiple of ten.
          const deviceId = pick(DEVICES);
          if (rnd() < 0.5) {
            const w = await nextWindow(f, deviceId, 10 * (1 + int(100)));
            const ev = await meterEvidence(f, w, { signers: [[f.attacker, id("METER_OPERATOR")]] });
            await expect(submitWindow(f, w, ev)).to.emit(f.app, "MeterWindowRejected");
          } else {
            const w = await nextWindow(f, deviceId, 10 * (1 + int(100)) + 1 + int(9));
            await expect(submitWindow(f, w, await meterEvidence(f, w))).to.be.revertedWithCustomError(f.app, "KWhNotMultipleOfTen");
          }
          count("bad window refused");
        } else if (roll < 0.62) {
          // CLE minting: never with a serial.
          const who = pick(producers);
          const n = 1 + int(4);
          const available = model.balance[who.address] ?? 0n;
          const call = f.app.connect(who).mintCLE(n, PROG_REC);
          if (available < BigInt(100 * n)) {
            await expect(call).to.be.revertedWithCustomError(f.ledger, "InsufficientBalance");
            count("CLE refused: balance");
          } else {
            await call;
            model.balance[who.address] = available - BigInt(100 * n);
            model.consumed += BigInt(100 * n);
            model.cle += BigInt(n);
            for (let i = 0; i < n; i++) {
              model.family[nextToken] = "CLE";
              model.cleTokens.push(nextToken);
              model.owner[nextToken++] = who.address;
            }
            count("CLE minted");
          }
        } else if (roll < 0.76 && model.cleTokens.length > 0) {
          // Binding a registry serial to a CLE: a fresh serial or one that is taken, on a
          // certificate that may already be bound or retired; sometimes with bad evidence.
          const tokenId = pick(model.cleTokens);
          const reuse = model.serialList.length > 0 && rnd() < 0.25;
          const taken = reuse ? pick(model.serialList) : null;
          const b = binding(
            tokenId,
            reuse ? taken.registryId : pick(REGISTRIES),
            reuse ? taken.serial : `CLE-${seed}-${nextSerial++}`
          );
          const forged = rnd() < 0.15;
          const ev = await bindEvidence(f, b, forged ? { signers: [[f.attacker, id("REGISTRY")]] } : {});
          const call = submitBind(f, b, ev, pick(model.holders));
          if (model.bound.has(tokenId)) {
            await expect(call).to.be.revertedWithCustomError(f.app, "SerialAlreadyBound");
            count("bind refused: already bound");
          } else if (model.retired.has(tokenId)) {
            await expect(call).to.be.revertedWithCustomError(f.app, "CertificateIsRetired");
            count("bind refused: retired");
          } else if (reuse) {
            await expect(call).to.be.revertedWithCustomError(f.app, "SerialAlreadyUsed");
            count("bind refused: serial taken");
          } else if (forged) {
            await expect(call).to.emit(f.app, "SerialBindRejected");
            count("bind rejected: bad evidence");
          } else {
            await expect(call).to.emit(f.app, "CLESerialBound");
            model.bound.add(tokenId);
            model.serials.add(serialKey(b.registryId, b.serial));
            model.serialList.push({ registryId: b.registryId, serial: b.serial });
            count("serial bound");
          }
        } else if (roll < 0.86) {
          // A carbon claim on a fresh serial, or on one that already backs a certificate.
          const reuse = model.serialList.length > 0 && rnd() < 0.3;
          const taken = reuse ? pick(model.serialList) : null;
          const p = carbonParams(f, {
            beneficiary: pick(traders).address,
            tCO2Amount: BigInt(1 + int(5000)),
            registryId: reuse ? taken.registryId : pick(REGISTRIES),
            serial: reuse ? taken.serial : `GRO-${seed}-${nextSerial++}`,
            vintage: 2020 + int(7),
          });
          const call = submitCarbon(f, p, await carbonEvidence(f, p), pick(model.holders));
          if (reuse) {
            await expect(call).to.be.revertedWithCustomError(f.app, "SerialAlreadyUsed");
            count("GRO refused: serial taken");
          } else {
            await call;
            model.gro += 1n;
            model.groTonnes += p.tCO2Amount;
            model.family[nextToken] = "GRO";
            model.owner[nextToken++] = p.beneficiary;
            model.serials.add(serialKey(p.registryId, p.serial));
            model.serialList.push({ registryId: p.registryId, serial: p.serial });
            count("GRO issued");
          }
        } else if (nextToken > 1) {
          // Trade or retire a random certificate.
          const tokenId = 1 + int(nextToken - 1);
          const owner = byAddress[model.owner[tokenId]];
          const to = pick(traders);
          if (roll < 0.93) {
            const call = f.certificate.connect(owner).transferFrom(owner.address, to.address, tokenId);
            if (model.retired.has(tokenId)) {
              await expect(call).to.be.revertedWithCustomError(f.certificate, "CertificateIsRetired");
              count("transfer of retired refused");
            } else {
              await call;
              model.owner[tokenId] = to.address;
              count("transfer");
            }
          } else {
            const call = f.certificate.connect(owner).retire(tokenId, id(`retire-${step}`));
            if (model.retired.has(tokenId)) {
              await expect(call).to.be.revertedWithCustomError(f.certificate, "CertificateRetiredAlready");
              count("second retirement refused");
            } else {
              await call;
              model.retired.add(tokenId);
              count("retired");
            }
          }
        }

        await checkConservation(f, model);
        if (step % 40 === 39) await fullAudit(f, model);
      }

      await fullAudit(f, model);
      // The run must actually have exercised the stream.
      expect(model.minted > 0n && model.cle > 0n && model.gro > 0n && model.retired.size > 0, JSON.stringify(stats)).to.equal(true);
      expect(stats["window minted"]).to.be.greaterThan(20);
      expect(stats["window minted out of order"] ?? 0, JSON.stringify(stats)).to.be.greaterThan(3);
      expect(stats["CLE minted"]).to.be.greaterThan(5);
      expect(stats["serial bound"] ?? 0, JSON.stringify(stats)).to.be.greaterThan(3);
      // Both orders of the cross-family rule were hit: a serial taken by one family was refused
      // for the other at least once in the run (GRO → bind, or bound CLE → GRO).
      expect((stats["bind refused: serial taken"] ?? 0) + (stats["GRO refused: serial taken"] ?? 0), JSON.stringify(stats)).to.be.greaterThan(0);
    });
  }
});
