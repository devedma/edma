#!/bin/bash
# Back up what cannot be rebuilt from L1 — NEVER a key (README, "Backup and restore").
#
#   bin/backup.sh [--with-blockscout-db] [--no-docker]
#
# Into EDMA_BACKUP_DIR/<UTC time>/ (0700): from EDMA_HOME/run the op-deployer workdir (intent,
# state.json), superchain.json, implementations.json, config/{genesis,rollup,l1,deploy-config,
# l1-chain-config}.json, proposer.env (game factory address), l1.env of the run (mode and chain
# id), the EDMA address files, Safe batch files and ABIs (run/edma/*.json, run/edma/artifacts); roles.env (addresses only);
# the keeper's state file (from its volume); the git commit and the pins; optionally a pg_dump of
# Blockscout. A MANIFEST with SHA-256 of every file. Then a scan: if any file looks like a key,
# the backup is refused and moved aside.
# Not backed up, by design: the chain database (re-derived from L1: README "Recovery"), SafeDB
# (must never be restored from a snapshot: plan 5.2), any key, jwt.hex, URLs with API keys.
. "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"
WITH_DB=false; DOCKER=true
for a in "$@"; do case "$a" in --with-blockscout-db) WITH_DB=true ;; --no-docker) DOCKER=false ;; *) die "usage: $0 [--with-blockscout-db] [--no-docker]" ;; esac; done
[ -d "$EDMA_RUN_DIR" ] || die "no run directory $EDMA_RUN_DIR: nothing launched yet"
repo="$(real_dir "$EDMA_REPO_DIR")"
mkdir -p "$EDMA_BACKUP_DIR"
is_under "$(real_dir "$EDMA_BACKUP_DIR")" "$repo" && die "EDMA_BACKUP_DIR is inside the repository"
umask 077
dest="$EDMA_BACKUP_DIR/$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$dest"
copy() { # <relative path under run> — copied when present
  local src="$EDMA_RUN_DIR/$1"
  [ -e "$src" ] || return 0
  mkdir -p "$dest/run/$(dirname "$1")"; cp -p "$src" "$dest/run/$1"
}
for f in deployer/intent.toml deployer/state.json superchain.json implementations.json \
         config/genesis.json config/rollup.json config/l1.json config/deploy-config.json config/l1-chain-config.json \
         proposer.env l1.env steps.txt timings.txt; do copy "$f"; done
for f in "$EDMA_RUN_DIR"/edma/*.json; do [ -e "$f" ] && copy "edma/$(basename "$f")"; done
while IFS= read -r f; do copy "${f#"$EDMA_RUN_DIR"/}"; done < <(find "$EDMA_RUN_DIR/edma/artifacts" -type f 2>/dev/null)   # ABIs: the signing sheet decodes with them
[ -f "$EDMA_SECRETS_DIR/roles.env" ] && cp -p "$EDMA_SECRETS_DIR/roles.env" "$dest/roles.env"
if $DOCKER && docker_up; then
  docker cp "$(container keeper):/state/keeper-state.json" "$dest/keeper-state.json" >/dev/null 2>&1 || true
  if $WITH_DB; then
    docker exec edma-explorer-tn-db pg_dump -U blockscout -Fc blockscout > "$dest/blockscout.pgdump" 2>/dev/null \
      && info "Blockscout database dumped" || { rm -f "$dest/blockscout.pgdump"; warn "Blockscout dump failed (explorer running?)"; }
  fi
fi
{ echo "commit=$(git -C "$EDMA_REPO_DIR" rev-parse HEAD 2>/dev/null || echo unknown)"; echo "time=$(ts)"
  cat "$TESTNET_DIR/versions.env" "$MAC_DIR/config/versions.env" 2>/dev/null | grep -E '^[A-Z_]+_IMAGE=' || true; } > "$dest/PROVENANCE"

# Safety net: a file that looks like key material refuses the whole backup.
if grep -rIlE '(PRIVATE_KEY|_SEQUENCER_KEY|RELAYER_KEY|KEEPER_KEY|TUNNEL_TOKEN|L1_RPC_URL|L1_BEACON_URL|mnemonic)[[:space:]]*=' "$dest" >/dev/null 2>&1 \
   || find "$dest" \( -name 'keys.env' -o -name '*.hex' -o -name 'mnemonic*' -o -name 'tunnel.token' \) | grep -q .; then
  mv "$dest" "$dest.REFUSED"
  die "a file in the backup looks like a key or a provider URL: moved aside to $dest.REFUSED — inspect and delete it by hand"
fi
(cd "$dest" && find . -type f ! -name MANIFEST | sort | while read -r f; do shasum -a 256 "$f"; done) > "$dest/MANIFEST"
echo "backup: $dest ($(find "$dest" -type f | wc -l | tr -d ' ') files, $(du -sh "$dest" | cut -f1)); no key inside"
echo "copy it off this Mac too (another disk or an encrypted cloud folder): the external SSD and this Mac are one site"
