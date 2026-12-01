#!/bin/bash
# Structural check of the prepared ethereum-lists/chains entries. Needs only jq.
# --final: additionally fail while a placeholder host (REPLACE-WITH-…) is left.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FINAL=false; [ "${1:-}" = "--final" ] && FINAL=true
fail=0
bad() { echo "  ✗ $*"; fail=1; }
check() { # file, chain id, parent
  local f="$HERE/$1" id="$2" parent="$3"
  echo "$1"
  jq -e . "$f" >/dev/null 2>&1 || { bad "not valid JSON"; return; }
  jq -e --argjson id "$id" '.chainId == $id and .networkId == $id' "$f" >/dev/null || bad "chainId/networkId must be $id"
  jq -e '(.name|type=="string" and length>0) and (.shortName|test("^[a-z0-9-]+$")) and .chain=="ETH"' "$f" >/dev/null || bad "name / shortName / chain"
  jq -e '.nativeCurrency.symbol=="ETH" and .nativeCurrency.decimals==18 and (.nativeCurrency.name|length>0)' "$f" >/dev/null || bad "nativeCurrency"
  jq -e '(.rpc|type=="array" and length>0) and all(.rpc[]; test("^(https|wss)://"))' "$f" >/dev/null || bad "rpc must be https:// or wss:// URLs"
  jq -e '(.faucets|type=="array") and (.infoURL|test("^https://"))' "$f" >/dev/null || bad "faucets / infoURL"
  jq -e '(.explorers|length>0) and all(.explorers[]; .standard=="EIP3091" and (.url|test("^https://")) and (.url|endswith("/")|not) and (.name|length>0))' "$f" >/dev/null || bad "explorers (EIP3091, https URL without trailing slash)"
  jq -e --arg p "$parent" '.parent.type=="L2" and .parent.chain==$p' "$f" >/dev/null || bad "parent must be L2 of $parent"
  local allowed='["name","chain","rpc","faucets","nativeCurrency","features","infoURL","shortName","chainId","networkId","slip44","icon","explorers","parent","status","title","redFlags","ens"]'
  jq -e --argjson a "$allowed" '[keys[] | select(. as $k | $a | index($k) | not)] | length == 0' "$f" >/dev/null || bad "unknown top-level key"
  local left; left="$(grep -c 'REPLACE-WITH' "$f" || true)"
  if [ "$left" -gt 0 ]; then
    if $FINAL; then bad "$left placeholder host(s) left"; else echo "  · $left placeholder host(s) left (expected until the URLs exist)"; fi
  fi
}
check eip155-7410.json 7410 eip155-11155111
check eip155-7411.json 7411 eip155-1
jq -e -n --slurpfile a "$HERE/eip155-7410.json" --slurpfile b "$HERE/eip155-7411.json" '$a[0].name != $b[0].name and $a[0].shortName != $b[0].shortName' >/dev/null || bad "names of the two entries must differ"
jq -e '.slip44 == 1' "$HERE/eip155-7410.json" >/dev/null || bad "the testnet entry needs slip44 = 1"
[ $fail -eq 0 ] && echo "chain-registration: OK" || { echo "chain-registration: FAILED"; exit 1; }
