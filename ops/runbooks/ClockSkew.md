# Alert: ClockSkew

**Meaning:** a monitored host's clock is off, not synchronised, or behind the chains it reads.
**Severity:** SEV-3; SEV-2 on the sequencer host. **Who:** on-call.
**Fires when:** any of `abs(node_timex_offset_seconds)` above
`edma:threshold:clock_max_offset_seconds` (default 0.5 s), `node_timex_sync_status == 0` (not
synchronised), or a chain head timestamped more than `edma:threshold:chain_head_future_seconds`
(default 15 s) in this host's future (`edma_chain_head_age_seconds` negative); held for
`for: 10m`; `severity: warning`. On Docker Desktop's VM `node_timex_sync_status` reads 0 even
when the clock is fine (`ops/monitoring/README.md` §11); on a VM with chrony or
systemd-timesyncd it reads 1.

## Impact

- Sequencer: L2 block timestamps come from its clock within protocol bounds (`max_sequencer_drift`
  600 s); a skewed sequencer clock makes blocks late or early, and too far ahead op-node stops
  producing until L1 catches up [docs].
- EDMA contracts compare `issuedAt` / `expiresAt` of attestations with block time
  (`E_NOT_YET_VALID`, `E_STALE_ATTESTATION`): skewed **attestor** clocks cause rejections; a
  skewed sequencer clock causes them for everyone.
- The keeper's backoff and day budgets use wall time; head-age alerts are computed against this
  clock.

## Check

`chronyc tracking` / `timedatectl` on the host; compare the latest L2 block timestamp with UTC
(should be within a few seconds). Which branch fired: offset, sync status, or a head "in the
future" (then this host's clock is behind).

## Act

Restart or fix the time service (chrony/ntpd) with reliable servers; on a VM check the hypervisor
time sync. Do not step the clock backwards on the sequencer host while it runs: stop op-node,
correct, start (`emergency-chain.md`).

## Verify

Offset below 100 ms, sync status 1; L2 block timestamps track UTC; the alert clears.

## Escalate

Sequencer host off by more than 2 s → incident lead.

## Do NOT

Do not "fix" attestation rejections by asking attestors to back-date or post-date `issuedAt`.
