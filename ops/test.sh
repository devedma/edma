#!/usr/bin/env bash
# All validations of ops/monitoring and ops/rpc, without a chain. Docker only (nothing runs on
# the host but bash and docker). Run from anywhere:  bash ops/test.sh
# Last line on success: "ops/test.sh: ALL <n> CHECKS PASSED".
set -euo pipefail
OPS="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$OPS/.." && pwd)"
MON="$OPS/monitoring"
RPC="$OPS/rpc"

PROM=prom/prometheus:v3.16.0@sha256:e04987641b57704f408e31f6373ba4138ecf27cb4a165d24aabb6c38fddd0f06
AM=prom/alertmanager:v0.35.1@sha256:4e3d029e69c7f61dd53a2b31a3dc427a2b81736cffca185c0854075e07969e36
BB=prom/blackbox-exporter:v0.29.1@sha256:ea1c7aa3ef3f307cd03e85f34abb604478ccb90b567fc690da0cd9776da76b13
NODE=node:22@sha256:7c400d78797d8cbe3f6bb21d2227b86af4cd24b0014cc9f62ff989cc16de988e

n=0
step() { n=$((n + 1)); echo; echo "== [$n] $*"; }

step "chain exporter: build the image (node 22, ethers 6.16.0) and run its unit tests"
docker build -q -t edma-chain-exporter:local "$MON/chain-exporter" >/dev/null
docker run --rm edma-chain-exporter:local sh -c "node --test test/*.test.js" 2>&1 | grep -E "^# (tests|pass|fail)|^not ok" | tee /dev/stderr | grep -q "^# fail 0"

step "Grafana dashboards: committed JSON equals the generator's output"
docker run --rm -v "$MON/grafana:/g:ro" -w /g "$NODE" node build-dashboards.js --check

step "Grafana dashboards: every PromQL expression parses (promtool check rules)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/edma-ops-test.XXXXXX")"
trap 'rm -f "$TMP"/* && rmdir "$TMP"' EXIT
docker run --rm -v "$MON/grafana:/g:ro" -w /g "$NODE" node build-dashboards.js --exprs > "$TMP/dashboard-exprs.yml"
docker run --rm -v "$TMP:/t:ro" --entrypoint promtool "$PROM" check rules /t/dashboard-exprs.yml

step "Prometheus: config and rules (promtool check config / check rules)"
docker run --rm -v "$MON/prometheus:/etc/prometheus:ro" --entrypoint promtool "$PROM" check config /etc/prometheus/prometheus.yml

step "Prometheus: alert unit tests (promtool test rules)"
docker run --rm -v "$MON/prometheus:/etc/prometheus:ro" --entrypoint promtool "$PROM" test rules /etc/prometheus/tests/alerts.test.yml

step "Alert rules: severities, runbook links (each page exists; each alert-named page has its alert), thresholds defined, metrics produced"
docker run --rm -v "$OPS:/r/ops:ro" -v "$ROOT/packages/contracts/script/keeper:/r/packages/contracts/script/keeper:ro" "$NODE" node /r/ops/monitoring/check-rules.js

step "Alertmanager: config (amtool check-config) and routing"
docker run --rm -v "$MON/alertmanager:/etc/alertmanager:ro" --entrypoint amtool "$AM" check-config /etc/alertmanager/alertmanager.yml
crit="$(docker run --rm -v "$MON/alertmanager:/etc/alertmanager:ro" --entrypoint amtool "$AM" config routes test --config.file=/etc/alertmanager/alertmanager.yml severity=critical alertname=SequencerStopped)"
warn="$(docker run --rm -v "$MON/alertmanager:/etc/alertmanager:ro" --entrypoint amtool "$AM" config routes test --config.file=/etc/alertmanager/alertmanager.yml severity=warning alertname=BatcherBehind)"
echo "critical → $crit ; warning → $warn"
[ "$crit" = "critical-pager,warning-chat" ] && [ "$warn" = "warning-chat" ]

step "Blackbox exporter: config check"
docker run --rm -v "$MON/blackbox:/etc/blackbox:ro" "$BB" --config.file=/etc/blackbox/blackbox.yml --config.check

step "Compose files: monitoring, RPC edge (with the example env and the testnet image pins), RPC test"
docker compose -p edma-ops-monitoring -f "$MON/compose.yaml" config --quiet
docker compose -p edma-ops-rpc --env-file "$ROOT/testnet/versions.env" --env-file "$RPC/rpc.env.example" -f "$RPC/compose.yaml" config --quiet
docker compose -p edma-ops-rpc-test -f "$RPC/test/compose.test.yaml" config --quiet
echo "compose files valid"

step "RPC edge: production nginx config parses; allow-list, limits, routing, WebSocket and health against stub upstreams"
bash "$RPC/test/run.sh" 2>&1 | grep -E "^(ok|not ok) |^# (tests|pass|fail) |^# \\\\# |syntax is ok|test is successful" | sed 's/^# \\# /# /' | tee "$TMP/rpc.out"
grep -q "^# fail 0" "$TMP/rpc.out"

echo
step "explorer stack (ops/explorer/test.sh)"; bash "$OPS/explorer/test.sh" 2>&1 | tail -1 | grep -q "ALL .* CHECKS PASSED"

echo "ops/test.sh: ALL $n CHECKS PASSED"
