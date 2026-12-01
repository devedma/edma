#!/bin/bash
# Run the revocation keeper (keeper.js) against the local devnet, inside a container.
#
# The host cannot run Node tooling (see scripts/docker-hardhat.sh), so this joins the devnet's
# Docker network, takes ethers from the dependency volume `edma-contracts-work`, mounts
# packages/contracts/script (keeper/ and relay/) and the repository's deployments/ read-only,
# and keeps the keeper's state in a directory or volume mounted at /state. Nothing is installed
# and nothing in the repository is modified.
#
# Usage:
#   script/keeper/run.sh [options] -- <keeper.js arguments>
#
#   --state <host-dir>   where the state and status files live (default: Docker volume edma-keeper-state)
#   --port <host-port>   publish the health endpoint on 127.0.0.1:<host-port> (default: not published)
#   --name <name>        container name (default: edma-keeper)
#   --detach             run in the background (docker logs -f <name> to follow)
#   --env NAME=VALUE     passed to the keeper (repeatable), e.g. --env EDMA_KEEPER_SAFETY=finalized
#   --env-file <file>    a file of NAME=VALUE lines (the place for a key on a shared machine)
#
# Variables passed through from the caller's environment BY NAME when set, so that a key never
# appears on a command line or in the process list:
#   EDMA_KEEPER_KEY EDMA_KEEPER_L1_KEY EDMA_KEEPER_L2_KEY EDMA_L1_RPC_URL EDMA_L2_RPC_URL
#
# Examples:
#   script/keeper/run.sh -- --once                         # one pass, exit code 0 / 3 / 1
#   script/keeper/run.sh --port 9464 --detach --            # long-running, health on 127.0.0.1:9464
#   script/keeper/run.sh --state /tmp/keeper-a -- --once --sweep
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPTS="$(cd "$HERE/.." && pwd)"
ROOT="$(cd "$HERE/../../../.." && pwd)"
NETWORK="${EDMA_DEVNET_NETWORK:-ops-bedrock_default}"
NAME="edma-keeper"
STATE_MOUNT="edma-keeper-state:/state"
DOCKER_ARGS=()
DETACH=false

usage() {
  echo "usage: $0 [--state <host-dir>] [--port <host-port>] [--name <name>] [--detach] [--env NAME=VALUE]... [--env-file <file>] -- <keeper.js arguments>" >&2
  exit 2
}

while [ $# -gt 0 ]; do
  case "$1" in
    --state)
      [ $# -ge 2 ] || usage
      mkdir -p "$2"; STATE_MOUNT="$(cd "$2" && pwd):/state"; shift 2 ;;
    --port)
      [ $# -ge 2 ] || usage
      DOCKER_ARGS+=(-p "127.0.0.1:$2:9464"); shift 2 ;;
    --name)
      [ $# -ge 2 ] || usage
      NAME="$2"; shift 2 ;;
    --detach)
      DETACH=true; shift ;;
    --env)
      [ $# -ge 2 ] || usage
      case "$2" in
        [A-Za-z_]*=*) DOCKER_ARGS+=(-e "$2") ;;
        *) echo "--env needs NAME=VALUE" >&2; usage ;;
      esac
      shift 2 ;;
    --env-file)
      [ $# -ge 2 ] || usage
      DOCKER_ARGS+=(--env-file "$2"); shift 2 ;;
    --) shift; break ;;
    *) usage ;;
  esac
done

docker volume inspect edma-contracts-work >/dev/null 2>&1 || {
  echo "Docker volume 'edma-contracts-work' (installed dependencies) is missing: run devnet-reset.sh once." >&2; exit 1; }
docker network inspect "$NETWORK" >/dev/null 2>&1 || {
  echo "Docker network '$NETWORK' does not exist: the devnet is not running." >&2; exit 1; }
if [ -d "$ROOT/deployments" ]; then DOCKER_ARGS+=(-v "$ROOT/deployments":/deployments:ro); fi

# `-e NAME` without a value: Docker reads it from this process's environment.
for name in EDMA_KEEPER_KEY EDMA_KEEPER_L1_KEY EDMA_KEEPER_L2_KEY EDMA_L1_RPC_URL EDMA_L2_RPC_URL; do
  if [ -n "${!name:-}" ]; then export "$name"; DOCKER_ARGS+=(-e "$name"); fi
done

if $DETACH; then DOCKER_ARGS+=(-d); else DOCKER_ARGS+=(--rm); fi

exec docker run --name "$NAME" --network "$NETWORK" --init \
  -e NODE_PATH=/deps/node_modules \
  -e EDMA_L1_RPC_URL="${EDMA_L1_RPC_URL:-http://l1:8545}" \
  -e EDMA_L2_RPC_URL="${EDMA_L2_RPC_URL:-http://l2:8545}" \
  -e EDMA_KEEPER_STATE=/state/keeper-state.json \
  -e EDMA_KEEPER_HTTP_HOST=0.0.0.0 \
  ${DOCKER_ARGS[@]+"${DOCKER_ARGS[@]}"} \
  -v edma-contracts-work:/deps:ro \
  -v "$SCRIPTS":/script:ro \
  -v "$STATE_MOUNT" \
  node:22 node /script/keeper/keeper.js "$@"
