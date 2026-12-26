// script/ops pause-all / unpause-all end to end with the real roles of the production-shaped
// deployment (test/ops/_drill.js); L1EDSD from the bridge fixture of test/bridge on the same chain.
const fs = require("fs");
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const T = require("./_tools");
const { deployBridgeFixture } = require("../bridge/_fixture");

const PAUSE = ["EDSD", "PoVGate", "TradeSettlement", "EnergyApplication", "BurnReserve"];
const UNPAUSE = ["PoVGate", "EnergyApplication", "TradeSettlement", "BurnReserve", "EDSD"];
const pauseData = new ethers.Interface(["function pause()"]).encodeFunctionData("pause", []);
const unpauseData = new ethers.Interface(["function unpause()"]).encodeFunctionData("unpause", []);

async function base() {
  const f = await T.deployProduction();
  await T.createAndFund(f, T.id("ops-tools.pause"));
  return f;
}

/// The production deployment plus an L1EDSD (bridge fixture) named in a bridge section.
async function withL1() {
  const f = await base();
  const b = await deployBridgeFixture();
  f.b = b;
  f.depL1 = structuredClone(f.accepted);
  f.depL1.bridge = {
    l1ChainId: 741, l2ChainId: 741, l1StandardBridge: b.addr.l1Bridge, l2StandardBridge: b.addr.l2Bridge,
    l1Messenger: b.addr.l1Messenger, l2Messenger: b.addr.l2Messenger, L1EDSD: b.addr.l1Edsd, L1EDM: null, L2EDM: null, L1EDMBurnLedger: null,
    edsd: { l2Token: f.deployment.contracts.EDSD, l1Token: b.addr.l1Edsd, admin: b.admin.address, pendingAdmin: null, guardian: b.guardian.address, guardianGranted: true, pending: [] },
    edm: null,
  };
  return f;
}

async function pausedState(f) {
  return Promise.all([f.edsd, f.gate, f.settlement, f.energyApp, f.burnReserve].map((c) => c.paused()));
}

/// The dry-run's calls equal the transactions sent (target and calldata, in order).
async function expectSentAsPlanned(planned, results) {
  expect(results.length).to.equal(planned.length);
  for (let i = 0; i < planned.length; i++) {
    const tx = await ethers.provider.getTransaction(results[i].hash);
    expect(tx.to).to.equal(planned[i].target);
    expect(tx.data).to.equal(planned[i].calldata);
    expect(results[i].status).to.equal("ok");
  }
}

T.describeTools("OPS TOOL pause-all / unpause-all", function () {
  this.timeout(600000);

  it("pause-all --dry-run: the guardian's five calls in the runbook's order (EDSD, gate, TradeSettlement, EnergyApplication, BurnReserve), each simulated from the guardian; nothing sent", async function () {
    const f = await loadFixture(base);
    const r = await T.run(["pause-all", "--json", "--dry-run"], { dep: f.accepted });
    expect(r.code).to.equal(0);
    expect(r.json.calls.map((c) => c.contract)).to.deep.equal(PAUSE);
    for (const c of r.json.calls) {
      expect(c.calldata).to.equal(pauseData);
      expect(c.function).to.equal("pause()");
      expect(c.sender).to.equal(f.guardian.address);
      expect(c.simulation).to.equal("ok");
      expect(c.target).to.equal(f.accepted.contracts[c.contract]);
    }
    expect(await pausedState(f)).to.deep.equal([false, false, false, false, false]);
    const human = await T.run(["pause-all"], { dep: f.accepted });
    expect(human.text).to.include("calldata 0x8456cb59");
    expect(human.text).to.include("nothing sent");
  });

  it("pause-all --send end to end: back-to-back from the guardian key, already paused contracts skipped, every switch verified; the sent transactions equal the dry run; the wrong key is refused", async function () {
    const f = await loadFixture(base);
    await f.settlement.connect(f.guardian).pause(); // already paused: skipped
    const dry = await T.run(["pause-all", "--json", "--dry-run"], { dep: f.accepted });
    expect(dry.json.calls.map((c) => c.contract)).to.deep.equal(["EDSD", "PoVGate", "EnergyApplication", "BurnReserve"]);
    expect(dry.json.skipped).to.deep.equal([{ name: "TradeSettlement", reason: "already paused" }]);
    // a key that is not the guardian: refused before anything is sent
    const wrong = await T.run(["pause-all", "--json", "--send"], { dep: f.accepted, signers: { l2: f.stranger } });
    expect(wrong.code).to.equal(4);
    expect(wrong.json.refused).to.match(/is not the sender/);
    expect(await f.edsd.paused()).to.equal(false);
    const sent = await T.run(["pause-all", "--json", "--send"], { dep: f.accepted, signers: { l2: f.guardian } });
    expect(sent.code).to.equal(0);
    expect(sent.json.findings).to.deep.equal([]);
    await expectSentAsPlanned(dry.json.calls, sent.json.results);
    expect(await pausedState(f)).to.deep.equal([true, true, true, true, true]);
    // nothing left to do
    const again = await T.run(["pause-all", "--json", "--dry-run"], { dep: f.accepted });
    expect(again.json.calls).to.deep.equal([]);
    expect(again.code).to.equal(0);
  });

  it("unpause-all is refused while a precondition fails: no decision recorded; an extra PAUSER_ROLE holder (rotate first); stranded EDSD locks (supply identity)", async function () {
    const f = await loadFixture(base);
    for (const c of [f.edsd, f.gate, f.settlement, f.energyApp, f.burnReserve]) await c.connect(f.guardian).pause();
    const noDecision = await T.run(["unpause-all", "--json", "--from-block", "0"], { dep: f.accepted });
    expect(noDecision.code).to.equal(4);
    expect(noDecision.json.preconditions.filter((p) => !p.ok).map((p) => p.id)).to.deep.equal(["U1"]);
    await f.edsd.connect(f.safe).grantRole(await f.edsd.PAUSER_ROLE(), f.stranger.address);
    const extra = await T.run(["unpause-all", "--json", "--from-block", "0", "--decision", "INC-9"], { dep: f.accepted });
    expect(extra.code).to.equal(4);
    expect(extra.json.preconditions.filter((p) => !p.ok).map((p) => p.id)).to.deep.equal(["U3"]);
    expect(extra.json.preconditions.find((p) => p.id === "U3").text).to.include(f.stranger.address);
    await f.edsd.connect(f.safe).revokeRole(await f.edsd.PAUSER_ROLE(), f.stranger.address);
    await f.edsd.connect(f.safe).revokeRole(await f.edsd.CONTROLLER_ROLE(), await f.settlement.getAddress());
    const stranded = await T.run(["unpause-all", "--json", "--from-block", "0", "--decision", "INC-9"], { dep: f.accepted });
    expect(stranded.code).to.equal(4);
    expect(stranded.json.preconditions.filter((p) => !p.ok).map((p) => p.id)).to.deep.equal(["U4"]);
    // single-contract mode: the EDSD precondition does not apply to the gate alone
    const gateOnly = await T.run(["unpause-all", "--json", "--from-block", "0", "--decision", "INC-9", "--only", "PoVGate"], { dep: f.accepted });
    expect(gateOnly.code).to.equal(0);
    expect(gateOnly.json.calls.map((c) => c.contract)).to.deep.equal(["PoVGate"]);
    for (const c of [f.edsd, f.gate, f.settlement, f.energyApp, f.burnReserve]) expect(await c.paused()).to.equal(true);
  });

  it("unpause-all writes the admin's Safe batch in the runbook's order (money last), well-formed, its calldata decoding to the planned calls; sent by the admin it unpauses everything as the dry run said", async function () {
    const f = await loadFixture(base);
    await T.run(["pause-all", "--send"], { dep: f.accepted, signers: { l2: f.guardian } });
    const file = T.tmpFile("unpause.json");
    const plan = await T.run(["unpause-all", "--json", "--from-block", "0", "--decision", "INC-9", "--safe-batch", file], { dep: f.accepted });
    expect(plan.code).to.equal(0);
    expect(plan.json.calls.map((c) => c.contract)).to.deep.equal(UNPAUSE);
    expect(plan.json.safeBatches).to.have.length(1);
    const batch = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(batch.version).to.equal("1.0");
    expect(batch.chainId).to.equal("741");
    expect(batch.meta.createdFromSafeAddress).to.equal(f.safe.address);
    expect(batch.transactions).to.have.length(5);
    // loads in the Transaction Builder without error or warning (its import rules and checksum)
    const check = require("../../script/ops/lib/txbuilder").validateBatchFile(fs.readFileSync(file, "utf8"), { chainId: "741", safe: f.safe.address });
    expect(check.errors).to.deep.equal([]);
    expect(batch.meta.checksum).to.equal(check.checksum);
    for (const t of batch.transactions) {
      expect(Object.keys(t).sort()).to.deep.equal(["contractInputsValues", "contractMethod", "data", "to", "value"]);
      expect(t.value).to.equal("0");
      expect(t.data).to.equal(unpauseData);
    }
    const decoded = T.ops().calls.decodeSafeBatch(batch, T.getAbis(), T.contractsByAddress(f.accepted));
    expect(decoded.map((d) => `${d.contract}.${d.fn}`)).to.deep.equal(UNPAUSE.map((n) => `${n}.unpause`));
    expect(decoded.map((d) => d.to)).to.deep.equal(plan.json.calls.map((c) => c.target));
    // the guardian cannot send it
    expect((await T.run(["unpause-all", "--send", "--from-block", "0", "--decision", "INC-9"], { dep: f.accepted, signers: { l2: f.guardian } })).code).to.equal(4);
    const sent = await T.run(["unpause-all", "--json", "--send", "--from-block", "0", "--decision", "INC-9"], { dep: f.accepted, signers: { l2: f.safe } });
    expect(sent.code).to.equal(0);
    await expectSentAsPlanned(plan.json.calls, sent.json.results);
    expect(await pausedState(f)).to.deep.equal([false, false, false, false, false]);
    // and the system works again: a milestone settles
    await T.settleOk(f, T.id("ops-tools.pause"), f.purposes.ON_BOARD);
  });

  it("single-contract mode: --only BurnReserve pauses and unpauses that contract alone", async function () {
    const f = await loadFixture(base);
    const p = await T.run(["pause-all", "--json", "--send", "--only", "BurnReserve"], { dep: f.accepted, signers: { l2: f.guardian } });
    expect(p.code).to.equal(0);
    expect(p.json.calls.map((c) => c.contract)).to.deep.equal(["BurnReserve"]);
    expect(await pausedState(f)).to.deep.equal([false, false, false, false, true]);
    const u = await T.run(["unpause-all", "--json", "--send", "--only", "BurnReserve", "--from-block", "0", "--decision", "INC-10"], { dep: f.accepted, signers: { l2: f.safe } });
    expect(u.code).to.equal(0);
    expect(await f.burnReserve.paused()).to.equal(false);
    expect((await T.run(["pause-all", "--only", "Nope"], { dep: f.accepted })).code).to.equal(2);
  });

  it("with a bridge section: L1EDSD is paused last by the L1 guardian, unpaused last by the L1 admin; without an L1 pauser it is reported as remaining unpaused and the run exits 1", async function () {
    const f = await loadFixture(withL1);
    const { b } = f;
    const dry = await T.run(["pause-all", "--json"], { dep: f.depL1 });
    expect(dry.json.calls.map((c) => c.contract)).to.deep.equal([...PAUSE, "L1EDSD"]);
    expect(dry.json.calls[5]).to.include({ chain: "l1", sender: b.guardian.address, calldata: pauseData });
    // L1 key missing: L2 paused, L1EDSD reported
    const noL1Key = await T.run(["pause-all", "--json", "--send"], { dep: f.depL1, signers: { l2: f.guardian } });
    expect(noL1Key.code).to.equal(1);
    expect(noL1Key.json.findings.map((x) => x.message)).to.deep.equal([`L1EDSD remains UNPAUSED: no L1 key (--l1-key-env/EDMA_OPS_L1_KEY or --l1-keystore)`]);
    const l1 = await T.run(["pause-all", "--json", "--send"], { dep: f.depL1, signers: { l2: f.guardian, l1: b.guardian } });
    expect(l1.code).to.equal(0);
    expect(await b.l1Edsd.paused()).to.equal(true);
    // unpause: two Safe batches, L2 admin and L1 admin
    const file = T.tmpFile("unpause.json");
    const plan = await T.run(["unpause-all", "--json", "--from-block", "0", "--l1-from-block", "0", "--decision", "INC-11", "--safe-batch", file],
      { dep: f.depL1 });
    expect(plan.code).to.equal(0);
    expect(plan.json.calls.map((c) => c.contract)).to.deep.equal([...UNPAUSE, "L1EDSD"]);
    expect(plan.json.safeBatches.map((w) => [w.chain, w.sender, w.count])).to.deep.equal([["l2", f.safe.address, 5], ["l1", b.admin.address, 1]]);
    for (const w of plan.json.safeBatches) expect(fs.existsSync(w.file)).to.equal(true);
    const sent = await T.run(["unpause-all", "--json", "--send", "--from-block", "0", "--l1-from-block", "0", "--decision", "INC-11"],
      { dep: f.depL1, signers: { l2: f.safe, l1: b.admin } });
    expect(sent.code).to.equal(0);
    expect(await b.l1Edsd.paused()).to.equal(false);
    // no L1 pauser: the plan says why and exits 1
    await b.l1Edsd.connect(b.admin).revokeRole(await b.l1Edsd.PAUSER_ROLE(), b.guardian.address);
    const noPauser = await T.run(["pause-all", "--json", "--only", "L1EDSD"], { dep: f.depL1 });
    expect(noPauser.code).to.equal(1);
    expect(noPauser.json.skipped[0].reason).to.match(/does not hold L1EDSD.PAUSER_ROLE/);
  });
});
