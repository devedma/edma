# Emergency: pause one contract, or everything

**Severity:** SEV-1 response. **Pauses:** the guardian key (one key holds every L2 pause), the
L1EDSD guardian on Ethereum. **Unpauses:** the admin Safe only (network admin for the gate,
default admin for the others, the L1 Safe for L1EDSD).
**Drill:** `test/ops/02-pause-everything.drill.test.js` — "pause everything: the guardian pauses EDSD, the gate"
and "pause one contract: TradeSettlement alone", "pause the gate alone", "L1EDSD pause on Ethereum".

## The six switches

| contract | pause stops | keeps working while paused | users see |
| --- | --- | --- | --- |
| `EDSD` | `transfer`, `transferFrom`, `EDSD.mintLocked` (so `fundOrder`), `EDSD.release` (so `settle` on PASS), `EDSD.requestRedemption`, `EDSD.settleRedemption`; bridging out (the bridge's `transferFrom`); a deposit from L1 lands as a failed message | `EDSD.reclaim` (via `TradeSettlement.cancelMilestone` / `TradeSettlement.cancelOrder`), `EDSD.reclaimFor`, `EDSD.rejectRedemption`, approvals, all views | `EnforcedPause()` |
| `PoVGate` | `PoVGate.verify` for every application: `settle`, `submitMeterWindow`, `bindSerial`, `submitCarbonClaim` | `PoVGate.revoke`, views, exports (`PoVExporter` has no pause) | `GatePaused()` |
| `TradeSettlement` | `TradeSettlement.createOrder`, `TradeSettlement.fundOrder`, `TradeSettlement.settle` | `TradeSettlement.setFrozen`, `TradeSettlement.cancelMilestone`, `TradeSettlement.cancelOrder` | `EnforcedPause()` |
| `EnergyApplication` | `EnergyApplication.submitMeterWindow`, `EnergyApplication.mintCLE`, `EnergyApplication.bindSerial`, `EnergyApplication.submitCarbonClaim` | device configuration by the operator, admin configuration; certificates transfer and retire (`EnergyCertificate` has no pause) | `EnforcedPause()` |
| `BurnReserve` | `BurnReserve.openBuyback` only | `BurnReserve.closeBuyback`, `BurnReserve.burnStray`, `BurnReserve.sweepAfterCap`; `BurnReserve.cancelBuyback` only if EDSD is not paused (it moves EDSD) | `EnforcedPause()` |
| `L1EDSD` (Ethereum) | every movement: transfers, the bridge's mint and burn | approvals, views | `EnforcedPause()`; a withdrawal finalized meanwhile **fails and is kept** for replay |

`FeeRouter`, `EnergyLedger`, `EnergyCertificate`, `PoVExporter`, `PoVMirror`, `L2EDM` and
`L1EDMBurnLedger` cannot be paused. Buyback deadlines keep running through an EDSD pause (an open
buyback may become overdue; no penalty, resolved after the unpause).

## Pause everything (guardian key)

Send the five L2 transactions back to back (do not wait for one to confirm before sending the
next; use consecutive nonces), in this order — money first, then verification, then the rest:

1. `EDSD.pause()` — nothing of value moves on L2 or leaves through the bridge.
2. `PoVGate.pause()` — no record is created for any application.
3. `TradeSettlement.pause()`
4. `EnergyApplication.pause()` — also stops `mintCLE`, which does not use the gate.
5. `BurnReserve.pause()`
6. On Ethereum, if EDSD on L1 could be affected (e.g. a controller minted free EDSD and bridged
   it): the L1EDSD guardian sends `L1EDSD.pause()`. **Check first that the L1 guardian holds
   `PAUSER_ROLE`** (`L1EDSD.hasRole(L1EDSD.PAUSER_ROLE(), <guardian>)`): the deploy leaves this
   grant to the L1 Safe and the rehearsal never made it.

A pause of an already paused contract reverts (`EnforcedPause`) — harmless.

## Pause one contract

Pick the row of the table. Typical cases: a bug in settlement → `TradeSettlement.pause()` (EDSD
keeps moving, redemptions continue; drill "pause one contract"); a suspicious attestation wave →
`PoVGate.pause()` (all applications stop; drill "pause the gate alone"); a meter-side incident
→ `EnergyApplication.pause()`; an operator incident on buybacks → `BurnReserve.pause()`.

## During the pause

- Unwind if needed: operator `TradeSettlement.setFrozen`, `TradeSettlement.cancelMilestone`,
  `TradeSettlement.cancelOrder` (the locked EDSD is burned, refund off-chain under the
  `refundRef`); redeemer `EDSD.rejectRedemption` for payouts that cannot be made now;
  application owner `PoVGate.revoke`; anyone `PoVExporter.exportStatus` for revoked records.
- Tell users and integrators (status page): what is stopped, that nothing is lost, and that
  withdrawals finalized on L1 during an L1EDSD pause will be replayed.
- Verify every switch: `<Contract>.paused()` is true for each one you paused
  (`EdmaContractPaused.md` uses the same reads).

## Unpause (admin Safe, after the incident lead's decision)

The guardian **cannot** unpause (drill asserts it). Order — money last:

1. `PoVGate.unpause()` (network admin)
2. `EnergyApplication.unpause()`
3. `TradeSettlement.unpause()`
4. `BurnReserve.unpause()`
5. `EDSD.unpause()`
6. Ethereum: `L1EDSD.unpause()` by the L1 Safe, then **replay every withdrawal that failed during
   the pause**: anyone calls `L1CrossDomainMessenger.relayMessage(<nonce>, <sender>, <target>, <value>, <minGasLimit>, <message>)`
   with the original six arguments (the keeper raises `bridge_message_failed` for each; the
   relayer's stage 5 does the replay: `script/relay/relay.js`, see its README). Likewise a
   deposit that failed on L2 during an EDSD pause is replayed with
   `L2CrossDomainMessenger.relayMessage(…)` with the same six arguments.
   [drill on mock messengers; the replay on op-contracts v9 is **not** rehearsed: no message failed
   in the rehearsal — `testnet/README.md` §11]

Then: unfreeze milestones frozen for the incident, run `routine-weekly-checks.md`, and confirm
`verifyWiring` has no failure.

## Do NOT

- Do not hand the guardian key to the Safe signers "to be safe": the deploy refuses a guardian
  equal to the admin, and the separation is the point (the stopper cannot restart).
- Do not unpause EDSD before the cause is understood: it is the switch that lets value leave.
- Do not forget the L1 side: pausing EDSD on L2 does not stop L1EDSD on Ethereum.
