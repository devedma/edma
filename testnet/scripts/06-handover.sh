#!/bin/bash
# Step 6 — the Safe accepts the admin handover after ADMIN_DELAY (H15). See smoke/handover.js.
# Real launch: humans sign the batch in .run/edma/safe-handover.txbuilder.json in the Safe UI;
# no owner key is ever on this machine.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
T=$(t0)
say "6. Admin handover: the Safe accepts"
node_net -- smoke/handover.js
took "$T" "06-handover"
