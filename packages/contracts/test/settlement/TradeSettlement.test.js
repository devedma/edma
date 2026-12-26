const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const { anyValue } = require("@nomicfoundation/hardhat-chai-matchers/withArgs");
const h = require("../helpers/fixture");

const {
  id, u, Outcome, OrderStatus, MilestoneStatus, LockState,
  TRADE_APP, CORRIDOR, ON_BOARD, CUSTOMS, ARRIVAL_QA,
  SCHEMA_ON_BOARD, SCHEMA_CUSTOMS, SCHEMA_ARRIVAL_QA,
  ROLE_CARRIER, ROLE_CUSTOMS_BROKER, ROLE_QA_LAB, ROLE_PORT_AUTHORITY,
  PO_TOTAL, ADMIN_DELAY, standardMilestones, deployFixture, subjectOf,
  createOrder, createAndFund, evidenceFor, settleWith, settleResult, settleOk, moneyState,
} = h;

describe("TradeSettlement", function () {
  const ORDER = id("PO-1");
  const ORDER2 = id("PO-2");
  const PAYMENT = id("wire:PO-1");
  const REFUND = id("refund:PO-1");

  async function funded() {
    const f = await deployFixture();
    await createOrder(f, ORDER);
    await f.settlement.connect(f.operator).fundOrder(ORDER, PAYMENT);
    return f;
  }

  async function created() {
    const f = await deployFixture();
    await createOrder(f, ORDER);
    return f;
  }

  const operatorRole = (f) => f.settlement.OPERATOR_ROLE();

  // ─────────────────────────────────────────────────────────────────────────────
  describe("deployment", function () {
    it("stores its wiring and grants only the admin role", async function () {
      const f = await loadFixture(deployFixture);
      const s = f.settlement;
      expect(await s.gate()).to.equal(await f.gate.getAddress());
      expect(await s.edsd()).to.equal(await f.edsd.getAddress());
      expect(await s.feeRouter()).to.equal(await f.feeRouter.getAddress());
      expect(await s.registry()).to.equal(await f.registry.getAddress());
      expect(await s.appId()).to.equal(TRADE_APP);
      expect(await s.treasury()).to.equal(f.treasury.address);
      expect(await s.burnReserve()).to.equal(f.burnReserve.address);
      expect(await s.hasRole(await s.DEFAULT_ADMIN_ROLE(), f.admin.address)).to.equal(true);
      expect(await s.hasRole(await s.OPERATOR_ROLE(), f.admin.address)).to.equal(false);
      expect(await s.OPERATOR_ROLE()).to.equal(id("OPERATOR_ROLE"));
      expect(await s.PAUSER_ROLE()).to.equal(id("PAUSER_ROLE"));
      expect(await s.hasRole(await s.PAUSER_ROLE(), f.admin.address)).to.equal(false);
      expect(await s.defaultAdmin()).to.equal(f.admin.address);
      expect(await s.defaultAdminDelay()).to.equal(BigInt(ADMIN_DELAY));
      expect(await s.paused()).to.equal(false);
      expect(await s.receiptCount()).to.equal(0n);
      expect(await s.orderCount()).to.equal(0n);
    });

    it("subjectOf is keccak256(abi.encode(orderId, milestoneId))", async function () {
      const f = await loadFixture(deployFixture);
      expect(await f.settlement.subjectOf(ORDER, ON_BOARD)).to.equal(subjectOf(ORDER, ON_BOARD));
      expect(await f.settlement.subjectOf(ORDER, ON_BOARD)).to.not.equal(await f.settlement.subjectOf(ORDER, CUSTOMS));
      expect(await f.settlement.subjectOf(ORDER, ON_BOARD)).to.not.equal(await f.settlement.subjectOf(ORDER2, ON_BOARD));
    });

    it("rejects zero addresses, a zero appId and EDSD as a fee recipient", async function () {
      const f = await loadFixture(deployFixture);
      const F = await ethers.getContractFactory("TradeSettlement");
      const good = [
        await f.gate.getAddress(), await f.edsd.getAddress(), await f.feeRouter.getAddress(),
        TRADE_APP, f.admin.address, ADMIN_DELAY, f.treasury.address, f.burnReserve.address,
      ];
      for (const i of [0, 1, 2, 6, 7]) {
        const args = [...good];
        args[i] = ethers.ZeroAddress;
        await expect(F.deploy(...args), `argument ${i}`).to.be.revertedWithCustomError(F, "ZeroAddress");
      }
      // a zero admin is refused by the admin rules, before anything else
      const zeroAdmin = [...good];
      zeroAdmin[4] = ethers.ZeroAddress;
      await expect(F.deploy(...zeroAdmin))
        .to.be.revertedWithCustomError(F, "AccessControlInvalidDefaultAdmin")
        .withArgs(ethers.ZeroAddress);
      const zeroApp = [...good];
      zeroApp[3] = ethers.ZeroHash;
      await expect(F.deploy(...zeroApp)).to.be.revertedWithCustomError(F, "ZeroAppId");
      for (const i of [6, 7]) {
        const args = [...good];
        args[i] = good[1];
        await expect(F.deploy(...args)).to.be.revertedWithCustomError(F, "InvalidRecipient");
      }
    });

    it("accepts a zero admin delay (devnets)", async function () {
      const f = await loadFixture(deployFixture);
      const F = await ethers.getContractFactory("TradeSettlement");
      const s = await F.deploy(
        await f.gate.getAddress(), await f.edsd.getAddress(), await f.feeRouter.getAddress(),
        TRADE_APP, f.admin.address, 0, f.treasury.address, f.burnReserve.address
      );
      expect(await s.defaultAdminDelay()).to.equal(0n);
      expect(await s.defaultAdmin()).to.equal(f.admin.address);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("createOrder", function () {
    it("stores the order, fixes the tranches and emits", async function () {
      const f = await loadFixture(deployFixture);
      await expect(createOrder(f, ORDER))
        .to.emit(f.settlement, "OrderCreated")
        .withArgs(ORDER, f.supplier.address, CORRIDOR, PO_TOTAL, 3);

      const o = await f.settlement.getOrder(ORDER);
      expect(o.supplier).to.equal(f.supplier.address);
      expect(o.corridorId).to.equal(CORRIDOR);
      expect(o.totalValue).to.equal(PO_TOTAL);
      expect(o.status).to.equal(OrderStatus.CREATED);
      expect(o.feesCharged).to.equal(0n);
      expect(o.milestoneCount).to.equal(3n);
      expect(o.openCount).to.equal(3n);
      expect(o.paymentRef).to.equal(ethers.ZeroHash);

      expect(await f.settlement.getMilestoneIds(ORDER)).to.deep.equal([ON_BOARD, CUSTOMS, ARRIVAL_QA]);
      const expected = [
        [ON_BOARD, 3000n, SCHEMA_ON_BOARD, u(90000)],
        [CUSTOMS, 4000n, SCHEMA_CUSTOMS, u(120000)],
        [ARRIVAL_QA, 3000n, SCHEMA_ARRIVAL_QA, u(90000)],
      ];
      for (const [mid, weight, schemaId, amount] of expected) {
        const m = await f.settlement.getMilestone(ORDER, mid);
        expect(m.weightBps).to.equal(weight);
        expect(m.schemaId).to.equal(schemaId);
        expect(m.status).to.equal(MilestoneStatus.PENDING);
        expect(m.frozen).to.equal(false);
        expect(m.amount).to.equal(amount);
        expect(m.recordId).to.equal(ethers.ZeroHash);
        expect(m.receiptId).to.equal(ethers.ZeroHash);
      }
      expect(await f.settlement.orderCount()).to.equal(1n);
      // Creating an order moves no money.
      expect(await f.edsd.totalSupply()).to.equal(0n);
    });

    it("only the operator", async function () {
      const f = await loadFixture(deployFixture);
      for (const who of [f.stranger, f.admin, f.supplier, f.appOwner]) {
        await expect(createOrder(f, ORDER, { operator: who }))
          .to.be.revertedWithCustomError(f.settlement, "AccessControlUnauthorizedAccount")
          .withArgs(who.address, await operatorRole(f));
      }
    });

    it("rejects a zero order id", async function () {
      const f = await loadFixture(deployFixture);
      await expect(createOrder(f, ethers.ZeroHash)).to.be.revertedWithCustomError(f.settlement, "ZeroOrderId");
    });

    it("rejects an order id already used, in any state", async function () {
      const f = await loadFixture(deployFixture);
      await createOrder(f, ORDER);
      await expect(createOrder(f, ORDER)).to.be.revertedWithCustomError(f.settlement, "OrderExists").withArgs(ORDER);
      await f.settlement.connect(f.operator).cancelOrder(ORDER, ethers.ZeroHash);
      await expect(createOrder(f, ORDER)).to.be.revertedWithCustomError(f.settlement, "OrderExists");
    });

    it("rejects a zero supplier", async function () {
      const f = await loadFixture(deployFixture);
      await expect(createOrder(f, ORDER, { supplier: ethers.ZeroAddress })).to.be.revertedWithCustomError(
        f.settlement,
        "ZeroAddress"
      );
    });

    it("rejects a zero total", async function () {
      const f = await loadFixture(deployFixture);
      await expect(createOrder(f, ORDER, { totalValue: 0n })).to.be.revertedWithCustomError(f.settlement, "ZeroTotalValue");
    });

    it("rejects a total above 2^160 - 1; accepts exactly that", async function () {
      const f = await loadFixture(deployFixture);
      const max = 2n ** 160n - 1n;
      for (const totalValue of [max + 1n, ethers.MaxUint256]) {
        await expect(createOrder(f, ORDER, { totalValue }))
          .to.be.revertedWithCustomError(f.settlement, "TotalValueTooLarge")
          .withArgs(totalValue);
      }
      await expect(createOrder(f, ORDER, { totalValue: max })).to.emit(f.settlement, "OrderCreated");
      const amounts = [];
      for (const mid of [ON_BOARD, CUSTOMS, ARRIVAL_QA]) amounts.push((await f.settlement.getMilestone(ORDER, mid)).amount);
      expect(amounts[0] + amounts[1] + amounts[2]).to.equal(max);

      // the largest order settles, and its receipt reports the fee shares that were actually paid
      await f.settlement.connect(f.operator).fundOrder(ORDER, PAYMENT);
      await settleOk(f, ORDER, ON_BOARD);
      const ms = await f.settlement.getMilestone(ORDER, ON_BOARD);
      const r = await f.settlement.getReceipt(ms.receiptId);
      expect(r.trancheGross).to.equal(amounts[0]);
      expect(r.fee).to.be.greaterThan(0n);
      expect(r.treasuryAmount).to.equal(await f.edsd.balanceOf(f.treasury.address));
      expect(r.burnReserveAmount).to.equal(await f.edsd.balanceOf(f.burnReserve.address));
      expect(r.treasuryAmount + r.burnReserveAmount).to.equal(r.fee);
      expect(r.netToSupplier).to.equal(amounts[0] - r.fee);
    });

    it("rejects no milestones and more than 32; accepts exactly 32", async function () {
      const f = await loadFixture(deployFixture);
      await expect(createOrder(f, ORDER, { milestones: [] }))
        .to.be.revertedWithCustomError(f.settlement, "InvalidMilestoneCount")
        .withArgs(0);

      const many = (n) =>
        Array.from({ length: n }, (_, i) => ({
          milestoneId: id("M" + i),
          weightBps: i === n - 1 ? 10000 - 312 * (n - 1) : 312,
          schemaId: SCHEMA_ON_BOARD,
        }));
      const tooMany = Array.from({ length: 33 }, (_, i) => ({
        milestoneId: id("M" + i),
        weightBps: i === 32 ? 16 : 312,
        schemaId: SCHEMA_ON_BOARD,
      }));
      expect(tooMany.reduce((a, m) => a + m.weightBps, 0)).to.equal(10000);
      await expect(createOrder(f, ORDER, { milestones: tooMany }))
        .to.be.revertedWithCustomError(f.settlement, "InvalidMilestoneCount")
        .withArgs(33);

      const max = many(32);
      expect(max.reduce((a, m) => a + m.weightBps, 0)).to.equal(10000);
      await createOrder(f, ORDER, { milestones: max });
      const o = await f.settlement.getOrder(ORDER);
      expect(o.milestoneCount).to.equal(32n);
      let sum = 0n;
      for (const mid of await f.settlement.getMilestoneIds(ORDER)) sum += (await f.settlement.getMilestone(ORDER, mid)).amount;
      expect(sum).to.equal(PO_TOTAL);
    });

    it("rejects a zero milestone id", async function () {
      const f = await loadFixture(deployFixture);
      const ms = standardMilestones();
      ms[1].milestoneId = ethers.ZeroHash;
      await expect(createOrder(f, ORDER, { milestones: ms })).to.be.revertedWithCustomError(f.settlement, "ZeroMilestoneId");
    });

    it("rejects duplicate milestone ids", async function () {
      const f = await loadFixture(deployFixture);
      const ms = standardMilestones();
      ms[2].milestoneId = ON_BOARD;
      await expect(createOrder(f, ORDER, { milestones: ms }))
        .to.be.revertedWithCustomError(f.settlement, "DuplicateMilestone")
        .withArgs(ON_BOARD);
    });

    it("rejects a zero weight", async function () {
      const f = await loadFixture(deployFixture);
      const ms = standardMilestones();
      ms[0].weightBps = 0;
      ms[1].weightBps = 7000;
      await expect(createOrder(f, ORDER, { milestones: ms }))
        .to.be.revertedWithCustomError(f.settlement, "ZeroWeight")
        .withArgs(ON_BOARD);
    });

    it("rejects weights that do not sum to exactly 100%", async function () {
      const f = await loadFixture(deployFixture);
      for (const [last, sum] of [[2999, 9999], [3001, 10001], [1, 7001]]) {
        const ms = standardMilestones();
        ms[2].weightBps = last;
        await expect(createOrder(f, ORDER, { milestones: ms }))
          .to.be.revertedWithCustomError(f.settlement, "WeightsNotHundredPercent")
          .withArgs(sum);
      }
      // a single milestone must carry 100%
      await expect(createOrder(f, ORDER, { milestones: [{ milestoneId: ON_BOARD, weightBps: 9999, schemaId: SCHEMA_ON_BOARD }] }))
        .to.be.revertedWithCustomError(f.settlement, "WeightsNotHundredPercent");
      await createOrder(f, ORDER, { milestones: [{ milestoneId: ON_BOARD, weightBps: 10000, schemaId: SCHEMA_ON_BOARD }] });
      expect((await f.settlement.getMilestone(ORDER, ON_BOARD)).amount).to.equal(PO_TOTAL);
    });

    it("rejects a schema that is unknown, deactivated, or belongs to another application", async function () {
      const f = await loadFixture(deployFixture);
      const withSchema = (schemaId) => {
        const ms = standardMilestones();
        ms[1].schemaId = schemaId;
        return ms;
      };
      await expect(createOrder(f, ORDER, { milestones: withSchema(id("schema.unknown")) }))
        .to.be.revertedWithCustomError(f.settlement, "SchemaNotActive")
        .withArgs(id("schema.unknown"));
      await expect(createOrder(f, ORDER, { milestones: withSchema(ethers.ZeroHash) })).to.be.revertedWithCustomError(
        f.settlement,
        "SchemaNotActive"
      );

      // A schema with that id exists, but in another application's space.
      const APP_B = id("app.other");
      const OTHER_SCHEMA = id("schema.other.v1");
      await f.registry.connect(f.admin).registerApplication(APP_B, f.appBOwner.address, "Other");
      await f.registry.connect(f.appBOwner).setSchema(APP_B, OTHER_SCHEMA, {
        requiredRoles: [ROLE_CARRIER], minAttestations: 1, maxAgeSeconds: 3600,
        factType: id("LOCAL"), purpose: id("P"), globalFact: false, active: true,
      });
      await expect(createOrder(f, ORDER, { milestones: withSchema(OTHER_SCHEMA) }))
        .to.be.revertedWithCustomError(f.settlement, "SchemaNotActive")
        .withArgs(OTHER_SCHEMA);

      await f.registry.connect(f.appOwner).deactivateSchema(TRADE_APP, SCHEMA_CUSTOMS);
      await expect(createOrder(f, ORDER))
        .to.be.revertedWithCustomError(f.settlement, "SchemaNotActive")
        .withArgs(SCHEMA_CUSTOMS);
    });

    it("rejects an order so small that a tranche would be zero", async function () {
      const f = await loadFixture(deployFixture);
      await expect(createOrder(f, ORDER, { totalValue: 2n }))
        .to.be.revertedWithCustomError(f.settlement, "ZeroTranche")
        .withArgs(ON_BOARD);
    });

    it("a failed creation leaves nothing behind", async function () {
      const f = await loadFixture(deployFixture);
      const ms = standardMilestones();
      ms[2].weightBps = 2999;
      await expect(createOrder(f, ORDER, { milestones: ms })).to.be.reverted;
      expect((await f.settlement.getOrder(ORDER)).status).to.equal(OrderStatus.NONE);
      expect(await f.settlement.getMilestoneIds(ORDER)).to.deep.equal([]);
      expect((await f.settlement.getMilestone(ORDER, ON_BOARD)).status).to.equal(MilestoneStatus.NONE);
      expect(await f.settlement.orderCount()).to.equal(0n);
      await createOrder(f, ORDER); // the id is still free
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("tranche rounding", function () {
    it("the last milestone takes the remainder so the amounts sum to the total exactly", async function () {
      const f = await loadFixture(deployFixture);
      const thirds = [
        { milestoneId: ON_BOARD, weightBps: 3333, schemaId: SCHEMA_ON_BOARD },
        { milestoneId: CUSTOMS, weightBps: 3333, schemaId: SCHEMA_CUSTOMS },
        { milestoneId: ARRIVAL_QA, weightBps: 3334, schemaId: SCHEMA_ARRIVAL_QA },
      ];
      const cases = [
        [id("R-1"), 100000001n, [33330000n, 33330000n, 33340001n]],
        [id("R-2"), 10n, [3n, 3n, 4n]],
        [id("R-3"), u(1000) + 7n, [333300002n, 333300002n, 333400003n]],
        [id("R-4"), 9999n, [3332n, 3332n, 3335n]],
      ];
      for (const [orderId, total, amounts] of cases) {
        await createOrder(f, orderId, { totalValue: total, milestones: thirds });
        const got = [];
        for (const mid of [ON_BOARD, CUSTOMS, ARRIVAL_QA]) got.push((await f.settlement.getMilestone(orderId, mid)).amount);
        expect(got, `total ${total}`).to.deep.equal(amounts);
        expect(got.reduce((a, b) => a + b, 0n)).to.equal(total);
      }
    });

    it("an uneven order funds and settles to the last unit", async function () {
      const f = await loadFixture(deployFixture);
      const total = u(100000) + 1n;
      const thirds = [
        { milestoneId: ON_BOARD, weightBps: 3333, schemaId: SCHEMA_ON_BOARD },
        { milestoneId: CUSTOMS, weightBps: 3333, schemaId: SCHEMA_CUSTOMS },
        { milestoneId: ARRIVAL_QA, weightBps: 3334, schemaId: SCHEMA_ARRIVAL_QA },
      ];
      await createAndFund(f, ORDER, { totalValue: total, milestones: thirds });
      expect(await f.edsd.totalSupply()).to.equal(total);
      expect(await f.edsd.lockedOf(f.supplier.address)).to.equal(total);
      for (const mid of [ON_BOARD, CUSTOMS, ARRIVAL_QA]) await settleOk(f, ORDER, mid);

      const o = await f.settlement.getOrder(ORDER);
      expect(o.status).to.equal(OrderStatus.COMPLETED);
      const supplierBal = await f.edsd.balanceOf(f.supplier.address);
      const treasuryBal = await f.edsd.balanceOf(f.treasury.address);
      const burnBal = await f.edsd.balanceOf(f.burnReserve.address);
      expect(supplierBal + treasuryBal + burnBal).to.equal(total);
      expect(treasuryBal + burnBal).to.equal(o.feesCharged);
      expect(await f.edsd.totalLocked()).to.equal(0n);
      expect(await f.edsd.totalSupply()).to.equal(total);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("fundOrder", function () {
    it("mints every tranche as locked EDSD in the supplier's wallet", async function () {
      const f = await loadFixture(created);
      const tx = f.settlement.connect(f.operator).fundOrder(ORDER, PAYMENT);
      await expect(tx).to.emit(f.settlement, "OrderFunded").withArgs(ORDER, PO_TOTAL, PAYMENT);
      await expect(tx).to.emit(f.edsd, "LockedMint").withArgs(subjectOf(ORDER, ON_BOARD), f.supplier.address, u(90000), PAYMENT, f.settlement.target);
      await expect(tx).to.emit(f.edsd, "LockedMint").withArgs(subjectOf(ORDER, CUSTOMS), f.supplier.address, u(120000), PAYMENT, f.settlement.target);
      await expect(tx).to.emit(f.edsd, "LockedMint").withArgs(subjectOf(ORDER, ARRIVAL_QA), f.supplier.address, u(90000), PAYMENT, f.settlement.target);

      const o = await f.settlement.getOrder(ORDER);
      expect(o.status).to.equal(OrderStatus.FUNDED);
      expect(o.paymentRef).to.equal(PAYMENT);
      expect(o.openCount).to.equal(3n);

      expect(await f.edsd.balanceOf(f.supplier.address)).to.equal(PO_TOTAL);
      expect(await f.edsd.lockedOf(f.supplier.address)).to.equal(PO_TOTAL);
      expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(0n);
      expect(await f.edsd.totalSupply()).to.equal(PO_TOTAL);
      expect(await f.edsd.totalLocked()).to.equal(PO_TOTAL);
      expect(await f.edsd.balanceOf(await f.settlement.getAddress())).to.equal(0n);

      for (const [mid, amount] of [[ON_BOARD, u(90000)], [CUSTOMS, u(120000)], [ARRIVAL_QA, u(90000)]]) {
        const lock = await f.edsd.getLock(f.settlement.target, await f.settlement.subjectOf(ORDER, mid));
        expect(lock.holder).to.equal(f.supplier.address);
        expect(lock.amount).to.equal(amount);
        expect(lock.state).to.equal(LockState.LOCKED);
      }
    });

    it("the locked amounts cannot be transferred", async function () {
      const f = await loadFixture(funded);
      await expect(f.edsd.connect(f.supplier).transfer(f.recipient.address, 1n)).to.be.revertedWithCustomError(
        f.edsd,
        "InsufficientFreeBalance"
      );
      await expect(f.edsd.connect(f.supplier).transfer(f.recipient.address, PO_TOTAL)).to.be.revertedWithCustomError(
        f.edsd,
        "InsufficientFreeBalance"
      );
      await f.edsd.connect(f.supplier).approve(f.recipient.address, PO_TOTAL);
      await expect(
        f.edsd.connect(f.recipient).transferFrom(f.supplier.address, f.recipient.address, u(1))
      ).to.be.revertedWithCustomError(f.edsd, "InsufficientFreeBalance");
      expect(await f.edsd.balanceOf(f.supplier.address)).to.equal(PO_TOTAL);
    });

    it("only the operator", async function () {
      const f = await loadFixture(created);
      for (const who of [f.stranger, f.admin, f.supplier]) {
        await expect(f.settlement.connect(who).fundOrder(ORDER, PAYMENT))
          .to.be.revertedWithCustomError(f.settlement, "AccessControlUnauthorizedAccount")
          .withArgs(who.address, await operatorRole(f));
      }
    });

    it("rejects an unknown order, a zero payment reference, and funding twice", async function () {
      const f = await loadFixture(created);
      await expect(f.settlement.connect(f.operator).fundOrder(ORDER2, PAYMENT))
        .to.be.revertedWithCustomError(f.settlement, "OrderNotFound")
        .withArgs(ORDER2);
      await expect(f.settlement.connect(f.operator).fundOrder(ORDER, ethers.ZeroHash)).to.be.revertedWithCustomError(
        f.settlement,
        "ZeroReference"
      );
      await f.settlement.connect(f.operator).fundOrder(ORDER, PAYMENT);
      await expect(f.settlement.connect(f.operator).fundOrder(ORDER, id("wire:again")))
        .to.be.revertedWithCustomError(f.settlement, "OrderNotCreated")
        .withArgs(ORDER, OrderStatus.FUNDED);
      expect(await f.edsd.totalSupply()).to.equal(PO_TOTAL);
    });

    it("rejects funding a cancelled order", async function () {
      const f = await loadFixture(created);
      await f.settlement.connect(f.operator).cancelOrder(ORDER, ethers.ZeroHash);
      await expect(f.settlement.connect(f.operator).fundOrder(ORDER, PAYMENT))
        .to.be.revertedWithCustomError(f.settlement, "OrderNotCreated")
        .withArgs(ORDER, OrderStatus.CANCELLED);
      expect(await f.edsd.totalSupply()).to.equal(0n);
    });

    it("cannot fund without EDSD's controller role (nothing is half-funded)", async function () {
      const f = await loadFixture(created);
      await f.edsd.connect(f.admin).revokeRole(await f.edsd.CONTROLLER_ROLE(), await f.settlement.getAddress());
      await expect(f.settlement.connect(f.operator).fundOrder(ORDER, PAYMENT)).to.be.revertedWithCustomError(
        f.edsd,
        "AccessControlUnauthorizedAccount"
      );
      expect((await f.settlement.getOrder(ORDER)).status).to.equal(OrderStatus.CREATED);
      expect(await f.edsd.totalSupply()).to.equal(0n);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("settle: happy path, $300,000 at 30/40/30", function () {
    it("releases each tranche minus the fee and completes the order", async function () {
      const f = await loadFixture(funded);
      const s = f.settlement;
      const steps = [
        { mid: ON_BOARD, gross: u(90000), fee: u(450) },
        { mid: CUSTOMS, gross: u(120000), fee: u(600) },
        { mid: ARRIVAL_QA, gross: u(90000), fee: u(450) },
      ];
      let free = 0n, locked = PO_TOTAL, fees = 0n, treasuryBal = 0n, burnBal = 0n;
      const receiptIds = new Set();

      for (let i = 0; i < steps.length; i++) {
        const { mid, gross, fee } = steps[i];
        const net = gross - fee;
        const half = fee / 2n;
        const ev = await evidenceFor(f, ORDER, mid);

        // What the call returns.
        const [settled, outcome, receiptId] = await settleResult(f, ORDER, mid, ev);
        expect(settled).to.equal(true);
        expect(outcome).to.equal(Outcome.PASS);
        const expectedReceiptId = ethers.keccak256(
          ethers.AbiCoder.defaultAbiCoder().encode(
            ["uint256", "address", "bytes32", "bytes32", "uint256"],
            [(await ethers.provider.getNetwork()).chainId, await s.getAddress(), ORDER, mid, i + 1]
          )
        );
        expect(receiptId).to.equal(expectedReceiptId);
        expect(receiptIds.has(receiptId)).to.equal(false);
        receiptIds.add(receiptId);

        const tx = await settleWith(f, ORDER, mid, ev);
        const settledAt = await time.latest();
        const recordId = await f.gate.recordOf(TRADE_APP, subjectOf(ORDER, mid));
        expect(recordId).to.not.equal(ethers.ZeroHash);

        // Events.
        await expect(tx)
          .to.emit(s, "MilestoneSettled")
          .withArgs(ORDER, mid, receiptId, recordId, f.supplier.address, gross, fee, net);
        await expect(tx).to.emit(f.gate, "ClaimPassed");
        await expect(tx).to.emit(f.edsd, "Released").withArgs(subjectOf(ORDER, mid), f.supplier.address, gross, fee, net, f.settlement.target);
        if (i === steps.length - 1) await expect(tx).to.emit(s, "OrderCompleted").withArgs(ORDER);
        else await expect(tx).to.not.emit(s, "OrderCompleted");

        // Balances.
        free += net; locked -= gross; fees += fee; treasuryBal += fee - half; burnBal += half;
        expect(await f.edsd.freeBalanceOf(f.supplier.address), "supplier free").to.equal(free);
        expect(await f.edsd.lockedOf(f.supplier.address), "supplier locked").to.equal(locked);
        expect(await f.edsd.balanceOf(f.supplier.address)).to.equal(free + locked);
        expect(await f.edsd.balanceOf(f.treasury.address), "treasury").to.equal(treasuryBal);
        expect(await f.edsd.balanceOf(f.burnReserve.address), "burn reserve").to.equal(burnBal);
        expect(await f.edsd.totalLocked()).to.equal(locked);
        expect(await f.edsd.totalSupply()).to.equal(PO_TOTAL);
        expect(await f.edsd.balanceOf(await s.getAddress())).to.equal(0n);

        // Order and milestone.
        const o = await s.getOrder(ORDER);
        expect(o.feesCharged).to.equal(fees);
        expect(o.openCount).to.equal(BigInt(steps.length - 1 - i));
        expect(o.status).to.equal(i === steps.length - 1 ? OrderStatus.COMPLETED : OrderStatus.FUNDED);
        const m = await s.getMilestone(ORDER, mid);
        expect(m.status).to.equal(MilestoneStatus.SETTLED);
        expect(m.recordId).to.equal(recordId);
        expect(m.receiptId).to.equal(receiptId);
        expect(m.amount).to.equal(gross);
        expect((await f.edsd.getLock(f.settlement.target, subjectOf(ORDER, mid))).state).to.equal(LockState.RELEASED);

        // The PoV record names this application, this subject, this schema and this consumer.
        const rec = await f.gate.getRecord(recordId);
        expect(rec.appId).to.equal(TRADE_APP);
        expect(rec.subject).to.equal(subjectOf(ORDER, mid));
        expect(rec.schemaId).to.equal(m.schemaId);
        expect(rec.povHash).to.equal(ev.povHash);
        expect(rec.factHash).to.equal(ev.factHash);
        expect(rec.consumer).to.equal(await s.getAddress());
        expect(await f.gate.isValid(recordId)).to.equal(true);

        // Receipt.
        const r = await s.getReceipt(receiptId);
        expect(r.receiptId).to.equal(receiptId);
        expect(r.recordId).to.equal(recordId);
        expect(r.orderId).to.equal(ORDER);
        expect(r.milestoneId).to.equal(mid);
        expect(r.corridorId).to.equal(CORRIDOR);
        expect(r.povHash).to.equal(ev.povHash);
        expect(r.supplier).to.equal(f.supplier.address);
        expect(r.trancheGross).to.equal(gross);
        expect(r.fee).to.equal(fee);
        expect(r.treasuryAmount).to.equal(fee - half);
        expect(r.burnReserveAmount).to.equal(half);
        expect(r.netToSupplier).to.equal(net);
        expect(r.trancheGross).to.equal(r.fee + r.netToSupplier);
        expect(r.settledAt).to.equal(BigInt(settledAt));
        expect(await s.receiptCount()).to.equal(BigInt(i + 1));
      }

      expect(free).to.equal(u(298500));
      expect(fees).to.equal(u(1500));
      expect(treasuryBal).to.equal(u(750));
      expect(burnBal).to.equal(u(750));
      expect(await f.gate.recordCount()).to.equal(3n);
      expect(await f.ledger.claimCount()).to.equal(3n);
    });

    it("milestones can settle in any order", async function () {
      const f = await loadFixture(funded);
      await settleOk(f, ORDER, ARRIVAL_QA);
      await settleOk(f, ORDER, ON_BOARD);
      expect((await f.settlement.getOrder(ORDER)).status).to.equal(OrderStatus.FUNDED);
      await settleOk(f, ORDER, CUSTOMS);
      expect((await f.settlement.getOrder(ORDER)).status).to.equal(OrderStatus.COMPLETED);
      expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(u(298500));
    });

    it("anyone may submit; the outcome does not depend on who does", async function () {
      const f = await loadFixture(funded);
      await settleOk(f, ORDER, ON_BOARD, { caller: f.attacker });
      await settleOk(f, ORDER, CUSTOMS, { caller: f.supplier });
      await settleOk(f, ORDER, ARRIVAL_QA, { caller: f.operator });
      expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(u(298500));
      expect(await f.edsd.balanceOf(f.attacker.address)).to.equal(0n);
    });

    it("the supplier can transfer released EDSD to any participant (any address once open, D-30), and only the released part", async function () {
      const f = await loadFixture(funded);
      await settleOk(f, ORDER, ON_BOARD);
      const net = u(89550);
      const anyAddress = ethers.Wallet.createRandom().address;
      // closed (D-30): an address that was not admitted receives nothing …
      await expect(f.edsd.connect(f.supplier).transfer(anyAddress, u(1)))
        .to.be.revertedWithCustomError(f.edsd, "RecipientNotParticipant").withArgs(anyAddress);
      // … once the admin opens transfers, any address can (E-6 as before D-30)
      await f.edsd.connect(f.admin).openTransfers();
      await expect(f.edsd.connect(f.supplier).transfer(f.recipient.address, net + 1n)).to.be.revertedWithCustomError(
        f.edsd,
        "InsufficientFreeBalance"
      );
      await f.edsd.connect(f.supplier).transfer(anyAddress, u(50000));
      await f.edsd.connect(f.supplier).transfer(f.recipient.address, net - u(50000));
      expect(await f.edsd.balanceOf(anyAddress)).to.equal(u(50000));
      expect(await f.edsd.balanceOf(f.recipient.address)).to.equal(u(39550));
      expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(0n);
      expect(await f.edsd.lockedOf(f.supplier.address)).to.equal(u(210000));
      // and the recipient can pass it on
      await f.edsd.connect(f.recipient).transfer(f.stranger.address, u(39550));
      expect(await f.edsd.balanceOf(f.stranger.address)).to.equal(u(39550));
    });

    it("fees go to the treasury and burn reserve set at the time of settlement", async function () {
      const f = await loadFixture(funded);
      await settleOk(f, ORDER, ON_BOARD);
      await f.settlement.connect(f.admin).setTreasury(f.recipient.address);
      await f.settlement.connect(f.admin).setBurnReserve(f.stranger.address);
      // closed (D-30): a new fee recipient must be a participant, or settle reverts
      await expect(settleOk(f, ORDER, CUSTOMS)).to.be.revertedWithCustomError(f.edsd, "RecipientNotParticipant").withArgs(f.stranger.address);
      await f.edsd.connect(f.admin).admitParticipant(f.stranger.address);
      await settleOk(f, ORDER, CUSTOMS);
      expect(await f.edsd.balanceOf(f.treasury.address)).to.equal(u(225));
      expect(await f.edsd.balanceOf(f.burnReserve.address)).to.equal(u(225));
      expect(await f.edsd.balanceOf(f.recipient.address)).to.equal(u(300));
      expect(await f.edsd.balanceOf(f.stranger.address)).to.equal(u(300));
    });

    it("an odd fee gives the extra unit to the treasury", async function () {
      const f = await loadFixture(deployFixture);
      // tranche 600 units → fee 3 → burn 1, treasury 2
      await createAndFund(f, ORDER, {
        totalValue: 600n,
        milestones: [{ milestoneId: ON_BOARD, weightBps: 10000, schemaId: SCHEMA_ON_BOARD }],
      });
      await settleOk(f, ORDER, ON_BOARD);
      expect(await f.edsd.balanceOf(f.treasury.address)).to.equal(2n);
      expect(await f.edsd.balanceOf(f.burnReserve.address)).to.equal(1n);
      expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(597n);
      expect((await f.settlement.getOrder(ORDER)).feesCharged).to.equal(3n);
    });

    it("a corridor with a 0 bps override settles with no fee", async function () {
      const f = await loadFixture(created);
      await f.feeRouter.connect(f.admin).setCorridorOverride(CORRIDOR, await f.feeRouter.FEE_MILESTONE(), 0, 150);
      await f.settlement.connect(f.operator).fundOrder(ORDER, PAYMENT);
      const { tx } = await settleOk(f, ORDER, ON_BOARD);
      await expect(tx).to.emit(f.settlement, "MilestoneSettled").withArgs(ORDER, ON_BOARD, anyValue, anyValue, f.supplier.address, u(90000), 0, u(90000));
      expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(u(90000));
      expect(await f.edsd.balanceOf(f.treasury.address)).to.equal(0n);
      expect((await f.settlement.getOrder(ORDER)).feesCharged).to.equal(0n);
    });

    it("the cumulative cap is applied with the order's own feesCharged", async function () {
      // 10% in this corridor, at most 1.5% of the order: 4,500 on the first tranche, nothing after.
      // (The terms are those in force when the order is FUNDED, so the override comes first.)
      const f = await loadFixture(created);
      await f.feeRouter.connect(f.admin).setCorridorOverride(CORRIDOR, await f.feeRouter.FEE_MILESTONE(), 1000, 150);
      await f.settlement.connect(f.operator).fundOrder(ORDER, PAYMENT);
      await settleOk(f, ORDER, ON_BOARD);
      expect((await f.settlement.getOrder(ORDER)).feesCharged).to.equal(u(4500));
      await settleOk(f, ORDER, CUSTOMS);
      await settleOk(f, ORDER, ARRIVAL_QA);
      expect((await f.settlement.getOrder(ORDER)).feesCharged).to.equal(u(4500));
      expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(u(295500));
      expect((await f.edsd.balanceOf(f.treasury.address)) + (await f.edsd.balanceOf(f.burnReserve.address))).to.equal(u(4500));
    });

    it("two orders are accounted separately", async function () {
      const f = await loadFixture(funded);
      await createAndFund(f, ORDER2, { supplier: f.supplier2.address, totalValue: u(100000) });
      await settleOk(f, ORDER2, ON_BOARD);
      await settleOk(f, ORDER, ON_BOARD);
      expect(await f.edsd.freeBalanceOf(f.supplier2.address)).to.equal(u(29850));
      expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(u(89550));
      expect((await f.settlement.getOrder(ORDER2)).feesCharged).to.equal(u(150));
      expect((await f.settlement.getOrder(ORDER)).feesCharged).to.equal(u(450));
      expect(await f.settlement.receiptCount()).to.equal(2n);
      const r1 = (await f.settlement.getMilestone(ORDER, ON_BOARD)).receiptId;
      const r2 = (await f.settlement.getMilestone(ORDER2, ON_BOARD)).receiptId;
      expect(r1).to.not.equal(r2);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("settle: rejections that do not revert", function () {
    /// The call returns (false, outcome, 0), emits SettlementRejected, and changes nothing.
    async function expectRejected(f, orderId, mid, ev, outcome, reason, { gateCalled = true } = {}) {
      const before = await moneyState(f, [orderId]);
      const [settled, out, receiptId] = await settleResult(f, orderId, mid, ev);
      expect(settled).to.equal(false);
      expect(out).to.equal(outcome);
      expect(receiptId).to.equal(ethers.ZeroHash);
      const tx = await settleWith(f, orderId, mid, ev);
      await expect(tx).to.emit(f.settlement, "SettlementRejected").withArgs(orderId, mid, outcome, reason);
      await expect(tx).to.not.emit(f.settlement, "MilestoneSettled");
      await expect(tx).to.not.emit(f.edsd, "Released");
      await expect(tx).to.not.emit(f.edsd, "Transfer");
      if (gateCalled) {
        await expect(tx)
          .to.emit(f.gate, "ClaimFailed")
          .withArgs(TRADE_APP, subjectOf(orderId, mid), (await f.settlement.getMilestone(orderId, mid)).schemaId, outcome, reason);
      } else {
        await expect(tx).to.not.emit(f.gate, "ClaimFailed");
        await expect(tx).to.not.emit(f.gate, "ClaimPassed");
      }
      expect(await moneyState(f, [orderId])).to.deep.equal(before);
    }

    it("order not funded → FAIL_PENDING_FUNDS / E_ORDER_NOT_FUNDED (the gate is not consulted)", async function () {
      const f = await loadFixture(created);
      const ev = await evidenceFor(f, ORDER, ON_BOARD);
      await expectRejected(f, ORDER, ON_BOARD, ev, Outcome.FAIL_PENDING_FUNDS, "E_ORDER_NOT_FUNDED", { gateCalled: false });
      // the same evidence works once the order is funded
      await f.settlement.connect(f.operator).fundOrder(ORDER, PAYMENT);
      await expect(settleWith(f, ORDER, ON_BOARD, ev)).to.emit(f.settlement, "MilestoneSettled");
    });

    it("milestone frozen → FAIL_REVOKED / E_MILESTONE_FROZEN (the gate is not consulted)", async function () {
      const f = await loadFixture(funded);
      await f.settlement.connect(f.operator).setFrozen(ORDER, CUSTOMS, true, "upstream evidence revoked");
      const ev = await evidenceFor(f, ORDER, CUSTOMS);
      const before = await moneyState(f, [ORDER]);
      const [settled, out, receiptId] = await settleResult(f, ORDER, CUSTOMS, ev);
      expect([settled, out, receiptId]).to.deep.equal([false, BigInt(Outcome.FAIL_REVOKED), ethers.ZeroHash]);
      const tx = await settleWith(f, ORDER, CUSTOMS, ev);
      await expect(tx).to.emit(f.settlement, "SettlementRejected").withArgs(ORDER, CUSTOMS, Outcome.FAIL_REVOKED, "E_MILESTONE_FROZEN");
      await expect(tx).to.not.emit(f.gate, "ClaimFailed");
      await expect(tx).to.not.emit(f.gate, "ClaimPassed");
      expect(await moneyState(f, [ORDER])).to.deep.equal(before);
      // other milestones of the order are unaffected
      await expect((await settleOk(f, ORDER, ON_BOARD)).tx).to.emit(f.settlement, "MilestoneSettled");
    });

    it("not funded is reported before frozen", async function () {
      const f = await loadFixture(created);
      await f.settlement.connect(f.operator).setFrozen(ORDER, ON_BOARD, true, "x");
      const ev = await evidenceFor(f, ORDER, ON_BOARD);
      await expect(settleWith(f, ORDER, ON_BOARD, ev))
        .to.emit(f.settlement, "SettlementRejected")
        .withArgs(ORDER, ON_BOARD, Outcome.FAIL_PENDING_FUNDS, "E_ORDER_NOT_FUNDED");
    });

    it("no attestations → FAIL_INCOMPLETE / E_INSUFFICIENT_ATTESTATIONS", async function () {
      const f = await loadFixture(funded);
      const ev = await evidenceFor(f, ORDER, ON_BOARD, { signers: [] });
      await expectRejected(f, ORDER, ON_BOARD, ev, Outcome.FAIL_INCOMPLETE, "E_INSUFFICIENT_ATTESTATIONS");
    });

    it("one of two required attestations → FAIL_INCOMPLETE / E_INSUFFICIENT_ATTESTATIONS", async function () {
      const f = await loadFixture(funded);
      const ev = await evidenceFor(f, ORDER, ARRIVAL_QA, { signers: [[f.qaLab, ROLE_QA_LAB]] });
      await expectRejected(f, ORDER, ARRIVAL_QA, ev, Outcome.FAIL_INCOMPLETE, "E_INSUFFICIENT_ATTESTATIONS");
    });

    it("signature by someone else → FAIL_SIG / E_SIG_INVALID", async function () {
      const f = await loadFixture(funded);
      const ev = await evidenceFor(f, ORDER, ON_BOARD, { signers: [[f.attacker, ROLE_CARRIER]] });
      ev.attestations[0].attestor = f.carrier.address; // claims to be the carrier
      await expectRejected(f, ORDER, ON_BOARD, ev, Outcome.FAIL_SIG, "E_SIG_INVALID");
    });

    it("malformed signature → FAIL_SIG / E_SIG_INVALID (not a revert)", async function () {
      const f = await loadFixture(funded);
      const ev = await evidenceFor(f, ORDER, ON_BOARD);
      ev.attestations[0].signature = "0x1234";
      await expectRejected(f, ORDER, ON_BOARD, ev, Outcome.FAIL_SIG, "E_SIG_INVALID");
    });

    it("signer not admitted → FAIL_SIG / E_ATTESTOR_UNKNOWN", async function () {
      const f = await loadFixture(funded);
      const ev = await evidenceFor(f, ORDER, ON_BOARD, { signers: [[f.attacker, ROLE_CARRIER]] });
      await expectRejected(f, ORDER, ON_BOARD, ev, Outcome.FAIL_SIG, "E_ATTESTOR_UNKNOWN");
    });

    it("attestor signs as a role it does not hold → FAIL_SIG / E_ROLE_NOT_ASSIGNED", async function () {
      const f = await loadFixture(funded);
      const ev = await evidenceFor(f, ORDER, ON_BOARD, { signers: [[f.broker, ROLE_CARRIER]] });
      await expectRejected(f, ORDER, ON_BOARD, ev, Outcome.FAIL_SIG, "E_ROLE_NOT_ASSIGNED");
    });

    it("a required role is missing → FAIL_INCOMPLETE / E_QUORUM_MISSING", async function () {
      const f = await loadFixture(funded);
      // Two valid attestations, but nobody signs as the port authority.
      const ev = await evidenceFor(f, ORDER, ARRIVAL_QA, { signers: [[f.qaLab, ROLE_QA_LAB], [f.carrier, ROLE_CARRIER]] });
      await expectRejected(f, ORDER, ARRIVAL_QA, ev, Outcome.FAIL_INCOMPLETE, "E_QUORUM_MISSING");
    });

    it("two attestors of one organisation → FAIL_CONFLICT / E_SAME_ORG_DUPLICATE", async function () {
      const f = await loadFixture(funded);
      const ev = await evidenceFor(f, ORDER, ARRIVAL_QA, { signers: [[f.portLab, ROLE_QA_LAB], [f.port, ROLE_PORT_AUTHORITY]] });
      await expectRejected(f, ORDER, ARRIVAL_QA, ev, Outcome.FAIL_CONFLICT, "E_SAME_ORG_DUPLICATE");
    });

    it("the same attestation twice → FAIL_CONFLICT / E_DUPLICATE_ATTESTOR", async function () {
      const f = await loadFixture(funded);
      const ev = await evidenceFor(f, ORDER, ARRIVAL_QA);
      ev.attestations = [ev.attestations[0], ev.attestations[0]];
      await expectRejected(f, ORDER, ARRIVAL_QA, ev, Outcome.FAIL_CONFLICT, "E_DUPLICATE_ATTESTOR");
    });

    it("attestation too old → FAIL_STALE / E_STALE_ATTESTATION", async function () {
      const f = await loadFixture(funded);
      const now = await time.latest();
      const ev = await evidenceFor(f, ORDER, ON_BOARD, { issuedAt: now, expiresAt: now + 30 * 86400 });
      await time.increase(h.MAX_AGE_ON_BOARD + 60);
      await expectRejected(f, ORDER, ON_BOARD, ev, Outcome.FAIL_STALE, "E_STALE_ATTESTATION");
    });

    it("attestation expired → FAIL_STALE / E_EXPIRED_ATTESTATION", async function () {
      const f = await loadFixture(funded);
      const now = await time.latest();
      const ev = await evidenceFor(f, ORDER, ON_BOARD, { issuedAt: now, expiresAt: now + 300 });
      await time.increase(600);
      await expectRejected(f, ORDER, ON_BOARD, ev, Outcome.FAIL_STALE, "E_EXPIRED_ATTESTATION");
    });

    it("attestation dated in the future → FAIL_STALE / E_NOT_YET_VALID", async function () {
      const f = await loadFixture(funded);
      const now = await time.latest();
      const ev = await evidenceFor(f, ORDER, ON_BOARD, { issuedAt: now + 3600, expiresAt: now + 7200 });
      await expectRejected(f, ORDER, ON_BOARD, ev, Outcome.FAIL_STALE, "E_NOT_YET_VALID");
    });

    it("suspended attestor → FAIL_REVOKED / E_ATTESTOR_NOT_ACTIVE", async function () {
      const f = await loadFixture(funded);
      const ev = await evidenceFor(f, ORDER, ON_BOARD);
      await f.registry.connect(f.appOwner).setAttestorStatus(TRADE_APP, f.carrier.address, h.AttestorStatus.SUSPENDED, "under review");
      await expectRejected(f, ORDER, ON_BOARD, ev, Outcome.FAIL_REVOKED, "E_ATTESTOR_NOT_ACTIVE");
    });

    it("schema deactivated after the order was created → FAIL_INCOMPLETE / E_SCHEMA_NOT_FOUND", async function () {
      const f = await loadFixture(funded);
      const ev = await evidenceFor(f, ORDER, CUSTOMS);
      await f.registry.connect(f.appOwner).deactivateSchema(TRADE_APP, SCHEMA_CUSTOMS);
      await expectRejected(f, ORDER, CUSTOMS, ev, Outcome.FAIL_INCOMPLETE, "E_SCHEMA_NOT_FOUND");
    });

    it("fact already claimed by another order → FAIL_DUPLICATE / E_FACT_ALREADY_CLAIMED", async function () {
      const f = await loadFixture(funded);
      await createAndFund(f, ORDER2, { supplier: f.supplier2.address });
      const fact = id("BL-0001");
      await settleOk(f, ORDER, ON_BOARD, { factHash: fact });
      const ev = await evidenceFor(f, ORDER2, ON_BOARD, { factHash: fact });
      await expectRejected(f, ORDER2, ON_BOARD, ev, Outcome.FAIL_DUPLICATE, "E_FACT_ALREADY_CLAIMED");
    });

    it("after a rejection the milestone still settles with good evidence", async function () {
      const f = await loadFixture(funded);
      const bad = await evidenceFor(f, ORDER, ON_BOARD, { signers: [[f.attacker, ROLE_CARRIER]] });
      await settleWith(f, ORDER, ON_BOARD, bad);
      await settleWith(f, ORDER, ON_BOARD, bad);
      const { tx } = await settleOk(f, ORDER, ON_BOARD);
      await expect(tx).to.emit(f.settlement, "MilestoneSettled");
      expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(u(89550));
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("settle: reverts", function () {
    it("unknown order", async function () {
      const f = await loadFixture(funded);
      const ev = await evidenceFor(f, ORDER, ON_BOARD);
      await expect(settleWith(f, ORDER2, ON_BOARD, ev))
        .to.be.revertedWithCustomError(f.settlement, "OrderNotFound")
        .withArgs(ORDER2);
      await expect(settleWith(f, ethers.ZeroHash, ON_BOARD, ev)).to.be.revertedWithCustomError(f.settlement, "OrderNotFound");
    });

    it("unknown milestone", async function () {
      const f = await loadFixture(funded);
      const ev = await evidenceFor(f, ORDER, ON_BOARD);
      await expect(settleWith(f, ORDER, id("DELIVERY"), ev))
        .to.be.revertedWithCustomError(f.settlement, "MilestoneNotFound")
        .withArgs(ORDER, id("DELIVERY"));
    });

    it("settling twice", async function () {
      const f = await loadFixture(funded);
      const { ev } = await settleOk(f, ORDER, ON_BOARD);
      const before = await moneyState(f, [ORDER]);
      await expect(settleWith(f, ORDER, ON_BOARD, ev))
        .to.be.revertedWithCustomError(f.settlement, "MilestoneNotPending")
        .withArgs(ORDER, ON_BOARD, MilestoneStatus.SETTLED);
      const fresh = await evidenceFor(f, ORDER, ON_BOARD, { povHash: id("new evidence"), factHash: id("new fact") });
      await expect(settleWith(f, ORDER, ON_BOARD, fresh)).to.be.revertedWithCustomError(f.settlement, "MilestoneNotPending");
      expect(await moneyState(f, [ORDER])).to.deep.equal(before);
    });

    it("a milestone of a completed order", async function () {
      const f = await loadFixture(funded);
      for (const mid of [ON_BOARD, CUSTOMS, ARRIVAL_QA]) await settleOk(f, ORDER, mid);
      const ev = await evidenceFor(f, ORDER, CUSTOMS);
      await expect(settleWith(f, ORDER, CUSTOMS, ev)).to.be.revertedWithCustomError(f.settlement, "MilestoneNotPending");
    });

    it("a cancelled milestone", async function () {
      const f = await loadFixture(funded);
      await f.settlement.connect(f.operator).cancelMilestone(ORDER, CUSTOMS, REFUND);
      const ev = await evidenceFor(f, ORDER, CUSTOMS);
      await expect(settleWith(f, ORDER, CUSTOMS, ev))
        .to.be.revertedWithCustomError(f.settlement, "MilestoneNotPending")
        .withArgs(ORDER, CUSTOMS, MilestoneStatus.CANCELLED);
    });

    it("a cancelled order (funded or not)", async function () {
      const f = await loadFixture(funded);
      await f.settlement.connect(f.operator).cancelOrder(ORDER, REFUND);
      const ev = await evidenceFor(f, ORDER, ON_BOARD);
      await expect(settleWith(f, ORDER, ON_BOARD, ev))
        .to.be.revertedWithCustomError(f.settlement, "OrderIsCancelled")
        .withArgs(ORDER);

      await createOrder(f, ORDER2);
      await f.settlement.connect(f.operator).cancelOrder(ORDER2, ethers.ZeroHash);
      const ev2 = await evidenceFor(f, ORDER2, ON_BOARD);
      await expect(settleWith(f, ORDER2, ON_BOARD, ev2)).to.be.revertedWithCustomError(f.settlement, "OrderIsCancelled");
    });

    it("this contract is no longer a consumer of the application (gate caller error)", async function () {
      const f = await loadFixture(funded);
      await f.registry.connect(f.appOwner).setConsumer(TRADE_APP, await f.settlement.getAddress(), false);
      const ev = await evidenceFor(f, ORDER, ON_BOARD);
      await expect(settleWith(f, ORDER, ON_BOARD, ev)).to.be.revertedWithCustomError(f.gate, "NotConsumer");
      await f.registry.connect(f.admin).setApplicationActive(TRADE_APP, false);
      await expect(settleWith(f, ORDER, ON_BOARD, ev)).to.be.revertedWithCustomError(f.gate, "NotConsumer");
      expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(0n);
    });

    it("more attestations than the gate accepts", async function () {
      const f = await loadFixture(funded);
      const ev = await evidenceFor(f, ORDER, ON_BOARD);
      ev.attestations = Array(17).fill(ev.attestations[0]);
      await expect(settleWith(f, ORDER, ON_BOARD, ev)).to.be.revertedWithCustomError(f.gate, "TooManyAttestations");
    });

    it("if EDSD refuses the release, the whole settlement reverts: no record, no claimed fact, no state", async function () {
      const f = await loadFixture(funded);
      const role = await f.edsd.CONTROLLER_ROLE();
      await f.edsd.connect(f.admin).revokeRole(role, await f.settlement.getAddress());
      const ev = await evidenceFor(f, ORDER, ON_BOARD);
      const before = await moneyState(f, [ORDER]);
      await expect(settleWith(f, ORDER, ON_BOARD, ev)).to.be.revertedWithCustomError(f.edsd, "AccessControlUnauthorizedAccount");
      expect(await moneyState(f, [ORDER])).to.deep.equal(before);
      expect(await f.gate.recordOf(TRADE_APP, subjectOf(ORDER, ON_BOARD))).to.equal(ethers.ZeroHash);
      // Nothing was burned: the same evidence settles once the role is back.
      await f.edsd.connect(f.admin).grantRole(role, await f.settlement.getAddress());
      await expect(settleWith(f, ORDER, ON_BOARD, ev)).to.emit(f.settlement, "MilestoneSettled");
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("settle: reentrancy", function () {
    async function withReentrantToken() {
      const f = await deployFixture();
      const token = await (await ethers.getContractFactory("ReentrantEDSDMock")).deploy();
      const settlement = await (await ethers.getContractFactory("TradeSettlement")).deploy(
        await f.gate.getAddress(), await token.getAddress(), await f.feeRouter.getAddress(),
        TRADE_APP, f.admin.address, ADMIN_DELAY, f.treasury.address, f.burnReserve.address
      );
      // Swap the application's consumer to the instance wired to the hostile token.
      await f.registry.connect(f.appOwner).setConsumer(TRADE_APP, await settlement.getAddress(), true);
      await settlement.connect(f.admin).grantRole(await settlement.OPERATOR_ROLE(), f.operator.address);
      // The token itself is made operator, so only the reentrancy guard stands in its way.
      await settlement.connect(f.admin).grantRole(await settlement.OPERATOR_ROLE(), await token.getAddress());
      const g = { ...f, settlement, token };
      await createOrder(g, ORDER);
      await settlement.connect(f.operator).fundOrder(ORDER, PAYMENT);
      await createOrder(g, ORDER2);
      return g;
    }

    const guardSelector = ethers.id("ReentrancyGuardReentrantCall()").slice(0, 10);

    for (const [name, mode, order, milestone] of [
      ["settle (another milestone)", 1, "ORDER", CUSTOMS],
      ["settle (the same milestone)", 1, "ORDER", ON_BOARD],
      ["cancelMilestone", 2, "ORDER", CUSTOMS],
      ["cancelOrder", 3, "ORDER", ethers.ZeroHash],
      ["fundOrder", 4, "ORDER2", ethers.ZeroHash],
    ]) {
      it(`a token that calls back into ${name} during release is refused`, async function () {
        const g = await loadFixture(withReentrantToken);
        const target = order === "ORDER" ? ORDER : ORDER2;
        await g.token.arm(mode, target, milestone);
        const ev = await evidenceFor(g, ORDER, ON_BOARD, { consumer: g.settlement });
        await expect(settleWith(g, ORDER, ON_BOARD, ev)).to.emit(g.settlement, "MilestoneSettled");
        expect(await g.token.reentryAttempted()).to.equal(true);
        expect(await g.token.reentrySucceeded()).to.equal(false);
        expect(await g.token.reentryError()).to.equal(guardSelector);
        expect(await g.token.releases()).to.equal(1n);
        // Only the one milestone settled; the rest of the state is as before.
        expect((await g.settlement.getMilestone(ORDER, ON_BOARD)).status).to.equal(MilestoneStatus.SETTLED);
        expect((await g.settlement.getMilestone(ORDER, CUSTOMS)).status).to.equal(MilestoneStatus.PENDING);
        expect((await g.settlement.getOrder(ORDER)).status).to.equal(OrderStatus.FUNDED);
        expect((await g.settlement.getOrder(ORDER2)).status).to.equal(OrderStatus.CREATED);
        expect(await g.settlement.receiptCount()).to.equal(1n);
      });
    }

    it("the milestone is already SETTLED when the token is asked to release", async function () {
      // If the guard were absent, the re-entered settle for the same milestone would still hit
      // MilestoneNotPending: state is written before the external call. Shown through the
      // receipt, which is stored before release and readable from inside it.
      const g = await loadFixture(withReentrantToken);
      const ev = await evidenceFor(g, ORDER, ON_BOARD, { consumer: g.settlement });
      await settleWith(g, ORDER, ON_BOARD, ev);
      const m = await g.settlement.getMilestone(ORDER, ON_BOARD);
      expect(m.status).to.equal(MilestoneStatus.SETTLED);
      expect((await g.settlement.getReceipt(m.receiptId)).netToSupplier).to.equal(u(89550));
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("setFrozen", function () {
    it("only the operator", async function () {
      const f = await loadFixture(funded);
      for (const who of [f.stranger, f.admin, f.supplier]) {
        await expect(f.settlement.connect(who).setFrozen(ORDER, ON_BOARD, true, "x"))
          .to.be.revertedWithCustomError(f.settlement, "AccessControlUnauthorizedAccount")
          .withArgs(who.address, await operatorRole(f));
      }
    });

    it("freeze blocks settlement, unfreeze restores it", async function () {
      const f = await loadFixture(funded);
      await expect(f.settlement.connect(f.operator).setFrozen(ORDER, ON_BOARD, true, "B/L disputed"))
        .to.emit(f.settlement, "MilestoneFrozen")
        .withArgs(ORDER, ON_BOARD, true, "B/L disputed");
      expect((await f.settlement.getMilestone(ORDER, ON_BOARD)).frozen).to.equal(true);

      const ev = await evidenceFor(f, ORDER, ON_BOARD);
      expect((await settleResult(f, ORDER, ON_BOARD, ev))[0]).to.equal(false);
      await settleWith(f, ORDER, ON_BOARD, ev);
      expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(0n);
      expect(await f.edsd.lockedOf(f.supplier.address)).to.equal(PO_TOTAL);

      await expect(f.settlement.connect(f.operator).setFrozen(ORDER, ON_BOARD, false, "dispute resolved"))
        .to.emit(f.settlement, "MilestoneFrozen")
        .withArgs(ORDER, ON_BOARD, false, "dispute resolved");
      expect((await f.settlement.getMilestone(ORDER, ON_BOARD)).frozen).to.equal(false);
      await expect(settleWith(f, ORDER, ON_BOARD, ev)).to.emit(f.settlement, "MilestoneSettled");
      expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(u(89550));
    });

    it("freezing does not move or unlock EDSD, and a frozen milestone can still be cancelled", async function () {
      const f = await loadFixture(funded);
      await f.settlement.connect(f.operator).setFrozen(ORDER, CUSTOMS, true, "x");
      expect(await f.edsd.lockedOf(f.supplier.address)).to.equal(PO_TOTAL);
      await f.settlement.connect(f.operator).cancelMilestone(ORDER, CUSTOMS, REFUND);
      expect(await f.edsd.totalSupply()).to.equal(u(180000));
    });

    it("works on a CREATED order; rejects unknown ids, non-pending milestones and closed orders", async function () {
      const f = await loadFixture(created);
      await f.settlement.connect(f.operator).setFrozen(ORDER, ON_BOARD, true, "early");
      await f.settlement.connect(f.operator).setFrozen(ORDER, ON_BOARD, false, "ok");
      await expect(f.settlement.connect(f.operator).setFrozen(ORDER2, ON_BOARD, true, "x")).to.be.revertedWithCustomError(
        f.settlement,
        "OrderNotFound"
      );
      await expect(f.settlement.connect(f.operator).setFrozen(ORDER, id("NOPE"), true, "x")).to.be.revertedWithCustomError(
        f.settlement,
        "MilestoneNotFound"
      );

      await f.settlement.connect(f.operator).fundOrder(ORDER, PAYMENT);
      await settleOk(f, ORDER, ON_BOARD);
      await expect(f.settlement.connect(f.operator).setFrozen(ORDER, ON_BOARD, true, "x"))
        .to.be.revertedWithCustomError(f.settlement, "MilestoneNotPending")
        .withArgs(ORDER, ON_BOARD, MilestoneStatus.SETTLED);
      await f.settlement.connect(f.operator).cancelMilestone(ORDER, CUSTOMS, REFUND);
      await expect(f.settlement.connect(f.operator).setFrozen(ORDER, CUSTOMS, true, "x"))
        .to.be.revertedWithCustomError(f.settlement, "MilestoneNotPending")
        .withArgs(ORDER, CUSTOMS, MilestoneStatus.CANCELLED);

      await createOrder(f, ORDER2);
      await f.settlement.connect(f.operator).cancelOrder(ORDER2, ethers.ZeroHash);
      await expect(f.settlement.connect(f.operator).setFrozen(ORDER2, ON_BOARD, true, "x"))
        .to.be.revertedWithCustomError(f.settlement, "OrderNotOpen")
        .withArgs(ORDER2, OrderStatus.CANCELLED);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("cancelMilestone", function () {
    it("only the operator", async function () {
      const f = await loadFixture(funded);
      for (const who of [f.stranger, f.admin, f.supplier]) {
        await expect(f.settlement.connect(who).cancelMilestone(ORDER, ON_BOARD, REFUND))
          .to.be.revertedWithCustomError(f.settlement, "AccessControlUnauthorizedAccount")
          .withArgs(who.address, await operatorRole(f));
      }
    });

    it("burns the milestone's locked EDSD and leaves the rest alone", async function () {
      const f = await loadFixture(funded);
      const tx = f.settlement.connect(f.operator).cancelMilestone(ORDER, CUSTOMS, REFUND);
      await expect(tx).to.emit(f.settlement, "MilestoneCancelled").withArgs(ORDER, CUSTOMS, u(120000), REFUND);
      await expect(tx).to.emit(f.edsd, "Reclaimed").withArgs(subjectOf(ORDER, CUSTOMS), f.supplier.address, u(120000), REFUND, f.settlement.target);
      await expect(tx).to.not.emit(f.settlement, "OrderCompleted");
      await expect(tx).to.not.emit(f.settlement, "OrderCancelled");

      expect(await f.edsd.totalSupply()).to.equal(u(180000));
      expect(await f.edsd.totalLocked()).to.equal(u(180000));
      expect(await f.edsd.totalReclaimed()).to.equal(u(120000));
      expect(await f.edsd.balanceOf(f.supplier.address)).to.equal(u(180000));
      expect(await f.edsd.lockedOf(f.supplier.address)).to.equal(u(180000));
      expect((await f.edsd.getLock(f.settlement.target, subjectOf(ORDER, CUSTOMS))).state).to.equal(LockState.RECLAIMED);

      const m = await f.settlement.getMilestone(ORDER, CUSTOMS);
      expect(m.status).to.equal(MilestoneStatus.CANCELLED);
      const o = await f.settlement.getOrder(ORDER);
      expect(o.status).to.equal(OrderStatus.FUNDED);
      expect(o.openCount).to.equal(2n);
      expect(o.feesCharged).to.equal(0n);

      // the other milestones still settle; the cancelled one cannot
      await settleOk(f, ORDER, ON_BOARD);
      const ev = await evidenceFor(f, ORDER, CUSTOMS);
      await expect(settleWith(f, ORDER, CUSTOMS, ev)).to.be.revertedWithCustomError(f.settlement, "MilestoneNotPending");
      expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(u(89550));
    });

    it("rejects a CREATED order, unknown ids, a zero refund reference, and non-pending milestones", async function () {
      const f = await loadFixture(created);
      await expect(f.settlement.connect(f.operator).cancelMilestone(ORDER, ON_BOARD, REFUND))
        .to.be.revertedWithCustomError(f.settlement, "OrderNotFunded")
        .withArgs(ORDER, OrderStatus.CREATED);
      await expect(f.settlement.connect(f.operator).cancelMilestone(ORDER2, ON_BOARD, REFUND)).to.be.revertedWithCustomError(
        f.settlement,
        "OrderNotFound"
      );
      await f.settlement.connect(f.operator).fundOrder(ORDER, PAYMENT);
      await expect(f.settlement.connect(f.operator).cancelMilestone(ORDER, id("NOPE"), REFUND)).to.be.revertedWithCustomError(
        f.settlement,
        "MilestoneNotFound"
      );
      await expect(
        f.settlement.connect(f.operator).cancelMilestone(ORDER, ON_BOARD, ethers.ZeroHash)
      ).to.be.revertedWithCustomError(f.settlement, "ZeroReference");

      await settleOk(f, ORDER, ON_BOARD);
      await expect(f.settlement.connect(f.operator).cancelMilestone(ORDER, ON_BOARD, REFUND))
        .to.be.revertedWithCustomError(f.settlement, "MilestoneNotPending")
        .withArgs(ORDER, ON_BOARD, MilestoneStatus.SETTLED);
      await f.settlement.connect(f.operator).cancelMilestone(ORDER, CUSTOMS, REFUND);
      await expect(f.settlement.connect(f.operator).cancelMilestone(ORDER, CUSTOMS, REFUND))
        .to.be.revertedWithCustomError(f.settlement, "MilestoneNotPending")
        .withArgs(ORDER, CUSTOMS, MilestoneStatus.CANCELLED);
      // the supplier keeps what was already released
      expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(u(89550));
    });

    it("cancelling the last pending milestone completes an order that has settled milestones", async function () {
      const f = await loadFixture(funded);
      await settleOk(f, ORDER, ON_BOARD);
      await f.settlement.connect(f.operator).cancelMilestone(ORDER, CUSTOMS, REFUND);
      const tx = f.settlement.connect(f.operator).cancelMilestone(ORDER, ARRIVAL_QA, REFUND);
      await expect(tx).to.emit(f.settlement, "OrderCompleted").withArgs(ORDER);
      const o = await f.settlement.getOrder(ORDER);
      expect(o.status).to.equal(OrderStatus.COMPLETED);
      expect(o.openCount).to.equal(0n);
      expect(await f.edsd.totalLocked()).to.equal(0n);
      expect(await f.edsd.totalSupply()).to.equal(u(90000));
    });

    it("cancelling every milestone one by one leaves the order CANCELLED", async function () {
      const f = await loadFixture(funded);
      await f.settlement.connect(f.operator).cancelMilestone(ORDER, ON_BOARD, REFUND);
      await f.settlement.connect(f.operator).cancelMilestone(ORDER, CUSTOMS, REFUND);
      const tx = f.settlement.connect(f.operator).cancelMilestone(ORDER, ARRIVAL_QA, REFUND);
      await expect(tx).to.emit(f.settlement, "OrderCancelled").withArgs(ORDER, REFUND);
      expect((await f.settlement.getOrder(ORDER)).status).to.equal(OrderStatus.CANCELLED);
      expect(await f.edsd.totalSupply()).to.equal(0n);
    });

    it("settling the last pending milestone after a cancellation completes the order", async function () {
      const f = await loadFixture(funded);
      await f.settlement.connect(f.operator).cancelMilestone(ORDER, CUSTOMS, REFUND);
      await settleOk(f, ORDER, ON_BOARD);
      const { tx } = await settleOk(f, ORDER, ARRIVAL_QA);
      await expect(tx).to.emit(f.settlement, "OrderCompleted").withArgs(ORDER);
      expect((await f.settlement.getOrder(ORDER)).status).to.equal(OrderStatus.COMPLETED);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("cancelOrder", function () {
    it("only the operator", async function () {
      const f = await loadFixture(funded);
      for (const who of [f.stranger, f.admin, f.supplier]) {
        await expect(f.settlement.connect(who).cancelOrder(ORDER, REFUND))
          .to.be.revertedWithCustomError(f.settlement, "AccessControlUnauthorizedAccount")
          .withArgs(who.address, await operatorRole(f));
      }
    });

    it("a CREATED order is just marked CANCELLED", async function () {
      const f = await loadFixture(created);
      const tx = f.settlement.connect(f.operator).cancelOrder(ORDER, ethers.ZeroHash);
      await expect(tx).to.emit(f.settlement, "OrderCancelled").withArgs(ORDER, ethers.ZeroHash);
      await expect(tx).to.not.emit(f.settlement, "MilestoneCancelled");
      await expect(tx).to.not.emit(f.edsd, "Reclaimed");
      expect((await f.settlement.getOrder(ORDER)).status).to.equal(OrderStatus.CANCELLED);
      expect(await f.edsd.totalSupply()).to.equal(0n);
    });

    it("a FUNDED order: every pending milestone is burned; settled milestones stay settled", async function () {
      const f = await loadFixture(funded);
      await settleOk(f, ORDER, ON_BOARD);
      const receiptId = (await f.settlement.getMilestone(ORDER, ON_BOARD)).receiptId;

      const tx = f.settlement.connect(f.operator).cancelOrder(ORDER, REFUND);
      await expect(tx).to.emit(f.settlement, "OrderCancelled").withArgs(ORDER, REFUND);
      await expect(tx).to.emit(f.settlement, "MilestoneCancelled").withArgs(ORDER, CUSTOMS, u(120000), REFUND);
      await expect(tx).to.emit(f.settlement, "MilestoneCancelled").withArgs(ORDER, ARRIVAL_QA, u(90000), REFUND);
      await expect(tx).to.emit(f.edsd, "Reclaimed").withArgs(subjectOf(ORDER, CUSTOMS), f.supplier.address, u(120000), REFUND, f.settlement.target);

      const o = await f.settlement.getOrder(ORDER);
      expect(o.status).to.equal(OrderStatus.CANCELLED);
      expect(o.openCount).to.equal(0n);
      expect(o.feesCharged).to.equal(u(450));
      expect((await f.settlement.getMilestone(ORDER, ON_BOARD)).status).to.equal(MilestoneStatus.SETTLED);
      expect((await f.settlement.getMilestone(ORDER, CUSTOMS)).status).to.equal(MilestoneStatus.CANCELLED);
      expect((await f.settlement.getMilestone(ORDER, ARRIVAL_QA)).status).to.equal(MilestoneStatus.CANCELLED);
      expect((await f.settlement.getReceipt(receiptId)).netToSupplier).to.equal(u(89550));

      // the supplier keeps the paid slice; everything locked is gone
      expect(await f.edsd.balanceOf(f.supplier.address)).to.equal(u(89550));
      expect(await f.edsd.lockedOf(f.supplier.address)).to.equal(0n);
      expect(await f.edsd.totalLocked()).to.equal(0n);
      expect(await f.edsd.totalSupply()).to.equal(u(90000));
      expect(await f.edsd.totalReclaimed()).to.equal(u(210000));
      await f.edsd.connect(f.supplier).transfer(f.recipient.address, u(89550));
    });

    it("a FUNDED order with nothing settled burns the whole order", async function () {
      const f = await loadFixture(funded);
      await f.settlement.connect(f.operator).cancelOrder(ORDER, REFUND);
      expect(await f.edsd.totalSupply()).to.equal(0n);
      expect(await f.edsd.balanceOf(f.supplier.address)).to.equal(0n);
      for (const mid of [ON_BOARD, CUSTOMS, ARRIVAL_QA]) {
        expect((await f.settlement.getMilestone(ORDER, mid)).status).to.equal(MilestoneStatus.CANCELLED);
        expect((await f.edsd.getLock(f.settlement.target, subjectOf(ORDER, mid))).state).to.equal(LockState.RECLAIMED);
      }
    });

    it("skips milestones already cancelled one by one", async function () {
      const f = await loadFixture(funded);
      await f.settlement.connect(f.operator).cancelMilestone(ORDER, CUSTOMS, REFUND);
      await f.settlement.connect(f.operator).cancelOrder(ORDER, id("refund:rest"));
      expect(await f.edsd.totalSupply()).to.equal(0n);
      expect(await f.edsd.totalReclaimed()).to.equal(PO_TOTAL);
    });

    it("rejects a zero refund reference on a FUNDED order, unknown, completed and already-cancelled orders", async function () {
      const f = await loadFixture(funded);
      await expect(f.settlement.connect(f.operator).cancelOrder(ORDER, ethers.ZeroHash)).to.be.revertedWithCustomError(
        f.settlement,
        "ZeroReference"
      );
      expect((await f.settlement.getOrder(ORDER)).status).to.equal(OrderStatus.FUNDED);
      await expect(f.settlement.connect(f.operator).cancelOrder(ORDER2, REFUND)).to.be.revertedWithCustomError(
        f.settlement,
        "OrderNotFound"
      );

      await createAndFund(f, ORDER2, { supplier: f.supplier2.address });
      await f.settlement.connect(f.operator).cancelOrder(ORDER2, REFUND);
      await expect(f.settlement.connect(f.operator).cancelOrder(ORDER2, REFUND))
        .to.be.revertedWithCustomError(f.settlement, "OrderNotOpen")
        .withArgs(ORDER2, OrderStatus.CANCELLED);

      for (const mid of [ON_BOARD, CUSTOMS, ARRIVAL_QA]) await settleOk(f, ORDER, mid);
      await expect(f.settlement.connect(f.operator).cancelOrder(ORDER, REFUND))
        .to.be.revertedWithCustomError(f.settlement, "OrderNotOpen")
        .withArgs(ORDER, OrderStatus.COMPLETED);
      expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(u(298500));
    });

    it("the operator cannot take back EDSD that was already released", async function () {
      const f = await loadFixture(funded);
      await settleOk(f, ORDER, ON_BOARD);
      await expect(f.settlement.connect(f.operator).cancelMilestone(ORDER, ON_BOARD, REFUND)).to.be.revertedWithCustomError(
        f.settlement,
        "MilestoneNotPending"
      );
      await f.settlement.connect(f.operator).cancelOrder(ORDER, REFUND);
      expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(u(89550));
      expect(await f.edsd.balanceOf(f.treasury.address)).to.equal(u(225));
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("admin", function () {
    it("setTreasury / setBurnReserve: admin only, non-zero, not the EDSD contract, and emit", async function () {
      const f = await loadFixture(deployFixture);
      const s = f.settlement;
      const adminRole = await s.DEFAULT_ADMIN_ROLE();
      for (const who of [f.stranger, f.operator, f.treasury]) {
        await expect(s.connect(who).setTreasury(who.address))
          .to.be.revertedWithCustomError(s, "AccessControlUnauthorizedAccount")
          .withArgs(who.address, adminRole);
        await expect(s.connect(who).setBurnReserve(who.address))
          .to.be.revertedWithCustomError(s, "AccessControlUnauthorizedAccount")
          .withArgs(who.address, adminRole);
      }
      await expect(s.connect(f.admin).setTreasury(ethers.ZeroAddress)).to.be.revertedWithCustomError(s, "ZeroAddress");
      await expect(s.connect(f.admin).setBurnReserve(ethers.ZeroAddress)).to.be.revertedWithCustomError(s, "ZeroAddress");
      await expect(s.connect(f.admin).setTreasury(await f.edsd.getAddress())).to.be.revertedWithCustomError(s, "InvalidRecipient");
      await expect(s.connect(f.admin).setBurnReserve(await f.edsd.getAddress())).to.be.revertedWithCustomError(s, "InvalidRecipient");

      await expect(s.connect(f.admin).setTreasury(f.recipient.address)).to.emit(s, "TreasurySet").withArgs(f.recipient.address);
      await expect(s.connect(f.admin).setBurnReserve(f.stranger.address)).to.emit(s, "BurnReserveSet").withArgs(f.stranger.address);
      expect(await s.treasury()).to.equal(f.recipient.address);
      expect(await s.burnReserve()).to.equal(f.stranger.address);
    });

    it("the admin cannot operate orders, and the operator role can be revoked", async function () {
      const f = await loadFixture(funded);
      await expect(f.settlement.connect(f.admin).cancelOrder(ORDER, REFUND)).to.be.revertedWithCustomError(
        f.settlement,
        "AccessControlUnauthorizedAccount"
      );
      await f.settlement.connect(f.admin).revokeRole(await operatorRole(f), f.operator.address);
      await expect(f.settlement.connect(f.operator).cancelOrder(ORDER, REFUND)).to.be.revertedWithCustomError(
        f.settlement,
        "AccessControlUnauthorizedAccount"
      );
      // settlement does not depend on any role
      await expect((await settleOk(f, ORDER, ON_BOARD)).tx).to.emit(f.settlement, "MilestoneSettled");
    });

    it("no operator or admin function releases EDSD: the only way from locked to free is settle", async function () {
      const f = await loadFixture(funded);
      const s = f.settlement.connect(f.operator);
      await s.setFrozen(ORDER, ON_BOARD, true, "x");
      await s.setFrozen(ORDER, ON_BOARD, false, "x");
      await f.settlement.connect(f.admin).setTreasury(f.operator.address);
      await f.settlement.connect(f.admin).setBurnReserve(f.operator.address);
      await s.cancelMilestone(ORDER, CUSTOMS, REFUND);
      await s.cancelOrder(ORDER, REFUND);
      expect(await f.edsd.totalSupply()).to.equal(0n);
      for (const who of [f.supplier, f.operator, f.admin, f.treasury, f.burnReserve]) {
        expect(await f.edsd.balanceOf(who.address)).to.equal(0n);
      }
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("receipts are permanent", function () {
    // A receipt is rebuilt on every read from the settled milestone, its order and the gate's
    // record. These tests pin that nothing which can change later changes what it says.
    it("an unknown receipt id reads as all zero", async function () {
      const f = await loadFixture(funded);
      await settleOk(f, ORDER, ON_BOARD);
      for (const unknown of [id("receipt.unknown"), ethers.ZeroHash, ORDER, subjectOf(ORDER, ON_BOARD)]) {
        const r = await f.settlement.getReceipt(unknown);
        for (const v of r) expect(v === 0n || v === ethers.ZeroHash || v === ethers.ZeroAddress, String(v)).to.equal(true);
      }
    });

    it("a receipt says the same after everything that can change has changed", async function () {
      const f = await loadFixture(funded);
      const { ev } = await settleOk(f, ORDER, ON_BOARD);
      const settledAt = BigInt(await time.latest());
      const ms = await f.settlement.getMilestone(ORDER, ON_BOARD);
      const before = (await f.settlement.getReceipt(ms.receiptId)).toObject();
      expect(before).to.deep.equal({
        receiptId: ms.receiptId,
        recordId: ms.recordId,
        orderId: ORDER,
        milestoneId: ON_BOARD,
        corridorId: CORRIDOR,
        povHash: ev.povHash,
        supplier: f.supplier.address,
        trancheGross: u(90000),
        fee: u(450),
        treasuryAmount: u(225),
        burnReserveAmount: u(225),
        netToSupplier: u(89550),
        settledAt,
      });

      // fee recipients move, more milestones settle (feesCharged grows), one is cancelled, the
      // order reaches its final state, time passes, the contract is paused …
      await f.settlement.connect(f.admin).setTreasury(f.recipient.address);
      await f.settlement.connect(f.admin).setBurnReserve(f.stranger.address);
      await f.edsd.connect(f.admin).admitParticipant(f.stranger.address); // closed loop (D-30)
      await settleOk(f, ORDER, CUSTOMS);
      await f.settlement.connect(f.operator).cancelMilestone(ORDER, ARRIVAL_QA, REFUND);
      expect((await f.settlement.getOrder(ORDER)).status).to.equal(OrderStatus.COMPLETED);
      await time.increase(30 * 24 * 3600);
      await f.settlement.connect(f.guardian).pause();
      // … and the PoV record behind the receipt is revoked on the gate.
      await f.gate.connect(f.appOwner).revoke(ms.recordId, "forged bill of lading");
      expect(await f.gate.isValid(ms.recordId)).to.equal(false);

      expect((await f.settlement.getReceipt(ms.receiptId)).toObject()).to.deep.equal(before);
      // the two receipts of the order are distinct and each points at its own milestone
      const other = await f.settlement.getMilestone(ORDER, CUSTOMS);
      expect(other.receiptId).to.not.equal(ms.receiptId);
      expect((await f.settlement.getReceipt(other.receiptId)).milestoneId).to.equal(CUSTOMS);
      expect(await f.settlement.receiptCount()).to.equal(2n);
    });

    it("the receipt keeps the settled evidence hash even when the subject is verified again later", async function () {
      const f = await loadFixture(funded);
      const { ev } = await settleOk(f, ORDER, ON_BOARD);
      const ms = await f.settlement.getMilestone(ORDER, ON_BOARD);
      const before = (await f.settlement.getReceipt(ms.receiptId)).toObject();

      // The record is revoked, and another consumer of the same application verifies the same
      // subject again with different evidence: the gate's recordOf now points at a new record.
      await f.gate.connect(f.appOwner).revoke(ms.recordId, "x");
      await f.registry.connect(f.appOwner).setConsumer(TRADE_APP, f.stranger.address, true);
      const again = await evidenceFor(f, ORDER, ON_BOARD, {
        povHash: id("other evidence"), factHash: id("other fact"), consumer: f.stranger,
      });
      await f.gate.connect(f.stranger).verify(again.claim, again.attestations);
      const newRecord = await f.gate.recordOf(TRADE_APP, subjectOf(ORDER, ON_BOARD));
      expect(newRecord).to.not.equal(ms.recordId);
      expect((await f.gate.getRecord(newRecord)).povHash).to.equal(id("other evidence"));

      const after = (await f.settlement.getReceipt(ms.receiptId)).toObject();
      expect(after).to.deep.equal(before);
      expect(after.povHash).to.equal(ev.povHash);
      expect(after.recordId).to.equal(ms.recordId);
      expect((await f.settlement.getMilestone(ORDER, ON_BOARD)).recordId).to.equal(ms.recordId);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("default admin: one account, two-step and delayed (D-17)", function () {
    it("DEFAULT_ADMIN_ROLE cannot be granted, revoked or renounced in one step", async function () {
      const f = await loadFixture(deployFixture);
      const s = f.settlement;
      const adminRole = await s.DEFAULT_ADMIN_ROLE();
      await expect(s.connect(f.admin).grantRole(adminRole, f.stranger.address))
        .to.be.revertedWithCustomError(s, "AccessControlEnforcedDefaultAdminRules");
      await expect(s.connect(f.admin).revokeRole(adminRole, f.admin.address))
        .to.be.revertedWithCustomError(s, "AccessControlEnforcedDefaultAdminRules");
      await expect(s.connect(f.admin).renounceRole(adminRole, f.admin.address))
        .to.be.revertedWithCustomError(s, "DefaultAdminRequired");
      expect(await s.defaultAdmin()).to.equal(f.admin.address);
      expect(await s.hasRole(adminRole, f.stranger.address)).to.equal(false);
    });

    it("a transfer needs the admin to start it, the delay to pass, and the new admin to accept", async function () {
      const f = await loadFixture(deployFixture);
      const s = f.settlement;
      const adminRole = await s.DEFAULT_ADMIN_ROLE();
      const next = f.recipient;

      await expect(s.connect(f.stranger).beginDefaultAdminTransfer(f.stranger.address))
        .to.be.revertedWithCustomError(s, "AccessControlUnauthorizedAccount")
        .withArgs(f.stranger.address, adminRole);
      await expect(s.connect(f.operator).beginDefaultAdminTransfer(f.operator.address))
        .to.be.revertedWithCustomError(s, "AccessControlUnauthorizedAccount");

      await expect(s.connect(f.admin).beginDefaultAdminTransfer(next.address)).to.emit(s, "DefaultAdminTransferScheduled");
      const [pending, schedule] = await s.pendingDefaultAdmin();
      expect(pending).to.equal(next.address);
      expect(schedule).to.equal(BigInt((await time.latest()) + ADMIN_DELAY));

      // before the delay: nothing changed, and the candidate cannot accept
      expect(await s.defaultAdmin()).to.equal(f.admin.address);
      await expect(s.connect(next).setTreasury(next.address)).to.be.revertedWithCustomError(s, "AccessControlUnauthorizedAccount");
      await expect(s.connect(next).acceptDefaultAdminTransfer())
        .to.be.revertedWithCustomError(s, "AccessControlEnforcedDefaultAdminDelay")
        .withArgs(schedule);

      await time.increaseTo(schedule + 1n);
      // nobody but the candidate can accept
      await expect(s.connect(f.stranger).acceptDefaultAdminTransfer())
        .to.be.revertedWithCustomError(s, "AccessControlInvalidDefaultAdmin")
        .withArgs(f.stranger.address);
      await s.connect(next).acceptDefaultAdminTransfer();

      expect(await s.defaultAdmin()).to.equal(next.address);
      expect(await s.hasRole(adminRole, f.admin.address)).to.equal(false);
      await expect(s.connect(f.admin).setTreasury(f.admin.address)).to.be.revertedWithCustomError(s, "AccessControlUnauthorizedAccount");
      await expect(s.connect(f.admin).grantRole(await operatorRole(f), f.admin.address))
        .to.be.revertedWithCustomError(s, "AccessControlUnauthorizedAccount");
      await expect(s.connect(next).setTreasury(next.address)).to.emit(s, "TreasurySet").withArgs(next.address);
    });

    it("the admin can cancel a pending transfer", async function () {
      const f = await loadFixture(deployFixture);
      const s = f.settlement;
      await s.connect(f.admin).beginDefaultAdminTransfer(f.recipient.address);
      await expect(s.connect(f.stranger).cancelDefaultAdminTransfer())
        .to.be.revertedWithCustomError(s, "AccessControlUnauthorizedAccount");
      await expect(s.connect(f.admin).cancelDefaultAdminTransfer()).to.emit(s, "DefaultAdminTransferCanceled");
      await time.increase(ADMIN_DELAY + 1);
      await expect(s.connect(f.recipient).acceptDefaultAdminTransfer())
        .to.be.revertedWithCustomError(s, "AccessControlInvalidDefaultAdmin");
      expect(await s.defaultAdmin()).to.equal(f.admin.address);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("emergency pause (D-17)", function () {
    /// ORDER is FUNDED with ON_BOARD settled; ORDER2 is CREATED.
    async function busy() {
      const f = await funded();
      await settleOk(f, ORDER, ON_BOARD);
      await createOrder(f, ORDER2);
      return f;
    }
    async function paused() {
      const f = await busy();
      await f.settlement.connect(f.guardian).pause();
      return f;
    }
    const ORDER3 = id("PO-3");
    const expectPaused = (c, promise) => expect(promise).to.be.revertedWithCustomError(c, "EnforcedPause");

    it("pause: only PAUSER_ROLE (not the admin, not the operator); emits; cannot pause twice", async function () {
      const f = await loadFixture(busy);
      const s = f.settlement;
      const pauserRole = await s.PAUSER_ROLE();
      for (const who of [f.admin, f.operator, f.stranger, f.supplier]) {
        await expect(s.connect(who).pause())
          .to.be.revertedWithCustomError(s, "AccessControlUnauthorizedAccount")
          .withArgs(who.address, pauserRole);
      }
      expect(await s.paused()).to.equal(false);
      await expect(s.connect(f.guardian).pause()).to.emit(s, "Paused").withArgs(f.guardian.address);
      expect(await s.paused()).to.equal(true);
      await expectPaused(s, s.connect(f.guardian).pause());
    });

    it("unpause: only the default admin (the pauser cannot); emits; cannot unpause twice", async function () {
      const f = await loadFixture(paused);
      const s = f.settlement;
      const adminRole = await s.DEFAULT_ADMIN_ROLE();
      for (const who of [f.guardian, f.operator, f.stranger]) {
        await expect(s.connect(who).unpause())
          .to.be.revertedWithCustomError(s, "AccessControlUnauthorizedAccount")
          .withArgs(who.address, adminRole);
      }
      expect(await s.paused()).to.equal(true);
      await expect(s.connect(f.admin).unpause()).to.emit(s, "Unpaused").withArgs(f.admin.address);
      expect(await s.paused()).to.equal(false);
      await expect(s.connect(f.admin).unpause()).to.be.revertedWithCustomError(s, "ExpectedPause");
    });

    describe("blocked while paused, working again after unpause", function () {
      it("createOrder", async function () {
        const f = await loadFixture(paused);
        await expectPaused(f.settlement, createOrder(f, ORDER3));
        expect((await f.settlement.getOrder(ORDER3)).status).to.equal(OrderStatus.NONE);
        expect(await f.settlement.orderCount()).to.equal(2n);
        await f.settlement.connect(f.admin).unpause();
        await expect(createOrder(f, ORDER3)).to.emit(f.settlement, "OrderCreated");
      });

      it("fundOrder", async function () {
        const f = await loadFixture(paused);
        const before = await moneyState(f, [ORDER, ORDER2]);
        await expectPaused(f.settlement, f.settlement.connect(f.operator).fundOrder(ORDER2, id("wire:PO-2")));
        expect(await moneyState(f, [ORDER, ORDER2])).to.deep.equal(before);
        await f.settlement.connect(f.admin).unpause();
        await expect(f.settlement.connect(f.operator).fundOrder(ORDER2, id("wire:PO-2"))).to.emit(f.settlement, "OrderFunded");
      });

      it("settle, with genuine evidence: reverts, records nothing, and the same evidence settles afterwards", async function () {
        const f = await loadFixture(paused);
        const ev = await evidenceFor(f, ORDER, CUSTOMS);
        const before = await moneyState(f, [ORDER, ORDER2]);
        await expectPaused(f.settlement, settleWith(f, ORDER, CUSTOMS, ev));
        // the operator and the admin are stopped like everybody else
        await expectPaused(f.settlement, settleWith(f, ORDER, CUSTOMS, ev, f.operator));
        await expectPaused(f.settlement, settleWith(f, ORDER, CUSTOMS, ev, f.admin));
        expect(await moneyState(f, [ORDER, ORDER2])).to.deep.equal(before);
        expect(await f.gate.recordOf(TRADE_APP, subjectOf(ORDER, CUSTOMS))).to.equal(ethers.ZeroHash);

        await f.settlement.connect(f.admin).unpause();
        await expect(settleWith(f, ORDER, CUSTOMS, ev)).to.emit(f.settlement, "MilestoneSettled");
      });

      it("settle on an unfunded order (which would only be rejected, not paid) reverts too", async function () {
        const f = await loadFixture(paused);
        const ev = await evidenceFor(f, ORDER2, ON_BOARD);
        await expectPaused(f.settlement, settleWith(f, ORDER2, ON_BOARD, ev));
        await f.settlement.connect(f.admin).unpause();
        await expect(settleWith(f, ORDER2, ON_BOARD, ev))
          .to.emit(f.settlement, "SettlementRejected")
          .withArgs(ORDER2, ON_BOARD, Outcome.FAIL_PENDING_FUNDS, "E_ORDER_NOT_FUNDED");
      });
    });

    describe("still available while paused (the operator can unwind)", function () {
      it("setFrozen", async function () {
        const f = await loadFixture(paused);
        await expect(f.settlement.connect(f.operator).setFrozen(ORDER, CUSTOMS, true, "incident"))
          .to.emit(f.settlement, "MilestoneFrozen")
          .withArgs(ORDER, CUSTOMS, true, "incident");
        expect((await f.settlement.getMilestone(ORDER, CUSTOMS)).frozen).to.equal(true);
        await f.settlement.connect(f.operator).setFrozen(ORDER, CUSTOMS, false, "cleared");
        expect((await f.settlement.getMilestone(ORDER, CUSTOMS)).frozen).to.equal(false);
        expect(await f.settlement.paused()).to.equal(true);
      });

      it("cancelMilestone burns the milestone's locked EDSD", async function () {
        const f = await loadFixture(paused);
        const supply = await f.edsd.totalSupply();
        await expect(f.settlement.connect(f.operator).cancelMilestone(ORDER, CUSTOMS, REFUND))
          .to.emit(f.settlement, "MilestoneCancelled")
          .withArgs(ORDER, CUSTOMS, u(120000), REFUND);
        expect((await f.settlement.getMilestone(ORDER, CUSTOMS)).status).to.equal(MilestoneStatus.CANCELLED);
        expect(await f.edsd.totalSupply()).to.equal(supply - u(120000));
        expect(await f.settlement.paused()).to.equal(true);
      });

      it("cancelOrder: a FUNDED order is reclaimed, a CREATED one is closed", async function () {
        const f = await loadFixture(paused);
        await expect(f.settlement.connect(f.operator).cancelOrder(ORDER, REFUND))
          .to.emit(f.settlement, "OrderCancelled")
          .withArgs(ORDER, REFUND);
        expect((await f.settlement.getOrder(ORDER)).status).to.equal(OrderStatus.CANCELLED);
        expect(await f.edsd.totalLocked()).to.equal(0n);
        // what ON_BOARD released before the pause stays with the supplier
        expect(await f.edsd.balanceOf(f.supplier.address)).to.equal(await f.edsd.freeBalanceOf(f.supplier.address));
        await f.settlement.connect(f.operator).cancelOrder(ORDER2, ethers.ZeroHash);
        expect((await f.settlement.getOrder(ORDER2)).status).to.equal(OrderStatus.CANCELLED);
        expect(await f.settlement.paused()).to.equal(true);
      });

      it("the unwinding functions keep their own access control", async function () {
        const f = await loadFixture(paused);
        const role = await operatorRole(f);
        for (const who of [f.guardian, f.admin, f.stranger]) {
          await expect(f.settlement.connect(who).cancelOrder(ORDER, REFUND))
            .to.be.revertedWithCustomError(f.settlement, "AccessControlUnauthorizedAccount")
            .withArgs(who.address, role);
          await expect(f.settlement.connect(who).cancelMilestone(ORDER, CUSTOMS, REFUND))
            .to.be.revertedWithCustomError(f.settlement, "AccessControlUnauthorizedAccount");
          await expect(f.settlement.connect(who).setFrozen(ORDER, CUSTOMS, true, "x"))
            .to.be.revertedWithCustomError(f.settlement, "AccessControlUnauthorizedAccount");
        }
      });

      it("admin functions and views", async function () {
        const f = await loadFixture(paused);
        await f.settlement.connect(f.admin).setTreasury(f.recipient.address);
        await f.settlement.connect(f.admin).grantRole(await operatorRole(f), f.stranger.address);
        const ms = await f.settlement.getMilestone(ORDER, ON_BOARD);
        expect(ms.status).to.equal(MilestoneStatus.SETTLED);
        expect((await f.settlement.getReceipt(ms.receiptId)).orderId).to.equal(ORDER);
      });
    });

    describe("the three pauses together (gate, EDSD, settlement)", function () {
      it("EDSD paused: settle reverts and leaves nothing behind; cancelMilestone and cancelOrder still unwind", async function () {
        const f = await loadFixture(busy);
        await f.edsd.connect(f.guardian).pause();
        const ev = await evidenceFor(f, ORDER, CUSTOMS);
        const before = await moneyState(f, [ORDER, ORDER2]);

        await expectPaused(f.edsd, settleWith(f, ORDER, CUSTOMS, ev));
        // the gate's record was rolled back with the rest of the transaction
        expect(await moneyState(f, [ORDER, ORDER2])).to.deep.equal(before);
        expect(await f.gate.recordOf(TRADE_APP, subjectOf(ORDER, CUSTOMS))).to.equal(ethers.ZeroHash);
        // funding mints, so it is blocked as well
        await expectPaused(f.edsd, f.settlement.connect(f.operator).fundOrder(ORDER2, id("wire:PO-2")));

        const supply = await f.edsd.totalSupply();
        await f.settlement.connect(f.operator).cancelMilestone(ORDER, CUSTOMS, REFUND);
        expect(await f.edsd.totalSupply()).to.equal(supply - u(120000));
        await f.settlement.connect(f.operator).cancelOrder(ORDER, REFUND);
        expect(await f.edsd.totalLocked()).to.equal(0n);
        expect(await f.edsd.totalSupply()).to.equal(supply - u(120000) - u(90000));
        expect(await f.edsd.paused()).to.equal(true);
      });

      it("EDSD unpaused again: the evidence that was refused settles", async function () {
        const f = await loadFixture(busy);
        await f.edsd.connect(f.guardian).pause();
        const ev = await evidenceFor(f, ORDER, CUSTOMS);
        await expectPaused(f.edsd, settleWith(f, ORDER, CUSTOMS, ev));
        await f.edsd.connect(f.admin).unpause();
        await expect(settleWith(f, ORDER, CUSTOMS, ev)).to.emit(f.settlement, "MilestoneSettled");
      });

      it("gate paused: settle reverts with GatePaused and leaves nothing behind; unwinding still works", async function () {
        const f = await loadFixture(busy);
        await f.gate.connect(f.guardian).pause();
        const ev = await evidenceFor(f, ORDER, CUSTOMS);
        const before = await moneyState(f, [ORDER, ORDER2]);
        await expect(settleWith(f, ORDER, CUSTOMS, ev)).to.be.revertedWithCustomError(f.gate, "GatePaused");
        expect(await moneyState(f, [ORDER, ORDER2])).to.deep.equal(before);

        // funding and cancelling do not go through the gate
        await f.settlement.connect(f.operator).fundOrder(ORDER2, id("wire:PO-2"));
        await f.settlement.connect(f.operator).cancelOrder(ORDER, REFUND);

        await f.gate.connect(f.admin).unpause();
        await expect((await settleOk(f, ORDER2, ON_BOARD)).tx).to.emit(f.settlement, "MilestoneSettled");
      });

      it("one guardian key pauses all three; it can unpause none of them", async function () {
        const f = await loadFixture(busy);
        await f.gate.connect(f.guardian).pause();
        await f.edsd.connect(f.guardian).pause();
        await f.settlement.connect(f.guardian).pause();
        expect([await f.gate.paused(), await f.edsd.paused(), await f.settlement.paused()]).to.deep.equal([true, true, true]);
        await expect(f.gate.connect(f.guardian).unpause()).to.be.revertedWithCustomError(f.gate, "NotNetworkAdmin");
        await expect(f.edsd.connect(f.guardian).unpause()).to.be.revertedWithCustomError(f.edsd, "AccessControlUnauthorizedAccount");
        await expect(f.settlement.connect(f.guardian).unpause())
          .to.be.revertedWithCustomError(f.settlement, "AccessControlUnauthorizedAccount");
        // with everything paused the order can still be wound down
        await f.settlement.connect(f.operator).cancelOrder(ORDER, REFUND);
        expect(await f.edsd.totalLocked()).to.equal(0n);
      });
    });
  });
});
