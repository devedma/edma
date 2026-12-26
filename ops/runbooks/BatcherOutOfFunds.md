# Alert: BatcherOutOfFunds

**Meaning:** the batcher key's L1 balance is below the critical level: batches stop as soon as it
cannot pay for one. **Severity:** SEV-2. **Who:** on-call, with whoever holds the operations
wallet.
**Fires when:** `edma_account_balance_ether{role="batcher",chain="l1"}` is below
`edma:threshold:batcher_critical_balance_eth` (default 0.1 ETH: days at sampled calldata
prices, hours at blob peaks), held for `for: 2m`; `severity: critical`. While it fires,
Alertmanager silences `BatcherBehind` and `SafeHeadNotAdvancing` (they follow from it).
`BatcherBalanceLow.md` fired before it.

## Impact

When empty: no batches → the safe head stops → after the sequencer window, reorg of unsafe blocks
(`SafeHeadSequencingWindowRisk.md`).

## Check

- The balance (`cast balance` against the L1 RPC) and the spend of the last days. Plan figure:
  48 batches a day × ~61,000 gas on a near-empty chain on calldata ≈ 2.9 M gas a day [local];
  blobs not measured.
- Whether spend rose because of an L1 gas spike or a resubmission loop (logs).
- Whether the batcher still posts (`edma_batcher_last_batch_age_seconds`).

## Act

1. Send Sepolia ETH (mainnet: ETH) from the operations wallet to the **batcher address in the
   address list of the launch (`BATCHER_ADDRESS`)** — read it from `.secrets/roles.env` of the
   launch host or `SystemConfig`, never from a log line or a message. Top up to the holding level
   (plan §2.4: 1.0 ETH).
2. If the batcher stopped, restart it (`emergency-chain.md`, "Batcher stuck or behind").

## Verify

Balance above `edma:threshold:batcher_min_balance_eth`; the next batch lands; `BatcherBehind`
stays clear.

## Escalate

Operations wallet itself low → incident lead (funding is a human action: H9).

## Do NOT

Do not move the batcher key to another machine "to fund it": fund the address.
