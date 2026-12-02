# Emergency: retiring a settlement contract (controller) — and `reclaimFor` when the rule was broken

**Severity:** SEV-4 when planned (migration to a new `TradeSettlement`), SEV-2 when the role was
revoked with locks open. **Acts:** the admin Safe (`EDSD` default admin, application owner), the
trade operator. **Drill:** `test/ops/04-controller-and-admin.drill.test.js` — "retired controller, rule followed"
and "retired controller, rule broken".

Nothing is upgradeable: a new settlement version is a new contract, and USDvf locks belong to
the controller that minted them (`EDSD.getLock(<controller>, <lockId>)`). Only that controller
can release or reclaim them while it holds `CONTROLLER_ROLE`.

## The migration rule

**A settlement contract keeps `CONTROLLER_ROLE` until `EDSD.lockedByController(<contract>)` is 0.**

1. Bring the new contract up (deployment is not covered here; it needs the Safe as admin and the
   same wiring the deploy script does: `PoVRegistry.setConsumer(<appId>, <new>, true)`,
   `EDSD.grantRole(EDSD.CONTROLLER_ROLE(), <new>)`, operator and pauser grants). Attestations
   name their consumer: attestors must sign new milestones **for the new contract's address**.
2. Operator: create new orders only on the new contract. Let open orders on the old one settle,
   or cancel them (`TradeSettlement.cancelOrder` on the old contract; refunds off-chain).
3. When `EDSD.lockedByController(<old>)` reads 0: Safe sends
   `EDSD.revokeRole(EDSD.CONTROLLER_ROLE(), <old>)` and
   `PoVRegistry.setConsumer(<appId>, <old>, false)`.
4. Update `roles.EDSD.CONTROLLER_ROLE` in the address file; `verifyWiring` checks that every
   locked USDvf belongs to a listed controller holding the role.

## When the role was revoked with locks open

The locks are stranded: the old contract can neither release nor reclaim, `settle` and
`cancelOrder` there revert in `EDSD`. Only the `EDSD` admin can reach them:

1. List the old contract's LOCKED locks: `LockedMint` events of `EDSD` filtered by
   `controller = <old>` (indexed), keep those whose `EDSD.getLock(<old>, <lockId>).state` is 1
   (LOCKED).
2. For each, Safe: `EDSD.reclaimFor(<old>, <lockId>, <refundRef>)`. The USDvf is burned; the
   refund to the buyer is paid off-chain under `refundRef`. **The first call retires the
   controller for good**: `EDSD.isRetiredController(<old>)` becomes true and
   `EDSD.grantRole(EDSD.CONTROLLER_ROLE(), <old>)` reverts `ControllerRetired` from then on.
3. Operator closes the orders on the old contract: `TradeSettlement.cancelOrder(<orderId>, <refundRef>)`
   or `TradeSettlement.cancelMilestone(…)` — `EDSD` already reports the locks RECLAIMED, nothing is
   burned twice; `settle` of such a milestone returns `FAIL_PENDING_FUNDS` / `E_LOCK_RECLAIMED`
   without asking the gate.
4. Verify `EDSD.lockedByController(<old>)` = 0, `EDSD.totalLocked()` = sum over listed controllers.

**Alternative if no lock has been reclaimed yet:** grant the role back
(`EDSD.grantRole(EDSD.CONTROLLER_ROLE(), <old>)`) and follow the migration rule. Not possible
once any `reclaimFor` was made.

## Do NOT

- Do not revoke `CONTROLLER_ROLE` from a contract with open locks (the weekly check and
  `verifyWiring` flag it; drill asserts the `CONTROLLER_ROLE` check fails).
- Do not use `EDSD.reclaimFor` on a controller you intend to reuse.
