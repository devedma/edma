# Alert: BatcherBalanceLow

**Meaning:** the batcher key's ETH balance on L1 is below the level at which it should be topped
up. Batches still go out. **Severity:** SEV-3. **Who:** on-call, with whoever holds the
operations wallet.
**Fires when:** `edma_account_balance_ether{role="batcher",chain="l1"}` (chain exporter; the
batcher address is discovered from `SystemConfig`'s `batcherHash()` or set as
`EDMA_BATCHER_ADDRESS`) is below `edma:threshold:batcher_min_balance_eth` (default 0.3 ETH:
plan §2.4, hold 1.0 and alert at 0.3), held for `for: 10m`; `severity: warning`. The critical
level is `BatcherOutOfFunds.md`.

## Impact

None yet. When the balance reaches zero no batch lands → `SafeHeadNotAdvancing` → after the
sequencer window, a reorg of unsafe blocks (`SafeHeadSequencingWindowRisk.md`).

## Check

- The balance (`cast balance` against the L1 RPC, Foundry container of `README.md`) and the
  spend of the last days (Grafana "EDMA · Operator balances and spend", ETH/day).
- Plan figure: 48 batches a day × ~61,000 gas on a near-empty chain on calldata ≈ 2.9 M gas a day
  [local]; blobs not measured.
- Whether spend rose because of an L1 gas spike or a resubmission loop (op-batcher logs:
  "replacement underpriced", repeated nonces).

## Act

Send Sepolia ETH (mainnet: ETH) from the operations wallet to the **batcher address of the launch
configuration (`BATCHER_ADDRESS`)** — read it from `.secrets/roles.env` of the launch host or from
`SystemConfig`, never from a log line or a message. Top up to the holding level (plan §2.4: 1.0
ETH), not just above the alert. Details: `emergency-chain.md`, "Out of L1 gas money".

## Verify

`edma_account_balance_ether{role="batcher"}` above the threshold; the alert clears after the next
exporter pass. At once: `script/ops/run.sh weekly-checks -- --key batcher=0x<BATCHER_ADDRESS>@l1:1.0`
(item 8; 1.0 ETH is the holding level).

## Escalate

Operations wallet itself low → incident lead (funding is a human action, H9).

## Do NOT

Do not move the batcher key to another machine "to fund it": fund the address. Do not lower the
threshold to silence the alert; change `thresholds.yml` only when the funding plan changes.
