#!/bin/bash
# Build @edma/sdk and run its tests against the contracts in the Hardhat network. Docker only.
#   packages/sdk/scripts/test.sh
# (The full contract suite, which includes these files, is
#  scripts/docker-hardhat.sh --only "src test" -- test   — run build.sh first.)
set -euo pipefail

SDK="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO="$(cd "$SDK/../.." && pwd)"

"$SDK/scripts/build.sh"
FILES=()
for f in "$REPO"/packages/contracts/test/sdk/*.test.js; do
  FILES+=("test/sdk/$(basename "$f")")
done
"$REPO/scripts/docker-hardhat.sh" --only "src test" -- test "${FILES[@]}"
