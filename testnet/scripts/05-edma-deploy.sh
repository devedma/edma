#!/bin/bash
# Step 5 — the EDMA layer on chain 7410 with the REAL deploy scripts and their public-network rails ON.
# LAUNCH (lib.sh: launch_mode; run it as testnet/mac-host/bin/launch-step.sh 05, first without and
# then with --send): the same steps with the owner's inputs. The deployer key is typed; a) only checks
# the owner's Safe given in roles.env (made before by scripts/launch-safe.sh); b) the L1 EDM is the
# TEST EDM of the public testnet, owned by the owner's L1 Safe; the admin delay is
# EDMA_LAUNCH_ADMIN_DELAY. It refuses to send without a successful dry run of the same inputs.
# The rehearsal:
#   a) smoke/prepare-l2.js: deposit gas money, build the admin Safe (2-of-3) on L2, fund the L2 roles
#   b) script/bridge/deploy-edm.js: L1EDMBurnLedger on L1 and L2EDM on L2 — BEFORE the main
#      deployment, because BurnReserve takes its EDM in the constructor. The L1 EDM is a stand-in
#      (launch: the test EDM, no stand-in at all):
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
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
[ -f "$RUN_DIR/config/l1.json" ] || die "run steps 03 and 04 first"
T=$(t0)
mkdir -p "$RUN_DIR/edma"
HH="$REPO_DIR/scripts/docker-hardhat.sh"
if launch_mode; then require_dry_run 05-edma-deploy.sh; launch_check; fi
load_deployer_key EDMA_DEPLOYER
L1_BRIDGE="$(jq -r .L1StandardBridgeProxy "$RUN_DIR/config/l1.json")"
L1_MESSENGER="$(jq -r .L1CrossDomainMessengerProxy "$RUN_DIR/config/l1.json")"

# Every variable is handed to docker by NAME (docker -e NAME): values, keys included, stay out of argv.
# Each hardhat run starts from a clean slate of the variables the scripts read.
clean_env() {
  unset ADMIN_ADDRESS ADMIN_DELAY ALLOW_EOA_ADMIN TREASURY_ADDRESS GUARDIAN_ADDRESS OPERATOR_ADDRESS REDEEMER_ADDRESS \
    ALLOW_EXPORTER_WITHOUT_MIRROR APP_OWNER_ADDRESS EDM_ADDRESS BURN_MIN_EDM_PER_EDSD EDMA_DEMO_ATTESTORS \
    EDMA_L1_DEPLOYER_KEY EDMA_L2_MESSENGER EDMA_L1_MESSENGER L1_STANDARD_BRIDGE L2_STANDARD_BRIDGE EDSD_ADDRESS \
    L1_EDSD_NAME L1_EDSD_SYMBOL L1_EDM_ADDRESS L2_EDM_NAME L2_EDM_SYMBOL EDM_BURN_LEDGER BRIDGE_L2_DEPLOYER_KEY \
    BRIDGE_DEV_INDEX L1_EDSD_ADMIN_ADDRESS L1_EDSD_GUARDIAN_ADDRESS L1_EDSD_ADMIN_DELAY ALLOW_STANDIN_L1_EDM || true
  # Launch: nothing left over in the owner's shell reaches the contracts either; the defaults of
  # script/lib/deploy.js apply (redemption fee 0, decision D-37).
  if launch_mode; then
    unset EDSD_REDEMPTION_FEE_BPS BURN_MAX_BUYBACK_EDSD BURN_BUYBACK_WINDOW_SECONDS BURN_PERIOD_CAP_EDSD BURN_PERIOD_SECONDS \
      ENERGY_REGISTRIES ENERGY_PROGRAMMES || true
  fi
  export EDMA_TESTNET_RPC_URL="$L2_RPC_IN" EDMA_L1_RPC_URL="$L1_RPC_IN"
  export EDMA_TESTNET_DEPLOYER_KEY; EDMA_TESTNET_DEPLOYER_KEY="$DEPLOYER_PRIVATE_KEY"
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

say "5a. L2 prerequisites: deposit, Safe, L2 gas money for the roles"
step_begin edma-prereq
if launch_mode; then node_net -e EDMA_LAUNCH_SAFE_THRESHOLD -- smoke/check-safe.js; else node_net -- smoke/prepare-l2.js; fi
step_end edma-prereq
took "$T" "05a-edma-prereq"; T=$(t0)
SAFE_ADDRESS="$(jq -r .safe "$RUN_DIR/edma/prereq.json")"

# has_code <port> <address>: true or false as the chain says. No answer is not "no code": it stops.
has_code() {
  local code; code="$(rpc "$1" eth_getCode "[\"$2\",\"latest\"]" | jq -er '.result | select(type == "string" and startswith("0x"))')" \
    || die "the chain on port $1 does not say whether $2 has code: nothing more was sent; run this step again"
  [ "$code" != "0x" ]
}
# A recorded contract without code: another chain, or lost state. The launch never deploys over it.
gone() { if launch_mode; then die "$1 is recorded in $RUN_DIR/edma but has no code on the chain: nothing was sent. Is this the run directory of this chain (README, \"Restore\")?"; fi; }
recorded() { jq -r "$1 // empty" "$RUN_DIR/edma/$2" 2>/dev/null || true; }
# The L1 EDM is deployed here, not by script/bridge: the launch's test EDM, or the stand-in on a
# public chain id (fork mode), which script/bridge refuses there.
own_l1_edm() { # <contract of src/bridge/test>: only that file is compiled (seconds, not minutes)
  "$HH" --only "src/bridge/test/$1.sol" --out "$RUN_DIR/hh" --artifacts -- compile > "$RUN_DIR/edma/compile.log" 2>&1 || die "compile failed (.run/edma/compile.log)"
  node_net -- smoke/l1-edm.js
  export L1_EDM_ADDRESS; L1_EDM_ADDRESS="$(jq -r .address "$RUN_DIR/edma/l1-edm.json")"
}
say "5b. EDM: the L1 EDM, then L2EDM + L1EDMBurnLedger (script/bridge/deploy-edm.js)"
step_begin edma-edm
L2_EDM="$(recorded .edm.l2Edm.address bridge-addresses.json)"; LEDGER="$(recorded .edm.ledger.address bridge-addresses.json)"
have_edm=0
if [ -n "$L2_EDM" ] && [ -n "$LEDGER" ]; then
  if ! has_code "$L2_HOST_PORT" "$L2_EDM"; then gone "L2EDM $L2_EDM"; elif ! has_code "$L1_HOST_PORT" "$LEDGER"; then gone "the burn ledger $LEDGER"; else have_edm=1; fi
fi
# BurnReserve keeps the EDM of its constructor: a second pair would never be the one in use.
USED_EDM="$(recorded .burn.edm addresses.json)"
if launch_mode && [ -n "$USED_EDM" ] && [ "$have_edm" = 0 ]; then
  die "the EDMA contracts are deployed with L2EDM $USED_EDM, but $RUN_DIR/edma/bridge-addresses.json does not name it: restore that file from the backup; nothing was sent"
fi
if [ "$have_edm" = 1 ]; then
  echo "   · L2EDM already deployed: $L2_EDM"
else
  clean_env
  export L1_STANDARD_BRIDGE="$L1_BRIDGE" EDM_BURN_LEDGER=1
  export L2_EDM_NAME="EDMA (testnet rehearsal)" L2_EDM_SYMBOL="EDM"
  if launch_mode; then export L2_EDM_NAME="${EDMA_LAUNCH_L2_EDM_NAME:?}" L2_EDM_SYMBOL="${EDMA_LAUNCH_L2_EDM_SYMBOL:?}"; fi
  export EDMA_L1_DEPLOYER_KEY="$DEPLOYER_PRIVATE_KEY" BRIDGE_L2_DEPLOYER_KEY="$DEPLOYER_PRIVATE_KEY"
  case "$(launch_mode && echo launch || echo "$L1_CHAIN_ID")" in
    launch) own_l1_edm SepoliaTestEDM; run_hh deploy-edm script/bridge/deploy-edm.js ;;
    1|11155111|17000|560048)
      # Fork mode: the L1 has a public chain id, so script/bridge refuses a stand-in there even
      # with ALLOW_STANDIN_L1_EDM=1 (as it must on the real Sepolia). The rehearsal deploys the
      # same contract itself (smoke/l1-edm.js) and hands it over as L1_EDM_ADDRESS.
      own_l1_edm StandInL1EDM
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
export ADMIN_DELAY="$EDMA_ADMIN_DELAY"
export TREASURY_ADDRESS="$EDMA_TREASURY_ADDRESS"
export GUARDIAN_ADDRESS="$EDMA_GUARDIAN_ADDRESS"     # the EDMA pause key, not the L1 guardian
export OPERATOR_ADDRESS="$EDMA_OPERATOR_ADDRESS"     # not the deployer (rail)
export REDEEMER_ADDRESS="$EDMA_REDEEMER_ADDRESS"     # not the deployer (rail)
export EDM_ADDRESS="$L2_EDM"
export BURN_MIN_EDM_PER_EDSD="$EDMA_BURN_MIN_EDM_PER_EDSD"
GATE=""; if [ "$(recorded .chainId addresses.json)" = "$L2_CHAIN_ID" ]; then GATE="$(recorded .contracts.PoVGate addresses.json)"; fi
if [ -n "$GATE" ] && ! has_code "$L2_HOST_PORT" "$GATE"; then gone "PoVGate $GATE"; GATE=""; fi
if [ -n "$GATE" ]; then
  echo "   · already deployed on this chain (.run/edma/addresses.json): not deployed again"
else
  run_hh deploy script/Deploy.s.js --artifacts   # the ABIs explain the calls on the signing sheet (smoke/safe-sheet.js)
  grep -E "^\[|REFUSED|FAILED|✗|Deployment complete|final admin|admin delay|EDM token|L1 mirror|renounce|retire" "$RUN_DIR/edma/deploy.log" | cut -c1-220 | tail -30
fi
step_end edma-deploy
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
  export EDMA_L1_DEPLOYER_KEY="$DEPLOYER_PRIVATE_KEY" BRIDGE_L2_DEPLOYER_KEY="$DEPLOYER_PRIVATE_KEY"
  run_hh deploy-l1-edsd script/bridge/deploy-l1-edsd.js
  # The script itself exits non-zero if L1EDSD has no pauser; the admin EOA's acceptance of the
  # hand-over is the only thing left (STILL TO DO), and the rehearsal does not make it.
  grep -E "checks passed|pauser:|default admin:|STILL TO DO" "$RUN_DIR/edma/deploy-l1-edsd.log" | cut -c1-220
fi
step_end edma-l1edsd
jq '{l1Edsd: .l1Edsd.address, l2Edm: .edm.l2Edm.address, ledger: .edm.ledger.address, l1Edm: .edm.l1Edm.address}' "$RUN_DIR/edma/bridge-addresses.json"
took "$T" "05d-edma-l1edsd"
