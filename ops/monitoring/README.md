# EDMA L2 testnet — monitoring

Prometheus, Alertmanager and Grafana for the EDMA L2 testnet (chain id 7410 on Sepolia), plus a
small exporter of our own for what the OP Stack's metrics do not give. Everything runs in Docker;
nothing here contains a secret, a real receiver or a real host name. Launch day changes the
values listed in [Launch checklist](#launch-checklist) and nothing else.

`bash ops/test.sh` validates all of it without a chain (section 10).

## 1. Files

| path | what it is |
| --- | --- |
| `compose.yaml` | the stack, Compose project `edma-ops-monitoring`; images pinned by tag and digest |
| `prometheus/prometheus.yml` | scrape targets (service names on the `edma-ops` network) |
| `prometheus/rules/thresholds.yml` | every alert threshold, as a recording rule `edma:threshold:*` |
| `prometheus/rules/alerts.yml` | 40 alerts, each with `severity` and `runbook_url` |
| `prometheus/tests/alerts.test.yml` | `promtool test rules` cases (firing and not firing) |
| `alertmanager/alertmanager.yml`, `templates/edma.tmpl` | routing by severity, inhibitions, placeholder receivers |
| `alertmanager/secrets/` | git-ignored webhook URL files (README inside) |
| `blackbox/blackbox.yml` | probes of the public RPC (checks chain id 0x1cf2) and the explorer |
| `grafana/build-dashboards.js` | generates `grafana/dashboards/*.json` (4 dashboards, 49 panels) |
| `grafana/provisioning/` | data source and dashboard provider |
| `chain-exporter/` | the EDMA chain exporter: Node 22 + ethers 6.16.0, Dockerfile, unit tests |
| `chain-exporter.env.example` | its configuration (addresses and URLs only) |
| `check-rules.js` | consistency check: runbook links, thresholds, every metric used is produced |

## 2. Images

All pinned in `compose.yaml` as `tag@sha256:<digest of the multi-arch index>`, read on 2026-12-01
with `docker pull` + `docker buildx imagetools inspect` (newest stable release of each that day).

| image | tag | digest |
| --- | --- | --- |
| prom/prometheus | v3.16.0 | `sha256:e04987641b57704f408e31f6373ba4138ecf27cb4a165d24aabb6c38fddd0f06` |
| prom/alertmanager | v0.35.1 | `sha256:4e3d029e69c7f61dd53a2b31a3dc427a2b81736cffca185c0854075e07969e36` |
| grafana/grafana | 13.3.2 | `sha256:81556409ba48b2b922e0adb69a2511337d8ba7578f11962eefa6149a2d815101` |
| prom/blackbox-exporter | v0.29.1 | `sha256:ea1c7aa3ef3f307cd03e85f34abb604478ccb90b567fc690da0cd9776da76b13` |
| prom/node-exporter | v1.13.1 | `sha256:7296504d4ada44b7d7ab4431e27e9f9900d8488f8d55842f4b12ae2704e16dfe` |
| node (exporter base) | 22 | `sha256:7c400d78797d8cbe3f6bb21d2227b86af4cd24b0014cc9f62ff989cc16de988e` (same pin as `testnet/versions.env`) |

## 3. Running it

```bash
cp ops/monitoring/chain-exporter.env.example ops/monitoring/chain-exporter.env   # fill in
openssl rand -base64 24 > ops/monitoring/grafana/secrets/admin_password           # or any generator
printf '%s\n' 'https://<pager webhook>' > ops/monitoring/alertmanager/secrets/critical_webhook_url
printf '%s\n' 'https://<chat webhook>'  > ops/monitoring/alertmanager/secrets/warning_webhook_url
EDMA_DEPLOYMENT_DIR=/etc/edma/deployment \
  docker compose -p edma-ops-monitoring -f ops/monitoring/compose.yaml up -d --build
# Grafana: ssh -L 3001:127.0.0.1:3001 <vm>, then http://127.0.0.1:3001 (admin / the file above)
docker compose -p edma-ops-monitoring -f ops/monitoring/compose.yaml down        # keeps the data volumes
```

Variables of `compose.yaml` (all optional): `PROMETHEUS_PORT` (9090), `ALERTMANAGER_PORT` (9093),
`GRAFANA_PORT` (3001), `PROMETHEUS_RETENTION` (30d), `PROMETHEUS_RETENTION_SIZE` (20GB),
`ALERTMANAGER_SECRETS_DIR`, `GRAFANA_ADMIN_PASSWORD_FILE`, `CHAIN_EXPORTER_ENV_FILE`,
`EDMA_DEPLOYMENT_DIR` (directory with `addresses.json`, optionally `bridge-addresses.json` and
`l1.json`), `EDMA_OPS_NETWORK` (edma-ops) and `EDMA_OPS_NETWORK_EXTERNAL` (false: this project
creates the network; true: join one that exists). All ports are bound to 127.0.0.1.

**Against the local rehearsal** (`testnet/`, project `edma-testnet-rehearsal`) nothing in `testnet/`
needs to change for the exporter; join its network instead of `edma-ops`:

```bash
EDMA_OPS_NETWORK=edma-testnet-rehearsal_default EDMA_OPS_NETWORK_EXTERNAL=true \
PROMETHEUS_PORT=19090 ALERTMANAGER_PORT=19093 GRAFANA_PORT=13001 \
EDMA_DEPLOYMENT_DIR=$PWD/testnet/.run/edma CHAIN_EXPORTER_ENV_FILE=<file with:
  EDMA_L1_RPC_URL=http://l1:8545  EDMA_L2_RPC_URL=http://op-reth:8545  EDMA_ROLLUP_RPC_URL=http://op-node:9545
  EDMA_DEPLOYMENT=/deployments/addresses.json  EDMA_BRIDGE_DEPLOYMENT=/deployments/bridge-addresses.json> \
docker compose -p edma-ops-monitoring -f ops/monitoring/compose.yaml up -d --build
... ; docker compose -p edma-ops-monitoring -f ops/monitoring/compose.yaml down --volumes
```

## 4. Wiring the chain (lines other files need)

> **Applied (1 Dec 2026).** `testnet/compose.yaml` now enables the metrics below (op-node through
> its `OP_NODE_METRICS_*` variables, which `compose.fork.yaml` does not override), with no host
> port. Joining the shared network is **opt-in**, so a plain rehearsal needs no `edma-ops` network:
> add `-f testnet/compose.metrics-net.yaml` (OP services) or
> `-f packages/contracts/script/keeper/docker-compose.metrics-net.yml` (keeper) to the `docker
> compose` command; both name `${EDMA_OPS_NETWORK:-edma-ops}`, which must exist. The snippets below
> are kept as the reference for the launch host.

The OP Stack services expose no metrics unless told to. Flag names and default ports were read from
`--help` of the pinned images (`testnet/versions.env`): op-node, op-batcher and op-proposer
`--metrics.enabled`, `--metrics.addr` (default 0.0.0.0), `--metrics.port` (default **7300**), env
`OP_<SERVICE>_METRICS_ENABLED|ADDR|PORT`; op-reth `--metrics <addr:port>` (no default port; 9001
used here, as in reth's own examples).

**`testnet/compose.yaml`** (owned by the rehearsal agent; not edited here). Add:

```yaml
  op-reth:
    command:
      # … existing flags …
      - --metrics=0.0.0.0:9001
  op-node:
    command:
      # … existing flags …
      - --metrics.enabled
      - --metrics.addr=0.0.0.0
      - --metrics.port=7300
  op-batcher:
    environment:
      # … existing variables …
      OP_BATCHER_METRICS_ENABLED: "true"
      OP_BATCHER_METRICS_ADDR: 0.0.0.0
      OP_BATCHER_METRICS_PORT: "7300"
  op-proposer:
    environment:
      # … existing variables …
      OP_PROPOSER_METRICS_ENABLED: "true"
      OP_PROPOSER_METRICS_ADDR: 0.0.0.0
      OP_PROPOSER_METRICS_PORT: "7300"
```

Do **not** publish these ports; Prometheus reaches them over the Docker network. On the VM the
sequencer stack also joins the shared network, so that monitoring, the RPC replica and the keeper
reach it by service name (`op-node`, `op-reth`, `op-batcher`, `op-proposer`):

```yaml
# in each of op-reth, op-node, op-batcher, op-proposer:
    networks: [default, edma-ops]
# at the end of the file:
networks:
  edma-ops:
    name: edma-ops
    external: true
```

For the public RPC replica (`ops/rpc`) the sequencer op-node must keep p2p on (it is: the rehearsal
sets `--p2p.no-discovery --p2p.listen.tcp=9222` and the sequencer key `OP_NODE_P2P_SEQUENCER_KEY`);
the replica dials it with `--p2p.static`.

**`packages/contracts/script/keeper/docker-compose.keeper.yml`** (owned by the keeper/chain agent).
Prometheus scrapes `keeper:9464` (the service is already named `keeper` and binds 0.0.0.0 inside
the container). Add the shared network:

```yaml
services:
  keeper:
    networks:
      - devnet
      - edma-ops
networks:
  edma-ops:
    name: ${EDMA_OPS_NETWORK:-edma-ops}
    external: true
```

and put the keeper's address into `chain-exporter.env` as `EDMA_KEEPER_ADDRESS` (its balance is
watched on both chains; the keeper also reports its own `edma_keeper_balance_low`).

## 5. The EDMA chain exporter

`chain-exporter/` polls every `EDMA_EXPORTER_POLL_SECONDS` (15) and serves the last snapshot on
`:9465/metrics` (scrapes never cause chain reads); `/healthz` is 503 when no pass completed for
three intervals. Every section fails independently (`edma_exporter_section_ok{section}`), and a
contract read that reverts is reported (`edma_contract_read_ok == 0`), not fatal.

| section | metrics | source |
| --- | --- | --- |
| rpc | `edma_rpc_up`, `edma_rpc_latency_seconds`, `edma_rpc_requests_total`, `edma_rpc_errors_total` (reverts excluded), `edma_chain_head_{number,timestamp_seconds,age_seconds}{chain}`, `edma_chain_base_fee_gwei` | `eth_getBlockByNumber(latest)` on L1/L2, `optimism_syncStatus` |
| heads | `edma_l2_head_{number,timestamp_seconds,age_seconds,lag_blocks}{type=unsafe\|safe\|finalized}`, `edma_l1_derivation_lag_blocks`, `edma_l1_origin_number` | op-node `optimism_syncStatus`; without op-node the L2 node's `latest/safe/finalized` tags |
| op_discovery | `edma_op_address_known{name}` | batch inbox, portal, SystemConfig from `optimism_rollupConfig`; batcher from `SystemConfig.batcherHash()` (follows a rotation); factory via portal → `anchorStateRegistry().disputeGameFactory()` (v9) or `disputeGameFactory()`; all overridable |
| batches | `edma_batcher_last_batch_{l1_block,timestamp_seconds,age_seconds}`, `edma_batcher_batches_seen_total`, `edma_batcher_last_batch_known` | scans L1 blocks for transactions batcher → inbox (blobs and calldata alike): new blocks each pass, plus a start-up look-back of `EDMA_BATCH_SCAN_LOOKBACK` blocks (400 ≈ 80 min), newest first |
| proposals | `edma_dispute_games_total`, `edma_proposal_{age_seconds,last_timestamp_seconds,last_game_type}`, `edma_proposal_last_l2_timestamp_seconds` + `edma_proposal_l2_lag_seconds` (super-root games) or `edma_proposal_last_l2_block` + `_l2_lag_blocks` | `DisputeGameFactory.gameCount()/gameAtIndex()`, the game's `l2SequenceNumber()` / `l2BlockNumber()` |
| balances | `edma_account_balance_ether{role,chain,address}`, `edma_fee_vault_balance_ether{vault}` | batcher and proposer (discovered or configured), keeper, relayer, deployer, operator, redeemer, `EDMA_WATCH_ACCOUNTS`; fee vault predeploys 0x…11, 0x…19, 0x…1A, 0x…1b |
| contracts | `edma_contract_paused{contract}` (`PoVGate`, `EDSD`, `TradeSettlement`, `BurnReserve`, `EnergyApplication`, `L1EDSD`); `edma_invariant_ok{invariant="l1edsd_supply_le_escrow"}` (`L1EDSD.totalSupply() ≤ L2StandardBridge.deposits(EDSD, L1EDSD)`), `edma_invariant_ok{invariant="burn_ledger_le_l2_burned"}` (`L1EDMBurnLedger.burnedOnL2() ≤ L2EDM.totalBurned()`), `edma_l2edm_unreported_burned`, `edma_burn_not_on_l1`; `edma_pending_admin_transfer{contract}` (`pendingDefaultAdmin()` of `EDSD`, `TradeSettlement`, `FeeRouter`, `BurnReserve`, `EnergyApplication`, `L1EDSD`; `PoVRegistry.pendingNetworkAdmin()`), `edma_pending_application_transfer{app}`; counters for the dashboards (records, claims, orders, receipts, USDvf amounts, burns, energy) | `eth_call` on both chains |
| exporter_records | `edma_pov_exporter_records_exported`, `edma_pov_exporter_stale_statuses`, `_log_scan_lag_blocks` | `RecordExported` logs of PoVExporter from the deployment block, then `isStatusStale(recordId)` round-robin |

Addresses come from the deployment file in the format of `deployments/<net>/addresses.json`
(`EDMA_DEPLOYMENT`). Tolerated: any missing section (that part is simply not monitored and
`edma_exporter_target_configured{target}` says so), `bridge: null` (the rehearsal's format, with the
bridge addresses in a separate `bridge-addresses.json`: `EDMA_BRIDGE_DEPLOYMENT`), and op-deployer's
`inspect l1` output for the L1 addresses (`EDMA_L1_DEPLOYMENT`). Overrides: `EDMA_L1EDSD`,
`EDMA_L2EDM`, `EDMA_L1_BURN_LEDGER`, `EDMA_L2_STANDARD_BRIDGE`, `EDMA_OPTIMISM_PORTAL`,
`EDMA_SYSTEM_CONFIG`, `EDMA_DISPUTE_GAME_FACTORY`, `EDMA_BATCH_INBOX`, `EDMA_BATCHER_ADDRESS`,
`EDMA_PROPOSER_ADDRESS`. Full list in `chain-exporter.env.example`; the L1 URL is printed redacted.

Tests: `chain-exporter/test/` (28, `node --test`): both deployment formats and missing sections,
heads from op-node and the fallback, batcher discovery and the scan (look-back, lower bound,
budget), super-root vs output-root games, balances, paused flags, both invariants held and
violated, pending hand-overs, exported-record scanning, isolation of an L1 outage, exposition
format; the real reader (fetch + ethers ABI coding) against a JSON-RPC stub (revert vs RPC error,
HTTP error, timeout), the HTTP endpoints, URL redaction.

## 6. Alerts and thresholds

Thresholds are recording rules in `prometheus/rules/thresholds.yml`; alerts compare against
`scalar(edma:threshold:…)`. Change a number there. `for:` durations are in `alerts.yml`.
Defaults are for Sepolia (12 s L1 slots) and 2 s L2 blocks with the launch settings of the
migration plan (§5.2): max channel duration 150 L1 blocks = 30 min, sequencer window 3,600 L1
blocks = 12 h, one proposal per 3,600 s, 7-day proof maturity.

| alert | sev. | condition (default) | for | why this value |
| --- | --- | --- | --- | --- |
| SequencerStopped | crit | unsafe head older than **60 s** | 1m | 30 missed 2 s blocks; the sequencer never pauses on its own |
| SafeHeadNotAdvancing | warn | safe head older than **3,600 s** | 5m | normal lag is up to one channel (30 min) + L1 inclusion; 2 × channel |
| SafeHeadSequencingWindowRisk | crit | safe head older than **7,200 s** | 5m | plan §5.2 "alert at 2 h"; at 12 h unbatched blocks are reorged out |
| FinalizedHeadNotAdvancing | warn | finalized head older than **5,400 s** | 10m | safe threshold + L1 finality (2 epochs ≈ 13 min) + margin |
| BatcherBehind | warn | last batch on L1 older than **3,600 s** | 5m | one channel per 30 min: two missed |
| BatcherBalanceLow / BatcherOutOfFunds | warn / crit | batcher L1 balance < **0.3** / **0.1** ETH | 10m / 2m | plan §2.4: hold 1.0, alert at 0.3; 0.1 ≈ days at sampled calldata prices, hours at blob peaks |
| ProposerBehind | warn | newest game older than **7,800 s**, or no game while safe head > block 3,600 | 10m | 2 × proposal interval + 10 min |
| ProposerBalanceLow / ProposerOutOfFunds | warn / crit | proposer L1 balance < **0.15** / **0.05** ETH | 10m / 2m | plan §2.4: hold 0.5, alert at 0.15; type-5 games have no bond |
| KeeperDown | crit | `up == 0`, status failing, or no pass for **300 s** | 5m | keeper README "keeper down" |
| KeeperDegraded | warn | status degraded | 30m | budget rail, low balance or L1 paused; details in `/status` |
| KeeperRevocationStuck | warn | oldest pending revocation older than **630,000 s** | 10m | 7 d proof maturity + 1 h proposal + 6 h (keeper README) |
| KeeperExportStuck | warn | records awaiting export > 0 | 15m | the L2 leg takes seconds; keeper README |
| KeeperBudgetRefusing | warn | an ordinary budget rail refuses (deferrable work: burn reports) | 1h | keeper README |
| KeeperUrgentHeld | crit | revocations pending and held by the urgent gas price cap, the emergency ceiling or the balance (`edma_keeper_urgent_held`) | 10m | keeper README "Work classes": urgent work is never held by the ordinary daily limit |
| KeeperUrgentOverBudget | warn | urgent spend of the last 24 h beyond the ordinary daily limit (`edma_keeper_urgent_over_budget`) | 0m | the keeper keeps sending revocations up to its emergency ceiling; the flag lasts 24 h |
| KeeperBalanceLow | warn | keeper's own flag, or L1 < **0.4** / L2 < **0.01** ETH | 10m | keeper defaults `EDMA_KEEPER_MIN_L1_BALANCE_ETH` 0.4 (0.2 before the Amsterdam re-sizing), `minL2BalanceEth` 0.01 |
| KeeperBridgeAlert | crit | `edma_keeper_bridge_alerts > 0` | 0m | supply above escrow or a failed bridge message |
| OperationalAccountBalanceLow | warn | relayer L1 < **0.1**, operator L2 < **0.005** ETH | 10m | ~5 prove+finalize pairs at 30 gwei (keeper gas table); L2 gas for buybacks |
| EdmaContractPaused | crit | any watched contract `paused()` | 0m | a pause is an incident or a drill; everybody must know |
| EdmaBridgeSupplyInvariantViolated | crit | USDvf (bridged) supply on Ethereum > USDvf escrow on L2 | 0m | unbacked USDvf (bridged) on Ethereum |
| EdmaBurnLedgerInvariantViolated | crit | ledger's burnedOnL2 > L2EDM.totalBurned | 0m | the ledger reports burns that did not happen |
| EdmaBurnReportNotSent | warn | burned on L2 without a report | 1d | the keeper reports right after `BuybackClosed` |
| EdmaAdminTransferPending | warn | a pending default-admin / network-admin / application transfer | 0m | expected only during a planned hand-over (routed once a day) |
| EdmaExportedStatusStale | warn | exported records with a stale status > 0 | 30m | the keeper exports a revocation within minutes |
| EdmaContractReadFailing | warn | a contract read reverts | 15m | wrong address in the deployment file or changed ABI |
| L1RpcDown | crit | exporter cannot reach L1 | 2m | everything depends on it |
| L1RpcErrors | warn | error ratio > **5 %** (exporter or op-node client), or > 5 txmgr RPC errors in 10 min (batcher, proposer) | 10m | providers return sporadic errors; 5 % sustained is an outage in progress |
| L1HeadStale | warn | provider's newest L1 block older than **120 s** | 5m | 10 Sepolia slots |
| L2RpcDown | crit | sequencer op-reth or op-node RPC unreachable | 2m | |
| PublicRpcDown | crit | blackbox `eth_chainId` ≠ 0x1cf2 / not 200, or `/health` 503 | 3m | |
| PublicRpcSlow | warn | probe slower than **1.5 s** | 10m | one trivial call through TLS + proxy |
| ExplorerDown | warn | explorer probe fails | 5m | |
| TlsCertificateExpiringSoon | warn | certificate expires in < **14 d** | 1h | ACME renews at 30 days left |
| DiskFilling | warn | > **80 %** used, or full within 24 h at the 6 h trend | 15m | plan §5.2 "alert at 80 %" |
| DiskAlmostFull | crit | > **90 %** used | 5m | |
| ClockSkew | warn | NTP offset > **0.5 s**, not synchronised, or a chain head > **15 s** in our future | 10m | the sequencer stamps blocks with this clock |
| ScrapeTargetDown | warn | any scrape target down (keeper and blackbox excluded: own alerts) | 5m | |
| ChainExporterFailing | warn | no exporter pass for 120 s or a section failing | 15m | chain alerts would be blind |

Runbook links: `runbook_url: ops/runbooks/<alertname>.md` (repository-relative; the Alertmanager
template prefixes a base URL, placeholder in `alertmanager/templates/edma.tmpl`). The runbooks are
written by another work stream; the file names are printed by
`node ops/monitoring/check-rules.js --list`.

Routing (`alertmanager.yml`): critical → `critical-pager` and `warning-chat`, repeat 1 h;
warning → `warning-chat`, repeat 4 h; `EdmaAdminTransferPending` repeats daily. Inhibitions:
a critical alert silences warnings of the same component; `SequencerStopped` silences head, batch
and proposal symptoms; `L1RpcDown` silences L1 errors, stale heads and keeper degradation; out of
funds silences "behind".

## 7. Dashboards

Provisioned into the folder "EDMA" (read-only in the UI; edit `build-dashboards.js`, run it in
Docker, commit the JSON):

- **EDMA · Chain health** — head ages and numbers, last batch / proposal, L1 provider and
  derivation lag, RPC latency and errors, scrape targets, disk, NTP offset, public endpoint probes.
- **EDMA · Operator balances and spend** — L1 and L2 balances by role, ETH/day spend (6 h linear
  fit), fee vaults, keeper spend vs its daily limit, base fees.
- **EDMA · Protocol** — records, claims, orders, exported records and stale statuses, invariants,
  activity per hour, USDvf amounts, USDvf (bridged) supply vs escrow, EDM burns (L2, L1 ledger, unreported),
  paused contracts, pending hand-overs, failing reads.
- **EDMA · Keeper** — status, last pass, oldest pending revocation, messages by stage, deliveries
  and errors, delivery time, balances, gas price vs refusing, sweep drift.

## 8. Launch checklist

Every placeholder in this directory:

| where | placeholder | set to |
| --- | --- | --- |
| `chain-exporter.env` (from `.example`) | `EDMA_L1_RPC_URL` | the Sepolia provider URL (file mode 0600) |
| | `EDMA_BATCHER_ADDRESS`, `EDMA_PROPOSER_ADDRESS` | role addresses (optional: discovered) |
| | `EDMA_KEEPER_ADDRESS`, `EDMA_RELAYER_ADDRESS`, `EDMA_WATCH_ACCOUNTS` | the hot keys whose balance matters (challenger in phase 2) |
| `compose.yaml` env | `EDMA_DEPLOYMENT_DIR` | directory with the testnet's `addresses.json` (+ `bridge-addresses.json`, op-deployer `l1.json`) |
| `alertmanager/secrets/` | `critical_webhook_url`, `warning_webhook_url` | the real receivers (or switch to slack/pagerduty/email configs, each with a `*_file` secret) |
| `alertmanager/templates/edma.tmpl` | `https://git.example.invalid/…` | where `ops/runbooks/` is browsable |
| `grafana/secrets/admin_password` | — | a generated password |
| `prometheus/prometheus.yml` | `https://rpc.edma-testnet.example`, `…/health`, `https://explorer.edma-testnet.example` | the public RPC and explorer URLs |
| | `op-node-replica`, `op-reth-replica` targets | keep if `ops/rpc` runs on the same network, else remove |
| `blackbox/blackbox.yml` | `"result":"0x1cf2"` | only if the chain id is not 7410 |
| `prometheus/rules/thresholds.yml` | balance thresholds | the funding the owner actually holds (plan §2.4) |
| `testnet/compose.yaml`, keeper compose | lines of section 4 | applied by their owners |

## 9. Sizing guidance for the VM

**Not measured** except where stated: the rehearsal stack was down while this was written, so no
container statistics of a running chain could be read here. The only measured figure is the
rehearsal README's (1 Dec 2026, development Mac): the whole local chain (anvil L1, op-reth, op-node,
op-batcher, op-proposer) used **1–2 GB of RAM** while running, about 3 GB of images. Everything
else is derived from the plan (§5.2, itself marked as an engineering estimate) and from the
configuration chosen here.

| component | CPU | RAM | disk | basis |
| --- | --- | --- | --- | --- |
| sequencer op-reth (archive) + op-node | 2 vCPU | 4–8 GB | 50 GB first 6 months | rehearsal 1–2 GB for the whole stack (measured, near-empty chain); plan: "a few hundred MB per week per node" for archive data at 43,200 blocks/day; reth caches grow with state |
| op-batcher, op-proposer | < 0.5 vCPU | 0.5 GB together | — | small Go daemons (rehearsal total above) |
| replica op-reth + op-node (`ops/rpc`) | 2 vCPU | 4–8 GB | 50 GB | same software as the sequencer pair; public read load adds CPU, bounded by the proxy's 20 r/s × 20 per IP |
| nginx | < 0.5 vCPU | < 0.2 GB | — | |
| Prometheus | 0.5 vCPU | 1–2 GB | ≤ 20 GB (`retention.size`) | about 5–10k series (OP services expose a few thousand each, exporter ~200) at 15 s for 30 days ≈ a few GB at ~1–2 bytes/sample |
| Grafana, Alertmanager, blackbox, node-exporter, chain exporter | 0.5 vCPU | 1 GB | 1 GB | **measured** (stack self-test, section 11, no chain, 1 min after start): Grafana 690 MiB, Prometheus 151 MiB, Alertmanager 57 MiB, node-exporter 22 MiB, chain exporter 17 MiB, blackbox 17 MiB; CPU < 1 % each |
| Blockscout + Postgres (not in this directory) | 2 vCPU | 4–8 GB | 100 GB+ | plan §5.2: "the larger consumer" |
| **total** | **8 vCPU** | **32 GB** | **500 GB NVMe** | the plan's figure keeps 2× headroom on RAM and ~3× on disk; a 4 vCPU / 16 GB / 200 GB VM is the floor for the same set without Blockscout |

Alert at 80 % disk (above). Re-check against `docker stats` and `du` of the volumes after the first
week on Sepolia.

## 10. Validation

`bash ops/test.sh` (from `edma-contracts/`), Docker only, no chain:

1. exporter image build and its 28 unit tests;
2. dashboards JSON = generator output; 3. every dashboard expression parses (`promtool check rules`);
4. `promtool check config` + `check rules`; 5. `promtool test rules` (12 groups of firing / silent
cases); 6. `check-rules.js` (severities, runbook links, thresholds defined, every `edma_*` metric
used in alerts and dashboards produced by the exporter, every `edma_keeper_*` by the keeper's
`lib.js`); 7. `amtool check-config` + `amtool config routes test` for both severities;
8. blackbox `--config.check`; 9. `docker compose config` of all compose files;
10. the RPC edge test (`ops/rpc/test/run.sh`, see `ops/rpc/README.md`).

## 11. Live trial

The rehearsal chain (`edma-testnet-rehearsal`) was **not running** at any point while this was
built (its containers and volumes were gone), so no trial against a chain's metrics was possible.
Instead the stack itself ran once for about two minutes on the development Mac (project
`edma-ops-monitoring`, ports 19090/19093/13001 on 127.0.0.1, own network, then
`down --volumes`), with no chain and no deployment file:

- all six containers started; the chain exporter reported healthy;
- Prometheus loaded 5 rule groups (24 thresholds, 38 alerts); targets `prometheus`,
  `alertmanager`, `edma-chain-exporter`, `node` and the three blackbox jobs were scraped (`up`);
  op-node/op-reth/op-batcher/op-proposer/keeper were down (names not resolvable: no chain), and
  the expected alerts went pending: `ScrapeTargetDown` ×6, `KeeperDown`, `PublicRpcDown` ×2 and
  `ExplorerDown` (placeholder URLs);
- `ClockSkew` went pending because Docker Desktop's VM reports `node_timex_sync_status 0`; on a VM
  with chrony/systemd-timesyncd it reads 1;
- Grafana provisioned the data source (health OK) and the four dashboards in folder "EDMA";
- Alertmanager loaded the configuration with the placeholder receivers.

The exporter's chain reads were exercised by unit tests only (fake reader, and the real reader
against a JSON-RPC stub), not against a live node.

Not verifiable locally: real receivers, ACME issuance, the blackbox probes against real URLs, the
OP services' metric names at runtime (the alerts that use stock metrics — `L1RpcErrors`'s op-node
and txmgr branches — use names from the OP Stack source whose fragments were found in the pinned
binaries; everything else alerts on the exporter's metrics), and resource use over weeks.
