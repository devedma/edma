#!/bin/bash
# Proof of both bridges on the REAL bridge contracts of the local devnet (L1 chain 900, L2 741).
# Runs the steps of devnet-proof.js in order and relays the L2→L1 legs with the existing
# relayer (script/relay/run.sh, unchanged). See README.md, "Devnet proof".
#
#   script/bridge/devnet-proof.sh <out-dir>            # <out-dir> must be new or empty
#   BRIDGE_PROOF_FROM=<n> script/bridge/devnet-proof.sh <out-dir>     # resume at entry n of the sequence
#
# It does not reset, restart or redeploy anything. It uses dev account #27 of the public test
# mnemonic (BRIDGE_DEV_INDEX) for every transaction, the relayer's included.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../../.." && pwd)"
[ $# -eq 1 ] || { echo "usage: $0 <out-dir>" >&2; exit 2; }
OUT="$1"
mkdir -p "$OUT"; OUT="$(cd "$OUT" && pwd)"
INDEX="${BRIDGE_DEV_INDEX:-27}"
DEVNET_DIR="${EDMA_OP_DEVNET_DIR:-$ROOT/../optimism/.devnet}"
addr() { sed -n "s/.*\"$1\": *\"\(0x[0-9a-fA-F]*\)\".*/\1/p" "$DEVNET_DIR/addresses.json"; }
L1_BRIDGE="$(addr L1StandardBridgeProxy)"
L1_MESSENGER="$(addr L1CrossDomainMessengerProxy)"
[ -n "$L1_BRIDGE" ] && [ -n "$L1_MESSENGER" ] || { echo "bridge addresses not found in $DEVNET_DIR/addresses.json" >&2; exit 1; }

# The relayer signs with the same otherwise unused account (a key of the PUBLIC test mnemonic).
RELAYER_KEY="$(docker run --rm -v edma-contracts-work:/deps:ro -e NODE_PATH=/deps/node_modules -e I="$INDEX" node:22 node -e \
  'const {ethers}=require("ethers");console.log(ethers.HDNodeWallet.fromPhrase("test test test test test test test test test test test junk",undefined,"m/44'"'"'/60'"'"'/0'"'"'/0/"+process.env.I).privateKey)')"

step() {
  echo; echo "════════ $1 ════════"
  "$ROOT/scripts/docker-hardhat.sh" --devnet --out "$OUT" --only "src script" \
    --env EDMA_L1_RPC_URL=http://l1:8545 --env L1_STANDARD_BRIDGE="$L1_BRIDGE" \
    --env BRIDGE_DEV_INDEX="$INDEX" --env BRIDGE_PROOF_STEP="$1" \
    -- run script/bridge/devnet-proof.js --network edma_devnet | tee "$OUT/step-$1.log"
  [ "${PIPESTATUS[0]}" -eq 0 ] || { echo "step $1 failed" >&2; exit 1; }
}
# relay <name> <expected exit code> <step log to take the hashes from>
relay() {
  local hashes; hashes="$(sed -n 's/^RELAY //p' "$OUT/step-$3.log")"
  [ -n "$hashes" ] || { echo "no RELAY line in step-$3.log" >&2; exit 1; }
  echo; echo "════════ relay ($1): $hashes ════════"
  set +e
  # shellcheck disable=SC2086
  "$HERE/../relay/run.sh" --out "$OUT" --env EDMA_L1_RELAYER_KEY="$RELAYER_KEY" -- \
    --l1-messenger "$L1_MESSENGER" --dump "/out/relay-$1.json" $hashes | tee "$OUT/relay-$1.log"
  local code="${PIPESTATUS[0]}"
  set -e
  [ "$code" -eq "$2" ] || { echo "relay $1 exited with $code, expected $2" >&2; exit 1; }
}

# The sequence. BRIDGE_PROOF_FROM=<n> resumes at entry n (1-based) of this list after a failure,
# with the same <out-dir>; an entry that already ran must not be run again.
SEQUENCE=(
  "step setup"
  "step out"
  "relay out 0 out"
  "step back"
  "step locked"
  "step pause-out"
  "relay paused 3 pause-out"   # the mint fails while L1EDSD is paused: the relayer reports it unfinished
  "step unpause"
  "relay replay 0 unpause"     # the same withdrawal: replayed through the L1 messenger
  "step edm"
  "relay edm 0 edm"
  "step edm-check"
  "step cleanup"
)
FROM="${BRIDGE_PROOF_FROM:-1}"
if [ "$FROM" -eq 1 ]; then
  [ ! -e "$OUT/bridge-proof.json" ] || { echo "$OUT/bridge-proof.json exists: use a fresh directory, or BRIDGE_PROOF_FROM=<n> to resume" >&2; exit 2; }
else
  [ -e "$OUT/bridge-proof.json" ] || { echo "BRIDGE_PROOF_FROM=$FROM needs the bridge-proof.json of the interrupted run in $OUT" >&2; exit 2; }
fi
n=0
for entry in "${SEQUENCE[@]}"; do
  n=$((n + 1))
  [ "$n" -ge "$FROM" ] || continue
  echo; echo "──────── $n/${#SEQUENCE[@]}: $entry"
  # shellcheck disable=SC2086
  $entry
done
echo; echo "proof complete: $OUT/bridge-proof.json"
