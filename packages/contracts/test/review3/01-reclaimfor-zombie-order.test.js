// Round 3 of the internal adversarial review — finding 01 (reclaimFor leaves a "zombie" order),
// as a regression test: the review's proof of concept (review-poc/round3/01) replayed.
// Fix (a): TradeSettlement reads the lock state from EDSD; a lock EDSD already reports
//          RECLAIMED is not burned again on cancel (the milestone is still marked CANCELLED and
//          the usual event is emitted), and `settle` rejects such a milestone cleanly
//          (FAIL_PENDING_FUNDS, "E_LOCK_RECLAIMED") without asking the gate.
// Fix (b): the first `reclaimFor` on a controller retires it for good; CONTROLLER_ROLE can never
//          be granted to it again (`ControllerRetired`).
const { expect } = require("chai");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const {
  id, u, LockState, OrderStatus, MilestoneStatus, Outcome, ON_BOARD, CUSTOMS, ARRIVAL_QA, PO_TOTAL,
  deployFixture, createAndFund, evidenceFor, settleWith, settleResult, subjectOf,
} = require("../helpers/fixture");

describe("ROUND 3 regression — reclaimFor can no longer leave a zombie order", function () {
  it("01(b): the PoC's sequence fails — after reclaimFor the same contract can never get CONTROLLER_ROLE back (ControllerRetired); isRetiredController; ControllerRetiredForGood emitted once; other roles and other controllers unaffected", async function () {
    const f = await loadFixture(deployFixture);
    const { edsd, settlement, admin, attacker } = f;
    const CONTROLLER_ROLE = await edsd.CONTROLLER_ROLE();
    const PAUSER_ROLE = await edsd.PAUSER_ROLE();
    const settlementAddr = await settlement.getAddress();
    const order = id("r3.order.zombie");
    await createAndFund(f, order);
    const lock = (mid) => subjectOf(order, mid);

    expect(await edsd.isRetiredController(settlementAddr)).to.equal(false);
    await edsd.connect(admin).revokeRole(CONTROLLER_ROLE, settlementAddr);
    // Revoking alone does not retire: the role can still come back (the documented other way out).
    expect(await edsd.isRetiredController(settlementAddr)).to.equal(false);
    await expect(edsd.connect(admin).reclaimFor(settlementAddr, lock(ON_BOARD), id("refund.incident")))
      .to.emit(edsd, "ControllerRetiredForGood").withArgs(settlementAddr);
    expect(await edsd.isRetiredController(settlementAddr)).to.equal(true);

    // The PoC's third step now fails.
    await expect(edsd.connect(admin).grantRole(CONTROLLER_ROLE, settlementAddr))
      .to.be.revertedWithCustomError(edsd, "ControllerRetired").withArgs(settlementAddr);
    expect(await edsd.hasRole(CONTROLLER_ROLE, settlementAddr)).to.equal(false);

    // A second reclaimFor does not emit the retirement again.
    await expect(edsd.connect(admin).reclaimFor(settlementAddr, lock(CUSTOMS), id("refund.2")))
      .to.not.emit(edsd, "ControllerRetiredForGood");
    // Other roles can still be granted to that address; other controllers are unaffected.
    await edsd.connect(admin).grantRole(PAUSER_ROLE, settlementAddr);
    await edsd.connect(admin).grantRole(CONTROLLER_ROLE, attacker.address);
    expect(await edsd.isRetiredController(attacker.address)).to.equal(false);
    await expect(edsd.connect(admin).grantRole(CONTROLLER_ROLE, settlementAddr))
      .to.be.revertedWithCustomError(edsd, "ControllerRetired");
  });

  it("01(a): a milestone whose lock was burned by reclaimFor is cancelled without a second burn, settle rejects it cleanly (gate not asked), and the whole order can be closed; lockedByController stays exact", async function () {
    const f = await loadFixture(deployFixture);
    const { edsd, settlement, gate, ledger, admin, operator, supplier } = f;
    const CONTROLLER_ROLE = await edsd.CONTROLLER_ROLE();
    const settlementAddr = await settlement.getAddress();
    const order = id("r3.order.zombie.a");
    await createAndFund(f, order);
    const lock = (mid) => subjectOf(order, mid);

    await edsd.connect(admin).revokeRole(CONTROLLER_ROLE, settlementAddr);
    await edsd.connect(admin).reclaimFor(settlementAddr, lock(ON_BOARD), id("refund.incident"));
    expect(await edsd.lockedByController(settlementAddr)).to.equal(PO_TOTAL - u(90000));
    expect(await edsd.totalReclaimed()).to.equal(u(90000));

    // settle: genuine evidence is rejected cleanly, no record is written, no fact is spent.
    const ev = await evidenceFor(f, order, ON_BOARD);
    const r = await settleResult(f, order, ON_BOARD, ev);
    expect(r.settled).to.equal(false);
    expect(r.outcome).to.equal(Outcome.FAIL_PENDING_FUNDS);
    const records = await gate.recordCount();
    const claims = await ledger.claimCount();
    await expect(settleWith(f, order, ON_BOARD, ev))
      .to.emit(settlement, "SettlementRejected").withArgs(order, ON_BOARD, Outcome.FAIL_PENDING_FUNDS, "E_LOCK_RECLAIMED")
      .and.to.not.emit(gate, "ClaimPassed");
    await expect(settleWith(f, order, ON_BOARD, ev)).to.not.emit(gate, "ClaimFailed");
    expect(await gate.recordCount()).to.equal(records);
    expect(await ledger.claimCount()).to.equal(claims);
    expect((await settlement.getMilestone(order, ON_BOARD)).status).to.equal(MilestoneStatus.PENDING);

    // cancelMilestone works even though the contract no longer holds CONTROLLER_ROLE: nothing to burn.
    const supplyBefore = await edsd.totalSupply();
    await expect(settlement.connect(operator).cancelMilestone(order, ON_BOARD, id("refund.ms")))
      .to.emit(settlement, "MilestoneCancelled").withArgs(order, ON_BOARD, u(90000), id("refund.ms"))
      .and.to.not.emit(edsd, "Reclaimed");
    expect(await edsd.totalSupply()).to.equal(supplyBefore);
    expect(await edsd.totalReclaimed()).to.equal(u(90000));
    expect((await settlement.getMilestone(order, ON_BOARD)).status).to.equal(MilestoneStatus.CANCELLED);
    expect((await settlement.getOrder(order)).openCount).to.equal(2n);
    // A cancelled milestone: settle now reverts as for any cancelled milestone (caller error).
    await expect(settleWith(f, order, ON_BOARD, ev)).to.be.revertedWithCustomError(settlement, "MilestoneNotPending");

    // The two live locks: cancelOrder cannot burn them without the role (that is EDSD's rule) …
    await expect(settlement.connect(operator).cancelOrder(order, id("refund")))
      .to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount");
    // … the admin unwinds them with reclaimFor, and then the order closes.
    await edsd.connect(admin).reclaimFor(settlementAddr, lock(CUSTOMS), id("refund.2"));
    await edsd.connect(admin).reclaimFor(settlementAddr, lock(ARRIVAL_QA), id("refund.3"));
    expect(await edsd.lockedByController(settlementAddr)).to.equal(0n);
    expect(await edsd.totalLocked()).to.equal(0n);
    const tx = settlement.connect(operator).cancelOrder(order, id("refund.order"));
    await expect(tx).to.emit(settlement, "MilestoneCancelled").withArgs(order, CUSTOMS, u(120000), id("refund.order"));
    await expect(tx).to.emit(settlement, "MilestoneCancelled").withArgs(order, ARRIVAL_QA, u(90000), id("refund.order"));
    await expect(tx).to.emit(settlement, "OrderCancelled").withArgs(order, id("refund.order"));
    await expect(tx).to.not.emit(edsd, "Reclaimed");
    const o = await settlement.getOrder(order);
    expect(o.status).to.equal(OrderStatus.CANCELLED);
    expect(o.openCount).to.equal(0n);
    expect(await edsd.totalReclaimed()).to.equal(PO_TOTAL);
    expect(await edsd.lockedOf(supplier.address)).to.equal(0n);
    expect(await edsd.balanceOf(supplier.address)).to.equal(0n);
    for (const mid of [ON_BOARD, CUSTOMS, ARRIVAL_QA]) {
      expect((await edsd.getLock(settlementAddr, lock(mid))).state).to.equal(LockState.RECLAIMED);
    }
  });

  it("01(a): cancelMilestone of the last open milestone after reclaimFor completes the order (one milestone settled before the incident)", async function () {
    const f = await loadFixture(deployFixture);
    const { edsd, settlement, admin, operator } = f;
    const CONTROLLER_ROLE = await edsd.CONTROLLER_ROLE();
    const settlementAddr = await settlement.getAddress();
    const order = id("r3.order.zombie.c");
    await createAndFund(f, order);
    await settleWith(f, order, ON_BOARD, await evidenceFor(f, order, ON_BOARD));

    await edsd.connect(admin).revokeRole(CONTROLLER_ROLE, settlementAddr);
    for (const mid of [CUSTOMS, ARRIVAL_QA]) {
      await edsd.connect(admin).reclaimFor(settlementAddr, subjectOf(order, mid), id("refund." + mid));
    }
    expect(await edsd.lockedByController(settlementAddr)).to.equal(0n);
    await settlement.connect(operator).cancelMilestone(order, CUSTOMS, id("r1"));
    await expect(settlement.connect(operator).cancelMilestone(order, ARRIVAL_QA, id("r2")))
      .to.emit(settlement, "OrderCompleted").withArgs(order);
    expect((await settlement.getOrder(order)).status).to.equal(OrderStatus.COMPLETED);
  });
});
