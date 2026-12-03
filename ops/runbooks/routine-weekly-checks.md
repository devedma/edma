# Routine: weekly checks

**Acts:** the on-call engineer (reads only). **Drill:** `test/ops/06-weekly-checks.drill.test.js` —
"weekly checks: a clean system after the hand-over has no finding", "weekly checks: a hand-over left pending",
"weekly checks: a controller revoked with locks open". The drill calls the same implementation
as the tool (`script/ops/lib/weekly.js`, `weeklyChecksForDrill`).

Run (from `edma-contracts/packages/contracts`; reads only, sends nothing):

```bash
script/ops/run.sh weekly-checks
# with the chain-operation keys of item 8 (name=address@chain:minimum ETH; repeatable)
script/ops/run.sh weekly-checks -- --key batcher=0x<BATCHER_ADDRESS>@l1:1.0 --key proposer=0x<PROPOSER_ADDRESS>@l1:0.5 \
  --key keeper-l1=0x<KEEPER_ADDRESS>@l1:<min> --key keeper-l2=0x<KEEPER_ADDRESS>@l2:<min> --key relayer=0x<RELAYER_ADDRESS>@l1:0.1
script/ops/run.sh weekly-checks -- --json            # one JSON document for the operations log
# the USDvf participants admitted, removed (and an opening) since last week's run
script/ops/run.sh weekly-checks -- --participants-since <first block after last week's run>
```

It prints one line per item and every finding; exit 0 = clean, 1 = findings (`--strict`: warnings
too), 3 = a chain read failed. Other networks, and keeping the keys in an `expected-roles.json`
(`--expected <file>`): `README.md` §"Sending a call" and `packages/contracts/script/ops/README.md`.

| item | covered by `weekly-checks` | still by hand |
| --- | --- | --- |
| 1 wiring, pending hand-overs | yes (`verifyWiring` on the expected deployment) | — |
| 2 extra role holders | yes (the `RoleGranted` / `RoleRevoked` scan of `verify-deployment`, L2 and L1EDSD; registry powers) | — |
| 3 pauses | yes, including `L1EDSD.paused()` once L1EDSD exists | — |
| 3b USDvf closed loop (D-30) | open or closed; while closed the treasury and the BurnReserve are participants (else a finding: every settlement reverts); the file's `closedLoop` against the chain; with `--participants-since` every `ParticipantSet` / `TransfersOpened` since that block | that every admission of the week has its KYC record (`routine-participants.md`) |
| 4 USDvf supply | the on-chain identities, stranded controllers, `L1EDSD.totalSupply()` ≤ L2 escrow (only once L1EDSD exists: skipped while `bridge.L1EDSD` is null), L1 EDM escrow ≥ `L2EDM.totalSupply()` + `L2EDM.totalBurned()` | reconciliation of `EDSD.totalSupply()` with the bank |
| 5 BurnReserve | yes, plus the period allowance (warning when below the smallest buyback) | — |
| 6 energy | yes | — |
| 6b settlement after revocation (D-31) | yes: every open milestone of an order with a settled milestone on a REVOKED record (not frozen: a finding; frozen: a warning) | the decision per order (freeze, cancel or accept), in the incident log |
| 7 exports, burn ledger | yes (a status sent and not delivered is a warning for `--delivery-grace-days`, default 8, then a finding) | — |
| 8 balances | guardian ≥ 0.05, operator ≥ 0.1, redeemer ≥ 0.05 ETH on L2 by default; batcher, proposer, keeper, relayer only when named with `--key` | whether a week of spend is covered (`testnet/README.md` §8); treasury USDvf as expected |
| 9 keeper and relayer health | no (no chain state) | keeper: the monitoring alerts `KeeperDown.md`, `KeeperDegraded.md`, `KeeperExportStuck.md`, `KeeperRevocationStuck.md`, `KeeperBudgetRefusing.md`, `KeeperBalanceLow.md`; relayer: its last scheduled run's exit code (no alert), `OperationalAccountBalanceLow.md` |
| 10 chain heads, disk, clock | no | the monitoring alerts: heads `SequencerStopped.md`, `SafeHeadNotAdvancing.md`, `FinalizedHeadNotAdvancing.md`, `L1HeadStale.md`; disk `DiskFilling.md`, `DiskAlmostFull.md`; clock `ClockSkew.md` — confirm none fired during the week and none is silenced |

The list, item by item (what the tool reads; by hand with `cast call` if the tool is unavailable):

1. **Wiring and pending hand-overs.** `verifyWiring` on the current address file (rewritten after
   the hand-over): no failed check, `pendingHandovers` empty. Every `<C>.pendingDefaultAdmin()` is
   zero unless a rotation is under way.
2. **Extra role holders** (not covered by `verifyWiring`): scan `RoleGranted` / `RoleRevoked` of
   `EDSD`, `TradeSettlement`, `FeeRouter`, `BurnReserve`, `EnergyApplication` since deployment;
   every current holder must be the one in the address file. Same for `L1EDSD` on Ethereum, once
   it exists.
3. **Pauses.** `PoVGate.paused()`, `EDSD.paused()`, `TradeSettlement.paused()`,
   `EnergyApplication.paused()`, `BurnReserve.paused()`, `L1EDSD.paused()` (once L1EDSD exists)
   all false unless an incident is open (`EdmaContractPaused.md`).
3b. **USDvf closed loop** (decision D-30, `routine-participants.md`). `EDSD.transfersOpen()` as
   recorded in `closedLoop.transfersOpen`; while false, `EDSD.isParticipant(<treasury>)` and
   `EDSD.isParticipant(<BurnReserve>)` true (as `TradeSettlement.treasury()` and
   `TradeSettlement.burnReserve()` name them). Every `ParticipantSet` of the week matches an
   admission or removal in the operations log with its KYC record; an unknown one means the admin
   Safe acted without the procedure (`emergency-admin-safe.md`). A `TransfersOpened` nobody
   decided is SEV-1.
4. **USDvf supply.** Sum of `EDSD.lockedByController(<c>)` over listed controllers =
   `EDSD.totalLocked()` ≤ `EDSD.totalSupply()`; `EDSD.pendingRedemptions()` = USDvf balance of the
   EDSD contract; `EDSD.totalSupply()` reconciled with the bank (funded orders minus releases
   redeemed …) — off-chain. On L1, once transfers are open and L1EDSD is deployed:
   `L1EDSD.totalSupply()` ≤ `L2StandardBridge.deposits(<EDSD>, <L1EDSD>)` (while closed there is
   no L1EDSD and nothing to check).
5. **BurnReserve accounting.** `BurnReserve.totalEdsdReceived()` = reserve balance +
   `BurnReserve.edsdOutstanding()` + `BurnReserve.totalEdsdCovered()` + `BurnReserve.totalEdsdSwept()`;
   `BurnReserve.totalEdsdWithdrawn()` = outstanding + covered + `BurnReserve.totalEdsdReturned()`;
   `BurnReserve.overdueBuybacks()` empty.
6. **Energy.** `EnergyApplication.ettConsumedForCLE()` = 100 × `EnergyCertificate.countOf(1)` (CLE).
6b. **Settlement after revocation.** A `PoVGate.revoke` does not reach `TradeSettlement`
   (decision D-31): for every `TradeSettlement` `MilestoneSettled` whose `recordId` reads REVOKED
   in `PoVGate.getRecord`, the order's milestones still PENDING (`TradeSettlement.getMilestoneIds`,
   `TradeSettlement.getMilestone`) can still be settled unless frozen. Same check as
   `script/ops/run.sh revoked-settlements`; what to do is in `emergency-attestor-compromise.md` step 6.
7. **Exports.** For every `RecordExported`: `PoVExporter.isStatusStale` false, and for relayed
   records `PoVMirror.storedStatusOf` = gate status (else: sent, not delivered — fine for ~7 days).
   `L1EDMBurnLedger.burnedOnL2()` close to `L2EDM.totalBurned()` (lags by one relayed report).
8. **Balances.** batcher, proposer, keeper (L1 and L2), relayer: at least a week of spend
   (`testnet/README.md` §8). Treasury USDvf as expected.
9. **Keeper and relayer health.** keeper `/healthz` ok; no message older than the withdrawal path
   plus a margin; the relayer's last scheduled run exited 0 or 3.
10. **Chain.** safe and finalized heads advancing; disk below 70 %; clock offset below 1 s.

Record the result (date, findings, actions) in the operations log.

## When a supply identity of items 4–6 does not hold

The monitoring alerts on two supply identities only, both across the bridge
(`EdmaBridgeSupplyInvariantViolated.md`, `EdmaBurnLedgerInvariantViolated.md`). The identities
inside `EDSD`, `BurnReserve` and the energy application are checked here, weekly. A failed one is
**SEV-1**: the on-call engineer pauses, the incident lead decides.
**Drill:** `test/ops/06-weekly-checks.drill.test.js` — "weekly checks: a controller revoked with locks open"
(the controller check), `test/ops/03-key-compromise.drill.test.js` — "operator compromise: what the stolen key can do"
(supply inflated by fake funding and restored by cancelling).

1. Read the terms again at the latest block (`script/ops/run.sh weekly-checks` against a second
   RPC, or `cast call`) to rule out a stale or lagging RPC; note which identity failed, by how
   much, and since when.
2. **Pause the money** (guardian): `EDSD.pause()` (`emergency-pause.md`).
3. Find the cause:
   - sum of `EDSD.lockedByController(<c>)` ≠ `EDSD.totalLocked()`: list `RoleGranted(CONTROLLER_ROLE)`
     of `EDSD` (`script/ops/run.sh verify-deployment` lists every holder, `weekly-checks` every
     stranded controller) — an unknown controller means the `EDSD` admin was compromised
     (`emergency-admin-safe.md`); a known contract that lost the role means
     `emergency-retired-controller.md`;
   - `EDSD.pendingRedemptions()` ≠ the USDvf balance of the EDSD contract: list `RedemptionRequested`,
     `RedemptionSettled`, `RedemptionRejected` since the last good reading;
   - `EDSD.totalSupply()` above what the bank holds for funded orders and free USDvf: `OrderFunded`
     events vs. bank receipts → fake funding (`emergency-operator-compromise.md`);
   - a BurnReserve identity (item 5) or the energy identity (item 6): the events of that contract
     since the last good reading; an operator action nobody ordered → `emergency-operator-compromise.md`.
4. Unpause only after the identity holds again and the incident lead agrees
   (`script/ops/run.sh unpause-all` refuses `EDSD` while it does not: precondition U4,
   `emergency-pause.md`). Do not "fix" the
   numbers by minting or burning to match.
