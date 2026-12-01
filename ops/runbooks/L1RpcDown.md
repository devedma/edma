# Alert: L1RpcDown

**Meaning:** the L1 (Sepolia) RPC provider does not answer the chain exporter at all.
Batcher, proposer, op-node and keeper all depend on an L1 provider. **Severity:** SEV-2.
**Who:** on-call.
**Fires when:** `edma_rpc_up{chain="l1"} == 0` (the exporter's `eth_getBlockByNumber(latest)`
against `EDMA_L1_RPC_URL` failed this pass) held for `for: 2m`; `severity: critical`. No
threshold. While it fires, Alertmanager silences `L1RpcErrors`, `L1HeadStale`, the safe and
finalized head alerts, `BatcherBehind`, `ProposerBehind` and `KeeperDegraded`.

## Impact

If the services use the same provider: op-node stops following L1 (no new safe head, deposits
not seen), no batches, no proposals, the keeper and relayer cannot prove or finalize. Prolonged:
`SafeHeadSequencingWindowRisk`. The sequencer keeps producing unsafe blocks.

## Check

1. Only the exporter, or everyone? Logs of op-node, op-batcher, op-proposer and the keeper for L1
   errors. If only the exporter fails: its `EDMA_L1_RPC_URL` (the exporter prints it redacted),
   its network path.
2. A direct `eth_blockNumber` with `curl` against the endpoint from the host (URL from the
   server-side env file; never paste it into chat).
3. The provider's status page; HTTP status: 401/403 (key, plan, quota), 429 (rate limit), 5xx or
   timeouts (outage).

## Act

Switch to the fallback provider URL in the server-side env files (op-node `--l1`, batcher,
proposer, keeper, exporter) and restart the affected services one by one, op-node first
(`L1RpcErrors.md`, "Act"). Drop `--l1.trustrpc` on op-node for any endpoint you do not control
[docs].

## Verify

`edma_rpc_up{chain="l1"}` 1; `optimism_syncStatus` `head_l1` current; the safe head moves again.

## Escalate

No working provider after 30 minutes → incident lead (the sequencer window keeps running:
`SafeHeadSequencingWindowRisk.md`).

## Do NOT

Do not paste provider URLs with keys into chat, tickets or logs; do not point op-node at an
untrusted public endpoint with `--l1.trustrpc`.
