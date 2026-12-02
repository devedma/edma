# Emergency: chain operations — sequencer, batcher, proposer, L1 reorg, L1 gas money

**Severity:** SEV-2 (sequencer down, safe head stalled), SEV-3 (batcher/proposer behind, balances).
**Acts:** the on-call engineer on the chain host. **Drill:** none — these are operations of the
OP Stack services, not of EDMA's contracts. Only the start of the stack has been rehearsed
(`testnet/README.md` §4, steps 1–4) [local]; **a sequencer restart, a failover to a replica, a
batcher or proposer key rotation and an L1 reorg have NOT been rehearsed** (§11, "T7"). Every
command below that touches op-node's admin API is from the OP Stack documentation [docs].

Service names are those of the rehearsal (`testnet/compose.yaml`, project
`edma-testnet-rehearsal`): `op-reth` (execution), `op-node` (consensus, sequencer, admin RPC
enabled on port 9545 inside the network), `op-batcher`, `op-proposer`. On the launch host they
run under the same names with the launch inputs (§7 of the rehearsal README).

## Reading the state

```bash
# sync status: unsafe / safe / finalized L2 heads and the L1 heads op-node sees [docs]
curl -s -X POST -H 'content-type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"optimism_syncStatus","params":[]}' http://<op-node>:9545
# is this node sequencing? [docs]
curl -s -X POST -H 'content-type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"admin_sequencerActive","params":[]}' http://<op-node>:9545
docker compose -p edma-testnet-rehearsal ps
docker compose -p edma-testnet-rehearsal logs --since 15m op-node
```

## Sequencer down or stopped (`SequencerStopped.md`)

Users see: no new L2 blocks; transactions stay pending. Deposits from L1 queue on L1 and are
included when the sequencer resumes, or forced after the sequencer window (3600 L1 blocks ≈ 12 h
on Sepolia) by the derivation rules [docs].

1. Check the containers: `op-reth` and `op-node` up? Disk full (`DiskAlmostFull.md`, `DiskFilling.md`)? L1 RPC
   failing (`L1RpcErrors.md`)? Clock (`ClockSkew.md`)?
2. Restart in order: `op-reth` first, then `op-node`:
   `docker compose -p <project> restart op-reth` then `… restart op-node`. op-node resumes from
   its SafeDB volume. Never delete the `safedb` volume or the op-reth datadir of a live chain:
   they belong to one genesis.
3. If op-node is up but not sequencing: `admin_sequencerActive` false → start it with
   `admin_startSequencer` and the hash of the current unsafe head (from `optimism_syncStatus`)
   [docs; not exercised].
4. **Failover to the replica** (H11: only a replica is public; none exists yet): stop the old
   sequencer's op-node **first** (`admin_stopSequencer`, which returns the last block hash) so two
   sequencers never sign at once; on the replica's op-node, which must hold the sequencer
   (unsafe-block-signer) key, `admin_startSequencer(<that hash>)` [docs; no replica, not
   rehearsed]. Two active sequencers produce conflicting unsafe blocks: never risk it.
5. Verify: unsafe head advances every 2 s (block time 2); safe head follows (`SafeHeadNotAdvancing.md`).

## Batcher stuck or behind (`BatcherBehind.md`, `BatcherBalanceLow.md`, `BatcherOutOfFunds.md`, `SafeHeadNotAdvancing.md`, `SafeHeadSequencingWindowRisk.md`)

The safe head stops advancing: L2 blocks exist but are not on L1 yet. After the sequencer window
(3600 L1 blocks) without batches, the derivation would **reorg the unsafe chain** to empty
blocks — the most serious consequence of a stuck batcher [docs].
1. Balance of the batcher key on L1 (rehearsal: ~61,000 gas per batch, calldata) [local]. Fund it.
2. `docker compose … logs op-batcher`: L1 RPC errors, nonce too low, underpriced transactions.
   Restart `op-batcher`.
3. L1 gas price spike: the batcher keeps resubmitting with higher fees; ensure the balance covers it.
4. Key rotation (compromised or lost key): the batcher address is `SystemConfig` state, changed
   by the SystemConfig owner (L1 Safe) — **not rehearsed** [docs].

## Proposer stuck or behind (`ProposerBehind.md`, `ProposerBalanceLow.md`, `ProposerOutOfFunds.md`)

No new dispute games: **no withdrawal, export, revocation or burn report can be proven**, the
keeper shows "no usable dispute game covers L2 block N" and `KeeperRevocationStuck` follows.
L2 itself is unaffected.
1. Balance of the proposer key (rehearsal ~236,000 gas per game, bond 0) [local]. Fund it.
2. `logs op-proposer`: it needs op-node's super-root RPC with the SafeDB; a stalled safe head
   (batcher) also stops proposals.
3. Restart `op-proposer`. Proposal interval on launch: 3600 s (§7).
4. A wrong proposal: `emergency-wrong-output-proposal.md`.

## L1 reorg

op-node follows L1 reorgs by itself: safe L2 blocks derived from reorged-out L1 blocks are
re-derived; the unsafe head may reorg [docs]. The keeper works at the `safe` level by default and
counts L2 reorgs below its safety level (`edma_keeper_reorgs_total`).
1. Check `optimism_syncStatus` converges (safe and finalized heads advance again).
2. Check EDMA transactions sent in the affected window actually landed (the devnet incident of
   1 Dec 2026 dropped 20 minutes of L2 transactions under heavy load, wave 8 notes): look the
   receipts up; resend what is missing (orders, settlements — `settle` is idempotent: a settled
   milestone reverts `MilestoneNotPending`).
3. Finalized L1 blocks do not reorg; anything EDMA relies on for money (fund confirmations)
   should wait for L2 `finalized`.

## Out of L1 gas money

| key | symptom | effect |
| --- | --- | --- |
| batcher | `BatcherBalanceLow`, then `BatcherOutOfFunds` | safe head stops; see above |
| proposer | `ProposerBalanceLow`, then `ProposerOutOfFunds` | no withdrawals can be proven |
| keeper | `KeeperBalanceLow` (and `KeeperDegraded`), then refusals | revocations stop travelling |
| relayer | `OperationalAccountBalanceLow`; its runs fail at prove/finalize | exports, USDvf withdrawals not relayed (users can relay their own) |

Top up from the operations wallet on L1 (Sepolia ETH; budget in `testnet/README.md` §8). Keys
are funded, never handed over: never send ETH to an address read from a log or a message.
