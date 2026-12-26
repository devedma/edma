# Routine: running a buyback and reporting the burn

**Acts:** the operator (`BurnReserve` OPERATOR_ROLE), the admin Safe for limits and for admitting
the desk. **Drill:** `test/ops/07-routine.drill.test.js` — "routine buyback within the limits",
"routine admit a buyback desk".

Half of every protocol fee lands in `BurnReserve` as USDvf. A buyback takes USDvf out, the operator
converts it off-chain, buys EDM, brings it to L2 and burns it through the reserve.

## Before opening: the desk is a participant

USDvf is closed (decision D-30, `routine-participants.md`): `BurnReserve.openBuyback` pays the
desk (`<off-ramp wallet>`, the `to` of the call), and the transfer reverts
`RecipientNotParticipant(<desk>)` unless the desk is a participant. Check
`EDSD.isParticipant(<desk>)`; if false, the admin Safe admits it first, after the desk's KYC:
`script/ops/run.sh --out /tmp/ops participants -- --admit 0x<desk> --safe-batch /out/admit-desk.json`
(`EDSD.admitParticipant(<desk>)`). A rotated desk is removed the same way (`--remove`); an open
buyback to it can still be closed or cancelled (both pull USDvf **from** the caller into the
reserve, which is a participant). The BurnReserve itself must stay a participant: never remove it.

## Before opening: the limits

| read | meaning |
| --- | --- |
| `BurnReserve.minBuybackAmount()` | smallest buyback = ceil(periodCap / 64) (default deploy: 156.25 USDvf) |
| `BurnReserve.maxBuybackAmount()` | largest single buyback (default 10,000 USDvf) |
| `BurnReserve.periodAllowance()` | most that can be opened now under the period rules (exact) |
| `BurnReserve.minEdmFor(<edsdAmount>)` | least EDM the close must bring (price bound, `minEdmPerEdsd`) |
| `BurnReserve.overdueBuybacks()` | must be empty, or opening reverts |
| `EDSD.balanceOf(<BurnReserve>)` | what the reserve holds |

Choose an amount between `minBuybackAmount` and the smallest of `maxBuybackAmount`,
`periodAllowance` and the balance. The price bound must allow the market price: if EDM costs more
than 1 / (minEdmPerEdsd / 1e18) USDvf, the close will revert `PriceAboveBound` — ask the admin
first (`BurnReserve.setMinEdmPerEdsd`, cannot be removed once set).

## Procedure

1. Open: `BurnReserve.openBuyback(<edsdAmount>, <off-ramp wallet>, <ref>)`. Note the id
   (`BuybackOpened`) and `dueAt` (default window 7 days).
2. Off-chain: redeem/convert the USDvf, buy EDM, bridge it to L2 (L1StandardBridge deposit to the
   operator; EDM on L2 is `L2EDM` on a launch with the bridge leg).
3. Close before `dueAt`: approve the reserve for the EDM, then
   `BurnReserve.closeBuyback(<id>, <edmAmount>, <purchaseRef>)` with `edmAmount ≥ minEdmFor(edsdAmount)`.
4. **Report the burn**: from the `BuybackClosed` event — `edsdCovered`, `edmBought`, `edmBurned`,
   `priceE18`, `destroyedInSupply` — and `BurnReserve.totalEdmBurned()`. With L2EDM the EDM is
   destroyed in supply (`destroyedInSupply` true) and the keeper (`EDMA_KEEPER_REPORT_BURNS=1`)
   sends `L2EDM.reportBurned(400000)` and carries it to `L1EDMBurnLedger` (≈7 days; check
   `L1EDMBurnLedger.burnedOnL2()`). With the fallback mock EDM (local only) it goes to the sink.
5. Could not buy: return the USDvf — approve the reserve and `BurnReserve.cancelBuyback(<id>, <reason>)`.
   The cancel pulls the USDvf from the operator (the caller): if it sits with the desk, the desk
   first transfers it to the operator, which must then be a participant too.
   The period cap still counts the cancelled amount until it is `periodLength` old.

## Changing limits (Safe)

`BurnReserve.setPeriodLimit(<cap>, <length>)`, `BurnReserve.setMaxBuybackAmount(<max>)`,
`BurnReserve.setBuybackWindow(<seconds>)`, `BurnReserve.setMinEdmPerEdsd(<edmPerEdsd>)` — at once,
no timelock. Keep `minBuybackAmount ≤ maxBuybackAmount` (`verifyWiring` checks it). The rehearsal
found the defaults too large for early fee volumes (one order's fees, 2.5 USDvf, far below the
156.25 minimum; `testnet/README.md` §10 item 3).

## Do NOT

- Do not open buybacks you do not intend to close: open-and-cancel uses up the period cap.
- Do not open a buyback to a desk that is not a participant: it reverts (`RecipientNotParticipant`).
