# Alert: DiskFilling

**Meaning:** a filesystem of a monitored host is above the warning level, or will be full within
24 hours at the growth of the last 6 hours. **Severity:** SEV-3. **Who:** on-call.
Disk growth was not measured over time in the rehearsal (`testnet/README.md` §11).
**Fires when:** used ratio (node-exporter `node_filesystem_*`, tmpfs/overlay/squashfs excluded)
above `edma:threshold:disk_used_warn_ratio` (default 0.80), **or**
`predict_linear(avail[6h], 24h) < 0`; held for `for: 15m`; `severity: warning`. The critical level
is `DiskAlmostFull.md`.

## Impact

A full disk stops op-reth (archive by default: it grows without bound), then op-node: the
sequencer stops (`SequencerStopped`). The SafeDB, the keeper's state file, Prometheus and the
Blockscout database live on volumes too.

## Check

`df -h` on the host; `docker system df -v` for volume sizes (op-reth datadir, `safedb`,
Prometheus data — capped by `PROMETHEUS_RETENTION_SIZE`, Blockscout database, logs); growth per
day. Which branch fired: a high level, or a fast trend (a log storm, a runaway container)?

## Act

1. Free space without touching chain data: rotate and compress container logs, remove unused
   images (by name, never a blanket prune of volumes), move `.run.old.*` records off the host.
2. Grow the volume (cloud disk resize) — the lasting fix.
3. An archive node is needed for the keeper and relayer proofs (`eth_getProof` at the game's
   block): do not switch op-reth to pruning without keeping a proof window that covers the
   proposal interval (rehearsal: `--rpc.eth-proof-window=100000`).

## Verify

Usage below the warning level and the trend understood; the alert clears.

## Escalate

`DiskAlmostFull` fires → that page; growth not explained → incident lead.

## Do NOT

Do not delete the op-reth datadir or the `safedb` volume of the live chain; do not run
`docker volume prune`.
