# Alert: KeeperBudgetRefusing

**Meaning:** one of the keeper's budget rails has held its transactions back for an hour on one
chain: the gas price is above the keeper's cap, or the 24-hour spend limit is used up.
**Severity:** SEV-3; SEV-2 if revocations are queued behind it. **Who:** on-call; a raise of
the limits is the incident lead's decision.
**Fires when:** `edma_keeper_budget_refusing == 1` (label `chain` = `l1` or `l2`) held for
`for: 1h`; `severity: warning`. No threshold in `thresholds.yml`: the rails are the keeper's own
configuration (keeper README, "Budget rails").

## Impact

Revocations and burn reports wait. Nothing is lost; they go out when the rail allows.

## Check

Keeper `/status`: `budget.<chain>.refusing`, `reason`, `spentLast24hEth`, the cap
(`maxL1GasPriceGwei` default 100, `maxL1SpendPerDayEth` default 0.5; L2: 10 gwei and 0.05 ETH),
and the queue (how many revocations, how old). Current gas price of that chain
(`edma_keeper_gas_price_gwei`).

## Act

- Gas spike, few items: wait; the rail does its job.
- Mass revocation (e.g. after `emergency-attestor-compromise.md`): the daily limit spreads the work
  over days. If consumers are at risk, raise `EDMA_KEEPER_MAX_L1_SPEND_PER_DAY_ETH` (and/or the gas
  cap) for the duration and restart the keeper; record the decision; set it back afterwards.
  The finalize of a status message reserves its whole gas limit of the budget until its receipt
  is read (≈ 738,000 gas on the devnet, ≈ 966,000 on op-contracts v9) and uses far less.
- Alternatively send the statuses by hand and relay them with the relayer's own key and budget
  (`routine-export-and-mirror.md`).

## Verify

`edma_keeper_budget_refusing` back to 0; the queue draining.

## Escalate

Queue older than the margin of `KeeperRevocationStuck` → that alert's procedure.

## Do NOT

Do not switch a rail off (0) permanently.
