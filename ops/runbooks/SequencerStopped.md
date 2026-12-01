# Alert: SequencerStopped

**Meaning:** the newest L2 block (the unsafe head) is too old: the sequencer has stopped producing
blocks (block time is 2 s). **Severity:** SEV-2. **Who:** on-call engineer.
**Fires when:** `edma_l2_head_age_seconds{type="unsafe"}` (chain exporter, from op-node's
`optimism_syncStatus`, or the L2 node's `latest` block without op-node) is above
`edma:threshold:unsafe_head_max_age_seconds` (default 60 s, i.e. 30 missed blocks), held for
`for: 1m`; `severity: critical`. While it fires, Alertmanager silences the head, batch and
proposal symptoms (`SafeHeadNotAdvancing`, `BatcherBehind`, `ProposerBehind` …).

## Impact

No new L2 blocks: no settlements, transfers, redemptions or exports. Deposits from L1 queue and
are included when the sequencer resumes. Nothing is lost; funds are not at risk.

## Check

1. Is the exporter itself seeing the chain? `L2RpcDown` firing at the same time means the
   exporter cannot reach op-reth / op-node: check the containers before believing the age.
2. `optimism_syncStatus` on op-node (command in `emergency-chain.md`): is `unsafe_l2` moving? Is
   `head_l1` moving (L1 RPC)?
3. `docker compose -p <project> ps`: are `op-reth` and `op-node` up? Restart loops?
4. Logs of op-node and op-reth, last 15 minutes: engine API errors, L1 RPC errors, "disk full".
5. Related alerts: `DiskAlmostFull`, `L1RpcDown`, `L1RpcErrors`, `ClockSkew`.

## Act

Follow `emergency-chain.md`, "Sequencer down or stopped": restart op-reth then op-node; if op-node
runs but does not sequence, `admin_startSequencer`; failover to a replica only with the old
sequencer stopped first [docs; not rehearsed].

## Verify

Unsafe head advances every 2 s; the safe head follows within the batcher's interval
(`SafeHeadNotAdvancing.md`); a test transaction lands.

## Escalate

Not resolved in 30 minutes → incident lead; post on the status page ("block production halted,
funds safe").

## Do NOT

Do not wipe the op-reth datadir or the SafeDB volume; do not start a second sequencer while the
first may still be signing.
