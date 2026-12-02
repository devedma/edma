# EDMA L2 — operations runbooks

Operating procedures for the team that runs EDMA L2 (OP Stack rollup, public testnet chain id
7410 on Sepolia — **not launched yet**; mainnet 7411). Written against the contracts in
`packages/contracts/src`, the deploy script `packages/contracts/script/lib/deploy.js`, the
keeper, relayer and bridge scripts, and the launch rehearsal in `testnet/`, as they stood on
1 December 2026.

**Status of every statement about a public network.** Nothing here has been run on Sepolia or
any public chain. Statements marked **[local]** were rehearsed on the local rehearsal chain
(`testnet/`, op-contracts v9.0.0, L1 stand-in chain 7409, 12 s / 6 s withdrawal clocks) or on
the devnet; statements marked **[docs]** come from OP Stack source or documentation and were
not exercised; **[drill]** means an automated test in `packages/contracts/test/ops/` performs the
procedure on the real EDMA contracts in Hardhat. Everything else is a statement about EDMA's own
contracts, read from their source.

## How to use these runbooks

- An alert links to `<AlertName>.md` (one page per alert of
  `ops/monitoring/prometheus/rules/alerts.yml`, 40 today). That page says what the alert means,
  when exactly it fires (the threshold rule of `thresholds.yml` it uses, its `for:` and
  `severity:`), what to check, and which procedure to follow.
- Emergency procedures are `emergency-*.md`; routine ones `routine-*.md`.
- Every emergency procedure is performed, call for call, by a drill test. The page names it as
  `Drill: test/ops/<file> — "<test title>"`. Run all drills (Docker only, see "Tests" below)
  after any change to the contracts or the deploy script. A meta-test
  (`test/ops/00-runbooks.meta.test.js`) fails if a runbook names a contract function that is not
  in the compiled ABIs, cites a drill that does not exist, an alert has no page or a page no
  alert, a page misstates its alert's `for:` / `severity:` or omits a threshold the alert uses, or
  a cited threshold default differs from `thresholds.yml`. `ops/monitoring/check-rules.js` (run by
  `bash ops/test.sh`) checks the alert ↔ page pairing too.
- Function calls are written `<Contract>.<function>(<arguments>)`. The contract addresses are in the
  deployment's address file, `deployments/<network>/addresses.json` (`contracts.*`,
  `export.mirror`, `bridge.*`).

### Sending a call

| who | how |
| --- | --- |
| **Admin Safe** (L2) | a Safe transaction proposed by one owner and signed to the threshold. The rehearsal wrote its hand-over batch as Safe Transaction Builder JSON (`.run/edma/safe-handover.txbuilder.json`) and executed it through the Safe contracts directly [local]. Whether the Safe{Wallet} interface works on chain 7410 has **not** been checked (`testnet/README.md` §6.3): until it is, owners sign with the same tool the rehearsal used. Every batch file carries the Transaction Builder's own checksum; check a file before sending it for signing: `node packages/contracts/script/ops/txbuilder-check.js <file>` (see `script/ops/README.md`). |
| **Guardian, operator, redeemer** (single keys) | `cast send` in the pinned Foundry container, key from a keystore file or a hardware wallet, never on the command line. See the template below. |
| reads | `cast call` in the same container, or the SDK (`packages/sdk`). |
| **operator tools** | `script/ops/run.sh <tool> -- <options>`, run from `edma-contracts/packages/contracts` (Docker only): `verify-deployment`, `pause-all`, `unpause-all`, `records-by-attestor`, `weekly-checks`, `participants`. Dry run by default; a write tool sends only with `--send` (key passed by name: `EDMA_OPS_KEY`, `EDMA_OPS_L1_KEY`) or writes a Safe Transaction Builder file with `--safe-batch`. Every option and exit code: `packages/contracts/script/ops/README.md`. |

```bash
# reads (verified form: the probes of this work used exactly this against the rehearsal L1) [local]
FOUNDRY=ghcr.io/foundry-rs/foundry:v1.8.3@sha256:2e4287278639262de76db72477301d5d3212fa1b1cce710d7d148750a46ce9e7
docker run --rm --entrypoint cast $FOUNDRY call --rpc-url "$EDMA_L2_RPC" <PoVGate> "paused()(bool)"
# a single-key transaction (form from `cast send --help` of v1.8.3; not executed against a live chain)
docker run --rm -it -v "$HOME/.edma-keys:/keys:ro" --entrypoint cast $FOUNDRY \
  send --rpc-url "$EDMA_L2_RPC" --keystore /keys/guardian.json <EDSD> "pause()"
```

On macOS the RPC of a local chain is reached from the container as `host.docker.internal:<port>`.

The operator tools default to the devnet (Docker network `ops-bedrock_default`, `http://l2:8545`,
`http://l1:8545`, `/deployments/devnet/addresses.json`). For another network give the wrapper
`--network <docker network>` or the RPCs (`--env EDMA_L2_RPC_URL=<url> --env EDMA_L1_RPC_URL=<url>`)
and the tool `--deployment /deployments/<network>/addresses.json`. Files a tool writes go to
`/out`, which exists only with the wrapper's `--out <host dir>`:

```bash
cd edma-contracts/packages/contracts
script/ops/run.sh --network <net> --env EDMA_L2_RPC_URL=<url> --env EDMA_L1_RPC_URL=<url> \
  weekly-checks -- --deployment /deployments/<network>/addresses.json
```

## 1. Roles and keys, as built

Everything below is what `deployAll` in `script/lib/deploy.js` does on a public network
(`ADMIN_ADDRESS` = a Safe, non-zero `ADMIN_DELAY`, separate `OPERATOR_ADDRESS`,
`REDEEMER_ADDRESS`, `GUARDIAN_ADDRESS`), followed by the Safe's acceptance of the eight
hand-overs (`testnet/smoke/handover.js`). `verifyWiring` (same file) reads each of them back;
the column "checked" names its check.

### 1.1 On EDMA L2 (chain 7410)

| role | holder | can | cannot | checked by `verifyWiring` |
| --- | --- | --- | --- | --- |
| **Default admin** of `EDSD`, `TradeSettlement`, `FeeRouter`, `BurnReserve`, `EnergyApplication` | the admin **Safe**. Hand-over in two steps after `defaultAdminDelay()` (≤ 30 days; the rehearsal used 60 s, a launch uses the value decided in H14) | grant/revoke every role of its contract **at once** (no delay); unpause; `EDSD`: `EDSD.setHolderVerifier`, `EDSD.reclaimFor`, the USDvf participants (`EDSD.admitParticipants`, `EDSD.removeParticipants`) and the one-way `EDSD.openTransfers` (`routine-participants.md`); TradeSettlement: `TradeSettlement.setTreasury`, `TradeSettlement.setBurnReserve`; FeeRouter: fee terms; BurnReserve: limits and price bound, `BurnReserve.sweepAfterCap`; EnergyApplication: schemas, registry and programme allow-lists, registry formats | be renounced or handed to zero (`DefaultAdminRequired`); pause (it holds no PAUSER_ROLE); move anyone's tokens; release a tranche; change a funded order's fee terms | `<C>.defaultAdmin == admin`, `<C>.defaultAdminDelay`, `<C>.pendingDefaultAdmin`, "admin does not hold PAUSER_ROLE" |
| **Network admin** of `PoVRegistry` | the admin Safe. Hand-over in two steps **without delay** (`PoVRegistry.transferNetworkAdmin`, `PoVRegistry.acceptNetworkAdmin`) | register applications and shared fact types, their purposes (`PoVRegistry.registerFactPurpose`) and approved attestor keys (`PoVRegistry.setFactTypeAttestor`); network-wide suspension of an attestor (`PoVRegistry.setNetworkSuspended`); deactivate an application; revoke **any** record (`PoVGate.revoke`); set the guardian; pause and unpause the gate; `PoVExporter.setMirror` once | create or change a record; free a uniqueness key; move tokens | `PoVRegistry.networkAdmin == admin`, `pendingNetworkAdmin` |
| **Application owner** of the trade and the energy application | the admin Safe (`APP_OWNER_ADDRESS` defaults to `ADMIN_ADDRESS`). Two steps, no delay (`PoVRegistry.transferApplication`, `PoVRegistry.acceptApplication`) | schemas (`PoVRegistry.setSchema`, `PoVRegistry.deactivateSchema`), attestors (`PoVRegistry.admitAttestor`, `PoVRegistry.setAttestorStatus`), consumers, revoke its application's records | make a key count for a shared fact type without the network's approval; reinstate a suspended key | "trade/energy application owner == admin", "pending owner" |
| **Guardian** | ONE key (`GUARDIAN_ADDRESS`): registry guardian **and** `PAUSER_ROLE` on `EDSD`, `TradeSettlement`, `EnergyApplication`, `BurnReserve` | pause the gate and the four contracts | unpause anything; move anything | `PoVRegistry.guardian == guardian`, "<C>: guardian holds PAUSER_ROLE", "guardian is not the admin" |
| **Operator** | ONE key (`OPERATOR_ADDRESS`) for three contracts | TradeSettlement: create, fund (= mint locked USDvf), freeze, cancel orders. EnergyApplication: register, retire, re-rate devices. BurnReserve: open, close, cancel buybacks | release a tranche; touch released USDvf; mint ETT or certificates; exceed the buyback limits | "<C>: operator has OPERATOR_ROLE", "the deployer is not the operator" |
| **Redeemer** | `REDEEMER_ADDRESS`, a key distinct from the deployer (and in practice from the operator) | `EDSD.settleRedemption` (burn the escrow after paying out), `EDSD.rejectRedemption` | anything else | `EDSD contract: redeemer has REDEEMER_ROLE`, "the deployer is not the redeemer" |
| **Controller** | the `TradeSettlement` contract only | `EDSD.mintLocked`, release and reclaim of its own locks | — | `EDSD contract: TradeSettlement has CONTROLLER_ROLE`, "every locked USDvf belongs to a listed controller" |
| **Fee admin** | = the default admin of `FeeRouter` (the Safe) | `FeeRouter.setGlobalFee`, `FeeRouter.setCorridorOverride`, `FeeRouter.clearCorridorOverride`: rate ≤ 10 %, cumulative cap 1–1000 bps, for orders **funded afterwards** | change a funded order | FeeRouter rows above, milestone fee terms |
| **Attestors** | keys of external organisations, admitted per application and, for shared fact types, approved by the network | sign claims for one consumer | anything on-chain | the deployment's listed attestors (only demo keys on local chains) |
| **Treasury** | `TREASURY_ADDRESS` (receives half of each fee); a USDvf participant from deployment — never removed while USDvf is closed | — | — | `TradeSettlement.treasury == treasury`; "USDvf closed: TradeSettlement's treasury … is a participant" |
| **Participants** (USDvf closed loop, decision D-30) | the addresses the admin Safe admitted: treasury and BurnReserve (by the deployment, `closedLoop.participants`), suppliers, buyback desks | receive USDvf while `EDSD.transfersOpen()` is false | — (a list, not a role) | the recorded participants are participants; `script/ops/run.sh participants` lists them all |
| **Deployer** | throw-away key | **nothing after launch** (see `emergency-admin-safe.md`, "Deployer key"). Its only residue: the immutable, used-up `EnergyLedger.admin()` and `EnergyCertificate.admin()` | — | "the deployer does not hold …", "is not the default admin", "is not the network admin", "does not own the … application", "is not the guardian" |
| **Keeper**, **relayer** | own keys with gas money on L1 and L2 | carry exports and revocations (open to anyone) | anything privileged | — (the keeper's own test asserts it holds no role) |

**One guardian key holds every pause on L2.** Consequences: whoever holds it can stop the whole
protocol (gate, USDvf, settlement, energy, buybacks) in five transactions; if it is lost, nobody
can pause quickly until the Safe names a new one; if it is stolen, the thief can keep pausing —
the Safe can unpause and must first rotate it (`emergency-guardian-key.md`). It cannot move funds
or unpause. Whether it should be a fast multisig is open (spec O-16).

**The operator is one key for three contracts**: a rotation must cover all three
(`emergency-operator-compromise.md`).

**Role grants take effect at once.** The admin delay protects only the hand-over of the admin
role itself. A Safe that grants `EDSD.CONTROLLER_ROLE` to an address lets it mint USDvf; there
is no timelock (spec §16).

**`verifyWiring` checks that the listed holders hold their roles, not that nobody else does.**
AccessControl here is not enumerable. `verify-deployment` (and `weekly-checks`, item 2) therefore
also read every `RoleGranted` / `RoleRevoked` event since deployment and report any holder that is
not expected: `script/ops/run.sh verify-deployment` (`routine-weekly-checks.md`).

**After the hand-over, `addresses.json` is stale.** It records the deployer as `accounts.admin`
and the Safe as `pendingAdmin`. Verify the live deployment as it should read after the Safe
accepted, and write the address file as the chain has it:

```bash
cd edma-contracts/packages/contracts
script/ops/run.sh --out /tmp/ops verify-deployment -- --after-handover --write-current /out/addresses.json
```

`--after-handover` takes the file's `pendingAdmin` / `pendingApplicationOwner` (and L1EDSD's) as
having accepted; the tool runs `verifyWiring` against that, lists the actual holder of every
role and registry power from the chain's events, and exits 1 on any finding (a failed check, an
unexpected or missing holder, a pending hand-over, the deployer still holding anything). With no
finding, `/tmp/ops/addresses.json` is the file the drills build by hand (`test/ops/_drill.js`,
`accepted`: `accounts.admin`, `accounts.applicationOwner` = the Safe, both `pending*` = null,
every `roles.<C>.DEFAULT_ADMIN_ROLE` = [the Safe]); review it and commit it as
`deployments/<network>/addresses.json`. Verifying that file again without flags gives no finding.

### 1.2 On Ethereum (Sepolia for the testnet)

L1EDSD exists only after USDvf is opened (`EDSD.openTransfers`, `routine-participants.md`); at
launch USDvf is closed and the address file has `bridge.L1EDSD: null`. The L1EDSD rows below, and
every L1EDSD step of the other pages, apply from then on.

| role | holder | can | checked |
| --- | --- | --- | --- |
| `L1EDSD` default admin | a Safe **on L1** (`L1_EDSD_ADMIN_ADDRESS`), PermanentAdmin, delay ≤ 30 days | grant/revoke `PAUSER_ROLE`; `L1EDSD.unpause`. Cannot mint, burn, move tokens | `script/lib/bridge.js` `verifyBridge` |
| `L1EDSD` guardian | `L1_EDSD_GUARDIAN_ADDRESS` | `L1EDSD.pause` | the deploy prints "STILL TO DO: grant PAUSER_ROLE" when the admin is not the L1 deployer: **the L1 Safe must call `L1EDSD.grantRole(PAUSER_ROLE, guardian)` after launch** — until then L1EDSD has no pauser [local: the rehearsal left it undone] |
| OP Stack **Guardian** (`SuperchainConfig.guardian()`) | `L1_GUARDIAN_ADDRESS` of the launch intent (a Safe; EOA in the rehearsal). EDMA deploys its **own** SuperchainConfig (decision D3), so this is EDMA's key, not Optimism's | `SuperchainConfig.pause`, `SuperchainConfig.unpause`, `SuperchainConfig.extend`; `AnchorStateRegistry.blacklistDisputeGame`, `AnchorStateRegistry.updateRetirementTimestamp`, `AnchorStateRegistry.setRespectedGameType` [local: simulated, see `emergency-wrong-output-proposal.md`] | `testnet/README.md` §6.2 |
| L1 ProxyAdmin owner, SystemConfig owner | Safes on L1 (H4) | upgrade the rollup's L1 contracts; set batcher, gas config | §6.2 |
| `L1EDMBurnLedger`, `PoVMirror` | no privileged caller | — | — |

### 1.3 Chain operation keys

| key | where | what it does | funded with |
| --- | --- | --- | --- |
| sequencer (unsafe block signer) | op-node of the sequencer | signs L2 blocks gossiped to replicas | nothing |
| batcher | op-batcher | posts L2 batches to the batch inbox on L1 | Sepolia ETH (measured ~61,000 gas per batch on a near-empty chain, calldata) [local] |
| proposer | op-proposer | creates a dispute game (type 5) per proposal | Sepolia ETH (~236,000 gas per game, bond 0) [local] |
| challenger | op-challenger, **not run** in phase 1: type-5 games resolve at creation [local] | — | — |

Measured costs and the funding plan: `testnet/README.md` §8. Rotation of batcher and proposer
keys: `BatcherOutOfFunds.md`, `ProposerOutOfFunds.md`.

## 2. Severity and who decides

| level | meaning | examples | who acts | who decides beyond the first step |
| --- | --- | --- | --- | --- |
| **SEV-1** | funds, supply or record integrity at risk **now** | key compromise (attestor, operator, Safe signer), `EdmaBridgeSupplyInvariantViolated`, `EdmaBurnLedgerInvariantViolated`, `KeeperBridgeAlert` (supply), `SafeHeadSequencingWindowRisk`, an unplanned `EdmaContractPaused` or `EdmaAdminTransferPending`, a wrong output proposal, guardian key stolen | the on-call engineer may **pause** at once without asking (a pause moves nothing and only the Safe can lift it) | incident lead + Safe signers; every unpause is a Safe decision |
| **SEV-2** | service down or degraded, no funds at risk | `SequencerStopped`, `SafeHeadNotAdvancing`, `L1RpcDown`, `L2RpcDown`, `PublicRpcDown`, `KeeperDown`, `KeeperRevocationStuck`, `KeeperUrgentHeld`, `BatcherOutOfFunds`, `ProposerOutOfFunds`, `DiskAlmostFull`, `L1RpcErrors` | on-call | incident lead |
| **SEV-3** | degradation users do not see yet | `BatcherBehind`, `ProposerBehind`, `FinalizedHeadNotAdvancing`, `KeeperDegraded`, `KeeperExportStuck`, `KeeperBudgetRefusing`, `KeeperUrgentOverBudget`, `EdmaExportedStatusStale`, `EdmaBurnReportNotSent`, `DiskFilling`, `ClockSkew`, the `…BalanceLow` alerts, the monitoring alerts (`ScrapeTargetDown`, `ChainExporterFailing`, `EdmaContractReadFailing`) | on-call, business hours | on-call |
| **SEV-4** | routine | weekly checks, admissions (attestors, USDvf participants), fee changes, a planned `EdmaAdminTransferPending` | named owner of the procedure | Safe signers |

Rules that bind everyone:

- **Pause first, investigate second** for SEV-1. A pause is reversible; a drained escrow is not.
- **Never lift a network-wide suspension, or restore a network approval, for a key that may be
  compromised.** Revoke it and admit a new key (`emergency-attestor-compromise.md`).
- **Nothing is clawed back on-chain.** Released USDvf, minted ETT and certificates stay where
  they are; the response to a wrong release is off-chain (legal, commercial).
- Every action is recorded in the incident log with the transaction hash.

## 3. Contacts and escalation

Fill in before launch. No real names or numbers belong in the repository; keep this table in
the team's private wiki and link it here.

| role | primary | backup | how to reach | response time |
| --- | --- | --- | --- | --- |
| on-call engineer (chain) | `<name>` | `<name>` | `<pager>` | 15 min (SEV-1/2) |
| incident lead | `<name>` | `<name>` | `<phone>` | 30 min |
| guardian key holder | `<name>` | `<name>` | `<phone>` | 15 min |
| Safe signers (L2 admin Safe, threshold `<m>`-of-`<n>`) | `<names>` | — | `<signal group>` | 2 h |
| L1 Safe signers (L1EDSD admin, OP Guardian, ProxyAdmin owner) | `<names>` | — | `<signal group>` | 2 h |
| attestor organisations' security contacts | `<per organisation>` | — | `<email>` | per agreement |
| L1 RPC provider support | `<provider>` | — | `<ticket URL>` | per plan |
| legal / compliance (redemptions, refunds) | `<name>` | — | `<email>` | 1 business day |
| communications (status page, integrators of the mirror and L1EDSD) | `<name>` | — | `<channel>` | 1 h for SEV-1 |

## 4. Index

Emergency procedures

| page | drill |
| --- | --- |
| `emergency-attestor-compromise.md` | `test/ops/01-attestor-compromise.drill.test.js` |
| `emergency-pause.md` (each contract, everything, L1EDSD) | `test/ops/02-pause-everything.drill.test.js` |
| `emergency-operator-compromise.md` (operator, buyback operator, redeemer) | `test/ops/03-key-compromise.drill.test.js` |
| `emergency-guardian-key.md` | `test/ops/03-key-compromise.drill.test.js` |
| `emergency-retired-controller.md` | `test/ops/04-controller-and-admin.drill.test.js` |
| `emergency-admin-safe.md` (Safe signer loss/compromise, deployer key) | `test/ops/04-controller-and-admin.drill.test.js` |
| `emergency-l1-messenger-paused.md` | `test/ops/05-l1-and-stuck-funds.drill.test.js` |
| `emergency-stuck-funds.md` | `test/ops/05-l1-and-stuck-funds.drill.test.js` |
| `emergency-wrong-output-proposal.md` | no Hardhat drill (OP contracts); rehearsed on a fork of the rehearsal L1, see the page |
| `emergency-chain.md` (sequencer, batcher, proposer, L1 reorg, L1 gas) | none (chain operations); see the page |

Routine procedures: `routine-attestors-and-schemas.md`, `routine-orders-and-redemptions.md`,
`routine-buyback.md`, `routine-participants.md` (USDvf closed loop: admit, remove, open transfers),
`routine-energy.md`, `routine-export-and-mirror.md`,
`routine-role-rotation.md`, `routine-fee-terms.md`, `routine-weekly-checks.md` (drills in
`test/ops/06-weekly-checks.drill.test.js` and `test/ops/07-routine.drill.test.js`).

Alert pages — one per alert of `ops/monitoring/prometheus/rules/alerts.yml` (40), grouped as there:

| group | pages |
| --- | --- |
| chain (10) | `SequencerStopped.md`, `SafeHeadNotAdvancing.md`, `SafeHeadSequencingWindowRisk.md`, `FinalizedHeadNotAdvancing.md`, `BatcherBehind.md`, `BatcherBalanceLow.md`, `BatcherOutOfFunds.md`, `ProposerBehind.md`, `ProposerBalanceLow.md`, `ProposerOutOfFunds.md` |
| keeper and operational keys (10) | `KeeperDown.md`, `KeeperDegraded.md`, `KeeperRevocationStuck.md`, `KeeperExportStuck.md`, `KeeperBudgetRefusing.md`, `KeeperUrgentHeld.md`, `KeeperUrgentOverBudget.md`, `KeeperBalanceLow.md`, `KeeperBridgeAlert.md`, `OperationalAccountBalanceLow.md` |
| EDMA contracts (7) | `EdmaContractPaused.md`, `EdmaBridgeSupplyInvariantViolated.md`, `EdmaBurnLedgerInvariantViolated.md`, `EdmaBurnReportNotSent.md`, `EdmaAdminTransferPending.md`, `EdmaExportedStatusStale.md`, `EdmaContractReadFailing.md` |
| RPC, endpoints, host, monitoring (13) | `L1RpcDown.md`, `L1RpcErrors.md`, `L1HeadStale.md`, `L2RpcDown.md`, `PublicRpcDown.md`, `PublicRpcSlow.md`, `ExplorerDown.md`, `TlsCertificateExpiringSoon.md`, `DiskFilling.md`, `DiskAlmostFull.md`, `ClockSkew.md`, `ScrapeTargetDown.md`, `ChainExporterFailing.md` |

The supply identities inside `EDSD`, `BurnReserve` and the energy application have no alert; they are
checked weekly (`routine-weekly-checks.md`, with the response when one fails).

## 5. Tests

```bash
cd /Users/vio/Projects/Edma/edma-l2/edma-contracts
scripts/docker-hardhat.sh --only "src test script" -- test \
  test/ops/00-runbooks.meta.test.js test/ops/01-attestor-compromise.drill.test.js \
  test/ops/02-pause-everything.drill.test.js test/ops/03-key-compromise.drill.test.js \
  test/ops/04-controller-and-admin.drill.test.js test/ops/05-l1-and-stuck-funds.drill.test.js \
  test/ops/06-weekly-checks.drill.test.js test/ops/07-routine.drill.test.js \
  test/ops-tools/verify-deployment.test.js test/ops-tools/pause.test.js \
  test/ops-tools/weekly-checks.test.js test/ops-tools/records-by-attestor.test.js \
  test/ops-tools/participants.test.js
```

The wrapper mounts the repository's `ops/` read-only at `/ops` (`EDMA_OPS_DIR`), so the meta-test
sees the runbooks and `ops/monitoring` and always runs its alerts.yml ↔ page cross-checks; no
`--out` is needed. `bash ops/test.sh` runs the same pairing check through
`ops/monitoring/check-rules.js`. The meta-test also checks that every `script/ops/run.sh <tool>`
command and every option written after an operator tool's name in these pages is one the tools
accept (tool names and options read from `script/ops/run.sh` and `script/ops/cli.js`).
`test/ops-tools/` runs the operator tools themselves against the drills' deployment; the weekly
drill (`06`) calls the same implementation as `weekly-checks`.

Explicit paths only (the shell does not expand globs there). The drills deploy with
`deployAll` in production shape and accept the hand-overs; the admin is a plain account standing
in for the Safe, "L1" is a mock messenger pair on the same chain, EDM is the fallback mock.

## 6. Gaps found while writing (things an operator needs and cannot do)

Listed here so they are not lost; each is also stated where it matters. Gaps 1–4 are closed by
the operator tools (`packages/contracts/script/ops`); they stay listed with the command.

1. **Closed — verification of a live deployment.** `verifyWiring` used to run only inside
   `script/Deploy.s.js` and tests, and the address file is stale after the hand-over.
   Now: `script/ops/run.sh verify-deployment` (the file as written),
   `script/ops/run.sh verify-deployment -- --after-handover` (after the Safe accepted), and
   `script/ops/run.sh --out /tmp/ops verify-deployment -- --after-handover --write-current /out/addresses.json`
   to rewrite the file (§1.1).
2. **Closed — extra role holders.** `verifyWiring` cannot see them (AccessControl is not
   enumerable); `script/ops/run.sh verify-deployment` scans `RoleGranted` / `RoleRevoked` of the
   five L2 contracts and L1EDSD and reports every holder not expected (also item 2 of
   `script/ops/run.sh weekly-checks`).
3. **Closed — pause everything.** `EDMA_OPS_KEY=… script/ops/run.sh pause-all -- --send` sends
   the five L2 pauses back to back from the guardian key (and `L1EDSD.pause()` with
   `EDMA_OPS_L1_KEY`), then reads every switch back; the unpause is
   `script/ops/run.sh --out /tmp/ops unpause-all -- --decision <ref> --safe-batch /out/unpause.json`
   for the Safe (`emergency-pause.md`).
4. **Closed — records by attestor.** `script/ops/run.sh records-by-attestor -- <key>` lists every
   record the key signed (from `ClaimPassed` and `PoVGate.getRecordAttestors`), its export and
   mirror state; `--revoke-plan --incident <ref> --safe-batch <file>` builds the response plan
   (`emergency-attestor-compromise.md`).

Still open:

5. **No write-off of an abandoned buyback** (`BurnReserve`): it is resolved only by an operator
   returning the USDvf (`BurnReserve.cancelBuyback` pulls it from the caller) or burning EDM.
6. **Deactivating a schema strands pending milestones that name it**: they can no longer pass
   and can only be cancelled (`TradeSettlement` fixes the schema per milestone at creation).
7. **`L1EDSD` has no pauser after launch** until the L1 Safe grants it
   (`script/bridge/deploy-l1-edsd.js` cannot when the admin is not the deployer).
8. **Network-admin and application hand-overs have no delay**: a Safe compromised beyond its
   threshold can hand the registry away in one transaction.
9. **Proposer-key rotation** in phase 1 needs a new permissioned game implementation registered
   in the `DisputeGameFactory` by the L1 owner — not rehearsed, no script.
10. **Limits of the operator tools** (stated on the pages that meet them):
    `records-by-attestor --revoke-plan` without `--records` revokes every VALID record of the key,
    and there is no form that plans the key's suspension and revocation without any record
    (`emergency-attestor-compromise.md`: always give `--records`); `unpause-all` checks the chain
    as it is, so it cannot plan the unpause in the same Safe batch as a guardian rotation
    (`emergency-guardian-key.md` step 3: by hand); the two keystores of a write tool share one
    password (`EDMA_OPS_KEYSTORE_PASSWORD`); nothing replays failed L1 or L2 messages after an
    unpause (`script/relay`, stage 5) or freezes milestones (`TradeSettlement.setFrozen`); keeper
    and relayer health, chain heads, disk and clock remain with the monitoring
    (`routine-weekly-checks.md`).
