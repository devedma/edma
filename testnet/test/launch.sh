#!/bin/bash
# Validates the LAUNCH variant of the EDMA steps (scripts/05-edma-deploy.sh, 06-handover.sh,
# launch-safe.sh with no key file; scripts/launch-lib.sh) WITHOUT a chain and WITHOUT Docker.
# Needs bash, jq, grep, sed, awk, shasum, curl; python3 when present (the dry runs against a
# stand-in JSON-RPC on loopback, test/fake-rpc.py — skipped with a notice when it is missing).
# Style of test/validate.sh: checks, then a mutation self-test.
#
#   bash testnet/test/launch.sh [--no-selftest]
#
#   1. the pure helpers: the L1→L2 address alias (vectors), the L2 ProxyAdmin owner rule for a
#      Safe as L1 owner, getOwners/getThreshold answers decoded, a Safe that is not the one
#      announced (no code, threshold, a missing owner, an unexpected owner), zero / missing /
#      repeated role addresses, the dry-run stamp, the shape of a typed key
#   2. the wiring: the launch mounts roles.env alone into containers, the key prompt is silent,
#      the launch has a wallet for the EDMA deployer only, the hand-over is never executed on the
#      launch, step 06 runs the existing Transaction Builder checker, the sign sheet sends nothing,
#      the admin delay has no default, the test EDM leaves the deployer
#   3. the dry run of step 05 and of the Safe step, run for real against the stand-in RPC with a
#      stand-in `docker` that fails if a dry run calls it: accepted when everything is right;
#      refused for a wrong L1 / L2 chain id, a zero address, a role that is the deployer, a Safe
#      with another threshold or owner set or without code, an unset admin delay, USDvf open, an
#      unfunded deployer, L2 gas money for an unknown role; --send refused without a dry run, after changed inputs, with something
#      that is not a key, and with a key of another address — whose text never reaches a command line
#   4. every script parses (bash -n)
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMPROOT="${TMPDIR:-/tmp}"

A() { printf '0x%040x' "$1"; }          # a fixture address
W() { printf '%064x' "$1"; }            # one ABI word
owners_answer() { local o out; out="0x$(W 32)$(W $#)"; for o in "$@"; do out="$out$(printf '%024d' 0)${o#0x}"; done; printf '%s' "$out"; }

validate() { # <testnet dir> → prints findings, returns the number of failures
  local root="$1" fails=0
  no() { echo "  ✗ $*"; fails=$((fails + 1)); }
  ok() { echo "  ✓ $*"; }
  local t; t="$(mktemp -d "$TMPROOT/edma-launch-test.XXXXXX")"

  # 1. pure helpers
  ( . "$root/scripts/launch-lib.sh"
    says() { local want="$1" got; shift; got="$("$@")"; grep -q -- "$want" <<< "$got"; }   # no pipe: grep -q would close it early (pipefail)
    [ "$(alias_l1_address "$(A 0)")" = 0x1111000000000000000000000000000000001111 ] || exit 1
    [ "$(alias_l1_address 0xFFfFfFffFFfffFFfFFfFFFFFffFFFffffFfFFFfF)" = 0x1111000000000000000000000000000000001110 ] || exit 2
    [ "$(alias_l1_address 0x1234567890abcdefABCDEF1234567890abcdef12)" = 0x2345567890abcdefabcdef1234567890abce0023 ] || exit 3
    [ "$(alias_l1_address 0xeeeeffffffffffffffffffffffffffffffffeeef)" = "$(A 0)" ] || exit 4
    alias_l1_address 0x12 >/dev/null 2>&1 && exit 5
    safe=0x1234567890abcdefABCDEF1234567890abcdef12; al=0x2345567890abcdefabcdef1234567890abce0023
    [ -z "$(l2_owner_problem "$safe" 0x6080 "$al")" ] || exit 6
    [ -z "$(l2_owner_problem "$safe" 0x6080 0x2345567890ABCDEFABCDEF1234567890ABCE0023)" ] || exit 7
    says "is not set.*$al" l2_owner_problem "$safe" 0x6080 "" || exit 8
    says "but the alias of the L1 owner Safe" l2_owner_problem "$safe" 0x6080 "$safe" || exit 9
    [ -z "$(l2_owner_problem "$safe" 0x "")" ] && [ -z "$(l2_owner_problem "$safe" 0x "$safe")" ] || exit 10
    own="$(owners_answer "$(A 1)" "$(A 2)" "$(A 3)")"; thr="0x$(W 2)"
    [ "$(abi_small_uint "$thr")" = 2 ] && [ "$(abi_address_list "$own" | wc -l | tr -d ' ')" = 3 ] || exit 11
    abi_address_list "0x$(W 32)$(W 3)$(W 1)" >/dev/null 2>&1 && exit 12        # three announced, one present
    abi_small_uint "0x$(printf 'f%.0s' $(seq 1 64))" >/dev/null 2>&1 && exit 13
    [ -z "$(safe_problems Safe 0x60 "$thr" "$own" 2 "$(A 1)" "$(A 2)" "$(A 3)")" ] || exit 14
    [ -z "$(safe_problems Safe 0x60 "$thr" "$own" 2 "$(A 3)" "$(A 1)" "$(A 2)")" ] || exit 15   # a set, not a list
    says "has no code" safe_problems Safe 0x "$thr" "$own" 2 "$(A 1)" || exit 16
    says "has threshold 2, expected 3" safe_problems Safe 0x60 "$thr" "$own" 3 "$(A 1)" "$(A 2)" "$(A 3)" || exit 17
    says "$(A 9) (a SAFE_OWNER_n_ADDRESS of roles.env) is not an owner" safe_problems Safe 0x60 "$thr" "$own" 2 "$(A 1)" "$(A 2)" "$(A 9)" || exit 18
    says "its owner $(A 3) is not a SAFE_OWNER_n_ADDRESS" safe_problems Safe 0x60 "$thr" "$own" 2 "$(A 1)" "$(A 2)" || exit 19
    says "does not answer getThreshold" safe_problems Safe 0x60 0x "$own" 2 "$(A 1)" || exit 20
    says "does not answer getOwners" safe_problems Safe 0x60 "$thr" 0x 2 "$(A 1)" || exit 21
    X_ADDRESS="$(A 7)"; Y_ADDRESS="$(A 0)"; Z_ADDRESS=0x12; V_ADDRESS="$(A 7)"
    [ -z "$(role_problems X)" ] || exit 22
    says "zero address" role_problems Y && says "not an address" role_problems Z && says "not set" role_problems NONE || exit 23
    says "V_ADDRESS repeats" distinct_problems X V || exit 24
    [ -z "$(distinct_problems X Y)" ] || exit 25
    printf '%s\n%s\n' abc 1000 > "$t/stamp"
    [ -z "$(stamp_problem "$t/stamp" abc 60 1030)" ] || exit 26
    says "no dry run yet" stamp_problem "$t/none" abc 60 1030 || exit 27
    says "inputs changed" stamp_problem "$t/stamp" abd 60 1030 || exit 28
    says "older than" stamp_problem "$t/stamp" abc 60 1100 || exit 29
    [ -z "$(launch_key_problem "$(W 5)")" ] && [ -z "$(launch_key_problem "0x$(W 5)")" ] || exit 30
    [ -n "$(launch_key_problem abc)" ] && [ -n "$(launch_key_problem "$(W 5)0")" ] && [ -n "$(launch_key_problem "")" ] || exit 31
    is_public_l1 11155111 && is_public_l1 1 && ! is_public_l1 7409 || exit 33
    exit 0
  ) && ok "launch-lib.sh: alias, L2 owner rule, Safe answers, role checks, dry-run stamp, key shape" || no "launch-lib.sh: pure helper test $? failed"

  # 2. wiring
  local l="$root/scripts/lib.sh" s5="$root/scripts/05-edma-deploy.sh" s6="$root/scripts/06-handover.sh" js="$root/smoke"
  grep -q 'if is_launch; then secrets=(-v "$SECRETS_DIR/roles.env":/secrets/roles.env:ro); fi' "$l" \
    && ok "launch: containers get roles.env alone, not the secrets directory" || no "scripts/lib.sh mounts the whole secrets directory on the launch"
  grep -q 'read -r -s -p "$3 private key (not echoed): " __key' "$l" && grep -q 'is_launch() { \[ ! -f "$SECRETS_DIR/keys.env" \]; }' "$l" \
    && ok "the key prompt is silent; a launch is a run without a key file" || no "scripts/lib.sh: the key prompt echoes, or is_launch is not 'no keys.env'"
  grep -q 'if (role !== "EDMA_DEPLOYER" || !key) throw new Error' "$js/lib.js" && grep -q 'if (w.address !== address(role)) throw new Error' "$js/lib.js" \
    && ok "launch: a wallet for the EDMA deployer only, and only if the key is that address's" || no "smoke/lib.js: the launch hands out a wallet for another role or an unchecked key"
  awk '/handover-pending.json/ { p = NR } /^    return null;$/ { if (p && !r) r = NR } /return safeExec\(/ { e = NR } END { exit !(p && r && e && p < r && r < e) }' "$js/handover.js" \
    && grep -q 'if (!receipt) return; // launch' "$js/handover.js" \
    && ok "the hand-over is written and validated, never executed, on the launch" || no "smoke/handover.js would execute the hand-over on the launch"
  grep -q 'node /script/ops/txbuilder-check.js --chain-id "$L2_CHAIN_ID" --safe "$SAFE_ADDR" /b/safe-handover.txbuilder.json' "$s6" \
    && grep -q '|| die "the batch file is not valid"' "$s6" \
    && ok "step 06 checks the hand-over file with the existing checker (chain 7410, the Safe)" || no "06-handover.sh does not run script/ops/txbuilder-check.js on the hand-over file"
  grep -Eq 'sendTransaction|[^a-zA-Z]send\(|safeExec' "$js/safe-sheet.js" && no "smoke/safe-sheet.js sends something" || ok "the sign sheet is read-only"
  grep -q 'if (c.launch) throw new Error("the launch has no owner keys' "$js/safe-sheet-exec.js" && grep -q 'if (!c.launch) throw new Error("launch-safe.js is the launch' "$js/launch-safe.js" \
    && ok "the rehearsal's owner-key script refuses the launch; the launch's Safe step refuses the rehearsal" || no "safe-sheet-exec.js / launch-safe.js run in the wrong kind of run"
  grep -q '^EDMA_LAUNCH_ADMIN_DELAY="${EDMA_LAUNCH_ADMIN_DELAY:-}"$' "$root/config/launch.env" \
    && ok "the launch's admin delay has no default (the owner decides)" || no "config/launch.env gives EDMA_LAUNCH_ADMIN_DELAY a default"
  grep -q -- '--env "TEST_EDM_OWNER_ADDRESS=$EDMA_L1_SAFE_ADDRESS" --env "TEST_EDM_HOLDER_ADDRESS=$EDMA_TEST_EDM_HOLDER_ADDRESS"' "$s5" \
    && ok "the test EDM's owner is the Safe on L1, its supply goes to the holder" || no "05-edma-deploy.sh does not hand the test EDM to the Safe on L1 / the holder"
  grep -q '^#EDMA_ADMIN_SAFE_ADDRESS=' "$root/.env.example" && grep -q '^EDMA_L1_SAFE_ADDRESS=0x0\{40\}$' "$root/.env.example" \
    && ok ".env.example: the launch's Safe addresses" || no ".env.example lacks the launch's Safe addresses"

  # 3. the dry runs, for real (the self-test skips them for a copy the checks above already rejected)
  if [ "${LAUNCH_TEST_FAST:-0}" = 1 ] && [ "$fails" -gt 0 ]; then :
  elif ! command -v python3 >/dev/null 2>&1; then
    echo "  · python3 not found: the dry runs against the stand-in RPC were SKIPPED"
  else
    local dep gua tre ope red asf lsf hol o1 o2 o3 bri mes own3 own2x eth1 key
    dep="$(A 209)"; gua="$(A 162)"; tre="$(A 163)"; ope="$(A 164)"; red="$(A 165)"; hol="$(A 166)"
    asf="$(A 90)"; lsf="$(A 91)"; o1="$(A 1)"; o2="$(A 2)"; o3="$(A 3)"; bri="$(A 177)"; mes="$(A 178)"
    own3="$(owners_answer "$o1" "$o2" "$o3")"; own2x="$(owners_answer "$o1" "$o2" "$(A 9)")"; eth1=0xde0b6b3a7640000
    jq -n --arg dep "$dep" --arg asf "$asf" --arg lsf "$lsf" --arg bri "$bri" --arg mes "$mes" --arg own3 "$own3" --arg own2x "$own2x" \
      --arg t2 "0x$(W 2)" --arg t1 "0x$(W 1)" --arg eth1 "$eth1" '
      def l1(id; safecode; bal): {chainId: id, code: ({($bri): "0x60", ($mes): "0x60"} + (if safecode then {($lsf): "0x60"} else {} end)),
        balance: {($dep): bal}, call: {(($lsf) + ":0xe75235b8"): $t2, (($lsf) + ":0xa0e67e2b"): $own3}};
      def l2(id; code; thr; owners): {chainId: id, code: (if code then {($asf): "0x60"} else {} end), balance: {},
        call: {(($asf) + ":0xe75235b8"): thr, (($asf) + ":0xa0e67e2b"): owners}};
      { l1_ok: l1(11155111; true; $eth1), l1_mainnet: l1(1; true; $eth1), l1_poor: l1(11155111; true; "0x2386f26fc10000"),
        l1_nosafe: l1(11155111; false; $eth1), l1_private: l1(7409; false; $eth1),
        l2_ok: l2(7410; true; $t2; $own3), l2_devnet: l2(741; true; $t2; $own3), l2_thr1: l2(7410; true; $t1; $own3),
        l2_owner: l2(7410; true; $t2; $own2x), l2_nocode: l2(7410; false; $t2; $own3),
        l1_gas: l1(11155111; true; "0x214e8348c4f0000"), l2_funded: (l2(7410; true; $t2; $own3) | .balance = {($dep): "0x2c68af0bb140000"}) }' > "$t/scenarios.json"
    python3 "$root/test/fake-rpc.py" "$t/scenarios.json" "$t/ports" & local server=$!
    local i; for i in $(seq 1 50); do [ -s "$t/ports" ] && break; sleep 0.1; done
    if [ ! -s "$t/ports" ]; then no "the stand-in RPC did not start"; else
      port() { awk -v n="$1" '$1 == n { print $2 }' "$t/ports"; }
      mkdir -p "$t/shim"
      printf '%s\n' '#!/bin/bash' "printf '%s\\n' \"\$*\" >> \"$t/docker.log\"" \
        "case \" \$* \" in *' --network none '*'node -e '*) printf '%s' '$(A 238)'; exit 0 ;; esac" \
        'echo "stand-in docker: called by a run that must not need Docker" >&2; exit 97' > "$t/shim/docker"; chmod 755 "$t/shim/docker"
      roles() { # [NAME=VALUE]... : the launch's roles.env, with changes
        { for r in EDMA_DEPLOYER:$dep EDMA_GUARDIAN:$gua EDMA_TREASURY:$tre EDMA_OPERATOR:$ope EDMA_REDEEMER:$red EDMA_TEST_EDM_HOLDER:$hol KEEPER:$(A 167) \
            EDMA_ADMIN_SAFE:$asf EDMA_L1_SAFE:$lsf SAFE_OWNER_1:$o1 SAFE_OWNER_2:$o2 SAFE_OWNER_3:$o3; do echo "${r%%:*}_ADDRESS=${r##*:}"; done; } > "$t/secrets/roles.env"
        local c; for c in "$@"; do grep -v "^${c%%=*}=" "$t/secrets/roles.env" > "$t/r" || true; mv "$t/r" "$t/secrets/roles.env"; case "$c" in *=) ;; *) echo "$c" >> "$t/secrets/roles.env" ;; esac; done
      }
      fresh() { # a launch installation: no keys.env; run directory as after step 04
        [ -d "$t/secrets" ] && rm -r "$t/secrets"; [ -d "$t/run" ] && rm -r "$t/run"
        mkdir -p "$t/secrets" "$t/run/config" "$t/run/edma"; : > "$t/docker.log"
        jq -n --arg b "$bri" --arg m "$mes" '{L1StandardBridgeProxy: $b, L1CrossDomainMessengerProxy: $m}' > "$t/run/config/l1.json"
        echo "L1_CHAIN_ID=${1:-11155111}" > "$t/run/l1.env"; roles
      }
      run() { # <script> <l1 scenario> <l2 scenario> <stdin text> [NAME=VALUE]... [--send] → exit code; output in $t/out
        local script="$1" s1="$2" s2="$3" input="$4" args=() envs=(); shift 4
        while [ $# -gt 0 ]; do case "$1" in --*) args+=("$1") ;; *) envs+=("$1") ;; esac; shift; done
        ( unset EDMA_LAUNCH_ADMIN_DELAY EDSD_TRANSFERS EDMA_L1_EXPECT_CHAIN_ID EDMA_REHEARSAL_L1_SAFE_UNCHECKED EDMA_ADMIN_SAFE_ADDRESS EDMA_L1_EDM_ADDRESS EDMA_SAFE_THRESHOLD EDMA_LAUNCH_L2_ROLE_GAS
          export EDMA_SECRETS_DIR="$t/secrets" EDMA_RUN_DIR="$t/run" L1_HOST_PORT="$(port "$s1")" L2_HOST_PORT="$(port "$s2")" PATH="$t/shim:$PATH" EDMA_LAUNCH_ADMIN_DELAY=3600
          [ "${#envs[@]}" -eq 0 ] || export "${envs[@]}"
          printf '%s\n' "$input" | bash "$root/scripts/$script" ${args[@]+"${args[@]}"} ) > "$t/out" 2>&1; echo $?
      }
      refused() { # <label> <expected message> <run arguments…>: non-zero, the message, and "nothing was sent"
        local label="$1" msg="$2" rc; shift 2
        rc="$(run "$@")"
        if [ "$rc" != 0 ] && grep -q -- "$msg" "$t/out" && ! grep -q "DRY RUN OK" "$t/out"; then ok "refused: $label"
        else no "NOT refused ($label): exit $rc, expected '$msg' — $(tail -2 "$t/out" | tr '\n' ' ' | cut -c1-200)"; fi
      }
      fresh
      [ "$(run 05-edma-deploy.sh l1_ok l2_ok "")" = 0 ] && grep -q "DRY RUN OK (step 05)" "$t/out" && [ -s "$t/run/edma/launch-05.dry-run" ] && [ ! -s "$t/docker.log" ] \
        && ok "step 05, launch: the dry run passes with the right chains, roles, Safes and funds, sends nothing, needs no Docker" \
        || no "step 05 dry run failed on correct inputs (or called docker): $(tail -3 "$t/out" | tr '\n' ' ' | cut -c1-300)"
      refused "--send with something that is not a key" "not a private key" 05-edma-deploy.sh l1_ok l2_ok "abc" --send
      [ ! -s "$t/docker.log" ] || no "a refused key reached docker"
      key="$(W 5)"
      refused "--send with the key of another address" "belongs to $(A 238), not to EDMA_DEPLOYER_ADDRESS" 05-edma-deploy.sh l1_ok l2_ok "$key" --send
      grep -q "nothing was sent" "$t/out" || no "a wrong key did not stop with 'nothing was sent'"
      grep -q -- "-e EDMA_DEPLOYER_KEY " "$t/docker.log" && ! grep -q "$key" "$t/docker.log" && ! grep -q "$key" "$t/out" \
        && ok "the typed key goes to the container by name: its text is on no command line and in no output" || no "the typed key appeared on a command line or in the output"
      roles "EDMA_TREASURY_ADDRESS=$(A 99)"
      refused "--send after roles.env changed since the dry run" "inputs changed since the dry run" 05-edma-deploy.sh l1_ok l2_ok "$key" --send
      fresh
      refused "--send without a dry run" "no dry run yet" 05-edma-deploy.sh l1_ok l2_ok "$key" --send
      refused "an L2 that is not chain 7410" "answers chain '741', expected 7410" 05-edma-deploy.sh l1_ok l2_devnet ""
      refused "an L1 that is not the expected chain" "answers chain '1', expected 11155111" 05-edma-deploy.sh l1_mainnet l2_ok ""
      refused "an admin Safe with another threshold" "has threshold 1, expected 2" 05-edma-deploy.sh l1_ok l2_thr1 ""
      refused "an admin Safe with another owner" "is not an owner" 05-edma-deploy.sh l1_ok l2_owner ""
      refused "an admin Safe address without code" "the admin Safe on L2 $asf has no code" 05-edma-deploy.sh l1_ok l2_nocode ""
      refused "a Safe on L1 without code" "the Safe on L1 $lsf has no code" 05-edma-deploy.sh l1_nosafe l2_ok ""
      refused "the Safe on L1 unchecked on a public L1" "the Safe on L1 $lsf has no code" 05-edma-deploy.sh l1_nosafe l2_ok "" EDMA_REHEARSAL_L1_SAFE_UNCHECKED=1
      refused "an unfunded EDMA deployer" "less than 0.4" 05-edma-deploy.sh l1_poor l2_ok ""
      refused "a deployer with the gas money but not the L2 deposit still to make" "less than 0.4" 05-edma-deploy.sh l1_gas l2_ok ""
      [ "$(run 05-edma-deploy.sh l1_gas l2_funded "")" = 0 ] && grep -q "no deposit needed" "$t/out" && grep -q "DRY RUN OK" "$t/out" \
        && ok "once the deposit is on L2, only the L1 gas reserve is asked for" || no "step 05 asks for the L2 deposit again after it was made: $(tail -2 "$t/out" | tr '\n' ' ' | cut -c1-200)"
      refused "a deployer without the L1 gas reserve" "less than 0.1" 05-edma-deploy.sh l1_poor l2_funded ""
      refused "L2 gas money for a role roles.env does not name" "NOBODY_ADDRESS is not set" 05-edma-deploy.sh l1_ok l2_ok "" "EDMA_LAUNCH_L2_ROLE_GAS=SAFE_OWNERS:0.005 NOBODY:0.01"
      refused "L2 gas money that is not ROLE:ETH" "is not ROLE:ETH" 05-edma-deploy.sh l1_ok l2_ok "" "EDMA_LAUNCH_L2_ROLE_GAS=KEEPER=1"
      refused "no admin delay decided" "EDMA_LAUNCH_ADMIN_DELAY is not set" 05-edma-deploy.sh l1_ok l2_ok "" EDMA_LAUNCH_ADMIN_DELAY=
      refused "USDvf open at launch" "USDvf launches closed" 05-edma-deploy.sh l1_ok l2_ok "" EDSD_TRANSFERS=open
      roles "EDMA_OPERATOR_ADDRESS=$(A 0)"
      refused "a zero role address" "EDMA_OPERATOR_ADDRESS is the zero address" 05-edma-deploy.sh l1_ok l2_ok ""
      roles "EDMA_REDEEMER_ADDRESS=$dep"
      refused "a role that is the deployer" "EDMA_REDEEMER_ADDRESS repeats the address of another role" 05-edma-deploy.sh l1_ok l2_ok ""
      roles "EDMA_ADMIN_SAFE_ADDRESS="
      refused "step 05 before the admin Safe exists" "EDMA_ADMIN_SAFE_ADDRESS is not set" 05-edma-deploy.sh l1_ok l2_ok ""
      [ "$(run launch-safe.sh l1_ok l2_ok "")" = 0 ] && grep -q "DRY RUN OK (step safe)" "$t/out" && grep -q "2 of 3" "$t/out" \
        && ok "the Safe step: the dry run passes before the Safe exists" || no "launch-safe.sh dry run failed: $(tail -2 "$t/out" | tr '\n' ' ' | cut -c1-200)"
      roles
      refused "the Safe step when roles.env already names the Safe" "already names EDMA_ADMIN_SAFE_ADDRESS" launch-safe.sh l1_ok l2_ok ""
      fresh 7409
      refused "a private L1 without the Safe on L1" "the Safe on L1 $lsf has no code" 05-edma-deploy.sh l1_private l2_ok ""
      [ "$(run 05-edma-deploy.sh l1_private l2_ok "" EDMA_REHEARSAL_L1_SAFE_UNCHECKED=1)" = 0 ] && grep -q "is NOT checked" "$t/out" \
        && ok "a rehearsal of the launch on a private L1 may leave the Safe on L1 unchecked, and says so" || no "EDMA_REHEARSAL_L1_SAFE_UNCHECKED=1 does not work on a private L1"
      touch "$t/secrets/keys.env"
      [ "$(run launch-safe.sh l1_ok l2_ok "")" != 0 ] && grep -q "is the launch's step" "$t/out" && ok "refused: the Safe step in a rehearsal (a key file exists)" || no "launch-safe.sh ran with a keys.env"
    fi
    kill "$server" 2>/dev/null; wait "$server" 2>/dev/null
  fi

  # 4. syntax
  local f bad=0
  for f in "$root"/scripts/launch-lib.sh "$root"/scripts/launch-safe.sh "$root"/scripts/05-edma-deploy.sh "$root"/scripts/06-handover.sh "$root"/scripts/lib.sh "$root"/scripts/safe-batch.sh "$root"/test/launch.sh; do
    bash -n "$f" 2>/dev/null || { no "bash -n: ${f#$root/}"; bad=1; }
  done
  [ "$bad" -eq 0 ] && ok "shell scripts parse"
  rm -r "$t"
  return "$fails"
}

echo "== testnet: the launch variant of steps 05 / 06 / safe"
validate "$HERE"; rc=$?
[ "$rc" -eq 0 ] && echo "RESULT: OK" || echo "RESULT: $rc failure(s)"

if [ "${1:-}" != "--no-selftest" ]; then
  echo; echo "== self-test: each broken copy must be rejected"
  st=0; n=0
  copy() { local d; d="$(mktemp -d "$TMPROOT/edma-launch-mut.XXXXXX")"; ( cd "$HERE" && tar cf - --exclude .secrets --exclude .run --exclude '.run.old.*' --exclude '.run.final-*' --exclude mac-host . ) | ( cd "$d" && tar xf - ); echo "$d"; }
  d="$(copy)"; if validate "$d" >/dev/null 2>&1; then echo "  ✓ an unmodified copy passes"; else echo "  ✗ an unmodified copy FAILS: the self-test proves nothing"; st=$((st + 1)); fi; rm -r "$d"
  mutate() { # label, command run inside the copy
    local d; d="$(copy)"; n=$((n + 1))
    ( cd "$d" && eval "$2" )
    if LAUNCH_TEST_FAST=1 validate "$d" >/dev/null 2>&1; then echo "  ✗ NOT detected: $1"; st=$((st + 1)); else echo "  ✓ detected: $1"; fi
    rm -r "$d"
  }
  L=scripts/launch-lib.sh
  mutate "the alias offset is wrong"                "sed -i.bak -E 's/off=1111000000000000000000000000000000001111/off=1111000000000000000000000000000000001112/' $L"
  mutate "a Safe as L1 owner treated as a plain account" "sed -i.bak -E 's/^  case \"\\\$code\" in 0x\\|\"\"\\) return 0 ;; esac\$/  case \"\$code\" in *) return 0 ;; esac/' $L"
  mutate "the Safe's threshold is not compared"     "sed -i.bak -E 's/^  \\[ \"\\\$got_thr\" = \"\\\$want_thr\" \\] \\|\\| echo/  : || echo/' $L"
  mutate "a missing Safe owner is accepted"         "sed -i.bak -E 's/grep -qx \"\\\$\\(lc \"\\\$o\"\\)\" <<< \"\\\$got_owners\" \\|\\| echo/true || echo/' $L"
  mutate "an unexpected Safe owner is accepted"     "sed -i.bak -E 's/\\*\\) echo \"\\\$label: its owner/*) : \"\$label: its owner/' $L"
  mutate "an address without code passes as a Safe" "sed -i.bak -E 's/0x\\|\"\"\\) echo \"\\\$label has no code/NOCODE) echo \"\$label has no code/' $L"
  mutate "a zero role address is accepted"          "sed -i.bak -E 's/elif same_address \"\\\$v\" \"\\\$ZERO_ADDRESS\"; then echo/elif false; then echo/' $L"
  mutate "a role may be the deployer"               "sed -i.bak -E 's/^  for r in \"\\\$@\"; do problems_from/  for r in; do problems_from/' $L"
  mutate "a wrong L2 chain id is accepted"          "sed -i.bak -E 's/if \\[ \"\\\$l2\" = \"\\\$L2_CHAIN_ID\" \\]; then fine/if true; then fine/' $L"
  mutate "a wrong L1 chain id is accepted"          "sed -i.bak -E 's/if \\[ \"\\\$l1\" = \"\\\$\\{EDMA_L1_EXPECT_CHAIN_ID:-\\\$L1_CHAIN_ID\\}\" \\]; then fine/if true; then fine/' $L"
  mutate "--send without a dry run"                 "sed -i.bak -E 's/^  why=\"\\\$\\(stamp_problem .*/  why=\"\"/' $L"
  mutate "the stamp ignores changed inputs"         "sed -i.bak -E 's/^  \\[ \"\\\$got\" = \"\\\$fp\" \\] \\|\\| \\{/  true || {/' $L"
  mutate "the stamp never expires"                  "sed -i.bak -E 's/\\[ \\\$\\(\\( now - at \\)\\) -le \"\\\$max\" \\] \\|\\| echo/true || echo/' $L"
  mutate "the typed key's address is not compared"  "sed -i.bak -E 's/^  same_address \"\\\$got\" \"\\\$EDMA_DEPLOYER_ADDRESS\" \\|\\| die/  true || die/' $L"
  mutate "anything typed passes as a key"           "sed -i.bak -E 's/^  why=\"\\\$\\(launch_key_problem .*/  why=\"\"/' $L"
  mutate "the step sends by default (no dry run)"   "sed -i.bak -E 's/if \\[ \"\\\$send\" != \"--send\" \\]; then/if [ \"\$send\" = \"--never\" ]; then/' $L"
  mutate "USDvf open is accepted on the launch"     "sed -i.bak -E 's/^  else problem \"EDSD_TRANSFERS=/  else fine \"EDSD_TRANSFERS=/' $L"
  mutate "an unfunded deployer is accepted"         "sed -i.bak -E 's/^  else problem \"\\\$1 holds/  else fine \"\$1 holds/' $L"
  mutate "the admin delay falls back to the rehearsal's 60" "sed -i.bak -E 's/EDMA_LAUNCH_ADMIN_DELAY:-\\}/EDMA_LAUNCH_ADMIN_DELAY:-60}/' config/launch.env"
  mutate "the Safe on L1 can be left unchecked on Sepolia" "sed -i.bak -E 's/if ! is_public_l1 \"\\\$L1_CHAIN_ID\" && \\[/if [/' scripts/05-edma-deploy.sh"
  mutate "step 05 does not check the admin Safe"    "sed -i.bak -E '/check_safe \"the admin Safe on L2\"/d' scripts/05-edma-deploy.sh"
  mutate "the test EDM stays with the deployer"     "sed -i.bak -E 's/TEST_EDM_OWNER_ADDRESS=\\\$EDMA_L1_SAFE_ADDRESS/TEST_EDM_OWNER_ADDRESS=\$EDMA_DEPLOYER_ADDRESS/' scripts/05-edma-deploy.sh"
  mutate "the launch mounts the whole secrets directory" "sed -i.bak -E '/if is_launch; then secrets=/d' scripts/lib.sh"
  mutate "the key prompt echoes"                    "sed -i.bak -E 's/read -r -s -p/read -r -p/' scripts/lib.sh"
  mutate "the launch hands out any role's wallet"   "sed -i.bak -E 's/if \\(role !== \"EDMA_DEPLOYER\" \\|\\| !key\\) throw/if (!key) throw/' smoke/lib.js"
  mutate "the typed key is not matched to the role (Node)" "sed -i.bak -E '/if \\(w.address !== address\\(role\\)\\) throw/d' smoke/lib.js"
  mutate "the hand-over is executed on the launch"  "sed -i.bak -E 's/^    return null;\$/    \\/\\/ return null;/' smoke/handover.js"
  mutate "step 06 skips the checker"                "sed -i.bak -E '/txbuilder-check.js --chain-id/d' scripts/06-handover.sh"
  mutate "the sign sheet sends a transaction"       "echo 'c.wallet(\"EDMA_DEPLOYER\", c.l2).sendTransaction({});' >> smoke/safe-sheet.js"
  mutate "L2 gas money for a role nobody named"    "sed -i.bak -E 's/elif \\[ \"\\\$\\{entry%%:\\*\\}\" != SAFE_OWNERS \\]; then problems_from/elif false; then problems_from/' scripts/05-edma-deploy.sh"
  mutate "the Safe step makes a second Safe"        "sed -i.bak -E 's/^  problem \"roles.env already names EDMA_ADMIN_SAFE_ADDRESS/  fine \"roles.env already names EDMA_ADMIN_SAFE_ADDRESS/' scripts/launch-safe.sh"
  [ "$st" -eq 0 ] && echo "SELF-TEST: OK ($n mutations detected)" || echo "SELF-TEST: $st of $n mutation(s) NOT detected"
  rc=$((rc + st))
fi
exit $(( rc > 0 ? 1 : 0 ))
