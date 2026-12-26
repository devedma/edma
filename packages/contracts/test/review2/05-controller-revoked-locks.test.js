// Round 2 of the internal adversarial review — EDSD, finding I-2, as a regression test: the
// review's proof of concept (review-poc/round2/05) replayed. Locks of a controller that lost
// CONTROLLER_ROLE are no longer stranded: the admin can reclaim them with `reclaimFor`.
const { expect } = require("chai");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const {
  id, u, LockState, ON_BOARD, CUSTOMS, ARRIVAL_QA, PO_TOTAL,
  deployFixture, createAndFund, evidenceFor, settleWith, subjectOf,
} = require("../helpers/fixture");

describe("ROUND 2 regression — EDSD locks of a controller that lost its role", function () {
  it("I-2: once TradeSettlement loses CONTROLLER_ROLE the admin (and nobody else) unwinds its open locks with reclaimFor — lock by lock, while paused too, and never while the contract still holds the role", async function () {
    const f = await loadFixture(deployFixture);
    const { edsd, settlement, admin, operator, supplier, attacker, guardian, stranger } = f;
    const CONTROLLER_ROLE = await edsd.CONTROLLER_ROLE();
    const settlementAddr = await settlement.getAddress();
    const order = id("r2.order.locks");
    await createAndFund(f, order);
    expect(await edsd.lockedOf(supplier.address)).to.equal(PO_TOTAL);
    expect(await edsd.lockedByController(settlementAddr)).to.equal(PO_TOTAL);
    const lockOf = (mid) => subjectOf(order, mid);

    // While the settlement contract is in service the admin has NO power over its locks.
    await expect(edsd.connect(admin).reclaimFor(settlementAddr, lockOf(ON_BOARD), id("refund")))
      .to.be.revertedWithCustomError(edsd, "ControllerStillActive").withArgs(settlementAddr);

    // The admin retires the settlement contract as a controller with its book still open.
    await edsd.connect(admin).revokeRole(CONTROLLER_ROLE, settlementAddr);
    const ev = await evidenceFor(f, order, ON_BOARD);
    await expect(settleWith(f, order, ON_BOARD, ev))
      .to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount").withArgs(settlementAddr, CONTROLLER_ROLE);
    await expect(settlement.connect(operator).cancelOrder(order, id("refund")))
      .to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount");
    // A replacement controller still cannot touch the old contract's locks …
    await edsd.connect(admin).grantRole(CONTROLLER_ROLE, attacker.address);
    await expect(edsd.connect(attacker).reclaim(lockOf(ON_BOARD), id("refund")))
      .to.be.revertedWithCustomError(edsd, "LockNotLocked").withArgs(lockOf(ON_BOARD), LockState.NONE);
    // … and reclaimFor is the admin's alone.
    for (const who of [attacker, operator, guardian, stranger, supplier]) {
      await expect(edsd.connect(who).reclaimFor(settlementAddr, lockOf(ON_BOARD), id("refund")))
        .to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount");
    }

    // The admin unwinds: same checks, same effect and same event as the controller's reclaim.
    await expect(edsd.connect(admin).reclaimFor(settlementAddr, lockOf(ON_BOARD), "0x" + "0".repeat(64)))
      .to.be.revertedWithCustomError(edsd, "ZeroReference");
    await expect(edsd.connect(admin).reclaimFor(settlementAddr, id("no such lock"), id("refund")))
      .to.be.revertedWithCustomError(edsd, "LockNotLocked").withArgs(id("no such lock"), LockState.NONE);
    await expect(edsd.connect(admin).reclaimFor(attacker.address, lockOf(ON_BOARD), id("refund")))
      .to.be.revertedWithCustomError(edsd, "ControllerStillActive").withArgs(attacker.address);
    const supplyBefore = await edsd.totalSupply();
    await expect(edsd.connect(admin).reclaimFor(settlementAddr, lockOf(ON_BOARD), id("refund.1")))
      .to.emit(edsd, "Reclaimed").withArgs(lockOf(ON_BOARD), supplier.address, u(90000), id("refund.1"), settlementAddr)
      .and.to.emit(edsd, "Transfer").withArgs(supplier.address, "0x0000000000000000000000000000000000000000", u(90000));
    expect((await edsd.getLock(settlementAddr, lockOf(ON_BOARD))).state).to.equal(LockState.RECLAIMED);
    expect(await edsd.totalSupply()).to.equal(supplyBefore - u(90000));
    expect(await edsd.totalReclaimed()).to.equal(u(90000));
    expect(await edsd.lockedByController(settlementAddr)).to.equal(PO_TOTAL - u(90000));
    await expect(edsd.connect(admin).reclaimFor(settlementAddr, lockOf(ON_BOARD), id("refund.1")))
      .to.be.revertedWithCustomError(edsd, "LockNotLocked").withArgs(lockOf(ON_BOARD), LockState.RECLAIMED);

    // It works while the token is paused, like reclaim.
    await edsd.connect(guardian).pause();
    await edsd.connect(admin).reclaimFor(settlementAddr, lockOf(CUSTOMS), id("refund.2"));
    await edsd.connect(admin).reclaimFor(settlementAddr, lockOf(ARRIVAL_QA), id("refund.3"));
    await edsd.connect(admin).unpause();

    // Nothing is left locked, nothing became free: the supplier holds no EDSD of the order.
    expect(await edsd.lockedByController(settlementAddr)).to.equal(0n);
    expect(await edsd.totalLocked()).to.equal(0n);
    expect(await edsd.lockedOf(supplier.address)).to.equal(0n);
    expect(await edsd.balanceOf(supplier.address)).to.equal(0n);
    expect(await edsd.totalReclaimed()).to.equal(PO_TOTAL);
  });

  it("I-2: the other way out still works — the role given back to the SAME contract lets it cancel; lockedByController follows mint, release and reclaim", async function () {
    const f = await loadFixture(deployFixture);
    const { edsd, settlement, admin, operator, supplier } = f;
    const CONTROLLER_ROLE = await edsd.CONTROLLER_ROLE();
    const settlementAddr = await settlement.getAddress();
    const order = id("r2.order.back");
    expect(await edsd.lockedByController(settlementAddr)).to.equal(0n);
    await createAndFund(f, order);
    await settleWith(f, order, ON_BOARD, await evidenceFor(f, order, ON_BOARD));
    expect(await edsd.lockedByController(settlementAddr)).to.equal(PO_TOTAL - u(90000));
    expect(await edsd.totalLocked()).to.equal(await edsd.lockedByController(settlementAddr));

    await edsd.connect(admin).revokeRole(CONTROLLER_ROLE, settlementAddr);
    await edsd.connect(admin).grantRole(CONTROLLER_ROLE, settlementAddr);
    await settlement.connect(operator).cancelOrder(order, id("refund"));
    expect(await edsd.lockedByController(settlementAddr)).to.equal(0n);
    expect(await edsd.totalLocked()).to.equal(0n);
    expect(await edsd.lockedOf(supplier.address)).to.equal(0n);
  });
});
