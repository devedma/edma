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
#      and the budget leaves the reserve (≥ 4 GiB by default) of Docker's memory
#      (EDMA_DOCKER_MEMORY_MIB, ≤ 12 GiB by default) to other containers; the preflight checks
#      the same plan and the engine against the same setting
#   4. secrets guard (functional, temporary directories): accepted when 0700/0600 and outside the
#      repository; refused when a file is group/world readable, the directory is 0755, inside the
#      "repository", a placeholder is left, a file is a symlink; messages never contain a value
#   5. L1 proxy: renders a sentinel provider URL into the config and never prints it; refuses a
#      query-string key, plain http to a public host, a path with characters nginx would parse
#   6. external volume: the diskutil parser accepts APFS/SSD/external, refuses HFS+ and read-only;
#      Docker's data folder must be on the volume; pmset's AC "sleep" value is read.
#      EDMA_DOCKER_DATA (functional: the autostart and the preflight run against a fake HOME and a
#      stand-in docker command): external still waits for the volume and refuses a data folder
#      elsewhere; internal waits for no volume, refuses a data folder on a removable volume, and
#      still refuses to start a launched chain whose Docker volume is missing; any other value is
#      refused; a volume name with a space works
#   7. no secret printed or committed: no set -x, no rm -rf, no `compose config` without the guard,
#      no 64-hex key or filled key variable in a committed file; the tunnel token only as a file
#   8. chain settings of the launch: batcher on calldata, 150-block channels, 4 confirmations,
#      hourly proposals, op-node 4 L1 confirmations; the L1 proxy replaces anvil
#      bin/launch-step.sh: before op-deployer spends anything (steps 02, 03) the L2 ProxyAdmin
#      owner of roles.env is checked against the alias of a Safe L1 owner; the rehearsal's smoke
#      test (07) is refused on Sepolia
#   9. LaunchAgents: without --install nothing is written; templates lint after rendering
#  10. backup: keys and provider URLs never enter a backup (a planted key file refuses it)
#  11. every shell script parses (bash -n)
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TESTNET="$(cd "$HERE/.." && pwd)"
TMPROOT="${TMPDIR:-/tmp}"

validate() { # <mac-host dir> → prints findings, returns the number of failures
  local root="$1" fails=0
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
  vars="$(sed -nE 's/^([A-Z_]+_IMAGE)=.*/\1/p' "$root/config/versions.env" "$TESTNET/versions.env" | sort -u)"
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
  local dmem reserve
  dmem="$(sed -nE 's/^EDMA_DOCKER_MEMORY_MIB="\$\{EDMA_DOCKER_MEMORY_MIB:-([0-9]+)\}"/\1/p' "$root/config/host.env")"
  reserve="$(sed -nE 's/^EDMA_MEM_RESERVE_MIB="\$\{EDMA_MEM_RESERVE_MIB:-([0-9]+)\}"/\1/p' "$root/config/host.env")"
  [ -n "$dmem" ] && [ "$dmem" -le 12288 ] && ok "Docker memory asked by default: $dmem MiB (≤ 12 GiB: a 16 GB Mac can give it)" || no "host.env: EDMA_DOCKER_MEMORY_MIB default ${dmem:-missing} is above 12288 (a 16 GB Mac cannot give it)"
  [ -n "$reserve" ] && [ "$reserve" -ge 4096 ] && ok "default reserve for other containers: $reserve MiB (≥ 4 GiB)" || no "host.env: EDMA_MEM_RESERVE_MIB default ${reserve:-missing} leaves less than 4 GiB to other containers"
  [ -n "$budget" ] && [ -n "$dmem" ] && [ -n "$reserve" ] && [ "$budget" -le $((dmem - reserve)) ] && ok "budget leaves ≥ $reserve MiB of $dmem MiB to other containers" || no "budget ${budget:-?} MiB leaves less than ${reserve:-?} MiB of ${dmem:-?} MiB to other containers"
  grep -q 'if \[ "$EDMA_MEM_BUDGET_MIB" -le "$budget_room" \]; then ok' "$root/bin/mac-preflight.sh" \
    && grep -q 'budget_room=$(( EDMA_DOCKER_MEMORY_MIB - EDMA_MEM_RESERVE_MIB ))' "$root/bin/mac-preflight.sh" \
    && grep -q 'ge "$memb" "$(( (EDMA_DOCKER_MEMORY_MIB - 1024) \* 1048576 ))"' "$root/bin/mac-preflight.sh" \
    && ok "preflight checks the memory plan and the engine against EDMA_DOCKER_MEMORY_MIB" || no "preflight does not check the memory plan / the engine's memory against EDMA_DOCKER_MEMORY_MIB"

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
    # EDMA_DOCKER_DATA: where Docker's data must be, per mode (text in, reason out)
    [ -z "$(docker_data_problem external "/Volumes/Test SSD/Docker" "/Volumes/Test SSD")" ] || exit 10
    [ -n "$(docker_data_problem external "" "/Volumes/Test SSD")" ] || exit 11
    [ -n "$(docker_data_problem external "/Users/x/Library/Containers/com.docker.docker/Data/vms/0/data" "/Volumes/Test SSD")" ] || exit 12
    [ -n "$(docker_data_problem external "/Volumes/Test SSD2/Docker" "/Volumes/Test SSD")" ] || exit 13
    [ -z "$(docker_data_problem internal "" "/Volumes/Test SSD")" ] || exit 14
    [ -z "$(docker_data_problem internal "/Users/x/Library/Containers/com.docker.docker/Data/vms/0/data" "/Volumes/Test SSD")" ] || exit 15
    [ -n "$(docker_data_problem internal "/Volumes/Test SSD/Docker" "/Volumes/Test SSD")" ] || exit 16
    [ -n "$(docker_data_problem internal "/Volumes/Other/Docker" "/Volumes/Test SSD")" ] || exit 17
    [ "$(EDMA_DOCKER_DATA=internal docker_data_mode)" = internal ] && [ "$(EDMA_DOCKER_DATA=external docker_data_mode)" = external ] || exit 18
    ( EDMA_DOCKER_DATA=Internal docker_data_mode >/dev/null 2>&1 ) && exit 19
    ( EDMA_DOCKER_DATA= docker_data_mode >/dev/null 2>&1 ) && exit 20
    [ "$(free_gb /)" -ge 0 ] 2>/dev/null || exit 21
    exit 0
  ) && ok "volume, Docker settings, Docker-data mode and pmset parsers" || no "volume/Docker settings/Docker-data mode/pmset parser test $? failed"
  grep -q '^EDMA_DOCKER_DATA="${EDMA_DOCKER_DATA:-external}"$' "$root/config/host.env" && ok "Docker data on the external volume by default (EDMA_DOCKER_DATA)" || no "host.env: EDMA_DOCKER_DATA does not default to external"

  # 6b. EDMA_DOCKER_DATA, functional: bin/autostart.sh and bin/mac-preflight.sh against a fake
  # HOME (Docker Desktop's settings file) and a stand-in `docker` (no daemon is contacted).
  local fh="$t/dd home" shim="$t/shim" rcx
  mkdir -p "$fh/Library/Group Containers/group.com.docker" "$shim" "$t/ah/run/config"; chmod 700 "$t/ah" "$t/ah/run"
  printf '%s\n' '#!/bin/bash' 'case "$1 ${2:-}" in "info "*) exit 0 ;; "volume inspect") exit 1 ;; *) echo "stand-in docker: unexpected $*" >&2; exit 97 ;; esac' > "$shim/docker"; chmod 755 "$shim/docker"
  dd_settings() { printf '%s\n' "$1" > "$fh/Library/Group Containers/group.com.docker/settings-store.json"; }
  autostart() { # <EDMA_DOCKER_DATA> <volume> → the exit code; output in $t/as.out
    ( export HOME="$fh" EDMA_HOME="$t/ah" EDMA_REPO_DIR="$t/repo" EDMA_DOCKER_DATA="$1" EDMA_EXTERNAL_VOLUME="$2" EDMA_AUTOSTART_TIMEOUT=0 PATH="$shim:$PATH"
      bash "$root/bin/autostart.sh" ) > "$t/as.out" 2>&1; echo $?; }
  dd_settings '{"DataFolder":"/Volumes/No Such EDMA Disk/Docker"}'
  rcx="$(autostart external "/Volumes/No Such EDMA Disk")"
  [ "$rcx" = 2 ] && ok "autostart, external: a missing volume (name with a space) is waited for, then refused (exit 2)" || no "autostart, external, volume missing: exit $rcx, expected 2: $(tail -1 "$t/as.out")"
  rcx="$(autostart internal "/Volumes/No Such EDMA Disk")"
  [ "$rcx" = 4 ] && grep -q "on a removable volume" "$t/as.out" && ok "autostart, internal: a data folder on a removable volume is refused (exit 4)" || no "autostart, internal, data on /Volumes: exit $rcx, expected 4: $(tail -1 "$t/as.out")"
  dd_settings '{"DataFolder":null}'
  echo '{}' > "$t/ah/run/config/genesis.json"
  rcx="$(autostart internal "/Volumes/No Such EDMA Disk")"
  [ "$rcx" = 5 ] && grep -q "no volume to wait for" "$t/as.out" && ok "autostart, internal: no volume waited for; a launched chain without its Docker volume is still refused (exit 5)" || no "autostart, internal, default data folder: exit $rcx, expected 5: $(tail -1 "$t/as.out")"
  rcx="$(autostart "" "/Volumes/No Such EDMA Disk")"
  [ "$rcx" = 2 ] && ok "autostart: an empty EDMA_DOCKER_DATA means external (the default), not internal" || no "autostart with EDMA_DOCKER_DATA empty: exit $rcx, expected 2 (external)"
  rcx="$(autostart none "/Volumes/No Such EDMA Disk")"
  [ "$rcx" = 8 ] && ok "autostart: an unknown EDMA_DOCKER_DATA is refused (exit 8)" || no "autostart with EDMA_DOCKER_DATA=none: exit $rcx, expected 8"
  preflight() { # <EDMA_DOCKER_DATA> [NAME=VALUE]... → output in $t/pf.out (the exit code depends on the machine)
    local m="$1"; shift
    ( export HOME="$fh" EDMA_HOME="$t/ah" EDMA_REPO_DIR="$t/repo" EDMA_DOCKER_DATA="$m" EDMA_EXTERNAL_VOLUME="/Volumes/No Such EDMA Disk" "$@"
      bash "$root/bin/mac-preflight.sh" --no-docker ) > "$t/pf.out" 2>&1 || true; }
  preflight internal
  grep -q "✓ disk image folder on the internal disk" "$t/pf.out" && ! grep -q "External volume" "$t/pf.out" \
    && ok "preflight, internal: Docker's default data folder accepted, no external volume asked for" || no "preflight, internal: default data folder not accepted, or an external volume asked for"
  preflight external
  grep -q "✗ not mounted" "$t/pf.out" && grep -q "✗ Docker's disk image folder is the default (internal disk)" "$t/pf.out" \
    && ok "preflight, external: a missing volume and a data folder on the internal disk both fail" || no "preflight, external: a missing volume or an internal data folder passed"
  dd_settings '{"DataFolder":"/Volumes/No Such EDMA Disk/Docker","MemoryMiB":4096}'
  preflight internal
  grep -q "✗ Docker's disk image folder is '/Volumes/No Such EDMA Disk/Docker', on a removable volume" "$t/pf.out" \
    && ok "preflight, internal: a data folder on a removable volume fails" || no "preflight, internal: a data folder on a removable volume passed"
  grep -q "✗ memory 4096 MiB" "$t/pf.out" && ok "preflight: a Docker memory limit below EDMA_DOCKER_MEMORY_MIB fails" || no "preflight accepted a 4 GiB Docker"
  preflight internal EDMA_DOCKER_MEMORY_MIB=8192
  grep -q "✗ memory plan" "$t/pf.out" && ok "preflight: a smaller Docker without a smaller plan fails (budget + reserve > Docker's memory)" || no "preflight accepted a budget + reserve above Docker's memory"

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

  local ls="$root/bin/launch-step.sh"
  awk '/^    check_l2_owner$/ { c = NR } /launch-cost.sh" \|\| die "launch cost guard failed/ { g = NR } END { exit !(c && g && c < g) }' "$ls" \
    && grep -q 'why="$(l2_owner_problem "$l1" "$code" "${L2_PROXY_ADMIN_OWNER_ADDRESS:-}")"' "$ls" && grep -q '\[ -z "$why" \] || die "$why"' "$ls" \
    && ok "launch steps 02/03 check the L2 ProxyAdmin owner (the alias of a Safe L1 owner) before anything is spent" || no "launch-step.sh does not check the L2 ProxyAdmin owner before op-deployer runs"
  grep -q 'if real_sepolia; then die "step 07 is the rehearsal' "$ls" && ok "the rehearsal's smoke test (07) is refused on Sepolia" || no "launch-step.sh runs the rehearsal's smoke test on Sepolia"
  grep -q 'safe) exec bash "$S/launch-safe.sh" "$@" ;;' "$ls" && grep -q '\*) exec bash "$(script "$step")" "$@" ;;' "$ls" \
    && ok "launch-step.sh has the Safe step and hands --send on" || no "launch-step.sh lacks the Safe step or drops --send"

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
  printf 'BATCHER_ADDRESS=0x%040d\n' 1 > "$t/bh/roles.env"; printf 'OP_BATCHER_PRIVATE_KEY=%s\n' "$sentinel" > "$t/bh/batcher.env"
  out="$( export EDMA_HOME="$t/bh" EDMA_REPO_DIR="$t/repo" EDMA_BACKUP_DIR="$t/bk"; bash "$root/bin/backup.sh" --no-docker 2>&1)"
  if grep -rq "$sentinel" "$t/bk" 2>/dev/null || printf '%s' "$out" | grep -q "$sentinel"; then no "a key reached the backup or its output"; else ok "backup holds no key"; fi
  ls "$t/bk"/*/MANIFEST >/dev/null 2>&1 && ok "backup written with a MANIFEST" || no "backup not written: $out"
  printf 'OP_PROPOSER_PRIVATE_KEY=%s\n' "$sentinel" > "$t/bh/run/edma/oops.json"
  ( export EDMA_HOME="$t/bh" EDMA_REPO_DIR="$t/repo" EDMA_BACKUP_DIR="$t/bk2"; bash "$root/bin/backup.sh" --no-docker ) >/dev/null 2>&1 \
    && no "backup accepted a planted key" || ok "backup refuses a planted key"

  # 11. syntax
  local s
  for s in $scripts "$root/test/validate.sh"; do bash -n "$s" 2>/dev/null || no "bash -n: $s"; done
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
  copy() { local d; d="$(mktemp -d "$TMPROOT/edma-mac-mut.XXXXXX")"; mkdir -p "$d/mac-host"; ( cd "$HERE" && tar cf - . ) | ( cd "$d/mac-host" && tar xf - ); cp "$TESTNET/versions.env" "$d/"; echo "$d"; }
  d="$(copy)"; if TESTNET="$TESTNET" validate "$d/mac-host" >/dev/null 2>&1; then echo "  ✓ an unmodified copy passes"; else echo "  ✗ an unmodified copy FAILS: the self-test proves nothing"; st=$((st + 1)); fi; rm -r "$d"
  mutate() { # label, command run inside the copy
    local d; d="$(copy)"; n=$((n + 1))
    ( cd "$d/mac-host" && eval "$2" )
    if validate "$d/mac-host" >/dev/null 2>&1; then echo "  ✗ NOT detected: $1"; st=$((st + 1)); else echo "  ✓ detected: $1"; fi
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
  mutate "internal mode accepts a removable volume" "sed -i.bak -E 's#case \"\\\$data/\" in /Volumes/\\*\\) echo#case \"\$data/\" in /NoSuchRoot/*) echo#' lib/mac.sh"
  mutate "an unknown EDMA_DOCKER_DATA accepted"  "sed -i.bak -E 's/in external\\|internal\\) printf/in *) printf/' lib/mac.sh"
  mutate "Docker data on the internal disk by default" "sed -i.bak -E 's/EDMA_DOCKER_DATA:-external/EDMA_DOCKER_DATA:-internal/' config/host.env"
  mutate "autostart ignores where Docker's data is" "sed -i.bak -E 's/^  \\[ -z \"\\\$prob\" \\] \\|\\| stop_with 4 /  [ -z \"\$prob\" ] || : /' bin/autostart.sh"
  mutate "autostart never waits for the volume"  "sed -i.bak -E 's/^if \\[ \"\\\$mode\" = external \\]; then\$/if [ \"\$mode\" = never ]; then/' bin/autostart.sh"
  mutate "external mode accepts any data folder" "sed -i.bak -E 's/elif ! data_on_volume \"\\\$data\" \"\\\$vol\"; then echo/elif false; then echo/' lib/mac.sh"
  mutate "no reserve for other containers"      "sed -i.bak -E 's/EDMA_MEM_RESERVE_MIB:-4096/EDMA_MEM_RESERVE_MIB:-0/' config/host.env"
  mutate "Docker memory asked above 12 GiB"     "sed -i.bak -E 's/EDMA_DOCKER_MEMORY_MIB:-12288/EDMA_DOCKER_MEMORY_MIB:-16384/' config/host.env"
  mutate "preflight skips the memory plan"      "sed -i.bak -E 's/-le \"\\\$budget_room\" \\]; then ok/-le 999999 ]; then ok/' bin/mac-preflight.sh"
  mutate "preflight: engine memory hard-coded low" "sed -i.bak -E 's/\\(EDMA_DOCKER_MEMORY_MIB - 1024\\) \\* 1048576/(1024) * 1048576/' bin/mac-preflight.sh"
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
  mutate "launch steps skip the L2 owner alias check" "sed -i.bak -E '/^    check_l2_owner\$/d' bin/launch-step.sh"
  mutate "the smoke test runs on Sepolia"       "sed -i.bak -E 's/if real_sepolia; then die \"step 07/if false; then die \"step 07/' bin/launch-step.sh"
  mutate "launchagent installs by default"      "sed -i.bak -E 's/^MODE=print;/MODE=install;/' bin/launchagent.sh"
  mutate "backup keeps key files"               "sed -i.bak -E 's/^for f in deployer\/intent.toml/cp \"\$EDMA_SECRETS_DIR\"\/*.env \"\$dest\"\/ 2>\/dev\/null; for f in deployer\/intent.toml/' bin/backup.sh"
  mutate "backup scan removed"                  "sed -i.bak -E 's/^  mv \"\\\$dest\" \"\\\$dest.REFUSED\"/  :/; s/^  die \"a file in the backup looks like a key.*/  :/' bin/backup.sh"
  [ "$st" -eq 0 ] && echo "SELF-TEST: OK ($n mutations detected)" || echo "SELF-TEST: $st of $n mutation(s) NOT detected"
  rc=$((rc + st))
fi
exit $(( rc > 0 ? 1 : 0 ))
