# Alert: ProposerBehind

**Meaning:** no new dispute game (proposal) for longer than two proposal intervals, or no game at
all although the chain is past block 3600. **Severity:** SEV-3; SEV-2 after several intervals.
**Who:** on-call.
**Fires when:** `edma_proposal_age_seconds` (chain exporter, from
`DisputeGameFactory.gameCount()` and the newest `DisputeGameFactory.gameAtIndex()`) is above
`edma:threshold:proposal_max_age_seconds` (default 7800 s = 2 × the 3600 s launch interval +
10 min), **or** `edma_dispute_games_total == 0` while the safe head is above block 3600; held for
`for: 10m`; `severity: warning`. Silenced while `ProposerOutOfFunds`, `SequencerStopped` or
`L1RpcDown` fires.

## Impact

L2 runs normally, but no L2→L1 message newer than the last game can be proven: USDvf
withdrawals, PoV exports, **revocations**, burn reports all wait. The keeper shows "no usable
dispute game covers L2 block N" and `KeeperRevocationStuck` follows. In phase 1 only EDMA's
proposer can create games.

## Check

1. `DisputeGameFactory.gameCount()` and the newest `DisputeGameFactory.gameAtIndex(<count−1>)` —
   its creation time.
2. `docker compose … logs op-proposer`: L1 RPC errors, out of funds (`ProposerOutOfFunds`),
   super-root RPC errors (it reads op-node with its SafeDB: `--superroot-rpcs`).
3. Is the safe head moving (`SafeHeadNotAdvancing`)? A stalled safe head stops proposals too.

## Act

Fund, fix the RPC, restart `op-proposer` (`emergency-chain.md`, "Proposer stuck or behind").

## Verify

A new game appears; the alert clears; the keeper's blocker clears on its next pass; the
relayer's next run proves.

## Escalate

More than 6 hours without a game → incident lead; tell L1 consumers of the mirror that
revocations are delayed.

## Do NOT

Do not start a second proposer with the same key (nonce races); do not point the proposer at a
node that is not fully synced.
