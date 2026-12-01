# Alert: L1RpcErrors

**Meaning:** calls to the L1 (Sepolia) RPC provider fail more often than normal, as seen by the
chain exporter, op-node, op-batcher or op-proposer (label `source`). **Severity:** SEV-2.
**Who:** on-call.
**Fires when:** any of: the exporter's L1 error ratio (`edma_rpc_errors_total` /
`edma_rpc_requests_total`, reverts excluded, over 10 min) or op-node's L1 client error ratio
(`op_node_default_rpc_client_responses_total` with an error) above
`edma:threshold:l1_rpc_error_ratio` (default 0.05 = 5 %); or more than 5 txmgr RPC errors in
10 minutes in op-batcher or op-proposer (`op_*_default_txmgr_rpc_error_count`, a fixed count in
`alerts.yml`); held for `for: 10m`; `severity: warning`. Silenced while `L1RpcDown` fires. The
op-node and txmgr branches need the OP services' metrics enabled (`ops/monitoring/README.md` §4).

## Impact

op-node cannot follow L1 (safe head stalls, deposits not seen), the batcher and proposer cannot
post, the keeper and relayer cannot prove or finalize. Prolonged: `SafeHeadNotAdvancing`.

## Check

1. Which `source` errors (logs; keeper `/status` `problems`); the HTTP status: 429 (rate limit),
   401/403 (key, plan), 5xx or timeouts (provider outage).
2. The provider's status page; a direct `eth_blockNumber` against the endpoint with `curl`.
3. Beacon API errors (blobs) separately: op-node's `--l1.beacon` and `--l1.beacon-fallbacks`.

## Act

- Rate limit: reduce polling (op-node `--l1.http-poll-interval`, keeper `EDMA_KEEPER_POLL_SECONDS`,
  exporter `EDMA_EXPORTER_POLL_SECONDS`), or upgrade the plan.
- Outage: switch to the fallback provider URL in the server-side env file (the URLs contain the
  API key: never in the repository), restart the affected services one by one.
- Never use an untrusted public endpoint for op-node with `--l1.trustrpc` (the rehearsal's flag):
  op-node then trusts the endpoint's receipts. Drop `--l1.trustrpc` when using a fallback you do
  not control [docs].

## Verify

Error rate back to normal; the alert clears; `optimism_syncStatus` `head_l1` current; services
green.

## Escalate

Provider degraded for more than 30 minutes with no fallback → incident lead.

## Do NOT

Do not paste provider URLs with keys into chat, tickets or logs.
