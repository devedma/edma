# EDMA L2 testnet — public RPC edge

The only internet-facing part of the testnet: nginx with TLS (ACME) in front of a **read replica**
(op-node + op-reth following the sequencer). The sequencer itself is never published
(plan §5.2, "RPC exposure"). Config only; nothing here has run against a real domain.

```
internet ──443──► nginx (rpc-proxy) ── reads, batches, WebSocket ──► op-reth-replica ◄─engine─ op-node-replica ◄─p2p gossip── sequencer op-node
                        │                                                   │ (L1 + beacon for derivation)
                        └── eth_sendRawTransaction ─────────────────────────┴──► sequencer op-reth (internal network)
```

## 1. Why nginx (and not Caddy)

| need | nginx 1.30.8 (official image) | Caddy 2.11 (official image) |
| --- | --- | --- |
| TLS via ACME | built in: `ngx_http_acme_module` ships in the image (checked: `/etc/nginx/modules/ngx_http_acme_module.so`, 0.4.2) | built in, the better UX |
| method allow-list (needs the JSON body) | njs 1.0.2 ships in the image (`js_engine qjs`) | no body inspection without a plugin → custom build (xcaddy) |
| per-IP rate and connection limits | `limit_req` / `limit_conn`, built in | `rate_limit` is a third-party plugin → custom build |
| request size, batch limit, WebSocket, CORS | built in (+ njs for the batch) | built in except the batch |

Caddy would need a custom-built image (two plugins) whose provenance we would then own; nginx
does everything with the stock, digest-pinned image. ACME in nginx is younger than Caddy's; the
fallback, if it misbehaves, is a certbot side-car writing into the same volume.

## 2. Files

| path | what it is |
| --- | --- |
| `compose.yaml` | Compose project `edma-ops-rpc`: `op-reth-replica`, `op-node-replica`, `rpc-proxy` |
| `rpc.env.example` | every placeholder of the compose file (copy to `rpc.env`, git-ignored) |
| `nginx/nginx.conf` | production: port 80 (ACME challenge + redirect), 443 with ACME certificate, HTTP/2 |
| `nginx/edma/http-common.conf` | resolver, njs import, log format, proxy timeouts |
| `nginx/edma/limits.conf` | **all limits in one place** (the test reads its numbers from here) |
| `nginx/edma/rpc-locations.conf` | the locations: `/` (JSON-RPC + WebSocket upgrade), `/ws`, `/health`, upstream legs |
| `nginx/edma/cors.conf` | CORS and security headers |
| `nginx/edma/upstreams.conf` | replica and sequencer upstreams (Docker service names, re-resolved) |
| `nginx/edma/rpc.js` | njs: allow-list, batch limit, `eth_sendRawTransaction` → sequencer, mixed batches split/merged, `/health` |
| `test/run.sh` | the test (section 5) |

## 3. Behaviour

- **Allow-list** (`rpc.js`, `ALLOWED`, 39 methods): `eth_` reads (`call`, `estimateGas`,
  `getLogs`, `getProof`, blocks, receipts, transactions, balances, code, storage, fee history, gas
  price, filters), `eth_chainId`, `eth_syncing`, `eth_config`, `eth_sendRawTransaction`,
  `net_version`, `net_listening`, `web3_clientVersion`, `web3_sha3`. Everything else answers
  JSON-RPC error **-32601** and reaches no upstream: all of `admin_`, `debug_`, `personal_`,
  `txpool_`, `engine_`, `miner_`, `trace_`, `optimism_`, `eth_sendTransaction`, `eth_sign*`,
  `eth_accounts`, `eth_subscribe` over HTTP. A batch containing one refused method is refused as a
  whole.
- **Routing:** reads → replica (`op-reth-replica:8545`); `eth_sendRawTransaction` → the
  sequencer's op-reth (`op-reth:8545`) directly. A batch mixing both is split, sent to both and
  merged back in request order (matched by id). Over WebSocket the replica forwards raw
  transactions itself (`--rollup.sequencer`).
- **Limits** (`limits.conf`): 20 requests/s per IP with bursts of 40 (429 beyond), 20 concurrent
  connections per IP (HTTP + WebSocket), body ≤ 512 kB (413 beyond; a 128 kB transaction is
  256 kB of hex), batches ≤ 20 calls (-32600 beyond). The replica adds its own bounds:
  `--rpc.max-request-size=1` MB, `--rpc.max-response-size=15` MB, 500 connections,
  64 subscriptions per connection, 10,000 blocks per filter, 20,000 logs per response, gas cap 50 M.
- **WebSocket** on `/` (upgrade) and `/ws`, proxied to the replica's port 8546, idle timeout 1 h.
  nginx cannot read WebSocket frames: on that path the replica's `--ws.api=eth,net,web3` is the
  allow-list (no admin/debug/txpool/engine namespace exists there), and the per-IP request rate
  applies to the handshake only.
- **CORS:** `Access-Control-Allow-Origin: *` (public, no credentials), preflight 204.
  Client headers (cookies, Authorization, X-Forwarded-For) are not forwarded upstream.
- **`/health`:** 200 `{"status":"ok","block":…,"ageSeconds":…}` while the replica's newest block
  is at most 60 s old (`$edma_health_max_age`), otherwise 503 (`stale` / `down`). Monitoring probes
  it (`ops/monitoring`, job `blackbox-public-rpc-health`) and the container healthcheck uses it.
- Anything else → 404; unknown host names on 443 → TLS handshake rejected; `server_tokens off`.

## 4. Running it (on the VM)

```bash
cp ops/rpc/rpc.env.example ops/rpc/rpc.env          # fill in (section 6)
openssl rand -hex 32 > /etc/edma/replica-jwt.hex    # in a container if the host has no openssl
docker compose -p edma-ops-rpc --env-file testnet/versions.env --env-file ops/rpc/rpc.env \
  -f ops/rpc/compose.yaml up -d
curl -s https://rpc.<domain>/health
```

Requires the Docker network `edma-ops` with the sequencer's `op-reth` and `op-node` on it
(`ops/monitoring/README.md`, section 4, gives the lines for the sequencer compose). The replica's
op-node gets unsafe blocks by gossip from the sequencer op-node (`--p2p.static`), and derives safe
blocks from Sepolia (execution + beacon endpoints). Without the gossip link the replica is only as
fresh as the safe head (up to 30 min behind) and `/health` reports 503. Images: op-node and op-reth
exactly as `testnet/versions.env` (`--env-file`), nginx `1.30.8-alpine@sha256:8eb04fe3…22c0d3`.

The replica flags were parse-checked by starting both pinned binaries with the compose file's
exact arguments (op-reth started all servers on the rehearsal genesis; op-node got past flag
parsing and stopped at the rehearsal's unknown L1 chain, which Sepolia does not have).

## 5. Test

```bash
bash ops/rpc/test/run.sh        # or everything: bash ops/test.sh
```

`nginx -t` of the production `nginx.conf` (ACME, resolver, upstream names unresolvable: accepted),
then the Compose project `edma-ops-rpc-test`: the same image and the same `edma/` files, plain HTTP
on 8080, upstreams replaced by two stub JSON-RPC servers (`test/stub.js`) that record what reaches
them; `test/proxy.test.js` (16 tests) proves: every allowed method reaches the replica and nothing
else; 21 refused methods (admin, debug, personal, txpool, engine, miner, trace, optimism, signing,
case and whitespace variants) get -32601 and reach no upstream; malformed JSON, empty batch,
missing method; `eth_sendRawTransaction` reaches only the sequencer; client headers are dropped;
batches to the replica; a mixed batch split and merged in request order with a notification;
refused-batch handling; batch limit (max passes, max+1 → -32600); body limit (just under passes,
just over → 413); GET 405, OPTIONS 204 with CORS, CORS on answers, internal and unknown paths 404;
`/health` 200 fresh / 503 stale; WebSocket upgrades on `/` and `/ws` reach the replica's WS port;
exactly 20 WebSockets per IP then 429; a run of 100 back-to-back requests is served for the burst
plus the configured rate × elapsed time and refused with 429 for the rest. All limits are read from
`limits.conf` / `rpc-locations.conf` / `rpc.js`, not repeated in the test. Nothing is published on
the host; the project is removed afterwards.

Last result (1 Dec 2026): `# tests 16 # pass 16 # fail 0`; rate test: 100 requests in 0.08 s,
42 × 200, 58 × 429 (expected ≈ 42.5).

Not verifiable locally: ACME issuance (needs the public DNS name), TLS and HTTP/2 on 443, the
replica following a real sequencer over p2p, behaviour behind a cloud load balancer (if one is
added, set `real_ip_header` / `set_real_ip_from`, otherwise every client shares one rate limit).

## 6. Launch checklist

| where | placeholder | set to |
| --- | --- | --- |
| DNS | — | `rpc.<domain>` A/AAAA → the VM; only 80 and 443 open in the firewall (Docker-published ports bypass ufw: publish nothing else) |
| `nginx/nginx.conf` | `rpc.edma-testnet.example` (2×) | the public RPC host name |
| | `contact ops@edma-testnet.example` | the operator's address for the CA |
| | `# accept_terms_of_service;` | uncomment — this is the owner's acceptance of the CA's subscriber agreement |
| | `acme-v02` directory | first run against `acme-staging-v02`, then production |
| `rpc.env` | `L1_RPC_URL`, `L1_BEACON_URL` | the Sepolia provider (file mode 0600) |
| | `CHAIN_CONFIG_DIR` | directory with the final `genesis.json`, `rollup.json` |
| | `REPLICA_JWT_FILE` | a fresh 32-byte hex secret for the replica pair |
| | `SEQUENCER_OP_NODE_P2P` | `/dns4/op-node/tcp/9222/p2p/<peer id>` (`opp2p_self` on the sequencer op-node, internal RPC) |
| | `SEQUENCER_HTTP_URL` | the sequencer op-reth's internal URL if not `http://op-reth:8545` |
| `nginx/edma/upstreams.conf` | `op-reth-replica`, `op-reth` | only if the services are named differently |
| `nginx/edma/limits.conf` | rate, burst, body, batch, health age | keep unless load says otherwise |
| `ops/monitoring/prometheus/prometheus.yml` | public RPC URL | the same host name |
