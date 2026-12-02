# Emergency: admin Safe signer lost or compromised; the deployer key after launch

**Severity:** SEV-1 if the Safe threshold may be reached by an attacker; SEV-2 if signers are
lost but the threshold is still reachable. **Acts:** the remaining Safe signers.
**Drill:** `test/ops/04-controller-and-admin.drill.test.js` — "admin Safe rotation (signer lost or compromised)"
, "admin Safe compromised beyond its threshold", "deployer key after launch".

## One signer lost or compromised, threshold still safe

Replace the signer inside the Safe (Safe owner management: swap the owner, keep or raise the
threshold). This is a Safe transaction, not an EDMA call; no EDMA contract changes. Do it before
anything else. [The Safe interface on chain 7410 is not verified — `testnet/README.md` §6.3.]

## The Safe itself must be replaced (threshold at risk, or a Safe of the wrong shape)

Move every EDMA admin power to a new Safe. Eight hand-overs, started by the **old** Safe in one
batch:

1. `EDSD.beginDefaultAdminTransfer(<newSafe>)`, `FeeRouter.beginDefaultAdminTransfer(<newSafe>)`,
   `TradeSettlement.beginDefaultAdminTransfer(<newSafe>)`, `BurnReserve.beginDefaultAdminTransfer(<newSafe>)`,
   `EnergyApplication.beginDefaultAdminTransfer(<newSafe>)` — these wait `defaultAdminDelay()`
   (read `EDSD.pendingDefaultAdmin()`: the second value is the earliest acceptance time).
2. `PoVRegistry.transferNetworkAdmin(<newSafe>)`, `PoVRegistry.transferApplication(<tradeAppId>, <newSafe>)`,
   `PoVRegistry.transferApplication(<energyAppId>, <newSafe>)` — **no delay**.
3. The new Safe accepts: `PoVRegistry.acceptNetworkAdmin()`, `PoVRegistry.acceptApplication(<appId>)`
   (twice) at once; after the delay `<C>.acceptDefaultAdminTransfer()` on the five contracts.
   Before the delay the accept reverts `AccessControlEnforcedDefaultAdminDelay` (drill).
4. On Ethereum, the same for `L1EDSD` by the L1 Safe (`L1EDSD.beginDefaultAdminTransfer`,
   `L1EDSD.acceptDefaultAdminTransfer`), and the OP Stack owners (ProxyAdmin, SystemConfig) by
   their own procedures [docs; not rehearsed].
5. Rewrite the address file (`accounts.admin`, `accounts.applicationOwner`, every
   `DEFAULT_ADMIN_ROLE`) and run `verifyWiring`: no failure, no pending hand-over.

Verify: `<C>.defaultAdmin()` is the new Safe on all five; `PoVRegistry.networkAdmin()` and
`PoVRegistry.applicationOwner(<appId>)` too; the old Safe's `grantRole` reverts.

## If an attacker may hold the old Safe

The contracts cannot settle the race:
- the holder of the current admin can `EDSD.cancelDefaultAdminTransfer()` (and the same on the
  others) at any time before the acceptance (drill), and can re-point the network admin and the
  applications instantly (no delay on those);
- every role grant takes effect at once: it can grant itself `EDSD.CONTROLLER_ROLE` and mint;
- it can admit any wallet as a USDvf participant and call the one-way `EDSD.openTransfers()`
  (decision D-30, `routine-participants.md`): watch `ParticipantSet` and `TransfersOpened` of the
  `EDSD` contract (`script/ops/run.sh weekly-checks -- --participants-since <block>`); an
  opening cannot be undone, and with no L1EDSD deployed nothing can leave for Ethereum anyway.

What still helps:
- **Guardian pause** (`emergency-pause.md`): `EDSD` paused means nothing minted can move or be
  bridged. Only the admin can unpause — so a compromised admin can also unpause; the pause buys
  minutes, not safety.
- Pause L1EDSD on Ethereum (separate L1 Safe and guardian) so nothing minted on L2 can surface on
  L1 — once USDvf is open and L1EDSD exists; while closed there is no L1EDSD.
- Communicate: tell exchanges and integrators to stop accepting USDvf on EDMA L2 and USDvf (bridged) on Ethereum.
- If control is lost for good, the only remedy is a **new deployment** and an off-chain
  migration of balances (no contract is upgradeable). This is outside these runbooks.

## The deployer key after launch

It must hold nothing. Check (all must be false / not the deployer):

- `EDSD.hasRole(<role>, <deployer>)` for `DEFAULT_ADMIN_ROLE`, `CONTROLLER_ROLE`, `REDEEMER_ROLE`,
  `PAUSER_ROLE`; `TradeSettlement.hasRole`, `BurnReserve.hasRole`, `EnergyApplication.hasRole` for
  `DEFAULT_ADMIN_ROLE`, `OPERATOR_ROLE`, `PAUSER_ROLE`; `FeeRouter.hasRole(DEFAULT_ADMIN_ROLE, <deployer>)`;
- `PoVRegistry.networkAdmin()`, `PoVRegistry.pendingNetworkAdmin()`,
  `PoVRegistry.applicationOwner(<appId>)`, `PoVRegistry.guardian()`;
- `<C>.pendingDefaultAdmin()` names the Safe or nobody.

`verifyWiring` performs exactly these (labels "the deployer does not hold …", "the deployer is
not …"; the drill counts them). Its only remaining entries are `EnergyLedger.admin()` and
`EnergyCertificate.admin()`: immutable, and their single power (`setApplication`) is used up.
Keep the deployer key offline; it can be destroyed after the hand-over is accepted. On L1 the
deployer of `PoVMirror` and `L1EDMBurnLedger` holds nothing either (`L1EDMBurnLedger.setL2Token`
is one-shot).

## Do NOT

- Do not start a hand-over to an address that is not a Safe you control on **that** chain (L2
  Safe for L2 contracts, L1 Safe for L1EDSD).
- Do not let the delay lapse unnoticed: a started hand-over can be accepted by the pending admin
  at any time after it; cancel stale ones (`<C>.cancelDefaultAdminTransfer()`).
