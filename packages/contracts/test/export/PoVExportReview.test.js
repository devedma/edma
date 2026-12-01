// Regression tests for the findings of the internal adversarial review of 1 Dec 2026 in the
// PoV export (exporter, mirror, mock messenger). Each "review F-…" block replaces a
// proof-of-concept of review-poc/core/PoVExport.poc.js and asserts that the attack now FAILS.
// The escrow finding (F-7) is in PoVGatedEscrowExample.test.js.
const { expect } = require("chai");
const { ethers, network, artifacts } = require("hardhat");
const { loadFixture, time, takeSnapshot } = require("@nomicfoundation/hardhat-network-helpers");
const {
  id, RecordStatus, APP_A, ROLE_INSPECTOR, ROLE_CARRIER,
  makeClaim, attest, deployExport, passClaim, passClaimWithAttestors, revoke, gateRecord, offchainRecordHash,
  encodeRecordMessage, encodeStatusMessage, relayAsExporter, RELAY_GAS,
} = require("./_fixture");

const ZERO32 = ethers.ZeroHash;

// ─── Helpers ───────────────────────────────────────────────────────────────────
/// Every distinct ordering of `items` (which may contain repeated values).
function permutations(items) {
  const out = [];
  const seen = new Set();
  const walk = (rest, acc) => {
    if (rest.length === 0) {
      const key = acc.join(",");
      if (!seen.has(key)) {
        seen.add(key);
        out.push(acc);
      }
      return;
    }
    for (let i = 0; i < rest.length; i++) walk([...rest.slice(0, i), ...rest.slice(i + 1)], [...acc, rest[i]]);
  };
  walk(items, []);
  return out;
}

/// Every subset of `items`, the empty one included.
function subsets(items) {
  const out = [];
  for (let mask = 0; mask < 1 << items.length; mask++) out.push(items.filter((_, i) => mask & (1 << i)));
  return out;
}

/// Deterministic pseudo-random numbers (mulberry32), so a failure can be reproduced.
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

/// Mine the given transactions in ONE block, in the given order (descending gas prices).
/// `sends` are functions taking transaction overrides and returning the sent transaction.
async function inOneBlock(sends) {
  await network.provider.send("evm_setAutomine", [false]);
  const txs = [];
  try {
    for (const [i, send] of sends.entries()) {
      txs.push(await send({ gasLimit: 3_000_000, gasPrice: ethers.parseUnits(String(200 - 10 * i), "gwei") }));
    }
    await network.provider.send("evm_mine");
  } finally {
    await network.provider.send("evm_setAutomine", [true]);
  }
  const receipts = await Promise.all(txs.map((t) => t.wait()));
  expect(new Set(receipts.map((r) => r.blockNumber)).size, "all in one block").to.equal(1);
  expect(receipts.every((r) => r.status === 1), "all succeeded").to.equal(true);
  return receipts;
}

/// The record id a ClaimPassed event in `receipt` carries.
function passedRecordId(f, receipt) {
  for (const log of receipt.logs) {
    let parsed = null;
    try {
      parsed = f.gate.interface.parseLog(log);
    } catch (_) {
      parsed = null;
    }
    if (parsed && parsed.name === "ClaimPassed") return parsed.args.recordId;
  }
  throw new Error("no ClaimPassed in receipt");
}

async function signFor(f, claim) {
  return [await attest(f.gate, f.inspector, claim, ROLE_INSPECTOR), await attest(f.gate, f.carrier, claim, ROLE_CARRIER)];
}

/// The rule of IPoVMirror.recordOf, computed from the mirror's own per-record views:
/// highest verifiedAt → the single VALID record of that group, else the lowest id.
async function modelRecordOf(mirror, recordIds) {
  const known = [];
  for (const recordId of recordIds) {
    const rec = await mirror.getRecord(recordId);
    if (rec.status !== BigInt(RecordStatus.NONE)) known.push(rec);
  }
  if (known.length === 0) return ZERO32;
  const top = known.reduce((m, r) => (r.verifiedAt > m ? r.verifiedAt : m), 0n);
  const group = known.filter((r) => r.verifiedAt === top);
  const valid = group.filter((r) => r.status === BigInt(RecordStatus.VALID));
  if (valid.length === 1) return valid[0].recordId;
  return group.map((r) => r.recordId).reduce((m, x) => (BigInt(x) < BigInt(m) ? x : m));
}

/// Everything the mirror says about the given records and subject, except `receivedAt` (an L1
/// time): two deliveries of the same set of messages must give the same digest.
async function digest(mirror, appId, subject, records) {
  const parts = [await mirror.recordOf(appId, subject)];
  for (const r of records) {
    const rec = await mirror.getRecord(r.recordId);
    parts.push(
      [...rec].map(String).join("|"),
      String(await mirror.statusOf(r.recordId)),
      String(await mirror.isKnown(r.recordId)),
      String(await mirror.lastNonce(r.recordId)),
      await mirror.recordHashOf(r.recordId),
      await mirror.claimedBy(r.uniquenessKey)
    );
  }
  return parts.join("\n");
}

describe("PoV export: review of 1 Dec 2026 (regressions)", function () {
  // ─── F-5: recordOf must not depend on the order of delivery ─────────────────────────────────
  describe("review F-5: mirror.recordOf is a function of the set of delivered messages", function () {
    /// The review's scenario. One L2 block: A verified, A exported by a stranger, A revoked,
    /// B verified for the same subject. Then B and A's revocation are exported.
    /// Messages: 0 = record A (VALID, nonce 1), 1 = record B (VALID, nonce 1), 2 = status A (REVOKED, nonce 2).
    async function reviewScenario() {
      const f = await deployExport();
      const claimA = makeClaim({ subject: id("subject.f5") });
      const claimB = makeClaim({ subject: id("subject.f5"), factHash: id("fact.2") });
      const attsA = await signFor(f, claimA);
      const attsB = await signFor(f, claimB);

      // Dry run to learn the ids (they do not depend on the block), then the real thing.
      const snap = await takeSnapshot();
      const dryA = passedRecordId(f, await (await f.gate.connect(f.consumer).verify(claimA, attsA)).wait());
      await f.gate.connect(f.ownerA).revoke(dryA, "wrong fact");
      const dryB = passedRecordId(f, await (await f.gate.connect(f.consumer).verify(claimB, attsB)).wait());
      await snap.restore();

      const receipts = await inOneBlock([
        (o) => f.gate.connect(f.consumer).verify(claimA, attsA, o),
        (o) => f.exporter.connect(f.stranger).exportRecord(dryA, f.MIN_RECORD_GAS, o),
        (o) => f.gate.connect(f.ownerA).revoke(dryA, "wrong fact", o),
        (o) => f.gate.connect(f.consumer).verify(claimB, attsB, o),
      ]);
      const recA = passedRecordId(f, receipts[0]);
      const recB = passedRecordId(f, receipts[3]);
      expect([recA, recB]).to.deep.equal([dryA, dryB]);

      await f.exporter.exportRecord(recB, f.MIN_RECORD_GAS); // message 1
      await f.exporter.exportStatus(recA, f.MIN_STATUS_GAS); // message 2
      return { ...f, subject: claimA.subject, recA, recB };
    }

    it("the review's scenario: L2 truth is B (VALID), A is REVOKED, both carry the same verifiedAt", async function () {
      const f = await loadFixture(reviewScenario);
      expect(await f.gate.recordOf(APP_A, f.subject)).to.equal(f.recB);
      expect(await f.gate.isValid(f.recB)).to.equal(true);
      expect(await f.gate.isValid(f.recA)).to.equal(false);
      expect((await f.gate.getRecord(f.recA)).verifiedAt).to.equal((await f.gate.getRecord(f.recB)).verifiedAt);
      // The first message was sent while A was still VALID.
      const first = f.mirror.interface.decodeFunctionData("receiveRecord", (await f.l2Messenger.sentMessage(0)).message);
      expect(first[0].recordId).to.equal(f.recA);
      expect(first[0].status).to.equal(RecordStatus.VALID);
    });

    it("the attack fails: in sending order the mirror ends on B, the gate's record, not on the revoked A", async function () {
      const f = await loadFixture(reviewScenario);
      for (const index of [0, 1, 2]) await f.relay(index);
      expect(await f.mirror.statusOf(f.recA)).to.equal(RecordStatus.REVOKED);
      expect(await f.mirror.isValid(f.recB)).to.equal(true);
      expect(await f.mirror.recordOf(APP_A, f.subject)).to.equal(f.recB);
      expect(await f.mirror.recordOf(APP_A, f.subject)).to.equal(await f.gate.recordOf(APP_A, f.subject));
    });

    it("every order of the three messages, with duplicates and replays, ends on the same state and on the gate's record", async function () {
      const f = await loadFixture(reviewScenario);
      const records = [await gateRecord(f, f.recA), await gateRecord(f, f.recB)];
      const snap = await takeSnapshot();
      let reference = null;
      // Each message once or twice: 0,0,1,2,2 covers a duplicate of the record and of the revocation.
      const orders = [...permutations([0, 1, 2]), ...permutations([0, 0, 1, 2, 2]), ...permutations([0, 1, 1, 2])];
      for (const order of orders) {
        await snap.restore();
        const delivered = new Set();
        for (const index of order) {
          // First time through the portal; a repeated delivery is forced (the real messenger
          // would refuse it — the mirror must not care either way).
          if (delivered.has(index)) await f.l1Messenger.forceRelay(index, { gasLimit: RELAY_GAS });
          else await f.relay(index);
          delivered.add(index);
        }
        const label = `order ${order.join(",")}`;
        expect(await f.mirror.recordOf(APP_A, f.subject), label).to.equal(f.recB);
        const d = await digest(f.mirror, APP_A, f.subject, records);
        reference ??= d;
        expect(d, label).to.equal(reference);
      }
      expect(orders.length).to.equal(6 + 30 + 12);
      await snap.restore();
    });

    it("every subset of the messages in every order: the answer depends on the set only and follows the documented rule", async function () {
      const f = await loadFixture(reviewScenario);
      const records = [await gateRecord(f, f.recA), await gateRecord(f, f.recB)];
      const snap = await takeSnapshot();
      const bySet = new Map();
      for (const set of subsets([0, 1, 2])) {
        for (const order of permutations(set)) {
          await snap.restore();
          for (const index of order) await f.relay(index);
          const label = `delivered ${order.join(",") || "nothing"}`;
          expect(await f.mirror.recordOf(APP_A, f.subject), label).to.equal(await modelRecordOf(f.mirror, [f.recA, f.recB]));
          const d = await digest(f.mirror, APP_A, f.subject, records);
          const key = set.join(",");
          if (!bySet.has(key)) bySet.set(key, d);
          expect(d, label).to.equal(bySet.get(key));
        }
      }
      // Spot checks of the rule on partial sets.
      await snap.restore();
      await f.relay(0); // only A, still VALID on L1
      expect(await f.mirror.recordOf(APP_A, f.subject)).to.equal(f.recA);
      await f.relay(2); // A revoked, B unknown: A is all the mirror has
      expect(await f.mirror.recordOf(APP_A, f.subject)).to.equal(f.recA);
      await f.relay(1);
      expect(await f.mirror.recordOf(APP_A, f.subject)).to.equal(f.recB);
      await snap.restore();
    });

    /// A longer history of one subject on the real gate:
    ///   block X: A verified, A revoked, B verified (same verifiedAt);  B exported while VALID;
    ///   later:   B revoked; C verified (later verifiedAt).
    /// Messages: 0 = record B (VALID), 1 = record A (REVOKED), 2 = status B (REVOKED), 3 = record C (VALID).
    async function longHistory() {
      const f = await deployExport();
      const subject = id("subject.history");
      const claimA = makeClaim({ subject });
      const claimB = makeClaim({ subject, factHash: id("fact.2") });
      const attsA = await signFor(f, claimA);
      const attsB = await signFor(f, claimB);
      const snap = await takeSnapshot();
      const dryA = passedRecordId(f, await (await f.gate.connect(f.consumer).verify(claimA, attsA)).wait());
      await snap.restore();
      const receipts = await inOneBlock([
        (o) => f.gate.connect(f.consumer).verify(claimA, attsA, o),
        (o) => f.gate.connect(f.ownerA).revoke(dryA, "wrong fact", o),
        (o) => f.gate.connect(f.consumer).verify(claimB, attsB, o),
      ]);
      const recA = passedRecordId(f, receipts[0]);
      const recB = passedRecordId(f, receipts[2]);
      await f.exporter.exportRecord(recB, f.MIN_RECORD_GAS); // 0
      await f.exporter.exportRecord(recA, f.MIN_RECORD_GAS); // 1
      await revoke(f, recB);
      await f.exporter.exportStatus(recB, f.MIN_STATUS_GAS); // 2
      await time.increase(100);
      const recC = await passClaim(f, { subject, factHash: id("fact.3") });
      await f.exporter.exportRecord(recC, f.MIN_RECORD_GAS); // 3
      return { ...f, subject, recA, recB, recC };
    }

    it("three records of one subject (two from one L2 block): every subset, every order; the full set gives the gate's record", async function () {
      const f = await loadFixture(longHistory);
      const ids = [f.recA, f.recB, f.recC];
      const records = [];
      for (const recordId of ids) records.push(await gateRecord(f, recordId));
      expect(records[0].verifiedAt).to.equal(records[1].verifiedAt);
      expect(records[2].verifiedAt).to.be.greaterThan(records[1].verifiedAt);
      expect(await f.gate.recordOf(APP_A, f.subject)).to.equal(f.recC);

      const snap = await takeSnapshot();
      const bySet = new Map();
      let sequences = 0;
      for (const set of subsets([0, 1, 2, 3])) {
        for (const order of permutations(set)) {
          await snap.restore();
          for (const index of order) await f.relay(index);
          // … and everything once more, backwards: replays change nothing.
          for (const index of [...order].reverse()) await f.l1Messenger.forceRelay(index, { gasLimit: RELAY_GAS });
          const label = `delivered ${order.join(",") || "nothing"}`;
          const got = await f.mirror.recordOf(APP_A, f.subject);
          expect(got, label).to.equal(await modelRecordOf(f.mirror, ids));
          const d = await digest(f.mirror, APP_A, f.subject, records);
          const key = set.join(",");
          if (!bySet.has(key)) bySet.set(key, d);
          expect(d, label).to.equal(bySet.get(key));
          // A later record on L1 proves the earlier ones were revoked on L2: once C is known
          // the answer is C, even while B still reads VALID on L1.
          if (set.includes(3)) expect(got, label).to.equal(f.recC);
          // B and A are from one block: with B VALID on L1 and no C, the answer is B.
          if (set.includes(0) && !set.includes(2) && !set.includes(3)) expect(got, label).to.equal(f.recB);
          if (set.length === 4) expect(got, label).to.equal(await f.gate.recordOf(APP_A, f.subject));
          sequences++;
        }
      }
      expect(sequences).to.equal(1 + 4 + 12 + 24 + 24);
      await snap.restore();
    });

    it("crafted worst case — three records with one verifiedAt, an older one, a late revocation: every subset, every order, with replays", async function () {
      const f = await loadFixture(deployExport);
      const gateAddr = await f.gate.getAddress();
      const base = await gateRecord(f, await passClaim(f));
      const subject = id("subject.crafted");
      const T = 2_000_000n;
      const make = (n, verifiedAt, status) => {
        const rec = { ...base, recordId: id(`crafted ${n}`), subject, uniquenessKey: id(`crafted key ${n}`), verifiedAt, status };
        return { rec, hash: offchainRecordHash(f.chainId, gateAddr, rec) };
      };
      const a = make("a", T, RecordStatus.VALID);
      const b = make("b", T, RecordStatus.VALID);
      const c = make("c", T, RecordStatus.REVOKED);
      const old = make("old", T - 10n, RecordStatus.VALID);
      const messages = [
        encodeRecordMessage(f.mirror, a.rec, a.hash, 1),
        encodeRecordMessage(f.mirror, b.rec, b.hash, 1),
        encodeRecordMessage(f.mirror, c.rec, c.hash, 1),
        encodeStatusMessage(f.mirror, a.rec.recordId, RecordStatus.REVOKED, 2),
        encodeRecordMessage(f.mirror, old.rec, old.hash, 1),
      ];
      const records = [a.rec, b.rec, c.rec, old.rec];
      const ids = records.map((r) => r.recordId);
      const lowest = (list) => list.reduce((m, x) => (BigInt(x) < BigInt(m) ? x : m));

      const snap = await takeSnapshot();
      const bySet = new Map();
      let sequences = 0;
      for (const set of subsets([0, 1, 2, 3, 4])) {
        // What the rule says for this set, worked out by hand from the messages (not from the mirror).
        const group = [0, 1, 2].filter((i) => set.includes(i)).map((i) => ids[i]);
        const valid = [];
        if (set.includes(0) && !set.includes(3)) valid.push(ids[0]);
        if (set.includes(1)) valid.push(ids[1]);
        let expected;
        if (group.length > 0) expected = valid.length === 1 ? valid[0] : lowest(group);
        else expected = set.includes(4) ? ids[3] : ZERO32;
        // Effective status (round 3, fail closed): a stored-VALID member of the top group reads
        // REVOKED while another member is stored VALID; the older record reads REVOKED once any
        // member of the top group is known (superseded).
        const S = RecordStatus;
        const topValid = (i) => (valid.includes(ids[i]) ? (valid.length === 1 ? S.VALID : S.REVOKED) : S.REVOKED);
        const expectedStatus = [
          set.includes(0) ? topValid(0) : S.NONE,
          set.includes(1) ? topValid(1) : S.NONE,
          set.includes(2) ? S.REVOKED : S.NONE,
          set.includes(4) ? (group.length > 0 ? S.REVOKED : S.VALID) : S.NONE,
        ];

        for (const order of permutations(set)) {
          await snap.restore();
          for (const index of order) await relayAsExporter(f, messages[index]);
          const label = `delivered ${order.join(",") || "nothing"}`;
          expect(await f.mirror.recordOf(APP_A, subject), label).to.equal(expected);
          for (let i = 0; i < ids.length; i++) {
            expect(await f.mirror.statusOf(ids[i]), `${label}: status of ${i}`).to.equal(expectedStatus[i]);
          }
          expect(await modelRecordOf(f.mirror, ids), label).to.equal(expected);
          const d = await digest(f.mirror, APP_A, subject, records);
          const key = set.join(",");
          if (!bySet.has(key)) bySet.set(key, d);
          expect(d, label).to.equal(bySet.get(key));
          sequences++;
        }
        // Replays of the whole set, in two more orders, on top of the last delivery.
        for (const index of [...set, ...[...set].reverse()]) await relayAsExporter(f, messages[index]);
        expect(await digest(f.mirror, APP_A, subject, records), `replays of ${set.join(",")}`).to.equal(bySet.get(set.join(",")));
      }
      expect(sequences).to.equal(1 + 5 + 20 + 60 + 120 + 120);
      // The full set: a revoked, c revoked, b the single VALID one of the top group.
      expect(bySet.get("0,1,2,3,4").split("\n")[0]).to.equal(b.rec.recordId);
      await snap.restore();
    });

    it("random histories — many records, several verifiedAt values, shuffled deliveries with duplicates: same state every time", async function () {
      const f = await loadFixture(deployExport);
      const gateAddr = await f.gate.getAddress();
      const base = await gateRecord(f, await passClaim(f));
      const rand = prng(20261201);
      const pick = (n) => Math.floor(rand() * n);

      for (let round = 0; round < 4; round++) {
        const subject = id(`subject.random.${round}`);
        const records = [];
        const messages = [];
        const count = 5 + pick(4);
        for (let i = 0; i < count; i++) {
          // Few distinct times, so that groups with one verifiedAt occur.
          const rec = {
            ...base, recordId: id(`random ${round}.${i}`), subject, uniquenessKey: id(`random key ${round}.${i}`),
            verifiedAt: 3_000_000n + BigInt(pick(3)), status: RecordStatus.VALID,
          };
          const hash = offchainRecordHash(f.chainId, gateAddr, rec);
          records.push(rec);
          let nonce = 1;
          if (rand() < 0.7) messages.push(encodeRecordMessage(f.mirror, rec, hash, nonce++));
          if (rand() < 0.6) {
            if (rand() < 0.5) messages.push(encodeStatusMessage(f.mirror, rec.recordId, RecordStatus.VALID, nonce++));
            if (rand() < 0.5) messages.push(encodeStatusMessage(f.mirror, rec.recordId, RecordStatus.REVOKED, nonce++));
            else messages.push(encodeRecordMessage(f.mirror, { ...rec, status: RecordStatus.REVOKED }, hash, nonce++));
          }
        }
        const ids = records.map((r) => r.recordId);

        const snap = await takeSnapshot();
        let reference = null;
        for (let shuffle = 0; shuffle < 25; shuffle++) {
          await snap.restore();
          // A shuffled delivery of every message, with some delivered twice.
          const order = messages.map((_, i) => i);
          for (let i = 0; i < messages.length / 3; i++) order.push(pick(messages.length));
          for (let i = order.length - 1; i > 0; i--) {
            const j = pick(i + 1);
            [order[i], order[j]] = [order[j], order[i]];
          }
          for (const index of order) await relayAsExporter(f, messages[index]);
          const label = `round ${round}, order ${order.join(",")}`;
          expect(await f.mirror.recordOf(APP_A, subject), label).to.equal(await modelRecordOf(f.mirror, ids));
          const d = await digest(f.mirror, APP_A, subject, records);
          reference ??= d;
          expect(d, label).to.equal(reference);
        }
        await snap.restore();
      }
    });

    it("KNOWN LIMIT (documented in IPoVMirror.recordOf): two REVOKED records of one L2 block — the answer is order-independent and REVOKED, but may be the earlier of the two", async function () {
      const f = await loadFixture(deployExport);
      const subject = id("subject.limit");
      const claimA = makeClaim({ subject });
      const claimB = makeClaim({ subject, factHash: id("fact.2") });
      const attsA = await signFor(f, claimA);
      const attsB = await signFor(f, claimB);
      const dry = await takeSnapshot();
      const dryA = passedRecordId(f, await (await f.gate.connect(f.consumer).verify(claimA, attsA)).wait());
      await f.gate.connect(f.ownerA).revoke(dryA, "x");
      const dryB = passedRecordId(f, await (await f.gate.connect(f.consumer).verify(claimB, attsB)).wait());
      await dry.restore();
      await inOneBlock([
        (o) => f.gate.connect(f.consumer).verify(claimA, attsA, o),
        (o) => f.gate.connect(f.ownerA).revoke(dryA, "x", o),
        (o) => f.gate.connect(f.consumer).verify(claimB, attsB, o),
        (o) => f.gate.connect(f.ownerA).revoke(dryB, "y", o),
      ]);
      const [recA, recB] = [dryA, dryB];
      expect(await f.gate.recordOf(APP_A, subject)).to.equal(recB);
      expect((await f.gate.getRecord(recA)).status).to.equal(RecordStatus.REVOKED);
      expect((await f.gate.getRecord(recB)).status).to.equal(RecordStatus.REVOKED);
      expect((await f.gate.getRecord(recA)).verifiedAt).to.equal((await f.gate.getRecord(recB)).verifiedAt);
      await f.exporter.exportRecord(recA, f.MIN_RECORD_GAS); // 0
      await f.exporter.exportRecord(recB, f.MIN_RECORD_GAS); // 1

      const lower = BigInt(recA) < BigInt(recB) ? recA : recB;
      const snap = await takeSnapshot();
      for (const order of permutations([0, 0, 1, 1])) {
        await snap.restore();
        const delivered = new Set();
        for (const index of order) {
          if (delivered.has(index)) await f.l1Messenger.forceRelay(index, { gasLimit: RELAY_GAS });
          else await f.relay(index);
          delivered.add(index);
        }
        // Nothing distinguishes the two on L1 (same verifiedAt, both REVOKED): the lower id.
        const got = await f.mirror.recordOf(APP_A, subject);
        expect(got, `order ${order.join(",")}`).to.equal(lower);
        expect(await f.mirror.statusOf(got)).to.equal(RecordStatus.REVOKED);
      }
      await snap.restore();
    });
  });

  // ─── D-20: a revocation reaches L1 only if somebody sends it ───────────────────────────────
  describe("review D-20: finding and sending unsent revocations", function () {
    it("isStatusStale is true exactly while the gate's status differs from the last status sent", async function () {
      const f = await loadFixture(deployExport);
      const recordId = await passClaim(f);
      expect(await f.exporter.isStatusStale(id("no such record"))).to.equal(false);
      expect(await f.exporter.isStatusStale(recordId)).to.equal(false); // never exported: nothing on L1 to be behind

      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
      expect(await f.exporter.isStatusStale(recordId)).to.equal(false);

      await revoke(f, recordId);
      expect(await f.exporter.isStatusStale(recordId)).to.equal(true);
      expect(await f.exporter.lastExportedStatus(recordId)).to.equal(RecordStatus.VALID);

      await f.exporter.connect(f.stranger).exportStatus(recordId, f.MIN_STATUS_GAS);
      expect(await f.exporter.isStatusStale(recordId)).to.equal(false);
      expect(await f.exporter.lastExportedStatus(recordId)).to.equal(RecordStatus.REVOKED);
    });

    it("a full exportRecord clears it too; a record first exported after its revocation is never stale", async function () {
      const f = await loadFixture(deployExport);
      const first = await passClaim(f);
      await f.exporter.exportRecord(first, f.MIN_RECORD_GAS);
      await revoke(f, first);
      expect(await f.exporter.isStatusStale(first)).to.equal(true);
      await f.exporter.connect(f.outsider).exportRecord(first, f.MIN_RECORD_GAS);
      expect(await f.exporter.isStatusStale(first)).to.equal(false);

      const second = await passClaim(f, { subject: id("subject.2"), factHash: id("fact.2") });
      await revoke(f, second);
      expect(await f.exporter.isStatusStale(second)).to.equal(false);
      await f.exporter.exportRecord(second, f.MIN_RECORD_GAS);
      expect(await f.exporter.isStatusStale(second)).to.equal(false);
    });

    it("exportStatus is open to anyone, for any exported record, valid or revoked, any number of times", async function () {
      const f = await loadFixture(deployExport);
      const recordId = await passClaim(f);
      await f.exporter.connect(f.stranger).exportRecord(recordId, f.MIN_RECORD_GAS);
      let nonce = 1n;
      const callers = [f.stranger, f.outsider, f.carrier, f.consumer, f.ownerA, f.admin];
      for (const who of callers) {
        await expect(f.exporter.connect(who).exportStatus(recordId, f.MIN_STATUS_GAS))
          .to.emit(f.exporter, "StatusExported").withArgs(recordId, RecordStatus.VALID, ++nonce, who.address);
      }
      await revoke(f, recordId);
      for (const who of callers) {
        await expect(f.exporter.connect(who).exportStatus(recordId, f.MIN_STATUS_GAS))
          .to.emit(f.exporter, "StatusExported").withArgs(recordId, RecordStatus.REVOKED, ++nonce, who.address);
      }
      expect(await f.exporter.exportCount(recordId)).to.equal(nonce);
      // The only refusal: a record L1 was never told about.
      const other = await passClaim(f, { subject: id("subject.2"), factHash: id("fact.2") });
      await expect(f.exporter.exportStatus(other, f.MIN_STATUS_GAS))
        .to.be.revertedWithCustomError(f.exporter, "RecordNotExported").withArgs(other);
    });

    it("the gate does not call the exporter: a revocation sends nothing by itself", async function () {
      const f = await loadFixture(deployExport);
      const recordId = await passClaim(f);
      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
      const sent = await f.l2Messenger.sentCount();
      const tx = await f.gate.connect(f.ownerA).revoke(recordId, "found wrong");
      const receipt = await tx.wait();
      const exporterAddr = await f.exporter.getAddress();
      const messengerAddr = await f.l2Messenger.getAddress();
      expect(receipt.logs.filter((l) => l.address === exporterAddr || l.address === messengerAddr)).to.have.length(0);
      expect(await f.l2Messenger.sentCount()).to.equal(sent);
      expect(await f.exporter.exportCount(recordId)).to.equal(1);
    });

    it("a keeper finds every unsent revocation from the exporter's events and brings L1 up to date", async function () {
      const f = await loadFixture(deployExport);
      const made = [];
      for (let i = 0; i < 5; i++) {
        made.push(await passClaim(f, { subject: id(`keeper.${i}`), factHash: id(`keeper fact.${i}`) }));
      }
      for (const recordId of made.slice(0, 4)) await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS); // 0..3
      for (const index of [0, 1, 2, 3]) await f.relay(index);
      await revoke(f, made[1]);
      await revoke(f, made[3]);
      await revoke(f, made[4]); // revoked, but never exported: not the keeper's business
      await f.exporter.exportStatus(made[3], f.MIN_STATUS_GAS); // 4: somebody already sent this one

      // The keeper: every record ever exported, filtered by isStatusStale.
      const keeper = f.outsider;
      const exported = [...new Set((await f.exporter.queryFilter(f.exporter.filters.RecordExported())).map((e) => e.args.recordId))];
      expect(exported).to.have.members(made.slice(0, 4));
      const stale = [];
      for (const recordId of exported) if (await f.exporter.isStatusStale(recordId)) stale.push(recordId);
      expect(stale).to.deep.equal([made[1]]);

      // Until it acts, L1 is behind.
      expect(await f.mirror.isValid(made[1])).to.equal(true);
      for (const recordId of stale) await f.exporter.connect(keeper).exportStatus(recordId, f.MIN_STATUS_GAS); // 5
      await f.relay(4);
      await f.relay(5);

      for (const recordId of made.slice(0, 4)) {
        expect(await f.exporter.isStatusStale(recordId)).to.equal(false);
        expect(await f.mirror.statusOf(recordId)).to.equal((await f.gate.getRecord(recordId)).status);
        // Sent and delivered: the mirror has seen the exporter's latest nonce.
        expect(await f.mirror.lastNonce(recordId)).to.equal(await f.exporter.exportCount(recordId));
      }
      expect(await f.mirror.statusOf(made[1])).to.equal(RecordStatus.REVOKED);
      expect(await f.mirror.statusOf(made[3])).to.equal(RecordStatus.REVOKED);
    });
  });

  // ─── The mock messenger behaves like the real one where the mirror depends on it ───────────
  describe("messenger behaviour the mirror relies on (mock brought in line with CrossDomainMessenger)", function () {
    /// Message 0: record. Message 1: its attestor list (2 attestors). Nothing relayed.
    async function recordAndList() {
      const f = await deployExport();
      const recordId = await passClaim(f);
      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
      await f.exporter.exportAttestors(recordId, f.MIN_ATTESTORS_GAS);
      return { ...f, recordId };
    }

    it("uses the real constants and the real baseGas formula", async function () {
      const f = await loadFixture(recordAndList);
      const m = f.l1Messenger;
      expect(await m.RELAY_CONSTANT_OVERHEAD()).to.equal(200_000);
      expect(await m.MIN_GAS_DYNAMIC_OVERHEAD_NUMERATOR()).to.equal(64);
      expect(await m.MIN_GAS_DYNAMIC_OVERHEAD_DENOMINATOR()).to.equal(63);
      expect(await m.MIN_GAS_CALLDATA_OVERHEAD()).to.equal(16);
      expect(await m.RELAY_CALL_OVERHEAD()).to.equal(40_000);
      expect(await m.RELAY_RESERVED_GAS()).to.equal(40_000);
      expect(await m.RELAY_GAS_CHECK_BUFFER()).to.equal(5_000);
      expect(await m.baseGas("0x", 0)).to.equal(285_000);
      expect(await m.baseGas("0x" + "00".repeat(100), 630_000)).to.equal(285_000 + 1_600 + 640_000);
    });

    it("first delivery: a transaction that cannot supply baseGas reverts and marks nothing (the portal's callWithMinGas)", async function () {
      const f = await loadFixture(recordAndList);
      const m = await f.l2Messenger.sentMessage(0);
      const base = await f.l1Messenger.baseGas(m.message, m.minGasLimit);
      await expect(f.l1Messenger.relayMessage(0, { gasLimit: base })).to.be.revertedWith("SafeCall: Not enough gas");
      expect(await f.l1Messenger.finalizedWithdrawals(0)).to.equal(false);
      expect(await f.l1Messenger.failedMessages(0)).to.equal(false);
      expect(await f.l1Messenger.successfulMessages(0)).to.equal(false);
      expect(await f.mirror.isKnown(f.recordId)).to.equal(false);
      // Nothing is lost: the same delivery with enough gas goes through.
      await expect(f.relay(0)).to.emit(f.l1Messenger, "RelayedMessage").withArgs(0);
      expect(await f.mirror.isValid(f.recordId)).to.equal(true);
    });

    it("a failing target does not revert the relay: the message is marked failed", async function () {
      const f = await loadFixture(recordAndList);
      // The list arrives before its record: the mirror reverts with RecordNotMirrored.
      const tx = f.relay(1);
      await expect(tx).to.emit(f.l1Messenger, "FailedRelayedMessage").withArgs(1);
      await expect(tx).to.emit(f.l1Messenger, "WithdrawalFinalized").withArgs(1, true);
      expect(await f.l1Messenger.failedMessages(1)).to.equal(true);
      expect(await f.l1Messenger.successfulMessages(1)).to.equal(false);
      expect(await f.mirror.attestorsKnown(f.recordId)).to.equal(false);
    });

    it("a replay with too little gas marks the message failed and RETURNS (no revert), and changes nothing on the mirror", async function () {
      const f = await loadFixture(recordAndList);
      await f.relay(1); // failed: record not there yet
      await f.relay(0);

      // 300k gas cannot give the target the 1.2M the message asks for (SafeCall.hasMinGas).
      const starved = await f.l1Messenger.connect(f.stranger).relayMessage(1, { gasLimit: 300_000 });
      const receipt = await starved.wait();
      expect(receipt.status).to.equal(1); // the transaction succeeded …
      await expect(starved).to.emit(f.l1Messenger, "FailedRelayedMessage").withArgs(1); // … by recording the failure
      await expect(starved).to.not.emit(f.mirror, "AttestorsMirrored");
      expect(await f.l1Messenger.failedMessages(1)).to.equal(true);
      expect(await f.l1Messenger.successfulMessages(1)).to.equal(false);
      expect(await f.mirror.attestorsKnown(f.recordId)).to.equal(false);

      // Anyone can replay it with enough gas, as often as needed.
      await expect(f.l1Messenger.connect(f.outsider).relayMessage(1, { gasLimit: RELAY_GAS }))
        .to.emit(f.l1Messenger, "RelayedMessage").withArgs(1);
      expect(await f.mirror.attestorsKnown(f.recordId)).to.equal(true);
    });

    it("a successful message can never be relayed again, by anyone — whether it succeeded at once or after a failure", async function () {
      const f = await loadFixture(recordAndList);
      await f.relay(1); // fails
      await f.relay(0); // succeeds at once
      await f.relay(1); // succeeds as a replay
      for (const who of [f.stranger, f.deployer, f.ownerA]) {
        await expect(f.l1Messenger.connect(who).relayMessage(0, { gasLimit: RELAY_GAS }))
          .to.be.revertedWith("CrossDomainMessenger: message cannot be replayed");
        await expect(f.l1Messenger.connect(who).relayMessage(1, { gasLimit: RELAY_GAS }))
          .to.be.revertedWith("CrossDomainMessenger: message has already been relayed");
        await expect(f.l1Messenger.connect(who).relayWithBaseGas(0, { gasLimit: RELAY_GAS }))
          .to.be.revertedWith("OptimismPortal: withdrawal has already been finalized");
      }
    });

    it("unsafe target: a message addressed to the messenger itself is never executed, and is lost", async function () {
      const f = await loadFixture(recordAndList);
      const l1 = await f.l1Messenger.getAddress();
      // Anybody can send such a message from L2; it must not make the L1 messenger call itself.
      const evil = f.l1Messenger.interface.encodeFunctionData("setPaused", [true]);
      await f.l2Messenger.connect(f.stranger).sendMessage(l1, evil, 200_000); // message 2
      const tx = f.relay(2);
      await expect(tx).to.emit(f.l1Messenger, "WithdrawalFinalized").withArgs(2, false);
      await expect(tx).to.not.emit(f.l1Messenger, "RelayedMessage");
      await expect(tx).to.not.emit(f.l1Messenger, "FailedRelayedMessage");
      expect(await f.l1Messenger.paused()).to.equal(false);
      await expect(f.relay(2)).to.be.revertedWith("CrossDomainMessenger: message cannot be replayed");
      // The exporter's only target is the mirror, fixed at setMirror; it is not such an address.
      expect(await f.exporter.mirror()).to.equal(await f.mirror.getAddress());
      expect(await f.exporter.mirror()).to.not.equal(l1);
    });

    it("LIMIT (documented in IPoVMirror): while the L1 messenger is paused a revocation cannot reach L1, and the mirror keeps saying VALID", async function () {
      const f = await loadFixture(deployExport);
      const recordId = await passClaim(f);
      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS); // 0
      await f.relay(0);
      const other = await passClaim(f, { subject: id("subject.2"), factHash: id("fact.2") });
      await f.exporter.exportRecord(other, f.MIN_RECORD_GAS); // 1: sent before the pause, not relayed yet

      // The rollup's guardian pauses the L1 contracts. On L2 life goes on: the record is revoked
      // and the revocation is sent at once.
      await f.l1Messenger.setPaused(true);
      await revoke(f, recordId);
      await f.exporter.exportStatus(recordId, f.MIN_STATUS_GAS); // 2
      expect(await f.exporter.isStatusStale(recordId)).to.equal(false); // sent — but not delivered

      // No relay gets through, whoever tries and however: first deliveries …
      for (const who of [f.stranger, f.ownerA, f.admin, f.deployer]) {
        await expect(f.l1Messenger.connect(who).relayMessage(2, { gasLimit: RELAY_GAS })).to.be.revertedWith("OptimismPortal: paused");
        await expect(f.l1Messenger.connect(who).relayMessage(1, { gasLimit: RELAY_GAS })).to.be.revertedWith("OptimismPortal: paused");
      }
      await expect(f.l1Messenger.relayWithBaseGas(2, { gasLimit: RELAY_GAS })).to.be.revertedWith("OptimismPortal: paused");
      await expect(f.l1Messenger.relayWithExactGas(2, { gasLimit: RELAY_GAS })).to.be.revertedWith("CrossDomainMessenger: paused");
      await expect(f.l1Messenger.relayStrict(2, { gasLimit: RELAY_GAS })).to.be.revertedWith("CrossDomainMessenger: paused");

      // What an L1 consumer sees meanwhile: exactly what it saw before the pause. The mirror
      // has no way to know; only the messenger's own `paused()` tells.
      await time.increase(7 * 24 * 3600);
      expect(await f.gate.isValid(recordId)).to.equal(false);
      expect(await f.mirror.isValid(recordId)).to.equal(true);
      expect(await f.mirror.statusOf(recordId)).to.equal(RecordStatus.VALID);
      expect((await f.mirror.getRecord(recordId)).status).to.equal(RecordStatus.VALID);
      expect(await f.mirror.recordOf(APP_A, id("subject.1"))).to.equal(recordId);
      expect(await f.mirror.lastNonce(recordId)).to.equal(1); // the exporter is at 2
      expect(await f.exporter.exportCount(recordId)).to.equal(2);
      expect(await f.mirror.isKnown(other)).to.equal(false); // new records do not arrive either
      const messengerOfMirror = await ethers.getContractAt("MockCrossDomainMessenger", await f.mirror.MESSENGER());
      expect(await messengerOfMirror.paused()).to.equal(true);

      // A reverted relay marks nothing, so nothing is lost: after the pause both go through.
      expect(await f.l1Messenger.finalizedWithdrawals(2)).to.equal(false);
      expect(await f.l1Messenger.failedMessages(2)).to.equal(false);
      await f.l1Messenger.setPaused(false);
      await expect(f.l1Messenger.connect(f.stranger).relayMessage(2, { gasLimit: RELAY_GAS }))
        .to.emit(f.mirror, "StatusMirrored").withArgs(recordId, RecordStatus.VALID, RecordStatus.REVOKED, 2);
      await f.relay(1);
      expect(await f.mirror.isValid(recordId)).to.equal(false);
      expect(await f.mirror.isValid(other)).to.equal(true);
    });

    it("a failed message cannot be replayed during a pause either", async function () {
      const f = await loadFixture(recordAndList);
      await f.relay(1); // failed
      await f.relay(0);
      await f.l1Messenger.setPaused(true);
      await expect(f.relay(1)).to.be.revertedWith("CrossDomainMessenger: paused");
      expect(await f.mirror.attestorsKnown(f.recordId)).to.equal(false);
      await f.l1Messenger.setPaused(false);
      await f.relay(1);
      expect(await f.mirror.attestorsKnown(f.recordId)).to.equal(true);
    });
  });

  // ─── Interfaces are complete ────────────────────────────────────────────────────────────────
  describe("interfaces declare everything the contracts expose", function () {
    for (const [contractName, interfaceName] of [["PoVExporter", "IPoVExporter"], ["PoVMirror", "IPoVMirror"]]) {
      it(`${interfaceName} has every external function, event and custom error of ${contractName}, and nothing else`, async function () {
        const lines = async (name) => {
          const { abi } = await artifacts.readArtifact(name);
          return new ethers.Interface(abi.filter((x) => x.type !== "constructor")).format(true).sort();
        };
        const contract = await lines(contractName);
        const iface = await lines(interfaceName);
        expect(contract.length).to.be.greaterThan(15);
        expect(contract).to.deep.equal(iface);
      });
    }

    it("the new view is part of IPoVExporter", async function () {
      const { abi } = await artifacts.readArtifact("IPoVExporter");
      const i = new ethers.Interface(abi);
      expect(i.getFunction("isStatusStale").format("full")).to.equal(
        "function isStatusStale(bytes32 recordId) view returns (bool)"
      );
    });
  });

  // ─── Attacks of the review that did NOT work (kept as they were) ───────────────────────────
  describe("attempted in the review, not broken", function () {
    it("a relay that runs out of gas inside the mirror leaves no partial state and the message is replayable to the full result", async function () {
      const f = await loadFixture(deployExport);
      const recordId = await passClaim(f);
      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
      const m = await f.l2Messenger.sentMessage(0);
      // Starve the target: far less than receiveRecord needs.
      const tx = await f.l1Messenger.relayCrafted(m.sender, m.target, m.message, { gasLimit: 150_000 }).catch((e) => e);
      expect(tx).to.be.instanceOf(Error);
      expect(await f.mirror.isKnown(recordId)).to.equal(false);
      expect(await f.mirror.claimedBy((await f.gate.getRecord(recordId)).uniquenessKey)).to.equal(ethers.ZeroHash);
      await f.relay(0);
      expect(await f.mirror.isValid(recordId)).to.equal(true);
    });

    it("exporter nonces cannot be used to resurrect a revoked record: any number of later VALID-looking exports keeps it REVOKED on L1", async function () {
      const f = await loadFixture(deployExport);
      const recordId = await passClaim(f);
      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS); // 0: VALID, nonce 1
      await f.exporter.exportStatus(recordId, f.MIN_RECORD_GAS); // 1: VALID, nonce 2
      await f.gate.connect(f.ownerA).revoke(recordId, "x");
      await f.exporter.exportStatus(recordId, f.MIN_RECORD_GAS); // 2: REVOKED, nonce 3
      // Revocation first, then every older message, including a crafted replay of each.
      for (const i of [2, 1, 0]) await f.relay(i);
      for (const i of [0, 1, 2]) await f.l1Messenger.forceRelay(i);
      expect(await f.mirror.statusOf(recordId)).to.equal(RecordStatus.REVOKED);
      expect(await f.mirror.isValid(recordId)).to.equal(false);
    });

    it("a record with 16 attestors: the mirror's out-of-gas point for the list is far above what a starved replay can reach", async function () {
      const f = await loadFixture(deployExport);
      const { recordId } = await passClaimWithAttestors(f, 16);
      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
      await f.exporter.exportAttestors(recordId, f.MIN_ATTESTORS_GAS);
      await f.relay(0);
      // First delivery always carries baseGas, so the target always gets its minGasLimit.
      await expect(f.l1Messenger.relayWithBaseGas(1, { gasLimit: RELAY_GAS })).to.emit(f.l1Messenger, "RelayedMessage").withArgs(1);
      expect(await f.l1Messenger.lastRelayGasGiven()).to.be.greaterThanOrEqual(f.MIN_ATTESTORS_GAS);
      expect((await f.mirror.getRecordAttestors(recordId))[0]).to.have.length(16);
    });
  });
});
