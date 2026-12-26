# Routine: changing fee terms

**Acts:** the admin Safe (default admin of `FeeRouter`). **Drill:**
`test/ops/07-routine.drill.test.js` — "routine change fee terms".

- Global milestone fee: `FeeRouter.setGlobalFee(FeeRouter.FEE_MILESTONE(), <rateBps>, <cumulativeCapBps>)`.
  Rate ≤ 1000 (10 %, `RateTooHigh`), cumulative cap 1–1000 bps of the order total
  (`InvalidCumulativeCap`; 0 = "no cap" is refused).
- Per corridor: `FeeRouter.setCorridorOverride(<corridorId>, <feeCode>, <rateBps>, <capBps>)`;
  remove with `FeeRouter.clearCorridorOverride(<corridorId>, <feeCode>)`.
- The per-tranche caps ($5k / $25k / $50k) are constants.

**Effect: only orders funded afterwards.** `TradeSettlement.fundOrder` copies the terms into the
order; `TradeSettlement.feeTermsOf(<orderId>)` shows them, and they never change for that order
(drill: an order funded before the change keeps 50 bps, one funded after gets 60).

Verify: `FeeRouter.feeTerms(<corridorId>, <feeCode>)` and `FeeRouter.effectiveFee(…)`; preview a
fee with `FeeRouter.quote(…)`. Update `fees.milestone` in the address file, or `verifyWiring`
reports the difference (it compares the deployed terms with the file).

The treasury and burn-reserve recipients are `TradeSettlement.setTreasury` /
`TradeSettlement.setBurnReserve` (effective for every later settlement, old orders included). Never
set the treasury to the supplier of an open order: its settlements would revert
`FeeRecipientIsHolder` until changed.
