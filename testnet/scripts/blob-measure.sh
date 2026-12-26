#!/bin/bash
# Mode "beacon": measure what the batcher (and proposer) put on L1 under one setting and one load.
#   bash testnet/scripts/blob-measure.sh <label> <seconds> <tx/s> <payload bytes> [da] [max channel duration] [target frames]
#   e.g.  blob-measure.sh quiet-blobs-5   900 0 0   blobs    5 1     # no load
#         blob-measure.sh load-blobs-30   900 5 200 blobs   30 1     # 5 tx/s with 200 B of calldata
# Restarts op-batcher with the setting (BATCHER_* variables of compose.beacon.yaml), runs smoke/load.js
# (or waits), lets the queue drain for two channel durations, then smoke/blob-check.js --measure
# over the L1 window. Output: .run/blob/measure-<label>.json and .run/blob/<label>.log.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
[ "${L1_MODE:-local}" = "beacon" ] || die "blob-measure.sh needs EDMA_L1_MODE=beacon"
LABEL="$1"; SECS="$2"; RATE="$3"; PAYLOAD="$4"
export BATCHER_DA_TYPE="${5:-blobs}" BATCHER_MAX_CHANNEL_DURATION="${6:-5}" BATCHER_TARGET_NUM_FRAMES="${7:-1}"
mkdir -p "$RUN_DIR/blob"
SLOT=$(( $(curl -s -m 10 "http://127.0.0.1:$L1_BEACON_HOST_PORT/eth/v1/config/spec" | jq -r '.data.SLOT_DURATION_MS // (.data.SECONDS_PER_SLOT|tonumber*1000)') / 1000 ))
say "[$LABEL] batcher: $BATCHER_DA_TYPE, max channel duration $BATCHER_MAX_CHANNEL_DURATION L1 blocks (${SLOT}s), target frames $BATCHER_TARGET_NUM_FRAMES; load $RATE tx/s x ${SECS}s, payload $PAYLOAD B"
compose up -d --no-deps --force-recreate op-batcher 2>&1 | grep -E "Started|rror" || true
sleep $(( BATCHER_MAX_CHANNEL_DURATION * SLOT + 20 ))   # let channels opened under the old setting close
FROM=$(l1_block); TS=$(date +%s)
if [ "$RATE" != "0" ]; then node_net -- smoke/load.js "$SECS" "$RATE" "$PAYLOAD" | tee "$RUN_DIR/blob/$LABEL.log"
else sleep "$SECS"; fi
LOADED=$(( $(date +%s) - TS ))
sleep $(( 2 * BATCHER_MAX_CHANNEL_DURATION * SLOT + 30 ))   # drain
TO=$(l1_block)
docker exec edma-rehearsal-op-batcher true 2>/dev/null || die "op-batcher is not running"
NORM=0; [ "$RATE" != "0" ] && NORM=$LOADED
node_net -- smoke/blob-check.js --measure "$FROM" "$TO" "$LABEL" "$NORM" | tee -a "$RUN_DIR/blob/$LABEL.log"
echo "$LABEL da=$BATCHER_DA_TYPE mcd=$BATCHER_MAX_CHANNEL_DURATION frames=$BATCHER_TARGET_NUM_FRAMES rate=$RATE payload=$PAYLOAD secs=$SECS l1=$FROM..$TO" >> "$RUN_DIR/blob/runs.txt"
