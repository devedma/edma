#!/bin/bash
# The launch cost guard (README, "Launch cost on Sepolia"). Reads Sepolia through the L1 proxy
# (127.0.0.1:L1_HOST_PORT; read-only calls) and the deployer's ADDRESS from roles.env.
#
#   bin/launch-cost.sh            estimate op-deployer's cost at today's fees and check it against
#                                 EDMA_LAUNCH_MAX_ETH and the deployer's balance; also check the
#                                 provider's eth_estimateGas cap. Exit 1 = do not launch.
#   bin/launch-cost.sh --start    the same, and when it passes record the balance it read as the
#                                 start of the spend (unless this launch has a record already)
#   bin/launch-cost.sh --watch <pid>
#                                 while process <pid> (a launch step) runs: every 15 s compare the
#                                 deployer's spend since the start of this launch with
#                                 EDMA_LAUNCH_MAX_ETH; above it twice in a row, STOP the op-deployer
#                                 container (op-deployer resumes where it stopped: testnet README
#                                 6.1). It says "stopped" only when a container was stopped, and
#                                 keeps trying until then. An answer that is no balance is ignored.
#
# How the cost is computed:
#   gas    EDMA_LAUNCH_GAS (367,092,146: op-deployer on Sepolia's state, inferred from the
#          Amsterdam rehearsal, testnet README 8.0) + EDMA_LAUNCH_GAS_MARGIN_PCT
#   price  base fee of the latest block + the tip op-deployer will bid. op-deployer has no fee
#          flag; it bid 1 gwei first on the rehearsal L1 and climbed to 5–25 gwei where the node's
#          fee oracle learnt from its own bids (README 6.1). Three prices are shown:
#            node    base fee + the provider's eth_maxPriorityFeePerGas
#            floor   base fee + max(that, EDMA_LAUNCH_MIN_TIP_GWEI)      ← the guard uses this
#            worst   base fee + EDMA_LAUNCH_WORST_TIP_GWEI (the rehearsal's worst bid)
. "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"
export_role_addresses
set -a; # shellcheck disable=SC1091
. "$TESTNET_DIR/versions.env"; set +a
STATE_FILE="$EDMA_STATE_DIR/launch-spend.json"
WATCH_SECONDS=15

rpc_result() { # <method> [params]: the result, or empty (an error is reported by name only)
  rpc_local "$L1_HOST_PORT" "$1" "${2:-[]}" 2>/dev/null | jq -r 'if .error then "ERROR:" + (.error.message // "?") else (.result // "") end' 2>/dev/null || true
}
balance_wei() { # the deployer's balance; fails (and prints nothing) when the L1 gives none
  local b; b="$(rpc_result eth_getBalance "[\"$L1_DEPLOYER_ADDRESS\",\"latest\"]")"
  [[ "$b" =~ ^0x[0-9a-fA-F]+$ ]] && awk -v b="$(hex_to_dec "$b")" 'BEGIN { printf "%.0f\n", b }'   # jq writes 2e+18
}

# Sets start: the balance this launch's spend is counted from. A first run, an unusable record, or
# money added since: count from <balance>.
start_balance() { # <balance in wei>
  mkdir -p "$EDMA_STATE_DIR"
  start="$(jq -r '.startBalanceWei // empty' "$STATE_FILE" 2>/dev/null || true)"
  if ! [[ "$start" =~ ^[0-9]+$ ]] || ! ge "$start" "$1"; then
    start="$1"; jq -n --arg b "$start" --arg t "$(ts)" '{startBalanceWei: $b, since: $t}' > "$STATE_FILE"
  fi
}

[ -n "${L1_DEPLOYER_ADDRESS:-}" ] || die "no L1_DEPLOYER_ADDRESS in roles.env"

if [ "${1:-}" = "--watch" ]; then
  pid="${2:?--watch needs the pid of the launch step}"
  mkdir -p "$EDMA_STATE_DIR"
  log() { echo "[$(ts)] launch-cost: $*" >&2; }
  over=0; unread=0
  while kill -0 "$pid" 2>/dev/null; do
    if ! now_b="$(balance_wei)"; then
      unread=$((unread + 1))
      [ $((unread % 4)) -ne 0 ] || log "WARNING: the L1 gave no balance $unread times: the spend is NOT being watched"
      sleep "$WATCH_SECONDS"; continue
    fi
    unread=0
    start_balance "$now_b"
    spent="$(awk -v a="$start" -v b="$now_b" 'BEGIN { printf "%.6f", (a - b) / 1e18 }')"
    if ge "$spent" "$EDMA_LAUNCH_MAX_ETH"; then over=$((over + 1)); else over=0; fi
    if [ "$over" -ge 2 ]; then
      : > "$EDMA_STATE_DIR/launch-spend.over"
      log "the deployer has spent $spent ETH since $(jq -r .since "$STATE_FILE") — above EDMA_LAUNCH_MAX_ETH=$EDMA_LAUNCH_MAX_ETH: STOPPING op-deployer"
      ids="$(op_deployer_containers || true)"
      # shellcheck disable=SC2086
      if [ -n "$ids" ] && docker stop $ids >/dev/null 2>&1; then
        echo "$(ts) spent $spent ETH" > "$EDMA_STATE_DIR/launch-spend.stopped"
        log "stopped. Check the bids in the step's log (gasTipCap), raise the ceiling deliberately, run the step again (it resumes)."
        exit 2
      fi
      log "NOT STOPPED: no op-deployer container could be stopped; trying again. Press Ctrl-C in the step's terminal to stop it yourself."
      sleep 3; continue
    fi
    sleep "$WATCH_SECONDS"
  done
  exit 0
fi

say "Launch cost guard (L1 through 127.0.0.1:$L1_HOST_PORT)"
cid="$(rpc_result eth_chainId)"
[ -n "$cid" ] && [ "${cid#ERROR:}" = "$cid" ] || die "the L1 proxy does not answer (start it: bin/launch-step.sh 01)"
expect="${EDMA_L1_EXPECT_CHAIN_ID:-11155111}"
[ "$(hex_to_dec "$cid")" = "$expect" ] || die "L1 chain id $(hex_to_dec "$cid"), expected $expect"
info "L1 chain id $expect"

block="$(rpc_local "$L1_HOST_PORT" eth_getBlockByNumber '["latest",false]' | jq -c '.result // empty')"
[ -n "$block" ] || die "cannot read the latest L1 block"
base="$(hex_to_dec "$(jq -r '.baseFeePerGas // "0x0"' <<< "$block")")"
tip_r="$(rpc_result eth_maxPriorityFeePerGas)"; [ "${tip_r#ERROR:}" = "$tip_r" ] && [ -n "$tip_r" ] && tip="$(hex_to_dec "$tip_r")" || tip=0
bal="$(balance_wei)" || die "the L1 does not give the balance of $L1_DEPLOYER_ADDRESS"
gas="$(awk -v g="$EDMA_LAUNCH_GAS" -v m="$EDMA_LAUNCH_GAS_MARGIN_PCT" 'BEGIN { printf "%d", g * (100 + m) / 100 }')"
read -r p_node p_floor p_worst <<< "$(awk -v b="$base" -v t="$tip" -v mn="$EDMA_LAUNCH_MIN_TIP_GWEI" -v w="$EDMA_LAUNCH_WORST_TIP_GWEI" \
  'BEGIN { f = (t > mn * 1e9) ? t : mn * 1e9; printf "%.0f %.0f %.0f", b + t, b + f, b + w * 1e9 }')"
eth() { awk -v g="$gas" -v p="$1" 'BEGIN { printf "%.4f", g * p / 1e18 }'; }
gwei() { awk -v p="$1" 'BEGIN { printf "%.3f", p / 1e9 }'; }
info "base fee $(gwei "$base") gwei, suggested tip $(gwei "$tip") gwei; gas $gas (EDMA_LAUNCH_GAS + ${EDMA_LAUNCH_GAS_MARGIN_PCT} %)"
info "cost at node price  $(gwei "$p_node") gwei: $(eth "$p_node") ETH"
info "cost at floor price $(gwei "$p_floor") gwei: $(eth "$p_floor") ETH   ← checked"
info "cost at worst bid   $(gwei "$p_worst") gwei: $(eth "$p_worst") ETH   (the watchdog stops op-deployer at EDMA_LAUNCH_MAX_ETH)"
bal_eth="$(awk -v b="$bal" 'BEGIN { printf "%.4f", b / 1e18 }')"
info "deployer $L1_DEPLOYER_ADDRESS holds $bal_eth ETH; ceiling EDMA_LAUNCH_MAX_ETH = $EDMA_LAUNCH_MAX_ETH ETH"

fails=0
cost="$(eth "$p_floor")"
ge "$EDMA_LAUNCH_MAX_ETH" "$cost" || { echo "   ✗ estimated $cost ETH is above the ceiling $EDMA_LAUNCH_MAX_ETH ETH: wait for lower fees or raise EDMA_LAUNCH_MAX_ETH deliberately"; fails=$((fails + 1)); }
ge "$bal_eth" "$cost" || { echo "   ✗ the deployer holds $bal_eth ETH, less than the estimated $cost ETH: fund it first (README, \"Funding\")"; fails=$((fails + 1)); }

# The provider must estimate op-deployer's apply (55.5 M gas on Amsterdam): a creation returning
# 40,000 zero bytes (PUSH3 0x009c40 PUSH1 0 RETURN) needs ≈ 61.9 M. testnet README 6.9 / 7.
est="$(rpc_result eth_estimateGas '[{"data":"0x62009c406000f3"}]')"
if [ "${est#ERROR:}" != "$est" ] || [ -z "$est" ]; then
  echo "   ✗ the provider refused a ≈ 62 M gas estimate (${est#ERROR:}): op-deployer apply (55.5 M) cannot run through it — choose a provider without a 50 M cap"; fails=$((fails + 1))
elif ge "$(hex_to_dec "$est")" "$EDMA_LAUNCH_MIN_ESTIMATE_CAP"; then
  info "eth_estimateGas of a 40,000-byte creation: $(hex_to_dec "$est") gas (cap above $EDMA_LAUNCH_MIN_ESTIMATE_CAP)"
else
  echo "   ✗ eth_estimateGas answered $(hex_to_dec "$est") (< $EDMA_LAUNCH_MIN_ESTIMATE_CAP): not an Amsterdam estimate, or capped"; fails=$((fails + 1))
fi
[ "$fails" -eq 0 ] || { echo "LAUNCH COST CHECK FAILED ($fails)"; exit 1; }
[ "${1:-}" != --start ] || start_balance "$bal"
echo "LAUNCH COST OK"
