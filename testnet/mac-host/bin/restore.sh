#!/bin/bash
# Restore the deployment state of a backup (bin/backup.sh) into EDMA_HOME/run — e.g. on a new
# Mac, a server, or after EDMA_HOME was lost. Keys are not in a backup: the owner puts them back.
#
#   bin/restore.sh <backup dir>          check the MANIFEST, copy into an EMPTY run directory
#   bin/restore.sh <backup dir> --check  only check the MANIFEST
# It never overwrites: a run directory with a different genesis is refused (two chains would mix).
# Docker volumes of this project that are here already are refused too: they may hold another chain.
# EDMA_KEEP_VOLUMES=1 says they are this chain's (only EDMA_HOME was lost, or the volumes were copied).
# The chain itself is then rebuilt from L1: README, "Recovery: chain data lost".
. "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"
src="${1:?usage: $0 <backup dir> [--check]}"; [ -f "$src/MANIFEST" ] || die "$src has no MANIFEST"
(cd "$src" && shasum -a 256 -c MANIFEST --quiet) || die "MANIFEST check failed: the backup is damaged"
echo "MANIFEST ok ($(wc -l < "$src/MANIFEST" | tr -d ' ') files)"
[ "${2:-}" = --check ] && exit 0
if [ -f "$EDMA_RUN_DIR/config/genesis.json" ]; then
  if cmp -s "$EDMA_RUN_DIR/config/genesis.json" "$src/run/config/genesis.json"; then
    echo "the run directory already holds this chain: nothing to restore"; exit 0
  fi
  die "$EDMA_RUN_DIR holds ANOTHER chain's genesis: refusing to mix; move it aside first"
fi
umask 077
mkdir -p "$EDMA_RUN_DIR"; chmod 700 "$EDMA_HOME" "$EDMA_RUN_DIR"
launch=02; [ ! -f "$src/run/config/genesis.json" ] || launch="$(shasum -a 256 < "$src/run/config/genesis.json" | cut -d' ' -f1)"
if [ "${EDMA_KEEP_VOLUMES:-0}" = 1 ]; then echo "$launch" > "$EDMA_RUN_DIR/volumes.launch"; else fresh_volumes "$launch"; fi
cp -Rp "$src/run/." "$EDMA_RUN_DIR/"
if [ -f "$src/roles.env" ] && [ ! -f "$EDMA_SECRETS_DIR/roles.env" ]; then cp -p "$src/roles.env" "$EDMA_SECRETS_DIR/roles.env"; chmod 600 "$EDMA_SECRETS_DIR/roles.env"; fi
echo "restored into $EDMA_RUN_DIR. Next: the owner's key files (bin/secrets-init.sh lists them), then README \"Recovery: chain data lost\"."
[ -f "$src/keeper-state.json" ] && echo "keeper state: after 'bin/edma enable edma', docker cp $src/keeper-state.json edma-tn-keeper:/state/ and restart it (optional: the keeper rebuilds it from the chain)"
