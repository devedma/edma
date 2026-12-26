# Alert: KeeperExportStuck

**Meaning:** the keeper knows of revoked, exported records whose status it has not yet managed to
send from L2 (`PoVExporter.exportStatus`). The L2 leg normally takes seconds; this one is stuck.
**Severity:** SEV-3; SEV-2 if the record has L1 consumers. **Who:** on-call.
**Fires when:** `edma_keeper_records_awaiting_export > 0` held for `for: 15m`;
`severity: warning`. No threshold of its own (keeper README, "export stuck").

## Impact

The revocation has not even started its way to L1: every hour here adds to the ≈ 7-day withdrawal
path. `EdmaExportedStatusStale` (from the chain exporter's independent view) usually fires too.

## Check

1. Keeper `/status`: `records.awaitingExport`, `problems` (L2 budget rail, L2 balance), the last
   pass's error.
2. `docker logs --since 30m edma-keeper`: the `exportStatus` attempt and its revert reason or RPC
   error. Known reverts of `PoVExporter.exportStatus` (`src/export/PoVExporter.sol`): mirror not
   set, gas limit out of bounds, record never exported.
3. L2 side: `L2RpcDown`, `KeeperBalanceLow` (L2), `KeeperBudgetRefusing` with `chain="l2"`.
4. The keeper sends only once it sees the revocation at its safety level (`safe` by default): a
   stuck safe head (`SafeHeadNotAdvancing`) keeps the count at its value.

## Act

- L2 balance or L2 rail: fund the keeper key on L2 / raise the L2 rail (`KeeperBalanceLow.md`,
  `KeeperBudgetRefusing.md`).
- RPC: `L2RpcDown.md`.
- To not wait: send it by hand — anyone may — `PoVExporter.exportStatus(<recordId>, 250000)`
  (`PoVExporter.MIN_STATUS_GAS_LIMIT()` is the floor); the keeper sees `isStatusStale` false and
  carries the message.

## Verify

`PoVExporter.isStatusStale(<recordId>)` false; `edma_keeper_records_awaiting_export` 0; the
message appears in `/status` as `sent`.

## Escalate

More than 2 hours → incident lead; tell the record's L1 consumers.

## Do NOT

Do not call `exportStatus` in a loop: each call is a new L2→L1 message (the keeper drives only the
lowest nonce carrying REVOKED; the rest only cost L2 gas).
