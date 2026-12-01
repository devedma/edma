#!/bin/bash
# The whole rehearsal, in order. Each step is a script of its own; this only chains them.
#   EDMA_L1_MODE=local|fork  (default local)
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
S="$TESTNET_DIR/scripts"
[ -f "$SECRETS_DIR/roles.env" ] || bash "$S/00-keys.sh"
bash "$S/01-l1-up.sh"
bash "$S/02-bootstrap.sh"
bash "$S/03-apply.sh"
bash "$S/04-up.sh"
bash "$S/05-edma-deploy.sh"
bash "$S/06-handover.sh"
bash "$S/07-smoke.sh"
bash "$S/gas-report.sh"
say "Timings (seconds)"; cat "$RUN_DIR/timings.txt"
