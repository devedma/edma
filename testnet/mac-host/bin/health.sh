#!/bin/bash
# Is the testnet healthy right now? One line, and an exit code:
#   HEALTH OK: …    exit 0         HEALTH WARN: <first warning> …   exit 0
#   HEALTH FAIL: <first reason> (+n more)   exit 1
#
#   bin/health.sh [--verbose] [--json] [--write-status] [--notify]
#     --verbose        every check, one per line
#     --json           the facts as JSON on stdout (instead of the line)
#     --write-status   EDMA_HOME/state/public/status.json (served on the optional status host:
#                      heads, lags, ok/fail and the first reason; no balance, no disk, no address)
#     --notify         a macOS notification when the result changes (ok ↔ fail)
#
# Checks: Docker; every container of the active profiles running and not unhealthy; unsafe head
# fresh (sequencer producing); safe-head lag (batches reaching L1; the 12 h sequencing window);
# L1 head fresh (provider and proxy); batcher and proposer balances on L1; the RPC edge answers
# chain id 7410; tunnel connected; explorer API and keeper health when their profiles are on;
# free space on the disk that holds Docker's data (the external volume, or the internal disk with
# EDMA_DOCKER_DATA=internal) and inside Docker's disk image.
. "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"
. "$MAC_DIR/lib/mac.sh"
VERBOSE=false; JSON=false; WRITE=false; NOTIFY=false
for a in "$@"; do case "$a" in --verbose) VERBOSE=true ;; --json) JSON=true ;; --write-status) WRITE=true ;; --notify) NOTIFY=true ;;
  *) die "usage: $0 [--verbose] [--json] [--write-status] [--notify]" ;; esac; done
export_role_addresses
now=$(date +%s)
P=(); W=(); F=()
fail() { P+=("$*"); $VERBOSE && echo "   ✗ $*" || true; }
warnx() { W+=("$*"); $VERBOSE && echo "   ! $*" || true; }
fact() { F+=("$*"); $VERBOSE && echo "   ✓ $*" || true; }
SEQ_WINDOW_S=$((3600 * 12))   # rollup.json seq_window_size 3600 L1 blocks × 12 s (README, "Sequencing window")
unsafe_n=null; safe_n=null; fin_n=null; unsafe_age=null; safe_lag=null; l1_age=null

# ── Docker and containers ─────────────────────────────────────────────────────────────────────
if docker_up; then
  expected="l1 op-reth op-node op-batcher op-proposer rpc-edge prometheus blackbox"
  profile_on tunnel && expected="$expected cloudflared"
  profile_on tunnel-stub && expected="$expected tunnel-stub"
  profile_on edma && expected="$expected keeper relayer chain-exporter"
  profile_on explorer && expected="$expected db redis backend explorer proxy"
  ps="$(compose ps --all --format json 2>/dev/null | jq -c -s 'map(if type == "array" then .[] else . end)' 2>/dev/null || echo '[]')"
  down=""
  for s in $expected; do
    st="$(jq -r --arg s "$s" 'map(select(.Service == $s)) | .[0] | if . == null then "missing" else (.State + (if (.Health // "") == "unhealthy" then "/unhealthy" else "" end)) end' <<< "$ps")"
    [ "$st" = running ] || down="$down $s($st)"
  done
  [ -z "$down" ] && fact "all $(wc -w <<< "$expected" | tr -d ' ') containers running" || fail "not running:$down"
else
  fail "Docker engine not reachable (Docker Desktop not started, or the external disk is gone)"
fi

# ── chain heads (op-node, loopback) ───────────────────────────────────────────────────────────
ss="$(rpc_local "$OP_NODE_HOST_PORT" optimism_syncStatus 2>/dev/null | jq -c '.result // empty' 2>/dev/null || true)"
if [ -z "$ss" ]; then
  fail "op-node does not answer on 127.0.0.1:$OP_NODE_HOST_PORT"
else
  read -r unsafe_n unsafe_t safe_n safe_t fin_n fin_t l1_t <<< "$(jq -r '[.unsafe_l2.number, .unsafe_l2.timestamp, .safe_l2.number, .safe_l2.timestamp, .finalized_l2.number, .finalized_l2.timestamp, .head_l1.timestamp] | @tsv' <<< "$ss")"
  unsafe_age=$((now - unsafe_t)); safe_lag=$((unsafe_t - safe_t)); l1_age=$((now - l1_t))
  if [ "$unsafe_age" -gt "$HEALTH_MAX_UNSAFE_AGE_S" ]; then fail "unsafe head #$unsafe_n is ${unsafe_age} s old: the sequencer is not producing blocks"
  else fact "unsafe #$unsafe_n (${unsafe_age} s old)"; fi
  pct=$((safe_lag * 100 / SEQ_WINDOW_S))
  if [ "$safe_lag" -gt "$HEALTH_SAFE_LAG_FAIL_S" ]; then fail "safe head ${safe_lag} s behind (${pct} % of the 12 h sequencing window): batches are not reaching L1"
  elif [ "$safe_lag" -gt "$HEALTH_SAFE_LAG_WARN_S" ]; then warnx "safe head ${safe_lag} s behind (${pct} % of the sequencing window)"
  else fact "safe #$safe_n (lag ${safe_lag} s), finalized #$fin_n"; fi
  fin_lag=$((unsafe_t - fin_t))
  [ "$fin_lag" -gt "$HEALTH_FINALIZED_LAG_WARN_S" ] && warnx "finalized head ${fin_lag} s behind (L1 finality or derivation stalled; withdrawals and the keeper wait for it)"
  if [ "$l1_age" -gt "$HEALTH_MAX_L1_AGE_S" ]; then fail "L1 head seen by op-node is ${l1_age} s old: L1 provider or proxy down"
  else fact "L1 head ${l1_age} s old"; fi
fi

# ── balances on L1 (through the proxy; addresses from roles.env) ─────────────────────────────
balance_check() { # <role> <address var> <minimum> <fail|warn>
  local addr="${!2:-}" res eth
  [ -n "$addr" ] || { warnx "$1: no ${2} in roles.env"; return; }
  res="$(rpc_local "$L1_HOST_PORT" eth_getBalance "[\"$addr\",\"latest\"]" 2>/dev/null | jq -r '.result // empty' 2>/dev/null || true)"
  [ -n "$res" ] || { fail "$1 balance unreadable (L1 proxy on 127.0.0.1:$L1_HOST_PORT)"; return; }
  eth="$(wei_hex_to_eth "$res")"
  if ge "$eth" "$3"; then fact "$1 $eth ETH"
  elif [ "$4" = fail ]; then fail "$1 has $eth ETH (< $3): top it up (README, \"Funding\")"
  else warnx "$1 has $eth ETH (< $3)"; fi
}
balance_check batcher BATCHER_ADDRESS "$HEALTH_MIN_BATCHER_ETH" fail
balance_check proposer PROPOSER_ADDRESS "$HEALTH_MIN_PROPOSER_ETH" fail
if profile_on edma; then
  balance_check keeper KEEPER_ADDRESS "$EDMA_KEEPER_MIN_L1_BALANCE_ETH" warn
  balance_check relayer RELAYER_ADDRESS 0.1 warn
fi

# ── public edge, tunnel, explorer, keeper ─────────────────────────────────────────────────────
cid="$(rpc_local "$RPC_EDGE_HOST_PORT" eth_chainId 2>/dev/null | jq -r '.result // empty' 2>/dev/null || true)"
[ "$cid" = 0x1cf2 ] && fact "RPC edge: chain 7410" || fail "RPC edge (127.0.0.1:$RPC_EDGE_HOST_PORT) does not answer chain id 7410 (got '${cid:-nothing}')"
http_ok() { [ "$(curl -s -o /dev/null -m 10 -w '%{http_code}' "$1" 2>/dev/null)" = 200 ]; }
if profile_on tunnel || profile_on tunnel-stub; then
  http_ok "http://127.0.0.1:$TUNNEL_METRICS_HOST_PORT/ready" && fact "tunnel connected$(profile_on tunnel-stub && echo ' (stub)' || true)" \
    || fail "tunnel not connected (cloudflared /ready on 127.0.0.1:$TUNNEL_METRICS_HOST_PORT)"
fi
if profile_on explorer; then
  http_ok "http://127.0.0.1:$EXPLORER_HOST_PORT/api/v2/stats" && fact "explorer API up" || fail "explorer API (127.0.0.1:$EXPLORER_HOST_PORT/api/v2/stats) not answering"
fi
if profile_on edma; then
  http_ok "http://127.0.0.1:$KEEPER_HOST_PORT/healthz" && fact "keeper healthy" || fail "keeper /healthz not 200 (docker logs edma-tn-keeper)"
fi

# ── disk ──────────────────────────────────────────────────────────────────────────────────────
if ! mode="$(docker_data_mode 2>/dev/null)"; then
  fail "EDMA_DOCKER_DATA is '${EDMA_DOCKER_DATA:-}': must be external or internal (config/host.env)"
elif [ "$mode" = internal ]; then
  # Docker's data on the internal disk: no volume to miss; measure the disk that holds it.
  data="$(sf="$(docker_settings_file)" && docker_setting "$(cat "$sf")" DataFolder || true)"
  prob="$(docker_data_problem internal "$data" "$EDMA_EXTERNAL_VOLUME")"
  if [ -n "$prob" ]; then fail "$prob"
  else
    gb="$(free_gb "$(docker_data_path "$data")")"
    [ "$gb" -ge "$HEALTH_MIN_DISK_GB" ] && fact "internal disk ${gb} GB free" || fail "internal disk has ${gb} GB free (< $HEALTH_MIN_DISK_GB)"
  fi
elif [ -d "$EDMA_EXTERNAL_VOLUME" ]; then
  gb="$(free_gb "$EDMA_EXTERNAL_VOLUME")"
  [ "$gb" -ge "$HEALTH_MIN_DISK_GB" ] && fact "volume ${gb} GB free" || fail "external volume has ${gb} GB free (< $HEALTH_MIN_DISK_GB)"
else
  fail "external volume $EDMA_EXTERNAL_VOLUME is not mounted"
fi
if docker_up; then
  vm_kb="$(docker exec "$(container l1-proxy)" df -Pk / 2>/dev/null | awk 'NR==2 {print $4}' || true)"
  if [ -n "$vm_kb" ]; then
    gb=$((vm_kb / 1048576))
    [ "$gb" -ge "$HEALTH_MIN_VM_DISK_GB" ] && fact "Docker disk ${gb} GB free" || fail "Docker's disk image has ${gb} GB free (< $HEALTH_MIN_VM_DISK_GB): raise its limit in Docker Desktop"
  fi
fi

# ── result ────────────────────────────────────────────────────────────────────────────────────
if [ "${#P[@]}" -gt 0 ]; then
  result=fail; line="HEALTH FAIL: ${P[0]}$( [ "${#P[@]}" -gt 1 ] && echo " (+$(( ${#P[@]} - 1 )) more: --verbose)" || true)"
elif [ "${#W[@]}" -gt 0 ]; then
  result=warn; line="HEALTH WARN: ${W[0]} | $(IFS=';'; echo "${F[*]}")"
else
  result=ok; line="HEALTH OK: $(IFS=';'; echo "${F[*]}" | sed 's/;/, /g')"
fi

summary="$(jq -n --arg r "$result" --arg first "${P[0]:-${W[0]:-}}" --argjson t "$now" \
  --argjson un "${unsafe_n:-null}" --argjson sn "${safe_n:-null}" --argjson fn "${fin_n:-null}" \
  --argjson ua "${unsafe_age:-null}" --argjson sl "${safe_lag:-null}" --argjson la "${l1_age:-null}" \
  '{time: ($t | todate), chainId: 7410, result: $r, reason: (if $first == "" then null else $first end),
    unsafe: $un, safe: $sn, finalized: $fn, unsafeAgeSeconds: $ua, safeLagSeconds: $sl, l1HeadAgeSeconds: $la}')"
if $WRITE; then
  mkdir -p "$EDMA_STATE_DIR/public"
  printf '%s\n' "$summary" > "$EDMA_STATE_DIR/public/status.json.tmp" && mv "$EDMA_STATE_DIR/public/status.json.tmp" "$EDMA_STATE_DIR/public/status.json"
  chmod 644 "$EDMA_STATE_DIR/public/status.json"
fi
if $NOTIFY; then
  last="$(cat "$EDMA_STATE_DIR/health.last" 2>/dev/null || echo unknown)"
  now_state=$([ "$result" = fail ] && echo fail || echo ok)
  if [ "$now_state" != "$last" ] && [ "$last" != unknown ] || { [ "$last" = unknown ] && [ "$now_state" = fail ]; }; then
    osascript -e 'on run argv' -e 'display notification (item 1 of argv) with title "EDMA testnet"' -e 'end run' "$line" >/dev/null 2>&1 || true
  fi
  echo "$now_state" > "$EDMA_STATE_DIR/health.last"
fi
if $JSON; then printf '%s\n' "$summary"; else echo "[$(ts)] $line"; fi
[ "$result" = fail ] && exit 1 || exit 0
