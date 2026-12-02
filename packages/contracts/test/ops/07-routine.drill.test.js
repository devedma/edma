// DRILL — the routine runbooks (ops/runbooks/routine-*.md), each performed as written on the
// system as the deploy script builds it (test/ops/_drill.js).
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const {
  describeDrill, id, u, e18, Outcome, OrderStatus, BuybackState,
  deployProduction, createAndFund, tradeEvidence, settle, settleOk, registerDevice, submitWindow, signAttestation,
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
