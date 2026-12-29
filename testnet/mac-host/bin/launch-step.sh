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

# The launch choices (and accepted risks, EDMA_ACCEPT_*) that differ from config/host.env, as NAME=value (default …), one per line.
changed_settings() {
  local n was
  for n in $(compgen -v EDMA_LAUNCH_; compgen -v EDMA_ACCEPT_); do
    was="$(env -i HOME="$HOME" bash -c '. "$0"; printf %s "${!1-}"' "$MAC_DIR/config/host.env" "$n")"
    [ "${!n}" = "$was" ] || echo "$n=${!n} (default ${was:-not set})"
  done
}
# On the real Sepolia: no weak admin by accident, and no changed setting unseen.
check_settings() {
  real_sepolia || return 0
  local n changed answer
  for n in EDMA_LAUNCH_ADMIN_DELAY EDMA_LAUNCH_SAFE_THRESHOLD; do [[ "${!n}" =~ ^[0-9]+$ ]] || die "$n must be a whole number, it is '${!n}'"; done
  if [ "$EDMA_LAUNCH_ADMIN_DELAY" -lt 172800 ] || [ "$EDMA_LAUNCH_SAFE_THRESHOLD" -lt 2 ]; then
    [ "${EDMA_ACCEPT_WEAK_ADMIN:-0}" = 1 ] || die "admin delay $EDMA_LAUNCH_ADMIN_DELAY s (at least 172800 = 2 days) with $EDMA_LAUNCH_SAFE_THRESHOLD signature(s) (at least 2): too weak, and permanent. EDMA_ACCEPT_WEAK_ADMIN=1 accepts it on purpose; nothing was sent"
  fi
  changed="$(changed_settings)"
  [ -n "$changed" ] || return 0
  say "Launch settings that differ from config/host.env"
  while IFS= read -r n; do info "$n"; done <<< "$changed"
  case "$step$arg" in 02|03|safe--send|05--send) ;; *) return 0 ;; esac
  read -r -p "These values are used for the real launch. Type yes to go on: " answer || true
  [ "$answer" = yes ] || die "not confirmed; nothing was sent"
}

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
# Without the record of step 01 the scripts would take another L1 mode and leave out the launch's checks.
if [ "$step" != 01 ]; then
  for want in L1_MODE=sepolia "L1_CHAIN_ID=$EDMA_L1_EXPECT_CHAIN_ID"; do
    grep -qx "$want" "$EDMA_RUN_DIR/l1.env" 2>/dev/null || die "$EDMA_RUN_DIR/l1.env does not say $want: run bin/launch-step.sh 01 first; nothing was sent"
  done
fi
check_settings
script() { ls "$S/$1"-*.sh 2>/dev/null | head -1; }

case "$step" in
  02|03)
    if [ "$step" = 02 ] && real_sepolia && [ "${EDMA_STANDARD_CLOCKS:-0}" != 1 ] && [ "${EDMA_ACCEPT_REHEARSAL_CLOCKS:-0}" != 1 ]; then
      die "decision D5 is standard clocks (config/host.env: EDMA_STANDARD_CLOCKS=1), but it is ${EDMA_STANDARD_CLOCKS:-unset} here. EDMA_ACCEPT_REHEARSAL_CLOCKS=1 deploys the rehearsal's 12 s / 6 s clocks on purpose (testnet README §7)"
    fi
    [ -z "$(op_deployer_containers)" ] || die "an op-deployer container of an earlier run is still working (docker ps --filter label=edma.op-deployer): let it end or stop it with docker stop, then run this step again"
    # Pulled here, not inside the step, whose output goes to a log.
    # shellcheck disable=SC1091
    . "$TESTNET_DIR/versions.env"
    docker image inspect "$OP_DEPLOYER_IMAGE" >/dev/null 2>&1 || docker pull "$OP_DEPLOYER_IMAGE" || die "cannot pull the op-deployer image; nothing was sent"
    "$MAC_DIR/bin/launch-cost.sh" --start || die "launch cost guard failed: nothing was sent"
    # The watchdog runs beside the step (which stays in the foreground: its silent key prompt
    # needs the terminal) and watches this shell's pid.
    rm -f "$EDMA_STATE_DIR/launch-spend.stopped" "$EDMA_STATE_DIR/launch-spend.over"
    "$MAC_DIR/bin/launch-cost.sh" --watch "$$" &
    wpid=$!
    rc=0; bash "$(script "$step")" || rc=$?
    # The step ends as soon as its container is stopped: leave the watchdog the time to record it.
    if [ "$rc" -ne 0 ] && [ -f "$EDMA_STATE_DIR/launch-spend.over" ]; then
      for _ in $(seq 1 20); do [ ! -f "$EDMA_STATE_DIR/launch-spend.stopped" ] || break; sleep 1; done
    fi
    kill "$wpid" 2>/dev/null || true; wait "$wpid" 2>/dev/null || true
    if [ -f "$EDMA_STATE_DIR/launch-spend.stopped" ]; then echo "the spend watchdog stopped op-deployer (above EDMA_LAUNCH_MAX_ETH)" >&2; rc=1; fi
    exit "$rc" ;;
  gas-report) exec bash "$S/gas-report.sh" ;;
  roles) exec bash -c '. "$0/lib.sh"; launch_check; service_keys_check' "$S" ;;
  sheet) exec bash "$S/safe-sheet.sh" "$arg" ;;
  safe|05)
    s=launch-safe.sh; [ "$step" = 05 ] && s=05-edma-deploy.sh
    # A rehearsal with throw-away keys has no dry run: it is one.
    if [ "$arg" = --send ] || [ -e "$EDMA_SECRETS_DIR/keys.env" ]; then exec bash "$S/$s"; fi
    exec bash "$S/dry-run.sh" "$s" ;;
  *) exec bash "$(script "$step")" ;;
esac
