#!/bin/bash
# How many requests does the stack send to the L1 provider? Counts the access log of the L1
# proxy (service `l1`, container edma-tn-l1-proxy): every execution JSON-RPC call (batches split
# into their calls) and every beacon API request of op-node, batcher, proposer, explorer, keeper,
# relayer, chain exporter, the health check and the launch scripts — all of them reach the
# provider only through this proxy. Prints requests in the window, per hour and per day, by
# method and by client service, so the owner can pick a provider plan (README, "L1 request budget").
#
#   bin/l1-requests.sh [--window <seconds>] [--measure <seconds>] [--brief] [--json]
#     --window N    count the last N seconds of the log (default 3600)
#     --measure N   wait N seconds from now, then count exactly that span
#     --brief       totals and the five busiest methods only
#     --json        the counts as JSON
# The log holds method names, client addresses, paths, status codes — never URLs or bodies.
. "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"
need docker "Docker Desktop"
WINDOW=3600; MEASURE=0; BRIEF=false; JSON=false
while [ $# -gt 0 ]; do
  case "$1" in
    --window) WINDOW="$2"; shift ;;
    --measure) MEASURE="$2"; shift ;;
    --brief) BRIEF=true ;;
    --json) JSON=true ;;
    *) die "usage: $0 [--window <s>] [--measure <s>] [--brief] [--json]" ;;
  esac
  shift
done
[[ "$WINDOW" =~ ^[0-9]+$ ]] && [[ "$MEASURE" =~ ^[0-9]+$ ]] || die "--window and --measure take seconds"
C="$(container l1-proxy)"
docker inspect -f '{{.State.Running}}' "$C" 2>/dev/null | grep -q true || die "$C is not running"

if [ "$MEASURE" -gt 0 ]; then
  since="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  info "measuring for $MEASURE s from $since …" >&2
  sleep "$MEASURE"
  WINDOW="$MEASURE"; logs="$(docker logs --since "$since" "$C" 2>/dev/null)"
else
  logs="$(docker logs --since "${WINDOW}s" "$C" 2>/dev/null)"
fi

# Client address → service name, from the project network (containers come and go; best effort).
clients="$(docker network inspect "$EDMA_DOCKER_NETWORK" --format '{{json .Containers}}' 2>/dev/null |
  jq -c 'to_entries | map({key: (.value.IPv4Address | sub("/.*"; "")), value: (.value.Name | sub("^edma-tn-"; "") | sub("^edma-explorer-tn-"; "explorer-"))}) | from_entries' 2>/dev/null || echo '{}')"

report="$(printf '%s\n' "$logs" | jq -R -s --argjson win "$WINDOW" --argjson cl "$clients" '
  [split("\n")[] | select(startswith("{\"t\"")) | (try fromjson catch empty)] as $rows
  | ($rows | map(
      . as $r
      | (if $r.ep == "beacon"
         then [$r.p | gsub("/0x[0-9a-fA-F]+"; "/{hash}") | gsub("/[0-9]+(?=/|$)"; "/{id}")]
         else ($r.m | split(",")) end) as $calls
      | $calls[] | {ep: $r.ep, method: ., client: ($cl[$r.c] // $r.c), status: $r.s, ustatus: $r.us}
    )) as $calls
  | ($win / 3600) as $h
  | def per(f): (group_by(f) | map({key: (.[0] | f), n: length}) | sort_by(-.n));
    {
      windowSeconds: $win,
      first: ($rows | first | .t // null), last: ($rows | last | .t // null),
      httpRequests: ($rows | length),
      calls: ($calls | length),
      callsPerHour: (($calls | length) / $h | floor),
      callsPerDay: (($calls | length) / $h * 24 | floor),
      errors: ($rows | map(select((.s | tonumber? // 0) >= 400)) | length),
      providerErrors: ($rows | map(select(.us | test("^(429|5[0-9][0-9])"))) | length),
      byMethod: ($calls | per(.ep + " " + .method) | map(. + {perDay: (.n / $h * 24 | floor)})),
      byClient: ($calls | per(.client) | map(. + {perDay: (.n / $h * 24 | floor)}))
    }')"

if $JSON; then printf '%s\n' "$report"; exit 0; fi
jq -r '"   window \(.windowSeconds) s (log \(.first // "-") … \(.last // "-")): \(.httpRequests) HTTP requests, \(.calls) calls → \(.callsPerHour)/h, \(.callsPerDay)/day; \(.errors) answered ≥ 400, \(.providerErrors) provider 429/5xx"' <<< "$report"
if $BRIEF; then
  jq -r '.byMethod[:5][] | "     \(.n | tostring | (" " * (8 - length)) + .)  \(.perDay)/day  \(.key)"' <<< "$report"
  exit 0
fi
echo "   by method (execution calls; beacon by path):"
jq -r '.byMethod[] | "     \(.n | tostring | (" " * (8 - length)) + .)  \(.perDay | tostring | (" " * (9 - length)) + .)/day  \(.key)"' <<< "$report"
echo "   by client:"
jq -r '.byClient[] | "     \(.n | tostring | (" " * (8 - length)) + .)  \(.perDay | tostring | (" " * (9 - length)) + .)/day  \(.key)"' <<< "$report"
echo "   (a provider plan is usually priced in credits per method: multiply by its table)"
