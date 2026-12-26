# Alert: DiskAlmostFull

**Meaning:** a filesystem of a monitored host is nearly full; services stop when it is.
**Severity:** SEV-2 (SEV-1 on the sequencer host if it reaches 100 %). **Who:** on-call, at once.
**Fires when:** used ratio (node-exporter, tmpfs/overlay/squashfs excluded) above
`edma:threshold:disk_used_critical_ratio` (default 0.90), held for `for: 5m`;
`severity: critical`. It silences `DiskFilling` (same component).

## Impact

op-reth and Prometheus stop when the disk is full; op-node then stops sequencing
(`SequencerStopped`). A database (Blockscout) or a state file written on a full disk can be left
damaged.

## Check

1. `df -h` on the host (label `mountpoint`), `docker system df -v`: what grew.
2. Which services share the filesystem: op-reth datadir, `safedb`, the keeper's state, Prometheus
   data, Blockscout database, container logs.

## Act

1. Free space now, without touching chain data: container logs (truncate the largest
   `*-json.log` of a non-chain container, or rotate), unused images by name, old `.run.old.*`
   records moved off the host, Prometheus retention lowered (`PROMETHEUS_RETENTION_SIZE`) and
   Prometheus restarted.
2. Grow the volume (cloud disk resize) and the filesystem — the lasting fix.
3. If op-reth already stopped: free space first, then restart op-reth and op-node in that order
   (`emergency-chain.md`, "Sequencer down or stopped").

## Verify

Usage below `edma:threshold:disk_used_warn_ratio`; op-reth and op-node running; the unsafe head
advances.

## Escalate

Above 95 %, or op-reth stopped → incident lead immediately.

## Do NOT

Do not delete the op-reth datadir, the `safedb` volume or the keeper's state directory; do not run
`docker volume prune` or `docker system prune --volumes`.
