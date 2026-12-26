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
  rm -f "$TMP"/devnet/* "$TMP"/scripts/* "$TMP"/.env.devnet 2>/dev/null || true
  rmdir "$TMP"/devnet "$TMP"/scripts 2>/dev/null || true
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

step "verification stays local: sources go only to our verifier (no eth-bytecode-db, no Sourcify)"
# Blockscout 9.0.2 falls back to the PUBLIC eth-bytecode-db when MICROSERVICE_SC_VERIFIER_URL is
# unset, stores sources there with type eth_bytecode_db, and posts to sourcify.dev when its
# integration is on (README §7). The verifier itself may fetch compilers from binaries.soliditylang.org only.
be="$(echo "$cfg" | jq -c '.services.backend.environment')"
echo "$be" | jq -e '.MICROSERVICE_SC_VERIFIER_URL == "http://smart-contract-verifier:8050/" and .MICROSERVICE_SC_VERIFIER_TYPE == "sc_verifier" and .SOURCIFY_INTEGRATION_ENABLED == "false"' >/dev/null \
  || { echo "backend verification settings: $(echo "$be" | jq -c 'with_entries(select(.key | test("VERIFIER|SOURCIFY|BYTECODE")))')"; exit 1; }
echo "$be" | jq -e '[to_entries[] | select(.key | test("BYTECODE_DB|SOURCIFY_(SERVER|REPO)_URL|SC_VERIFIER_API_KEY"))] == []' >/dev/null || { echo "an eth-bytecode-db/Sourcify endpoint is configured"; exit 1; }
if grep -rn -i -E 'services\.blockscout\.com|sourcify\.dev' "$HERE/envs" "$HERE/compose.yaml" "$HERE/compose.local-api.yaml" "$HERE/.env.example" | grep -v -E '^[^:]+:[0-9]+:[[:space:]]*#'; then
  echo "a public verification endpoint is set (lines above)"; exit 1; fi
vf="$(echo "$cfg" | jq -c '.services["smart-contract-verifier"].environment')"
echo "$vf" | jq -e '.SMART_CONTRACT_VERIFIER__SOURCIFY__ENABLED == "false" and .SMART_CONTRACT_VERIFIER__VYPER__ENABLED == "false"
  and (.SMART_CONTRACT_VERIFIER__SOLIDITY__FETCHER__LIST__LIST_URL | startswith("https://binaries.soliditylang.org/"))
  and ([to_entries[] | select(.value | tostring | test("^https?://")) | .value | select(startswith("https://binaries.soliditylang.org/") | not)] == [])' >/dev/null \
  || { echo "verifier settings: $vf"; exit 1; }
echo "  backend → http://smart-contract-verifier:8050/ (sc_verifier), Sourcify off; verifier: Sourcify off, only binaries.soliditylang.org"

step "devnet verification session: devnet-setup.sh + compose.local-api.yaml (fixture devnet dir)"
mkdir -p "$TMP/devnet"
printf '{"l2_chain_id":741,"l1_system_config_address":"0x%040d","batch_inbox_address":"0x%040d","genesis":{"l1":{"number":1},"system_config":{"batcherAddr":"0x%040d"}}}\n' 1 2 3 > "$TMP/devnet/rollup.json"
printf '{"OptimismPortalProxy":"0x%040d","DisputeGameFactoryProxy":"0x%040d"}\n' 4 5 > "$TMP/devnet/addresses.json"
mkdir -p "$TMP/scripts"; cp "$HERE/scripts/devnet-setup.sh" "$TMP/scripts/"
bash "$TMP/scripts/devnet-setup.sh" "$TMP/devnet" >/dev/null   # writes $TMP/.env.devnet, not the real one
[ "$(stat -f %Lp "$TMP/.env.devnet" 2>/dev/null || stat -c %a "$TMP/.env.devnet")" = "600" ] || { echo ".env.devnet is not 0600"; exit 1; }
dcfg="$(docker compose -p edma-ops-explorer-devnet --env-file "$TMP/.env.devnet" -f "$HERE/compose.yaml" -f "$HERE/compose.local-api.yaml" --profile verifier config --format json)"
echo "$dcfg" | jq -e '.services.backend.environment.CHAIN_ID == "741" and .services.backend.environment.INDEXER_OPTIMISM_L1_PORTAL_CONTRACT == "0x0000000000000000000000000000000000000004"' >/dev/null
echo "$dcfg" | jq -e '[.services[] | .ports[]? | .host_ip] | all(. == "127.0.0.1")' >/dev/null || { echo "a devnet port is not on loopback"; exit 1; }
echo "$dcfg" | jq -e '.services.backend.ports == [{"mode":"ingress","host_ip":"127.0.0.1","target":4000,"published":"4190","protocol":"tcp"}]' >/dev/null
echo "$dcfg" | jq -e '[.services[].container_name] | all(startswith("edma-explorer-devnet-"))' >/dev/null
echo "$dcfg" | jq -e '.networks.chain.name == "ops-bedrock_default"' >/dev/null
echo "  .env.devnet 0600; chain 741; backend on 127.0.0.1:4190 only; containers edma-explorer-devnet-*; network ops-bedrock_default"

if [ -f "$HERE/verify/out/index.json" ]; then
  step "verification inputs in verify/out/ (git-ignored, present): settings and pruned sources"
  for f in $(jq -r '.[] | select(.error == null) | .file' "$HERE/verify/out/index.json"); do
    jq -e '(.contractName | split(":")[0]) as $src
      | .input.settings.viaIR == true and .input.settings.optimizer.enabled == true
      and (.compilerVersion | test("^v0\\.8\\.24\\+commit\\.[0-9a-f]{8}$"))
      and (.input.sources | has($src)) and (.input.sources | length) < 85
      and ([.input.sources[] | has("content")] | all)
      and (.address | test("^0x[0-9a-fA-F]{40}$"))' "$HERE/verify/out/$f" >/dev/null \
      || { echo "bad verification input: $f ($(jq -c '{contractName, compilerVersion, n: (.input.sources|length), viaIR: .input.settings.viaIR}' "$HERE/verify/out/$f"))"; exit 1; }
  done
  echo "  $(jq '[.[] | select(.error == null)] | length' "$HERE/verify/out/index.json") inputs: viaIR + optimizer, solc 0.8.24, only the contract's import closure (sources inline)"
fi

step "Blockscout variable names: every one is read by the pinned image (scripts/check-env-names.sh)"
bash "$HERE/scripts/check-env-names.sh"

step "nginx: production (TLS + ACME) and local configs parse"
for conf in nginx.conf nginx.local.conf; do
  docker run --rm --entrypoint nginx -v "$HERE/nginx/$conf:/etc/nginx/nginx.conf:ro" -v "$HERE/nginx/edma:/etc/nginx/edma:ro" "$NGINX" -t 2>&1 | grep -E "test is successful" | sed "s|^|  $conf: |"
done

step "address converter (node --test) and the rehearsal setup script's syntax"
docker run --rm -v "$HERE:/x:ro" -w /x "$NODE" sh -c "node --test test/*.test.js" 2>&1 | grep -E "^# (tests|pass|fail)" | tee "$TMP/node.out"
grep -q "^# fail 0" "$TMP/node.out"
for s in scripts/rehearsal-setup.sh scripts/devnet-setup.sh scripts/build-blockscout.sh verify/make-inputs.sh verify/submit.sh; do bash -n "$HERE/$s"; done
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
