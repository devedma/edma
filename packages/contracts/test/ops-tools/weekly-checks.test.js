// script/ops weekly-checks: a clean system has no finding; each seeded fault is reported by its check.
// The drill's reference weeklyChecks() (test/ops/06) is weeklyChecksForDrill of the same module.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const T = require("./_tools");
const { deployBridgeFixture } = require("../bridge/_fixture");

/// As the drill's fixture: a completed order, an exported and relayed record, a CLE certificate.
async function inUse() {
  const f = await T.deployProduction();
  f.order = T.id("ops-tools.weekly");
  await T.createAndFund(f, f.order);
  for (const m of ["ON_BOARD", "CUSTOMS", "DELIVERY"]) await T.settleOk(f, f.order, f.purposes[m]);
  f.record = (await f.settlement.getMilestone(f.order, f.purposes.ON_BOARD)).recordId;
  await f.exporter.exportRecord(f.record, await f.exporter.MIN_RECORD_GAS_LIMIT());
  await T.relayAll(f);
  const dev = await T.registerDevice(f, "weekly-tools");
  const now = await time.latest();
  await T.submitWindow(f, dev, now - 5 * 3600, now - 3600, 1000n);
  await f.energyApp.connect(f.producer).mintCLE(1, ethers.ZeroHash);
  return f;
}

const weekly = (f, extra = [], dep = f.accepted) => T.run(["weekly-checks", "--json", "--from-block", "0", ...extra], { dep });

T.describeTools("OPS TOOL weekly-checks", function () {
  this.timeout(600000);

  it("a clean system after the hand-over: no finding, exit 0; the drill's function on the same implementation returns []", async function () {
    const f = await loadFixture(inUse);
    const r = await weekly(f);
    expect(r.json.findings, JSON.stringify(r.json.findings, null, 1)).to.deep.equal([]);
    expect(r.code).to.equal(0);
    expect(r.json.report.exports.exported).to.equal(1);
    expect(r.json.report.balances.map((b) => b.name)).to.deep.equal(["guardian", "operator", "redeemer"]);
    expect(await T.ops().weekly.weeklyChecksForDrill(f)).to.deep.equal([]);
    const human = await T.run(["weekly-checks", "--from-block", "0"], { dep: f.accepted });
    expect(human.text).to.include("findings: 0 error(s), 0 warning(s)");
  });

  it("each seeded fault is reported by its check: extra role holder, pending hand-over, paused contract, unsent revocation, sent-not-delivered, overdue buyback, low balance", async function () {
    const f = await loadFixture(inUse);
    await f.settlement.connect(f.safe).grantRole(await f.settlement.OPERATOR_ROLE(), f.stranger.address);
    let r = await weekly(f);
    expect(T.errors(r.json)).to.deep.equal([`TradeSettlement.OPERATOR_ROLE is held by ${f.stranger.address}, which is not an expected holder`]);
    expect(r.code).to.equal(1);
    await f.settlement.connect(f.safe).revokeRole(await f.settlement.OPERATOR_ROLE(), f.stranger.address);

    await f.feeRouter.connect(f.safe).beginDefaultAdminTransfer(f.safe2.address);
    r = await weekly(f);
    expect(T.errors(r.json).some((m) => /^wiring: FeeRouter.pendingDefaultAdmin/.test(m))).to.equal(true);
    expect(T.errors(r.json)).to.include(`pending hand-over: FeeRouter.acceptDefaultAdminTransfer() by ${f.safe2.address} (from ${f.safe.address})`);
    await f.feeRouter.connect(f.safe).cancelDefaultAdminTransfer();

    await f.burnReserve.connect(f.guardian).pause();
    r = await weekly(f);
    expect(T.errors(r.json)).to.include("paused: BurnReserve");
    await f.burnReserve.connect(f.safe).unpause();

    await f.gate.connect(f.safe).revoke(f.record, "weekly tools");
    r = await weekly(f);
    expect(T.errors(r.json)).to.deep.equal([`export: status of ${f.record} not sent`]);
    await f.exporter.exportStatus(f.record, await f.exporter.MIN_STATUS_GAS_LIMIT());
    r = await weekly(f);
    // inside the delivery grace (8 days by default): a warning, exit 0; with no grace: an error
    expect(T.errors(r.json)).to.deep.equal([]);
    expect(T.messages(r.json)).to.deep.equal([`export: status of ${f.record} sent but not delivered to L1`]);
    expect(r.code).to.equal(0);
    expect((await weekly(f, ["--strict"])).code).to.equal(1);
    expect(T.errors((await weekly(f, ["--delivery-grace-days", "0"])).json)).to.deep.equal([`export: status of ${f.record} sent but not delivered to L1`]);
    await T.relayAll(f);
    expect((await weekly(f)).json.findings).to.deep.equal([]);

    await f.burnReserve.connect(f.operator).openBuyback(await f.burnReserve.minBuybackAmount(), f.operator.address, T.id("bb"));
    await time.increase(Number(await f.burnReserve.buybackWindow()) + 1);
    r = await weekly(f);
    expect(T.errors(r.json)).to.deep.equal(["BurnReserve: overdue buybacks 1"]);

    r = await weekly(f, ["--key", `watcher=${f.stranger.address}:100000`]);
    expect(T.errors(r.json).some((m) => m.startsWith(`balance: watcher ${f.stranger.address} on L2 holds`) && m.endsWith("below 100000.0"))).to.equal(true);
  });

  it("a controller revoked with locks open: the stranded controller, the missing role and the wiring check are reported (and by the drill's function)", async function () {
    const f = await loadFixture(inUse);
    await T.createAndFund(f, T.id("ops-tools.weekly.ctl"));
    const ctl = await f.settlement.getAddress();
    await f.edsd.connect(f.safe).revokeRole(await f.edsd.CONTROLLER_ROLE(), ctl);
    const r = await weekly(f);
    const e = T.errors(r.json);
    expect(e.some((m) => m.startsWith(`EDSD contract: stranded controller ${ctl}:`))).to.equal(true);
    expect(e).to.include(`TradeSettlement.CONTROLLER_ROLE`.replace("TradeSettlement", "EDSD") + `: expected holder ${ctl} does not hold it`);
    expect(e).to.include(`wiring: EDSD contract: TradeSettlement has CONTROLLER_ROLE`);
    const drillOut = await T.ops().weekly.weeklyChecksForDrill(f);
    expect(drillOut.some((x) => /CONTROLLER_ROLE|no stranded locks/.test(x))).to.equal(true);
  });

  it("the period allowance below the smallest buyback is a warning (the reserve is shut for the rest of the period)", async function () {
    const f = await loadFixture(inUse);
    // fill the reserve so that buybacks up to the period cap can be opened, then use the whole cap
    await T.createAndFund(f, T.id("ops-tools.weekly.fees"), { total: T.u(4_000_000) });
    for (const m of ["ON_BOARD", "CUSTOMS", "DELIVERY"]) await T.settleOk(f, T.id("ops-tools.weekly.fees"), f.purposes[m]);
    const cap = await f.burnReserve.periodCap();
    const max = await f.burnReserve.maxBuybackAmount();
    let left = cap;
    while (left >= (await f.burnReserve.minBuybackAmount())) {
      const amount = left < max ? left : max;
      const id = await f.burnReserve.connect(f.operator).openBuyback.staticCall(amount, f.operator.address, T.id(`bb${left}`));
      await f.burnReserve.connect(f.operator).openBuyback(amount, f.operator.address, T.id(`bb${left}`));
      await f.edsd.connect(f.operator).approve(await f.burnReserve.getAddress(), amount);
      await f.burnReserve.connect(f.operator).cancelBuyback(id, T.id("cancel"));
      left = await f.burnReserve.periodAllowance();
    }
    const r = await weekly(f);
    expect(T.errors(r.json)).to.deep.equal([]);
    expect(T.messages(r.json).some((m) => /^BurnReserve: period allowance \d+ is below the smallest buyback/.test(m))).to.equal(true);
  });

  it("bridge supplies: consistent pairs pass; L1EDSD supply above the L2 escrow, L2EDM supply above the L1 escrow (mock bridges with empty deposits), and unreported burns are reported", async function () {
    const b = await loadFixture(deployBridgeFixture);
    const { calls, core } = T.ops();
    void calls;
    const W = T.ops().weekly;
    // real flows: 400 EDSD out to L1 and relayed; 1000 EDM in to L2; 10 EDM burned on L2 and reported
    await b.mintFree(b.alice, T.u(1000));
    await b.relayToL1(await b.edsdOut(b.alice, T.u(400)));
    await b.fundEdmOnL2(b.bob, T.e18(1000));
    const section = {
      l1StandardBridge: b.addr.l1Bridge, l2StandardBridge: b.addr.l2Bridge, L1EDSD: b.addr.l1Edsd, L1EDM: b.addr.l1Edm,
      L2EDM: b.addr.l2Edm, L1EDMBurnLedger: b.addr.ledger, edsd: { guardian: b.guardian.address, admin: b.admin.address },
    };
    const check = async (bridge) => {
      const dep = { chainId: 741, network: "hardhat", contracts: { EDSD: b.addr.edsd }, bridge };
      const ctx = await core.makeContext(dep, { l2: ethers.provider, l1: ethers.provider, abis: T.getAbis() });
      const f = core.findings();
      await W.bridgeChecks(ctx, f, {});
      return f;
    };
    expect([...(await check(section))]).to.deep.equal([]);
    await b.l2Edm.connect(b.bob).burn(T.e18(10));
    let out = await check(section);
    expect(out.map((x) => [x.severity, x.message])).to.deep.equal([["warning", `burn ledger: ${T.e18(10)} EDM burned on L2 not reported yet (L2EDM.reportBurned)`]]);
    await b.l2Edm.connect(b.stranger).reportBurned(400000);
    await b.relayToL1((await b.l2Messenger.sentCount()) - 1n);
    expect([...(await check(section))]).to.deep.equal([]);
    // mismatch through mock bridges whose deposits are empty
    const Mock = await ethers.getContractFactory("MockStandardBridge");
    const emptyL2 = await Mock.deploy(b.addr.l2Messenger);
    const emptyL1 = await Mock.deploy(b.addr.l1Messenger);
    out = await check({ ...section, l2StandardBridge: await emptyL2.getAddress(), l1StandardBridge: await emptyL1.getAddress() });
    expect(out.filter((x) => x.severity === "error").map((x) => x.message)).to.deep.equal([
      `bridge: L1EDSD.totalSupply ${T.u(400)} > L2StandardBridge.deposits(EDSD, L1EDSD) 0 (EdmaBridgeSupplyInvariantViolated)`,
      `bridge: L1StandardBridge.deposits(EDM, L2EDM) 0 < L2EDM.totalSupply ${T.e18(990)} + totalBurned ${T.e18(10)} (EDM escrow below L2 supply plus burned; routine-weekly-checks.md)`,
    ]);
  });
});
