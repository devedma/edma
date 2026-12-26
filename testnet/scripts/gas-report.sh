#!/bin/bash
# L1 gas per step and per role, read back from the L1 chain (see smoke/gas-report.js).
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
node_net -- smoke/gas-report.js | tee "$RUN_DIR/gas-report.txt"
