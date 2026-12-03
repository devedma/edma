#!/bin/bash
# ═══════════════════════════════════════════════════════════════
# EDMA L2 devnet — full reset
# ═══════════════════════════════════════════════════════════════
# Wipes the local devnet and brings up a brand-new chain:
#   1. fresh L1 + L2 genesis (chain 900 / 741)
#   2. L1, L2, op-node, op-batcher, op-proposer
#   3. the EDMA contracts, deployed and wired: the PoV core, EDSD (USDvf), FeeRouter,
#      BurnReserve (on L2EDM, a period cap and a price bound), TradeSettlement,
#      the energy contracts and PoVExporter on L2, and PoVMirror on L1
#      (exporter and mirror wired to each other through the devnet's
#      cross-domain messengers); the purposes of the shared fact types
#      registered and the demo attestors approved for them by the network.
#      The bridges, through the devnet's StandardBridge: a stand-in L1 EDM and
#      L1EDMBurnLedger on L1, L2EDM on L2 (EDM bridged from L1, burned for
#      real by BurnReserve), and (EDSD_TRANSFERS=open only) L1EDSD on L1 (USDvf on Ethereum,
#      "USD Verified (bridged)"). EDSD_TRANSFERS=closed|open, default closed (decision D-30).
#      Without the L1 step (--no-mirror) EDM is the fallback MockBridgedEDM
#   4. Blockscout, re-indexing from block 0
#
# TWO COPIES of this script exist and are kept identical by the script itself:
#   <workspace>/devnet-reset.sh                        (next to optimism/, blockscout/, ...)
#   <workspace>/edma-contracts/devnet/devnet-reset.sh  (saved in the EDMA repository)
# Either can be run; it finds the workspace from its own location. Before
# anything is destroyed the copy that runs is copied over the other one when
# they differ — unless the other one is NEWER, in which case the run stops and
# says which file to run or copy. edma-contracts/devnet/README.md explains how
# to recreate the whole devnet on a clean machine.
#
# When it is needed: the L1 beacon chain cannot recover after the devnet
# has been stopped for a long time. This happened after a stop of about
# 2 days; the limit estimated from the beacon inactivity leak is roughly
# 2–3 days. A shorter stop normally recovers by itself.
#
# What it does NOT do: it does not regenerate the chain state. It reuses
# the pre-generated state dumps in optimism/.devnet/ (allocs-l1.json,
# allocs-l2-granite.json, addresses.json). Only the genesis timestamp of
# the deploy-config template is applied; any other change to
# deploy-config/devnetL1-template.json is NOT picked up. Regenerating
# the allocs needs 'make devnet-allocs' in optimism/, which needs Foundry.
#
# Host requirements: Docker (daemon running, with the compose plugin),
# jq, curl and git. Go, Foundry and Node are not needed on the host:
# genesis generation and the contract deployment run in containers.
# Written for macOS with Docker Desktop (bash 3.2 compatible).
#
# The contracts are deployed with edma-contracts/scripts/docker-hardhat.sh,
# which runs Hardhat in a container using the dependencies installed in
# the Docker volume 'edma-contracts-work'. If that volume is missing or
# incomplete it is created and filled here (npm install, needs internet)
# before anything is destroyed.
#
# All prerequisites are checked before anything is destroyed.
#
# Usage:  bash devnet-reset.sh [--no-contracts] [--no-explorer] [--no-mirror] [--demo] [--relay]
#   --no-contracts  do not deploy the EDMA contracts (the address files
#                   then point at addresses with no code)
#   --no-mirror     do not deploy PoVMirror on L1; the exporter's mirror
#                   stays unset and records cannot be exported
#   --demo          after everything is up, run the end-to-end demo
#                   (edma-contracts/packages/contracts/script/demo.js):
#                   a trade order settled across four milestones, an energy
#                   flow (meter window, ETT, CLE, serial binding), a
#                   buyback-and-burn, seven protections shown live as
#                   rejections, two records exported and one of them revoked;
#                   with the bridges (unless --no-mirror): the buyback's EDM
#                   deposited from L1 and burned in supply, the burn counter
#                   reported towards L1, and (EDSD_TRANSFERS=open only)
#                   5,000 USDvf bridged to L1EDSD and a LOCKED balance refused
#                   by the bridge; with USDvf closed (the default, D-30) the
#                   bridge-out is shown refused instead;
#                   then (unless --no-mirror) script/demo-export-max.js:
#                   one record with the maximum of 16 attestors, exported
#   --relay         after the demo, run the L2→L1 relayer for every pending
#                   message (script/relay/run.sh -- --all-pending: exports,
#                   the L2EDM burn report and, EDSD_TRANSFERS=open only, the
#                   USDvf withdrawal to L1EDSD) and wait until the mirror on L1
#                   matches the gate (a few minutes: it waits for the proposer
#                   and the devnet's proof delays); then check on L1 that
#                   L1EDMBurnLedger.burnedOnL2 equals L2EDM.totalBurned and,
#                   open only, that L1EDSD's supply equals the USDvf the L2
#                   bridge escrows for it.
#                   Needs --demo; cannot be combined with --no-mirror
#   --no-explorer   do not reset Blockscout; it is stopped instead, since
#                   its database only matches the old chain
# ═══════════════════════════════════════════════════════════════
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SELF="$HERE/$(basename "${BASH_SOURCE[0]}")"
# The workspace: this directory, or two levels up when this is the copy saved in
# edma-contracts/devnet/.
if [ "$(basename "$HERE")" = "devnet" ] && [ -d "$HERE/../packages/contracts" ]; then
  ROOT="$(cd "$HERE/../.." && pwd)"
else
  ROOT="$HERE"
fi
TOP_COPY="$ROOT/devnet-reset.sh"
REPO_COPY="$ROOT/edma-contracts/devnet/devnet-reset.sh"
MONO="$ROOT/optimism"
OPS="$MONO/ops-bedrock"
DEVNET="$MONO/.devnet"
CFG_DIR="$MONO/packages/contracts-bedrock/deploy-config"
CONTRACTS="$ROOT/edma-contracts"
EXPLORER_UI="$ROOT/edma-explorer/frontend"
BLOCKSCOUT="$ROOT/blockscout/docker-compose"
OP_NODE_IMAGE="us-docker.pkg.dev/oplabs-tools-artifacts/images/op-node:devnet"
GENESIS_TOOL_IMAGE="eth2-testnet-genesis:v0.10.0"
DEPLOY_IMAGE="node:22"
DEPS_VOLUME="edma-contracts-work"   # node_modules for Hardhat; the name is fixed in docker-hardhat.sh
HARDHAT_RUNNER="$CONTRACTS/scripts/docker-hardhat.sh"
DEPLOYER="0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
ADDR_FILE="$CONTRACTS/deployments/devnet/addresses.json"
DEMO_LOG_FILE="$CONTRACTS/deployments/devnet/demo-log.json"
EXPORT_MAX_LOG_FILE="$CONTRACTS/deployments/devnet/export-max-log.json"
RELAY_LOG_FILE="$CONTRACTS/deployments/devnet/relay-log.json"
RELAY_OUTPUT_FILE="$CONTRACTS/deployments/devnet/relay-output.txt"
RELAY_RUNNER="$CONTRACTS/packages/contracts/script/relay/run.sh"
PATCH_DIR="$CONTRACTS/devnet"
UI_ADDR_FILE="$EXPLORER_UI/src/deployments.json"

DO_CONTRACTS=true
DO_EXPLORER=true
DO_DEMO=false
DO_RELAY=false
DO_MIRROR=true
L1_MESSENGER=""
L1_BRIDGE=""
# The twelve L2 contracts the deploy script must report (keys of .contracts in addresses.json).
EDMA_CONTRACTS="PoVRegistry OneClaimLedger PoVGate EDSD FeeRouter TradeSettlement BurnReserve EDM EnergyLedger EnergyCertificate EnergyApplication PoVExporter"
for arg in "$@"; do
  case "$arg" in
    --no-contracts) DO_CONTRACTS=false ;;
    --no-explorer)  DO_EXPLORER=false ;;
    --no-mirror)    DO_MIRROR=false ;;
    --demo)         DO_DEMO=true ;;
    --relay)        DO_RELAY=true ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done
if $DO_DEMO && ! $DO_CONTRACTS; then
  echo "--demo needs the contracts: it cannot be combined with --no-contracts" >&2
  exit 2
fi
if $DO_RELAY && ! $DO_DEMO; then
  echo "--relay relays the exports of the demo: it needs --demo" >&2
  exit 2
fi
if $DO_RELAY && ! $DO_MIRROR; then
  echo "--relay needs PoVMirror on L1: it cannot be combined with --no-mirror" >&2
  exit 2
fi

# ─── Error handling ───────────────────────────────────────────
# STEP  = what is running now (named in the failure message)
# STATE = what the devnet looks like if the script dies right now
STEP="startup"
STATE="nothing was changed — the existing devnet is untouched"
TMP=""

on_exit() {
  rc=$?
  trap - EXIT
  if [ "$rc" -ne 0 ]; then
    {
      echo
      echo "═══════════════════════════════════════════════════════════"
      echo "  ✗ devnet reset FAILED (exit $rc)"
      echo "    step:  $STEP"
      echo "    state: $STATE"
      echo "═══════════════════════════════════════════════════════════"
    } >&2
  fi
  if [ -n "$TMP" ] && [ -d "$TMP" ]; then rm -rf "$TMP" || true; fi
  exit "$rc"
}
trap on_exit EXIT
trap 'echo >&2; echo "  interrupted" >&2; exit 130' INT TERM

step() { STEP="$*"; echo; echo "── $* ──"; }

die() { echo "  ✗ $*" >&2; exit 1; }

# run_logged <label> <command...>
# Runs the command with all output captured. Silent on success; on failure
# prints the last 30 lines of its output and returns the command's status
# (which ends the script through set -e).
run_logged() {
  local label="$1" log rc
  shift
  log="$TMP/step.log"
  if "$@" >"$log" 2>&1; then
    return 0
  else
    rc=$?
  fi
  {
    echo "  ✗ $label failed (exit $rc). Last lines of its output:"
    tail -n 30 "$log" | sed 's/^/      /'
  } >&2
  return "$rc"
}

rpc() { # rpc <port> <method> [params-json]
  curl -s -m 5 -X POST -H 'content-type: application/json' \
    --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$2\",\"params\":${3:-[]}}" "127.0.0.1:$1"
}

# True when the dependency volume holds what docker-hardhat.sh needs: hardhat, the toolbox,
# OpenZeppelin v5 and dotenv under node_modules (docker-hardhat.sh mounts the volume at /deps
# and uses /deps/node_modules; here the same directory is /work/node_modules).
deps_volume_ok() {
  docker run --rm -v "$DEPS_VOLUME":/work "$DEPLOY_IMAGE" sh -c '
    test -d /work/node_modules/hardhat &&
    test -d /work/node_modules/@nomicfoundation/hardhat-toolbox &&
    test -d /work/node_modules/dotenv &&
    grep -q "\"version\": \"5\\." /work/node_modules/@openzeppelin/contracts/package.json
  ' >/dev/null 2>&1
}

# Install the contract dependencies into the volume. Only the package manifests are copied:
# docker-hardhat.sh reads the sources from the repository, never from the volume.
populate_deps_volume() {
  docker run --rm -v "$CONTRACTS":/src:ro -v "$DEPS_VOLUME":/work -w /work "$DEPLOY_IMAGE" bash -c '
    set -e
    cd /src
    for f in package.json package-lock.json packages/*/package.json; do
      [ -f "$f" ] || continue
      mkdir -p "/work/$(dirname "$f")"
      cp "$f" "/work/$f"
    done
    cd /work
    npm install --no-audit --no-fund
    # hardhat.config.js requires dotenv; older manifests did not declare it.
    [ -d node_modules/dotenv ] || npm install --no-save --no-audit --no-fund dotenv
  '
}

# Keep the two copies of this script identical (see the header). The copy that runs wins,
# unless the other one is newer: then nothing is done and the run stops.
sync_script_copies() {
  local self other
  if [ "$SELF" -ef "$REPO_COPY" ]; then self="$REPO_COPY"; other="$TOP_COPY"; else self="$SELF"; other="$REPO_COPY"; fi
  [ -d "$(dirname "$other")" ] || { echo "  ⚠ $(dirname "$other") does not exist: this script is not saved there" >&2; return 0; }
  if [ ! -f "$other" ]; then
    cp -p "$self" "$other"
    echo "  ✓ saved a copy of this script as ${other#$ROOT/}"
    return 0
  fi
  cmp -s "$self" "$other" && return 0
  if [ "$other" -nt "$self" ]; then
    die "the two copies of this script differ and the other one is newer: ${other#$ROOT/}
    Run that one, or make them equal first:  cp -p '$other' '$self'"
  fi
  cp -p "$self" "$other"
  echo "  ✓ this script was newer than ${other#$ROOT/}: copied over it (the two copies are kept identical)"
}

# Warn (never fail) when the local modifications of a third-party checkout are no longer what
# is saved in edma-contracts/devnet/<patch>: the saved patch must then be refreshed.
check_saved_patch() { # check_saved_patch <checkout-dir> <patch-file-name>
  local repo="$1" patch="$PATCH_DIR/$2"
  [ -d "$repo/.git" ] || return 0
  if [ ! -f "$patch" ]; then
    echo "  ⚠ $2 is missing in edma-contracts/devnet/. Save it:  git -C '$repo' diff > '$patch'" >&2
    return 0
  fi
  if ! git -C "$repo" diff 2>/dev/null | cmp -s - "$patch"; then
    echo "  ⚠ the local modifications of ${repo#$ROOT/} differ from edma-contracts/devnet/$2." >&2
    echo "    Refresh the saved patch (and the commit hash in edma-contracts/devnet/README.md if HEAD moved):" >&2
    echo "      git -C '$repo' diff > '$patch'" >&2
  fi
}

wait_rpc() { # wait_rpc <port> <name> <compose-service>
  local i
  for i in $(seq 1 60); do
    if rpc "$1" eth_chainId 2>/dev/null | grep -q result; then echo "  ✓ $2 RPC up on :$1"; return 0; fi
    sleep 1
  done
  echo "  ✗ $2 RPC did not come up on :$1 within 60s. Last container log lines:" >&2
  docker compose logs --no-log-prefix --tail 20 "$3" 2>&1 | sed 's/^/      /' >&2 || true
  return 1
}

# ─── 0. Prerequisites (nothing is destroyed before these pass) ─
step "Check prerequisites"
missing=""
for tool in docker jq curl git; do
  command -v "$tool" >/dev/null 2>&1 || missing="$missing $tool"
done
[ -z "$missing" ] || die "missing on this machine:$missing  (install them and re-run)"
docker info >/dev/null 2>&1 || die "the Docker daemon is not reachable — start Docker Desktop and re-run"
docker compose version >/dev/null 2>&1 || die "'docker compose' (the compose plugin) is not available"

for f in allocs-l1.json allocs-l2-granite.json addresses.json; do
  [ -s "$DEVNET/$f" ] || die "missing $DEVNET/$f (needs 'make devnet-allocs' in optimism/, which requires Foundry)"
done
for f in "$CFG_DIR/devnetL1-template.json" "$OPS/docker-compose.yml" "$OPS/l1-generate-beacon-genesis.sh"; do
  [ -f "$f" ] || die "missing $f"
done
jq -e . "$CFG_DIR/devnetL1-template.json" >/dev/null 2>&1 || die "$CFG_DIR/devnetL1-template.json is not valid JSON"

if $DO_CONTRACTS; then
  for f in "$CONTRACTS/package.json" "$CONTRACTS/packages/contracts/package.json" \
           "$CONTRACTS/packages/contracts/hardhat.config.js" \
           "$CONTRACTS/packages/contracts/script/Deploy.s.js" \
           "$CONTRACTS/packages/contracts/script/lib/common.js" \
           "$CONTRACTS/packages/contracts/script/lib/deploy.js" "$HARDHAT_RUNNER"; do
    [ -f "$f" ] || die "missing $f (needed to deploy the contracts; or pass --no-contracts)"
  done
  if $DO_DEMO; then
    for f in "$CONTRACTS/packages/contracts/script/demo.js" \
             "$CONTRACTS/packages/contracts/script/lib/demo.js" \
             "$CONTRACTS/packages/contracts/script/demo-export-max.js" \
             "$CONTRACTS/packages/contracts/script/lib/export-max.js" \
             "$CONTRACTS/packages/contracts/script/lib/evidence.js"; do
      [ -f "$f" ] || die "missing $f (needed for --demo)"
    done
  fi
  if $DO_RELAY; then
    for f in "$RELAY_RUNNER" "$(dirname "$RELAY_RUNNER")/relay.js" "$(dirname "$RELAY_RUNNER")/lib.js"; do
      [ -f "$f" ] || die "missing $f (needed for --relay)"
    done
  fi
  [ -d "$(dirname "$ADDR_FILE")" ]    || die "missing directory $(dirname "$ADDR_FILE")"
  [ -d "$(dirname "$UI_ADDR_FILE")" ] || die "missing directory $(dirname "$UI_ADDR_FILE")"
  if $DO_MIRROR; then
    # PoVMirror is deployed on L1 against the devnet's L1CrossDomainMessenger (a proxy fixed in the state dump).
    L1_MESSENGER="$(jq -r '.L1CrossDomainMessengerProxy // ""' "$DEVNET/addresses.json")"
    [[ "$L1_MESSENGER" =~ ^0x[0-9a-fA-F]{40}$ ]] \
      || die "no L1CrossDomainMessengerProxy address in $DEVNET/addresses.json (needed for PoVMirror; or pass --no-mirror)"
    # The bridge tokens are deployed against the devnet's L1StandardBridge (a proxy fixed in the state dump).
    L1_BRIDGE="$(jq -r '.L1StandardBridgeProxy // ""' "$DEVNET/addresses.json")"
    [[ "$L1_BRIDGE" =~ ^0x[0-9a-fA-F]{40}$ ]] \
      || die "no L1StandardBridgeProxy address in $DEVNET/addresses.json (needed for the bridge tokens; or pass --no-mirror)"
  fi
  # The deploy script refuses this variable (the burn reserve is now a contract it deploys).
  [ -z "${BURN_RESERVE_ADDRESS:-}" ] || die "BURN_RESERVE_ADDRESS is set in the environment; it is no longer supported — unset it and re-run"
  # docker-hardhat.sh passes the deployment variables of the caller's environment through to
  # Deploy.s.js. The devnet is deployed with the defaults, and the checks below and the demo
  # rely on them (deployer = admin = operator, default treasury and guardian, the stand-in L1 EDM
  # and its L2EDM, no delay).
  for v in ADMIN_ADDRESS ALLOW_EOA_ADMIN ADMIN_DELAY TREASURY_ADDRESS GUARDIAN_ADDRESS OPERATOR_ADDRESS \
           REDEEMER_ADDRESS ALLOW_EXPORTER_WITHOUT_MIRROR \
           APP_OWNER_ADDRESS EDM_ADDRESS BURN_MAX_BUYBACK_EDSD BURN_BUYBACK_WINDOW_SECONDS BURN_PERIOD_CAP_EDSD \
           BURN_PERIOD_SECONDS BURN_MIN_EDM_PER_EDSD ENERGY_REGISTRIES ENERGY_PROGRAMMES EDMA_DEMO_ATTESTORS \
           EDMA_L1_RPC_URL EDMA_L1_MESSENGER EDMA_L1_DEPLOYER_KEY EDMA_L2_MESSENGER EDMA_L2_RPC_URL \
           L1_STANDARD_BRIDGE L2_STANDARD_BRIDGE L1_EDM_ADDRESS L2_EDM_NAME L2_EDM_SYMBOL EDM_BURN_LEDGER \
           L1_EDSD_NAME L1_EDSD_SYMBOL L1_EDSD_ADMIN_ADDRESS L1_EDSD_GUARDIAN_ADDRESS L1_EDSD_ADMIN_DELAY \
           EDSD_ADDRESS BRIDGE_L2_DEPLOYER_KEY BRIDGE_DEV_INDEX EDMA_ADDRESSES EDMA_BRIDGE_ADDRESSES; do
    [ -z "${!v:-}" ] || die "$v is set in the environment: it would change the devnet deployment, which is made with the defaults — unset it and re-run"
  done
fi
# USDvf closed loop (D-30): EDSD_TRANSFERS=closed (default) deploys USDvf closed and no L1EDSD;
# EDSD_TRANSFERS=open opens it during the deployment and deploys L1EDSD as before D-30.
EDSD_TRANSFERS="${EDSD_TRANSFERS:-closed}"
case "$EDSD_TRANSFERS" in closed|open) ;; *) die "EDSD_TRANSFERS must be closed or open, got: $EDSD_TRANSFERS" ;; esac
export EDSD_TRANSFERS
if $DO_EXPLORER; then
  [ -f "$BLOCKSCOUT/docker-compose.yml" ] || die "missing $BLOCKSCOUT/docker-compose.yml (run edma-explorer/setup.sh once, or pass --no-explorer)"
fi

sync_script_copies
check_saved_patch "$MONO" optimism-ops-bedrock.patch
check_saved_patch "$ROOT/blockscout" blockscout.patch

TMP="$(mktemp -d "${TMPDIR:-/tmp}/edma-devnet-reset.XXXXXX")"
echo "  ✓ docker, jq, curl, git, state dumps and configs present"

# ─── 1. Images (still nothing destroyed) ──────────────────────
step "Docker images"
cd "$OPS"
if ! docker image inspect "$OP_NODE_IMAGE" >/dev/null 2>&1; then
  echo "  building devnet images (first run takes several minutes)..."
  GIT_COMMIT="$(git -C "$MONO" rev-parse HEAD)" || die "cannot read the git commit of $MONO"
  GIT_DATE="$(git -C "$MONO" show -s --format=%ct)" || die "cannot read the git commit date of $MONO"
  docker compose build \
    --build-arg GIT_COMMIT="$GIT_COMMIT" \
    --build-arg GIT_DATE="$GIT_DATE" \
    l1 l1-bn l1-vc l2 op-node op-proposer op-batcher
fi
if ! docker image inspect "$GENESIS_TOOL_IMAGE" >/dev/null 2>&1; then
  echo "  building beacon genesis tool image..."
  docker build -q -t "$GENESIS_TOOL_IMAGE" - <<'EOF'
FROM golang:1.22-alpine AS b
RUN apk add --no-cache git gcc musl-dev && go install github.com/protolambda/eth2-testnet-genesis@v0.10.0
FROM alpine:3.20
COPY --from=b /go/bin/eth2-testnet-genesis /usr/local/bin/
EOF
fi
if $DO_CONTRACTS && ! docker image inspect "$DEPLOY_IMAGE" >/dev/null 2>&1; then
  echo "  pulling $DEPLOY_IMAGE (used to deploy the contracts)..."
  run_logged "docker pull $DEPLOY_IMAGE" docker pull "$DEPLOY_IMAGE"
fi
echo "  ✓ images present"

# ─── 1b. Contract dependencies (still nothing destroyed) ──────
if $DO_CONTRACTS; then
  step "Contract dependencies (Docker volume $DEPS_VOLUME)"
  if deps_volume_ok; then
    echo "  ✓ volume $DEPS_VOLUME has hardhat, the toolbox, OpenZeppelin v5 and dotenv"
  else
    echo "  volume $DEPS_VOLUME is missing or incomplete: installing dependencies (npm install, a few minutes)..."
    run_logged "installing contract dependencies into volume $DEPS_VOLUME (npm install)" populate_deps_volume
    deps_volume_ok || die "npm install finished, but volume $DEPS_VOLUME still lacks hardhat, @nomicfoundation/hardhat-toolbox, @openzeppelin/contracts v5 or dotenv under node_modules"
    echo "  ✓ dependencies installed into volume $DEPS_VOLUME"
  fi
fi

# ─── 2. Tear down the old chain ───────────────────────────────
step "Remove old chain"
STATE="old chain partly or fully removed, new chain NOT running — fix the problem above and re-run this script"
# Blockscout's database only matches the chain that is about to be deleted,
# so it must not keep serving. It is brought back (empty) in the last step,
# unless --no-explorer was given.
if [ -f "$BLOCKSCOUT/docker-compose.yml" ]; then
  cd "$BLOCKSCOUT"
  run_logged "stopping Blockscout (docker compose down)" docker compose down
  cd "$OPS"
  echo "  ✓ Blockscout stopped"
fi
run_logged "removing the old chain (docker compose down -v)" docker compose down -v --remove-orphans
rm -rf "$DEVNET/genesis-l1.json" "$DEVNET/genesis-l1.ssz" "$DEVNET/genesis-l2.json" \
       "$DEVNET/rollup.json" "$DEVNET/tranches"
echo "  ✓ old chain data and genesis removed"

# ─── 3. L1 genesis ────────────────────────────────────────────
step "Generate L1 genesis"
TS=$(printf '0x%x' "$(date +%s)")
jq --arg ts "$TS" '.l1GenesisBlockTimestamp=$ts' "$CFG_DIR/devnetL1-template.json" > "$TMP/devnetL1.json"
mv "$TMP/devnetL1.json" "$CFG_DIR/devnetL1.json"
run_logged "L1 execution genesis (op-node genesis l1)" \
  docker run --rm -v "$MONO":/work -w /work/op-node "$OP_NODE_IMAGE" op-node genesis l1 \
    --deploy-config /work/packages/contracts-bedrock/deploy-config/devnetL1.json \
    --l1-allocs /work/.devnet/allocs-l1.json \
    --l1-deployments /work/.devnet/addresses.json \
    --outfile.l1 /work/.devnet/genesis-l1.json
[ -s "$DEVNET/genesis-l1.json" ] || die "op-node genesis l1 reported success but wrote no $DEVNET/genesis-l1.json"
run_logged "L1 beacon genesis (eth2-testnet-genesis)" \
  docker run --rm -v "$MONO":/work -w /work/ops-bedrock "$GENESIS_TOOL_IMAGE" \
    sh l1-generate-beacon-genesis.sh
# Informational only: absence of this line must not stop the script.
grep "eth2 genesis at" "$TMP/step.log" | sed 's/^/  /' || true
[ -s "$DEVNET/genesis-l1.ssz" ] || die "beacon genesis reported success but wrote no $DEVNET/genesis-l1.ssz"
echo "  ✓ L1 genesis written (timestamp $TS)"

# ─── 4. Start L1 ──────────────────────────────────────────────
step "Start L1"
run_logged "starting L1 (docker compose up l1 l1-bn l1-vc)" docker compose up -d l1 l1-bn l1-vc
wait_rpc 8545 L1 l1

# ─── 5. L2 genesis + start the rollup ─────────────────────────
step "Generate L2 genesis and start the rollup"
STATE="old chain removed; new L1 is running but the L2 / rollup is NOT — fix the problem above and re-run this script"
run_logged "L2 genesis (op-node genesis l2)" \
  docker run --rm --network ops-bedrock_default -v "$MONO":/work -w /work/op-node "$OP_NODE_IMAGE" op-node genesis l2 \
    --l1-rpc http://l1:8545 \
    --deploy-config /work/packages/contracts-bedrock/deploy-config/devnetL1.json \
    --l2-allocs /work/.devnet/allocs-l2-granite.json \
    --l1-deployments /work/.devnet/addresses.json \
    --outfile.l2 /work/.devnet/genesis-l2.json \
    --outfile.rollup /work/.devnet/rollup.json
[ -s "$DEVNET/genesis-l2.json" ] || die "op-node genesis l2 reported success but wrote no $DEVNET/genesis-l2.json"
[ -s "$DEVNET/rollup.json" ]     || die "op-node genesis l2 reported success but wrote no $DEVNET/rollup.json"
run_logged "starting L2 (docker compose up l2)" docker compose up -d l2
wait_rpc 9545 L2 l2
run_logged "starting op-node, op-proposer, op-batcher" docker compose up -d op-node op-proposer op-batcher

printf "  waiting for L2 blocks"
n="0x0"
l2_ok=false
for _ in $(seq 1 60); do
  # A failed request (node still starting) must not end the script: retry.
  n=$(rpc 9545 eth_blockNumber 2>/dev/null | jq -r '.result // "0x0"' 2>/dev/null) || n="0x0"
  [[ "$n" =~ ^0x[0-9a-fA-F]+$ ]] || n="0x0"
  if [ $((n)) -ge 5 ]; then l2_ok=true; break; fi
  printf "."; sleep 2
done
echo
if ! $l2_ok; then
  echo "  ✗ L2 did not reach block 5 within 120s (last seen: block $((n))). Last op-node log lines:" >&2
  docker compose logs --no-log-prefix --tail 20 op-node 2>&1 | sed 's/^/      /' >&2 || true
  exit 1
fi
echo "  ✓ L2 at block $((n))"

# ─── 6. EDMA contracts ────────────────────────────────────────
if $DO_CONTRACTS; then
  step "Deploy EDMA contracts"
  STATE="new chain is running (L1 :8545, L2 :9545) but the EDMA contracts are NOT deployed; edma-contracts/deployments/devnet/addresses.json and edma-explorer/frontend/src/deployments.json still hold the OLD addresses; Blockscout is stopped — fix the problem above and re-run this script"
  DEPLOY_DIR="$TMP/deploy"   # mounted writable into the container; the deploy script writes addresses.json here
  mkdir -p "$DEPLOY_DIR"
  echo "  compiling and deploying in a container (a few minutes)..."
  # docker-hardhat.sh --devnet joins the devnet's Docker network and forwards 127.0.0.1:9545 → l2:8545,
  # so the edma_devnet network of hardhat.config.js works unchanged. The deploy script waits for every
  # transaction, reads every address and role back from chain and exits non-zero if anything is off.
  # With the two EDMA_L1_* variables it also deploys PoVMirror on L1 (reached as l1:8545 on the same
  # Docker network, with the deployer's key) and wires exporter ↔ mirror; with L1_STANDARD_BRIDGE the
  # bridge tokens: StandInL1EDM + L1EDMBurnLedger on L1 and L2EDM on L2 before BurnReserve, and
  # L1EDSD on L1 after EDSD.
  if $DO_MIRROR; then
    run_logged "contract deployment (docker-hardhat.sh --devnet -- run script/Deploy.s.js, with PoVMirror and the bridge tokens on L1)" \
      bash "$HARDHAT_RUNNER" --devnet --out "$DEPLOY_DIR" \
        --env EDMA_L1_RPC_URL=http://l1:8545 --env "EDMA_L1_MESSENGER=$L1_MESSENGER" \
        --env "L1_STANDARD_BRIDGE=$L1_BRIDGE" \
        -- run script/Deploy.s.js --network edma_devnet
  else
    run_logged "contract deployment (docker-hardhat.sh --devnet -- run script/Deploy.s.js)" \
      bash "$HARDHAT_RUNNER" --devnet --out "$DEPLOY_DIR" -- run script/Deploy.s.js --network edma_devnet
  fi
  # Informational only: absence of these lines must not stop the script.
  grep -E "^ +→ " "$TMP/step.log" | sed 's/^ */  /' || true
  grep -E "^Deployment complete" "$TMP/step.log" | sed 's/^/  /' || true

  NEW_ADDRS="$DEPLOY_DIR/addresses.json"
  [ -s "$NEW_ADDRS" ] || die "the deploy script exited 0 but wrote no addresses.json into $DEPLOY_DIR"
  jq -e --arg d "$DEPLOYER" --arg names "$EDMA_CONTRACTS" '
      .chainId == 741
      and ((.deployer // "") | ascii_downcase) == ($d | ascii_downcase)
      and (. as $f | $names | split(" ")
           | all(. as $n | ($f.contracts[$n] // null) | type == "string" and test("^0x[0-9a-fA-F]{40}$")))
      and ((.trade.burnReserve // "") | ascii_downcase) == ((.contracts.BurnReserve // "-") | ascii_downcase)
      and ((.accounts.guardian // "") | test("^0x[0-9a-fA-F]{40}$"))
      and ((.accounts.admin // "") | ascii_downcase) == ($d | ascii_downcase)
      and .accounts.pendingAdmin == null
      and .fees.milestone.rateBps == 50 and .fees.milestone.cumulativeCapBps == 150
      and ((.burn.minEdmPerEdsd // "0") | test("^[1-9][0-9]*$"))
      and ((.burn.periodCap // "0") | test("^[1-9][0-9]*$"))
      and ((.trade.factPurposes // []) | length) == 4 and ((.energy.factPurposes // []) | length) == 3
      and ((.trade.attestors // []) | length) == 4 and ((.energy.attestors // []) | length) == 3
      and ([.trade.attestors[], .energy.attestors[]] | all((.factTypes // []) | length > 0))
      and ((.energy.registries // {}) | length) > 0 and ((.energy.programmes // {}) | length) > 0
    ' "$NEW_ADDRS" >/dev/null 2>&1 \
    || die "the deploy script wrote an addresses.json that is not a chain-741 deployment by $DEPLOYER with the twelve contracts ($EDMA_CONTRACTS), the default fee terms, a price bound, the fact purposes and the network-approved demo attestors: $(tr -d '\n' < "$NEW_ADDRS" | cut -c1-300)"
  # The address file must describe THIS chain: every contract has code on the new L2.
  for name in $EDMA_CONTRACTS; do
    addr="$(jq -r --arg n "$name" '.contracts[$n]' "$NEW_ADDRS")"
    code="$(rpc 9545 eth_getCode "[\"$addr\",\"latest\"]" | jq -r '.result // "0x"')" || code="0x"
    [ "${#code}" -gt 2 ] || die "$name has no code at $addr on the new L2 (:9545)"
  done
  if $DO_MIRROR; then
    # The mirror lives on L1 and the exporter on L2 must point at it.
    MIRROR_ADDR="$(jq -r '.export.mirror // ""' "$NEW_ADDRS")"
    [[ "$MIRROR_ADDR" =~ ^0x[0-9a-fA-F]{40}$ ]] || die "the deploy script reported no PoVMirror address (.export.mirror) although the L1 was given"
    code="$(rpc 8545 eth_getCode "[\"$MIRROR_ADDR\",\"latest\"]" | jq -r '.result // "0x"')" || code="0x"
    [ "${#code}" -gt 2 ] || die "PoVMirror has no code at $MIRROR_ADDR on the new L1 (:8545)"
    echo "  ✓ PoVMirror on L1 at $MIRROR_ADDR, wired to PoVExporter"
    # The bridge tokens: L2EDM is the reserve's EDM, the three L1 contracts have code on L1.
    jq -e --arg b "$L1_BRIDGE" --arg t "$EDSD_TRANSFERS" '
        (.bridge | type) == "object"
        and ((.bridge.l1StandardBridge // "") | ascii_downcase) == ($b | ascii_downcase)
        and ((.bridge.L2EDM // "") | ascii_downcase) == ((.contracts.EDM // "-") | ascii_downcase)
        and .burn.edmKind == "L2EDM" and .burn.edmIsMock == false
        and ([.bridge.L1EDM, .bridge.L1EDMBurnLedger] | all(type == "string" and test("^0x[0-9a-fA-F]{40}$")))
        and .bridge.edm.l1TokenIsStandIn == true
        and .closedLoop.transfersOpen == ($t == "open")
        and (if $t == "open"
             then ((.bridge.L1EDSD // "") | test("^0x[0-9a-fA-F]{40}$")) and .bridge.edsd.guardianGranted == true
             else .bridge.L1EDSD == null and .bridge.edsd == null end)
      ' "$NEW_ADDRS" >/dev/null 2>&1 \
      || die "the deploy script wrote no complete bridge section (L1EDSD, the stand-in L1 EDM, L1EDMBurnLedger on L1; L2EDM as the reserve's EDM): $(jq -c '.bridge' "$NEW_ADDRS" | cut -c1-300)"
    L1_NAMES="L1EDM L1EDMBurnLedger"; [ "$EDSD_TRANSFERS" = open ] && L1_NAMES="L1EDSD $L1_NAMES"
    for name in $L1_NAMES; do
      addr="$(jq -r --arg n "$name" '.bridge[$n]' "$NEW_ADDRS")"
      code="$(rpc 8545 eth_getCode "[\"$addr\",\"latest\"]" | jq -r '.result // "0x"')" || code="0x"
      [ "${#code}" -gt 2 ] || die "$name has no code at $addr on the new L1 (:8545)"
    done
    echo "  ✓ bridges: L2EDM $(jq -r '.bridge.L2EDM' "$NEW_ADDRS") (EDM of BurnReserve) from the stand-in L1 EDM $(jq -r '.bridge.L1EDM' "$NEW_ADDRS")"
    echo "             L1EDMBurnLedger $(jq -r '.bridge.L1EDMBurnLedger' "$NEW_ADDRS"), L1EDSD $(jq -r '.bridge.L1EDSD // "not deployed (USDvf closed, D-30)"' "$NEW_ADDRS") on L1"
  else
    echo "  ⚠ PoVMirror not deployed (--no-mirror): the exporter's mirror is unset, exports revert"
    echo "  ⚠ no bridge tokens (--no-mirror: no L1 step): EDM is the fallback MockBridgedEDM, bought EDM is sunk, not burned"
  fi

  cp "$NEW_ADDRS" "$ADDR_FILE"
  echo "  ✓ addresses written to edma-contracts/deployments/devnet/addresses.json"
  # The explorer UI labels contracts by name from this copy.
  cp "$NEW_ADDRS" "$UI_ADDR_FILE"
  echo "  ✓ addresses written to edma-explorer/frontend/src/deployments.json"
else
  step "EDMA contracts (skipped: --no-contracts)"
  echo "  ⚠ WARNING: no contracts were deployed on the new chain." >&2
  echo "    These files were NOT updated and now point at addresses with no code:" >&2
  echo "      edma-contracts/deployments/devnet/addresses.json" >&2
  echo "      edma-explorer/frontend/src/deployments.json" >&2
  echo "    Anything reading them (explorer UI labels, scripts) will be wrong until you deploy." >&2
fi

# ─── 7. Blockscout ────────────────────────────────────────────
if $DO_EXPLORER; then
  step "Reset and start Blockscout"
  STATE="new chain is running (L1 :8545, L2 :9545); Blockscout was being reset and is NOT confirmed working — fix the problem above and re-run this script (or inspect: docker logs --tail 50 backend)"
  cd "$BLOCKSCOUT"
  run_logged "stopping Blockscout (docker compose down)" docker compose down
  rm -rf services/blockscout-db-data services/stats-db-data services/redis-data services/dets services/logs
  run_logged "starting Blockscout (docker compose up)" docker compose up -d
  printf "  waiting for the indexer"
  bs_ok=false
  for _ in $(seq 1 60); do
    if curl -s -m 5 127.0.0.1:4000/api/v2/stats 2>/dev/null | jq -e '.total_blocks|tonumber>0' >/dev/null 2>&1; then
      bs_ok=true; break
    fi
    printf "."; sleep 5
  done
  echo
  if ! $bs_ok; then
    echo "  ✗ Blockscout did not report any indexed block within 5 minutes. Last backend log lines:" >&2
    docker logs --tail 20 backend 2>&1 | cut -c1-300 | sed 's/^/      /' >&2 || true
    exit 1
  fi
  echo "  ✓ Blockscout indexing (http://localhost, API on :4000)"
else
  step "Blockscout (skipped: --no-explorer)"
  echo "  ⚠ Blockscout was STOPPED and left stopped: its database holds the old chain" >&2
  echo "    and would show blocks and transactions that no longer exist." >&2
  echo "    To get a working explorer, re-run this script without --no-explorer." >&2
fi

# ─── 8. End-to-end demo (optional) ────────────────────────────
if $DO_DEMO; then
  step "Run the end-to-end demo"
  STATE="the new chain is running and the EDMA contracts are deployed (address files are up to date); only the demo did not complete — no need to reset again: fix the problem above and run  bash edma-contracts/scripts/docker-hardhat.sh --devnet --out <dir> -- run script/demo.js --network edma_devnet"
  DEMO_DIR="$TMP/demo"
  mkdir -p "$DEMO_DIR"
  cp "$ADDR_FILE" "$DEMO_DIR/addresses.json"
  echo "  trade order, energy flow, buyback-and-burn, protections, exports and a revocation, bridges (a few minutes)..."
  # EDMA_L1_RPC_URL lets the demo report (not assert) whether the exported record has reached L1, and
  # deposit the buyback's EDM from L1 (with the network's first key: the L1 deployer, which holds
  # the stand-in L1 EDM).
  run_logged "demo (docker-hardhat.sh --devnet -- run script/demo.js)" \
    bash "$HARDHAT_RUNNER" --devnet --out "$DEMO_DIR" --env EDMA_ADDRESSES=/out/addresses.json \
      --env EDMA_L1_RPC_URL=http://l1:8545 \
      -- run script/demo.js --network edma_devnet
  # Informational only: the summary table and the checks the demo asserted.
  sed -n '/^── [0-9]*\. Summary/,$p' "$TMP/step.log" | grep -vE "^ +\[[0-9]+\] 0x|Transactions:" | sed 's/^/  /' || true
  [ -s "$DEMO_DIR/demo-log.json" ] || die "the demo exited 0 but wrote no demo-log.json into $DEMO_DIR"
  cp "$DEMO_DIR/demo-log.json" "$DEMO_LOG_FILE"
  echo "  ✓ demo log written to edma-contracts/deployments/devnet/demo-log.json"

  if $DO_MIRROR; then
    step "Export a record with the maximum of 16 attestors"
    STATE="the new chain is running, the contracts are deployed and the demo has run; only the 16-attestor export did not complete — no need to reset again: fix the problem above and run  bash edma-contracts/scripts/docker-hardhat.sh --devnet --out <dir> -- run script/demo-export-max.js --network edma_devnet"
    run_logged "16-attestor export (docker-hardhat.sh --devnet -- run script/demo-export-max.js)" \
      bash "$HARDHAT_RUNNER" --devnet --out "$DEMO_DIR" --env EDMA_ADDRESSES=/out/addresses.json \
        --env EDMA_L1_RPC_URL=http://l1:8545 \
        -- run script/demo-export-max.js --network edma_devnet
    grep -E "^   (✓|✗) |^Done:|^Finished" "$TMP/step.log" | sed 's/^/  /' || true
    [ -s "$DEMO_DIR/export-max-log.json" ] || die "the 16-attestor export exited 0 but wrote no export-max-log.json into $DEMO_DIR"
    cp "$DEMO_DIR/export-max-log.json" "$EXPORT_MAX_LOG_FILE"
    echo "  ✓ log written to edma-contracts/deployments/devnet/export-max-log.json"
  fi
fi

# ─── 9. Relay the exports to L1 (optional) ────────────────────
if $DO_RELAY; then
  step "Relay every pending export to the mirror on L1"
  STATE="the new chain is running, the contracts are deployed and the demo has run; only the relay to L1 did not complete — no need to reset again: fix the problem above and run  bash edma-contracts/packages/contracts/script/relay/run.sh -- --all-pending  (it resumes where it stopped)"
  RELAY_DIR="$TMP/relay"
  mkdir -p "$RELAY_DIR"
  echo "  proving and finalizing each withdrawal on L1 (waits for the proposer and the proof delays; a few minutes)..."
  # The relayer exits 0 only when every message is relayed and every mirrored record equals the
  # gate's; 3 when something is still waiting or failed on L1; 1 on an error.
  # The whole output of the relayer is kept (stages, waits, gas of every transaction).
  relay_rc=0
  bash "$RELAY_RUNNER" --out "$RELAY_DIR" -- --all-pending --dump /out/relay.json >"$RELAY_OUTPUT_FILE" 2>&1 || relay_rc=$?
  if [ -s "$RELAY_DIR/relay.json" ]; then
    cp "$RELAY_DIR/relay.json" "$RELAY_LOG_FILE"
    echo "  ✓ relay log written to edma-contracts/deployments/devnet/relay-log.json"
  fi
  echo "  ✓ relayer output written to edma-contracts/deployments/devnet/relay-output.txt"
  if [ "$relay_rc" -ne 0 ]; then
    {
      echo "  ✗ the relayer exited $relay_rc (3 = something is still waiting or failed on L1). Last lines of its output:"
      tail -n 30 "$RELAY_OUTPUT_FILE" | sed 's/^/      /'
    } >&2
    exit "$relay_rc"
  fi
  # Informational: what was relayed with its gas (the "Result" section; every line of the
  # relayer starts with a [time] stamp) and the relayer's last line, its verdict on the mirror.
  sed -n '/\] Result$/,/\] Mirror 0x/p' "$RELAY_OUTPUT_FILE" | sed '$d' | sed 's/^/  /' || true
  grep -v '^$' "$RELAY_OUTPUT_FILE" | tail -n 1 | sed 's/^/  /' || true

  if jq -e '(.bridge | type) == "object" and (.bridge.L2EDM | type) == "string"' "$ADDR_FILE" >/dev/null 2>&1; then
    step "Check the bridges on L1"
    STATE="the new chain is running, the contracts are deployed, the demo has run and the exports are relayed; only the bridge messages are not confirmed on L1 — no need to reset again: relay them with  bash edma-contracts/packages/contracts/script/relay/run.sh -- --l1-messenger $L1_MESSENGER <l2 tx hash>...  (hashes in demo-log.json, .bridge.toRelay)"
    EDSD_ADDR="$(jq -r '.contracts.EDSD' "$ADDR_FILE")"
    L1EDSD_ADDR="$(jq -r '.bridge.L1EDSD' "$ADDR_FILE")"
    L2BRIDGE_ADDR="$(jq -r '.bridge.l2StandardBridge' "$ADDR_FILE")"
    L2EDM_ADDR="$(jq -r '.bridge.L2EDM' "$ADDR_FILE")"
    LEDGER_ADDR="$(jq -r '.bridge.L1EDMBurnLedger' "$ADDR_FILE")"
    pad() { printf '%064s' "$(echo "${1#0x}" | tr 'A-F' 'a-f')" | tr ' ' 0; }
    call() { # call <port> <to> <data> → decimal
      local hex
      hex="$(rpc "$1" eth_call "[{\"to\":\"$2\",\"data\":\"$3\"},\"latest\"]" | jq -r '.result // ""')"
      [[ "$hex" =~ ^0x[0-9a-fA-F]+$ ]] || { echo "x"; return 0; }
      # 256-bit values: compare as normalised hex strings, print decimal when it fits in 63 bits
      echo "$hex" | sed 's/^0x0*//; s/^$/0/'
    }
    bridge_state() {
      if [[ "$L1EDSD_ADDR" =~ ^0x[0-9a-fA-F]{40}$ ]]; then
        L1_SUPPLY="$(call 8545 "$L1EDSD_ADDR" 0x18160ddd)"
        L2_ESCROW="$(call 9545 "$L2BRIDGE_ADDR" "0x8f601f66$(pad "$EDSD_ADDR")$(pad "$L1EDSD_ADDR")")"
      else
        # USDvf closed (D-30): no L1EDSD, nothing of USDvf crosses; only the EDM leg is checked.
        L1_SUPPLY="closed"; L2_ESCROW="closed"
      fi
      LEDGER_BURNED="$(call 8545 "$LEDGER_ADDR" 0x58e3d9ed)"
      L2_BURNED="$(call 9545 "$L2EDM_ADDR" 0xd89135cd)"
    }
    bridge_ok() { [ "$L1_SUPPLY" = "$L2_ESCROW" ] && [ "$L1_SUPPLY" != "0" ] && [ "$LEDGER_BURNED" = "$L2_BURNED" ] && [ "$L2_BURNED" != "0" ]; }
    bridge_state
    if ! bridge_ok; then
      # --all-pending of an older relayer knows only the exports: relay the demo's bridge messages by hash.
      HASHES="$(jq -r '(.bridge.toRelay // [])[] | .l2TxHash' "$DEMO_LOG_FILE" | tr '\n' ' ')"
      [ -n "${HASHES// /}" ] || die "the bridges do not match on L1 (L1EDSD supply 0x$L1_SUPPLY vs escrow 0x$L2_ESCROW; ledger 0x$LEDGER_BURNED vs L2EDM 0x$L2_BURNED) and demo-log.json lists no bridge transaction to relay"
      echo "  relaying the demo's bridge messages by hash: $HASHES"
      relay_rc=0
      # shellcheck disable=SC2086
      bash "$RELAY_RUNNER" --out "$RELAY_DIR" -- --l1-messenger "$L1_MESSENGER" --dump /out/relay-bridge.json $HASHES >>"$RELAY_OUTPUT_FILE" 2>&1 || relay_rc=$?
      [ "$relay_rc" -eq 0 ] || { tail -n 30 "$RELAY_OUTPUT_FILE" | sed 's/^/      /' >&2; die "relaying the bridge messages exited $relay_rc"; }
      bridge_state
    fi
    bridge_ok || die "the bridges do not match on L1: L1EDSD.totalSupply 0x$L1_SUPPLY vs L2StandardBridge.deposits(EDSD, L1EDSD) 0x$L2_ESCROW; L1EDMBurnLedger.burnedOnL2 0x$LEDGER_BURNED vs L2EDM.totalBurned 0x$L2_BURNED"
    if [ "$L1_SUPPLY" = closed ]; then
      echo "  ✓ USDvf is closed (D-30): no L1EDSD, no USDvf withdrawal to check"
    else
      echo "  ✓ L1EDSD.totalSupply == L2StandardBridge.deposits(EDSD, L1EDSD) == $((16#$L1_SUPPLY)) (6 decimals)"
    fi
    echo "  ✓ L1EDMBurnLedger.burnedOnL2 == L2EDM.totalBurned == 0x$L2_BURNED (18 decimals)"
  fi
fi

STEP="done"
echo
echo "═══════════════════════════════════════════════════════════"
echo "  EDMA devnet is up"
echo "    L2 RPC   http://localhost:9545   (chain 741, WebSocket on :9546)"
echo "    L1 RPC   http://localhost:8545   (chain 900)"
echo "    op-node  http://localhost:7545"
if $DO_EXPLORER; then
  echo "    Explorer http://localhost  ·  EDMA UI: npm --prefix edma-explorer/frontend run dev"
else
  echo "    Explorer stopped (--no-explorer)"
fi
if ! $DO_CONTRACTS; then
  echo "    Contracts NOT deployed (--no-contracts): address files are stale"
elif $DO_RELAY; then
  echo "    Contracts deployed; demo scenario run; exports and bridge messages relayed to L1"
  echo "      (edma-contracts/deployments/devnet/{demo-log,export-max-log,relay-log}.json)"
elif $DO_DEMO; then
  echo "    Contracts deployed; demo scenario run (edma-contracts/deployments/devnet/demo-log.json)"
  echo "    Exports are waiting on L2: edma-contracts/packages/contracts/script/relay/run.sh -- --all-pending"
fi
echo "    All ports are bound to 127.0.0.1 (not reachable from the network)."
echo "═══════════════════════════════════════════════════════════"
