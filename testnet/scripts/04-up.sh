#!/bin/bash
# Step 4 — start the sequencer pair (op-reth + op-node), the batcher and the proposer, and wait
# until the chain is demonstrably alive: unsafe head, safe head (a batch landed on L1 and was
# derived), and a dispute game created by the proposer.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
[ -f "$RUN_DIR/config/genesis.json" ] || die "run scripts/03-apply.sh first"
if launch_mode; then
  chain_check
  fresh_volumes "$(shasum -a 256 < "$RUN_DIR/config/genesis.json" | cut -d' ' -f1)"
fi
T=$(t0)
# op-node takes --rollup.l1-chain-config only for an L1 it does not know.
OVERRIDE=()
# Mode "sepolia": the Mac-host op-node decides that itself (testnet/mac-host/op-node/entrypoint.sh).
if [ ! -f "$RUN_DIR/config/l1-chain-config.json" ] && [ "${L1_MODE:-local}" != "sepolia" ]; then OVERRIDE=(-f "$TESTNET_DIR/compose.fork.yaml"); fi

say "Start op-reth, op-node, op-batcher, op-proposer"
step_begin operate
compose ${OVERRIDE[@]+"${OVERRIDE[@]}"} up -d op-reth op-node op-batcher op-proposer 2>&1 | grep -E "Started|Running|rror" || true

status() { rpc "$OP_NODE_HOST_PORT" optimism_syncStatus | jq -c '.result | {unsafe: .unsafe_l2.number, safe: .safe_l2.number, finalized: .finalized_l2.number, l1: .current_l1.number}' 2>/dev/null || echo '{}'; }
wait_for() { # description, jq filter over status, timeout seconds
  local i; for i in $(seq 1 "$3"); do
    if status | jq -e "$2" >/dev/null 2>&1; then echo "   ✓ $1  $(status)"; return 0; fi; sleep 1
  done; compose logs --tail 20 op-node 2>&1 | cut -c1-300 >&2; die "timed out waiting for: $1 (the services keep running; this step can be run again)"
}
# Rehearsal: short channels, a game every 30 s. Launch (mode "sepolia"): a channel stays open for up
# to 30 min, Sepolia finalizes in about 15 min more, the proposer makes one game an hour.
SAFE_TIMEOUT=240; FIN_TIMEOUT=240; GAME_TIMEOUT=360; GAME_POLL=3
case "${L1_MODE:-local}" in
  beacon) FIN_TIMEOUT=600 ;;   # a real beacon chain finalizes after 2-3 epochs of 48 s, anvil after 2 x 4 blocks
  sepolia) SAFE_TIMEOUT=5400; FIN_TIMEOUT=5400; GAME_TIMEOUT=9000; GAME_POLL=30
           echo "   (up to about 1 h for the first safe and finalized block, up to 2 h for the first game)" ;;
esac
wait_for "L2 produces blocks (unsafe head > 0)" '.unsafe > 0' 120
took "$T" "04a-first-l2-block"
wait_for "a batch landed on L1 and was derived (safe head > 0)" '.safe > 0' "$SAFE_TIMEOUT"
took "$T" "04b-first-safe-block"
wait_for "L2 finalized head > 0" '.finalized > 0' "$FIN_TIMEOUT"
took "$T" "04c-first-finalized-block"

DGF="$(jq -r .DisputeGameFactoryProxy "$RUN_DIR/config/l1.json")"
for i in $(seq 1 $((GAME_TIMEOUT / GAME_POLL))); do
  n="$(cast_net call --rpc-url "$L1_RPC_IN" "$DGF" 'gameCount()(uint256)' | awk '{print $1}')"
  [ "${n:-0}" -gt 0 ] && break; sleep "$GAME_POLL"
done
[ "${n:-0}" -gt 0 ] || { compose logs --tail 20 op-proposer 2>&1 | cut -c1-300 >&2; die "the proposer created no game"; }
echo "   ✓ the proposer created a dispute game (gameCount = $n)"
took "$T" "04d-first-game"
if [ "${L1_MODE:-local}" = "beacon" ]; then
  # Proof of the batcher's data availability (BATCHER_DA_TYPE, recorded by 01-l1-up.sh): blobs =
  # type-3 transactions read back through the beacon API; calldata = type-2 transactions with the
  # frames in calldata and no blob; auto = either, reported. op-node must have derived past them.
  node_net -e BATCHER_DA_TYPE="${BATCHER_DA_TYPE:-blobs}" -- smoke/blob-check.js --quick || die "batch check failed (${BATCHER_DA_TYPE:-blobs})"
fi
echo "   L2 chain id: $(( $(rpc "$L2_HOST_PORT" eth_chainId | jq -r .result) ))   RPC http://127.0.0.1:$L2_HOST_PORT  (WS $L2_WS_HOST_PORT)"
