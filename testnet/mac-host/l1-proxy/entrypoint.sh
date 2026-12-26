#!/bin/sh
# Entrypoint of the L1 provider proxy (service `l1`, nginx alpine image).
#
# Reads L1_RPC_URL and L1_BEACON_URL from /run/edma/l1.env (the owner's file, mounted read-only),
# validates them, renders nginx.conf.template into /tmp and starts nginx. NO VALUE IS EVER
# PRINTED: messages name the variable and the rule it breaks, never its content.
#
# Accepted URL shape: https://host[:port][/path] with the API key in the path (Alchemy, Infura,
# QuickNode, Chainstack, ... all offer it). Refused: query strings (?key=) and fragments, and
# plain http except to a host that cannot be on the internet (host.docker.internal or a Compose
# service name without a dot — the local rehearsal L1).
#
# Test hooks (test/validate.sh): EDMA_L1_ENV=<file> instead of /run/edma/l1.env,
# EDMA_L1_PROXY_RENDER_ONLY=<file>: render there and exit instead of starting nginx.
set -eu
ENV_FILE="${EDMA_L1_ENV:-/run/edma/l1.env}"
HERE="$(cd "$(dirname "$0")" && pwd)"
TEMPLATE="$HERE/nginx.conf.template"
OUT="${EDMA_L1_PROXY_RENDER_ONLY:-/tmp/nginx.conf}"

fail() { echo "l1-proxy: $*" >&2; exit 64; }
[ -r "$ENV_FILE" ] || fail "no readable L1 settings file (EDMA_HOME/l1.env, mounted at /run/edma/l1.env)"

# get NAME: the value of the last NAME=... line, surrounding quotes and blanks removed.
get() {
  sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "$ENV_FILE" | tail -n 1 |
    sed -e 's/[[:space:]]*$//' -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"
}

# parse NAME URL PREFIX: sets <PREFIX>_SCHEME _HOSTPORT _HOST _PATH or fails with a reason.
parse() {
  name="$1"; url="$2"; p="$3"
  [ -n "$url" ] || fail "$name is not set in l1.env"
  case "$url" in
    https://*) scheme=https; rest="${url#https://}" ;;
    http://*)  scheme=http;  rest="${url#http://}" ;;
    *) fail "$name must start with https://" ;;
  esac
  case "$rest" in *\?*|*\#*) fail "$name has a query string or fragment: use the provider's path-style URL (key in the path)" ;; esac
  case "$rest" in */*) hostport="${rest%%/*}"; path="/${rest#*/}" ;; *) hostport="$rest"; path="" ;; esac
  case "$hostport" in *@*) fail "$name carries user:password@: use the provider's path-style URL" ;; esac
  host="${hostport%%:*}"
  if [ "$host" != "$hostport" ]; then port="${hostport##*:}"; else
    if [ "$scheme" = https ]; then port=443; else port=80; fi
  fi
  printf '%s' "$host" | grep -Eq '^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$' || fail "$name has an invalid host name"
  printf '%s' "$port" | grep -Eq '^[0-9]{1,5}$' || fail "$name has an invalid port"
  # The path goes verbatim into nginx.conf: only URL-safe characters, nothing nginx would parse.
  [ -z "$path" ] || printf '%s\n' "$path" | grep -Eq '^(/[A-Za-z0-9._~%:@+=,-]*)*$' || fail "$name has characters in its path that this proxy does not pass on"
  path="${path%/}"
  if [ "$scheme" = http ]; then
    case "$host" in
      host.docker.internal) ;;
      *.*) fail "$name uses plain http to a public host: the provider must be reached over https" ;;
      *) ;;   # a Compose service name (no dot): only reachable inside Docker
    esac
  fi
  eval "${p}_SCHEME=\$scheme ${p}_HOST=\$host ${p}_HOSTPORT=\$host:\$port ${p}_PATH=\$path"
}

parse L1_RPC_URL "$(get L1_RPC_URL)" EXEC
parse L1_BEACON_URL "$(get L1_BEACON_URL)" BEACON

# Render: every value was checked against a character set without | & \ newline, so sed is safe.
umask 077
sed -e "s|@EXEC_SCHEME@|$EXEC_SCHEME|g" -e "s|@EXEC_HOSTPORT@|$EXEC_HOSTPORT|g" \
    -e "s|@EXEC_HOST@|$EXEC_HOST|g" -e "s|@EXEC_PATH@|$EXEC_PATH|g" \
    -e "s|@BEACON_SCHEME@|$BEACON_SCHEME|g" -e "s|@BEACON_HOSTPORT@|$BEACON_HOSTPORT|g" \
    -e "s|@BEACON_HOST@|$BEACON_HOST|g" -e "s|@BEACON_PATH@|$BEACON_PATH|g" \
    -e "s|@JS_PATH@|$HERE|g" \
    "$TEMPLATE" > "$OUT"
if grep -q '@[A-Z_]*@' "$OUT"; then fail "template placeholder left unrendered"; fi

if [ -n "${EDMA_L1_PROXY_RENDER_ONLY:-}" ]; then echo "l1-proxy: rendered (execution $EXEC_SCHEME, beacon $BEACON_SCHEME)"; exit 0; fi
echo "l1-proxy: forwarding execution and beacon requests ($EXEC_SCHEME / $BEACON_SCHEME); URLs not shown"
exec nginx -c "$OUT" -g 'daemon off;'
