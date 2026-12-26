# Revocation keeper

A PoV record that was exported to the `PoVMirror` on Ethereum and is later revoked on EDMA L2
keeps reading VALID on L1 until somebody calls `PoVExporter.exportStatus` on L2 and then proves,
finalizes and (if needed) replays the resulting message on L1 (spec §2.4.5, open question O-20).
This directory is the service that does that, without a manual step.

| file | what it is |
| --- | --- |
| `keeper.js` | the service: long-running, or one pass with `--once` (Node, ethers v6, Node core `http`; no other dependency) |
| `lib.js` | the pure parts: configuration, state file, budget rails, backoff, message selection, drift classification, health and Prometheus rendering |
| `transport-op.js` | the L1 leg on an OP Stack chain: asks the relayer's functions where a withdrawal stands and lets them send the next transaction |
| `relay-bridge.js` | loads the stage functions `../relay/relay.js` exports (`makeContext`, `findGame`, `prove`, `finalizeCheck`, `finalize`, `replay`, …); nothing is copied or recompiled |
| `run.sh` | runs the keeper in a container on the devnet's Docker network |
| `docker-compose.keeper.yml` | the same as a Compose service, to run next to a node |
| `devnet-revoke.js` | devnet-only helper used for the live run below: revokes one record as its application owner and times the arrival on L1 |
| `../../test/keeper/` | tests: `keeper.lib.test.js` (no chain), `keeper.chain.test.js` and `keeper.bridge.test.js` (real contracts on Hardhat, mock messengers for the L1 leg) |

Besides revocations it has two optional duties around the bridge tokens of `script/bridge`
("EDM burns" and "Bridge alerts" below). The L1 leg works on both generations of the OP Stack
L1 contracts the relayer supports (the October 2024 portal of the devnet and op-contracts v9
as the testnet rehearsal deploys it); it takes the relayer's own context (`makeContext`), so the
generation is probed from the contracts, not configured.

## What it does

Each pass (every `pollSeconds`, 6 by default):

1. **Follow L2.** Reads `RecordExported` / `StatusExported` of the exporter and `RecordRevoked`
   of the gate, from a persisted checkpoint, up to the newest L2 block at the configured safety
   level. A revocation of a record that was never exported is ignored (L1 holds nothing that
   could be behind).
2. **Export.** For every exported record touched by an event it asks
   `exporter.isStatusStale(recordId)` at the safety level; if true it looks again at the newest
   block (somebody may have sent the status already) and then calls
   `exportStatus(recordId, MIN_STATUS_GAS_LIMIT)` once.
3. **Drive on L1.** For every record whose revocation is not yet on the mirror it drives one
   message through prove → wait → (resolve the dispute game if nobody else does) → finalize →
   (replay with more gas if the L1 messenger holds it as failed), using the relayer's functions.
   The stage of each message is in the state file and in the health output.
4. **Sweep** (every `sweepIntervalSeconds`, 1 hour by default; `--sweep` forces one). For every
   record ever exported — read again from the deployment block, whatever the checkpoint says —
   it compares the gate's status, the last status sent and the mirror's status, reports what
   differs and repairs what it can (table below).
5. **Health.** Writes `keeper-status.json` next to the state file and serves `/healthz`,
   `/status` and `/metrics`.

### No privileged role

Everything the keeper sends is open to anyone. Checked against the sources:

| call | where | access |
| --- | --- | --- |
| `PoVExporter.exportStatus(recordId, minGasLimit)` | `src/export/PoVExporter.sol` | none: reverts only for a missing mirror, a gas limit out of bounds, or a record that was never exported |
| `OptimismPortal2.proveWithdrawalTransaction`, `finalizeWithdrawalTransactionExternalProof` | `optimism/packages/contracts-bedrock/src/L1/OptimismPortal2.sol` (the October 2024 copy in this workspace) | `whenNotPaused` only |
| `FaultDisputeGame.resolveClaim`, `resolve` | `…/src/dispute/FaultDisputeGame.sol`; `PermissionedDisputeGame.sol` restricts only `move`, `step` and creation | none |
| `L1CrossDomainMessenger.relayMessage` for a failed message | `…/src/universal/CrossDomainMessenger.sol` | not paused; the message must be recorded as failed |

The keeper cannot revoke, verify, pause or configure anything; its key holds gas money on the
two chains and nothing else. The test "needs no role" asserts that its key is none of network
admin, application owner or guardian, that `gate.revoke` reverts for it, and that every
transaction it sent went to the exporter or to the L1 leg.

## Design choices

### Safety level: `safe` by default

The keeper acts only on L2 blocks at a configurable level (`EDMA_KEEPER_SAFETY`):
`latest` (unsafe head), `safe` (derived from batches that are on L1), `finalized` (those batches
are in a finalized L1 block), or a number of confirmations.

What a wrong choice costs, precisely:

- **L1 gas cannot be wasted on a reorganised block at any level.** The first L1 transaction is
  the proof, and a proof needs a dispute game whose root claim equals the output root the
  keeper computes from its own L2 node, for a block at or after the export. The proposer
  proposes safe (devnet) or finalized blocks, so by the time anything can be proven the export
  is at least that settled. The level therefore only decides what is risked **on L2**: one
  `exportStatus` (209,075 L2 gas in the live run) sent because of a revocation that then disappears, plus the
  work of noticing.
- **`latest` gains one safe-head lag** (26 s measured on the devnet: safe was 13 blocks of 2 s
  behind latest; minutes on a public network, the batcher's interval) on a path whose total is
  138 s on the devnet and days on a public network.
- **`finalized` adds one L1 finality period** (about 160 s measured on the devnet, about 13
  minutes on Ethereum) and protects only against an L1 reorganisation deeper than `safe`, which
  the keeper also detects afterwards (below).

`safe` is the default: a safe block can only change if L1 itself reorganises, the delay it adds
is small against the withdrawal path, and the keeper never has to undo anything in normal
operation. On a network where seconds matter more than a wasted L2 transaction, use `latest`.

Whatever the level, the keeper stores the hash of the last block it processed. If that block is
no longer in the chain it re-reads all events from the start block, drops every tracked message
whose L2 transaction is gone, and keeps only what is anchored on L1. Before each L1 action it
also checks that the message's L2 transaction is still in the block it was seen in.

### Idempotency: the chain is the truth, the state file is a cache plus a journal

- **Export.** Before sending, the keeper reads `isStatusStale` at the newest block. After its own
  export is mined that is false, in this process or the next one. Between broadcast and mining
  it refuses to send while its key has a pending transaction (pending nonce > latest nonce).
  So a restart at any point produces no second export.
- **Two keepers.** The second keeper sees the first one's export through `isStatusStale` and
  sends nothing. If both look in the same instant, both send: one harmless duplicate status
  message on L2 (about 0.2 M L2 gas). On L1 there is no duplicate, because both keepers apply the
  same rule: **of all messages of a record that carry REVOKED, drive the one with the lowest
  nonce** (`lib.assignRoles`); the keeper that did not send that message waits
  `foreignGraceSeconds` (10 minutes) at every step for the sender's keeper to act, and only then
  does the step itself. The others are marked `superseded` and never touch L1.
- **L1 steps.** Every step first asks the chain where the withdrawal stands (the relayer's
  `readState`: proven by anybody? finalized? relayed? failed?), simulates the transaction, and
  sends only what is missing. A proof somebody else submitted is used
  (`finalizeWithdrawalTransactionExternalProof`). The keeper never has two transactions of its
  own in flight on a chain.
- **Spam.** `exportStatus` is open to anyone, any number of times. The lowest-nonce rule cannot
  be moved by later messages, VALID statuses are ignored, and a record whose first export was
  already REVOKED is ignored, so a flood costs the keeper no L1 gas (test "a flood of
  exportStatus calls…").

Worst case that remains: one duplicate `exportStatus` on L2 when two keepers look in the same
instant. A restart cannot produce a duplicate transaction of the same key: a transaction that
was broadcast and not yet mined holds the key's next nonce, so the restarted keeper either sees
it pending and waits, or (on a node that does not know it) sends one with the same nonce, of
which only one can be mined. (The one gap: the old transaction is mined in the milliseconds
between the keeper's reading of the withdrawal's state and its check for pending transactions;
then a second proof, about 0.24 M L1 gas, is sent. Not observed, not tested.) A crash between a broadcast and the next state write loses that
one transaction's entry in the spend ledger (the 24-hour total is then low by one transaction).

### State file

One JSON file (`EDMA_KEEPER_STATE`, default `/state/keeper-state.json`), written atomically
(temporary file, fsync, rename) after every step, mode 0600, with a lock file beside it (one
keeper per state file; two keepers need two files). Contents, version 1:

| key | meaning |
| --- | --- |
| `identity` | chain ids, exporter, gate, mirror. A state file is refused for any other deployment |
| `checkpoint` | `{ block, hash }` of the last L2 block processed |
| `records` | per exported record: first export, whether L1 can have seen it VALID, revocation block and time, whether an export is awaited, when it became effective on L1, whether the mirror knows it (`l1Known`, last read) |
| `messages` | per `recordId:nonce`: kind, status carried, sender, L2 transaction and block hash, **stage**, what it waits for, attempts per action, next attempt time, the L1 transactions sent for it and their gas |
| `ledger` | every transaction sent in the last 8 days: chain, action, class (`urgent` / `deferrable`), whether it went beyond the ordinary daily limit (`overOrdinary`), hash, worst-case cost, fee paid |
| `totals`, `counters` | cumulative gas, fees, transactions, exports, deliveries, errors, refusals, reorganisations, sweeps |
| `sweep` | result of the last reconciliation |

Stages: `sent` → `proven` → `done`, with `finalized_failed` (replay needed) in between when the
first execution on L1 failed; `superseded`, `ignored` and `lost` are the stages of messages the
keeper does not drive. Deleting the state file is safe: the keeper reads everything again from
the deployment block and finds on chain what was already done (test "a fresh state file leads
to no transaction"); only the spend ledger is lost.

### Retries

A failed L1 step is retried after 15 s, 30 s, 60 s … up to 1 hour. A replay of a failed message
gets a larger gas buffer on top of the estimate with every attempt: 25 %, 50 %, 100 %, 200 %,
400 %. A refusal by a budget rail is not a failure and is re-examined every pass.

### Budget rails

Ordinary rails. Since the work classes (next section) they hold **deferrable** work only; the
daily limit counts everything the key spent, urgent work included.

| rail | default | effect |
| --- | --- | --- |
| `maxL1GasPriceGwei` | 100 | above it no deferrable transaction is sent on L1; below it the keeper still never offers more than the cap as `maxFeePerGas` |
| `maxL1SpendPerDayEth` | 1.0 (0.5 before the Amsterdam re-sizing) | a deferrable transaction whose worst case (gas limit × fee cap), plus the reserve for pending revocations, would take the last 24 hours over the limit is not sent |
| `minL1BalanceEth` | 0.4 (was 0.2) | alarm only (health `degraded`, `edma_keeper_balance_low`) |
| `maxL2GasPriceGwei`, `maxL2SpendPerDayEth`, `minL2BalanceEth` | 10, 0.05, 0.01 | the same on L2 |

The rails sit in the signer the keeper hands to the relayer's functions, so no transaction can
bypass them. A refusal is logged (`REFUSED finalize: …`, `URGENT HELD prove on L1: …`), counted,
shown as the message's `blocker` and as `budget.<chain>.refusing` / `reason` (ordinary rails) or
`budget.<chain>.urgent.held` / `reason` (urgent rails) in health; the work stays queued. A value
of 0 switches a rail off. The daily limit is conservative: a finalize reserves its gas limit
until its receipt is read (≈ 738,000 on the devnet, ≈ 986,000 for a status message at the
Amsterdam floors) and uses far less. **On Ethereum after the Amsterdam fork** (Sepolia since 6 Oct
2026) a revocation took prove 565,082 + finalize 437,043 = 1,002,125 L1 gas and a burn report
535,794 + 645,214 = 1,181,008 (`testnet/README.md` §8.0, §8.1), about twice the earlier figures;
the defaults were doubled accordingly (1.0 ETH a day, alarm below 0.4 ETH). At the 100 gwei cap a
revocation with its burn report (2.18 M gas, 0.22 ETH) fits the 1.0 ETH day about four times; under
a single daily rail the fifth revocation of the day would have waited. That is why revocations
now have rails of their own.

### Work classes: urgent revocations, deferrable everything else

| class | what | rails |
| --- | --- | --- |
| **urgent** | a revocation of a record that **Ethereum knows** (the mirror holds it: `PoVMirror.isKnown`): its `exportStatus` on L2 and the prove / resolve / finalize / replay of its REVOKED message on L1 | its own gas price cap (`maxL1UrgentGasPriceGwei`) and the **emergency ceiling** (`maxL1UrgentSpendPerDayEth`); the balance. **Never held by the ordinary daily limit** |
| **deferrable** | burn reports (`reportBurned` on L2, its L1 steps), and a revocation of a record Ethereum never received | the ordinary rails above, and it must leave the **reserve** of the pending urgent work alone |

- **Why "Ethereum knows" is part of it.** A record the mirror never received reads not-valid on L1,
  so carrying its revocation protects nobody; and records can be made, exported and revoked with
  L2 gas only, so without this condition anybody able to do that could make the keeper spend up to
  the emergency ceiling instead of the ordinary limit. Such a revocation is still carried, as
  deferrable work. The keeper reads `isKnown` before each export and at every pass for a tracked
  message: when the record is relayed to L1 later, its revocation is urgent from the next pass on
  (test "a revocation of a record Ethereum never received is deferrable …").
- **Order.** Every pass handles urgent work first: the exports on L2 before `reportBurned`, the L1
  steps of revocations before those of burn reports, records known on L1 first and the oldest
  revocation first. With one transaction in flight per key, a burn report can delay a revocation
  that becomes actionable while the report's transaction is pending by one transaction at most.
- **Urgent beyond the ordinary budget: an alarm, not a stop.** An urgent transaction that takes the
  last 24 hours past `maxL1SpendPerDayEth` is sent; its ledger entry is marked `overOrdinary`, the
  log says `URGENT OVER BUDGET on L1: …`, health turns `degraded` with "URGENT spending on L1 went
  beyond the ordinary daily limit …", and `edma_keeper_urgent_over_budget{chain}` is 1 for 24 hours
  (alert `KeeperUrgentOverBudget`). Deferrable work waits until the day has room again.
- **The emergency ceiling** is a hard stop for everything the key spends in 24 hours, against a
  runaway loop (a message retried without end, a bug); it is not a budget. Reached, revocations wait:
  `URGENT HELD …` in the log, "URGENT: N revocation(s) waiting, the oldest revoked S s ago; held on
  L1: …" in health, `edma_keeper_urgent_held{chain,reason="ceiling"}` 1 (alert `KeeperUrgentHeld`,
  critical). It does not protect against a stolen key: that is what keeping the key's balance
  modest does.
- **Gas price.** Urgent work may pay up to `maxL1UrgentGasPriceGwei` and never offers more as
  `maxFeePerGas`. Above it, revocations wait and the keeper alarms as for the ceiling, with
  `reason="gas_price"`, the number waiting and the age of the oldest
  (`edma_keeper_urgent_pending`, `edma_keeper_urgent_oldest_age_seconds`).
- **Reserve.** A deferrable transaction is sent only if the daily limit and the balance still hold
  `reserve = (pending urgent items) × l1UrgentReserveGas × current gas price` after it. Pending
  urgent items on L1 are the revocations not yet effective there (counted from the revocation on
  L2, before the export, so a report cannot slip in between); on L2 the records awaiting their
  `exportStatus` (`l2UrgentReserveGas`). The full amount is reserved per revocation whatever its
  stage (a conservative choice). Shown as `budget.<chain>.urgent.reserveEth` and
  `edma_keeper_urgent_reserve_ether`.
- **Restart.** The class and the `overOrdinary` mark are in each ledger entry of the state file, so
  the urgent spend, the over-budget flag and the ceiling count survive a restart (test "… the flag
  survives a restart for 24 hours"). Ledger entries written before the classes count as deferrable.

| option | default | derivation |
| --- | --- | --- |
| `maxL1UrgentGasPriceGwei` | 500 (never below `maxL1GasPriceGwei`) | 5 × the ordinary cap: a revocation then costs 1,002,125 gas × 500 gwei ≈ 0.50 ETH |
| `maxL1UrgentSpendPerDayEth` | 5.0 (never below `maxL1SpendPerDayEth`) | 5 × the ordinary day: ≈ 49 revocations a day at 100 gwei, ≈ 9 at the 500 gwei urgent cap — a mass revocation in the hundreds at the low prices Sepolia shows, and a bounded loss if something loops |
| `l1UrgentReserveGas` | 1,100,000 | one revocation on Amsterdam (1,002,125 gas) + 10 % |
| `maxL2UrgentGasPriceGwei`, `maxL2UrgentSpendPerDayEth` | 100, 0.5 | 10 × the ordinary L2 rails (an `exportStatus` is ≈ 209,075 L2 gas + its L1 data fee) |
| `l2UrgentReserveGas` | 250,000 | one `exportStatus` (209,075) + 20 % (the L1 data fee is not in it) |

Left unset, an urgent value is the default above, raised to the ordinary value when that is higher,
and off (0) when the ordinary rail is off; given explicitly it must be 0 (off) or at least the
ordinary value (the keeper refuses to start otherwise): urgent work never meets a tighter rail than
deferrable work.

**What each setting sustains**, in revocations a day (1,002,125 L1 gas each; burn reports
1,181,008): limit ÷ cost, rounded down; in practice up to one fewer, because the last transaction
is checked at its gas limit × fee cap before its receipt shows what it used:

| setting | at 1 gwei | at 10 gwei | at 100 gwei | at 500 gwei |
| --- | ---: | ---: | ---: | ---: |
| cost of one revocation | 0.0010 ETH | 0.010 ETH | 0.100 ETH | 0.501 ETH |
| ordinary day `maxL1SpendPerDayEth` 1.0 — burn reports (deferrable) | 846 | 84 | 8 | (above the 100 gwei cap) |
| ordinary day 1.0 — revocations, if they were held by it (before this change) | 997 | 99 | 9 (4 with a burn report each) | — |
| emergency ceiling `maxL1UrgentSpendPerDayEth` 5.0 — revocations | 4,989 | 498 | 49 | 9 |
| reserve: pending revocations that hold back all deferrable work of a fresh 1.0 ETH day (1,100,000 gas each) | 909 | 90 | 9 | — |
| balance at the 0.4 ETH alarm level | 399 | 39 | 3 | 0 |

On L2, the ordinary 0.05 ETH day carries ≈ 23 exports at the 10 gwei cap and the 0.5 ETH ceiling
≈ 239 at 10 gwei, ≈ 23 at the 100 gwei urgent cap (EDMA L2's price is far below a gwei).
The real limit in a mass revocation is usually the **key's balance**: fund it for the volume
("Funding" below), and treat `KeeperUrgentOverBudget` as the prompt to check the balance.

### When a revocation counts as delivered

A message is done when the L1 messenger holds it as successful, or when the mirror's **stored**
status for the record is REVOKED (`storedStatusOf`) or the mirror has seen a nonce at least as
high as the message's (`lastNonce`) — that is, when another message did the job. The keeper then
stops spending on it.

`storedStatusOf`, not `statusOf`: the mirror's `statusOf` / `isValid` / `getRecord` also read
REVOKED for a record that a newer mirrored record of the same subject supersedes, although no
status message was ever delivered for it. A record that is REVOKED on the gate while its stored
status on L1 is VALID therefore still gets its status message carried, superseded or not (tested
in `keeper.bridge.test.js`); the reconciliation sweep compares the gate with `storedStatusOf` too,
so a superseded VALID record is "in sync", not "inconsistent".

### EDM burns (optional: `EDMA_KEEPER_REPORT_BURNS=1`)

With `L2EDM` as BurnReserve's EDM (script/bridge), a buyback burns EDM in supply on L2 and
`L2EDM.totalBurned` grows; `L1EDMBurnLedger` on Ethereum learns the total only from an L2→L1
message, `L2EDM.reportBurned(minGasLimit)`, which anybody may send. After a `BuybackClosed` event
of the BurnReserve (and in every sweep) the keeper sends `reportBurned(400000)` when `totalBurned`
is above `lastReportedBurned`, then carries the report to L1 like a revocation (prove, resolve,
finalize, replay), under the same budget rails (`reportBurned` counts against the L2 budget, the
L1 steps against the L1 budget). It also carries reports somebody else sent. The ledger keeps the
highest value, so only the highest report not yet on L1 is driven; lower ones end "done" without
any L1 transaction (`doneBy: "a higher report"`). Done = `L1EDMBurnLedger.burnedOnL2() ≥` the
reported total. Refuses to start with the option on and no L2EDM, no burn ledger or no BurnReserve
address.

### Bridge alerts (`EDMA_KEEPER_BRIDGE_CHECKS`, on by default when the addresses are known)

Every pass, read-only:

- `L1EDSD.totalSupply()` against `L2StandardBridge.deposits(EDSD, L1EDSD)` (the USDvf the L2 bridge
  holds for L1EDSD). Supply above escrow means USDvf on Ethereum is not fully backed: health
  **failing**, alert `l1edsd_supply_exceeds_escrow`.
- Every L2→L1 bridge withdrawal of USDvf or L2EDM (`ERC20BridgeInitiated` of the L2StandardBridge)
  is watched until it is relayed; one that was finalized and **failed** in the L1 messenger (for
  example while L1EDSD was paused) raises `bridge_message_failed` (health degraded) until somebody
  replays it. The keeper does not relay users' withdrawals.

USDvf closed loop (decision D-30): until the admin Safe calls `EDSD.openTransfers()` no USDvf can
reach the L2StandardBridge and no L1EDSD exists; the deployment file then has `bridge.L1EDSD:
null`. With no L1EDSD address the keeper makes no supply check (`bridge.check.l1EdsdSupply` and
`escrow` are null) and watches EDM withdrawals only in practice; nothing else changes and no
configuration is needed. After the opening, deploy L1EDSD, record it (or set
`EDMA_KEEPER_L1_EDSD`) and restart the keeper.

Alerts are in `/status` (`bridge.alerts`, `bridge.check`), `/healthz` and the metric
`edma_keeper_bridge_alerts{kind=…}`; burn reports in `bridge.burns` and
`edma_keeper_burn_reports_sent_total` / `…_delivered_total`.

## What it guarantees, and what it cannot

Given a funded key, reachable RPCs and a running proposer, every revocation of an exported
record that is visible on L2 at the safety level is exported once and carried to the mirror,
across restarts, without a privileged key.

It cannot:

- **Make a revocation effective on L1 faster than the withdrawal path allows.** The path is:
  the export becomes safe → the proposer proposes a block at or after it → prove → the game
  resolves and `disputeGameFinalityDelaySeconds` passes, and `proofMaturityDelaySeconds` passes
  since the proof → finalize.

  | network | delays | source | revocation → effective on L1 |
  | --- | --- | --- | --- |
  | local devnet (L1 900, L2 741) | game type 254 with `maxClockDuration` 0; `proofMaturityDelaySeconds` 12; `disputeGameFinalityDelaySeconds` 6; a proposal about every 30 s; L1 blocks of 6 s | read from the portal by the keeper at start (`l1.transport` in `/status`); `script/relay/README.md`, "What the local devnet does and does not do"; `deployments/devnet/relay-log.json` (`config`) | **138 s measured** (live run below) |
  | local rehearsal of the testnet launch (`testnet/`: op-contracts v9.0.0, L1 7409, L2 7410) | permissioned **type-5** super-root games, resolved in the transaction that creates them (no game clock); `proofMaturityDelaySeconds` 12, `disputeGameFinalityDelaySeconds` 6 | `testnet/README.md` §5 (row G), §6.4 | **92–115 s measured** (three runs) |
  | Sepolia / mainnet on op-contracts v9.0.0 (what op-deployer v0.9.0 deploys), type-5 games, standard values | no game clock; finality delay 3.5 days (from the game's resolution = its creation), proof maturity 7 days (from the proof); proposer once an hour | `testnet/README.md` §6.4; `script/relay/README.md`, "What differs on Sepolia"; `docs/EDMA_L2_Testnet_Migration_Plan.md` §5.2 (proposal interval) | **max(proof maturity, finality delay) = 7 days** after a proof sent right after the proposal that covers the export, plus up to an hour for that proposal |

  The migration plan's "at least 4 days" (R1, D5) assumed the per-chain minimum delays of a later
  release (v10); op-contracts v9.0.0 does not have them (`testnet/README.md` §6.4). Which values
  EDMA's Sepolia deployment gets is decision D5 and is open. The keeper reads the two portal
  delays at start and prints them (`l1.transport` in `/status`); trust that line. The 7 days were
  not observed: only the rehearsal's 12 s / 6 s clocks were.
- **Deliver while the rollup's L1 contracts are paused.** Proving, finalizing and relaying all
  revert during a pause (`SuperchainConfig.paused()`). The keeper still exports on L2, sends
  nothing on L1 (no gas is burned on reverts), reports `l1.paused` and `degraded`, and carries
  on when the pause ends. During the pause a revoked record reads VALID on L1 and the mirror
  gives no sign of it (spec §2.4.5).
- **Work without a proposal.** With permissioned proofs only EDMA's proposer can create a game.
  If it is down the message stays `sent` with the blocker "no usable dispute game covers L2
  block N yet"; the alert on the age of the oldest pending revocation is what catches this.
- **Defend a proposal.** It resolves a game whose clock has run out if nobody else did within
  `resolveGraceSeconds`; it never makes a move in a game. If the game is lost it proves again
  against a later one and the wait starts again. On op-contracts v9 with type-5 games there is
  nothing to resolve or defend (they resolve at creation); an invalid proposal is stopped only by
  the Guardian blacklisting the game, and the keeper then proves again against another one.
- **Act on what it cannot see.** A revocation that is not yet at the safety level does not exist
  for it. An L2 node that serves wrong or incomplete logs makes it miss events until the next
  sweep; a node that lies about state can make it prove nothing wrong (proofs are checked
  against the game's root claim and by the portal) but can keep it idle.
- **Recover a `lost` message** (finalized on L1, neither executed nor recorded as failed). This
  cannot happen for messages to the mirror (it needs an unsafe target), and the keeper only
  reports it.

**Consumers on L1 must therefore not treat the mirror as real-time.** Between a revocation on
L2 and its arrival lie the delays above even with a perfect keeper. A contract that pays out on
`mirror.isValid` should (a) wait its own period after `mirror.receivedAt(recordId)` before
acting — `src/export/examples/PoVGatedEscrowExample.sol` shows the pattern with `releaseDelay`
(its "PROTECTION TWO — wait"); the delay must be longer than the withdrawal path plus the
keeper's reaction time to be worth anything, and it narrows the window without closing it —
and (b) read `paused()` on the address `mirror.MESSENGER()` returns and refuse to act while it
is true (the example does: `EscrowMessengerPaused`, its "PROTECTION THREE").

## Cost per revocation

**On Ethereum today (after the Amsterdam fork, live on Sepolia since 6 Oct 2026) a revocation
costs about 1.0 M L1 gas:** prove 565,082 + finalize 437,043 = **1,002,125** L1 gas, measured on a
local post-Amsterdam L1 with op-contracts v9.0.0 (`testnet/README.md` §8.0, §8.1; no game
resolution on v9). The finalize needs a gas *limit* of ≈ 986,000 for a status message at the
`MIN_STATUS_GAS_LIMIT` of 250,000 (§ Budget rails). At 10 gwei that is ≈ 0.010 ETH a revocation,
at 30 gwei ≈ 0.030 ETH. On L2 the keeper pays one `exportStatus` (≈ 209,075 gas plus the L1 data
fee). A burn report costs 535,794 + 645,214 = 1,181,008 L1 gas on the same L1.

The rest of this section is the **pre-Amsterdam** record (the devnet's L1 does not apply
Amsterdam's pricing): L1 gas, from the measured devnet run in `deployments/devnet/relay-log.json` (the one status
message in it, `status of 0x5a75cc43…c79865`) and from the keeper's own live run below:

| transaction | gas used (relay log, 1 Dec 2026) | gas used (keeper live run) | gas limit needed |
| --- | --- | --- | --- |
| `proveWithdrawalTransaction` | 211,048 | 240,128 | estimate (the size of the storage proof varies: 211,048–241,103 in the relay log) |
| `finalizeWithdrawalTransactionExternalProof` (executes `receiveStatus`, 23,952 gas inside the mirror) | 186,879 | 186,891 | 737,906 (estimate 550,325 from the estimation address + 25 % + 50,000) |
| **per revocation** | **397,927** | **427,019** | |
| `resolveClaim(0,0)` + `resolve()`, once per dispute game, only if no challenger resolves it | 123,645 + 90,018 = 213,663 | 123,645 + 72,918 = 196,563 | |
| **per revocation when the keeper also resolves the game** | **611,590** | **623,582** | |

Several revocations exported before the same proposal share one game, so the resolve cost is
per game, not per revocation. On op-contracts v9.0.0 (rehearsal, type 5: no resolve;
`testnet/README.md` §8.1) a revocation took prove 272,209 + finalize 245,803 = **518,012** L1 gas
(finalize gas limit sent 966,021), and a burn report 299,967 + 291,134 = 591,101. So before
Amsterdam a revocation cost about 0.40–0.43 M L1 gas, 0.61–0.62 M when the keeper also resolves
the game: at 10 gwei 0.0043 and 0.0062 ETH for the live run's figures, at 30 gwei 0.0128 and
0.0187 ETH. These pre-Amsterdam figures understate today's cost by about half (above). On L2 the keeper pays one `exportStatus`:
209,075 gas in the live run, plus the L1 data fee of a 68-byte calldata transaction.

The daily spend rail counts the worst case of a transaction until its receipt is read: for the
finalize that is its gas limit, 737,947 in the devnet live run (pre-Amsterdam), four times what
it used; ≈ 986,000 for a status message at today's floors.

## Running it

Nothing runs on the host (see `scripts/docker-hardhat.sh` for why). From `packages/contracts`:

```bash
script/keeper/run.sh -- --once                       # one pass; exit 0 nothing pending, 3 work remains, 1 error
script/keeper/run.sh -- --once --sweep               # one pass with the full reconciliation
script/keeper/run.sh --port 9464 --detach --         # long-running; health on 127.0.0.1:9464
docker logs -f edma-keeper
curl -s http://127.0.0.1:9464/status                 # or /healthz, /metrics
docker stop edma-keeper && docker rm edma-keeper     # SIGTERM: finishes the pass, saves, exits 0

# or as a Compose service next to the devnet
cd script/keeper && docker compose -p edma-keeper -f docker-compose.keeper.yml up -d
```

`--once` is for a scheduler: on a public network a revocation takes days, and a pass every few
minutes from cron does the same as the long-running process, with all state in the file.

### Configuration

Environment variables, or a JSON file named by `EDMA_KEEPER_CONFIG` / `--config` with the keys
in the second column; the environment wins over the file, the command line over both. The file
must not contain keys (it is refused if it does).

```json
{
  "l1Rpc": "http://l1-node:8545",
  "l2Rpc": "http://op-geth:8545",
  "deployment": "/deployments/testnet/addresses.json",
  "stateFile": "/state/keeper-state.json",
  "safety": "safe",
  "maxL1GasPriceGwei": "60",
  "maxL1SpendPerDayEth": "0.25",
  "minL1BalanceEth": "0.5",
  "resolveGraceSeconds": 3600
}
```

| variable | JSON key | default | meaning |
| --- | --- | --- | --- |
| `EDMA_L1_RPC_URL`, `EDMA_L2_RPC_URL` | `l1Rpc`, `l2Rpc` | `http://l1:8545`, `http://l2:8545` | RPC endpoints. The L2 node must serve `eth_getProof` for the block of a proposal (an archive node, or a proof window that covers the proposal interval) |
| `EDMA_ADDRESSES` | `deployment` | `/deployments/devnet/addresses.json` if present | the deployment file (`export.exporter`, `export.mirror`, `export.l1.messenger`, `contracts.PoVGate`, `blockNumber`) |
| `EDMA_KEEPER_EXPORTER`, `_GATE`, `_MIRROR`, `_L1_MESSENGER`, `_PORTAL`, `_START_BLOCK` | `exporter`, `gate`, `mirror`, `l1Messenger`, `portal`, `startBlock` | from the deployment file | explicit addresses |
| `EDMA_KEEPER_STATE` | `stateFile` | `/state/keeper-state.json` | state file |
| `EDMA_KEEPER_STATUS_FILE` | `statusFile` | `keeper-status.json` beside the state file | health as JSON, rewritten every pass |
| `EDMA_KEEPER_SAFETY` | `safety` | `safe` | `latest`, `safe`, `finalized` or a number of confirmations |
| `EDMA_KEEPER_POLL_SECONDS` | `pollSeconds` | 6 | pause between passes |
| `EDMA_KEEPER_SWEEP_SECONDS` | `sweepIntervalSeconds` | 3600 | reconciliation interval; 0 = only with `--sweep` |
| `EDMA_KEEPER_FOREIGN_GRACE_SECONDS` | `foreignGraceSeconds` | 600 | how long somebody else's message is left to its sender's keeper, per step |
| `EDMA_KEEPER_RESOLVE_GAMES`, `EDMA_KEEPER_RESOLVE_GRACE_SECONDS` | `resolveGames`, `resolveGraceSeconds` | true, 120 | resolve a game whose clock has run out if nobody did within the grace period (0 on the devnet, where no challenger runs) |
| `EDMA_KEEPER_MAX_L1_GAS_PRICE_GWEI`, `_MAX_L1_SPEND_PER_DAY_ETH`, `_MIN_L1_BALANCE_ETH` and the three `…L2…` | `maxL1GasPriceGwei`, `maxL1SpendPerDayEth`, `minL1BalanceEth`, `maxL2…`, `minL2…` | 100, 1.0, 0.4; 10, 0.05, 0.01 | the ordinary rails: see "Budget rails" |
| `EDMA_KEEPER_MAX_L1_URGENT_GAS_PRICE_GWEI`, `_MAX_L1_URGENT_SPEND_PER_DAY_ETH` | `maxL1UrgentGasPriceGwei`, `maxL1UrgentSpendPerDayEth` | 500, 5.0 (never below the ordinary value; 0 = off) | the gas price cap and the emergency ceiling of urgent work (revocations): see "Work classes" |
| `EDMA_KEEPER_L1_URGENT_RESERVE_GAS` | `l1UrgentReserveGas` | 1100000 | L1 gas held back from deferrable work per revocation not yet on L1 (0 = no reserve) |
| `EDMA_KEEPER_MAX_L2_URGENT_GAS_PRICE_GWEI`, `_MAX_L2_URGENT_SPEND_PER_DAY_ETH`, `_L2_URGENT_RESERVE_GAS` | `maxL2UrgentGasPriceGwei`, `maxL2UrgentSpendPerDayEth`, `l2UrgentReserveGas` | 100, 0.5, 250000 | the same for the `exportStatus` of a revocation on L2 |
| `EDMA_KEEPER_GAS_BUFFER_PERCENT`, `_MAX_GAS_BUFFER_PERCENT` | `gasBufferPercent`, `maxGasBufferPercent` | 25, 400 | buffer on the gas estimate of finalize and replay; the cap for replays |
| `EDMA_KEEPER_BACKOFF_BASE_SECONDS`, `_BACKOFF_MAX_SECONDS`, `_TX_TIMEOUT_SECONDS` | | 15, 3600, 300 | retries |
| `EDMA_KEEPER_STATUS_GAS_LIMIT` | `statusGasLimit` | the exporter's `MIN_STATUS_GAS_LIMIT` (250,000 since the Amsterdam re-sizing) | `minGasLimit` of the status message |
| `EDMA_KEEPER_HTTP_PORT`, `EDMA_KEEPER_HTTP_HOST` | `httpPort`, `httpHost` | 9464, 127.0.0.1 | health endpoint (0 = off; `run.sh` and the compose file bind 0.0.0.0 inside the container and publish on 127.0.0.1) |
| `EDMA_BRIDGE_ADDRESSES` | `bridgeFile` | — | `bridge-addresses.json` of script/bridge (L1EDSD, L2EDM, ledger); else a `bridge` section of the deployment file |
| `EDMA_KEEPER_EDSD`, `_L1_EDSD`, `_L2_EDM`, `_BURN_RESERVE`, `_L2_STANDARD_BRIDGE` | `edsd`, `l1Edsd`, `l2Edm`, `burnReserve`, `l2StandardBridge` | bridge file / deployment file; the predeploy `0x4200…0010` | explicit addresses |
| `EDMA_KEEPER_REPORT_BURNS`, `_BURN_REPORT_GAS_LIMIT` | `reportBurns`, `burnReportGasLimit` | false, 400000 | the EDM burn duty (above); the gas limit must be ≥ `L2EDM.MIN_REPORT_GAS_LIMIT` (400,000) |
| `EDMA_KEEPER_FINALIZE_GAS` | `finalizeGas` | `estimate` | `floor`: finalize with the least gas limit the portal accepts (relay.js `--finalize-gas floor`), a test of the senders' floors for rehearsals; a message that fails there is replayed with the estimate. Not for production |
| `EDMA_KEEPER_BRIDGE_CHECKS` | `bridgeChecks` | true | the bridge alerts (above) |
| `EDMA_KEEPER_KEY` or `EDMA_KEEPER_KEY_FILE` | — | devnet only: account 18 of the public test mnemonic | the key, for both chains. `EDMA_KEEPER_L1_KEY` / `EDMA_KEEPER_L2_KEY` (and `…_FILE`) give two different keys |

## Operations

**Key.** One fresh key, used for nothing else, funded on L1 and L2. It needs no role and must
not be given one. Give it as a file (`EDMA_KEEPER_KEY_FILE`, a Docker secret) rather than as a
variable. The keeper never prints it: logs, the state file, the status file and the HTTP
endpoints carry addresses and transaction hashes only, RPC URLs are reduced to scheme and host,
and error messages are scrubbed of the key and the full URLs (test "no secret reaches the
log…"). If the key leaks, the loss is its balance; nothing in the protocol can be done with it.
Do not share the key with the relayer or any other service: the keeper relies on being the only
sender of its key's transactions.

**Funding.** Per revocation about 0.43 M L1 gas before Amsterdam, about 1.0 M on Ethereum after it (§ Budget rails), 0.62 M if the keeper resolves the game on the older contracts (table
above), and one L2 transaction of about 0.21 M L2 gas. Keep `minL1BalanceEth` at a few days of the expected volume at
the gas price cap, and `maxL1SpendPerDayEth` at what a normal day of burn reports and revocations
may cost. A mass revocation is **not** spread over days by that limit any more: revocations go
on up to the emergency ceiling (`maxL1UrgentSpendPerDayEth`, 5.0 ETH a day by default) or until
the balance cannot pay the next transaction. Hold enough for the revocations you must be able to
carry in a day at the urgent price cap (about 0.1 ETH each at 100 gwei), and keep the balance
modest otherwise: it is all a stolen key can lose. On the devnet account 18 is pre-funded on
both chains.

**Monitoring.** `GET /healthz` → `{status, failing, problems}`: 200 for `ok` and `degraded`, 503
for `failing` (the last three passes failed, or no pass completed for a minute or five poll
intervals). `GET /status` → the full document (also in the status file): last L2 block
processed and lag, pending messages with their stage and what each waits for, the oldest
pending revocation and its age, balances on both chains, budget state with the reason of a
refusal, the last sweep's drift, counters. `GET /metrics` → the same as Prometheus text.

Alerts worth setting:

| alert | condition | means |
| --- | --- | --- |
| keeper down | `up == 0`, or `edma_keeper_status == 2`, or `time() - edma_keeper_last_tick_timestamp_seconds > 300` | no passes: revocations are not travelling |
| revocation stuck | `edma_keeper_oldest_pending_revocation_age_seconds` above the network's withdrawal path plus a margin (devnet: 10 minutes; public network: the delays above + 6 hours) | proposer down, L1 paused, budget exhausted, or the keeper cannot send |
| export stuck | `edma_keeper_records_awaiting_export > 0` for 15 minutes | the L2 leg fails: L2 balance, L2 rail, RPC |
| refusing | `edma_keeper_budget_refusing == 1` for more than an hour | gas price above the ordinary cap, or the daily limit is used up: deferrable work (burn reports) waits |
| revocations held (`KeeperUrgentHeld`, critical) | `edma_keeper_urgent_held{chain,reason} == 1` for 10 minutes (`reason` `gas_price`, `ceiling`, `balance`; 1 only while urgent work is pending) | revocations wait: price above the urgent cap, emergency ceiling reached, or no balance; `edma_keeper_urgent_pending`, `edma_keeper_urgent_oldest_age_seconds` say how many and how old |
| urgent over budget (`KeeperUrgentOverBudget`) | `edma_keeper_urgent_over_budget == 1` | revocations took the last 24 hours beyond the ordinary daily limit; the keeper keeps sending them; check they are real and the key is funded |
| low balance | `edma_keeper_balance_low == 1` | fund the key |
| L1 paused | `edma_keeper_l1_paused == 1` | the rollup is paused: no revocation can reach L1; consumers should be told |
| drift | `edma_keeper_sweep_drift{kind="inconsistent"} > 0`; `{kind="stale_unsent"}` or `{kind="undelivered"}` > 0 in two consecutive sweeps | the mirror disagrees with the gate in a way the keeper did not repair |
| errors | `increase(edma_keeper_l1_action_errors_total[1h]) > 3`, `increase(edma_keeper_reorgs_total[1d]) > 0` | failing L1 transactions; an L2 reorganisation below the safety level |
| L2 lag | `edma_keeper_l2_lag_blocks` far above the usual safe-head distance | the L2 node is behind, or its safe head is stuck (batcher) |

**What the sweep reports.**

| kind | meaning | what the keeper does |
| --- | --- | --- |
| `stale_unsent` | the gate says REVOKED, the last status sent says VALID | queues `exportStatus` (same pass) |
| `undelivered` | REVOKED was sent by somebody, is not on L1, and the keeper tracked no message for it | tracks the message and drives it after the grace period |
| `in_flight` | REVOKED was sent and the keeper is driving it | nothing; not counted as drift |
| `not_on_l1` | the record was exported and never relayed, and is VALID on L2 | nothing: relaying records is the relayer's job |
| `inconsistent` | REVOKED on L1, not on L2 | nothing; must not happen — investigate |

**Running two.** Two keepers with two keys and two state files are safe and give redundancy:
the second sends nothing unless the first fails to act for `foreignGraceSeconds`. The cost of
redundancy is at most one duplicate `exportStatus` per revocation on L2.

**Upgrades of the rollup contracts.** The L1 leg is the relayer's code and shares its limits
(`../relay/README.md`, "Contract version"): `OptimismPortal2` with dispute games, both
generations — the October 2024 contracts (the devnet: output-root games, live run below) and
op-contracts v9.0.0 (the testnet release: `AnchorStateRegistry`, type-5 super-root games keyed by
L2 timestamp). Both are rehearsed: on the v9 rehearsal chain the keeper delivered a revocation
(`storedStatusOf` REVOKED 92–115 s after the L2 revocation with the short clocks) and an EDM burn
report, with no shim (`testnet/README.md` §5, rows G and J). A later release (v10) is not
covered: run `--once` against it first, which exercises every read before anything is sent only
as far as the first proof.

## Who runs it, and who pays (open: O-20)

The code makes the question answerable, it does not answer it. What the decision has to settle:

- **Who operates the default keeper.** EDMA is the obvious first operator (it also runs the
  proposer, without which nothing can be proven anyway). The keeper needs no trust: anybody can
  run a second one, and the contracts cannot tell them apart.
- **Who pays the L1 gas.** About 1.0 M L1 gas per revocation on Ethereum after the Amsterdam
  fork (0.43–0.62 M on the pre-Amsterdam devnet; § Cost per revocation), forever, for records of
  every application. Options: EDMA pays as a cost of the export feature; the application whose owner
  revoked is charged off-chain; or the party at risk on L1 (the counterparty of an escrow) runs
  its own keeper for the records it cares about. The contracts have no fee for exports or
  revocations today, and decision "no PoV usage fee" stands.
- **What is promised.** "A keeper for revocations is a condition for mainnet" (spec §15, O-20).
  A promise to L1 consumers needs a number: the withdrawal path of the deployed network plus
  the alert thresholds above, and a statement of what happens during a pause.
- **Budget policy.** Since the work classes a revocation is no longer held by the daily limit
  (spec D-28): what is left to decide is the emergency ceiling and the urgent gas price cap (the
  defaults are sized above), how much the key holds, and who is paged by `KeeperUrgentHeld` and
  `KeeperUrgentOverBudget`.

## Tests

```bash
# from edma-contracts/
scripts/docker-hardhat.sh --only "src test script" -- test test/keeper/keeper.lib.test.js test/keeper/keeper.chain.test.js test/keeper/keeper.bridge.test.js
```

`keeper.bridge.test.js` (real gate, exporter, mirror, `EDSD`, L1EDSD, L2EDM, L1EDMBurnLedger,
BurnReserve and two pairs of mock messengers / StandardBridges): a superseded record whose
`statusOf` already reads REVOKED still gets its revocation proven and finalized; the sweep reads
`storedStatusOf`; a buyback → `reportBurned` → ledger on L1, a second buyback, reports sent by
somebody else (only the highest is driven), the L2 spend rail stopping a report; work classes:
in one pass a revocation's L1 steps go before a burn report's, and a burn report leaves the
daily budget and the balance that a pending revocation needs (the reserve); a USDvf
withdrawal that fails on L1 while L1EDSD is paused raises an alert that clears after the replay;
L1EDSD supply above the escrow is a failing alert; the pure helpers.

`keeper.lib.test.js` needs no chain: amounts, configuration, state file, lock, budget rails,
backoff, message selection, drift classification, health, Prometheus text, the bridge to the
relayer, and the state → action mapping of the OP Stack transport with the relayer's functions
stubbed. `keeper.chain.test.js` runs the keeper against the real gate, exporter and mirror on
the Hardhat network; the two messengers are `MockCrossDomainMessenger`, and the portal's stages
are modelled by `test/keeper/_mock-transport.js` (a proof is an on-chain marker, so that it
survives a simulated crash). Covered there: one export and a REVOKED mirror; a record never
exported; a record first exported already revoked; a flood of exports; a kill at seven points
(including right after a broadcast, before anything is saved); a lost state file; two keepers
taking turns, truly concurrent, and one taking over after the grace period; somebody else's
proof; three reorganisation cases; every budget rail, including the work classes (separate
urgent and ordinary gas price caps, a revocation passing the ordinary daily limit with its alarm
and the flag surviving a restart, the emergency ceiling stopping it, a revocation of a record not
on L1 being deferrable until the record arrives, the same on L2); the L1 pause; replay with more gas after
a failed replay; an RPC failure; game resolution; the sweep; the status file and the HTTP
endpoint; secrets.

Not covered by the Hardhat tests, because the mock has no portal: the production L1 leg
(`transport-op.js` with the real relayer functions). Its mapping is unit-tested with stubs, the
relayer functions it calls are tested against fixtures of both portal generations
(`test/relay/generations.test.js`), and it ran on the devnet (below) and on the op-contracts v9
rehearsal chain (`testnet/README.md`).

## Live run on the devnet

Run on 1 Dec 2026 against the running devnet (L1 chain 900, L2 chain 741; nothing was reset,
redeployed or restarted). The keeper ran as `script/keeper/run.sh --state <dir> --name
edma-keeper-live --port 19464 --detach --env EDMA_KEEPER_RESOLVE_GRACE_SECONDS=0 --` with the
default key (account 18 of the test mnemonic, `0xdD2FD4581271e230360230F9337D5c0430Bf44C0`,
pre-funded on both chains, never used before: nonce 0 on both; nothing was funded from the
deployer), safety level `safe`, default rails. The record was
`0x1297a649bf388223987be3aa70bbbdc8701078d52ff2e917aad55ad90b513d96`, exported and VALID on L1
since the devnet's demo. It was revoked with `devnet-revoke.js` as its application owner
(`0xf39F…2266`, account 0), one transaction; everything after that was the keeper.

| time (UTC) | since the revocation | what | transaction |
| --- | --- | --- | --- |
| 15:26:54 | 0 | `PoVGate.revoke`, L2 block 5679 (by the helper, as the application owner) | `0xa2716e47291c9288bf2410e3b01da6e9f7842358ed64aafe62715cf25f87b8e8` |
| 15:27:14 | 20 s | block 5679 is `safe`; the keeper sends `exportStatus`, mined in L2 block 5690, 209,075 gas | `0x25a9295c842156c84e77cd62ed8a06c6abb113df6d6df1a4a89fa09594765c5c` |
| 15:27:37 | 43 s | block 5690 is `safe`; the message is tracked: "no usable dispute game covers L2 block 5690 yet" | |
| 15:28:23 | 89 s | game 380 (L2 block 5698) exists; `proveWithdrawalTransaction`, L1 block 1895, 240,128 gas | `0x6ba73c96a085f6f9ebd7c03d2626801a12554608d7ebaefda569e3fbead23bd4` |
| 15:28:46 | 112 s | the proof has matured (12 s); nobody resolved the game: `resolveClaim(0,0)`, L1 block 1899, 123,645 gas | `0xae4526f77a492b2ec2133528d3bb46a046a46e0d49d26e779927a85181140f7b` |
| 15:28:51 | 117 s | `resolve()`, L1 block 1900, 72,918 gas | `0x03d9d82ddbef5fa0171829feda8eb4f45fc0fb411cf18f19ded0d5045dc56cdb` |
| 15:29:08 | 134 s | the 6 s after resolution are over; `finalizeWithdrawalTransactionExternalProof` (gas limit 737,947), L1 block 1903 at 15:29:12, 186,891 gas, `RelayedMessage` | `0x882d15d20d8ec9ebaf5637076ec59f07f9cd9e9e0dfe43cedd259d768d99f24c` |
| 15:29:12 | **138 s** | `mirror.isValid(recordId) == false`, status REVOKED, `lastNonce` 2 | |

- **Time from the L2 revocation to `mirror.isValid == false`: 138 s** by block timestamps (L2
  block 5679 → L1 block 1903); 135.5 s of wall clock from the moment the helper saw the
  revocation mined to the first poll (every second) that read `false`.
- **L1 gas: 623,582** in four transactions (prove 240,128, resolve 123,645 + 72,918, finalize
  186,891), 0.000623582 ETH at the devnet's 1 gwei. Without the game resolution: 427,019.
  L2: 209,075 gas.
- One export, one proof, one finalization; no error, no retry, no budget refusal
  (`counters`: `exportsSent` 1, `l1Actions` 3, `l1ActionErrors` 0, `delivered` 1, `reorgs` 0).
- Where the 138 s went: 20 s for the revocation to become safe, 23 s for the export to become
  safe, 46 s for a proposal covering it, 4 s per L1 transaction (blocks of 6 s), 12 s of proof
  maturity, 6 s of game finality delay, and the keeper's 6 s polling between them. The keeper
  resolves the game only after the proof has matured (the portal reports the maturity check
  first); resolving during those 12 s would save about that much on the devnet and nothing on
  a network where a challenger resolves games.

Health during the run (`GET /status` every 3 s; the fields that changed):

| after | `messages.byStage` (sent / proven / done) | `pending[0].blocker` | `oldestPendingRevocation.ageSeconds` | `records.awaitingExport` |
| --- | --- | --- | --- | --- |
| before | 0 / 0 / 1 | — | null | 0 |
| 21 s | 0 / 0 / 1 | — | 21 | 1 |
| 45 s | 1 / 0 / 1 | no usable dispute game covers L2 block 5690 yet (waiting for the proposer) | 45 | 0 |
| 94 s | 0 / 1 / 1 | OptimismPortal: proven withdrawal has not matured yet | 94 | 0 |
| 122 s | 0 / 1 / 1 | OptimismPortal: output proposal in air-gap | 122 | 0 |
| 138 s | 0 / 0 / 2 | — | null | 0 |

`status` was `ok` with no `problems` throughout. At the end: `l2.lastBlockProcessed` 5735
(`latest` 5748, lag 13 blocks = the safe-head distance), `lastDelivery` `{ secondsFromRevocation:
138, l1GasUsed: "623582" }`, `budget.l1.spentLast24hEth` 0.000623582004365074 of 0.5,
`budget.l2.spentLast24hEth` 0.000000209075220275, `l1.transport` `{ portalVersion
"3.11.0-beta.5", respectedGameType 254, proofMaturityDelaySeconds 12,
disputeGameFinalityDelaySeconds 6 }`; `/metrics`: `edma_keeper_last_delivery_seconds 138`,
`edma_keeper_gas_used_total{chain="l1"} 623582`, `edma_keeper_revocations_delivered_total 1`,
`edma_keeper_oldest_pending_revocation_age_seconds 0`. The container was then stopped with
SIGTERM (exit code 0, lock released) and removed.

Not exercised live: a restart in the middle of a delivery, two keepers, the replay of a failed
message, a budget refusal, a paused L1 messenger, a reorganisation, a game resolved by somebody
else. Those are covered on Hardhat with the mock L1 leg only. One exported VALID record is left
on the devnet (`0x4f9e5573…c79e2d`); it was not touched.

## Changes wanted in files the keeper does not own

Done in wave 8: `script/relay/relay.js` exports its stage functions and `makeContext`
(`relay-bridge.js` no longer recompiles its source), and supports op-contracts v9; the
specification describes the keeper (§2.4.7, the "Keeper for revocations" row of §4, O-20 narrowed
to who operates it and who pays).

Still open (optional): **`script/relay/relay.js`** could take the logger from `ctx`
(`(ctx.log || log)(…)`) so that a caller can route or silence the relayer's lines. Today they go
to stdout between the keeper's own lines.
