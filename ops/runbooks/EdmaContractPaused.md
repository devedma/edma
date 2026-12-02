# Alert: EdmaContractPaused

**Meaning:** one of the pausable EDMA contracts reports `paused()` true: `PoVGate.paused()`,
`EDSD.paused()`, `TradeSettlement.paused()`, `EnergyApplication.paused()`, `BurnReserve.paused()`
on L2, `L1EDSD.paused()` on Ethereum once USDvf is open and L1EDSD exists (labels `contract`, `chain`). **Severity:** SEV-2 if expected
(an incident is open or a drill runs), SEV-1 if nobody on the team paused it. **Who:** on-call.
**Fires when:** `edma_contract_paused == 1` (chain exporter, `paused()` read every pass), at once
(`for: 0m`); `severity: critical`. No threshold: a pause is an incident or a drill, and everybody
must know.
**Drill:** `test/ops/06-weekly-checks.drill.test.js` — "weekly checks: a hand-over left pending" (the
pause check), and `test/ops/02-pause-everything.drill.test.js` — "pause everything".

## Impact

See the table in `emergency-pause.md`: what stops and what keeps working per contract.

## Check

1. Who paused: the `Paused(address)` event of the contract — the `account` field. Is it the
   guardian (`PoVRegistry.guardian()`; PAUSER_ROLE holders) or the network admin (gate only)?
   For `L1EDSD`: the L1 guardian (`L1_EDSD_GUARDIAN_ADDRESS`).
2. Is there an open incident whose runbook ordered it?
3. Which switches are paused and who may pause: `script/ops/run.sh pause-all` (dry run, sends
   nothing) prints every switch, including `L1EDSD`, and the registry guardian;
   `script/ops/run.sh verify-deployment` lists every actual `PAUSER_ROLE` holder from the role
   events and reports any holder that is not the guardian.

## Act

- Expected: nothing; the incident's runbook decides when to unpause.
- **Unexpected and done by the guardian key:** treat the guardian key as stolen —
  `emergency-guardian-key.md` (rotate first, then unpause).
- Done by an address that should not hold PAUSER_ROLE: an unlisted role holder exists —
  `routine-weekly-checks.md` item 2; revoke it (Safe) and investigate how it was granted (Safe
  compromise? `emergency-admin-safe.md`).
- L1EDSD paused: withdrawals of USDvf finalized meanwhile fail and must be replayed after the
  unpause (`emergency-stuck-funds.md` §2; `KeeperBridgeAlert.md`).

## Verify

After the decided unpause (`emergency-pause.md`, money last; `script/ops/run.sh unpause-all`
refuses while a precondition fails): every `paused()` false — `script/ops/run.sh weekly-checks`
prints "nothing paused" in item 3; the operations that were stopped work (a transfer, a
settlement); the alert clears.

## Escalate

Unexpected pause → SEV-1 immediately.

## Do NOT

Do not unpause before the reason is known: an unexpected pause may be the guardian's reaction to
something you have not seen yet — ask the guardian holder first.
