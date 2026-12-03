// script/ops revoked-settlements (decision D-31): a PoV revocation does not freeze the open
// milestones of the order whose settled milestone it hit; TradeSettlement is not coupled to the
// gate. The tool (and weekly-checks) lists those open milestones, and --freeze-plan freezes them
// through the operator.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const T = require("./_tools");

async function revokedMidOrder() {
  const f = await T.deployProduction();
  // order A: ON_BOARD settled, then its record revoked; CUSTOMS and DELIVERY still open
  f.orderA = T.id("ops-tools.revoked.A");
  await T.createAndFund(f, f.orderA);
  f.recordA = await T.settleOk(f, f.orderA, f.purposes.ON_BOARD);
  // order B: fully settled, then one record revoked (nothing open: no finding)
  f.orderB = T.id("ops-tools.revoked.B");
  await T.createAndFund(f, f.orderB);
  for (const m of ["ON_BOARD", "CUSTOMS", "DELIVERY"]) await T.settleOk(f, f.orderB, f.purposes[m]);
  f.recordB = (await f.settlement.getMilestone(f.orderB, f.purposes.CUSTOMS)).recordId;
  // order C: one settled milestone, record still VALID (no finding)
  f.orderC = T.id("ops-tools.revoked.C");
  await T.createAndFund(f, f.orderC);
  await T.settleOk(f, f.orderC, f.purposes.ON_BOARD);
  return f;
}

T.describeTools("OPS TOOL revoked-settlements", function () {
  this.timeout(600000);

  it("before any revocation: nothing to report; after: exactly the open, unfrozen milestones of the order whose settled milestone rests on a REVOKED record (exit 1)", async function () {
    const f = await loadFixture(revokedMidOrder);
    let r = await T.run(["revoked-settlements", "--json", "--from-block", "0"], { dep: f.accepted });
    expect(r.json.orders).to.deep.equal([]);
    expect(r.json.findings).to.deep.equal([]);
    expect(r.code).to.equal(0);

    await f.gate.connect(f.safe).revoke(f.recordA, "INC-7 test");
    await f.gate.connect(f.safe).revoke(f.recordB, "INC-7 test");
    // TradeSettlement does not react: the open milestones of order A are still PENDING and not frozen
    expect((await f.settlement.getMilestone(f.orderA, f.purposes.CUSTOMS)).frozen).to.equal(false);

    r = await T.run(["revoked-settlements", "--json", "--from-block", "0"], { dep: f.accepted });
    expect(r.code).to.equal(1);
    expect(r.json.orders.map((o) => o.orderId).sort()).to.deep.equal([f.orderA, f.orderB].sort());
    const a = r.json.orders.find((o) => o.orderId === f.orderA);
    expect(a.status).to.equal("FUNDED");
    expect(a.revoked.map((x) => [x.milestoneId, x.recordId])).to.deep.equal([[f.purposes.ON_BOARD, f.recordA]]);
    expect(a.open.map((m) => [m.milestoneId, m.frozen])).to.deep.equal([[f.purposes.CUSTOMS, false], [f.purposes.DELIVERY, false]]);
    const b = r.json.orders.find((o) => o.orderId === f.orderB);
    expect([b.status, b.open.length]).to.deep.equal(["COMPLETED", 0]);
    expect(T.errors(r.json)).to.have.length(2);
    expect(T.errors(r.json).every((m) => m.startsWith(`order ${f.orderA}: milestone `) && m.includes("NOT frozen"))).to.equal(true);
    // --orders narrows the scan
    const onlyB = await T.run(["revoked-settlements", "--orders", f.orderB, "--json", "--from-block", "0"], { dep: f.accepted });
    expect(onlyB.json.orders.map((o) => o.orderId)).to.deep.equal([f.orderB]);
    expect(onlyB.code).to.equal(0);
    expect((await T.run(["revoked-settlements", "--orders", "0x12", "--from-block", "0"], { dep: f.accepted })).code).to.equal(2);
    // weekly-checks carries the same findings
    const w = await T.run(["weekly-checks", "--json", "--from-block", "0"], { dep: f.accepted });
    expect(T.errors(w.json).filter((m) => m.startsWith(`order ${f.orderA}`))).to.deep.equal(T.errors(r.json));
    expect(w.json.report.revokedSettlements).to.deep.equal({ orders: 2, openMilestones: 2, unfrozen: 2 });
  });

  it("--freeze-plan: needs --incident; dry run plans setFrozen by the operator; sent, the milestones are frozen, settlement of them is refused, and only warnings remain", async function () {
    const f = await loadFixture(revokedMidOrder);
    await f.gate.connect(f.safe).revoke(f.recordA, "INC-8 test");
    expect((await T.run(["revoked-settlements", "--freeze-plan", "--from-block", "0"], { dep: f.accepted })).code).to.equal(2);
    expect((await T.run(["revoked-settlements", "--send", "--from-block", "0"], { dep: f.accepted })).code).to.equal(2);
    const plan = await T.run(["revoked-settlements", "--freeze-plan", "--incident", "INC-8", "--json", "--from-block", "0"], { dep: f.accepted });
    expect(plan.json.plan.map((c) => [c.contract, c.function.split("(")[0], c.args[0].value, c.args[1].value, c.args[2].value])).to.deep.equal([
      ["TradeSettlement", "setFrozen", f.orderA, f.purposes.CUSTOMS, true],
      ["TradeSettlement", "setFrozen", f.orderA, f.purposes.DELIVERY, true],
    ]);
    expect(plan.json.plan.every((c) => c.sender === f.operator.address && c.simulation === "ok")).to.equal(true);
    expect((await f.settlement.getMilestone(f.orderA, f.purposes.CUSTOMS)).frozen).to.equal(false); // dry run sent nothing

    const sent = await T.run(["revoked-settlements", "--freeze-plan", "--incident", "INC-8", "--send", "--json", "--from-block", "0"], { dep: f.accepted, signers: { l2: f.operator } });
    expect(sent.json.results.map((x) => x.status)).to.deep.equal(["ok", "ok"]);
    expect(sent.json.after.orders[0].open.map((m) => m.frozen)).to.deep.equal([true, true]);
    expect(T.errors(sent.json)).to.deep.equal([]);
    expect(sent.json.findings.map((x) => x.severity)).to.deep.equal(["warning", "warning"]);
    expect(sent.code).to.equal(0);
    expect((await f.settlement.getMilestone(f.orderA, f.purposes.CUSTOMS)).frozen).to.equal(true);
    // a frozen milestone is not settled even with a genuine PASS
    const ev = await T.tradeEvidence(f, f.orderA, f.purposes.CUSTOMS);
    await expect(T.settle(f, f.orderA, f.purposes.CUSTOMS, ev)).to.emit(f.settlement, "SettlementRejected");
    expect((await f.settlement.getMilestone(f.orderA, f.purposes.CUSTOMS)).status).to.equal(1n); // PENDING
    // nothing left to plan
    const again = await T.run(["revoked-settlements", "--freeze-plan", "--incident", "INC-8", "--json", "--from-block", "0"], { dep: f.accepted });
    expect(again.json.plan).to.deep.equal([]);
  });

  it("records-by-attestor --revoke-plan notes that a trade record about to be revoked leaves open milestones of its order", async function () {
    const f = await loadFixture(revokedMidOrder);
    const plan = await T.run(["records-by-attestor", f.title.address, "--revoke-plan", "--incident", "INC-9", "--json", "--from-block", "0"], { dep: f.accepted });
    const notes = plan.json.notes.filter((n) => n.includes("revoked-settlements"));
    // order A (2 open) and order C (2 open) were signed on board by the title key; order B is complete
    expect(notes).to.have.length(2);
    expect(notes.some((n) => n.includes(f.orderA) && n.includes("2 open milestone(s)"))).to.equal(true);
    expect(notes.some((n) => n.includes(f.orderC))).to.equal(true);
    expect(notes.some((n) => n.includes(f.orderB))).to.equal(false);
    expect(ethers.isHexString(f.recordA, 32)).to.equal(true);
  });
});
