// Adversarial review, money contracts — randomized stateful test across TradeSettlement, EDSD,
// FeeRouter and the gate. Beyond the main suite's sequence test it interleaves: pauses of each of
// the three contracts, fee-rate changes, fee-recipient rotation, redemptions (request / settle /
// reject) and transfers. After EVERY step it checks the EDSD invariants and, per funded order,
//   still locked + net to supplier + fees + reclaimed == funded.
// These tests pass while the invariants HOLD (they are the "could not break" evidence).
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const h = require("../../test/helpers/fixture");
const { id, OrderStatus, MilestoneStatus, LockState } = h;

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

describe("Stateful / funded orders under every interleaving of settle, cancel, pause, fee change and redemption", function () {
  const SCHEMAS = [h.SCHEMA_ON_BOARD, h.SCHEMA_CUSTOMS, h.SCHEMA_ARRIVAL_QA];

  async function run(seed, nOrders, nSteps) {
    const f = await loadFixture(h.deployFixture);
    const rnd = prng(seed);
    const int = (n) => Math.floor(rnd() * n);
    const pick = (arr) => arr[int(arr.length)];
    const edsd = f.edsd;
    const edsdAddr = await edsd.getAddress();
    await edsd.connect(f.admin).grantRole(await edsd.REDEEMER_ROLE(), f.admin.address);
    const FEE = await f.feeRouter.FEE_MILESTONE();

    const suppliers = [f.supplier, f.supplier2, f.recipient];
    const sinks = [f.stranger, f.attacker];
    const treasuries = [f.treasury, f.appBOwner];
    const burnWallets = [f.burnReserve, f.foreignCarrier];
    const holders = [...suppliers, ...sinks, ...treasuries, ...burnWallets].map((x) => x.address);
    let treasury = f.treasury, burnWallet = f.burnReserve;
    const paused = { ts: false, edsd: false, gate: false };
    const anyPaused = () => paused.ts || paused.edsd || paused.gate;
    const pendingRedemptions = new Map(); // id -> amount
    let minted = 0n, redeemed = 0n, reclaimedAll = 0n;
    const counts = { fund: 0, settle: 0, settleBlocked: 0, cancelMilestone: 0, cancelOrder: 0, pause: 0, fee: 0,
      redeemReq: 0, redeemSettle: 0, redeemReject: 0, transfer: 0, cancelWhilePaused: 0, rejectWhilePaused: 0 };

    const orders = [];
    for (let i = 0; i < nOrders; i++) {
      const orderId = id(`ST-${seed}-${i}`);
      const count = 1 + int(6);
      let left = 10000;
      const milestones = [];
      for (let j = 0; j < count; j++) {
        const remaining = count - j - 1;
        const w = j === count - 1 ? left : 1 + int(left - remaining);
        left -= w;
        milestones.push({ milestoneId: id(`M${j}`), weightBps: w, schemaId: pick(SCHEMAS) });
      }
      // From dust-sized to very large orders, never round.
      const scale = pick([1n, 1_000n, 1_000_000n, 1_000_000_000_000n]);
      const totalValue = BigInt(20_000 + int(9_000_000)) * scale + BigInt(int(997));
      const supplier = pick(suppliers);
      await h.createOrder(f, orderId, { supplier: supplier.address, totalValue, milestones });
      orders.push({ orderId, totalValue, supplier, milestones, funded: false, net: 0n, fees: 0n, reclaimed: 0n });
    }

    async function check(label) {
      // EDSD: balance >= locked for everyone; supply is fully accounted for.
      let sum = 0n;
      for (const a of holders) {
        const bal = await edsd.balanceOf(a);
        expect(bal >= (await edsd.lockedOf(a)), `${label}: balance >= locked`).to.equal(true);
        sum += bal;
      }
      const escrow = await edsd.balanceOf(edsdAddr);
      let pendingModel = 0n;
      for (const v of pendingRedemptions.values()) pendingModel += v;
      expect(escrow, `${label}: escrow == pendingRedemptions`).to.equal(await edsd.pendingRedemptions());
      expect(escrow, `${label}: escrow == model`).to.equal(pendingModel);
      expect(await edsd.lockedOf(edsdAddr)).to.equal(0n);
      const supply = await edsd.totalSupply();
      expect(supply, `${label}: supply == sum of balances + escrow`).to.equal(sum + escrow);
      expect(await edsd.balanceOf(await f.settlement.getAddress())).to.equal(0n);

      // totalLocked == sum of LOCKED locks <= supply; per order conservation.
      let lockedAll = 0n;
      const lockedBy = {};
      for (const o of orders) {
        const ord = await f.settlement.getOrder(o.orderId);
        let still = 0n, pendingCount = 0n;
        for (const m of o.milestones) {
          const lock = await edsd.getLock(h.subjectOf(o.orderId, m.milestoneId));
          const ms = await f.settlement.getMilestone(o.orderId, m.milestoneId);
          const st = Number(lock.state);
          if (!o.funded) expect(st, `${label}: unfunded order has no lock`).to.equal(LockState.NONE);
          if (st === LockState.LOCKED) {
            still += lock.amount;
            pendingCount += 1n;
            expect(Number(ms.status)).to.equal(MilestoneStatus.PENDING);
            expect(lock.holder).to.equal(o.supplier.address);
          } else if (st === LockState.RELEASED) {
            expect(Number(ms.status)).to.equal(MilestoneStatus.SETTLED);
          } else if (st === LockState.RECLAIMED) {
            expect(Number(ms.status)).to.equal(MilestoneStatus.CANCELLED);
          }
        }
        lockedAll += still;
        lockedBy[o.supplier.address] = (lockedBy[o.supplier.address] ?? 0n) + still;
        if (o.funded) {
          expect(still + o.net + o.fees + o.reclaimed, `${label}: locked + net + fees + reclaimed == funded`).to.equal(o.totalValue);
          expect(ord.feesCharged, `${label}: feesCharged`).to.equal(o.fees);
          if (Number(ord.status) === OrderStatus.FUNDED) {
            expect(ord.openCount).to.equal(pendingCount);
            expect(pendingCount > 0n).to.equal(true);
          } else {
            expect(still, `${label}: a closed order has nothing locked`).to.equal(0n);
          }
        }
      }
      expect(await edsd.totalLocked(), `${label}: totalLocked == sum of LOCKED locks`).to.equal(lockedAll);
      expect(lockedAll <= supply).to.equal(true);
      for (const s of suppliers) expect(await edsd.lockedOf(s.address)).to.equal(lockedBy[s.address] ?? 0n);
      for (const a of [...sinks, ...treasuries, ...burnWallets]) expect(await edsd.lockedOf(a.address)).to.equal(0n);

      // Global conservation.
      expect(await edsd.totalReclaimed(), `${label}: reclaimed`).to.equal(reclaimedAll);
      expect(await edsd.totalRedeemed(), `${label}: redeemed`).to.equal(redeemed);
      expect(supply, `${label}: supply == minted - reclaimed - redeemed`).to.equal(minted - reclaimedAll - redeemed);
      expect(await f.settlement.paused()).to.equal(paused.ts);
      expect(await edsd.paused()).to.equal(paused.edsd);
      expect(await f.gate.paused()).to.equal(paused.gate);
    }

    const pendingOf = async (o) => {
      const out = [];
      for (const m of o.milestones) {
        const ms = await f.settlement.getMilestone(o.orderId, m.milestoneId);
        if (Number(ms.status) === MilestoneStatus.PENDING) out.push({ m, ms });
      }
      return out;
    };

    await check("start");
    for (let step = 0; step < nSteps; step++) {
      const label = `seed ${seed} step ${step}`;
      const roll = rnd();

      if (roll < 0.58) {
        // ── an order action ──
        let o = pick(orders);
        let status = Number((await f.settlement.getOrder(o.orderId)).status);
        for (let tries = 0; tries < 8 && status !== OrderStatus.CREATED && status !== OrderStatus.FUNDED; tries++) {
          o = pick(orders);
          status = Number((await f.settlement.getOrder(o.orderId)).status);
        }
        const r2 = rnd();
        if (status === OrderStatus.CREATED) {
          if (r2 < 0.8) {
            const tx = f.settlement.connect(f.operator).fundOrder(o.orderId, id(`pay-${step}`));
            if (paused.ts || paused.edsd) await expect(tx, label).to.be.reverted;
            else {
              await tx;
              o.funded = true;
              minted += o.totalValue;
              counts.fund++;
            }
          } else if (r2 < 0.85) {
            await f.settlement.connect(f.operator).cancelOrder(o.orderId, ethers.ZeroHash);
          } else {
            const m = pick(o.milestones);
            const ev = await h.evidenceFor(f, o.orderId, m.milestoneId, { factHash: id(`fact-${o.orderId}-${m.milestoneId}`) });
            if (paused.ts) await expect(h.settleWith(f, o.orderId, m.milestoneId, ev), label).to.be.reverted;
            else {
              expect((await h.settleResult(f, o.orderId, m.milestoneId, ev))[0], label).to.equal(false);
              await h.settleWith(f, o.orderId, m.milestoneId, ev);
            }
          }
        } else if (status === OrderStatus.FUNDED) {
          const pend = await pendingOf(o);
          const { m, ms } = pick(pend);
          if (r2 < 0.55) {
            if (ms.frozen) await f.settlement.connect(f.operator).setFrozen(o.orderId, m.milestoneId, false, "");
            const ev = await h.evidenceFor(f, o.orderId, m.milestoneId, { factHash: id(`fact-${o.orderId}-${m.milestoneId}`) });
            if (anyPaused()) {
              const before = JSON.stringify(await h.moneyState(f, [o.orderId], holders));
              await expect(h.settleWith(f, o.orderId, m.milestoneId, ev), label).to.be.reverted;
              expect(JSON.stringify(await h.moneyState(f, [o.orderId], holders)), label).to.equal(before);
              counts.settleBlocked++;
            } else {
              const freeBefore = await edsd.freeBalanceOf(o.supplier.address);
              const balBefore = await edsd.balanceOf(o.supplier.address);
              const tBefore = await edsd.balanceOf(treasury.address);
              const bBefore = await edsd.balanceOf(burnWallet.address);
              const tx = await h.settleWith(f, o.orderId, m.milestoneId, ev, pick([f.stranger, f.attacker, o.supplier]));
              const after = await f.settlement.getMilestone(o.orderId, m.milestoneId);
              const r = await f.settlement.getReceipt(after.receiptId);
              // The receipt rebuilt from state says what the event said and what really moved.
              await expect(tx).to.emit(f.settlement, "MilestoneSettled")
                .withArgs(o.orderId, m.milestoneId, after.receiptId, after.recordId, o.supplier.address, r.trancheGross, r.fee, r.netToSupplier);
              expect(r.trancheGross, label).to.equal(ms.amount);
              expect(r.fee + r.netToSupplier, label).to.equal(r.trancheGross);
              expect(r.treasuryAmount + r.burnReserveAmount, label).to.equal(r.fee);
              expect(r.fee * 10n <= r.trancheGross, `${label}: fee <= 10%`).to.equal(true);
              expect(r.fee <= 50_000_000_000n, `${label}: fee <= top tranche cap`).to.equal(true);
              expect((await edsd.freeBalanceOf(o.supplier.address)) - freeBefore, `${label}: supplier freed`).to.equal(r.netToSupplier);
              expect(balBefore - (await edsd.balanceOf(o.supplier.address)), `${label}: supplier paid fee`).to.equal(r.fee);
              expect((await edsd.balanceOf(treasury.address)) - tBefore, `${label}: treasury`).to.equal(r.treasuryAmount);
              expect((await edsd.balanceOf(burnWallet.address)) - bBefore, `${label}: burn reserve`).to.equal(r.burnReserveAmount);
              o.net += r.netToSupplier;
              o.fees += r.fee;
              counts.settle++;
            }
          } else if (r2 < 0.75) {
            await f.settlement.connect(f.operator).cancelMilestone(o.orderId, m.milestoneId, id(`refund-${step}`));
            o.reclaimed += ms.amount;
            reclaimedAll += ms.amount;
            counts.cancelMilestone++;
            if (anyPaused()) counts.cancelWhilePaused++;
          } else if (r2 < 0.85) {
            await f.settlement.connect(f.operator).cancelOrder(o.orderId, id(`refund-${step}`));
            for (const p of pend) {
              o.reclaimed += p.ms.amount;
              reclaimedAll += p.ms.amount;
            }
            counts.cancelOrder++;
            if (anyPaused()) counts.cancelWhilePaused++;
          } else {
            await f.settlement.connect(f.operator).setFrozen(o.orderId, m.milestoneId, !ms.frozen, "random");
          }
        }
      } else if (roll < 0.67) {
        // ── pause / unpause one of the three contracts ──
        // Mostly lift a pause when one is on, so the sequence spends most of its time live.
        const on = ["ts", "edsd", "gate"].filter((k) => paused[k]);
        const which = on.length > 0 && rnd() < 0.75 ? pick(on) : pick(["ts", "edsd", "gate"]);
        const c = which === "ts" ? f.settlement : which === "edsd" ? edsd : f.gate;
        if (paused[which]) await c.connect(f.admin).unpause();
        else await c.connect(f.guardian).pause();
        paused[which] = !paused[which];
        counts.pause++;
      } else if (roll < 0.76) {
        // ── the fee admin changes the rate / cap; the settlement admin rotates fee recipients ──
        await f.feeRouter.connect(f.admin).setGlobalFee(FEE, pick([0, 1, 50, 50, 333, 1000]), pick([0, 1, 150, 150, 1000]));
        if (rnd() < 0.5) {
          treasury = pick(treasuries);
          await f.settlement.connect(f.admin).setTreasury(treasury.address);
          burnWallet = pick(burnWallets);
          await f.settlement.connect(f.admin).setBurnReserve(burnWallet.address);
        }
        counts.fee++;
      } else if (roll < 0.90) {
        // ── redemption ──
        const r2 = rnd();
        if ((r2 < 0.5 && !paused.edsd) || pendingRedemptions.size === 0) {
          const who = pick([...suppliers, ...sinks]);
          const free = await edsd.freeBalanceOf(who.address);
          await expect(edsd.connect(who).requestRedemption(free + 1n, id("payout")), label).to.be.reverted;
          if (free > 0n) {
            const amount = 1n + (free * BigInt(int(1000))) / 1000n;
            const amt = amount > free ? free : amount;
            if (paused.edsd) await expect(edsd.connect(who).requestRedemption(amt, id("payout")), label).to.be.reverted;
            else {
              await edsd.connect(who).requestRedemption(amt, id("payout"));
              pendingRedemptions.set(await edsd.redemptionCount(), amt);
              counts.redeemReq++;
            }
          }
        } else {
          const rid = pick([...pendingRedemptions.keys()]);
          const amt = pendingRedemptions.get(rid);
          if (rnd() < 0.5) {
            if (paused.edsd) await expect(edsd.connect(f.admin).settleRedemption(rid), label).to.be.reverted;
            else {
              await edsd.connect(f.admin).settleRedemption(rid);
              pendingRedemptions.delete(rid);
              redeemed += amt;
              counts.redeemSettle++;
            }
          } else {
            await edsd.connect(f.admin).rejectRedemption(rid, "no");
            pendingRedemptions.delete(rid);
            counts.redeemReject++;
            if (paused.edsd) counts.rejectWhilePaused++;
          }
          // a resolved redemption can never be resolved again, either way
          if (!pendingRedemptions.has(rid)) {
            await expect(edsd.connect(f.admin).settleRedemption(rid), label).to.be.reverted;
            await expect(edsd.connect(f.admin).rejectRedemption(rid, "again"), label).to.be.reverted;
          }
        }
      } else {
        // ── transfers: free moves (unless paused), free + 1 never does, nothing lands in EDSD ──
        const s = pick([...suppliers, ...sinks]);
        const to = pick(sinks).address;
        const free = await edsd.freeBalanceOf(s.address);
        await expect(edsd.connect(s).transfer(to, free + 1n), label).to.be.reverted;
        await expect(edsd.connect(s).transfer(edsdAddr, 1n), label).to.be.reverted;
        if (free > 0n) {
          const amt = 1n + (free * BigInt(int(1000))) / 1000n > free ? free : 1n + (free * BigInt(int(1000))) / 1000n;
          if (paused.edsd) await expect(edsd.connect(s).transfer(to, amt), label).to.be.reverted;
          else {
            await edsd.connect(s).transfer(to, amt);
            counts.transfer++;
          }
        }
      }
      await check(label);
    }
    return counts;
  }

  const total = {};
  for (const seed of [1, 20261201, 987654321, 31337]) {
    it(`invariants hold after each of 220 random steps (seed ${seed})`, async function () {
      this.timeout(600000);
      const c = await run(seed, 14, 220);
      for (const k of Object.keys(c)) total[k] = (total[k] ?? 0) + c[k];
      expect(c.fund + c.settle + c.cancelMilestone + c.cancelOrder).to.be.greaterThan(10);
    });
  }
  it("the sequences really exercised every kind of step, including unwinding while paused", function () {
    for (const k of ["fund", "settle", "settleBlocked", "cancelMilestone", "cancelOrder", "pause", "fee", "redeemReq",
      "redeemSettle", "redeemReject", "transfer", "cancelWhilePaused", "rejectWhilePaused"]) {
      expect(total[k], k).to.be.greaterThan(0);
    }
    expect(total.settle).to.be.greaterThan(20);
    expect(total.pause).to.be.greaterThan(20);
    console.log("      steps by kind:", JSON.stringify(total));
  });
});
