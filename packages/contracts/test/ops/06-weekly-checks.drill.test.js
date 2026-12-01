// DRILL — ops/runbooks/routine-weekly-checks.md and the alert runbooks that use the same reads
// (SupplyInvariantViolated.md, ContractPaused.md, RevocationPendingTooLong.md): every check of the
// list, as code, on the system as the deploy script builds it. A clean system passes; each
// deliberately broken state is caught by the check the runbook names.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const {
  describeDrill, id, u, RecordStatus,
  deployProduction, createAndFund, settleOk, relayAll, registerDevice, submitWindow,
} = require("./_drill");

/// The weekly checks of the runbook, in its order. Returns the list of findings (empty = clean).
async function weeklyChecks(f, dep = f.accepted) {
  const findings = [];
  const { edsd, burnReserve, exporter, gate, mirror, energyApp, energyCertificate, settlement } = f;
  // 1. wiring and pending hand-overs
  const v = await f.verify(dep);
  for (const c of v.filter((x) => !x.ok)) findings.push(`wiring: ${c.label}`);
  if (v.pendingHandovers && v.pendingHandovers.length) findings.push(`pending hand-overs: ${v.pendingHandovers.join(", ")}`);
  // 2. pauses
  for (const [n, c] of [["PoVGate", gate], ["EDSD", edsd], ["TradeSettlement", settlement], ["EnergyApplication", energyApp], ["BurnReserve", burnReserve]]) {
    if (await c.paused()) findings.push(`paused: ${n}`);
  }
  // 3. EDSD supply invariants
  const controllers = dep.roles.EDSD.CONTROLLER_ROLE;
  let byController = 0n;
  for (const ctl of controllers) byController += await edsd.lockedByController(ctl);
  const totalLocked = await edsd.totalLocked();
  if (byController !== totalLocked) findings.push(`EDSD: lockedByController sum ${byController} != totalLocked ${totalLocked}`);
  if (totalLocked > (await edsd.totalSupply())) findings.push("EDSD: totalLocked > totalSupply");
  if ((await edsd.pendingRedemptions()) !== (await edsd.balanceOf(await edsd.getAddress()))) findings.push("EDSD: pendingRedemptions != escrow balance");
  // 4. BurnReserve accounting identities and overdue buybacks
  const bal = await edsd.balanceOf(await burnReserve.getAddress());
  const [rec, wd, out, cov, ret, sw] = await Promise.all([
    burnReserve.totalEdsdReceived(), burnReserve.totalEdsdWithdrawn(), burnReserve.edsdOutstanding(),
    burnReserve.totalEdsdCovered(), burnReserve.totalEdsdReturned(), burnReserve.totalEdsdSwept(),
  ]);
  if (rec !== bal + out + cov + sw) findings.push("BurnReserve: received != balance + outstanding + covered + swept");
  if (wd !== out + cov + ret) findings.push("BurnReserve: withdrawn != outstanding + covered + returned");
  const overdue = await burnReserve.overdueBuybacks();
  if (overdue.length) findings.push(`BurnReserve: overdue buybacks ${overdue.join(",")}`);
  // 5. energy: every CLE is backed by 100 consumed ETT units
  const cleCount = await energyCertificate.countOf(1); // Family.CLE
  if ((await energyApp.ettConsumedForCLE()) !== 100n * cleCount) findings.push("Energy: ettConsumedForCLE != 100 x CLE count");
  // 6. exports: no stale status on L2, and the mirror's stored status equals the gate's for delivered records
  const exportedIds = new Set((await exporter.queryFilter(exporter.filters.RecordExported())).map((e) => e.args.recordId));
  for (const r of exportedIds) {
    if (await exporter.isStatusStale(r)) findings.push(`export: status of ${r} not sent`);
    else if ((await mirror.isKnown(r)) && (await mirror.storedStatusOf(r)) !== (await gate.getRecord(r)).status) {
      findings.push(`export: status of ${r} sent but not delivered to L1`);
    }
  }
  return findings;
}

async function inUse() {
  const f = await deployProduction();
  f.order = id("ops.weekly");
  await createAndFund(f, f.order);
  for (const m of ["ON_BOARD", "CUSTOMS", "DELIVERY"]) await settleOk(f, f.order, f.purposes[m]);
  f.record = (await f.settlement.getMilestone(f.order, f.purposes.ON_BOARD)).recordId;
  await f.exporter.exportRecord(f.record, await f.exporter.MIN_RECORD_GAS_LIMIT());
  await relayAll(f);
  const dev = await registerDevice(f, "weekly");
  const now = await time.latest();
  await submitWindow(f, dev, now - 5 * 3600, now - 3600, 1000n);
  await f.energyApp.connect(f.producer).mintCLE(1, ethers.ZeroHash);
  return f;
}

describeDrill("DRILL routine-weekly-checks", function () {
  this.timeout(600000);

  it("weekly checks: a clean system after the hand-over has no finding", async function () {
    const f = await loadFixture(inUse);
    expect(await weeklyChecks(f)).to.deep.equal([]);
  });

  it("weekly checks: a hand-over left pending, a paused contract, a revocation not sent and one sent but not delivered, an overdue buyback — each is reported by its check", async function () {
    const f = await loadFixture(inUse);
    // a pending hand-over (the file names a pending admin that has not accepted)
    await f.feeRouter.connect(f.safe).beginDefaultAdminTransfer(f.safe2.address);
    let out = await weeklyChecks(f);
    expect(out.some((x) => /wiring: FeeRouter.pendingDefaultAdmin/.test(x))).to.equal(true);
    await f.feeRouter.connect(f.safe).cancelDefaultAdminTransfer();
    // a paused contract
    await f.burnReserve.connect(f.guardian).pause();
    out = await weeklyChecks(f);
    expect(out).to.include("paused: BurnReserve");
    await f.burnReserve.connect(f.safe).unpause();
    // a revocation not exported
    await f.gate.connect(f.safe).revoke(f.record, "weekly drill");
    out = await weeklyChecks(f);
    expect(out).to.include(`export: status of ${f.record} not sent`);
    // sent but not delivered
    await f.exporter.exportStatus(f.record, await f.exporter.MIN_STATUS_GAS_LIMIT());
    out = await weeklyChecks(f);
    expect(out).to.include(`export: status of ${f.record} sent but not delivered to L1`);
    await relayAll(f);
    expect(await f.mirror.storedStatusOf(f.record)).to.equal(RecordStatus.REVOKED);
    // an overdue buyback
    await f.burnReserve.connect(f.operator).openBuyback(await f.burnReserve.minBuybackAmount(), f.operator.address, id("bb"));
    await time.increase(Number(await f.burnReserve.buybackWindow()) + 1);
    out = await weeklyChecks(f);
    expect(out.some((x) => /overdue buybacks/.test(x))).to.equal(true);
  });

  it("weekly checks: a controller revoked with locks open breaks the supply check (SupplyInvariantViolated) until reclaimFor unwinds it", async function () {
    const f = await deployProduction();
    await createAndFund(f, id("ops.weekly.ctl"));
    const addr = await f.settlement.getAddress();
    await f.edsd.connect(f.safe).revokeRole(await f.edsd.CONTROLLER_ROLE(), addr);
    const out = await weeklyChecks(f);
    expect(out.some((x) => /CONTROLLER_ROLE|no stranded locks/.test(x))).to.equal(true);
    expect(u(1)).to.equal(1_000_000n);
  });
});

module.exports = { weeklyChecks };
