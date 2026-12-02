#!/bin/bash
# Mode "beacon" only — data availability check: a FRESH op-reth + op-node (Compose profile "replica")
# that know only the genesis, the rollup config and the L1 (execution RPC + beacon API), with p2p
# disabled, must derive the chain from the batches on L1 (blobs, or calldata with
# EDMA_BATCHER_DA=calldata) up to the sequencer's safe head, block hash for block hash. Stops the replica pair afterwards (its volume is kept until down.sh --wipe).
#   bash testnet/scripts/replica-check.sh [timeout seconds, default 1800]
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
[ "${L1_MODE:-local}" = "beacon" ] || die "replica-check.sh needs EDMA_L1_MODE=beacon (a real L1 with a beacon API)"
TIMEOUT="${1:-1800}"
T=$(t0)
seq_status() { rpc "$OP_NODE_HOST_PORT" optimism_syncStatus | jq -c '.result'; }
rep_status() { cast_net rpc --rpc-url http://replica-node:9545 optimism_syncStatus 2>/dev/null || echo '{}'; }
hash_at() { cast_net block "$2" --rpc-url "$1" --field hash 2>/dev/null; }
root_at() { cast_net block "$2" --rpc-url "$1" --field stateRoot 2>/dev/null; }

TARGET="$(seq_status | jq -r '.safe_l2.number')"
say "Replica from L1 only (no p2p): derive up to the sequencer's safe head $TARGET"
mkdir -p "$RUN_DIR/replica"
COMPOSE_PROFILES=replica compose up -d replica-reth replica-node 2>&1 | grep -E "Started|Running|rror" || true
last=""
for i in $(seq 1 "$TIMEOUT"); do
  s="$(rep_status)"
  safe="$(jq -r '.safe_l2.number // 0' <<<"$s" 2>/dev/null || echo 0)"
  if [ $((i % 30)) -eq 0 ] && [ "$safe" != "$last" ]; then echo "   … replica safe head $safe (L1 $(jq -r '.current_l1.number // "?"' <<<"$s"))"; last="$safe"; fi
  [ "${safe:-0}" -ge "$TARGET" ] && break
  sleep 1
done
[ "${safe:-0}" -ge "$TARGET" ] || { docker logs --tail 30 edma-rehearsal-replica-node 2>&1 | cut -c1-240 >&2; die "the replica did not reach safe head $TARGET in $TIMEOUT s (it is at ${safe:-0})"; }
took "$T" "replica-derive-to-$TARGET"
h1="$(hash_at http://op-reth:8545 "$TARGET")"; h2="$(hash_at http://replica-reth:8545 "$TARGET")"
r1="$(root_at http://op-reth:8545 "$TARGET")"; r2="$(root_at http://replica-reth:8545 "$TARGET")"
echo "   sequencer block $TARGET: $h1  stateRoot $r1"
echo "   replica   block $TARGET: $h2  stateRoot $r2"
[ -n "$h1" ] && [ "$h1" = "$h2" ] && [ "$r1" = "$r2" ] || die "the replica's block $TARGET differs from the sequencer's"
peers="$(cast_net rpc --rpc-url http://replica-node:9545 opp2p_peerStats 2>/dev/null || echo 'p2p disabled')"
echo "   ✓ same block hash and state root at the safe head, derived from L1 alone: batches as ${BATCHER_DA_TYPE:-blobs} (replica p2p: $peers)"
rep_status | jq -c '{unsafe: .unsafe_l2.number, safe: .safe_l2.number, finalized: .finalized_l2.number, l1: .current_l1.number}' > "$RUN_DIR/replica/status.json"
docker logs edma-rehearsal-replica-node > "$RUN_DIR/replica/replica-node.log" 2>&1 || true
COMPOSE_PROFILES=replica compose stop replica-node replica-reth >/dev/null 2>&1 || true
echo "   replica stopped (logs in .run/replica/)"
