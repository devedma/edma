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
# The image is NODE_IMAGE when the caller sets it (the testnet scripts: pinned by digest), else node:22.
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
#   --network <docker network>
#            Join an existing Docker network other than the devnet's (for example a rehearsal
#            chain's Compose network), so service names resolve: use them in --env values such as
#            EDMA_TESTNET_RPC_URL=http://l2-el:8545. No port forwarder is started. Cannot be
#            combined with --devnet (a container joins one network here). Not to be confused with
#            Hardhat's own `--network <name>`, which goes AFTER the `--`.
#            In every mode the container also gets `host.docker.internal` (on Linux hosts through
#            `--add-host host.docker.internal:host-gateway`; Docker Desktop provides it anyway),
#            so ports published on the host are reachable the same way on both.
#   --out <host-dir>
#            The container's copy of the sources is read-only and thrown away, so scripts
#            cannot write into the repository. This mounts <host-dir> (created if missing)
#            writable at /out and sets EDMA_OUT_DIR=/out for the scripts.
#   --artifacts
#            With --out: after a successful run, copy the compiled artifacts (artifacts/src, without
#            build-info) to <host-dir>/artifacts, for tooling that deploys with plain ethers and
#            has no compiler (testnet/smoke uses it for the stand-in L1 EDM). Use with `-- compile`.
#   --env NAME=VALUE
#            Set an environment variable for Hardhat (repeatable),
#            e.g. --env EDMA_ADDRESSES=/out/addresses.json
#
# Passed through from the caller's environment when set (by name, so a value such as a private
# key never appears on a command line): REPORT_GAS and the variables of script/Deploy.s.js —
#   ADMIN_ADDRESS ALLOW_EOA_ADMIN ADMIN_DELAY TREASURY_ADDRESS GUARDIAN_ADDRESS OPERATOR_ADDRESS
#   REDEEMER_ADDRESS ALLOW_EXPORTER_WITHOUT_MIRROR
#   APP_OWNER_ADDRESS EDM_ADDRESS BURN_MAX_BUYBACK_EDSD BURN_BUYBACK_WINDOW_SECONDS
#   BURN_PERIOD_CAP_EDSD BURN_PERIOD_SECONDS BURN_MIN_EDM_PER_EDSD ENERGY_REGISTRIES
#   ENERGY_PROGRAMMES EDMA_DEMO_ATTESTORS EDMA_L1_RPC_URL EDMA_L1_MESSENGER EDMA_L1_DEPLOYER_KEY
#   EDMA_L2_MESSENGER L1_EDSD_ADMIN_ADDRESS L1_EDSD_GUARDIAN_ADDRESS L1_EDSD_ADMIN_DELAY
#   EDSD_TRANSFERS (closed | open: the USDvf closed loop of decision D-30, default closed),
#   EDSD_REDEMPTION_FEE_BPS (0..100: the USDvf redemption fee of decision D-37, default 0),
#   the variables of script/bridge —
#   L1_STANDARD_BRIDGE L2_STANDARD_BRIDGE EDSD_ADDRESS L1_EDSD_NAME L1_EDSD_SYMBOL L1_EDM_ADDRESS
#   L2_EDM_NAME L2_EDM_SYMBOL EDM_BURN_LEDGER BRIDGE_L2_DEPLOYER_KEY BRIDGE_DEV_INDEX
#   BRIDGE_PROOF_STEP, and the public networks of hardhat.config.js:
#   EDMA_TESTNET_RPC_URL EDMA_TESTNET_DEPLOYER_KEY EDMA_MAINNET_RPC_URL EDMA_MAINNET_DEPLOYER_KEY
# An --env NAME=VALUE overrides a passed-through variable of the same name.
#
# The repository's deployments/ directory is visible to scripts (read-only copy) at
# <repo root>/deployments, where script/demo.js looks for addresses.
#
# The repository's ops/ directory (runbooks, monitoring) is mounted read-only at /ops, with
# EDMA_OPS_DIR=/ops and EDMA_RUNBOOKS_DIR=/ops/runbooks (read by test/ops/00-runbooks.meta.test.js).
#
# The whole checkout is mounted read-only at /repo with EDMA_REPO_DIR=/repo (read by
# test/naming/public-name.test.js, the guard on the token's public name).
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
#   scripts/docker-hardhat.sh --network edma-rehearsal_default --out /tmp/o \
#       --env EDMA_TESTNET_RPC_URL=http://l2-el:8545 -- run script/Deploy.s.js --network edma_testnet
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONTRACTS="$ROOT/packages/contracts"
DEVNET_NETWORK="ops-bedrock_default"
ONLY="src test script"
DEVNET=false
NETWORK=""
OUT_DIR=""
ARTIFACTS=false
ENV_ARGS=()

usage() {
  echo "usage: $0 [--only \"<paths>\"] [--devnet | --network <docker network>] [--out <host-dir> [--artifacts]] [--env NAME=VALUE]... -- <hardhat arguments>" >&2
  exit 2
}

while [ $# -gt 0 ]; do
  case "$1" in
    --only)
      [ $# -ge 2 ] || { echo "--only needs a quoted list of paths" >&2; usage; }
      ONLY="$2"; shift 2 ;;
    --devnet)
      DEVNET=true; shift ;;
    --network)
      [ $# -ge 2 ] || { echo "--network needs the name of a Docker network" >&2; usage; }
      NETWORK="$2"; shift 2 ;;
    --out)
      [ $# -ge 2 ] || { echo "--out needs a directory" >&2; usage; }
      OUT_DIR="$2"; shift 2 ;;
    --artifacts)
      ARTIFACTS=true; shift ;;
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

# Linux hosts have no host.docker.internal unless asked for; on Docker Desktop this is harmless.
DOCKER_ARGS=(--add-host host.docker.internal:host-gateway)

if $DEVNET && [ -n "$NETWORK" ]; then
  echo "--devnet and --network cannot be combined (the container joins one network)." >&2
  exit 2
fi

if [ -n "$NETWORK" ]; then
  if ! docker network inspect "$NETWORK" >/dev/null 2>&1; then
    echo "Docker network '$NETWORK' does not exist (docker network ls shows the names)." >&2
    exit 1
  fi
  DOCKER_ARGS+=(--network "$NETWORK")
fi

if $DEVNET; then
  if ! docker network inspect "$DEVNET_NETWORK" >/dev/null 2>&1; then
    echo "Docker network '$DEVNET_NETWORK' does not exist: the devnet is not running." >&2
    echo "Start it with edma-l2/devnet-reset.sh (or 'docker compose up' in optimism/ops-bedrock)." >&2
    exit 1
  fi
  DOCKER_ARGS+=(--network "$DEVNET_NETWORK")
fi

if $ARTIFACTS && [ -z "$OUT_DIR" ]; then
  echo "--artifacts needs --out <host-dir> (the artifacts are copied there)." >&2
  exit 2
fi

if [ -n "$OUT_DIR" ]; then
  mkdir -p "$OUT_DIR"
  OUT_DIR="$(cd "$OUT_DIR" && pwd)"
  DOCKER_ARGS+=(-v "$OUT_DIR":/out -e EDMA_OUT_DIR=/out)
fi

if [ -d "$ROOT/deployments" ]; then
  DOCKER_ARGS+=(-v "$ROOT/deployments":/host-deployments:ro)
fi

# The operations directory (runbooks, monitoring), read-only at /ops: test/ops/00-runbooks.meta.test.js
# finds the runbooks through EDMA_RUNBOOKS_DIR (no `--out ops/runbooks` needed any more; that
# older form still works).
if [ -d "$ROOT/ops" ]; then
  DOCKER_ARGS+=(-v "$ROOT/ops":/ops:ro -e EDMA_OPS_DIR=/ops -e EDMA_RUNBOOKS_DIR=/ops/runbooks)
fi

# The whole checkout, read-only at /repo (EDMA_REPO_DIR=/repo): test/naming/public-name.test.js
# scans the human-facing surfaces (docs, READMEs, runbooks, dashboards, SDK, testnet scripts).
DOCKER_ARGS+=(-v "$ROOT":/repo:ro -e EDMA_REPO_DIR=/repo)

SDK_DIR="$ROOT/packages/sdk"
if [ -d "$SDK_DIR" ]; then
  DOCKER_ARGS+=(-v "$SDK_DIR":/sdk:ro -e EDMA_SDK_DIR=/sdk)
fi

# `-e NAME` (no value): Docker takes the value from this process's environment, so it is not
# visible in the process list.
for name in REPORT_GAS \
    ADMIN_ADDRESS ALLOW_EOA_ADMIN ADMIN_DELAY TREASURY_ADDRESS GUARDIAN_ADDRESS OPERATOR_ADDRESS \
    REDEEMER_ADDRESS ALLOW_EXPORTER_WITHOUT_MIRROR \
    APP_OWNER_ADDRESS EDM_ADDRESS BURN_MAX_BUYBACK_EDSD BURN_BUYBACK_WINDOW_SECONDS \
    BURN_PERIOD_CAP_EDSD BURN_PERIOD_SECONDS BURN_MIN_EDM_PER_EDSD ENERGY_REGISTRIES \
    ENERGY_PROGRAMMES EDMA_DEMO_ATTESTORS EDMA_L1_RPC_URL EDMA_L1_MESSENGER EDMA_L1_DEPLOYER_KEY \
    EDMA_L2_MESSENGER L1_EDSD_ADMIN_ADDRESS L1_EDSD_GUARDIAN_ADDRESS L1_EDSD_ADMIN_DELAY EDSD_TRANSFERS EDSD_REDEMPTION_FEE_BPS \
    L1_STANDARD_BRIDGE L2_STANDARD_BRIDGE EDSD_ADDRESS L1_EDSD_NAME L1_EDSD_SYMBOL L1_EDM_ADDRESS \
    L2_EDM_NAME L2_EDM_SYMBOL EDM_BURN_LEDGER BRIDGE_L2_DEPLOYER_KEY BRIDGE_DEV_INDEX \
    BRIDGE_PROOF_STEP \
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
  -e EDMA_COPY_ARTIFACTS="$ARTIFACTS" \
  -e NODE_PATH=/deps/node_modules \
  "${NODE_IMAGE:-node:22}" bash -c '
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
    rc=${PIPESTATUS[0]}
    if [ "$EDMA_COPY_ARTIFACTS" = "true" ] && [ "$rc" -eq 0 ] && [ -d artifacts/src ]; then
      mkdir -p /out/artifacts && cp -r artifacts/src /out/artifacts/ && echo "artifacts copied to the --out directory (artifacts/src)"
    fi
    exit $rc
  ' _ "$@"
