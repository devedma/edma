#!/bin/bash
# Run Hardhat for packages/contracts inside a throwaway Linux container.
#
# Why: on this Mac the native modules in node_modules are blocked by Gatekeeper, so Hardhat
# cannot run on the host. This copies the sources into a temporary directory in a container,
# reuses the dependencies installed in the Docker volume `edma-contracts-work`, and runs there.
# Nothing in the repository is modified.
#
# Usage:
#   scripts/docker-hardhat.sh [options] -- <hardhat arguments>
#
# Options (any order, all before the `--`):
#   --only "<path> <path> ..."
#            Paths relative to packages/contracts to copy (default: "src test script").
#            Use it to compile and test one area in isolation while other areas are
#            being edited, e.g.:
#              scripts/docker-hardhat.sh --only "src/libraries src/interfaces src/pov test/pov" -- test
#   --devnet Reach the local EDMA devnet: the container joins the Docker network
#            `ops-bedrock_default` and forwards 127.0.0.1:9545 → l2:8545, so the `edma_devnet`
#            network of hardhat.config.js (http://127.0.0.1:9545) works unchanged.
#            Add `--network edma_devnet` to the hardhat arguments yourself.
#   --out <host-dir>
#            The container's copy of the sources is read-only and thrown away, so scripts
#            cannot write into the repository. This mounts <host-dir> (created if missing)
#            writable at /out and sets EDMA_OUT_DIR=/out for the scripts.
#   --env NAME=VALUE
#            Set an environment variable for Hardhat (repeatable),
#            e.g. --env EDMA_ADDRESSES=/out/addresses.json
#
# Passed through from the caller's environment when set (by name, so a value such as a private
# key never appears on a command line): REPORT_GAS and the variables of script/Deploy.s.js —
#   ADMIN_ADDRESS ALLOW_EOA_ADMIN ADMIN_DELAY TREASURY_ADDRESS GUARDIAN_ADDRESS OPERATOR_ADDRESS
#   APP_OWNER_ADDRESS EDM_ADDRESS BURN_MAX_BUYBACK_EDSD BURN_BUYBACK_WINDOW_SECONDS
#   BURN_PERIOD_CAP_EDSD BURN_PERIOD_SECONDS BURN_MIN_EDM_PER_EDSD ENERGY_REGISTRIES
#   ENERGY_PROGRAMMES EDMA_DEMO_ATTESTORS EDMA_L1_RPC_URL EDMA_L1_MESSENGER EDMA_L1_DEPLOYER_KEY
#   EDMA_L2_MESSENGER, and the public networks of hardhat.config.js:
#   EDMA_TESTNET_RPC_URL EDMA_TESTNET_DEPLOYER_KEY EDMA_MAINNET_RPC_URL EDMA_MAINNET_DEPLOYER_KEY
# An --env NAME=VALUE overrides a passed-through variable of the same name.
#
# The repository's deployments/ directory is visible to scripts (read-only copy) at
# <repo root>/deployments, where script/demo.js looks for addresses.
#
# The SDK: packages/sdk is mounted read-only at /sdk and EDMA_SDK_DIR=/sdk is set (only when
# packages/sdk exists). It is the live directory, not a copy: /sdk/dist is whatever
# packages/sdk/scripts/build.sh last built, /sdk/src the sources. NODE_PATH is
# /deps/node_modules, so `require("ethers")` from a file under /sdk resolves to the very same
# module instance Hardhat uses (packages/sdk/node_modules must not contain its own ethers).
# The copy at test/sdk/dist keeps working as before.
#
# Examples:
#   scripts/docker-hardhat.sh -- compile
#   scripts/docker-hardhat.sh -- test
#   scripts/docker-hardhat.sh -- test test/pov/PoVGate.test.js
#   scripts/docker-hardhat.sh -- run script/Deploy.s.js
#   scripts/docker-hardhat.sh --devnet --out /tmp/edma-out -- run script/Deploy.s.js --network edma_devnet
#   scripts/docker-hardhat.sh --devnet --out /tmp/edma-out -- run script/demo.js --network edma_devnet
#   scripts/docker-hardhat.sh --only "src test script" -- test        # the full suite, with test/deploy
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONTRACTS="$ROOT/packages/contracts"
DEVNET_NETWORK="ops-bedrock_default"
ONLY="src test script"
DEVNET=false
OUT_DIR=""
ENV_ARGS=()

usage() {
  echo "usage: $0 [--only \"<paths>\"] [--devnet] [--out <host-dir>] [--env NAME=VALUE]... -- <hardhat arguments>" >&2
  exit 2
}

while [ $# -gt 0 ]; do
  case "$1" in
    --only)
      [ $# -ge 2 ] || { echo "--only needs a quoted list of paths" >&2; usage; }
      ONLY="$2"; shift 2 ;;
    --devnet)
      DEVNET=true; shift ;;
    --out)
      [ $# -ge 2 ] || { echo "--out needs a directory" >&2; usage; }
      OUT_DIR="$2"; shift 2 ;;
    --env)
      [ $# -ge 2 ] || { echo "--env needs NAME=VALUE" >&2; usage; }
      case "$2" in
        [A-Za-z_]*=*) ENV_ARGS+=(-e "$2") ;;
        *) echo "--env needs NAME=VALUE, got: $2" >&2; usage ;;
      esac
      shift 2 ;;
    --)
      shift; break ;;
    *)
      usage ;;
  esac
done
# The loop must have ended on `--` with at least one hardhat argument left.
[ $# -gt 0 ] || usage

if ! docker volume inspect edma-contracts-work >/dev/null 2>&1; then
  echo "Docker volume 'edma-contracts-work' (installed dependencies) is missing." >&2
  echo "Run devnet-reset.sh once, or see edma-l2/devnet-reset.sh for how it is populated." >&2
  exit 1
fi

DOCKER_ARGS=()

if $DEVNET; then
  if ! docker network inspect "$DEVNET_NETWORK" >/dev/null 2>&1; then
    echo "Docker network '$DEVNET_NETWORK' does not exist: the devnet is not running." >&2
    echo "Start it with edma-l2/devnet-reset.sh (or 'docker compose up' in optimism/ops-bedrock)." >&2
    exit 1
  fi
  DOCKER_ARGS+=(--network "$DEVNET_NETWORK")
fi

if [ -n "$OUT_DIR" ]; then
  mkdir -p "$OUT_DIR"
  OUT_DIR="$(cd "$OUT_DIR" && pwd)"
  DOCKER_ARGS+=(-v "$OUT_DIR":/out -e EDMA_OUT_DIR=/out)
fi

if [ -d "$ROOT/deployments" ]; then
  DOCKER_ARGS+=(-v "$ROOT/deployments":/host-deployments:ro)
fi

SDK_DIR="$ROOT/packages/sdk"
if [ -d "$SDK_DIR" ]; then
  DOCKER_ARGS+=(-v "$SDK_DIR":/sdk:ro -e EDMA_SDK_DIR=/sdk)
fi

# `-e NAME` (no value): Docker takes the value from this process's environment, so it is not
# visible in the process list.
for name in REPORT_GAS \
    ADMIN_ADDRESS ALLOW_EOA_ADMIN ADMIN_DELAY TREASURY_ADDRESS GUARDIAN_ADDRESS OPERATOR_ADDRESS \
    APP_OWNER_ADDRESS EDM_ADDRESS BURN_MAX_BUYBACK_EDSD BURN_BUYBACK_WINDOW_SECONDS \
    BURN_PERIOD_CAP_EDSD BURN_PERIOD_SECONDS BURN_MIN_EDM_PER_EDSD ENERGY_REGISTRIES \
    ENERGY_PROGRAMMES EDMA_DEMO_ATTESTORS EDMA_L1_RPC_URL EDMA_L1_MESSENGER EDMA_L1_DEPLOYER_KEY \
    EDMA_L2_MESSENGER \
    EDMA_TESTNET_RPC_URL EDMA_TESTNET_DEPLOYER_KEY EDMA_MAINNET_RPC_URL EDMA_MAINNET_DEPLOYER_KEY; do
  if [ -n "${!name:-}" ]; then
    export "$name"
    DOCKER_ARGS+=(-e "$name")
  fi
done

# ${arr[@]+"${arr[@]}"}: an empty array is "unbound" under `set -u` in bash 3.2.
docker run --rm \
  ${DOCKER_ARGS[@]+"${DOCKER_ARGS[@]}"} \
  ${ENV_ARGS[@]+"${ENV_ARGS[@]}"} \
  -v edma-contracts-work:/deps:ro \
  -v edma-hardhat-cache:/root/.cache \
  -v "$CONTRACTS":/host:ro \
  -e ONLY="$ONLY" \
  -e EDMA_DEVNET="$DEVNET" \
  -e NODE_PATH=/deps/node_modules \
  node:22 bash -c '
    set -e
    mkdir -p /tmp/w/packages/contracts
    ln -s /deps/node_modules /tmp/w/node_modules
    if [ -d /host-deployments ]; then cp -r /host-deployments /tmp/w/deployments; fi
    cd /host
    for p in $ONLY; do
      if [ -e "$p" ]; then
        mkdir -p "/tmp/w/packages/contracts/$(dirname "$p")"
        cp -r "$p" "/tmp/w/packages/contracts/$(dirname "$p")/"
      fi
    done
    cp hardhat.config.js package.json /tmp/w/packages/contracts/
    cd /tmp/w/packages/contracts

    if [ "$EDMA_DEVNET" = "true" ]; then
      # TCP forwarder 127.0.0.1:9545 → l2:8545 (the L2 node on the devnet Docker network).
      node -e "
        const n = require(\"net\");
        n.createServer(c => {
          const s = n.connect(8545, \"l2\");
          c.pipe(s).pipe(c);
          s.on(\"error\", () => c.destroy());
          c.on(\"error\", () => s.destroy());
        }).listen(9545, \"127.0.0.1\");
      " &
      # Wait until the L2 answers through the forwarder (up to ~15 s).
      node -e "
        const http = require(\"http\");
        const body = JSON.stringify({ jsonrpc: \"2.0\", id: 1, method: \"eth_chainId\", params: [] });
        let left = 30;
        const attempt = () => {
          const retry = () => { if (--left <= 0) { console.error(\"devnet L2 RPC (l2:8545) is not reachable from the container\"); process.exit(1); } setTimeout(attempt, 500); };
          const req = http.request({ host: \"127.0.0.1\", port: 9545, method: \"POST\", timeout: 2000, headers: { \"content-type\": \"application/json\" } }, res => {
            let d = \"\"; res.on(\"data\", x => d += x); res.on(\"end\", () => d.includes(\"result\") ? process.exit(0) : retry());
          });
          req.on(\"timeout\", () => req.destroy());
          req.on(\"error\", retry);
          req.end(body);
        };
        attempt();
      "
    fi

    set +e
    npx hardhat "$@" 2>&1 | grep -v "^npm notice" | grep -v "injected env"
    exit ${PIPESTATUS[0]}
  ' _ "$@"
