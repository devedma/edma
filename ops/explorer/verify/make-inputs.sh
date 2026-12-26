#!/usr/bin/env bash
# Compile the EDMA contracts with Hardhat (in Docker, the repository's dependencies from the volume
# edma-contracts-work, nothing written into the repository) and write the Blockscout verification
# inputs for one deployment into verify/out/ (git-ignored).
#   verify/make-inputs.sh <deployments.json>        e.g. ../site/deployments.json
# The compile is the repository's own hardhat.config.js (solc 0.8.24, viaIR): the same settings the
# deploy used, as long as the sources did not change since the deployment (README §7).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
CONTRACTS="$(cd "$HERE/../../../packages/contracts" && pwd)"
DEPLOYMENTS="$(cd "$(dirname "${1:?usage: make-inputs.sh <deployments.json>}")" && pwd)/$(basename "$1")"
NODE_IMAGE="node:22@sha256:7c400d78797d8cbe3f6bb21d2227b86af4cd24b0014cc9f62ff989cc16de988e"
docker volume inspect edma-contracts-work >/dev/null 2>&1 || { echo "Docker volume edma-contracts-work is missing (devnet/README.md)" >&2; exit 2; }
mkdir -p "$HERE/out"
docker run --rm \
  -v edma-contracts-work:/deps:ro -v edma-hardhat-cache:/root/.cache \
  -v "$CONTRACTS":/host:ro -v "$HERE":/verify:ro -v "$HERE/out":/out -v "$DEPLOYMENTS":/deployments.json:ro \
  -e NODE_PATH=/deps/node_modules \
  "$NODE_IMAGE" bash -c '
    set -e
    mkdir -p /tmp/w/packages/contracts && ln -s /deps/node_modules /tmp/w/node_modules
    cp -r /host/src /host/hardhat.config.js /host/package.json /tmp/w/packages/contracts/
    cd /tmp/w/packages/contracts
    npx hardhat compile --quiet >/tmp/compile.log 2>&1 || { tail -20 /tmp/compile.log; exit 1; }
    node /verify/make-inputs.js --build-info artifacts/build-info --deployments /deployments.json --out /out
  '
echo "inputs in $HERE/out (index.json lists them)"
