# Alert: KeeperBudgetRefusing

**Meaning:** one of the keeper's ordinary budget rails has held its transactions back for an hour
on one chain: the gas price is above the ordinary cap, or the 24-hour spend limit is used up. These
rails hold **deferrable** work (burn reports, and revocations of records Ethereum never received).
Revocations of records Ethereum knows are urgent work with rails of their own: they are not held
by the ordinary rails, and when they are held by theirs `KeeperUrgentHeld` fires instead (keeper
README, "Work classes").
**Severity:** SEV-3 (held revocations are `KeeperUrgentHeld`, SEV-2). **Who:** on-call; a raise of
the limits is the incident lead's decision.
**Fires when:** `edma_keeper_budget_refusing == 1` (label `chain` = `l1` or `l2`) held for
`for: 1h`; `severity: warning`. No threshold in `thresholds.yml`: the rails are the keeper's own
configuration (keeper README, "Budget rails").

## Impact

Burn reports wait (and revocations of records not on L1). Nothing is lost; they go out when the
rail allows. A day spent past the ordinary limit by revocations (`KeeperUrgentOverBudget`) holds
deferrable work for the rest of that 24-hour window: the daily limit counts everything the key
spent. Deferrable work is also held while what it would cost, plus the reserve for the pending
revocations, does not fit the limit or the balance (`reason` says "reserved for N pending
revocation(s)").

## Check

Keeper `/status`: `budget.<chain>.refusing`, `reason`, `spentLast24hEth`, the cap
(`maxL1GasPriceGwei` default 100, `maxL1SpendPerDayEth` default 1.0 — 0.5 before the Amsterdam
re-sizing; L2: 10 gwei and 0.05 ETH), `budget.<chain>.urgent` (`reserveEth`, `pending`,
`overOrdinaryBudget`), and the queue (`bridge.burns.pending`). Current gas price of that chain
(`edma_keeper_gas_price_gwei`).

## Act

- Gas spike, few items: wait; the rail does its job.
- Burn reports held behind a mass revocation (the reserve, or a day spent by revocations): wait;
  that is the intended order. A burn report is not urgent (`EdmaBurnReportNotSent` fires after a
  day).
- Revocations held: that is `KeeperUrgentHeld`, not this page. The urgent rails are
  `EDMA_KEEPER_MAX_L1_URGENT_GAS_PRICE_GWEI` (default 500) and the emergency ceiling
  `EDMA_KEEPER_MAX_L1_URGENT_SPEND_PER_DAY_ETH` (default 5.0).
- A finalize reserves its whole gas limit of the budget until its receipt is read (≈ 738,000 gas
  on the devnet, ≈ 966,000–986,000 on op-contracts v9) and uses far less.
- Alternatively send the statuses by hand and relay them with the relayer's own key and budget
  (`routine-export-and-mirror.md`).

## Verify

`edma_keeper_budget_refusing` back to 0; the queue draining.

## Escalate

Queue older than the margin of `KeeperRevocationStuck` → that alert's procedure.

## Do NOT

Do not switch a rail off (0) permanently.
