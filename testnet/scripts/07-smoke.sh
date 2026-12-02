#!/bin/bash
# Step 7 — smoke test: the rehearsal chain is real, end to end, on op-contracts v9.
#   A–E  smoke/smoke.js: deposit, L2 tx → batch → dispute game, attestor through the Safe,
#        order created / funded / settled through PoV, record + attestors exported
#   F    smoke/smoke-energy.js: device, meter window → ETT, CLE, serial binding
#   H    smoke/smoke-max.js: a record of 16 attestors exported with its attestor list
#   J/I  smoke/smoke-bridge.js out: EDM deposited L1→L2, a buyback burns L2EDM in supply;
#        EDSD sent L2→L1 through the StandardBridge (EDSD_TRANSFERS=open), or — USDvf closed, the
#        default (decision D-30) — the same bridge-out asserted to revert RecipientNotParticipant
#   K    the revocation keeper (script/keeper) starts as a container: reportBurns on
#   R    script/relay/relay.js as it is (no shim): every export and (open only) the EDSD
#        withdrawal, proven against super-root games, finalized, mirror checked field by field
#   I    smoke/smoke-bridge.js back: L1EDSD back to L2 (open only; closed: nothing to bring back)
#   G/J  smoke/smoke-keeper.js: a revocation and the burn report reach L1 through the keeper alone
#   S    (floor mode) smoke/status-first.js: a status message relayed before its record
#
# EDMA_FINALIZE_AT_FLOOR=1 (decision D-27, the Amsterdam gas floors): the relayer and the keeper
# finalize every withdrawal with the LEAST gas limit the portal accepts (`--finalize-gas floor`,
# EDMA_KEEPER_FINALIZE_GAS=floor) instead of an estimate, so each L1 target gets only what the
# sender's minGasLimit guarantees; step S adds the status-first case, and the gas report
# (smoke/message-gas.js --require-floor) fails the run unless every message was finalized at the
# floor and succeeded on L1.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
T=$(t0)
mkdir -p "$RUN_DIR/smoke" "$RUN_DIR/keeper"
KEEPER_NAME="${PROJECT}-keeper"
AT_FLOOR="${EDMA_FINALIZE_AT_FLOOR:-0}"
RELAY_FLOOR=(); KEEPER_FLOOR=(); GAS_REPORT_FLOOR=()
if [ "$AT_FLOOR" = "1" ]; then
  RELAY_FLOOR=(--finalize-gas floor); KEEPER_FLOOR=(--env EDMA_KEEPER_FINALIZE_GAS=floor); GAS_REPORT_FLOOR=(--require-floor)
  say "Floor mode: every finalization with the least gas the portal accepts"
fi
# The USDvf closed loop as deployed (step 5 checked it against EDSD_TRANSFERS).
USDVF_OPEN="$(transfers_open "$RUN_DIR/edma/addresses.json")"
case "$USDVF_OPEN" in true|false) ;; *) die ".run/edma/addresses.json has no closedLoop (deployed before D-30): deploy again (step 5)" ;; esac
[ "$USDVF_OPEN" = "$([ "$EDSD_TRANSFERS" = open ] && echo true || echo false)" ] \
  || die "EDSD_TRANSFERS=$EDSD_TRANSFERS but the deployment records closedLoop.transfersOpen = $USDVF_OPEN"
if [ "$USDVF_OPEN" = "true" ]; then RELAY_SOURCES="export,edsd-bridge"; else RELAY_SOURCES="export"; fi
say "USDvf is $EDSD_TRANSFERS (decision D-30): relay sources $RELAY_SOURCES"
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
say "7 J/I. smoke-bridge.js out (EDM in, buyback burn, USDvf out — or refused while closed)"
node_net -- smoke/smoke-bridge.js out
took "$T" "07d-smoke-bridge-out"; T=$(t0)

say "7 K. Start the revocation keeper ($KEEPER_NAME, reportBurns on, state in .run/keeper)"
cp "$RUN_DIR/edma/addresses.json" "$RUN_DIR/edma/bridge-addresses.json" "$RUN_DIR/keeper/"
docker rm -f "$KEEPER_NAME" >/dev/null 2>&1 || true
export EDMA_KEEPER_KEY; EDMA_KEEPER_KEY="$(key_of KEEPER)"
# Rehearsal rails: the defaults (100 gwei, 1.0 ETH/day on L1) fit; the L1 balance alarm is set
# under the rehearsal funding (0.5 ETH) so that the health shows "ok" when nothing is wrong.
EDMA_DEVNET_NETWORK="$NETWORK" EDMA_L1_RPC_URL="$L1_RPC_IN" EDMA_L2_RPC_URL="$L2_RPC_IN" \
  "$REPO_DIR/packages/contracts/script/keeper/run.sh" --state "$RUN_DIR/keeper" --name "$KEEPER_NAME" --detach \
  --env EDMA_ADDRESSES=/state/addresses.json --env EDMA_BRIDGE_ADDRESSES=/state/bridge-addresses.json \
  --env EDMA_KEEPER_REPORT_BURNS=1 --env EDMA_KEEPER_POLL_SECONDS=3 --env EDMA_KEEPER_SAFETY=safe \
  --env EDMA_KEEPER_MIN_L1_BALANCE_ETH=0.1 --env EDMA_KEEPER_SWEEP_SECONDS=300 ${KEEPER_FLOOR[@]+"${KEEPER_FLOOR[@]}"} -- >/dev/null
unset EDMA_KEEPER_KEY
sleep 5
docker logs "$KEEPER_NAME" 2>&1 | head -12 | cut -c1-220

say "7 R. script/relay/relay.js on op-contracts v9: exports$([ "$USDVF_OPEN" = true ] && echo " and the USDvf withdrawal") → prove → finalize → verify"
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
         --all-pending --sources "$RELAY_SOURCES" --dump /out/smoke/relay.json ${RELAY_FLOOR[@]+"${RELAY_FLOOR[@]}"} \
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

if [ "$USDVF_OPEN" = "true" ]; then
  say "7 I. smoke-bridge.js back (USDvf: L1EDSD → L2)"
  node_net -- smoke/smoke-bridge.js back
  took "$T" "07f-smoke-bridge-back"; T=$(t0)
else
  say "7 I. skipped: USDvf is closed (D-30), no L1EDSD — the refused bridge-out was asserted in 7 J/I"
fi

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
took "$T" "07g-keeper"; T=$(t0)

if [ "$AT_FLOOR" = "1" ]; then
  say "7 S. status-first.js: a status message relayed at the floor before its record"
  node_net -- smoke/status-first.js
  STATUS_TX="$(jq -r .exportStatusTx "$RUN_DIR/smoke/status-first.json")"
  export EDMA_L1_RELAYER_KEY; EDMA_L1_RELAYER_KEY="$(key_of RELAYER)"
  set +e
  EDMA_DEVNET_NETWORK="$NETWORK" EDMA_L1_RPC_URL="$L1_RPC_IN" EDMA_L2_RPC_URL="$L2_RPC_IN" \
    "$REPO_DIR/packages/contracts/script/relay/run.sh" --out "$RUN_DIR" --env EDMA_L1_RELAYER_KEY \
    -- --deployment /out/edma/addresses.json --bridge /out/edma/bridge-addresses.json --rollup-config /out/config/rollup.json \
       --finalize-gas floor --dump /out/smoke/relay-status-first.json "$STATUS_TX" \
    > "$RUN_DIR/smoke/relay-status-first.txt" 2>&1
  rc=$?
  set -e
  unset EDMA_L1_RELAYER_KEY
  grep -E "AT THE FLOOR|at the floor|RelayedMessage|FailedRelayedMessage|FLOOR|✓ all|✗" "$RUN_DIR/smoke/relay-status-first.txt" | cut -c12-260
  [ $rc -eq 0 ] || die "the status-first relay at the floor failed (exit $rc; log: .run/smoke/relay-status-first.txt)"
  took "$T" "07h-status-first"
fi
step_end smoke
say "7 gas. L1 gas of every relayed message type against its floor"
if [ "$AT_FLOOR" = "1" ]; then
  node_net -- smoke/message-gas.js --require-floor | tee "$RUN_DIR/smoke/message-gas.txt"
  [ "${PIPESTATUS[0]}" -eq 0 ] || die "floor check failed (see .run/smoke/message-gas.txt)"
else
  node_net -- smoke/message-gas.js | tee "$RUN_DIR/smoke/message-gas.txt" || echo "   (message gas report failed; the smoke test itself passed)"
fi
echo
if [ "$USDVF_OPEN" = "true" ]; then
  echo "SMOKE TEST PASSED (USDvf open): trade, energy, 16-attestor export, USDvf both ways with L1EDSD, L2EDM burn reported to L1, revocation by the keeper."
else
  echo "SMOKE TEST PASSED (USDvf closed, D-30): trade with the supplier admitted by the Safe, energy, 16-attestor export, USDvf bridge-out refused (no L1EDSD), L2EDM burn reported to L1, revocation by the keeper."
fi
