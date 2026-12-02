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

## 1. Prerequisites

- Docker with the compose plugin, `bash`, `jq`, `curl`. **Nothing else runs on the host** (no Go,
  Foundry or Node: see `devnet/README.md`, "Docker only"). Never remove the quarantine attribute.
- The Docker volume `edma-contracts-work` (the repository's `node_modules`; created by
  `devnet/devnet-reset.sh`, also used by `scripts/docker-hardhat.sh`).
- Free host ports on 127.0.0.1: 18545 (L1), 19545 / 19546 (L2 HTTP / WS), 17545 (op-node).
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

Full digests are in `versions.env`; Compose takes images only from there.

How they were chosen (all read on 2026-12-01):

- The plan (section 2.2, decision D1) targets op-deployer v0.10.0 / op-contracts v10.0.0 and falls
  back to v0.9.0 / v9.0.0 if v0.10.0 has no published artifact. Checked again today: the GitHub
  release `op-deployer/v0.10.0` still has **0 assets** and the registry
  (`us-docker.pkg.dev/oplabs-tools-artifacts/images/op-deployer`) has **no `v0.10.0` tag**; the
  newest image tag is `v0.9.0`. So the fallback applies: **D1 = (b)**.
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

| # | command | what it does | expected output | time here |
| --- | --- | --- | --- | --- |
| 0 | `bash testnet/scripts/00-keys.sh` | generates the throw-away mnemonic, 20 role keys, per-service key files, engine JWT into `.secrets/` | `generated 20 role keys (throwaway)` and the address list | seconds |
| 1 | `bash testnet/scripts/01-l1-up.sh` | starts the L1 stand-in (anvil, chain 7409, 3 s blocks, EIP-7825 cap on) and funds the accounts | `L1 chain id 7409, block 0`, ten funded accounts | 1 s |
| 2 | `bash testnet/scripts/02-bootstrap.sh` | `op-deployer bootstrap superchain` (5 tx) and `bootstrap implementations` (29 tx): EDMA's own SuperchainConfig, ProxyAdmin, implementations, OPCM | `superchain.json`, then `OPCM (opcmV2Address): 0x…` | 16 s + 89 s |
| 3 | `bash testnet/scripts/03-apply.sh` | renders the intent, `op-deployer apply` (1 L1 tx through the OPCM + L2 genesis), `inspect genesis / rollup / l1` | `respected game type: 5`, rollup summary with `l2_chain_id 7410`, `karst_time 0`, `lagoon_time null`, the L1 addresses | 18 s |
| 4 | `bash testnet/scripts/04-up.sh` | starts op-reth, op-node (sequencer), op-batcher, op-proposer; waits for unsafe, safe and finalized heads and the first dispute game | four `✓` lines, `L2 chain id: 7410` | first block 7 s, safe 18 s, finalized 45 s, first game 47 s |
| 5 | `bash testnet/scripts/05-edma-deploy.sh` | (a) L1→L2 deposit for the deployer, the admin Safe (2-of-3) on L2, L2 gas for the roles; (b) `script/bridge/deploy-edm.js`: stand-in EDM on L1 (local L1: by the script itself with `ALLOW_STANDIN_L1_EDM=1`; fork mode, chain id 11155111: the script refuses it, so `smoke/l1-edm.js` deploys it first), `L1EDMBurnLedger` on L1, `L2EDM` on L2; (c) `script/Deploy.s.js --network edma_testnet` with the rails on: admin = the Safe, `OPERATOR_ADDRESS` / `REDEEMER_ADDRESS` = two role accounts that are not the deployer, `EDM_ADDRESS` = L2EDM, PoVMirror on L1; the deployer renounces everything; (d) `script/bridge/deploy-l1-edsd.js`: `L1EDSD` on L1 (deployer first admin, `PAUSER_ROLE` to the EDMA guardian, hand-over to the L1 admin started) | `Deployment complete: 12 contracts …; PoVMirror 0x… on L1 chain 7409, wired; … wiring verified (210 checks)`; `deployerRetires: true`, `edm` = L2EDM; `L1EDSD 0x… : 9 checks passed` with `STILL TO DO: the admin … must call L1EDSD.grantRole(PAUSER_ROLE, guardian)` (that run; since then the guardian is granted in the run and the to-do is the admin's `acceptDefaultAdminTransfer()` — not re-run yet) | 25 s + 257 s + 448 s + 226 s (each hardhat run compiles first: 3–4 min of each on the loaded machine) |
| 6 | `bash testnet/scripts/06-handover.sh` | shows that accepting before `ADMIN_DELAY` is refused, waits, then one Safe transaction with the eight accept calls; reads everything back | `✓ refused`, 13 read-back `✓`, `handover complete` | 18–63 s (the 60 s delay may already have passed) |
| 7 | `bash testnet/scripts/07-smoke.sh` | the smoke test (section 5): trade, energy, 16-attestor export, bridge out, keeper started, relay, bridge back, revocation and burn report through the keeper, gas per message type | `SMOKE TEST PASSED: …` and the table of section 8.1 | about 7 min (trade 86 s, energy, max, bridge-out about 2 min, relay 114 s, back 16 s, keeper 120 s) |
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
`bridge-addresses.json` already holds L2EDM / L1EDSD.

`EDMA_L1_MODE=fork bash testnet/scripts/01-l1-up.sh` starts the L1 as an anvil **fork of Sepolia**
through a public endpoint instead (section 6.8).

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
| E | `exportRecord` + `exportAttestors` of the trade record | two L2→L1 messages |
| F | **energy**: Safe admits a meter operator and a certificate registry (4 registry calls, 293,020 gas); `registerDevice`; a 4-hour 1,250 kWh meter window through PoV (679,615 gas) → **125 ETT**; `mintCLE(1, REC)` (392,526) → certificate #1, 25 ETT left; `bindSerial` to I-REC serial (512,149) | all PASS |
| H | **16 attestors**: Safe registers an application owned by TEST_USER; schema of 16 roles; `verify` with 16 attestations (1,538,629 L2 gas); `exportRecord` + `exportAttestors` (222,430 L2 gas) | record with 16 attestors exported |
| J | **L2EDM as BurnReserve's EDM**: 10,000 stand-in EDM L1→L2 to the operator (arrived after 9 s); reserve topped up to the minimum buyback (156.25 USDvf; fees alone are below `ceil(periodCap/64)`); `openBuyback` + `closeBuyback` with 312.5 EDM | **312.5 EDM burned in supply** (`destroyedInSupply`, L2EDM supply fell by exactly that) |
| I | **USDvf L2→L1→L2** with `L1EDSD` through the v9 StandardBridge: 100 USDvf out (`bridgeERC20To`, 180,624 L2 gas), relayed by `relay.js` (source `edsd-bridge`); 40 back (`L1StandardBridge.bridgeERC20To`, 640,242 L1 gas) | 100 L1EDSD minted; 40 USDvf back on L2 after 10 s; L1EDSD supply 60 = L2 escrow 60 |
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
- anvil has no beacon API: op-node runs with `--l1.beacon.ignore` and the batcher with calldata.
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

What fork mode adds over local mode: op-deployer runs against Sepolia's real state. Many
implementation contracts of op-contracts v9.0.0 already exist on Sepolia at the same CREATE2
addresses and are reused, so the bootstrap is much smaller there (section 8). Still no ZK game
(`zkDisputeGameImplAddress` zero) with v0.9.0.

Limits: the fork depends on a free public endpoint (of three tried, `sepolia.drpc.org` refused
the free plan and `rpc.sepolia.org` no longer exists); it has no beacon API, so blobs are still
not covered; anvil mines its own blocks after the fork point, so nothing of Sepolia's live
behaviour is exercised. `--fork-chain-id` cannot be used (anvil then demands
`--fork-block-number`); the chain id comes from `--chain-id`.

## 7. What changes for the real Sepolia launch

| input | rehearsal | launch |
| --- | --- | --- |
| L1 | anvil in Compose (`l1` service) | **no `l1` service**: every `http://l1:8545` becomes the provider's execution RPC, and op-node gets `--l1.beacon` (+ `--l1.beacon-fallbacks`) instead of `--l1.beacon.ignore`. The URLs contain the API key: server-side env file, never the repository (H3) |
| L1 chain id | 7409 | 11155111 (`EDMA_L1_MODE=fork` already exercises this id; `compose.fork.yaml` drops `--rollup.l1-chain-config`) |
| role addresses | `.secrets/roles.env` generated with keys | `.secrets/roles.env` written by hand from `.env.example`: the **Safe addresses** (L1 ProxyAdmin owner, SystemConfig owner, Guardian), the **four operational key addresses** (batcher, proposer, challenger, sequencer / unsafe block signer), fee recipient. `L2_PROXY_ADMIN_OWNER_ADDRESS` = the **aliased** L1 Safe |
| deployer key | from `.secrets/keys.env` | typed at a silent prompt by a human (`load_deployer_key` in `scripts/lib.sh` prompts when no key file exists); funded with Sepolia ETH (H7, H9) |
| operational keys | one env file per service in `.secrets/` | KMS + op-signer (`OP_*_SIGNER_ENDPOINT`, `…_SIGNER_ADDRESS`) or root-owned env files (D8) |
| withdrawal clocks | 12 s / 6 s (`REHEARSAL_*`) | `EDMA_STANDARD_CLOCKS=1 bash testnet/scripts/02-bootstrap.sh`: no clock flag, standard values (7 d proof maturity, 3.5 d finality delay) — or a deliberate D5 choice passed through the same five flags |
| batcher | calldata, channel 5 L1 blocks | `OP_BATCHER_DATA_AVAILABILITY_TYPE=auto`, `OP_BATCHER_MAX_CHANNEL_DURATION=150`, confirmations 4, safety margin 300 (plan 5.2) |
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

## 8. L1 gas (measured)

Local mode, one complete run; read from the L1 with `scripts/gas-report.sh`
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
two test wallets 0.25 each, Safes 0.1 each; about 5.5 ETH):

- **Deployer.** 90.5 M gas on an empty L1, **53.3 M gas on Sepolia's state** (fork mode: 13 of the
  29 implementation transactions and one superchain transaction are not needed because the
  contracts already exist there). 2.0 ETH covers 53.3 M gas up to an effective price of 37 gwei,
  and 90.5 M up to **22 gwei**. Sepolia on
  1 Dec 2026: base fee about 10 **wei**, suggested tip 2 wei; even at 1 gwei the deployment costs
  0.09 ETH. The 2.0 ETH are ample unless Sepolia fees rise by four orders of magnitude; they were
  **not** enough on anvil, for the reason in 6.1.
- **Batcher** at the plan's cadence (one transaction per 150 L1 blocks = 48 a day): 48 × ~61,000 =
  2.9 M gas a day on calldata for a near-empty chain, 0.0029 ETH a day at 1 gwei. Blob pricing was
  not rehearsed.
- **Proposer** at one game an hour: 24 × 235,564 = 5.7 M gas a day, 0.0057 ETH a day at 1 gwei
  (bond 0).
- **Challenger**: sent nothing (6.4).
- **Relayer** (not in H9; H17): 0.35 M gas per message on average, 1.4 M for a record with its
  attestor list. Finalize needs gas *limits* of 1.44 M / 2.41 M.
- Not on L1: the EDMA deployment itself is 68 L2 transactions, 26,567,259 L2 gas, largest
  4,260,320 (25 % of the L2 per-transaction cap); it cost 0.0095 ETH on the rehearsal L2. The
  deployer needs that on L2 through a deposit first.

On these numbers 5.5 Sepolia ETH is more than the launch needs at any fee level Sepolia has shown
this year; the budget is driven by the weeks of operation and by blob prices, which this
rehearsal did not measure.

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
3. **BurnReserve sizing**: with the default limits (10,000 USDvf period cap) the minimum buyback is
   156.25 USDvf; one trade order's fees (2.5 USDvf to the reserve) are far below it, so the smoke test
   tops the reserve up from the supplier's USDvf. Launch: choose limits that fit the expected fees.

## 11. What could NOT be rehearsed locally (checklist for the launch)

- [ ] Sepolia itself: the provider's rate limits and `eth_maxPriorityFeePerGas`, 12 s blocks, real
      finality (the safe/finalized timings above are anvil's), reorgs.
- [ ] **Blobs**: `auto` data availability, the beacon API, a blob archiver, blob cost. Calldata only here.
- [ ] The standard withdrawal clocks (7 d / 3.5 d). The export path was finalized with 12 s / 6 s.
- [ ] Safes as L1 owners (EOAs here), the aliased L2 ProxyAdmin owner acting through a deposit,
      any transaction signed by owners in a Safe interface, hardware wallets.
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
bash testnet/chain-registration/check.sh
# relayer and keeper, no chain (fixtures captured on the devnet and on this rehearsal):
scripts/docker-hardhat.sh --only "src test script" -- test test/relay/relay.test.js test/relay/generations.test.js \
    test/keeper/keeper.lib.test.js test/keeper/keeper.chain.test.js test/keeper/keeper.bridge.test.js
```

`test/relay/fixtures/rehearsal-v9-export.json` is the `--dump` of the relayer on this chain
(section 5, row R): five withdrawals proven against a type-5 super-root game.

`validate.sh` checks the image pins (tag and digest), the Compose file (pinned images only, ports
on 127.0.0.1, own names, no devnet port), chain id 7410, a non-zero admin delay, the rendered
intent, that the role addresses are set and distinct, that no committed file holds key material,
and the registry entries; when a run exists it also checks the generated `roles.env`,
`intent.toml`, `rollup.json` and `genesis.json`. Its self-test breaks a copy of this directory in
14 ways and requires each to be detected.
