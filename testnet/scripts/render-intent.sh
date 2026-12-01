#!/bin/bash
# Render config/intent.template.toml. Pure text substitution: needs no chain and no Docker, so
# test/validate.sh can run it. Usage: render-intent.sh <roles.env> <opcm address> <l1 chain id> > intent.toml
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROLES_FILE="$1"; OPCM_ADDRESS="$2"; L1_ID="$3"
set -a; . "$HERE/config/chain.env"; . "$ROLES_FILE"; set +a
L1_CHAIN_ID="$L1_ID"
# Default of the rehearsal: the L1 owner is an EOA, and a deposit sent by an EOA is NOT aliased,
# so the L2 ProxyAdmin owner is the same plain address. With a Safe as L1 owner (real launch) set
# L2_PROXY_ADMIN_OWNER_ADDRESS to the ALIASED Safe address (Safe + 0x1111000000000000000000000000000000001111).
: "${L2_PROXY_ADMIN_OWNER_ADDRESS:=$L1_PROXY_ADMIN_OWNER_ADDRESS}"
L2_CHAIN_ID_HEX="$(printf '0x%064x' "$L2_CHAIN_ID")"
out="$(cat "$HERE/config/intent.template.toml")"
for name in L1_CHAIN_ID OPCM_ADDRESS L2_CHAIN_ID_HEX L2_GAS_LIMIT FEE_RECIPIENT_ADDRESS \
    L1_PROXY_ADMIN_OWNER_ADDRESS L2_PROXY_ADMIN_OWNER_ADDRESS SYSTEM_CONFIG_OWNER_ADDRESS \
    SEQUENCER_ADDRESS BATCHER_ADDRESS PROPOSER_ADDRESS CHALLENGER_ADDRESS; do
  value="${!name:-}"
  [ -n "$value" ] || { echo "render-intent: $name is not set" >&2; exit 1; }
  out="${out//@$name@/$value}"
done
if printf '%s' "$out" | grep -q '@[A-Z0-9_]*@'; then echo "render-intent: unresolved placeholder" >&2; exit 1; fi
printf '%s\n' "$out"
