# Alert: ChainExporterFailing

**Meaning:** EDMA's chain exporter (`ops/monitoring/chain-exporter`) has not completed a pass for
two minutes, or one of its sections keeps failing (label `section`: `rpc`, `heads`,
`op_discovery`, `batches`, `proposals`, `balances`, `contracts`, `exporter_records`). Every
`edma_*` alert depends on it. **Severity:** SEV-3 (monitoring blind); SEV-2 if it lasts during an
incident. **Who:** on-call (monitoring).
**Fires when:** `time() − edma_exporter_last_pass_timestamp_seconds > 120` (a fixed number in
`alerts.yml`, not a threshold rule) or `edma_exporter_section_ok == 0`, held for `for: 15m`;
`severity: warning`.

## Impact

The chain alerts may be blind: a stopped sequencer, a paused contract or a broken invariant would
not page. The chain itself is not affected.

## Check

1. `docker compose -p edma-ops-monitoring ps chain-exporter` and its log (`… logs --since 30m
   chain-exporter`): each failing section logs `section <name>: <error>`.
2. `curl -s http://chain-exporter:9465/healthz` from the monitoring network (503 when no pass
   completed for three intervals).
3. By section: `rpc` / `heads` → `L1RpcDown`, `L2RpcDown`; `op_discovery` → `optimism_rollupConfig`
   on op-node, or set the overrides (`EDMA_OPTIMISM_PORTAL`, `EDMA_SYSTEM_CONFIG`,
   `EDMA_DISPUTE_GAME_FACTORY`, `EDMA_BATCH_INBOX`); `contracts` / `exporter_records` → the
   deployment file (`EdmaContractReadFailing.md`); `batches` → L1 provider limits on block scans.
4. `edma_exporter_target_configured`: an input that is not configured is skipped, not failed.

## Act

Restart the exporter (`docker compose -p edma-ops-monitoring -f ops/monitoring/compose.yaml up -d
chain-exporter`); fix the input the failing section names (`chain-exporter.env`, the deployment
directory `EDMA_DEPLOYMENT_DIR`). While it is down, run `script/ops/run.sh weekly-checks`
(`routine-weekly-checks.md`) for anything urgent.

## Verify

`edma_exporter_section_ok` 1 for every section; `edma_exporter_last_pass_timestamp_seconds`
current; the alert clears.

## Escalate

Blind for more than 1 hour → incident lead.

## Do NOT

Do not give the exporter a key or a write endpoint: it only reads (`eth_call`, logs, balances).
