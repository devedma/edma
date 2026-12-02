# Routine: orders (create, fund, cancel) and redemptions

**Acts:** the operator (orders), the redeemer (redemptions), anyone (settlement).
**Drill:** `test/ops/07-routine.drill.test.js` — "routine create, fund, cancel an order";
`test/ops/05-l1-and-stuck-funds.drill.test.js` — "stuck funds, a redemption that cannot be paid".

## Create an order (operator)

`TradeSettlement.createOrder(<orderId>, <supplier>, <corridorId>, <totalValue>, [{milestoneId, weightBps, schemaId}, …])`

- `totalValue` in USDvf base units (6 decimals); 1–32 milestones; weights sum to exactly 10000;
  every schema active and **global**; the last milestone takes the rounding remainder.
- The supplier must not be the treasury, the burn reserve, an OP predeploy, the EDSD contract or the
  settlement contract.
- The schedule cannot be changed afterwards.

## Fund it (operator) — only after the buyer's money is in EDMA's bank

`TradeSettlement.fundOrder(<orderId>, <paymentRef>)`. Mints the whole order as **locked** USDvf in
the supplier's wallet and fixes the fee terms (`OrderFeeTermsFixed`; read with
`TradeSettlement.feeTermsOf(<orderId>)`). Funding is EDMA's statement that the money arrived;
nothing on-chain checks it — reconcile `paymentRef` with the bank statement before sending.

## Settlement (anyone)

`TradeSettlement.settle(<orderId>, <milestoneId>, <povHash>, <factHash>, [attestations])`. On PASS
the tranche minus fee becomes free USDvf of the supplier. A rejection does not revert: read
`SettlementRejected` (outcome and reason). Usual reasons: unknown or unapproved attestor,
stale signature, wrong consumer in the signature, frozen milestone.

## Freeze, cancel (operator)

- `TradeSettlement.setFrozen(<orderId>, <milestoneId>, true|false, "<reason>")` — holds one pending
  milestone (e.g. evidence disputed).
- `TradeSettlement.cancelMilestone(<orderId>, <milestoneId>, <refundRef>)`,
  `TradeSettlement.cancelOrder(<orderId>, <refundRef>)` — the pending tranches' locked USDvf is
  **burned**; the refund to the buyer is paid off-chain under `refundRef`. Settled milestones stay
  settled. Works while paused. Cannot be undone.

## Redemptions (redeemer)

A holder calls `EDSD.requestRedemption(<amount>, <payoutRef>)`: free USDvf moves into escrow
(`EDSD.pendingRedemptions()`).
1. KYC and payout checks off-chain (decision D-22).
2. Pay out from the bank.
3. Only **after** the payout: `EDSD.settleRedemption(<redemptionId>)` — burns the escrow.
4. If it cannot be paid: `EDSD.rejectRedemption(<redemptionId>, "<reason>")` — returns the escrow.
Verify with `EDSD.getRedemption(<redemptionId>)` (state 2 settled, 3 rejected).

## Do NOT

- Do not fund before the money is in the bank. Do not settle a redemption before paying.
