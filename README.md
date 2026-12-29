# EDMA L2 — protocol contracts

EDMA L2 is an OP Stack rollup built around one capability, Proof-of-Verification (PoV): a claim
about a real-world event becomes an on-chain record only if the attestors a schema requires
signed exactly that claim, and each fact can be used once. The PoV core is generic and knows
nothing about trade or energy. Applications sit on top of it. Two exist: trade settlement, which
releases escrowed USDvf to a supplier milestone by milestone, and the energy stream, which turns
attested meter readings into energy units and certificates.

This repository holds the contracts, their tests, the deploy and demo scripts, the off-chain
tools that carry messages to Ethereum (a relayer and a revocation keeper), a rehearsal of the
public testnet's launch, operations material (monitoring, public RPC configuration, runbooks;
being written at the end of 1 Dec 2026), and a TypeScript SDK.

**State of the code (1 Dec 2026, late evening).** Not audited. Not upgradeable. Three internal
adversarial review rounds were run on 1 Dec 2026 and their findings were fixed or accepted as
documented limits (specification §17). Internal reviews do not replace an external audit. The
contracts are tested on an in-process Hardhat network. On two local chains — the devnet (OP Stack
contracts of October 2024) and a rehearsal chain of the testnet launch (op-contracts v9.0.0) —
the current contracts were deployed with the bridge tokens; records with up to 16 attestors,
revocations, USDvf withdrawals and EDM burn reports were carried to L1; USDvf crossed both ways and
a stand-in EDM was bridged in and burned on L2; and the keeper delivered a revocation and a burn
report. Both chains ran with withdrawal clocks of seconds. Those runs had USDvf open. Since the
USDvf closed loop of 2 Dec 2026 (D-30, under Deployment) both chains were run again with USDvf
closed, from `e66e3cd`: the devnet was redeployed (no `L1EDSD`; a transfer to an outsider and the
bridge-out refused), and the rehearsal chain passed end to end on a post-Gloas L1 with calldata
batches, the participants admitted through the Safe before funding, a redemption settled and the
bridge-out refused (`testnet/README.md`, wave 12; records `testnet/.run.final-wave12-closed/`). Nothing has run on a public network,
no real EDM has been bridged or burned, and every key used so far is public or throw-away. Commit
`b2d58d7` on branch `pov-core` is the state after the first review; everything since is
uncommitted in the working tree as this file was written. Do not put real value behind any of it.

Chain ids: **741** is the local devnet and nothing else (the id belongs to another network in the
public registry); the public testnet will be **7410** and mainnet **7411**. Neither public network
exists yet; a chain with id 7410 has been launched locally as a rehearsal (`testnet/`).

One fact to know before building on the export or the bridge: on a public network, with the OP
Stack release the rehearsal used and its standard values, **every message from L2 to Ethereum
takes 7 days** — an exported record, a revocation, a withdrawal of USDvf or EDM. Specification
§2.4.6 says what that means for a contract on Ethereum that relies on `PoVMirror`.

## Where things are

| You want | Look at |
|---|---|
| What the protocol must do, and how the code compares, requirement by requirement | [`docs/EDMA_L2_Specification.md`](docs/EDMA_L2_Specification.md) (draft 0.13) |
| Who is trusted for what, and the known limits | the same document, §16; the three internal reviews of 1 Dec 2026, §17.1–17.5, and the limits they left, §17.6; open questions and what the owner must supply, §15.2 |
| What is done, in progress and remaining before the testnet and before mainnet | [`docs/EDMA_L2_Implementation_Plan.md`](docs/EDMA_L2_Implementation_Plan.md) |
| The plan for the public testnet on Sepolia; what the contracts need at deployment there and the launch commands as rehearsed (its §9) | [`docs/EDMA_L2_Testnet_Migration_Plan.md`](docs/EDMA_L2_Testnet_Migration_Plan.md) |
| The rehearsed launch of the testnet chain: runbook, findings, measured gas | [`testnet/README.md`](testnet/README.md) |
| The local devnet: how to rebuild it, what a reset leaves behind | [`devnet/README.md`](devnet/README.md) |
| Operating the network: alert pages, emergency and routine procedures; monitoring and public RPC configuration | [`ops/runbooks/README.md`](ops/runbooks/README.md), `ops/monitoring/`, `ops/rpc/` (being written when this file was written; see "Operations" below) |
| Exact signatures and the rules of each contract | `packages/contracts/src/interfaces/*.sol` (the authoritative reference) |
| Tests | `packages/contracts/test/` (table below) |
| Deployment | `packages/contracts/script/Deploy.s.js`, `script/lib/deploy.js`; output in `deployments/` |
| Relaying a message from L2 to L1 (exports, bridge withdrawals) | [`packages/contracts/script/relay/README.md`](packages/contracts/script/relay/README.md) |
| Carrying revocations to Ethereum automatically | [`packages/contracts/script/keeper/README.md`](packages/contracts/script/keeper/README.md) |
| USDvf on Ethereum and EDM on L2: the bridge tokens, their deployment, the devnet proof, what integrators need | [`packages/contracts/script/bridge/README.md`](packages/contracts/script/bridge/README.md) |
| The contracts that were replaced | [`packages/contracts/legacy/`](packages/contracts/legacy/README.md) (not compiled) |

## Quick start

Everything runs in Docker. On the development Mac, native Node modules and prebuilt binaries are
blocked by the operating system, so `npx hardhat …` on the host fails; do not work around that.
`scripts/docker-hardhat.sh` runs Hardhat in a throwaway `node:22` container on a copy of the
sources and changes nothing in the repository.

Requirements: Docker, and the Docker volume `edma-contracts-work`, which holds the installed
`node_modules`. The wrapper stops with a message if the volume is missing. It is created and
filled (an `npm install`, needs internet) by `devnet-reset.sh` in the parent `edma-l2` directory,
which also wipes and restarts the local devnet.

Run from the repository root (`edma-contracts/`):

```bash
# compile
scripts/docker-hardhat.sh -- compile

# the full test suite: contracts, deployment and demo scripts, bridge tokens, relayer, keeper, SDK
scripts/docker-hardhat.sh --only "src test script" -- test

# one file (name the file: from the repository root a glob is not expanded)
scripts/docker-hardhat.sh --only "src test script" -- test test/pov/PoVGate.test.js

# deploy the whole set on an in-process network: a dry run, nothing is deployed anywhere
scripts/docker-hardhat.sh -- run script/Deploy.s.js
```

`--only "src test script"` is also the default, so `scripts/docker-hardhat.sh -- test` runs the
same thing. With `--only "src test"` the `script/` directory is not copied and the tests that
import it (`test/deploy`, `test/relay`, `test/keeper`, `test/ops`, `test/bridge/Deploy.test.js`,
`test/review2/04-deploy-leftover-powers.test.js`) cannot run or are reported as pending.

This file states no test total. The implementation plan carries the figure of the lead's run of
the final tree (its `TEST-COUNT` line).

```
usage: scripts/docker-hardhat.sh [--only "<paths>"] [--devnet | --network <docker network>] [--out <host-dir> [--artifacts]] [--env NAME=VALUE]... -- <hardhat arguments>
```

| Option | Meaning |
|---|---|
| `--only "<paths>"` | Paths relative to `packages/contracts` to copy into the container (default `src test script`). |
| `--devnet` | Join the devnet's Docker network and forward `127.0.0.1:9545` to the L2 node, so the `edma_devnet` network of `hardhat.config.js` works. Add `--network edma_devnet` to the Hardhat arguments yourself. |
| `--network <docker network>` | Join another Docker network instead (the rehearsal's Hardhat runs use `--network edma-testnet-rehearsal_default`, so its service names resolve). Cannot be combined with `--devnet`. Not Hardhat's own `--network <name>`, which goes after the `--`. |
| `--out <host-dir>` | Mount a host directory writable at `/out` and set `EDMA_OUT_DIR=/out`. The container's copy of the sources is read-only, so this is the only way a script can leave a file behind. |
| `--artifacts` | With `--out`: after a successful run copy the compiled artifacts to `<host-dir>/artifacts` (used by the rehearsal's plain-ethers scripts; use with `-- compile`). |
| `--env NAME=VALUE` | Set an environment variable for Hardhat (repeatable). `REPORT_GAS` and the variables of `script/Deploy.s.js` (listed in the header of the wrapper) are passed through from the caller's environment by name, so a key never has to appear on a command line; `--env` overrides them. |

The `compile`, `test`, `deploy:devnet` and `demo:devnet` scripts of the root `package.json` call
the same wrapper. The `*:host` scripts, `test:gas`, `coverage`, `node`, `clean` and
`deploy:sepolia` call Hardhat on the host and do not work on the development Mac. There is no CI configuration in this
repository.

## Contracts

All under `packages/contracts/src`. Solidity 0.8.24, optimizer with viaIR, OpenZeppelin v5. None
is upgradeable.

| Contract | Chain | What it does |
|---|---|---|
| **PoV core** | | |
| `pov/PoVRegistry.sol` | L2 | Applications, each with its own schemas, attestors (organisation, roles, status, active period, pass / fail / reversal counters) and consumers. An attestor's status moves one way: a suspended key cannot be reinstated. Network admin functions: shared fact types, which applications may use them, which purposes exist for them and which attestor keys may attest them (an approval with a period of its own); network-wide suspension of an attestor; the guardian. Schemas cannot be changed once created. Network admin and application owners change in two steps. |
| `pov/PoVGate.sol` | L2 | Verifies a claim against its schema and attestations for a registered consumer, returns the verdict in the same call, stores a record on PASS, emits an event on FAIL. An attestation is signed for one consumer contract. A failing attestation is counted against its signer once. Revocation of records. Emergency stop: the guardian or the network admin pauses, only the network admin unpauses. |
| `pov/OneClaimLedger.sol` | L2 | One entry per uniqueness key; written only by the gate; a key is never released. |
| **Trade settlement** | | |
| `settlement/EDSD.sol` | L2 | The settlement token, "USD Verified" (symbol USDvf; the contract keeps the name `EDSD`), an ERC-20 with 6 decimals. Minted only as a locked balance in the holder's wallet; locked tokens cannot move; a lock is released (minus fees) or reclaimed (burned) only by the controller that minted it; a fee recipient cannot be the lock's holder. Deployed closed (D-30): until the admin's one-way `openTransfers()`, only participants it admits can receive USDvf and nothing can be bridged; afterwards free USDvf transfers like any ERC-20 and can be bridged to Ethereum (`bridge/L1EDSD.sol`). Redemption: request, escrow, then settle (burn) or reject (return). One default admin with delayed two-step transfer that cannot be renounced; it can unwind the locks of a controller that lost its role (`reclaimFor`), which retires that controller for good (`CONTROLLER_ROLE` can never be granted to it again). A pause that leaves reclaim and reject available. |
| `settlement/TradeSettlement.sol` | L2 | Purchase orders with a fixed milestone schedule on schemas of shared fact types only, full funding in one step, fee terms fixed at funding, one-transaction settlement through the gate, freeze, cancel. A supplier cannot be a fee recipient, an OP Stack predeploy, the `EDSD` contract or the contract itself. A milestone whose lock the `EDSD` admin already burned is cancelled without a second burn and rejected by `settle` (`E_LOCK_RECLAIMED`). Receipts are rebuilt from stored state by `getReceipt`. Same admin model; a pause that leaves freeze and cancel available. |
| `settlement/PermanentAdmin.sol` | L2, L1 | Shared base: a default admin that can change hands (two steps, with a delay of at most 30 days) but cannot be renounced. Used by `EDSD`, `TradeSettlement`, `FeeRouter`, `BurnReserve` and `L1EDSD`. |
| `economics/FeeRouter.sol` | L2 | Fee calculation only: 0.50% of the tranche by default, per-tranche caps, 1.50% cumulative cap on the order total by default (a cap is always present, at most 10%), corridor overrides, rates never above 10%, split in two halves. Holds no funds. Same admin model. A change reaches only orders funded after it. |
| `economics/BurnReserve.sol` | L2 | Receives the burn half of every fee in USDvf. An operator takes USDvf out in recorded buybacks, buys EDM off-chain and returns with EDM, which the contract burns if the token lets a holder burn (`bridge/L2EDM.sol` does) or otherwise moves to a sink nobody controls. Limits: a price bound the admin must set before any buyback, a rolling period cap, a largest and a smallest buyback, the outstanding amount never above the cap, eight open at once, a deadline, a pause. Stops at 400M EDM. Also defines `EdmSink`. |
| **Energy** | | |
| `energy/EnergyLedger.sol` | L2 | ETT: non-transferable energy units, 1 per 10 kWh. Not an ERC token. Minted and consumed only by the energy application. |
| `energy/EnergyCertificate.sol` | L2 | ERC-721 certificates: CLE (1 MWh = 100 ETT) and GRO (carbon; one certificate per registry serial, carrying whole tonnes). One registry serial per certificate across both families, in one canonical spelling; whether hyphens count depends on the registry's serial format. Permanent retirement. |
| `energy/EnergySerial.sol` | L2 | Library: the canonical form of a registry serial (`0-9`, `A-Z`, and `-` only between two of those) and its key: without hyphens in the free format (the default), with them in a fixed format of two or more fields. |
| `energy/EnergyApplication.sol` | L2 | The PoV consumer of the energy stream: device registry with validity intervals, final retirement and hand-over; meter windows verified through the gate; `mintCLE`; registry-serial binding through the gate; carbon claims; admin allow-lists of registries and energy programmes; a serial format per registry (`setRegistryFormat`, to be set before the registry's first serial, then locked). Same admin model; a pause. |
| **Export** | | |
| `export/PoVExporter.sol` | L2 | Anyone can send a record, its status or its attestor list to Ethereum through the rollup's own messenger. `isStatusStale` tells which revocations have not been sent. The mirror address is set once, by the registry's network admin; after that nobody has any power over it. |
| `export/PoVMirror.sol` | L1 | A copy of every exported record with its latest known status, readable by L1 contracts. No owner. Its answers do not depend on the order of delivery. A record superseded by a later record of the same subject reads REVOKED, and when two records of a subject from one L2 block are both stored VALID both read REVOKED until the missing revocation arrives (fail closed; `storedStatusOf` gives the status as delivered). Lags the L2 by the withdrawal delay (7 days on a public network with standard values), also for revocations, and receives nothing while the rollup's L1 messenger is paused. |
| `export/examples/PoVGatedEscrowExample.sol` | L1 | Example of an L1 consumer of the mirror: uses a record once, waits `releaseDelay`, refuses while the rollup's L1 messenger is paused, and pays the beneficiary only before `refundAfter` (the depositor from then on). Not for production. |
| **Bridge tokens** (for the rollup's standard bridge; not bridges) | | |
| `bridge/L1EDSD.sol` | L1 | Not deployed at launch, only once USDvf is opened (D-30). USDvf on Ethereum: an ERC-20 with 6 decimals, minted and burned only by the rollup's `L1StandardBridge`, one for every USDvf the L2 bridge holds in escrow. Pausable (the pause stops mints too; a mint that fails is replayable), same admin model. `totalSupply()` ≤ the L2 bridge's escrow, equal when nothing is in transit. No locked balances, no redemption, no blocklist: redemption is on L2 only. A custom token, not a factory token, because a factory token cannot be paused. |
| `bridge/L2EDM.sol` | L2 | EDM on L2: minted and burned by the `L2StandardBridge` like any bridged token, plus a burn a holder can call, which destroys the EDM on L2 for good and leaves its backing locked in the L1 bridge. Counters of what was burned and bridged; `reportBurned` sends the burn counter to Ethereum. No admin, no pause. |
| `bridge/L1EDMBurnLedger.sol` | L1 | Receives `L2EDM`'s burn counter through the rollup's messenger and publishes `effectiveTotalSupply()` = the L1 token's total supply minus what was burned on L2. The L1 token's own `totalSupply()` does not change. No owner; its one-time `setL2Token` belongs to its deployer, so it must be deployed directly by that account, not through a factory. |
| **Shared** | | |
| `interfaces/*.sol`, `libraries/PoVTypes.sol`, `export/interfaces/ICrossDomainMessenger.sol` | | Interfaces and shared types. |
| `*/test/*.sol` | | Mocks used only by the tests (a test consumer, mock EDM tokens, a mock cross-domain messenger, a model of the standard bridge, a stand-in L1 EDM and others). Never deploy them on a public network. |

There is no EMT contract: "EMT" is the name of a milestone's PoV record together with its
receipt. The old `ETT`, `CertificateNFT`, `EDMBurner` and `ParameterStore` are in
`packages/contracts/legacy/` and are neither compiled nor deployed.

How the pieces call each other:

```
 anyone ─ settle ──────────▶ TradeSettlement ──┐                       ┌──▶ PoVRegistry
 anyone ─ submitMeterWindow                    ├─ verify(claim, atts) ─▶ PoVGate
          submitCarbonClaim ▶ EnergyApplication┘   PASS + record id,    └──▶ OneClaimLedger
          bindSerial                               or FAIL + reason
 producer ─ mintCLE ────────▶ EnergyApplication ──▶ EnergyLedger (ETT), EnergyCertificate (CLE, GRO)

 TradeSettlement ──▶ FeeRouter (quote) ; ──▶ EDSD (mintLocked, release, reclaim)
 EDSD release ─ fee halves ─▶ treasury address ; BurnReserve ◀─ operator: open / close / cancel buyback

 anyone ─ exportRecord / exportStatus / exportAttestors ─▶ PoVExporter ─ L2 messenger ─ … 7 days … ─▶ PoVMirror (L1)
                                    (script/relay proves and finalises on L1; script/keeper sends revocations)

 holder ─ bridgeERC20To ─▶ L2StandardBridge (keeps the EDSD) ─ … 7 days … ─▶ L1StandardBridge ─ mint ─▶ L1EDSD (L1)
 holder ─ bridgeERC20To ─▶ L1StandardBridge (keeps the EDM)  ─ minutes ─▶ L2StandardBridge ─ mint ─▶ L2EDM (L2)
 BurnReserve ─ burn ─▶ L2EDM ;  anyone ─ reportBurned ─▶ L2EDM ─ L2 messenger ─ … 7 days … ─▶ L1EDMBurnLedger (L1)
```

The 7 days are those of a public network with standard values; on the local devnet the same
paths take minutes.

For shared fact types (the ones both applications use) the network admin registers the purposes
and approves the attestor keys; an application's own, local fact types need neither.

## Tests

Under `packages/contracts/test/`.

| Area | Files |
|---|---|
| PoV core | `pov/PoVRegistry.test.js`, `pov/PoVGate.test.js`, `pov/OneClaimLedger.test.js`, `pov/PoVGateGas.test.js` |
| USDvf and trade settlement | `settlement/EDSD.test.js`, `settlement/EDSDClosedLoop.test.js` (the closed loop, D-30), `settlement/TradeSettlement.test.js`, `settlement/SettleGas.test.js` (gas ceilings for `settle`) |
| Fees and burn | `economics/FeeRouter.test.js`, `economics/BurnReserve.test.js` |
| Energy | `energy/EnergyApplication.meter.test.js`, `energy/EnergyApplication.certificates.test.js`, `energy/EnergyLedger.test.js`, `energy/EnergyCertificate.test.js`, `energy/EnergyInvariants.test.js` (random sequences) |
| Export | `export/PoVExport.test.js`, `export/PoVGatedEscrowExample.test.js` (both against a mock messenger) |
| Attacks from the 30 Nov 2026 review, replayed against the new contracts, extended on 1 Dec | `invariants/SecurityRegression.test.js` |
| Regressions of the first internal review of 1 Dec 2026 (specification §17.1–17.3) | `pov/PoVCore.review.test.js`, `export/PoVExportReview.test.js`, `settlement/ReviewRegressions.test.js`, `economics/BurnReserveLimits.test.js`, `energy/EnergyApplication.hardening.test.js`; further regressions sit next to the entry points in the two `energy/EnergyApplication.*` files |
| Regressions of the second internal review (specification §17.4) | `review2/01-pov-active-period.test.js`, `02-burnreserve-period`, `03-energy-serial-hyphen`, `04-deploy-leftover-powers` (needs `script/`), `05-controller-revoked-locks`, `06-attempted-not-broken`, `07-mirror-superseded-valid`, `08-unproven-concerns` |
| Regressions of the third internal review (specification §17.5) | `review3/01-reclaimfor-zombie-order.test.js`, `02-serial-format`, `03-mirror-two-valid-one-block`, `04-order-supplier-system-contract`; attempted and not broken: `05-bridge-stateful-not-broken`, `06-burn-not-broken` |
| Bridge tokens (against a model of the standard bridge) | `bridge/L1EDSD.test.js`, `bridge/L2EDM.test.js`, `bridge/EDSDBridge.invariant.test.js` (random sequences), `bridge/Deploy.test.js` (the bridge deploy scripts and their rails); `deploy/Bridge.test.js` (the bridge leg of the main deployment) |
| Revocation keeper | `keeper/keeper.lib.test.js` (no chain), `keeper/keeper.chain.test.js` (real gate, exporter and mirror; a model of the L1 leg), `keeper/keeper.bridge.test.js` (burn reports, bridge alerts, superseded records) |
| Randomized stateful tests from that review | `settlement/Stateful.test.js`, `energy/EnergyStateful.test.js` |
| Relayer (pure parts, against fixtures captured on the devnet and on the op-contracts v9 rehearsal) | `relay/relay.test.js`, `relay/generations.test.js` |
| SDK against the contracts | `sdk/*.test.js` |
| Deployment and demo scripts | `deploy/Deploy.test.js`, `deploy/Demo.test.js`, `deploy/Bridge.test.js` (need `script/` in the container) |
| Operations drills: the runbooks' procedures on the contracts (being written when this file was written) | `ops/*.drill.test.js` (need `script/`) |

Shared helpers: `helpers/fixture.js`, `helpers/attestation.js` (`signAttestation` with the
consumer), and a `_fixture.js` per area.

`packages/contracts/review-poc/money/` still holds four proof-of-concept files of the first
round's money review. They demonstrate the flaws as they were and fail against the fixed
contracts by design; they are not part of the suite. `review-poc/core/` and `review-poc/round3/`
were empty when this file was written (the third round's proofs of concept are now the tests in
`test/review3/`).

The rehearsal has its own checks, which need no chain: `bash testnet/test/validate.sh` and
`bash testnet/chain-registration/check.sh` (from `edma-contracts/`).

The specification names, for every requirement, the test file and the test group that covers it.

## Deploy, demo and the off-chain tools

What follows is what the scripts and the READMEs of the tools said when read between 20:40 and
21:00 EET on 1 Dec 2026. **None of the commands in this section was run for this file.** The
header of each script, and the README of each tool, is the reference.

### Deployment

`script/Deploy.s.js` (logic in `script/lib/deploy.js`, the bridge leg in `script/lib/bridge.js`)
deploys and wires the whole set and reads the wiring back from the chain: the PoV core with a
guardian; `EDSD`, `FeeRouter` and `BurnReserve`; `TradeSettlement` as the trade application with
the `BILL_OF_LADING` fact type and four schemas (ON_BOARD, CUSTOMS, ARRIVAL_QA, DELIVERY); the
three energy contracts as a second PoV application with three schemas; and `PoVExporter`.
`PoVMirror` is deployed on L1 when `EDMA_L1_RPC_URL` and `EDMA_L1_MESSENGER` are both set. With
`L1_STANDARD_BRIDGE` as well, the bridge tokens are part of the same run: `L1EDMBurnLedger` and
`L2EDM` before `BurnReserve`, `L1EDSD` after `EDSD` (only with `EDSD_TRANSFERS=open`, below).
Without a bridge and without `EDM_ADDRESS` a mock EDM is deployed, on local chains only.

**USDvf is a closed loop at launch (decision D-30, 2 Dec 2026).** `EDSD_TRANSFERS=closed` (the
default) deploys the `EDSD` contract closed: only participants admitted by its admin can receive
USDvf, the sender is never checked, redemption stays open to every holder, and nothing can be
bridged to Ethereum (the `L2StandardBridge` can never be admitted). The deployer admits the
treasury and `BurnReserve` before any hand-over; suppliers and buyback desks are admitted later by
the admin Safe (`ops/runbooks/routine-participants.md`, `script/ops/run.sh participants`). No
`L1EDSD` is deployed while closed, and the `L1_EDSD_*` variables are refused; the address file
records `closedLoop` and `bridge.L1EDSD: null`. `EDSD_TRANSFERS=open` also calls the one-way
`openTransfers()` and deploys `L1EDSD`. Opening later: the admin calls `openTransfers()`, then
`script/bridge/deploy-l1-edsd.js` (which refuses while closed) deploys `L1EDSD`. Specification
§7.2 and E-12.

As network admin the script registers the purposes of every shared fact type before the schemas
that use them, sets the reserve's price bound, allows a list of registries and energy programmes,
and, on local chains only, admits the public demo attestors and approves them for their shared
fact types.

The first signer deploys and is the admin of everything while it wires. With `ADMIN_ADDRESS` it
then starts the hand-over of every admin power, which the new admin must accept, and renounces
every role it still holds. The script writes `addresses.json` and fails if a read-back check
fails. `L1EDSD` is deployed with the L1 deployer as its first admin, which grants `PAUSER_ROLE`
to the guardian and hands the admin role over in two steps to the L1 admin (this changed at
20:46–20:48 EET on 1 Dec 2026 and had not been run on a chain when read; specification §7.5,
O-30).

```bash
# on the local devnet (L2 RPC http://localhost:9545, chain 741; L1 http://localhost:8545, chain 900)
scripts/docker-hardhat.sh --devnet --out deployments/devnet -- run script/Deploy.s.js --network edma_devnet

# demo against that deployment; demo-log.json is written into the --out directory
scripts/docker-hardhat.sh --devnet --out deployments/devnet -- run script/demo.js --network edma_devnet
```

Options are environment variables, listed in the header of `script/Deploy.s.js`. On local chains
(741 and Hardhat's 31337) everything has a default.

**On any other chain the script refuses to deploy** when the admin delay is zero or unset; when
the admin address has no code (unless `ALLOW_EOA_ADMIN=1`); when the demo attestors would be
admitted; when neither `EDM_ADDRESS` nor the bridge leg is given; when no `BURN_MIN_EDM_PER_EDSD`
is given; when `OPERATOR_ADDRESS` or `REDEEMER_ADDRESS` is missing or is the deployer; and when
the L1 step is missing (unless `ALLOW_EXPORTER_WITHOUT_MIRROR=1`). The bridge leg has refusals of
its own (names and symbols, the L1 EDM address, the admin and guardian of `L1EDSD`). The script
checks that an admin has code, not that it is a Safe. One `GUARDIAN_ADDRESS` receives every pause
role on L2: a single key. `hardhat.config.js` has the networks `edma_testnet` (7410) and
`edma_mainnet` (7411), which take their RPC URL and deployer key from the environment; neither
public chain exists yet. The `deploy:sepolia` script of the root `package.json` targets Sepolia L1
with Hardhat on the host and is not the way to deploy the protocol.

`script/demo.js` (logic in `script/lib/demo.js`) runs one scenario against an existing
deployment and exits non-zero if a step behaves unexpectedly; `script/demo-export-max.js`
exports a record with 16 attestors; `test/deploy/Demo.test.js` runs the demo code on an
in-process network. On the devnet with the bridge tokens it deposits stand-in EDM through the
bridge and burns it with a buyback; with USDvf open (`EDSD_TRANSFERS=open`) it also withdraws USDvf
to `L1EDSD`, with USDvf closed (the default, D-30) it shows the bridge-out and a transfer to an
outsider refused instead (`deployments/devnet/demo-log.json`).

`devnet-reset.sh` in the parent directory (a copy is kept in `devnet/`) wipes the local devnet,
starts a new chain and deploys the contracts; read its header before running it. **It destroys
the local chain.**

### Tools (all under `packages/contracts/script/` unless noted)

| Tool | What it does | Start with |
|---|---|---|
| `relay/` | Proves and finalises an L2 → L1 message on Ethereum: PoV exports, USDvf bridge withdrawals and `L2EDM` burn reports. Works with the October 2024 OP Stack contracts (devnet) and op-contracts v9.0.0 (rehearsal), detected from the contracts. Stateless; can be run from a scheduler. | `script/relay/run.sh -- --status --all-pending` (read-only); its README |
| `keeper/` | The revocation keeper: finds revoked records that were exported, sends their status and drives it through L1; optionally reports `L2EDM` burns (`EDMA_KEEPER_REPORT_BURNS=1`) and alerts on the USDvf bridge. Needs no privileged role. Health and metrics endpoints, budget limits. | `script/keeper/run.sh -- --once`; its README |
| `bridge/` | Deploys `L1EDSD`, `L2EDM` and `L1EDMBurnLedger` stand-alone, with rails for public networks; `devnet-proof.sh` carries USDvf and a stand-in EDM across the devnet's real bridge. | its README, sections 3 and 4 |
| `testnet/` (repository root) | The rehearsed launch of the testnet chain: pinned images, intent template, steps `00`–`07`, a smoke test, gas report, prepared chain-registry entries. Runs entirely in Docker on a local stand-in L1; touches no public network. | `bash testnet/scripts/run-all.sh`; `testnet/README.md` |
| `export-abi.js` | ABI tables for the block explorer. | its header |

The `run.sh` commands are given from `packages/contracts`.

Things to check before relying on the devnet:

- `deployments/devnet/addresses.json` records the deployment of 13:02 UTC on 3 Dec 2026 at L2
  block 160, from commit `0b5d214` (contracts as of `5bc60e8`: the USDvf closed loop, D-30, and
  the integrator fixes, D-31) with the default
  `EDSD_TRANSFERS=closed`: `transfersOpen()` false, the treasury and BurnReserve admitted as
  participants (`closedLoop`), no `L1EDSD` (`bridge.L1EDSD` absent), the EDM bridge tokens
  (`bridge` section). Deployed and verified by `devnet/devnet-reset.sh --demo --relay` (278
  wiring checks), followed by the demo (40 transactions, 34 checks, among them a transfer to an
  outsider and the bridge-out refused), the 16-attestor export (5 checks) and the relay of eight
  messages to L1 (the exports and the L2EDM burn report; no USDvf withdrawal exists while
  closed). Read back on chain afterwards: `isParticipant(L2StandardBridge)` false,
  `admitParticipant(0x4200…0010)` from the admin reverts `ParticipantNotAllowed`, a transfer of
  free USDvf to a random address and a bridge-out simulation revert `RecipientNotParticipant`.
  A reset after a contract change makes it stale again.
- On the devnet a message reaches L1 in a minute or two, because its dispute game has no
  challenge clock and its delays are seconds. On a public network the same path takes 7 days with
  standard values.
- Attestations must be signed with the address of the consumer contract and dated not earlier
  than the attestor's admission and, for a shared fact type, its approval by the network.
  Signatures made before a redeployment are worthless after it.

## Operations

`ops/` was being written by another work stream when this file was written. As listed at 20:56
EET it holds `ops/monitoring/` (Prometheus with alert rules and rule tests, Alertmanager, a
blackbox probe, Grafana dashboards, an EDMA chain exporter with its tests, a Compose file),
`ops/rpc/` (nginx configuration and a test set-up for the public RPC) and `ops/runbooks/` (one
page per alert, emergency and routine procedures; its README is the entry point). The drills in
`packages/contracts/test/ops/` perform the procedures on the contracts in Hardhat. None of it was
read in detail or run for this file, and none of it has run against a public network.

## Devnet accounts are public

The devnet uses the well-known Hardhat test accounts (mnemonic `test test … junk`). Their private
keys are published, are written in `packages/contracts/hardhat.config.js` and in `.env.example`,
and are known to everyone.

- Never send real funds to these addresses and never use these keys on a public network.
- On the devnet the first account (`0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266`) deploys and is
  network admin, application owner and admin of every contract. The other roles and the demo
  attestors are further accounts of the same public mnemonic.
- A deployment made with these keys shows that the contracts work together. It shows nothing
  about who controls them.

## What is not built, and what to be careful about

The specification is the reference (§12 for the summary, §15.2 for what is open, §15.3 and §16
for the limits). In short:

- **Not built:** a marketplace or revenue split for certificates; export to networks other than
  Ethereum; attestor bonds, latency figures, automatic suspension; a timelock on parameters and
  role grants; a bridge page for users.
- **Built, proven only against mocks or on local chains:** the export to Ethereum and the keeper
  (no real withdrawal delay); `L1EDSD`, `L2EDM` and the burn ledger (the real bridges of the
  devnet and of the rehearsal chain, a stand-in L1 EDM); the EDM burn (no real EDM); the testnet
  launch (a stand-in L1, throw-away keys). The third review reached the bridge tokens through their
  invariants; none of its findings or tests concerns the keeper or the relayer.
- **Registry serial formats:** a registry's format must be set before its first serial; one left
  on the default free format treats two serials that differ only in where hyphens stand as one.
- **Seven days.** On a public network every L2 → Ethereum message takes 7 days with standard
  values. A record revoked on L2 reads VALID on Ethereum for that long after its revocation was
  exported; in the first phase a wrong state proposal is stopped only by the rollup's guardian.
- **The EDM burn on Ethereum is a published number.** A burn on L2 is real there; on Ethereum the
  token's `totalSupply()` does not fall, and `L1EDMBurnLedger` publishes the difference. Whether
  a variant that lowers the L1 supply is possible depends on facts about the L1 token that the
  owner has to supply (specification O-26).
- **Three bridge mistakes lose USDvf for good:** a wrong L1 token address when bridging out, and
  the EDSD contract or the zero address as recipient. The standard bridge does not check them.
- **Trust that remains:** attestors can attest a falsehood; for shared fact types the network
  admin decides which keys can attest, and must revoke, not un-suspend, a key that may be
  compromised; the trade operator's funding mints USDvf on its word; the buyback operator is
  trusted with the reserve's USDvf within a price bound and a period cap the admin sets by hand,
  and can shut the reserve for a period by opening and cancelling; an admin's role grants and
  parameter changes take effect at once; the energy operator is trusted with the device registry;
  an unbound CLE certificate's programme type is only declared by its producer; the supply of
  `L1EDSD` and the permanence of EDM burns rest on the rollup's L1 bridge proxy and its upgrade
  key.
- **Administration:** each admin is a single address; the contracts cannot tell whether it is a
  multisig, and none with real owners exists. One guardian key holds every pause on L2. Nobody
  operates the relayer or the keeper. No external audit has taken place. The legal review of
  USDvf has not taken place. The withdrawal delays of the testnet (7 days with standard values) are
  fixed at its bootstrap and are the owner's decision (specification O-31).

## Repository layout

```
edma-contracts/
├── README.md
├── .env.example                     devnet RPC URLs and the public test key
├── package.json                     npm workspace root; compile / test / deploy:devnet / demo:devnet call the Docker wrapper
├── deployments/devnet/              addresses.json, demo-log.json, relay output of the local devnet
├── devnet/                          devnet-reset.sh and the patches the local devnet needs
├── testnet/                         rehearsal of the public testnet's launch (README is the runbook)
├── ops/                             monitoring, public RPC configuration, runbooks (being written)
├── docs/
│   ├── EDMA_L2_Specification.md     requirements, status, decisions, trust assumptions
│   ├── EDMA_L2_Implementation_Plan.md
│   ├── EDMA_L2_Testnet_Migration_Plan.md
│   ├── *.docx                       the March 2026 source documents
│   └── design/                      explorer mock-up and design-system HTML
├── scripts/
│   └── docker-hardhat.sh            runs Hardhat in a container
└── packages/
    ├── contracts/
    │   ├── hardhat.config.js        Solidity 0.8.24, optimizer, viaIR; networks hardhat (741), edma_devnet (741), edma_l1 (900),
    │   │                            edma_testnet (7410), edma_mainnet (7411), sepolia
    │   ├── src/
    │   │   ├── libraries/           PoVTypes.sol
    │   │   ├── interfaces/          one interface per contract
    │   │   ├── pov/                 PoVRegistry, PoVGate, OneClaimLedger
    │   │   ├── settlement/          EDSD, TradeSettlement, PermanentAdmin
    │   │   ├── economics/           FeeRouter, BurnReserve
    │   │   ├── energy/              EnergyLedger, EnergyCertificate, EnergyApplication, EnergySerial
    │   │   ├── export/              PoVExporter, PoVMirror, examples/, interfaces/
    │   │   └── bridge/              L1EDSD, L2EDM, L1EDMBurnLedger, interfaces/
    │   │                            (each area has a test/ folder with its mocks)
    │   ├── test/                    see "Tests"
    │   ├── script/
    │   │   ├── Deploy.s.js          deploy and wire (command-line wrapper)
    │   │   ├── demo.js              end-to-end demo on a deployment (command-line wrapper)
    │   │   ├── demo-export-max.js   export of a record with 16 attestors
    │   │   ├── export-abi.js        ABI tables for the block explorer
    │   │   ├── relay/               L2 → L1 relayer (relay.js, lib.js, run.sh, README.md)
    │   │   ├── keeper/              revocation keeper (keeper.js, lib.js, transport-op.js, run.sh, README.md)
    │   │   ├── bridge/              deployment of the bridge tokens, devnet proof (README.md)
    │   │   └── lib/                 deploy, bridge and demo logic, shared constants, signing, evidence hashing
    │   ├── review-poc/              money/: proof-of-concept files of the first money review (fail by design);
    │   │                            not in the suite
    │   └── legacy/                  the replaced contracts, tests and scripts; not compiled
    ├── sdk/                         TypeScript SDK (see its README)
    ├── dashboard/                   a small Vite front end; not reviewed for this README
    └── chain-config/                deploy-config.json for the rollup
```

`packages/sdk` is at version 0.5.0 (its README, as read at about 20:45 EET): clients for every
contract including `L1EDSD`, `L2EDM` and the burn ledger, and the third review's additions. It
was not compiled or tested for this README.
`packages/contracts/test/sdk/Parity.test.js` is meant to pin the SDK's attestation digest,
subject and uniqueness-key formulas against the contracts.

`packages/contracts/script/demo.js.local` is a leftover demo script written for the pre-rewrite
contracts. It is not used and does not work with the current ones.

## Reference

| | |
|---|---|
| Chain ids | 741 local devnet L2 (local only), 900 devnet L1; 7410 public testnet (planned, on Sepolia); 7411 mainnet (planned) |
| Attestation signing domain | EIP-712, name `EDMA PoV`, version `1`, chain id, address of `PoVGate` |
| Signed attestation | `Attestation(bytes32 appId,bytes32 subject,bytes32 schemaId,bytes32 povHash,bytes32 factHash,bytes32 role,address consumer,uint64 issuedAt,uint64 expiresAt)`; `consumer` is the contract that calls `PoVGate.verify` |
| Record format | `PoVGate.RECORD_TYPEHASH`, `RECORD_VERSION` = 1; `recordHash` covers the chain id, the gate and the attestors |
| L2 messenger used by the exporter | OP Stack predeploy `0x4200000000000000000000000000000000000007` |
| Exporter gas floors (sized for Amsterdam, spec D-27) | record 2,200,000; status 250,000; attestors 200,000 + 335,000 per attestor (5,560,000 for 16); ceiling 10,000,000 |
| L2 → Ethereum delay on a public network | 7 days from proof to finalisation with op-contracts v9.0.0 and standard values (`testnet/README.md` §6.4); fixed when the rollup's L1 contracts are bootstrapped |
| L1 gas per relayed message on op-contracts v9.0.0 | record ≈ 0.84 M, attestor list ≈ 0.58–1.29 M, revocation ≈ 0.52–0.55 M, USDvf withdrawal ≈ 0.62 M, burn report ≈ 0.59 M (prove + finalize; `testnet/README.md` §8.1) |
| Standard bridge on L2 | OP Stack predeploy `0x4200000000000000000000000000000000000010` |
| `L2EDM.reportBurned` gas | at least 400,000 (`MIN_REPORT_GAS_LIMIT`, sized for Amsterdam) |
| USDvf / EDM bridge `minGasLimit` | to Ethereum 450,000 (sized for Amsterdam); to EDMA L2 200,000 |
| Admin hand-over delay | at most 30 days (`MAX_DEFAULT_ADMIN_DELAY`) |
| USDvf | "USD Verified", 6 decimals, on L2 (contract `EDSD`; closed loop at launch, D-30: participants only, no bridging) and, once opened, as `L1EDSD` ("USD Verified (bridged)", symbol USDvf) on Ethereum. `EDSD.totalSupply()` on L2 is the whole supply; `L1EDSD.totalSupply()` is the part of it held in the L2 bridge's escrow, not an addition |
| ETT | no decimals; 1 unit = 10 kWh; 100 units = 1 CLE |
| EDM burn cap | 400,000,000 EDM (`BurnReserve.BURN_CAP`) |
| EDM token on Ethereum L1 | `0xf6fb036ca17ceeb345fe39dfb132d1d80ab45029`. Read from its verified source and from the chain on 29 Dec 2026: 18 decimals, 500,000,000, no mint, not upgradeable, a public `burn` that emits `Burned`, an owner, a presale lock with vesting (`packages/contracts/script/bridge/README.md`, section 2). Not present on the devnet, where a stand-in is used; the public testnet uses a test copy on Sepolia (`src/bridge/test/SepoliaTestEDM.sol`). |
| Licence of the contracts | BUSL-1.1 (SPDX headers) |
| Pre-rewrite snapshot | git ref `refs/backup/pre-pov-core` (local ref, not pushed by a normal `git push`) |
| State before the first review's fixes | commit `d5a5534` on branch `pov-core` |
| State after the first review's fixes | commit `b2d58d7`; everything later is uncommitted as this file was written |
