# Alert: EdmaExportedStatusStale

**Meaning:** exported records changed status on L2 (normally: revoked) and for 30 minutes nobody
sent the new status towards L1: `PoVExporter.isStatusStale(<recordId>)` is true for them.
This is the chain exporter's independent view; the keeper should have sent each within minutes.
**Severity:** SEV-3; SEV-2 if a record has L1 consumers. **Who:** on-call.
**Fires when:** `edma_pov_exporter_stale_statuses > 0` (chain exporter: `RecordExported` logs of
`PoVExporter` from the deployment block, then `isStatusStale` round-robin) held for `for: 30m`;
`severity: warning`. No threshold: any stale record counts.

## Impact

L1 still shows the old status (VALID) for a revoked record, and its ≈ 7-day path to L1 has not
started (`KeeperRevocationStuck.md`).

## Check

1. Is the keeper running and exporting? `KeeperDown`, `KeeperExportStuck`, keeper `/status`
   `records.awaitingExport`.
2. Is the keeper's safety level holding it back? It acts only on revocations visible at `safe`
   (default): a stuck safe head (`SafeHeadNotAdvancing`) delays the export.
3. Which records: the exporter does not label them; list them by scanning `RecordExported` and
   calling `PoVExporter.isStatusStale(<recordId>)` (`routine-export-and-mirror.md`, "Check the
   mirror"), or from the keeper's `/status`. `script/ops/run.sh weekly-checks` does that scan and
   names each one (`export: status of <recordId> not sent`).

## Act

- Keeper down or blocked: its page.
- Send by hand (anyone may): `PoVExporter.exportStatus(<recordId>, 250000)` per stale record, then
  let the keeper carry it, or relay with `script/relay/run.sh -- --all-pending --no-wait`.

## Verify

`PoVExporter.isStatusStale(<recordId>)` false for each; `edma_pov_exporter_stale_statuses` 0
(the exporter checks a limited number of records per pass; with many records it takes a few
passes). `script/ops/run.sh weekly-checks` checks every exported record in one run: no
"not sent" line.

## Escalate

Stale for more than 2 hours → incident lead; tell the records' L1 consumers.

## Do NOT

Do not export a status twice "to be sure" (each call is one more L2→L1 message; harmless but paid).
