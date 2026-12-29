#!/bin/bash
# Rehearses the LAUNCH path of the Mac host on this machine: steps 01–04, safe, 05, 06 of
# bin/launch-step.sh with NO keys.env, typed deployer keys, dry runs, a real 2-of-3 Safe as L1 owner
# and guardian, an admin Safe on L2 given by address and owners who sign with ordinary L2 transactions. L1 = a local anvil (chain 7409);
# nothing public is contacted, no account is needed. About 15 min, up to about 3 GB of memory.
#
#   testnet/mac-host/test/launch-rehearsal.sh <new directory outside the repository> [--down]
#
# The directory becomes the throw-away EDMA_HOME; its test-keys/ stands for what the owner keeps in
# their wallets. --down removes the containers, volumes and network of this rehearsal (own project
# name; the directory stays). It cannot run beside a live testnet on the same Mac (the container
# names edma-tn-* are fixed) and refuses then. What it cannot show: Sepolia's gas prices and
# finality, the Safe app (the L1 Safe is made and used by a script), the 7 days of a withdrawal.
set -euo pipefail
HOST="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"; TESTNET="$(cd "$HOST/.." && pwd)"
D="${1:?usage: $0 <new directory> [--down]}"
P=edma-launch-rehearsal
export EDMA_HOME="$D" EDMA_COMPOSE_PROJECT="$P" EDMA_DOCKER_NETWORK="${P}_default" EDMA_TUNNEL=off EDMA_EXTERNAL_VOLUME=none
if [ "${2:-}" = --down ]; then
  "$HOST/bin/compose.sh" down --volumes; docker rm -f "$P-l1" "$P-beacon" >/dev/null 2>&1 || true
  docker volume rm "${P}_deployer_cache" >/dev/null 2>&1 || true; docker network rm "$EDMA_DOCKER_NETWORK" >/dev/null 2>&1 || true; exit 0
fi
[ ! -e "$D" ] || { echo "ERROR: $D exists: give a new directory" >&2; exit 1; }
[ -z "$(docker ps -aq --filter name=edma-tn-)" ] || { echo "ERROR: edma-tn-* containers exist (a testnet on this Mac): nothing was started" >&2; exit 1; }

# A local L1 with fast blocks instead of Sepolia; everything else keeps the launch's settings.
export EDMA_MEM_OP_RETH=1g EDMA_L1_EXPECT_CHAIN_ID=7409 EDMA_L1_CHAIN_CONFIG="$TESTNET/config/l1-chain-config.local.json"
export EDMA_LAUNCH_ADMIN_DELAY="${EDMA_LAUNCH_ADMIN_DELAY:-120}" EDMA_LAUNCH_MAX_ETH=90 EDMA_LAUNCH_MIN_ESTIMATE_CAP=1000000   # anvil: no Amsterdam gas prices
export EDMA_OP_NODE_L1_POLL=1s EDMA_OP_NODE_EPOCH_POLL=6s EDMA_OP_NODE_L1_CONFS=2 EDMA_BATCHER_MAX_CHANNEL_DURATION=5 EDMA_BATCHER_SUB_SAFETY_MARGIN=6 \
  EDMA_BATCHER_NUM_CONFIRMATIONS=1 EDMA_BATCHER_POLL_INTERVAL=1s EDMA_TXMGR_RECEIPT_QUERY_INTERVAL=1s EDMA_PROPOSAL_INTERVAL=30s EDMA_PROPOSER_POLL_INTERVAL=2s EDMA_PROPOSER_NUM_CONFIRMATIONS=1
set -a; . "$TESTNET/versions.env"; set +a
step() { bash "$HOST/bin/launch-step.sh" "$@"; }
say()  { printf '\n\033[1m#### %s\033[0m\n' "$*"; }
key()  { sed -n "s/^$1=//p" "$D/test-keys/keys.env"; }
typed() { key "$1" | step "${@:2}"; }                 # the owner types the key of role $1
refused() { # <text the refusal must contain> <command…>
  local out; if out="$("${@:2}" 2>&1)"; then echo "ERROR: not refused: ${*:2}" >&2; exit 1; fi
  grep -q "$1" <<< "$out" || { echo "ERROR: refused for another reason: $(tail -3 <<< "$out")" >&2; exit 1; }; echo "   ✓ refused: $1"
}

say "Throw-away installation $D"
mkdir -p "$D/test-keys" "$D/run" "$D/state"; chmod 700 "$D" "$D/test-keys" "$D/run" "$D/state"   # as bin/secrets-init.sh
EDMA_SECRETS_DIR="$D/test-keys" EDMA_RUN_DIR="$D/test-keys/run" bash "$TESTNET/scripts/00-keys.sh" >/dev/null
for f in sequencer batcher proposer; do install -m 600 "$D/test-keys/$f.env" "$D/$f.env"; done
install -m 600 "$D/test-keys/jwt.hex" "$D/jwt.hex"
printf 'L1_RPC_URL=http://host.docker.internal:28744\nL1_BEACON_URL=http://host.docker.internal:28751\n' > "$D/l1.env"
printf 'EDMA_L1_RELAYER_KEY=%s\n' "$(key RELAYER)" > "$D/relayer.env"; printf 'EDMA_KEEPER_KEY=%s\n' "$(key KEEPER)" > "$D/keeper.env"
# roles.env as the owner makes it: the template, its zero addresses replaced, its optional lines left.
awk -F= 'NR == FNR { a[$1] = $2; next } /^[A-Z0-9_]+_ADDRESS=/ { $0 = $1 "=" a[$1] } { print }' "$D/test-keys/roles.env" "$TESTNET/.env.example" > "$D/roles.env"
chmod 600 "$D"/*.env

# (The cost guard estimates a creation of 40,000 bytes, which Sepolia allows since Amsterdam.)
docker run -d --name "$P-l1" --memory 768m -p 127.0.0.1:28744:8545 --entrypoint anvil "$FOUNDRY_IMAGE" --host 0.0.0.0 --chain-id 7409 --block-time 3 \
  --slots-in-an-epoch 4 --gas-limit 60000000 --enable-tx-gas-limit --code-size-limit 65536 --accounts 1 --quiet >/dev/null
# op-node wants a beacon API at start; with calldata batches it reads nothing else from it.
docker run -d --name "$P-beacon" --memory 96m -p 127.0.0.1:28751:5052 "$NODE_IMAGE" node -e '
  require("http").createServer((q, r) => { r.setHeader("content-type", "application/json");
    const a = { "/eth/v1/node/version": { version: "stub/rehearsal" }, "/eth/v1/config/spec": { SECONDS_PER_SLOT: "12" }, "/eth/v1/beacon/genesis": { genesis_time: "0" } }[q.url];
    r.statusCode = a ? 200 : 404; r.end(JSON.stringify(a ? { data: a } : { code: 404 })); }).listen(5052)' >/dev/null
sleep 4
fund() { curl -s -H 'content-type: application/json' -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"anvil_setBalance\",\"params\":[\"$(sed -n "s/^$1_ADDRESS=//p" "$D/roles.env")\",\"$2\"]}" http://127.0.0.1:28744 | jq -e '.error == null' >/dev/null; }
fund L1_DEPLOYER 0x56bc75e2d63100000; for r in BATCHER PROPOSER RELAYER KEEPER; do fund "$r" 0x29a2241af62c0000; done
fund SAFE_OWNER_1 0x29a2241af62c0000              # makes the Safe on L1
fund EDMA_DEPLOYER 0x6f05b59d3b20000              # 0.5 ETH, the owner's budget for this role

say "01–04: the chain"
step 01
refused "is not a contract on L1" step roles       # plain accounts, not accepted here
# The owner's Safe on Sepolia. Its singleton: the one the pinned op-deployer puts into every L2 genesis,
# taken from an offline genesis; the hash (its first 16 bytes) is the one Safe publishes (safe-deployments, 1.3.0 SafeL2).
G="$D/run/safe-code"; mkdir -p "$G"
opd() { docker run --rm --network none --memory 2g -v "$G":/work --entrypoint op-deployer "$OP_DEPLOYER_IMAGE" "$@" --workdir /work; }
opd init --l1-chain-id 7409 --l2-chain-ids 7410 --intent-type custom >/dev/null 2>&1
sed -E '/customGasToken\]/,$d; s/"0x0{40}"/"0x00000000000000000000000000000000000000aa"/; s/(eip1559DenominatorCanyon =) 0/\1 250/; s/(eip1559Denominator =) 0/\1 50/; s/(eip1559Elasticity =) 0/\1 6/' "$G/intent.toml" > "$G/i"; mv "$G/i" "$G/intent.toml"
opd apply --deployment-target genesis > "$G/apply.log" 2>&1
docker run --rm --network none -v "$G":/work --entrypoint op-deployer "$OP_DEPLOYER_IMAGE" inspect genesis --workdir /work 7410 > "$G/genesis.json"
code_of() { jq -r --arg a "$1" '.alloc[$a | ltrimstr("0x") | ascii_downcase].code' "$G/genesis.json"; }
SAFE_L2=0xfb1bffC9d739B8D520DaF37dF666da4C687191EA
[ "$(code_of "$SAFE_L2" | docker run --rm -i --network none --entrypoint cast "$FOUNDRY_IMAGE" keccak | cut -c1-34)" = 0x21842597390c4c6e3c1239e434a682b0 ] || { echo "ERROR: not the published SafeL2 1.3.0" >&2; exit 1; }
for a in "$SAFE_L2" 0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7; do
  jq -nc --arg a "$a" --arg c "$(code_of "$a")" '{jsonrpc: "2.0", id: 1, method: "anvil_setCode", params: [$a, $c]}' | curl -s -H 'content-type: application/json' -d @- http://127.0.0.1:28744 | jq -e '.error == null' >/dev/null
done
role() { sed -n "s/^$1_ADDRESS=//p" "$D/roles.env"; }
set_role() { sed -E "s/^#?($1_ADDRESS)=.*/\1=$2/" "$D/roles.env" > "$D/roles.new"; chmod 600 "$D/roles.new"; mv "$D/roles.new" "$D/roles.env"; }
l1_safe() { ( export EDMA_L1_MODE=sepolia EDMA_SECRETS_DIR="$D" EDMA_RUN_DIR="$D/run"; bash -c '. "$0/scripts/lib.sh"; node_net -e KEY_1 -e KEY_2 -- mac-host/test/l1-safe.js "$@"' "$TESTNET" "$@" ); }
make_safe() { DEPLOYER_PRIVATE_KEY="$(key SAFE_OWNER_1)" l1_safe make "$@" | tee -a "$D/l1-safe.log" | tail -1; }
owners="$(role SAFE_OWNER_1),$(role SAFE_OWNER_2),$(role SAFE_OWNER_3)"
l1safe="$(make_safe owner 2 "$owners")"
for r in L1_PROXY_ADMIN_OWNER SYSTEM_CONFIG_OWNER; do set_role "$r" "$l1safe"; done
set_role L1_GUARDIAN "$(make_safe other 2 "$(role SAFE_OWNER_1),$(role SAFE_OWNER_2),$(role EDMA_TREASURY)")"
refused "the owners of the Safe" step roles
set_role L1_GUARDIAN "$(make_safe one 1 "$owners")"
refused "expected at least 2" step roles
set_role L1_GUARDIAN "$l1safe"
refused "the aliased L1 Safe" step roles           # it names the address the owner must add
set_role L2_PROXY_ADMIN_OWNER "$(step roles 2>&1 | sed -nE 's/.*L2_PROXY_ADMIN_OWNER_ADDRESS must be (0x[0-9a-fA-F]{40}).*/\1/p')"
step roles
docker volume create "${P}_safedb" >/dev/null             # as an earlier installation would leave it
refused "${P}_safedb" typed L1_DEPLOYER 02
docker volume rm "${P}_safedb" >/dev/null
# The ceiling is crossed on purpose: the watchdog must stop op-deployer, and the next run resume.
( export EDMA_LAUNCH_MAX_ETH=0.3 EDMA_LAUNCH_GAS=1000000; refused "the spend watchdog stopped op-deployer" typed L1_DEPLOYER 02 )
[ -z "$(docker ps -q --filter "label=edma.op-deployer=$P")" ] || { echo "ERROR: op-deployer still runs after the watchdog's stop" >&2; exit 1; }
typed L1_DEPLOYER 02
# 03 cut off at its two worst moments. The next run must recover from each.
l1_nonce() { curl -s -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_getTransactionCount","params":["'"$(sed -n 's/^L1_DEPLOYER_ADDRESS=//p' "$D/roles.env")"'","latest"]}' http://127.0.0.1:28744 | jq -r .result; }
cut_off() { # <what> <command that succeeds when op-deployer must die>
  local what="$1"; shift
  ( for i in $(seq 1 3000); do ! "$@" || break; sleep 0.1; done; docker kill "$(docker ps -q --filter "label=edma.op-deployer=$P")" >/dev/null ) &
  if typed L1_DEPLOYER 03 > "$D/cut-off.log" 2>&1; then echo "ERROR: step 03 was not cut off" >&2; exit 1; fi; wait
  echo "   ✓ step 03 cut off $what"
}
state="$D/run/deployer/state.json"; before="$(l1_nonce)"
mined()    { [ "$(l1_nonce)" != "$before" ]; }
recorded() { jq -e '.opChainDeployments and (.appliedIntent | not)' "$state" >/dev/null 2>&1; }
cut_off "after its transaction was mined, before it was written down" mined
! jq -e .opChainDeployments "$state" >/dev/null || { echo "ERROR: the chain was written down already" >&2; exit 1; }
cut_off "after the chain was written down, before the end" recorded
ls "$D"/run/deployer/state.unfinished-*.json            # the first state, set aside; the second is kept
recorded || { echo "ERROR: op-deployer had finished already" >&2; exit 1; }
before="$(l1_nonce)"; refused "deployed already" typed L1_DEPLOYER 02
typed L1_DEPLOYER 03
! mined || { echo "ERROR: step 03 sent another transaction although the chain was written down" >&2; exit 1; }
[ "$(ls "$D"/run/deployer/state.unfinished-*.json | wc -l)" -eq 1 ]; echo "   ✓ step 03 finished without another L1 transaction"
typed L1_DEPLOYER 03; ! mined; refused "deployed already" typed L1_DEPLOYER 02
bash "$HOST/bin/edma" up op-reth op-node             # too early, but the volumes are this launch's
step 04; step 04                                   # again: on its own volumes

say "The owner's Safe on L2"
refused "no successful dry run" typed EDMA_DEPLOYER safe --send
step safe
refused "not the key of EDMA_DEPLOYER" typed BATCHER safe --send
typed EDMA_DEPLOYER safe --send
safe="$(jq -r .safe "$D/run/edma/prereq.json")"
typed EDMA_DEPLOYER safe --send                   # again: finds the same Safe
l2_eth() { curl -s -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_getBalance","params":["'"$(role "$1")"'","latest"]}' http://127.0.0.1:29545 | jq -r .result; }
for r in SAFE_OWNER_1 SAFE_OWNER_2 SAFE_OWNER_3 EDMA_OPERATOR KEEPER EDMA_GUARDIAN EDMA_REDEEMER; do [ "$(l2_eth "$r")" != 0x0 ] || { echo "ERROR: $r has no gas money on L2" >&2; exit 1; }; done
[ "$(jq -r .safe "$D/run/edma/prereq.json")" = "$safe" ] || { echo "ERROR: a second Safe was made" >&2; exit 1; }

say "05: the EDMA layer"
refused "EDMA_ADMIN_SAFE_ADDRESS" step 05
echo "EDMA_ADMIN_SAFE_ADDRESS=$safe" >> "$D/roles.env"
step 05
refused "no successful dry run" env EDMA_LAUNCH_L2_EDM_SYMBOL=OTHER bash "$HOST/bin/launch-step.sh" 05 --send
typed EDMA_DEPLOYER 05 --send
before="$(cat "$D"/run/edma/{addresses,bridge-addresses,l1-edm}.json | jq -cS '[.. | strings | select(test("^0x[0-9a-fA-F]{40}$"))]')"
step 05; typed EDMA_DEPLOYER 05 --send            # again: deploys nothing new
echo "   the EDMA deployer has $(( $(l2_eth EDMA_DEPLOYER) / 1000000000000 )) millionths of an ETH left on L2"
[ "$(cat "$D"/run/edma/{addresses,bridge-addresses,l1-edm}.json | jq -cS '[.. | strings | select(test("^0x[0-9a-fA-F]{40}$"))]')" = "$before" ] || { echo "ERROR: the second run of 05 changed addresses" >&2; exit 1; }

say "06: the owners sign from their wallets"
step 06
[ ! -e "$D/run/edma/handover.json" ] || { echo "ERROR: hand-over recorded before anyone signed" >&2; exit 1; }
sleep "$((EDMA_LAUNCH_ADMIN_DELAY + 5))"
send_from_wallet() { # <transaction json>: what the owner does in their wallet, here with cast
  local r from; from="$(jq -r .from <<< "$1")"
  r="$(grep -i "_ADDRESS=$from" "$D/roles.env" | head -1 | sed 's/_ADDRESS=.*//')"
  K="$(key "$r")" docker run --rm -e K --network "$EDMA_DOCKER_NETWORK" --entrypoint sh "$FOUNDRY_IMAGE" -c \
    'cast send --rpc-url http://op-reth:8545 --private-key "$K" "$1" "$2" >/dev/null' _ "$(jq -r .to <<< "$1")" "$(jq -r .data <<< "$1")"
  echo "   ✓ $r sent $(jq -r .what <<< "$1")"
}
sheet="$D/run/edma/safe-handover.txbuilder.json.sign.json"
send_from_wallet "$(jq -c '.transactions[0]' "$sheet")"
step 06                                            # after the first owner: one transaction is left
[ "$(jq '.transactions | length' "$sheet")" = 1 ] || { echo "ERROR: the sheet does not count the first approval" >&2; exit 1; }
send_from_wallet "$(jq -c '.transactions[0]' "$sheet")"
step 06
jq -e . "$D/run/edma/handover.json" >/dev/null

say "The L1 Safe acts: as guardian, and as owner of the L2 ProxyAdmin through its alias"
KEY_1="$(key SAFE_OWNER_1)" KEY_2="$(key SAFE_OWNER_2)" l1_safe act
grep -rqE "$(key EDMA_DEPLOYER | cut -c3-)|$(key L1_DEPLOYER | cut -c3-)" "$D/run" && { echo "ERROR: a deployer key was written to run/" >&2; exit 1; }
echo; echo "LAUNCH REHEARSAL PASSED (remove it: $0 $D --down)"
