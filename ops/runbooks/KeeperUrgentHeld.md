# Alert: KeeperUrgentHeld

**Meaning:** revocations are waiting and the keeper cannot send them on one chain, because one of
the rails of **urgent** work stops it: the gas price is above the urgent cap (`reason="gas_price"`),
the key has spent its emergency ceiling in the last 24 hours (`reason="ceiling"`), or the balance
cannot pay the next transaction (`reason="balance"`). Urgent work is the revocation of a record
that Ethereum knows: its `exportStatus` on L2 and its prove / finalize / replay on L1 (keeper
README, "Work classes"). Meanwhile the mirror on Ethereum still reads those records as VALID.
**Severity:** SEV-2; SEV-1 if an L1 consumer may release value against a waiting record.
**Who:** on-call; raising an urgent rail is the incident lead's decision.
**Fires when:** `edma_keeper_urgent_held == 1` (labels `chain` = `l1` | `l2`, `reason` =
`gas_price` | `ceiling` | `balance`) held for `for: 10m`; `severity: critical`. No threshold in
`thresholds.yml`: the rails are the keeper's own configuration
(`EDMA_KEEPER_MAX_L1_URGENT_GAS_PRICE_GWEI` default 500, `EDMA_KEEPER_MAX_L1_URGENT_SPEND_PER_DAY_ETH`
default 5.0; on L2 100 gwei and 0.5 ETH). The metric is 1 only while urgent work is pending.

## Impact

Revoked records keep reading VALID on Ethereum for as long as the hold lasts, on top of the
withdrawal path (about 7 days on Sepolia / mainnet with the standard clocks). Nothing is lost: the
keeper re-examines the rail every pass and sends as soon as it allows.

## Check

1. Keeper `/status` → `budget.<chain>.urgent`: `pending` (revocations waiting), `oldestAgeSeconds`,
   `heldBy`, `reason`, `maxGasPriceGwei`, `emergencyCeilingPerDayEth`, `spentLast24hEth`. The same
   in `problems` as one line: "URGENT: N revocation(s) waiting, the oldest revoked S s ago; held on
   L1: …", and in the keeper's log as `URGENT HELD <action> on L1: …`. Metrics:
   `edma_keeper_urgent_pending`, `edma_keeper_urgent_oldest_age_seconds`.
2. `gas_price`: the chain's current price (`edma_keeper_gas_price_gwei`) against the urgent cap.
   Is it a spike of minutes, or a sustained level?
3. `ceiling`: `budget.<chain>.spentLast24hEth` and the ledger in the state file — a genuine mass
   revocation (an attestor compromise, `emergency-attestor-compromise.md`), or a loop of failing
   transactions (`edma_keeper_l1_action_errors_total` rising, the same message retried)?
4. `balance`: `balances.<chain>` — see `KeeperBalanceLow.md`.

## Act

- `gas_price`, short spike: wait; tell the known L1 consumers of the waiting records now (record
  ids from `/status` `messages.pending`, `oldestPendingRevocation`).
- `gas_price`, sustained, consumers at risk: the incident lead raises
  `EDMA_KEEPER_MAX_L1_URGENT_GAS_PRICE_GWEI` and the keeper is restarted (its state file carries
  everything on). A revocation costs about 1.0 M L1 gas: 0.5 ETH at 500 gwei, 1 ETH at 1,000 gwei.
  Record the decision; set it back afterwards.
- `ceiling`, genuine volume: the incident lead raises `EDMA_KEEPER_MAX_L1_URGENT_SPEND_PER_DAY_ETH`
  (about 0.1 ETH per revocation at 100 gwei) and funds the key to match, then restarts the keeper.
- `ceiling`, a loop: stop the keeper (`docker stop`; it saves and exits), find the failing message
  in `/status` (`lastError`, `attempts`), fix the cause, then start it again. Do not raise the
  ceiling for a loop.
- `balance`: fund the key (`KeeperBalanceLow.md`).
- In every case the statuses can also be carried by hand with the relayer's key and budget
  (`routine-export-and-mirror.md`).

## Verify

`edma_keeper_urgent_held` 0 for that chain and reason; `edma_keeper_urgent_pending` falling;
`edma_keeper_revocations_delivered_total` rising; the `URGENT:` line gone from `problems`.

## Escalate

Held for more than an hour with consumers holding value against a waiting record → SEV-1, incident
lead. The oldest waiting revocation past the margin of `KeeperRevocationStuck` → that page too.

## Do NOT

Do not switch the urgent rails off (0) to clear the alert: the emergency ceiling is the stop
against a runaway keeper. Do not lower the ordinary rails to make room: they do not hold urgent
work. Do not delete the state file: the spend ledger behind the ceiling is in it.
