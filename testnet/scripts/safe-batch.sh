#!/bin/bash
# A Safe Transaction Builder file made by the operator tools, executed through the rehearsal's
# admin Safe on chain 7410 the way the Safe interface executes a loaded batch — so the files are
# proven executable, not only well-formed. Needs a chain after step 6 (the Safe is the admin).
#   bash testnet/scripts/safe-batch.sh
# 1. the EDMA guardian pauses the five L2 contracts (script/ops pause-all --send, its own key);
# 2. script/ops unpause-all --safe-batch writes the admin's batch (.run/safe-batch/unpause.json);
# 3. the file is checked offline (script/ops/txbuilder-check.js: the app's import rules + checksum);
# 4. smoke/txbuilder-exec.js executes the FILE through the Safe (MultiSendCallOnly, DELEGATECALL,
#    2 of 3 owners); 5. paused() is read back on all five;
# 6. the same once more WITHOUT any Safe application, the launch's way to sign on chain 7410:
#    smoke/safe-sheet.js prints the Safe transaction hash and the two calldata, one owner sends
#    approveHash, another the execTransaction of the sheet (smoke/safe-sheet-exec.js, byte for
#    byte), and paused() is read back again.
# Records in .run/safe-batch/. Nothing leaves the machine.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
[ -f "$RUN_DIR/edma/handover.json" ] || die "run scripts/06-handover.sh first (the Safe must be the admin)"
D="$RUN_DIR/safe-batch"; mkdir -p "$D"
cp "$RUN_DIR/edma/addresses.json" "$D/addresses.json"
OPS="$REPO_DIR/packages/contracts/script/ops/run.sh"
opsrun() { local tool="$1"; shift; bash "$OPS" --network "$NETWORK" --out "$D" "$tool" -- --deployment /out/addresses.json --l2-rpc "$L2_RPC_IN" --after-handover --no-l1 --from-block 0 "$@"; }
SAFE_ADDR="$(jq -r .safe "$RUN_DIR/edma/prereq.json")"
NAMES="EDSD PoVGate TradeSettlement EnergyApplication BurnReserve"
paused() { local n a; for n in $NAMES; do a="$(jq -r --arg n "$n" '.contracts[$n]' "$D/addresses.json")"; printf '%s=%s ' "$n" "$(cast_net call --rpc-url "$L2_RPC_IN" "$a" 'paused()(bool)')"; done; echo; }

say "1. The EDMA guardian pauses the L2 contracts (script/ops pause-all --send)"
node_net -- smoke/l2-fund.js EDMA_GUARDIAN 0.01
EDMA_OPS_KEY="$(key_of EDMA_GUARDIAN)" opsrun pause-all --send | tee "$D/pause.log" | tail -12
echo "   paused: $(paused)" | tee -a "$D/state.txt"
paused | grep -q false && die "not every contract is paused"

say "2. script/ops unpause-all writes the admin's Safe batch"
rm -f "$D/unpause.json"
opsrun unpause-all --decision REHEARSAL-SAFE-BATCH --admin "$SAFE_ADDR" --safe-batch /out/unpause.json | tee "$D/unpause-plan.log" | tail -20
[ -f "$D/unpause.json" ] || die "no batch written"

say "3. Offline check against the Transaction Builder's import rules and checksum"
docker run --rm -v edma-contracts-work:/deps:ro -e NODE_PATH=/deps/node_modules \
  -v "$REPO_DIR/packages/contracts/script":/script:ro -v "$D":/b:ro "$NODE_IMAGE" \
  node /script/ops/txbuilder-check.js --chain-id "$L2_CHAIN_ID" --safe "$SAFE_ADDR" /b/unpause.json | tee "$D/check.txt" || die "the batch file is not valid"

say "4. Execute the FILE through the Safe as the Safe interface would"
node_net -- smoke/txbuilder-exec.js /run/safe-batch/unpause.json | tee "$D/exec.log"

say "5. Read back"
st="$(paused)"; echo "   after: $st" | tee -a "$D/state.txt"
echo "$st" | grep -q true && die "a contract is still paused"
echo "   ✓ the Safe batch written by script/ops unpaused all five contracts on chain $L2_CHAIN_ID"

say "6. Without a Safe application: approveHash + execTransaction from the sign sheet (the launch's way)"
EDMA_OPS_KEY="$(key_of EDMA_GUARDIAN)" opsrun pause-all --send | tee "$D/pause2.log" | tail -4
paused | grep -q false && die "not every contract is paused (second round)"
rm -f "$D/unpause2.json" "$D/unpause2.json.sign.json"
opsrun unpause-all --decision REHEARSAL-SAFE-SHEET --admin "$SAFE_ADDR" --safe-batch /out/unpause2.json | tail -3
[ -f "$D/unpause2.json" ] || die "no batch written (second round)"
node_net -- smoke/safe-sheet.js /run/safe-batch/unpause2.json "$SAFE_OWNER_1_ADDRESS" | tee "$D/sheet-before.txt"
node_net -- smoke/safe-sheet-exec.js /run/safe-batch/unpause2.json SAFE_OWNER_2 SAFE_OWNER_1 --approve-only | tee "$D/sheet-approve.log"
node_net -- smoke/safe-sheet.js /run/safe-batch/unpause2.json "$SAFE_OWNER_1_ADDRESS" | tee "$D/sheet-after.txt"
node_net -- smoke/safe-sheet-exec.js /run/safe-batch/unpause2.json SAFE_OWNER_2 SAFE_OWNER_1 | tee "$D/sheet-exec.log"
st="$(paused)"; echo "   after: $st" | tee -a "$D/state.txt"
echo "$st" | grep -q true && die "a contract is still paused (second round)"
echo "   ✓ the same batch kind executed through the Safe with approveHash + execTransaction: no Safe application needed"
