#!/bin/bash
# Build @edma/sdk (tsc) inside a throwaway Linux container. Nothing runs on the host.
#
# Why: on this Mac native node modules and prebuilt binaries are blocked, so the TypeScript
# compiler runs in Docker, with the dependencies installed in the Docker volume
# `edma-contracts-work` (the same one scripts/docker-hardhat.sh uses: ethers and typescript).
#
# Output:
#   packages/sdk/dist/                      the package (js, d.ts, source maps)
#   packages/contracts/test/sdk/dist/       a copy of the js, for the Hardhat tests
#
# The second copy is for a test container that holds only packages/contracts. When
# scripts/docker-hardhat.sh mounts packages/sdk (EDMA_SDK_DIR), the tests load packages/sdk/dist
# itself.
#
# Both outputs carry SOURCE_SHA256: the SHA-256 of src/*.ts concatenated in byte order of the
# file names. The test loader (packages/contracts/test/sdk/_sdk.js) recomputes it from the
# sources and refuses to run against a build made from other sources. So: run this script after
# every change under packages/sdk/src — if you forget, the tests say so instead of passing.
#
# Usage:
#   packages/sdk/scripts/build.sh            build
#   packages/sdk/scripts/build.sh --check    type-check only (tsc --noEmit), writes nothing
set -euo pipefail

SDK="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEST_SDK="$(cd "$SDK/../contracts/test/sdk" && pwd)"
MODE="${1:-build}"

if ! docker volume inspect edma-contracts-work >/dev/null 2>&1; then
  echo "Docker volume 'edma-contracts-work' (installed dependencies) is missing." >&2
  echo "Run devnet-reset.sh once, or see edma-l2/devnet-reset.sh for how it is populated." >&2
  exit 1
fi

if [ "$MODE" = "--check" ]; then
  docker run --rm -v "$SDK":/sdk:ro -v edma-contracts-work:/deps:ro node:22 bash -c '
    set -e
    mkdir /tmp/sdk && cd /sdk && cp -r src tsconfig.json package.json /tmp/sdk/ && cd /tmp/sdk
    ln -s /deps/node_modules node_modules
    npx tsc --noEmit -p .
    echo "typecheck ok"
  '
  exit 0
fi

mkdir -p "$SDK/dist" "$TEST_SDK/dist"
docker run --rm \
  -v "$SDK":/sdk:ro \
  -v "$SDK/dist":/out-sdk \
  -v "$TEST_SDK/dist":/out-test \
  -v edma-contracts-work:/deps:ro \
  node:22 bash -c '
    set -e
    mkdir /tmp/sdk && cd /sdk && cp -r src tsconfig.json package.json /tmp/sdk/ && cd /tmp/sdk
    ln -s /deps/node_modules node_modules
    npx tsc -p .
    # Replace the previous output file by file (the mounted directories themselves stay).
    find /out-sdk /out-test -mindepth 1 -maxdepth 1 -type f -delete
    cp dist/* /out-sdk/
    cp dist/*.js /out-test/
    # Fingerprint of the sources this build was made from.
    cat $(ls src/*.ts | LC_ALL=C sort) | sha256sum | cut -d" " -f1 > /out-sdk/SOURCE_SHA256
    cp /out-sdk/SOURCE_SHA256 /out-test/SOURCE_SHA256
    echo "built $(ls dist/*.js | wc -l | tr -d " ") modules (source $(cut -c1-12 /out-sdk/SOURCE_SHA256))"
  '
