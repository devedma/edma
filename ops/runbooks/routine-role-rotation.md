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
| L1EDSD guardian (once USDvf is open and L1EDSD exists) | L1 Safe: `L1EDSD.revokeRole(L1EDSD.PAUSER_ROLE(), <old>)`, `L1EDSD.grantRole(L1EDSD.PAUSER_ROLE(), <new>)` | — |
| keeper, relayer keys | no on-chain role: fund the new key, change the service's key file, drain the old one | `KeeperBalanceLow.md`, `OperationalAccountBalanceLow.md` |

Afterwards, always:
1. Grant first, then revoke, when the service must not stop (the order does not matter for safety:
   both happen in one Safe batch).
2. Verify the chain against the holders you intended and write the address file as the chain
   has it (from `edma-contracts/packages/contracts`):

   ```bash
   script/ops/run.sh --out /tmp/ops verify-deployment -- --operator <new> --write-current /out/addresses.json
   ```

   Name the new holder with the flag of the role: `--operator`, `--redeemer`, `--guardian`,
   `--treasury`, `--controller`, `--app-owner`, `--admin`, `--l1-admin`, `--l1-guardian` (or
   `--expected <expected-roles.json>`). The tool runs `verifyWiring` and lists every actual holder
   from the `RoleGranted` / `RoleRevoked` events: the old key still holding a role, on any of the
   contracts, is a finding (exit 1). This replaces the manual `hasRole` check of the old key on
   every contract. With no finding, commit `/tmp/ops/addresses.json` as
   `deployments/<network>/addresses.json`; `script/ops/run.sh verify-deployment` then has no
   finding without flags.
3. Keeper and relayer keys have no role: check the new key's balance with
   `script/ops/run.sh weekly-checks -- --key keeper-l2=0x<new>@l2:<min>` (item 8).
4. Never give the deployer a role again (`verifyWiring` and `verify-deployment` fail on it).
