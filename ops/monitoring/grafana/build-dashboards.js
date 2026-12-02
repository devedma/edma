#!/usr/bin/env node
"use strict";
// Generates the provisioned Grafana dashboards (grafana/dashboards/*.json) from this file, so that
// the JSON stays small and consistent. Run in Docker (ops/test.sh checks the committed JSON is
// what this prints):
//   docker run --rm -v "$PWD/ops/monitoring/grafana:/g" -w /g node:22 node build-dashboards.js
// `--exprs` prints every PromQL expression as a Prometheus rules file instead (ops/test.sh feeds
// it to `promtool check rules`, which parses each expression).

const fs = require("fs");
const path = require("path");

const DS = { type: "prometheus", uid: "prometheus" };

let nextId = 1;
function panel(type, title, gridPos, targets, opts = {}) {
  const p = {
    id: nextId++,
    type,
    title,
    gridPos,
    datasource: DS,
    targets: targets.map(([expr, legendFormat], i) => ({ datasource: DS, refId: String.fromCharCode(65 + i), expr, legendFormat: legendFormat || "", ...(opts.instant ? { instant: true, range: false } : {}) })),
    fieldConfig: { defaults: { unit: opts.unit || "short", ...(opts.decimals !== undefined ? { decimals: opts.decimals } : {}), ...(opts.thresholds ? { thresholds: { mode: "absolute", steps: opts.thresholds } } : {}), ...(opts.mappings ? { mappings: opts.mappings } : {}), ...(opts.color ? { color: opts.color } : {}) }, overrides: [] },
    options: {},
  };
  if (opts.description) p.description = opts.description;
  if (type === "stat") p.options = { reduceOptions: { calcs: ["lastNotNull"], fields: "", values: false }, colorMode: "background", graphMode: "none", textMode: "value_and_name", orientation: "auto" };
  if (type === "timeseries") p.options = { legend: { displayMode: "list", placement: "bottom", showLegend: true }, tooltip: { mode: "multi", sort: "none" } };
  if (type === "table") {
    p.options = { showHeader: true };
    p.transformations = [{ id: "labelsToFields", options: { mode: "columns" } }];
  }
  return p;
}
const green = (v = null) => ({ color: "green", value: v });
const red = (v) => ({ color: "red", value: v });
const yellow = (v) => ({ color: "yellow", value: v });
const OK_BAD = [{ type: "value", options: { "0": { text: "ok", color: "green" }, "1": { text: "PAUSED / PENDING", color: "red" } } }];

function dashboard(uid, title, description, panels) {
  return {
    uid,
    title,
    description,
    tags: ["edma"],
    timezone: "utc",
    schemaVersion: 39,
    version: 1,
    editable: true,
    refresh: "30s",
    time: { from: "now-6h", to: "now" },
    templating: { list: [] },
    annotations: { list: [] },
    links: [{ title: "EDMA dashboards", type: "dashboards", tags: ["edma"], asDropdown: true }],
    panels,
  };
}

function build() {
  const out = {};

  nextId = 1;
  out["edma-chain-health.json"] = dashboard("edma-chain-health", "EDMA · Chain health", "Heads, batches, proposals, RPC and host health of the EDMA L2 testnet.", [
    panel("stat", "Unsafe head", { x: 0, y: 0, w: 4, h: 4 }, [['edma_l2_head_number{type="unsafe"}', "block"]], { instant: true }),
    panel("stat", "Unsafe head age", { x: 4, y: 0, w: 4, h: 4 }, [['edma_l2_head_age_seconds{type="unsafe"}', "age"]], { unit: "s", instant: true, thresholds: [green(), yellow(10), red(60)] }),
    panel("stat", "Safe head age", { x: 8, y: 0, w: 4, h: 4 }, [['edma_l2_head_age_seconds{type="safe"}', "age"]], { unit: "s", instant: true, thresholds: [green(), yellow(3600), red(7200)] }),
    panel("stat", "Finalized head age", { x: 12, y: 0, w: 4, h: 4 }, [['edma_l2_head_age_seconds{type="finalized"}', "age"]], { unit: "s", instant: true, thresholds: [green(), red(5400)] }),
    panel("stat", "Last batch on L1", { x: 16, y: 0, w: 4, h: 4 }, [["edma_batcher_last_batch_age_seconds", "age"]], { unit: "s", instant: true, thresholds: [green(), red(3600)] }),
    panel("stat", "Last proposal (game)", { x: 20, y: 0, w: 4, h: 4 }, [["edma_proposal_age_seconds", "age"]], { unit: "s", instant: true, thresholds: [green(), red(7800)] }),
    panel("timeseries", "L2 head age by type", { x: 0, y: 4, w: 12, h: 8 }, [["edma_l2_head_age_seconds", "{{type}}"]], { unit: "s", description: "Local time minus the head block's timestamp. Unsafe ≈ 0–2 s; safe up to the channel duration (30 min); finalized ≈ safe + L1 finality." }),
    panel("timeseries", "L2 heads", { x: 12, y: 4, w: 12, h: 8 }, [["edma_l2_head_number", "{{type}}"]], {}),
    panel("timeseries", "Batches and proposals: age", { x: 0, y: 12, w: 12, h: 8 }, [["edma_batcher_last_batch_age_seconds", "since last batch"], ["edma_proposal_age_seconds", "since last game"], ["edma_proposal_l2_lag_seconds", "safe head − proposed L2 time"]], { unit: "s" }),
    panel("timeseries", "L1: provider head age and derivation lag", { x: 12, y: 12, w: 12, h: 8 }, [['edma_chain_head_age_seconds{chain="l1"}', "L1 head age (s)"], ["edma_l1_derivation_lag_blocks", "derivation lag (L1 blocks)"]], {}),
    panel("timeseries", "RPC latency (exporter probes)", { x: 0, y: 20, w: 12, h: 8 }, [["edma_rpc_latency_seconds", "{{chain}}"]], { unit: "s" }),
    panel("timeseries", "RPC errors per minute", { x: 12, y: 20, w: 12, h: 8 }, [["sum by (chain) (rate(edma_rpc_errors_total[5m])) * 60", "exporter {{chain}}"], ['sum(rate(op_node_default_rpc_client_responses_total{error!~"<nil>|<not found>"}[5m])) * 60', "op-node client"], ["sum by (job) (rate(op_batcher_default_txmgr_rpc_error_count[5m]) or rate(op_proposer_default_txmgr_rpc_error_count[5m])) * 60", "{{job}} txmgr"]], {}),
    panel("table", "Scrape targets", { x: 0, y: 28, w: 12, h: 8 }, [["up", ""]], { instant: true, mappings: [{ type: "value", options: { "0": { text: "DOWN", color: "red" }, "1": { text: "up", color: "green" } } }] }),
    panel("timeseries", "Disk used", { x: 12, y: 28, w: 6, h: 8 }, [['1 - node_filesystem_avail_bytes{fstype!~"tmpfs|overlay|squashfs|ramfs|nsfs"} / node_filesystem_size_bytes{fstype!~"tmpfs|overlay|squashfs|ramfs|nsfs"}', "{{mountpoint}}"]], { unit: "percentunit" }),
    panel("timeseries", "Clock offset (NTP)", { x: 18, y: 28, w: 6, h: 8 }, [["node_timex_offset_seconds", "offset"]], { unit: "s" }),
    panel("timeseries", "Public endpoints (blackbox)", { x: 0, y: 36, w: 24, h: 7 }, [['probe_duration_seconds{job=~"blackbox-.*"}', "{{instance}}"], ['probe_success{job=~"blackbox-.*"}', "up {{instance}}"]], { unit: "s" }),
  ]);

  nextId = 1;
  out["edma-operator-balances.json"] = dashboard("edma-operator-balances", "EDMA · Operator balances and spend", "Balances of the batcher, proposer, keeper, relayer, deployer and operator keys; fee vaults.", [
    panel("stat", "L1 balances", { x: 0, y: 0, w: 12, h: 5 }, [['edma_account_balance_ether{chain="l1"}', "{{role}}"]], { unit: "suffix: ETH", decimals: 3, instant: true, thresholds: [red(), yellow(0.1), green(0.3)] }),
    panel("stat", "L2 balances", { x: 12, y: 0, w: 12, h: 5 }, [['edma_account_balance_ether{chain="l2"}', "{{role}}"]], { unit: "suffix: ETH", decimals: 4, instant: true, thresholds: [red(), yellow(0.005), green(0.01)] }),
    panel("timeseries", "L1 balances", { x: 0, y: 5, w: 12, h: 8 }, [['edma_account_balance_ether{chain="l1"}', "{{role}} {{address}}"]], { unit: "suffix: ETH" }),
    panel("timeseries", "L1 spend per day (balance decrease; top-ups show negative)", { x: 12, y: 5, w: 12, h: 8 }, [['-deriv(edma_account_balance_ether{chain="l1"}[6h]) * 86400', "{{role}}"]], { unit: "suffix: ETH", description: "Linear fit of the balance over 6 h, scaled to a day. Positive = spending." }),
    panel("timeseries", "L2 balances", { x: 0, y: 13, w: 12, h: 8 }, [['edma_account_balance_ether{chain="l2"}', "{{role}} {{address}}"]], { unit: "suffix: ETH" }),
    panel("timeseries", "Fee vaults (L2)", { x: 12, y: 13, w: 12, h: 8 }, [["edma_fee_vault_balance_ether", "{{vault}}"]], { unit: "suffix: ETH", description: "Withdrawable to the recipient set at genesis once above the vault's minimum (10 ETH by default)." }),
    panel("timeseries", "Keeper: fees in the last 24 h vs daily limit", { x: 0, y: 21, w: 12, h: 8 }, [["edma_keeper_spend_last_24h_ether", "spent {{chain}}"], ["edma_keeper_spend_limit_per_day_ether", "limit {{chain}}"]], { unit: "suffix: ETH" }),
    panel("timeseries", "L1 base fee", { x: 12, y: 21, w: 12, h: 8 }, [['edma_chain_base_fee_gwei{chain="l1"}', "L1"], ['edma_chain_base_fee_gwei{chain="l2"}', "L2"]], { unit: "none", description: "gwei" }),
  ]);

  nextId = 1;
  out["edma-protocol.json"] = dashboard("edma-protocol", "EDMA · Protocol", "PoV records, trade orders, USDvf, burns and bridge supply, read from the chain by the EDMA chain exporter.", [
    panel("stat", "PoV records", { x: 0, y: 0, w: 4, h: 4 }, [["edma_pov_records", "records"]], { instant: true }),
    panel("stat", "Claims", { x: 4, y: 0, w: 4, h: 4 }, [["edma_pov_claims", "claims"]], { instant: true }),
    panel("stat", "Trade orders", { x: 8, y: 0, w: 4, h: 4 }, [["edma_trade_orders", "orders"]], { instant: true }),
    panel("stat", "Records exported to L1", { x: 12, y: 0, w: 4, h: 4 }, [["edma_pov_exporter_records_exported", "exported"]], { instant: true }),
    panel("stat", "Stale statuses on L1", { x: 16, y: 0, w: 4, h: 4 }, [["edma_pov_exporter_stale_statuses", "stale"]], { instant: true, thresholds: [green(), red(1)] }),
    panel("stat", "Invariants", { x: 20, y: 0, w: 4, h: 4 }, [["edma_invariant_ok", "{{invariant}}"]], { instant: true, mappings: [{ type: "value", options: { "0": { text: "VIOLATED", color: "red" }, "1": { text: "ok", color: "green" } } }] }),
    panel("timeseries", "Activity (per hour)", { x: 0, y: 4, w: 12, h: 8 }, [["increase(edma_pov_records[1h])", "records"], ["increase(edma_trade_orders[1h])", "orders"], ["increase(edma_trade_receipts[1h])", "milestone receipts"], ["increase(edma_energy_certificates[1h])", "certificates"]], {}),
    panel("timeseries", "USDvf (tokens)", { x: 12, y: 4, w: 12, h: 8 }, [["edma_edsd_amount", "{{kind}}"], ["edma_burn_reserve_edsd", "burn reserve {{kind}}"]], { unit: "suffix: USDvf" }),
    panel("timeseries", "Bridge: USDvf (bridged) supply on Ethereum vs USDvf escrow on L2", { x: 0, y: 12, w: 12, h: 8 }, [["edma_bridge_l1edsd_supply", "USDvf (bridged) supply"], ["edma_bridge_edsd_escrow", "escrow (L2StandardBridge.deposits)"]], { unit: "suffix: USDvf", description: "Supply must never exceed escrow (alert EdmaBridgeSupplyInvariantViolated)." }),
    panel("timeseries", "EDM burns", { x: 12, y: 12, w: 12, h: 8 }, [["edma_l2edm_total_burned", "burned on L2"], ["edma_burn_ledger_burned_on_l2", "recorded on L1"], ["edma_l2edm_unreported_burned", "not yet reported"], ["edma_burn_reserve_edm_burned", "via BurnReserve"]], {}),
    panel("table", "Paused contracts", { x: 0, y: 20, w: 8, h: 8 }, [["edma_contract_paused", ""]], { instant: true, mappings: OK_BAD }),
    panel("table", "Pending admin hand-overs", { x: 8, y: 20, w: 8, h: 8 }, [["edma_pending_admin_transfer", ""], ["edma_pending_application_transfer", ""]], { instant: true, mappings: OK_BAD }),
    panel("table", "Failing contract reads", { x: 16, y: 20, w: 8, h: 8 }, [["edma_contract_read_ok == 0", ""], ["edma_exporter_target_configured == 0", ""]], { instant: true, description: "Reads that revert (wrong address or ABI) and inputs not configured." }),
  ]);

  nextId = 1;
  out["edma-keeper.json"] = dashboard("edma-keeper", "EDMA · Keeper", "The revocation keeper (packages/contracts/script/keeper): health, pending work, delivery times, spend.", [
    panel("stat", "Status", { x: 0, y: 0, w: 4, h: 4 }, [["edma_keeper_status", "status"]], { instant: true, mappings: [{ type: "value", options: { "0": { text: "ok", color: "green" }, "1": { text: "degraded", color: "yellow" }, "2": { text: "FAILING", color: "red" } } }] }),
    panel("stat", "Since last pass", { x: 4, y: 0, w: 4, h: 4 }, [["time() - edma_keeper_last_tick_timestamp_seconds", "age"]], { unit: "s", instant: true, thresholds: [green(), red(300)] }),
    panel("stat", "Oldest pending revocation", { x: 8, y: 0, w: 4, h: 4 }, [["edma_keeper_oldest_pending_revocation_age_seconds", "age"]], { unit: "s", instant: true }),
    panel("stat", "Revoked, still VALID on L1", { x: 12, y: 0, w: 4, h: 4 }, [["edma_keeper_revocations_not_on_l1", "records"]], { instant: true }),
    panel("stat", "Awaiting export (L2)", { x: 16, y: 0, w: 4, h: 4 }, [["edma_keeper_records_awaiting_export", "records"]], { instant: true, thresholds: [green(), yellow(1)] }),
    panel("stat", "Bridge alerts", { x: 20, y: 0, w: 4, h: 4 }, [["sum(edma_keeper_bridge_alerts)", "alerts"]], { instant: true, thresholds: [green(), red(1)] }),
    panel("timeseries", "Messages by stage", { x: 0, y: 4, w: 12, h: 8 }, [["edma_keeper_messages", "{{stage}}"]], {}),
    panel("timeseries", "Deliveries and errors (per hour)", { x: 12, y: 4, w: 12, h: 8 }, [["increase(edma_keeper_revocations_delivered_total[1h])", "revocations delivered"], ["increase(edma_keeper_exports_sent_total[1h])", "exports sent"], ["increase(edma_keeper_tick_errors_total[1h])", "pass errors"], ["increase(edma_keeper_l1_action_errors_total[1h])", "L1 action errors"], ["increase(edma_keeper_budget_refusals_total[1h])", "budget refusals"]], {}),
    panel("timeseries", "Revocation → effective on L1 (last delivery)", { x: 0, y: 12, w: 12, h: 8 }, [["edma_keeper_last_delivery_seconds", "seconds"]], { unit: "s" }),
    panel("timeseries", "Keeper balances", { x: 12, y: 12, w: 12, h: 8 }, [["edma_keeper_balance_ether", "{{chain}}"]], { unit: "suffix: ETH" }),
    panel("timeseries", "Gas price seen vs refusing", { x: 0, y: 20, w: 12, h: 8 }, [["edma_keeper_gas_price_gwei", "gas price {{chain}} (gwei)"], ["edma_keeper_budget_refusing", "refusing {{chain}}"]], {}),
    panel("timeseries", "Sweep drift by kind", { x: 12, y: 20, w: 12, h: 8 }, [["edma_keeper_sweep_drift", "{{kind}}"]], {}),
  ]);
  return out;
}

function exprsAsRules(dashboards) {
  const lines = ["groups:", "  - name: dashboard-expressions", "    rules:"];
  let i = 0;
  for (const [file, d] of Object.entries(dashboards)) {
    for (const p of d.panels) for (const t of p.targets) {
      lines.push(`      - record: dashboard:expr_${i++}`, `        expr: ${JSON.stringify(t.expr)}`, `        labels: { file: ${JSON.stringify(file)} }`);
    }
  }
  return lines.join("\n") + "\n";
}

if (require.main === module) {
  const d = build();
  if (process.argv.includes("--exprs")) {
    process.stdout.write(exprsAsRules(d));
  } else if (process.argv.includes("--check")) {
    let bad = 0;
    for (const [f, j] of Object.entries(d)) {
      const p = path.join(__dirname, "dashboards", f);
      const want = JSON.stringify(j, null, 2) + "\n";
      const have = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
      if (want !== have) {
        console.error(`out of date: dashboards/${f} (run build-dashboards.js)`);
        bad++;
      }
    }
    if (bad) process.exit(1);
    console.log(`dashboards up to date: ${Object.keys(d).length} files, ${Object.values(d).reduce((n, x) => n + x.panels.length, 0)} panels`);
  } else {
    for (const [f, j] of Object.entries(d)) fs.writeFileSync(path.join(__dirname, "dashboards", f), JSON.stringify(j, null, 2) + "\n");
    console.log(`wrote ${Object.keys(d).join(", ")}`);
  }
}

module.exports = { build, exprsAsRules };
