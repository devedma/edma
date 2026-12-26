#!/bin/bash
# Step 1 — start the L1 stand-in and fund the accounts (the rehearsal's "faucet", H9 of the plan).
#   EDMA_L1_MODE=local (default)  fresh anvil chain, chain id from config/chain.env (7409)
#   EDMA_L1_MODE=fork             anvil fork of Sepolia through EDMA_SEPOLIA_RPC_URL (chain id 11155111)
#   EDMA_L1_MODE=beacon           a real L1: geth + Lighthouse beacon node + validator client
#                                 (compose.beacon.yaml), genesis generated in Docker by
#                                 ethereum-genesis-generator, chain id 7409, forks through
#                                 Osaka/Fulu + BPO2 at genesis; funding = genesis allocation
#   EDMA_L1_MODE=sepolia          the REAL L1 (Sepolia) through the provider proxy of
#                                 testnet/mac-host (service l1); run it as
#                                 testnet/mac-host/bin/launch-step.sh 01. Nothing is funded: a human
#                                 sends Sepolia ETH (H9). EDMA_L1_EXPECT_CHAIN_ID (default 11155111)
#                                 lets the Mac-host stack be rehearsed against the local beacon L1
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
  beacon) export L1_EXTRA_ARGS="" ;;
  sepolia)
    [ -x "$TESTNET_DIR/mac-host/bin/compose.sh" ] || die "mode sepolia needs testnet/mac-host"
    export L1_CHAIN_ID="${EDMA_L1_EXPECT_CHAIN_ID:-11155111}" L1_EXTRA_ARGS="" ;;
  *) die "EDMA_L1_MODE must be local, fork, beacon or sepolia" ;;
esac
# Later scripts must hand Compose the very same values, or it would recreate the L1 container
# (and lose the chain): lib.sh sources this file (written below, once the mode's inputs exist).

export L1_MODE="$MODE"   # compose() adds compose.beacon.yaml in mode "beacon"
mkdir -p "$RUN_DIR/config"
if [ "$MODE" = "beacon" ]; then
  # Funding = the genesis allocation (geth has no anvil_setBalance). Same amounts as fund() below.
  L1D="$RUN_DIR/l1"
  if [ ! -f "$L1D/metadata/genesis.ssz" ]; then
    say "Generate the L1 genesis (EL + CL, ${GENESIS_GENERATOR_IMAGE%%@*})"
    mkdir -p "$L1D"
    premine="{}"
    for pair in L1_DEPLOYER:"${EDMA_DEPLOYER_FUNDING:-100}" BATCHER:1 PROPOSER:"${EDMA_PROPOSER_FUNDING:-3}" CHALLENGER:1 L1_PROXY_ADMIN_OWNER:0.1 \
                SYSTEM_CONFIG_OWNER:0.1 L1_GUARDIAN:0.1 TEST_USER:0.25 RELAYER:0.5 EDMA_DEPLOYER:3 KEEPER:0.5; do
      v="${pair%%:*}_ADDRESS"; wei="$(printf '%s' "${pair##*:}" | awk '{printf "%d", $1*100}')0000000000000000"
      premine="$(jq -c --arg a "${!v}" --arg b "$wei" '. + {($a): {balance: $b}}' <<<"$premine")"
    done
    # minimal preset: 8 slots of 6 s per epoch, 64 validators (the minimum); BPO1/BPO2 at genesis
    # (defaults of the generator = Sepolia's blob parameters); Gloas not scheduled.
    cat > "$L1D/values.env" <<EOT
export PRESET_BASE="minimal"
export CHAIN_ID="$L1_CHAIN_ID"
export NUMBER_OF_VALIDATORS="64"
export GENESIS_DELAY="${EDMA_L1_GENESIS_DELAY:-20}"
export EL_PREMINE_COUNT="0"
export EL_PREMINE_ADDRS='$premine'
export GLOAS_FORK_EPOCH="${EDMA_L1_GLOAS_EPOCH:-18446744073709551615}"
EOT
    docker run --rm -e GENESIS_TIMESTAMP="$(date +%s)" -v "$L1D":/data -v "$L1D/values.env":/config/values.env:ro \
      "$GENESIS_GENERATOR_IMAGE" all > "$L1D/genesis.log" 2>&1 || { tail -20 "$L1D/genesis.log" >&2; die "genesis generation failed (.run/l1/genesis.log)"; }
    # Throw-away validator keystores from the generator's mnemonic (insecure KDF: local only).
    docker run --rm -v "$L1D":/data --entrypoint sh "$GENESIS_GENERATOR_IMAGE" -c \
      'eth2-val-tools keystores --insecure --prysm-pass throwaway --out-loc /data/validator_keys --source-min 0 --source-max 64 --source-mnemonic "$(yq -r ".[0].mnemonic" /data/metadata/mnemonics.yaml)"' \
      > "$L1D/keystores.log" 2>&1 || die "validator keystores failed (.run/l1/keystores.log)"
    # op-node's --rollup.l1-chain-config: the generated chain config minus the one key op-node rejects.
    jq '.config | del(.terminalTotalDifficultyPassed)' "$L1D/metadata/genesis.json" > "$L1D/l1-chain-config.json"
  fi
  echo "   genesis $(jq -r '.timestamp' "$L1D/metadata/genesis.json" | xargs printf '%d'); forks: $(jq -c '.config | with_entries(select(.key|test("Time$"))) ' "$L1D/metadata/genesis.json")"
  echo "   blob schedule: $(jq -c '.config.blobSchedule' "$L1D/metadata/genesis.json")"
  echo "   CL: $(grep -E '^(PRESET_BASE|SLOT_DURATION_MS|FULU_FORK_EPOCH|GLOAS_FORK_EPOCH|MIN_EPOCHS_FOR_DATA_COLUMN_SIDECARS_REQUESTS):' "$L1D/metadata/config.yaml" | tr '\n' ' ')"
fi
{ echo "L1_MODE=$MODE"; echo "L1_CHAIN_ID=$L1_CHAIN_ID"; echo "L1_EXTRA_ARGS=\"$L1_EXTRA_ARGS\""; } > "$RUN_DIR/l1.env"
if [ "$MODE" = "beacon" ]; then
  # The batcher's data availability for the whole run (compose.beacon.yaml, BATCHER_DA_TYPE):
  # EDMA_BATCHER_DA=blobs (default) | calldata (the launch setting, README 8.2) | auto. Recorded
  # here so every later Compose call starts the batcher the same way; 04-up.sh checks the batches
  # accordingly (smoke/blob-check.js --quick). scripts/blob-measure.sh overrides it per window.
  case "${EDMA_BATCHER_DA:-blobs}" in blobs|calldata|auto) ;; *) die "EDMA_BATCHER_DA must be blobs, calldata or auto" ;; esac
  echo "BATCHER_DA_TYPE=${EDMA_BATCHER_DA:-blobs}" >> "$RUN_DIR/l1.env"
fi

say "Start the L1 (mode $MODE, chain $L1_CHAIN_ID) on 127.0.0.1:$L1_HOST_PORT"
if [ "$MODE" = "beacon" ]; then compose up -d l1 l1-bn l1-vc; else compose up -d l1; fi
for i in $(seq 1 60); do
  id="$(rpc "$L1_HOST_PORT" eth_chainId | jq -r '.result // empty' 2>/dev/null || true)"
  [ -n "$id" ] && break; sleep 1
done
[ -n "${id:-}" ] || die "the L1 does not answer on port $L1_HOST_PORT"
[ "$((id))" = "$L1_CHAIN_ID" ] || die "L1 reports chain $((id)), expected $L1_CHAIN_ID"
echo "   L1 chain id $((id)), block $(( $(rpc "$L1_HOST_PORT" eth_blockNumber | jq -r .result) ))"

if [ "$MODE" = "sepolia" ]; then
  # The real L1: nothing to fund here (H9 is a human's). Show the balances, read-only.
  say "Balances on L1 (read through the proxy; a human funds them, H9)"
  for r in L1_DEPLOYER BATCHER PROPOSER RELAYER EDMA_DEPLOYER KEEPER; do
    v="${r}_ADDRESS"; [ -n "${!v:-}" ] || continue
    b="$(rpc "$L1_HOST_PORT" eth_getBalance "[\"${!v}\",\"latest\"]" | jq -r .result)"
    printf '   %-22s %s  %s ETH\n' "$r" "${!v}" "$(jq -rn --arg h "$b" '$h | ltrimstr("0x") | ascii_downcase | explode | reduce .[] as $c (0; . * 16 + (if $c >= 97 then $c - 87 else $c - 48 end)) / 1e18')"
  done
  took "$T" "01-l1-up"
  exit 0
fi
if [ "$MODE" = "beacon" ]; then
  # The beacon node must import blocks before the chain is usable: wait for a few L1 blocks.
  for i in $(seq 1 120); do
    n=$(( $(rpc "$L1_HOST_PORT" eth_blockNumber | jq -r '.result // "0x0"') )); [ "$n" -ge 2 ] && break; sleep 2
  done
  [ "$n" -ge 2 ] || { docker logs --tail 15 edma-rehearsal-l1-bn 2>&1 | cut -c1-240 >&2; die "the beacon L1 produces no blocks"; }
  echo "   L1 block $n; beacon head slot $(curl -s -m 10 "http://127.0.0.1:$L1_BEACON_HOST_PORT/eth/v1/beacon/headers/head" | jq -r '.data.header.message.slot')"
  # Gloas/Amsterdam scheduled (EDMA_L1_GLOAS_EPOCH): wait until the L1 head is past the fork.
  # A transaction whose gas was estimated before the fork and mined in the fork block runs out of
  # gas (EIP-8037 reprices creation 7.7 x): seen on 2 Dec 2026, bootstrap superchain's 2nd tx,
  # "contract creation code storage out of gas" in block 8 = the first Amsterdam block.
  ams="$(jq -r '.config.amsterdamTime // empty' "$RUN_DIR/l1/metadata/genesis.json")"
  if [ -n "$ams" ]; then
    for i in $(seq 1 120); do
      ts=$(( $(rpc "$L1_HOST_PORT" eth_getBlockByNumber '["latest",false]' | jq -r '.result.timestamp // "0x0"') ))
      [ "$ts" -gt "$ams" ] && break; sleep 3
    done
    [ "$ts" -gt "$ams" ] || die "the L1 did not reach Amsterdam (amsterdamTime $ams)"
    echo "   Amsterdam active: head $(l1_block), timestamp $ts > amsterdamTime $ams; slotNumber $(rpc "$L1_HOST_PORT" eth_getBlockByNumber '["latest",false]' | jq -r '.result.slotNumber // "missing"')"
    echo "L1_AMSTERDAM_TIME=$ams" >> "$RUN_DIR/l1.env"
  fi
  say "Funding: genesis allocation (the faucet of this mode)"
  for r in L1_DEPLOYER BATCHER PROPOSER CHALLENGER L1_PROXY_ADMIN_OWNER SYSTEM_CONFIG_OWNER L1_GUARDIAN TEST_USER RELAYER EDMA_DEPLOYER KEEPER; do
    v="${r}_ADDRESS"; b="$(rpc "$L1_HOST_PORT" eth_getBalance "[\"${!v}\",\"latest\"]" | jq -r .result)"
    printf '   %-22s %s  %s ETH\n' "$r" "${!v}" "$(jq -rn --arg h "$b" '$h | ltrimstr("0x") | ascii_downcase | explode | reduce .[] as $c (0; . * 16 + (if $c >= 97 then $c - 87 else $c - 48 end)) / 1e18')"
  done
  took "$T" "01-l1-up"
  exit 0
fi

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
# H9 gives the proposer 0.5 ETH. Here it bids a 25-50 gwei tip (the fee oracle learnt it from
# op-deployer's bids) on a 1.07 M-gas game every ~60 s, ≈ 0.027 ETH a game: 0.5 ETH lasts about 18
# games, and a full run makes 40-50. Once it is short, geth caps the estimate by the balance, the
# game's clone runs out of gas and every proposal fails with "execution reverted, reason:
# 0x30116425" (Solady LibClone DeploymentFailed()); no new game covers the exports and the relay
# waits for ever (closed-mode run of 2 Dec 2026: stuck after 18 games). EDMA_PROPOSER_FUNDING=0.50 reproduces it.
fund PROPOSER "${EDMA_PROPOSER_FUNDING:-3.00}"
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
