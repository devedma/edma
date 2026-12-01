# Alert: PublicRpcSlow

**Meaning:** the public RPC answers, but slowly: one trivial `eth_chainId` through DNS, TLS, the
nginx proxy and the replica takes too long. **Severity:** SEV-3. **Who:** on-call.
**Fires when:** `probe_duration_seconds{job="blackbox-public-rpc"}` is above
`edma:threshold:public_rpc_max_latency_seconds` (default 1.5 s), held for `for: 10m`;
`severity: warning`. The probe runs from the monitoring host, so its own network path is part of
the number.

## Impact

Wallets and dapps feel the chain as slow; timeouts in integrators' clients. No effect on block
production.

## Check

1. Where the time goes: `curl -w '%{time_namelookup} %{time_connect} %{time_appconnect}
   %{time_starttransfer}\n'` against the public URL — DNS, TCP, TLS, or the upstream.
2. Load on the proxy: request rate and rejections in the nginx logs (`rpc-proxy`); the per-IP
   limits of `ops/rpc` (allow-list, batch limit, rate limits) — one client flooding?
3. The replica: CPU, disk I/O and memory on the host (Grafana "EDMA · Chain health"), op-reth
   replica logs; heavy `eth_getLogs` / `eth_call` traffic.
4. The probe host itself (network trouble on the monitoring side shows up on every probe,
   including `ExplorerDown`).

## Act

- One abusive client: tighten the proxy's limits or block the address in `ops/rpc` configuration,
  reload nginx (`ops/rpc/README.md`).
- Replica overloaded: give the host more resources, or add a second replica behind the proxy.
- TLS handshake slow: check the certificate chain and OCSP settings of the proxy.

## Verify

`probe_duration_seconds` back under the threshold; the alert clears.

## Escalate

Slow for more than 2 hours, or turning into `PublicRpcDown` → incident lead.

## Do NOT

Do not route public traffic to the sequencer's op-reth to relieve the replica.
