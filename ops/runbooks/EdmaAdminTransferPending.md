# Alert: EdmaAdminTransferPending

**Meaning:** a hand-over of an admin power has been started and not accepted: a pending default
admin on `EDSD`, `TradeSettlement`, `FeeRouter`, `BurnReserve`, `EnergyApplication` or `L1EDSD`
(`<C>.pendingDefaultAdmin()`), a pending network admin of `PoVRegistry`
(`PoVRegistry.pendingNetworkAdmin()`), or a pending owner of a PoV application
(`PoVRegistry.pendingApplicationOwner(<appId>)`). Labels: `contract` and `chain`, or `app`.
**Severity:** SEV-4 during a planned hand-over; SEV-1 if nobody planned it. **Who:** on-call
checks; the Safe signers decide.
**Fires when:** `edma_pending_admin_transfer == 1` (per contract and chain) or
`edma_pending_application_transfer == 1` (per application), at once (`for: 0m`);
`severity: warning`. Routed once a day (`alertmanager.yml`). No threshold.
**Drill:** `test/ops/06-weekly-checks.drill.test.js` — "weekly checks: a hand-over left pending";
`test/ops/04-controller-and-admin.drill.test.js` — "admin Safe compromised beyond its threshold"
(cancelling a pending hand-over).

## Impact

A pending hand-over to the right address is harmless and expected after a deployment (the
deployer starts eight hand-overs that the Safe accepts: `README.md` §1) and during a Safe rotation
(`emergency-admin-safe.md`). A pending hand-over to an address nobody knows is an attempted
takeover: the network-admin and application hand-overs have **no delay** — the new holder can
accept at once.

## Check

1. Which contract or application, and the pending address: `<C>.pendingDefaultAdmin()` (address
   and earliest acceptance time), `PoVRegistry.pendingNetworkAdmin()`,
   `PoVRegistry.pendingApplicationOwner(<appId>)`.
2. Is it the planned new Safe (launch hand-over, rotation recorded in the operations log)?
3. Who started it: the `DefaultAdminTransferScheduled`, `NetworkAdminTransferStarted` or
   `ApplicationTransferStarted` event and the transaction's sender (the Safe, through which
   owners?).

`script/ops/run.sh verify-deployment` answers 1 for every contract and application at once:
it reports each pending hand-over (default admin of the five contracts, network admin, every
application, L1EDSD) — a warning when it goes to the expected pending admin
(`--pending-admin <Safe>` or the address file), an error otherwise.

## Act

- Planned: the new holder accepts — `<C>.acceptDefaultAdminTransfer()` after the delay,
  `PoVRegistry.acceptNetworkAdmin()`, `PoVRegistry.acceptApplication(<appId>)` — then rewrite
  `addresses.json` (`README.md` §1.1, "After the hand-over").
- **Not planned:** the current holder cancels at once — `EDSD.cancelDefaultAdminTransfer()` (same on
  each contract), `PoVRegistry.transferNetworkAdmin(<address(0)>)`,
  `PoVRegistry.transferApplication(<appId>, <address(0)>)` (a zero pending owner cannot accept).
  Then treat the Safe as compromised: `emergency-admin-safe.md`.

## Verify

Every pending value zero (or accepted: the new holder is the admin / owner); the alert clears.
After an accepted hand-over: `script/ops/run.sh --out /tmp/ops verify-deployment -- --after-handover --write-current /out/addresses.json`
has no finding, and its file replaces the stale address file (`README.md` §1.1). After a
cancellation: `script/ops/run.sh verify-deployment` reports no pending hand-over.

## Escalate

Unplanned → SEV-1, incident lead and all Safe signers immediately.

## Do NOT

Do not accept a hand-over you did not plan, and do not leave a planned one pending for days.
