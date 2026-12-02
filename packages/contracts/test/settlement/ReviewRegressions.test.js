// EDSD, TradeSettlement and FeeRouter after the internal adversarial review.
//
// "regression" tests replay a proof of concept of the review and assert that the attack now
// FAILS (findings F4 fee re-pricing, F5 locks not bound to their controller, F6 fee recipient
// equal to the holder, F8 renounced admin). F7 (role grants have no delay) is a documented
// property of the trust model, not a defect: its test states what the admin can do.
// "defensive" tests reach the checks of TradeSettlement that no real gate, EDSD or fee router can
// trigger, through the mocks in src/settlement/test/. "HELD" tests are the review's evidence of
// defences that could not be broken, kept as they were.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const h = require("../helpers/fixture");
const { id, u, Outcome, OrderStatus, MilestoneStatus, LockState } = h;

const ADMIN_ROLE = ethers.ZeroHash;
const MILESTONES = [h.ON_BOARD, h.CUSTOMS, h.ARRIVAL_QA];

describe("Review regressions / EDSD, TradeSettlement, FeeRouter", function () {
  const receiptOf = async (f, orderId, milestoneId) =>
    f.settlement.getReceipt((await f.settlement.getMilestone(orderId, milestoneId)).receiptId);

  // ═════════════════════════════════════════════════════════════════════════════
  describe("F4: the fee terms of an order are fixed when it is funded", function () {
    it("fundOrder copies rate, cumulative cap and every per-tranche cap into the order, and says so", async function () {
      const f = await loadFixture(h.deployFixture);
      const ORDER = id("PO-TERMS");
      await h.createOrder(f, ORDER);
      expect(await f.settlement.feeTermsOf(ORDER)).to.deep.equal([false, 0n, 0n]);
      for (const m of MILESTONES) expect(await f.settlement.trancheFeeCapOf(ORDER, m)).to.equal(0n);

      const tx = await f.settlement.connect(f.operator).fundOrder(ORDER, id("pay"));
      await expect(tx).to.emit(f.settlement, "OrderFeeTermsFixed").withArgs(ORDER, 50, 150);
      expect(await f.settlement.feeTermsOf(ORDER)).to.deep.equal([true, 50n, 150n]);
      for (const m of MILESTONES) expect(await f.settlement.trancheFeeCapOf(ORDER, m)).to.equal(u(5000));
      // unknown ids read as "not fixed"
      expect(await f.settlement.feeTermsOf(id("nope"))).to.deep.equal([false, 0n, 0n]);
      expect(await f.settlement.trancheFeeCapOf(ORDER, id("nope"))).to.equal(0n);
      // the public Order and Milestone are unchanged by the packing
      const o = await f.settlement.getOrder(ORDER);
      expect([o.supplier, o.totalValue, Number(o.status), o.milestoneCount, o.openCount])
        .to.deep.equal([f.supplier.address, h.PO_TOTAL, OrderStatus.FUNDED, 3n, 3n]);
      expect((await f.settlement.getMilestone(ORDER, h.CUSTOMS)).amount).to.equal(u(120000));
    });

    it("regression (review F4, was MEDIUM): raising the fee to 10% after funding changes nothing for the funded order", async function () {
      const f = await loadFixture(h.deployFixture);
      const ORDER = id("PO-FEE");
      const TOTAL = u(30_000);
      await h.createAndFund(f, ORDER, { totalValue: TOTAL }); // supplier agreed to 0.50% / 1.50% max

      const FEE = await f.feeRouter.FEE_MILESTONE();
      // The review's transaction: 10% and no cumulative cap. "No cap" can no longer be said at all …
      await expect(f.feeRouter.connect(f.admin).setGlobalFee(FEE, 1000, 0))
        .to.be.revertedWithCustomError(f.feeRouter, "InvalidCumulativeCap").withArgs(0);
      // … and the worst that CAN be set does not reach this order.
      await f.feeRouter.connect(f.admin).setGlobalFee(FEE, 1000, 1000);
      await f.feeRouter.connect(f.admin).setCorridorOverride(h.CORRIDOR, FEE, 1000, 1000);

      for (const m of MILESTONES) await h.settleOk(f, ORDER, m, { factHash: id("fact" + m) });
      const fees = (await f.settlement.getOrder(ORDER)).feesCharged;
      expect(fees).to.equal(u(150)); // 0.50% of the order, as agreed — not 3,000
      expect(await f.edsd.balanceOf(f.supplier.address)).to.equal(TOTAL - u(150));
      expect(await f.edsd.balanceOf(f.treasury.address)).to.equal(u(75));
      expect(await f.edsd.balanceOf(f.burnReserve.address)).to.equal(u(75));
      expect(await f.settlement.feeTermsOf(ORDER)).to.deep.equal([true, 50n, 150n]);
    });

    it("regression (review F4, second PoC): a change aimed at one settlement — raised just before, restored just after — misses it", async function () {
      const f = await loadFixture(h.deployFixture);
      const ORDER = id("PO-SANDWICH");
      await h.createAndFund(f, ORDER, { totalValue: u(30_000) });
      const FEE = await f.feeRouter.FEE_MILESTONE();
      const ev = await h.evidenceFor(f, ORDER, h.CUSTOMS);
      await f.feeRouter.connect(f.admin).setGlobalFee(FEE, 1000, 1000);
      await h.settleWith(f, ORDER, h.CUSTOMS, ev);
      await f.feeRouter.connect(f.admin).setGlobalFee(FEE, 50, 150);
      const r = await receiptOf(f, ORDER, h.CUSTOMS);
      expect(r.fee).to.equal(u(60)); // 0.50% of the 12,000 tranche, not 1,200
      expect(r.netToSupplier).to.equal(u(11_940));
    });

    it("a change reaches exactly the orders funded after it; each order keeps its own terms to the end", async function () {
      const f = await loadFixture(h.deployFixture);
      const FEE = await f.feeRouter.FEE_MILESTONE();
      const [A, B, C] = [id("PO-A"), id("PO-B"), id("PO-C")];
      const TOTAL = u(30_000);
      await h.createOrder(f, B, { totalValue: TOTAL }); // created under the old fee, funded under the new one
      await h.createAndFund(f, A, { totalValue: TOTAL }); // 0.50% / 1.50%
      await f.feeRouter.connect(f.admin).setCorridorOverride(h.CORRIDOR, FEE, 200, 300); // 2% / 3%
      await f.settlement.connect(f.operator).fundOrder(B, id("pay-B"));
      await f.feeRouter.connect(f.admin).clearCorridorOverride(h.CORRIDOR, FEE);
      await f.feeRouter.connect(f.admin).setGlobalFee(FEE, 0, 1); // free from now on
      await h.createAndFund(f, C, { totalValue: TOTAL });

      expect(await f.settlement.feeTermsOf(A)).to.deep.equal([true, 50n, 150n]);
      expect(await f.settlement.feeTermsOf(B)).to.deep.equal([true, 200n, 300n]);
      expect(await f.settlement.feeTermsOf(C)).to.deep.equal([true, 0n, 1n]);

      // Settle them interleaved, with more fee changes in between.
      const expected = { [A]: [u(45), u(60), u(45)], [B]: [u(180), u(240), u(180)], [C]: [0n, 0n, 0n] };
      for (let i = 0; i < 3; i++) {
        for (const order of [A, B, C]) {
          await h.settleOk(f, order, MILESTONES[i], { factHash: id("fact" + order + i) });
          expect((await receiptOf(f, order, MILESTONES[i])).fee, `order ${order} milestone ${i}`).to.equal(expected[order][i]);
          await f.feeRouter.connect(f.admin).setGlobalFee(FEE, 100 * (i + 1), 1000);
        }
      }
      expect((await f.settlement.getOrder(A)).feesCharged).to.equal(u(150));
      expect((await f.settlement.getOrder(B)).feesCharged).to.equal(u(600));
      expect((await f.settlement.getOrder(C)).feesCharged).to.equal(0n);
    });

    it("the cumulative cap that binds is the one fixed at funding", async function () {
      const f = await loadFixture(h.deployFixture);
      const FEE = await f.feeRouter.FEE_MILESTONE();
      const ORDER = id("PO-CAP");
      await f.feeRouter.connect(f.admin).setGlobalFee(FEE, 1000, 150); // 10%, at most 1.50% of the order
      await h.createAndFund(f, ORDER); // $300,000: cumulative cap 4,500
      await f.feeRouter.connect(f.admin).setGlobalFee(FEE, 1000, 1000); // the cap is "lifted" afterwards
      const fees = [];
      for (const m of MILESTONES) {
        await h.settleOk(f, ORDER, m, { factHash: id("f" + m) });
        fees.push((await receiptOf(f, ORDER, m)).fee);
      }
      // 10% of 90,000 = 9,000 → tranche cap 5,000 → cumulative cap 4,500; then nothing is left.
      expect(fees).to.deep.equal([u(4500), 0n, 0n]);
      expect((await f.settlement.getOrder(ORDER)).feesCharged).to.equal(u(4500));
    });

    it("the per-tranche cap is fixed per milestone, by the size of its tranche", async function () {
      const f = await loadFixture(h.deployFixture);
      const FEE = await f.feeRouter.FEE_MILESTONE();
      const ORDER = id("PO-BIG");
      await f.feeRouter.connect(f.admin).setGlobalFee(FEE, 1000, 1000);
      // $20M at 5 / 20 / 75: tranches of $1M, $4M and $15M → caps $5k, $25k, $50k
      await h.createAndFund(f, ORDER, {
        totalValue: u(20_000_000),
        milestones: [
          { milestoneId: h.ON_BOARD, weightBps: 500, schemaId: h.SCHEMA_ON_BOARD },
          { milestoneId: h.CUSTOMS, weightBps: 2000, schemaId: h.SCHEMA_CUSTOMS },
          { milestoneId: h.ARRIVAL_QA, weightBps: 7500, schemaId: h.SCHEMA_ARRIVAL_QA },
        ],
      });
      const caps = [u(5000), u(25000), u(50000)];
      for (let i = 0; i < 3; i++) expect(await f.settlement.trancheFeeCapOf(ORDER, MILESTONES[i])).to.equal(caps[i]);
      await f.feeRouter.connect(f.admin).setGlobalFee(FEE, 50, 150);
      for (let i = 0; i < 3; i++) {
        await h.settleOk(f, ORDER, MILESTONES[i], { factHash: id("big" + i) });
        expect((await receiptOf(f, ORDER, MILESTONES[i])).fee).to.equal(caps[i]); // 10% is far above each cap
      }
    });

    it("if the fee router has no terms to give, the order is not funded at all (nothing is half-funded)", async function () {
      const f = await h.deployFixture();
      const router = await (await ethers.getContractFactory("FeeRouterMock")).deploy();
      const g = await variant(f, { feeRouter: router });
      await router.setTermsUnavailable(true);
      await expect(g.settlement.connect(f.operator).fundOrder(id("PO-V"), id("pay")))
        .to.be.revertedWithCustomError(router, "FeeCodeNotActive");
      expect(Number((await g.settlement.getOrder(id("PO-V"))).status)).to.equal(OrderStatus.CREATED);
      expect(await g.settlement.feeTermsOf(id("PO-V"))).to.deep.equal([false, 0n, 0n]);
      expect(await f.edsd.totalSupply()).to.equal(0n);
      await router.setTermsUnavailable(false);
      await g.settlement.connect(f.operator).fundOrder(id("PO-V"), id("pay"));
      expect(await g.settlement.feeTermsOf(id("PO-V"))).to.deep.equal([true, 50n, 150n]);
      expect(await f.edsd.totalLocked()).to.equal(h.PO_TOTAL);
    });
  });

  // ═════════════════════════════════════════════════════════════════════════════
  describe("F5: a lock belongs to the controller that minted it", function () {
    it("regression (review F5): a second controller can neither release, reclaim nor pre-empt TradeSettlement's locks", async function () {
      const f = await loadFixture(h.deployFixture);
      const ORDER = id("PO-X");
      await h.createAndFund(f, ORDER);
      const ts = await f.settlement.getAddress();
      // A second application is given the controller role (e.g. a v2 settlement, another product).
      const rogue = f.attacker;
      await f.edsd.connect(f.admin).grantRole(await f.edsd.CONTROLLER_ROLE(), rogue.address);
      // worst case: the rogue's own wallet may receive USDvf (D-30), so only the lock binding stops it
      await f.edsd.connect(f.admin).admitParticipant(rogue.address);
      const before = JSON.stringify(await h.moneyState(f, [ORDER]));

      // It cannot release the lock to itself …
      const lockId = h.subjectOf(ORDER, h.ON_BOARD);
      await expect(f.edsd.connect(rogue).release(lockId, [rogue.address], [u(90_000)]))
        .to.be.revertedWithCustomError(f.edsd, "LockNotLocked").withArgs(lockId, LockState.NONE);
      await expect(f.edsd.connect(rogue).release(lockId, [], []))
        .to.be.revertedWithCustomError(f.edsd, "LockNotLocked").withArgs(lockId, LockState.NONE);
      // … nor burn a supplier's tranche …
      const customs = h.subjectOf(ORDER, h.CUSTOMS);
      await expect(f.edsd.connect(rogue).reclaim(customs, id("r")))
        .to.be.revertedWithCustomError(f.edsd, "LockNotLocked").withArgs(customs, LockState.NONE);
      expect(JSON.stringify(await h.moneyState(f, [ORDER]))).to.equal(before);
      expect(await f.edsd.balanceOf(rogue.address)).to.equal(0n);
      expect(Number((await f.edsd.getLock(ts, lockId)).state)).to.equal(LockState.LOCKED);
      expect((await f.edsd.getLock(ts, lockId)).controller).to.equal(ts);

      // … nor squat a lock id so that an order can never be funded: the same id under another
      // controller is another lock.
      const ORDER2 = id("PO-Y");
      await h.createOrder(f, ORDER2);
      const squat = h.subjectOf(ORDER2, h.CUSTOMS);
      await f.edsd.connect(rogue).mintLocked(rogue.address, squat, 1n, id("squat"));
      await f.settlement.connect(f.operator).fundOrder(ORDER2, id("pay")); // not blocked
      const mine = await f.edsd.getLock(ts, squat);
      const theirs = await f.edsd.getLock(rogue.address, squat);
      expect([mine.controller, mine.holder, mine.amount, Number(mine.state)])
        .to.deep.equal([ts, f.supplier.address, u(120_000), LockState.LOCKED]);
      expect([theirs.controller, theirs.holder, theirs.amount, Number(theirs.state)])
        .to.deep.equal([rogue.address, rogue.address, 1n, LockState.LOCKED]);

      // TradeSettlement is not stuck: both orders settle and cancel as usual.
      await h.settleOk(f, ORDER, h.ON_BOARD);
      await f.settlement.connect(f.operator).cancelMilestone(ORDER, h.CUSTOMS, id("r"));
      await h.settleOk(f, ORDER2, h.CUSTOMS, { factHash: id("fact-2") });
      await f.settlement.connect(f.operator).cancelOrder(ORDER, id("r"));
      await f.settlement.connect(f.operator).cancelOrder(ORDER2, id("r"));
      expect(await f.gate.recordCount()).to.equal(2n);
      // … and the rogue's own lock was never touched by any of it, and frees only its own 1 unit.
      expect(Number((await f.edsd.getLock(rogue.address, squat)).state)).to.equal(LockState.LOCKED);
      expect(await f.edsd.totalLocked()).to.equal(1n);
      await f.edsd.connect(rogue).release(squat, [], []);
      expect(await f.edsd.freeBalanceOf(rogue.address)).to.equal(1n);
      expect(await f.edsd.totalLocked()).to.equal(0n);
    });

    it("TradeSettlement cannot touch another controller's lock either, and an id stays used within its controller", async function () {
      const f = await loadFixture(h.deployFixture);
      const [c1, c2] = [f.attacker, f.stranger];
      const edsd = f.edsd;
      for (const c of [c1, c2]) await edsd.connect(f.admin).grantRole(await edsd.CONTROLLER_ROLE(), c.address);
      const L = id("same-id");

      await expect(edsd.connect(c1).mintLocked(f.supplier.address, L, u(100), id("p1")))
        .to.emit(edsd, "LockedMint").withArgs(L, f.supplier.address, u(100), id("p1"), c1.address);
      await expect(edsd.connect(c2).mintLocked(f.supplier2.address, L, u(7), id("p2")))
        .to.emit(edsd, "LockedMint").withArgs(L, f.supplier2.address, u(7), id("p2"), c2.address);
      // within one controller the id is used, for good
      await expect(edsd.connect(c1).mintLocked(f.supplier.address, L, u(1), id("p")))
        .to.be.revertedWithCustomError(edsd, "LockIdAlreadyUsed").withArgs(L);
      expect(await edsd.totalLocked()).to.equal(u(107));
      // a controller that never used the id sees nothing under it
      const none = await edsd.getLock(f.recipient.address, L);
      expect([none.controller, none.holder, none.amount, Number(none.state)])
        .to.deep.equal([ethers.ZeroAddress, ethers.ZeroAddress, 0n, LockState.NONE]);

      // each acts on its own lock only
      await expect(edsd.connect(c1).release(L, [f.treasury.address], [u(1)]))
        .to.emit(edsd, "Released").withArgs(L, f.supplier.address, u(100), u(1), u(99), c1.address);
      expect(Number((await edsd.getLock(c2.address, L)).state)).to.equal(LockState.LOCKED);
      await expect(edsd.connect(c1).reclaim(L, id("r")))
        .to.be.revertedWithCustomError(edsd, "LockNotLocked").withArgs(L, LockState.RELEASED); // its own, already released
      await expect(edsd.connect(c2).reclaim(L, id("r")))
        .to.emit(edsd, "Reclaimed").withArgs(L, f.supplier2.address, u(7), id("r"), c2.address);
      expect(Number((await edsd.getLock(c1.address, L)).state)).to.equal(LockState.RELEASED);
      expect(Number((await edsd.getLock(c2.address, L)).state)).to.equal(LockState.RECLAIMED);
      await expect(edsd.connect(c2).mintLocked(f.supplier2.address, L, u(1), id("p")))
        .to.be.revertedWithCustomError(edsd, "LockIdAlreadyUsed").withArgs(L);
      expect(await edsd.totalLocked()).to.equal(0n);
      expect(await edsd.totalSupply()).to.equal(u(100));
    });

    it("the lock id TradeSettlement uses is still subjectOf(orderId, milestoneId), which is also the PoV subject", async function () {
      const f = await loadFixture(h.deployFixture);
      const ORDER = id("PO-S");
      await h.createAndFund(f, ORDER);
      const ts = await f.settlement.getAddress();
      for (const m of MILESTONES) {
        const subject = await f.settlement.subjectOf(ORDER, m);
        expect(subject).to.equal(h.subjectOf(ORDER, m));
        expect(Number((await f.edsd.getLock(ts, subject)).state)).to.equal(LockState.LOCKED);
      }
      await h.settleOk(f, ORDER, h.ON_BOARD);
      const ms = await f.settlement.getMilestone(ORDER, h.ON_BOARD);
      expect((await f.gate.getRecord(ms.recordId)).subject).to.equal(h.subjectOf(ORDER, h.ON_BOARD));
      expect(await f.gate.recordOf(h.TRADE_APP, h.subjectOf(ORDER, h.ON_BOARD))).to.equal(ms.recordId);
    });

    it("a revoked controller keeps no hold on its locks' ids, and a re-granted one finds them as it left them", async function () {
      const f = await loadFixture(h.deployFixture);
      const c = f.attacker;
      const role = await f.edsd.CONTROLLER_ROLE();
      await f.edsd.connect(f.admin).grantRole(role, c.address);
      await f.edsd.connect(c).mintLocked(f.supplier.address, id("L"), u(5), id("p"));
      await f.edsd.connect(f.admin).revokeRole(role, c.address);
      await expect(f.edsd.connect(c).release(id("L"), [], []))
        .to.be.revertedWithCustomError(f.edsd, "AccessControlUnauthorizedAccount");
      await expect(f.edsd.connect(c).reclaim(id("L"), id("r")))
        .to.be.revertedWithCustomError(f.edsd, "AccessControlUnauthorizedAccount");
      await f.edsd.connect(f.admin).grantRole(role, c.address);
      await f.edsd.connect(c).reclaim(id("L"), id("r"));
      expect(await f.edsd.totalSupply()).to.equal(0n);
    });
  });

  // ═════════════════════════════════════════════════════════════════════════════
  describe("F6: a fee recipient can never be the lock's holder", function () {
    it("EDSD.release reverts when a fee recipient is the holder, whatever the amount and position", async function () {
      const f = await loadFixture(h.deployFixture);
      const c = f.attacker;
      await f.edsd.connect(f.admin).grantRole(await f.edsd.CONTROLLER_ROLE(), c.address);
      await f.edsd.connect(c).mintLocked(f.supplier.address, id("L"), u(1000), id("p"));
      const S = f.supplier.address;
      for (const [recipients, amounts] of [
        [[S], [u(5)]],
        [[S], [0n]],
        [[f.treasury.address, S], [u(5), u(5)]],
        [[S, f.treasury.address], [0n, u(5)]],
      ]) {
        await expect(f.edsd.connect(c).release(id("L"), recipients, amounts))
          .to.be.revertedWithCustomError(f.edsd, "FeeRecipientIsHolder").withArgs(S);
      }
      expect(Number((await f.edsd.getLock(c.address, id("L"))).state)).to.equal(LockState.LOCKED);
      expect(await f.edsd.lockedOf(S)).to.equal(u(1000));
      expect(await f.edsd.balanceOf(f.treasury.address)).to.equal(0n);
      await f.edsd.connect(c).release(id("L"), [f.treasury.address], [u(5)]); // a real recipient works
    });

    it("regression (review F6): an order whose supplier is the treasury or the burn reserve cannot be created", async function () {
      const f = await loadFixture(h.deployFixture);
      for (const who of [f.treasury, f.burnReserve]) {
        await expect(h.createOrder(f, id("PO-SELF"), { supplier: who.address }))
          .to.be.revertedWithCustomError(f.settlement, "SupplierIsFeeRecipient").withArgs(who.address);
      }
      expect(await f.settlement.orderCount()).to.equal(0n);
      // The check follows the CURRENT recipients.
      await f.settlement.connect(f.admin).setTreasury(f.recipient.address);
      await expect(h.createOrder(f, id("PO-SELF"), { supplier: f.recipient.address }))
        .to.be.revertedWithCustomError(f.settlement, "SupplierIsFeeRecipient").withArgs(f.recipient.address);
      await h.createOrder(f, id("PO-OLD-TREASURY"), { supplier: f.treasury.address }); // no longer a recipient
    });

    it("setTreasury / setBurnReserve still refuse the zero address and the EDSD contract", async function () {
      const f = await loadFixture(h.deployFixture);
      const s = f.settlement.connect(f.admin);
      const edsd = await f.edsd.getAddress();
      for (const set of ["setTreasury", "setBurnReserve"]) {
        await expect(s[set](ethers.ZeroAddress)).to.be.revertedWithCustomError(f.settlement, "ZeroAddress");
        await expect(s[set](edsd)).to.be.revertedWithCustomError(f.settlement, "InvalidRecipient").withArgs(edsd);
      }
      expect(await f.settlement.treasury()).to.equal(f.treasury.address);
      expect(await f.settlement.burnReserve()).to.equal(f.burnReserve.address);
    });

    for (const [name, setter] of [["treasury", "setTreasury"], ["burn reserve", "setBurnReserve"]]) {
      it(`a supplier that LATER becomes the ${name}: settle reverts loudly, cancel still works, and the admin fixes it by changing the ${name}`, async function () {
        const f = await loadFixture(h.deployFixture);
        const ORDER = id("PO-LATER");
        await h.createAndFund(f, ORDER);
        await h.settleOk(f, ORDER, h.ON_BOARD); // fine so far
        // The admin points the fee recipient at the supplier of an open order (nothing can check this).
        await f.settlement.connect(f.admin)[setter](f.supplier.address);

        const ev = await h.evidenceFor(f, ORDER, h.CUSTOMS, { factHash: id("fact-c") });
        const before = JSON.stringify(await h.moneyState(f, [ORDER]));
        // Loud: a revert naming the cause, not a settlement whose receipt reports a fee nobody received.
        await expect(h.settleWith(f, ORDER, h.CUSTOMS, ev))
          .to.be.revertedWithCustomError(f.edsd, "FeeRecipientIsHolder").withArgs(f.supplier.address);
        // Nothing was recorded anywhere: no PoV record, no spent fact, no state.
        expect(JSON.stringify(await h.moneyState(f, [ORDER]))).to.equal(before);
        expect(Number((await f.settlement.getMilestone(ORDER, h.CUSTOMS)).status)).to.equal(MilestoneStatus.PENDING);

        // Unwinding does not depend on the fee recipients.
        await f.settlement.connect(f.operator).cancelMilestone(ORDER, h.ARRIVAL_QA, id("refund"));
        expect(Number((await f.settlement.getMilestone(ORDER, h.ARRIVAL_QA)).status)).to.equal(MilestoneStatus.CANCELLED);

        // The fix: the admin sets another address; the very same evidence then settles.
        await f.settlement.connect(f.admin)[setter](f.recipient.address);
        await h.settleWith(f, ORDER, h.CUSTOMS, ev);
        const r = await receiptOf(f, ORDER, h.CUSTOMS);
        expect(r.fee).to.equal(u(600));
        expect(await f.edsd.balanceOf(f.recipient.address)).to.equal(u(300)); // its half really arrived
        expect(Number((await f.settlement.getOrder(ORDER)).status)).to.equal(OrderStatus.COMPLETED);
        // what the supplier holds is exactly what its receipts say
        const r0 = await receiptOf(f, ORDER, h.ON_BOARD);
        expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(r0.netToSupplier + r.netToSupplier);
      });
    }

    it("cancelOrder also works while the supplier is a fee recipient", async function () {
      const f = await loadFixture(h.deployFixture);
      const ORDER = id("PO-LATER-2");
      await h.createAndFund(f, ORDER);
      await f.settlement.connect(f.admin).setTreasury(f.supplier.address);
      await f.settlement.connect(f.operator).cancelOrder(ORDER, id("refund"));
      expect(await f.edsd.totalSupply()).to.equal(0n);
      expect(Number((await f.settlement.getOrder(ORDER)).status)).to.equal(OrderStatus.CANCELLED);
    });
  });

  // ═════════════════════════════════════════════════════════════════════════════
  describe("F7 (documented trust model): role grants take effect at once", function () {
    it("the EDSD admin can make itself CONTROLLER and mint free EDSD with no order, gate or PoV — adminDelay protects only the hand-over, so the admin must be a multisig", async function () {
      const f = await loadFixture(h.deployFixture);
      expect(await f.edsd.defaultAdminDelay()).to.equal(BigInt(h.ADMIN_DELAY)); // two days
      await expect(f.edsd.connect(f.admin).grantRole(await f.edsd.CONTROLLER_ROLE(), f.admin.address))
        .to.emit(f.edsd, "RoleGranted"); // the one thing a monitor can watch
      // The closed loop (D-30) is no protection against the admin either: it admits whom it likes.
      await expect(f.edsd.connect(f.admin).mintLocked(f.admin.address, id("any"), u(1_000_000_000), id("none")))
        .to.be.revertedWithCustomError(f.edsd, "RecipientNotParticipant");
      await expect(f.edsd.connect(f.admin).admitParticipants([f.admin.address, f.stranger.address]))
        .to.emit(f.edsd, "ParticipantSet"); // watchable too
      await f.edsd.connect(f.admin).mintLocked(f.admin.address, id("any"), u(1_000_000_000), id("none"));
      await f.edsd.connect(f.admin).release(id("any"), [], []);
      await f.edsd.connect(f.admin).transfer(f.stranger.address, u(1_000_000_000));
      expect(await f.edsd.balanceOf(f.stranger.address)).to.equal(u(1_000_000_000));
      expect(await f.gate.recordCount()).to.equal(0n);
      // Nobody but the admin can grant the role.
      for (const who of [f.operator, f.guardian, f.stranger]) {
        await expect(f.edsd.connect(who).grantRole(await f.edsd.CONTROLLER_ROLE(), who.address))
          .to.be.revertedWithCustomError(f.edsd, "AccessControlUnauthorizedAccount").withArgs(who.address, ADMIN_ROLE);
      }
    });
  });

  // ═════════════════════════════════════════════════════════════════════════════
  describe("F8: the default admin cannot be renounced or handed to the zero address", function () {
    for (const name of ["edsd", "settlement"]) {
      it(`${name}: beginDefaultAdminTransfer(0) and renounceRole both revert; a real hand-over still works`, async function () {
        const f = await loadFixture(h.deployFixture);
        const c = f[name];
        await expect(c.connect(f.admin).beginDefaultAdminTransfer(ethers.ZeroAddress))
          .to.be.revertedWithCustomError(c, "DefaultAdminRequired");
        expect((await c.pendingDefaultAdmin())[0]).to.equal(ethers.ZeroAddress);
        expect((await c.pendingDefaultAdmin())[1]).to.equal(0n); // nothing was scheduled
        await expect(c.connect(f.admin).renounceRole(ADMIN_ROLE, f.admin.address))
          .to.be.revertedWithCustomError(c, "DefaultAdminRequired");
        // not with a real transfer pending and its delay over either
        await c.connect(f.admin).beginDefaultAdminTransfer(f.recipient.address);
        await time.increase(h.ADMIN_DELAY + 1);
        await expect(c.connect(f.admin).renounceRole(ADMIN_ROLE, f.admin.address))
          .to.be.revertedWithCustomError(c, "DefaultAdminRequired");
        // nobody can renounce it on the admin's behalf, and it cannot be revoked
        await expect(c.connect(f.stranger).renounceRole(ADMIN_ROLE, f.admin.address))
          .to.be.revertedWithCustomError(c, "DefaultAdminRequired");
        await expect(c.connect(f.admin).revokeRole(ADMIN_ROLE, f.admin.address))
          .to.be.revertedWithCustomError(c, "AccessControlEnforcedDefaultAdminRules");
        expect(await c.defaultAdmin()).to.equal(f.admin.address);

        await c.connect(f.recipient).acceptDefaultAdminTransfer();
        expect(await c.defaultAdmin()).to.equal(f.recipient.address);
        await expect(c.connect(f.recipient).renounceRole(ADMIN_ROLE, f.recipient.address))
          .to.be.revertedWithCustomError(c, "DefaultAdminRequired");
        // other roles can still be given up by their holder
        await c.connect(f.guardian).renounceRole(await c.PAUSER_ROLE(), f.guardian.address);
        expect(await c.hasRole(await c.PAUSER_ROLE(), f.guardian.address)).to.equal(false);
      });
    }

    it("regression (review F8): a pause can no longer be made permanent — there is always an admin to lift it and to revoke the pauser", async function () {
      const f = await loadFixture(h.deployFixture);
      const ORDER = id("PO-R");
      await h.createAndFund(f, ORDER);
      await h.settleOk(f, ORDER, h.ON_BOARD);
      // The review's sequence: schedule a hand-over to nobody, wait, renounce, then pause for ever.
      await expect(f.edsd.connect(f.admin).beginDefaultAdminTransfer(ethers.ZeroAddress))
        .to.be.revertedWithCustomError(f.edsd, "DefaultAdminRequired");
      await time.increase(h.ADMIN_DELAY + 1);
      await expect(f.edsd.connect(f.admin).renounceRole(ADMIN_ROLE, f.admin.address))
        .to.be.revertedWithCustomError(f.edsd, "DefaultAdminRequired");
      expect(await f.edsd.defaultAdmin()).to.equal(f.admin.address);

      await f.edsd.connect(f.guardian).pause();
      await f.settlement.connect(f.guardian).pause();
      await expect(f.edsd.connect(f.supplier).transfer(f.recipient.address, 1n))
        .to.be.revertedWithCustomError(f.edsd, "EnforcedPause");
      // The admin is still there: it removes the guardian and lifts both pauses.
      await f.edsd.connect(f.admin).revokeRole(await f.edsd.PAUSER_ROLE(), f.guardian.address);
      await f.edsd.connect(f.admin).unpause();
      await f.settlement.connect(f.admin).unpause();
      await f.edsd.connect(f.supplier).transfer(f.recipient.address, 1n);
      await h.settleOk(f, ORDER, h.CUSTOMS);
      await expect(f.edsd.connect(f.guardian).pause())
        .to.be.revertedWithCustomError(f.edsd, "AccessControlUnauthorizedAccount");
    });
  });

  // ═════════════════════════════════════════════════════════════════════════════
  // A second TradeSettlement for the same application, wired to a mock in place of the gate, EDSD
  // or the fee router, with one CREATED order `PO-V`. Evidence for it is signed for that instance.
  async function variant(f, { gate, edsd, feeRouter }) {
    const settlement = await (await ethers.getContractFactory("TradeSettlement")).deploy(
      await (gate ?? f.gate).getAddress(),
      await (edsd ?? f.edsd).getAddress(),
      await (feeRouter ?? f.feeRouter).getAddress(),
      h.TRADE_APP, f.admin.address, h.ADMIN_DELAY, f.treasury.address, f.burnReserve.address
    );
    const address = await settlement.getAddress();
    await f.registry.connect(f.appOwner).setConsumer(h.TRADE_APP, address, true);
    await settlement.connect(f.admin).grantRole(await settlement.OPERATOR_ROLE(), f.operator.address);
    if (!edsd) await f.edsd.connect(f.admin).grantRole(await f.edsd.CONTROLLER_ROLE(), address);
    const g = { ...f, settlement, variantAddress: address };
    await h.createOrder(g, id("PO-V"));
    return g;
  }
  const evidence = (g, milestoneId, opts = {}) =>
    h.evidenceFor(g, id("PO-V"), milestoneId, { consumer: g.variantAddress, ...opts });

  describe("defensive: InvalidFeeQuote (a fee router that returns nonsense)", function () {
    async function withMockRouter() {
      const f = await h.deployFixture();
      const router = await (await ethers.getContractFactory("FeeRouterMock")).deploy();
      const g = await variant(f, { feeRouter: router });
      await g.settlement.connect(f.operator).fundOrder(id("PO-V"), id("pay"));
      return { ...g, router };
    }

    it("a fee above the tranche reverts the settlement and leaves nothing behind", async function () {
      const g = await loadFixture(withMockRouter);
      const ev = await evidence(g, h.ON_BOARD);
      const before = JSON.stringify(await h.moneyState(g, [id("PO-V")]));
      await g.router.setResult(u(90_000) + 1n, u(45_000) + 1n, u(45_000));
      await expect(h.settleWith(g, id("PO-V"), h.ON_BOARD, ev))
        .to.be.revertedWithCustomError(g.settlement, "InvalidFeeQuote")
        .withArgs(u(90_000) + 1n, u(45_000) + 1n, u(45_000), u(90_000));
      expect(JSON.stringify(await h.moneyState(g, [id("PO-V")]))).to.equal(before); // no record, no spent fact
    });

    it("shares that do not add up to the fee revert, in either direction", async function () {
      const g = await loadFixture(withMockRouter);
      const ev = await evidence(g, h.ON_BOARD);
      for (const [fee, t, b] of [[u(450), u(225), u(224)], [u(450), u(226), u(225)], [0n, 1n, 0n], [u(450), 0n, 0n]]) {
        await g.router.setResult(fee, t, b);
        await expect(h.settleWith(g, id("PO-V"), h.ON_BOARD, ev))
          .to.be.revertedWithCustomError(g.settlement, "InvalidFeeQuote").withArgs(fee, t, b, u(90_000));
      }
      expect(await g.gate.recordCount()).to.equal(0n);
    });

    it("a consistent answer is paid out exactly, including a fee of the whole tranche", async function () {
      const g = await loadFixture(withMockRouter);
      await g.router.setResult(u(450), u(300), u(150)); // adds up, split not in half: accepted as given
      await h.settleWith(g, id("PO-V"), h.ON_BOARD, await evidence(g, h.ON_BOARD));
      expect(await g.edsd.balanceOf(g.treasury.address)).to.equal(u(300));
      expect(await g.edsd.balanceOf(g.burnReserve.address)).to.equal(u(150));
      await g.router.setResult(u(120_000), u(60_000), u(60_000)); // the whole tranche
      await h.settleWith(g, id("PO-V"), h.CUSTOMS, await evidence(g, h.CUSTOMS));
      const r = await g.settlement.getReceipt((await g.settlement.getMilestone(id("PO-V"), h.CUSTOMS)).receiptId);
      expect([r.fee, r.netToSupplier, r.treasuryAmount, r.burnReserveAmount])
        .to.deep.equal([u(120_000), 0n, u(60_000), u(60_000)]);
      expect(await g.edsd.freeBalanceOf(g.supplier.address)).to.equal(u(89_550));
    });

    it("a per-tranche cap too large to store is kept as the largest that fits (a cap can only lower a fee)", async function () {
      const f = await h.deployFixture();
      const router = await (await ethers.getContractFactory("FeeRouterMock")).deploy();
      await router.setTerms(77, 99, 1n << 200n);
      const g = await variant(f, { feeRouter: router });
      await expect(g.settlement.connect(f.operator).fundOrder(id("PO-V"), id("pay")))
        .to.emit(g.settlement, "OrderFeeTermsFixed").withArgs(id("PO-V"), 77, 99);
      expect(await g.settlement.trancheFeeCapOf(id("PO-V"), h.ON_BOARD)).to.equal((1n << 96n) - 1n);
      expect(await g.settlement.feeTermsOf(id("PO-V"))).to.deep.equal([true, 77n, 99n]);
    });
  });

  describe("defensive: ReleaseMismatch (an EDSD that reports a different net)", function () {
    async function withMisreportingToken() {
      const f = await h.deployFixture();
      const token = await (await ethers.getContractFactory("MisreportingEDSDMock")).deploy();
      const g = await variant(f, { edsd: token });
      await g.settlement.connect(f.operator).fundOrder(id("PO-V"), id("pay"));
      return { ...g, token };
    }

    it("the settlement reverts, and with it the PoV record and the spent fact", async function () {
      const g = await loadFixture(withMisreportingToken);
      const ev = await evidence(g, h.ON_BOARD);
      for (const shortfall of [1n, u(1), u(89_550)]) {
        await g.token.setShortfall(shortfall);
        await expect(h.settleWith(g, id("PO-V"), h.ON_BOARD, ev))
          .to.be.revertedWithCustomError(g.settlement, "ReleaseMismatch").withArgs(u(89_550), u(89_550) - shortfall);
      }
      expect(await g.gate.recordCount()).to.equal(0n);
      expect(await g.ledger.claimCount()).to.equal(0n);
      expect(await g.settlement.receiptCount()).to.equal(0n);
      expect(await g.token.releases()).to.equal(0n);
      expect(Number((await g.settlement.getMilestone(id("PO-V"), h.ON_BOARD)).status)).to.equal(MilestoneStatus.PENDING);
      expect((await g.settlement.getOrder(id("PO-V"))).feesCharged).to.equal(0n);
    });

    it("an honest net settles, with the same evidence", async function () {
      const g = await loadFixture(withMisreportingToken);
      const ev = await evidence(g, h.ON_BOARD);
      await g.token.setShortfall(1n);
      await expect(h.settleWith(g, id("PO-V"), h.ON_BOARD, ev)).to.be.revertedWithCustomError(g.settlement, "ReleaseMismatch");
      await g.token.setShortfall(0n);
      await expect(h.settleWith(g, id("PO-V"), h.ON_BOARD, ev)).to.emit(g.settlement, "MilestoneSettled");
      expect(await g.token.releases()).to.equal(1n);
      expect(await g.gate.recordCount()).to.equal(1n);
    });
  });

  describe("defensive: GatePassWithoutRecord (a gate that says PASS and names no record)", function () {
    async function withPassingGate() {
      const f = await h.deployFixture();
      const gate = await (await ethers.getContractFactory("PassingGateMock")).deploy(await f.registry.getAddress());
      const g = await variant(f, { gate });
      await g.settlement.connect(f.operator).fundOrder(id("PO-V"), id("pay"));
      return { ...g, mockGate: gate };
    }

    it("PASS with a zero record id reverts: nothing is released without a record to point at", async function () {
      const g = await loadFixture(withPassingGate);
      await expect(g.settlement.connect(g.stranger).settle(id("PO-V"), h.ON_BOARD, id("pov"), id("fact"), []))
        .to.be.revertedWithCustomError(g.settlement, "GatePassWithoutRecord");
      expect(await g.mockGate.verifyCalls()).to.equal(0n); // reverted with everything else
      expect(await g.edsd.lockedOf(g.supplier.address)).to.equal(h.PO_TOTAL);
      expect(await g.edsd.freeBalanceOf(g.supplier.address)).to.equal(0n);
      expect(await g.settlement.receiptCount()).to.equal(0n);
      expect(Number((await g.settlement.getMilestone(id("PO-V"), h.ON_BOARD)).status)).to.equal(MilestoneStatus.PENDING);
    });

    it("the same gate naming a record settles (the check is about the record id, nothing else)", async function () {
      const g = await loadFixture(withPassingGate);
      await g.mockGate.setNextRecordId(id("record-1"));
      await expect(g.settlement.connect(g.stranger).settle(id("PO-V"), h.ON_BOARD, id("pov"), id("fact"), []))
        .to.emit(g.settlement, "MilestoneSettled");
      const ms = await g.settlement.getMilestone(id("PO-V"), h.ON_BOARD);
      expect(ms.recordId).to.equal(id("record-1"));
      expect(await g.edsd.freeBalanceOf(g.supplier.address)).to.equal(u(89_550));
    });
  });

  // ═════════════════════════════════════════════════════════════════════════════
  describe("the fact-type allowance is withdrawn while an order is open", function () {
    it("settle is rejected without reverting (FAIL_INCOMPLETE / E_FACT_TYPE_NOT_ALLOWED), nothing moves, cancel works, and re-allowing restores it", async function () {
      const f = await loadFixture(h.deployFixture);
      const ORDER = id("PO-FT");
      await h.createAndFund(f, ORDER);
      await h.settleOk(f, ORDER, h.ON_BOARD);
      // The network admin withdraws the application's right to claim bills of lading.
      await f.registry.connect(f.admin).setFactTypeApplication(h.FACT_BOL, h.TRADE_APP, false);

      const ev = await h.evidenceFor(f, ORDER, h.CUSTOMS);
      const before = JSON.stringify(await h.moneyState(f, [ORDER]));
      const result = await h.settleResult(f, ORDER, h.CUSTOMS, ev);
      expect([result[0], Number(result[1]), result[2]]).to.deep.equal([false, Outcome.FAIL_INCOMPLETE, ethers.ZeroHash]);
      const tx = await h.settleWith(f, ORDER, h.CUSTOMS, ev);
      await expect(tx).to.emit(f.settlement, "SettlementRejected")
        .withArgs(ORDER, h.CUSTOMS, Outcome.FAIL_INCOMPLETE, "E_FACT_TYPE_NOT_ALLOWED");
      await expect(tx).to.not.emit(f.settlement, "MilestoneSettled");
      await expect(tx).to.not.emit(f.edsd, "Released");
      expect(JSON.stringify(await h.moneyState(f, [ORDER]))).to.equal(before);

      // Orders can still be created, funded and unwound meanwhile.
      await h.createAndFund(f, id("PO-FT-2"));
      await f.settlement.connect(f.operator).cancelMilestone(ORDER, h.ARRIVAL_QA, id("refund"));
      await f.settlement.connect(f.operator).cancelOrder(id("PO-FT-2"), id("refund"));

      // The milestone that already settled keeps its receipt.
      const r0 = await receiptOf(f, ORDER, h.ON_BOARD);
      expect(r0.netToSupplier).to.equal(u(89_550));

      // Re-allowed: the same evidence settles and the order completes.
      await f.registry.connect(f.admin).setFactTypeApplication(h.FACT_BOL, h.TRADE_APP, true);
      await expect(h.settleWith(f, ORDER, h.CUSTOMS, ev)).to.emit(f.settlement, "MilestoneSettled");
      expect(Number((await f.settlement.getOrder(ORDER)).status)).to.equal(OrderStatus.COMPLETED);
    });
  });

  // ═════════════════════════════════════════════════════════════════════════════
  describe("defences the review could not break (kept as evidence)", function () {
    it("HELD: 32 milestones on an order of 2^160 - 1 all settle; counters, packed amounts and receipts are exact (no truncation)", async function () {
      this.timeout(120000);
      const f = await loadFixture(h.deployFixture);
      const ORDER = id("PO-MAX");
      const TOTAL = (1n << 160n) - 1n;
      const milestones = [];
      for (let i = 0; i < 32; i++) {
        milestones.push({ milestoneId: id("M" + i), weightBps: i === 31 ? 10000 - 31 * 312 : 312, schemaId: h.SCHEMA_ON_BOARD });
      }
      await h.createAndFund(f, ORDER, { totalValue: TOTAL, milestones });
      expect(await f.edsd.lockedOf(f.supplier.address)).to.equal(TOTAL);
      let gross = 0n, net = 0n, fee = 0n;
      for (let i = 0; i < 32; i++) {
        const { tx } = await h.settleOk(f, ORDER, id("M" + i), { factHash: id("fact" + i) });
        const ms = await f.settlement.getMilestone(ORDER, id("M" + i));
        const r = await f.settlement.getReceipt(ms.receiptId);
        await expect(tx).to.emit(f.settlement, "MilestoneSettled")
          .withArgs(ORDER, id("M" + i), ms.receiptId, ms.recordId, f.supplier.address, r.trancheGross, r.fee, r.netToSupplier);
        expect(r.trancheGross).to.equal(ms.amount);
        expect(await f.settlement.trancheFeeCapOf(ORDER, id("M" + i))).to.equal(u(50_000));
        expect(r.fee).to.equal(u(50_000)); // top tier cap
        expect(r.treasuryAmount).to.equal(u(25_000));
        expect(r.burnReserveAmount).to.equal(u(25_000));
        gross += r.trancheGross; net += r.netToSupplier; fee += r.fee;
        const o = await f.settlement.getOrder(ORDER);
        expect(o.openCount).to.equal(BigInt(31 - i));
        expect(o.milestoneCount).to.equal(32n);
        expect(o.supplier).to.equal(f.supplier.address);
        expect(Number(o.status)).to.equal(i === 31 ? OrderStatus.COMPLETED : OrderStatus.FUNDED);
        expect(await f.settlement.feeTermsOf(ORDER)).to.deep.equal([true, 50n, 150n]);
      }
      expect(gross).to.equal(TOTAL);
      expect(net + fee).to.equal(TOTAL);
      expect(await f.edsd.balanceOf(f.supplier.address)).to.equal(net);
      expect(await f.edsd.lockedOf(f.supplier.address)).to.equal(0n);
      expect(await f.edsd.totalSupply()).to.equal(TOTAL);
      expect((await f.settlement.getOrder(ORDER)).feesCharged).to.equal(fee);
    });

    it("HELD: a holder verifier cannot re-enter or change state (STATICCALL) — a verifier that writes, and one whose code is removed later, only make requestRedemption revert; one without code is refused by the setter (D-29)", async function () {
      const f = await loadFixture(h.deployFixture);
      const ORDER = id("PO-V");
      await h.createAndFund(f, ORDER);
      await h.settleOk(f, ORDER, h.ON_BOARD);
      // runtime: PUSH1 1 PUSH1 0 SSTORE STOP — any state change
      await ethers.provider.send("hardhat_setCode", [f.recipient.address, "0x600160005500"]);
      await f.edsd.connect(f.admin).setHolderVerifier(f.recipient.address);
      await expect(f.edsd.connect(f.supplier).requestRedemption(u(1), id("iban"))).to.be.reverted;
      await expect(f.edsd.connect(f.admin).setHolderVerifier(f.stranger.address)) // an EOA: refused by the setter (D-29)
        .to.be.revertedWithCustomError(f.edsd, "VerifierNotContract").withArgs(f.stranger.address);
      await ethers.provider.send("hardhat_setCode", [f.recipient.address, "0x"]); // the verifier's code goes away
      await expect(f.edsd.connect(f.supplier).requestRedemption(u(1), id("iban"))).to.be.reverted;
      // transfers, settlement and unwinding do not consult the verifier
      await f.edsd.connect(f.supplier).transfer(f.supplier2.address, u(1));
      await h.settleOk(f, ORDER, h.CUSTOMS);
      await f.settlement.connect(f.operator).cancelOrder(ORDER, id("r"));
    });

    it("HELD: with TradeSettlement, EDSD and the gate paused in every combination, genuine evidence moves nothing; unwinding always works; the same milestone settles after unpause", async function () {
      const f = await loadFixture(h.deployFixture);
      for (let mask = 1; mask < 8; mask++) {
        const ORDER = id("PO-P" + mask);
        await h.createAndFund(f, ORDER);
        if (mask & 1) await f.settlement.connect(f.guardian).pause();
        if (mask & 2) await f.edsd.connect(f.guardian).pause();
        if (mask & 4) await f.gate.connect(f.guardian).pause();
        const before = JSON.stringify(await h.moneyState(f, [ORDER]));
        const ev = await h.evidenceFor(f, ORDER, h.ON_BOARD, { factHash: id("f" + mask) });
        await expect(h.settleWith(f, ORDER, h.ON_BOARD, ev)).to.be.reverted;
        expect(JSON.stringify(await h.moneyState(f, [ORDER]))).to.equal(before);
        await f.settlement.connect(f.operator).cancelMilestone(ORDER, h.CUSTOMS, id("r"));
        if (mask & 1) await f.settlement.connect(f.admin).unpause();
        if (mask & 2) await f.edsd.connect(f.admin).unpause();
        if (mask & 4) await f.gate.connect(f.admin).unpause();
        await h.settleWith(f, ORDER, h.ON_BOARD, ev);
        expect(Number((await f.settlement.getMilestone(ORDER, h.ON_BOARD)).status)).to.equal(MilestoneStatus.SETTLED);
        await f.settlement.connect(f.operator).cancelOrder(ORDER, id("r"));
        await f.edsd.connect(f.supplier).transfer(f.supplier2.address, await f.edsd.balanceOf(f.supplier.address));
      }
      expect(await f.edsd.totalLocked()).to.equal(0n);
    });
  });
});
