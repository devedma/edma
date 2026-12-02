// The keeper's wave-8 duties against the real contracts on the Hardhat network:
//   · "delivered" is decided with PoVMirror.storedStatusOf: a superseded record reads REVOKED
//     through statusOf, yet its revocation must still be carried to L1;
//   · EDM burns: after BurnReserve.BuybackClosed with L2EDM as the reserve's EDM, the keeper
//     calls L2EDM.reportBurned and carries the report to L1EDMBurnLedger, under its budget rails;
//   · alerts: a bridge withdrawal of EDSD that failed in the L1 messenger, and
//     L1EDSD.totalSupply() above the EDSD the L2StandardBridge holds in escrow.
// "L1" and "L2" are one chain; MockCrossDomainMessenger pairs play the messengers (one pair for
// the export, one for the bridge tokens — test/export and test/bridge fixtures) and
// test/keeper/_mock-transport.js plays the portal stages. Also the pure helpers of lib.js.
//
//   scripts/docker-hardhat.sh --only "src test script" -- test test/keeper/keeper.bridge.test.js
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { loadFixture, mine } = require("@nomicfoundation/hardhat-network-helpers");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { deployExport, passClaim, revoke, id, RecordStatus } = require("../export/_fixture");
const { deployWithReserve, u, e } = require("../bridge/_fixture");
const K = require("../../script/keeper/lib");
const { Keeper } = require("../../script/keeper/keeper");
const { MockMessengerTransport } = require("./_mock-transport");

const MNEMONIC = "test test test test test test test test test test test junk";
const wallet = (i) => ethers.HDNodeWallet.fromPhrase(MNEMONIC, undefined, `m/44'/60'/0'/0/${i}`).connect(ethers.provider);
const KEY = 17;

async function deployAll() {
  const x = await deployExport();
  const token = await (await ethers.getContractFactory("ExportTestToken")).deploy();
  const b = await deployWithReserve();
  return { x: { ...x, token }, b };
}

/// A keeper over both fixtures. `bridge` overrides the bridge addresses it is given.
async function start(f, { env = {}, bridge = {} } = {}) {
  const { x, b } = f;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "keeper-bridge-"));
  const w = { logs: [], clock: { t: (await ethers.provider.getBlock("latest")).timestamp }, l1: { provers: [], needsResolve: false, proposalReady: true } };
  w.sync = async () => (w.clock.t = (await ethers.provider.getBlock("latest")).timestamp);
  const cfg = K.loadConfig({
    env: {
      EDMA_KEEPER_STATE: path.join(dir, "state.json"), EDMA_KEEPER_SAFETY: "latest", EDMA_KEEPER_SWEEP_SECONDS: "0",
      EDMA_KEEPER_RESOLVE_GRACE_SECONDS: "0", ...env,
    },
  });
  const k = wallet(KEY);
  const keeper = new Keeper({
    cfg, l1: ethers.provider, l2: ethers.provider, keyL1: k, keyL2: k, secrets: [k.privateKey],
    addresses: {
      exporter: await x.exporter.getAddress(), gate: await x.gate.getAddress(), mirror: await x.mirror.getAddress(), startBlock: 0,
      bridge: { edsd: b.addr.edsd, l1Edsd: b.addr.l1Edsd, l2Edm: b.addr.l2Edm, burnReserve: b.addr.reserve, l2StandardBridge: b.addr.l2Bridge, ...bridge },
    },
    now: () => w.clock.t, log: (line) => w.logs.push(line),
    makeTransport: (signer) => new MockMessengerTransport({
      provider: ethers.provider, signer, l1Messenger: x.l1Messenger, l2Messenger: x.l2Messenger, token: x.token, mirror: x.mirror,
      world: w.l1, bridgeL1Messenger: b.l1Messenger, bridgeL2Messenger: b.l2Messenger, l2Bridge: b.l2Bridge,
    }),
  });
  await keeper.init();
  keeper.address = k.address;
  return { keeper, w };
}

async function runToEnd(w, keeper, max = 8) {
  const out = [];
  for (let i = 0; i < max; i++) {
    await w.sync();
    out.push(await keeper.tick());
    if (keeper.pendingCount() === 0) break;
  }
  return out;
}

describe("keeper: wave-8 duties (storedStatusOf, EDM burn reports, bridge alerts)", function () {
  describe("delivery is decided with storedStatusOf", function () {
    /// Record A of a subject is exported (VALID on L1), revoked on L2 (nothing sent yet), then a
    /// new record B of the same subject is verified and exported: on L1, A is superseded by B, so
    /// its statusOf reads REVOKED although no revocation was delivered (storedStatusOf VALID).
    async function supersededSetup(x, tag) {
      const subject = id(`keeper.superseded.${tag}`);
      const older = await passClaim(x, { subject, factHash: id(`keeper.superseded.${tag}.fact1`) });
      let index = await x.l2Messenger.sentCount();
      await x.exporter.exportRecord(older, x.MIN_RECORD_GAS);
      await x.relay(index);
      await revoke(x, older);
      await network.provider.send("evm_increaseTime", [30]);
      await mine(1);
      const newer = await passClaim(x, { subject, factHash: id(`keeper.superseded.${tag}.fact2`) });
      index = await x.l2Messenger.sentCount();
      await x.exporter.exportRecord(newer, x.MIN_RECORD_GAS);
      await x.relay(index);
      expect(await x.mirror.isSuperseded(older)).to.equal(true);
      expect(await x.mirror.statusOf(older)).to.equal(RecordStatus.REVOKED);
      expect(await x.mirror.storedStatusOf(older)).to.equal(RecordStatus.VALID);
      return { older, newer };
    }

    it("a superseded record (statusOf already REVOKED on L1) still gets its revocation carried to L1", async function () {
      const f = await loadFixture(deployAll);
      const { x } = f;
      const { older, newer } = await supersededSetup(x, "carry");
      const { keeper, w } = await start(f);
      await runToEnd(w, keeper);

      expect(await x.mirror.storedStatusOf(older)).to.equal(RecordStatus.REVOKED);
      const msgs = Object.values(keeper.state.messages).filter((m) => m.recordId === older.toLowerCase() && m.kind === "status");
      expect(msgs).to.have.length(1);
      expect(msgs[0]).to.include({ stage: "done", doneBy: "l1" });
      // It was really carried: proven and finalized by this keeper, not just declared done.
      expect(msgs[0].txs.map((t) => t.action)).to.include.members(["prove", "finalize"]);
      expect(keeper.state.counters.delivered).to.equal(1);
      // The newer record is untouched and still VALID on both sides.
      expect(await x.mirror.storedStatusOf(newer)).to.equal(RecordStatus.VALID);
      expect(keeper.health().status).to.equal("ok");
    });

    it("the sweep compares the gate with storedStatusOf: a revocation sent but not on L1 is not 'in sync' for a superseded record", async function () {
      const f = await loadFixture(deployAll);
      const { x } = f;
      const { older, newer } = await supersededSetup(x, "sweep");
      await x.exporter.exportStatus(older, 250000); // somebody exported the status; nobody relayed it
      const { keeper, w } = await start(f, { env: { EDMA_KEEPER_FOREIGN_GRACE_SECONDS: "3600" } });
      await w.sync();
      await keeper.tick({ sweep: true });
      const d = keeper.state.sweep.drift.find((r) => r.recordId === older.toLowerCase());
      expect(d, "the superseded record is reported as drift").to.not.equal(undefined);
      expect(d.kind).to.be.oneOf(["in_flight", "undelivered"]);
      expect(d.mirror).to.equal("VALID");
      expect(keeper.state.sweep.drift.find((r) => r.recordId === newer.toLowerCase())).to.equal(undefined);
    });
  });

  describe("EDM burn reports", function () {
    async function buyback(b, n = 1, edsd = 1000, edm = 4000) {
      await b.reserve.connect(b.operator).openBuyback(u(edsd), b.offRamp.address, id(`keeper.buyback.${n}`));
      await b.reserve.connect(b.operator).closeBuyback(n, e(edm), id(`keeper.fills.${n}`));
    }

    it("after BuybackClosed it reports the L2EDM counter and carries the report to L1EDMBurnLedger", async function () {
      const f = await loadFixture(deployAll);
      const { b } = f;
      const { keeper, w } = await start(f, { env: { EDMA_KEEPER_REPORT_BURNS: "1" } });
      expect((await keeper.tick()).burnReports).to.equal(0); // no buyback yet: nothing to report
      await buyback(b, 1);
      expect(await b.l2Edm.totalBurned()).to.equal(e(4000));
      expect(await b.ledger.burnedOnL2()).to.equal(0n);

      await runToEnd(w, keeper);
      expect(await b.l2Edm.lastReportedBurned()).to.equal(e(4000));
      expect(await b.ledger.burnedOnL2()).to.equal(e(4000));
      const reports = Object.values(keeper.state.burns);
      expect(reports).to.have.length(1);
      expect(reports[0]).to.include({ kind: "burn-report", nonce: e(4000).toString(), stage: "done", doneBy: "l1", own: true });
      expect(reports[0].txs.map((t) => t.action)).to.include.members(["prove", "finalize"]);
      expect(keeper.state.counters).to.include({ buybacksSeen: 1, burnReportsSent: 1, burnReportsDelivered: 1 });
      // The report and the L1 steps went through the budget rails: all in the spend ledger.
      expect(keeper.state.ledger.map((l) => `${l.chain}:${l.action}`)).to.include.members(["l2:reportBurned", "l1:prove", "l1:finalize"]);
      expect(keeper.health().bridge.burns).to.include({ due: false, delivered: 1 });

      // Nothing new burned: no second report.
      await w.sync();
      expect((await keeper.tick()).burnReports).to.equal(0);
      // A second buyback: one more report, the ledger follows.
      await buyback(b, 2, 1000, 3000);
      await runToEnd(w, keeper);
      expect(await b.ledger.burnedOnL2()).to.equal(e(7000));
      expect(keeper.state.counters.burnReportsSent).to.equal(2);
    });

    it("a report somebody else sent is carried too; only the highest open report is driven", async function () {
      const f = await loadFixture(deployAll);
      const { b } = f;
      // No grace for somebody else's report (the default leaves it 600 s to its sender's keeper).
      const { keeper, w } = await start(f, { env: { EDMA_KEEPER_REPORT_BURNS: "0", EDMA_KEEPER_FOREIGN_GRACE_SECONDS: "0" } });
      await buyback(b, 1);
      await b.l2Edm.connect(b.stranger).reportBurned(400000); // 4000
      await buyback(b, 2, 1000, 3000);
      await b.l2Edm.connect(b.stranger).reportBurned(400000); // 7000
      await runToEnd(w, keeper);
      expect(await b.ledger.burnedOnL2()).to.equal(e(7000));
      const byTotal = Object.fromEntries(Object.values(keeper.state.burns).map((m) => [m.nonce, m]));
      expect(byTotal[e(7000).toString()]).to.include({ stage: "done", doneBy: "l1", own: false });
      expect(byTotal[e(4000).toString()]).to.include({ stage: "done", doneBy: "a higher report" });
      expect(byTotal[e(4000).toString()].txs).to.deep.equal([]); // never paid for
      expect(keeper.state.counters.burnReportsSent).to.equal(0); // reportBurns off: it sent none itself
    });

    it("the L2 spend rail stops the report; nothing is sent while it is hit", async function () {
      const f = await loadFixture(deployAll);
      const { b } = f;
      const { keeper, w } = await start(f, { env: { EDMA_KEEPER_REPORT_BURNS: "1", EDMA_KEEPER_MAX_L2_SPEND_PER_DAY_ETH: "0.000000000000000001" } });
      await buyback(b, 1);
      const nonce = await ethers.provider.getTransactionCount(keeper.address);
      await w.sync();
      await keeper.tick();
      expect(await ethers.provider.getTransactionCount(keeper.address)).to.equal(nonce);
      expect(keeper.state.counters.budgetRefusals).to.be.greaterThan(0);
      expect(keeper.state.burnDue).to.equal(true); // still due: it is retried when the rail allows
      expect(await b.l2Edm.lastReportedBurned()).to.equal(0n);
    });

    it("refuses to start with reportBurns on and no burn ledger, or no L2EDM", async function () {
      const f = await loadFixture(deployAll);
      let error = null;
      try {
        await start(f, { env: { EDMA_KEEPER_REPORT_BURNS: "1" }, bridge: { l2Edm: null } });
      } catch (err) {
        error = err;
      }
      expect(error && error.message).to.match(/no L2EDM address/);
    });
  });

  describe("work classes: revocations before burn reports, and a reserve for them", function () {
    async function buyback(b, n = 1, edsd = 1000, edm = 4000) {
      await b.reserve.connect(b.operator).openBuyback(u(edsd), b.offRamp.address, id(`keeper.classes.buyback.${n}`));
      await b.reserve.connect(b.operator).closeBuyback(n, e(edm), id(`keeper.classes.fills.${n}`));
    }
    /// A record VALID on both sides, revoked on L2, its status exported by somebody else (not relayed).
    async function revokedAndExported(x, tag) {
      const recordId = await passClaim(x, { subject: id(`keeper.classes.${tag}`), factHash: id(`keeper.classes.${tag}.fact`) });
      const index = await x.l2Messenger.sentCount();
      await x.exporter.exportRecord(recordId, x.MIN_RECORD_GAS);
      await x.relay(index);
      await revoke(x, recordId);
      await x.exporter.exportStatus(recordId, 250000);
      return recordId;
    }
    const later = async (w, seconds) => {
      await network.provider.send("evm_increaseTime", [seconds]);
      await mine(1);
      await w.sync();
    };

    it("in one pass the revocation's L1 steps are sent before the burn report's", async function () {
      const f = await loadFixture(deployAll);
      const { x, b } = f;
      const recordId = await revokedAndExported(x, "order");
      await buyback(b, 1);
      await b.l2Edm.connect(b.stranger).reportBurned(400000);
      const { keeper, w } = await start(f, { env: { EDMA_KEEPER_FOREIGN_GRACE_SECONDS: "0" } });
      await w.sync();
      await keeper.tick();
      expect(await x.mirror.storedStatusOf(recordId)).to.equal(RecordStatus.REVOKED);
      expect(await b.ledger.burnedOnL2()).to.equal(e(4000));
      // The ledger lists the transactions in the order they were sent.
      expect(keeper.state.ledger.map((l) => `${l.chain}:${l.action}:${l.cls}`)).to.deep.equal([
        "l1:prove:urgent", "l1:finalize:urgent", "l1:prove:deferrable", "l1:finalize:deferrable",
      ]);
      const status = Object.values(keeper.state.messages).find((m) => m.recordId === recordId.toLowerCase() && m.kind === "status");
      expect(status.cls).to.equal("urgent");
    });

    it("a burn report does not use the daily budget a pending revocation needs; it goes once the revocation is delivered", async function () {
      const f = await loadFixture(deployAll);
      const { x, b } = f;
      const recordId = await revokedAndExported(x, "reserve");
      // The revocation's message is somebody else's: the keeper leaves it to its sender for an hour,
      // and keeps a reserve for it meanwhile — here 10^12 gas a revocation, far above the 1 ETH day.
      const { keeper, w } = await start(f, { env: { EDMA_KEEPER_REPORT_BURNS: "1", EDMA_KEEPER_FOREIGN_GRACE_SECONDS: "3600", EDMA_KEEPER_L1_URGENT_RESERVE_GAS: "1000000000000" } });
      await buyback(b, 1);
      await runToEnd(w, keeper, 3);
      expect(await b.l2Edm.lastReportedBurned()).to.equal(e(4000)); // the L2 step went (nothing urgent pending on L2)
      expect(await b.ledger.burnedOnL2()).to.equal(0n);
      const [report] = Object.values(keeper.state.burns);
      expect(report.blocker).to.match(/^budget: L1 spend in the last 24 h is 0 ETH; this deferrable transaction could add [\d.]+, and [\d.]+ ETH are reserved for 1 pending revocation\(s\): together they pass the daily limit of 1 ETH$/);
      expect(keeper.state.ledger.filter((l) => l.chain === "l1")).to.deep.equal([]);
      const h = keeper.health();
      expect(h.budget.l1.urgent.pending).to.equal(1);
      expect(Number(h.budget.l1.urgent.reserveEth)).to.be.greaterThan(1);
      expect(K.renderMetrics(h)).to.match(/edma_keeper_urgent_reserve_ether\{chain="l1"\} [1-9]/);

      // The grace period is over: the keeper delivers the revocation itself; the reserve is free; the report follows.
      // (The grace is per step: an hour before the proof, another before the finalize.)
      await later(w, 3601);
      await runToEnd(w, keeper, 2);
      expect(await b.ledger.burnedOnL2()).to.equal(0n); // proven, not yet delivered: still reserved
      await later(w, 3601);
      await runToEnd(w, keeper);
      expect(await x.mirror.storedStatusOf(recordId)).to.equal(RecordStatus.REVOKED);
      expect(await b.ledger.burnedOnL2()).to.equal(e(4000));
      expect(keeper.state.ledger.filter((l) => l.chain === "l1").map((l) => `${l.action}:${l.cls}`)).to.deep.equal([
        "prove:urgent", "finalize:urgent", "prove:deferrable", "finalize:deferrable",
      ]);
      expect(keeper.health().budget.l1.urgent).to.deep.include({ pending: 0, reserveWei: "0" });
    });

    it("a burn report does not use the balance a pending revocation needs", async function () {
      const f = await loadFixture(deployAll);
      const { x, b } = f;
      await revokedAndExported(x, "balance");
      // Daily rails off (and with them the emergency ceiling); a reserve far above any balance.
      const { keeper, w } = await start(f, { env: {
        EDMA_KEEPER_REPORT_BURNS: "1", EDMA_KEEPER_FOREIGN_GRACE_SECONDS: "3600", EDMA_KEEPER_MAX_L1_SPEND_PER_DAY_ETH: "0",
        EDMA_KEEPER_L1_URGENT_RESERVE_GAS: "1000000000000000",
      } });
      await buyback(b, 1);
      await runToEnd(w, keeper, 3);
      const [report] = Object.values(keeper.state.burns);
      expect(report.blocker).to.match(/^budget: L1 balance [\d.]+ ETH cannot cover this deferrable transaction of up to [\d.]+ ETH while [\d.]+ ETH are reserved for 1 pending revocation\(s\)$/);
      expect(keeper.state.ledger.filter((l) => l.chain === "l1")).to.deep.equal([]);
      expect(keeper.health().budget.l1.urgent.emergencyCeilingPerDayEth).to.equal("0");
    });
  });

  describe("bridge alerts", function () {
    it("an EDSD withdrawal that failed on L1 raises an alert until it is replayed", async function () {
      const f = await loadFixture(deployAll);
      const { b } = f;
      const { keeper, w } = await start(f);
      await b.mintFree(b.alice, u(100));
      const index = await b.edsdOut(b.alice, u(100));
      await b.l1Edsd.connect(b.guardian).pause();
      await b.relayToL1(index); // L1EDSD.mint reverts while paused: the messenger records a failure
      expect(await b.l1Messenger.failedMessages(index)).to.equal(true);

      await w.sync();
      await keeper.tick();
      const alerts = keeper.state.alerts.map((a) => a.kind);
      expect(alerts).to.deep.equal(["bridge_message_failed"]);
      expect(keeper.state.alerts[0].detail).to.match(/USDvf bridge withdrawal of 100 to .* FAILED/);
      const h = keeper.health();
      expect(h.status).to.equal("degraded");
      expect(h.problems.join(" ")).to.match(/must be replayed/);
      expect(K.renderMetrics(h)).to.include('edma_keeper_bridge_alerts{kind="bridge_message_failed"} 1');

      await b.l1Edsd.connect(b.admin).unpause();
      await b.relayToL1(index); // replay
      await w.sync();
      await keeper.tick();
      expect(keeper.state.alerts).to.deep.equal([]);
      expect(keeper.state.bridgeCheck).to.include({ l1EdsdSupply: u(100).toString(), escrow: u(100).toString(), failed: 0 });
      expect(keeper.health().status).to.equal("ok");
    });

    it("L1EDSD supply above the L2 escrow is a failing alert", async function () {
      const f = await loadFixture(deployAll);
      const { b } = f;
      await b.mintFree(b.alice, u(250));
      await b.relayToL1(await b.edsdOut(b.alice, u(250)));
      expect(await b.l1Edsd.totalSupply()).to.equal(u(250));
      // Against the real L2 bridge: in balance.
      const ok = await start(f);
      await ok.w.sync();
      await ok.keeper.tick();
      expect(ok.keeper.state.alerts).to.deep.equal([]);
      // Against a bridge that holds nothing for L1EDSD (what a broken escrow would look like).
      const empty = await (await ethers.getContractFactory("MockStandardBridge")).deploy(await b.l2Messenger.getAddress());
      const bad = await start(f, { bridge: { l2StandardBridge: await empty.getAddress() } });
      await bad.w.sync();
      await bad.keeper.tick();
      expect(bad.keeper.state.alerts.map((a) => a.kind)).to.deep.equal(["l1edsd_supply_exceeds_escrow"]);
      const h = bad.keeper.health();
      expect(h.status).to.equal("failing");
      expect(h.failing.join(" ")).to.match(/L1EDSD.totalSupply\(\) 250 is above the USDvf the L2StandardBridge holds for it \(0\)/);
    });
  });
});

describe("keeper: USDvf closed loop (D-30) — no L1EDSD", function () {
  it("loadAddresses: a deployment whose bridge section has L1EDSD null (and edsd null) loads; l1Edsd stays null, the EDM leg is kept", function () {
    const { loadAddresses } = require("../../script/keeper/keeper");
    const a = (n) => "0x" + String(n).repeat(40);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "keeper-closed-"));
    const file = path.join(dir, "addresses.json");
    fs.writeFileSync(file, JSON.stringify({
      chainId: 741, blockNumber: 5, contracts: { EDSD: a(1), PoVGate: a(2), BurnReserve: a(3) },
      export: { exporter: a(4), mirror: a(5), l1: { messenger: a(6), chainId: 900 } },
      bridge: { L1EDSD: null, edsd: null, L1EDM: a(7), L2EDM: a(8), L1EDMBurnLedger: a(9), l2StandardBridge: "0x4200000000000000000000000000000000000010" },
      closedLoop: { transfersOpen: false, participants: [a(3)] },
    }));
    const got = loadAddresses({ ...K.loadConfig({}), deployment: file });
    expect(got.bridge).to.include({ l1Edsd: null, edsd: a(1), l2Edm: a(8), burnReserve: a(3) });
  });

  it("a keeper without L1EDSD ticks cleanly: no supply check (null in bridge.check), no alert, health ok; an EDM withdrawal is still watched", async function () {
    const f = await loadFixture(deployAll);
    const { b } = f;
    const { keeper, w } = await start(f, { bridge: { l1Edsd: null } });
    expect(keeper.l1Edsd).to.equal(null);
    await w.sync();
    await keeper.tick();
    expect(keeper.state.alerts).to.deep.equal([]);
    expect(keeper.state.bridgeCheck).to.include({ l1EdsdSupply: null, escrow: null, failed: 0 });
    expect(keeper.health().status).to.equal("ok");
    expect(keeper.health().bridge.alerts).to.deep.equal([]);
    expect(b.addr.l1Edsd).to.be.a("string"); // the fixture has one; the keeper was simply not told
  });
});

describe("keeper lib: burn reports and bridge alerts (pure)", function () {
  it("burnReportDue: only when triggered and the counter is ahead", function () {
    expect(K.burnReportDue({ totalBurned: 5n, lastReportedBurned: 4n, triggered: true })).to.equal(true);
    expect(K.burnReportDue({ totalBurned: 5n, lastReportedBurned: 5n, triggered: true })).to.equal(false);
    expect(K.burnReportDue({ totalBurned: 5n, lastReportedBurned: 4n, triggered: false })).to.equal(false);
    expect(K.burnReportDue({ totalBurned: "10", lastReportedBurned: "9", triggered: 1 })).to.equal(true);
  });

  it("planBurnReports: the highest report above the ledger is driven, lower ones superseded or done", function () {
    const r = (key, total) => ({ key, total });
    expect(K.planBurnReports([r("a", 4), r("b", 7), r("c", 9)], 5)).to.deep.equal({ drive: "c", done: ["a"], superseded: ["b"] });
    expect(K.planBurnReports([r("a", 4), r("b", 7)], 7)).to.deep.equal({ drive: null, done: ["b", "a"], superseded: [] });
    expect(K.planBurnReports([], 0)).to.deep.equal({ drive: null, done: [], superseded: [] });
  });

  it("bridgeAlerts: supply above escrow is failing; a failed, unrelayed message is a problem", function () {
    expect(K.bridgeAlerts({ l1EdsdSupply: 10n, escrow: 10n })).to.deep.equal([]);
    expect(K.bridgeAlerts({})).to.deep.equal([]);
    const [a] = K.bridgeAlerts({ l1EdsdSupply: 11_000000n, escrow: 10_000000n });
    expect(a).to.include({ kind: "l1edsd_supply_exceeds_escrow", severity: "failing" });
    expect(a.detail).to.include("11 is above").and.to.include("(10)");
    const watch = [
      { label: "EDSD bridge withdrawal of 1", l2TxHash: "0x01", failed: true, relayed: false },
      { label: "EDM bridge withdrawal of 2", l2TxHash: "0x02", failed: true, relayed: true }, // replayed since
      { label: "EDSD bridge withdrawal of 3", l2TxHash: "0x03", failed: false, relayed: false }, // not finalized yet
    ];
    const alerts = K.bridgeAlerts({ watch });
    expect(alerts).to.have.length(1);
    expect(alerts[0]).to.include({ kind: "bridge_message_failed", severity: "problem" });
    expect(alerts[0].detail).to.include("0x01");
  });

  it("loadConfig: the bridge options, their checks and defaults", function () {
    const c = K.loadConfig({});
    expect(c).to.include({ reportBurns: false, bridgeChecks: true, burnReportGasLimit: 400000, finalizeGas: "estimate", l2StandardBridge: "0x4200000000000000000000000000000000000010" });
    const d = K.loadConfig({ env: { EDMA_KEEPER_REPORT_BURNS: "yes", EDMA_KEEPER_L2_EDM: "0x" + "11".repeat(20), EDMA_KEEPER_BURN_REPORT_GAS_LIMIT: "500000", EDMA_KEEPER_FINALIZE_GAS: "floor" } });
    expect(d).to.include({ reportBurns: true, l2Edm: "0x" + "11".repeat(20), burnReportGasLimit: 500000, finalizeGas: "floor" });
    expect(() => K.loadConfig({ env: { EDMA_KEEPER_BURN_REPORT_GAS_LIMIT: "399999" } })).to.throw(/at least 400000/);
    expect(() => K.loadConfig({ env: { EDMA_KEEPER_FINALIZE_GAS: "cheap" } })).to.throw(/finalizeGas must be/);
    expect(() => K.loadConfig({ env: { EDMA_KEEPER_L1_EDSD: "0x1234" } })).to.throw(/l1Edsd must be an address/);
  });

  it("buildHealth: alerts land in failing / problems and in the bridge section; an old state file loads", function () {
    const now = 1_800_000_000;
    const cfg = K.loadConfig({});
    const st = K.emptyState(null);
    st.alerts = [{ kind: "l1edsd_supply_exceeds_escrow", severity: "failing", detail: "X" }, { kind: "bridge_message_failed", severity: "problem", detail: "Y" }];
    const h = K.buildHealth(st, { now, startedAt: now, address: {}, limits: cfg.limits, config: cfg, l1: {}, l2: {}, lastTick: { at: now } });
    expect(h.status).to.equal("failing");
    expect(h.failing).to.include("X");
    expect(h.problems).to.include("Y");
    expect(h.bridge.alerts).to.have.length(2);
    const text = K.renderMetrics(h);
    expect(text).to.include('edma_keeper_bridge_alerts{kind="l1edsd_supply_exceeds_escrow"} 1');
    expect(text).to.include("edma_keeper_burn_reports_sent_total 0");
    // A state file of the previous keeper (no burns / alerts sections) still loads.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "keeper-old-"));
    const file = path.join(dir, "s.json");
    const old = K.emptyState(null);
    delete old.burns;
    delete old.alerts;
    delete old.bridgeWatch;
    fs.writeFileSync(file, JSON.stringify(old));
    const loaded = K.loadState(file);
    expect(loaded.burns).to.deep.equal({});
    expect(loaded.alerts).to.deep.equal([]);
    expect(loaded.bridgeWatch).to.deep.equal({});
  });
});
