# Routine: exporting records to Ethereum and checking the mirror

**Acts:** anyone (export), the relayer, the keeper. **Drill:**
`test/ops/05-l1-and-stuck-funds.drill.test.js` — "L1 messenger paused", "failed message replay";
`test/ops/06-weekly-checks.drill.test.js` — "weekly checks: a hand-over left pending".

## Export

1. On L2, anyone: `PoVExporter.exportRecord(<recordId>, <gas ≥ PoVExporter.MIN_RECORD_GAS_LIMIT()>)`
   (2,200,000); optionally `PoVExporter.exportAttestors(<recordId>, <gas ≥ PoVExporter.minAttestorsGasLimit(<recordId>)>)`
   (200,000 + 335,000 per attestor: 870,000 for two, 5,560,000 for sixteen = `MIN_ATTESTORS_GAS_LIMIT()`).
   These floors are sized for Ethereum after the Amsterdam fork (spec D-27); the L1 finalize
   transaction must carry a gas limit of at least ≈ the floor × 1.03 + 0.3 M (the relayer and keeper
   estimate it).
2. Relay on L1: `script/relay/run.sh -- --all-pending --no-wait` from a scheduler (hourly). With
   the standard clocks a message is executable about **7 days** after the proposal that covers it
   [local: measured 1 min 46 s with 12 s / 6 s clocks; 7 days not observed]. The relayer reads
   all parameters from the chain and prints them; trust that line.
3. If the attestor list arrives before the record it fails and stays replayable; the next relayer
   run replays it (drill).

## Revocations

The gate does not notify the exporter. The keeper (`script/keeper`) watches `RecordRevoked` and
calls `PoVExporter.exportStatus(<recordId>, <gas ≥ PoVExporter.MIN_STATUS_GAS_LIMIT()>)` for every
exported record whose `PoVExporter.isStatusStale(<recordId>)` is true, then carries the message.
Anyone may do the same by hand.

## Check the mirror (weekly, and after incidents)

For every record exported (`RecordExported` events):
- `PoVExporter.isStatusStale(<recordId>)` false — else the status was never sent (keeper down);
- `PoVMirror.isKnown(<recordId>)` true once relayed;
- `PoVMirror.storedStatusOf(<recordId>)` equals `PoVGate.getRecord(<recordId>).status` — else a
  status was sent but not yet delivered (normal for up to ~7 days, then `KeeperRevocationStuck`);
- `PoVMirror.recordHashOf(<recordId>)` equals `PoVGate.recordHash(<recordId>)` (the relayer checks
  every field at its stage 6).

Use `storedStatusOf`, not `statusOf`: `PoVMirror.statusOf` also reads REVOKED for a superseded
record and for the documented tie of two records of one block.

## Tell L1 consumers

The mirror is never real-time; during an L1 pause it is silently stale
(`emergency-l1-messenger-paused.md`). Consumers must wait after `PoVMirror.receivedAt` and check
the messenger's `paused()`.
