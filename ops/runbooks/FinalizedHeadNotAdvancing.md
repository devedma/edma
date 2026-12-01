# Alert: FinalizedHeadNotAdvancing

**Meaning:** the L2 finalized head (blocks whose batches are in a finalized L1 block) is too
old: either the safe head is stuck (batches), or L1 itself is not finalizing, or op-node does not
learn about L1 finality. **Severity:** SEV-3; SEV-2 together with a safe-head alert. **Who:**
on-call engineer.
**Fires when:** `edma_l2_head_age_seconds{type="finalized"}` is above
`edma:threshold:finalized_head_max_age_seconds` (default 5400 s: the safe threshold plus L1
finality, two epochs ≈ 13 min, plus margin), held for `for: 10m`; `severity: warning`.

## Impact

Anything that waits for `finalized` waits: money-relevant confirmations (`emergency-chain.md`,
"L1 reorg": fund confirmations should wait for L2 `finalized`), a keeper configured with
`EDMA_KEEPER_SAFETY=finalized`, and the proposer if it proposes finalized blocks. L2 itself keeps
running.

## Check

1. Is the safe head also stuck? Then the cause is the batcher: `SafeHeadNotAdvancing.md`.
2. If the safe head moves but finalized does not: `optimism_syncStatus` `finalized_l1` — is L1
   finalizing? On Sepolia, the beacon chain's finality (a provider status page, a public beacon
   explorer). An L1 that does not finalize is outside EDMA's control.
3. op-node logs: errors reading the L1 `finalized` block (provider without the tag, rate limits
   → `L1RpcErrors.md`).

## Act

- Batcher cause: as in `SafeHeadNotAdvancing.md` / `emergency-chain.md`.
- L1 provider cause: switch to the fallback L1 provider (`L1RpcErrors.md`), restart op-node.
- L1 not finalizing: nothing to fix here; tell integrators who wait for finality, and watch
  `SafeHeadNotAdvancing`.

## Verify

`finalized_l2` advances again; the alert clears.

## Escalate

More than 3 hours without finality on L2 while L1 finalizes normally → incident lead.

## Do NOT

Do not lower the keeper's or any integrator's safety level to `latest` to "keep things moving"
without the incident lead's decision; do not restart op-node repeatedly — it resumes from its
SafeDB, and restarts do not create finality.
