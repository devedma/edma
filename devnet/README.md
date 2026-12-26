# Local devnet

Everything needed to rebuild the local EDMA devnet (L1 chain 900, L2 chain 741, Blockscout) that
is not part of an upstream repository. The devnet itself runs from two third-party checkouts that
sit **next to** this repository; this directory saves what was changed in them and the script
that drives them.

| file | what it is |
| --- | --- |
| `devnet-reset.sh` | wipes the devnet and builds a new chain, deploys the EDMA contracts, optionally runs the demo and the relayer |
| `optimism-ops-bedrock.patch` | local modifications of the Optimism monorepo checkout (`git diff`) |
| `blockscout.patch` | local modifications of the Blockscout checkout (`git diff`) |

## Layout the script expects

```
<workspace>/
  devnet-reset.sh          the same script as devnet/devnet-reset.sh here (see "Two copies")
  optimism/                Optimism monorepo, at the commit below, with optimism-ops-bedrock.patch applied
  blockscout/              Blockscout, at the commit below, with blockscout.patch applied
  edma-contracts/          this repository
  edma-explorer/           the EDMA explorer UI (its frontend/src/deployments.json receives the addresses)
```

## Upstream commits the patches apply to

| checkout | repository | commit | what it is |
| --- | --- | --- | --- |
| `optimism/` | `https://github.com/ethereum-optimism/optimism.git` | `2c24e652161187f3e30045eac1e176e6b53c469d` | 8 Oct 2024; `git describe --tags` prints `op-batcher/v1.9.4` |
| `blockscout/` | `https://github.com/blockscout/blockscout.git` | `d62abc175ce089ab9968d3979aa67748c1b23945` | 16 Mar 2026, 39 commits after tag `v10.0.1` |

Trust the hashes, not the descriptions. Both hashes were read with
`git rev-parse HEAD` on 1 Dec 2026, and on that day both patches reverse-applied cleanly to the
working trees (`git apply --check -R`), i.e. each patch is exactly the difference between the
commit and what runs.

What the patches change:

- **optimism**: L2 chain id 901 → 741 (deploy config template, batch inbox address, the name of
  the state dump in `bedrock-devnet`), governance token named EDM, every published port of
  `ops-bedrock/docker-compose.yml` bound to `127.0.0.1`, `restart: unless-stopped` on the
  services, the L2 WebSocket port published (9546), `op-geth` pinned to image tag
  `v1.101408.0`, and `allow_address_this = true` in `foundry.toml`.
- **blockscout**: RPC URLs and chain id of the devnet (L2 on `host.docker.internal:9545`,
  WebSocket 9546, chain 741), EDMA network name and branding in the frontend environment, the
  two services that cannot run on the devnet (the NFT media handler and the user-ops indexer) put
  behind the compose profiles `nft-media` and `user-ops`, published ports 80 / 4000 / 4001 / 4002 bound to `127.0.0.1`.
  `edma-explorer/setup.sh` makes these edits too (idempotently); the patch records their result.

Neither patch contains a secret. The only key-like strings in them are unchanged context lines of
upstream files: Blockscout's public default `SECRET_KEY_BASE` and the name of the devnet's
`test-jwt-secret.txt`. The devnet's accounts are the well-known public test mnemonic
(`test test … junk`); nothing here must ever be used on a public network.

## Docker only

On the development Mac, Gatekeeper blocks prebuilt binaries and native Node modules, so **nothing
is run on the host** except Docker, `jq`, `curl`, `git` and bash. No Go, no Foundry, no Node.
Do not remove the quarantine attribute from anything; run the tool in a container instead.

- Genesis generation: `op-node` and `eth2-testnet-genesis` images (built by the script).
- Hardhat (compile, test, deploy, demo): `scripts/docker-hardhat.sh`, which uses the dependencies
  installed in the Docker volume `edma-contracts-work`. The reset script creates and fills that
  volume (`npm install` in a `node:22` container) when it is missing.
- Relayer: `packages/contracts/script/relay/run.sh`.
- SDK build: `packages/sdk/scripts/build.sh`.

## Recreate the devnet on a clean machine

1. Install Docker Desktop (with the compose plugin), `jq`, `curl`, `git`. Start Docker.
2. Create the workspace and clone:

   ```bash
   mkdir edma-l2 && cd edma-l2
   git clone <this repository> edma-contracts
   git clone <the EDMA explorer repository> edma-explorer
   git clone https://github.com/ethereum-optimism/optimism.git
   git -C optimism checkout 2c24e652161187f3e30045eac1e176e6b53c469d
   git clone https://github.com/blockscout/blockscout.git
   git -C blockscout checkout d62abc175ce089ab9968d3979aa67748c1b23945
   ```

3. Apply the saved modifications:

   ```bash
   git -C optimism   apply "$PWD/edma-contracts/devnet/optimism-ops-bedrock.patch"
   git -C blockscout apply "$PWD/edma-contracts/devnet/blockscout.patch"
   ```

4. **State dumps (the one step this directory cannot do).** The reset script does not generate
   the chain state; it reuses three files in `optimism/.devnet/`:
   `allocs-l1.json` (about 1 MB), `allocs-l2-granite.json` (about 9.4 MB) and `addresses.json`.
   They are produced by `make devnet-allocs` in `optimism/` (after the patch, so that the L2
   chain id is 741), which **needs Foundry** and therefore cannot run on the development Mac.
   They are git-ignored upstream and are not saved in this repository. Either copy the three
   files from a machine that has them, or generate them once on a Linux machine or in a container
   with Foundry at the version the monorepo pins (`versions.json` in the checkout). This has not
   been done in a container here: treat it as unverified.
5. Run the reset. The first run builds the devnet images (several minutes) and installs the
   contract dependencies into the Docker volume:

   ```bash
   bash edma-contracts/devnet/devnet-reset.sh --demo --relay
   ```

   The script puts a copy of itself at `<workspace>/devnet-reset.sh` on its first run.

Options: `--no-contracts`, `--no-explorer`, `--no-mirror` (no L1 step: no `PoVMirror`, no bridge
tokens, EDM is the fallback `MockBridgedEDM`), `--demo` (the end-to-end demo and the 16-attestor
export), `--relay` (after the demo, relay every pending L2→L1 message — exports, the `L2EDM` burn
report and, with USDvf open, the demo's USDvf withdrawal to `L1EDSD` — check the mirror against the
gate, and check on L1 that `L1EDMBurnLedger.burnedOnL2()` equals `L2EDM.totalBurned()` and, with
USDvf open, that `L1EDSD.totalSupply()` equals `L2StandardBridge.deposits(EDSD, L1EDSD)`).

`EDSD_TRANSFERS=closed|open` (default `closed`, decision D-30): closed deploys USDvf with its
transfers closed (only participants the admin admitted receive it; the treasury and BurnReserve are
admitted at deployment) and no `L1EDSD`; the demo then shows the bridge-out and a transfer to an
outsider refused. `open` opens transfers during the deployment and deploys `L1EDSD` as before D-30.
Run of 2 Dec 2026 (closed, from `e66e3cd`): every step passed on the first attempt. Run again on
3 Dec 2026 from `0b5d214` (contracts with D-31): 278 wiring checks, demo 34 checks, 16-attestor
export 5 checks, 8 messages relayed, every step passed on the first attempt.

With the L1 step the deployment also builds the bridges on the devnet's own StandardBridge
(`L1StandardBridgeProxy` of `optimism/.devnet/addresses.json`): a stand-in L1 EDM
(`StandInL1EDM`, its whole supply with the deployer) and `L1EDMBurnLedger` on L1, `L2EDM` on L2
as the EDM of `BurnReserve` (bought EDM is burned in supply), and (`EDSD_TRANSFERS=open` only)
`L1EDSD` on L1. They are listed
in the `bridge` section of `addresses.json`. The header of the script describes each. The script checks every
prerequisite before it destroys anything, and when a step fails it says what state the devnet is
in.

What a successful run leaves behind:

- L1 RPC `http://localhost:8545` (chain 900), L2 RPC `http://localhost:9545` (chain 741,
  WebSocket 9546), Blockscout on `http://localhost` (API on 4000). All ports on `127.0.0.1` only.
- `deployments/devnet/addresses.json` (also copied to `edma-explorer/frontend/src/deployments.json`),
  and with `--demo`: `demo-log.json`, `export-max-log.json`; with `--relay`: `relay-log.json`.

The L1 beacon chain cannot recover after the devnet has been stopped for roughly two days or
more: run the reset again (it destroys only local demo state).

## Two copies of `devnet-reset.sh`

The workspace is not a repository, so the script is saved here; the copy at the workspace root is
the one people run. They must be the same file. The script enforces that itself, before it
destroys anything:

- when the two copies differ, the copy that is running is copied over the other one (`cp -p`);
- unless the other copy is **newer**: then the run stops and names the file to run or copy.

So after editing either copy, just run it. To sync without resetting the devnet:

```bash
cp -p devnet-reset.sh edma-contracts/devnet/devnet-reset.sh      # from the workspace root
```

## Keeping the patches current

On every run the reset script compares `git diff` of each checkout with the saved patch and
prints a warning when they differ. Refresh with:

```bash
git -C optimism   diff > edma-contracts/devnet/optimism-ops-bedrock.patch
git -C blockscout diff > edma-contracts/devnet/blockscout.patch
```

If a checkout's `HEAD` moved, update the commit hash in the table above as well
(`git -C <checkout> rev-parse HEAD`). Untracked files of the checkouts (backups such as `*.bak`,
Blockscout's database directories, `optimism/.devnet/`) are not part of a `git diff` and are not
saved.
