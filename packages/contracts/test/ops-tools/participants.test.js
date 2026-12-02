// script/ops participants and the closed-loop checks of verify-deployment, weekly-checks and
// pause-all / unpause-all (decision D-30: USDvf internal-only at launch), against the
// production-shaped deployment of test/ops/_drill.js.
const fs = require("fs");
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const T = require("./_tools");

const BRIDGE = "0x4200000000000000000000000000000000000010";
const iface = new ethers.Interface([
  "function admitParticipant(address)", "function admitParticipants(address[])",
  "function removeParticipant(address)", "function removeParticipants(address[])", "function openTransfers()",
]);

async function base() {
  const f = await T.deployProduction();
  await T.createAndFund(f, T.id("ops-tools.participants"));
  return f;
}

/// The address file of a closed deployment that carries a bridge section: L1EDSD not deployed
/// (null), as script/lib/deploy.js writes it while transfers are closed; no EDM bridge leg either.
function closedBridgeFile(f) {
  const dep = structuredClone(f.accepted);
  dep.bridge = {
    l1ChainId: 741, l2ChainId: 741, l1StandardBridge: null, l2StandardBridge: BRIDGE,
    l1Messenger: null, l2Messenger: null, L1EDSD: null, L1EDM: null, L2EDM: null, L1EDMBurnLedger: null, edsd: null, edm: null,
  };
  dep.closedLoop = dep.closedLoop || { transfersOpen: false, participants: [f.treasury.address, f.deployment.contracts.BurnReserve] };
  return dep;
}

const participantsRun = (f, args, opts = {}) => T.run(["participants", "--json", "--from-block", "0", ...args], { dep: f.accepted, ...opts });
/// Exit code only (usage errors print text, not JSON).
const exitOf = async (f, args) => (await T.run(["participants", "--from-block", "0", ...args], { dep: f.accepted })).code;

T.describeTools("OPS TOOL participants (USDvf closed loop, D-30)", function () {
  this.timeout(600000);

  it("no action: the closed loop as it is — closed, treasury and BurnReserve admitted, the participants from ParticipantSet confirmed with isParticipant, the events; exit 0", async function () {
    const f = await loadFixture(base);
    const r = await participantsRun(f, []);
    expect(r.code, JSON.stringify(r.json.findings)).to.equal(0);
    expect(r.json.findings).to.deep.equal([]);
    const c = r.json.closedLoop;
    expect(c).to.include({ supported: true, transfersOpen: false });
    for (const a of [f.treasury.address, f.deployment.contracts.BurnReserve, f.supplier.address, f.operator.address]) expect(c.participants).to.include(a);
    expect(c.participants).to.not.include(f.stranger.address);
    expect(c.feeRecipients.map((x) => [x.who, x.participant])).to.deep.include.members([["treasury", true], ["BurnReserve", true]]);
    expect(c.events.filter((e) => e.event === "ParticipantSet" && e.admitted).map((e) => e.account)).to.include(f.supplier.address);
    const human = await T.run(["participants", "--from-block", "0"], { dep: f.accepted });
    expect(human.text).to.match(/closed loop \(D-30\): CLOSED; \d+ participant\(s\); treasury ✓, BurnReserve ✓/);
    expect(human.text).to.include(`admitted ${f.supplier.address}`);
  });

  it("--admit: one address → admitParticipant, several → admitParticipants, from the admin Safe, simulated; an existing participant is skipped; zero, the token and an OP predeploy are refused (exit 4); a bad address or one in both lists is a usage error", async function () {
    const f = await loadFixture(base);
    const one = await participantsRun(f, ["--admit", f.newKey.address]);
    expect(one.code).to.equal(0);
    expect(one.json.calls).to.have.length(1);
    expect(one.json.calls[0]).to.include({ contract: "EDSD", function: "admitParticipant(address)", sender: f.safe.address, target: f.accepted.contracts.EDSD, simulation: "ok" });
    expect(one.json.calls[0].calldata).to.equal(iface.encodeFunctionData("admitParticipant", [f.newKey.address]));
    const many = await participantsRun(f, ["--admit", `${f.newKey.address},${f.stranger.address}`, "--admit", f.supplier.address]);
    expect(many.json.calls.map((c) => c.function)).to.deep.equal(["admitParticipants(address[])"]);
    expect(many.json.calls[0].calldata).to.equal(iface.encodeFunctionData("admitParticipants", [[f.newKey.address, f.stranger.address]]));
    expect(many.json.skipped).to.deep.equal([{ account: f.supplier.address, action: "admit", reason: "already a participant" }]);
    for (const bad of [ethers.ZeroAddress, f.accepted.contracts.EDSD, BRIDGE, "0x42000000000000000000000000000000000007ff"]) {
      const r = await participantsRun(f, ["--admit", bad]);
      expect(r.code, bad).to.equal(4);
      expect(r.json.refused).to.match(/can never be a participant/);
    }
    expect((await participantsRun(f, ["--admit", BRIDGE])).json.refused).to.include("L2StandardBridge");
    expect(await exitOf(f, ["--admit", "0x1234"])).to.equal(2);
    expect(await exitOf(f, ["--admit", f.newKey.address, "--remove", f.newKey.address])).to.equal(2);
    expect(await exitOf(f, ["--admit", f.newKey.address, "--open-transfers"])).to.equal(2);
    expect(await exitOf(f, ["--send"])).to.equal(2); // nothing to send
    expect(await f.edsd.isParticipant(f.newKey.address)).to.equal(false);
  });

  it("--admit --safe-batch writes a Transaction Builder file for the Safe that loads without error and decodes to the call; --send from the Safe admits and reads it back; another key is refused", async function () {
    const f = await loadFixture(base);
    const file = T.tmpFile("admit.json");
    const plan = await participantsRun(f, ["--admit", `${f.newKey.address},${f.stranger.address}`, "--safe-batch", file]);
    expect(plan.code).to.equal(0);
    const batch = JSON.parse(fs.readFileSync(file, "utf8"));
    const check = require("../../script/ops/lib/txbuilder").validateBatchFile(fs.readFileSync(file, "utf8"), { chainId: "741", safe: f.safe.address });
    expect(check.errors).to.deep.equal([]);
    const decoded = T.ops().calls.decodeSafeBatch(batch, T.getAbis(), T.contractsByAddress(f.accepted));
    expect(decoded).to.deep.equal([{ to: f.accepted.contracts.EDSD, contract: "EDSD", fn: "admitParticipants", args: [[f.newKey.address, f.stranger.address]] }]);
    expect(batch.meta.description).to.include("EDSD.admitParticipants");
    const wrong = await participantsRun(f, ["--admit", f.newKey.address, "--send"], { signers: { l2: f.operator } });
    expect(wrong.code).to.equal(4);
    const sent = await participantsRun(f, ["--admit", `${f.newKey.address},${f.stranger.address}`, "--send"], { signers: { l2: f.safe } });
    expect(sent.code).to.equal(0);
    expect(sent.json.results.map((x) => x.status)).to.deep.equal(["ok"]);
    expect(sent.json.after.accounts).to.deep.equal([{ account: f.newKey.address, participant: true }, { account: f.stranger.address, participant: true }]);
    expect((await ethers.provider.getTransaction(sent.json.results[0].hash)).data).to.equal(plan.json.calls[0].calldata);
  });

  it("--remove: the treasury or the BurnReserve is refused (settle would revert) unless --force, which plans it with a warning; a supplier with locks is removed with the note that its locks still release; a non-participant is skipped", async function () {
    const f = await loadFixture(base);
    const tr = await participantsRun(f, ["--remove", f.treasury.address]);
    expect(tr.code).to.equal(4);
    expect(tr.json.refused).to.match(/the treasury .*TradeSettlement.settle revert/);
    const br = await participantsRun(f, ["--remove", f.accepted.contracts.BurnReserve]);
    expect(br.code).to.equal(4);
    expect(br.json.refused).to.match(/the BurnReserve/);
    const forced = await participantsRun(f, ["--remove", f.treasury.address, "--force"]);
    expect(forced.code).to.equal(0);
    expect(forced.json.calls.map((c) => c.function)).to.deep.equal(["removeParticipant(address)"]);
    expect(forced.json.findings.map((x) => x.severity)).to.deep.equal(["warning"]);
    expect((await participantsRun(f, ["--remove", f.treasury.address, "--force", "--strict"])).code).to.equal(1);
    expect(await exitOf(f, ["--admit", f.newKey.address, "--force"])).to.equal(2);
    const sup = await participantsRun(f, ["--remove", `${f.supplier.address},${f.stranger.address}`]);
    expect(sup.code).to.equal(0);
    expect(sup.json.calls[0].calldata).to.equal(iface.encodeFunctionData("removeParticipant", [f.supplier.address]));
    expect(sup.json.skipped).to.deep.equal([{ account: f.stranger.address, action: "remove", reason: "not a participant" }]);
    expect(sup.json.notes.join(" ")).to.match(/locked: its locks still release to it/);
    const sent = await participantsRun(f, ["--remove", f.supplier.address, "--send"], { signers: { l2: f.safe } });
    expect(sent.code).to.equal(0);
    expect(await f.edsd.isParticipant(f.supplier.address)).to.equal(false);
    // the supplier's order still settles (its own lock)
    await T.settleOk(f, T.id("ops-tools.participants"), f.purposes.ON_BOARD);
  });

  it("--open-transfers: refused without the owner's decision; the plan explains it is one-way and that L1EDSD comes next; sent by the Safe it opens; a second plan is refused; afterwards the status says OPEN and warns that no L1EDSD is recorded", async function () {
    const f = await loadFixture(base);
    const noDecision = await participantsRun(f, ["--open-transfers"]);
    expect(noDecision.code).to.equal(4);
    expect(noDecision.json.refused).to.match(/one-way and needs the owner's recorded decision/);
    const plan = await participantsRun(f, ["--open-transfers", "--decision", "D-31"]);
    expect(plan.code).to.equal(0);
    expect(plan.json.calls.map((c) => [c.function, c.sender, c.simulation])).to.deep.equal([["openTransfers()", f.safe.address, "ok"]]);
    expect(plan.json.calls[0].calldata).to.equal(iface.encodeFunctionData("openTransfers", []));
    expect(plan.json.explain.join(" ")).to.match(/FOR GOOD/).and.to.match(/deploy L1EDSD \(script\/bridge\/deploy-l1-edsd.js\)/);
    const human = await T.run(["participants", "--open-transfers", "--decision", "D-31"], { dep: f.accepted });
    expect(human.text).to.include("ends the USDvf closed loop FOR GOOD");
    expect(human.text).to.include("next: deploy L1EDSD");
    const sent = await participantsRun(f, ["--open-transfers", "--decision", "D-31", "--send"], { signers: { l2: f.safe } });
    expect(sent.code).to.equal(0);
    expect(sent.json.after.transfersOpen).to.equal(true);
    expect(await f.edsd.transfersOpen()).to.equal(true);
    const again = await participantsRun(f, ["--open-transfers", "--decision", "D-31"]);
    expect(again.code).to.equal(4);
    expect(again.json.refused).to.match(/already open/);
    const status = await participantsRun(f, []);
    expect(status.json.closedLoop.transfersOpen).to.equal(true);
    expect(T.messages(status.json).some((m) => /names no L1EDSD: deploy it/.test(m))).to.equal(true);
    expect(T.errors(status.json)).to.deep.equal([]);
    // admitting after the opening is allowed and noted as without effect
    const late = await participantsRun(f, ["--admit", f.stranger.address]);
    expect(late.json.notes.join(" ")).to.match(/transfers are OPEN/);
  });
});

T.describeTools("OPS TOOLS on a closed deployment: verify-deployment, weekly-checks, pause-all / unpause-all", function () {
  this.timeout(600000);

  it("verify-deployment reports the closed loop (closed, treasury and BurnReserve admitted) and fails when the treasury is no longer a participant; --write-current records closedLoop.transfersOpen", async function () {
    const f = await loadFixture(base);
    const r = await T.run(["verify-deployment", "--json", "--from-block", "0"], { dep: f.accepted });
    expect(r.json.findings, JSON.stringify(r.json.findings, null, 1)).to.deep.equal([]);
    expect(r.code).to.equal(0);
    expect(r.json.closedLoop).to.include({ supported: true, transfersOpen: false });
    expect(r.json.closedLoop.feeRecipients.every((x) => x.participant)).to.equal(true);
    const human = await T.run(["verify-deployment", "--from-block", "0"], { dep: f.accepted });
    expect(human.text).to.match(/USDvf closed loop \(D-30\): CLOSED; \d+ participant\(s\); treasury ✓, BurnReserve ✓/);
    await f.edsd.connect(f.safe).removeParticipant(f.treasury.address);
    const bad = await T.run(["verify-deployment", "--json", "--from-block", "0"], { dep: f.accepted });
    expect(bad.code).to.equal(1);
    expect(T.errors(bad.json)).to.include(`closed loop: the treasury ${f.treasury.address} (TradeSettlement.treasury()) is not a participant: TradeSettlement.settle reverts RecipientNotParticipant on every fee — admit it (routine-participants.md)`);
    await f.edsd.connect(f.safe).admitParticipant(f.treasury.address);
    const out = T.tmpFile("addresses.current.json");
    await T.run(["verify-deployment", "--json", "--from-block", "0", "--write-current", out], { dep: f.accepted });
    expect(JSON.parse(fs.readFileSync(out, "utf8")).closedLoop.transfersOpen).to.equal(false);
  });

  it("weekly-checks with L1EDSD null in the bridge section: no L1EDSD check and no crash; the closed loop is item 3b; --participants-since lists ParticipantSet / TransfersOpened from that block; a removed BurnReserve is an error", async function () {
    const f = await loadFixture(base);
    const dep = closedBridgeFile(f);
    const since = (await ethers.provider.getBlockNumber()) + 1;
    await f.edsd.connect(f.safe).admitParticipant(f.newKey.address);
    await f.edsd.connect(f.safe).removeParticipant(f.newKey.address);
    for (const l1 of [ethers.provider, null]) {
      const r = await T.run(["weekly-checks", "--json", "--from-block", "0", "--participants-since", String(since), ...(l1 ? [] : ["--no-l1"])], { dep, l1 });
      // (wiring findings about the made-up bridge section are verifyWiring's business, not this test's)
      expect(r.json.findings.filter((x) => ["bridge", "closed-loop", "pauses", "roles"].includes(x.check)), JSON.stringify(r.json.findings)).to.deep.equal([]);
      expect(r.json.report.bridge.edsd).to.match(/no L1EDSD in the deployment/);
      expect(r.json.report.closedLoop.events.map((e) => [e.account, e.admitted])).to.deep.equal([[f.newKey.address, true], [f.newKey.address, false]]);
    }
    const human = await T.run(["weekly-checks", "--from-block", "0", "--participants-since", String(since)], { dep });
    expect(human.text).to.include("USDvf closed loop (D-30): CLOSED");
    expect(human.text).to.include(`removed  ${f.newKey.address}`);
    expect((await T.run(["weekly-checks", "--participants-since", "x"], { dep })).code).to.equal(2);
    await f.edsd.connect(f.safe).removeParticipant(f.deployment.contracts.BurnReserve);
    const bad = await T.run(["weekly-checks", "--json", "--from-block", "0"], { dep });
    expect(T.errors(bad.json).some((m) => m.startsWith(`closed loop: the BurnReserve ${f.deployment.contracts.BurnReserve}`))).to.equal(true);
  });

  it("pause-all / unpause-all with L1EDSD null: the five L2 switches only, nothing reported as skipped, no U5; with --no-l1 the same", async function () {
    const f = await loadFixture(base);
    const dep = closedBridgeFile(f);
    for (const extra of [[], ["--no-l1"]]) {
      const p = await T.run(["pause-all", "--json", ...extra], { dep });
      expect(p.code).to.equal(0);
      expect(p.json.calls.map((c) => c.contract)).to.deep.equal(["EDSD", "PoVGate", "TradeSettlement", "EnergyApplication", "BurnReserve"]);
      expect(p.json.skipped).to.deep.equal([]);
      expect(p.json.switches.map((s) => s.name)).to.include("L1EDSD");
    }
    const sent = await T.run(["pause-all", "--json", "--send"], { dep, signers: { l2: f.guardian } });
    expect(sent.code).to.equal(0);
    expect(sent.json.findings).to.deep.equal([]);
    const u = await T.run(["unpause-all", "--json", "--from-block", "0", "--decision", "INC-D30"], { dep });
    expect(u.code).to.equal(0);
    expect(u.json.calls.map((c) => c.contract)).to.deep.equal(["PoVGate", "EnergyApplication", "TradeSettlement", "BurnReserve", "EDSD"]);
    expect(u.json.preconditions.map((x) => x.id)).to.not.include("U5");
    const us = await T.run(["unpause-all", "--json", "--send", "--from-block", "0", "--decision", "INC-D30"], { dep, signers: { l2: f.safe } });
    expect(us.code).to.equal(0);
    expect(us.json.findings).to.deep.equal([]);
  });
});
