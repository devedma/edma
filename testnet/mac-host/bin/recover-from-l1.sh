#!/bin/bash
# Rebuild the chain from L1 after its data is lost (external SSD dead, Docker disk image reset,
# move to a new machine): README, "Recovery: chain data lost". Needs the run directory (or a
# restored backup) and the owner's key files; the chain data volumes must be EMPTY or absent.
#
#   bin/recover-from-l1.sh
# 1. starts op-reth + op-node with the sequencer STOPPED (--sequencer.stopped): op-node derives
#    every batch on L1 from the genesis (safe head = everything ever batched);
# 2. waits until derivation has reached the L1 head (current_l1 ≈ head_l1, safe stops moving);
# 3. calls admin_startSequencer with the head block's hash (op-node RPC on 127.0.0.1 only);
# 4. starts the rest. What is lost: unsafe blocks never batched (at most one channel, 30 min).
. "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"
need docker "Docker Desktop"
[ -f "$EDMA_RUN_DIR/config/genesis.json" ] || die "no genesis in $EDMA_RUN_DIR (restore a backup first: bin/restore.sh)"
docker volume inspect "${EDMA_COMPOSE_PROJECT}_reth_data" >/dev/null 2>&1 && \
  [ "${EDMA_RECOVER_EXISTING:-0}" != 1 ] && die "the chain volume ${EDMA_COMPOSE_PROJECT}_reth_data exists: this is for LOST data. (EDMA_RECOVER_EXISTING=1 to re-derive anyway)"
fresh_volumes "$(genesis_hash)"   # SafeDB, the keeper's state and Blockscout's database of another chain
rm -f "$EDMA_STATE_DIR/stopped"
say "1. op-reth + op-node, sequencer stopped"
EDMA_SEQUENCER_STOPPED=true compose up -d l1 op-reth op-node
status() { rpc_local "$OP_NODE_HOST_PORT" optimism_syncStatus | jq -c '.result | {safe: .safe_l2.number, unsafe: .unsafe_l2.number, cur: .current_l1.number, head: .head_l1.number, hash: .unsafe_l2.hash}' 2>/dev/null || echo '{}'; }
say "2. deriving from L1"
last=-1; same=0
for i in $(seq 1 2880); do
  s="$(status)"; safe="$(jq -r '.safe // -1' <<< "$s")"
  cur="$(jq -r '.cur // 0' <<< "$s")"; head="$(jq -r '.head // 1' <<< "$s")"
  [ $((i % 6)) -eq 1 ] && info "$s"
  if [ "$safe" = "$last" ] && [ "$cur" -ge $((head - 2)) ] 2>/dev/null; then same=$((same + 1)); else same=0; fi
  [ "$same" -ge 6 ] && break
  last="$safe"; sleep 10
done
[ "$same" -ge 6 ] || die "derivation did not settle in 8 h; see docker logs edma-tn-op-node"
hash="$(jq -r .hash <<< "$s")"
say "3. admin_startSequencer at #$(jq -r .unsafe <<< "$s") $hash"
rpc_local "$OP_NODE_HOST_PORT" admin_startSequencer "[\"$hash\"]" | jq -e '.error == null' >/dev/null || die "admin_startSequencer refused (see the answer above)"
say "4. the rest (op-node restarts normally: the sequencer stays on from now)"
compose up -d
info "done; bin/edma health"
