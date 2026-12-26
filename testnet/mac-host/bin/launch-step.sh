#!/bin/bash
# Run one step of the rehearsed launch procedure (testnet/scripts/NN-*.sh, testnet README §4) in
# the Mac-host project, against the L1 behind the provider proxy (mode `sepolia`).
#
#   bin/launch-step.sh 01          start the L1 proxy, check the chain id, show the balances
#   bin/launch-step.sh 02          launch-cost guard, then op-deployer bootstrap, watched
#   bin/launch-step.sh 03          op-deployer apply (+ genesis, rollup.json), watched
#   bin/launch-step.sh 04          start op-reth, op-node, batcher, proposer; wait for the heads
#   bin/launch-step.sh 05|06|07|gas-report   the EDMA layer, hand-over, smoke test (see README:
#                                  on the real launch 05–07 need the owner's inputs, §9.3 H14–H16)
#
# The environment is the Mac host's: EDMA_L1_MODE=sepolia, project edma-testnet, secrets and run
# directory in EDMA_HOME, the ports of config/host.env. The deployer key is typed at the silent
# prompt of testnet/scripts/lib.sh (no key file exists on the real launch).
. "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"
step="${1:-}"
export EDMA_L1_MODE=sepolia EDMA_COMPOSE_PROJECT EDMA_SECRETS_DIR EDMA_RUN_DIR
export EDMA_L1_EXPECT_CHAIN_ID="${EDMA_L1_EXPECT_CHAIN_ID:-11155111}"
S="$TESTNET_DIR/scripts"
real_sepolia() { [ "$EDMA_L1_EXPECT_CHAIN_ID" = 11155111 ]; }

case "$step" in
  00)
    [ "${EDMA_LAUNCH_THROWAWAY:-0}" = 1 ] || die "step 00 generates THROW-AWAY keys (a test installation only: EDMA_LAUNCH_THROWAWAY=1). On the launch the owner makes the keys (README, \"What the owner does by hand\")."
    exec bash "$S/00-keys.sh" ;;
  01|02|03|04|05|06|07|gas-report) ;;
  *) die "usage: $0 00|01|02|03|04|05|06|07|gas-report" ;;
esac
# shellcheck disable=SC2046
check_secrets core || die "secrets check failed"
if real_sepolia && [ -e "$EDMA_SECRETS_DIR/keys.env" ]; then
  die "EDMA_HOME holds a keys.env (throw-away keys of a rehearsal): a real launch types the deployer key at the prompt and has no keys.env. Use another EDMA_HOME for tests."
fi
script() { ls "$S/$1"-*.sh 2>/dev/null | head -1; }

case "$step" in
  02|03)
    if [ "$step" = 02 ] && real_sepolia && [ "${EDMA_STANDARD_CLOCKS:-0}" != 1 ] && [ "${EDMA_ACCEPT_REHEARSAL_CLOCKS:-0}" != 1 ]; then
      die "decision D5 first: EDMA_STANDARD_CLOCKS=1 (standard 7 d / 3.5 d withdrawal clocks) — or EDMA_ACCEPT_REHEARSAL_CLOCKS=1 to deploy the rehearsal's 12 s / 6 s clocks on purpose (testnet README §7)"
    fi
    "$MAC_DIR/bin/launch-cost.sh" || die "launch cost guard failed: nothing was sent"
    # The watchdog runs beside the step (which stays in the foreground: its silent key prompt
    # needs the terminal) and watches this shell's pid.
    rm -f "$EDMA_STATE_DIR/launch-spend.stopped"
    "$MAC_DIR/bin/launch-cost.sh" --watch "$$" &
    wpid=$!
    rc=0; bash "$(script "$step")" || rc=$?
    kill "$wpid" 2>/dev/null || true; wait "$wpid" 2>/dev/null || true
    if [ -f "$EDMA_STATE_DIR/launch-spend.stopped" ]; then echo "the spend watchdog stopped op-deployer (above EDMA_LAUNCH_MAX_ETH)" >&2; rc=1; fi
    exit "$rc" ;;
  gas-report) exec bash "$S/gas-report.sh" ;;
  *) exec bash "$(script "$step")" ;;
esac
