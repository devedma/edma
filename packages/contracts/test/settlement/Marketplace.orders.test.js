// Market orders: creation (explicit whole-cent amounts, approver organisations, advance cap,
// group reference), funding with expected fee terms, the admin parameters, views and events, and
// what ordinary-order functions do with a market order.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const m = require("../helpers/market");

const {
  id, u, OrderStatus, MilestoneStatus, LockState, CORRIDOR, TRADE_APP,
  SCHEMA_MARKET, SCHEMA_ADVANCE, SCHEMA_DISPUTE, SCHEMA_ON_BOARD, SCHEMA_ARRIVAL_QA,
  ORG_CLIENT, ORG_INSPECTOR, ORG_INSPECTOR2, ORG_ARBITER,
  FEE_TRANSFER, FEE_MARKET_RELEASE, M1, M2, ADV,
  marketFixture, twoLots, withAdvance, createMarket, fundMarket, createAndFundMarket, subjectOf,
} = m;

const ORDER = id("MKT-1");
const lot = (milestoneId, amount, independentOrg = ORG_INSPECTOR, schemaId = SCHEMA_MARKET) => ({
  milestoneId, amount, schemaId, independentOrg,
});
const advance = (milestoneId, amount) => lot(milestoneId, amount, ethers.ZeroHash, SCHEMA_ADVANCE);

describe("Marketplace / market orders: create, fund, views", function () {
  describe("constants, parameters and admin", function () {
    it("exposes the fee codes, limits and the market module", async function () {
      const f = await loadFixture(marketFixture);
      const s = f.settlement;
      expect(await s.FEE_TRANSFER()).to.equal(id("TRANSFER_FEE"));
      expect(await s.FEE_MARKET_RELEASE()).to.equal(id("MARKET_RELEASE_FEE"));
      expect(await s.MAX_ALLOCATIONS_PER_MILESTONE()).to.equal(16n);
      expect(await s.MAX_MARKET_MILESTONES()).to.equal(64n);
      expect(await s.MAX_ADVANCE_BPS_LIMIT()).to.equal(5000n);
      expect(await s.MAX_MILESTONES()).to.equal(32n);
      expect(await s.maxAdvanceBps()).to.equal(3000n);
      expect(await s.arbitrationSchemaId()).to.equal(ethers.ZeroHash);
      const module = await s.marketModule();
      expect(await ethers.provider.getCode(module)).to.not.equal("0x");
    });

    it("the market module cannot be called directly (only by DELEGATECALL from TradeSettlement)", async function () {
      const f = await loadFixture(marketFixture);
      const module = await ethers.getContractAt("TradeSettlementMarket", await f.settlement.marketModule());
      await expect(
        module.connect(f.operator).createMarketOrder(ORDER, f.supplier.address, CORRIDOR, u(1), ORG_CLIENT, ORG_ARBITER, ethers.ZeroHash, [])
      ).to.be.revertedWithCustomError(module, "OnlyDelegateCall");
      await expect(module.allocate(ORDER, M1, f.subs[0], u(1), false, ethers.ZeroHash)).to.be.revertedWithCustomError(module, "OnlyDelegateCall");
      await expect(module.acceptAllocation(ORDER, M1, 0, id("r"))).to.be.revertedWithCustomError(module, "OnlyDelegateCall");
      await expect(module.revokeAllocation(ORDER, M1, 0, 0, id("r"))).to.be.revertedWithCustomError(module, "OnlyDelegateCall");
    });

    it("setMaxAdvanceBps: default admin only, at most 5000, event; 0 allowed", async function () {
      const f = await loadFixture(marketFixture);
      const s = f.settlement;
      await expect(s.connect(f.operator).setMaxAdvanceBps(100)).to.be.revertedWithCustomError(s, "AccessControlUnauthorizedAccount");
      await expect(s.connect(f.admin).setMaxAdvanceBps(5001)).to.be.revertedWithCustomError(s, "AdvanceLimitTooHigh").withArgs(5001);
      await expect(s.connect(f.admin).setMaxAdvanceBps(5000)).to.emit(s, "MaxAdvanceBpsSet").withArgs(5000);
      await expect(s.connect(f.admin).setMaxAdvanceBps(0)).to.emit(s, "MaxAdvanceBpsSet").withArgs(0);
      expect(await s.maxAdvanceBps()).to.equal(0n);
    });

    it("setArbitrationSchema: default admin only; active, global, one required role; 0 disables", async function () {
      const f = await loadFixture(marketFixture);
      const s = f.settlement;
      await expect(s.connect(f.operator).setArbitrationSchema(SCHEMA_DISPUTE)).to.be.revertedWithCustomError(s, "AccessControlUnauthorizedAccount");
      // two required roles
      await expect(s.connect(f.admin).setArbitrationSchema(SCHEMA_MARKET)).to.be.revertedWithCustomError(s, "InvalidArbitrationSchema").withArgs(SCHEMA_MARKET);
      // unknown
      await expect(s.connect(f.admin).setArbitrationSchema(id("nope"))).to.be.revertedWithCustomError(s, "InvalidArbitrationSchema");
      // local (not global)
      const local = id("schema.local");
      await f.registry.connect(f.appOwner).setSchema(TRADE_APP, local, {
        requiredRoles: [m.ROLE_ARBITER], minAttestations: 1, maxAgeSeconds: 3600, factType: id("LOCAL"), purpose: id("X"), globalFact: false, active: true,
      });
      await expect(s.connect(f.admin).setArbitrationSchema(local)).to.be.revertedWithCustomError(s, "InvalidArbitrationSchema");
      await expect(s.connect(f.admin).setArbitrationSchema(SCHEMA_DISPUTE)).to.emit(s, "ArbitrationSchemaSet").withArgs(SCHEMA_DISPUTE);
      expect(await s.arbitrationSchemaId()).to.equal(SCHEMA_DISPUTE);
      await expect(s.connect(f.admin).setArbitrationSchema(ethers.ZeroHash)).to.emit(s, "ArbitrationSchemaSet").withArgs(ethers.ZeroHash);
    });
  });

  describe("createMarketOrder", function () {
    it("stores the order flagged market, the parties, explicit amounts and emits", async function () {
      const f = await loadFixture(marketFixture);
      const s = f.settlement;
      const ms = withAdvance();
      const tx = createMarket(f, ORDER, { milestones: ms, groupRef: id("spa-7") });
      await expect(tx).to.emit(s, "OrderCreated").withArgs(ORDER, f.supplier.address, CORRIDOR, u(1_000_000), 3);
      await expect(tx).to.emit(s, "MarketOrderCreated").withArgs(ORDER, ORG_CLIENT, ORG_ARBITER, id("spa-7"), 3000);
      await expect(tx).to.emit(s, "MarketMilestoneSet").withArgs(ORDER, ADV, u(300_000), SCHEMA_ADVANCE, ethers.ZeroHash);
      await expect(tx).to.emit(s, "MarketMilestoneSet").withArgs(ORDER, M1, u(350_000), SCHEMA_MARKET, ORG_INSPECTOR);
      await expect(tx).to.emit(s, "MarketMilestoneSet").withArgs(ORDER, M2, u(350_000), SCHEMA_MARKET, ORG_INSPECTOR2);
      expect(await s.isMarketOrder(ORDER)).to.equal(true);
      expect(await s.orderCount()).to.equal(1n);
      const o = await s.getOrder(ORDER);
      expect(o.status).to.equal(OrderStatus.CREATED);
      expect(o.totalValue).to.equal(u(1_000_000));
      expect(o.milestoneCount).to.equal(3n);
      expect(o.openCount).to.equal(3n);
      const mo = await s.getMarketOrder(ORDER);
      expect([mo.clientOrg, mo.arbiterOrg, mo.maxAdvanceBps, mo.transferFeeBps, mo.transferFeeCapBps, mo.transferFeesCharged])
        .to.deep.equal([ORG_CLIENT, ORG_ARBITER, 3000n, 0n, 0n, 0n]);
      expect(await s.getMilestoneIds(ORDER)).to.deep.equal([ADV, M1, M2]);
      const m1 = await s.getMilestone(ORDER, M1);
      expect(m1.amount).to.equal(u(350_000));
      expect(m1.weightBps).to.equal(3500n); // informational
      expect(m1.schemaId).to.equal(SCHEMA_MARKET);
      expect(m1.status).to.equal(MilestoneStatus.PENDING);
      expect((await s.getMarketMilestone(ORDER, M1)).independentOrg).to.equal(ORG_INSPECTOR);
      expect((await s.getMarketMilestone(ORDER, ADV)).independentOrg).to.equal(ethers.ZeroHash);
      expect(await s.getAllocations(ORDER, M1)).to.deep.equal([]);
      // an ordinary order reads as not market, with an all-zero market part
      await m.createOrder(f, id("PO-ordinary"));
      expect(await s.isMarketOrder(id("PO-ordinary"))).to.equal(false);
      expect((await s.getMarketOrder(id("PO-ordinary"))).clientOrg).to.equal(ethers.ZeroHash);
    });

    it("weightBps is floor(amount × 10000 / total) and amounts are taken as given (no remainder rule)", async function () {
      const f = await loadFixture(marketFixture);
      const ms = [lot(M1, u("333333.33")), lot(M2, u("333333.33"), ORG_INSPECTOR2), lot(id("lot-3"), u("333333.34"))];
      await createMarket(f, ORDER, { milestones: ms, totalValue: u(1_000_000) });
      expect((await f.settlement.getMilestone(ORDER, M1)).weightBps).to.equal(3333n);
      expect((await f.settlement.getMilestone(ORDER, id("lot-3"))).amount).to.equal(u("333333.34"));
    });

    it("whole cents: totalValue and every amount; NotWholeCents otherwise", async function () {
      const f = await loadFixture(marketFixture);
      const s = f.settlement;
      const cm = await ethers.getContractFactory("CentMathHarness"); // NotWholeCents is CentMath's error
      await expect(createMarket(f, ORDER, { milestones: [lot(M1, u(1) + 1n)], totalValue: u(1) + 1n }))
        .to.be.revertedWithCustomError(cm, "NotWholeCents").withArgs(u(1) + 1n);
      await expect(createMarket(f, ORDER, { milestones: [lot(M1, u(1) + 5_000n), lot(M2, u(1) - 5_000n, ORG_INSPECTOR2)], totalValue: u(2) }))
        .to.be.revertedWithCustomError(cm, "NotWholeCents").withArgs(u(1) + 5_000n);
      await expect(createMarket(f, ORDER, { milestones: [lot(M1, 10_000n)], totalValue: 10_000n })).to.emit(s, "MarketOrderCreated");
    });

    it("the amounts must sum to the total exactly (one unit off either way: AmountsNotTotal)", async function () {
      const f = await loadFixture(marketFixture);
      const s = f.settlement;
      await expect(createMarket(f, ORDER, { totalValue: u(1_000_000) + 10_000n }))
        .to.be.revertedWithCustomError(s, "AmountsNotTotal").withArgs(u(1_000_000), u(1_000_000) + 10_000n);
      await expect(createMarket(f, ORDER, { totalValue: u(1_000_000) - 10_000n }))
        .to.be.revertedWithCustomError(s, "AmountsNotTotal");
      // a single amount above the total is refused before summing
      await expect(createMarket(f, ORDER, { milestones: [lot(M1, ethers.MaxUint256), lot(M2, ethers.MaxUint256, ORG_INSPECTOR2)], totalValue: u(1) }))
        .to.be.revertedWithCustomError(s, "AmountsNotTotal").withArgs(ethers.MaxUint256, u(1));
    });

    it("milestone count: 1..64 (65 reverts); 64 lots are accepted", async function () {
      const f = await loadFixture(marketFixture);
      const s = f.settlement;
      const many = (n) => Array.from({ length: n }, (_, i) => lot(id(`lot-${i}`), u(1_000)));
      await expect(createMarket(f, ORDER, { milestones: [] , totalValue: u(1) })).to.be.revertedWithCustomError(s, "InvalidMilestoneCount").withArgs(0);
      await expect(createMarket(f, ORDER, { milestones: many(65), gasLimit: 16_000_000 })).to.be.revertedWithCustomError(s, "InvalidMilestoneCount").withArgs(65);
      await createMarket(f, ORDER, { milestones: many(64), gasLimit: 16_000_000 });
      expect((await s.getOrder(ORDER)).milestoneCount).to.equal(64n);
    });

    it("the checks of createOrder: order id, supplier, total, milestone ids, schemas", async function () {
      const f = await loadFixture(marketFixture);
      const s = f.settlement;
      await expect(createMarket(f, ethers.ZeroHash)).to.be.revertedWithCustomError(s, "ZeroOrderId");
      await expect(createMarket(f, ORDER, { supplier: ethers.ZeroAddress })).to.be.revertedWithCustomError(s, "ZeroAddress");
      await expect(createMarket(f, ORDER, { supplier: f.treasury.address })).to.be.revertedWithCustomError(s, "SupplierIsFeeRecipient");
      await expect(createMarket(f, ORDER, { supplier: f.burnReserve.address })).to.be.revertedWithCustomError(s, "SupplierIsFeeRecipient");
      for (const bad of [await f.edsd.getAddress(), await s.getAddress(), "0x4200000000000000000000000000000000000010"]) {
        await expect(createMarket(f, ORDER, { supplier: bad })).to.be.revertedWithCustomError(s, "SupplierNotAllowed").withArgs(ethers.getAddress(bad));
      }
      await expect(createMarket(f, ORDER, { milestones: [lot(M1, 0n)], totalValue: 0n })).to.be.revertedWithCustomError(s, "ZeroTotalValue");
      const big = (1n << 160n);
      await expect(createMarket(f, ORDER, { milestones: [lot(M1, u(1))], totalValue: big })).to.be.revertedWithCustomError(s, "TotalValueTooLarge");
      await expect(createMarket(f, ORDER, { milestones: [lot(ethers.ZeroHash, u(1))] })).to.be.revertedWithCustomError(s, "ZeroMilestoneId");
      await expect(createMarket(f, ORDER, { milestones: [lot(M1, 0n), lot(M2, u(1), ORG_INSPECTOR2)] })).to.be.revertedWithCustomError(s, "ZeroTranche").withArgs(M1);
      await expect(createMarket(f, ORDER, { milestones: [lot(M1, u(1)), lot(M1, u(1))] })).to.be.revertedWithCustomError(s, "DuplicateMilestone").withArgs(M1);
      await expect(createMarket(f, ORDER, { milestones: [lot(M1, u(1), ORG_INSPECTOR, id("unknown"))] })).to.be.revertedWithCustomError(s, "SchemaNotActive");
      const local = id("schema.market.local");
      await f.registry.connect(f.appOwner).setSchema(TRADE_APP, local, {
        requiredRoles: [m.ROLE_CLIENT, m.ROLE_INDEPENDENT], minAttestations: 2, maxAgeSeconds: 3600, factType: id("LOCAL"), purpose: id("X"), globalFact: false, active: true,
      });
      await expect(createMarket(f, ORDER, { milestones: [lot(M1, u(1), ORG_INSPECTOR, local)] })).to.be.revertedWithCustomError(s, "SchemaNotGlobal").withArgs(local);
      await createMarket(f, ORDER);
      await expect(createMarket(f, ORDER)).to.be.revertedWithCustomError(s, "OrderExists");
      // an ordinary order id is taken for a market order too, and the reverse
      await m.createOrder(f, id("PO-x"));
      await expect(createMarket(f, id("PO-x"))).to.be.revertedWithCustomError(s, "OrderExists");
      await expect(m.createOrder(f, ORDER)).to.be.revertedWithCustomError(s, "OrderExists");
    });

    it("approver organisations: client ≠ 0; independent ≠ client and ≠ arbiter; schema shape matches", async function () {
      const f = await loadFixture(marketFixture);
      const s = f.settlement;
      await expect(createMarket(f, ORDER, { clientOrg: ethers.ZeroHash })).to.be.revertedWithCustomError(s, "ZeroOrg");
      await expect(createMarket(f, ORDER, { milestones: [lot(M1, u(1), ORG_CLIENT)] })).to.be.revertedWithCustomError(s, "ApproverOrgsNotDistinct").withArgs(M1);
      await expect(createMarket(f, ORDER, { milestones: [lot(M1, u(1), ORG_ARBITER)] })).to.be.revertedWithCustomError(s, "ApproverOrgsNotDistinct").withArgs(M1);
      // two-role schema for an advance, one-role schema for an inspected lot
      await expect(createMarket(f, ORDER, { milestones: [lot(M1, u(1), ethers.ZeroHash, SCHEMA_MARKET)], totalValue: u(1) }))
        .to.be.revertedWithCustomError(s, "SchemaApproverMismatch").withArgs(M1, SCHEMA_MARKET);
      await expect(createMarket(f, ORDER, { milestones: [lot(M1, u(1), ORG_INSPECTOR, SCHEMA_ADVANCE)] }))
        .to.be.revertedWithCustomError(s, "SchemaApproverMismatch").withArgs(M1, SCHEMA_ADVANCE);
      // an ordinary trade schema with one role (ON_BOARD) for an inspected lot; two roles but
      // three attestations required
      await expect(createMarket(f, ORDER, { milestones: [lot(M1, u(1), ORG_INSPECTOR, SCHEMA_ON_BOARD)] }))
        .to.be.revertedWithCustomError(s, "SchemaApproverMismatch");
      const three = id("schema.market.three");
      await f.registry.connect(f.appOwner).setSchema(TRADE_APP, three, {
        requiredRoles: [m.ROLE_CLIENT, m.ROLE_INDEPENDENT], minAttestations: 3, maxAgeSeconds: 3600, factType: m.MARKET_FACT, purpose: m.P_RELEASE, globalFact: true, active: true,
      });
      await expect(createMarket(f, ORDER, { milestones: [lot(M1, u(1), ORG_INSPECTOR, three)] }))
        .to.be.revertedWithCustomError(s, "SchemaApproverMismatch").withArgs(M1, three);
      // no arbiter: an advance (independent 0) is fine with arbiter 0
      await expect(createMarket(f, ORDER, { arbiterOrg: ethers.ZeroHash, milestones: [advance(ADV, u(3)), lot(M1, u(7))] }))
        .to.emit(s, "MarketOrderCreated").withArgs(ORDER, ORG_CLIENT, ethers.ZeroHash, id("group:" + ORDER), 3000);
      // a schema of the ordinary trade flow with two roles (ARRIVAL_QA) is shape-compatible: the
      // contract checks the shape, not the schema id
      await expect(createMarket(f, id("MKT-qa"), { milestones: [lot(M1, u(1), ORG_INSPECTOR, SCHEMA_ARRIVAL_QA)] })).to.emit(s, "MarketOrderCreated");
    });

    it("advance cap: 30% accepted, 30% + 1 bps refused; maxAdvanceBps snapshotted; 0 refuses any advance", async function () {
      const f = await loadFixture(marketFixture);
      const s = f.settlement;
      // 30% exactly, in two advances
      await createMarket(f, ORDER, { milestones: [advance(ADV, u(200_000)), advance(id("adv-2"), u(100_000)), lot(M1, u(700_000))] });
      // 30.01%
      await expect(createMarket(f, id("MKT-2"), { milestones: [advance(ADV, u(300_100)), lot(M1, u(699_900))] }))
        .to.be.revertedWithCustomError(s, "AdvanceCapExceeded").withArgs(u(300_100), u(300_000));
      await s.connect(f.admin).setMaxAdvanceBps(0);
      await expect(createMarket(f, id("MKT-3"), { milestones: [advance(ADV, u("0.01")), lot(M1, u(999_999.99))] }))
        .to.be.revertedWithCustomError(s, "AdvanceCapExceeded").withArgs(u("0.01"), 0);
      // without advances, still fine
      await createMarket(f, id("MKT-4"));
      // the first order keeps its snapshot
      expect((await s.getMarketOrder(ORDER)).maxAdvanceBps).to.equal(3000n);
      expect((await s.getMarketOrder(id("MKT-4"))).maxAdvanceBps).to.equal(0n);
    });

    it("operator only, and not while paused", async function () {
      const f = await loadFixture(marketFixture);
      const s = f.settlement;
      await expect(createMarket(f, ORDER, { operator: f.stranger })).to.be.revertedWithCustomError(s, "AccessControlUnauthorizedAccount");
      await expect(createMarket(f, ORDER, { operator: f.admin })).to.be.revertedWithCustomError(s, "AccessControlUnauthorizedAccount");
      await s.connect(f.guardian).pause();
      await expect(createMarket(f, ORDER)).to.be.revertedWithCustomError(s, "EnforcedPause");
      await s.connect(f.admin).unpause();
      await createMarket(f, ORDER);
    });
  });

  describe("fundMarketOrder", function () {
    it("mints one lock per milestone, fixes release and transfer terms, emits all three events", async function () {
      const f = await loadFixture(marketFixture);
      const s = f.settlement;
      await createMarket(f, ORDER);
      const pay = id("wire:MKT-1");
      const tx = s.connect(f.operator).fundMarketOrder(ORDER, pay, 0, 100);
      await expect(tx).to.emit(s, "OrderFunded").withArgs(ORDER, u(1_000_000), pay);
      await expect(tx).to.emit(s, "OrderFeeTermsFixed").withArgs(ORDER, 0, 1);
      await expect(tx).to.emit(s, "TransferFeeTermsFixed").withArgs(ORDER, 100, 100);
      await expect(tx).to.emit(f.edsd, "LockedMint");
      expect(await f.edsd.lockedOf(f.supplier.address)).to.equal(u(1_000_000));
      for (const mid of [M1, M2]) {
        const lock = await f.edsd.getLock(await s.getAddress(), subjectOf(ORDER, mid));
        expect(lock.state).to.equal(LockState.LOCKED);
        expect(lock.amount).to.equal(u(500_000));
      }
      expect((await s.getOrder(ORDER)).status).to.equal(OrderStatus.FUNDED);
      expect(await s.feeTermsOf(ORDER)).to.deep.equal([true, 0n, 1n]);
      const mo = await s.getMarketOrder(ORDER);
      expect([mo.transferFeeBps, mo.transferFeeCapBps]).to.deep.equal([100n, 100n]);
    });

    it("FeeTermsMismatch for either expected rate; the funding transaction proves the zero release fee", async function () {
      const f = await loadFixture(marketFixture);
      const s = f.settlement;
      await createMarket(f, ORDER);
      await expect(fundMarket(f, ORDER, { releaseBps: 50 }))
        .to.be.revertedWithCustomError(s, "FeeTermsMismatch").withArgs(FEE_MARKET_RELEASE, 50, 0);
      await expect(fundMarket(f, ORDER, { transferBps: 99 }))
        .to.be.revertedWithCustomError(s, "FeeTermsMismatch").withArgs(FEE_TRANSFER, 99, 100);
      // a misconfigured router: market release fee set to 0.5% → the platform's expected 0 refuses it
      await f.feeRouter.connect(f.admin).setGlobalFee(FEE_MARKET_RELEASE, 50, 150);
      await expect(fundMarket(f, ORDER)).to.be.revertedWithCustomError(s, "FeeTermsMismatch").withArgs(FEE_MARKET_RELEASE, 0, 50);
      // a corridor override counts too
      await f.feeRouter.connect(f.admin).setGlobalFee(FEE_MARKET_RELEASE, 0, 1);
      await f.feeRouter.connect(f.admin).setCorridorOverride(CORRIDOR, FEE_TRANSFER, 200, 200);
      await expect(fundMarket(f, ORDER)).to.be.revertedWithCustomError(s, "FeeTermsMismatch").withArgs(FEE_TRANSFER, 100, 200);
      await fundMarket(f, ORDER, { transferBps: 200 });
      expect((await s.getMarketOrder(ORDER)).transferFeeBps).to.equal(200n);
      expect(await f.edsd.lockedOf(f.supplier.address)).to.equal(u(1_000_000));
    });

    it("FEE_TRANSFER not set: fundMarketOrder reverts FeeCodeNotActive (nothing minted); ordinary orders fund", async function () {
      const f = await loadFixture(m.deployFixture); // plain trade fixture: no market fee codes
      const s = f.settlement;
      // the market part of the fixture without the fee codes
      await f.registry.connect(f.admin).registerFactType(m.MARKET_FACT, true);
      await f.registry.connect(f.admin).setFactTypeApplication(m.MARKET_FACT, TRADE_APP, true);
      await f.registry.connect(f.admin).registerFactPurpose(m.MARKET_FACT, m.P_RELEASE);
      await f.registry.connect(f.appOwner).setSchema(TRADE_APP, SCHEMA_MARKET, {
        requiredRoles: [m.ROLE_CLIENT, m.ROLE_INDEPENDENT], minAttestations: 2, maxAgeSeconds: m.SEVEN_DAYS, factType: m.MARKET_FACT, purpose: m.P_RELEASE, globalFact: true, active: true,
      });
      await createMarket(f, ORDER);
      const router = f.feeRouter;
      await expect(fundMarket(f, ORDER)).to.be.revertedWithCustomError(router, "FeeCodeNotActive").withArgs(FEE_MARKET_RELEASE);
      await router.connect(f.admin).setGlobalFee(FEE_MARKET_RELEASE, 0, 1);
      await expect(fundMarket(f, ORDER)).to.be.revertedWithCustomError(router, "FeeCodeNotActive").withArgs(FEE_TRANSFER);
      expect(await f.edsd.totalSupply()).to.equal(0n);
      await m.createAndFund(f, id("PO-1"));
      expect(await f.edsd.totalSupply()).to.equal(m.PO_TOTAL);
    });

    it("fundOrder refuses a market order (UseFundMarketOrder); fundMarketOrder refuses an ordinary one (NotMarketOrder)", async function () {
      const f = await loadFixture(marketFixture);
      const s = f.settlement;
      await createMarket(f, ORDER);
      await expect(s.connect(f.operator).fundOrder(ORDER, id("p"))).to.be.revertedWithCustomError(s, "UseFundMarketOrder").withArgs(ORDER);
      await m.createOrder(f, id("PO-1"));
      await expect(s.connect(f.operator).fundMarketOrder(id("PO-1"), id("p"), 0, 100)).to.be.revertedWithCustomError(s, "NotMarketOrder").withArgs(id("PO-1"));
      await expect(s.connect(f.operator).fundMarketOrder(id("nope"), id("p"), 0, 100)).to.be.revertedWithCustomError(s, "OrderNotFound");
    });

    it("status, reference, role and pause", async function () {
      const f = await loadFixture(marketFixture);
      const s = f.settlement;
      await createMarket(f, ORDER);
      await expect(fundMarket(f, ORDER, { paymentRef: ethers.ZeroHash })).to.be.revertedWithCustomError(s, "ZeroReference");
      await expect(fundMarket(f, ORDER, { operator: f.stranger })).to.be.revertedWithCustomError(s, "AccessControlUnauthorizedAccount");
      await s.connect(f.guardian).pause();
      await expect(fundMarket(f, ORDER)).to.be.revertedWithCustomError(s, "EnforcedPause");
      await s.connect(f.admin).unpause();
      await fundMarket(f, ORDER);
      await expect(fundMarket(f, ORDER)).to.be.revertedWithCustomError(s, "OrderNotCreated").withArgs(ORDER, OrderStatus.FUNDED);
    });

    it("terms are fixed at funding: a later router change reaches only orders funded after it", async function () {
      const f = await loadFixture(marketFixture);
      const s = f.settlement;
      await createAndFundMarket(f, ORDER);
      await f.feeRouter.connect(f.admin).setGlobalFee(FEE_TRANSFER, 200, 300);
      await createAndFundMarket(f, id("MKT-2"), { transferBps: 200 });
      const a = await s.getMarketOrder(ORDER);
      const b = await s.getMarketOrder(id("MKT-2"));
      expect([a.transferFeeBps, a.transferFeeCapBps]).to.deep.equal([100n, 100n]);
      expect([b.transferFeeBps, b.transferFeeCapBps]).to.deep.equal([200n, 300n]);
    });

    it("a supplier that is not a participant: funding reverts in EDSD (as for ordinary orders)", async function () {
      const f = await loadFixture(marketFixture);
      await createMarket(f, ORDER, { supplier: f.stranger.address });
      await expect(fundMarket(f, ORDER)).to.be.revertedWithCustomError(f.edsd, "RecipientNotParticipant").withArgs(f.stranger.address);
    });
  });

  describe("ordinary-order functions on market orders", function () {
    it("setFrozen, cancelMilestone and cancelOrder work unchanged (whole lock reclaimed)", async function () {
      const f = await loadFixture(marketFixture);
      const s = f.settlement;
      await createAndFundMarket(f, ORDER);
      await expect(s.connect(f.operator).setFrozen(ORDER, M1, true, "dispute")).to.emit(s, "MilestoneFrozen");
      await expect(s.connect(f.operator).cancelMilestone(ORDER, M1, id("refund-1")))
        .to.emit(s, "MilestoneCancelled").withArgs(ORDER, M1, u(500_000), id("refund-1"));
      await expect(s.connect(f.operator).cancelOrder(ORDER, id("refund-2")))
        .to.emit(s, "MilestoneCancelled").withArgs(ORDER, M2, u(500_000), id("refund-2"));
      expect(await f.edsd.totalSupply()).to.equal(0n);
      expect((await s.getOrder(ORDER)).status).to.equal(OrderStatus.CANCELLED);
    });

    it("cancelOrder of a CREATED market order only marks it CANCELLED", async function () {
      const f = await loadFixture(marketFixture);
      const s = f.settlement;
      await createMarket(f, ORDER);
      await expect(s.connect(f.operator).cancelOrder(ORDER, ethers.ZeroHash)).to.emit(s, "OrderCancelled");
      await expect(fundMarket(f, ORDER)).to.be.revertedWithCustomError(s, "OrderNotCreated");
    });

    it("settle of a CREATED market order is rejected E_ORDER_NOT_FUNDED (before the approver check)", async function () {
      const f = await loadFixture(marketFixture);
      const s = f.settlement;
      await createMarket(f, ORDER);
      const ev = await m.marketEvidence(f, ORDER, M1);
      await expect(m.settleWith(f, ORDER, M1, ev))
        .to.emit(s, "SettlementRejected").withArgs(ORDER, M1, m.Outcome.FAIL_PENDING_FUNDS, "E_ORDER_NOT_FUNDED");
    });
  });
});
