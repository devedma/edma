#!/bin/bash
# Launch — turn a Safe Transaction Builder file for the admin Safe on L2 into the transactions its
# owners send from their own wallets (no Safe interface knows chain 7410; smoke/safe-sheet.js):
#   1. script/ops/txbuilder-check.js checks the file (the app's import rules, chain, Safe, checksum);
#   2. a dry run sends the very same transactions on a fork of the live L2;
#   3. the sheet is printed and written next to the file (<file>.sign.json).
#   safe-sheet.sh <file in RUN_DIR/edma> [seconds the fork's clock jumps] [smoke script run on the fork afterwards]
# Nothing is sent and no key is read. Run it again after an approval: it prints what is still missing.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
launch_mode || die "safe-sheet.sh is for the launch (the rehearsal executes with scripts/safe-batch.sh)"
f="$(basename "${1:?usage: safe-sheet.sh <file in RUN_DIR/edma> [seconds] [smoke script]}")"
[ -f "$RUN_DIR/edma/$f" ] || die "no $RUN_DIR/edma/$f"
if [ -n "${EDMA_DRY_RUN:-}" ]; then
  node_net -- smoke/safe-sheet.js "/run/edma/$f" --rehearse "${2:-0}"
  if [ -n "${3:-}" ]; then node_net -- "$3"; fi
  exit 0
fi
node_net -- ../contracts/script/ops/txbuilder-check.js --chain-id "$L2_CHAIN_ID" --safe "$(jq -r .safe "$RUN_DIR/edma/prereq.json")" "/run/edma/$f"
bash "$TESTNET_DIR/scripts/dry-run.sh" safe-sheet.sh "$@"
say "What the owners sign ($f.sign.json)"
node_net -- smoke/safe-sheet.js "/run/edma/$f"
