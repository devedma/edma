# Alert: EdmaBridgeSupplyInvariantViolated

**Meaning:** `L1EDSD.totalSupply()` on Ethereum is above the USDvf that the L2 StandardBridge
holds for it, `L2StandardBridge.deposits(<EDSD>, <L1EDSD>)`: USDvf (bridged) exists on Ethereum without
backing on EDMA L2. **Severity:** SEV-1. **Who:** on-call pauses; incident lead decides.
**Fires when:** `edma_invariant_ok{invariant="l1edsd_supply_le_escrow"} == 0` (chain exporter,
both values read every pass), at once (`for: 0m`); `severity: critical`. No threshold: any
excess counts. The keeper checks the same identity (`KeeperBridgeAlert.md`, kind
`l1edsd_supply_exceeds_escrow`).
**Drill:** `test/ops/02-pause-everything.drill.test.js` — "L1EDSD pause on Ethereum" (the pause and
the replay afterwards).

**Only after USDvf is opened.** At launch USDvf is closed (decision D-30,
`routine-participants.md`): nothing can be bridged, no L1EDSD exists (`bridge.L1EDSD` null in the
address file) and the identity has nothing to compare; the chain exporter is given an L1EDSD
address only after `EDSD.openTransfers()` and the L1EDSD deployment. If this alert fires while
`EDSD.transfersOpen()` is false, the exporter reads a wrong address: treat it as
`EdmaContractReadFailing.md` and check the exporter's configuration — and check
`TransfersOpened` events of the `EDSD` contract in case the loop was opened without the procedure
(`emergency-admin-safe.md`).

## Impact

Holders of USDvf on Ethereum (`L1EDSD`) could bridge back more USDvf than the L2 bridge holds: the last ones would find
nothing. Exchanges and integrators that accept L1EDSD are exposed.

## Check

1. Read both numbers again at the latest block with `cast call` (Foundry container of
   `README.md`): `L1EDSD.totalSupply()` on L1, `L2StandardBridge.deposits(<EDSD>, <L1EDSD>)` on L2.
   Rule out a wrong address in the exporter's deployment file (`EdmaContractReadFailing`) or an L2
   node that is behind (`L2RpcDown`, the exporter's L2 URL). `script/ops/run.sh weekly-checks`
   reads both from the repository's address file with its own RPCs and reports the excess as a
   `bridge:` finding.
2. In-flight operations cannot explain an excess: a withdrawal raises the escrow on L2 days before
   L1EDSD is minted, and a deposit burns L1EDSD before the escrow is released on L2. Escrow
   **above** supply is normal; supply above escrow is not.
3. The L1 events since the last good reading: L1EDSD `Transfer` from the zero address (mints) and
   the L1StandardBridge's `ERC20BridgeFinalized` for L1EDSD — does every mint match a withdrawal
   initiated on L2 (`ERC20BridgeInitiated`)?

## Act

1. **Pause the token on Ethereum** (L1 guardian): `L1EDSD.pause()`; consider `EDSD.pause()` on L2
   (guardian) so that no new withdrawals start. `emergency-pause.md`.
2. A mint without a matching L2 withdrawal means a forged withdrawal: the rollup's L1 bridge or
   proof system → `emergency-wrong-output-proposal.md`. Tell exchanges to stop accepting L1EDSD.
3. Unpause only after the identity holds again and the incident lead agrees.

## Verify

`L1EDSD.totalSupply()` ≤ `L2StandardBridge.deposits(<EDSD>, <L1EDSD>)`; `edma_invariant_ok` 1;
the keeper's `bridge.alerts` empty; `script/ops/run.sh weekly-checks` has no `bridge:` finding.
`script/ops/run.sh unpause-all` refuses to plan `L1EDSD.unpause()` while the identity fails
(precondition U5, `emergency-pause.md`).

## Escalate

Always: incident lead, L1 and L2 Safe signers, legal (USDvf is a claim on EDMA), communications.

## Do NOT

Do not "fix" the numbers by minting or burning to match: find the cause first.
