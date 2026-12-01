#!/usr/bin/env bash
# Submit the inputs written by make-inputs.sh to a Blockscout (API v2, standard JSON input) and wait
# for each result. Blockscout must run with the verifier (compose profile "verifier").
#   verify/submit.sh <blockscout base URL> [Name ...]     e.g. http://127.0.0.1:4180  (all when no names)
# Needs curl and jq on the host. Prints one line per contract; exit 1 if any is not verified.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
BASE="${1:?usage: submit.sh <blockscout base URL> [Name ...]}"; shift
names=("$@")
[ ${#names[@]} -gt 0 ] || names=($(jq -r '.[] | select(.error == null) | .name' "$HERE/out/index.json"))
TMP="$(mktemp -d "${TMPDIR:-/tmp}/edma-verify.XXXXXX")"
trap 'rm -f "$TMP"/*; rmdir "$TMP"' EXIT
rc=0
for n in "${names[@]}"; do
  f="$HERE/out/$n.json"
  addr="$(jq -r .address "$f")"; cname="$(jq -r .contractName "$f")"; ver="$(jq -r .compilerVersion "$f")"
  jq -c .input "$f" > "$TMP/input.json"
  if [ "$(curl -s "$BASE/api/v2/smart-contracts/$addr" | jq -r '.is_verified // false')" = "true" ]; then
    echo "= $n $addr already verified"; continue
  fi
  resp="$(curl -s -X POST "$BASE/api/v2/smart-contracts/$addr/verification/via/standard-input" \
    --form-string "compiler_version=$ver" --form-string "contract_name=$cname" \
    --form-string "autodetect_constructor_args=true" --form-string "license_type=none" \
    -F "files[0]=@$TMP/input.json;type=application/json")"
  echo "→ $n $addr: $resp"
  ok=false
  for _ in $(seq 1 60); do
    if [ "$(curl -s "$BASE/api/v2/smart-contracts/$addr" | jq -r '.is_verified // false')" = "true" ]; then ok=true; break; fi
    sleep 5
  done
  if $ok; then echo "✓ $n $addr verified ($cname, $ver)"; else echo "✗ $n $addr NOT verified after 5 min"; rc=1; fi
done
exit $rc
