// DRILL — ops/runbooks/emergency-pause.md, performed step by step on the system as the deploy
// script builds it (test/ops/_drill.js); the L1EDSD part on the bridge fixture of test/bridge.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const {
  describeDrill, id, u, e18, OrderStatus, MilestoneStatus, BuybackState,
  deployProduction, createAndFund, tradeEvidence, settle, settleOk, relayAll, registerDevice, submitWindow,
} = require("./_drill");
const { deployBridgeFixture } = require("../bridge/_fixture");

/// A system in use: a completed order (fees in the reserve), a funded order waiting, a pending
/// redemption, an open buyback, a CLE certificate, an exported record.
async function inUse() {
  const f = await deployProduction();
  const { edsd, burnReserve, energyApp, energyCertificate, exporter, edm } = f;
  f.done = id("ops.pause.done");
  f.open = id("ops.pause.open");
  await createAndFund(f, f.done);
  for (const m of ["ON_BOARD", "CUSTOMS", "DELIVERY"]) await settleOk(f, f.done, f.purposes[m]);
  await createAndFund(f, f.open);
  f.record = (await f.settlement.getMilestone(f.done, f.purposes.ON_BOARD)).recordId;
  await exporter.connect(f.stranger).exportRecord(f.record, await exporter.MIN_RECORD_GAS_LIMIT());
  await relayAll(f);
  // a pending redemption
  await edsd.connect(f.supplier).requestRedemption(u(1000), id("payout:ops"));
  f.redemptionId = await edsd.redemptionCount();
  // an open buyback (reserve holds 250 EDSD of fees; the smallest buyback is 156.25)
  f.buyback = 1n;
  await burnReserve.connect(f.operator).openBuyback(u(200), f.operator.address, id("bb:ops"));
  await edm.connect(f.deployer).mint(f.operator.address, e18(1000)); // the deployer plays the EDM bridge of the mock
  // a CLE certificate
  f.device = await registerDevice(f, "ops-pause");
  const now = await time.latest();
  await submitWindow(f, f.device, now - 5 * 3600, now - 3600, 1000n);
  await energyApp.connect(f.producer).mintCLE(1, ethers.ZeroHash);
  f.tokenId = 1n;
  expect(await energyCertificate.ownerOf(f.tokenId)).to.equal(f.producer.address);
  return f;
}

describeDrill("DRILL emergency-pause", function () {
  this.timeout(600000);

  it("pause everything: the guardian pauses the EDSD contract, the gate, TradeSettlement, EnergyApplication and BurnReserve in that order; the unwinding paths keep working; the guardian cannot unpause; the Safe unpauses in the stated order and everything works again", async function () {
    const f = await loadFixture(inUse);
    const { guardian, safe, operator, supplier, stranger, redeemer, producer } = f;
    const { edsd, gate, settlement, energyApp, burnReserve, exporter, energyCertificate, edm, mirror } = f;

    // ── The pause sequence (guardian key) ──
    await expect(edsd.connect(guardian).pause()).to.emit(edsd, "Paused");
    await expect(gate.connect(guardian).pause()).to.emit(gate, "Paused");
    await expect(settlement.connect(guardian).pause()).to.emit(settlement, "Paused");
    await expect(energyApp.connect(guardian).pause()).to.emit(energyApp, "Paused");
    await expect(burnReserve.connect(guardian).pause()).to.emit(burnReserve, "Paused");
    for (const c of [edsd, gate, settlement, energyApp, burnReserve]) expect(await c.paused()).to.equal(true);
    // a second pause reverts (already paused): nothing to do twice
    await expect(edsd.connect(guardian).pause()).to.be.revertedWithCustomError(edsd, "EnforcedPause");

    // ── What users see (all reverts) ──
    await expect(edsd.connect(supplier).transfer(stranger.address, 1)).to.be.revertedWithCustomError(edsd, "EnforcedPause");
    await expect(edsd.connect(supplier).requestRedemption(u(1), id("p"))).to.be.revertedWithCustomError(edsd, "EnforcedPause");
    await expect(edsd.connect(redeemer).settleRedemption(f.redemptionId)).to.be.revertedWithCustomError(edsd, "EnforcedPause");
    const ev = await tradeEvidence(f, f.open, f.purposes.ON_BOARD);
    await expect(settle(f, f.open, f.purposes.ON_BOARD, ev)).to.be.revertedWithCustomError(settlement, "EnforcedPause");
    await expect(settlement.connect(operator).createOrder(id("x"), supplier.address, id("c"), u(1), [
      { milestoneId: id("m"), weightBps: 10000, schemaId: f.schemas.DELIVERY },
    ])).to.be.revertedWithCustomError(settlement, "EnforcedPause");
    const now = await time.latest();
    await expect(submitWindow(f, f.device, now - 9 * 3600, now - 8 * 3600, 100n)).to.be.revertedWithCustomError(energyApp, "EnforcedPause");
    await expect(energyApp.connect(producer).mintCLE(1, ethers.ZeroHash)).to.be.revertedWithCustomError(energyApp, "EnforcedPause");
    await expect(burnReserve.connect(operator).openBuyback(u(200), operator.address, id("bb2"))).to.be.revertedWithCustomError(burnReserve, "EnforcedPause");

    // ── What keeps working ──
    // record revocation and its export to L1
    await gate.connect(safe).revoke(f.record, "drill: revoke while paused");
    await exporter.connect(stranger).exportStatus(f.record, await exporter.MIN_STATUS_GAS_LIMIT());
    await relayAll(f);
    expect(await mirror.storedStatusOf(f.record)).to.equal(2);
    // the redeemer can reject (escrow back to the holder)
    await expect(edsd.connect(redeemer).rejectRedemption(f.redemptionId, "paused: payout on hold"))
      .to.emit(edsd, "RedemptionRejected");
    // the operator can freeze and cancel: the locked EDSD is burned, refund off-chain
    await settlement.connect(operator).setFrozen(f.open, f.purposes.CUSTOMS, true, "incident");
    await settlement.connect(operator).cancelMilestone(f.open, f.purposes.ON_BOARD, id("refund:ops:1"));
    expect((await settlement.getMilestone(f.open, f.purposes.ON_BOARD)).status).to.equal(MilestoneStatus.CANCELLED);
    // buybacks: close works (moves EDM only), cancel does not (it moves EDSD)
    await edm.connect(operator).approve(await burnReserve.getAddress(), e18(400));
    await expect(burnReserve.connect(operator).cancelBuyback(f.buyback, id("cancel"))).to.be.reverted;
    await burnReserve.connect(operator).closeBuyback(f.buyback, e18(400), id("purchase:ops"));
    expect((await burnReserve.getBuyback(f.buyback)).state).to.equal(BuybackState.CLOSED);
    // certificates still transfer (EnergyCertificate has no pause); devices can still be configured
    await energyCertificate.connect(producer).transferFrom(producer.address, stranger.address, f.tokenId);
    await energyApp.connect(operator).setDeviceMaxPower(f.device, 2_000_000n);
    // views
    expect(await edsd.balanceOf(supplier.address)).to.be.gt(0n);

    // ── The guardian cannot restart anything ──
    for (const c of [edsd, settlement, energyApp, burnReserve]) {
      await expect(c.connect(guardian).unpause()).to.be.revertedWithCustomError(c, "AccessControlUnauthorizedAccount");
    }
    await expect(gate.connect(guardian).unpause()).to.be.revertedWithCustomError(gate, "NotNetworkAdmin");

    // ── Unpause (the Safe): gate, EnergyApplication, TradeSettlement, BurnReserve, EDSD last ──
    await gate.connect(safe).unpause();
    await energyApp.connect(safe).unpause();
    await settlement.connect(safe).unpause();
    await burnReserve.connect(safe).unpause();
    await edsd.connect(safe).unpause();
    for (const c of [edsd, gate, settlement, energyApp, burnReserve]) expect(await c.paused()).to.equal(false);

    // ── Everything works again ──
    await settlement.connect(operator).setFrozen(f.open, f.purposes.CUSTOMS, false, "incident closed");
    await settleOk(f, f.open, f.purposes.CUSTOMS);
    expect((await settlement.getMilestone(f.open, f.purposes.CUSTOMS)).status).to.equal(MilestoneStatus.SETTLED);
    await edsd.connect(supplier).transfer(f.treasury.address, u(1)); // to a participant (USDvf is closed, D-30)
    expect((await settlement.getOrder(f.open)).status).to.equal(OrderStatus.FUNDED);
    const v = await f.verify();
    expect(v.filter((c) => !c.ok)).to.deep.equal([]);
  });

  it("pause one contract: TradeSettlement alone stops create, fund and settle; USDvf transfers and redemption keep working", async function () {
    const f = await loadFixture(inUse);
    const { guardian, safe, supplier, stranger, settlement, edsd } = f;
    await settlement.connect(guardian).pause();
    const ev = await tradeEvidence(f, f.open, f.purposes.ON_BOARD);
    await expect(settle(f, f.open, f.purposes.ON_BOARD, ev)).to.be.revertedWithCustomError(settlement, "EnforcedPause");
    await edsd.connect(supplier).transfer(f.treasury.address, u(1)); // to a participant (USDvf is closed, D-30)
    await expect(edsd.connect(supplier).transfer(stranger.address, u(1))).to.be.revertedWithCustomError(edsd, "RecipientNotParticipant").withArgs(stranger.address);
    await edsd.connect(supplier).requestRedemption(u(1), id("payout:2"));
    await settlement.connect(safe).unpause();
    await settle(f, f.open, f.purposes.ON_BOARD, ev);
  });

  it("pause the gate alone: every verification stops (settle and meter windows revert GatePaused); mintCLE, revoke and exports keep working", async function () {
    const f = await loadFixture(inUse);
    const { guardian, safe, gate, energyApp, settlement } = f;
    await gate.connect(guardian).pause();
    const ev = await tradeEvidence(f, f.open, f.purposes.ON_BOARD);
    await expect(settle(f, f.open, f.purposes.ON_BOARD, ev)).to.be.revertedWithCustomError(gate, "GatePaused");
    const now = await time.latest();
    await expect(submitWindow(f, f.device, now - 9 * 3600, now - 8 * 3600, 100n)).to.be.revertedWithCustomError(gate, "GatePaused");
    // 10 ETT units are left after the certificate of the fixture: not enough for another CLE (100), so only check the path is not the gate
    await expect(energyApp.connect(f.producer).mintCLE(1, ethers.ZeroHash)).to.not.be.revertedWithCustomError(gate, "GatePaused");
    await gate.connect(safe).revoke(f.record, "drill");
    await gate.connect(safe).unpause();
    await settle(f, f.open, f.purposes.ON_BOARD, ev);
    expect((await settlement.getMilestone(f.open, f.purposes.ON_BOARD)).status).to.equal(MilestoneStatus.SETTLED);
  });

  it("L1EDSD pause on Ethereum: the L1 guardian pauses, a withdrawal finalized meanwhile fails and is kept, the L1 admin unpauses, anyone replays it and the supply equals the escrow", async function () {
    const b = await loadFixture(deployBridgeFixture);
    await b.mintFree(b.alice, u(1000));
    const index = await b.edsdOut(b.alice, u(400));
    await b.l1Edsd.connect(b.guardian).pause();
    await expect(b.relayToL1(index)).to.emit(b.l1Messenger, "FailedRelayedMessage").withArgs(index);
    expect(await b.l1Messenger.failedMessages(index)).to.equal(true);
    expect(await b.l1Edsd.totalSupply()).to.equal(0n);
    await expect(b.l1Edsd.connect(b.guardian).unpause()).to.be.revertedWithCustomError(b.l1Edsd, "AccessControlUnauthorizedAccount");
    await b.l1Edsd.connect(b.admin).unpause();
    await expect(b.relayToL1(index, b.stranger)).to.emit(b.l1Messenger, "RelayedMessage").withArgs(index);
    expect(await b.l1Edsd.balanceOf(b.alice.address)).to.equal(u(400));
    expect(await b.l1Edsd.totalSupply()).to.equal(await b.l2Bridge.deposits(b.addr.edsd, b.addr.l1Edsd));
  });
});
