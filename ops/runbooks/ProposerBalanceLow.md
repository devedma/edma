# Alert: ProposerBalanceLow

**Meaning:** the proposer key's ETH balance on L1 is below the level at which it should be topped
up. Proposals still go out. **Severity:** SEV-3. **Who:** on-call and the operations-wallet
holder.
**Fires when:** `edma_account_balance_ether{role="proposer",chain="l1"}` (chain exporter; address
`EDMA_PROPOSER_ADDRESS` or discovered) is below `edma:threshold:proposer_min_balance_eth`
(default 0.15 ETH: plan §2.4, hold 0.5 and alert at 0.15), held for `for: 10m`;
`severity: warning`. The critical level is `ProposerOutOfFunds.md`.

## Impact

None yet. When empty: no games → `ProposerBehind` → no withdrawal, export, revocation or burn
report can be proven.

## Check

Balance and spend (Grafana "EDMA · Operator balances and spend"): ~236,000 gas per game (bond 0
for type 5) [local]; 24 games a day at the launch interval ≈ 5.7 M gas a day. A sudden rise:
L1 gas spike, or resubmissions in the op-proposer logs.

## Act

Send ETH to the **proposer address of the launch (`PROPOSER_ADDRESS`)** — from the launch
configuration, never from a message — up to the holding level (plan §2.4: 0.5 ETH).
`emergency-chain.md`, "Out of L1 gas money".

## Verify

Balance above the threshold; the alert clears after the next exporter pass. At once:
`script/ops/run.sh weekly-checks -- --key proposer=0x<PROPOSER_ADDRESS>@l1:0.5` (item 8; 0.5 ETH is
the holding level).

## Escalate

Operations wallet low → incident lead.

## Do NOT

Do not change the proposer address to "a funded one": in phase 1 it is fixed in the permissioned
game implementation; changing it is an L1 upgrade (not rehearsed).
