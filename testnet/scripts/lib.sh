#!/bin/bash
# Shared settings and helpers of the rehearsal scripts. Sourced, never run.
# Nothing runs on the host except Docker, jq, curl and bash (see ../README.md).
set -euo pipefail

TESTNET_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_DIR="$(cd "$TESTNET_DIR/.." && pwd)"
SECRETS_DIR="${EDMA_SECRETS_DIR:-$TESTNET_DIR/.secrets}"   # git-ignored: THROWAWAY mnemonic and keys
RUN_DIR="${EDMA_RUN_DIR:-$TESTNET_DIR/.run}"               # git-ignored: generated configs, state, logs
PROJECT="${EDMA_COMPOSE_PROJECT:-edma-testnet-rehearsal}"
NETWORK="${PROJECT}_default"

# shellcheck disable=SC1091
set -a; . "$TESTNET_DIR/versions.env"; . "$TESTNET_DIR/config/chain.env"; set +a
if [ -f "$SECRETS_DIR/roles.env" ]; then set -a; . "$SECRETS_DIR/roles.env"; set +a; fi

# Host ports (127.0.0.1 only). Chosen not to collide with the ops-bedrock devnet and Blockscout.
export L1_HOST_PORT="${L1_HOST_PORT:-18545}"
export L2_HOST_PORT="${L2_HOST_PORT:-19545}"
export L2_WS_HOST_PORT="${L2_WS_HOST_PORT:-19546}"
export OP_NODE_HOST_PORT="${OP_NODE_HOST_PORT:-17545}"
export L1_BEACON_HOST_PORT="${L1_BEACON_HOST_PORT:-18552}"   # mode "beacon" only: Lighthouse HTTP API
# In-network URLs (containers of the Compose project; scripts/dry-run.sh points them at its forks)
L1_RPC_IN="${EDMA_L1_RPC_IN:-http://l1:8545}"
L2_RPC_IN="${EDMA_L2_RPC_IN:-http://op-reth:8545}"
OP_NODE_RPC_IN="http://op-node:9545"

mkdir -p "$RUN_DIR"

say()  { printf '\n\033[1m== %s\033[0m\n' "$*"; }
die()  { echo "ERROR: $*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || die "'$1' is required on the host"; }
need docker; need jq; need curl

compose() {
  # Mode "sepolia" (an external L1 through the provider proxy): the Mac-host project of
  # testnet/mac-host owns the Compose files; its wrapper also checks the secrets first.
  if [ "${L1_MODE:-local}" = "sepolia" ]; then "$TESTNET_DIR/mac-host/bin/compose.sh" "$@"; return; fi
  # Mode "beacon": every Compose call must carry the override, or Compose would replace the real
  # L1 (geth + Lighthouse) by the anvil of compose.yaml and lose the chain.
  local extra=()
  if [ "${L1_MODE:-local}" = "beacon" ]; then extra=(-f "$TESTNET_DIR/compose.beacon.yaml"); fi
  docker compose -p "$PROJECT" --project-directory "$TESTNET_DIR" \
    --env-file "$TESTNET_DIR/versions.env" --env-file "$TESTNET_DIR/config/chain.env" \
    -f "$TESTNET_DIR/compose.yaml" ${extra[@]+"${extra[@]}"} "$@"
}

# The key of a role, by name, from the git-ignored key file. Never echoed by the scripts.
key_of() {
  [ -f "$SECRETS_DIR/keys.env" ] || die "no $SECRETS_DIR/keys.env: run scripts/00-keys.sh"
  local v; v="$(grep -E "^$1=" "$SECRETS_DIR/keys.env" | head -1 | cut -d= -f2-)"
  [ -n "$v" ] || die "no key named $1 in keys.env"
  printf '%s' "$v"
}

# cast (Foundry) on the rehearsal network. Usage: cast_net <cast arguments>
cast_net() { docker run --rm --network "$NETWORK" --entrypoint cast "$FOUNDRY_IMAGE" "$@"; }

# JSON-RPC from the host through a published port. Usage: rpc <port> <method> [params-json]
rpc() {
  curl -s -m 20 -H 'content-type: application/json' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$2\",\"params\":${3:-[]}}" "http://127.0.0.1:$1"
}

# op-deployer with the run directory mounted at /work. Extra docker args before `--`.
deployer() {
  local dargs=()
  while [ $# -gt 0 ] && [ "$1" != "--" ]; do dargs+=("$1"); shift; done
  shift
  docker run --rm --network "$NETWORK" -v "$RUN_DIR":/work \
    -v "${PROJECT}_deployer_cache":/root/.op-deployer \
    ${dargs[@]+"${dargs[@]}"} --entrypoint op-deployer "$OP_DEPLOYER_IMAGE" "$@"
}

# Node 22 with the repository's installed dependencies (Docker volume edma-contracts-work, the
# same one scripts/docker-hardhat.sh uses), on the rehearsal network. Usage:
#   node_net [docker args] -- <script under testnet/> [args]
node_net() {
  local f dargs=() secrets=(-v "$SECRETS_DIR":/secrets:ro)
  if [ "${L1_MODE:-local}" = "sepolia" ]; then
    # On the Mac host this directory also holds the provider URLs, the tunnel token and the service
    # keys: a script gets the addresses only (and the throw-away keys of a rehearsal).
    secrets=()
    for f in roles.env keys.env mnemonic.txt; do
      if [ -f "$SECRETS_DIR/$f" ]; then secrets+=(-v "$SECRETS_DIR/$f":"/secrets/$f":ro); fi
    done
  fi
  while [ $# -gt 0 ] && [ "$1" != "--" ]; do dargs+=("$1"); shift; done
  shift
  docker volume inspect edma-contracts-work >/dev/null 2>&1 || die "Docker volume edma-contracts-work is missing (see devnet/README.md: it holds node_modules)"
  docker run --rm --network "$NETWORK" \
    -v edma-contracts-work:/deps:ro -e NODE_PATH=/deps/node_modules \
    -v "$TESTNET_DIR":/testnet:ro -v "$RUN_DIR":/run ${secrets[@]+"${secrets[@]}"} \
    -v "$REPO_DIR/packages/contracts":/contracts:ro \
    -e L1_RPC_URL="$L1_RPC_IN" -e L2_RPC_URL="$L2_RPC_IN" -e OP_NODE_RPC_URL="$OP_NODE_RPC_IN" \
    -e L1_CHAIN_ID -e L2_CHAIN_ID -e DEPLOYER_ROLE -e DEPLOYER_PRIVATE_KEY -e EDMA_DRY_RUN \
    ${dargs[@]+"${dargs[@]}"} "$NODE_IMAGE" node "/testnet/$1" "${@:2}"
}

# The USDvf closed loop (decision D-30), the SAME setting script/Deploy.s.js reads: closed (the
# default, as at launch: only participants receive USDvf, no L1EDSD, USDvf cannot be bridged) or
# open (EDSD.openTransfers() in the deployment, L1EDSD in step 5d, USDvf bridged both ways in
# step 7). Anything else stops every step. Exported, so scripts/docker-hardhat.sh passes it on.
EDSD_TRANSFERS="${EDSD_TRANSFERS:-closed}"
case "$EDSD_TRANSFERS" in closed|open) ;; *) die "EDSD_TRANSFERS must be closed or open (unset: closed), got: $EDSD_TRANSFERS" ;; esac
export EDSD_TRANSFERS
# transfers_open <addresses.json>: "true" / "false" as the deployment recorded it (closedLoop).
transfers_open() { jq -r 'if (.closedLoop | type) == "object" then (.closedLoop.transfersOpen | tostring) else "missing" end' "$1"; }

# Seconds since a start mark; used for the timing table.
t0() { date +%s; }
took() { echo "   (took $(( $(date +%s) - $1 )) s)"; echo "$2 $(( $(date +%s) - $1 ))" >> "$RUN_DIR/timings.txt"; }

# The L1 chain id actually in use (01-l1-up.sh records it; mode "fork" reports 11155111), and in
# mode "beacon" the batcher's data availability (BATCHER_DA_TYPE, from EDMA_BATCHER_DA).
if [ -f "$RUN_DIR/l1.env" ]; then set -a; . "$RUN_DIR/l1.env"; set +a; fi

# The launch path of the EDMA layer: the L1 behind the provider proxy (mode "sepolia") and no
# throw-away keys on this machine. Roles are addresses, the admin Safe is the owner's, the deployer
# key is typed. (A rehearsal of the Mac host in that mode has a keys.env and keeps the other path.)
launch_mode() { [ "${L1_MODE:-local}" = "sepolia" ] && [ ! -f "$SECRETS_DIR/keys.env" ]; }
if launch_mode; then
  [ "$EDSD_TRANSFERS" = "closed" ] || die "USDvf launches closed (decision D-30): unset EDSD_TRANSFERS"
  # chain.env holds the rehearsal's 60 s; the launch value is in mac-host/config/host.env.
  export EDMA_ADMIN_DELAY="${EDMA_LAUNCH_ADMIN_DELAY:-172800}"
fi

# load_deployer_key [role, default L1_DEPLOYER]: export DEPLOYER_PRIVATE_KEY (and DEPLOYER_ROLE)
# without ever putting the key on a command line. Rehearsal: from .secrets/keys.env. Real launch: no
# key file exists, so a human types it at a silent prompt (H7 of the plan); it lives only in this
# process's environment. A dry run brings its own throw-away key. Refused when the key is not the
# one of the role's address in roles.env (smoke/key-address.js, a container without network).
load_deployer_key() {
  export DEPLOYER_ROLE="${1:-L1_DEPLOYER}"
  local want="${DEPLOYER_ROLE}_ADDRESS"
  if [ -f "$SECRETS_DIR/keys.env" ]; then
    DEPLOYER_PRIVATE_KEY="$(key_of "$DEPLOYER_ROLE")"
  elif [ -z "${EDMA_DRY_RUN:-}" ]; then
    read -r -s -p "Private key of $DEPLOYER_ROLE ${!want:-} (not echoed): " DEPLOYER_PRIVATE_KEY || die "no key given"
    echo
  fi
  DEPLOYER_PRIVATE_KEY="0x${DEPLOYER_PRIVATE_KEY#0x}"
  export DEPLOYER_PRIVATE_KEY
  key_address "${!want:-}" >/dev/null || die "that is not the key of $DEPLOYER_ROLE ${!want:-} (roles.env); nothing was sent"
}
# key_address [expected address]: the address of DEPLOYER_PRIVATE_KEY; fails when it is another one.
key_address() {
  docker run --rm --network none -v edma-contracts-work:/deps:ro -e NODE_PATH=/deps/node_modules \
    -v "$TESTNET_DIR/smoke/key-address.js":/key-address.js:ro -e DEPLOYER_PRIVATE_KEY "$NODE_IMAGE" node /key-address.js "$@"
}

# launch_check [--roles-only]: the addresses of roles.env against the chains (smoke/check-roles.js).
launch_check() { node_net -e EDMA_LAUNCH_ALLOW_EOA_OWNERS -- smoke/check-roles.js "$@" || die "the launch addresses are not right yet (roles.env); nothing was sent"; }

# What a dry run covered: the deploy code, the addresses, the launch settings and the L1 contracts.
# A script that sends on the launch runs only when the last dry run of the same inputs passed.
launch_fingerprint() {
  { ( cd "$REPO_DIR" && find packages/contracts/src packages/contracts/script packages/contracts/hardhat.config.js \
        scripts/docker-hardhat.sh testnet/scripts testnet/smoke testnet/safe testnet/config testnet/versions.env -type f -print0 \
        | sort -z | xargs -0 shasum -a 256 )
    cat "$SECRETS_DIR/roles.env" "$RUN_DIR/config/l1.json"
    env | grep '^EDMA_LAUNCH_' | sort; } | shasum -a 256 | cut -d' ' -f1
}
require_dry_run() { # <script name>
  if [ -n "${EDMA_DRY_RUN:-}" ]; then return 0; fi
  [ "$(cat "$RUN_DIR/edma/dry-run-$1.ok" 2>/dev/null)" = "$(launch_fingerprint)" ] \
    || die "no successful dry run of $1 with exactly these files, addresses and settings: run it without --send first; nothing was sent"
}

l1_block() { echo $(( $(rpc "$L1_HOST_PORT" eth_blockNumber | jq -r .result) )); }
# step_begin <name> / step_end <name>: record the L1 block range of a step for scripts/gas-report.sh.
step_begin() { echo "$1 begin $(l1_block)" >> "$RUN_DIR/steps.txt"; }
step_end()   { echo "$1 end $(l1_block)" >> "$RUN_DIR/steps.txt"; }
