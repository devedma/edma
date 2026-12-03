# Emergency: suspected attestor key compromise

**Severity:** SEV-1. **Acts:** the admin Safe in two capacities — network admin of `PoVRegistry`
and owner of the affected application(s) — plus anyone (keeper) for the export.
**Drill:** `test/ops/01-attestor-compromise.drill.test.js` — "attestor compromise: suspend network-wide"
(and the three tests after it in the same file).

## What a stolen attestor key can do

With the key, an attacker can sign claims that the gate accepts as long as the key is ACTIVE in
the application, not suspended network-wide and — for a shared ("global") fact type — approved
by the network for it. Every trade milestone uses a global schema (`TradeSettlement` refuses
local schemas), so a stolen trade key can release a milestone's USDvf **if** it covers every role
the milestone's schema requires (one key holds one role; a two-role schema needs two
organisations). A meter-operator key can mint ETT for its devices up to their maximum power from
`validFrom` on. A registry key can bind serials and, with a verifier key, issue GRO certificates.

## The rule

**Revoke and replace. Never lift.** Inside an application a suspended key can never be made
ACTIVE again (`ReinstatementNotAllowed`), so application-level suspension is one-way. A
network-wide suspension *can* be lifted, but the gate compares the signer's own `issuedAt`, so a
signature made during the suspension and post-dated beyond the lift is honoured after the lift
(drill: "attestor compromise, what NOT to do"). The same holds for a restored network approval.

## Procedure

The tool (from `edma-contracts/packages/contracts`) finds the key's records and builds steps 1, 2,
3, 5 and 7 as one plan; steps 4, 6 and 8 stay decisions and calls of their own.

```bash
# the key's state (per application, network suspension, network approvals) and every record it signed
script/ops/run.sh records-by-attestor -- <key>
# the response plan for the records you decided to revoke, as Safe Transaction Builder JSON
script/ops/run.sh --out /tmp/ops records-by-attestor -- <key> --revoke-plan --incident INC-<n> \
  --records <recordId>,<recordId> --safe-batch /out/INC-<n>.json
```

The plan contains, in this order, and skips what is already done: `PoVRegistry.setNetworkSuspended`
(step 1, network admin), `PoVRegistry.setAttestorStatus(…, 3, "INC-<n>")` per application that
admitted the key (step 2, its owner), `PoVRegistry.setFactTypeAttestor(…, false)` per network
approval (step 3, network admin), `PoVGate.revoke` per VALID record (step 5, owner of its
application), then `PoVExporter.exportStatus(<recordId>, MIN_STATUS_GAS_LIMIT)` per exported record,
after the revocations in the same Safe batch (step 7). One file per (chain, sender): with the
Safe as network admin and owner of both applications it is one batch. **Always give
`--records`**: without it the plan revokes every VALID record of the key. Without `--safe-batch`
it is a dry run that prints every call and simulates it from its sender. Narrow the scan with
`--app trade|energy|<appId>`, `--from-block`, `--to-block`.

By hand, step by step (the fallback, and what the plan does):

1. **Stop the key everywhere, now** (network admin = Safe):
   `PoVRegistry.setNetworkSuspended(<key>, true, "INC-<n> suspected key compromise")`.
   Takes effect in the next block for every application. If the Safe cannot gather signatures
   fast enough and money is at stake, the guardian pauses the gate meanwhile:
   `PoVGate.pause()` (stops **all** verification; `emergency-pause.md`).
2. **Revoke it in every application that admitted it** (application owner = Safe):
   `PoVRegistry.setAttestorStatus(<appId>, <key>, 3 /* REVOKED */, "INC-<n>")`. Final.
   Find the applications from the registry's `AttestorAdmitted` events for the key.
3. **Withdraw its network approval** for every shared fact type (network admin):
   `PoVRegistry.setFactTypeAttestor(<factType>, <key>, false)`.
4. **Find the records it produced.** `script/ops/run.sh records-by-attestor -- <key>` (add
   `--json` for the incident log) lists every record the key signed, in any role, with
   application, status, consumer, subject, co-attestors, whether it was exported and the mirror's
   stored status. By hand: read `PoVGate` `ClaimPassed` events of the application (indexed by
   `appId`) since the key's admission, and for each record `PoVGate.getRecordAttestors(<recordId>)`.
   Keep the list in the incident log.
5. **Decide record by record and revoke the bad ones** (application owner, or the network admin
   for any application): `PoVGate.revoke(<recordId>, "INC-<n> …")`. Works while the gate is
   paused. Revoking a genuine record is harmful: its fact stays spent **for ever** (the One-Claim
   key is not freed, a re-attestation gets `FAIL_DUPLICATE`; drill: "a revoked record's fact can
   never be verified again"). Revoke only what you believe is false.
6. **Hold the money that has not moved yet.** A revocation does **not** reach
   `TradeSettlement` (decision D-31; the contracts are deliberately not coupled): the tranche of
   a milestone settled on a revoked record stays paid, and the **other, open milestones of the
   same order stay settleable** by anyone who brings a PASS for them. List them with
   `script/ops/run.sh revoked-settlements` (every open milestone, not frozen, of an order with a
   settled milestone on a REVOKED record is a finding; `weekly-checks` repeats it, item 6b).
   Decide per order and freeze what must wait: operator
   `TradeSettlement.setFrozen(<orderId>, <milestoneId>, true, "INC-<n>")`, or all of them at once
   with `script/ops/run.sh --out /tmp/ops revoked-settlements -- --freeze-plan --incident INC-<n> --safe-batch /out/freeze.json`.
   Also freeze funded orders whose pending milestones the key could still touch. Cancel
   (`TradeSettlement.cancelMilestone` / `TradeSettlement.cancelOrder`) only after a refund decision.
   Unfreeze after step 8.
7. **Carry the revocations to Ethereum.** Anyone may call
   `PoVExporter.exportStatus(<recordId>, <minGasLimit ≥ PoVExporter.MIN_STATUS_GAS_LIMIT()>)` for
   every revoked record that was exported (`PoVExporter.isStatusStale(<recordId>)` is true). The
   keeper does this by itself within one poll; check its `/status`. The message then needs the
   L2→L1 path: **about 7 days** after the proposal that covers it with the standard clocks of
   op-contracts v9 (proof maturity 7 d, finality delay 3.5 d, in parallel) [local: measured with
   12 s / 6 s clocks; the 7-day figure is from the deployed values, not observed]. During that
   time the record reads VALID on L1 (drill asserts it). Tell L1 consumers of the mirror the
   record ids at once (communications).
8. **The organisation returns with a new key.** Application owner:
   `PoVRegistry.admitAttestor(<appId>, <newKey>, <same orgId>, [<roles>])`; network admin, for
   each shared fact type: `PoVRegistry.setFactTypeAttestor(<factType>, <newKey>, true)`. Nothing
   the new key signed before both calls counts. Unfreeze the milestones of step 6.

## Verify

`script/ops/run.sh records-by-attestor -- <key>` exits 0 once the key is REVOKED in every
application, suspended network-wide, approved for no fact type, no record of it is VALID, and
every revoked exported record's status was sent; a status sent but not yet delivered to L1 is a
warning (about 7 days; `--strict` makes it a finding). A record you decided to keep VALID stays
reported (exit 1): note the decision in the incident log. The reads it makes:

- `PoVRegistry.isAttestorActive(<appId>, <key>)` false in every application;
  `PoVRegistry.getAttestor(<appId>, <key>)` status 3; `PoVRegistry.isFactTypeAttestor(<factType>, <key>)` false.
- Every revoked record: `PoVGate.isValid` false; on L1, after delivery,
  `PoVMirror.storedStatusOf(<recordId>)` = 2 (REVOKED). Use `storedStatusOf`, not `statusOf`
  (the latter also reads REVOKED for superseded records).
- The new key settles a claim (the drill settles order B with it).

## What happens to what the key already produced

- **Settled milestones stay settled, the supplier keeps the released USDvf.** There is no on-chain
  clawback (decision); recovery is off-chain (contract with the supplier, legal).
- **Minted ETT and certificates stay.** Revoking the record does not burn them (spec §16). A
  certificate can be retired by its holder only.
- Fail and reversal counters of the attestor move (`recordReversal` on revocation); they are
  informational.

## Undo

- A network suspension can be lifted (`PoVRegistry.setNetworkSuspended(<key>, false, …)`), but
  **do not** for a key that may be compromised. An application REVOKED status cannot be undone.
- A revocation cannot be undone; the fact stays spent.

## Do NOT

- Do not lift the network suspension or restore the approval "because the key holder says it is
  safe again". Admit a new key.
- Do not revoke records wholesale without looking: every revocation burns a fact for good.
- Do not wait for L1: L1 consumers must be told directly.
