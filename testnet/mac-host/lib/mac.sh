#!/bin/bash
# macOS facts for the preflight, the autostart and the health check. Sourced after common.sh.
# The parsing functions take TEXT (the output of diskutil / pmset / Docker's settings file), so
# test/validate.sh can prove them on fixtures without touching the machine.

# ── the disk that holds Docker's data ─────────────────────────────────────────────────────────
# EDMA_EXTERNAL_VOLUME=none (host.local.env): this Mac keeps Docker's data on its internal disk.
external_volume() { [ "$EDMA_EXTERNAL_VOLUME" != none ]; }
# data_disk: a path on the disk that holds Docker's data (none: the home folder's disk;
# data_folder_problem makes sure that Docker's data folder is not on another one).
data_disk() { if external_volume; then echo "$EDMA_EXTERNAL_VOLUME"; else echo "$HOME"; fi; }
free_gb() { echo $(( $(df -Pk "$1" | awk 'NR==2 {print $4}') / 1048576 )); }
# data_folder_problem <data folder, "" = Docker's default>: why it is not where the settings say
# (empty = right).
data_folder_problem() {
  if external_volume; then data_on_volume "$1" "$EDMA_EXTERNAL_VOLUME" || echo "Docker's disk image folder is '${1:-default (internal disk)}', not on $EDMA_EXTERNAL_VOLUME"
  elif data_on_volume "$1" /Volumes; then echo "Docker's disk image folder is '$1', but EDMA_EXTERNAL_VOLUME=none says internal disk: name that volume in host.local.env"
  fi
}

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

# ── power ─────────────────────────────────────────────────────────────────────────────────────
# pmset_ac_value <`pmset -g custom` text> <name>: the setting under "AC Power:".
pmset_ac_value() {
  printf '%s\n' "$1" | awk -v n="$2" '/^AC Power:/ { ac=1; next } /^[A-Za-z].*:$/ { ac=0 } ac && $1 == n { print $2; exit }'
}
on_ac_power() { pmset -g batt 2>/dev/null | grep -q "AC Power"; }
keep_awake_loaded() { launchctl print "gui/$(id -u)/com.edma.testnet.keepawake" >/dev/null 2>&1; }
