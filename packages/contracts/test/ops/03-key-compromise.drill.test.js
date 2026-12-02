// DRILL — ops/runbooks/emergency-operator-compromise.md (operator, buyback operator, redeemer)
// and ops/runbooks/emergency-guardian-key.md, performed on the system as the deploy script builds it.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const {
  describeDrill, id, u, e18, OrderStatus, BuybackState,
  deployProduction, createAndFund, settleOk, tradeEvidence, settle, registerDevice,
} = require("./_drill");

/// A completed order (fees in the reserve: 250 EDSD), a legitimate funded order, a pending redemption.
async function running() {
  const f = await deployProduction();
  f.done = id("ops.op.done");
  f.legit = id("ops.op.legit");
  await createAndFund(f, f.done);
  for (const m of ["ON_BOARD", "CUSTOMS", "DELIVERY"]) await settleOk(f, f.done, f.purposes[m]);
  await createAndFund(f, f.legit);
  await f.edsd.connect(f.supplier).requestRedemption(u(5000), id("payout:legit"));
  f.redemptionId = await f.edsd.redemptionCount();
  return f;
}

/// The rotation of the operator key, exactly as the runbook writes it (one Safe batch).
async function rotateOperator(f, from, to) {
  for (const c of [f.settlement, f.energyApp, f.burnReserve]) {
    await c.connect(f.safe).revokeRole(await c.OPERATOR_ROLE(), from.address);
    await c.connect(f.safe).grantRole(await c.OPERATOR_ROLE(), to.address);
  }
}

describeDrill("DRILL emergency-operator-compromise", function () {
  this.timeout(600000);

  it("operator compromise: what the stolen key can do before the rotation (locked USDvf only, cancellations), the Safe rotates the key on all three contracts, the old key ends powerless and the new operator unwinds the fake order", async function () {
    const f = await loadFixture(running);
    const { settlement, edsd, energyApp, burnReserve, operator, newOperator, stranger, safe } = f;
    const supply0 = await edsd.totalSupply();

    // USDvf is closed (D-30): the stolen key cannot mint to a wallet that is not a participant.
    await expect(createAndFund(f, id("ops.op.fake0"), { supplier: stranger.address, total: u(1_000_000), operator }))
      .to.be.revertedWithCustomError(edsd, "RecipientNotParticipant").withArgs(stranger.address);
    // The attacker, with the operator key: an order of 1,000,000 EDSD to an admitted wallet it
    // controls (here: a participant the attacker has taken over), "funded".
    await edsd.connect(safe).admitParticipant(stranger.address);
    const fake = id("ops.op.fake");
    await createAndFund(f, fake, { supplier: stranger.address, total: u(1_000_000), operator });
    expect(await edsd.lockedOf(stranger.address)).to.equal(u(1_000_000));
    expect(await edsd.freeBalanceOf(stranger.address)).to.equal(0n);
    // Locked EDSD cannot move, be redeemed or be released without attestations of network-approved keys.
    await expect(edsd.connect(stranger).transfer(f.supplier.address, 1)).to.be.revertedWithCustomError(edsd, "InsufficientFreeBalance");
    await expect(edsd.connect(stranger).requestRedemption(u(1), id("x"))).to.be.revertedWithCustomError(edsd, "InsufficientFreeBalance");
    const res = await settlement.connect(stranger).settle.staticCall(fake, f.purposes.ON_BOARD, id("p"), id("f"), []);
    expect(res.settled).to.equal(false);
    // … and it can hurt a real supplier: freeze or cancel a funded order (the locked EDSD is burned).
    await settlement.connect(operator).setFrozen(f.legit, f.purposes.ON_BOARD, true, "attacker");

    // Rotation (Safe): revoke the old key and grant the new one on TradeSettlement, EnergyApplication, BurnReserve.
    await rotateOperator(f, operator, newOperator);
    for (const c of [settlement, energyApp, burnReserve]) {
      expect(await c.hasRole(await c.OPERATOR_ROLE(), operator.address)).to.equal(false);
      expect(await c.hasRole(await c.OPERATOR_ROLE(), newOperator.address)).to.equal(true);
    }
    // The old key is powerless.
    await expect(createAndFund(f, id("ops.op.fake2"), { operator })).to.be.revertedWithCustomError(settlement, "AccessControlUnauthorizedAccount");
    await expect(settlement.connect(operator).cancelOrder(f.legit, id("r"))).to.be.revertedWithCustomError(settlement, "AccessControlUnauthorizedAccount");
    await expect(registerDevice(f, "attacker", { operator })).to.be.revertedWithCustomError(energyApp, "AccessControlUnauthorizedAccount");
    await expect(burnReserve.connect(operator).openBuyback(u(200), operator.address, id("bb"))).to.be.revertedWithCustomError(burnReserve, "AccessControlUnauthorizedAccount");

    // Clean-up by the new operator: cancel the fake order (its EDSD is burned; nothing was paid in), unfreeze.
    await settlement.connect(newOperator).cancelOrder(fake, id("INC-010 no funds received"));
    expect((await settlement.getOrder(fake)).status).to.equal(OrderStatus.CANCELLED);
    expect(await edsd.lockedOf(stranger.address)).to.equal(0n);
    expect(await edsd.totalSupply()).to.equal(supply0);
    await settlement.connect(newOperator).setFrozen(f.legit, f.purposes.ON_BOARD, false, "INC-010 closed");
    await settleOk(f, f.legit, f.purposes.ON_BOARD);

    // verifyWiring on the updated address file. NOTE: it checks the listed holder, not that nobody
    // else holds the role — the explicit hasRole checks above are part of the procedure.
    const dep = structuredClone(f.accepted);
    dep.accounts.operator = newOperator.address;
    for (const n of ["TradeSettlement", "BurnReserve", "EnergyApplication"]) dep.roles[n].OPERATOR_ROLE = [newOperator.address];
    expect((await f.verify(dep)).filter((c) => !c.ok)).to.deep.equal([]);
    expect(safe.address).to.not.equal(newOperator.address);
  });

  it("buyback operator compromise: the stolen key takes at most what one period allows and does not come back; after the rotation the reserve stays shut once the buyback is overdue, until EDMA covers it (cancel with its own USDvf) or closes it at the price bound", async function () {
    const f = await loadFixture(running);
    const { burnReserve, edsd, edm, operator, newOperator, stranger, supplier } = f;
    const reserve = await burnReserve.getAddress();
    const allowance = await burnReserve.periodAllowance();
    expect(allowance).to.equal(await burnReserve.periodCap()); // nothing opened yet this period
    // The attacker can open no more than the reserve holds and periodCap allows: here the 250 EDSD of fees.
    const held = await edsd.balanceOf(reserve);
    // USDvf is closed (D-30): a desk that is not a participant cannot receive it — the attacker must
    // use an admitted desk (here the operator's own, whose key it holds).
    await expect(burnReserve.connect(operator).openBuyback(held, stranger.address, id("bb:attacker")))
      .to.be.revertedWithCustomError(edsd, "RecipientNotParticipant").withArgs(stranger.address);
    await burnReserve.connect(operator).openBuyback(held, operator.address, id("bb:attacker"));
    const bb = await burnReserve.buybackCount();
    expect(await edsd.balanceOf(reserve)).to.equal(0n);

    await rotateOperator(f, operator, newOperator);
    // … and its desk: the old desk stops receiving, the new operator's desk is admitted (routine-participants.md)
    await edsd.connect(f.safe).removeParticipant(operator.address);
    await edsd.connect(f.safe).admitParticipant(newOperator.address);
    await expect(burnReserve.connect(operator).cancelBuyback(bb, id("x"))).to.be.revertedWithCustomError(burnReserve, "AccessControlUnauthorizedAccount");

    // Fees keep arriving; after the window the attacker's buyback is overdue and blocks every open.
    const order = id("ops.op.after");
    await createAndFund(f, order, { operator: newOperator });
    for (const m of ["ON_BOARD", "CUSTOMS", "DELIVERY"]) await settleOk(f, order, f.purposes[m]);
    await time.increase(Number(await burnReserve.buybackWindow()) + 1);
    expect(await burnReserve.isOverdue(bb)).to.equal(true);
    await expect(burnReserve.connect(newOperator).openBuyback(await burnReserve.minBuybackAmount(), newOperator.address, id("bb:new")))
      .to.be.revertedWithCustomError(burnReserve, "BuybackOverdue").withArgs(bb);

    // Recovery: EDMA covers the loss — the new operator returns the buyback's EDSD from EDMA's own funds.
    await edsd.connect(supplier).transfer(newOperator.address, held); // stands in for EDMA's treasury EDSD
    await edsd.connect(newOperator).approve(reserve, held);
    await expect(burnReserve.connect(newOperator).cancelBuyback(bb, id("INC-011 covered by EDMA")))
      .to.emit(burnReserve, "BuybackCancelled").withArgs(bb, newOperator.address, held, id("INC-011 covered by EDMA"), true);
    expect((await burnReserve.getBuyback(bb)).state).to.equal(BuybackState.CANCELLED);
    expect(await burnReserve.overdueBuybacks()).to.deep.equal([]);
    // The period cap still counts the stolen buyback until it is periodLength old.
    expect(await burnReserve.withdrawnInPeriod()).to.equal(held);
    expect(edm).to.not.equal(undefined);
  });

  it("redeemer compromise: blast radius is the escrow of pending redemptions; the Safe rotates REDEEMER_ROLE and the new redeemer handles the pending one", async function () {
    const f = await loadFixture(running);
    const { edsd, redeemer, newKey, safe, supplier } = f;
    expect(await edsd.pendingRedemptions()).to.equal(u(5000));
    const R = await edsd.REDEEMER_ROLE();
    await edsd.connect(safe).revokeRole(R, redeemer.address);
    await edsd.connect(safe).grantRole(R, newKey.address);
    await expect(edsd.connect(redeemer).settleRedemption(f.redemptionId)).to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount");
    await expect(edsd.connect(redeemer).rejectRedemption(f.redemptionId, "x")).to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount");
    const before = await edsd.balanceOf(supplier.address);
    await edsd.connect(newKey).rejectRedemption(f.redemptionId, "INC-012 redeemer rotated: please request again");
    expect(await edsd.balanceOf(supplier.address)).to.equal(before + u(5000));
    expect(await edsd.pendingRedemptions()).to.equal(0n);
    const dep = structuredClone(f.accepted);
    dep.accounts.redeemer = newKey.address;
    dep.roles.EDSD.REDEEMER_ROLE = [newKey.address];
    expect((await f.verify(dep)).filter((c) => !c.ok)).to.deep.equal([]);
  });
});

describeDrill("DRILL emergency-guardian-key", function () {
  this.timeout(600000);

  it("guardian key lost or stolen: the Safe names a new guardian in the registry and moves PAUSER_ROLE on the four contracts; it unpauses whatever the old key paused; the old key can pause nothing", async function () {
    const f = await loadFixture(running);
    const { registry, gate, edsd, settlement, energyApp, burnReserve, guardian, newGuardian, safe } = f;
    // A stolen guardian key used for denial of service:
    await edsd.connect(guardian).pause();
    await gate.connect(guardian).pause();
    // Rotation (Safe)
    await registry.connect(safe).setGuardian(newGuardian.address);
    for (const c of [edsd, settlement, energyApp, burnReserve]) {
      await c.connect(safe).revokeRole(await c.PAUSER_ROLE(), guardian.address);
      await c.connect(safe).grantRole(await c.PAUSER_ROLE(), newGuardian.address);
    }
    await gate.connect(safe).unpause();
    await edsd.connect(safe).unpause();
    // Old key powerless, new key works
    await expect(gate.connect(guardian).pause()).to.be.revertedWithCustomError(gate, "NotAuthorizedToPause");
    for (const c of [edsd, settlement, energyApp, burnReserve]) {
      await expect(c.connect(guardian).pause()).to.be.revertedWithCustomError(c, "AccessControlUnauthorizedAccount");
    }
    await gate.connect(newGuardian).pause();
    await gate.connect(safe).unpause();
    const dep = structuredClone(f.accepted);
    dep.accounts.guardian = newGuardian.address;
    for (const n of ["EDSD", "TradeSettlement", "BurnReserve", "EnergyApplication"]) dep.roles[n].PAUSER_ROLE = [newGuardian.address];
    expect((await f.verify(dep)).filter((c) => !c.ok)).to.deep.equal([]);
  });
});
