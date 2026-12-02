// Randomized stateful test across TradeSettlement, EDSD, FeeRouter, the gate and the BurnReserve
// (it began as the internal adversarial review's "could not break" evidence and now also carries
// the rules added after that review). Every run interleaves: funding, settling, cancelling and
// freezing; pauses of TradeSettlement, EDSD and the gate; fee changes by the fee admin and rotation
// of the fee recipients; redemptions (request / settle / reject); transfers; and buybacks from the
// BurnReserve (open / close / cancel) with time passing; and the USDvf closed loop (D-30): the
// admin admits and removes participants, and sometimes opens transfers for good. After EVERY step it checks
//   - the EDSD invariants, and per funded order: still locked + net + fees + reclaimed == funded;
//   - fees: the terms an order got when it was funded never change, and every settlement charges
//     exactly what those terms give (computed here, independently), whatever the fee admin did since;
//   - buybacks: in no span of `periodLength` does more than `periodCap` leave the reserve, the
//     outstanding amount never passes the cap, every close met the price bound, and the reserve's
//     accounting identities hold;
//   - closed loop: while closed nothing reaches an address that was never admitted, a transfer to
//     an outsider reverts RecipientNotParticipant, and nobody is trapped (every holder of free
//     USDvf can request its redemption whenever the token is not paused, admitted or not).
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const h = require("../helpers/fixture");
const { id, OrderStatus, MilestoneStatus, LockState } = h;

const u = h.u;
const e = (n) => ethers.parseUnits(String(n), 18);

// Limits of the BurnReserve in these runs. Small against the fees that reach it, so they bind.
const MAX_BUYBACK = u(4_000);
const PERIOD_CAP = u(10_000);
const PERIOD = 2 * 86400;
const WINDOW = 86400;
const MIN_EDM_PER_EDSD = e(4);
const MIN_BUYBACK = (PERIOD_CAP + 63n) / 64n; // the smallest buyback: ceil(periodCap / 64)
const minEdm = (edsd) => (edsd * MIN_EDM_PER_EDSD + 999_999n) / 1_000_000n;

/// The fee arithmetic of FeeRouter.computeFee and its tier table, written out again here so that
/// the test does not ask the contract what the contract should have charged.
function trancheCap(base) {
  return base <= u(1_000_000) ? u(5_000) : base <= u(5_000_000) ? u(25_000) : u(50_000);
}
function feeOn(base, rateBps, capBps, total, charged) {
  let fee = (base * rateBps) / 10_000n;
  const cap = trancheCap(base);
  if (fee > cap) fee = cap;
  const maxCumulative = (total * capBps) / 10_000n;
  const room = maxCumulative > charged ? maxCumulative - charged : 0n;
  if (fee > room) fee = room;
  if (fee > base) fee = base;
  return fee;
}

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

describe("Stateful / orders, fees and buybacks under every interleaving of settle, cancel, pause, fee change, redemption and buyback", function () {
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
    const settlementAddr = await f.settlement.getAddress();

    // The BurnReserve, as one of the burn wallets fees can be routed to, with its own operator.
    const buyer = (await ethers.getSigners())[18];
    const edm = await (await ethers.getContractFactory("MockBridgedEDM")).deploy(f.admin.address);
    const reserve = await (await ethers.getContractFactory("BurnReserve")).deploy(
      edsdAddr, await edm.getAddress(), f.admin.address, 0, MAX_BUYBACK, WINDOW, PERIOD_CAP, PERIOD
    );
    const reserveAddr = await reserve.getAddress();
    await reserve.connect(f.admin).setMinEdmPerEdsd(MIN_EDM_PER_EDSD);
    await reserve.connect(f.admin).grantRole(await reserve.OPERATOR_ROLE(), buyer.address);
    await edm.connect(f.admin).mint(buyer.address, e(100_000_000));
    await edm.connect(buyer).approve(reserveAddr, ethers.MaxUint256);
    await edsd.connect(buyer).approve(reserveAddr, ethers.MaxUint256);
    const opens = []; // [openedAt, amount] of every buyback ever opened
    const openIds = new Map(); // id -> amount, the OPEN ones
    let covered = 0n, returned = 0n;

    // The fee router's current global terms (the corridor has no override in these runs).
    let currentRate = 50n, currentCap = 150n;

    const suppliers = [f.supplier, f.supplier2, f.recipient];
    const sinks = [f.stranger, f.attacker];
    const treasuries = [f.treasury, f.appBOwner];
    const burnWallets = [f.burnReserve, f.foreignCarrier, { address: reserveAddr }];
    const holders = [...suppliers, ...sinks, ...treasuries, ...burnWallets, buyer].map((x) => x.address);
    // Fees go to the real BurnReserve from the start, and most of the time after a rotation.
    const burnChoices = [burnWallets[2], burnWallets[2], f.foreignCarrier, f.burnReserve];
    await f.settlement.connect(f.admin).setBurnReserve(reserveAddr);
    let treasury = f.treasury, burnWallet = burnWallets[2];
    // Closed loop (D-30). The fixture admitted the treasury, the burn wallet, both suppliers and the
    // recipient; the other fee recipients the admin may rotate to and the buyback desk are admitted
    // here. stranger and attacker start as outsiders.
    await edsd.connect(f.admin).admitParticipants([f.appBOwner.address, f.foreignCarrier.address, reserveAddr, buyer.address]);
    const admitted = new Set();
    const everAdmitted = new Set();
    for (const a of holders) if (await edsd.isParticipant(a)) { admitted.add(a); everAdmitted.add(a); }
    let open = false;
    const canReceive = (a) => open || admitted.has(a);
    const paused = { ts: false, edsd: false, gate: false };
    const anyPaused = () => paused.ts || paused.edsd || paused.gate;
    const pendingRedemptions = new Map(); // id -> amount
    let minted = 0n, redeemed = 0n, reclaimedAll = 0n;
    const counts = { fund: 0, settle: 0, settleBlocked: 0, cancelMilestone: 0, cancelOrder: 0, pause: 0, fee: 0,
      redeemReq: 0, redeemSettle: 0, redeemReject: 0, transfer: 0, cancelWhilePaused: 0, rejectWhilePaused: 0,
      settleOnOldTerms: 0, feeToReserve: 0, buybackOpen: 0, buybackClose: 0, buybackCancel: 0, buybackBelowBound: 0,
      periodCapRefused: 0, overdueRefused: 0, timePassed: 0, admit: 0, remove: 0, opened: 0, outsiderRefused: 0,
      fundRefusedOutsider: 0, removedRedeemed: 0 };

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
      orders.push({ orderId, totalValue, supplier, milestones, funded: false, net: 0n, fees: 0n, reclaimed: 0n, rate: 0n, cap: 0n });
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
          const lock = await edsd.getLock(settlementAddr, h.subjectOf(o.orderId, m.milestoneId));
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
        // Fee terms: nothing before funding; from funding on, exactly what the router had then.
        const terms = await f.settlement.feeTermsOf(o.orderId);
        expect([terms[0], terms[1], terms[2]], `${label}: fee terms of the order`).to.deep.equal([o.funded, o.rate, o.cap]);
        if (o.funded) {
          expect(ord.feesCharged <= (o.totalValue * o.cap) / 10_000n, `${label}: cumulative cap of the order's own terms`).to.equal(true);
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

      // Closed loop (D-30): the model matches the chain; while closed, only an address that was
      // admitted at some point holds USDvf; nobody with free USDvf is trapped.
      expect(await edsd.transfersOpen(), `${label}: transfersOpen`).to.equal(open);
      for (const a of holders) {
        expect(await edsd.isParticipant(a), `${label}: isParticipant ${a}`).to.equal(admitted.has(a));
        const bal = await edsd.balanceOf(a);
        if (!open && bal > 0n) expect(everAdmitted.has(a), `${label}: ${a} holds USDvf but was never admitted`).to.equal(true);
        const free = bal - (await edsd.lockedOf(a));
        if (free > 0n && !paused.edsd) {
          // the way out is always there: a redemption request of the whole free balance would pass
          const signer = await ethers.getSigner(a).catch(() => null);
          if (signer && a !== reserveAddr) await edsd.connect(signer).requestRedemption.staticCall(free, id("exit"));
        }
      }

      // Global conservation.
      expect(await edsd.totalReclaimed(), `${label}: reclaimed`).to.equal(reclaimedAll);
      expect(await edsd.totalRedeemed(), `${label}: redeemed`).to.equal(redeemed);
      expect(supply, `${label}: supply == minted - reclaimed - redeemed`).to.equal(minted - reclaimedAll - redeemed);
      expect(await f.settlement.paused()).to.equal(paused.ts);
      expect(await edsd.paused()).to.equal(paused.edsd);
      expect(await f.gate.paused()).to.equal(paused.gate);

      // The fee router is where the model says it is.
      expect(await f.feeRouter.feeTerms(h.CORRIDOR, FEE)).to.deep.equal([currentRate, currentCap]);

      // BurnReserve. The period cap: counting back `periodLength` from ANY open, at most the cap.
      if (opens.length > 0) {
        const [tLast] = opens[opens.length - 1];
        let inWindow = 0n;
        for (const [t, amount] of opens) if (t + PERIOD >= tLast) inWindow += amount;
        expect(inWindow <= PERIOD_CAP, `${label}: period cap never exceeded (${inWindow})`).to.equal(true);
      }
      const outstanding = await reserve.edsdOutstanding();
      let openModel = 0n;
      for (const v of openIds.values()) openModel += v;
      expect(outstanding, `${label}: outstanding == open buybacks`).to.equal(openModel);
      expect(outstanding <= PERIOD_CAP, `${label}: outstanding <= period cap`).to.equal(true);
      expect((await reserve.withdrawnInPeriod()) <= PERIOD_CAP, `${label}: withdrawnInPeriod <= cap`).to.equal(true);
      expect(outstanding <= PERIOD_CAP, `${label}: outstanding <= cap`).to.equal(true);
      expect(await reserve.totalEdsdCovered(), `${label}: covered`).to.equal(covered);
      expect(await reserve.totalEdsdReturned(), `${label}: returned`).to.equal(returned);
      expect(await reserve.totalEdsdWithdrawn(), `${label}: withdrawn`).to.equal(openModel + covered + returned);
      expect(await reserve.totalEdsdReceived(), `${label}: received`)
        .to.equal((await edsd.balanceOf(reserveAddr)) + outstanding + covered);
      // every EDSD covered was paid for at the bound or better
      expect((await reserve.totalEdmBurned()) >= (covered * MIN_EDM_PER_EDSD) / 1_000_000n, `${label}: price bound`).to.equal(true);
      expect((await reserve.openBuybacks()).length <= 8).to.equal(true);
    }

    /// The name of the custom error a transaction reverted with ("" if it did not revert).
    const revertOf = async (txPromise) => {
      try {
        await txPromise;
        return "";
      } catch (err) {
        const m = /custom error '([A-Za-z0-9_]+)\(/.exec(String(err.message));
        if (!m) throw err;
        return m[1];
      }
    };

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
      if (seed === 31337 && step === 150 && !open) {
        // one sequence certainly crosses the opening (D-30) and goes on open
        await expect(edsd.connect(f.admin).openTransfers(), label).to.emit(edsd, "TransfersOpened");
        open = true;
        counts.opened++;
      }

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
            else if (!canReceive(o.supplier.address)) {
              await expect(tx, label).to.be.revertedWithCustomError(edsd, "RecipientNotParticipant").withArgs(o.supplier.address);
              counts.fundRefusedOutsider++;
            } else {
              await tx;
              o.funded = true;
              o.rate = currentRate; // the terms of this order, from now on
              o.cap = currentCap;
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
              // The fee is the one the order's OWN terms give, whatever the router says now.
              expect(r.fee, `${label}: fee from the terms fixed at funding`)
                .to.equal(feeOn(ms.amount, o.rate, o.cap, o.totalValue, o.fees));
              expect(r.treasuryAmount, `${label}: treasury share`).to.equal(r.fee - r.fee / 2n);
              expect(await f.settlement.trancheFeeCapOf(o.orderId, m.milestoneId)).to.equal(trancheCap(ms.amount));
              if (o.rate !== currentRate || o.cap !== currentCap) counts.settleOnOldTerms++;
              if (burnWallet.address === reserveAddr && r.burnReserveAmount > 0n) counts.feeToReserve++;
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
        currentRate = BigInt(pick([0, 1, 50, 50, 333, 1000]));
        currentCap = BigInt(pick([1, 150, 150, 1000]));
        await f.feeRouter.connect(f.admin).setGlobalFee(FEE, currentRate, currentCap);
        // "no cumulative cap" cannot be set, at any point of any sequence
        await expect(f.feeRouter.connect(f.admin).setGlobalFee(FEE, currentRate, 0), label).to.be.reverted;
        if (rnd() < 0.5) {
          treasury = pick(treasuries);
          await f.settlement.connect(f.admin).setTreasury(treasury.address);
          burnWallet = pick(burnChoices);
          await f.settlement.connect(f.admin).setBurnReserve(burnWallet.address);
        }
        counts.fee++;
      } else if (roll < 0.83) {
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
              if (!admitted.has(who.address)) counts.removedRedeemed++;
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
      } else if (roll < 0.86) {
        // ── closed loop (D-30): the admin admits or removes a supplier or an outsider; rarely opens ──
        const who = pick([...suppliers, ...sinks]).address;
        const r2 = rnd();
        if (!open && r2 < 0.04) {
          await expect(edsd.connect(f.admin).openTransfers(), label).to.emit(edsd, "TransfersOpened");
          await expect(edsd.connect(f.admin).openTransfers(), label).to.be.revertedWithCustomError(edsd, "TransfersAlreadyOpen");
          open = true;
          counts.opened++;
        } else if (admitted.has(who)) {
          await edsd.connect(f.admin).removeParticipant(who);
          admitted.delete(who);
          counts.remove++;
        } else {
          await edsd.connect(f.admin).admitParticipant(who);
          admitted.add(who);
          everAdmitted.add(who);
          counts.admit++;
        }
      } else if (roll < 0.95) {
        // ── a buyback step (0.86 … 0.95): open / close / cancel / let time pass ──
        const r2 = rnd();
        const ids = [...openIds.keys()];
        if (r2 < 0.45 || ids.length === 0) {
          const balance = await edsd.balanceOf(reserveAddr);
          let amount = 1n + (MAX_BUYBACK * BigInt(int(1000))) / 999n; // up to a little above the maximum
          if (amount > MAX_BUYBACK && rnd() < 0.8) amount = MAX_BUYBACK;
          if (balance > 0n && amount > balance && rnd() < 0.8) amount = balance;
          const error = await revertOf(reserve.connect(buyer).openBuyback(amount, buyer.address, id(`bb-${step}`)));
          if (error === "") {
            const bid = await reserve.buybackCount();
            opens.push([Number((await reserve.getBuyback(bid)).openedAt), amount]);
            openIds.set(bid, amount);
            counts.buybackOpen++;
          } else {
            // Refused for one of the documented reasons, never for anything else.
            // (OutstandingAboveCap is not among them: with unchanged limits and a window no longer
            // than the period, PeriodCapExceeded or BuybackOverdue always comes first.)
            expect(error, label).to.be.oneOf(["BuybackTooLarge", "BuybackTooSmall", "BuybackOverdue", "TooManyOpenBuybacks",
              "PeriodCapExceeded", "TooManyBuybacksInPeriod", "InsufficientReserve", "EnforcedPause"]);
            if (error === "EnforcedPause") expect(paused.edsd, label).to.equal(true);
            if (error === "BuybackTooLarge") expect(amount > MAX_BUYBACK, label).to.equal(true);
            if (error === "BuybackTooSmall") expect(amount < MIN_BUYBACK, label).to.equal(true);
            else expect(amount >= MIN_BUYBACK, label).to.equal(true); // too small is refused before anything else here
            if (error === "PeriodCapExceeded") counts.periodCapRefused++;
            if (error === "BuybackOverdue") counts.overdueRefused++;
          }
        } else if (r2 < 0.7) {
          const bid = pick(ids);
          const amount = openIds.get(bid);
          // Below the bound: refused. At the bound (or above it): closed, EDSD paused or not.
          await expect(reserve.connect(buyer).closeBuyback(bid, minEdm(amount) - 1n, id("p")), label)
            .to.be.revertedWithCustomError(reserve, "PriceAboveBound");
          counts.buybackBelowBound++;
          await reserve.connect(buyer).closeBuyback(bid, minEdm(amount) + BigInt(int(3)) * e(1), id("p"));
          openIds.delete(bid);
          covered += amount;
          counts.buybackClose++;
        } else if (r2 < 0.85) {
          const bid = pick(ids);
          const amount = openIds.get(bid);
          const tx = reserve.connect(buyer).cancelBuyback(bid, id("c"));
          if (paused.edsd) await expect(tx, label).to.be.revertedWithCustomError(edsd, "EnforcedPause");
          else {
            await tx;
            openIds.delete(bid);
            returned += amount;
            counts.buybackCancel++;
          }
        } else {
          await time.increase(1 + int(18 * 3600));
          counts.timePassed++;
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
          if (paused.edsd) await expect(edsd.connect(s).transfer(to, amt), label).to.be.revertedWithCustomError(edsd, "EnforcedPause");
          else if (!canReceive(to)) {
            await expect(edsd.connect(s).transfer(to, amt), label).to.be.revertedWithCustomError(edsd, "RecipientNotParticipant").withArgs(to);
            counts.outsiderRefused++;
          } else {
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
      "redeemSettle", "redeemReject", "transfer", "cancelWhilePaused", "rejectWhilePaused",
      "settleOnOldTerms", "feeToReserve", "buybackOpen", "buybackClose", "buybackCancel", "buybackBelowBound",
      "periodCapRefused", "timePassed", "admit", "remove", "opened", "outsiderRefused"]) {
      expect(total[k], k).to.be.greaterThan(0);
    }
    expect(total.settle).to.be.greaterThan(20);
    expect(total.pause).to.be.greaterThan(20);
    console.log("      steps by kind:", JSON.stringify(total));
  });
});
