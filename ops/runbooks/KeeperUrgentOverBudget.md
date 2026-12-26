# Alert: KeeperUrgentOverBudget

**Meaning:** in the last 24 hours the keeper sent urgent transactions (revocations of records that
Ethereum knows) beyond its ordinary daily spend limit on one chain. That is by design: urgent work
is not held by the ordinary daily limit, it keeps going up to the separate emergency ceiling (keeper
README, "Work classes"). The alert says that the keeper is spending more than the budget it was
sized for, so that somebody checks the revocations are real and the key stays funded.
**Severity:** SEV-3; SEV-2 if the spend is not explained by revocations. **Who:** on-call.
**Fires when:** `edma_keeper_urgent_over_budget == 1` (label `chain`) — any urgent transaction of
the last 24 hours was sent beyond the ordinary limit (`maxL1SpendPerDayEth`, default 1.0 ETH;
`maxL2SpendPerDayEth`, 0.05 ETH) — with `for: 0m`; `severity: warning`. The flag is read from the
spend ledger in the state file, so it survives a restart and clears by itself 24 hours after the
last such transaction. No threshold in `thresholds.yml`.

## Impact

None for revocations: they keep going out. Deferrable work (burn reports) waits until the 24-hour
window has room again, because the daily limit counts everything the key spent. The key's balance
falls faster than planned; at the emergency ceiling (default 5.0 ETH a day on L1) revocations stop
and `KeeperUrgentHeld` fires with `reason="ceiling"`.

## Check

1. Keeper `/status` → `budget.<chain>`: `spentLast24hEth`, `maxSpendPerDayEth`, and `urgent`:
   `spentLast24hEth`, `emergencyCeilingPerDayEth`, `pending`. Log lines `URGENT OVER BUDGET on L1:
   <action> sent although …`. Metrics: `edma_keeper_urgent_spend_last_24h_ether`,
   `edma_keeper_urgent_over_budget_sends_total`.
2. Are the revocations real? `edma_keeper_revocations_seen_total` and
   `edma_keeper_revocations_delivered_total` should have risen with the spend. A wave of
   revocations by one application or after an attestor compromise
   (`emergency-attestor-compromise.md`) explains it; the records of one key:
   `script/ops/run.sh records-by-attestor -- <key>`.
3. Is it a loop? `edma_keeper_l1_action_errors_total` rising and the same message in
   `messages.pending` with growing `attempts` means gas is burned without deliveries.
4. The balance (`balances.<chain>`) against the expected remaining volume at the current price.

## Act

- Real revocations: fund the key for the volume (about 1.0 M L1 gas per revocation: 0.01 ETH at
  10 gwei, 0.1 ETH at 100 gwei) and let it run. Tell the incident lead if the volume will reach
  the emergency ceiling; raising it is the lead's decision (`KeeperUrgentHeld.md`).
- A loop or spend without deliveries: stop the keeper (`docker stop`; it saves and exits), find the
  failing message (`lastError`), fix the cause, start it again.

## Verify

Deliveries match the spend; the balance holds; the alert clears 24 hours after the last urgent
transaction beyond the ordinary limit.

## Escalate

Spend not explained by revocations, or the ceiling about to be reached while revocations are
pending → incident lead.

## Do NOT

Do not raise the ordinary daily limit to silence this alert: it does not hold revocations, and
raising it only lets burn reports spend more. Do not delete the state file to clear the flag.
