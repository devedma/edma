// Adversarial review, money contracts — EDSD and TradeSettlement.
// "PoC" tests pass while the flaw exists; "HELD" tests pass while the defence holds.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const h = require("../../test/helpers/fixture");
const { id, u, OrderStatus, MilestoneStatus } = h;

describe("PoC / EDSD + TradeSettlement", function () {
  it("LOW (HIGH once a second controller exists): a lock is not bound to the controller that minted it — any CONTROLLER releases TradeSettlement's lock to itself without a PoV, and the order can then never be settled or cancelled", async function () {
    const f = await loadFixture(h.deployFixture);
    const ORDER = id("PO-X");
    await h.createAndFund(f, ORDER);
    // A second application is given the controller role (e.g. a v2 settlement, another product).
    const rogue = f.attacker;
    await f.edsd.connect(f.admin).grantRole(await f.edsd.CONTROLLER_ROLE(), rogue.address);

    const lockId = h.subjectOf(ORDER, h.ON_BOARD);
    await f.edsd.connect(rogue).release(lockId, [rogue.address], [u(90_000)]);
    expect(await f.edsd.balanceOf(rogue.address)).to.equal(u(90_000)); // free EDSD, no evidence
    expect(await f.edsd.freeBalanceOf(rogue.address)).to.equal(u(90_000));
    expect(await f.gate.recordCount()).to.equal(0n);
    expect(Number((await f.settlement.getMilestone(ORDER, h.ON_BOARD)).status)).to.equal(MilestoneStatus.PENDING);

    // TradeSettlement is now stuck on that milestone, and on the whole order.
    const ev = await h.evidenceFor(f, ORDER, h.ON_BOARD);
    await expect(h.settleWith(f, ORDER, h.ON_BOARD, ev)).to.be.revertedWithCustomError(f.edsd, "LockNotLocked");
    await expect(f.settlement.connect(f.operator).cancelMilestone(ORDER, h.ON_BOARD, id("r")))
      .to.be.revertedWithCustomError(f.edsd, "LockNotLocked");
    await expect(f.settlement.connect(f.operator).cancelOrder(ORDER, id("r")))
      .to.be.revertedWithCustomError(f.edsd, "LockNotLocked");
    expect(Number((await f.settlement.getOrder(ORDER)).status)).to.equal(OrderStatus.FUNDED);

    // It can also burn a supplier's tranche, and squat a lock id so an order can never be funded.
    await f.edsd.connect(rogue).reclaim(h.subjectOf(ORDER, h.CUSTOMS), id("r"));
    const ORDER2 = id("PO-Y");
    await h.createOrder(f, ORDER2);
    await f.edsd.connect(rogue).mintLocked(rogue.address, h.subjectOf(ORDER2, h.CUSTOMS), 1n, id("squat"));
    await expect(f.settlement.connect(f.operator).fundOrder(ORDER2, id("pay")))
      .to.be.revertedWithCustomError(f.edsd, "LockIdAlreadyUsed");
  });

  it("LOW: when a fee recipient is the supplier, the fee never leaves the wallet, yet Released, MilestoneSettled and getReceipt report it as paid (receipt net != what the supplier holds)", async function () {
    const f = await loadFixture(h.deployFixture);
    const ORDER = id("PO-SELF");
    // The operator creates an order whose supplier is the treasury wallet (or the admin later
    // points the treasury at a supplier: same effect on every open order of that supplier).
    await h.createAndFund(f, ORDER, { supplier: f.treasury.address });
    await h.settleOk(f, ORDER, h.ON_BOARD);
    const r = await f.settlement.getReceipt((await f.settlement.getMilestone(ORDER, h.ON_BOARD)).receiptId);
    expect(r.netToSupplier).to.equal(u(89_550)); // 90,000 - 450
    expect(r.treasuryAmount).to.equal(u(225));
    // In reality the supplier holds the net PLUS the "treasury" fee: nothing was collected.
    expect(await f.edsd.freeBalanceOf(f.treasury.address)).to.equal(u(89_775));
    expect((await f.edsd.freeBalanceOf(f.treasury.address)) - r.netToSupplier).to.equal(r.treasuryAmount);
  });

  it("INFO (trust model): role grants have no delay — the EDSD admin makes itself CONTROLLER and mints free EDSD at once, with no order, no gate and no PoV; adminDelay protects only the hand-over", async function () {
    const f = await loadFixture(h.deployFixture);
    expect(await f.edsd.defaultAdminDelay()).to.equal(BigInt(h.ADMIN_DELAY)); // two days
    await f.edsd.connect(f.admin).grantRole(await f.edsd.CONTROLLER_ROLE(), f.admin.address);
    await f.edsd.connect(f.admin).mintLocked(f.admin.address, id("any"), u(1_000_000_000), id("none"));
    await f.edsd.connect(f.admin).release(id("any"), [], []);
    await f.edsd.connect(f.admin).transfer(f.stranger.address, u(1_000_000_000));
    expect(await f.edsd.balanceOf(f.stranger.address)).to.equal(u(1_000_000_000));
    expect(await f.gate.recordCount()).to.equal(0n);
  });

  it("INFO: the default admin can be renounced; a pause after that is permanent — free EDSD is frozen for ever, only reclaim / rejectRedemption still work", async function () {
    const f = await loadFixture(h.deployFixture);
    const ORDER = id("PO-R");
    await h.createAndFund(f, ORDER);
    await h.settleOk(f, ORDER, h.ON_BOARD);
    const ADMIN = ethers.ZeroHash;
    await f.edsd.connect(f.admin).beginDefaultAdminTransfer(ethers.ZeroAddress);
    await time.increase(h.ADMIN_DELAY + 1);
    await f.edsd.connect(f.admin).renounceRole(ADMIN, f.admin.address);
    expect(await f.edsd.defaultAdmin()).to.equal(ethers.ZeroAddress);
    // The guardian key outlives the admin and nobody can take it away or undo what it does.
    await f.edsd.connect(f.guardian).pause();
    for (const who of [f.admin, f.guardian, f.operator]) {
      await expect(f.edsd.connect(who).unpause()).to.be.revertedWithCustomError(f.edsd, "AccessControlUnauthorizedAccount");
    }
    await expect(f.edsd.connect(f.admin).revokeRole(await f.edsd.PAUSER_ROLE(), f.guardian.address))
      .to.be.revertedWithCustomError(f.edsd, "AccessControlUnauthorizedAccount");
    await expect(f.edsd.connect(f.supplier).transfer(f.stranger.address, 1n))
      .to.be.revertedWithCustomError(f.edsd, "EnforcedPause");
    await f.settlement.connect(f.operator).cancelOrder(ORDER, id("refund")); // unwinding still works
    expect(await f.edsd.totalLocked()).to.equal(0n);
  });

  // ─── Defences that held ─────────────────────────────────────────────────────

  it("HELD: 32 milestones on an order of 2^160 - 1 all settle; counters, packed treasury share and receipts are exact (no truncation)", async function () {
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
      expect(r.fee).to.equal(u(50_000)); // top tier cap
      expect(r.treasuryAmount).to.equal(u(25_000));
      expect(r.burnReserveAmount).to.equal(u(25_000));
      gross += r.trancheGross; net += r.netToSupplier; fee += r.fee;
      const o = await f.settlement.getOrder(ORDER);
      expect(o.openCount).to.equal(BigInt(31 - i));
      expect(o.milestoneCount).to.equal(32n);
      expect(o.supplier).to.equal(f.supplier.address);
      expect(Number(o.status)).to.equal(i === 31 ? OrderStatus.COMPLETED : OrderStatus.FUNDED);
    }
    expect(gross).to.equal(TOTAL);
    expect(net + fee).to.equal(TOTAL);
    expect(await f.edsd.balanceOf(f.supplier.address)).to.equal(net);
    expect(await f.edsd.lockedOf(f.supplier.address)).to.equal(0n);
    expect(await f.edsd.totalSupply()).to.equal(TOTAL);
    expect((await f.settlement.getOrder(ORDER)).feesCharged).to.equal(fee);
  });

  it("HELD: a holder verifier cannot re-enter or change state (STATICCALL) — a verifier that writes, and one with no code, only make requestRedemption revert", async function () {
    const f = await loadFixture(h.deployFixture);
    const ORDER = id("PO-V");
    await h.createAndFund(f, ORDER);
    await h.settleOk(f, ORDER, h.ON_BOARD);
    // runtime: PUSH1 1 PUSH1 0 SSTORE STOP — any state change
    await ethers.provider.send("hardhat_setCode", [f.recipient.address, "0x600160005500"]);
    await f.edsd.connect(f.admin).setHolderVerifier(f.recipient.address);
    await expect(f.edsd.connect(f.supplier).requestRedemption(u(1), id("iban"))).to.be.reverted;
    await f.edsd.connect(f.admin).setHolderVerifier(f.stranger.address); // an EOA: accepted by the setter
    await expect(f.edsd.connect(f.supplier).requestRedemption(u(1), id("iban"))).to.be.reverted;
    // transfers, settlement and unwinding do not consult the verifier
    await f.edsd.connect(f.supplier).transfer(f.stranger.address, u(1));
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
      await f.edsd.connect(f.supplier).transfer(f.stranger.address, await f.edsd.balanceOf(f.supplier.address));
    }
    expect(await f.edsd.totalLocked()).to.equal(0n);
  });
});
