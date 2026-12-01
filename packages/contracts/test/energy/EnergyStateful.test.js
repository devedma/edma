// Randomized stateful test with an independent model (from the internal adversarial review,
// where it was review-poc/energy/06). The model now also knows validity intervals, retirement
// and hand-overs: a device mints only inside [validFrom, validUntil], retirement is final, a
// device has at most one successor, and the devices that stand for one physical device (linked
// by `replaces` or by a shared device file) never hold two windows that share a second.
// These tests PASS when the contracts HOLD their invariants.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const {
  id, Outcome, Family, ENERGY_APP, DEVICE_1, DEVICE_2, DEVICE_3, META_1, DEVICE_POWER, HOUR, DAY,
  deployFixture, win, meterEvidence, windowList,
} = require("./_fixture");

const ZERO = ethers.ZeroHash;

function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const STEPS = 300;
const LENGTHS = [1, 900, 1800, HOUR, 2 * HOUR, DAY, 31 * DAY, 31 * DAY + 1];
// Every device has a maximum power now; 22.5 GW does not fit the old uint32.
const POWERS = [5_000n, 250_000n, 3_600_000n, 4_294_967_295n, 22_500_000_000n, DEVICE_POWER, DEVICE_POWER];

describe("Energy stream — randomized stateful model check", function () {
  for (const seed of [11, 4242, 987654]) {
    it(`seed ${seed}: ${STEPS} random steps — ETT minted == verified kWh / 10, windows never overlap and stay inside validity, one physical device is never minted twice, CLE x 100 == ETT burned, no clawback on revoke`, async function () {
      this.timeout(600000);
      const f = await loadFixture(deployFixture);
      const rnd = prng(seed);
      const int = (n) => Math.floor(rnd() * n);
      const pick = (a) => a[int(a.length)];
      const holders = [f.producer, f.producer2, f.attacker, f.buyer];
      const gateAddress = await f.gate.getAddress();

      // Model.
      // deviceId -> {producer, watts, validFrom, validUntil (0 = in service), meta, replaces,
      //              replacedBy, windows: [{s,e,kWh,entryId}]}
      const dev = new Map();
      const carrier = new Map(); // device file hash -> the device that carries, or last carried, it
      const add = (deviceId, producer, watts, validFrom, meta, replaces) => {
        dev.set(deviceId, { producer, watts, validFrom, validUntil: 0, meta, replaces, replacedBy: ZERO, windows: [] });
        carrier.set(meta, deviceId);
      };
      add(DEVICE_1, f.producer.address, DEVICE_POWER, f.validFrom, META_1, ZERO);
      add(DEVICE_2, f.producer.address, DEVICE_POWER, f.validFrom, id("device-file.2"), ZERO);
      add(DEVICE_3, f.producer2.address, DEVICE_POWER, f.validFrom, id("device-file.3"), ZERO);
      const bal = {};
      let verifiedKWh = 0n, burned = 0n, cle = 0n, entryCount = 0;
      const records = []; // PoV record ids of minted windows
      const stats = {
        minted: 0, dup: 0, reverted: 0, cle: 0, cleRevert: 0, revoked: 0, badHint: 0,
        registered: 0, registerRevert: 0, handOver: 0, retired: 0, retireRevert: 0,
        outsideValidity: 0, mintedOnRetired: 0, powerRevert: 0,
      };
      // Times on the same coarse grid as the windows, so that validity bounds and window edges meet.
      const grid = () => f.t0 - 40 * DAY + int(200) * 900;
      const lastEnd = (d) => d.windows.reduce((m, w) => Math.max(m, w.e), 0);
      const failCountBefore = (await f.registry.getAttestor(ENERGY_APP, f.meterOp.address)).failCount;

      const expectedHint = (d, s) => {
        let best = null;
        for (const w of d.windows) if (w.s <= s && (best === null || w.s > best.s)) best = w;
        return best ? best.entryId : 0;
      };

      for (let step = 0; step < STEPS; step++) {
        const r = rnd();
        const ids = [...dev.keys()];
        if (r < 0.08 && dev.size < 20) {
          // Register: fresh, or as a hand-over (declared with `replaces`, or implied by reusing
          // a device file), with a commissioning time that is sometimes illegal.
          const deviceId = id(`fuzz.device.${seed}.${step}`);
          const producer = pick(holders).address;
          const watts = rnd() < 0.05 ? 0n : pick(POWERS);
          let meta = rnd() < 0.35 ? dev.get(pick(ids)).meta : id(`fuzz.device-file.${seed}.${step}`);
          let declared = rnd() < 0.35 ? pick(ids) : ZERO;
          // Half of the time, when a retired device waits for a successor, aim at it: by its
          // device file, by `replaces`, or by both.
          const waiting = ids.filter((x) => dev.get(x).validUntil !== 0 && dev.get(x).replacedBy === ZERO);
          const aimed = waiting.length > 0 && rnd() < 0.5;
          if (aimed) {
            const o = pick(waiting);
            const how = int(3);
            meta = how === 1 ? id(`fuzz.device-file.${seed}.${step}`) : dev.get(o).meta;
            declared = how === 0 ? ZERO : o;
          }
          const now = await time.latest();
          let validFrom = grid();
          const m = rnd();
          const hinted = declared !== ZERO ? declared : carrier.get(meta);
          if (m < 0.04) validFrom = 0;
          else if (m < 0.08) validFrom = now + 3 * DAY; // beyond the one-day lead
          else if (m < (aimed ? 0.92 : 0.60) && hinted && dev.get(hinted).validUntil) {
            validFrom = dev.get(hinted).validUntil + pick([0, 0, 0, 900, -1, -900]); // at, after or just before the predecessor's end
          }

          // The model's verdict.
          let ok = watts !== 0n && validFrom !== 0 && validFrom <= now + DAY;
          let pred = declared;
          const last = carrier.get(meta);
          if (last !== undefined) {
            if (dev.get(last).validUntil === 0) ok = false; // the file belongs to a device in service
            else if (pred === ZERO) pred = last; // an implied hand-over
            else if (pred !== last) ok = false;
          }
          if (pred !== ZERO) {
            const o = dev.get(pred);
            if (o.validUntil === 0 || o.replacedBy !== ZERO || validFrom < o.validUntil) ok = false;
          }
          const tx = f.app.connect(f.operator).registerDevice(deviceId, producer, meta, watts, validFrom, declared);
          if (ok) {
            await expect(tx).to.emit(f.app, "DeviceRegistered").withArgs(deviceId, producer, pred, meta, watts, validFrom);
            add(deviceId, producer, watts, validFrom, meta, pred);
            if (pred !== ZERO) {
              dev.get(pred).replacedBy = deviceId;
              stats.handOver++;
            }
            stats.registered++;
          } else {
            await expect(tx, `register step ${step}`).to.be.reverted;
            stats.registerRevert++;
          }
        } else if (r < 0.13) {
          // Retire: final, with an end of validity that is sometimes out of bounds.
          const deviceId = pick(ids);
          const d = dev.get(deviceId);
          const now = await time.latest();
          const lo = Math.max(d.validFrom, lastEnd(d));
          let validUntil = pick([lo, lo, lo + 900 * int(60), lo + 900 * int(60), lo - 1, grid(), now - 5000, now + 50000]);
          // (Block time is the wall clock here: keep clear of "now" so the verdict is not a race.)
          if (Math.abs(validUntil - now) < 1000) validUntil = lo;
          const ok = d.validUntil === 0 && validUntil >= lo && validUntil <= Math.max(now, d.validFrom);
          const tx = f.app.connect(f.operator).retireDevice(deviceId, validUntil);
          if (ok) {
            await expect(tx).to.emit(f.app, "DeviceRetired").withArgs(deviceId, validUntil);
            d.validUntil = validUntil;
            stats.retired++;
          } else {
            await expect(tx, `retire step ${step}`).to.be.reverted;
            stats.retireRevert++;
          }
        } else if (r < 0.15) {
          const deviceId = pick(ids);
          const d = dev.get(deviceId);
          const watts = rnd() < 0.1 ? 0n : pick(POWERS);
          const tx = f.app.connect(f.operator).setDeviceMaxPower(deviceId, watts);
          if (d.validUntil === 0 && watts !== 0n) {
            await tx;
            d.watts = watts;
          } else {
            await expect(tx, `max power step ${step}`).to.be.reverted;
            stats.powerRevert++;
          }
        } else if (r < 0.18 && records.length > 0) {
          // Revoke a random minted window's record: nothing in the energy contracts may move.
          const i = int(records.length);
          const [rec] = records.splice(i, 1);
          await f.gate.connect(f.appOwner).revoke(rec, "fuzz");
          stats.revoked++;
        } else if (r < 0.30) {
          const h = pick(holders);
          const count = rnd() < 0.1 ? pick([0, 51]) : 1 + int(3);
          const have = bal[h.address] ?? 0n;
          const ok = count >= 1 && count <= 50 && have >= 100n * BigInt(count);
          const tx = f.app.connect(h).mintCLE(count, id("REC"));
          if (ok) {
            await tx;
            bal[h.address] = have - 100n * BigInt(count);
            burned += 100n * BigInt(count);
            cle += BigInt(count);
            stats.cle++;
          } else {
            await expect(tx).to.be.reverted;
            stats.cleRevert++;
          }
        } else {
          // A window: on a coarse grid so that duplicates, overlaps and touching edges are common.
          const deviceId = pick(ids);
          const d = dev.get(deviceId);
          let s, e;
          const mode = rnd();
          if (mode < 0.15 && d.windows.length) {
            const o = pick(d.windows); // exact duplicate
            [s, e] = [o.s, o.e];
          } else if (mode < 0.30 && d.windows.length) {
            const o = pick(d.windows); // off by one second around an existing window
            const k = int(6);
            if (k === 0) [s, e] = [o.s - 1, o.e];
            else if (k === 1) [s, e] = [o.s, o.e + 1];
            else if (k === 2) [s, e] = [o.e - 1, o.e + 900];
            else if (k === 3) [s, e] = [o.e, o.e + 900]; // touching after
            else if (k === 4) [s, e] = [o.s - 900, o.s]; // touching before
            else [s, e] = [o.s - 900, o.s + 1];
          } else if (mode < 0.45) {
            // Around the device's validity bounds: at them, and one second or one slot outside.
            const k = int(6);
            const len = pick([900, 1800, HOUR]);
            if (k === 0) [s, e] = [d.validFrom, d.validFrom + len];
            else if (k === 1) [s, e] = [d.validFrom - 1, d.validFrom + len];
            else if (k === 2) [s, e] = [d.validFrom - len, d.validFrom];
            else if (d.validUntil === 0) [s, e] = [d.validFrom + 900 * int(40), d.validFrom + 900 * int(40) + len];
            else if (k === 3) [s, e] = [d.validUntil - len, d.validUntil];
            else if (k === 4) [s, e] = [d.validUntil - len, d.validUntil + 1];
            else [s, e] = [d.validUntil, d.validUntil + len];
          } else {
            s = grid();
            e = s + pick(LENGTHS);
          }
          // (Block time is the wall clock here: keep window ends clear of "now".)
          if (Math.abs(e - (await time.latest())) < 1000) [s, e] = [f.t0 - 45 * DAY, f.t0 - 45 * DAY + HOUR];
          const secs = e - s;
          let kWh = 10 * (1 + int(300));
          if (d.watts < DEVICE_POWER && rnd() < 0.8) {
            const cap = (d.watts * BigInt(Math.max(secs, 0))) / 3_600_000n;
            const m = rnd();
            if (m < 0.3) kWh = Number((cap / 10n) * 10n); // exactly at the cap (rounded to 10)
            else if (m < 0.45) kWh = Number((cap / 10n) * 10n + 10n); // just above
          }
          if (rnd() < 0.05) kWh += 1 + int(9); // not a multiple of 10
          if (rnd() < 0.02) kWh = 0;

          const good = expectedHint(d, s);
          let hint = good;
          if (rnd() < 0.2) hint = pick([0, entryCount, entryCount + 3, 1 + int(Math.max(entryCount, 1)), 2 ** 40]);
          if (hint !== good) stats.badHint++;

          const now = await time.latest();
          const overCap = BigInt(kWh) * 3_600_000n > d.watts * BigInt(Math.max(secs, 0));
          const dup = d.windows.some((o) => o.s === s && o.e === e);
          const overlap = d.windows.some((o) => o.s < e && s < o.e);
          const outside = s < d.validFrom || (d.validUntil !== 0 && e > d.validUntil);
          if (outside) stats.outsideValidity++;
          const mustRevert =
            outside || secs <= 0 || secs > 31 * DAY || e > now + 1 || kWh === 0 || kWh % 10 !== 0 || overCap ||
            hint !== good || (overlap && !dup);

          const w = win(deviceId, s, e, kWh);
          const ev = await meterEvidence(f, w);
          const args = [deviceId, s, e, kWh, hint, ev.povHash, ev.attestations];
          let res = null;
          try {
            res = await f.app.connect(f.stranger).submitMeterWindow.staticCall(...args);
          } catch (_) {}
          const ctx = `step ${step} dev ${deviceId.slice(0, 10)} [${s},${e}) kWh ${kWh} hint ${hint}/${good}`;
          if (mustRevert) {
            expect(res, `must revert: ${ctx}`).to.equal(null);
            stats.reverted++;
          } else {
            expect(res, `must not revert: ${ctx}`).to.not.equal(null);
            const rc = await (await f.app.connect(f.stranger).submitMeterWindow(...args)).wait();
            if (dup) {
              expect(res.minted, ctx).to.equal(false);
              expect(res.outcome, ctx).to.equal(BigInt(Outcome.FAIL_DUPLICATE));
              // Answered by the application: the gate was not called.
              expect(rc.logs.some((l) => l.address === gateAddress), `duplicate reached the gate: ${ctx}`).to.equal(false);
              stats.dup++;
            } else {
              expect(res.minted, ctx).to.equal(true);
              entryCount++;
              expect(res.entryId, ctx).to.equal(BigInt(entryCount));
              d.windows.push({ s, e, kWh, entryId: entryCount });
              verifiedKWh += BigInt(kWh);
              bal[d.producer] = (bal[d.producer] ?? 0n) + BigInt(kWh / 10);
              records.push((await f.ledger.getEntry(entryCount)).recordId);
              stats.minted++;
              if (d.validUntil !== 0) stats.mintedOnRetired++;
            }
            expect(rc.status).to.equal(1);
          }

          // The touched device's list is the model's, sorted and free of overlaps.
          const list = await windowList(f, deviceId);
          const model = [...d.windows].sort((a, b) => a.s - b.s);
          expect(list.length, ctx).to.equal(model.length);
          for (let i = 0; i < list.length; i++) {
            expect(list[i].entryId).to.equal(BigInt(model[i].entryId));
            expect(list[i].windowStart).to.equal(BigInt(model[i].s));
            expect(list[i].windowEnd).to.equal(BigInt(model[i].e));
            if (i > 0) expect(list[i].windowStart >= list[i - 1].windowEnd, `overlap: ${ctx}`).to.equal(true);
          }
        }

        // Every device is what the model says it is, and all its windows lie inside its validity.
        for (const [deviceId, d] of dev) {
          const c = await f.app.getDevice(deviceId);
          expect(
            [c.producer, c.maxPowerWatts, c.validFrom, c.validUntil, c.retired, c.replaces, c.replacedBy, c.metadataHash],
            `device ${deviceId} at step ${step}`
          ).to.deep.equal(
            [d.producer, d.watts, BigInt(d.validFrom), BigInt(d.validUntil), d.validUntil !== 0, d.replaces, d.replacedBy, d.meta]
          );
          for (const w of d.windows) {
            expect(w.s >= d.validFrom && (d.validUntil === 0 || w.e <= d.validUntil), "window outside validity").to.equal(true);
          }
          // A successor begins where, or after, its predecessor ended.
          if (d.replaces !== ZERO) expect(d.validFrom >= dev.get(d.replaces).validUntil, "hand-over overlap").to.equal(true);
        }
        expect(await f.app.deviceCount()).to.equal(BigInt(dev.size));

        // Global invariants after EVERY step.
        const totalMinted = await f.ledger.totalMinted();
        expect(totalMinted, "ETT ever minted == floor(verified kWh / 10)").to.equal(verifiedKWh / 10n);
        expect(await f.ledger.entryCount()).to.equal(BigInt(entryCount));
        expect(await f.ledger.totalConsumed(), "ETT burned").to.equal(burned);
        expect((await f.certificate.countOf(Family.CLE)) * 100n, "CLE x 100 == ETT burned").to.equal(burned);
        expect(await f.app.ettConsumedForCLE()).to.equal(burned);
        expect(await f.certificate.countOf(Family.CLE)).to.equal(cle);
        let sum = 0n;
        for (const h of holders) {
          const b = await f.ledger.balanceOf(h.address);
          expect(b, `balance of ${h.address}`).to.equal(bal[h.address] ?? 0n);
          sum += b;
        }
        expect(sum).to.equal(totalMinted - burned);
      }

      // Final cross-check from the chain alone: every entry, pairwise per device.
      let devKWh = 0n;
      for (const [deviceId, d] of dev) {
        const onchain = await f.app.getDevice(deviceId);
        expect(onchain.windowCount).to.equal(BigInt(d.windows.length));
        devKWh += onchain.totalKWh;
      }
      expect(devKWh).to.equal(verifiedKWh);
      const byDevice = {};
      for (let i = 1; i <= entryCount; i++) {
        const en = await f.ledger.getEntry(i);
        (byDevice[en.deviceId] ??= []).push(en);
        expect(en.units * 10n).to.equal(en.kWh);
      }
      for (const list of Object.values(byDevice)) {
        for (let i = 0; i < list.length; i++) {
          for (let j = i + 1; j < list.length; j++) {
            const a = list[i], b = list[j];
            expect(a.windowStart < b.windowEnd && b.windowStart < a.windowEnd, "two ledger entries overlap").to.equal(false);
          }
        }
      }
      // One physical device, however many ids it has had: the devices linked by `replaces` or by
      // a shared device file form chains, and no two ledger entries on a chain share a second.
      const root = (x) => {
        while (dev.get(x).replaces !== ZERO) x = dev.get(x).replaces;
        return x;
      };
      const chains = {};
      const rootOfMeta = {};
      for (const [deviceId, d] of dev) {
        (chains[root(deviceId)] ??= []).push(...(byDevice[deviceId] ?? []));
        // A device file never appears on two chains.
        expect((rootOfMeta[d.meta] ??= root(deviceId)), "device file on two chains").to.equal(root(deviceId));
        expect(d.replacedBy === ZERO || dev.get(d.replacedBy).replaces === deviceId).to.equal(true);
      }
      let chainKWh = 0n;
      for (const list of Object.values(chains)) {
        for (let i = 0; i < list.length; i++) {
          chainKWh += list[i].kWh;
          for (let j = i + 1; j < list.length; j++) {
            const a = list[i], b = list[j];
            expect(a.windowStart < b.windowEnd && b.windowStart < a.windowEnd, "one physical device minted twice for the same time").to.equal(false);
          }
        }
      }
      expect(chainKWh).to.equal(verifiedKWh);
      // Duplicates were answered without the gate: they never counted against the attestor.
      // (Every other submission of this run carried genuine, fresh attestations.)
      expect((await f.registry.getAttestor(ENERGY_APP, f.meterOp.address)).failCount).to.equal(failCountBefore);

      // The run must have exercised every branch for the result to mean anything.
      expect(stats.minted, JSON.stringify(stats)).to.be.greaterThan(15);
      expect(stats.dup, JSON.stringify(stats)).to.be.greaterThan(0);
      expect(stats.reverted, JSON.stringify(stats)).to.be.greaterThan(20);
      expect(stats.cle, JSON.stringify(stats)).to.be.greaterThan(0);
      expect(stats.retired, JSON.stringify(stats)).to.be.greaterThan(1);
      expect(stats.retireRevert, JSON.stringify(stats)).to.be.greaterThan(0);
      expect(stats.handOver, JSON.stringify(stats)).to.be.greaterThan(0);
      expect(stats.registerRevert, JSON.stringify(stats)).to.be.greaterThan(0);
      expect(stats.outsideValidity, JSON.stringify(stats)).to.be.greaterThan(5);
      console.log(`        seed ${seed}: ${JSON.stringify(stats)}`);
    });
  }
});
