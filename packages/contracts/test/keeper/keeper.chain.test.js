// The revocation keeper (script/keeper/keeper.js) against the real PoV contracts on the Hardhat
// network. "L2" and "L1" are one chain here: the real gate and exporter play L2, the real
// mirror plays L1, MockCrossDomainMessenger plays the messengers and — through
// test/keeper/_mock-transport.js — the portal's prove / wait / finalize / replay stages.
// The keeper code under test is the production code; only the L1 leg (the "transport") is the
// test one. The production L1 leg (transport-op.js over the relayer) is exercised on the devnet.
//
//   scripts/docker-hardhat.sh --only "src test script" -- test test/keeper/keeper.chain.test.js
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { loadFixture, mine, takeSnapshot, setStorageAt } = require("@nomicfoundation/hardhat-network-helpers");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");

const { deployExport, passClaim, revoke, id, RecordStatus } = require("../export/_fixture");
const K = require("../../script/keeper/lib");
const { Keeper, startHttp } = require("../../script/keeper/keeper");
const { MockMessengerTransport, proofSlot, RESOLVE_MARK } = require("./_mock-transport");

const MNEMONIC = "test test test test test test test test test test test junk";
const wallet = (i) => ethers.HDNodeWallet.fromPhrase(MNEMONIC, undefined, `m/44'/60'/0'/0/${i}`).connect(ethers.provider);
const KEY_A = 15, KEY_B = 16;

class Crash extends Error {
  constructor(point) {
    super(`simulated crash at ${point}`);
    this.simulatedCrash = true;
  }
}

async function deploy() {
  const f = await deployExport();
  const token = await (await ethers.getContractFactory("ExportTestToken")).deploy();
  return { ...f, token };
}

let seq = 0;
/// Everything a test needs around the fixture: a clock, a shared "L1 world", log capture.
async function world(f) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "keeper-chain-"));
  const w = {
    f, dir, logs: [], clock: { t: 0 },
    l1: { provers: [], needsResolve: false, proposalReady: true },
    sync: async () => (w.clock.t = (await ethers.provider.getBlock("latest")).timestamp),
    advance: async (seconds) => {
      await network.provider.send("evm_increaseTime", [seconds]);
      await mine(1);
      await w.sync();
    },
  };
  await w.sync();
  return w;
}

/// A keeper process: `state` names its state file (the same name = a restart of the same keeper).
async function start(w, { key = KEY_A, state = "a", env = {}, transport = {}, fault, faultSync } = {}) {
  const f = w.f;
  const stateFile = path.join(w.dir, `${state}.json`);
  const cfg = K.loadConfig({
    env: {
      EDMA_KEEPER_STATE: stateFile, EDMA_KEEPER_STATUS_FILE: path.join(w.dir, `${state}.status.json`), EDMA_KEEPER_SAFETY: "latest",
      EDMA_KEEPER_SWEEP_SECONDS: "0", EDMA_KEEPER_RESOLVE_GRACE_SECONDS: "0", ...env,
    },
  });
  const k = wallet(key);
  const transports = [];
  const keeper = new Keeper({
    cfg, l1: ethers.provider, l2: ethers.provider, keyL1: k, keyL2: k, secrets: [k.privateKey],
    addresses: { exporter: await f.exporter.getAddress(), gate: await f.gate.getAddress(), mirror: await f.mirror.getAddress(), startBlock: 0 },
    now: () => w.clock.t, log: (line) => w.logs.push(`[${state}#${seq}] ${line}`), fault, faultSync,
    makeTransport: (signer) => {
      const t = new MockMessengerTransport({
        provider: ethers.provider, signer, l1Messenger: f.l1Messenger, l2Messenger: f.l2Messenger, token: f.token, mirror: f.mirror,
        world: w.l1, ...transport,
      });
      transports.push(t);
      return t;
    },
  });
  seq += 1;
  await keeper.init();
  keeper.address = k.address;
  keeper.transportUnderTest = transports[0];
  keeper.stateFile = stateFile;
  return keeper;
}

/// Run passes until nothing is pending (or `max` passes). Returns the summaries.
async function runToEnd(w, keepers, max = 8) {
  const list = Array.isArray(keepers) ? keepers : [keepers];
  const out = [];
  for (let i = 0; i < max; i++) {
    await w.sync();
    for (const k of list) out.push(await k.tick());
    if (list.every((k) => k.pendingCount() === 0)) break;
  }
  return out;
}

/// A record that is VALID on L2 and on L1: verified, exported, relayed. Returns its id.
async function exportedRecord(f, tag) {
  const recordId = await passClaim(f, { subject: id(`keeper.${tag}`), factHash: id(`keeper fact.${tag}`) });
  const index = await f.l2Messenger.sentCount();
  await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
  await f.relay(index);
  expect(await f.mirror.isValid(recordId)).to.equal(true);
  return recordId;
}

const statusExports = async (f, recordId) => f.exporter.queryFilter(f.exporter.filters.StatusExported(recordId));
const relayed = async (f) => (await f.l1Messenger.queryFilter(f.l1Messenger.filters.RelayedMessage())).map((e) => e.args.index);
const failedRelays = async (f) => (await f.l1Messenger.queryFilter(f.l1Messenger.filters.FailedRelayedMessage())).map((e) => e.args.index);
const nonceOf = (address) => ethers.provider.getTransactionCount(address);
/// Number of proofs on "L1" for message `index` (see _mock-transport.js: one allowance per prover).
async function proofs(w, index) {
  let n = 0;
  for (const prover of w.l1.provers) if ((await w.f.token.allowance(prover, proofSlot(index))) !== 0n) n += 1;
  return n;
}
const messagesOf = (keeper, recordId) => Object.values(keeper.state.messages).filter((m) => m.recordId === recordId.toLowerCase());

describe("revocation keeper (real contracts, mock messenger for the L1 leg)", function () {
  describe("carrying a revocation", function () {
    it("revocation of an exported record leads to exactly one status export and a mirror that ends REVOKED", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const recordId = await exportedRecord(f, "one");
      const keeper = await start(w);

      // Nothing to do while the record is valid.
      const idle = await keeper.tick();
      expect(idle).to.include({ exportsSent: 0, l1Actions: 0, pending: 0 });
      expect(await nonceOf(keeper.address)).to.equal(0);

      await revoke(f, recordId);
      expect(await f.exporter.isStatusStale(recordId)).to.equal(true);
      const sentBefore = await f.l2Messenger.sentCount();

      await w.sync();
      const first = await keeper.tick();
      expect(first).to.include({ exportsSent: 1 });
      expect(await f.exporter.isStatusStale(recordId)).to.equal(false);
      expect(await f.mirror.isValid(recordId)).to.equal(true); // sent, not yet on L1

      await runToEnd(w, keeper);
      expect(await f.mirror.statusOf(recordId)).to.equal(RecordStatus.REVOKED);
      expect(await f.mirror.isValid(recordId)).to.equal(false);
      expect(await f.mirror.lastNonce(recordId)).to.equal(2);

      // Exactly one status export, one proof, one delivery.
      const exports = await statusExports(f, recordId);
      expect(exports).to.have.length(1);
      expect(exports[0].args.sender).to.equal(keeper.address);
      expect(exports[0].args.status).to.equal(RecordStatus.REVOKED);
      expect(await f.l2Messenger.sentCount()).to.equal(sentBefore + 1n);
      expect(await proofs(w, sentBefore)).to.equal(1);
      expect((await relayed(f)).filter((i) => i === sentBefore)).to.have.length(1);
      expect(await failedRelays(f)).to.have.length(0);

      // Three transactions in all: exportStatus, prove, finalize. Further passes send nothing.
      expect(await nonceOf(keeper.address)).to.equal(3);
      for (let i = 0; i < 3; i++) expect(await keeper.tick()).to.include({ exportsSent: 0, l1Actions: 0, pending: 0 });
      expect(await nonceOf(keeper.address)).to.equal(3);

      const [message] = messagesOf(keeper, recordId).filter((m) => m.kind === "status");
      expect(message).to.include({ stage: "done", own: true, doneBy: "l1", nonce: "2" });
      expect(message.txs.map((t) => t.action)).to.deep.equal(["prove", "finalize"]);
      expect(BigInt(message.l1GasUsed)).to.be.greaterThan(0n);
      expect(keeper.state.counters).to.include({ exportsSent: 1, delivered: 1, revocationsSeen: 1, l1Actions: 2, l1ActionErrors: 0 });
      expect(keeper.state.lastDelivery.recordId).to.equal(recordId.toLowerCase());
    });

    it("needs no role: its key is a stranger to the registry and the gate, and it only ever calls the exporter and the L1 leg", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const recordId = await exportedRecord(f, "norole");
      const keeper = await start(w);
      const k = keeper.address;
      const rec = await f.gate.getRecord(recordId);
      expect(await f.registry.networkAdmin()).to.not.equal(k);
      expect(await f.registry.applicationOwner(rec.appId)).to.not.equal(k);
      expect(await f.registry.guardian()).to.not.equal(k);
      // It cannot revoke (the one privileged act near its job) …
      await expect(f.gate.connect(wallet(KEY_A)).revoke(recordId, "x")).to.be.revertedWithCustomError(f.gate, "NotAuthorizedToRevoke");
      await revoke(f, recordId);
      const from = (await ethers.provider.getBlockNumber()) + 1;
      await runToEnd(w, keeper);
      expect(await f.mirror.isValid(recordId)).to.equal(false);
      // … and everything it sent went to the exporter (L2) or the L1 leg (messenger; the token is the mock's proof marker).
      const allowed = new Set([await f.exporter.getAddress(), await f.l1Messenger.getAddress(), await f.token.getAddress()]);
      const targets = [];
      for (let n = from; n <= (await ethers.provider.getBlockNumber()); n++) {
        const block = await ethers.provider.getBlock(n, true);
        for (const tx of block.prefetchedTransactions) if (tx.from === k) targets.push(tx.to);
      }
      expect(targets).to.have.length(3);
      for (const to of targets) expect(allowed.has(to), to).to.equal(true);
      expect(targets[0]).to.equal(await f.exporter.getAddress());
    });

    it("a record that was never exported is ignored when it is revoked", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const exported = await exportedRecord(f, "exported");
      const never = await passClaim(f, { subject: id("keeper.never"), factHash: id("keeper fact.never") });
      const keeper = await start(w);
      await revoke(f, never);
      const sent = await f.l2Messenger.sentCount();
      await runToEnd(w, keeper, 3);
      expect(await nonceOf(keeper.address)).to.equal(0);
      expect(await f.l2Messenger.sentCount()).to.equal(sent);
      expect(keeper.state.records[never.toLowerCase()]).to.equal(undefined);
      expect(keeper.state.counters.revocationsIgnoredNotExported).to.equal(1);
      expect(keeper.state.counters.revocationsSeen).to.equal(0);
      expect(Object.keys(keeper.state.records)).to.deep.equal([exported.toLowerCase()]);
      expect(await f.exporter.exportCount(never)).to.equal(0);
    });

    it("a record first exported when it was already revoked costs the keeper nothing", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const recordId = await passClaim(f, { subject: id("keeper.late"), factHash: id("keeper fact.late") });
      await revoke(f, recordId);
      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS); // L1 has never seen it as VALID
      const keeper = await start(w);
      await runToEnd(w, keeper, 3);
      expect(await nonceOf(keeper.address)).to.equal(0);
      expect(messagesOf(keeper, recordId).map((m) => m.stage)).to.deep.equal(["ignored"]);
      expect(keeper.pendingCount()).to.equal(0);
    });

    it("several revocations, in one pass each, all arrive; valid neighbours are untouched", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const ids = [];
      for (let i = 0; i < 4; i++) ids.push(await exportedRecord(f, `many.${i}`));
      const keeper = await start(w);
      await revoke(f, ids[0]);
      await revoke(f, ids[2]);
      await revoke(f, ids[3]);
      await runToEnd(w, keeper);
      for (const i of [0, 2, 3]) {
        expect(await f.mirror.statusOf(ids[i])).to.equal(RecordStatus.REVOKED);
        expect(await statusExports(f, ids[i])).to.have.length(1);
      }
      expect(await f.mirror.isValid(ids[1])).to.equal(true);
      expect(await statusExports(f, ids[1])).to.have.length(0);
      expect(await nonceOf(keeper.address)).to.equal(9); // 3 × (export, prove, finalize)
      expect(keeper.state.counters.delivered).to.equal(3);
    });

    it("a flood of exportStatus calls by a stranger does not make the keeper spend L1 gas", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const valid = await exportedRecord(f, "flood.valid");
      const revoked = await exportedRecord(f, "flood.revoked");
      const keeper = await start(w);
      // Statuses of a VALID record: nothing to correct on L1.
      for (let i = 0; i < 3; i++) await f.exporter.connect(f.outsider).exportStatus(valid, f.MIN_STATUS_GAS);
      await runToEnd(w, keeper, 3);
      expect(await nonceOf(keeper.address)).to.equal(0);
      expect(messagesOf(keeper, valid).map((m) => m.stage)).to.deep.equal(["ignored", "ignored", "ignored", "ignored"]);

      // After a revocation the keeper exports once; five more exports by the stranger change nothing.
      await revoke(f, revoked);
      await w.sync();
      await keeper.tick();
      for (let i = 0; i < 5; i++) await f.exporter.connect(f.outsider).exportStatus(revoked, f.MIN_STATUS_GAS);
      await runToEnd(w, keeper);
      expect(await f.mirror.isValid(revoked)).to.equal(false);
      expect(await nonceOf(keeper.address)).to.equal(3);
      const stages = messagesOf(keeper, revoked).sort((a, b) => Number(a.nonce) - Number(b.nonce)).map((m) => `${m.nonce}:${m.stage}:${m.doneBy ?? ""}`);
      expect(stages).to.deep.equal(["1:ignored:", "2:done:l1", "3:superseded:", "4:superseded:", "5:superseded:", "6:superseded:", "7:superseded:"]);
      expect((await relayed(f)).length).to.equal(3); // the two records and one status
      // Even the flood on the still-valid record is harmless when that record is revoked later.
      await revoke(f, valid);
      await runToEnd(w, keeper);
      expect(await f.mirror.isValid(valid)).to.equal(false);
      expect(await nonceOf(keeper.address)).to.equal(6);
    });
  });

  describe("restart in the middle of every stage", function () {
    // Each point is a place where the process dies. "broadcast" points die after the transaction
    // was accepted by the chain and BEFORE anything about it was written to the state file — the
    // worst moment. The others die right after the state was saved.
    const POINTS = [
      ["sync", "l2:exportStatus:broadcast"],
      ["async", "export:broadcast"],
      ["async", "export:mined"],
      ["sync", "l1:prove:broadcast"],
      ["async", "prove:done"],
      ["sync", "l1:finalize:broadcast"],
      ["async", "finalize:done"],
    ];
    for (const [kind, point] of POINTS) {
      it(`killed at ${point}: the next start resumes, with no second export, proof or delivery`, async function () {
        const f = await loadFixture(deploy);
        const w = await world(f);
        const recordId = await exportedRecord(f, `crash.${point}`);
        const index = await f.l2Messenger.sentCount();
        await revoke(f, recordId);

        let died = null;
        const hook = (p) => {
          if (p === point && !died) {
            died = p;
            throw new Crash(p);
          }
        };
        const first = await start(w, kind === "sync" ? { faultSync: hook } : { fault: async (p) => hook(p) });
        for (let i = 0; i < 6 && !died; i++) {
          await w.sync();
          await first.tick().catch((e) => {
            if (!e.simulatedCrash) throw e;
          });
        }
        expect(died, "the crash point was reached").to.equal(point);

        // A new process, the same state file and key.
        const second = await start(w);
        await runToEnd(w, second);
        expect(await f.mirror.statusOf(recordId)).to.equal(RecordStatus.REVOKED);
        expect(await statusExports(f, recordId)).to.have.length(1);
        expect(await f.l2Messenger.sentCount()).to.equal(index + 1n);
        expect(await proofs(w, index)).to.equal(1);
        expect((await relayed(f)).filter((i) => i === index)).to.have.length(1);
        expect(await failedRelays(f)).to.have.length(0);
        expect(await nonceOf(second.address)).to.equal(3); // export, prove, finalize — none twice
        expect(second.pendingCount()).to.equal(0);
        expect(second.state.counters.delivered).to.equal(1);
      });
    }

    it("killed with an empty state after everything was done: a fresh state file leads to no transaction", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const recordId = await exportedRecord(f, "fresh");
      await revoke(f, recordId);
      const first = await start(w);
      await runToEnd(w, first);
      expect(await nonceOf(first.address)).to.equal(3);
      // The state file is lost; the keeper starts from the start block again.
      const again = await start(w, { state: "lost-and-recreated" });
      await runToEnd(w, again, 3);
      expect(await nonceOf(again.address)).to.equal(3);
      expect(messagesOf(again, recordId).find((m) => m.kind === "status").stage).to.equal("done");
      expect(await statusExports(f, recordId)).to.have.length(1);
    });

    it("the state file is what it resumes from: checkpoint, record, message and ledger are in it after every step", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const recordId = await exportedRecord(f, "statefile");
      await revoke(f, recordId);
      const keeper = await start(w, { transport: { proofDelay: 100 } });
      await keeper.tick(); // export
      let s = K.loadState(keeper.stateFile);
      expect(s.checkpoint.block).to.be.a("number");
      expect(s.records[recordId.toLowerCase()]).to.include({ everValid: true, pending: true });
      expect(s.ledger.map((e) => [e.chain, e.action])).to.deep.equal([["l2", "exportStatus"]]);
      await keeper.tick(); // tracked and proven; the proof has to mature
      s = K.loadState(keeper.stateFile);
      const message = s.messages[K.messageKey(recordId, 2)];
      expect(message).to.include({ stage: "proven", kind: "status", own: true });
      expect(message.blocker).to.match(/the proof matures in \d+ s/);
      expect(s.ledger.map((e) => e.action)).to.deep.equal(["exportStatus", "prove"]);
      expect(s.ledger.every((e) => e.feeWei !== null && BigInt(e.feeWei) > 0n)).to.equal(true);
      expect(s.identity.exporter).to.equal(await f.exporter.getAddress());
      // A restart during the wait does not prove again.
      const restarted = await start(w, { transport: { proofDelay: 100 } });
      await restarted.tick();
      expect(await nonceOf(restarted.address)).to.equal(2);
      await w.advance(101);
      await runToEnd(w, restarted);
      expect(await f.mirror.isValid(recordId)).to.equal(false);
      expect(await nonceOf(restarted.address)).to.equal(3);
    });

    it("refuses a state file that belongs to another deployment", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const keeper = await start(w);
      const s = K.loadState(keeper.stateFile);
      s.identity.mirror = await f.token.getAddress();
      K.saveState(keeper.stateFile, s);
      let error = null;
      await start(w).catch((e) => (error = e));
      expect(error.message).to.match(/belongs to another deployment: mirror/);
    });
  });

  describe("two keepers at the same time", function () {
    it("taking turns: one exports and delivers, the other sends nothing at all", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const recordId = await exportedRecord(f, "two.turns");
      const index = await f.l2Messenger.sentCount();
      const a = await start(w, { key: KEY_A, state: "a" });
      const b = await start(w, { key: KEY_B, state: "b" });
      await revoke(f, recordId);
      await runToEnd(w, [a, b]);
      expect(await f.mirror.isValid(recordId)).to.equal(false);
      expect(await statusExports(f, recordId)).to.have.length(1);
      expect(await proofs(w, index)).to.equal(1);
      expect([await nonceOf(a.address), await nonceOf(b.address)]).to.deep.equal([3, 0]);
      expect(b.state.counters).to.include({ exportsSent: 0, l1Actions: 0, revocationsSeen: 1 });
      expect(messagesOf(b, recordId).find((m) => m.kind === "status")).to.include({ stage: "done", own: false });
      expect(b.pendingCount()).to.equal(0);
    });

    it("truly concurrent passes: at most one duplicate export on L2, and still exactly one proof and one delivery on L1", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const recordId = await exportedRecord(f, "two.race");
      const first = await f.l2Messenger.sentCount();
      const a = await start(w, { key: KEY_A, state: "a" });
      const b = await start(w, { key: KEY_B, state: "b" });
      await revoke(f, recordId);
      for (let i = 0; i < 8; i++) {
        await w.sync();
        await Promise.all([a.tick(), b.tick()]);
        if (a.pendingCount() === 0 && b.pendingCount() === 0) break;
      }
      expect(await f.mirror.isValid(recordId)).to.equal(false);
      const exports = await statusExports(f, recordId);
      expect(exports.length).to.be.within(1, 2); // the one harmless duplicate, if both looked at the same moment
      // On L1 only the first status message is driven, by the keeper that sent it.
      expect(await proofs(w, first)).to.equal(1);
      expect(await f.l1Messenger.successfulMessages(first)).to.equal(true);
      if (exports.length === 2) {
        expect(await proofs(w, first + 1n)).to.equal(0);
        expect(await f.l1Messenger.finalizedWithdrawals(first + 1n)).to.equal(false);
      }
      const l1Txs = (await nonceOf(a.address)) + (await nonceOf(b.address)) - exports.length;
      expect(l1Txs).to.equal(2); // one prove, one finalize, between the two of them
      expect(a.pendingCount() + b.pendingCount()).to.equal(0);
    });

    it("a keeper leaves somebody else's message alone for the grace period, then finishes it", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const recordId = await exportedRecord(f, "two.backup");
      const index = await f.l2Messenger.sentCount();
      const a = await start(w, { key: KEY_A, state: "a" });
      const b = await start(w, { key: KEY_B, state: "b", env: { EDMA_KEEPER_FOREIGN_GRACE_SECONDS: "600" } });
      await revoke(f, recordId);
      await a.tick(); // A exports … and dies
      await w.sync();
      await b.tick();
      await b.tick();
      const message = messagesOf(b, recordId).find((m) => m.kind === "status");
      expect(message).to.include({ stage: "sent", own: false });
      expect(message.blocker).to.match(/^could prove now; waiting another \d+ s for the sender's own keeper$/);
      expect(await nonceOf(b.address)).to.equal(0);
      // Hardhat's clock also moves with the wall clock between blocks: keep a margin under load.
      await w.advance(580);
      await b.tick();
      expect(await nonceOf(b.address)).to.equal(0);
      await w.advance(25);
      await b.tick(); // proves; the finalize step has its own grace
      expect(await proofs(w, index)).to.equal(1);
      expect(await nonceOf(b.address)).to.equal(1);
      await w.advance(601);
      await runToEnd(w, b);
      expect(await f.mirror.isValid(recordId)).to.equal(false);
      expect(await nonceOf(b.address)).to.equal(2);
      expect(await statusExports(f, recordId)).to.have.length(1);
    });

    it("finishes with the proof somebody else submitted instead of proving again", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const recordId = await exportedRecord(f, "two.proof");
      const index = await f.l2Messenger.sentCount();
      const keeper = await start(w);
      await revoke(f, recordId);
      await keeper.tick(); // export
      // A stranger proves the keeper's message.
      w.l1.provers.push(f.outsider.address);
      await f.token.connect(f.outsider).approve(proofSlot(index), (await ethers.provider.getBlock("latest")).timestamp);
      await runToEnd(w, keeper);
      expect(await f.mirror.isValid(recordId)).to.equal(false);
      expect(await nonceOf(keeper.address)).to.equal(2); // export and finalize: no proof of its own
      expect(await f.token.allowance(keeper.address, proofSlot(index))).to.equal(0);
    });
  });

  describe("L2 reorganisations", function () {
    it("does not act on a revocation above the safety level; if that block is reorganised away nothing was spent", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const recordId = await exportedRecord(f, "reorg.unsafe");
      await mine(5);
      const keeper = await start(w, { env: { EDMA_KEEPER_SAFETY: "3" } });
      await keeper.tick();
      const snapshot = await takeSnapshot();
      await revoke(f, recordId); // in a block that is still "unsafe"
      await mine(1);
      await w.sync();
      const during = await keeper.tick();
      expect(during).to.include({ exportsSent: 0, l1Actions: 0 });
      expect(keeper.state.records[recordId.toLowerCase()].revokedAtBlock).to.equal(null); // not even seen yet

      await snapshot.restore(); // the unsafe blocks are replaced: the revocation never happened
      await mine(6);
      await w.sync();
      const after = await keeper.tick();
      expect(after).to.include({ exportsSent: 0, l1Actions: 0, reorg: false, pending: 0 });
      expect(await nonceOf(keeper.address)).to.equal(0);
      expect((await f.gate.getRecord(recordId)).status).to.equal(RecordStatus.VALID);
      expect(await f.mirror.isValid(recordId)).to.equal(true);

      // The same revocation, once it IS below the safety level, is carried.
      await revoke(f, recordId);
      await mine(2);
      await w.sync();
      expect((await keeper.tick()).exportsSent).to.equal(0); // 2 confirmations: not yet
      await mine(1);
      await w.sync();
      expect((await keeper.tick()).exportsSent).to.equal(1);
      for (let i = 0; i < 6 && keeper.pendingCount(); i++) {
        await mine(3);
        await w.sync();
        await keeper.tick();
      }
      expect(await f.mirror.isValid(recordId)).to.equal(false);
      expect(await statusExports(f, recordId)).to.have.length(1);
      expect(keeper.state.counters.reorgs).to.equal(0);
    });

    it("an export above the safety level is not repeated while it waits to become safe", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const recordId = await exportedRecord(f, "reorg.wait");
      const keeper = await start(w, { env: { EDMA_KEEPER_SAFETY: "4" } });
      await revoke(f, recordId);
      await mine(4);
      await w.sync();
      expect((await keeper.tick()).exportsSent).to.equal(1);
      // The export is in the newest block; at the safety level the record still looks stale.
      for (let i = 0; i < 3; i++) {
        await mine(1);
        expect((await keeper.tick()).exportsSent).to.equal(0);
        expect(keeper.state.records[recordId.toLowerCase()]).to.include({ pending: true, waitingForSafe: true });
      }
      expect(await statusExports(f, recordId)).to.have.length(1);
      expect(Object.keys(keeper.state.messages)).to.have.length(1); // the status message is not tracked before it is safe
      await mine(2);
      await runToEnd(w, keeper);
      expect(await f.mirror.isValid(recordId)).to.equal(false);
      expect(await nonceOf(keeper.address)).to.equal(3);
    });

    it("if a block it acted on disappears, it notices, drops what was built on it and spends nothing on L1", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const recordId = await exportedRecord(f, "reorg.deep");
      const other = await exportedRecord(f, "reorg.other");
      w.l1.proposalReady = false; // no proposal covers the new blocks yet: nothing can be proven
      const keeper = await start(w); // safety "latest": the keeper acts at once
      await keeper.tick();
      const snapshot = await takeSnapshot();
      const nonceBefore = await nonceOf(keeper.address);

      await revoke(f, recordId);
      await w.sync();
      expect((await keeper.tick()).exportsSent).to.equal(1);
      await keeper.tick();
      const tracked = messagesOf(keeper, recordId).find((m) => m.kind === "status");
      expect(tracked).to.include({ stage: "sent" });
      expect(tracked.blocker).to.match(/waiting for the proposer/);
      const goneTx = tracked.l2TxHash;

      await snapshot.restore(); // revocation and export are reorganised away
      await mine(1);
      await w.sync();
      expect(await ethers.provider.getTransactionReceipt(goneTx)).to.equal(null);
      const after = await keeper.tick();
      expect(after.reorg).to.equal(true);
      expect(keeper.state.counters.reorgs).to.equal(1);
      expect(messagesOf(keeper, recordId).map((m) => m.kind)).to.deep.equal(["record"]);
      expect(keeper.state.records[recordId.toLowerCase()]).to.include({ pending: false, revokedAtBlock: null, everValid: true });
      expect(Object.keys(keeper.state.records)).to.have.members([recordId.toLowerCase(), other.toLowerCase()]);
      expect(await nonceOf(keeper.address)).to.equal(nonceBefore); // the export went with the block; nothing on L1
      expect(await f.mirror.isValid(recordId)).to.equal(true);
      expect(keeper.pendingCount()).to.equal(0);
      expect(w.logs.join("\n")).to.match(/L2 reorganisation below the safety level/).and.to.include(`its L2 transaction ${goneTx} is no longer in the chain`);

      // On the new chain the record is revoked after all: one export, one delivery.
      w.l1.proposalReady = true;
      await revoke(f, recordId);
      await runToEnd(w, keeper);
      expect(await f.mirror.isValid(recordId)).to.equal(false);
      expect(await statusExports(f, recordId)).to.have.length(1);
      expect(await nonceOf(keeper.address)).to.equal(nonceBefore + 3);
      expect(await f.mirror.isValid(other)).to.equal(true);
    });
  });

  describe("budget rails", function () {
    it("separate gas price caps: above the ordinary cap a revocation still goes; above the urgent cap it waits and alarms with the count and the age of the oldest", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const recordId = await exportedRecord(f, "budget.price");
      const index = await f.l2Messenger.sentCount();
      await revoke(f, recordId);
      const tiny = "0.000000001"; // 1 wei: far below the network's price
      const tight = await start(w, { env: { EDMA_KEEPER_MAX_L1_GAS_PRICE_GWEI: tiny, EDMA_KEEPER_MAX_L1_URGENT_GAS_PRICE_GWEI: tiny } });
      await runToEnd(w, tight, 3);
      // The L2 export has its own rails and went through; the L1 leg is held by the urgent cap.
      expect(await statusExports(f, recordId)).to.have.length(1);
      expect(await nonceOf(tight.address)).to.equal(1);
      expect(await proofs(w, index)).to.equal(0);
      const message = messagesOf(tight, recordId).find((m) => m.kind === "status");
      expect(message).to.include({ stage: "sent", cls: K.URGENT });
      expect(message.blocker).to.match(/^budget: L1 gas price [\d.]+ gwei is above the urgent cap of 0\.000000001 gwei$/);
      expect(message.attempts).to.deep.equal({}); // a refusal is not a failure: no backoff
      const h = tight.health();
      expect(h.status).to.equal("degraded");
      expect(h.budget.l1.urgent).to.deep.include({ held: true, pending: 1, heldBy: { gas_price: true, ceiling: false, balance: false } });
      expect(h.problems[0]).to.match(/^URGENT: 1 revocation\(s\) waiting, the oldest revoked \d+ s ago; held on L1: L1 gas price [\d.]+ gwei is above the urgent cap of 0\.000000001 gwei$/);
      expect(h.budget.l1.refusing).to.equal(true);
      expect(h.budget.l2.refusing).to.equal(false);
      expect(tight.state.counters.urgentRefusals).to.be.greaterThan(0);
      expect(tight.state.counters.budgetRefusals).to.be.greaterThan(0);
      const text = K.renderMetrics(h);
      expect(text).to.include('edma_keeper_urgent_held{chain="l1",reason="gas_price"} 1\n');
      expect(text).to.include('edma_keeper_urgent_pending{chain="l1"} 1\n');
      expect(text).to.include('edma_keeper_budget_refusing{chain="l1"} 1\n');
      expect(w.logs.some((l) => /URGENT HELD prove on L1: L1 gas price .* above the urgent cap .*; 1 revocation\(s\) waiting, the oldest revoked \d+ s ago \(0x[0-9a-f]{64}\)$/.test(l))).to.equal(true);

      // The ordinary cap alone (1 wei) holds deferrable work only: the revocation goes out.
      const ordinaryOnly = await start(w, { env: { EDMA_KEEPER_MAX_L1_GAS_PRICE_GWEI: tiny } });
      await runToEnd(w, ordinaryOnly);
      expect(await f.mirror.isValid(recordId)).to.equal(false);
      const after = ordinaryOnly.health();
      expect(after.budget.l1.urgent.held).to.equal(false);
      expect(after.budget.l1.refusing).to.equal(true); // deferrable work would still be refused
      expect(ordinaryOnly.state.ledger.filter((e) => e.chain === "l1").map((e) => `${e.action}:${e.cls}`)).to.deep.equal(["prove:urgent", "finalize:urgent"]);
    });

    it("never offers more than the class's cap for gas, even when the network's price is below it", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const recordId = await exportedRecord(f, "budget.cap");
      await revoke(f, recordId);
      const price = (await ethers.provider.getFeeData()).gasPrice;
      const capWei = price + 1000n; // just above the current price, far below ethers' default 2 × base + tip
      const cap = K.formatUnits(capWei, 9);
      // Ordinary caps of 1 wei: everything the keeper sends here is urgent and capped by the urgent cap.
      const keeper = await start(w, { env: {
        EDMA_KEEPER_MAX_L1_GAS_PRICE_GWEI: "0.000000001", EDMA_KEEPER_MAX_L2_GAS_PRICE_GWEI: "0.000000001",
        EDMA_KEEPER_MAX_L1_URGENT_GAS_PRICE_GWEI: cap, EDMA_KEEPER_MAX_L2_URGENT_GAS_PRICE_GWEI: cap,
      } });
      const from = (await ethers.provider.getBlockNumber()) + 1;
      await runToEnd(w, keeper);
      expect(await f.mirror.isValid(recordId)).to.equal(false);
      let seen = 0;
      for (let n = from; n <= (await ethers.provider.getBlockNumber()); n++) {
        for (const tx of (await ethers.provider.getBlock(n, true)).prefetchedTransactions) {
          if (tx.from !== keeper.address) continue;
          seen += 1;
          expect(tx.maxFeePerGas <= capWei, `maxFeePerGas ${tx.maxFeePerGas} over the cap ${capWei}`).to.equal(true);
        }
      }
      expect(seen).to.equal(3);
    });

    it("a revocation is not held by the ordinary daily limit: it is delivered, flagged as over budget, and the flag survives a restart for 24 hours", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const recordId = await exportedRecord(f, "budget.day");
      await revoke(f, recordId);
      // Enough for the proof (about 50,000 gas), not for a finalize with a 3,000,000 gas limit.
      const keeper = await start(w, { env: { EDMA_KEEPER_MAX_L1_SPEND_PER_DAY_ETH: "0.001" } });
      await runToEnd(w, keeper);
      expect(await f.mirror.isValid(recordId)).to.equal(false);
      const message = messagesOf(keeper, recordId).find((m) => m.kind === "status");
      expect(message).to.include({ stage: "done", cls: K.URGENT });
      const l1 = keeper.state.ledger.filter((e) => e.chain === "l1");
      expect(l1.map((e) => [e.action, e.cls, e.overOrdinary])).to.deep.equal([["prove", "urgent", false], ["finalize", "urgent", true]]);
      expect(keeper.state.counters.urgentOverBudgetSends).to.equal(1);
      expect(keeper.state.counters.urgentRefusals).to.equal(0);
      const h = keeper.health();
      expect(h.status).to.equal("degraded");
      expect(h.budget.l1.urgent).to.deep.include({ overOrdinaryBudget: true, held: false, pending: 0 });
      expect(h.budget.l1.urgent.spentLast24hWei).to.equal(h.budget.l1.spentLast24hWei); // all of it urgent
      expect(h.problems[0]).to.match(/^URGENT spending on L1 went beyond the ordinary daily limit of 0\.001 ETH \([\d.]+ ETH in the last 24 h, [\d.]+ ETH of it urgent\): revocations keep going out, up to the emergency ceiling of 5 ETH$/);
      expect(K.renderMetrics(h)).to.include('edma_keeper_urgent_over_budget{chain="l1"} 1\n');
      expect(w.logs.some((l) => /URGENT OVER BUDGET on L1: finalize sent although the last 24 h .* pass the ordinary daily limit of 0\.001 ETH; emergency ceiling 5 ETH$/.test(l))).to.equal(true);

      // Restart: the spend accounting (classes, the flag) is read back from the state file.
      const again = await start(w, { env: { EDMA_KEEPER_MAX_L1_SPEND_PER_DAY_ETH: "0.001" } });
      const h2 = again.health();
      expect(h2.budget.l1.urgent).to.deep.include({ overOrdinaryBudget: true, spentLast24hWei: h.budget.l1.urgent.spentLast24hWei });
      expect(again.state.counters.urgentOverBudgetSends).to.equal(1);
      // After 24 hours the window has moved on.
      await w.advance(K.DAY + 1);
      await again.tick();
      expect(again.health().budget.l1.urgent.overOrdinaryBudget).to.equal(false);
    });

    it("the emergency ceiling stops a revocation, keeps it queued and alarms; raised, the same state carries on", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const recordId = await exportedRecord(f, "budget.ceiling");
      const index = await f.l2Messenger.sentCount();
      await revoke(f, recordId);
      // Enough for the proof (about 50,000 gas), not for a finalize with a 3,000,000 gas limit.
      const keeper = await start(w, { env: { EDMA_KEEPER_MAX_L1_SPEND_PER_DAY_ETH: "0.001", EDMA_KEEPER_MAX_L1_URGENT_SPEND_PER_DAY_ETH: "0.001" } });
      await runToEnd(w, keeper, 4);
      expect(await proofs(w, index)).to.equal(1);
      expect(await f.l1Messenger.finalizedWithdrawals(index)).to.equal(false);
      expect(await f.mirror.isValid(recordId)).to.equal(true);
      const message = messagesOf(keeper, recordId).find((m) => m.kind === "status");
      expect(message.stage).to.equal("proven");
      expect(message.blocker).to.match(/^budget: L1 spend in the last 24 h is [\d.]+ ETH; this urgent transaction could add [\d.]+ and pass the emergency ceiling of 0\.001 ETH$/);
      const h = keeper.health();
      expect(h.status).to.equal("degraded");
      expect(h.budget.l1.urgent).to.deep.include({ held: true, pending: 1, emergencyCeilingPerDayEth: "0.001", heldBy: { gas_price: false, ceiling: true, balance: false } });
      expect(h.problems[0]).to.match(/^URGENT: 1 revocation\(s\) waiting, the oldest revoked \d+ s ago; held on L1: L1 spend .* emergency ceiling of 0\.001 ETH$/);
      expect(K.renderMetrics(h)).to.include('edma_keeper_urgent_held{chain="l1",reason="ceiling"} 1\n');
      expect(h.oldestPendingRevocation.recordId).to.equal(recordId.toLowerCase());
      expect(keeper.pendingCount()).to.equal(1);
      // What it did spend is booked with the fee actually paid.
      const booked = keeper.state.ledger.filter((e) => e.chain === "l1");
      expect(booked.map((e) => e.action)).to.deep.equal(["prove"]);
      expect(BigInt(booked[0].feeWei)).to.equal(BigInt(h.budget.l1.spentLast24hWei));
      expect(BigInt(booked[0].feeWei) < BigInt(booked[0].worstCaseWei)).to.equal(true);

      // The operator raises the ceiling: the same state carries on.
      const raised = await start(w, { env: { EDMA_KEEPER_MAX_L1_SPEND_PER_DAY_ETH: "0.001" } });
      await runToEnd(w, raised);
      expect(await f.mirror.isValid(recordId)).to.equal(false);
      expect(await proofs(w, index)).to.equal(1);
      expect(raised.state.totals.l1.txs).to.equal(2);
      expect(raised.state.totals.l2.txs).to.equal(1);
    });

    it("a revocation of a record Ethereum never received is deferrable (held by the daily limit) until the record arrives on L1", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const recordId = await passClaim(f, { subject: id("keeper.budget.unknown"), factHash: id("keeper fact.budget.unknown") });
      const recordIndex = await f.l2Messenger.sentCount();
      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS); // exported VALID, never relayed
      expect(await f.mirror.isKnown(recordId)).to.equal(false);
      await revoke(f, recordId);
      const tinyDay = { EDMA_KEEPER_MAX_L1_SPEND_PER_DAY_ETH: "0.000000000000000001" };
      const keeper = await start(w, { env: tinyDay });
      await runToEnd(w, keeper, 3);
      const message = messagesOf(keeper, recordId).find((m) => m.kind === "status");
      expect(message).to.include({ stage: "sent", cls: K.DEFERRABLE });
      expect(message.blocker).to.match(/daily limit of 0\.000000000000000001 ETH$/);
      expect(keeper.state.records[recordId.toLowerCase()].l1Known).to.equal(false);
      expect(keeper.state.ledger.find((e) => e.action === "exportStatus").cls).to.equal(K.DEFERRABLE);
      const h = keeper.health();
      expect(h.budget.l1.urgent).to.deep.include({ pending: 0, held: false, overOrdinaryBudget: false });
      expect(h.records.revokedNotYetOnL1).to.equal(1);

      // The record is relayed to L1 (it now reads VALID there): the revocation is urgent from the next pass.
      await f.relay(recordIndex);
      expect(await f.mirror.isValid(recordId)).to.equal(true);
      await runToEnd(w, keeper);
      expect(await f.mirror.isValid(recordId)).to.equal(false);
      expect(messagesOf(keeper, recordId).find((m) => m.kind === "status")).to.include({ stage: "done", cls: K.URGENT });
      expect(keeper.health().budget.l1.urgent.overOrdinaryBudget).to.equal(true);
    });

    it("on L2 the export of a revocation passes the ordinary daily limit; the L2 emergency ceiling holds it", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const recordId = await exportedRecord(f, "budget.l2");
      await revoke(f, recordId);
      const tiny = "0.000000001";
      const held = await start(w, { env: { EDMA_KEEPER_MAX_L2_SPEND_PER_DAY_ETH: tiny, EDMA_KEEPER_MAX_L2_URGENT_SPEND_PER_DAY_ETH: tiny } });
      await runToEnd(w, held, 3);
      expect(await nonceOf(held.address)).to.equal(0);
      expect(await f.exporter.isStatusStale(recordId)).to.equal(true);
      const h = held.health();
      expect(h.budget.l2.urgent).to.deep.include({ held: true, pending: 1 });
      expect(h.budget.l2.urgent.heldBy.ceiling).to.equal(true);
      expect(h.records.awaitingExport).to.equal(1);
      expect(held.state.records[recordId.toLowerCase()].lastError).to.match(/L2 spend .* emergency ceiling/);

      const passes = await start(w, { env: { EDMA_KEEPER_MAX_L2_SPEND_PER_DAY_ETH: tiny } });
      await runToEnd(w, passes);
      expect(await f.mirror.isValid(recordId)).to.equal(false);
      const l2 = passes.state.ledger.filter((e) => e.chain === "l2");
      expect(l2.map((e) => [e.action, e.cls, e.overOrdinary])).to.deep.equal([["exportStatus", "urgent", true]]);
      expect(passes.health().budget.l2.urgent.overOrdinaryBudget).to.equal(true);
    });

    it("raises the balance alarm below the minimum and keeps working", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const recordId = await exportedRecord(f, "budget.balance");
      await revoke(f, recordId);
      const keeper = await start(w, { env: { EDMA_KEEPER_MIN_L1_BALANCE_ETH: "20000", EDMA_KEEPER_MIN_L2_BALANCE_ETH: "1" } });
      await runToEnd(w, keeper);
      expect(await f.mirror.isValid(recordId)).to.equal(false); // an alarm, not a stop
      const h = keeper.health();
      expect(h.status).to.equal("degraded");
      expect(h.balances.l1.low).to.equal(true);
      expect(h.balances.l2.low).to.equal(false);
      expect(h.problems).to.have.length(1);
      expect(h.problems[0]).to.match(/^L1 balance [\d.]+ ETH is below the alarm level of 20000 ETH$/);
      expect(BigInt(h.balances.l1.wei)).to.equal(await ethers.provider.getBalance(keeper.address));
    });

    it("while the L1 messenger is paused it exports on L2, sends nothing on L1, says so, and finishes after the pause", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const recordId = await exportedRecord(f, "paused");
      await f.l1Messenger.setPaused(true);
      await revoke(f, recordId);
      const keeper = await start(w);
      await runToEnd(w, keeper, 4);
      expect(await statusExports(f, recordId)).to.have.length(1);
      expect(await nonceOf(keeper.address)).to.equal(1);
      expect(await f.mirror.isValid(recordId)).to.equal(true); // the limit: L1 cannot hear of it now
      const h = keeper.health();
      expect(h.l1.paused).to.equal(true);
      expect(h.status).to.equal("degraded");
      expect(h.problems.join(" ")).to.match(/the L1 messenger is paused/);
      expect(h.messages.pending[0].blocker).to.equal("the L1 messenger is paused: nothing can be sent");
      await f.l1Messenger.setPaused(false);
      await runToEnd(w, keeper);
      expect(await f.mirror.isValid(recordId)).to.equal(false);
      expect(keeper.health().l1.paused).to.equal(false);
    });
  });

  describe("retries", function () {
    /// Put message `index` into the state "finalized, and failed on L1" (what a first delivery
    /// with a failing target leaves behind). Storage layout of MockCrossDomainMessenger:
    /// failedMessages is the mapping at slot 4, finalizedWithdrawals at slot 5.
    async function markFailed(f, index) {
      const address = await f.l1Messenger.getAddress();
      const slot = (n) => ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["uint256", "uint256"], [index, n]));
      await setStorageAt(address, slot(4), 1);
      await setStorageAt(address, slot(5), 1);
      expect(await f.l1Messenger.failedMessages(index)).to.equal(true);
      expect(await f.l1Messenger.finalizedWithdrawals(index)).to.equal(true);
      expect(await f.l1Messenger.successfulMessages(index)).to.equal(false);
    }

    it("replays a message that failed on L1, with more gas after a replay that failed again, backing off in between", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const recordId = await exportedRecord(f, "replay");
      const index = await f.l2Messenger.sentCount();
      await revoke(f, recordId);
      const keeper = await start(w, { transport: { replayGas: 250_000 } });
      await keeper.tick(); // export
      await markFailed(f, index);

      await w.sync();
      await keeper.tick(); // replay with 250,000 gas: the messenger cannot give the mirror its minimum (the status floor, 250,000)
      let message = messagesOf(keeper, recordId).find((m) => m.kind === "status");
      expect(message.stage).to.equal("finalized_failed");
      expect(message.attempts).to.deep.equal({ replay: 1 });
      expect(message.lastError).to.equal("replay did not succeed with a gas limit of 250000: the message failed again");
      expect(message.nextAttemptAt - w.clock.t).to.equal(15);
      expect(await f.mirror.isValid(recordId)).to.equal(true);
      expect((await failedRelays(f)).filter((i) => i === index)).to.have.length(1);
      expect(keeper.state.counters.l1ActionErrors).to.equal(1);

      // Not before the backoff is over.
      const nonce = await nonceOf(keeper.address);
      await keeper.tick();
      await w.advance(10);
      await keeper.tick();
      expect(await nonceOf(keeper.address)).to.equal(nonce);

      await w.advance(6);
      await keeper.tick(); // second attempt: 500,000 gas
      message = messagesOf(keeper, recordId).find((m) => m.kind === "status");
      expect(message.stage).to.equal("done");
      expect(await f.mirror.isValid(recordId)).to.equal(false);
      const replays = message.txs.filter((t) => t.action === "replay");
      expect(replays.map((t) => [t.gasLimit, Boolean(t.failed)])).to.deep.equal([[250_000, true], [500_000, false]]);
      expect(await nonceOf(keeper.address)).to.equal(nonce + 1);
      // The failed attempt cost gas too, and is in the ledger.
      expect(keeper.state.ledger.filter((e) => e.action === "replay")).to.have.length(2);
    });

    it("an RPC failure in one pass is reported and the next pass carries on", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const recordId = await exportedRecord(f, "rpc");
      await revoke(f, recordId);
      const keeper = await start(w);
      const real = keeper.l2.getLogs.bind(keeper.l2);
      let fail = 2;
      keeper.l2 = new Proxy(keeper.l2, {
        get: (target, prop) => {
          if (prop === "getLogs") return (...args) => (fail-- > 0 ? Promise.reject(new Error("upstream connect error https://user:hunter2@rpc.example/abc")) : real(...args));
          const v = target[prop];
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const failed = await keeper.tick();
      expect(failed.error).to.equal("upstream connect error https://[redacted]@rpc.example/abc");
      expect(keeper.health().lastTick).to.include({ consecutiveErrors: 1 });
      await keeper.tick();
      expect(keeper.health().lastTick.consecutiveErrors).to.equal(2);
      await runToEnd(w, keeper);
      expect(keeper.health().lastTick).to.include({ consecutiveErrors: 0, error: null });
      expect(await f.mirror.isValid(recordId)).to.equal(false);
      expect(keeper.state.counters.tickErrors).to.equal(2);
      expect(await statusExports(f, recordId)).to.have.length(1);
    });
  });

  describe("dispute game resolution (resolve only if nobody else does)", function () {
    it("waits the grace period for a challenger, then resolves the game itself", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      w.l1.needsResolve = true;
      const recordId = await exportedRecord(f, "resolve.self");
      await revoke(f, recordId);
      const keeper = await start(w, { env: { EDMA_KEEPER_RESOLVE_GRACE_SECONDS: "120" } });
      await runToEnd(w, keeper, 3);
      const message = messagesOf(keeper, recordId).find((m) => m.kind === "status");
      expect(message.stage).to.equal("proven");
      expect(message.blocker).to.match(/^could resolve now; waiting another \d+ s for a challenger to resolve the game$/);
      expect(await nonceOf(keeper.address)).to.equal(2);
      await w.advance(121);
      await runToEnd(w, keeper);
      expect(await f.mirror.isValid(recordId)).to.equal(false);
      expect(message.txs.map((t) => t.action)).to.deep.equal(["prove", "resolve", "finalize"]);
      expect(await f.token.allowance(keeper.address, RESOLVE_MARK)).to.equal(1);
    });

    it("does not resolve when somebody else did, or when told not to", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      w.l1.needsResolve = true;
      const recordId = await exportedRecord(f, "resolve.other");
      await revoke(f, recordId);
      const keeper = await start(w, { env: { EDMA_KEEPER_RESOLVE_GAMES: "false" } });
      await runToEnd(w, keeper, 3);
      const message = messagesOf(keeper, recordId).find((m) => m.kind === "status");
      expect(message.blocker).to.match(/resolveGames is off/);
      expect(await nonceOf(keeper.address)).to.equal(2);
      w.l1.provers.push(f.outsider.address);
      await f.token.connect(f.outsider).approve(RESOLVE_MARK, 1); // the challenger resolves
      await runToEnd(w, keeper);
      expect(await f.mirror.isValid(recordId)).to.equal(false);
      expect(await f.token.allowance(keeper.address, RESOLVE_MARK)).to.equal(0);
      expect(await nonceOf(keeper.address)).to.equal(3);
    });
  });

  describe("reconciliation sweep", function () {
    it("finds a stale record and a status exported by someone else that the follower never saw, reports both and repairs them", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const a = await exportedRecord(f, "sweep.a"); // will be revoked; a stranger exports the status and walks away
      const b = await exportedRecord(f, "sweep.b"); // will be revoked; nobody exports it
      const c = await exportedRecord(f, "sweep.c"); // stays valid
      const d = await passClaim(f, { subject: id("keeper.sweep.d"), factHash: id("keeper fact.sweep.d") });
      await f.exporter.exportRecord(d, f.MIN_RECORD_GAS); // exported, never relayed
      const first = await start(w);
      await first.tick();

      await revoke(f, a);
      const foreignIndex = await f.l2Messenger.sentCount();
      await f.exporter.connect(f.outsider).exportStatus(a, f.MIN_STATUS_GAS);
      await revoke(f, b);
      // The follower missed all of it: its checkpoint is moved past those blocks (a state file
      // restored from somewhere else, or a node that answered a log query with nothing).
      const s = K.loadState(first.stateFile);
      const tip = await ethers.provider.getBlock("latest");
      s.checkpoint = { block: tip.number, hash: tip.hash };
      K.saveState(first.stateFile, s);

      const keeper = await start(w, { env: { EDMA_KEEPER_FOREIGN_GRACE_SECONDS: "300" } });
      const blind = await keeper.tick();
      expect(blind).to.include({ newEvents: 0, exportsSent: 0, l1Actions: 0, pending: 0, swept: false });
      expect(await f.exporter.isStatusStale(b)).to.equal(true);

      await w.sync();
      const swept = await keeper.tick({ sweep: true });
      expect(swept.swept).to.equal(true);
      const sweep = keeper.state.sweep;
      expect(sweep).to.include({ records: 4, inSync: 1, missedEvents: 3 }); // RecordRevoked ×2, StatusExported
      const byId = Object.fromEntries(sweep.drift.map((x) => [x.recordId, x]));
      expect(byId[a.toLowerCase()]).to.include({ kind: "undelivered", gate: "REVOKED", lastSent: "REVOKED", mirror: "VALID", exportCount: "2", mirrorNonce: "1", action: "message now tracked" });
      expect(byId[b.toLowerCase()]).to.include({ kind: "stale_unsent", gate: "REVOKED", lastSent: "VALID", mirror: "VALID", action: "exportStatus queued" });
      expect(byId[d.toLowerCase()]).to.include({ kind: "not_on_l1", gate: "VALID", mirror: "NONE" });
      expect(byId[c.toLowerCase()]).to.equal(undefined);
      // Reported in health and in the log …
      const h = keeper.health();
      expect(h.sweep.drift).to.have.length(3);
      expect(K.renderMetrics(h)).to.include('edma_keeper_sweep_drift{kind="stale_unsent"} 1\n').and.to.include('edma_keeper_sweep_drift{kind="undelivered"} 1\n');
      expect(w.logs.join("\n")).to.include(`drift stale_unsent: ${b.toLowerCase()}`).and.to.include(`drift undelivered: ${a.toLowerCase()}`);
      // … and repaired: the stale one was exported in the same pass,
      expect(swept.exportsSent).to.equal(1);
      expect(await f.exporter.isStatusStale(b)).to.equal(false);
      await runToEnd(w, keeper, 3);
      expect(await f.mirror.isValid(b)).to.equal(false);
      // the stranger's message after the grace period.
      expect(await f.mirror.isValid(a)).to.equal(true);
      expect(messagesOf(keeper, a).find((m) => m.kind === "status")).to.include({ own: false, stage: "sent" });
      await w.advance(301);
      await keeper.tick();
      await w.advance(301);
      await runToEnd(w, keeper);
      expect(await f.mirror.isValid(a)).to.equal(false);
      expect(await f.l1Messenger.successfulMessages(foreignIndex)).to.equal(true);
      expect(await statusExports(f, a)).to.have.length(1); // the keeper did not add its own
      expect(await statusExports(f, b)).to.have.length(1);

      // A second sweep: only the never-relayed record is left to mention.
      await keeper.tick({ sweep: true });
      expect(keeper.state.sweep).to.include({ records: 4, inSync: 3, missedEvents: 0 });
      expect(keeper.state.sweep.drift.map((x) => x.kind)).to.deep.equal(["not_on_l1"]);
      expect(keeper.state.counters.sweeps).to.equal(2);
      expect(await f.mirror.isValid(c)).to.equal(true);
    });

    it("runs by itself when the interval has passed, and reports a revocation in flight without calling it drift", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const recordId = await exportedRecord(f, "sweep.auto");
      w.l1.proposalReady = false;
      const keeper = await start(w, { env: { EDMA_KEEPER_SWEEP_SECONDS: "3600" } });
      expect((await keeper.tick()).swept).to.equal(true); // the first pass of a new state sweeps
      expect(keeper.state.sweep).to.include({ records: 1, inSync: 1 });
      await revoke(f, recordId);
      await w.sync();
      await keeper.tick();
      expect((await keeper.tick()).swept).to.equal(false);
      await w.advance(3600);
      expect((await keeper.tick()).swept).to.equal(true);
      expect(keeper.state.sweep.drift.map((x) => x.kind)).to.deep.equal(["in_flight"]);
      expect(keeper.health().status).to.equal("ok");
    });
  });

  describe("health output", function () {
    const get = (port, route) =>
      new Promise((resolve, reject) => {
        http.get({ host: "127.0.0.1", port, path: route }, (res) => {
          let body = "";
          res.on("data", (c) => (body += c));
          res.on("end", () => resolve({ status: res.statusCode, type: res.headers["content-type"], body }));
        }).on("error", reject);
      });

    it("status file and HTTP endpoint: last L2 block, pending messages per stage, oldest pending revocation, balances, metrics", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const recordId = await exportedRecord(f, "health");
      const keeper = await start(w, { transport: { proofDelay: 500 } });
      const server = await startHttp(keeper, { port: 0, host: "127.0.0.1" });
      const port = server.address().port;
      try {
        await revoke(f, recordId);
        const revokedAt = (await ethers.provider.getBlock("latest")).timestamp;
        await w.sync();
        await keeper.tick();
        await keeper.tick(); // exported and proven; the proof matures in 500 s
        await w.advance(60);
        await keeper.tick();

        const file = JSON.parse(fs.readFileSync(keeper.cfg.statusFile, "utf8"));
        const status = await get(port, "/status");
        expect(status.status).to.equal(200);
        expect(status.type).to.equal("application/json");
        const h = JSON.parse(status.body);
        expect(h).to.deep.equal(JSON.parse(JSON.stringify(keeper.health())));
        expect(file.l2.lastBlockProcessed).to.equal(h.l2.lastBlockProcessed);

        const latest = await ethers.provider.getBlockNumber();
        expect(h.service).to.equal("edma-revocation-keeper");
        expect(h.status).to.equal("ok");
        expect(h.l2.lastBlockProcessed).to.equal(latest);
        expect(h.l2.lagBlocks).to.equal(0);
        expect(h.l2.chainId).to.equal("741");
        expect(h.messages.byStage).to.include({ proven: 1, sent: 0, finalized_failed: 0, ignored: 1 });
        expect(h.messages.pending).to.have.length(1);
        expect(h.messages.pending[0]).to.include({ recordId: recordId.toLowerCase(), stage: "proven", own: true, kind: "status" });
        expect(h.messages.pending[0].blocker).to.match(/the proof matures in/);
        expect(h.oldestPendingRevocation.recordId).to.equal(recordId.toLowerCase());
        expect(h.oldestPendingRevocation.revokedAt).to.equal(revokedAt);
        expect(h.oldestPendingRevocation.ageSeconds).to.equal(w.clock.t - revokedAt).and.to.be.greaterThan(59);
        expect(h.keeper.address).to.deep.equal({ l1: keeper.address, l2: keeper.address });
        expect(BigInt(h.balances.l1.wei)).to.equal(await ethers.provider.getBalance(keeper.address));
        expect(BigInt(h.balances.l2.wei)).to.equal(await ethers.provider.getBalance(keeper.address));
        expect(h.budget.l1.totalTxs).to.equal(1);
        expect(h.budget.l2.totalTxs).to.equal(1);
        expect(h.l1.transport).to.deep.equal({ kind: "mock-messenger", proofMaturityDelaySeconds: 500 });
        expect(h.records).to.deep.equal({ exported: 1, revoked: 1, awaitingExport: 0, revokedNotYetOnL1: 1 });

        const healthz = await get(port, "/healthz");
        expect(healthz.status).to.equal(200);
        expect(JSON.parse(healthz.body)).to.deep.equal({ status: "ok", failing: [], problems: [] });

        const metrics = await get(port, "/metrics");
        expect(metrics.status).to.equal(200);
        expect(metrics.type).to.match(/^text\/plain; version=0\.0\.4/);
        expect(metrics.body).to.include(`edma_keeper_l2_last_block_processed ${latest}\n`);
        expect(metrics.body).to.include('edma_keeper_messages{stage="proven"} 1\n');
        expect(metrics.body).to.include(`edma_keeper_oldest_pending_revocation_age_seconds ${h.oldestPendingRevocation.ageSeconds}\n`);
        expect(metrics.body).to.match(/edma_keeper_balance_ether\{chain="l1"\} 9999\.\d+\n/);
        expect(metrics.body).to.include("edma_keeper_revocations_not_on_l1 1\n");
        expect((await get(port, "/nope")).status).to.equal(404);

        // After delivery: nothing pending, the age is back to 0, the delivery is recorded.
        await w.advance(500);
        await runToEnd(w, keeper);
        const done = JSON.parse((await get(port, "/status")).body);
        expect(done.messages.pending).to.deep.equal([]);
        expect(done.oldestPendingRevocation).to.equal(null);
        expect(done.lastDelivery).to.include({ recordId: recordId.toLowerCase(), by: "l1" });
        expect(done.lastDelivery.secondsFromRevocation).to.equal(w.clock.t - revokedAt);
        expect(BigInt(done.lastDelivery.l1GasUsed)).to.be.greaterThan(100_000n);
        expect((await get(port, "/metrics")).body).to.include("edma_keeper_oldest_pending_revocation_age_seconds 0\n").and.to.include("edma_keeper_revocations_delivered_total 1\n");
      } finally {
        server.close();
      }
    });

    it("/healthz answers 503 when passes keep failing", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const keeper = await start(w);
      const server = await startHttp(keeper, { port: 0, host: "127.0.0.1" });
      try {
        keeper.resolveHead = async () => {
          throw new Error("L2 RPC unreachable");
        };
        for (let i = 0; i < 3; i++) await keeper.tick();
        const r = await get(server.address().port, "/healthz");
        expect(r.status).to.equal(503);
        expect(JSON.parse(r.body).failing[0]).to.equal("the last 3 passes failed: L2 RPC unreachable");
        expect((await get(server.address().port, "/metrics")).body).to.include("edma_keeper_status 2\n");
      } finally {
        server.close();
      }
    });

    it("no secret reaches the log, the state file or the status file", async function () {
      const f = await loadFixture(deploy);
      const w = await world(f);
      const recordId = await exportedRecord(f, "secrets");
      await revoke(f, recordId);
      const keeper = await start(w);
      await runToEnd(w, keeper);
      const key = wallet(KEY_A).privateKey;
      const haystack = [w.logs.join("\n"), fs.readFileSync(keeper.stateFile, "utf8"), fs.readFileSync(keeper.cfg.statusFile, "utf8"), JSON.stringify(K.publicConfig(keeper.cfg))].join("\n");
      expect(haystack.length).to.be.greaterThan(2000);
      expect(haystack.toLowerCase()).to.not.include(key.slice(2).toLowerCase());
      expect(haystack).to.not.include("junk"); // nor the mnemonic
      expect(w.logs.some((l) => /sent exportStatus on L2 \(urgent\): 0x[0-9a-f]{64}/.test(l))).to.equal(true);
    });
  });
});
