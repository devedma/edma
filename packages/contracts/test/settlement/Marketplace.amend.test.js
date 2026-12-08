// Term changes of market orders (design task L1.5): `amendMilestones` replaces every PENDING
// milestone of a funded market order in one transaction. Replaced milestones become REPLACED
// (locks reclaimed under the amendment reference, allocations VOID), new milestones are minted
// under the same reference with their allocations ACCEPTED; settled milestones are untouched; an
// increase needs a top-up reference; the advance cap and the entry limits are re-checked.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const m = require("../helpers/market");

const {
  id, u, Outcome, OrderStatus, MilestoneStatus, LockState, TRADE_APP, ADMIN_DELAY,
  ORG_CLIENT, ORG_INSPECTOR, ORG_INSPECTOR2, ORG_ARBITER, SCHEMA_MARKET, SCHEMA_ADVANCE, SCHEMA_DISPUTE,
  ROLE_ARBITER, M1, M2, ADV, AllocationStatus: AS, RevokeReason: RR,
  marketFixture, createMarket, fundMarket, createAndFundMarket, marketEvidence, settleMarket, settleWith,
  allocate, subjectOf, centFee, withAdvance,
} = m;

const ORDER = id("MKT-AM");
const AMEND = id("amend:1");
const TOPUP = id("topup:1");
const ref = (s) => id(`ref:${s}`);
const L = (i) => id(`lot-${i}`);
const N = (i) => id(`new-${i}`);
const PREDEPLOY_BRIDGE = "0x4200000000000000000000000000000000000010";

/// One entry of amendMilestones.
function entry(milestoneId, amount, opts = {}) {
  const independentOrg = opts.independentOrg ?? ORG_INSPECTOR;
  return {
    milestoneId,
    amount,
    schemaId: opts.schemaId ?? (independentOrg === ethers.ZeroHash ? SCHEMA_ADVANCE : SCHEMA_MARKET),
    independentOrg,
    frozen: opts.frozen ?? false,
    allocations: opts.allocations ?? [],
  };
}

function amend(f, orderId, replacement, opts = {}) {
  return f.settlement
    .connect(opts.operator ?? f.operator)
    .amendMilestones(orderId, replacement, opts.amendRef ?? AMEND, opts.topUpRef ?? ethers.ZeroHash, ...(opts.gasLimit ? [{ gasLimit: opts.gasLimit }] : []));
}

const lots = (n, amount = u(250_000)) =>
  Array.from({ length: n }, (_, i) => ({ milestoneId: L(i), amount, schemaId: SCHEMA_MARKET, independentOrg: i % 2 ? ORG_INSPECTOR2 : ORG_INSPECTOR }));

async function fourLots() {
  const f = await marketFixture();
  await createAndFundMarket(f, ORDER, { milestones: lots(4) }); // 4 × 250,000.00
  return f;
}

async function twoLots() {
  const f = await marketFixture();
  await createAndFundMarket(f, ORDER); // M1, M2: 500,000.00 each
  return f;
}

const statuses = async (f, order, mid) => (await f.settlement.getAllocations(order, mid)).map((a) => Number(a.status));
const lockOf = async (f, order, mid) => f.edsd.getLock(await f.settlement.getAddress(), subjectOf(order, mid));

describe("Marketplace / amendMilestones (L1.5)", function () {
  this.timeout(300_000);

  describe("replacement after settlement", function () {
    it("replaces two of four milestones after two settled: settled ones byte-identical, old locks RECLAIMED, new locks minted, M-7", async function () {
      const f = await loadFixture(fourLots);
      const s = f.settlement;
      const sAddr = await s.getAddress();
      await allocate(f, ORDER, L(0), f.subs[0], u(100_000), true);
      await allocate(f, ORDER, L(2), f.subs[1], u(50_000), true);
      await allocate(f, ORDER, L(3), f.subs[2], u(20_000), false);
      await settleMarket(f, ORDER, L(0));
      await settleMarket(f, ORDER, L(1));

      const snap = async (mid) => {
        const ms = await s.getMilestone(ORDER, mid);
        return JSON.stringify([ms, await s.getReceipt(ms.receiptId), await s.getAllocations(ORDER, mid), await s.getMarketMilestone(ORDER, mid)].map(String));
      };
      const before = [await snap(L(0)), await snap(L(1))];
      const supplyBefore = await f.edsd.totalSupply();

      const replacement = [
        entry(N(0), u(300_000), { allocations: [{ subSupplier: f.subs[3], amount: u(120_000) }] }),
        entry(N(1), u(200_000), { independentOrg: ORG_INSPECTOR2 }),
      ];
      const tx = amend(f, ORDER, replacement);
      await expect(tx).to.emit(s, "MilestoneReplaced").withArgs(ORDER, L(2), u(250_000), AMEND);
      await expect(tx).to.emit(s, "MilestoneReplaced").withArgs(ORDER, L(3), u(250_000), AMEND);
      await expect(tx).to.emit(s, "MarketMilestoneSet").withArgs(ORDER, N(0), u(300_000), SCHEMA_MARKET, ORG_INSPECTOR);
      await expect(tx).to.emit(s, "MarketMilestoneSet").withArgs(ORDER, N(1), u(200_000), SCHEMA_MARKET, ORG_INSPECTOR2);
      await expect(tx).to.emit(s, "AllocationOffered").withArgs(ORDER, N(0), 0, f.subs[3], u(120_000), true, AMEND);
      await expect(tx).to.emit(s, "MilestonesAmended").withArgs(ORDER, AMEND, ethers.ZeroHash, u(500_000), u(500_000), u(1_000_000));
      await expect(tx).to.emit(f.edsd, "Reclaimed").withArgs(subjectOf(ORDER, L(2)), f.supplier.address, u(250_000), AMEND, sAddr);
      await expect(tx).to.emit(f.edsd, "LockedMint").withArgs(subjectOf(ORDER, N(0)), f.supplier.address, u(300_000), AMEND, sAddr);
      await expect(tx).to.emit(f.edsd, "LockedMint").withArgs(subjectOf(ORDER, N(1)), f.supplier.address, u(200_000), AMEND, sAddr);
      await expect(tx).to.not.emit(s, "MilestoneFrozen");

      // settled milestones, their receipts and PAID allocations: unchanged
      expect([await snap(L(0)), await snap(L(1))]).to.deep.equal(before);
      // replaced ones
      for (const mid of [L(2), L(3)]) {
        expect((await s.getMilestone(ORDER, mid)).status).to.equal(MilestoneStatus.REPLACED);
        expect((await lockOf(f, ORDER, mid)).state).to.equal(LockState.RECLAIMED);
      }
      expect(await statuses(f, ORDER, L(2))).to.deep.equal([AS.VOID]);
      expect(await statuses(f, ORDER, L(3))).to.deep.equal([AS.VOID]);
      // new ones
      const n0 = await s.getMilestone(ORDER, N(0));
      expect([n0.status, n0.weightBps, n0.amount, n0.frozen, n0.schemaId]).to.deep.equal([BigInt(MilestoneStatus.PENDING), 0n, u(300_000), false, SCHEMA_MARKET]);
      expect(await s.trancheFeeCapOf(ORDER, N(0))).to.equal(await f.feeRouter.trancheCap(u(300_000)));
      expect((await lockOf(f, ORDER, N(0))).amount).to.equal(u(300_000));
      expect(await statuses(f, ORDER, N(0))).to.deep.equal([AS.ACCEPTED]);
      const mm = await s.getMarketMilestone(ORDER, N(0));
      expect([mm.independentOrg, mm.allocatedLive, mm.allocationCount]).to.deep.equal([ORG_INSPECTOR, u(120_000), 1n]);
      // the order: M-7, counters, ids in creation order
      const o = await s.getOrder(ORDER);
      expect([o.status, o.totalValue, o.milestoneCount, o.openCount]).to.deep.equal([BigInt(OrderStatus.FUNDED), u(1_000_000), 6n, 2n]);
      expect(await s.getMilestoneIds(ORDER)).to.deep.equal([L(0), L(1), L(2), L(3), N(0), N(1)]);
      expect(await f.edsd.totalSupply()).to.equal(supplyBefore); // 500k burned, 500k minted
      expect(await f.edsd.lockedOf(f.supplier.address)).to.equal(u(500_000));

      // the new milestones settle as any; the accepted allocation is paid; the order completes
      await settleMarket(f, ORDER, N(0));
      expect(await f.edsd.balanceOf(f.subs[3])).to.equal(u(120_000) - centFee(u(120_000), 100));
      await settleMarket(f, ORDER, N(1));
      expect((await s.getOrder(ORDER)).status).to.equal(OrderStatus.COMPLETED);
      expect(await f.edsd.totalLocked()).to.equal(0n);
    });

    it("decrease: refunded off-chain under amendRef, total falls; a non-zero top-up reference is only recorded", async function () {
      const f = await loadFixture(twoLots);
      const s = f.settlement;
      const supply = await f.edsd.totalSupply();
      await expect(amend(f, ORDER, [entry(N(0), u(400_000))], { topUpRef: TOPUP }))
        .to.emit(s, "MilestonesAmended").withArgs(ORDER, AMEND, TOPUP, u(1_000_000), u(400_000), u(400_000));
      expect(await f.edsd.totalSupply()).to.equal(supply - u(600_000));
      expect((await s.getOrder(ORDER)).totalValue).to.equal(u(400_000));
    });

    it("increase: reverts TopUpRefRequired without a top-up reference; with one, mints the larger amount", async function () {
      const f = await loadFixture(twoLots);
      const s = f.settlement;
      const supply = await f.edsd.totalSupply();
      const bigger = [entry(N(2), u(700_000)), entry(N(3), u(300_000) + 10_000n)];
      await expect(amend(f, ORDER, bigger)).to.be.revertedWithCustomError(s, "TopUpRefRequired");
      // equal amounts need no top-up reference
      await expect(amend(f, ORDER, [entry(N(0), u(1_000_000))])).to.emit(s, "MilestonesAmended");
      await expect(amend(f, ORDER, bigger, { amendRef: id("amend:2"), topUpRef: TOPUP }))
        .to.emit(s, "MilestonesAmended").withArgs(ORDER, id("amend:2"), TOPUP, u(1_000_000), u(1_000_000) + 10_000n, u(1_000_000) + 10_000n);
      expect(await f.edsd.totalSupply()).to.equal(supply + 10_000n);
      expect((await s.getOrder(ORDER)).totalValue).to.equal(u(1_000_000) + 10_000n);
    });

    it("a second amendment replaces the first one's milestones; previously replaced ones stay REPLACED", async function () {
      const f = await loadFixture(twoLots);
      const s = f.settlement;
      await amend(f, ORDER, [entry(N(0), u(600_000)), entry(N(1), u(400_000))]);
      await settleMarket(f, ORDER, N(0));
      await amend(f, ORDER, [entry(N(2), u(400_000))], { amendRef: id("amend:2") });
      const st = async (mid) => Number((await s.getMilestone(ORDER, mid)).status);
      expect([await st(M1), await st(M2), await st(N(0)), await st(N(1)), await st(N(2))])
        .to.deep.equal([MilestoneStatus.REPLACED, MilestoneStatus.REPLACED, MilestoneStatus.SETTLED, MilestoneStatus.REPLACED, MilestoneStatus.PENDING]);
      const o = await s.getOrder(ORDER);
      expect([o.totalValue, o.milestoneCount, o.openCount]).to.deep.equal([u(1_000_000), 5n, 1n]);
    });

    it("frozen entries: a frozen milestone split into two frozen ones (dispute split), arbiter settles one, the other is cancelled", async function () {
      const f = await loadFixture(twoLots);
      const s = f.settlement;
      await s.connect(f.admin).setArbitrationSchema(SCHEMA_DISPUTE);
      await allocate(f, ORDER, M1, f.subs[0], u(100_000), true);
      await s.connect(f.operator).setFrozen(ORDER, M1, true, "dispute");
      const split = [
        entry(N(0), u(200_000), { frozen: true, allocations: [{ subSupplier: f.subs[0], amount: u(100_000) }] }),
        entry(N(1), u(300_000), { frozen: true }),
        entry(N(2), u(500_000), { independentOrg: ORG_INSPECTOR2 }), // M2 carried over under a new id
      ];
      const tx = amend(f, ORDER, split);
      await expect(tx).to.emit(s, "MilestoneFrozen").withArgs(ORDER, N(0), true, "amendment");
      await expect(tx).to.emit(s, "MilestoneFrozen").withArgs(ORDER, N(1), true, "amendment");
      expect((await s.getMilestone(ORDER, N(0))).frozen).to.equal(true);
      expect((await s.getMilestone(ORDER, N(2))).frozen).to.equal(false);
      expect(await statuses(f, ORDER, M1)).to.deep.equal([AS.VOID]);
      // the client and inspector cannot settle a frozen one; the arbiter can
      await expect(settleWith(f, ORDER, N(0), await marketEvidence(f, ORDER, N(0))))
        .to.emit(s, "SettlementRejected").withArgs(ORDER, N(0), Outcome.FAIL_REVOKED, "E_MILESTONE_FROZEN");
      const ev = await marketEvidence(f, ORDER, N(0), { schemaId: SCHEMA_DISPUTE, signers: [[f.keys.arbiter, ROLE_ARBITER]], factHash: id("DISPUTE:decision-1") });
      await expect(settleWith(f, ORDER, N(0), ev)).to.emit(s, "AllocationPaid").withArgs(ORDER, N(0), 0, f.subs[0], u(100_000), u(1_000), u(99_000));
      await s.connect(f.operator).cancelMilestone(ORDER, N(1), ref("refund-split"));
      expect((await s.getMilestone(ORDER, N(0))).status).to.equal(MilestoneStatus.SETTLED);
      expect((await s.getMilestone(ORDER, N(1))).status).to.equal(MilestoneStatus.CANCELLED);
      expect(await f.edsd.balanceOf(f.subs[0])).to.equal(u(99_000));
    });

    it("cancelOrder after amendments: every PENDING entry reclaimed, REPLACED and SETTLED ones untouched", async function () {
      const f = await loadFixture(twoLots);
      const s = f.settlement;
      await amend(f, ORDER, [entry(N(0), u(500_000)), entry(N(1), u(500_000), { allocations: [{ subSupplier: f.subs[1], amount: u(10_000) }] })]);
      await settleMarket(f, ORDER, N(0));
      const tx = s.connect(f.operator).cancelOrder(ORDER, ref("refund"));
      await expect(tx).to.emit(s, "MilestoneCancelled").withArgs(ORDER, N(1), u(500_000), ref("refund"));
      const cancelled = (await (await tx).wait()).logs.filter((l) => l.fragment?.name === "MilestoneCancelled").map((l) => l.args.milestoneId);
      expect(cancelled).to.deep.equal([N(1)]); // the replaced M1, M2 and the settled N(0) are not cancelled
      expect((await s.getMilestone(ORDER, M1)).status).to.equal(MilestoneStatus.REPLACED);
      expect(await statuses(f, ORDER, N(1))).to.deep.equal([AS.VOID]);
      expect(await f.edsd.totalLocked()).to.equal(0n);
      expect(await f.edsd.balanceOf(f.subs[1])).to.equal(0n);
    });
  });

  describe("allocations of the new milestones", function () {
    it("created ACCEPTED under amendRef; old ones VOID; capacity = amount − release fee; allocate afterwards respects what is left", async function () {
      const f = await loadFixture(twoLots);
      const s = f.settlement;
      await allocate(f, ORDER, M1, f.subs[0], u(100_000), true);
      await allocate(f, ORDER, M1, f.subs[1], u(100_000), false);
      const full = [{ subSupplier: f.subs[0], amount: u(150_000) }, { subSupplier: f.subs[1], amount: u(50_000) }];
      await amend(f, ORDER, [entry(N(0), u(200_000), { allocations: full }), entry(N(1), u(800_000))]);
      expect(await statuses(f, ORDER, M1)).to.deep.equal([AS.VOID, AS.VOID]);
      expect(await statuses(f, ORDER, N(0))).to.deep.equal([AS.ACCEPTED, AS.ACCEPTED]);
      // over-allocation after the amendment: the tranche is full (release fee 0)
      await expect(allocate(f, ORDER, N(0), f.subs[2], 10_000n, false))
        .to.be.revertedWithCustomError(s, "AllocationExceedsTranche").withArgs(10_000n, 0n);
      // revoking an amendment's ACCEPTED allocation needs consent or a dispute decision
      await expect(s.connect(f.operator).revokeAllocation(ORDER, N(0), 1, RR.OFFER_WITHDRAWN, ref("x")))
        .to.be.revertedWithCustomError(s, "RevokeReasonNotAllowed");
      await s.connect(f.operator).revokeAllocation(ORDER, N(0), 1, RR.SUB_SUPPLIER_CONSENT, ref("consent"));
      await expect(allocate(f, ORDER, N(0), f.subs[2], u(50_000), false)).to.emit(s, "AllocationOffered").withArgs(ORDER, N(0), 2, f.subs[2], u(50_000), false, ethers.ZeroHash);
    });

    it("capacity with a non-zero release fee: Σ ≤ amount − CentMath.fee(amount, rate); one cent more reverts", async function () {
      const f = await loadFixture(marketFixture);
      const s = f.settlement;
      await f.feeRouter.connect(f.admin).setGlobalFee(m.FEE_MARKET_RELEASE, 50, 150);
      await createAndFundMarket(f, ORDER, { releaseBps: 50 });
      const cap = u(200_000) - centFee(u(200_000), 50); // 199,000.00
      await expect(amend(f, ORDER, [entry(N(0), u(200_000), { allocations: [{ subSupplier: f.subs[0], amount: cap + 10_000n }] }), entry(N(1), u(800_000))]))
        .to.be.revertedWithCustomError(s, "AllocationExceedsTranche").withArgs(cap + 10_000n, cap);
      await expect(amend(f, ORDER, [entry(N(0), u(200_000), { allocations: [{ subSupplier: f.subs[0], amount: cap - u(1) }, { subSupplier: f.subs[1], amount: u(1) + 10_000n }] }), entry(N(1), u(800_000))]))
        .to.be.revertedWithCustomError(s, "AllocationExceedsTranche").withArgs(u(1) + 10_000n, u(1));
      await expect(amend(f, ORDER, [entry(N(0), u(200_000), { allocations: [{ subSupplier: f.subs[0], amount: cap }] }), entry(N(1), u(800_000))]))
        .to.emit(s, "MilestonesAmended");
    });

    it("the rules of allocate: sub-supplier allowed and a participant, no duplicate, amount > 0, ≤ uint88, whole cents, ≤ 16", async function () {
      const f = await loadFixture(twoLots);
      const s = f.settlement;
      const cm = await ethers.getContractFactory("CentMathHarness");
      const one = (allocations) => amend(f, ORDER, [entry(N(0), u(1_000_000), { allocations })]);
      for (const bad of [ethers.ZeroAddress, f.supplier.address, f.treasury.address, f.burnReserve.address, await f.edsd.getAddress(), await s.getAddress(), PREDEPLOY_BRIDGE]) {
        await expect(one([{ subSupplier: bad, amount: u(1) }])).to.be.revertedWithCustomError(s, "SubSupplierNotAllowed").withArgs(bad);
      }
      await expect(one([{ subSupplier: f.stranger.address, amount: u(1) }])).to.be.revertedWithCustomError(s, "SubSupplierNotParticipant").withArgs(f.stranger.address);
      await expect(one([{ subSupplier: f.subs[0], amount: u(1) }, { subSupplier: f.subs[0], amount: u(2) }])).to.be.revertedWithCustomError(s, "DuplicateSubSupplier").withArgs(f.subs[0]);
      await expect(one([{ subSupplier: f.subs[0], amount: 0n }])).to.be.revertedWithCustomError(s, "ZeroAmount");
      await expect(one([{ subSupplier: f.subs[0], amount: 1n << 88n }])).to.be.revertedWithCustomError(s, "AllocationTooLarge").withArgs(1n << 88n);
      await expect(one([{ subSupplier: f.subs[0], amount: 9_999n }])).to.be.revertedWithCustomError(cm, "NotWholeCents").withArgs(9_999n);
      const seventeen = f.subs.slice(0, 17).map((a) => ({ subSupplier: a, amount: u(1) }));
      await expect(one(seventeen)).to.be.revertedWithCustomError(s, "AllocationLimitReached").withArgs(N(0));
      await expect(one(seventeen.slice(0, 16))).to.emit(s, "MilestonesAmended");
      expect((await s.getMarketMilestone(ORDER, N(0))).allocationCount).to.equal(16n);
      await expect(allocate(f, ORDER, N(0), f.subs[17], u(1), false)).to.be.revertedWithCustomError(s, "AllocationLimitReached");
    });
  });

  describe("refusals", function () {
    it("operator only; not while paused; amendRef ≠ 0; at least one entry", async function () {
      const f = await loadFixture(twoLots);
      const s = f.settlement;
      for (const who of [f.stranger, f.admin, f.supplier]) {
        await expect(amend(f, ORDER, [entry(N(0), u(1_000_000))], { operator: who })).to.be.revertedWithCustomError(s, "AccessControlUnauthorizedAccount");
      }
      await expect(amend(f, ORDER, [entry(N(0), u(1_000_000))], { amendRef: ethers.ZeroHash })).to.be.revertedWithCustomError(s, "ZeroReference");
      await expect(amend(f, ORDER, [])).to.be.revertedWithCustomError(s, "NothingToAmend").withArgs(ORDER);
      await s.connect(f.guardian).pause();
      await expect(amend(f, ORDER, [entry(N(0), u(1_000_000))])).to.be.revertedWithCustomError(s, "EnforcedPause");
      await s.connect(f.admin).unpause();
      await expect(amend(f, ORDER, [entry(N(0), u(1_000_000))])).to.emit(s, "MilestonesAmended");
    });

    it("the module refuses a direct call (OnlyDelegateCall)", async function () {
      const f = await loadFixture(twoLots);
      const module = await ethers.getContractAt("TradeSettlementMarket", await f.settlement.marketModule());
      await expect(module.connect(f.operator).amendMilestones(ORDER, [entry(N(0), u(1_000_000))], AMEND, ethers.ZeroHash))
        .to.be.revertedWithCustomError(module, "OnlyDelegateCall");
    });

    it("order: not a market order, not found, CREATED, COMPLETED, CANCELLED", async function () {
      const f = await loadFixture(marketFixture);
      const s = f.settlement;
      const e = [entry(N(0), u(1_000_000))];
      await m.createAndFund(f, id("PO-1"));
      await expect(amend(f, id("PO-1"), e)).to.be.revertedWithCustomError(s, "NotMarketOrder").withArgs(id("PO-1"));
      await expect(amend(f, id("none"), e)).to.be.revertedWithCustomError(s, "OrderNotFound");
      await createMarket(f, ORDER);
      await expect(amend(f, ORDER, e)).to.be.revertedWithCustomError(s, "OrderNotFunded").withArgs(ORDER, OrderStatus.CREATED);
      await fundMarket(f, ORDER);
      await settleMarket(f, ORDER, M1);
      await settleMarket(f, ORDER, M2);
      await expect(amend(f, ORDER, e)).to.be.revertedWithCustomError(s, "OrderNotFunded").withArgs(ORDER, OrderStatus.COMPLETED);
      const o2 = id("MKT-AM-2");
      await createAndFundMarket(f, o2);
      await s.connect(f.operator).cancelOrder(o2, ref("refund"));
      await expect(amend(f, o2, e)).to.be.revertedWithCustomError(s, "OrderNotFunded").withArgs(o2, OrderStatus.CANCELLED);
    });

    it("milestone ids: zero, reused (pending being replaced, settled, previously replaced), repeated within the call", async function () {
      const f = await loadFixture(twoLots);
      const s = f.settlement;
      await settleMarket(f, ORDER, M1);
      await expect(amend(f, ORDER, [entry(ethers.ZeroHash, u(500_000))])).to.be.revertedWithCustomError(s, "ZeroMilestoneId");
      await expect(amend(f, ORDER, [entry(M2, u(500_000))])).to.be.revertedWithCustomError(s, "DuplicateMilestone").withArgs(M2);
      await expect(amend(f, ORDER, [entry(M1, u(500_000))])).to.be.revertedWithCustomError(s, "DuplicateMilestone").withArgs(M1);
      await expect(amend(f, ORDER, [entry(N(0), u(250_000)), entry(N(0), u(250_000))])).to.be.revertedWithCustomError(s, "DuplicateMilestone").withArgs(N(0));
      await amend(f, ORDER, [entry(N(0), u(500_000))]);
      await expect(amend(f, ORDER, [entry(M2, u(500_000))], { amendRef: id("amend:2") })).to.be.revertedWithCustomError(s, "DuplicateMilestone").withArgs(M2);
    });

    it("amounts: zero, not whole cents, above 160 bits; schema and approver rules of createMarketOrder", async function () {
      const f = await loadFixture(twoLots);
      const s = f.settlement;
      const cm = await ethers.getContractFactory("CentMathHarness");
      await expect(amend(f, ORDER, [entry(N(0), 0n)])).to.be.revertedWithCustomError(s, "ZeroTranche").withArgs(N(0));
      await expect(amend(f, ORDER, [entry(N(0), u(1) + 1n)])).to.be.revertedWithCustomError(cm, "NotWholeCents").withArgs(u(1) + 1n);
      const huge = 1n << 160n;
      await expect(amend(f, ORDER, [entry(N(0), huge)], { topUpRef: TOPUP })).to.be.revertedWithCustomError(s, "TotalValueTooLarge").withArgs(huge);
      // two amounts each within 160 bits whose total is not
      const half = ((1n << 160n) / 2n / 10_000n) * 10_000n + 10_000n;
      await expect(amend(f, ORDER, [entry(N(0), half), entry(N(1), half)], { topUpRef: TOPUP })).to.be.revertedWithCustomError(s, "TotalValueTooLarge");
      await expect(amend(f, ORDER, [entry(N(0), u(1_000_000), { schemaId: id("nope") })])).to.be.revertedWithCustomError(s, "SchemaNotActive");
      await expect(amend(f, ORDER, [entry(N(0), u(1_000_000), { independentOrg: ORG_CLIENT })])).to.be.revertedWithCustomError(s, "ApproverOrgsNotDistinct").withArgs(N(0));
      await expect(amend(f, ORDER, [entry(N(0), u(1_000_000), { independentOrg: ORG_ARBITER })])).to.be.revertedWithCustomError(s, "ApproverOrgsNotDistinct").withArgs(N(0));
      await expect(amend(f, ORDER, [entry(N(0), u(1_000_000), { schemaId: SCHEMA_ADVANCE })])).to.be.revertedWithCustomError(s, "SchemaApproverMismatch").withArgs(N(0), SCHEMA_ADVANCE);
    });

    it("advance cap re-checked on the new total, kept (settled) advances included; 30% passes, one cent more does not", async function () {
      const f = await loadFixture(marketFixture);
      const s = f.settlement;
      await createAndFundMarket(f, ORDER, { milestones: withAdvance() }); // ADV 300k settled below, M1, M2 350k
      await settleMarket(f, ORDER, ADV);
      // new total 1,000,000: the settled 300k advance already uses the whole 30%
      await expect(amend(f, ORDER, [entry(N(0), u(690_000)), entry(N(1), u(10_000), { independentOrg: ethers.ZeroHash })]))
        .to.be.revertedWithCustomError(s, "AdvanceCapExceeded").withArgs(u(310_000), u(300_000));
      // a smaller total lowers the cap: 300k of 900k is above 30%
      await expect(amend(f, ORDER, [entry(N(0), u(600_000))])).to.be.revertedWithCustomError(s, "AdvanceCapExceeded").withArgs(u(300_000), u(270_000));
      // a larger total makes room: 1,100,000 → cap 330,000
      await expect(amend(f, ORDER, [entry(N(0), u(770_000)), entry(N(1), u(30_000), { independentOrg: ethers.ZeroHash })], { topUpRef: TOPUP }))
        .to.emit(s, "MilestonesAmended").withArgs(ORDER, AMEND, TOPUP, u(700_000), u(800_000), u(1_100_000));
    });

    it("entry limits: more than 64 milestones not REPLACED → InvalidMilestoneCount; more than 128 entries → TooManyMilestoneEntries", async function () {
      const f = await loadFixture(twoLots);
      const s = f.settlement;
      const many = (n, prefix, each) => Array.from({ length: n }, (_, i) => entry(id(`${prefix}-${i}`), each));
      await expect(amend(f, ORDER, many(65, "a", u(10_000)), { topUpRef: TOPUP, gasLimit: 16_000_000 }))
        .to.be.revertedWithCustomError(s, "InvalidMilestoneCount").withArgs(65);
      // 2 + 64 = 66 entries; 64 live: the maximum
      const tx = await amend(f, ORDER, many(64, "b", u(10_000)), { gasLimit: 16_000_000 });
      const gas64 = (await tx.wait()).gasUsed;
      console.log(`        amendMilestones, 2 replaced by 64: ${gas64} gas`);
      expect(gas64).to.be.lessThan(16_000_000n);
      // 66 + 63 = 129 entries: refused before any work
      await expect(amend(f, ORDER, many(63, "c", u(10_000)), { amendRef: id("amend:2"), topUpRef: TOPUP, gasLimit: 16_000_000 }))
        .to.be.revertedWithCustomError(s, "TooManyMilestoneEntries").withArgs(129);
      await expect(amend(f, ORDER, many(62, "c", u(10_000)), { amendRef: id("amend:2"), topUpRef: TOPUP, gasLimit: 16_000_000 }))
        .to.emit(s, "MilestonesAmended");
      expect((await s.getOrder(ORDER)).milestoneCount).to.equal(128n);
      expect(await s.MAX_MILESTONE_ENTRIES()).to.equal(128n);
    });

    it("EDSD paused: reverts as a whole (the mint), nothing replaced", async function () {
      const f = await loadFixture(twoLots);
      const s = f.settlement;
      await f.edsd.connect(f.guardian).pause();
      await expect(amend(f, ORDER, [entry(N(0), u(1_000_000))])).to.be.revertedWithCustomError(f.edsd, "EnforcedPause");
      expect((await s.getMilestone(ORDER, M1)).status).to.equal(MilestoneStatus.PENDING);
      expect((await lockOf(f, ORDER, M1)).state).to.equal(LockState.LOCKED);
    });
  });

  describe("a replaced milestone is final", function () {
    it("cannot settle, be allocated, accepted, revoked, frozen or cancelled", async function () {
      const f = await loadFixture(twoLots);
      const s = f.settlement;
      await allocate(f, ORDER, M1, f.subs[0], u(10_000), false);
      const ev = await marketEvidence(f, ORDER, M1);
      await amend(f, ORDER, [entry(N(0), u(1_000_000))]);
      const R = MilestoneStatus.REPLACED;
      await expect(settleWith(f, ORDER, M1, ev)).to.be.revertedWithCustomError(s, "MilestoneNotPending").withArgs(ORDER, M1, R);
      await expect(allocate(f, ORDER, M1, f.subs[1], u(1), true)).to.be.revertedWithCustomError(s, "MilestoneNotPending").withArgs(ORDER, M1, R);
      await expect(s.connect(f.operator).acceptAllocation(ORDER, M1, 0, ref("a"))).to.be.revertedWithCustomError(s, "MilestoneNotPending").withArgs(ORDER, M1, R);
      await expect(s.connect(f.operator).revokeAllocation(ORDER, M1, 0, RR.OFFER_WITHDRAWN, ref("r"))).to.be.revertedWithCustomError(s, "MilestoneNotPending").withArgs(ORDER, M1, R);
      await expect(s.connect(f.operator).setFrozen(ORDER, M1, true, "x")).to.be.revertedWithCustomError(s, "MilestoneNotPending").withArgs(ORDER, M1, R);
      await expect(s.connect(f.operator).cancelMilestone(ORDER, M1, ref("c"))).to.be.revertedWithCustomError(s, "MilestoneNotPending").withArgs(ORDER, M1, R);
      expect(await statuses(f, ORDER, M1)).to.deep.equal([AS.VOID]);
    });

  });

  describe("gas", function () {
    it("replace two milestones by two (one with an accepted allocation)", async function () {
      const f = await loadFixture(twoLots);
      const tx = await amend(f, ORDER, [entry(N(0), u(500_000), { allocations: [{ subSupplier: f.subs[0], amount: u(100_000) }] }), entry(N(1), u(500_000))]);
      const gas = (await tx.wait()).gasUsed;
      console.log(`        amendMilestones, 2 replaced by 2 (1 allocation): ${gas} gas`);
      expect(gas).to.be.lessThan(800_000n);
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
      return g;
    }
    const guard = ethers.id("ReentrancyGuardReentrantCall()").slice(0, 10);

    it("a token that calls amendMilestones during a release is refused", async function () {
      const g = await loadFixture(withReentrantToken);
      await g.token.arm(6, ORDER, M2, ethers.ZeroAddress);
      const ev = await marketEvidence(g, ORDER, M1, { consumer: g.settlement });
      await expect(settleWith(g, ORDER, M1, ev)).to.emit(g.settlement, "MilestoneSettled");
      expect([await g.token.reentryAttempted(), await g.token.reentrySucceeded(), await g.token.reentryError()]).to.deep.equal([true, false, guard]);
      expect((await g.settlement.getMilestone(ORDER, M2)).status).to.equal(MilestoneStatus.PENDING);
    });

    for (const [name, mode] of [["settle", 1], ["amendMilestones", 6], ["cancelMilestone", 5]]) {
      it(`a token that calls ${name} while amendMilestones mints is refused`, async function () {
        const g = await loadFixture(withReentrantToken);
        await g.token.arm(mode, ORDER, N(0), g.subs[0]);
        await g.token.armOnMint(true);
        await expect(amend(g, ORDER, [entry(N(0), u(1_000_000))])).to.emit(g.settlement, "MilestonesAmended");
        expect([await g.token.reentryAttempted(), await g.token.reentrySucceeded(), await g.token.reentryError()]).to.deep.equal([true, false, guard]);
        expect(await g.settlement.getAllocations(ORDER, N(0))).to.deep.equal([]);
        expect((await g.settlement.getMilestone(ORDER, M1)).status).to.equal(MilestoneStatus.REPLACED);
      });
    }

    it("allocate (not guarded) called while amendMilestones mints acts on a fully written milestone: the rules of allocate hold", async function () {
      // Every state change of the amendment is written before the first mint, so an allocation
      // made from inside the mint (only possible for an EDSD that calls back, holding
      // OPERATOR_ROLE) sees the new milestone as any later call would.
      const g = await loadFixture(withReentrantToken);
      await g.token.arm(2, ORDER, N(0), g.subs[0]);
      await g.token.armOnMint(true);
      await expect(amend(g, ORDER, [entry(N(0), u(1_000_000), { allocations: [{ subSupplier: g.subs[1], amount: u(999_999) }] })]))
        .to.emit(g.settlement, "MilestonesAmended");
      expect(await g.token.reentrySucceeded()).to.equal(true);
      const list = await g.settlement.getAllocations(ORDER, N(0));
      expect(list.map((a) => [a.subSupplier, Number(a.status), a.amount])).to.deep.equal([
        [g.subs[1], AS.ACCEPTED, u(999_999)],
        [g.subs[0], AS.ACCEPTED, 10_000n],
      ]);
      expect((await g.settlement.getMarketMilestone(ORDER, N(0))).allocatedLive).to.equal(u(999_999) + 10_000n); // ≤ capacity
    });

    it("a lock already RECLAIMED (as after EDSD.reclaimFor) is not reclaimed again; the milestone is still REPLACED", async function () {
      // On the real EDSD, reclaimFor retires TradeSettlement as controller for good, so no later
      // amendment could mint; the token stand-in shows the branch that skips the second burn.
      const g = await loadFixture(withReentrantToken);
      await g.token.reclaim(subjectOf(ORDER, M1), ref("admin-refund"));
      expect(await g.token.reclaims()).to.equal(1n);
      const tx = amend(g, ORDER, [entry(N(0), u(1_000_000))]);
      await expect(tx).to.emit(g.settlement, "MilestoneReplaced").withArgs(ORDER, M1, u(500_000), AMEND);
      expect(await g.token.reclaims()).to.equal(2n); // M2 only
      expect((await g.settlement.getMilestone(ORDER, M1)).status).to.equal(MilestoneStatus.REPLACED);
    });
  });
});
