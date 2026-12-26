# Alert: SafeHeadNotAdvancing

**Meaning:** the L2 safe head (the newest block whose batch data is on L1 and has been derived)
is older than two batcher channels: batches are not reaching L1, or op-node is not deriving them.
**Severity:** SEV-2. **Who:** on-call engineer.
**Fires when:** `edma_l2_head_age_seconds{type="safe"}` is above
`edma:threshold:safe_head_max_age_seconds` (default 3600 s = 2 × the 30-minute max channel
duration), held for `for: 5m`; `severity: warning`. Its critical sibling at a later threshold is
`SafeHeadSequencingWindowRisk.md`.

## Impact

New L2 blocks are not yet secured by L1. The keeper (safety level `safe`) stops seeing new
revocations; the proposer cannot propose beyond the safe head, so nothing new can be withdrawn,
exported or revoked on L1. If no batch reaches L1 for the whole sequencer window (3600 L1 blocks,
≈ 12 h on Sepolia), derivation replaces the unsafe blocks — **transactions users saw can
disappear** [docs]. That is the clock that matters; `SafeHeadSequencingWindowRisk` fires on the
way there.

## Check

1. `optimism_syncStatus` (`emergency-chain.md`): `safe_l2` vs `unsafe_l2`, and `current_l1` vs
   `head_l1` (op-node behind on L1 → `L1RpcErrors.md`, `L1HeadStale.md`).
2. The batcher: `BatcherBehind`, `BatcherBalanceLow`, `BatcherOutOfFunds`;
   `docker compose … logs op-batcher`.
3. L1 congestion or a gas spike (batches priced out).
4. Batches landing but the safe head still stuck: op-node is not deriving (its logs, the beacon
   API for blobs: `--l1.beacon`).

## Act

`emergency-chain.md`, "Batcher stuck or behind": fund, restart, check the L1 RPC. If the safe head
keeps ageing, escalate before `SafeHeadSequencingWindowRisk` fires.

## Verify

`safe_l2` advances again and catches up; keeper `l2_lag_blocks` returns to normal; the alert
clears.

## Escalate

Still firing after 1 hour → incident lead. Tell integrators to wait for `safe` / `finalized`
before acting on L2 events.

## Do NOT

Do not tell users their transactions are final while the safe head is stalled.
