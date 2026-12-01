# EDMA L2 — Public Testnet Migration Plan (local devnet → Sepolia)

Status: research and plan only. Nothing in the workspace was changed by the research.
Addendum of 2026-12-01 (afternoon): section 9 says what the protocol contracts need when they are deployed on the testnet, after the internal review changed them. It was written by reading the contracts and the deploy script; nothing in it was run. Sections 1 to 8 are the original research and are unchanged except where a line says "addendum".
Research date: 2026-12-01. Every version, date and address below was read from a primary source on that date unless it is listed in section 8.2 "Not verified".
Marking used in the text: **[C]** = confirmed in a primary source (section 8.1), **[U]** = not verified (section 8.2).

---

## 1. Summary

### Recommended path

1. Abandon the Oct-2024 monorepo checkout and the `ops-bedrock` / `bedrock-devnet` flow. The current launch tool is **`op-deployer`** with an `intent.toml`; it deploys L1 contracts through **OPCM** and emits `genesis.json` + `rollup.json` **[C]**.
2. Target **op-contracts/v10.0.0 (Upgrade 22) with op-deployer v0.10.0**, both released 25 Nov 2026 **[C]**. On 2026-12-01 the v0.10.0 release had **no binary assets and no Docker image in the registry** (v0.9.0 has both) **[C]**. If that is still true on deployment day, deploy **op-contracts/v9.0.0 with op-deployer v0.9.0** (4 Nov 2026) instead. Decision D1.
3. Execution client becomes **op-reth** (op-geth reached end-of-support on 2026-05-31 and cannot run Karst) **[C]**. Consensus client stays **op-node**. Everything from official multi-arch images (`linux/amd64`, `linux/arm64`) **[C]**.
4. Genesis activates every fork through **Karst** (op-deployer default: the latest fork scheduled on OP Mainnet in its embedded registry). Do **not** activate Lagoon at genesis; schedule it later as the first rehearsed upgrade (D2).
5. Fault proofs in two phases. **Phase 1 (launch):** the game op-deployer deploys by default, `SUPER_PERMISSIONED` (type 5, bondless), with `op-proposer`, `op-challenger` and `op-dispute-mon` running from day one. **Phase 2 (same 2–3 weeks if phase 1 is clean):** build a chain-specific kona prestate, register the permissionless game (`SUPER_CANNON_KONA`, type 9) through OPCM, test with `op-challenger create-game` / `move`, then switch the respected game type. OP's own docs say a chain cannot be deployed directly as permissionless **[C]**.
6. Deploy **own** shared contracts (`op-deployer bootstrap superchain` + `bootstrap implementations`) so that Guardian and upgrade control belong to EDMA Safes, not to Optimism's Sepolia roles (D3).
7. Batcher: `--data-availability-type=auto`, span batches, `--max-channel-duration` 150 L1 blocks (30 min). On the day of research Sepolia blobs were *more* expensive than calldata (section 2.4), so `auto` matters.
8. L1 access from a paid provider (execution RPC + beacon API) plus a self-run blob archiver from day one. No own Sepolia node.
9. One VM with docker-compose is acceptable for the testnet, with a logical split: sequencer pair (private), replica pair (public RPC via TLS proxy with method allow-list), batcher/proposer/challenger, Blockscout, monitoring.
10. **Chain id 741 is taken** in `ethereum-lists/chains` ("Vention Smart Chain Testnet") **[C]**. Pick a new id before anything is deployed (D4); it is baked into genesis, the batch inbox address, the prestate and every signature domain.

### Three biggest risks to a 2–3 week timeline

| # | Risk | Why it is real | Mitigation |
|---|------|----------------|------------|
| R1 | **Wall-clock time of withdrawals.** With standard dispute parameters a withdrawal needs the game clock (3.5 days) plus finality delay (min 12 h on v10) before it can be finalized; proof maturity (min 1 day) runs in parallel **[C]**. One full prove→finalize cycle is ≥ 4 days; after the phase-2 game-type switch withdrawals must be re-proven **[C]**. | The verification plan needs at least two full cycles. | Start the first withdrawal within hours of chain start. Decide D5 (standard vs shortened testnet timings) in week 1. Rehearse the whole flow first on a local L1 with `--deployment-target genesis`. |
| R2 | **Release churn.** U22 is days old; op-deployer v0.10.0 artifacts were not published at research time; the U22 notice lists `op-proposer`, `op-challenger`, Lagoon `kona-client` and prestate hashes as "To be published"; the official tutorial still pins an OPCM of op-contracts/v4.1.0 and game type 0 **[C]**. Flag names for super-root RPCs differ between doc pages. | Agents following the tutorial literally will build an incoherent version set. | Section 2.2 fixes one version set. Stream A must run a throw-away rehearsal and record `--help` output of every pinned binary before the real deployment. |
| R3 | **Custom permissionless prestate for a super-root chain outside the registry.** The documented custom-prestate procedure targets `CANNON_KONA` (type 8); a v9/v10 chain is a super-root chain and needs the *interop* kona prestate with `depsets.json` (type 9) **[C]**; the build silently produces the standard hash if misconfigured **[C]**. | This is the part of "properly configured fault proofs" with the least documentation. | Phase 2 is separated from launch. If it slips, the testnet still runs with permissioned proofs + challenger + monitoring, which is what every new OP Stack chain starts with. |

---

## 2. What changes from today

### 2.1 Component table

| Component | Today (local devnet) | Target (public testnet) | Why |
|---|---|---|---|
| L1 | local geth + Lighthouse, chain 900 | Ethereum Sepolia (11155111) via provider RPC + beacon API | owner decision |
| Deployment tool | `bedrock-devnet` python + deploy-config template + pre-built state dumps | `op-deployer` (`init` → edit `intent.toml` → `apply` → `inspect genesis` / `inspect rollup`) **[C]** | old flow no longer exists in current releases |
| L1 contracts | Oct-2024 `develop` contracts | op-contracts/v10.0.0 via `OPContractsManagerV2` 10.0.0 (fallback v9.0.0) **[C]** | current release |
| Execution client | op-geth v1.101408.0 | op-reth v2.10.0 **[C]** | op-geth EOL 2026-05-31, no Karst support **[C]** |
| Consensus client | op-node (devnet build) | op-node v1.21.0 **[C]** (`--l2.enginekind=reth`, default) | current; kona-node is "not production-ready" per its own release notes **[C]** |
| Batcher | op-batcher devnet image, local L1 | op-batcher v1.19.0, `auto` DA, span batches **[C]** | cost control |
| Proposer | op-proposer, game type 254 | op-proposer v1.17.1, game type 5 then 9, super-root RPC **[C]** | type 254 is "not for production" **[C]** |
| Challenger | none | op-challenger v1.12.0 + op-dispute-mon v1.6.6 **[C]** | required to resolve games and update the anchor even on permissioned chains **[C]** |
| Fault proof program | none | kona-client in Cannon (`cannon-kona`); op-program is EOL **[C]** | Karst made kona the respected program |
| Hard forks at genesis | Regolith…Fjord (rollup.json), Granite allocs | Regolith…Karst (adds Granite, Holocene, Isthmus, Jovian, Karst) | op-deployer default **[C]** (exact list to be read from generated `rollup.json`) |
| Chain id | 741 | new id (741 is registered to another network) **[C]** | D4 |
| Batch inbox | `0xff00…0741` | derived by op-deployer from keccak256 of the chain id **[C]** | tool default |
| Sequencer window / drift / channel timeout | 200 / 300 / 120 | 3600 L1 blocks (12 h) / 600 / 300 **[C]** | op-deployer standard values |
| L2 gas limit | 30,000,000 | intent `gasLimit` (op-deployer standard constant 60,000,000) **[C]** | D6 |
| Privileged keys | well-known test keys | EDMA Safes on Sepolia + dedicated hot keys behind KMS/remote signer | public network |
| Governance token predeploy | enabled, renamed "EDM" in the local template | op-deployer sets `EnableGovernance: false` **[C]** | see 2.3, last row |
| Explorer | Blockscout 10.0.6 checkout, `CHAIN_TYPE` not set to optimism, RPC variant geth | Blockscout ≥ v12.1.0 **optimism** image + rollup env (section 2.6) **[C]** | deposits/withdrawals/batches/games need the OP build |
| Public access | everything on 127.0.0.1 | TLS endpoints with rate limiting; only replica RPC public | public network |

### 2.2 Version set (pin these; pin by image digest in compose)

| Piece | Version | Released | Image / artifact |
|---|---|---|---|
| op-contracts | v10.0.0 (Upgrade 22) | 25 Nov 2026 | Sepolia OPCM `0x91c167c7afbd0d0acc0aa7e4525e90b5cccb76a7` (only relevant if D3 = shared OPCM) |
| op-deployer | v0.10.0 | 2026-11-25 | `us-docker.pkg.dev/oplabs-tools-artifacts/images/op-deployer:v0.10.0` named in the release notes but **absent from the registry on 2026-12-01**; no release binaries |
| op-deployer (fallback) | v0.9.0 → op-contracts/v9.0.0, Sepolia OPCM `0x160f0fe4dc1b3f4026687e8dd4b7f800879939cc` | 2026-11-04 | image `…/op-deployer:v0.9.0` (amd64+arm64); binaries `op-deployer-0.9.0-{linux,darwin}-{amd64,arm64}.tar.gz` |
| op-node | v1.21.0 | 25 Nov | `…/op-node:v1.21.0` |
| op-reth | v2.10.0 | 25 Nov | `…/op-reth:v2.10.0` |
| op-batcher | v1.19.0 | 25 Nov | `…/op-batcher:v1.19.0` |
| op-proposer | v1.17.1 | 13 Nov | `…/op-proposer:v1.17.1` |
| op-challenger | v1.12.0 (bundles cannon + kona-host in the image) | 13 Nov | `…/op-challenger:v1.12.0` |
| op-dispute-mon | v1.6.6 | 13 Nov | `…/op-dispute-mon:v1.6.6` |
| kona-client (prestate source) | must match the prestate registered on chain; registry lists 1.9.0 as latest stable and 1.10.0-rc.1 as newest | — | built with `just reproducible-prestate-kona` |

All eight runtime images above were checked in the registry and are published for `linux/amd64` and `linux/arm64` **[C]**.

**Where the compatibility information lives [C]:** there is no single matrix. Use (a) the per-fork "Minimum component versions" tables at `docs.optimism.io/op-stack/protocol/hardforks/<fork>`, (b) the current upgrade notice (`docs.optimism.io/notices/upgrade-22`), (c) each component's GitHub release notes, (d) `superchain-registry/validation/standard/standard-versions-sepolia.toml` (contract versions and OPCM addresses) and `standard-prestates.toml` (prestate hashes), (e) op-deployer: one minor version per contracts release.

Karst minimums (all exceeded by the set above): op-node v1.19.1, op-reth v2.3.3, op-challenger v1.9.3, op-dispute-mon v1.5.2, op-contracts v7.0.0 **[C]**.

**Do not copy versions from the official tutorial.** It pins op-node v1.19.3, op-reth v2.4.0, op-batcher v1.16.11, op-proposer v1.16.3, op-challenger v1.9.4, kona-node v1.6.1, an `opcmAddress` that belongs to op-contracts/v4.1.0, `OP_PROPOSER_GAME_TYPE=0`, and sample role addresses that are not yours **[C]**. Use it for structure only.

### 2.3 Hard forks: what is new relative to the Oct-2024 config

Activation rule: a new chain activates every existing fork at genesis (timestamp 0) **[C]**. Status on 2026-12-01: Karst is the latest active fork (Sepolia 17 Jun 2026, Mainnet 8 Jul 2026); Lagoon activates on OP/Unichain/Ink/Soneium Sepolia on 10 Dec 2026 and is scheduled per chain, not superchain-wide **[C]**.

| Fork | Operator-visible | Application-visible |
|---|---|---|
| Granite (already in devnet allocs) | — | — |
| Holocene | stricter derivation; EIP-1559 parameters configurable through `SystemConfig.setEIP1559Params` **[C]** | none |
| Isthmus (Pectra on L2) | operator fee introduced; `L2ToL1MessagePasser` storage root goes into the block header **[C]** | EIP-7702 (EOAs can carry code — `tx.origin == msg.sender` and `extcodesize == 0` are no longer EOA tests), EIP-2537 BLS precompiles, EIP-2935 block-hash history, EIP-7623 higher calldata floor price **[C]**; new predeploy `OperatorFeeVault` `0x420000000000000000000000000000000000001B` **[C]** |
| Jovian | min base fee, DA footprint limit, new operator-fee formula **[C]** | Total fee = L2 fee + L1 fee + operator fee; operator fee = `gasUsed × operatorFeeScalar × 100 + operatorFeeConstant` (0 by default; non-zero makes the chain non-standard). Block header `blobGasUsed` now carries the block's DA footprint; receipts carry `blobGasUsed` and `daFootprintGasScalar`; base-fee update uses `max(gasUsed, blobGasUsed)`. `daFootprintGasScalar` 0 is treated as 400 **[C]** |
| Karst (Osaka subset on L2) | op-geth/op-program unsupported; `CANNON_KONA` becomes respected program; L2 Contract Manager for predeploy upgrades **[C]** | **EIP-7825: 16,777,216 gas cap per transaction** (deposits exempt) — any deployment or call above 2^24 gas is invalid; CLZ opcode; MODEXP limits/prices; P256VERIFY 3,450 → 6,900 gas; `bn256Pairing` max 300 pairs; `eth_config` RPC **[C]** |
| Lagoon (not at genesis) | interop, post-execution tx type `0x7D`, sequencer-defined metering, lower BLS input limits; spec "not finalized" on the fork page **[C]** | new receipt field `opGasRefund`, tx type `0x7D`; `L2CrossDomainMessenger` relay reserve 5,000 → 7,500 gas ships in the Lagoon L2 bundle **[C]** |

Contract-release changes that matter to the application's messenger export path (they come with op-contracts v9/v10, independent of forks) **[C]**:

- `finalizeWithdrawalTransaction` reverts with `OptimismPortal_L1CDMCallFailed` when the call into `L1CrossDomainMessenger` fails; the withdrawal stays retryable with more gas instead of being finalized as failed.
- Relay gas constants are split into `LOCAL_*` / `REMOTE_*` (`RELAY_*` remain as aliases). `L1CrossDomainMessenger` adds 2,500 gas to the L2 gas limit of every L1→L2 message (v10).
- New `WithdrawalProofDeleted` event and `OptimismPortal.deleteProvenWithdrawal`.
- Read `OptimismPortal2.disputeGameFactory()`, `proofMaturityDelaySeconds()` and `disputeGameFinalityDelaySeconds()` at run time; do not hard-code 7 / 3.5 days. `viem` ≥ 2.58.4 is the version the U22 notice names for `viem/op-stack` withdrawal actions.
- The chain's ETH is held in `ETHLockbox`, not in `OptimismPortal`.

Items the application team must check (found by reading the workspace):

- `edma-contracts/packages/contracts/hardhat.config.js` compiles with solc 0.8.24, `evmVersion: "cancun"`, `viaIR`; that bytecode runs unchanged on a Karst chain. It hard-codes `chainId: 741` in two networks; `edma-explorer/envs/*.env` hard-code 741 as well. *Addendum: as read on the afternoon of 2026-12-01 the config also has `edma_testnet` (7410) and `edma_mainnet` (7411), which take their RPC URL and deployer key from the environment; the in-process test network is still 741.*
- Check the largest deployment transaction against the 16,777,216 gas cap.
- EIP-712 domains using `block.chainid` follow the new id automatically; every off-chain signer, SDK constant and dashboard config does not.
- The local template enables the governance-token predeploy and renames it "EDMA Governance Token / EDM". op-deployer sets `EnableGovernance: false`. If anything depends on the token at `0x4200000000000000000000000000000000000042`, say so now; the planned L2-native token should be an ordinary deployed contract (section 2.5).

### 2.4 Data availability and running cost on Sepolia

Batcher settings that control cost **[C]**:

- `--data-availability-type` (`OP_BATCHER_DATA_AVAILABILITY_TYPE`): `calldata` (default), `blobs`, `auto` (cheaper per byte at the time).
- `--max-channel-duration` (`OP_BATCHER_MAX_CHANNEL_DURATION`): maximum number of **L1 blocks** a channel stays open. Default 0 = no duration tracking. A quiet chain never fills a blob, so this value alone sets how often the batcher pays. Documented ceiling 1,500 blocks (≈5 h); the safe head lags by up to this duration; batches must land inside the 3,600-block sequencing window or the chain reorgs 12 h.
- `--batch-type=1` (span batches) reduces overhead for sparse chains. `--target-num-frames` (default 1) — leave at 1. `--compression-algo` brotli.
- Throttling is on by default and needs `miner` in the sequencer op-reth `--http.api` (`miner_setMaxDASize`).
- op-batcher v1.19.0: blob submission requires Osaka on L1 and `--txmgr.cell-proof-time` was removed **[C]**.

The tutorial's Docker example sets `max-channel-duration=1` with calldata — one L1 transaction per L1 block. Do not copy it.

Sepolia fees sampled on 2026-12-01 from a public RPC (`eth_feeHistory`, last 1,024 blocks): execution base fee ≈ 8–25 **wei**; blob base fee median ≈ 4.4 gwei, range 58,142 wei … 277 gwei. One blob is 131,072 blob gas, so a blob cost ≈ 0.0006 ETH at the median and ≈ 0.036 ETH at the peak, while a few kB of calldata cost practically nothing. These numbers move by orders of magnitude; they are a sample, not a forecast.

Order-of-magnitude weekly budget for a near-empty 2-second chain (**estimates [U]**):

| Wallet | Activity | Typical week | Budget to hold |
|---|---|---|---|
| Batcher | 48 tx/day at 150-block channels | < 0.05 ETH on calldata at sampled prices; ≈ 0.2 ETH if forced onto blobs at the median; > 1 ETH/day at the sampled blob peak | 1.0 ETH, alert at 0.3 |
| Proposer | 1 game/hour (`--proposal-interval=3600s`), type 5 bondless **[C]** | < 0.05 ETH | 0.5 ETH, alert at 0.15 |
| Challenger | resolves games, updates anchor | < 0.05 ETH | 1.0 ETH, alert at 0.3 |
| Deployer (one-off) | bootstrap + apply | tutorial says "about 2–3 ETH" for the whole exercise **[C]** | 2.0 ETH + 1.0 ETH for the rehearsal key |

Phase 2 changes the proposer budget: type 9 has a standard init bond of 0.08 ETH per game **[C]**, locked until the game resolves and the DelayedWETH delay passes. At 1 game/hour that is a float of roughly 8–14 ETH. For a testnet set a small bond with `DisputeGameFactory.setInitBond` (docs: "0 is fine for a dev or test chain" **[C]**) and/or propose every 6 h.

Sepolia ETH sources: the tutorial names the Superchain Faucet (0.05 ETH) and the Alchemy, Infura and Paradigm faucets **[C]**; Alchemy's faucet gives 0.1 ETH per address per day **[C]**. Faucets alone will not deliver ~6 ETH quickly; plan for a PoW faucet, a Google Cloud faucet, or a transfer from someone who already holds Sepolia ETH **[U]**.

Fee scalars: op-deployer standard values are `basefeeScalar` 1368 and `blobbasefeeScalar` 801949 **[C]**. They can be changed after launch by the SystemConfig owner with `setGasConfigEcotone(uint32,uint32)` **[C]**. Because the testnet earns nothing meaningful, leave the defaults and revisit for mainnet.

### 2.5 Bridging

- **ETH:** `bridgeETH` / `bridgeETHTo` on `L1StandardBridge`, or a plain ETH transfer from an EOA to the `L1StandardBridge` proxy **[C]**.
- **Existing L1 token → L2:** create the L2 representation with the L2 predeploy `OptimismMintableERC20Factory` `0x4200000000000000000000000000000000000012`, `createOptimismMintableERC20(address l1Token, string name, string symbol)`; then `approve` + `bridgeERC20To` on L1 **[C]**. Fee-on-transfer and rebasing tokens are not supported **[C]**. `bridgeERC20` reverts when called by a contract; contracts and Safes use `bridgeERC20To` **[C]**.
- **New L2-native token → L1:** the bridge is symmetric: the native token is locked in `L2StandardBridge` (`0x4200000000000000000000000000000000000010`) and an `IOptimismMintableERC20` representation whose `remoteToken()` is the L2 token is minted on L1 **[C]**. Create that representation with the chain's **L1** `OptimismMintableERC20Factory` (a per-chain L1 contract, version 1.11.0 in v10; address in op-deployer `state.json`) **[C for the contract's existence; U for the exact call sequence]**. The L2-native token itself needs no special interface.
- **Arbitrary messages (the application's export path):** L2 `L2CrossDomainMessenger.sendMessage(target, message, minGasLimit)` → `L2ToL1MessagePasser` → prove on `OptimismPortal` against a dispute game → wait → `finalizeWithdrawalTransaction`, which relays through the `L1CrossDomainMessenger` proxy **[C]**. Somebody must send the prove and finalize transactions on L1; nothing relays automatically in this direction **[C]**. Stream F delivers a small relayer script. *Addendum: a relayer now exists in the contracts repository, `packages/contracts/script/relay/`; it has run on the local devnet only (section 9.5).*
- **SuperchainERC20 / interop:** not relevant. The interop cluster is for Standard-charter Superchain chains that share an L1 ProxyAdmin owner **[C]**. Keep `useInterop = false`.

### 2.6 Explorer (Blockscout)

Local state: backend checkout reports 10.0.6; env uses `ETHEREUM_JSONRPC_VARIANT=geth`, chain id 741, no rollup settings.

Target **[C]** unless marked:

- Backend: the **optimism** build (`CHAIN_TYPE=optimism` is compile-time; image `ghcr.io/blockscout/blockscout-optimism`), version ≥ v12.1.0 (24 Nov 2026; reads the DisputeGameFactory from config, handles empty `gameCount()`, ignores void proofs). Frontend: matching current `blockscout/frontend` release **[U: exact frontend tag]**.
- Needs an archive L2 node with `debug` — op-reth is archive by default.
- Backend env: `CHAIN_TYPE=optimism`, `INDEXER_OPTIMISM_L1_RPC`, `INDEXER_OPTIMISM_L1_SYSTEM_CONFIG_CONTRACT` (portal, batch inbox, batcher and start block are read from SystemConfig; fallbacks `INDEXER_OPTIMISM_L1_PORTAL_CONTRACT`, `INDEXER_OPTIMISM_L1_START_BLOCK`, `INDEXER_OPTIMISM_L1_BATCH_INBOX`, `INDEXER_OPTIMISM_L1_BATCH_SUBMITTER`), `INDEXER_OPTIMISM_L2_BATCH_GENESIS_BLOCK_NUMBER=0`, `INDEXER_OPTIMISM_L2_WITHDRAWALS_START_BLOCK=1`, `INDEXER_OPTIMISM_L2_MESSAGE_PASSER_CONTRACT=0x4200000000000000000000000000000000000016`, `INDEXER_OPTIMISM_BLOCK_DURATION=2`, `INDEXER_OPTIMISM_L2_HOLOCENE_TIMESTAMP=0`, `INDEXER_OPTIMISM_L2_ISTHMUS_TIMESTAMP=0`, `INDEXER_OPTIMISM_L2_JOVIAN_TIMESTAMP=0`. Do **not** set `INDEXER_OPTIMISM_L1_OUTPUT_ORACLE_CONTRACT` (fault-proof chain from genesis).
- Blobs: `INDEXER_OPTIMISM_L1_BATCH_BLOCKSCOUT_BLOBS_API_URL` (a Blockscout Sepolia instance's `/api/v2/blobs` **[U: exact URL]**) plus `INDEXER_BEACON_RPC_URL`, `INDEXER_BEACON_BLOB_FETCHER_REFERENCE_SLOT=4400000`, `INDEXER_BEACON_BLOB_FETCHER_REFERENCE_TIMESTAMP=1708533600`, `INDEXER_BEACON_BLOB_FETCHER_SLOT_DURATION=12` (Sepolia values from the Blockscout docs).
- Alternative for a chain outside the registry: `INDEXER_OPTIMISM_SUPERCHAIN_CONFIG_FILE_PATH` pointing at a self-written TOML (v12.0.0+); explicit env vars win over the TOML.
- Frontend env: `NEXT_PUBLIC_ROLLUP_TYPE=optimistic`, `NEXT_PUBLIC_ROLLUP_PARENT_CHAIN={"baseUrl":"<Sepolia explorer URL>",…}`, `NEXT_PUBLIC_ROLLUP_L2_WITHDRAWAL_URL=<bridge UI URL>`, `NEXT_PUBLIC_FAULT_PROOF_ENABLED=true`, `NEXT_PUBLIC_ROLLUP_HOMEPAGE_SHOW_LATEST_BLOCKS=true`.
- Whether Blockscout v12.1.0 displays type-5/type-9 super-root games correctly is **[U]**; verify in stream E.

---

## 3. Decisions needed from the owner

| ID | Decision | Options | Recommendation |
|---|---|---|---|
| D1 | Contract release | (a) v10.0.0 / op-deployer v0.10.0; (b) v9.0.0 / op-deployer v0.9.0 | (a) if the v0.10.0 image or binaries exist on deployment day and the rehearsal passes; otherwise (b). v10 gives per-chain withdrawal delays (L1 ProxyAdmin owner can set proof maturity 1–7 d, game finality 12 h–3.5 d) **[C]**, which the testnet benefits from. Both default to the same game type 5. |
| D2 | Lagoon | (a) not at genesis, schedule later; (b) at genesis | (a). Lagoon is interop-centred, its fork page says the spec is not final, and the matching challenger/kona releases were unpublished. Activating it later is a useful rehearsal of a real hard-fork upgrade. |
| D3 | Shared contracts | (a) own `bootstrap superchain` + `bootstrap implementations` (own SuperchainConfig, Guardian, OPCM); (b) Optimism's standard Sepolia OPCM | (a). EDMA is not a Superchain member; with (b) the pause/guardian authority sits with Optimism's Sepolia roles **[U: inferred from the shared SuperchainConfig]**. (a) costs more L1 gas and one more rehearsal step. Fall back to (b) only if (a) blocks the timeline. |
| D4 | Chain id | 741 is registered to "Vention Smart Chain Testnet" (shortName `vsct`). Options: new id; or keep 741 and accept wallet/chainlist collisions and no registry entry | New id, separate ids for testnet and mainnet. `7410`, `7411`, `74100`, `74101`, `741741` had no file in `ethereum-lists/chains` on 2026-12-01 **[C]** (also check for open PRs before choosing). The registry gives an id to the first merged PR and closes later ones **[C]**. |
| D5 | Withdrawal timing on testnet | (a) standard game clock (3.5 d) with v10 minimum delays → ≈ 4 days per withdrawal; (b) shortened clocks via `dangerouslyAllowCustomDisputeParameters` / lower bounds in own implementations | (a) for launch: it is the configuration mainnet will run and needs no non-standard switch. Choose (b) only if testers of the export path cannot live with ≈ 4 days; it is **[U]** which values the contracts accept, so it costs an extra rehearsal. |
| D6 | Block time and gas limit | 2 s is the op-deployer standard. Gas limit: 30M (today's devnet), 40M (OP Mainnet value in the fee docs), 60M (op-deployer constant) | 2 s; 30M, changeable later by the SystemConfig owner with `setGasLimit`. Per-tx cap is 16.7M regardless. |
| D7 | Fault-proof scope for the "testnet done" milestone | (a) phase 1 only (permissioned + challenger + monitoring); (b) phase 1 + phase 2 (permissionless respected) | (b) as the goal, (a) as the acceptance floor. Acceptable for a public testnet: permissioned. Required for mainnet credibility (Stage 1 direction): permissionless with a funded challenger; OP's guidance is ≥ 50 ETH for the challenger and ~50 GB disk on mainnet **[C]**. |
| D8 | Hosting and custody | (a) AWS or GCP VM + cloud KMS + `op-signer`; (b) bare-metal/other VPS + key files readable only by a service user | (a). `op-signer` supports GCP KMS and AWS KMS; its LOCAL provider is marked "DO NOT USE … IN PRODUCTION" **[C]**. (a) is also the mainnet setup, so nothing is thrown away. |
| D9 | Safes | owners and threshold for: L1 ProxyAdmin owner, SystemConfig owner, Guardian, fee-vault recipient | Testnet: one 2-of-3 Safe for L1 ProxyAdmin owner + SystemConfig owner, a separate 1-of-3 or 2-of-3 Guardian Safe (must be able to act fast), fee recipient = the first Safe. Mainnet: separate Safes, higher thresholds, hardware wallets for every signer. |
| D10 | Fee-vault recipients and network | four recipients (base, L1, sequencer, operator); op-deployer defaults: withdrawal network `local` (L2), minimum 10 ETH **[C]** | One L2 treasury address for all four on testnet (see H6 for how to obtain an address that exists on L2). |
| D11 | L1 provider | one paid provider with Sepolia execution RPC **and** beacon API | QuickNode is the provider the OP docs name for beacon access **[C]**; any provider offering both is fine. Free public endpoints (the OP example uses publicnode) only for rehearsal. |
| D12 | Domain | base domain for RPC, explorer, bridge | owner supplies |

**D4 decided, 1 Dec 2026:** testnet chain id **7410**, mainnet chain id **7411**. Both had no entry in `ethereum-lists/chains` when checked that day; open PRs claiming them were not checked. Register 7410 as soon as the testnet RPC is public (stream J).

---

## 4. What a human must provide or do

Rule: agents never generate, read, store or transmit a production private key, seed phrase, KMS credential or provider API key. Agents receive **addresses, URLs and file paths only**. Agents may generate throw-away keys for the local rehearsal (no real L1 involved).

| # | Human action | Hand back to agents |
|---|---|---|
| H1 | Decide D1–D12. | the decisions |
| H2 | Create the hosting account and the VM (section 5.2 sizing), open inbound 80/443 and the two p2p ports only; create an unprivileged `deploy` user for agents (SSH key, docker group **not** granted if D8 = b; see H8). | server hostname/IP, SSH user |
| H3 | Create the L1 provider account; put the execution-RPC URL and beacon URL into the server-side secrets file (`/etc/edma/l1.env`, root-owned) because the URLs contain the API key. | provider name, plan limits, the variable *names* |
| H4 | Create the Safes on Sepolia with hardware-wallet owners (D9). | Safe addresses, owners' addresses, thresholds |
| H5 | Hot keys. D8 = a: create four KMS secp256k1 signing keys (batcher, proposer, challenger, sequencer p2p/unsafe-block signer), grant the VM's instance role sign-only access. D8 = b: generate four keys on the server into root-owned files. | the four **addresses**; KMS key resource names (not secret) |
| H6 | Fee-vault recipient: an address that the team controls **on L2** (an EOA held on a hardware wallet is simplest for testnet; a Safe only after Safe contracts are confirmed on the new L2). | address |
| H7 | Deployer: generate one throw-away EOA; fund it; after the rehearsal passes, run the single deployment script prepared by stream A on the server (it reads the key with a silent prompt; the key never touches disk or agent context). The key has no power after deployment: ownership moves to the roles in the intent **[C]**. | deployer address; afterwards the resulting `state.json` (contains no secrets) |
| H8 | Start/stop of key-bearing services if D8 = b (so agents never need read access to key files). With D8 = a agents may operate all services. | — |
| H9 | Obtain and distribute Sepolia ETH: deployer 2.0, batcher 1.0, proposer 0.5, challenger 1.0, two test-user wallets 0.25 each, each Safe 0.1 for its own transactions. Total ≈ 5.5 ETH. Add a rehearsal budget of ≈ 1 ETH if the Sepolia throw-away rehearsal is run. | funding tx hashes |
| H10 | Sign Safe transactions prepared by agents as Safe Transaction Builder JSON: phase-2 OPCM `upgrade()` (L1 ProxyAdmin owner Safe, delegatecall), `setRespectedGameType` (Guardian Safe), any `SystemConfig` setter. Agents provide calldata, a decoded description and a simulation. | executed tx hashes |
| H11 | DNS: `rpc.<domain>` and `ws.<domain>` → VM (public replica), `explorer.<domain>`, `bridge.<domain>`, `prestates.<domain>` (static file host for the prestate), `status.<domain>` (optional, Grafana behind auth). | record list |
| H12 | Submit the `ethereum-lists/chains` PR prepared by stream J from a company GitHub account (file `_data/chains/eip155-<id>.json`, unique `name` and `shortName`, icon JSON in `_data/icons`, `./gradlew run` green, Prettier-formatted) **[C]**. | PR URL |
| H13 | Create the alert destination (email/Slack/Telegram webhook) and place the webhook URL in the server secrets file. | channel name |

Never to be handed to agents: any private key or seed, KMS credentials, provider API keys/URLs with keys, JWT secrets of running nodes, webhook URLs.

---

## 5. Work breakdown for parallel agents

### 5.1 Streams

`★` = on the critical path. "Starts" says whether the stream can begin before the human checklist is complete.

| ID | Stream | Inputs | Outputs | Definition of done | Depends on | Starts |
|---|---|---|---|---|---|---|
| A ★ | **Intent + genesis + deployment rehearsal** | D1–D6, role addresses (placeholders first) | `deploy/intent.toml`, bootstrap + apply scripts, `genesis.json`, `rollup.json`, recorded `--help` of every pinned binary, `VERSIONS.md` with image digests | Local rehearsal: `op-deployer apply --deployment-target genesis --deploy-mock-sp1-verifier` against a local L1 in Docker produces a chain that the stream-B compose runs end to end with throw-away keys; `rollup.json` shows forks through Karst at 0 and no `lagoon_time`; no unknown-key errors (op-deployer rejects unknown intent keys **[C]**) | — | now |
| B ★ | **Node stack compose + config** | A's artifacts | `compose/` for: sequencer pair (op-reth + op-node), replica pair, op-batcher, op-proposer, op-challenger, op-dispute-mon, blob archiver, optional op-signer; env templates without secrets | All services healthy on the local rehearsal chain; safe and finalized heads advance; a game is created and resolved locally | A (first artifacts) | now |
| C ★ | **Absolute prestate + permissionless game (phase 2)** | final `rollup.json`, `genesis.json`, `state.json` | `chainList.json`, `configs.json`, `depsets.json`; reproducible build log; `0x<hash>.bin.gz` on `prestates.<domain>`; Safe tx JSON for OPCM `upgrade()` and `setRespectedGameType` | Two independent builds give the same hash; `strings` check finds the chain name in the binary; `op-challenger run-trace` logs "Successfully verified output root"; create-game and counter-claim tests pass | A final, B running on Sepolia | prepare now on rehearsal artifacts; final build after real deployment |
| D | **Edge: TLS, rate limiting, method allow-list** | H11 | reverse proxy (proxyd is the OP-documented tool **[C]**, or Caddy/nginx) config | Public RPC answers only the allow-list; per-IP limits enforced; admin/engine ports unreachable from outside (tested from an external host) | B | now (config), after H2 (deploy) |
| E | **Blockscout rollup config** | `state.json` addresses, RPC URLs | upgraded explorer compose + env (section 2.6) | Explorer shows L2 blocks/txs, deposits, withdrawals with status, batches, dispute games | A final, B | now (upgrade against local rehearsal chain) |
| F | **Bridge UI + bridging/relayer scripts** | `state.json` | minimal bridge page (deposit ETH/ERC-20, withdraw: initiate/prove/finalize) on viem `op-stack` with a custom chain definition; token-pair creation scripts for both directions; message-relayer script for the export path | Section 6 tests T1–T4 and T8 pass using only these tools | A final | now (against rehearsal chain) |
| G | **Monitoring + alerting** | H13 | Prometheus + Grafana + alert rules; all `--metrics.enabled` endpoints scraped | Alerts fire in a drill for: unsafe head stalled, safe head lag > 2× channel duration, batcher/proposer/challenger balance below threshold, dispute-mon disagreement, L1 RPC errors, disk > 80 %, sequencing-window proximity | B | now |
| H | **Runbooks** | B, G | start, stop, upgrade (staggered: replica first), key rotation per role, sequencer restart, L1-provider outage, batcher stuck, incident/pause, restore from backup | Each runbook executed once on the rehearsal chain by an agent that did not write it | B | after B's first version |
| I | **Application integration** | chain id, `state.json` | updated hardhat networks, SDK constants, messenger addresses; gas check vs 16.7M cap; list of EIP-7702-sensitive checks | App contracts deploy on the rehearsal chain; export message relays L2→L1 locally | A | now |
| J | **Chain metadata** | D4, URLs | `eip155-<id>.json` + icon JSON for `ethereum-lists/chains`; wallet "add network" snippet; public docs page with RPC/explorer/bridge/contract addresses | CI of the registry repo passes locally | D4, H11 | after D4 |
| K ★ | **Verification harness** | everything | scripts and a signed-off report for section 6 | All tests pass with tx hashes recorded | B on Sepolia | harness now; execution after launch |

### 5.2 Topology and sizing (inputs for B, D, G)

One VM, docker-compose, is acceptable for a testnet: OP's own tutorial runs everything with compose on one host **[C]**; HA sequencing (op-conductor, ≥ 3 nodes) is a mainnet concern **[C]**. Keep the logical separation so that mainnet is a re-deployment, not a redesign:

```
internet ── TLS proxy (rate limit, allow-list) ──► replica op-reth (HTTP/WS)   ──► Blockscout, bridge UI
                                                   replica op-node
                                 p2p (static peer, internal network)
sequencer op-reth  ◄─ engine/JWT ─►  sequencer op-node (--sequencer.enabled, --safedb.path)
     ▲   ▲                               ▲
     │   └── op-batcher ─────────────────┤          op-proposer ──► op-node (super-root RPC)
     │                                              op-challenger ─► op-reth (debug, archive) + op-node + L1 + beacon
 L1 provider (execution + beacon)  ◄── blob archiver (beacon fallback for op-node, challenger, Blockscout)
 Prometheus / Grafana / op-dispute-mon (private)
```

Sizing **[U — engineering estimate, no official figures found]**: 8 vCPU, 32 GB RAM, 500 GB NVMe, Ubuntu LTS, linux/amd64 (amd64 because the prestate build and challenger are best exercised there). Expected growth for a near-empty 2-second chain (43,200 blocks/day): op-reth archive data a few hundred MB per week per node; proofs-history and Blockscout's Postgres are the larger consumers; alert at 80 % disk. The challenger needs ~50 GB free only if it has to run Cannon against invalid claims **[C]**.

Configuration facts for stream B **[C]**:

- op-reth: `node --chain <genesis.json> --datadir … --http --http.api … --ws --authrpc.addr … --authrpc.jwtsecret … `; no separate init step; archive by default. Sequencer: `--rollup.disable-tx-pool-gossip` only in the single-node tutorial layout — with a separate public replica leave tx-pool gossip **on between sequencer and replica** and restrict peers (`--netrestrict`), sequencer flags `--txpool.nolocals --txpool.lifetime 3600 --txpool.disable-transactions-backup`; block building tuned for 2 s: `--builder.deadline=2 --builder.interval=100ms`. Replica: `--rollup.sequencer <sequencer URL>` so `eth_sendRawTransaction` is forwarded. `miner` namespace enabled on the sequencer for batcher throttling.
- op-reth for proofs: the proposer/challenger/withdrawal-proving path needs historical state: either `--rpc.eth-proof-window <blocks>` (enough for a permissioned chain: a few hours) or `--proofs-history` with `--proofs-history.storage-path` and a window ≥ 28 days (default 1,296,000 blocks ≈ 30 days at 2 s), seeded with `op-reth proofs init` before first start (needed for permissionless).
- op-node (sequencer): `--l1`, `--l1.beacon`, `--l1.beacon-fallbacks <archiver>`, `--l1.rpckind`, `--l2 http://op-reth:8551`, `--l2.jwt-secret`, `--l2.enginekind=reth`, `--rollup.config`, `--sequencer.enabled`, `--sequencer.l1-confs=4` (default), `--safedb.path <persistent>` (required by challenger and by single-chain super-root serving; **never restore SafeDB from a snapshot**), `--p2p.no-discovery`, `--p2p.static <replica>`, peer banning off, `--p2p.sequencer.key` **or** `--signer.endpoint/--signer.address/--signer.tls.*`, `--rpc.enable-admin` bound to the internal network only, `--metrics.enabled`. Replica: `--verifier.l1-confs` 10–20.
- op-batcher: `OP_BATCHER_DATA_AVAILABILITY_TYPE=auto`, `OP_BATCHER_BATCH_TYPE=1`, `OP_BATCHER_MAX_CHANNEL_DURATION=150`, `OP_BATCHER_TARGET_NUM_FRAMES=1`, `OP_BATCHER_SUB_SAFETY_MARGIN=300`, `OP_BATCHER_NUM_CONFIRMATIONS=4`, `OP_BATCHER_RESUBMISSION_TIMEOUT=180s`, `OP_BATCHER_WAIT_NODE_SYNC=true`, `OP_BATCHER_CHECK_RECENT_TXS_DEPTH=5`, `OP_BATCHER_COMPRESSION_ALGO=brotli-10`, L2 RPC = sequencer op-reth, rollup RPC = sequencer op-node. Exactly one batcher.
- op-proposer: `OP_PROPOSER_GAME_FACTORY_ADDRESS` (from `state.json`), `OP_PROPOSER_GAME_TYPE=5` (later 9), `OP_PROPOSER_PROPOSAL_INTERVAL=3600s`, `OP_PROPOSER_WAIT_NODE_SYNC=true`, `OP_PROPOSER_ALLOW_NON_FINALIZED=false` (default), and the **super-root RPC** instead of `--rollup-rpc`. The docs name this flag `--superroot-rpcs` on one page, `--supernode-rpcs` / `OP_PROPOSER_SUPERNODE_RPCS` in the flag table and `OP_PROPOSER_SUPERROOT_RPCS` in an example — take the name from `op-proposer --help` of the pinned image. For a single chain the endpoint is the chain's own op-node with SafeDB populated; op-supernode is not required **[C: upgrade-to-super-roots tutorial]**.
- op-challenger: `--game-types` accepts `permissioned, cannon-kona, super-permissioned, super-cannon-kona, zk, …` **[C]**; phase 1 `super-permissioned`, phase 2 `super-permissioned,super-cannon-kona`; `--l1-eth-rpc`, `--l1-beacon`, `--l2-eth-rpc` (archive, `debug`), `--rollup-rpc`, super-root RPC flag (docs disagree: `--superroot-rpc` vs `--supernode-rpc` — check `--help`), `--game-factory-address`, `--datadir` on a persistent volume, rollup config + L2 genesis + depset config flags (`--cannon-kona-rollup-config`, `--cannon-kona-l2-genesis`, `--cannon-kona-depset-config` or the general `--depset-config`; the super-cannon-kona variants are **[U]**), `--cannon-kona-prestates-url https://prestates.<domain>/` (challenger appends `0x<hash>.bin.gz`), `--selective-claim-resolution`, signer flags, `--metrics.enabled`. Its L1 RPC must be fully trusted.
- op-dispute-mon: `OP_DISPUTE_MON_L1_ETH_RPC`, `…_ROLLUP_RPC`, `…_GAME_FACTORY_ADDRESS`, `…_HONEST_ACTORS=<challenger,proposer addresses>`, metrics on 7300; `--superroot-rpc` for super-root games.
- Blob retention: beacon nodes prune blobs after ~18 days **[C]**. Run `base-org/blob-archiver` (named in the OP docs) from day one against the provider's beacon API and give it to op-node as `--l1.beacon-fallbacks`. New replicas can otherwise avoid old blobs by syncing from the sequencer over p2p (`--syncmode=execution-layer`) or from an op-reth datadir snapshot.

RPC exposure (stream D):

- Public (replica only): `eth_*` read methods, `eth_sendRawTransaction`, `eth_getProof` if withdrawal proving from browsers is wanted, `net_version`, `web3_clientVersion`, `eth_chainId`, `eth_config`. WebSocket: `eth_subscribe`.
- **Never public:** engine/auth RPC (8551, JWT); op-node RPC with `admin_*` (the JWT does not protect it; anyone reaching it can call `admin_stopSequencer` **[C]**) and `optimism_*`/super-root RPC; op-reth `admin`, `debug`, `txpool`, `miner`, `trace`; op-batcher and op-proposer admin RPC (`admin_stopBatcher` etc.); op-signer; metrics ports; the sequencer's own HTTP RPC. Bind all of these to an internal Docker network or `127.0.0.1`. Docker-published ports bypass `ufw` **[C]** — publish nothing but 80/443 and p2p.

Sequencer restart and unsafe-head recovery (stream H):

- Orderly stop order: batcher (`admin_stopBatcher`, wait for "Batch Submitter stopped") → proposer → op-node → op-reth with SIGINT so the DB is flushed; start in the order op-reth → op-node → batcher → proposer **[C]**.
- A clean restart keeps the unsafe chain because op-reth persists it; op-node resumes from the engine's head **[U]**. If the sequencer's datadir is lost, every unsafe block not yet batched is gone and replicas reorg to what L1 derives; the exposure is bounded by `max-channel-duration` (30 min at the recommended setting) **[U: inference]**. This is why the replica is not a substitute for a datadir backup and why the channel duration should not be raised to hours on a chain people test against.
- If the sequencer was down longer than the sequencer drift, restart with `--sequencer.recover` ("forces the sequencer to prepare the next L1 origin and create empty L2 blocks") **[C]**. Start stopped with `--sequencer.stopped` and `admin_startSequencer` when a controlled hand-over is needed **[C]**.
- Hard deadline: batches must reach L1 within the 3,600-block sequencing window (12 h) **[C]**. Alert at 2 h of safe-head lag.

Backups: (1) the op-deployer workdir — `intent.toml`, `state.json`, plus the release tag and commit of op-deployer and op-contracts (the docs ask operators to keep these) **[C]**; (2) `genesis.json`, `rollup.json`, the prestate `.bin.gz` and its three config JSONs; (3) compose files and env templates in git; (4) nightly op-reth datadir snapshot of the replica (stop → copy → start) and Postgres dump of Blockscout; (5) op-signer/KMS key identifiers and the mTLS CA. Not backed up: SafeDB (must be rebuilt by derivation), JWT secrets (regenerate), hot keys outside KMS (rotate instead).

### 5.3 What runs where (stream boundaries for this Mac)

On this machine (macOS, Apple Silicon, no Go/Foundry, Docker only):

- Works: every runtime image (all published for `linux/arm64`) — the full local rehearsal chain; op-deployer v0.9.0 image (`linux/arm64`); Blockscout; bridge UI; monitoring; all config authoring. The op-deployer images include `forge` and `anvil` **[C]**, which matters because op-deployer otherwise downloads a pinned Foundry on first use.
- op-deployer macOS binaries exist (`darwin-arm64`), and the OP tutorial itself removes the quarantine attribute with `xattr -dr com.apple.quarantine` **[C]**; that is a human decision, the plan does not depend on it.
- Should run on the amd64 server: the reproducible prestate build (`just reproducible-prestate-kona`, needs Docker and `just`; under emulation on arm64 it is slow and its reproducibility there is **[U]**), op-challenger trace verification (`run-trace`), anything long-running, and every step that touches real keys.
- If op-deployer v0.10.0 remains without image/binaries, building it needs Go + `just` (`cd op-deployer && just build`) — do that in a Linux container, not on the host.

### 5.4 Order and critical path

```
Day 0-1   H1 (decisions, esp. D1 D3 D4 D5)  ─┐
          A local rehearsal ── B on rehearsal ┼─ E F G I start in parallel on the rehearsal chain
Day 2-4   H2-H9 done → A real bootstrap+apply (H7) → B on Sepolia → chain producing blocks      ★
Day 4     K: T1 deposit, T2/T4 withdrawals initiated immediately (clock starts)                 ★
Day 4-8   D E F G on Sepolia; C final prestate build + hosting; H runbooks; J PR
Day 8-9   first withdrawal finalizable (≈ 4 days) → T2, T4, T8 complete                         ★
Day 9-11  C: OPCM upgrade via Safe (H10), challenger tests, switch respected game type to 9     ★
Day 11-16 second withdrawal cycle under the permissionless game → T3 complete; T5–T7; sign-off  ★
```

The critical path is A → real deployment → first withdrawal cycle → phase-2 switch → second withdrawal cycle. Everything else has slack. Under D5(a) the schedule fits 2.5 weeks only if H1–H9 finish in the first three days.

### 5.5 Deployment procedure outline (stream A; commands as documented **[C]**, placeholders in `<>`)

```
# D3 = own shared contracts (omit for the shared Sepolia OPCM)
op-deployer bootstrap superchain   --l1-rpc-url <L1> --private-key <prompted> --artifacts-locator embedded \
    --superchain-proxy-admin-owner <L1 PAO Safe> --guardian <Guardian Safe> --outfile superchain.json
op-deployer bootstrap implementations --l1-rpc-url <L1> --private-key <prompted> --artifacts-locator embedded \
    --superchain-config-proxy <from superchain.json> --upgrade-controller <L1 PAO Safe> --mips-version <see note> \
    --outfile implementations.json          # outputs the OPCM address

op-deployer init --l1-chain-id 11155111 --l2-chain-ids <ID> --workdir .deployer --intent-type standard-overrides
# edit .deployer/intent.toml: opcmAddress, l1ContractsLocator/l2ContractsLocator = "embedded", useInterop = false,
#   fundDevAccounts = false, [[chains]] id, gasLimit, four *FeeVaultRecipient, eip1559 params,
#   [chains.roles] l1ProxyAdminOwner, l2ProxyAdminOwner, systemConfigOwner, unsafeBlockSigner, batcher, proposer, challenger
#   optional [chains.deployOverrides] proofMaturityDelaySeconds / disputeGameFinalityDelaySeconds / faultGameWithdrawalDelay (v0.10.0)
op-deployer apply --workdir .deployer --l1-rpc-url <L1> --private-key <prompted>
op-deployer inspect genesis --workdir .deployer <ID> > genesis.json
op-deployer inspect rollup  --workdir .deployer <ID> > rollup.json
op-deployer verify --l1-rpc-url <L1> --input-file .deployer/state.json --artifacts-locator embedded --verifier blockscout
```

Notes: the docs example uses `--mips-version="2"` while op-deployer v0.10.0's standard constant is `MIPSVersion = 8` — take the value from `--help`/defaults of the pinned version **[U]**. `l2ProxyAdminOwner` is, on standard chains, the L1 owner acting through address aliasing by deposit transactions **[C]**; the value to write into the intent (aliased address vs plain) must be confirmed in the rehearsal **[U]**. Whether `apply` can deploy the shared contracts itself from `[superchainRoles]` (present, commented, in the tutorial intent) instead of the two bootstrap commands is **[U]**. `challenger` in the roles is the permissioned-game challenger (type 5 has no Challenger role on the chains OP lists **[C]**, but the intent requires a non-zero address **[C]**).

Phase 2 outline (stream C) **[C unless marked]**: check out the kona tag matching the chosen prestate; create `chainList.json`, `configs.json` (hardfork times through Karst, addresses from `state.json`, cross-checked on chain with `cast call`), `depsets.json` (self-only: `{"dependencies": {"<ID>": {}}, "overrideMessageExpiryWindow": null}`); `export KONA_CUSTOM_CONFIGS=true KONA_CUSTOM_CONFIGS_DIR=<absolute path>`; `just reproducible-prestate-kona`; read the hash from `prestate-proof.json`; verify with `gunzip -c prestate.bin.gz | strings | grep <chain-name>` and a second clean build; host `0x<hash>.bin.gz`; register game type 9 through `OPContractsManagerV2.upgrade()` delegate-called by the L1 ProxyAdmin owner Safe with the prestate in the game config; set the init bond; run the create-game / counter-claim tests; Guardian Safe calls `AnchorStateRegistry.setRespectedGameType(9)`; set `OP_PROPOSER_GAME_TYPE=9`; all in-flight withdrawals must be re-proven. Which just target / prestate flavour produces the **interop** (super-root) prestate for a custom chain is **[U]** — the documented tutorial covers type 8.

---

## 6. Verification plan

Each test records L1 and L2 transaction hashes in the stream-K report.

| ID | Test | How | Pass |
|---|---|---|---|
| T1 | Deposit L1→L2 (ETH and the L1 ERC-20) | send ETH to the `L1StandardBridge` proxy; `bridgeERC20To` for the token | L2 balance within ~1–3 min; explorer lists the deposit |
| T2 | Withdrawal L2→L1 (ETH), permissioned game | initiate on L2 → wait for a game covering the block → `proveWithdrawalTransaction` → wait game resolution + finality delay, and proof maturity → `finalizeWithdrawalTransaction` | ETH received on L1; explorer shows the status progression |
| T3 | Same after the switch to type 9; plus re-prove of a withdrawal proven before the switch | as T2 | finalized against a type-9 game |
| T4 | L2-native token → L1 and back | create the L1 representation, `bridgeERC20To` on L2, prove/finalize, bridge back | balances reconcile; `deposits` accounting correct |
| T5 | Dispute game lifecycle | `op-challenger list-games`; phase 2: `create-game --game-type …` with a valid root (challenger does not counter, dispute-mon `agree_defender_ahead`), then `move --attack --parent-index 0 --claim 0x00…00` (challenger counters; `list-claims` shows 3 claims) | games resolve `DEFENDER_WINS`; anchor state advances; dispute-mon reports no disagreement |
| T6 | Batch posting cost over 24 h | L1 balance of the batcher at t and t+24 h; count batcher txs; `op_batcher_*` metrics (`blob_used_bytes`, throttle intensity 0) | cadence = one tx per channel duration; cost recorded; weekly projection inside the H9 budget |
| T7 | Deliberate sequencer restart | (a) orderly stop/start per runbook; (b) kill op-node and op-reth containers ungracefully | unsafe head resumes without reorg in (a); in (b) any reorg depth is recorded and safe head catches up; replica follows; batcher resumes without nonce errors |
| T8 | Arbitrary L2→L1 message (the application's export path) | app calls `L2CrossDomainMessenger.sendMessage`; relayer script proves and finalizes; target on L1 checks `xDomainMessageSender` | message executed on L1 exactly once; a deliberately under-gassed message stays retryable and succeeds on replay |
| T8b | *(addendum)* The PoV export itself, with the fixed contracts | `PoVExporter.exportRecord`, `exportAttestors` (also for a record with 16 attestors), then `PoVGate.revoke` and `exportStatus`; `script/relay` proves and finalizes each | `PoVMirror` matches the L2 gate field by field; the revoked record reads REVOKED on L1; `isStatusStale` is false afterwards; gas used inside the mirror is recorded against the exporter's floors (450,000 / 100,000 / 1,200,000); section 9.5 |
| T9 | Explorer completeness | compare explorer lists with on-chain events | deposits, withdrawals, batches, dispute games present and correct |
| T10 | Edge security | from an external host: call `admin_*`, `debug_*`, `engine_*`, op-node RPC, metrics; exceed the rate limit | all refused; limits enforced |
| T11 | Chain config sanity | `rollup.json` forks; `eth_chainId`; `cast call` SystemConfig getters (`gasLimit()`, scalars, `owner()`), portal delays, `respectedGameType()`, role addresses = intent | all match the intent; owners are the Safes |
| T12 | Alert drill | stop the batcher for 2× channel duration; drop a balance below threshold on a test alert rule | alerts delivered |

---

## 7. Path to mainnet (what additionally changes)

- L1 = Ethereum mainnet; real ETH for deployment, batcher, proposer bonds, challenger float (OP guidance ≥ 50 ETH for a permissionless challenger) **[C]**.
- High-availability sequencing: ≥ 3 sequencer nodes with op-conductor in separate failure domains; separate machines for sequencer, public RPC (behind proxyd in `consensus_aware` mode with a method allow-list), archive/internal RPC, challenger **[C]**.
- Own L1 execution + beacon nodes (or two independent providers) and a no-prune beacon or archiver; the challenger's L1 RPC must be trusted.
- Custody: separate Safes with higher thresholds and hardware wallets for L1 ProxyAdmin owner, SystemConfig owner, Guardian; KMS/HSM + op-signer with mTLS for hot keys; documented rotation.
- Standard timings (7-day proof maturity, 3.5-day game clock and finality) unless there is a reason to deviate; no "dangerous" overrides; `fundDevAccounts = false`; non-zero `devFeatureBitmap` blocks a mainnet deployment **[C]**.
- Fee economics: scalars sized to recover batcher spend with a margin; `max-channel-duration` re-tuned to real traffic; operator fee only if accepting a non-standard configuration; fee-vault recipients and withdrawal network decided for real revenue.
- Permissionless proofs live before public launch, with a reproducible prestate anyone can rebuild; op-dispute-mon plus a monitor for withdrawals proven on L1 that were never initiated on L2 (not covered by op-dispute-mon) **[C]**.
- Upgrade process: OP Stack upgrades for chains outside the registry are self-service (`OPContractsManagerV2.upgrade` through the owner Safe, new prestate per kona release, hard-fork times set in the rollup config). Track `docs.optimism.io/notices`. Note op-reth storage v1 end-of-life on 26 Jan 2027 (new datadirs already use v2) **[C]**.
- Audit/review of the generated configuration (op-deployer "has not been audited" **[C]**), chain-id registration for the mainnet id, public docs, incident process and on-call.
- op-deployer `upgrade` only supports contract upgrades up to op-contracts/v5.0.0; later upgrades go through superchain-ops or direct OPCM calls **[C]**.

---

## 8. Sources

All accessed on 2026-12-01.

### 8.1 Sources relied on

| URL | Taken from it |
|---|---|
| https://docs.optimism.io/llms.txt | documentation index; which guides exist |
| https://docs.optimism.io/chain-operators/tutorials/create-l2-rollup (and `/op-deployer-setup`, `/op-reth-setup`, `/op-batcher-setup`, `/op-proposer-setup`, `/op-challenger-setup`, `/code-setup`) | current launch flow; intent example; commands; pinned (older) versions; 2–3 Sepolia ETH; faucets named; admin-RPC exposure warning; Docker bypasses ufw; quarantine command |
| https://raw.githubusercontent.com/ethereum-optimism/optimism/develop/docs/public-docs/create-l2-rollup-example/.example.env | example endpoints (publicnode RPC and beacon), `OP_PROPOSER_GAME_TYPE="0"` |
| https://github.com/ethereum-optimism/optimism/releases (pages 1–3) | release list and dates: op-node v1.21.0, op-reth v2.10.0, op-batcher v1.19.0, op-supernode v1.2.0, kona-node v1.12.0, op-contracts v10.0.0, op-deployer v0.10.0 (25 Nov); op-proposer v1.17.1, op-challenger v1.12.0, op-dispute-mon v1.6.6 (13 Nov); op-deployer v0.9.0, op-contracts v9.0.0 (4 Nov) |
| https://github.com/ethereum-optimism/optimism/releases/tag/op-contracts%2Fv10.0.0 | U22 contents; per-chain delay bounds; messenger gas changes; contract version table |
| https://api.github.com/repos/ethereum-optimism/optimism/releases/tags/op-deployer/v0.10.0 and `…/v0.9.0` | publish timestamps; v0.10.0 has zero assets, v0.9.0 asset names; release bodies (OPCM addresses, breaking changes, "Lagoon has no activation time in the registry") |
| https://github.com/ethereum-optimism/optimism/releases/tag/op-node%2Fv1.21.0 | Lagoon timestamps; breaking changes |
| `https://us-docker.pkg.dev/v2/oplabs-tools-artifacts/images/<name>/manifests/<tag>` and `/tags/list` | platforms `linux/amd64` + `linux/arm64` for op-node, op-reth, op-batcher, op-proposer, op-challenger, op-dispute-mon, op-supernode, op-deployer v0.9.0; op-deployer v0.10.0 tag absent |
| https://raw.githubusercontent.com/ethereum-optimism/optimism/op-deployer/v0.10.0/op-deployer/pkg/deployer/standard/standard.go | standard constants: gas limit 60,000,000; scalars 1368 / 801949; delays and bounds; `DisputeGameType = 5`; game depth/clock values; `MIPSVersion = 8`; `CurrentTag`; default hardfork = latest scheduled on OP Mainnet; vault minimum 10 ETH |
| `…/op-deployer/pkg/deployer/state/deploy_config.go`, `…/state/chain_intent.go`, `…/op-core/forks/forks.go` (same tag) | block time 2, sequencer window 3600, drift 600, channel timeout 300; batch-inbox derivation; `EnableGovernance: false`; vault network `local`; intent keys and validation; fork list ends Jovian, Karst, Lagoon |
| https://docs.optimism.io/chain-operators/tools/op-deployer/overview, `/installation`, `/usage/init`, `/usage/apply`, `/usage/verify`, `/usage/custom-deployments`, `/known-limitations`, `/reference/releases` | tool status ("not audited"); forge/anvil in images; unknown keys rejected; bootstrap commands; verify command; upgrade limitation; versioning rule |
| https://raw.githubusercontent.com/ethereum-optimism/superchain-registry/main/validation/standard/standard-versions-sepolia.toml | OPCM addresses per release; contract versions; the tutorial's OPCM belongs to v4.1.0 |
| `…/validation/standard/standard-prestates.toml` | newest prestate tags and types |
| https://docs.optimism.io/op-stack/protocol/network-upgrades and `/hardforks/{holocene,isthmus,jovian,karst,lagoon}` | fork list, dates, contents, minimum versions, genesis activation rule |
| https://docs.optimism.io/notices/upgrade-22 | U22 schedule; required versions (several "to be published"); guidance for chains outside the registry; app-developer actions; viem version |
| https://docs.optimism.io/notices/archive/upgrade-21 | `OptimismPortal_L1CDMCallFailed`; relay constants; `deleteProvenWithdrawal`; ETHLockbox |
| https://docs.optimism.io/notices/archive/op-geth-deprecation and `/notices/op-reth-storage-v1-deprecation` | op-geth / op-program EOL 2026-05-31; proofs-history options; storage v1 EOL |
| https://docs.optimism.io/op-stack/features/osaka-on-l2 | EIP-7825 cap 16,777,216 and other Osaka EIPs on L2 |
| https://docs.optimism.io/chain-operators/reference/fee-parameters, `/reference/da-footprint`, `/guides/management/fee-vaults` | fee formulas, setters, DA footprint semantics, vault addresses and behaviour |
| https://docs.optimism.io/op-stack/fault-proofs/reference and `/fp-security` | game type numbers; standard bisection and timing values; bond schedule; guardian powers |
| https://docs.optimism.io/chain-operators/tutorials/dispute-games, `/migrating-permissionless`, `/kona-custom-prestate`, `/upgrade-chain-to-super-roots`, https://docs.optimism.io/chain-operators/guides/features/switching-to-kona-proofs | new chains start permissioned; phase-2 procedure; custom prestate build and verification; type 5 bondless, type 9 bond 0.08 ETH; single-chain super-root RPC from op-node with SafeDB; flag names |
| https://docs.optimism.io/chain-operators/guides/configuration/op-challenger-config-guide and `/reference/challenger-configuration` | challenger requirements (archive L2 RPC, SafeDB), game-type names, signer flags |
| https://docs.optimism.io/chain-operators/guides/configuration/proposer | proposer flags; "9, or 5 for a permissioned chain"; flag-name discrepancy |
| https://docs.optimism.io/chain-operators/guides/configuration/batcher, `/guides/features/blobs`, https://docs.optimism.io/use-cases/tune-batcher-costs | batcher policy, channel duration, throttling, example config, DA switching |
| https://docs.optimism.io/node-operators/guides/management/blobs | ~18-day blob retention; `--l1.beacon-fallbacks`; archiver options; QuickNode named |
| https://docs.optimism.io/node-operators/reference/op-node-config, `/guides/configuration/execution-clients`, `/tutorials/node-from-docker`, `/guides/configuration/supernode-setup` | op-node flags; supported execution clients; replica compose pattern; supernode not needed for one chain |
| https://docs.optimism.io/chain-operators/guides/management/key-management, https://docs.optimism.io/op-stack/protocol/privileged-roles, https://github.com/ethereum-optimism/infra/tree/main/op-signer | hot vs cold roles; role powers; L2 ProxyAdmin via aliasing; op-signer providers, mTLS, config |
| https://docs.optimism.io/chain-operators/guides/management/network-architecture, `/best-practices`, `/operations`, `/launch-paths`, https://docs.optimism.io/chain-operators/tools/chain-monitoring | topology, tx-pool flags, stop/start order, artifacts to keep, op-dispute-mon config and alerts |
| https://docs.optimism.io/app-developers/guides/bridging/standard-bridge, `/tutorials/bridging/standard-bridge-standard-token`, `/standard-bridge-custom-token`, https://docs.optimism.io/op-stack/bridging/withdrawal-flow | bridge mechanics both directions, factory address and signature, limitations, withdrawal steps |
| https://docs.optimism.io/op-stack/interop/explainer | who can join the interop cluster |
| https://docs.blockscout.com/setup/env-variables/backend-envs-chain-specific, https://docs.blockscout.com/setup/deployment/rollup-deployment, https://github.com/blockscout/blockscout/releases, https://raw.githubusercontent.com/blockscout/frontend/main/docs/ENVS.md, https://docs.optimism.io/chain-operators/tools/explorer | Blockscout OP env variables, Sepolia beacon reference values, v12.1.0 notes, frontend rollup variables |
| https://raw.githubusercontent.com/ethereum-lists/chains/master/_data/chains/eip155-741.json and https://github.com/ethereum-lists/chains | 741 = "Vention Smart Chain Testnet"; registration rules; candidate ids returned 404 |
| https://ethereum-sepolia-rpc.publicnode.com (`eth_feeHistory`, `eth_blobBaseFee`, `eth_gasPrice`) | fee sample of 2026-12-01 |
| https://www.alchemy.com/faucets/ethereum-sepolia (via search result) | 0.1 ETH per address per day |
| Workspace (read only): `optimism` git log/status/diff, `optimism/.devnet/rollup.json`, `edma-contracts/packages/contracts/hardhat.config.js`, `edma-explorer/envs/*.env`, `blockscout/mix.exs` | "today" column; hard-coded 741; solc/evm settings; Blockscout 10.0.6 |

### 8.2 Not verified (memory, inference or unresolved contradictions in the sources)

1. Release years: GitHub release pages show day and month only; "2026" is taken from the API timestamps of the op-deployer releases and from the dated notices.
2. That op-deployer v0.10.0 activates exactly "through Karst, no Lagoon" at genesis. Basis: the default-fork code plus a comment in the release body ("Lagoon has no activation time in the registry"); op-node v1.21.0 does carry a Lagoon time for OP Mainnet. Read the generated `rollup.json` before deploying.
3. op-proposer v1.17.1 and op-challenger v1.12.0 working against op-contracts v10.0.0 with game types 5/9 on a Karst chain. The U22 notice lists newer proposer/challenger releases as "to be published" for Lagoon chains; no statement was found for a non-Lagoon v10 chain.
4. Exact flag names for the super-root RPC on op-proposer and op-challenger (docs contradict each other), the super-cannon-kona-specific prestate/rollup/genesis/depset flags, and `--mips-version` for `bootstrap implementations`.
5. How to build the interop (super-root, type 9) kona prestate for a chain outside the registry; the documented custom procedure targets type 8.
6. That with the shared Sepolia OPCM the Guardian/pause authority belongs to Optimism's Sepolia roles; that `apply` can deploy shared contracts from `[superchainRoles]`; the L1 gas cost of `bootstrap implementations`.
7. The correct `l2ProxyAdminOwner` value (aliased vs plain address) and whether Safe contracts exist on a fresh op-deployer L2 (OP Stack preinstalls page was not read).
8. Whether `deployOverrides` accepts `faultGameMaxClockDuration` / `faultGameClockExtension` with `dangerouslyAllowCustomDisputeParameters`, and which shortened values the contracts accept (D5 option b). OP Sepolia's own delay values were not checked.
9. Exact call sequence for creating the L1 representation of an L2-native token with the L1 `OptimismMintableERC20Factory` (existence of the per-chain L1 factory is confirmed; the procedure is inferred from the symmetric bridge description). Predeploy address of `L2CrossDomainMessenger` (`0x4200000000000000000000000000000000000007`) is from memory.
10. All machine sizes, disk-growth figures and weekly ETH budgets (engineering estimates; the fee sample is one moment in time). No official hardware requirements for op-reth/op-node were found on the pages read.
11. Sequencer restart behaviour (unsafe chain preserved across a clean op-reth restart; reorg bounded by channel duration after datadir loss) — inference; must be measured in T7. `admin_stopSequencer` semantics are from memory (only `admin_startSequencer` is documented on the page read).
12. Beacon-node requirements after PeerDAS (supernode needed to serve full blobs) — not covered by the pages read; the plan avoids the question by using a provider plus an archiver. Whether `base-org/blob-archiver` is maintained and works against post-Fusaka beacon APIs was not checked.
13. Sepolia ETH in quantity: PoW faucet, Google Cloud faucet and their limits were not confirmed; Infura/Paradigm/Superchain faucet limits are as stated by the OP tutorial only.
14. Blockscout: exact frontend release tag; image name/tag of the optimism backend for v12.1.0; the Sepolia blobs-API URL; correct display of super-root (type 5/9) games; use of `ETHEREUM_JSONRPC_VARIANT=geth` against op-reth.
15. Safe{Wallet} availability on Sepolia and the Transaction Builder workflow (standard practice, not re-checked).
16. `viem/op-stack` support for proving against super-root games on a custom chain (the U22 notice only gives a minimum version for the OP/Unichain migration).
17. That reproducible prestate builds are unreliable under arm64 emulation (no platform statement in the docs).
18. Nethermind as an alternative execution client is listed as supported by the docs but was not evaluated; kona-node was excluded on the strength of its own release notes.
19. Open pull requests in `ethereum-lists/chains` claiming the candidate chain ids were not checked.

---

## 9. Addendum: deploying the protocol contracts on the testnet (after the internal review of 2026-12-01)

Sections 1 to 8 are about the chain. This section is about the EDMA contracts that are deployed on it (stream I). The internal review of 2026-12-01 changed constructors and added setup steps without which the deployed system does nothing: a schema cannot be created, no attestation is accepted, no buyback can be opened, no serial is accepted. The reference for the contracts is `EDMA_L2_Specification.md` (draft 0.6); for the script, the header of `packages/contracts/script/Deploy.s.js`.

Marking in this section: **[R]** = read in the contracts or in `script/lib/deploy.js` / `script/Deploy.s.js` / `hardhat.config.js` on 2026-12-01 at about 14:05 EET, while those scripts were still being changed by another work stream; **[N]** = not established, needs a decision or a check. Nothing here was run.

### 9.1 What the deployment now has to set

| What | Who can do it | Without it | In the deploy script **[R]** |
|---|---|---|---|
| Register each shared fact type (`BILL_OF_LADING`, `METER_WINDOW`, `REGISTRY_SERIAL`) and allow the trade and energy applications for them | network admin | no global schema can be created | done |
| **Register every purpose of each shared fact type** (`registerFactPurpose`) **before** the schema that uses it: ON_BOARD, CUSTOMS, ARRIVAL_QA, DELIVERY on `BILL_OF_LADING`; ETT_MINT on `METER_WINDOW`; GRO_ISSUE and CLE_BIND on `REGISTRY_SERIAL` | network admin | `setSchema` reverts `SchemaPurposeNotRegistered`. Registration is permanent | done, before the schemas |
| **Approve every attestor key for the fact type it attests** (`setFactTypeAttestor`), in addition to the application admitting it (`admitAttestor`) | network admin approves; application owner admits | every claim fails with `E_ATTESTOR_NOT_NETWORK_APPROVED` | done only for the demo attestors, and those only on local chains. **On the testnet the script admits and approves nobody**: real attestors are admitted and approved afterwards, by the Safe (section 9.3) |
| `BurnReserve` constructor: `maxBuybackAmount`, `buybackWindow`, **`periodCap`, `periodLength`**, with `maxBuybackAmount ≤ periodCap` and `buybackWindow ≤ periodLength` | deployer | the constructor reverts | from `BURN_MAX_BUYBACK_EDSD` (default 50,000), `BURN_BUYBACK_WINDOW_SECONDS` (default 7 days), `BURN_PERIOD_CAP_EDSD` (default 50,000, or the buyback bound if larger), `BURN_PERIOD_SECONDS` (default 30 days) |
| **The reserve's price bound** (`setMinEdmPerEdsd`): least EDM per EDSD a buyback may be closed at | burn admin | `openBuyback` reverts `PriceBoundNotSet` | from `BURN_MIN_EDM_PER_EDSD`; no default on a public network |
| **Registry allow-list** of the energy application (`setRegistryAllowed`) | energy admin | carbon claims and serial bindings revert `RegistryNotAllowed` | from `ENERGY_REGISTRIES` (default I-REC, VERRA, GOLD-STANDARD; the id of NAME is `keccak256("registry.NAME")`) |
| **Energy-programme allow-list** (`setEnergyProgramme`) | energy admin | a CLE can only be minted unlabelled | from `ENERGY_PROGRAMMES` (default REC, I-REC, GO; the id of NAME is `keccak256("NAME")`) |
| `FeeRouter(admin, adminDelay)`: now under the same admin rules as the other contracts | deployer | — | done |
| The EDM token address | deployer | — | `EDM_ADDRESS`, required on a public network (no mock EDM is deployed there). **[N]** which token: there is no bridged EDM on the testnet until stream F creates one (section 2.5) |

The default values in the right-hand column are the script's, not decisions. The owner has not fixed the testnet's admin delay, price bound, period cap and length, or the registry and programme lists (specification O-12, O-14).

### 9.2 The admin must be a Safe with a non-zero delay: what the script enforces

Decision D-17 names a multisig (Safe) as admin. The contracts cannot check that, and their constructors accept a zero delay. The check is in the deploy script **[R]**. On any chain other than 741 and Hardhat's 31337 it refuses the deployment, before sending anything, when:

1. `ADMIN_DELAY` is 0 or unset;
2. the final admin (`ADMIN_ADDRESS`, or the deployer if it is not given) has no code on the L2, unless `ALLOW_EOA_ADMIN=1` is set;
3. the demo attestors would be admitted (`EDMA_DEMO_ATTESTORS=true`);
4. `EDM_ADDRESS` is not given;
5. `BURN_MIN_EDM_PER_EDSD` is not given.

It also refuses a guardian that is the same account as the admin. `test/deploy/Deploy.test.js` tests the five refusals (not run for this addendum).

What this does and does not give:

- The check is "the admin address has code", not "the admin is a Safe". Any contract passes. `ALLOW_EOA_ADMIN=1` switches the check off. Whoever runs the deployment must confirm that `ADMIN_ADDRESS` is the intended Safe.
- **The Safe must exist on the L2 (chain 7410)**, because that is where the protocol contracts live and where the script looks for code. Section 8.2 item 7 lists as not verified whether Safe contracts exist on a fresh op-deployer L2, and H6 says "a Safe only after Safe contracts are confirmed on the new L2". This has to be settled before the contracts can be deployed with the rails on: **[N]**.
- The deployer key wires everything as admin and only then starts the hand-over: `beginDefaultAdminTransfer` on `EDSD`, `FeeRouter`, `TradeSettlement`, `BurnReserve` and `EnergyApplication`, `transferNetworkAdmin` on `PoVRegistry`, and `transferApplication` of both applications (to `APP_OWNER_ADDRESS`, default the admin). **Until the Safe accepts, the deployer key is still the admin of everything.** The five `acceptDefaultAdminTransfer` calls are possible only after `ADMIN_DELAY` seconds; `acceptNetworkAdmin` and the two `acceptApplication` calls have no delay.
- `EnergyLedger` and `EnergyCertificate` keep the deployer as their immutable admin; its one power (naming the energy application) is used up during the deployment.
- Without `OPERATOR_ADDRESS` the deployer key keeps the operator roles of `TradeSettlement`, `EnergyApplication` and `BurnReserve` and the EDSD redeemer role after the hand-over. One `GUARDIAN_ADDRESS` receives the registry's guardian role and every `PAUSER_ROLE`. `TREASURY_ADDRESS` and `GUARDIAN_ADDRESS` have no default on a network with a single configured key.

### 9.3 Steps after the script, for the Safe (additions to section 4)

| # | Human action | Hand back |
|---|---|---|
| H14 | Decide and give to the deployment: `ADMIN_ADDRESS` (the L2 Safe), `ADMIN_DELAY`, `TREASURY_ADDRESS`, `GUARDIAN_ADDRESS`, `OPERATOR_ADDRESS`, `EDM_ADDRESS`, `BURN_MIN_EDM_PER_EDSD`, the three other reserve limits, the registry and programme lists. | the values (addresses and numbers; no keys) |
| H15 | After the deployment and after `ADMIN_DELAY`: from the Safe, `acceptDefaultAdminTransfer` on the five contracts, `PoVRegistry.acceptNetworkAdmin`, and `acceptApplication` for the trade and the energy application. Agents prepare the transactions as Safe Transaction Builder JSON with a simulation. | executed tx hashes; then `defaultAdmin()`, `networkAdmin()` and `applicationOwner()` read back |
| H16 | For each real attestor: `admitAttestor` (application owner) and `setFactTypeAttestor` for each shared fact type it attests (network admin). Both are the Safe after H15. | attestor addresses, organisation ids, roles |
| H17 | Fund the relayer key on Sepolia (section 9.5) and, when one exists, the keeper. | funding tx hashes |

Two consequences for whoever produces attestations on the testnet **[R]**: an attestation must be signed with the address of the consumer contract (`TradeSettlement` or `EnergyApplication` of this deployment), and its `issuedAt` must not be earlier than the block time at which the attestor was admitted. Attestations made for the devnet, or before admission, fail.

### 9.4 Verification additions (section 6)

- T11 (chain config sanity) gains a contracts part: `defaultAdmin()` of the five contracts and `networkAdmin()` equal the Safe; `defaultAdminDelay()` equals the intended delay; `minEdmPerEdsd()`, `periodCap()`, `periodLength()`, `maxBuybackAmount()` and `buybackWindow()` equal the intended values; every purpose reads `isFactPurposeRegistered`; the allowed registries and programmes read true. The deploy script reads its own wiring back at the end (`verifyWiring`) **[R]**; that the read-back covers each of these was not checked line by line.
- T8b in section 6.

### 9.5 Exported records on Sepolia: real delays

On the local devnet the whole export path took 59 seconds, because the devnet's dispute game has no challenge clock (`script/relay/README.md`). On Sepolia a record, and a revocation, reach `PoVMirror` only after the delays the testnet is deployed with:

- With the standard OP Stack values (game clock 3.5 days, game finality delay 3.5 days, proof maturity 7 days) the relayer's README gives **about 7 days** from proposal to finalization.
- With the minimum delays that op-contracts v10 allows per chain (section 1, R1; D1, D5) this plan estimates **at least 4 days**.
- Before either, the export must wait for the proposer's next proposal covering its L2 block (`--proposal-interval`, 1 hour in section 5.2) and for the batcher's channel.

Which of these applies is decision D5 together with D1. The relayer reads the values from the contracts and prints them.

What follows for the plan:

- **A revocation takes as long as a record.** A record exported while VALID and revoked on L2 one hour later reads VALID on L1 for days. Any L1 consumer tested on the testnet must be tested with that in mind (the example escrow's `releaseDelay`).
- **Nothing sends revocations by itself.** A keeper is needed: watch `RecordRevoked`, call `PoVExporter.exportStatus` for records where `isStatusStale` is true, relay. For the testnet a scheduled run of the relayer (`--all-pending --no-wait`, hourly) after a script that sends the stale statuses is enough. Who runs it and who pays the L1 gas in the long term is open (specification O-20) **[N]**.
- **Run the relayer from a scheduler, not as a week-long process**; all its state is on chain.
- **Check the relayer against the deployed release first.** Its ABI fragments are those of the October 2024 contracts; the README names the views that moved to the `AnchorStateRegistry` in later releases. `--status` exercises every read without sending anything. Section 2.3 lists the messenger changes of v9/v10 (a failed L1 call now reverts the finalization and stays retryable; changed relay gas constants), which change what the relayer sees on a failed message **[N]**.
- **Re-measure the exporter's gas floors** against the L1 messenger of the deployed release. They are constants in `PoVExporter` (450,000 / 100,000 / 1,200,000), sized from a mock; the only measurement through a real messenger is from the devnet with the earlier contracts. If a floor is too low on the deployed release, the fix is a new exporter and mirror.
- **L1 gas of one export**, from the devnet: prove about 215,000; finalize 244,000 to 449,000 used, with gas limits of 1.1 to 2.1 million needed; plus about 214,000 once per game if the relayer has to resolve it. Add this to the H9 budget for however many exports the test plan contains.
- **A pause of the rollup's L1 contracts stops every export, revocations included.** On EDMA's own testnet the pause belongs to the Guardian Safe (D3, D9). The alert drill (T12) should include: pause, revoke a record on L2, observe that L1 still reads VALID, unpause, relay.
- The archive requirement of the L2 node (section 5.2) also serves the relayer: it asks `eth_getProof` at the game's L2 block, which is minutes to hours old.

### 9.6 Order within the schedule (section 5.4)

The contracts can be deployed as soon as the chain produces blocks and the L2 Safe exists. Because the first export needs days to arrive, send it on the same day as T2 and T4 (day 4), and send the revocation of T8b immediately after the first record is finalized, so that both cycles fit before sign-off.

