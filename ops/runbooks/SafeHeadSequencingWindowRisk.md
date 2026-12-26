# Alert: SafeHeadSequencingWindowRisk

**Meaning:** the L2 safe head has been stuck long enough that the sequencer window is now a real
risk: if no batch covering the unsafe blocks lands on L1 within the window (3600 L1 blocks,
≈ 12 h on Sepolia), derivation drops those blocks and **transactions users saw disappear**
[docs]. **Severity:** SEV-1 (user-visible transactions at risk). **Who:** on-call engineer and
incident lead together.
**Fires when:** `edma_l2_head_age_seconds{type="safe"}` is above
`edma:threshold:safe_head_critical_age_seconds` (default 7200 s: the migration plan's "alert at
2 h of safe-head lag"), held for `for: 5m`; `severity: critical`. `SafeHeadNotAdvancing` fired
before it.

## Impact

Everything in `SafeHeadNotAdvancing.md`, plus a deadline: at about 12 h of lag the unsafe chain is
reorganised to blocks derived from L1 alone. Deposits are kept (they come from L1); sequenced L2
transactions without a batch are lost and must be sent again.

## Check

1. The cause, exactly as in `SafeHeadNotAdvancing.md`: batcher balance and logs, L1 RPC, L1 gas,
   op-node derivation.
2. How much time is left: L1 blocks since the L1 origin of the oldest unsafe block that is not
   yet safe (`optimism_syncStatus`: `safe_l2.l1origin` vs `head_l1`), against 3600.

## Act

1. Get one batcher working now (`emergency-chain.md`, "Batcher stuck or behind"): fund the
   batcher key (`BatcherOutOfFunds.md`), restart op-batcher, switch the L1 RPC if it fails
   (`L1RpcDown.md`), raise the fee caps if batches are priced out.
2. Watch the safe head move; a working batcher catches up channel by channel.
3. If the window will be missed anyway: tell users and integrators which time range of L2
   transactions may be reorganised, and to resend after recovery. Do not try to prevent the
   reorg by hand: it is the protocol's rule [docs].

## Verify

`safe_l2` advances and the lag falls below `edma:threshold:safe_head_max_age_seconds`; both
safe-head alerts clear.

## Escalate

At once: incident lead; status-page note if more than 6 hours of lag (half the window).

## Do NOT

Do not restart op-node with a wiped SafeDB or datadir to "unstick" it; do not start a second
batcher with the same key (nonce races).
