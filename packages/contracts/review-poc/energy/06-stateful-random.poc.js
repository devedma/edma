// Adversarial review — randomized stateful test with an independent model.
// These tests PASS when the contracts HOLD their invariants (nothing found by this fuzz).
const { expect } = require("chai");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const {
  id, Outcome, Family, DEVICE_1, DEVICE_2, DEVICE_3, HOUR, DAY,
  deployFixture, win, meterEvidence, windowList,
} = require("../../test/energy/_fixture");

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
const POWERS = [0, 0, 5_000, 250_000, 3_600_000, 4_294_967_295];

describe("PoC energy/06 — randomized stateful model check (HOLDS)", function () {
  for (const seed of [11, 4242, 987654]) {
    it(`seed ${seed}: ${STEPS} random steps — ETT minted == verified kWh / 10, windows never overlap, CLE x 100 == ETT burned, no clawback on revoke`, async function () {
      this.timeout(600000);
      const f = await loadFixture(deployFixture);
      const rnd = prng(seed);
      const int = (n) => Math.floor(rnd() * n);
      const pick = (a) => a[int(a.length)];
      const holders = [f.producer, f.producer2, f.attacker, f.buyer];

      // Model.
      const dev = new Map(); // deviceId -> {producer, active, watts, windows: [{s,e,kWh,entryId}]}
      dev.set(DEVICE_1, { producer: f.producer.address, active: true, watts: 0, windows: [] });
      dev.set(DEVICE_2, { producer: f.producer.address, active: true, watts: 0, windows: [] });
      dev.set(DEVICE_3, { producer: f.producer2.address, active: true, watts: 0, windows: [] });
      const bal = {};
      let verifiedKWh = 0n, burned = 0n, cle = 0n, entryCount = 0;
      const records = []; // PoV record ids of minted windows
      const stats = { minted: 0, dup: 0, reverted: 0, cle: 0, cleRevert: 0, revoked: 0, badHint: 0 };

      const expectedHint = (d, s) => {
        let best = null;
        for (const w of d.windows) if (w.s <= s && (best === null || w.s > best.s)) best = w;
        return best ? best.entryId : 0;
      };

      for (let step = 0; step < STEPS; step++) {
        const r = rnd();
        const ids = [...dev.keys()];
        if (r < 0.05 && dev.size < 8) {
          const deviceId = id(`fuzz.device.${seed}.${step}`);
          const producer = pick(holders).address;
          const watts = pick(POWERS);
          await f.app.connect(f.operator).registerDevice(deviceId, producer, id("m"), watts);
          dev.set(deviceId, { producer, active: true, watts, windows: [] });
        } else if (r < 0.09) {
          const deviceId = pick(ids);
          const d = dev.get(deviceId);
          d.active = rnd() < 0.7;
          await f.app.connect(f.operator).setDeviceActive(deviceId, d.active);
        } else if (r < 0.12) {
          const deviceId = pick(ids);
          const d = dev.get(deviceId);
          d.watts = pick(POWERS);
          await f.app.connect(f.operator).setDeviceMaxPower(deviceId, d.watts);
        } else if (r < 0.15 && records.length > 0) {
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
          } else {
            s = f.t0 - 40 * DAY + int(200) * 900;
            e = s + pick(LENGTHS);
          }
          const secs = e - s;
          let kWh = 10 * (1 + int(300));
          if (d.watts !== 0 && rnd() < 0.8) {
            const cap = (BigInt(d.watts) * BigInt(Math.max(secs, 0))) / 3_600_000n;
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
          const overCap = d.watts !== 0 && BigInt(kWh) * 3_600_000n > BigInt(d.watts) * BigInt(secs);
          const dup = d.windows.some((o) => o.s === s && o.e === e);
          const overlap = d.windows.some((o) => o.s < e && s < o.e);
          const mustRevert =
            !d.active || secs <= 0 || secs > 31 * DAY || e > now + 1 || kWh === 0 || kWh % 10 !== 0 || overCap ||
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
      // The run must have exercised every branch for the result to mean anything.
      expect(stats.minted, JSON.stringify(stats)).to.be.greaterThan(15);
      expect(stats.dup, JSON.stringify(stats)).to.be.greaterThan(0);
      expect(stats.reverted, JSON.stringify(stats)).to.be.greaterThan(20);
      expect(stats.cle, JSON.stringify(stats)).to.be.greaterThan(0);
      console.log(`        seed ${seed}: ${JSON.stringify(stats)}`);
    });
  }
});
