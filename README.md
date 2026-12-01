# EDMA L2 — protocol contracts

EDMA L2 is an OP Stack rollup built around one capability, Proof-of-Verification (PoV): a claim
about a real-world event becomes an on-chain record only if the attestors a schema requires
signed exactly that claim, and each fact can be used once. The PoV core is generic and knows
nothing about trade or energy. Applications sit on top of it. Two exist: trade settlement, which
releases escrowed EDSD to a supplier milestone by milestone, and the energy stream, which turns
attested meter readings into energy units and certificates.

This repository holds the contracts, their tests, the deploy and demo scripts, and a TypeScript
SDK.

**State of the code (1 Dec 2026).** Not audited. Not upgradeable. Tested on an in-process Hardhat
network only; the export to Ethereum and the EDM burn have run only against mocks. Every key on
the local devnet is a public test key. None of the work on branch `pov-core` is committed yet: it
is in the working tree. Do not put real value behind any of it.

Chain ids: **741** is the local devnet and nothing else (the id belongs to another network in the
public registry); the public testnet will be **7410** and mainnet **7411**. Neither public network
exists yet.

## Where things are

| You want | Look at |
|---|---|
| What the protocol must do, and how the code compares, requirement by requirement | [`docs/EDMA_L2_Specification.md`](docs/EDMA_L2_Specification.md) (draft 0.5) |
| Who is trusted for what, and the known limits | the same document, §16; departures from decisions, §15.3 |
| What is done, in progress and remaining | [`docs/EDMA_L2_Implementation_Plan.md`](docs/EDMA_L2_Implementation_Plan.md) |
| The plan for the public testnet on Sepolia | [`docs/EDMA_L2_Testnet_Migration_Plan.md`](docs/EDMA_L2_Testnet_Migration_Plan.md) |
| Exact signatures and the rules of each contract | `packages/contracts/src/interfaces/*.sol` (the authoritative reference) |
| Tests | `packages/contracts/test/` (table below) |
| Deployment | `packages/contracts/script/Deploy.s.js`, `script/lib/deploy.js`; output in `deployments/` |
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

# the contract test suite (about two minutes)
scripts/docker-hardhat.sh --only "src test" -- test

# the same plus the deployment tests, which need script/ in the container
scripts/docker-hardhat.sh -- test

# one file
scripts/docker-hardhat.sh -- test test/pov/PoVGate.test.js

# deploy the whole set on an in-process network: a dry run, nothing is deployed anywhere
scripts/docker-hardhat.sh -- run script/Deploy.s.js
```

Last verified full run: 829 passing (at last run, 1 Dec 2026, with `--only "src test"`). That
figure predates the deployment tests in `test/deploy/`, which are skipped when `script/` is not
copied.

```
usage: scripts/docker-hardhat.sh [--only "<paths>"] [--devnet] [--out <host-dir>] [--env NAME=VALUE]... -- <hardhat arguments>
```

| Option | Meaning |
|---|---|
| `--only "<paths>"` | Paths relative to `packages/contracts` to copy into the container (default `src test script`). |
| `--devnet` | Join the devnet's Docker network and forward `127.0.0.1:9545` to the L2 node, so the `edma_devnet` network of `hardhat.config.js` works. Add `--network edma_devnet` to the Hardhat arguments yourself. |
| `--out <host-dir>` | Mount a host directory writable at `/out` and set `EDMA_OUT_DIR=/out`. The container's copy of the sources is read-only, so this is the only way a script can leave a file behind. |
| `--env NAME=VALUE` | Set an environment variable for Hardhat (repeatable). Only `TREASURY_ADDRESS`, `BURN_RESERVE_ADDRESS` and `REPORT_GAS` are passed through from the caller's environment without it. |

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
| `pov/PoVRegistry.sol` | L2 | Applications, each with its own schemas, attestors (organisation, roles, status, pass / fail / reversal counters) and consumers. Network admin functions: shared fact types and which applications may use them, network-wide suspension of an attestor, the guardian. Schemas cannot be changed once created. Network admin and application owners change in two steps. |
| `pov/PoVGate.sol` | L2 | Verifies a claim against its schema and attestations for a registered consumer, returns the verdict in the same call, stores a record on PASS, emits an event on FAIL. Revocation of records. Emergency stop: the guardian or the network admin pauses, only the network admin unpauses. |
| `pov/OneClaimLedger.sol` | L2 | One entry per uniqueness key; written only by the gate; a key is never released. |
| **Trade settlement** | | |
| `settlement/EDSD.sol` | L2 | "EDMA Settlement Dollar", an ERC-20 with 6 decimals. Minted only as a locked balance in the holder's wallet; locked tokens cannot move; a lock is released (minus fees) or reclaimed (burned) by the controller. Free EDSD transfers like any ERC-20. Redemption: request, escrow, then settle (burn) or reject (return). One default admin with delayed two-step transfer; a pause that leaves reclaim and reject available. |
| `settlement/TradeSettlement.sol` | L2 | Purchase orders with a fixed milestone schedule, full funding in one step, one-transaction settlement through the gate, freeze, cancel. Receipts are rebuilt from stored state by `getReceipt`. Same admin model; a pause that leaves freeze and cancel available. |
| `economics/FeeRouter.sol` | L2 | Fee calculation only: 0.50% of the tranche by default, per-tranche caps, 1.50% cumulative cap on the order total by default, corridor overrides, rates never above 10%, split in two halves. Holds no funds. |
| `economics/BurnReserve.sol` | L2 | Receives the burn half of every fee in EDSD. An operator takes EDSD out in recorded buybacks, buys EDM off-chain and returns with EDM, which the contract destroys (or, for a bridged token that a holder cannot burn, moves to a sink nobody controls). Limits: amount per buyback, eight open at once, a deadline, a pause. Stops at 400M EDM. Also defines `EdmSink`. |
| **Energy** | | |
| `energy/EnergyLedger.sol` | L2 | ETT: non-transferable energy units, 1 per 10 kWh. Not an ERC token. Minted and consumed only by the energy application. |
| `energy/EnergyCertificate.sol` | L2 | ERC-721 certificates: CLE (1 MWh = 100 ETT) and GRO (carbon, whole tonnes). One registry serial per certificate across both families. Permanent retirement. |
| `energy/EnergyApplication.sol` | L2 | The PoV consumer of the energy stream: device registry, meter windows verified through the gate, `mintCLE`, registry-serial binding through the gate, carbon claims. Same admin model; a pause. |
| **Export** | | |
| `export/PoVExporter.sol` | L2 | Anyone can send a record, its status or its attestor list to Ethereum through the rollup's own messenger. No owner after the mirror address is set. |
| `export/PoVMirror.sol` | L1 | A copy of every exported record with its latest known status, readable by L1 contracts. No owner. Lags the L2 by the withdrawal delay, also for revocations. |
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
```

## Tests

Under `packages/contracts/test/`.

| Area | Files |
|---|---|
| PoV core | `pov/PoVRegistry.test.js`, `pov/PoVGate.test.js`, `pov/OneClaimLedger.test.js` |
| EDSD and trade settlement | `settlement/EDSD.test.js`, `settlement/TradeSettlement.test.js`, `settlement/SettleGas.test.js` (gas ceilings for `settle`) |
| Fees and burn | `economics/FeeRouter.test.js`, `economics/BurnReserve.test.js` |
| Energy | `energy/EnergyApplication.meter.test.js`, `energy/EnergyApplication.certificates.test.js`, `energy/EnergyLedger.test.js`, `energy/EnergyCertificate.test.js`, `energy/EnergyInvariants.test.js` (random sequences) |
| Export | `export/PoVExport.test.js`, `export/PoVGatedEscrowExample.test.js` (both against a mock messenger) |
| Attacks from the 30 Nov 2026 review, replayed against the new contracts | `invariants/SecurityRegression.test.js` |
| SDK formulas against the contracts | `sdk/Parity.test.js` |
| Deployment and demo scripts | `deploy/Deploy.test.js`, `deploy/Demo.test.js` (need `script/` in the container; added during the integration wave and not included in the 829 figure) |

The specification names, for every requirement, the test file and the test group that covers it.

## Deploy and run the demo

The scripts were being reworked while this file was written (1 Dec 2026, about 12:20 EET). What
follows is what they said when read at that time. **None of the commands in this section was run
for this file.** (Of the quick-start commands, only `compile` was run for this file; it compiled
72 Solidity files.)

`script/Deploy.s.js` (logic in `script/lib/deploy.js`) deploys and wires the whole current set
and reads the wiring back from the chain: the PoV core with a guardian; `EDSD`, `FeeRouter` and
`BurnReserve` (with a mock EDM token unless `EDM_ADDRESS` is given; the script refuses the mock on
chain 7411); `TradeSettlement` as the trade application with the `BILL_OF_LADING` fact type and
four schemas (ON_BOARD, CUSTOMS, ARRIVAL_QA, DELIVERY), with the `BurnReserve` contract as its
burn reserve; the three energy contracts as a second PoV application with three schemas; and
`PoVExporter`. `PoVMirror` is deployed on L1 only when `EDMA_L1_RPC_URL` and `EDMA_L1_MESSENGER`
are both set; otherwise the exporter's mirror stays unset and exports revert. The first signer
deploys and becomes the admin of every contract. The script writes `addresses.json` and fails if
any read-back check fails.

```bash
# on the local devnet (L2 RPC http://localhost:9545, chain 741; L1 http://localhost:8545, chain 900)
scripts/docker-hardhat.sh --devnet --out deployments/devnet -- run script/Deploy.s.js --network edma_devnet

# demo against that deployment; demo-log.json is written into the --out directory
scripts/docker-hardhat.sh --devnet --out deployments/devnet -- run script/demo.js --network edma_devnet
```

Options are environment variables, listed in the header of `script/Deploy.s.js` (treasury,
guardian, operator, application owner, admin delay, EDM address, buyback bounds, the L1 leg).
Pass them with `--env NAME=VALUE`. By default the admin delay is 0 and, on local chains only (741 and
Hardhat's 31337), the script admits demo attestors whose keys are public.

`script/demo.js` (logic in `script/lib/demo.js`, rewritten at 12:11 EET) runs one scenario
against an existing deployment: a $100,000 trade order with four milestones (20 / 20 / 30 / 30),
funded and settled one transaction per milestone; three claims that must be rejected and move
nothing; a device, a meter window verified through PoV, ETT and one CLE; a buyback from the burn
reserve covered by burning (mock) EDM; and, only when the exporter has a mirror, the export of
one record and its attestors. It exits non-zero if a step behaves unexpectedly.
`test/deploy/Demo.test.js` runs the same code on an in-process network.

`devnet-reset.sh` in the parent directory wipes the local devnet, starts a new chain and deploys
the contracts (`bash devnet-reset.sh [--no-contracts] [--no-explorer] [--demo]`); read its header
before running it. Whether it works with the new deploy script had not been checked when this
file was written.

Two things to check before relying on the devnet:

- `deployments/devnet/addresses.json` in the working tree listed, at 12:10 EET on 1 Dec 2026, a
  deployment made at 10:38 with the earlier contract set (nine contracts, among them the retired
  `ETT`, `CertificateNFT` and `ParameterStore`; no `BurnReserve`, energy or export contracts). It
  is valid only after a deployment with the current script.
- No record has been carried from the devnet L2 to the devnet L1 through `PoVExporter` and
  `PoVMirror`. No script in this repository proves and finalises the L2 → L1 message.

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

- **Not built:** an EDSD bridge to Ethereum; a marketplace or revenue split for certificates;
  export to networks other than Ethereum; attestor bonds, latency figures, automatic suspension;
  a timelock on parameters; a relayer for the export.
- **Built, tested only against mocks:** the export to Ethereum (no real messenger, no real
  withdrawal delay) and the EDM burn (no real EDM).
- **Trust that remains:** attestors can attest a falsehood; the trade operator's funding mints
  EDSD on its word; the buyback operator is trusted with the reserve's EDSD within limits and no
  price is checked; attestor fail counters can be inflated by anyone; a CLE certificate's
  programme type is declared by the producer and checked by nobody; a revocation reaches Ethereum
  only when somebody exports it, days later.
- **Administration:** each admin is a single address; no multisig exists. No external audit has
  taken place. The legal review of EDSD has not taken place.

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
    │   ├── hardhat.config.js        Solidity 0.8.24, optimizer, viaIR; networks hardhat (741), edma_devnet (741), edma_l1 (900), sepolia
    │   ├── src/
    │   │   ├── libraries/           PoVTypes.sol
    │   │   ├── interfaces/          one interface per contract
    │   │   ├── pov/                 PoVRegistry, PoVGate, OneClaimLedger
    │   │   ├── settlement/          EDSD, TradeSettlement
    │   │   ├── economics/           FeeRouter, BurnReserve
    │   │   ├── energy/              EnergyLedger, EnergyCertificate, EnergyApplication
    │   │   └── export/              PoVExporter, PoVMirror, examples/, interfaces/
    │   │                            (each area has a test/ folder with its mocks)
    │   ├── test/                    see "Tests"
    │   ├── script/
    │   │   ├── Deploy.s.js          deploy and wire (command-line wrapper)
    │   │   ├── demo.js              end-to-end demo on a deployment (command-line wrapper)
    │   │   ├── export-abi.js        ABI tables for the block explorer
    │   │   └── lib/                 deploy and demo logic, shared constants, signing, evidence hashing
    │   └── legacy/                  the replaced contracts, tests and scripts; not compiled
    ├── sdk/                         TypeScript SDK (see its README)
    ├── dashboard/                   a small Vite front end; not reviewed for this README
    └── chain-config/                deploy-config.json for the rollup
```

`packages/sdk` was being extended during the same integration wave (its `src/` gained modules
for the registry, gate, energy, burn and export contracts). It was not compiled or tested for
this README, and `packages/sdk/README.md` describes the trade flow only.
`packages/contracts/test/sdk/Parity.test.js` pins the SDK's attestation digest, subject and
uniqueness-key formulas against the contracts.

`packages/contracts/script/demo.js.local` is a leftover demo script written for the pre-rewrite
contracts. It is not used and does not work with the current ones.

## Reference

| | |
|---|---|
| Chain ids | 741 local devnet L2 (local only), 900 devnet L1; 7410 public testnet (planned, on Sepolia); 7411 mainnet (planned) |
| Attestation signing domain | EIP-712, name `EDMA PoV`, version `1`, chain id, address of `PoVGate` |
| Record format | `PoVGate.RECORD_TYPEHASH`, `RECORD_VERSION` = 1; `recordHash` covers the chain id, the gate and the attestors |
| L2 messenger used by the exporter | OP Stack predeploy `0x4200000000000000000000000000000000000007` |
| EDSD | 6 decimals |
| ETT | no decimals; 1 unit = 10 kWh; 100 units = 1 CLE |
| EDM burn cap | 400,000,000 EDM (`BurnReserve.BURN_CAP`) |
| EDM token on Ethereum L1 | `0xf6fb036ca17ceeb345fe39dfb132d1d80ab45029`, as given in an earlier README; not checked on-chain for this file. Not present on the devnet. |
| Licence of the contracts | BUSL-1.1 (SPDX headers) |
| Pre-rewrite snapshot | git ref `refs/backup/pre-pov-core` (local ref, not pushed by a normal `git push`) |
