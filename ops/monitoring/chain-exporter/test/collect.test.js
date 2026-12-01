"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { Collector, emptyState, toUnits, RECORD_EXPORTED_TOPIC } = require("../src/collect");
const { RpcError } = require("../src/reader");
const { FakeReader } = require("./fake-reader");
const { FEE_VAULTS } = require("../src/config");

const A = (n) => "0x" + n.toString(16).padStart(40, "0");
const ADDR = {
  PoVRegistry: A(0x101), PoVGate: A(0x102), OneClaimLedger: A(0x103), EDSD: A(0x104), FeeRouter: A(0x105),
  TradeSettlement: A(0x106), BurnReserve: A(0x107), EnergyApplication: A(0x108), EnergyLedger: A(0x109),
  EnergyCertificate: A(0x10a), PoVExporter: A(0x10b), L2EDM: A(0x10c), L2StandardBridge: "0x4200000000000000000000000000000000000010",
  L1EDSD: A(0x201), L1EDMBurnLedger: A(0x202), Portal: A(0x203), SystemConfig: A(0x204), Factory: A(0x205), Game: A(0x206),
  Inbox: A(0x300), Batcher: A(0x301), Proposer: A(0x302), Other: A(0x399),
};
const ZERO = "0x0000000000000000000000000000000000000000";
const TRADE_APP = "0x" + "11".repeat(32);
const NOW = 1_800_000_000;

function cfg(over = {}) {
  return {
    l1RpcUrl: "http://l1", l2RpcUrl: "http://l2", rollupRpcUrl: "http://rollup",
    batchInbox: null, batcher: null, proposer: null,
    batchLookbackBlocks: 20, batchBlocksPerPoll: 10, logChunkBlocks: 100, logChunksPerPoll: 2, staleChecksPerPoll: 50,
    feeVaults: FEE_VAULTS,
    accounts: [{ role: "keeper", chain: "l1", address: A(0x400) }],
    l2: {
      PoVRegistry: ADDR.PoVRegistry, PoVGate: ADDR.PoVGate, OneClaimLedger: ADDR.OneClaimLedger, EDSD: ADDR.EDSD,
      FeeRouter: ADDR.FeeRouter, TradeSettlement: ADDR.TradeSettlement, BurnReserve: ADDR.BurnReserve,
      EnergyApplication: ADDR.EnergyApplication, EnergyLedger: ADDR.EnergyLedger, EnergyCertificate: ADDR.EnergyCertificate,
      PoVExporter: ADDR.PoVExporter, L2EDM: ADDR.L2EDM, L2StandardBridge: ADDR.L2StandardBridge,
    },
    l1: { L1EDSD: ADDR.L1EDSD, L1EDMBurnLedger: ADDR.L1EDMBurnLedger, PoVMirror: null, OptimismPortal: null, SystemConfig: null, DisputeGameFactory: null },
    apps: { trade: TRADE_APP },
    startBlock: 10,
    ...over,
  };
}

/// A healthy world: L1 at block 100 (12 s blocks), a batch at block 95, one super-root game,
/// all contracts unpaused, invariants holding.
function world() {
  const r = new FakeReader();
  for (let n = 70; n <= 100; n++) {
    const txs = n === 95 ? [{ from: ADDR.Batcher, to: ADDR.Inbox }] : n === 97 ? [{ from: ADDR.Other, to: ADDR.Inbox }] : [];
    r.setBlock("l1", n, NOW - (100 - n) * 12, txs);
  }
  for (let n = 900; n <= 1000; n++) r.setBlock("l2", n, NOW - (1000 - n) * 2);
  r.tags.l2 = { safe: 950, finalized: 900 };
  r.rpcs.set("rollup:optimism_syncStatus", {
    head_l1: { number: 100 }, current_l1: { number: 98 }, safe_l1: { number: 96 }, finalized_l1: { number: 80 },
    unsafe_l2: { number: 1000, timestamp: NOW - 1 }, safe_l2: { number: 950, timestamp: NOW - 101 }, finalized_l2: { number: 900, timestamp: NOW - 201 },
  });
  r.rpcs.set("rollup:optimism_rollupConfig", {
    batch_inbox_address: ADDR.Inbox, deposit_contract_address: ADDR.Portal, l1_system_config_address: ADDR.SystemConfig,
    genesis: { system_config: { batcherAddr: A(0x3ff) } },
  });
  r.view("l1", ADDR.SystemConfig, "batcherHash", "0x" + "0".repeat(24) + ADDR.Batcher.slice(2));
  r.view("l1", ADDR.Portal, "disputeGameFactory", new RpcError("not this generation"));
  r.view("l1", ADDR.Portal, "anchorStateRegistry", A(0x207));
  r.view("l1", A(0x207), "disputeGameFactory", ADDR.Factory);
  r.view("l1", ADDR.Factory, "gameCount", 3n);
  r.view("l1", ADDR.Factory, "gameAtIndex", [5n, BigInt(NOW - 600), ADDR.Game], [2]);
  r.view("l1", ADDR.Game, "l2SequenceNumber", BigInt(NOW - 700));
  r.view("l1", ADDR.Game, "gameCreator", ADDR.Proposer);
  r.balances.set(`l1:${ADDR.Batcher.toLowerCase()}`, 2n * 10n ** 18n);
  r.balances.set(`l1:${ADDR.Proposer.toLowerCase()}`, 5n * 10n ** 17n);
  r.balances.set(`l1:${A(0x400)}`, 10n ** 17n);
  r.balances.set(`l2:${FEE_VAULTS.SequencerFeeVault.toLowerCase()}`, 3n * 10n ** 15n);
  for (const c of ["PoVGate", "EDSD", "TradeSettlement", "BurnReserve", "EnergyApplication"]) r.view("l2", ADDR[c], "paused", false);
  r.view("l1", ADDR.L1EDSD, "paused", false);
  r.view("l1", ADDR.L1EDSD, "totalSupply", 60_000_000n);
  r.view("l1", ADDR.L1EDSD, "decimals", 6n);
  r.view("l2", ADDR.L2StandardBridge, "deposits", 60_000_000n, [ADDR.EDSD, ADDR.L1EDSD]);
  r.view("l2", ADDR.L2EDM, "decimals", 18n);
  r.view("l2", ADDR.L2EDM, "totalBurned", 312_500_000_000_000_000_000n);
  r.view("l2", ADDR.L2EDM, "lastReportedBurned", 312_500_000_000_000_000_000n);
  r.view("l2", ADDR.L2EDM, "totalSupply", 9_687_500_000_000_000_000_000n);
  r.view("l2", ADDR.L2EDM, "totalBridgedIn", 10_000n * 10n ** 18n);
  r.view("l2", ADDR.L2EDM, "totalBridgedOut", 0n);
  r.view("l1", ADDR.L1EDMBurnLedger, "burnedOnL2", 312_500_000_000_000_000_000n);
  r.view("l1", ADDR.L1EDMBurnLedger, "updatedAt", BigInt(NOW - 3600));
  for (const c of ["EDSD", "TradeSettlement", "FeeRouter", "BurnReserve", "EnergyApplication"]) r.view("l2", ADDR[c], "pendingDefaultAdmin", [ZERO, 0n]);
  r.view("l1", ADDR.L1EDSD, "pendingDefaultAdmin", [A(0x500), BigInt(NOW + 60)]);
  r.view("l2", ADDR.PoVRegistry, "pendingNetworkAdmin", ZERO);
  r.view("l2", ADDR.PoVRegistry, "pendingApplicationOwner", ZERO, [TRADE_APP]);
  r.view("l2", ADDR.PoVGate, "recordCount", 7n);
  r.view("l2", ADDR.TradeSettlement, "orderCount", 2n);
  r.view("l2", ADDR.EDSD, "decimals", 6n);
  r.view("l2", ADDR.EDSD, "totalSupply", 1_000_000_000n);
  r.view("l2", ADDR.BurnReserve, "totalEdmBurned", 312_500_000_000_000_000_000n);
  const rec = (i) => "0x" + i.toString(16).padStart(64, "0");
  r.logsList = [
    { address: ADDR.PoVExporter, topics: [RECORD_EXPORTED_TOPIC, rec(1)], blockNumber: 20 },
    { address: ADDR.PoVExporter, topics: [RECORD_EXPORTED_TOPIC, rec(2)], blockNumber: 150 },
    { address: ADDR.PoVExporter, topics: [RECORD_EXPORTED_TOPIC, rec(1)], blockNumber: 160 }, // re-export of 1
  ];
  r.view("l2", ADDR.PoVExporter, "isStatusStale", false, [rec(1)]);
  r.view("l2", ADDR.PoVExporter, "isStatusStale", true, [rec(2)]);
  return r;
}

async function run(r, c = cfg(), state = emptyState(), passes = 1) {
  const col = new Collector(c, r, state);
  let snap;
  for (let i = 0; i < passes; i++) snap = await col.collect(NOW);
  return { snap, state, col };
}

test("toUnits keeps 6 decimals exactly", () => {
  assert.equal(toUnits(312_500_000_000_000_000_000n, 18), 312.5);
  assert.equal(toUnits(60_000_000n, 6), 60);
  assert.equal(toUnits(1n, 18), 0);
  assert.equal(toUnits(123_456_789n, 6), 123.456789);
});

test("heads from op-node sync status: numbers, age, lag", async () => {
  const { snap } = await run(world());
  assert.equal(snap.get("edma_l2_head_number", { type: "unsafe" }), 1000);
  assert.equal(snap.get("edma_l2_head_age_seconds", { type: "safe" }), 101);
  assert.equal(snap.get("edma_l2_head_lag_blocks", { type: "finalized" }), 100);
  assert.equal(snap.get("edma_l2_head_source", { source: "rollup" }), 1);
  assert.equal(snap.get("edma_l1_derivation_lag_blocks"), 2);
  assert.equal(snap.get("edma_chain_head_age_seconds", { chain: "l1" }), 0);
});

test("heads fall back to L2 block tags without op-node", async () => {
  const r = world();
  r.chains.delete("rollup");
  const { snap } = await run(r, cfg({ rollupRpcUrl: null }));
  assert.equal(snap.get("edma_l2_head_source", { source: "l2_block_tags" }), 1);
  assert.equal(snap.get("edma_l2_head_number", { type: "safe" }), 950);
  assert.equal(snap.get("edma_l2_head_age_seconds", { type: "finalized" }), 200);
  // no rollup RPC → no inbox known → the batch section is skipped, discovery reports what is missing
  assert.equal(snap.get("edma_op_address_known", { name: "batch_inbox" }), 0);
  assert.equal(snap.get("edma_exporter_section_ok", { section: "op_discovery" }), 0);
});

test("discovery: inbox from rollup config, batcher from SystemConfig (not genesis), factory through the AnchorStateRegistry", async () => {
  const { state } = await run(world());
  assert.equal(state.op.inbox, ADDR.Inbox);
  assert.equal(state.op.batcher.toLowerCase(), ADDR.Batcher.toLowerCase());
  assert.equal(state.op.factory, ADDR.Factory);
  assert.equal(state.op.proposer, ADDR.Proposer, "proposer learned from gameCreator");
});

test("batches: look-back finds the newest batch from the batcher only; forward scan picks up new ones", async () => {
  const r = world();
  const state = emptyState();
  // pass 1: budget 10 → scans 100..91 backwards, finds block 95 (97 is from another sender)
  let { snap } = await run(r, cfg(), state);
  assert.equal(snap.get("edma_batcher_last_batch_l1_block"), 95);
  assert.equal(snap.get("edma_batcher_last_batch_age_seconds"), 60);
  assert.equal(snap.get("edma_batcher_last_batch_known"), 1);
  // a new batch at 101
  r.setBlock("l1", 101, NOW + 12, [{ from: ADDR.Batcher, to: ADDR.Inbox }]);
  ({ snap } = await run(r, cfg(), state));
  assert.equal(snap.get("edma_batcher_last_batch_l1_block"), 101);
  assert.equal(snap.get("edma_batcher_batches_seen_total"), 2);
  assert.equal(snap.get("edma_batcher_scan_head"), 101);
});

test("batches: none in the look-back → age is a lower bound only after the window is exhausted", async () => {
  const r = world();
  r.blocks.l1.get(95).transactions = [];
  const state = emptyState();
  let { snap } = await run(r, cfg(), state); // 10 of 20 blocks scanned
  assert.equal(snap.get("edma_batcher_last_batch_known"), 0);
  assert.equal(snap.get("edma_batcher_last_batch_age_seconds"), undefined, "no value while the look-back runs");
  ({ snap } = await run(r, cfg(), state)); // remaining 10 → window 81..100 exhausted
  assert.equal(snap.get("edma_batcher_last_batch_known"), 0);
  assert.equal(snap.get("edma_batcher_last_batch_age_seconds"), 19 * 12, "now − timestamp of block 81");
});

test("batches: an explicit batcher override is used and a fast L1 skips ahead within budget", async () => {
  const r = world();
  const state = emptyState();
  await run(r, cfg({ batcher: ADDR.Other }), state);
  assert.equal(state.batch.last.block, 97, "with the override the other sender's tx counts");
  for (let n = 101; n <= 150; n++) r.setBlock("l1", n, NOW + (n - 100) * 12);
  await run(r, cfg({ batcher: ADDR.Other }), state);
  assert.equal(state.batch.forwardNext, 151, "scanned up to the head, skipping the backlog beyond the budget");
});

test("proposals: super-root game → L2 timestamp and lag; output-root → block number", async () => {
  let { snap } = await run(world());
  assert.equal(snap.get("edma_dispute_games_total"), 3);
  assert.equal(snap.get("edma_proposal_age_seconds"), 600);
  assert.equal(snap.get("edma_proposal_last_game_type"), 5);
  assert.equal(snap.get("edma_proposal_last_l2_timestamp_seconds"), NOW - 700);
  assert.equal(snap.get("edma_proposal_l2_lag_seconds"), (NOW - 101) - (NOW - 700));

  const r = world();
  r.views.delete(`l1:${ADDR.Game.toLowerCase()}:l2SequenceNumber:`);
  r.view("l1", ADDR.Game, "l2BlockNumber", 940n);
  ({ snap } = await run(r));
  assert.equal(snap.get("edma_proposal_last_l2_block"), 940);
  assert.equal(snap.get("edma_proposal_l2_lag_blocks"), 10);
  assert.equal(snap.get("edma_proposal_last_l2_timestamp_seconds"), undefined);
});

test("proposals: zero games → count 0, no age series", async () => {
  const r = world();
  r.view("l1", ADDR.Factory, "gameCount", 0n);
  const { snap } = await run(r);
  assert.equal(snap.get("edma_dispute_games_total"), 0);
  assert.equal(snap.get("edma_proposal_age_seconds"), undefined);
});

test("balances: configured, discovered batcher and proposer, fee vaults", async () => {
  // the proposer is learned from the game in pass 1 and watched from pass 2 on
  const { snap } = await run(world(), cfg(), emptyState(), 2);
  assert.equal(snap.get("edma_account_balance_ether", { role: "batcher", chain: "l1" }), 2);
  assert.equal(snap.get("edma_account_balance_ether", { role: "proposer", chain: "l1" }), 0.5);
  assert.equal(snap.get("edma_account_balance_ether", { role: "keeper", chain: "l1" }), 0.1);
  assert.equal(snap.get("edma_fee_vault_balance_ether", { vault: "SequencerFeeVault" }), 0.003);
  assert.equal(snap.get("edma_fee_vault_balance_ether", { vault: "BaseFeeVault" }), 0);
});

test("contracts: healthy world → nothing paused, invariants hold, one pending admin (L1EDSD)", async () => {
  const { snap } = await run(world());
  for (const c of ["PoVGate", "EDSD", "TradeSettlement", "BurnReserve", "EnergyApplication", "L1EDSD"]) {
    assert.equal(snap.get("edma_contract_paused", { contract: c }), 0, c);
  }
  assert.equal(snap.get("edma_invariant_ok", { invariant: "l1edsd_supply_le_escrow" }), 1);
  assert.equal(snap.get("edma_invariant_ok", { invariant: "burn_ledger_le_l2_burned" }), 1);
  assert.equal(snap.get("edma_bridge_l1edsd_supply"), 60);
  assert.equal(snap.get("edma_l2edm_total_burned"), 312.5);
  assert.equal(snap.get("edma_burn_not_on_l1"), 0);
  assert.equal(snap.get("edma_pending_admin_transfer", { contract: "L1EDSD" }), 1);
  assert.equal(snap.get("edma_pending_admin_accept_after_timestamp_seconds", { contract: "L1EDSD" }), NOW + 60);
  assert.equal(snap.get("edma_pending_admin_transfer", { contract: "EDSD" }), 0);
  assert.equal(snap.get("edma_pending_application_transfer", { app: "trade" }), 0);
  assert.equal(snap.get("edma_pov_records"), 7);
  assert.equal(snap.get("edma_trade_orders"), 2);
  assert.equal(snap.get("edma_edsd_amount", { kind: "total_supply" }), 1000);
  // reads that do not exist in this world are reported, not fatal
  assert.equal(snap.get("edma_contract_read_ok", { contract: "EnergyCertificate", read: "certificateCount" }), 0);
  assert.equal(snap.get("edma_exporter_section_ok", { section: "contracts" }), 1);
});

test("contracts: a paused contract and both invariants violated", async () => {
  const r = world();
  r.view("l2", ADDR.TradeSettlement, "paused", true);
  r.view("l1", ADDR.L1EDSD, "totalSupply", 60_000_001n);
  r.view("l1", ADDR.L1EDMBurnLedger, "burnedOnL2", 312_500_000_000_000_000_001n);
  const { snap } = await run(r);
  assert.equal(snap.get("edma_contract_paused", { contract: "TradeSettlement" }), 1);
  assert.equal(snap.get("edma_invariant_ok", { invariant: "l1edsd_supply_le_escrow" }), 0);
  assert.equal(snap.get("edma_invariant_ok", { invariant: "burn_ledger_le_l2_burned" }), 0);
});

test("contracts: burned but not yet reported / not yet on L1", async () => {
  const r = world();
  r.view("l2", ADDR.L2EDM, "totalBurned", 400n * 10n ** 18n);
  const { snap } = await run(r);
  assert.equal(snap.get("edma_l2edm_unreported_burned"), 87.5);
  assert.equal(snap.get("edma_burn_not_on_l1"), 87.5);
  assert.equal(snap.get("edma_invariant_ok", { invariant: "burn_ledger_le_l2_burned" }), 1);
});

test("exporter records: logs from the deployment block, de-duplicated, stale count", async () => {
  const state = emptyState();
  let { snap } = await run(world(), cfg(), state);
  // L2 latest 1000, start 10, chunk 100, 2 chunks per pass → 10..209 scanned in pass 1
  assert.equal(snap.get("edma_pov_exporter_records_exported"), 2);
  assert.equal(snap.get("edma_pov_exporter_stale_statuses"), 1);
  assert.equal(snap.get("edma_pov_exporter_log_scan_lag_blocks"), 1000 - 210 + 1);
  for (let i = 0; i < 4; i++) ({ snap } = await run(world(), cfg(), state));
  assert.equal(snap.get("edma_pov_exporter_log_scan_lag_blocks"), 0);
  assert.equal(snap.get("edma_pov_exporter_records_exported"), 2);
});

test("an L1 outage fails only the L1 sections; L2 metrics are still there", async () => {
  const r = world();
  r.down.add("l1");
  const { snap } = await run(r);
  assert.equal(snap.get("edma_rpc_up", { chain: "l1" }), 0);
  assert.equal(snap.get("edma_rpc_up", { chain: "l2" }), 1);
  assert.equal(snap.get("edma_exporter_section_ok", { section: "rpc" }), 0);
  assert.equal(snap.get("edma_l2_head_number", { type: "unsafe" }), 1000);
  assert.equal(snap.get("edma_contract_paused", { contract: "EDSD" }), 0);
  assert.equal(snap.get("edma_contract_paused", { contract: "L1EDSD" }), undefined);
  assert.ok(snap.get("edma_rpc_errors_total", { chain: "l1" }) > 0);
  assert.equal(snap.get("edma_exporter_up"), 1);
});

test("no deployment at all: chain sections still work, contracts section produces nothing and does not fail", async () => {
  const c = cfg({ l2: { L2StandardBridge: ADDR.L2StandardBridge }, l1: {}, apps: {}, accounts: [] });
  const { snap } = await run(world(), c);
  assert.equal(snap.get("edma_exporter_section_ok", { section: "contracts" }), 1);
  assert.equal(snap.get("edma_contract_paused", { contract: "EDSD" }), undefined);
  assert.equal(snap.get("edma_exporter_target_configured", { target: "PoVGate" }), 0);
  assert.equal(snap.get("edma_l2_head_number", { type: "safe" }), 950);
});

test("rendered text is valid exposition format", async () => {
  const { snap } = await run(world());
  const text = snap.render();
  const lines = text.trim().split("\n");
  const sample = /^[a-zA-Z_:][a-zA-Z0-9_:]*(\{([a-zA-Z_][a-zA-Z0-9_]*="([^"\\]|\\.)*",?)*\})? -?[0-9.e+-]+$/;
  for (const l of lines) {
    if (l.startsWith("# HELP ") || l.startsWith("# TYPE ")) continue;
    assert.match(l, sample, l);
  }
  // each family declared once
  const types = lines.filter((l) => l.startsWith("# TYPE ")).map((l) => l.split(" ")[2]);
  assert.equal(new Set(types).size, types.length);
});
