#!/bin/bash
# LaunchAgents of the Mac host (README, "Start at login" and "Keep awake"). Installing one is a
# change to the owner's system configuration: without --install / --uninstall this script only
# PRINTS what it would install and the commands; it changes nothing.
#
#   bin/launchagent.sh                               print (the default; changes nothing)
#   bin/launchagent.sh --install [--keep-awake] [--health [seconds]]
#                                                    OWNER: render into ~/Library/LaunchAgents,
#                                                    check with plutil, load with launchctl
#   bin/launchagent.sh --uninstall                   OWNER: unload and remove all three
#
# Agents: com.edma.testnet.autostart (always), com.edma.testnet.keepawake (--keep-awake: caffeinate
# -i -s -m), com.edma.testnet.health (--health: bin/health.sh every N s, default 300, with a macOS
# notification when it turns bad). Power settings (pmset) are printed, never applied.
. "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"
MODE=print; KEEP_AWAKE=false; HEALTH=0
while [ $# -gt 0 ]; do
  case "$1" in
    --install) MODE=install ;;
    --uninstall) MODE=uninstall ;;
    --keep-awake) KEEP_AWAKE=true ;;
    --health) HEALTH=300; if [[ "${2:-}" =~ ^[0-9]+$ ]]; then HEALTH="$2"; shift; fi ;;
    *) die "usage: $0 [--install [--keep-awake] [--health [seconds]] | --uninstall]" ;;
  esac
  shift
done
AGENTS_DIR="$HOME/Library/LaunchAgents"
LABELS="com.edma.testnet.autostart com.edma.testnet.keepawake com.edma.testnet.health"
DOMAIN="gui/$(id -u)"

render() { # <label> → the plist text
  sed -e "s|@MAC_DIR@|$MAC_DIR|g" -e "s|@HOME@|$HOME|g" -e "s|@EDMA_HOME@|$EDMA_HOME|g" \
      -e "s|@LOG_DIR@|$EDMA_LOG_DIR|g" -e "s|@INTERVAL@|$HEALTH|g" "$MAC_DIR/launchd/$1.plist.template"
}
wanted() {
  echo com.edma.testnet.autostart
  $KEEP_AWAKE && echo com.edma.testnet.keepawake
  [ "$HEALTH" -gt 0 ] && echo com.edma.testnet.health
  return 0
}
for p in "$MAC_DIR" "$HOME" "$EDMA_HOME" "$EDMA_LOG_DIR"; do
  case "$p" in *'|'*|*'&'*|*'<'*|*'>'*) die "path '$p' contains a character the plist template cannot take" ;; esac
done

case "$MODE" in
  print)
    say "Would install (nothing is changed without --install):"
    for l in $(wanted); do echo "   $AGENTS_DIR/$l.plist"; done
    echo; echo "   Commands --install runs:"
    echo "     mkdir -p \"$AGENTS_DIR\" \"$EDMA_LOG_DIR\""
    for l in $(wanted); do
      echo "     plutil -lint \"$AGENTS_DIR/$l.plist\""
      echo "     launchctl bootstrap $DOMAIN \"$AGENTS_DIR/$l.plist\""
    done
    echo; echo "   Rendered autostart agent:"; render com.edma.testnet.autostart | sed 's/^/     /'
    say "Power settings for the OWNER to apply (README, \"Sleep, lid and power\"); not run here:"
    cat <<EOT
     sudo pmset -c sleep 0           # never sleep on the charger
     sudo pmset -c disksleep 0       # keep the external SSD awake on the charger
     sudo pmset -c displaysleep 10   # the screen may sleep; the chain does not care
     sudo pmset -c tcpkeepalive 1    # keep network connections alive
     pmset -g custom                 # check
   Optional, only if the Mac must run with the lid CLOSED and no external display (heat!):
     sudo pmset -a disablesleep 1    # undo with: sudo pmset -a disablesleep 0
EOT
    ;;
  install)
    mkdir -p "$AGENTS_DIR" "$EDMA_LOG_DIR"
    for l in $(wanted); do
      f="$AGENTS_DIR/$l.plist"
      render "$l" > "$f.tmp"
      plutil -lint "$f.tmp" >/dev/null || { rm -f "$f.tmp"; die "$l: rendered plist does not lint"; }
      launchctl bootout "$DOMAIN/$l" >/dev/null 2>&1 || true
      mv "$f.tmp" "$f"; chmod 644 "$f"
      launchctl bootstrap "$DOMAIN" "$f"
      echo "   ✓ installed and loaded $l"
    done
    echo "   logs: $EDMA_LOG_DIR"
    ;;
  uninstall)
    for l in $LABELS; do
      launchctl bootout "$DOMAIN/$l" >/dev/null 2>&1 && echo "   ✓ unloaded $l" || true
      if [ -f "$AGENTS_DIR/$l.plist" ]; then rm -f "$AGENTS_DIR/$l.plist"; echo "   ✓ removed $AGENTS_DIR/$l.plist"; fi
    done
    ;;
esac
