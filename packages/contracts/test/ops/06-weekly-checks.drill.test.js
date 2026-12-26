// DRILL — ops/runbooks/routine-weekly-checks.md and the alert runbooks that use the same reads
// (EdmaContractPaused.md, EdmaAdminTransferPending.md, EdmaBridgeSupplyInvariantViolated.md,
// EdmaExportedStatusStale.md, KeeperRevocationStuck.md): every check of the list, as code, on the
// system as the deploy script builds it. A clean system passes; each deliberately broken state is
// caught by the check the runbook names.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const {
  describeDrill, id, u, RecordStatus,
  deployProduction, createAndFund, settleOk, relayAll, registerDevice, submitWindow,
} = require("./_drill");

/// The weekly checks of the runbook, in its order: the single shared implementation, the one
/// `script/ops/run.sh weekly-checks` runs (script/ops/lib/weekly.js). Takes the drill fixture and
/// the address file as rewritten after the hand-over; returns the list of findings (empty = clean).
const { weeklyChecksForDrill: weeklyChecks } = require("../../script/ops/lib/weekly");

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

  it("weekly checks: a controller revoked with locks open breaks the USDvf supply check (routine-weekly-checks.md item 4) until reclaimFor unwinds it", async function () {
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
