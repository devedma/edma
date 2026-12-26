#!/usr/bin/env node
// EDMA revocation keeper: carries the revocation of an exported PoV record from EDMA L2 to the
// PoVMirror on Ethereum, with no manual step. See README.md in this directory.
//
//   node keeper.js            long-running: follow L2, export stale statuses, drive them on L1
//   node keeper.js --once     one pass, then exit (0 nothing pending, 3 work remains, 1 error)
//
// Everything the keeper sends is permissionless (PoVExporter.exportStatus on L2; prove, resolve,
// finalize and relayMessage on L1). Its key holds gas money and no role.
"use strict";

const fs = require("fs");
const http = require("http");
const path = require("path");
const { ethers } = require("ethers");
const K = require("./lib");

const RL = require(path.join(process.env.EDMA_RELAY_DIR || path.join(__dirname, "..", "relay"), "lib.js"));

const EXPORTER_ABI = [
  ...RL.EXPORTER_ABI,
  "function isStatusStale(bytes32) view returns (bool)",
  "function exportStatus(bytes32 recordId, uint32 minGasLimit) returns (uint64)",
];
const GATE_ABI = [
  ...RL.GATE_ABI,
  "event RecordRevoked(bytes32 indexed recordId, bytes32 indexed appId, bytes32 indexed subject, string reason, address by)",
];
const exporterInterface = new ethers.Interface(EXPORTER_ABI);
const gateInterface = new ethers.Interface(GATE_ABI);
const TOPIC_RECORD = exporterInterface.getEvent("RecordExported").topicHash;
const TOPIC_STATUS = exporterInterface.getEvent("StatusExported").topicHash;
const TOPIC_REVOKED = gateInterface.getEvent("RecordRevoked").topicHash;
const RESERVE_ABI = [
  "event BuybackClosed(uint256 indexed id, address indexed operator, uint256 edsdCovered, uint256 edmBought, uint256 edmBurned, uint256 priceE18, bytes32 purchaseRef, bool destroyedInSupply, bool late)",
];
const L2EDM_ABI = [
  ...RL.L2_EDM_ABI,
  "error LedgerNotSet()",
  "error GasLimitOutOfRange(uint32 given, uint32 min, uint32 max)",
];
const reserveInterface = new ethers.Interface(RESERVE_ABI);
const l2EdmInterface = new ethers.Interface(L2EDM_ABI);
const TOPIC_BUYBACK_CLOSED = reserveInterface.getEvent("BuybackClosed").topicHash;
const TOPIC_BURN_REPORTED = l2EdmInterface.getEvent("BurnReported").topicHash;
const TOPIC_BRIDGE_INITIATED = RL.l2BridgeInterface.getEvent("ERC20BridgeInitiated").topicHash;
const BURN = "burn"; // recordId of burn-report messages (their nonce is the reported total)

const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

// ─── A signer that enforces the budget rails ─────────────────────────────────
/// Wraps the key. Every transaction, whoever builds it (the keeper itself or the relayer's
/// functions), passes `guard.before` — which refuses it when a rail is hit — and is written to
/// the spend ledger by `guard.after` before anything else happens.
class GuardedSigner extends ethers.AbstractSigner {
  constructor(inner, guard) {
    super(inner.provider);
    this.inner = inner;
    this.guard = guard;
    this.address = inner.address;
  }
  async getAddress() {
    return this.address;
  }
  connect(provider) {
    return new GuardedSigner(this.inner.connect(provider), this.guard);
  }
  signTransaction(tx) {
    return this.inner.signTransaction(tx);
  }
  signMessage(message) {
    return this.inner.signMessage(message);
  }
  signTypedData(domain, types, value) {
    return this.inner.signTypedData(domain, types, value);
  }
  async sendTransaction(tx) {
    const pop = await this.inner.populateTransaction(tx);
    const ticket = await this.guard.before(pop);
    const response = await this.inner.sendTransaction(pop);
    this.guard.after(response, pop, ticket);
    return response;
  }
}

class Guard {
  /// @param p { chain, provider, address, limits, keeper }
  /// Before each transaction the keeper sets `label` (the action), `ref` (the message) and `cls`
  /// (K.URGENT or K.DEFERRABLE: which rails apply; README "Work classes").
  constructor(p) {
    Object.assign(this, p);
    this.label = "tx";
    this.ref = null;
    this.cls = K.DEFERRABLE;
    this.lastRefusal = null;
    this.lastUrgentRefusal = null;
  }

  /// Set what the next transaction is for.
  use(label, ref, cls) {
    this.label = label;
    this.ref = ref;
    this.cls = cls === K.URGENT ? K.URGENT : K.DEFERRABLE;
  }

  async before(pop) {
    const { keeper, limits, chain } = this;
    const cls = this.cls === K.URGENT ? K.URGENT : K.DEFERRABLE;
    const urgent = cls === K.URGENT;
    const priceCap = urgent ? limits.urgentMaxGasPriceWei : limits.maxGasPriceWei;
    const fee = await this.provider.getFeeData();
    const price = fee.gasPrice ?? pop.gasPrice ?? pop.maxFeePerGas;
    let cap = BigInt(pop.maxFeePerGas ?? pop.gasPrice ?? price);
    // Never offer more than the class's cap, even when the network's price is below it right now.
    if (priceCap > 0n && cap > priceCap && BigInt(price) <= priceCap) {
      cap = priceCap;
      if (pop.maxFeePerGas !== null && pop.maxFeePerGas !== undefined) {
        pop.maxFeePerGas = cap;
        if (BigInt(pop.maxPriorityFeePerGas ?? 0n) > cap) pop.maxPriorityFeePerGas = cap;
      } else pop.gasPrice = cap;
    }
    const worstCaseWei = BigInt(pop.gasLimit) * cap;
    const balanceWei = await this.provider.getBalance(this.address);
    const now = keeper.now();
    const backlog = K.urgentBacklog(keeper.state.records, now);
    const pendingUrgent = chain === "l1" ? backlog.l1 : backlog.l2;
    // Deferrable work leaves alone what the pending urgent work needs.
    const reserve = urgent ? 0n : K.reserveWei(pendingUrgent, limits.urgentReserveGas, price);
    const verdict = K.checkBudget({
      limits, ledger: keeper.state.ledger, chain, now, gasPriceWei: price, worstCaseWei, balanceWei, cls,
      reserveWei: reserve, reserveCount: pendingUrgent,
    });
    if (!verdict.ok) {
      const refusal = { at: now, reason: verdict.reason, kind: verdict.kind, action: this.label, cls };
      this.lastRefusal = refusal;
      keeper.state.counters.budgetRefusals += 1;
      if (urgent) {
        this.lastUrgentRefusal = refusal;
        keeper.state.counters.urgentRefusals += 1;
        const oldest = backlog.oldest ? `, the oldest revoked ${backlog.oldest.ageSeconds} s ago (${backlog.oldest.recordId})` : "";
        keeper.log(`URGENT HELD ${this.label} on ${chain.toUpperCase()}: ${verdict.reason}; ${pendingUrgent} revocation(s) waiting${oldest}`);
      } else keeper.log(`REFUSED ${this.label}: ${verdict.reason}`);
      throw new K.BudgetError(verdict.reason);
    }
    return { worstCaseWei, cls, overOrdinary: Boolean(verdict.overOrdinary), spentBefore: K.spentInWindow(keeper.state.ledger, chain, now) };
  }

  after(response, pop, ticket) {
    const { keeper } = this;
    // Test hook: a crash right after the broadcast, before anything about it is persisted.
    keeper.faultSync(`${this.chain}:${this.label}:broadcast`);
    keeper.state.ledger.push({
      t: keeper.now(), chain: this.chain, action: this.label, cls: ticket.cls, overOrdinary: ticket.overOrdinary, ref: this.ref,
      hash: response.hash, nonce: Number(pop.nonce), worstCaseWei: ticket.worstCaseWei.toString(), feeWei: null, gasUsed: null,
    });
    if (ticket.overOrdinary) keeper.state.counters.urgentOverBudgetSends += 1;
    keeper.save(); // before the transaction is awaited: a crash now still knows what was sent
    keeper.log(`sent ${this.label} on ${this.chain.toUpperCase()}${ticket.cls === K.URGENT ? " (urgent)" : ""}: ${response.hash}`);
    if (ticket.overOrdinary) {
      keeper.log(`URGENT OVER BUDGET on ${this.chain.toUpperCase()}: ${this.label} sent although the last 24 h (${K.formatUnits(ticket.spentBefore, 18)} ETH) plus this transaction (up to ${K.formatUnits(ticket.worstCaseWei, 18)} ETH) pass the ordinary daily limit of ${K.formatUnits(this.limits.maxSpendPerDayWei, 18)} ETH; emergency ceiling ${K.formatUnits(this.limits.urgentMaxSpendPerDayWei, 18)} ETH`);
    }
  }
}

// ─── The keeper ──────────────────────────────────────────────────────────────
class Keeper {
  /// @param p {
  ///   cfg          configuration from lib.loadConfig
  ///   l1, l2       ethers providers
  ///   keyL1, keyL2 ethers signers with a provider (the same key on both chains, or two)
  ///   addresses    { exporter, gate, mirror, startBlock }
  ///   transport    | makeTransport(guardedL1Signer) → the L1 leg (transport-op.js on a real chain)
  ///   now          () → unix seconds (default: the wall clock)
  ///   log          (line) → void
  ///   fault        async (point) → void; tests throw here to simulate a crash at that point
  /// }
  constructor(p) {
    this.cfg = p.cfg;
    this.l1 = p.l1;
    this.l2 = p.l2;
    this.addresses = p.addresses;
    this.now = p.now || (() => Date.now() / 1000);
    this.log = p.log || (() => {});
    this.fault = p.fault || (async () => {});
    this.faultSync = p.faultSync || (() => {});
    this.secrets = p.secrets || [];
    this.guards = {
      l1: new Guard({ chain: "l1", provider: p.l1, address: p.keyL1.address, limits: p.cfg.limits.l1, keeper: this }),
      l2: new Guard({ chain: "l2", provider: p.l2, address: p.keyL2.address, limits: p.cfg.limits.l2, keeper: this }),
    };
    this.signerL1 = new GuardedSigner(p.keyL1, this.guards.l1);
    this.signerL2 = new GuardedSigner(p.keyL2, this.guards.l2);
    this.transport = p.transport || p.makeTransport(this.signerL1);
    this.exporter = new ethers.Contract(p.addresses.exporter, EXPORTER_ABI, this.signerL2);
    this.gate = new ethers.Contract(p.addresses.gate, GATE_ABI, p.l2);
    this.mirror = new ethers.Contract(p.addresses.mirror, RL.MIRROR_ABI, p.l1);
    // Bridge tokens (all optional): { edsd, l1Edsd, l2Edm, burnReserve, l2StandardBridge }
    this.bridge = { l2StandardBridge: RL.L2_STANDARD_BRIDGE, ...(p.addresses.bridge || {}) };
    const b = this.bridge;
    this.l2Edm = b.l2Edm ? new ethers.Contract(b.l2Edm, L2EDM_ABI, this.signerL2) : null;
    this.l1Edsd = b.l1Edsd ? new ethers.Contract(b.l1Edsd, RL.ERC20_ABI, p.l1) : null;
    this.l2Bridge = new ethers.Contract(b.l2StandardBridge, RL.L2_BRIDGE_ABI, p.l2);
    this.ledger = null;
    this.startedAt = this.now();
    this.live = { l1: {}, l2: {} };
    this.lastTick = { at: null, durationMs: null, error: null, consecutiveErrors: 0 };
    this.blockTimes = new Map();
    this.forceRescan = false;
    this.state = null;
  }

  // ── setup ──
  async init() {
    const [n1, n2] = [await this.l1.getNetwork(), await this.l2.getNetwork()];
    const identity = {
      l1ChainId: n1.chainId.toString(), l2ChainId: n2.chainId.toString(),
      exporter: this.addresses.exporter, gate: this.addresses.gate, mirror: this.addresses.mirror,
    };
    // The addresses must belong together: the exporter names its gate and its mirror.
    const [gateOfExporter, mirrorOfExporter] = [await this.exporter.GATE(), await this.exporter.mirror()];
    if (!same(gateOfExporter, this.addresses.gate)) throw new Error(`the exporter reads from gate ${gateOfExporter}, not ${this.addresses.gate}`);
    if (!same(mirrorOfExporter, this.addresses.mirror)) throw new Error(`the exporter sends to mirror ${mirrorOfExporter}, not ${this.addresses.mirror}`);
    const loaded = this.cfg.stateFile ? K.loadState(this.cfg.stateFile) : null;
    if (loaded) K.checkIdentity(loaded, identity);
    this.state = loaded || K.emptyState(identity);
    this.state.identity = identity;
    this.statusGasLimit = this.cfg.statusGasLimit || Number(await this.exporter.MIN_STATUS_GAS_LIMIT());
    this.startBlock = this.cfg.startBlock ?? this.addresses.startBlock ?? 0;
    this.transportInfo = await this.transport.init();
    if (this.l2Edm) {
      const ledger = await this.l2Edm.BURN_LEDGER();
      if (ledger !== ethers.ZeroAddress) this.ledger = new ethers.Contract(ledger, RL.BURN_LEDGER_ABI, this.l1);
      if (this.cfg.reportBurns && !this.ledger) throw new Error(`reportBurns is on, but L2EDM ${this.bridge.l2Edm} has no burn ledger`);
      if (this.cfg.reportBurns && !this.bridge.burnReserve) throw new Error("reportBurns is on, but no BurnReserve address is known (EDMA_KEEPER_BURN_RESERVE or a deployment file)");
    } else if (this.cfg.reportBurns) throw new Error("reportBurns is on, but no L2EDM address is known (EDMA_KEEPER_L2_EDM or a bridge file)");
    this.save();
    return this;
  }

  save() {
    if (this.cfg.stateFile) K.saveState(this.cfg.stateFile, this.state);
  }

  err(e) {
    return K.safeError(e, this.secrets);
  }

  // ── L2: where the keeper may act ──
  /// The newest L2 block at the configured safety level, or null when the node has none yet.
  async resolveHead() {
    const { tag, confirmations } = this.cfg.safetyLevel;
    let block;
    if (tag && tag !== "latest") block = await this.l2.getBlock(tag);
    else {
      const n = (await this.l2.getBlockNumber()) - confirmations;
      if (n < 0) return null;
      block = await this.l2.getBlock(n);
    }
    return block ? { number: block.number, hash: block.hash, timestamp: block.timestamp } : null;
  }

  async blockTime(number) {
    if (!this.blockTimes.has(number)) {
      const b = await this.l2.getBlock(number);
      if (!b) throw new Error(`L2 block ${number} not found`);
      if (this.blockTimes.size > 2000) this.blockTimes.clear();
      this.blockTimes.set(number, b.timestamp);
    }
    return this.blockTimes.get(number);
  }

  /// True when the block the checkpoint names is no longer part of the chain.
  async checkpointReorged() {
    const cp = this.state.checkpoint;
    if (!cp) return false;
    const b = await this.l2.getBlock(cp.block);
    return !b || b.hash !== cp.hash;
  }

  /// A block the keeper already acted on has disappeared. Forget everything that was derived
  /// from L2 events and read it again from the start block; keep what is anchored on L1 (a
  /// message that was executed there stays executed) and the spend ledger.
  async handleReorg(why) {
    this.state.counters.reorgs += 1;
    this.log(`L2 reorganisation below the safety level (${why}): re-reading the events from block ${this.startBlock}`);
    const old = this.state.records;
    for (const [key, m] of Object.entries(this.state.messages)) {
      const receipt = await this.l2.getTransactionReceipt(m.l2TxHash);
      if (receipt && receipt.blockHash === m.l2BlockHash) continue;
      if (m.stage === "done" && m.doneBy === "l1") continue;
      this.log(`  dropped ${m.kind} message ${key}: its L2 transaction ${m.l2TxHash} is no longer in the chain`);
      if (this.transport.forget) this.transport.forget(m);
      delete this.state.messages[key];
    }
    for (const [key, m] of Object.entries(this.state.burns)) {
      const receipt = await this.l2.getTransactionReceipt(m.l2TxHash);
      if (receipt && receipt.blockHash === m.l2BlockHash) continue;
      if (m.stage === "done" && m.doneBy === "l1") continue;
      if (this.transport.forget) this.transport.forget(m);
      delete this.state.burns[key];
    }
    this.state.bridgeWatch = {};
    this.state.records = {};
    this.reorgCarry = old;
    this.state.checkpoint = null;
    this.rescanning = true;
    this.blockTimes.clear();
    this.forceRescan = false;
    this.save();
  }

  // ── L2: events ──
  async scanLogs(from, to, onLog) {
    const address = [this.addresses.exporter, this.addresses.gate];
    const topics = [TOPIC_RECORD, TOPIC_STATUS, TOPIC_REVOKED];
    const b = this.bridge;
    if (b.burnReserve) address.push(b.burnReserve), topics.push(TOPIC_BUYBACK_CLOSED);
    if (b.l2Edm) address.push(b.l2Edm), topics.push(TOPIC_BURN_REPORTED);
    if (this.cfg.bridgeChecks && (b.edsd || b.l2Edm)) address.push(b.l2StandardBridge), topics.push(TOPIC_BRIDGE_INITIATED);
    for (let start = from; start <= to; start += this.cfg.logChunk) {
      const end = Math.min(to, start + this.cfg.logChunk - 1);
      const logs = await this.l2.getLogs({ address, topics: [topics], fromBlock: start, toBlock: end });
      logs.sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);
      for (const log of logs) await onLog(log);
    }
  }

  /// Apply one event to the state. Idempotent. Returns true when it told the keeper something new.
  async ingest(log, { count = true } = {}) {
    const st = this.state;
    const topic = log.topics[0];
    if (same(log.address, this.addresses.exporter) && (topic === TOPIC_RECORD || topic === TOPIC_STATUS)) {
      const a = exporterInterface.parseLog({ topics: [...log.topics], data: log.data }).args;
      const recordId = a.recordId.toLowerCase();
      const status = Number(a.status);
      let rec = st.records[recordId];
      if (!rec) {
        const carried = this.reorgCarry && this.reorgCarry[recordId];
        rec = st.records[recordId] = {
          firstExportBlock: log.blockNumber, everValid: false, pending: false, revokedAtBlock: null, revokedAtTime: null,
          exportTx: null, deliveredAt: carried ? carried.deliveredAt : null, lastError: null,
        };
      }
      if (status === K.VALID) rec.everValid = true;
      const key = K.messageKey(recordId, a.nonce);
      const existing = st.messages[key];
      if (existing && existing.l2TxHash === log.transactionHash && existing.l2BlockHash === log.blockHash) return false;
      rec.pending = true;
      const fresh = K.newMessage({
        recordId, nonce: a.nonce, kind: topic === TOPIC_RECORD ? "record" : "status", status, sender: a.sender,
        own: same(a.sender, this.signerL2.address), l2TxHash: log.transactionHash, l2Block: log.blockNumber, l2BlockHash: log.blockHash,
        l2Time: await this.blockTime(log.blockNumber), now: this.now(),
      });
      // Same (record, nonce) in another transaction or block: the chain was reorganised under it.
      st.messages[key] = existing && existing.stage === "done" ? { ...fresh, stage: "done", doneAt: existing.doneAt, doneBy: existing.doneBy } : fresh;
      return true;
    }
    if (await this.ingestBridge(log, { count })) return true;
    if (same(log.address, this.addresses.gate) && topic === TOPIC_REVOKED) {
      const a = gateInterface.parseLog({ topics: [...log.topics], data: log.data }).args;
      const recordId = a.recordId.toLowerCase();
      const rec = st.records[recordId];
      if (!rec) {
        // Never exported: L1 holds nothing that could be behind. Not the keeper's business.
        if (count) st.counters.revocationsIgnoredNotExported += 1;
        return false;
      }
      if (rec.revokedAtBlock === log.blockNumber) return false;
      rec.revokedAtBlock = log.blockNumber;
      rec.revokedAtTime = await this.blockTime(log.blockNumber);
      rec.pending = true;
      if (count) st.counters.revocationsSeen += 1;
      return true;
    }
    return false;
  }

  /// The bridge part of ingest: BuybackClosed, BurnReported, bridge withdrawals of EDSD / EDM.
  async ingestBridge(log, { count = true } = {}) {
    const st = this.state;
    const topic = log.topics[0];
    const b = this.bridge;
    if (b.burnReserve && same(log.address, b.burnReserve) && topic === TOPIC_BUYBACK_CLOSED) {
      const key = `${log.transactionHash}:${log.index}`;
      if (st.lastBuybackSeen === key) return false;
      st.lastBuybackSeen = key;
      st.burnDue = true;
      if (count) st.counters.buybacksSeen += 1;
      return true;
    }
    if (b.l2Edm && same(log.address, b.l2Edm) && topic === TOPIC_BURN_REPORTED) {
      const a = l2EdmInterface.parseLog({ topics: [...log.topics], data: log.data }).args;
      const key = K.messageKey(BURN, a.totalBurned);
      const existing = st.burns[key];
      if (existing && existing.l2TxHash === log.transactionHash && existing.l2BlockHash === log.blockHash) return false;
      if (existing && existing.stage === "done") return false; // the same total, delivered by an earlier report
      const tx = await this.l2.getTransaction(log.transactionHash);
      st.burns[key] = K.newMessage({
        recordId: BURN, nonce: a.totalBurned, kind: "burn-report", status: 0, sender: tx ? tx.from : null,
        own: Boolean(tx && same(tx.from, this.signerL2.address)), l2TxHash: log.transactionHash, l2Block: log.blockNumber,
        l2BlockHash: log.blockHash, l2Time: await this.blockTime(log.blockNumber), now: this.now(),
      });
      return true;
    }
    if (same(log.address, b.l2StandardBridge) && topic === TOPIC_BRIDGE_INITIATED) {
      const a = RL.l2BridgeInterface.parseLog({ topics: [...log.topics], data: log.data }).args;
      const token = b.edsd && same(a.localToken, b.edsd) ? "EDSD" : b.l2Edm && same(a.localToken, b.l2Edm) ? "EDM" : null;
      if (!token) return false;
      const key = `${log.transactionHash}:${log.index}`;
      if (st.bridgeWatch[key]) return false;
      st.bridgeWatch[key] = {
        l2TxHash: log.transactionHash, logIndex: log.index, l2Block: log.blockNumber, l2Token: a.localToken, token,
        amount: a.amount.toString(), to: a.to, relayed: false, failed: false, checkedAt: null, error: null,
        label: `${token === "EDSD" ? "USDvf" : token} bridge withdrawal of ${RL.formatUnits(a.amount, token === "EDSD" ? 6 : 18)} to ${a.to}`,
      };
      return true;
    }
    return false;
  }

  async follow(head) {
    const cp = this.state.checkpoint;
    const from = cp ? cp.block + 1 : this.startBlock;
    if (from > head.number) return 0;
    let n = 0;
    await this.scanLogs(from, head.number, async (log) => {
      if (await this.ingest(log, { count: !this.rescanning })) n += 1;
    });
    // The head must still be the block the logs were read up to.
    const again = await this.l2.getBlock(head.number);
    if (!again || again.hash !== head.hash) throw new Error(`L2 block ${head.number} changed while its events were read; retrying on the next pass`);
    this.state.checkpoint = { block: head.number, hash: head.hash };
    this.reorgCarry = null;
    this.rescanning = false;
    this.save();
    return n;
  }

  // ── L2: send the stale statuses ──
  async inFlight(chain) {
    const provider = chain === "l1" ? this.l1 : this.l2;
    const address = chain === "l1" ? this.signerL1.address : this.signerL2.address;
    const [latest, pending] = [await provider.getTransactionCount(address, "latest"), await provider.getTransactionCount(address, "pending")];
    return pending > latest;
  }

  async exportStale(head) {
    let sent = 0;
    for (const [recordId, rec] of K.urgentFirst(Object.entries(this.state.records), this.state.records)) {
      if (!rec.pending) continue;
      // Decide on the state at the safety level …
      const staleAtHead = await this.exporter.isStatusStale(recordId, { blockTag: head.number });
      if (!staleAtHead) {
        rec.pending = false;
        rec.lastError = null;
        continue;
      }
      // … and look at the newest state before paying: if a status export is already in a block
      // above the safety level (ours from before a restart, or another keeper's), do not send a
      // second one. The record stays on the watch list until that export is itself safe.
      const staleNow = await this.exporter.isStatusStale(recordId);
      if (!staleNow) {
        this.state.counters.exportsSkippedAlreadySent += rec.waitingForSafe ? 0 : 1;
        rec.waitingForSafe = true;
        continue;
      }
      rec.waitingForSafe = false;
      if (await this.inFlight("l2")) {
        rec.lastError = "an earlier L2 transaction of this key is still pending";
        continue;
      }
      try {
        // Urgent when Ethereum knows the record (README "Work classes").
        rec.l1Known = Boolean(await this.mirror.isKnown(recordId));
        this.guards.l2.use("exportStatus", recordId, rec.l1Known ? K.URGENT : K.DEFERRABLE);
        const tx = await this.exporter.exportStatus(recordId, this.statusGasLimit);
        rec.exportTx = tx.hash;
        this.save();
        await this.fault("export:broadcast");
        const receipt = await this.waitFor(tx);
        if (receipt.status !== 1) throw new Error(`exportStatus ${tx.hash} reverted`);
        this.state.counters.exportsSent += 1;
        rec.lastError = null;
        rec.waitingForSafe = true;
        sent += 1;
        this.log(`exported the status of ${recordId} from L2 (tx ${tx.hash}, block ${receipt.blockNumber}, gas ${receipt.gasUsed})`);
        this.save();
        await this.fault("export:mined");
      } catch (e) {
        if (e && e.simulatedCrash) throw e;
        rec.lastError = this.err(e);
        if (!(e && e.budget)) this.log(`exportStatus for ${recordId} failed: ${rec.lastError}`);
      }
    }
    return sent;
  }

  async waitFor(tx) {
    const receipt = await tx.wait(1, this.cfg.txTimeoutSeconds * 1000);
    if (!receipt) throw new Error(`transaction ${tx.hash} was not mined`);
    return receipt;
  }

  // ── L1: drive the messages ──
  setStage(m, stage) {
    if (m.stage !== stage) {
      m.stage = stage;
      m.stageSince = this.now();
    }
  }

  async markDone(m, by) {
    const rec = this.state.records[m.recordId];
    this.setStage(m, "done");
    m.doneAt = this.now();
    m.doneBy = by;
    m.blocker = null;
    const now = this.now();
    if (rec && !rec.deliveredAt) {
      rec.deliveredAt = now;
      this.state.counters.delivered += 1;
      this.state.lastDelivery = {
        recordId: m.recordId, nonce: m.nonce, at: Math.floor(now), by,
        secondsFromRevocation: rec.revokedAtTime ? Math.max(0, Math.floor(now - rec.revokedAtTime)) : null,
        l1GasUsed: m.l1GasUsed || "0", l1FeeWei: m.l1FeeWei || "0",
      };
      this.log(`revocation of ${m.recordId} is effective on L1${rec.revokedAtTime ? ` ${Math.floor(now - rec.revokedAtTime)} s after the L2 revocation` : ""} (L1 gas ${m.l1GasUsed || 0})`);
    }
    // Every other message of the record that was still to be delivered is now unnecessary.
    for (const other of Object.values(this.state.messages)) {
      if (other !== m && other.recordId === m.recordId && K.ACTIVE_STAGES.includes(other.stage)) {
        this.setStage(other, "done");
        other.doneAt = now;
        other.doneBy = "another message";
        other.blocker = null;
      }
    }
  }

  /// Read the receipts of the transactions the ledger has not booked yet.
  async book() {
    for (const e of this.state.ledger) {
      if (e.feeWei !== null && e.feeWei !== undefined) continue;
      const provider = e.chain === "l1" ? this.l1 : this.l2;
      const receipt = await provider.getTransactionReceipt(e.hash);
      if (!receipt) {
        // Replaced or dropped: the nonce was used by something else, or it has been gone too long.
        const address = e.chain === "l1" ? this.signerL1.address : this.signerL2.address;
        const used = await provider.getTransactionCount(address, "latest");
        if (used > e.nonce || this.now() - e.t > 20 * this.cfg.txTimeoutSeconds) {
          e.feeWei = "0";
          e.gasUsed = "0";
          e.dropped = true;
        }
        continue;
      }
      let fee = receipt.gasUsed * (receipt.gasPrice ?? 0n);
      if (e.chain === "l2") {
        // OP Stack receipts carry the L1 data fee separately.
        const raw = await provider.send("eth_getTransactionReceipt", [e.hash]).catch(() => null);
        if (raw && raw.l1Fee) fee += BigInt(raw.l1Fee);
      }
      e.feeWei = fee.toString();
      e.gasUsed = receipt.gasUsed.toString();
      e.block = receipt.blockNumber;
      e.reverted = receipt.status !== 1;
      const t = this.state.totals[e.chain];
      t.txs += 1;
      t.gasUsed = (BigInt(t.gasUsed) + receipt.gasUsed).toString();
      t.feeWei = (BigInt(t.feeWei) + fee).toString();
      const m = e.chain === "l1" && e.ref ? this.state.messages[e.ref] || this.state.burns[e.ref] : null;
      if (m) {
        m.l1GasUsed = (BigInt(m.l1GasUsed || 0) + receipt.gasUsed).toString();
        m.l1FeeWei = (BigInt(m.l1FeeWei || 0) + fee).toString();
      }
    }
    this.state.ledger = K.pruneLedger(this.state.ledger, this.now());
  }

  async driveAll() {
    const st = this.state;
    const byRecord = new Map();
    for (const m of Object.values(st.messages)) {
      if (!byRecord.has(m.recordId)) byRecord.set(m.recordId, []);
      byRecord.get(m.recordId).push(m);
    }
    let paused = null;
    let actions = 0;
    for (const [recordId, msgs] of K.urgentFirst([...byRecord], st.records)) {
      const rec = st.records[recordId];
      if (!rec) continue;
      const open = msgs.filter((m) => m.stage !== "done" && m.stage !== "lost");
      if (open.length === 0) continue;
      let { drive, roles } = K.assignRoles(msgs.filter((m) => m.stage !== "lost"), rec.everValid);
      // A message that already cost L1 gas is kept, whatever was learned about lower nonces since.
      const begun = open.find((m) => (m.stage === "proven" || m.stage === "finalized_failed") && m.status === K.REVOKED);
      if (begun && drive && K.messageKey(begun.recordId, begun.nonce) !== drive) {
        roles[drive] = "superseded";
        drive = K.messageKey(begun.recordId, begun.nonce);
        roles[drive] = "drive";
      }
      for (const m of open) {
        const role = roles[K.messageKey(m.recordId, m.nonce)];
        if (role === "ignored") this.setStage(m, "ignored");
        else if (role === "superseded") this.setStage(m, "superseded");
        else if (m.stage === "ignored" || m.stage === "superseded") this.setStage(m, "sent");
      }
      const m = drive ? st.messages[drive] : null;
      if (!m || m.stage === "done") continue;
      if (paused === null) paused = await this.transport.paused();
      this.live.l1.paused = paused;
      try {
        actions += await this.drive(m, paused);
      } catch (e) {
        if (e && e.simulatedCrash) throw e;
        m.lastError = this.err(e);
        this.log(`message ${drive}: ${m.lastError}`);
      }
    }
    if (paused === null) this.live.l1.paused = await this.transport.paused();
    return actions;
  }

  async drive(m, paused) {
    const key = K.messageKey(m.recordId, m.nonce);
    // Delivered already — by this message through somebody else's transactions, or by another one?
    // storedStatusOf, not statusOf: the mirror reports REVOKED for a record that a newer one of
    // the same subject supersedes, although no revocation was ever delivered for it.
    const [mirrorStatus, mirrorNonce] = [Number(await this.mirror.storedStatusOf(m.recordId)), await this.mirror.lastNonce(m.recordId)];
    if (mirrorStatus === K.REVOKED || mirrorNonce >= BigInt(m.nonce)) {
      await this.book();
      await this.markDone(m, "l1");
      this.save();
      return 0;
    }
    // Urgent only while Ethereum knows the record (re-read every pass: a record relayed later
    // makes its revocation urgent from the next pass on).
    const rec = this.state.records[m.recordId];
    const l1Known = Boolean(await this.mirror.isKnown(m.recordId));
    if (rec) rec.l1Known = l1Known;
    m.cls = K.workClass(m, { l1Known });
    if (paused) {
      m.blocker = "the L1 messenger is paused: nothing can be sent";
      return 0;
    }
    return this.driveL1(m, key, () => this.markDone(m, "l1"), m.cls);
  }

  /// The L1 part of carrying one message (an export message or a burn report): plan with the
  /// transport, act when allowed (grace periods, budget rails of the message's class `cls`, one
  /// transaction in flight).
  async driveL1(m, key, onDone, cls = K.DEFERRABLE) {
    const cfg = this.cfg;
    if (this.now() < m.nextAttemptAt) return 0;
    // The L2 transaction must still be where it was.
    const receipt = await this.l2.getTransactionReceipt(m.l2TxHash);
    if (!receipt || receipt.blockHash !== m.l2BlockHash) {
      this.forceRescan = true;
      m.blocker = "its L2 transaction moved or disappeared: re-reading the chain";
      return 0;
    }
    let actions = 0;
    for (let step = 0; step < 4; step++) {
      const plan = await this.transport.plan(m);
      if (plan.stage === "done") {
        await this.book();
        await onDone();
        this.save();
        return actions;
      }
      this.setStage(m, plan.stage);
      m.blocker = plan.blocker;
      if (!plan.action) break;
      const action = plan.action;
      const now = this.now();
      if (!m.actionableSince[action]) m.actionableSince[action] = now;
      // Somebody else's message: give its sender's keeper time to do the step itself. A game:
      // give op-challenger time to resolve it. Only then spend this key's gas.
      const grace = Math.max(m.own ? 0 : cfg.foreignGraceSeconds, action === "resolve" ? cfg.resolveGraceSeconds : 0);
      const waited = now - m.actionableSince[action];
      if (waited < grace) {
        m.blocker = `could ${action} now; waiting another ${Math.ceil(grace - waited)} s for ${action === "resolve" && m.own ? "a challenger to resolve the game" : "the sender's own keeper"}`;
        break;
      }
      if (action === "resolve" && !cfg.resolveGames) {
        m.blocker = "the dispute game can be resolved, and resolveGames is off: waiting for somebody else to resolve it";
        break;
      }
      if (await this.inFlight("l1")) {
        m.blocker = "an earlier L1 transaction of this key is still pending";
        break;
      }
      const attempt = m.attempts[action] || 0;
      this.guards.l1.use(action, key, cls);
      try {
        const result = await this.transport.execute(m, action, { attempt });
        for (const t of result.txs) m.txs.push({ ...t, at: Math.floor(now) });
        m.lastError = null;
        m.blocker = null;
        delete m.actionableSince[action];
        this.state.counters.l1Actions += 1;
        actions += 1;
        this.log(`${action} of ${m.kind} message ${key}: ${result.outcome}`);
        this.save();
        await this.fault(`${action}:done`);
        await this.book();
      } catch (e) {
        if (e && e.simulatedCrash) throw e;
        await this.book().catch(() => {});
        if (e && e.budget) {
          m.blocker = `budget: ${e.message}`;
          break;
        }
        if (e && e.txs) for (const t of e.txs) m.txs.push({ ...t, at: Math.floor(now), failed: true });
        m.attempts[action] = attempt + 1;
        m.nextAttemptAt = now + K.backoffSeconds(attempt + 1, cfg.backoffBaseSeconds, cfg.backoffMaxSeconds);
        m.lastError = this.err(e);
        this.state.counters.l1ActionErrors += 1;
        this.log(`${action} of ${key} failed (attempt ${attempt + 1}, next in ${Math.ceil(m.nextAttemptAt - now)} s): ${m.lastError}`);
        this.save();
        break;
      }
    }
    return actions;
  }

  // ── EDM burns: report after a buyback, carry the report to L1 ──
  /// After BuybackClosed (or in a sweep): L2EDM.reportBurned when its counter is ahead of the
  /// last value sent. Paid from the L2 budget like exportStatus.
  async reportBurnsStep(head, { sweep = false } = {}) {
    if (!this.cfg.reportBurns || !this.l2Edm) return 0;
    const st = this.state;
    const at = { blockTag: head.number };
    const [total, last] = [await this.l2Edm.totalBurned(at), await this.l2Edm.lastReportedBurned(at)];
    if (!K.burnReportDue({ totalBurned: total, lastReportedBurned: last, triggered: st.burnDue || sweep })) {
      if (total <= last) st.burnDue = false;
      return 0;
    }
    // A report sent above the safety level (ours before a restart, or anybody's) is not repeated.
    if ((await this.l2Edm.lastReportedBurned()) >= total) return 0;
    if (await this.inFlight("l2")) return 0;
    try {
      this.guards.l2.use("reportBurned", K.messageKey(BURN, total), K.DEFERRABLE);
      const tx = await this.l2Edm.reportBurned(this.cfg.burnReportGasLimit);
      const receipt = await this.waitFor(tx);
      if (receipt.status !== 1) throw new Error(`reportBurned ${tx.hash} reverted`);
      st.burnDue = false;
      st.counters.burnReportsSent += 1;
      // Track the report at once (the follower would see its BurnReported only on the next pass).
      for (const l of receipt.logs) {
        if (same(l.address, this.bridge.l2Edm) && l.topics[0] === TOPIC_BURN_REPORTED) await this.ingestBridge(l);
      }
      st.burnError = null;
      this.log(`reported ${RL.formatUnits(total, 18)} EDM burned on L2 to the L1 ledger (tx ${tx.hash}, gas ${receipt.gasUsed})`);
      this.save();
      return 1;
    } catch (e) {
      if (e && e.simulatedCrash) throw e;
      st.burnError = this.err(e);
      if (!(e && e.budget)) this.log(`reportBurned failed: ${st.burnError}`);
      return 0;
    }
  }

  /// Carry the highest burn report the ledger does not have yet; lower ones are superseded.
  async driveBurns(paused) {
    const st = this.state;
    const open = Object.entries(st.burns).filter(([, m]) => K.ACTIVE_STAGES.includes(m.stage) || m.stage === "superseded");
    if (open.length === 0 || !this.ledger) return 0;
    const onL1 = await this.ledger.burnedOnL2();
    const plan = K.planBurnReports(open.map(([key, m]) => ({ key, total: m.nonce })), onL1);
    for (const key of plan.done) {
      const m = st.burns[key];
      const byOther = m.stage === "superseded";
      this.setStage(m, "done");
      m.doneAt = this.now();
      m.doneBy = byOther ? "a higher report" : "l1";
      m.blocker = null;
      if (!byOther) st.counters.burnReportsDelivered += 1;
    }
    for (const key of plan.superseded) this.setStage(st.burns[key], "superseded");
    if (!plan.drive) return 0;
    const m = st.burns[plan.drive];
    if (m.stage === "superseded") this.setStage(m, "sent");
    if (paused) {
      m.blocker = "the L1 messenger is paused: nothing can be sent";
      return 0;
    }
    try {
      return await this.driveL1(m, plan.drive, async () => {
        this.setStage(m, "done");
        m.doneAt = this.now();
        m.doneBy = "l1";
        m.blocker = null;
        st.counters.burnReportsDelivered += 1;
        // Lower reports are covered by this one: nothing to carry for them any more.
        for (const other of Object.values(st.burns)) {
          if (other !== m && other.stage === "superseded" && BigInt(other.nonce) <= BigInt(m.nonce)) {
            this.setStage(other, "done");
            other.doneAt = this.now();
            other.doneBy = "a higher report";
          }
        }
        this.log(`burn report of ${RL.formatUnits(m.nonce, 18)} EDM is on L1 (ledger ${await this.ledger.getAddress()}, L1 gas ${m.l1GasUsed || 0})`);
      }, K.DEFERRABLE);
    } catch (e) {
      if (e && e.simulatedCrash) throw e;
      m.lastError = this.err(e);
      this.log(`burn report ${plan.drive}: ${m.lastError}`);
      return 0;
    }
  }

  // ── Bridge alerts ──
  /// L1EDSD must never have more supply than the EDSD the L2StandardBridge holds for it; a bridge
  /// withdrawal of EDSD or EDM that failed in the L1 messenger must be replayed by somebody.
  async checkBridges() {
    if (!this.cfg.bridgeChecks) return;
    const st = this.state;
    const b = this.bridge;
    let supply = null, escrow = null;
    if (this.l1Edsd && b.edsd) {
      supply = await this.l1Edsd.totalSupply();
      escrow = await this.l2Bridge.deposits(b.edsd, b.l1Edsd);
    }
    const watch = [];
    for (const w of Object.values(st.bridgeWatch)) {
      if (!w.relayed && this.transport.messageState) {
        try {
          const s = await this.transport.messageState(w);
          w.relayed = s.relayed;
          w.failed = s.failed;
          w.error = null;
        } catch (e) {
          w.error = this.err(e);
        }
        w.checkedAt = Math.floor(this.now());
      }
      watch.push(w);
    }
    const before = new Set((st.alerts || []).map((a) => a.detail));
    st.alerts = K.bridgeAlerts({ l1EdsdSupply: supply, escrow, watch });
    for (const a of st.alerts) if (!before.has(a.detail)) this.log(`ALERT ${a.kind}: ${a.detail}`);
    st.bridgeCheck = {
      at: Math.floor(this.now()),
      l1EdsdSupply: supply === null ? null : supply.toString(), escrow: escrow === null ? null : escrow.toString(),
      watched: watch.length, failed: watch.filter((w) => w.failed && !w.relayed).length,
    };
  }

  // ── Reconciliation ──
  /// For every record ever exported, compare the gate's status, the last status sent and the
  /// mirror's status. Reads all export and revocation events again from the start block,
  /// whatever the checkpoint says, so anything the follower missed is found here.
  async sweep(head) {
    const st = this.state;
    const trackedBefore = new Set(Object.keys(st.messages));
    const knownBefore = new Set(Object.keys(st.records));
    let missed = 0;
    await this.scanLogs(this.startBlock, head.number, async (log) => {
      if (await this.ingest(log, { count: false })) missed += 1;
    });
    const drift = [];
    let inSync = 0;
    const at = { blockTag: head.number };
    for (const [recordId, rec] of Object.entries(st.records)) {
      const [gateStatus, lastSent, exportCount] = [
        Number((await this.gate.getRecord(recordId, at)).status), Number(await this.exporter.lastExportedStatus(recordId, at)),
        await this.exporter.exportCount(recordId, at),
      ];
      const [mirrorStatus, mirrorKnown, mirrorNonce] = [
        Number(await this.mirror.storedStatusOf(recordId)), await this.mirror.isKnown(recordId), await this.mirror.lastNonce(recordId),
      ];
      rec.l1Known = Boolean(mirrorKnown);
      const tracked = Object.values(st.messages).some(
        (m) => m.recordId === recordId && m.status === K.REVOKED && trackedBefore.has(K.messageKey(m.recordId, m.nonce)) &&
          [...K.ACTIVE_STAGES, "done"].includes(m.stage)
      );
      const d = K.classifyDrift({ gateStatus, lastSent, mirrorStatus, mirrorKnown, mirrorNonce, exportCount, tracked });
      if (d.kind === "stale_unsent") rec.pending = true;
      if (mirrorStatus === K.REVOKED && !rec.deliveredAt) rec.deliveredAt = this.now();
      if (d.kind === "in_sync") {
        inSync += 1;
        continue;
      }
      drift.push({
        recordId, kind: d.kind, note: d.note, gate: K.RECORD_STATUS[gateStatus], lastSent: K.RECORD_STATUS[lastSent],
        mirror: K.RECORD_STATUS[mirrorStatus], exportCount: exportCount.toString(), mirrorNonce: mirrorNonce.toString(),
        newToKeeper: !knownBefore.has(recordId),
        action: d.kind === "stale_unsent" ? "exportStatus queued" : d.kind === "undelivered" ? "message now tracked" : d.kind === "inconsistent" ? "none: investigate" : "none",
      });
    }
    st.sweep = { at: Math.floor(this.now()), head: head.number, records: Object.keys(st.records).length, inSync, missedEvents: missed, drift };
    st.counters.sweeps += 1;
    st.counters.sweepMissed += missed;
    this.save();
    const real = drift.filter((d) => ["stale_unsent", "undelivered", "inconsistent"].includes(d.kind));
    this.log(`sweep at L2 block ${head.number}: ${st.sweep.records} exported record(s), ${inSync} in sync, ${drift.length - real.length} in flight or not on L1, ${real.length} drifted${missed ? `, ${missed} event(s) the follower had not seen` : ""}`);
    for (const d of real) this.log(`  drift ${d.kind}: ${d.recordId} gate ${d.gate}, last sent ${d.lastSent}, mirror ${d.mirror} → ${d.action}`);
    return st.sweep;
  }

  sweepDue() {
    if (this.cfg.sweepIntervalSeconds === 0) return false;
    return !this.state.sweep || this.now() - this.state.sweep.at >= this.cfg.sweepIntervalSeconds;
  }

  // ── One pass ──
  async tick({ sweep = false } = {}) {
    const started = Date.now();
    const summary = { head: null, newEvents: 0, exportsSent: 0, l1Actions: 0, swept: false, pending: 0, reorg: false };
    try {
      await this.book();
      const head = await this.resolveHead();
      if (head) {
        summary.head = head.number;
        if (this.forceRescan || (await this.checkpointReorged())) {
          await this.handleReorg(this.forceRescan ? "a tracked transaction moved" : `block ${this.state.checkpoint.block} changed`);
          summary.reorg = true;
        }
        summary.newEvents = await this.follow(head);
        if (sweep || this.sweepDue()) {
          await this.sweep(head);
          summary.swept = true;
        }
        summary.exportsSent = await this.exportStale(head);
        summary.burnReports = await this.reportBurnsStep(head, { sweep: summary.swept });
      }
      summary.l1Actions = await this.driveAll();
      if (Object.keys(this.state.burns).length) {
        summary.l1Actions += await this.driveBurns(this.live.l1.paused === undefined ? await this.transport.paused() : this.live.l1.paused);
      }
      await this.checkBridges();
      await this.book();
      await this.readLive(head);
      this.state.counters.ticks += 1;
      this.lastTick = { at: this.now(), durationMs: Date.now() - started, error: null, consecutiveErrors: 0 };
      this.save();
    } catch (e) {
      if (e && e.simulatedCrash) throw e;
      this.state.counters.tickErrors += 1;
      this.lastTick = { ...this.lastTick, durationMs: Date.now() - started, error: this.err(e), consecutiveErrors: this.lastTick.consecutiveErrors + 1 };
      this.log(`pass failed: ${this.lastTick.error}`);
      try {
        this.save();
      } catch (_) { /* reported through health */ }
      summary.error = this.lastTick.error;
    }
    summary.pending = this.pendingCount();
    this.writeStatus();
    return summary;
  }

  /// Work that is not finished: records waiting for their export, messages not yet on L1.
  pendingCount() {
    const recs = Object.values(this.state.records).filter((r) => r.pending).length;
    const msgs = Object.values(this.state.messages).filter((m) => K.ACTIVE_STAGES.includes(m.stage)).length;
    const burns = Object.values(this.state.burns).filter((m) => K.ACTIVE_STAGES.includes(m.stage)).length;
    return recs + msgs + burns + (this.cfg.reportBurns && this.state.burnDue ? 1 : 0);
  }

  async readLive(head) {
    const [fee1, fee2] = [await this.l1.getFeeData(), await this.l2.getFeeData()];
    this.live.l1 = {
      ...this.live.l1, latest: await this.l1.getBlockNumber(), gasPriceWei: fee1.gasPrice,
      balanceWei: await this.l1.getBalance(this.signerL1.address), lastRefusal: this.guards.l1.lastRefusal,
      lastUrgentRefusal: this.guards.l1.lastUrgentRefusal,
    };
    this.live.l2 = {
      latest: await this.l2.getBlockNumber(), head: head ? head.number : null, gasPriceWei: fee2.gasPrice,
      balanceWei: await this.l2.getBalance(this.signerL2.address), lastRefusal: this.guards.l2.lastRefusal,
      lastUrgentRefusal: this.guards.l2.lastUrgentRefusal,
    };
  }

  health() {
    return K.buildHealth(this.state, {
      now: this.now(), startedAt: this.startedAt,
      address: { l1: this.signerL1.address, l2: this.signerL2.address },
      l1: this.live.l1, l2: this.live.l2, limits: this.cfg.limits, lastTick: this.lastTick, config: this.cfg, transport: this.transportInfo,
    });
  }

  writeStatus() {
    if (!this.cfg.statusFile) return;
    try {
      const file = this.cfg.statusFile;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.health(), null, 1) + "\n");
      fs.renameSync(tmp, file);
    } catch (e) {
      this.log(`could not write the status file: ${this.err(e)}`);
    }
  }
}

// ─── HTTP: /healthz, /status, /metrics ───────────────────────────────────────
function startHttp(keeper, { port, host }) {
  const server = http.createServer((req, res) => {
    const url = (req.url || "/").split("?")[0];
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { allow: "GET, HEAD" });
      return res.end();
    }
    let h;
    try {
      h = keeper.health();
    } catch (e) {
      res.writeHead(500, { "content-type": "text/plain" });
      return res.end("health unavailable\n");
    }
    if (url === "/metrics") {
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" });
      return res.end(K.renderMetrics(h));
    }
    if (url === "/healthz") {
      res.writeHead(h.status === "failing" ? 503 : 200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ status: h.status, failing: h.failing, problems: h.problems }) + "\n");
    }
    if (url === "/" || url === "/status") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(h, null, 1) + "\n");
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found: /healthz /status /metrics\n");
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}

// ─── Command line ────────────────────────────────────────────────────────────
const USAGE = `usage: keeper.js [--once] [--sweep] [--config <file.json>] [--state <file>] [--safety latest|safe|finalized|<n>] [--http-port <n>]

  --once      one pass (follow, export, drive what can be done now), then exit:
              0 nothing pending, 3 work remains (run again later), 1 error
  --sweep     run the full reconciliation in the first pass
  Configuration: environment variables (see README.md) or a JSON file; the environment wins.
  Keys: EDMA_KEEPER_KEY (or EDMA_KEEPER_L1_KEY / EDMA_KEEPER_L2_KEY), or EDMA_KEEPER_KEY_FILE.
  On the local devnet (L1 chain 900) the key defaults to account 18 of the public test mnemonic.`;

const DEVNET_L1_CHAIN_ID = 900n;
const DEVNET_MNEMONIC = "test test test test test test test test test test test junk";
const DEVNET_KEEPER_PATH = "m/44'/60'/0'/0/18";

function readKey(env, names) {
  for (const name of names) {
    if (env[name]) return env[name].trim();
    if (env[`${name}_FILE`]) return fs.readFileSync(env[`${name}_FILE`], "utf8").trim();
  }
  return null;
}

function loadAddresses(cfg) {
  let dep = null;
  const file = cfg.deployment || (fs.existsSync("/deployments/devnet/addresses.json") ? "/deployments/devnet/addresses.json" : null);
  if (file) dep = JSON.parse(fs.readFileSync(file, "utf8"));
  const exp = (dep && dep.export) || {};
  const a = {
    exporter: cfg.exporter || exp.exporter, gate: cfg.gate || (dep && dep.contracts && dep.contracts.PoVGate), mirror: cfg.mirror || exp.mirror,
    l1Messenger: cfg.l1Messenger || (exp.l1 && exp.l1.messenger), portal: cfg.portal || null,
    startBlock: cfg.startBlock ?? (dep && dep.blockNumber) ?? 0, file, chainId: dep ? dep.chainId : null, l1ChainId: exp.l1 ? exp.l1.chainId : null,
  };
  for (const k of ["exporter", "gate", "mirror", "l1Messenger"]) {
    if (!a[k] || !ethers.isAddress(a[k])) throw new Error(`no ${k} address: give a deployment file (EDMA_ADDRESSES) or EDMA_KEEPER_${k.replace(/[A-Z]/g, (c) => "_" + c).toUpperCase()}`);
  }
  // Bridge tokens: options, else the bridge file of script/bridge, else the deployment file.
  let bf = null;
  if (cfg.bridgeFile) bf = JSON.parse(fs.readFileSync(cfg.bridgeFile, "utf8"));
  else if (dep && dep.bridge) bf = dep.bridge;
  bf = bf || {};
  const pick = (...xs) => xs.find((x) => typeof x === "string" && ethers.isAddress(x)) || null;
  const edmOfDeployment = dep && dep.burn && dep.burn.edm;
  a.bridge = {
    edsd: pick(cfg.edsd, bf.l1Edsd && bf.l1Edsd.remoteToken, dep && dep.contracts && dep.contracts.EDSD),
    l1Edsd: pick(cfg.l1Edsd, bf.l1Edsd && bf.l1Edsd.address, bf.L1EDSD),
    l2Edm: pick(cfg.l2Edm, bf.edm && bf.edm.l2Edm && bf.edm.l2Edm.address, bf.L2EDM,
      dep && dep.burn && dep.burn.edmIsMock === false && dep.burn.edmIsL2Edm ? edmOfDeployment : null),
    burnReserve: pick(cfg.burnReserve, dep && dep.contracts && dep.contracts.BurnReserve),
    l2StandardBridge: cfg.l2StandardBridge || RL.L2_STANDARD_BRIDGE,
  };
  return a;
}

/// One keeper per state file: a lock file with a heartbeat. A lock whose heartbeat is older than
/// `staleAfter` seconds belonged to a process that died and is taken over.
function acquireLock(stateFile, staleAfter) {
  const file = `${stateFile}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const mine = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const write = () => fs.writeFileSync(file, JSON.stringify({ owner: mine, at: Date.now() }));
  if (fs.existsSync(file)) {
    let other = null;
    try {
      other = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (_) { /* unreadable: take it */ }
    if (other && Date.now() - other.at < staleAfter * 1000) {
      throw new Error(`another keeper uses the state file ${stateFile} (lock ${file}, heartbeat ${Math.round((Date.now() - other.at) / 1000)} s ago). Two keepers need two state files.`);
    }
  }
  write();
  return {
    beat: write,
    release: () => {
      try {
        const cur = JSON.parse(fs.readFileSync(file, "utf8"));
        if (cur.owner === mine) fs.unlinkSync(file);
      } catch (_) { /* gone already */ }
    },
  };
}

async function main() {
  const cfg = K.loadConfig({ env: process.env, argv: process.argv.slice(2) });
  if (cfg.help) {
    console.log(USAGE);
    return 0;
  }
  const clock = () => new Date().toISOString().slice(11, 19);
  const log = (line) => console.log(`[${clock()}] keeper: ${line}`);
  const l1 = new ethers.JsonRpcProvider(cfg.l1Rpc);
  const l2 = new ethers.JsonRpcProvider(cfg.l2Rpc);
  const [l1ChainId, l2ChainId] = [(await l1.getNetwork()).chainId, (await l2.getNetwork()).chainId];
  const addresses = loadAddresses(cfg);
  if (addresses.chainId !== null && BigInt(addresses.chainId) !== l2ChainId) throw new Error(`the deployment file is for L2 chain ${addresses.chainId}, the L2 RPC is chain ${l2ChainId}`);
  if (addresses.l1ChainId !== null && BigInt(addresses.l1ChainId) !== l1ChainId) throw new Error(`the deployment file names L1 chain ${addresses.l1ChainId}, the L1 RPC is chain ${l1ChainId}`);

  let key1 = readKey(process.env, ["EDMA_KEEPER_L1_KEY", "EDMA_KEEPER_KEY"]);
  let key2 = readKey(process.env, ["EDMA_KEEPER_L2_KEY", "EDMA_KEEPER_KEY"]);
  let keyNote = "from the environment";
  if (!key1 || !key2) {
    if (l1ChainId !== DEVNET_L1_CHAIN_ID) throw new Error("set EDMA_KEEPER_KEY (or EDMA_KEEPER_KEY_FILE): the key that pays the gas on both chains");
    const w = ethers.HDNodeWallet.fromPhrase(DEVNET_MNEMONIC, undefined, DEVNET_KEEPER_PATH);
    key1 = key1 || w.privateKey;
    key2 = key2 || w.privateKey;
    keyNote = "devnet default (public test mnemonic, account 18)";
  }
  const secrets = [key1, key2, cfg.l1Rpc, cfg.l2Rpc];
  const keyL1 = new ethers.Wallet(key1, l1);
  const keyL2 = new ethers.Wallet(key2, l2);

  const { OpStackTransport } = require("./transport-op");
  const keeper = new Keeper({
    cfg, l1, l2, keyL1, keyL2, addresses, log, secrets,
    makeTransport: (signer) => new OpStackTransport({ l1, l2, signer, l1Messenger: addresses.l1Messenger, portal: addresses.portal, cfg, log }),
  });
  const lock = acquireLock(cfg.stateFile, Math.max(120, 10 * cfg.pollSeconds));
  let server = null;
  try {
    await keeper.init();
    log(`L1 chain ${l1ChainId} (${K.redactUrl(cfg.l1Rpc)}), L2 chain ${l2ChainId} (${K.redactUrl(cfg.l2Rpc)})`);
    log(`key ${keyNote}: L1 ${keyL1.address}, L2 ${keyL2.address}`);
    log(`exporter ${addresses.exporter}, gate ${addresses.gate}, mirror ${addresses.mirror}, start block ${keeper.startBlock}`);
    log(`safety level ${cfg.safety}; L1 leg: ${JSON.stringify(keeper.transportInfo)}`);
    log(`state ${cfg.stateFile}${keeper.state.checkpoint ? ` (resuming after L2 block ${keeper.state.checkpoint.block})` : " (new)"}; status ${cfg.statusFile}`);
    log(`rails: L1 ≤ ${cfg.maxL1GasPriceGwei} gwei, ≤ ${cfg.maxL1SpendPerDayEth} ETH/24 h, alarm below ${cfg.minL1BalanceEth} ETH; L2 ≤ ${cfg.maxL2GasPriceGwei} gwei, ≤ ${cfg.maxL2SpendPerDayEth} ETH/24 h, alarm below ${cfg.minL2BalanceEth} ETH`);
    log(`urgent rails (revocations): L1 ≤ ${cfg.maxL1UrgentGasPriceGwei} gwei, emergency ceiling ${cfg.maxL1UrgentSpendPerDayEth} ETH/24 h, reserve ${cfg.l1UrgentReserveGas} gas per pending revocation; L2 ≤ ${cfg.maxL2UrgentGasPriceGwei} gwei, ceiling ${cfg.maxL2UrgentSpendPerDayEth} ETH/24 h, reserve ${cfg.l2UrgentReserveGas} gas (0 = off)`);
    if (cfg.httpPort && !cfg.once) {
      server = await startHttp(keeper, { port: cfg.httpPort, host: cfg.httpHost });
      log(`health on http://${cfg.httpHost}:${cfg.httpPort}/healthz /status /metrics`);
    }

    let stop = false;
    let wake = () => {};
    const onSignal = (name) => {
      log(`${name}: finishing the current pass, then stopping`);
      stop = true;
      wake();
    };
    process.on("SIGINT", () => onSignal("SIGINT"));
    process.on("SIGTERM", () => onSignal("SIGTERM"));

    let first = true;
    let lastLine = "";
    for (;;) {
      const s = await keeper.tick({ sweep: first && cfg.sweepNow });
      first = false;
      lock.beat();
      const h = keeper.health();
      const line = `L2 block ${s.head}, ${s.pending} pending, status ${h.status}${h.problems.length ? ` (${h.problems.join("; ")})` : ""}`;
      if (s.newEvents || s.exportsSent || s.l1Actions || s.swept || s.error || line.replace(/block \d+/, "") !== lastLine.replace(/block \d+/, "")) {
        log(`pass: ${s.newEvents} new event(s), ${s.exportsSent} export(s), ${s.l1Actions} L1 action(s); ${line}`);
        for (const m of h.messages.pending) log(`  ${m.kind} ${m.recordId.slice(0, 10)}… nonce ${m.nonce}: ${m.stage}${m.blocker ? ` — ${m.blocker}` : ""}${m.lastError ? ` — last error: ${m.lastError}` : ""}`);
      }
      lastLine = line;
      if (cfg.once) return s.error ? 1 : s.pending ? 3 : 0;
      if (stop) return 0;
      await new Promise((resolve) => {
        const t = setTimeout(resolve, cfg.pollSeconds * 1000);
        wake = () => {
          clearTimeout(t);
          resolve();
        };
      });
      if (stop) return 0;
    }
  } finally {
    if (server) server.close();
    lock.release();
  }
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      console.error(`[${new Date().toISOString().slice(11, 19)}] keeper: ✗ ${K.safeError(error, [process.env.EDMA_KEEPER_KEY, process.env.EDMA_KEEPER_L1_KEY, process.env.EDMA_KEEPER_L2_KEY, process.env.EDMA_L1_RPC_URL, process.env.EDMA_L2_RPC_URL])}`);
      process.exit(1);
    }
  );
}

module.exports = { Keeper, GuardedSigner, Guard, startHttp, acquireLock, loadAddresses, EXPORTER_ABI, GATE_ABI };
