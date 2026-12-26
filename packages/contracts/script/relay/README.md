# L2 → L1 relayer

`PoVExporter` on EDMA L2 sends a record to `PoVMirror` on Ethereum through the rollup's own
messenger (and USDvf leaves through the StandardBridge to `L1EDSD`, and `L2EDM.reportBurned` tells
`L1EDMBurnLedger` how much EDM was burned). On an OP Stack chain such a message is a *withdrawal*: nothing arrives on L1 until
somebody proves it against a proposed output root and, after the delays, finalizes it. This
directory is that somebody.

| file | what it is |
| --- | --- |
| `relay.js` | the relayer (Node, ethers v6, no other dependency) |
| `lib.js` | the pure parts: hashes, log parsing, proof construction, message decoding, ABI fragments |
| `run.sh` | runs `relay.js` in a container on the devnet's Docker network |
| `../../test/relay/` | unit tests against fixtures captured from real runs: `relay.test.js` (devnet), `generations.test.js` (devnet and the op-contracts v9 rehearsal) |

It supports `OptimismPortal2` (dispute games) only; a portal with the legacy `L2OutputOracle` is
detected and refused. Two generations of it are supported, found out by calling the contracts:

| | October 2024 (the ops-bedrock devnet) | op-contracts v9.0.0 (the testnet rehearsal, `testnet/`) |
| --- | --- | --- |
| how it is recognised | `portal.anchorStateRegistry()` reverts | the portal names an `AnchorStateRegistry` that answers `respectedGameType()` and `retirementTimestamp()` |
| which games count | portal: respected type, `respectedGameTypeUpdatedAt`, `disputeGameBlacklist` | registry: `isGameRespected`, `isGameProper` (blacklist, retirement, pause) |
| game kind (probed once per game type) | `l2BlockNumber()` answers: an output game; `rootClaim()` is the output root | `l2BlockNumber()` reverts, `l2SequenceNumber()` and `rootClaimByChainId(l2ChainId)` answer: a **super-root** game keyed by L2 **timestamp**; the block is `genesis.l2.number + (t − genesis.l2_time) / block_time` (from `--rollup-config`, else L2 blocks 0 and 1), checked against the block's own timestamp, and the output root compared is `rootClaimByChainId` |
| game resolution | relayer resolves expired claims if nobody did | type 5 (`SuperPermissionedDisputeGame`) is resolved at creation: nothing to resolve, no clock (`maxClockDuration` is read only for an IN_PROGRESS game) |
| errors | bare names (`ProposalNotValidated()`) or require strings | prefixed (`OptimismPortal_ProofNotOldEnough()` …); all are classified by `lib.classifyPortalError` |
| prove right after a proposal | — | `OptimismPortal_InvalidProofTimestamp` (the game was created in the newest L1 block) means: wait one L1 block and prove; at finalize it means: prove again |

### Sources of `--all-pending`

| source | what is scanned on L2 | label |
| --- | --- | --- |
| `export` | `PoVExporter` RecordExported / StatusExported / AttestorsExported | `[export] record of 0x…` |
| `edsd-bridge` | `L2StandardBridge` `ERC20BridgeInitiated` with `localToken` = `EDSD` | `[edsd-bridge] bridge withdrawal of 100 USDvf to 0x…` |
| `edm-burn` | `L2EDM` `BurnReported` | `[edm-burn] EDM burn report: 312.5 EDM burned on L2 in total` |

`--sources export,edsd-bridge` limits the scan (a source asked for by name whose address is not
known is an error; otherwise it is skipped and said so). Addresses: `--edsd`, `--l1-edsd`,
`--l2-edm`, or `--bridge <bridge-addresses.json of script/bridge>` (env `EDMA_BRIDGE_ADDRESSES`),
else the deployment file (`EDSD`; the reserve's EDM when it answers `BURN_LEDGER()`). After relaying
bridge messages the relayer checks on L1 that `L1EDMBurnLedger.burnedOnL2` reached the reported
total and that `L1EDSD.totalSupply()` ≤ `L2StandardBridge.deposits(EDSD, L1EDSD)`. The mirror check
compares the gate's status with `PoVMirror.storedStatusOf` (statusOf also reads REVOKED for a
superseded record).

**USDvf closed loop (decision D-30).** At launch USDvf is internal-only: until the admin Safe calls
the one-way `EDSD.openTransfers()`, only participants can receive it, and the L2StandardBridge (an
OP Stack predeploy) can never be one — so no USDvf withdrawal can exist and no L1EDSD is deployed
(the deployment file's `bridge` section has `L1EDSD: null`, `edsd: null`). The relayer reads
`EDSD.transfersOpen()` on L2: while it is false, `edsd-bridge` is skipped with that reason (also
when named in `--sources`; it is not an error), and the L1EDSD supply check is not made. An `EDSD`
contract from before D-30 (no `transfersOpen()`) is treated as open. Once transfers are opened and L1EDSD
is deployed, the source works as above.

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

(From the repository root the glob does not expand; name the files: `test/relay/relay.test.js test/relay/generations.test.js`.)

## What it does, stage by stage

Every stage reads the chain first and does only what is missing, so the script can be killed and
started again at any point, and run by two people at once (worst case: one of two identical
transactions reverts and the run is repeated).

| stage | what happens | what it waits for |
| --- | --- | --- |
| 0 read | L2 receipt → `MessagePassed` (L2ToL1MessagePasser) and `SentMessage` (L2 messenger). Recomputes the withdrawal hash and checks it against the event; computes the storage slot `keccak256(abi.encode(hash, 0))`; decodes the `relayMessage` call and the mirror payload. Reads `finalizedWithdrawals`, `provenWithdrawals`, `successfulMessages`, `failedMessages`. | nothing |
| 1 game | Finds, by bisection over the factory's games, the earliest dispute game of the *respected game type* that covers the withdrawal's L2 block and that the portal would accept. Which L2 block a game covers: an output game's `l2BlockNumber()`; a super-root game's `l2SequenceNumber()` (an L2 **timestamp**) mapped to the block through `rollup.json` (`--rollup-config`, else L2 blocks 0 and 1) and checked against that block's own timestamp. Acceptance: on op-contracts v9 the `AnchorStateRegistry` (`isGameRespected`, `isGameProper`: blacklist, retirement, pause); on the October 2024 portal, created after `respectedGameTypeUpdatedAt` and not in `disputeGameBlacklist`; in both, not lost (`CHALLENGER_WINS`). It recomputes the output root of that block from the L2 node and skips a game whose claim differs (`rootClaim()`, or `rootClaimByChainId(l2ChainId)` for a super-root game). | the **proposer** to propose a block at or after the withdrawal's block |
| 2 prove | `eth_getProof` on the message passer at the game's L2 block; output root proof = (0, block state root, message passer storage root, block hash). The storage proof is verified locally (same walk as the portal's `MerkleTrie`) before `proveWithdrawalTransaction` is simulated and sent. | nothing |
| 3 wait | Polls `checkWithdrawal`. While the game is `IN_PROGRESS` and the root claim's challenge clock has run out, it sends `resolveClaim(i, 0)` for every unresolved claim (highest index first) and `resolve()`. It never makes a move in a game. A type-5 game of op-contracts v9 is resolved at creation: nothing to send. | (a) the game's clock, if it has one: `maxClockDuration` after the last move (read only for an `IN_PROGRESS` game); (b) `proofMaturityDelaySeconds` after the prove transaction; (c) `disputeGameFinalityDelaySeconds` after the game's resolution |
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
still available for the target. So a finalize transaction for an attestor export needs a
gas *limit* well above what it uses: with the pre-Amsterdam flat floor of 1 200 000 it needed about
1.7 M although it used 244 360; today the floor is `ATTESTORS_BASE_GAS_LIMIT` + n ×
`ATTESTOR_GAS_LIMIT` = 200 000 + 335 000 × n (5 560 000 for 16 attestors, decision D-27), so the
limit is about `minGasLimit · (64/63)²` + 0.3 M: ≈ 0.85 M for one attestor, ≈ 6.0 M for 16. A plain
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

These are pre-Amsterdam figures with the floors of that time. **On Ethereum after the Amsterdam
fork** (EIP-8037; Sepolia since 6 Oct 2026) the same targets cost 3–5 × more (`receiveRecord`
1,443,929, `receiveAttestors` 342,348 / 3,659,803 for 1 / 16, `receiveStatus` 38,396; prove ≈
0.54 M, finalize 0.44–4.1 M; `testnet/README.md` §8.0–8.1), and the floors were raised to match
(spec D-27): record 2,200,000, status 250,000, attestors 200,000 + 335,000 per attestor (5,560,000
for 16), ceiling 10,000,000; `L2EDM` report 400,000; USDvf to Ethereum 450,000. Budget for a
finalize **gas limit** of up to ≈ 6 M (16 attestors: the portal must be able to forward the
withdrawal's baseGas ≈ floor × 64/63 + 0.3 M) and keep the relayer's balance above
gas limit × fee cap of the largest one.

### `--finalize-gas floor`: finalizing with the least gas

By default a finalize transaction carries the gas of a successful relay, estimated from the
portal's estimation address, plus `--gas-buffer`. `--finalize-gas floor` instead looks for the
least gas limit with which the transaction does not revert (bisection with `eth_call`, exact to
the unit; the portal reverts below it because it cannot forward the withdrawal's gas limit). The
messenger then gets the withdrawal's baseGas (plus ≈ 40,000) and the target about the message's
`minGasLimit`: what ANY finalizer can do, so it tests the sender's floor. The run reports, per
message, the messenger's and the target's gas against baseGas and `minGasLimit`, and ends with
exit code 4 if a message failed at the floor (it is then replayed as usual). The rehearsal uses it
(`EDMA_FINALIZE_AT_FLOOR=1`, `testnet/README.md`); the keeper has the same switch
(`EDMA_KEEPER_FINALIZE_GAS=floor`). Not for production: a message that fails costs a replay.

## What differs on Sepolia

The relayer reads every parameter from the contracts and prints them in its third line; trust
that line, not this section. What to expect:

- **Who proposes.** With permissioned proofs only the address with the proposer role can create
  a game: EDMA's `op-proposer`. On op-contracts v9.0.0 (what op-deployer v0.9.0 deploys, the
  testnet's release) the respected game is **type 5**, `SuperPermissionedDisputeGame`, a
  super-root game keyed by L2 timestamp (`testnet/README.md` §6.4); on the October 2024 contracts
  it was type 1, `PermissionedDisputeGame`. Stage 1 waits for the proposer's next proposal after
  the export (`--proposal-interval`, 3600 s at launch), and the proposal covers an L2 block that
  is already safe/finalized on L1, so add the batcher's delay. If the proposer is down, nothing
  can be proven.
- **Delays.** A type-5 game resolves `DEFENDER_WINS` in the transaction that creates it: no game
  clock. A withdrawal then waits `max(proofMaturityDelaySeconds, disputeGameFinalityDelaySeconds)`
  after a proof sent right after the proposal; with the standard values of op-deployer v0.9.0
  (7 days and 3.5 days) that is **7 days** (`testnet/README.md` §6.4). On the October 2024
  contracts with a game clock (`maxClockDuration` 3.5 days) the result was also about 7 days
  (3.5 days of clock + 3.5 days of finality delay, against 7 days of proof maturity). A testnet
  may be deployed with shorter values; whatever was put into EDMA's Sepolia deployment is what
  the relayer prints.
- **Run it twice, not once.** Do not keep a process alive for a week. Run
  `--all-pending --no-wait` from a scheduler (hourly is plenty): the first run proves, later runs
  exit with code 3 until the delays are over, then one run finalizes. All state is on chain.
- **Who resolves.** Nobody needs to on op-contracts v9 with type 5: the game is resolved at
  creation, and `op-challenger` has nothing to resolve (it was not run in the rehearsal). On a
  game type with a clock, `resolveClaim` and `resolve` are open to anyone, also on the
  permissioned game, so the relayer does it if nobody else has.
- **Invalid proposals.** A type-5 game has no claims and no moves: an invalid proposal is stopped
  by the Guardian blacklisting it in the `AnchorStateRegistry` before the finality delay has
  passed. A blacklisted or retired game fails `isGameProper`; the relayer stops on a withdrawal
  proven against it and the next run proves again against another game (and waits again). On a
  game type with moves the relayer only resolves claims whose clocks have expired; defending the
  proposal is the challenger's job.
- **L2 node.** `eth_getProof` is asked for the *game's* L2 block, which on Sepolia is minutes to
  hours old. The L2 RPC must still have that state: use an archive node (the devnet's op-geth is
  one).
- **Key and cost.** `EDMA_L1_RELAYER_KEY` must hold Sepolia ETH. Devnet gas per message: prove
  ≈ 211 000–241 000, finalize 187 000–941 000 used (limits of 0.7–2.2 M needed, see above), plus
  214 000 once per game if the relayer has to resolve it. On op-contracts v9 (rehearsal, no
  resolve): prove ≈ 272 000–306 000, finalize 246 000–999 000 used, limits 1.0–2.5 M
  (`testnet/README.md` §8.1).
- **Addresses.** Pass `--deployment <addresses.json of the Sepolia deployment>` (same shape:
  `export.exporter`, `export.mirror`, `export.l1.messenger`, `blockNumber`) and the two RPC URLs.
- **Contract version.** Both the October 2024 contracts and op-contracts v9.0.0 (what op-deployer
  v0.9.0 deploys; the rehearsal's release) are supported, see the table at the top. With v9 the
  respected game is type 5, resolved at creation: nobody resolves anything, and a withdrawal waits
  `max(proof maturity, finality delay)` after the proof (7 days with the standard values). A later
  release (v10) is not covered; run `--status` first: it exercises every read without sending.
- **Rollup config.** Give `--rollup-config <rollup.json>` on a chain whose L2 genesis is not block 0.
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

Exercised on the op-contracts v9 rehearsal chain (`testnet/`, 1 Dec 2026, no shim): a record
with 1 and with 16 attestors, a status (revocation, carried by the keeper), a USDvf withdrawal
to L1EDSD and an L2EDM burn report (keeper), all proven against type-5 super-root games and
relayed by the first finalize. Gas against the floors is in `testnet/README.md`.

These paths exist and are covered only by reading the code and, where noted, by a simulation:

- replay of a failed message (stage 5): no message has failed on the devnet;
- finalizing with a proof submitted by another address;
- a game that is challenged, lost or blacklisted;
- the fallback of stage 4 (a message that would fail on L1 at any gas is finalized anyway and
  left for a replay): the first version of the relayer always took it, the corrected one has not
  needed it.
