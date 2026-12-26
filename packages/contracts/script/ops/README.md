# Operator tools (`script/ops`)

Command-line tools for the procedures of `edma-contracts/ops/runbooks/`. Each one does what its
runbook says, prints a human summary (or, with `--json`, one JSON document), and exits non-zero
when it finds something. Node + ethers v6 only (from the Docker volume `edma-contracts-work`); no
other dependency, nothing runs on the host.

| tool | runbook | reads | can send |
| --- | --- | --- | --- |
| `verify-deployment` | README §1 "After the hand-over", Gaps 1–2; `routine-role-rotation.md` 2–4 | everything `verifyWiring` reads (both chains); `RoleGranted`/`RoleRevoked` of `EDSD`, `FeeRouter`, `TradeSettlement`, `BurnReserve`, `EnergyApplication` (L2) and `L1EDSD` (L1); PoVRegistry events and getters | nothing (writes a file with `--write-current`) |
| `pause-all` | `emergency-pause.md` "Pause everything" / "Pause one contract" | `paused()`, `PAUSER_ROLE` holders, `PoVRegistry.guardian()` | `pause()` ×5 on L2 from the guardian key, `L1EDSD.pause()` from the L1 guardian key |
| `unpause-all` | `emergency-pause.md` "Unpause"; `EdmaContractPaused.md`; `emergency-guardian-key.md`; `EdmaBridgeSupplyInvariantViolated.md` | as above + role scan + USDvf supplies (`EDSD`/`L1EDSD`) | `unpause()` ×5 from the admin (Safe batch), `L1EDSD.unpause()` from the L1 admin (Safe batch) |
| `records-by-attestor` | `emergency-attestor-compromise.md` steps 1–5, 7 | `PoVGate` `ClaimPassed`, `getRecordAttestors`, `getRecord`; `PoVExporter` export state; `PoVMirror.storedStatusOf` on L1; `PoVRegistry` `AttestorAdmitted`/`FactTypeAttestorSet` | with `--revoke-plan`: `setNetworkSuspended`, `setAttestorStatus(REVOKED)`, `setFactTypeAttestor(false)`, `PoVGate.revoke`, `PoVExporter.exportStatus` |
| `revoked-settlements` | `emergency-attestor-compromise.md` step 6; `routine-weekly-checks.md` item 6b | `TradeSettlement` `MilestoneSettled`, `getOrder`, `getMilestoneIds`, `getMilestone`; `PoVGate.getRecord` | with `--freeze-plan`: `TradeSettlement.setFrozen(order, milestone, true, …)` from the operator |
| `weekly-checks` | `routine-weekly-checks.md` items 1–8 | all of the above + `EDSD`, `BurnReserve`, energy, export, bridge and burn-ledger counters, balances, the USDvf closed loop | nothing |
| `participants` | `routine-participants.md` (USDvf closed loop, decision D-30) | `EDSD.transfersOpen()`, `ParticipantSet` / `TransfersOpened`, `isParticipant`, `TradeSettlement.treasury()` / `burnReserve()`, `lockedOf`, open buybacks | from the admin Safe: `EDSD.admitParticipant(s)`, `EDSD.removeParticipant(s)`, `EDSD.openTransfers()` |

## Running

```bash
cd edma-contracts/packages/contracts
script/ops/run.sh <tool> -- <options>            # devnet: Docker network ops-bedrock_default, http://l2:8545, http://l1:8545
script/ops/run.sh --out /tmp/ops <tool> -- …     # /out is writable (--write-current, --safe-batch)
script/ops/run.sh --keys ~/.edma-keys <tool> -- --keystore /keys/guardian.json …
script/ops/run.sh --network <docker net> --env EDMA_L2_RPC_URL=http://l2-el:8545 --env EDMA_L1_RPC_URL=http://l1-el:8545 <tool> -- …
```

`run.sh` mounts `packages/contracts/script` (this directory, `lib/` and `bridge/`), `packages/sdk`
(the ABIs: `dist/abis.js`) and `deployments/` read-only. The deployment file defaults to
`/deployments/devnet/addresses.json` (`--deployment` or `EDMA_DEPLOYMENT` to change it). Keys and
passwords are passed **by name** from the caller's environment (`EDMA_OPS_KEY`, `EDMA_OPS_L1_KEY`,
`EDMA_OPS_KEYSTORE_PASSWORD`), never on a command line, and are never printed.

In-process (tests): `require("script/ops/cli.js").main(argv, { deployment, l2, l1, abis, signers: { l2, l1 }, out })`.

## Common options

| option | meaning |
| --- | --- |
| `--deployment <file>` | the address file (`deployments/<network>/addresses.json`) |
| `--l2-rpc <url>`, `--l1-rpc <url>`, `--no-l1` | RPCs (defaults `EDMA_L2_RPC_URL`, `EDMA_L1_RPC_URL`). Without L1 the L1 checks are reported as findings, never skipped silently |
| `--json` | one JSON document on stdout, nothing else |
| `--strict` | warnings count as findings (exit 1) |
| `--from-block <n>` | where the L2 event scans start. Default: the first block with code at `PoVRegistry` (binary search with `eth_getCode`; genesis if the node keeps no history) |
| `--l1-from-block <n>` | where the L1EDSD role scan starts (default `bridge.edsd.deployBlock`) |
| (no L1EDSD) | a deployment whose `bridge.L1EDSD` is null or absent — USDvf closed, decision D-30 — has no L1EDSD: every L1EDSD check, switch and role scan is left out without a finding (the EDM leg of the bridge is checked as before) |
| `--log-chunk <blocks>` | `eth_getLogs` range per request (default 50,000; halved automatically when a node refuses) |
| `--abi-dir <dir>` / `--sdk-dir <dir>` | ABIs from Hardhat artifacts, or from the SDK (default `EDMA_SDK_DIR`, then `packages/sdk`) |

### Expected holders

`addresses.json` is written at deploy time and still names the deployer as admin after the
hand-over (README §1). The tools therefore compare the chain with **expected** holders, built
from (lowest precedence first) the deployment file, `--expected <expected-roles.json>`, flags:

| flag | |
| --- | --- |
| `--after-handover` | the file's `pendingAdmin` / `pendingApplicationOwner` (and L1EDSD's) have accepted |
| `--admin <Safe>` | the admin: default admin of the five contracts, network admin, application owner (unless `--app-owner`), no pending admin (unless `--pending-admin`) |
| `--pending-admin`, `--app-owner`, `--operator`, `--redeemer`, `--guardian`, `--treasury`, `--controller` (repeatable), `--l1-admin`, `--l1-guardian` | as named |

```json
{
  "admin": "0x<L2 Safe>", "pendingAdmin": null, "applicationOwner": "0x<L2 Safe>",
  "operator": "0x…", "redeemer": "0x…", "guardian": "0x…", "treasury": "0x…",
  "controllers": ["0x<TradeSettlement>"],
  "l1": { "admin": "0x<L1 Safe>", "pendingAdmin": null, "guardian": "0x…" },
  "extraRoleHolders": { "BurnReserve": { "OPERATOR_ROLE": ["0x<second buyback operator>"] } },
  "applications": { "0x<appId>": { "label": "pilot", "owner": "0x…", "consumers": ["0x…"] } },
  "keys": { "batcher": { "address": "0x…", "chain": "l1", "min": "1.0" }, "keeper-l2": { "address": "0x…", "chain": "l2", "min": "0.05" } }
}
```

A pending hand-over to the expected pending admin is a warning; any other is an error.

### Write options (`pause-all`, `unpause-all`, `records-by-attestor --revoke-plan`, `revoked-settlements --freeze-plan`, `participants`)

| option | effect |
| --- | --- |
| `--dry-run` (default) | prints every call: chain, target, function, decoded arguments, calldata, required sender, and an `eth_call` simulation from that sender (`simulate: ok` / `would revert: <error>`; a call that depends on an earlier one of the plan is not simulated). Nothing is sent |
| `--safe-batch <file>` | also writes the calls as Safe Transaction Builder JSON (`version` 1.0, `chainId` as a string, `createdAt`, `meta` with the app's own **`checksum`**, `transactions[{to (checksummed), value "0", data, contractMethod null, contractInputsValues null}]`; the readable list is in `meta.description`). Built and checked by `lib/txbuilder.js` (the import rules and checksum of the open-source Transaction Builder, safe-react-apps 1.19.0, offline). One file per (chain, sender); several → `<file>.<chain>-<sender>.json`. Check any batch file before signing, offline: `docker run --rm -v edma-contracts-work:/deps:ro -e NODE_PATH=/deps/node_modules -v "$PWD/script":/script:ro -v /tmp/ops:/out:ro "$NODE_IMAGE" node /script/ops/txbuilder-check.js --chain-id 7410 --safe <Safe> /out/unpause.json` with `NODE_IMAGE` as pinned in `testnet/versions.env` (exit 0 = loads without error or checksum warning) |
| `--send` | sends with `--key-env NAME` (default `EDMA_OPS_KEY`) or `--keystore <file>` (+ `EDMA_OPS_KEYSTORE_PASSWORD`); L1 calls with `--l1-key-env` (default `EDMA_OPS_L1_KEY`) / `--l1-keystore`. A key that is not the call's required sender is refused before anything is sent (exit 4). Calls of a chain without a key are reported as not sent |

The calldata printed, written and sent is the same bytes (tests compare the dry run with the
transactions sent).

## Tools

### `verify-deployment`

Runs `verifyWiring` (`script/lib/deploy.js`) on the deployment as it should read now (expected
holders substituted), then lists the ACTUAL holder of every role from the role events, confirmed
with `hasRole`, and every registry power: network admin and pending, guardian, open registration,
every registered application (owner, pending owner, active, consumers from `ConsumerSet`). Findings:
every failed wiring check; every holder not expected and every expected holder missing; any
registry power not as expected; an application nobody expects; every pending hand-over (default
admin ×5, network admin, applications, L1EDSD); the deployer still holding anything.

`--write-current <file>` writes the address file as the chain has it (accounts and `roles` from
the holders found, pending hand-overs from chain, L1EDSD admin and guardian, a `verifiedState`
note). Verifying that file without flags gives no finding when the chain is as expected.

```bash
script/ops/run.sh verify-deployment                                 # the file as written
script/ops/run.sh verify-deployment -- --after-handover             # after the Safe accepted
script/ops/run.sh --out /tmp/ops verify-deployment -- --admin 0x<Safe> --write-current /out/addresses.json
```

### `pause-all`

Guardian's emergency stop in the runbook's order: `EDSD`, `PoVGate`, `TradeSettlement`,
`EnergyApplication`, `BurnReserve`, then `L1EDSD` when the deployment names one (not while USDvf
is closed: `bridge.L1EDSD` null).
Already paused switches are skipped. Before L1EDSD it checks that the L1 guardian holds
`PAUSER_ROLE` (step 6); on L2 that the guardian holds it on each contract. `--send` sends the L2
calls back to back with consecutive nonces, then reads every switch and reports what remains
unpaused and why (failed transaction, no key, no pauser…). `--only <Contract,…>` pauses one or
some contracts.

```bash
script/ops/run.sh pause-all                                           # dry run
EDMA_OPS_KEY=… script/ops/run.sh pause-all -- --send                  # guardian key (L2 only unless EDMA_OPS_L1_KEY)
script/ops/run.sh pause-all -- --only TradeSettlement --send
```

### `unpause-all`

The admin's unpause, money last: `PoVGate`, `EnergyApplication`, `TradeSettlement`,
`BurnReserve`, `EDSD`, then `L1EDSD` (L1 admin). Only paused switches are planned. **Refused**
(exit 4, nothing written or sent) while a precondition of the plan fails:

| id | precondition | from |
| --- | --- | --- |
| U1 | `--decision <ref>` records the incident lead's decision | `emergency-pause.md`, `EdmaContractPaused.md` "Do not unpause before the reason is known" |
| U2 | the expected admin is the network admin (gate) / default admin (others) / L1 admin (L1EDSD) | who can send it |
| U3 | the registry guardian is the expected one and nobody else holds `PAUSER_ROLE` (L2 four, L1EDSD) | `emergency-guardian-key.md` "Unpausing before step 1–2 only invites another pause" |
| U4 | `EDSD` only: locks of the controllers holding `CONTROLLER_ROLE` = `totalLocked` ≤ `totalSupply`; `pendingRedemptions` = escrow | `EdmaBridgeSupplyInvariantViolated.md` and `routine-weekly-checks.md` "Unpause only after the identity holds again" |
| U5 | L1EDSD only (a deployment with L1EDSD): `L1EDSD.totalSupply` ≤ `L2StandardBridge.deposits(EDSD, L1EDSD)` | same |

After an L1EDSD unpause it reminds to replay the withdrawals that failed meanwhile (relayer stage 5).

```bash
script/ops/run.sh --out /tmp/ops unpause-all -- --decision INC-7 --safe-batch /out/unpause.json
```

### `records-by-attestor`

`records-by-attestor <attestor> [--app trade|energy|<appId>] [--from-block] [--to-block]`: every
record the key signed (any role), with application, status, consumer, subject, co-attestors,
whether exported, the status last sent to L1, whether that is stale, and the mirror's
**stored** status (`storedStatusOf`) and whether it is behind; plus the key's state per
application, network suspension and network approvals.

`--revoke-plan --incident INC-<n> [--records <id,…>]` plans, skipping what is already done:
`PoVRegistry.setNetworkSuspended(key, true, "INC-n suspected key compromise")` (network admin);
`PoVRegistry.setAttestorStatus(app, key, 3, "INC-n")` per application that admitted it (its owner);
`PoVRegistry.setFactTypeAttestor(factType, key, false)` per approval (network admin);
`PoVGate.revoke(record, "INC-n signed by a compromised key")` per VALID record (owner of its
application); `PoVExporter.exportStatus(record, MIN_STATUS_GAS_LIMIT)` per exported record, placed
after the revocations in the same sender's batch (anyone may send it; the keeper would). Every
revocation burns a fact for good: restrict with `--records` to what you believe is false.

### `revoked-settlements`

`revoked-settlements [--orders <orderId,…>] [--from-block] [--to-block]`: every order with a
SETTLED milestone whose PoV record is REVOKED now, the record and receipt of that milestone, and the
order's milestones that are still PENDING (open), each with its `frozen` flag. A revocation does
not reach `TradeSettlement` (decision D-31): the tranche paid stays paid, and the other milestones
of the order stay settleable by anyone who brings a PASS for them. An open milestone that is not
frozen is an error (a decision is due: freeze, cancel, or accept and say so in the incident log);
a frozen one is a warning (the order is still open). `weekly-checks` runs the same check (item 6b).

`--freeze-plan --incident INC-<n>` plans `TradeSettlement.setFrozen(order, milestone, true,
"INC-n settled milestone of this order rests on a revoked PoV record")` for every open milestone
not yet frozen, sent by the operator (`OPERATOR_ROLE`). Cancelling (`cancelMilestone` /
`cancelOrder`) is a decision about refunds and is not planned by the tool.
`records-by-attestor --revoke-plan` adds a NOTE for every trade record it would revoke whose order
still has open milestones.

### `weekly-checks`

The drill's reference `weeklyChecks()` (`test/ops/06-weekly-checks.drill.test.js`) with the same
messages, plus: actual role holders and registry powers (item 2, from `verify-deployment`),
`L1EDSD.paused()`, stranded controllers (an address that held `CONTROLLER_ROLE`, lost it and still
has locks: `EDSD.reclaimFor`), the buyback period allowance (warning when below the smallest
buyback), bridge supplies (`L1EDSD.totalSupply` ≤ L2 escrow; L1 EDM escrow ≥ `L2EDM.totalSupply` +
`totalBurned`), the burn ledger (`burnedOnL2` never above `L2EDM.totalBurned`; unreported or
unrelayed burns are warnings), balances of operational keys (guardian ≥ 0.05, operator ≥ 0.1,
redeemer ≥ 0.05 ETH on L2 by default; more with `keys` in expected-roles.json or
`--key name=0xaddr[@l1|@l2][:minEth]`). A revocation sent but not delivered to L1 is a warning for
`--delivery-grace-days` (default 8: the L2→L1 path takes about 7 days), an error after.

The USDvf closed loop (item 3b, also in `verify-deployment`): `EDSD.transfersOpen()` against the
file's `closedLoop.transfersOpen`; while closed, the treasury and the BurnReserve (as
`TradeSettlement` names them, and as expected) must be participants — an error otherwise, since
every settlement would revert `RecipientNotParticipant`; a participant the file lists that is no
longer one is a warning; an L1EDSD in the file while closed is a warning; open without an L1EDSD
recorded is a warning (deploy it). `--participants-since <block>` also lists every
`ParticipantSet` / `TransfersOpened` from that block. An `EDSD` contract from before D-30 (no
`transfersOpen()`) gives one warning and nothing else.

Not covered (no chain state): keeper/relayer health, chain heads, disk, clock, bank reconciliation.

### `participants`

The USDvf closed loop (decision D-30; `routine-participants.md`). Without an action it reads:
open or closed, the treasury and the BurnReserve and whether they are participants, every current
participant (from `ParticipantSet` since `--from-block`, confirmed with `isParticipant`) and every
event; exit 1 on a closed-loop finding. With an action it plans calls **from the default admin of
the `EDSD` contract** (the admin Safe; `--admin` to name another) and runs them through the write options:

| action | call | checks before planning |
| --- | --- | --- |
| `--admit <0xaddr,…>` | one address: `EDSD.admitParticipant(a)`; several: `EDSD.admitParticipants([…])` | refused (exit 4): zero, the `EDSD` contract, an OP Stack predeploy `0x4200…0000`–`07ff` (`ParticipantNotAllowed`); skipped: already a participant; noted: the address is a contract |
| `--remove <0xaddr,…>` | `EDSD.removeParticipant(a)` / `EDSD.removeParticipants([…])` | refused (exit 4) while closed: the treasury or the BurnReserve (every settlement would revert) unless `--force` (then a warning); skipped: not a participant; noted: locked USDvf (its locks still release), open buybacks whose desk it is |
| `--open-transfers --decision <ref>` | `EDSD.openTransfers()` | refused without `--decision` (the owner's decision) and when already open; prints that it is one-way and that L1EDSD is deployed next (`script/bridge/deploy-l1-edsd.js`), then the bridge monitoring starts |

`--admit` and `--remove` can be combined (removals first); `--open-transfers` stands alone. After
`--send` the state is read back (`isParticipant`, `transfersOpen`). The closed-loop fragments of
the `EDSD` ABI are added when the ABIs given (an older SDK build) lack them.

```bash
script/ops/run.sh participants
script/ops/run.sh --out /tmp/ops participants -- --admit 0x<supplier>,0x<desk> --safe-batch /out/admit.json
script/ops/run.sh --out /tmp/ops participants -- --remove 0x<old desk> --safe-batch /out/remove.json
script/ops/run.sh --out /tmp/ops participants -- --open-transfers --decision <owner decision ref> --safe-batch /out/open.json
```

## Exit codes

| code | meaning |
| --- | --- |
| 0 | clean; or the plan is complete (dry run / Safe batch); or everything sent ended in the wanted state |
| 1 | findings (errors; warnings too with `--strict`); `pause-all`: a switch that cannot be planned or remains unpaused; `unpause-all --send`: a switch still paused; `records-by-attestor`: a VALID record of the key, a status not sent, a key not yet revoked everywhere; `revoked-settlements`: an open milestone, not frozen, of an order with a settled milestone on a revoked record |
| 2 | usage: unknown option, bad address, missing file, deployment file for another chain |
| 3 | runtime error (RPC, a read that failed outside a check) |
| 4 | refused: an unpause precondition fails, or the key given is not the sender a call needs; `participants`: an address that can never be a participant, the treasury or BurnReserve without `--force`, an opening without `--decision` or already done |

## Tests

`test/ops-tools/` (real contracts on the Hardhat network, the production-shaped deployment of
`test/ops/_drill.js`):

```bash
cd edma-contracts
scripts/docker-hardhat.sh --only "src test script" -- test test/ops-tools/verify-deployment.test.js \
  test/ops-tools/pause.test.js test/ops-tools/weekly-checks.test.js test/ops-tools/records-by-attestor.test.js \
  test/ops-tools/participants.test.js test/ops-tools/revoked-settlements.test.js
```
