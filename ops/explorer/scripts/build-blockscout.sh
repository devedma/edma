#!/usr/bin/env bash
# Build the Blockscout backend, optimism flavour, from Blockscout's own repository at a release tag.
#
# Why: Blockscout stopped publishing public chain-specific images after v9.0.2 (Aug 2025); since
# then ghcr.io/blockscout/blockscout-optimism-private holds them (anonymous pull: 401). The
# migration plan asks for >= v12.1.0 (DisputeGameFactory from config, empty gameCount() handled,
# void proofs ignored). This builds exactly what Blockscout's release-optimism.yml builds:
# docker/Dockerfile with CHAIN_TYPE=optimism, RELEASE_VERSION, BLOCKSCOUT_VERSION.
#
#   scripts/build-blockscout.sh [version] [tag]      default 12.1.0, edma/blockscout-optimism:<version>-local
#
# The source is fetched by Docker from the git tag (the tag's commit is printed and should be
# recorded). Takes 15–40 min and several GB of build cache. Use the image with
# BLOCKSCOUT_IMAGE=<tag> in .env (pin it by the printed image id / pushed digest at launch).
set -euo pipefail
VERSION="${1:-12.1.0}"
TAG="${2:-edma/blockscout-optimism:${VERSION}-local}"
COMMIT="$(git ls-remote https://github.com/blockscout/blockscout.git "refs/tags/v${VERSION}^{}" "refs/tags/v${VERSION}" | head -1 | cut -f1)"
[ -n "$COMMIT" ] || { echo "no tag v${VERSION} in blockscout/blockscout" >&2; exit 2; }
echo "building Blockscout v${VERSION} (commit ${COMMIT}) as ${TAG}"
docker build \
  --build-arg CHAIN_TYPE=optimism \
  --build-arg RELEASE_VERSION="${VERSION}" \
  --build-arg BLOCKSCOUT_VERSION="v${VERSION}" \
  -f docker/Dockerfile \
  -t "$TAG" \
  "https://github.com/blockscout/blockscout.git#${COMMIT}"
echo "built ${TAG}: $(docker image inspect "$TAG" --format '{{.Id}}') from blockscout v${VERSION} ${COMMIT}"
