# Emergency: stuck funds

**Severity:** SEV-2 (a holder's funds), SEV-3 (operational). **Drill:**
`test/ops/05-l1-and-stuck-funds.drill.test.js` — "stuck funds, supplier lost its key",
"stuck funds, a redemption that cannot be paid", "stuck funds, a buyback not closed in time",
"stuck funds, USDvf bridged out with a wrong remote token", "stuck funds, USDvf paused when a deposit from L1 lands"
(and `test/ops/02-pause-everything.drill.test.js` — "L1EDSD pause on Ethereum" for the L1 replay).

**§1 and §2 apply only after USDvf is opened.** At launch USDvf is closed (decision D-30,
`routine-participants.md`): the L2StandardBridge can never receive it (the bridge's pull reverts
`RecipientNotParticipant`), no L1EDSD exists and no USDvf can be bridged — neither with the right
nor with a wrong remote token. While closed, a failed bridge message can only be an EDM one (§2).
A USDvf payment that reverts `RecipientNotParticipant` is not stuck: nothing moved; admit the
recipient (after KYC) or pay a participant.

## 1. USDvf bridged out with a wrong remote token — PERMANENT

A holder called `L2StandardBridge.bridgeERC20(EDSD, <wrong L1 address>, …)` or
`L2StandardBridge.bridgeERC20To(…)` with anything other than the published L1EDSD. The L2 bridge
escrows the USDvf under the pair (EDSD, wrong address) — `L2StandardBridge.deposits(<EDSD>, <wrong>)`
— and releases it only on a message from the L1 bridge for that pair, which needs a burn of the
"wrong" token on L1. On L1 the withdrawal fails now and on every replay.

**No EDMA role can release it** (`EDSD.reclaimFor` acts on locks only; no admin can move
tokens). The only exception is when the wrong address is itself an OptimismMintable token on L1
whose remote is the EDSD contract: then the holder received that token on L1 and can bridge it back.
**Response:** off-chain. Confirm the case from the `ERC20BridgeInitiated` event; tell the holder
the funds are lost on-chain; whether EDMA compensates is a business decision (USDvf is a claim on
EDMA: a compensating payment does not change the on-chain escrow). Prevent it: publish one L1EDSD
address; integrators use `bridgeERC20To(EDSD, L1EDSD, …)` only. The same permanence applies to
bridging back to the EDSD contract or to the zero address.

## 2. A failed bridge message

The keeper alerts `bridge_message_failed`. Typical causes: L1EDSD paused when a withdrawal was
finalized; `EDSD` paused when a deposit landed on L2 (both only once USDvf is open and L1EDSD
exists; while closed, only EDM messages can fail). Nothing is lost: the message is recorded as
failed in the receiving messenger.
1. Remove the cause (unpause by the respective Safe: `L1EDSD.unpause()`, `EDSD.unpause()`).
2. Anyone replays with the original six arguments:
   `L1CrossDomainMessenger.relayMessage(…)` on Ethereum, `L2CrossDomainMessenger.relayMessage(…)`
   on L2. The relayer's stage 5 replays L2→L1 messages; for L1→L2 deposits build the call from the
   `SentMessage` event on L1.
3. For USDvf: verify `L1EDSD.totalSupply()` ≤ `L2StandardBridge.deposits(<EDSD>, <L1EDSD>)`, equal when
   nothing is in transit (keeper check `l1edsd_supply_exceeds_escrow`).
[Replay drilled on mock messengers only; on op-contracts v9 no message failed in the rehearsal.]

## 3. A buyback not closed in time

`BurnReserve.overdueBuybacks()` non-empty; every `BurnReserve.openBuyback` reverts
`BuybackOverdue(<id>)`. The operator resolves it, late is allowed (event flag `late`):
- bought the EDM: `BurnReserve.closeBuyback(<id>, <edmAmount ≥ BurnReserve.minEdmFor(edsdAmount)>, <purchaseRef>)`
  after approving the reserve for the EDM; below the bound it reverts `PriceAboveBound`;
- did not buy: return the USDvf, `BurnReserve.cancelBuyback(<id>, <reason>)` after approving the
  reserve for the whole `edsdAmount` (fails while `EDSD` is paused).
If the operator does not come back: `emergency-operator-compromise.md` (no write-off exists).

## 4. An order whose supplier lost its key

The locked USDvf sits in a wallet nobody controls. It cannot be moved to a new address on-chain.
1. Operator: `TradeSettlement.cancelOrder(<orderId>, <refundRef>)` (or `cancelMilestone` for the
   pending milestones only). The locked USDvf is **burned**; settled milestones stay settled.
2. Off-chain: the buyer is refunded, or the supplier is paid for delivered goods under a new
   order to the supplier's new address (create + fund again after the bank confirms).
3. USDvf already **released** to the lost wallet is free USDvf of that wallet: nobody can move it,
   and it cannot be clawed back. Off-chain settlement only.

## 5. A redemption that cannot be paid

Bank details wrong, KYC failed, sanctions: the redeemer rejects it and the escrowed USDvf returns
to the holder — `EDSD.rejectRedemption(<redemptionId>, "<reason>")`. Works while `EDSD` is paused.
Never `EDSD.settleRedemption` a redemption that was not paid (it burns the escrow).

## 6. USDvf stranded by a retired controller

`emergency-retired-controller.md`.
