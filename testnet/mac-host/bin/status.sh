#!/bin/bash
# Everything the owner wants to see at a glance (reads only). `bin/edma status` runs this.
. "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"
need docker "Docker Desktop"

say "EDMA testnet on this Mac — $(ts)"
info "project $EDMA_COMPOSE_PROJECT, EDMA_HOME $EDMA_HOME, tunnel $EDMA_TUNNEL, profiles: $(active_profiles)"
[ -f "$EDMA_STATE_DIR/stopped" ] && info "STOPPED by the owner ($(cat "$EDMA_STATE_DIR/stopped")): 'bin/edma start' to resume"

say "Health"
"$MAC_DIR/bin/health.sh" --verbose || true

if docker_up; then
  say "Containers"
  compose ps --all --format 'table {{.Service}}\t{{.State}}\t{{.Status}}' 2>/dev/null || warn "compose ps failed"
  say "Memory and CPU now (limit in the MEM USAGE column)"
  ids="$(docker ps -q --filter "label=com.docker.compose.project=$EDMA_COMPOSE_PROJECT")"
  # shellcheck disable=SC2086
  [ -n "$ids" ] && docker stats --no-stream --format 'table {{.Name}}\t{{.MemUsage}}\t{{.MemPerc}}\t{{.CPUPerc}}' $ids || info "no container running"
fi

say "Alerts firing in Prometheus (rules of ops/monitoring)"
alerts="$(curl -s -m 5 "http://127.0.0.1:$PROMETHEUS_HOST_PORT/api/v1/alerts" 2>/dev/null | jq -r '.data.alerts[]? | select(.state == "firing") | "\(.labels.severity // "?")  \(.labels.alertname)  \(.annotations.summary // "")"' 2>/dev/null || true)"
if [ -n "$alerts" ]; then printf '%s\n' "$alerts" | sed 's/^/   /'; else info "none (or Prometheus not reachable on 127.0.0.1:$PROMETHEUS_HOST_PORT)"; fi

say "L1 requests in the last hour (the provider's bill: bin/l1-requests.sh)"
"$MAC_DIR/bin/l1-requests.sh" --window 3600 --brief 2>/dev/null || info "no count available (the L1 proxy is not running)"

say "Backups"
last="$(ls -1t "$EDMA_BACKUP_DIR" 2>/dev/null | head -1 || true)"
[ -n "$last" ] && info "latest: $EDMA_BACKUP_DIR/$last" || info "none yet: bin/edma backup"

say "Where"
info "public: $PUBLIC_RPC_URL  $PUBLIC_WS_URL  https://$PUBLIC_EXPLORER_HOST"
info "local:  RPC edge http://127.0.0.1:$RPC_EDGE_HOST_PORT   explorer http://127.0.0.1:$EXPLORER_HOST_PORT   Prometheus http://127.0.0.1:$PROMETHEUS_HOST_PORT"
info "        sequencer op-reth http://127.0.0.1:$L2_HOST_PORT (all namespaces: never expose)   op-node http://127.0.0.1:$OP_NODE_HOST_PORT (admin)"
