#!/usr/bin/env bash
# Every Blockscout variable this stack sets must be read by the pinned image: a misspelt or
# retired name is silently ignored by Blockscout. Greps the image's own runtime configuration
# (releases/<v>/runtime.exs, config/runtime/prod.exs, apps/*/config/prod/*.exs) and, for the few
# read inside compiled modules, the release's .beam files. Prints the names it cannot find.
#   scripts/check-env-names.sh [image]        (default: the backend image of compose.yaml)
# Exit 0: all found. 1: some not found (listed). Needs Docker only.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
IMAGE="${1:-$(sed -nE 's/^ *image: \$\{BLOCKSCOUT_IMAGE:-([^}]+)\}.*/\1/p' "$HERE/compose.yaml")}"
# Names set by envs/blockscout.env and by the backend's environment block of compose.yaml.
names="$( { grep -E '^[A-Z][A-Z0-9_]*=' "$HERE/envs/blockscout.env" | cut -d= -f1;
            awk '/^  backend:/{b=1;next} /^  [a-z]/{b=0} b && /^      [A-Z][A-Z0-9_]*:/{sub(/^ +/,"");sub(/:.*/,"");print}' "$HERE/compose.yaml"; } | sort -u)"
# Known not to be runtime variables of this release (documented in README §6):
#   CHAIN_TYPE: compile time (the image is the optimism build).
#   INDEXER_OPTIMISM_L1_DISPUTE_GAME_FACTORY_CONTRACT, INDEXER_OPTIMISM_L2_ISTHMUS_TIMESTAMP,
#   INDEXER_OPTIMISM_L2_JOVIAN_TIMESTAMP, ECTO_SSL_MODE: read by v12.1.0 only; harmless on 9.0.2.
#   ECTO_USE_SSL: read inside a compiled module (apps/explorer/lib/explorer/repo/config_helper.ex,
#   ssl_enabled?/0, checked at tag v9.0.2), so not visible to the grep below.
skip=" ECTO_USE_SSL CHAIN_TYPE ECTO_SSL_MODE INDEXER_OPTIMISM_L1_DISPUTE_GAME_FACTORY_CONTRACT INDEXER_OPTIMISM_L2_ISTHMUS_TIMESTAMP INDEXER_OPTIMISM_L2_JOVIAN_TIMESTAMP "
docker run --rm -i --entrypoint sh "$IMAGE" -c '
  missing=0; skipped=""
  files="$(ls /app/releases/*/runtime.exs /app/releases/*/config_helper.exs /app/config/runtime/prod.exs /app/apps/*/config/prod/*.exs 2>/dev/null)"
  while read -r n; do
    [ -n "$n" ] || continue
    case "'"$skip"'" in *" $n "*) skipped="$skipped $n"; continue ;; esac
    if grep -q -F "\"$n\"" $files; then continue; fi
    if grep -r -q -a -F "$n" /app/lib 2>/dev/null; then continue; fi
    echo "NOT READ by this image: $n"; missing=1
  done
  echo "checked against $(ls -d /app/releases/*/ | head -1); skipped (see README):$skipped"
  exit $missing
' <<< "$names"
