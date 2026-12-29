#!/bin/bash
# Validates the Mac-host setup WITHOUT Docker and without a chain. Needs bash, jq, awk, sed, grep
# (plutil when present). Style of testnet/test/validate.sh: checks, then a mutation self-test.
#
#   bash testnet/mac-host/test/validate.sh [--no-selftest]
#
#   1. pins: every image of config/versions.env is <image>:<version>@sha256:<64 hex>; Compose
#      files take images only through those variables (or testnet/versions.env), except the
#      locally built chain exporter
#   2. network exposure: every published port of the Mac-host Compose files is 127.0.0.1; the
#      explorer's edge is re-published on loopback with !override; no host network, no privileged
#   3. memory: every service has a limit; the steady-state limits sum under EDMA_MEM_BUDGET_MIB,
#      and the budget leaves ≥ 4 GiB of the 12 GiB Docker VM to other containers
#   4. secrets guard (functional, temporary directories): accepted when 0700/0600 and outside the
#      repository; refused when a file is group/world readable, the directory is 0755, inside the
#      "repository", a placeholder is left, a file is a symlink; messages never contain a value
#   5. L1 proxy: renders a sentinel provider URL into the config and never prints it; refuses a
#      query-string key, plain http to a public host, a path with characters nginx would parse
#   6. external volume: the diskutil parser accepts APFS/SSD/external, refuses HFS+ and read-only;
#      Docker's data folder must be on the volume, or on the internal disk with
#      EDMA_EXTERNAL_VOLUME=none; pmset's AC "sleep" value is read
#   7. no secret printed or committed: no set -x, no rm -rf, no `compose config` without the guard,
#      no 64-hex key or filled key variable in a committed file; the tunnel token only as a file
#   8. chain settings of the launch: batcher on calldata, 150-block channels, 4 confirmations,
#      hourly proposals, op-node 4 L1 confirmations; the L1 proxy replaces anvil
#   9. LaunchAgents: without --install nothing is written; templates lint after rendering
#  10. backup: keys and provider URLs never enter a backup (a planted key file refuses it)
#  11. the launch path of testnet/scripts (no Docker: a stub records its arguments): recognised only
#      without keys.env; USDvf closed; standard clocks; --send refused without a dry run of the same
#      inputs; a typed key is never an argument; script containers get roles.env, no other secret
#  12. every shell script parses (bash -n)
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TESTNET="$(cd "$HERE/.." && pwd)"
TMPROOT="${TMPDIR:-/tmp}"

validate() { # <mac-host dir> → prints findings, returns the number of failures
  local root="$1" fails=0 testnet; testnet="$(cd "$1/.." && pwd)"
  no() { echo "  ✗ $*"; fails=$((fails + 1)); }
  ok() { echo "  ✓ $*"; }
  local files="$root/compose.yaml $root/compose.explorer.yaml $root/compose/rollup.yaml $root/compose/explorer.yaml"

  # 1. pins
  local line name value vars
  while IFS= read -r line; do
    case "$line" in ''|\#*) continue ;; esac
    name="${line%%=*}"; value="${line#*=}"
    printf '%s' "$value" | grep -Eq '^[a-z0-9./_-]+:v?[0-9][0-9A-Za-z.-]*@sha256:[0-9a-f]{64}$' \
      && ok "pinned: $name" || no "config/versions.env: $name is not <image>:<version>@sha256:<digest>"
  done < "$root/config/versions.env"
  vars="$(sed -nE 's/^([A-Z_]+_IMAGE)=.*/\1/p' "$root/config/versions.env" "$testnet/versions.env" | sort -u)"
  while IFS= read -r line; do
    value="$(printf '%s' "$line" | sed -E 's/^.*image:[[:space:]]*//')"
    case "$value" in
      edma-chain-exporter:local) grep -q 'build: ${EDMA_REPO_DIR:?}/ops/monitoring/chain-exporter' "$root/compose.yaml" || no "chain exporter image without its build" ;;
      '${'*) name="$(printf '%s' "$value" | sed -E 's/^\$\{([A-Z_]+).*/\1/')"
             grep -qx "$name" <<< "$vars" || no "image through an unknown variable: $line" ;;
      *) no "literal image in a Compose file: $line" ;;
    esac
  done < <(grep -Hn '^[[:space:]]*image:' $files)
  [ "$fails" -eq 0 ] && ok "images only through pinned variables"

  # 2. exposure
  local bad
  bad="$(awk 'FNR == 1 { inports = 0 }
    /^[[:space:]]*ports:/ { inports = 1; ind = match($0, /[^ ]/); if ($0 ~ /!override$/ || $0 ~ /ports:[[:space:]]*$/) next }
    inports && /^[[:space:]]*-/ { if ($0 !~ /- "127\.0\.0\.1:/) print FILENAME ": " $0; next }
    inports && match($0, /[^ ]/) <= ind { inports = 0 }' $files)"
  [ -z "$bad" ] && ok "every published port is on 127.0.0.1" || no "port not on loopback: $bad"
  grep -nE 'network_mode:[[:space:]]*host|privileged:[[:space:]]*true' $files | grep -q . \
    && no "host network or privileged container in a Compose file" || ok "no host network, no privileged container"
  awk '/^  proxy:/ { p = 1 } p && /ports: !override/ { found = 1 } END { exit !found }' "$root/compose/explorer.yaml" \
    && ok "explorer edge re-published with !override (its default is 0.0.0.0:80/443)" || no "explorer edge ports not overridden"

  # 3. memory
  local svc_nomem
  svc_nomem="$(awk 'FNR == 1 { if (svc != "" && !mem) print prev ": " svc; svc = ""; insvc = 0 }
    /^services:/ { insvc = 1; next } /^[a-z]/ { if (svc != "" && !mem) print FILENAME ": " svc; svc = ""; insvc = 0 }
    insvc && /^  [a-z0-9-]+:/ { if (svc != "" && !mem) print FILENAME ": " svc; svc = $1; mem = 0; prev = FILENAME }
    /memory:/ { mem = 1 }
    END { if (svc != "" && !mem) print FILENAME ": " svc }' "$root/compose.yaml" "$root/compose/rollup.yaml")"
  [ -z "$svc_nomem" ] && ok "every Mac-host and rollup service has a memory limit" || no "no memory limit: $svc_nomem"
  local total=0 v m steady="EDMA_MEM_L1_PROXY EDMA_MEM_OP_RETH EDMA_MEM_OP_NODE EDMA_MEM_OP_BATCHER EDMA_MEM_OP_PROPOSER EDMA_MEM_RPC_EDGE EDMA_MEM_CLOUDFLARED EDMA_MEM_PROMETHEUS EDMA_MEM_BLACKBOX EDMA_MEM_CHAIN_EXPORTER EDMA_MEM_KEEPER EDMA_MEM_RELAYER BACKEND_MEM_LIMIT DB_MEM_LIMIT"
  for v in $steady; do
    value="$(sed -nE "s/^$v=\"\\\$\{$v:-([^}]+)\}\"/\1/p" "$root/config/host.env")"
    m="$(mib_of "$value")"
    [ "$m" -gt 0 ] 2>/dev/null || { no "host.env: $v has no default size"; continue; }
    total=$((total + m))
  done
  total=$((total + 128 + 64 + 128))   # explorer redis, UI, edge: fixed in ops/explorer/compose.yaml
  local budget; budget="$(sed -nE 's/^EDMA_MEM_BUDGET_MIB="\$\{EDMA_MEM_BUDGET_MIB:-([0-9]+)\}"/\1/p' "$root/config/host.env")"
  [ -n "$budget" ] && [ "$total" -le "$budget" ] && ok "steady memory limits $total MiB ≤ budget $budget MiB" || no "steady memory limits $total MiB exceed the budget ${budget:-?} MiB"
  [ -n "$budget" ] && [ "$budget" -le $((12288 - 4096)) ] && ok "budget leaves ≥ 4 GiB of 12 GiB to other containers" || no "budget ${budget:-?} MiB leaves less than 4 GiB to other containers"

  # 4. secrets guard (functional)
  local t sentinel out
  t="$(mktemp -d "$TMPROOT/edma-mac-validate.XXXXXX")"; sentinel="SENTINEL$(date +%s)SECRET"
  mkdir -p "$t/home" "$t/repo" "$t/other/.git"; chmod 700 "$t/home"
  for f in l1.env jwt.hex sequencer.env batcher.env proposer.env roles.env; do printf 'X=%s\n' "$sentinel" > "$t/home/$f"; chmod 600 "$t/home/$f"; done
  guard() { ( export EDMA_HOME="$1" EDMA_REPO_DIR="$t/repo" HOME="$t"; . "$root/lib/common.sh"; check_secrets core ) 2>&1; }
  out="$(guard "$t/home")" && ok "secrets guard accepts 0700/0600 outside the repository" || no "secrets guard refuses a correct layout: $out"
  chmod 644 "$t/home/batcher.env"; out="$(guard "$t/home")" && no "secrets guard accepts a world-readable key file" || ok "refused: world-readable key file"
  printf '%s' "$out" | grep -q "$sentinel" && no "guard message printed a secret value" || ok "guard messages carry no value"
  chmod 600 "$t/home/batcher.env"; chmod 755 "$t/home"; guard "$t/home" >/dev/null && no "secrets guard accepts a 0755 directory" || ok "refused: 0755 secrets directory"
  chmod 700 "$t/home"; echo "OP_BATCHER_PRIVATE_KEY=REPLACE_ME" > "$t/home/batcher.env"; guard "$t/home" >/dev/null && no "secrets guard accepts a template placeholder" || ok "refused: template placeholder left"
  echo "OP_BATCHER_PRIVATE_KEY=" > "$t/home/batcher.env"; guard "$t/home" >/dev/null && no "secrets guard accepts an empty key" || ok "refused: key variable without a value"
  printf 'X=%s\n' "$sentinel" > "$t/home/batcher.env"; mv "$t/home/proposer.env" "$t/p"; ln -s "$t/p" "$t/home/proposer.env"; guard "$t/home" >/dev/null && no "secrets guard accepts a symlink" || ok "refused: key file as a symlink"
  rm "$t/home/proposer.env"; mv "$t/p" "$t/home/proposer.env"
  mkdir -p "$t/repo/inside"; chmod 700 "$t/repo/inside"; cp -p "$t/home/"* "$t/repo/inside/"; guard "$t/repo/inside" >/dev/null && no "secrets guard accepts a directory inside the repository" || ok "refused: secrets inside the repository"
  mkdir -p "$t/other/inside"; chmod 700 "$t/other/inside"; cp -p "$t/home/"* "$t/other/inside/"; guard "$t/other/inside" >/dev/null && no "secrets guard accepts a directory inside a git work tree" || ok "refused: secrets inside another git work tree"
  echo "BATCHER_ADDRESS=0x0000000000000000000000000000000000000000" > "$t/home/roles.env"; guard "$t/home" >/dev/null && no "secrets guard accepts zero role addresses" || ok "refused: zero addresses in roles.env"
  # The REAL template, filled as the owner fills it: optional lines stay commented, with their zeros.
  fill_roles() { awk '/^[A-Z0-9_]+_ADDRESS=0x0+$/ { n++; sub(/0x0+$/, sprintf("0x%040d", n)) } { print }' "$testnet/.env.example"; }
  fill_roles > "$t/home/roles.env"
  [ "$(grep -c '^[A-Z0-9_]*_ADDRESS=' "$t/home/roles.env")" -ge 15 ] && out="$(guard "$t/home")" && ok "the filled template testnet/.env.example is accepted" || no "the filled template testnet/.env.example is refused: $out"
  sed -i.bak -E 's/^#(EDMA_ADMIN_SAFE_ADDRESS=)/\1/' "$t/home/roles.env"; rm "$t/home/roles.env.bak"
  guard "$t/home" >/dev/null && no "an optional role put in use with a zero address is accepted" || ok "refused: an optional role in use with a zero address"

  # 5. L1 proxy rendering
  local key="k${sentinel}"
  printf 'L1_RPC_URL=https://rpc.provider.example/v2/%s\nL1_BEACON_URL="https://beacon.provider.example/%s/"\n' "$key" "$key" > "$t/l1.env"
  out="$(EDMA_L1_ENV="$t/l1.env" EDMA_L1_PROXY_RENDER_ONLY="$t/nginx.conf" sh "$root/l1-proxy/entrypoint.sh" 2>&1)"
  if grep -q "proxy_pass https://l1_exec/v2/$key;" "$t/nginx.conf" 2>/dev/null && grep -q "proxy_pass https://l1_beacon/$key/;" "$t/nginx.conf"; then ok "L1 proxy renders both provider URLs"; else no "L1 proxy did not render the URLs: $out"; fi
  printf '%s' "$out" | grep -q "$sentinel" && no "L1 proxy printed the provider key" || ok "L1 proxy prints no URL"
  grep -q 'error_log /dev/stderr crit;' "$root/l1-proxy/nginx.conf.template" && ok "L1 proxy error log at crit (nginx error lines carry the upstream URL)" || no "L1 proxy error log below crit"
  grep -E 'log_format' -A3 "$root/l1-proxy/nginx.conf.template" | grep -Eq 'request_body|request_uri|upstream_addr|http_' && no "L1 proxy log format carries a body, URI or header" || ok "L1 proxy log: method names and statuses only"
  rendered_refused() { printf '%s\n' "$1" > "$t/l1b.env"; EDMA_L1_ENV="$t/l1b.env" EDMA_L1_PROXY_RENDER_ONLY="$t/x.conf" sh "$root/l1-proxy/entrypoint.sh" >"$t/o" 2>&1 && return 1; ! grep -q "$sentinel" "$t/o"; }
  printf 'L1_RPC_URL=http://host.docker.internal:18545\nL1_BEACON_URL=https://beacon.example\n' > "$t/l1c.env"
  EDMA_L1_ENV="$t/l1c.env" EDMA_L1_PROXY_RENDER_ONLY="$t/c.conf" sh "$root/l1-proxy/entrypoint.sh" >/dev/null 2>&1 \
    && grep -q 'proxy_pass http://l1_exec;' "$t/c.conf" && grep -q 'server host.docker.internal:18545 resolve;' "$t/c.conf" \
    && ok "URLs without a path (local L1 over http) render" || no "a URL without a path is refused or misrendered"
  rendered_refused "L1_RPC_URL=https://rpc.example/?key=$key
L1_BEACON_URL=https://b.example/$key" && ok "refused: query-string key" || no "L1 proxy accepts a ?key= URL (or printed it)"
  rendered_refused "L1_RPC_URL=http://rpc.example/$key
L1_BEACON_URL=https://b.example/$key" && ok "refused: plain http to a public host" || no "L1 proxy accepts plain http to a public host"
  rendered_refused "L1_RPC_URL=https://rpc.example/a;b$key
L1_BEACON_URL=https://b.example/$key" && ok "refused: path with ';'" || no "L1 proxy accepts a path with ';'"

  # 6. external volume and power parsing
  ( . "$root/lib/common.sh" >/dev/null 2>&1; . "$root/lib/mac.sh"
    good=$'   File System Personality:   APFS\n   Solid State:               Yes\n   Device Location:           External\n   Protocol:                  USB'
    hfs=$'   File System Personality:   HFS+\n   Solid State:               Yes'
    ro=$'   File System Personality:   APFS\n   Read-Only Volume:          Yes'
    [ -z "$(volume_problems "$good")" ] || exit 1
    volume_problems "$hfs" | grep -q '^FAIL' || exit 2
    volume_problems "$ro" | grep -q '^FAIL' || exit 3
    data_on_volume "/Volumes/Vio HDD/Docker/DockerDesktop" "/Volumes/Vio HDD" || exit 4
    data_on_volume "/Users/x/Library/Containers/com.docker.docker/Data/vms/0/data" "/Volumes/Vio HDD" && exit 5
    data_on_volume "/Volumes/Vio HDD2/Docker" "/Volumes/Vio HDD" && exit 6
    [ "$(docker_setting '{"DataFolder":"/Volumes/Vio HDD/Docker"}' DataFolder)" = "/Volumes/Vio HDD/Docker" ] || exit 7
    [ "$(docker_setting '{"memoryMiB":12288}' MemoryMiB)" = 12288 ] || exit 8
    pc=$'Battery Power:\n sleep                1\nAC Power:\n disksleep            10\n sleep                0'
    [ "$(pmset_ac_value "$pc" sleep)" = 0 ] && [ "$(pmset_ac_value "$pc" disksleep)" = 10 ] || exit 9
    # a volume named in the settings, then none: which disk is measured, which data folder is right
    EDMA_EXTERNAL_VOLUME="/Volumes/X"
    [ "$(data_disk)" = /Volumes/X ] && external_volume || exit 10
    [ -z "$(data_folder_problem /Volumes/X/Docker)" ] && [ -n "$(data_folder_problem "")" ] && [ -n "$(data_folder_problem /Users/x/D)" ] || exit 11
    EDMA_EXTERNAL_VOLUME=none
    [ "$(data_disk)" = "$HOME" ] && ! external_volume || exit 12
    [ -z "$(data_folder_problem "")" ] && [ -z "$(data_folder_problem /Users/x/D)" ] && [ -n "$(data_folder_problem /Volumes/X/Docker)" ] || exit 13
    [ "$(free_gb /)" -ge 0 ] || exit 14
  ) && ok "volume, Docker settings and pmset parsers" || no "volume/Docker settings/pmset parser test $? failed"

  # The setting reaches the scripts from host.local.env; the wait for the volume ends at once with
  # "none" (the next stop is Docker, replaced by a stub that is never up) and holds with a volume.
  mkdir -p "$t/novol" "$t/stub"; printf '#!/bin/bash\nexit 1\n' > "$t/stub/docker"; chmod +x "$t/stub/docker"
  autostart_says() { # <EDMA_EXTERNAL_VOLUME line> <expected text>
    printf '%s\n' "$1" > "$t/novol/host.local.env"
    local said; said="$( unset EDMA_EXTERNAL_VOLUME; export EDMA_HOME="$t/novol" EDMA_REPO_DIR="$t/repo" EDMA_AUTOSTART_TIMEOUT=0 PATH="$t/stub:$PATH"; bash "$root/bin/autostart.sh" 2>&1 )"
    grep -q "$2" <<< "$said"
  }
  autostart_says "EDMA_EXTERNAL_VOLUME=none" "Docker is not up" && ok "EDMA_EXTERNAL_VOLUME=none: autostart waits for no volume" || no "autostart waits for a volume with EDMA_EXTERNAL_VOLUME=none"
  autostart_says "EDMA_EXTERNAL_VOLUME=/Volumes/not-there" "/Volumes/not-there is not mounted" && ok "a named volume is still waited for" || no "autostart starts without the named volume"
  local f; for f in mac-preflight health; do
    grep -q 'free_gb "$(data_disk)"' "$root/bin/$f.sh" || no "$f.sh does not check the free space of the disk of Docker's data"
  done
  grep -q 'data_folder_problem "$data"' "$root/bin/mac-preflight.sh" && grep -q 'data_folder_problem "$data"' "$root/bin/autostart.sh" && ok "free space and data folder checked with and without a volume" || no "the data folder is not checked"

  # 7. hygiene
  local scripts; scripts="$(ls "$root"/bin/* "$root"/lib/*.sh "$root"/l1-proxy/*.sh "$root"/op-node/*.sh)"
  # shellcheck disable=SC2086
  grep -nE '^[^#]*set -[a-z]*x|^[^#]*set -o xtrace' $scripts | grep -q . && no "set -x in a script (would print secrets)" || ok "no set -x"
  # shellcheck disable=SC2086
  grep -nE '^[^#]*rm -[a-zA-Z]*r[a-zA-Z]*f|^[^#]*rm -[a-zA-Z]*f[a-zA-Z]*r' $scripts | grep -q . && no "rm -rf in a script" || ok "no rm -rf"
  # shellcheck disable=SC2086
  grep -nE '^[^#]*(cat|less|more|head|tail)[^|]*(SECRETS_DIR|EDMA_HOME)/[a-z0-9._-]+\.(env|hex|token)' $scripts | grep -q . && no "a script prints a secret file" || ok "no script prints a secret file"
  # shellcheck disable=SC2086
  grep -nE '^[^#]*docker (system|volume|network|image) prune' $scripts | grep -q . && no "a prune in a script" || ok "no prune"
  grep -q 'no-env-resolution' "$root/bin/compose.sh" && ok "compose config guarded (--no-env-resolution)" || no "compose.sh lets 'config' print env files"
  grep -q '"run", "--token-file", "/run/edma/tunnel.token"' "$root/compose.yaml" && ! grep -Eq 'TUNNEL_TOKEN[:=]' "$root/compose.yaml" && ok "tunnel token only as a mounted file" || no "tunnel token passed otherwise than --token-file"
  grep -rIlE '(^|[^0-9a-fA-Fx])[0-9a-fA-F]{64}([^0-9a-fA-F]|$)' "$root" --exclude-dir=test | xargs -I{} grep -LE 'sha256:[0-9a-f]{64}' {} 2>/dev/null | grep -q . \
    && no "a bare 64-hex value outside an image digest" || ok "no bare 64-hex value outside image digests"
  grep -rhE '^[[:space:]]*[A-Z_]*(KEY|TOKEN|PASSWORD|SECRET_KEY_BASE|COOKIE|_URL)=' "$root/secrets.example" | grep -vE '=$|=https://REPLACE_ME' | grep -q . \
    && no "a secret template holds a value" || ok "secret templates hold placeholders only"

  # 8. launch settings
  local r="$root/compose/rollup.yaml" h="$root/config/host.env"
  grep -q 'EDMA_BATCHER_DA="${EDMA_BATCHER_DA:-calldata}"' "$h" && ok "batcher on calldata" || no "batcher not on calldata by default"
  grep -q 'EDMA_BATCHER_MAX_CHANNEL_DURATION="${EDMA_BATCHER_MAX_CHANNEL_DURATION:-150}"' "$h" && ok "150-block channels" || no "channel duration not 150"
  grep -q 'EDMA_BATCHER_NUM_CONFIRMATIONS="${EDMA_BATCHER_NUM_CONFIRMATIONS:-4}"' "$h" && ok "batcher 4 confirmations" || no "batcher confirmations not 4"
  local ssm; ssm="$(sed -nE 's/^EDMA_BATCHER_SUB_SAFETY_MARGIN="\$\{EDMA_BATCHER_SUB_SAFETY_MARGIN:-([0-9]+)\}".*/\1/p' "$h")"
  [ -n "$ssm" ] && [ "$ssm" -lt 50 ] && ok "batcher safety margin $ssm < Granite channel timeout 50" || no "batcher sub-safety-margin ${ssm:-?} ≥ 50: op-batcher refuses to start (channel timeout is 50 since Granite)"
  grep -q 'EDMA_PROPOSAL_INTERVAL="${EDMA_PROPOSAL_INTERVAL:-3600s}"' "$h" && ok "hourly proposals" || no "proposal interval not 3600s"
  grep -q 'EDMA_OP_NODE_L1_CONFS="${EDMA_OP_NODE_L1_CONFS:-4}"' "$h" && grep -q -- '--sequencer.l1-confs=${EDMA_OP_NODE_L1_CONFS' "$r" && ok "op-node 4 L1 confirmations" || no "op-node L1 confirmations not 4"
  grep -q -- '- --engine.persistence-threshold=0' "$r" && ok "op-reth writes every block (a power loss keeps the unsafe chain)" || no "op-reth keeps blocks in memory (a power loss lost 27 unsafe blocks)"
  grep -q -- '--l1.trustrpc' "$r" && no "op-node trusts the provider (--l1.trustrpc)" || ok "op-node verifies L1 data (no --l1.trustrpc)"
  awk '/^  l1:/ { l = 1 } l && /image: \$\{NGINX_IMAGE/ { f = 1 } END { exit !f }' "$r" && ok "l1 = provider proxy (anvil replaced)" || no "l1 service is not the proxy"
  grep -c 'restart: unless-stopped' "$r" | grep -qx 5 && ok "rollup services restart unless stopped" || no "a rollup service without restart: unless-stopped"

  # 9. LaunchAgents
  mkdir -p "$t/fakehome"
  ( export HOME="$t/fakehome" EDMA_HOME="$t/home" EDMA_REPO_DIR="$t/repo"; bash "$root/bin/launchagent.sh" ) > "$t/la.out" 2>&1
  [ ! -e "$t/fakehome/Library/LaunchAgents" ] && grep -q 'launchctl bootstrap' "$t/la.out" && ok "launchagent.sh without --install prints and writes nothing" || no "launchagent.sh changed something without --install"
  if command -v plutil >/dev/null 2>&1; then
    local lf
    for lf in "$root"/launchd/*.template; do
      sed -e "s|@[A-Z_]*@|/x|g" -e "s|<integer>/x</integer>|<integer>300</integer>|" "$lf" > "$t/p.plist"
      plutil -lint "$t/p.plist" >/dev/null && ok "plist lints: $(basename "$lf")" || no "plist does not lint: $(basename "$lf")"
    done
  fi

  # 10. backup
  mkdir -p "$t/bh/run/config" "$t/bh/run/edma"; chmod 700 "$t/bh" "$t/bh/run"
  echo '{}' > "$t/bh/run/config/rollup.json"; echo '{}' > "$t/bh/run/edma/addresses.json"
  mkdir -p "$t/bh/run/edma/artifacts/src/A.sol"; echo '{"abi":[]}' > "$t/bh/run/edma/artifacts/src/A.sol/A.json"; echo '{"a":1}' > "$t/bh/run/config/genesis.json"
  printf 'BATCHER_ADDRESS=0x%040d\n' 1 > "$t/bh/roles.env"; printf 'OP_BATCHER_PRIVATE_KEY=%s\n' "$sentinel" > "$t/bh/batcher.env"
  out="$( export EDMA_HOME="$t/bh" EDMA_REPO_DIR="$t/repo" EDMA_BACKUP_DIR="$t/bk"; bash "$root/bin/backup.sh" --no-docker 2>&1)"
  if grep -rq "$sentinel" "$t/bk" 2>/dev/null || printf '%s' "$out" | grep -q "$sentinel"; then no "a key reached the backup or its output"; else ok "backup holds no key"; fi
  ls "$t/bk"/*/MANIFEST >/dev/null 2>&1 && ok "backup written with a MANIFEST" || no "backup not written: $out"
  ls "$t/bk"/*/run/edma/artifacts/src/A.sol/A.json >/dev/null 2>&1 && ok "backup holds the ABIs of the signing sheet" || no "a restored signing sheet cannot decode the calls (no artifacts in the backup)"
  printf 'OP_PROPOSER_PRIVATE_KEY=%s\n' "$sentinel" > "$t/bh/run/edma/oops.json"
  ( export EDMA_HOME="$t/bh" EDMA_REPO_DIR="$t/repo" EDMA_BACKUP_DIR="$t/bk2"; bash "$root/bin/backup.sh" --no-docker ) >/dev/null 2>&1 \
    && no "backup accepted a planted key" || ok "backup refuses a planted key"

  # 11. the launch path
  grep -q '^EDMA_STANDARD_CLOCKS="${EDMA_STANDARD_CLOCKS:-1}"' "$h" && ok "standard clocks (D5) by default" || no "standard clocks are not the default"
  local delay need_sigs; delay="$(sed -nE 's/^EDMA_LAUNCH_ADMIN_DELAY=.*:-([0-9]+)\}"/\1/p' "$h")"; need_sigs="$(sed -nE 's/^EDMA_LAUNCH_SAFE_THRESHOLD=.*:-([0-9]+)\}"/\1/p' "$h")"
  [ "${delay:-0}" -ge 86400 ] && [ "${need_sigs:-0}" -ge 2 ] && ok "admin delay ${delay} s, Safe with $need_sigs signatures" || no "admin delay under a day or a Safe with one signature"
  mkdir -p "$t/ls" "$t/lr/config" "$t/lr/edma" "$t/dstub"
  printf 'L1_MODE=sepolia\nL1_CHAIN_ID=11155111\n' > "$t/lr/l1.env"; echo '{}' > "$t/lr/config/l1.json"
  printf 'EDMA_DEPLOYER_ADDRESS=0x%040d\n' 1 > "$t/ls/roles.env"; echo "L1_RPC_URL=$sentinel" > "$t/ls/l1.env"
  # Stand-ins, first in PATH. docker: records its arguments; answers from files of $t (volumes,
  # containers, deps.hash); with keymap.on, a key belongs to the address it starts with. curl: the
  # chains: eth_getCode from getcode, everything else the next line of balances (the last one stays).
  echo "$(printf '%064d' 1)" > "$t/deps.hash"; : > "$t/volumes"; : > "$t/containers"; echo 0x5 > "$t/balances"; echo '{"result":"0x01"}' > "$t/getcode"
  cat > "$t/dstub/docker" <<'STUB'
#!/bin/bash
t="$(dirname "$0")/.."; printf '%s\n' "$*" >> "$t/docker.args"
case "$*" in
  *sha256sum*) cat "$t/deps.hash" ;;
  "volume ls"*) cat "$t/volumes" ;;
  "volume inspect"*) [ "${*: -1}" = edma-contracts-work ] || grep -qx "${*: -1}" "$t/volumes" ;;
  "ps -q"*) cat "$t/containers" ;;
  "image inspect"*) exit 1 ;;
  *key-address.js*) [ ! -e "$t/keymap.on" ] || [ "0x$(cut -c3-42 <<< "$DEPLOYER_PRIVATE_KEY")" = "${*: -1}" ] ;;
esac
STUB
  cat > "$t/dstub/curl" <<'STUB'
#!/bin/bash
t="$(dirname "$0")/.."
case "$*" in *eth_getCode*) cat "$t/getcode"; exit ;; esac
printf '{"result":"%s"}\n' "$(head -1 "$t/balances")"
[ "$(wc -l < "$t/balances")" -le 1 ] || sed -i.bak 1d "$t/balances"
STUB
  printf '#!/bin/bash\nexec /bin/sleep 0.05\n' > "$t/dstub/sleep"; chmod +x "$t"/dstub/*
  launch() { # <commands after sourcing lib.sh>: their output, everything pointed at the test directories
    ( unset EDSD_TRANSFERS EDMA_DRY_RUN EDMA_STANDARD_CLOCKS L1_MODE; [ -z "${2:-}" ] || export "${2?}"
      export EDMA_SECRETS_DIR="$t/ls" EDMA_RUN_DIR="$t/lr" PATH="$t/dstub:$PATH"
      bash -c '. "$0/scripts/lib.sh"; '"$1" "$testnet" ) 2>&1
  }
  [ "$(launch 'launch_mode && echo launch')" = launch ] || no "mode sepolia without keys.env is not taken as the launch"
  echo "EDMA_DEPLOYER=0x1" > "$t/ls/keys.env"; [ -z "$(launch 'launch_mode && echo launch')" ] && ok "launch path only without keys.env" || no "a rehearsal with keys.env takes the launch path"; rm "$t/ls/keys.env"
  out="$(launch 'echo went-on' EDSD_TRANSFERS=open)"; [[ "$out" == *"D-30"* && "$out" != *went-on* ]] && ok "refused: USDvf open on the launch" || no "the launch accepts EDSD_TRANSFERS=open"
  out="$(launch 'require_dry_run x.sh; echo went-on')"; [[ "$out" == *"no successful dry run"* ]] || no "a step sends without a dry run"
  launch 'launch_fingerprint > "$RUN_DIR/edma/dry-run-x.sh.ok"' >/dev/null
  [ "$(launch 'require_dry_run x.sh; echo went-on')" = went-on ] || no "a valid dry run is not accepted"
  out="$(launch 'require_dry_run x.sh; echo went-on' EDMA_LAUNCH_ADMIN_DELAY=1)"; [[ "$out" != *went-on* ]] || no "a dry run with other settings is accepted"
  echo "SAFE_OWNER_1_ADDRESS=0x2" >> "$t/ls/roles.env"
  out="$(launch 'require_dry_run x.sh; echo went-on')"; [[ "$out" != *went-on* ]] && ok "sending needs a dry run of the same addresses and settings" || no "a dry run with other addresses is accepted"
  local f; for f in 05-edma-deploy launch-safe; do
    awk -v f="$f.sh" '$0 ~ "^[^#]*require_dry_run " f { d = NR } /^[^#]*load_deployer_key EDMA_DEPLOYER/ && !k { k = NR } END { exit !(d && k && d < k) }' "$testnet/scripts/$f.sh" || no "$f.sh asks for the key before it checks the dry run"
  done
  : > "$t/docker.args"; ( printf '%s\n' "$sentinel" | launch 'load_deployer_key EDMA_DEPLOYER; node_net -- smoke/x.js' ) > "$t/typed.out"
  grep -q 'key-address.js' "$t/docker.args" && grep -q 'smoke/x.js' "$t/docker.args" || no "the typed key was not checked against its address"
  grep -q "$sentinel" "$t/docker.args" "$t/typed.out" && no "the typed key is on a command line or printed" || ok "the typed key reaches containers by name only"
  grep -q "$t/ls/roles.env:" "$t/docker.args" && ! grep -Eq "$t/ls:|$t/ls/l1.env" "$t/docker.args" && ok "script containers get roles.env, not the other secrets" || no "a script container gets the whole secrets directory"
  out="$( export EDMA_SECRETS_DIR="$t/ls" EDMA_RUN_DIR="$t/lr" PATH="$t/dstub:$PATH"; unset EDMA_STANDARD_CLOCKS; bash "$testnet/scripts/02-bootstrap.sh" 2>&1 < /dev/null )"
  [[ "$out" == *"EDMA_STANDARD_CLOCKS is not set"* ]] && ok "refused: step 02 without a decision on the clocks" || no "step 02 runs on the launch without EDMA_STANDARD_CLOCKS"

  # 11b. launch-step.sh as the owner runs it: a complete EDMA_HOME, on "Sepolia"
  local L="$t/lh"; mkdir -p "$L/run/config" "$L/run/edma" "$L/state"; chmod 700 "$L" "$L/run" "$L/state"
  fill_roles > "$L/roles.env"; echo "X=y" > "$L/l1.env"; echo "X=y" > "$L/jwt.hex"
  local pair a; for pair in SEQUENCER:sequencer:OP_NODE_P2P_SEQUENCER_KEY BATCHER:batcher:OP_BATCHER_PRIVATE_KEY PROPOSER:proposer:OP_PROPOSER_PRIVATE_KEY RELAYER:relayer:EDMA_L1_RELAYER_KEY KEEPER:keeper:EDMA_KEEPER_KEY; do
    IFS=: read -r a f name <<< "$pair"; printf '%s=%s%024d\n' "$name" "$(sed -n "s/^${a}_ADDRESS=0x//p" "$L/roles.env")" 7 > "$L/$f.env"
  done
  chmod 600 "$L"/*.env "$L/jwt.hex"; : > "$t/keymap.on"
  hstep() { # <stdin> <launch-step arguments…>: output of the step
    local in="$1"; shift
    printf '%s\n' "$in" | ( unset EDMA_L1_EXPECT_CHAIN_ID EDMA_RUN_DIR EDMA_SECRETS_DIR L1_MODE L1_CHAIN_ID EDMA_STANDARD_CLOCKS; export EDMA_HOME="$L" EDMA_REPO_DIR="$t/repo" PATH="$t/dstub:$PATH"
      [ -z "${SET:-}" ] || export "${SET?}"; bash "$root/bin/launch-step.sh" "$@" ) 2>&1
  }
  says() { [[ "$1" == *"$2"* ]]; }
  # the record of step 01
  : > "$t/docker.args"; local s7=1 st7
  for st7 in 02 03 04 roles safe 05 06; do out="$(hstep "" "$st7")"; says "$out" "launch-step.sh 01 first" || { s7=0; no "step $st7 runs without the record of step 01 (L1_MODE=sepolia)"; }; done
  printf 'L1_MODE=sepolia\nL1_CHAIN_ID=7409\n' > "$L/run/l1.env"; says "$(hstep "" 02)" "launch-step.sh 01 first" || { s7=0; no "the record of another L1 is accepted"; }
  [ "$s7" = 0 ] || ok "every step after 01 needs L1_MODE=sepolia and the chain id in run/l1.env"
  printf 'L1_MODE=sepolia\nL1_CHAIN_ID=11155111\n' > "$L/run/l1.env"
  # the service keys
  says "$(hstep "" roles)" "five service keys belong" && ok "roles: the service keys are compared with roles.env" || no "roles does not compare the service keys"
  cp -p "$L/batcher.env" "$t/b"; sed "s/=.*/=$(printf '%064d' 9)/" "$t/b" > "$L/batcher.env"
  says "$(hstep "" roles)" "batcher.env is not the key of BATCHER_ADDRESS" && ok "refused: a service key of another address" || no "a batcher key of another address is accepted"
  : > "$t/docker.args"; out="$( export EDMA_SECRETS_DIR="$L" EDMA_RUN_DIR="$L/run" EDMA_STANDARD_CLOCKS=1 PATH="$t/dstub:$PATH"; bash "$testnet/scripts/02-bootstrap.sh" 2>&1 < /dev/null )"
  says "$out" "batcher.env is not the key" && ! grep -q "bootstrap" "$t/docker.args" && ok "step 02 compares the service keys before anything is sent" || no "step 02 goes on with a wrong service key"
  grep -q "$(printf '%064d' 9)" "$t/docker.args" && no "a service key is on a command line"; cp -p "$t/b" "$L/batcher.env"
  # the settings
  out="$(SET=EDMA_LAUNCH_ADMIN_DELAY=60 hstep yes 05)"; says "$out" "too weak" && ok "refused: an admin delay under 2 days" || no "an admin delay of 60 s is accepted on Sepolia"
  out="$(SET=EDMA_LAUNCH_SAFE_THRESHOLD=1 hstep yes safe)"; says "$out" "too weak" && ok "refused: a Safe with one signature" || no "a Safe threshold of 1 is accepted on Sepolia"
  : > "$t/docker.args"; out="$(SET=EDMA_LAUNCH_MAX_ETH=5 hstep no 02)"
  says "$out" "EDMA_LAUNCH_MAX_ETH=5 (default 2.0)" && says "$out" "not confirmed" && ! grep -q "op-deployer" "$t/docker.args" && ok "a changed setting is shown and must be confirmed" || no "a changed setting goes to Sepolia without confirmation"
  out="$(SET=EDMA_LAUNCH_MAX_ETH=5 hstep yes 02)"; says "$out" "Launch cost guard" || no "a confirmed setting does not go on"
  out="$(hstep "" 02)"; says "$out" "differ from" && no "the default settings are reported as changed"
  # the volumes of an earlier chain
  step02() { ( export EDMA_SECRETS_DIR="$L" EDMA_RUN_DIR="$L/run" EDMA_COMPOSE_PROJECT=edma-testnet EDMA_STANDARD_CLOCKS=1 PATH="$t/dstub:$PATH"; bash "$testnet/scripts/$1" 2>&1 <<< "0x$(sed -n 's/^L1_DEPLOYER_ADDRESS=0x//p' "$L/roles.env")$(printf '%024d' 7)" ); }
  rm -f "$L/run/volumes.launch"; printf 'edma-testnet-rehearsal_reth_data\nedma-testnet_reth_data\nedma-testnet_deployer_cache\n' > "$t/volumes"; : > "$t/docker.args"
  out="$(step02 02-bootstrap.sh)"
  says "$out" "edma-testnet_reth_data" && says "$out" "edma-testnet_deployer_cache" && ! says "$out" "edma-testnet-rehearsal_" && ! grep -q "bootstrap" "$t/docker.args" && ok "refused: step 02 on the volumes of an earlier chain, named" || no "step 02 starts on the volumes of an earlier chain"
  : > "$t/volumes"; step02 02-bootstrap.sh > /dev/null; grep -q "bootstrap superchain" "$t/docker.args" || no "step 02 does not start without old volumes"
  echo edma-testnet_deployer_cache > "$t/volumes"; : > "$t/docker.args"; step02 02-bootstrap.sh > /dev/null; grep -q "bootstrap superchain" "$t/docker.args" && ok "step 02 runs again with its own cache" || no "step 02 cannot run again after its first try"
  echo '{"a":1}' > "$L/run/config/genesis.json"; echo '{}' > "$L/run/config/l1.json"
  chain04() { ( export EDMA_SECRETS_DIR="$L" EDMA_RUN_DIR="$L/run" EDMA_COMPOSE_PROJECT=edma-testnet PATH="$t/dstub:$PATH"; bash -c '. "$0/scripts/lib.sh"; fresh_volumes "$(shasum -a 256 < "$RUN_DIR/config/genesis.json" | cut -d" " -f1)"; echo went-on' "$testnet" ) 2>&1; }
  printf 'edma-testnet_safedb\n' > "$t/volumes"; says "$(step02 04-up.sh)" "edma-testnet_safedb" && ok "refused: the first step 04 on the volumes of an earlier chain" || no "step 04 starts on the volumes of an earlier chain"
  echo edma-testnet_deployer_cache > "$t/volumes"; [ "$(chain04)" = went-on ] || no "the first step 04 is refused without old volumes"
  printf 'edma-testnet_safedb\nedma-testnet_db-data\n' > "$t/volumes"; [ "$(chain04)" = went-on ] && ok "step 04 runs again on its own volumes" || no "step 04 cannot run again"
  echo '{"a":2}' > "$L/run/config/genesis.json"; [ "$(chain04)" != went-on ] || no "the volumes of another genesis are accepted"
  : > "$t/volumes"
  # a chain that is deployed already
  echo '{}' > "$L/run/config/rollup.json"; : > "$t/docker.args"; says "$(step02 02-bootstrap.sh)" "deployed already" && ! grep -q "bootstrap" "$t/docker.args" && ok "refused: step 02 after step 03" || no "step 02 runs again under a deployed chain"
  mkdir -p "$L/run/deployer"; echo x > "$L/run/apply.log"; echo '{}' > "$L/run/implementations.json"
  local state="$L/run/deployer/state.json" applied='run .*--entrypoint op-deployer .* apply --workdir'
  local s2=1 st2; for st2 in '' '{"opCh' '{"create2Salt":"0x1"}'; do rm -f "$state"; [ -z "$st2" ] || echo "$st2" > "$state"; : > "$t/docker.args"
    says "$(step02 03-apply.sh)" "would deploy ANOTHER chain" && ! grep -qE "$applied" "$t/docker.args" && [ "$(cat "$state" 2>/dev/null)" = "$st2" ] || { s2=0; no "step 03 deploys another chain over rollup.json when state.json is '${st2:-missing}'"; }; done
  [ "$s2" = 0 ] || ok "refused: step 03 when rollup.json exists and state.json is missing, unreadable or empty"
  rm "$L/run/config/rollup.json"; echo '{"create2Salt":"0x1","opChainDeployments":[{"id":"0x1"}]}' > "$state"
  says "$(step02 02-bootstrap.sh)" "deployed already" && ok "refused: step 02 when state.json names the chain" || no "step 02 runs again although state.json names the chain"
  echo c0ffee > "$t/containers"; : > "$t/docker.args"; says "$(step02 03-apply.sh)" "already working" && ! grep -qE "$applied" "$t/docker.args" && ok "refused: step 03 while op-deployer runs in another terminal" || no "step 03 runs beside another op-deployer"
  : > "$t/containers"; : > "$t/docker.args"; step02 03-apply.sh > "$t/out03"
  grep -qE "$applied" "$t/docker.args" && [ -e "$state" ] && ! ls "$L"/run/deployer/state.unfinished-*.json >/dev/null 2>&1 && ok "step 03 goes on from a state that names the chain" || no "step 03 deploys a second set although state.json names the chain"
  # Step 03 went through (the stand-ins answer nothing): a start between 03 and 04 makes the volumes of THIS launch.
  printf 'edma-testnet_reth_data\nedma-testnet_safedb\n' > "$t/volumes"; [ "$(chain04)" = went-on ] && ok "bin/edma up between 03 and 04 does not block 04" || no "after bin/edma up, step 04 refuses the volumes of its own launch: $(tail -2 "$t/out03")"
  : > "$t/volumes"; : > "$t/docker.args"; step02 03-apply.sh > /dev/null; grep -qE "$applied" "$t/docker.args" || no "step 03 cannot run again after its success"
  rm "$L/run/config/rollup.json"; echo '{"create2Salt":"0x1"}' > "$state"
  says "$(step02 03-apply.sh)" "an earlier apply did not finish" && [ ! -e "$L/run/deployer/state.json" ] && ls "$L"/run/deployer/state.unfinished-*.json >/dev/null 2>&1 && ok "step 03 after a cut-off apply starts with a new salt" || no "step 03 repeats a cut-off apply with the same salt"
  rm "$L"/run/deployer/state.*
  # restore and recovery: the volumes of another chain
  local bk; bk="$(ls -d "$t/bk"/*/ | head -1)"
  home2() { ( unset EDMA_RUN_DIR EDMA_SECRETS_DIR; export EDMA_HOME="$t/h2" EDMA_REPO_DIR="$t/repo" EDMA_COMPOSE_PROJECT=edma-testnet PATH="$t/dstub:$PATH"; "$@" ) 2>&1; }
  mkdir -p "$t/h2"; echo edma-testnet_keeper-state > "$t/volumes"
  says "$(home2 bash "$root/bin/restore.sh" "$bk")" "edma-testnet_keeper-state" && [ ! -e "$t/h2/run/config/genesis.json" ] && ok "refused: a restore beside the volumes of another chain" || no "restore.sh accepts the volumes of another chain"
  rm -rf "$t/h2"; mkdir -p "$t/h2"; : > "$t/volumes"; home2 bash "$root/bin/restore.sh" "$bk" > /dev/null; [ -e "$t/h2/run/edma/artifacts/src/A.sol/A.json" ] || no "restore.sh does not restore"
  rm -f "$t/h2/run/volumes.launch"; local v s6=1; : > "$t/docker.args"
  for v in safedb keeper-state db-data; do echo "edma-testnet_$v" > "$t/volumes"; says "$(home2 bash "$root/bin/recover-from-l1.sh")" "edma-testnet_$v" || { s6=0; no "recover-from-l1.sh goes on with $v of another chain"; }; done
  [ "$s6" = 0 ] || ok "refused: a recovery with SafeDB, keeper state or Blockscout data of another chain"
  : > "$t/volumes"
  # step 05: an L1 or L2 that does not answer
  step05() { ( export EDMA_SECRETS_DIR="$L" EDMA_RUN_DIR="$L/run" EDMA_COMPOSE_PROJECT=edma-testnet EDMA_LAUNCH_L2_EDM_NAME=n EDMA_LAUNCH_L2_EDM_SYMBOL=s PATH="$t/dstub:$PATH"
      bash -c '. "$0/scripts/lib.sh"; launch_fingerprint > "$RUN_DIR/edma/dry-run-05-edma-deploy.sh.ok"' "$testnet"
      bash "$testnet/scripts/05-edma-deploy.sh" <<< "0x$(sed -n 's/^EDMA_DEPLOYER_ADDRESS=0x//p' "$L/roles.env")$(printf '%024d' 7)" ) 2>&1; }
  echo '{"safe":"0x1"}' > "$L/run/edma/prereq.json"; echo '{"edm":{"l2Edm":{"address":"0x2"},"ledger":{"address":"0x3"},"l1Edm":{"address":"0x4"}}}' > "$L/run/edma/bridge-addresses.json"
  echo '{"error":{"message":"busy"}}' > "$t/getcode"; : > "$t/docker.args"; out="$(step05)"
  says "$out" "does not say whether" && ! grep -q "compile" "$t/docker.args" && ok "step 05 stops when the chain does not answer (never \"not deployed\")" || no "step 05 takes an RPC error for \"not deployed\""
  echo '{"result":"0x"}' > "$t/getcode"; says "$(step05)" "has no code on the chain" || no "step 05 deploys over a recorded contract"
  rm "$L/run/edma/bridge-addresses.json"; echo '{"chainId":7410,"burn":{"edm":"0x2"},"contracts":{"PoVGate":"0x5"}}' > "$L/run/edma/addresses.json"; : > "$t/docker.args"
  says "$(step05)" "restore that file" && ! grep -q "compile" "$t/docker.args" && ok "no second EDM pair under a finished deployment" || no "step 05 deploys a second EDM pair"
  # the L1 Safes and the gas money on L2 (read from the code: no node on this Mac; launch-rehearsal.sh runs both)
  local R="$testnet/smoke/check-roles.js"
  grep -q 'await checkSafe(l1, a\[r\], { owners: SAFE_OWNERS.map((o) => a\[o\]), minThreshold: process.env.EDMA_ACCEPT_WEAK_ADMIN === "1" ? 1 : 2, singletons: SEPOLIA_SAFE_SINGLETONS })' "$R" \
    && grep -q 'problems.push(`${r}: ${e.shortMessage || e.message}`)' "$R" && grep -q 'EDMA_ACCEPT_WEAK_ADMIN -- smoke/check-roles.js' "$testnet/scripts/lib.sh" \
    && ok "an L1 Safe must have the owners SAFE_OWNER_1..3 and 2 signatures" || no "any contract that answers as a Safe is accepted as L1 owner"
  grep -q 'if (sorted(got.owners) !== sorted(owners)) throw' "$testnet/smoke/lib.js" && grep -q 'if (modules.length) throw' "$testnet/smoke/lib.js" && grep -q 'if (BigInt(guard) !== 0n) throw' "$testnet/smoke/lib.js" \
    && ok "refused: a Safe with other owners, a module or a guard" || no "checkSafe accepts other owners, a module or a guard"
  local gas; gas="$(sed -n '/const l2Funding = LAUNCH/,/^    :/p' "$testnet/smoke/prepare-l2.js" | sed '$d' | grep -oE '"[A-Z0-9_]+", "[0-9.]+"' | tr -d '",')"
  local g1 miss=""; for g1 in SAFE_OWNER_1 SAFE_OWNER_2 SAFE_OWNER_3 EDMA_OPERATOR KEEPER EDMA_GUARDIAN EDMA_REDEEMER; do grep -q "^$g1 " <<< "$gas" || miss="$miss $g1"; done
  [ -z "$miss" ] && ok "every account that acts on L2 gets gas money (the guardian can pause)" || no "no gas money on L2 for:$miss"
  awk -v d="$(sed -nE 's/.*EDMA_LAUNCH_L2_DEPOSIT_ETH:-([0-9.]+).*/\1/p' "$testnet/scripts/launch-safe.sh")" '{ s += $2 } END { exit !(d > 0 && s + 0.1 <= d) }' <<< "$gas" && ok "the L2 gas money leaves the deployer 0.1 ETH of the deposit" || no "the L2 gas money does not fit into the deposit"
  # what a dry run is bound to; the read-back of the chain; the image that signs
  launch 'launch_fingerprint > "$RUN_DIR/edma/dry-run-x.sh.ok"' >/dev/null; echo "$(printf '%064d' 2)" > "$t/deps.hash"
  [[ "$(launch 'require_dry_run x.sh; echo went-on')" != *went-on* ]] && ok "a dry run is bound to the installed dependencies" || no "a dry run with other dependencies is accepted"
  : > "$t/deps.hash"; rm "$t/lr/edma/dry-run-x.sh.ok"; [[ "$(launch 'require_dry_run x.sh; echo went-on')" != *went-on* ]] || no "unreadable dependencies and no dry run pass as a dry run"
  grep -q '^  "${NODE_IMAGE:-node:22}" bash -c' "$testnet/../scripts/docker-hardhat.sh" && ok "the contracts are compiled and signed in the pinned image" || no "docker-hardhat.sh ignores the pinned NODE_IMAGE"
  grep -q '^if launch_mode; then .*chain_check; fresh_volumes' "$testnet/scripts/03-apply.sh" && awk '/^  chain_check/ { c = NR } /up -d op-reth/ { u = NR } END { exit !(c && u && c < u) }' "$testnet/scripts/04-up.sh" && ok "the deployed chain is read back at the end of 03 and before 04" || no "the deployed chain is not read back"

  # 11c. the spend watchdog, against balances given line by line (ceiling 2 ETH)
  watch() { # <seconds it may run> <balances, one per word; "-" = an empty answer>: its output, ending in "exit <code>"
    rm -f "$L"/state/launch-spend.*; tr ' ' '\n' <<< "$2" | sed 's/^-$//' > "$t/balances"
    /bin/sleep "$1" & local pid=$!
    ( export EDMA_HOME="$L" EDMA_REPO_DIR="$t/repo" PATH="$t/dstub:$PATH"; bash "$root/bin/launch-cost.sh" --watch "$pid"; echo "exit $?" ) 2>&1; kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
  }
  rm -f "$L"/state/launch-spend.*; echo 0x5 > "$t/balances"
  ( export EDMA_HOME="$L" EDMA_REPO_DIR="$t/repo" PATH="$t/dstub:$PATH" EDMA_L1_EXPECT_CHAIN_ID=5 EDMA_LAUNCH_GAS=0 EDMA_LAUNCH_MIN_ESTIMATE_CAP=1; bash "$root/bin/launch-cost.sh" --start ) > /dev/null 2>&1
  [ "$(jq -r .startBalanceWei "$L/state/launch-spend.json" 2>/dev/null)" = 5 ] && grep -q 'launch-cost.sh" --start ||' "$root/bin/launch-step.sh" && ok "the spend counts from the balance the cost guard read" || no "what is spent before the watchdog's first reading is not counted"
  local full=0x4563918244f40000 low=0x1bc16d674ec80000   # 5 ETH, 2 ETH
  : > "$t/containers"; out="$(watch 2 "$full $low")"
  says "$out" "NOT STOPPED" && [ ! -e "$L/state/launch-spend.stopped" ] && ok "watchdog: no \"stopped\" when no container was stopped" || no "the watchdog reports a stop that did not happen"
  echo c0ffee > "$t/containers"; : > "$t/docker.args"; out="$(watch 5 "$full $low")"
  says "$out" "exit 2" && [ -e "$L/state/launch-spend.stopped" ] && grep -q '^stop c0ffee' "$t/docker.args" && grep -q 'ps -q --filter label=edma.op-deployer=' "$t/docker.args" && grep -q -- '--label "edma.op-deployer=$PROJECT"' "$testnet/scripts/lib.sh" && ok "watchdog: op-deployer is found by its label and stopped above the ceiling" || no "the watchdog does not stop op-deployer: $out"
  out="$(watch 2 "- zz $full - zz $low $full")"
  says "$out" "exit 0" && [ ! -e "$L/state/launch-spend.stopped" ] && ok "watchdog: empty answers and a single reading above the ceiling stop nothing" || no "the watchdog stops op-deployer on an unusable or single reading: $out"
  awk '/docker pull "\$OP_DEPLOYER_IMAGE"/ { p = NR } /launch-cost.sh" --watch/ { w = NR } END { exit !(p && w && p < w) }' "$root/bin/launch-step.sh" && ok "the op-deployer image is pulled before the watchdog starts" || no "the op-deployer image is not pulled before the watchdog starts"

  # 12. syntax
  local s
  for s in $scripts "$root"/test/*.sh "$testnet"/scripts/*.sh; do bash -n "$s" 2>/dev/null || no "bash -n: $s"; done
  ok "shell scripts parse"
  rm -r "$t"
  return "$fails"
}
mib_of() { local v="$1" n u; n="$(printf '%s' "$v" | sed -E 's/^([0-9.]+).*/\1/')"; u="$(printf '%s' "$v" | sed -E 's/^[0-9.]+//' | tr 'A-Z' 'a-z')"
  case "$u" in g|gb) awk -v n="$n" 'BEGIN { printf "%d", n * 1024 }' ;; m|mb|"") printf '%d' "${n%.*}" ;; *) echo 0 ;; esac; }

echo "== testnet/mac-host"
validate "$HERE"; rc=$?
[ "$rc" -eq 0 ] && echo "RESULT: OK" || echo "RESULT: $rc failure(s)"

if [ "${1:-}" != "--no-selftest" ]; then
  echo; echo "== self-test: each broken copy must be rejected"
  st=0; n=0
  copy() { # testnet/ without its run state, and the files launch_fingerprint reads of the repository
    local d; d="$(mktemp -d "$TMPROOT/edma-mac-mut.XXXXXX")"; mkdir -p "$d/testnet" "$d/packages/contracts/src" "$d/packages/contracts/script" "$d/scripts"
    touch "$d/packages/contracts/hardhat.config.js"; cp "$TESTNET/../scripts/docker-hardhat.sh" "$d/scripts/"
    ( cd "$TESTNET" && tar cf - mac-host scripts smoke safe config versions.env .env.example ) | ( cd "$d/testnet" && tar xf - ); echo "$d"
  }
  d="$(copy)"; if validate "$d/testnet/mac-host" >/dev/null 2>&1; then echo "  ✓ an unmodified copy passes"; else echo "  ✗ an unmodified copy FAILS: the self-test proves nothing"; st=$((st + 1)); fi; rm -r "$d"
  mutate() { # label, command run inside the copy
    local d; d="$(copy)"; n=$((n + 1))
    ( cd "$d/testnet/mac-host" && eval "$2" )
    if validate "$d/testnet/mac-host" >/dev/null 2>&1; then echo "  ✗ NOT detected: $1"; st=$((st + 1)); else echo "  ✓ detected: $1"; fi
    rm -r "$d"
  }
  mutate "an image without a digest"            "sed -i.bak -E 's/^(NGINX_IMAGE=[^@]+)@sha256:.*/\1/' config/versions.env"
  mutate "cloudflared back on a placeholder"    "sed -i.bak -E 's/^(CLOUDFLARED_IMAGE=).*/\1cloudflare\/cloudflared:PHASE2_VERSION@sha256:PHASE2_DIGEST/' config/versions.env"
  mutate "a literal image in compose"           "sed -i.bak -E 's/image: \\\$\{PROMETHEUS_IMAGE:\?\}/image: prom\/prometheus:latest/' compose.yaml"
  mutate "a port on all interfaces"             "sed -i.bak -E 's/\"127\.0\.0\.1:\\\$\{RPC_EDGE_HOST_PORT:\?\}:8080\"/\"\\\$\{RPC_EDGE_HOST_PORT:?}:8080\"/' compose.yaml"
  mutate "explorer edge not re-published"       "sed -i.bak -E 's/ports: !override/ports:/' compose/explorer.yaml"
  mutate "host networking"                      "sed -i.bak -E 's/^(    container_name: edma-tn-blackbox)/\1\n    network_mode: host/' compose.yaml"
  mutate "a service without a memory limit"     "sed -i.bak -E '/EDMA_MEM_BLACKBOX:\?/d' compose.yaml"
  mutate "op-reth limit over the budget"        "sed -i.bak -E 's/EDMA_MEM_OP_RETH:-2g/EDMA_MEM_OP_RETH:-6g/' config/host.env"
  mutate "budget leaves < 4 GiB"                "sed -i.bak -E 's/EDMA_MEM_BUDGET_MIB:-6656/EDMA_MEM_BUDGET_MIB:-10240/' config/host.env"
  mutate "guard ignores group/world bits"       "sed -i.bak -E 's/8#077/8#000/g' lib/common.sh"
  mutate "guard accepts the repository"         "sed -i.bak -E 's/^is_under\(\) \{.*/is_under() { return 1; }/' lib/common.sh"
  mutate "guard accepts a git work tree"        "sed -i.bak -E 's/^    \[ -e \"\\\$d\/\.git\" \] && return 0/    :/' lib/common.sh"
  mutate "guard ignores placeholders"           "sed -i.bak -E \"s/^PLACEHOLDER_RE=.*/PLACEHOLDER_RE='NEVERMATCHES'/\" lib/common.sh"
  mutate "guard skips the directory mode"       "sed -i.bak -E 's/has mode \\\$mode: must be 700 \(chmod 700\)\"; return 1/has mode\"/' lib/common.sh"
  mutate "proxy logs the request body"          "sed -i.bak -E 's/\"m\":\"\\\$edma_methods\"/\"m\":\"\\\$request_body\"/' l1-proxy/nginx.conf.template"
  mutate "proxy error log at error level"       "sed -i.bak -E 's#error_log /dev/stderr crit;#error_log /dev/stderr error;#' l1-proxy/nginx.conf.template"
  mutate "proxy echoes the URL"                 "sed -i.bak -E 's/^(parse L1_RPC_URL .*)/\1\necho \"url \$(get L1_RPC_URL)\"/' l1-proxy/entrypoint.sh"
  mutate "proxy path filter off"               "sed -i.bak -E '/has characters in its path/s/ fail / : /' l1-proxy/entrypoint.sh"
  mutate "proxy allows http to public hosts"    "sed -i.bak -E 's/\*\.\*\) fail \"\\\$name uses plain http/NEVER) fail \"\$name uses plain http/' l1-proxy/entrypoint.sh"
  mutate "volume check accepts HFS+"            "sed -i.bak -E 's/APFS\*\|apfs\*\) ;;/APFS*|apfs*|HFS*) ;;/' lib/mac.sh"
  mutate "data folder prefix check loosened"    "sed -i.bak -E 's#\"\\\$2\"/\*\) return 0#\"\\\$2\"*) return 0#' lib/mac.sh"
  mutate "data on a volume accepted with none"  "sed -i.bak -E 's#elif data_on_volume \"\\\$1\" /Volumes#elif false#' lib/mac.sh"
  mutate "none treated as a volume name"        "sed -i.bak -E 's/^external_volume\(\) .*/external_volume() { true; }/' lib/mac.sh"
  mutate "no wait for the named volume"         "sed -i.bak -E 's/^until ! external_volume \|\| volume_mounted .*; do/until true; do/' bin/autostart.sh"
  mutate "free space of the boot disk only"     "sed -i.bak -E 's/free_gb \"\\\$\(data_disk\)\"/free_gb \//' bin/health.sh"
  mutate "set -x in a script"                   "sed -i.bak -E 's/^(\. .*common\.sh\")$/\1\nset -x/' bin/health.sh"
  mutate "a script prints a secret file"        "printf '%s\\n' 'cat \"\$EDMA_SECRETS_DIR/l1.env\"' >> bin/status.sh"
  mutate "compose config unguarded"             "sed -i.bak -E 's/no-env-resolution/no-guard/g' bin/compose.sh"
  mutate "tunnel token as environment"          "sed -i.bak -E 's/, \"--token-file\", \"\/run\/edma\/tunnel.token\"//' compose.yaml"
  mutate "a key committed in a template"        "printf 'OP_BATCHER_PRIVATE_KEY=%064d\n' 7 >> secrets.example/batcher.env.example"
  mutate "batcher safety margin of the plan (300)" "sed -i.bak -E 's/EDMA_BATCHER_SUB_SAFETY_MARGIN:-10/EDMA_BATCHER_SUB_SAFETY_MARGIN:-300/' config/host.env"
  mutate "op-reth persistence default"         "sed -i.bak -E '/engine.persistence-threshold=0/d' compose/rollup.yaml"
  mutate "batcher on auto"                      "sed -i.bak -E 's/EDMA_BATCHER_DA:-calldata/EDMA_BATCHER_DA:-auto/' config/host.env"
  mutate "op-node trusts the provider"          "sed -i.bak -E 's/^(      - --l2=http:\/\/op-reth:8551)/      - --l1.trustrpc\n\1/' compose/rollup.yaml"
  mutate "op-node 0 L1 confirmations"           "sed -i.bak -E 's/EDMA_OP_NODE_L1_CONFS:-4/EDMA_OP_NODE_L1_CONFS:-0/' config/host.env"
  mutate "launchagent installs by default"      "sed -i.bak -E 's/^MODE=print;/MODE=install;/' bin/launchagent.sh"
  mutate "backup keeps key files"               "sed -i.bak -E 's/^for f in deployer\/intent.toml/cp \"\$EDMA_SECRETS_DIR\"\/*.env \"\$dest\"\/ 2>\/dev\/null; for f in deployer\/intent.toml/' bin/backup.sh"
  mutate "backup scan removed"                  "sed -i.bak -E 's/^  mv \"\\\$dest\" \"\\\$dest.REFUSED\"/  :/; s/^  die \"a file in the backup looks like a key.*/  :/' bin/backup.sh"
  mutate "short clocks by default"              "sed -i.bak -E 's/EDMA_STANDARD_CLOCKS:-1/EDMA_STANDARD_CLOCKS:-0/' config/host.env"
  mutate "clocks guard of step 02 removed"      "sed -i.bak -E '/EDMA_STANDARD_CLOCKS is not set/d' ../scripts/02-bootstrap.sh"
  mutate "admin delay of the rehearsal"         "sed -i.bak -E 's/EDMA_LAUNCH_ADMIN_DELAY:-172800/EDMA_LAUNCH_ADMIN_DELAY:-60/' config/host.env"
  mutate "a Safe with one signature"            "sed -i.bak -E 's/EDMA_LAUNCH_SAFE_THRESHOLD:-2/EDMA_LAUNCH_SAFE_THRESHOLD:-1/' config/host.env"
  mutate "launch path with keys.env"            "sed -i.bak -E 's/^(launch_mode\(\) .*) && \[ ! -f .*/\1; }/' ../scripts/lib.sh"
  mutate "USDvf open on the launch"             "sed -i.bak -E '/USDvf launches closed/d' ../scripts/lib.sh"
  mutate "sending without a dry run"            "sed -i.bak -E 's/^require_dry_run\(\) \{.*/require_dry_run() { return 0/' ../scripts/lib.sh"
  mutate "dry run not bound to the addresses"   "sed -i.bak -E 's/cat \"\\\$SECRETS_DIR\/roles.env\" /cat /' ../scripts/lib.sh"
  mutate "dry run not bound to the settings"    "sed -i.bak -E '/env \| grep .\^EDMA_LAUNCH_/s/env/true/' ../scripts/lib.sh"
  mutate "step 05 sends without a dry run"      "sed -i.bak -E 's/require_dry_run 05-edma-deploy.sh; //' ../scripts/05-edma-deploy.sh"
  mutate "the typed key as an argument"         "sed -i.bak -E 's/-e DEPLOYER_ROLE -e DEPLOYER_PRIVATE_KEY /-e DEPLOYER_PRIVATE_KEY=\"\\\$DEPLOYER_PRIVATE_KEY\" /' ../scripts/lib.sh"
  mutate "all secrets in a script container"    "sed -i.bak -E 's/^    secrets=\(\)/    :/' ../scripts/lib.sh"
  mutate "the template's commented zeros refused" "sed -i.bak -E '/roles.env \] && grep -Eq/s/\^\[\[:space:\]\]\*\[A-Z\]/[A-Z]/' lib/common.sh"
  mutate "watchdog: stopped without a container" "sed -i.bak -E 's/if \[ -n \"\\\$ids\" \] && docker stop .*; then/if true; then/' bin/launch-cost.sh"
  mutate "watchdog: one reading is enough"      "sed -i.bak -E 's/\"\\\$over\" -ge 2/\"\\\$over\" -ge 1/' bin/launch-cost.sh"
  mutate "watchdog: an empty balance counts"    "sed -i.bak -E 's/^  \[\[ \"\\\$b\" =~ .* && (awk.*)/  \1/' bin/launch-cost.sh"
  mutate "op-deployer without its label"        "sed -i.bak -E 's/--label \"edma.op-deployer=\\\$PROJECT\" //' ../scripts/lib.sh"
  mutate "step 02 on old volumes"               "sed -i.bak -E '/^  fresh_volumes 02/d' ../scripts/02-bootstrap.sh"
  mutate "step 04 on old volumes"               "sed -i.bak -E '/^  fresh_volumes /d' ../scripts/04-up.sh"
  mutate "volumes of another genesis accepted"  "sed -i.bak -E 's/\[ \"\\\$had\" != \"\\\$1\" \] \|\| \[ \"\\\$1\" = 02 \] \|\| return 0/[ -z \"\\\$had\" ] || [ \"\\\$1\" = 02 ] || return 0/' ../scripts/docker-state.sh"
  mutate "a recorded chain deployed again"      "sed -i.bak -E 's/\(\.opChainDeployments/.appliedIntent and (.opChainDeployments/' ../scripts/lib.sh"
  mutate "step 02 under a recorded chain"       "sed -i.bak -E 's/ && ! chain_recorded \|\| die/ || die/' ../scripts/02-bootstrap.sh"
  mutate "step 03 over lost records"            "sed -i.bak -E '/config.rollup.json exists, but/d' ../scripts/03-apply.sh"
  mutate "step 03 beside another op-deployer"   "sed -i.bak -E '/op-deployer is already working/d' ../scripts/03-apply.sh"
  mutate "volumes not recorded after 03"        "sed -i.bak -E 's/ fresh_volumes .*; fi/ fi/' ../scripts/03-apply.sh"
  mutate "restore beside other volumes"         "sed -i.bak -E 's/; else fresh_volumes .*; fi/; fi/' bin/restore.sh"
  mutate "recovery beside other volumes"        "sed -i.bak -E '/^fresh_volumes /d' bin/recover-from-l1.sh"
  mutate "backup without the ABIs"              "sed -i.bak -E '/edma.artifacts. -type f/d' bin/backup.sh"
  mutate "L1 Safe with any owners"              "sed -i.bak -E 's/owners: SAFE_OWNERS.map[^,]*, min/min/' ../smoke/check-roles.js"
  mutate "L1 Safe with one signature"           "sed -i.bak -E 's/\\? 1 : 2, singletons/? 1 : 1, singletons/' ../smoke/check-roles.js"
  mutate "a Safe with a guard"                  "sed -i.bak -E '/BigInt.guard. !== 0n/d' ../smoke/lib.js"
  mutate "a guardian without gas on L2"         "sed -i.bak -E 's/\\[\"EDMA_GUARDIAN\", \"0.02\"\\], //' ../smoke/prepare-l2.js"
  mutate "more gas money than the deposit"      "sed -i.bak -E 's/\\[\"EDMA_GUARDIAN\", \"0.02\"/[\"EDMA_GUARDIAN\", \"0.2\"/' ../smoke/prepare-l2.js"
  mutate "spend counted from the watchdog"      "sed -i.bak -E '/!= --start/d' bin/launch-cost.sh"
  mutate "service keys not compared in 02"      "sed -i.bak -E 's/launch_check; service_keys_check/launch_check/' ../scripts/02-bootstrap.sh"
  mutate "service keys not compared in roles"   "sed -i.bak -E 's/launch_check; service_keys_check/launch_check/' bin/launch-step.sh"
  mutate "an RPC error means not deployed"      "sed -i.bak -E 's/^    \|\| die \"the chain on port.*/    || code=0x/' ../scripts/05-edma-deploy.sh"
  mutate "a second EDM pair"                    "sed -i.bak -E 's/^if launch_mode && \[ -n \"\\\$USED_EDM\" \]/if false/' ../scripts/05-edma-deploy.sh"
  mutate "steps without the record of 01"       "sed -i.bak -E 's/^if \[ \"\\\$step\" != 01 \]; then/if false; then/' bin/launch-step.sh"
  mutate "step 02 under a deployed chain"       "sed -i.bak -E '/this chain is deployed already/d' ../scripts/02-bootstrap.sh"
  mutate "a cut-off apply repeated"              "sed -i.bak -E '/^ *mv .*state.json/d' ../scripts/03-apply.sh"
  mutate "a weak admin accepted"                "sed -i.bak -E '/EDMA_ACCEPT_WEAK_ADMIN:-0/d' bin/launch-step.sh"
  mutate "changed settings not confirmed"       "sed -i.bak -E '/not confirmed; nothing was sent/d' bin/launch-step.sh"
  mutate "the chain not read back"              "sed -i.bak -E '/^  chain_check/d' ../scripts/04-up.sh"
  mutate "compiler image not pinned"            "sed -i.bak -E 's/\"\\\$\{NODE_IMAGE:-node:22\}\" bash/node:22 bash/' ../../scripts/docker-hardhat.sh"
  mutate "dry run not bound to dependencies"    "sed -i.bak -E 's/^  \{ echo \"\\\$deps\"; /  { /' ../scripts/lib.sh"
  [ "$st" -eq 0 ] && echo "SELF-TEST: OK ($n mutations detected)" || echo "SELF-TEST: $st of $n mutation(s) NOT detected"
  rc=$((rc + st))
fi
exit $(( rc > 0 ? 1 : 0 ))
