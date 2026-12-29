#!/bin/bash
# Run one step of the rehearsed launch procedure (testnet/scripts/NN-*.sh, testnet README §4) in
# the Mac-host project, against the L1 behind the provider proxy (mode `sepolia`).
#
#   bin/launch-step.sh 01          start the L1 proxy, check the chain id, show the balances
#   bin/launch-step.sh 02          launch-cost guard, then op-deployer bootstrap, watched
#   bin/launch-step.sh 03          op-deployer apply (+ genesis, rollup.json), watched
#   bin/launch-step.sh 04          start op-reth, op-node, batcher, proposer; wait for the heads
#   bin/launch-step.sh roles       check the addresses of roles.env against the L1 (read-only)
#   bin/launch-step.sh safe [--send]   the owner's admin Safe on L2 (scripts/launch-safe.sh)
#   bin/launch-step.sh 05 [--send]     the EDMA layer: test EDM, bridge, contracts
#   bin/launch-step.sh 06          the hand-over: what the Safe's owners sign; again: read back
#   bin/launch-step.sh sheet <file in run/edma>   the same for another Transaction Builder file
#   bin/launch-step.sh 07|gas-report   smoke test (throw-away keys only), L1 gas per step
#
# safe and 05 WITHOUT --send are a dry run on forks of the live chains; nothing is sent. With --send
# they refuse unless that dry run passed with the same code, addresses and settings.
#
# The environment is the Mac host's: EDMA_L1_MODE=sepolia, project edma-testnet, secrets and run
# directory in EDMA_HOME, the ports of config/host.env. The deployer key is typed at the silent
# prompt of testnet/scripts/lib.sh (no key file exists on the real launch).
. "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"
step="${1:-}"; arg="${2:-}"
export EDMA_L1_MODE=sepolia EDMA_COMPOSE_PROJECT EDMA_SECRETS_DIR EDMA_RUN_DIR
export EDMA_L1_EXPECT_CHAIN_ID="${EDMA_L1_EXPECT_CHAIN_ID:-11155111}"
S="$TESTNET_DIR/scripts"
real_sepolia() { [ "$EDMA_L1_EXPECT_CHAIN_ID" = 11155111 ]; }

case "$step" in
  00)
    [ "${EDMA_LAUNCH_THROWAWAY:-0}" = 1 ] || die "step 00 generates THROW-AWAY keys (a test installation only: EDMA_LAUNCH_THROWAWAY=1). On the launch the owner makes the keys (README, \"What the owner does by hand\")."
    exec bash "$S/00-keys.sh" ;;
  01|02|03|04|07|gas-report|roles|06) [ -z "$arg" ] || die "step $step takes no argument" ;;
  safe|05) case "$arg" in ''|--send) ;; *) die "usage: $0 $step [--send]" ;; esac ;;
  sheet) [ -n "$arg" ] || die "usage: $0 sheet <file in $EDMA_RUN_DIR/edma>" ;;
  *) die "usage: $0 00|01|02|03|04|roles|safe [--send]|05 [--send]|06|sheet <file>|07|gas-report" ;;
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
      die "decision D5 is standard clocks (config/host.env: EDMA_STANDARD_CLOCKS=1), but it is ${EDMA_STANDARD_CLOCKS:-unset} here. EDMA_ACCEPT_REHEARSAL_CLOCKS=1 deploys the rehearsal's 12 s / 6 s clocks on purpose (testnet README §7)"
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
  roles) exec bash -c '. "$0/lib.sh"; launch_check' "$S" ;;
  sheet) exec bash "$S/safe-sheet.sh" "$arg" ;;
  safe|05)
    s=launch-safe.sh; [ "$step" = 05 ] && s=05-edma-deploy.sh
    # A rehearsal with throw-away keys has no dry run: it is one.
    if [ "$arg" = --send ] || [ -e "$EDMA_SECRETS_DIR/keys.env" ]; then exec bash "$S/$s"; fi
    exec bash "$S/dry-run.sh" "$s" ;;
  *) exec bash "$(script "$step")" ;;
esac
