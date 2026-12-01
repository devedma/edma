// Round 2 of the internal adversarial review — two concerns the review raised without a proof
// of concept, closed cheaply: the default-admin delay is bounded, and TradeSettlement accepts
// only schemas on shared ("global") fact types.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const trade = require("../helpers/fixture");
const energy = require("../energy/_fixture");

const id = (s) => ethers.id(s);
const DAYS_30 = 30 * 24 * 3600;

/// Both deployments in ONE fixture: two `loadFixture` calls in one test would restore two
/// unrelated snapshots, and the second would wipe out the first.
async function tradeAndEnergy() {
  const f = await trade.deployFixture();
  const e = await energy.deployFixture();
  return { f, e };
}

describe("ROUND 2 regression — concerns closed without a proof of concept", function () {
  describe("the hand-over delay of the default admin is at most 30 days (the role cannot be frozen)", function () {
    it("EDSD, TradeSettlement, FeeRouter (PermanentAdmin) and EnergyApplication: changeDefaultAdminDelay above 30 days reverts DefaultAdminDelayTooLong; 30 days is accepted; only the admin can ask", async function () {
      const { f, e } = await loadFixture(tradeAndEnergy);
      const cases = [[f.edsd, f.admin, f.stranger], [f.settlement, f.admin, f.stranger], [f.feeRouter, f.admin, f.stranger], [e.app, e.energyAdmin, e.stranger]];
      for (const [contract, admin, stranger] of cases) {
        expect(await contract.MAX_DEFAULT_ADMIN_DELAY()).to.equal(BigInt(DAYS_30));
        for (const tooLong of [DAYS_30 + 1, 365 * 24 * 3600, 2 ** 47]) {
          await expect(contract.connect(admin).changeDefaultAdminDelay(tooLong))
            .to.be.revertedWithCustomError(contract, "DefaultAdminDelayTooLong").withArgs(tooLong, DAYS_30);
        }
        await expect(contract.connect(stranger).changeDefaultAdminDelay(3600))
          .to.be.revertedWithCustomError(contract, "AccessControlUnauthorizedAccount");
        const before = await contract.defaultAdminDelay();
        await expect(contract.connect(admin).changeDefaultAdminDelay(DAYS_30)).to.emit(contract, "DefaultAdminDelayChangeScheduled");
        expect(await contract.defaultAdminDelay()).to.equal(before); // scheduled, not yet in force
        // Once in force, a hand-over still completes: 30 days later the new admin accepts.
        await time.increase(5 * 24 * 3600 + 1); // OpenZeppelin: an increase takes effect after at most 5 days
        expect(await contract.defaultAdminDelay()).to.equal(BigInt(DAYS_30));
        await contract.connect(admin).beginDefaultAdminTransfer(stranger.address);
        await time.increase(DAYS_30 + 1);
        await contract.connect(stranger).acceptDefaultAdminTransfer();
        expect(await contract.defaultAdmin()).to.equal(stranger.address);
      }
    });

    it("a delay above 30 days is refused at deployment too (EDSD, FeeRouter, TradeSettlement, BurnReserve, EnergyApplication)", async function () {
      const { f, e } = await loadFixture(tradeAndEnergy);
      const tooLong = DAYS_30 + 1;
      const deploy = async (name, args) => (await ethers.getContractFactory(name)).deploy(...args);
      const a = f.admin.address;
      const edsd = await ethers.getContractFactory("EDSD");
      await expect(edsd.deploy(a, tooLong)).to.be.revertedWithCustomError(edsd, "DefaultAdminDelayTooLong").withArgs(tooLong, DAYS_30);
      await (await edsd.deploy(a, DAYS_30)).waitForDeployment();
      const router = await ethers.getContractFactory("FeeRouter");
      await expect(router.deploy(a, tooLong)).to.be.revertedWithCustomError(router, "DefaultAdminDelayTooLong");
      const settlement = await ethers.getContractFactory("TradeSettlement");
      await expect(settlement.deploy(
        await f.gate.getAddress(), await f.edsd.getAddress(), await f.feeRouter.getAddress(), trade.TRADE_APP, a, tooLong,
        f.treasury.address, f.burnReserve.address
      )).to.be.revertedWithCustomError(settlement, "DefaultAdminDelayTooLong");
      const edm = await deploy("MockBridgedEDM", [a]);
      const reserve = await ethers.getContractFactory("BurnReserve");
      await expect(reserve.deploy(await f.edsd.getAddress(), await edm.getAddress(), a, tooLong, 1000, 3600, 1000, 3600))
        .to.be.revertedWithCustomError(reserve, "DefaultAdminDelayTooLong");
      const app = await ethers.getContractFactory("EnergyApplication");
      await expect(app.deploy(
        await e.gate.getAddress(), await e.ledger.getAddress(), await e.certificate.getAddress(), energy.ENERGY_APP, a, tooLong
      )).to.be.revertedWithCustomError(app, "DefaultAdminDelayTooLong").withArgs(tooLong, DAYS_30);
    });
  });

  describe("TradeSettlement releases money only on shared facts", function () {
    it("createOrder reverts SchemaNotGlobal for a milestone whose schema is the application's own (local) one — the operator cannot opt out of the network's approval of attestor keys", async function () {
      const f = await loadFixture(trade.deployFixture);
      const LOCAL = id("schema.trade.local.v1");
      // The application owner can still define a local schema in its own space (with keys only it admitted) …
      await f.registry.connect(f.appOwner).setSchema(trade.TRADE_APP, LOCAL, {
        requiredRoles: [trade.ROLE_CARRIER], minAttestations: 1, maxAgeSeconds: 3600,
        factType: id("TRADE_LOCAL_FACT"), purpose: trade.ON_BOARD, globalFact: false, active: true,
      });
      expect((await f.registry.getSchema(trade.TRADE_APP, LOCAL)).active).to.equal(true);
      // … but no order can be created on it, in any position of the schedule.
      for (const position of [0, 1, 2]) {
        const milestones = trade.standardMilestones();
        milestones[position].schemaId = LOCAL;
        await expect(trade.createOrder(f, id("order.local." + position), { milestones }))
          .to.be.revertedWithCustomError(f.settlement, "SchemaNotGlobal").withArgs(LOCAL);
      }
      await expect(trade.createOrder(f, id("order.local.only"), {
        milestones: [{ milestoneId: trade.ON_BOARD, weightBps: 10000, schemaId: LOCAL }],
      })).to.be.revertedWithCustomError(f.settlement, "SchemaNotGlobal").withArgs(LOCAL);
      expect(await f.settlement.orderCount()).to.equal(0n);
      // The standard (global) schedule is unaffected.
      await trade.createAndFund(f, id("order.global"));
      await trade.settleOk(f, id("order.global"), trade.ON_BOARD);
    });
  });
});
