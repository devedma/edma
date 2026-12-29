#!/bin/bash
# Step 6 — the Safe accepts the admin handover after ADMIN_DELAY (H15). See smoke/handover.js.
# Rehearsal: the batch file is written, validated and executed with the throw-away owner keys.
#
# THE LAUNCH (no key file): no owner key is ever on this machine, and nothing is sent from it.
#   1. smoke/handover.js checks the pending hand-over on chain and writes the batch as a Safe
#      Transaction Builder file, .run/edma/safe-handover.txbuilder.json (8 calls);
#   2. the file is checked with the existing checker (script/ops/txbuilder-check.js: the app's
#      import rules and checksum, for chain 7410 and the owners' Safe);
#   3. smoke/safe-sheet.js prints what the owners do with it: load the file in a Safe interface
#      that serves chain 7410 if one exists — or, with none, approve the Safe transaction hash
#      from their own wallets and execute (approveHash + execTransaction, calldata printed).
# Run it again at any time: it shows who has approved, and once the Safe has executed the batch
# it reads everything back and records .run/edma/handover.json ("handover complete").
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
T=$(t0)
say "6. Admin handover: the Safe accepts"
node_net -- smoke/handover.js
if is_launch && [ -f "$RUN_DIR/edma/handover-pending.json" ] && [ ! -f "$RUN_DIR/edma/handover.json" ]; then
  SAFE_ADDR="$(jq -r .safe "$RUN_DIR/edma/handover-pending.json")"
  say "Offline check of the file against the Transaction Builder's import rules and checksum"
  docker run --rm --network none -v edma-contracts-work:/deps:ro -e NODE_PATH=/deps/node_modules \
    -v "$REPO_DIR/packages/contracts/script":/script:ro -v "$RUN_DIR/edma":/b:ro "$NODE_IMAGE" \
    node /script/ops/txbuilder-check.js --chain-id "$L2_CHAIN_ID" --safe "$SAFE_ADDR" /b/safe-handover.txbuilder.json \
    | tee "$RUN_DIR/edma/safe-handover.check.txt" || die "the batch file is not valid"
  say "What the owners sign (not before $(jq -r '.acceptableFrom | todate' "$RUN_DIR/edma/handover-pending.json"))"
  node_net -- smoke/safe-sheet.js /run/edma/safe-handover.txbuilder.json ${EDMA_HANDOVER_EXECUTOR:+"$EDMA_HANDOVER_EXECUTOR"}
  echo
  echo "   HANDOVER PENDING: the owners' Safe $SAFE_ADDR must execute .run/edma/safe-handover.txbuilder.json."
  echo "   Until it does, the EDMA deployer key is still the admin of the five contracts. Run this step again afterwards."
fi
took "$T" "06-handover"
