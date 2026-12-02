# Alert: KeeperBridgeAlert

**Meaning:** the keeper's read-only bridge check reports a problem with USDvf or EDM across the
rollup's StandardBridge. The label `kind` says which. **Severity:** SEV-1 for
`l1edsd_supply_exceeds_escrow`; SEV-2 for `bridge_message_failed`. **Who:** on-call; incident lead
for SEV-1.
**Fires when:** `edma_keeper_bridge_alerts > 0` (by `kind`), at once (`for: 0m`);
`severity: critical`. Requires `EDMA_KEEPER_BRIDGE_CHECKS` (on by default when the keeper knows
the bridge addresses). No threshold: any alert counts.

While USDvf is closed (decision D-30, `routine-participants.md`) no USDvf can be bridged and no
L1EDSD exists (`bridge.L1EDSD` null): `l1edsd_supply_exceeds_escrow` cannot fire (the keeper makes
no supply check without an L1EDSD address) and `bridge_message_failed` can only concern an EDM
(L2EDM) withdrawal. The USDvf rows below apply once transfers are open and L1EDSD is deployed.

| `kind` | what the keeper saw | keeper health |
| --- | --- | --- |
| `l1edsd_supply_exceeds_escrow` | `L1EDSD.totalSupply()` above `L2StandardBridge.deposits(<EDSD>, <L1EDSD>)`: USDvf on Ethereum not fully backed | `failing` (`KeeperDown` fires too) |
| `bridge_message_failed` | an L2→L1 withdrawal of USDvf or L2EDM was finalized and **failed** in the L1 messenger (e.g. L1EDSD paused at that moment) and was not replayed | `degraded` |

## Impact

- `l1edsd_supply_exceeds_escrow`: unbacked USDvf (bridged) may exist on Ethereum — the most serious bridge
  fault. The chain exporter's `EdmaBridgeSupplyInvariantViolated` checks the same identity.
- `bridge_message_failed`: one holder's withdrawal is not credited on L1 yet. Nothing is lost:
  the message is replayable.

## Check

1. Keeper `/status`: `bridge.alerts` (each with a `detail` naming the L2 transaction) and
   `bridge.check`.
2. Supply case: read both numbers at the latest block with `cast call` (Foundry container of
   `README.md`), on L1 and on L2.
3. Failed message: the L2 transaction's `ERC20BridgeInitiated`; on L1 the messenger's
   `FailedRelayedMessage`; is `L1EDSD.paused()` still true?

## Act

- `l1edsd_supply_exceeds_escrow` → `EdmaBridgeSupplyInvariantViolated.md` (pause first).
- `bridge_message_failed` → `emergency-stuck-funds.md` §2: remove the cause (the L1 Safe
  `L1EDSD.unpause()` if it was the pause), then anyone replays with
  `L1CrossDomainMessenger.relayMessage(…)` and the original arguments (the relayer's stage 5 does
  it). The keeper does not relay users' withdrawals.

## Verify

`bridge.alerts` empty on the next pass; `edma_keeper_bridge_alerts` 0; `L1EDSD.totalSupply()` ≤
the escrow.

## Escalate

Supply case: always, incident lead and Safe signers at once. Failed message not replayable after
the cause is removed → incident lead.

## Do NOT

Do not mint, burn or move USDvf to "make the numbers match"; do not replay a message before its
cause is removed (it fails again and costs gas).
