#!/bin/bash
# Launch, before step 5 — the owner's admin Safe on L2, made with the EDMA deployer's key
# (smoke/prepare-l2.js): deposit L2 gas money, deploy the Safe proxy factory, create the Safe with
# the owners SAFE_OWNER_1..3 of roles.env, send a little L2 gas money to the owners, the operator and
# the keeper. No owner key is needed: whoever pays the creation gets no right in the Safe.
# Step 5 then takes the Safe BY ADDRESS (EDMA_ADMIN_SAFE_ADDRESS, written by the owner) and checks it.
# Idempotent: a deposit under way is waited for, an existing Safe is found again.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
launch_mode || die "launch-safe.sh is for the launch (the rehearsal makes its Safe in step 5a)"
[ -f "$RUN_DIR/config/l1.json" ] || die "run steps 03 and 04 first"
mkdir -p "$RUN_DIR/edma"
require_dry_run launch-safe.sh
launch_check
load_deployer_key EDMA_DEPLOYER
say "Admin Safe on L2 (owners SAFE_OWNER_1..3)"
node_net -e EDMA_L2_DEPOSIT_ETH="${EDMA_LAUNCH_L2_DEPOSIT_ETH:-0.25}" -e EDMA_LAUNCH_SAFE_THRESHOLD -- smoke/prepare-l2.js
if [ -z "${EDMA_DRY_RUN:-}" ]; then
  echo
  echo "   Compare the owners above with your wallets, then add this line to $SECRETS_DIR/roles.env:"
  echo "   EDMA_ADMIN_SAFE_ADDRESS=$(jq -r .safe "$RUN_DIR/edma/prereq.json")"
fi
