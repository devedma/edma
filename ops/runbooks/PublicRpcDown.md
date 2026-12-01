# Alert: PublicRpcDown

**Meaning:** the public RPC endpoint (`rpc.` / `ws.` host: nginx with TLS in front of the read
replica, `ops/rpc`) fails the external probe. **Severity:** SEV-2. **Who:** on-call.
Not rehearsed on a public host: no replica, TLS, DNS or proxy exists on the internet yet
(`testnet/README.md` §11); the proxy itself is tested locally (`ops/rpc/test`).
**Fires when:** `probe_success == 0` for job `blackbox-public-rpc` (`eth_chainId` through the
public URL must return 200 and `0x1cf2`) or `blackbox-public-rpc-health` (the proxy's `/health`,
503 when the replica's newest block is more than 60 s old), held for `for: 3m`;
`severity: critical`. No threshold in `thresholds.yml` (the 60 s is the proxy's
`$edma_health_max_age`, `ops/rpc/README.md`).

## Impact

Wallets, the explorer, the bridge UI and integrators cannot read or send. The chain itself (the
sequencer, which is never public) keeps running; EDMA's own services use internal endpoints.

## Check

1. From outside: `curl` `eth_chainId` to the public URL (expects `0x1cf2` = 7410); `curl
   https://rpc.<domain>/health`; TLS certificate validity (`TlsCertificateExpiringSoon`); DNS.
2. The proxy (`rpc-proxy`) and the replica (`op-reth-replica`, `op-node-replica`): running, synced
   (`optimism_syncStatus` on the replica's op-node vs. the sequencer). `/health` 503 with
   `stale` means the replica is behind, `down` that it does not answer.
3. Is the sequencer itself down (`SequencerStopped`)?

## Act

Restart the proxy or the replica (`docker compose -p edma-ops-rpc …`, `ops/rpc/README.md`); renew
an expired certificate; if the replica is far behind, let it sync (do not point the public host
at the sequencer). Post a status-page note.

## Verify

Public `eth_chainId` and `eth_blockNumber` answer and the block number advances; `/health` 200;
the alert clears.

## Escalate

More than 1 hour → incident lead.

## Do NOT

Do not expose the sequencer's op-reth or op-node (admin RPC is enabled there) to the internet as a
quick fix.
