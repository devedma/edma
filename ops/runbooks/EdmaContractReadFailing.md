# Alert: EdmaContractReadFailing

**Meaning:** a view call the chain exporter makes on an EDMA contract reverts (or the address has
no code) for 15 minutes: the monitoring is blind for that value. Labels `contract` and `read`
name the call. **Severity:** SEV-3. **Who:** on-call (monitoring).
**Fires when:** `edma_contract_read_ok == 0` held for `for: 15m`; `severity: warning`. RPC errors
do not count here (they are `edma_rpc_errors_total`, `L1RpcErrors` / `L2RpcDown`): only reverts
and empty code. No threshold.

## Impact

The alerts built on that read cannot fire: e.g. a failing `paused` read hides `EdmaContractPaused`,
a failing `totalSupply` of L1EDSD hides `EdmaBridgeSupplyInvariantViolated`. The contract itself
may be fine.

## Check

1. The exporter's log (`docker compose -p edma-ops-monitoring logs chain-exporter`): the failing
   call and its revert.
2. The address the exporter uses against the deployment file it was given (`EDMA_DEPLOYMENT`,
   `EDMA_BRIDGE_DEPLOYMENT`, overrides such as `EDMA_L1EDSD` in `chain-exporter.env`): typo, an old
   deployment after a redeploy, an L1 address queried on L2 or the reverse.
3. Code at the address: `cast code <address> --rpc-url <chain>` (Foundry container of
   `README.md`). Empty → wrong address or wrong chain.
4. Code present but the call reverts: the contract is of another version than the exporter's ABI
   fragments (`chain-exporter/src`), e.g. after a redeploy with changed functions.

## Act

- Wrong address or file: correct `chain-exporter.env` / the deployment file mounted at
  `EDMA_DEPLOYMENT_DIR` and restart the exporter
  (`docker compose -p edma-ops-monitoring -f ops/monitoring/compose.yaml up -d chain-exporter`).
- Changed ABI: update the exporter's fragments in `ops/monitoring/chain-exporter/src`, run
  `bash ops/test.sh`, redeploy the exporter.
- Meanwhile read the hidden value with `script/ops/run.sh weekly-checks` (it makes every read of
  `routine-weekly-checks.md` with its own RPCs and the repository's address file), or by hand.

## Verify

`edma_contract_read_ok` 1 for that `contract`/`read`; the alert clears.

## Escalate

A contract that should exist has no code at its published address → incident lead at once (wrong
published address, or a chain reset).

## Do NOT

Do not silence the alert or remove the read: it guards another alert.
