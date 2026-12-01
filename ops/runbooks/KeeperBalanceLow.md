# Alert: KeeperBalanceLow

**Meaning:** the keeper key's ETH balance is below its alarm level on L1 or on L2. The keeper
still sends while it can pay; when it cannot, revocations and burn reports stop.
**Severity:** SEV-3. **Who:** on-call and the operations-wallet holder.
**Fires when:** any of `edma_keeper_balance_low == 1` (the keeper's own flag, against its
configured `minL1BalanceEth` / `minL2BalanceEth`), the chain exporter's
`edma_account_balance_ether{role="keeper",chain="l1"}` below
`edma:threshold:keeper_l1_min_balance_eth` (default 0.2 ETH, the keeper compose default
`EDMA_KEEPER_MIN_L1_BALANCE_ETH`), or `{role="keeper",chain="l2"}` below
`edma:threshold:keeper_l2_min_balance_eth` (default 0.01 ETH, the keeper's `minL2BalanceEth`);
held for `for: 10m`; `severity: warning`. The exporter watches the address
`EDMA_KEEPER_ADDRESS` of `chain-exporter.env`.

## Impact

None while the balance lasts. Per revocation on op-contracts v9 the keeper spends about 0.52 M L1
gas (prove 272,209 + finalize 245,803, no resolve on type 5; `testnet/README.md` §8.1), per burn
report about 0.59 M, and one L2 `exportStatus` of about 0.21 M L2 gas.

## Check

1. Which chain (`chain` label) and the balance: keeper `/status` `balances`, or `cast balance`.
2. The spend of the last day (`budget.<chain>.spentLast24hEth`) — a mass revocation, or a loop of
   failing transactions (`edma_keeper_l1_action_errors_total`)?

## Act

Send ETH on that chain to the **keeper address of the launch configuration (`KEEPER_ADDRESS`)** —
from the configuration, never from a log or a message. Keep at least a few days of the expected
volume at the gas-price cap (keeper README, "Funding"). Nothing to restart: the keeper reads the
balance every pass.

## Verify

`edma_keeper_balance_low` 0 on both chains; the alert clears; keeper `status` back to `ok`
(`KeeperDegraded` clears). The balances at once:
`script/ops/run.sh weekly-checks -- --key keeper-l1=0x<KEEPER_ADDRESS>@l1:<min> --key keeper-l2=0x<KEEPER_ADDRESS>@l2:<min>`
(item 8).

## Escalate

Operations wallet low → incident lead. Spend far above the expected volume → investigate as a
keeper fault before refilling again.

## Do NOT

Do not fund the keeper from the relayer's key or give the keeper the relayer's key (nonce
conflicts); do not lower the alarm level to silence the alert.
