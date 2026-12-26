#!/bin/bash
# Run the L2→L1 relayer (relay.js) against the local devnet, inside a throwaway container.
#
# The host cannot run Node tooling (see scripts/docker-hardhat.sh), so this joins the devnet's
# Docker network, takes ethers from the dependency volume `edma-contracts-work` and mounts this
# directory and the repository's deployments/ read-only. Nothing is installed or modified.
#
# Usage:
#   script/relay/run.sh [--out <host-dir>] [--env NAME=VALUE]... -- <relay.js arguments>
#
#   --out <host-dir>   mounted writable at /out (for `--dump /out/<file>.json`)
#   --env NAME=VALUE   passed to the relayer (e.g. EDMA_L1_RELAYER_KEY, EDMA_RELAY_DEBUG=1)
#
# Examples:
#   script/relay/run.sh -- --status --all-pending
#   script/relay/run.sh --out /tmp/relay -- --all-pending --dump /out/relay.json
#   script/relay/run.sh -- 0x<l2 tx hash>
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../../.." && pwd)"
NETWORK="${EDMA_DEVNET_NETWORK:-ops-bedrock_default}"
DOCKER_ARGS=()

while [ $# -gt 0 ]; do
  case "$1" in
    --out)
      [ $# -ge 2 ] || { echo "--out needs a directory" >&2; exit 2; }
      mkdir -p "$2"; DOCKER_ARGS+=(-v "$(cd "$2" && pwd)":/out); shift 2 ;;
    --env)
      [ $# -ge 2 ] || { echo "--env needs NAME=VALUE" >&2; exit 2; }
      DOCKER_ARGS+=(-e "$2"); shift 2 ;;
    --) shift; break ;;
    *) echo "usage: $0 [--out <host-dir>] [--env NAME=VALUE]... -- <relay.js arguments>" >&2; exit 2 ;;
  esac
done

docker volume inspect edma-contracts-work >/dev/null 2>&1 || {
  echo "Docker volume 'edma-contracts-work' (installed dependencies) is missing: run devnet-reset.sh once." >&2; exit 1; }
docker network inspect "$NETWORK" >/dev/null 2>&1 || {
  echo "Docker network '$NETWORK' does not exist: the devnet is not running." >&2; exit 1; }
if [ -d "$ROOT/deployments" ]; then DOCKER_ARGS+=(-v "$ROOT/deployments":/deployments:ro); fi

exec docker run --rm --network "$NETWORK" \
  ${DOCKER_ARGS[@]+"${DOCKER_ARGS[@]}"} \
  -v edma-contracts-work:/deps:ro \
  -v "$HERE":/relay:ro \
  -e NODE_PATH=/deps/node_modules \
  -e EDMA_L1_RPC_URL="${EDMA_L1_RPC_URL:-http://l1:8545}" \
  -e EDMA_L2_RPC_URL="${EDMA_L2_RPC_URL:-http://l2:8545}" \
  node:22 node /relay/relay.js "$@"
