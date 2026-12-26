# Emergency: the rollup's L1 contracts are paused (portal / messenger)

**Severity:** SEV-2 (SEV-1 if it coincides with a revocation that L1 consumers rely on).
**Acts:** nobody on EDMA's side can change it except the OP Guardian of the chain (for EDMA's own
chain that is EDMA's L1 Guardian, see `emergency-wrong-output-proposal.md`); the EDMA team
communicates. **Drill:** `test/ops/05-l1-and-stuck-funds.drill.test.js` — "L1 messenger paused"
and "failed message replay".

## How to tell

`OptimismPortal.paused()` or `L1CrossDomainMessenger.paused()` true (both read the
SuperchainConfig) [local: both read `false` on the rehearsal; true-state not observed]; the keeper
reports `l1.paused` and goes `degraded` (`KeeperDegraded.md`); the relayer's finalize reverts.

## Effects

| path | during the pause | after the unpause |
| --- | --- | --- |
| withdrawals (ETH, EDM back; USDvf → USDvf (bridged) only once USDvf is open, `routine-participants.md`) | cannot be proven or finalized | continue; a proof made before the pause stays valid unless its game was blacklisted or retired [docs] |
| PoV exports (`PoVExporter.exportRecord`) | sent on L2 (the exporter has no pause), not delivered | delivered by the relayer |
| **revocations** (`PoVExporter.exportStatus`) | **cannot reach the mirror**; a revoked record keeps reading VALID on L1 and **the mirror gives no sign of it** (drill) | delivered by the keeper |
| EDM burn reports (`L2EDM.reportBurned`) | not delivered; `L1EDMBurnLedger.burnedOnL2` lags | delivered |
| deposits L1 → L2 | depend on which identifier was paused; `L1StandardBridge` refuses while paused [docs] | — |
| EDMA L2 itself | unaffected: blocks, settlements, USDvf on L2 keep working | — |

## What to do

1. Confirm with the Guardian holder why it paused (if EDMA's own key did it, this is already an
   incident: `emergency-wrong-output-proposal.md`).
2. Keep the keeper running: it keeps exporting on L2 and resumes on L1 by itself; no gas is
   burned on reverts.
3. **Tell L1 consumers of the mirror** (escrows, integrators): list every record revoked on L2
   since the pause (or since the last delivered status: `PoVExporter.isStatusStale(<recordId>)`
   false but `PoVMirror.storedStatusOf(<recordId>)` still 1). They must not act on
   `PoVMirror.isValid` for those.
4. What an L1 consumer should do, always (also documented in the keeper README): read
   `paused()` on the address `PoVMirror.MESSENGER()` returns and refuse to act while it is true;
   wait its own release delay after `PoVMirror.receivedAt(<recordId>)` (pattern:
   `src/export/examples/PoVGatedEscrowExample.sol`).
5. After the unpause: run `script/relay/relay.js --all-pending` once (exports), check the keeper
   delivered every revocation (`KeeperRevocationStuck.md`), and replay any message that
   **failed** (as opposed to "not yet finalized"):
   `L1CrossDomainMessenger.relayMessage(…)` with the original six arguments — the relayer's stage 5
   does it. The drill shows a failed attestor-list message replayed after its record arrived.

## Do NOT

- Do not tell consumers "the mirror is current": it is never real-time, and during a pause it is
  silently behind.
