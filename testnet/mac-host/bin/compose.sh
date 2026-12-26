#!/bin/bash
# docker compose for the Mac-host project (default `edma-testnet`), with everything it needs:
#   - the pins (testnet/versions.env, config/versions.env) and settings (config/host.env) exported,
#     so that Compose interpolates them in every included file;
#   - the role ADDRESSES of roles.env and, once the explorer is configured, its generated
#     addresses (state/explorer-runtime.env) and its local database secrets (explorer.env);
#   - the project's Docker network (created here if missing; never removed by any script);
#   - COMPOSE_PROFILES from EDMA_TUNNEL and state/profiles, unless the caller set it;
#   - before anything that starts containers, the secrets guard (lib/common.sh).
#
# Usage: bin/compose.sh <docker compose arguments>      e.g. bin/compose.sh ps
# testnet/scripts/lib.sh calls it in mode `sepolia` (EDMA_L1_MODE=sepolia) instead of its own files.
. "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"
need docker "Docker Desktop"; need jq "macOS 15+ ships /usr/bin/jq"

set -a
# shellcheck disable=SC1091
. "$TESTNET_DIR/versions.env"; . "$TESTNET_DIR/config/chain.env"; . "$MAC_DIR/config/versions.env"
set +a
export_role_addresses

# The explorer is part of the model only once it is configured (bin/explorer-config.sh): its
# compose file requires its addresses and secrets at load time, profile or not.
FILES=(-f "$MAC_DIR/compose.yaml")
if [ -f "$EDMA_STATE_DIR/explorer-runtime.env" ] && [ -f "$EDMA_SECRETS_DIR/explorer.env" ]; then
  export_public_env "$EDMA_STATE_DIR/explorer-runtime.env"
  export_secret_env "$EDMA_SECRETS_DIR/explorer.env"
  FILES+=(-f "$MAC_DIR/compose.explorer.yaml")
fi

: "${COMPOSE_PROFILES:=$(active_profiles)}"
export COMPOSE_PROFILES

# Guard: starting anything needs the secrets of the active profiles, correctly protected.
case " $* " in
  *" up "*|*" start "*|*" restart "*|*" create "*|*" run "*)
    # shellcheck disable=SC2046
    check_secrets $(needed_secret_sets) || die "secrets check failed (README, \"Secrets layout\"); nothing was started"
    mkdir -p "$EDMA_RUN_DIR" "$EDMA_STATE_DIR/public"; chmod 700 "$EDMA_RUN_DIR" "$EDMA_STATE_DIR"
    [ -f "$EDMA_STATE_DIR/prometheus.yml" ] || "$MAC_DIR/bin/render-config.sh" >/dev/null
    if ! docker network inspect "$EDMA_DOCKER_NETWORK" >/dev/null 2>&1; then
      docker network create "$EDMA_DOCKER_NETWORK" >/dev/null
      info "created the Docker network $EDMA_DOCKER_NETWORK"
    fi ;;
  *" config "*)
    case " $* " in *" --no-env-resolution "*) ;; *)
      [ "${EDMA_ALLOW_CONFIG_WITH_ENV:-0}" = "1" ] || die "docker compose config would print the env files' values (keys): add --no-env-resolution (or EDMA_ALLOW_CONFIG_WITH_ENV=1 on a throw-away installation)" ;;
    esac ;;
esac

exec docker compose -p "$EDMA_COMPOSE_PROJECT" "${FILES[@]}" "$@"
