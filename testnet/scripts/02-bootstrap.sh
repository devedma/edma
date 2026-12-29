#!/bin/bash
# Step 2 — deploy EDMA's OWN shared L1 contracts (decision D3 = a): SuperchainConfig + ProxyAdmin,
# then the implementations and the OPCM. Idempotent: contracts are CREATE2-deployed, a second run
# after a failure continues where the first one stopped (seen here: see README, "Findings").
#
# Rehearsal only: the four REHEARSAL_* clocks of config/chain.env shorten the withdrawal path.
# Real launch: run with EDMA_STANDARD_CLOCKS=1 — no clock flags are passed and op-deployer's
# standard values apply (proof maturity 7 d, game clock 3.5 d, finality delay 3.5 d).
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
if launch_mode; then
  [ ! -e "$RUN_DIR/config/rollup.json" ] && ! chain_recorded || die "this chain is deployed already (config/rollup.json or deployer/state.json in $RUN_DIR). Step 02 would make other shared contracts under it; nothing was sent"
  fresh_volumes 02
  [ -n "${EDMA_STANDARD_CLOCKS:-}" ] || die "EDMA_STANDARD_CLOCKS is not set: run this step with testnet/mac-host/bin/launch-step.sh"
  launch_check; service_keys_check
fi
load_deployer_key
T=$(t0)

say "bootstrap superchain (owner $L1_PROXY_ADMIN_OWNER_ADDRESS, guardian $L1_GUARDIAN_ADDRESS)"
step_begin bootstrap-superchain
deployer -e DEPLOYER_PRIVATE_KEY -- bootstrap superchain \
  --l1-rpc-url "$L1_RPC_IN" --artifacts-locator embedded \
  --superchain-proxy-admin-owner "$L1_PROXY_ADMIN_OWNER_ADDRESS" --guardian "$L1_GUARDIAN_ADDRESS" \
  --no-verify --outfile /work/superchain.json > "$RUN_DIR/bootstrap-superchain.log" 2>&1 \
  || { tail -5 "$RUN_DIR/bootstrap-superchain.log" >&2; die "bootstrap superchain failed (log: .run/bootstrap-superchain.log)"; }
step_end bootstrap-superchain
jq . "$RUN_DIR/superchain.json"
took "$T" "02a-bootstrap-superchain"; T=$(t0)

CLOCKS=()
if [ "${EDMA_STANDARD_CLOCKS:-0}" != "1" ]; then
  CLOCKS=(--proof-maturity-delay-seconds "$REHEARSAL_PROOF_MATURITY_DELAY_SECONDS"
          --dispute-game-finality-delay-seconds "$REHEARSAL_DISPUTE_GAME_FINALITY_DELAY_SECONDS"
          --dispute-max-clock-duration "$REHEARSAL_DISPUTE_MAX_CLOCK_DURATION"
          --dispute-clock-extension "$REHEARSAL_DISPUTE_CLOCK_EXTENSION"
          --withdrawal-delay-seconds "$REHEARSAL_WITHDRAWAL_DELAY_SECONDS")
  echo "   REHEARSAL clocks: ${CLOCKS[*]}"
fi

say "bootstrap implementations (OPCM)"
step_begin bootstrap-implementations
deployer -e DEPLOYER_PRIVATE_KEY -- bootstrap implementations \
  --l1-rpc-url "$L1_RPC_IN" --artifacts-locator embedded \
  --superchain-config-proxy "$(jq -r .superchainConfigProxyAddress "$RUN_DIR/superchain.json")" \
  --superchain-proxy-admin "$(jq -r .proxyAdminAddress "$RUN_DIR/superchain.json")" \
  --l1-proxy-admin-owner "$L1_PROXY_ADMIN_OWNER_ADDRESS" --challenger "$CHALLENGER_ADDRESS" \
  ${CLOCKS[@]+"${CLOCKS[@]}"} \
  --no-verify --outfile /work/implementations.json > "$RUN_DIR/bootstrap-implementations.log" 2>&1 \
  || { grep -E "lvl=error|Application failed" "$RUN_DIR/bootstrap-implementations.log" | tail -3 >&2
       die "bootstrap implementations failed (log: .run/bootstrap-implementations.log); it can be run again"; }
step_end bootstrap-implementations
echo "   OPCM (opcmV2Address): $(jq -r .opcmV2Address "$RUN_DIR/implementations.json")"
# The clocks are immutables of the implementations: read them back before anything uses them.
if [ "${EDMA_STANDARD_CLOCKS:-0}" = "1" ]; then
  clock() { cast_net call --rpc-url "$L1_RPC_IN" "$(jq -r ".$1" "$RUN_DIR/implementations.json")" "$2()(uint256)" | awk '{print $1}'; }
  maturity="$(clock optimismPortalImplAddress proofMaturityDelaySeconds)"; finality="$(clock anchorStateRegistryImplAddress disputeGameFinalityDelaySeconds)"
  [ "$maturity" = 604800 ] && [ "$finality" = 302400 ] || die "standard clocks were asked for, but the implementations have proof maturity ${maturity:-?} s and finality delay ${finality:-?} s: do not run step 03"
  echo "   ✓ standard clocks on L1: proof maturity 7 days, finality delay 3.5 days"
fi
took "$T" "02b-bootstrap-implementations"
