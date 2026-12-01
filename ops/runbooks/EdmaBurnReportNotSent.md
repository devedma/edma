# Alert: EdmaBurnReportNotSent

**Meaning:** EDM was burned on L2 (`L2EDM.totalBurned` grew, normally by a closed buyback) and
for a whole day nobody sent `L2EDM.reportBurned`, so the L1 burn ledger has not even started to
learn about it. **Severity:** SEV-3. **Who:** on-call; the operator of the buyback.
**Fires when:** `edma_l2edm_unreported_burned > 0` (chain exporter: `L2EDM.totalBurned()` −
`L2EDM.lastReportedBurned()`, in EDM) held for `for: 1d`; `severity: warning`. No threshold: any
unreported amount counts.

## Impact

`L1EDMBurnLedger.effectiveTotalSupply()` on Ethereum overstates EDM supply until the report is
sent **and** relayed (≈ 7 more days on Sepolia). No funds at risk.

## Check

1. Is the keeper's burn duty on? It sends the report after `BuybackClosed` and in every sweep only
   with `EDMA_KEEPER_REPORT_BURNS=1` (keeper README, "EDM burns"). Keeper `/status`:
   `bridge.burns`, `problems` (L2 rail, L2 balance).
2. Is the keeper up (`KeeperDown`)? `edma_keeper_burn_reports_sent_total` moving?
3. `L2EDM.totalBurned()` and `L2EDM.lastReportedBurned()` by `cast call`.

## Act

- Keeper duty off by configuration: decide who reports (open question O-20) — until then send it
  by hand: anyone may call `L2EDM.reportBurned(150000)` (gas limit ≥ `L2EDM.MIN_REPORT_GAS_LIMIT()`),
  from the operator's key or any funded key (`routine-buyback.md`, step 4, "Report the burn").
- Keeper down or blocked: its page (`KeeperDown.md`, `KeeperBudgetRefusing.md`,
  `KeeperBalanceLow.md`).
- Then the report must be relayed: the keeper carries it, or `script/relay/run.sh --
  --all-pending --no-wait` (source `edm-burn`).

## Verify

`edma_l2edm_unreported_burned` 0; later (≈ 7 days) `L1EDMBurnLedger.burnedOnL2()` equals the
reported total (`edma_burn_not_on_l1` 0).

## Escalate

Not sent within a further day → incident lead (it means nobody owns the duty).

## Do NOT

Do not call `reportBurned` repeatedly "to be sure": every call is a new L2→L1 message; the ledger
keeps only the highest total, and lower or equal reports are wasted gas.
