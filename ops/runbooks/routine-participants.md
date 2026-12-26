# Routine: USDvf participants (admit, remove) and opening transfers

**Acts:** the admin Safe (default admin of the `EDSD` contract) for every call on this page; the
operations team prepares the batch; KYC/compliance clears each address off-chain first; opening
transfers needs the **owner's** recorded decision. **Drill:** `test/ops/07-routine.drill.test.js` —
"routine admit a participant", "routine remove a participant", "routine admit a buyback desk",
"routine open transfers".

## What the closed loop is (decision D-30, 2 Dec 2026)

USDvf is internal-only at launch. The `EDSD` contract is deployed **closed**
(`EDSD.transfersOpen()` is false): any movement of USDvf — transfer, `transferFrom`, funding an
order (`TradeSettlement.fundOrder` mints locked USDvf to the supplier), the fees of a settlement,
a buyback (`BurnReserve.openBuyback` pays the desk), a pull by the bridge — reverts
`RecipientNotParticipant(<to>)` unless the **recipient** is a participant. Exempt: burns, the
redemption escrow (`EDSD.requestRedemption`) and the return of a rejected redemption. The
**sender is never checked**: a removed participant keeps its balance, its locks still release to
it, it can redeem and it can pay a participant.

Never a participant (`ParticipantNotAllowed`): the zero address, the `EDSD` contract itself and
the OP Stack predeploys `0x4200…0000`–`0x4200…07ff` — the L2StandardBridge (`0x4200…0010`) among
them, so **nothing can be bridged to Ethereum while closed**. No L1EDSD is deployed then: the
address file has `bridge.L1EDSD: null` and `bridge.edsd: null`, and every L1EDSD check of the
tools, the keeper and the relayer is skipped.

The deployment admits the two fee recipients — the treasury and `BurnReserve` — and records
them in `closedLoop.participants` of `deployments/<network>/addresses.json`, with
`closedLoop.transfersOpen`. Everyone else is admitted by the Safe as they are onboarded.

| who must be a participant while closed | why | when |
| --- | --- | --- |
| the treasury (`TradeSettlement.treasury()`) | half of every fee; `BurnReserve.sweepAfterCap` pays it | from deployment; **never remove** |
| `BurnReserve` (`TradeSettlement.burnReserve()`) | the other half of every fee; a cancelled buyback returns to it | from deployment; **never remove** |
| each supplier | `TradeSettlement.fundOrder` mints its locked USDvf | **before** its first order is funded (`routine-orders-and-redemptions.md`) |
| each buyback desk (the `to` of `BurnReserve.openBuyback`) | the buyback pays it | **before** the first buyback to it (`routine-buyback.md`) |
| any other holder that must receive USDvf (an EDMA wallet that covers a buyback, a holder paid by a supplier) | transfers | before the transfer |

Read the state at any time (reads only):

```bash
cd edma-contracts/packages/contracts
script/ops/run.sh participants                      # open or closed; treasury and BurnReserve; every participant; every ParticipantSet / TransfersOpened
script/ops/run.sh participants -- --json
```

`verify-deployment` and `weekly-checks` report the same state and fail when the treasury or the
BurnReserve is not a participant while closed (`routine-weekly-checks.md`, item 3b);
`script/ops/run.sh weekly-checks -- --participants-since <block>` lists the admissions, removals and
the opening since that block (since last week's run).

## Admit a participant

**Checks before** (the batch is not prepared until all hold; record them in the operations log):

1. KYC/onboarding is complete **off-chain** for the legal entity, and the address is the one its
   signed onboarding record names — read it back from the record, never from an e-mail or a chat.
2. The address is right: checksummed, on the right chain (EDMA L2), controlled by that entity (a
   test transfer is not possible while it is not a participant: confirm with the entity instead).
   If it is a contract (a Safe), it is the one in the record and it can hand USDvf on.
3. It is not a predeploy (`0x4200…0000`–`0x4200…07ff`), not zero, not the `EDSD` contract: the
   tool refuses those (exit 4), the contract reverts `ParticipantNotAllowed`.
4. `EDSD.isParticipant(<address>)` is false (an existing participant is skipped by the tool).

**The call** (admin Safe): `EDSD.admitParticipant(<address>)`, or for several at once
`EDSD.admitParticipants([<address>, …])` (all or nothing; idempotent). Prepare it with the tool,
which simulates it from the Safe and writes the Transaction Builder file:

```bash
script/ops/run.sh participants -- --admit 0x<supplier>                                   # dry run
script/ops/run.sh --out /tmp/ops participants -- --admit 0x<supplier>,0x<desk> --safe-batch /out/admit.json
```

Check the file before signing (`script/ops/README.md`, `txbuilder-check.js`), then the Safe
owners sign and execute it.

**Checks after:** `EDSD.isParticipant(<address>)` is true; the transaction emitted
`ParticipantSet(<address>, true)` (none when it already was one); `script/ops/run.sh participants`
lists it. Only then fund the supplier's order or open the buyback to the desk.

## Remove a participant

When an entity is offboarded, its KYC lapses, or an address is retired (a rotated desk, a
compromised wallet).

**Checks before:**

1. It is **not the treasury and not the BurnReserve**. While closed, removing either makes every
   `TradeSettlement.settle` that pays a fee revert `RecipientNotParticipant` (and
   `BurnReserve.sweepAfterCap` to a removed treasury fail). The tool refuses it (exit 4); `--force`
   exists only for the case where `TradeSettlement.setTreasury` already pointed the fees elsewhere
   and the new treasury is a participant.
2. Its open business: `EDSD.lockedOf(<address>)` and the open orders that name it as supplier;
   whether it is the desk of an open buyback (`BurnReserve.openBuybacks()`, `BurnReserve.getBuyback(<id>)`).
   The tool prints both as notes.

What removal does and does not do — tell the entity:

- it can no longer **receive** USDvf: no transfer to it, no new funding (`TradeSettlement.fundOrder`
  reverts), no buyback to it;
- its **locks still release** to it as milestones settle (a release moves USDvf within its own
  balance), so open orders complete normally; cancelled tranches are burned as usual;
- it can still **redeem** (`EDSD.requestRedemption` escrows into the `EDSD` contract) and pay
  participants; a rejected redemption returns to it.

**The call** (admin Safe): `EDSD.removeParticipant(<address>)` or `EDSD.removeParticipants([…])`
(idempotent).

```bash
script/ops/run.sh --out /tmp/ops participants -- --remove 0x<supplier> --safe-batch /out/remove.json
```

**Checks after:** `EDSD.isParticipant(<address>)` is false; `ParticipantSet(<address>, false)`
emitted; `script/ops/run.sh weekly-checks` has no `closed-loop` error.

## Open transfers (end the closed loop) — one-way

`EDSD.openTransfers()` (default admin) ends the closed loop **for good**: there is no function that
closes it again. From then on any address can receive USDvf, the participant list is no longer
read, and USDvf can be bridged to Ethereum. A second call reverts `TransfersAlreadyOpen`.

**Checks before:**

1. The **owner's decision** to open is recorded (a new decision after D-30, with its reference):
   legal and compliance have signed off on USDvf circulating outside the participants, and on an
   Ethereum token.
2. The L1 side is ready: the L1 Safe (`L1_EDSD_ADMIN_ADDRESS`) and the L1EDSD guardian
   (`L1_EDSD_GUARDIAN_ADDRESS`) exist; the L1 deployer key is funded (`script/bridge/README.md`).
3. Monitoring for the bridge is prepared (below) and integrators are told.

**The call** (admin Safe):

```bash
script/ops/run.sh --out /tmp/ops participants -- --open-transfers --decision <owner decision ref> --safe-batch /out/open.json
```

The tool refuses without `--decision` and once transfers are open, prints what the call means,
and simulates it from the Safe.

**Afterwards, in this order:**

1. Check `EDSD.transfersOpen()` is true and `TransfersOpened(<Safe>)` was emitted.
2. Deploy L1EDSD with `script/bridge/deploy-l1-edsd.js` (`script/bridge/README.md`); then the L1
   Safe grants the guardian `L1EDSD.grantRole(PAUSER_ROLE, <guardian>)` (`README.md` §1.2).
3. Rewrite the address file: `bridge.L1EDSD` and `bridge.edsd` from the deploy, and
   `closedLoop.transfersOpen: true` (`script/ops/run.sh --out /tmp/ops verify-deployment -- --write-current /out/addresses.json`
   records the latter); commit it.
4. Start the bridge monitoring: the chain exporter's L1EDSD address (alert
   `EdmaBridgeSupplyInvariantViolated`), the keeper's `EDMA_KEEPER_L1_EDSD` or the new file (alert
   `KeeperBridgeAlert`; restart the keeper), and the relayer's `edsd-bridge` source (it relays
   USDvf withdrawals as soon as `EDSD.transfersOpen()` is true). From now on the L1EDSD parts of
   `emergency-pause.md`, `emergency-stuck-funds.md` and `routine-weekly-checks.md` apply.
5. `script/ops/run.sh verify-deployment` and `script/ops/run.sh weekly-checks`: no finding (until
   L1EDSD is recorded they warn "names no L1EDSD").

## Do NOT

- Do not admit an address read from an e-mail, a chat or a screenshot: only from the signed
  onboarding record.
- Do not remove the treasury or the BurnReserve while closed — every settlement stops.
- Do not fund an order to a supplier, or open a buyback to a desk, before checking
  `EDSD.isParticipant(<address>)`: the transaction reverts and the operator's gas is lost.
- Do not call `EDSD.openTransfers()` to "unblock" a single payment: admit the recipient instead.
  Opening cannot be undone.
