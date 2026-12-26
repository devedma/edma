// Randomised stateful test of market orders (fixed seeds): every run interleaves create, fund,
// allocate, accept, revoke, freeze, settle (with the right approvers and, sometimes, the wrong
// ones; a frozen milestone, sometimes, by the order's arbiter or by another organisation),
// amendMilestones (term changes: increase, decrease, frozen entries, allocations, over-allocation,
// missing top-up reference), cancelMilestone, cancelOrder, removing and re-admitting
// sub-suppliers, pausing TradeSettlement, and changes of the market fee codes in the fee router. The test keeps its own
// model of every order, milestone and allocation and computes every payout itself (CentMath
// re-implemented here). After EVERY step it checks against the chain:
//   M-1  Σ live allocations == allocatedLive ≤ amount − CentMath.fee(amount, release rate) (PENDING)
//   M-2  one lock per milestone of a funded order, of the milestone's amount; LOCKED iff PENDING,
//        RELEASED iff SETTLED, RECLAIMED iff CANCELLED or REPLACED
//   M-3/M-5  a sub-supplier's balance changes only in settle of a milestone, by exactly the nets of
//        its ACCEPTED allocations there (never for PENDING or CANCELLED milestones)
//   M-4  conservation of every settlement: amount = release fee + Σ transfer fees + Σ nets + main net
//   M-6  allocation statuses (stored and derived) equal the model's (accepted leaves only by
//        settle, consent/dispute revocation or cancellation)
//   M-7  totalValue == Σ amounts of the milestones not REPLACED
//   M-8  a frozen milestone settles only with one attestation of the order's arbiter organisation
//   M-9  advance milestones not REPLACED ≤ 30% of the total (after every amendment too)
//   M-10 fee terms of a funded order never change
//   M-11 a settled milestone, its receipt and its PAID allocations never change
//   M-12 every amount of a market order stored or moved is a multiple of 10^4 (and so is every
//        balance, since only market orders run here)
//   EDSD balanceOf ≥ lockedOf for every holder; totalLocked == Σ LOCKED locks ==
//        lockedByController(TradeSettlement); totalSupply == Σ balances of every holder.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const m = require("../helpers/market");

const {
  id, u, Outcome, OrderStatus, MilestoneStatus, LockState,
  SCHEMA_MARKET, SCHEMA_ADVANCE, SCHEMA_DISPUTE, ORG_INSPECTOR, ORG_INSPECTOR2, ORG_ARBITER, ROLE_CLIENT, ROLE_INDEPENDENT, ROLE_ARBITER,
  FEE_TRANSFER, FEE_MARKET_RELEASE, AllocationStatus: AS, RevokeReason: RR,
  marketFixture, marketEvidence, settleWith, subjectOf, centFee, centSplit, CENT,
} = m;

const floorCent = (x) => (x / CENT) * CENT;
const trancheCap = (base) => (base <= u(1_000_000) ? u(5_000) : base <= u(5_000_000) ? u(25_000) : u(50_000));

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

describe("Marketplace / stateful: market orders under every interleaving (fixed seeds)", function () {
  this.timeout(600_000);

  async function run(seed, steps) {
    const f = await loadFixture(marketFixture);
    const s = f.settlement;
    await (await s.connect(f.admin).setArbitrationSchema(SCHEMA_DISPUTE)).wait();
    const edsd = f.edsd;
    const sAddr = await s.getAddress();
    const rnd = prng(seed);
    const int = (n) => Math.floor(rnd() * n);
    const pick = (arr) => arr[int(arr.length)];
    const subs = f.subs.slice(0, 6);
    const removed = new Set();
    let paused = false;
    let n = 0;
    const counts = {};
    const bump = (k) => (counts[k] = (counts[k] ?? 0) + 1);

    // Model.
    const orders = []; // { id, status, total, rate, capBps, tBps, tCapBps, feesCharged, tCharged, ms: [{ id, amount, indep, status, frozen, allocs: [{sub, amount, status}] }] }
    const expected = {}; // address → balance the model expects
    const credit = (a, x) => (expected[a] = (expected[a] ?? 0n) + x);
    const holders = () => [f.supplier.address, f.treasury.address, f.burnReserve.address, ...subs];
    const settledSnap = new Map();

    const ok = async (p) => { await (await p).wait(); };
    const fails = async (p) => {
      try { await (await p).wait(); } catch (e) { return e; }
      throw new Error("expected a revert");
    };

    async function check(label) {
      // EDSD invariants and the model's balances.
      let supply = 0n;
      let locked = 0n;
      for (const h of holders()) {
        const bal = await edsd.balanceOf(h);
        const lk = await edsd.lockedOf(h);
        expect(bal >= lk, `${label}: balanceOf ≥ lockedOf ${h}`).to.equal(true);
        expect(bal, `${label}: balance of ${h}`).to.equal((expected[h] ?? 0n));
        expect(bal % CENT, `${label}: M-12 balance ${h}`).to.equal(0n);
        supply += bal;
      }
      expect(await edsd.totalSupply(), `${label}: totalSupply`).to.equal(supply);
      for (const o of orders) {
        const chain = await s.getOrder(o.id);
        expect(Number(chain.status), `${label}: order status`).to.equal(o.status);
        const kept = o.ms.filter((x) => x.status !== MilestoneStatus.REPLACED);
        expect(chain.totalValue, `${label}: M-7`).to.equal(kept.reduce((x, y) => x + y.amount, 0n));
        expect(Number(chain.milestoneCount), `${label}: entries`).to.equal(o.ms.length);
        // M-9
        const advance = kept.filter((x) => x.indep === ethers.ZeroHash).reduce((x, y) => x + y.amount, 0n);
        expect(advance <= (3000n * o.total) / 10_000n, `${label}: M-9`).to.equal(true);
        expect(chain.feesCharged % CENT).to.equal(0n);
        const mo = await s.getMarketOrder(o.id);
        if (o.status !== OrderStatus.CREATED && o.funded) {
          expect([Number(mo.transferFeeBps), Number(mo.transferFeeCapBps)], `${label}: M-10`).to.deep.equal([o.tBps, o.tCapBps]);
          expect(await s.feeTermsOf(o.id), `${label}: M-10 release`).to.deep.equal([true, BigInt(o.rate), BigInt(o.capBps)]);
        }
        expect(mo.transferFeesCharged, `${label}: transfer fees charged`).to.equal(o.tCharged);
        expect(chain.feesCharged, `${label}: release fees charged`).to.equal(o.feesCharged);
        for (const ms of o.ms) {
          const cm = await s.getMilestone(o.id, ms.id);
          expect(Number(cm.status), `${label}: milestone status`).to.equal(ms.status);
          expect(cm.frozen).to.equal(ms.frozen);
          expect(cm.amount % CENT, `${label}: M-12 amount`).to.equal(0n);
          // M-2
          if (o.funded) {
            const lock = await edsd.getLock(sAddr, subjectOf(o.id, ms.id));
            expect(lock.amount, `${label}: M-2 amount`).to.equal(ms.amount);
            const want = {
              [MilestoneStatus.PENDING]: LockState.LOCKED, [MilestoneStatus.SETTLED]: LockState.RELEASED,
              [MilestoneStatus.CANCELLED]: LockState.RECLAIMED, [MilestoneStatus.REPLACED]: LockState.RECLAIMED,
            }[ms.status];
            expect(Number(lock.state), `${label}: M-2 state`).to.equal(want);
            if (ms.status === MilestoneStatus.PENDING) locked += ms.amount;
          }
          // M-1, M-6
          const list = await s.getAllocations(o.id, ms.id);
          expect(list.length).to.equal(ms.allocs.length);
          let live = 0n;
          for (let i = 0; i < list.length; i++) {
            const a = ms.allocs[i];
            let want = a.status;
            if (want === AS.OFFERED || want === AS.ACCEPTED) {
              if (ms.status === MilestoneStatus.SETTLED) want = want === AS.ACCEPTED ? AS.PAID : AS.LAPSED;
              if (ms.status === MilestoneStatus.CANCELLED || ms.status === MilestoneStatus.REPLACED) want = AS.VOID;
              else if (ms.status === MilestoneStatus.PENDING) live += a.amount;
            }
            expect([list[i].subSupplier, Number(list[i].status), list[i].amount], `${label}: M-6 allocation ${i}`).to.deep.equal([a.sub, want, a.amount]);
            expect(list[i].amount % CENT).to.equal(0n);
          }
          const mm = await s.getMarketMilestone(o.id, ms.id);
          expect(mm.transferFee % CENT, `${label}: M-12 transfer fee`).to.equal(0n);
          if (ms.status === MilestoneStatus.PENDING) {
            expect(mm.allocatedLive, `${label}: M-1 live`).to.equal(live);
            expect(live <= ms.amount - centFee(ms.amount, o.rate ?? 0), `${label}: M-1 capacity`).to.equal(true);
          }
          // M-11
          if (ms.status === MilestoneStatus.SETTLED) {
            const snap = JSON.stringify([cm, await s.getReceipt(cm.receiptId), list, mm].map((x) => x.toString()));
            const key = o.id + ms.id;
            if (settledSnap.has(key)) expect(snap, `${label}: M-11`).to.equal(settledSnap.get(key));
            else settledSnap.set(key, snap);
          }
        }
      }
      expect(await edsd.totalLocked(), `${label}: totalLocked`).to.equal(locked);
      expect(await edsd.lockedByController(sAddr), `${label}: lockedByController`).to.equal(locked);
    }

    async function create() {
      const oid = id(`stateful:${seed}:${n++}`);
      const k = 1 + int(4);
      const ms = [];
      let total = 0n;
      for (let i = 0; i < k; i++) {
        const amount = BigInt(1 + int(200_000)) * CENT * BigInt(1 + int(100)); // whole cents
        ms.push({ id: id(`${oid}:m${i}`), amount, indep: pick([ORG_INSPECTOR, ORG_INSPECTOR2]), status: MilestoneStatus.PENDING, frozen: false, allocs: [] });
        total += amount;
      }
      // sometimes make the first one an advance within the 30% cap
      if (k > 1 && rnd() < 0.4) {
        // a ≤ 30% of (a + others) ⇔ a ≤ 3/7 of the others; 3/10 of them is safely below
        const others = total - ms[0].amount;
        const a = floorCent((others * 3n) / 10n);
        if (a > 0n) {
          ms[0].indep = ethers.ZeroHash;
          total = others + a;
          ms[0].amount = a;
        }
      }
      const input = ms.map((x) => ({ milestoneId: x.id, amount: x.amount, schemaId: x.indep === ethers.ZeroHash ? SCHEMA_ADVANCE : SCHEMA_MARKET, independentOrg: x.indep }));
      const arbiter = rnd() < 0.8 ? ORG_ARBITER : ethers.ZeroHash; // some orders name no arbiter
      const p = m.createMarket(f, oid, { milestones: input, totalValue: total, arbiterOrg: arbiter });
      if (paused) { await fails(p); return; }
      await ok(p);
      orders.push({ id: oid, status: OrderStatus.CREATED, total, ms, funded: false, feesCharged: 0n, tCharged: 0n, arbiter });
      bump("create");
    }

    async function fund(o) {
      const [rate, capBps] = await f.feeRouter.feeTerms(m.CORRIDOR, FEE_MARKET_RELEASE);
      const [tBps, tCapBps] = await f.feeRouter.feeTerms(m.CORRIDOR, FEE_TRANSFER);
      const wrong = rnd() < 0.1;
      const p = m.fundMarket(f, o.id, { releaseBps: Number(rate) + (wrong ? 1 : 0), transferBps: Number(tBps) });
      if (paused || wrong || o.status !== OrderStatus.CREATED) { await fails(p); return; }
      await ok(p);
      Object.assign(o, { status: OrderStatus.FUNDED, funded: true, rate: Number(rate), capBps: Number(capBps), tBps: Number(tBps), tCapBps: Number(tCapBps) });
      for (const ms of o.ms) { ms.cap = trancheCap(ms.amount); credit(f.supplier.address, ms.amount); }
      bump("fund");
    }

    async function allocateStep(o, ms) {
      const sub = pick(subs);
      const capacity = ms.amount - centFee(ms.amount, o.rate ?? 0) - ms.allocs.filter((a) => a.status === AS.OFFERED || a.status === AS.ACCEPTED).reduce((x, a) => x + a.amount, 0n);
      let amount = rnd() < 0.15 ? capacity + CENT : floorCent((capacity * BigInt(1 + int(60))) / 100n);
      if (amount === 0n) amount = CENT;
      const accepted = rnd() < 0.5;
      const p = m.allocate(f, o.id, ms.id, sub, amount, accepted);
      const dup = ms.allocs.some((a) => a.sub === sub && (a.status === AS.OFFERED || a.status === AS.ACCEPTED));
      const can = !paused && o.status === OrderStatus.FUNDED && ms.status === MilestoneStatus.PENDING && !removed.has(sub)
        && !dup && amount <= capacity && ms.allocs.length < 16;
      if (!can) { await fails(p); return; }
      await ok(p);
      ms.allocs.push({ sub, amount, status: accepted ? AS.ACCEPTED : AS.OFFERED });
      bump("allocate");
    }

    async function acceptStep(o, ms) {
      if (ms.allocs.length === 0) return;
      const i = int(ms.allocs.length);
      const a = ms.allocs[i];
      const p = s.connect(f.operator).acceptAllocation(o.id, ms.id, i, id(`accept:${n++}`));
      if (paused || ms.status !== MilestoneStatus.PENDING || a.status !== AS.OFFERED) { await fails(p); return; }
      await ok(p);
      a.status = AS.ACCEPTED;
      bump("accept");
    }

    async function revokeStep(o, ms) {
      if (ms.allocs.length === 0) return;
      const i = int(ms.allocs.length);
      const a = ms.allocs[i];
      const reason = pick([RR.OFFER_WITHDRAWN, RR.SUB_SUPPLIER_CONSENT, RR.DISPUTE_DECISION]);
      const p = s.connect(f.operator).revokeAllocation(o.id, ms.id, i, reason, id(`revoke:${n++}`));
      const can = ms.status === MilestoneStatus.PENDING && (a.status === AS.OFFERED || (a.status === AS.ACCEPTED && reason !== RR.OFFER_WITHDRAWN));
      if (!can) { await fails(p); return; }
      await ok(p);
      a.status = AS.REVOKED;
      bump("revoke");
    }

    async function freezeStep(o, ms) {
      const v = !ms.frozen;
      const p = s.connect(f.operator).setFrozen(o.id, ms.id, v, "stateful");
      if ((o.status !== OrderStatus.CREATED && o.status !== OrderStatus.FUNDED) || ms.status !== MilestoneStatus.PENDING) { await fails(p); return; }
      await ok(p);
      ms.frozen = v;
      bump("freeze");
    }

    function closeIfDone(o) {
      if (o.ms.some((x) => x.status === MilestoneStatus.PENDING)) return;
      o.status = o.ms.some((x) => x.status === MilestoneStatus.SETTLED) ? OrderStatus.COMPLETED : OrderStatus.CANCELLED;
    }

    async function settleStep(o, ms) {
      const wrongApprovers = rnd() < 0.15;
      // The arbiter path: tried mostly on frozen milestones, sometimes on others (refused), and
      // sometimes by the client instead of the arbiter (refused).
      const viaArbiter = rnd() < (ms.frozen ? 0.8 : 0.05);
      // (the client in the arbiter's seat; only on frozen milestones, where the outcome is the frozen rejection)
      const wrongArbiter = viaArbiter && ms.frozen && rnd() < 0.15;
      let signers = ms.indep === ethers.ZeroHash
        ? (wrongApprovers ? [[f.keys.client2, ROLE_CLIENT]] : [[f.keys.client, ROLE_CLIENT]])
        : [[wrongApprovers ? f.keys.client2 : f.keys.client, ROLE_CLIENT], [ms.indep === ORG_INSPECTOR ? f.keys.inspector : f.keys.inspector2, ROLE_INDEPENDENT]];
      if (viaArbiter) signers = [[wrongArbiter ? f.keys.client : f.keys.arbiter, wrongArbiter ? ROLE_CLIENT : ROLE_ARBITER]];
      const evOpts = viaArbiter ? { signers, schemaId: SCHEMA_DISPUTE } : { signers };
      if (o.status === OrderStatus.CANCELLED || ms.status !== MilestoneStatus.PENDING || paused) {
        if (o.status === OrderStatus.NONE) return;
        const ev = await marketEvidence(f, o.id, ms.id, evOpts);
        await fails(settleWith(f, o.id, ms.id, ev));
        return;
      }
      const ev = await marketEvidence(f, o.id, ms.id, evOpts);
      const before = {};
      for (const h of holders()) before[h] = await edsd.balanceOf(h);
      const tx = await settleWith(f, o.id, ms.id, ev);
      const rc = await tx.wait();
      const rejected = rc.logs.find((l) => l.fragment?.name === "SettlementRejected");
      const blocked = ms.allocs.some((a) => a.status === AS.ACCEPTED && removed.has(a.sub));
      let reason = null;
      const arbiterPath = ms.frozen && viaArbiter && !wrongArbiter && o.arbiter !== ethers.ZeroHash;
      if (o.status !== OrderStatus.FUNDED) reason = "E_ORDER_NOT_FUNDED";
      else if (ms.frozen && !arbiterPath) reason = "E_MILESTONE_FROZEN";
      else if (!ms.frozen && (viaArbiter || wrongApprovers)) reason = "E_APPROVER_MISMATCH";
      else if (blocked) reason = "E_SUBSUPPLIER_NOT_PARTICIPANT";
      if (reason) {
        expect(rejected?.args.reason, "rejection reason").to.equal(reason);
        for (const h of holders()) expect(await edsd.balanceOf(h)).to.equal(before[h]); // M-5
        bump("rejected:" + reason);
        return;
      }
      expect(rejected, "settled").to.equal(undefined);
      // The model's payout (M-3, M-4).
      const gross = ms.amount;
      let fee = centFee(gross, o.rate);
      const roomRel = floorCent(((o.total * BigInt(o.capBps)) / 10_000n) > o.feesCharged ? ((o.total * BigInt(o.capBps)) / 10_000n) - o.feesCharged : 0n);
      if (fee > roomRel) fee = roomRel;
      if (fee > floorCent(ms.cap)) fee = floorCent(ms.cap);
      let [tr, bu] = centSplit(fee);
      const capT = (o.total * BigInt(o.tCapBps)) / 10_000n;
      let room = capT > o.tCharged ? capT - o.tCharged : 0n;
      let sumTf = 0n;
      let sumNet = 0n;
      for (const a of ms.allocs) {
        if (a.status !== AS.ACCEPTED) continue;
        let tf = centFee(a.amount, o.tBps);
        if (tf > floorCent(room)) tf = floorCent(room);
        room -= tf;
        const [t, b] = centSplit(tf);
        tr += t; bu += b;
        sumTf += tf;
        sumNet += a.amount - tf;
        credit(a.sub, a.amount - tf);
      }
      const mainNet = gross - fee - ms.allocs.filter((a) => a.status === AS.ACCEPTED).reduce((x, a) => x + a.amount, 0n);
      expect(gross, "M-4").to.equal(fee + sumTf + sumNet + mainNet);
      expect(mainNet >= 0n).to.equal(true);
      credit(f.treasury.address, tr);
      credit(f.burnReserve.address, bu);
      // the main supplier's balance does not change (its lock just becomes free, minus payouts)
      credit(f.supplier.address, -(gross - mainNet));
      o.feesCharged += fee;
      o.tCharged += sumTf;
      ms.status = MilestoneStatus.SETTLED;
      const settled = rc.logs.find((l) => l.fragment?.name === "MilestoneSettled");
      expect(settled.args.netToSupplier, "main net").to.equal(mainNet);
      expect(settled.args.fee, "release fee").to.equal(fee);
      closeIfDone(o);
      bump(arbiterPath ? "settle:arbiter" : "settle");
    }

    async function amendStep(o) {
      const k = 1 + int(3);
      const pending = o.ms.filter((x) => x.status === MilestoneStatus.PENDING);
      const oldRemaining = pending.reduce((x, y) => x + y.amount, 0n);
      const entries = [];
      let overAllocated = false;
      for (let i = 0; i < k; i++) {
        const amount = BigInt(1 + int(200_000)) * CENT * BigInt(1 + int(100));
        const indep = rnd() < 0.15 ? ethers.ZeroHash : pick([ORG_INSPECTOR, ORG_INSPECTOR2]);
        const frozen = rnd() < 0.25;
        const allocs = [];
        const capacity = amount - centFee(amount, o.rate ?? 0);
        let used = 0n;
        const pool = subs.filter((x) => !removed.has(x));
        for (let j = 0; j < int(3) && pool.length; j++) {
          const sub = pool.splice(int(pool.length), 1)[0];
          let a = floorCent(((capacity - used) * BigInt(1 + int(50))) / 100n);
          if (rnd() < 0.08) { a = capacity - used + CENT; overAllocated = true; }
          if (a === 0n) continue;
          used += a;
          allocs.push({ sub, amount: a, status: AS.ACCEPTED });
        }
        entries.push({ id: id(`${o.id}:a${n++}`), amount, indep, status: MilestoneStatus.PENDING, frozen, allocs, cap: trancheCap(amount) });
      }
      const newRemaining = entries.reduce((x, y) => x + y.amount, 0n);
      const giveTopUp = newRemaining > oldRemaining ? rnd() < 0.85 : rnd() < 0.2;
      const input = entries.map((x) => ({
        milestoneId: x.id, amount: x.amount, schemaId: x.indep === ethers.ZeroHash ? SCHEMA_ADVANCE : SCHEMA_MARKET, independentOrg: x.indep,
        frozen: x.frozen, allocations: x.allocs.map((a) => ({ subSupplier: a.sub, amount: a.amount })),
      }));
      const amendRef = id(`amend:${n++}`);
      const p = s.connect(f.operator).amendMilestones(o.id, input, amendRef, giveTopUp ? id(`topup:${n++}`) : ethers.ZeroHash);
      const kept = o.ms.filter((x) => x.status === MilestoneStatus.SETTLED || x.status === MilestoneStatus.CANCELLED);
      const total = o.total - oldRemaining + newRemaining;
      const advance = [...kept, ...entries].filter((x) => x.indep === ethers.ZeroHash).reduce((x, y) => x + y.amount, 0n);
      const can = !paused && o.status === OrderStatus.FUNDED && !overAllocated
        && (newRemaining <= oldRemaining || giveTopUp) && advance <= (3000n * total) / 10_000n
        && o.ms.length + k <= 128 && kept.length + k <= 64;
      if (!can) { await fails(p); bump("amend:refused"); return; }
      await ok(p);
      for (const x of pending) { x.status = MilestoneStatus.REPLACED; credit(f.supplier.address, -x.amount); }
      for (const x of entries) { o.ms.push(x); credit(f.supplier.address, x.amount); }
      o.total = total;
      bump("amend");
    }

    async function cancelMilestoneStep(o, ms) {
      const p = s.connect(f.operator).cancelMilestone(o.id, ms.id, id(`refund:${n++}`));
      if (o.status !== OrderStatus.FUNDED || ms.status !== MilestoneStatus.PENDING) { await fails(p); return; }
      await ok(p);
      ms.status = MilestoneStatus.CANCELLED;
      credit(f.supplier.address, -ms.amount);
      closeIfDone(o);
      bump("cancelMilestone");
    }

    async function cancelOrderStep(o) {
      const p = s.connect(f.operator).cancelOrder(o.id, id(`refund:${n++}`));
      if (o.status !== OrderStatus.CREATED && o.status !== OrderStatus.FUNDED) { await fails(p); return; }
      await ok(p);
      if (o.status === OrderStatus.FUNDED) {
        for (const ms of o.ms) if (ms.status === MilestoneStatus.PENDING) { ms.status = MilestoneStatus.CANCELLED; credit(f.supplier.address, -ms.amount); }
      }
      o.status = OrderStatus.CANCELLED;
      bump("cancelOrder");
    }

    await check("start");
    for (let step = 0; step < steps; step++) {
      const r = rnd();
      // Mostly act on open orders (funded first), sometimes on any order, to also hit the refusals.
      const funded = orders.filter((x) => x.status === OrderStatus.FUNDED);
      const created = orders.filter((x) => x.status === OrderStatus.CREATED);
      const o = orders.length === 0 ? null : rnd() < 0.85 && funded.length ? pick(funded) : pick(orders);
      const pendingMs = o ? o.ms.filter((x) => x.status === MilestoneStatus.PENDING) : [];
      const ms = o ? (pendingMs.length && rnd() < 0.85 ? pick(pendingMs) : pick(o.ms)) : null;
      if (paused && rnd() < 0.7) {
        await ok(s.connect(f.admin).unpause());
        paused = false;
        bump("unpause");
      } else if (!o || r < 0.07 || (funded.length === 0 && created.length === 0)) await create();
      else if (r < 0.15) await fund(created.length && rnd() < 0.9 ? pick(created) : o);
      else if (r < 0.40) await allocateStep(o, ms);
      else if (r < 0.50) await acceptStep(o, ms);
      else if (r < 0.57) await revokeStep(o, ms);
      else if (r < 0.61) await freezeStep(o, ms);
      else if (r < 0.80) await settleStep(o, ms);
      else if (r < 0.83) await cancelMilestoneStep(o, ms);
      else if (r < 0.85) await cancelOrderStep(o);
      else if (r < 0.90) {
        const sub = pick(subs);
        if (removed.has(sub)) { await ok(edsd.connect(f.admin).admitParticipant(sub)); removed.delete(sub); }
        else { await ok(edsd.connect(f.admin).removeParticipant(sub)); removed.add(sub); }
        bump("participant");
      } else if (r < 0.92) {
        if (!paused) { await ok(s.connect(f.guardian).pause()); paused = true; bump("pause"); }
      } else if (r >= 0.955) {
        await amendStep(o);
      } else {
        // fee admin: new terms reach only orders funded later
        if (rnd() < 0.5) await ok(f.feeRouter.connect(f.admin).setGlobalFee(FEE_TRANSFER, pick([0, 50, 100, 250]), pick([1, 100, 1000])));
        else await ok(f.feeRouter.connect(f.admin).setGlobalFee(FEE_MARKET_RELEASE, pick([0, 0, 50]), pick([1, 150])));
        bump("feeChange");
      }
      await check(`seed ${seed} step ${step}`);
    }
    return counts;
  }

  for (const seed of [20261208, 7]) {
    it(`seed ${seed}: 300 random steps, invariants after each`, async function () {
      const counts = await run(seed, 300);
      console.log(`        seed ${seed}: ${JSON.stringify(counts)}`);
      // the run must have exercised the paths it checks
      expect(counts.settle ?? 0).to.be.greaterThan(10);
      expect(counts.allocate ?? 0).to.be.greaterThan(10);
      expect(counts.accept ?? 0).to.be.greaterThan(0);
      expect(counts.revoke ?? 0).to.be.greaterThan(0);
      expect(counts["rejected:E_APPROVER_MISMATCH"] ?? 0).to.be.greaterThan(0);
      expect(counts.amend ?? 0, "amendments").to.be.greaterThan(0);
      expect(counts["settle:arbiter"] ?? 0, "arbiter settlements").to.be.greaterThan(0);
    });
  }
});
