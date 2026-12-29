#!/bin/bash
# Started at login by the LaunchAgent com.edma.testnet.autostart (bin/launchagent.sh). Waits for
# the external volume (EDMA_DOCKER_DATA=external; none to wait for with internal) and Docker,
# refuses every situation in which starting would do harm, then
# starts the stack with its stored profiles and logs one health line. Every step is logged with
# a time stamp (~/Library/Logs/edma-testnet/autostart.log); the exit code names the reason:
#   0 started (or deliberately left stopped)   2 volume not mounted in time   3 Docker not up in time
#   4 Docker runs from another disk image      5 chain data missing          6 secrets check failed
#   7 compose up failed                        8 EDMA_DOCKER_DATA is neither external nor internal
. "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"
. "$MAC_DIR/lib/mac.sh"
TIMEOUT="${EDMA_AUTOSTART_TIMEOUT:-900}"
log() { echo "[$(ts)] autostart: $*"; }
stop_with() { log "NOT STARTED — $2"; exit "$1"; }
t0=$(date +%s)
elapsed() { echo $(( $(date +%s) - t0 )); }

mode="$(docker_data_mode 2>/dev/null)" || stop_with 8 "EDMA_DOCKER_DATA is '${EDMA_DOCKER_DATA:-}': must be external or internal (config/host.env, EDMA_HOME/host.local.env)"
log "begin (EDMA_HOME $EDMA_HOME, Docker data $mode$([ "$mode" = external ] && echo ", volume $EDMA_EXTERNAL_VOLUME" || true), timeout ${TIMEOUT} s)"
if [ -f "$EDMA_STATE_DIR/stopped" ]; then
  log "the owner stopped the testnet with 'bin/edma stop' ($(cat "$EDMA_STATE_DIR/stopped")): staying stopped; 'bin/edma start' clears this"
  exit 0
fi

if [ "$mode" = external ]; then
  n=0
  until volume_mounted "$EDMA_EXTERNAL_VOLUME"; do
    [ "$(elapsed)" -ge "$TIMEOUT" ] && stop_with 2 "the external volume $EDMA_EXTERNAL_VOLUME is not mounted after ${TIMEOUT} s: plug the SSD in, then run bin/edma start"
    [ $((n % 12)) -eq 0 ] && log "waiting for $EDMA_EXTERNAL_VOLUME to be mounted ($(elapsed) s)"
    n=$((n + 1)); sleep 5
  done
  log "volume mounted after $(elapsed) s"
else
  log "Docker's data is on the internal disk (EDMA_DOCKER_DATA=internal): no volume to wait for"
fi

n=0
until docker_up; do
  [ "$(elapsed)" -ge "$TIMEOUT" ] && stop_with 3 "Docker is not up after ${TIMEOUT} s: start Docker Desktop, then run bin/edma start"
  [ $((n % 12)) -eq 0 ] && log "waiting for Docker ($(elapsed) s)"
  n=$((n + 1)); sleep 5
done
log "Docker up after $(elapsed) s"

# Docker must be running from the disk image this installation was set up with: on the external
# volume (mode external), or on the internal disk and not on a removable volume (mode internal).
# If Docker Desktop started before the SSD was mounted it may run from another (empty) image:
# starting the stack there would create a NEW, empty chain next to the real one. The check after
# this one (exit 5) catches the same in both modes from the other side: a launched chain whose
# Docker volume is not there.
if sf="$(docker_settings_file)"; then
  data="$(docker_setting "$(cat "$sf")" DataFolder)"
  prob="$(docker_data_problem "$mode" "$data" "$EDMA_EXTERNAL_VOLUME")"
  [ -z "$prob" ] || stop_with 4 "$prob: quit Docker Desktop, check the disk, start Docker Desktop again"
fi
if [ -f "$EDMA_RUN_DIR/config/genesis.json" ] && ! docker volume inspect "${EDMA_COMPOSE_PROJECT}_reth_data" >/dev/null 2>&1; then
  stop_with 5 "the chain was launched (run/config/genesis.json exists) but Docker has no volume ${EDMA_COMPOSE_PROJECT}_reth_data: refusing to start an empty chain. README, \"Recovery: chain data lost\""
fi
# shellcheck disable=SC2046
check_secrets $(needed_secret_sets) 2>&1 | sed "s/^/[$(ts)] autostart: /" || true
# shellcheck disable=SC2046
check_secrets $(needed_secret_sets) >/dev/null 2>&1 || stop_with 6 "secrets check failed (lines above)"

log "starting (profiles: $(active_profiles))"
if ! compose up -d 2>&1 | sed "s/^/[$(ts)] compose: /"; then stop_with 7 "docker compose up failed (lines above)"; fi
# `compose up` exits non-zero through the pipe only with pipefail (set in common.sh).
log "started; first health check in 90 s"
sleep 90
"$MAC_DIR/bin/health.sh" --write-status 2>&1 | sed "s/^/[$(ts)] /" || true
log "done ($(elapsed) s)"
