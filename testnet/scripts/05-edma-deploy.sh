#!/bin/bash
# Step 5 — the EDMA layer on chain 7410 with the REAL deploy scripts and their public-network rails ON.
#   a) smoke/prepare-l2.js: deposit gas money, build the admin Safe (2-of-3) on L2, fund the L2 roles
#   b) script/bridge/deploy-edm.js: L1EDMBurnLedger on L1 and L2EDM on L2 — BEFORE the main
#      deployment, because BurnReserve takes its EDM in the constructor. The L1 EDM is a stand-in
#      (real launch: L1_EDM_ADDRESS = the real EDM on Sepolia, no stand-in at all):
#        local L1 (7409): the script deploys it itself, with ALLOW_STANDIN_L1_EDM=1 — allowed
#                         because 7409 is not a public Ethereum network;
#        fork mode (11155111): the script refuses a stand-in on Sepolia's chain id whatever is set,
#                         so smoke/l1-edm.js deploys it first and the script gets L1_EDM_ADDRESS.
#   c) script/Deploy.s.js --network edma_testnet: admin = the Safe, OPERATOR_ADDRESS and
#      REDEEMER_ADDRESS two accounts that are not the deployer, EDM_ADDRESS = L2EDM, PoVMirror on
#      L1 against the chain's L1CrossDomainMessenger; the deployer renounces everything at the end.
#      EDSD_TRANSFERS (lib.sh: closed by default, or open) goes to the script unchanged: the
#      treasury and BurnReserve are admitted as USDvf participants in both modes; open also calls
#      openTransfers() before the hand-over (decision D-30, the USDvf closed loop)
#   d) EDSD_TRANSFERS=open only: script/bridge/deploy-l1-edsd.js: L1EDSD on L1 against EDSD — the
#      deployer is its first admin, grants PAUSER_ROLE to the EDMA guardian, and starts the
#      hand-over to the L1 admin; the run fails if L1EDSD ends with no pauser. Closed (the default):
#      skipped — while USDvf is closed the script itself refuses ("USDvf is closed (D-30)"), and
#      nothing could ever be bridged to an L1EDSD
# Nothing under script/** is edited. The hardhat container joins this Compose network
# (scripts/docker-hardhat.sh --network) and uses the service names.
#
# THE LAUNCH (no key file, lib.sh is_launch; testnet/mac-host/README.md §6): the same four parts
# with the owner's inputs instead of the rehearsal's —
#   05-edma-deploy.sh            DRY RUN: reads both chains, checks everything below, sends nothing
#   05-edma-deploy.sh --send     only after a dry run of the same inputs; the EDMA deployer's key
#                                is typed at the silent prompt and must be EDMA_DEPLOYER_ADDRESS
#   a) no Safe is built: the owners' admin Safe on L2 is EDMA_ADMIN_SAFE_ADDRESS of roles.env and
#      is only CHECKED (code, threshold, owner set), as is their Safe on L1 (EDMA_L1_SAFE_ADDRESS);
#      the deployer's L2 gas money is deposited when it is below EDMA_LAUNCH_L2_MIN_ETH, and
#      passed on to the accounts that send L2 transactions later (EDMA_LAUNCH_L2_ROLE_GAS: the
#      Safe owners, operator, guardian, redeemer, keeper);
#   b) no stand-in: the L1 EDM is the TEST EDM (src/bridge/test/SepoliaTestEDM.sol, a port of the
#      live EDM marked as a test token), deployed by script/bridge/deploy-test-edm.js with its
#      supply to EDMA_TEST_EDM_HOLDER_ADDRESS and its ownership to the Safe on L1 — or
#      EDMA_L1_EDM_ADDRESS when one exists already; then deploy-edm.js as in the rehearsal;
#   c) admin = the owners' Safe, ADMIN_DELAY = EDMA_LAUNCH_ADMIN_DELAY (the owner's decision, no
#      default), operator / redeemer / guardian / treasury from roles.env, USDvf CLOSED (D-30;
#      EDSD_TRANSFERS=open is refused: opening is a later Safe transaction);
#   d) skipped (closed).
# Wrong chain ids, zero or missing addresses, a role that is the deployer, a Safe that is not the
# one announced, and an unfunded deployer are refused before the prompt. Every part is skipped
# when its result is recorded and still on chain, so the step can be run again after a failure.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
T=$(t0)
mkdir -p "$RUN_DIR/edma"
HH="$REPO_DIR/scripts/docker-hardhat.sh"
[ -f "$RUN_DIR/config/l1.json" ] || die "no $RUN_DIR/config/l1.json: run step 03 first"
L1_BRIDGE="$(jq -r .L1StandardBridgeProxy "$RUN_DIR/config/l1.json")"
L1_MESSENGER="$(jq -r .L1CrossDomainMessengerProxy "$RUN_DIR/config/l1.json")"

LAUNCH=false
if is_launch; then
  LAUNCH=true
  # shellcheck disable=SC1091
  . "$TESTNET_DIR/scripts/launch-lib.sh"
  case "${1:-}" in ""|--send) ;; *) die "usage: $0 [--send]   (launch: a dry run without --send)" ;; esac
  say "Launch, step 05 — $([ "${1:-}" = "--send" ] && echo "SEND" || echo "dry run: nothing is sent")"
  launch_settings
  case "$EDMA_LAUNCH_ADMIN_DELAY" in
    ''|0|*[!0-9]*) problem "EDMA_LAUNCH_ADMIN_DELAY is not set to a number of seconds above 0: how long a hand-over of the admin must wait is the owner's decision (H14; config/launch.env)" ;;
    *) fine "admin delay $EDMA_LAUNCH_ADMIN_DELAY s; price bound $EDMA_LAUNCH_BURN_MIN_EDM_PER_EDSD EDM per USDvf; L2 EDM \"$EDMA_LAUNCH_L2_EDM_NAME\" / $EDMA_LAUNCH_L2_EDM_SYMBOL; redemption fee ${EDSD_REDEMPTION_FEE_BPS:-0} bps" ;;
  esac
  launch_check_chains
  launch_check_roles EDMA_GUARDIAN EDMA_TREASURY EDMA_OPERATOR EDMA_REDEEMER EDMA_ADMIN_SAFE EDMA_L1_SAFE EDMA_TEST_EDM_HOLDER
  problems_from < <(distinct_problems EDMA_GUARDIAN EDMA_ADMIN_SAFE EDMA_OPERATOR)
  for entry in $EDMA_LAUNCH_L2_ROLE_GAS; do   # ROLE:ETH; SAFE_OWNERS stands for every owner
    if [[ ! "$entry" =~ ^[A-Z][A-Z0-9_]*:[0-9]+(\.[0-9]+)?$ ]]; then problem "EDMA_LAUNCH_L2_ROLE_GAS: '$entry' is not ROLE:ETH"
    elif [ "${entry%%:*}" != SAFE_OWNERS ]; then problems_from < <(role_problems "${entry%%:*}"); fi
  done
  if [ "$LAUNCH_PROBLEMS" -eq 0 ]; then
    # shellcheck disable=SC2046
    problems_from < <(check_safe "the admin Safe on L2" "$L2_HOST_PORT" "$EDMA_ADMIN_SAFE_ADDRESS" "$EDMA_SAFE_THRESHOLD" $(safe_owner_addresses))
    if ! is_public_l1 "$L1_CHAIN_ID" && [ "${EDMA_REHEARSAL_L1_SAFE_UNCHECKED:-0}" = 1 ]; then
      echo "   ! the Safe on L1 is NOT checked (EDMA_REHEARSAL_L1_SAFE_UNCHECKED=1 on the private L1 $L1_CHAIN_ID: a rehearsal of the launch)"
    else
      # shellcheck disable=SC2046
      problems_from < <(check_safe "the Safe on L1" "$L1_HOST_PORT" "$EDMA_L1_SAFE_ADDRESS" "$EDMA_SAFE_THRESHOLD" $(safe_owner_addresses))
    fi
    for pair in "L1StandardBridgeProxy:$L1_BRIDGE" "L1CrossDomainMessengerProxy:$L1_MESSENGER"; do
      case "$(code_of "$L1_HOST_PORT" "${pair#*:}")" in 0x|"") problem "${pair%%:*} ${pair#*:} of run/config/l1.json has no code on the L1" ;; esac
    done
    if [ -n "${EDMA_L1_EDM_ADDRESS:-}" ]; then
      case "$(code_of "$L1_HOST_PORT" "$EDMA_L1_EDM_ADDRESS")" in 0x|"") problem "EDMA_L1_EDM_ADDRESS $EDMA_L1_EDM_ADDRESS has no code on the L1" ;; *) fine "L1 EDM given: $EDMA_L1_EDM_ADDRESS" ;; esac
    fi
    if [ ! -f "$RUN_DIR/edma/addresses.json" ]; then
      launch_check_balance "the EDMA deployer on L1" "$L1_HOST_PORT" "$EDMA_DEPLOYER_ADDRESS" "$EDMA_LAUNCH_MIN_L1_ETH"
    fi
    if [ "$LAUNCH_PROBLEMS" -eq 0 ]; then fine "the Safes are the ones announced: $EDMA_SAFE_THRESHOLD of $(wc -w <<< "$(safe_owner_roles)" | tr -d ' ') owners"; fi
  fi
  echo "   What a --send run does, each part only if it is not done yet:"
  echo "     a) deposit $EDMA_LAUNCH_L2_DEPOSIT_ETH ETH to L2 for the deployer if it holds less than $EDMA_LAUNCH_L2_MIN_ETH there; L2 gas money from it: $EDMA_LAUNCH_L2_ROLE_GAS"
  echo "     b) test EDM on L1 (owner: the Safe on L1; 500,000,000 to $([ -n "${EDMA_TEST_EDM_HOLDER_ADDRESS:-}" ] && echo "$EDMA_TEST_EDM_HOLDER_ADDRESS" || echo "?")), L1EDMBurnLedger on L1, L2EDM on L2"
  echo "     c) script/Deploy.s.js on chain $L2_CHAIN_ID: admin = the Safe on L2 after the delay, PoVMirror on L1, USDvf closed; the deployer renounces every role"
  echo "     recorded so far: test EDM $(jq -r '.testEdm.address // "no"' "$RUN_DIR/edma/bridge-addresses.json" 2>/dev/null || echo no), L2EDM $(jq -r '.edm.l2Edm.address // "no"' "$RUN_DIR/edma/bridge-addresses.json" 2>/dev/null || echo no), main deployment $([ -f "$RUN_DIR/edma/addresses.json" ] && echo yes || echo no)"
  launch_gate 05 "${1:-}" "$(launch_fingerprint 05 "$(files_fingerprint "$SECRETS_DIR/roles.env" "$RUN_DIR/config/l1.json" "$TESTNET_DIR/config/launch.env")" \
    "$EDMA_SAFE_THRESHOLD|$EDMA_LAUNCH_ADMIN_DELAY|$EDMA_LAUNCH_BURN_MIN_EDM_PER_EDSD|$EDMA_LAUNCH_L2_EDM_NAME|$EDMA_LAUNCH_L2_EDM_SYMBOL|${EDSD_REDEMPTION_FEE_BPS:-0}|$EDMA_LAUNCH_L2_MIN_ETH|$EDMA_LAUNCH_L2_DEPOSIT_ETH|$EDMA_LAUNCH_L2_ROLE_GAS" \
    "$(git -C "$REPO_DIR" rev-parse HEAD 2>/dev/null || echo no-git)")"
  SAFE_ADDRESS="$EDMA_ADMIN_SAFE_ADDRESS"
  ADMIN_DELAY_VALUE="$EDMA_LAUNCH_ADMIN_DELAY"; BURN_MIN_VALUE="$EDMA_LAUNCH_BURN_MIN_EDM_PER_EDSD"
  EDM_NAME="$EDMA_LAUNCH_L2_EDM_NAME"; EDM_SYMBOL="$EDMA_LAUNCH_L2_EDM_SYMBOL"
else
  load_role_key EDMA_DEPLOYER_KEY EDMA_DEPLOYER "EDMA deployer"
  ADMIN_DELAY_VALUE="$EDMA_ADMIN_DELAY"; BURN_MIN_VALUE="$EDMA_BURN_MIN_EDM_PER_EDSD"
  EDM_NAME="EDMA (testnet rehearsal)"; EDM_SYMBOL="EDM"
fi

# Every variable is handed to docker by NAME (docker -e NAME): values, keys included, stay out of argv.
# Each hardhat run starts from a clean slate of the variables the scripts read.
clean_env() {
  unset ADMIN_ADDRESS ADMIN_DELAY ALLOW_EOA_ADMIN TREASURY_ADDRESS GUARDIAN_ADDRESS OPERATOR_ADDRESS REDEEMER_ADDRESS \
    ALLOW_EXPORTER_WITHOUT_MIRROR APP_OWNER_ADDRESS EDM_ADDRESS BURN_MIN_EDM_PER_EDSD EDMA_DEMO_ATTESTORS \
    EDMA_L1_DEPLOYER_KEY EDMA_L2_MESSENGER EDMA_L1_MESSENGER L1_STANDARD_BRIDGE L2_STANDARD_BRIDGE EDSD_ADDRESS \
    L1_EDSD_NAME L1_EDSD_SYMBOL L1_EDM_ADDRESS L2_EDM_NAME L2_EDM_SYMBOL EDM_BURN_LEDGER BRIDGE_L2_DEPLOYER_KEY \
    BRIDGE_DEV_INDEX L1_EDSD_ADMIN_ADDRESS L1_EDSD_GUARDIAN_ADDRESS L1_EDSD_ADMIN_DELAY ALLOW_STANDIN_L1_EDM || true
  export EDMA_TESTNET_RPC_URL="$L2_RPC_IN" EDMA_L1_RPC_URL="$L1_RPC_IN"
  export EDMA_TESTNET_DEPLOYER_KEY="$EDMA_DEPLOYER_KEY"   # rehearsal: from keys.env; launch: typed
}
# run_hh <log name> <script> [--env NAME=VALUE]... : one hardhat run on this network, output to
# .run/edma/<log>.log. Extra --env arguments carry variables docker-hardhat.sh does not pass
# through by name (no secrets: those are exported and passed by name).
run_hh() {
  local rc log="$1" script="$2"
  shift 2
  set +e
  "$HH" --network "$NETWORK" --only "src script" --out "$RUN_DIR/edma" "$@" \
    -- run "$script" --network edma_testnet > "$RUN_DIR/edma/$log.log" 2>&1
  rc=$?
  set -e
  if [ $rc -ne 0 ]; then
    tail -25 "$RUN_DIR/edma/$log.log" | cut -c1-240 >&2
    die "$script failed (log: .run/edma/$log.log). A half-edited deploy file of another agent shows as a syntax or require error: retry in a few minutes."
  fi
}

step_begin edma-prereq
if $LAUNCH; then
  say "5a. L2 prerequisites: gas money for the deployer and the roles (the Safe is the owners': $SAFE_ADDRESS, checked above)"
  clean_env
  node_net -e EDMA_TESTNET_DEPLOYER_KEY -e EDMA_LAUNCH_L2_MIN_ETH -e EDMA_LAUNCH_L2_DEPOSIT_ETH -e EDMA_LAUNCH_L2_ROLE_GAS -- smoke/launch-safe.js --gas-only
  # What the later steps read (handover.js, safe-sheet.js): the Safe, as checked on chain.
  # shellcheck disable=SC2046
  jq -n --arg safe "$SAFE_ADDRESS" --argjson id "$L2_CHAIN_ID" --argjson thr "$EDMA_SAFE_THRESHOLD" --arg owners "$(safe_owner_addresses)" \
    '{l2ChainId: $id, safe: $safe, safeOwners: ($owners | split(" ") | map(select(. != ""))), safeThreshold: $thr, launch: true}' > "$RUN_DIR/edma/prereq.json"
else
  say "5a. L2 prerequisites: deposit, Safe, L2 gas money for the roles"
  node_net -- smoke/prepare-l2.js
  SAFE_ADDRESS="$(jq -r .safe "$RUN_DIR/edma/prereq.json")"
fi
step_end edma-prereq
took "$T" "05a-edma-prereq"; T=$(t0)

say "5b. EDM: L2EDM + L1EDMBurnLedger (script/bridge/deploy-edm.js) on $($LAUNCH && echo "the test EDM of the testnet" || echo "a stand-in L1 EDM")"
step_begin edma-edm
if [ -f "$RUN_DIR/edma/bridge-addresses.json" ] && [ "$(jq -r '.edm.l2Edm.address // empty' "$RUN_DIR/edma/bridge-addresses.json")" != "" ]; then
  echo "   · L2EDM already deployed: $(jq -r .edm.l2Edm.address "$RUN_DIR/edma/bridge-addresses.json")"
else
  clean_env
  export L1_STANDARD_BRIDGE="$L1_BRIDGE" EDM_BURN_LEDGER=1
  export L2_EDM_NAME="$EDM_NAME" L2_EDM_SYMBOL="$EDM_SYMBOL"
  export EDMA_L1_DEPLOYER_KEY="$EDMA_DEPLOYER_KEY" BRIDGE_L2_DEPLOYER_KEY="$EDMA_DEPLOYER_KEY"
  case "$($LAUNCH && echo launch || echo "$L1_CHAIN_ID")" in
    launch)
      # The launch: no stand-in. The L1 EDM is the one given (EDMA_L1_EDM_ADDRESS), or the test EDM
      # this step deployed before (recorded, and still on chain), or it is deployed now — with
      # its supply and its ownership leaving the deployer in the same run.
      L1_EDM="${EDMA_L1_EDM_ADDRESS:-$(jq -r '.testEdm.address // empty' "$RUN_DIR/edma/bridge-addresses.json" 2>/dev/null || true)}"
      if [ -n "$L1_EDM" ]; then
        case "$(code_of "$L1_HOST_PORT" "$L1_EDM")" in 0x|"") die "the L1 EDM $L1_EDM (EDMA_L1_EDM_ADDRESS or .run/edma/bridge-addresses.json) has no code on the L1" ;; esac
        echo "   · L1 EDM already there: $L1_EDM"
      else
        run_hh deploy-test-edm script/bridge/deploy-test-edm.js --env "TEST_EDM_OWNER_ADDRESS=$EDMA_L1_SAFE_ADDRESS" --env "TEST_EDM_HOLDER_ADDRESS=$EDMA_TEST_EDM_HOLDER_ADDRESS"
        grep -E "test EDM|supply|ownership|checks passed" "$RUN_DIR/edma/deploy-test-edm.log" | cut -c1-200
        L1_EDM="$(jq -r '.testEdm.address // empty' "$RUN_DIR/edma/bridge-addresses.json")"
        [ -n "$L1_EDM" ] || die "deploy-test-edm.js recorded no test EDM (.run/edma/deploy-test-edm.log)"
      fi
      export L1_EDM_ADDRESS="$L1_EDM"
      run_hh deploy-edm script/bridge/deploy-edm.js
      ;;
    1|11155111|17000|560048)
      # Fork mode: the L1 has a public chain id, so script/bridge refuses a stand-in there even
      # with ALLOW_STANDIN_L1_EDM=1 (as it must on the real Sepolia). The rehearsal deploys the
      # same contract itself (smoke/l1-edm.js) and hands it over as L1_EDM_ADDRESS.
      if [ ! -f "$RUN_DIR/hh/artifacts/src/bridge/test/StandInL1EDM.sol/StandInL1EDM.json" ]; then
        "$HH" --only "src" --out "$RUN_DIR/hh" --artifacts -- compile > "$RUN_DIR/edma/compile.log" 2>&1 || die "compile failed (.run/edma/compile.log)"
      fi
      node_net -- smoke/l1-edm.js
      export L1_EDM_ADDRESS; L1_EDM_ADDRESS="$(jq -r .address "$RUN_DIR/edma/l1-edm.json")"
      run_hh deploy-edm script/bridge/deploy-edm.js
      ;;
    *)
      # Local L1 (7409, not a public network): the normal script deploys the stand-in itself.
      # ALLOW_STANDIN_L1_EDM is not in docker-hardhat.sh's pass-through list: given with --env.
      run_hh deploy-edm script/bridge/deploy-edm.js --env ALLOW_STANDIN_L1_EDM=1
      grep -q "stand-in L1 EDM" "$RUN_DIR/edma/deploy-edm.log" || die "deploy-edm.js did not deploy the stand-in L1 EDM (.run/edma/deploy-edm.log)"
      ;;
  esac
  grep -E "stand-in|checks passed|selector|L2EDM|ledger" "$RUN_DIR/edma/deploy-edm.log" | tail -5 | cut -c1-200
fi
[ "$(jq -r '.edm.l1Edm.address // "null"' "$RUN_DIR/edma/bridge-addresses.json")" != "null" ] || die "no L1 EDM in .run/edma/bridge-addresses.json"
L2_EDM="$(jq -r .edm.l2Edm.address "$RUN_DIR/edma/bridge-addresses.json")"
[ -n "$L2_EDM" ] && [ "$L2_EDM" != "null" ] || die "no L2EDM in .run/edma/bridge-addresses.json"
step_end edma-edm
took "$T" "05b-edma-edm"; T=$(t0)

say "5c. script/Deploy.s.js on edma_testnet (rails on): admin = Safe $SAFE_ADDRESS, EDM = L2EDM $L2_EDM, USDvf $EDSD_TRANSFERS (EDSD_TRANSFERS)"
step_begin edma-deploy
clean_env
export EDMA_L1_MESSENGER="$L1_MESSENGER"
export ADMIN_ADDRESS="$SAFE_ADDRESS"
export ADMIN_DELAY="$ADMIN_DELAY_VALUE"
export TREASURY_ADDRESS="$EDMA_TREASURY_ADDRESS"
export GUARDIAN_ADDRESS="$EDMA_GUARDIAN_ADDRESS"     # the EDMA pause key, not the L1 guardian
export OPERATOR_ADDRESS="$EDMA_OPERATOR_ADDRESS"     # not the deployer (rail)
export REDEEMER_ADDRESS="$EDMA_REDEEMER_ADDRESS"     # not the deployer (rail)
export EDM_ADDRESS="$L2_EDM"
export BURN_MIN_EDM_PER_EDSD="$BURN_MIN_VALUE"
gate_code() { rpc "$L2_HOST_PORT" eth_getCode "[\"$1\",\"latest\"]" | jq -r '.result // "0x"'; }
if [ -f "$RUN_DIR/edma/addresses.json" ] && [ "$(jq -r .chainId "$RUN_DIR/edma/addresses.json")" = "$L2_CHAIN_ID" ] &&
   [ "$(gate_code "$(jq -r .contracts.PoVGate "$RUN_DIR/edma/addresses.json")")" != "0x" ]; then
  echo "   · already deployed on this chain (.run/edma/addresses.json): not deployed again"
else
  run_hh deploy script/Deploy.s.js
fi
step_end edma-deploy
grep -E "^\[|REFUSED|FAILED|✗|Deployment complete|final admin|admin delay|EDM token|L1 mirror|renounce|retire" "$RUN_DIR/edma/deploy.log" | cut -c1-220 | tail -30
jq '{chainId, deployer, admin: .accounts.admin, pendingAdmin: .accounts.pendingAdmin, operator: .accounts.operator, redeemer: .accounts.redeemer,
     guardian: .accounts.guardian, deployerRetires: .config.deployerRetires, adminDelay: .config.adminDelay, edm: .burn.edm,
     edmIsMock: .burn.edmIsMock, mirror: .export.mirror, l1: .export.l1.chainId, closedLoop}' "$RUN_DIR/edma/addresses.json"
[ "$(jq -r '.burn.edm' "$RUN_DIR/edma/addresses.json" | tr A-F a-f)" = "$(echo "$L2_EDM" | tr A-F a-f)" ] || die "BurnReserve's EDM is not L2EDM"
# The deployment must be in the mode asked for (an existing one of an earlier run may not be).
RECORDED_OPEN="$(transfers_open "$RUN_DIR/edma/addresses.json")"
case "$EDSD_TRANSFERS:$RECORDED_OPEN" in
  closed:false|open:true) echo "   ✓ USDvf $EDSD_TRANSFERS as asked (closedLoop.transfersOpen = $RECORDED_OPEN)" ;;
  *) die "EDSD_TRANSFERS=$EDSD_TRANSFERS, but .run/edma/addresses.json records closedLoop.transfersOpen = $RECORDED_OPEN (a deployment of an earlier run in the other mode, or one older than D-30): run with the same EDSD_TRANSFERS, or start from a fresh .run" ;;
esac
took "$T" "05c-edma-deploy"; T=$(t0)

say "5d. L1EDSD on L1 (script/bridge/deploy-l1-edsd.js) — EDSD_TRANSFERS=open only"
step_begin edma-l1edsd
if [ "$EDSD_TRANSFERS" = "closed" ]; then
  # Closed loop (D-30): no L1EDSD. deploy-l1-edsd.js would refuse anyway ("USDvf is closed (D-30):
  # the admin must call openTransfers() first"); step 7 asserts that a bridge-out reverts.
  [ "$(jq -r '.l1Edsd.address // empty' "$RUN_DIR/edma/bridge-addresses.json")" = "" ] \
    || die "USDvf is closed (EDSD_TRANSFERS=closed) but .run/edma/bridge-addresses.json names an L1EDSD of an earlier run"
  echo "   · skipped: USDvf is closed (EDSD_TRANSFERS=closed, decision D-30): no L1EDSD while closed."
  echo "     To open later: the Safe (admin of the EDSD contract) calls openTransfers(), then this step deploys L1EDSD (EDSD_TRANSFERS=open)."
elif [ "$(jq -r '.l1Edsd.address // empty' "$RUN_DIR/edma/bridge-addresses.json")" != "" ]; then
  echo "   · L1EDSD already deployed: $(jq -r .l1Edsd.address "$RUN_DIR/edma/bridge-addresses.json")"
else
  clean_env
  export L1_STANDARD_BRIDGE="$L1_BRIDGE"
  export EDSD_ADDRESS; EDSD_ADDRESS="$(jq -r .contracts.EDSD "$RUN_DIR/edma/addresses.json")"
  export L1_EDSD_NAME="USD Verified (bridged)" L1_EDSD_SYMBOL="USDvf"
  # Rehearsal: no Safe on the local L1, so the L1 owner EOA is the admin (ALLOW_EOA_ADMIN=1);
  # real launch: a Safe on Sepolia and no ALLOW_EOA_ADMIN.
  export ADMIN_ADDRESS="$L1_PROXY_ADMIN_OWNER_ADDRESS" ALLOW_EOA_ADMIN=1 ADMIN_DELAY="$EDMA_ADMIN_DELAY"
  export GUARDIAN_ADDRESS="$EDMA_GUARDIAN_ADDRESS"
  export EDMA_L1_DEPLOYER_KEY="$EDMA_DEPLOYER_KEY" BRIDGE_L2_DEPLOYER_KEY="$EDMA_DEPLOYER_KEY"
  run_hh deploy-l1-edsd script/bridge/deploy-l1-edsd.js
  # The script itself exits non-zero if L1EDSD has no pauser; the admin EOA's acceptance of the
  # hand-over is the only thing left (STILL TO DO), and the rehearsal does not make it.
  grep -E "checks passed|pauser:|default admin:|STILL TO DO" "$RUN_DIR/edma/deploy-l1-edsd.log" | cut -c1-220
fi
step_end edma-l1edsd
jq '{l1Edsd: .l1Edsd.address, l2Edm: .edm.l2Edm.address, ledger: .edm.ledger.address, l1Edm: .edm.l1Edm.address}' "$RUN_DIR/edma/bridge-addresses.json"
took "$T" "05d-edma-l1edsd"
