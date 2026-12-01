// DRILL — ops/runbooks/emergency-retired-controller.md and ops/runbooks/emergency-admin-safe.md,
// performed on the system as the deploy script builds it (test/ops/_drill.js).
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const {
  describeDrill, id, u, ADMIN_DELAY, OrderStatus, LockState,
  deployProduction, createAndFund, settleOk, tradeEvidence,
} = require("./_drill");

async function withOpenOrder() {
  const f = await deployProduction();
  f.order = id("ops.ctl.open");
  await createAndFund(f, f.order);
  await settleOk(f, f.order, f.purposes.ON_BOARD);
  return f;
}

describeDrill("DRILL emergency-retired-controller", function () {
  this.timeout(600000);

  it("retired controller, rule followed: a settlement contract keeps CONTROLLER_ROLE until lockedByController is zero, then the Safe revokes it and removes the consumer", async function () {
    const f = await loadFixture(withOpenOrder);
    const { edsd, registry, settlement, safe, operator } = f;
    const addr = await settlement.getAddress();
    expect(await edsd.lockedByController(addr)).to.equal(u(70000));
    // Operator stops creating orders on the old contract and lets open orders finish (here: cancels the rest).
    await settlement.connect(operator).cancelOrder(f.order, id("migration: refund rest"));
    expect(await edsd.lockedByController(addr)).to.equal(0n);
    await edsd.connect(safe).revokeRole(await edsd.CONTROLLER_ROLE(), addr);
    await registry.connect(safe).setConsumer(f.TRADE_APP, addr, false);
    expect(await edsd.isRetiredController(addr)).to.equal(false); // revoked cleanly: no reclaimFor was needed
    expect(await edsd.totalLocked()).to.equal(0n);
  });

  it("retired controller, rule broken: CONTROLLER_ROLE revoked with locks open — only the Safe can unwind them with reclaimFor (the controller is retired for good), then the operator closes the order without a second burn; refunds are off-chain", async function () {
    const f = await loadFixture(withOpenOrder);
    const { edsd, settlement, safe, operator, stranger, supplier } = f;
    const addr = await settlement.getAddress();
    const CONTROLLER = await edsd.CONTROLLER_ROLE();
    await edsd.connect(safe).revokeRole(CONTROLLER, addr); // the mistake
    // Stranded: the old contract can neither release nor reclaim, and nobody but the Safe can reach the locks.
    await expect(settlement.connect(operator).cancelOrder(f.order, id("r"))).to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount");
    const lockIds = [];
    for (const m of [f.purposes.CUSTOMS, f.purposes.DELIVERY]) lockIds.push(await settlement.subjectOf(f.order, m));
    await expect(edsd.connect(stranger).reclaimFor(addr, lockIds[0], id("x"))).to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount");
    // Procedure: reclaimFor every LOCKED lock of the controller (from LockedMint events, filtered by controller).
    const minted = await edsd.queryFilter(edsd.filters.LockedMint(null, null, null, null, addr));
    let first = true;
    for (const ev of minted) {
      if ((await edsd.getLock(addr, ev.args.lockId)).state !== BigInt(LockState.LOCKED)) continue;
      const tx = edsd.connect(safe).reclaimFor(addr, ev.args.lockId, id(`refund:INC-020:${ev.args.lockId}`));
      if (first) await expect(tx).to.emit(edsd, "ControllerRetiredForGood").withArgs(addr);
      else await tx;
      first = false;
    }
    expect(await edsd.lockedByController(addr)).to.equal(0n);
    expect(await edsd.isRetiredController(addr)).to.equal(true);
    await expect(edsd.connect(safe).grantRole(CONTROLLER, addr)).to.be.revertedWithCustomError(edsd, "ControllerRetired");
    // settle is refused cleanly; the operator closes the order (no second burn).
    const ev = await tradeEvidence(f, f.order, f.purposes.CUSTOMS);
    const r = await settlement.connect(stranger).settle.staticCall(f.order, f.purposes.CUSTOMS, ev.claim.povHash, ev.claim.factHash, ev.attestations);
    expect(r.settled).to.equal(false);
    await expect(settlement.connect(operator).cancelOrder(f.order, id("refund:INC-020"))).to.not.emit(edsd, "Reclaimed");
    expect((await settlement.getOrder(f.order)).status).to.equal(OrderStatus.CANCELLED);
    expect(await edsd.lockedOf(supplier.address)).to.equal(0n);
    // verifyWiring now fails on purpose: TradeSettlement no longer holds CONTROLLER_ROLE.
    const v = await f.verify();
    expect(v.some((c) => !c.ok && /CONTROLLER_ROLE/.test(c.label))).to.equal(true);
  });
});

describeDrill("DRILL emergency-admin-safe", function () {
  this.timeout(600000);

  it("admin Safe rotation (signer lost or compromised): the old Safe starts the eight hand-overs, the new Safe accepts after the delay (not before), the old Safe ends powerless and verifyWiring passes on the updated file", async function () {
    const f = await loadFixture(withOpenOrder);
    const { registry, edsd, feeRouter, settlement, burnReserve, energyApp, safe, safe2 } = f;
    const five = [edsd, feeRouter, settlement, burnReserve, energyApp];
    for (const c of five) await c.connect(safe).beginDefaultAdminTransfer(safe2.address);
    await registry.connect(safe).transferNetworkAdmin(safe2.address);
    await registry.connect(safe).transferApplication(f.TRADE_APP, safe2.address);
    await registry.connect(safe).transferApplication(f.ENERGY_APP, safe2.address);
    // Before the delay the default-admin transfers are refused; registry hand-overs have no delay.
    await expect(edsd.connect(safe2).acceptDefaultAdminTransfer()).to.be.revertedWithCustomError(edsd, "AccessControlEnforcedDefaultAdminDelay");
    const [pending, schedule] = await edsd.pendingDefaultAdmin();
    expect(pending).to.equal(safe2.address);
    await time.increaseTo(Number(schedule) + 1);
    for (const c of five) await c.connect(safe2).acceptDefaultAdminTransfer();
    await registry.connect(safe2).acceptNetworkAdmin();
    await registry.connect(safe2).acceptApplication(f.TRADE_APP);
    await registry.connect(safe2).acceptApplication(f.ENERGY_APP);
    // The old Safe can do nothing.
    for (const c of five) {
      expect(await c.defaultAdmin()).to.equal(safe2.address);
      await expect(c.connect(safe).grantRole(await c.DEFAULT_ADMIN_ROLE(), safe.address)).to.be.reverted;
    }
    await expect(edsd.connect(safe).grantRole(await edsd.CONTROLLER_ROLE(), safe.address)).to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount");
    await expect(registry.connect(safe).setGuardian(safe.address)).to.be.revertedWithCustomError(registry, "NotNetworkAdmin");
    await expect(registry.connect(safe).admitAttestor(f.TRADE_APP, safe.address, id("o"), [id("r")])).to.be.revertedWithCustomError(registry, "NotApplicationOwner");
    const dep = structuredClone(f.accepted);
    Object.assign(dep.accounts, { admin: safe2.address, applicationOwner: safe2.address });
    for (const g of Object.values(dep.roles)) g.DEFAULT_ADMIN_ROLE = [safe2.address];
    const v = await f.verify(dep);
    expect(v.filter((c) => !c.ok)).to.deep.equal([]);
    expect(v.pendingHandovers).to.deep.equal([]);
  });

  it("admin Safe compromised beyond its threshold: the holder of the old Safe can cancel a pending hand-over at any time — the rotation is a race the contracts cannot settle; a pause cannot be lifted by anyone else", async function () {
    const f = await loadFixture(withOpenOrder);
    const { edsd, safe, safe2, guardian } = f;
    await edsd.connect(safe).beginDefaultAdminTransfer(safe2.address);
    await edsd.connect(safe).cancelDefaultAdminTransfer(); // what an attacker holding the Safe can do
    await time.increase(ADMIN_DELAY + 1);
    await expect(edsd.connect(safe2).acceptDefaultAdminTransfer()).to.be.revertedWithCustomError(edsd, "AccessControlInvalidDefaultAdmin");
    // The guardian can still stop the token; only the (compromised) admin could restart it.
    await edsd.connect(guardian).pause();
    expect(await edsd.paused()).to.equal(true);
    // The admin delay itself is bounded (30 days) and cannot be renounced.
    await expect(edsd.connect(safe).renounceRole(await edsd.DEFAULT_ADMIN_ROLE(), safe.address)).to.be.reverted;
  });

  it("deployer key after launch: it holds no role, is no admin, owns no application, is not the guardian — and verifyWiring says so", async function () {
    const f = await loadFixture(withOpenOrder);
    const { deployer, edsd, settlement, burnReserve, energyApp, feeRouter, registry } = f;
    const v = await f.verify();
    const deployerChecks = v.filter((c) => /the deployer/.test(c.label));
    expect(deployerChecks.length).to.be.greaterThan(10);
    expect(deployerChecks.every((c) => c.ok)).to.equal(true);
    for (const c of [edsd, settlement, burnReserve, energyApp, feeRouter]) {
      expect(await c.hasRole(await c.DEFAULT_ADMIN_ROLE(), deployer.address)).to.equal(false);
    }
    expect(await registry.networkAdmin()).to.not.equal(deployer.address);
    expect(await registry.guardian()).to.not.equal(deployer.address);
    // Its only residues are the used-up, immutable admins of the energy ledger and certificate.
    expect(await f.energyLedger.admin()).to.equal(deployer.address);
    await expect(f.energyLedger.connect(deployer).setApplication(deployer.address)).to.be.reverted;
    await expect(f.energyCertificate.connect(deployer).setApplication(deployer.address)).to.be.reverted;
    expect(ethers.isAddress(deployer.address)).to.equal(true);
  });
});
