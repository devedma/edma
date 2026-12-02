# Emergency: guardian key lost or stolen

**Severity:** SEV-1 if stolen (it can stop the protocol at will), SEV-2 if lost (no fast pause).
**Acts:** the admin Safe. **Drill:** `test/ops/03-key-compromise.drill.test.js` — "guardian key lost or stolen"

The deploy gives one key (`GUARDIAN_ADDRESS`) the registry's guardian seat and `PAUSER_ROLE` on
`EDSD`, `TradeSettlement`, `EnergyApplication`, `BurnReserve`. The guardian can pause; it cannot
unpause or move anything. A thief can therefore only deny service, but it can do so again and
again until the key is replaced.

## Procedure (one Safe batch)

1. `PoVRegistry.setGuardian(<newGuardian>)` (network admin).
2. On each of `EDSD`, `TradeSettlement`, `EnergyApplication`, `BurnReserve`:
   `<C>.revokeRole(<C>.PAUSER_ROLE(), <old>)` and `<C>.grantRole(<C>.PAUSER_ROLE(), <newGuardian>)` —
   concretely `EDSD.revokeRole(EDSD.PAUSER_ROLE(), <old>)`, `EDSD.grantRole(EDSD.PAUSER_ROLE(), <new>)`,
   `TradeSettlement.revokeRole(…)`, `TradeSettlement.grantRole(…)`, `EnergyApplication.revokeRole(…)`,
   `EnergyApplication.grantRole(…)`, `BurnReserve.revokeRole(…)`, `BurnReserve.grantRole(…)`.
3. In the same batch, unpause whatever the thief paused: `PoVGate.unpause()`, `EDSD.unpause()`, …
   (order in `emergency-pause.md`). Unpausing before step 1–2 only invites another pause.
4. On Ethereum (only once USDvf is open and L1EDSD exists), if the same person held the L1EDSD guardian key: the L1 Safe sends
   `L1EDSD.revokeRole(L1EDSD.PAUSER_ROLE(), <old>)` and `L1EDSD.grantRole(L1EDSD.PAUSER_ROLE(), <new>)`,
   then `L1EDSD.unpause()` if needed.
5. Update `accounts.guardian` and every `roles.<C>.PAUSER_ROLE` in the address file:
   `script/ops/run.sh --out /tmp/ops verify-deployment -- --guardian <new> --write-current /out/addresses.json`
   runs `verifyWiring` (it checks the guardian is not the admin and holds PAUSER_ROLE everywhere),
   checks `PoVRegistry.guardian()`, and reports any other `PAUSER_ROLE` holder (the old key) on
   the four contracts and L1EDSD (`--l1-guardian <new>` when that one was rotated too). By hand:
   `PoVRegistry.guardian()` and `<C>.hasRole(<C>.PAUSER_ROLE(), <old>)` false on all four.
   `script/ops/run.sh unpause-all -- --guardian <new> --decision INC-<n>` plans the unpause only
   once the rotation is on chain (precondition U3 refuses while the old key still holds
   `PAUSER_ROLE`): for the single batch of step 3 write the unpause calls by hand.

## Verify

The old key: `PoVGate.pause()` reverts `NotAuthorizedToPause`, the others
`AccessControlUnauthorizedAccount`. The new key pauses the gate (drill does, then the Safe
unpauses).

## While there is no guardian

Only the network admin can pause the gate (`PoVGate.pause()` accepts the network admin), and
no one else can pause USDvf, settlement, energy or the reserve — the Safe must first grant
`PAUSER_ROLE` to some key (it holds none itself; `verifyWiring` asserts "admin does not hold
PAUSER_ROLE"). Restore a guardian before anything else.

## Do NOT

- Do not make the Safe its own pauser: the separation of stopping and restarting is deliberate,
  and `verifyWiring` fails on it.
- Do not leave the old key with `PAUSER_ROLE` on any of the four contracts.
