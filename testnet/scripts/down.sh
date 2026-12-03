#!/bin/bash
# Stop the rehearsal stack: ONLY the Compose project edma-testnet-rehearsal. Never a global prune.
#   scripts/down.sh            stop and remove the containers and the network; keep the volumes
#   scripts/down.sh --wipe     also remove this project's volumes and the generated .run/ files
#                              (.secrets/ is kept; delete it by hand to get new throwaway keys)
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
# Mode "sepolia" is the live testnet of testnet/mac-host: never stopped or wiped from here.
[ "${L1_MODE:-local}" = "sepolia" ] && die "mode sepolia: use testnet/mac-host/bin/edma stop (a live chain is never wiped by a script)"
: "${L1_EXTRA_ARGS:=}"; export L1_EXTRA_ARGS
# Mode "beacon": compose() adds compose.beacon.yaml; the replica pair (profile "replica") goes too.
export COMPOSE_PROFILES="replica"
if [ "${1:-}" = "--wipe" ]; then
  compose down --volumes --remove-orphans
  docker volume rm "${PROJECT}_deployer_cache" >/dev/null 2>&1 || true
  if [ -d "$RUN_DIR" ]; then mv "$RUN_DIR" "$RUN_DIR.old.$(date +%s)"; echo "moved .run aside (delete the .run.old.* directories when no longer needed)"; fi
else
  compose down --remove-orphans
fi
docker ps -a --filter "label=com.docker.compose.project=$PROJECT" --format '{{.Names}}' | grep . && die "containers of $PROJECT are still present" || echo "no container of $PROJECT is left"
