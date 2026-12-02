"use strict";
// One collection pass: reads both chains and the rollup node and returns a Snapshot.
// Each section is independent: a failing section is reported (edma_exporter_section_ok = 0,
// edma_exporter_section_errors_total) and the others still produce their metrics.

const { id: keccakId } = require("ethers");
const { Snapshot } = require("./metrics");

const RECORD_EXPORTED_TOPIC = keccakId("RecordExported(bytes32,bytes32,uint8,uint64,address)");

const SIG = {
  paused: "function paused() view returns (bool)",
  totalSupply: "function totalSupply() view returns (uint256)",
  decimals: "function decimals() view returns (uint8)",
  deposits: "function deposits(address,address) view returns (uint256)",
  burnedOnL2: "function burnedOnL2() view returns (uint256)",
  ledgerUpdatedAt: "function updatedAt() view returns (uint64)",
  totalBurned: "function totalBurned() view returns (uint256)",
  lastReportedBurned: "function lastReportedBurned() view returns (uint256)",
  totalBridgedIn: "function totalBridgedIn() view returns (uint256)",
  totalBridgedOut: "function totalBridgedOut() view returns (uint256)",
  pendingDefaultAdmin: "function pendingDefaultAdmin() view returns (address newAdmin, uint48 schedule)",
  pendingNetworkAdmin: "function pendingNetworkAdmin() view returns (address)",
  pendingApplicationOwner: "function pendingApplicationOwner(bytes32) view returns (address)",
  recordCount: "function recordCount() view returns (uint256)",
  claimCount: "function claimCount() view returns (uint256)",
  orderCount: "function orderCount() view returns (uint256)",
  receiptCount: "function receiptCount() view returns (uint256)",
  totalLocked: "function totalLocked() view returns (uint256)",
  pendingRedemptions: "function pendingRedemptions() view returns (uint256)",
  totalEdmBurned: "function totalEdmBurned() view returns (uint256)",
  edsdOutstanding: "function edsdOutstanding() view returns (uint256)",
  edsdOverdue: "function edsdOverdue() view returns (uint256)",
  buybackCount: "function buybackCount() view returns (uint256)",
  totalEdsdReceived: "function totalEdsdReceived() view returns (uint256)",
  ettTotalMinted: "function totalMinted() view returns (uint256)",
  certificateCount: "function certificateCount() view returns (uint256)",
  retiredCount: "function retiredCount() view returns (uint256)",
  deviceCount: "function deviceCount() view returns (uint256)",
  isStatusStale: "function isStatusStale(bytes32) view returns (bool)",
  gameCount: "function gameCount() view returns (uint256)",
  gameAtIndex: "function gameAtIndex(uint256) view returns (uint32 gameType, uint64 timestamp, address proxy)",
  l2SequenceNumber: "function l2SequenceNumber() view returns (uint256)",
  l2BlockNumber: "function l2BlockNumber() view returns (uint256)",
  gameCreator: "function gameCreator() view returns (address)",
  batcherHash: "function batcherHash() view returns (bytes32)",
  disputeGameFactory: "function disputeGameFactory() view returns (address)",
  anchorStateRegistry: "function anchorStateRegistry() view returns (address)",
};

const ZERO = "0x0000000000000000000000000000000000000000";

/// Every address the exporter can use; each is reported as configured or not.
const TARGETS = {
  l2: ["PoVRegistry", "PoVGate", "OneClaimLedger", "EDSD", "FeeRouter", "TradeSettlement", "BurnReserve", "EnergyApplication",
    "EnergyLedger", "EnergyCertificate", "PoVExporter", "L2EDM", "L2StandardBridge"],
  l1: ["L1EDSD", "L1EDMBurnLedger", "PoVMirror", "OptimismPortal", "SystemConfig", "DisputeGameFactory"],
};

/// bigint amount with `decimals` → JS number of whole tokens (6 significant decimals kept exactly).
function toUnits(v, decimals) {
  const b = BigInt(v);
  const d = BigInt(decimals);
  if (d <= 6n) return Number(b) / 10 ** decimals;
  return Number(b / 10n ** (d - 6n)) / 1e6;
}

const hexToNum = (h) => (h === null || h === undefined ? null : Number(BigInt(h)));

function emptyState() {
  return {
    op: { loaded: false },
    batch: { forwardNext: null, backNext: null, backFloor: null, backDone: false, floorTs: null, last: null, seen: 0 },
    records: { cursor: null, ids: [], known: new Set(), stale: new Map(), rr: 0 },
    decimals: {},
    sectionErrors: {},
    passes: 0,
  };
}

class Collector {
  constructor(cfg, reader, state = emptyState(), log = () => {}) {
    this.cfg = cfg;
    this.r = reader;
    this.state = state;
    this.log = log;
  }

  async section(snap, name, fn) {
    try {
      await fn();
      snap.gauge("edma_exporter_section_ok", "1 when the section's last pass succeeded.", { section: name }, 1);
    } catch (e) {
      this.state.sectionErrors[name] = (this.state.sectionErrors[name] || 0) + 1;
      snap.gauge("edma_exporter_section_ok", "1 when the section's last pass succeeded.", { section: name }, 0);
      this.log(`section ${name}: ${e.message}`);
    }
  }

  /// A view call that never throws: null on failure, and the failure is counted per contract.
  async read(snap, chain, contract, address, sig, args = []) {
    if (!address) return null;
    try {
      const v = await this.r.call(chain, address, SIG[sig] || sig, args);
      snap.gauge("edma_contract_read_ok", "1 when the read succeeded in this pass.", { contract, read: sig.split("(")[0] }, 1);
      return v;
    } catch (e) {
      snap.gauge("edma_contract_read_ok", "1 when the read succeeded in this pass.", { contract, read: sig.split("(")[0] }, 0);
      this.state.readErrors = (this.state.readErrors || 0) + 1;
      return null;
    }
  }

  async decimalsOf(snap, chain, contract, address, fallback) {
    const k = `${chain}:${address}`;
    if (this.state.decimals[k] === undefined) {
      const d = await this.read(snap, chain, contract, address, "decimals");
      if (d === null) return fallback;
      this.state.decimals[k] = Number(d);
    }
    return this.state.decimals[k];
  }

  async collect(nowSec = Math.floor(Date.now() / 1000)) {
    const snap = new Snapshot();
    const t0 = Date.now();
    this.state.passes++;
    const cfg = this.cfg;

    snap.gauge("edma_exporter_up", "1 while the exporter runs.", {}, 1);
    for (const [k, v] of Object.entries({ l1: cfg.l1RpcUrl, l2: cfg.l2RpcUrl, rollup: cfg.rollupRpcUrl })) {
      snap.gauge("edma_exporter_target_configured", "1 when this input is configured.", { target: `rpc_${k}` }, v ? 1 : 0);
    }
    for (const k of TARGETS.l2) snap.gauge("edma_exporter_target_configured", "1 when this input is configured.", { target: k }, cfg.l2[k] ? 1 : 0);
    for (const k of TARGETS.l1) snap.gauge("edma_exporter_target_configured", "1 when this input is configured.", { target: k }, cfg.l1[k] ? 1 : 0);

    const ctx = { now: nowSec };
    await this.section(snap, "rpc", () => this.rpcHealth(snap, ctx));
    if (this.r.has("rollup") || this.r.has("l2")) await this.section(snap, "heads", () => this.heads(snap, ctx));
    if (this.r.has("l1")) {
      await this.section(snap, "op_discovery", () => this.discover(snap));
      if (this.state.op.inbox) await this.section(snap, "batches", () => this.batches(snap, ctx));
      if (this.state.op.factory) await this.section(snap, "proposals", () => this.proposals(snap, ctx));
    }
    await this.section(snap, "balances", () => this.balances(snap));
    await this.section(snap, "contracts", () => this.contracts(snap, ctx));
    if (this.r.has("l2") && cfg.l2.PoVExporter) await this.section(snap, "exporter_records", () => this.exporterRecords(snap, ctx));

    for (const [section, n] of Object.entries(this.state.sectionErrors)) {
      snap.counter("edma_exporter_section_errors_total", "Failed passes per section since start.", { section }, n);
    }
    for (const [chain, st] of Object.entries(this.r.stats || {})) {
      snap.counter("edma_rpc_requests_total", "JSON-RPC requests sent by the exporter.", { chain }, st.requests);
      snap.counter("edma_rpc_errors_total", "JSON-RPC requests that failed (transport, HTTP or RPC error; reverts excluded).", { chain }, st.errors);
      snap.counter("edma_rpc_reverts_total", "eth_call requests that reverted.", { chain }, st.reverts);
    }
    snap.counter("edma_exporter_read_errors_total", "Contract reads that failed since start.", {}, this.state.readErrors || 0);
    snap.counter("edma_exporter_passes_total", "Collection passes since start.", {}, this.state.passes);
    snap.gauge("edma_exporter_last_pass_timestamp_seconds", "Unix time of the last pass.", {}, nowSec);
    snap.gauge("edma_exporter_pass_duration_seconds", "Duration of the last pass.", {}, (Date.now() - t0) / 1000);
    return snap;
  }

  // ── RPC reachability and L1 head ──
  async rpcHealth(snap, ctx) {
    let failed = 0;
    for (const chain of ["l1", "l2", "rollup"]) {
      if (!this.r.has(chain)) continue;
      const t = Date.now();
      try {
        if (chain === "rollup") {
          ctx.syncStatus = await this.r.rpc("rollup", "optimism_syncStatus", []);
        } else {
          const blk = await this.r.block(chain, "latest");
          if (!blk) throw new Error("no latest block");
          const num = hexToNum(blk.number), ts = hexToNum(blk.timestamp);
          snap.gauge("edma_chain_head_number", "Latest block number the RPC reports.", { chain }, num);
          snap.gauge("edma_chain_head_timestamp_seconds", "Timestamp of the latest block.", { chain }, ts);
          // Negative values mean this host's clock is behind the chain's (clock skew).
          snap.gauge("edma_chain_head_age_seconds", "Local time minus the latest block's timestamp.", { chain }, ctx.now - ts);
          if (chain === "l1") ctx.l1Head = { number: num, timestamp: ts };
          if (chain === "l2") ctx.l2Latest = { number: num, timestamp: ts };
          if (blk.baseFeePerGas) snap.gauge("edma_chain_base_fee_gwei", "Base fee of the latest block.", { chain }, Number(BigInt(blk.baseFeePerGas)) / 1e9);
        }
        snap.gauge("edma_rpc_up", "1 when the endpoint answered this pass.", { chain }, 1);
      } catch (e) {
        failed++;
        snap.gauge("edma_rpc_up", "1 when the endpoint answered this pass.", { chain }, 0);
        this.log(`rpc ${chain}: ${e.message}`);
      }
      snap.gauge("edma_rpc_latency_seconds", "Latency of the probe request.", { chain }, (Date.now() - t) / 1000);
    }
    if (failed) throw new Error(`${failed} endpoint(s) down`);
  }

  // ── L2 heads: op-node sync status, else the L2 node's block tags ──
  async heads(snap, ctx) {
    let heads = null, source = null;
    if (this.r.has("rollup")) {
      try {
        const s = ctx.syncStatus || (await this.r.rpc("rollup", "optimism_syncStatus", []));
        heads = {
          unsafe: s.unsafe_l2, safe: s.safe_l2, finalized: s.finalized_l2,
        };
        source = "rollup";
        if (s.head_l1 && s.current_l1) {
          snap.gauge("edma_l1_derivation_lag_blocks", "L1 blocks between the L1 head op-node sees and the L1 block derivation has reached.", {}, s.head_l1.number - s.current_l1.number);
          snap.gauge("edma_l1_origin_number", "L1 block numbers op-node reports.", { type: "head" }, s.head_l1.number);
          snap.gauge("edma_l1_origin_number", "L1 block numbers op-node reports.", { type: "current" }, s.current_l1.number);
          if (s.safe_l1) snap.gauge("edma_l1_origin_number", "L1 block numbers op-node reports.", { type: "safe" }, s.safe_l1.number);
          if (s.finalized_l1) snap.gauge("edma_l1_origin_number", "L1 block numbers op-node reports.", { type: "finalized" }, s.finalized_l1.number);
        }
      } catch (e) {
        this.log(`syncStatus: ${e.message}`);
      }
    }
    if (!heads && this.r.has("l2")) {
      heads = {};
      for (const tag of ["latest", "safe", "finalized"]) {
        const b = await this.r.block("l2", tag);
        heads[tag === "latest" ? "unsafe" : tag] = b ? { number: hexToNum(b.number), timestamp: hexToNum(b.timestamp) } : null;
      }
      source = "l2_block_tags";
    }
    if (!heads) throw new Error("no head source");
    snap.gauge("edma_l2_head_source", "Where the heads were read (1 = this source).", { source }, 1);
    const unsafe = heads.unsafe && heads.unsafe.number;
    for (const type of ["unsafe", "safe", "finalized"]) {
      const h = heads[type];
      if (!h) continue;
      snap.gauge("edma_l2_head_number", "L2 head block number.", { type }, h.number);
      snap.gauge("edma_l2_head_timestamp_seconds", "L2 head block timestamp.", { type }, h.timestamp);
      snap.gauge("edma_l2_head_age_seconds", "Local time minus the head block's timestamp.", { type }, ctx.now - h.timestamp);
      if (unsafe !== null && unsafe !== undefined) snap.gauge("edma_l2_head_lag_blocks", "Blocks between the unsafe head and this head.", { type }, unsafe - h.number);
    }
    ctx.heads = heads;
  }

  // ── Where the batch inbox, batcher and dispute game factory are ──
  async discover(snap) {
    const op = this.state.op;
    const cfg = this.cfg;
    if (!op.rollupLoaded && this.r.has("rollup")) {
      try {
        const rc = await this.r.rpc("rollup", "optimism_rollupConfig", []);
        op.inbox = op.inbox || rc.batch_inbox_address;
        op.portal = op.portal || rc.deposit_contract_address;
        op.systemConfig = op.systemConfig || rc.l1_system_config_address;
        op.genesisBatcher = rc.genesis && rc.genesis.system_config && rc.genesis.system_config.batcherAddr;
        op.rollupLoaded = true;
      } catch (e) {
        this.log(`rollupConfig: ${e.message}`);
      }
    }
    op.inbox = cfg.batchInbox || op.inbox || null;
    op.portal = cfg.l1.OptimismPortal || op.portal || null;
    op.systemConfig = cfg.l1.SystemConfig || op.systemConfig || null;
    // The batcher can be rotated through SystemConfig: read it every pass.
    let batcher = cfg.batcher;
    if (!batcher && op.systemConfig) {
      const h = await this.read(snap, "l1", "SystemConfig", op.systemConfig, "batcherHash");
      if (h) batcher = "0x" + h.slice(-40);
    }
    op.batcher = batcher || op.genesisBatcher || null;
    if (!op.factory) {
      op.factory = cfg.l1.DisputeGameFactory || null;
      if (!op.factory && op.portal) {
        op.factory = await this.read(snap, "l1", "OptimismPortal", op.portal, "disputeGameFactory");
        if (!op.factory) {
          const asr = await this.read(snap, "l1", "OptimismPortal", op.portal, "anchorStateRegistry");
          if (asr) op.factory = await this.read(snap, "l1", "AnchorStateRegistry", asr, "disputeGameFactory");
        }
      }
      if (!op.factory && op.systemConfig) op.factory = await this.read(snap, "l1", "SystemConfig", op.systemConfig, "disputeGameFactory");
      if (op.factory === ZERO) op.factory = null;
    }
    for (const [k, v] of Object.entries({ batch_inbox: op.inbox, batcher: op.batcher, dispute_game_factory: op.factory, optimism_portal: op.portal, system_config: op.systemConfig })) {
      snap.gauge("edma_op_address_known", "1 when the exporter knows this OP Stack address.", { name: k, address: v || "" }, v ? 1 : 0);
    }
    if (!op.inbox || !op.factory) throw new Error(`incomplete: inbox=${op.inbox} factory=${op.factory}`);
  }

  // ── Batches: transactions from the batcher to the batch inbox on L1 ──
  isBatchTx(tx) {
    const op = this.state.op;
    if (!tx || !tx.to || tx.to.toLowerCase() !== op.inbox.toLowerCase()) return false;
    return !op.batcher || (tx.from && tx.from.toLowerCase() === op.batcher.toLowerCase());
  }

  async scanBlock(n) {
    const b = await this.r.block("l1", n, true);
    if (!b) return null;
    const found = (b.transactions || []).some((tx) => this.isBatchTx(tx));
    return { number: n, timestamp: hexToNum(b.timestamp), found };
  }

  async batches(snap, ctx) {
    const st = this.state.batch;
    const head = ctx.l1Head ? ctx.l1Head.number : await this.r.blockNumber("l1");
    let budget = this.cfg.batchBlocksPerPoll;
    if (st.forwardNext === null) {
      st.forwardNext = head + 1;
      st.backNext = head;
      st.backFloor = Math.max(0, head - this.cfg.batchLookbackBlocks + 1);
    }
    // New blocks first (newest information), oldest of them first so `last` ends at the newest.
    // If more blocks arrived than the budget allows, skip ahead: a monitor needs the present.
    if (head - st.forwardNext + 1 > budget) st.forwardNext = head - budget + 1;
    while (st.forwardNext <= head && budget > 0) {
      const r = await this.scanBlock(st.forwardNext);
      budget--;
      if (r && r.found) {
        st.last = { block: r.number, timestamp: r.timestamp };
        st.seen++;
      }
      st.forwardNext++;
    }
    // Startup look-back, newest first, until one batch is found or the window is exhausted.
    while (!st.last && !st.backDone && budget > 0) {
      const r = await this.scanBlock(st.backNext);
      budget--;
      if (r && r.found) {
        st.last = { block: r.number, timestamp: r.timestamp };
        st.seen++;
      }
      if (r) st.floorTs = r.timestamp;
      st.backNext--;
      if (st.backNext < st.backFloor) st.backDone = true;
    }
    snap.gauge("edma_batcher_scan_head", "Last L1 block scanned for batches.", {}, st.forwardNext - 1);
    snap.counter("edma_batcher_batches_seen_total", "Batch transactions seen since start.", {}, st.seen);
    snap.gauge("edma_batcher_last_batch_known", "1 when a batch was found; 0 while the look-back is running or found none.", {}, st.last ? 1 : 0);
    if (st.last) {
      snap.gauge("edma_batcher_last_batch_l1_block", "L1 block of the last batch transaction.", {}, st.last.block);
      snap.gauge("edma_batcher_last_batch_timestamp_seconds", "Timestamp of the L1 block of the last batch.", {}, st.last.timestamp);
      snap.gauge("edma_batcher_last_batch_age_seconds", "Seconds since the last batch landed on L1 (lower bound when none was found in the look-back).", {}, ctx.now - st.last.timestamp);
    } else if (st.backDone && st.floorTs !== null) {
      snap.gauge("edma_batcher_last_batch_age_seconds", "Seconds since the last batch landed on L1 (lower bound when none was found in the look-back).", {}, ctx.now - st.floorTs);
    }
  }

  // ── Proposals: the newest dispute game ──
  async proposals(snap, ctx) {
    const f = this.state.op.factory;
    const count = await this.r.call("l1", f, SIG.gameCount);
    const n = Number(count);
    snap.gauge("edma_dispute_games_total", "Games created in the DisputeGameFactory.", {}, n);
    if (n === 0) return;
    const [gameType, timestamp, proxy] = await this.r.call("l1", f, SIG.gameAtIndex, [n - 1]);
    const ts = Number(timestamp);
    snap.gauge("edma_proposal_last_timestamp_seconds", "Creation time of the newest game.", {}, ts);
    snap.gauge("edma_proposal_age_seconds", "Seconds since the newest game was created.", {}, ctx.now - ts);
    snap.gauge("edma_proposal_last_game_type", "Game type of the newest game.", {}, Number(gameType));
    // Super-root games commit to an L2 timestamp (l2SequenceNumber), output-root games to an L2
    // block number (l2BlockNumber; newer output-root games also answer l2SequenceNumber with the
    // block number). Told apart by magnitude: a 2 s chain needs 63 years to reach block 1e9.
    let pos = await this.r.call("l1", proxy, SIG.l2SequenceNumber).catch(() => null);
    if (pos === null) pos = await this.r.call("l1", proxy, SIG.l2BlockNumber).catch(() => null);
    if (pos !== null) {
      const v = Number(pos);
      if (v >= 1e9) {
        snap.gauge("edma_proposal_last_l2_timestamp_seconds", "L2 timestamp the newest (super-root) game commits to.", {}, v);
        if (ctx.heads && ctx.heads.safe) snap.gauge("edma_proposal_l2_lag_seconds", "Safe head timestamp minus the L2 time of the newest proposal.", {}, ctx.heads.safe.timestamp - v);
      } else {
        snap.gauge("edma_proposal_last_l2_block", "L2 block the newest (output-root) game commits to.", {}, v);
        if (ctx.heads && ctx.heads.safe) snap.gauge("edma_proposal_l2_lag_blocks", "Safe head minus the L2 block of the newest proposal.", {}, ctx.heads.safe.number - v);
      }
    }
    if (!this.cfg.proposer && !this.state.op.proposer) {
      const creator = await this.r.call("l1", proxy, SIG.gameCreator).catch(() => null);
      if (creator && creator !== ZERO) this.state.op.proposer = creator;
    }
  }

  // ── Balances of operational keys and fee vaults ──
  async balances(snap) {
    const accounts = [...this.cfg.accounts];
    const op = this.state.op;
    const has = (role, chain) => accounts.some((a) => a.role === role && a.chain === chain);
    if (op.batcher && !has("batcher", "l1")) accounts.push({ role: "batcher", chain: "l1", address: op.batcher });
    if (op.proposer && !has("proposer", "l1")) accounts.push({ role: "proposer", chain: "l1", address: op.proposer });
    let failed = 0;
    for (const a of accounts) {
      if (!this.r.has(a.chain)) continue;
      try {
        const wei = await this.r.balance(a.chain, a.address);
        snap.gauge("edma_account_balance_ether", "Balance of an operational account.", { role: a.role, chain: a.chain, address: a.address }, toUnits(wei, 18));
      } catch (e) {
        failed++;
      }
    }
    if (this.r.has("l2")) {
      for (const [vault, address] of Object.entries(this.cfg.feeVaults)) {
        try {
          const wei = await this.r.balance("l2", address);
          snap.gauge("edma_fee_vault_balance_ether", "Balance of an L2 fee vault predeploy.", { vault, address }, toUnits(wei, 18));
        } catch (e) {
          failed++;
        }
      }
    }
    if (failed) throw new Error(`${failed} balance read(s) failed`);
  }

  // ── EDMA contracts: pause flags, invariants, admin hand-overs, protocol counters ──
  async contracts(snap, ctx) {
    const { l1, l2, apps } = this.cfg;
    const L2 = this.r.has("l2"), L1 = this.r.has("l1");

    const pausable = [["l2", "PoVGate"], ["l2", "EDSD"], ["l2", "TradeSettlement"], ["l2", "BurnReserve"], ["l2", "EnergyApplication"], ["l1", "L1EDSD"]];
    for (const [chain, name] of pausable) {
      const a = (chain === "l2" ? l2 : l1)[name];
      if (!a || !this.r.has(chain)) continue;
      const p = await this.read(snap, chain, name, a, "paused");
      if (p !== null) snap.gauge("edma_contract_paused", "1 while the contract is paused.", { contract: name, chain }, p ? 1 : 0);
    }

    // L1EDSD.totalSupply() <= L2StandardBridge.deposits(EDSD, L1EDSD)
    if (L1 && L2 && l1.L1EDSD && l2.EDSD) {
      const supply = await this.read(snap, "l1", "L1EDSD", l1.L1EDSD, "totalSupply");
      const escrow = await this.read(snap, "l2", "L2StandardBridge", l2.L2StandardBridge, "deposits", [l2.EDSD, l1.L1EDSD]);
      const dec = await this.decimalsOf(snap, "l1", "L1EDSD", l1.L1EDSD, 6);
      if (supply !== null) snap.gauge("edma_bridge_l1edsd_supply", "Supply of USDvf (bridged) on Ethereum, L1EDSD.totalSupply (tokens).", {}, toUnits(supply, dec));
      if (escrow !== null) snap.gauge("edma_bridge_edsd_escrow", "USDvf held by the L2StandardBridge for USDvf (bridged), deposits(EDSD, L1EDSD) (tokens).", {}, toUnits(escrow, dec));
      if (supply !== null && escrow !== null) {
        snap.gauge("edma_invariant_ok", "1 while the invariant holds, 0 when violated.", { invariant: "l1edsd_supply_le_escrow" }, supply <= escrow ? 1 : 0);
      }
    }

    // L1EDMBurnLedger.burnedOnL2() <= L2EDM.totalBurned(); the difference is burned but not yet on L1.
    if (L2 && l2.L2EDM) {
      const dec = await this.decimalsOf(snap, "l2", "L2EDM", l2.L2EDM, 18);
      const burned = await this.read(snap, "l2", "L2EDM", l2.L2EDM, "totalBurned");
      const reported = await this.read(snap, "l2", "L2EDM", l2.L2EDM, "lastReportedBurned");
      const supply = await this.read(snap, "l2", "L2EDM", l2.L2EDM, "totalSupply");
      const bIn = await this.read(snap, "l2", "L2EDM", l2.L2EDM, "totalBridgedIn");
      const bOut = await this.read(snap, "l2", "L2EDM", l2.L2EDM, "totalBridgedOut");
      if (burned !== null) snap.gauge("edma_l2edm_total_burned", "L2EDM.totalBurned (EDM).", {}, toUnits(burned, dec));
      if (reported !== null) snap.gauge("edma_l2edm_last_reported_burned", "L2EDM.lastReportedBurned (EDM).", {}, toUnits(reported, dec));
      if (burned !== null && reported !== null) snap.gauge("edma_l2edm_unreported_burned", "Burned on L2 but no report sent yet (EDM).", {}, toUnits(burned - reported, dec));
      if (supply !== null) snap.gauge("edma_l2edm_total_supply", "L2EDM total supply (EDM).", {}, toUnits(supply, dec));
      if (bIn !== null) snap.gauge("edma_l2edm_bridged_in", "L2EDM.totalBridgedIn (EDM).", {}, toUnits(bIn, dec));
      if (bOut !== null) snap.gauge("edma_l2edm_bridged_out", "L2EDM.totalBridgedOut (EDM).", {}, toUnits(bOut, dec));
      if (L1 && l1.L1EDMBurnLedger) {
        const onL1 = await this.read(snap, "l1", "L1EDMBurnLedger", l1.L1EDMBurnLedger, "burnedOnL2");
        const upd = await this.read(snap, "l1", "L1EDMBurnLedger", l1.L1EDMBurnLedger, "ledgerUpdatedAt");
        if (onL1 !== null) snap.gauge("edma_burn_ledger_burned_on_l2", "L1EDMBurnLedger.burnedOnL2 (EDM).", {}, toUnits(onL1, dec));
        if (upd !== null && Number(upd) > 0) snap.gauge("edma_burn_ledger_updated_timestamp_seconds", "L1EDMBurnLedger.updatedAt.", {}, Number(upd));
        if (onL1 !== null && burned !== null) {
          snap.gauge("edma_invariant_ok", "1 while the invariant holds, 0 when violated.", { invariant: "burn_ledger_le_l2_burned" }, onL1 <= burned ? 1 : 0);
          snap.gauge("edma_burn_not_on_l1", "Burned on L2 but not yet recorded by the L1 ledger (EDM).", {}, toUnits(burned > onL1 ? burned - onL1 : 0n, dec));
        }
      }
    }

    // Pending default-admin hand-overs (AccessControlDefaultAdminRules) and registry transfers.
    if (L2) {
      for (const name of ["EDSD", "TradeSettlement", "FeeRouter", "BurnReserve", "EnergyApplication"]) {
        await this.pendingAdmin(snap, "l2", name, l2[name]);
      }
      if (l2.PoVRegistry) {
        const p = await this.read(snap, "l2", "PoVRegistry", l2.PoVRegistry, "pendingNetworkAdmin");
        if (p !== null) snap.gauge("edma_pending_admin_transfer", "1 while an admin hand-over is pending.", { contract: "PoVRegistry", chain: "l2" }, p !== ZERO ? 1 : 0);
        for (const [app, appId] of Object.entries(apps)) {
          const o = await this.read(snap, "l2", "PoVRegistry", l2.PoVRegistry, "pendingApplicationOwner", [appId]);
          if (o !== null) snap.gauge("edma_pending_application_transfer", "1 while an application ownership transfer is pending.", { app }, o !== ZERO ? 1 : 0);
        }
      }
    }
    if (L1) await this.pendingAdmin(snap, "l1", "L1EDSD", l1.L1EDSD);

    // Protocol counters for the dashboards.
    if (L2) {
      const counters = [
        ["PoVGate", "recordCount", "edma_pov_records", "Records the gate has verified."],
        ["OneClaimLedger", "claimCount", "edma_pov_claims", "Uniqueness keys claimed."],
        ["TradeSettlement", "orderCount", "edma_trade_orders", "Trade orders created."],
        ["TradeSettlement", "receiptCount", "edma_trade_receipts", "Milestone receipts."],
        ["BurnReserve", "buybackCount", "edma_burn_buybacks", "Buybacks opened."],
        ["EnergyApplication", "deviceCount", "edma_energy_devices", "Registered devices."],
        ["EnergyCertificate", "certificateCount", "edma_energy_certificates", "Certificates minted."],
        ["EnergyCertificate", "retiredCount", "edma_energy_certificates_retired", "Certificates retired."],
        ["EnergyLedger", "ettTotalMinted", "edma_energy_ett_minted", "ETT units minted by the energy ledger."],
      ];
      for (const [contract, sig, metric, help] of counters) {
        const v = await this.read(snap, "l2", contract, l2[contract], sig);
        if (v !== null) snap.gauge(metric, help, {}, Number(v));
      }
      if (l2.EDSD) {
        const dec = await this.decimalsOf(snap, "l2", "EDSD", l2.EDSD, 6);
        for (const [sig, label] of [["totalSupply", "total_supply"], ["totalLocked", "locked"], ["pendingRedemptions", "pending_redemptions"]]) {
          const v = await this.read(snap, "l2", "EDSD", l2.EDSD, sig);
          if (v !== null) snap.gauge("edma_edsd_amount", "USDvf amounts on EDMA L2 (tokens).", { kind: label }, toUnits(v, dec));
        }
        if (l2.BurnReserve) {
          for (const [sig, label] of [["edsdOutstanding", "outstanding"], ["edsdOverdue", "overdue"], ["totalEdsdReceived", "received"]]) {
            const v = await this.read(snap, "l2", "BurnReserve", l2.BurnReserve, sig);
            if (v !== null) snap.gauge("edma_burn_reserve_edsd", "BurnReserve USDvf amounts (tokens).", { kind: label }, toUnits(v, dec));
          }
        }
      }
      if (l2.BurnReserve) {
        const v = await this.read(snap, "l2", "BurnReserve", l2.BurnReserve, "totalEdmBurned");
        if (v !== null) snap.gauge("edma_burn_reserve_edm_burned", "EDM burned through the BurnReserve.", {}, toUnits(v, 18));
      }
    }
  }

  async pendingAdmin(snap, chain, name, address) {
    if (!address) return;
    const r = await this.read(snap, chain, name, address, "pendingDefaultAdmin");
    if (r === null) return;
    const [newAdmin, schedule] = r;
    snap.gauge("edma_pending_admin_transfer", "1 while an admin hand-over is pending.", { contract: name, chain }, newAdmin !== ZERO ? 1 : 0);
    if (newAdmin !== ZERO) snap.gauge("edma_pending_admin_accept_after_timestamp_seconds", "When the pending admin may accept.", { contract: name, chain }, Number(schedule));
  }

  // ── PoVExporter: records ever exported and how many have a stale status on L1 ──
  async exporterRecords(snap, ctx) {
    const st = this.state.records;
    const exporter = this.cfg.l2.PoVExporter;
    const latest = ctx.l2Latest ? ctx.l2Latest.number : await this.r.blockNumber("l2");
    if (st.cursor === null) st.cursor = this.cfg.startBlock;
    for (let i = 0; i < this.cfg.logChunksPerPoll && st.cursor <= latest; i++) {
      const to = Math.min(latest, st.cursor + this.cfg.logChunkBlocks - 1);
      const logs = await this.r.logs("l2", { address: exporter, topics: [RECORD_EXPORTED_TOPIC], fromBlock: st.cursor, toBlock: to });
      for (const l of logs) {
        const id = l.topics[1];
        if (!st.known.has(id)) {
          st.known.add(id);
          st.ids.push(id);
        }
      }
      st.cursor = to + 1;
    }
    const n = st.ids.length;
    for (let i = 0; i < Math.min(n, this.cfg.staleChecksPerPoll); i++) {
      const id = st.ids[st.rr % n];
      st.rr = (st.rr + 1) % n;
      const s = await this.r.call("l2", exporter, SIG.isStatusStale, [id]).catch(() => null);
      if (s !== null) st.stale.set(id, Boolean(s));
    }
    let stale = 0;
    for (const v of st.stale.values()) if (v) stale++;
    snap.gauge("edma_pov_exporter_records_exported", "Distinct records the exporter has sent to L1.", {}, n);
    snap.gauge("edma_pov_exporter_stale_statuses", "Exported records whose current status differs from the last status sent to L1.", {}, stale);
    snap.gauge("edma_pov_exporter_log_scan_lag_blocks", "L2 blocks not yet scanned for RecordExported.", {}, Math.max(0, latest - st.cursor + 1));
    snap.gauge("edma_pov_exporter_stale_coverage_ratio", "Share of exported records checked at least once.", {}, n ? st.stale.size / n : 1);
  }
}

module.exports = { Collector, emptyState, toUnits, SIG, RECORD_EXPORTED_TOPIC };
