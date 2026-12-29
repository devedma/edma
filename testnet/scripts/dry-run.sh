#!/bin/bash
# Launch — run a launch script against anvil FORKS of the live L1 and L2, before it is run for real:
#   dry-run.sh <script of this directory> [arguments]
# The script and its code are the ones of the real run; what differs is where they point:
#   · two forks (containers <project>-dry-l1 / -dry-l2, this machine only, removed at the end);
#   · a run directory of its own (RUN_DIR/dry-run/<time>), filled with the state recorded so far;
#   · a throw-away deployer key made here, with the L1 and L2 balances the real deployer has now —
#     so a missing balance shows here. Its address replaces EDMA_DEPLOYER_ADDRESS in a copy of
#     roles.env; the contracts therefore get other addresses than on the real run.
# Success is recorded with a fingerprint of the code, addresses and settings (lib.sh:
# require_dry_run); the real run refuses without it. Reads the live chains, sends them nothing.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
launch_mode || die "dry-run.sh is for the launch (mode sepolia, no keys.env)"
script="${1:?usage: dry-run.sh <script> [arguments]}"; shift
[ -f "$TESTNET_DIR/scripts/$script" ] || die "no script $script"
D="$RUN_DIR/dry-run/$(date -u +%Y%m%dT%H%M%SZ)-${script%.sh}"
mkdir -p "$D/config" "$D/edma" "$D/roles"; chmod 700 "$D" "$D/roles"
cp "$RUN_DIR/l1.env" "$D/"; cp "$RUN_DIR/config/l1.json" "$RUN_DIR/config/rollup.json" "$D/config/"
cp "$RUN_DIR"/edma/*.json "$D/edma/" 2>/dev/null || true
if [ -f "$D/edma/deposit.json" ] && [ "$(jq -r .arrived "$D/edma/deposit.json")" != true ]; then die "an L1→L2 deposit is on its way: finish that step first (--send)"; fi

L1_PORT="${EDMA_DRY_L1_PORT:-28745}"; L2_PORT="${EDMA_DRY_L2_PORT:-29745}"
cleanup() { docker rm -f "$PROJECT-dry-l1" "$PROJECT-dry-l2" >/dev/null 2>&1 || true; }
trap cleanup EXIT
fork() { # <l1|l2> <url to fork> <host port>
  docker run -d --name "$PROJECT-dry-$1" --network "$NETWORK" --memory "${EDMA_DRY_MEM:-512m}" -p "127.0.0.1:$3:8545" \
    --entrypoint anvil "$FOUNDRY_IMAGE" --host 0.0.0.0 --port 8545 --fork-url "$2" --accounts 1 --quiet >/dev/null
  local i; for i in $(seq 1 60); do
    if rpc "$3" eth_chainId 2>/dev/null | jq -e .result >/dev/null 2>&1; then return 0; fi; sleep 1
  done
  docker logs --tail 5 "$PROJECT-dry-$1" >&2; die "the fork of the $1 did not start"
}
say "Dry run of $script on forks of L1 ($L1_CHAIN_ID) and L2 ($L2_CHAIN_ID)"
cleanup
fork l1 "$L1_RPC_IN" "$L1_PORT"; fork l2 "$L2_RPC_IN" "$L2_PORT"

export DEPLOYER_PRIVATE_KEY; DEPLOYER_PRIVATE_KEY="0x$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')"
me="$(key_address)"
for side in "$L1_HOST_PORT $L1_PORT" "$L2_HOST_PORT $L2_PORT"; do
  live="${side% *}"; dry="${side#* }"
  bal="$(rpc "$live" eth_getBalance "[\"$EDMA_DEPLOYER_ADDRESS\",\"latest\"]" | jq -r .result)"
  rpc "$dry" anvil_setBalance "[\"$me\",\"$bal\"]" | jq -e '.error == null' >/dev/null || die "the fork does not take a balance"
done
sed -E "s/^EDMA_DEPLOYER_ADDRESS=.*/EDMA_DEPLOYER_ADDRESS=$me/" "$SECRETS_DIR/roles.env" > "$D/roles/roles.env"

rc=0
EDMA_DRY_RUN=1 EDMA_RUN_DIR="$D" EDMA_SECRETS_DIR="$D/roles" EDMA_L1_RPC_IN="http://$PROJECT-dry-l1:8545" EDMA_L2_RPC_IN="http://$PROJECT-dry-l2:8545" \
  L1_HOST_PORT="$L1_PORT" L2_HOST_PORT="$L2_PORT" bash "$TESTNET_DIR/scripts/$script" "$@" || rc=$?
[ "$rc" -eq 0 ] || die "the dry run of $script FAILED (its files: $D); nothing was sent"
mkdir -p "$RUN_DIR/edma"
launch_fingerprint > "$RUN_DIR/edma/dry-run-$script.ok"
say "Dry run of $script passed. Nothing was sent to the live chains."
