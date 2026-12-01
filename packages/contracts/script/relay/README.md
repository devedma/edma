# L2 → L1 relayer

`PoVExporter` on EDMA L2 sends a record to `PoVMirror` on Ethereum through the rollup's own
messenger. On an OP Stack chain such a message is a *withdrawal*: nothing arrives on L1 until
somebody proves it against a proposed output root and, after the delays, finalizes it. This
directory is that somebody.

| file | what it is |
| --- | --- |
| `relay.js` | the relayer (Node, ethers v6, no other dependency) |
| `lib.js` | the pure parts: hashes, log parsing, proof construction, message decoding, ABI fragments |
| `run.sh` | runs `relay.js` in a container on the devnet's Docker network |
| `../../test/relay/` | unit tests of `lib.js` against a fixture captured from a real devnet run |

It supports `OptimismPortal2` (fault proofs: dispute games) only. A portal with the legacy
`L2OutputOracle` is detected and refused.

## Running it on the local devnet

Nothing runs on the host (see `scripts/docker-hardhat.sh` for why). From `packages/contracts`:

```bash
# where does every export stand? (read-only, sends nothing)
script/relay/run.sh -- --status --all-pending

# relay everything PoVExporter has sent, wait as long as it takes, keep a JSON of the run
script/relay/run.sh --out /tmp/edma-relay -- --all-pending --dump /out/relay.json

# the same as the last step of a devnet reset (output kept in deployments/devnet/relay-output.txt)
bash ../../../devnet-reset.sh --demo --relay        # from packages/contracts; destroys the local chain

# relay the message(s) of one L2 transaction
script/relay/run.sh -- 0x<l2 tx hash>

# do what is possible now and exit (exit code 3 while something is still waiting): for cron
script/relay/run.sh -- --all-pending --no-wait
```

`run.sh` is only this, spelled out:

```bash
docker run --rm --network ops-bedrock_default \
  -v edma-contracts-work:/deps:ro -e NODE_PATH=/deps/node_modules \
  -v "$PWD/script/relay":/relay:ro -v "$PWD/../../deployments":/deployments:ro \
  -e EDMA_L1_RPC_URL=http://l1:8545 -e EDMA_L2_RPC_URL=http://l2:8545 \
  node:22 node /relay/relay.js --all-pending
```

Addresses come from `deployments/devnet/addresses.json` (`export.exporter`, `export.mirror`,
`export.l1.messenger`, `blockNumber`); the portal is read from the L1 messenger and the dispute
game factory from the portal. Each can be given explicitly (`relay.js --help`).

The L1 key is `EDMA_L1_RELAYER_KEY` (`run.sh --env EDMA_L1_RELAYER_KEY=0x…`). On the devnet
(L1 chain 900) it defaults to account 9 of the public test mnemonic
(`0xa0Ee7A142d267C1f36714E4a8F75612F20a79720`), which no devnet service and no deploy script
uses, so its nonce never collides with theirs.

Exit codes: `0` everything relayed and the mirror matches the gate (or `--status`), `1` error or
mismatch, `3` not finished (`--no-wait`, or a message that still fails on L1).

Tests (no devnet needed), from `packages/contracts`:

```bash
../../scripts/docker-hardhat.sh --only "src test script" -- test test/relay/*.js
```

(From the repository root the glob does not expand; name the file: `test/relay/relay.test.js`.)

## What it does, stage by stage

Every stage reads the chain first and does only what is missing, so the script can be killed and
started again at any point, and run by two people at once (worst case: one of two identical
transactions reverts and the run is repeated).

| stage | what happens | what it waits for |
| --- | --- | --- |
| 0 read | L2 receipt → `MessagePassed` (L2ToL1MessagePasser) and `SentMessage` (L2 messenger). Recomputes the withdrawal hash and checks it against the event; computes the storage slot `keccak256(abi.encode(hash, 0))`; decodes the `relayMessage` call and the mirror payload. Reads `finalizedWithdrawals`, `provenWithdrawals`, `successfulMessages`, `failedMessages`. | nothing |
| 1 game | Finds the earliest dispute game of the portal's *respected game type* whose `l2BlockNumber` ≥ the withdrawal's L2 block, created after `respectedGameTypeUpdatedAt`, not blacklisted, not lost. It recomputes the output root of that block from the L2 node and skips a game whose root claim differs. | the **proposer** to propose a block at or after the withdrawal's block |
| 2 prove | `eth_getProof` on the message passer at the game's L2 block; output root proof = (0, block state root, message passer storage root, block hash). The storage proof is verified locally (same walk as the portal's `MerkleTrie`) before `proveWithdrawalTransaction` is simulated and sent. | nothing |
| 3 wait | Polls `checkWithdrawal`. While the game is `IN_PROGRESS` and the root claim's challenge clock has run out, it sends `resolveClaim(i, 0)` for every unresolved claim (highest index first) and `resolve()`. It never makes a move in a game. | (a) the game's clock: `maxClockDuration` after the last move; (b) `proofMaturityDelaySeconds` after the prove transaction; (c) `disputeGameFinalityDelaySeconds` after `resolve()` |
| 4 finalize | `finalizeWithdrawalTransactionExternalProof(tx, submitter)`, in L2 order (a record before its attestors). Gas is estimated **from `0x…01`** (the OP "estimation address"), which makes the portal and messenger revert if the inner call fails, so the estimate is what a *successful* relay needs; 25 % is added. Reads `RelayedMessage` / `FailedRelayedMessage` from the receipt. | nothing |
| 5 replay | A message the L1 messenger holds as failed is replayed with `L1CrossDomainMessenger.relayMessage(...)` and more gas. If it would still fail, the inner revert is printed (decoded with the mirror's errors, from `debug_traceCall`) and the run ends with exit code 3. | nothing |
| 6 verify | For every record seen: `PoVMirror.isKnown`, each of the 11 record fields against `PoVGate.getRecord` on L2, `recordHashOf` against `PoVGate.recordHash` and against a hash recomputed here from the L1 fields, the record version, the attestor list and its hash. | nothing |

At the end it prints the gas of every transaction and, from `debug_traceTransaction`, the gas the
call into the target used compared with the message's `minGasLimit` (the exporter's floor). On an
RPC without the debug API only that last line is missing.

If the game a withdrawal was proven against resolves `CHALLENGER_WINS` or is blacklisted, the
run stops and says so; the next run proves again against another game.

### Why finalize needs much more gas than it uses

The L2 messenger puts `baseGas(message, minGasLimit)` on the withdrawal: 200 000 + 16 per message
byte + `minGasLimit · 64/63` + 85 000. The portal reverts unless it can forward that much to the
L1 messenger, and the messenger marks the message *failed* unless `minGasLimit` (+ 45 000) is
still available for the target. So a finalize transaction for an attestor export
(`minGasLimit` 1 200 000) needs a gas *limit* of about 1.7 M although it used 244 360. A plain
`eth_estimateGas` returns less than that (the gas at which the outer call merely does not
revert) and the message then fails inside the messenger; this is why the estimate is taken from
the estimation address.

## What the local devnet does and does not do

Measured on the devnet of 1 Dec 2026 (OP monorepo of October 2024, `OptimismPortal2`
3.11.0-beta.5):

- respected game type **254** (the "fast" game: alphabet VM), `proofMaturityDelaySeconds` 12,
  `disputeGameFinalityDelaySeconds` 6;
- `maxClockDuration` of that game is **0**, not the 1200 s of `faultGameMaxClockDuration` in the
  deploy config: `Deploy.s.sol` hard-codes `maxClockDuration: Duration.wrap(0)` for the fast game
  ("resolvable immediately"). The 1200 s apply to game types 0 and 255 only;
- `op-proposer` proposes every 12 s of idleness (a game every ~30 s);
- `op-challenger` is **not started** by `devnet-reset.sh`, so nobody resolves games. The relayer
  sends `resolveClaim(0,0)` and `resolve()` itself.

The whole path for two messages took 59 s; for the seven messages of `devnet-reset.sh --demo
--relay` (three records, three attestor lists, one status) 2 min 34 s.

### Measured on the devnet, 1 Dec 2026 (after the review fixes)

Gas used by the call into `PoVMirror`, from `debug_traceTransaction` of the finalize transaction,
against the floor the exporter puts on the message (`minGasLimit`):

| call | gas used | exporter's floor | share of the floor |
| --- | --- | --- | --- |
| `receiveRecord` (three records, each 300,503) | 300,503 | 450,000 | 66.8 % |
| `receiveStatus` (a revocation) | 23,952 | 100,000 | 24.0 % |
| `receiveAttestors`, 1 attestor | 78,366 | 1,200,000 | 6.5 % |
| `receiveAttestors`, 2 attestors | 123,589 | 1,200,000 | 10.3 % |
| `receiveAttestors`, 16 attestors (the maximum) | 756,721 | 1,200,000 | 63.1 % |

Whole finalize transactions: record 470,358–470,382 gas used (limit 1,207,686–1,207,742 from an
estimate of 926,149–926,194); status 186,879 (limit 737,906, estimate 550,325); attestors
243,234 / 289,716 / 940,682 for 1 / 2 / 16 attestors (limits about 2.2 M, estimates
1,706,115 / 1,719,558 / 1,746,593). Prove: 211,048–241,103. Resolving the game: 123,645 + 90,018.

## What differs on Sepolia

The relayer reads every parameter from the contracts and prints them in its third line; trust
that line, not this section. What to expect:

- **Who proposes.** With permissioned proofs (game type 1, `PermissionedDisputeGame`) only the
  address with the proposer role can create a game: EDMA's `op-proposer`. Stage 1 waits for its
  next proposal after the export (its `--proposal-interval`, typically of the order of an hour),
  and the proposal covers an L2 block that is already safe/finalized on L1, so add the batcher's
  delay. If the proposer is down, nothing can be proven.
- **Delays.** The standard OP Stack values are `maxClockDuration` 3.5 days,
  `disputeGameFinalityDelaySeconds` 3.5 days and `proofMaturityDelaySeconds` 7 days: an
  unchallenged proposal resolves 3.5 days after it was made and can be used 3.5 days later, and
  a proof must be 7 days old. Proving right after the proposal therefore gives **about 7 days**
  from proposal to finalization. A testnet may be deployed with shorter values; whatever was put
  into EDMA's Sepolia deployment is what the relayer prints.
- **Run it twice, not once.** Do not keep a process alive for a week. Run
  `--all-pending --no-wait` from a scheduler (hourly is plenty): the first run proves, later runs
  exit with code 3 until the delays are over, then one run finalizes. All state is on chain.
- **Who resolves.** `op-challenger` resolves games when it runs. `resolveClaim` and `resolve` are
  open to anyone also on the permissioned game, so the relayer does it if nobody else has.
- **Challenged games.** If a proposal is challenged the relayer only resolves claims whose
  clocks have expired; defending the proposal is the challenger's job. A game lost by the
  proposer means: prove again against a later game (the next run does that) and wait again.
- **L2 node.** `eth_getProof` is asked for the *game's* L2 block, which on Sepolia is minutes to
  hours old. The L2 RPC must still have that state: use an archive node (the devnet's op-geth is
  one).
- **Key and cost.** `EDMA_L1_RELAYER_KEY` must hold Sepolia ETH. Devnet gas per message: prove
  ≈ 211 000–241 000, finalize 187 000–941 000 used (limits of 0.7–2.2 M needed, see above), plus
  214 000 once per game if the relayer has to resolve it.
- **Addresses.** Pass `--deployment <addresses.json of the Sepolia deployment>` (same shape:
  `export.exporter`, `export.mirror`, `export.l1.messenger`, `blockNumber`) and the two RPC URLs.
- **Contract version.** The ABI fragments in `lib.js` are those of the October 2024 contracts
  (`OptimismPortal2` 3.11). `proveWithdrawalTransaction` and the finalize functions have kept
  their signatures in later releases, but the views used around them
  (`respectedGameTypeUpdatedAt`, `disputeGameBlacklist`, `numProofSubmitters`) moved partly to
  the `AnchorStateRegistry` in 2025 releases. Check them against the release EDMA deploys on
  Sepolia before the first run there; `--status` exercises every read without sending anything.
- **RPC limits.** `--all-pending` scans the exporter's events in ranges of 5 000 L2 blocks from
  the deployment block; give `--from-block` to shorten it. The gas-per-call report needs
  `debug_traceTransaction`, which public Sepolia endpoints usually do not offer.

## Exercised on a live chain, and not

Exercised on the devnet on 1 Dec 2026 (`deployments/devnet/relay-output.txt` is the run):

- a status (revocation) message: the record's `isValid` on L1 turned false, `lastNonce` 2;
- an attestor list of the maximum 16 entries;
- the estimate from the estimation address through `finalizeWithdrawalTransactionExternalProof`:
  all seven finalizations used it (no fallback), and every message was relayed by its first
  finalize transaction (`RelayedMessage`, none failed).

These paths exist and are covered only by reading the code and, where noted, by a simulation:

- replay of a failed message (stage 5): no message has failed on the devnet;
- finalizing with a proof submitted by another address;
- a game that is challenged, lost or blacklisted;
- the fallback of stage 4 (a message that would fail on L1 at any gas is finalized anyway and
  left for a replay): the first version of the relayer always took it, the corrected one has not
  needed it.
