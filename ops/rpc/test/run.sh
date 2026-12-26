#!/usr/bin/env bash
# Runs the RPC edge test: nginx with the real config files against stub upstreams, in Docker.
# Prints the test report; exit code 0 = all passed. Leaves nothing behind.
set -euo pipefail
cd "$(dirname "$0")"
P=edma-ops-rpc-test
cleanup() { docker compose -p "$P" -f compose.test.yaml down --volumes --remove-orphans >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup
# 1. the production config parses (ACME, resolvers, upstream names unresolvable here: fine)
docker run --rm --entrypoint nginx \
  -v "$PWD/../nginx/nginx.conf:/etc/nginx/nginx.conf:ro" -v "$PWD/../nginx/edma:/etc/nginx/edma:ro" \
  nginx:1.30.8-alpine@sha256:8eb04fe3b385090e9aa02961f77398ad09b6bf33ab07f6669a5bb7acce22c0d3 -t
# 2. behaviour against the stubs
docker compose -p "$P" -f compose.test.yaml up -d stub-replica stub-sequencer proxy >/dev/null
set +e
docker compose -p "$P" -f compose.test.yaml run --rm tester
rc=$?
set -e
if [ $rc -ne 0 ]; then
  echo "--- proxy log (last 40 lines)"; docker compose -p "$P" -f compose.test.yaml logs --tail 40 proxy
fi
exit $rc
