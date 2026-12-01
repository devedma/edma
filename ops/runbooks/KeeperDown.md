# Alert: KeeperDown

**Meaning:** the revocation keeper (`packages/contracts/script/keeper`) is not doing its passes:
Prometheus cannot scrape it, or it reports `failing`, or its last completed pass is too old.
Revocations are not travelling to L1. **Severity:** SEV-2. **Who:** on-call.
**Fires when:** any of `up{job="keeper"} == 0` (scrape of `keeper:9464` fails),
`edma_keeper_status == 2` (`failing`), or `time() − edma_keeper_last_tick_timestamp_seconds` above
`edma:threshold:keeper_tick_max_age_seconds` (default 300 s; keeper README "keeper down"), held
for `for: 5m`; `severity: critical`. The keeper reports `failing` when the last three passes
failed, when no pass completed for max(60 s, 5 poll intervals), or when its bridge check finds
`l1edsd_supply_exceeds_escrow` (then `KeeperBridgeAlert` and
`EdmaBridgeSupplyInvariantViolated` fire too — that case is SEV-1, follow those pages first).
Its warning sibling is `KeeperDegraded.md`.

## Impact

Revoked records keep reading VALID in the L1 mirror's stored status longer than necessary; burn
reports and bridge alerts stop. Nothing on L2 is affected. Anyone can still export a status by
hand.

## Check

1. `curl -s http://127.0.0.1:9464/healthz` and `/status` on the keeper host: `status`,
   `failing`, `problems`, the last pass and its error.
2. `docker logs --since 15m edma-keeper` (or the Compose service): RPC errors, reverts, a crash
   loop, "state file locked" (two keepers on one state file).
3. Related: `L1RpcDown`, `L2RpcDown`, `ScrapeTargetDown` (Prometheus side: the keeper not on the
   monitoring network — see `ops/monitoring/README.md` §4).

## Act

| cause | action |
| --- | --- |
| container stopped / crash loop | `script/keeper/run.sh --port 9464 --detach --` (or the Compose service); the state file makes restarts safe |
| passes fail on RPC errors | switch the RPC (`L1RpcErrors.md`, `L2RpcDown.md`) and restart |
| `l1edsd_supply_exceeds_escrow` | **SEV-1**: `EdmaBridgeSupplyInvariantViolated.md` |
| only Prometheus cannot reach it | the keeper is fine (check `/healthz` locally); fix the network wiring |

While it is down, export statuses by hand: for each record with
`PoVExporter.isStatusStale(<recordId>)` true, `PoVExporter.exportStatus(<recordId>, 100000)`, then
`script/relay/run.sh -- --all-pending --no-wait` (`routine-export-and-mirror.md`).

## Verify

`/healthz` 200 with `ok`; `edma_keeper_last_tick_timestamp_seconds` recent;
`edma_keeper_records_awaiting_export` 0.

## Escalate

Down for more than 1 hour with revocations pending → incident lead; tell mirror consumers.

## Do NOT

Do not give the keeper key any role; do not share it with the relayer (nonce conflicts); do not
run two keepers on one state file (the lock refuses it — give the second its own file).
