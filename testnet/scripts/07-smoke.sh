#!/bin/bash
# Step 7 — smoke test: the rehearsal chain is real, end to end, on op-contracts v9.
#   A–E  smoke/smoke.js: deposit, L2 tx → batch → dispute game, attestor through the Safe,
#        order created / funded / settled through PoV, record + attestors exported
#   F    smoke/smoke-energy.js: device, meter window → ETT, CLE, serial binding
#   H    smoke/smoke-max.js: a record of 16 attestors exported with its attestor list
#   J/I  smoke/smoke-bridge.js out: EDM deposited L1→L2, a buyback burns L2EDM in supply;
#        EDSD sent L2→L1 through the StandardBridge
#   K    the revocation keeper (script/keeper) starts as a container: reportBurns on
#   R    script/relay/relay.js as it is (no shim): every export and the EDSD withdrawal, proven
#        against super-root games, finalized, mirror checked field by field
#   I    smoke/smoke-bridge.js back: L1EDSD back to L2
#   G/J  smoke/smoke-keeper.js: a revocation and the burn report reach L1 through the keeper alone
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
T=$(t0)
mkdir -p "$RUN_DIR/smoke" "$RUN_DIR/keeper"
KEEPER_NAME="${PROJECT}-keeper"
step_begin smoke
say "7 A–E. smoke.js (trade)"
node_net -- smoke/smoke.js
took "$T" "07a-smoke-trade"; T=$(t0)
say "7 F. smoke-energy.js"
node_net -- smoke/smoke-energy.js
took "$T" "07b-smoke-energy"; T=$(t0)
say "7 H. smoke-max.js (16 attestors)"
node_net -- smoke/smoke-max.js
took "$T" "07c-smoke-max"; T=$(t0)
say "7 J/I. smoke-bridge.js out (EDM in, buyback burn, USDvf out)"
node_net -- smoke/smoke-bridge.js out
took "$T" "07d-smoke-bridge-out"; T=$(t0)

say "7 K. Start the revocation keeper ($KEEPER_NAME, reportBurns on, state in .run/keeper)"
cp "$RUN_DIR/edma/addresses.json" "$RUN_DIR/edma/bridge-addresses.json" "$RUN_DIR/keeper/"
docker rm -f "$KEEPER_NAME" >/dev/null 2>&1 || true
export EDMA_KEEPER_KEY; EDMA_KEEPER_KEY="$(key_of KEEPER)"
# Rehearsal rails: the defaults (100 gwei, 0.5 ETH/day on L1) fit; the L1 balance alarm is set
# under the rehearsal funding (0.5 ETH) so that the health shows "ok" when nothing is wrong.
EDMA_DEVNET_NETWORK="$NETWORK" EDMA_L1_RPC_URL="$L1_RPC_IN" EDMA_L2_RPC_URL="$L2_RPC_IN" \
  "$REPO_DIR/packages/contracts/script/keeper/run.sh" --state "$RUN_DIR/keeper" --name "$KEEPER_NAME" --detach \
  --env EDMA_ADDRESSES=/state/addresses.json --env EDMA_BRIDGE_ADDRESSES=/state/bridge-addresses.json \
  --env EDMA_KEEPER_REPORT_BURNS=1 --env EDMA_KEEPER_POLL_SECONDS=3 --env EDMA_KEEPER_SAFETY=safe \
  --env EDMA_KEEPER_MIN_L1_BALANCE_ETH=0.1 --env EDMA_KEEPER_SWEEP_SECONDS=300 -- >/dev/null
unset EDMA_KEEPER_KEY
sleep 5
docker logs "$KEEPER_NAME" 2>&1 | head -12 | cut -c1-220

say "7 R. script/relay/relay.js on op-contracts v9: exports and the USDvf withdrawal → prove → finalize → verify"
step_begin relay
export EDMA_L1_RELAYER_KEY; EDMA_L1_RELAYER_KEY="$(key_of RELAYER)"
: > "$RUN_DIR/smoke/relay-output.txt"
relayed=false
# relay.js may be started again at any point (every stage reads the chain first). The burn report
# is the keeper's (source edm-burn left out); the keeper does not touch exports of VALID records.
for attempt in 1 2 3; do
  echo "--- attempt $attempt" >> "$RUN_DIR/smoke/relay-output.txt"
  if EDMA_DEVNET_NETWORK="$NETWORK" EDMA_L1_RPC_URL="$L1_RPC_IN" EDMA_L2_RPC_URL="$L2_RPC_IN" \
      "$REPO_DIR/packages/contracts/script/relay/run.sh" --out "$RUN_DIR" --env EDMA_L1_RELAYER_KEY \
      -- --deployment /out/edma/addresses.json --bridge /out/edma/bridge-addresses.json --rollup-config /out/config/rollup.json \
         --all-pending --sources export,edsd-bridge --dump /out/smoke/relay.json \
      >> "$RUN_DIR/smoke/relay-output.txt" 2>&1; then relayed=true; break; fi
  echo "   attempt $attempt stopped: $(grep -E '✗' "$RUN_DIR/smoke/relay-output.txt" | tail -1 | cut -c12-200)"
  sleep 6
done
unset EDMA_L1_RELAYER_KEY
echo "$attempt" > "$RUN_DIR/smoke/relay-attempts"
step_end relay
$relayed || { tail -30 "$RUN_DIR/smoke/relay-output.txt" | cut -c1-240 >&2; die "the relay failed three times (log: .run/smoke/relay-output.txt)"; }
grep -E "L1 contracts|Stage|super-root|✓ (proved|finalized)|RelayedMessage|gas used|isKnown|storedStatus|Bridge|L1EDSD|total  |all .* withdrawal" "$RUN_DIR/smoke/relay-output.txt" | cut -c12-220
took "$T" "07e-relay"; T=$(t0)

say "7 I. smoke-bridge.js back (USDvf: L1EDSD → L2)"
node_net -- smoke/smoke-bridge.js back
took "$T" "07f-smoke-bridge-back"; T=$(t0)

say "7 G/J. smoke-keeper.js: revocation and burn report delivered by the keeper alone"
step_begin keeper
set +e
node_net -- smoke/smoke-keeper.js
rc=$?
set -e
step_end keeper
sleep 10  # one more keeper pass: it records the delivery it has just made
docker logs "$KEEPER_NAME" > "$RUN_DIR/smoke/keeper-log.txt" 2>&1 || true
cp "$RUN_DIR/keeper/keeper-status.json" "$RUN_DIR/smoke/keeper-status.json" 2>/dev/null || true
docker stop "$KEEPER_NAME" >/dev/null 2>&1 || true
docker rm "$KEEPER_NAME" >/dev/null 2>&1 || true
grep -E "exported the status|prove|finalize|effective on L1|reported|burn report|ALERT|failed" "$RUN_DIR/smoke/keeper-log.txt" | cut -c1-200 | tail -20
[ $rc -eq 0 ] || die "the keeper did not deliver (log: .run/smoke/keeper-log.txt)"
jq '{status, problems, failing, lastDelivery, burns: .bridge.burns, alerts: .bridge.alerts, l1: .budget.l1.totalGasUsed}' "$RUN_DIR/smoke/keeper-status.json" 2>/dev/null || true
took "$T" "07g-keeper"
step_end smoke
say "7 gas. L1 gas of every relayed message type against its floor"
node_net -- smoke/message-gas.js | tee "$RUN_DIR/smoke/message-gas.txt" || echo "   (message gas report failed; the smoke test itself passed)"
echo
echo "SMOKE TEST PASSED: trade, energy, 16-attestor export, USDvf both ways with L1EDSD, L2EDM burn reported to L1, revocation by the keeper."
