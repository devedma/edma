# Alert: L2RpcDown

**Meaning:** the sequencer's own RPC endpoints do not answer the chain exporter: op-reth
(`chain="l2"`, `EDMA_L2_RPC_URL`, port 8545) or op-node (`chain="rollup"`, `EDMA_ROLLUP_RPC_URL`,
port 9545). These are the internal endpoints, never the public one. **Severity:** SEV-2.
**Who:** on-call.
**Fires when:** `edma_rpc_up{chain=~"l2|rollup"} == 0` held for `for: 2m`;
`severity: critical`. No threshold.

## Impact

If the process is down, the chain is down (`SequencerStopped` follows) and the keeper, the
relayer, the public replica and the explorer lose their source. If only the exporter cannot
reach it, every chain alert is blind (`ChainExporterFailing` usually fires too).

## Check

1. `docker compose -p <project> ps`: are `op-reth` and `op-node` up? Restart loops?
2. From the monitoring network: does the name resolve? The exporter reaches them by service name
   over the shared network (`ops/monitoring/README.md` §4, `edma-ops`); a container recreated
   without that network is unreachable while the chain runs fine.
3. `optimism_syncStatus` on op-node from the chain host (`emergency-chain.md`).
4. Logs of op-reth / op-node: crashes, "disk full" (`DiskAlmostFull`), engine API errors.

## Act

- Process down: restart op-reth, then op-node (`emergency-chain.md`, "Sequencer down or stopped").
- Network wiring: reattach the service to the shared network (recreate with the compose override
  that adds it) — no restart of the chain data is needed.

## Verify

`edma_rpc_up` 1 for both; `edma_l2_head_age_seconds{type="unsafe"}` small.

## Escalate

Not resolved in 30 minutes → incident lead.

## Do NOT

Do not publish op-reth's or op-node's RPC ports to the internet to "make them reachable": op-node
runs with the admin API enabled; the public path is the replica behind `ops/rpc`.
