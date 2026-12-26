# Alert: KeeperDegraded

**Meaning:** the keeper runs its passes but reports a problem in its health (`degraded`): a budget
rail refuses, a key balance is below its alarm level, the rollup's L1 contracts are paused, a
bridge message failed, the sweep found an inconsistent record, or a message is `lost`.
**Severity:** SEV-3; SEV-2 when revocations queue behind it. **Who:** on-call.
**Fires when:** `edma_keeper_status == 1` held for `for: 30m`; `severity: warning`. No threshold
of its own: the reasons are the keeper's (`problems` in `/status`). Silenced while `L1RpcDown`
fires and while a critical keeper alert fires.

## Impact

Depends on the reason; revocations may wait. Nothing is lost while the keeper keeps passing.

## Check

`curl -s http://127.0.0.1:9464/status` on the keeper host: `problems` lists every reason in words.
Then follow the reason:

| `problems` says | alert that also fires | page |
| --- | --- | --- |
| URGENT: N revocation(s) waiting …; held on L1 / L2 (urgent gas price cap, emergency ceiling, balance) | `KeeperUrgentHeld` (after 10 min) | `KeeperUrgentHeld.md` |
| URGENT spending … went beyond the ordinary daily limit | `KeeperUrgentOverBudget` | `KeeperUrgentOverBudget.md` |
| refusing to send on L1 / L2 (gas price above the ordinary cap, daily limit used up: deferrable work) | `KeeperBudgetRefusing` (after 1 h) | `KeeperBudgetRefusing.md` |
| balance below the alarm level | `KeeperBalanceLow` | `KeeperBalanceLow.md` |
| the L1 messenger is paused | — | `emergency-l1-messenger-paused.md` |
| a bridge withdrawal FAILED in the messenger (`bridge_message_failed`) | `KeeperBridgeAlert` | `KeeperBridgeAlert.md` |
| the sweep found a record REVOKED on L1 and not on L2 | — | must not happen: SEV-1, incident lead; compare `PoVGate.getRecord(<recordId>).status` and `PoVMirror.storedStatusOf(<recordId>)` |
| message(s) / burn report(s) finalized on L1 without having been executed | — | the keeper only reports this; incident lead (`emergency-stuck-funds.md` §2 for bridge messages) |

## Act

Fix the reason on its page. The keeper picks the change up on its next pass; there is nothing to
reset in the keeper itself.

## Verify

`/healthz` `status` `ok`, `problems` empty; `edma_keeper_status` 0.

## Escalate

Degraded for more than 4 hours with revocations pending → incident lead.

## Do NOT

Do not delete the state file to clear a problem: it clears nothing that is on chain (the keeper
re-reads everything from the deployment block), and the spend ledger behind the daily rail is lost.
