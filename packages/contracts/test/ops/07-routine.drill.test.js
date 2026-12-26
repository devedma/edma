// DRILL — the routine runbooks (ops/runbooks/routine-*.md), each performed as written on the
// system as the deploy script builds it (test/ops/_drill.js).
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const {
  describeDrill, id, u, e18, Outcome, OrderStatus, BuybackState,
  deployProduction, createAndFund, tradeEvidence, settle, settleOk, registerDevice, submitWindow, signAttestation, milestonesOf,
} = require("./_drill");

async function base() {
  return deployProduction();
}

describeDrill("DRILL routine procedures", function () {
  this.timeout(600000);

  it("routine admit attestor: the application admits the key with its organisation and role, the network approves it for the shared fact type; nothing it signed before its admission counts", async function () {
    const f = await loadFixture(base);
    const { registry, settlement, safe, newKey, stranger } = f;
    const order = id("ops.routine.att");
    await createAndFund(f, order);
    const before = await time.latest();
    const early = await tradeEvidence(f, order, f.purposes.CUSTOMS, { signers: [[newKey, f.roles.CUSTOMS]], issuedAt: before });
    await time.increase(10);
    await registry.connect(safe).admitAttestor(f.TRADE_APP, newKey.address, id("org:new-customs-broker"), [f.roles.CUSTOMS]);
    // admitted but not yet network-approved: refused
    let r = await settlement.connect(stranger).settle.staticCall(order, f.purposes.CUSTOMS, early.claim.povHash, early.claim.factHash, early.attestations);
    expect(r.outcome).to.equal(Outcome.FAIL_SIG);
    await registry.connect(safe).setFactTypeAttestor(f.BOL, newKey.address, true);
    expect(await registry.isFactTypeAttestor(f.BOL, newKey.address)).to.equal(true);
    expect(await registry.isAttestorActive(f.TRADE_APP, newKey.address)).to.equal(true);
    r = await settlement.connect(stranger).settle.staticCall(order, f.purposes.CUSTOMS, early.claim.povHash, early.claim.factHash, early.attestations);
    expect(r.outcome).to.equal(Outcome.FAIL_STALE); // signed before admission and approval
    const ok = await tradeEvidence(f, order, f.purposes.CUSTOMS, { signers: [[newKey, f.roles.CUSTOMS]] });
    await settle(f, order, f.purposes.CUSTOMS, ok);
    expect((await settlement.getMilestone(order, f.purposes.CUSTOMS)).status).to.equal(2n);
  });

  it("routine register schema: a schema is immutable — a new version gets a new id; the old one is deactivated for new orders, and a pending milestone on it can then only be cancelled", async function () {
    const f = await loadFixture(base);
    const { registry, settlement, safe, operator, stranger } = f;
    const pending = id("ops.routine.schema");
    await createAndFund(f, pending);
    const V2 = id("TRADE_CUSTOMS_V2");
    const schema = { requiredRoles: [f.roles.CUSTOMS], minAttestations: 1, maxAgeSeconds: 7200, factType: f.BOL, purpose: f.purposes.CUSTOMS, globalFact: true, active: true };
    await registry.connect(safe).setSchema(f.TRADE_APP, V2, schema);
    await expect(registry.connect(safe).setSchema(f.TRADE_APP, V2, schema)).to.be.revertedWithCustomError(registry, "SchemaExists");
    await expect(registry.connect(safe).setSchema(f.TRADE_APP, id("LOCAL_V1"), { ...schema, purpose: id("UNREGISTERED") }))
      .to.be.revertedWithCustomError(registry, "SchemaPurposeNotRegistered");
    await registry.connect(safe).deactivateSchema(f.TRADE_APP, f.schemas.CUSTOMS);
    await expect(settlement.connect(operator).createOrder(id("o"), f.supplier.address, id("c"), u(10), [
      { milestoneId: f.purposes.CUSTOMS, weightBps: 10000, schemaId: f.schemas.CUSTOMS },
    ])).to.be.revertedWithCustomError(settlement, "SchemaNotActive");
    await settlement.connect(operator).createOrder(id("o2"), f.supplier.address, id("c"), u(10), [
      { milestoneId: f.purposes.CUSTOMS, weightBps: 10000, schemaId: V2 },
    ]);
    // the funded order still names the old schema: its milestone can no longer pass
    const ev = await tradeEvidence(f, pending, f.purposes.CUSTOMS);
    const r = await settlement.connect(stranger).settle.staticCall(pending, f.purposes.CUSTOMS, ev.claim.povHash, ev.claim.factHash, ev.attestations);
    expect(r.outcome).to.equal(Outcome.FAIL_INCOMPLETE);
    await settlement.connect(operator).cancelMilestone(pending, f.purposes.CUSTOMS, id("refund:schema-retired"));
  });

  it("routine change fee terms: a change applies to orders funded afterwards; a funded order keeps the terms fixed at funding", async function () {
    const f = await loadFixture(base);
    const { feeRouter, settlement, safe } = f;
    const code = await feeRouter.FEE_MILESTONE();
    const old = id("ops.fee.old");
    await createAndFund(f, old);
    await feeRouter.connect(safe).setGlobalFee(code, 60, 150);
    expect((await feeRouter.feeTerms(ethers.ZeroHash, code)).rateBps).to.equal(60n);
    const neu = id("ops.fee.new");
    await createAndFund(f, neu);
    expect((await settlement.feeTermsOf(old)).rateBps).to.equal(50n);
    expect((await settlement.feeTermsOf(neu)).rateBps).to.equal(60n);
    await expect(feeRouter.connect(safe).setGlobalFee(code, 1001, 150)).to.be.revertedWithCustomError(feeRouter, "RateTooHigh");
    await expect(feeRouter.connect(safe).setGlobalFee(code, 50, 0)).to.be.revertedWithCustomError(feeRouter, "InvalidCumulativeCap");
  });

  it("routine create, fund, cancel an order: create and fund by the operator, settle by anyone with attestations; a cancelled milestone's USDvf is burned", async function () {
    const f = await loadFixture(base);
    const { settlement, edsd, operator } = f;
    const order = id("ops.routine.order");
    await createAndFund(f, order);
    expect((await settlement.getOrder(order)).status).to.equal(OrderStatus.FUNDED);
    await settleOk(f, order, f.purposes.ON_BOARD);
    const locked = await edsd.lockedOf(f.supplier.address);
    await settlement.connect(operator).cancelMilestone(order, f.purposes.DELIVERY, id("refund:routine"));
    expect(await edsd.lockedOf(f.supplier.address)).to.equal(locked - u(30000));
  });

  it("routine serial format: the admin sets a registry's format BEFORE its first serial; after the first serial it is locked", async function () {
    const f = await loadFixture(base);
    const { energyApp, energyCertificate, safe, producer, stranger } = f;
    const reg = f.deployment.energy.registries["I-REC"];
    await energyApp.connect(safe).setRegistryFormat(reg, 3);
    const dev = await registerDevice(f, "serial");
    const now = await time.latest();
    await submitWindow(f, dev, now - 5 * 3600, now - 3600, 1000n);
    await energyApp.connect(producer).mintCLE(1, ethers.ZeroHash);
    const tokenId = 1n;
    const serial = "AB-12-345";
    const claim = {
      appId: f.ENERGY_APP, subject: await energyApp.bindSubjectOf(tokenId, reg, serial, ethers.ZeroHash),
      schemaId: f.energySchemas.CLE_BIND, povHash: id("bind"), factHash: await energyApp.bindFactOf(reg, serial),
    };
    const t = await time.latest();
    const att = await signAttestation(f.registrySigner, f.gate, claim, f.energyRoles.REGISTRY, t, t + 3600);
    await expect(energyApp.connect(stranger).bindSerial(tokenId, reg, "AB-12345", id("bind"), [att]))
      .to.be.revertedWithCustomError(energyApp, "SerialFormatMismatch");
    await energyApp.connect(stranger).bindSerial(tokenId, reg, serial, id("bind"), [att]);
    expect(await energyCertificate.serialUsed(reg, serial)).to.equal(true);
    expect(await energyApp.registrySerialsUsed(reg)).to.equal(1n);
    await expect(energyApp.connect(safe).setRegistryFormat(reg, 0)).to.be.revertedWithCustomError(energyApp, "RegistryFormatLocked");
  });

  it("routine device registration, retirement and hand-over: retire the old device, register its successor with replaces; nothing after validUntil is minted on the old id", async function () {
    const f = await loadFixture(base);
    const { energyApp, operator } = f;
    const old = await registerDevice(f, "handover");
    const now = await time.latest();
    await submitWindow(f, old, now - 5 * 3600, now - 3600, 1000n);
    const cut = now - 1800;
    await energyApp.connect(operator).retireDevice(old, cut);
    expect((await energyApp.getDevice(old)).retired).to.equal(true);
    const succ = await registerDevice(f, "handover-2", { validFrom: cut, replaces: old });
    expect((await energyApp.getDevice(old)).replacedBy).to.equal(succ);
    await time.increase(3600);
    const t = await time.latest();
    await expect(submitWindow(f, old, cut, t - 60, 100n)).to.be.revertedWithCustomError(energyApp, "WindowAfterValidUntil");
    await submitWindow(f, succ, cut, t - 60, 100n);
    await expect(energyApp.connect(operator).retireDevice(old, cut)).to.be.revertedWithCustomError(energyApp, "DeviceIsRetired");
  });

  it("routine admit a participant: a supplier that is not a participant cannot be funded; the Safe admits it after KYC (ParticipantSet, idempotent) and the order is funded; zero, the token and the OP predeploys are refused; only the admin can admit", async function () {
    const f = await loadFixture(base);
    const { edsd, settlement, safe, operator, stranger, newKey } = f;
    const order = id("ops.routine.participant");
    await settlement.connect(operator).createOrder(order, newKey.address, id("corridor.AE-IN"), u(1000), milestonesOf(f));
    // checks before: not yet a participant — funding (EDSD.mintLocked to the supplier) reverts
    expect(await edsd.isParticipant(newKey.address)).to.equal(false);
    await expect(settlement.connect(operator).fundOrder(order, id("wire:p"))).to.be.revertedWithCustomError(edsd, "RecipientNotParticipant").withArgs(newKey.address);
    await expect(edsd.connect(stranger).admitParticipant(newKey.address)).to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount");
    for (const bad of [ethers.ZeroAddress, await edsd.getAddress(), "0x4200000000000000000000000000000000000010", "0x42000000000000000000000000000000000007fF"]) {
      await expect(edsd.connect(safe).admitParticipant(bad)).to.be.revertedWithCustomError(edsd, "ParticipantNotAllowed");
    }
    // the call (admin Safe), then checks after: isParticipant and the event; a second admission changes nothing
    await expect(edsd.connect(safe).admitParticipants([newKey.address])).to.emit(edsd, "ParticipantSet").withArgs(newKey.address, true);
    expect(await edsd.isParticipant(newKey.address)).to.equal(true);
    await expect(edsd.connect(safe).admitParticipant(newKey.address)).to.not.emit(edsd, "ParticipantSet");
    await settlement.connect(operator).fundOrder(order, id("wire:p"));
    expect(await edsd.lockedOf(newKey.address)).to.equal(u(1000));
    expect(await edsd.transfersOpen()).to.equal(false);
  });

  it("routine remove a participant: a supplier with an open order is removed — its locks still release to it, it can redeem and pay participants, it can no longer receive; removing the treasury stops every settlement until it is admitted again", async function () {
    const f = await loadFixture(base);
    const { edsd, settlement, safe, operator, supplier, treasury, stranger } = f;
    const order = id("ops.routine.remove");
    await createAndFund(f, order);
    await expect(edsd.connect(safe).removeParticipants([supplier.address])).to.emit(edsd, "ParticipantSet").withArgs(supplier.address, false);
    expect(await edsd.isParticipant(supplier.address)).to.equal(false);
    await expect(edsd.connect(safe).removeParticipant(supplier.address)).to.not.emit(edsd, "ParticipantSet");
    // its open order still settles: the release goes to its own lock (the sender is never checked)
    await settleOk(f, order, f.purposes.ON_BOARD);
    const free = await edsd.freeBalanceOf(supplier.address);
    expect(free).to.be.gt(0n);
    await edsd.connect(supplier).requestRedemption(u(10), id("payout:removed"));
    await edsd.connect(supplier).transfer(treasury.address, u(1));
    // it can no longer receive: no transfer, no new funding
    await expect(edsd.connect(treasury).transfer(supplier.address, u(1))).to.be.revertedWithCustomError(edsd, "RecipientNotParticipant").withArgs(supplier.address);
    await expect(createAndFund(f, id("ops.routine.remove.2"))).to.be.revertedWithCustomError(edsd, "RecipientNotParticipant").withArgs(supplier.address);
    // NEVER the treasury (or the BurnReserve): every PASS pays a fee to both
    await edsd.connect(safe).removeParticipant(treasury.address);
    const ev = await tradeEvidence(f, order, f.purposes.CUSTOMS);
    await expect(settle(f, order, f.purposes.CUSTOMS, ev)).to.be.revertedWithCustomError(edsd, "RecipientNotParticipant").withArgs(treasury.address);
    await edsd.connect(safe).admitParticipant(treasury.address);
    await settle(f, order, f.purposes.CUSTOMS, ev);
    expect((await settlement.getMilestone(order, f.purposes.CUSTOMS)).status).to.equal(2n);
    expect(await edsd.isParticipant(stranger.address)).to.equal(false);
    expect(operator.address).to.not.equal(supplier.address);
  });

  it("routine admit a buyback desk: a buyback to a desk that is not a participant reverts; the Safe admits the desk first, then the buyback opens and is cancelled back into the reserve", async function () {
    const f = await loadFixture(base);
    const { edsd, burnReserve, safe, operator, newKey } = f;
    const order = id("ops.routine.desk");
    await createAndFund(f, order);
    for (const m of ["ON_BOARD", "CUSTOMS", "DELIVERY"]) await settleOk(f, order, f.purposes[m]);
    const min = await burnReserve.minBuybackAmount();
    await expect(burnReserve.connect(operator).openBuyback(min, newKey.address, id("bb:desk"))).to.be.revertedWithCustomError(edsd, "RecipientNotParticipant").withArgs(newKey.address);
    await edsd.connect(safe).admitParticipant(newKey.address);
    await burnReserve.connect(operator).openBuyback(min, newKey.address, id("bb:desk"));
    const bb = await burnReserve.buybackCount();
    expect(await edsd.balanceOf(newKey.address)).to.equal(min);
    // a cancel pulls the USDvf back from the caller into the reserve (a participant): the desk hands it to the operator first
    await edsd.connect(newKey).transfer(operator.address, min);
    await edsd.connect(operator).approve(await burnReserve.getAddress(), min);
    await burnReserve.connect(operator).cancelBuyback(bb, id("desk drill"));
    expect((await burnReserve.getBuyback(bb)).state).to.equal(BuybackState.CANCELLED);
  });

  it("routine open transfers: one-way — only the admin opens (TransfersOpened), afterwards anyone can receive USDvf and the list no longer matters; a second call reverts TransfersAlreadyOpen", async function () {
    const f = await loadFixture(base);
    const { edsd, safe, supplier, stranger } = f;
    await createAndFund(f, id("ops.routine.open"));
    await settleOk(f, id("ops.routine.open"), f.purposes.ON_BOARD);
    await expect(edsd.connect(supplier).transfer(stranger.address, u(1))).to.be.revertedWithCustomError(edsd, "RecipientNotParticipant");
    await expect(edsd.connect(stranger).openTransfers()).to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount");
    await expect(edsd.connect(safe).openTransfers()).to.emit(edsd, "TransfersOpened").withArgs(safe.address);
    expect(await edsd.transfersOpen()).to.equal(true);
    await edsd.connect(supplier).transfer(stranger.address, u(1));
    expect(await edsd.balanceOf(stranger.address)).to.equal(u(1));
    await expect(edsd.connect(safe).openTransfers()).to.be.revertedWithCustomError(edsd, "TransfersAlreadyOpen");
    // the predeploys stay refused as participants (the list is simply not read any more)
    await expect(edsd.connect(safe).admitParticipant("0x4200000000000000000000000000000000000010")).to.be.revertedWithCustomError(edsd, "ParticipantNotAllowed");
  });

  it("routine buyback within the limits: open between minBuybackAmount and periodAllowance, close with at least minEdmFor, report the burn from BuybackClosed", async function () {
    const f = await loadFixture(base);
    const { burnReserve, edm, operator, deployer } = f;
    const order = id("ops.routine.bb");
    await createAndFund(f, order);
    for (const m of ["ON_BOARD", "CUSTOMS", "DELIVERY"]) await settleOk(f, order, f.purposes[m]);
    const min = await burnReserve.minBuybackAmount();
    expect(await burnReserve.periodAllowance()).to.be.gte(min);
    await expect(burnReserve.connect(operator).openBuyback(min - 1n, operator.address, id("bb"))).to.be.revertedWithCustomError(burnReserve, "BuybackTooSmall");
    await burnReserve.connect(operator).openBuyback(min, operator.address, id("bb:routine"));
    const bb = await burnReserve.buybackCount();
    const edmAmount = await burnReserve.minEdmFor(min);
    await edm.connect(deployer).mint(operator.address, edmAmount);
    await edm.connect(operator).approve(await burnReserve.getAddress(), edmAmount);
    const tx = await burnReserve.connect(operator).closeBuyback(bb, edmAmount, id("purchase:routine"));
    const rc = await tx.wait();
    const ev = rc.logs.map((l) => { try { return burnReserve.interface.parseLog(l); } catch { return null; } }).find((x) => x && x.name === "BuybackClosed");
    expect(ev.args.edsdCovered).to.equal(min);
    expect(ev.args.edmBurned).to.equal(edmAmount);
    expect(ev.args.destroyedInSupply).to.equal(false); // MockBridgedEDM: to the sink. With L2EDM: true.
    expect(await burnReserve.totalEdmBurned()).to.equal(edmAmount);
    expect((await burnReserve.getBuyback(bb)).state).to.equal(BuybackState.CLOSED);
    expect(e18(1)).to.be.gt(0n);
  });
});
