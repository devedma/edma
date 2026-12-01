# Alert: ProposerOutOfFunds

**Meaning:** the proposer key's L1 balance is below the critical level: proposals stop as soon as
it cannot pay for one game. **Severity:** SEV-2. **Who:** on-call and the operations-wallet
holder.
**Fires when:** `edma_account_balance_ether{role="proposer",chain="l1"}` is below
`edma:threshold:proposer_critical_balance_eth` (default 0.05 ETH), held for `for: 2m`;
`severity: critical`. While it fires, Alertmanager silences `ProposerBehind`.
`ProposerBalanceLow.md` fired before it.

## Impact

When empty: no games → no withdrawal, export, revocation or burn report can be proven
(`KeeperRevocationStuck` follows).

## Check

Balance and spend: ~236,000 gas per game (bond 0 for type 5) [local]; 24 games a day at the launch
interval ≈ 5.7 M gas a day. Is the proposer still posting (`edma_proposal_age_seconds`)?

## Act

Send ETH to the **proposer address of the launch (`PROPOSER_ADDRESS`)** — from the launch
configuration, never from a message — up to the holding level (plan §2.4: 0.5 ETH). Restart
`op-proposer` if it stopped (`emergency-chain.md`, "Proposer stuck or behind").

## Verify

Balance above `edma:threshold:proposer_min_balance_eth`; a new game within one interval.

## Escalate

Operations wallet low → incident lead.

## Do NOT

Do not change the proposer address: in phase 1 it is fixed in the permissioned game
implementation; changing it is an L1 upgrade (not rehearsed).
