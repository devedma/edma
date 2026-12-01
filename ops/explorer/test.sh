#!/usr/bin/env bash
# All validations of ops/explorer that need no chain. Docker only (nothing runs on the host but
# bash, docker, jq and curl). Run from anywhere:  bash ops/explorer/test.sh
# Last line on success: "ops/explorer/test.sh: ALL <n> CHECKS PASSED".
#   EDMA_EXPLORER_SKIP_FRONTEND=1   skip the front end's tests, build and image (steps 7–9)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
FRONTEND="$(cd "$ROOT/../edma-explorer/frontend" 2>/dev/null && pwd || true)"
NGINX=nginx:1.30.8-alpine@sha256:8eb04fe3b385090e9aa02961f77398ad09b6bf33ab07f6669a5bb7acce22c0d3
NODE=node:22@sha256:7c400d78797d8cbe3f6bb21d2227b86af4cd24b0014cc9f62ff989cc16de988e
P=edma-ops-explorer-test

n=0
step() { n=$((n + 1)); echo; echo "== [$n] $*"; }
TMP="$(mktemp -d "${TMPDIR:-/tmp}/edma-explorer-test.XXXXXX")"
cleanup() {
  docker rm -f "$P-backend" "$P-explorer" "$P-proxy" >/dev/null 2>&1 || true
  docker network rm "$P" >/dev/null 2>&1 || true
  rm -f "$TMP"/* && rmdir "$TMP"
}
trap cleanup EXIT

# A complete example env (secrets are dummies) and example site files for `compose config`.
sed -e 's/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=00ff/' -e 's/^SECRET_KEY_BASE=.*/SECRET_KEY_BASE=test/' \
    -e 's/^RELEASE_COOKIE=.*/RELEASE_COOKIE=test/' "$HERE/.env.example" > "$TMP/env"

step "compose config: every profile combination resolves (with .env.example)"
profiles=("" stats visualizer sig-provider verifier blockscout-ui "stats visualizer sig-provider verifier blockscout-ui")
for combo in "${profiles[@]}"; do
  args=(); for p in $combo; do args+=(--profile "$p"); done
  services="$(docker compose -p edma-ops-explorer --env-file "$TMP/env" -f "$HERE/compose.yaml" ${args[@]+"${args[@]}"} config --services | sort | tr '\n' ' ')"
  echo "  [${combo:-default}] $services"
done
default="$(docker compose -p edma-ops-explorer --env-file "$TMP/env" -f "$HERE/compose.yaml" config --services | sort | tr '\n' ' ')"
[ "$default" = "backend db explorer proxy redis " ] || { echo "unexpected default services: $default"; exit 1; }

step "compose config: required secrets and addresses are enforced (no silent empty values)"
for var in POSTGRES_PASSWORD SECRET_KEY_BASE RELEASE_COOKIE L2_RPC_HTTP_URL L1_RPC_URL L1_SYSTEM_CONFIG L1_BATCH_INBOX; do
  grep -v "^$var=" "$TMP/env" > "$TMP/env.missing"
  if docker compose -p edma-ops-explorer --env-file "$TMP/env.missing" -f "$HERE/compose.yaml" config --quiet 2>/dev/null; then
    echo "compose accepted a missing $var"; exit 1
  fi
done
echo "  each of the 7 refused when missing"

step "compose config: no database or Redis port published, every image pinned by digest, rate limits on"
cfg="$(docker compose -p edma-ops-explorer --env-file "$TMP/env" -f "$HERE/compose.yaml" --profile stats --profile visualizer --profile sig-provider --profile verifier --profile blockscout-ui config --format json)"
echo "$cfg" | jq -e '.services.db.ports == null and .services.redis.ports == null' >/dev/null
echo "$cfg" | jq -e '[.services | to_entries[] | select(.value.ports != null) | .key] == ["proxy"]' >/dev/null
unpinned="$(echo "$cfg" | jq -r '.services | to_entries[] | select(.key != "explorer") | select(.value.image | test("@sha256:[0-9a-f]{64}$") | not) | .key')"
[ -z "$unpinned" ] || { echo "not pinned by digest: $unpinned"; exit 1; }
echo "$cfg" | jq -e '.services.backend.environment.API_RATE_LIMIT_DISABLED == "false" and (.services.backend.environment.API_RATE_LIMIT_BY_IP | tonumber) > 0' >/dev/null
echo "$cfg" | jq -e '.services.backend.environment.API_RATE_LIMIT_IS_BLOCKSCOUT_BEHIND_PROXY == "true"' >/dev/null
names="$(echo "$cfg" | jq -r '[.services[].container_name] | map(select(startswith("edma-explorer-"))) | length')"
total="$(echo "$cfg" | jq -r '.services | length')"
[ "$names" = "$total" ] || { echo "a container name without the edma-explorer- prefix"; exit 1; }
echo "  ok: ports only on the proxy; all images by digest; rate limits on; container names prefixed"

step "Blockscout variable names: every one is read by the pinned image (scripts/check-env-names.sh)"
bash "$HERE/scripts/check-env-names.sh"

step "nginx: production (TLS + ACME) and local configs parse"
for conf in nginx.conf nginx.local.conf; do
  docker run --rm --entrypoint nginx -v "$HERE/nginx/$conf:/etc/nginx/nginx.conf:ro" -v "$HERE/nginx/edma:/etc/nginx/edma:ro" "$NGINX" -t 2>&1 | grep -E "test is successful" | sed "s|^|  $conf: |"
done

step "address converter (node --test) and the rehearsal setup script's syntax"
docker run --rm -v "$HERE:/x:ro" -w /x "$NODE" sh -c "node --test test/*.test.js" 2>&1 | grep -E "^# (tests|pass|fail)" | tee "$TMP/node.out"
grep -q "^# fail 0" "$TMP/node.out"
bash -n "$HERE/scripts/rehearsal-setup.sh" "$HERE/scripts/build-blockscout.sh" "$HERE/verify/make-inputs.sh" "$HERE/verify/submit.sh"
docker run --rm -v "$HERE:/x:ro" "$NODE" node --check /x/verify/make-inputs.js

if [ "${EDMA_EXPLORER_SKIP_FRONTEND:-}" = "1" ] || [ -z "$FRONTEND" ]; then
  echo; echo "(front-end steps skipped)"
else
  step "EDMA explorer front end: unit tests and production build (frontend/scripts/docker.sh check)"
  "$FRONTEND/scripts/docker.sh" check 2>&1 | grep -E "Test Files|Tests |built in|FAIL" | tee "$TMP/fe.out"
  grep -q "Tests .* passed" "$TMP/fe.out" && ! grep -q "failed" "$TMP/fe.out" && grep -q "built in" "$TMP/fe.out"

  step "EDMA explorer image (frontend/scripts/docker.sh build-image --tag edma-explorer:test)"
  "$FRONTEND/scripts/docker.sh" build-image --tag edma-explorer:test >"$TMP/build.log" 2>&1 || { tail -30 "$TMP/build.log"; exit 1; }
  tail -1 "$TMP/build.log"

  step "proxy + explorer image + stub backend: routing, headers, CSP from config.json, SPA, caching, 429"
  docker network create "$P" >/dev/null
  # Stub Blockscout: answers every request with the path and the X-Forwarded-For it received.
  docker run -d --name "$P-backend" --network "$P" --network-alias backend "$NODE" node -e '
    require("http").createServer((q, s) => { s.setHeader("content-type", "application/json");
      s.end(JSON.stringify({ path: q.url, xff: q.headers["x-forwarded-for"] || null })); }).listen(4000);' >/dev/null
  printf '{"chainId":7410,"apiBase":"/api","rpcUrl":"https://rpc.edma-testnet.example","l1ExplorerUrl":"https://sepolia.etherscan.io"}\n' > "$TMP/config.json"
  chmod 644 "$TMP/config.json"
  docker run -d --name "$P-explorer" --network "$P" --network-alias explorer --read-only \
    --tmpfs /etc/nginx/edma-runtime --tmpfs /var/cache/nginx --tmpfs /run \
    -v "$TMP/config.json:/usr/share/nginx/html/config.json:ro" edma-explorer:test >/dev/null
  docker run -d --name "$P-proxy" --network "$P" --entrypoint nginx \
    -v "$HERE/nginx/nginx.local.conf:/etc/nginx/nginx.conf:ro" -v "$HERE/nginx/edma:/etc/nginx/edma:ro" \
    "$NGINX" -g "daemon off;" >/dev/null
  curlp() { docker run --rm --network "$P" "$NODE" curl -s "$@"; }
  for _ in $(seq 1 30); do curlp -o /dev/null -w '%{http_code}' "http://$P-proxy/healthz" 2>/dev/null | grep -q 200 && curlp -o /dev/null -w '%{http_code}' "http://$P-proxy/" | grep -q 200 && break; sleep 1; done
  api="$(curlp -H 'X-Forwarded-For: 6.6.6.6' "http://$P-proxy/api/v2/stats?x=1")"
  echo "  /api/v2/stats → $api"
  echo "$api" | jq -e '.path == "/api/v2/stats?x=1" and .xff != "6.6.6.6" and (.xff | test("^[0-9.]+$"))' >/dev/null
  echo "$(curlp "http://$P-proxy/api?module=block&action=eth_block_number")" | jq -e '.path | startswith("/api?module=")' >/dev/null
  hdr="$(curlp -D - -o /dev/null "http://$P-proxy/tx/0xabc")"
  echo "$hdr" | grep -q "^HTTP/1.1 200" && echo "$hdr" | grep -qi "^cache-control: no-cache"
  echo "$hdr" | grep -i "^content-security-policy:" | grep -q "connect-src 'self' https://rpc.edma-testnet.example;"
  echo "$hdr" | grep -i "^content-security-policy:" | grep -q "script-src 'self';"
  echo "  SPA route /tx/0xabc: 200, no-cache, CSP connect-src 'self' https://rpc.edma-testnet.example"
  asset="$(curlp "http://$P-proxy/" | grep -o '/assets/index-[^"]*\.js' | head -1)"
  curlp -D - -o /dev/null "http://$P-proxy$asset" | grep -qi "^cache-control: public, max-age=31536000, immutable"
  [ "$(curlp -o /dev/null -w '%{http_code}' "http://$P-proxy/assets/missing.js")" = "404" ]
  [ "$(curlp -o /dev/null -w '%{http_code}' "http://$P-proxy/deployments.json")" = "404" ]
  curlp "http://$P-proxy/config.json" | jq -e '.chainId == 7410' >/dev/null
  echo "  $asset cached for a year; a missing asset is 404 (not index.html); config.json served; no deployments.json → 404"
  codes="$(docker run --rm --network "$P" "$NODE" bash -c "for i in \$(seq 1 120); do curl -s -o /dev/null -w '%{http_code}\n' http://$P-proxy/api/v2/x & done; wait" | sort | uniq -c | tr '\n' ' ')"
  echo "  120 parallel /api requests from one client: $codes"
  echo "$codes" | grep -q " 429" && echo "$codes" | grep -q " 200"
fi

echo
echo "ops/explorer/test.sh: ALL $n CHECKS PASSED"
