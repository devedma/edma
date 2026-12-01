# EDMA L2 — protocol contracts

EDMA L2 is an OP Stack rollup built around one capability, Proof-of-Verification (PoV): a claim
about a real-world event becomes an on-chain record only if the attestors a schema requires
signed exactly that claim, and each fact can be used once. The PoV core is generic and knows
nothing about trade or energy. Applications sit on top of it. Two exist: trade settlement, which
releases escrowed EDSD to a supplier milestone by milestone, and the energy stream, which turns
attested meter readings into energy units and certificates.

This repository holds the contracts, their tests, the deploy and demo scripts, and a TypeScript
SDK.

**State of the code (1 Dec 2026).** Not audited. Not upgradeable. An internal adversarial review
was run on 1 Dec 2026 and its findings were fixed or accepted as documented limits
(specification §17); that review does not replace an external audit. Tested on an in-process
Hardhat network; the EDM burn has run only against mock tokens; the export to Ethereum has run
against a mock messenger and once on the local devnet, with the contracts as they were before the
review fixes. Every key on the local devnet is a public test key. Commit `d5a5534` on branch
`pov-core` is the state before the review fixes; the fixes and the adaptation of scripts, SDK and
explorer to them are uncommitted changes in the working tree. Do not put real value behind any of
it.

Chain ids: **741** is the local devnet and nothing else (the id belongs to another network in the
public registry); the public testnet will be **7410** and mainnet **7411**. Neither public network
exists yet.

## Where things are

| You want | Look at |
|---|---|
| What the protocol must do, and how the code compares, requirement by requirement | [`docs/EDMA_L2_Specification.md`](docs/EDMA_L2_Specification.md) (draft 0.6) |
| Who is trusted for what, and the known limits | the same document, §16; the internal review of 1 Dec 2026 and the limits it left, §17; open questions, §15.2 |
| What is done, in progress and remaining before the testnet and before mainnet | [`docs/EDMA_L2_Implementation_Plan.md`](docs/EDMA_L2_Implementation_Plan.md) |
| The plan for the public testnet on Sepolia; what the contracts need at deployment there (its §9) | [`docs/EDMA_L2_Testnet_Migration_Plan.md`](docs/EDMA_L2_Testnet_Migration_Plan.md) |
| Exact signatures and the rules of each contract | `packages/contracts/src/interfaces/*.sol` (the authoritative reference) |
| Tests | `packages/contracts/test/` (table below) |
| Deployment | `packages/contracts/script/Deploy.s.js`, `script/lib/deploy.js`; output in `deployments/` |
| Relaying an export from L2 to L1 | [`packages/contracts/script/relay/README.md`](packages/contracts/script/relay/README.md) |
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

# the full test suite: contracts, deployment and demo scripts, relayer, SDK
scripts/docker-hardhat.sh --only "src test script" -- test

# one file (name the file: from the repository root a glob is not expanded)
scripts/docker-hardhat.sh --only "src test script" -- test test/pov/PoVGate.test.js

# deploy the whole set on an in-process network: a dry run, nothing is deployed anywhere
scripts/docker-hardhat.sh -- run script/Deploy.s.js
```

`--only "src test script"` is also the default, so `scripts/docker-hardhat.sh -- test` runs the
same thing. With `--only "src test"` the `script/` directory is not copied and the tests that
import it (`test/deploy`, `test/relay`) cannot run.

Test run: full run pending at the time of writing. This file states no total; the implementation
plan carries the figure once the lead has run the final tree.

```
usage: scripts/docker-hardhat.sh [--only "<paths>"] [--devnet] [--out <host-dir>] [--env NAME=VALUE]... -- <hardhat arguments>
```

| Option | Meaning |
|---|---|
| `--only "<paths>"` | Paths relative to `packages/contracts` to copy into the container (default `src test script`). |
| `--devnet` | Join the devnet's Docker network and forward `127.0.0.1:9545` to the L2 node, so the `edma_devnet` network of `hardhat.config.js` works. Add `--network edma_devnet` to the Hardhat arguments yourself. |
| `--out <host-dir>` | Mount a host directory writable at `/out` and set `EDMA_OUT_DIR=/out`. The container's copy of the sources is read-only, so this is the only way a script can leave a file behind. |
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
| `pov/PoVRegistry.sol` | L2 | Applications, each with its own schemas, attestors (organisation, roles, status, active period, pass / fail / reversal counters) and consumers. Network admin functions: shared fact types, which applications may use them, which purposes exist for them and which attestor keys may attest them; network-wide suspension of an attestor; the guardian. Schemas cannot be changed once created. Network admin and application owners change in two steps. |
| `pov/PoVGate.sol` | L2 | Verifies a claim against its schema and attestations for a registered consumer, returns the verdict in the same call, stores a record on PASS, emits an event on FAIL. An attestation is signed for one consumer contract. A failing attestation is counted against its signer once. Revocation of records. Emergency stop: the guardian or the network admin pauses, only the network admin unpauses. |
| `pov/OneClaimLedger.sol` | L2 | One entry per uniqueness key; written only by the gate; a key is never released. |
| **Trade settlement** | | |
| `settlement/EDSD.sol` | L2 | "EDMA Settlement Dollar", an ERC-20 with 6 decimals. Minted only as a locked balance in the holder's wallet; locked tokens cannot move; a lock is released (minus fees) or reclaimed (burned) only by the controller that minted it; a fee recipient cannot be the lock's holder. Free EDSD transfers like any ERC-20. Redemption: request, escrow, then settle (burn) or reject (return). One default admin with delayed two-step transfer that cannot be renounced; a pause that leaves reclaim and reject available. |
| `settlement/TradeSettlement.sol` | L2 | Purchase orders with a fixed milestone schedule, full funding in one step, fee terms fixed at funding, one-transaction settlement through the gate, freeze, cancel. Receipts are rebuilt from stored state by `getReceipt`. Same admin model; a pause that leaves freeze and cancel available. |
| `settlement/PermanentAdmin.sol` | L2 | Shared base: a default admin that can change hands (two steps, with a delay) but cannot be renounced. Used by `EDSD`, `TradeSettlement`, `FeeRouter` and `BurnReserve`. |
| `economics/FeeRouter.sol` | L2 | Fee calculation only: 0.50% of the tranche by default, per-tranche caps, 1.50% cumulative cap on the order total by default (a cap is always present, at most 10%), corridor overrides, rates never above 10%, split in two halves. Holds no funds. Same admin model. A change reaches only orders funded after it. |
| `economics/BurnReserve.sol` | L2 | Receives the burn half of every fee in EDSD. An operator takes EDSD out in recorded buybacks, buys EDM off-chain and returns with EDM, which the contract burns or, for a bridged token that a holder cannot burn, moves to a sink nobody controls (decided for now; a native EDM bridge with a real burn is to be built before mainnet). Limits: a price bound the admin must set before any buyback, a rolling period cap, amount per buyback, eight open at once, a deadline, a pause. Stops at 400M EDM. Also defines `EdmSink`. |
| **Energy** | | |
| `energy/EnergyLedger.sol` | L2 | ETT: non-transferable energy units, 1 per 10 kWh. Not an ERC token. Minted and consumed only by the energy application. |
| `energy/EnergyCertificate.sol` | L2 | ERC-721 certificates: CLE (1 MWh = 100 ETT) and GRO (carbon; one certificate per registry serial, carrying whole tonnes). One registry serial per certificate across both families, in one canonical spelling. Permanent retirement. |
| `energy/EnergySerial.sol` | L2 | Library: the canonical form of a registry serial (`0-9`, `A-Z`, `-`). |
| `energy/EnergyApplication.sol` | L2 | The PoV consumer of the energy stream: device registry with validity intervals, final retirement and hand-over; meter windows verified through the gate; `mintCLE`; registry-serial binding through the gate; carbon claims; admin allow-lists of registries and energy programmes. Same admin model; a pause. |
| **Export** | | |
| `export/PoVExporter.sol` | L2 | Anyone can send a record, its status or its attestor list to Ethereum through the rollup's own messenger. `isStatusStale` tells which revocations have not been sent. No owner after the mirror address is set. |
| `export/PoVMirror.sol` | L1 | A copy of every exported record with its latest known status, readable by L1 contracts. No owner. Its answers do not depend on the order of delivery. Lags the L2 by the withdrawal delay, also for revocations, and receives nothing while the rollup's L1 messenger is paused. |
| `export/examples/PoVGatedEscrowExample.sol` | L1 | Example of an L1 consumer of the mirror. Not for production. |
| **Shared** | | |
| `interfaces/*.sol`, `libraries/PoVTypes.sol`, `export/interfaces/ICrossDomainMessenger.sol` | | Interfaces and shared types. |
| `*/test/*.sol` | | Mocks used only by the tests (a test consumer, mock EDM tokens, a mock cross-domain messenger and others). Never deploy them on a public network. |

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

 anyone ─ exportRecord / exportStatus / exportAttestors ─▶ PoVExporter ─ L2 messenger ─ … days … ─▶ PoVMirror (L1)
                                                          (script/relay proves and finalises on L1)
```

For shared fact types (the ones both applications use) the network admin registers the purposes
and approves the attestor keys; an application's own, local fact types need neither.

## Tests

Under `packages/contracts/test/`.

| Area | Files |
|---|---|
| PoV core | `pov/PoVRegistry.test.js`, `pov/PoVGate.test.js`, `pov/OneClaimLedger.test.js`, `pov/PoVGateGas.test.js` |
| EDSD and trade settlement | `settlement/EDSD.test.js`, `settlement/TradeSettlement.test.js`, `settlement/SettleGas.test.js` (gas ceilings for `settle`) |
| Fees and burn | `economics/FeeRouter.test.js`, `economics/BurnReserve.test.js` |
| Energy | `energy/EnergyApplication.meter.test.js`, `energy/EnergyApplication.certificates.test.js`, `energy/EnergyLedger.test.js`, `energy/EnergyCertificate.test.js`, `energy/EnergyInvariants.test.js` (random sequences) |
| Export | `export/PoVExport.test.js`, `export/PoVGatedEscrowExample.test.js` (both against a mock messenger) |
| Attacks from the 30 Nov 2026 review, replayed against the new contracts, extended on 1 Dec | `invariants/SecurityRegression.test.js` |
| Regressions of the internal review of 1 Dec 2026 (specification §17) | `pov/PoVCore.review.test.js`, `export/PoVExportReview.test.js`, `settlement/ReviewRegressions.test.js`, `economics/BurnReserveLimits.test.js`, `energy/EnergyApplication.hardening.test.js`; further regressions sit next to the entry points in the two `energy/EnergyApplication.*` files |
| Randomized stateful tests from that review | `settlement/Stateful.test.js`, `energy/EnergyStateful.test.js` |
| Relayer (pure parts, against a fixture captured on the devnet) | `relay/relay.test.js` |
| SDK against the contracts | `sdk/*.test.js` (being adapted to the changed contracts when this was written) |
| Deployment and demo scripts | `deploy/Deploy.test.js`, `deploy/Demo.test.js` (need `script/` in the container; being adapted when this was written) |

Shared helpers: `helpers/fixture.js`, `helpers/attestation.js` (`signAttestation` with the
consumer), and a `_fixture.js` per area.

`packages/contracts/review-poc/money/` still holds four proof-of-concept files of the money
review. They demonstrate the flaws as they were and fail against the fixed contracts by design;
they are not part of the suite.

The specification names, for every requirement, the test file and the test group that covers it.

## Deploy and run the demo

The scripts were being adapted to the changed contracts while this file was written. What
follows is what they said when read at about 14:05 EET on 1 Dec 2026. **None of the commands in
this section was run for this file.** The headers of `script/Deploy.s.js` and `script/demo.js`
are the reference.

`script/Deploy.s.js` (logic in `script/lib/deploy.js`) deploys and wires the whole set and reads
the wiring back from the chain: the PoV core with a guardian; `EDSD`, `FeeRouter` and
`BurnReserve` (with a mock EDM token unless `EDM_ADDRESS` is given); `TradeSettlement` as the
trade application with the `BILL_OF_LADING` fact type and four schemas (ON_BOARD, CUSTOMS,
ARRIVAL_QA, DELIVERY), with the `BurnReserve` contract as its burn reserve; the three energy
contracts as a second PoV application with three schemas; and `PoVExporter`. `PoVMirror` is
deployed on L1 only when `EDMA_L1_RPC_URL` and `EDMA_L1_MESSENGER` are both set; otherwise the
exporter's mirror stays unset and exports revert.

Since the review the script also does what the contracts now require: as network admin it
registers the purposes of every shared fact type before the schemas that use them; it sets the
reserve's price bound (`BURN_MIN_EDM_PER_EDSD`) and passes the period cap and length to the
reserve's constructor; it allows a list of registries and of energy programmes on the energy
application; and, on local chains only, it admits the public demo attestors and approves them for
their shared fact types.

The first signer deploys and is the admin of everything while it wires. With `ADMIN_ADDRESS` it
then starts the hand-over of every admin power; the new admin must accept each one. The script
writes `addresses.json` and fails if a read-back check fails.

```bash
# on the local devnet (L2 RPC http://localhost:9545, chain 741; L1 http://localhost:8545, chain 900)
scripts/docker-hardhat.sh --devnet --out deployments/devnet -- run script/Deploy.s.js --network edma_devnet

# demo against that deployment; demo-log.json is written into the --out directory
scripts/docker-hardhat.sh --devnet --out deployments/devnet -- run script/demo.js --network edma_devnet

# relay the exports of the demo to the devnet L1 (from packages/contracts; see script/relay/README.md)
script/relay/run.sh -- --all-pending
```

Options are environment variables, listed in the header of `script/Deploy.s.js` (admin, admin
delay, treasury, guardian, operator, application owner, EDM address, the four limits and the
price bound of the reserve, the registry and programme lists, the L1 leg). On local chains (741
and Hardhat's 31337) everything has a default: the deployer stays admin, the delay is 0, a mock
EDM is deployed and the demo attestors are admitted.

**On any other chain the script refuses to deploy** when the admin delay is zero or unset; when
the admin address has no code (unless `ALLOW_EOA_ADMIN=1`); when the demo attestors would be
admitted; when no `EDM_ADDRESS` is given; and when no `BURN_MIN_EDM_PER_EDSD` is given. It
checks that the admin has code, not that it is a Safe. `hardhat.config.js` has the networks
`edma_testnet` (7410) and `edma_mainnet` (7411), which take their RPC URL and deployer key from
the environment; neither chain exists yet. The `deploy:sepolia` script of the root
`package.json` targets Sepolia L1 with Hardhat on the host and is not the way to deploy the
protocol.

`script/demo.js` (logic in `script/lib/demo.js`) runs one scenario against an existing
deployment: a $100,000 trade order with four milestones (20 / 20 / 30 / 30), funded and settled
one transaction per milestone; claims that must be rejected and move nothing (among them a
signature made for another consumer and an attestor the network has not approved); a fee change
that leaves the funded order's terms untouched; a device, a meter window verified through PoV,
ETT, one CLE and a serial binding; a buyback from the burn reserve covered by burning (mock) EDM,
with a buyback beyond the period cap and a close below the price bound reverting; and, only when
the exporter has a mirror, the export of records, their attestors and one revocation. It exits
non-zero if a step behaves unexpectedly. `script/demo-export-max.js` exports a record with 16
attestors. `test/deploy/Demo.test.js` runs the demo code on an in-process network.

`devnet-reset.sh` in the parent directory wipes the local devnet, starts a new chain and deploys
the contracts (`bash devnet-reset.sh [--no-contracts] [--no-explorer] [--demo]`); read its header
before running it. It was last changed at 12:15 EET, before the review fixes; whether it works
with the adapted deploy script had not been checked when this file was written.

Three things to check before relying on the devnet:

- `deployments/devnet/addresses.json` in the working tree records a deployment made at 10:32 UTC
  on 1 Dec 2026: twelve contracts of the current set, **as they were before the review fixes**
  (its configuration has no period cap and no price bound). It is valid for the fixed contracts
  only after a new deployment.
- One record and its attestor list have been carried from the devnet L2 to `PoVMirror` on the
  devnet L1 by `script/relay` (59 seconds; the devnet's dispute game has no challenge clock).
  That was with the pre-fix contracts. No revocation has been carried, and nothing has run on a
  public network, where the same path takes days.
- Attestations must be signed with the address of the consumer contract and dated not earlier
  than the attestor's admission. Signatures made before a redeployment are worthless after it.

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

The specification is the reference (§12 for the summary, §15.3 and §16 for the limits). In short:

- **Not built:** an EDSD bridge to Ethereum; a native EDM bridge with a real burn (decided:
  before mainnet); a marketplace or revenue split for certificates; export to networks other
  than Ethereum; attestor bonds, latency figures, automatic suspension; a timelock on parameters
  and role grants; a keeper that sends revocations to Ethereum.
- **Built, proven only against mocks or on the local devnet:** the EDM burn (no real EDM); the
  export to Ethereum (one delivery on the devnet, no real withdrawal delay, no revocation).
- **Trust that remains:** attestors can attest a falsehood; for shared fact types the network
  admin decides which keys can attest; the trade operator's funding mints EDSD on its word; the
  buyback operator is trusted with the reserve's EDSD within a price bound and a period cap the
  admin sets by hand; an admin's role grants and parameter changes take effect at once; the
  energy operator is trusted with the device registry; an unbound CLE certificate's programme
  type is only declared by its producer; a revocation reaches Ethereum only when somebody exports
  and relays it, days later, and not at all while the rollup's L1 messenger is paused.
- **Administration:** each admin is a single address; the contracts cannot tell whether it is a
  multisig, and none exists. No external audit has taken place. The legal review of EDSD has not
  taken place.

## Repository layout

```
edma-contracts/
├── README.md
├── .env.example                     devnet RPC URLs and the public test key
├── package.json                     npm workspace root; compile / test / deploy:devnet / demo:devnet call the Docker wrapper
├── deployments/devnet/              addresses.json, demo-log.json of the local devnet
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
    │   │   └── export/              PoVExporter, PoVMirror, examples/, interfaces/
    │   │                            (each area has a test/ folder with its mocks)
    │   ├── test/                    see "Tests"
    │   ├── script/
    │   │   ├── Deploy.s.js          deploy and wire (command-line wrapper)
    │   │   ├── demo.js              end-to-end demo on a deployment (command-line wrapper)
    │   │   ├── demo-export-max.js   export of a record with 16 attestors
    │   │   ├── export-abi.js        ABI tables for the block explorer
    │   │   ├── relay/               L2 → L1 relayer for exports (relay.js, lib.js, run.sh, README.md)
    │   │   └── lib/                 deploy and demo logic, shared constants, signing, evidence hashing
    │   ├── review-poc/money/        proof-of-concept files of the money review; fail by design, not in the suite
    │   └── legacy/                  the replaced contracts, tests and scripts; not compiled
    ├── sdk/                         TypeScript SDK (see its README)
    ├── dashboard/                   a small Vite front end; not reviewed for this README
    └── chain-config/                deploy-config.json for the rollup
```

`packages/sdk` was being adapted to the changed contracts (new ABIs, the attestation digest with
the consumer) when this file was written. It was not compiled or tested for this README.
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
| Exporter gas floors | record 450,000; status 100,000; attestors 1,200,000; ceiling 2,000,000 |
| EDSD | 6 decimals |
| ETT | no decimals; 1 unit = 10 kWh; 100 units = 1 CLE |
| EDM burn cap | 400,000,000 EDM (`BurnReserve.BURN_CAP`) |
| EDM token on Ethereum L1 | `0xf6fb036ca17ceeb345fe39dfb132d1d80ab45029`, as given in an earlier README; not checked on-chain for this file. Not present on the devnet. |
| Licence of the contracts | BUSL-1.1 (SPDX headers) |
| Pre-rewrite snapshot | git ref `refs/backup/pre-pov-core` (local ref, not pushed by a normal `git push`) |
| State before the review fixes | commit `d5a5534` on branch `pov-core` |
