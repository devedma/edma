# Alert: OperationalAccountBalanceLow

**Meaning:** a hot key that EDMA's services pay gas with is low: the **relayer** on L1 (proves and
finalizes exports and USDvf withdrawals) or the **operator** on L2 (orders, devices, buybacks).
The `role` and `chain` labels say which. **Severity:** SEV-3. **Who:** on-call and the
operations-wallet holder.
**Fires when:** `edma_account_balance_ether{role="relayer",chain="l1"}` below
`edma:threshold:relayer_min_balance_eth` (default 0.1 ETH: ~5 prove + finalize pairs at
30 gwei), or `edma_account_balance_ether{role="operator",chain="l2"}` below
`edma:threshold:operator_l2_min_balance_eth` (default 0.005 ETH: L2 gas for buybacks and burn
reports); held for `for: 10m`; `severity: warning`. Addresses: `EDMA_RELAYER_ADDRESS` of
`chain-exporter.env` and `accounts.operator` of the deployment file.

## Impact

- Relayer empty: exports and USDvf withdrawals are not relayed by EDMA (anyone else, including the
  user, can still relay their own; `emergency-chain.md`, "Out of L1 gas money"). The keeper is a
  separate key (`KeeperBalanceLow.md`).
- Operator empty on L2: the operator cannot create or fund orders, register devices or open and
  close buybacks (`routine-orders-and-redemptions.md`, `routine-energy.md`, `routine-buyback.md`).
  An open buyback that cannot be closed in time becomes overdue (`emergency-stuck-funds.md` §3).

## Check

The balance and the spend of the last days (Grafana "EDMA · Operator balances and spend"). For the
relayer: the size of the backlog (`script/relay/run.sh -- --status --all-pending`, read-only).
Relayer cost on op-contracts v9: 0.58–1.29 M L1 gas per message, prove + finalize
(`testnet/README.md` §8.1).

## Act

Send ETH from the operations wallet to the address of the launch configuration for that role
(relayer on L1; operator on L2, by a deposit through the L1StandardBridge or from an L2 balance) —
never to an address read from a log or a message. Nothing to restart.

## Verify

Balance above the threshold; the alert clears after the next exporter pass. Read it at once with
`script/ops/run.sh weekly-checks -- --key relayer=0x<RELAYER_ADDRESS>@l1:0.1` (item 8 prints the
relayer's and the operator's balance; the operator's default minimum there is 0.1 ETH on L2).

## Escalate

Operations wallet low → incident lead. Operator spend far above normal → check the operator's
recent transactions: an unexpected pattern is `emergency-operator-compromise.md`.

## Do NOT

Do not fund the relayer from the keeper's key or share keys between services (nonce conflicts);
do not give either key a role it does not have.
