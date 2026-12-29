#!/bin/bash
# Step 6 — the Safe accepts the admin handover after ADMIN_DELAY (H15). See smoke/handover.js.
# LAUNCH: no owner key is ever on this machine and nothing is sent. The step writes the calls still
# missing as a Transaction Builder file, has it checked, proves the signing on a fork of the live L2
# with the clock past the delay, and prints what each owner sends from their wallet
# (scripts/safe-sheet.sh). Run it again after they signed: it reads everything back and records
# .run/edma/handover.json.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
T=$(t0)
say "6. Admin handover: the Safe accepts"
rc=0; node_net -- smoke/handover.js || rc=$?
if launch_mode && [ "$rc" -eq 3 ]; then
  bash "$TESTNET_DIR/scripts/safe-sheet.sh" safe-handover.txbuilder.json "$((EDMA_ADMIN_DELAY + 60))" smoke/handover.js
  say "NOT complete: the owners sign as printed above (the last one after the time under [2]); then run step 06 again"
  rc=0
fi
[ "$rc" -eq 0 ] || exit "$rc"
took "$T" "06-handover"
