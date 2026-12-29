#!/bin/bash
# Is this Mac ready to run the public testnet? Reads only; changes nothing. Prints one line per
# check (✓ ok, ! warning, ✗ failure) and the exact command for whatever the OWNER should change
# (system settings are the owner's: this script never runs sudo, pmset or tmutil changes).
#
#   bin/mac-preflight.sh            all checks (Docker must be running)
#   bin/mac-preflight.sh --no-docker  only what needs no Docker daemon
# Exit code: 0 no failure (warnings allowed), 1 at least one failure.
. "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"
. "$MAC_DIR/lib/mac.sh"
DOCKER=true; [ "${1:-}" = "--no-docker" ] && DOCKER=false
fails=0; warns=0
ok()   { printf '   ✓ %s\n' "$*"; }
bad()  { printf '   ✗ %s\n' "$*"; fails=$((fails + 1)); }
soft() { printf '   ! %s\n' "$*"; warns=$((warns + 1)); }
cmd()  { printf '       → %s\n' "$*"; }

say "Machine"
[ "$(uname -s)" = Darwin ] || bad "not macOS ($(uname -s)): this setup is for the owner's MacBook"
if [ "$(uname -m)" = arm64 ]; then ok "Apple Silicon ($(sysctl -n machdep.cpu.brand_string 2>/dev/null || echo arm64))"; else bad "not Apple Silicon ($(uname -m))"; fi
ver="$(sw_vers -productVersion 2>/dev/null || echo 0)"
if [ "${ver%%.*}" -ge 14 ] 2>/dev/null; then ok "macOS $ver"; else soft "macOS $ver: Docker Desktop supports the current and two previous major releases"; fi
mem_gb=$(( $(sysctl -n hw.memsize 2>/dev/null || echo 0) / 1073741824 ))
[ "$mem_gb" -ge 16 ] && ok "RAM ${mem_gb} GB" || soft "RAM ${mem_gb} GB (the budget assumes 16 GB with 12 GB for Docker)"

space_check() { local gb; gb="$(free_gb "$(data_disk)")"; ge "$gb" "$HEALTH_MIN_DISK_GB" && ok "${gb} GB free" || bad "only ${gb} GB free (minimum $HEALTH_MIN_DISK_GB)"; }
say "Disk for Docker's data (EDMA_EXTERNAL_VOLUME: $EDMA_EXTERNAL_VOLUME)"
if ! external_volume; then
  ok "internal disk, no external volume to wait for"
  space_check
elif volume_mounted "$EDMA_EXTERNAL_VOLUME"; then
  ok "mounted"
  t="$(diskutil info "$EDMA_EXTERNAL_VOLUME" 2>/dev/null || true)"
  probs="$(volume_problems "$t")"
  if [ -z "$probs" ]; then ok "APFS, solid state, external ($(diskutil_field "$t" "Protocol"))"; fi
  while IFS= read -r p; do
    case "$p" in FAIL*) bad "${p#FAIL }" ;; WARN*) soft "${p#WARN }" ;; esac
  done <<< "$probs"
  space_check
else
  bad "not mounted: plug the SSD in (Docker's disk image lives on it), or EDMA_EXTERNAL_VOLUME=none in $EDMA_HOME/host.local.env if this Mac has none"
fi

say "Docker Desktop settings"
if sf="$(docker_settings_file)"; then
  js="$(cat "$sf")"
  data="$(docker_setting "$js" DataFolder)"
  p="$(data_folder_problem "$data")"
  if [ -z "$p" ]; then ok "disk image folder: ${data:-default (internal disk)}"
  else bad "$p"; cmd "Docker Desktop → Settings → Resources → Advanced → Disk image location"; fi
  m="$(docker_setting "$js" MemoryMiB)"
  if [ -n "$m" ] && [ "$m" -ge 12288 ] 2>/dev/null; then ok "memory ${m} MiB"; else bad "memory ${m:-?} MiB: 12288 (12 GB) planned"; cmd "Docker Desktop → Settings → Resources → Memory limit: 12 GB"; fi
  d="$(docker_setting "$js" DiskSizeMiB)"
  if [ -z "$d" ]; then info "virtual disk limit not in the settings file (checked below from inside Docker)"
  elif [ "$d" -ge 204800 ] 2>/dev/null; then ok "virtual disk limit $((d / 1024)) GB"
  else soft "virtual disk limit $((d / 1024)) GB: raise to ≥ 200 GB (the chain, Blockscout and other containers share it)"; cmd "Docker Desktop → Settings → Resources → Advanced → Disk usage limit"; fi
  a="$(docker_setting "$js" AutoStart)"
  [ "$a" = true ] && ok "starts at login" || soft "Docker Desktop does not start at login"; [ "$a" = true ] || cmd "Docker Desktop → Settings → General → Start Docker Desktop when you sign in"
else
  soft "Docker Desktop's settings file not found: disk image location and memory not checked"
fi

if $DOCKER; then
  say "Docker engine"
  if docker_up; then
    memb="$(docker info --format '{{.MemTotal}}' 2>/dev/null || echo 0)"
    ge "$memb" 11811160064 && ok "engine up, $((memb / 1048576)) MiB for containers" || bad "engine has only $((memb / 1048576)) MiB (expected ≈ 12 GB)"
    cv="$(docker compose version --short 2>/dev/null | sed 's/^v//')"
    if printf '%s\n%s\n' "2.24.4" "$cv" | sort -V -C 2>/dev/null; then ok "docker compose $cv (≥ 2.24.4: include, !override, optional env files)"
    else bad "docker compose ${cv:-missing}: 2.24.4 or newer needed"; fi
    set -a; # shellcheck disable=SC1091
    . "$MAC_DIR/config/versions.env"; set +a
    vm_kb="$(docker run --rm --network none --entrypoint df "$NGINX_IMAGE" -Pk / 2>/dev/null | awk 'NR==2 {print $4}' || echo 0)"
    ge "$((${vm_kb:-0} / 1048576))" 200 && ok "$((${vm_kb:-0} / 1048576)) GB free inside Docker's disk image" \
      || soft "only $((${vm_kb:-0} / 1048576)) GB free inside Docker's disk image: raise Docker Desktop's disk usage limit (≥ 200 GB)"
    vm_t="$(docker run --rm --network none --entrypoint date "$NGINX_IMAGE" +%s 2>/dev/null || echo 0)"
    skew=$(( vm_t - $(date +%s) )); skew=${skew#-}
    [ "$skew" -le 2 ] && ok "Docker VM clock within ${skew} s of the Mac" || bad "Docker VM clock is ${skew} s off the Mac's (after sleep?): restart Docker Desktop"
    if r="$(bash "$MAC_DIR/bin/deps-volume.sh" check 2>&1)"; then ok "volume edma-contracts-work: $r"
    else bad "volume edma-contracts-work: ${r#ERROR: }"; cmd "bin/deps-volume.sh unpack <file> (README, \"A new Mac\")"; fi
    docker image inspect edma-explorer:local >/dev/null 2>&1 && ok "image edma-explorer:local present" \
      || soft "image edma-explorer:local missing: the explorer needs it (README, \"A new Mac\")"
  else
    bad "Docker engine not reachable: start Docker Desktop"
  fi
fi

say "Power and sleep"
if on_ac_power; then ok "on AC power"; else soft "on battery: the testnet stops when the Mac sleeps or the battery runs out"; fi
pc="$(pmset -g custom 2>/dev/null || true)"
s="$(pmset_ac_value "$pc" sleep)"; ds="$(pmset_ac_value "$pc" disksleep)"
if [ "$s" = 0 ]; then ok "system sleep on AC: never"
elif keep_awake_loaded; then ok "system sleep on AC: ${s:-?} min, but the keep-awake agent holds the Mac awake"
else bad "system sleep on AC after ${s:-?} min: the chain stops while asleep"; cmd "sudo pmset -c sleep 0      (or: bin/launchagent.sh --install --keep-awake)"; fi
[ "$ds" = 0 ] && ok "disk sleep on AC: never" || { soft "disk sleep on AC after ${ds:-?} min (the disk may spin down/park)"; cmd "sudo pmset -c disksleep 0"; }
[ "$(pmset -g 2>/dev/null | awk '$1 == "SleepDisabled" {print $2}')" = 1 ] && soft "SleepDisabled 1: the Mac stays awake with the lid closed — watch its temperature (README, \"Lid\")" \
  || info "closing the lid will sleep the Mac (README, \"Lid\"): keep it open, or clamshell with an external display and power"

say "Time"
if pgrep -x timed >/dev/null 2>&1; then ok "macOS time service running"; else soft "timed is not running: check System Settings → General → Date & Time → Set automatically"; fi
if l1="$(rpc_local "$L1_HOST_PORT" eth_getBlockByNumber '["latest",false]' 2>/dev/null | jq -r '.result.timestamp // empty' 2>/dev/null)" && [ -n "$l1" ]; then
  d=$(( $(date +%s) - $(hex_to_dec "$l1") ))
  [ "$d" -ge -5 ] && [ "$d" -le 60 ] && ok "L1 head is ${d} s old by this Mac's clock" || bad "L1 head is ${d} s old by this Mac's clock: clock or L1 provider wrong"
else
  info "L1 proxy not running: clock against L1 not checked"
fi

say "Secrets layout ($EDMA_HOME)"
# shellcheck disable=SC2046
if check_secrets $(needed_secret_sets); then ok "all secret files of the active profiles present, 0600, outside the repository"; else fails=$((fails + 1)); fi

say "Backups and repository"
if [ -n "${data:-}" ] && command -v tmutil >/dev/null 2>&1; then
  if tmutil isexcluded "$data" 2>/dev/null | grep -q '\[Excluded\]'; then ok "Docker's disk image is excluded from Time Machine"
  else soft "Time Machine would copy Docker's disk image (hundreds of GB, always changing)"; cmd "sudo tmutil addexclusion -p \"$data\""; fi
fi
if [ -d "$EDMA_REPO_DIR/.git" ] || [ -f "$EDMA_REPO_DIR/.git" ]; then
  dirty="$(git -C "$EDMA_REPO_DIR" status --porcelain -- packages/contracts/script ops testnet 2>/dev/null | wc -l | tr -d ' ')"
  [ "$dirty" = 0 ] && ok "the scripts the live services mount are committed ($(git -C "$EDMA_REPO_DIR" rev-parse --short HEAD))" \
    || soft "$dirty uncommitted change(s) under script/, ops/, testnet/: the keeper and relayer run this tree — run the host from its own clone or worktree (README, \"Which tree runs\")"
fi

echo
if [ "$fails" -eq 0 ]; then echo "PREFLIGHT OK ($warns warning(s))"; exit 0; else echo "PREFLIGHT FAILED: $fails failure(s), $warns warning(s)"; exit 1; fi
