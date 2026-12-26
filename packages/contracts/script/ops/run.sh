#!/bin/bash
# Run one operator tool (script/ops/cli.js) inside a throwaway container on the devnet's Docker
# network (or another one), in the style of script/relay/run.sh.
#
# The host cannot run Node tooling (see scripts/docker-hardhat.sh), so this takes Node and ethers
# from the dependency volume `edma-contracts-work`, mounts packages/contracts/script (ops/ and the
# lib/ and bridge/ it imports), packages/sdk (the ABIs, dist/abis.js) and the repository's
# deployments/ read-only. Nothing is installed and nothing in the repository is modified.
#
# Usage:
#   script/ops/run.sh [wrapper options] <tool> [wrapper options] -- <tool options>
#
#   tools: verify-deployment, pause-all, unpause-all, records-by-attestor, revoked-settlements,
#          weekly-checks, participants
#
# Wrapper options:
#   --out <host-dir>     mounted writable at /out: give the tool /out/<file> for --write-current
#                        and --safe-batch
#   --keys <host-dir>    mounted read-only at /keys: give the tool --keystore /keys/<file>.json
#   --network <name>     Docker network to join (default: $EDMA_DEVNET_NETWORK or ops-bedrock_default);
#                        the RPCs default to http://l2:8545 and http://l1:8545 on it
#   --env NAME=VALUE     passed to the tool (repeatable), e.g. --env EDMA_OPS_DEBUG=1
#
# Passed through from the caller's environment BY NAME when set, so a key or password never
# appears on a command line or in the process list:
#   EDMA_OPS_KEY EDMA_OPS_L1_KEY EDMA_OPS_KEYSTORE_PASSWORD EDMA_L1_RPC_URL EDMA_L2_RPC_URL EDMA_DEPLOYMENT
#
# Examples:
#   script/ops/run.sh verify-deployment -- --deployment /deployments/devnet/addresses.json
#   script/ops/run.sh --out /tmp/ops verify-deployment -- --admin 0x<safe> --write-current /out/addresses.current.json
#   script/ops/run.sh weekly-checks -- --json
#   script/ops/run.sh pause-all -- --dry-run
#   EDMA_OPS_KEY=… script/ops/run.sh pause-all -- --send
#   script/ops/run.sh --out /tmp/ops unpause-all -- --decision INC-7 --safe-batch /out/unpause.json
#   script/ops/run.sh records-by-attestor -- 0x<key> --revoke-plan --incident INC-7 --dry-run
#   script/ops/run.sh participants
#   script/ops/run.sh --out /tmp/ops participants -- --admit 0x<supplier> --safe-batch /out/admit.json
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPTS="$(cd "$HERE/.." && pwd)"
ROOT="$(cd "$HERE/../../../.." && pwd)"
SDK="$ROOT/packages/sdk"
NETWORK="${EDMA_DEVNET_NETWORK:-ops-bedrock_default}"
DOCKER_ARGS=()
TOOL=""

usage() {
  echo "usage: $0 [--out <host-dir>] [--keys <host-dir>] [--network <docker network>] [--env NAME=VALUE]... <tool> -- <tool options>" >&2
  echo "tools: verify-deployment pause-all unpause-all records-by-attestor revoked-settlements weekly-checks participants" >&2
  exit 2
}

while [ $# -gt 0 ]; do
  case "$1" in
    --out)
      [ $# -ge 2 ] || usage
      mkdir -p "$2"; DOCKER_ARGS+=(-v "$(cd "$2" && pwd)":/out); shift 2 ;;
    --keys)
      [ $# -ge 2 ] || usage
      [ -d "$2" ] || { echo "--keys: $2 is not a directory" >&2; exit 2; }
      DOCKER_ARGS+=(-v "$(cd "$2" && pwd)":/keys:ro); shift 2 ;;
    --network)
      [ $# -ge 2 ] || usage
      NETWORK="$2"; shift 2 ;;
    --env)
      [ $# -ge 2 ] || usage
      case "$2" in
        [A-Za-z_]*=*) DOCKER_ARGS+=(-e "$2") ;;
        *) echo "--env needs NAME=VALUE" >&2; usage ;;
      esac
      shift 2 ;;
    --) shift; break ;;
    -*) usage ;;
    *)
      [ -z "$TOOL" ] || usage
      TOOL="$1"; shift ;;
  esac
done
[ -n "$TOOL" ] || usage
case "$TOOL" in
  verify-deployment|pause-all|unpause-all|records-by-attestor|revoked-settlements|weekly-checks|participants) ;;
  *) echo "unknown tool: $TOOL" >&2; usage ;;
esac

docker volume inspect edma-contracts-work >/dev/null 2>&1 || {
  echo "Docker volume 'edma-contracts-work' (installed dependencies) is missing: run devnet-reset.sh once." >&2; exit 1; }
docker network inspect "$NETWORK" >/dev/null 2>&1 || {
  echo "Docker network '$NETWORK' does not exist: the devnet is not running (or name another with --network)." >&2; exit 1; }
if [ -d "$ROOT/deployments" ]; then DOCKER_ARGS+=(-v "$ROOT/deployments":/deployments:ro); fi
if [ -d "$SDK" ]; then DOCKER_ARGS+=(-v "$SDK":/sdk:ro -e EDMA_SDK_DIR=/sdk); fi

# `-e NAME` without a value: Docker reads it from this process's environment.
for name in EDMA_OPS_KEY EDMA_OPS_L1_KEY EDMA_OPS_KEYSTORE_PASSWORD EDMA_L1_RPC_URL EDMA_L2_RPC_URL EDMA_DEPLOYMENT; do
  if [ -n "${!name:-}" ]; then export "$name"; DOCKER_ARGS+=(-e "$name"); fi
done

# The defaults come BEFORE the wrapper's own -e/--env arguments: with `docker run` the last -e of a
# name wins, so `--env EDMA_L2_RPC_URL=…` must not be overridden by the default (it was, until
# 2 Dec 2026: found by testnet/scripts/safe-batch.sh).
exec docker run --rm --network "$NETWORK" \
  -e EDMA_L1_RPC_URL="${EDMA_L1_RPC_URL:-http://l1:8545}" \
  -e EDMA_L2_RPC_URL="${EDMA_L2_RPC_URL:-http://l2:8545}" \
  -e EDMA_DEPLOYMENT="${EDMA_DEPLOYMENT:-/deployments/devnet/addresses.json}" \
  ${DOCKER_ARGS[@]+"${DOCKER_ARGS[@]}"} \
  -v edma-contracts-work:/deps:ro \
  -v "$SCRIPTS":/script:ro \
  -e NODE_PATH=/deps/node_modules \
  node:22 node /script/ops/cli.js "$TOOL" "$@"
