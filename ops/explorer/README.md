# EDMA L2 explorer — public testnet stack (chain 7410)

Blockscout (OP Stack build) indexing the L2 and the rollup's L1 side, the EDMA explorer front end as
a static container, and a TLS reverse proxy:

```
internet ──► proxy (nginx, TLS/ACME, rate limits) ──┬── /api/…, /socket/ ──► backend (Blockscout optimism) ──► Postgres, Redis
                                                     └── /…               ──► explorer (EDMA UI, nginx, static)
backend ──► L2 replica op-reth (HTTP+WS, debug+trace)      backend ──► L1 RPC (SystemConfig, portal, inbox, games)
```

Everything here was proved locally against the testnet rehearsal chain (`testnet/`, op-contracts
v9, chain 7410 on a local L1 7409) on 1–2 Dec 2026 — section 5. Nothing is public yet: every
host name, address and secret below is a placeholder (section 3).

| file | what |
| --- | --- |
| `compose.yaml` | the stack; Compose project `edma-ops-explorer`, containers `edma-explorer-*`, volumes `edma-ops-explorer_*` |
| `.env.example` | every variable; copy to `.env` (git-ignored, 0600): secrets, RPC URLs, L1 addresses, host names |
| `envs/blockscout.env` | fixed backend settings: OP indexers, pool sizes, **API rate limits on** |
| `envs/smart-contract-verifier.env`, `envs/stats.env`, `envs/blockscout-frontend.env` | optional services |
| `nginx/nginx.conf` | production edge (TLS + ACME, same style as `ops/rpc/nginx`); `nginx/nginx.local.conf` the rehearsal's plain-HTTP edge; `nginx/edma/*` shared parts |
| `site.example/config.json` | the EDMA UI's network configuration (copy to `site/`, git-ignored, with `site/deployments.json`) |
| `scripts/to-explorer-deployments.js` | rehearsal/testnet address files → the UI's `deployments.json` |
| `scripts/rehearsal-setup.sh` | writes `.env.rehearsal`, `site/config.json`, `site/deployments.json` from `testnet/.run` |
| `scripts/check-env-names.sh` | every Blockscout variable set here is read by the pinned image |
| `scripts/build-blockscout.sh` | builds the Blockscout optimism image from source at a release tag (see 6) |
| `verify/make-inputs.sh`, `verify/make-inputs.js`, `verify/submit.sh` | contract verification (section 7) |
| `scripts/devnet-setup.sh`, `compose.local-api.yaml` | a local verification session against the devnet (section 7): `.env.devnet`, backend API on 127.0.0.1:4190 |
| `test.sh` | all checks that need no chain (section 8) |

## 1. Run

Launch (on the VM, after section 3):

```bash
cd ops/explorer
docker compose -p edma-ops-explorer --env-file .env up -d          # backend db redis explorer proxy
docker compose -p edma-ops-explorer --env-file .env --profile verifier up -d smart-contract-verifier   # when verifying
docker compose -p edma-ops-explorer --env-file .env logs -f backend
docker compose -p edma-ops-explorer --env-file .env down           # keeps the index (volumes)
```

The backend must reach the L2 replica on the Docker network named in `CHAIN_NETWORK` (ops/rpc's
`edma-ops`); the network must exist before `up`. Indexing starts at L2 block 0 and at the
SystemConfig's `startBlock` on L1 (`L1_START_BLOCK`).

Local rehearsal (what section 5 ran):

```bash
bash testnet/scripts/run-all.sh                    # the rehearsal chain (about 20 min)
frontend=../edma-explorer/frontend; $frontend/scripts/docker.sh build-image --tag edma-explorer:local
bash ops/explorer/scripts/rehearsal-setup.sh       # .env.rehearsal + site/ from testnet/.run
docker compose -p edma-ops-explorer --env-file ops/explorer/.env.rehearsal -f ops/explorer/compose.yaml up -d
# → http://127.0.0.1:4180 (EDMA UI), http://127.0.0.1:4180/api/v2/stats (Blockscout)
EDMA_CONFIG=ops/explorer/site/config.json EDMA_DEPLOYMENTS=ops/explorer/site/deployments.json \
  BLOCKSCOUT_URL=http://host.docker.internal:4180 $frontend/scripts/docker.sh live-check --expect-bridge --expect-l1-links
docker compose -p edma-ops-explorer --env-file ops/explorer/.env.rehearsal -f ops/explorer/compose.yaml --profile verifier down --volumes
bash testnet/scripts/down.sh --wipe
```

The rehearsal stack joins the rehearsal's network (`edma-testnet-rehearsal_default`) and publishes
only `127.0.0.1:4180` (UI + API) and `127.0.0.1:4181` (Blockscout UI, profile). It does not touch
the devnet (Compose project `ops-bedrock`, Blockscout containers `backend`, `db`, `proxy`, …, ports
80/4000–4002/7432/7433, Vite on 3000).

## 2. Secrets

In `.env` only (git-ignored; `.env.example` has the commands to generate them):
`POSTGRES_PASSWORD` (hex, it is embedded in a URL), `SECRET_KEY_BASE` (64+ characters),
`RELEASE_COOKIE`, and `L1_RPC_URL` (carries the provider's API key). Compose refuses to start
without each of them (checked by `test.sh`). Postgres and Redis publish no port.

## 3. Launch checklist — the placeholders

| where | placeholder | the real value comes from |
| --- | --- | --- |
| `.env` | `POSTGRES_PASSWORD`, `SECRET_KEY_BASE`, `RELEASE_COOKIE` | generate on the VM |
| `.env` | `L1_RPC_URL`, `L1_BEACON_URL`, `L1_BLOBS_API_URL` | L1 provider account (D-items of the migration plan); blobs API of a Blockscout Sepolia instance **[U]** |
| `.env` | `L1_SYSTEM_CONFIG`, `L1_OPTIMISM_PORTAL`, `L1_DISPUTE_GAME_FACTORY` | `op-deployer inspect l1` / `state.json` of the launch |
| `.env` | `L1_START_BLOCK`, `L1_BATCH_INBOX`, `L1_BATCH_SUBMITTER` | `rollup.json`: `genesis.l1.number`, `batch_inbox_address`, `genesis.system_config.batcherAddr` |
| `.env` | `L2_RPC_HTTP_URL`, `L2_RPC_WS_URL`, `CHAIN_NETWORK` | the replica of `ops/rpc` (needs `debug,trace`, section 5 "needs elsewhere") |
| `.env` | `L2_HOLOCENE/ISTHMUS/JOVIAN_TIMESTAMP` | `rollup.json` (0 = from genesis) |
| `.env` | `EXPLORER_HOST`, `PUBLIC_RPC_URL`, `L1_EXPLORER_URL`, `BRIDGE_UI_URL`, `BLOCKSCOUT_UI_HOST` | D12/H11 (domain, DNS) |
| `.env` | `EXPLORER_IMAGE` | the pushed EDMA explorer image **by digest** |
| `.env` | `BLOCKSCOUT_IMAGE` | decision of section 6 (9.0.2 public, or a v12.1.0 build by digest) |
| `nginx/nginx.conf` | `explorer.edma-testnet.example` (2×), `ops@edma-testnet.example`, `accept_terms_of_service` (commented: the owner's acceptance of the CA's terms), the optional Blockscout UI server block | domain, contact, owner |
| `site/config.json` | `chainName`, `networkName`, `rpcUrl`, `l1ExplorerUrl` (`https://sepolia.etherscan.io`), `l1Name` | `site.example/config.json` is the shape |
| `site/deployments.json` | the EDMA contracts on 7410 | `scripts/to-explorer-deployments.js --addresses <addresses.json> --bridge <bridge-addresses.json> --l1 <l1.json> --out site/deployments.json` |

## 4. Services and sizing

| service | default? | why |
| --- | --- | --- |
| backend, db, redis | yes | the indexer + API; Redis holds the API rate-limit counters (`API_RATE_LIMIT_HAMMER_REDIS_URL`) |
| explorer, proxy | yes | the public site |
| smart-contract-verifier | profile `verifier` | needed only to verify sources. v1.11.x refuses to start without a compiler execution mode: upstream wants `docker` on a **dedicated** Docker host over SSH, `native` (in-process) is "local development only". Used here in `native` mode for EDMA's own verification sessions; always-on public verification = a separate host (LAUNCH decision) |
| stats (+ its database in the same Postgres) | profile `stats` | charts for Blockscout's own UI only; the EDMA UI reads `/api/v2/stats` of the backend. ~0.5 GB and a second scheduler for nothing the public sees by default |
| visualizer | profile `visualizer` | sol2uml diagrams in Blockscout's UI only |
| sig-provider | profile `sig-provider` | 4byte-style lookups of unknown selectors (outbound requests); the EDMA UI decodes EDMA's own ABIs |
| blockscout-frontend | profile `blockscout-ui` (pulls stats + visualizer) | a second UI on its own host; the newest public image is v2.3.5 (Oct 2025) |

Measured on the rehearsal (Apple Silicon, Docker Desktop 8 CPUs / 7.7 GB shared with the devnet and
other work; ~730 L2 blocks, 114 EDMA transactions, 122 batches, 48 games; 32 samples of
`docker stats` over 8 minutes after the first indexing):

| container | CPU avg / max | memory avg / max | limit set |
| --- | --- | --- | --- |
| backend (Blockscout 9.0.2) | 14 % / 25 % | 378 / 381 MiB | 1.5 GiB (rehearsal), 2 GiB (`.env.example`) |
| db (Postgres 17.12) | 4 % / 10 % | 174 / 267 MiB | 1 GiB / 2 GiB |
| redis | 0.4 % / 3 % | 8 / 9 MiB | 128 MiB |
| explorer (EDMA UI) | 0 % | 8 MiB | 64 MiB |
| proxy | 0.1 % / 2 % | 4 / 5 MiB | 128 MiB |
| smart-contract-verifier (amd64, emulated here) | 20 % / 101 % | 192 MiB avg; OOM-killed at the 1 GiB limit compiling PoVRegistry (viaIR) | 3 GiB (`VERIFIER_MEM_LIMIT`) |

Postgres volume after the trial: 88 MB. Initial indexing of the rehearsal's 700 blocks took under a
minute. Pool sizes: `POOL_SIZE=20`, `POOL_SIZE_API=10`, account/mud pools 1, catch-up concurrency 2;
Postgres `max_connections=100`, `shared_buffers` 512 MB (128 MB in the rehearsal). For the launch VM
(plan: 8 vCPU / 32 GB) the defaults of `.env.example` leave ample room; a 2-second chain grows the
database by roughly the figure above per few thousand blocks with little activity — watch the
`db-data` volume (the plan's 80 % disk alert).

## 5. The trial against the rehearsal chain (1 Dec 2026)

Backend image `ghcr.io/blockscout/blockscout-optimism:9.0.2@sha256:60fcde13…` (section 6), indexing
`op-reth` of the rehearsal over its Docker network and the anvil L1 for the rollup indexers.

- **Blocks/transactions:** all indexed (`finished_indexing_blocks: true`) within about a minute.
- **live-check** (`--expect-bridge --expect-l1-links`, config + deployments of `site/`): exit 0 —
  114 transactions (12 deployments), 183 logs of the 12 EDMA contracts, 84 distinct events and 62
  methods decoded; reads of 4 records, 1 device, fee terms of 1 order; bridging recognised
  (USDvf out to Ethereum ×1, USDvf back ×1, L2EDM deposit ×1, L2EDM permanent burn ×1, burn reported
  ×1); 4 L1 contracts (PoVMirror, L1EDSD, L1EDM, L1EDMBurnLedger) listed with links to the
  configured L1 explorer. The API's rate limit answered 429 twice during the full-history sweep
  (waited out: 10 s) — the limits are on.
- **UI through the proxy:** badge "Testnet rehearsal", "deployed on chain 7410", L1 addresses linked
  on Tokens/Contracts, a withdrawal transaction shows "Withdrawal to Ethereum · Relayed" with its L1
  transaction linked; no CSP violation in the browser console.
- **Rollup indexers on op-contracts v9** (`/api/v2/optimism/*`):
  - deposits: **working** — 4, with L1 block, L1 and L2 transaction hashes.
  - withdrawals: **working** — 7 (every message the relayer and keeper carried), all `Relayed` with
    the L1 transaction of the finalization; also on the transaction (`op_withdrawals`).
  - batches: **working** — 122, `in_calldata` (rehearsal batcher), L2 block ranges.
    BUT on each new batch the API's realtime broadcaster crashes once:
    `GenServer BlockScoutWeb.RealtimeEventHandler terminating ** (KeyError) key :internal_id not found in: %{number: 99, transactions_count: 6, l1_transaction_hashes: […]` (122 times). Only Blockscout's own UI live updates are affected (supervised, restarted).
  - dispute games: **partly** — 48 games of type 5 (SUPER_PERMISSIONED) indexed with status
    "Defender wins" and resolution time, but `l2_block_number` is garbage
    (`452312848627307983816018985598556380440147892064805441591000961496234590208`): 9.0.2 reads a
    super-root game's extraData as an L2 block number.
  - output roots: **empty, as expected** (`Output Oracle contract address is invalid or not defined.` — no L2OutputOracle with fault proofs).
  - EIP-1559 parameters: `extraData of the block #704 has invalid version 1. Ignoring it.` on every
    block (Jovian's extraData v1, unknown to 9.0.2: base-fee parameter history not recorded).
  - Interop/multichain fetchers: not started (warnings, expected).
- **Verification:** `PoVGate` and `PoVRegistry` verified end to end through
  `/api/v2/smart-contracts/<a>/verification/via/standard-input` with the Hardhat build's standard
  JSON (section 7). The first PoVRegistry attempt failed: the verifier was OOM-killed at its then
  1 GiB limit (`Encounter Mint error %Mint.TransportError{reason: :closed}` in the backend); with
  3 GiB it verified.

**Needs elsewhere (not in this directory):**
- `ops/rpc/compose.yaml`, service `op-reth-replica`: Blockscout needs the `debug` and `trace`
  namespaces for internal transactions; the replica serves `eth,net,web3` only. Change
  `- --http.api=eth,net,web3` to `- --http.api=eth,net,web3,debug,trace` (and `--ws.api` likewise
  only if wanted) — safe only because the public edge allows a fixed method list (check that
  `debug_*`/`trace_*` stay refused there), or run a second, private replica for the explorer.
- `ops/test.sh`: one line, see section 8.

## 6. Versions and what was verified

| image | tag | digest |
| --- | --- | --- |
| Blockscout backend (optimism) | `ghcr.io/blockscout/blockscout-optimism:9.0.2` | `sha256:60fcde1399a7bb6f840cdc15e416e2905e20671d06c178de850fe874a3bd3ab4` |
| smart-contract-verifier | `ghcr.io/blockscout/smart-contract-verifier:v1.11.2` | `sha256:dccb08a56e47a7d7b9527ac81074465e0c00fa1b9321581344923a2e9ce2f396` (amd64 only) |
| stats | `ghcr.io/blockscout/stats:v2.20.0` | `sha256:5d1a96ce4a6930767fc3ba67c8ab2b45014ac86a0229b3747ef9efea62255b16` (amd64 only) |
| visualizer | `ghcr.io/blockscout/visualizer:v0.2.1` | `sha256:ffce88a765b0466824175cc8fed6e6b31d682310a96933b98451aefdfffecdc7` |
| sig-provider | `ghcr.io/blockscout/sig-provider:v1.1.4` | `sha256:fd9e344b22022d25c853c447d7903b98ba118e1246218d6de6817c27d55b6f70` |
| Blockscout frontend | `ghcr.io/blockscout/frontend:v2.3.5` | `sha256:4b69f44148414b55c6b8550bc3270c63c9f99e923d54ef0b307e762af6bac90a` |
| Postgres | `postgres:17.12-alpine` | `sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73` |
| Redis | `redis:8.12.0-alpine` | `sha256:5af80107c1eeecb484a2269b80a26d12bfa6521787da4663bd9f19f60a163483` |
| nginx (proxy and the EDMA UI image) | `nginx:1.30.8-alpine` | `sha256:8eb04fe3b385090e9aa02961f77398ad09b6bf33ab07f6669a5bb7acce22c0d3` |
| node (UI build, scripts) | `node:22` | `sha256:7c400d78797d8cbe3f6bb21d2227b86af4cd24b0014cc9f62ff989cc16de988e` |

Digests read from the registries on 1 Dec 2026 (`docker buildx imagetools inspect` / pull).

**Why 9.0.2 and not v12.1.0 (the migration plan's ≥ v12.1.0):** Blockscout's releases v10–v12 exist
on GitHub (v12.1.0 on 24 Nov 2026), but the chain-specific images are pushed only to
`ghcr.io/blockscout/blockscout-optimism-private` (anonymous pull: 401) by `release-optimism.yml`;
the copy to the public `blockscout-optimism` (`public-release.yml`, manual) last ran for 9.0.2
(created 14 Aug 2025; the public `latest` is the same digest). The generic `ghcr.io/blockscout/blockscout`
and `blockscout/frontend` public images stop at v9.0.2 / v2.3.5 as well. Options: run 9.0.2 with the
defects of section 5, or build v12.1.0 with `scripts/build-blockscout.sh 12.1.0` (the same
Dockerfile and build arguments as the release workflow, from tag commit
`066e39b5a3ddeb33a7db102c40e329c0a2990c8e`) and push it to EDMA's registry by digest. The build was
not run in this trial (section 9). v12.1.0's release notes fix exactly the games/withdrawals points
(`Handle empty gameCount()`, `Take DisputeGameFactory address from Superchain config`, `Ignore void
proofs`); whether it reads super-root games' L2 block correctly is not known.

**Variable names — where they were checked:**
- Blockscout docs, "Backend ENVs: chain-specific" (Optimism section) and "Rollup deployment"
  (docs.blockscout.com, read 1 Dec 2026): `INDEXER_OPTIMISM_L1_RPC`, `…_L1_SYSTEM_CONFIG_CONTRACT`,
  `…_L1_PORTAL_CONTRACT`, `…_L1_START_BLOCK`, `…_L1_BATCH_INBOX`, `…_L1_BATCH_SUBMITTER`,
  `…_L1_BATCH_BLOCKSCOUT_BLOBS_API_URL`, `…_L1_BATCH_BLOCKS_CHUNK_SIZE`, `…_L2_BATCH_GENESIS_BLOCK_NUMBER`,
  `…_L1_DEPOSITS_TRANSACTION_TYPE`, `…_L2_WITHDRAWALS_START_BLOCK`, `…_L2_MESSAGE_PASSER_CONTRACT`,
  `…_L1/L2_ETH_GET_LOGS_RANGE_SIZE`, `…_BLOCK_DURATION`, `…_L2_HOLOCENE/ISTHMUS/JOVIAN_TIMESTAMP`;
  output oracle "omit if FaultProofs is on chain"; `INDEXER_BEACON_*` and the Sepolia reference slot
  4400000 / timestamp 1708533600.
- Not in the docs table but in the code: `INDEXER_OPTIMISM_L1_DISPUTE_GAME_FACTORY_CONTRACT`
  (`config/runtime.exs` at v12.1.0; absent in 9.0.2, so harmless there).
- The pinned image itself: `scripts/check-env-names.sh` greps every name this stack sets in the
  image's `releases/9.0.2/runtime.exs`, `config_helper.exs`, `config/runtime/prod.exs` and
  `apps/*/config/prod/*.exs` (run by `test.sh`). It found and removed three names that 9.0.2 does
  not read at run time (`ADMIN_PANEL_ENABLED`, `DISABLE_FILE_LOGGING`,
  `API_RATE_LIMIT_REMOTE_IP_HEADERS` — the last exists from v12). `ECTO_USE_SSL` (default `true` in
  9.0.2, `apps/explorer/lib/explorer/repo/config_helper.ex`) had to be set to `false`: without it
  the backend cannot reach Postgres (`Postgrex.Error ssl not available`). v12 reads `ECTO_SSL_MODE`
  instead (set to `disable`, too).
- Rate limits: `config/runtime.exs` at v9.0.2 and v12.1.0 (`API_RATE_LIMIT_BY_IP` default 300/1m,
  `API_RATE_LIMIT_IS_BLOCKSCOUT_BEHIND_PROXY`, `API_RATE_LIMIT_HAMMER_REDIS_URL`, `ETH_JSON_RPC_MAX_BATCH_SIZE` 5).
- Contract calls the 9.0.2 games fetcher makes, against the deployed v9 portal (version 6.1.0):
  `respectedGameType()` = 5, `respectedGameTypeUpdatedAt()`, `disputeGameFactory()`,
  `proofMaturityDelaySeconds()`, `disputeGameFinalityDelaySeconds()` all answer;
  `SystemConfig.batchInbox()` reverts on v9 (Blockscout 9.0.2 reads only `optimismPortal()` and
  `startBlock()` from SystemConfig, so the inbox and submitter are set explicitly).
- smart-contract-verifier: `smart-contract-verifier/README.md` at `smart-contract-verifier/v1.11.2`
  (compiler execution modes) — found by the container refusing to start.
- Blockscout frontend v2.3.5: `docs/ENVS.md` at that tag (`NEXT_PUBLIC_ROLLUP_PARENT_CHAIN` replaces the deprecated `…_L1_BASE_URL`).

Rate limits (all three layers on): Blockscout per IP 600 requests/min (`envs/blockscout.env`),
proxy per IP 20 r/s with bursts of 60 on `/api` and 50 r/s on the UI, 30 connections per IP. The
proxy overwrites `X-Forwarded-For` so a client cannot pick its own bucket.

## 7. Verifying the EDMA contracts on Blockscout

**Sources stay on our machines.** Blockscout 9.0.2 sends verification sources to a third party in
three ways unless configured not to: an unset `MICROSERVICE_SC_VERIFIER_URL` falls back to the
public `https://eth-bytecode-db.services.blockscout.com/` (this is what the devnet's own Blockscout
stack — containers `backend`, `proxy`, … — does: never submit through it as configured),
`MICROSERVICE_SC_VERIFIER_TYPE=eth_bytecode_db` stores sources in that database, and
`SOURCIFY_INTEGRATION_ENABLED=true` posts to sourcify.dev. `envs/blockscout.env` pins the URL to
the compose service `smart-contract-verifier`, the type to `sc_verifier` and Sourcify off;
`envs/smart-contract-verifier.env` has Sourcify off and only `binaries.soliditylang.org` (solc
list and compiler downloads; nothing is uploaded). `test.sh` step 4 fails if any of this changes.

### Procedure (local devnet, chain 741 — what was run on 2 Dec 2026)

```bash
cd ops/explorer
bash scripts/devnet-setup.sh            # .env.devnet (0600, git-ignored) from optimism/.devnet
C="docker compose -p edma-ops-explorer-devnet --env-file .env.devnet -f compose.yaml -f compose.local-api.yaml --profile verifier"
$C up -d backend smart-contract-verifier          # + db, redis; NOT proxy/explorer (site/ is another network's)
docker logs edma-explorer-devnet-verifier 2>&1 | grep -m1 'starting http server'   # wait for it
curl -s http://127.0.0.1:4190/api/v2/main-page/indexing-status   # finished_indexing_blocks: true
# runtime proof that only the local verifier is used:
docker exec edma-explorer-devnet-backend bin/blockscout rpc \
  'IO.inspect(Application.get_env(:explorer, Explorer.SmartContract.RustVerifierInterfaceBehaviour))'
#   → service_url: "http://smart-contract-verifier:8050/", type: "sc_verifier", eth_bytecode_db?: false
bash verify/make-inputs.sh ../../deployments/devnet/addresses.json   # Hardhat compile in Docker, ~4.5 min
bash verify/submit.sh http://127.0.0.1:4190      # all 12; or name some: … PoVGate EDSD
$C down --volumes                                # when done (the index is throw-away)
```

Separate project, container names `edma-explorer-devnet-*` (`INSTANCE_PREFIX`), volumes
`edma-ops-explorer-devnet_*`, backend API on `127.0.0.1:4190` only (`compose.local-api.yaml`, never
on the launch VM): runs beside the devnet's Blockscout (80, 4000–4002) and the testnet rehearsal's
explorer (`edma-explorer-*`, 4180) without touching either. For the public testnet the same
`make-inputs.sh` + `submit.sh` run against `https://explorer.<domain>` with `--profile verifier`.

- `make-inputs.sh <deployments.json>` compiles `packages/contracts` with its own `hardhat.config.js`
  (solc 0.8.24, optimizer 200, viaIR, cancun) in Docker and writes per contract (EDM as `L2EDM`)
  `{ address, contractName "src/…/X.sol:X", compilerVersion "v0.8.24+commit.e11b9ed9", input }`
  into `verify/out/` (git-ignored). The sources must be those of the deployment (same commit).
  **Fixed 2 Dec:** `input` is now the build's standard JSON restricted to the contract's import
  closure (from the build's ASTs), settings untouched — 2 to 24 files instead of all 85. The
  bytecode and metadata hash depend only on that closure, so it verifies the same; the verifier
  compiles a fraction of the code (viaIR under amd64 emulation), and Blockscout no longer stores
  and shows all 85 repository files as "additional sources" of every contract (it did: PoVGate,
  verified first with the old full input, lists 84). Unit tests: `test/make-inputs.test.js`.
- `submit.sh <base URL> [Name …]` POSTs to `/api/v2/smart-contracts/<a>/verification/via/standard-input`
  with `autodetect_constructor_args=true` and polls `is_verified` (5 min per contract).
- Start-up: a request before the verifier's `starting http server` fails at once with
  `Error while sending request to verification microservice`. Memory: 3 GiB (`VERIFIER_MEM_LIMIT`;
  1 GiB was OOM-killed on PoVRegistry with the full input).

### Result on the devnet (2 Dec 2026, Blockscout 9.0.2 + smart-contract-verifier v1.11.2 native)

12 of 12 verified (`is_verified` and `is_fully_verified` true, `is_verified_via_eth_bytecode_db`
and `is_verified_via_sourcify` false, `compiler_settings.viaIR` true, solc v0.8.24+commit.e11b9ed9,
optimizer 200, cancun; constructor arguments autodetected and decoded):

| deployment | address | Solidity contract | sources stored | decoded constructor args |
| --- | --- | --- | --- | --- |
| PoVRegistry | `0x5FbDB2315678afecb367f032d93F642f64180aa3` | PoVRegistry | 3 | 1 |
| OneClaimLedger | `0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512` | OneClaimLedger | 2 | 0 |
| PoVGate | `0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0` | PoVGate | 85 (old full input, before the fix) | 2 |
| `EDSD` (USDvf) | `0x0165878A594ca255338adfa4d48449f69242Eb8F` | `EDSD` | 19 | 2 |
| FeeRouter | `0xa513E6E4b8f2a923D98304ec87F64353C4D5C853` | FeeRouter | 14 | 2 |
| TradeSettlement | `0x68B1D87F95878fE05B998F19b66F4baba5De1aed` | TradeSettlement | 24 | 8 |
| BurnReserve | `0x8A791620dd6260079BF849Dc5567aDC3F2FdC318` | BurnReserve | 23 | 8 |
| EDM | `0x2279B7A0a67DB372996a5FaB50D91eAA73d2eBe6` | L2EDM | 9 | 6 |
| EnergyLedger | `0x998abeb3E57409262aE5b751f60747921B33613E` | EnergyLedger | 2 | 1 |
| EnergyCertificate | `0x70e0bA845a1A0F2DA3359C97E0285013525FFC49` | EnergyCertificate | 18 | 1 |
| EnergyApplication | `0x4826533B4897376654Bb4d4AD88B7faFD0C98528` | EnergyApplication | 23 | 6 |
| PoVExporter | `0xDC11f7E700A4c898AE5CAddB1082cFfa76512aDD` | PoVExporter | 8 | 2 |

Time: PoVGate with the old full input 2 min 08 s; the other 11 with pruned inputs 2 min 51 s
together. Indexing of the devnet's ~900 blocks: under a minute.

**Re-run after the integrator fixes (3 Dec 2026).** The devnet was redeployed from `0b5d214` (contracts with D-31; the twelve addresses are unchanged). Same procedure, fresh instance, local verifier only (`type: "sc_verifier"`, `eth_bytecode_db?: false`): 12 of 12 verified.

**Re-run after the USDvf closed loop (2 Dec 2026, late evening).** The devnet was redeployed from
`e66e3cd` (D-30, `EDSD_TRANSFERS=closed`; `EnergyLedger` is now `0x70e0bA84…525FFC49`,
`EnergyCertificate` `0x4826533B…D0C98528`, `EnergyApplication` `0x99bbA657…Fc104Acf`, `PoVExporter`
`0x51A1ceB8…ef186E02`; the other eight addresses are unchanged). Same procedure, fresh instance:
`make-inputs.sh` rebuilt the 12 inputs (2 to 24 of 85 sources each; PoVGate now 19, pruned), the
runtime check showed `service_url: "http://smart-contract-verifier:8050/"`, `type: "sc_verifier"`,
`eth_bytecode_db?: false`, and `submit.sh` verified **12 of 12** (`is_verified` and
`is_fully_verified` true, eth-bytecode-db and Sourcify false; `EDSD` with its participant list and
`openTransfers`). The instance was then removed with `down --volumes`.

### What works on Blockscout 9.0.2 and what does not

- **Works:** standard-JSON verification over API v2 against our own `sc_verifier` (viaIR,
  optimizer, evmVersion read from the input; constructor arguments autodetected from the creation
  transaction and decoded; no libraries needed — the EDMA contracts link none). Sources, ABI,
  compiler settings shown at `/api/v2/smart-contracts/<a>` (`is_fully_verified: true`,
  `is_verified_via_eth_bytecode_db: false`, `is_verified_via_sourcify: false`).
- **Deliberately off:** eth-bytecode-db (verification sharing and the on-demand "look up sources
  of similar contracts" fetcher, which only runs with type `eth_bytecode_db`) and Sourcify — both
  would send sources out.
- **Not exercised:** the Etherscan-compatible `/api?module=contract&action=verifysourcecode`
  (`hardhat verify`): enabled in 9.0.2, would go to the same local verifier, not tried here;
  Vyper (disabled); the verifier's `docker` execution mode (launch decision, section 4).
- **Re-verification:** a contract verified once keeps its sources; submitting a better input later
  is answered "already verified" by `submit.sh` (PoVGate's 84 extra files stay until the index is
  wiped — on the devnet, `down --volumes`).
- **Outbound traffic observed** (every remote TCP endpoint of both containers' network namespaces,
  `/proc/net/tcp*` polled every 0.2 s during the whole session): verifier → `binaries.soliditylang.org`
  (Cloudflare 172.66.151.151:443, compiler list/download) only; backend → L2/L1 RPC, Postgres, Redis,
  the verifier, and `data.iana.org` (104.18.24.232:443: the Elixir `tzdata` time-zone update, not
  verification). Nothing to `*.services.blockscout.com` or Sourcify.

## 8. Tests without a chain

`bash ops/explorer/test.sh` (Docker only): compose config for every profile combination; required
secrets enforced; no DB/Redis port, every image by digest, rate limits on, container names prefixed;
verification local only (backend → our verifier, type `sc_verifier`, no eth-bytecode-db/Sourcify
setting or URL; verifier: Sourcify off, only binaries.soliditylang.org); `devnet-setup.sh` on a
fixture devnet directory (`.env.devnet` 0600, chain 741, every port on loopback, backend on 4190,
`edma-explorer-devnet-*` names); when `verify/out/` exists, every input viaIR + optimizer,
solc 0.8.24, the contract's file present and pruned below the build's 85 files;
variable names against the pinned image; `nginx -t` of both proxy configs; the converter's and `make-inputs.js`'s unit
tests; the EDMA UI's unit tests and production build; the UI image built; proxy + UI image + a stub
backend: `/api` routing with `X-Forwarded-For` overwritten, SPA fallback, CSP derived from
`config.json`, cache headers, 404 for missing assets, 429 under a burst.
`EDMA_EXPLORER_SKIP_FRONTEND=1` skips the front-end steps.

Line to add to `ops/test.sh` (not edited here), before its final summary:

```bash
step "explorer stack (ops/explorer/test.sh)"; bash "$OPS/explorer/test.sh" 2>&1 | tail -1 | grep -q "ALL .* CHECKS PASSED"
```

## 9. Not verified locally

- TLS/ACME issuance (`nginx.conf` parses; no domain, no CA contact).
- Blobs: the rehearsal batcher posts calldata; the blob path (`L1_BLOBS_API_URL`, beacon) is configured but not exercised.
- Blockscout v12.1.0: not built or run (building Blockscout from source was not permitted in this session); its handling of type-5 super-root games is unknown.
- The verifier's production `docker` execution mode (needs a dedicated Docker host).
- The `stats`, `visualizer`, `sig-provider`, `blockscout-ui` profiles: config-checked, not started (amd64-only images; machine load).
- The replica path: the trial indexed the rehearsal's sequencer op-reth (which has `debug,trace`), not an `ops/rpc` replica.
- Sizing under real public traffic; Postgres growth over weeks.
