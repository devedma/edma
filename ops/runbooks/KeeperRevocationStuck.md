# Alert: KeeperRevocationStuck

**Meaning:** a record revoked on L2 has not become effective on L1 within the network's withdrawal
path plus a margin: it still reads VALID in the mirror's stored status. **Severity:** SEV-2;
SEV-1 if an L1 consumer may release value against that record. **Who:** on-call.
**Fires when:** `edma_keeper_oldest_pending_revocation_age_seconds` is above
`edma:threshold:keeper_revocation_max_age_seconds` (default 630000 s = 7 d proof maturity +
1 h proposal interval + 6 h margin; keeper README), held for `for: 10m`; `severity: warning`.
On op-contracts v9 with type-5 games the path is max(proof maturity, finality delay) after the
proposal: 7 days with the standard values (`testnet/README.md` §6.4). Change the threshold if the
deployed delays differ (the keeper prints them at start, `l1.transport` in `/status`).

## Impact

L1 consumers that read `PoVMirror.isValid` may act on a revoked record.

## Check

1. Keeper `/status`: `oldestPendingRevocation`, the message's stage (`sent`, `proven`, …) and its
   `blocker`.
2. For the record: `PoVGate.getRecord(<recordId>).status` (2 = REVOKED),
   `PoVExporter.isStatusStale(<recordId>)` (true = never sent), `PoVMirror.storedStatusOf(<recordId>)`
   (1 = still VALID on L1), `PoVMirror.lastNonce(<recordId>)`. `script/ops/run.sh weekly-checks`
   makes these reads for every exported record: "not sent", or "sent but not delivered to L1"
   with the age of the last `StatusExported` (a warning for 8 days, `--delivery-grace-days`, then
   an error). For the records of one attestor key: `script/ops/run.sh records-by-attestor -- <key>`.
3. Causes, by blocker: no game covers the block → `ProposerBehind.md`; L1 paused →
   `emergency-l1-messenger-paused.md`; budget refusal → `KeeperBudgetRefusing.md`; proven against
   a blacklisted or retired game → the keeper re-proves (the wait starts again); message failed →
   replay.

## Act

Fix the blocker. If the status was never sent: `PoVExporter.exportStatus(<recordId>, 250000)` by
hand. Then let the keeper or the relayer (`script/relay/run.sh -- --all-pending --no-wait`) carry
it (`routine-export-and-mirror.md`). Tell the known L1 consumers of the record **now**, with the
record id; they should stop acting on it whatever the mirror says.

## Verify

`PoVMirror.storedStatusOf(<recordId>)` = 2; the alert clears; `script/ops/run.sh weekly-checks`
reports nothing "sent but not delivered" for the record.

## Escalate

An L1 escrow or integrator holds value against the record → SEV-1, incident lead and legal.

## Do NOT

Do not promise consumers a delivery time shorter than the withdrawal path (≈ 7 days with the
standard clocks; [local] only 12 s / 6 s clocks were observed). Read `storedStatusOf`, not
`statusOf`, to decide whether a revocation was delivered (`statusOf` also reads REVOKED for a
superseded record).
