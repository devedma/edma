#!/bin/bash
# Read today's Sepolia fees from a public RPC (read-only, no account): execution base fee and blob
# base fee over the last 1,024 blocks (eth_feeHistory), the current eth_blobBaseFee, eth_gasPrice and
# eth_maxPriorityFeePerGas. Writes .run/sepolia-fees.json (or prints only, with --print).
#   EDMA_SEPOLIA_RPC_URL  default https://ethereum-sepolia-rpc.publicnode.com
set -euo pipefail
U="${EDMA_SEPOLIA_RPC_URL:-https://ethereum-sepolia-rpc.publicnode.com}"
call() { curl -s -m 30 -H 'content-type: application/json' -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":${2:-[]}}" "$U"; }
hist="$(call eth_feeHistory '["0x400","latest",[50]]')"
out="$(jq -n --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg url "${U%%\?*}" \
  --argjson h "$(jq -c .result <<<"$hist")" \
  --arg blob "$(call eth_blobBaseFee | jq -r .result)" --arg gp "$(call eth_gasPrice | jq -r .result)" \
  --arg tip "$(call eth_maxPriorityFeePerGas | jq -r .result)" '
  def n: if type=="string" then (.|ltrimstr("0x")|explode|reduce .[] as $c (0; .*16 + (if $c>=97 then $c-87 elif $c>=65 then $c-55 else $c-48 end))) else . end;
  def stats: sort | {min: .[0], median: .[(length/2|floor)], p90: .[(length*0.9|floor)], max: .[-1], mean: (add/length)};
  { readAt: $at, rpc: $url, oldestBlock: ($h.oldestBlock|n), blocks: ($h.baseFeePerGas|length - 1),
    baseFeePerGasWei: ([$h.baseFeePerGas[]|n]|stats), blobBaseFeeWei: ([$h.baseFeePerBlobGas[]|n]|stats),
    blobGasUsedRatio: ($h.blobGasUsedRatio|stats), tipP50Wei: ([$h.reward[][0]|n]|stats),
    now: { blobBaseFeeWei: ($blob|n), gasPriceWei: ($gp|n), maxPriorityFeePerGasWei: ($tip|n), baseFeeNextWei: ($h.baseFeePerGas[-1]|n) } }')"
echo "$out"
if [ "${1:-}" != "--print" ]; then
  d="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/.run"; mkdir -p "$d"; echo "$out" > "$d/sepolia-fees.json"
fi
