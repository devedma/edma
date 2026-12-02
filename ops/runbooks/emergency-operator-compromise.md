# Emergency: operator, buyback-operator or redeemer key compromised

**Severity:** SEV-1. **Acts:** the admin Safe (default admin of each contract); the new operator
cleans up. **Drill:** `test/ops/03-key-compromise.drill.test.js` — "operator compromise: what the stolen key can do"
, "buyback operator compromise", "redeemer compromise".

The deploy gives **one** operator key `OPERATOR_ROLE` on three contracts: `TradeSettlement`,
`EnergyApplication`, `BurnReserve`. A rotation must cover all three.

## Blast radius (from the contracts' limits)

**Trade operator** (`TradeSettlement`):
- `TradeSettlement.createOrder` + `TradeSettlement.fundOrder` mint **locked** USDvf to any
  supplier it names that is a USDvf participant (while USDvf is closed, decision D-30, funding a
  wallet that is not a participant reverts `RecipientNotParticipant`; the thief needs an admitted
  wallet): up to 2^160 − 1 base units per order, any number of orders — funding is the
  operator's statement that money arrived and nothing checks it. Locked USDvf cannot be
  transferred, bridged or redeemed (`InsufficientFreeBalance`), and is released only by
  `TradeSettlement.settle` with attestations of network-approved keys covering every role of the
  milestone's global schema. So the stolen key **alone** creates no spendable USDvf; with
  colluding or stolen attestor keys it can (then see `emergency-attestor-compromise.md`).
  Inflated `EDSD.totalSupply()` and `EDSD.totalLocked()` must be reconciled with the bank
  (`routine-weekly-checks.md`, "When a supply identity of items 4–6 does not hold").
- `TradeSettlement.cancelOrder` / `TradeSettlement.cancelMilestone` on genuine orders: burns the
  suppliers' locked USDvf (denial of service; the buyer's money is still in EDMA's bank, refunds
  off-chain). `TradeSettlement.setFrozen` blocks settlements.
- It cannot release a tranche, take back released USDvf, or touch another controller's locks.

**Energy operator** (`EnergyApplication`): registers devices for any producer with any power and
a `validFrom` in the past (not bounded: accepted limit), retires devices (final), re-rates them.
It mints nothing by itself: ETT needs a meter attestor's signature.

**Buyback operator** (`BurnReserve`): can take USDvf out with `BurnReserve.openBuyback` —
at most `BurnReserve.maxBuybackAmount()` per buyback, `BurnReserve.periodCap()` per
`BurnReserve.periodLength()`, never more than the reserve holds, and never while any buyback is
overdue, and — while USDvf is closed — only to a desk that is a participant (the admitted buyback
desks: `routine-participants.md`). Worst case: **one period cap** kept by never coming back (default deploy: 10,000 USDvf
per 30 days), after which the overdue buyback shuts the reserve. It can also burn a period's cap
at no cost by opening and cancelling (accepted limit L-3).

**Redeemer** (`EDSD`): `EDSD.settleRedemption` burns escrowed USDvf of a pending redemption
without the payout having been made; blast radius = `EDSD.pendingRedemptions()`. It cannot touch
free balances.

## Procedure

1. **Contain (guardian, at once, if damage is running):** `TradeSettlement.pause()` stops
   create/fund/settle (cancel and freeze stay open — the thief can still cancel: rotate fast);
   `BurnReserve.pause()` stops new buybacks; `EnergyApplication.pause()` stops minting.
   For a redeemer: nothing to pause that would not also stop holders; rotate immediately.
2. **Rotate the operator (one Safe batch, six calls):**
   - `TradeSettlement.revokeRole(TradeSettlement.OPERATOR_ROLE(), <old>)` and
     `TradeSettlement.grantRole(TradeSettlement.OPERATOR_ROLE(), <new>)`
   - `EnergyApplication.revokeRole(EnergyApplication.OPERATOR_ROLE(), <old>)` and
     `EnergyApplication.grantRole(EnergyApplication.OPERATOR_ROLE(), <new>)`
   - `BurnReserve.revokeRole(BurnReserve.OPERATOR_ROLE(), <old>)` and
     `BurnReserve.grantRole(BurnReserve.OPERATOR_ROLE(), <new>)`
   **Redeemer:** `EDSD.revokeRole(EDSD.REDEEMER_ROLE(), <old>)`, `EDSD.grantRole(EDSD.REDEEMER_ROLE(), <new>)`.
   **Participants** (same batch, while USDvf is closed): remove the old operator's buyback desk if
   the thief may control it, and any wallet the thief used as a supplier or desk
   (`EDSD.removeParticipants([…])`); admit the new operator's desk (`EDSD.admitParticipant(<new desk>)`).
   `script/ops/run.sh --out /tmp/ops participants -- --remove 0x<old desk> --admit 0x<new desk> --safe-batch /out/participants.json`
   builds it (`routine-participants.md`). A removed wallet keeps what it holds and its locks still
   release: cancel its fake orders in step 3.
3. **Clean up (new operator):**
   - list the orders the old key created/funded after the suspected time (`OrderCreated`,
     `OrderFunded` events) and compare with the bank; cancel every fake one:
     `TradeSettlement.cancelOrder(<orderId>, <refundRef "INC-<n> no funds received">)` — the USDvf
     is burned, supply returns to what the bank backs;
   - unfreeze genuine milestones the thief froze: `TradeSettlement.setFrozen(…, false, …)`;
   - genuine orders the thief cancelled cannot be revived: create and fund a new order (the
     supplier's lock was burned) — the buyer's money never left the bank;
   - devices the thief registered: `EnergyApplication.retireDevice(<deviceId>, <validFrom>)`
     (empty interval) — retirement is final, so check first that the device is not genuine;
   - an open buyback to the thief's wallet: see below.
   **Redeemer:** compare every `RedemptionSettled` since the suspected time with the payout
   records; a settled redemption that was not paid out is owed to the holder off-chain. The new
   redeemer handles the pending ones (`EDSD.settleRedemption` after paying, or
   `EDSD.rejectRedemption`).
4. **Unpause** what step 1 paused (Safe), money last (`emergency-pause.md`).
5. **Update the address file** (`accounts.operator` / `accounts.redeemer` and the `roles`
   entries) and check that the old key holds nothing:
   `script/ops/run.sh --out /tmp/ops verify-deployment -- --operator <new> --write-current /out/addresses.json`
   (`--redeemer <new>` for the redeemer) runs `verifyWiring` and reports every holder of
   `OPERATOR_ROLE` / `REDEEMER_ROLE` that is not the new key, from the role events, on all three
   contracts (or `EDSD`); exit 0 = done, and the written file is the new address file. By hand:
   `TradeSettlement.hasRole(TradeSettlement.OPERATOR_ROLE(), <old>)` false, and the same on the
   other two (or on `EDSD` for the redeemer); `verifyWiring` alone does not catch a forgotten grant.

## An open buyback that will not come back

After the rotation only the **new** operator can resolve it, and both ways cost EDMA:
`BurnReserve.cancelBuyback(<id>, <reason>)` pulls the buyback's whole `edsdAmount` from the
caller (approve the reserve first; EDMA supplies the USDvf), or `BurnReserve.closeBuyback(<id>, <edm ≥ BurnReserve.minEdmFor(edsdAmount)>, <ref>)`
burns EDM EDMA bought. Until then, once `dueAt` passes, every `BurnReserve.openBuyback` reverts
`BuybackOverdue`. There is no write-off (accepted limit). The period cap keeps counting the
stolen buyback until it is `periodLength` old (drill asserts it).

## Undo

Role changes are undone by the opposite grant/revoke. Cancelled orders, burned locks and
retired devices cannot be undone.

## Do NOT

- Do not rotate only `TradeSettlement`: the same key is operator of the reserve and the energy
  application.
- Do not grant the new operator role to the redeemer, the guardian or the deployer (the deploy
  rules and `verifyWiring` refuse the deployer).
