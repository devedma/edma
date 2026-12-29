#!/bin/bash
# Step 3 — render the intent, `op-deployer apply` (deploys the chain's L1 contracts through the
# OPCM and builds the L2 genesis), then write genesis.json, rollup.json and the L1 addresses.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
[ -f "$RUN_DIR/implementations.json" ] || die "run scripts/02-bootstrap.sh first"
if launch_mode; then launch_check; service_keys_check; fi
load_deployer_key
T=$(t0)
WORK="$RUN_DIR/deployer"; mkdir -p "$WORK" "$RUN_DIR/config"

# Asked again here: two terminals can have waited at the key prompt.
[ -z "$(op_deployer_containers)" ] || die "op-deployer is already working for this project (docker ps --filter label=edma.op-deployer); nothing was sent"
if ! chain_recorded; then
  [ ! -e "$RUN_DIR/config/rollup.json" ] || die "config/rollup.json exists, but deployer/state.json is missing, unreadable or names no chain: going on would deploy ANOTHER chain over these records. Put run/deployer/state.json of the latest backup (mac-host/bin/backup.sh) back into $WORK; nothing was sent"
  # An apply cut off after its transaction was mined, but before op-deployer wrote it down, can never
  # be repeated: the contracts exist already at the addresses its salt gives, and every new try
  # reverts (seen on the local L1, 29 Dec 2026). So a state that names no chain is set aside, and a
  # new one with a new salt deploys a second, complete set; the first is used by nobody. Cost: the
  # transaction once more (55.0 M gas with Sepolia's gas schedule, testnet README 8.0). A state that names
  # the chain stays: apply finishes it without a transaction.
  if [ -f "$WORK/state.json" ] && [ -f "$RUN_DIR/apply.log" ]; then
    old="state.unfinished-$(date -u +%Y%m%dT%H%M%SZ).json"
    mv "$WORK/state.json" "$WORK/$old"
    echo "   ! an earlier apply did not finish: its state is kept as deployer/$old, a new one is made"
  fi
fi
if [ ! -f "$WORK/state.json" ]; then
  say "op-deployer init (state file)"
  # `init --intent-type standard-overrides` refuses an L1 it has no standard OPCM for
  # ("unsupported chainID"), so the state file comes from a `custom` init and the intent from
  # our own template (the fields are the ones init writes for standard-overrides on Sepolia).
  docker run --rm -v "$RUN_DIR":/work --entrypoint op-deployer "$OP_DEPLOYER_IMAGE" init \
    --l1-chain-id "$L1_CHAIN_ID" --l2-chain-ids "$L2_CHAIN_ID" --workdir /work/deployer --intent-type custom | tail -1
fi
say "Render the intent (roles from $SECRETS_DIR/roles.env)"
bash "$TESTNET_DIR/scripts/render-intent.sh" "$SECRETS_DIR/roles.env" \
  "$(jq -r .opcmV2Address "$RUN_DIR/implementations.json")" "$L1_CHAIN_ID" > "$WORK/intent.toml"
grep -E "^(configType|l1ChainID|opcmAddress)|id =|gasLimit|Owner|Signer|batcher|proposer|challenger" "$WORK/intent.toml" | sed 's/^/   /'

say "op-deployer apply"
step_begin apply
deployer -e DEPLOYER_PRIVATE_KEY -- apply --workdir /work/deployer --l1-rpc-url "$L1_RPC_IN" --no-verify \
  > "$RUN_DIR/apply.log" 2>&1 \
  || { grep -E "lvl=error|Application failed" "$RUN_DIR/apply.log" | tail -3 >&2; die "apply failed (log: .run/apply.log)"; }
step_end apply

say "inspect: genesis.json, rollup.json, L1 addresses"
for k in genesis rollup l1 deploy-config; do
  docker run --rm -v "$RUN_DIR":/work --entrypoint op-deployer "$OP_DEPLOYER_IMAGE" \
    inspect "$k" --workdir /work/deployer "$L2_CHAIN_ID" > "$RUN_DIR/config/$k.json"
done
# L1 chain config for op-node: needed for an L1 that op-node does not know (mode "local").
if [ "$L1_CHAIN_ID" = "11155111" ]; then rm -f "$RUN_DIR/config/l1-chain-config.json"
elif [ "${L1_MODE:-local}" = "sepolia" ]; then   # Mac-host stack rehearsed on another L1: its chain config is given
  [ -f "${EDMA_L1_CHAIN_CONFIG:-}" ] || die "mode sepolia on L1 $L1_CHAIN_ID: set EDMA_L1_CHAIN_CONFIG to that L1's chain config (op-node --rollup.l1-chain-config)"
  cp "$EDMA_L1_CHAIN_CONFIG" "$RUN_DIR/config/l1-chain-config.json"
elif [ "${L1_MODE:-local}" = "beacon" ]; then cp "$RUN_DIR/l1/l1-chain-config.json" "$RUN_DIR/config/l1-chain-config.json"   # from the generated genesis
else cp "$TESTNET_DIR/config/l1-chain-config.local.json" "$RUN_DIR/config/l1-chain-config.json"; fi

DGF="$(jq -r .DisputeGameFactoryProxy "$RUN_DIR/config/l1.json")"
ASR="$(jq -r .AnchorStateRegistryProxy "$RUN_DIR/config/l1.json")"
GAME_TYPE="$(cast_net call --rpc-url "$L1_RPC_IN" "$ASR" 'respectedGameType()(uint32)')"
cat > "$RUN_DIR/proposer.env" <<EOT
OP_PROPOSER_GAME_FACTORY_ADDRESS=$DGF
OP_PROPOSER_GAME_TYPE=$GAME_TYPE
OP_PROPOSER_SUPERROOT_RPCS=http://op-node:9545
EOT
echo "   respected game type: $GAME_TYPE  (5 = SUPER_PERMISSIONED)"
jq '{l1_chain_id, l2_chain_id, block_time, seq_window_size, karst_time, lagoon_time, batch_inbox_address, deposit_contract_address, l1_system_config_address, l2_time: .genesis.l2_time, gasLimit: .genesis.system_config.gasLimit}' "$RUN_DIR/config/rollup.json"
jq '{OptimismPortalProxy, SystemConfigProxy, L1CrossDomainMessengerProxy, L1StandardBridgeProxy, DisputeGameFactoryProxy, AnchorStateRegistryProxy, OptimismMintableErc20FactoryProxy, OpcmV2Impl}' "$RUN_DIR/config/l1.json"
# From here the volumes that a start creates (04, or bin/edma up) are this chain's.
if launch_mode; then say "Read back from the chain (read-only)"; chain_check; fresh_volumes "$(genesis_hash)"; fi
took "$T" "03-apply"
