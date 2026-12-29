# EDMA public testnet on the owner's MacBook — runbook

The public testnet (**L2 chain id 7410, settling to Sepolia**) runs from a Mac of the owner (Apple
Silicon, 16 GB RAM or more) in Docker Desktop, Docker memory **12 GB**, Docker starting at login.
Which Mac is not decided: section 2 covers both the Mac this was proved on (a MacBook Pro M1, 16 GB,
Docker's disk image on an external SSD, "Vio HDD") and another one. Traffic
is very low: the testnet shows the system works and lets a marketplace application send live test
transactions. The public reaches it through a **Cloudflare Tunnel** on `edmascan.com`:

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
| `bin/deps-volume.sh` | the contracts' installed dependencies: check the versions, take them to another Mac |
| `bin/secrets-init.sh`, `bin/owner-keygen.sh` | the secrets layout; a key straight into its file (owner only) |
| `bin/launch-step.sh`, `bin/launch-cost.sh` | the launch steps in mode `sepolia`; the cost guard and spend watchdog |
| `bin/health.sh`, `bin/status.sh`, `bin/l1-requests.sh` | health line + exit code; the overview; the L1 request count |
| `bin/launchagent.sh`, `bin/autostart.sh` | LaunchAgents (print by default, `--install` by the owner); what runs at login |
| `bin/backup.sh`, `bin/restore.sh`, `bin/recover-from-l1.sh` | state backup (never keys), restore, rebuild of the chain from L1 |
| `bin/explorer-config.sh`, `bin/render-config.sh` | generated, non-secret configuration in `EDMA_HOME/state` |
| `test/validate.sh` | static checks + functional guard tests + 84 mutations, no Docker |
| `test/launch-rehearsal.sh` | the launch path of section 6 with throw-away everything on a local L1 (section 13) |

Edits outside this directory (all small, all for mode `sepolia`): `testnet/scripts/lib.sh` (its
`compose()` hands over to `bin/compose.sh`), `01-l1-up.sh` (mode `sepolia`: start the proxy, check
the chain id, show balances, fund nothing), `03-apply.sh` (the L1 chain config in that mode),
`04-up.sh` (no fork override in that mode), `down.sh` (refuses mode `sepolia`: a live chain is
never stopped or wiped from there).

## 2. Prerequisites

**On either Mac** the testnet runs from its own clone (row 2). The Mac of the rehearsals has rows 1, 4
and 5 already, needs no line for row 3 while Docker's data stays on "Vio HDD", and must first get rid
of the **volumes of an earlier test** (below). **Another Mac** gets the kit from the public repository;
four things are not in it. In this order:

| # | what | how |
| --- | --- | --- |
| 1 | Docker Desktop (Settings → General, Resources) | **Memory 12 GB**, **disk usage limit ≥ 200 GB**, **Start at sign-in** on; Docker Compose ≥ 2.24.4 (`include`, `!override`). Disk image location: leave the default (internal disk), or a folder on an external APFS SSD |
| 2 | **the kit** | `git clone https://github.com/devedma/edma.git ~/edma-testnet-host`, then `git -C ~/edma-testnet-host checkout testnet/launch-sepolia` (after the merge into `main`: `checkout main`). `git -C ~/edma-testnet-host rev-parse HEAD` must print the commit you were told to launch, and `git -C ~/edma-testnet-host status --short` nothing. No account needed. All commands of this file run from there |
| 3 | where Docker's data is | internal disk: the line `EDMA_EXTERNAL_VOLUME=none` in `~/.edma-testnet/host.local.env` (after O1 of section 3). External SSD: `EDMA_EXTERNAL_VOLUME=/Volumes/<name>`. Without a line the kit expects the first Mac's "Vio HDD". The preflight and the health check measure the free space of that disk (≥ 50 GB); the autostart refuses when Docker's data folder is elsewhere |
| 4 | Docker volume `edma-contracts-work` (`node_modules`: compiles and deploys the contracts, runs keeper and relayer) | old Mac: `bin/deps-volume.sh pack ~/edma-deps.tgz`; copy the file (AirDrop, USB); new Mac: `bin/deps-volume.sh unpack ~/edma-deps.tgz`. Both print the SHA-256 of the file: **it must be the same**. Without the old Mac: `bin/deps-volume.sh install`. Both end with `check`: the OpenZeppelin, Hardhat and ethers versions the contracts were tested with. Interrupted? The half-filled volume is refused the next time: `docker volume rm edma-contracts-work` (only on the Mac where you were unpacking), then again |
| 5 | Docker image `edma-explorer:local` (the explorer's UI; its repository is private) | old Mac: `docker save edma-explorer:local -o ~/edma-explorer.tar`; copy; new Mac: `docker load -i ~/edma-explorer.tar`. Or build it from a clone of `edma-explorer`: `frontend/scripts/docker.sh build-image --tag edma-explorer:local` |

Made on the spot, nothing to copy: `edma-chain-exporter:local` (built by `bin/edma up`), all other
images (pulled by digest), the Solidity compiler (downloaded by Hardhat into the volume
`edma-hardhat-cache` at the first compile), the Docker network. **Do not copy** `~/.edma-testnet`
or test keys from another Mac: the keys are made on the Mac that runs the testnet (section 3).

**Volumes of an earlier test.** Docker volumes named `edma-testnet_…` are the chain, explorer and
keeper data of an earlier installation. Steps 02 and 04, `bin/restore.sh` and
`bin/recover-from-l1.sh` refuse while one exists that this installation did not make, and name it:
op-reth, SafeDB, the keeper or Blockscout would go on with the old chain. Only the Mac of the
rehearsals has them (made on 3 Dec 2026, a throw-away test chain). Look, then remove exactly the
names the step printed; **this deletes their data for good**, so never do it once the testnet is live:

```bash
docker volume ls -q | grep '^edma-testnet_'
docker volume rm edma-testnet_reth_data edma-testnet_safedb edma-testnet_db-data edma-testnet_backend-dets \
  edma-testnet_acme-state edma-testnet_keeper-state edma-testnet_prometheus-data edma-testnet_deployer_cache
```

- `bash`, `jq` (`/usr/bin/jq`), `curl`, `git` (Command Line Tools) — **nothing else runs on the
  host**: no Go, Node, Foundry or downloaded binary; never remove a quarantine attribute.
- `bash testnet/mac-host/bin/mac-preflight.sh` passes (it changes nothing and prints the exact
  command for anything the owner should change).

**Which tree runs.** The keeper and relayer mount `packages/contracts/script` of the checkout the
scripts are started from, and every service mounts its config from it. That is why the live testnet
has its own clone, at the launch commit: never run it from a tree agents edit, and do not `git pull`
there without a reason; the preflight warns about uncommitted changes.

## 3. What the owner does by hand (never an agent)

Agents never see a key, a provider URL with its key, or the tunnel token. They receive addresses.

| # | the owner | how | hands back |
| --- | --- | --- | --- |
| O1 | Create `EDMA_HOME` | `bash testnet/mac-host/bin/secrets-init.sh --templates` (0700 dir, generated `jwt.hex`, `explorer.env`, `grafana.env`; templates to fill) | — |
| O2 | **Generate the operational keys** on this Mac | `bash testnet/mac-host/bin/owner-keygen.sh sequencer` — and `batcher`, `proposer`, `relayer`, `keeper`. Each key goes straight into its 0600 file (made by `cast wallet new` in the pinned Foundry image, `--network none`); only the address is printed and appended to `roles.env`. The challenger key is not used by any running service: generate it elsewhere, keep it offline, put only its address in `roles.env` | the five addresses |
| O3 | The **accounts kept in wallets**: two deployers and the roles of 3.1 | new accounts in the owner's wallet app. The keys of the two deployers are typed (pasted) at a silent prompt when a step asks for them. The kit writes them to no file and no command line, but while a step runs they are in the environment of its containers, which Docker keeps in its own data until the container is removed (at the end of each command). So: **new accounts, used for nothing else, never again after the launch**; clear the clipboard after pasting (`pbcopy < /dev/null`). Keep both keys safe until 06 has read the hand-over back (until then the EDMA deployer is an admin on L2); then send what is left on them to your own wallet | their addresses |
| O4 | **Safes** (3.2): one on Sepolia before the launch, one on L2 between steps 04 and 05 | Sepolia: [app.safe.global](https://app.safe.global), network Sepolia. L2: `bin/launch-step.sh safe`, no app needed | the two Safe addresses |
| O5 | **L1 provider account** (plan D11/H3): Sepolia execution RPC **and** beacon API, with `eth_estimateGas` above 60 M gas (testnet README 6.9) and `/eth/v1/beacon/blobs` | write `EDMA_HOME/l1.env` from `secrets.example/l1.env.example` (path-style URLs, key in the path; `chmod 600`) | provider name, plan limits |
| O6 | **Cloudflare** — `tunnel.token` is needed from **step 01** on (nothing starts without it; to begin before the tunnel exists: `EDMA_TUNNEL=off` in `host.local.env`, removed later): account, move `edmascan.com`'s DNS to Cloudflare (bought 3 Dec 2026; DNS not yet there), create a Zero Trust **tunnel** (Networks → Tunnels → Create, connector "Docker"), add the public hostnames of section 9 | put the token (the long string after `--token`) alone in `EDMA_HOME/tunnel.token`, `chmod 600` | tunnel name, the hostnames |
| O7 | **Sepolia ETH**: 7.5 ETH as in 3.3 | from the owner's funded wallet to the addresses of `roles.env` | funding tx hashes |
| O8 | **Sign**: the hand-over (step 06), later attestor admissions (H16) and USDvf participants (D-30) | L2 transactions from the owners' wallets, printed by `bin/launch-step.sh 06` / `sheet` (3.4) | executed tx hashes |
| O9 | System settings: power (section 7), LaunchAgents (`bin/launchagent.sh --install`), Time Machine exclusion | the commands the preflight and `bin/launchagent.sh` print | — |

### 3.1 Which address goes where (`roles.env`)

`bin/launch-step.sh roles` checks the file against Sepolia before anything is deployed: nothing
missing or zero, the working keys all different, no Safe of Sepolia in a role used on L2, the right
L2 ProxyAdmin owner, and each of the five key files really the key of its address (computed in a
container without network). **Most of these addresses are written into contracts and cannot be
corrected later.** What no script can check: that an address is one *you* hold the key of. Before 02
send a small amount to each wallet account and see it arrive in that wallet.

| line in `roles.env` | what to put there | what it can do |
| --- | --- | --- |
| `SEQUENCER_`, `BATCHER_`, `PROPOSER_`, `RELAYER_`, `KEEPER_ADDRESS` | written by `owner-keygen.sh` (O2) | run the chain; their keys are on this Mac |
| `CHALLENGER_ADDRESS` | a wallet account, kept offline | nothing at launch: the game type in use (5) has no challenger. Asked for by op-deployer, for a later game type |
| `L1_DEPLOYER_ADDRESS` | a new wallet account, only for this | pays steps 02 and 03; no power afterwards |
| `EDMA_DEPLOYER_ADDRESS` | another new wallet account | pays `safe` and 05. **Admin of the EDMA contracts until step 06 is complete** (at least 2 days): keep its key as carefully as an owner's |
| `L1_PROXY_ADMIN_OWNER_`, `SYSTEM_CONFIG_OWNER_`, `L1_GUARDIAN_ADDRESS` | the **Safe on Sepolia** (the same one three times is accepted) | upgrades the L1 contracts, changes chain settings, pauses withdrawals; the first also owns the test EDM and its 500 M supply |
| `L2_PROXY_ADMIN_OWNER_ADDRESS` | that Safe's *aliased* address: `roles` prints it when the line is missing | upgrades the system contracts on L2 |
| `SAFE_OWNER_1_`, `_2_`, `_3_ADDRESS` | three wallet accounts, best on different devices | together (2 of 3) the admin Safe on L2 |
| `EDMA_ADMIN_SAFE_ADDRESS` | added after `safe --send` has printed it | final admin of the EDMA contracts |
| `EDMA_GUARDIAN_ADDRESS` | a wallet account at hand | pauses the EDMA contracts, nothing else |
| `EDMA_OPERATOR_`, `EDMA_REDEEMER_ADDRESS` | two different wallet accounts, not the deployer | issue and redeem test USDvf |
| `FEE_RECIPIENT_`, `EDMA_TREASURY_ADDRESS` | wallet accounts (**not** the Sepolia Safe: it does not exist on L2) | receive L2 fees; receive EDMA fees |

**The proposer key can lie about withdrawals.** It is a hot key, a file on this Mac. The game type in
use (5) accepts what this key proposes: there is no challenger and nobody disputes a false state root.
What protects the ETH and tokens held by the bridge is time and people: a withdrawal proved with such
a root waits 7 days in the portal. **The guardian Safe must BLACKLIST the false game within 3.5 days**
of its creation (`AnchorStateRegistry.blacklistDisputeGame`): step by step in
[`ops/runbooks/emergency-wrong-output-proposal.md`](../../ops/runbooks/emergency-wrong-output-proposal.md).
A pause alone is not enough: it holds only for a time and does not remove the game. Nothing
in this kit compares the proposed roots with those of the chain yet, so nobody would be told. That is
acceptable for a testnet without value; **the comparison, with an alert, must exist before anything of
value depends on this bridge**.

### 3.2 The two Safes

- **On Sepolia, before step 02.** In the Safe app choose the network Sepolia, *Create account*, the three
  owner accounts, 2 signatures. They must be exactly `SAFE_OWNER_1..3` of `roles.env`, with no module
  and no guard: `roles`, 02 and 03 print the owners and refuse anything else (also for a separate
  guardian Safe). Accepted are the Safe versions 1.3.0, 1.4.1 and 1.5.0. It costs a normal transaction from one owner's account. Without a
  Safe, `EDMA_LAUNCH_ALLOW_EOA_OWNERS=1` accepts a plain account: whoever has that one key can then
  replace every L1 contract and take all the bridge holds, and if it is lost nothing can be repaired.
- **On L2, between 04 and 05.** The Safe app does not list chain 7410 and adding the RPC to it is not
  enough: it needs a transaction service of Safe for each chain
  ([Safe docs](https://docs.safe.global/core-api/safe-installation-overview)). So
  `bin/launch-step.sh safe` creates the Safe (contracts version 1.3.0, already in the genesis) from
  `SAFE_OWNER_1..3`, paid by the EDMA deployer, who gets no right in it. **Compare the printed owners
  with the wallets**, then add the printed `EDMA_ADMIN_SAFE_ADDRESS=` line to `roles.env`.

### 3.3 Sepolia ETH (the owner holds about 8)

| to | ETH | for |
| --- | ---: | --- |
| `L1_DEPLOYER` | 4.0 | steps 02, 03: ≈ 0.4 expected at 1 gwei; the watchdog stops at 2.0; the rest is reserve and can be sent back |
| `BATCHER` | 1.0 | posts the L2 blocks |
| `PROPOSER` | 1.0 | one game an hour, ≈ 0.026 a day at 1 gwei |
| `RELAYER` | 0.5 | proves and finalizes L2→L1 messages |
| `KEEPER` | 0.5 | revocations; alarm below 0.4 |
| `EDMA_DEPLOYER` | 0.5 | test EDM, burn ledger, PoVMirror on L1, and 0.25 of it goes to L2 as gas money (from there 0.01 to each Safe owner, 0.02 operator, 0.05 keeper, 0.02 EDMA guardian, 0.01 redeemer: 0.13 in all) |
| **sum** | **7.5** | leaves ≈ 0.5: keep it on an owner account, for creating and using the Safe on Sepolia |

Nobody else needs funding on L2 for the launch. The sequencer and challenger need nothing.

### 3.4 How the owners sign on L2

Add the network to the wallets: chain id 7410, currency ETH, RPC `https://rpc-testnet.edmascan.com`
(or `http://127.0.0.1:29545` on this Mac). `06` and `sheet` print numbered transactions, each with
*from*, *to*, *value 0* and *data*. The owner named under *from* sends exactly that from their
wallet: *Send*, to the address, amount 0, and the data in the **hex data** field (MetaMask:
Settings → Advanced → Show hex data). The sheet also names, for every call inside, the contract, the
function and its arguments: read them, and do not sign one marked `NOT KNOWN`. (The dry run just before the sheet says "undecoded": normal.) The first owners send `approveHash`, the last one
`execTransaction`. No signature and no key comes back to this Mac. The same transactions have
already succeeded on a fork of the live chain when they are printed. After any other transaction of
the Safe the sheet is out of date (the nonce moved): print it again.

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

Docker Desktop has 12 GB; the other containers on this Mac (devnet `ops-bedrock-*`, Blockscout,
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
leaves ≥ 5.4 GiB of the 12 GiB to other containers (`validate.sh` checks both). Measured: the
testnet used ≈ 2.3 GiB at its peaks; **the whole Docker VM peaked at 8.0 GiB** (all 29 other
containers, the rehearsal's local L1 standing in for Sepolia — 0.7 GiB, not needed at launch —
and a Hardhat compile of step 05). The local devnet did not have to be stopped. A verification
session adds up to 3 GiB: stop other heavy containers first. op-reth's memory grows slowly with
the chain (archive; mmap'd database pages count against the limit and are reclaimable).

## 6. Launch, step by step

All commands from `~/edma-testnet-host`, the host's own clone. `bin/` = `testnet/mac-host/bin/`.

1. **Preflight and secrets.** `bin/secrets-init.sh --templates`, the owner's files (section 3),
   `bin/mac-preflight.sh` → `PREFLIGHT OK`.
2. **Clocks: nothing to do.** Decided on 29 Dec 2026 (D5): the standard clocks, 7 days per L2→L1
   message. `config/host.env` sets `EDMA_STANDARD_CLOCKS=1`; step 02 refuses anything else on
   Sepolia and reads the clocks back from the deployed contracts (604,800 s and 302,400 s).
   On the real Sepolia every sending step lists the `EDMA_LAUNCH_*` settings that differ from
   `config/host.env` and asks for a typed `yes`. An admin delay under 2 days or a Safe with one
   signature is refused (`EDMA_ACCEPT_WEAK_ADMIN=1` overrides it: one key, or no time to react to a
   stolen one, then decides everything on L2; not for this launch).
   **Permanent**, below, marks what the step fixes: no later step can correct it. An owner can still
   hand its own role on; a wrong owner address cannot be repaired by anybody.
3. `bin/launch-step.sh 01` (needs `tunnel.token`, O6) — starts the L1 proxy (and the project network), checks chain id
   11155111, prints the balances. Then `bin/l1-requests.sh --window 300` shows the first requests.
   `bin/launch-step.sh roles` — every address of `roles.env` checked (3.1); 02 and 03 repeat it.
   Every later step refuses without the record of 01 (`run/l1.env`).
4. `bin/launch-cost.sh` — today's fees, the estimated op-deployer cost, the deployer balance and the
   provider's estimate cap (section 11). `LAUNCH COST OK` is required.
5. `bin/launch-step.sh 02` — **permanent: the clocks, the L1 owner and guardian.** op-deployer `bootstrap superchain` + `bootstrap implementations`. Type
   the deployer key at the silent prompt. The guard runs first; the **spend watchdog** stops
   op-deployer if the deployer spends more than `EDMA_LAUNCH_MAX_ETH` (default 2.0); the step
   resumes when run again (CREATE2). It refuses once 03 has deployed the chain, finished or not.
6. `bin/launch-step.sh 03` — **permanent: chain id, proposer, all L1 and L2 owners, the
   fee recipient.** `apply`, genesis, `rollup.json` (watched the same way). Run it soon after 02. It ends by
   reading clocks, owners and keys back from the deployed proxies; with one ✗ do not go on (04 refuses too).
   Cut off in the middle, run it again. If `deployer/state.json` names the chain already, op-deployer
   finishes without another L1 transaction. If it was cut off in the moment between the mined
   transaction and that record, a second set of contracts is deployed (55.0 M gas with Sepolia's gas
   schedule, testnet README 8.0; 9.0 M on the local L1) and the first stays unused.
   `rollup.json` without a `state.json` that names the chain is refused: put `run/deployer/state.json`
   of the latest backup back.

   **03 ends with a wrong role** (an ✗ in the read-back): nothing can correct it, start over. Nothing of
   value is on the chain yet; 02 and 03 are paid again. In this order (or, instead of the second and
   third command, a new `EDMA_HOME` with the owner's files):

   ```bash
   testnet/mac-host/bin/compose.sh down
   mv ~/.edma-testnet/run ~/.edma-testnet/run.wrong && mkdir -m 700 ~/.edma-testnet/run
   mv ~/.edma-testnet/state/launch-spend.json ~/.edma-testnet/state/launch-spend.wrong.json
   docker volume ls -q | grep '^edma-testnet_'     # then docker volume rm <these names>: section 2
   ```

   Correct `roles.env` and begin again with step 01.

   **If the terminal was closed or the Mac slept during 02 or 03**, op-deployer may still be working,
   and nobody watches the spend: `docker ps --filter label=edma.op-deployer`. Listed: `docker stop <id>`
   (or wait until it is gone). Not listed: run the same step again. The steps refuse while one runs.
7. `bin/launch-step.sh 04` — op-reth, op-node, batcher, proposer; waits for the first unsafe, safe
   and finalized blocks and the first dispute game (on Sepolia: safe ≈ one channel, up to 30 min;
   finalized ≈ 15 min later; the first game up to about 2 h). It may be interrupted and run again.
8. `bin/edma up` — adds the RPC edge, monitoring and (with `tunnel.token`) cloudflared; then
   `bin/edma health`.
9. **EDMA layer.** The deployer key typed here is `EDMA_DEPLOYER`'s, not the one of 02 and 03.

   | command | what it does | who acts |
   | --- | --- | --- |
   | `bin/launch-step.sh safe` | dry run on forks of the live chains, nothing sent | — |
   | `bin/launch-step.sh safe --send` | **permanent: the Safe's three owners at its creation.** Deposits 0.25 ETH to L2 (a few minutes; an interrupted run sends the same signed deposit again, never a second one), creates the admin Safe | key typed; then the owner adds `EDMA_ADMIN_SAFE_ADDRESS` |
   | `bin/launch-step.sh 05` | checks the Safe, dry run of the whole deployment | — |
   | `bin/launch-step.sh 05 --send` | **permanent: name and symbol of EDM on L2; the admin delay (a later change waits for it too).** Test EDM and burn ledger on L1, `L2EDM`, the EDMA contracts (USDvf **closed**), `PoVMirror` | key typed |
   | `bin/launch-step.sh 06` | writes the hand-over batch, checks it, proves it on a fork, prints what to sign and from when | first owner: any time; last owner: **2 days after 05** (`EDMA_LAUNCH_ADMIN_DELAY`) |
   | `bin/launch-step.sh 06` again | reads everything back, records `run/edma/handover.json` | — |

   05 takes about 15 min for the dry run and again for `--send` (each compiles the contracts twice).
   `--send` refuses without a dry run of exactly the same code, addresses and settings. Every command
   can be run again: it finds what exists. The one exception is a failure in the middle of the main
   deployment of 05: its contracts are then deployed anew and the first ones stay unused.
   The EDM of this testnet is a **test token without value** (`tEDM`): the behaviour of the live EDM,
   a name that says so, supply with the Safe on Sepolia. Its presale lock is on at first, as on
   the live token. Never step 07 here: it needs throw-away keys and waits 7 days per message.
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
| **Power loss** | the battery takes over (hours); `caffeinate -s` only holds on AC, so idle sleep can start on battery — the keep-awake agent's `-i` still prevents idle sleep. When the battery dies: hard power-off. op-reth writes every block (`--engine.persistence-threshold=0`: with the default, a SIGKILL lost the newest 54 s of unsafe blocks, section 13); Postgres is crash-safe | at login the autostart waits for the SSD (if any) and Docker and starts the stack; the keeper waits up to 10 min for its own stale lock (10 × its poll interval); `bin/edma health`. MacBooks have no "restart after power failure" setting |
| **Network loss** | the sequencer keeps making unsafe blocks for a while; without L1 it cannot advance its L1 origin: after the drift limit (`max_sequencer_drift` 600 s in `rollup.json`; since Fjord the protocol uses a fixed 1,800 s) it makes empty blocks only; nothing reaches L1; the tunnel is down (public sees nothing) | automatic when the network returns: the batcher posts the backlog, the tunnel reconnects |
| **External SSD unplugged** while running (only with an external volume) | Docker's disk image disappears: containers fail with I/O errors, Docker Desktop may hang; risk of damage to the disk image | re-plug, quit Docker Desktop, start it again, `bin/edma health`. If op-reth's data is damaged: section 12 "Recovery". Never unplug while Docker runs |
| **SSD missing at login** (idem) | Docker Desktop may start without its disk image | the autostart refuses (exit 4: data folder not on the volume; exit 5: chain volume missing) rather than start an **empty, second chain** |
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
| op-proposer v1.17.1 | `--poll-interval` | 12s | 300s | was 60s in the measurement: ≈ 11,500 calls a day fewer |
| | `--proposal-interval` | 0s | 3600s | one game an hour |
| | `--num-confirmations` | 10 | 4 | |
| keeper | `EDMA_KEEPER_POLL_SECONDS` | 6 | 60 | was 30 in the measurement: ≈ 12,800 fewer (a revocation takes 7 days anyway); 120 saves another ≈ 6,400; the alert `KeeperDown` needs < 300 |
| chain exporter | `EDMA_EXPORTER_POLL_SECONDS` | 15 | 60 | 300 would cut its 30,000/day to ≈ 6,000 |
| relayer | `EDMA_RELAY_INTERVAL_SECONDS` | — | 3600 | |
| Blockscout | its L1 indexers (deposits, withdrawals, batches, games) | | | the largest consumer; not tuned here (open question Q1); stopping the explorer saves ≈ 40 % |

**What else would lower the count** (estimated from the table above, not measured again):

| change | saves a day | price of it |
| --- | ---: | --- |
| `bin/edma disable explorer` | ≈ 103,000 (40 %) | no explorer; it catches up when enabled again |
| `EDMA_EXPORTER_POLL_SECONDS=300` | ≈ 24,000 | chain metrics and their alerts up to 5 min late |
| `EDMA_BATCHER_POLL_INTERVAL=30s` | ≈ 10,000 | none on a quiet chain |
| `EDMA_KEEPER_POLL_SECONDS=120` | ≈ 6,400 | a dead keeper's lock is taken over after 20 min, not 10 |

op-node's calls follow the L1 blocks and cannot be saved without delaying deposits.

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
- **Watchdog** (`launch-step.sh 02|03`): every 15 s compares the deployer's spend since the
  launch's start (the balance the cost guard read before the first watched step, or since money was
  added) with `EDMA_LAUNCH_MAX_ETH`; above it twice in a row, it stops the op-deployer container and records `state/launch-spend.stopped`. It says "stopped" only when it did
  stop one, else `NOT STOPPED`, and keeps trying. Between two readings op-deployer can still spend: the
  ceiling is not exact. Run the step again after deciding (raise the ceiling or wait).

## 12. Backup, restore, recovery, moving to a server

**Backup** (`bin/backup.sh [--with-blockscout-db]`, weekly and after every launch step): the
op-deployer workdir (`intent.toml`, `state.json`), `superchain.json`, `implementations.json`,
`genesis.json`, `rollup.json`, `l1.json`, `deploy-config.json`, `proposer.env` (factory address),
the EDMA address files, Safe batch files and ABIs (the signing sheet decodes with them), `roles.env` (addresses), the keeper's state, commit
and pins, a MANIFEST with SHA-256. Never keys: a file that looks like one refuses the backup.
Not backed up: the chain database (re-derived from L1), SafeDB (must never be restored from a
snapshot), keys (the owner keeps them: password manager or offline copy of the key files).
Copy each backup off the Mac.

**Restore** (`bin/restore.sh <backup>`): checks the MANIFEST, copies into an empty `run/`, refuses
to mix with another chain's genesis, or to start beside Docker volumes of this project that are here
already (section 2, "Volumes of an earlier test"). Only when you know that they are this chain's —
`EDMA_HOME` was lost but Docker's data was not, or you copied them — `EDMA_KEEP_VOLUMES=1`, typed before that one command. It never belongs in
`host.local.env`: there it would switch the check off for every later restore.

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
stopped, and restore with `EDMA_KEEP_VOLUMES=1`. Batcher and sequencer keys can be rotated instead of copied (SystemConfig owner Safe:
`setBatcherHash`, `setUnsafeBlockSigner`); the proposer is fixed in the permissioned game
implementation, so its key moves.

## 13. Tests and the end-to-end proof (3 Dec 2026)

```bash
bash testnet/mac-host/test/validate.sh   # no Docker: static + functional guard tests + 84 mutations
bash testnet/test/validate.sh            # the rehearsal's checks (38 mutations), unchanged by mode sepolia
bash testnet/mac-host/test/launch-rehearsal.sh /new/empty/dir   # section 6 on a local L1, ~1.2 GB; then the same with --down
bash ops/test.sh                         # ops/monitoring and ops/rpc
```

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

**Launch path without `keys.env` (29 Dec 2026, `test/launch-rehearsal.sh`, one run from start to end,
about half an hour).** Local anvil L1 (chain 7409), throw-away keys typed at the prompt as the owner will:

| step | result |
| --- | --- |
| `roles.env` | made from the real template: zeros of the used lines replaced, optional lines left commented |
| L1 owner and guardian | a real 2-of-3 Safe 1.3.0 on the local L1, its aliased address as L2 ProxyAdmin owner. Refused before: plain accounts, a Safe with another owner, one with 1 signature, a missing alias |
| 01–04, `roles` | passed; clocks, owners and keys read back through the deployed proxies at the end of 03 and before 04; 04 run twice |
| 02 on an old volume | refused, the volume named |
| 02 with a ceiling it crosses | the watchdog stopped op-deployer; the next run resumed |
| 03 killed just after its transaction was mined | run again: the unfinished state set aside, a second set deployed |
| that run killed after `state.json` named the chain | 02 refused; 03 run again finished with no further L1 transaction, and once more after its success |
| `bin/edma up op-reth op-node` between 03 and 04 | 04 went on with those volumes |
| refusals | no dry run, a setting changed after the dry run, a key of another account, no `EDMA_ADMIN_SAFE_ADDRESS`: each stopped before sending |
| `safe`, 05 | dry run, then `--send`; 12 contracts, ledger 12 checks, USDvf closed. Repeated dry run and `--send` of 05 deployed nothing twice |
| 06 | two of three owners signed with plain L2 transactions; the Safe is admin and the deployer holds no admin role |
| the L1 Safe acts | two owners blacklisted a dispute game; a message of the Safe through the portal was obeyed by the L2 ProxyAdmin |

Different from Sepolia: no real provider, fees or L1 finality; the L1 Safe was made and used by a script, not in the Safe app; the
admin delay was 120 s, not 2 days; the cost guard had limits relaxed for anvil, and the typed `yes` for changed settings was tested
only in `validate.sh`. Step 07 was not run: it needs `keys.env`.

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
| Q1 | **Which L1 provider and plan?** | Recommendation without a budget: 14.1. The owner opens the account (if any) and writes `l1.env` |
| Q2 | **D5: withdrawal clocks** | **Decided on 29 Dec 2026: standard clocks**, 7 days per L2→L1 message. In `config/host.env`; section 6, step 2 |
| Q3 | **Lid and sleep**: keep the lid open (recommended), clamshell, or `pmset disablesleep 1`? Apply `sudo pmset -c disksleep 0` (the preflight warns: it is 10 min now) | the chain stops whenever the Mac sleeps; > 11.5 h stopped loses the last unposted channel (section 8) |
| Q4 | **The EDMA deployment on Sepolia (steps 05/06)** | **Solved**: section 6, step 9. Open for the owner: the admin delay (2 days proposed, `EDMA_LAUNCH_ADMIN_DELAY`; it also applies to every later change of the admin) and the name of EDM on L2 (`EDMA_LAUNCH_L2_EDM_NAME`), both fixed by step 05 |
| Q5 | **EDMA UI image** `edma-explorer:local` is built on this Mac, so it cannot be pinned by a registry digest; push it to a registry (GHCR) and pin, or accept the local image? Blockscout stays 9.0.2 (super-root game L2 block shown wrong, ops/explorer README §5) | pinning rule |
| Q6 | **Alerts**: macOS notifications from the health agent only, or also a webhook (profile `alerts`, the owner creates the destination, plan H13)? | nobody sees a notification when away from the Mac |
| Q7 | **Public status host** `status-testnet.edmascan.com`: publish `/status.json` (heads, lags, ok/fail; no balances) or not? | optional |
| Q8 | **Docker Desktop restart and SSD unplug tests** were not run: they would stop the other 29 containers on this Mac. Allow a maintenance window to run them on the throw-away installation? | the recovery paths for these two events are documented but not exercised |
| Q9 | **WebSocket clients and Cloudflare**: Cloudflare closes idle WebSockets (≈ 100 s on the free plan); the marketplace app must ping or reconnect | client behaviour |
| Q10 | **Plan 5.2 correction**: `OP_BATCHER_SUB_SAFETY_MARGIN=300` makes op-batcher v1.19.0 refuse to start ("channel timeout is less than the safety margin: 50 < 300": the channel timeout is 50 L1 blocks since Granite). The Mac host uses 10. Update the plan? | found in this proof |
| Q11 | **Funding**: proposer ≥ 1 ETH (0.026 ETH/day at 1 gwei), batcher 1 ETH; who tops up, at which threshold (health fails below 0.2 / 0.1 ETH)? | keeps the safe head moving |

### 14.1 L1 providers for Sepolia (public documentation and read-only probes, 29 Dec 2026)

Needed: execution RPC and beacon API with `/eth/v1/beacon/blobs`; `eth_estimateGas` above 60 M gas
**for steps 02 and 03 only**; `eth_getLogs` over 5,000 blocks (exporter) and 250 (explorer);
`eth_getBlockReceipts` (op-node); ≈ 160,000–240,000 calls a day; the key in the path. `l1.env` takes
the two URLs separately, so **execution and beacon can come from two providers**.

| provider | estimate > 60 M | logs / receipts | beacon with `blobs` | free allowance | this load, paid |
| --- | --- | --- | --- | --- | --- |
| [PublicNode](https://www.publicnode.com/), no account | **no** (probe: capped at 50 M, 6 of 6) | yes / yes (probe) | **yes** (probe: 200) | limits not published, shared, no guarantee | — |
| ethpandaops, no account (`rpc.sepolia.ethpandaops.io`) | yes (probe) | yes / yes (probe) | not found | limits not found; run for test networks, no guarantee | — |
| Tenderly public gateway, no account | yes (probe) | 1,400 blocks / yes (probe) | none found | not published; [the free plan has no node RPC](https://docs.tenderly.co/node/pricing) | not compared |
| [Alchemy](https://www.alchemy.com/pricing) | yes ([550 M, test networks included](https://www.alchemy.com/docs/reference/gas-limits-for-eth_call-and-eth_estimategas.md)) | free plan: [10 blocks](https://www.alchemy.com/docs/reference/eth-getlogs) / yes | [Sepolia beacon URL](https://www.alchemy.com/rpc/ethereum-sepolia-beacon.md); `blobs` not confirmed | 30 M units a month ≈ 6 days of this load | ≈ $80–90 a month |
| [Infura](https://docs.infura.io/get-started/pricing.md) | [10 × the block limit](https://docs.infura.io/reference/ethereum/json-rpc-methods/eth_estimategas.md); Sepolia not stated | yes / yes, [1,000 credits each](https://docs.infura.io/get-started/pricing/credit-cost.md) | none mentioned | 3 M credits a day ≈ 2 hours of this load | not compared |
| [dRPC](https://drpc.org/docs/pricing/compute-units) | **no** (probe, public endpoint; paid not confirmed) | free: 100 blocks / yes | listed for Sepolia by [Arbitrum](https://docs.arbitrum.io/run-arbitrum-node/l1-ethereum-beacon-chain-rpc-providers); not confirmed | 50 M units a month ([docs](https://drpc.org/docs/pricing/requests); an older post says 210 M) ≈ 10 days | **≈ $45 a month** ($6 per million calls) |
| [Chainstack](https://chainstack.com/pricing/) | not confirmed | free: [100 blocks](https://docs.chainstack.com/docs/limits.md) / not confirmed | [documented](https://docs.chainstack.com/reference/getblobsbyblockid) | 3 M calls a month ≈ 12 days | from $49 a month |

**Recommendation: $0, by phase.**

1. **Beacon, always**: `https://ethereum-sepolia-beacon-api.publicnode.com`. It is read only when
   op-node starts (calldata batches).
2. **Execution for steps 01–03**: an endpoint that estimates above 60 M: a free Alchemy key
   (documented, own allowance, ample for one day) or, without an account,
   `https://rpc.sepolia.ethpandaops.io`. `bin/launch-cost.sh` tests it before any ETH is spent.
3. **Execution from step 04 on**: `https://ethereum-sepolia-rpc.publicnode.com`. Change the line in
   `l1.env`, then `bin/compose.sh up -d --force-recreate l1`.

What could not be confirmed: whether PublicNode tolerates ≈ 2–3 calls a second for months. It may
throttle or stop at any time; the L2 then keeps running for a while but reaches L1 again only when
the URL is changed (≈ 11.5 h at most, section 8). Watch `bin/l1-requests.sh` in the first days. If
it does not hold: first `bin/edma disable explorer`, then dRPC or Alchemy pay-as-you-go. A free
**keyed** plan does not carry the full load at any provider in the table.
