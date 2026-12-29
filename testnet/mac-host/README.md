# EDMA public testnet on the owner's MacBook — runbook

The public testnet (**L2 chain id 7410, settling to Sepolia**) runs from the owner's MacBook Pro
(Apple M1, 16 GB RAM) in Docker Desktop, with Docker's disk image on the external SSD
**"Vio HDD"** (APFS, USB, 1.5 TB free), Docker memory **12 GB**, Docker starting at login. Traffic
is very low: the testnet shows the system works and lets a marketplace application send live test
transactions. A Mac **without an external disk** runs it with Docker's data on the internal disk
(`EDMA_DOCKER_DATA=internal`, section 2). The public reaches it through a **Cloudflare Tunnel** on
`edmascan.com`:

| public name | what | inside (Compose service:port) |
| --- | --- | --- |
| `testnet.edmascan.com` | explorer (EDMA UI + Blockscout API) | `proxy:80` |
| `rpc-testnet.edmascan.com` | JSON-RPC (allow-list, limits) | `rpc-edge:8080` |
| `ws-testnet.edmascan.com` | WebSocket (`eth_subscribe`) | `rpc-edge:8080` |
| `status-testnet.edmascan.com` (optional) | `/status.json`: heads, lag, ok/fail | `rpc-edge:8081` |

Single-level subdomains only: Cloudflare's free certificate covers `*.edmascan.com`, not
`*.testnet.edmascan.com`. USDvf launches **closed** (decision D-30, the default). The batcher posts
**calldata** (testnet README 8.2).

This directory adds the Mac host to what exists; it copies nothing. The launch procedure is the
rehearsed one (`testnet/README.md` §4, §7; plan §9.7), run in a new L1 mode `sepolia`.

```
 internet ── Cloudflare edge (TLS, *.edmascan.com) ══ outbound tunnel ══ cloudflared ─┬─► rpc-edge (ops/rpc allow-list) ─► op-reth (sequencer)
                                                                                     └─► proxy (ops/explorer edge) ─► EDMA UI, Blockscout ─► op-reth, Postgres
 op-node (sequencer) ◄─engine─► op-reth      op-batcher ─┐  op-proposer ─┐  keeper, relayer, chain-exporter, Blockscout L1 indexer ─┐
        └────────────── http://l1:8545, http://l1-bn:5052 ┴───────────────┴──────────────────────────────────────────────────────────┘
                          l1 = the L1 PROVIDER PROXY (nginx): adds the provider URL/key, counts every request ─► Sepolia provider (TLS)
 Prometheus (+ ops/monitoring rules), blackbox; all ports 127.0.0.1 only; nothing listens on a public interface
```

## 1. Files

| path | what |
| --- | --- |
| `compose.yaml` | the ONE Compose project `edma-testnet`: includes `testnet/compose.yaml` (+ `compose/rollup.yaml`), adds rpc-edge, cloudflared / tunnel-stub, Prometheus, blackbox, chain exporter, keeper, relayer, Grafana, Alertmanager |
| `compose.explorer.yaml`, `compose/explorer.yaml` | includes `ops/explorer/compose.yaml` (Blockscout 9.0.2, Postgres, Redis, EDMA UI, edge, verifier) once configured |
| `compose/rollup.yaml` | override of the rehearsal's services: `l1` becomes the provider proxy; restart policy, memory limits, launch flags, secrets from `EDMA_HOME` |
| `config/host.env` | every setting (paths, ports, memory limits, chain cadence, health thresholds, cost guard); no secret |
| `config/versions.env` | image pins of the additions (nginx, Prometheus, blackbox, Alertmanager, Grafana, **cloudflared 2026.11.1**) |
| `l1-proxy/` | the provider proxy: `entrypoint.sh` (validates and renders the URLs, prints none), `nginx.conf.template`, `l1count.js` (method names for the count) |
| `op-node/entrypoint.sh` | adds `--rollup.l1-chain-config` only for an L1 op-node does not know, `--sequencer.stopped` during recovery |
| `rpc-edge/`, `explorer/nginx.conf`, `tunnel-stub/` | nginx configs: ops/rpc's locations behind the tunnel, the explorer edge with `CF-Connecting-IP`, the test stand-in for cloudflared |
| `monitoring/prometheus.yml.template` | targets of this project (rendered by `bin/render-config.sh`) |
| `secrets.example/` | one template per secret file: placeholders only |
| `launchd/` | LaunchAgent templates: autostart, keep-awake, health |
| `lib/common.sh`, `lib/mac.sh` | settings, the secrets guard, macOS parsers |
| `bin/edma` | the owner's command: `up`, `stop`, `start`, `status`, `health`, `requests`, `backup`, `enable/disable <profile>`, `ps`, `logs` |
| `bin/compose.sh` | `docker compose` for this project (exports pins, checks secrets before starting anything) |
| `bin/mac-preflight.sh` | is the Mac ready (read-only) |
| `bin/secrets-init.sh`, `bin/owner-keygen.sh` | the secrets layout; a key straight into its file (owner only) |
| `bin/launch-step.sh`, `bin/launch-cost.sh` | the launch steps in mode `sepolia` (`01`–`04`, `safe`, `05`, `06`); the cost guard and spend watchdog |
| `bin/health.sh`, `bin/status.sh`, `bin/l1-requests.sh` | health line + exit code; the overview; the L1 request count |
| `bin/launchagent.sh`, `bin/autostart.sh` | LaunchAgents (print by default, `--install` by the owner); what runs at login |
| `bin/backup.sh`, `bin/restore.sh`, `bin/recover-from-l1.sh` | state backup (never keys), restore, rebuild of the chain from L1 |
| `bin/explorer-config.sh`, `bin/render-config.sh` | generated, non-secret configuration in `EDMA_HOME/state` |
| `test/validate.sh` | static checks + functional guard tests + 46 mutations, no Docker |

Edits outside this directory (all small, all for mode `sepolia`): `testnet/scripts/lib.sh` (its
`compose()` hands over to `bin/compose.sh`), `01-l1-up.sh` (mode `sepolia`: start the proxy, check
the chain id, show balances, fund nothing), `03-apply.sh` (the L1 chain config in that mode),
`04-up.sh` (no fork override in that mode), `down.sh` (refuses mode `sepolia`: a live chain is
never stopped or wiped from there).

**The launch variant of the EDMA steps** (the run without a key file, `is_launch` in
`testnet/scripts/lib.sh`) lives with the rehearsal's scripts, which it shares:

| path (under `testnet/`) | what |
| --- | --- |
| `scripts/05-edma-deploy.sh`, `06-handover.sh` | one script per step for both kinds of run; the header of each says what the launch does differently |
| `scripts/launch-safe.sh`, `smoke/launch-safe.js` | the owners' admin Safe on L2, created without a Safe application |
| `scripts/launch-lib.sh` | the launch's checks (roles, chain ids, Safes, the L1→L2 alias, the dry-run stamp); pure functions, tested on fixtures |
| `config/launch.env` | the launch's settings (threshold, admin delay, names, amounts); no secret, no address |
| `smoke/safe-sheet.js` | what the owners sign for a batch file when no Safe application serves chain 7410 |
| `test/launch.sh`, `test/fake-rpc.py` | pure tests, the dry runs against a stand-in RPC, 31 mutations; no Docker |
| `packages/contracts/src/bridge/test/SepoliaTestEDM.sol`, `script/bridge/deploy-test-edm.js` | the test EDM of the testnet and its deployment |

## 2. Prerequisites

- A Mac (Apple Silicon), Docker Desktop with **Disk image location** on the SSD (here
  `/Volumes/Vio HDD/Docker/DockerDesktop`), **Memory 12 GB**, **Start at sign-in** on, and a
  **disk usage limit ≥ 200 GB** (Settings → Resources → Advanced). Docker Compose ≥ 2.24.4
  (`include`, `!override`; this Mac: v5.6.1). Another Mac: "Docker's data" and "A smaller Docker"
  below.
- `bash`, `jq` (`/usr/bin/jq`), `curl` — all in macOS. **Nothing else runs on the host**: no Go,
  Node, Foundry or downloaded binary; never remove a quarantine attribute.
- The Docker volume `edma-contracts-work` (the repository's `node_modules`, made by
  `devnet/devnet-reset.sh`): the keeper and relayer run from it.
- `bash testnet/mac-host/bin/mac-preflight.sh` passes (it changes nothing and prints the exact
  command for anything the owner should change).

**Docker's data: external SSD or internal disk** (`EDMA_DOCKER_DATA` in `config/host.env`; set it
in `EDMA_HOME/host.local.env`).

| | `external` (default) | `internal` |
| --- | --- | --- |
| for | a Mac whose Docker disk image is on an external SSD, `EDMA_EXTERNAL_VOLUME` (a name with a space needs no quoting in `host.local.env`: `EDMA_EXTERNAL_VOLUME=/Volumes/My Disk`) | a Mac without an external disk: Docker's disk image stays where Docker Desktop puts it |
| preflight | the volume is mounted, APFS, not read-only, ≥ `HEALTH_MIN_DISK_GB` free; Docker's data folder is **on it** | no volume is asked for; Docker's data folder is the default or any folder **not under `/Volumes`**; ≥ `HEALTH_MIN_DISK_GB` free on that disk |
| login autostart | waits for the volume (exit 2 after the timeout), refuses a data folder elsewhere (exit 4) | waits for no volume; refuses a data folder on a removable volume (exit 4) |
| both | refuse to start a launched chain whose Docker volume is missing (exit 5): Docker running from another, empty disk image must never start a second chain | |
| health | free space on the volume; "not mounted" fails | free space on the internal disk |

Any other value is refused everywhere (the autostart exits 8): a typing mistake must not switch
the missing-disk guard off. A Mac that has an external disk and keeps Docker's data on it uses
`external`; `internal` with a data folder on `/Volumes/…` is refused on purpose.

**A smaller Docker** (`EDMA_DOCKER_MEMORY_MIB`, `EDMA_MEM_RESERVE_MIB`, `config/host.env`). The
defaults ask for 12 GiB and keep 4 GiB of it for the other containers of the Mac. What is really
needed, with the reasons:

| | hard minimum | asked by default | why |
| --- | ---: | ---: | --- |
| Docker memory | **8 GiB** (`EDMA_DOCKER_MEMORY_MIB=8192` with `EDMA_MEM_RESERVE_MIB=1536`) | 12 GiB, reserve 4 GiB | the steady limits of section 5 sum to 6,368 MiB and the budget is 6,656 MiB; the preflight requires budget + reserve ≤ Docker's memory. At 8 GiB that leaves 1.5 GiB for everything else in Docker, the Hardhat container of step 05 included (it has no limit of its own): stop other heavy containers for the launch steps, and run no verification session (3 GiB) beside them. Measured use is lower (≈ 2.3 GiB at the peaks, section 5), so 8 GiB works for the testnet alone; it does not work beside another project's test load |
| free disk for Docker's data | **50 GB** (`HEALTH_MIN_DISK_GB`; the preflight and the health check fail below it) and 20 GB free inside Docker's disk image (`HEALTH_MIN_VM_DISK_GB`) | a Docker disk usage limit of 200 GB (a warning, not a failure) | images, the archive chain database, Blockscout's Postgres and ≤ 2 GB of Prometheus share Docker's disk image. How fast the chain and the explorer grow on a quiet chain was not measured (testnet README §11); 200 GB is room for a long run, 50 GB is where the health check starts to fail. On an internal disk with about 100 GB free: start, and watch `bin/edma health` |
| RAM of the Mac | 16 GB | 16 GB | Docker's memory plus about 4 GB for macOS (the preflight warns below that) |

A smaller plan is the owner's decision and is written down, not guessed: the two variables go into
`EDMA_HOME/host.local.env`; the preflight then checks Docker against them.

**Which tree runs.** The keeper and relayer mount `packages/contracts/script` of the checkout the
scripts are started from, and every service mounts its config from it. Run the live testnet from
its **own clone or git worktree** at the launch commit (e.g. `git worktree add ~/edma-testnet-host
<commit>`), never from the tree agents edit; the preflight warns about uncommitted changes.

## 3. What the owner does by hand (never an agent)

Agents never see a key, a provider URL with its key, or the tunnel token. They receive addresses.

| # | the owner | how | hands back |
| --- | --- | --- | --- |
| O1 | Create `EDMA_HOME` | `bash testnet/mac-host/bin/secrets-init.sh --templates` (0700 dir, generated `jwt.hex`, `explorer.env`, `grafana.env`; templates to fill) | — |
| O2 | **Generate the operational keys** on this Mac | `bash testnet/mac-host/bin/owner-keygen.sh sequencer` — and `batcher`, `proposer`, `relayer`, `keeper`. Each key goes straight into its 0600 file (made by `cast wallet new` in the pinned Foundry image, `--network none`); only the address is printed and appended to `roles.env`. The challenger key is not used by any running service: generate it elsewhere, keep it offline, put only its address in `roles.env` | the five addresses |
| O3 | The **L1 deployer** | a fresh throw-away EOA, generated the same way elsewhere or in a wallet; its key is typed at the silent prompt of step 02/03 and never stored (`load_deployer_key`, plan H7) | its address |
| O4 | **Safes** (plan D9/H4): L1 ProxyAdmin owner + SystemConfig owner, Guardian, L2 admin Safe | hardware-wallet owners; addresses into `roles.env` (`testnet/.env.example`: the L2 ProxyAdmin owner is the **aliased** L1 Safe) | Safe addresses |
| O5 | **L1 provider account** (plan D11/H3): Sepolia execution RPC **and** beacon API, with `eth_estimateGas` above 60 M gas (testnet README 6.9) and `/eth/v1/beacon/blobs` | write `EDMA_HOME/l1.env` from `secrets.example/l1.env.example` (path-style URLs, key in the path; `chmod 600`) | provider name, plan limits |
| O6 | **Cloudflare**: account, move `edmascan.com`'s DNS to Cloudflare (bought 3 Dec 2026; DNS not yet there), create a Zero Trust **tunnel** (Networks → Tunnels → Create, connector "Docker"), add the public hostnames of section 9 | put the token (the long string after `--token`) alone in `EDMA_HOME/tunnel.token`, `chmod 600` | tunnel name, the hostnames |
| O7 | **Sepolia ETH** (plan H9, testnet README 8.0): the amounts and their arithmetic are in section 3.1 (with about 8 ETH: L1 deployer 2.5, proposer 1.5, batcher 0.5, EDMA deployer 0.6, keeper 0.6, relayer 0.5; L2 gas money comes out of the EDMA deployer's deposit) | from a faucet or a funded wallet, to the addresses of `roles.env` | funding tx hashes |
| O8 | **Sign with the Safes**: the EDMA hand-over (H15), attestor admissions (H16), USDvf participants (D-30) | Transaction Builder files checked with `script/ops/txbuilder-check.js` (testnet README 6.3); how, without a Safe application for chain 7410: section 3.1 | executed tx hashes |
| O9 | System settings: power (section 7), LaunchAgents (`bin/launchagent.sh --install`), Time Machine exclusion | the commands the preflight and `bin/launchagent.sh` print | — |

### 3.1 The EDMA layer on Sepolia: which address goes where

Everything below is an **address in `EDMA_HOME/roles.env`** (template `testnet/.env.example`) or a
setting in `EDMA_HOME/host.local.env` (`testnet/config/launch.env` lists them). No script reads a
key from a file on the launch; step 05 asks for one key at its silent prompt.

| `roles.env` | what it is | who holds the key | checked by |
| --- | --- | --- | --- |
| `L1_PROXY_ADMIN_OWNER_ADDRESS`, `SYSTEM_CONFIG_OWNER_ADDRESS`, `L1_GUARDIAN_ADDRESS` | the Safes on Sepolia that own the chain's L1 contracts (O4) | the owners | step 02/03: a contract as L1 owner needs its alias as L2 owner (next row) |
| `L2_PROXY_ADMIN_OWNER_ADDRESS` | with a Safe as L1 owner: its **alias** (Safe + `0x1111000000000000000000000000000000001111`). Written into the genesis, final | nobody: the L1 Safe acts under it through deposits | `launch-step.sh 02`/`03` refuse a missing or wrong alias and print the right one |
| `SAFE_OWNER_1_ADDRESS` … `_n` | the owners of both Safes below | each owner (hardware wallet) | step `safe`, step 05 |
| `EDMA_L1_SAFE_ADDRESS` | the owners' Safe **on Sepolia**: owner of the test EDM | the owners | step 05: code, threshold `EDMA_SAFE_THRESHOLD`, owner set |
| `EDMA_ADMIN_SAFE_ADDRESS` | the owners' admin Safe **on L2 (7410)**: admin of the EDMA contracts after the hand-over. Written after step `safe` | the owners | step 05: the same three checks |
| `EDMA_DEPLOYER_ADDRESS` | throw-away account that deploys the EDMA layer and ends with no role and no token | the owner; typed at the prompt of `safe --send` and `05 --send`, never stored | the typed key must be this address |
| `EDMA_TEST_EDM_HOLDER_ADDRESS` | receives the 500,000,000 test EDM on Sepolia | the owner (a Safe or a wallet) | not the deployer |
| `EDMA_GUARDIAN_ADDRESS`, `EDMA_OPERATOR_ADDRESS`, `EDMA_REDEEMER_ADDRESS`, `EDMA_TREASURY_ADDRESS` | pause-only key; operator; holder of USDvf's redeemer role; fee recipient | the owner / the marketplace application | none is the deployer; guardian, operator and admin Safe differ |
| `RELAYER_ADDRESS`, `KEEPER_ADDRESS`, the four operational addresses | as before (O2) | key files of this Mac | — |

**The two Safes.** *On Sepolia:* in the Safe application (it serves Sepolia), with the owners of
`SAFE_OWNER_n_ADDRESS` and the threshold `EDMA_SAFE_THRESHOLD` (default 2). *On L2 chain 7410:* no
Safe application serves a new chain, and none is needed to create a Safe — creating one takes the
owners' **addresses** and somebody who pays the gas. `bin/launch-step.sh safe` (dry run), then
`bin/launch-step.sh safe --send`: the EDMA deployer deposits its L2 gas money, deploys the Safe
proxy factory at its canonical address (it is not in the genesis; testnet README 6.3) and creates a
SafeL2 v1.3.0 proxy for the owners; the script prints the address for `roles.env`. The deployer has
no power over the Safe. A Safe the owners made themselves is as good: write its address and skip
the step.

**Signing on L2 without a Safe application** (the hand-over, later admissions, `openTransfers`).
Every batch is a Transaction Builder file checked by `script/ops/txbuilder-check.js`. If a Safe
interface that serves chain 7410 exists by then, the owners load the file there. If none does,
`smoke/safe-sheet.js` (run by step 06) prints the Safe transaction hash and two calldata: each
approving owner sends `approveHash(hash)` to the Safe from the owner's own wallet (a hardware wallet
behind any wallet that can send a transaction with data to a custom network), and one owner sends
`execTransaction` — being the sender counts as that owner's approval. The owners need a little L2
ETH for this (step 05 sends it, `EDMA_LAUNCH_L2_ROLE_GAS`). The rehearsal executes a batch exactly
this way (`testnet/scripts/safe-batch.sh`, part 6). Not exercised: a hardware wallet signing these
two transactions, and any Safe interface on chain 7410.

**What is signed when.**

| when | who | what |
| --- | --- | --- |
| before step 02 | the owners | create the Safe(s) on Sepolia (Safe application); nothing else |
| steps 02, 03 | the owner, at the prompt | the L1 deployer key (op-deployer) |
| step `safe --send`, step `05 --send` | the owner, at the prompt | the EDMA deployer key |
| step 06, not before the admin delay has passed | the owners' Safe on L2 | `.run/edma/safe-handover.txbuilder.json`: 5 × `acceptDefaultAdminTransfer`, `acceptNetworkAdmin`, 2 × `acceptApplication`. Until then the EDMA deployer key is still the admin: keep it until step 06 reports `handover complete`, then destroy it |
| after the launch | the owners' Safe on L2 | attestor admissions (H16), USDvf participants (D-30), each as a checked batch file from `script/ops` |
| whenever decided | the owners' Safe on Sepolia | the test EDM's owner functions (`setPresale`, `endPresale`, `setExcludedFromVesting`), in the Safe application |

**Sepolia ETH** (the owner holds about 8). Prices: op-deployer, op-batcher and op-proposer bid at
least a 1 gwei tip; Sepolia's base fee is far below that (median 0.0003 gwei on 29 Dec 2026,
`testnet/scripts/sepolia-fees.sh`), so 1 gwei is the price to plan with.

| account | send | arithmetic |
| --- | ---: | --- |
| L1 deployer (steps 02, 03) | **2.5** | 367,092,146 gas + 10 % = 403.8 M gas × 1 gwei = 0.40 ETH expected. The cost guard refuses above `EDMA_LAUNCH_MAX_ETH` = 2.0 and the watchdog stops op-deployer at 2.0 spent; 0.5 more so that a transaction in flight does not fail. What is left stays in the owner's account |
| proposer | **1.5** | one game an hour: 24 × 1,070,444 gas = 25.7 M gas = 0.0257 ETH a day (no bond). The health check fails below 0.2: (1.5 − 0.2) ÷ 0.0257 = 50 days to the first alarm. This is the testnet's running cost: about 0.77 ETH a month |
| batcher | **0.5** | quiet chain, one calldata batch per 30 min: 48 × 20,362 gas = 0.98 M gas = 0.001 ETH a day; health fails below 0.1 |
| EDMA deployer (`safe`, 05) | **0.6** | 0.3 ETH go to L2 (`EDMA_LAUNCH_L2_DEPOSIT_ETH`: its own L2 gas and the L2 gas money of the owners, operator, guardian, redeemer and keeper); on L1 the test EDM, L1EDMBurnLedger, PoVMirror and the deposit are about 30 M gas = 0.03 ETH at 1 gwei. The steps ask for `EDMA_LAUNCH_L1_GAS_ETH` = 0.1 on L1, plus the 0.3 while the deposit is still to be made |
| keeper | **0.6** | about 1.1 M gas per delivery; it warns below `EDMA_KEEPER_MIN_L1_BALANCE_ETH` = 0.4 |
| relayer | **0.5** | about 2.4 M gas per relayed message (prove + finalize), 7 M for a record with 16 attestors; health warns below 0.1 |
| each owner's wallet on Sepolia | 0.05 | creating the Safe, later Safe transactions |
| **sent** | **6.2 + owners** | the rest, about 1.6 ETH, is the reserve for the proposer |

## 4. Secrets layout

One directory **outside the repository**, default `~/.edma-testnet` (`EDMA_HOME`), mode **0700**:

| file | content | who writes it | read by |
| --- | --- | --- | --- |
| `l1.env` | `L1_RPC_URL`, `L1_BEACON_URL` (carry the provider key) | owner | the L1 proxy only (mounted read-only) |
| `tunnel.token` | the Cloudflare tunnel token, alone | owner | cloudflared (`--token-file`, mounted read-only: not in its environment, not in `docker inspect`) |
| `sequencer.env`, `batcher.env`, `proposer.env` | `OP_NODE_P2P_SEQUENCER_KEY`, `OP_BATCHER_PRIVATE_KEY`, `OP_PROPOSER_PRIVATE_KEY` (64 hex, no 0x) | owner (`owner-keygen.sh`) | the Compose CLI, as that service's env file |
| `relayer.env`, `keeper.env` | `EDMA_L1_RELAYER_KEY`, `EDMA_KEEPER_KEY` (0x…) | owner | idem |
| `roles.env` | addresses only (`testnet/.env.example`) | owner | the launch scripts, health, exporter |
| `jwt.hex`, `explorer.env`, `grafana.env` | engine secret; local DB/Blockscout secrets; Grafana password | `secrets-init.sh` | op-reth/op-node; the explorer; Grafana |
| `host.local.env` | optional non-secret overrides of `config/host.env` | owner | the scripts |
| `run/` (0700) | the launch's run directory (op-deployer state, genesis, rollup.json, addresses) — **no secret**, back it up | the launch scripts | everything |
| `state/` (0700) | generated: profiles, `prometheus.yml`, explorer config, `public/status.json`, the spend record | the scripts | — |

Every script that starts something runs the guard first (`check_secrets` in `lib/common.sh`): it
**refuses** a secret file that is group/world readable, not owned by the user, a symbolic link,
empty, or still holding a template placeholder; a directory that is not 0700, inside the
repository, inside any git work tree, or in a cloud-synced folder (iCloud Drive, CloudStorage,
Dropbox); zero addresses in `roles.env`. Messages name the file, never a value. Nothing prints a
secret: no `set -x`, no `cat` of a secret file, the L1 proxy logs at `crit` only (nginx's error
lines would carry the upstream URL), `bin/compose.sh config` refuses to run without
`--no-env-resolution` (Compose would print env files). **Do not run** `docker inspect` on
op-node, op-batcher, op-proposer, keeper or relayer, nor `docker exec` into the L1 proxy: their
environment / rendered config holds the keys. Time Machine copies `~/.edma-testnet` (keys
included) if the home folder is backed up: exclude it (`sudo tmutil addexclusion -p
~/.edma-testnet`) or accept that the Time Machine disk holds keys (it should be encrypted).

## 5. Memory budget

Docker Desktop has 12 GB (`EDMA_DOCKER_MEMORY_MIB`; section 2 says what a smaller Docker can
be); the other containers on this Mac (devnet `ops-bedrock-*`, Blockscout,
`supabase_*`, growyn, edma-pg, edma-mailpit) used **4.7 GiB** on 3 Dec 2026. Limits
(`deploy.resources.limits.memory`, from `config/host.env`) are ceilings; the peak column is what
`docker stats` measured in the phase-2 proof (section 13).

| container | profile | limit | peak measured (MiB) |
| --- | --- | ---: | ---: |
| `edma-tn-op-reth` (sequencer, archive) | core | 2 GiB | 939 |
| `edma-tn-op-node` | core | 512 MiB | 156 |
| `edma-tn-op-batcher` | core | 256 MiB | 127 |
| `edma-tn-op-proposer` | core | 256 MiB | 52 |
| `edma-tn-l1-proxy` | core | 64 MiB | 14 |
| `edma-tn-rpc-edge` | core | 64 MiB | 5 |
| `edma-tn-prometheus` (15 d, ≤ 2 GB on disk) | core | 384 MiB | 134 |
| `edma-tn-blackbox` | core | 32 MiB | 19 |
| `edma-tn-cloudflared` | tunnel | 128 MiB | not run (stub: 3) |
| `edma-tn-chain-exporter` | edma | 128 MiB | 55 |
| `edma-tn-keeper` | edma | 256 MiB | 42 |
| `edma-tn-relayer` (one pass an hour) | edma | 384 MiB | 48 |
| `edma-explorer-tn-backend` (Blockscout 9.0.2) | explorer | 1 GiB | 524 |
| `edma-explorer-tn-db` (Postgres, `shared_buffers` 128 MB) | explorer | 512 MiB | 124 |
| `edma-explorer-tn-redis`, `-ui`, `-proxy` | explorer | 128 + 64 + 128 MiB | 11 + 8 + 4 |
| **steady total** | | **6,368 MiB (6.2 GiB)** | **≈ 2,270 MiB** |
| Grafana / Alertmanager | dashboards / alerts | 256 / 64 MiB | not run |
| smart-contract-verifier (amd64, emulated; only during verification sessions) | verifier | 3 GiB | not run (OOM at 1 GiB on PoVRegistry, ops/explorer §4) |

The steady limits sum to 6.2 GiB, under the budget `EDMA_MEM_BUDGET_MIB` = 6,656 MiB, which
leaves ≥ 5.4 GiB of the 12 GiB to other containers (`validate.sh` checks both; the preflight
checks budget + `EDMA_MEM_RESERVE_MIB` against `EDMA_DOCKER_MEMORY_MIB`). Measured: the
testnet used ≈ 2.3 GiB at its peaks; **the whole Docker VM peaked at 8.0 GiB** (all 29 other
containers, the rehearsal's local L1 standing in for Sepolia — 0.7 GiB, not needed at launch —
and a Hardhat compile of step 05). The local devnet did not have to be stopped. A verification
session adds up to 3 GiB: stop other heavy containers first. op-reth's memory grows slowly with
the chain (archive; mmap'd database pages count against the limit and are reclaimable).

## 6. Launch, step by step

All commands from `edma-contracts/` of the host's own checkout. `bin/` = `testnet/mac-host/bin/`.

1. **Preflight and secrets.** `bin/secrets-init.sh --templates`, the owner's files (section 3),
   `bin/mac-preflight.sh` → `PREFLIGHT OK`.
2. **Decide D5** (withdrawal clocks): `export EDMA_STANDARD_CLOCKS=1` (7 days per L2→L1 message)
   — or `EDMA_ACCEPT_REHEARSAL_CLOCKS=1` to deploy short clocks on purpose. `launch-step.sh 02`
   refuses to run on Sepolia without one of them.
3. `bin/launch-step.sh 01` — starts the L1 proxy (and the project network), checks chain id
   11155111, prints the balances. Then `bin/l1-requests.sh --window 300` shows the first requests.
4. `bin/launch-cost.sh` — today's fees, the estimated op-deployer cost, the deployer balance and the
   provider's estimate cap (section 11). `LAUNCH COST OK` is required.
5. `bin/launch-step.sh 02` — op-deployer `bootstrap superchain` + `bootstrap implementations`. Type
   the deployer key at the silent prompt. The guard runs first; the **spend watchdog** stops
   op-deployer if the deployer spends more than `EDMA_LAUNCH_MAX_ETH` (default 2.0); the step
   resumes when run again (CREATE2).
6. `bin/launch-step.sh 03` — `apply`, genesis, `rollup.json` (watched the same way). Run it soon
   after 02.
7. `bin/launch-step.sh 04` — op-reth, op-node, batcher, proposer; waits for the first unsafe, safe
   and finalized blocks and the first dispute game (on Sepolia: safe ≈ one channel, up to 30 min;
   finalized ≈ 15 min later).
8. `bin/edma up` — adds the RPC edge, monitoring and (with `tunnel.token`) cloudflared; then
   `bin/edma health`.
9. **EDMA layer** (section 3.1 has the addresses, the ETH and who signs what). Each step is a
   **dry run** unless `--send` is given, and `--send` is accepted only after a dry run of the same
   inputs (roles.env, settings, the checkout), not older than a day:
   1. settings in `EDMA_HOME/host.local.env`: `EDMA_LAUNCH_ADMIN_DELAY=<seconds>` (H14, the owner's
      decision; there is no default), and whatever of `testnet/config/launch.env` should differ;
   2. `bin/launch-step.sh safe`, then `bin/launch-step.sh safe --send` (type the EDMA deployer key):
      the owners' admin Safe on L2. Write `EDMA_ADMIN_SAFE_ADDRESS=<printed>` into `roles.env`;
   3. `bin/launch-step.sh 05` — the dry run: chain ids (L1 11155111, L2 7410), every role set,
      non-zero and not the deployer, both Safes as announced (code, threshold, owner set), the
      deployer funded, USDvf closed. Then `bin/launch-step.sh 05 --send`: the L2 gas money, the
      **test EDM** on Sepolia (owner: the Safe there), `L1EDMBurnLedger`, `L2EDM`, then
      `script/Deploy.s.js` with the owners' Safe as admin and USDvf **closed** (D-30). Each part
      is skipped when it is recorded and on chain; after a failure run the same command again
      (a failure inside the main deployment leaves unused contracts on L2 and starts that part
      over: L2 gas only);
   4. `bin/launch-step.sh 06` — writes `run/edma/safe-handover.txbuilder.json`, checks it with
      `script/ops/txbuilder-check.js` and prints what the owners sign and from when. After the
      owners' Safe has executed it, the same command reads back and reports `handover complete`.
   Not `07`: it is the rehearsal's smoke test (throw-away keys of every role, 7 days per L2→L1 leg
   with standard clocks) and `launch-step.sh` refuses it on Sepolia.
10. `bin/explorer-config.sh && bin/edma enable explorer && bin/edma enable edma && bin/edma up` —
    explorer, keeper, relayer, chain exporter.
11. Cloudflare: the public hostnames (section 9); check from a phone: `https://testnet.edmascan.com`,
    `curl -s https://rpc-testnet.edmascan.com -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' -H 'content-type: application/json'`.
12. `bin/launchagent.sh --install --keep-awake --health` (owner), power settings (section 7),
    `bin/backup.sh`, copy the backup off the Mac.

## 7. Daily operation, stop and start

- `bin/edma status` — health, containers, memory, firing alerts, L1 requests of the last hour,
  latest backup, URLs. `bin/edma health` — one line, exit code (0 ok/warn, 1 fail).
- `bin/edma stop` — stops in the order of plan 5.2 (batcher, proposer, op-node, op-reth; grace
  periods 1–2 min), keeps every volume, and marks the testnet stopped so the login autostart does
  not restart it. `bin/edma start` resumes. A stop longer than the sequencing window (section 10)
  costs the unbatched blocks of the last channel.
- `bin/edma logs -f op-node`, `bin/edma restart <service>`.
- Weekly: `bin/backup.sh`; a look at `bin/l1-requests.sh --window 86400` and the balances.
- After a profile change: `bin/edma enable|disable <profile>` then `bin/edma up`.

**Sleep, lid and power.** The chain runs only while the Mac is awake.

| event | what happens | recovery |
| --- | --- | --- |
| **System sleep** (idle, menu) | everything freezes; L1 moves on. On wake: op-node sees L1 advanced, catches up; the sequencer fills the missed 2-s slots quickly; the batcher posts the backlog. Docker's VM clock may lag after a long sleep | automatic. `bin/edma health`; if the preflight shows a Docker VM clock offset, restart Docker Desktop. Prevent: `sudo pmset -c sleep 0` and/or the keep-awake agent |
| **Lid closed** | a MacBook sleeps (as above), unless an external display + power + keyboard are attached (clamshell) | keep the lid open, or clamshell, or (owner's risk: heat) `sudo pmset -a disablesleep 1` |
| **Power loss** | the battery takes over (hours); `caffeinate -s` only holds on AC, so idle sleep can start on battery — the keep-awake agent's `-i` still prevents idle sleep. When the battery dies: hard power-off. op-reth writes every block (`--engine.persistence-threshold=0`: with the default, a SIGKILL lost the newest 54 s of unsafe blocks, section 13); Postgres is crash-safe | at login the autostart waits for the SSD and Docker and starts the stack; the keeper waits up to 5 min for its own stale lock; `bin/edma health`. MacBooks have no "restart after power failure" setting |
| **Network loss** | the sequencer keeps making unsafe blocks for a while; without L1 it cannot advance its L1 origin: after the drift limit (`max_sequencer_drift` 600 s in `rollup.json`; since Fjord the protocol uses a fixed 1,800 s) it makes empty blocks only; nothing reaches L1; the tunnel is down (public sees nothing) | automatic when the network returns: the batcher posts the backlog, the tunnel reconnects |
| **External SSD unplugged** while running (`EDMA_DOCKER_DATA=external`) | Docker's disk image disappears: containers fail with I/O errors, Docker Desktop may hang; risk of damage to the disk image | re-plug, quit Docker Desktop, start it again, `bin/edma health`. If op-reth's data is damaged: section 12 "Recovery". Never unplug while Docker runs |
| **SSD missing at login** (`external`) | Docker Desktop may start without its disk image | the autostart refuses (exit 2: volume not mounted in time; exit 4: data folder not on the volume; exit 5: chain volume missing) rather than start an **empty, second chain** |
| **Docker's disk image reset or replaced** (`internal`: no disk can be missing) | Docker starts with an empty image | the autostart refuses (exit 5: the chain was launched but its Docker volume is gone); section 12, "Recovery" |
| **Docker Desktop restarted** | containers stop and start again (`restart: unless-stopped`) | automatic (not exercised: it would stop every other container on this Mac, Q8) |

## 8. The 12-hour sequencing window, plainly

Every L2 block must be **posted to L1 within the sequencing window** counted from the L1 block it
refers to (its *L1 origin*). The parameter is **`seq_window_size` in `rollup.json` =
3,600 L1 blocks** (op-deployer v0.9.0's standard value; read from the rehearsal's
`.run.final-wave12-closed/config/rollup.json`, and `sequencerWindowSize: 3600` in its
`deploy-config.json`). With Sepolia's 12-second blocks: **3,600 × 12 s = 12 hours**.

If the Mac is off, asleep or offline for **longer than ≈ 11.5 hours** (12 h minus the 30-minute
channel), the blocks it made just before the outage and had not yet posted (at most one channel,
≤ 30 min of transactions, `max-channel-duration` 150 blocks) can no longer be posted in time. On
restart, every node derives **empty blocks** for that range instead: **those transactions
disappear** (balances revert to before them), and the sequencer must rebuild its chain from what L1
holds — the same procedure as section 12, `bin/recover-from-l1.sh`. Outages shorter than that cost
nothing: the batcher posts the backlog. Everything already posted (the safe head) is never lost.
`bin/health.sh` fails at a safe-head lag of 2 h (plan 5.2), warns at 1 h, and prints how much of
the window is used; Prometheus has `SafeHeadSequencingWindowRisk`.

## 9. Cloudflare tunnel

In Zero Trust → Networks → Tunnels → the tunnel → Public hostnames (types HTTP, no TLS to origin):

| subdomain | domain | service |
| --- | --- | --- |
| `testnet` | `edmascan.com` | `http://proxy:80` |
| `rpc-testnet` | `edmascan.com` | `http://rpc-edge:8080` |
| `ws-testnet` | `edmascan.com` | `http://rpc-edge:8080` (WebSockets are on by default) |
| `status-testnet` (optional) | `edmascan.com` | `http://rpc-edge:8081` |

cloudflared runs in this Compose project, so the service names resolve. It opens **outbound**
connections only; no port of the Mac is reachable from the internet. Clients' addresses come from
`CF-Connecting-IP` (trusted only from Docker's private networks), so the per-IP limits of the RPC
edge (20 req/s, bursts 40, 20 connections) and of Blockscout apply per client. Health:
`http://127.0.0.1:20241/ready`. Never add a hostname for op-node, op-reth, Prometheus or Grafana.
Without a tunnel (`EDMA_TUNNEL=off`) nothing is public; `EDMA_TUNNEL=stub` is for tests.

## 10. L1 request budget

Every L1 request of the project — op-node, batcher, proposer, Blockscout's L1 indexers, keeper,
relayer, chain exporter, health check, launch scripts — goes through the **L1 proxy** (service
`l1`), which logs one line per request with the JSON-RPC method names only (no URL, no body).
`bin/l1-requests.sh [--window <s> | --measure <s>]` turns the log into requests per hour and per
day, by method and by client service; `bin/edma status` shows the last hour.

**Measured 3 Dec 2026** (phase-2 proof, 40 minutes, 10:31–11:11 UTC; launch settings of
`config/host.env`; full stack with explorer and EDMA services; quiet chain; local L1 with **6-s**
slots, so per-block calls are about twice Sepolia's): **7,131 calls in 2,400 s = ≈ 257,000 calls
a day** (6,775 HTTP requests; 2 answered ≥ 400, none from the provider).

| method | calls / day | | client | calls / day |
| --- | ---: | --- | --- | ---: |
| `eth_getBlockByNumber` | 135,108 | | explorer backend (Blockscout L1 indexers) | 103,104 |
| `eth_getLogs` | 28,584 | | op-node | 66,060 |
| `eth_getBalance` | 27,324 | | chain exporter | 30,132 |
| `eth_call` | 18,792 | | keeper | 25,596 |
| `eth_getBlockByHash` | 14,400 | | op-batcher | 17,424 |
| `eth_getBlockReceipts` | 14,292 | | op-proposer | 14,400 |
| `eth_chainId` | 8,532 | | relayer (hourly; no pass fell in the window) | ≈ 0–2,000 |
| `eth_maxPriorityFeePerGas`, `eth_gasPrice`, `eth_blockNumber` | 2,800–3,000 each | | health check (every 5 min with the agent) | ≈ 900 |
| others (`blobBaseFee`, receipts, `sendRawTransaction`, `getProof`, nonce) | < 400 each | | | |

On Sepolia (12-s slots) the per-block part (op-node's `getBlockByHash`/`getBlockReceipts`, the
indexers following new blocks) halves: **expect ≈ 180,000–260,000 calls a day, ≈ 5.5–8 million a
month**, before tuning. During the smoke test with the rehearsal's fast settings (1-s polls, a
relayer run in progress) it was 1.2 million a day: the settings matter. Beacon API: 0 requests
in steady state (calldata batches; op-node reads the beacon only at start). Providers bill in
credits per method (e.g. `eth_getLogs` costs more than `eth_getBlockByNumber`): multiply the
table by the plan's price list.

**Settings that reduce polling** (each flag checked in `--help` of the pinned image on 3 Dec 2026;
values in `config/host.env`):

| service | flag (env) | default | Mac host | effect |
| --- | --- | --- | --- | --- |
| op-node v1.21.0 | `--l1.http-poll-interval` | 12s | 12s | head polling (rehearsal used 1s: 12 × the calls) |
| | `--l1.epoch-poll-interval` | 6m24s | 384s | safe/finalized polling |
| | `--l1.rpc-max-batch-size` | 20 | 20 | batches calls into one HTTP request |
| | `--l1.rpc-rate-limit` | 0 | 0 | a hard ceiling, requests/s (0 = none) if the plan demands one |
| | `--l1.cache-size` | 900 | default | L1 blocks kept in memory |
| | `--sequencer.l1-confs` | 4 | 4 | |
| | `--l1.trustrpc` | false | **off** | verifying costs CPU only, no extra requests |
| op-batcher v1.19.0 | `--poll-interval` | 6s | 12s | |
| | `--txmgr.receipt-query-interval` | 12s | 12s | |
| | `--num-confirmations` | 10 | 4 | fewer receipt polls per batch |
| | `--max-channel-duration` | 0 | 150 | one batch per 30 min on a quiet chain |
| | `--sub-safety-margin` | 10 | **10** | must stay < 50 (Granite channel timeout); the plan's 300 stops the batcher |
| op-proposer v1.17.1 | `--poll-interval` | 12s | 60s | |
| | `--proposal-interval` | 0s | 3600s | one game an hour |
| | `--num-confirmations` | 10 | 4 | |
| keeper | `EDMA_KEEPER_POLL_SECONDS` | 6 | 30 | 60–120 is enough for a testnet (revocations take 7 days anyway) |
| chain exporter | `EDMA_EXPORTER_POLL_SECONDS` | 15 | 60 | 300 would cut its 30,000/day to ≈ 6,000 |
| relayer | `EDMA_RELAY_INTERVAL_SECONDS` | — | 3600 | |
| Blockscout | its L1 indexers (deposits, withdrawals, batches, games) | | | the largest consumer; not tuned here (open question Q1); stopping the explorer saves ≈ 40 % |

### 10.1 Which L1 provider (open question Q1): comparison of 29 Dec 2026

From the providers' public pages and from read-only probes of their keyless endpoints, on
29 Dec 2026; no account was made, nothing was sent. **Needed:** Sepolia execution RPC; the beacon
API with `/eth/v1/beacon/blobs/{block}`; `eth_estimateGas` above 60 M gas (probe: a 40,000-byte
creation, `0x62009c406000f3`, = 61,910,640 gas on Sepolia today; a 50 M cap answers "gas required
exceeds"); the key in the URL **path** (the L1 proxy refuses a query-string key); batches of 20;
`eth_getBlockReceipts`. **Volume:** the mix of the table above, 258,700 calls a day (7.76 M a month).

| provider | free allowance → calls/day of this mix | cheapest plan that carries 258,700/day | > 60 M estimate | Sepolia beacon `/blobs` | key in path | note |
| --- | --- | --- | --- | --- | --- | --- |
| ethpandaops (`rpc.sepolia.ethpandaops.io`, `beacon.sepolia.ethpandaops.io`) | keyless, no published quota | — | **yes** (probed 6/6) | **yes** (blobs 17 days back) | keyless | run for testing by the Ethereum Foundation's DevOps team; no SLA; batch of 20 and receipts work |
| PublicNode (`ethereum-sepolia-rpc.publicnode.com`, `ethereum-sepolia-beacon-api.publicnode.com`) | keyless, "rate-limited", no published quota | dedicated node, price not published | **no: 50 M cap** (probed 6/6) | **yes** (blobs 30 days back) | keyless | execution fits everything but steps 02/03 |
| Tenderly public gateway (`sepolia.gateway.tenderly.co`) | 20 units/s and **1 GB of responses a day per IP** | sales only | **yes** (6/6) | no | keyless | the response cap is below a day of this mix (receipts alone ≈ 0.7 GB): for the deployment only |
| OnFinality | 400,000 units/day → ≈ 210,000 | Growth $49/month | public endpoint: yes; keyed: not documented | none found | **no** (query string or header) | not usable behind the L1 proxy as it is |
| Chainstack | Developer 3 M requests/month → 100,000 | **Growth $49/month** (20 M) | not documented | yes, same endpoint (documented with a mainnet example) | yes | `eth_getLogs` limited to 100 blocks on the free plan |
| BlockReq | 3 M requests/30 days → 100,000 | pay as you go $1.90 per million ≈ **$15/month** | public endpoint: yes; keyed: not documented | mainnet only | yes | batches of at most 20; a young service, operator not named on its site |
| dRPC | 50 M units/30 days → ≈ 86,000 | pay as you go $6 per million ≈ $45; Pro $49/month | free endpoint: **no**; paid: not documented | listed, paid plans | not confirmed | free plan: **at most 3 calls a batch** (`EDMA_OP_NODE_L1_MAX_BATCH=3`) |
| Alchemy | 30 M units/month → ≈ 41,700 | **pay as you go ≈ $93/month** (186 M units × $0.50) | **yes: 550 M documented** | yes, `/blobs` documented; on the free plan not confirmed | yes | the only one with every requirement documented |
| Ankr | 200 M credits/month → ≈ 33,300 | pay as you go ≈ $155/month | not documented | premium only; only `blob_sidecars` documented | yes | |
| Infura | 3 M credits/day → ≈ 20,200 | Team $225/month | 10 × the block gas limit, documented | **none** | yes | no beacon API |
| QuickNode | no standing free plan (a one-month trial) | Build $49 + overage ≈ $96/month | not documented | documented; Sepolia not stated | yes | |
| NodeReal, BlockPI, GetBlock, 1RPC | 15,700 / 53,000 / ≤ 2,500 / 1,000 | $39 / ≈ $25 / $99 / — | not documented | none found | yes | each lacks a documented beacon API or receipts |

Sources (read 29 Dec 2026): alchemy.com/pricing and its docs pages `compute-unit-costs`,
`gas-limits-for-eth_call-and-eth_estimategas`, `ethereum-sepolia-beacon`;
docs.infura.io/get-started/pricing and `pricing/credit-cost`; quicknode.com/pricing and
`/api-credits/eth`; drpc.org/docs/pricing/plans and `/howitworks/ratelimiting`;
chainstack.com/pricing and docs.chainstack.com `request-units`, `limits`, `getblobsbyblockid`;
ankr.com/docs/rpc-service/service-plans and `/pricing`; docs.tenderly.co/node-rpc/pricing;
onfinality.io/pricing and documentation.onfinality.io/support/response-units;
blockreq.com/docs/pricing/plans; nodereal.readme.io/docs/pricing-plan; docs.blockpi.io/pricing;
docs.getblock.io (plans and limits); 1rpc.io; publicnode.com;
docs.arbitrum.io/run-arbitrum-node/l1-ethereum-beacon-chain-rpc-providers.

**Can execution and beacon be split over two free providers?** Yes: `l1.env` holds two URLs and
the beacon side is a handful of calls at start (calldata batches). Any execution provider can be
paired with PublicNode's or ethpandaops' keyless beacon API.

**Recommendation.** (1) *Start free and keyless:* execution `https://rpc.sepolia.ethpandaops.io`,
beacon `https://ethereum-sepolia-beacon-api.publicnode.com` (fallback
`https://beacon.sepolia.ethpandaops.io`). It passed every probe, costs nothing and needs no
account; nobody promises it will carry 260,000 calls a day for months. The tripwires exist:
`bin/launch-cost.sh` probes the 60 M estimate before step 02, `bin/health.sh` fails when the L1
head is 3 minutes old, and `bin/l1-requests.sh` counts answers ≥ 400. (2) *When that is throttled,
or for certainty:* Chainstack Growth ($49/month, execution and beacon on one endpoint) once
`bin/launch-cost.sh` has shown its estimate cap on the free plan (one read-only call), else
Alchemy pay as you go (≈ $93/month untuned, ≈ $50 after the tuning below). Changing provider is
two lines of `l1.env` and `bin/edma restart l1`.

**What lowers the call count, and by how much** (from the measured table; per-block figures were
taken with 6-s L1 slots and halve on Sepolia):

| change | effect per day |
| --- | --- |
| Sepolia's 12-s slots instead of the rehearsal's 6 s | op-node 66,060 → ≈ 33,000; the indexers' new-block polling halves: the range 180,000–260,000 above |
| `EDMA_EXPORTER_POLL_SECONDS` 60 → 300 | 30,132 → ≈ 6,000 (−24,000) |
| `EDMA_KEEPER_POLL_SECONDS` 30 → 120 | 25,596 → ≈ 6,400 (−19,000) |
| `EDMA_PROPOSER_POLL_INTERVAL` 60s → 300s | 14,400 → ≈ 2,900 (−11,500): expected, not measured |
| the explorer profile off, or Blockscout's L1 indexers off | −103,104 (≈ 40 %); which Blockscout settings slow the indexers instead was not looked up |
| all of the first four | ≈ 125,000–205,000 a day: above the 100,000 of the best path-key free plans, so a free **keyed** plan fits only with the explorer's L1 indexing reduced as well |

**Not confirmed:** a sustained day of this load on any keyless endpoint (≈ 40 requests were sent to
each); the estimate cap of the keyed plans of Chainstack, BlockReq, dRPC, QuickNode, Ankr,
NodeReal, BlockPI and GetBlock (their public endpoints are not their keyed ones); Sepolia in
Chainstack's and QuickNode's `/blobs` pages (the examples are mainnet); Alchemy's beacon API on the
free plan; batch limits of several free plans; whether BlockReq's free grant renews.

## 11. Launch cost on Sepolia

What op-deployer will spend (`bin/launch-cost.sh`, read-only through the proxy):

- **Gas**: `EDMA_LAUNCH_GAS` = **367,092,146** — op-deployer on **Sepolia's state**, inferred in
  testnet README 8.0 from the Amsterdam rehearsal: of the 35 transactions an empty L1 needs
  (629.8 M gas), 19 contracts already exist on Sepolia at the same CREATE2 addresses, leaving
  4 superchain transactions (14.2 M), 11 implementation transactions (297.9 M) and `apply` (55.0 M).
  Plus 10 % margin. An inference from code presence, not a run against Sepolia.
- **Price**: base fee of the latest block + op-deployer's tip. op-deployer has **no fee flag**; it
  bid 1 gwei first and climbed to 5–25 gwei on the rehearsal L1, where the node's fee oracle learnt
  from its own bids (testnet README 6.1). The guard shows the cost at the provider's suggestion, at
  the **floor** (base + max(suggestion, 1 gwei)) — the one it checks — and at the worst observed
  bid (25 gwei). At Sepolia's fees of 2 Dec 2026 (base ≈ 8 wei): ≈ **0.40 ETH** at the floor;
  10.1 ETH at 25 gwei.
- **Guard**: refuses (exit 1) when the floor cost exceeds `EDMA_LAUNCH_MAX_ETH` (default 2.0) or
  the deployer's balance, or when the provider cannot estimate ≈ 62 M gas (a 40,000-byte creation,
  `0x62009c406000f3`; `apply` needs 55.5 M and a 50 M cap makes it fail).
- **Watchdog** (`launch-step.sh 02|03`): every 15 s compares the deployer's spend since the first
  watched step with `EDMA_LAUNCH_MAX_ETH`; above it, it stops the op-deployer container and records
  `state/launch-spend.stopped`. Run the step again after deciding (raise the ceiling or wait).

## 12. Backup, restore, recovery, moving to a server

**Backup** (`bin/backup.sh [--with-blockscout-db]`, weekly and after every launch step): the
op-deployer workdir (`intent.toml`, `state.json`), `superchain.json`, `implementations.json`,
`genesis.json`, `rollup.json`, `l1.json`, `deploy-config.json`, `proposer.env` (factory address),
the EDMA address files and Safe batch files, `roles.env` (addresses), the keeper's state, commit
and pins, a MANIFEST with SHA-256. Never keys: a file that looks like one refuses the backup.
Not backed up: the chain database (re-derived from L1), SafeDB (must never be restored from a
snapshot), keys (the owner keeps them: password manager or offline copy of the key files).
Copy each backup off the Mac.

**Restore** (`bin/restore.sh <backup>`): checks the MANIFEST, copies into an empty `run/`, refuses
to mix with another chain's genesis.

**Recovery: chain data lost** (SSD failed, Docker disk image reset): restore the run directory
and the owner's key files, then `bin/recover-from-l1.sh`: op-node starts with the sequencer
stopped and derives every posted batch from L1 (Sepolia keeps calldata for ever), then
`admin_startSequencer` at the derived head. Lost: only blocks never posted (≤ one channel). The
rehearsal proved derivation of the whole chain from calldata alone (testnet README 6.9,
`replica-check.sh`).

**Moving to a server later.** Copy: the backup (run directory), the key files (owner, secure
channel), `edma-contracts` at the launch commit. On the server: same Compose project (Linux needs
no `host.docker.internal`), the same `tunnel.token` (stop cloudflared on the Mac first: DNS does
not change). Cut-over without losing a block: `bin/edma stop` order but first let the batcher
catch up — wait until `bin/edma health` shows safe lag ≈ 0 with the sequencer stopped
(`admin_stopSequencer` on 127.0.0.1:27545) — then stop the Mac, start the server with
`bin/recover-from-l1.sh` (it derives everything, then starts the sequencer). Alternatively copy the
volumes (`edma-testnet_reth_data`, `edma-testnet_safedb`, `edma-testnet_db-data`) with the stack
stopped. Batcher and sequencer keys can be rotated instead of copied (SystemConfig owner Safe:
`setBatcherHash`, `setUnsafeBlockSigner`); the proposer is fixed in the permissioned game
implementation, so its key moves.

## 13. Tests and the end-to-end proof (3 Dec 2026)

```bash
bash testnet/mac-host/test/validate.sh   # no Docker: static + functional guard tests + 46 mutations
bash testnet/test/launch.sh              # no Docker: the launch variant of steps 05/06/safe; dry runs against a stand-in RPC; 31 mutations
bash testnet/test/validate.sh            # the rehearsal's checks (38 mutations), unchanged by mode sepolia
bash ops/test.sh                         # ops/monitoring and ops/rpc
```

**29 Dec 2026, the launch variant and the internal-disk option.** Run on a Mac, without Docker:
`mac-host/test/validate.sh` (RESULT OK, 46 mutations detected), `test/launch.sh` (RESULT OK, 31
mutations detected: the dry runs of step 05 and of the Safe step against a stand-in RPC),
`test/validate.sh` (RESULT OK, 38 mutations detected), and `bin/mac-preflight.sh --no-docker` in
both `EDMA_DOCKER_DATA` modes with a throw-away `EDMA_HOME`. **Not run** (they need containers):
the contract tests (`test/bridge/SepoliaTestEDM.test.js` and the changed `test/bridge`), every Node
script of the launch (`smoke/launch-safe.js`, `safe-sheet.js`, the launch paths of `handover.js`
and `lib.js`), the rehearsal after the change of its shared code (`prepare-l2.js`, `handover.js`,
`05-edma-deploy.sh`, `safe-batch.sh` part 6), and a rehearsal of the launch steps on a local L1
(testnet README §7). Nothing of this section's proof below covers them.

**Phase-2 proof, without Sepolia and without any account.** On this Mac (Docker 12 GiB, the 29
other containers running untouched), against the rehearsal's local **post-Gloas beacon L1**
(`EDMA_L1_MODE=beacon EDMA_L1_GLOAS_EPOCH=1`, project `edma-testnet-rehearsal`, chain 7409, 6-s
slots) as "the provider": a throw-away `EDMA_HOME` in the session's scratch directory
(`00-keys.sh` keys, `l1.env` = `http://host.docker.internal:18545` / `:18552`), `EDMA_TUNNEL=stub`
(no Cloudflare account, nothing contacted), memory limits enforced (`docker stats` shows them).
The launch steps ran through `bin/launch-step.sh` with `EDMA_L1_EXPECT_CHAIN_ID=7409` and the L1's
chain config (`EDMA_L1_CHAIN_CONFIG`):

| step | result |
| --- | --- |
| 01 | L1 proxy up, chain 7409 through it; batch requests logged with every method; beacon through the `l1-bn` alias |
| cost guard | base 0.007 gwei; 403.8 M gas → 0.0033 ETH at the node's price, **0.41 ETH at the 1-gwei floor**, 10.1 ETH at 25 gwei; estimate of a 40,000-byte creation **61,910,640** (> 60 M) → `LAUNCH COST OK` (ceiling raised to 20 for the empty local L1, which needs 629.8 M gas) |
| 02 / 03 | bootstrap superchain 28 s, implementations 175 s, apply 13 s — all through the proxy, the watchdog running |
| 04 | first L2 block 5 s, first safe 25 s, finalized 147 s, first game 148 s |
| `edma up` | RPC edge, Prometheus, blackbox, tunnel stub; `HEALTH OK`; the edge refuses `debug_*` (-32601), `/health` 200 |
| 05 / 06 | L2EDM + ledger (12 checks), 12 contracts, USDvf **closed**, PoVMirror wired; hand-over through the Safe complete |
| 07 | `SMOKE TEST PASSED (USDvf closed, D-30)`: trade (supplier admitted by the Safe), energy, 16-attestor export, refused USDvf bridge-out, L2EDM burn reported to L1, revocation REVOKED on L1 247 s after the L2 revocation by the keeper alone |
| explorer + edma profiles | Blockscout indexed all blocks (`finished_indexing: true`), EDMA UI 200 on 127.0.0.1:24180; relayer pass: "all 5 withdrawals relayed, 2 records match"; keeper sweep in sync; `HEALTH OK: all 17 containers running …` |
| backup | 23 files incl. a Blockscout dump, MANIFEST verified by `restore.sh --check`, no key inside |
| autostart | `autostart.sh` run once: volume, Docker, data-folder and secrets checks passed, `up` idempotent |
| preflight | `PREFLIGHT OK` (warnings: disk sleep 10 min on AC; uncommitted tree) |
| owner-keygen | into a throw-away directory: key written 0600, only the address printed, refuses to overwrite. **Its first version printed the generated pair** (cast writes it to stderr when not on a terminal); fixed before any real use — that key was a test key, discarded |

**Outages (3 Dec 2026, same installation, launch settings):**

| test | result |
| --- | --- |
| orderly stop (`bin/edma stop`, 5 s), 4 min down, `bin/edma start` | 17 containers back; unsafe head moving 12 s after start; safe head past the pre-stop unsafe head after 37 s; the pre-stop unsafe (#2147) and safe (#2098) blocks unchanged; `HEALTH OK` |
| power-loss-like: `docker kill` (SIGKILL) of all 17 containers, 2 min down, `bin/edma up` — **op-reth with its default persistence** | back in 14 s, but **the newest 27 unsafe blocks (54 s) were lost** (op-reth had them only in memory; op-node resumed from #2286 and made #2287… again with other hashes); safe blocks unchanged. The keeper refused to start for 5 min (its lock file's heartbeat; it takes over a lock older than `max(120, 10 × poll)` s, by design) |
| the same with `--engine.persistence-threshold=0` (now in `compose/rollup.yaml`) | back in 15 s; **pre-kill unsafe #2492 and safe #2388 unchanged**; safe past it after 45 s; keeper back after its 5-min lock wait; `HEALTH OK` |
| chain data lost: op-reth and SafeDB volumes deleted, `bin/recover-from-l1.sh` | derivation from the L1 alone in 96 s to safe **#2567 with the same hash** as before; `admin_startSequencer`; the 186 unposted unsafe blocks (≈ 6 min) were lost, as section 8 says; safe head moving 15 s later; explorer, keeper, relayer healthy |
| finalized head | advances at op-node's epoch poll (384 s): right after a restart it stays put for up to 6.4 min (seen; `health.sh` warns only after 3 h) |

Found and fixed during the proof: `OP_BATCHER_SUB_SAFETY_MARGIN=300` (plan 5.2) stops op-batcher
v1.19.0 at start (channel timeout 50 since Granite) → 10, and `validate.sh` checks it; `health.sh`
exited silently when exactly one check failed (now prints `HEALTH FAIL: not running:
op-batcher(restarting)`); the L1 proxy refused a provider URL without a path; the "public" blackbox
probes would have looked up the unregistered public names in stub mode (now probe the local edges).
Not done (would touch the other containers on this Mac): a Docker Desktop restart and unplugging
the SSD (open question Q8).

## 14. Open questions for the owner

| # | question | why it matters / recommendation |
| --- | --- | --- |
| Q1 | **Which L1 provider and plan?** | Needs Sepolia execution + beacon, `eth_estimateGas` above 60 M (else `apply` fails), path-style key URLs. Section 10.1 compares them: start on the keyless pair (ethpandaops execution, PublicNode beacon) at no cost, with Chainstack Growth ($49/month) or Alchemy pay as you go as the paid fallback |
| Q2 | **D5: withdrawal clocks** — standard (7 days per L2→L1 message) or short, announced publicly? | must be decided before `launch-step.sh 02` (it refuses on Sepolia without a choice) |
| Q3 | **Lid and sleep**: keep the lid open (recommended), clamshell, or `pmset disablesleep 1`? Apply `sudo pmset -c disksleep 0` (the preflight warns: it is 10 min now) | the chain stops whenever the Mac sleeps; > 11.5 h stopped loses the last unposted channel (section 8) |
| Q4 | **The EDMA deployment on Sepolia (steps 05/06)**: written (section 6 step 9, section 3.1): roles from `roles.env`, the owners' Safes checked, a test EDM on Sepolia. Still the owner's: `EDMA_LAUNCH_ADMIN_DELAY` (H14: how long the deployer key stays admin before the Safe can accept; 3600 keeps the launch within a day, 172800 is the example of `script/Deploy.s.js`), the Safe threshold and owners, and the name and symbol of EDM on L2 (default "EDMA Test Token (testnet, no value)" / `tEDM`; `L2EDM` is immutable) | the launch steps refuse to run without the delay; the test steps of section 13 ran without a container, the contract tests and a rehearsal of the new steps have still to be run (they need Docker) |
| Q5 | **EDMA UI image** `edma-explorer:local` is built on this Mac, so it cannot be pinned by a registry digest; push it to a registry (GHCR) and pin, or accept the local image? Blockscout stays 9.0.2 (super-root game L2 block shown wrong, ops/explorer README §5) | pinning rule |
| Q6 | **Alerts**: macOS notifications from the health agent only, or also a webhook (profile `alerts`, the owner creates the destination, plan H13)? | nobody sees a notification when away from the Mac |
| Q7 | **Public status host** `status-testnet.edmascan.com`: publish `/status.json` (heads, lags, ok/fail; no balances) or not? | optional |
| Q8 | **Docker Desktop restart and SSD unplug tests** were not run: they would stop the other 29 containers on this Mac. Allow a maintenance window to run them on the throw-away installation? | the recovery paths for these two events are documented but not exercised |
| Q9 | **WebSocket clients and Cloudflare**: Cloudflare closes idle WebSockets (≈ 100 s on the free plan); the marketplace app must ping or reconnect | client behaviour |
| Q10 | **Plan 5.2 correction**: `OP_BATCHER_SUB_SAFETY_MARGIN=300` makes op-batcher v1.19.0 refuse to start ("channel timeout is less than the safety margin: 50 < 300": the channel timeout is 50 L1 blocks since Granite). The Mac host uses 10. Update the plan? | found in this proof |
| Q11 | **Funding**: proposer 1.5 ETH (0.026 ETH/day at 1 gwei), batcher 0.5 ETH (section 3.1); who tops up, at which threshold (health fails below 0.2 / 0.1 ETH)? | keeps the safe head moving |
| Q12 | **The proposer is the running cost** (≈ 0.77 Sepolia ETH a month at one game an hour and op-proposer's 1 gwei minimum tip). `EDMA_PROPOSAL_INTERVAL=14400s` (a game every 4 hours) would cut it to a quarter; a withdrawal then waits up to 4 hours more before its 7 days. A lower minimum tip of the transaction manager was not looked up in the pinned image | with about 8 ETH the testnet runs for months, not years, at the default |
| Q13 | **Signing on L2**: with no Safe application for chain 7410 the owners approve by `approveHash` from their wallets (section 3.1). Try it once with the hardware wallets on the first batch (the hand-over), before anything urgent needs it | not exercised with hardware wallets |
