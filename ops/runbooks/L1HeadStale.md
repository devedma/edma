# Alert: L1HeadStale

**Meaning:** the L1 provider answers, but the newest L1 block it returns is old: the provider is
behind the chain (or L1 itself stopped producing blocks). **Severity:** SEV-3; SEV-2 if it lasts.
**Who:** on-call.
**Fires when:** `edma_chain_head_age_seconds{chain="l1"}` (the exporter's `latest` L1 block
against the host clock) is above `edma:threshold:l1_head_max_age_seconds` (default 120 s = 10
Sepolia slots without a new head), held for `for: 5m`; `severity: warning`. Silenced while
`L1RpcDown` fires.

## Impact

Services on that provider see an old L1: op-node derives nothing new (safe head stalls), deposits
are late, batches and proposals may be sent against stale state or priced wrongly; the keeper and
relayer wait.

## Check

1. Compare with a second source: another provider's `eth_blockNumber`, or a public Sepolia
   explorer. Is Sepolia itself producing blocks?
2. If the host clock is wrong, the age is wrong: `ClockSkew` (node-exporter offset).
3. op-node's view: `optimism_syncStatus` `head_l1` time vs. now.

## Act

- Provider behind: switch op-node, batcher, proposer, keeper and exporter to the fallback
  provider (`L1RpcErrors.md`, "Act"); open a ticket with the provider.
- Sepolia itself stalled: nothing to fix here; watch `SafeHeadNotAdvancing`, tell integrators.
- Host clock: `ClockSkew.md`.

## Verify

`edma_chain_head_age_seconds{chain="l1"}` back under a few slots; the alert clears.

## Escalate

More than 30 minutes with no healthy provider → incident lead.

## Do NOT

Do not switch to an unknown public endpoint for op-node with `--l1.trustrpc` on.
