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
# In-network URLs (containers of the Compose project)
L1_RPC_IN="http://l1:8545"
L2_RPC_IN="http://op-reth:8545"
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
  local dargs=()
  while [ $# -gt 0 ] && [ "$1" != "--" ]; do dargs+=("$1"); shift; done
  shift
  docker volume inspect edma-contracts-work >/dev/null 2>&1 || die "Docker volume edma-contracts-work is missing (see devnet/README.md: it holds node_modules)"
  # Rehearsal: the throw-away key directory. Launch (no key file): roles.env ALONE — the directory
  # also holds the provider URL, the tunnel token and the operational keys, which no script reads.
  local secrets=(-v "$SECRETS_DIR":/secrets:ro)
  if is_launch; then secrets=(-v "$SECRETS_DIR/roles.env":/secrets/roles.env:ro); fi
  docker run --rm --network "$NETWORK" \
    -v edma-contracts-work:/deps:ro -e NODE_PATH=/deps/node_modules \
    -v "$TESTNET_DIR":/testnet:ro -v "$RUN_DIR":/run "${secrets[@]}" \
    -v "$REPO_DIR/packages/contracts":/contracts:ro \
    -e L1_RPC_URL="$L1_RPC_IN" -e L2_RPC_URL="$L2_RPC_IN" -e OP_NODE_RPC_URL="$OP_NODE_RPC_IN" \
    -e L1_CHAIN_ID -e L2_CHAIN_ID \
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

# is_launch: the real launch — no key file exists: roles are addresses (roles.env), the Safes are
# given, and the one key a step needs is typed by a human.
is_launch() { [ ! -f "$SECRETS_DIR/keys.env" ]; }
# load_role_key <VARIABLE> <role in keys.env> <what the prompt calls it>: export a key without
# ever putting it on a command line. Rehearsal: from .secrets/keys.env. Real launch: a human types
# it at a silent prompt (H7 of the plan); it lives only in this process's environment.
load_role_key() {
  local __key
  if is_launch; then
    read -r -s -p "$3 private key (not echoed): " __key; echo
  else
    __key="$(key_of "$2")"
  fi
  printf -v "$1" '%s' "$__key"; export "${1?}"
}
# The key op-deployer signs with (steps 02 and 03).
load_deployer_key() { load_role_key DEPLOYER_PRIVATE_KEY L1_DEPLOYER "Deployer"; }

l1_block() { echo $(( $(rpc "$L1_HOST_PORT" eth_blockNumber | jq -r .result) )); }
# step_begin <name> / step_end <name>: record the L1 block range of a step for scripts/gas-report.sh.
step_begin() { echo "$1 begin $(l1_block)" >> "$RUN_DIR/steps.txt"; }
step_end()   { echo "$1 end $(l1_block)" >> "$RUN_DIR/steps.txt"; }
