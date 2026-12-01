#!/bin/bash
# Build @edma/sdk and run its tests against the contracts in the Hardhat network. Docker only.
#   packages/sdk/scripts/test.sh
# (The full contract suite, which includes these files, is
#  scripts/docker-hardhat.sh --only "src test script" -- test   — run build.sh first.)
#
# The fingerprint of the current sources is computed here, on the host, and handed to the test
# loader (EDMA_SDK_SOURCE_SHA256): the tests refuse to run if the build they find was made from
# other sources. When scripts/docker-hardhat.sh mounts packages/sdk itself (EDMA_SDK_DIR) the
# loader checks against the mounted sources instead; this variable is then simply not needed.
set -euo pipefail

SDK="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO="$(cd "$SDK/../.." && pwd)"

"$SDK/scripts/build.sh"
FINGERPRINT="$(cd "$SDK" && cat $(ls src/*.ts | LC_ALL=C sort) | shasum -a 256 | cut -d" " -f1)"
FILES=()
for f in "$REPO"/packages/contracts/test/sdk/*.test.js; do
  FILES+=("test/sdk/$(basename "$f")")
done
"$REPO/scripts/docker-hardhat.sh" --only "src test" --env "EDMA_SDK_SOURCE_SHA256=$FINGERPRINT" -- test "${FILES[@]}"
