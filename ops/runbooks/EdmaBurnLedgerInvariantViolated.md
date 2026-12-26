# Alert: EdmaBurnLedgerInvariantViolated

**Meaning:** the burn ledger on Ethereum reports more EDM burned than L2 has burned:
`L1EDMBurnLedger.burnedOnL2()` is above `L2EDM.totalBurned()`. The ledger feeds
`L1EDMBurnLedger.effectiveTotalSupply()`, which integrators read as EDM's supply. **Severity:**
SEV-1 (public supply figure wrong). **Who:** on-call; incident lead decides.
**Fires when:** `edma_invariant_ok{invariant="burn_ledger_le_l2_burned"} == 0` (chain exporter),
at once (`for: 0m`); `severity: critical`. No threshold: any excess counts.

## Impact

`effectiveTotalSupply` understates EDM supply. The ledger only takes a value from the L2 messenger
on behalf of its bound `L2EDM` and never above what the L1 bridge holds (`BurnedExceedsEscrow`);
`L2EDM.totalBurned` only grows. A real excess therefore means either a forged L2→L1 message (the
proof system) or a ledger bound to another L2 token than the one being compared.

## Check

1. Read both at the latest block with `cast call`: `L1EDMBurnLedger.burnedOnL2()` on L1,
   `L2EDM.totalBurned()` on L2. A lagging or wrong L2 node, or wrong addresses in the exporter's
   deployment file (`bridge-addresses.json`), produce a false alarm: compare against a second L2
   endpoint and against `addresses.json` → `bridge`. `script/ops/run.sh weekly-checks` reads both
   from the repository's address file with its own RPCs (`burn ledger:` lines).
2. `L1EDMBurnLedger.l2Token()` equals the L2EDM address of the deployment?
3. The ledger's `BurnedOnL2Updated` events: which value, when; the matching `BurnReported` on L2
   (`L2EDM.reportBurned` emits it with the total) — is there one with that total?

## Act

- False alarm (node or address): fix the exporter's input (`EdmaContractReadFailing.md`,
  `L2RpcDown.md`).
- A value without a matching `BurnReported` on L2: a forged withdrawal → `emergency-wrong-output-proposal.md`;
  tell integrators to use the L1 EDM token's total supply minus `L2EDM.totalBurned()` meanwhile
  (`script/bridge/README.md` §7).
- The ledger cannot be corrected downwards by anyone (it keeps the highest value); record the
  incident and the correct figure publicly.

## Verify

`L1EDMBurnLedger.burnedOnL2()` ≤ `L2EDM.totalBurned()`; `edma_invariant_ok` 1;
`script/ops/run.sh weekly-checks` reports no "the ledger overstates" error.

## Escalate

Always: incident lead, L1 Safe signers (OP Stack Guardian), communications.

## Do NOT

Do not burn EDM on L2 to "catch up" with the ledger; do not report a burn total by hand to cover
the difference.
