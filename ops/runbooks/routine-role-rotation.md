# Routine: rotating a role

**Acts:** the admin Safe. **Drill:** `test/ops/03-key-compromise.drill.test.js` — "operator compromise: what the stolen key can do"
(operator), "redeemer compromise", "guardian key lost or stolen"; `test/ops/04-controller-and-admin.drill.test.js` —
"admin Safe rotation" (admin).

A planned rotation is the emergency procedure without the incident. Grants take effect at once.

| role | calls (Safe batch) | page |
| --- | --- | --- |
| operator | `TradeSettlement`, `EnergyApplication`, `BurnReserve`: `revokeRole(OPERATOR_ROLE, old)` + `grantRole(OPERATOR_ROLE, new)` on each — e.g. `TradeSettlement.grantRole(TradeSettlement.OPERATOR_ROLE(), <new>)` | `emergency-operator-compromise.md` |
| redeemer | `EDSD.revokeRole(EDSD.REDEEMER_ROLE(), <old>)`, `EDSD.grantRole(EDSD.REDEEMER_ROLE(), <new>)` | same |
| guardian | `PoVRegistry.setGuardian(<new>)` + PAUSER_ROLE on the four contracts | `emergency-guardian-key.md` |
| admin (Safe) | eight hand-overs | `emergency-admin-safe.md` |
| application owner only | `PoVRegistry.transferApplication(<appId>, <new>)`, then `PoVRegistry.acceptApplication(<appId>)` by the new owner | — |
| L1EDSD guardian | L1 Safe: `L1EDSD.revokeRole(L1EDSD.PAUSER_ROLE(), <old>)`, `L1EDSD.grantRole(L1EDSD.PAUSER_ROLE(), <new>)` | — |
| keeper, relayer keys | no on-chain role: fund the new key, change the service's key file, drain the old one | `KeeperBalanceLow.md`, `OperationalAccountBalanceLow.md` |

Afterwards, always:
1. Grant first, then revoke, when the service must not stop (the order does not matter for safety:
   both happen in one Safe batch).
2. Update `addresses.json` (`accounts.*`, `roles.*`) and run `verifyWiring` — no failure.
3. Check the old key explicitly with `hasRole` on every contract (`verifyWiring` does not detect an
   extra holder).
4. Never give the deployer a role again (`verifyWiring` fails on it).
