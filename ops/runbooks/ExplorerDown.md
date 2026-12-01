# Alert: ExplorerDown

**Meaning:** the public block explorer (Blockscout at `explorer.<domain>`) does not answer the
external probe with a 2xx status. **Severity:** SEV-3. **Who:** on-call.
**Fires when:** `probe_success{job="blackbox-explorer"} == 0` (blackbox `http_2xx` against the
explorer URL of `prometheus.yml`), held for `for: 5m`; `severity: warning`. No threshold.
Not rehearsed: the testnet explorer (Blockscout optimism build, migration plan §2.6) is not
deployed yet, and its compose files are not in this repository.

## Impact

Users and integrators cannot look up transactions, the dispute games and deposits/withdrawals the
explorer shows; nothing on chain is affected. Wallets and dapps that use the public RPC keep
working.

## Check

1. From outside: `curl -I https://explorer.<domain>` — DNS, TLS (`TlsCertificateExpiringSoon`),
   the HTTP status.
2. The Blockscout containers (backend, frontend, database, proxy) on its host: running, restart
   loops, database disk (`DiskFilling`, `DiskAlmostFull`).
3. Its source: Blockscout reads the chain from the replica's RPC — is the public RPC healthy
   (`PublicRpcDown`)?

## Act

Restart the failing Blockscout container(s) in order: database, backend, frontend, proxy. A full
database disk: free or grow the disk first. If indexing is far behind after a restart, let it
catch up; post a status-page note if it takes more than an hour.

## Verify

The explorer's home page and a recent block page load; the alert clears.

## Escalate

Down for more than 4 hours → incident lead.

## Do NOT

Do not point Blockscout at the sequencer's op-reth (private, admin API on the op-node beside it);
do not drop the Blockscout database to "fix" indexing without the incident lead (re-indexing takes
long).
