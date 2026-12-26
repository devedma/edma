#!/bin/sh
# op-node of the Mac host: the flags of compose/rollup.yaml, plus two decided at start from files
# and the environment (so one Compose file serves Sepolia and the local rehearsal L1):
#   /config/l1-chain-config.json exists  → --rollup.l1-chain-config (an L1 op-node does not know;
#                                          testnet/scripts/03-apply.sh removes it for Sepolia)
#   EDMA_SEQUENCER_STOPPED=true          → --sequencer.stopped (bin/recover-from-l1.sh: derive
#                                          the chain from L1 first, then admin_startSequencer)
set -eu
if [ -f /config/l1-chain-config.json ]; then
  set -- "$@" --rollup.l1-chain-config=/config/l1-chain-config.json
fi
if [ "${EDMA_SEQUENCER_STOPPED:-false}" = "true" ]; then
  echo "op-node: starting with the sequencer STOPPED (recovery from L1)"
  set -- "$@" --sequencer.stopped
fi
exec op-node "$@"
