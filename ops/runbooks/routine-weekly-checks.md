# Routine: weekly checks

**Acts:** the on-call engineer (reads only). **Drill:** `test/ops/06-weekly-checks.drill.test.js` —
"weekly checks: a clean system after the hand-over has no finding", "weekly checks: a hand-over left pending",
"weekly checks: a controller revoked with locks open". The drill file implements the list below
as the function `weeklyChecks`, in this order; use it as the reference implementation.

1. **Wiring and pending hand-overs.** `verifyWiring` on the current address file (rewritten after
   the hand-over): no failed check, `pendingHandovers` empty. Every `<C>.pendingDefaultAdmin()` is
   zero unless a rotation is under way.
2. **Extra role holders** (not covered by `verifyWiring`): scan `RoleGranted` / `RoleRevoked` of
   `EDSD`, `TradeSettlement`, `FeeRouter`, `BurnReserve`, `EnergyApplication` since deployment;
   every current holder must be the one in the address file. Same for `L1EDSD` on Ethereum.
3. **Pauses.** `PoVGate.paused()`, `EDSD.paused()`, `TradeSettlement.paused()`,
   `EnergyApplication.paused()`, `BurnReserve.paused()`, `L1EDSD.paused()` all false unless an
   incident is open (`EdmaContractPaused.md`).
4. **EDSD supply.** Sum of `EDSD.lockedByController(<c>)` over listed controllers =
   `EDSD.totalLocked()` ≤ `EDSD.totalSupply()`; `EDSD.pendingRedemptions()` = EDSD balance of the
   EDSD contract; `EDSD.totalSupply()` reconciled with the bank (funded orders minus releases
   redeemed …) — off-chain. On L1: `L1EDSD.totalSupply()` ≤ `L2StandardBridge.deposits(<EDSD>, <L1EDSD>)`.
5. **BurnReserve accounting.** `BurnReserve.totalEdsdReceived()` = reserve balance +
   `BurnReserve.edsdOutstanding()` + `BurnReserve.totalEdsdCovered()` + `BurnReserve.totalEdsdSwept()`;
   `BurnReserve.totalEdsdWithdrawn()` = outstanding + covered + `BurnReserve.totalEdsdReturned()`;
   `BurnReserve.overdueBuybacks()` empty.
6. **Energy.** `EnergyApplication.ettConsumedForCLE()` = 100 × `EnergyCertificate.countOf(1)` (CLE).
7. **Exports.** For every `RecordExported`: `PoVExporter.isStatusStale` false, and for relayed
   records `PoVMirror.storedStatusOf` = gate status (else: sent, not delivered — fine for ~7 days).
   `L1EDMBurnLedger.burnedOnL2()` close to `L2EDM.totalBurned()` (lags by one relayed report).
8. **Balances.** batcher, proposer, keeper (L1 and L2), relayer: at least a week of spend
   (`testnet/README.md` §8). Treasury EDSD as expected.
9. **Keeper and relayer health.** keeper `/healthz` ok; no message older than the withdrawal path
   plus a margin; the relayer's last scheduled run exited 0 or 3.
10. **Chain.** safe and finalized heads advancing; disk below 70 %; clock offset below 1 s.

Record the result (date, findings, actions) in the operations log.

## When a supply identity of items 4–6 does not hold

The monitoring alerts on two supply identities only, both across the bridge
(`EdmaBridgeSupplyInvariantViolated.md`, `EdmaBurnLedgerInvariantViolated.md`). The identities
inside EDSD, BurnReserve and the energy application are checked here, weekly. A failed one is
**SEV-1**: the on-call engineer pauses, the incident lead decides.
**Drill:** `test/ops/06-weekly-checks.drill.test.js` — "weekly checks: a controller revoked with locks open"
(the controller check), `test/ops/03-key-compromise.drill.test.js` — "operator compromise: what the stolen key can do"
(supply inflated by fake funding and restored by cancelling).

1. Read the terms again at the latest block with `cast call` to rule out a stale or lagging RPC;
   note which identity failed, by how much, and since when.
2. **Pause the money** (guardian): `EDSD.pause()` (`emergency-pause.md`).
3. Find the cause:
   - sum of `EDSD.lockedByController(<c>)` ≠ `EDSD.totalLocked()`: list `RoleGranted(CONTROLLER_ROLE)`
     of EDSD — an unknown controller means the EDSD admin was compromised
     (`emergency-admin-safe.md`); a known contract that lost the role means
     `emergency-retired-controller.md`;
   - `EDSD.pendingRedemptions()` ≠ the EDSD balance of the EDSD contract: list `RedemptionRequested`,
     `RedemptionSettled`, `RedemptionRejected` since the last good reading;
   - `EDSD.totalSupply()` above what the bank holds for funded orders and free EDSD: `OrderFunded`
     events vs. bank receipts → fake funding (`emergency-operator-compromise.md`);
   - a BurnReserve identity (item 5) or the energy identity (item 6): the events of that contract
     since the last good reading; an operator action nobody ordered → `emergency-operator-compromise.md`.
4. Unpause only after the identity holds again and the incident lead agrees. Do not "fix" the
   numbers by minting or burning to match.
