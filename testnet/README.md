# EDMA testnet launch — rehearsal and runbook

A scripted, repeatable launch of an up-to-date OP Stack chain with **L2 chain id 7410**, the EDMA
contracts on top of it with the deploy script's **public-network rails on**, and a smoke test that
proves the result is a real rollup. It runs entirely in Docker against a local L1 that stands in
for Sepolia. It is the procedure of `docs/EDMA_L2_Testnet_Migration_Plan.md` (streams A, B, I and
part of F/K), run with throw-away inputs: on launch day the same steps run with different inputs
(section 7).

Everything below marked **measured** was run on 1 Dec 2026 on the development Mac (Apple Silicon,
Docker Desktop with 8 CPUs / 8 GB, other agents' test runs going on at the same time). Nothing
here touched a public network: no faucet, no account, no pull request.

**Which sources the measured runs deployed (wave 8, evening of 1 Dec 2026).** Sections 4, 5 and 8
were measured again on op-contracts v9 with the relayer and keeper of this wave (no shim) and the
deploy rails of review round 2 (operator and redeemer distinct from the deployer, the deployer
retires). The runs compiled the working tree as it stood at that moment; other work streams were
editing `src/`, `script/lib/` and the SDK at the same time (one compile failed half-way on a
half-edited `TradeSettlement.sol` and was simply retried). Three complete runs: a development run (local L1, records `.run.old.1796146385/`), a fork-mode run
(6.8, `.run.old.1796148213/`) and the **final run on the final tree**: `bash testnet/scripts/run-all.sh`
from nothing, local mode, started after the deploy work stream had declared `script/lib/deploy.js`
final (20:03–20:28 local time; records `.run.final-wave8/`). All three passed the whole smoke
test; the per-message gas inside the L1 targets was identical in all three. Earlier figures (wave
7, before the round-2 fixes) are kept only where marked.

**2 Dec 2026 (wave 9): re-run after the token rename, and blobs.** `bash testnet/scripts/run-all.sh`
from nothing in local mode on commit c6aafea (clean tree, token renamed to USD Verified / USDvf)
passed every step in 21 minutes (11:37–11:58 local; records `.run.final-wave9-local/`): read back
on the rehearsal chain, the L2 token answers `name()` "USD Verified", `symbol()` "USDvf", 6
decimals; L1EDSD "USD Verified (bridged)", "USDvf", 6 decimals; the EDMA guardian holds
`PAUSER_ROLE` on L1EDSD (`hasRole` true, not paused, admin hand-over pending to the L1 owner). The
stack started with the metrics settings of `compose.yaml`, and from a one-shot container on the
Compose network `http://op-node:7300/metrics`, `http://op-reth:9001/metrics`,
`http://op-batcher:7300/metrics` and `http://op-proposer:7300/metrics` each answered HTTP 200
(1,158 / 10,341 / 391 / 235 lines; no host port). Then the whole run again in the new mode
`beacon` (section 6.9): passed, with blobs.

**2 Dec 2026 (afternoon): Gloas/Amsterdam.** The `apply` failure of the first Gloas trial was
traced to the local L1's 50 M gas cap on `eth_estimateGas` (6.9); with it lifted, the **whole
rehearsal passed on a post-Gloas L1** with blobs and a replica (records `.run.final-wave9-gloas/`).
All L1 gas figures measured before this (sections 5, 6.8, 8, 8.1) are **pre-Amsterdam**; the
Amsterdam figures are in 8.0 and 8.1. Fork mode (anvil) does not apply Amsterdam's rules (6.8).

**2 Dec 2026 (evening): the launch's batcher setting on Amsterdam, and the Safe batch files.**
`EDMA_L1_MODE=beacon EDMA_L1_GLOAS_EPOCH=1 EDMA_BATCHER_DA=calldata bash testnet/scripts/run-all.sh`
passed every step with the batcher on **calldata** on the post-Gloas L1 (17:18–17:59 local; records
`.run.final-wave11-gloas-calldata/`): all 261 batcher transactions of the run type 2, no blob, a
replica derived the chain from them alone, calldata cost measured on Amsterdam (8.2, "On
Amsterdam"), `auto` observed. The Safe Transaction Builder files were checked against the app's
source and executed through the Safe (6.3).

## 1. Prerequisites

- Docker with the compose plugin, `bash`, `jq`, `curl`. **Nothing else runs on the host** (no Go,
  Foundry or Node: see `devnet/README.md`, "Docker only"). Never remove the quarantine attribute.
- The Docker volume `edma-contracts-work` (the repository's `node_modules`; created by
  `devnet/devnet-reset.sh`, also used by `scripts/docker-hardhat.sh`).
- Free host ports on 127.0.0.1: 18545 (L1), 19545 / 19546 (L2 HTTP / WS), 17545 (op-node); mode
  `beacon` also 18552 (the L1 beacon API).
  They do not collide with the `ops-bedrock` devnet or Blockscout, which keep running untouched.
- About 3 GB of images, 1–2 GB of RAM while it runs.

The stack is the Compose project **`edma-testnet-rehearsal`**: containers `edma-rehearsal-*`,
volumes `edma-testnet-rehearsal_*`, its own network. Stop it with `scripts/down.sh` (section 9).

## 2. Files

| path | what it is |
| --- | --- |
| `versions.env` | every image, pinned by version tag **and** digest |
| `config/chain.env` | chain parameters (ids, gas limit, rehearsal clocks, EDMA admin delay) |
| `config/intent.template.toml` | the op-deployer intent, with placeholders for every role address |
| `config/l1-chain-config.local.json` | L1 chain config op-node needs for an L1 it does not know (local mode) |
| `.env.example` | the role addresses a launch needs (addresses only); becomes `.secrets/roles.env` |
| `compose.yaml`, `compose.fork.yaml` | L1 stand-in, op-reth, op-node, op-batcher, op-proposer |
| `compose.beacon.yaml` | mode `beacon` (section 6.9): geth + Lighthouse beacon node + validator client as L1, op-node on the beacon API, batcher on blobs, a replica pair (profile `replica`) |
| `compose.metrics-net.yaml` | opt-in: joins the four OP services to the `edma-ops` network for Prometheus |
| `scripts/replica-check.sh`, `blob-measure.sh`, `beacon-failure.sh`, `sepolia-fees.sh` | mode `beacon`: fresh node syncs from L1 alone (blobs or calldata); cost measurement under a batcher setting and a load; beacon outage / batcher out of funds; today's Sepolia fees (read-only public RPC) |
| `smoke/blob-check.js`, `load.js`, `blob-cost.js`, `tcp-proxy.js`, `batcher-funds.js` | the Node side of those scripts (`blob-check.js` checks blob **and** calldata batches) |
| `scripts/safe-batch.sh`, `smoke/txbuilder-exec.js`, `smoke/l2-fund.js` | a Safe Transaction Builder file of the operator tools, checked offline and executed through the admin Safe (6.3) |
| `scripts/00-keys.sh` … `07-smoke.sh` | the steps, in order; `run-all.sh` chains them |
| `scripts/gas-report.sh`, `scripts/down.sh` | L1 gas per step, read from the chain; stop / wipe |
| `smoke/*.js` | Node scripts the steps run in a container: `prepare-l2.js`, `l1-edm.js` (stand-in L1 EDM, fork mode only), `handover.js`, `smoke.js` (trade), `smoke-energy.js`, `smoke-max.js` (16 attestors), `smoke-bridge.js` (USDvf both ways, EDM buyback), `smoke-keeper.js`, `gas-report.js`, `message-gas.js` |
| `safe/GnosisSafeProxyFactory-1.3.0.creationcode.hex` | official creation code of the Safe proxy factory (see 6.3) |
| `chain-registration/` | prepared `ethereum-lists/chains` entries for 7410 and 7411 (not submitted) |
| `test/validate.sh` | configuration test, needs no chain |
| `.secrets/`, `.run/` | **git-ignored**: throw-away mnemonic and keys; generated configs, state, logs |

No committed file contains a key. `.secrets/` exists only after `00-keys.sh` and holds a mnemonic
generated on this machine and marked THROWAWAY; each key-bearing service reads one file with only
its own key.

## 3. Versions

| piece | pinned | digest (multi-arch index) |
| --- | --- | --- |
| op-deployer | v0.9.0 → deploys **op-contracts/v9.0.0** | `sha256:887ddaae…a0e7c8` |
| op-node | v1.21.0 | `sha256:edd773e1…4e3b84` |
| op-reth | v2.10.0 | `sha256:885007dc…045997` |
| op-batcher | v1.19.0 | `sha256:1d866b68…cc1462` |
| op-proposer | v1.17.1 | `sha256:4e5c88fe…0c05e6` |
| op-challenger | v1.12.0 (pinned, **not run**: see 6.4) | `sha256:86030267…558344` |
| Foundry (anvil = L1 stand-in, cast) | v1.8.3 | `sha256:2e428727…6ce9e7` |
| Node (scripts) | 22 | `sha256:7c400d78…de988e` |
| *mode `beacon` only:* geth (L1 execution) | v1.17.10 | `sha256:5015dcab…10918c` |
| Lighthouse (L1 beacon node + validator client) | v8.3.3 | `sha256:53f9063d…ab856d1` |
| ethereum-genesis-generator (L1 genesis, EL + CL, and validator keystores) | 6.2.9 | `sha256:90c046fb…d7f6fd` |

Full digests are in `versions.env`; Compose takes images only from there.

How they were chosen (all read on 2026-12-01):

- The plan (section 2.2, decision D1) targets op-deployer v0.10.0 / op-contracts v10.0.0 and falls
  back to v0.9.0 / v9.0.0 if v0.10.0 has no published artifact. Checked again today: the GitHub
  release `op-deployer/v0.10.0` still has **0 assets** and the registry
  (`us-docker.pkg.dev/oplabs-tools-artifacts/images/op-deployer`) has **no `v0.10.0` tag**; the
  newest image tag is `v0.9.0`. So the fallback applies: **D1 = (b)**.
- **Re-checked 2 Dec 2026 (Gloas work):** `op-deployer/v0.10.1` (deploys op-contracts v10.0.0) was
  released on 1 Dec 2026 16:43 UTC with 6 assets, and the registry now has a `v0.10.1` tag
  (`v0.10.0` still has neither). **Not adopted:** the Amsterdam failure of 6.9 is not a release
  problem (v0.9.0 already lets the L1 node estimate gas, since v0.8.0, and op-contracts v9.0.0
  already carries the Glamsterdam gas constants: release notes of `op-deployer/v0.8.0` and
  `op-contracts/v9.0.0` on GitHub, read 2 Dec 2026); v0.10.1 is one day old, has breaking changes
  (on an L1 other than mainnet/Sepolia `bootstrap implementations` requires
  `--sp1-verifier-address`; ZK dispute game always deployed; new withdrawal-delay flags) and the
  relayer and keeper are tested against v9 only. D1 = (b) stands; re-decide on launch day.
- Runtime images are the plan's set. `op-node/v1.22.0` and `op-reth/v2.11.0` were released on the
  day of the rehearsal (GitHub releases list, 2026-12-01); a same-day release was not adopted.
  Re-read the release list on launch day.
- Foundry v1.8.3: the op-deployer image itself ships `forge 1.8.3-dev`; it ships **no `anvil` and
  no `cast`** (the plan says it includes anvil), so the L1 stand-in needs the Foundry image.
- Flags and intent fields were taken from `--help` of the pinned binaries and from
  `op-deployer init` output, then compared with the docs (`docs.optimism.io/chain-operators/tools/
  op-deployer/usage/{init,apply,custom-deployments}`). Differences found are in section 6.

## 4. Runbook

All commands from `edma-contracts/`. `bash testnet/scripts/run-all.sh` runs steps 0–7 and the gas
report; the steps one by one:

**2 Dec 2026: the USDvf closed loop (decision D-30).** USDvf is internal-only at launch: the
token is deployed closed and only participants admitted by its admin may receive it. One setting
drives the whole rehearsal: `EDSD_TRANSFERS=closed` (the default, as at launch) or `open`, read by
`scripts/lib.sh` (anything else stops every step) and passed unchanged to `script/Deploy.s.js`.

| | `EDSD_TRANSFERS=closed` (default) | `EDSD_TRANSFERS=open` |
| --- | --- | --- |
| 5c | treasury and BurnReserve admitted as participants; USDvf stays closed (`closedLoop.transfersOpen` false, checked against the setting) | the same admissions, then `openTransfers()` before the hand-over (`closedLoop.transfersOpen` true) |
| 5d | **skipped**: no L1EDSD while closed (`deploy-l1-edsd.js` itself refuses: "USDvf is closed (D-30): the admin must call openTransfers() first") | L1EDSD deployed as before |
| 7 D | the Safe (USDvf's admin after step 6) admits `TEST_SUPPLIER` first: funding mints to it | no admission |
| 7 J/I | the bridge-out of 100 USDvf is simulated and must revert `RecipientNotParticipant(L2StandardBridge)`; nothing to relay for USDvf; relay sources `export` only; 7 I (back) skipped | 100 USDvf out, relayed (sources `export,edsd-bridge`), 40 back |

A `.run` deployed in one mode is refused by the other (5c and 7 compare the setting with the
recorded `closedLoop`). The runs of 2 Dec 2026 recorded below predate D-30: they are the `open`
column. In both modes step 7 D2 also redeems 10 USDvf (the supplier's `requestRedemption`, the
redeemer's `settleRedemption`; burn, `totalRedeemed` and nothing pending checked): redemption is the
way out of the closed loop.

**Closed column, run on the rehearsal chain (2–3 Dec 2026, wave 12).**
`EDMA_L1_MODE=beacon EDMA_L1_GLOAS_EPOCH=1 EDMA_BATCHER_DA=calldata bash testnet/scripts/run-all.sh`
(default `EDSD_TRANSFERS=closed`) from nothing, on the tree of `e66e3cd` plus the two fixes below,
passed every step in 33 minutes of step time (1,956 s; ended 01:33 local, records
`.run.final-wave12-closed/`, the whole output in its `run-all.log`). Read back: `closedLoop`
`transfersOpen` false, participants the treasury and BurnReserve, no `L1EDSD` (5d skipped); the
hand-over through the Safe executed the validated Transaction Builder file (8 transactions); in 7 D
the Safe admitted `TEST_SUPPLIER` before `fundOrder` (94,967 gas); 7 D2 redeemed 10 USDvf
(`requestRedemption` 194,628 gas, `settleRedemption` 71,804; supply 1,000 → 990); in 7 J/I the
bridge-out of 100 USDvf was refused, `RecipientNotParticipant(0x4200…0010)`, nothing escrowed;
the relay carried 4 withdrawals (exports, burn report; no USDvf leg), the keeper delivered the
revocation (REVOKED on L1 240 s after the L2 revocation, 971,945 L1 gas) and
`L1EDMBurnLedger.burnedOnL2` reached 312.5 EDM; proposer 21 games, 1,070,444 gas on average, no
failed proposal. Two earlier attempts of the same evening are kept as `.run.old.1796249753/`
(passed, before the redemption step existed) and `.run.old.1796252647/` (the proposer ran dry, see
"Fees the clients bid here"; finished after a manual 2 ETH refill). Fixes made for it:
`smoke/smoke.js` step D2 (redemption), `scripts/01-l1-up.sh` proposer funding
(`EDMA_PROPOSER_FUNDING`, default 3 ETH); `test/validate.sh` checks both (38 mutations).

**Open column, run again after D-30 (3 Dec 2026, wave 12).** The same command with
`EDSD_TRANSFERS=open` passed every step (2,185 s of step time; records `.run.final-wave12-open/`):
`openTransfers()` in 5c (`closedLoop.transfersOpen` true), `L1EDSD` deployed in 5d (15 checks), the
redemption of 7 D2, 100 USDvf out and relayed (5 withdrawals relayed; L1EDSD supply 100 ≤ escrow
100), 40 back after 16 s (L1EDSD supply 60 = L2 escrow 60), burn report and keeper revocation;
`SMOKE TEST PASSED (USDvf open)`. No failed proposal with the new proposer funding.

| # | command | what it does | expected output | time here |
| --- | --- | --- | --- | --- |
| 0 | `bash testnet/scripts/00-keys.sh` | generates the throw-away mnemonic, 20 role keys, per-service key files, engine JWT into `.secrets/` | `generated 20 role keys (throwaway)` and the address list | seconds |
| 1 | `bash testnet/scripts/01-l1-up.sh` | starts the L1 stand-in (anvil, chain 7409, 3 s blocks, EIP-7825 cap on) and funds the accounts | `L1 chain id 7409, block 0`, ten funded accounts | 1 s |
| 2 | `bash testnet/scripts/02-bootstrap.sh` | `op-deployer bootstrap superchain` (5 tx) and `bootstrap implementations` (29 tx): EDMA's own SuperchainConfig, ProxyAdmin, implementations, OPCM | `superchain.json`, then `OPCM (opcmV2Address): 0x…` | 16 s + 89 s |
| 3 | `bash testnet/scripts/03-apply.sh` | renders the intent, `op-deployer apply` (1 L1 tx through the OPCM + L2 genesis), `inspect genesis / rollup / l1` | `respected game type: 5`, rollup summary with `l2_chain_id 7410`, `karst_time 0`, `lagoon_time null`, the L1 addresses | 18 s |
| 4 | `bash testnet/scripts/04-up.sh` | starts op-reth, op-node (sequencer), op-batcher, op-proposer; waits for unsafe, safe and finalized heads and the first dispute game | four `✓` lines, `L2 chain id: 7410` | first block 7 s, safe 18 s, finalized 45 s, first game 47 s |
| 5 | `bash testnet/scripts/05-edma-deploy.sh` | (a) L1→L2 deposit for the deployer, the admin Safe (2-of-3) on L2, L2 gas for the roles; (b) `script/bridge/deploy-edm.js`: stand-in EDM on L1 (local L1: by the script itself with `ALLOW_STANDIN_L1_EDM=1`; fork mode, chain id 11155111: the script refuses it, so `smoke/l1-edm.js` deploys it first), `L1EDMBurnLedger` on L1, `L2EDM` on L2; (c) `script/Deploy.s.js --network edma_testnet` with the rails on: admin = the Safe, `OPERATOR_ADDRESS` / `REDEEMER_ADDRESS` = two role accounts that are not the deployer, `EDM_ADDRESS` = L2EDM, PoVMirror on L1, `EDSD_TRANSFERS` as set (treasury and BurnReserve admitted as USDvf participants; open: `openTransfers()`); the deployer renounces everything; (d) `EDSD_TRANSFERS=open` only: `script/bridge/deploy-l1-edsd.js`: `L1EDSD` on L1 (deployer first admin, `PAUSER_ROLE` to the EDMA guardian, hand-over to the L1 admin started); closed: skipped | `Deployment complete: 12 contracts …; PoVMirror 0x… on L1 chain 7409, wired; … wiring verified (211 checks)`; `deployerRetires: true`, `edm` = L2EDM; `L1EDSD 0x… : 15 checks passed`, `pauser: <EDMA guardian> holds PAUSER_ROLE`, `STILL TO DO (by the admin): … acceptDefaultAdminTransfer()` (run of 2 Dec 2026) | 25 s + 257 s + 448 s + 226 s (each hardhat run compiles first: 3–4 min of each on the loaded machine) |
| 6 | `bash testnet/scripts/06-handover.sh` | shows that accepting before `ADMIN_DELAY` is refused, waits, then one Safe transaction with the eight accept calls; reads everything back | `✓ refused`, 13 read-back `✓`, `handover complete` | 18–63 s (the 60 s delay may already have passed) |
| 7 | `bash testnet/scripts/07-smoke.sh` | the smoke test (section 5): trade, energy, 16-attestor export, bridge out (closed: the refused bridge-out), keeper started, relay, bridge back (open only), revocation and burn report through the keeper, gas per message type | `SMOKE TEST PASSED (USDvf open): …` / `SMOKE TEST PASSED (USDvf closed, D-30): …` and the table of section 8.1 | about 7 min (trade 86 s, energy, max, bridge-out about 2 min, relay 114 s, back 16 s, keeper 120 s) |
| — | `bash testnet/scripts/gas-report.sh` | L1 gas per step and role, from the chain | the table of section 8 | seconds |
| — | `bash testnet/scripts/down.sh` | stops the stack (this project only) | `no container of edma-testnet-rehearsal is left` | seconds |

The final run from nothing took **25 minutes** (20:03–20:28) on the loaded development machine:
steps 1–4 about 3.5 min (L1 2 s, bootstrap 18 + 87 s, apply 13 s, first block 5 s, safe 20 s,
finalized 45 s, first game 46 s), step 5 about 13.6 min (26 + 358 + 287 + 147 s: each hardhat
run compiles first), step 6 2 s (the admin delay had already passed), step 7 about 6.6 min
(trade 69 s, energy 10 s, 16 attestors 44 s, bridge out 28 s, relay 121 s at the first attempt,
bridge back 16 s, keeper 106 s). The complete
run was done in local mode; the records of the last runs are kept, git-ignored, in
`.run.old.<time>/` (addresses, logs, `gas-report.json`, `smoke/relay-output.txt`).

Each step can be run again. `02` continues a half-finished bootstrap (the contracts are
CREATE2-deployed); `05a` and `07` skip what an earlier run already did on the same chain; the
relayer reads the chain first and does only what is missing. `05c` is skipped when
`.run/edma/addresses.json` names a gate that has code on this chain; `05b`/`05d` when
`bridge-addresses.json` already holds L2EDM / L1EDSD (`05d` always, with `EDSD_TRANSFERS=closed`).

`EDMA_L1_MODE=beacon EDMA_L1_GLOAS_EPOCH=1 bash testnet/scripts/run-all.sh` does the same on an L1
with **Gloas/Amsterdam** from epoch 1, as Sepolia today (6.9); `01-l1-up.sh` waits for the fork.
Add `EDMA_BATCHER_DA=calldata` (or `auto`; default `blobs`) for the launch's batcher setting: the
choice is recorded in `.run/l1.env` and `04-up.sh` checks the batches accordingly (8.2).
`EDMA_L1_MODE=fork bash testnet/scripts/01-l1-up.sh` starts the L1 as an anvil **fork of Sepolia**
through a public endpoint instead (section 6.8). `EDMA_L1_MODE=beacon bash testnet/scripts/run-all.sh`
runs everything against a **real L1 with a beacon node**, with the batcher posting **blobs**
(section 6.9).

## 5. What the smoke test proves (measured)

Development run on op-contracts v9 (wave 8, records in `.run.old.1796146385/`); the final-tree run
is in section 4's note. Every L2→L1 leg below ran with the **rehearsal's short clocks** (proof
maturity 12 s, finality delay 6 s): with the standard 7-day clock no L2→L1 leg could finish here.

| | check | result |
| --- | --- | --- |
| A | L1→L2 deposit: 0.05 ETH to the `L1StandardBridge` proxy | the exact amount on L2 after 9 s (L1 gas 619,326) |
| B | an L2 transaction → its batch on L1 → a type-5 game covering it | safe head passed its block after 26 s; game #53 covered it |
| C | an attestor admitted through the **admin path** (one Safe transaction) | admitted and network-approved |
| D | one trade order created, funded, settled through PoV | settled, fee 5 USDvf, 995 released; `settle` 663,285 L2 gas |
| D2 | (since wave 12, both modes) **redemption**: the supplier redeems 10 USDvf, the redeemer settles it | 10 USDvf burned, `totalRedeemed` +10, nothing pending (closed run: 194,628 + 71,804 L2 gas) |
| E | `exportRecord` + `exportAttestors` of the trade record | two L2→L1 messages |
| F | **energy**: Safe admits a meter operator and a certificate registry (4 registry calls, 293,020 gas); `registerDevice`; a 4-hour 1,250 kWh meter window through PoV (679,615 gas) → **125 ETT**; `mintCLE(1, REC)` (392,526) → certificate #1, 25 ETT left; `bindSerial` to I-REC serial (512,149) | all PASS |
| H | **16 attestors**: Safe registers an application owned by TEST_USER; schema of 16 roles; `verify` with 16 attestations (1,538,629 L2 gas); `exportRecord` + `exportAttestors` (222,430 L2 gas) | record with 16 attestors exported |
| J | **L2EDM as BurnReserve's EDM**: 10,000 stand-in EDM L1→L2 to the operator (arrived after 9 s); reserve topped up to the minimum buyback (156.25 USDvf; fees alone are below `ceil(periodCap/64)`); `openBuyback` + `closeBuyback` with 312.5 EDM | **312.5 EDM burned in supply** (`destroyedInSupply`, L2EDM supply fell by exactly that) |
| I | (`EDSD_TRANSFERS=open`; closed: the bridge-out is refused, `RecipientNotParticipant(L2StandardBridge)`, see section 4) **USDvf L2→L1→L2** with `L1EDSD` through the v9 StandardBridge: 100 USDvf out (`bridgeERC20To`, 180,624 L2 gas), relayed by `relay.js` (source `edsd-bridge`); 40 back (`L1StandardBridge.bridgeERC20To`, 640,242 L1 gas) | 100 L1EDSD minted; 40 USDvf back on L2 after 10 s; L1EDSD supply 60 = L2 escrow 60 |
| R | `script/relay/relay.js` **as it is now (no shim)** on all exports and the USDvf withdrawal | generation detected (`AnchorStateRegistry` …), super-root game 66 found by L2 timestamp, 5 proofs, 5 finalizations each `RelayedMessage` at the first attempt; mirror = gate field by field (incl. `storedStatusOf`); `L1EDSD supply ≤ escrow` checked; 1 min 46 s from first read to verification |
| G | a **revocation delivered by the keeper with no manual step**: TEST_USER revokes the 16-attestor record | keeper (`script/keeper`, own container, `safe` head) exports the status, proves, finalizes: `storedStatusOf` REVOKED on L1 **115 s** after the L2 revocation (final run: 92–93 s, 547,093 L1 gas; fork run: 102 s) |
| J | the keeper **reports the burn**: after `BuybackClosed` it calls `reportBurned(150000)` (116,329 L2 gas) and carries it | `L1EDMBurnLedger.burnedOnL2` = 312.5 EDM; keeper health `ok`, no alert |

## 6. Findings (what the rehearsal established or corrected)

### 6.1 op-deployer v0.9.0

- **Worked:** `bootstrap superchain`, `bootstrap implementations`, `apply`, `inspect` against a
  live local L1, with EOAs as owners. All role addresses came from parameters.
- `init --intent-type standard-overrides` **refuses an L1 it has no standard OPCM for**:
  `error getting OPCM impl address: unsupported chainID: 7409`. The state file therefore comes
  from `init --intent-type custom` and the intent from `config/intent.template.toml` (the exact
  field set `init` writes for standard-overrides on Sepolia, plus `opcmAddress` = own OPCM). On
  Sepolia `init` works but pre-fills Optimism's OPCM (`0x160f0fe4…939cc`) and Optimism's
  challenger; with D3 = own contracts both must be replaced, which the template does.
- The OPCM to put into the intent is **`opcmV2Address`** of `implementations.json`.
- `bootstrap implementations` takes `--superchain-proxy-admin` in addition to the flags the docs
  list, `--mips-version` defaults to 8 (the docs' `"2"` is stale), and it has the flags that set
  the withdrawal clocks for every chain deployed from these implementations:
  `--proof-maturity-delay-seconds`, `--dispute-game-finality-delay-seconds`,
  `--dispute-max-clock-duration`, `--dispute-clock-extension`, `--withdrawal-delay-seconds`.
  **In v0.9.0 the delays are a property of the bootstrap, not of the intent** (the plan's
  `deployOverrides` idea is v0.10.0).
- On a custom L1 no ZK game is deployed (`zkDisputeGameImplAddress` and
  `sp1PlonkAdapterSingletonAddress` are zero).
- The bootstrap is resumable: the first run of `bootstrap implementations` stopped after 14 of its
  29 transactions when the deployer ran out of ETH; the second run sent the remaining 15.
- **Fee bidding.** op-deployer bid a priority fee of 5, then 25, then **50 gwei** on anvil, in
  local and in fork mode alike (a fresh anvil suggests 1 gwei and the first bid was 5 gwei; each later bid was higher, which
  fits a bid of several times the node's suggestion while anvil derives its suggestion from the
  tips just paid — the cause was not traced in op-deployer's code). op-deployer
  has no fee flag. The 2.0 ETH of H9 were used up after 19
  transactions (5 + 14). The error op-deployer prints is misleading: `failed to estimate gas: execution
  reverted, reason: 0x` (anvil rejects the estimate because the balance cannot cover gas limit ×
  fee cap). On Sepolia today `eth_maxPriorityFeePerGas` is 2 wei and the base fee about 10 wei
  (publicnode, 1 Dec 2026), so the same behaviour costs almost nothing there — but check the
  provider's `eth_maxPriorityFeePerGas` on launch day before starting step 2.
- `apply` is **one** L1 transaction (8.96 M gas) and takes seconds; the genesis is built locally.
- `rollup.json`: forks through **Karst at 0, no `lagoon_time`** — confirmed (plan 8.2 item 2).
  Batch inbox `0x0050ddbcb336fdf929260aaf414ae1d6521b672d`; block time 2, sequencer window 3600,
  drift 600, channel timeout 300; gas limit 30,000,000 as given.

### 6.2 Roles and owners

- L1: `OptimismPortal.guardian()`, `SystemConfig.owner()` and the chain ProxyAdmin's `owner()`
  read back as the three role addresses of the intent / bootstrap.
- **`l2ProxyAdminOwner` is written into the genesis as given** (`ProxyAdmin(0x4200…0018).owner()`
  returned the plain address). op-deployer does not alias it. With a Safe as L1 owner the
  operator must write the **aliased** Safe address (`.env.example`); with an EOA (rehearsal) the
  plain address is the controllable one. (Plan 5.5 / 8.2 item 7: settled.)
- Fee vaults: recipient as given, withdrawal network `1` (L2), minimum 10 ETH.
- The governance-token predeploy `0x4200…0042` has **no code** on this chain.

### 6.3 Safe on L2 chain 7410 — verified

| contract (Safe v1.3.0, "eip155" set) | address | in the genesis |
| --- | --- | --- |
| Safe singleton | `0x69f4D1788e39c87893C980c06EdF4b7f686e2938` | **yes** |
| SafeL2 singleton | `0xfb1bffC9d739B8D520DaF37dF666da4C687191EA` | **yes** |
| MultiSend / MultiSendCallOnly | `0x998739BF…9EDa` / `0xA1dabEF3…102B` | **yes** |
| SafeSingletonFactory | `0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7` | **yes** |
| **GnosisSafeProxyFactory** | `0xC22834581EbC8527d974F8a1c97E1bEA4EF910BC` | **no** |
| CompatibilityFallbackHandler | `0xf48f2B2d2a534e402487b3ee7C18c33Aec0Fe5e4` | **no** |

So a Safe **can** exist on the L2, but not out of the box: the proxy factory has to be deployed
first. `smoke/prepare-l2.js` sends the official creation code
(`@gnosis.pm/safe-contracts@1.3.0`, fetched from unpkg) through the preinstalled
SafeSingletonFactory with salt 0 and refuses to continue unless the CREATE2 address is
`0xC228…10BC`, the address the same factory has on Sepolia (code present there, checked on
publicnode). One transaction, 867,832 L2 gas. The admin Safe of the rehearsal is a real
2-of-3 `SafeL2` proxy; the deploy script's rail "the admin has code" passed against it, and the
Safe executed the handover and the attestor admission.

Not done: the fallback handler (the rehearsal's Safe has none; needed for EIP-1271 signatures
and by the Safe web interface), and any Safe user interface. Whether Safe{Wallet} can be pointed
at chain 7410 was not checked; the handover batch is also written as Safe Transaction Builder
JSON (`.run/edma/safe-handover.txbuilder.json`) for whatever tool the owners use.

**Transaction Builder files, checked against the app's source (2 Dec 2026).** The import code of
the open-source Transaction Builder (`safe-global/safe-react-apps`, commit `118f25d`, app version
1.19.0: `lib/checksum.ts`, `lib/storage.ts`, `store/transactionLibraryContext.tsx`,
`pages/CreateTransactions.tsx`; read from GitHub, nothing uploaded) was re-implemented offline in
`packages/contracts/script/ops/lib/txbuilder.js`; it reproduces the app's own checksum test vector
byte for byte (`0x4ecbfd36…db64c`). What the importer requires: an object with `meta` and
`transactions`; every `value` a **string** (else "Make sure all numbers are encoded as strings");
`chainId` a string equal to the Safe's chain (string compare, else "This batch is from another
Chain"); with `data` set the call is taken as is (`to` is **not** re-checksummed); and
`meta.checksum` = keccak256 of the app's key-sorted serialization with `meta.name` null and the
checksum removed — missing or different, the app shows **"This batch contains some changed
properties since you saved or downloaded it"**. **Defect found and fixed:** neither generator
(`script/ops` `--safe-batch`, `smoke/lib.js` for the hand-over) wrote `meta.checksum`, so every
file so far (the ten hand-over files in `.run.final-*` / `.run.old.*`, all 8 transactions, all
otherwise valid) would have loaded with that warning in front of the signing owners. Both now
build through `txbuilder.js` (checksummed `to`, decimal `value`, `chainId` string,
`txBuilderVersion` 1.19.0, `meta.checksum`). `node script/ops/txbuilder-check.js --chain-id 7410
--safe <Safe> <file>` checks any file offline before signing.

**Executed, not only well-formed.** `06-handover.sh` now writes the hand-over file, reads it back,
validates it and executes **the file's** transactions (as the app hands them on:
`{to, value, data}`) through the Safe as one `MultiSendCallOnly` DELEGATECALL signed by 2 of 3
owners — what the Safe interface does with a loaded batch. `scripts/safe-batch.sh` does the same
for an operator-tool file: the EDMA guardian pauses the five L2 contracts (`script/ops pause-all
--send`), `script/ops unpause-all --safe-batch` writes the admin's batch, the file is checked
offline and executed through the Safe, and `paused()` is read back on all five (results below,
run of 2 Dec 2026 evening, `.run.final-wave11-gloas-calldata/`). **Results:** the hand-over file
(8 transactions, checksum `0xf4236eee…5569`) validated and executed: 13 read-back checks ✓.
`safe-batch.sh`: the guardian paused all five; `unpause-all` wrote a 5-call batch (checksum
`0x4e339c40…326d`, `txbuilder-check.js`: OK); executed from the file as one Safe transaction
(`DELEGATECALL` to MultiSendCallOnly `0xA1dabEF3…102B`, 516 bytes, 2-of-3 signatures, 118,556 L2
gas, `ExecutionSuccess`, Safe nonce 4 → 5); `paused()` false on all five afterwards. Found on the
way: `script/ops/run.sh --env EDMA_L2_RPC_URL=…` was silently overridden by the wrapper's default
(`docker run` takes the last `-e`); fixed. **Still unproven:** loading a file in the Transaction Builder in a
browser (a Safe interface would first have to support chain 7410: not checked, nothing was
uploaded anywhere), the Safe interface's own transaction encoding (re-implemented here from the
app's hand-over to `sdk.txs.send`), and signing with hardware wallets.

### 6.4 Dispute games: type 5 in op-contracts v9.0.0 is not what the plan describes

`respectedGameType()` is **5** and only type 5 has an implementation (0, 1, 4, 9: none), bond 0.
But `SuperPermissionedDisputeGame` 1.1.0 is a **simplified game**: read from the deployed
contract and from the v9.0.0 source, it **resolves `DEFENDER_WINS` in the transaction that
creates it** (`status()` = 2, `resolvedAt` = `createdAt`); it has no claims, no clock and no
moves (`claimDataLen`, `maxClockDuration`, `resolveClaim` revert). An invalid proposal is stopped
by blacklisting the game through the `AnchorStateRegistry` (guardian) before the finality delay
has passed. Consequences:

- A withdrawal needs `max(proof maturity, dispute-game finality delay)` after the proposal, not
  "game clock 3.5 d + finality delay". With the standard values of op-deployer v0.9.0 (7 d / 3.5 d)
  that is **7 days** from proof to finalization; the plan's "≥ 4 days" (R1, 9.5) assumed v10's
  per-chain minimum delays, which this release does not have.
- `--dispute-max-clock-duration` and `--dispute-clock-extension` do not affect phase 1.
- **op-challenger has nothing to resolve** for type 5 and was not run. What the plan expects it
  to do on a permissioned chain (resolve games, advance the anchor) either does not exist here or
  was not examined (anchor updates). The guardian's blacklist is the only defence in phase 1:
  op-dispute-mon or an equivalent check of every proposal matters more, not less.
- The proposer flag is `--superroot-rpcs` (alias `--supernode-rpcs`, env
  `OP_PROPOSER_SUPERROOT_RPCS`), pointed at the chain's own op-node with `--safedb.path`; it works
  for a single chain without op-supernode. `OP_PROPOSER_GAME_TYPE=5`. (Plan 8.2 items 3, 4.)

### 6.5 The relayer (`script/relay`) on this release

Wave 7 found that `relay.js` stopped at stage 1 on this release (`game.l2BlockNumber()` does not
exist on a super-root game) and worked only behind a JSON-RPC shim. Wave 8 changed the relayer
itself and retired the shim: it probes the portal (`anchorStateRegistry()` + the registry's
getters) and every game type (`l2BlockNumber()` vs `l2SequenceNumber()` /
`rootClaimByChainId(l2ChainId)`), maps the game's L2 timestamp to the block through
`rollup.json` (`--rollup-config`) and checks the block's own timestamp, reads `maxClockDuration`
only for an IN_PROGRESS game, decodes the prefixed errors and treats
`OptimismPortal_InvalidProofTimestamp` at prove time as "wait one L1 block". In the run of
section 5 it relayed everything at the first attempt (no retry). See `script/relay/README.md`.

### 6.6 Deposits cost more gas than tools assume

A plain ETH transfer to the `L1StandardBridge` proxy used **636,426 gas** (first deposit) and
619,326 (later ones); `eth_estimateGas` says 664,447. A fixed limit of 400,000 ran out of gas
(375,148 used, reverted). Bridge scripts and the bridge UI (stream F) must estimate.

### 6.7 Execution and consensus clients

- **op-reth v2.10.0 works** as the sequencer's execution client with `op-node v1.21.0`
  (`--l2.enginekind=reth` is the default). No init step; `--chain genesis.json`. It prints
  `Unknown block time, pending block timestamps may be off chain=7410 fallback=2` (harmless).
- op-node needs `--rollup.l1-chain-config` for an L1 it does not know, as a **bare chain config**
  (not wrapped in `{"config": …}`), and its `blobSchedule` accepts `cancun` and `prague` but
  rejects the key `osaka` (`json: unknown field "osaka"`). Not needed on Sepolia.
- anvil has no beacon API: in modes `local` and `fork` op-node runs with `--l1.beacon.ignore` and the
  batcher with calldata. Mode `beacon` (6.9) has a real beacon node and blobs.
- The first batch reached L1 and was derived 18 s after start; the first game 47 s after start.

### 6.8 Fork mode (anvil fork of Sepolia through a public endpoint)

Practical and reliable enough to be a second mode: `EDMA_L1_MODE=fork` starts anvil with
`--fork-url https://ethereum-sepolia-rpc.publicnode.com` (no account, no key; override with
`EDMA_SEPOLIA_RPC_URL`), chain id 11155111, forked here at block 12,251,186. **Measured:** steps
1–4 ran unchanged — bootstrap, apply, op-reth, op-node (without `--rollup.l1-chain-config`:
`compose.fork.yaml`), batcher, proposer; first L2 block 4 s after start, safe head 17 s, finalized
44 s, first game 45 s. **Wave 8: the whole run (steps 0–7, the extended smoke test of section 5)
passed in fork mode** (`EDMA_L1_MODE=fork bash testnet/scripts/run-all.sh`, records in
`.run.old.1796148213/`): EDMA deployment with PoVMirror, L1EDMBurnLedger and L1EDSD on L1 chain
11155111, the relayer on the exports and the USDvf withdrawal (2 min 0 s, every message relayed at
the first attempt), USDvf back to L2 after 10 s, the keeper's revocation on L1 102 s after the L2
revocation and its burn report on the ledger. Gas inside the L1 targets was identical to local
mode (section 8.1); prove transactions differed by up to 42,000 gas (Sepolia's storage state).
L1 gas of the run: op-deployer 53.3 M (as before), EDMA deployer 5.35 M (PoVMirror 1.45 M,
L1EDSD 1.53 M, ledger + stand-in EDM 1.0 M, deposits), relayer 4.20 M for 10 transactions,
keeper 1.15 M for 4.

**These fork-mode numbers are pre-Amsterdam (checked 2 Dec 2026).** The pinned anvil (Foundry
v1.8.3) forks Sepolia with hardfork **BPO2** by default (`anvil_nodeInfo` → `hardFork: Bpo2`), i.e.
**without** Sepolia's Amsterdam rules: estimating a creation of 24,576 bytes of code on such a fork
(block 12,256,827) gives **4,971,740** gas, against **38,118,330** on Sepolia itself and on the
local Gloas L1. With `--hardfork amsterdam` the same anvil gives **37,817,028** — Amsterdam-like,
but 301,302 gas below Sepolia, so anvil 1.8.3 implements a different revision of the repricing
(`--hardfork osaka` / `prague`: 4,971,740; `glamsterdam` is unknown to it). Hence the 1 Dec fork
run's 53.3 M gas and "everything works" say nothing about Sepolia today; mode `beacon` with
`EDMA_L1_GLOAS_EPOCH` (6.9) is the Amsterdam rehearsal. Fork mode was not re-run with
`--hardfork amsterdam` (the inexact repricing would give yet another set of numbers); what fork
mode measured that still holds is *which* contracts already exist on Sepolia (section 8).

What fork mode adds over local mode: op-deployer runs against Sepolia's real state. Many
implementation contracts of op-contracts v9.0.0 already exist on Sepolia at the same CREATE2
addresses and are reused, so the bootstrap is much smaller there (section 8). Still no ZK game
(`zkDisputeGameImplAddress` zero) with v0.9.0.

Limits: the fork depends on a free public endpoint (of three tried, `sepolia.drpc.org` refused
the free plan and `rpc.sepolia.org` no longer exists); it has no beacon API, so blobs are still
not covered in this mode (mode `beacon`, 6.9, covers them); anvil mines its own blocks after the fork point, so nothing of Sepolia's live
behaviour is exercised. `--fork-chain-id` cannot be used (anvil then demands
`--fork-block-number`); the chain id comes from `--chain-id`.

### 6.9 Beacon mode: a real L1, blobs (measured 2 Dec 2026)

`EDMA_L1_MODE=beacon` replaces anvil by a real L1 — **geth** (execution), a **Lighthouse beacon
node** and a **Lighthouse validator client** with all 64 genesis validators — so that the batcher
posts **blobs** and op-node reads them back through the **beacon API**, as on Sepolia.

**Why this setup.** Options tried cheapest first:

1. *The ops-bedrock devnet's L1* (`optimism/ops-bedrock`: geth v1.14.11, Lighthouse v5.2.1, genesis
   by `eth2-testnet-genesis deneb`, minimal preset). Rejected: it can only reach **Deneb**, and the
   pinned **op-batcher v1.19.0 posts blobs only with EIP-7594 cell proofs, which need Osaka on L1**
   (its release notes: "Blob transactions always carry EIP-7594 cell proofs, which require Osaka on
   the L1 chain"; without Osaka the only option is calldata).
2. **`ethpandaops/ethereum-genesis-generator` + current geth + Lighthouse in plain Compose: chosen.**
   One `docker run` writes the EL genesis, the CL genesis state and config, and `eth2-val-tools`
   (in the same image) writes the validator keystores; no host binary, no Kurtosis.

**Forks.** Sepolia, read on 2 Dec 2026 09:39 UTC from publicnode (`eth_config`,
`/eth/v1/config/spec`): Deneb (epoch 132,608), Electra (222,464), **Fulu** (272,640), BPO1 (274,176,
max 15 blobs), **BPO2** (275,712: target 14, max 21, update fraction 11,684,671), and **Gloas /
Amsterdam since epoch 353,024 (6 Oct 2026 13:53 UTC)**; 12 s slots, gas limit 200 M, blob
retention 4,096 epochs (≈ 18.2 days). The local L1 has **Cancun/Deneb, Prague/Electra,
Osaka/Fulu, BPO1 and BPO2 at genesis** (BPO2's parameters are Sepolia's), gas limit 200 M, chain id
7409, the **minimal preset** (8 slots of **6 s** per epoch, so finality comes in about 2.5 min
instead of 13), and **no Gloas** unless `EDMA_L1_GLOAS_EPOCH` is set — see "Gloas/Amsterdam" below.

| piece | image (tag @ digest in `versions.env`) | role |
| --- | --- | --- |
| genesis | `ethpandaops/ethereum-genesis-generator:6.2.9` | EL `genesis.json`, CL `config.yaml` + `genesis.ssz`, keystores (`.run/l1/`) |
| `l1` | `ethereum/client-go:v1.17.10` | execution, `--nodiscover --maxpeers 0`, engine API to the beacon node |
| `l1-bn` | `sigp/lighthouse:v8.3.3` | beacon node, **`--supernode`** (custodies every data column, so it can serve whole blobs after PeerDAS), API on `127.0.0.1:18552` |
| `l1-vc` | `sigp/lighthouse:v8.3.3` | validator client, 64 throw-away validators |

op-node takes this L1's chain config through `--rollup.l1-chain-config`, written by `01-l1-up.sh`
from the generated genesis. Found by starting op-node v1.21.0 on test files: it **accepts
`bpo1`/`bpo2` in `blobSchedule`** but rejects `osaka` (its release notes: "Osaka uses the
`blobSchedule.prague` entry") and the generator's `terminalTotalDifficultyPassed`, which the
script removes. op-deployer was unchanged: as in local mode the L1 id 7409 goes through `init
--intent-type custom` and our template (6.1). Funding is the genesis allocation (geth has no
`anvil_setBalance`), same amounts as local mode.

**Commands** (from `edma-contracts/`; all in Docker):

```bash
EDMA_L1_MODE=beacon bash testnet/scripts/run-all.sh   # steps 0-7 + gas report on the beacon L1
EDMA_L1_MODE=beacon EDMA_L1_GLOAS_EPOCH=1 EDMA_FINALIZE_AT_FLOOR=1 bash testnet/scripts/run-all.sh
                                                      # on Amsterdam, every finalization at the floor (8.1)
EDMA_L1_MODE=beacon EDMA_L1_GLOAS_EPOCH=1 EDMA_BATCHER_DA=calldata bash testnet/scripts/run-all.sh
                                                      # the launch's batcher setting (calldata) on Amsterdam
bash testnet/scripts/replica-check.sh                 # fresh op-reth + op-node from L1 alone (blobs or calldata)
bash testnet/scripts/safe-batch.sh                    # an operator-tool Safe batch, checked and executed (6.3)
bash testnet/scripts/blob-measure.sh <label> <s> <tx/s> <payload B> [blobs|calldata|auto] [max channel duration] [target frames]
bash testnet/scripts/beacon-failure.sh beacon|funds   # beacon API outage / batcher without funds
bash testnet/scripts/sepolia-fees.sh                  # today's Sepolia fees (read-only, public RPC)
bash testnet/scripts/down.sh --wipe                   # removes the L1 volumes too
```

**Run of 2 Dec 2026 (12:04–12:36 local, 32 minutes, records `.run.final-wave9-beacon/`)**: every step passed,
including the full smoke test with relayer and keeper. Timings: L1 genesis + first blocks 32 s
(genesis delay 20 s), bootstrap 30 + 175 s, apply 11 s, first L2 block 3 s, **first safe head
32 s** (first blob batch), **first finalized 157 s** (real Casper finality on 48 s epochs), first
game 158 s, step 5 37 + 165 + 294 + 180 s, step 7 trade 226 s, energy 10 s, 16 attestors 44 s,
bridge out 40 s, relay 259 s (first attempt), bridge back 27 s, keeper 211 s (revocation
REVOKED on L1 199 s after the L2 revocation; it waits for the safe head, which here follows real
L1 blocks). Token names read back as in local mode. Gas report: op-deployer 90,529,678 (identical
to local), relayer 4,157,492 for 10 transactions, keeper 1,108,581 for 4, batcher **133
transactions of exactly 21,000 execution gas** each plus one blob.

**Proof that blobs carry the chain.**

- `smoke/blob-check.js --quick` (run by `04-up.sh`): all 11 batcher transactions to the inbox in
  L1 blocks 38..64 were **type 3**, each with one blob versioned hash and **0 bytes of calldata**;
  the beacon node served each blob, `sha256(kzg_commitment)` with version byte 0x01 equals the
  versioned hash; the OP blob header gives 82 bytes of channel data (0.06 % of the blob); op-node's
  safe head was past them (safe L2 75, L1 origin 59, current L1 64). With empty calldata, the safe
  head can only come from the blobs.
- op-node fetched them itself: Lighthouse's own metrics count **`/eth/v1/beacon/blobs`** requests
  (the Fulu endpoint: 271 after the replica check = the sequencer's and the replica's fetches)
  and 11 `/eth/v1/beacon/blob_sidecars` (those are `blob-check.js`). op-node v1.21.0 logs
  `Connected to L1 Beacon API, ready for EIP-4844 blobs retrieval.`
- **Data availability, `scripts/replica-check.sh`:** a fresh op-reth + op-node (`--p2p.disable`,
  no sequencer, only genesis, rollup config, L1 RPC and beacon API) derived the chain to the
  sequencer's safe head **828 in 12 s**, with the **same block hash and state root**
  (`0x5a452a0b…ff6181`, `0x9c1a73e1…790bd`).
- **Retention.** Lighthouse keeps blobs/columns for `MIN_EPOCHS_FOR_DATA_COLUMN_SIDECARS_REQUESTS`
  = 4,096 epochs (the generator's default, as on Sepolia): 4,096 × 48 s ≈ 2.3 days here, ≈ 18.2 days
  on Sepolia. Nothing expired in these runs, so the archiver path was **not** exercised. What a
  real deployment needs (checked against `--help` of op-node v1.21.0): `--l1.beacon-fallbacks`
  (alias `--l1.beacon-archiver`, "used to fetch blob sidecars not available at the l1.beacon (e.g.
  expired blobs)") pointing at a blob archiver or a beacon node that does not prune; the plan's
  claim (2.4/5.2: retention ≈ 18 days, archiver as fallback) holds. **New:** this op-node fetches
  `/eth/v1/beacon/blobs` (post-Fulu endpoint), so an archiver must serve that endpoint or op-node
  must fall back to `blob_sidecars` — whether `base-org/blob-archiver` does either after Fulu was
  not checked (plan 12.12 already lists it as open). A post-Fulu beacon node serves whole blobs
  only as a supernode (or semi-supernode, which reconstructs); the provider's beacon API must
  therefore be one that answers `/eth/v1/beacon/blobs` for recent blocks.

**Fees the clients bid here** (they matter for the cost section). op-batcher and op-proposer
v1.19 / v1.17 have `--txmgr.min-tip-cap` **1 gwei** and `--txmgr.min-basefee` 1 gwei by default.
On this L1 they bid a **50 gwei** tip (`Estimated gas fees & tip caps … gasTipCap=50,000,000,000`):
geth's fee oracle had learnt it from op-deployer's own bids (6.1). That drained the proposer's 0.5
ETH after about 40 games at the rehearsal's 30 s cadence (`failed to estimate gas: execution
reverted` again, as in 6.1); it was refilled for the measurements. Gas *units* are unaffected.
**Since 3 Dec 2026 the proposer is funded with 3 ETH** (`EDMA_PROPOSER_FUNDING`, default 3; both
L1 modes): the closed-mode run of 2 Dec 2026 drained the H9 0.5 ETH after 18 games at a 25 gwei
tip (≈ 0.027 ETH a game) while the relay waited for a game covering the exports. The symptom is
`failed to estimate gas: execution reverted, reason: 0x30116425` — Solady's LibClone
`DeploymentFailed()`: geth caps the estimate by the balance, the game's clone runs out of gas. That
run was unblocked by a 2 ETH transfer from the L1 deployer and repeated from nothing with the new
default (records `.run.final-wave12-closed/`). `test/validate.sh` check 13 keeps the default at
2 ETH or more.

**Channel cadence.** With `max-channel-duration` 5 the batcher sent a transaction every **2** L1
blocks, not 5: the duration counts from the channel's oldest L1 origin, which already lags the L1
head by the sequencer's `l1-confs` (2 here) and more. On Sepolia with 150 blocks and confs 4 the
difference is small (≈ 146), but short durations post more often than their value suggests.

**Failure behaviour (`scripts/beacon-failure.sh`, records `.run.final-wave9-beacon/failure/`).**

- *Beacon API down while op-node runs* (op-node pointed at a TCP proxy to the beacon node, proxy
  stopped for 244 s; the L1 itself kept producing blocks). op-node logged `Engine temporary error
  … failed to fetch blobs: get blobs from beacon client: http Get failed …/eth/v1/beacon/blobs/1298`
  and `backing off sequencer`; **derivation stopped at the first L1 block with a blob** (current L1
  1286 while the head went to 1321), the **safe head froze** (3,771) and the finalized head stopped
  at the same block once it caught up; the **unsafe head kept growing** at the normal 2 s rate
  (3,781 → 3,903), so users of the sequencer RPC see nothing. When the proxy came back,
  op-node **recovered by itself** without a restart: within 15 s the safe head jumped to 3,903 and
  derivation was back at the L1 head. Conclusion for launch: a beacon outage of minutes costs only
  safe-head lag; but it must not last beyond the sequencing window (3,600 L1 blocks = 12 h) and it
  stalls withdrawals and the keeper (they follow the safe head) — hence the plan's
  `--l1.beacon-fallbacks` and an alert on safe-head lag.
- *Batcher without funds for blob fees* (balance drained to 0.000001 ETH for 186 s). op-batcher:
  `Failed to create a transaction, will retry … insufficient funds for gas * price + value: … have
  1000000147000 want 1092000000131072` (= 21,000 × fee cap 52 gwei + 131,072 blob gas × blob fee cap
  1 gwei: the balance must cover the **caps**, not the price paid), then `operation failed
  permanently after 30 attempts`. The safe head froze (3,975), unsafe blocks continued. After the
  refill the batcher **resumed by itself** with the same channel (same `tx_id`), the safe head
  caught up within 30 s, no restart, no reorg. The batcher's balance alert must fire well before
  the caps of one transaction exceed it.

**Gloas/Amsterdam: the full rehearsal on a post-Gloas L1 (measured 2 Dec 2026).** Sepolia runs
Gloas/Amsterdam (ePBS, block access lists, `slotNumber` in the header, EIP-8037 state-gas
repricing) since 6 Oct 2026; the run above did not schedule it. A first trial (records
`.run.final-wave9-gloas-trial/`) got through the bootstrap but `op-deployer apply` failed with
`Proxy: delegatecall to new implementation contract failed`. Resolved:

- **Root cause of the `apply` failure: the L1 node's `eth_estimateGas` cap, not op-deployer or the
  contracts.** `apply --deployment-target calldata` gave the one transaction (OPCM `deploy`,
  selector `0xd576c5a0`); `debug_traceCall` with `callTracer` on the local geth showed the call
  running with **50,000,000 gas** — geth's default `--rpc.gascap`, which also caps
  `eth_estimateGas` — and the innermost failure: OPCM → `OPContractsManagerUtils` (delegatecall) →
  `ProxyAdmin.upgradeAndCall` → the new `OptimismPortal` proxy → `upgradeToAndCall` → delegatecall
  into the portal implementation's `initialize` (`0xc0c53b8b`): **out of gas**, re-thrown by the
  proxy as the message above. Most of the 50 M had gone into the `CREATE2` deployments before it (each
  proxy 3.26 M on Amsterdam: EIP-8037, as its text reads, charges 1,530 state gas per
  byte of code and 183,600 per new account; 24,576 bytes → 38.1 M measured). With the cap lifted (`--rpc.gascap 0`) the same call succeeds with
  **55,029,522 gas used**; `eth_estimateGas` returns **55,467,431**; `apply` then passed in 15 s.
  The op-deployer v0.9.0 broadcaster lets the node estimate (since v0.8.0) and op-contracts v9.0.0
  already carries the Glamsterdam gas constants (release notes, read 2 Dec 2026): no newer release
  is needed. **Sepolia consequence:** the provider's estimate cap must exceed ≈ 60 M. publicnode's
  Sepolia RPC answered an estimate of a 40,000-byte creation (≈ 61.9 M) with a number on some
  requests and `out of gas: gas required exceeds: 50000000` on others (its backends differ); a
  provider or own node without a 50 M cap is required for step 3 (section 7).
- **A second trap: a transaction estimated before the fork and mined in the first Amsterdam block
  runs out of gas.** With the fork at epoch 1 (slot 8 = block 8) the 2nd `bootstrap superchain`
  transaction was estimated at 782,781 gas pre-fork and failed on chain in block 8 (`contract
  creation code storage out of gas`). `01-l1-up.sh` now waits until the L1 head is past
  `amsterdamTime` before returning. On Sepolia the fork is long past; nothing to do there.
- **geth `--rpc.txfeecap 0`** stays (op-deployer's 38.5 M-gas transactions at its 25 gwei bids
  exceed geth's 1 ETH default).
- **The whole run then passed on the post-Gloas L1** (`EDMA_L1_MODE=beacon EDMA_L1_GLOAS_EPOCH=1`,
  steps 1–7 and the gas report; about 12:45–13:25 UTC; records `.run.final-wave9-gloas/`): L1 genesis and
  fork 75 s (fork at block 9 incl. waiting), bootstrap 31 + 173 s (5 + 29 transactions, no
  failure), apply 15 s, first L2 block 4 s, **first safe head 27 s (blobs)**, finalized 135 s, first
  game 135 s, step 5 32 + 177 + 302 + 174 s (12 contracts + PoVMirror, 211 wiring checks, deployer
  retires; L1EDSD 15 checks), handover 3 s, smoke trade 216 s, energy 10 s, 16 attestors 44 s,
  bridge out 43 s, **relay 265 s** (all 5 withdrawals relayed, mirror = gate), bridge back 27 s,
  **keeper 224 s** (revocation REVOKED on L1 212 s after the L2 revocation; burn report 312.5 EDM
  on the ledger). `SMOKE TEST PASSED`. Every L1 block the rollup used was an Amsterdam block (the
  head carried `slotNumber` and `blockAccessListHash`); op-node v1.21.0 derived from them with no
  header-verification error (its only two errors in the log were the planned geth restarts).
- **Blobs after Gloas:** 153 batcher transactions, all type 3, one blob each, 0 bytes calldata.
  Lighthouse v8.3.3 answers `/eth/v1/beacon/blob_sidecars` on a Gloas block with `400 block is
  pre-Deneb and has no blobs`; the commitments are in the block's `signed_execution_payload_bid`
  and the blobs come from `/eth/v1/beacon/blobs` (what op-node uses). `smoke/blob-check.js` now
  reads it that way: sha256 of each commitment = the transaction's versioned hash, 83 bytes of
  channel data per blob. **`replica-check.sh`**: a fresh op-reth + op-node derived to the
  sequencer's safe head 984 in 13 s from L1 alone, same block hash `0xdc97d633…49c7` and state root
  `0xa219b805…640b`.
- **Not matched, still:** the L1 block gas limit starts at Sepolia's 200 M but drifts towards the
  clients' 60 M default (135.7 M at the end of the run). geth's `--miner.gaslimit` does not stop it
  after Gloas (the proposer's bid sets it) and Lighthouse's `vc --gas-limit` refuses to start
  without `--builder-proposals` (tried: the L1 stopped producing blocks for about a minute until
  reverted). Run `apply` (55.5 M) within the first ≈ 1,200 blocks of a fresh L1. Slots are 6 s
  (minimal preset), Sepolia's are 12 s.
- **Gas on Amsterdam:** section 8 ("Amsterdam"). In short: op-deployer 629.8 M gas from nothing
  (7.0 × section 8's 90.5 M), ≈ 367 M on Sepolia's state; every L1 contract deployment 6–7 ×;
  a proposer game 1.07 M (4.5 ×); relayer and keeper transactions 1.5–4 ×; and the L1 targets of
  four of the seven relayed message types now use **more** gas than their L2 `minGasLimit` floor
  (section 8.1).

**Calldata batches on Amsterdam (the launch setting; 2 Dec 2026 evening, records
`.run.final-wave11-gloas-calldata/`).** `EDMA_BATCHER_DA=calldata` with the Gloas L1: the whole
run passed (L1 + fork 76 s, bootstrap 35 + 181 s, apply 33 s, first safe head **25 s**, finalized
131 s, first game 137 s, step 5 36 + 379 + 381 + 267 s, handover 4 s, trade 230 s, energy 14 s,
16 attestors 46 s, bridge out 42 s, relay 394 s, bridge back 30 s, keeper 186 s — revocation
REVOKED on L1 172 s after the L2 revocation; `SMOKE TEST PASSED`).

- `smoke/blob-check.js --quick` (now per `BATCHER_DA_TYPE`): the 10 batcher transactions of L1
  blocks 49..73 were **type 2, no blob**, their calldata a version-0 payload of well-formed frames
  (586 bytes of channel data); op-node's safe head was past them (safe L2 72, current L1 73). The
  same check over the whole run before the `auto` window (L1 1..864, `measure-whole-run-calldata.json`):
  **261 batcher transactions, 0 of type 3, 0 blobs, 955,791 bytes of frames**.
- **`replica-check.sh`:** a fresh op-reth + op-node derived to the sequencer's safe head **1,086 in
  18 s** from L1 alone, same block hash `0x1571d1c2…4cc5` and state root `0xdc240728…47ed`. Every
  batch it read was calldata, so derivation from calldata on Amsterdam blocks is proven.
- Gas of every calldata batch on Amsterdam: **15,000 + 64 × calldata bytes, exactly** (least-squares
  fit over every window, residual 0; zero bytes cost the same as others) = EIP-2780's 15,000 base
  and EIP-7976's floor of 64 gas a byte — the constants op-batcher v1.19.0 itself uses
  (`amsterdamTxBaseGas`, `amsterdamCalldataFloorGasPerByte` in `op-batcher/batcher/driver.go`).
  Before Amsterdam: 21,000 + 40 a non-zero byte. Gas report of the run: batcher 172 transactions,
  50,210 gas on average (largest 1,118,360); proposer 32 games, 1,068,839 on average.

## 7. What changes for the real Sepolia launch

| input | rehearsal | launch |
| --- | --- | --- |
| L1 | anvil in Compose (`l1` service) | **no `l1` service**: every `http://l1:8545` becomes the provider's execution RPC, and op-node gets `--l1.beacon` (+ `--l1.beacon-fallbacks`) instead of `--l1.beacon.ignore`. The URLs contain the API key: server-side env file, never the repository (H3) |
| L1 RPC limits (Amsterdam) | own geth with `--rpc.gascap 0`, `--rpc.txfeecap 0` (`compose.beacon.yaml`) | the provider's **`eth_estimateGas` must accept more than 60 M gas**: `apply` is one transaction of 55.5 M (6.9). Check before step 3 with a read-only estimate of a 40,000-byte creation (≈ 61.9 M on Amsterdam, `0x6200 9c40 6000 f3` as `data`); an RPC that answers `gas required exceeds: 50000000` cannot run `apply` (publicnode answered both ways, depending on the backend). Also no fee cap below ≈ 0.2 ETH a transaction (55.5 M × the bid) |
| L1 chain id | 7409 | 11155111 (`EDMA_L1_MODE=fork` already exercises this id; `compose.fork.yaml` drops `--rollup.l1-chain-config`) |
| role addresses | `.secrets/roles.env` generated with keys | `.secrets/roles.env` written by hand from `.env.example`: the **Safe addresses** (L1 ProxyAdmin owner, SystemConfig owner, Guardian), the **four operational key addresses** (batcher, proposer, challenger, sequencer / unsafe block signer), fee recipient. `L2_PROXY_ADMIN_OWNER_ADDRESS` = the **aliased** L1 Safe |
| deployer key | from `.secrets/keys.env` | typed at a silent prompt by a human (`load_deployer_key` in `scripts/lib.sh` prompts when no key file exists); funded with Sepolia ETH (H7, H9) |
| operational keys | one env file per service in `.secrets/` | KMS + op-signer (`OP_*_SIGNER_ENDPOINT`, `…_SIGNER_ADDRESS`) or root-owned env files (D8) |
| withdrawal clocks | 12 s / 6 s (`REHEARSAL_*`) | `EDMA_STANDARD_CLOCKS=1 bash testnet/scripts/02-bootstrap.sh`: no clock flag, standard values (7 d proof maturity, 3.5 d finality delay) — or a deliberate D5 choice passed through the same five flags |
| batcher | calldata, channel 5 L1 blocks (mode `beacon`: blobs, or calldata with `EDMA_BATCHER_DA=calldata`) | `OP_BATCHER_DATA_AVAILABILITY_TYPE=calldata` at launch (8.2 "On Amsterdam": a quiet chain is ≈ 40 × cheaper on calldata at today's Sepolia blob fees; `auto` would pick blobs below ≈ 128 gwei blob base fee whatever their fill), `OP_BATCHER_MAX_CHANNEL_DURATION=150`, `TARGET_NUM_FRAMES=1`, confirmations 4, safety margin 300 (plan 5.2); blobs with 6 frames once traffic passes ≈ 1.6 MB of channel data a day |
| proposer | every 30 s | `PROPOSAL_INTERVAL=3600s` |
| op-node | `--sequencer.l1-confs=2`, poll 1 s | defaults (`--sequencer.l1-confs=4`), `--l1.rpckind` of the provider |
| funding | `anvil_setBalance` | a human sends Sepolia ETH (H9); `01-l1-up.sh` is not run |
| EDMA admin | Safe built by `prepare-l2.js` with throw-away owners | the owners' Safe on L2: deploy the proxy factory once (6.3), create the Safe with the real owners, pass it as `ADMIN_ADDRESS`; `ADMIN_DELAY` as decided (H14), not 60 |
| EDM | `StandInL1EDM` deployed by `script/bridge/deploy-edm.js` with `ALLOW_STANDIN_L1_EDM=1` (allowed only on an L1 that is not a public Ethereum network: local mode, 7409); in fork mode (11155111) the script refuses it and `smoke/l1-edm.js` deploys it; then `L2EDM` + `L1EDMBurnLedger` by `script/bridge/deploy-edm.js` | no step 5b stand-in: `L1_EDM_ADDRESS` = the real EDM on Sepolia; `EDM_BURN_LEDGER` decided by the owner; `deploy-edm.js` runs **before** the main deployment (BurnReserve's EDM is immutable) |
| operator, redeemer | `EDMA_OPERATOR`, `EDMA_REDEEMER` role keys of this machine | the real operator and redeemer accounts (rail: neither may be the deployer); the deployer holds nothing after step 5c |
| L1EDSD admin | the L1 owner **EOA** with `ALLOW_EOA_ADMIN=1`; the deployer grants `PAUSER_ROLE` to the EDMA guardian and starts the hand-over (the EOA's `acceptDefaultAdminTransfer()` is not made in the rehearsal) | a Safe on Sepolia, no `ALLOW_EOA_ADMIN`; same script: the guardian is granted in the run, the Safe accepts the admin after the delay |
| relayer, keeper | role keys funded by `anvil_setBalance`; keeper as a container next to the stack, `EDMA_KEEPER_REPORT_BURNS=1` | KMS/env-file keys with Sepolia ETH; who runs and pays is open (O-20); with the standard clocks every L2→L1 leg takes about 7 days: run the relayer from a scheduler, the keeper as a long-running service |
| handover, attestors | Safe transactions signed by keys on this machine | the Transaction Builder batch signed by the owners (H15, H16) |
| contract verification | `--no-verify` | drop the flag or run `op-deployer verify` (plan 5.5) |
| DNS / public access | none (127.0.0.1) | `rpc.`, `ws.`, `explorer.`, `bridge.` hosts behind TLS; only a replica is public (H11, stream D) |

The commands of steps 2–7 are otherwise the same.

**The launch variant of steps 5 and 6 (29 Dec 2026).** `scripts/05-edma-deploy.sh` and
`06-handover.sh` now carry both kinds of run; the launch is the run **without a key file**
(`is_launch` in `scripts/lib.sh`: no `keys.env` beside `roles.env`). Its inputs are the addresses
of `.env.example` (section "Launch on Sepolia only") and the settings of `config/launch.env`;
`mac-host/README.md` sections 3.1 and 6 are the owner's procedure. What differs from the table
above, and why:

- **Roles are addresses**; the one key the step needs (the EDMA deployer's) is typed at the
  silent prompt `load_deployer_key` already used, now `load_role_key`. Containers get `roles.env`
  alone, not the directory that holds it.
- **Dry run first.** Without `--send` a step reads both chains through the loopback ports with
  curl and jq (no container), checks everything and records a stamp of the inputs; `--send` is
  refused without a stamp of the same inputs. Refused before the prompt: a wrong L1 or L2 chain
  id, a missing or zero address, a role that is the deployer, a Safe that is not the one announced
  (no code, another threshold, another owner set), an unset admin delay, `EDSD_TRANSFERS=open`,
  an unfunded deployer. After the prompt: a key that is not `EDMA_DEPLOYER_ADDRESS`.
- **The Safes are given and only checked.** The admin Safe on L2 can be made with
  `scripts/launch-safe.sh` (the rehearsal's code, with the owners' addresses) or by the owners;
  the Safe on L1 is the owners' Safe on Sepolia.
- **EDM**: not "the real EDM on Sepolia" — there is none. The L1 token of the testnet is
  `src/bridge/test/SepoliaTestEDM.sol`, a port of the EDM that is live on Ethereum, marked as a
  test token and deployed by `script/bridge/deploy-test-edm.js` with its supply and ownership
  leaving the deployer. `script/bridge` still refuses a stand-in on Sepolia.
- **Step 6 sends nothing**: it writes the hand-over file, runs `script/ops/txbuilder-check.js` on
  it and prints what the owners sign (`smoke/safe-sheet.js`: a Safe interface if one serves the
  chain, else `approveHash` + `execTransaction` from the owners' wallets). Run again after the
  Safe executed it, it reads back and records the completed hand-over.
- **L2 owner alias**: `mac-host/bin/launch-step.sh 02|03` refuse a Safe as L1 owner whose alias
  is not `L2_PROXY_ADMIN_OWNER_ADDRESS` (`render-intent.sh` would otherwise write the Safe's own
  address into the genesis, for good).

A rehearsal of the launch variant on the local L1 (not run yet; it needs the whole stack and a
Hardhat container): run steps 0–4 as usual, then point `EDMA_SECRETS_DIR` at a directory that
holds only a copy of `roles.env` (plus the launch addresses), set `EDMA_LAUNCH_ADMIN_DELAY=60` and
`EDMA_REHEARSAL_L1_SAFE_UNCHECKED=1` (no Safe exists on the private L1; ignored on a public one),
and give the throw-away `EDMA_DEPLOYER` key at the prompt: `launch-safe.sh --send`,
`05-edma-deploy.sh --send`, `06-handover.sh`.

## 8. L1 gas (measured)

**Pre-Amsterdam** (Sepolia today: section 8.0). Local mode, one complete run; read from the L1 with `scripts/gas-report.sh`
(`.run/gas-report.json`). ETH columns = gas × price.

| step | L1 tx | gas | largest tx | at 0.001 gwei | at 1 gwei | at 10 gwei | at 50 gwei |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `bootstrap superchain` | 5 | 2,893,080 | 1,483,961 | 0.000003 | 0.0029 | 0.029 | 0.145 |
| `bootstrap implementations` | 29 | 78,673,626 | 5,545,069 | 0.000079 | 0.0787 | 0.787 | 3.934 |
| `apply` (OPCM deploy of the chain) | 1 | 8,962,972 | 8,962,972 | 0.000009 | 0.0090 | 0.090 | 0.448 |
| **op-deployer total** | **35** | **90,529,678** | | **0.00009** | **0.0905** | **0.905** | **4.526** |
| *the same three steps on the Sepolia fork* | *16 (4 + 11 + 1)* | *53,269,384* (2,124,829 + 42,181,583 + 8,962,972) | *8,962,972* | *0.00005* | *0.0533* | *0.533* | *2.663* |
| PoVMirror deployment (EDMA) | 1 | 1,368,297 | | 0.000001 | 0.0014 | 0.014 | 0.068 |
| one ETH deposit L1→L2 | 1 | 619,326–636,426 | | | 0.0006 | 0.006 | 0.032 |
| relay of one record + its attestors (2 prove + 2 finalize) | 4 | 1,408,308 | 529,167 | 0.000001 | 0.0014 | 0.014 | 0.070 |
| batcher, per transaction (near-empty chain, calldata) | | 60,820 avg | 628,790 (the first) | | | | |
| proposer, per game | | 235,564 avg | 252,034 | | | | |

The largest single transaction is 8.96 M gas, below the 16,777,216 cap of EIP-7825, which the L1
stand-in enforced.

What it means for the plan's budget (H9: deployer 2.0, batcher 1.0, proposer 0.5, challenger 1.0,
two test wallets 0.25 each, Safes 0.1 each; about 5.5 ETH) — **pre-Amsterdam; superseded for the
deployer and the proposer by 8.0** (deployer ≈ 367 M gas on Sepolia, hold 4.0 ETH; proposer 4.5 ×):

- **Deployer.** 90.5 M gas on an empty L1, **53.3 M gas on Sepolia's state** (fork mode: 13 of the
  29 implementation transactions and one superchain transaction are not needed because the
  contracts already exist there). 2.0 ETH covers 53.3 M gas up to an effective price of 37 gwei,
  and 90.5 M up to **22 gwei**. Sepolia on
  1 Dec 2026: base fee about 10 **wei**, suggested tip 2 wei; even at 1 gwei the deployment costs
  0.09 ETH. The 2.0 ETH are ample unless Sepolia fees rise by four orders of magnitude; they were
  **not** enough on anvil, for the reason in 6.1.
- **Batcher** at the plan's cadence (one transaction per 150 L1 blocks = 48 a day): 48 × ~61,000 =
  2.9 M gas a day on calldata for a near-empty chain, 0.0029 ETH a day at 1 gwei. Blobs: measured
  in mode `beacon`, section 8.2 (a quiet chain's batch is 24,000 gas on calldata or 21,000 gas + one
  whole blob).
- **Proposer** at one game an hour: 24 × 235,564 = 5.7 M gas a day, 0.0057 ETH a day at 1 gwei
  (bond 0).
- **Challenger**: sent nothing (6.4).
- **Relayer** (not in H9; H17): 0.35 M gas per message on average, 1.4 M for a record with its
  attestor list. Finalize needs gas *limits* of 1.44 M / 2.41 M.
- Not on L1: the EDMA deployment itself is 68 L2 transactions, 26,567,259 L2 gas, largest
  4,260,320 (25 % of the L2 per-transaction cap); it cost 0.0095 ETH on the rehearsal L2. The
  deployer needs that on L2 through a deposit first.

On these numbers 5.5 Sepolia ETH is more than the launch needs at any fee level Sepolia has shown
this year; the budget is driven by the weeks of operation and by the batcher's data-availability
mode, now measured (8.2): a quiet chain on calldata spends ≈ 0.007 ETH a day with the proposer
(5.5 ETH ≈ 800 days), on blobs ≈ 0.03 (≈ 190 days at today's median blob fee, 59 at its maximum);
a heavily used chain ≈ 0.4–2.2 ETH a day on blobs and ≈ 4.7 on calldata.

### 8.0 On Amsterdam (Sepolia since 6 Oct 2026): measured 2 Dec 2026

**The figures above are pre-Amsterdam and do not hold for Sepolia today.** The same steps on the
post-Gloas L1 of 6.9 (`.run.final-wave9-gloas/gas-report.txt`, `scripts/gas-report.sh`; per-transaction
list `deployer-txs.txt` from receipts and call traces). ETH = gas × price; "today" = Sepolia read by
`scripts/sepolia-fees.sh` at 13:03 UTC (blocks 12,255,843–12,256,866: base fee median 8 wei, max
12; suggested tip 2 wei, p90 0.05 gwei; blob base fee median 5.35 gwei). op-deployer, op-batcher
and op-proposer bid at least a **1 gwei** tip (op-deployer's first bid here was 1 gwei, later
ones rose to 5 and 25 gwei on this L1 as in 6.1), so "today" for them is ≈ 1 gwei; the Node
scripts (EDMA deploy, relayer, keeper) bid the node's suggestion, ≈ 10 wei on Sepolia today.

| step | L1 tx | gas (Amsterdam) | × pre-Amsterdam | largest tx | at 1 gwei | at 10 gwei |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `bootstrap superchain` | 5 | 19,462,834 | 6.7 | 10,404,725 | 0.019 | 0.195 |
| `bootstrap implementations` | 29 | 555,303,006 | 7.1 | 38,215,705 | 0.555 | 5.553 |
| `apply` | 1 | 55,029,522 (estimate 55,467,431) | 6.1 | 55,029,522 | 0.055 | 0.550 |
| **op-deployer total, empty L1** | **35** | **629,795,362** | **7.0** | | **0.630** | **6.298** |
| **op-deployer on Sepolia's state** (inferred, see below) | **16** | **≈ 367,092,146** | | 55,029,522 | **0.367** | **3.671** |
| PoVMirror deployment | 1 | 10,183,897 | 7.0 | | 0.010 | 0.102 |
| L1EDSD deployment (+ 2 role txs) | 3 | 10,176,328 (deploy 10,008,608) | 6.5 | | 0.010 | 0.102 |
| L1EDMBurnLedger + stand-in EDM | 3 | 6,228,006 (largest 3,242,121) | 6.2 | | 0.006 | 0.062 |
| ETH deposit L1→L2 | 1 | 634,051 (first: 731,971) | 1.02 | | 0.0006 | 0.006 |
| prove one withdrawal | 1 | 535,794–565,082 | 1.8–2.0 | | 0.0006 | 0.006 |
| finalize one withdrawal | 1 | 437,043 (status) – 4,079,203 (16 attestors) | 1.8–4.1 | | 0.0004–0.004 | 0.004–0.041 |
| keeper: revocation + burn report (prove + finalize each) | 4 | 2,183,133 | 2.0 | 645,214 | 0.0022 | 0.022 |
| relayer: 5 withdrawals | 10 | 11,911,666 | 2.9 | 4,079,203 | 0.012 | 0.119 |
| **proposer, one game (dispute game creation)** | 1 | **1,070,444 avg** (largest 1,163,704) | 4.5 | | 0.0011 | 0.011 |
| batcher, one blob transaction | 1 | **15,000** exec + 131,072 blob gas | 0.71 | | 0.000015 + blob | |

- **Largest single transaction: `apply`, 55.0 M gas** (limit sent 55,467,431). Against Sepolia's
  200 M block gas limit: fits. Against EIP-7825's 2^24 (16,777,216) per-transaction cap: the
  transaction is far above it and was accepted — on Amsterdam that cap bounds only *execution* gas,
  state gas above it is paid from a reservoir (EIP-8037 text; consistent with what we saw: 25 of
  op-deployer's 35 transactions exceed 2^24). **The binding limit is the RPC's estimate cap
  (6.9): > 60 M needed.**
- **Shared implementations on Sepolia — the fork-mode saving still applies, re-checked on Amsterdam.**
  For every contract op-deployer created here, `eth_getCode` at the same address on Sepolia
  (publicnode, read-only): **12 implementation contracts (with the `SuperchainConfig` impl) and 7
  further contracts of `bootstrap implementations` already exist there with identical code** (e.g. `SystemConfig`, `L1StandardBridge`, `MIPS`, `PreimageOracle`,
  `SuperPermissionedDisputeGame`, `SuperchainConfig` impl). op-deployer skips existing CREATE2
  addresses (fork mode: 4 + 11 transactions instead of 5 + 29), so on Sepolia the bootstrap needs
  the 11 implementation transactions whose contracts are missing there (297,863,611 gas here) plus
  4 superchain transactions (14,199,013, without the `SuperchainConfig` impl) plus `apply`:
  **≈ 367 M gas**. This is an inference from code presence, not a run against Sepolia. The 11
  missing ones are the OPCM set (OPCM, utils, migrator, validator, container) and the
  implementations that carry the rehearsal's short clocks as immutables (`OptimismPortal`,
  `DelayedWETH`, `AnchorStateRegistry`, three dispute games); with `EDMA_STANDARD_CLOCKS=1` some of
  those may also exist on Sepolia (not checked).
- **Deployer budget to hold** (`L1_DEPLOYER`, op-deployer only): 367 M gas × price. At ≈ 1 gwei
  (today's base fee + op-deployer's minimum tip) **0.37 ETH**; at 10 gwei 3.7 ETH; if op-deployer's
  bids climb to 25 gwei as they did on this L1, 9.2 ETH. H9's 2.0 ETH covers an effective price up
  to **5.4 gwei** (3.2 gwei if nothing were shared). **Hold 4.0 ETH** on the deployer (10 gwei with
  ≈ 10 % margin), watch op-deployer's `gasTipCap` in the log, and stop and top up rather than let it
  run dry (the bootstrap resumes, 6.1). On this L1 op-deployer actually paid **7.12 ETH** (bids of
  5–25 gwei on 629.8 M gas).
- **Other roles at 1 gwei:** EDMA deployer ≈ 28.5 M gas = 0.029 ETH (3 ETH plenty); proposer at one
  game an hour **25.7 M gas = 0.026 ETH a day** (was 0.0057) — H9's 0.5 ETH lasts ≈ 19 days at 1 gwei;
  batcher on blobs 15,000 gas a transaction (EIP-2780 lowered the base cost); relayer ≈ 2.4 M gas per
  message (prove + finalize) on average, 7.0 M for a record with its 16-attestor list; keeper ≈ 1.1 M per delivery.
- Calldata batches on Amsterdam: **measured** (8.2, "On Amsterdam"): 15,000 + 64 gas a byte; a
  quiet batch 20,362 gas (was 23,955), a loaded one 2.9 M (was 1.8 M).

### 8.1 L1 gas of every relayed message type on op-contracts v9 (measured, wave 8)

From `smoke/message-gas.js` (call traces of the finalize transactions on the L1 stand-in); development
run of section 5. The final run gave the same target gas to the unit; prove transactions vary by
up to ±30,000 gas between runs (trie shape), finalize by a few gas. Final run, L1 totals: relayer
4,102,989 gas for 10 transactions, keeper 1,110,206 for 4, EDMA deployer 5.35 M (PoVMirror
1,450,915, L1EDSD 1,528,988, ledger + stand-in EDM 999,134, deposits). "target gas" is what the L1 target's call used; "floor" the message's
`minGasLimit` set by the sender on L2.

| relayed by | message | target gas | floor | used | prove tx | finalize tx | finalize gas limit sent |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| relayer | `PoVMirror.receiveRecord` | 300,569 | 450,000 | 66.8 % | 305,991 | 529,223 | 1,439,147 |
| relayer | `receiveAttestors`, 1 attestor | 78,388 | 1,200,000 | 6.5 % | 273,190 | 302,111 | 2,412,082 |
| relayer | `receiveAttestors`, **16 attestors** | 756,743 | 1,200,000 | 63.1 % | 289,093 | 999,303 | 2,451,718 |
| relayer | `L1StandardBridge.finalizeBridgeERC20` (100 USDvf → L1EDSD) | 98,462 | 200,000 | 49.2 % | 301,456 | 321,909 | 1,101,263 |
| keeper | `receiveStatus` (REVOKED) | 23,996 | 100,000 | 24.0 % | 272,209 | 245,803 | 966,021 |
| keeper | `L1EDMBurnLedger.receiveTotalBurned` | 70,285 | 150,000 | 46.9 % | 299,967 | 291,134 | 1,029,272 |

Every floor holds on v9 with margin; the tightest is `receiveRecord` (66.8 %, the same as on the
devnet). The finalize transactions need gas **limits** of 1.0–2.5 M (estimates from the estimation
address plus 25 %), far above what they use. The keeper's L1 spend for one revocation and one burn
report together: 1,109,113 gas by the table above (prove + finalize of both; no resolve needed on
type 5); the final run's own total for the keeper's four transactions was 1,110,206.

**On Amsterdam (run of 6.9, `smoke/message-gas.js`) four floors no longer cover their target:**

| relayed by | message | target gas | floor | used | prove tx | finalize tx |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| relayer | `PoVMirror.receiveRecord` | 1,443,929 | 450,000 | **320.9 %** | 542,342 | 1,849,423 |
| relayer | `receiveAttestors`, 1 attestor | 342,348 | 1,200,000 | 28.5 % | 538,094 | 742,911 |
| relayer | `receiveAttestors`, **16 attestors** | 3,659,803 | 1,200,000 | **305.0 %** | 553,997 | 4,079,203 |
| relayer | `finalizeBridgeERC20` (100 USDvf → L1EDSD) | 275,802 | 200,000 | **137.9 %** | 537,818 | 676,089 |
| keeper | `receiveStatus` (REVOKED) | 38,396 | 100,000 | 38.4 % | 565,082 | 437,043 |
| keeper | `L1EDMBurnLedger.receiveTotalBurned` | 247,525 | 150,000 | **165.0 %** | 535,794 | 645,214 |

All of them were relayed at the first attempt, because the relayer and keeper send gas limits
from `eth_estimateGas` and the messenger forwards everything it has, not just the floor. But the
floor is what the L2 sender guarantees to *any* finalizer: under EIP-8037 the new storage slots and
accounts of these targets are paid as state gas (the targets write fresh slots: 1,530 × 64 per
slot per the EIP), so a finalization by someone else with just enough gas for the floor would make
the message fail on L1 (it stays replayable on the `L1CrossDomainMessenger`; the replay path is
still untested, section 11). That the "target gas" includes the state gas is our reading of the
trace, not checked against the EIP's accounting in detail. Change needed outside `testnet/` (section 10 item 6).

**Finalizing at the floor (new floors, spec D-27; run of 2 Dec 2026, records
`.run.final-wave10-gloas-floors/`).** `EDMA_L1_MODE=beacon EDMA_L1_GLOAS_EPOCH=1
EDMA_FINALIZE_AT_FLOOR=1 bash testnet/scripts/run-all.sh`: the whole rehearsal on a post-Gloas L1
with the re-sized contracts, where the relayer (`relay.js --finalize-gas floor`) and the keeper
(`EDMA_KEEPER_FINALIZE_GAS=floor`) give every finalize transaction the **least gas limit the
portal accepts** (bisection with `eth_call`, exact to the unit), not an estimate; step 7 S adds a
status message relayed before its record (`smoke/status-first.js`); `smoke/message-gas.js
--require-floor` checks every finalize transaction from its call trace. All passed in 37 min
(`SMOKE TEST PASSED`, `FLOOR CHECK PASSED: all 8 messages …`):

| by | message | target gas | floor | used | finalize gas limit | baseGas | messenger got above baseGas | target given | outcome |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| relayer | `receiveRecord` (×2) | 1,443,929 | 2,200,000 | 65.6 % | 3,041,977 | 2,657,312 | 36,339 | 2,466,521 | relayed |
| relayer | `receiveAttestors`, 1 | 342,348 | 535,000 | 64.0 % | 1,288,502 | 962,300 | 36,339 | 798,696 | relayed |
| relayer | `receiveAttestors`, 16 | 3,659,803 | 5,560,000 | 65.8 % | 6,588,314 | 6,082,421 | 36,339 | 5,835,799 | relayed |
| relayer | `finalizeBridgeERC20` (100 USDvf) | 275,802 | 450,000 | 61.3 % | 1,199,113 | 875,950 | 36,339 | 713,695 | relayed |
| relayer | `receiveStatus` **before its record** | 117,146 | 250,000 | 46.9 % | 986,081 | 670,728 | 36,339 | 512,081 | relayed |
| keeper | `receiveStatus` (REVOKED) | 38,396 | 250,000 | 15.4 % | 986,081 | 670,728 | 36,339 | 512,081 | relayed |
| keeper | `receiveTotalBurned` (first update) | 247,525 | 400,000 | 61.9 % | 1,141,521 | 822,085 | 36,339 | 661,273 | relayed |

Read: at the least accepted gas limit the portal hands the messenger baseGas + 36,339 (its
`callWithMinGas` forwards all but 1/64 of what is left), and the messenger gives the target the
message's `minGasLimit` plus what it does not spend of its 200,000 constant overhead and the
calldata allowance (≈ 262,000–276,000 here). So "at the floor" means the target got about
floor + 0.27 M, the least ANY finalizer can make it get; every target used at most 66 % of its
floor. The target figures equal the measurements above to the gas unit (same handlers, same
state). Finalize gas limits needed: ≈ floor × 1.03 + 0.38 M (the portal's own work before the
call). The status-first case, not measured before, used 117,146: below the 133,004 the floor was
sized on. L2 gas per export is unchanged by the floors: `exportRecord` 195,547 L2 gas (195,503
in the run with the old floors; the difference is calldata bytes of a different record id and
floor), `exportAttestors` 116,667 (116,518; +149 for the per-call floor computed from the list).

### 8.2 Blob vs calldata: what the batcher costs (measured in mode `beacon`, 2 Dec 2026)

`scripts/blob-measure.sh` restarted op-batcher with one setting, ran `smoke/load.js` (or nothing),
let the queue drain, and `smoke/blob-check.js --measure` read every batcher and proposer
transaction of the window from L1 and every blob from the beacon node. L1 slots are 6 s here
(Sepolia 12 s), so cadences are given in L1 **blocks**. "Loaded" = 5 L2 transactions a second
(16,900 an hour) of 200 bytes of random calldata each to fresh addresses, for 600 s: the random
bytes do not compress, which makes it a heavy, worst-case-per-transaction load (4.82 MB of
compressed channel data per hour, 115.8 MB a day). Records: `.run.final-wave9-beacon/blob/`.

| window | DA | max channel duration (L1 blocks) | target frames | batcher tx | blobs / tx | blob fill | exec gas / tx | blob gas / tx | calldata / tx | channel data / h | proposer gas / game |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| quiet, 690 s | blobs | 5 | 1 | 57 (297/h) | 1.00 | **0.06 %** (83 B) | **21,000** | 131,072 | 0 | 24.7 kB | 234,931 |
| quiet, 690 s | calldata | 5 | 1 | 57 (297/h) | – | – | **23,955** | – | 83 B | – | 234,928 |
| loaded, 642 s | blobs | 10 | 1 | 19 (106/h) | 1.00 | 34.8 % | 21,000 | 131,072 | 0 | 4.82 MB | 234,930 |
| loaded, 642 s | blobs | 30 | 6 | 6 (34/h) | **1.50** | **73.4 %** | 21,000 | 196,608 | 0 | 4.82 MB | 234,928 |
| loaded, 641 s | calldata | 10 | 1 | 19 (107/h) | – | – | 1,826,597 | – | 45,285 B | 4.82 MB | 234,934 |

What the table settles:

- **A blob transaction costs 21,000 execution gas and one full blob of blob gas (131,072) whatever
  it carries.** A quiet chain fills 0.06 % of the blob it pays for; calldata for the same 83 bytes
  costs 23,955 gas. Calldata costs **40.3 gas per byte** of channel data (EIP-7623 floor:
  compressed data is all non-zero bytes); a blob holds 130,044 bytes.
- With 1 frame per channel the batcher sends one blob per transaction; with 6 frames and a
  longer channel it packed 1.5 blobs per transaction at 73 % fill. At this load a 30-block (3 min
  here) channel did not reach 6 frames; on Sepolia with 150 blocks it would close full at 6 blobs.
- A batcher whose balance cannot cover one transaction stops posting (seen by accident under the
  calldata load: 2.4 M gas × 50 gwei = 0.12 ETH per transaction drained the 1 ETH, the batcher
  stopped after six transactions, the safe head fell behind; window `load-calldata-10-unfunded`,
  repeated funded).

**Projection to Sepolia** (`smoke/blob-cost.js`, 7,200 blocks a day). Quiet: one transaction per
channel duration, with the measured gas per transaction. Loaded: the measured 115.8 MB/day, either
in full blobs (6 per transaction, the expected case at 150 blocks) or at the measured 73 % fill and
1.5 blobs per transaction, or as calldata at 40.3 gas/byte. Proposer: one game an hour, 234,931 gas
= 5.64 M gas/day. Batcher ETH per day, execution price (base fee + tip) in rows, blob base fee in
columns, both in gwei:

| scenario | exec \ blob | 0.001 | 1 | 3.54 | 13.7 | 100 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| quiet, **blobs**, 150 blocks (48 tx/day) | 0.01 | 0.000016 | 0.0063 | 0.022 | 0.086 | 0.63 |
| | 1 | 0.0010 | 0.0073 | 0.023 | 0.087 | 0.63 |
| | 10 | 0.010 | 0.016 | 0.032 | 0.096 | 0.64 |
| quiet, **calldata**, 150 blocks (48 tx/day) | 0.01 / 1 / 10 | 0.000011 / 0.0011 / 0.011 (no blob term) | | | | |
| quiet, blobs, 300 blocks (24 tx/day) | 1 | 0.00051 | 0.0036 | 0.012 | 0.044 | 0.32 |
| quiet, blobs, 600 blocks (12 tx/day) | 1 | 0.00025 | 0.0018 | 0.0058 | 0.022 | 0.16 |
| quiet, calldata, 300 / 600 blocks | 1 | 0.00057 / 0.00029 | | | | |
| loaded, blobs, full, 6 per tx (890 blobs/day) | 0.01 | 0.00015 | 0.12 | 0.41 | 1.6 | 12 |
| | 1 | 0.0032 | 0.12 | 0.42 | 1.6 | 12 |
| | 10 | 0.031 | 0.15 | 0.44 | 1.6 | 12 |
| loaded, blobs, 73 % fill (1,214 blobs/day) | 1 | 0.017 | 0.18 | 0.58 | 2.2 | 16 |
| loaded, **calldata** (4.67 G gas/day) | 0.01 / 0.1 / 1 / 10 | 0.047 / 0.47 / 4.7 / 47 (no blob term) | | | | |

**At today's Sepolia prices** (`scripts/sepolia-fees.sh`, publicnode, read 2 Dec 2026 12:12 UTC
over blocks 12,255,610–12,256,633: execution base fee 8 wei (median; max 12), suggested tip 2 wei,
blob base fee median **3.54 gwei**, max 13.74, min 1.22; an earlier read at 09:47 UTC gave median
5.92, max 21.5). The execution price the batcher and proposer actually pay is the base fee plus
their **minimum tip of 1 gwei** (`--txmgr.min-tip-cap`, default 1), since Sepolia's suggested tip is
below it. Days = how long the plan's 5.5 ETH (H9) lasts for batcher + proposer alone, and how long
the batcher's own 1.0 ETH lasts:

| scenario | batcher ETH/day (median blob fee) | (max blob fee) | proposer ETH/day | 5.5 ETH lasts (median / max) | batcher's 1.0 ETH lasts (median) |
| --- | ---: | ---: | ---: | ---: | ---: |
| quiet, calldata, 150 blocks | 0.0012 | 0.0012 | 0.0056 | 810 days | 870 days |
| quiet, blobs, 150 blocks | 0.023 | 0.087 | 0.0056 | 190 / 59 days | 43 days |
| quiet, blobs, 300 blocks | 0.012 | 0.044 | 0.0056 | 319 / 111 days | 86 days |
| quiet, blobs, 600 blocks | 0.0058 | 0.022 | 0.0056 | 480 / 200 days | 172 days |
| loaded, blobs, full blobs | 0.42 | 1.61 | 0.0056 | 13 / 3 days | 2 days |
| loaded, blobs, 73 % fill | 0.58 | 2.20 | 0.0056 | 9 / 2 days | 2 days |
| loaded, calldata | 4.67 | 4.67 | 0.0056 | 1 day | 0.2 days |

Compared with the calldata figures of section 8 (local mode, 60,820 gas per batcher transaction on
average during the smoke test; 58,202 in the 2 Dec run): a quiet chain's calldata batch is
24,000 gas, which at 1 gwei is 20 times cheaper per day than one blob a transaction at today's
median blob fee. The break-even at an execution price of 1 gwei: calldata costs 40.3 gwei per
byte, a full blob about 3.6 gwei per byte at 3.54 gwei blob base fee — so blobs win only when
they are reasonably full. With 48 transactions a day the blob floor is 48 × 131,072 × 3.54 gwei =
0.022 ETH; calldata reaches that at about 0.55 MB of compressed channel data a day (≈ 1,900 of
the load's 286-byte transactions a day). Below that, calldata is cheaper; far above it (the
loaded case) blobs are ten times cheaper.

**The tables above are pre-Amsterdam** (the L1 of these windows had no Gloas). Sepolia runs
Amsterdam; the next subsection supersedes them for the launch.

#### On Amsterdam (Sepolia since 6 Oct 2026): calldata measured, 2 Dec 2026 evening

Same method on the post-Gloas L1 (`EDMA_L1_GLOAS_EPOCH=1`, batcher on calldata from genesis,
records `.run.final-wave11-gloas-calldata/blob/`; `cost-amsterdam.txt` is the projection, made with
`COST_*` labels: `smoke/blob-cost.js` header). Same load profile as above (5 tx/s, 200 random bytes).

| window | DA | max channel duration | frames | batcher tx | exec gas / tx | calldata / tx | channel data | blob gas / tx | proposer gas / game |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| quiet, 684 s | calldata | 5 | 1 | 52 (274/h) | **20,362** (pre-Amsterdam 23,955) | 84 B | 60 B / tx | – | 1,065,779 |
| quiet, 990 s | calldata | 30 | 1 | 6 (22/h) | 22,915 | 124 B | 100 B / tx | – | 1,065,784 |
| loaded, 647 s | calldata | 10 | 1 | 19 (106/h) | **2,912,900** (pre-Amsterdam 1,826,597) | 45,280 B | 4.78 MB/h | – | 1,065,781 |
| quiet, 390 s | blobs | 5 | 1 | 33 (305/h) | **15,000** (was 21,000) | 0 | 83 B (0.06 %) | 131,072 | 1,065,784 |
| quiet, 390 s | **auto** | 5 | 1 | 32 (295/h): **all blobs** | 15,000 | 0 | 83 B (0.06 %) | 131,072 | 1,065,780 |

- **Calldata gas on Amsterdam = 15,000 + 64 × bytes, exactly**, every batch (6.9). Per byte of
  channel data **64.3 gas** (was 40.3): **× 1.6**; per quiet transaction 15 % *cheaper* (the base
  fell from 21,000 to 15,000). A blob transaction: 15,000 + one blob.
- A quiet channel grows by ≈ 0.53 bytes per L2 block (60 B over 6.6 L2 blocks, 100 B over 82.5):
  at Sepolia's 150-block channel (900 L2 blocks) a quiet batch is ≈ **50,400 gas** (extrapolated
  from the two windows, not measured at 150).
- Load and blob packing do not depend on the L1's rules: the loaded blob figures (34.8 % fill at
  10 blocks, 1.5 blobs at 73 % with 6 frames) are taken from the pre-Amsterdam windows with
  Amsterdam's 15,000 execution gas.

**At today's Sepolia prices** (`scripts/sepolia-fees.sh`, read 2 Dec 2026 16:03 UTC over blocks
12,256,645–12,257,668: base fee 8 wei median; suggested tip 2 wei; **blob base fee median
16.26 gwei, max 57.10, min 4.53** — 4.6 × the morning's median of 3.54). Execution price = base fee
+ the 1 gwei minimum tip. Proposer: one game an hour at 1,065,784 gas = **0.026 ETH a day**.

| scenario (Amsterdam) | batcher ETH/day (median blob fee) | (max) | 5.5 ETH for batcher + proposer lasts (median / max) | batcher's 1.0 ETH lasts |
| --- | ---: | ---: | ---: | ---: |
| quiet, **calldata**, 150 blocks (≈ 50,400 gas × 48) | **0.0024** | 0.0024 | **196 days** | 413 days |
| quiet, calldata, 300 / 600 blocks | 0.0019 / 0.0017 | | 200 / 202 days | |
| quiet, **blobs**, 150 blocks | **0.103** | 0.360 | 43 / 14 days | 10 days |
| quiet, blobs, 300 blocks | 0.052 | 0.180 | 71 / 27 days | 19 days |
| quiet, blobs, 600 blocks | 0.026 | 0.090 | 107 / 48 days | 39 days |
| loaded, blobs, full, 6 per tx | 1.90 | 6.67 | 3 / 1 days | 0.5 days |
| loaded, blobs, 73 % fill | 2.60 | 9.09 | 2 / 1 days | 0.4 days |
| loaded, **calldata** (7.45 G gas a day) | **7.45** | 7.45 | 1 day | 3 hours |

**Break-even, Amsterdam.** At 150 blocks (48 transactions a day) blobs cost at least 48 blobs a
day = 0.103 ETH at today's median; calldata costs 64.3 gwei a byte at 1 gwei, so it stays cheaper
up to **≈ 1.6 MB of channel data a day** at today's median blob fee (5.6 MB/day at today's max;
**≈ 0.35 MB/day** if the blob fee falls back to 3.54 gwei — before Amsterdam that point was
0.55 MB). With the load's ≈ 286 bytes of channel data per transaction: ≈ 5,600 transactions a day
at today's median, ≈ 1,200 at 3.5 gwei. Calldata's higher per-byte price moves the break-even
down by 1.6 ×; today's higher blob fees move it up by 4.6 ×.

**`auto`, observed.** op-batcher v1.19.0 (`op-batcher/batcher/channel_config_provider.go`, read
on GitHub) decides per channel by cost **per byte assuming a FULL 120,000-byte calldata frame
against `target-num-frames` FULL blobs**, Amsterdam-aware (15,000 base, 64 gas a byte). Locally it
picked **blobs for all 32 transactions** of the window, posting 83 bytes per 130,044-byte blob;
its log line (`Using blob channel config … amsterdam=true calldata_cost=46,170,384,000,000,000
blob_cost=90,000,000,131,072 cost_ratio=0.0018`) matches the formula: (15,000 + 120,001 × 64) ×
6 gwei against 15,000 × 6 gwei + 131,072 × 1 wei. Its execution price is its *own* view: base fee
raised to `--txmgr.min-basefee` and tip to `--txmgr.min-tip-cap` (1 gwei each; the log shows
`base_fee=1,000,000,000` on an L1 whose base fee was 7 wei). On Sepolia that is 2 gwei, so `auto`
switches to calldata only when the blob base fee exceeds **≈ 128 gwei** (≈ 64 × its execution
price) — never today (max 57.1). **On a quiet chain `auto` therefore posts blobs, ≈ 42 × the cost
of calldata.** The switch itself was not observed: making it pick calldata locally needs a blob
base fee ≥ ≈ 64 × the execution price, i.e. from 1 wei at least ≈ 2,200 blobs above target
(BPO2's update fraction 11,684,671; at most 7 above target a block) — some 300 consecutive full
blocks from a blob spammer with cell proofs, which this setup does not have. Not attempted.

**Is calldata at launch still right after Amsterdam? Yes, more clearly than before:** quiet,
0.0024 ETH a day on calldata against 0.10 on blobs at today's median (0.36 at the max) — 42 ×
(it was 20 × before Amsterdam at the morning's fees). It stops being right above ≈ 1.6 MB of
channel data a day at today's blob fees (≈ 0.35 MB at 3.5 gwei), or when the batcher's calldata
spend passes ≈ 0.1 ETH a day; then `blobs` with 6 frames, not `auto`, unless the blob fee is
watched (`auto` ignores fill). The proposer, not the batcher, now dominates the L1 budget
(0.026 ETH a day; the 5.5 ETH of H9 last ≈ 196 days, not ≈ 800).

**Recommended batcher settings for the low-traffic testnet** (op-batcher v1.19.0, flag names from
`--help`):

- `OP_BATCHER_DATA_AVAILABILITY_TYPE=calldata` at launch, not `auto` — **confirmed on Amsterdam**
  (above): a near-empty chain costs ≈ 0.0024 ETH a day on calldata against ≈ 0.10 (0.36 at the
  day's maximum) on blobs at Sepolia's fees of 2 Dec 2026; `auto` would choose blobs at any blob
  base fee below ≈ 128 gwei because it assumes full blobs. Switch to `blobs` with 6 frames if
  sustained channel data passes ≈ 1.6 MB a day (≈ 5,600 transactions of the load's size; ≈ 0.35 MB
  if blob fees fall to 3.5 gwei), or the batcher's calldata spend passes ≈ 0.1 ETH a day.
- `OP_BATCHER_MAX_CHANNEL_DURATION=150` (30 min on Sepolia; plan 5.2) — on calldata a longer
  duration saves almost nothing (Amsterdam: 0.0024 → 0.0019 ETH/day at 300, since a quiet batch
  grows with its channel) and lengthens the safe-head lag and the reorg exposure (plan 6). On
  blobs, 300 halves the quiet cost (Amsterdam, today's median: 0.103 → 0.052 ETH/day).
- `OP_BATCHER_TARGET_NUM_FRAMES=1` on calldata (each frame ≤ 120,000 bytes = one transaction).
  On blobs: 1 while quiet; **6** once the chain is busy enough to fill blobs (fewer transactions,
  fuller blobs; 6 is also Osaka's per-transaction blob limit, and within Sepolia's per-block
  maximum of 21).
- Keep the plan's `NUM_CONFIRMATIONS=4`, `SUB_SAFETY_MARGIN=10` (not 300: it must stay below the 50-block channel timeout), `RESUBMISSION_TIMEOUT=180s`; the
  default minimum tip of 1 gwei is what the batcher pays per gas on Sepolia (base fee ≈ 8 wei).
- Budget alerts: a batcher on calldata under a burst like the loaded run spends ≈ 7.5 ETH a day at
  1 gwei on Amsterdam (4.7 before) — the 1.0 ETH would last about 3 hours. The low-balance alert (plan T12) is what protects the
  safe head; see the out-of-funds test below.

## 9. Stopping and cleaning up

```bash
bash testnet/scripts/down.sh          # stop and remove this project's containers and network
bash testnet/scripts/down.sh --wipe   # also its volumes; moves .run/ aside to .run.old.<time>/
```

Only `docker compose -p edma-testnet-rehearsal down` is ever used; never a prune. A new chain
needs `--wipe` (the op-reth datadir and the SafeDB belong to one genesis). `.secrets/` survives a
wipe; `00-keys.sh --force` replaces it.

## 10. Changes other files would need

Wave 7's list is done: `scripts/docker-hardhat.sh` takes `--network <docker network>` (the
rehearsal's hardhat runs use `--network edma-testnet-rehearsal_default` and the service names) and
`--artifacts`; the relayer handles op-contracts v9 (6.5). Still open:

1. **`docs/EDMA_L2_Testnet_Migration_Plan.md`**: the items of section 6 that settle or correct it —
   8.2 items 2, 3, 4, 7 (settled); 5.3 "the op-deployer images include forge and anvil" (forge
   only); R1, 9.5 and D5 (delays with the v9 game: 7 d, set at bootstrap); 2.1 / 5.1 / 5.2 on
   op-challenger for phase 1; 5.5 (`init` cannot write a standard-overrides intent for a custom
   L1; `opcmV2Address`; `--superchain-proxy-admin`); H9 (deposits, relayer and keeper in the
   budget); 2.5 (USDvf on L1 is `L1EDSD`; EDM is `L2EDM` + ledger, deployed before the main deploy).
2. **`script/bridge`**: done (integration wave). `deploy-l1-edsd.js` now uses the main deployment's
   flow (`deployL1EDSD`): the deployer grants `PAUSER_ROLE` to the guardian and hands the admin over;
   the run fails if L1EDSD has no pauser. A stand-in L1 EDM is allowed with `ALLOW_STANDIN_L1_EDM=1`
   on an L1 that is not a public Ethereum network, so step 5b uses `deploy-edm.js` alone in local
   mode; `smoke/l1-edm.js` stays for fork mode only (chain id 11155111, where the stand-in is refused).
   `scripts/docker-hardhat.sh` does not pass `ALLOW_STANDIN_L1_EDM` through yet: step 5b gives it with `--env`.
3. **`docs/EDMA_L2_Testnet_Migration_Plan.md` after wave 9 (blobs, 2 Dec 2026)**: 2.4 / 5.2 and the
   summary item 7 recommend `auto`; section 8.2 here recommends `calldata` at launch with the
   measured switch-over (≈ 0.55 MB/day); 2.4's estimate "≈ 0.2 ETH a week if forced onto blobs at
   the median" is now measured (0.16 ETH a week at a 3.54 gwei median, quiet, 150 blocks); 2.4 and
   H9 "neither was measured" / "blobs, which were not measured" are superseded by 8.2; 5.2's
   archiver note should add that op-node v1.21.0 fetches `/eth/v1/beacon/blobs`. (The plan's 2.4
   now has the Gloas warning of 2 Dec; it is superseded by item 5.)
5. **`docs/EDMA_L2_Testnet_Migration_Plan.md` after the Gloas rehearsal (2 Dec 2026)**: replace the
   2.4 "Warning (found 2 Dec 2026, not resolved)" paragraph by the resolved finding (6.9 here:
   cause = the RPC's `eth_estimateGas` cap, not op-deployer; the full rehearsal passed on a
   post-Gloas L1), H9's deployer line by section 8's Amsterdam figures, and add to 5.x / H3 the
   provider requirement "`eth_estimateGas` must accept ≥ 60 M gas" (7 here).
6. **Message gas floors for Amsterdam: done (2 Dec 2026, spec D-27).** Rule: floor ≥ 1.5 × the
   Amsterdam worst case of 8.1, rounded up. `PoVExporter.MIN_RECORD_GAS_LIMIT` 450,000 →
   **2,200,000**; `MIN_STATUS_GAS_LIMIT` 100,000 → **250,000** (the status-before-record case writes
   a fresh slot: ≈ 133,000 on Amsterdam, above the old floor; the revocation measured in 8.1 does
   not); attestors: per call **200,000 + 335,000 × n** (`minAttestorsGasLimit(recordId)`;
   `MIN_ATTESTORS_GAS_LIMIT` = 5,560,000 is the floor of 16); `MAX_GAS_LIMIT` 2,000,000 →
   **10,000,000** (2 M no longer admitted 16 attestors); `L2EDM.MIN_REPORT_GAS_LIMIT` 150,000 →
   **400,000**; USDvf / EDM bridged to L1: **450,000** in `script/bridge/lib.js`
   (`BRIDGE_GAS_LIMIT`), `smoke/smoke-bridge.js` and the SDK (`DEFAULT_BRIDGE_GAS_LIMIT`, 0.5.2);
   deposits to L2 stay 200,000 (`DEPOSIT_GAS_LIMIT`, `DEFAULT_DEPOSIT_GAS_LIMIT`). Correction to
   the note above: the L2 messenger does **not** charge per unit of the floor (it only folds it
   into the withdrawal's gas limit; `L2ToL1MessagePasser` stores one hash) — the L2 gas of an
   export is unchanged; what grows is the finalize transaction's gas *limit* on L1 (≥ floor ×
   (64/63)² + 0.3 M). Keeper defaults: burn report 400,000, L1 spend 1.0 ETH/day, balance alarm
   0.4 ETH. The deployed devnet and any earlier rehearsal chain keep the old floors until redeployed.
   Proof on the Amsterdam L1: see "Finalizing at the floor" below.
7. **Relayer / keeper (`script/relay`, `script/keeper`)**: no change needed for this run — both
   worked unchanged on Amsterdam (op-contracts v9 stays). Their L1 budget rails should use the
   Amsterdam figures of 8.0 (finalize up to 4.1 M gas; prove ≈ 0.55 M).
8. **ops**: the L1 RPC provider must allow `eth_estimateGas` / `eth_call` above 60 M gas (7);
   alerts on the proposer's balance must assume ≈ 0.026 ETH a day at 1 gwei (8.0), 4.5 × the
   earlier figure.
9. **`docs/EDMA_L2_Testnet_Migration_Plan.md` after the calldata-on-Amsterdam run (2 Dec 2026
   evening)**: 2.4 / 5.2 / summary item 7 — replace `auto` by `calldata` at launch with the
   Amsterdam figures of 8.2 (quiet 0.0024 vs 0.10 ETH/day at Sepolia's 16 gwei median blob fee;
   break-even ≈ 1.6 MB of channel data a day, ≈ 0.35 MB at 3.5 gwei); state that op-batcher's `auto`
   assumes full blobs and picks blobs below ≈ 128 gwei; calldata costs 15,000 + 64 gas a byte on
   Amsterdam (EIP-2780/7976); H9 — the batcher's burst spend on calldata is ≈ 7.5 ETH a day at
   1 gwei, and the proposer (0.026 ETH/day) now dominates the L1 budget (5.5 ETH ≈ 196 days); H15 /
   H16 — the Transaction Builder files carry the app's checksum and are checked with
   `script/ops/txbuilder-check.js` before signing; whether a Safe interface serves chain 7410 is
   still open.
4. **BurnReserve sizing**: with the default limits (10,000 USDvf period cap) the minimum buyback is
   156.25 USDvf; one trade order's fees (2.5 USDvf to the reserve) are far below it, so the smoke test
   tops the reserve up from the supplier's USDvf. Launch: choose limits that fit the expected fees.

## 11. What could NOT be rehearsed locally (checklist for the launch)

- [ ] Sepolia itself: the provider's rate limits and `eth_maxPriorityFeePerGas`, 12 s blocks, real
      finality (the safe/finalized timings above are anvil's), reorgs.
- [x] **Blobs** on a real L1 with a beacon node (mode `beacon`, 6.9 / 8.2): type-3 batches, derivation
      through the beacon API, a replica syncing from L1 alone, cost measured, beacon outage and an
      unfunded batcher.
- [x] **The whole launch on a Gloas/Amsterdam L1** (6.9, 2 Dec 2026): bootstrap, `apply` (once the
      RPC's 50 M estimate cap was lifted), op-node deriving from post-Gloas blocks and blobs, batcher,
      proposer, EDMA deployment, smoke test with relayer and keeper, replica from L1 alone.
- [ ] Against **Sepolia's** Amsterdam: the provider's estimate cap (> 60 M needed; publicnode
      inconsistent), the inferred 367 M gas of op-deployer on Sepolia's state, anvil's Amsterdam
      (`--hardfork amsterdam`) differs from Sepolia by 301,302 gas on a 24 KB creation; the L1 gas
      limit of the local L1 drifts (6.9); calldata batches on Amsterdam measured locally (8.2), not on
      Sepolia; message
      floors below their Amsterdam targets (8.1): since raised (D-27) and a finalization at the floor
      proven for every message type on the local Amsterdam L1 (8.1), not on Sepolia.
- [x] **Calldata batches (the launch setting) on a Gloas/Amsterdam L1** (6.9, 8.2): whole run on
      calldata, type-2 batches only, replica from calldata alone, 15,000 + 64 gas a byte measured,
      quiet and loaded; `auto` observed choosing blobs and its rule verified against its log.
- [ ] Still open on blobs: the `auto` switch to calldata itself (needs a blob base fee ≳ 128 gwei
      on Sepolia; locally blobs cost 1 wei; its rule is known and favours blobs, 8.2),
      expired blobs and a blob archiver (retention was 4,096 epochs, nothing expired), the
      provider's beacon API (rate limits, `/eth/v1/beacon/blobs` support; after Gloas `blob_sidecars`
      no longer serves blobs, 6.9).
- [ ] The standard withdrawal clocks (7 d / 3.5 d). The export path was finalized with 12 s / 6 s.
- [ ] Safes as L1 owners (EOAs here), the aliased L2 ProxyAdmin owner acting through a deposit,
      any transaction signed by owners in a Safe interface, hardware wallets. **Done offline and on
      chain 7410 (6.3):** the Transaction Builder files pass the app's import rules and checksum
      (re-implemented from its source) and execute through the Safe as the interface would; **not
      done:** loading one in the Transaction Builder in a browser.
- [ ] KMS and op-signer; key rotation.
- [ ] op-challenger and op-dispute-mon (not run), blacklisting an invalid game, the guardian's pause.
- [ ] Phase 2: kona prestate, permissionless game (type 9), switching the respected game type.
- [ ] op-contracts v10.0.0 / op-deployer v0.10.0 (no artifact exists yet).
- [ ] A replica node, the public RPC behind TLS with an allow-list and rate limits, DNS.
- [ ] Blockscout as an OP rollup explorer on this chain; contract verification (`--no-verify` was used).
- [ ] Monitoring, alerts, backups, a sequencer restart (T7), an alert drill (T12), a week of uptime, disk growth.
- [x] ERC-20 bridging of USDvf in both directions with `L1EDSD`, EDM L1→L2, a revocation through
      the keeper, a 16-attestor list, the energy flow, a burn report: done in wave 8 (section 5).
- [ ] An ETH withdrawal (T2); bridging L2EDM back to L1; the replay of a **failed** message on this
      release (none failed); a game blacklisted or retired by the guardian (relayer/keeper paths
      exist, tested only with fixtures).
- [ ] Any L2→L1 leg with the standard clocks (7 days): every leg here used 12 s / 6 s.
- [ ] The real EDM token and real attestors; L1EDSD's admin as a Safe accepting the hand-over.
- [ ] The keeper's long-running behaviour (days), its alerts on a real failure, and its budget
      rails at Sepolia gas prices.
- [ ] `linux/amd64` (everything here ran the `linux/arm64` variant of the same multi-arch images)
      and a Linux host (`host.docker.internal`, section 10 item 1).
- [ ] The chain-registry pull request (prepared in `chain-registration/`, not opened).

## 12. Tests

```bash
bash testnet/test/validate.sh                    # from edma-contracts/; no chain, no Docker; ~10 s
bash testnet/test/launch.sh                      # the launch variant of steps 5/6: pure helpers, wiring, dry runs
                                                 # against a stand-in RPC (python3), 31 mutations; no Docker
bash testnet/chain-registration/check.sh
# relayer and keeper, no chain (fixtures captured on the devnet and on this rehearsal):
scripts/docker-hardhat.sh --only "src test script" -- test test/relay/relay.test.js test/relay/generations.test.js \
    test/keeper/keeper.lib.test.js test/keeper/keeper.chain.test.js test/keeper/keeper.bridge.test.js
```

Safe Transaction Builder files (6.3: the app's import rules and checksum, both generators, the
checker CLI, and the hand-over file of `testnet/.run` when one exists):

```bash
scripts/docker-hardhat.sh --only "src test script" -- test test/ops-tools/txbuilder.test.js test/ops-tools/pause.test.js test/ops-tools/records-by-attestor.test.js
```

`test/relay/fixtures/rehearsal-v9-export.json` is the `--dump` of the relayer on this chain
(section 5, row R): five withdrawals proven against a type-5 super-root game.

`validate.sh` checks the image pins (tag and digest), the Compose file (pinned images only, ports
on 127.0.0.1, own names, no devnet port), chain id 7410, a non-zero admin delay, the rendered
intent, that the role addresses are set and distinct, that no committed file holds key material,
the registry entries, calldata batches in mode `beacon` (`EDMA_BATCHER_DA` recorded and handed
to the batch check, frames parsed) and that the rehearsal's Transaction Builder files come from
the shared module and the hand-over executes the validated file; when a run exists it also checks the generated `roles.env`,
`intent.toml`, `rollup.json` and `genesis.json`. Its self-test breaks a copy of this directory in
31 ways and requires each to be detected (seven of them on `compose.beacon.yaml` and its pins,
four on the Gloas/Amsterdam settings: geth's estimate cap, the fork wait, the Gloas blob reader;
four on calldata batches, two on the Transaction Builder files).
