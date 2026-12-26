#!/bin/bash
# Mode "beacon": two failures worth knowing before launch.
#   bash testnet/scripts/beacon-failure.sh beacon [outage seconds, default 240]
#       op-node's beacon endpoint goes away while op-node runs (the L1 itself keeps producing blocks):
#       op-node is pointed at a TCP proxy (smoke/tcp-proxy.js), the proxy is stopped, then started.
#   bash testnet/scripts/beacon-failure.sh funds [seconds without funds, default 180]
#       the batcher's key cannot pay for a blob transaction: its balance is drained to dust, then
#       refilled from the L1 deployer.
# Both print the heads every 15 s and the relevant log lines; records in .run/failure/.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
[ "${L1_MODE:-local}" = "beacon" ] || die "beacon-failure.sh needs EDMA_L1_MODE=beacon"
WHAT="${1:-}"; SECS="${2:-}"
mkdir -p "$RUN_DIR/failure"
PROXY="${PROJECT}-beacon-proxy"
heads() { rpc "$OP_NODE_HOST_PORT" optimism_syncStatus | jq -c --arg t "$(date +%H:%M:%S)" '.result | {t: $t, l1: .head_l1.number, cur_l1: .current_l1.number, unsafe: .unsafe_l2.number, safe: .safe_l2.number, fin: .finalized_l2.number}'; }
watch() { local n=$(( $1 / 15 )) i; for i in $(seq 1 "$n"); do sleep 15; heads | tee -a "$LOG"; done; }
LOG="$RUN_DIR/failure/$WHAT.log"; : > "$LOG"
case "$WHAT" in
  beacon)
    SECS="${SECS:-240}"
    say "Beacon endpoint down for $SECS s while op-node runs"
    docker rm -f "$PROXY" >/dev/null 2>&1 || true
    docker run -d --name "$PROXY" --network "$NETWORK" -v "$TESTNET_DIR/smoke":/s:ro "$NODE_IMAGE" node /s/tcp-proxy.js l1-bn:5052 >/dev/null
    OP_NODE_L1_BEACON_URL="http://$PROXY:5052" compose up -d --no-deps --force-recreate op-node 2>&1 | grep -E "Started|rror" || true
    echo "   op-node now reads the beacon API through $PROXY"; sleep 30; heads | tee -a "$LOG"
    T0=$(date +%s); docker stop "$PROXY" >/dev/null; echo "   $(date +%H:%M:%S) proxy STOPPED" | tee -a "$LOG"
    watch "$SECS"
    docker start "$PROXY" >/dev/null; echo "   $(date +%H:%M:%S) proxy STARTED again after $(( $(date +%s) - T0 )) s" | tee -a "$LOG"
    watch 120
    docker logs --since "$(( $(date +%s) - T0 + 30 ))s" edma-rehearsal-op-node 2>&1 | grep -iE "beacon|blob|reset|temporary|error|warn" | cut -c1-260 | awk '!seen[substr($0,40)]++' | head -25 | tee "$RUN_DIR/failure/beacon-op-node.txt"
    say "Back to the direct beacon endpoint"
    compose up -d --no-deps --force-recreate op-node 2>&1 | grep -E "Started|rror" || true
    docker rm -f "$PROXY" >/dev/null 2>&1 || true
    sleep 20; heads ;;
  funds)
    SECS="${SECS:-180}"
    say "Batcher without funds for $SECS s"
    heads | tee -a "$LOG"
    node_net -- smoke/batcher-funds.js drain 1000000000000 | tee -a "$LOG"
    T0=$(date +%s); echo "   $(date +%H:%M:%S) batcher DRAINED" | tee -a "$LOG"
    watch "$SECS"
    node_net -- smoke/batcher-funds.js refill 1 | tee -a "$LOG"
    echo "   $(date +%H:%M:%S) batcher REFILLED after $(( $(date +%s) - T0 )) s" | tee -a "$LOG"
    watch 120
    docker logs --since "$(( $(date +%s) - T0 + 30 ))s" edma-rehearsal-op-batcher 2>&1 | grep -iE "insufficient|funds|error|warn|publish|Transaction confirmed" | cut -c1-260 | awk '!seen[substr($0,40)]++' | head -25 | tee "$RUN_DIR/failure/funds-op-batcher.txt" ;;
  *) die "usage: beacon-failure.sh beacon|funds [seconds]" ;;
esac
