# Alert: BatcherBehind

**Meaning:** no batch transaction from the batcher to the batch inbox has landed on L1 for longer
than two channels. **Severity:** SEV-3 (SEV-2 once `SafeHeadNotAdvancing` fires). **Who:**
on-call.
**Fires when:** `edma_batcher_last_batch_age_seconds` (chain exporter: it scans L1 blocks for
transactions batcher → inbox, blobs and calldata alike; the batcher address is read from
`SystemConfig`'s `batcherHash()`) is above `edma:threshold:batch_max_age_seconds` (default
3600 s = 2 × the 30-minute max channel duration: one missed channel is tolerated), held for
`for: 5m`; `severity: warning`. Silenced while `BatcherOutOfFunds` or `SequencerStopped` fires.

## Impact

The safe head lags; the proposer and the keeper wait. Nothing lost yet; the sequencer-window
deadline is in `SafeHeadSequencingWindowRisk.md`.

## Check

1. Batcher balance on L1 (`BatcherBalanceLow`, `BatcherOutOfFunds`). Rehearsal cost ≈ 61,000 gas
   per batch on calldata [local]; blob pricing on Sepolia was not rehearsed.
2. `docker compose … logs op-batcher`: "nonce too low", "replacement underpriced", RPC timeouts,
   "max channel duration".
3. L1 gas price now vs. normal; the batcher's fee caps.
4. Was the exporter's scan itself behind? `edma_batcher_last_batch_known` 0 after a restart
   means the exporter's look-back (`EDMA_BATCH_SCAN_LOOKBACK`, 400 L1 blocks) found nothing yet:
   compare with the inbox's transactions in an L1 explorer.
5. Launch settings (`testnet/README.md` §7): `OP_BATCHER_DATA_AVAILABILITY_TYPE=auto`,
   `MAX_CHANNEL_DURATION=150` (≈ 30 min of L1 blocks), so a gap of up to that is normal.

## Act

Fund if low; restart `op-batcher` if stuck on a nonce; switch the L1 RPC if it times out
(`L1RpcErrors.md`). Details: `emergency-chain.md`, "Batcher stuck or behind".

## Verify

A new batch transaction to the batch inbox on L1; the alert clears; the safe head advances.

## Escalate

Behind for more than 2 hours → incident lead (`SafeHeadSequencingWindowRisk` is next).

## Do NOT

Do not rotate the batcher key without the SystemConfig owner (L1 Safe): the chain only accepts
batches from the address in `SystemConfig` [docs; not rehearsed].
