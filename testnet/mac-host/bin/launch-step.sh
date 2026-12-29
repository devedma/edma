#!/bin/bash
# Run one step of the rehearsed launch procedure (testnet/scripts/NN-*.sh, testnet README §4) in
# the Mac-host project, against the L1 behind the provider proxy (mode `sepolia`).
#
#   bin/launch-step.sh 01          start the L1 proxy, check the chain id, show the balances
#   bin/launch-step.sh 02          launch-cost guard, then op-deployer bootstrap, watched
#   bin/launch-step.sh 03          op-deployer apply (+ genesis, rollup.json), watched
#   bin/launch-step.sh 04          start op-reth, op-node, batcher, proposer; wait for the heads
#   bin/launch-step.sh safe [--send]   the owners' admin Safe on L2 (launch only; README §6)
#   bin/launch-step.sh 05 [--send] the EDMA layer. On the launch (no keys.env) a DRY RUN unless
#                                  --send: roles from roles.env, the Safes only checked, the EDMA
#                                  deployer's key typed (testnet/scripts/05-edma-deploy.sh)
#   bin/launch-step.sh 06          the hand-over: on the launch it writes and checks the Safe
#                                  batch file and prints what the owners sign; nothing is sent
#   bin/launch-step.sh 07|gas-report   smoke test (a test installation only), gas report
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
  01|02|03|04|05|06|07|safe|gas-report) ;;
  *) die "usage: $0 00|01|02|03|04|safe|05|06|07|gas-report [--send]" ;;
esac
shift
# shellcheck disable=SC2046
check_secrets core || die "secrets check failed"
if real_sepolia && [ -e "$EDMA_SECRETS_DIR/keys.env" ]; then
  die "EDMA_HOME holds a keys.env (throw-away keys of a rehearsal): a real launch types the deployer key at the prompt and has no keys.env. Use another EDMA_HOME for tests."
fi
script() { ls "$S/$1"-*.sh 2>/dev/null | head -1; }
# shellcheck disable=SC1091
. "$S/launch-lib.sh"

# With a Safe as L1 owner the genesis must name its ALIAS as owner of the L2 ProxyAdmin
# (testnet/.env.example). The genesis is final: checked before op-deployer spends anything.
check_l2_owner() {
  export_role_addresses
  local l1="${L1_PROXY_ADMIN_OWNER_ADDRESS:-}" code why
  [ -n "$l1" ] || die "L1_PROXY_ADMIN_OWNER_ADDRESS is not in roles.env"
  code="$(rpc_local "$L1_HOST_PORT" eth_getCode "[\"$l1\",\"latest\"]" 2>/dev/null | jq -r '.result // empty' 2>/dev/null || true)"
  [ -n "$code" ] || die "cannot read the code of L1_PROXY_ADMIN_OWNER_ADDRESS through the L1 proxy (127.0.0.1:$L1_HOST_PORT): run step 01 first"
  why="$(l2_owner_problem "$l1" "$code" "${L2_PROXY_ADMIN_OWNER_ADDRESS:-}")"
  [ -z "$why" ] || die "$why"
  case "$code" in
    0x) warn "L1_PROXY_ADMIN_OWNER_ADDRESS $l1 is a plain account on this L1, not a Safe: one key can upgrade the chain's contracts (plan D9 asks for a Safe)" ;;
    *) info "L1 owner $l1 is a contract; the L2 ProxyAdmin owner is its alias ${L2_PROXY_ADMIN_OWNER_ADDRESS}" ;;
  esac
}

case "$step" in
  02|03)
    if [ "$step" = 02 ] && real_sepolia && [ "${EDMA_STANDARD_CLOCKS:-0}" != 1 ] && [ "${EDMA_ACCEPT_REHEARSAL_CLOCKS:-0}" != 1 ]; then
      die "decision D5 first: EDMA_STANDARD_CLOCKS=1 (standard 7 d / 3.5 d withdrawal clocks) — or EDMA_ACCEPT_REHEARSAL_CLOCKS=1 to deploy the rehearsal's 12 s / 6 s clocks on purpose (testnet README §7)"
    fi
    check_l2_owner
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
  safe) exec bash "$S/launch-safe.sh" "$@" ;;
  07)
    if real_sepolia; then die "step 07 is the rehearsal's smoke test: it needs throw-away keys of every role and, with the standard clocks, 7 days per L2→L1 leg. Not on the launch (README §6)"; fi
    exec bash "$(script "$step")" "$@" ;;
  *) exec bash "$(script "$step")" "$@" ;;
esac
