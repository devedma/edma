# Alert: TlsCertificateExpiringSoon

**Meaning:** the TLS certificate of a probed public endpoint (the RPC host, the explorer) expires
soon: automatic renewal is not working. **Severity:** SEV-3; SEV-2 below 3 days. **Who:**
on-call.
**Fires when:** `probe_ssl_earliest_cert_expiry − time()` (blackbox, any `https` probe; label
`instance`) is below `edma:threshold:tls_cert_min_seconds` (default 1209600 s = 14 days; ACME
renews at 30 days left), held for `for: 1h`; `severity: warning`.

## Impact

None until expiry. At expiry wallets and browsers refuse the endpoint: `PublicRpcDown` /
`ExplorerDown`.

## Check

1. Which host (`instance`) and the certificate's dates:
   `openssl s_client -connect rpc.<domain>:443 -servername rpc.<domain> </dev/null | openssl x509 -noout -dates`.
2. RPC host: nginx obtains certificates itself with its ACME module (`ops/rpc/README.md`; state
   in the `acme-state` volume). Its logs (`rpc-proxy`) for ACME errors: port 80 not reachable
   from the internet (the HTTP-01 challenge needs it), DNS not pointing at the VM, rate limits of
   the CA, the `acme-v02` directory still on staging.
3. Explorer host: whatever terminates TLS there, and its renewal logs.

## Act

- Fix the cause (open port 80, correct DNS, production directory) and reload the proxy so it
  retries; the module renews on its own.
- If the ACME module keeps failing: the documented fallback is a certbot side-car writing into the
  same volume (`ops/rpc/README.md`).

## Verify

`openssl … -dates` shows a new `notAfter`; the alert clears within an hour of the probe seeing it.

## Escalate

Less than 3 days left and not renewed → incident lead.

## Do NOT

Do not switch the public endpoint to plain HTTP or to a self-signed certificate; do not delete the
`acme-state` volume (account key and certificates) to "start fresh" without the CA's rate limits
in mind.
