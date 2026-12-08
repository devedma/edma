// Sub-supplier allocations of market orders (design task L1.1): allocate, accept, revoke, their
// limits and participant rules, and settlement paying every accepted allocation in the same
// release as the main supplier; lapse, cancellation, freeze, pauses, reentrancy and reclaimFor.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const { anyValue } = require("@nomicfoundation/hardhat-chai-matchers/withArgs");
const m = require("../helpers/market");

const {
  id, u, Outcome, OrderStatus, MilestoneStatus, LockState, TRADE_APP, ADMIN_DELAY,
  ORG_INSPECTOR, ORG_INSPECTOR2, SCHEMA_MARKET, M1, M2,
  AllocationStatus: AS, RevokeReason: RR,
  marketFixture, createMarket, fundMarket, createAndFundMarket, marketEvidence, settleMarket, settleWith,
  allocate, subjectOf, centFee, centSplit,
} = m;

const ORDER = id("MKT-A");
const ref = (s) => id(`ref:${s}`);
const PREDEPLOY_BRIDGE = "0x4200000000000000000000000000000000000010";

async function funded() {
  const f = await marketFixture();
  await createAndFundMarket(f, ORDER); // two lots of 500,000.00, release fee 0, transfer fee 1%
  return f;
}

const statuses = async (f, order, mid) => (await f.settlement.getAllocations(order, mid)).map((a) => Number(a.status));

describe("Marketplace / allocations (L1.1)", function () {
  describe("allocate", function () {
    it("records an OFFERED allocation, no token moves, returns its index, emits", async function () {
      const f = await loadFixture(funded);
      const s = f.settlement;
      const [a, b] = f.subs;
      const supplyBefore = await f.edsd.totalSupply();
      expect(await s.connect(f.operator).allocate.staticCall(ORDER, M1, a, u(100_000), false, ethers.ZeroHash)).to.equal(0n);
      await expect(allocate(f, ORDER, M1, a, u(100_000), false))
        .to.emit(s, "AllocationOffered").withArgs(ORDER, M1, 0, a, u(100_000), false, ethers.ZeroHash);
      await expect(allocate(f, ORDER, M1, b, u(50_000), true, ref("b")))
        .to.emit(s, "AllocationOffered").withArgs(ORDER, M1, 1, b, u(50_000), true, ref("b"));
      const list = await s.getAllocations(ORDER, M1);
      expect(list.map((x) => [x.subSupplier, Number(x.status), x.amount])).to.deep.equal([
        [a, AS.OFFERED, u(100_000)], [b, AS.ACCEPTED, u(50_000)],
      ]);
      const mm = await s.getMarketMilestone(ORDER, M1);
      expect([mm.allocatedLive, mm.allocationCount, mm.transferFee]).to.deep.equal([u(150_000), 2n, 0n]);
      // per milestone: the other lot is untouched
      expect((await s.getMarketMilestone(ORDER, M2)).allocatedLive).to.equal(0n);
      // nothing moved
      expect(await f.edsd.totalSupply()).to.equal(supplyBefore);
      expect(await f.edsd.balanceOf(a)).to.equal(0n);
      expect(await f.edsd.lockedOf(f.supplier.address)).to.equal(u(1_000_000));
    });

    it("accepted = true needs a non-zero reference", async function () {
      const f = await loadFixture(funded);
      await expect(allocate(f, ORDER, M1, f.subs[0], u(1), true, ethers.ZeroHash))
        .to.be.revertedWithCustomError(f.settlement, "ZeroReference");
    });

    it("rule 1: only admitted participants (or anyone once transfers are open)", async function () {
      const f = await loadFixture(funded);
      const s = f.settlement;
      await expect(allocate(f, ORDER, M1, f.stranger.address, u(1)))
        .to.be.revertedWithCustomError(s, "SubSupplierNotParticipant").withArgs(f.stranger.address);
      await f.edsd.connect(f.admin).openTransfers();
      await expect(allocate(f, ORDER, M1, f.stranger.address, u(1))).to.emit(s, "AllocationOffered");
    });

    it("refuses the supplier, the treasury, the burn reserve, EDSD, the settlement contract, its module, predeploys and zero", async function () {
      const f = await loadFixture(funded);
      const s = f.settlement;
      // admit what can be admitted, so that only the allocation rule can refuse them
      await f.edsd.connect(f.admin).admitParticipants([await s.getAddress(), await s.marketModule()]);
      const bad = [
        f.supplier.address, f.treasury.address, f.burnReserve.address, await f.edsd.getAddress(), await s.getAddress(),
        await s.marketModule(), PREDEPLOY_BRIDGE, "0x4200000000000000000000000000000000000000",
        "0x42000000000000000000000000000000000007fF", ethers.ZeroAddress,
      ];
      for (const x of bad) {
        await expect(allocate(f, ORDER, M1, x, u(1)), x).to.be.revertedWithCustomError(s, "SubSupplierNotAllowed").withArgs(ethers.getAddress(x));
      }
      // just outside the predeploy range is an ordinary address
      const outside = "0x4200000000000000000000000000000000000800";
      await f.edsd.connect(f.admin).admitParticipant(outside);
      await expect(allocate(f, ORDER, M1, outside, u(1))).to.emit(s, "AllocationOffered");
    });

    it("refuses a second live allocation of the same sub-supplier on the milestone; after revoke it may be offered again; another milestone is separate", async function () {
      const f = await loadFixture(funded);
      const s = f.settlement;
      const a = f.subs[0];
      await allocate(f, ORDER, M1, a, u(1), false);
      await expect(allocate(f, ORDER, M1, a, u(2), false)).to.be.revertedWithCustomError(s, "DuplicateSubSupplier").withArgs(a);
      await s.connect(f.operator).acceptAllocation(ORDER, M1, 0, ref("a"));
      await expect(allocate(f, ORDER, M1, a, u(2), true)).to.be.revertedWithCustomError(s, "DuplicateSubSupplier");
      await allocate(f, ORDER, M2, a, u(2), true); // rule 2: per milestone
      await s.connect(f.operator).revokeAllocation(ORDER, M1, 0, RR.SUB_SUPPLIER_CONSENT, ref("a-out"));
      await expect(allocate(f, ORDER, M1, a, u(3), false)).to.emit(s, "AllocationOffered").withArgs(ORDER, M1, 1, a, u(3), false, ethers.ZeroHash);
    });

    it("amount: zero, above uint88, not whole cents (1 and 9,999 base units)", async function () {
      const f = await loadFixture(funded);
      const s = f.settlement;
      const cm = await ethers.getContractFactory("CentMathHarness");
      const a = f.subs[0];
      await expect(allocate(f, ORDER, M1, a, 0n)).to.be.revertedWithCustomError(s, "ZeroAmount");
      const tooBig = (1n << 88n);
      await expect(allocate(f, ORDER, M1, a, tooBig)).to.be.revertedWithCustomError(s, "AllocationTooLarge").withArgs(tooBig);
      await expect(allocate(f, ORDER, M1, a, 1n)).to.be.revertedWithCustomError(cm, "NotWholeCents").withArgs(1n);
      await expect(allocate(f, ORDER, M1, a, 9_999n)).to.be.revertedWithCustomError(cm, "NotWholeCents").withArgs(9_999n);
      await expect(allocate(f, ORDER, M1, a, 10_000n)).to.emit(s, "AllocationOffered");
    });

    it("rule 3: Σ live ≤ tranche − release fee: exactly the tranche fits, one cent more does not, revoke frees capacity", async function () {
      const f = await loadFixture(funded);
      const s = f.settlement;
      const [a, b, c] = f.subs;
      await allocate(f, ORDER, M1, a, u(300_000), false);
      await allocate(f, ORDER, M1, b, u(200_000), true);
      await expect(allocate(f, ORDER, M1, c, u("0.01")))
        .to.be.revertedWithCustomError(s, "AllocationExceedsTranche").withArgs(u("0.01"), 0n);
      await s.connect(f.operator).revokeAllocation(ORDER, M1, 0, RR.OFFER_WITHDRAWN, ethers.ZeroHash);
      expect((await s.getMarketMilestone(ORDER, M1)).allocatedLive).to.equal(u(200_000));
      await expect(allocate(f, ORDER, M1, c, u(300_000) + 10_000n))
        .to.be.revertedWithCustomError(s, "AllocationExceedsTranche").withArgs(u(300_000) + 10_000n, u(300_000));
      await allocate(f, ORDER, M1, c, u(300_000), true);
    });

    it("rule 3 with a non-zero release fee: capacity is the tranche minus CentMath.fee at the order's rate", async function () {
      const f = await loadFixture(marketFixture);
      await f.feeRouter.connect(f.admin).setGlobalFee(m.FEE_MARKET_RELEASE, 50, 150);
      await createMarket(f, ORDER);
      await fundMarket(f, ORDER, { releaseBps: 50 });
      // 0.5% of 500,000.00 = 2,500.00 → 497,500.00 can be allocated
      await expect(allocate(f, ORDER, M1, f.subs[0], u(497_500) + 10_000n))
        .to.be.revertedWithCustomError(f.settlement, "AllocationExceedsTranche").withArgs(u(497_500) + 10_000n, u(497_500));
      await allocate(f, ORDER, M1, f.subs[0], u(497_500));
    });

    it("16 allocations per milestone, revoked ones included; the 17th reverts", async function () {
      const f = await loadFixture(funded);
      const s = f.settlement;
      for (let i = 0; i < 15; i++) await allocate(f, ORDER, M1, f.subs[i], u(1_000), i % 2 === 0);
      await s.connect(f.operator).revokeAllocation(ORDER, M1, 1, RR.OFFER_WITHDRAWN, ethers.ZeroHash);
      await allocate(f, ORDER, M1, f.subs[15], u(1_000)); // the 16th entry
      expect((await s.getMarketMilestone(ORDER, M1)).allocationCount).to.equal(16n);
      await expect(allocate(f, ORDER, M1, f.subs[16], u(1_000))).to.be.revertedWithCustomError(s, "AllocationLimitReached").withArgs(M1);
      // the limit is per milestone
      await allocate(f, ORDER, M2, f.subs[16], u(1_000));
    });

    it("wrong order or milestone state: unknown, ordinary order, CREATED, SETTLED, CANCELLED, COMPLETED/CANCELLED order", async function () {
      const f = await loadFixture(marketFixture);
      const s = f.settlement;
      const a = f.subs[0];
      await expect(allocate(f, id("nope"), M1, a, u(1))).to.be.revertedWithCustomError(s, "OrderNotFound");
      await m.createAndFund(f, id("PO-1"));
      await expect(allocate(f, id("PO-1"), m.ON_BOARD, a, u(1))).to.be.revertedWithCustomError(s, "NotMarketOrder").withArgs(id("PO-1"));
      await createMarket(f, ORDER);
      await expect(allocate(f, ORDER, M1, a, u(1))).to.be.revertedWithCustomError(s, "OrderNotFunded").withArgs(ORDER, OrderStatus.CREATED);
      await fundMarket(f, ORDER);
      await expect(allocate(f, ORDER, id("nope"), a, u(1))).to.be.revertedWithCustomError(s, "MilestoneNotFound");
      await settleMarket(f, ORDER, M1);
      await expect(allocate(f, ORDER, M1, a, u(1)))
        .to.be.revertedWithCustomError(s, "MilestoneNotPending").withArgs(ORDER, M1, MilestoneStatus.SETTLED);
      await s.connect(f.operator).cancelMilestone(ORDER, M2, ref("refund"));
      // the order is COMPLETED now (one settled, the other cancelled)
      await expect(allocate(f, ORDER, M2, a, u(1))).to.be.revertedWithCustomError(s, "OrderNotFunded").withArgs(ORDER, OrderStatus.COMPLETED);
      const o2 = id("MKT-B");
      await createAndFundMarket(f, o2);
      await s.connect(f.operator).cancelMilestone(o2, M1, ref("refund-2"));
      await expect(allocate(f, o2, M1, a, u(1)))
        .to.be.revertedWithCustomError(s, "MilestoneNotPending").withArgs(o2, M1, MilestoneStatus.CANCELLED);
      await s.connect(f.operator).cancelOrder(o2, ref("refund-3"));
      await expect(allocate(f, o2, M2, a, u(1))).to.be.revertedWithCustomError(s, "OrderNotFunded").withArgs(o2, OrderStatus.CANCELLED);
    });

    it("a frozen milestone still takes allocations (and accept/revoke)", async function () {
      const f = await loadFixture(funded);
      const s = f.settlement;
      await s.connect(f.operator).setFrozen(ORDER, M1, true, "dispute");
      await allocate(f, ORDER, M1, f.subs[0], u(1), false);
      await s.connect(f.operator).acceptAllocation(ORDER, M1, 0, ref("x"));
      await s.connect(f.operator).revokeAllocation(ORDER, M1, 0, RR.DISPUTE_DECISION, ref("d"));
      expect(await statuses(f, ORDER, M1)).to.deep.equal([AS.REVOKED]);
    });
  });

  describe("acceptAllocation and revokeAllocation", function () {
    it("rule 4: OFFERED → ACCEPTED with a reference; twice → AllocationNotOffered; zero ref; unknown index", async function () {
      const f = await loadFixture(funded);
      const s = f.settlement;
      const a = f.subs[0];
      await allocate(f, ORDER, M1, a, u(10), false);
      await expect(s.connect(f.operator).acceptAllocation(ORDER, M1, 0, ethers.ZeroHash)).to.be.revertedWithCustomError(s, "ZeroReference");
      await expect(s.connect(f.operator).acceptAllocation(ORDER, M1, 1, ref("x"))).to.be.revertedWithCustomError(s, "AllocationNotFound").withArgs(M1, 1);
      await expect(s.connect(f.operator).acceptAllocation(ORDER, M1, 0, ref("a")))
        .to.emit(s, "AllocationAccepted").withArgs(ORDER, M1, 0, a, ref("a"));
      await expect(s.connect(f.operator).acceptAllocation(ORDER, M1, 0, ref("a")))
        .to.be.revertedWithCustomError(s, "AllocationNotOffered").withArgs(0, AS.ACCEPTED);
      await allocate(f, ORDER, M1, f.subs[1], u(10), false);
      await s.connect(f.operator).revokeAllocation(ORDER, M1, 1, RR.OFFER_WITHDRAWN, ethers.ZeroHash);
      await expect(s.connect(f.operator).acceptAllocation(ORDER, M1, 1, ref("b")))
        .to.be.revertedWithCustomError(s, "AllocationNotOffered").withArgs(1, AS.REVOKED);
      await expect(s.connect(f.operator).acceptAllocation(id("PO"), M1, 0, ref("b"))).to.be.revertedWithCustomError(s, "OrderNotFound");
    });

    it("a sub-supplier removed from the participants meanwhile can still accept (checked at payment)", async function () {
      const f = await loadFixture(funded);
      await allocate(f, ORDER, M1, f.subs[0], u(10), false);
      await f.edsd.connect(f.admin).removeParticipant(f.subs[0]);
      await expect(f.settlement.connect(f.operator).acceptAllocation(ORDER, M1, 0, ref("a"))).to.emit(f.settlement, "AllocationAccepted");
    });

    it("revoke: OFFERED with any reason; ACCEPTED only with consent or dispute and a reference", async function () {
      const f = await loadFixture(funded);
      const s = f.settlement;
      const [a, b, c] = f.subs;
      await allocate(f, ORDER, M1, a, u(10), false);
      await allocate(f, ORDER, M1, b, u(20), true);
      await allocate(f, ORDER, M1, c, u(30), true);
      await expect(s.connect(f.operator).revokeAllocation(ORDER, M1, 0, RR.OFFER_WITHDRAWN, ethers.ZeroHash))
        .to.emit(s, "AllocationRevoked").withArgs(ORDER, M1, 0, a, u(10), RR.OFFER_WITHDRAWN, ethers.ZeroHash);
      await expect(s.connect(f.operator).revokeAllocation(ORDER, M1, 1, RR.OFFER_WITHDRAWN, ref("x")))
        .to.be.revertedWithCustomError(s, "RevokeReasonNotAllowed").withArgs(1, RR.OFFER_WITHDRAWN);
      await expect(s.connect(f.operator).revokeAllocation(ORDER, M1, 1, RR.SUB_SUPPLIER_CONSENT, ethers.ZeroHash))
        .to.be.revertedWithCustomError(s, "ZeroReference");
      await expect(s.connect(f.operator).revokeAllocation(ORDER, M1, 1, RR.SUB_SUPPLIER_CONSENT, ref("b")))
        .to.emit(s, "AllocationRevoked").withArgs(ORDER, M1, 1, b, u(20), RR.SUB_SUPPLIER_CONSENT, ref("b"));
      await expect(s.connect(f.operator).revokeAllocation(ORDER, M1, 2, RR.DISPUTE_DECISION, ref("c")))
        .to.emit(s, "AllocationRevoked").withArgs(ORDER, M1, 2, c, u(30), RR.DISPUTE_DECISION, ref("c"));
      await expect(s.connect(f.operator).revokeAllocation(ORDER, M1, 2, RR.DISPUTE_DECISION, ref("c")))
        .to.be.revertedWithCustomError(s, "AllocationNotLive").withArgs(2, AS.REVOKED);
      await expect(s.connect(f.operator).revokeAllocation(ORDER, M1, 3, RR.OFFER_WITHDRAWN, ref("c")))
        .to.be.revertedWithCustomError(s, "AllocationNotFound").withArgs(M1, 3);
      expect((await s.getMarketMilestone(ORDER, M1)).allocatedLive).to.equal(0n);
      expect(await statuses(f, ORDER, M1)).to.deep.equal([AS.REVOKED, AS.REVOKED, AS.REVOKED]);
    });

    it("revoke after settle reverts MilestoneNotPending; the PAID allocation is final", async function () {
      const f = await loadFixture(funded);
      const s = f.settlement;
      await allocate(f, ORDER, M1, f.subs[0], u(10), true);
      await settleMarket(f, ORDER, M1);
      await expect(s.connect(f.operator).revokeAllocation(ORDER, M1, 0, RR.DISPUTE_DECISION, ref("late")))
        .to.be.revertedWithCustomError(s, "MilestoneNotPending").withArgs(ORDER, M1, MilestoneStatus.SETTLED);
      await expect(s.connect(f.operator).acceptAllocation(ORDER, M1, 0, ref("late"))).to.be.revertedWithCustomError(s, "MilestoneNotPending");
      expect(await statuses(f, ORDER, M1)).to.deep.equal([AS.PAID]);
    });
  });

  describe("roles and pauses", function () {
    it("non-operator on every operator function of market orders", async function () {
      const f = await loadFixture(funded);
      const s = f.settlement;
      await allocate(f, ORDER, M1, f.subs[0], u(10), false);
      for (const who of [f.stranger, f.admin, f.supplier, f.guardian]) {
        const t = s.connect(who);
        const e = "AccessControlUnauthorizedAccount";
        await expect(t.createMarketOrder(id("x"), f.supplier.address, m.CORRIDOR, u(1), m.ORG_CLIENT, ethers.ZeroHash, ethers.ZeroHash, [])).to.be.revertedWithCustomError(s, e);
        await expect(t.fundMarketOrder(ORDER, id("p"), 0, 100)).to.be.revertedWithCustomError(s, e);
        await expect(t.allocate(ORDER, M1, f.subs[1], u(1), false, ethers.ZeroHash)).to.be.revertedWithCustomError(s, e);
        await expect(t.acceptAllocation(ORDER, M1, 0, ref("a"))).to.be.revertedWithCustomError(s, e);
        await expect(t.revokeAllocation(ORDER, M1, 0, RR.OFFER_WITHDRAWN, ethers.ZeroHash)).to.be.revertedWithCustomError(s, e);
        await expect(t.setFrozen(ORDER, M1, true, "x")).to.be.revertedWithCustomError(s, e);
        await expect(t.cancelMilestone(ORDER, M1, ref("r"))).to.be.revertedWithCustomError(s, e);
        await expect(t.cancelOrder(ORDER, ref("r"))).to.be.revertedWithCustomError(s, e);
      }
      for (const who of [f.stranger, f.operator, f.guardian]) {
        await expect(s.connect(who).setMaxAdvanceBps(1)).to.be.revertedWithCustomError(s, "AccessControlUnauthorizedAccount");
        await expect(s.connect(who).setArbitrationSchema(ethers.ZeroHash)).to.be.revertedWithCustomError(s, "AccessControlUnauthorizedAccount");
      }
    });

    it("TradeSettlement paused: allocate and accept revert; revoke, freeze and cancel work", async function () {
      const f = await loadFixture(funded);
      const s = f.settlement;
      await allocate(f, ORDER, M1, f.subs[0], u(10), false);
      await allocate(f, ORDER, M1, f.subs[1], u(10), true);
      await s.connect(f.guardian).pause();
      await expect(allocate(f, ORDER, M1, f.subs[2], u(1))).to.be.revertedWithCustomError(s, "EnforcedPause");
      await expect(s.connect(f.operator).acceptAllocation(ORDER, M1, 0, ref("a"))).to.be.revertedWithCustomError(s, "EnforcedPause");
      await s.connect(f.operator).revokeAllocation(ORDER, M1, 1, RR.DISPUTE_DECISION, ref("d"));
      await s.connect(f.operator).setFrozen(ORDER, M1, true, "x");
      const ev = await marketEvidence(f, ORDER, M2);
      await expect(settleWith(f, ORDER, M2, ev)).to.be.revertedWithCustomError(s, "EnforcedPause");
      await s.connect(f.operator).cancelOrder(ORDER, ref("refund"));
      expect(await statuses(f, ORDER, M1)).to.deep.equal([AS.VOID, AS.REVOKED]);
    });

    it("EDSD paused: allocation actions work (nothing moves); settle on PASS reverts and records nothing; cancel works", async function () {
      const f = await loadFixture(funded);
      const s = f.settlement;
      await f.edsd.connect(f.guardian).pause();
      await allocate(f, ORDER, M1, f.subs[0], u(10), false);
      await s.connect(f.operator).acceptAllocation(ORDER, M1, 0, ref("a"));
      const ev = await marketEvidence(f, ORDER, M1);
      const records = await f.gate.recordCount();
      await expect(settleWith(f, ORDER, M1, ev)).to.be.revertedWithCustomError(f.edsd, "EnforcedPause");
      expect(await f.gate.recordCount()).to.equal(records);
      await f.edsd.connect(f.admin).unpause();
      await expect(settleWith(f, ORDER, M1, ev)).to.emit(s, "MilestoneSettled");
      await f.edsd.connect(f.guardian).pause();
      await s.connect(f.operator).cancelMilestone(ORDER, M2, ref("refund"));
    });
  });

  describe("no early movement (rule 7)", function () {
    it("the sub-supplier holds nothing before settlement: transfer and requestRedemption revert ERC20InsufficientBalance", async function () {
      const f = await loadFixture(funded);
      const subSigner = f.recipient; // an admitted participant that can sign
      await allocate(f, ORDER, M1, subSigner.address, u(100_000), true);
      await expect(f.edsd.connect(subSigner).transfer(f.supplier2.address, u(1)))
        .to.be.revertedWithCustomError(f.edsd, "ERC20InsufficientBalance");
      await expect(f.edsd.connect(subSigner).requestRedemption(u(1), id("payout")))
        .to.be.revertedWithCustomError(f.edsd, "ERC20InsufficientBalance");
    });

    it("the main supplier cannot move the allocated part either (InsufficientFreeBalance)", async function () {
      const f = await loadFixture(funded);
      await allocate(f, ORDER, M1, f.subs[0], u(100_000), true);
      await expect(f.edsd.connect(f.supplier).transfer(f.supplier2.address, u(1)))
        .to.be.revertedWithCustomError(f.edsd, "InsufficientFreeBalance");
    });
  });

  describe("settlement with allocations (rules 5, 6)", function () {
    it("happy path: 1,000,000 order, two lots, 600,000 allocated to two subs; both settle; balances to the unit", async function () {
      const f = await loadFixture(funded);
      const s = f.settlement;
      const [a, b] = f.subs;
      await allocate(f, ORDER, M1, a, u(300_000), true);
      await allocate(f, ORDER, M2, b, u(300_000), true);
      const t0 = await f.edsd.balanceOf(f.treasury.address);
      const r0 = await f.edsd.balanceOf(f.burnReserve.address);
      const { tx } = await settleMarket(f, ORDER, M1);
      await expect(tx).to.emit(s, "AllocationPaid").withArgs(ORDER, M1, 0, a, u(300_000), u(3_000), u(297_000));
      await expect(tx).to.emit(s, "MilestoneSettled").withArgs(ORDER, M1, anyValue, anyValue, f.supplier.address, u(500_000), 0n, u(200_000));
      // one release, recipients treasury, burn reserve, the sub
      await expect(tx).to.emit(f.edsd, "Released").withArgs(subjectOf(ORDER, M1), f.supplier.address, u(500_000), u(300_000), u(200_000), await s.getAddress());
      await settleMarket(f, ORDER, M2);
      expect(await f.edsd.balanceOf(a)).to.equal(u(297_000));
      expect(await f.edsd.balanceOf(b)).to.equal(u(297_000));
      expect(await f.edsd.balanceOf(f.supplier.address)).to.equal(u(400_000));
      expect(await f.edsd.lockedOf(f.supplier.address)).to.equal(0n);
      expect((await f.edsd.balanceOf(f.treasury.address)) - t0).to.equal(u(3_000));
      expect((await f.edsd.balanceOf(f.burnReserve.address)) - r0).to.equal(u(3_000));
      const o = await s.getOrder(ORDER);
      expect(o.status).to.equal(OrderStatus.COMPLETED);
      expect(o.feesCharged).to.equal(0n); // the release fee of market orders is 0
      expect((await s.getMarketOrder(ORDER)).transferFeesCharged).to.equal(u(6_000));
      expect((await s.getMarketMilestone(ORDER, M1)).transferFee).to.equal(u(3_000));
      expect(await statuses(f, ORDER, M1)).to.deep.equal([AS.PAID]);
      // the receipt: fee = release fee, netToSupplier = what the main supplier kept
      const rc = await s.getReceipt((await s.getMilestone(ORDER, M1)).receiptId);
      expect([rc.trancheGross, rc.fee, rc.treasuryAmount, rc.burnReserveAmount, rc.netToSupplier])
        .to.deep.equal([u(500_000), 0n, 0n, 0n, u(200_000)]);
    });

    it("the worked example to the cent: 1,000,000.00, 600,000.00 to three subs → 594,000.00 received, 6,000.00 fees (3,000.00 / 3,000.00), main supplier keeps 400,000.00", async function () {
      const f = await loadFixture(marketFixture);
      const s = f.settlement;
      const lot = [{ milestoneId: M1, amount: u(1_000_000), schemaId: SCHEMA_MARKET, independentOrg: ORG_INSPECTOR }];
      await createAndFundMarket(f, ORDER, { milestones: lot });
      const [a, b, c] = f.subs;
      await allocate(f, ORDER, M1, a, u(250_000), true);
      await allocate(f, ORDER, M1, b, u(200_000), false);
      await s.connect(f.operator).acceptAllocation(ORDER, M1, 1, ref("b"));
      await allocate(f, ORDER, M1, c, u(150_000), true);
      const before = await m.balances(f, [f.treasury.address, f.burnReserve.address]);
      await settleMarket(f, ORDER, M1);
      const got = [await f.edsd.balanceOf(a), await f.edsd.balanceOf(b), await f.edsd.balanceOf(c)];
      expect(got).to.deep.equal([u(247_500), u(198_000), u(148_500)]);
      expect(got[0] + got[1] + got[2]).to.equal(u(594_000));
      expect((await f.edsd.balanceOf(f.treasury.address)) - before[f.treasury.address][0]).to.equal(u(3_000));
      expect((await f.edsd.balanceOf(f.burnReserve.address)) - before[f.burnReserve.address][0]).to.equal(u(3_000));
      expect(await f.edsd.balanceOf(f.supplier.address)).to.equal(u(400_000));
      expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(u(400_000));
      expect((await s.getMarketOrder(ORDER)).transferFeesCharged).to.equal(u(6_000));
      expect(await f.edsd.totalSupply()).to.equal(u(1_000_000));
    });

    it("an OFFERED allocation at settlement lapses: its amount stays with the main supplier", async function () {
      const f = await loadFixture(funded);
      const s = f.settlement;
      const [a, b] = f.subs;
      await allocate(f, ORDER, M1, a, u(100_000), true);
      await allocate(f, ORDER, M1, b, u(150_000), false);
      const { tx } = await settleMarket(f, ORDER, M1);
      await expect(tx).to.emit(s, "AllocationLapsed").withArgs(ORDER, M1, 1, b, u(150_000));
      await expect(tx).to.emit(s, "AllocationPaid").withArgs(ORDER, M1, 0, a, u(100_000), u(1_000), u(99_000));
      expect(await f.edsd.balanceOf(b)).to.equal(0n);
      expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(u(400_000));
      expect(await statuses(f, ORDER, M1)).to.deep.equal([AS.PAID, AS.LAPSED]);
    });

    it("no allocation: a market milestone settles like an ordinary one (two recipients, no transfer fee)", async function () {
      const f = await loadFixture(funded);
      const { tx } = await settleMarket(f, ORDER, M1);
      await expect(tx).to.emit(f.settlement, "MilestoneSettled");
      expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(u(500_000));
      expect((await f.settlement.getMarketMilestone(ORDER, M1)).transferFee).to.equal(0n);
    });

    it("a sub-supplier removed after acceptance: E_SUBSUPPLIER_NOT_PARTICIPANT, nothing spent; after a dispute revocation the same attestations settle", async function () {
      const f = await loadFixture(funded);
      const s = f.settlement;
      const [a, b] = f.subs;
      await allocate(f, ORDER, M1, a, u(100_000), true);
      await allocate(f, ORDER, M1, b, u(100_000), true);
      await f.edsd.connect(f.admin).removeParticipant(b);
      const ev = await marketEvidence(f, ORDER, M1);
      const state = await m.moneyState(f, [ORDER], [a, b]);
      const counters = [(await f.registry.getAttestor(TRADE_APP, f.keys.client.address)).failCount, (await f.registry.getAttestor(TRADE_APP, f.keys.client.address)).passCount];
      const r = await m.settleResult(f, ORDER, M1, ev);
      expect([r.settled, r.outcome, r.receiptId]).to.deep.equal([false, BigInt(Outcome.FAIL_PENDING_FUNDS), ethers.ZeroHash]);
      await expect(settleWith(f, ORDER, M1, ev))
        .to.emit(s, "SettlementRejected").withArgs(ORDER, M1, Outcome.FAIL_PENDING_FUNDS, "E_SUBSUPPLIER_NOT_PARTICIPANT");
      expect(await m.moneyState(f, [ORDER], [a, b])).to.deep.equal(state); // no record, no claimed fact, nothing moved
      expect([(await f.registry.getAttestor(TRADE_APP, f.keys.client.address)).failCount, (await f.registry.getAttestor(TRADE_APP, f.keys.client.address)).passCount]).to.deep.equal(counters);
      await s.connect(f.operator).revokeAllocation(ORDER, M1, 1, RR.DISPUTE_DECISION, ref("decision"));
      await expect(settleWith(f, ORDER, M1, ev)).to.emit(s, "MilestoneSettled");
      expect(await f.edsd.balanceOf(a)).to.equal(u(99_000));
      expect(await f.edsd.balanceOf(b)).to.equal(0n);
      expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(u(400_000));
    });

    it("…or the admin re-admits it and the milestone settles paying it; an OFFERED non-participant does not block", async function () {
      const f = await loadFixture(funded);
      const s = f.settlement;
      const [a, b] = f.subs;
      await allocate(f, ORDER, M1, a, u(100_000), true);
      await allocate(f, ORDER, M1, b, u(100_000), false);
      await f.edsd.connect(f.admin).removeParticipants([a, b]);
      const ev = await marketEvidence(f, ORDER, M1);
      await expect(settleWith(f, ORDER, M1, ev)).to.emit(s, "SettlementRejected").withArgs(ORDER, M1, Outcome.FAIL_PENDING_FUNDS, "E_SUBSUPPLIER_NOT_PARTICIPANT");
      await f.edsd.connect(f.admin).admitParticipant(a);
      await expect(settleWith(f, ORDER, M1, ev)).to.emit(s, "AllocationLapsed").withArgs(ORDER, M1, 1, b, u(100_000));
      expect(await f.edsd.balanceOf(a)).to.equal(u(99_000));
    });

    it("transfers open: a non-participant ACCEPTED sub-supplier is paid", async function () {
      const f = await loadFixture(funded);
      await allocate(f, ORDER, M1, f.subs[0], u(100_000), true);
      await f.edsd.connect(f.admin).removeParticipant(f.subs[0]);
      await f.edsd.connect(f.admin).openTransfers();
      await settleMarket(f, ORDER, M1);
      expect(await f.edsd.balanceOf(f.subs[0])).to.equal(u(99_000));
    });

    it("the main supplier removed from the participants: allocations and settlement are unaffected", async function () {
      const f = await loadFixture(funded);
      await allocate(f, ORDER, M1, f.subs[0], u(100_000), true);
      await f.edsd.connect(f.admin).removeParticipant(f.supplier.address);
      await settleMarket(f, ORDER, M1);
      expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(u(400_000));
      expect(await f.edsd.balanceOf(f.subs[0])).to.equal(u(99_000));
    });

    it("the treasury later set to a sub-supplier's address: both amounts reach the same address", async function () {
      const f = await loadFixture(funded);
      const a = f.subs[0];
      await allocate(f, ORDER, M1, a, u(100_000), true);
      await f.settlement.connect(f.admin).setTreasury(a);
      await settleMarket(f, ORDER, M1);
      expect(await f.edsd.balanceOf(a)).to.equal(u(99_000) + u(500));
    });

    it("16 allocations settle in one release", async function () {
      const f = await loadFixture(funded);
      for (let i = 0; i < 16; i++) await allocate(f, ORDER, M1, f.subs[i], u(10_000) + BigInt(i) * 10_000n, true);
      const { tx } = await settleMarket(f, ORDER, M1);
      const rc = await tx.wait();
      const paid = rc.logs.filter((l) => l.fragment?.name === "AllocationPaid");
      expect(paid.length).to.equal(16);
      let sum = 0n;
      for (let i = 0; i < 16; i++) {
        const gross = u(10_000) + BigInt(i) * 10_000n;
        const net = gross - centFee(gross, 100);
        expect(await f.edsd.balanceOf(f.subs[i])).to.equal(net);
        sum += gross;
      }
      expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(u(500_000) - sum);
      expect(await statuses(f, ORDER, M1)).to.deep.equal(Array(16).fill(AS.PAID));
    });
  });

  describe("cancellation, freeze and reclaimFor (rule 8)", function () {
    it("cancelMilestone with ACCEPTED allocations: the whole lock is burned, allocations VOID, subs receive nothing", async function () {
      const f = await loadFixture(funded);
      const s = f.settlement;
      await allocate(f, ORDER, M1, f.subs[0], u(200_000), true);
      await allocate(f, ORDER, M1, f.subs[1], u(100_000), false);
      await allocate(f, ORDER, M1, f.subs[2], u(50_000), true);
      await s.connect(f.operator).revokeAllocation(ORDER, M1, 2, RR.SUB_SUPPLIER_CONSENT, ref("c"));
      await expect(s.connect(f.operator).cancelMilestone(ORDER, M1, ref("refund")))
        .to.emit(f.edsd, "Reclaimed");
      expect(await f.edsd.totalSupply()).to.equal(u(500_000));
      expect(await f.edsd.balanceOf(f.supplier.address)).to.equal(u(500_000)); // the other lot, still locked
      expect(await f.edsd.balanceOf(f.subs[0])).to.equal(0n);
      expect(await statuses(f, ORDER, M1)).to.deep.equal([AS.VOID, AS.VOID, AS.REVOKED]);
    });

    it("cancelOrder after one lot settled: settled lot and its PAID allocations untouched; pending lot VOID", async function () {
      const f = await loadFixture(funded);
      const s = f.settlement;
      await allocate(f, ORDER, M1, f.subs[0], u(100_000), true);
      await allocate(f, ORDER, M2, f.subs[1], u(100_000), true);
      await settleMarket(f, ORDER, M1);
      await s.connect(f.operator).cancelOrder(ORDER, ref("refund"));
      expect(await statuses(f, ORDER, M1)).to.deep.equal([AS.PAID]);
      expect(await statuses(f, ORDER, M2)).to.deep.equal([AS.VOID]);
      expect(await f.edsd.balanceOf(f.subs[0])).to.equal(u(99_000));
      expect(await f.edsd.balanceOf(f.subs[1])).to.equal(0n);
      expect(await f.edsd.totalLocked()).to.equal(0n);
    });

    it("a frozen market milestone is rejected E_MILESTONE_FROZEN (no arbiter path in this version), unfrozen it settles", async function () {
      const f = await loadFixture(funded);
      const s = f.settlement;
      await allocate(f, ORDER, M1, f.subs[0], u(100_000), true);
      await s.connect(f.operator).setFrozen(ORDER, M1, true, "dispute");
      const ev = await marketEvidence(f, ORDER, M1);
      await expect(settleWith(f, ORDER, M1, ev)).to.emit(s, "SettlementRejected").withArgs(ORDER, M1, Outcome.FAIL_REVOKED, "E_MILESTONE_FROZEN");
      await s.connect(f.operator).setFrozen(ORDER, M1, false, "resolved");
      await expect(settleWith(f, ORDER, M1, ev)).to.emit(s, "AllocationPaid");
    });

    it("reclaimFor after the controller role is revoked: E_LOCK_RECLAIMED before the approver check; cancel works; allocations VOID", async function () {
      const f = await loadFixture(funded);
      const s = f.settlement;
      await allocate(f, ORDER, M1, f.subs[0], u(100_000), true);
      await f.edsd.connect(f.admin).revokeRole(await f.edsd.CONTROLLER_ROLE(), await s.getAddress());
      await f.edsd.connect(f.admin).reclaimFor(await s.getAddress(), subjectOf(ORDER, M1), ref("admin-refund"));
      // even with wrong approvers, the reclaimed lock is reported first
      const ev = await marketEvidence(f, ORDER, M1, { signers: [[f.keys.client2, m.ROLE_CLIENT]] });
      await expect(settleWith(f, ORDER, M1, ev)).to.emit(s, "SettlementRejected").withArgs(ORDER, M1, Outcome.FAIL_PENDING_FUNDS, "E_LOCK_RECLAIMED");
      await s.connect(f.operator).cancelMilestone(ORDER, M1, ref("refund"));
      expect(await statuses(f, ORDER, M1)).to.deep.equal([AS.VOID]);
      expect(await f.edsd.balanceOf(f.subs[0])).to.equal(0n);
    });
  });

  describe("reentrancy", function () {
    async function withReentrantToken() {
      const f = await marketFixture();
      const token = await (await ethers.getContractFactory("ReentrantMarketEDSDMock")).deploy();
      const settlement = await (await ethers.getContractFactory("TradeSettlement")).deploy(
        await f.gate.getAddress(), await token.getAddress(), await f.feeRouter.getAddress(),
        TRADE_APP, f.admin.address, ADMIN_DELAY, f.treasury.address, f.burnReserve.address
      );
      await f.registry.connect(f.appOwner).setConsumer(TRADE_APP, await settlement.getAddress(), true);
      await settlement.connect(f.admin).grantRole(await settlement.OPERATOR_ROLE(), f.operator.address);
      // The token is made operator too, so only the contract's own rules stand in its way.
      await settlement.connect(f.admin).grantRole(await settlement.OPERATOR_ROLE(), await token.getAddress());
      const g = { ...f, settlement, token };
      await createAndFundMarket(g, ORDER);
      await allocate(g, ORDER, M1, f.subs[0], u(100_000), true);
      await allocate(g, ORDER, M2, f.subs[1], u(100_000), false);
      return g;
    }

    const guard = ethers.id("ReentrancyGuardReentrantCall()").slice(0, 10);
    const ts = new ethers.Interface((require("hardhat").artifacts.readArtifactSync("TradeSettlement")).abi);
    const notPending = (mid) => ts.encodeErrorResult("MilestoneNotPending", [ORDER, mid, MilestoneStatus.SETTLED]);

    for (const [name, mode, milestone, expected] of [
      ["settle (the same milestone)", 1, M1, () => guard],
      ["settle (another milestone)", 1, M2, () => guard],
      ["allocate on the milestone being settled", 2, M1, () => notPending(M1)],
      ["acceptAllocation on the milestone being settled", 3, M1, () => notPending(M1)],
      ["revokeAllocation on the milestone being settled", 4, M1, () => notPending(M1)],
      ["cancelMilestone", 5, M2, () => guard],
    ]) {
      it(`a token that calls back into ${name} during release is refused`, async function () {
        const g = await loadFixture(withReentrantToken);
        await g.token.arm(mode, ORDER, milestone, g.subs[2]);
        const ev = await marketEvidence(g, ORDER, M1, { consumer: g.settlement });
        await expect(settleWith(g, ORDER, M1, ev)).to.emit(g.settlement, "MilestoneSettled");
        expect(await g.token.reentryAttempted()).to.equal(true);
        expect(await g.token.reentrySucceeded()).to.equal(false);
        expect(await g.token.reentryError()).to.equal(expected());
        expect(await g.token.releases()).to.equal(1n);
        expect(await g.token.lastRecipients()).to.equal(3n); // treasury, burn reserve, the accepted sub
        expect(await statuses(g, ORDER, M1)).to.deep.equal([AS.PAID]);
        expect((await g.settlement.getMilestone(ORDER, M2)).status).to.equal(MilestoneStatus.PENDING);
      });
    }
  });
});
