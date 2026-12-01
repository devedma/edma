#!/bin/bash
# Step 1 — start the L1 stand-in and fund the accounts (the rehearsal's "faucet", H9 of the plan).
#   EDMA_L1_MODE=local (default)  fresh anvil chain, chain id from config/chain.env (7409)
#   EDMA_L1_MODE=fork             anvil fork of Sepolia through EDMA_SEPOLIA_RPC_URL (chain id 11155111)
# Real launch: there is no step 1. The L1 is Sepolia; a human funds the accounts (H9).
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
[ -f "$SECRETS_DIR/roles.env" ] || die "run scripts/00-keys.sh first"
MODE="${EDMA_L1_MODE:-local}"
T=$(t0)
case "$MODE" in
  local) export L1_EXTRA_ARGS="" ;;
  fork)
    : "${EDMA_SEPOLIA_RPC_URL:=https://ethereum-sepolia-rpc.publicnode.com}"
    export L1_CHAIN_ID=11155111
    export L1_EXTRA_ARGS="--fork-url $EDMA_SEPOLIA_RPC_URL" ;;
  *) die "EDMA_L1_MODE must be local or fork" ;;
esac
# Later scripts must hand Compose the very same values, or it would recreate the L1 container
# (and lose the chain): lib.sh sources this file.
{ echo "L1_MODE=$MODE"; echo "L1_CHAIN_ID=$L1_CHAIN_ID"; echo "L1_EXTRA_ARGS=\"$L1_EXTRA_ARGS\""; } > "$RUN_DIR/l1.env"

say "Start the L1 stand-in (mode $MODE, chain $L1_CHAIN_ID) on 127.0.0.1:$L1_HOST_PORT"
mkdir -p "$RUN_DIR/config"
compose up -d l1
for i in $(seq 1 60); do
  id="$(rpc "$L1_HOST_PORT" eth_chainId | jq -r '.result // empty' 2>/dev/null || true)"
  [ -n "$id" ] && break; sleep 1
done
[ -n "${id:-}" ] || die "the L1 does not answer on port $L1_HOST_PORT"
[ "$((id))" = "$L1_CHAIN_ID" ] || die "L1 reports chain $((id)), expected $L1_CHAIN_ID"
echo "   L1 chain id $((id)), block $(( $(rpc "$L1_HOST_PORT" eth_blockNumber | jq -r .result) ))"

say "Fund the accounts (amounts of H9 in the migration plan; anvil_setBalance stands for the faucet)"
fund() { # name, ETH (decimal, at most 2 places)
  local addr_var="${1}_ADDRESS"; local addr="${!addr_var}"
  local wei; wei="$(printf '%s' "$2" | awk '{printf "%d", $1*100}')0000000000000000"
  local hex; hex="$(echo "obase=16; $wei" | bc)"
  rpc "$L1_HOST_PORT" anvil_setBalance "[\"$addr\",\"0x$hex\"]" | jq -e '.error == null' >/dev/null || die "funding $1 failed"
  printf '   %-22s %s  %s ETH\n' "$1" "$addr" "$2"
}
# H9 gives the deployer 2.0 ETH. On anvil that is NOT enough: op-deployer v0.9.0 bids a priority
# fee of 25-50 gwei here (anvil's eth_maxPriorityFeePerGas feeds on the previous blocks' tips and
# op-deployer's transaction manager bids above the suggestion), and the first run stopped with
# 2 ETH spent after 19 transactions (14 of the 29 of `bootstrap implementations`). Gas UNITS are what the rehearsal measures (README,
# "L1 gas"); EDMA_DEPLOYER_FUNDING=2.00 reproduces the shortfall.
fund L1_DEPLOYER "${EDMA_DEPLOYER_FUNDING:-100.00}"
fund BATCHER 1.00
fund PROPOSER 0.50
fund CHALLENGER 1.00
fund L1_PROXY_ADMIN_OWNER 0.10
fund SYSTEM_CONFIG_OWNER 0.10
fund L1_GUARDIAN 0.10
fund TEST_USER 0.25
fund RELAYER 0.50
# Not in H9: the EDMA deployer needs L1 ETH for PoVMirror and to deposit its own L2 gas money.
fund EDMA_DEPLOYER 3.00
# The revocation keeper pays prove + finalize of every status message and burn report (H17).
fund KEEPER 0.50
took "$T" "01-l1-up"
