# Alert: ScrapeTargetDown

**Meaning:** Prometheus cannot scrape one of its targets: the service is down, its metrics are not
enabled, or the name does not resolve on the monitoring network. Labels `job` and `instance`.
**Severity:** SEV-3 (monitoring blind spot); the service's own alert decides the rest.
**Who:** on-call (monitoring).
**Fires when:** `up == 0` for any job except the blackbox probes and the keeper (they have their
own alerts: `PublicRpcDown`, `ExplorerDown`, `KeeperDown`), held for `for: 5m`;
`severity: warning`. No threshold. Jobs (`prometheus/prometheus.yml`): `prometheus`,
`alertmanager`, `edma-chain-exporter`, `op-node`, `op-reth`, `op-batcher`, `op-proposer`
(sequencer and, where configured, `op-node-replica` / `op-reth-replica`), `node`.

## Impact

The alerts built on that job's metrics cannot fire: e.g. `L1RpcErrors`'s op-node and txmgr
branches, the disk and clock alerts (`node`), every chain alert (`edma-chain-exporter` →
`ChainExporterFailing`).

## Check

1. Prometheus UI (`ssh -L 9090:127.0.0.1:9090 <vm>`), Status → Targets: the error text
   ("no such host", "connection refused", timeout).
2. "no such host": the container is not on the shared monitoring network. The OP services join it
   only through the opt-in compose override (`ops/monitoring/README.md` §4); the replica targets
   exist only if `ops/rpc` runs on the same network (launch checklist: remove them otherwise).
3. "connection refused": metrics not enabled (op-node `--metrics.enabled`, op-reth
   `--metrics=0.0.0.0:9001`, batcher / proposer `OP_*_METRICS_ENABLED`) or the service is down —
   `docker compose ps` on the chain host.

## Act

- Service down: its own procedure (`emergency-chain.md`, `L2RpcDown.md`).
- Wiring: start the stack with the metrics override, or attach the container to the shared
  network; restart only that container.
- A target that does not exist on this deployment (e.g. no replica): remove it from
  `prometheus.yml`, run `bash ops/test.sh`, reload Prometheus.

## Verify

`up` 1 for the target; the alert clears.

## Escalate

The chain exporter or node-exporter down for more than 1 hour → incident lead (alerts are blind).

## Do NOT

Do not publish metrics ports on the host to make them scrapeable; Prometheus reaches them over the
Docker network.
