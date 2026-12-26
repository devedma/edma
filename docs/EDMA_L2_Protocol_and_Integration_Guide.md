# EDMA L2 — Protocol and Integration Guide

How EDMA L2 works, what each contract does, and how other companies can use it and integrate it into their own processes.

**Version:** 8 December 2026 · contracts at branch `pov-core` with the USDvf redemption fee (D-37) and the market orders of `TradeSettlement` (D-32 to D-36, D-38 to D-43) · SDK 0.8.0 · specification draft 0.16

**Status in one paragraph.** EDMA L2 is built and tested locally: 1,910 contract tests pass and the code has been through three internal review rounds. A local development network runs it, and a full launch rehearsal passes on a local Ethereum with Sepolia's current rules. There is no public testnet or mainnet yet, no external audit, and the SDK is not published to a package registry. Nothing in this guide is a commitment to dates, prices or service levels.

**How to read it.** Part A (sections 1–7) explains the system: concepts, architecture, every contract, the verification step, end-to-end flows and the security model. Part B (sections 8–17) is for integrators: who integrates and how, onboarding, step-by-step guides per role with code, data access, environments and an FAQ. Every code example in Part B is a file in the repository that the test suite runs; the suite also checks that the text here is identical to those files.

---

## 1. What EDMA L2 is

### 1.1 The problem

Many commercial processes release money or issue a certificate when something has happened in the physical world: goods were loaded on board, a shipment cleared customs, a meter recorded a quantity of renewable generation, a carbon registry issued a serial. Today the evidence for such events sits in documents and in the systems of the parties involved. The party that pays has to trust whoever tells it the event happened, and nothing stops the same piece of evidence (one bill of lading, one meter reading, one registry serial) from being used to obtain payment or a certificate twice, in two different places.

EDMA L2 addresses this with one rule: a payment or a certificate is released by a contract only after the real-world fact behind it has been verified on-chain by the parties a set of rules requires, and each fact can be used only once.

### 1.2 Proof-of-Verification in one paragraph

Proof-of-Verification (PoV) turns a claim about a real-world event into a permanent on-chain record. An application defines a **schema**: which roles must sign (for example a carrier and an inspector), how many signatures are needed, how old they may be, and what kind of fact the claim concerns. Independent **attestors**, each admitted with an organisation identity and one or more roles, sign the claim off-chain with EIP-712 signatures. A contract submits the claim and the signatures to `PoVGate`, which checks every signature, role, organisation and validity window against the schema, and checks in `OneClaimLedger` that the fact has never been claimed before. If every check passes, the gate writes a record (status VALID) and returns PASS to the calling contract in the same transaction, so that the contract can release a payment or mint a certificate atomically. If a check fails, the gate returns a failure code and nothing is recorded. A record can later be revoked; the fact it consumed stays consumed.

A PASS means that the attestors the schema requires signed exactly this claim, for this contract, while they were active. It does not prove that the claim is true: the trust sits with the attestors and with whoever admits them (section 7).

### 1.3 What runs where

| Where | What |
|---|---|
| **EDMA L2** | An OP Stack optimistic rollup that settles to Ethereum, with ETH as gas and 2-second blocks. It hosts the PoV core (`PoVRegistry`, `PoVGate`, `OneClaimLedger`), EDMA's two applications (trade settlement with the USDvf token; energy and carbon certificates), the fee and EDM buyback contracts, the exporter that sends records to Ethereum, and the L2 representation of the EDM token. |
| **Ethereum** | `PoVMirror`, a read-only copy of exported PoV records that any Ethereum contract can query; `L1EDMBurnLedger`, which records how much EDM has been burned on L2; and, only after USDvf is opened (later), `L1EDSD`, the representation of USDvf on Ethereum. The rollup's own contracts (portal, messenger, standard bridge, dispute games) are standard OP Stack contracts. |
| **Off-chain** | Attestors' signing systems; EDMA's operator, redeemer and admin keys; a relayer and a keeper that carry messages from L2 to Ethereum (section 3.3); the TypeScript SDK in the repository. |

No contract hard-codes a chain id. Attestation signatures and record hashes include the chain id of the chain they were made on, so signatures made on one network are worthless on another.

### 1.4 Current status

Read this before relying on anything else in this guide.

- **Built and tested locally.** The contracts are complete and covered by 1,910 contract tests run on an in-process Hardhat network, with mocks standing in for the OP Stack messenger, the standard bridge and the EDM token.
- **Three internal review rounds** were run, and their findings were fixed or accepted as documented limits (section 7.6). **There has been no external audit**, none is under way, and internal reviews do not replace one.
- **Local chains only.** A local devnet (L2 chain id 741) runs the contracts. A full launch of the planned public testnet's chain has been rehearsed on a local Ethereum chain with Sepolia's current rules, and passed end to end with USDvf closed. Both chains ran with throw-away or public keys and withdrawal clocks of seconds.
- **There is no public testnet and no mainnet yet.** The planned chain ids are 7410 (public testnet, settling on Sepolia) and 7411 (mainnet). Chain id 741 belongs to another network in the public chain registry and is for local use only. This guide gives no URLs or addresses; they will be published when the public testnet is live.
- **Market orders are newer than everything above.** The market orders of `TradeSettlement` (sub-supplier allocations, organisation-bound approvals, the arbiter path, term changes; section 11.9) are tested on the in-process Hardhat network only (full suite with them: 2,115 passing, 4 pending, 11 failing on the full run of 9 Dec 2026; nine of the failures were fixed and their files re-run green, the other two are time-outs of two property tests in `test/export/PoVExportReview.test.js`, code untouched by this work, under host load). They have not run on any chain, the local devnet included, and no internal review round has covered them.
- **The SDK (version 0.8.0) is not published to a package registry.** It lives in the repository (`packages/sdk`); `packages/sdk/scripts/pack.sh` builds a tarball that installs from a file path (section 15.1).
- **The contracts are not upgradeable.** A change of logic is a new deployment at new addresses.
- **USDvf starts as a closed loop** (decision D-30): only participants admitted by the admin can receive it, it is not bridged to Ethereum, and the only exit is redemption with EDMA. Opening it is a later, one-way admin action. This guide describes the closed loop as the default.

Nothing described here should hold real value until the public network exists and the code has been audited. Where regulation is relevant (for example the treatment of USDvf, or of certificates), an integrator must take its own advice; this guide draws no legal conclusions.

## 2. Core concepts

Each term is defined once here and used with this meaning throughout.

| Term | Meaning |
|---|---|
| **Application** | A space in `PoVRegistry`, identified by `appId` (`bytes32`) and owned by one address, the **application owner**. The owner defines the application's schemas, admits its attestors and names its consumers. EDMA's trade settlement and energy streams are two applications; third parties can register their own. |
| **Consumer** | A contract the application owner has allowed to call `PoVGate.verify` for that application. Records in an application are created only through its consumers. Each attestation names the one consumer it is valid for. |
| **Attestor** | A signing key admitted by an application, with an organisation id (`orgId`), one or more roles, and a status (ACTIVE, SUSPENDED, REVOKED; one-way, a suspended key is never reinstated). Attestors are independent parties such as inspectors, customs brokers, terminals, laboratories, meter operators or registries. |
| **Organisation** | The legal entity behind one or more attestor keys, identified by a non-zero `orgId` (for example a hash of its LEI). A claim may carry at most one attestation per organisation, so one entity cannot satisfy two roles of a schema by itself. |
| **Role** | A `bytes32` label (for example `keccak256("CARRIER")`) that an attestor holds in an application and states in each signature. A schema lists the roles it requires. |
| **Schema** | The rules a claim must meet within an application: required roles (1 to 16), minimum number of attestations (up to 16), maximum age of an attestation (at least 60 seconds), fact type, purpose, and whether the fact type is shared by all applications (`globalFact`). A schema cannot be changed after it is created; it can only be deactivated, for good. |
| **Quorum** | The schema's requirement on signatures: at least `minAttestations` valid attestations, every required role covered, no attestor and no organisation twice. |
| **Claim** | What is submitted for verification: `appId`, `subject`, `schemaId`, `povHash`, `factHash` (`PoVTypes.Claim`). The attestations travel beside it. |
| **Subject** | What the claim is about, an opaque `bytes32` defined by the application. For a trade milestone it is `keccak256(abi.encode(orderId, milestoneId))`. An application can hold at most one VALID record per subject. |
| **Evidence hash (`povHash`)** | Hash of the normalised evidence. Documents stay off-chain. |
| **Fact and fact hash (`factHash`)** | The fact pattern the claim relies on (this bill of lading; this device and time window; this registry serial) and its hash. Attestors sign it. |
| **Fact type, purpose** | A schema's kind of fact (for example `BILL_OF_LADING`) and the use made of it (for example `ON_BOARD`). One fact can back one record per purpose. |
| **Shared (global) fact type** | A fact type whose uniqueness is shared across applications. The network admin registers it, allows applications to use it, registers its purposes and approves the attestor keys that may attest it. A **local** fact type is unique within one application only. |
| **Uniqueness key ("one claim, for ever")** | `keccak256(abi.encode(scope, factType, purpose, factHash))`, where `scope` is zero for a shared fact type and `appId` otherwise. The gate derives it; the submitter cannot choose it. `OneClaimLedger` accepts each key once, ever. A revoked record does not free its key. |
| **Record** | The permanent result of a PASS: record id, application, subject, schema, evidence hash, fact hash, uniqueness key, a hash committing to the attestors and their roles, the consumer, the time, and a status. |
| **Record status** | `VALID` after a PASS; `REVOKED` after `PoVGate.revoke` by the application owner or the network admin. Revocation is final. It does not undo what an application already did on the record. |
| **Verdict** | PASS, or a failure outcome (`FAIL_INCOMPLETE`, `FAIL_SIG`, `FAIL_CONFLICT`, `FAIL_DUPLICATE`, `FAIL_STALE`, `FAIL_REVOKED`) with a reason code `E_*` (section 5). A failure does not revert. |
| **Network admin, guardian** | The network admin (`PoVRegistry.networkAdmin`) governs the PoV core: shared fact types, network-wide suspension of attestors, application activation, revocation of any record, the pause of the gate. The guardian can only pause the gate. |
| **Export and mirror** | Sending a record (or its later status) from EDMA L2 to Ethereum through the rollup's messenger (`PoVExporter`), and the read-only copy kept there (`PoVMirror`). Nothing is exported automatically, and every message takes the rollup's withdrawal delay. |
| **USDvf** | "USD Verified", the settlement token on EDMA L2 (6 decimals; contract `EDSD`). It is created only when a trade order is funded, 1:1 against funds EDMA states it has received off-chain. It is a claim on EDMA and proves no reserves on-chain. |
| **Locked and free USDvf** | When an order is funded, each milestone's amount is minted into the supplier's wallet and **locked**: it counts in `balanceOf` but cannot move. When the milestone passes PoV, the lock is released and the amount, less the fee, becomes **free**: transferable (to participants while closed) and redeemable. A cancelled milestone's lock is burned. |
| **Participant** | An address the `EDSD` admin has admitted to receive USDvf while it is a closed loop. A non-participant cannot receive USDvf, but a holder that is removed keeps what it holds and can still redeem. |
| **Redemption** | A holder's request to exchange free USDvf for a payout from EDMA (`EDSD.requestRedemption`). The amount is held in escrow by the token contract, then burned when EDMA's redeemer confirms payment (less the redemption fee, if one is set, which goes to the fee recipient), or returned in full if the payout is rejected. Under the closed loop it is the only exit. |
| **ETT** | Energy Tracking unit: 1 ETT = 10 kWh of verified generation. A non-transferable balance in `EnergyLedger`, minted only on a PASS of a meter window. |
| **CLE, GRO** | The two certificate families of `EnergyCertificate` (an ERC-721): CLE, clean energy, one per MWh (100 ETT consumed), which can later be bound to an external registry serial; GRO, carbon, one certificate per external registry serial carrying a whole number of tonnes. Certificates can be transferred until retired; retirement is permanent. |
| **EDM** | EDMA's protocol token, which exists on Ethereum and is bridged to EDMA L2 as `L2EDM`. Half of every settlement fee funds buybacks of EDM, which is burned on L2 and reported to Ethereum. |

## 3. Architecture

### 3.1 Layers

| Layer | Content | Contracts |
|---|---|---|
| 0. Chain | The OP Stack rollup: sequencer, batches posted to Ethereum, output proposals and dispute games, the cross-domain messenger and the standard bridge. | Standard OP Stack contracts (not EDMA's code). |
| 1. PoV core | Generic verification: applications, schemas, attestors, the gate, the one-claim ledger, records and revocation. It knows nothing about trade or energy and imports nothing from the applications. | `PoVRegistry`, `PoVGate`, `OneClaimLedger`, library `PoVTypes`. |
| 2. Applications on EDMA L2 | Contracts that build a claim, call the gate and act on a PASS in the same transaction. EDMA's own, and any third party's. | Trade: `TradeSettlement`, `EDSD` (USDvf), `FeeRouter`, `BurnReserve` with `EdmSink`. Energy: `EnergyApplication`, `EnergyLedger`, `EnergyCertificate`, library `EnergySerial`. |
| 3. Other networks | Contracts on Ethereum that act on records issued on EDMA L2. | `PoVExporter` (L2), `PoVMirror` (Ethereum). |
| Beside the layers | Tokens that cross the rollup's standard bridge. | `L2EDM` (L2) with `L1EDMBurnLedger` (Ethereum); `L1EDSD` (Ethereum; not deployed while USDvf is closed). |

The administrative base `PermanentAdmin` is inherited by `EDSD`, `TradeSettlement`, `FeeRouter`, `BurnReserve` and `L1EDSD`; `EnergyApplication` implements the same rules itself (section 4.17).

### 3.2 Contracts and message flows

```text
                                    EDMA L2 (OP Stack rollup)
 ┌───────────────────────────────────────────────────────────────────────────────────────┐
 │                                                                                         │
 │  attestors sign off-chain (EIP-712)        anyone submits                               │
 │          │                                       │                                      │
 │          ▼                                       ▼                                      │
 │  ┌──────────────────┐ settle()     ┌────────────────────┐  verify()  ┌──────────────┐  │
 │  │ TradeSettlement  │◄─────────────│  submitter (any)   │            │   PoVGate    │  │
 │  │ (consumer)       │──────────────────────────────────────────────►│              │  │
 │  └──┬────────┬──────┘                                                │ reads ───────┼──► PoVRegistry
 │     │        │ computeFee()                                          │ claim() ─────┼──► OneClaimLedger
 │     │        ▼                                                       └──────┬───────┘  │
 │     │   ┌──────────┐                                                        ▲          │
 │     │   │FeeRouter │                 ┌────────────────────┐  verify()       │          │
 │     │   └──────────┘                 │ EnergyApplication  │─────────────────┘          │
 │     │ mintLocked / release / reclaim │ (consumer)         │                            │
 │     ▼                                └──┬──────────────┬──┘                            │
 │  ┌──────────────┐  fee: treasury +      │ mint/consume │ mint/bind serial              │
 │  │ EDSD (USDvf) │  burn share           ▼              ▼                               │
 │  └──────┬───────┘               ┌──────────────┐ ┌───────────────────┐                 │
 │         │ burn share            │ EnergyLedger │ │ EnergyCertificate │                 │
 │         ▼                       │ (ETT)        │ │ (ERC-721 CLE/GRO) │                 │
 │  ┌──────────────┐ openBuyback → desk (off-chain purchase of EDM)                        │
 │  │ BurnReserve  │ closeBuyback ← EDM ──► L2EDM.burn ──► totalBurned                     │
 │  └──────────────┘                              │                                        │
 │                                                │ reportBurned()                         │
 │  ┌──────────────┐ exportRecord / exportAttestors / exportStatus                         │
 │  │ PoVExporter  │──── reads PoVGate                                                     │
 │  └──────┬───────┘                              │                                        │
 │         │        L2CrossDomainMessenger (message passing to L1)                         │
 └─────────┼──────────────────────────────────────┼───────────────────────────────────────┘
           │  withdrawal: proposal → prove → wait (7 days with standard values) → finalize
           ▼                                      ▼
 ┌─────────────────────────────────────────────────────────────────────────────────────────┐
 │ Ethereum   OptimismPortal → L1CrossDomainMessenger                                       │
 │              │ receiveRecord / receiveAttestors / receiveStatus   │ receiveTotalBurned   │
 │              ▼                                                    ▼                      │
 │        ┌────────────┐   getRecord / isValid / recordOf    ┌──────────────────┐           │
 │        │ PoVMirror  │◄──────── any L1 contract            │ L1EDMBurnLedger  │           │
 │        └────────────┘                                     └──────────────────┘           │
 │        L1EDSD: only after USDvf is opened (later); minted by the L1StandardBridge        │
 └─────────────────────────────────────────────────────────────────────────────────────────┘
```

The flows in words:

1. **Verification.** Attestors sign off-chain. Anyone sends the claim and signatures to an application (`TradeSettlement.settle`, `EnergyApplication.submitMeterWindow`, `submitCarbonClaim`, `bindSerial`). The application builds the claim from its own data and calls `PoVGate.verify`. The gate reads the schema and the attestors from `PoVRegistry`, claims the uniqueness key in `OneClaimLedger`, writes the record and returns the verdict. The application then acts in the same transaction.
2. **Money.** `TradeSettlement` mints locked USDvf at funding, and at settlement asks `FeeRouter` for the fee and calls `EDSD.release`, which frees the tranche in the supplier's wallet and pays the fee half to the treasury and half to `BurnReserve`.
3. **Burn.** The operator takes USDvf out of `BurnReserve` to a desk that buys EDM off-chain; the EDM is bridged to L2 and burned through `L2EDM` when the buyback closes. `L2EDM.reportBurned` sends the cumulative burned total to `L1EDMBurnLedger`.
4. **Export.** Anyone calls `PoVExporter` to send a record, its attestor list, or its new status to `PoVMirror`. Each message is an L2-to-Ethereum withdrawal that must be proven and finalized on Ethereum.

### 3.3 Off-chain services

Both services are Node scripts in the repository (`packages/contracts/script/relay`, `packages/contracts/script/keeper`). Neither holds a role in any contract: every transaction they send is open to anyone, so any party can run its own. **Neither is operated as a service today**; who will run the keeper and pay its Ethereum gas is an open question.

| Service | What it does |
|---|---|
| **Relayer** (`script/relay/relay.js`) | Carries L2-to-Ethereum messages: for each exported record, attestor list, status, burn report or bridge withdrawal it waits for an output proposal covering the message, calls `proveWithdrawalTransaction` on the portal, waits for the delays, calls `finalizeWithdrawalTransactionExternalProof`, and replays a message that failed on the messenger with `relayMessage`. It is restartable: every stage reads the chain first and only does what is missing. It then compares the mirrored fields with the gate on L2. It never takes part in a dispute game. |
| **Keeper** (`script/keeper/keeper.js`) | Carries revocations to Ethereum without a manual step. It watches `RecordRevoked` and the exporter's events; for every exported record whose status on Ethereum is out of date (`PoVExporter.isStatusStale`) it calls `exportStatus` and drives the message through prove, finalize and, if needed, replay. Revocations of records Ethereum already knows are *urgent* work, handled first, with their own gas price cap (default 500 gwei) and a separate 24-hour emergency ceiling (default 5.0 ETH); burn reports and revocations of records Ethereum never received are *deferrable* and stay within ordinary limits (100 gwei, 1.0 ETH a day). Optionally it also reports EDM burns (`L2EDM.reportBurned`) and raises alerts on bridge supply mismatches. It exposes `/healthz`, `/status` and `/metrics`. |

Measured on a local Ethereum chain with current gas rules: about 1.0 million Ethereum gas per revocation (prove plus finalize) and about 1.18 million per burn report.

Other off-chain actors are EDMA's operator, redeemer, guardian and admin keys (section 7.1) and the attestors' signing systems. The SDK in `packages/sdk` provides TypeScript clients and helpers for these contracts (for example computing attestation digests and subjects); it is used from the repository, not from a package registry.

### 3.4 Trust assumptions of the rollup

An integrator on EDMA L2, and especially a contract on Ethereum that reads the mirror, inherits the trust model of the rollup. As rehearsed for the public testnet (OP Stack release op-contracts v9.0.0 with standard values):

| Component | Assumption |
|---|---|
| **Sequencer** | One sequencer, whose key EDMA holds, orders the transactions on L2. It can delay or leave out a transaction; it cannot forge an attestor's signature or a PoV record. Which keys hold the sequencer, batcher, proposer and upgrade roles on the public networks is a deployment matter not yet settled (on the local chains they are public or throw-away keys). |
| **Batcher** | Posts transaction data to Ethereum, so that the L2 state can be reconstructed from Ethereum. |
| **Proposer** | Proposes L2 output roots to Ethereum. **At launch, dispute games are permissioned** (game type 5): only EDMA's proposer key makes proposals, and the game resolves when it is created. A wrong proposal is stopped only if the rollup's guardian blacklists it within the finality delay. There is no open challenge window at launch; a permissionless game is a later phase of the migration plan and has not been rehearsed. |
| **Withdrawals and messages to Ethereum** | Every L2-to-Ethereum message (record exports, revocations, burn reports, token withdrawals) is a withdrawal, finalizable the later of the proof maturity delay and the dispute-game finality delay after it is proven. With the standard values this is **7 days after proof**, plus the wait for the next proposal. Shorter values would be a choice at deployment of the rollup and cannot be changed afterwards without new implementations; the choice is open. The 7 days have not been observed: the local chains ran with clocks of seconds. |
| **Rollup L1 contracts** | Whoever can upgrade or pause the rollup's contracts on Ethereum (the portal, the messenger, the standard bridge) is trusted by every L1 consumer. While the L1 messenger is paused nothing reaches the mirror, and the mirror gives no sign of it. |
| **Devnet** | The local devnet uses a devnet-only game with a zero challenge clock and public keys. It is not secured and is for development only. |

## 4. The contracts

The Proof-of-Verification (PoV) core is three contracts and one type library. `PoVRegistry` holds applications, their schemas and their attestors. `PoVGate` verifies claims and keeps the records. `OneClaimLedger` holds one entry per uniqueness key. `PoVTypes` defines the shared structures. None of them refers to trade orders, milestones or energy, and none is upgradeable: a change of logic means a new deployment at a new address.

All four run on EDMA L2. Today that means the local devnet (chain id 741); there is no public testnet or mainnet yet (planned chain ids 7410 and 7411). Read every address from `deployments/<network>/addresses.json` for the network you use.

Terms used below:

| Term | Meaning |
|---|---|
| Application | A space in the registry, identified by `appId` (`bytes32`), with one owner address. |
| Application owner | The address that owns an `appId`. It defines schemas, admits attestors and names consumers for that application only. |
| Consumer | A contract address an application owner allowed to call `PoVGate.verify` for that application. |
| Attestor | A signing key admitted by an application, with an organisation id (`orgId`) and one or more roles. |
| Schema | The rules a claim must meet: required roles, minimum attestations, maximum age, fact type, purpose, and whether the fact is shared across applications (`globalFact`). |
| Shared (global) fact type | A fact type whose uniqueness key is common to all applications. The network admin controls it. |
| Network admin | The address in `PoVRegistry.networkAdmin`. |
| Guardian | The address in `PoVRegistry.guardian`. Its only power is to pause the gate. |

### 4.1 `PoVRegistry`

**Source:** `packages/contracts/src/pov/PoVRegistry.sol`, interface `packages/contracts/src/interfaces/IPoVRegistry.sol`. **Runs on:** EDMA L2. **Upgradeable:** no.

#### Purpose

The registry is the directory of the PoV core. It records which applications exist and who owns them, which contracts may submit claims for each application, which schemas each application has defined, and which attestor keys each application has admitted, with their organisation, roles, status and performance counters. It also holds the network-level rules: the network-wide suspension of a key, and the controls for shared fact types.

The gate reads the registry on every verification. The registry calls no other contract, except one read of `registry()` on the proposed gate in `setGate`.

#### How it works

**Applications.** An application is created with `registerApplication(appId, owner, name)`. Registration is closed by default (`openRegistration` is `false` at deployment); while it is closed only the network admin can register. `name` is emitted in the event and not stored. A new application is active. The network admin can deactivate or reactivate it with `setApplicationActive`; while an application is inactive its consumers cannot call `verify` (the gate reverts `NotConsumer`), but the owner's registry functions and record revocation keep working.

**Two-step hand-over.** Both the network admin role and each application's ownership change in two steps: the current holder names a successor (`transferNetworkAdmin`, `transferApplication`), and nothing changes until the successor accepts (`acceptNetworkAdmin`, `acceptApplication`). Naming zero cancels a pending hand-over. There is no time delay. Until acceptance the current holder keeps every power.

**Scoped trust.** Consumers, schemas, attestors and roles are stored per `appId`. A key admitted by application B has no standing in application A. An attestation is checked against `claim.appId` only.

**Schemas are immutable.** Attestors sign a schema id, not the schema's content, so a schema can never change after `setSchema`. A second `setSchema` on the same id reverts `SchemaExists`. A schema can be deactivated with `deactivateSchema`; deactivation is final. A new version needs a new schema id. `setSchema` stores the schema as active regardless of the `active` field passed in.

A schema is accepted only if all of the following hold:

| Rule | Error if violated |
|---|---|
| `schemaId` non-zero | `ZeroValue` |
| id not used before in this application | `SchemaExists` |
| at least one required role | `SchemaNoRequiredRoles` |
| at most `MAX_ATTESTATIONS` (16) required roles | `SchemaTooManyRoles` |
| no required role is zero | `SchemaZeroRole` |
| no duplicate required roles | `SchemaDuplicateRole` |
| `minAttestations` ≥ number of required roles | `SchemaMinAttestationsTooLow` |
| `minAttestations` ≤ `MAX_ATTESTATIONS` (16) | `SchemaMinAttestationsTooHigh` |
| `maxAgeSeconds` ≥ `MIN_MAX_AGE_SECONDS` (60) | `SchemaMaxAgeTooLow` |
| `factType` non-zero | `SchemaZeroFactType` |
| `purpose` non-zero | `SchemaZeroPurpose` |
| if `globalFact`: fact type registered by the network admin | `SchemaFactTypeNotRegistered` |
| if `globalFact`: this application allowed for the fact type | `SchemaFactTypeNotAllowed` |
| if `globalFact`: (fact type, purpose) registered by the network admin | `SchemaPurposeNotRegistered` |

The checks run in the order of the table. A refused schema leaves its id unused.

**Attestors.** The application owner admits a key with `admitAttestor(appId, attestor, orgId, roles)`. The key must be non-zero, `orgId` non-zero, `roles` non-empty with no zero role, and the key must never have been admitted in this application before, in any status. Admission sets status `ACTIVE` and records `admittedAt` (the block time). Organisation and roles cannot be edited afterwards.

The attestor status within an application moves one way only:

| From | To | Allowed |
|---|---|---|
| `ACTIVE` | `SUSPENDED` | yes |
| `ACTIVE` | `REVOKED` | yes |
| `SUSPENDED` | `REVOKED` | yes |
| `SUSPENDED` | `ACTIVE` | no: `ReinstatementNotAllowed` |
| `REVOKED` | anything | no: `AttestorIsRevoked` |
| any | `NONE` | no: `InvalidAttestorStatus` |

Repeating the current status (`ACTIVE` on an `ACTIVE` key, `SUSPENDED` on a `SUSPENDED` key) changes nothing and emits the event again. There is no reinstatement because the gate can only compare the attestation's `issuedAt`, a value the signer writes: a suspended key could sign and post-date the signature. An organisation that is cleared comes back with a new key, admitted with `admitAttestor`. A key that was suspended or revoked cannot be admitted again in the same application.

**Network-level floor.** Every attestor has an organisation id and public counters (`getAttestor`). The network admin can suspend a key in every application at once with `setNetworkSuspended(attestor, suspended, reason)`; the key need not be admitted anywhere. An application owner cannot lift it. Lifting a network suspension records the moment (`networkSuspensionLiftedAt`).

**Active period.** `activeSince(appId, attestor)` is the later of the key's admission in the application and the last lift of a network-wide suspension of the key. It is zero for a key not admitted in the application. Under a global schema the gate uses the later of that value and `approvedSince(factType, attestor)`. The gate refuses an attestation whose `issuedAt` is earlier than the start of the period (`E_SIGNED_WHILE_INACTIVE`); an attestation issued exactly at the start counts.

Residual risk, accepted and documented in `IPoVRegistry`: after a network-wide suspension is lifted, a signature the key made during the suspension with an `issuedAt` set after the lift is honoured once the chain reaches that time, within the schema's `maxAgeSeconds` and the attestation's `expiresAt`. The same applies when a withdrawn approval for a shared fact type is restored. Operating rule: when a key may be compromised, do not lift the suspension or restore the approval; have every application revoke the key and admit a new one. The contracts cannot enforce this rule.

**Shared fact types.** For a fact type whose uniqueness is common to all applications, the network admin, not the application, decides four things:

| What | Function (network admin) | Read with | Notes |
|---|---|---|---|
| The fact type exists | `registerFactType(factType, registered)` | `isFactTypeRegistered` | Can be unregistered. Unregistering stops every global schema on the type from passing (gate check 1b). It clears nothing: application allowances and attestor approvals stay stored and come back, with their old `approvedSince`, when the type is registered again; withdraw them first (accepted while the type is unregistered) to start afresh. |
| Which applications may use it | `setFactTypeApplication(factType, appId, allowed)` | `isFactTypeAllowed` | Checked at `setSchema` and again at every verification. |
| Which purposes exist for it | `registerFactPurpose(factType, purpose)` | `isFactPurposeRegistered` | Permanent: no function removes a purpose. Registering twice emits again. |
| Which keys may attest it | `setFactTypeAttestor(factType, attestor, approved)` | `isFactTypeAttestor`, `approvedSince` | Per fact type, not per application. Every change from not approved to approved records `approvedSince`. Can be withdrawn. |

Under a global schema an attestor must be both admitted by the application and approved by the network admin for the schema's fact type. Local schemas (`globalFact = false`) need none of this: the application chooses its own fact types, purposes and attestors.

**Counters.** For each (application, attestor) the registry keeps `passCount`, `failCount` and `reversalCount`. Only the gate writes them. They are informational: nothing suspends an attestor automatically, and latency is not tracked.

**Constants.**

| Name | Value |
|---|---|
| `MAX_ATTESTATIONS` | 16 (from `PoVTypes.MAX_ATTESTATIONS`) |
| `MIN_MAX_AGE_SECONDS` | 60 |

#### Roles

| Who | Can | Cannot |
|---|---|---|
| Network admin | Register applications (always; anyone when registration is open); open or close registration; activate or deactivate an application; set the gate once; set, replace or remove the guardian; register and unregister shared fact types; allow applications for them; register their purposes; approve or withdraw attestor keys for them; suspend or lift a key network-wide; hand over its role in two steps. | Create schemas, admit attestors or name consumers inside an application; change a schema; create records; free a uniqueness key; write attestor counters. |
| Application owner (per `appId`) | Name and remove consumers; create and deactivate schemas; admit attestors; suspend or revoke them in its application; hand over the application in two steps. | Change or reactivate a schema; reinstate a suspended key; edit an attestor's organisation or roles; approve keys or register purposes for shared fact types; lift a network-wide suspension; act in another application. |
| Gate (`gate`, set once) | Increment `passCount`, `failCount`, `reversalCount`. | Anything else in the registry. |
| Guardian | Nothing in the registry. Its only power is `PoVGate.pause`. | Unpause, revoke, register or change anything. |
| Pending network admin / pending application owner | Accept the hand-over. | Anything else until accepted. |
| Anyone | Read every view; register an application only while `openRegistration` is `true`. | Any write while registration is closed. |

#### Main functions

Network admin:

- `transferNetworkAdmin(newAdmin)` names a successor (zero cancels). Refuses: `NotNetworkAdmin(caller)`.
- `acceptNetworkAdmin()` completes the hand-over; called by the pending admin. Refuses: `NotPendingNetworkAdmin`.
- `setGate(gate)` fixes the gate, once. Refuses: `NotNetworkAdmin`, `ZeroAddress`, `GateAlreadySet`, and `GateRegistryMismatch(gate)` unless `gate.registry()` returns this registry (an address without code also fails).
- `setGuardian(guardian)` sets, replaces or removes (zero) the guardian. The right to pause follows the registry at once. Refuses: `NotNetworkAdmin`.
- `setOpenRegistration(open)` opens or closes application registration to anyone. Refuses: `NotNetworkAdmin`.
- `setApplicationActive(appId, active)` deactivates or reactivates an application. Refuses: `NotNetworkAdmin`, `ApplicationNotFound`.
- `registerFactType(factType, registered)` registers or unregisters a shared fact type. Refuses: `NotNetworkAdmin`, `ZeroValue` for a zero fact type. Unregistering keeps allowances and approvals; re-registering restores those not withdrawn (see the table above).
- `setFactTypeApplication(factType, appId, allowed)` allows or disallows an application for a shared fact type. Refuses: `NotNetworkAdmin`, `FactTypeNotRegistered(factType)` when allowing on an unregistered fact type (disallowing is accepted either way), `ApplicationNotFound`.
- `registerFactPurpose(factType, purpose)` registers a purpose of a shared fact type, permanently. Refuses: `NotNetworkAdmin`, `FactTypeNotRegistered(factType)`, `ZeroValue` for a zero purpose.
- `setFactTypeAttestor(factType, attestor, approved)` approves or withdraws a key for a shared fact type; a change to approved records `approvedSince`. Refuses: `NotNetworkAdmin`, `FactTypeNotRegistered(factType)` when approving on an unregistered fact type (withdrawing is accepted either way), `ZeroAddress`.
- `setNetworkSuspended(attestor, suspended, reason)` suspends or lifts a key in every application; lifting records the moment. Refuses: `NotNetworkAdmin`, `ZeroAddress`.

Registration (network admin, or anyone while registration is open):

- `registerApplication(appId, owner, name)` creates an active application. Refuses: `NotAuthorizedToRegister`, `ZeroValue` (zero `appId`), `ZeroAddress` (zero owner), `ApplicationExists`.

Application owner (every function first refuses `ApplicationNotFound` for an unknown `appId`, then `NotApplicationOwner`):

- `transferApplication(appId, newOwner)` names a successor (zero cancels).
- `acceptApplication(appId)`, called by the pending owner, completes the hand-over. Refuses: `ApplicationNotFound`, `NotPendingApplicationOwner`.
- `setConsumer(appId, consumer, allowed)` allows or removes a consumer contract. Refuses also: `ZeroAddress`.
- `setSchema(appId, schemaId, schema)` creates an immutable schema. Refuses as in the table above.
- `deactivateSchema(appId, schemaId)` deactivates a schema for good. Refuses also: `SchemaNotFound(appId, schemaId)`, `SchemaNotActive`.
- `admitAttestor(appId, attestor, orgId, roles)` admits a key with its organisation and roles. Refuses also: `ZeroAddress`, `ZeroValue` (zero `orgId` or a zero role), `AttestorNoRoles`, `AttestorAlreadyAdmitted`.
- `setAttestorStatus(appId, attestor, status, reason)` suspends or revokes a key in the application. Refuses also: `InvalidAttestorStatus`, `AttestorNotFound`, `AttestorIsRevoked`, `ReinstatementNotAllowed`.

Gate only (each refuses `NotGate` for any other caller and `AttestorNotFound` for a key not admitted in the application):

- `recordPasses(appId, attestors)` adds one to `passCount` of each attestor of a passed claim.
- `recordFail(appId, attestor)` adds one to `failCount`.
- `recordReversal(appId, attestor)` adds one to `reversalCount`.

Views (anyone): `networkAdmin`, `pendingNetworkAdmin`, `gate`, `guardian`, `openRegistration`, `applicationOwner`, `pendingApplicationOwner`, `isApplicationActive`, `isConsumer`, `getSchema` (an unknown schema returns empty: no required roles, inactive), `getAttestor` (returns `PoVTypes.AttestorInfo`), `hasRole`, `isAttestorActive` (`ACTIVE` here and not suspended network-wide), `activeSince`, `networkSuspensionLiftedAt`, `isFactTypeRegistered`, `isFactTypeAllowed`, `isFactPurposeRegistered`, `isFactTypeAttestor` (fact type registered and key approved now), `approvedSince` (keeps its value while an approval is withdrawn). Two views exist for the gate and are usable by anyone: `claimContext(appId, schemaId, consumer)` and `attestorContext(appId, attestor, role, sharedFactType)`.

#### Main events

| Event | Emitted when |
|---|---|
| `NetworkAdminTransferStarted(address indexed currentAdmin, address indexed pendingAdmin)` | A successor is named or the hand-over cancelled (zero). |
| `NetworkAdminChanged(address indexed previousAdmin, address indexed newAdmin)` | At deployment (previous is zero) and on acceptance. |
| `GateSet(address indexed gate)` | The gate is fixed. |
| `GuardianSet(address indexed guardian)` | The guardian is set, replaced or removed. |
| `OpenRegistrationSet(bool open)` | Registration opened or closed. |
| `ApplicationRegistered(bytes32 indexed appId, address indexed owner, string name)` | A new application. |
| `ApplicationTransferStarted(bytes32 indexed appId, address indexed currentOwner, address indexed pendingOwner)` | A successor owner is named or the hand-over cancelled. |
| `ApplicationOwnerChanged(bytes32 indexed appId, address indexed newOwner)` | The successor accepted. |
| `ApplicationStatusChanged(bytes32 indexed appId, bool active)` | Application deactivated or reactivated. |
| `ConsumerSet(bytes32 indexed appId, address indexed consumer, bool allowed)` | Consumer allowed or removed. |
| `SchemaSet(bytes32 indexed appId, bytes32 indexed schemaId, bytes32 factType, bytes32 purpose, bool globalFact)` | Schema created. |
| `SchemaDeactivated(bytes32 indexed appId, bytes32 indexed schemaId)` | Schema deactivated. |
| `AttestorAdmitted(bytes32 indexed appId, address indexed attestor, bytes32 orgId, bytes32[] roles)` | Key admitted. |
| `AttestorStatusChanged(bytes32 indexed appId, address indexed attestor, PoVTypes.AttestorStatus status, string reason)` | Key suspended or revoked in an application. |
| `AttestorNetworkSuspended(address indexed attestor, bool suspended, string reason)` | Network-wide suspension set or lifted. |
| `FactTypeRegistered(bytes32 indexed factType, bool registered)` | Shared fact type registered or unregistered. |
| `FactTypeApplicationSet(bytes32 indexed factType, bytes32 indexed appId, bool allowed)` | Application allowed or disallowed for a shared fact type. |
| `FactPurposeRegistered(bytes32 indexed factType, bytes32 indexed purpose)` | Purpose registered. |
| `FactTypeAttestorSet(bytes32 indexed factType, address indexed attestor, bool approved)` | Key approved or withdrawn for a shared fact type. |

The counter writes emit no event; read the counters with `getAttestor`.

#### What cannot change after deployment

- The contract code (not upgradeable).
- The gate, once `setGate` has been called.
- Every schema once created (it can only be deactivated, for good).
- An attestor's organisation id and roles once admitted; a key's exit from `ACTIVE` in an application.
- Registered purposes of shared fact types.
- The constants `MAX_ATTESTATIONS` (16) and `MIN_MAX_AGE_SECONDS` (60).

The registry has no pause of its own; the emergency stop is on the gate (4.3).

### 4.2 `OneClaimLedger`

**Source:** `packages/contracts/src/pov/OneClaimLedger.sol`, interface `packages/contracts/src/interfaces/IOneClaimLedger.sol`. **Runs on:** EDMA L2. **Upgradeable:** no.

#### Purpose

The ledger enforces "one fact, one record". It maps each uniqueness key to the record that claimed it. A claimed key is never released, not even when the record that claimed it is revoked: a revoked fact cannot be claimed again. Attestor signatures can be checked on any chain; only this single ledger can say that a fact has not been used before.

#### How it works

The ledger is deployed after the registry and before the gate. The account that deployed it (`deployer`, immutable) then calls `setGate(gate)` once. From then on only the gate can call `claim(uniquenessKey, recordId, appId)`, which the gate does on every PASS. `claim` stores the record id under the key, adds one to `claimCount` and emits `FactClaimed`. `appId` is used only in the event; the ledger does not check it.

The gate calls `isClaimed(key)` as check 6 of `verify` and `claim` when it writes a record. If `claim` reverts, the whole `verify` transaction reverts, record included.

The uniqueness key is computed by the gate, not by the ledger (formula in 4.3).

The ledger has no admin and no pause. The deployer's only power is the one-time `setGate`. Like `PoVRegistry.setGate`, the ledger's `setGate` checks that the gate names it: `gate.ledger()` must return this ledger, so a gate built on another ledger is refused. The deployment script also checks the wiring afterwards. A right but unwanted gate cannot be replaced: the ledger must then be redeployed.

#### Roles

| Who | Can | Cannot |
|---|---|---|
| Deployer | Set the gate, once. | Anything else, ever. |
| Gate | Claim a free key for a record. | Release, overwrite or reassign a key. |
| Anyone | Read `isClaimed`, `claimedBy`, `claimCount`, `gate`, `deployer`. | Write. |

#### Main functions

- `setGate(gate)` (deployer) fixes the gate. Refuses: `NotDeployer`, `ZeroAddress`, `GateAlreadySet`, and `GateLedgerMismatch(gate)` unless `gate.ledger()` returns this ledger (an address without code also fails).
- `claim(uniquenessKey, recordId, appId)` (gate) claims a key for a record. Refuses: `NotGate`, `ZeroRecordId`, `AlreadyClaimed(uniquenessKey, recordId)` (the second parameter is the record that already holds the key).
- `isClaimed(uniquenessKey)` (view) is true once a key has been claimed.
- `claimedBy(uniquenessKey)` (view) returns the record id that claimed the key, or zero if free.
- `claimCount()` (view) returns the number of keys claimed since deployment.

#### Main events

| Event | Emitted when |
|---|---|
| `FactClaimed(bytes32 indexed uniquenessKey, bytes32 indexed recordId, bytes32 indexed appId)` | A key is claimed (once per PASS). |
| `GateSet(address indexed gate)` | The gate is fixed. |

#### What cannot change after deployment

- The contract code, and `deployer` (immutable).
- The gate, once set.
- Every claimed key: there is no function to release or rewrite one.

### 4.3 `PoVGate`

**Source:** `packages/contracts/src/pov/PoVGate.sol`, interface `packages/contracts/src/interfaces/IPoVGate.sol`. Inherits OpenZeppelin `EIP712` and `Pausable` (OpenZeppelin Contracts 5.6.1). **Runs on:** EDMA L2. **Upgradeable:** no.

#### Purpose

The gate verifies claims. A consumer contract of an application submits a claim with attestor signatures; the gate checks them in a fixed order and returns the verdict in the same call, so the consumer can verify and act in one transaction. On PASS the gate writes a permanent PoV record bound to the application, the subject and the consumer, and claims the fact's uniqueness key in the `OneClaimLedger`. The gate also handles revocation of records and the emergency stop.

The gate charges no fee.

#### How it works

**What an attestor signs.** An attestation is an EIP-712 signature, in the gate's domain, over the five claim fields, the role the attestor signs as, the consumer contract that will call `verify`, and a validity window (`issuedAt`, `expiresAt`, Unix seconds). The consumer is not passed with the attestation: the gate uses `msg.sender`. An attestation therefore counts for exactly one consumer on one chain and one gate; there is no wildcard consumer. `attestationDigest(claim, role, consumer, issuedAt, expiresAt)` returns the digest to sign. The exact domain and type string are in section 5.

**Caller errors revert; verdicts do not.** `verify` reverts only for three caller errors: the gate is paused (`GatePaused`), the caller is not a consumer of `claim.appId` or the application is inactive (`NotConsumer(appId, caller)`), or more than 16 attestations (`TooManyAttestations(given, max)`). Every other problem is a FAIL verdict: the gate emits `ClaimFailed` and returns the outcome and an `E_*` reason code, without reverting. A malformed signature and a duplicate fact are verdicts, not reverts. The checks and their order are listed in section 5.3.

A FAIL leaves no state except, for some failures, one increment of the attestor's `failCount` and a note that this attestation's failure has been counted. If the consumer contract itself reverts after receiving a FAIL, that state is rolled back with it.

**Fail counts, once per attestation.** The gate raises an attestor's `failCount` only when that attestor's own attestation failed one of the checks 3c to 3g2 (its signature was valid and its key is admitted, and for a shared fact approved, so the failure is its own). It stores the attestation's EIP-712 digest when it counts the failure and never counts the same digest again, whoever submits it and for whatever reason it fails later. Two different attestations of the same attestor count once each; the same statement signed for two consumers is two attestations.

**Uniqueness key.** The gate derives it from the schema and the claim; the submitter cannot choose it:

```text
uniquenessKey = keccak256(abi.encode(scope, schema.factType, schema.purpose, claim.factHash))
scope = bytes32(0)    if schema.globalFact
scope = claim.appId   otherwise
```

Consequences: the same fact under the same purpose can back one record, ever, under any subject. The same fact under a different purpose gives a different key. With a global fact type the key is shared by every application allowed for that type; with a local fact type two applications can each use the same fact once. A local and a global schema on the same fact type do not collide. `uniquenessKeyFor(appId, schemaId, factHash)` returns the key (it reverts `SchemaNotFound(appId, schemaId)` for a schema that does not exist, and works for a deactivated one).

**One VALID record per subject.** `(appId, subject)` can have at most one VALID record at a time. After its record is revoked a subject can receive a new record, but only from a claim whose uniqueness key is still free (a different fact or purpose), because the old key stays claimed.

**The record.** On PASS the gate stores a record with these fields (`PoVTypes.Record`):

| Field | Content |
|---|---|
| `recordId` | `keccak256(abi.encode(block.chainid, address(gate), appId, subject, n))`, where `n` is `recordCount` after increment |
| `appId`, `subject`, `schemaId`, `povHash`, `factHash` | copied from the claim |
| `uniquenessKey` | as above |
| `attestorsHash` | `keccak256(abi.encode(address[] attestors, bytes32[] roles))`, in submission order |
| `consumer` | the contract that called `verify` |
| `verifiedAt` | block timestamp |
| `status` | `VALID`; later possibly `REVOKED` |

The (attestor, role) pairs are stored once and never change. `attestorsHash` is not stored; the views compute it from the stored pairs. `getRecordAttestors(recordId)` returns the two arrays; `attestorsHashOf(attestors, roles)` computes the same hash for any two arrays.

**Record hash and format version.** `recordHash(recordId)` is a commitment to a record for carrying it to other networks. It names the chain and the gate, covers every field except `status` (which changes on revocation) and, through `attestorsHash`, who attested in which role:

```text
recordHash = keccak256(abi.encode(
    RECORD_TYPEHASH, RECORD_VERSION, block.chainid, address(gate),
    recordId, appId, subject, schemaId, povHash, factHash,
    uniquenessKey, attestorsHash, consumer, verifiedAt))

RECORD_TYPEHASH = keccak256("PoVRecord(uint8 version,uint256 chainId,address gate,bytes32 recordId,bytes32 appId,bytes32 subject,bytes32 schemaId,bytes32 povHash,bytes32 factHash,bytes32 uniquenessKey,bytes32 attestorsHash,address consumer,uint64 verifiedAt)")
RECORD_VERSION  = 1
```

`recordHash` reverts `RecordNotFound(recordId)` for an unknown id.

**Revocation.** `revoke(recordId, reason)` marks a VALID record `REVOKED`. It can be called by the current owner of the record's application or by the network admin, also while the gate is paused. It adds one to `reversalCount` of every attestor of the record and emits `RecordRevoked`. It does not free the uniqueness key, does not change `recordHash` or the stored attestors, does not suspend any attestor, and does not notify or undo anything in an application (an application that already acted on the record keeps what it did). It does not reach other networks by itself: the new status must be exported. A revoked record cannot be revoked again or reinstated.

**Emergency stop.** `pause()` can be called by the registry's guardian or by the network admin; `unpause()` only by the network admin. The gate reads both addresses from the registry at each call, so a replaced guardian loses the right at once. While paused, `verify` reverts `GatePaused` for every application (and so does any consumer call that depends on it); `revoke` and every view keep working.

**What a PASS means.** A PASS means that attestors the application admitted, holding the required roles, from distinct organisations, signed exactly this claim for this consumer within their validity window and active period, and that the fact had not been used. It does not mean the underlying event is true; colluding attestors can produce a false PASS within those limits.

**Constants.**

| Name | Value |
|---|---|
| `MAX_ATTESTATIONS` | 16 |
| `RECORD_VERSION` | 1 |
| `ATTESTATION_TYPEHASH` | see section 5.2 |
| `RECORD_TYPEHASH` | as above |
| EIP-712 domain | name `"EDMA PoV"`, version `"1"`, chain id, gate address |

#### Roles

| Who | Can | Cannot |
|---|---|---|
| Consumer of an active application (from the registry) | Call `verify` for that application. | Create records in another application's space; use attestations signed for another consumer; choose the uniqueness key. |
| Application owner (from the registry) | Revoke records of its application. | Free a uniqueness key; reinstate a record; revoke records of another application; pause. |
| Network admin (from the registry) | Revoke any record; pause; unpause. | Create, edit or reinstate records; free a uniqueness key. |
| Guardian (from the registry) | Pause. | Unpause; revoke; anything else. |
| Anyone | Read every view, also while paused. | Call `verify` unless registered as consumer. |

#### Main functions

Consumer:

- `verify(claim, attestations)` verifies a claim and on PASS writes the record and returns `(PASS, recordId, uniquenessKey, "PASS")`; on FAIL returns `(outcome, 0, uniquenessKey, reason)` (the key is zero when check 1 fails). Reverts only: `GatePaused`, `NotConsumer(appId, caller)`, `TooManyAttestations(given, max)`.

Application owner or network admin:

- `revoke(recordId, reason)` marks a VALID record `REVOKED`. Refuses, in this order: `RecordNotFound(recordId)`, `NotAuthorizedToRevoke(caller)`, `RecordNotValid(recordId)`.

Guardian or network admin:

- `pause()` stops `verify`. Refuses: `NotAuthorizedToPause(caller)`; `EnforcedPause()` (OpenZeppelin) if already paused.

Network admin:

- `unpause()` resumes `verify`. Refuses: `NotNetworkAdmin(caller)`; `ExpectedPause()` (OpenZeppelin) if not paused.

Views (anyone, also while paused):

- `getRecord(recordId)` returns the full record with `attestorsHash` computed; an empty record (status `NONE`) for an unknown id.
- `getRecordAttestors(recordId)` returns attestors and roles in submission order; empty arrays for an unknown id.
- `isValid(recordId)` is true while the record is `VALID`.
- `recordOf(appId, subject)` returns the record the subject currently holds, VALID or REVOKED; zero if none.
- `recordCount()` returns the number of PASS results since deployment.
- `uniquenessKeyFor(appId, schemaId, factHash)`, `attestationDigest(claim, role, consumer, issuedAt, expiresAt)`, `attestorsHashOf(attestors, roles)`, `recordHash(recordId)`.
- `DOMAIN_SEPARATOR()` (recomputed if the chain id differs from deployment), `eip712Domain()` (ERC-5267, OpenZeppelin), `ATTESTATION_TYPEHASH()`, `RECORD_TYPEHASH()`, `RECORD_VERSION()`, `MAX_ATTESTATIONS()`, `registry()`, `ledger()`, `paused()`.

#### Main events

| Event | Emitted when |
|---|---|
| `ClaimPassed(bytes32 indexed appId, bytes32 indexed subject, bytes32 indexed recordId, bytes32 schemaId, bytes32 povHash, bytes32 uniquenessKey, address consumer)` | A claim passed; the record is stored. The ledger emits `FactClaimed` in the same transaction. |
| `ClaimFailed(bytes32 indexed appId, bytes32 indexed subject, bytes32 schemaId, PoVTypes.Outcome outcome, string reason)` | A claim failed. A FAIL is not stored in contract state; this event is its only trace. |
| `RecordRevoked(bytes32 indexed recordId, bytes32 indexed appId, bytes32 indexed subject, string reason, address by)` | A record was revoked. |
| `Paused(address account)` / `Unpaused(address account)` | Gate paused / resumed (OpenZeppelin). |

A call that reverts (a caller error, or any call while paused) emits nothing and leaves nothing.

#### What cannot change after deployment

- The contract code (not upgradeable).
- `registry` and `ledger` (immutable, set in the constructor; zero reverts `ZeroAddress`).
- The EIP-712 domain name and version, `ATTESTATION_TYPEHASH`, `RECORD_TYPEHASH`, `RECORD_VERSION` (1), `MAX_ATTESTATIONS` (16).
- Every stored record's fields and attestor list; a record's move to `REVOKED` is final.
- The uniqueness keys it claimed.

A new gate means new records, new uniqueness keys in a new ledger, and a new exporter and mirror for export to Ethereum; attestations signed for the old gate do not verify on a new one.

### 4.4 `PoVTypes` (library)

**Source:** `packages/contracts/src/libraries/PoVTypes.sol`. **Runs on:** compiled into the contracts that use it (on EDMA L2 the PoV core and the applications; on Ethereum the mirror and the example escrow). It has no deployed address and no executable code.

#### Purpose

`PoVTypes` defines the shared vocabulary of the PoV core: claim, attestation, schema, record, verdict and attestor information. The core is generic; applications give meaning to `appId`, `subject` and `schemaId`.

#### Constant

| Name | Value | Meaning |
|---|---|---|
| `MAX_ATTESTATIONS` | 16 | Most attestations in one claim; therefore also the most required roles and the highest `minAttestations` a schema may have. |

#### Enums

`Outcome`, the gate's verdict (numeric value in ABI encoding in parentheses):

| Value | Meaning |
|---|---|
| `PASS` (0) | Every check passed. |
| `FAIL_INCOMPLETE` (1) | Schema missing or inactive; shared fact type not allowed for the application; too few attestations; a required role not covered. |
| `FAIL_SIG` (2) | Bad signature (or one made for another consumer); signer not admitted in the application, or not network-approved for a shared fact type; role not held. |
| `FAIL_CONFLICT` (3) | Same attestor twice, or two attestors of the same organisation. |
| `FAIL_DUPLICATE` (4) | The subject already has a VALID record, or the uniqueness key was ever claimed. |
| `FAIL_STALE` (5) | Attestation not yet valid, expired, older than the schema allows, or dated before the attestor's active period. |
| `FAIL_PENDING_FUNDS` (6) | Reserved for applications. The gate never returns it. |
| `FAIL_REVOKED` (7) | Attestor suspended or revoked, in the application or network-wide. |

`RecordStatus`: `NONE` (0, no such record), `VALID` (1), `REVOKED` (2).

`AttestorStatus`: `NONE` (0, not admitted in this application), `ACTIVE` (1), `SUSPENDED` (2), `REVOKED` (3).

#### Structs

`Claim`: what is verified. Every field is covered by each attestor's signature.

| Field | Type | Content |
|---|---|---|
| `appId` | `bytes32` | the application space |
| `subject` | `bytes32` | application-defined identifier of the event being proven |
| `schemaId` | `bytes32` | the schema, within the application, the claim must satisfy |
| `povHash` | `bytes32` | hash of the normalised evidence; documents stay off-chain |
| `factHash` | `bytes32` | hash of the fact pattern; with the schema it gives the uniqueness key |

`Attestation`: one attestor's statement, as passed to `verify`.

| Field | Type | Content |
|---|---|---|
| `attestor` | `address` | the signing key |
| `role` | `bytes32` | the role it signs as |
| `issuedAt` | `uint64` | start of validity, Unix seconds (written by the signer) |
| `expiresAt` | `uint64` | end of validity, Unix seconds |
| `signature` | `bytes` | EIP-712 signature (65-byte ECDSA; a malformed one is a `FAIL_SIG` verdict, not a revert) |

The consumer is not a field: it is the caller of `verify`, and it is part of the signed data.

`Schema`: the rules a claim must meet, owned by an application.

| Field | Type | Rule |
|---|---|---|
| `requiredRoles` | `bytes32[]` | 1 to 16, non-zero, distinct; each covered by a distinct attestation |
| `minAttestations` | `uint32` | ≥ `requiredRoles.length` and ≤ 16 |
| `maxAgeSeconds` | `uint32` | ≥ 60; an attestation is stale when `block.timestamp > issuedAt + maxAgeSeconds` |
| `factType` | `bytes32` | non-zero; kind of fact, for example `keccak256("BILL_OF_LADING")` |
| `purpose` | `bytes32` | non-zero; use of the fact, for example `keccak256("ON_BOARD")`; a fact can back one record per purpose |
| `globalFact` | `bool` | `true`: uniqueness shared by all applications (network-controlled); `false`: local to the application |
| `active` | `bool` | set to `true` by `setSchema` whatever is passed; `false` after `deactivateSchema` |

`Record`: the permanent result of a PASS. Fields `recordId`, `appId`, `subject`, `schemaId`, `povHash`, `factHash`, `uniquenessKey`, `attestorsHash`, `consumer`, `verifiedAt` (`uint64`), `status` (`RecordStatus`). Content as in 4.3.

`Result`: what `verify` returns. Fields `outcome` (`Outcome`), `recordId` (zero on FAIL), `uniquenessKey`, `reason` (`"PASS"` or an `E_*` code).

`AttestorInfo`: an attestor as seen from one application (returned by `PoVRegistry.getAttestor`). Fields `orgId` (organisation identity, for example a hash of the LEI; never zero for an admitted key), `status` (`AttestorStatus` in this application), `networkSuspended`, `admittedAt`, `passCount`, `failCount`, `reversalCount`.

### 4.5 `PoVExporter`

**Status.** Built and tested locally. Not deployed on any public network. Its address, when it exists, is read from `deployments/<network>/addresses.json` (`export.exporter`).

**Purpose.** `PoVExporter` sends PoV records from EDMA L2 to Ethereum. It reads a record from the PoV gate (`PoVGate`) and sends it, through the rollup's own messenger, to the `PoVMirror` contract on Ethereum (section 4.6). It can also send a record's current status (for example a revocation) and its attestor list. It cannot send anything the gate does not hold.

**Where it runs.** EDMA L2.

**How it works.**

The exporter calls `sendMessage` on the rollup's `L2CrossDomainMessenger` (an OP Stack predeploy). On an OP Stack chain such a message is a withdrawal: nothing happens on Ethereum until somebody proves the withdrawal against a proposed L2 output and, after the rollup's delays, finalizes it there. The exporter does not do this. The caller, the relayer, the keeper or anyone else must (see "Notes" below). The messenger records the exporter as the message's sender; on Ethereum the mirror checks exactly that.

There are three message kinds:

| Exporter function | Message delivered to the mirror | `minGasLimit` floor | Carries a nonce |
|---|---|---|---|
| `exportRecord(recordId, minGasLimit)` | `receiveRecord(record, version, recordHash, nonce)` | `MIN_RECORD_GAS_LIMIT` = 2,200,000 | yes |
| `exportStatus(recordId, minGasLimit)` | `receiveStatus(recordId, status, nonce)` | `MIN_STATUS_GAS_LIMIT` = 250,000 | yes |
| `exportAttestors(recordId, minGasLimit)` | `receiveAttestors(recordId, attestors, roles)` | `ATTESTORS_BASE_GAS_LIMIT` + `ATTESTOR_GAS_LIMIT` × n = 200,000 + 335,000 × n, for a record with n attestors | no |

- `exportRecord` sends the whole `PoVTypes.Record` as the gate returns it (ten fixed fields plus the current status), the gate's `RECORD_VERSION` (1), the gate's `recordHash(recordId)`, and a nonce. VALID and REVOKED records can both be exported. It can be called again for the same record at any time; each call is a new message with the next nonce.
- `exportStatus` sends only the record's current status on the gate (VALID or REVOKED). It is the cheap way to carry a revocation. It works only for a record that was exported with `exportRecord` before. It can be called any number of times; the status need not have changed.
- `exportAttestors` sends the record's attestor list (`IPoVGate.getRecordAttestors`): who signed, and in which role, in submission order. It is optional: every mirrored record already commits to the list through its `attestorsHash` field. It works only for a record that was exported before. It does not count as a nonce message.

**Nonce.** For each record the exporter keeps a counter. Each `exportRecord` or `exportStatus` of that record increases it by one (first message: 1), and the message carries it. The mirror uses the nonce to ignore a VALID status that is older than one it already holds. `exportCount(recordId)` returns the counter; `lastExportedStatus(recordId)` returns the status carried by the latest message.

**Gas floor and ceiling.** `minGasLimit` is the gas the L1 messenger must give the mirror's call when it relays the message. All three functions refuse a value below the floor of the message kind (`GasLimitTooLow`) or above `MAX_GAS_LIMIT` = 10,000,000 (`GasLimitTooHigh`).

- The floors exist because a message relayed with too little gas fails on Ethereum (it can then be replayed with more gas, but somebody has to do it). They were sized for Ethereum after the Amsterdam fork (EIP-8037, which charges about 88,000 more gas for each storage slot written for the first time), with the rule "floor at least 1.5 × the worst case measured on a local post-Amsterdam L1" (decision D-27). Measured worst cases: `receiveRecord` 1,443,929 gas (first record of a subject); `receiveStatus` 117,146 (a status that arrives before its record); `receiveAttestors` 342,348 for one attestor and 3,659,803 for 16.
- `MIN_ATTESTORS_GAS_LIMIT` = 200,000 + 16 × 335,000 = 5,560,000 is the floor for the longest list the gate allows (`MAX_ATTESTATIONS` = 16) and is enough for any record. `minAttestorsGasLimit(recordId)` returns the floor for a given record (for an unknown record: the base, 200,000).
- The ceiling exists because a withdrawal whose gas limit one L1 transaction cannot carry could never be finalized. At 10,000,000 the finalizing transaction needs about 10.9 million gas, below Ethereum's per-transaction cap of 16,777,216 (EIP-7825).
- On L2 a higher `minGasLimit` costs nothing extra. On Ethereum the finalizing transaction must carry a gas limit of at least about `minGasLimit` × (64/63)² + 300,000.

**Revocations do not travel by themselves.** The gate does not call the exporter. When a record is revoked on L2, nothing is sent until somebody calls `exportStatus` (or `exportRecord`) for it. `isStatusStale(recordId)` returns true when the record was exported and the status carried by the latest message differs from the gate's current status, that is, when a revocation has not been sent yet. It returns false for a record that was never exported and for an unknown id. It compares with what was sent from L2; it cannot tell whether the message has arrived on Ethereum. For that, compare `PoVMirror.lastNonce(recordId)` on Ethereum with `exportCount(recordId)` on L2.

**Roles.**

| Role | Can | Cannot |
|---|---|---|
| Network admin of the gate's registry (`IPoVGate.registry().networkAdmin()`, read at the time of the call) | Call `setMirror` once, while the mirror is not set. | Change the mirror after it is set; export anything on anyone's behalf with special rights; stop, pause or change the exporter. |
| Anyone | Call `exportRecord`, `exportStatus`, `exportAttestors` for any record that meets their conditions, and pay the L2 gas. | Send a record or status the gate does not hold; change a record's content. |

After `setMirror` nobody has any power over the exporter. It has no owner, no pause and no upgrade.

**Main functions.**

*Network admin of the registry (once):*

- `setMirror(mirror)`: fixes the address of the `PoVMirror` on Ethereum. Reverts `NotNetworkAdmin(caller)` for any other caller, `MirrorAlreadySet` if already set, `ZeroAddress` for the zero address. Nothing on L2 can check the address: the caller must pass a mirror whose `EXPORTER()` is this exporter, on this rollup's L1. A wrong address cannot be corrected; the remedy is a new exporter and a new mirror.

*Anyone:*

- `exportRecord(recordId, minGasLimit)` returns the nonce. Reverts `MirrorNotSet` before `setMirror`, `GasLimitTooLow` / `GasLimitTooHigh` outside [2,200,000, 10,000,000], `RecordNotFound(recordId)` if the gate holds no such record.
- `exportStatus(recordId, minGasLimit)` returns the nonce. Reverts `MirrorNotSet`, `GasLimitTooLow` / `GasLimitTooHigh` outside [250,000, 10,000,000], `RecordNotExported(recordId)` if `exportRecord` was never called for the record.
- `exportAttestors(recordId, minGasLimit)`. Reverts `MirrorNotSet`, `RecordNotExported(recordId)`, `GasLimitTooLow` / `GasLimitTooHigh` outside [`minAttestorsGasLimit(recordId)`, 10,000,000]. If this message is relayed on Ethereum before the record's own message, it fails there and must be replayed later.

*Views:* `exportCount(recordId)`, `lastExportedStatus(recordId)`, `isStatusStale(recordId)`, `minAttestorsGasLimit(recordId)`, `mirror()`, `GATE()`, `MESSENGER()`, and the constants `MIN_RECORD_GAS_LIMIT`, `MIN_STATUS_GAS_LIMIT`, `ATTESTORS_BASE_GAS_LIMIT`, `ATTESTOR_GAS_LIMIT`, `MIN_ATTESTORS_GAS_LIMIT`, `MAX_GAS_LIMIT`.

**Events.**

| Event | When |
|---|---|
| `MirrorSet(mirror)` | `setMirror` succeeded. |
| `RecordExported(recordId, recordHash, status, nonce, sender)` | `exportRecord` sent a message. |
| `StatusExported(recordId, status, nonce, sender)` | `exportStatus` sent a message. |
| `AttestorsExported(recordId, attestorsHash, count, sender)` | `exportAttestors` sent a message. `attestorsHash` equals the record's `attestorsHash`. |

**What cannot change after deployment.** The gate (`GATE()`) and the L2 messenger (`MESSENGER()`) are immutable. The mirror address is set once and is then fixed. The gas floors and the ceiling are constants. If Ethereum raises the price of state again, the floors must be re-measured, and changing them means deploying a new exporter and mirror.

### 4.6 `PoVMirror`

**Status.** Built and tested locally; records, attestor lists of up to 16 entries and revocations were carried through the real OP Stack messenger and portal on two local chains with withdrawal clocks of seconds. Not deployed on any public network. Its address, when it exists, is read from `deployments/<network>/addresses.json` (`export.mirror`).

**Purpose.** `PoVMirror` holds, on Ethereum, a copy of every PoV record that somebody exported from EDMA L2 through `PoVExporter`, with its latest known status. Any Ethereum contract can read it. It has no owner and no admin, and cannot be upgraded. Its state is determined only by the set of exporter messages that were delivered to it.

**Where it runs.** Ethereum (L1).

**How it works.**

*Authentication.* The mirror has three entry points, `receiveRecord`, `receiveStatus` and `receiveAttestors`. Each accepts a call only if `msg.sender` is the rollup's `L1CrossDomainMessenger` (its proxy, fixed at construction as `MESSENGER()`) and, during that call, `xDomainMessageSender()` on the messenger returns the exporter (`EXPORTER()`). Otherwise it reverts `NotMessenger(caller)` or `NotExporter(xDomainSender)`. The messenger sets the cross-domain sender only while it relays a message that came from L2 through the rollup's portal (or replays such a message). So only messages the exporter actually sent on L2, proven and finalized on Ethereum, can change the mirror. No EDMA key signs anything, and the mirror does not re-verify attestor signatures: it copies the gate's verdict.

*Integrity of a record.* On `receiveRecord` the mirror:

1. requires a status of VALID or REVOKED (`InvalidStatus`) and a nonce of at least 1 (`InvalidNonce`);
2. requires `version` = `RECORD_VERSION` = 1 (`UnsupportedRecordVersion(version)`);
3. recomputes the record hash as `keccak256(abi.encode(RECORD_TYPEHASH, version, L2_CHAIN_ID, L2_GATE, recordId, appId, subject, schemaId, povHash, factHash, uniquenessKey, attestorsHash, consumer, verifiedAt))`, with its own `L2_CHAIN_ID` and `L2_GATE`, and reverts `RecordHashMismatch` if it differs from the hash sent. The hash covers the version and the attestors (through `attestorsHash`) and leaves the status out;
4. on first receipt stores the fields, which never change afterwards; a later message for the same record id with other fields reverts `RecordFieldsMismatch`;
5. on first receipt enforces one claim per uniqueness key on Ethereum: if another record already holds the key it reverts `UniquenessKeyConflict` (this cannot happen while the L2 One-Claim ledger holds);
6. applies the status (rules below).

*Status rules.* VALID is applied only if the message's nonce is higher than every nonce seen for the record. REVOKED is applied whenever it arrives, whatever the nonce, and is never undone, because a revoked record cannot become VALID again on L2. A message whose status is not applied emits `StaleStatusIgnored` (not an error). A status that arrives before the record's fields (`receiveStatus` overtaking `receiveRecord`) is remembered and applies when the fields arrive; until then the record reads as unknown.

*Attestor lists.* `receiveAttestors` is accepted only after the record's fields have arrived (`RecordNotMirrored(recordId)` otherwise; the failed message can be replayed later), only with 1 to `MAX_ATTESTATIONS` (16) entries and as many roles as attestors (`InvalidAttestorList`), and only if `keccak256(abi.encode(attestors, roles))` equals the record's `attestorsHash` (`AttestorsHashMismatch`). The list is stored once; a repeated message changes nothing. A list obtained any other way can be checked the same way against `attestorsHashOf(recordId)`.

*Order of delivery.* Messages may be relayed on Ethereum in any order, more than once (a failed message can be replayed by anyone), or never. Everything the views return depends only on which messages were delivered, not on their order or on repetitions. The one exception is `receivedAt(recordId)`, the Ethereum time of the first delivery of the fields.

*Superseded records.* On L2 a subject (an `appId`, `subject` pair) has at most one VALID record at a time and gets a new record only after the previous one was revoked. So when the mirror holds, for one subject, a record with a higher `verifiedAt` than record R, it can prove by itself that R was revoked on L2, even if R's revocation message never arrived. From that moment `statusOf`, `isValid` and `getRecord` report R as REVOKED, and `isSuperseded(R)` is true. Nothing is written and no event is emitted; `storedStatusOf(R)` still returns the status the delivered messages left.

*Two VALID records in one block: fail closed.* Two records of one subject verified in the same L2 block carry the same `verifiedAt` and do not supersede each other. Call the subject's records with the highest mirrored `verifiedAt` its "top group". If more than one member of the top group has a stored status of VALID, then on L2 all but at most one of them were revoked, and the mirror cannot tell which. In that case `statusOf`, `isValid` and `getRecord` report every stored-VALID member of the top group as REVOKED for as long as that holds. `isSuperseded` stays false for them and `storedStatusOf` still says VALID. When the missing revocations arrive and exactly one stored-VALID member is left, that one reads VALID again. This is the only case in which a record the mirror reported REVOKED can later read VALID. It never happens to a record whose own revocation was delivered or that is superseded. While the group is ambiguous, the record that is in fact VALID on L2 also reads REVOKED: the mirror gives up availability for safety until somebody delivers the missing revocation.

*What `isValid` and `recordOf` return.*

- `statusOf(recordId)` returns NONE while the record is not known, otherwise VALID or REVOKED, with the two rules above applied. `isValid(recordId)` is true only if `statusOf` is VALID: the record is known, no revocation of it was delivered, no later record of its subject is mirrored, and no other record of its subject with the same `verifiedAt` is stored as VALID.
- `recordOf(appId, subject)` returns the record the mirror holds for a subject, or zero if none is mirrored. Rule: (1) take the subject's mirrored records with the highest `verifiedAt`; (2) if exactly one of them is VALID on the mirror, return it; (3) otherwise (all REVOKED, or several VALID) return the one with the numerically lowest record id. It never names a superseded record, but it can name a REVOKED one, so always check the status of what it returns. A consumer that acts on one subject should require both `isValid(recordId)` and `recordOf(appId, subject) == recordId`.
- Known limit of `recordOf`: if a subject's last record is REVOKED and an earlier record of the same subject was verified in the same L2 block (verify, revoke, verify again and revoke again, all in one block), the mirror cannot tell which was created last and returns the lower id, which may be the earlier one. Both are REVOKED records of the right subject. A consumer that knows the record id should use it.

*Delay and pause.* The mirror is always behind L2: a record or a revocation appears only after it was exported, proven, finalized and relayed (see the 7-day fact in the notes below). While the rollup's L1 contracts are paused, `L1CrossDomainMessenger.relayMessage` reverts and no message reaches the mirror, revocations included. The mirror gives no sign of this. A consumer that pays out on VALID should also read `paused()` on the address `MESSENGER()` returns and refuse to act while it is true.

**Roles.**

| Role | Can | Cannot |
|---|---|---|
| `L1CrossDomainMessenger` relaying a message whose L2 sender is `EXPORTER()` | Call `receiveRecord`, `receiveStatus`, `receiveAttestors`. | Store fields that do not hash to the record hash under this mirror's chain id and gate; change stored fields; undo a REVOKED status; store a second record for a uniqueness key. |
| Anyone else | Read every view. Relay or replay messages through the messenger (the messenger, not the caller, is what the mirror sees). | Call the entry points directly. |

There is no owner, admin, pauser or upgrade path.

**Main functions.**

*Message entry points (the L1 messenger only, for messages of the exporter only):*

- `receiveRecord(record, version, recordHash, nonce)`: stores a record on first receipt and applies its status. Reverts `NotMessenger`, `NotExporter`, `InvalidStatus`, `InvalidNonce`, `UnsupportedRecordVersion`, `RecordHashMismatch`, `RecordFieldsMismatch`, `UniquenessKeyConflict`.
- `receiveStatus(recordId, status, nonce)`: applies a status. Reverts `NotMessenger`, `NotExporter`, `InvalidStatus`, `InvalidNonce`.
- `receiveAttestors(recordId, attestors, roles)`: stores the attestor list once. Reverts `NotMessenger`, `NotExporter`, `RecordNotMirrored`, `InvalidAttestorList`, `AttestorsHashMismatch`.

*Views for Ethereum contracts:*

| View | Returns |
|---|---|
| `getRecord(recordId)` | The record with its status as `statusOf` reports it; all zero (status NONE) while unknown. |
| `statusOf(recordId)`, `isValid(recordId)` | See above. Use these to decide a payment. |
| `storedStatusOf(recordId)` | The status as the delivered messages left it, without the superseded and fail-closed rules. For indexers and for comparison with the exporter; not for payment decisions. |
| `isSuperseded(recordId)` | True when a record of the same subject with a higher `verifiedAt` is mirrored. |
| `isKnown(recordId)`, `receivedAt(recordId)` | Whether the fields arrived; the Ethereum time of their first arrival (0 if unknown). |
| `recordOf(appId, subject)` | See above. |
| `claimedBy(uniquenessKey)` | The record that holds a uniqueness key, valid or revoked; zero if none is mirrored. Zero means "not exported yet", not "free". |
| `recordHashOf(recordId)`, `attestorsHashOf(recordId)`, `recordVersionOf(recordId)` | The gate's record hash, the attestor commitment, the record format version; zero while unknown. |
| `getRecordAttestors(recordId)`, `attestorsKnown(recordId)` | The attestor list (empty until received) and whether it was received. |
| `lastNonce(recordId)` | The highest exporter nonce received; can be non-zero before the record is known. |

*Configuration (immutable):* `MESSENGER()`, `EXPORTER()`, `L2_CHAIN_ID()`, `L2_GATE()`, `RECORD_TYPEHASH()`, `RECORD_VERSION()` (1), `MAX_ATTESTATIONS()` (16).

**Events.**

| Event | When |
|---|---|
| `RecordMirrored(recordId, recordHash, appId, subject, schemaId, uniquenessKey, status, nonce)` | The fields of a record were stored (once per record). |
| `StatusMirrored(recordId, previousStatus, newStatus, nonce)` | The stored status changed (`previousStatus` is NONE the first time). |
| `AttestorsMirrored(recordId, attestorsHash, count)` | The attestor list was stored (once per record). |
| `StaleStatusIgnored(recordId, nonce, lastNonce)` | An authentic message carried a status that was not applied because it was older than, or the same as, what the mirror holds. |

No event is emitted when a record starts to read REVOKED because it is superseded or because its top group is ambiguous. An indexer that follows `StatusMirrored` alone must apply both rules itself on every `RecordMirrored` of the subject.

**What cannot change after deployment.** Everything: the messenger, the exporter, the L2 chain id and the gate are immutable, and there is no admin. A mirror is bound to one L2 chain id and one gate for ever. A new gate, a new chain id (devnet 741, planned testnet 7410, planned mainnet 7411) or a wrong constructor value requires a new exporter and a new mirror. Stored fields never change, and a delivered REVOKED status is final.

**How an Ethereum contract reads the mirror (example only).** The repository contains `PoVGatedEscrowExample` (`src/export/examples/PoVGatedEscrowExample.sol`), marked "example only, not for production" and not audited. It is an escrow that pays its balance to a beneficiary when the mirror reports a VALID record for a given application, subject and schema. Its `release(recordId)` shows the pattern to copy: read the record from the mirror by id (never trust fields from the caller); require it to be known and VALID; compare application, subject and schema; require `recordOf(appId, subject) == recordId`; use each record once; wait `releaseDelay` seconds after `receivedAt(recordId)`; refuse while the L1 messenger is paused (`EscrowMessengerPaused`); pay only before `refundAfter`, after which only the depositor's `refund` pays. Even with these steps, a record revoked on L2 too late for the revocation to arrive before the release still pays. An integration that cannot accept that needs a stronger mechanism, such as a dispute period with a challenger or a reversible payout.

### 4.7 `EDSD` (USDvf)

**Source:** `packages/contracts/src/settlement/EDSD.sol`, `packages/contracts/src/interfaces/IEDSD.sol`.
**Address:** `contracts.EDSD` in `deployments/<network>/addresses.json`.

#### Purpose

USDvf ("USD Verified") is the settlement token of EDMA L2: an ERC-20 with 6 decimals, name "USD Verified", symbol "USDvf". The contract is named `EDSD` in code. USDvf is created only when a buyer's payment for a trade order has been received off-chain, and it leaves circulation only by redemption (a payout in dollars made off-chain by EDMA) or by the cancellation of an unpaid milestone.

Two properties distinguish it from a plain ERC-20:

- **Locked balances.** Newly minted USDvf sits in the supplier's wallet but cannot move until the milestone it pays for is settled.
- **Closed loop at launch (decision D-30).** While the token is closed, only addresses the admin has admitted as participants can receive it. It cannot be bridged to Ethereum. The only way out is redemption. Opening is a later, one-way admin action.

#### Where it runs

On EDMA L2 only. An Ethereum representation (`L1EDSD`) is built and tested, but it is not deployed while the token is closed. Nothing in this section applies to Ethereum.

#### How it works

**Free and locked balance.** A locked balance is real tokens in the holder's wallet: `balanceOf(holder)` includes it, and `lockedOf(holder)` says how much of it cannot move. The free balance is `balanceOf − lockedOf` (`freeBalanceOf(holder)`). Every debit (a `transfer`, a `transferFrom`, a burn, a redemption escrow, a fee taken at release) must leave the balance at or above the locked amount. Otherwise the call reverts with `InsufficientFreeBalance(holder, free, needed)`. A holder with nothing locked gets OpenZeppelin's `ERC20InsufficientBalance` instead, as with any ERC-20, so an integrator must expect either error. The rule is enforced in the one internal function every movement passes through. It therefore also covers allowances, the standard bridge and contracts that pull tokens.

**Controllers and locks.** Only an account holding `CONTROLLER_ROLE` can create USDvf. In a deployment this is `TradeSettlement` (section 4.8). A controller works with three functions:

- `mintLocked(holder, lockId, amount, paymentRef)` mints `amount` to `holder` and locks it at once. The lock is filed under the pair (calling controller, `lockId`). The payment reference must be non-zero; it is emitted in `LockedMint`. This is the only way USDvf is created.
- `release(lockId, feeRecipients, feeAmounts)` unlocks the whole lock, then transfers each fee from the holder to its recipient. It returns the net amount that stays free in the holder's wallet. A fee recipient cannot be the zero address, the token contract or the lock's holder (`FeeRecipientIsHolder`). The sum of fees cannot exceed the lock amount (`FeesExceedAmount`). A zero fee entry is skipped.
- `reclaim(lockId, refundRef)` burns the whole locked amount. It is used when a milestone or an order is cancelled. The refund to the buyer is made off-chain under `refundRef`, which must be non-zero.

A lock has the states NONE, LOCKED, RELEASED and RECLAIMED. Only a LOCKED lock can be released or reclaimed, and only by the controller that minted it. The same `lockId` under two controllers names two unrelated locks, so one controller can never release, reclaim or block another's lock. `getLock(controller, lockId)` reads a lock; `lockedByController(controller)` is the sum of a controller's LOCKED locks. There is no admin function that releases a lock: free USDvf comes only from a controller's `release`.

**Retired controllers.** Locks are bound to the controller's address. If `CONTROLLER_ROLE` is revoked from a settlement contract while it still has open locks, nobody can release or reclaim them through it. The rule for operators is therefore: a settlement contract keeps the role until `lockedByController(contract)` is zero. If that rule was broken, there are two ways out, and they exclude each other:

1. Grant the role back to the same contract.
2. Burn the stranded locks one by one with `reclaimFor(controller, lockId, refundRef)`, a default-admin function. It works only while `controller` does not hold the role (`ControllerStillActive` otherwise). It burns exactly like `reclaim` and emits the same `Reclaimed` event. The first `reclaimFor` on a controller retires it for good: `isRetiredController(controller)` becomes true, `ControllerRetiredForGood` is emitted once, and `grantRole(CONTROLLER_ROLE, controller)` reverts with `ControllerRetired` from then on.

**Participant list and closed loop.** The token is deployed closed (`transfersOpen()` is false). While closed, any movement whose recipient is not a participant reverts with `RecipientNotParticipant(to)`. This applies to `transfer`, `transferFrom` (also for a zero amount), each non-zero fee paid at `release`, the mint inside `mintLocked`, and any pull by another contract, including the `L2StandardBridge` and `BurnReserve`. Three movements are exempt:

- burns (`reclaim`, `reclaimFor`, the burned part of `settleRedemption`; the redemption fee it transfers to the fee recipient is not exempt);
- the redemption escrow into the token contract (`requestRedemption`);
- the return of escrowed USDvf by `rejectRedemption`, which always goes back to the holder who asked, participant or not.

The sender is never checked. A removed participant keeps its balance and its locks; its locks can still be released (the net stays in its wallet) or reclaimed; it can pay a participant and redeem; it can no longer receive. In short: a participant can receive, anyone who was a participant when it received can hold, and the way out is redemption.

The default admin keeps the list with `admitParticipant`, `admitParticipants`, `removeParticipant` and `removeParticipants`. These are idempotent; `ParticipantSet(account, admitted)` is emitted only when the status changes; a batch is all or nothing. The zero address, the token contract and the OP Stack predeploy range `0x4200000000000000000000000000000000000000` to `0x42000000000000000000000000000000000007ff` (which contains the `L2StandardBridge`) can never be admitted (`ParticipantNotAllowed`). While the token is closed, nothing can therefore be bridged to Ethereum. The list cannot be enumerated on-chain; it is reconstructed from `ParticipantSet` events. `isParticipant(account)` answers for one address.

What this means for integrators:

- a supplier must be admitted before its order is funded, otherwise `fundOrder` reverts;
- the fee treasury and `BurnReserve` must be participants (the deploy script admits both), otherwise `settle` reverts;
- a buyback counterparty must be admitted before `BurnReserve.openBuyback` can send to it;
- a company that only wants to receive USDvf from a participant must itself be admitted first.

**Opening (later).** `openTransfers()` (default admin) ends the closed loop. It is one-way: a second call reverts `TransfersAlreadyOpen`, and no function closes the token again. It emits `TransfersOpened(by)` and works while paused. Afterwards the participant list is not read, and free USDvf can be sent to any address except the token contract. The legal and operational conditions for opening are outside this guide; an integrator must take its own advice.

**Transfer to the token contract is blocked.** USDvf can never be sent to, minted to, or paid as a fee to the `EDSD` contract's own address (`InvalidRecipient`), before or after opening. The only exception is the escrow made by `requestRedemption`.

**Redemption escrow.** A holder of free USDvf redeems in three steps:

1. *Request.* The holder calls `requestRedemption(amount, payoutRef)`. `amount` and `payoutRef` must be non-zero. If a holder verifier is set, the caller must pass it. The whole amount moves from the holder's free balance into the token contract (escrow). The redemption fee is fixed now and stored in the request (`getRedemption(id).fee`): `CentMath.fee(amount, redemptionFeeBps())`, the rate applied to the amount and rounded half up to the cent, or zero when the holder is the fee recipient. A later change of the rate does not change it. The request gets an id (ids start at 1) and the state PENDING, and `pendingRedemptions` rises by the whole amount.
2. *Settle.* After paying out off-chain, a key with `REDEEMER_ROLE` calls `settleRedemption(id)`. `amount − fee` of the escrow is burned and the fee is transferred to the fee recipient set at that moment; `totalRedeemed` rises by `amount − fee`, `totalRedemptionFees` by the fee.
3. *Reject.* If the payout cannot be made, the redeemer calls `rejectRedemption(id, reason)`. The whole escrowed amount returns to the holder as free balance; no fee is charged. This works while paused.

**Redemption fee (decision D-37).** The default admin sets a rate of at most 1% (`MAX_REDEMPTION_FEE_BPS` = 100 basis points) and a recipient with `setRedemptionFee(bps, recipient)`. Both are zero at deployment, and with a zero rate redemption works exactly as described without a fee. The fee goes through the token's transfer rule at settlement: while USDvf is closed the recipient must be a participant (the setter checks it, and a recipient removed later makes `settleRedemption` of a request with a fee revert `RecipientNotParticipant` until it is admitted again or the request is rejected). The fee applies to every redemption: the token cannot tell where a unit of USDvf came from. Examples at 0.5%: 356,400.00 → 1,782.00; 100,000.00 → 500.00; 0.01 → 0.00.

A request has no deadline, and the holder cannot withdraw it; it stays PENDING until the redeemer acts. Who is entitled to a payout and at what rate is decided off-chain by EDMA (decision D-22) and is not visible on-chain.

**Holder verifier.** `setHolderVerifier(verifier)` (default admin) sets an optional contract implementing `IHolderVerifier.isVerified(holder)`, called with STATICCALL in `requestRedemption`. Zero clears it. A non-zero address without code reverts with `VerifierNotContract`. It is unset by default (D-22). It gates redemption requests only, never transfers.

**Supply figures.** `totalSupply`, `totalLocked`, `pendingRedemptions`, `totalRedeemed` (burned by settled redemptions), `totalRedemptionFees` (fees of settled redemptions), `totalReclaimed` and `redemptionCount` are public; `totalRedeemed + totalRedemptionFees` is the sum of the amounts of settled redemptions. The contract holds no reserves and proves none. The dollar funds behind USDvf are held off-chain.

**Constants.** `decimals()` = 6. `CONTROLLER_ROLE` = `keccak256("CONTROLLER_ROLE")`, `REDEEMER_ROLE` = `keccak256("REDEEMER_ROLE")`, `PAUSER_ROLE` = `keccak256("PAUSER_ROLE")`. `MAX_DEFAULT_ADMIN_DELAY` = 30 days (section 4.17).

#### Roles

| Role | Can | Cannot |
|---|---|---|
| `DEFAULT_ADMIN_ROLE` (one account; intended to be the admin Safe) | Grant and revoke `CONTROLLER_ROLE`, `REDEEMER_ROLE`, `PAUSER_ROLE`, with immediate effect; `setHolderVerifier`; `setRedemptionFee` (at most 1%); `unpause`; `reclaimFor` on the locks of a controller that no longer holds its role; admit and remove participants; `openTransfers` (once) | Release a lock; burn a lock of a controller still in service; give `CONTROLLER_ROLE` back to a retired controller; admit the zero address, the token or an OP Stack predeploy; close the token again after opening; renounce the role or hand it to the zero address; block one holder's redemption (only the pause stops redemption, for everyone) |
| `CONTROLLER_ROLE` (`TradeSettlement`) | `mintLocked`; `release` and `reclaim` of its own locks | Act on another controller's locks; mint to a non-participant while closed |
| `REDEEMER_ROLE` (EDMA's redemption key) | `settleRedemption`, `rejectRedemption` | Mint; touch locks; move a holder's free balance |
| `PAUSER_ROLE` (guardian key) | `pause` | `unpause`; move anything |
| Any holder | Transfer free balance (only to participants while closed); `approve`; `requestRedemption` | Move a locked balance; send to a non-participant while closed |

The admin can create free USDvf indirectly: it can grant `CONTROLLER_ROLE` to any address at once, and a controller can mint and release. Nothing on-chain prevents this. The deployment must hold the admin in a multisig, give `CONTROLLER_ROLE` only to settlement contracts, and monitor `RoleGranted` events on this contract.

#### Main functions

*Controller (`TradeSettlement`)*

- `mintLocked(holder, lockId, amount, paymentRef)`. Mints and locks. Refuses: `ZeroAddress`, `InvalidRecipient` (holder is the token), `ZeroAmount`, `ZeroLockId`, `ZeroReference`, `LockIdAlreadyUsed`, `RecipientNotParticipant` (closed), `EnforcedPause`.
- `release(lockId, feeRecipients, feeAmounts)` → `net`. Refuses: `LengthMismatch`, `LockNotLocked`, `ZeroAddress`, `InvalidRecipient`, `FeeRecipientIsHolder`, `FeesExceedAmount`, `RecipientNotParticipant` (closed, non-zero fee to a non-participant), `EnforcedPause`.
- `reclaim(lockId, refundRef)`. Burns a lock. Refuses: `ZeroReference`, `LockNotLocked`. Works while paused.

*Holder*

- `transfer`, `transferFrom`, `approve`: standard ERC-20, subject to the free-balance rule, the participant rule while closed, `InvalidRecipient` for the token's own address, and the pause.
- `requestRedemption(amount, payoutRef)` → `redemptionId`. Refuses: `ZeroAmount`, `ZeroReference`, `HolderNotVerified`, `InsufficientFreeBalance` / `ERC20InsufficientBalance`, `EnforcedPause`.

*Redeemer*

- `settleRedemption(redemptionId)`. Burns `amount − fee` of the escrow and transfers the fee to the fee recipient. Refuses: `RedemptionNotPending`, `EnforcedPause`; with a fee also `RecipientNotParticipant` (recipient not a participant while closed) and `ERC20InvalidReceiver` (no recipient set).
- `rejectRedemption(redemptionId, reason)`. Returns the whole escrow, no fee. Refuses: `RedemptionNotPending`. Works while paused.
- `setRedemptionFee(bps, recipient)` (default admin). Refuses: `RedemptionFeeTooHigh(bps, maxBps)` above 100, `ZeroAddress` for a zero recipient with a non-zero rate, `InvalidRecipient` for the token or an OP Stack predeploy, `RecipientNotParticipant` for a non-participant while closed. Works while paused.

*Default admin*

- `admitParticipant(account)`, `admitParticipants(accounts)`. Refuse: `ParticipantNotAllowed`.
- `removeParticipant(account)`, `removeParticipants(accounts)`.
- `openTransfers()`. Refuses: `TransfersAlreadyOpen`.
- `setHolderVerifier(verifier)`. Refuses: `VerifierNotContract`.
- `reclaimFor(controller, lockId, refundRef)`. Refuses: `ControllerStillActive`, `ZeroReference`, `LockNotLocked`. Works while paused.
- `grantRole(CONTROLLER_ROLE, account)` refuses `ControllerRetired` for a retired controller.
- `unpause()`.

*Pauser*

- `pause()`.

*Views*

`lockedOf`, `freeBalanceOf`, `lockedByController`, `isRetiredController`, `getLock(controller, lockId)`, `getRedemption(id)` (holder, amount, payoutRef, state, fee), `isParticipant`, `transfersOpen`, `holderVerifier`, `redemptionFeeBps`, `redemptionFeeRecipient`, `MAX_REDEMPTION_FEE_BPS`, `totalLocked`, `totalRedeemed`, `totalRedemptionFees`, `totalReclaimed`, `pendingRedemptions`, `redemptionCount`, `paused`.

#### Main events

`LockedMint(lockId, holder, amount, paymentRef, controller)`, `Released(lockId, holder, gross, feeTotal, net, controller)`, `Reclaimed(lockId, holder, amount, refundRef, controller)`, `RedemptionRequested(redemptionId, holder, amount, fee, payoutRef)`, `RedemptionSettled(redemptionId, holder, burned, fee)`, `RedemptionRejected(redemptionId, holder, amount, reason)`, `ParticipantSet(account, admitted)`, `TransfersOpened(by)`, `HolderVerifierSet(verifier)`, `ControllerRetiredForGood(controller)`, `RedemptionFeeSet(bps, recipient)`, plus the ERC-20 `Transfer` / `Approval`, OpenZeppelin `Paused` / `Unpaused` and the role events. `lockId` is unique per controller, not globally: index locks by (controller, lockId).

#### Pause behaviour

| Reverts with `EnforcedPause` | Still works |
|---|---|
| `transfer`, `transferFrom`, `mintLocked`, `release`, `requestRedemption`, `settleRedemption` | `reclaim`, `reclaimFor` (an order can be unwound); `rejectRedemption` (escrow goes back); `approve`; role administration; the participant list; `openTransfers`; `setRedemptionFee`; all views |

The pause is checked before the participant rule, so a paused, closed token reports `EnforcedPause`. A paused token also stops every contract that moves USDvf: `TradeSettlement.fundOrder` and a passing `settle`, and `BurnReserve.openBuyback`, `cancelBuyback` and `sweepAfterCap`.

#### What cannot change after deployment

The contract is not upgradeable. Fixed for good: the name, symbol and 6 decimals; the free-balance rule; the binding of locks to their controller; the pause exemptions; the predeploy range that can never be admitted; the rule that nothing can be sent to the token contract except the redemption escrow; and the absence of an admin release. Once `openTransfers` has been called, the closed loop cannot come back. Fixed as well: the maximum redemption fee of 1%, and the rule that a fee is fixed at request and charged only at settlement. Changeable by the admin at any time: role holders, the participant list (while closed), the holder verifier, the redemption fee rate and recipient, and the pause state.

### 4.8 `TradeSettlement`

**Source:** `packages/contracts/src/settlement/TradeSettlement.sol`, `packages/contracts/src/interfaces/ITradeSettlement.sol`.
**Address:** `contracts.TradeSettlement` in `deployments/<network>/addresses.json`.

#### Purpose

`TradeSettlement` pays a supplier for a trade order in milestones. The whole order is funded at once as locked USDvf in the supplier's wallet, one lock per milestone. Each milestone is released by one transaction that verifies the evidence through the Proof-of-Verification (PoV) gate and, if it passes, releases that milestone's USDvf minus the protocol fee. No operator or admin function releases USDvf: the only way from locked to free is `settle` with a PASS.

It also holds **market orders** for the marketplace: orders with explicit whole-cent milestone amounts, sub-supplier allocations paid out of the milestone's lock at settlement, approvals bound to the organisations the order names, an arbiter path for frozen milestones and term changes. This section describes ordinary orders and notes where market orders differ; section 11.9 is the integrator's guide to market orders. The code of the market functions is in `TradeSettlementMarket` (`packages/contracts/src/settlement/TradeSettlementMarket.sol`), a module that the `TradeSettlement` constructor creates and that runs only by DELEGATECALL from it, on its storage (`TradeSettlementStorage.sol`) and at its address; its address is `marketModule()`, and called directly it reverts `OnlyDelegateCall()`.

#### Where it runs

On EDMA L2. It holds no USDvf itself. It holds `CONTROLLER_ROLE` on `EDSD` and is a registered consumer of one PoV application (`appId`).

Constructor: `TradeSettlement(gate, edsd, feeRouter, appId, admin, adminDelay, treasury, burnReserve)`. The gate, the registry (read from the gate), `EDSD`, the fee router, the application id and the fee code (`FeeRouter.FEE_MILESTONE`) are immutable.

#### How it works

**Order lifecycle.**

| Order status | Meaning | Reached by |
|---|---|---|
| CREATED | Schedule fixed; nothing minted. | `createOrder` |
| FUNDED | Every milestone is locked USDvf in the supplier's wallet; fee terms fixed. | `fundOrder` |
| COMPLETED | No milestone is PENDING and at least one settled. Final. | the last `settle`; or `cancelMilestone` on the last PENDING milestone when at least one settled |
| CANCELLED | Cancelled by the operator. Final. | `cancelOrder` (from CREATED or FUNDED, also when some milestones have settled); or `cancelMilestone` on the last PENDING milestone when none settled |

| Milestone status | Meaning |
|---|---|
| PENDING | Not yet paid. Can be frozen (`frozen = true`). |
| SETTLED | Released by `settle`; carries a PoV record id and a receipt id. Final. |
| CANCELLED | Its lock was burned (or had already been burned by `reclaimFor`). Final. |
| REPLACED | Market orders only: replaced by `amendMilestones`; its lock was burned under the amendment reference. Final. |

An order id can be used once, in any state.

**Setup.** The operator calls `createOrder(orderId, supplier, corridorId, totalValue, milestones)`. Each `MilestoneInput` has a `milestoneId`, a `weightBps` and a `schemaId`. The rules:

- 1 to 32 milestones (`MAX_MILESTONES` = 32), ids non-zero and distinct, every weight above zero, weights summing to exactly 10,000;
- every schema active in the PoV registry for this application and a shared-fact (`globalFact`) schema;
- `totalValue` above zero and at most `type(uint160).max`;
- the supplier is not zero, not the current treasury or burn reserve, and not a system contract (the OP Stack predeploy range, the `EDSD` contract, or `TradeSettlement` itself).

Tranche amounts are fixed at creation: `amount_i = totalValue × weight_i / 10000`, rounded down, for every milestone except the last, which takes the remainder. The amounts therefore sum to `totalValue` exactly. A zero tranche reverts. No function changes the schedule, supplier, total or schemas afterwards. `createOrder` does not check that the supplier is a USDvf participant.

**Funding.** After the buyer's payment has arrived off-chain, the operator calls `fundOrder(orderId, paymentRef)`. For each milestone, it calls `EDSD.mintLocked(supplier, subjectOf(orderId, milestoneId), amount, paymentRef)`. The lock id is `subjectOf(orderId, milestoneId)` = `keccak256(abi.encode(orderId, milestoneId))`, which is also the milestone's PoV subject. There is no partial funding. While USDvf is closed, the supplier must be a participant, otherwise the call reverts with `RecipientNotParticipant` and nothing is minted. That the money was in fact received is the operator's statement; nothing on-chain proves it.

**Fee terms fixed at funding.** `fundOrder` also copies, from the fee router, the rate and the cumulative cap in force for the order's corridor (`FeeRouter.feeTerms`) and each milestone's per-tranche cap (`FeeRouter.trancheCap`). It emits `OrderFeeTermsFixed(orderId, rateBps, cumulativeCapBps)`. Every later `settle` of the order computes its fee from this copy, so a fee change made afterwards does not affect the order. `feeTermsOf(orderId)` returns `(fixed_, rateBps, cumulativeCapBps)`, false and zero until funded. `trancheFeeCapOf(orderId, milestoneId)` returns a milestone's cap.

**Settle.** Anyone may call `settle(orderId, milestoneId, povHash, factHash, attestations)`. It returns `(settled, outcome, receiptId)`. The contract builds the PoV claim from stored data: `appId` is its own, `subject = subjectOf(orderId, milestoneId)`, `schemaId` is the milestone's. The caller supplies only the two hashes and the attestations, which sign those hashes. The verification by the PoV gate happens inside this call. A call ends in one of three ways.

*1. Revert (nothing is recorded):*

| Condition | Error |
|---|---|
| `TradeSettlement` paused | `EnforcedPause` |
| Unknown order or milestone | `OrderNotFound`, `MilestoneNotFound` |
| Order CANCELLED | `OrderIsCancelled` |
| Milestone SETTLED, CANCELLED or REPLACED | `MilestoneNotPending` |
| The gate is paused, this contract is not a consumer, too many attestations | the gate's error (for example `GatePaused`, `NotConsumer`, `TooManyAttestations`) |
| `EDSD` refuses the release after a PASS | `EDSD`'s error, for example `EnforcedPause`, `FeeRecipientIsHolder`, or `RecipientNotParticipant` when the treasury or the burn reserve is not a participant while closed |
| Defensive checks against a misbehaving dependency | `InvalidFeeQuote`, `ReleaseMismatch`, `GatePassWithoutRecord` |

Because the call is atomic, a revert after the gate passed also undoes the gate's record and the claimed fact.

*2. Recorded rejection (no revert):* `settled = false`, `SettlementRejected(orderId, milestoneId, outcome, reason)` is emitted, and the milestone stays PENDING. `outcome` is a `PoVTypes.Outcome` value; `reason` is a short code string.

| Condition (checked in this order) | Outcome | Reason |
|---|---|---|
| Order is not FUNDED (still CREATED) | `FAIL_PENDING_FUNDS` | `E_ORDER_NOT_FUNDED` |
| Milestone is frozen (for a market order: and not on the arbiter path, section 11.9) | `FAIL_REVOKED` | `E_MILESTONE_FROZEN` |
| The milestone's lock reads RECLAIMED in `EDSD` (burned by `reclaimFor`) | `FAIL_PENDING_FUNDS` | `E_LOCK_RECLAIMED` |
| Market order, milestone not frozen: the attestors' organisations are not exactly the order's client and the milestone's independent organisation (advance milestone: the client alone) | `FAIL_SIG` | `E_APPROVER_MISMATCH` |
| Market order: an ACCEPTED sub-supplier cannot receive USDvf | `FAIL_PENDING_FUNDS` | `E_SUBSUPPLIER_NOT_PARTICIPANT` |
| The gate does not return PASS | the gate's outcome (`FAIL_INCOMPLETE`, `FAIL_SIG`, `FAIL_CONFLICT`, `FAIL_DUPLICATE`, `FAIL_STALE`, `FAIL_REVOKED`) | the gate's reason code |

All but the last are decided before the gate is asked, so no evidence is consumed, no attestor counter moves and no gate event is emitted. A milestone rejected with `E_LOCK_RECLAIMED` can never be paid; the operator cancels it.

*3. Settlement:* `settled = true`. In one transaction:

1. the gate returns PASS and writes its record;
2. the fee is computed with `FeeRouter.computeFee` from the tranche, the order's fixed rate, the milestone's fixed per-tranche cap, the order's fixed cumulative cap, the order total and the fees already charged on the order;
3. the contract writes all its own state: milestone SETTLED with record id, receipt id, fee, treasury share and time; the order's fees and counters; the order COMPLETED if no milestone is left PENDING;
4. `EDSD.release` unlocks the tranche in the supplier's wallet and sends the two fee shares to the treasury and the burn reserve;
5. `MilestoneSettled` is emitted, and `OrderCompleted` if the order completed.

The supplier does not need to be a participant at settlement time, because the net amount does not move; it stays in the supplier's wallet as free USDvf. Example with default fees: a 20,000 USDvf tranche pays a fee of 100 (50 to the treasury, 50 to the burn reserve) and leaves 19,900 free with the supplier.

**Receipt.** `getReceipt(receiptId)` returns a `Receipt` with `receiptId`, `recordId`, `orderId`, `milestoneId`, `corridorId`, `povHash` (read from the gate's record), `supplier`, `trancheGross`, `fee`, `treasuryAmount`, `burnReserveAmount`, `netToSupplier` and `settledAt`. The receipt is rebuilt from data that cannot change after settlement. An unknown id reads as all zero. `receiptId = keccak256(abi.encode(block.chainid, TradeSettlement address, orderId, milestoneId, n))`, where `n` is the receipt counter. The buyer is not recorded on-chain, and nothing links a receipt to the later EDM buyback.

**Freeze.** `setFrozen(orderId, milestoneId, frozen, reason)` freezes or unfreezes a PENDING milestone of a CREATED or FUNDED order. It moves no USDvf. A frozen milestone is rejected by `settle` (`E_MILESTONE_FROZEN`) without consuming evidence. A frozen milestone can be unfrozen or cancelled. A PoV record being revoked does not freeze anything automatically; the operator must call `setFrozen`. In particular, when the record of a settled milestone is revoked, the order's other, open milestones stay settleable by anyone with a PASS for them. The operations tool `revoked-settlements` (and the weekly checks) lists those milestones and can plan their freezing (`--freeze-plan`); see `ops/runbooks/emergency-attestor-compromise.md` step 6.

**Cancellation.**

- `cancelMilestone(orderId, milestoneId, refundRef)` works on a PENDING milestone of a FUNDED order. It calls `EDSD.reclaim`, which burns the locked tranche. If this was the last PENDING milestone, the order becomes COMPLETED (when at least one milestone settled) or CANCELLED.
- `cancelOrder(orderId, refundRef)` on a CREATED order only marks it CANCELLED. On a FUNDED order it reclaims every PENDING milestone (`refundRef` must be non-zero) and leaves settled milestones settled; the order becomes CANCELLED.
- In both, a lock that `EDSD` already reports RECLAIMED is not burned again: the milestone is marked CANCELLED and `MilestoneCancelled` is still emitted.
- The refund to the buyer is made off-chain under `refundRef`. Released USDvf is never taken back: paid milestones stay paid.

**Fee recipients.** The treasury and the burn reserve are set in the constructor and can be changed by the admin with `setTreasury` and `setBurnReserve`. Neither may be zero, the `EDSD` contract, `TradeSettlement` itself, or an OP Stack predeploy. A change applies to every later settlement, including of orders funded earlier. If the admin points a recipient at the supplier of an open order, `settle` of that supplier's milestones reverts (`FeeRecipientIsHolder`) until the admin changes it again; cancelling is not affected.

**Constants.** `MAX_MILESTONES` = 32. Basis points denominator 10,000. `OPERATOR_ROLE` = `keccak256("OPERATOR_ROLE")`, `PAUSER_ROLE` = `keccak256("PAUSER_ROLE")`. Order totals are in USDvf base units (6 decimals).

#### Roles

| Role | Can | Cannot |
|---|---|---|
| `DEFAULT_ADMIN_ROLE` (admin Safe) | Grant and revoke `OPERATOR_ROLE` and `PAUSER_ROLE` (immediate); `setTreasury`, `setBurnReserve`; `unpause`; for market orders `setMaxAdvanceBps`, `setArbitrationSchema` | Release a tranche; change an order's schedule, supplier, total, schemas or fixed fee terms; re-point the gate, `EDSD`, the fee router or `appId`; renounce or hand the role to the zero address |
| `OPERATOR_ROLE` (EDMA operator key) | `createOrder`, `fundOrder`, `setFrozen`, `cancelMilestone`, `cancelOrder`; for market orders `createMarketOrder`, `fundMarketOrder`, `allocate`, `acceptAllocation`, `revokeAllocation`, `amendMilestones` | Release a tranche; pay a sub-supplier outside `settle`; take back released USDvf; change fee terms; change a settled milestone |
| `PAUSER_ROLE` (guardian key) | `pause` | `unpause` |
| Anyone | `settle`; all views | Choose the application, subject or schema of the claim |

The constructor grants only the admin role.

#### Main functions

*Operator*

- `createOrder(orderId, supplier, corridorId, totalValue, milestones)`. Refuses: `ZeroOrderId`, `OrderExists`, `ZeroAddress`, `SupplierIsFeeRecipient`, `SupplierNotAllowed`, `ZeroTotalValue`, `TotalValueTooLarge`, `InvalidMilestoneCount`, `ZeroMilestoneId`, `ZeroWeight`, `DuplicateMilestone`, `SchemaNotActive`, `SchemaNotGlobal`, `ZeroTranche`, `WeightsNotHundredPercent`, `EnforcedPause`.
- `fundOrder(orderId, paymentRef)`. Refuses: `OrderNotFound`, `OrderNotCreated`, `ZeroReference`, the router's `FeeCodeNotActive`, `EDSD`'s `RecipientNotParticipant` (supplier not admitted) or `EnforcedPause`, and its own `EnforcedPause`.
- `setFrozen(orderId, milestoneId, frozen, reason)`. Refuses: `OrderNotFound`, `MilestoneNotFound`, `OrderNotOpen`, `MilestoneNotPending`. Works while paused.
- `cancelMilestone(orderId, milestoneId, refundRef)`. Refuses: `OrderNotFound`, `MilestoneNotFound`, `OrderNotFunded`, `MilestoneNotPending`, `ZeroReference`. Works while paused.
- `cancelOrder(orderId, refundRef)`. Refuses: `OrderNotFound`, `OrderNotOpen`, `ZeroReference` (FUNDED order). Works while paused.
- Market orders (section 11.9): `createMarketOrder(orderId, supplier, corridorId, totalValue, clientOrg, arbiterOrg, groupRef, milestones)`, `fundMarketOrder(orderId, paymentRef, expectedReleaseRateBps, expectedTransferFeeBps)`, `allocate(orderId, milestoneId, subSupplier, amount, accepted, ref)` → `index`, `acceptAllocation(orderId, milestoneId, index, ref)`, `revokeAllocation(orderId, milestoneId, index, reason, ref)` (works while paused), `amendMilestones(orderId, replacement, amendRef, topUpRef)`. `fundOrder` refuses a market order (`UseFundMarketOrder`).

*Anyone*

- `settle(orderId, milestoneId, povHash, factHash, attestations)` → `(settled, outcome, receiptId)`. Errors and rejections as described above.

*Default admin*

- `setTreasury(treasury)`, `setBurnReserve(burnReserve)`. Refuse: `ZeroAddress`, `InvalidRecipient`.
- `setMaxAdvanceBps(bps)` (at most 5000, `AdvanceLimitTooHigh`), `setArbitrationSchema(schemaId)` (0, or an active global schema with one required role and one attestation, `InvalidArbitrationSchema`).
- `unpause()`.

*Pauser*

- `pause()`.

*Views*

`getOrder(orderId)` (supplier, corridor, total, status, fees charged, milestone count, open count, payment reference; the number of settled milestones is not returned: count the milestones of `getMilestoneIds` whose `getMilestone` status is SETTLED), `getMilestone(orderId, milestoneId)`, `getMilestoneIds(orderId)`, `getReceipt(receiptId)`, `feeTermsOf(orderId)`, `trancheFeeCapOf(orderId, milestoneId)`, `subjectOf(orderId, milestoneId)`, `orderCount`, `receiptCount`, `treasury`, `burnReserve`, `gate`, `registry`, `edsd`, `feeRouter`, `appId`. Market orders: `isMarketOrder`, `getMarketOrder`, `getMarketMilestone`, `getAllocations`, `maxAdvanceBps`, `arbitrationSchemaId`, `marketModule`, `FEE_MARKET_RELEASE`, `FEE_TRANSFER`, `MAX_ALLOCATIONS_PER_MILESTONE` (16), `MAX_MARKET_MILESTONES` (64), `MAX_MILESTONE_ENTRIES` (128), `MAX_ADVANCE_BPS_LIMIT` (5000).

#### Main events

`OrderCreated(orderId, supplier, corridorId, totalValue, milestoneCount)`, `OrderFunded(orderId, totalValue, paymentRef)`, `OrderFeeTermsFixed(orderId, rateBps, cumulativeCapBps)`, `MilestoneSettled(orderId, milestoneId, receiptId, recordId, supplier, trancheGross, fee, netToSupplier)`, `SettlementRejected(orderId, milestoneId, outcome, reason)`, `MilestoneFrozen(orderId, milestoneId, frozen, reason)`, `MilestoneCancelled(orderId, milestoneId, amount, refundRef)`, `OrderCancelled(orderId, refundRef)`, `OrderCompleted(orderId)`, `TreasurySet(treasury)`, `BurnReserveSet(burnReserve)`. Market orders add the events listed in section 11.9.

#### Pause behaviour

| Reverts with `EnforcedPause` | Still works |
|---|---|
| `createOrder`, `fundOrder`, `settle` (also for an unfunded order, which would otherwise only be rejected); `createMarketOrder`, `fundMarketOrder`, `allocate`, `acceptAllocation`, `amendMilestones` | `setFrozen`, `cancelMilestone`, `cancelOrder`, `revokeAllocation`; `setTreasury`, `setBurnReserve`, `setMaxAdvanceBps`, `setArbitrationSchema`; role administration; all views |

Three independent pauses can stop a settlement: this contract's, the USDvf token's (a passing `settle` reverts inside `release`), and the PoV gate's (`GatePaused`). In each case nothing is recorded, and the same evidence can settle after the unpause. Cancelling works under all three, because `EDSD.reclaim` is exempt from the token's pause.

#### What cannot change after deployment

Not upgradeable. Immutable: the gate, the registry, `EDSD`, the fee router, `appId`, the fee code and the market module. Per order, once created: the supplier, corridor, total, schedule, tranche amounts and schemas (a market order: except through `amendMilestones`, which replaces only unsettled milestones). Per order, once funded: the fee rate, the cumulative cap and each milestone's per-tranche cap. Per milestone, once settled: everything the receipt is built from. Changeable by the admin at any time: the treasury and burn-reserve addresses, role holders and the pause state.

### 4.9 `FeeRouter`

**Source:** `packages/contracts/src/economics/FeeRouter.sol`, `packages/contracts/src/interfaces/IFeeRouter.sol`.
**Address:** `contracts.FeeRouter` in `deployments/<network>/addresses.json`.

#### Purpose

`FeeRouter` computes the protocol fee on a milestone release and splits it into a treasury share and a burn share. It holds no funds and keeps no per-order state. `TradeSettlement` reads its terms once, at funding, and uses its pure arithmetic at each settlement.

#### Where it runs

On EDMA L2. Constructor: `FeeRouter(admin, adminDelay)`.

#### How it works

**Fee codes and corridors.** A fee is configured per fee code. The code charged on a milestone release is `FEE_MILESTONE` = `keccak256("MILESTONE_FEE")`. Each fee code has a global configuration (`rateBps`, `cumulativeCapBps`), and a corridor (a trade lane, identified by the order's `corridorId`) can override it. `effectiveFee(corridorId, feeCode)` returns the override if one is set, else the global fee; it never reverts. `feeTerms(corridorId, feeCode)` returns the same rate and cap but reverts with `FeeCodeNotActive` for a code that was never set.

**The arithmetic.** `computeFee(baseAmount, rateBps, trancheCap_, cumulativeCapBps, orderTotal, feesChargedSoFar)` is a pure function:

1. `fee = baseAmount × rateBps / 10000`, rounded down;
2. capped at the per-tranche cap `trancheCap_`;
3. capped at the room left under the cumulative cap: `orderTotal × cumulativeCapBps / 10000 − feesChargedSoFar` (zero if negative). A cumulative cap of 0 leaves no room; it never means "unlimited";
4. capped at `baseAmount`;
5. `burnShare = fee × 5000 / 10000` (half, rounded down); `treasuryShare = fee − burnShare`. An odd fee gives the extra base unit to the treasury.

No argument is validated. With terms read from `feeTerms` and `trancheCap`, the result equals `quote` under the configuration those terms were read from.

**Per-tranche cap.** `trancheCap(baseAmount)` is a pure function of the tranche size, using constants:

| Tranche size (USDvf) | Most the tranche pays |
|---|---|
| up to 1,000,000 (`CAP_TIER1_THRESHOLD` = `1_000_000e6`) | 5,000 (`CAP_TIER1_MAX` = `5_000e6`) |
| up to 5,000,000 (`CAP_TIER2_THRESHOLD` = `5_000_000e6`) | 25,000 (`CAP_TIER2_MAX` = `25_000e6`) |
| above 5,000,000 | 50,000 (`CAP_TIER3_MAX` = `50_000e6`) |

**Defaults at deployment.** The constructor sets `FEE_MILESTONE` to 50 bps (0.50% of each tranche) with a cumulative cap of 150 bps (1.50% of the order total). At the default rate, fees total 0.50% of an order, so the cumulative cap binds only under a higher rate. The deploy script also sets the two fee codes of market orders (section 11.9): `TRANSFER_FEE` to 100 bps with a cumulative cap of 100 bps, and `MARKET_RELEASE_FEE` to 0 bps with a cap of 1 bps. For market orders `TradeSettlement` reads only the terms and the tranche-cap tiers from the router and computes the amounts itself in whole cents (`CentMath`), not with `computeFee`.

**Bounds on changes.** A rate is at most `MAX_RATE_BPS` = 1000 (10%). A cumulative cap is from 1 to `MAX_CUMULATIVE_CAP_BPS` = 1000 bps. A rate of 0 is allowed and means no fee. A corridor override is possible only for a fee code that has a global fee. A change takes effect at once for `quote` and for orders funded afterwards; it never reaches an order already funded, because `TradeSettlement` stored that order's terms at funding.

**Preview.** `quote(corridorId, feeCode, baseAmount, orderTotal, feesChargedSoFar)` applies `computeFee` to the current configuration and the current per-tranche cap. It is meant for previews before funding. For a funded order, compute the fee from `TradeSettlement.feeTermsOf` and `trancheFeeCapOf` with `computeFee` instead.

**Constants.** `BURN_RATIO_BPS` = 5000; `MAX_RATE_BPS` = 1000; `MAX_CUMULATIVE_CAP_BPS` = 1000; `FEE_MILESTONE` = `keccak256("MILESTONE_FEE")`; the five cap constants above.

#### Roles

| Role | Can | Cannot |
|---|---|---|
| `DEFAULT_ADMIN_ROLE` (admin Safe) | `setGlobalFee`, `setCorridorOverride`, `clearCorridorOverride`, with immediate effect | Exceed 10% rate or 10% cumulative cap; set a cumulative cap of 0; change the 50/50 split or the per-tranche caps; change the terms of an order already funded; renounce or hand the role to the zero address |
| Anyone | All views and the pure functions | — |

There are no other roles.

#### Main functions

*Default admin*

- `setGlobalFee(feeCode, rateBps, cumulativeCapBps)`. Sets or creates a global fee. Refuses: `RateTooHigh`, `InvalidCumulativeCap`.
- `setCorridorOverride(corridorId, feeCode, rateBps, cumulativeCapBps)`. Refuses: `FeeCodeNotActive`, `RateTooHigh`, `InvalidCumulativeCap`.
- `clearCorridorOverride(corridorId, feeCode)`. The corridor falls back to the global fee.

*Anyone*

- `feeTerms(corridorId, feeCode)` → `(rateBps, cumulativeCapBps)`. Refuses: `FeeCodeNotActive`.
- `effectiveFee(corridorId, feeCode)` → `FeeConfig`.
- `trancheCap(baseAmount)`, `computeFee(...)`: pure.
- `quote(corridorId, feeCode, baseAmount, orderTotal, feesChargedSoFar)`. Refuses: `FeeCodeNotActive`.

#### Main events

`GlobalFeeSet(feeCode, rateBps, cumulativeCapBps)` (also emitted by the constructor for the default), `CorridorOverrideSet(corridorId, feeCode, rateBps, cumulativeCapBps)`, `CorridorOverrideCleared(corridorId, feeCode)`.

#### Pause behaviour

`FeeRouter` has no pause.

#### What cannot change after deployment

Not upgradeable. Fixed: the 50/50 split, the per-tranche cap tiers, the 10% bounds, the fee code constant and the arithmetic. A global fee code, once set, cannot be deactivated; its values can only be changed within the bounds. Changeable by the admin at once: rates and cumulative caps per fee code and per corridor, for orders funded afterwards.

### 4.10 `BurnReserve` and `EdmSink`

**Source:** `packages/contracts/src/economics/BurnReserve.sol` (both contracts), `packages/contracts/src/interfaces/IBurnReserve.sol`.
**Address:** `contracts.BurnReserve` in `deployments/<network>/addresses.json`. The sink's address is read from `BurnReserve.sink()`.

#### Purpose

Half of every protocol fee is set aside for removing EDM (the EDMA token) from circulation. `BurnReserve` holds that USDvf and lets an operator spend it in recorded buybacks: the operator takes USDvf out, buys EDM off-chain, brings the EDM to L2, and the reserve destroys it while recording how much USDvf the burn covered. The contract cannot force the operator to come back and has no price oracle; it limits what the operator can do in amount, time and price.

`EdmSink` is a contract created by `BurnReserve` in its constructor. It has no owner, no state-changing function, no `fallback` and no `receive`. EDM sent to it can never move again. It is used only when the EDM token on L2 does not let a holder burn.

#### Where it runs

On EDMA L2. The EDM token used on L2 is `L2EDM` (the standard-bridge representation of EDM, with a holder burn). With `L2EDM` the reserve burns in supply and the sink stays empty. No real EDM has been bridged or burned on any public network.

Constructor: `BurnReserve(edsd, edm, admin, adminDelay, maxBuybackAmount, buybackWindow, periodCap, periodLength)`. `edsd` must be a contract with 6 decimals, `edm` a contract with 18 decimals (`NotAContract`, `WrongDecimals`). The constructor requires `maxBuybackAmount ≤ periodCap` and `buybackWindow ≤ periodLength`. The price bound starts at zero: **until the admin calls `setMinEdmPerEdsd`, no buyback can be opened** (`PriceBoundNotSet`).

#### How it works

**Receiving.** The reserve is the `burnReserve` address of `TradeSettlement`; the burn share of each fee arrives as a plain USDvf transfer inside `EDSD.release`. Anything sent to the reserve counts as received. The reserve must be a USDvf participant while the token is closed (the deploy script admits it), otherwise settlements revert.

**Buyback flow.**

1. *Open.* The operator calls `openBuyback(edsdAmount, to, ref)`. The USDvf goes to the off-ramp wallet `to` (the "desk"). The buyback is recorded as OPEN with a deadline `dueAt = now + buybackWindow`.
2. *Buy.* Off-chain, the desk converts the USDvf and buys EDM on the market. While USDvf is closed, the desk is a participant and converts by redeeming (`EDSD.requestRedemption`, paid off-chain). The EDM is bridged to L2 to the operator.
3. *Close.* The operator approves the reserve for the EDM and calls `closeBuyback(id, edmAmount, purchaseRef)`. The reserve checks the price bound, pulls exactly the EDM it will burn from the caller, and destroys it. It records the buyback as CLOSED with the implied price and the USDvf covered.
4. *Or cancel.* If the purchase does not happen, the operator approves the reserve for the USDvf and calls `cancelBuyback(id, reason)`. The whole amount is pulled back from the caller and the buyback is CANCELLED. There is no partial cancel.

A buyback's USDvf must come back through `cancelBuyback`. Sent back by a plain transfer, it counts as newly received and the buyback stays OPEN.

**Price bound.** `minEdmPerEdsd` is the least EDM (18-decimal base units) a close must bring per one whole USDvf (1e6 base units) taken out; in other words, a maximum price. `minEdmFor(edsdAmount) = ceil(edsdAmount × minEdmPerEdsd / 1e6)`. `closeBuyback` reverts with `PriceAboveBound` if `edmAmount` is below it. The bound in force at the close applies, also to buybacks opened earlier. Once set it cannot be set back to 0. Example: a bound of `4e18` allows at most 0.25 USDvf per EDM; a 10,000 USDvf buyback must then bring at least 40,000 EDM. The recorded price is `impliedPrice(edsdAmount, edmAmount) = edsdAmount × 1e30 / edmAmount`, i.e. USDvf per one EDM scaled by `PRICE_SCALE` = 1e18. The bound is set by hand; nothing updates it when the market moves.

**Size of one buyback.** At most `maxBuybackAmount` (admin-set, never zero, never above `periodCap`; `BuybackTooLarge`). At least `minBuybackAmount() = ceil(periodCap / 64)` (`BuybackTooSmall`). Nothing requires `maxBuybackAmount ≥ minBuybackAmount()`; an admin who sets the largest below the smallest closes the reserve.

**Rolling period cap.** The USDvf of all buybacks opened in the last `periodLength` seconds, plus the new one, may not exceed `periodCap` (`PeriodCapExceeded`). A buyback counts from the moment it is opened until it is `periodLength` old, whether it is still open, closed or cancelled, so cancelling and reopening gives nothing back. At most `MAX_BUYBACKS_PER_PERIOD` = 64 buybacks can be opened in one period (`TooManyBuybacksInPeriod`). Independently, at every open, the USDvf of all OPEN buybacks plus the new one may not exceed `periodCap` (`OutstandingAboveCap`). `periodAllowance()` returns how much one `openBuyback` could take now under these period rules (it does not check the other conditions).

**Other limits.** At most `MAX_OPEN_BUYBACKS` = 8 buybacks OPEN at once (`TooManyOpenBuybacks`). The deadline `buybackWindow` is 1 hour to 90 days and never longer than `periodLength`. While any OPEN buyback is past its deadline (overdue), `openBuyback` reverts with `BuybackOverdue(id)`; closing and cancelling stay possible, and their events carry `late = true`. The reserve must hold the amount (`InsufficientReserve`).

**Worst case for a dishonest operator, with limits unchanged.** It can take out at most `periodCap` USDvf in any `periodLength` seconds, and for every USDvf it does not return it must burn at least `minEdmPerEdsd / 1e6` EDM; its gain is the gap between the bound price and the market price. If it does not come back, it can keep at most `periodCap`, once; the overdue buyback then blocks further opens. It can also shut the reserve for one period by opening and cancelling buybacks up to the cap, at no gain. There is no write-off path: an overdue buyback blocks opens until an operator closes or cancels it; the admin's remedy is to revoke the operator.

**Burn or sink.** To destroy EDM, the reserve first calls `burn(uint256)` on the EDM token. It counts a burn only if its own balance and the token's total supply both fell by exactly the amount. If the tokens are still there untouched, it moves them to the sink. Any other outcome reverts (`BurnInconsistent`). The `BuybackClosed` event says which (`destroyedInSupply`). `totalEdmBurned` counts both; `totalEdmDestroyedInSupply` and `totalEdmSunk` split them. `burnedBalance()` reads the sink's EDM.

**Burn cap.** `BURN_CAP` = 400,000,000 EDM (`400_000_000e18`: a 500M supply minus a 100M floor). `totalEdmBurned` never exceeds it. The close that reaches it burns only what still fits, covers the buyback's USDvf in the same proportion (`edsdAmount × edmBurned / edmBought`, rounded down), and pulls the uncovered USDvf back from the caller in the same call (`BuybackRemainderReturned`); the caller must have approved that USDvf, or the close reverts. `SupplyFloorReached` is emitted. Afterwards `openBuyback` and `closeBuyback` revert with `BurnCapReached`, open buybacks can only be cancelled, and the admin can move the reserve's USDvf to a treasury with `sweepAfterCap(treasury)`.

**Stray EDM.** EDM sent to the reserve directly is destroyed by `burnStray()`, which anyone may call. It counts towards the cap (`totalEdmBurnedStray`) and covers no USDvf.

**Reporting.** The reserve keeps cumulative counters, each readable on-chain: `totalEdsdReceived`, `totalEdsdWithdrawn`, `totalEdsdCovered`, `totalEdsdReturned`, `totalEdsdSwept`, `edsdOutstanding`, `edsdOverdue`, `withdrawnInPeriod`, `openedInPeriod`, `totalEdmBurned`, `totalEdmBurnedStray`, `totalEdmSunk`, `totalEdmDestroyedInSupply`, `remainingBurnCapacity`, `burnCapReached`, plus `getBuyback(id)`, `buybackCount`, `openBuybacks`, `overdueBuybacks`, `isOverdue(id)`. The identities that hold at all times are listed in `IBurnReserve.sol`, for example `totalEdsdReceived = balance + edsdOutstanding + totalEdsdCovered + totalEdsdSwept`. Reporting the burn to Ethereum is not done by the reserve: it is `L2EDM.reportBurned(minGasLimit)` (section 6.3).

**Closed loop.** While USDvf is closed, `to` in `openBuyback` must be a participant, otherwise the token's `RecipientNotParticipant` reverts the call and nothing leaves. `cancelBuyback` and the remainder of the cap-reaching close pull into the reserve, which is a participant, so they work even after the desk was removed. The operator that returns USDvf must be a participant to have received it from the desk. `sweepAfterCap` needs a treasury that is a participant.

**Constants.** `BURN_CAP` = 400,000,000e18; `MAX_OPEN_BUYBACKS` = 8; `MAX_BUYBACKS_PER_PERIOD` = 64; `MIN_BUYBACK_WINDOW` = 1 hour; `MAX_BUYBACK_WINDOW` = 90 days; `MIN_PERIOD` = 1 hour; `MAX_PERIOD` = 365 days; `EDSD_UNIT` = 1e6; `PRICE_SCALE` = 1e18; `OPERATOR_ROLE` = `keccak256("OPERATOR_ROLE")`; `PAUSER_ROLE` = `keccak256("PAUSER_ROLE")`.

#### Roles

| Role | Can | Cannot |
|---|---|---|
| `DEFAULT_ADMIN_ROLE` (admin Safe) | Grant and revoke `OPERATOR_ROLE` and `PAUSER_ROLE` (immediate); `setMinEdmPerEdsd`, `setPeriodLimit`, `setMaxBuybackAmount`, `setBuybackWindow` within their bounds; `unpause`; `sweepAfterCap` once the cap is reached | Take USDvf out before the cap is reached; remove the price bound once set; declare a buyback lost; change `BURN_CAP`, the tokens or the sink; renounce or hand the role to the zero address |
| `OPERATOR_ROLE` (EDMA operator key) | `openBuyback`, `closeBuyback`, `cancelBuyback` | Exceed the limits above; close below the price bound; open while a buyback is overdue |
| `PAUSER_ROLE` (guardian key) | `pause` (stops `openBuyback` only) | `unpause` |
| Anyone | `burnStray`; all views | — |
| `EdmSink` | nothing: no function moves tokens | — |

#### Main functions

*Operator*

- `openBuyback(edsdAmount, to, ref)` → `id`. Refuses, in this order: `EnforcedPause`, `ZeroAmount`, `ZeroAddress`, `InvalidRecipient` (`to` is the reserve or the USDvf token), `ZeroReference`, `BurnCapReached`, `PriceBoundNotSet`, `BuybackTooLarge`, `BuybackTooSmall`, `BuybackOverdue`, `TooManyOpenBuybacks`, `TooManyBuybacksInPeriod`, `PeriodCapExceeded`, `OutstandingAboveCap`, `InsufficientReserve`, then the token's own errors (`RecipientNotParticipant`, `EnforcedPause`).
- `closeBuyback(id, edmAmount, purchaseRef)` → `edmBurned`. Refuses: `UnknownBuyback`, `BuybackNotOpen`, `ZeroAmount`, `ZeroReference`, `BurnCapReached`, `PriceAboveBound`, `TransferMismatch`, `BurnInconsistent`. Needs an EDM approval (and, for the cap-reaching close, a USDvf approval for the remainder).
- `cancelBuyback(id, reason)`. Refuses: `UnknownBuyback`, `BuybackNotOpen`, `ZeroReference`, `TransferMismatch`, and the token's errors. Needs a USDvf approval for the whole amount.

*Anyone*

- `burnStray()` → `edmBurned`. Refuses: `NothingToBurn`, `BurnCapReached`.

*Default admin*

- `setMinEdmPerEdsd(newMin)`. Refuses: `ZeroAmount`.
- `setPeriodLimit(newCap, newLength)`. Refuses: `ZeroAmount`, `InvalidPeriod`, `MaxBuybackAbovePeriodCap`, `WindowLongerThanPeriod`. Takes effect at once and looks back over buybacks already opened.
- `setMaxBuybackAmount(newMax)`. Refuses: `ZeroAmount`, `MaxBuybackAbovePeriodCap`.
- `setBuybackWindow(newWindow)`. Refuses: `InvalidBuybackWindow`, `WindowLongerThanPeriod`. Applies to buybacks opened afterwards.
- `sweepAfterCap(treasury)` → `amount`. Refuses: `ZeroAddress`, `InvalidRecipient`, `BurnCapNotReached`, `NothingToSweep`.
- `unpause()`.

*Pauser*

- `pause()`.

*Views*

As listed under "Reporting", plus `minEdmFor`, `minBuybackAmount`, `periodAllowance`, `impliedPrice`, `maxBuybackAmount`, `buybackWindow`, `periodCap`, `periodLength`, `minEdmPerEdsd`, `edsd`, `edm`, `sink`. On `EdmSink`: `token()` and `balance()`.

#### Main events

`BuybackOpened(id, operator, to, edsdAmount, ref, dueAt)`, `BuybackClosed(id, operator, edsdCovered, edmBought, edmBurned, priceE18, purchaseRef, destroyedInSupply, late)`, `BuybackCancelled(id, operator, edsdAmount, reason, late)`, `BuybackRemainderReturned(id, operator, edsdReturned)`, `SupplyFloorReached(id, edmBurned, edmLeft, totalEdmBurned)` (id 0 when `burnStray` reached the cap), `StrayBurned(caller, edmBurned, destroyedInSupply)`, `SweptAfterCap(treasury, edsdAmount)`, `MinEdmPerEdsdSet(previous, current)`, `PeriodLimitSet(previousCap, previousLength, currentCap, currentLength)`, `MaxBuybackAmountSet(previous, current)`, `BuybackWindowSet(previous, current)`.

#### Pause behaviour

- **The reserve's own pause** stops `openBuyback` only. `closeBuyback`, `cancelBuyback`, `burnStray` and `sweepAfterCap` keep working, so a pause never traps USDvf outside.
- **The USDvf token's pause** stops `openBuyback`, `cancelBuyback`, `sweepAfterCap`, and the cap-reaching close that has USDvf to return, because they move USDvf. `closeBuyback` (otherwise) and `burnStray` move only EDM and keep working.
- **Deadlines keep running during a USDvf pause**, so a buyback can become overdue while it cannot be cancelled. Being overdue only blocks `openBuyback` and sets `late` in the eventual event; there is no penalty. A monitor that sees `late` should compare `dueAt` with the token's `Paused` / `Unpaused` events.

#### What cannot change after deployment

Not upgradeable. Fixed: the USDvf and EDM token addresses, the sink, `BURN_CAP`, the count limits, the bounds on window and period, the price formula and the accounting rules. `EdmSink` has no function that can ever move its EDM. Changeable by the admin at once, within the bounds: the price bound (never back to zero), the period cap and length, the largest buyback and the buyback window, role holders and the pause state.

### 4.11 `L2EDM`

**Status.** Built and tested locally; deposits, a holder burn and a burn report were carried through the real OP Stack bridge and messenger on local chains. Not deployed on any public network. Its address, when it exists, is read from `deployments/<network>/addresses.json` (`bridge.L2EDM`). No real EDM has been bridged or burned.

**Purpose.** EDM is native on Ethereum. `L2EDM` is its representation on EDMA L2 for the rollup's canonical OP Stack standard bridge. It behaves like a factory-made `OptimismMintableERC20` (same bridge functions, same `Mint` and `Burn` events, same ERC-165 answers, and the legacy getters `l1Token()` and `l2Bridge()`). In addition, a holder can destroy its own EDM on L2 permanently, and the total burned can be reported to Ethereum.

**Where it runs.** EDMA L2.

**How it works.**

*Bridging.* A deposit of EDM on Ethereum through the `L1StandardBridge` makes the `L2StandardBridge` call `mint`; a withdrawal from L2 makes it call `burn(address,uint256)`, and the L1 bridge then releases the same amount on Ethereum. Only the bridge can mint or call the two-argument `burn`. Every EDM on L2 is backed by one EDM held by the `L1StandardBridge` for this token pair.

*Holder burn.* `burn(uint256)` and `burnFrom(address,uint256)` destroy the holder's EDM on L2 for good: total supply falls and `totalBurned` grows. `BurnReserve` calls `burn(uint256)` when it closes a buyback (section 9 of the specification), so with `L2EDM` as its EDM the reserve burns in supply. A burned token can never be withdrawn, so the EDM that backed it stays in the L1 bridge's escrow permanently:

```text
L1StandardBridge.deposits(EDM, L2EDM)  ==  L2EDM.totalSupply() + L2EDM.totalBurned()   (+ messages in transit)
```

`EDM.totalSupply()` on Ethereum therefore does not fall when EDM is burned on L2. No contract can take tokens out of the bridge's escrow to burn them. "Permanently" holds as long as the `L1StandardBridge` proxy is not upgraded to release the escrow; this is the same trust every bridged balance rests on.

*Burn report.* Because Ethereum's total supply does not show the burn, the number is published: `reportBurned(minGasLimit)` sends the current `totalBurned` through the `L2CrossDomainMessenger` to `L1EDMBurnLedger` on Ethereum (section 4.12), as a call to `receiveTotalBurned(totalBurned)`. Anyone may call it, at any time. The ledger keeps the highest value it receives, so order and repetition do not matter. Like every L2-to-Ethereum message, the report arrives only after somebody proves and finalizes the withdrawal on Ethereum.

*Gas limits of the report.* `minGasLimit` must lie in [`MIN_REPORT_GAS_LIMIT`, `MAX_REPORT_GAS_LIMIT`] = [400,000, 1,000,000]. The floor was sized for post-Amsterdam Ethereum (decision D-27): the ledger's first update, which writes two fresh storage slots, used 247,525 gas on a local post-Amsterdam L1; 400,000 is 1.62 × that. A report that still runs short fails on Ethereum and can be replayed with more gas. The finalizing transaction must carry a gas limit of at least about `minGasLimit` × (64/63)² + 300,000.

*Counters.* `totalBurned` (holder burns, only grows), `totalBridgedIn` (minted for deposits), `totalBridgedOut` (burned by the bridge for withdrawals), `lastReportedBurned` (`totalBurned` at the last `reportBurned`).

**Roles.**

| Role | Can | Cannot |
|---|---|---|
| `L2StandardBridge` (`BRIDGE()`) | `mint(to, amount)` for deposits; `burn(from, amount)` for withdrawals. | Anything else. |
| A holder | Transfer, approve; `burn(amount)` its own EDM; `burnFrom(account, amount)` with an allowance. | Mint; burn another holder's EDM without an allowance. |
| Anyone | `reportBurned(minGasLimit)`. | Change the reported number (it is read from `totalBurned`). |

There is no admin, no pause and no upgrade.

**Main functions.**

*Bridge only:*

- `mint(to, amount)`: mints for a deposit; `totalBridgedIn` grows. Reverts `OnlyBridge(caller)` for anyone else.
- `burn(from, amount)`: burns for a withdrawal; `totalBridgedOut` grows. Reverts `OnlyBridge(caller)` for anyone else.

*Holders:*

- `burn(amount)` (one argument): destroys the caller's EDM for good. Reverts `ZeroAmount` for 0, and with the standard ERC-20 balance error if the balance is too low. With ethers the overloads are called as `token["burn(uint256)"](amount)`.
- `burnFrom(account, amount)`: the same, using the caller's allowance. Reverts with the standard ERC-20 allowance error if the allowance is too low, and `ZeroAmount` for 0.

*Anyone:*

- `reportBurned(minGasLimit)` returns the value sent. Reverts `LedgerNotSet` if the token was deployed without a ledger (`BURN_LEDGER()` is zero), `GasLimitOutOfRange(given, min, max)` outside [400,000, 1,000,000].

*Views:* `totalBurned`, `totalBridgedIn`, `totalBridgedOut`, `lastReportedBurned`, `remoteToken()` / `l1Token()` (EDM on Ethereum), `bridge()` / `l2Bridge()`, `REMOTE_TOKEN`, `BRIDGE`, `MESSENGER`, `BURN_LEDGER`, `MIN_REPORT_GAS_LIMIT`, `MAX_REPORT_GAS_LIMIT`, `supportsInterface`.

**Events.**

| Event | When |
|---|---|
| `Mint(account, amount)` | The bridge minted for a deposit. |
| `Burn(account, amount)` | The bridge burned for a withdrawal. |
| `PermanentBurn(account, operator, amount, totalBurned)` | A holder burn (`operator` is the caller: the account for `burn`, the spender for `burnFrom`). |
| `BurnReported(totalBurned, ledger, minGasLimit)` | `reportBurned` sent the counter. |

Plus the standard ERC-20 `Transfer` and `Approval`.

**What cannot change after deployment.** The L2 bridge, the L1 EDM address, the L2 messenger and the ledger address are immutable; so are name, symbol and the report gas bounds. A token deployed without a ledger can never report. The way a burn becomes visible on Ethereum (a published counter, not a fall of Ethereum's `totalSupply()`) is also fixed: the specification notes that a different design, in which burned EDM is withdrawn to Ethereum and burned there, would have to replace `L2EDM` before it is deployed on a public network (open question O-26).

### 4.12 `L1EDMBurnLedger`

**Status.** Built and tested locally. Not deployed on any public network. Its address, when it exists, is read from `deployments/<network>/addresses.json` (`bridge.L1EDMBurnLedger`).

**Purpose.** `L1EDMBurnLedger` is where Ethereum learns how much EDM has been burned by holders on EDMA L2. It receives `L2EDM.totalBurned` through the rollup's messenger, keeps the highest value received as `burnedOnL2`, and publishes `effectiveTotalSupply()` = `EDM.totalSupply()` − `burnedOnL2`. It cannot move any token.

**Where it runs.** Ethereum (L1).

**How it works.**

*Authentication.* `receiveTotalBurned(totalBurned)` accepts a call only from the rollup's `L1CrossDomainMessenger` (`MESSENGER()`) while `xDomainMessageSender()` is the `L2EDM` contract named in `l2Token`: the same check the PoV mirror uses. The number is therefore backed by the rollup's withdrawal proof.

*Highest value wins.* A reported value that is not higher than `burnedOnL2` is ignored without reverting (`StaleReportIgnored`), because messages may be relayed in any order or more than once. A higher value replaces `burnedOnL2` and sets `updatedAt` to the current Ethereum time.

*Escrow check.* Before accepting a higher value, the ledger reads what the `L1StandardBridge` holds for the pair (`escrowed()` = `deposits(EDM, l2Token)`) and reverts `BurnedExceedsEscrow(reported, escrowed)` if the value is above it. The message is then recorded as failed by the messenger and can be replayed. So `burnedOnL2` never exceeds what the bridge holds.

*What it proves and what it does not.* It proves on-chain that the number comes from `L2EDM` and that the burned EDM is still in the bridge at the time of each update. That it stays there rests on the `L1StandardBridge` proxy not being upgraded to release it. The value lags L2 by the time it takes to report and relay a message, and never overstates what was burned. `effectiveTotalSupply()` is a number published by this ledger, not the token's `totalSupply()`; explorers and data sites show Ethereum's `EDM.totalSupply()` unless they are told to subtract `burnedOnL2`.

*One-time binding.* The ledger and `L2EDM` reference each other, so one address is set after deployment: `setL2Token`, once, by the ledger's deployer. The deployer is `msg.sender` of the constructor. **The ledger must therefore be deployed directly, in a plain CREATE transaction, by the account that will call `setL2Token`, not through a factory** (a CREATE2 deployer, a Safe singleton factory, a multisig's batched create). Deployed through a factory, the factory is the deployer, generally cannot call `setL2Token`, and the ledger can never be bound. The deployment scripts deploy it from the L1 deployer key and call `setL2Token` from the same key right after.

**Roles.**

| Role | Can | Cannot |
|---|---|---|
| Deployer (constructor `msg.sender`; no getter) | Call `setL2Token` once. | Change `l2Token` after it is set; set `burnedOnL2`; move tokens. |
| `L1CrossDomainMessenger` relaying a message whose L2 sender is `l2Token` | Call `receiveTotalBurned`. | Lower `burnedOnL2`; raise it above the bridge's escrow. |
| Anyone | Read the views; relay or replay messages through the messenger. | Call `receiveTotalBurned` directly. |

There is no owner, admin, pause or upgrade.

**Main functions.**

*Deployer (once):*

- `setL2Token(l2Token)`: names the `L2EDM` contract. Reverts `NotDeployer(caller)`, `L2TokenAlreadySet`, `ZeroAddress`.

*L1 messenger (messages of `L2EDM` only):*

- `receiveTotalBurned(totalBurned)`: reverts `L2TokenNotSet` before `setL2Token`, `NotMessenger(caller)`, `NotL2Token(xDomainSender)`, `BurnedExceedsEscrow(reported, escrowed)`. A value not above `burnedOnL2` is ignored without reverting.

*Views:*

- `burnedOnL2()`: EDM burned on L2, as last reported. `updatedAt()`: Ethereum time of its last increase (0: never).
- `effectiveTotalSupply()`: `EDM.totalSupply()` − `burnedOnL2`, or zero if the supply were ever below `burnedOnL2` (the view does not revert).
- `escrowed()`: what the `L1StandardBridge` holds for (EDM, `L2EDM`): everything on L2, in transit, or burned on L2. `escrowedNotBurned()`: `escrowed()` − `burnedOnL2`, the most that can ever come back to Ethereum through the bridge; zero, not a revert, if the escrow ever fell below `burnedOnL2`, which only an upgraded bridge releasing burned EDM could cause (compare `escrowed()` with `burnedOnL2` to detect it).
- `l2Token()`, `MESSENGER()`, `BRIDGE()`, `EDM()`.

**Events.**

| Event | When |
|---|---|
| `L2TokenSet(l2Token)` | `setL2Token` succeeded. |
| `BurnedOnL2Updated(previous, burnedOnL2)` | `burnedOnL2` rose. |
| `StaleReportIgnored(reported, burnedOnL2)` | A message carried a value not above the recorded one; nothing changed. |

**What cannot change after deployment.** The L1 messenger, the L1 bridge and the EDM token addresses are immutable (the constructor requires each to be a contract). `l2Token` is set once and is then fixed. `burnedOnL2` can only grow.

### 4.13 `L1EDSD`

**Status.** Built and tested locally. **Not deployed at launch.** Under the closed loop (decision D-30), USDvf can be received only by participants the admin has admitted, and the `L2StandardBridge` (an OP Stack predeploy) can never be admitted. Every attempt to bridge USDvf out therefore reverts inside the bridge call (`RecipientNotParticipant`), and there is nothing for an Ethereum token to represent. The deployment scripts do not deploy `L1EDSD` while USDvf is closed (the deployment file records `bridge.L1EDSD: null` and `bridge.edsd: null`), and `script/bridge/deploy-l1-edsd.js` refuses to run while `transfersOpen()` is false. `L1EDSD` would be deployed only later, after the admin calls the one-way `openTransfers()` on the `EDSD` contract. Everything below describes the contract as built, for that later open mode. It is outside the scope of a first audit in closed mode.

**Purpose.** `L1EDSD` is the ERC-20 that represents USDvf on Ethereum, for USDvf bridged out of EDMA L2 through the rollup's canonical OP Stack standard bridge. It is not a bridge; it is the token contract the standard bridge needs on Ethereum. Public name "USD Verified (bridged)", symbol USDvf (decision D-26), 6 decimals as on L2.

**Where it runs.** Ethereum (L1).

**How it works.**

*Bridging out (L2 to Ethereum).* The holder approves the `L2StandardBridge` and calls `bridgeERC20` or `bridgeERC20To` with the pair (`EDSD`, `L1EDSD`). The bridge takes the USDvf with `transferFrom` and keeps it in escrow on L2 (`deposits[EDSD][L1EDSD]`). Because this is an ordinary transfer, only free (unlocked) USDvf can leave, and nothing leaves while USDvf is paused. After the withdrawal is proven and finalized on Ethereum, the `L1StandardBridge` calls `L1EDSD.mint`.

*Bridging back (Ethereum to L2).* The holder calls `bridgeERC20` or `bridgeERC20To` with (`L1EDSD`, `EDSD`) on the `L1StandardBridge`, which calls `L1EDSD.burn` on the caller's tokens (no approval needed). The `L2StandardBridge` then transfers the escrowed USDvf to the recipient on L2.

*Supply.* Bridging neither mints nor burns USDvf. `EDSD.totalSupply()` on L2 is the whole supply. `L1EDSD.totalSupply()` is the part of it that is on Ethereum and must never be added to it. `L1EDSD.totalSupply() <= L2StandardBridge.deposits(EDSD, L1EDSD)` always holds, with equality when no bridge message is in transit.

*What it is not.* `L1EDSD` has no locked balances, no redemption, no controllers and no blocklist. To redeem, a holder bridges back to EDMA L2 and calls `EDSD.requestRedemption` there. It has no EIP-2612 `permit` and gives Permit2 no pre-approval.

*Pause.* `PAUSER_ROLE` (a guardian key) can pause; only the default admin can unpause. While paused, transfers, `mint` and `burn` all revert. A withdrawal finalized during a pause fails in the `L1CrossDomainMessenger` and can be replayed by anyone with `relayMessage` after the unpause; the USDvf waits in the L2 escrow meanwhile. Bridging back during a pause reverts on Ethereum and nothing is sent. Whether mints should remain possible during a pause is open (O-29).

*Standard-bridge hazards that `L1EDSD` cannot prevent.* USDvf bridged out with any remote-token address other than the published `L1EDSD` is escrowed under another pair and can never be released. Bridging back to an address `EDSD` refuses (the `EDSD` contract itself, or the zero address) burns the `L1EDSD` and the deposit can never land; bridging out to the zero address can never be minted. The legacy `L2StandardBridge.withdraw` / `withdrawTo` do not work for USDvf. `bridgeERC20` is refused when called by a contract; contracts and Safes use `bridgeERC20To`. Anyone can create another Ethereum token that names `EDSD` as its remote; it has its own escrow account and is not USDvf.

**Roles.**

| Role | Can | Cannot |
|---|---|---|
| `L1StandardBridge` proxy (`BRIDGE()`) | `mint(to, amount)`, `burn(from, amount)`. | Anything else; act while paused. |
| `PAUSER_ROLE` (guardian) | `pause()`. | Unpause; mint, burn or move tokens. |
| Default admin (`DEFAULT_ADMIN_ROLE`, one account, handed over in two steps with a delay of at most 30 days; cannot be renounced or given to the zero address) | Grant and revoke `PAUSER_ROLE`; `unpause()`; hand over the admin role. | Mint, burn or move tokens; change the bridge or the remote token. |
| A holder | Transfer and approve while not paused; bridge back through the `L1StandardBridge`. | Redeem on Ethereum. |

Not upgradeable. The supply on Ethereum is as trustworthy as the rollup's `L1StandardBridge` proxy and whoever can upgrade it.

**Main functions.**

*Bridge only:* `mint(to, amount)` and `burn(from, amount)`. Revert `OnlyBridge(caller)` for anyone else, and `EnforcedPause` while paused.

*Pauser:* `pause()`. Reverts `AccessControlUnauthorizedAccount` (OpenZeppelin) for a caller without `PAUSER_ROLE`, and `EnforcedPause` if already paused.

*Default admin:* `unpause()`; `grantRole` / `revokeRole` for `PAUSER_ROLE`; the two-step hand-over (`beginDefaultAdminTransfer`, `acceptDefaultAdminTransfer` after the delay). `beginDefaultAdminTransfer(address(0))` and `renounceRole(DEFAULT_ADMIN_ROLE, …)` revert `DefaultAdminRequired`; a delay above 30 days reverts `DefaultAdminDelayTooLong`.

*Views:* `remoteToken()` (the `EDSD` contract on L2), `bridge()`, `REMOTE_TOKEN`, `BRIDGE`, `decimals()` (6), `supportsInterface` (true for `IOptimismMintableERC20`, false for the legacy interface), and the standard ERC-20 views.

**Events.** `Mint(account, amount)`, `Burn(account, amount)`, plus the standard ERC-20, pause and access-control events.

**What cannot change after deployment.** The bridge and the remote token are immutable, and so are name, symbol and decimals. Adding a blocklist or any other holder control would require a new Ethereum token, and holders who had already bridged out would be beyond it.

### 4.14 `EnergyApplication`

**Purpose.** `EnergyApplication` turns verified energy production into on-chain records and certificates. It is the second application built on Proof of Verification (PoV), and the only contract that can make `EnergyLedger` mint or consume ETT units, or make `EnergyCertificate` mint a certificate or attach a registry serial to one. It does four things:

```text
meter window ──PoV──▶ ETT units (EnergyLedger, non-transferable, 1 unit per 10 kWh)
100 ETT units ──────▶ 1 CLE certificate (1 MWh), with no registry serial
serial binding ─PoV─▶ a registry serial attached to one existing CLE certificate
carbon claim ──PoV──▶ 1 GRO certificate carrying N whole tonnes of CO2
```

Terms used in this subsection:

- **ETT** (Energy Tracking Token): a non-transferable unit in `EnergyLedger`. 1 unit = 10 kWh. It is a ledger balance, not an ERC-20 token.
- **CLE**: a clean-energy certificate (ERC-721 in `EnergyCertificate`). 1 CLE = 1 MWh = 100 consumed ETT units.
- **GRO**: a carbon certificate (ERC-721 in `EnergyCertificate`). 1 GRO = one external registry serial, carrying a whole number of tonnes of CO2.
- **Device**: a meter or inverter registered here and bound to a producer.
- **Meter window**: a time interval `[windowStart, windowEnd)` (start inclusive, end exclusive, unix seconds) of one device, with the energy produced in it, in whole kWh.
- **Registry serial**: the identifier of a unit in an external registry (for example a REC, GO or carbon credit registry), written as a string.
- **Programme type**: a `bytes32` label for the programme a certificate belongs to (for example `keccak256("REC")`).

**Where it runs.** EDMA L2. Today that means the local devnet (L2 chain id 741) and the launch rehearsal; there is no public testnet or mainnet yet, and the contracts have had no external audit. Read the address from `deployments/<network>/addresses.json` (key `EnergyApplication`).

**How it works.**

*Claims are built by the contract.* For each of its three PoV claims the contract computes the application id, subject, schema and fact hash itself and passes them to `PoVGate.verify`. A submitter supplies only the event data, an evidence hash (`povHash`) and the attestations. The gate binds every attestation to the consumer contract that calls it, so attestations made for `EnergyApplication` cannot be used through another consumer.

| Claim | Fact type | Purpose | Subject (what the attestors sign) | Fact hash (uniqueness key input) |
|---|---|---|---|---|
| Meter window | `keccak256("METER_WINDOW")` | `keccak256("ETT_MINT")` | `keccak256(abi.encode("METER_WINDOW", deviceId, producer, windowStart, windowEnd, kWh))` | `keccak256(abi.encode(deviceId, windowStart, windowEnd))` |
| Carbon claim | `keccak256("REGISTRY_SERIAL")` | `keccak256("GRO_ISSUE")` | `keccak256(abi.encode("CARBON", projectId, vintage, registryId, keccak256(bytes(serial)), tCO2Amount, beneficiary, programmeType))` | `keccak256(abi.encode(registryId, keccak256(S)))` |
| Serial binding | `keccak256("REGISTRY_SERIAL")` | `keccak256("CLE_BIND")` | `keccak256(abi.encode("CLE_BIND", tokenId, registryId, keccak256(bytes(serial)), programmeType))` | `keccak256(abi.encode(registryId, keccak256(S)))` |

`S` is the serial with every hyphen removed for a registry of format 0 (free, the default) or 1, and the serial as spelled, hyphens included, for a registry of format n ≥ 2 (see "Registry serials" below and section 4.18). The pure/view helpers `meterSubjectOf`, `meterFactOf`, `carbonSubjectOf`, `carbonFactOf`, `bindSubjectOf` and `bindFactOf` return these values, so an attestor or integrator can compute exactly what will be signed. `carbonFactOf` and `bindFactOf` are `view`, because they read the registry's format.

Consequences of this layout:

- In the meter subject, `producer` is the producer this contract has on record for the device, and `kWh` is the reading. The attestors therefore sign who receives the units and how many. Neither is in the fact hash, so a window that has been minted cannot be claimed again with another reading or for another producer.
- The meter fact hash equals `EnergyLedger.windowKey(deviceId, windowStart, windowEnd)`.
- In the carbon subject, programme type, amount and beneficiary are signed; a submitter (including someone front-running genuine attestations) cannot change them. A changed value gives `FAIL_SIG`.
- In the binding subject, `programmeType` is read from the certificate, not supplied by the submitter. Attestations made for a serial of one programme do not bind to a CLE labelled with another (`FAIL_SIG`).
- The subject carries the serial as submitted; the fact hash is built on `S`. A carbon claim and a binding for the same serial have the same fact hash but different purposes, so the gate alone would accept one of each. Uniqueness of a serial across both certificate families is enforced by `EnergyCertificate` (section 4.16), and checked here before the gate is asked.

*Schemas.* The admin selects which schema of the energy application is in force for each claim type (`setMeterSchema`, `setCarbonSchema`, `setSerialBindSchema`). A schema is accepted only if it is active in the PoV registry, is a global fact, and has the fact type and purpose in the table above. Changing schema therefore never opens a second key space for the same window or serial. The required attestor roles, the number of attestations and the maximum attestation age belong to the schema, which the PoV application owner sets in the PoV registry; this contract does not fix them. (The deployment script registers three schemas: meter window with role `METER_OPERATOR` and a maximum age of 3,600 s; carbon with roles `VERIFIER` and `REGISTRY`, 86,400 s; binding with role `REGISTRY`, 86,400 s. These are script defaults, not contract rules.)

*Devices and validity intervals.* `registerDevice` (operator) records a device with:

- `producer`: the address that receives the device's ETT. It can never be changed.
- `metadataHash`: the hash of the off-chain device file (make, model, site, capacity). It identifies the physical device.
- `maxPowerWatts`: the most the device can deliver, in watts (`uint64`, non-zero).
- `validFrom`: the commissioning time. It may lie in the past (the contract does not bound how far) and at most `MAX_VALID_FROM_LEAD` (1 day) in the future.

Each device has a validity interval `[validFrom, validUntil]`. `validUntil` is 0 while the device is in service. `retireDevice` sets it once; it must be at or after both `validFrom` and the end of the device's latest minted window, and not in the future (`max(block time, validFrom)` is the upper bound, so a device registered by mistake with a future `validFrom` can be retired with an empty interval). A retired device cannot be reactivated or reconfigured. Windows that lie inside the interval can still be submitted after retirement (late readings); nothing that ends after `validUntil` can ever be minted. There is no temporary switch-off: to take a device out of service for a while, retire it and register a successor; the time in between belongs to neither and can never be minted. To stop a compromised meter key at once, suspend the attestor in the PoV registry or pause this contract.

*Hand-over.* When a device changes hands, meter or device file, it is retired and its successor is registered with `replaces = <old deviceId>`. The predecessor must be retired, must not already have a successor, and the successor's `validFrom` must be at or after the predecessor's `validUntil`. The two intervals therefore never share a second. A device has at most one predecessor and one successor.

*Device file.* A `metadataHash` carried by a device in service cannot be registered again (`MetadataInUse`). Registering the hash last carried by a retired device is a hand-over from that device whether or not `replaces` names it: `replaces` must be zero or that device (`ReplacesMismatch` otherwise), the three hand-over rules apply, and the new device is recorded as its successor. `deviceOfMetadata(metadataHash)` returns the device that carries, or last carried, a hash. The contract cannot detect that two different device files describe the same physical meter; registering one device under two unrelated files is something only the operator can do and must not do.

*Meter windows.* `submitMeterWindow` can be called by anyone; the units always go to the device's registered producer. Before the gate is asked, the contract checks:

- `windowEnd > windowStart`, length at most `MAX_WINDOW_SECONDS` (31 days), and `windowEnd` not in the future;
- `windowStart >= validFrom` and, for a retired device, `windowEnd <= validUntil`;
- `kWh` is non-zero and a multiple of 10 (exactly 1 ETT per 10 kWh; nothing is rounded or carried over, so the meter operator must attest readings in whole tens);
- plausibility: `kWh × 3,600,000 ≤ maxPowerWatts × windowSeconds` (computed as `kWh ≤ floor(maxPowerWatts × windowSeconds / 3,600,000)`). Example: a 1,000,000 W device over one hour can mint at most 1,000 kWh;
- a meter schema is configured;
- the window does not overlap a minted window of the same device.

Windows of a device may be submitted in any order; touching boundaries (one ends where the next starts) and gaps are allowed. The minted windows of a device are kept in a doubly linked list ordered by start time, keyed by ledger entry id. The caller passes a hint, `prevEntryId`: the entry id of the device's minted window with the greatest start at or before the new start, or 0 if there is none. `findWindowHint(deviceId, windowStart)` computes it; it walks the list and is for off-chain use (`eth_call`) only. The contract checks the hint against the two neighbouring windows only. A wrong or stale hint reverts with `InvalidWindowHint`; send again with a fresh hint.

If the window is exactly the window of the entry named by the hint, the contract answers itself: it emits `MeterWindowRejected` with outcome `FAIL_DUPLICATE` and reason `"E_WINDOW_ALREADY_MINTED"`, returns `(false, FAIL_DUPLICATE, 0)`, and does not call the gate. Replaying the calldata of a successful mint therefore cannot move any attestor counter in the PoV registry.

Otherwise the contract asks the gate. If the gate does not return `PASS`, the call returns `minted = false` without reverting and emits `MeterWindowRejected` with the gate's outcome and reason; nothing changes in this contract, the ledger or the certificate contract. On `PASS` the window is inserted in the device's list, the device's counters are updated, and `EnergyLedger.mint` records an entry and credits `kWh / 10` units to the producer (`MeterWindowMinted`).

*CLE certificates.* `mintCLE(count, programmeType)` consumes exactly `100 × count` ETT units from the caller's own ledger balance and mints `count` CLE certificates to the caller, with consecutive token ids from `firstTokenId`. `count` is 1 to `MAX_CLE_PER_CALL` (50). Each CLE has `quantity = 100` and names the ledger consumption (`sourceConsumptionId`) it came from; all certificates of one call share one consumption. No PoV claim is involved: the proof is in the ETT. A CLE is minted without a registry serial. `programmeType` must be zero (unlabelled) or an energy programme on the admin's allow-list (`setEnergyProgramme`). Until a serial is bound, the label is only declared by the producer.

*Serial binding.* `bindSerial(tokenId, registryId, serial, povHash, attestations)` attaches a registry serial to an existing CLE, once, after a `PASS` for exactly that token, serial and the programme type the token carries. Anyone may submit. A bound CLE (`bindRecordId` set in `EnergyCertificate`) carries a label that a registry attestor confirmed. Binding does not change the label.

*GRO certificates.* `submitCarbonClaim(beneficiary, tCO2Amount, programmeType, registryId, serial, projectId, vintage, povHash, attestations)` mints one GRO certificate per registry serial, carrying `tCO2Amount` whole tonnes, to `beneficiary`, after a `PASS`. It is one certificate per serial with a quantity, not one per tonne; a holder cannot retire part of a GRO. The attested issue data (project id, vintage, `povHash`, PoV record id, beneficiary) are stored here and returned by `getCarbonIssue(tokenId)`.

*Registry serials.* A serial is accepted, in `submitCarbonClaim` and `bindSerial`, only when:

1. its `registryId` is on the admin's allow-list (`setRegistryAllowed`). The admin must list one id per registry; the contract cannot check that two ids mean the same registry;
2. it is 1 to 128 bytes (`MAX_SERIAL_LENGTH` of the certificate contract) and in canonical form: ASCII `0-9`, `A-Z` and `-` only, a hyphen only between two alphanumeric characters (section 4.18). The chain converts nothing;
3. it fits the registry's format (`registryFormat(registryId)`);
4. no certificate of either family holds its key (`EnergyCertificate.tokenOfSerial` returns 0).

The format of a registry is set with `setRegistryFormat(registryId, fieldCount)`:

| `fieldCount` | Serials accepted | Key and fact computed over |
|---|---|---|
| 0 (free; the default for every registry) | any canonical serial | the serial with every hyphen removed: `ABC-123`, `AB-C123` and `ABC123` are one serial |
| 1 | canonical serials with no hyphen | the serial itself |
| n ≥ 2 | canonical serials with exactly n − 1 hyphens (n non-empty fields) | the serial as spelled, hyphens included: `AB-1-23` and `AB-12-3` are two serials |

The largest accepted `fieldCount` is 64 (`(MAX_SERIAL_LENGTH + 1) / 2`): n fields need at least 2n − 1 bytes. The format is locked once a serial of the registry has been used (`registrySerialsUsed(registryId) != 0`, counting GROs issued and CLEs bound), because keys and fact hashes already written would not match a new format. Set the format before the registry's first serial. In the free format two serials that differ only in where a hyphen stands (`12-345` and `123-45`) are one key; a registry whose serials have fields of variable width needs a fixed format. A serial that names a range of units is one opaque string: two different strings whose ranges overlap are two keys here, and refusing the second is a duty of the registry attestor, off-chain. The allow-list and the format are independent settings; set both.

(The deployment script allows the registries `I-REC`, `VERRA` and `GOLD-STANDARD`, with id `keccak256("registry.<name>")`, and the energy programmes `REC`, `I-REC` and `GO`, with id `keccak256(<name>)`. It sets no format, so these registries start in the free format. These are script defaults, not contract rules.)

*Retirement.* ETT units cannot be retired directly; they leave a balance only when consumed into CLE certificates. Certificates are retired in `EnergyCertificate` (section 4.16) by their owner or an approved address. Devices are retired here with `retireDevice`, which is unrelated to certificate retirement.

**Constants.**

| Name | Value | Meaning |
|---|---|---|
| `KWH_PER_ETT` | 10 | kWh per ETT unit; checked at deployment to equal `EnergyLedger.KWH_PER_UNIT` |
| `ETT_PER_CLE` | 100 | ETT units consumed per CLE (1 MWh) |
| `MAX_CLE_PER_CALL` | 50 | most CLEs one `mintCLE` call mints (keeps the call under 8,000,000 gas) |
| `MAX_WINDOW_SECONDS` | 31 days (2,678,400 s) | longest meter window |
| `MAX_VALID_FROM_LEAD` | 1 day (86,400 s) | how far in the future `validFrom` may be at registration |
| `WATT_SECONDS_PER_KWH` | 3,600,000 | used in the plausibility check |
| `MAX_DEFAULT_ADMIN_DELAY` | 30 days | longest delay of an admin hand-over |
| `METER_WINDOW_FACT_TYPE` | `keccak256("METER_WINDOW")` | fact type of meter schemas |
| `ETT_MINT_PURPOSE` | `keccak256("ETT_MINT")` | purpose of meter schemas |
| `REGISTRY_SERIAL_FACT_TYPE` | `keccak256("REGISTRY_SERIAL")` | fact type of carbon and binding schemas |
| `GRO_ISSUE_PURPOSE` | `keccak256("GRO_ISSUE")` | purpose of carbon schemas |
| `CLE_BIND_PURPOSE` | `keccak256("CLE_BIND")` | purpose of binding schemas |
| `CLE_MINT_REASON` | `keccak256("CLE_MINT")` | reason recorded in the ledger for units consumed by `mintCLE` |
| `OPERATOR_ROLE` | `keccak256("OPERATOR_ROLE")` | role id |
| `PAUSER_ROLE` | `keccak256("PAUSER_ROLE")` | role id |

**Roles.**

| Role | Can | Cannot |
|---|---|---|
| `DEFAULT_ADMIN_ROLE` (one holder; OpenZeppelin `AccessControlDefaultAdminRules`) | `setMeterSchema`, `setCarbonSchema`, `setSerialBindSchema`; `setRegistryAllowed`; `setRegistryFormat` (until the registry's first serial); `setEnergyProgramme`; grant and revoke roles; `unpause`; hand the admin role over in two steps after the delay (at most 30 days) | mint ETT or certificates; change a device; renounce the admin role or hand it to the zero address (both revert `DefaultAdminRequired`); change the gate, ledger, certificate contract or application id |
| `OPERATOR_ROLE` | `registerDevice`, `retireDevice`, `setDeviceMaxPower` | change a device's producer, metadata hash or `validFrom`; reactivate a retired device; mint anything |
| `PAUSER_ROLE` | `pause` | `unpause`; anything else |
| Anyone | `submitMeterWindow`, `submitCarbonClaim`, `bindSerial` (the result depends only on the attestations) | choose the subject, schema or fact hash; direct ETT to anyone but the registered producer |
| Holder of ETT | `mintCLE` from its own balance | consume another address's units |

No role can mint: ETT needs a `PASS` for a device window, a GRO a `PASS` for a registry serial, a CLE 100 consumed ETT, and a CLE's serial a `PASS` for that token, serial and programme type. The trust of this stream sits in who the attestors are, which the network admin and the PoV application owner decide in the PoV registry. A device's validity interval and maximum power bound what a compromised meter key can attest for it. The deployment script grants `OPERATOR_ROLE` to the operator address and `PAUSER_ROLE` to the guardian address.

**Main functions.**

*Admin (`DEFAULT_ADMIN_ROLE`).*

- `setMeterSchema(schemaId)`, `setCarbonSchema(schemaId)`, `setSerialBindSchema(schemaId)`: select the schema in force. Can be called again to follow a new schema version. Refuse with `ZeroSchemaId`, `SchemaNotActive`, or `SchemaMismatch` (not global, or wrong fact type or purpose).
- `setRegistryAllowed(registryId, allowed)`: add or remove a registry. Removing stops new serials; existing certificates keep theirs. Refuses `ZeroRegistryId`.
- `setRegistryFormat(registryId, fieldCount)`: set the serial format. Refuses `ZeroRegistryId`, `RegistryFormatLocked` (a serial of the registry was used), `RegistryFormatUnsatisfiable` (above 64).
- `setEnergyProgramme(programmeType, allowed)`: add or remove an energy programme a CLE may be labelled with. Refuses `ZeroProgrammeType`. The admin must list energy-attribute programmes only, never a carbon programme; the contract cannot tell them apart.
- `unpause()`.
- Inherited: `grantRole`, `revokeRole`, `beginDefaultAdminTransfer`, `acceptDefaultAdminTransfer`, `cancelDefaultAdminTransfer`, `changeDefaultAdminDelay` (refuses above 30 days with `DefaultAdminDelayTooLong`). `renounceRole` of the admin role refuses `DefaultAdminRequired`.

*Operator (`OPERATOR_ROLE`).*

- `registerDevice(deviceId, producer, metadataHash, maxPowerWatts, validFrom, replaces)`: register a device. Refuses `ZeroDeviceId`, `ZeroAddress`, `ZeroMetadataHash`, `ZeroMaxPower`, `ZeroValidFrom`, `ValidFromTooLate`, `DeviceExists`, `MetadataInUse`, `ReplacesMismatch`, `DeviceNotFound` (unknown `replaces`), `ReplacedDeviceNotRetired`, `DeviceAlreadyReplaced`, `ValidFromBeforePredecessorEnd`.
- `retireDevice(deviceId, validUntil)`: retire for good. Refuses `DeviceNotFound`, `DeviceIsRetired`, `InvalidValidUntil`.
- `setDeviceMaxPower(deviceId, maxPowerWatts)`: change the power bound for windows submitted from now on; minted windows are not re-examined. Refuses `DeviceNotFound`, `DeviceIsRetired`, `ZeroMaxPower`.

*Anyone.*

- `submitMeterWindow(deviceId, windowStart, windowEnd, kWh, prevEntryId, povHash, attestations)` → `(minted, outcome, entryId)`: verify and mint ETT. Reverts with `EnforcedPause`, `DeviceNotFound`, `InvalidWindow`, `WindowTooLong`, `WindowNotEnded`, `WindowBeforeValidFrom`, `WindowAfterValidUntil`, `ZeroKWh`, `KWhNotMultipleOfTen`, `ReadingAboveCapacity`, `SchemaNotConfigured`, `InvalidWindowHint`, `WindowOverlap`, or the gate's own errors (for example `GatePaused`). A gate verdict other than `PASS`, and an exact duplicate, return `minted = false` without reverting.
- `submitCarbonClaim(beneficiary, tCO2Amount, programmeType, registryId, serial, projectId, vintage, povHash, attestations)` → `(issued, outcome, tokenId)`: verify and mint one GRO. Reverts with `EnforcedPause`, `ZeroAddress`, `ZeroAmount`, `ZeroRegistryId`, `RegistryNotAllowed`, `EmptySerial`, `SerialTooLong`, `SerialNotCanonical`, `SerialFormatMismatch`, `SerialAlreadyUsed`, `SchemaNotConfigured`, or gate errors. A non-`PASS` verdict returns `issued = false` and emits `CarbonClaimRejected`. `programmeType` is not checked against the energy-programme allow-list, deliberately: that list holds the labels a producer may declare on a CLE, while a GRO's label is a carbon programme (for example VCU) that the registry attestor signs as part of the subject. A GRO's label is therefore exactly what its attestors signed.
- `bindSerial(tokenId, registryId, serial, povHash, attestations)` → `(bound, outcome)`: verify and attach a serial to a CLE. Reverts with `EnforcedPause`, `ZeroRegistryId`, `ERC721NonexistentToken` (from the certificate contract), `NotCLE`, `SerialAlreadyBound`, `CertificateIsRetired`, `RegistryNotAllowed`, `EmptySerial`, `SerialTooLong`, `SerialNotCanonical`, `SerialFormatMismatch`, `SerialAlreadyUsed`, `SchemaNotConfigured`, or gate errors. A non-`PASS` verdict returns `bound = false` and emits `SerialBindRejected`.

*ETT holder.*

- `mintCLE(count, programmeType)` → `(firstTokenId, consumptionId)`: consume `100 × count` units and mint `count` CLEs to the caller. Reverts with `EnforcedPause`, `InvalidCount`, `ProgrammeNotAllowed`, or the ledger's `InsufficientBalance`.

*Views (selection).* `getDevice`, `getWindow`, `findWindowHint`, `deviceCount`, `deviceIdAt`, `deviceCountOf`, `deviceOfProducerAt`, `deviceOfMetadata`, `getCarbonIssue`, `ettConsumedForCLE` (always 100 × the number of CLEs), `registryAllowed`, `registryFormat`, `registrySerialsUsed`, `energyProgrammeAllowed`, `meterSchemaId`, `carbonSchemaId`, `serialBindSchemaId`, and the subject and fact helpers listed above.

**Main events.** `DeviceRegistered`, `DeviceRetired`, `DeviceMaxPowerSet`; `MeterWindowMinted`, `MeterWindowRejected`; `CLEMinted`; `CLESerialBound`, `SerialBindRejected`; `CarbonCertificateIssued`, `CarbonClaimRejected`; `MeterSchemaSet`, `CarbonSchemaSet`, `SerialBindSchemaSet`, `RegistryAllowedSet`, `RegistryFormatSet`, `EnergyProgrammeSet`; plus the inherited `Paused`, `Unpaused` and access-control events. `CarbonClaimRejected` and `SerialBindRejected` carry `keccak256` of the serial as submitted, not of its key, so rejections of one serial written with different hyphens do not share that field.

**Pause behaviour.** `PAUSER_ROLE` pauses; only the admin unpauses. While this contract is paused, `submitMeterWindow`, `mintCLE`, `bindSerial` and `submitCarbonClaim` revert. Configuration by the admin and the operator still works, and certificates still transfer and retire (`EnergyCertificate` has no pause). If the PoV gate is paused, `submitMeterWindow` (for a new window), `bindSerial` and `submitCarbonClaim` revert with the gate's `GatePaused`; `mintCLE`, configuration, the answer to an exact duplicate window, transfers and retirement keep working.

**What cannot change after deployment.** The contract is not upgradeable. Fixed for ever: the gate, the PoV registry (read from the gate at deployment), the ledger, the certificate contract, the application id, all constants, and the longest serial length (read from the certificate contract at deployment). For a device: its producer, metadata hash and `validFrom`; once set, its `validUntil` and its successor link. A registry's format, once a serial of it has been used. The contract cannot be left without an admin.

### 4.15 `EnergyLedger`

**Purpose.** `EnergyLedger` holds ETT balances: non-transferable units of verified energy production, 1 unit = 10 kWh. It records one entry per minted meter window and one record per consumption.

**Where it runs.** EDMA L2 (today the local devnet, chain id 741; no public network yet). Address key `EnergyLedger` in `deployments/<network>/addresses.json`.

**How it works.**

- ETT has no decimals: balances are whole units, and 1 unit stands for exactly 10 kWh (`KWH_PER_UNIT = 10`).
- It is not an ERC-20. There is no transfer, approve or allowance function. A producer's units can only appear through `mint` (one entry per attested meter window) and disappear through `consume` (when converted into CLE certificates). Both are callable only by the energy application.
- Each entry records the device, producer, window, kWh, units (`kWh / 10`), the PoV record id that authorised it, and the mint time. A `(deviceId, windowStart, windowEnd)` triple has at most one entry, and a PoV record backs at most one entry.
- Each consumption records the producer, units, a reason (`keccak256("CLE_MINT")` for `mintCLE`) and the time.
- The ledger does not consult the PoV gate. It trusts the application to pass the record id of a `PASS` it has just obtained.
- Invariants stated in the interface: `totalMinted == Σ balanceOf + totalConsumed`; `totalMinted == Σ entry.units`; consumed units never come back.

**Roles.**

| Who | Can | Cannot |
|---|---|---|
| `admin` (immutable address set at deployment, not a role) | call `setApplication` once | anything else: mint, consume, re-point the application, hand over the admin |
| `application` (the `EnergyApplication`, set once) | `mint`, `consume` | — |
| Anyone else | read | move, mint or consume units |

**Main functions.**

- `setApplication(application)` (admin, once): name the energy application. Refuses `NotAdmin`, `ApplicationAlreadySet`, `ZeroAddress`.
- `mint(producer, deviceId, windowStart, windowEnd, kWh, recordId)` (application only): record an entry and credit `kWh / 10` units. Refuses `NotApplication`, `ZeroAddress`, `ZeroDeviceId`, `ZeroRecordId`, `InvalidWindow`, `InvalidKWh` (zero, not a multiple of 10, or ≥ 2^128), `WindowAlreadyMinted`, `RecordAlreadyUsed`.
- `consume(producer, units, reason)` (application only): destroy units. Refuses `NotApplication`, `ZeroUnits`, `ZeroReason`, `InsufficientBalance`.
- Views: `balanceOf`, `mintedOf`, `consumedOf`, `totalMinted`, `totalConsumed`, `totalAvailable`, `getEntry` (empty entry with id 0 for an unknown id), `entryCount`, `getConsumption`, `consumptionCount`, `entryOfWindow`, `entryOfRecord`, `windowKey` (equal to the meter-window fact hash).

**Main events.** `ApplicationSet`, `ETTMinted`, `ETTConsumed`.

**Pause behaviour.** The ledger has no pause of its own. Minting and consuming stop while `EnergyApplication` is paused, because only the application calls them.

**What cannot change after deployment.** Not upgradeable. The admin is immutable; the application, once set, is fixed for ever; `KWH_PER_UNIT` is a constant. The ledger makes no external calls.

### 4.16 `EnergyCertificate`

**Purpose.** `EnergyCertificate` is the ERC-721 contract (name "EDMA Energy Certificate", symbol "EDMA-CERT") for CLE and GRO certificates. It adds three things to a plain ERC-721: only the energy application mints and binds serials; a (registry, serial) pair can be used once, across both families; and a certificate can be retired, after which it can never move.

**Where it runs.** EDMA L2 (today the local devnet, chain id 741; no public network yet). Address key `EnergyCertificate` in `deployments/<network>/addresses.json`.

**How it works.**

| Family | `Family` value | One certificate stands for | `quantity` | Provenance |
|---|---|---|---|---|
| CLE | 1 | 1 MWh | always 100 (ETT units consumed) | `sourceConsumptionId` (ledger consumption); `recordId` zero; `bindRecordId` set once a serial is bound |
| GRO | 2 | one external registry serial (or serial block) | whole tonnes of CO2, no decimals | `recordId` (PoV record of the carbon claim); `sourceConsumptionId` zero |

(`Family.NONE` = 0 is never minted.)

- **Registry reference.** Registry id and serial are both set or both empty. A GRO has one from issue. A CLE is minted without one and can get one later, once, through `bindSerial`, which only the application calls after a `PASS`. Once set, a certificate's registry reference never changes.
- **Serial uniqueness.** This contract's mapping from serial key to token id is the single source of truth for the uniqueness of a (registry, serial) pair across both families. A pair belongs to at most one certificate for ever; retirement does not free it. The key is `serialKey(registryId, serial) = keccak256(abi.encode(registryId, keccak256(S)))`, with `S` as in sections 4.14 and 4.18. The contract keeps no copy of the registry format: it reads `EnergyApplication.registryFormat` each time it checks or keys a serial (before the application is set, or while it has no code, every registry is treated as free format). It also re-checks canonical form, length (`MAX_SERIAL_LENGTH = 128` bytes) and format itself when it mints or binds.
- **Programme type.** For a GRO it is attested at issue. For a CLE it is declared by the producer at mint (from the application's allow-list, or zero), and becomes attested when a serial is bound. Whether a CLE's label is confirmed is readable on-chain: `bindRecordId` is non-zero.
- **Transfer.** Certificates transfer like any ERC-721, with no fee. There is no marketplace contract.
- **Retirement.** `retire(tokenId, retirementRef)` by the owner, the address approved for the token, or an operator approved for all of the owner's tokens. `retirementRef` is a non-zero `bytes32` (for example the hash of a retirement statement). Retirement is permanent: it clears the token's approval, and afterwards every transfer and every new approval reverts. There is no burn; a retired certificate stays as the public record, with `retiredAt`, `retiredBy` and `retirementRef`. A CLE or GRO is retired whole; there is no partial retirement.
- Minting uses `_mint`, not `_safeMint`: no code of the recipient runs during minting.

**Roles.**

| Who | Can | Cannot |
|---|---|---|
| `admin` (immutable address, not a role) | call `setApplication` once | anything else |
| `application` (the `EnergyApplication`, set once) | `mint`, `bindSerial` | retire or move certificates it does not own |
| Owner, approved address or approved operator | transfer (while not retired), `retire` | change a certificate's data or free its serial |
| Anyone | read | — |

**Main functions.**

- `setApplication(application)` (admin, once). Refuses `NotAdmin`, `ApplicationAlreadySet`, `ZeroAddress`.
- `mint(to, params)` (application only): mint one certificate. Refuses `NotApplication`, `ZeroAddress`, `ZeroQuantity`, `ValueOutOfRange`, `RegistryReferenceIncomplete`, `SerialTooLong`, `SerialNotCanonical`, `SerialFormatMismatch`, `InvalidProvenance`, `RegistryReferenceNotAllowed` (CLE with a serial), `RegistryReferenceRequired` (GRO without one), `InvalidFamily`, `SerialAlreadyUsed`.
- `bindSerial(tokenId, registryId, serial, bindRecordId)` (application only): attach a serial to a CLE. Refuses `NotApplication`, `ERC721NonexistentToken`, `NotCLE`, `SerialAlreadyBound`, `CertificateIsRetired`, `ZeroRecordId`, `RegistryReferenceIncomplete`, `SerialTooLong`, `SerialNotCanonical`, `SerialFormatMismatch`, `SerialAlreadyUsed`.
- `retire(tokenId, retirementRef)` (owner or approved): retire for good. Refuses `ERC721NonexistentToken`, `ERC721InsufficientApproval`, `CertificateRetiredAlready`, `ZeroReference`.
- Standard ERC-721 functions. On a retired certificate, transfers revert with `CertificateIsRetired`, and so does a new approval.
- Views: `getCertificate` (reverts for an unknown token), `isRetired`, `serialUsed`, `tokenOfSerial`, `isCanonicalSerial`, `serialKey` (`view`; it reads the format), `registryFormatOf`, `certificateCount` (the highest token id; ids are sequential from 1), `countOf`, `retiredCount`, `retiredCountOf`, `quantityOf`, `retiredQuantityOf`.

**Main events.** `ApplicationSet`, `CertificateMinted`, `SerialBound` (emitted together with the application's `CLESerialBound`, which also carries the programme type), `CertificateRetired`, and the standard ERC-721 `Transfer`, `Approval`, `ApprovalForAll`.

**Pause behaviour.** None. Transfers and retirement work whether or not `EnergyApplication` or the PoV gate is paused. Minting and binding stop when the application is paused, because only it calls them.

**What cannot change after deployment.** Not upgradeable. The admin is immutable; the application, once set, is fixed; `MAX_SERIAL_LENGTH` is a constant. A certificate's family, quantity, programme type, provenance and registry reference never change after they are written; retirement is final; a used serial key stays used.

### 4.17 `PermanentAdmin` (base contract)

**Source:** `packages/contracts/src/settlement/PermanentAdmin.sol`.

#### Purpose

`PermanentAdmin` is an abstract base contract, not deployed on its own. `EDSD`, `TradeSettlement`, `FeeRouter` and `BurnReserve` inherit from it (`L1EDSD` on Ethereum does too). It builds on OpenZeppelin's `AccessControlDefaultAdminRules` and guarantees that each of these contracts always has exactly one admin, which can be handed over but never given up.

The reason: on these contracts a pauser can pause, but only the admin can unpause. Without an admin, a pause would be permanent, and no role could be granted or revoked again.

#### Where it runs

Inside each contract that inherits it. Its functions are called on that contract's address.

#### How it works

- **Exactly one default admin.** `DEFAULT_ADMIN_ROLE` cannot be granted or revoked with `grantRole` / `revokeRole` (OpenZeppelin reverts with `AccessControlEnforcedDefaultAdminRules`), so there is never a second admin. `defaultAdmin()` (also `owner()`) returns it.
- **Two-step hand-over with a delay.** The admin calls `beginDefaultAdminTransfer(newAdmin)`. After `defaultAdminDelay()` seconds, `newAdmin` calls `acceptDefaultAdminTransfer()`. Accepting earlier reverts with `AccessControlEnforcedDefaultAdminDelay`; accepting from another account reverts with `AccessControlInvalidDefaultAdmin`. The admin can call `cancelDefaultAdminTransfer()` in between. `pendingDefaultAdmin()` returns the pending address and the time from which it can accept.
- **Never renounced.** `beginDefaultAdminTransfer(address(0))` and `renounceRole(DEFAULT_ADMIN_ROLE, …)` both revert with `DefaultAdminRequired`. After construction `defaultAdmin()` is never the zero address. Other roles can still be renounced by their holders.
- **Bounded delay.** The delay is a constructor argument (`adminDelay`). It must be at most `MAX_DEFAULT_ADMIN_DELAY` = 30 days, at construction and in every `changeDefaultAdminDelay(newDelay)`; otherwise the call reverts with `DefaultAdminDelayTooLong(delay, max)`. Without the bound, a very long delay could make a started hand-over impossible to complete. A delay change is scheduled, not immediate (OpenZeppelin rules: an increase takes effect after at most `defaultAdminDelayIncreaseWait()` = 5 days; a decrease after the difference between the old and the new delay). `rollbackDefaultAdminDelay()` cancels a scheduled change; `pendingDefaultAdminDelay()` reads it.
- **Zero delay is accepted** by the contracts (for local devnets). The hand-over is then still two steps but immediate. The deploy script refuses a zero delay on a public network.
- **The delay protects only the hand-over of the admin role.** Everything the admin does with the role (granting a role, changing a parameter, admitting a participant) takes effect at once. There is no timelock on any parameter or role grant.
- **The contracts cannot tell whether the admin is a multisig.** That depends on the address given at deployment. The deploy script refuses, on a public network, an admin address without code unless explicitly overridden.

#### Roles

| Role | Can | Cannot |
|---|---|---|
| `DEFAULT_ADMIN_ROLE` | `beginDefaultAdminTransfer`, `cancelDefaultAdminTransfer`, `changeDefaultAdminDelay` (≤ 30 days), `rollbackDefaultAdminDelay`; grant and revoke the contract's other roles | Renounce the role; hand it to the zero address; grant it to a second account; set a delay above 30 days |
| Pending admin | `acceptDefaultAdminTransfer` after the delay | Accept before the delay |
| Holder of any other role | `renounceRole` for its own role | — |

#### Main functions

- `beginDefaultAdminTransfer(newAdmin)`. Refuses: `DefaultAdminRequired` (zero address); OpenZeppelin's access error for a non-admin caller.
- `acceptDefaultAdminTransfer()`. Refuses: `AccessControlInvalidDefaultAdmin`, `AccessControlEnforcedDefaultAdminDelay`.
- `cancelDefaultAdminTransfer()`.
- `changeDefaultAdminDelay(newDelay)`. Refuses: `DefaultAdminDelayTooLong` (checked after the role check).
- `rollbackDefaultAdminDelay()`.
- `renounceRole(role, account)`. Refuses: `DefaultAdminRequired` for `DEFAULT_ADMIN_ROLE`.
- Views: `defaultAdmin`, `owner`, `pendingDefaultAdmin`, `defaultAdminDelay`, `pendingDefaultAdminDelay`, `defaultAdminDelayIncreaseWait`, `MAX_DEFAULT_ADMIN_DELAY`, `hasRole`, `getRoleAdmin`.

#### Main events

OpenZeppelin's `DefaultAdminTransferScheduled(newAdmin, acceptSchedule)`, `DefaultAdminTransferCanceled()`, `DefaultAdminDelayChangeScheduled(newDelay, effectSchedule)`, `DefaultAdminDelayChangeCanceled()`, and `RoleGranted` / `RoleRevoked`. Integrators who depend on these contracts should monitor `RoleGranted` and `DefaultAdminTransferScheduled` on each of them.

#### Pause behaviour

`PermanentAdmin` has no pause of its own. Admin hand-over and role administration work whether or not the inheriting contract is paused.

#### What cannot change after deployment

The rules above are fixed: one admin, two-step hand-over, no renunciation, delay at most 30 days. The admin's address and the delay can change only through the two-step procedures.

### 4.18 `EnergySerial` (library)

**Purpose.** `EnergySerial` defines the one accepted spelling of a registry serial and the hash its uniqueness key and PoV fact hash are built on. It is an internal Solidity library used by `EnergyApplication` and `EnergyCertificate`; it has no address, state, roles or events.

**Where it runs.** Compiled into the two contracts above on EDMA L2. Its canonical-form check is exposed as `EnergyCertificate.isCanonicalSerial`. The SDK has matching off-chain helpers (`isCanonicalSerial`, `canonicalSerial`, `assertCanonicalSerial` in `packages/sdk/src/evidence.ts`).

**How it works.**

*Canonical spelling* (`isCanonical`):

- only ASCII digits `0-9`, upper-case letters `A-Z` and the hyphen `-`;
- at least one character;
- a hyphen only between two alphanumeric characters: none at the start, none at the end, never two in a row.

Lower case, whitespace, other punctuation and non-ASCII bytes are refused. The length limit (128 bytes) is checked by the callers. The chain converts nothing: a non-canonical serial reverts with `SerialNotCanonical`.

*Conversion convention.* Whoever submits a serial converts the registry's print-out first, and the attestors of a registry must share the convention:

1. trim whitespace at both ends;
2. upper-case the letters;
3. write every separator inside the serial (whitespace, `/`, `_`, `.`) as `-`;
4. collapse a run of hyphens to one and drop hyphens at the two ends.

Example from the SDK documentation: `IREC 2025/000123` becomes `IREC-2025-000123`.

*Key hash.*

- `keyHash(serial)`: `keccak256` of the serial with every hyphen (0x2D) removed. It does not check canonical form.
- `keyHashFor(serial, fieldCount)`: `keyHash(serial)` for format 0 (free) and 1; `keccak256(serial)` as spelled, hyphens included, for format n ≥ 2.
- `fitsFormat(serial, fieldCount)`: true for format 0; for format n ≥ 1, true when the serial has exactly n − 1 hyphens. It assumes the serial is canonical, so no field is empty.

In the free format, `ABC-123`, `AB-C123` and `ABC123` are three spellings of one key; the first one used holds it and the others are refused with `SerialAlreadyUsed`. Two converters that disagree only on separators still name the same key; a converter that disagrees on an alphanumeric character names another serial. The certificate stores, and the attestors sign, the spelling that was submitted.

**Known limits.**

- The check is about spelling, not meaning. A serial that names a range of units is one string; two strings with overlapping ranges are two keys. Refusing the second is a duty of the registry attestor, off-chain.
- In the free format, `12-345` and `123-45` are one key. A registry whose serial fields have no fixed width must be given a fixed format (`EnergyApplication.setRegistryFormat`, `fieldCount ≥ 2`) before its first serial, or must not rely on separators to distinguish serials.

**What cannot change after deployment.** The library is compiled into the contracts; its rules cannot change without new contracts.

## 5. The verification step in detail

This section is for whoever produces attestations (an attestor's signing system) and whoever submits them (an application, or a party calling one). The values are those of `packages/contracts/src/pov/PoVGate.sol` and `src/libraries/PoVTypes.sol`. The SDK carries the same constants (`packages/sdk/src/signer.ts`: `POV_DOMAIN_NAME`, `POV_DOMAIN_VERSION`, `ATTESTATION_TYPE`, `attestationDigest`, `recoverAttestor`).

### 5.1 The EIP-712 domain

`PoVGate` is constructed with OpenZeppelin `EIP712("EDMA PoV", "1")`. The domain type is `EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)`, without a salt.

| Field | Value |
|---|---|
| `name` | `"EDMA PoV"` |
| `version` | `"1"` |
| `chainId` | the chain id of the chain the gate runs on (`block.chainid`): 741 on the local devnet; 7410 and 7411 planned for the public testnet and mainnet |
| `verifyingContract` | the address of `PoVGate`, read from `deployments/<network>/addresses.json` |

`PoVGate.DOMAIN_SEPARATOR()` returns the separator and `eip712Domain()` (ERC-5267) describes the domain. Because the chain id and the gate address are part of the domain, a signature made for the devnet, or for another deployment of the gate, does not verify anywhere else.

### 5.2 The `Attestation` type

The type string, exactly as in the code:

```text
Attestation(bytes32 appId,bytes32 subject,bytes32 schemaId,bytes32 povHash,bytes32 factHash,bytes32 role,address consumer,uint64 issuedAt,uint64 expiresAt)
```

`ATTESTATION_TYPEHASH` is its `keccak256`. The struct hash is `keccak256(abi.encode(ATTESTATION_TYPEHASH, appId, subject, schemaId, povHash, factHash, role, consumer, issuedAt, expiresAt))`, and the digest signed is the standard EIP-712 typed-data hash of it. `PoVGate.attestationDigest(claim, role, consumer, issuedAt, expiresAt)` returns the digest, so a signer can check its own computation against the chain.

| Field | Meaning | Who chooses it |
|---|---|---|
| `appId` | The application whose schema and attestors apply. An attestor admitted in another application cannot sign for this one. | The application |
| `subject` | What the claim is about, as the application defines it. For a trade milestone `keccak256(abi.encode(orderId, milestoneId))`; for the energy claims the application computes it on-chain from the submitted data (section 4.14). | The application (computable off-chain with its view functions, for example `TradeSettlement.subjectOf`, `EnergyApplication.meterSubjectOf`) |
| `schemaId` | The schema the claim must satisfy. Since schemas cannot change, signing the id signs its rules. | The application |
| `povHash` | Hash of the normalised evidence. Documents stay off-chain; the attestor states that this evidence supports the claim. | The parties, off-chain |
| `factHash` | Hash of the fact pattern (this bill of lading; this device and window; this registry serial). With the schema's fact type and purpose it forms the uniqueness key, which is therefore signed indirectly. | The parties off-chain for trade; computed on-chain by `EnergyApplication` for energy claims |
| `role` | The role the attestor signs as. It must be one of the attestor's roles in the application. | The attestor |
| `consumer` | The contract that will call `PoVGate.verify` with this attestation (`TradeSettlement` for a milestone, `EnergyApplication` for an energy claim, or a third party's consumer). It is not passed with the attestation: the gate uses `msg.sender`. There is no wildcard. | The attestor, who must know the consumer's address |
| `issuedAt` | Start of validity, Unix seconds. Written by the signer; the gate cannot know when the signature was really made. | The attestor |
| `expiresAt` | End of validity, Unix seconds. | The attestor |

The submitter passes, per attestation, a `PoVTypes.Attestation` with `attestor`, `role`, `issuedAt`, `expiresAt` and `signature` (65-byte ECDSA). Changing any of these values, any claim field, or the consumer makes the signature recover to a different address, and the claim fails with `E_SIG_INVALID`. A malformed signature is also a `FAIL_SIG` verdict, not a revert.

### 5.3 Order of checks in `PoVGate.verify`

`verify(claim, attestations)` first applies three caller checks, in this order. Each reverts the whole transaction; nothing is recorded and no event is emitted, because these are errors of the calling contract, not verdicts on the claim:

1. the gate is paused: `GatePaused()`;
2. the caller is not a consumer of `claim.appId`, or the application is inactive: `NotConsumer(appId, caller)`;
3. more than 16 attestations: `TooManyAttestations(given, max)`.

After that, the first failing check decides the verdict. Nothing reverts: the gate emits `ClaimFailed(appId, subject, schemaId, outcome, reason)` and returns a `Result` with the outcome, a zero `recordId`, the uniqueness key and the reason code. The calling application decides what to do with it; EDMA's applications return it to their caller and emit their own rejection event.

| # | Check | Outcome (enum value) | Reason code | Counted against the attestor |
|---|---|---|---|---|
| 1 | The schema exists in this application and is active | `FAIL_INCOMPLETE` (1) | `E_SCHEMA_NOT_FOUND` | n/a |
| 1b | If the schema uses a shared fact type: the fact type is still registered and the application is still allowed for it | `FAIL_INCOMPLETE` (1) | `E_FACT_TYPE_NOT_ALLOWED` | n/a |
| 2 | At least `schema.minAttestations` attestations | `FAIL_INCOMPLETE` (1) | `E_INSUFFICIENT_ATTESTATIONS` | n/a |
| 3 | For each attestation in array order, checks 3a to 3i completely before the next attestation: | | | |
| 3a | The signature over the digest that names the caller as consumer recovers to `attestor` | `FAIL_SIG` (2) | `E_SIG_INVALID` | no |
| 3b | The attestor is admitted in this application | `FAIL_SIG` (2) | `E_ATTESTOR_UNKNOWN` | no |
| 3b2 | If shared fact type: the network admin approved this key for the fact type | `FAIL_SIG` (2) | `E_ATTESTOR_NOT_NETWORK_APPROVED` | no |
| 3c | The attestor is ACTIVE in the application and not suspended network-wide | `FAIL_REVOKED` (7) | `E_ATTESTOR_NOT_ACTIVE` | yes |
| 3d | The attestor holds `role` in the application | `FAIL_SIG` (2) | `E_ROLE_NOT_ASSIGNED` | yes |
| 3e | `issuedAt ≤ block.timestamp` | `FAIL_STALE` (5) | `E_NOT_YET_VALID` | yes |
| 3f | `block.timestamp ≤ expiresAt` | `FAIL_STALE` (5) | `E_EXPIRED_ATTESTATION` | yes |
| 3g | `block.timestamp ≤ issuedAt + schema.maxAgeSeconds` | `FAIL_STALE` (5) | `E_STALE_ATTESTATION` | yes |
| 3g2 | `issuedAt` is not earlier than the start of the attestor's current active period: `activeSince(appId, attestor)`, and for a shared fact type the later of that and `approvedSince(factType, attestor)` | `FAIL_STALE` (5) | `E_SIGNED_WHILE_INACTIVE` | yes |
| 3h | The same attestor has not appeared earlier in this claim | `FAIL_CONFLICT` (3) | `E_DUPLICATE_ATTESTOR` | no |
| 3i | No other attestor of the same organisation (`orgId`) appeared earlier in this claim | `FAIL_CONFLICT` (3) | `E_SAME_ORG_DUPLICATE` | no |
| 4 | Every required role of the schema is covered by an attestation | `FAIL_INCOMPLETE` (1) | `E_QUORUM_MISSING` | n/a |
| 5 | The application has no VALID record for this subject | `FAIL_DUPLICATE` (4) | `E_SUBJECT_ALREADY_VERIFIED` | n/a |
| 6 | The uniqueness key has never been claimed in `OneClaimLedger` | `FAIL_DUPLICATE` (4) | `E_FACT_ALREADY_CLAIMED` | n/a |

On PASS the gate stores the record as VALID with `consumer = msg.sender`, records which attestor signed in which role, claims the uniqueness key in `OneClaimLedger`, adds a pass to each attestor's figures, emits `ClaimPassed` and returns `(PASS, recordId, uniquenessKey, "PASS")`.

Notes on the table:

- **Seventeen reason codes** in all. `FAIL_PENDING_FUNDS` (6) is never returned by the gate; it is reserved for applications (`TradeSettlement` uses it for `E_ORDER_NOT_FUNDED` and `E_LOCK_RECLAIMED`, section 4.8).
- **Extra attestations** beyond the required roles are allowed. Each must pass 3a to 3i (so its signer must hold the role it signs as), and all count towards `minAttestations`.
- **Fail counts.** For checks 3c to 3g2 the gate adds one to the attestor's `failCount` in the registry, at most once per attestation digest, so resubmitting the same failing attestation does not inflate the figure. The count persists only if the calling transaction does not revert. Nothing suspends an attestor automatically; the figures are informative.
- **Simulate first.** Because a failure is a returned value, a submitter can run the application's entry point with `eth_call` to read the verdict before sending a transaction. The SDK's `simulateVerifyAs` does the same for the gate directly.

### 5.4 Replay, expiry and consumer binding

| Threat | What prevents it |
|---|---|
| The same signature used again for the same claim | Check 5 (`E_SUBJECT_ALREADY_VERIFIED`) while the record is VALID; check 6 (`E_FACT_ALREADY_CLAIMED`) for ever, because the uniqueness key stays claimed even after revocation. |
| The same evidence used for a different subject, order or application | The subject and `appId` are signed; a new subject needs new signatures, and those meet check 6 for the same fact and purpose. For a local fact type another application has its own key space; for a shared fact type the key is common to every allowed application. |
| The same fact used for a different purpose | Allowed once per purpose by design (one bill of lading can back `ON_BOARD`, `CUSTOMS` and `ARRIVAL_QA` once each), because the purpose is part of the key. |
| A signature replayed through another contract | The consumer is part of the digest and is taken from `msg.sender`; through any other consumer the signature recovers to a different address (`E_SIG_INVALID`). |
| A signature replayed on another chain or another gate | The chain id and gate address are in the EIP-712 domain. |
| An old signature used late | `expiresAt` (check 3f) and the schema's `maxAgeSeconds` (check 3g), whichever is earlier. A schema's maximum age is at least 60 seconds and fixed for the schema's life. |
| A signature dated in the future to stay fresh | Check 3e refuses it until `issuedAt` is reached, and check 3g still limits its life from `issuedAt`. |
| A key that signed before it was admitted, or while it was not approved | Check 3g2. Inside an application the rule is complete, because a suspended key is never reinstated (the organisation is admitted again with a new key). Accepted residual at network level: a signature made while the key was suspended network-wide, or while its approval for a shared fact type was withdrawn, and dated after the lift or re-approval, is honoured. The remedy is procedural: revoke and replace a possibly compromised key rather than lifting its suspension. |

Two practical consequences for a signing system: it must know the consumer contract's address for the network it signs for, and `issuedAt` must not be earlier than the block time at which the key's active period began.

### 5.5 Revocation

`PoVGate.revoke(recordId, reason)` can be called by the current owner of the record's application or by the network admin, on a VALID record, also while the gate is paused.

It does:

- set the status to REVOKED, so `isValid(recordId)` returns false, and emit `RecordRevoked(recordId, appId, subject, reason, by)`;
- add one to `reversalCount` of every attestor of the record;
- allow the subject to receive a new record later, from a claim over a different fact.

It does not:

- free the uniqueness key: a revoked fact can never be claimed again;
- change the record hash or the stored attestors, or suspend any attestor;
- notify or reverse anything in an application. A settled milestone stays SETTLED and its USDvf stays released; ETT stays minted; certificates and their serials stay. An application or integrator that must react has to read the record's status itself (for example before accepting a certificate) or act through its own functions (for example `TradeSettlement.setFrozen` on milestones not yet paid; the operations tool `revoked-settlements` lists them);
- reach Ethereum by itself: the new status must be exported (`PoVExporter.exportStatus`), and on Ethereum the record reads VALID until that message is finalized (section 6.5).

A revoked record cannot be revoked again or reinstated.

## 6. End-to-end flows

Amounts of USDvf are in base units (6 decimals). Addresses come from `deployments/<network>/addresses.json`. "Anyone" means the function has no access restriction.

### 6.1 A trade order paid by milestone

*Setup (once per supplier):*

1. The admin Safe admits the supplier as a USDvf participant: `EDSD.admitParticipant(supplier)` (or `admitParticipants`). Without this, funding reverts with `RecipientNotParticipant`. The treasury and `BurnReserve` are admitted by the deployment; check with `EDSD.isParticipant`.
2. The milestone schemas must be active shared-fact schemas of the settlement application in `PoVRegistry`, with attestors admitted by the application and approved by the network admin for the fact type.

*Order:*

3. The operator calls `TradeSettlement.createOrder(orderId, supplier, corridorId, totalValue, milestones)`: 1 to 32 milestones, weights in basis points summing to 10,000, one schema per milestone. Tranche amounts are fixed now. Event `OrderCreated`. A fee preview is available from `FeeRouter.quote`.
4. The buyer pays EDMA off-chain. The operator calls `TradeSettlement.fundOrder(orderId, paymentRef)`. For each milestone `EDSD.mintLocked(supplier, subjectOf(orderId, milestoneId), amount, paymentRef)` mints the tranche locked into the supplier's wallet, and the order's fee terms are copied from `FeeRouter`. Events `LockedMint` per milestone, `OrderFunded`, `OrderFeeTermsFixed`. The order is FUNDED.

*Per milestone:*

5. The event happens. The required attestors sign the claim off-chain: `appId` of the settlement application, `subject = subjectOf(orderId, milestoneId)`, the milestone's `schemaId`, `povHash`, `factHash`, consumer = `TradeSettlement`.
6. Anyone calls `TradeSettlement.settle(orderId, milestoneId, povHash, factHash, attestations)` (optionally simulated first with `eth_call`).
7. On PASS (`settled = true`): the gate writes the record; the fee is computed from the fixed terms; `EDSD.release` frees the tranche in the supplier's wallet and pays half the fee to the treasury and half to `BurnReserve`. Events `MilestoneSettled` (with record id and receipt id), and `OrderCompleted` after the last milestone. With the default fee (0.50 % of the tranche), a 20,000 USDvf tranche leaves 19,900 free with the supplier.
8. Otherwise (`settled = false`): `SettlementRejected(orderId, milestoneId, outcome, reason)`; the milestone stays PENDING. `E_ORDER_NOT_FUNDED`: fund first. `E_MILESTONE_FROZEN`: resolve the freeze. `E_LOCK_RECLAIMED`: the milestone can never be paid; cancel it. A gate code: correct the evidence or signatures and submit again.
9. Read the receipt with `TradeSettlement.getReceipt(receiptId)` and the PoV record with `PoVGate.getRecord(recordId)`.

*Afterwards:* the supplier transfers its free USDvf to other participants (`EDSD.transfer`) or redeems it (section 6.8).

### 6.2 Freeze and cancellation

1. If evidence for a milestone becomes doubtful, the operator calls `TradeSettlement.setFrozen(orderId, milestoneId, true, reason)` (event `MilestoneFrozen`). `settle` then returns `FAIL_REVOKED` / `E_MILESTONE_FROZEN` without consuming evidence. `setFrozen(..., false, reason)` unfreezes it.
2. To cancel one PENDING milestone of a FUNDED order: `TradeSettlement.cancelMilestone(orderId, milestoneId, refundRef)`. `EDSD.reclaim` burns the locked tranche (events `MilestoneCancelled`, `Reclaimed`). If it was the last PENDING milestone, the order becomes COMPLETED (if any milestone settled) or CANCELLED.
3. To cancel the whole order: `TradeSettlement.cancelOrder(orderId, refundRef)`. A CREATED order is only marked CANCELLED; on a FUNDED order every PENDING milestone is reclaimed and settled milestones stay paid. Event `OrderCancelled`.
4. EDMA refunds the buyer off-chain under `refundRef`. Released USDvf is never taken back.
5. Freezing and cancelling work while `TradeSettlement`, the USDvf token or the PoV gate is paused.
6. After a revocation: revoking the record of a settled milestone freezes nothing. `script/ops/run.sh revoked-settlements` lists, for every order with a settled milestone whose record is now REVOKED, the milestones still open and whether each is frozen (an unfrozen one is a finding; the weekly checks repeat it), and `revoked-settlements -- --freeze-plan --incident INC-<n>` plans `setFrozen` for each, sent by the operator.
7. Recovery case: if `TradeSettlement` lost `CONTROLLER_ROLE` with locks still open, either the admin grants the role back, or the admin calls `EDSD.reclaimFor(tradeSettlement, lockId, refundRef)` per lock (which retires that controller for good), after which the operator cancels the affected milestones.

### 6.3 Fee, buyback, EDM burn and report to Ethereum

1. Each settlement sends half of the fee to `BurnReserve` in USDvf (inside `EDSD.release`).
2. The admin Safe sets the price bound once (`BurnReserve.setMinEdmPerEdsd`) and the limits (`periodCap`, `periodLength`, `maxBuybackAmount`, `buybackWindow`), and admits the buyback desk as a participant (`EDSD.admitParticipant(desk)`).
3. The operator checks the room (`periodAllowance()`, `minBuybackAmount()`, no `overdueBuybacks()`) and calls `BurnReserve.openBuyback(edsdAmount, desk, ref)`. The USDvf goes to the desk. Event `BuybackOpened` with the deadline `dueAt`.
4. Off-chain, the desk converts the USDvf (while closed, by redeeming it with EDMA), buys EDM on Ethereum and bridges it to the operator on L2 through the standard bridge, which mints `L2EDM`.
5. The operator approves the reserve for the EDM and calls `BurnReserve.closeBuyback(id, edmAmount, purchaseRef)` before `dueAt`. The reserve checks the price bound (`PriceAboveBound` if too little EDM), pulls the EDM and burns it through `L2EDM.burn`, so that the L2 supply falls. Event `BuybackClosed` (with the implied price, `destroyedInSupply` and `late`). `L2EDM.totalBurned` grows and `PermanentBurn` is emitted.
6. If the purchase fails: the operator approves the reserve for the USDvf and calls `BurnReserve.cancelBuyback(id, reason)`.
7. Anyone (normally the keeper) calls `L2EDM.reportBurned(minGasLimit)` with `minGasLimit` between 400,000 and 1,000,000. Event `BurnReported`; a message carrying the cumulative `totalBurned` is sent to Ethereum.
8. The message is proven and, after the withdrawal delay (7 days with standard values), finalized on Ethereum; it is replayed with `L1CrossDomainMessenger.relayMessage` if it failed.
9. `L1EDMBurnLedger.receiveTotalBurned(totalBurned)` raises `burnedOnL2` (event `BurnedOnL2Updated`); a value not above the current one is ignored, one above the bridge's escrow is refused (`BurnedExceedsEscrow`, replayable).
10. Anyone reads `L1EDMBurnLedger.effectiveTotalSupply()`, which is the Ethereum token's `totalSupply()` minus `burnedOnL2`. The Ethereum token's own `totalSupply()` does not change: the burned EDM stays in the bridge's escrow on Ethereum.

### 6.4 A record exported to Ethereum and read by an Ethereum contract

1. The record exists on `PoVGate` on EDMA L2.
2. Anyone calls `PoVExporter.exportRecord(recordId, minGasLimit)` with `minGasLimit` between `MIN_RECORD_GAS_LIMIT` (2,200,000) and `MAX_GAS_LIMIT` (10,000,000). Event `RecordExported` with the message nonce.
3. Optionally, anyone calls `PoVExporter.exportAttestors(recordId, minGasLimit)` with at least `minAttestorsGasLimit(recordId)` (200,000 + 335,000 per attestor).
4. The proposer proposes an output covering that L2 block. The relayer (or anyone) proves the withdrawal on Ethereum with `proveWithdrawalTransaction`.
5. After the delay (7 days with standard values) anyone finalizes it with `finalizeWithdrawalTransactionExternalProof`. The messenger calls `PoVMirror.receiveRecord(record, version, recordHash, nonce)`; the mirror checks the sender, version and hash, stores the record and emits `RecordMirrored`. A failed delivery is replayed with `L1CrossDomainMessenger.relayMessage`.
6. An Ethereum contract reads `PoVMirror.getRecord(recordId)` or `isValid(recordId)`, checks every field it relies on (application, schema, subject, consumer), checks `recordOf(appId, subject) == recordId`, applies its own waiting period after `receivedAt(recordId)` to leave time for a revocation to arrive, and refuses while the rollup's L1 messenger is paused (`paused()` on `PoVMirror.MESSENGER()`). `src/export/examples/PoVGatedEscrowExample.sol` shows these checks; it is an example, not a production contract.

### 6.5 A revocation propagated to Ethereum

1. On EDMA L2 the application owner or network admin calls `PoVGate.revoke(recordId, reason)`. Event `RecordRevoked`. Nothing is sent to Ethereum by this.
2. The keeper (or anyone) finds `PoVExporter.isStatusStale(recordId)` true and calls `PoVExporter.exportStatus(recordId, minGasLimit)` with at least `MIN_STATUS_GAS_LIMIT` (250,000). Event `StatusExported`.
3. The message is proven, waits out the withdrawal delay, is finalized, and is replayed if it failed.
4. The messenger calls `PoVMirror.receiveStatus(recordId, REVOKED, nonce)`. REVOKED is applied for good, whatever the order of arrival. Event `StatusMirrored`. `isValid(recordId)` becomes false.
5. Delivery can be checked by comparing `PoVMirror.lastNonce(recordId)` on Ethereum with `PoVExporter.exportCount(recordId)` on L2. Until delivery, the record reads VALID on Ethereum, unless a later record of the same subject has already arrived (then it reads REVOKED as superseded).

### 6.6 Energy: meter reading to retired certificate

Preconditions, set once: the energy application, its schemas and approved attestors exist in `PoVRegistry`; the `EnergyApplication` admin has set the schemas (`setMeterSchema`, `setSerialBindSchema`), allowed the registry (`setRegistryAllowed(registryId, true)`), set a fixed serial format for it if needed (`setRegistryFormat`, which must be done before the registry's first serial), and allowed any programme label producers will use (`setEnergyProgramme`).

1. The operator registers the device: `EnergyApplication.registerDevice(deviceId, producer, metadataHash, maxPowerWatts, validFrom, replaces)`.
2. A metering window `[windowStart, windowEnd)` ends. It must lie within the device's validity interval, be at most 31 days long, and carry a reading in kWh that is a non-zero multiple of 10 within the device's power bound. Off-chain, compute the subject with `meterSubjectOf(deviceId, producer, windowStart, windowEnd, kWh)` and the fact with `meterFactOf(deviceId, windowStart, windowEnd)`; the meter attestors sign with consumer = `EnergyApplication`.
3. Get the list position with `findWindowHint(deviceId, windowStart)` (`eth_call`).
4. Anyone calls `submitMeterWindow(deviceId, windowStart, windowEnd, kWh, prevEntryId, povHash, attestations)`. On PASS the producer receives `kWh / 10` ETT in `EnergyLedger` (events `MeterWindowMinted`, `ETTMinted`). Otherwise `minted = false` and `MeterWindowRejected`. On `InvalidWindowHint`, repeat step 3.
5. The producer, holding at least 100 ETT per certificate, calls `mintCLE(count, programmeType)` (`count` 1 to 50). ETT is consumed and `count` CLE certificates (one MWh each) are minted to the producer (`CLEMinted`, `ETTConsumed`, `CertificateMinted`).
6. The CLE can be transferred with the standard ERC-721 functions.
7. To bind an external registry serial: convert the serial to its canonical form (section 4.18), check `EnergyCertificate.isCanonicalSerial` and that `tokenOfSerial(registryId, serial)` is zero; compute `bindSubjectOf(tokenId, registryId, serial, programmeType)` and `bindFactOf(registryId, serial)`; the registry attestor signs. Anyone calls `EnergyApplication.bindSerial(tokenId, registryId, serial, povHash, attestations)` before the certificate is retired. On PASS: `CLESerialBound`, `SerialBound`. Otherwise `bound = false`, `SerialBindRejected`.
8. The owner (or an approved address) retires the certificate: `EnergyCertificate.retire(tokenId, retirementRef)` with a non-zero reference. Event `CertificateRetired`. The certificate can no longer move, and its serial stays used.

### 6.7 Carbon certificate per registry serial

1. Preconditions: `setCarbonSchema` done; the registry allowed; its fixed format set if needed, before its first serial.
2. Off-chain: convert the serial to canonical form (at most 128 bytes) and check that it is unused (`tokenOfSerial`). Compute `carbonSubjectOf(projectId, vintage, registryId, serial, tCO2Amount, beneficiary, programmeType)` and `carbonFactOf(registryId, serial)`; the attestors the carbon schema requires sign (the deployment script's schema requires a verifier and a registry role).
3. Anyone calls `EnergyApplication.submitCarbonClaim(beneficiary, tCO2Amount, programmeType, registryId, serial, projectId, vintage, povHash, attestations)`. On PASS one GRO certificate carrying `tCO2Amount` whole tonnes is minted to `beneficiary` (`CarbonCertificateIssued`, `CertificateMinted`). Otherwise `issued = false`, `CarbonClaimRejected`. A registry serial can back one certificate, across both families.
4. The owner retires the whole certificate with `EnergyCertificate.retire(tokenId, retirementRef)`. There is no partial retirement.

Revoking the PoV record of a meter window, a GRO or a serial binding does not remove ETT, certificates or serials, and does not free the window or serial (section 5.5). An integrator that relies on a certificate should check the validity of its PoV record itself (`recordId` of a GRO, `bindRecordId` of a bound CLE). A CLE cannot be traced on-chain to particular meter windows, because ETT is fungible.

### 6.8 USDvf redemption

1. The holder has free USDvf (`EDSD.freeBalanceOf(holder)`).
2. Off-chain, the holder completes EDMA's verification and agrees a payout reference (`payoutRef`, a `bytes32`, for example a hash of the payout instruction). Who is entitled to a payout, and on what terms, is decided off-chain and is not visible on-chain.
3. The holder calls `EDSD.requestRedemption(amount, payoutRef)`. The whole amount moves into escrow in the token contract; the request is PENDING and carries the redemption fee fixed now (zero unless the admin set a rate; quote it beforehand with the SDK's `quoteRedemptionFee`). Event `RedemptionRequested(…, amount, fee, payoutRef)`. This works whether or not the holder is still a participant.
4. EDMA pays out off-chain.
5. The redeemer calls `EDSD.settleRedemption(redemptionId)`, which burns `amount − fee` and transfers the fee to the fee recipient (event `RedemptionSettled(…, burned, fee)`), or, if the payout cannot be made, `EDSD.rejectRedemption(redemptionId, reason)`, which returns the whole escrow to the holder as free USDvf, with no fee (event `RedemptionRejected`).
6. State is read with `EDSD.getRedemption(redemptionId)`. A holder cannot withdraw a request, and there is no deadline. A paused token blocks steps 3 and 5 (settle), not rejection.

## 7. Security model and known limits

### 7.1 Roles and keys

| Key | Holds | Can | Cannot |
|---|---|---|---|
| **Network admin** | `PoVRegistry.networkAdmin` | Register applications (unless registration is open); register shared fact types, allow applications for them, register their purposes, approve attestor keys for them; suspend an attestor network-wide; deactivate an application; revoke any record; set the guardian; pause and unpause the gate; set the exporter's mirror once | Create or change a record; free a uniqueness key; move tokens. Transfers in two steps, without delay |
| **Application owner** | Per `appId` in `PoVRegistry` | Create and deactivate schemas; admit, suspend and revoke attestors; name consumers; revoke the application's records | Change a schema; reinstate a suspended key; make its own keys count for a shared fact type, or invent a purpose for one; release USDvf or mint energy assets directly. Two-step transfer, no delay |
| **Admin Safe** | `DEFAULT_ADMIN_ROLE` on `EDSD`, `TradeSettlement`, `FeeRouter`, `BurnReserve`, `EnergyApplication` (one admin per contract; the deployment uses one Safe address); on Ethereum, `L1EDSD` when deployed | Grant and revoke the contract's roles; set its parameters within bounds; unpause; for `EDSD` admit and remove participants and open transfers for good | See section 7.3 |
| **Guardian** | The registry's guardian (pauses the gate) and `PAUSER_ROLE` on `EDSD`, `TradeSettlement`, `BurnReserve`, `EnergyApplication`: one address in the deployment | Pause each of these | Unpause, move or change anything. The deployment refuses a guardian equal to the admin. One key can stop the whole protocol on L2 |
| **Operator** | `OPERATOR_ROLE` on `TradeSettlement`, `BurnReserve` and `EnergyApplication`: one address in the deployment | Create, fund, freeze and cancel orders; open, close and cancel buybacks within the admin's limits; register and retire devices | Release a tranche or take back released USDvf; mint ETT or certificates; change fees, limits or recipients; admit participants |
| **Redeemer** | `REDEEMER_ROLE` on `EDSD` | Settle or reject redemption requests | Mint, touch locks or move free balances |
| **`TradeSettlement`** | `CONTROLLER_ROLE` on `EDSD` | Mint locked USDvf; release or reclaim its own locks | Touch another controller's locks |
| **Relayer, keeper, submitters** | No role | Call the open functions (`settle`, `submitMeterWindow`, export functions, `reportBurned`, prove and finalize) | Anything restricted |

On a public network the deployment script refuses to run if the operator or the redeemer key is the deployer's, or if the admin delay is zero or the admin has no code (unless overridden); at the end the deployer renounces every role it holds, and the admin Safe accepts each hand-over after the delay. The contracts themselves cannot tell whether an admin is a multisig. No Safe with real owners exists yet; on the devnet every role is held by public test keys.

`EnergyLedger`, `EnergyCertificate`, `OneClaimLedger` and `L1EDMBurnLedger` have a one-time setter, used during deployment and of no use afterwards. `PoVMirror`, `EdmSink` and `L2EDM` have no privileged caller at all.

### 7.2 Pause behaviour

In every contract with a pause, the key that pauses cannot unpause, and the admin that can unpause cannot be renounced.

| Contract | Paused by | Unpaused by | Stops | Keeps working |
|---|---|---|---|---|
| `PoVGate` | guardian or network admin | network admin | `verify` for every application (reverts `GatePaused`) | `revoke`; all views. Application verdicts given without the gate (unfunded order, frozen milestone, exact duplicate meter window) |
| `EDSD` (USDvf) | `PAUSER_ROLE` | admin | `transfer`, `transferFrom`, `mintLocked`, `release`, `requestRedemption`, `settleRedemption` | `reclaim`, `reclaimFor`, `rejectRedemption`, `approve`, role and participant administration, `openTransfers`, views |
| `TradeSettlement` | `PAUSER_ROLE` | admin | `createOrder`, `fundOrder`, `settle` | `setFrozen`, `cancelMilestone`, `cancelOrder`, fee-recipient setters, views |
| `BurnReserve` | `PAUSER_ROLE` | admin | `openBuyback` | `closeBuyback`, `cancelBuyback`, `burnStray`, `sweepAfterCap` (but `cancelBuyback` and `sweepAfterCap` move USDvf, so they stop while the USDvf token is paused) |
| `EnergyApplication` | `PAUSER_ROLE` | admin | `submitMeterWindow`, `mintCLE`, `bindSerial`, `submitCarbonClaim` | Configuration; certificate transfers and retirement (in `EnergyCertificate`) |
| `L1EDSD` (Ethereum, later) | its own `PAUSER_ROLE` | its admin | Every movement, mints included | Views |
| `FeeRouter`, `EnergyLedger`, `EnergyCertificate`, `PoVExporter`, `PoVMirror`, `L2EDM`, `L1EDMBurnLedger` | no pause | | | |

A settlement can thus be stopped by three independent pauses (gate, USDvf, settlement); in each case nothing is recorded and the same evidence can settle after the unpause. A paused USDvf freezes every holder, including third parties, and blocks redemption requests; under the closed loop a long pause leaves holders with no exit until it is lifted. Buyback deadlines keep running during a USDvf pause.

### 7.3 What the admin can and cannot do

Every admin action takes effect at once. The delay of the admin model applies only to handing over the admin role itself (two steps, at most 30 days); there is no timelock on parameters or role grants.

The admin **can**:

- grant `CONTROLLER_ROLE` on `EDSD` to any address, which could then mint USDvf outside settlement (it could not touch `TradeSettlement`'s locks). Integrators should monitor `RoleGranted` on `EDSD`;
- admit and remove USDvf participants, and open transfers, which cannot be undone. Monitor `ParticipantSet` and `TransfersOpened`;
- burn the locks of a controller that has lost its role (`reclaimFor`), which retires that controller for good;
- redirect the treasury and burn-reserve shares of future fees, including on orders funded earlier;
- change fee rates (at most 10 %) and cumulative caps (0.01 % to 10 %) for orders funded afterwards;
- set the buyback limits and the price bound;
- set the energy schemas, the registry and programme allow-lists, and a registry's serial format before its first serial;
- grant and revoke operator, redeemer and pauser roles, and unpause.

The admin **cannot**:

- release a lock or take back USDvf already released to a supplier;
- burn the lock of a settlement contract that still holds `CONTROLLER_ROLE`;
- change an order's schedule, supplier, total, schemas or fixed fee terms;
- re-point `TradeSettlement` or `EnergyApplication` to another gate, token, ledger or fee router (these are immutable);
- set a fee above 10 % or remove the cumulative cap;
- close USDvf again after opening it, or admit the bridge or any OP Stack predeploy as a participant;
- block one holder's redemption (only the pause, which affects everyone);
- take USDvf out of `BurnReserve` before the burn cap is reached, or remove the price bound once set;
- mint ETT or certificates, or change a schema;
- renounce the admin role or hand it to the zero address, or upgrade any contract.

The network admin and the application owners hold the trust of verification: whoever admits the attestors of an application, and for shared fact types whoever approves them network-wide, decides what a PASS is worth.

### 7.4 Non-upgradeability

No contract uses a proxy. The wiring between contracts is fixed: the registry and ledger in the gate, the gate in the registry and the ledger (set once), the gate, token, fee router and application id in `TradeSettlement`, the gate, ledger and certificate contract in `EnergyApplication`, the application in `EnergyLedger` and `EnergyCertificate` (set once), the mirror in the exporter (set once). Schemas cannot be changed. A change of logic means a new deployment at new addresses and a migration; records, locks and certificates of the old deployment stay where they are. An integrator should pin the addresses it trusts per network and watch for announcements of a new deployment.

The OP Stack contracts of the rollup are standard and upgradeable by their own owner; that owner is part of the rollup's trust model (section 3.4).

### 7.5 Reviews and audit

- Three internal adversarial review rounds were run on 1 Dec 2026 (the first split into PoV core and export, money, and energy). Their findings were fixed or accepted as documented limits, each with a regression test. 1,910 contract tests run locally.
- **No external audit has been done, none has started, and the code is not frozen.** Internal reviews do not replace an audit.
- Not covered by the internal reviews: the relayer and keeper in any recorded depth; a line-by-line review of `L1EDSD`, `L2EDM` and `L1EDMBurnLedger` (they were reached through invariant tests); the USDvf closed loop, which was added after the three rounds; the operations material, the demo script, the SDK and the explorer; the OP Stack configuration; economic and legal questions. No formal verification or coverage figure is reported.

### 7.6 Known limits that matter to an integrator

These are accepted as built. Each follows from the code and is documented in the specification (`docs/EDMA_L2_Specification.md`, sections 16 and 17.6).

1. **A PASS is as good as the attestors.** Colluding or compromised attestors can produce a PASS for an event that did not happen, limited by the schema's roles, one attestation per organisation, freshness, the one-claim rule and, for meters, the device's validity interval and power bound. There is no bond and no automatic suspension; fail and reversal counters are informative only.
2. **Post-dated signatures after a network-level lift** are honoured (section 5.4). Remedy by procedure: revoke and replace.
3. **Revocation reverses nothing** in an application: settled milestones stay paid, ETT and certificates stay (section 5.5). It does not freeze anything either: when the record of a settled milestone is revoked, the order's open milestones stay settleable until the operator freezes or cancels them. The contracts are deliberately not coupled; the operations tool `revoked-settlements` and the weekly checks list such milestones (section 6.2).
4. **Ethereum learns slowly, and only if someone sends.** Records and revocations reach the mirror only after somebody exports them and the withdrawal delay passes: 7 days on a public network with the rehearsed release and standard values. Meanwhile a revoked record reads VALID on Ethereum. The keeper exists but is not operated as a service. While the rollup's L1 messenger is paused, nothing arrives and the mirror gives no sign.
5. **Mirror corner cases.** When two records of one subject are verified and both revoked within one L2 block, `recordOf` returns the lower id, which may be the earlier record. When two records of one subject from one L2 block are both stored VALID on the mirror, they read REVOKED until the missing revocation arrives, including the one that is VALID on L2. `storedStatusOf` and `isSuperseded` tell the cases apart. Attestor suspensions are not mirrored, and "not on the mirror" says nothing about the L2 ledger.
6. **USDvf is a claim on EDMA.** The token proves no reserves; funding, redemption, holder verification and refunds are off-chain statements of EDMA's keys. That an order's money arrived is the operator's statement.
7. **Closed-loop details.** The admin alone decides who may receive USDvf, at once. Removing a participant does not freeze it: it keeps its balance and can pay participants and redeem. There is no way to freeze one holder. The participant list cannot be enumerated on-chain (rebuild it from `ParticipantSet`). `createOrder` does not check participation; funding does.
8. **Role grants and parameter changes have no delay** (section 7.3).
9. **One guardian key holds every pause on L2.** A stolen guardian key is a denial of service until the admin replaces it and unpauses.
10. **Buyback operator trust.** Per period the operator can lose at most the gap between the price bound and the market on `periodCap` USDvf, or keep `periodCap` once by not returning; there is no write-off path, and it can shut the reserve for a period by opening and cancelling buybacks. A USDvf pause lets buyback deadlines run.
11. **EDM burned on L2** lowers the L2 supply at once but not the Ethereum token's `totalSupply()`: the backing EDM stays in the bridge's escrow, and "burned for ever" rests on that bridge not being upgraded to release it. `L1EDMBurnLedger` lags L2 by one relayed report. The real EDM has not been bridged.
12. **Energy.** Overlapping serial ranges are not detected. One physical device registered under two unrelated device files, or a back-dated `validFrom`, cannot be detected on-chain. A registry left on the default free serial format treats two serials that differ only in hyphen position as one key, for good; set a fixed format before the registry's first serial. An unbound CLE carries a programme label only its producer declared. Rejection events carry the hash of the serial as submitted, not of its canonical key.
13. **Supplier check.** `createOrder` refuses OP Stack predeploys, the token and the settlement contract as supplier, but not a bridge or system contract outside the predeploy range.
14. **USDvf on Ethereum (later).** Once opened and bridged, `L1EDSD` has no blocklist, only a pause of the whole token; redemption exists only on L2; sending to a wrong L1 token address, to the token contract or to the zero address loses funds for good.

---

## 8. Who integrates and how

This part of the guide is for companies that connect their own systems to EDMA L2. It describes what exists in the repository today: contracts built and tested locally and reviewed internally in three rounds, a local devnet (L2 chain id 741) that runs them, and a launch rehearsal on a local L1 with Sepolia's current rules. **There is no public testnet or mainnet yet, no external audit, and the SDK is not published to a package registry.** Every address in this part is a placeholder to be read from a deployment's address file, `deployments/<network>/addresses.json`. The planned chain ids are 7410 (testnet) and 7411 (mainnet).

Terms used in this part:

| Term | Meaning |
|---|---|
| Attestor | A key admitted by an application, with an organisation id and roles, that signs statements (attestations) about real-world events. |
| Claim | What is verified: application id, subject, schema id, `povHash` (hash of the evidence), `factHash` (hash of the fact). |
| Consumer | The contract that calls `PoVGate.verify` and acts on the verdict (`TradeSettlement`, `EnergyApplication`, or a contract of your own). Every attestation is signed for one consumer. |
| Submitter | Whoever sends the transaction that carries a claim. Anyone may; it needs no role. |
| Record | What the gate stores when a claim passes. It can later be revoked; it is never deleted. |
| Participant | An address the default admin of the `EDSD` contract has admitted. While USDvf is in its closed loop (decision D-30), only participants can receive USDvf. |
| Network admin | The `PoVRegistry.networkAdmin()` key (EDMA). It registers applications, shared fact types, their purposes, and approves the attestor keys of shared fact types. |

### 8.1 Integration roles

| Role | Examples | What it needs | What it gets |
|---|---|---|---|
| **Attestor** | inspection company, carrier or forwarder, customs broker, laboratory, certifier, meter operator, registry | an admitted key per application, roles, and for shared fact types the network's approval of the key | its statements count in verifications; public pass, fail and reversal counters (`getAttestor`) |
| **Trading company or marketplace operator** (trade settlement) | buyer, supplier, marketplace | orders created and funded by EDMA's operator; the supplier admitted as a USDvf participant | each milestone paid by one transaction when its evidence passes; an on-chain receipt per milestone |
| **Application builder ("consumer")** | a company with its own contract or backend that must not act before a verified record exists | an application space, a consumer contract, schemas, attestors | verdicts and records in its own space, under its own schemas and attestors |
| **Ethereum-side integrator** | escrow, trade finance, insurance contract on Ethereum | the `PoVMirror` address, and someone who exports and relays the records it needs | a read-only copy of exported records and their status, at least 7 days behind EDMA L2 on a public network |
| **Energy or carbon participant** | device owner (producer), registry, certificate buyer | a registered device (producer); an allow-listed registry id and admitted registry keys (registry); nothing (buyer) | ETT units per attested meter window, CLE and GRO certificates (ERC-721), serial binding |
| **Data consumer, auditor or financier** | auditor, lender, analyst | an RPC endpoint and the address file | read-only access to records, orders, receipts, tokens and events; independent re-computation of every hash |

### 8.2 What each role agrees off-chain, runs, signs and pays

| Role | Agreed off-chain first | Runs | Signs | Gas it pays |
|---|---|---|---|---|
| Attestor | admission by the application owner (organisation id, roles); for a shared fact type, approval of the key by the network admin; the consumer address and the evidence format it signs over | a signing service holding the key (HSM or KMS), and a channel to deliver signatures | EIP-712 attestations, off-chain | none, unless it also submits |
| Trading company / marketplace | onboarding with EDMA: supplier admitted as participant by the `EDSD` admin; order data and payment confirmation passed to EDMA's operator (D-14: orders are created and funded only by the EDMA operator) | an ERP connector that follows events; optionally a submitter | the supplier signs its own USDvf transfers and redemption requests; a submitter signs `settle` | L2 gas for its own transactions |
| Application builder | registration of its application by the network admin (registration is closed by default, D-25); for shared fact types, the fact type, its purposes and the attestor approvals from the network admin | its consumer contract, its backend, a submitter | the owner key signs registry configuration; a submitter signs submissions | L2 gas; no protocol fee for third-party use of PoV in this phase (D-19) |
| Ethereum-side integrator | which application, schema and subject it relies on; who exports and relays, and who carries revocations | its L1 contract or service; optionally an exporter caller and a relayer | its own L1 transactions | L1 gas of its own transactions; L2 gas of `exportRecord`, and L1 gas of prove and finalize, for whoever does them |
| Energy / carbon participant | producer: device registration by EDMA's energy operator; registry: allow-listing of its registry id (`setRegistryAllowed`) and its serial format (`setRegistryFormat`, before the first serial), and admission of its keys | producer: a wallet; registry: a signing service | producer: `mintCLE`, certificate transfers and retirement; registry: attestations | L2 gas of its own transactions |
| Data consumer | nothing | an RPC client or indexer | nothing | none (view calls) |

**Gas.** Everything above is L2 gas paid in ETH on EDMA L2; there is no paymaster (specification C-5, not started). L1 gas arises only for a record that is carried to Ethereum. The following figures are the ones in the repository's documents; none of them is a price.

| Operation | Gas | Source |
|---|---:|---|
| `TradeSettlement.settle`, one attestation (first / later milestone) | 582,654 / 565,578 L2 | specification §7.3 (test ceilings 670,000; not re-measured for draft 0.13) |
| `TradeSettlement.settle`, two attestations | 658,670 / 642,918 L2 | same |
| `PoVExporter.exportRecord` | 195,547 L2 | `testnet/README.md` §8.1, rehearsal run |
| `PoVExporter.exportAttestors` | 116,667 L2 | same |
| `PoVExporter.exportStatus` | 209,075 L2 | keeper README, live devnet run (before the second review) |
| Prove one withdrawal on L1 | 535,794–565,082 L1 | `testnet/README.md` §8.0, **measured on a local post-Amsterdam L1**, 2 Dec 2026 |
| Finalize one withdrawal on L1 | 437,043 (a status) to 4,079,203 (a 16-attestor list) L1 | same |
| Relay of one message (prove + finalize), average | about 2.4 M L1; 7.0 M for a record with a 16-attestor list | same |
| Keeper delivery of one revocation | about 1.1 M L1 | same |

## 9. Onboarding checklist

Every step below is an on-chain fact that anyone can check with a view call. "Admin" names the exact key that acts; on the devnet all of them are one public test key, which is acceptable only there.

**Keys and custody, for every role.**

1. Use a separate key per function: attestation signing, submission, the supplier's treasury key, the application owner key. A key that only submits holds gas money and nothing else.
2. Keep attestation and owner keys in an HSM or a cloud KMS, behind a signing service. The application server that builds claims should send the digest or the typed data to that service, never hold the key.
3. Use a multisig for any key that holds authority (an application owner, a supplier's treasury). The contracts cannot tell whether an address is a multisig.
4. Plan for rotation now: an attestor key that leaves the ACTIVE state in an application never returns to it (`ReinstatementNotAllowed`); the organisation comes back with a new key.

### 9.1 Attestor

1. Provide: the attestor key's address (one per application, or the same address admitted in several), the organisation identifier (the application stores `orgId`, a `bytes32`, for example the hash of an LEI), the roles requested, the fact types it will attest.
2. Application owner: `PoVRegistry.admitAttestor(appId, attestor, orgId, roles)`.
3. Network admin, only for schemas on shared fact types (all trade and energy schemas of EDMA's own applications are on shared fact types): `PoVRegistry.setFactTypeAttestor(factType, attestor, true)`.
4. Obtain from the application: the application id, the schema ids and their required roles, the consumer address, the evidence format.
5. Check on-chain that onboarding is complete:
   - `getAttestor(appId, attestor)`: `status` is ACTIVE (1), `networkSuspended` is false, `orgId` is the agreed one;
   - `hasRole(appId, attestor, role)` is true for each role;
   - `isFactTypeAttestor(factType, attestor)` is true for each shared fact type;
   - `activeSince(appId, attestor)` and `approvedSince(factType, attestor)` (or the SDK's `RegistryClient.earliestIssuedAt(appId, attestor, factType)`): no attestation dated earlier counts.

### 9.2 Trading company (buyer, supplier) and marketplace

1. Provide: the supplier's receiving address (it receives the locked USDvf at funding and keeps the released amounts), the corridor of the orders, the payout bank details for redemption (off-chain).
2. Default admin of the `EDSD` contract: `admitParticipant(supplier)` (or `admitParticipants([...])`), before the first order of that supplier is funded. The procedure is `ops/runbooks/routine-participants.md`; the tool `script/ops/run.sh participants` lists the participant set from `ParticipantSet` events.
3. EDMA's operator (`OPERATOR_ROLE` on `TradeSettlement`, decision D-14): creates and funds the orders. A marketplace sends order data and payment confirmations to the operator through an agreed channel; whether a marketplace's own key is ever granted `OPERATOR_ROLE` is a decision of the settlement contract's default admin, not a self-service step.
4. Check on-chain:
   - `EDSD.transfersOpen()` (false while closed) and `EDSD.isParticipant(supplier)` is true;
   - `TradeSettlement.hasRole(OPERATOR_ROLE, operatorKey)` for the key that will create your orders;
   - for each milestone schema you will use: `PoVRegistry.getSchema(appId, schemaId)` is active, and the attestors you expect hold its required roles (9.1).
5. The buyer has no on-chain identity: it pays off-chain, and its payment appears only as the operator's `paymentRef`.
6. For market orders (section 11.9) in addition: every sub-supplier is admitted as a participant like a supplier, before it is allocated anything; the client, each independent party and the arbiter have a signing key admitted in the trade application under their organisation id with the role `CLIENT`, `INDEPENDENT` or `ARBITER` (application owner, `admitAttestor`) and approved by the network for the fact type `MARKET_MILESTONE` (network admin, `setFactTypeAttestor`). Use a signing key other than the wallet key: an attestor key revoked in an application can never be admitted there again, while the wallet must stay usable.

### 9.3 Application builder

1. Provide: the application id you want (a non-zero `bytes32`, unused), the owner address (a multisig), the application's name.
2. Network admin: `PoVRegistry.registerApplication(appId, owner, name)`. For shared fact types also `registerFactType`, `setFactTypeApplication(factType, appId, true)`, `registerFactPurpose(factType, purpose)` and `setFactTypeAttestor` per key.
3. Application owner: `setConsumer(appId, consumer, true)`, `setSchema(appId, schemaId, schema)`, `admitAttestor(...)` per key. A new owner accepts in two steps: `transferApplication(appId, newOwner)`, then `acceptApplication(appId)` by the new owner.
4. Check on-chain: `applicationOwner(appId)`, `isApplicationActive(appId)`, `isConsumer(appId, consumer)`, `getSchema(appId, schemaId)` (non-empty `requiredRoles`, `active`), for a shared fact type `isFactTypeAllowed(factType, appId)` and `isFactPurposeRegistered(factType, purpose)`, and 9.1 step 5 for each attestor. Section 12 has a function that does all of this.
5. If your consumer contract must receive USDvf while it is closed: `EDSD.isParticipant(consumer)` must be true (admitted by the `EDSD` admin).

### 9.4 Ethereum-side integrator

1. Obtain: the `PoVMirror` address on Ethereum (`export.mirror` in the address file), the L2 chain id and gate it mirrors.
2. Check on Ethereum: `PoVMirror.L2_CHAIN_ID()` and `L2_GATE()` equal the EDMA L2 chain id and `contracts.PoVGate`; `EXPORTER()` equals `contracts.PoVExporter`; `MESSENGER()` is the rollup's `L1CrossDomainMessenger`. The mirror has no owner and no admin; nothing else needs onboarding.
3. Agree who exports, relays and carries revocations for the records you rely on (section 13). Nobody operates the relayer or the keeper as a service today (specification O-20).

### 9.5 Energy and carbon participants

1. Producer: provide the receiving address, the device file hash, the maximum power in watts and the commissioning time. EDMA's energy operator (`OPERATOR_ROLE` on `EnergyApplication`): `registerDevice(...)`. Check: `getDevice(deviceId)` names your address as `producer`, `retired` is false, `validFrom` and `maxPowerWatts` as agreed.
2. Registry: the `EnergyApplication` admin calls `setRegistryAllowed(registryId, true)` and, before the registry's first serial, `setRegistryFormat(registryId, fieldCount)` if your serials have fixed fields; the application owner admits your keys with role `REGISTRY` (and `VERIFIER` keys for carbon claims); the network admin approves them for the `REGISTRY_SERIAL` fact type. Check: `registryAllowed(registryId)`, `registryFormat(registryId)`, and 9.1 step 5.
3. Meter operator: as 9.1, role `METER_OPERATOR`, fact type `METER_WINDOW`.
4. Certificate buyer: nothing on-chain beyond an address. If the certificates are paid for in USDvf, the seller must be a participant to receive it while USDvf is closed.

## 10. Integrating as an attestor

### 10.1 The attestation

An attestor signs, with EIP-712, this struct:

```text
Attestation(bytes32 appId,bytes32 subject,bytes32 schemaId,bytes32 povHash,bytes32 factHash,bytes32 role,address consumer,uint64 issuedAt,uint64 expiresAt)
```

in the gate's domain: name `"EDMA PoV"`, version `"1"`, the chain id of EDMA L2, and the `PoVGate` address as `verifyingContract`. The first five fields are the claim. `role` is the role the key signs as. `consumer` is the contract that will call `PoVGate.verify` with this attestation; a signature counts for that consumer only and there is no wildcard. `issuedAt` and `expiresAt` are Unix seconds.

What travels on-chain per attestation is `(attestor, role, issuedAt, expiresAt, signature)`. The consumer is not passed: the gate uses the calling contract's address. A signature made on the devnet is worthless on the testnet, because the chain id and the gate address are in the domain.

### 10.2 How each field is computed, and who defines it

| Field | Rule | Defined by |
|---|---|---|
| `appId` | the application's id in the registry; for trade settlement `TradeSettlement.appId()` (`trade.appId` in the address file) | the network admin at registration |
| `subject` | application-defined. Trade: `keccak256(abi.encode(orderId, milestoneId))` (`TradeSettlement.subjectOf`, SDK `subjectOf`). Energy: `meterSubjectOf`, `bindSubjectOf`, `carbonSubjectOf` (section 14). Your own application: whatever your consumer contract computes | the consumer contract. **Read it from the contract or build it with the SDK; never let a submitter choose it** |
| `schemaId` | trade: fixed per milestone at order creation (`getMilestone(orderId, milestoneId).schemaId`); energy: the schema configured for the claim type | the application owner |
| `factHash` | application-defined: the hash of the fields that identify the fact, so that the same fact always gives the same hash. Trade (bill of lading): `keccak256(abi.encode(string blId, string[] sortedContainerIds, string voyageId))` (SDK `billOfLadingFactHash`, containers sorted by UTF-16 code unit, duplicates removed). Energy: device and window for a meter reading; registry and serial key for a serial | the application. All attestors of one application must use the same rule, or one fact gets two hashes and one-claim no longer protects it |
| `povHash` | `keccak256(utf8(canonicalJson(evidence)))` with the SDK's canonical JSON (keys sorted by code unit, no whitespace, `undefined` dropped, bigint as decimal string; arrays keep their order, so a set must be sorted first) | the evidence format is agreed between the application and its attestors; the hashing rule is the SDK's `povHashOf` |
| `issuedAt` | the latest block's timestamp, not the local clock: the gate refuses `issuedAt` later than the verifying block (`E_NOT_YET_VALID`) and earlier than the key's active period (`E_SIGNED_WHILE_INACTIVE`) | the attestor |
| `expiresAt` | `issuedAt` + a validity the attestor chooses; the schema's `maxAgeSeconds` also applies (3,600 s for the trade and meter schemas, 86,400 s for the carbon and binding schemas, as the deploy script configures them). The SDK's `attest` without `expiresAt` or `ttlSeconds` uses min(3,600 s, the schema's `maxAgeSeconds`), the schema read through the signer's provider; 3,600 s when it cannot be read | the attestor, within the schema |

The uniqueness key the gate derives is `keccak256(abi.encode(scope, factType, purpose, factHash))`, with scope zero for a shared fact type and the application id otherwise. One key backs one record, for ever: revoking the record does not free it (decision D-23). A wrong `factHash` therefore cannot be corrected under the same purpose: the fact it names is spent.

Hashing a bill of lading for an ON_BOARD milestone:

<!-- example: packages/sdk/examples/sign-attestation.js#hashes -->
```js
/**
 * The two hashes of a bill-of-lading milestone.
 *   factHash: identifies the FACT (this bill of lading): the same B/L gives the same factHash,
 *             whatever the order or duplicates of its container numbers. With the schema's fact
 *             type and purpose it becomes the uniqueness key: one B/L backs one ON_BOARD record.
 *   povHash:  identifies the EVIDENCE package (normalised JSON); documents stay off-chain.
 */
function milestoneHashes(orderId, billOfLading, documents) {
  const factHash = billOfLadingFactHash(billOfLading);
  const povHash = povHashOf({
    schema: "TRADE_ON_BOARD_V1",
    orderId,
    billOfLading: normalizeBillOfLading(billOfLading),
    // each document by its own content hash, in a fixed order
    documents: sortedSet(documents.map((d) => `${d.kind}:${d.sha256}`)),
  });
  return { factHash, povHash };
}
```

### 10.3 Signing with the SDK

`EdmaClient.attestorSigner(key)` returns an `AttestorSigner` bound to the gate, the chain and `TradeSettlement` as consumer; `EnergyClient.attestorSigner(key)` does the same for `EnergyApplication`; `GateClient.attestorSigner(key, consumer)` for any other consumer. `attest` returns the on-chain struct plus `consumer` (informational, not sent).

<!-- example: packages/sdk/examples/sign-attestation.js#sign-with-sdk -->
```js
/**
 * Sign the claim TradeSettlement will build for a milestone. `trade` is an EdmaClient (any
 * runner); `attestorKey` an ethers.Signer for the admitted attestor key.
 */
async function signMilestone(trade, attestorKey, role, orderId, milestoneId, hashes, ttlSeconds = 3600) {
  // application, subject and schema are read from the chain; the two hashes are the attestor's
  const claim = await trade.claimFor(orderId, milestoneId, hashes.povHash, hashes.factHash);
  // bound to this gate, this chain and this TradeSettlement as consumer
  const signer = await trade.attestorSigner(attestorKey);
  const issuedAt = await trade.latestBlockTimestamp(); // chain time, not the local clock
  const attestation = await signer.attest(claim, role, { issuedAt, ttlSeconds });
  return { claim, attestation };
}
```

### 10.4 Signing with plain ethers v6

The same signature without the SDK. The test of this example checks that it is byte-for-byte the SDK's, and that it recovers from `PoVGate.attestationDigest`.

<!-- example: packages/sdk/examples/sign-attestation.js#sign-with-ethers -->
```js
/** The EIP-712 type the gate verifies (PoVTypes.Attestation plus the consumer). */
const ATTESTATION_TYPES = {
  Attestation: [
    { name: "appId", type: "bytes32" },
    { name: "subject", type: "bytes32" },
    { name: "schemaId", type: "bytes32" },
    { name: "povHash", type: "bytes32" },
    { name: "factHash", type: "bytes32" },
    { name: "role", type: "bytes32" },
    { name: "consumer", type: "address" },
    { name: "issuedAt", type: "uint64" },
    { name: "expiresAt", type: "uint64" },
  ],
};

/** The same signature without the SDK: plain ethers v6 `signTypedData`. */
async function signWithEthers(signer, chainId, gateAddress, consumer, claim, role, issuedAt, expiresAt) {
  const domain = { name: "EDMA PoV", version: "1", chainId, verifyingContract: gateAddress };
  const value = { ...claim, role, consumer, issuedAt, expiresAt };
  const signature = await signer.signTypedData(domain, ATTESTATION_TYPES, value);
  // what the submitter passes on-chain, per attestation (the consumer is not passed)
  return { attestor: await signer.getAddress(), role, issuedAt, expiresAt, signature };
}
```

### 10.5 Key handling

- The key signs typed data only. An HSM or KMS that supports secp256k1 can sign the 32-byte digest (`PoVGate.attestationDigest(claim, role, consumer, issuedAt, expiresAt)`, or the SDK's `attestationDigest`); wrap it as an ethers `Signer` to use the SDK unchanged.
- The key needs no ETH and sends no transaction. Keep it away from any machine that holds funds or submits.
- Log every digest signed, with the claim fields and the evidence package, so the attestor can later show what it signed.
- Never sign with an `issuedAt` in the future or the past by intent. The gate compares `issuedAt`, a value the signer writes; a key that back- or post-dates its signatures undermines the active-period rule (specification §2.2.7).

### 10.6 Delivering the signature

The attestor hands the attestation, `{ attestor, role, issuedAt, expiresAt, signature }`, to whoever submits: the trading company, the marketplace, the application's backend, or anyone else. The submitter needs nothing else from the attestor; changing any field invalidates the signature. There is no on-chain mailbox for attestations: the channel is agreed off-chain. An attestation is public once submitted (it is in the transaction's calldata), and anyone holding it can submit it for its claim and consumer, but for nothing else.

### 10.7 Checking before sending

The gate checks each attestation in a fixed order (specification §2.2.2). The registry exposes the same facts as views, so an attestor or a submitter can predict the verdict:

<!-- example: packages/sdk/examples/sign-attestation.js#precheck -->
```js
/**
 * What the gate will say about each attestation, read from the chain before anything is sent.
 * An empty list means every per-attestation check is expected to pass; the final word is a
 * simulation of the settlement (`trade.simulateSettle`), which also covers the schema quorum,
 * one-claim and the application's own checks.
 */
async function precheckAttestations(trade, registry, claim, attestations) {
  const problems = [];
  const signedForThisConsumer = await trade.checkSignatures(claim, attestations);
  const schema = await registry.getSchema(claim.appId, claim.schemaId);
  if (schema.requiredRoles.length === 0 || !schema.active) problems.push("the schema does not exist or is inactive");
  const sharedFactType = schema.globalFact ? schema.factType : ethers.ZeroHash;
  const now = await trade.latestBlockTimestamp();
  for (const [i, a] of attestations.entries()) {
    const ctx = await registry.attestorContext(claim.appId, a.attestor, a.role, sharedFactType);
    if (!signedForThisConsumer[i]) problems.push(`#${i} E_SIG_INVALID: not signed by ${a.attestor} for this claim and consumer`);
    if (ctx.status === AttestorStatus.NONE) problems.push(`#${i} E_ATTESTOR_UNKNOWN: not admitted in the application`);
    else if (!ctx.networkApproved) problems.push(`#${i} E_ATTESTOR_NOT_NETWORK_APPROVED: not approved for the shared fact type`);
    else if (ctx.status !== AttestorStatus.ACTIVE || ctx.networkSuspended) problems.push(`#${i} E_ATTESTOR_NOT_ACTIVE`);
    else if (!ctx.holdsRole) problems.push(`#${i} E_ROLE_NOT_ASSIGNED: the key does not hold the role it signed as`);
    if (a.issuedAt > now) problems.push(`#${i} E_NOT_YET_VALID: issuedAt is after the latest block`);
    if (now > a.expiresAt) problems.push(`#${i} E_EXPIRED_ATTESTATION`);
    if (now > a.issuedAt + schema.maxAgeSeconds) problems.push(`#${i} E_STALE_ATTESTATION: older than the schema's maxAgeSeconds`);
    if (ctx.status !== AttestorStatus.NONE && a.issuedAt < ctx.activeSince) {
      problems.push(`#${i} E_SIGNED_WHILE_INACTIVE: issuedAt is before the key's active period (${ctx.activeSince})`);
    }
  }
  return problems;
}
```

The final word is a simulation of the consumer's own call: `EdmaClient.simulateSettle` for a milestone, `EnergyClient.simulateMeterWindow`, `simulateBindSerial`, `simulateCarbonClaim` for energy, `GateClient.simulateVerifyAs(consumer, claim, attestations)` for any consumer. They send nothing and return the outcome with its `E_*` reason. The SDK README states that the simulations are tested on the Hardhat network and have not yet been exercised against the op-geth devnet.

### 10.8 Suspension and removal

| Event | Who | Effect on the attestor's signatures |
|---|---|---|
| `setAttestorStatus(appId, key, SUSPENDED, reason)` | application owner | refused in that application (`E_ATTESTOR_NOT_ACTIVE`); the key can never be ACTIVE there again (`ReinstatementNotAllowed`) |
| `setAttestorStatus(appId, key, REVOKED, reason)` | application owner | refused in that application, final |
| `setNetworkSuspended(key, true, reason)` | network admin | refused in every application; if lifted, nothing dated before the lift counts |
| `setFactTypeAttestor(factType, key, false)` | network admin | refused under every global schema of that fact type; if restored, nothing dated before the restoration counts |
| `PoVGate.revoke(recordId, reason)` | application owner or network admin | the record reads REVOKED; each of its attestors' `reversalCount` rises by one; the attestor is not suspended |

Records already made stay. A failed attestation raises the attestor's `failCount` once per attestation, only for failures attributable to it (checks 3c to 3g2). The counters are public and informative; nothing acts on them automatically.

## 11. Integrating trade settlement into an ERP or marketplace

### 11.1 The order lifecycle as business events

| Business event | On-chain step | Who signs | Notes |
|---|---|---|---|
| Purchase order accepted | `createOrder(orderId, supplier, corridorId, totalValue, milestones)` | EDMA operator (`OPERATOR_ROLE`) | 1 to 32 milestones, weights in basis points summing to 10,000, each with a schema on a shared fact type; amounts fixed now; nothing is minted |
| Buyer's payment received | `fundOrder(orderId, paymentRef)` | EDMA operator | mints every tranche as locked USDvf in the supplier's wallet and fixes the order's fee terms; reverts `RecipientNotParticipant` if the supplier is not a participant |
| Inspection or shipping documents issued | attestations (section 10) | attestors | off-chain |
| Evidence complete | `settle(orderId, milestoneId, povHash, factHash, attestations)` | any submitter | verifies through the gate and, on PASS, releases the tranche minus the fee in the same transaction |
| Dispute opened | `setFrozen(orderId, milestoneId, true, reason)` | EDMA operator | a frozen milestone is rejected (`E_MILESTONE_FROZEN`) until unfrozen |
| Milestone abandoned, refund due | `cancelMilestone(orderId, milestoneId, refundRef)` | EDMA operator | burns that milestone's locked USDvf; the refund to the buyer is off-chain under `refundRef` |
| Order cancelled | `cancelOrder(orderId, refundRef)` | EDMA operator | burns every pending milestone's lock; settled milestones stay paid |
| Supplier is paid out in fiat | `EDSD.requestRedemption(amount, payoutRef)` | supplier | escrows free USDvf; EDMA's redeemer settles (burns `amount − fee`, fee to its recipient) after paying, or rejects (returns all) |

The buyer does not appear on-chain. Released USDvf is never taken back by any function: a settled milestone stays paid, also when its record is later revoked (decision D-10).

### 11.2 Idempotency keys and references

The contract refuses an order id that was ever used (`OrderExists`), so an order id derived from the ERP's own key makes creation idempotent. References are free `bytes32` values that the contract stores and emits; derive them from the bank or credit-note identifiers.

<!-- example: packages/sdk/examples/trade-erp.js#ids -->
```js
// Deterministic ids derived from the ERP's own keys: a retry computes the same id, and the
// contract refuses an id that was used before (OrderExists), so a write is never doubled.
const orderIdOf = (tenant, poNumber) => ethers.id(`edma-po:${tenant}:${poNumber}`);
const paymentRefOf = (bankTransactionId) => ethers.id(`payment:${bankTransactionId}`);
const refundRefOf = (creditNoteId) => ethers.id(`refund:${creditNoteId}`);
// milestone ids are the names of the schedule ("ON_BOARD", "CUSTOMS", ...), hashed
const milestoneIdOf = (name) => ethers.id(name);
```

| Reference | Where it is stored | Emitted in |
|---|---|---|
| `orderId` | the order | every order event |
| `paymentRef` | `Order.paymentRef` | `OrderFunded`, `EDSD.LockedMint` (one per milestone) |
| `refundRef` | not stored | `MilestoneCancelled`, `OrderCancelled`, `EDSD.Reclaimed` |
| lock id | `subjectOf(orderId, milestoneId)`, under `TradeSettlement` as controller | `LockedMint`, `Released`, `Reclaimed` |
| `receiptId`, `recordId` | the milestone; the receipt is rebuilt by `getReceipt(receiptId)` | `MilestoneSettled` |
| `payoutRef` | the redemption | `RedemptionRequested` |

Read first, then write only what is missing: each function below reads the order before it sends anything, so a retry after a timeout or a crash cannot double a step.

<!-- example: packages/sdk/examples/trade-erp.js#create-and-fund -->
```js
/** PO accepted → createOrder, once. Safe to call again after a timeout or a crash. */
async function ensureOrderCreated(op, order) {
  const current = await op.getOrder(order.orderId);
  if (current.status !== OrderStatus.NONE) {
    if (current.supplier !== order.supplier || current.totalValue !== order.totalValue) {
      throw new Error(`order ${order.orderId} already exists with other terms`);
    }
    return { created: false, status: current.status };
  }
  // Closed loop (D-30): fundOrder mints to the supplier, which must be a participant by then.
  if (!(await op.canReceive(order.supplier))) {
    throw new Error(`supplier ${order.supplier} is not a USDvf participant: onboarding is not complete`);
  }
  const tx = await op.createOrder(order.orderId, order.supplier, order.corridorId, order.totalValue, order.milestones);
  return { created: true, status: OrderStatus.CREATED, txHash: tx.txHash };
}

/** Buyer's payment received → fundOrder, once, with the bank reference as paymentRef. */
async function ensureOrderFunded(op, orderId, paymentRef) {
  const current = await op.getOrder(orderId);
  if (current.paymentRef !== ethers.ZeroHash) {
    // funded before (the order may have completed or been cancelled since)
    if (current.paymentRef !== paymentRef) throw new Error(`order ${orderId} was funded under another payment reference`);
    return { funded: false, status: current.status, terms: await op.feeTermsOf(orderId) };
  }
  if (current.status !== OrderStatus.CREATED) throw new Error(`order ${orderId} cannot be funded in status ${current.status}`);
  const tx = await op.fundOrder(orderId, paymentRef);
  // the fee terms every settlement of this order will use, fixed now
  return { funded: true, status: OrderStatus.FUNDED, txHash: tx.txHash, terms: await op.feeTermsOf(orderId) };
}
```

### 11.3 Settling a milestone

`settle` ends in one of three ways: a revert (caller error, a pause, broken wiring; nothing is recorded), a recorded rejection (`settled = false`, `SettlementRejected`; the milestone stays PENDING and can be settled later with good evidence), or the settlement. A dry run first costs nothing:

<!-- example: packages/sdk/examples/trade-erp.js#settle -->
```js
/**
 * Inspection / shipping documents attested → settle the milestone, after a dry run. A dry run
 * that fails sends nothing; a sent settlement that is rejected is recorded on-chain and returned.
 */
async function settleMilestone(submitter, orderId, milestoneId, hashes, attestations) {
  const quote = await submitter.quoteMilestoneFee(orderId, milestoneId); // on the terms fixed at funding
  const dryRun = await submitter.simulateSettle(orderId, milestoneId, hashes.povHash, hashes.factHash, attestations);
  if (!dryRun.settled) return { sent: false, settled: false, reason: dryRun.reason, explanation: dryRun.explanation, quote };
  const result = await submitter.settle(orderId, milestoneId, hashes.povHash, hashes.factHash, attestations);
  return {
    sent: true,
    settled: result.settled,
    reason: result.reason,
    explanation: result.explanation,
    txHash: result.txHash,
    receipt: result.receipt, // receiptId, recordId, fee, treasuryAmount, burnReserveAmount, netToSupplier, ...
    quote,
  };
}
```

The rejections answered by `TradeSettlement` itself, before the gate is asked, are `E_ORDER_NOT_FUNDED`, `E_MILESTONE_FROZEN` and `E_LOCK_RECLAIMED`, and for market orders `E_APPROVER_MISMATCH` and `E_SUBSUPPLIER_NOT_PARTICIPANT` (section 11.9); every other reason is the gate's (section 10.7). `simulateSettle` derives all five the way the contract does.

The `receipt` that `settle` returns is built from its own mined transaction (the `MilestoneSettled` event, the two fee transfers, the block's timestamp), not read back from the chain afterwards; it equals `getReceipt(receiptId)`.

**Transaction options.** The write methods take no extra arguments. `client.withTxOptions({ nonce, gasLimit, maxFeePerGas, maxPriorityFeePerGas, confirmations, finality })` (or `gasPrice` instead of the two fee fields) returns a copy of the client whose writes use them; the client itself is unchanged. A `nonce` is used by the copy's first transaction and counted up by each one after it. An ERP that manages its own nonces, or that must replace a stuck transaction with the same nonce and a higher fee, uses this. There is no `value`: no EDMA function is payable.

### 11.4 Fees: fixed at funding

`fundOrder` copies the fee router's rate and cumulative cap for the order's corridor, and each milestone's per-tranche cap, into the order (`OrderFeeTermsFixed`). Every `settle` of that order uses the copy; a later change of the fee router reaches only orders funded afterwards.

- Read the fixed terms: `feeTermsOf(orderId)` returns `(fixed, rateBps, cumulativeCapBps)`; `trancheFeeCapOf(orderId, milestoneId)`.
- Quote a milestone: SDK `quoteMilestoneFee(orderId, milestoneId)`; a prospective order: `quoteFee(corridorId, base, orderTotal)`.
- The arithmetic (`FeeRouter.computeFee`): fee = min(tranche × rate / 10,000, the tranche cap, what is left under total × cumulative cap / 10,000, the tranche). Half (rounded down) goes to the burn reserve, the rest to the treasury. The tranche caps are 5,000 USDvf for tranches up to 1,000,000, 25,000 up to 5,000,000, and 50,000 above. Rate and cumulative cap are each at most 1,000 basis points (`MAX_RATE_BPS`, `MAX_CUMULATIVE_CAP_BPS`). The devnet deployment uses 50 and 150 basis points; a public deployment's values are the owner's decision.

### 11.5 Driving the ERP from events

| Event (`TradeSettlement`) | ERP state |
|---|---|
| `OrderCreated(orderId, supplier, corridorId, totalValue, milestoneCount)` | purchase order registered |
| `OrderFunded(orderId, totalValue, paymentRef)` | funded; the supplier sees the locked balance |
| `OrderFeeTermsFixed(orderId, rateBps, cumulativeCapBps)` | fee terms for the order |
| `MilestoneSettled(orderId, milestoneId, receiptId, recordId, supplier, trancheGross, fee, netToSupplier)` | milestone paid |
| `SettlementRejected(orderId, milestoneId, outcome, reason)` | evidence rejected; the milestone is still open |
| `MilestoneFrozen(orderId, milestoneId, frozen, reason)` | on hold / released from hold |
| `MilestoneCancelled(orderId, milestoneId, amount, refundRef)` | refund due to the buyer (off-chain) |
| `OrderCancelled(orderId, refundRef)`, `OrderCompleted(orderId)` | closed |

From `EDSD`, for the supplier's treasury: `LockedMint`, `Released`, `Reclaimed` (each with the controller), and `RedemptionRequested`, `RedemptionSettled`, `RedemptionRejected`.

**Finality on an OP Stack chain.** A block exists at three levels: `latest` (the sequencer's head, "unsafe"), `safe` (derived from batch data posted to Ethereum; it changes only if Ethereum itself reorganises), and `finalized` (that batch is in a finalized Ethereum block). By default the SDK's write methods return once a transaction is mined, which is the `latest` level: the block can still be replaced. For money-relevant ERP steps (marking an invoice paid, releasing goods), act on `safe` or `finalized`, and show `latest` as provisional. The repository's keeper uses `safe` by default for the same reason. Two ways to wait with the SDK:

<!-- example: packages/sdk/examples/trade-erp.js#finality -->
```js
/**
 * Fund an order and return only once that is final enough to act on off-chain. "Mined" on an
 * OP Stack chain is the sequencer's unsafe head; "safe" is derived from data posted to L1.
 */
async function fundOrderWhenSafe(op, provider, orderId, paymentRef) {
  // the write itself returns only once its block is under the safe head
  const funded = await op.withTxOptions({ finality: "safe", timeoutMs: 600_000 }).fundOrder(orderId, paymentRef);
  // or wait afterwards for any result (every write result carries blockNumber and blockHash);
  // throws TransactionReorgedError if the block was replaced, FinalityTimeoutError after timeoutMs
  const final = await waitForFinality(provider, funded, "finalized", { pollIntervalMs: 2000, timeoutMs: 3_600_000 });
  return { txHash: funded.txHash, blockNumber: funded.blockNumber, finalizedHead: final.headNumber };
}
```

`waitForFinality` polls `eth_getBlockByNumber("safe" | "finalized")` until that head reaches the transaction's block, and on every poll checks that the block at that height still has the hash the transaction was mined in. If it does not, it throws `TransactionReorgedError` (with `reincludedIn`: where the node has the transaction now, or null); after `timeoutMs` it throws `FinalityTimeoutError`.

The ERP view below is a pure function of the events, so a reorganisation is handled by rebuilding it. The SDK's `EventIndexer` reads the events page by page up to the chosen head and reports a reorganisation of the last block applied (section 15.5):

<!-- example: packages/sdk/examples/trade-erp.js#sync -->
```js
/**
 * The ERP's view of its orders, rebuilt from TradeSettlement's events. The SDK's EventIndexer
 * reads them page by page up to `level` ("safe" by default: derived from batches posted to L1;
 * "latest" is the sequencer's unsafe head; "finalized" waits for L1 finality) and checks that
 * the last block applied is still on the chain. The state is a pure function of the events, so
 * after a reorganisation it is simply rebuilt from `fromBlock`. A production ERP stores
 * `checkpoint` in the same database transaction as the state it derived.
 */
class ErpOrderSync {
  constructor(provider, settlementAddress, { fromBlock = 0, level = "safe" } = {}) {
    this.indexer = new EventIndexer(provider, { contracts: { [settlementAddress]: "TradeSettlement" }, fromBlock, head: level });
    this.reset();
  }

  reset() {
    this.orders = new Map();
    this.checkpoint = null; // { blockNumber, blockHash, history } of the last block applied
    this.resets = (this.resets ?? -1) + 1;
  }

  async poll() {
    const batch = await this.indexer.poll(this.checkpoint);
    if (batch.reorg) {
      this.reset(); // reorganised: rebuild
      return this.poll();
    }
    for (const e of batch.events) this.apply(e);
    this.checkpoint = batch.checkpoint;
    return batch.events;
  }

  apply(e) {
    const a = e.args;
    const order = this.orders.get(a.orderId) ?? { status: "UNKNOWN", milestones: {} };
    const milestone = (id) => (order.milestones[id] = order.milestones[id] ?? { status: "PENDING" });
    switch (e.name) {
      case "OrderCreated": Object.assign(order, { status: "PO_REGISTERED", supplier: a.supplier, totalValue: a.totalValue }); break;
      case "OrderFunded": Object.assign(order, { status: "FUNDED", paymentRef: a.paymentRef }); break;
      case "OrderFeeTermsFixed": order.feeTerms = { rateBps: Number(a.rateBps), cumulativeCapBps: Number(a.cumulativeCapBps) }; break;
      case "MilestoneSettled":
        Object.assign(milestone(a.milestoneId), { status: "PAID", receiptId: a.receiptId, recordId: a.recordId, fee: a.fee, net: a.netToSupplier });
        break;
      case "SettlementRejected": milestone(a.milestoneId).lastRejection = a.reason; break; // still PENDING
      case "MilestoneFrozen": milestone(a.milestoneId).onHold = a.frozen; break;
      case "MilestoneCancelled": Object.assign(milestone(a.milestoneId), { status: "REFUND_DUE", amount: a.amount, refundRef: a.refundRef }); break;
      case "OrderCancelled": Object.assign(order, { status: "CANCELLED", refundRef: a.refundRef }); break;
      case "OrderCompleted": order.status = "COMPLETED"; break;
      default: return; // role, pause and admin events are not order state
    }
    this.orders.set(a.orderId, order);
  }
}
```

### 11.6 Reading order and lock state

<!-- example: packages/sdk/examples/trade-erp.js#read-state -->
```js
/** The chain's own view of an order, milestone by milestone, with each milestone's lock. */
async function orderSnapshot(reader, orderId) {
  const [order, ids, terms] = await Promise.all([reader.getOrder(orderId), reader.getMilestoneIds(orderId), reader.feeTermsOf(orderId)]);
  const milestones = [];
  for (const milestoneId of ids) {
    const [m, lock] = await Promise.all([reader.getMilestone(orderId, milestoneId), reader.lockOf(orderId, milestoneId)]);
    const receipt = m.status === MilestoneStatus.SETTLED ? await reader.getReceipt(m.receiptId) : null;
    milestones.push({ milestoneId, status: m.status, frozen: m.frozen, amount: m.amount, lockState: lock.state, receipt });
  }
  return { order, terms, milestones, balances: await reader.balancesOf(order.supplier) };
}
```

Locked USDvf counts in the supplier's `balanceOf` and in `lockedOf`; only `freeBalanceOf` can move. A lock's state is NONE, LOCKED, RELEASED or RECLAIMED (`EDSD.getLock(controller, lockId)`).

### 11.7 Consequences of the closed loop (D-30)

- The supplier must be a participant **before funding**: `fundOrder` mints to it and reverts `RecipientNotParticipant` otherwise. `createOrder` does not check; the operator can cancel such an order.
- At settlement the supplier need not be a participant: the net stays in its wallet. The treasury and the burn reserve must be (the deployment admits them).
- A supplier can send free USDvf only to participants and cannot bridge it to Ethereum. Its exit is redemption: `requestRedemption(amount, payoutRef)`, then EDMA's redeemer pays off-chain and burns (less the redemption fee fixed at request, if a rate is set). A request has no deadline and cannot be withdrawn by the holder; a rejected request returns all the USDvf and charges no fee.
- A supplier removed from the list keeps its balance and locks, its milestones still settle, and it can still redeem and pay participants. Removal is not a freeze.

### 11.8 Errors

<!-- example: packages/sdk/examples/errors.js#classify -->
```js
/** What to do about a revert, by custom error name. */
const ACTIONS = {
  // a pause: nothing was recorded; retry the same call after the unpause (read pauseState())
  EnforcedPause: "retry-after-unpause",
  GatePaused: "retry-after-unpause",
  // the work was done before: read the state, do not resend
  OrderExists: "already-done",
  MilestoneNotPending: "already-done",
  // the order or milestone is closed for good
  OrderIsCancelled: "stop",
  // the order is not in the state the call needs (e.g. cancelMilestone before funding)
  OrderNotFunded: "read-state",
  OrderNotCreated: "read-state",
  OrderNotOpen: "read-state",
  // fix the request
  OrderNotFound: "fix-request",
  MilestoneNotFound: "fix-request",
  TooManyAttestations: "fix-request",
  InsufficientFreeBalance: "fix-request",
  ERC20InsufficientBalance: "fix-request",
  // onboarding is incomplete (closed loop, D-30): the admin must admit the recipient
  RecipientNotParticipant: "onboarding",
  // the sending key lacks the role
  AccessControlUnauthorizedAccount: "wrong-key",
  // configuration on the EDMA side: report it, do not retry
  NotConsumer: "escalate",
  FeeRecipientIsHolder: "escalate",
};

function classifyError(error) {
  const decoded = decodeError(error); // also accepts raw revert data
  if (!decoded) return { action: "not-a-revert", errorName: "", message: error instanceof Error ? error.message : String(error) };
  return { action: ACTIONS[decoded.name] ?? "escalate", errorName: decoded.name, args: decoded.args, message: decoded.message };
}
```

| Error | Meaning | What to do |
|---|---|---|
| `EnforcedPause` | `TradeSettlement` or `EDSD` is paused | nothing was recorded; read `pauseState()` and retry the same call after the unpause |
| `GatePaused` | the PoV gate is paused | as above |
| `OrderExists` | the order id was used | read the order; the earlier attempt succeeded |
| `MilestoneNotPending` | the milestone is SETTLED, CANCELLED or (market order) REPLACED | read the milestone; do not resend |
| `OrderIsCancelled` | the order is cancelled | stop |
| `OrderNotFound`, `MilestoneNotFound` | unknown id | fix the request |
| `OrderNotCreated`, `OrderNotFunded`, `OrderNotOpen` | the order is not in the state the call needs | read the order |
| `RecipientNotParticipant(account)` | USDvf is closed and `account` is not a participant | complete onboarding (9.2), then retry |
| `AccessControlUnauthorizedAccount(account, neededRole)` | the key lacks the role | use the right key |
| `TooManyAttestations` | more than 16 attestations | send fewer |
| `NotConsumer` | the consumer is not registered or the application is inactive | report to EDMA |
| `FeeRecipientIsHolder` | the supplier was made a fee recipient | report to EDMA; settlement of that supplier's milestones is blocked until the admin changes it |
| `InsufficientFreeBalance`, `ERC20InsufficientBalance` | a transfer or redemption above the free balance | send less |

A rejected claim is not an error: `settle` returns `settled: false` with `outcome`, `reason` (`E_*`) and `explanation`, and the transaction is mined. The errors of market orders are in section 11.9.

### 11.9 Market orders (marketplace)

A market order is an order of `TradeSettlement` made for the marketplace. Compared with an ordinary order: its milestone amounts are explicit and in whole cents; the main supplier can assign parts of a milestone's tranche to sub-suppliers, who are paid out of the same lock when the milestone settles; each milestone is approved by the order's client organisation together with an independent organisation (or, for an advance milestone, by the client alone), and `TradeSettlement` checks the organisations itself; a frozen milestone can be settled by the order's arbiter; and the unsettled part of the schedule can be replaced in one transaction. Everything else (locks in the supplier's wallet, settlement by anyone, the closed loop, pauses, cancellation) is as in sections 11.1 to 11.8. Market orders have not run on any chain yet (section 1.4). The decisions are D-32 to D-36 and D-38 to D-43 of the specification (§14), which describes them in its §7.6.

#### Who does what

| Step | Function | Who signs | Notes |
|---|---|---|---|
| Contract agreed | `createMarketOrder` | EDMA operator | amounts, client, arbiter, per milestone an independent organisation or none (advance) |
| Client's payment received | `fundMarketOrder` | EDMA operator | with the fee rates shown to the parties; mints every milestone as locked USDvf in the main supplier's wallet |
| Main supplier assigns work | `allocate` | EDMA operator | OFFERED, or ACCEPTED with the sub-supplier's consent reference |
| Sub-supplier consents | `acceptAllocation` | EDMA operator | consent reference |
| Allocation withdrawn | `revokeAllocation` | EDMA operator | an ACCEPTED one only with the sub-supplier's consent or a dispute decision |
| Milestone approved | attestations (section 10) | the client's key and the independent party's key (advance: the client's key) | under the milestone's schema |
| Evidence complete | `settle` | anyone | pays the ACCEPTED allocations and leaves the rest with the main supplier |
| Dispute opened | `setFrozen` | EDMA operator | as for an ordinary order |
| Dispute decided: pay | attestation of the arbiter, then `settle` | the arbiter's key | under `arbitrationSchemaId` |
| Dispute decided: refund | `cancelMilestone` | EDMA operator | as for an ordinary order |
| Terms changed | `amendMilestones` | EDMA operator | replaces every unsettled milestone |

The companies' keys do not send transactions for these steps: the operator records each step with a reference (a `bytes32`, for example the hash of the signed in-app record) that the contract stores or emits. The contract checks that a reference is present, not who consented.

#### Organisations and approvers

An organisation is the `orgId` under which the application owner admitted an attestor key in `PoVRegistry` (section 4.1), the same for every key a company ever has. A market order names `clientOrg` (required) and `arbiterOrg` (zero hash = no arbiter path); each milestone names `independentOrg` (zero hash = an advance milestone). The deployment provides, in the trade application, the shared fact type `MARKET_MILESTONE` with three purposes and three global schemas, each with one attestation per role and a maximum age of 7 days:

| Schema | Roles | Purpose | Used for |
|---|---|---|---|
| `MARKET_MILESTONE_V1` | `CLIENT`, `INDEPENDENT` | `MILESTONE_RELEASE` | a milestone with an independent organisation |
| `MARKET_ADVANCE_V1` | `CLIENT` | `ADVANCE` | an advance milestone |
| `MARKET_DISPUTE_V1` | `ARBITER` | `DISPUTE_RELEASE` | the arbiter path (`arbitrationSchemaId`) |

`createMarketOrder` accepts any active global schema of the trade application with the right shape: 2 required roles and 2 attestations when `independentOrg` is set, 1 and 1 for an advance milestone (`SchemaApproverMismatch` otherwise). If the second approval comes more than 7 days after the first, the gate returns `FAIL_STALE` and the first party signs again. Each fact counts once per purpose (section 5): the same `factHash` cannot release two market milestones under the same purpose, so a document that covers several lots needs a fact hash per lot.

The organisations must be distinct: every `independentOrg` differs from `clientOrg` and from a non-zero `arbiterOrg` (`ApproverOrgsNotDistinct(milestoneId)`), and a non-zero `arbiterOrg` differs from `clientOrg` and from the organisation of the supplier's address when that address is an attestor of the trade application (`ArbiterOrgNotDistinct(arbiterOrg)`).

#### Creating and funding

```text
createMarketOrder(orderId, supplier, corridorId, totalValue, clientOrg, arbiterOrg, groupRef, milestones)
  milestones[i] = { milestoneId, amount, schemaId, independentOrg }
fundMarketOrder(orderId, paymentRef, expectedReleaseRateBps, expectedTransferFeeBps)
```

- **Amounts in whole cents.** One cent is 10,000 base units (USDvf has 6 decimals). `totalValue` and every amount must be a multiple of it (`NotWholeCents(amount)`); the amounts must sum to exactly `totalValue` (`AmountsNotTotal(sum, totalValue)`); every amount above zero; 1 to 64 milestones. There are no weights: `getMilestone(...).weightBps` is informational. A contract with more than 64 lots is split into several orders with the same `groupRef`, which `MarketOrderCreated` carries for display (it is not stored).
- **Advance milestones.** Together at most `maxAdvanceBps` of `totalValue` (`AdvanceCapExceeded`). `maxAdvanceBps()` is read when the order is created and kept in it (`getMarketOrder(orderId).maxAdvanceBps`); the deployment sets 3000 (30%), the contract allows at most 5000, and 0 refuses advance milestones.
- **Funding with the expected fee rates.** Pass the release rate and the transfer rate the parties were shown. `fundMarketOrder` reverts `FeeTermsMismatch(feeCode, expected, actual)` unless the fee router's rate under `MARKET_RELEASE_FEE` and its rate under `TRANSFER_FEE` for the order's corridor equal them; it then fixes both for the order (`OrderFeeTermsFixed`, `TransferFeeTermsFixed`; `feeTermsOf`, `getMarketOrder`). The deployment's terms: release fee 0 bps, transfer fee 100 bps with a cumulative cap of 100 bps of the order total. The SDK's `marketFeeCodes()` returns the two fee codes; read the current rates with the fee router's `feeTerms`. `fundOrder` refuses a market order (`UseFundMarketOrder`), and `fundMarketOrder` an ordinary one (`NotMarketOrder`). While USDvf is closed the main supplier must be a participant (section 11.7).

#### Allocations

| Function | Rules |
|---|---|
| `allocate(orderId, milestoneId, subSupplier, amount, accepted, ref)` → `index` | market order FUNDED, milestone PENDING (frozen allowed); `subSupplier` not zero, the supplier, the treasury, the burn reserve, the `EDSD` contract, `TradeSettlement` or an OP Stack predeploy (`SubSupplierNotAllowed`), a participant while USDvf is closed (`SubSupplierNotParticipant`), without another live allocation on this milestone (`DuplicateSubSupplier`); `amount` above zero, at most `type(uint88).max`, whole cents; the live allocations of the milestone at most `tranche − CentMath.fee(tranche, release rate)` (`AllocationExceedsTranche(requested, available)`); at most 16 allocations per milestone, revoked ones included (`AllocationLimitReached`); `accepted = true` needs `ref ≠ 0` |
| `acceptAllocation(orderId, milestoneId, index, ref)` | OFFERED → ACCEPTED; `ref ≠ 0` (the consent); milestone PENDING |
| `revokeAllocation(orderId, milestoneId, index, reason, ref)` | OFFERED → REVOKED with any `reason`; ACCEPTED → REVOKED only with `SUB_SUPPLIER_CONSENT` or `DISPUTE_DECISION` and `ref ≠ 0` (`RevokeReasonNotAllowed`); works while `TradeSettlement` is paused |

An allocation is named by `(orderId, milestoneId, index)`; the index (0 to 15) is in `AllocationOffered` and the SDK's `allocate` returns it. No USDvf moves until settlement: the allocated amount stays locked in the main supplier's wallet. `getAllocations(orderId, milestoneId)` lists them in index order with a status:

| Status | Stored or derived | Meaning |
|---|---|---|
| OFFERED | stored | waiting for the sub-supplier's consent |
| ACCEPTED | stored | will be paid at settlement |
| REVOKED | stored | withdrawn; its amount went back to the main supplier |
| PAID | derived | ACCEPTED on a SETTLED milestone |
| LAPSED | derived | OFFERED on a SETTLED milestone; the amount stayed with the main supplier |
| VOID | derived | OFFERED or ACCEPTED on a CANCELLED or REPLACED milestone; refunded with it |

An indexer derives the same statuses from events: PAID and LAPSED from `AllocationPaid` and `AllocationLapsed`, VOID from `MilestoneCancelled` or `MilestoneReplaced` of the milestone (no event is emitted per allocation then). Allocate only to admitted parties: a sub-supplier removed from the participant list after its allocation was accepted blocks the milestone's settlement (`E_SUBSUPPLIER_NOT_PARTICIPANT`) until it is admitted again or the allocation is revoked with `DISPUTE_DECISION`.

#### Settling a market milestone

`settle(orderId, milestoneId, povHash, factHash, attestations)` as in section 11.3. Who signs, for a milestone that is not frozen:

- a milestone with an independent organisation: exactly two attestations, one by a key of `clientOrg` and one by a key of the milestone's `independentOrg`, in either order, under the milestone's schema (`claimFor` builds the claim);
- an advance milestone: exactly one attestation, by a key of `clientOrg`.

Anything else — a third attestation, two keys of one organisation, the client of another order, an arbiter's attestation — is rejected `E_APPROVER_MISMATCH` (`FAIL_SIG`) before the gate, with no fact spent. Then every ACCEPTED sub-supplier must be able to receive (`E_SUBSUPPLIER_NOT_PARTICIPANT`, `FAIL_PENDING_FUNDS`, also before the gate). On PASS, in one transaction and one `EDSD.release`:

1. release fee = `CentMath.fee(tranche, release rate)`, within the order's cumulative cap and the milestone's per-tranche cap (both rounded down to the cent); 0 with the deployment's terms;
2. per ACCEPTED allocation, in index order: transfer fee = `CentMath.fee(amount, transferFeeBps)`, within what the order's cumulative transfer-fee cap still allows (rounded down to the cent); the sub-supplier receives `amount − transfer fee`;
3. every fee is split with `CentMath.split`: half of its cents, rounded down, to the burn reserve, the rest to the treasury;
4. the main supplier keeps `tranche − release fee − Σ ACCEPTED amounts`, free in its wallet; OFFERED allocations lapse.

`CentMath.fee(amount, bps)` is the rate rounded half up to the cent; the SDK carries the same function (`cents.ts`). Example with the deployment's terms: an order of one milestone of 1,000,000.00 USDvf with an allocation of 600,000.00 ACCEPTED: the sub-supplier receives 594,000.00, the treasury and the burn reserve 3,000.00 each, and the main supplier keeps 400,000.00. `MilestoneSettled.fee` and the receipt's `fee` are the release fee; their `netToSupplier` is what the main supplier kept. The token's `Released.feeTotal` includes the sub-supplier payouts.

`simulateSettle` gives the reason of a rejection before sending, including the two market reasons and the arbiter path.

#### The arbiter path

A frozen market milestone settles only on the arbiter path, when all of these hold: the order names an arbiter (`getMarketOrder(orderId).arbiterOrg` non-zero), an arbitration schema is set (`arbitrationSchemaId()` non-zero), and the call carries exactly one attestation, by a key of the arbiter organisation. The claim the arbiter signs is built under `arbitrationSchemaId`, not under the milestone's schema: build it with the SDK's `arbiterClaimFor(orderId, milestoneId, povHash, factHash)` (it throws when no arbitration schema is set). The rest is as for any market milestone: the reclaimed-lock check, the sub-supplier check, the gate, and the payout of the ACCEPTED allocations. Otherwise a frozen milestone is rejected `E_MILESTONE_FROZEN`; an arbiter's attestation on a milestone that is not frozen is rejected `E_APPROVER_MISMATCH`. The milestone stays marked frozen after it settled this way.

`arbitrationSchemaId` is one value for every market order, read at settlement time: the admin's `setArbitrationSchema(0)` closes the arbiter path for every order at once, and a new schema applies at once to every order. A refund after a dispute is `cancelMilestone`; a partial outcome is an amendment that replaces the frozen milestone by frozen ones, one settled on the arbiter path and the other cancelled. Ordinary orders have no arbiter path.

#### Term changes

```text
amendMilestones(orderId, replacement, amendRef, topUpRef)
  replacement[i] = { milestoneId, amount, schemaId, independentOrg, frozen, allocations[] }
  allocations[j] = { subSupplier, amount }
```

Every PENDING milestone of the funded market order, frozen ones included, is replaced: it becomes REPLACED, its lock is burned under `amendRef` (`MilestoneReplaced`; a lock already burned by `reclaimFor` is not burned twice), and its live allocations read VOID. SETTLED and CANCELLED milestones and PAID allocations are not touched. The new milestones need new ids (never used in the order, replaced and settled ones included), pass the same checks as at creation, and are minted in the main supplier's wallet under `amendRef`; their allocations are created ACCEPTED under `amendRef`, with the rules of `allocate`; a milestone with `frozen = true` is created frozen. If the new milestones total more than the replaced ones, `topUpRef` (the client's additional payment) must be non-zero (`TopUpRefRequired`); a decrease is refunded off-chain under `amendRef`. The order's total becomes `total − replaced + new`, and the advance cap is checked again. Limits: at most 64 milestones not REPLACED (`InvalidMilestoneCount`) and 128 entries in all, REPLACED included (`TooManyMilestoneEntries`). The fee terms fixed at funding stay. The call reverts as a whole while `TradeSettlement` or `EDSD` is paused. `getOrder(orderId).milestoneCount` counts every entry, `openCount` the PENDING ones; `getMilestoneIds` lists every entry.

#### Events to index

| Event | When | Use |
|---|---|---|
| `MarketOrderCreated(orderId, clientOrg, arbiterOrg, groupRef, maxAdvanceBps)` | `createMarketOrder`, after `OrderCreated` | parties; `groupRef` links orders of one contract |
| `MarketMilestoneSet(orderId, milestoneId, amount, schemaId, independentOrg)` | per milestone at creation and at amendment | amount and approver of each milestone |
| `TransferFeeTermsFixed(orderId, transferFeeBps, transferFeeCapBps)` | `fundMarketOrder`, after `OrderFeeTermsFixed` | transfer-fee terms of the order |
| `AllocationOffered(orderId, milestoneId, index, subSupplier, amount, accepted, ref)` | `allocate`; at amendment with `accepted = true`, `ref = amendRef` | allocation created |
| `AllocationAccepted(orderId, milestoneId, index, subSupplier, ref)` | `acceptAllocation` | consent recorded |
| `AllocationRevoked(orderId, milestoneId, index, subSupplier, amount, reason, ref)` | `revokeAllocation` | withdrawn |
| `AllocationPaid(orderId, milestoneId, index, subSupplier, gross, fee, net)` | `settle`, before `MilestoneSettled` | PAID; `fee` = transfer fee |
| `AllocationLapsed(orderId, milestoneId, index, subSupplier, amount)` | `settle` | LAPSED |
| `MilestoneReplaced(orderId, milestoneId, amount, amendRef)` | `amendMilestones`, per replaced milestone | REPLACED; its allocations VOID |
| `MilestoneFrozen(orderId, milestoneId, true, "amendment")` | `amendMilestones`, per new milestone created frozen | on hold |
| `MilestonesAmended(orderId, amendRef, topUpRef, oldRemaining, newRemaining, newTotalValue)` | last event of `amendMilestones` | new total |
| `MaxAdvanceBpsSet(bps)`, `ArbitrationSchemaSet(schemaId)` | admin | parameters |

From `EDSD`: `Reclaimed` and `LockedMint` with `amendRef` at an amendment, and `Released` at settlement. The existing events of section 11.5 apply to market orders too.

#### Errors

| Error | Meaning | What to do |
|---|---|---|
| `NotMarketOrder(orderId)`, `UseFundMarketOrder(orderId)` | a market function on an ordinary order, or `fundOrder` on a market order | use the other function |
| `NotWholeCents(amount)` | an amount that is not whole cents (in the module's ABI, `TradeSettlementMarket`) | round to the cent |
| `AmountsNotTotal(sum, totalValue)` | the milestone amounts do not sum to the total | fix the request |
| `FeeTermsMismatch(feeCode, expectedRateBps, actualRateBps)` | the fee router's rate is not the one expected | read the terms; do not fund on unexpected terms; escalate |
| `ZeroOrg()`, `ApproverOrgsNotDistinct(milestoneId)`, `ArbiterOrgNotDistinct(arbiterOrg)` | missing or overlapping organisations | fix the request |
| `SchemaApproverMismatch(milestoneId, schemaId)` | the schema's roles do not fit the approvers | use the schema for that kind of milestone |
| `AdvanceCapExceeded(advanceAmount, maxAmount)` | too much in advance milestones | fix the request |
| `ZeroAmount()`, `AllocationTooLarge(amount)`, `AllocationExceedsTranche(requested, available)`, `AllocationLimitReached(milestoneId)` | allocation amount or count | fix the request |
| `SubSupplierNotAllowed(account)` | the sub-supplier is a party or a system address that cannot be one | fix the request |
| `SubSupplierNotParticipant(account)` | USDvf is closed and the sub-supplier is not admitted | complete onboarding, then retry |
| `DuplicateSubSupplier(account)` | it already has a live allocation on the milestone | use that one |
| `AllocationNotFound(milestoneId, index)`, `AllocationNotOffered(index, status)`, `AllocationNotLive(index, status)` | wrong index or status | read `getAllocations` |
| `RevokeReasonNotAllowed(index, reason)` | an ACCEPTED allocation revoked with `OFFER_WITHDRAWN` | use `SUB_SUPPLIER_CONSENT` or `DISPUTE_DECISION` with a reference |
| `NothingToAmend(orderId)`, `TooManyMilestoneEntries(entries)`, `TopUpRefRequired()` | amendment empty, too many entries, or an increase without top-up reference | fix the request |
| `AdvanceLimitTooHigh(bps)`, `InvalidArbitrationSchema(schemaId)` | admin parameters out of bounds | fix the request |
| `OnlyDelegateCall()` | the module was called directly | call `TradeSettlement` |

`decodeError` of SDK 0.8.0 knows them all, including the two that are only in the module's ABI.

#### Explicit gas limits

Send `createMarketOrder`, `fundMarketOrder`, `cancelOrder` of a market order and `amendMilestones` with an explicit gas limit. Their gas grows with the number of milestones, and node estimates overshoot by far: for a 64-lot `createMarketOrder`, which uses about 8.0 M gas, `eth_estimateGas` answers about 24 M, above the per-transaction cap of 16,777,216 (2^24) that EIP-7825 nodes and Hardhat enforce, so a transaction sent with the estimate is refused. The SDK sends these four with the limit from `marketGasLimit(kind, counts)`, capped at `MARKET_GAS_LIMIT_CAP` = 16,000,000:

| `kind` | Limit | Counts |
|---|---|---|
| `"create"` | 600,000 + 160,000 × lots | `lots` = milestones of the call |
| `"fund"` | 400,000 + 90,000 × lots | `lots` = milestones of the order |
| `"cancel"` | 250,000 + 50,000 × entries | `entries` = `getOrder().milestoneCount` |
| `"amend"` | 400,000 + 60,000 × replaced + 230,000 × new + 50,000 × allocations | the PENDING milestones replaced, the new entries, the allocations they carry |

The formulas have margins of about 25–60 % over the gas measured on the Hardhat network (`packages/contracts/test/settlement/MarketplaceGas.test.js`, `Marketplace.amend.test.js`). A client made with `withTxOptions({ gasLimit })` sends its own limit instead. Measured, for orientation: `createMarketOrder` 7,987,084 gas for 64 lots, `fundMarketOrder` 4,128,842, `cancelOrder` 2,061,390; `settle` with two attestations 627,176 without allocations and 1,274,913 with 16.

#### The `market` section of the address file

| Key | Content |
|---|---|
| `module` | address of `TradeSettlementMarket` (= `marketModule()`) |
| `fees` | `transfer` and `marketRelease`, each `{ rateBps, cumulativeCapBps }` as set at deployment |
| `factTypes` | `MARKET_MILESTONE` → its id |
| `purposes` | `MILESTONE_RELEASE`, `ADVANCE`, `DISPUTE_RELEASE` → ids |
| `roles` | `CLIENT`, `INDEPENDENT`, `ARBITER` → ids |
| `schemas` | `MILESTONE`, `ADVANCE`, `DISPUTE` → the ids of `MARKET_MILESTONE_V1`, `MARKET_ADVANCE_V1`, `MARKET_DISPUTE_V1` |
| `factPurposes` | the (fact type, purpose) pairs registered |
| `maxAdvanceBps` | 3000 |
| `arbitrationSchemaId` | the id of `MARKET_DISPUTE_V1` |
| `attestors` | the demo approvers (by default on local chains only: dev accounts #60 to #62, a client, an inspector and an arbiter organisation); empty elsewhere |

The deployment's read-back checks every item against the chain and refuses an address file without this section. The chain is the authority: read `maxAdvanceBps()`, `arbitrationSchemaId()` and the fee router's terms before relying on the file.

#### SDK 0.8.0

`EdmaClient` methods: `createMarketOrder`, `fundMarketOrder`, `allocate` (returns `index`), `acceptAllocation`, `revokeAllocation`, `amendMilestones`, `getMarketOrder`, `getMarketMilestone`, `getAllocations`, `isMarketOrder`, `maxAdvanceBps`, `arbitrationSchemaId`, `marketModule`, `marketFeeCodes`, `marketLimits`, `arbiterClaimFor`, `setMaxAdvanceBps`, `setArbitrationSchema`; `cancelOrder` sends an explicit gas limit for a market order; `simulateSettle` covers the market reasons and the arbiter path. Exports: `marketGasLimit`, `MARKET_GAS_LIMIT_CAP`. Types: `MilestoneStatus.REPLACED`, `AllocationStatus`, `RevokeReason`, `MarketMilestoneInput`, `AmendedMilestoneInput`, `AllocationInput`, `MarketOrder`, `MarketMilestone`, `Allocation` (with its `index`).

## 12. Building your own application on the verification layer

Any contract on EDMA L2 can make its own actions depend on a verified claim, in its own application space, with its own schemas and attestors. The gate charges no fee for this in the current phase (D-19).

### 12.1 Registering and configuring an application

<!-- example: packages/sdk/examples/build-application.js#register -->
```js
/**
 * Network admin (EDMA), while registration is closed: create the application space. `owner`
 * then administers it alone; ownership moves only in two steps (transferApplication, then
 * acceptApplication by the new owner).
 */
async function registerApplication(registryAsNetworkAdmin, appId, owner, name) {
  if ((await registryAsNetworkAdmin.applicationOwner(appId)) !== ethers.ZeroAddress) throw new Error(`application ${appId} exists`);
  return registryAsNetworkAdmin.registerApplication(appId, owner, name);
}
```

<!-- example: packages/sdk/examples/build-application.js#configure -->
```js
/**
 * Application owner: name the consumer contract, create the schema (immutable; a new version
 * needs a new id), admit the attestor keys with their organisation and roles.
 */
async function configureApplication(registryAsOwner, app) {
  await registryAsOwner.setConsumer(app.appId, app.consumer, true);
  await registryAsOwner.setSchema(app.appId, app.schemaId, app.schema);
  for (const a of app.attestors) {
    await registryAsOwner.admitAttestor(app.appId, a.address, a.orgId, a.roles);
  }
}
```

A schema has 1 to 16 distinct non-zero required roles, `minAttestations` between the number of roles and 16, `maxAgeSeconds` of at least 60, and a non-zero fact type and purpose. It is immutable: a change needs a new schema id; the old one can be deactivated, for good. Two choices matter most:

| `globalFact` | Uniqueness | Who approves attestors and purposes |
|---|---|---|
| `false` (local) | per application: the same fact can be used once in your application, and once in another | your application alone |
| `true` (shared) | across every application allowed for the fact type: the fact is used once, network-wide, per purpose | the network admin registers the fact type and purposes, allows your application, and approves every attestor key |

Before the first claim, check that every condition the gate will look at holds:

<!-- example: packages/sdk/examples/build-application.js#onboarding-status -->
```js
/** Every on-chain condition the gate will check before a claim of this application can pass. */
async function onboardingStatus(registry, app) {
  const schema = await registry.getSchema(app.appId, app.schemaId);
  const checks = {
    applicationActive: await registry.isApplicationActive(app.appId),
    consumerRegistered: await registry.isConsumer(app.appId, app.consumer),
    schemaActive: schema.requiredRoles.length > 0 && schema.active,
    factTypeAllowed: !schema.globalFact || (await registry.isFactTypeAllowed(schema.factType, app.appId)),
    attestors: {},
  };
  for (const a of app.attestors) {
    const info = await registry.getAttestor(app.appId, a.address);
    const roles = await Promise.all(a.roles.map((r) => registry.hasRole(app.appId, a.address, r)));
    checks.attestors[a.address] = {
      active: info.status === AttestorStatus.ACTIVE && !info.networkSuspended,
      orgId: info.orgId,
      rolesHeld: roles.every(Boolean),
      // only for a schema on a shared fact type: the network's approval of the key
      networkApproved: !schema.globalFact || (await registry.isFactTypeAttestor(schema.factType, a.address)),
      // sign nothing dated before this (E_SIGNED_WHILE_INACTIVE)
      earliestIssuedAt: await registry.earliestIssuedAt(app.appId, a.address, schema.globalFact ? schema.factType : undefined),
    };
  }
  const attestorsOk = Object.values(checks.attestors).every((x) => x.active && x.rolesHeld && x.networkApproved);
  checks.complete = checks.applicationActive && checks.consumerRegistered && checks.schemaActive && checks.factTypeAllowed && attestorsOk;
  return checks;
}
```

### 12.2 A consumer contract

The pattern: the contract builds the claim itself from its own state, so a submitter can supply only the two hashes and the attestations; it calls `PoVGate.verify`; it acts only on PASS, in the same transaction. The complete contract is `packages/contracts/src/pov/examples/PoVGatedPayoutExample.sol` (example only, not audited), tested in `test/pov/PoVGatedPayoutExample.test.js` and through the SDK in `test/sdk/Examples.test.js`. It is the L2 counterpart of `PoVGatedEscrowExample`, which consumes the Ethereum mirror (section 13).

The subject names the chain, the contract and the job, so no other consumer can produce a record for it:

<!-- example: packages/contracts/src/pov/examples/PoVGatedPayoutExample.sol#subject -->
```solidity
/// @notice The PoV subject of a job: what the attestors sign. It names the chain, this
///         contract and the job, so it can never be the subject of another consumer's claim
///         in the same application, nor of a job of another deployment of this contract.
function subjectOf(bytes32 jobId) public view returns (bytes32) {
    return keccak256(abi.encode(block.chainid, address(this), jobId));
}
```

The action:

<!-- example: packages/contracts/src/pov/examples/PoVGatedPayoutExample.sol#complete -->
```solidity
/// @notice Verify the evidence for a job and, on PASS, pay the payee — one transaction.
///         Anyone may submit. The contract builds the claim itself: the caller supplies only
///         the two hashes and the attestations, which sign them.
/// @dev A rejected claim does not revert: it is a verdict, emitted and returned. A caller
///      error reverts (unknown or closed job), and so does a paused gate (`GatePaused`), a
///      caller that is not a registered consumer (`NotConsumer`) or more than 16 attestations.
function complete(
    bytes32 jobId,
    bytes32 povHash,
    bytes32 factHash,
    PoVTypes.Attestation[] calldata attestations
) external returns (bool paid, PoVTypes.Outcome outcome, bytes32 recordId) {
    Job storage job = _jobs[jobId];
    if (job.payee == address(0)) revert JobUnknown(jobId);
    if (job.paid || job.cancelled) revert JobClosed(jobId);

    PoVTypes.Claim memory claim = PoVTypes.Claim({
        appId: appId,
        subject: subjectOf(jobId),
        schemaId: schemaId,
        povHash: povHash,
        factHash: factHash
    });
    PoVTypes.Result memory result = gate.verify(claim, attestations);
    if (result.outcome != PoVTypes.Outcome.PASS) {
        emit JobRejected(jobId, result.outcome, result.reason);
        return (false, result.outcome, bytes32(0));
    }

    // Effects before the transfer: the job is closed before any token moves.
    job.paid = true;
    job.recordId = result.recordId;
    emit JobPaid(jobId, result.recordId, job.payee, job.amount);
    token.safeTransfer(job.payee, job.amount);
    return (true, PoVTypes.Outcome.PASS, result.recordId);
}
```

What the gate guarantees to this contract on PASS: the attestors the schema requires signed exactly this claim for this contract, while they were active, within their validity windows, one attestation per organisation; the subject has no other valid record; the uniqueness key was free. What it does not guarantee: that the event is true (that is the attestors' responsibility), or anything about other applications' records.

Submitting evidence to the contract from a backend, with a dry run through `simulateVerifyAs`:

<!-- example: packages/sdk/examples/build-application.js#submit -->
```js
/**
 * Attestors sign for the application's consumer contract (`job`, an ethers.Contract of
 * PoVGatedPayoutExample); a submitter dry-runs `complete` and sends it. `gate` is a GateClient.
 */
async function completeJob(gate, job, jobId, hashes, signers) {
  const consumer = await job.getAddress();
  const claim = {
    appId: await job.appId(),
    subject: await job.subjectOf(jobId), // the contract derives the subject; read it, do not rebuild it
    schemaId: await job.schemaId(),
    povHash: hashes.povHash,
    factHash: hashes.factHash,
  };
  const issuedAt = await gate.latestBlockTimestamp();
  const attestations = [];
  for (const { key, role } of signers) {
    const signer = await gate.attestorSigner(key, consumer); // bound to THIS consumer
    attestations.push(await signer.attest(claim, role, { issuedAt, ttlSeconds: 3600 }));
  }
  const dryRun = await gate.simulateVerifyAs(consumer, claim, attestations); // the gate's verdict with its reason
  if (!dryRun.passed) return { sent: false, reason: dryRun.reason, explanation: dryRun.explanation };
  const receipt = await (await job.complete(jobId, hashes.povHash, hashes.factHash, attestations)).wait();
  const paid = (await job.getJob(jobId)).paid; // false if the state changed between dry run and mining
  return { sent: true, paid, txHash: receipt.hash, recordId: (await job.getJob(jobId)).recordId };
}
```

### 12.3 Designing one-claim keys

- The `factHash` must identify the fact, not the evidence: the same delivery note, meter window or certificate must always give the same `factHash`, whoever computes it. Hash the identifying fields with `abi.encode` (not `encodePacked`), normalise them first (case, separators, set order), and write the rule down for your attestors.
- The purpose separates legitimate reuses: one bill of lading backs ON_BOARD, CUSTOMS and ARRIVAL_QA once each.
- A key stays claimed after its record is revoked. If a fact may need to be attested again after a correction, the correction needs a new fact (for example a new document number), not a new attestation of the old one.
- `factHash` values are public. If the identifying fields are guessable (a short document number), anyone can test a guess against the chain. Whether that matters for your data is your assessment; the attestation format does not hide it.

### 12.4 Revocation

The application owner (or the network admin) can revoke a record with `PoVGate.revoke(recordId, reason)`. The gate emits `RecordRevoked` and does not call your contract. Nothing is reversed automatically: if your contract must react, it reads `isValid(recordId)` or follows `RecordRevoked` and acts through its own functions. The example exposes the check:

<!-- example: packages/contracts/src/pov/examples/PoVGatedPayoutExample.sol#revocation -->
```solidity
/// @notice Whether the record that paid a job is still VALID on the gate. The application
///         owner (or the network admin) can revoke a record after the payout; the gate does
///         not call back, and nothing here reverses a payout. An application that must react
///         to a revocation reads this (or follows the gate's `RecordRevoked` event) and acts
///         through its own procedures.
function jobRecordValid(bytes32 jobId) external view returns (bool) {
    bytes32 recordId = _jobs[jobId].recordId;
    return recordId != bytes32(0) && gate.isValid(recordId);
}
```

## 13. Using verified records on Ethereum

### 13.1 Exporting a record

A record reaches Ethereum only if somebody exports it. Anyone may call `PoVExporter` on EDMA L2 and pays the L2 gas; the message then travels the rollup's withdrawal path and must be proven and finalized on Ethereum by somebody, who pays the L1 gas (`script/relay/` is a relayer; any OP Stack relayer works). On a public network with the OP Stack release the rehearsal used and its standard values, **each message takes 7 days from proof to finalization**, plus the wait for the next proposal. The local devnet uses seconds.

<!-- example: packages/sdk/examples/read-mirror.js#export -->
```js
/**
 * Anyone, on L2: send a record and its attestor list to the mirror. The L2 caller pays L2 gas;
 * the gas floors on L1 are read from the deployed exporter (none is written here).
 */
async function exportForEthereum(exporter, recordId) {
  const record = await exporter.exportRecord(recordId); // minGasLimit = MIN_RECORD_GAS_LIMIT
  const attestors = await exporter.exportAttestors(recordId); // = minAttestorsGasLimit(recordId)
  return { recordHash: record.recordHash, nonce: record.nonce, attestorsHash: attestors.attestorsHash, l2TxHashes: [record.txHash, attestors.txHash] };
}
```

| Message | `minGasLimit` floor | What the floor means |
|---|---|---|
| `exportRecord` → `receiveRecord` | `MIN_RECORD_GAS_LIMIT` = 2,200,000 | the gas the L1 messenger must give the mirror's call. It costs nothing more on L2; on L1 the finalizing transaction must carry at least about floor × 1.03 + 0.38 M gas |
| `exportStatus` → `receiveStatus` | `MIN_STATUS_GAS_LIMIT` = 250,000 | as above; the cheap way to carry a revocation |
| `exportAttestors` → `receiveAttestors` | 200,000 + 335,000 × n attestors (`minAttestorsGasLimit(recordId)`) | as above; optional, the record already commits to the list through `attestorsHash` |

The floors were sized at 1.5 times the target's gas measured on a local post-Amsterdam L1 (`testnet/README.md` §8.1). A message whose first execution on L1 fails is not lost: anyone can replay it with more gas.

### 13.2 Reading the mirror from a contract

`IPoVMirror` (`packages/contracts/src/interfaces/IPoVMirror.sol`) is the interface; the mirror has no owner and cannot be upgraded. The pattern, as `PoVGatedEscrowExample` implements it:

1. read the record by id (`getRecord`); never trust fields from the caller;
2. require that it is known and `statusOf` is VALID (the mirror reports REVOKED also when a later record of the subject is mirrored, and, failing closed, when two stored-VALID records of the subject share the newest `verifiedAt`);
3. compare every field that matters (application, subject, schema) and require `recordOf(appId, subject) == recordId`;
4. use a record once;
5. wait a period of your choosing after `receivedAt(recordId)`;
6. refuse while `paused()` is true on the address `MESSENGER()` returns: during a pause of the rollup no revocation can arrive;
7. pay only before your own deadline.

The same checks from an off-chain service:

<!-- example: packages/sdk/examples/read-mirror.js#can-act -->
```js
const MESSENGER_ABI = ["function paused() view returns (bool)"];

/**
 * May an L1 integration act on `recordId` now? `expected` holds the application, subject and
 * schema it waits for; `minAgeSeconds` is its own waiting period after the record reached L1.
 */
async function canActOnMirroredRecord(mirror, l1Provider, recordId, expected, minAgeSeconds) {
  const reasons = [];
  const [check, detail, config] = await Promise.all([mirror.checkRecord(recordId), mirror.statusDetail(recordId), mirror.config()]);
  const r = check.record;
  if (!check.ok) reasons.push("not on L1, or its fields do not hash to the L2 gate's commitment");
  if (detail.status !== RecordStatus.VALID) reasons.push(`status ${RecordStatus[detail.status]} (stored ${RecordStatus[detail.storedStatus]})`);
  if (r.appId !== expected.appId || r.subject !== expected.subject || r.schemaId !== expected.schemaId) {
    reasons.push("another application, subject or schema");
  }
  if ((await mirror.recordOf(r.appId, r.subject)) !== recordId) reasons.push("not the record the mirror holds for the subject");
  // while the rollup is paused no revocation can reach the mirror
  if (await new ethers.Contract(config.messenger, MESSENGER_ABI, l1Provider).paused()) reasons.push("the L1 messenger is paused");
  const receivedAt = await mirror.receivedAt(recordId);
  const now = (await l1Provider.getBlock("latest")).timestamp;
  if (receivedAt === 0 || now < receivedAt + minAgeSeconds) reasons.push(`waiting period not over (received at ${receivedAt})`);
  return { ok: reasons.length === 0, reasons, record: r, detail };
}
```

`MirrorClient.checkRecord(recordId)` recomputes the record hash from the mirrored fields with the mirror's `L2_CHAIN_ID` and `L2_GATE`; `checkAttestors` checks a list against `attestorsHashOf`.

### 13.3 The escrow example

`packages/contracts/src/export/examples/PoVGatedEscrowExample.sol` holds an ERC-20 for one (application, subject) and pays the beneficiary when the mirror reports a VALID record of the expected schema that is the subject's current record, has not been used before, has been on L1 for `releaseDelay` seconds, while the L1 messenger is not paused, and before `refundAfter`. From `refundAfter` on only the depositor's `refund` pays, so release and refund cannot race. It is marked example only, not audited.

### 13.4 Revocation latency: what an integrator must assume

- A revocation on EDMA L2 reaches the mirror only if somebody calls `exportStatus` (or `exportRecord`) for the record and the message is relayed. The contracts send nothing by themselves. `PoVExporter.isStatusStale(recordId)` says whether a revocation is unsent; the repository's keeper sends them, but **nobody operates it as a service** (O-20).
- After it is sent, the revocation takes the same 7 days as any message. For that time, and for as long before as nobody sent it, a record revoked on L2 reads VALID on Ethereum.
- A waiting period D after `receivedAt` protects against revocations made on L2 up to about export time + D, and against none made later.
- While the rollup's L1 contracts are paused, nothing arrives.
- In the first phase of the planned testnet, the mirror is as trustworthy as EDMA's proposer key and the rollup guardian's attention within the finality delay (specification §2.4.6).

Anyone with an interest in a timely revocation can send it:

<!-- example: packages/sdk/examples/read-mirror.js#keeper -->
```js
/** Exported records revoked on L2 whose revocation has not been sent: send each one's status. */
async function sendPendingRevocations(exporter, exporterDeploymentBlock) {
  const stale = await exporter.staleRecords(exporterDeploymentBlock);
  const sent = [];
  for (const s of stale) sent.push(await exporter.exportStatus(s.recordId)); // minGasLimit = MIN_STATUS_GAS_LIMIT
  return sent.map((x) => ({ recordId: x.recordId, status: x.status, nonce: x.nonce, l2TxHash: x.txHash }));
}
```

An L1 application for which a week-old answer with these properties is not good enough should not act on the mirror alone.

## 14. Energy and carbon integration

### 14.1 The objects

| Object | Contract | What it is |
|---|---|---|
| Device | `EnergyApplication` | a meter or inverter bound for good to one producer address, with a device file hash, a maximum power and a validity interval; registered and retired by EDMA's energy operator |
| Meter window | `EnergyApplication`, `EnergyLedger` | an attested reading of one device for `[windowStart, windowEnd)`, at most 31 days, ended, inside the device's validity interval, in whole tens of kWh |
| ETT | `EnergyLedger` | non-transferable units, 1 per 10 kWh, credited to the device's producer |
| CLE certificate | `EnergyCertificate` (ERC-721) | 100 ETT (1 MWh) consumed by the producer with `mintCLE`; optionally labelled with an allow-listed energy programme; no serial until one is bound |
| Serial binding | `EnergyApplication` → `EnergyCertificate` | a registry serial attached to one CLE, once, after a PASS of a registry attestor |
| GRO certificate | `EnergyCertificate` (ERC-721) | one certificate per attested registry serial, carrying whole tonnes of CO2, minted to the beneficiary |

| Claim | Fact type, purpose | Required roles (deploy script) | Subject signed | Fact hash |
|---|---|---|---|---|
| Meter window | `METER_WINDOW`, `ETT_MINT` | `METER_OPERATOR` | device, producer, window, kWh | device and window (not the reading) |
| Serial binding | `REGISTRY_SERIAL`, `CLE_BIND` | `REGISTRY` | token, registry, serial as spelled, programme type | registry and serial key |
| Carbon claim | `REGISTRY_SERIAL`, `GRO_ISSUE` | `VERIFIER`, `REGISTRY` | project, vintage, registry, serial, tonnes, beneficiary, programme type | registry and serial key |

The application builds every claim itself; a submitter supplies the event's data, the evidence hash and the attestations, never the subject or the fact hash.

### 14.2 Submitting a meter reading

<!-- example: packages/sdk/examples/energy-certificate.js#reading -->
```js
/**
 * Meter operator + submitter: one window of one device. `window` is
 * { deviceId, windowStart, windowEnd, kWh } with kWh a multiple of 10 (1 ETT = 10 kWh); the
 * units go to the producer the device is registered to, whoever submits.
 */
async function submitReading(energy, meterKey, meterRole, window, evidence) {
  const povHash = povHashOf(evidence);
  // subject = device, producer (read from the chain), window and reading: all signed
  const claim = await energy.meterClaimFor(window, povHash);
  const signer = await energy.attestorSigner(meterKey); // consumer = this EnergyApplication
  const attestation = await signer.attest(claim, meterRole, { issuedAt: await energy.latestBlockTimestamp() });
  const dryRun = await energy.simulateMeterWindow(window, povHash, [attestation]);
  if (!dryRun.minted) return { minted: false, reason: dryRun.reason, explanation: dryRun.explanation };
  return energy.submitMeterWindow(window, povHash, [attestation]); // finds the prevEntryId hint itself
}
```

Windows of one device never overlap. The identical window of an existing entry is answered by the application (`E_WINDOW_ALREADY_MINTED`) without asking the gate. A reading above the device's maximum power over the window reverts.

### 14.3 Registry serials

The chain accepts a serial in one spelling only: ASCII `0-9`, `A-Z` and `-`, 1 to 128 bytes, a hyphen only between two alphanumeric characters. The conversion of a registry's printed serial is an off-chain convention (SDK `canonicalSerial`: trim, upper-case, write `/`, `_`, `.` and runs of whitespace as `-`, collapse hyphens, drop them at the ends); the registry's attestors must apply the same one.

The serial's identity is its **key**. In the free format (0, every registry's default) and in format 1, hyphens do not count: `IREC-2025-000123` and `IREC2025000123` are one key, and the second is refused (`SerialAlreadyUsed`). A registry given a fixed format of n ≥ 2 fields (`setRegistryFormat`, only before its first serial) keys serials with their hyphens. A (registry, serial key) pair belongs to at most one certificate, of either family, for ever; retirement does not free it. Overlapping serial ranges written as different strings are not detected: refusing them is the registry attestor's duty.

<!-- example: packages/sdk/examples/energy-certificate.js#bind -->
```js
/**
 * Registry attestor + submitter: attach a registry serial to an existing CLE certificate. The
 * serial is converted to the one spelling the chain accepts; the registry's attestors must use
 * the same conversion, or they sign another spelling.
 */
async function bindRegistrySerial(energy, registryKey, registryRole, tokenId, registryId, printedSerial, evidence) {
  const serial = await energy.canonicalSerial(printedSerial); // e.g. "irec 2025/000123" -> "IREC-2025-000123"
  const binding = { tokenId, registryId, serial };
  const povHash = povHashOf(evidence);
  // the certificate's programme type is read from the chain and signed: the attestor confirms the label
  const claim = await energy.bindClaimFor(binding, povHash);
  const signer = await energy.attestorSigner(registryKey);
  const attestation = await signer.attest(claim, registryRole, { issuedAt: await energy.latestBlockTimestamp() });
  return energy.bindSerial(binding, povHash, [attestation]);
}
```

### 14.4 Retirement

`EnergyCertificate.retire(tokenId, retirementRef)` (SDK `retireCertificate`), by the owner or an approved address, is permanent: a retired certificate cannot be transferred, approved or retired again, and is never burned. `getCertificate` returns `retired`, `retirementRef`, `retiredAt` and `retiredBy`.

### 14.5 What a registry or a buyer checks

<!-- example: packages/sdk/examples/energy-certificate.js#check-certificate -->
```js
/** What a registry or a buyer checks about one certificate. */
async function checkCertificate(energy, gate, tokenId) {
  const c = await energy.getCertificate(tokenId);
  const owner = await energy.ownerOfCertificate(tokenId);
  const hasSerial = c.serial !== "";
  const format = hasSerial ? await energy.registryFormat(c.registryId) : 0;
  // the record that made the certificate's claim: the issue for a GRO, the binding for a CLE
  const recordId = c.family === CertificateFamily.GRO ? c.recordId : c.bindRecordId;
  return {
    family: CertificateFamily[c.family],
    quantity: c.quantity, // CLE: 100 ETT = 1 MWh; GRO: whole tonnes of CO2
    owner,
    retired: c.retired,
    programmeType: c.programmeType,
    // a CLE's label is attested only once a serial is bound; before that the producer declared it
    labelAttested: c.family === CertificateFamily.GRO || c.bindRecordId !== ethers.ZeroHash,
    registryId: c.registryId,
    serial: c.serial,
    // the serial's identity on chain: hyphens ignored in the free format (0) and in format 1
    serialKey: hasSerial ? serialKeyOf(c.registryId, c.serial, format) : null,
    serialHeldByThisToken: hasSerial ? (await energy.tokenOfSerial(c.registryId, c.serial)) === tokenId : null,
    recordId,
    recordValid: recordId === ethers.ZeroHash ? null : await gate.isValid(recordId), // a revocation changes no certificate
  };
}
```

- A GRO's amount, beneficiary and programme type were signed by the attestors. A CLE's programme type was confirmed by a registry attestor only if a serial is bound (`bindRecordId` non-zero); otherwise only its producer declared it.
- Revoking a PoV record does not remove the ETT or certificate it produced (no on-chain clawback, O-17). `recordValid` above tells whether the record still stands.
- ETT is as good as the meter-window attestations and the device registry, which EDMA's energy operator keeps. The contract cannot detect one physical device registered under two device files.

## 15. Reading data: SDK, events, indexing

### 15.1 Installing the SDK from the repository

`@edma/sdk` 0.8.0 lives in `packages/sdk`. It is marked `private` and is not published to any package registry. Its build output (`packages/sdk/dist`) is not committed.

1. Pack it: `packages/sdk/scripts/pack.sh` builds it from its sources with the TypeScript compiler in Docker and runs `npm pack`. The result is `packages/sdk/pack/edma-sdk-0.8.0.tgz` (not committed), with its SHA-256 next to it: `package.json`, the SDK's README and `dist/` (JavaScript, `.d.ts` declarations, and `SOURCE_SHA256`, the fingerprint of the sources it was built from). The same sources give the same tarball.
2. Install it from that file in your project: `npm install /path/to/edma-sdk-0.8.0.tgz`. Its one runtime dependency, ethers v6 (^6.13), comes from your registry. Then `require("@edma/sdk")` or `import { EdmaClient } from "@edma/sdk"`, with the TypeScript declarations.
3. `packages/sdk/scripts/pack.sh --test` checks that step in a clean `node:22` container: the tarball installs into an empty project, `require("@edma/sdk")` loads with its main exports, and a strict TypeScript file compiles against the installed declarations.
4. Pin the SDK to the commit whose contracts were deployed. The SDK's ABIs are generated from the compiled contracts (`abis.ts`); a deployment from another commit may have other ABIs.

For work inside the repository, `packages/sdk/scripts/build.sh` builds `packages/sdk/dist` (and a copy of the JavaScript in `packages/contracts/test/sdk/dist` for the tests).

### 15.2 Configuration from a deployment file

<!-- example: packages/sdk/examples/connect.js#load-deployment -->
```js
/** The parsed address file of a deployment. */
function loadDeployment(repoRoot, network) {
  const file = path.join(repoRoot, "deployments", network, "addresses.json");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/**
 * Clients for one deployment. Built on a provider they are read-only; pass a signer to send
 * transactions. Refuses an RPC endpoint of another chain than the address file's.
 */
async function connect(deployment, providerOrUrl, signer) {
  const provider = typeof providerOrUrl === "string" ? new ethers.JsonRpcProvider(providerOrUrl) : providerOrUrl;
  const { chainId } = await provider.getNetwork();
  if (chainId !== BigInt(deployment.chainId)) {
    throw new Error(`the RPC endpoint is chain ${chainId}; the address file is for chain ${deployment.chainId}`);
  }
  const runner = signer ?? provider;
  const has = (name) => Boolean(deployment.contracts && deployment.contracts[name]);
  return {
    provider,
    trade: EdmaClient.fromDeployment(deployment, runner), // TradeSettlement, EDSD (USDvf), FeeRouter
    gate: GateClient.fromDeployment(deployment, runner), // PoVGate: records, revocation, pause
    registry: RegistryClient.fromDeployment(deployment, runner), // PoVRegistry
    energy: has("EnergyApplication") ? EnergyClient.fromDeployment(deployment, runner) : null,
    exporter: has("PoVExporter") ? ExporterClient.fromDeployment(deployment, runner) : null,
    closedLoop: closedLoopFromDeployment(deployment), // as deployed; the chain is the authority
  };
}
```

Every client's `fromDeployment` throws a `DeploymentKeyError` naming the missing key (`e.key`, for example `contracts.EDSD`) when the address file lacks an address it needs. Every client also has a constructor that takes addresses, and `EdmaClient.connect(settlementAddress, runner)` / `EnergyClient.connect(applicationAddress, runner)` read the other addresses from the chain. A client built on a provider is read-only; built on a signer it can send transactions, each of which waits until mined (by default; see the transaction options of section 11.3 and the finality rule of section 11.5) and returns `{ txHash, blockNumber, blockHash, events }`.

### 15.3 Modules

| Module | Main exports |
|---|---|
| `evidence.ts` | `canonicalJson`, `povHashOf`, `billOfLadingFactHash`, `normalizeBillOfLading`, `subjectOf`, `uniquenessKeyOf`, `attestorsHashOf`, `recordHashOf`, `recordIdOf`, `receiptIdOf`, `meterSubjectOf`, `meterFactOf`, `bindSubjectOf`, `carbonSubjectOf`, `serialKeyOf`, `canonicalSerial`, `isCanonicalSerial`, `sameSerialKey` |
| `signer.ts` | `AttestorSigner`, `attestationDigest`, `recoverAttestor`, `isSignedFor`, `ATTESTATION_TYPES`, `povDomain` |
| `client.ts` | `EdmaClient`: orders, `settle`, `simulateSettle`, locks, balances, redemption, the closed loop (`transfersOpen`, `isParticipant`, `canReceive`, `checkTransfer`), pause state, fee terms and quotes; market orders (section 11.9); `marketGasLimit`, `MARKET_GAS_LIMIT_CAP` |
| `gate.ts` | `GateClient`: records, attestors, `checkRecordHash`, `checkAttestors`, `revoke`, `pause`, `simulateVerifyAs` |
| `registry.ts` | `RegistryClient`: applications, consumers, schemas, attestors, active periods (`earliestIssuedAt`), shared fact types |
| `energy.ts` | `EnergyClient`: devices, meter windows, ETT, CLE, serials, carbon claims, simulations |
| `export.ts` | `ExporterClient` (L2), `MirrorClient` (L1): export, stale statuses, mirrored records and their checks |
| `bridge.ts`, `opstack.ts` | `EdsdBridgeClient`, `EdmClient`, `withdrawalStatus` (USDvf bridging exists only after the closed loop is opened) |
| `burn.ts`, `roles.ts` | `BurnReserveClient`, `RoleAdmin` |
| `decode.ts` | `decodeError`, `EdmaRevertError`, `isRevert`, `decodeLogs`, `findEvent`, `describeOutcome`, `REASONS` |
| `deployment.ts` | `fromDeployment` helpers, `DeploymentKeyError`, `closedLoopFromDeployment`, `isEdsdBridged` |
| `base.ts` | `withTxOptions` (on every client), `WriteOptions`, `waitForFinality`, `TransactionReorgedError`, `FinalityTimeoutError`, `resolveBlockNumber` |
| `events.ts` | `EventIndexer`, `scanLogs`, `logPages`, `DEFAULT_LOG_CHUNK_SIZE` |

### 15.4 Reading records, orders and tokens

- Records: `GateClient.getRecord`, `isValid`, `recordOf(appId, subject)`, `getRecordAttestors`, `recordHash`; also `EdmaClient.getRecord`.
- Orders: `EdmaClient.getOrder`, `getMilestoneIds`, `getMilestone`, `getReceipt`, `feeTermsOf`, `lockOf`; market orders: `isMarketOrder`, `getMarketOrder`, `getMarketMilestone`, `getAllocations`.
- USDvf: `balancesOf(holder)` (total, locked, free), `getLock(lockId, controller)`, `getRedemption(id)` (with the `fee` fixed at request), `edsdTotals()` (with `totalRedemptionFees`), `redemptionFee()` (rate, recipient, maximum), `quoteRedemptionFee(amount, holder?)` (the fee a request made now would fix, with `centFee`). `requestRedemption` returns the fee it fixed, `settleRedemption` the amount burned and the fee; the admin sets the fee with `setRedemptionFee(bps, recipient)`.
- Energy: `getDevice`, `ettOf(producer)`, `getCertificate`, `tokenOfSerial`, `getCarbonIssue`.
- Every revert is thrown as an `EdmaRevertError` with `errorName` and `errorArgs`; `decodeError(anything)` does the same for an error or raw revert data caught elsewhere (section 11.8).

### 15.5 Events and indexing

There is no EDMA indexing service; the SDK has the pieces to run one.

- **Paginated reads.** Nodes and RPC providers limit `eth_getLogs`. `scanLogs(provider, { address, topics }, { fromBlock, toBlock, chunkSize })` reads in chunks of `chunkSize` blocks (default 5,000) and halves a chunk the node refuses as too large; `logPages` gives the same page by page. Every scan of the SDK uses it: `ExporterClient.exportedRecords`, `staleRecords` and `exportStaleStatuses`, which start by default at the address file's `blockNumber` when the client comes from `fromDeployment`, and `RoleAdmin.holdersOf` / `roleHolders`, which start at block 0 because roles are granted during the deployment itself.
- **`EventIndexer`.** `EventIndexer.fromDeployment(deployment, provider, { contracts: ["TradeSettlement", "EDSD"], head: "safe" })` reads the decoded events of the named contracts (default: every contract of the file the SDK has an ABI for). Each `poll(checkpoint)` reads from the block after the checkpoint (the first time, from the file's `blockNumber`) up to the head chosen (`"safe"` by default, `"latest"` or `"finalized"`, minus `confirmations`), at most `maxBlocksPerPoll` blocks, and returns `{ events, checkpoint, reorg, caughtUp }`. Each event carries `contract`, `name`, `args`, `blockNumber`, `blockHash`, `txHash` and `logIndex`. The checkpoint is plain JSON (`{ blockNumber, blockHash, history }`); store it in the same database transaction as the effects of the events.
- **Reorganisations.** Before reading, `poll` checks that the checkpoint's block still has its hash. If it does not, nothing is read and `reorg.rewindTo` is the newest earlier checkpoint still on the chain: discard what you derived from the blocks after it and poll again from it (`rewindTo` is null when none survives: start over). Reading up to `"safe"` makes this rare; reading `"latest"` makes it routine. `ErpOrderSync` in section 11.5 is a complete small example: its state is a pure function of the events, so it simply rebuilds.
- `decodeLogs(logs, addressBook)` decodes logs you read yourself (a WebSocket subscription, for example); it knows every event of every EDMA contract.

The address file's `blockNumber` is the latest block when the deploy script finished. Every order, settlement, export or meter reading comes after it; the events of the deployment itself (role grants, schemas, admitted participants) come before it: give `fromBlock: 0` to read those. Two details an indexer must apply: the mirror's superseded and ambiguous-record rules change `statusOf` without an event (`IPoVMirror`), and the registry's attestor counters change without an event (read them with `getAttestor`). `MirrorClient.statusDetail(recordId, blockTag)` reads the mirror's statuses at one block: a number, or `"latest"`, `"safe"`, `"finalized"`, `"pending"`.

### 15.6 Verifying a record independently

Everything a record commits to can be recomputed by a third party from the chain alone. The attestation signatures are not stored on-chain; they are in the calldata of the transaction that created the record:

<!-- example: packages/sdk/examples/verify-record.js#find-attestations -->
```js
/**
 * The attestations of a record, read from the calldata of the transaction that created it (the
 * signatures are not stored on-chain). Works when that transaction called the consumer, or the
 * gate, directly; a consumer called through another contract (a multisig, a router) needs a
 * call trace instead, and this returns null.
 */
async function attestationsOf(provider, gateAddress, record, fromBlock = 0) {
  const topic = interfaceOf("PoVGate").getEvent("ClaimPassed").topicHash;
  // paginated eth_getLogs (5 000 blocks per call by default; a chunk the node refuses is halved)
  const [log] = await scanLogs(provider, { address: gateAddress, topics: [topic, null, null, record.recordId] }, { fromBlock });
  if (!log) return null;
  const tx = await provider.getTransaction(log.transactionHash);
  for (const name of ["TradeSettlement", "EnergyApplication", "PoVGate"]) {
    let parsed = null;
    try {
      parsed = interfaceOf(name).parseTransaction({ data: tx.data });
    } catch {
      parsed = null;
    }
    if (!parsed || !parsed.fragment.inputs.some((i) => i.name === "attestations")) continue;
    return {
      txHash: tx.hash,
      method: `${name}.${parsed.name}`,
      attestations: parsed.args.attestations.map((a) => ({
        attestor: a.attestor, role: a.role, issuedAt: Number(a.issuedAt), expiresAt: Number(a.expiresAt), signature: a.signature,
      })),
    };
  }
  return null;
}
```

<!-- example: packages/sdk/examples/verify-record.js#verify -->
```js
/** Every check a third party can make on a record; `evidence` is the document set, if known. */
async function verifyRecord(provider, gateAddress, recordId, { evidence, fromBlock = 0 } = {}) {
  const gate = new GateClient(gateAddress, provider);
  const registry = new RegistryClient(await gate.registryAddress(), provider);
  const chainId = await gate.chainId();
  const record = await gate.getRecord(recordId);
  if (record.recordId === ethers.ZeroHash) return { ok: false, checks: { exists: false } };
  const list = await gate.getRecordAttestors(recordId);
  const schema = await registry.getSchema(record.appId, record.schemaId);

  const checks = {
    exists: true,
    valid: await gate.isValid(recordId), // false once revoked
    // the commitment carried to other networks: recomputed here from the fields
    recordHash: recordHashOf(chainId, gateAddress, record) === (await gate.recordHash(recordId)),
    attestorsHash: attestorsHashOf(list.attestors, list.roles) === record.attestorsHash,
    // one-claim: the key is (scope, factType, purpose, factHash); scope 0 for a shared fact type
    uniquenessKey: uniquenessKeyOf(record.appId, schema, record.factHash) === record.uniquenessKey,
    evidence: evidence === undefined ? null : povHashOf(evidence) === record.povHash,
    signatures: null,
    attestors: [],
  };

  const found = await attestationsOf(provider, gateAddress, record, fromBlock);
  if (found) {
    const claim = { appId: record.appId, subject: record.subject, schemaId: record.schemaId, povHash: record.povHash, factHash: record.factHash };
    // each signature recovers to its attestor for this claim and this record's consumer, in the stored order
    checks.signatures =
      found.attestations.length === list.attestors.length &&
      found.attestations.every(
        (a, i) =>
          a.attestor === list.attestors[i] &&
          a.role === list.roles[i] &&
          recoverAttestor(chainId, gateAddress, claim, record.consumer, a) === a.attestor
      );
  }
  for (const [i, attestor] of list.attestors.entries()) {
    const info = await registry.getAttestor(record.appId, attestor); // standing NOW, not at verification
    checks.attestors.push({ attestor, role: list.roles[i], orgId: info.orgId, status: info.status, networkSuspended: info.networkSuspended });
  }
  const ok = checks.recordHash && checks.attestorsHash && checks.uniquenessKey && checks.evidence !== false && checks.signatures !== false;
  return { ok, record, checks, transaction: found && { txHash: found.txHash, method: found.method } };
}
```

An attestor's standing read today says nothing about its standing at verification time beyond what the gate checked then; `activeSince`, `approvedSince` and the registry's events give the history.

### 15.7 Explorer

The local devnet runs a Blockscout instance (`http://localhost`, API on port 4000, bound to `127.0.0.1`; `devnet/README.md`). The EDMA explorer UI is a separate repository that receives the devnet's address file; `packages/contracts/script/export-abi.js` produces the ABI tables it decodes with. No public explorer exists, because no public network exists.

## 16. Environments and operations

### 16.1 Local devnet

The devnet is for development only. Its privileged keys are the well-known Hardhat test keys, published in the repository; never send real funds to them.

- Everything runs in Docker. `devnet-reset.sh` in the parent `edma-l2` directory (a copy is in `devnet/`) wipes the local chains, starts an L1 (chain id 900, `http://localhost:8545`) and EDMA L2 (chain id 741, `http://localhost:9545`, WebSocket 9546), deploys the contracts and Blockscout, and writes `deployments/devnet/addresses.json`. **It destroys the local chain**; read its header first.
- Deploy and demo against a running devnet: `scripts/docker-hardhat.sh --devnet --out deployments/devnet -- run script/Deploy.s.js --network edma_devnet`, then `... run script/demo.js --network edma_devnet`.
- The full test suite: `scripts/docker-hardhat.sh -- test`. The examples of this guide: `scripts/docker-hardhat.sh -- test test/sdk/Examples.test.js test/pov/PoVGatedPayoutExample.test.js` (build the SDK first).
- On the devnet a message to L1 arrives in a minute or two; on a public network it takes 7 days.

### 16.2 Public testnet and mainnet

Neither exists. The testnet is planned as chain 7410 settling on Sepolia, mainnet as 7411; the testnet's launch has been rehearsed locally (`testnet/README.md`). When the public testnet is live, its address file will be published as `deployments/<network>/addresses.json`; this guide gives no URL or address before then.

### 16.3 Versions

- The contracts are not upgradeable. A new deployment means new addresses for every contract, a new gate, new application spaces, and a new exporter and mirror. Records, orders and balances do not move to a new deployment.
- Attestations are bound to the chain id, the gate and the consumer: signatures made for one deployment are worthless on another.
- The SDK is versioned with the contracts (0.6.0 follows decision D-30; 0.7.0 adds transaction options, finality waiting, paginated scans, the `EventIndexer` and the installable tarball, without changing what it reads from the contracts; 0.8.0 adds the market orders of section 11.9, explicit gas limits for the market transactions, and the ABI of `TradeSettlementMarket`, so 16 contracts). Use the SDK of the commit that was deployed; its changelog is in `packages/sdk/README.md`.

### 16.4 Pauses and incidents as an integrator sees them

| Paused | Reverts | Still works |
|---|---|---|
| `PoVGate` (guardian or network admin; only the network admin unpauses) | `verify`, and therefore `settle`, `submitMeterWindow`, `bindSerial`, `submitCarbonClaim` and your consumer's calls (`GatePaused`) | `revoke`, every view; verdicts an application gives itself |
| `TradeSettlement` | `createOrder`, `fundOrder`, `settle` (`EnforcedPause`) | `setFrozen`, `cancelMilestone`, `cancelOrder`, views |
| `EDSD` (USDvf) | transfers, `mintLocked`, `release` (so a settlement that would pass), `requestRedemption`, `settleRedemption` | `reclaim`, `reclaimFor`, `rejectRedemption`, approvals, views |
| `EnergyApplication` | `submitMeterWindow`, `mintCLE`, `bindSerial`, `submitCarbonClaim` | certificate transfers and retirement, configuration, views |
| the rollup's L1 contracts (not EDMA's pause) | proving, finalizing and relaying every L2→L1 message | the mirror's views, unchanged |

In every case a reverted call records nothing, and the same call succeeds after the unpause. As deployed by the script, one guardian key holds every pause role on L2. While USDvf is paused, holders have no exit at all until the unpause. The runbooks EDMA's operators follow are in `ops/runbooks/`.

### 16.5 Support boundaries

- No external audit has taken place; the internal reviews do not replace one. Nothing should hold real value yet.
- The repository documents no service level, no support channel and no compensation scheme. Nobody operates the relayer or the keeper as a service.
- EDMA's operator states that a buyer's funds arrived when it calls `fundOrder`; nothing on-chain proves it. USDvf proves no reserves; redemption, holder verification and refunds happen off-chain.
- Where regulation may apply (holding or redeeming a dollar token, certificates, data protection), the integrator must take its own advice. This guide draws no legal conclusion.

## 17. Integration FAQ

**Can we hold USDvf?** Yes, if you were a participant when you received it. While USDvf is in its closed loop (D-30), only addresses the default admin of the `EDSD` contract admitted can receive it, by any path (transfer, mint, fee). Once received, you keep it even if you are removed from the list.

**Can we move USDvf to an exchange or to Ethereum?** Not while it is closed. A recipient must be a participant, and the `L2StandardBridge` can never be admitted, so nothing can be bridged; `L1EDSD` is not deployed. The only exit is redemption with EDMA. Opening is a later, one-way action of the default admin (`openTransfers`); after it USDvf is an ordinary ERC-20 of 6 decimals on EDMA L2 and can be bridged.

**Do we need ETH?** On EDMA L2, every transaction pays gas in ETH: submitting a settlement, a supplier's transfer or redemption request, a producer's `mintCLE`. There is no paymaster. An attestor that only signs needs none. Reading needs none. On Ethereum, only who proves and finalizes messages pays L1 gas.

**What if an attestor's key is compromised?** The application owner revokes the key in the application (`setAttestorStatus(…, REVOKED, …)`, final), the network admin suspends it network-wide and withdraws its approvals for shared fact types, and the organisation is admitted again with a new key. The network admin must not lift the suspension of a compromised key: a signature made during the suspension and dated after the lift would count. Records the key already made stay; each can be revoked; settled milestones stay paid.

**Can a settled milestone be reversed?** No. No function takes released USDvf back. Revoking its record changes the record's status, not the payment. The operator can freeze and cancel the milestones that are still pending.

**Can the fee of our order change after funding?** No. The terms are copied into the order at `fundOrder` and every settlement uses the copy. The router's rate and cumulative cap are each at most 10 %.

**What happens during a pause?** The paused contract's state-changing calls revert and record nothing; the same calls succeed after the unpause. Unwinding (freeze, cancel, reclaim, reject a redemption) keeps working. Section 16.4.

**Can the same document back two payments?** Not under the same fact type and purpose: the uniqueness key is claimed once and stays claimed, also after a revocation. Under a different registered purpose (ON_BOARD, then CUSTOMS) it is a different, legitimate use.

**Our supplier is not onboarded yet. Can we create the order?** `createOrder` succeeds, `fundOrder` reverts `RecipientNotParticipant` until the supplier is admitted. Check with `canReceive(supplier)` first.

**Who can see our data?** Everything on-chain is public: addresses, amounts, references, hashes, the attestations in calldata. Documents stay off-chain; only their hashes are recorded. A hash of guessable fields can be tested against guesses.

**How long until a record is visible on Ethereum?** On a public network with the planned OP Stack release and its standard values, at least 7 days after it is exported and proven, if somebody relays it. Revocations take as long.

**Can we use our own attestors for trade settlement?** Trade settlement accepts only schemas on shared fact types, where the network admin approves every attestor key. An attestor is admitted by the trade application's owner and approved by the network admin. For your own application on a local schema, your attestors need no network approval.

**Is there a protocol fee for our own application?** No fee for third-party use of PoV in this phase (D-19); you pay gas.

**Is there a public testnet, an SLA, an audit?** None of the three exists today. The code is tested locally and reviewed internally.

**Can EDMA change our order or our records?** No function changes an order's schedule, supplier, total or schemas after creation, or a record's fields. The operator can freeze and cancel; the application owner or the network admin can revoke a record; the admins can pause. Admin parameter changes take effect at once; only the hand-over of an admin role has a delay.

**The milestone's schema was deactivated after the order was created. What now?** The milestone cannot settle (`E_SCHEMA_NOT_FOUND`); deactivation is final. The operator cancels it and the refund is made off-chain.

**How do we verify a record without trusting EDMA?** Recompute its hashes and recover its signatures from the chain (section 15.6). You trust the chain and the attestors, not an EDMA service.
