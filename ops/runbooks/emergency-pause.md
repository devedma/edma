# Emergency: pause one contract, or everything

**Severity:** SEV-1 response. **Pauses:** the guardian key (one key holds every L2 pause), the
L1EDSD guardian on Ethereum. **Unpauses:** the admin Safe only (network admin for the gate,
default admin for the others, the L1 Safe for L1EDSD).
**Drill:** `test/ops/02-pause-everything.drill.test.js` — "pause everything: the guardian pauses the EDSD contract, the gate"
and "pause one contract: TradeSettlement alone", "pause the gate alone", "L1EDSD pause on Ethereum".

## The six switches

| contract | pause stops | keeps working while paused | users see |
| --- | --- | --- | --- |
| `EDSD` | `transfer`, `transferFrom`, `EDSD.mintLocked` (so `fundOrder`), `EDSD.release` (so `settle` on PASS), `EDSD.requestRedemption`, `EDSD.settleRedemption`; bridging out (the bridge's `transferFrom`); a deposit from L1 lands as a failed message | `EDSD.reclaim` (via `TradeSettlement.cancelMilestone` / `TradeSettlement.cancelOrder`), `EDSD.reclaimFor`, `EDSD.rejectRedemption`, approvals, all views | `EnforcedPause()` |
| `PoVGate` | `PoVGate.verify` for every application: `settle`, `submitMeterWindow`, `bindSerial`, `submitCarbonClaim` | `PoVGate.revoke`, views, exports (`PoVExporter` has no pause) | `GatePaused()` |
| `TradeSettlement` | `TradeSettlement.createOrder`, `TradeSettlement.fundOrder`, `TradeSettlement.settle` | `TradeSettlement.setFrozen`, `TradeSettlement.cancelMilestone`, `TradeSettlement.cancelOrder` | `EnforcedPause()` |
| `EnergyApplication` | `EnergyApplication.submitMeterWindow`, `EnergyApplication.mintCLE`, `EnergyApplication.bindSerial`, `EnergyApplication.submitCarbonClaim` | device configuration by the operator, admin configuration; certificates transfer and retire (`EnergyCertificate` has no pause) | `EnforcedPause()` |
| `BurnReserve` | `BurnReserve.openBuyback` only | `BurnReserve.closeBuyback`, `BurnReserve.burnStray`, `BurnReserve.sweepAfterCap`; `BurnReserve.cancelBuyback` only if `EDSD` is not paused (it moves USDvf) | `EnforcedPause()` |
| `L1EDSD` (Ethereum; exists only once USDvf is open, `routine-participants.md`) | every movement: transfers, the bridge's mint and burn | approvals, views | `EnforcedPause()`; a withdrawal finalized meanwhile **fails and is kept** for replay |

`FeeRouter`, `EnergyLedger`, `EnergyCertificate`, `PoVExporter`, `PoVMirror`, `L2EDM` and
`L1EDMBurnLedger` cannot be paused. Buyback deadlines keep running through a pause of `EDSD` (an open
buyback may become overdue; no penalty, resolved after the unpause).

## Pause everything (guardian key)

With the tool (from `edma-contracts/packages/contracts`; the guardian key passed by name, never on
the command line):

```bash
script/ops/run.sh pause-all                                          # dry run: every switch, the plan, a simulation from the guardian
EDMA_OPS_KEY=… EDMA_OPS_L1_KEY=… script/ops/run.sh pause-all -- --send
# or keystores (one password for both: read -s EDMA_OPS_KEYSTORE_PASSWORD; export EDMA_OPS_KEYSTORE_PASSWORD)
script/ops/run.sh --keys ~/.edma-keys pause-all -- --send --keystore /keys/guardian.json --l1-keystore /keys/l1-guardian.json
```

`pause-all -- --send` sends exactly the calls below, in this order, the L2 ones back to back with
consecutive nonces; it skips a switch that is already paused, refuses a key that is not the
guardian (exit 4, nothing sent), checks step 6's `PAUSER_ROLE` before planning `L1EDSD.pause()`,
then reads every switch back and names each one that remains unpaused and why (exit 1). Without
an L1 key the L2 pauses are sent and `L1EDSD` is reported as not sent: send it separately. The
tool needs the L1 RPC for step 6 (`--l1-rpc` or `EDMA_L1_RPC_URL`); `--no-l1` skips L1EDSD and
says so. While USDvf is closed (decision D-30) the deployment has no L1EDSD (`bridge.L1EDSD` null):
the tool plans the five L2 switches only and reports nothing missing; `unpause-all` has no U5.

**Fallback, by hand** (tool not available): send the five L2 transactions back to back (do not
wait for one to confirm before sending the next; use consecutive nonces), in this order — money
first, then verification, then the rest:

1. `EDSD.pause()` — nothing of value moves on L2 or leaves through the bridge.
2. `PoVGate.pause()` — no record is created for any application.
3. `TradeSettlement.pause()`
4. `EnergyApplication.pause()` — also stops `mintCLE`, which does not use the gate.
5. `BurnReserve.pause()`
6. On Ethereum — only once USDvf is open and L1EDSD deployed; while closed there is nothing on
   Ethereum to pause — if USDvf on Ethereum could be affected (e.g. a controller minted free USDvf and bridged
   it): the L1EDSD guardian sends `L1EDSD.pause()`. **Check first that the L1 guardian holds
   `PAUSER_ROLE`** (`L1EDSD.hasRole(L1EDSD.PAUSER_ROLE(), <guardian>)`): the deploy leaves this
   grant to the L1 Safe and the rehearsal never made it.

A pause of an already paused contract reverts (`EnforcedPause`) — harmless.

## Pause one contract

Pick the row of the table: `EDMA_OPS_KEY=… script/ops/run.sh pause-all -- --only TradeSettlement --send`
(`--only` takes a comma-separated list of `EDSD`, `PoVGate`, `TradeSettlement`,
`EnergyApplication`, `BurnReserve`, `L1EDSD`), or the single call by hand. Typical cases: a bug in settlement → `TradeSettlement.pause()` (USDvf
keeps moving, redemptions continue; drill "pause one contract"); a suspicious attestation wave →
`PoVGate.pause()` (all applications stop; drill "pause the gate alone"); a meter-side incident
→ `EnergyApplication.pause()`; an operator incident on buybacks → `BurnReserve.pause()`.

## During the pause

- Unwind if needed: operator `TradeSettlement.setFrozen`, `TradeSettlement.cancelMilestone`,
  `TradeSettlement.cancelOrder` (the locked USDvf is burned, refund off-chain under the
  `refundRef`); redeemer `EDSD.rejectRedemption` for payouts that cannot be made now;
  application owner `PoVGate.revoke`; anyone `PoVExporter.exportStatus` for revoked records.
- Tell users and integrators (status page): what is stopped, that nothing is lost, and that
  withdrawals finalized on L1 during an L1EDSD pause will be replayed.
- Verify every switch: `<Contract>.paused()` is true for each one you paused
  (`EdmaContractPaused.md` uses the same reads). `script/ops/run.sh pause-all` (dry run) prints
  every switch and plans nothing for those already paused; `pause-all -- --send` does this
  read-back by itself.

## Unpause (admin Safe, after the incident lead's decision)

The guardian **cannot** unpause (drill asserts it). With the tool, which plans only the switches
that are paused, in the order below, and writes them as Safe Transaction Builder files (one per
chain and sender: the L2 admin Safe, the L1 Safe for L1EDSD):

```bash
script/ops/run.sh --out /tmp/ops unpause-all -- --decision INC-<n> --safe-batch /out/unpause.json
script/ops/run.sh --out /tmp/ops unpause-all -- --only EDSD --decision INC-<n> --safe-batch /out/unpause-edsd.json
```

The Safe owners review and sign the batch. `unpause-all` **refuses** (exit 4; nothing written or
sent) while any of these preconditions fails for the switches it would unpause; it prints each
one with ✓ / ✗:

| id | applies to | precondition (as the tool checks it) |
| --- | --- | --- |
| U1 | all | `--decision <ref>` is given and not empty: the incident lead's decision is recorded; do not unpause before the reason is known |
| U2 | each switch | the expected admin will send it: `PoVRegistry.networkAdmin()` is the expected admin (gate); `<C>.defaultAdmin()` is the expected admin (EDSD, TradeSettlement, EnergyApplication, BurnReserve); `L1EDSD.defaultAdmin()` is the expected L1 admin |
| U3 | all | `PoVRegistry.guardian()` is the expected guardian **and** nobody else holds `PAUSER_ROLE` on `EDSD`, `TradeSettlement`, `EnergyApplication`, `BurnReserve` or `L1EDSD` (from the `RoleGranted` / `RoleRevoked` scan): a stolen guardian key is rotated first (`emergency-guardian-key.md`) |
| U4 | `EDSD` | the sum of `EDSD.lockedByController(<c>)` over the controllers that hold `CONTROLLER_ROLE` now = `EDSD.totalLocked()` ≤ `EDSD.totalSupply()`, and `EDSD.pendingRedemptions()` = the USDvf balance of the EDSD contract (no stranded locks; `routine-weekly-checks.md`, "When a supply identity … does not hold") |
| U5 | L1EDSD (only a deployment with L1EDSD: USDvf open) | `L1EDSD.totalSupply()` ≤ `L2StandardBridge.deposits(<EDSD>, <L1EDSD>)` (`EdmaBridgeSupplyInvariantViolated.md`) |

"Expected" is the deployment file plus `--expected <expected-roles.json>` or flags such as
`--after-handover`, `--admin <Safe>`, `--guardian <new guardian>` (after a rotation): see
`packages/contracts/script/ops/README.md`, "Expected holders". The tool can also send with
`--send` when the admin is a plain key (drills, devnet); on a public network it is the Safe.

**Fallback, by hand**, and the order the tool uses — money last:

1. `PoVGate.unpause()` (network admin)
2. `EnergyApplication.unpause()`
3. `TradeSettlement.unpause()`
4. `BurnReserve.unpause()`
5. `EDSD.unpause()`
6. Ethereum: `L1EDSD.unpause()` by the L1 Safe, then **replay every withdrawal that failed during
   the pause**: anyone calls `L1CrossDomainMessenger.relayMessage(<nonce>, <sender>, <target>, <value>, <minGasLimit>, <message>)`
   with the original six arguments (the keeper raises `bridge_message_failed` for each; the
   relayer's stage 5 does the replay: `script/relay/relay.js`, see its README). Likewise a
   deposit that failed on L2 during a pause of `EDSD` is replayed with
   `L2CrossDomainMessenger.relayMessage(…)` with the same six arguments.
   [drill on mock messengers; the replay on op-contracts v9 is **not** rehearsed: no message failed
   in the rehearsal — `testnet/README.md` §11]

After an L1EDSD unpause the tool reminds you of the replay; it does not perform it.

Then: unfreeze milestones frozen for the incident, run `script/ops/run.sh weekly-checks`
(`routine-weekly-checks.md`): nothing paused, no finding; `script/ops/run.sh verify-deployment`
(with the same expected-holder flags) has no finding.

## Do NOT

- Do not hand the guardian key to the Safe signers "to be safe": the deploy refuses a guardian
  equal to the admin, and the separation is the point (the stopper cannot restart).
- Do not unpause `EDSD` before the cause is understood: it is the switch that lets value leave.
- Do not forget the L1 side: pausing `EDSD` on L2 does not stop `L1EDSD` on Ethereum.
