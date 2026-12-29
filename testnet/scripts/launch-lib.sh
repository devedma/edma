#!/bin/bash
# Helpers of the LAUNCH variant of the EDMA steps (05, 06, safe): the run in which no key file
# exists — roles are ADDRESSES in roles.env, the owners' Safes are given by address and only
# checked, the one key this machine uses (the EDMA deployer's) is typed at the silent prompt.
# Sourced, never run. Everything above "chain reads" is pure (text in, text out), so
# test/validate.sh proves it on fixtures; the chain reads use curl and jq only (no container):
# a dry run needs no Docker.

# ── addresses ─────────────────────────────────────────────────────────────────────────────────
lc() { printf '%s' "$1" | tr 'A-F' 'a-f'; }
is_address() { [[ "$1" =~ ^0x[0-9a-fA-F]{40}$ ]]; }
ZERO_ADDRESS=0x0000000000000000000000000000000000000000
same_address() { [ "$(lc "$1")" = "$(lc "$2")" ]; }
# role_problems <ROLE>...: one line per role whose <ROLE>_ADDRESS is unset, malformed or zero.
role_problems() {
  local r v
  for r in "$@"; do
    v="${r}_ADDRESS"; v="${!v:-}"
    if [ -z "$v" ]; then echo "${r}_ADDRESS is not set in roles.env"
    elif ! is_address "$v"; then echo "${r}_ADDRESS is not an address (0x + 40 hex digits)"
    elif same_address "$v" "$ZERO_ADDRESS"; then echo "${r}_ADDRESS is the zero address"; fi
  done
}
# distinct_problems <ROLE>...: one line per role whose address repeats an earlier role's.
distinct_problems() {
  local r v seen="" names=""
  for r in "$@"; do
    v="${r}_ADDRESS"; v="$(lc "${!v:-}")"; [ -n "$v" ] || continue
    case " $seen " in *" $v "*) echo "${r}_ADDRESS repeats the address of another role ($v): each of $* must be a different account" ;; esac
    seen="$seen $v"; names="$names $r"
  done
}

# alias_l1_address <0x…>: the address an L1 CONTRACT has as the sender of its deposits on L2
# (OP Stack AddressAliasHelper: + 0x1111000000000000000000000000000000001111, modulo 2^160).
# A Safe on L1 that owns the L2 ProxyAdmin acts on L2 under this address, never under its own.
alias_l1_address() {
  is_address "$1" || return 1
  local a; a="$(lc "${1#0x}")"
  local off=1111000000000000000000000000000000001111 out="" carry=0 i s
  for i in 32 24 16 8 0; do   # five 32-bit limbs, least significant first
    s=$(( 16#${a:$i:8} + 16#${off:$i:8} + carry ))
    carry=$(( s >> 32 )); out="$(printf '%08x' $(( s & 16#ffffffff )))$out"
  done
  printf '0x%s\n' "$out"
}
# l2_owner_problem <L1 owner> <its code on L1: 0x… or 0x> <L2_PROXY_ADMIN_OWNER_ADDRESS or empty>:
# one line when the L2 ProxyAdmin owner written into the genesis could never act (empty = fine).
#   L1 owner a contract (a Safe): the L2 owner must be its ALIAS. Left unset, render-intent.sh
#   would write the Safe's own address, which on L2 nobody controls: the L2 predeploys could
#   never be upgraded, and the genesis cannot be changed afterwards.
#   L1 owner an EOA: the L2 owner is the same address (unset) or anything the owner chose.
l2_owner_problem() {
  local l1="$1" code="$2" l2="$3" alias
  case "$code" in 0x|"") return 0 ;; esac
  alias="$(alias_l1_address "$l1")" || { echo "L1_PROXY_ADMIN_OWNER_ADDRESS is not an address"; return 0; }
  if [ -z "$l2" ]; then
    echo "L1_PROXY_ADMIN_OWNER_ADDRESS $l1 is a contract (a Safe), but L2_PROXY_ADMIN_OWNER_ADDRESS is not set: the genesis would name the Safe's own address as owner of the L2 ProxyAdmin, which nobody controls on L2. Set L2_PROXY_ADMIN_OWNER_ADDRESS=$alias (the aliased Safe) in roles.env"
  elif ! same_address "$l2" "$alias"; then
    echo "L2_PROXY_ADMIN_OWNER_ADDRESS is $l2, but the alias of the L1 owner Safe $l1 is $alias: set L2_PROXY_ADMIN_OWNER_ADDRESS=$alias in roles.env"
  fi
}

# ── ABI answers (hex text of eth_call results) ────────────────────────────────────────────────
# abi_word <0x…> <index>: the index-th 32-byte word, 64 hex digits (empty when out of range).
abi_word() { local h="${1#0x}"; printf '%s' "${h:$(( $2 * 64 )):64}"; }
# abi_small_uint <0x…> [index]: a word as a decimal; fails unless it fits in 48 bits.
abi_small_uint() {
  local w; w="$(abi_word "$1" "${2:-0}")"
  [[ "$w" =~ ^0{52}[0-9a-fA-F]{12}$ ]] || return 1
  echo $(( 16#${w:52} ))
}
# abi_address_list <0x…>: the addresses of an `address[]` answer, lower case, one per line.
abi_address_list() {
  local n i w
  [ "$(abi_small_uint "$1" 0 2>/dev/null)" = 32 ] || return 1
  n="$(abi_small_uint "$1" 1)" || return 1
  [ "$n" -le 64 ] || return 1
  for (( i = 0; i < n; i++ )); do
    w="$(abi_word "$1" $(( 2 + i )))"; [ "${#w}" -eq 64 ] || return 1
    printf '0x%s\n' "$(lc "${w:24}")"
  done
}
# safe_problems <label> <code 0x…> <getThreshold answer> <getOwners answer> <expected threshold> <expected owner>...:
# one line per reason the contract at hand is not the Safe that was announced (empty = it is):
# code present, the threshold, and the owner SET (no owner missing, none unexpected).
safe_problems() {
  local label="$1" code="$2" thr="$3" owners="$4" want_thr="$5"; shift 5
  case "$code" in 0x|"") echo "$label has no code: it is not a Safe on this chain (an address of another chain?)"; return 0 ;; esac
  local got_thr got_owners o
  got_thr="$(abi_small_uint "$thr" 0 2>/dev/null)" || { echo "$label does not answer getThreshold(): it is not a Safe"; return 0; }
  got_owners="$(abi_address_list "$owners" 2>/dev/null)" || { echo "$label does not answer getOwners(): it is not a Safe"; return 0; }
  [ "$got_thr" = "$want_thr" ] || echo "$label has threshold $got_thr, expected $want_thr (EDMA_SAFE_THRESHOLD)"
  [ "$got_thr" -ge 1 ] 2>/dev/null || echo "$label has threshold 0"
  for o in "$@"; do
    grep -qx "$(lc "$o")" <<< "$got_owners" || echo "$label: $o (a SAFE_OWNER_n_ADDRESS of roles.env) is not an owner"
  done
  while IFS= read -r o; do
    [ -n "$o" ] || continue
    case " $(lc "$*") " in *" $o "*) ;; *) echo "$label: its owner $o is not a SAFE_OWNER_n_ADDRESS of roles.env" ;; esac
  done <<< "$got_owners"
}
# safe_owner_roles: the names SAFE_OWNER_1, SAFE_OWNER_2, … that roles.env defines, in order.
safe_owner_roles() { local i=1 v; while v="SAFE_OWNER_${i}_ADDRESS"; [ -n "${!v:-}" ]; do printf 'SAFE_OWNER_%s ' "$i"; i=$((i + 1)); done; }

# ── amounts ───────────────────────────────────────────────────────────────────────────────────
# wei_hex_ge_eth <0x… wei> <ETH decimal>: balance >= amount (jq doubles: exact enough for a floor).
wei_hex_ge_eth() {
  jq -en --arg h "$1" --arg e "$2" '($h | ltrimstr("0x") | ascii_downcase | explode | reduce .[] as $c (0; . * 16 + (if $c >= 97 then $c - 87 else $c - 48 end))) >= (($e | tonumber) * 1e18)' >/dev/null
}
wei_hex_as_eth() {
  jq -rn --arg h "$1" '($h | ltrimstr("0x") | ascii_downcase | explode | reduce .[] as $c (0; . * 16 + (if $c >= 97 then $c - 87 else $c - 48 end))) / 1e18 | . * 1000000 | floor / 1000000'
}
# launch_key_problem <key text>: why a typed key cannot be one (the text itself is never printed).
launch_key_problem() {
  [[ "$1" =~ ^(0x)?[0-9a-fA-F]{64}$ ]] || echo "what was typed is not a private key (64 hex digits, with or without 0x)"
}

# ── the dry-run stamp: --send is accepted only after a dry run of the SAME inputs ─────────────
# launch_fingerprint <text>...: sha256 of the inputs a dry run checked.
launch_fingerprint() { printf '%s\n' "$@" | shasum -a 256 | cut -d' ' -f1; }
# stamp_problem <stamp file> <fingerprint> <max age s> <now s>: why --send is refused (empty = go).
stamp_problem() {
  local f="$1" fp="$2" max="$3" now="$4" got at
  [ -f "$f" ] || { echo "no dry run yet: run this step without --send first"; return 0; }
  got="$(sed -n 1p "$f")"; at="$(sed -n 2p "$f")"
  [ "$got" = "$fp" ] || { echo "the inputs changed since the dry run (roles.env, settings, deployment files or the checkout): run without --send again"; return 0; }
  [[ "$at" =~ ^[0-9]+$ ]] && [ $(( now - at )) -le "$max" ] || echo "the dry run is older than $max s: run without --send again"
}

# ── chain reads (curl + jq through the loopback ports; uses rpc() of lib.sh) ──────────────────
rpc_result() { rpc "$1" "$2" "${3:-[]}" | jq -r '.result // empty' 2>/dev/null || true; }
chain_id_of() { local h; h="$(rpc_result "$1" eth_chainId)"; [ -n "$h" ] && echo $(( h )) || echo ""; }
code_of() { rpc_result "$1" eth_getCode "[\"$2\",\"latest\"]"; }
balance_of() { rpc_result "$1" eth_getBalance "[\"$2\",\"latest\"]"; }
eth_call_of() { rpc_result "$1" eth_call "[{\"to\":\"$2\",\"data\":\"$3\"},\"latest\"]"; }
SEL_GET_THRESHOLD=0xe75235b8   # getThreshold()
SEL_GET_OWNERS=0xa0e67e2b      # getOwners()
# check_safe <label> <port> <address> <expected threshold> <owner>...: safe_problems on the chain behind <port>.
check_safe() {
  local label="$1" port="$2" addr="$3" thr="$4"; shift 4
  safe_problems "$label $addr" "$(code_of "$port" "$addr")" "$(eth_call_of "$port" "$addr" "$SEL_GET_THRESHOLD")" "$(eth_call_of "$port" "$addr" "$SEL_GET_OWNERS")" "$thr" "$@"
}

# ── the dry run of a launch step (uses say/die of lib.sh; reads only) ─────────────────────────
LAUNCH_PROBLEMS=0
problem() { echo "   ✗ $*" >&2; LAUNCH_PROBLEMS=$((LAUNCH_PROBLEMS + 1)); }
fine() { echo "   ✓ $*"; }
# problems_from < <(command): every line the command prints is a problem.
problems_from() { local l; while IFS= read -r l; do [ -n "$l" ] && problem "$l"; done; return 0; }
# Public Ethereum networks: on these nothing of the launch's checks can be relaxed.
is_public_l1() { case "$1" in 1|11155111|17000|560048) return 0 ;; *) return 1 ;; esac; }

# launch_settings: config/launch.env (after chain.env) and what must hold for every launch step.
launch_settings() {
  set -a; # shellcheck disable=SC1091
  . "$TESTNET_DIR/config/launch.env"; set +a
  [[ "$EDMA_SAFE_THRESHOLD" =~ ^[1-9][0-9]?$ ]] || problem "EDMA_SAFE_THRESHOLD must be a number of owners (1 or more), got: $EDMA_SAFE_THRESHOLD"
  if [ "$EDSD_TRANSFERS" = closed ]; then fine "USDvf launches closed (D-30)"
  else problem "EDSD_TRANSFERS=$EDSD_TRANSFERS: USDvf launches closed (decision D-30). Opening is a later decision of the owners: their Safe calls openTransfers()"; fi
}
# launch_check_chains: both chains answer, with the ids this launch is for. The L1 id is the one
# step 01 recorded (EDMA_L1_EXPECT_CHAIN_ID on the Mac host: 11155111 unless a test says otherwise).
launch_check_chains() {
  local l1 l2
  l1="$(chain_id_of "$L1_HOST_PORT")"; l2="$(chain_id_of "$L2_HOST_PORT")"
  if [ "$l1" = "${EDMA_L1_EXPECT_CHAIN_ID:-$L1_CHAIN_ID}" ]; then fine "L1 is chain $l1 (127.0.0.1:$L1_HOST_PORT)"
  else problem "the L1 on 127.0.0.1:$L1_HOST_PORT answers chain '${l1:-nothing}', expected ${EDMA_L1_EXPECT_CHAIN_ID:-$L1_CHAIN_ID}"; fi
  if [ "$l2" = "$L2_CHAIN_ID" ]; then fine "L2 is chain $l2 (127.0.0.1:$L2_HOST_PORT)"
  else problem "the L2 on 127.0.0.1:$L2_HOST_PORT answers chain '${l2:-nothing}', expected $L2_CHAIN_ID (is the chain up? step 04)"; fi
}
# launch_check_roles <ROLE>...: the roles a step needs are set, non-zero, and none is the EDMA
# deployer (its key ends the launch with no power); the Safe owners are set and pairwise distinct.
launch_check_roles() {
  local owners r; owners="$(safe_owner_roles)"
  [ -n "$owners" ] || problem "roles.env names no Safe owner (SAFE_OWNER_1_ADDRESS, SAFE_OWNER_2_ADDRESS, …)"
  # shellcheck disable=SC2086
  problems_from < <(role_problems EDMA_DEPLOYER "$@" $owners)
  for r in "$@"; do problems_from < <(distinct_problems EDMA_DEPLOYER "$r"); done
  # shellcheck disable=SC2086
  problems_from < <(distinct_problems EDMA_DEPLOYER $owners)
  # shellcheck disable=SC2086
  [ "$EDMA_SAFE_THRESHOLD" -le "$(wc -w <<< "$owners")" ] 2>/dev/null || problem "EDMA_SAFE_THRESHOLD $EDMA_SAFE_THRESHOLD is more than the $(wc -w <<< "$owners" | tr -d ' ') Safe owner(s) of roles.env"
}
# safe_owner_addresses: the addresses of safe_owner_roles, in order.
safe_owner_addresses() { local r v; for r in $(safe_owner_roles); do v="${r}_ADDRESS"; printf '%s ' "${!v}"; done; }
# launch_check_balance <label> <port> <address> <minimum ETH>
launch_check_balance() {
  local b; b="$(balance_of "$2" "$3")"
  if [ -z "$b" ]; then problem "$1: balance unreadable on 127.0.0.1:$2"
  elif wei_hex_ge_eth "$b" "$4"; then fine "$1 holds $(wei_hex_as_eth "$b") ETH (≥ $4)"
  else problem "$1 holds $(wei_hex_as_eth "$b") ETH, less than $4: fund $3"; fi
}

# launch_check_deployer_funds: the EDMA deployer holds, on L1, the gas reserve — plus the L2
# deposit as long as its L2 balance is below the minimum (the deposit is made once).
launch_check_deployer_funds() {
  local l2 need="$EDMA_LAUNCH_L1_GAS_ETH"
  l2="$(balance_of "$L2_HOST_PORT" "$EDMA_DEPLOYER_ADDRESS")"
  if [ -z "$l2" ]; then problem "the EDMA deployer's balance on L2 is unreadable (127.0.0.1:$L2_HOST_PORT)"; return 0; fi
  if wei_hex_ge_eth "$l2" "$EDMA_LAUNCH_L2_MIN_ETH"; then fine "the EDMA deployer holds $(wei_hex_as_eth "$l2") ETH on L2 (≥ $EDMA_LAUNCH_L2_MIN_ETH): no deposit needed"
  else need="$(awk -v a="$EDMA_LAUNCH_L1_GAS_ETH" -v b="$EDMA_LAUNCH_L2_DEPOSIT_ETH" 'BEGIN { print a + b }')"; fi
  launch_check_balance "the EDMA deployer on L1" "$L1_HOST_PORT" "$EDMA_DEPLOYER_ADDRESS" "$need"
}

# launch_gate <step> <--send or nothing> <fingerprint>: after the checks. Problems: stop. Without
# --send: record the dry run and stop (exit 0). With --send: only after a dry run of the same
# inputs; then the EDMA deployer's key is typed and must be the key of EDMA_DEPLOYER_ADDRESS.
launch_gate() {
  local step="$1" send="$2" fp="$3" stamp="$RUN_DIR/edma/launch-$1.dry-run" why got
  [ "$LAUNCH_PROBLEMS" -eq 0 ] || die "$LAUNCH_PROBLEMS problem(s) above: nothing was sent"
  if [ "$send" != "--send" ]; then
    mkdir -p "$RUN_DIR/edma"; printf '%s\n%s\n' "$fp" "$(date +%s)" > "$stamp"
    echo; echo "DRY RUN OK (step $step): nothing was sent. To send: the same command with --send (within $EDMA_LAUNCH_DRY_RUN_MAX_AGE s, inputs unchanged)."
    exit 0
  fi
  why="$(stamp_problem "$stamp" "$fp" "$EDMA_LAUNCH_DRY_RUN_MAX_AGE" "$(date +%s)")"
  [ -z "$why" ] || die "$why"
  load_role_key EDMA_DEPLOYER_KEY EDMA_DEPLOYER "EDMA deployer"
  why="$(launch_key_problem "$EDMA_DEPLOYER_KEY")"; [ -z "$why" ] || die "$why: nothing was sent"
  case "$EDMA_DEPLOYER_KEY" in 0x*) ;; *) EDMA_DEPLOYER_KEY="0x$EDMA_DEPLOYER_KEY" ;; esac
  # The address of the key, computed in a container without a network; the key goes by NAME.
  got="$(docker run --rm --network none -v edma-contracts-work:/deps:ro -e NODE_PATH=/deps/node_modules -e EDMA_DEPLOYER_KEY "$NODE_IMAGE" \
    node -e 'process.stdout.write(new (require("ethers").Wallet)(process.env.EDMA_DEPLOYER_KEY).address)')" || die "could not derive the address of the key: nothing was sent"
  same_address "$got" "$EDMA_DEPLOYER_ADDRESS" || die "the key that was typed belongs to $got, not to EDMA_DEPLOYER_ADDRESS $EDMA_DEPLOYER_ADDRESS: nothing was sent"
  fine "the key is the key of EDMA_DEPLOYER_ADDRESS"
}
# files_fingerprint <file>...: sha256 of each file that exists (its name when it does not).
files_fingerprint() { local f; for f in "$@"; do if [ -f "$f" ]; then shasum -a 256 < "$f" | cut -d' ' -f1; else echo "absent:$f"; fi; done; }
