#!/bin/bash
# THE LAUNCH ONLY — the owners' admin Safe on L2 chain 7410, created without a Safe application
# (smoke/launch-safe.js says why that is possible and what it does). Run after step 04 (the chain
# is up) and before step 05, which only CHECKS the Safe.
#   launch-safe.sh            DRY RUN: checks the chains, the owners and the deployer's funds
#   launch-safe.sh --send     after a dry run of the same inputs; the EDMA deployer's key is typed
# Inputs: SAFE_OWNER_n_ADDRESS and EDMA_DEPLOYER_ADDRESS of roles.env, EDMA_SAFE_THRESHOLD
# (config/launch.env). Afterwards the owner writes EDMA_ADMIN_SAFE_ADDRESS=<the address printed>
# into roles.env. A Safe the owners made themselves is as good: then skip this step.
# The Safe on Sepolia is made in the Safe application (it serves Sepolia), with the same owners.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
is_launch || die "launch-safe.sh is the launch's step (no key file): the rehearsal builds its Safe in step 05"
# shellcheck disable=SC1091
. "$TESTNET_DIR/scripts/launch-lib.sh"
case "${1:-}" in ""|--send) ;; *) die "usage: $0 [--send]" ;; esac
[ -f "$RUN_DIR/config/l1.json" ] || die "no $RUN_DIR/config/l1.json: run step 03 first"
T=$(t0)
mkdir -p "$RUN_DIR/edma"

say "Launch, the admin Safe on L2 — $([ "${1:-}" = "--send" ] && echo "SEND" || echo "dry run: nothing is sent")"
launch_settings
launch_check_chains
launch_check_roles
if [ -n "${EDMA_ADMIN_SAFE_ADDRESS:-}" ]; then
  problem "roles.env already names EDMA_ADMIN_SAFE_ADDRESS $EDMA_ADMIN_SAFE_ADDRESS: the Safe exists, step 05 checks it. Remove the line to make another"
fi
if [ "$LAUNCH_PROBLEMS" -eq 0 ]; then
  launch_check_balance "the EDMA deployer on L1" "$L1_HOST_PORT" "$EDMA_DEPLOYER_ADDRESS" "$EDMA_LAUNCH_L2_DEPOSIT_ETH"
  echo "   A --send run: deposit $EDMA_LAUNCH_L2_DEPOSIT_ETH ETH to L2 for the deployer (if it holds less than $EDMA_LAUNCH_L2_MIN_ETH there), the Safe"
  echo "   proxy factory at its canonical address (if missing), and a SafeL2 v1.3.0: $EDMA_SAFE_THRESHOLD of $(wc -w <<< "$(safe_owner_roles)" | tr -d ' ') — $(safe_owner_addresses)"
fi
launch_gate safe "${1:-}" "$(launch_fingerprint safe "$(files_fingerprint "$SECRETS_DIR/roles.env" "$RUN_DIR/config/l1.json" "$TESTNET_DIR/config/launch.env")" \
  "$EDMA_SAFE_THRESHOLD|$EDMA_LAUNCH_L2_MIN_ETH|$EDMA_LAUNCH_L2_DEPOSIT_ETH" "$(git -C "$REPO_DIR" rev-parse HEAD 2>/dev/null || echo no-git)")"

export EDMA_TESTNET_DEPLOYER_KEY="$EDMA_DEPLOYER_KEY"
node_net -e EDMA_TESTNET_DEPLOYER_KEY -e EDMA_SAFE_THRESHOLD -e EDMA_LAUNCH_L2_MIN_ETH -e EDMA_LAUNCH_L2_DEPOSIT_ETH -- smoke/launch-safe.js
SAFE="$(jq -r .safe "$RUN_DIR/edma/safe.json")"
# Read back with the same check step 05 makes.
# shellcheck disable=SC2046
why="$(check_safe "the admin Safe on L2" "$L2_HOST_PORT" "$SAFE" "$EDMA_SAFE_THRESHOLD" $(safe_owner_addresses))"
[ -z "$why" ] || die "$why"
echo
echo "   ✓ the admin Safe on L2: $SAFE"
echo "     Now write into roles.env:   EDMA_ADMIN_SAFE_ADDRESS=$SAFE"
took "$T" "launch-safe"
