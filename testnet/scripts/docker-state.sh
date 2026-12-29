# What Docker holds of this project. Sourced by lib.sh and by mac-host/lib/common.sh, which both set
# PROJECT and RUN_DIR and define die().

# The op-deployer containers that run now (label: deployer() in lib.sh).
op_deployer_containers() { docker ps -q --filter "label=edma.op-deployer=$PROJECT"; }

genesis_hash() { shasum -a 256 < "$RUN_DIR/config/genesis.json" | cut -d' ' -f1; }

# fresh_volumes <this launch>: the Docker volumes of this project must be the ones this launch made.
# Those of an earlier chain would be taken over silently (op-reth's database, the keeper's state,
# Blockscout's). RUN_DIR/volumes.launch records what this launch may own: "02" (only op-deployer's
# cache can exist), then the hash of the L2 genesis, written at the end of 03. A backup leaves the
# record out: it speaks about the volumes of one machine.
fresh_volumes() {
  local mark="$RUN_DIR/volumes.launch" had="" old
  [ ! -f "$mark" ] || had="$(cat "$mark")"
  [ "$had" != "$1" ] || [ "$1" = 02 ] || return 0
  old="$(docker volume ls -q)" || die "Docker does not list its volumes"
  old="$(grep "^${PROJECT}_" <<< "$old" || true)"
  [ -z "$had" ] || old="$(grep -vx "${PROJECT}_deployer_cache" <<< "$old" || true)"
  [ -z "$old" ] || die "Docker volumes of an EARLIER installation of $PROJECT exist; this launch would continue on their data:
$(sed 's/^/     /' <<< "$old")
   Nothing was started on them. Removing them is the owner's decision: README of testnet/mac-host, \"Volumes of an earlier test\"."
  printf '%s\n' "$1" > "$mark"
}
