#!/bin/bash
# macOS facts for the preflight, the autostart and the health check. Sourced after common.sh.
# The parsing functions take TEXT (the output of diskutil / pmset / Docker's settings file), so
# test/validate.sh can prove them on fixtures without touching the machine.

# ── the external volume ───────────────────────────────────────────────────────────────────────
# volume_mounted <mount point>: listed in the mount table (no access to its content needed, so no
# macOS privacy prompt for removable volumes).
volume_mounted() { mount | grep -Fq " on $1 ("; }

# diskutil_field <text> <field>: the value of "   Field:   value" in `diskutil info` output.
diskutil_field() { printf '%s\n' "$1" | awk -v f="$2" -F': *' '{ k=$1; sub(/^ +/, "", k); if (k == f) { sub(/^[^:]*: */, ""); print; exit } }'; }

# volume_problems <diskutil info text>: one line per problem (empty = suitable). APFS is required;
# an SSD and an external location are expected (warnings, as USB bridges sometimes hide them).
volume_problems() {
  local t="$1" fs ssd loc
  fs="$(diskutil_field "$t" "File System Personality")"
  [ -n "$fs" ] || fs="$(diskutil_field "$t" "Type (Bundle)")"
  case "$fs" in APFS*|apfs*) ;; "") echo "FAIL file system unknown (diskutil gave no File System Personality)" ;; *) echo "FAIL file system is '$fs': APFS is required" ;; esac
  ssd="$(diskutil_field "$t" "Solid State")"
  case "$ssd" in Yes) ;; "") echo "WARN diskutil does not say whether it is an SSD (common behind USB bridges)" ;; *) echo "WARN Solid State: $ssd (an SSD is expected: op-reth and Postgres are random-I/O heavy)" ;; esac
  loc="$(diskutil_field "$t" "Device Location")"
  case "$loc" in External|"") ;; *) echo "WARN Device Location: $loc (expected External)" ;; esac
  if [ "$(diskutil_field "$t" "Read-Only Volume")" = "Yes" ]; then echo "FAIL the volume is read-only"; fi
}

# ── Docker Desktop ────────────────────────────────────────────────────────────────────────────
# The settings file of Docker Desktop (current name first).
docker_settings_file() {
  local d="$HOME/Library/Group Containers/group.com.docker"
  for f in "$d/settings-store.json" "$d/settings.json"; do [ -f "$f" ] && { echo "$f"; return 0; }; done
  return 1
}
# docker_setting <json text> <key>: the value under the current (Capitalised) or older (camelCase)
# key name of Docker Desktop's settings file.
docker_setting() {
  local lc; lc="$(printf '%s' "$2" | awk '{ print tolower(substr($0,1,1)) substr($0,2) }')"
  printf '%s' "$1" | jq -r --arg k "$2" --arg l "$lc" '(.[$k] // .[$l]) // empty | tostring' 2>/dev/null
}
# data_on_volume <data folder> <volume mount point>: Docker's disk image folder is on the volume.
data_on_volume() { case "$1/" in "$2"/*) return 0 ;; *) return 1 ;; esac; }

# ── where Docker's data lives (EDMA_DOCKER_DATA: external | internal) ─────────────────────────
# Docker Desktop's own default when the settings file names no folder (always the internal disk).
docker_default_data_folder() { printf '%s' "$HOME/Library/Containers/com.docker.docker/Data/vms/0/data"; }
# docker_data_mode: prints external or internal; anything else is an error (never a silent default:
# a typo must not switch the missing-disk guard off).
docker_data_mode() {
  case "${EDMA_DOCKER_DATA:-}" in external|internal) printf '%s' "$EDMA_DOCKER_DATA" ;;
    *) echo "EDMA_DOCKER_DATA must be external or internal, got: '${EDMA_DOCKER_DATA:-}'" >&2; return 1 ;; esac
}
# docker_data_problem <mode> <data folder, may be empty> <external volume>: one line saying why
# Docker's data folder does not fit the mode (empty = it fits). Pure text: no disk is touched.
#   external  the folder must be set and on the external volume;
#   internal  the folder must be Docker's default (empty) or a path outside /Volumes: a data folder
#             on a removable volume needs mode external, whose checks wait for that volume.
docker_data_problem() {
  local mode="$1" data="$2" vol="$3"
  case "$mode" in
    external)
      if [ -z "$data" ]; then echo "Docker's disk image folder is the default (internal disk), not on $vol"
      elif ! data_on_volume "$data" "$vol"; then echo "Docker's disk image folder is '$data', not on $vol"; fi ;;
    internal)
      case "$data/" in /Volumes/*) echo "Docker's disk image folder is '$data', on a removable volume: EDMA_DOCKER_DATA=internal is for the internal disk (set EDMA_DOCKER_DATA=external and EDMA_EXTERNAL_VOLUME to that volume)" ;; esac ;;
    *) echo "unknown EDMA_DOCKER_DATA '$mode'" ;;
  esac
}
# docker_data_path <data folder, may be empty>: the folder whose disk the free-space checks
# measure in mode internal (Docker's default when none is set; the home folder if that does not
# exist yet, which is on the same internal disk).
docker_data_path() {
  local p="${1:-$(docker_default_data_folder)}"
  [ -d "$p" ] || p="$HOME"
  printf '%s' "$p"
}
# free_gb <path>: whole GB free on the disk that holds the path (a name with spaces is fine: the
# value is the fourth column of `df -Pk`, before the mount point).
free_gb() { echo $(( $(df -Pk "$1" | awk 'NR==2 {print $4}') / 1048576 )); }

# ── power ─────────────────────────────────────────────────────────────────────────────────────
# pmset_ac_value <`pmset -g custom` text> <name>: the setting under "AC Power:".
pmset_ac_value() {
  printf '%s\n' "$1" | awk -v n="$2" '/^AC Power:/ { ac=1; next } /^[A-Za-z].*:$/ { ac=0 } ac && $1 == n { print $2; exit }'
}
on_ac_power() { pmset -g batt 2>/dev/null | grep -q "AC Power"; }
keep_awake_loaded() { launchctl print "gui/$(id -u)/com.edma.testnet.keepawake" >/dev/null 2>&1; }
