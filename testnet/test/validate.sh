#!/bin/bash
# Validates the rehearsal's configuration WITHOUT a live chain. Needs bash, jq, grep, sed, awk.
#
#   bash testnet/test/validate.sh              check the committed files, then run the self-test
#   bash testnet/test/validate.sh --no-selftest
#
# What it checks (each is also proven to FAIL on a deliberately broken copy, see self-test):
#   1. versions.env: every image is pinned by version tag AND sha256 digest; no floating tag
#   2. compose.yaml: images only through those pins; every published port on 127.0.0.1; own
#      project and container names; no host port of the ops-bedrock devnet / Blockscout
#   3. config/chain.env: L2 chain id 7410; ADMIN_DELAY non-zero
#   4. the intent renders from the template; chain id 0x…1cf2; no dev accounts, no interop;
#      every role address is set, non-zero and DISTINCT
#   5. no key material in committed files (64-hex secrets, mnemonics, *_KEY= values);
#      .secrets/ and .run/ are git-ignored; .env.example holds only zero addresses
#   6. chain-registration entries (chain-registration/check.sh)
#   7. every shell script parses (bash -n)
#   8. compose.beacon.yaml (mode "beacon"): the L1, beacon node and validator images are pinned; op-node
#      reads the beacon API (no --l1.beacon.ignore) and gets the L1 chain config; the batcher posts
#      blobs by default; the replica has p2p disabled; container names edma-rehearsal-*
#   9. Gloas/Amsterdam on the beacon L1: geth's eth_estimateGas cap is lifted (--rpc.gascap 0 or
#      >= 100 M: op-deployer apply needs 55.5 M there), 01-l1-up.sh waits for the fork before step 2,
#      smoke/blob-check.js reads Gloas blocks (payload bid + /eth/v1/beacon/blobs)
#  10. calldata batches on the beacon L1 (EDMA_BATCHER_DA): 01-l1-up.sh records the batcher's data
#      availability and refuses an unknown one, 04-up.sh hands it to the batch check, and
#      smoke/blob-check.js checks calldata batches frame by frame (type 2, no blob, version 0)
#  11. Safe Transaction Builder files: the rehearsal builds them with the operator tools' module
#      (packages/contracts/script/ops/lib/txbuilder.js: the app's import rules and checksum) and the
#      hand-over executes the validated FILE, not a separate list of calls
#  12. the USDvf closed loop (decision D-30): scripts/lib.sh takes EDSD_TRANSFERS = closed (default)
#      or open and refuses anything else; 05 skips L1EDSD while closed; smoke.js has the Safe admit
#      the supplier while closed; smoke-bridge.js asserts the refused bridge-out
#      (RecipientNotParticipant of the L2StandardBridge); 07 relays USDvf withdrawals only when open;
#      smoke.js redeems (requestRedemption by the supplier, settleRedemption by the redeemer) and
#      checks the burn, the way out of the closed loop
#  13. the proposer is funded for a whole run (default ≥ 2 ETH in both L1 modes, EDMA_PROPOSER_FUNDING):
#      with the H9 0.5 ETH it ran dry after 18 games at the tips bid here and the relay never finished
# And, when a run exists (.secrets/roles.env, .run/config/*.json): the generated role file,
# rollup.json and genesis.json against the same rules.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Role addresses that must be pairwise distinct (the L2 ProxyAdmin owner may equal the L1 one).
DISTINCT_ROLES="L1_DEPLOYER L1_PROXY_ADMIN_OWNER SYSTEM_CONFIG_OWNER L1_GUARDIAN BATCHER PROPOSER CHALLENGER SEQUENCER FEE_RECIPIENT EDMA_DEPLOYER EDMA_GUARDIAN EDMA_TREASURY EDMA_OPERATOR EDMA_REDEEMER SAFE_OWNER_1 SAFE_OWNER_2 SAFE_OWNER_3 RELAYER KEEPER"
# Host ports of the ops-bedrock devnet, Blockscout and the explorer on the development machine.
TAKEN_PORTS="80 3000 4000 4001 4002 5052 6060 6061 6062 6545 6546 7060 7300 7301 7302 7432 7433 7545 8060 8545 8546 9000 9003 9545 9546"

# validate <root> : prints findings, returns the number of failures.
validate() {
  local root="$1" fails=0
  no() { echo "  ✗ $*"; fails=$((fails + 1)); }
  ok() { echo "  ✓ $*"; }

  # 1. image pins
  local n=0 line name value
  while IFS= read -r line; do
    case "$line" in ''|\#*) continue ;; esac
    name="${line%%=*}"; value="${line#*=}"; n=$((n + 1))
    if ! printf '%s' "$value" | grep -Eq '^[a-z0-9./_-]+:v?[0-9]+(\.[0-9]+){0,2}@sha256:[0-9a-f]{64}$'; then
      no "versions.env: $name is not pinned as <image>:<version>@sha256:<digest>: $value"
    fi
  done < "$root/versions.env"
  [ "$n" -ge 11 ] && ok "versions.env: $n images, each with a version tag and a sha256 digest" || no "versions.env: expected at least 11 images, found $n"

  # 2. compose
  local f
  for f in "$root/compose.yaml" "$root/compose.fork.yaml" "$root/compose.beacon.yaml"; do
    [ -f "$f" ] || { no "$(basename "$f") is missing"; continue; }
    if grep -E '^\s*image:' "$f" | grep -vEq 'image: \$\{[A-Z_]+_IMAGE\}$'; then no "$(basename "$f"): an image is not taken from versions.env"; fi
    while IFS= read -r line; do
      case "$line" in *'"127.0.0.1:'*) ;; *) no "$(basename "$f"): a port is not bound to 127.0.0.1: $line" ;; esac
    done < <(awk '/^    ports:/{p=1;next} p&&/^      - /{print;next} {p=0}' "$f")
  done
  for f in compose.yaml compose.beacon.yaml; do
    [ -f "$root/$f" ] || continue
    for name in $(grep -E '^\s*image: ' "$root/$f" | sed -E 's/.*\$\{([A-Z_]+)\}.*/\1/'); do
      grep -q "^$name=" "$root/versions.env" || no "$f uses $name, which versions.env does not define"
    done
  done
  grep -q '^name: edma-testnet-rehearsal$' "$root/compose.yaml" || no "compose.yaml: project name must be edma-testnet-rehearsal"
  if cat "$root/compose.yaml" "$root/compose.beacon.yaml" 2>/dev/null | grep -E 'container_name:' | grep -vq 'container_name: edma-rehearsal-'; then no "compose: a container name does not start with edma-rehearsal-"; fi
  local port
  for port in $(grep -E '^export [A-Z0-9_]+_HOST_PORT=' "$root/scripts/lib.sh" | sed -E 's/.*:-([0-9]+)\}.*/\1/'); do
    for name in $TAKEN_PORTS; do [ "$port" = "$name" ] && no "scripts/lib.sh: host port $port collides with the devnet"; done
  done
  [ "$fails" -eq 0 ] && ok "compose: pinned images only, ports on 127.0.0.1, own names, no devnet port"

  # 8. beacon mode
  local b="$root/compose.beacon.yaml"
  if [ ! -f "$b" ]; then no "compose.beacon.yaml is missing"
  else
    local bad8=0 opn
    opn="$(awk '/^  op-node:/{p=1;next} /^  [a-z0-9-]+:/{p=0} p' "$b")"
    grep -q -- '--l1.beacon=${OP_NODE_L1_BEACON_URL:-http://l1-bn:5052}' <<<"$opn" || { no "compose.beacon.yaml: op-node does not read the beacon node"; bad8=1; }
    grep -q -- '--l1.beacon.ignore' <<<"$opn" && { no "compose.beacon.yaml: op-node ignores the beacon API"; bad8=1; }
    grep -q -- '--rollup.l1-chain-config=' <<<"$opn" || { no "compose.beacon.yaml: op-node lacks --rollup.l1-chain-config (custom L1)"; bad8=1; }
    grep -q 'OP_BATCHER_DATA_AVAILABILITY_TYPE: ${BATCHER_DA_TYPE:-blobs}' "$b" || { no "compose.beacon.yaml: the batcher does not post blobs by default"; bad8=1; }
    awk '/^  replica-node:/{p=1;next} /^  [a-z0-9-]+:/{p=0} p' "$b" | grep -q -- '--p2p.disable' || { no "compose.beacon.yaml: the replica op-node has p2p enabled"; bad8=1; }
    for name in GETH_IMAGE LIGHTHOUSE_IMAGE GENESIS_GENERATOR_IMAGE; do grep -q "^$name=" "$root/versions.env" || { no "versions.env: $name (mode beacon) is missing"; bad8=1; }; done
    grep -Eq -- '^ +- --supernode$' "$b" || { no "compose.beacon.yaml: the beacon node is not a supernode (cannot serve whole blobs after Fulu)"; bad8=1; }
    [ "$bad8" -eq 0 ] && ok "compose.beacon.yaml: pinned L1 images, op-node on the beacon API, blobs by default, replica without p2p"
    # 9. Gloas/Amsterdam
    local bad9=0 gc
    gc="$(grep -v '^ *#' "$b" | grep -Eo -- '--rpc\.gascap \$\{L1_RPC_GASCAP:-[0-9]+\}|--rpc\.gascap [0-9]+' | grep -Eo '[0-9]+\}?$' | tr -d '}' | head -1)"
    if [ -z "$gc" ]; then no "compose.beacon.yaml: geth has no --rpc.gascap (default 50 M: op-deployer apply cannot be estimated on Amsterdam)"; bad9=1
    elif [ "$gc" != "0" ] && [ "$gc" -lt 100000000 ]; then no "compose.beacon.yaml: geth --rpc.gascap $gc is below 100 M"; bad9=1; fi
    grep -q 'amsterdamTime' "$root/scripts/01-l1-up.sh" || { no "01-l1-up.sh does not wait for the Amsterdam fork before the bootstrap"; bad9=1; }
    grep -q 'signed_execution_payload_bid' "$root/smoke/blob-check.js" && grep -q '/eth/v1/beacon/blobs/' "$root/smoke/blob-check.js" \
      || { no "smoke/blob-check.js cannot read blobs of a Gloas block"; bad9=1; }
    [ "$bad9" -eq 0 ] && ok "Gloas/Amsterdam: estimate cap lifted ($gc), fork wait in 01-l1-up.sh, blob check reads Gloas blocks"
    # 10. calldata batches in mode beacon
    local bad10=0
    grep -q 'echo "BATCHER_DA_TYPE=${EDMA_BATCHER_DA:-blobs}" >> "$RUN_DIR/l1.env"' "$root/scripts/01-l1-up.sh" || { no "01-l1-up.sh does not record the batcher's data availability (EDMA_BATCHER_DA)"; bad10=1; }
    grep -q 'blobs|calldata|auto) ;; \*) die' "$root/scripts/01-l1-up.sh" || { no "01-l1-up.sh accepts an unknown EDMA_BATCHER_DA"; bad10=1; }
    grep -q -- '-e BATCHER_DA_TYPE=' "$root/scripts/04-up.sh" || { no "04-up.sh does not hand the data availability to the batch check"; bad10=1; }
    grep -q 'row.frames = calldataFrames(tx.data)' "$root/smoke/blob-check.js" && grep -q 'unknown derivation version' "$root/smoke/blob-check.js" && grep -q 'expected 2' "$root/smoke/blob-check.js" \
      || { no "smoke/blob-check.js does not check calldata batches (frames, version 0, type 2)"; bad10=1; }
    [ "$bad10" -eq 0 ] && ok "calldata batches: EDMA_BATCHER_DA recorded and checked, blob-check.js parses calldata frames"
  fi
  # 11. Safe Transaction Builder files
  local bad11=0
  grep -q 'require("/contracts/script/ops/lib/txbuilder.js")' "$root/smoke/lib.js" && grep -q 'txbuilder().buildBatchFile(' "$root/smoke/lib.js" \
    || { no "smoke/lib.js does not build Transaction Builder files with script/ops/lib/txbuilder.js"; bad11=1; }
  grep -q 'assertValidBatchFile(file' "$root/smoke/handover.js" && grep -q 'tb.rawTransactions(JSON.parse(file))' "$root/smoke/handover.js" \
    || { no "smoke/handover.js does not validate and execute the written batch file"; bad11=1; }
  [ "$bad11" -eq 0 ] && ok "Transaction Builder files: built by the shared module, the hand-over executes the validated file"
  # 12. USDvf closed loop (D-30)
  local bad12=0
  grep -q 'EDSD_TRANSFERS="${EDSD_TRANSFERS:-closed}"' "$root/scripts/lib.sh" \
    && grep -q 'case "$EDSD_TRANSFERS" in closed|open) ;; \*) die "EDSD_TRANSFERS must be closed or open' "$root/scripts/lib.sh" \
    || { no "scripts/lib.sh does not default EDSD_TRANSFERS to closed and refuse other values"; bad12=1; }
  grep -q 'if \[ "$EDSD_TRANSFERS" = "closed" \]; then' "$root/scripts/05-edma-deploy.sh" \
    || { no "05-edma-deploy.sh does not skip L1EDSD while USDvf is closed"; bad12=1; }
  grep -q 'closed:false|open:true)' "$root/scripts/05-edma-deploy.sh" \
    || { no "05-edma-deploy.sh does not check the deployment's closedLoop against EDSD_TRANSFERS"; bad12=1; }
  grep -q 'encodeFunctionData("admitParticipant", \[supplier\])' "$root/smoke/smoke.js" \
    || { no "smoke/smoke.js does not admit the supplier while USDvf is closed"; bad12=1; }
  grep -q 'RecipientNotParticipant(${ethers.getAddress(PREDEPLOYS.L2StandardBridge)})' "$root/smoke/smoke-bridge.js" \
    || { no "smoke/smoke-bridge.js does not assert the refused bridge-out of closed USDvf"; bad12=1; }
  grep -q 'RELAY_SOURCES="export,edsd-bridge"; else RELAY_SOURCES="export"; fi' "$root/scripts/07-smoke.sh" \
    || { no "07-smoke.sh does not relay USDvf withdrawals only when USDvf is open"; bad12=1; }
  grep -q 'asSupplier.requestRedemption(redeemAmount' "$root/smoke/smoke.js" \
    && grep -q 'asRedeemer.settleRedemption(req.args.redemptionId)' "$root/smoke/smoke.js" \
    && grep -q 'if (supplyAfter !== supplyBefore - redeemAmount) throw' "$root/smoke/smoke.js" \
    || { no "smoke/smoke.js does not redeem USDvf (request by the holder, settle by the redeemer, burn checked)"; bad12=1; }
  # 13. proposer funding for a whole run
  local bad13=0 pf
  for pf in "$(grep -oE 'PROPOSER:"\$\{EDMA_PROPOSER_FUNDING:-[0-9.]+\}"' "$root/scripts/01-l1-up.sh" | grep -oE '[0-9.]+')" \
            "$(grep -oE '^fund PROPOSER "\$\{EDMA_PROPOSER_FUNDING:-[0-9.]+\}"' "$root/scripts/01-l1-up.sh" | grep -oE '[0-9.]+')"; do
    awk -v v="${pf:-0}" 'BEGIN { exit !(v >= 2) }' || { no "scripts/01-l1-up.sh funds the proposer with less than 2 ETH by default (${pf:-none}): it runs dry mid-run"; bad13=1; }
  done
  [ "$bad13" -eq 0 ] && ok "proposer funded for a whole run (EDMA_PROPOSER_FUNDING default ≥ 2 ETH, both L1 modes)"
  [ "$bad12" -eq 0 ] && ok "USDvf closed loop (D-30): EDSD_TRANSFERS closed by default, L1EDSD and the USDvf bridge legs only when open, redemption exercised"

  # 3. chain parameters
  ( set -a; . "$root/config/chain.env"; set +a
    [ "${L2_CHAIN_ID:-}" = "7410" ] || { echo "  ✗ config/chain.env: L2_CHAIN_ID must be 7410, is ${L2_CHAIN_ID:-unset}"; exit 1; }
    [ "${L1_CHAIN_ID:-}" != "${L2_CHAIN_ID:-}" ] || { echo "  ✗ config/chain.env: L1 and L2 chain ids are equal"; exit 1; }
    case "${EDMA_ADMIN_DELAY:-0}" in ''|0|*[!0-9]*) echo "  ✗ config/chain.env: EDMA_ADMIN_DELAY must be a positive number of seconds"; exit 1 ;; esac
    [ -n "${EDMA_BURN_MIN_EDM_PER_EDSD:-}" ] || { echo "  ✗ config/chain.env: EDMA_BURN_MIN_EDM_PER_EDSD is not set"; exit 1; }
  ) && ok "config/chain.env: L2 chain id 7410, admin delay non-zero, price bound set" || fails=$((fails + 1))

  # 4. intent from a fixture role file (distinct dummy addresses), and from the real one if present
  check_roles() { # roles file, label
    local file="$1" label="$2" bad=0 seen="" r v
    for r in $DISTINCT_ROLES; do
      v="$(grep -E "^${r}_ADDRESS=" "$file" | head -1 | cut -d= -f2 | tr 'A-F' 'a-f')"
      if ! printf '%s' "$v" | grep -Eq '^0x[0-9a-f]{40}$'; then no "$label: ${r}_ADDRESS is missing or not an address"; bad=1; continue; fi
      if [ "$v" = "0x0000000000000000000000000000000000000000" ]; then no "$label: ${r}_ADDRESS is the zero address"; bad=1; fi
      case " $seen " in *" $v "*) no "$label: ${r}_ADDRESS repeats another role's address ($v)"; bad=1 ;; esac
      seen="$seen $v"
    done
    [ "$bad" -eq 0 ] && ok "$label: $(echo $DISTINCT_ROLES | wc -w | tr -d ' ') role addresses, all set and distinct"
  }
  check_intent() { # intent file, roles file, label
    local intent="$1" roles="$2" label="$3" bad=0 r key v
    grep -q '^configType = "standard-overrides"$' "$intent" || { no "$label: configType"; bad=1; }
    grep -q 'id = "0x0000000000000000000000000000000000000000000000000000000000001cf2"' "$intent" || { no "$label: chain id is not 7410 (0x…1cf2)"; bad=1; }
    grep -q '^fundDevAccounts = false$' "$intent" || { no "$label: fundDevAccounts must be false"; bad=1; }
    grep -q '^useInterop = false$' "$intent" || { no "$label: useInterop must be false"; bad=1; }
    grep -Eq '^opcmAddress = "0x[0-9a-fA-F]{40}"$' "$intent" || { no "$label: opcmAddress"; bad=1; }
    for pair in l1ProxyAdminOwner:L1_PROXY_ADMIN_OWNER systemConfigOwner:SYSTEM_CONFIG_OWNER unsafeBlockSigner:SEQUENCER batcher:BATCHER proposer:PROPOSER challenger:CHALLENGER baseFeeVaultRecipient:FEE_RECIPIENT; do
      key="${pair%%:*}"; r="${pair##*:}"
      v="$(grep -E "^${r}_ADDRESS=" "$roles" | head -1 | cut -d= -f2)"
      grep -q "^ *$key = \"$v\"$" "$intent" || { no "$label: $key is not ${r}_ADDRESS"; bad=1; }
    done
    if grep -v '^ *#' "$intent" | grep -Eiq 'private|mnemonic|secret|key'; then no "$label: mentions key material"; bad=1; fi
    [ "$bad" -eq 0 ] && ok "$label: chain 7410, standard-overrides, no dev accounts, roles as given"
  }
  local tmp; tmp="$(mktemp -d)"
  local i=1 r
  : > "$tmp/roles.env"
  for r in $DISTINCT_ROLES; do printf '%s_ADDRESS=0x%040x\n' "$r" "$((i * 4369))" >> "$tmp/roles.env"; i=$((i + 1)); done
  if bash "$root/scripts/render-intent.sh" "$tmp/roles.env" 0x00000000000000000000000000000000000000aa 11155111 > "$tmp/intent.toml" 2> "$tmp/err"; then
    check_roles "$tmp/roles.env" "fixture roles"
    check_intent "$tmp/intent.toml" "$tmp/roles.env" "rendered intent (fixture)"
    grep -q '^l1ChainID = 11155111$' "$tmp/intent.toml" || no "rendered intent: l1ChainID"
  else no "render-intent.sh failed: $(cat "$tmp/err")"; fi
  # an incomplete role file must be refused by the renderer
  grep -v '^BATCHER_ADDRESS=' "$tmp/roles.env" > "$tmp/roles-missing.env"
  if bash "$root/scripts/render-intent.sh" "$tmp/roles-missing.env" 0x00000000000000000000000000000000000000aa 11155111 >/dev/null 2>&1; then
    no "render-intent.sh accepted a role file without BATCHER_ADDRESS"
  else ok "render-intent.sh refuses a role file with a missing role"; fi
  rm -r "$tmp"

  # 5. no key material in committed files
  local hits
  hits="$(cd "$root" && find . -type f ! -path './.secrets/*' ! -path './.run/*' ! -path './.run.old.*/*' ! -path './.run.final-*/*' -print0 \
    | xargs -0 grep -InE '(^|[^0-9a-fA-Fx])(0x)?[0-9a-fA-F]{64}([^0-9a-fA-F]|$)' 2>/dev/null \
    | grep -vE 'sha256:[0-9a-f]{64}|0x0{60}1cf[23]|x0000000000000000000000000000000000000000000000000000000000001cf2' || true)"
  [ -z "$hits" ] && ok "no 32-byte hex secret in committed files (image digests and the chain id constant excepted)" || { no "possible key material:"; echo "$hits" | cut -c1-160 | sed 's/^/      /'; }
  hits="$(cd "$root" && find . -type f ! -path './.secrets/*' ! -path './.run/*' ! -path './.run.old.*/*' ! -path './.run.final-*/*' ! -name validate.sh -print0 \
    | xargs -0 grep -InE '^[A-Z0-9_]*(KEY|MNEMONIC|SECRET)[A-Z0-9_]*=.+' 2>/dev/null | grep -vE '=\s*("?\$|"?$)' || true)"
  [ -z "$hits" ] && ok "no KEY= / MNEMONIC= / SECRET= assignment with a literal value" || { no "literal secret assignment:"; echo "$hits" | cut -c1-160 | sed 's/^/      /'; }
  hits="$(cd "$root" && find . -type f ! -path './.secrets/*' ! -path './.run/*' ! -path './.run.old.*/*' ! -path './.run.final-*/*' -print0 \
    | xargs -0 grep -InE '^([a-z]{3,8} ){11}[a-z]{3,8}( ([a-z]{3,8} ){11}[a-z]{3,8})?$' 2>/dev/null || true)"
  [ -z "$hits" ] && ok "no mnemonic phrase in committed files" || { no "a line looks like a mnemonic:"; echo "$hits" | cut -d: -f1,2 | sed 's/^/      /'; }
  grep -qx '.secrets/' "$root/.gitignore" && grep -qx '.run/' "$root/.gitignore" && ok ".gitignore excludes .secrets/ and .run/" || no ".gitignore must list .secrets/ and .run/"
  if grep -E '^[A-Z0-9_]+=' "$root/.env.example" | grep -vq '=0x0000000000000000000000000000000000000000$'; then no ".env.example holds something other than zero addresses"; else ok ".env.example: placeholders only"; fi
  if command -v git >/dev/null 2>&1 && git -C "$root" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    if [ -n "$(git -C "$root" ls-files .secrets .run 2>/dev/null)" ]; then no "git tracks files under .secrets/ or .run/"; else ok "git tracks nothing under .secrets/ or .run/"; fi
  fi

  # 6. chain registration
  if bash "$root/chain-registration/check.sh" >/dev/null 2>&1; then ok "chain-registration entries (7410, 7411)"; else no "chain-registration/check.sh failed"; fi

  # 7. scripts parse
  local s bad=0
  for s in "$root"/scripts/*.sh "$root"/test/*.sh "$root"/chain-registration/*.sh; do bash -n "$s" 2>/dev/null || { no "syntax error in ${s#$root/}"; bad=1; }; done
  [ "$bad" -eq 0 ] && ok "all shell scripts parse"

  # Generated files of a run, when present
  if [ -f "$root/.secrets/roles.env" ]; then check_roles "$root/.secrets/roles.env" "generated .secrets/roles.env"; fi
  if [ -f "$root/.run/deployer/intent.toml" ] && [ -f "$root/.secrets/roles.env" ]; then check_intent "$root/.run/deployer/intent.toml" "$root/.secrets/roles.env" "generated intent"; fi
  if [ -f "$root/.run/config/rollup.json" ]; then
    jq -e '.l2_chain_id == 7410 and .block_time == 2 and .karst_time == 0 and (has("lagoon_time") | not) and (has("interop_time") | not)' "$root/.run/config/rollup.json" >/dev/null \
      && ok "generated rollup.json: chain 7410, 2 s blocks, forks through Karst at genesis, no Lagoon" || no "generated rollup.json: chain id / block time / forks"
    if [ -f "$root/.secrets/roles.env" ]; then
      local b; b="$(grep '^BATCHER_ADDRESS=' "$root/.secrets/roles.env" | cut -d= -f2 | tr 'A-F' 'a-f')"
      jq -e --arg b "$b" '.genesis.system_config.batcherAddr == $b' "$root/.run/config/rollup.json" >/dev/null && ok "generated rollup.json: batcher is BATCHER_ADDRESS" || no "generated rollup.json: batcher address"
    fi
  fi
  if [ -f "$root/.run/config/genesis.json" ]; then
    jq -e '.config.chainId == 7410' "$root/.run/config/genesis.json" >/dev/null && ok "generated genesis.json: chainId 7410" || no "generated genesis.json: chainId"
  fi
  return "$fails"
}

echo "== validate $HERE"
validate "$HERE"; rc=$?
[ "$rc" -eq 0 ] && echo "RESULT: OK" || echo "RESULT: $rc failure(s)"

if [ "${1:-}" != "--no-selftest" ]; then
  echo; echo "== self-test: each broken copy must be rejected"
  st=0
  # The self-test means something only if an unbroken copy passes.
  clean="$(mktemp -d)"; ( cd "$HERE" && tar cf - --exclude .secrets --exclude .run --exclude '.run.old.*' --exclude '.run.final-*' . ) | ( cd "$clean" && tar xf - )
  if validate "$clean" >/dev/null 2>&1; then echo "  ✓ an unmodified copy passes"; else echo "  ✗ an unmodified copy FAILS: the self-test below proves nothing"; st=$((st + 1)); fi
  rm -r "$clean"
  mutate() { # label, command run inside the copy
    local dir; dir="$(mktemp -d)"
    ( cd "$HERE" && tar cf - --exclude .secrets --exclude .run --exclude '.run.old.*' --exclude '.run.final-*' . ) | ( cd "$dir" && tar xf - )
    ( cd "$dir" && eval "$2" )
    if validate "$dir" >/dev/null 2>&1; then echo "  ✗ NOT detected: $1"; st=$((st + 1)); else echo "  ✓ detected: $1"; fi
    rm -r "$dir"
  }
  mutate "an image without a digest"        "sed -i.bak -E '1,/^OP_NODE_IMAGE=/ s/^(OP_NODE_IMAGE=.*)@sha256:.*/\1/' versions.env && rm versions.env.bak"
  mutate "an image on a floating tag"       "sed -i.bak -E 's/^(OP_RETH_IMAGE=[^:]+):v[0-9.]+@/\1:latest@/' versions.env && rm versions.env.bak"
  mutate "a literal image in compose"       "sed -i.bak -E 's/image: \\\$\{OP_BATCHER_IMAGE\}/image: example\/op-batcher:latest/' compose.yaml && rm compose.yaml.bak"
  mutate "a port published on all interfaces" "sed -i.bak -E 's/\"127\.0\.0\.1:\\\$\{L2_HOST_PORT\}:8545\"/\"\\\$\{L2_HOST_PORT\}:8545\"/' compose.yaml && rm compose.yaml.bak"
  mutate "L2 chain id 741"                  "sed -i.bak -E 's/^L2_CHAIN_ID=.*/L2_CHAIN_ID=741/' config/chain.env && rm config/chain.env.bak"
  mutate "ADMIN_DELAY 0"                    "sed -i.bak -E 's/^EDMA_ADMIN_DELAY=.*/EDMA_ADMIN_DELAY=0/' config/chain.env && rm config/chain.env.bak"
  mutate "dev accounts funded in the intent" "sed -i.bak -E 's/^fundDevAccounts = false/fundDevAccounts = true/' config/intent.template.toml && rm config/intent.template.toml.bak"
  mutate "proposer = batcher in the template" "sed -i.bak -E 's/@PROPOSER_ADDRESS@/@BATCHER_ADDRESS@/' config/intent.template.toml && rm config/intent.template.toml.bak"
  mutate "a private key in a committed file" "printf 'OP_BATCHER_PRIVATE_KEY=0x%064d\n' 7 >> .env.example"
  mutate "a bare 32-byte hex in a script"   "printf '# %s\n' \$(printf 'a1b2c3d4%.0s' 1 2 3 4 5 6 7 8) >> scripts/lib.sh"
  mutate "a mnemonic in a committed file"   "echo 'legal winner thank year wave sausage worth useful legal winner thank yellow' >> README.md"
  mutate ".secrets not git-ignored"         "grep -v '^.secrets/' .gitignore > g && mv g .gitignore"
  mutate "a host port of the devnet"        "sed -i.bak -E 's/L2_HOST_PORT:-19545/L2_HOST_PORT:-9545/' scripts/lib.sh && rm scripts/lib.sh.bak"
  mutate "wrong chain id in the registry entry" "sed -i.bak -E 's/\"chainId\": 7410/\"chainId\": 741/' chain-registration/eip155-7410.json && rm chain-registration/eip155-7410.json.bak"
  mutate "beacon mode: op-node ignores the beacon" "sed -i.bak -E 's#- --l1.beacon=.*l1-bn:5052.*#- --l1.beacon.ignore#' compose.beacon.yaml && rm compose.beacon.yaml.bak"
  mutate "beacon mode: batcher back on calldata" "sed -i.bak -E 's/BATCHER_DA_TYPE:-blobs/BATCHER_DA_TYPE:-calldata/' compose.beacon.yaml && rm compose.beacon.yaml.bak"
  mutate "beacon mode: unpinned geth"       "sed -i.bak -E 's/^(GETH_IMAGE=[^@]+)@sha256:.*/\1/' versions.env && rm versions.env.bak"
  mutate "beacon mode: literal image"       "sed -i.bak -E 's/image: \\\$\{LIGHTHOUSE_IMAGE\}/image: sigp\/lighthouse:latest/' compose.beacon.yaml && rm compose.beacon.yaml.bak"
  mutate "beacon mode: beacon API on all interfaces" "sed -i.bak -E 's/\"127\.0\.0\.1:\\\$\{L1_BEACON_HOST_PORT\}:5052\"/\"\\\$\{L1_BEACON_HOST_PORT\}:5052\"/' compose.beacon.yaml && rm compose.beacon.yaml.bak"
  mutate "beacon mode: replica with p2p"    "sed -i.bak -E 's/- --p2p.disable/- --p2p.no-discovery/' compose.beacon.yaml && rm compose.beacon.yaml.bak"
  mutate "beacon mode: no supernode"        "sed -i.bak -E '/- --supernode/d' compose.beacon.yaml && rm compose.beacon.yaml.bak"
  mutate "Gloas: geth estimate cap at 50 M" "sed -i.bak -E 's/L1_RPC_GASCAP:-0/L1_RPC_GASCAP:-50000000/' compose.beacon.yaml && rm compose.beacon.yaml.bak"
  mutate "Gloas: no estimate cap flag"      "sed -i.bak -E 's/--rpc.gascap [^ ]+ //' compose.beacon.yaml && rm compose.beacon.yaml.bak"
  mutate "Gloas: no fork wait"              "sed -i.bak -E 's/amsterdamTime/amsterdam_time/g' scripts/01-l1-up.sh && rm scripts/01-l1-up.sh.bak"
  mutate "Gloas: blob check on sidecars only" "sed -i.bak -E 's#/eth/v1/beacon/blobs/#/eth/v1/beacon/blob_sidecars/#' smoke/blob-check.js && rm smoke/blob-check.js.bak"
  mutate "calldata: DA choice not recorded"  "sed -i.bak -E '/echo \"BATCHER_DA_TYPE=/d' scripts/01-l1-up.sh && rm scripts/01-l1-up.sh.bak"
  mutate "calldata: unknown DA accepted"     "sed -i.bak -E 's/blobs\\|calldata\\|auto\\) ;; \\*\\) die/blobs|calldata|auto|*) ;; x) die/' scripts/01-l1-up.sh && rm scripts/01-l1-up.sh.bak"
  mutate "calldata: 04-up checks blobs only" "sed -i.bak -E 's/node_net -e BATCHER_DA_TYPE=[^ ]+ --/node_net --/' scripts/04-up.sh && rm scripts/04-up.sh.bak"
  mutate "calldata: frames not parsed"       "sed -i.bak -E 's/row.frames = calldataFrames\\(tx.data\\)/row.frames = []/' smoke/blob-check.js && rm smoke/blob-check.js.bak"
  mutate "txbuilder: hand-rolled batch JSON" "sed -i.bak -E 's/txbuilder\\(\\).buildBatchFile\\(/buildOwnJson(/' smoke/lib.js && rm smoke/lib.js.bak"
  mutate "txbuilder: hand-over file not validated" "sed -i.bak -E 's/assertValidBatchFile\\(file/validateBatchFile(file/' smoke/handover.js && rm smoke/handover.js.bak"
  mutate "closed loop: any EDSD_TRANSFERS accepted" "sed -i.bak -E 's/in closed\\|open\\) ;; \\*\\) die/in *) ;; x) die/' scripts/lib.sh && rm scripts/lib.sh.bak"
  mutate "closed loop: L1EDSD deployed while closed" "sed -i.bak -E 's/= \"closed\" \\]; then/= \"never\" ]; then/' scripts/05-edma-deploy.sh && rm scripts/05-edma-deploy.sh.bak"
  mutate "closed loop: refused bridge-out not asserted" "sed -i.bak -E 's/RecipientNotParticipant\\(\\$\\{ethers/NotParticipant(\\$\\{ethers/' smoke/smoke-bridge.js && rm smoke/smoke-bridge.js.bak"
  mutate "closed loop: redemption not exercised" "sed -i.bak -E 's/asRedeemer\\.settleRedemption\\(/asRedeemer.rejectRedemption(/' smoke/smoke.js && rm smoke/smoke.js.bak"
  mutate "closed loop: redemption burn not checked" "sed -i.bak -E '/if \\(supplyAfter !== supplyBefore - redeemAmount\\) throw/d' smoke/smoke.js && rm smoke/smoke.js.bak"
  mutate "proposer: H9 0.5 ETH again (genesis)" "sed -i.bak -E 's/EDMA_PROPOSER_FUNDING:-3\\}/EDMA_PROPOSER_FUNDING:-0.5}/' scripts/01-l1-up.sh && rm scripts/01-l1-up.sh.bak"
  mutate "proposer: H9 0.5 ETH again (anvil)" "sed -i.bak -E 's/EDMA_PROPOSER_FUNDING:-3\\.00\\}/EDMA_PROPOSER_FUNDING:-0.50}/' scripts/01-l1-up.sh && rm scripts/01-l1-up.sh.bak"
  [ "$st" -eq 0 ] && echo "SELF-TEST: OK (38 mutations detected)" || echo "SELF-TEST: $st mutation(s) NOT detected"
  rc=$((rc + st))
fi
exit $(( rc > 0 ? 1 : 0 ))
