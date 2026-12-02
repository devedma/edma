# EDMA L2 — What it does and what it must do

**Status:** Draft 0.10 for review · 2 Dec 2026
**Scope:** the chain and the on-chain protocol. Applications (Deal Room, Marketplace, tools) are out of scope except where they call the protocol.

This document states what the EDMA L2 is supposed to do and sets that against what the code does today, so that the protocol can be checked against an agreed description instead of against guesses.

Read §16 (trust assumptions and known limits) and §17 (the three internal reviews of 1 Dec 2026 and the limits they left) before relying on anything a ✅ in this document seems to promise.

**Naming.** The settlement token's public name is **USD Verified**, symbol **USDvf** (6 decimals); the token it is represented by on Ethereum is **USD Verified (bridged)**, with the same symbol USDvf (decision D-26, §14). Where the two must be told apart this document writes "USDvf on EDMA L2" and "USDvf on Ethereum" or "USDvf (bridged)". USDvf was formerly written `EDSD` in this document, and it is still `EDSD` in code: the contract and its interface (`EDSD`, `IEDSD`, `L1EDSD`), function, event and variable names, deployment keys (`contracts.EDSD`, `bridge.L1EDSD`), environment variables (`EDSD_ADDRESS`, `L1_EDSD_NAME`, …) and metric names (`edma_edsd_*`). In this document `EDSD` in code font is always the contract or another identifier; the token itself is USDvf.

**What changed in 0.10.** The gas floors that the L2 contracts put on their messages to Ethereum were re-sized for Ethereum's Glamsterdam/Amsterdam fork, live on Sepolia since 6 Oct 2026 (D-27, §14). Its EIP-8037 prices new state as "state gas", so a storage slot written for the first time costs about 88,000 gas more than before; the L1 targets of the export, the bridge and the burn report write almost only fresh slots, and a rehearsal on a post-Amsterdam L1 measured them at 3–5 × their earlier cost, above four of the old floors (§2.4.6). New values: `PoVExporter.MIN_RECORD_GAS_LIMIT` 2,200,000 (was 450,000), `MIN_STATUS_GAS_LIMIT` 250,000 (was 100,000: the case of a status that arrives before its record was below it), the attestor floor per call 200,000 + 335,000 × attestors (was a flat 1,200,000; `MIN_ATTESTORS_GAS_LIMIT` is now the floor of 16, 5,560,000), `MAX_GAS_LIMIT` 10,000,000 (was 2,000,000, which no longer admitted the 16-attestor floor); `L2EDM.MIN_REPORT_GAS_LIMIT` 400,000 (was 150,000); the scripts' and the SDK's `minGasLimit` for USDvf and EDM sent to Ethereum 450,000 (was 200,000; deposits to L2 keep 200,000). The exporter gained `ATTESTORS_BASE_GAS_LIMIT`, `ATTESTOR_GAS_LIMIT` and `minAttestorsGasLimit(recordId)`; SDK 0.5.2. A rehearsal on a post-Amsterdam L1 relayed eight messages of every kind with the least gas any finalizer can give, and all succeeded (§2.4.6). Contracts already deployed keep their old floors until redeployed. Nothing else was re-evaluated for this draft.

**What changed in 0.9.** On 2 Dec 2026 the owner decided the public name and symbol of the settlement token, on EDMA L2 and on Ethereum (D-26, §14). The document now calls the token USDvf; requirement ids, decision ids and section numbers are unchanged. O-27 is narrowed to the keys of `L1EDSD` and EDM's name on L2 (§15.2), and O-9 notes that a name saying "USD" makes the legal questions more pressing. In the code the change is limited to what is displayed: the `EDSD` contract's ERC-20 name and symbol, the local default name and symbol of `L1EDSD` in the bridge scripts, and texts shown by scripts, tools and dashboards; identifiers keep `EDSD` until a later rename before the external audit. Nothing else was re-evaluated for this draft; statements about the code are as read for draft 0.8.

**What changed in 0.8.** A third internal review was run on the evening of 1 Dec 2026. It reported four findings and one concern without a proof of concept; all were fixed or accepted the same day (§17.5, regression tests in `test/review3/`). The contract changes: the first `reclaimFor` on a controller retires it for good, so `CONTROLLER_ROLE` can never be granted back to it (`ControllerRetired`), and `TradeSettlement` no longer tries to burn a lock that `reclaimFor` already burned: cancelling skips it and `settle` rejects the milestone with `E_LOCK_RECLAIMED` (§7.2, §7.3); `createOrder` refuses a supplier in the OP Stack predeploy range, the `EDSD` contract or the settlement contract itself (`SupplierNotAllowed`, A-1); the energy application's admin can give a registry a fixed serial format, under which hyphens do count (`setRegistryFormat`, §8.3); the mirror fails closed when two records of one subject from one L2 block are both stored VALID (§2.4.3); `L1EDMBurnLedger` documents that it must be deployed directly by the account that binds it (§9.2). Since draft 0.7 the integration work also finished: the local devnet was redeployed with the current contracts and the bridge tokens in one deployment run, the demo ran on it and nine L2→L1 messages were relayed, among them a USDvf withdrawal and an EDM burn report (§12.1); the testnet launch was rehearsed again on the final tree with op-contracts v9.0.0, the relayer without a shim, the keeper delivering a revocation and a burn report, the energy flow, a 16-attestor record and USDvf in both directions, and the L1 gas of every message type was measured against the exporter's floors (§2.4.6). Statements about scripts, tools and operations files are as read at the times §12.1 gives.

**What changed in 0.7.** A second internal review was run on 1 Dec 2026 against the contracts of draft 0.6, and its findings (L-1 to L-6, I-1 to I-3, and two concerns raised without a proof of concept) were fixed or accepted the same day; §17.4 is the table, with the regression tests in `test/review2/`. Three things that draft 0.6 listed as missing were built: the token USDvf is represented by on Ethereum (`L1EDSD`, §7.5), a bridged EDM with a real burn on L2 and a burn ledger on Ethereum (`L2EDM`, `L1EDMBurnLedger`, §9.2), and a keeper that carries revocations to Ethereum without a manual step (§2.4.7). A launch of the public testnet's chain was rehearsed locally with a current OP Stack release (`testnet/README.md`); its main finding for this document is that, with that release and standard values, every message from L2 to Ethereum takes 7 days, so every exported record and every revocation does (§2.4.6). The main changes in the contracts: a suspended attestor key cannot be reinstated, and the network's approval of a key for a shared fact type has a period of its own (§2.2.7); `TradeSettlement` accepts only schemas on shared fact types (A-4); `BurnReserve` has a smallest buyback and checks the outstanding amount at every open (§9.2); registry serials are compared without their hyphens (§8.3); `EDSD` lets the admin unwind the locks of a controller that lost its role (§7.2); the hand-over delay of every default admin is at most 30 days (§7); the exporter's mirror is set by the network admin (§2.4.1); the mirror reports a superseded record as REVOKED (§2.4.3). The deploy script now requires operator and redeemer keys that are not the deployer's and makes the deployer give up every role (§12.1). Statements about scripts, the relayer, the keeper, the SDK, the explorer and the rehearsal are what was read at the time §12.1 gives; other work streams were changing those files while this draft was written.

**What changed in 0.6.** On 1 Dec 2026 three internal adversarial reviews (PoV core and export; money; energy) were run against the code of draft 0.5, and their findings were fixed in the contracts the same day. This draft describes the contracts after those fixes, as read in `packages/contracts/src` that afternoon. §17 is new: one table of every finding, what was done about it, and the regression test. The main changes: an attestation names the consumer contract it is for (§2.2.1); for shared fact types the network approves attestors and registers purposes (P-25); an attestor's signatures count only from the start of its current active period (P-26); a failing attestation is counted once (P-12); fee terms are fixed when an order is funded, USDvf locks belong to the controller that minted them, a fee recipient cannot be the lock's holder, and the default admin of five contracts cannot be renounced (§7); `FeeRouter` is under the common admin rules and its cumulative cap cannot be removed (§9.1); `BurnReserve` has a price bound and a rolling period cap (§9.2); devices have validity intervals with retirement and hand-over, registries and energy programmes are allow-listed, serials have one spelling (§8); the mirror's `recordOf` no longer depends on delivery order, and the exporter can tell which revocations have not been sent (§2.4). A relayer exists and has delivered one export from the devnet L2 to the mirror on the devnet L1 (§2.4.6). The project owner took four decisions the same day (§14): a GRO is one certificate per registry serial; bought-back EDM is held in a sink on L2 for now, with a native EDM bridge and a real burn before mainnet; network-approved attestors and network-registered purposes for shared fact types; one corner case of the mirror accepted as a known limit. The deploy and demo scripts, the SDK and the explorer were being adapted to the changed contracts while this draft was written; what it says about them is what was read at the end (§12.1).

**What changed in 0.5.** The status columns were re-evaluated against the code in `packages/contracts/src` as read on 1 Dec 2026, after three further rounds of work on the same day. Three things that draft 0.4 listed as missing are now built and tested on a local Hardhat network: the export of records to Ethereum (`PoVExporter`, `PoVMirror`; §2.4), the energy stream on PoV (`EnergyLedger`, `EnergyCertificate`, `EnergyApplication`; §8) and the buyback-and-burn reserve (`BurnReserve`; §9). The PoV core gained a fact-type check at verification (check 1b, §2.2.2), a record that commits to its attestors and carries a format version (§2.2.4), an emergency stop with a guardian (§2.2.6) and a two-step transfer of application ownership. `EDSD` and `TradeSettlement` gained the admin model of decision D-17 (one default admin, transferred in two steps with a delay; a pause; §7). Receipts are no longer stored: `getReceipt` rebuilds them (§7.4). The old `ETT`, `CertificateNFT`, `EDMBurner` and `ParameterStore` moved to `packages/contracts/legacy` and are no longer compiled. New in this draft: §16, and §15.3, which lists where the code departs from a decision. None of the new modules has run on a real OP Stack chain. Whether and how they are deployed on the devnet was being reworked while this draft was written (§12.1).

**What changed in 0.4.** The protocol contracts were rewritten on 1 Dec 2026 (branch `pov-core`) around a generic PoV core. §2 gained the details the implementation fixed (signed struct, order of checks, key formula, record, consumer rule, revocation, limits) and three requirements added after the first implementation: immutable schemas (P-19), an allow-list for shared fact types (P-20), and a block on sending USDvf to the token contract (E-10). The status columns of draft 0.3, which described the code before the rewrite, are kept in Appendix A. On the same day the project owner decided every question that was open in draft 0.3 (§14).

**What changed in 0.2.** The document now starts from Proof-of-Verification as the foundation of the chain, usable both by contracts on EDMA L2 and from other networks (decided 1 Dec). Trade settlement, USDvf and energy are described as applications on top of it. The USDvf model decided on 30 Nov is recorded in §7.2 and §14.

## How to read this

Every requirement carries where it comes from:

| Tag | Source |
|---|---|
| **[HIW]** | `EDMA_L2_How_It_Works_v1.docx` (Mar 2026) |
| **[RM]** | `EDMA_L2_Mainnet_Roadmap_v1.docx` (Mar 2026) |
| **[PLAN]** | `EDMA_Master_Project_Plan_v1.docx` (16 Mar 2026) |
| **[CODE]** | Comments and constants in the code before the rewrite (now in `packages/contracts/legacy`) |
| **[DECIDED]** | Decided by the project owner in the spec review (§14) |
| **[PROPOSED]** | Not stated anywhere; a proposal to close a gap. Needs a decision. |
| **[BUILT]** | Not stated in any source and not decided; chosen during implementation. Each such choice is listed in §15.2 (O-14) for confirmation. Where the project owner has confirmed one, the tag is [DECIDED] and §14 says "confirmed as built". |

And a status against today's code (the working tree of branch `pov-core`, read on the evening of 1 Dec 2026, after the fixes of the third review):

- ✅ **Works** — the code was found, and a test that exercises it was found. The test file is named.
- ⚠️ **Partial** — present but incomplete, or limited in a specific way that is stated. "Implemented, not tested" means the code was found but no test for it was.
- ❌ **Missing** — not implemented, or implemented but not connected.

Tests are cited by file, all under `packages/contracts/test/`:

| Short name | File |
|---|---|
| T-registry | `pov/PoVRegistry.test.js` |
| T-gate | `pov/PoVGate.test.js` |
| T-ledger | `pov/OneClaimLedger.test.js` |
| T-edsd | `settlement/EDSD.test.js` |
| T-trade | `settlement/TradeSettlement.test.js` |
| T-gas | `settlement/SettleGas.test.js` |
| T-fee | `economics/FeeRouter.test.js` |
| T-burn | `economics/BurnReserve.test.js` |
| T-meter | `energy/EnergyApplication.meter.test.js` |
| T-cert | `energy/EnergyApplication.certificates.test.js` |
| T-eledger | `energy/EnergyLedger.test.js` |
| T-ecert | `energy/EnergyCertificate.test.js` |
| T-einv | `energy/EnergyInvariants.test.js` |
| T-export | `export/PoVExport.test.js` |
| T-escrow | `export/PoVGatedEscrowExample.test.js` |
| T-security | `invariants/SecurityRegression.test.js` |
| T-creview | `pov/PoVCore.review.test.js` |
| T-xreview | `export/PoVExportReview.test.js` |
| T-mreview | `settlement/ReviewRegressions.test.js` |
| T-mstate | `settlement/Stateful.test.js` |
| T-blimits | `economics/BurnReserveLimits.test.js` |
| T-ehard | `energy/EnergyApplication.hardening.test.js` |
| T-estate | `energy/EnergyStateful.test.js` |
| T-relay | `relay/relay.test.js` |
| T-sdk | `sdk/Parity.test.js` |
| T-r2-pov | `review2/01-pov-active-period.test.js` |
| T-r2-burn | `review2/02-burnreserve-period.test.js` |
| T-r2-serial | `review2/03-energy-serial-hyphen.test.js` |
| T-r2-deploy | `review2/04-deploy-leftover-powers.test.js` |
| T-r2-locks | `review2/05-controller-revoked-locks.test.js` |
| T-r2-held | `review2/06-attempted-not-broken.test.js` |
| T-r2-mirror | `review2/07-mirror-superseded-valid.test.js` |
| T-r2-misc | `review2/08-unproven-concerns.test.js` |
| T-l1edsd | `bridge/L1EDSD.test.js` |
| T-l2edm | `bridge/L2EDM.test.js` |
| T-binv | `bridge/EDSDBridge.invariant.test.js` |
| T-bdeploy | `bridge/Deploy.test.js` |
| T-keeper | `keeper/keeper.chain.test.js` |
| T-keeperlib | `keeper/keeper.lib.test.js` |
| T-keeperbr | `keeper/keeper.bridge.test.js` |
| T-relaygen | `relay/generations.test.js` |
| T-r3-reclaim | `review3/01-reclaimfor-zombie-order.test.js` |
| T-r3-serial | `review3/02-serial-format.test.js` |
| T-r3-mirror | `review3/03-mirror-two-valid-one-block.test.js` |
| T-r3-supplier | `review3/04-order-supplier-system-contract.test.js` |
| T-r3-bridge | `review3/05-bridge-stateful-not-broken.test.js` |
| T-r3-burn | `review3/06-burn-not-broken.test.js` |

**Test run: not run for this draft.** The command is `scripts/docker-hardhat.sh --only "src test script" -- test`. Every status comes from reading the code and the tests, and a ✅ says that a test exercising the behaviour was found, not that it was seen to pass. This document states no test total; the implementation plan carries the figure (its `TEST-COUNT` line).

A ✅ means the behaviour is implemented and tested on a local Hardhat network, with mocks standing in for the OP Stack messenger, the standard bridge and the EDM token. It does not mean deployed, exercised on a real chain, or audited (G-4), and it says nothing about the keys that hold the admin roles (C-6, G-3). What was observed on a running chain is listed in §12.1: on the local devnet, the current contracts deployed with the bridge tokens, the demo, and exports, a revocation, a USDvf withdrawal and an EDM burn report relayed to L1 (§2.4.6); on the rehearsal chain of the testnet launch, the same paths on op-contracts v9.0.0 with the keeper delivering the revocation and the burn report (§2.4.6, §2.4.7, §3). All of these are local chains with public or throw-away keys and withdrawal clocks of seconds.

**Not available:** the old contracts cite four "Canon" documents — *PoV-Gate Baseline Rules v1.0*, *Receipt v1 Spec v1.0*, *Tariff & Rails-Policy v1.0*, *Attestor SLA* — plus a *Must-Fund clause*. They are not in this repository and `docs.edma.app` did not resolve when this was written. Where this draft and the Canon disagree on a point not marked [DECIDED], the Canon wins.

---

## 1. What the EDMA L2 is

**EDMA L2 is a network built around one capability: Proof-of-Verification (PoV).** It turns a claim about the real world ("this container was loaded", "this meter produced 10 kWh", "this certificate was issued") into a permanent on-chain fact that says who verified it, against which rules, and that it has been used exactly once. [DECIDED]

The rule that defines the network: *nothing mints, nothing settles, nothing moves until real-world evidence is cryptographically verified on-chain.* [HIW §1]

It is an Ethereum Layer 2 (OP Stack optimistic rollup, ETH for gas, 2-second blocks). [HIW §1] [RM §1]

**Chain ids** [DECIDED, §14]:

| Network | Chain id | State |
|---|---|---|
| Local devnet | 741 | Local only. 741 is registered to another network in `ethereum-lists/chains`, so it must never be used on a public network. |
| Public testnet (settles on Sepolia) | 7410 | Decided; the public network does not exist yet. A chain with this id was launched locally as a rehearsal on 1 Dec 2026, on a stand-in L1 (`testnet/README.md`). |
| Mainnet | 7411 | Decided; the network does not exist yet. |

No contract hard-codes a chain id: attestation signatures and record hashes use `block.chainid`, and `PoVMirror` takes the L2 chain id as a constructor argument. `packages/contracts/hardhat.config.js`, as read at the end of this draft's work, configures 741 (the `hardhat` and `edma_devnet` networks), 900 (`edma_l1`, the devnet L1), Sepolia L1, and two networks without a default RPC or key: `edma_testnet` (7410) and `edma_mainnet` (7411), whose URL and deployer key come from the environment only.

### 1.1 Layers

| Layer | What it is | Who uses it |
|---|---|---|
| **0 — Chain** | The rollup: blocks, data posted to Ethereum, bridge. | Everyone |
| **1 — PoV core** | Application and attestor registry, schemas, the gate, the One-Claim ledger, the record of verdicts, revocation. Generic: it knows nothing about purchase orders or energy. | Every application, on this chain or another |
| **2 — Applications on EDMA L2** | Contracts that act on PoV verdicts. EDMA's own (trade settlement with USDvf, energy tokens and certificates) and third parties'. | Their users |
| **3 — Other networks** | Contracts elsewhere (Ethereum, other L2s) that act on a verdict issued here. | Their users |

PoV is used in both directions of the last two rows [DECIDED]: third parties can build on EDMA L2 and call PoV directly, and contracts on other networks can consume PoV verdicts.

As built: layer 1 is `PoVRegistry`, `PoVGate` and `OneClaimLedger`. Layer 2 has two applications: `TradeSettlement` (with `EDSD`, `FeeRouter` and `BurnReserve`) and `EnergyApplication` (with `EnergyLedger` and `EnergyCertificate`). Layer 3 is `PoVExporter` on L2 and `PoVMirror` on Ethereum (§2.4), tested against a mock messenger and exercised on the local devnet and on the rehearsal chain (§2.4.6). Beside the layers stand the two bridge tokens, which let USDvf and EDM cross the rollup's standard bridge: `L1EDSD` on Ethereum (§7.5) and `L2EDM` on L2 with `L1EDMBurnLedger` on Ethereum (§9.2).

### 1.2 Why a chain at all

Attestor signatures can be checked anywhere. What needs a single place is the guarantee that the same evidence has not already been used somewhere else. That place is the **One-Claim ledger**, and it is the reason the PoV core lives on its own chain: one ledger, one answer, for every network that relies on it.

---

## 2. PoV core

The core is three contracts. `PoVRegistry` holds applications, their schemas and their attestors. `PoVGate` verifies claims and keeps the records. `OneClaimLedger` holds one entry per uniqueness key. None of them refers to orders, milestones or energy. None is upgradeable.

### 2.1 Terms

| Term | Meaning |
|---|---|
| **Application** | A space in the registry, identified by `appId` (a `bytes32`), with one owner address. The owner defines the application's schemas, admits its attestors and names its consumers. |
| **Consumer** | A contract address an application owner has allowed to call `PoVGate.verify` for that application. Records in an application's space are created only through its consumers. Every attestation names the one consumer it is for (§2.2.1). |
| **Claim** | A request to verify one real-world event. As built (`PoVTypes.Claim`): `appId`, `subject`, `schemaId`, `povHash`, `factHash`. The attestations travel beside it. |
| **Subject** | What the claim is about, as an opaque `bytes32` defined by the application. For trade settlement it is `keccak256(abi.encode(orderId, milestoneId))`; for the energy subjects see §8. The claim also names the application; it has no separate network field (X-4). |
| **Schema** | The rules a claim of a given type must meet (`PoVTypes.Schema`): required roles (1 to 16), minimum number of attestations (at most 16), maximum age of an attestation, fact type, purpose, and whether the fact type is shared by all applications (`globalFact`). A schema cannot be changed after it is created (P-19). |
| **Evidence hash (`povHash`)** | Hash of the normalised evidence. Documents stay off-chain. [HIW §8.3] |
| **Fact hash (`factHash`)** | Hash of the fact pattern (this bill of lading; this device and time window; this registry serial). Attestors sign it. For trade it is computed off-chain; the energy application computes it on-chain from the submitted data (§8). |
| **Uniqueness key** | Derived by the gate from the schema and the fact hash (§2.2.3). The One-Claim ledger allows one record per key, ever. |
| **Attestation** | An attestor's EIP-712 signature over the claim, the role it signs as, the consumer contract that will submit it, and a validity window (§2.2.1). |
| **Shared (global) fact type** | A fact type whose uniqueness key is shared by every application (`globalFact = true`). The network admin registers the type, allows applications for it, registers its purposes and approves the attestor keys that may attest it (§2.2.7). A **local** fact type is unique within one application, which chooses its own purposes and attestors. |
| **Active period** | For an attestor in an application: the time since `activeSince(appId, attestor)`, the later of its admission there and the last lifting of a network-wide suspension of the key. Under a schema on a shared fact type the period starts at the later of that and the network's last approval of the key for the fact type (`approvedSince`). Only attestations dated within it count (§2.2.7). There is no reinstatement: a key an application suspended never becomes active there again. |
| **Verdict** | PASS, or FAIL with an outcome and a reason code (§2.2.2). |
| **PoV record** | The permanent on-chain result of a PASS (§2.2.4). |
| **Network admin** | The address in `PoVRegistry.networkAdmin`. |
| **Guardian** | An address in `PoVRegistry.guardian` whose only power is to pause the gate (§2.2.6). |

### 2.2 Requirements

| # | Requirement | Source | Today |
|---|---|---|---|
| P-1 | The gate is generic. It verifies claims about any subject; it contains no trade- or energy-specific fields. | DECIDED (PoV as foundation) | ✅ `PoVTypes.Claim` has only `appId`, `subject`, `schemaId`, `povHash`, `factHash`. The same gate serves a test consumer (T-gate), `TradeSettlement` (T-trade) and `EnergyApplication` (T-meter, T-cert). |
| P-2 | Anyone may submit a claim, and it must not matter who does: the verdict depends only on what the attestors signed. | DECIDED (D-1) | ✅ with one qualification. `PoVGate.verify` itself can be called only by a consumer of the application (P-21). "Anyone" is granted by the application: `TradeSettlement.settle`, `EnergyApplication.submitMeterWindow`, `submitCarbonClaim` and `bindSerial` have no access restriction. The verdict does not depend on the sender (T-trade "anyone may submit"; T-gate "neutrality"; T-meter "anyone may submit"; T-security §3). |
| P-3 | An attestation signs **everything that affects the verdict**: subject, schema, evidence hash, uniqueness key, the signer's role, signing time, expiry, the chain and gate it is meant for, and the consumer contract that submits it. | DECIDED (D-3); consumer added after the review (§17, F-3) | ✅ `PoVGate.ATTESTATION_TYPEHASH` and the EIP-712 domain (§2.2.1). The uniqueness key is not signed as such: the attestor signs `factHash` and `schemaId`, and the key is derived from them; this is sound because a schema cannot change (P-19). T-gate "signature binding (every signed field)"; T-creview "F-3 an attestation is bound to one consumer". |
| P-4 | The gate checks, in order: schema exists and is active; enough attestations; each signature valid; each attestor active and holding the role it signed as; all attestations refer to the same evidence and key; no two from the same organisation; all required roles present; none expired or stale; the uniqueness key is free. | HIW §3.2, CODE | ✅ `PoVGate.verify`. The exact order built is in §2.2.2; it differs from this sentence in sequence, and adds checks 1b, 3b2 and 3g2, not otherwise in content. "Same evidence and key" holds because every attestation is checked against the one claim submitted. T-gate "verify checks, one by one" and "order: the first failing check wins"; T-creview "order of checks: …" (two tests). |
| P-5 | **One claim.** A uniqueness key has at most one PoV record, ever. The rule that forms the key belongs to the schema; attestors sign the fact the key is formed from. Whether the key is shared by all applications or local to one is set per schema. [DECIDED, D-24, D-4] | HIW §3.2 (I-2) | ✅ `OneClaimLedger.claim` (reverts `AlreadyClaimed`), `PoVGate` check 6. Shared across applications only for schemas with `globalFact = true`; a local schema is unique within its application. T-gate "one claim"; T-ledger; T-security §6. |
| P-6 | A PASS writes a permanent **PoV record**: record id, application, subject, schema, evidence hash, uniqueness key, attestors and roles, time, status. It can be read by id, by uniqueness key and by subject. | PROPOSED | ✅ `PoVGate.getRecord` (by id), `PoVGate.recordOf(appId, subject)`, `OneClaimLedger.claimedBy(key)`, `PoVGate.getRecordAttestors`. The record commits to its attestors through `attestorsHash`. Fields in §2.2.4. T-gate "PASS writes a record with exactly the claimed fields", "a record with the maximum of 16 attestations stores and commits to all of them". |
| P-7 | **Binding.** A record names the application, the subject and the consumer it was issued for. An application can act only on records issued for its own subjects, and acts on each at most once. | PROPOSED (fixes I-1) | ✅ The gate creates a record only for a consumer of `claim.appId` and refuses a second VALID record for the same `(appId, subject)` (`E_SUBJECT_ALREADY_VERIFIED`). `TradeSettlement` and `EnergyApplication` build the claim themselves from stored or submitted data. T-gate "caller errors"; T-security §1, §2, §7, §8; T-meter "attestations cannot be replayed for anything else". |
| P-8 | An application can verify and act in a single transaction. | HIW §3.3 "atomic" (D-2, decided) | ✅ `verify` returns the verdict to its caller. T-gate "a consumer contract verifies and acts in a single transaction"; `TradeSettlement.settle` (§7.3); `EnergyApplication.submitMeterWindow` (§8). |
| P-9 | A FAIL is recorded with its reason code: FAIL_INCOMPLETE, FAIL_SIG, FAIL_CONFLICT, FAIL_DUPLICATE, FAIL_STALE, FAIL_REVOKED (and application-level codes such as FAIL_PENDING_FUNDS). | HIW §3.2 (D-16, decided) | ✅ as an event. A failed verification does not revert; the gate emits `ClaimFailed(appId, subject, schemaId, outcome, reason)` and returns the outcome. A duplicate and a malformed signature are failures, not reverts. A FAIL is not stored in contract state; the only state it leaves is an attestor fail counter and the note that the failing attestation has been counted (P-12, §2.2.2). Caller errors still revert and leave no trace (P-21, P-22, P-23). T-gate; T-trade "rejections that do not revert"; T-meter "rejections do not revert and change nothing". |
| P-10 | **Revocation.** A record can be marked revoked, with a reason, by an authorised party. Revocation is visible to every application and network that relied on the record. | HIW §3.5 | ⚠️ `PoVGate.revoke`, callable by the application owner or the network admin, also while the gate is paused; visible on EDMA L2 through `isValid`, `getRecord` and the `RecordRevoked` event (T-gate "revocation", "emergency stop"). It reaches Ethereum only when somebody exports the new status and the message is finalised there (X-2). The exporter can tell which revocations are unsent (`isStatusStale`), and a keeper that sends and relays them exists (§2.4.7); the contracts themselves send nothing, nobody operates the keeper as a service yet (O-20), and on a public network the message takes 7 days (§2.4.6). It has no automatic effect on an application (§2.2.5, A-9, §8). |
| P-11 | **Attestors** are registered with an organisation identity, roles and status (active, suspended, revoked). | HIW §3.1 | ✅ `PoVRegistry.admitAttestor`, `setAttestorStatus`, per application. A zero organisation id is rejected. The status moves one way only: ACTIVE → SUSPENDED, ACTIVE → REVOKED, SUSPENDED → REVOKED. REVOKED is final, and **a SUSPENDED key cannot be set back to ACTIVE** (`ReinstatementNotAllowed`; second review, L-1): the organisation is admitted again with a new key. T-registry "status transitions are one-way: suspend, then revoke; a SUSPENDED key cannot be reinstated (ReinstatementNotAllowed), REVOKED is final"; T-r2-pov "L-1: …". Roles and organisation cannot be edited after admission (O-2). |
| P-12 | Attestor performance is tracked from real outcomes: passes, failures, latency, reversals. Suspension is automatic past the reversal threshold (0.50%). | HIW §6.3, CODE | ⚠️ `passCount`, `failCount` and `reversalCount` are kept per (application, attestor) and written only by the gate (T-registry "figures written by the gate"; T-gate). **A failing attestation is counted once**: the gate remembers the digest of every attestation whose failure it has counted, so resubmitting it raises nothing (T-creview "O-1 fail counters cannot be inflated by replay"; T-security "17. an attestor's fail counter cannot be inflated by replay (review O-1)"). Latency is not tracked. Nothing suspends automatically. |
| P-13 | Attestors post a bond. Not in this phase (D-11). | HIW §3.1, RM §3.4 | ❌ No bond field or function exists, as decided for this phase. |
| P-14 | The core has a stable, documented interface that applications depend on, and it does not depend on any application. | DECIDED (third parties build on it) | ✅ `src/interfaces/IPoVGate.sol`, `IPoVRegistry.sol`, `IOneClaimLedger.sol`, `src/libraries/PoVTypes.sol`. The core imports nothing from `src/settlement`, `src/energy`, `src/economics` or `src/export`. In the gate, registry and ledger are immutable; in the registry and the ledger, the gate is set once. T-gate "deployment"; T-ledger "setGate"; T-registry "setGate". |
| P-15 | **Applications bring their own schemas and attestors.** Each application has its own space in the registry, in which it defines its schemas and admits its attestors, under the registry's rules. EDMA's settlement and energy applications are two such spaces. For shared fact types the network decides more (P-25). | DECIDED (D-18; limit for shared fact types decided 1 Dec 2026) | ✅ `PoVRegistry.registerApplication`, then `setSchema`, `admitAttestor`, `setConsumer`, all restricted to the application owner. T-registry "application owner functions: access control". Both applications exist as contracts and each runs in its own space in the tests (T-trade, T-meter). For a local schema an application's own keys are enough (T-creview "local schemas are unaffected: an application's own, unapproved keys still satisfy them, also on a registered fact type"). |
| P-16 | **Scoped trust.** An application's attestors count only for that application's schemas. An attestor admitted by application B cannot satisfy a schema of application A. | DECIDED (condition of P-15) | ✅ Attestors and roles are stored per `appId`; the gate looks them up under `claim.appId` (`E_ATTESTOR_UNKNOWN`, `E_ROLE_NOT_ASSIGNED`). Within one application a signature also counts for one consumer only (P-27). T-gate 3b, 3d; T-security §7; T-meter "an attestor of another application cannot mint". |
| P-17 | **Every PoV record names the application it passed under.** A consumer, here or on another network, decides whose verifications it accepts. | DECIDED (condition of P-15) | ✅ `Record.appId` and `Record.consumer`; both are part of `recordHash` and are mirrored to L1. T-gate; T-export "records of two applications are mirrored side by side"; T-escrow "refuses a VALID record of another application with the same subject and schema". |
| P-18 | **Network-level floor.** Whoever admits them, every attestor has an identified organisation, public performance figures, and can be suspended network-wide in an emergency (fraud). | DECIDED (condition of P-15) | ✅ Organisation id required at admission; `getAttestor` is public; `PoVRegistry.setNetworkSuspended` (network admin) blocks a key in every application and cannot be lifted by an application owner; lifting it restarts the key's active period everywhere (P-26), with the residual stated in §2.2.7: a signature the key made during the suspension and post-dated beyond the lift counts. T-registry; T-gate 3c; T-security §9; T-creview "lifting a network-wide suspension restarts the active period in every application"; T-r2-pov "L-1, network level (accepted and documented residual): …". The figures are those of P-12, with its limits. |
| P-19 | **Schemas are immutable.** Attestors sign a schema id, not its content, so a schema must never change under a signed attestation. `setSchema` reverts `SchemaExists` for an id already used in the application. A schema can be deactivated; deactivation is final. A new version needs a new id. | BUILT (hardening, 1 Dec) | ✅ `PoVRegistry.setSchema` (`SchemaExists`), `deactivateSchema` (`SchemaNotActive` on a second call; no function reactivates). T-registry "a schema cannot be replaced", "SchemaExists: every kind of second setSchema", "deactivateSchema". |
| P-20 | **Shared fact types are allow-listed, and the list is enforced at every verification.** A schema may set `globalFact` only for a fact type the network admin registered (`registerFactType`) and only if the network admin allowed that application for that fact type (`setFactTypeApplication`, read with `isFactTypeAllowed`). The gate checks the same condition again each time a claim under such a schema is verified (check 1b): if the application has been disallowed, or the fact type unregistered, the claim fails until the allowance is restored. Records already written stay. | BUILT (hardening, 1 Dec; confirmed by the D-24 decision). The check at verification was added later the same day. The squatting risk of D-24 is closed only together with P-25. | ✅ At creation: `PoVRegistry.setSchema` reverts `SchemaFactTypeNotRegistered` or `SchemaFactTypeNotAllowed` (T-registry "setFactTypeApplication (per-fact-type application allow-list)"). At verification: `PoVRegistry.claimContext` returns `factTypeOk`, and the gate answers FAIL_INCOMPLETE, `E_FACT_TYPE_NOT_ALLOWED` (T-gate "1b. …", "a global schema created while allowed stops verifying once the application is disallowed, until it is allowed again", "unregistering a shared fact type stops every application's global schemas; records already made stay valid"; T-security "another registered application cannot occupy the trade application's bills of lading"). |
| P-21 | **Consumer rule.** Only an address registered as a consumer of the claim's application, on an active application, can call `verify`. Any other caller is reverted (`NotConsumer`); that is a caller error, not a verdict, and leaves no trace. | BUILT | ✅ `PoVGate.verify`, `PoVRegistry.setConsumer`, `setApplicationActive`. T-gate "caller errors (revert, not a verdict)"; T-security §8. |
| P-22 | **Limits.** A claim carries at most 16 attestations (`MAX_ATTESTATIONS`, in the gate and the registry); more reverts `TooManyAttestations`. A schema's `maxAgeSeconds` is at least 60 (`PoVRegistry.MIN_MAX_AGE_SECONDS`). A schema has 1 to 16 required roles, none zero, no duplicates; `minAttestations` at least the number of required roles and at most 16; a non-zero fact type and purpose. A schema that could never be satisfied is refused when it is created (`SchemaTooManyRoles`, `SchemaZeroRole`, `SchemaDuplicateRole`, `SchemaMinAttestationsTooLow`, `SchemaMinAttestationsTooHigh`). | BUILT; validation extended after the review (§17, F-6) | ✅ T-gate "more than 16 attestations reverts; 16 is evaluated"; T-registry "setSchema"; T-creview "F-6 schemas that could never pass". |
| P-23 | **Emergency stop of the gate.** The guardian or the network admin can pause the gate; only the network admin can unpause. While paused `verify` reverts for every application; `revoke` and all views keep working. | BUILT (extends D-17, which names a pause on settlement and USDvf only) | ✅ `PoVGate.pause`, `unpause`, `paused`; `PoVRegistry.setGuardian`, `guardian`. §2.2.6. T-gate "emergency stop"; T-registry "setGuardian: only admin, emits, can be replaced and removed"; T-trade `"the three pauses together (gate, EDSD, settlement)"`. |
| P-24 | **Application ownership changes hands in two steps.** The owner names a successor; nothing changes until the successor accepts. | BUILT (closes one item of O-8) | ✅ `PoVRegistry.transferApplication` (records the pending owner; zero cancels), `acceptApplication`, `pendingApplicationOwner`. T-registry "application lifecycle". The network admin role is two-step as well (`transferNetworkAdmin`, `acceptNetworkAdmin`; T-registry "deployment and network admin"). Neither has a delay. |
| P-25 | **For shared fact types the network approves attestors and registers purposes.** An attestation counts under a global schema only if the network admin approved that attestor key for the schema's fact type, in addition to the application having admitted it. A global schema can be created only on a (fact type, purpose) pair the network admin registered. For an application's own (local) facts neither applies: the application chooses its attestors and its purposes. | DECIDED (1 Dec 2026, after the review; §17, F-1 and F-2) | ✅ `PoVRegistry.setFactTypeAttestor`, `isFactTypeAttestor`, `registerFactPurpose`, `isFactPurposeRegistered`; gate check 3b2 (`E_ATTESTOR_NOT_NETWORK_APPROVED`); `setSchema` reverts `SchemaPurposeNotRegistered`. §2.2.7. T-registry "shared fact types: purposes and attestors (network admin)"; T-creview "F-1 squatting a shared fact with self-admitted keys", "F-2 a shared fact reused under a purpose the application made up"; T-security "14. …", "15. …". |
| P-26 | **Signatures count only from the start of the attestor's current active period.** Nothing a key dated before it was admitted, before a network-wide suspension of it was lifted, or (for a shared fact type) before the network last approved it counts afterwards. The gate compares the attestation's `issuedAt`, which the signer writes; it cannot know when a signature was really made (§2.2.7). | BUILT (review, §17, F-4; extended by the second review, L-1 and L-2) | ⚠️ `PoVRegistry.activeSince`, `approvedSince`, `networkSuspensionLiftedAt`; gate check 3g2 (`E_SIGNED_WHILE_INACTIVE`). §2.2.7. Inside an application the rule is complete, because a suspended key is never reinstated. Two residuals are accepted and documented in `IPoVRegistry`: after the network lifts a network-wide suspension, and after the network restores a withdrawn approval, a signature made in between with an `issuedAt` after the lift or the restoration is honoured. T-creview "F-4 signatures from a period in which the key was not active"; T-security "16. signatures from a suspended period release nothing later (review F-4)"; T-r2-pov, four tests. |
| P-27 | **An attestation is valid for one consumer.** The signed struct names the contract that calls `verify`; there is no wildcard. | BUILT (review, §17, F-3 and energy F6) | ✅ §2.2.1. T-creview "F-3 an attestation is bound to one consumer"; T-security "13. an attestation is valid for one consumer only (review F-3)"; T-ehard "F6: a signature names the producer and counts for one consumer contract". |

#### 2.2.1 What an attestor signs

An attestation is an EIP-712 signature over this struct:

```
Attestation(bytes32 appId,bytes32 subject,bytes32 schemaId,bytes32 povHash,bytes32 factHash,bytes32 role,address consumer,uint64 issuedAt,uint64 expiresAt)
```

in this domain:

| Domain field | Value |
|---|---|
| `name` | `"EDMA PoV"` |
| `version` | `"1"` |
| `chainId` | the chain the gate runs on (741 on the devnet; 7410 and 7411 on the public networks) |
| `verifyingContract` | the address of `PoVGate` |

The first five fields are the claim. `role` is the role the attestor signs as. **`consumer` is the contract that will call `PoVGate.verify` with the attestation** (`TradeSettlement` for a milestone, `EnergyApplication` for an energy claim). `issuedAt` and `expiresAt` are Unix seconds.

The submitter passes, per attestation, `(attestor, role, issuedAt, expiresAt, signature)`. The consumer is not passed: the gate uses `msg.sender`. Changing any passed value, or any claim field, makes the signature recover to a different address and the claim fails with `E_SIG_INVALID`. The same happens when the attestation is submitted through any consumer other than the one it was signed for, and for a signature made for another chain or another gate address, so attestations made on the devnet are worthless on the testnet. There is no wildcard consumer. `PoVGate.attestationDigest(claim, role, consumer, issuedAt, expiresAt)` returns the digest to sign.

Two things follow for whoever produces attestations. The signer must know the address of the consumer contract. And `issuedAt` must not be earlier than the block time at which the attestor's active period started (§2.2.7, check 3g2): an attestation dated before the key's admission, or for a shared fact type before the network approved the key, fails.

(T-gate "signature binding (every signed field)", "attestationDigest matches ethers TypedDataEncoder.hash"; T-creview "F-3 an attestation is bound to one consumer".)

#### 2.2.2 Order of checks

`PoVGate.verify(claim, attestations)`. Three caller errors revert before any check, in this order: the gate is paused (`GatePaused`); the caller is not a consumer of `claim.appId` or the application is inactive (`NotConsumer`); more than 16 attestations (`TooManyAttestations`). After that the first failing check decides the verdict, and nothing reverts.

| # | Check | Outcome on failure | Reason code | Fail counted against the attestor |
|---|---|---|---|---|
| 1 | The schema exists in this application and is active | FAIL_INCOMPLETE | `E_SCHEMA_NOT_FOUND` | — |
| 1b | If the schema uses a shared fact type (`globalFact`): the application is allowed for that fact type now, and the fact type is still registered (`isFactTypeAllowed`) | FAIL_INCOMPLETE | `E_FACT_TYPE_NOT_ALLOWED` | — |
| 2 | Number of attestations ≥ `schema.minAttestations` | FAIL_INCOMPLETE | `E_INSUFFICIENT_ATTESTATIONS` | — |
| 3 | For each attestation, in array order: | | | |
| 3a | the signature, over the digest that names the caller as consumer, recovers to `attestor` (a malformed signature, or one made for another consumer, fails here) | FAIL_SIG | `E_SIG_INVALID` | no |
| 3b | the attestor is admitted in this application | FAIL_SIG | `E_ATTESTOR_UNKNOWN` | no |
| 3b2 | if the schema uses a shared fact type: the network admin approved the attestor for that fact type (`isFactTypeAttestor`) | FAIL_SIG | `E_ATTESTOR_NOT_NETWORK_APPROVED` | no |
| 3c | the attestor is ACTIVE here and not suspended network-wide | FAIL_REVOKED | `E_ATTESTOR_NOT_ACTIVE` | yes |
| 3d | the attestor holds `role` in this application | FAIL_SIG | `E_ROLE_NOT_ASSIGNED` | yes |
| 3e | `issuedAt ≤ block.timestamp` | FAIL_STALE | `E_NOT_YET_VALID` | yes |
| 3f | `block.timestamp ≤ expiresAt` | FAIL_STALE | `E_EXPIRED_ATTESTATION` | yes |
| 3g | `block.timestamp ≤ issuedAt + schema.maxAgeSeconds` | FAIL_STALE | `E_STALE_ATTESTATION` | yes |
| 3g2 | `issuedAt ≥` the start of the attestor's current active period: `activeSince(appId, attestor)`, and under a shared fact type the later of that and `approvedSince(factType, attestor)` | FAIL_STALE | `E_SIGNED_WHILE_INACTIVE` | yes |
| 3h | the same attestor has not appeared earlier in this claim | FAIL_CONFLICT | `E_DUPLICATE_ATTESTOR` | no |
| 3i | the same organisation has not appeared earlier in this claim | FAIL_CONFLICT | `E_SAME_ORG_DUPLICATE` | no |
| 4 | Every required role is covered by an attestation | FAIL_INCOMPLETE | `E_QUORUM_MISSING` | — |
| 5 | `(appId, subject)` has no VALID record | FAIL_DUPLICATE | `E_SUBJECT_ALREADY_VERIFIED` | — |
| 6 | The uniqueness key is free in the One-Claim ledger | FAIL_DUPLICATE | `E_FACT_ALREADY_CLAIMED` | — |

These seventeen reason codes are all the gate has. Checks 3a to 3i are applied to one attestation completely before the next is looked at.

Check 1b is a verdict, not a revert, and comes before any attestation is looked at, so it raises no fail counter (T-gate "1b. it is a verdict, not a revert, and it precedes every attestation check"). Checks 3b and 3b2 count no failure either: they are about whom the application admitted and whom the network approved, not about the attestor.

On PASS the gate claims the key in the ledger, stores the record with its attestors and roles, raises each attestor's `passCount` (one registry call, `recordPasses`), emits `ClaimPassed` and returns `(PASS, recordId, uniquenessKey, "PASS")`.

On FAIL it emits `ClaimFailed` and returns the outcome and reason, with a zero `recordId`.

**Fail counters: once per attestation.** An attestor's `failCount` is raised only when its own attestation failed one of the checks 3c to 3g2, where its signature was valid and the key is admitted (and, for a shared fact, approved), so the failure is attributable to it. It is raised at most once per attestation: the gate stores the digest of every attestation whose failure it has counted, and a digest is one signed statement (claim, role, consumer, window). Submitting the same failing attestation again, by anyone and any number of times, counts nothing; so does the same attestation failing later for another reason. Two different attestations of one attestor count one each, and the same statement signed for two consumers is two attestations. That stored digest and the counter are the only state a failed verification leaves. (T-creview "O-1 fail counters cannot be inflated by replay", four tests.)

The outcome FAIL_PENDING_FUNDS exists in `PoVTypes.Outcome` for applications; the gate never returns it. Applications add verdicts of their own without calling the gate: `TradeSettlement` (`E_ORDER_NOT_FUNDED`, `E_MILESTONE_FROZEN`; §7.3) and `EnergyApplication` (`E_WINDOW_ALREADY_MINTED`; §8.2).

(T-gate tests each row it had in draft 0.5, the boundaries of 3e to 3g, and the precedence; T-creview tests 3b2 and 3g2 and their place in the order: "order of checks: unknown key (3b) before approval (3b2) before suspension (3c)", "order of checks: role (3d) and the time window (3e–3g) come before the active period (3g2)".)

#### 2.2.3 Uniqueness key

```
uniquenessKey = keccak256(abi.encode(scope, schema.factType, schema.purpose, claim.factHash))
scope = bytes32(0)   if schema.globalFact
scope = claim.appId  otherwise
```

Consequences, each tested in T-gate "one claim" and T-security §6:

- The same fact under the same purpose can back one record. A second claim fails with `E_FACT_ALREADY_CLAIMED`, under any subject.
- The same fact under a schema with a different purpose yields a different key. One bill of lading can back ON_BOARD, CUSTOMS and ARRIVAL_QA once each. [DECIDED, D-4] The same holds for a registry serial under the two energy purposes; there the certificate contract adds the rule the gate does not have (§8, B-5).
- With a global fact type the key is shared by every application allowed for that type (P-20), under purposes the network registered and with attestors the network approved (P-25). With a local fact type two applications can each use the same fact once. [DECIDED, D-24]
- A local and a global schema over the same fact type do not collide.

`PoVGate.uniquenessKeyFor(appId, schemaId, factHash)` returns the key. The submitter cannot choose it.

#### 2.2.4 The record

`PoVTypes.Record`, written once on PASS. It has eleven fields:

| Field | Content |
|---|---|
| `recordId` | `keccak256(abi.encode(block.chainid, gate address, appId, subject, n))`, where `n` is the gate's record counter after increment |
| `appId`, `subject`, `schemaId`, `povHash`, `factHash` | copied from the claim |
| `uniquenessKey` | as in §2.2.3 |
| `attestorsHash` | `keccak256(abi.encode(address[] attestors, bytes32[] roles))`: who signed, and in which role, in submission order |
| `consumer` | the contract that called `verify` |
| `verifiedAt` | block timestamp |
| `status` | VALID, later possibly REVOKED |

The attestors and the roles they signed as are stored once, as (attestor, role) pairs, and never change. `getRecordAttestors(recordId)` returns them as two arrays; `attestorsHash` is not stored but computed from those pairs on every read, and `PoVGate.attestorsHashOf(attestors, roles)` computes the same hash for any two arrays.

`PoVGate.recordHash(recordId)` is a commitment to a record, meant for carrying it to other networks (X-5):

```
keccak256(abi.encode(RECORD_TYPEHASH, RECORD_VERSION, block.chainid, gate address, recordId, appId, subject,
                     schemaId, povHash, factHash, uniquenessKey, attestorsHash, consumer, verifiedAt))

RECORD_TYPEHASH = keccak256("PoVRecord(uint8 version,uint256 chainId,address gate,bytes32 recordId,bytes32 appId,bytes32 subject,bytes32 schemaId,bytes32 povHash,bytes32 factHash,bytes32 uniquenessKey,bytes32 attestorsHash,address consumer,uint64 verifiedAt)")

RECORD_VERSION = 1
```

The hash names the chain and the gate the record was issued on, so the same content on another chain or gate hashes differently. Through `attestorsHash` it commits to who attested and in which role. Status is left out on purpose, so the hash does not change on revocation. (T-gate "recordHash matches an ethers-side recomputation and reverts for unknown records", "recordHash commits to who attested and in which role", "attestorsHashOf is keccak256(abi.encode(attestors, roles)) and matches every stored record".)

#### 2.2.5 What revocation does and does not do

`PoVGate.revoke(recordId, reason)`, callable by the owner of the record's application or by the network admin, on a VALID record, whether or not the gate is paused.

It does:

- set the record's status to REVOKED, so `isValid(recordId)` returns false;
- raise `reversalCount` of every attestor of the record;
- emit `RecordRevoked(recordId, appId, subject, reason, by)`;
- allow the subject to receive a new record later, from a claim with a different fact.

It does not:

- free the uniqueness key. A revoked fact can never be claimed again (decided, D-23);
- change `recordHash` or the stored attestors;
- notify or reverse anything in an application. `TradeSettlement` keeps the milestone SETTLED and the USDvf stays released (A-9, A-10). `EnergyLedger` keeps the ETT, and `EnergyCertificate` keeps the certificate and its serial (T-meter "revoking the PoV record does not make the window mintable again"; T-cert "a revoked GRO record does not free the serial", "a revoked binding record does not free the serial or the certificate");
- suspend an attestor;
- reach another network by itself. Somebody has to export the new status (X-2).

A revoked record cannot be revoked again or reinstated. (T-gate "revocation"; T-security §6.)

#### 2.2.6 Emergency stop and the guardian

`PoVGate.pause()` can be called by the address in `PoVRegistry.guardian()` or by the network admin. `PoVGate.unpause()` can be called only by the network admin. The network admin sets, replaces or removes the guardian with `PoVRegistry.setGuardian` (zero removes it). The right to pause follows the registry: a replaced guardian loses it at once.

While the gate is paused:

- `verify` reverts with `GatePaused` for every application, EDMA's and third parties' alike. No record is created anywhere. Because it is a revert, an application's call reverts with it: `TradeSettlement.settle` and the three verifying entry points of `EnergyApplication` revert and leave nothing behind. The exceptions are verdicts an application gives without asking the gate: `settle` on an unfunded order or a frozen milestone (§7.3) and the exact duplicate of a minted meter window (§8.2) are answered as usual (as documented in `ITradeSettlement.settle`; T-ehard "while the PoV gate is paused").
- `revoke` works, so a wrong record can still be withdrawn.
- Every view works.

The guardian has no other power: it cannot unpause, revoke, register or change anything. (T-gate "emergency stop"; T-trade "gate paused: settle reverts with GatePaused and leaves nothing behind; unwinding still works"; T-ehard "while the PoV gate is paused".)

#### 2.2.7 Shared fact types, active periods: what the network decides

Decided on 1 Dec 2026 after the internal review (§14, §17). A shared fact type is the one place where one application's choices reach other applications: its uniqueness key is common to all of them. For such a type the network admin, not the application, decides four things:

| What | Function (network admin only) | Read with | Effect |
|---|---|---|---|
| The fact type exists | `registerFactType(factType, registered)` | `isFactTypeRegistered` | Without it no global schema can be created on the type, and existing ones stop verifying (check 1b). |
| Which applications may use it | `setFactTypeApplication(factType, appId, allowed)` | `isFactTypeAllowed` | Checked when a global schema is created and again at every verification (check 1b). |
| Which purposes exist for it | `registerFactPurpose(factType, purpose)` | `isFactPurposeRegistered` | A global schema can be created only on a registered (fact type, purpose) pair; otherwise `SchemaPurposeNotRegistered`. Registration is permanent: there is no function to remove a purpose. Registering twice changes nothing and emits again. |
| Which attestor keys may attest it | `setFactTypeAttestor(factType, attestor, approved)` | `isFactTypeAttestor` | Under a global schema every attestation's signer must be approved for the schema's fact type (check 3b2). The approval is per fact type, not per application; it is read at every verification and can be withdrawn. It has a period: every change from not approved to approved records the moment (`approvedSince`), and nothing the key dated earlier counts under a global schema of the type. Records already made stay. |

The application still admits each key and gives it its organisation and roles (`admitAttestor`); the network's approval is additional. An application owner cannot approve its own keys, and one unapproved key among approved ones fails the claim.

**For an application's own (local) facts none of this applies.** A local schema (`globalFact = false`) takes any non-zero fact type and purpose the application chooses, and the application's own attestors satisfy it without any approval by the network. The network's floor still holds for them: an organisation id, public figures, and network-wide suspension (P-18).

Why purposes are registered: the shared key is (fact type, purpose, fact hash). If applications could spell purposes freely, a second application could use the same fact again under a purpose of its own spelling. A purpose the network registers is a different use of the fact, by design (one bill of lading for ON_BOARD, CUSTOMS and ARRIVAL_QA).

**Active period.** `activeSince(appId, attestor)` is the later of (a) the attestor's admission in the application and (b) the last time a network-wide suspension of the key was lifted (`networkSuspensionLiftedAt`). It is zero for a key that is not admitted. For a claim under a global schema the gate uses the later of that and `approvedSince(factType, attestor)`, the moment the network last approved the key for the schema's fact type. The gate refuses an attestation whose `issuedAt` is earlier (check 3g2); an attestation issued exactly at the start counts.

**No reinstatement inside an application** (second review, L-1). `setAttestorStatus` moves a key from ACTIVE to SUSPENDED or REVOKED and from SUSPENDED to REVOKED, never back: ACTIVE on a SUSPENDED key reverts `ReinstatementNotAllowed`. The reason is that `issuedAt` is written by the signer. A key that signs while suspended and post-dates the signature would be honoured after a reinstatement, and the gate could not tell. An organisation that is cleared comes back with a new key, admitted with `admitAttestor`; the new key's period starts at its admission. So (a) above never moves for a key.

**The network-wide suspension can be lifted, and that leaves a residual** (accepted, documented in `IPoVRegistry.setNetworkSuspended`). Lifting records the moment, and every attestation of the key dated before it is refused in every application. A signature the key made *during* the suspension with an `issuedAt` set after the lift is honoured once the chain reaches that `issuedAt` (before that the gate answers `E_NOT_YET_VALID`), for as long as the schema's `maxAgeSeconds` and the attestation's `expiresAt` allow. The same residual exists for the approval of a key for a shared fact type: a signature made while the approval was withdrawn and post-dated beyond its restoration is honoured (`IPoVRegistry.setFactTypeAttestor`).

**Operating rule that follows.** Lift a network-wide suspension, or restore a withdrawn approval, only when the measure was a precaution or administrative. **When the key itself may be compromised, do not lift and do not restore: leave the network suspension in place, have every application revoke the key (REVOKED is final) and admit and approve a new key of the organisation.** The contracts cannot enforce this rule; it is the network admin's. (T-r2-pov "L-1, network level (accepted and documented residual): lifting a NETWORK-wide suspension refuses everything dated before the lift, honours a signature post-dated beyond it — and the documented remedy (revoke instead of lifting) closes that too", "L-2: the network's approval of a key for a shared fact type has an active period — …", "L-2: a key approved for a shared fact type only AFTER it signed is refused for what it signed before (first approval, another application)".)

**What a deployment must therefore do**, as network admin, for each shared fact type it uses: register the fact type; allow each application for it; register every purpose before any schema that uses it is created; approve every attestor key. Attestations must then be signed with the consumer's address and with `issuedAt` not earlier than the attestor's admission and, for a shared fact type, not earlier than its approval by the network.

(T-registry "shared fact types: purposes and attestors (network admin)"; T-creview "F-1 …", "F-2 …", "F-4 …"; T-security "14." to "16."; T-r2-pov.)

### 2.3 Using PoV from a contract on EDMA L2

| # | Requirement | Source | Today |
|---|---|---|---|
| L-1 | Any contract on EDMA L2 can submit a claim for its own subjects and receive the verdict in the same call. | DECIDED | ✅ for a contract that an application owner registered as consumer (P-21). T-gate uses a consumer that is not one of EDMA's applications. |
| L-2 | Any contract can read a PoV record and its status. | DECIDED | ✅ `getRecord`, `isValid`, `recordOf`, `getRecordAttestors`, `recordHash` are unrestricted views and work while the gate is paused. T-gate "views", "emergency stop". |
| L-3 | Third parties can deploy contracts on EDMA L2. | DECIDED (follows from L-1) | ✅ The chain is open. This supersedes "token creation is PoV-gated" as a *chain* rule: it is a property of applications that choose to use PoV. Decided (D-15): deployment is open to anyone, as on any OP Stack chain; the restriction lives in the PoV core, where applications are approved. |
| L-4 | An application registers itself, then defines its schemas and admits its attestors (P-15). Applications are approved by EDMA (the network admin); the open-registration switch stays available for later (D-25). | DECIDED (D-18, D-25) | ✅ `registerApplication`. Only the network admin can register while registration is closed, which is the default; `setOpenRegistration(true)` would let anyone. T-registry "registerApplication". |
| L-5 | Third-party use of PoV carries no protocol fee in this phase. | DECIDED (D-19) | As decided: the gate has no fee logic and charges nothing. |

### 2.4 Using PoV from another network

Decided 1 Dec 2026 (D-20): the first export path is a native OP Stack message to Ethereum. It is built and tested against a model of the messenger on one Hardhat chain. **On two local chains — the devnet (OP Stack contracts of October 2024) and the rehearsal chain of the testnet launch (op-contracts v9.0.0) — records, attestor lists of up to 16 entries and revocations have been carried from L2 to the mirror on L1 through the real messenger and portal, on the rehearsal chain the revocation by the keeper (§2.4.6, §2.4.7). Both chains had withdrawal clocks of seconds and public or throw-away keys. Nothing has run on a public network. There, with the OP Stack release the rehearsal used and its standard values, each message takes 7 days (§2.4.6).**

#### 2.4.1 Components

| Contract | Chain | Role |
|---|---|---|
| `PoVExporter(gate, l2Messenger)` | EDMA L2 | Reads a record from the gate and sends it to the mirror through the rollup's `L2CrossDomainMessenger` (predeploy `0x4200000000000000000000000000000000000007`). Anyone may call it and pays the L2 gas. It cannot send anything the gate does not hold. Its only privileged action is `setMirror`, once, by the network admin of the gate's registry as it is at the time of the call (second review, I-3: no longer the deployer, whose key would otherwise keep that power for ever if the mirror was not set at deployment); after that nobody has any power over it. Nothing on L2 can check the address given: a wrong one cannot be corrected, only replaced by a new exporter and mirror. T-r2-deploy "I-3: …". |
| `PoVMirror(l1Messenger, exporter, l2ChainId, l2Gate)` | Ethereum L1 | Holds a copy of every exported record with its latest known status. No owner, no admin, not upgradeable. Accepts a call only from the `L1CrossDomainMessenger` while it relays a message whose L2 sender is the exporter. |
| `PoVGatedEscrowExample` | Ethereum L1 | An example of an L1 consumer: an escrow that releases when the mirror reports a VALID record for a given application, subject and schema, and that record is the one the mirror holds for the subject (`recordOf`; otherwise `EscrowRecordNotCurrent`). A record releases once per escrow, and only after `releaseDelay` seconds on L1 (constructor argument; zero disables the wait). Its events and errors carry an `Escrow` prefix. Marked "example only, not for production" in its source. |
| `MockCrossDomainMessenger` | tests | A model of the OP Stack messenger and of the portal in front of it, with the real gas constants and `baseGas` formula, the failed-message replay rules and a pause flag. It does not model proving a withdrawal, the finality delay, ETH value, message hashing or the gas-estimation address. |
| `script/relay/relay.js` | off-chain | The relayer: proves and finalises an export on L1 (§2.4.6). |
| `script/keeper/keeper.js` | off-chain | The keeper: finds revocations of exported records, sends their status from L2 and drives each message through L1 with the relayer's functions (§2.4.7). |

A mirror is bound to one L2 chain id and one gate address for ever. A new gate, or a new chain id (devnet 741, testnet 7410, mainnet 7411), needs a new exporter and a new mirror.

#### 2.4.2 Messages

| Exporter function | Message to the mirror | `minGasLimit` floor | Notes |
|---|---|---|---|
| `exportRecord(recordId, minGasLimit)` | `receiveRecord(record, version, recordHash, nonce)` | `MIN_RECORD_GAS_LIMIT` = 2,200,000 | The whole `PoVTypes.Record` with its current status, the gate's `RECORD_VERSION`, the gate's `recordHash`, and a per-record nonce. VALID and REVOKED records are both exportable. Can be repeated. |
| `exportStatus(recordId, minGasLimit)` | `receiveStatus(recordId, status, nonce)` | `MIN_STATUS_GAS_LIMIT` = 250,000 | Only the current status: the cheap way to carry a revocation. Anyone may call it, for any record that was exported, any number of times; the status need not have changed. Reverts `RecordNotExported` unless `exportRecord` was called for the record before. |
| `exportAttestors(recordId, minGasLimit)` | `receiveAttestors(recordId, attestors, roles)` | `ATTESTORS_BASE_GAS_LIMIT` + `ATTESTOR_GAS_LIMIT` × n = 200,000 + 335,000 × n for a record with n attestors (`minAttestorsGasLimit(recordId)`); `MIN_ATTESTORS_GAS_LIMIT` = 5,560,000, the floor of 16 | Optional: the list itself. Carries no status and no nonce. Reverts `RecordNotExported` unless `exportRecord` was called before. |

All three reject a `minGasLimit` above `MAX_GAS_LIMIT` = 10,000,000 (`GasLimitTooHigh`; was 2,000,000; at 10 M the finalize transaction needs ≈ 10.9 M, below EIP-7825's 2^24 per-transaction cap) or below the floor (`GasLimitTooLow`). The floors exist because a message relayed with too little gas fails on L1; the ceiling because a withdrawal whose gas limit exceeds what one L1 transaction can carry could never be finalised.

**How the floors are sized (D-27).** Since Ethereum's Amsterdam fork (EIP-8037) a storage slot written for the first time costs about 88,000 gas more on L1 (measured 87,950–88,670 per fresh slot across the six relayed message types), and the mirror's handlers write almost only fresh slots. The floors are therefore sized from the L1 target's gas measured on a local post-Amsterdam L1 (geth v1.17.10 + Lighthouse v8.3.3 with Gloas from epoch 1, op-contracts v9.0.0, the real messenger behind its proxy; `testnet/README.md` §8.1, 2 Dec 2026) with the rule **floor ≥ 1.5 × the Amsterdam worst case**, rounded up: `receiveRecord`, first record of a subject (13 fresh slots), 1,443,929 → 2,200,000 (1.52 ×); `receiveAttestors`, 1 + 2n fresh slots, linear in n: 342,348 for one attestor and 3,659,803 for 16 → 200,000 + 335,000 × n (1.52–1.56 ×, the gate bounds n at 16); `receiveStatus`, worst when the status arrives before its record (one fresh slot): first bounded at 133,004 (the local figure 29,304 + one fresh slot + 15,000 for dearer cold accesses) → 250,000, then measured at 117,146 (2.13 ×; the rule alone would give 200,000; 250,000 is kept because it is the value proven at the floor and costs nothing on L2; a revocation of a mirrored record measured 38,396). The tests (T-export "gas") hold the measured figures, check the rule for every list length, and check on the local, pre-Amsterdam EVM that each handler still costs what it cost when the Amsterdam figure was taken (within 2 %): a handler that gets dearer fails there and calls for a new measurement. Pre-Amsterdam history: the floors were 450,000 / 100,000 / 1,200,000 under the rule floor ≥ 1.3 × (local worst case + 5,000); `receiveRecord` used 300,547 on the devnet and 300,569 on the rehearsal chain, 66.8 % of its floor then. **Cost of a larger floor:** none on L2 — the L2 messenger only folds `minGasLimit` into the withdrawal's gas limit and the `L2ToL1MessagePasser` stores one hash whatever the value, so the L2 gas of an export does not change (OP Stack `CrossDomainMessenger.baseGas`, `L2CrossDomainMessenger._sendMessage`, `L2ToL1MessagePasser.initiateWithdrawal`, as read); on L1 the finalizing transaction must carry a gas limit of at least ≈ floor × (64/63)² + 0.3 M (≈ 5.9 M for 16 attestors), which only the finalizer's balance check feels. The second and third reviews changed only the mirror's views: `git diff b2d58d7 -- src/export/PoVMirror.sol` adds `storedStatusOf`, `isSuperseded` and the internal view that computes the reported status, and leaves `receiveRecord`, `receiveStatus` and `receiveAttestors` as they were.

The nonce grows by one with each `exportRecord` or `exportStatus` of a record (first message: 1). It lets the mirror ignore a status older than the one it holds.

**Finding unsent revocations.** `PoVExporter.isStatusStale(recordId)` is true when the record was exported and the status carried by the latest message sent for it differs from the gate's current status: the record was revoked on L2 after its last export and nobody has sent the revocation. It is false for a record that was never exported and for an unknown id. It compares with what was sent from L2; whether the message has been relayed on L1 is a different question, answered by comparing `PoVMirror.lastNonce(recordId)` on L1 with `exportCount(recordId)` on L2. (T-xreview "isStatusStale is true exactly while the gate's status differs from the last status sent", "a full exportRecord clears it too; a record first exported after its revocation is never stale".)

#### 2.4.3 What the mirror does with a message

- **Authentication.** `msg.sender` must be the L1 messenger and `xDomainMessageSender()` must be the exporter; otherwise `NotMessenger` or `NotExporter`.
- **Format.** `version` must equal the mirror's `RECORD_VERSION` (1), else `UnsupportedRecordVersion`.
- **Integrity.** The mirror recomputes the record hash from the fields with its own `L2_CHAIN_ID` and `L2_GATE` and reverts `RecordHashMismatch` if it differs from the hash sent. It does not re-verify attestor signatures.
- **Fields are written once.** A later message for the same record id with other fields reverts `RecordFieldsMismatch`.
- **Status.** VALID is applied only if the nonce is greater than every nonce seen for the record. REVOKED is applied whenever it arrives and is never undone. A status that arrives before the record's fields is remembered and applies when they arrive; until then the record reads as unknown.
- **Superseded records read REVOKED** (second review, L-6). On L2 a subject gets a new record only after the previous one was revoked. So when the mirror holds, for one (application, subject), a record with a higher `verifiedAt` than record R, it can itself prove that R was revoked on L2, whether or not R's revocation message ever arrived. `statusOf`, `isValid` and `getRecord` then report R as REVOKED, and `isSuperseded(R)` is true. Nothing is written and no event is emitted: the status as the delivered messages left it stays readable with `storedStatusOf`. An indexer that follows `StatusMirrored` alone must apply the same rule on every `RecordMirrored` of the subject, and **anything that compares the mirror with the gate to decide whether a revocation was delivered must read `storedStatusOf`**. Two records of one subject verified in the same L2 block have the same `verifiedAt` and do not supersede each other; the next rule covers them. (T-r2-mirror, three tests.)
- **Ambiguous records fail closed** (third review, finding 03). As `IPoVMirror` states it: if the mirror holds, among the subject's records with the highest `verifiedAt` (the "top group"), **more than one whose stored status is VALID**, then on L2 all but at most one of them were revoked and the mirror cannot tell which; `statusOf`, `isValid` and `getRecord` report **every** stored-VALID member of the top group as REVOKED for as long as that holds. `isSuperseded` stays false for them and `storedStatusOf` still says VALID. When the missing revocations arrive and exactly one stored-VALID member is left, that one reads VALID again. **This is the only case in which a record the mirror reported REVOKED can later read VALID**; it never happens to a record whose revocation was delivered or that is superseded. While the group is ambiguous the record that is in fact VALID on L2 reads REVOKED too: the mirror trades availability for safety until the keeper (or anyone) delivers the missing revocation. An indexer that follows `StatusMirrored` alone must apply this rule as well. Only views changed; nothing is written and no event is emitted. (T-r3-mirror "03: the PoC's attack fails — with A's revocation not yet delivered, neither A nor B reads VALID, and the escrow refuses A (and B)", "03: when A's revocation arrives the survivor B reads VALID again, recordOf names B (the gate's record), and the escrow pays on B only — the same in every order of the three messages".)
- **One claim on L1.** A uniqueness key is held by one record; a second record with the same key is refused (`UniquenessKeyConflict`).
- **Attestors.** The list is accepted only after the record's fields arrived (`RecordNotMirrored` otherwise; the message can be replayed later), only with 1 to 16 entries, and only if it hashes to the record's `attestorsHash`. It is stored once.
- **Order does not matter.** Messages may be relayed in any order, more than once, or never. Everything the views return depends only on which messages were delivered; the one exception is `receivedAt`, the L1 time of the first delivery.

**The `recordOf(appId, subject)` rule.** On L2 a subject has at most one VALID record at a time and gets a new one only after the previous one was revoked; the gate's `recordOf` names the one created last. The mirror does not see creation order, only `verifiedAt`, an L2 block time that is equal for records of one block. Its rule:

1. take the mirrored records of the subject with the highest `verifiedAt`. A record verified later proves that every earlier one was revoked on L2, even if that revocation has not reached L1, so an earlier record is never returned;
2. if exactly one of them is VALID on the mirror, return it;
3. otherwise (all REVOKED; or several VALID, which means a revocation has not arrived yet) return the one with the numerically lowest record id. In the "several VALID" case the record returned reads REVOKED through `statusOf` / `isValid` (the fail-closed rule above) until the missing revocations arrive; then rule 2 applies and the survivor is returned and reads VALID.

Once the gate's current record of the subject is mirrored and every revocation of the subject's records has been delivered, this returns what the gate's `recordOf` returns, **with one documented exception, accepted as a known limit** (owner decision, 1 Dec 2026): if the subject's last record is REVOKED and an earlier record of the same subject was verified in the same L2 block (verify, revoke, verify again and revoke again, all within one block), both are REVOKED with the same `verifiedAt`, and rule 3 returns the lower id, which may be the earlier of the two. The answer is the same for every order of delivery and is a REVOKED record of the right subject either way. Closing the gap would need a creation sequence number in `PoVTypes.Record`, which it does not carry. `recordOf` can name a REVOKED record in any case, and never names a superseded one: a consumer must check the status of what it returns, and a consumer that acts on one subject should require both `isValid(recordId)` and `recordOf(appId, subject) == recordId`. (T-xreview "review F-5: mirror.recordOf is a function of the set of delivered messages", eight tests, among them "KNOWN LIMIT (documented in IPoVMirror.recordOf): …".)

Views for L1 contracts: `getRecord`, `statusOf`, `isValid`, `storedStatusOf`, `isSuperseded`, `isKnown`, `recordHashOf`, `attestorsHashOf`, `getRecordAttestors`, `attestorsKnown`, `recordVersionOf`, `recordOf(appId, subject)`, `claimedBy(uniquenessKey)`, `receivedAt`, `lastNonce`.

#### 2.4.4 Requirements

| # | Requirement | Source | Today |
|---|---|---|---|
| X-1 | A contract on another network can establish that a given PoV record exists on EDMA L2, read its content (subject, schema, evidence hash, attestors, time), and act on it. | DECIDED (D-20) | ⚠️ Built for Ethereum L1: `PoVExporter.exportRecord`, `exportAttestors`; `PoVMirror.getRecord`, `getRecordAttestors`. Tested against the mock messenger (T-export "export of a VALID record, end to end", "authentication on L1", "integrity of what is mirrored", "attestors on L1"; T-escrow; T-xreview). Delivered on the local devnet and on the rehearsal chain (op-contracts v9.0.0) by the relayer, records with up to 16 attestors, and the mirror matched the gate field by field (§2.4.6; T-relay "the mirror matched the L2 gate field by field"). Not exercised on a public network, where it takes 7 days. Other networks: not built. |
| X-2 | The same contract can learn that the record was later revoked. | PROPOSED; part of D-20 ("records and revocations") | ⚠️ `exportStatus`, or a second `exportRecord`; the mirror then reads REVOKED for good. It also reads REVOKED, without any status message, once a later record of the same subject is mirrored (§2.4.3). T-export "revocation", "ordering, duplicates and stickiness"; T-escrow "refuses once the revocation has reached L1 — and only then"; T-xreview "review D-20: finding and sending unsent revocations"; T-r2-mirror; T-keeper "carrying a revocation". It reads REVOKED, fail closed, while two stored-VALID records of the subject share the newest `verifiedAt` (§2.4.3; T-r3-mirror). A keeper that sends and relays revocations exists; it carried one on the devnet in 138 seconds and one on the rehearsal chain (op-contracts v9.0.0) in 92–93 seconds (§2.4.7). Limits: nobody operates the keeper as a service (O-20); on a public network a revocation takes 7 days to arrive (§2.4.6); it cannot arrive while the L1 messenger is paused (§2.4.5). |
| X-3 | One-Claim stays global: records are issued only on EDMA L2, so a fact used for a claim on network A cannot be reused on network B. | follows from P-5 | ⚠️ There is one ledger, on EDMA L2 (P-5). On L1 the mirror exposes `claimedBy(uniquenessKey)` and refuses a second record for a key. T-export "one-claim and subjects on L1". A zero answer on L1 means "not exported yet", not "free". Same limits as X-1. |
| X-4 | Subjects are network-qualified, so a claim can be about something that lives on another network (an escrow on Ethereum, a token on another L2). | PROPOSED | ❌ The claim has no network field. An application can encode a network inside its opaque `subject`; nothing does. |
| X-5 | The record format is fixed and versioned independently of how it is transported. | PROPOSED | ✅ `RECORD_TYPEHASH`, `RECORD_VERSION` = 1 and `recordHash` (§2.2.4) are defined by the gate, not by the exporter; the hash covers the version and the attestors (through `attestorsHash`) and leaves the status out by design. T-gate "recordHash matches an ethers-side recomputation"; T-export "uses the gate's record type hash on L1", "a message in another record format version is rejected, whatever its hash". |

#### 2.4.5 What a contract on Ethereum can rely on, and what it cannot

It can rely on the following, given the trust listed next:

- A record the mirror returns as known was held by the L2 gate with exactly those fields, for the chain id and gate the mirror was deployed for.
- The record names its application, its consumer, its schema and, through `attestorsHash`, its attestors. If the list was exported, the mirror returns it; a list obtained any other way can be checked against `attestorsHashOf(recordId)`.
- A record whose revocation was delivered, or that is superseded by a later record of its subject, was revoked on L2 and will never read VALID again. A record that reads REVOKED only because its subject's newest records are ambiguous (§2.4.3, fail closed) may read VALID again once the missing revocations arrive; `storedStatusOf` and `isSuperseded` tell the cases apart.
- A uniqueness key has at most one record on the mirror.
- The mirror's answers do not depend on the order in which messages were relayed.

It trusts: Ethereum; the rollup's proof system, and whoever can upgrade or pause the rollup's L1 contracts — in the first phase of the public testnet that proof system is a permissioned proposer plus a guardian who must blacklist a wrong proposal in time, not a contested game (§2.4.6); and the rules of the PoV gate on L2 — who the application admitted as attestors (and, for shared fact types, whom the network approved), what the schema requires, who may revoke. It does not have to trust any EDMA key for the export itself: nobody signs the export and anybody can trigger it.

It cannot rely on:

- **Timeliness.** The contracts export nothing by themselves. Somebody must call the exporter on L2, and somebody must then prove and finalise the withdrawal on L1 (two L1 transactions). Between the two lies the rollup's withdrawal delay: **7 days on a public network** with the release and values of the rehearsal (§2.4.6).
- **Knowing about a revocation in time.** A record revoked on L2 keeps reading VALID on L1 until the new status has been exported and that message is finalised: the same 7 days again, counted from the export of the revocation. During that window an L1 contract that pays out on `isValid` will pay out against a record that is already revoked on L2. A consumer can narrow the window with its own waiting period after `receivedAt` (the example escrow's `releaseDelay` shows the pattern) or its own dispute step; §2.4.6 says exactly how much a waiting period buys.
- **Anybody sending the revocation at all.** The contracts do not send it. A keeper does (§2.4.7): a service, needing no role, that watches the gate's `RecordRevoked` and the exporter's events, calls `exportStatus` for every record for which `isStatusStale` is true, and proves and finalises each message on L1. It exists in `script/keeper/` and ran on the devnet and on the rehearsal chain (op-contracts v9.0.0). **Nobody runs it as a service today; who operates it and who pays the L1 gas is the open question (O-20).** Anyone with an interest can run a second one or do the same by hand: the application owner who revoked, or a counterparty who would lose from a stale VALID on L1. (T-xreview "a keeper finds every unsent revocation from the exporter's events and brings L1 up to date"; T-keeper.)
- **Delivery during a pause of the rollup.** `L1CrossDomainMessenger.relayMessage` reverts while the rollup's L1 contracts are paused, and so do proving and finalising on the portal. During a pause no message reaches the mirror, neither new records nor revocations, whoever sends it. The mirror gives no sign of this: a record revoked on L2 during the pause reads VALID until the pause ends and the message is relayed. A relay attempted during the pause reverts and changes nothing; the message is not lost. A consumer that pays out on VALID should also read `paused()` on the address `MESSENGER()` returns and refuse to act while it is true. The pause is controlled by the rollup's guardian, not by the consumer. (T-xreview "LIMIT (documented in IPoVMirror): while the L1 messenger is paused a revocation cannot reach L1, and the mirror keeps saying VALID", "a failed message cannot be replayed during a pause either".)
- **"Not on the mirror" meaning "does not exist" or "free".** The mirror knows only what was exported. `claimedBy` returning zero says nothing about the L2 ledger.
- **The current standing of an attestor.** Suspension and revocation of attestors, and the network's approval of them, are not mirrored; the mirror shows who signed, not whether they are still trusted.
- **`recordOf(appId, subject)` in one corner case.** The tie described in §2.4.3. A consumer that knows the record id should use it.
- **Availability of a VALID record whose subject has a same-block sibling.** While a revocation of a record verified in the same L2 block as the current one is undelivered, the current one reads REVOKED (§2.4.3). A consumer that is refused should check `storedStatusOf` and wait for the revocation, or have it carried.
- **Delivery after a failed relay.** A message whose first execution on L1 fails is not lost, but somebody has to replay it. A successful message can never be relayed again.

The options that were considered for transport differ in what the consumer has to trust; the first row is what was built:

| Mechanism | Reaches | Speed | Consumer trusts |
|---|---|---|---|
| Native rollup message (built): the record is sent through the OP Stack messenger and finalised like a withdrawal | Ethereum directly; others via a second hop | Slow (the withdrawal delay: 7 days with the rehearsed release and standard values) | Ethereum and EDMA's proof system (in phase 1: EDMA's proposer and guardian) |
| Messaging network relays the record | Many networks | Minutes | The messaging network's validators |
| EDMA-signed certificate | Any network | Immediate | An EDMA signing key |
| Attestor signatures re-checked on the destination | Any network | Immediate | The attestors — but **not** One-Claim or revocation, which only EDMA L2 knows |

The last row is why export cannot be signatures alone.

#### 2.4.6 The relayer, what has been exercised, and what a public network changes

`packages/contracts/script/relay/` holds a relayer (`relay.js`, `lib.js`, `run.sh`, and a `README.md` that is the reference for it). It is a Node script with ethers v6 that runs in a container. For each export it reads the L2 receipt, finds a dispute game of the portal's respected game type that covers the withdrawal's L2 block, builds and locally verifies the storage proof, sends `proveWithdrawalTransaction`, waits for the delays, sends the finalize transaction, replays a message the L1 messenger holds as failed, and at the end compares every field of the mirrored record with the gate's. Every stage reads the chain first and does only what is missing, so it can be stopped and started again, and run from a scheduler (`--all-pending --no-wait`). It supports `OptimismPortal2` (dispute games) only, in two generations that it recognises by calling the contracts: the October 2024 contracts of the devnet (`portal.anchorStateRegistry()` reverts; output games with `l2BlockNumber()`) and op-contracts v9.0.0 of the rehearsal (the portal names an `AnchorStateRegistry`; "super-root" games keyed by L2 timestamp, whose block it derives from `rollup.json` and checks against the block's own timestamp, comparing the output root with `rootClaimByChainId`). It never makes a move in a game; it resolves a game whose clock has run out if nobody else has (on v9 the type-5 game is resolved at creation and there is nothing to resolve). `--all-pending` scans three sources on L2: `export` (the exporter's events), `edsd-bridge` (`ERC20BridgeInitiated` of the `L2StandardBridge` for USDvf) and `edm-burn` (`L2EDM.BurnReported`); after relaying bridge messages it checks on L1 that `L1EDMBurnLedger.burnedOnL2` reached the reported total and that `L1EDSD.totalSupply()` ≤ `L2StandardBridge.deposits(EDSD, L1EDSD)`, and its mirror check compares the gate's status with `storedStatusOf`. The pure parts are unit-tested against fixtures captured on the devnet and on the rehearsal chain (T-relay, T-relaygen). `relay.js` exports its stage functions, which the keeper uses (§2.4.7). Its README is the reference (`script/relay/README.md`, as read at about 20:45 EET).

**Exercised on the local devnet, redeployed with the current contracts** (L2 chain 741, L1 chain 900, OP Stack contracts of October 2024, `OptimismPortal2` 3.11.0-beta.5, game type 254 with no clock, delays of 12 s and 6 s; `deployments/devnet/addresses.json`, `demo-log.json` and `relay-output.txt`, written between 17:41 and 17:57 UTC on 1 Dec 2026):

- One run of `devnet/devnet-reset.sh --demo --relay` deployed the current set at L2 block 207 together with the bridge tokens (`L1EDSD`, a stand-in L1 EDM, `L1EDMBurnLedger`, `L2EDM` as the reserve's EDM) and verified the wiring with **285 checks**; the demo passed its **34 checks**; the 16-attestor export passed its 5.
- The relayer then carried **nine messages** to L1, each by its first finalize transaction, in 3 min 26 s: three records, their three attestor lists (1, 2 and 16 entries), one revocation, a withdrawal of 5,000 USDvf to `L1EDSD` and an `L2EDM` burn report of 1,000 EDM. All three mirrored records equalled the gate field by field (including `storedStatusOf`); `L1EDSD.totalSupply()` equalled the L2 bridge's escrow (5,000 USDvf) and the ledger's `burnedOnL2` equalled `L2EDM.totalBurned()` (1,000 EDM).
- Gas inside the L1 targets, against the floors of that time (pre-Amsterdam; D-27 has raised them since): `receiveRecord` 300,547 of 450,000; `receiveStatus` 23,974 of 100,000; `receiveAttestors` 78,366 / 123,589 / 756,721 of 1,200,000; the L1 bridge's `finalizeBridgeERC20` (the `L1EDSD` mint) 94,021 of 200,000; `L1EDMBurnLedger.receiveTotalBurned` 70,241 of 150,000. Whole L1 transactions: prove 215,191 to 272,850; finalize 186,913 (status) to 940,670 (16 attestors), with gas limits far above what they use (the L2 messenger puts the message's gas floor on the withdrawal); resolving the game 123,645 + 90,018.
- An independent read-only check written by the deploy work stream (every demo transaction in the canonical chain with status 1; mirror, `L1EDSD` and ledger against L2) reported all OK, as recorded in that work stream's completion note at 17:57 UTC; its output is not kept in the repository.

**Exercised on the rehearsal chain of the testnet launch, final tree** (`testnet/README.md`, sections 4, 5 and 8.1: L2 chain 7410 on a local stand-in L1, op-contracts v9.0.0 deployed with op-deployer v0.9.0, respected game type 5, withdrawal clocks of 12 s proof maturity and 6 s finality delay). The final run, `bash testnet/scripts/run-all.sh` from nothing on the final tree (20:03–20:28 EET), passed every stage: chain launch, the EDMA deployment with the public-network rails on (12 contracts, 210 wiring checks, a 2-of-3 Safe as admin, separate operator and redeemer, the deployer retiring), the hand-over, and the smoke test — a settled trade order; the energy flow (a device, a 1,250 kWh meter window through PoV → 125 ETT, a CLE, a serial binding); a record with **16 attestors** exported; 100 USDvf to `L1EDSD` and 40 back (`L1EDSD` supply 60 = L2 escrow 60); `L2EDM` as the reserve's EDM with a buyback that **burned 312.5 EDM in supply**; the relayer **as it is now, without a shim**, on every export and the USDvf withdrawal, each relayed by its first finalize, mirror equal to gate field by field; and the keeper delivering the 16-attestor record's **revocation** (`storedStatusOf` REVOKED on L1 92–93 s after the L2 revocation) and the **burn report** (`burnedOnL2` = 312.5 EDM). A development run and a run in fork mode (an anvil fork of Sepolia through a public endpoint) passed the same smoke test; the gas inside the L1 targets was identical in all three.

L1 gas of every relayed message type on op-contracts v9.0.0 on a pre-Amsterdam L1, against the floors of that time (`testnet/README.md` §8.1; target gas from call traces of the finalize transactions; prove transactions vary by up to ±30,000 gas between runs):

| Relayed by | Message | Target gas | Floor | Used | Prove tx | Finalize tx | Finalize gas limit sent |
|---|---|---:|---:|---:|---:|---:|---:|
| relayer | `PoVMirror.receiveRecord` | 300,569 | 450,000 | 66.8 % | 305,991 | 529,223 | 1,439,147 |
| relayer | `receiveAttestors`, 1 attestor | 78,388 | 1,200,000 | 6.5 % | 273,190 | 302,111 | 2,412,082 |
| relayer | `receiveAttestors`, 16 attestors | 756,743 | 1,200,000 | 63.1 % | 289,093 | 999,303 | 2,451,718 |
| relayer | `L1StandardBridge.finalizeBridgeERC20` (100 USDvf → `L1EDSD`) | 98,462 | 200,000 | 49.2 % | 301,456 | 321,909 | 1,101,263 |
| keeper | `receiveStatus` (REVOKED) | 23,996 | 100,000 | 24.0 % | 272,209 | 245,803 | 966,021 |
| keeper | `L1EDMBurnLedger.receiveTotalBurned` | 70,285 | 150,000 | 46.9 % | 299,967 | 291,134 | 1,029,272 |

**Every floor held on op-contracts v9.0.0 with margin on that L1**; the tightest was `receiveRecord`. Final run, L1 totals: relayer 4,102,989 gas for 10 transactions, keeper 1,110,206 for 4. **On a post-Amsterdam L1** (the Gloas rehearsal of 2 Dec 2026) the same targets used `receiveRecord` 1,443,929, `receiveAttestors` 342,348 / 3,659,803 (1 / 16), the L1 bridge's finalize 275,802, `receiveStatus` 38,396 and the ledger 247,525: four of the six above their old floors (they were relayed anyway, because relayer and keeper estimate the gas, but a finalizer giving only the floor would have failed them). D-27 raised the floors. **Proven at the floor** (rehearsal on the same kind of post-Amsterdam L1 with the new contracts, 2 Dec 2026, `testnet/README.md` §8.1): with relayer and keeper finalizing every withdrawal with the least gas limit the portal accepts (`--finalize-gas floor`), eight messages — two records, attestor lists of 1 and 16, a USDvf withdrawal, a status before its record, a revocation and the first burn report — all succeeded on L1; the messenger got 36,339 gas above the withdrawal's gas limit each time, the targets about the floor + 262,000–276,000 (the messenger's unspent constant overhead), and used 15–66 % of their floors.

**Why the clocks were short.** Every L2→L1 leg on both chains ran with withdrawal delays of seconds (devnet 12 s / 6 s by its own configuration; rehearsal 12 s / 6 s passed to `bootstrap implementations` on purpose). With the standard values of the rehearsed release no L2→L1 leg could finish within a run: each takes 7 days (below). The short clocks show that the paths work end to end; they say nothing about operating with the real delay.

**Not exercised on any live chain:** the replay of a failed message on op-contracts v9 (on the devnet only a paused `L1EDSD` mint was replayed, by the bridge proof of draft 0.7); finalizing with a proof submitted by another address; a challenged, lost or blacklisted game; an ETH withdrawal; bridging `L2EDM` back to L1; and anything at all with real withdrawal clocks (`testnet/README.md` §11).

**What a public network changes: 7 days, for every message.** The rehearsal established, by reading the deployed contracts and the release's source, how the game type the testnet launches with behaves (`testnet/README.md` §6.4). With op-contracts v9.0.0 the respected game type is 5 (`SuperPermissionedDisputeGame`), and that game **resolves in the transaction that creates it**: it has no claims, no clock and no moves. Two consequences.

- *Delay.* A withdrawal can be finalised `max(proof maturity delay, dispute-game finality delay)` after the proposal it is proven against. With the standard values of that release (7 days and 3.5 days), set when the rollup's L1 contracts are bootstrapped, that is **7 days from proof to finalisation**, plus the wait for the proposer's next proposal (planned: one an hour). Draft 0.6 quoted an estimate of "at least 4 days"; that assumed a later release (op-contracts v10) which lets a chain shorten the delays and for which no deployment tool was published on 1 Dec 2026. Shorter values are a deliberate choice at bootstrap (migration plan, D5), and with op-deployer v0.9.0 they cannot be changed afterwards without new implementations: D5 must be decided before the testnet bootstrap (O-31). Every `exportRecord`, `exportAttestors`, `exportStatus` and `L2EDM.reportBurned`, and every withdrawal of USDvf or EDM, is such a message.
- *Who stops a wrong proposal.* Nobody contests a game. A proposal can be made only by the proposer key (EDMA's), and a wrong one is stopped only if the rollup's guardian blacklists the game before the finality delay has passed. `op-challenger` has nothing to do with this game type in this release.

**What this means for anyone relying on the L1 mirror**, stated plainly:

1. A record appears on Ethereum no earlier than 7 days after it was exported. The mirror is never a current view of L2.
2. A revocation appears on Ethereum no earlier than 7 days after *its* export. For those 7 days, and for as long before as nobody exported it, a record that is revoked on L2 reads VALID on L1. A perfect keeper removes the second part, not the first.
3. A consumer's own waiting period helps exactly this much: a record exported at time E arrives at about E + 7 days; a revocation made at time R and exported at once arrives at about R + 7 days. A consumer that waits D after `receivedAt` before acting is therefore protected against revocations made on L2 until about E + D, and against none made later. A waiting period does not need to exceed 7 days to be useful, but whatever D is chosen, a revocation made later than D after the export arrives too late.
4. In phase 1 of the testnet the mirror's content is as trustworthy as EDMA's proposer key and the guardian's attention within the finality delay (3.5 days with standard values), not as a fault-proof game. A permissionless game is phase 2 of the migration plan and was not rehearsed.
5. While the rollup's L1 contracts are paused nothing arrives at all (§2.4.5).

An L1 application for which a week-old answer with these properties is not good enough should not act on the mirror alone.

#### 2.4.7 The keeper for revocations

`packages/contracts/script/keeper/` holds the service that draft 0.6 said did not exist (`keeper.js`, `lib.js`, `transport-op.js`, `relay-bridge.js`, `run.sh`, a Compose file, and a `README.md` that is the reference). Each pass it follows the exporter's `RecordExported` and `StatusExported` and the gate's `RecordRevoked` from a persisted checkpoint; for every exported record it asks `isStatusStale` and, if true, calls `exportStatus` once; it then drives the message on L1 through prove, wait, finalize and, if needed, replay, using the relayer's functions; and at intervals it sweeps every record ever exported and compares gate, exporter and the mirror's `storedStatusOf` (not `statusOf`, which also reads REVOKED for a superseded or ambiguous record although no revocation was delivered; such a record still gets its status message carried). Two optional duties concern the bridge tokens: with `EDMA_KEEPER_REPORT_BURNS=1` it calls `L2EDM.reportBurned(150000)` after a `BuybackClosed` (and in every sweep) when `totalBurned` is above `lastReportedBurned`, and carries the report to L1 like a revocation; and, on by default when the addresses are known, it raises alerts when `L1EDSD.totalSupply()` exceeds the L2 bridge's escrow (health failing) or a bridge withdrawal of USDvf or `L2EDM` failed in the L1 messenger (health degraded). (T-keeperbr.)

**What it guarantees** (its README, "What it guarantees, and what it cannot"; T-keeper): given a funded key, reachable RPC endpoints and a running proposer, every revocation of an exported record that is visible on L2 at the configured safety level (default: `safe` blocks) is exported once and carried to the mirror, across restarts, without a privileged key. Restarts at every stage, a lost state file, two keepers at once, L2 reorganisations, budget limits, a paused L1 messenger and a failed replay are covered on Hardhat with a model of the L1 leg.

**It needs no privileged role.** Everything it sends is open to anyone: `PoVExporter.exportStatus`, the portal's prove and finalize, `resolveClaim` and `resolve` of a game, and `relayMessage` for a failed message. Its key holds gas money on the two chains and nothing else; if it leaks, the loss is its balance. (T-keeper "needs no role".)

**What it cannot do:**

- make a revocation effective on L1 faster than the withdrawal path: seconds on the devnet, 7 days on a public network (§2.4.6);
- deliver while the rollup's L1 contracts are paused (it then exports on L2, sends nothing on L1 and reports the pause);
- work without a proposal: with permissioned proofs only EDMA's proposer creates games, and if it is down the message waits;
- defend a proposal, or act on a revocation it cannot see at its safety level.

**Measured on op-contracts v9.0.0** (`testnet/README.md` §5 rows G and J, §8.1; final run): the revocation of the 16-attestor record reached L1 (`storedStatusOf` REVOKED) **92–93 s** after the L2 revocation, with no manual step and the keeper's default safety level `safe`; the L1 cost of one revocation (prove + finalize) was 547,093 gas in the final run (518,012 in the development run, per the table above); the keeper's four L1 transactions of the final run, for the revocation and the burn report, used 1,110,206 gas; no game resolution is needed with the type-5 game. Fork mode: 102 s.

**Measured on the devnet** (the keeper's README, "Live run on the devnet", 1 Dec 2026; one run, on the devnet as deployed at commit `b2d58d7`, that is before the second review's fixes): from `PoVGate.revoke` on L2 to `mirror.isValid == false` on L1 **138 seconds**; **623,582 L1 gas** in four transactions (prove 240,128; resolving the game 123,645 + 72,918, needed only because no challenger runs on the devnet; finalize 186,891), 427,019 without the game resolution; 209,075 L2 gas for `exportStatus`. Of the 138 seconds, 43 went to waiting for L2 blocks to become safe, 46 to waiting for a proposal, and the rest to the devnet's clocks of 12 and 6 seconds, L1 block times and polling.

**Not shown on a live chain:** a restart in the middle of a delivery, two keepers, a replay, a budget refusal, a paused L1 messenger, a reorganisation (all covered on Hardhat with a model of the L1 leg); the keeper's behaviour over days; anything with the standard 7-day clocks.

The keeper's README (as read at about 20:45 EET) still says in its section "Upgrades of the rollup contracts" that the L1 leg uses ABI fragments of the October 2024 contracts and that whether it works on a release with super-root games "is not verified", and its table of delays quotes a game clock of 3.5 days and the v10 "at least 4 days"; the rehearsal above superseded both.

**The open question is no longer whether a keeper exists but who operates it and who pays** (O-20): about 0.55 million L1 gas per revocation on op-contracts v9.0.0 before Amsterdam and about 1.0 million on a post-Amsterdam L1 (0.43 million on the devnet, 0.62 million there when it also resolves the game), for records of every application, with no fee in the contracts to cover it (D-19).

### 2.5 PoV invariants

The network's promises, as properties a test can check. EDMA's five original invariants (§11) are these applied to trade settlement, plus two that belong to the settlement application.

| | Invariant | Today |
|---|---|---|
| **V-1 Authenticity** | A PASS exists only if the attestors required by the schema signed exactly this claim for exactly this consumer, while they were active, and their signatures had not expired. | ✅ T-gate "signature binding", checks 3a to 3g; T-creview F-3, F-4; T-security §1, §4, §5, §13, §16; T-meter "attestations cannot be replayed for anything else". |
| **V-2 One claim** | One uniqueness key, at most one record. | ✅ T-ledger; T-gate "one claim"; T-security §6. |
| **V-3 Binding** | A record can be acted on only for the subject it names, and only once per application. | ✅ T-gate "caller errors", check 5; T-security §1, §2, §7, §8; T-trade "settling twice". |
| **V-4 Permanence** | Every PASS, FAIL and revocation is a public, permanent fact. | ✅ PASS: stored record and `ClaimPassed`. FAIL: `ClaimFailed` event only. Revocation: stored status and `RecordRevoked`. T-gate. A call that reverts (caller error, paused gate) leaves nothing. |
| **V-5 Neutrality** | The verdict is the same whoever submits the claim, and whenever, within the signed validity window. | ✅ T-gate "neutrality", "the order of attestations does not matter"; T-trade "anyone may submit"; T-security §3. The consumer is signed content, so "whoever submits" means whoever calls the consumer; the same attestations give FAIL_SIG through another consumer. Checks 1b and 3b2, the active period and the pause make the verdict depend on chain state set by the network admin or the application owner, not on the submitter. |

---

## 3. Chain-level properties

The rows describe the local devnet unless they say otherwise. Decided 1 Dec 2026: the public testnet settles on Sepolia, with an up-to-date OP Stack and properly configured fault proofs. That testnet does not exist yet; `EDMA_L2_Testnet_Migration_Plan.md` is the plan for it. **Its launch was rehearsed on 1 Dec 2026** (`testnet/README.md`): an OP Stack chain with id 7410 on a local stand-in L1, deployed with op-deployer v0.9.0 (op-contracts v9.0.0), op-reth as execution client, permissioned proofs (game type 5), the EDMA contracts deployed with the public-network rails on and a 2-of-3 Safe as admin, and a smoke test. **Its final run, on the final tree** (20:03–20:28 EET), used the current deploy script with every public-network rail on (separate operator and redeemer, the deployer retiring), `L2EDM` as the reserve's EDM and `L1EDSD` on L1, and passed the whole smoke test: a deposit, a settled order, the energy flow, a 16-attestor export, USDvf to Ethereum and back, a burn in supply, the relayer without a shim, and the keeper delivering a revocation and a burn report (§2.4.6). The rehearsal ran with throw-away keys and clocks of seconds; it shows that the procedure works, not that a public network exists.

| # | Requirement | Source | Today |
|---|---|---|---|
| C-1 | Transaction data is posted to Ethereum L1 (data availability). | HIW §8.1 | ✅ on devnet, to a local L1 (chain 900) |
| C-2 | State roots are proposed to L1; withdrawals finalise after a 7-day challenge window. | HIW §8.1, RM §2.2 | ⚠️ Devnet: roots are proposed with a devnet-only game type (254) whose challenge clock is zero, no challenger, and delays of seconds; a mirrored record there is only as good as the devnet's proposer, whose key is public. Public testnet as rehearsed: withdrawals finalise 7 days after the proof with standard values, but **there is no challenge window in the sense of [HIW]**: the launch game (type 5 of op-contracts v9.0.0) resolves when it is created, and a wrong proposal is stopped only by the guardian blacklisting it within the finality delay (§2.4.6). A permissionless game is phase 2 of the migration plan; not rehearsed. |
| C-3 | ETH and EDM move L1↔L2 through the canonical OP Standard Bridge. | HIW §3.6, PLAN | ⚠️ ETH: a deposit through the `L1StandardBridge` was observed on the rehearsal chain (`testnet/README.md` §5, row A); an ETH withdrawal was not exercised. EDM: the L2 token for the standard bridge is built (`L2EDM`, §9.2) and tested against a line-for-line model of the bridge (T-l2edm "bridging (unchanged standard-bridge behaviour)", "supply invariant (random deposits, withdrawals and burns)"); on the devnet's real `L1StandardBridge` and `L2StandardBridge` a deposit, a burn on L2, a withdrawal and the burn report were carried through with a stand-in L1 token (`script/bridge/README.md` §4). On the redeployed devnet the main deployment built `BurnReserve` on `L2EDM` and the demo deposited stand-in EDM through the real bridge, bought it back, burned it in supply and reported the burn to L1; on the rehearsal chain (op-contracts v9.0.0) the same with 10,000 stand-in EDM deposited and 312.5 burned (§2.4.6). The real EDM on Ethereum has not been bridged, and what must be known about it first is open (O-26). |
| C-4 | USDvf can be bridged to Ethereum. | DECIDED | ⚠️ Built: `L1EDSD`, the token USDvf is represented by on Ethereum, used with the rollup's standard bridge; `EDSD` itself is unchanged (§7.5). Tested against the bridge model, with the lock rule and both pauses in both directions (T-l1edsd; T-binv). Proven on the devnet's real bridge contracts: 60 USDvf out and 25 back, a refusal above the balance, a withdrawal finalised while `L1EDSD` was paused and replayed after the unpause (`script/bridge/README.md` §4); on the redeployed devnet 5,000 USDvf out as part of the demo; on the rehearsal chain (op-contracts v9.0.0) 100 out and 40 back (§2.4.6). Not deployed on a public network; name, symbol, admin and guardian on Ethereum are the owner's to give (O-27), and the rehearsal's `L1EDSD` has no pauser; the deploy scripts were changed at 20:46–20:48 EET to grant the pause role in every deployment (§7.5, O-30). The third review tested the supply invariant under locks, reclaims, redemptions, a hostile token pair and four pauses and did not break it (§17.5). |
| C-5 | End users should not need ETH (paymaster). | PLAN W5 | ❌ Not started. |
| C-6 | Privileged roles (sequencer, batcher, proposer, upgrade owner) are held by controlled keys. | implied | ❌ All are public test keys on the devnet and throw-away keys on the rehearsal chain. Acceptable only on a local chain. The contract admin roles are in the same position on the devnet (§10); on the rehearsal chain they were handed to a Safe with throw-away owners. |
| C-7 | Chain ids: 741 for the local devnet only; 7410 for the public testnet; 7411 for mainnet. | DECIDED (§14) | ⚠️ The devnet runs on 741. No contract hard-codes an id. `hardhat.config.js` has entries for 7410 (`edma_testnet`) and 7411 (`edma_mainnet`) that take their RPC URL and key from the environment; neither public network exists. 7410 has not been registered in `ethereum-lists/chains`; the entries for 7410 and 7411 are prepared in `testnet/chain-registration/` and not submitted. The rehearsal chain ran with id 7410 locally. |

---

## 4. Actors

| Actor | What they do | On-chain identity today |
|---|---|---|
| **Attestor** | Independent party (title agent, customs broker, forwarder/terminal, QA lab, meter operator, verifier, registry) that signs that an event happened. [HIW §3.1] | A key admitted per application in `PoVRegistry`, with an organisation id and roles. |
| **Submitter** | Sends the transaction that carries the claim. Anyone. (P-2) | Not restricted in `TradeSettlement.settle`, `EnergyApplication.submitMeterWindow`, `submitCarbonClaim`, `bindSerial`. |
| **Application owner** | Defines an application's schemas, admits its attestors, names its consumers, can revoke its records. | `PoVRegistry.applicationOwner(appId)` (two-step transfer). |
| **Application (consumer)** | A contract that acts on verdicts. | An address allowed by `PoVRegistry.setConsumer`. EDMA's: `TradeSettlement`, `EnergyApplication`. |
| **Network admin** | Registers applications (unless registration is open), registers shared fact types, allows applications for them, registers their purposes and approves the attestor keys that may attest them, suspends attestors network-wide, can deactivate an application, can revoke any record, sets the guardian, pauses and unpauses the gate. | `PoVRegistry.networkAdmin` (two-step transfer). |
| **Guardian** | Pauses the gate. Nothing else. | `PoVRegistry.guardian`. |
| **Pauser** | Pauses one contract; cannot unpause it. | `PAUSER_ROLE` on `EDSD`, `TradeSettlement`, `EnergyApplication`, `BurnReserve` (a separate role on each) and on `L1EDSD` on Ethereum. `FeeRouter` and `L2EDM` have no pause. The deploy script gives the four L2 roles and the registry's guardian role to **one** address (`GUARDIAN_ADDRESS`): one key stops everything on L2 (§10, O-16). |
| **Trade operator (EDMA)** | Creates orders, records funding (which mints locked USDvf), freezes and cancels. | `OPERATOR_ROLE` on `TradeSettlement`. |
| **Energy operator (EDMA)** | Registers devices with their producer, device file, maximum power and commissioning time; retires them (final); sets their maximum power. | `OPERATOR_ROLE` on `EnergyApplication`. |
| **Buyback operator (EDMA)** | Takes USDvf out of the burn reserve within the admin's limits, buys EDM off-chain, returns with at least the EDM the price bound requires. | `OPERATOR_ROLE` on `BurnReserve`. |
| **Redeemer (EDMA)** | Settles or rejects USDvf redemption requests. | `REDEEMER_ROLE` on `EDSD`. On a public network the deploy script requires it to be an address other than the deployer (`REDEEMER_ADDRESS`). |
| **Admin** | One default admin per contract: grants and revokes that contract's roles, unpauses it, and sets its parameters (§10). It cannot be renounced, and its hand-over delay is at most 30 days. | `DEFAULT_ADMIN_ROLE` on `EDSD`, `TradeSettlement`, `FeeRouter`, `BurnReserve`, `EnergyApplication`, and on `L1EDSD` on Ethereum. |
| **Buyer** | Funds an order off-chain. | None. The buyer does not appear on-chain. |
| **Supplier** | Receives each tranche when its milestone passes. | One address per order (`Order.supplier`). |
| **USDvf holder** | Anyone holding free USDvf; a holder can request redemption. [DECIDED] | Any address. |
| **Energy producer** | Receives the ETT of its devices; converts 100 ETT into a CLE certificate. | The `producer` address a device was registered to (fixed for the device). |
| **Certificate holder** | Holds, transfers and retires certificates. | Owner of the ERC-721 token in `EnergyCertificate`. |
| **Exporter caller, relayer** | Calls `PoVExporter` on L2; proves and finalises the message on L1. Anyone. | No role. `script/relay/relay.js` is a relayer (§2.4.6); nobody runs it as a service. |
| **Keeper for revocations** | Watches for revoked records that were exported, sends their status to L1 and relays it. Anyone can run one. | No role. `script/keeper/` (§2.4.7); it ran once on the devnet and in the rehearsal of the testnet launch, where it also reported an EDM burn to L1. Nobody operates it as a service; who does and who pays is open (O-20). |
| **Deployer** | Deploys and wires the contracts, then hands every power over. | A throw-away key. On a public network, and whenever the admin is another address, the deploy script makes it renounce every role at the end and checks that it holds none (§12.1). It remains the immutable admin of `EnergyLedger` and `EnergyCertificate`, whose one power is used up during deployment, and the one-time setter of `OneClaimLedger` and `L1EDMBurnLedger`. |
| **Governance** | "Will transition to DAO". [CODE] | Nothing on-chain. The old `ParameterStore` is in `legacy`; no contract ever read it. |

---

## 5. Assets

| Asset | What it is meant to be | Today |
|---|---|---|
| **ETH** | Gas. | ✅ |
| **EDM** | The protocol token. Fixed 500M supply on Ethereum L1 (`0xf6fb…5029`), bridged to L2. Burned from protocol fees toward a 100M floor. [RM §4.5] | ⚠️ The L2 representation is built: `L2EDM`, minted and burned by the rollup's standard bridge like any bridged token, with a burn a holder can call (§9.2). It is tested, and proven on the devnet's real bridge with a stand-in L1 token. The real EDM has not been bridged; whether its Ethereum contract allows what the design assumes is not known in this repository (O-26). |
| **USDvf** (contract `EDSD`) | "USD Verified": a dollar token minted 1:1 against funds received, held **locked in the supplier's wallet** until a milestone passes PoV, then **freely transferable, bridgeable to Ethereum, and redeemable by any verified holder**. [DECIDED] See §7.2. | ⚠️ `EDSD` is an ERC-20 (6 decimals) with locked balances, release, free transfer, redemption and a pause, all tested (T-edsd, T-security §10). Bridgeable: built as `L1EDSD` with the standard bridge, tested and proven on the devnet's bridge, not on a public network (§7.5, C-4). Holder verification is done off-chain by decision (D-22); the on-chain hook stays unset. |
| **EMT** | Proof that a specific milestone passed PoV and funds were authorised to move. Decided (D-8): there is no separate token; "EMT" is the name of the milestone's PoV record together with its receipt. Named *Escrow Movement Ticket* in [HIW]/[RM] and *Event/Milestone Token* in the old code. | ✅ as the PoV record. There is no EMT contract or token. The record id is kept on the milestone (`Milestone.recordId`) and returned in the receipt (`Receipt.recordId`); T-trade. |
| **ETT** | Energy Tracking Token. 1 ETT = 10 kWh of verified renewable generation. Non-transferable; consumed when bundled. [HIW §3.4] Decided (D-12): a non-transferable record minted only through a PoV energy application. | ✅ `EnergyLedger`: balances of non-transferable units, not an ERC token (no transfer, approval or allowance). Minted and consumed only by `EnergyApplication`. T-eledger; T-meter; T-einv. |
| **Certificate** | Two families (decided, D-13, as amended 1 Dec 2026): CLE, clean energy, one per MWh (100 ETT consumed); GRO, carbon, one certificate per registry serial carrying N whole tonnes, on its own attestation. A certificate may carry a programme type (REC, SREC, GO, VCU) and an external registry serial that is unique network-wide. Tradable until retired. | ✅ `EnergyCertificate`: an ERC-721 ("EDMA Energy Certificate", `EDMA-CERT`) with both families, serial uniqueness across families for allow-listed registries and canonical serials, and permanent retirement (T-ecert, T-cert). A CLE's programme type is confirmed by an attestor only once a serial is bound (§8.3, B-12). Limits in §17. |

---

## 6. EDMA's applications on PoV

EDMA runs two applications of its own on the PoV core. They are the first users of it, not part of it. [HIW §2]

- **Stream A — trade settlement (§7).** Escrowed money for a purchase order is released milestone by milestone as attestors prove each milestone happened. Built: `TradeSettlement`.
- **Stream B — energy and carbon (§8).** Verified generation becomes energy tokens, which bundle into certificates that are traded and retired. Built: `EnergyApplication`, `EnergyLedger`, `EnergyCertificate`. There is no marketplace contract.

Both use shared fact types (`BILL_OF_LADING`; `METER_WINDOW` and `REGISTRY_SERIAL`), so both depend on the network admin having registered the purposes and approved the attestors (§2.2.7).

They can meet on one deal: a certificate attached to a trade milestone's receipt. [HIW §2.3] Not built (B-7).

---

## 7. Stream A — trade settlement

Worked example from [HIW §4]: a $100,000 order with four milestones — ON_BOARD 20%, CUSTOMS 20%, ARRIVAL_QA 30%, DELIVERY 30%. Each milestone is one PoV subject.

`TradeSettlement` is a registered consumer of one PoV application. Its gate, registry, `EDSD` contract, fee router and application id are fixed at deployment (immutable). It holds no USDvf: the money sits in the supplier's wallet as locked USDvf, and `TradeSettlement` holds `CONTROLLER_ROLE`, with which it mints locks and releases or reclaims its own.

Constructor: `TradeSettlement(gate, edsd, feeRouter, appId, admin, adminDelay, treasury, burnReserve)`.

**Roles.**

| Role | Can |
|---|---|
| `OPERATOR_ROLE` | `createOrder`, `fundOrder`, `setFrozen`, `cancelMilestone`, `cancelOrder` |
| `PAUSER_ROLE` | `pause` |
| `DEFAULT_ADMIN_ROLE` | `unpause`, `setTreasury`, `setBurnReserve`, grant and revoke the two roles above |
| nobody | `settle` is open to any caller |

The constructor grants only the admin role. No role can release a tranche; that needs a PASS (T-trade `"no operator or admin function releases EDSD: the only way from locked to free is settle"`).

**Admin model** [DECIDED, D-17], the same on `EDSD`, `TradeSettlement`, `FeeRouter`, `BurnReserve` and `EnergyApplication`, and on `L1EDSD` on Ethereum (OpenZeppelin `AccessControlDefaultAdminRules`; all but `EnergyApplication` through the shared base `PermanentAdmin`, `EnergyApplication` with the same overrides of its own):

- There is exactly one default admin. `DEFAULT_ADMIN_ROLE` cannot be granted with `grantRole`, so there is never a second one.
- It changes hands in two steps with a delay: the admin calls `beginDefaultAdminTransfer`; after `defaultAdminDelay` seconds the new admin calls `acceptDefaultAdminTransfer`. The admin can cancel in between.
- **It cannot be renounced.** `beginDefaultAdminTransfer(address(0))` and `renounceRole(DEFAULT_ADMIN_ROLE, …)` both revert `DefaultAdminRequired`. A pauser can pause and only the admin can unpause, so a contract without an admin could be paused for ever; that state can no longer be reached. Other roles can still be renounced by their holder.
- The delay is the `adminDelay` constructor argument. The contracts accept zero ("zero is allowed (devnets)"); the transfer is then still two-step but immediate.
- **The delay is at most 30 days** (`MAX_DEFAULT_ADMIN_DELAY`; second review). A longer delay is refused at construction and in `changeDefaultAdminDelay` (`DefaultAdminDelayTooLong`). OpenZeppelin alone accepts up to 2^48 seconds, with which a hand-over could be started and never completed, freezing the role with its holder. (T-r2-misc "the hand-over delay of the default admin is at most 30 days (the role cannot be frozen)", two tests; T-r2-held "PermanentAdmin: no path ends without an admin, none skips the delay".)
- The delay protects the hand-over of the admin role only. What the admin does — granting a role, changing a parameter — takes effect at once (§17, money F7).
- Whether the admin is a multisig is a matter of which address is given at deployment. The contracts cannot tell.

(T-edsd and T-trade "default admin: one account, two-step and delayed (D-17)"; T-fee "access control"; T-meter "the admin role is handed over in two steps, after the delay given at deployment"; T-burn "the admin role moves in two steps, after the delay, and cannot be granted directly"; not renounceable: T-mreview "F8: the default admin cannot be renounced or handed to the zero address", T-blimits "the admin cannot be renounced (F8)", T-ehard "the default admin cannot be renounced or handed to nobody".)

**Pause** [DECIDED, D-17]. `pause()` needs `PAUSER_ROLE`; `unpause()` needs the default admin, so a pauser cannot undo its own stop. While `TradeSettlement` is paused:

| Reverts (`EnforcedPause`) | Still works |
|---|---|
| `createOrder`, `fundOrder`, `settle` (also for an unfunded order, which would otherwise only be rejected) | `cancelMilestone`, `cancelOrder`, `setFrozen` (the operator can unwind); `setTreasury`, `setBurnReserve`, role administration; all views |

Three independent pauses can stop a settlement: this one, the `EDSD` contract's (§7.2; `release` reverts, so a settlement that would pass reverts as a whole) and the gate's (§2.2.6; `settle` reverts with `GatePaused`). In each case nothing is recorded and the same evidence settles once the pause is lifted. Cancelling works under all three, because `EDSD.reclaim` is exempt from the pause of `EDSD`. (T-trade "emergency pause (D-17)", `"the three pauses together (gate, EDSD, settlement)"`.)

**Order lifecycle.**

| Order status | Meaning | Reached by |
|---|---|---|
| CREATED | Schedule fixed; nothing minted. | `createOrder` |
| FUNDED | Every milestone is locked USDvf in the supplier's wallet. | `fundOrder` |
| COMPLETED | No milestone is PENDING and at least one settled. | the last `settle`, or `cancelMilestone` on the last pending milestone when at least one settled |
| CANCELLED | Cancelled by the operator. | `cancelOrder` (from CREATED or FUNDED, even if some milestones settled); or `cancelMilestone` on the last pending milestone when none settled |

| Milestone status | Meaning |
|---|---|
| PENDING | Not yet settled. May be `frozen`. |
| SETTLED | Released by `settle`; carries `recordId` and `receiptId`. Final. |
| CANCELLED | Its locked USDvf was reclaimed (burned). Final. |

COMPLETED and CANCELLED are final for the order. An order id can be used once.

### 7.1 Order setup

| # | Requirement | Source | Today |
|---|---|---|---|
| A-1 | An order has a total value (in USDvf), a corridor, a supplier, and a schedule of milestones, each with a weight. | HIW §3.1 | ✅ `TradeSettlement.createOrder(orderId, supplier, corridorId, totalValue, milestones)`; 1 to 32 milestones (`MAX_MILESTONES`), each with id, weight in basis points and schema. The supplier must be neither the current treasury nor the current burn reserve (`SupplierIsFeeRecipient`; §7.2), nor a system contract: an address in the OP Stack predeploy range `0x4200…0000`–`0x4200…07ff` (the `L2StandardBridge` among them), the EDSD contract or the settlement contract itself reverts `SupplierNotAllowed` (third review, finding 04: released USDvf would sit in such a contract for good; the `L2StandardBridge` holds tokens only against its `deposits` accounting and has no function that sends its own balance). A bridge or system contract at any other address is not covered (§17.6). The total must be above zero and at most `type(uint160).max` (about 1.4 × 10^42 USDvf); more reverts `TotalValueTooLarge`. T-trade "createOrder", "rejects a total above 2^160 - 1; accepts exactly that"; T-mreview "regression (review F6): an order whose supplier is the treasury or the burn reserve cannot be created"; T-r3-supplier `"04: the PoC's order (supplier = the L2StandardBridge predeploy) is refused; so is every address of the predeploy range, EDSD and the settlement contract"`, "04: addresses just outside the range are ordinary suppliers (the check is the range, nothing wider)". |
| A-2 | Milestone weights of one order sum to 100%. | implied by HIW §4 | ✅ Reverts `WeightsNotHundredPercent` unless the weights sum to exactly 10000; a zero weight reverts. T-trade. |
| A-3 | Once an order is funded, its schedule cannot be changed silently. | DECIDED (D-14: created and funded only by the EDMA operator; schedule fixed at creation) | ✅ Stricter than first proposed: the schedule, supplier, total and schemas are fixed at `createOrder` and no function changes them, funded or not. The operator can still freeze or cancel a milestone; both emit events. T-trade "rejects an order id already used, in any state". |
| A-4 | Each milestone type has a schema (§2.1), and it is a schema on a shared fact type. | HIW §3.1; the second half BUILT (second review) | ✅ `PoVRegistry.setSchema`; `createOrder` reverts `SchemaNotActive` for a schema that is unknown, deactivated or belongs to another application, and **`SchemaNotGlobal` for a schema that is the application's own (local)**: money is released only on shared facts, whose attestor keys and purposes the network controls, and the operator cannot opt out of that by choosing a local schema. T-trade; T-r2-misc "createOrder reverts SchemaNotGlobal for a milestone whose schema is the application's own (local) one — the operator cannot opt out of the network's approval of attestor keys". |
| A-5 | Which schema applies to a milestone is fixed by the order, not chosen at claim time. | PROPOSED | ✅ `Milestone.schemaId` is stored at creation; `settle` takes no schema argument and builds the claim itself. T-security §1. If the application owner deactivates the schema after the order was created, or the network admin withdraws the application's allowance for the fact type, the milestone cannot settle until that is undone (deactivation cannot be undone; T-trade "schema deactivated after the order was created"); see O-4. |

**Fee terms are fixed at funding.** `fundOrder` copies into the order the rate and the cumulative cap the fee router has at that moment for the order's corridor (`FeeRouter.feeTerms`), and into each milestone its per-tranche cap (`FeeRouter.trancheCap`), and emits `OrderFeeTermsFixed(orderId, rateBps, cumulativeCapBps)`. Every later `settle` of that order computes its fee from the copy with the pure `FeeRouter.computeFee`. A change of the fee router's configuration reaches only orders funded after it. `feeTermsOf(orderId)` returns `(fixed, rateBps, cumulativeCapBps)`, false and zero until the order is funded; `trancheFeeCapOf(orderId, milestoneId)` returns a milestone's cap. If the router has no terms for the fee code, `fundOrder` reverts and nothing is minted. (T-mreview "F4: the fee terms of an order are fixed when it is funded", seven tests; T-mstate.)

**Tranche rounding rule.** Amounts are fixed at `createOrder`: `amount_i = totalValue × weight_i / 10000`, rounded down, for every milestone except the last; the last takes `totalValue` minus the sum of the others. The amounts therefore sum to `totalValue` exactly. An order so small that a tranche would be zero is rejected (`ZeroTranche`). (T-trade "tranche rounding".)

### 7.2 USDvf: funding, lock, release, redemption

Decided 30 Nov [DECIDED]; replaces two statements of [HIW] about the token: that it "never leaves the rail", and that its circulating amount "always equals active escrow".

`EDSD(admin, adminDelay)` is an ERC-20 named "USD Verified", symbol "USDvf", 6 decimals (D-26; the contract keeps the name `EDSD`). A locked balance is real tokens in the holder's wallet: `balanceOf` includes it, and `lockedOf(holder)` says how much of it cannot move. One rule, applied to every debit (transfer, `transferFrom`, burn, redemption escrow), keeps the balance at or above the locked amount; otherwise the call reverts `InsufficientFreeBalance`. The only way to create USDvf is `mintLocked`. The only ways to destroy it are `reclaim` and `settleRedemption`.

**Locks belong to the controller that minted them.** A lock is identified by (controller, lock id), where the controller is the account that called `mintLocked`. `release` and `reclaim` act only on the caller's own locks, so one controller can never release, reclaim or pre-empt (by using the id first) the lock of another; the same lock id under two controllers names two unrelated locks. `getLock(controller, lockId)` reads a lock, and the events `LockedMint`, `Released` and `Reclaimed` carry the controller as an indexed last argument. A revoked controller keeps no hold on its lock ids, and a re-granted one finds its locks as it left them. (T-mreview "F5: a lock belongs to the controller that minted it".)

**Retiring a controller: the migration rule, and `reclaimFor`** (second review, I-2). Because no other controller can reach a controller's locks, revoking `CONTROLLER_ROLE` from a settlement contract freezes its open locks: it can neither release nor reclaim them any more. The rule is therefore: **a settlement contract keeps `CONTROLLER_ROLE` until `lockedByController(contract)` is zero**; stop new orders on it by pausing it or revoking its operators, not by revoking its controller role. `lockedByController(controller)` is the sum of that controller's LOCKED locks; summed over all controllers it equals `totalLocked`. If the role was revoked with locks open, there are two ways out and no third: grant the role back to the same contract, or unwind lock by lock with `reclaimFor(controller, lockId, refundRef)`. `reclaimFor` is for the default admin only, works only while the named controller does **not** hold the role (`ControllerStillActive` otherwise, so the admin cannot burn a supplier's locked balance behind a settlement contract that is in service), burns the locked USDvf exactly like `reclaim` with the same `Reclaimed` event, and works while the token is paused. There is no admin release: free USDvf comes only from a controller's `release`.

**The two ways out exclude each other** (third review, finding 01). The first `reclaimFor` on a controller **retires it for good**: `isRetiredController(controller)` becomes true, `ControllerRetiredForGood(controller)` is emitted once, and granting `CONTROLLER_ROLE` to that address reverts `ControllerRetired` for ever. Revoking the role alone does not retire. Other roles can still be granted to the address, and other controllers are unaffected. The reason: the settlement contract is not told that its lock was burned, and with the role back it would act on locks it no longer owns. `TradeSettlement` itself also reads the lock state from `EDSD` (§7.3): a milestone whose lock is already RECLAIMED is cancelled without a second burn and is rejected by `settle`, so its order can still be closed. (T-r3-reclaim "01(b): the PoC's sequence fails — after reclaimFor the same contract can never get CONTROLLER_ROLE back (ControllerRetired); isRetiredController; ControllerRetiredForGood emitted once; other roles and other controllers unaffected".) (T-r2-locks "I-2: once TradeSettlement loses CONTROLLER_ROLE the admin (and nobody else) unwinds its open locks with reclaimFor — lock by lock, while paused too, and never while the contract still holds the role", "I-2: the other way out still works — …; lockedByController follows mint, release and reclaim".)

**A fee recipient is never the lock's holder.** `release` reverts `FeeRecipientIsHolder` if a fee recipient is the holder of the lock: the "fee" would never leave the wallet while every event and receipt reported it as paid. `TradeSettlement.createOrder` refuses a supplier that is the treasury or the burn reserve. If the admin later makes an open order's supplier a fee recipient, `settle` of that supplier's milestones reverts with the error of `EDSD` until the admin sets another address; cancelling still works. (T-mreview "F6: a fee recipient can never be the lock's holder".)

**Roles.**

| Role | Can |
|---|---|
| `CONTROLLER_ROLE` (held by `TradeSettlement`) | `mintLocked`; `release` and `reclaim` of its own locks |
| `REDEEMER_ROLE` | `settleRedemption`, `rejectRedemption` |
| `PAUSER_ROLE` | `pause` |
| `DEFAULT_ADMIN_ROLE` | `unpause`, `setHolderVerifier`, grant and revoke the three roles above (never `CONTROLLER_ROLE` to a retired controller), `reclaimFor` on the locks of a controller that no longer holds its role, which retires that controller |

The admin model is the one described at the top of §7. A controller creates USDvf, so `CONTROLLER_ROLE` is the root of trust of the token: whoever can grant it — the default admin, at once — can mint (§16).

**Pause.** While USDvf is paused:

| Reverts (`EnforcedPause`) | Still works |
|---|---|
| `transfer`, `transferFrom`, `mintLocked`, `release`, `requestRedemption`, `settleRedemption` | `reclaim` and `reclaimFor` (burn a locked balance, so an order can be unwound); `rejectRedemption` (returns escrowed tokens to the holder who sent them); approvals, role administration, all views |

The exceptions move tokens through a private function that skips the pause check but keeps the lock rule; nothing else calls it. What they return or unlock still cannot move while the pause lasts. (T-edsd "emergency pause (D-17)": "blocked while paused, working again after unpause", "still available while paused".) Because every transfer stops, a paused USDvf also stops `BurnReserve.openBuyback`, `cancelBuyback` and `sweepAfterCap`, which move USDvf; what that means for open buybacks is in §9.2 (T-blimits `"EDSD paused (F3): what the reserve can and cannot do, and the deadline clock"`).

| # | Requirement | Today |
|---|---|---|
| E-1 | **Mint.** Only an EDMA operator role may mint, after the buyer's funds are received, for a specific order, recording a payment reference on-chain. | ✅ `TradeSettlement.fundOrder(orderId, paymentRef)` (operator only) calls `EDSD.mintLocked` once per milestone; the reference is non-zero and is stored on the order and emitted in `LockedMint` and `OrderFunded`. That the funds were in fact received is the operator's statement; nothing on-chain proves it. T-trade "fundOrder"; T-edsd "mintLocked". |
| E-2 | **Where it sits.** Minted USDvf appears in the **supplier's wallet** from the start, as a locked balance split per milestone. The supplier can see the money exists. | ✅ One lock per milestone, held under `TradeSettlement` as controller, lock id = `subjectOf(orderId, milestoneId)`; `balanceOf` and `lockedOf` of the supplier both rise. T-edsd "mintLocked"; T-trade `"mints every tranche as locked EDSD in the supplier's wallet"`; T-mreview "the lock id TradeSettlement uses is still subjectOf(orderId, milestoneId), which is also the PoV subject". |
| E-3 | **Locked means immovable.** A locked balance cannot be transferred, bridged or redeemed. | ✅ T-edsd "locked tokens cannot move (E-3)"; T-security §10. The standard bridge takes USDvf with `transferFrom`, so it meets the same rule: T-l1edsd `"LOCKED EDSD cannot be bridged: an amount above the free balance reverts in EDSD"`, `"a wallet holding only locked EDSD can bridge nothing; after release it can"`. |
| E-4 | **Release.** When the milestone's claim passes PoV, its tranche unlocks in the supplier's wallet, minus the protocol fee. | ✅ `EDSD.release(lockId, feeRecipients, feeAmounts)`, called only from `TradeSettlement.settle` after a PASS. T-edsd "release (E-4, E-5)"; T-trade "settle: happy path". |
| E-5 | **Fee.** The fee is taken from the tranche in USDvf at release and sent to the treasury (§9). In the example: 20,000 tranche, 100 fee, 19,900 to the supplier. [HIW §4.2] | ✅ The fee is moved in USDvf inside `release`: half to the treasury address, half to the burn-reserve address (F-5, F-6). Neither can be the supplier. The amount follows the terms fixed when the order was funded (§7.1). T-edsd "release (E-4, E-5)"; T-trade "fees go to the treasury and burn reserve set at the time of settlement"; T-mreview "F4: …", "F6: …". |
| E-6 | **Free after release.** Unlocked USDvf is an ordinary token: transferable to any address on EDMA L2 and bridgeable to Ethereum. Holding and transferring are unrestricted (D-22). | ⚠️ Transferable: ✅ while the token is not paused (T-trade `"the supplier can transfer released EDSD to any address, and only the released part"`), except to the token contract itself (E-10). Bridgeable: built and tested, proven on the devnet's real bridge, not on a public network (§7.5, C-4; T-l1edsd "L2 → L1 (bridging out)", "L1 → L2 (bridging back)"). |
| E-7 | **Redemption.** Any verified holder can redeem unlocked USDvf 1:1 with EDMA; redeemed USDvf is burned. The holder is verified off-chain by EDMA at redemption; the on-chain verifier hook stays unset (D-22). | ✅ The flow is built and tested (below): EDMA's redeemer settles a request, which burns the USDvf, or rejects it, which returns it. The verification and the 1:1 payout happen off-chain and are not visible on-chain. The hook exists and is tested with a mock (T-edsd "holder verifier (D-22 hook)"); the admin could set it at any time. |
| E-8 | **Must-Fund (I-3).** A milestone can settle only if its full tranche is present as locked USDvf in the supplier's wallet. | ✅ `settle` proceeds only for a FUNDED order, and `EDSD.release` reverts unless that milestone's lock is LOCKED. T-trade; T-security §11. |
| E-9 | The whole order is funded before shipping begins. | ✅ `fundOrder` mints every milestone in one transaction; there is no partially funded state. `settle` on a CREATED order is rejected with FAIL_PENDING_FUNDS. T-security §11. Decided (D-9): full funding only, in one step; no partial funding or top-up in this version. |
| E-10 | **No USDvf into the token contract.** USDvf cannot be sent or minted to the EDSD contract's own address, where it would be stuck. The one exception is the escrow made by `requestRedemption`. The token contract cannot hold a lock or be a fee recipient. | ✅ Reverts `InvalidRecipient`; `mintLocked` and `release` reject the token contract as holder and as fee recipient; `TradeSettlement` rejects it as treasury or burn reserve. T-edsd `"EDSD sent directly to the token contract"`; T-trade "admin". [BUILT, hardening, 1 Dec] One way remains to lose USDvf against this rule, and it cannot be closed in `EDSD`: bridging back from Ethereum to the EDSD contract's address burns the `L1EDSD` and the deposit can never land (§7.5). |
| E-11 | **Emergency pause and admin model on USDvf and on settlement.** | ✅ As described above, including that the admin cannot be renounced. [DECIDED, D-17] T-edsd and T-trade "default admin: one account, two-step and delayed (D-17)", "emergency pause (D-17)"; T-mreview "regression (review F8): a pause can no longer be made permanent — there is always an admin to lift it and to revoke the pauser". That the admin is a multisig is not something the contracts establish (G-3). |

**Redemption as built** (T-edsd "redemption (E-7)", "holder verifier (D-22 hook)"):

1. *Request.* A holder calls `requestRedemption(amount, payoutRef)`. If a holder verifier is set, the caller must pass `isVerified`, else `HolderNotVerified`. The amount moves from the holder into the EDSD contract (escrow); only free balance can be escrowed. The request gets a numeric id, starting at 1, and state PENDING. Not possible while paused.
2. *Settle.* After paying out off-chain, the redeemer calls `settleRedemption(id)`: the escrowed USDvf is burned and `totalRedeemed` rises. Not possible while paused.
3. *Reject.* If the payout cannot be made, the redeemer calls `rejectRedemption(id, reason)`: the escrowed USDvf returns to the holder as free balance. Possible while paused.

A request has no deadline and the holder cannot withdraw it; it stays PENDING until the redeemer acts. The verifier gates redemption requests only; transfers are never restricted by it.

**Reclaim** [DECIDED, D-21: the operator can reclaim locked USDvf at any time while the milestone is unsettled]. A lock that is still LOCKED can be burned by the controller that minted it with `EDSD.reclaim(lockId, refundRef)`. `TradeSettlement` calls it from `cancelMilestone` and `cancelOrder`, both operator-only, with a non-zero refund reference, and both available under every pause. The refund itself is made off-chain. A released lock cannot be reclaimed (T-trade `"the operator cannot take back EDSD that was already released"`).

**Consequences of this model:**

1. *Taking locked USDvf back.* Decided (D-21): operator reclaim, as built, above.
2. *Who is a "verified holder".* Decided (D-22): checked off-chain by EDMA at redemption. Free transfer to any address [E-6] means USDvf can be held by parties EDMA has never seen; they are checked only when they ask to redeem.
3. *Reserves.* Open (O-10). Unlocked USDvf circulates indefinitely, so EDMA holds the corresponding funds until redemption, not just until the supplier is paid. The contract exposes `totalSupply`, `totalLocked`, `pendingRedemptions`, `totalRedeemed` and `totalReclaimed`; it holds no reserves and proves none.
4. *Legal classification.* Open (O-9). With `L1EDSD` the token can also circulate on Ethereum (§7.5). A freely transferable, bridgeable, redeemable dollar token is a different thing from the "utility/settlement" token [PLAN] assumed for its Week 4 legal review. This needs that review before design is final. It is flagged here, not assessed.

### 7.3 Settlement

`TradeSettlement.settle(orderId, milestoneId, povHash, factHash, attestations)` returns `(settled, outcome, receiptId)`. Anyone can call it. The contract builds the claim from stored data: `appId` is its own, `subject = subjectOf(orderId, milestoneId)`, `schemaId` is the milestone's. The submitter supplies only the two hashes and the attestations, and the attestors signed the hashes.

A call ends in one of three ways.

**1. Revert (caller error, a pause, or broken wiring; nothing is recorded):**

| Condition | Error |
|---|---|
| `TradeSettlement` is paused | `EnforcedPause` |
| Unknown order or milestone | `OrderNotFound`, `MilestoneNotFound` |
| Order is CANCELLED | `OrderIsCancelled` |
| Milestone is SETTLED or CANCELLED | `MilestoneNotPending` |
| The gate is paused | the gate's `GatePaused` |
| `TradeSettlement` is not a consumer of its application, or the application is inactive | the gate's `NotConsumer` |
| More than 16 attestations | the gate's `TooManyAttestations` |
| The fee computed is inconsistent, or `EDSD` refuses (for example because it is paused, or because the supplier has since become a fee recipient) or misreports the release | `InvalidFeeQuote`, `ReleaseMismatch`, or the error of `EDSD` (`EnforcedPause`, `FeeRecipientIsHolder`) |

Because the call is atomic, a revert after the gate passed also undoes the gate's record and the claimed fact (T-trade `"if EDSD refuses the release, the whole settlement reverts: no record, no claimed fact, no state"`). `InvalidFeeQuote`, `ReleaseMismatch` and `GatePassWithoutRecord` are defensive checks against a fee router, token or gate that misbehaves; with the real contracts they cannot trigger, and they are tested through mocks (T-mreview "defensive: InvalidFeeQuote (a fee router that returns nonsense)", `"defensive: ReleaseMismatch (an EDSD that reports a different net)"`, "defensive: GatePassWithoutRecord (a gate that says PASS and names no record)").

**2. Recorded rejection (no revert; `settled = false`; `SettlementRejected(orderId, milestoneId, outcome, reason)` is emitted; the milestone stays PENDING and can be settled later with good evidence):**

| Condition | Outcome | Reason |
|---|---|---|
| The order is not FUNDED | FAIL_PENDING_FUNDS | `E_ORDER_NOT_FUNDED` |
| The milestone is frozen | FAIL_REVOKED | `E_MILESTONE_FROZEN` |
| The milestone's lock was already burned by the admin of `EDSD` with `reclaimFor` (the lock reads RECLAIMED) | FAIL_PENDING_FUNDS | `E_LOCK_RECLAIMED` |
| The gate does not return PASS | the gate's outcome | the gate's reason (§2.2.2); for example FAIL_INCOMPLETE, `E_FACT_TYPE_NOT_ALLOWED` when the network has withdrawn the application's allowance (T-mreview "the fact-type allowance is withdrawn while an order is open") |

The first three are decided before the gate is called, in that order, so the evidence is not consumed and no gate event is emitted. Such a milestone can never be paid; the operator cancels it. (T-trade "settle: rejections that do not revert"; T-r3-reclaim "01(a): a milestone whose lock was burned by reclaimFor is cancelled without a second burn, settle rejects it cleanly (gate not asked), and the whole order can be closed; lockedByController stays exact".)

**3. Settlement (`settled = true`), in this order within one transaction:** the gate returns PASS and writes the record; the fee is computed with `FeeRouter.computeFee` from the tranche, the rate, the milestone's per-tranche cap and the cumulative cap fixed at funding, the order total and the fees the order has already paid; the milestone becomes SETTLED and keeps the record id, the receipt id, the fee, the treasury share and the time; if no milestone is left PENDING the order becomes COMPLETED; `EDSD` releases the lock, sending the two fee shares to the treasury and the burn reserve; `MilestoneSettled` is emitted. `settle` is guarded against reentrancy and writes its own state before asking `EDSD` to move anything (T-trade "settle: reentrancy").

**Gas.** T-gas sets ceilings of 670,000 gas for a settlement with one attestation and 757,000 with two. The figures recorded in that file for the code after the review fixes are 582,654 and 565,578 (first and later milestone, one attestation) and 658,670 and 642,918 (two attestations); the file notes that the fixes added no storage to a settlement. These figures were not re-measured for this draft.

| # | Requirement | Source | Today |
|---|---|---|---|
| A-6 | Settlement is one atomic transaction: verify the claim (PoV) → record → release USDvf → fee → burn → receipt. | HIW §3.3, P-8 | ⚠️ One transaction: verify, record, release, fee, and the data a receipt is built from (T-trade "settle: happy path"; T-security). Inside the transaction, half of the fee is moved to the burn-reserve address in USDvf; by decision D-7 the burn itself happens later, outside settlement, through `BurnReserve` (F-6). |
| A-7 | Tranche = order total × milestone weight. | HIW §4 | ✅ With the rounding rule of §7.1. T-trade "tranche rounding". |
| A-8 | A milestone settles at most once. | implied | ✅ `MilestoneNotPending`; also the gate's check 5 and the lock state in `EDSD`. T-trade "settling twice"; T-security §3. |
| A-9 | A milestone whose record is revoked, or that is frozen by a revocation upstream, cannot settle. | HIW §3.5, P-10 | ✅ as decided in D-10. A frozen milestone cannot settle: `setFrozen` (operator), `E_MILESTONE_FROZEN` (T-trade "setFrozen"). Freezing is an operator action; nothing links `PoVGate.revoke` to a freeze automatically. A milestone's own record exists only once it has settled, so the first half of the sentence reduces to A-10. |
| A-10 | When evidence for a paid milestone is later found wrong: unpaid milestones freeze; "paid slices remain paid"; the revocation counts against the attestors who signed. | HIW §3.5, CODE | ✅ as decided in D-10 (no on-chain clawback; the operator can freeze unpaid milestones). Paid slices remain paid: no function takes released USDvf back (T-trade). The revocation counts against the attestors: `reversalCount` (T-gate). Unpaid milestones do not freeze by themselves; the operator calls `setFrozen` for each (T-trade). |

**Freeze.** `setFrozen(orderId, milestoneId, frozen, reason)` works on a PENDING milestone of a CREATED or FUNDED order. It moves no USDvf. A frozen milestone can be unfrozen or cancelled.

**Cancel.** `cancelMilestone` works on a PENDING milestone of a FUNDED order and burns its lock. `cancelOrder` on a CREATED order only marks it CANCELLED; on a FUNDED order it burns every PENDING milestone's lock and leaves settled milestones settled. A lock that `EDSD` already reports RECLAIMED (burned by the admin with `reclaimFor`) is skipped: the milestone is still marked CANCELLED and the usual event is emitted, without a second burn and without a `Reclaimed` event; any other lock state still reverts in `EDSD` (`LockNotLocked`). (T-trade "cancelMilestone", "cancelOrder"; T-r3-reclaim "01(a): …", "01(a): cancelMilestone of the last open milestone after reclaimFor completes the order (one milestone settled before the incident)".)

### 7.4 Receipt

A receipt is no longer stored as a struct. A settlement stores, on the milestone, the record id, the receipt id, the fee, the treasury share and the time, plus a pointer from the receipt id to its order and milestone. `getReceipt(receiptId)` rebuilds the `Receipt` from those, from the order, and from the gate's record:

| Field | Where it comes from |
|---|---|
| `receiptId` | `keccak256(abi.encode(block.chainid, TradeSettlement address, orderId, milestoneId, n))`, `n` = receipt counter after increment; stored on the milestone |
| `recordId` | stored on the milestone at settlement |
| `orderId`, `milestoneId` | the stored pointer |
| `corridorId`, `supplier` | the order (fixed at creation) |
| `povHash` | read from the gate: `PoVGate.getRecord(recordId).povHash` |
| `trancheGross` | the milestone's amount (fixed at creation) |
| `fee`, `treasuryAmount` | stored on the milestone at settlement |
| `burnReserveAmount` | `fee − treasuryAmount` |
| `netToSupplier` | `trancheGross − fee` |
| `settledAt` | stored on the milestone at settlement |

Every source is fixed once the milestone has settled: no function changes them, a revoked PoV record keeps its fields, and the gate address is immutable. An unknown receipt id reads as all zero. (T-trade "receipts are permanent": "a receipt says the same after everything that can change has changed", "the receipt keeps the settled evidence hash even when the subject is verified again later".) The PoV record and this receipt together are the EMT (D-8).

| # | Requirement | Source | Today |
|---|---|---|---|
| A-11 | Every settlement produces a receipt: PoV record id, order, corridor, milestone, evidence hash, tranche gross, fee, burn amount and reference, net to beneficiary, timestamp. It is "the artifact of record". | HIW §3.3, §8.4 | ⚠️ Readable on-chain with every listed field except the burn: no burn happens at settlement (D-7), so the receipt has `burnReserveAmount` and no burn reference, and nothing links a receipt to the buyback that later covered its share. The buyer is not recorded (it is not on-chain). T-trade "settle: happy path", "receipts are permanent". |
| A-12 | The full Receipt v1 also carries an evidence graph, rail/FX pass-through, interest, taxes, "Supplier Sends", certificate attach fees and correction links. | HIW §8.4 | ❌ Needs the Receipt v1 Spec to say what is on-chain. |

### 7.5 USDvf on Ethereum: `L1EDSD`

Built on 1 Dec 2026 (requirements C-4, E-6); reference `packages/contracts/script/bridge/README.md`. USDvf crosses to Ethereum through the rollup's own (canonical) OP Stack standard bridge. Nothing here is a bridge: `L1EDSD` is the token contract the standard bridge needs on Ethereum. `EDSD` on L2 was not changed. The third internal review tested its supply invariant and did not break it (§17.5); none reviewed it line by line as far as the repository records (§17.7).

`L1EDSD(bridge, remoteToken, name, symbol, admin, adminDelay)`: an ERC-20 with 6 decimals on Ethereum. `BRIDGE` is the rollup's `L1StandardBridge` proxy and `REMOTE_TOKEN` is the `EDSD` contract on L2; both are fixed at construction. Only the bridge can mint and burn. Not upgradeable.

**Why a custom token and not the factory token.** The rollup's `OptimismMintableERC20Factory` could create the L1 representation, also with 6 decimals. It was not used, for three reasons given in the bridge README: a factory token has no pause and no admin at all, so a dollar token on Ethereum could not be stopped during an incident on L2 (for example a compromised controller minting free USDvf and bridging it out), which D-17 does not allow; a factory token gives the Permit2 contract an unlimited allowance over every holder's balance, and `L1EDSD` does not; and a factory token's name and symbol are whatever the first caller of the factory chose, while here they are constructor arguments. What is given up: explorers and bridge interfaces recognise a factory token automatically, and a custom token has to be listed.

**What is escrowed where.**

| Direction | What happens |
|---|---|
| L2 → Ethereum | The holder approves the `L2StandardBridge` (`0x4200…0010`) and calls `bridgeERC20` or `bridgeERC20To` with (EDSD, L1EDSD). The bridge takes the USDvf with `transferFrom` and **keeps it on L2** (`deposits[EDSD][L1EDSD]`). After the withdrawal is proven and finalised on Ethereum — 7 days on a public network (§2.4.6) — the `L1StandardBridge` calls `L1EDSD.mint`. |
| Ethereum → L2 | The holder calls `bridgeERC20[To]` with (L1EDSD, EDSD) on the `L1StandardBridge`, which burns the `L1EDSD` from its caller (no approval). Minutes later the `L2StandardBridge` transfers the escrowed USDvf to the recipient. |

**Supply invariant.** Bridging neither mints nor burns USDvf. `EDSD.totalSupply()` on L2 is the whole supply; the part that is on Ethereum is the USDvf the L2 bridge holds for the pair. As `L1EDSD` states it: **`L1EDSD.totalSupply() <= L2StandardBridge.deposits(EDSD, L1EDSD)` always, with equality when no bridge message is in transit** (a withdrawal not yet finalised, or one whose mint failed and awaits a replay, leaves the escrow above the supply). The relayer checks the inequality after relaying bridge messages, and the keeper raises a failing alert if it is ever broken (§2.4.6, §2.4.7). Reserves back `EDSD.totalSupply()`; `L1EDSD.totalSupply()` must never be added to it. The escrowed USDvf cannot be redeemed, reclaimed or moved by any EDMA role; only the L2 bridge releases it, on a message from the L1 bridge. (T-binv `"L1EDSD total supply == EDSD escrowed by the L2 bridge"`, random deposits and withdrawals; T-r3-bridge, the same with locks released and reclaimed in flight, redemptions, a hostile second L1 token naming `EDSD` as its remote, and the pauses of `EDSD`, `L1EDSD`, the L1 bridge and the L1 messenger; T-l1edsd `"EDSD in the bridge's escrow cannot be redeemed or reclaimed by anyone on L2"`.)

**USDvf's own rules apply to the bridge unchanged**, because the bridge moves USDvf with an ordinary transfer: locked USDvf cannot be bridged (E-3), and nothing leaves while USDvf is paused.

**Pause behaviour in each direction, and replay.** `L1EDSD` has the pause of §7: `PAUSER_ROLE` pauses, only the default admin unpauses. **As built, a paused `L1EDSD` stops everything: transfers, burns and also mints.** Whether mints should stay possible during a pause is open (O-29).

| Situation | What happens | Lost? |
|---|---|---|
| USDvf (L2) paused, holder bridges out | the escrow transfer reverts (`EnforcedPause`); nothing is sent | no |
| USDvf paused after the withdrawal was sent | it still finalises on Ethereum; `L1EDSD` has a separate pause | no |
| `L1EDSD` paused when a withdrawal is finalised | the mint reverts, the `L1CrossDomainMessenger` records the message as failed, and anyone can replay it with `relayMessage` after the unpause; meanwhile the USDvf waits in the L2 escrow | no |
| `L1EDSD` paused, holder bridges back | the burn reverts on Ethereum; nothing is sent | no |
| USDvf paused when a deposit from Ethereum lands | the transfer out of the escrow reverts, the `L2CrossDomainMessenger` records the message as failed, and anyone can replay it after the unpause | no |
| The rollup's L1 bridge paused when a withdrawal is finalised | finalisation fails inside the messenger and is replayable | no |

(T-l1edsd, the tests named after each row; on the devnet's real contracts the third row was carried through: a withdrawal finalised while `L1EDSD` was paused gave `FailedRelayedMessage`, minted nothing, and the replay after the unpause succeeded.)

**The permanent-loss cases.** These come from the standard bridge, which checks no recipient and, for a token native on L2, not the L1 token address the user names. `L1EDSD` cannot prevent them:

1. *A wrong L1 token address on L2.* USDvf bridged out with any remote-token address other than `L1EDSD` is escrowed under another pair and can never be released. (T-l1edsd `"HAZARD of the standard bridge: a wrong remote token on L2 strands the EDSD in the escrow for ever"`.)
2. *Bridging back to an address `EDSD` refuses* — the EDSD contract itself, or the zero address: the `L1EDSD` is burned and the deposit can never land on L2. (T-l1edsd `"HAZARD: bridged back to the EDSD contract itself or to the zero address, the deposit can never land"`.)
3. *Bridging out to the zero address*: it can never be minted on Ethereum (bridge README; no test found for this direction).

Not losses, but refusals an integrator must know: the legacy `L2StandardBridge.withdraw` / `withdrawTo` do not work for USDvf; `bridgeERC20` is refused when called by a contract, so contracts and Safes use `bridgeERC20To`. Anyone can create another L1 token whose remote is `EDSD`; it has its own escrow account and is not USDvf (T-l1edsd `"another L1 token claiming EDSD as its remote has its own escrow account; L1EDSD is unaffected"`). One address must be published.

**Redemption only on L2.** `L1EDSD` has no locked balances, no redemption and no controllers. To redeem, a holder bridges back to EDMA L2 and calls `EDSD.requestRedemption`; holder verification stays where it is, off-chain at redemption (D-22). (T-l1edsd "after bridging back, the holder redeems on L2 as usual; L1EDSD has no redemption".)

**No blocklist.** Holding and transferring `L1EDSD` is unrestricted, as for free USDvf on L2. Neither token can freeze or block a single holder. If such a control is ever added to USDvf it must be added to the L1 token as well, which means a new L1 token, and a holder who had already bridged out would be beyond it.

**Who is trusted.** The admin of `L1EDSD` grants and revokes `PAUSER_ROLE` and unpauses; it cannot mint, burn, move tokens or change the bridge. The only minter is the rollup's `L1StandardBridge` proxy, so the supply on Ethereum is exactly as trustworthy as that proxy and whoever can upgrade it (§16).

**Observed on the devnet** (bridge README §4, 1 Dec 2026, real `L1StandardBridge`, `L2StandardBridge`, messengers and portal, public keys): 60 USDvf out and minted on L1 after prove and finalise; 25 back; an amount above the balance refused inside the bridge's `transferFrom`; 10 out with `L1EDSD` paused, failed on L1 and replayed after the unpause; at every step L1 supply equalled the L2 escrow. Gas on the L1 contracts: prove 240,839; finalize 258,627; replay 146,780. Not shown there, and covered by T-l1edsd only: a locked balance offered to the bridge, and a deposit landing while USDvf is paused. **Observed since:** on the redeployed devnet 5,000 USDvf out to `L1EDSD` as part of the demo (supply = escrow = 5,000 after the relay), and on the rehearsal chain on op-contracts v9.0.0 100 out and 40 back (supply 60 = escrow 60; the bridge's mint used 98,462 gas of the 200,000 floor) (§2.4.6).

**Name and symbol on Ethereum** are decided (D-26): "USD Verified (bridged)" / "USDvf". They are the scripts' local default; on a public network the scripts still require them to be given explicitly (`L1_EDSD_NAME`, `L1_EDSD_SYMBOL`). **To be given by the owner before a public deployment** (O-27): the admin, a multisig on Ethereum, the guardian and the admin delay. The bridge deploy script (`script/bridge/deploy-l1-edsd.js`) and the main deployment (`script/lib/deploy.js`, through the same function of `script/bridge/lib.js`) refuse a public deployment without name and symbol, with a zero delay, with an admin that has no code (unless `ALLOW_EOA_ADMIN=1`) or that is the L1 deployer, without a guardian, or with a guardian equal to the admin (T-bdeploy "safety rails (bridgeRefusals)"). **Who pauses `L1EDSD` after deployment.** Until about 20:45 EET both paths granted `PAUSER_ROLE` to the guardian only when the admin was the L1 deployer, which the rails refuse on a public network, so a public deployment ended with no pauser and the grant was left to the admin ("STILL TO DO"); the rehearsal's `L1EDSD` (deployed by the stand-alone script before the change) has no pauser for that reason. **As read at 20:50 EET** (`script/bridge/lib.js` and `deploy-l1-edsd.js` changed at 20:46–20:48, `script/lib/bridge.js` at 20:46, by another work stream): both paths now deploy `L1EDSD` with the L1 deployer as its first default admin, grant `PAUSER_ROLE` to the guardian, and, when the admin is someone else, start the two-step hand-over (`beginDefaultAdminTransfer`) that the admin completes on L1 with `acceptDefaultAdminTransfer` after the delay; a guardian equal to the L1 deployer is refused; the deployer never holds `PAUSER_ROLE`; and the run fails if `L1EDSD` ends without a pauser, on every network. Until the admin accepts, the L1 deployer's key is the default admin of `L1EDSD`, as it is of the L2 contracts until the Safe accepts. This version had not been run on any chain or recorded as tested when read (O-30).

---

## 8. Stream B — energy and certificates

Built on 1 Dec 2026 as the second application on PoV; decisions D-12 and D-13. Reworked the same day after the internal review (§17): devices have validity intervals, the producer is part of what the meter attestor signs, registries and energy programmes are allow-listed, serials have one spelling. Changed again after the second review: the identity of a serial ignores its hyphens (§8.3). Three contracts, none upgradeable:

| Contract | What it is |
|---|---|
| `EnergyLedger(admin)` | The ETT ledger: balances of non-transferable units, 1 unit = 10 kWh. Not an ERC-20. Its admin's only power is to name the energy application, once. |
| `EnergyCertificate(admin)` | ERC-721 certificates of two families, CLE and GRO. Its admin's only power is to name the energy application, once. It has no pause and no burn. |
| `EnergyApplication(gate, ledger, certificate, appId, admin, adminDelay)` | The PoV consumer of the stream, and the only contract that can make the ledger mint or consume, or the certificate contract mint or bind a serial. |

```
meter window ──PoV──▶ ETT units (EnergyLedger, non-transferable, 1 per 10 kWh)
100 ETT units ──────▶ 1 CLE certificate (1 MWh), no registry serial
serial binding ─PoV─▶ a registry serial attached to one existing CLE certificate
carbon claim ──PoV──▶ 1 GRO certificate carrying N whole tCO2
```

**Roles on `EnergyApplication`.**

| Role | Can |
|---|---|
| `OPERATOR_ROLE` | `registerDevice`, `retireDevice`, `setDeviceMaxPower` |
| `PAUSER_ROLE` | `pause` |
| `DEFAULT_ADMIN_ROLE` (admin model of §7; cannot be renounced) | `unpause`, `setMeterSchema`, `setCarbonSchema`, `setSerialBindSchema`, `setRegistryAllowed`, `setRegistryFormat` (until the registry's first serial), `setEnergyProgramme`, role administration |

No role can mint (T-meter "no role lets anyone mint ETT without a verified window").

**Schemas.** The admin chooses which schema of the energy application is in force for each of the three claim types. A schema is accepted only if it is active, is a global fact, and has the fixed fact type and purpose below, so a change of schema can never open a second key space for the same window or serial (T-meter "schemas", "moving to a new schema version keeps every minted window unmintable"). The required roles, the number of attestations and the freshness window belong to the schema and are set by the PoV application owner; the contracts do not fix them. Because the schemas are global, the network admin must have registered both fact types, registered the three (fact type, purpose) pairs, allowed the energy application for the fact types, and approved every attestor key for the fact type it attests (P-20, P-25).

| Claim | Fact type | Purpose | Subject (what attestors sign) | Fact hash |
|---|---|---|---|---|
| Meter window | `keccak256("METER_WINDOW")` | `keccak256("ETT_MINT")` | `keccak256(abi.encode("METER_WINDOW", deviceId, producer, windowStart, windowEnd, kWh))` | `keccak256(abi.encode(deviceId, windowStart, windowEnd))` |
| Carbon claim | `keccak256("REGISTRY_SERIAL")` | `keccak256("GRO_ISSUE")` | `keccak256(abi.encode("CARBON", projectId, vintage, registryId, keccak256(bytes(serial)), tCO2Amount, beneficiary, programmeType))` | `keccak256(abi.encode(registryId, keccak256(S)))`, where `S` depends on the registry's serial format (§8.3): the serial with every hyphen removed in the free format (0, the default) and in format 1; the serial as spelled, hyphens included, in a format n ≥ 2 (`EnergySerial.keyHashFor`) |
| Serial binding | `keccak256("REGISTRY_SERIAL")` | `keccak256("CLE_BIND")` | `keccak256(abi.encode("CLE_BIND", tokenId, registryId, keccak256(bytes(serial)), programmeType))` | same as the carbon claim's |

The subject carries the serial as it was submitted, hyphens included: the attestors sign one spelling, and that spelling is what the certificate stores. The fact hash, like the certificate's own key, ignores the hyphens unless the registry has a fixed format of two or more fields (§8.3). `carbonFactOf(registryId, serial)` and `bindFactOf(registryId, serial)` return it; they are `view`, since they read the registry's format.

The contract builds each claim itself. A submitter supplies the data of the event, the evidence hash and the attestations, never the application, the subject, the schema or the fact hash. In the meter subject, `producer` is the producer this contract has on record for the device; in the binding subject, `programmeType` is the label read from the certificate. Every attestation is also bound by the gate to this contract as consumer (§2.2.1), so evidence made for `EnergyApplication` cannot be used through any other consumer of the energy application (T-ehard "F6 regression: evidence made for the real application cannot be front-run into a second consumer; the real producer keeps its window").

### 8.1 Devices

`registerDevice(deviceId, producer, metadataHash, maxPowerWatts, validFrom, replaces)` (operator) binds a device to the producer that will receive its ETT. The producer can never be changed.

- **Required fields.** `deviceId`, `producer`, `metadataHash`, `maxPowerWatts` and `validFrom` must all be non-zero. Every device therefore has a power bound (`uint64` watts).
- **Validity interval `[validFrom, validUntil]`.** `validFrom` is the commissioning time given by the operator. It may lie in the past and at most one day in the future (`MAX_VALID_FROM_LEAD`). **How far in the past is not bounded by the contract**; it is the operator's responsibility (accepted limit, §17). `validUntil` is 0 while the device is in service.
- **Retirement is final.** `retireDevice(deviceId, validUntil)` sets `validUntil` once. It must be at or after `validFrom` and the end of the device's latest minted window, and not in the future (a device registered by mistake with a future `validFrom` can be retired with an empty interval). A retired device cannot be reactivated or reconfigured. Windows that lie inside the interval can still be submitted after retirement; nothing ending after `validUntil` can ever be minted.
- **No temporary suspension.** `setDeviceActive` no longer exists. To take a device out of service for a while, retire it and register a successor; the time in between belongs to neither id and can never be minted. To stop a compromised meter key at once, suspend the attestor in the PoV registry or pause the application.
- **Hand-over.** A successor is registered with `replaces = <old id>`: the old device must be retired, must not already have a successor, and the successor's `validFrom` must be at or after the old device's `validUntil`. The two intervals cannot share a second.
- **Device file.** `metadataHash` identifies the physical device. A hash carried by a device in service cannot be registered again (`MetadataInUse`). Registering the hash last carried by a retired device is a hand-over from that device whether or not `replaces` says so (`replaces` must then be zero or that device, else `ReplacesMismatch`), and the same three rules apply.
- **What the contract cannot know** is that two different device files describe the same meter. An operator can register one physical device under two unrelated files; that remains a matter of trust in the operator (accepted limit, §17).
- `setDeviceMaxPower` changes the bound (non-zero) for windows submitted afterwards; it reverts for a retired device.

(T-meter "devices", "validity interval: a device mints only between its commissioning and its retirement", "hand-over: a device and its successor never cover the same second"; T-estate.)

### 8.2 Meter windows and ETT

`submitMeterWindow(deviceId, windowStart, windowEnd, kWh, prevEntryId, povHash, attestations)` returns `(minted, outcome, entryId)`. Anyone may call it; the units always go to the device's registered producer.

It reverts, before the gate is asked, when: the contract is paused; the device is unknown; `windowEnd ≤ windowStart`; the window is longer than 31 days (`MAX_WINDOW_SECONDS`); the window ends in the future; the window starts before the device's `validFrom` or, for a retired device, ends after its `validUntil`; `kWh` is zero or not a multiple of 10; `kWh × 3,600,000 > maxPowerWatts × windowSeconds`; no meter schema is configured; the hint is wrong; or the window overlaps a minted window of the same device without being exactly that window.

- **Exactly 1 ETT per 10 kWh.** A reading that is not a multiple of 10 is refused; nothing is rounded and nothing is carried over. The meter operator must attest readings in whole tens.
- **The reading and the producer are signed but are not part of the fact.** `kWh` and `producer` are in the subject, so the attestors sign how many units are minted and who receives them; neither is in the fact hash, so a window that has been minted cannot be claimed again with another reading or for another producer (T-meter "the same window with a DIFFERENT, genuinely attested reading is FAIL_DUPLICATE"; T-ehard "producer binding on its own: …").
- **Windows of a device never overlap, in any order of submission.** A window `[start, end)` is accepted when no minted window of the same device shares a second with it; touching boundaries and gaps are allowed; an earlier window can be minted after a later one. The minted windows of a device are kept in a list ordered by start; the submitter passes `prevEntryId`, the entry with the greatest start at or before the new start (0 if none), which `findWindowHint` computes off-chain. A wrong or stale hint reverts and the submission is sent again. (T-meter "overlapping and out-of-order windows", "the hint".)
- **The identical window is answered by the application, not by the gate.** For the exact window of an existing entry (hint: that entry) the contract emits `MeterWindowRejected(…, FAIL_DUPLICATE, "E_WINDOW_ALREADY_MINTED")` and returns without calling the gate. No gate event is emitted and no attestor counter moves, whatever attestations came with the call (T-meter "F4 regression: replaying a successful mint after its attestation expired does not touch the attestor's fail counter"; T-ehard "an exact duplicate never reaches the gate, even one that would answer PASS: no second mint, no call"). The gate's own uniqueness key still stops the same window from being minted through any other route (T-meter "anywhere: a window claimed through another application cannot be minted here").
- **Plausibility.** Every device has a maximum power, and no window may start before `validFrom`. Together these bound what one compromised meter key can mint for a device to its nameplate output from `validFrom` to now (T-meter "plausibility: a device's maximum power bounds its readings", "F2 regression: a device registered a second ago cannot mint its nameplate output back to 1970"). The bound is as good as the `validFrom` and `maxPowerWatts` the operator entered.

If the gate does not return PASS, the call returns `minted = false` and emits `MeterWindowRejected` with the gate's outcome and reason; nothing changes in the application, the ledger or the certificate contract. On PASS the window is inserted in the device's list and `EnergyLedger.mint` records an entry (device, producer, window, kWh, PoV record id) and credits `kWh / 10` units.

ETT units cannot be transferred: the ledger has no transfer, approval or allowance function. A balance rises only through `mint` and falls only through `consume`, both callable only by the energy application.

### 8.3 Certificates

**Registries and serials.** A registry serial is accepted, in `submitCarbonClaim` and in `bindSerial`, only when:

- its `registryId` is on the admin's allow-list (`setRegistryAllowed`; otherwise `RegistryNotAllowed`), so that one registry does not appear under two ids. The admin must list one id per registry; the contract cannot check that. Taking an id off the list stops new serials of that registry and leaves existing certificates as they are;
- the serial is in canonical form (`EnergySerial.isCanonical`, exposed as `EnergyCertificate.isCanonicalSerial`): ASCII `0-9`, `A-Z` and `-` only; 1 to 128 bytes; **a hyphen only between two alphanumeric characters** — none at the start, none at the end, never two in a row. Lower case, whitespace and every other byte are refused (`SerialNotCanonical`, `SerialTooLong`, `EmptySerial`). The chain converts nothing. The conversion of a registry's print-out is an off-chain convention the attestors of that registry must share; `EnergySerial.sol` states it: trim, upper-case, write every separator (whitespace, `/`, `_`, `.`) as `-`, collapse runs of hyphens and drop them at the ends.

**Hyphens do not take part in the identity of a serial** (second review, L-4). The uniqueness key of the certificate contract (`serialKey`) and the PoV fact hash are computed over the serial with its hyphens removed. `ABC-123`, `AB-C123` and `ABC123` are three canonical spellings of one key: the first one used holds it, and the others are refused with `SerialAlreadyUsed` before the gate is asked (and would be FAIL_DUPLICATE, `E_FACT_ALREADY_CLAIMED`, at the gate under the same purpose). Two converters that disagree only about separators therefore still name the same key; a converter that disagrees about an alphanumeric character names another serial. Two consequences to know: in the free format, two serials that differ only in where a hyphen stands (`12-345` and `123-45`) are one key, so a registry whose serials have no fixed field widths must be given a fixed format (below) or must not rely on separators to tell serials apart; and the rejection events `CarbonClaimRejected` and `SerialBindRejected` carry `keccak256` of the spelling submitted, not the hyphen-free key hash, so an indexer cannot group rejections of one serial by that field alone (accepted, §17.6). (T-r2-serial, three tests.)

**Per-registry serial format** (third review, finding 02). The energy application's admin can give a registry a fixed format with `setRegistryFormat(registryId, fieldCount)` (event `RegistryFormatSet`, read with `EnergyApplication.registryFormat(registryId)` and `EnergyCertificate.registryFormatOf(registryId)`):

| `fieldCount` | Serials accepted | Key computed over |
|---|---|---|
| 0 (free; the default for every registry) | any canonical serial | the serial with every hyphen removed (as above) |
| 1 | canonical serials with no hyphen | the serial (the same key as in the free format, since there is no hyphen to remove) |
| n ≥ 2 | canonical serials with exactly n − 1 hyphens, i.e. n non-empty fields | the serial as spelled, **hyphens included**: `AB-1-23` and `AB-12-3` are two units |

A serial that does not fit its registry's format reverts `SerialFormatMismatch(registryId, fieldCount)`, in `EnergyApplication` before the gate is asked and again in `EnergyCertificate` itself when it mints or binds. **The format is locked after the registry's first serial** (a GRO issued or a CLE bound under that registry id): `setRegistryFormat` then reverts `RegistryFormatLocked`, because keys and fact hashes already written under the old format would not match the new one. It is admin-only, refuses a zero registry id, and leaves the allow-list and other registries untouched. `EnergyCertificate.serialKey(registryId, serial)` now reads the format from the application and is therefore `view` (it was `pure`; same selector and arguments); so are `carbonFactOf` and `bindFactOf`.

**Operating rule that follows: set a registry's format before its first serial.** A registry left on the free format keeps the hyphen limit above for good (§17.6). As read at about 20:45 EET the deploy script allows the registries of `ENERGY_REGISTRIES` and sets no format, so every registry of the devnet and of the rehearsal is in the free format; which registries need which format is the owner's (O-32). (T-r3-serial "02: default is unchanged — …", "02: the PoC's attack fails in a registry of format 3 — …", "02: the realistic Verra-style case of the PoC — batch 9344 and batch 93448 are two keys in a 13-field registry, and whoever submits first no longer blocks the other", "02: format 1 accepts no hyphen at all; …", "02: the format is locked after the registry's first serial (GRO issue or CLE bind) — RegistryFormatLocked; …", "02: the certificate contract enforces the format itself (defence in depth): …".)

Accepted limit: a serial that names a range of units is one opaque string. Two different strings whose ranges overlap are two different keys; refusing the second is a duty of the registry attestor, off-chain (T-cert "KNOWN LIMIT (documented): overlapping serial RANGES are different strings; refusing them is the registry attestor's duty"; §17).

**CLE.** `mintCLE(count, programmeType)` consumes exactly `100 × count` ETT from the caller's own balance and mints `count` certificates to the caller (1 to 50 per call, `MAX_CLE_PER_CALL`). Each CLE has `quantity = 100` and names the ledger consumption it came from. It involves no PoV claim: the proof is in the ETT. A CLE is minted without a registry serial. `programmeType` must be zero (unlabelled) or an energy programme on the admin's allow-list (`setEnergyProgramme`; otherwise `ProgrammeNotAllowed`), so a carbon programme or an invented label cannot be put on a CLE. Until a serial is bound the label is declared by the producer, from the allow-list, and confirmed by no attestor. (T-cert "CLE: 100 ETT (1 MWh) per certificate", "F5 regression: a CLE takes only an allowed energy programme or no label; a carbon programme or an invented one reverts".)

**Serial binding.** `bindSerial(tokenId, registryId, serial, povHash, attestations)` attaches an external registry serial to an existing CLE, once, and only after a PASS for exactly that token, that serial and the programme type the token carries. Anyone may submit. It reverts when the registry is not allowed, the token does not exist, is not a CLE, already has a serial or is retired, when the serial is not canonical, when the (registry, serial) pair already belongs to a certificate of either family, or when no binding schema is configured. Because the certificate's label is part of the signed subject, attestations made for a serial of one programme do not bind to a CLE labelled with another: the gate answers FAIL_SIG. A bound CLE therefore carries a label a registry attestor confirmed; an unbound one carries only a declared label. Binding does not change the label. The application emits `CLESerialBound(tokenId, registryId, recordId, programmeType, serial)`. (T-cert "CLE: binding a registry serial is a PoV-verified action", "F5 regression: the registry attests the label when it binds: a serial of one programme does not bind to a CLE labelled with another".)

**GRO.** `submitCarbonClaim(beneficiary, tCO2Amount, programmeType, registryId, serial, projectId, vintage, povHash, attestations)` mints **one GRO certificate per registry serial, carrying `tCO2Amount` whole tonnes**, to the beneficiary after a PASS. This is the decided granularity (D-13 as amended on 1 Dec 2026, §14): one certificate per serial with a quantity, not one certificate per tonne. A holder cannot retire part of such a certificate. The programme type, the amount and the beneficiary are in the subject, so the attestors sign them and a submitter cannot change them (T-cert "GRO: one certificate per attested registry serial", "the programme type is attested: a changed programmeType fails FAIL_SIG, also for a front-runner").

**Serial uniqueness.** A (registry, serial) pair belongs to at most one certificate, of either family, for ever; retirement does not free it. The rule is enforced by `EnergyCertificate`'s own mapping, not by the gate: GRO issuance and CLE binding have different purposes, so the gate's uniqueness keys differ and the gate alone would let one serial back one of each (T-cert "a registry serial is unique across families (EnergyCertificate is the single source of truth)", "F3a regression: letter case, whitespace and punctuation cannot make a second GRO for one registry unit", "F3c regression: the same serial under another spelling of the registry id gets neither a GRO nor a bound CLE"; T-r2-serial "L-4 (across families): a serial bound to a CLE cannot back a GRO under another hyphenation, and a GRO's serial cannot be bound to a CLE under another hyphenation"). The pair is compared by the serial's key: its alphanumeric characters, hyphens ignored, in the free format and in format 1; the serial as spelled in a format of two or more fields. "Unique network-wide" (D-13) therefore holds inside this certificate contract, and per purpose in the gate for any other application the network allows for the `REGISTRY_SERIAL` fact type.

**Trading and retirement.** A certificate transfers like any ERC-721. `retire(tokenId, retirementRef)` can be called by the owner or an approved address; it is permanent, and a retired certificate cannot be transferred, approved or retired again. It is never burned. (T-ecert "trading before retirement", "retire".)

**Pause.** While `EnergyApplication` is paused, `submitMeterWindow`, `mintCLE`, `bindSerial` and `submitCarbonClaim` revert. Certificates still transfer and retire, and the admin and operator can still configure (T-meter "emergency stop"). While the PoV gate is paused, the three entry points that ask the gate revert with `GatePaused`; `mintCLE`, configuration, the verdict on an exact duplicate, transfers and retirement keep working (T-ehard "while the PoV gate is paused").

**Revocation.** Revoking the PoV record of a meter window, a GRO or a binding changes nothing in the ledger or the certificate contract (§2.2.5): the ETT, the certificate and the serial stay. There is no on-chain clawback here either (O-17).

### 8.4 Requirements

| # | Requirement | Source | Today |
|---|---|---|---|
| B-1 | A device (inverter, meter) is registered and bound to a producer. | RM §4.1 | ✅ `EnergyApplication.registerDevice`, `retireDevice`, `setDeviceMaxPower`. T-meter "devices". |
| B-2 | For each meter window that passes PoV, 1 ETT is minted per 10 kWh. The uniqueness key is device + window. | HIW §3.4, §5; DECIDED (D-12) | ✅ `submitMeterWindow`; fact hash = device + window under a global schema. T-meter "meter window: happy path", "the same window cannot be minted twice", "overlapping and out-of-order windows"; T-eledger "mint". |
| B-3 | ETTs are non-transferable. | CODE; DECIDED (D-12) | ✅ `EnergyLedger` has no transfer or approval function. T-eledger "ETT cannot be transferred". [HIW §3.4] calls ETT an ERC-1155; decided (D-12): it is a non-transferable record. |
| B-4 | 100 ETT (1 MWh) are consumed to mint one certificate; consumed ETTs can never be used again. | HIW §3.4; DECIDED (D-13, for the CLE family) | ✅ `mintCLE` → `EnergyLedger.consume`; `ettConsumedForCLE` is always 100 × the number of CLE certificates. T-cert "CLE: 100 ETT (1 MWh) per certificate"; T-einv and T-estate (random sequences keep the conservation invariants). |
| B-5 | A certificate records type, external registry and serial, corridor, evidence hash and source ETTs. The uniqueness key is registry + serial. | HIW §3.4; DECIDED (D-13: the serial is unique network-wide) | ⚠️ Recorded: family, quantity, programme type, registry and serial, the PoV record of the issue (GRO) or of the binding (CLE), the source consumption in the ledger (CLE), first owner, retirement data. Not recorded: a corridor; an evidence hash on the certificate (a GRO's is in `EnergyApplication.getCarbonIssue`, a binding's in its PoV record); individual source ETT entries (units are fungible, so a CLE names a consumption, not windows). Serial uniqueness: ✅ across both families, for allow-listed registries and canonical serials, whatever the hyphenation; T-cert "F3: registry ids are allow-listed and serials have one spelling"; T-ecert "a retired certificate keeps its registry serial occupied"; T-r2-serial. Overlapping serial ranges are not detected (§17). |
| B-6 | Certificates trade on the marketplace: 2% seller + 2% buyer, seller's fee payable in EDM with a $0.50/EDM floor; 50% of fees burned. | HIW §3.6, §5 | ❌ No marketplace contract. Certificates transfer as plain ERC-721 with no fee. |
| B-7 | A certificate can be attached to a trade milestone's receipt. | HIW §2.3 | ❌ |
| B-8 | Retirement is permanent; a retired certificate cannot be transferred. | HIW §3.4 | ✅ `EnergyCertificate.retire`. T-ecert "retire". |
| B-9 | Revenue split for clean-energy credits: 70% producer, 30% platform. | RM §4.2 | ❌ |
| B-10 | GRO: one carbon certificate per registry serial, carrying N whole tonnes, on its own attestation. | DECIDED (D-13 as amended 1 Dec 2026) | ✅ `submitCarbonClaim`. T-cert "GRO: one certificate per attested registry serial". |
| B-11 | A CLE gets an external registry serial only through a PoV-verified binding, once. | BUILT | ✅ `EnergyApplication.bindSerial` → `EnergyCertificate.bindSerial`. T-cert "CLE: binding a registry serial is a PoV-verified action". |
| B-12 | A certificate's programme type (REC, SREC, GO, VCU) can be relied on. | DECIDED (D-13: "may carry a programme type") | ⚠️ GRO: attested at issue (T-cert). CLE with a bound serial: attested at binding (T-cert "F5 regression: the registry attests the label when it binds…"). CLE without a serial: declared by the producer from the admin's allow-list of energy programmes, confirmed by no attestor. Whether a given CLE's label is confirmed is readable on-chain: `bindRecordId` is set. |
| B-13 | A device cannot mint more energy than its maximum power sustained over the window; a window is at most 31 days, has ended and lies inside the device's validity interval. | BUILT | ✅ T-meter "plausibility: a device's maximum power bounds its readings", "validity interval: …", "meter window: caller errors revert". Every device has a non-zero maximum power. `validFrom` is not bounded in the past (§17). |
| B-14 | Emergency stop and admin model on the energy application. | BUILT (same model as D-17) | ✅ T-meter "emergency stop", "the admin role is handed over in two steps, after the delay given at deployment"; T-ehard "the default admin cannot be renounced or handed to nobody". |
| B-15 | One physical device is never minted twice for the same time, across retirement and hand-over. | BUILT (review, 1 Dec) | ⚠️ Holds for devices linked by `replaces` or by the same device file: T-meter "F1 regression: the hand-over PoC (1,500 kWh physical, 3,000 kWh minted) is impossible in both directions", "a chain of hand-overs keeps every interval apart"; T-estate. Does not hold if the operator registers the same physical device under two unrelated device files (§17). |
| B-16 | Registries and energy programmes are allow-listed by the admin; serials have one canonical spelling, and their identity ignores hyphens unless the registry has a fixed format. | BUILT (review, 1 Dec; second review, L-4; third review, finding 02) | ✅ `setRegistryAllowed`, `setEnergyProgramme`, `setRegistryFormat`, `EnergySerial.isCanonical`, `EnergySerial.keyHash`, `EnergySerial.keyHashFor`. T-r3-serial. T-cert "F3: registry ids are allow-listed and serials have one spelling", "F5: the programme type of a CLE"; T-r2-serial "L-4: the SAME registry unit written with a dropped, doubled, leading or trailing '-' gets no second GRO: …". |

---

## 9. Fees and the EDM burn

### 9.1 FeeRouter

`FeeRouter(admin, adminDelay)` calculates; it holds no funds and keeps no per-order state. It is under the common admin rules of §7: one default admin, two-step hand-over with a delay, not renounceable (`DefaultAdminRequired`). Only the default admin changes fees. The old `admin()`, `transferAdmin` and `acceptAdmin` are gone. `FeeRouter` has no pause.

The arithmetic, `computeFee(baseAmount, rateBps, trancheCap, cumulativeCapBps, orderTotal, feesChargedSoFar)`, is a pure function:

1. `fee = baseAmount × rateBps / 10000`, rounded down. Milestone release (`FEE_MILESTONE`) is 50 bps by default.
2. Per-tranche cap by tranche size (`trancheCap(baseAmount)`): at most $5,000 for a tranche up to $1M, $25,000 up to $5M, $50,000 above. These are constants.
3. Cumulative cap: the order never pays more than `orderTotal × cumulativeCapBps / 10000` in total (150 bps by default for milestone fees). **A cumulative cap is always present.** The setters refuse 0 and anything above `MAX_CUMULATIVE_CAP_BPS` = 1000 (`InvalidCumulativeCap`), and in the arithmetic a cap of 0 leaves no room at all: it never means "unlimited".
4. The fee never exceeds `baseAmount`.
5. `burnShare = fee / 2` rounded down; `treasuryShare = fee − burnShare`. An odd fee gives the extra unit to the treasury. The ratio is the constant `BURN_RATIO_BPS = 5000`.

`feeTerms(corridorId, feeCode)` returns the rate and cumulative cap in force now (the corridor override if one is set, else the global fee; `FeeCodeNotActive` for an unknown code). `quote(...)` applies `computeFee` to the current configuration and is meant for previews.

**What the fee admin can change, and whom it affects.** `setGlobalFee`, `setCorridorOverride` and `clearCorridorOverride` take effect at once, with no timelock. A rate is at most `MAX_RATE_BPS` = 1000 (10%); a cumulative cap is between 1 and 1000 bps. **A change never reaches an order that is already funded**: `TradeSettlement.fundOrder` copies the rate, the cumulative cap and each milestone's per-tranche cap into the order (§7.1), and every later settlement of that order uses the copy. The decided values (0.50%, 1.50%) are the constructor defaults; for orders funded later the admin can set any values within the bounds.

(T-fee "rate", "per-tranche cap", "cumulative cap (measured against the order total)", "regression (review F4): 'no cumulative cap' cannot be configured — 0 is refused, and so is anything above 10%", "fixed terms: feeTerms, trancheCap and the pure computeFee", "access control"; T-mreview "F4: the fee terms of an order are fixed when it is funded".)

### 9.2 BurnReserve: buyback and burn

Decided 1 Dec 2026 (D-7): the burn reserve accumulates USDvf from fees; periodically EDMA buys EDM on the market with it, brings the EDM to L2 and removes it from circulation through a contract that records how much USDvf that covered; the price is the real purchase price; it stops after 400M EDM. **Built as `BurnReserve`. The EDM token it is meant to work with on L2, `L2EDM`, is built as well and lets the reserve burn for real (below). No real EDM has been bridged or burned anywhere.**

`BurnReserve(edsd, edm, admin, adminDelay, maxBuybackAmount, buybackWindow, periodCap, periodLength)`. The constructor requires `maxBuybackAmount ≤ periodCap` and `buybackWindow ≤ periodLength`. It deploys its own `EdmSink`, a contract with no state-changing function. **After deployment the admin must call `setMinEdmPerEdsd`; until then `openBuyback` reverts `PriceBoundNotSet`.**

**How it works.**

1. *Receiving.* The reserve is the address set as `burnReserve` on `TradeSettlement`; the burn share of each fee arrives as a plain USDvf transfer. Anything sent to it counts as received.
2. *Opening a buyback.* The operator calls `openBuyback(edsdAmount, to, ref)`: the USDvf leaves for the off-ramp wallet `to`, and an OPEN buyback is recorded with a deadline `dueAt = now + buybackWindow`.
3. *Closing.* After buying EDM off-chain and bringing it to L2, the operator calls `closeBuyback(id, edmAmount, purchaseRef)`. The call reverts `PriceAboveBound` unless `edmAmount ≥ minEdmFor(edsdAmount)`. Otherwise the contract pulls the EDM from the caller and removes it from circulation, marks the buyback CLOSED, and records the implied price `edsdAmount × 10^30 / edmAmount` (USDvf per 1 EDM, 18 decimals) and the USDvf covered.
4. *Cancelling.* If the purchase does not happen, `cancelBuyback(id, reason)` pulls the whole USDvf amount back from the caller and marks the buyback CANCELLED. There is no partial cancel.

**Where the EDM goes.** `closeBuyback` first calls the token's own `burn(uint256)`, and counts a real burn only if its own balance and the token's total supply both fell by exactly the amount. If the token does not let a holder burn (a standard OP Stack `OptimismMintableERC20` does not), the EDM is moved to the sink, from which nothing can ever move it. `totalEdmBurned` counts both; `totalEdmSunk` and `totalEdmDestroyedInSupply` say which. (T-burn "closeBuyback (bridged EDM → sink)", "closeBuyback (burnable EDM → real burn)", "closeBuyback does not trust the token's burn", "the sink".)

**EDM on L2 is `L2EDM`, with a real burn** (built 1 Dec 2026; reference `script/bridge/README.md`; reviewed in the third round only as far as §17.5 says). The owner's decision D-7(c), as amended, was "a sink now, a native EDM bridge with a real burn before mainnet". What was built is not a bridge of EDMA's own: `L2EDM` is the L2 token for the rollup's standard bridge, minted on a deposit from Ethereum and burned on a withdrawal like any bridged token, **plus `burn(uint256)` and `burnFrom`, with which a holder destroys its own EDM on L2 for good**. With `L2EDM` as its EDM the reserve's close burns in supply and its sink stays empty; `BurnReserve` was not changed. `L2EDM` has no admin, no pause and no upgrade; its bridge, messenger, L1 token and ledger are fixed at construction. It keeps three counters: `totalBurned` (holder burns), `totalBridgedIn`, `totalBridgedOut`. (T-l2edm "the holder's burn", "with the real BurnReserve".)

**What a burn on L2 means for the supply on Ethereum.** Every EDM on L2 is backed by one EDM held by the `L1StandardBridge`. The bridge releases L1 EDM only when it burns L2 EDM itself, for a withdrawal. EDM burned by a holder on L2 can never be withdrawn, so the EDM that backed it stays in the L1 bridge's escrow for ever:

```
L1StandardBridge.deposits(EDM, L2EDM)  ==  L2EDM.totalSupply() + L2EDM.totalBurned()   (+ in transit)
```

The burned EDM is out of circulation on both chains, **but `EDM.totalSupply()` on Ethereum does not fall**: no contract can take tokens out of the bridge's escrow to burn them. (T-l2edm "the consequence: the EDM that backed the burn stays in the L1 bridge and can never be withdrawn", "supply invariant (random deposits, withdrawals and burns)".)

**The burn ledger on Ethereum, and "effective total supply".** `L2EDM.reportBurned(minGasLimit)` — anyone may call it — sends the current `totalBurned` through the rollup's messenger to `L1EDMBurnLedger` on Ethereum (`MIN_REPORT_GAS_LIMIT` = 400,000, D-27, sized for Amsterdam where the first update used 247,525; 150,000 before; measured 70,241 gas inside the ledger on the pre-Amsterdam devnet). The ledger accepts the number only from the `L1CrossDomainMessenger` while it relays a message whose L2 sender is `L2EDM`, keeps the highest value received (`burnedOnL2`), and refuses a value above what the L1 bridge holds for the pair (`BurnedExceedsEscrow`). It has no owner; its one privileged action is `setL2Token`, once, by its deployer — `msg.sender` of the constructor. **It must therefore be deployed directly by the account that will call `setL2Token`, in a plain CREATE transaction, not through a factory** (a CREATE2 deployer, the Safe singleton factory, a multisig's batched create): deployed through a factory, the factory is its deployer, generally cannot call `setL2Token`, and the ledger can never be bound (third review, concern; documented in `L1EDMBurnLedger.sol`, constructor unchanged for ABI stability). The deploy scripts deploy it from the L1 deployer's key and call `setL2Token` from the same key right after (`script/bridge/lib.js`). It exposes:

- `burnedOnL2()`: EDM burned on L2, as last reported;
- `effectiveTotalSupply()` = `EDM.totalSupply()` on Ethereum − `burnedOnL2`: **the supply that can still circulate, as far as Ethereum has been told**;
- `escrowed()` and `escrowedNotBurned()`.

"Effective total supply" is therefore a number published by a ledger, not the token's `totalSupply()`. It lags L2 by one reported and relayed message (7 days on a public network, §2.4.6), it never overstates what was burned, and it is "for ever" only as long as the `L1StandardBridge` proxy is not upgraded to release the escrow — the same trust every bridged balance already rests on. Explorers and data sites show 500M unless they are told to subtract the ledger. (T-l2edm "mirroring the counter to Ethereum (L1EDMBurnLedger)".)

**The three options for making the burn visible on Ethereum**, from the bridge README §2:

| Option | How | For | Against |
|---|---|---|---|
| **1. Escrow-locked counts as burned, and the number is published (built)** | `L2EDM.totalBurned`, `reportBurned`, `L1EDMBurnLedger` | Works with any EDM on Ethereum, including one without a burn function. Nothing new to trust: only the canonical bridge and messenger. A burn is final on L2 without any L1 transaction. | `totalSupply()` on Ethereum still reads 500M. "For ever" rests on the bridge proxy not being upgraded. |
| 2. A bridge pair of EDMA's own for EDM, whose L1 side holds the escrow and burns on a proven L2 burn message | not built | `totalSupply()` on Ethereum really falls. | Needs a public `burn` on the L1 token. A second bridge to write, audit and operate, holding all bridged EDM under EDMA's own code; no bridge interface or indexer knows it; EDM already bridged through the standard bridge would be a different L2 token. |
| 3. Burn by withdrawal: `L2EDM.burn` withdraws the tokens through the standard bridge to a small L1 contract that calls `EDM.burn` | not built; described as a change of about 40 lines in `L2EDM.burn` plus the L1 burner | `totalSupply()` on Ethereum really falls, with the canonical bridge only. | Needs a public `burn` on the L1 token (otherwise the burner is only a sink on Ethereum). Every burn costs a prove and a finalize on Ethereum and is complete there only after the withdrawal delay; if nobody finalises it degrades to option 1. |

(A fourth, changing the L1 token so that its `totalSupply()` subtracts the ledger, is possible only if the L1 token is upgradeable or not yet final; it is deployed.)

**Option 1 is built because it is the only one that does not depend on a fact this repository does not contain: whether EDM on Ethereum can be burned by a holder.** The choice between 1 and 3 is the owner's and depends on facts about the L1 EDM token that the owner must supply (O-26): is `burn(uint256)` public; does it have 18 decimals (`BurnReserve` requires it); is there a fee on transfer or a rebase (the standard bridge supports neither); is it a proxy, and who can upgrade, mint, pause or blacklist (a paused or blacklisted bridge address would freeze every deposit and withdrawal). If option 3 is chosen it must replace option 1 **before** `L2EDM` is deployed on a public network, because the token is immutable. `script/bridge/deploy-edm.js` prints whether the L1 token's bytecode contains the `burn(uint256)` selector, as a first hint only.

**Observed on the devnet** (bridge README §4, real bridge contracts, a stand-in L1 token with 500M supply): 1,000 EDM deposited, 400 burned on L2, 100 withdrawn, the counter reported and relayed. Result: L2 supply 500, `totalBurned` 400, L1 escrow 900, ledger `burnedOnL2` 400, `effectiveTotalSupply` 499,999,600, L1 `totalSupply` 500,000,000. The `L2EDM` of that run was built with a report floor of 100,000 gas; the constant was then raised to 150,000 and, for Amsterdam, to 400,000 (D-27). **Observed since** (§2.4.6): on the redeployed devnet `BurnReserve` was deployed on `L2EDM`, the demo burned 1,000 EDM in supply and the report reached the ledger (70,241 gas inside it); on the rehearsal chain (op-contracts v9.0.0) 312.5 EDM were burned in supply and the keeper carried the report (70,285 gas inside the ledger, floor 150,000 then; 247,525 on the post-Amsterdam L1). The rehearsal had to top the reserve up to the smallest buyback first (O-12).

**The cap, and the close that reaches it.** `BURN_CAP` = 400,000,000 EDM (500M supply minus the 100M floor). `totalEdmBurned` never exceeds it. The close that reaches it burns only the EDM that still fits and pulls only that; the buyback's USDvf is covered in the same proportion (`edsdAmount × edmBurned / edmBought`, rounded down, recorded as `edsdCovered`), and **the uncovered USDvf is pulled back from the caller in the same call** (`BuybackRemainderReturned`). Without that USDvf approved, the close reverts and nothing is burned. The price bound applies to this close too. Afterwards nothing can be opened or closed; buybacks still open can only be cancelled; and the admin can move the reserve's remaining USDvf to a treasury address with `sweepAfterCap`. The reserve's counter counts EDM removed through this contract only; `L2EDM.totalBurned` counts every holder burn. (T-burn "the supply floor (BURN_CAP)"; T-blimits "the close that reaches BURN_CAP covers only what it burns".)

**Stray EDM.** EDM sent to the reserve directly is removed by `burnStray`, which anyone may call. It counts towards the cap and covers no USDvf. (T-burn "burnStray".)

**Limits on the operator.**

| Limit | Value | Set by |
|---|---|---|
| Price bound (`minEdmPerEdsd`) | least EDM base units (18 decimals) a close must bring per whole USDvf taken out; unset (0) at deployment, and then no buyback can be opened; once set it cannot be set back to 0. The bound in force at the close applies, also to buybacks already open. `minEdmFor(edsdAmount) = ceil(edsdAmount × minEdmPerEdsd / 1e6)` | admin, `setMinEdmPerEdsd` |
| Period cap (`periodCap`, `periodLength`) | most USDvf that all buybacks opened within any `periodLength` seconds may take out. A buyback counts from the moment it is opened until it is `periodLength` old, whether it is open, closed or cancelled. `periodLength` is 1 hour to 365 days; the cap is never zero. A new limit looks back: buybacks already opened count against it | admin, `setPeriodLimit` |
| Buybacks per period (`MAX_BUYBACKS_PER_PERIOD`) | 64 (constant); `openedInPeriod()` reads the count | — |
| **Least USDvf one buyback may take (`minBuybackAmount()`)** | `ceil(periodCap / 64)`; less reverts `BuybackTooSmall`. It follows `periodCap`. 64 buybacks of the smallest size already add up to the cap, so the count limit cannot be reached with dust (second review, L-3) | follows from `setPeriodLimit` |
| **Outstanding amount** | at every open, the USDvf of the OPEN buybacks plus the new one may not exceed `periodCap` (`OutstandingAboveCap`), whatever the admin did to the limits in the meantime (second review, I-1) | — |
| Most USDvf one buyback may take (`maxBuybackAmount`) | never zero, never above `periodCap` | admin, `setMaxBuybackAmount` |
| Buybacks open at once (`MAX_OPEN_BUYBACKS`) | 8 (constant) | — |
| Deadline of a buyback (`buybackWindow`) | 1 hour to 90 days, never longer than `periodLength` | admin, `setBuybackWindow` |
| Overdue lock | while any buyback is past its deadline, `openBuyback` reverts `BuybackOverdue` until it is closed or cancelled (both stay possible, and the event says `late`) | — |
| Pause | `PAUSER_ROLE` can stop `openBuyback`; closing, cancelling, `burnStray` and `sweepAfterCap` are not affected by the reserve's own pause; only the admin unpauses | — |

**Relations between the limits**, enforced by the constructor and by every setter: `maxBuybackAmount ≤ periodCap` (`MaxBuybackAbovePeriodCap`) and `buybackWindow ≤ periodLength` (`WindowLongerThanPeriod`). Nothing requires `maxBuybackAmount ≥ minBuybackAmount()`: an admin who sets the largest buyback below the smallest closes the reserve.

**`edsdOutstanding() ≤ periodCap`, unconditionally at every open.** Draft 0.6 derived this from the relation between window and period; that derivation failed when the admin shortened the period or lowered the cap while buybacks were open. `openBuyback` now checks it directly. Precisely: the outstanding amount never exceeds the cap in force when the latest buyback was opened; lowering the cap below what is already out pulls nothing back, it only stops new opens. (T-r2-burn `"I-1: edsdOutstanding never exceeds periodCap even when the admin TIGHTENS window and period while buybacks are open — openBuyback reverts OutstandingAboveCap until EDSD came back"`, "I-1: lowering the cap below what is out stops every open (it returns nothing); the allowance reads 0".)

**`periodAllowance()` is exact.** It returns `periodCap − max(withdrawnInPeriod, edsdOutstanding)`, and 0 when that is not positive, when it is below `minBuybackAmount()`, or when 64 buybacks were already opened in the period. A non-zero answer means that an `openBuyback` of any amount from `minBuybackAmount()` up to it passes the period rules. It does not look at `maxBuybackAmount`, the pause, the price bound, an overdue buyback, `MAX_OPEN_BUYBACKS`, the burn cap or the reserve's balance. (T-r2-burn "L-3: periodAllowance is exact — …".)

(T-blimits "deployment and the admin's setters", "the price bound (F1)", "the period cap (F1, F2)"; T-r2-burn "L-3: an operator can no longer shut the reserve with 64 dust buybacks — …"; T-burn "the bound on a single buyback (maxBuybackAmount)", "the deadline of a buyback (buybackWindow) and the overdue lock", "pause", "openBuyback".)

**When USDvf is paused.** `openBuyback`, `cancelBuyback` and `sweepAfterCap` move USDvf and revert while the USDvf token is paused. `closeBuyback` and `burnStray` move only EDM and keep working, except the cap-reaching close that has USDvf to return. **The deadline clock does not stop during a USDvf pause**, so a buyback can become overdue while it cannot be cancelled. Being overdue has two effects only: it blocks `openBuyback`, which the USDvf pause blocks anyway, and it sets the `late` flag of the eventual event. There is no penalty, and the buyback is resolved normally after the unpause. A monitor that sees `late` should compare `dueAt` with the `Paused` and `Unpaused` events of `EDSD`. (T-blimits `"EDSD paused (F3): what the reserve can and cannot do, and the deadline clock"`.)

**Who is trusted for what, and the worst case.** Nothing on-chain can force the operator to come back, and there is no price oracle. With the limits unchanged, a dishonest or compromised operator can do exactly three things:

- *Trade at the worst allowed price.* In any `periodLength` seconds it can take out at most `periodCap` USDvf, and for every USDvf it does not return it must burn at least `minEdmPerEdsd / 1e6` EDM. Its gain per period is at most `periodCap × (1 − bound price / market price)`: the gap between the admin's price bound and the market price, never the whole amount. (T-blimits "trading at the worst allowed price: per period at most `periodCap` leaves, and each `EDSD` kept costs the full bound in burned EDM".)
- *Not come back.* `edsdOutstanding()` never exceeds `periodCap`, so it can walk away with at most `periodCap`, once. After that the overdue buyback blocks every further open until an operator returns that USDvf with `cancelBuyback` or covers it with `closeBuyback`. (T-blimits "not coming back: the operator walks away with at most `periodCap`, once, and the reserve then stays shut"; T-r2-burn "I-1: …".)
- *Use up a period's cap without buying anything* (accepted limit, §17.6). A buyback counts against the period cap from the moment it is opened and gives nothing back when it is cancelled; that is what stops cancel-and-reopen from keeping USDvf out. The other side of it: an operator can open buybacks of legal size up to the cap and cancel each at once. It loses nothing and gains nothing, the USDvf is back in the reserve, and no further buyback can be opened until those have aged out of the period. The reserve is shut for one period, at the cost of gas. The remedy is the admin's: revoke the operator. (The mechanism is shown by T-blimits "closing or cancelling gives nothing back within the period"; no test asserts the shut-out as such.)

The attack the review found — draining the whole reserve for a few wei of EDM — now fails (T-blimits "regression (review F1, was HIGH): the reserve can no longer be drained for a few wei of EDM", "regression (review F1, second PoC): a 1-wei close no longer lifts the overdue lock", `"regression (review F2): cancel-and-reopen can no longer keep EDSD out of the reserve past its deadline"`). The random-sequence test T-mstate checks after every step that no span of `periodLength` saw more than `periodCap` leave, that the outstanding amount never passed the cap and that every close met the price bound.

Two consequences to know:

- The protection is as good as the price bound. A bound set far below the market price leaves a wide gap. The admin sets it by hand; nothing updates it when the market moves.
- **There is no write-off path.** If an operator absconds with an open buyback, the reserve stays shut for withdrawals until somebody holding `OPERATOR_ROLE` returns or covers that exact amount. No function lets the admin declare the buyback lost and reopen the reserve (accepted limit, §17).

Others who are trusted: *the admin* sets the limits, including the bound for buybacks already open, grants the operator and pauser roles with immediate effect, unpauses, and sweeps after the cap; it must be a multisig. *The settlement admin* decides whether fees reach this contract at all: `TradeSettlement.setBurnReserve` can point the burn share at any address. *The EDM token* is not trusted: a burn that claims success without burning, or a transfer that delivers less than asked, is detected (T-burn "closeBuyback does not trust the token's burn").

**Accounting.** `totalEdsdReceived = balance + outstanding + covered + swept`; `totalEdsdWithdrawn = outstanding + covered + returned`, where `returned` is the USDvf of cancelled buybacks plus the uncovered part of the cap-reaching close. USDvf of a buyback must come back through `cancelBuyback`; sent back by a plain transfer it counts as newly received and the buyback stays outstanding. (T-burn "receiving", "random sequences keep the books straight", and the integration test "a real settlement's burn share lands in the reserve and can be bought back"; T-mstate.)

### 9.3 Requirements

| # | Requirement | Source | Today |
|---|---|---|---|
| F-1 | Milestone release fee: 0.50% of the tranche. The "0.6–1.2% per deal" of [RM §4.3] is superseded. | HIW §3.3, DECIDED (D-6) | ✅ 50 bps by default, collected in USDvf at release. T-fee "rate"; T-trade "settle: happy path". |
| F-2 | Per-tranche fee cap by size: $5k up to $1M, $25k up to $5M, $50k above. | CODE, DECIDED (D-6) | ✅ `CAP_TIER1_MAX`, `CAP_TIER2_MAX`, `CAP_TIER3_MAX` (constants); fixed per milestone at funding. T-fee "per-tranche cap"; T-mreview "the per-tranche cap is fixed per milestone, by the size of its tranche". |
| F-3 | Cumulative cap per order: 1.50% of the order total. | CODE, DECIDED (D-6) | ✅ Measured against the order total, never absent, fixed per order at funding. T-fee "cumulative cap (measured against the order total)"; T-mreview "the cumulative cap that binds is the one fixed at funding". At the default rate, fees total 0.50% of an order, so the cap binds only under a higher rate. |
| F-4 | Corridors can override rates. | CODE | ✅ `setCorridorOverride`, rate at most `MAX_RATE_BPS`, cumulative cap 1 to `MAX_CUMULATIVE_CAP_BPS`; a 0 bps rate means no fee in that corridor. T-fee "corridor overrides". |
| F-5 | Half of every fee goes to the treasury, in USDvf. | CODE, DECIDED (E-5) | ✅ `treasuryShare` to `TradeSettlement.treasury`. T-fee "split"; T-trade "fees go to the treasury and burn reserve set at the time of settlement". |
| F-6 | Half of every fee is burned in EDM (I-5), in aggregate over time: reserve → buyback → burn (D-7). | HIW, DECIDED (D-7) | ⚠️ All three steps exist as code: the fee half is set aside (T-trade), `BurnReserve` records buybacks and removes EDM from circulation at no worse than the admin's price bound (T-burn, T-blimits), and with `L2EDM` the removal is a real burn on L2 (T-l2edm "with the real BurnReserve"). Tested with mock tokens and a model of the bridge; on the devnet the token's burn and the ledger were shown with a stand-in L1 token. No real EDM has been burned. The buyback itself is an off-chain action that nothing on-chain forces to happen. On Ethereum the burn shows in `L1EDMBurnLedger`, not in the token's `totalSupply()` (§9.2, option 1). |
| F-7 | Burns stop when 400M EDM have been burned: the floor is measured as 500M minus cumulative burned, by a counter in the burn contract (D-7). | CODE, RM, DECIDED (D-7) | ✅ `BURN_CAP`, `totalEdmBurned`, `remainingBurnCapacity`, `SupplyFloorReached`. T-burn "the supply floor (BURN_CAP)"; T-blimits "the close that reaches BURN_CAP covers only what it burns". |
| F-8 | Fee for third-party use of PoV: none in this phase. | DECIDED (D-19) | As decided: none is charged. |
| F-9 | The buyback operator's access to the reserve is limited in amount, time and price, and can be stopped. | BUILT (review, 1 Dec; second review, L-3 and I-1) | ✅ The limits of §9.2: price bound, rolling period cap, largest and smallest buyback, outstanding ≤ cap at every open, deadline with overdue lock, pause. T-blimits; T-mstate; T-r2-burn. The limits bound the loss per period; they do not remove the trust in the operator, the price bound is set by hand, and an operator can shut the reserve for a period by opening and cancelling (accepted). |
| F-10 | The fee terms of an order cannot change after it is funded. | BUILT (review, 1 Dec) | ✅ `TradeSettlement.fundOrder`, `feeTermsOf`, `trancheFeeCapOf`, event `OrderFeeTermsFixed`. T-mreview "regression (review F4, was MEDIUM): raising the fee to 10% after funding changes nothing for the funded order"; T-mstate. |

Consequence for invariant I-5: it holds in aggregate over time (reserve → buyback → burn), not inside each settlement transaction, and only as far as the operator carries out the buybacks; the price it can pay is bounded by the admin's bound, not by the market. With `L2EDM` "burns" means destroyed on L2 and locked for ever in the L1 bridge's escrow; Ethereum's `totalSupply()` stays at 500M and the ledger publishes the difference.

---

## 10. Governance and administration

Who can do what today. Every row is a single address; whether it is a multisig is decided at deployment, not by the code.

| Role | Where | Powers | Transfer |
|---|---|---|---|
| Network admin | `PoVRegistry.networkAdmin` | register applications, open registration, shared fact types with their application allow-list, their purposes and their approved attestors, network suspension, deactivate an application, revoke any record, set the gate once, set the guardian, pause and unpause the gate | two-step, no delay (`transferNetworkAdmin`, `acceptNetworkAdmin`) |
| Guardian | `PoVRegistry.guardian` | pause the gate | set by the network admin |
| Application owner | `PoVRegistry` per `appId` | schemas, attestors, consumers, revoke the application's records | two-step, no delay (`transferApplication`, `acceptApplication`) |
| Ledger deployer | `OneClaimLedger.deployer` | set the gate once; nothing afterwards | none |
| `EDSD` admin | `DEFAULT_ADMIN_ROLE` on `EDSD` | grant and revoke `CONTROLLER_ROLE`, `REDEEMER_ROLE`, `PAUSER_ROLE`; set the holder verifier; unpause; `reclaimFor` on the locks of a controller that lost its role | two-step with delay; not renounceable |
| Settlement admin | `DEFAULT_ADMIN_ROLE` on `TradeSettlement` | grant and revoke `OPERATOR_ROLE`, `PAUSER_ROLE`; set treasury and burn reserve; unpause | two-step with delay; not renounceable |
| Energy admin | `DEFAULT_ADMIN_ROLE` on `EnergyApplication` | grant and revoke `OPERATOR_ROLE`, `PAUSER_ROLE`; choose the three schemas; set the registry allow-list and the energy-programme allow-list; unpause | two-step with delay; not renounceable |
| Ledger and certificate admin | `EnergyLedger.admin`, `EnergyCertificate.admin` | name the energy application once; nothing afterwards | none (immutable) |
| Burn admin | `DEFAULT_ADMIN_ROLE` on `BurnReserve` | grant and revoke `OPERATOR_ROLE`, `PAUSER_ROLE`; set the price bound, the period cap and length, the buyback bound and window; unpause; sweep after the cap | two-step with delay; not renounceable |
| Fee admin | `DEFAULT_ADMIN_ROLE` on `FeeRouter` | fee rates within `MAX_RATE_BPS`, cumulative caps within 1 to `MAX_CUMULATIVE_CAP_BPS`, for orders funded afterwards | two-step with delay; not renounceable |
| (no separate role) | `PoVExporter` | `setMirror`, once, belongs to the network admin of the gate's registry; nothing afterwards | follows the network admin |
| L1EDSD admin | `DEFAULT_ADMIN_ROLE` on `L1EDSD` (Ethereum) | grant and revoke `PAUSER_ROLE`; unpause. Cannot mint, burn or move tokens | two-step with delay; not renounceable |
| Burn-ledger deployer | `L1EDMBurnLedger` (Ethereum) | `setL2Token` once; nothing afterwards | none |
| Pausers | `PAUSER_ROLE` on `EDSD`, `TradeSettlement`, `EnergyApplication`, `BurnReserve`; on `L1EDSD` on Ethereum | pause that contract | granted by its admin |

"Two-step with delay" is the model of §7; the delay is a constructor argument, the contracts accept zero and refuse more than 30 days. Role grants and parameter changes by an admin take effect at once. `PoVMirror`, `OneClaimLedger` after setup, `EdmSink`, `L2EDM` and `L1EDMBurnLedger` after setup have no privileged caller at all.

Five independent switches stop parts of the protocol on L2: the gate (every verification, every application), `EDSD` (every token movement except reclaim and reject), `TradeSettlement` (create, fund, settle), `EnergyApplication` (the four asset-creating entry points) and `BurnReserve` (opening buybacks). A sixth is on Ethereum: `L1EDSD` (every movement of USDvf there, mints included). In each, the key that stops cannot restart, and the admin that can restart cannot be renounced. `FeeRouter`, `EnergyLedger`, `EnergyCertificate`, `PoVExporter`, `PoVMirror`, `L2EDM` and `L1EDMBurnLedger` have no pause.

**Deployment and keys, as the deploy script arranges them** (`script/Deploy.s.js`, `script/lib/deploy.js`; as read at the time given in §12.1):

- **The operator and the redeemer are keys other than the deployer's.** On a public network, and on any chain whenever the final admin is not the deployer, `OPERATOR_ADDRESS` (operator of `TradeSettlement`, `EnergyApplication` and `BurnReserve`) and `REDEEMER_ADDRESS` (`REDEEMER_ROLE` on `EDSD`) must be given and must not be the deployer; otherwise the script refuses before sending anything. Draft 0.6 recorded that without them the deployer kept those roles after the hand-over (second review, L-5).
- **The deployer retires.** On such a run its last step is to renounce every role it still holds, and the read-back (`verifyWiring`) asserts that it holds no role on any contract and is neither network admin nor application owner, the pending hand-overs excepted and listed. Until the final admin has accepted each hand-over the deployer is still the admin: the hand-over is started by the script and finished by the admin. (T-r2-deploy "L-5: …", two tests.)
- **One guardian for all pauses, and it is a single key.** `GUARDIAN_ADDRESS` receives the registry's guardian role (pausing the gate) and `PAUSER_ROLE` on `EDSD`, `TradeSettlement`, `BurnReserve` and `EnergyApplication`. One key can therefore stop the whole protocol on L2. It cannot restart anything or move anything, and the script refuses a guardian equal to the admin; but it is one key, not a multisig, unless the address given is one. Whether that is wanted, and who holds it, is open (O-16). `L1EDSD` has a guardian of its own on Ethereum.
- The operator is likewise one address for three contracts.

On the devnet every role above is held by public test keys (C-6, §12.1).

| # | Requirement | Source | Today |
|---|---|---|---|
| G-1 | The invariants are hardcoded and cannot be changed by governance. | CODE | ⚠️ The wiring cannot be re-pointed: gate, `EDSD` contract, fee router and application id are immutable in `TradeSettlement`; gate, ledger and certificate in `EnergyApplication`; registry and ledger in the gate; the gate is set once in the registry and the ledger; the application is set once in `EnergyLedger` and `EnergyCertificate` (T-ledger, T-registry "works exactly once", T-eledger and T-ecert "the application is set once, by the admin only, and never to zero"). Admin powers that can still go around the invariants: the `EDSD` admin can grant `CONTROLLER_ROLE` to any address, at once, which could then mint USDvf outside settlement (it could not release or reclaim the locks of `TradeSettlement`; T-mreview "F5: …", "F7 (documented trust model): role grants take effect at once"); an application's owner can register a second consumer, which needs attestations signed for it to create records in that application's space; and whoever admits and approves the attestors — the application owner, and for shared fact types also the network admin — is where the trust of every stream finally sits. T-edsd "access control". |
| G-2 | Tunable parameters change only through a 72-hour timelock within fixed bounds. | CODE | ⚠️ Bounds exist: an admin hand-over delay of at most 30 days; fee rates at most 10% (`MAX_RATE_BPS`) and cumulative caps between 0.01% and 10%, with funded orders unaffected; the buyback window 1 hour to 90 days and never above the period, the period 1 hour to 365 days, the buyback bound never above the period cap, a smallest buyback of one sixty-fourth of the cap, a price bound that cannot be removed once set; a schema's freshness at least 60 seconds and fixed for the schema's life (P-19). There is no timelock on any parameter or role grant: each admin changes its own at once. The delay of the admin model applies to handing over the admin role, not to what the admin does. The old `ParameterStore` (72-hour timelock) was read by no contract and is now in `legacy`; whether the protocol gets a timelock is open (O-15). |
| G-3 | Admin model for the first public version: a multisig (Safe) as admin with two-step transfer; an emergency pause on settlement and USDvf; no upgradeability (a new version is a new deployment and a migration). This supersedes "UUPS proxies" in [PLAN W3–W4]. | DECIDED (D-17) | ⚠️ In the contracts: one default admin with two-step, delayed transfer, not renounceable, on `EDSD`, `TradeSettlement`, `FeeRouter`, `BurnReserve` and `EnergyApplication`; two-step transfer without delay for the network admin and application owners; a pause on `EDSD` and `TradeSettlement`, and beyond the decision on the gate, the energy application and the burn reserve; no contract is upgradeable. T-edsd, T-trade, T-fee, T-meter, T-burn, T-gate, T-registry, T-mreview, T-blimits, T-ehard (sections named in §7, §2.2.6, P-24). Not established by the contracts: that any admin is a Safe, or that the delay is non-zero. The deploy script refuses a public deployment with a zero delay or with an admin address that has no code, unless overridden, and without separate operator and redeemer keys (§12.1, §15.3 item 1). In the rehearsal of the testnet launch the admin was a 2-of-3 Safe on the L2, which accepted the hand-over in one transaction after the delay and admitted an attestor (`testnet/README.md` §5, §6.3); its owners were throw-away keys. No Safe with real owners exists; on the devnet every admin is one public test key. |
| G-4 | Internal adversarial review runs continuously; an external audit is booked and starts when the code is frozen; mainnet waits for the audit. | PLAN W5–W8, DECIDED | ⚠️ Internal: three review rounds were run on 1 Dec 2026 and their findings fixed or accepted, each with a regression test (§17). T-security is the regression suite of the 30 Nov review, extended. External: ❌ no audit has started, none is booked in this repository, and the code is not frozen. The internal reviews do not replace it. |
| G-5 | The PoV core is governed separately from EDMA's own applications, since others depend on it. | PROPOSED | ⚠️ The roles are separate in the code (network admin and guardian; application owners; one admin per application contract). Who holds them is a deployment matter, and no governance process exists. |

---

## 11. EDMA's five original invariants, restated

| | Invariant | In terms of this document | Today |
|---|---|---|---|
| **I-1** | No EMT, no funds | USDvf is released only by a settlement holding a PoV record for that exact milestone (V-3). | ✅ `EDSD.release` is called only from `TradeSettlement.settle`, after the gate returned PASS for that milestone's subject and schema, and no other controller can release its locks. T-security §1, §2, §7, §8; T-trade `"no operator or admin function releases EDSD"`; T-mreview "regression (review F5): …". Subject to the admin powers noted in G-1. |
| **I-2** | One claim | V-2. | ✅ T-security §6; T-gate "one claim". |
| **I-3** | Must fund | E-8, E-9. | ✅ T-security §11. |
| **I-4** | Locked → unlocked only on proof | The only path from locked to unlocked USDvf is a PASS for that milestone (V-1, V-3). | ✅ T-security §10 and §12 (accounting invariant under random sequences); T-edsd "randomised invariant test". The other exit from locked is `reclaim`, which burns. Subject to G-1. |
| **I-5** | 50% of every protocol fee burns EDM | F-6, F-7. | ⚠️ By decision D-7 this holds in aggregate over time (reserve → buyback → burn), not inside each settlement. The fee is charged on terms fixed at funding and split in half (T-trade, T-fee, T-mreview); the burn half reaches a reserve from which EDM is bought back under recorded buybacks bounded in amount, time and price (T-burn, T-blimits). It depends on the operator carrying out the buybacks. With `L2EDM` the EDM is destroyed on L2 and its backing stays locked in the L1 bridge; Ethereum's `totalSupply()` does not fall, and `L1EDMBurnLedger` publishes the difference (§9.2). For a token a holder cannot burn the reserve falls back to its sink. No real EDM has been burned anywhere. |

The energy stream has its own invariants, stated in `IEnergyApplication.sol`, `IEnergyLedger.sol` and `IEnergyCertificate.sol` and checked under random sequences by T-einv: ETT is minted only after a PASS for that device, producer, window and reading; minted windows of a device never overlap and lie inside its validity interval; a device and its successor never share a second; every CLE is backed by exactly 100 consumed units; consumed units never come back; a serial belongs to at most one certificate. T-estate checks the same against an independent model.

---

## 12. Summary: does it do what it should?

| Area | Verdict |
|---|---|
| Chain produces blocks and posts to L1 | ✅ on a local devnet |
| Withdrawal security, real keys | ❌ devnet placeholders; the rehearsal chain had throw-away keys and clocks of seconds |
| Bridged EDM | ⚠️ `L2EDM` built and tested; on the devnet and on the rehearsal chain (op-contracts v9.0.0) deposited through the real bridge, burned in supply by the reserve and the burn reported to L1, with a stand-in L1 token; the real EDM not bridged |
| Public testnet (chain 7410, Sepolia) | ❌ does not exist. Its launch was rehearsed locally end to end on 1 Dec 2026 (`testnet/README.md`); the owner's items are outstanding (implementation plan) |
| PoV gate checks | ✅ every verdict-relevant field is signed, including the consumer; each check tested, including the fact-type check, the network approval of attestors and the active period; one documented residual (post-dated signatures after a network-level lift or re-approval, §2.2.7) |
| PoV as a generic, permanent, bound record | ✅ the record commits to its attestors and carries a format version |
| One claim per fact | ✅ per purpose; shared across applications for allow-listed global fact types, with network-registered purposes and network-approved attestors |
| PoV usable by other contracts on EDMA L2 | ✅ through application registration (admin-only by default) |
| PoV usable from Ethereum | ⚠️ exporter and mirror built and tested against a mock messenger; records, attestor lists up to 16 and revocations delivered on the local devnet and on the rehearsal chain (op-contracts v9.0.0), the revocation there by the keeper; every gas floor holds on both; the mirror fails closed on ambiguous same-block records; **7 days per message on a public network**; nobody operates relayer or keeper as a service |
| PoV usable from other networks | ❌ |
| USDvf as locked-then-free balance in the supplier's wallet | ✅ |
| USDvf redemption | ✅ flow built; holder verification and payout off-chain, as decided |
| USDvf bridge to Ethereum | ⚠️ `L1EDSD` for the standard bridge: built, tested, carried both ways on the devnet and on the rehearsal chain; supply ≤ escrow not broken by the third review; not on a public network; name, symbol and keys on Ethereum to be given by the owner |
| Fee collection | ✅ in USDvf, half to treasury, half to burn reserve; terms fixed per order at funding; a cumulative cap always present |
| EDM burn | ⚠️ buyback reserve built; operator bounded by a price bound, a rolling period cap and a smallest buyback; with `L2EDM` the burn is real on L2 and published on Ethereum by a ledger, while the L1 token's `totalSupply()` stays unchanged (option 1 of three; the owner's choice is open); no real EDM burned |
| Revocation with effect | ✅ as decided: recorded, counted against attestors, visible on-chain; freezing is an operator action; no clawback, in either stream |
| Attestor figures, bond, automatic suspension | ⚠️ pass / fail / reversal counters only; a failing attestation counts once; no latency; no bond; no automation |
| Energy stream | ⚠️ devices with validity intervals, meter windows, ETT, CLE, GRO, serial binding and retirement built and tested, and run on the rehearsal chain; registries and energy programmes allow-listed, with a serial format per registry; an unbound CLE's programme type is only declared; accepted limits in §17; no marketplace, no revenue split, no attachment to trade receipts |
| Receipts | ⚠️ rebuilt on-chain from fixed state; no burn reference; Receipt v1 extras absent |
| Admin model and pause | ⚠️ in the contracts as decided (D-17), on five contracts on L2 and on `L1EDSD`, not renounceable, hand-over delay at most 30 days, plus pauses the decision did not name; role grants and parameter changes have no delay; one guardian key holds every pause on L2; a Safe was used in the rehearsal only; `L1EDSD`'s pauser grant in the deploy scripts changed late on 1 Dec and is untested on a chain (O-30) |
| External audit | ❌ not started. Three internal review rounds were done on 1 Dec 2026 (§17); they do not replace the audit |

The rewrite of 1 Dec supplied the binding the old code lacked: signature to claim (every field signed), record to subject and application, lock to tokens, settlement to payment. The work that followed added the three modules that were decided but missing in draft 0.4 (export, energy on PoV, the burn) and the admin model. The internal review of the same day (§17) then found that several bindings were still too loose — signature to consumer, shared fact to its attestors and purposes, lock to controller, fee to the funded order, buyback to a price, device to time — and each was tightened, with a regression test. Every critical finding of the 30 Nov review (Appendix A) is closed in the code and has a regression test.

The third review (§17.5) closed four smaller gaps — a retired controller's lock could leave an order that could never be closed, hyphen-free keys could merge two real serials, two same-block records could both read VALID on the mirror, and a system contract could be a supplier — and documented how the burn ledger must be deployed.

The second review (§17.4) tightened what the first had left: a suspended key cannot come back, the network's approval has a period, the reserve cannot be shut with dust, a serial is one key whatever its hyphens, the deployer keeps no power, a retired controller's locks can be unwound, and the mirror no longer calls a superseded record VALID.

What is still missing is of five kinds. Not built: a marketplace, export to networks other than Ethereum, attestor bonds, a timelock. Built but not proven outside a Hardhat test or a local chain: everything in §8 and §9.2, the bridge tokens (§7.5, §9.2), the export, the keeper. Accepted limits: §17.6. Open questions that need the owner's word: §15.2, first among them the facts about the EDM token on Ethereum (O-26). Not production-ready: no external audit, no multisig with real owners, no public testnet, nobody operating the keeper, and every role on the devnet held by public test keys.

### 12.1 What is deployed, and what has been observed running

This document was written from the source code, the tests and the records the runs left. Nothing was run for it. The contracts (`packages/contracts/src/**`) were not being changed while it was written. Everything else in this section was **read between 20:40 and 21:00 EET on 1 Dec 2026**; other work streams were still changing a few files (named below with the time of their last change). Read each statement as "as read then", and each file's own header or README as the reference.

- **Tests.** Not run for this draft; the figure is the implementation plan's `TEST-COUNT` line.
- **Devnet** (`deployments/devnet/addresses.json`, `demo-log.json`, `export-max-log.json`, `relay-log.json`, `relay-output.txt`; `devnet/README.md`). Redeployed by `devnet/devnet-reset.sh --demo --relay` with the current contracts: deployment at L2 block 207 (17:41 UTC), the twelve L2 contracts and `PoVMirror` on the devnet L1, and **the bridge tokens in the same run** — a stand-in L1 EDM, `L1EDMBurnLedger` and `L1EDSD` on L1, `L2EDM` on L2 as the EDM of `BurnReserve`; wiring verified with 285 checks. The demo passed its 34 checks (EDM deposited through the bridge, a buyback burning it in supply, 5,000 USDvf withdrawn to `L1EDSD`); the 16-attestor export passed its 5. The relayer then carried nine messages to L1 (three records, three attestor lists, one revocation, the USDvf withdrawal, the burn report) and checked mirror, `L1EDSD` supply and ledger against L2 (§2.4.6). The deploy work stream's independent read-only check of L1 against L2 reported all OK (its completion note, 17:57 UTC). On the devnet the deployer is admin, operator and redeemer (public keys, `deployerRetires: false`), and `L1EDSD`'s guardian holds its pause role.
- **Rehearsal chain** (`testnet/README.md`, changed 20:27). The final run on the final tree (20:03–20:28 EET, 25 minutes from nothing) passed every stage and the whole smoke test (§2.4.6, §3): 12 contracts, 210 wiring checks, the deployer retiring, a 2-of-3 Safe accepting the hand-over, the energy flow, a 16-attestor export, USDvf both ways with `L1EDSD`, a burn of `L2EDM` in supply, the relayer without a shim, the keeper's revocation (92–93 s) and burn report. A development run and a fork-mode run passed the same. In that run `L2EDM`/`L1EDMBurnLedger` and `L1EDSD` were deployed by the stand-alone scripts around a main deployment with `EDM_ADDRESS` = `L2EDM`; the main deployment's own bridge leg ran on the devnet, not there. Clocks were 12 s / 6 s on purpose (§2.4.6). What it could not cover is its §11.
- **Deploy script.** `script/Deploy.s.js` (19:00), `script/lib/deploy.js` (18:51) and `script/lib/bridge.js` (20:46). With `L1_STANDARD_BRIDGE` and the L1 variables one run deploys `L1EDMBurnLedger` and `L2EDM` before `BurnReserve` and `L1EDSD` after `EDSD`, records them in the `bridge` section of the address file and reads them back from both chains. Public-network rails as in §15.3 item 1 and the migration plan §9.2; operator and redeemer required and not the deployer; the deployer renounces every role at the end. The header of `Deploy.s.js` still says that `REDEEMER_ADDRESS`, `ALLOW_EXPORTER_WITHOUT_MIRROR` and the three `L1_EDSD_*` variables are not in the wrapper's pass-through list; `scripts/docker-hardhat.sh` (18:59) passes them through. The `L1EDSD` pauser grant changed at 20:46–20:48 (§7.5, O-30).
- **Relayer** (`script/relay/README.md`, 19:33): both portal generations, the three `--all-pending` sources, the supply and ledger checks (§2.4.6). Its section "What differs on Sepolia" still describes permissioned game type 1 with a 3.5-day game clock and resolution by `op-challenger`, which the rehearsed release does not have (type 5, resolved at creation); its "Contract version" bullet, a few lines further, gives the rehearsed behaviour.
- **Keeper** (`script/keeper/README.md`, 19:21): revocations, burn reports, bridge alerts, `storedStatusOf` (§2.4.7). Two passages still contradict the rehearsal: "Upgrades of the rollup contracts" and the delay table under "What it guarantees, and what it cannot" (§2.4.7).
- **Bridge scripts** (`script/bridge/README.md`, 18:35): its §4 still says the relayer's `--all-pending` "scans only PoVExporter events", and its §8 lists as wanted the changes that the relayer, keeper, deploy script and SDK have since made.
- **SDK** (`packages/sdk/README.md`, 19:15): version 0.5.0, with clients for `L1EDSD`, `L2EDM` and the burn ledger, and the third review's additions (`setRegistryFormat`, `isRetiredController`, `E_LOCK_RECLAIMED`, `SupplierNotAllowed`). Not compiled or tested for this draft.
- **Explorer** (`edma-explorer/README.md`, 19:11): decodes the bridge tokens and the `L2StandardBridge`'s USDvf escrow; `live-check` reads every transaction and log of the deployment. Whether it was run against the redeployed devnet is not recorded in that README.
- **Operations** (`ops/`, being written by another work stream; listed at 20:44, 20:53 and 20:56 EET): `ops/monitoring/` (Prometheus with alert rules and their unit tests, Alertmanager, a blackbox probe, Grafana dashboards, a chain exporter with tests), `ops/runbooks/`, `ops/rpc/` (an nginx configuration for the public RPC, a Compose file, an example environment and a test set-up), and drills in `packages/contracts/test/ops/` (seven drill files and a meta-test of the runbooks) that perform the procedures on the contracts in Hardhat; at 20:56 the runbooks were 34 files: a README, one page per alert, ten emergency and eight routine procedures. Not read beyond file names and the runbook README's opening; nothing in it was run for this draft.
- **Third review.** `packages/contracts/review-poc/round3/` was empty when read; its regression tests are in `test/review3/` (§17.5).

## 13. Contradictions between the existing documents

These are contradictions between the documents and code that existed before the rewrite. The note after each says where it stands now.

1. **One transaction or two per milestone.** [HIW §4.2] says two; the gate pass is defined as same-transaction. (D-2) — *Resolved by the code:* one transaction, `TradeSettlement.settle`.
2. **EMT.** "Escrow Movement Ticket (ERC-721)" in the old README, [HIW], [RM]; "Event/Milestone Token", a plain record, in the old code. (D-8) — *Resolved in the code and the README:* there is no EMT contract; the PoV record plays the role. Decided (D-8): no separate token; "EMT" names the record. [HIW] and [RM] still say ERC-721.
3. **ETT.** "ERC-1155" in the old README and [HIW]; non-transferable custom record in code. "Energy Transition Token" in the old README, "Energy Tracking Token" elsewhere. (D-12) — *Resolved by the code:* `EnergyLedger`, a non-transferable ledger, as decided in D-12. [HIW] unchanged.
4. **The settlement token's name.** "Escrow Digital Settlement Depository" in the old README; a different name in code. — *Resolved:* the name in code was adopted and the README said so; on 2 Dec 2026 the public name became "USD Verified", symbol USDvf (D-26).
5. **USDvf scope.** "Never leaves the rail", "platform-bound" in [HIW] and the old code — superseded by §7.2. — *Resolved by the code:* released USDvf is freely transferable.
6. **Fee level.** 0.50% per milestone [HIW] versus 0.6–1.2% per deal [RM §4.3]. (D-6) — *Decided* (D-6): 0.50% per milestone, as built; the [RM] figure is superseded.
7. **Freshness.** "within 30 min SLA" [HIW §4.2]; 1 hour default in `ParameterStore`; 15-minute minimum in the old `PoVGate`. — *Changed, not settled:* freshness is `maxAgeSeconds` per schema, minimum 60 seconds; the deploy script's shared constants set 3600 for the four trade schemas. `ParameterStore` is retired. The intended value is open (O-7).
8. **Certificate names.** REC/SREC/GO/VCU in code; CLE and GRO in [RM]. — *Decided* (D-13) and built: CLE and GRO are the two families of `EnergyCertificate`; REC, SREC, GO, VCU are programme types. The decision was amended on 1 Dec 2026 to the granularity the code has (one GRO per registry serial).
9. **"Not a general-purpose chain".** [HIW §1.1] versus third parties building on EDMA L2 (L-3). — *Decided* (L-3). Deployment is open to anyone (D-15); applications of the PoV core are approved by EDMA (D-25), which is what the code does.

---

## 14. Decisions taken

The log records what was decided and when. D-27 (gas floors for Amsterdam, 2 Dec 2026) was added in draft 0.10, D-26 (the token's public name, 2 Dec 2026) in draft 0.9. No decision was added between draft 0.6 and draft 0.8 (the open questions of draft 0.8 are O-30 to O-32 and an addition to O-12, §15.2); what changed is how the code stands against D-7(c), D-17 and D-20, recorded in §15.1. Where a decision stands in the code is in §15.1, and where the code departs from one in §15.3; statements about implementation status were removed from this table in draft 0.5 for that reason. Two rows (D-7 and D-13) were amended by later decisions of the same day; the amendment is the row that says so, and the original wording is kept.

| Date | Decision |
|---|---|
| 30 Nov 2026 | USDvf is minted by an EDMA operator role against received funds, with a payment reference. (E-1) |
| 30 Nov 2026 | Locked USDvf sits in the supplier's wallet from the start and cannot be moved while locked. (E-2, E-3) |
| 30 Nov 2026 | On a PoV pass the tranche unlocks; the protocol fee is withheld from it in USDvf. (E-4, E-5) |
| 30 Nov 2026 | Unlocked USDvf is freely transferable on EDMA L2 and bridgeable to Ethereum. (E-6) |
| 30 Nov 2026 | Any verified holder can redeem unlocked USDvf; redemption burns it. (E-7) |
| 1 Dec 2026 | EDMA L2 is built around PoV as its foundation; settlement, USDvf and energy are applications on it. (§1, §2) |
| 1 Dec 2026 | PoV is usable both by third-party contracts on EDMA L2 and from other networks. (§2.3, §2.4) |
| 1 Dec 2026 | Applications bring their own schemas and attestors, registered under EDMA's registry rules. (P-15; conditions P-16 to P-18 proposed) |
| 1 Dec 2026 | Anyone may submit a claim; the verdict must not depend on who does. (D-1, P-2) |
| 1 Dec 2026 | An application verifies and acts in one transaction. (D-2, P-8) |
| 1 Dec 2026 | Attestors sign everything that affects the verdict. (D-3, P-3) |
| 1 Dec 2026 | A failed claim is recorded, not reverted. (D-16, P-9) |
| 1 Dec 2026 | The conditions on applications bringing their own attestors are confirmed: scoped trust, every record names its application, network-level floor. (P-16, P-17, P-18) |
| 1 Dec 2026 | Implementation started with defaults for D-24 (shared or local uniqueness, per schema), D-4 (key = fact + purpose) and D-21 (operator reclaim). All three were confirmed the same day (rows below). |
| 1 Dec 2026 | **D-24** One-Claim ledger: chosen per schema; shared only for applications the network allowed for that fact type; otherwise local to the application. Confirmed as built. (P-5, P-20) |
| 1 Dec 2026 | **D-4** Uniqueness key: fact + purpose. Confirmed as built. (§2.2.3) |
| 1 Dec 2026 | **D-23** The uniqueness key of a revoked record stays spent. Confirmed as built. (§2.2.5) |
| 1 Dec 2026 | **D-25** Applications are approved by EDMA (the network admin). The open-registration switch stays available for later. Confirmed as built. (L-4) |
| 1 Dec 2026 | **D-21** The operator can reclaim locked USDvf at any time while the milestone is unsettled; the tokens are burned and the refund is made off-chain with a recorded reference. Confirmed as built. (§7.2) |
| 1 Dec 2026 | **D-9** Full funding only, in one step. No partial funding or top-up in this version. Confirmed as built. (E-9) |
| 1 Dec 2026 | **D-6** Fee: 0.50% per milestone, with the per-tranche caps and the 1.50% cumulative cap on the order total. Confirmed as built. The "0.6–1.2% per deal" of the roadmap is superseded. (F-1 to F-3) |
| 1 Dec 2026 | **D-22** A verified holder is checked off-chain by EDMA at redemption. The on-chain verifier hook stays unset. Holding and transferring USDvf is unrestricted. Confirmed as built. (E-6, E-7) |
| 1 Dec 2026 | **D-7** EDM burn. (a) Source: periodic buyback. The burn reserve accumulates USDvf from fees; periodically EDMA buys EDM on the market with it, brings it to L2 and burns it through a contract that records on-chain how much USDvf the burn covered. (b) Price: the real purchase price; the $0.50/EDM floor does not apply. (c) Burned on L2: the bridged EDM is destroyed on L2 and the original stays locked forever in the L1 bridge; L1 totalSupply still reads 500M. *[(c) amended later the same day: see the row "D-7(c) amended" below.]* (d) The 100M floor is measured as 500M minus cumulative burned (burning stops after 400M burned), tracked by a counter in the burn contract. Consequence: I-5 holds in aggregate over time (reserve → buyback → burn), not inside each settlement transaction. (§9, I-5) |
| 1 Dec 2026 | **D-8** EMT: no separate token. The PoV record of the milestone, plus the stored receipt, is the EMT. Documents use "EMT" as the name of that record. Confirmed as built. (§5, §7.4) |
| 1 Dec 2026 | **D-12** ETT stays a non-transferable record, minted only through a PoV energy application: an attested meter window mints exactly 1 ETT per 10 kWh; uniqueness key = device + window. (§8) |
| 1 Dec 2026 | **D-13** Certificates: two families. CLE (clean energy, 1 per MWh = 100 ETT consumed) and GRO (carbon, 1 per tCO2, on its own attestation). Each certificate may carry a programme type (REC, SREC, GO, VCU) and an external registry serial that is unique network-wide. (§8) *[GRO granularity amended later the same day: see the row "D-13 amended" below.]* |
| 1 Dec 2026 | **D-10** Revocation and paid tranches: no on-chain clawback; paid tranches stay paid; a revocation counts against the attestors; the operator can freeze unpaid milestones. Revocation is by the application owner or the network admin. Confirmed as built. (A-9, A-10, §2.2.5) |
| 1 Dec 2026 | **D-11** Attestor bond: not in this phase. (P-13) |
| 1 Dec 2026 | **D-14** Orders are created and funded only by the EDMA operator; the schedule is fixed at creation. Confirmed as built. (A-3) |
| 1 Dec 2026 | **D-15** Contract deployment on EDMA L2 is open to anyone (standard OP Stack). The restriction lives in the PoV core (approved applications). (L-3) |
| 1 Dec 2026 | **D-17** Admin model for the first public version: a multisig (Safe) as admin with two-step transfer; an emergency pause on settlement and USDvf; no upgradeability (a new version is a new deployment and a migration). (G-3) |
| 1 Dec 2026 | **D-19** Fee for third-party use of PoV: none in this phase. (L-5, F-8) |
| 1 Dec 2026 | **D-20** Export to other networks: a native OP Stack message to Ethereum first. An L2 contract sends records and revocations to a mirror contract on L1; other networks later. (§2.4) |
| 1 Dec 2026 | Testnet: the public testnet settles on Sepolia, with an up-to-date OP Stack and properly configured fault proofs. (§3) |
| 1 Dec 2026 | Security: internal adversarial review runs continuously from now; an external audit is to be booked and starts when the code is frozen; mainnet waits for the audit. (G-4) |
| 1 Dec 2026 | Chain ids: **7410 for the public testnet, 7411 for mainnet.** 741 is registered to another network in `ethereum-lists/chains` ("Vention Smart Chain Testnet"; checked 1 Dec 2026, when 7410 and 7411 had no entry). The local devnet stays on 741 and is local only; nothing in the contracts hard-codes the id (signatures and record hashes use `block.chainid`). (§1, §3) |
| 1 Dec 2026 (after the internal review) | **D-13 amended.** GRO stays one certificate per registry serial carrying N whole tonnes, not one certificate per tonne. This is what the code does; it is no longer a departure. (§8.3, B-10) |
| 1 Dec 2026 (after the internal review) | **D-7(c) amended.** EDM that is bought back goes to a sink contract on L2 for now. A native EDM bridge with a real burn is to be built before mainnet. (§9.2; pre-mainnet list in the implementation plan) |
| 1 Dec 2026 (after the internal review) | For shared ("global") fact types, attestors must be approved by the network (EDMA) in addition to being admitted by the application, and the purposes of a shared fact type are registered by the network. For an application's own (local) facts, applications bring their own attestors. This limits D-18 for shared facts. (P-25, §2.2.7) |
| 1 Dec 2026 (after the internal review) | A corner case of the mirror is accepted as a known limit: two records of one subject both verified and both revoked in the same L2 block — `PoVMirror.recordOf` returns the lower record id (both are REVOKED). (§2.4.3) |
| 2 Dec 2026 | **D-26** Public name of the settlement token: **"USD Verified"**, symbol **"USDvf"**. The token it is represented by on Ethereum (`L1EDSD`) is **"USD Verified (bridged)"**, with the same symbol "USDvf". Reason: the name must show that the token is derived from the US dollar. This replaces the former public name and symbol (the internal name `EDSD`, and the bridged symbol formed from it). Internal identifiers (contract, interface, function, event and variable names, deployment keys, environment variables, metric names) keep `EDSD` until a later rename, which is to be done before the external audit. The symbol was checked on 2 Dec 2026 against the coins listed by CoinGecko and the tokens traded on DexScreener, with no exact match; CoinMarketCap, centralised exchanges and trade-mark registers were **not** checked. Closes the name-and-symbol part of O-27; see O-9 for the legal point the name raises. (§5, §7.2, §7.5) |
| 2 Dec 2026 | **D-27** Gas floors of messages to Ethereum are sized for the Amsterdam fork (EIP-8037, live on Sepolia since 6 Oct 2026): **floor ≥ 1.5 × the worst case of the L1 target measured on a post-Amsterdam L1**, rounded up. Values: exporter record 2,200,000, status 250,000, attestors 200,000 + 335,000 per attestor (16: 5,560,000), ceiling 10,000,000; `L2EDM` report 400,000; USDvf and EDM bridged to Ethereum 450,000 in scripts and SDK (deposits to L2 stay 200,000). Reason: the old floors (sized before the fork) were below what the targets use on Amsterdam, so a finalizer giving only the floor would make the message fail on L1 — replayable, but an operational hazard, and for a revocation a delay. The floor costs nothing on L2. A later fork that reprices state again means a new measurement (`testnet/smoke/message-gas.js`). Taken in the implementation on the project manager's instruction; replaces the floors listed under O-14. (§2.4.1, §9.2) |

---

## 15. Decisions: where they stand, what is open, where the code departs

Every decision numbered D-1 to D-26 is taken (§14; D-26 on 2 Dec 2026), and four more were taken on 1 Dec 2026 after the internal review. §15.1 records where each stands in the code. §15.2 gives the questions that remain open. §15.3 lists the places where the code does something other than what a decision says.

### 15.1 Decided (all on 1 Dec 2026 unless noted)

| # | Decision | In the code |
|---|---|---|
| D-1 | Anyone may submit a claim. | As built. The application's consumer is the only caller of the gate; the settling and submitting functions of both applications are open to anyone. |
| D-2 | One transaction. | As built (P-8). |
| D-3 | Attestors sign everything that affects the verdict. | As built (§2.2.1). Since the review the signed struct also names the consumer contract (P-27). |
| D-4 | Uniqueness key = fact + purpose. | Confirmed as built (§2.2.3). For shared fact types the purposes are registered by the network (P-25). |
| D-5, D-18 | Decided before draft 0.2 (D-18: applications bring their own schemas and attestors). | D-18 as built (P-15), with the limit decided on 1 Dec 2026 for shared fact types (P-25). |
| D-6 | 0.50% per milestone, per-tranche caps, 1.50% cumulative cap on the order total. | Confirmed as built (§9.1). The rate and the cumulative cap are defaults the fee admin can change within bounds for orders funded later; a funded order keeps its terms; the per-tranche caps are constants. §15.3 item 2. |
| D-7 | EDM burn by periodic buyback, floor by counter. (c) as amended on 1 Dec 2026: bought-back EDM is held in a sink on L2 for now; a native EDM bridge with a real burn before mainnet. | Built as `BurnReserve` (§9.2). **(c): the token that makes the burn real is built and proven on the devnet**: `L2EDM`, used with the rollup's standard bridge, with a holder burn, and `L1EDMBurnLedger` on Ethereum (option 1 of §9.2). It is not a bridge of EDMA's own, and the L1 token's `totalSupply()` does not fall — which is the outcome the original wording of D-7(c) described ("destroyed on L2 and the original stays locked forever in the L1 bridge; L1 totalSupply still reads 500M"). If the amendment's "real burn" was meant to lower the supply on Ethereum, that is option 3 or 2, not what is built. What remains: the owner's choice between option 1 and option 3, which needs the facts of O-26, and the deployment on a public network and on mainnet. With `L2EDM` the sink stays empty; it remains the fallback for a token a holder cannot burn. |
| D-8 | EMT is the milestone's PoV record plus the receipt; no token. | Confirmed as built. The receipt is rebuilt from stored state instead of stored as one struct (§7.4). |
| D-9 | Full funding only, in one step. | Confirmed as built (E-9). |
| D-10 | No clawback; revocation counts against attestors; operator freezes unpaid milestones; revocation by application owner or network admin. | Confirmed as built. The same "no clawback" holds in the energy stream (§8.3), which the decision did not address (O-17). |
| D-11 | No attestor bond in this phase. | Nothing built, as decided. |
| D-12 | ETT: non-transferable record, minted only through a PoV energy application, 1 per 10 kWh, key = device + window. | Built (§8.2). |
| D-13 | Certificates: CLE and GRO families, programme type, network-wide unique registry serial. As amended on 1 Dec 2026: a GRO is one certificate per registry serial carrying N whole tonnes. | Built (§8.3). The GRO granularity is what the code does. A CLE's programme type is allow-listed at mint and attested when a serial is bound (B-12). |
| D-14 | Orders created and funded only by the operator; schedule fixed at creation. | Confirmed as built. |
| D-15 | Deployment on EDMA L2 open to anyone. | Chain property; nothing in these contracts restricts it. |
| D-16 | A failed claim is recorded, not reverted. | As built; the record of a FAIL is an event (P-9). |
| D-17 | Multisig (Safe) with two-step transfer; emergency pause on settlement and USDvf; no upgradeability. | Two-step delayed transfer (delay at most 30 days), non-renounceable admin, pause and no upgradeability: built on `EDSD`, `TradeSettlement`, `FeeRouter`, `BurnReserve`, `EnergyApplication` and `L1EDSD` (§7, §7.5, G-3). Multisig: not established by the contracts; the deploy script requires an admin with code, separate operator and redeemer keys, and a deployer that retires (§10); a Safe was the admin in the rehearsal. §15.3 item 1. |
| D-19 | No fee for third-party use of PoV in this phase. | As decided; the gate charges nothing. |
| D-20 | Export by native OP Stack message to Ethereum first. | Built; tested against a mock messenger; records, attestor lists and a revocation delivered to the L1 mirror on the local devnet, a record on the rehearsal chain (§2.4.6). Revocations are sent by a keeper that exists and is operated by nobody (§2.4.7); §15.3 item 3. On a public network each message takes 7 days. |
| D-21 | Operator reclaim of locked USDvf while the milestone is unsettled. | Confirmed as built; available under every pause. A controller reclaims only its own locks; the admin can reclaim the locks of a controller that lost its role (`reclaimFor`, §7.2). |
| D-22 | Verified holder checked off-chain at redemption; hook stays unset; transfers unrestricted. | Confirmed as built. The admin can set the hook at any time. |
| D-23 | The key of a revoked record stays spent. | Confirmed as built. |
| D-24 | One-Claim per schema: shared for allow-listed applications, otherwise local. | Confirmed as built, enforced at every verification (P-20), with network-approved attestors and registered purposes (P-25). |
| D-25 | Applications approved by EDMA; open-registration switch kept for later. | Confirmed as built. |
| D-26 | 2 Dec 2026: public name "USD Verified", symbol "USDvf"; on Ethereum "USD Verified (bridged)", symbol "USDvf". | The `EDSD` contract's ERC-20 name and symbol are "USD Verified" / "USDvf". `L1EDSD` takes both as constructor arguments; the bridge scripts default to the decided values on the devnet and in rehearsals, and on a public network still require `L1_EDSD_NAME` and `L1_EDSD_SYMBOL` to be given (§7.5). Identifiers keep `EDSD`. |
| — | 1 Dec 2026: for shared fact types, attestors are approved by the network in addition to being admitted by the application, and purposes are registered by the network; for local facts applications bring their own attestors. | Built (P-25). Since the second review the approval has a period (`approvedSince`), and `TradeSettlement` accepts only schemas on shared fact types (A-4). |
| — | 1 Dec 2026: the mirror's `recordOf` tie (two records of one subject, both verified and both revoked within one L2 block) is accepted as a known limit. | Documented in `IPoVMirror.recordOf` and tested (§2.4.3, §17). |

### 15.2 Open

Closed since draft 0.5, kept here by number so references still resolve: **O-1** (fail counters could be inflated by replay — a failing attestation is now counted once, P-12); **O-3** (the allow-list of shared fact types — closed by check 1b, and the remaining concern, that an allowed application could spend a shared fact with keys of its own, is closed by P-25).

Closed or narrowed since draft 0.6: **O-22** (USDvf and EDM across the bridge) is closed as a question of whether and how — both tokens are built and were carried across the devnet's real bridge (§7.5, §9.2); what it left is O-26 to O-29. **O-20** is narrowed: a keeper exists; the question is who operates it and who pays. **O-21** is narrowed further in draft 0.8: every message type, a revocation by the keeper and a 16-attestor list have been carried through the messenger of op-contracts v9.0.0 on the rehearsal chain, with every floor holding; what remains needs a public network. New in draft 0.8: O-30 to O-32, and an addition to O-12. Narrowed in draft 0.9: **O-27** (the name and symbol on Ethereum are decided, D-26); added to O-9: what the name "USD Verified" implies. Part of **O-16** is settled by the deploy script (operator and redeemer are not the deployer; the deployer retires).

**PoV core**

- **O-2. Attestor records cannot be edited, and a suspended key cannot return.** After `admitAttestor`, the roles and the organisation of a key cannot be changed, and a key cannot be admitted twice in one application, even after REVOKED. Since the second review a SUSPENDED key cannot be made ACTIVE again either (§2.2.7). An attestor that gains a role, loses one, changes organisation, or is cleared after a suspension needs a new key. Suspension by an application is thereby a one-way step; is that acceptable to the attestors, or is a different mechanism for a temporary stop wanted?
- **O-4. A schema can be deactivated under open orders.** The application owner can deactivate a schema that funded milestones depend on. Those milestones can then only be cancelled, because a schema is immutable and an order's schedule is fixed. `EnergyApplication` can follow a new schema id (`setMeterSchema` and its siblings); `TradeSettlement` cannot. Is that acceptable, or should an order be able to move to a successor schema?
- **O-5. A spent key cannot be released.** D-23 decides that a revoked record's key stays spent. A wrongful revocation, or a claim that passed with a mistyped subject, therefore burns the fact for good: the subject can be re-verified only with a different fact hash. For a meter window this means the energy of that window can never be minted. Is an exceptional release path wanted, and who would hold it?
- **O-6. How `factHash` is computed.** One-Claim depends on every party hashing the same fact to the same value. The energy application computes its fact hashes on-chain. For trade the contracts take `factHash` as given; the rule for a bill of lading is defined only in off-chain code (`script/lib/evidence.js`, `packages/sdk/src/evidence.ts`). It needs to be specified per fact type. For registry serials the chain now accepts one alphabet only (§8.3); how each registry's notation is converted to it is an off-chain convention that is not written down anywhere.
- **O-7. The freshness window.** [HIW] says 30 minutes; the deploy constants set `maxAgeSeconds = 3600` on the trade schemas; the registry's minimum is 60 seconds. Which value is intended, for trade and for each energy claim? Because schemas are immutable, changing it later means new schema ids.
- **O-23. Who approves attestors and registers purposes for shared fact types, and by what process.** P-25 moved this from the applications to the network admin. The contracts give the power to one address. The criteria for approving an attestor key for `BILL_OF_LADING`, `METER_WINDOW` or `REGISTRY_SERIAL`, and for adding a purpose (which is permanent), are not defined. Part of the process must be the operating rule of §2.2.7: when a key may be compromised, revoke and replace it; do not lift the network suspension and do not restore the approval. Nothing on-chain enforces that rule.

**Control**

- **O-8. Admin powers that go around the invariants.**
  - The `EDSD` admin can grant `CONTROLLER_ROLE` to any address, at once. Such a controller cannot touch another controller's locks (§7.2), but it can mint USDvf outside settlement (§17, money F7; accepted as part of the trust model). Should the role be fixed after setup, or the grant delayed? The reverse step has a rule of its own since the second review: a controller keeps its role until `lockedByController` is zero, and the admin unwinds what is left with `reclaimFor` (§7.2). The rule is a procedure, not a check: `revokeRole` does not refuse while locks are open.
  - An application's owner can register further consumers. Attestations made for one consumer do not count for another (P-27), and for a shared fact type the attestors must be network-approved (P-25), so a second consumer needs attestors who sign for it; with those it can create records in that application's space (G-1).
  - The gate is set once in the ledger and the registry; replacing the gate means a new ledger and registry, which is the "new deployment and migration" of D-17. The migration of spent keys and records is not designed, and a new gate also means a new exporter and mirror.
- **O-14. Choices made during implementation that nobody decided.** Each is tagged [BUILT] above and needs confirming or changing: the pause on the gate and the guardian (P-23); the pause on the energy application and on the burn reserve; the delay on admin transfers and its value per network; the limits on the buyback operator and their values (§9.2), in particular the price bound and the period cap; `MAX_CUMULATIVE_CAP_BPS` = 10%; stray EDM being burnable by anyone and counting towards the cap; the sweep of the reserve's USDvf to a treasury after the cap; serial binding for CLE through PoV (B-11); final retirement instead of temporary suspension of a device, and the one-day lead on `validFrom` (§8.1); the canonical serial alphabet; the 31-day window limit and the mandatory power bound (B-13); the refusal of readings that are not multiples of 10 kWh; the 50-certificate limit per `mintCLE` call; the 2^160 bound on an order total. Added by the third review: the retirement of a controller on its first `reclaimFor`; the predeploy range `0x4200…0000`–`0x4200…07ff` as the set of refused suppliers; per-registry serial formats with their 0 / 1 / n semantics and the lock after the first serial; the mirror failing closed on ambiguous same-block records. Added by the second review and the work of the same day: no reinstatement of a suspended attestor key; the 30-day cap on the admin hand-over delay; the smallest buyback (one sixty-fourth of the period cap); hyphens ignored in the identity of a serial; `TradeSettlement` accepting only schemas on shared fact types; `setMirror` belonging to the network admin; `reclaimFor`; the mirror reporting a superseded record as REVOKED; the deploy defaults of 10,000 USDvf for the largest buyback and the period cap; the custom `L1EDSD` instead of a factory token, and its pause covering mints. (The gas floors and ceiling of the exporter and `L2EDM`'s report floor, formerly listed here, are now sized by D-27.)
- **O-15. Timelock.** [CODE] asked for a 72-hour timelock on tunable parameters (G-2). No contract has one, and `ParameterStore` is retired. Parameter changes and role grants take effect at once (§17, money F7). Is a timelock wanted for fee rates, buyback limits, allow-lists, schema choices and role grants, or is the multisig of D-17 the whole answer?
- **O-16. Who holds each key.** D-17 names a Safe as admin. Open for every network: the signers and thresholds of each Safe; the admin delay (at most 30 days); who the operator and the redeemer are — the deploy script now requires both, and requires that neither is the deployer, but one operator address serves `TradeSettlement`, `EnergyApplication` and `BurnReserve`; and **who the guardian is: the deploy script gives one address the gate's guardian role and every `PAUSER_ROLE` on L2, so one key, which need not be a multisig, can stop everything**. Is one guardian key for all pauses wanted, should it be a multisig, and should the three operator roles be separate keys? On Ethereum: the admin (a multisig there) and guardian of `L1EDSD`. The owner's list for the public testnet names Safes and four operational keys as still to be provided (implementation plan).

**Money**

- **O-9. Legal classification of USDvf.** A freely transferable, redeemable dollar token is a different thing from the "utility/settlement" token [PLAN] assumed for its legal review (§7.2). The legal review has not taken place. It is a condition for mainnet. Since D-26 the token's public name says "USD" ("USD Verified"), which strengthens the need to settle its legal classification, the reserves behind it (O-10) and the terms of redemption (§7.2, O-11) before any public issuance.
- **O-10. Reserves.** How the funds backing circulating USDvf are held and reported. The contract exposes supply figures and proves no reserves (§7.2). Reserves reporting is a condition for mainnet.
- **O-11. Redemption requests have no deadline and cannot be withdrawn by the holder.** Escrowed USDvf waits until the redeemer settles or rejects. Should the holder be able to cancel, or a request expire?
- **O-12. The price bound of the buyback is set by hand.** A close is refused below `minEdmPerEdsd` (§9.2). What remains: who sets the bound, from which price source and how often; what the period cap and length should be on each network (the deploy default is 10,000 USDvf for both the largest buyback and the period cap, which makes the smallest buyback 156.25 USDvf); **whether those defaults are what the owner wants**: the smallest buyback is far above what one order sends to the reserve — in the rehearsal a 1,000 USDvf order paid a fee of 5 USDvf, 2.5 of it to the reserve, so about 63 such orders must settle before the first buyback can be opened, and the smoke test topped the reserve up from the supplier's USDvf to reach it (`testnet/README.md` §5 row J, §10 item 3); the reserve must accumulate before any burn, or the cap must be lower; whether a write-off path is wanted for a buyback whose operator never returns (there is none; §17.6); and whether it is acceptable that an operator can shut the reserve for one period by opening and cancelling buybacks (§9.2; accepted for now).
- **O-13. Orders and milestones have no deadline on-chain.** A funded milestone stays locked until it settles or the operator cancels it. D-21 gives the operator the reclaim; nothing gives the supplier or the buyer a way to force an outcome.

**Energy**

- **O-17. What revocation should do to energy assets.** Revoking the record of a meter window leaves the ETT, and any CLE made from it, in place; revoking a GRO's or a binding's record leaves the certificate and its serial. D-10 decided "no clawback" for paid tranches. Is the same intended for certificates, which third parties buy and retire?
- **O-18. Marketplace, revenue split, attachment to trade receipts** (B-6, B-7, B-9) come from [HIW] and [RM] and are neither decided nor built.
- **O-19. Readings in whole tens of kWh.** The contract refuses any other reading and leaves the carrying of remainders to the meter operator off-chain. Is that acceptable to the attestors and registries involved?
- **O-24. What the device registry is trusted for.** The operator chooses `validFrom` (not bounded in the past), `maxPowerWatts` and the device file, and can register one physical device under two unrelated files (§17). Is a bound on back-dating wanted, or a second party for device registration? Related: overlapping serial ranges are left to the registry attestor.

**Export and chain**

- **O-20. Who operates the keeper, who calls `reportBurned`, and who pays.** A keeper for revocations exists (`script/keeper/`, §2.4.7), needs no privileged role, ran once on the devnet, and on the rehearsal chain delivered a revocation and a burn report. **Nobody operates it.** To decide: who operates the default keeper (EDMA also runs the proposer, without which nothing can be proven); who pays the L1 gas — about 0.55 million gas per revocation on op-contracts v9.0.0 before Amsterdam, about 1.0 million after it (0.43 to 0.62 million on the devnet's older contracts), for records of every application, with no fee in the contracts (D-19); what is promised to L1 consumers, as a number (the 7 days of §2.4.6 plus the keeper's alert thresholds) and for the case of a pause; and the budget policy (the keeper has daily spending limits that hold revocations back when reached). The same questions apply to `L2EDM.reportBurned`, which anyone may call and which the keeper calls after a buyback is closed when `EDMA_KEEPER_REPORT_BURNS=1`: who runs that duty, and who pays for relaying it (about 0.59 million L1 gas per report on op-contracts v9.0.0 before Amsterdam, about 1.18 million after it). An operated keeper for revocations is a condition for mainnet.
- **O-21. The export on the chain it will run on.** Carried through a real messenger with the final contracts: on the devnet (OP Stack contracts of October 2024) records, attestor lists of 1, 2 and 16, a revocation, a USDvf withdrawal and a burn report; on the rehearsal chain (op-contracts v9.0.0, final tree) records with 1 and 16 attestors, a revocation and a burn report carried by the keeper, and a USDvf withdrawal, by the relayer without a shim, with every floor holding (§2.4.6). Not yet exercised anywhere: the replay of a failed message on that release; a challenged or blacklisted game; real withdrawal delays; Sepolia itself.
- **O-22.** Closed; see the note at the top of this section and O-26 to O-29.
- **O-26. The facts about the EDM token on Ethereum, which the owner must supply.** The repository contains only its address (`0xf6fb…5029`) and "500M fixed". Needed before `L2EDM` is deployed on a public network, because they decide between option 1 (built) and option 3 of §9.2 and whether the standard bridge can carry the token at all: is `burn(uint256)` public; are the decimals 18; is there a fee on transfer or a rebase; is the token a proxy; who can upgrade it, mint, pause or blacklist.
- **O-27. Keys of `L1EDSD` on Ethereum, and the name of EDM on L2.** *Name and symbol on Ethereum: decided (D-26, §14): "USD Verified (bridged)", symbol "USDvf"; `L1EDSD` takes both as constructor arguments and they cannot be changed, so a public deployment must pass exactly these.* Still to be given: the admin (a multisig on Ethereum), the guardian and the admin delay of `L1EDSD`; and the name and symbol of EDM on L2 (normally those of the L1 token).
- **O-28. Which EDM option** — 1 as built, or 3 — once O-26 is answered. If 3, `L2EDM` changes before its first public deployment.
- **O-29. Should a paused `L1EDSD` also block mints?** As built it does: while paused nothing moves on Ethereum, and a withdrawal finalised during the pause fails and is replayable after it; the USDvf waits in the L2 escrow. The alternative, mints staying possible during a pause, was not chosen. The built behaviour lets the guardian stop USDvf arriving on Ethereum during an incident on L2; its cost is that honest withdrawals finalised during a pause need a replay.
- **O-30. `L1EDSD`'s pauser after a public deployment.** As the deploy scripts stood until 20:45 EET on 1 Dec 2026, a public deployment of `L1EDSD` (stand-alone or in the main flow) ended with no holder of `PAUSER_ROLE` until the admin Safe on Ethereum granted it; the rehearsal's `L1EDSD` has none. As read at 20:50 EET both paths were changed to deploy with the L1 deployer as first admin, grant the pause role to the guardian and hand the admin role over in two steps, failing the run if no pauser results (§7.5). To decide or confirm: that this is the wanted procedure (the L1 deployer is `L1EDSD`'s admin until the Safe accepts); who the guardian on Ethereum is; and that the changed scripts are tested and rehearsed before launch.
- **O-31. The withdrawal delays (migration plan D5) must be decided before the testnet bootstrap.** With op-deployer v0.9.0 the proof maturity and dispute-game finality delays are flags of `bootstrap implementations` and apply to every chain deployed from those implementations; they cannot be changed afterwards without new implementations. Standard values give 7 days per L2→L1 message (§2.4.6); shorter values are a deliberate, public choice for a testnet. The owner has not decided.
- **O-32. Serial formats per registry.** Which allowed registries get a fixed format (`setRegistryFormat`), with how many fields, before their first serial (§8.3). A registry left on the free format keeps the hyphen-merge limit for good; the deploy script sets no format.
- **O-25. A pause of the rollup's L1 contracts stops revocations.** While the L1 messenger is paused no message reaches the mirror (§2.4.5). The pause is held by the rollup's guardian. On EDMA's own testnet that is an EDMA Safe (migration plan D3); what an L1 consumer should be told to do during a pause, beyond reading `paused()`, is not written down. The same guardian is, in phase 1 of the testnet, the only party that stops a wrong proposal (§2.4.6): what it monitors, and how fast it must act, is not written down either.

### 15.3 Where the code departs from a decision

Removed since draft 0.5 because the decision was changed to what the code does (§14): GRO granularity (D-13), and "destroyed on L2" (D-7(c); the native bridge is now on the pre-mainnet list). Removed because the code changed: the unchecked CLE programme type (now allow-listed, and attested at binding; what remains is in §16).

1. **D-17, multisig.** The contracts cannot tell whether an admin is a Safe, and all admin-bearing contracts accept `adminDelay = 0` ("zero is allowed (devnets)" in their constructors' documentation); they refuse more than 30 days. The check is in the deploy script (§12.1): on any chain other than 741 and Hardhat's 31337 it refuses a zero delay and an admin address without code. That is weaker than "a Safe" in two ways: any contract address passes, and `ALLOW_EOA_ADMIN=1` switches the second check off. During a deployment the deployer key is the admin of everything until the final admin accepts each hand-over; it holds no other role by then (§10). The guardian that holds every pause is one address and need not be a multisig. On the devnet every admin is a public test key. The network admin and application owners of `PoVRegistry` transfer in two steps without a delay.
2. **D-6, the fee can be changed for future orders.** The decided 0.50% and 1.50% are constructor defaults of `FeeRouter`. The fee admin can set any rate up to 10% and any cumulative cap from 0.01% to 10%, at once. A funded order is no longer affected (F-10). If the decision meant fixed values for every order, the code is looser than the decision.
3. **D-20, "sends … revocations".** The exporter can send a revocation and can tell which ones are unsent (`isStatusStale`); the contracts do not make it happen. `PoVGate.revoke` does not call the exporter, and `exportStatus` works only for a record that somebody exported before. A record that was never exported and is then revoked never appears on L1, which is harmless; a record exported while VALID and later revoked stays VALID on L1 until a keeper acts and 7 days have passed on a public network. The keeper is built (§2.4.7); it is off-chain, and nobody operates it (O-20).
4. **Chain ids.** Decided: 7410 and 7411 for the public networks. Neither public network exists, and 7410 is not registered in `ethereum-lists/chains` (the entries are prepared, `testnet/chain-registration/`). `hardhat.config.js` names both; the in-process test network still runs as chain 741. No contract depends on the id, but every off-chain constant does (migration plan §2.3).
5. **C-2 / [HIW] "7-day challenge window".** With the OP Stack release rehearsed for the testnet, the launch game has no challenge: withdrawals wait 7 days, and a wrong proposal is stopped by the guardian, not by a challenger (§2.4.6, C-2). "Properly configured fault proofs" (decision of 1 Dec 2026) is met by phase 1 only in the sense the migration plan gives it (permissioned first, permissionless as phase 2).

---

## 16. Trust assumptions and known limits

What each party can do, and what the system does not protect against. Everything here follows from the code as read on the evening of 1 Dec 2026, after the fixes of the third review.

**Attestors.** A PASS means the attestors a schema requires signed the claim, for this consumer, while they were active. It does not mean the claim is true. Attestors who collude or are compromised can produce a PASS for an event that did not happen, limited by: the schema's roles and its rule of one attestation per organisation; the One-Claim ledger (a fact once, per purpose); freshness; and, for a meter, the device's validity interval and maximum power. There is no bond and no automatic suspension. **The gate knows when an attestation says it was signed, not when it was signed.** Inside an application that cannot be used, because a suspended key never returns. At network level it can: a key that signs during a network-wide suspension, or while its approval for a shared fact type is withdrawn, and post-dates the signature, is honoured after the lift or the re-approval. The protection is a rule for the network admin, not code: revoke and replace a key that may be compromised; never lift or restore for it (§2.2.7). For an application's own (local) facts, whoever admits the attestors — the application owner — holds the trust of that application. For shared fact types the network admin holds it as well: it approves every attestor key and registers every purpose.

**Fail counters.** A failing attestation is counted once, so the counters cannot be inflated by replay. They remain informative only: a genuine attestation that was not used in time can be submitted once by anyone who holds it, latency is not tracked, and nothing acts on the figures.

**Application owner.** Defines schemas, admits and suspends attestors, names consumers, revokes records. It cannot change an existing schema, release USDvf, or mint ETT or certificates directly. For a shared fact type it cannot make its own keys count (P-25) or invent a purpose. It can register a second consumer; that consumer needs attestations signed for it.

**Network admin.** Can stop any application (deactivate it, withdraw its fact-type allowance, pause the gate), suspend any attestor network-wide, withdraw an attestor's approval for a shared fact type, and revoke any record. It decides which keys can attest shared facts and which purposes exist, and it alone can set the exporter's mirror, once. Lifting a network-wide suspension or restoring an approval is its judgement, with the residual above. It cannot create a record, change one, free a uniqueness key, or move tokens. Its role moves in two steps without a delay.

**Guardian and pausers.** Can stop: the gate (every application at once), USDvf, settlement, the energy application, the opening of buybacks; on Ethereum, `L1EDSD`. They cannot restart anything and cannot move anything. **As deployed by the script, the guardian of the gate and the pauser of the four L2 contracts are one address: a single key that can stop the whole protocol on L2.** A stolen pauser key is a denial of service until the admin replaces it and unpauses; because no admin can be renounced and no hand-over delay exceeds 30 days, there is always an admin who can. A paused USDvf freezes every holder's transfers, including third parties', stops bridging out, and stops the reserve from opening or cancelling buybacks. A paused `L1EDSD` freezes every holder on Ethereum and makes withdrawals finalised meanwhile fail until replayed. Whether `L1EDSD` has a pauser at all depends on its deployment (§7.5, O-30).

**Operators.**
- *Trade.* Creates and funds orders, and funding mints USDvf: that the buyer's money arrived is the operator's statement and nothing on-chain checks it. The operator can freeze and cancel, which burns locked USDvf. It cannot release a tranche or take back released USDvf.
- *Energy.* Registers devices and sets their producer, device file, maximum power and commissioning time, and retires them. It cannot mint. It is trusted not to back-date `validFrom` without cause and not to register one physical device under two unrelated device files; the contract cannot detect either (§17).
- *Buyback.* Trusted with the reserve's USDvf between opening and closing a buyback, within limits the admin sets. Worst case with unchanged limits (§9.2): per period, the gap between the admin's price bound and the market price on at most `periodCap` USDvf; or `periodCap` once, by not coming back, after which the reserve stays shut. There is no write-off path for that case. It can also shut the reserve for one period at no cost to itself, by opening buybacks up to the cap and cancelling them.
- *Redeemer.* Burns escrowed USDvf on settling a redemption; whether the holder was paid is off-chain.

**Admins.** Each admin grants its contract's roles, and a grant takes effect at once: the admin delay protects only the hand-over of the admin role itself. In particular the `EDSD` admin can give `CONTROLLER_ROLE` to any address, which could then mint USDvf outside settlement (it could not touch the locks of `TradeSettlement`); the settlement admin can redirect the treasury and burn shares of future fees; the fee admin can change the terms of orders funded later, within 10%; the burn admin sets the buyback limits and the price bound; the energy admin sets the registry and programme allow-lists and the schemas. The `EDSD` admin can burn the locked USDvf of a controller that no longer holds its role (`reclaimFor`), never that of a controller in service, and doing so retires that controller for good; revoking a controller with open locks is itself an admin action that freezes those locks until it is undone or they are unwound. No parameter change has a timelock. An admin cannot be renounced. The contracts cannot tell whether an admin is a multisig; on the devnet none is.

**USDvf is a claim on EDMA.** The token proves no reserves. Redemption, holder verification and refunds after a reclaim all happen off-chain. Its legal classification has not been reviewed (O-9).

**USDvf on Ethereum.** `L1EDSD` is minted only by the rollup's `L1StandardBridge` proxy. Its supply is therefore as trustworthy as that proxy and the key that can upgrade it (on EDMA's own rollup: the L1 ProxyAdmin owner), and as the rollup's proof system, since a withdrawal that mints it is finalised against a proposal (§2.4.6). An EDMA role cannot mint it. It has no blocklist: once USDvf is on Ethereum, the only control is the pause of the whole token. Redemption exists only on L2. Three mistakes of a user lose funds for good and no contract of EDMA's can prevent them (§7.5): a wrong L1 token address when bridging out, and the EDSD contract or the zero address as recipient. The escrowed USDvf on L2 cannot be touched by any EDMA role.

**EDM burned on L2.** A burn through `L2EDM` is final on L2 at once. On Ethereum it is a number in `L1EDMBurnLedger`, at most as current as the last reported and relayed message, and the EDM that backed it stays in the bridge's escrow; "burned for ever" rests on the `L1StandardBridge` proxy not being upgraded to release that escrow. The L1 token's `totalSupply()` does not change. Nothing is known in this repository about what the L1 token's own admin can do (O-26).

**Energy assets.** ETT is as good as the meter-window attestations and the device registry. A GRO's amount, beneficiary and programme type are attested. A CLE's programme type comes from an allow-list of energy programmes; it is confirmed by a registry attestor only once a serial is bound, and **an unbound CLE carries a label that only its producer declared**. Serial uniqueness is exact for canonical serials of allow-listed registries; overlapping serial ranges are not detected. Revoking a PoV record does not remove the ETT or certificate it produced.

**Export to Ethereum.** Delayed by design: a record, and a revocation, reach L1 only after somebody exports them and the withdrawal delay passes — **7 days on a public network with the rehearsed release and standard values**. During that time a revoked record reads VALID on L1, unless a later record of the same subject has arrived. A keeper that sends revocations exists; nobody operates it (O-20), and it cannot shorten the 7 days. While the rollup's L1 messenger is paused nothing reaches the mirror at all, and the mirror gives no sign of it. A consumer on L1 trusts the rollup's proof system and whoever controls the rollup's L1 contracts; in phase 1 of the testnet that proof system is EDMA's proposer key plus a guardian who must blacklist a wrong proposal within the finality delay. `recordOf(appId, subject)` has one documented tie, and a record whose subject has an undelivered same-block sibling reads REVOKED until that revocation arrives (§2.4.3). **The path has been exercised on two local chains whose clocks were seconds and whose keys were public or throw-away**, the second with the OP Stack release the testnet is planned on (§2.4.6); it has not run on a public network.

**Chain.** The devnet (chain 741) is local only, its privileged keys are public, and its withdrawals are not secured. The public testnet (7410) and mainnet (7411) do not exist; the testnet's launch has been rehearsed locally.

**No external audit.** The code has been reviewed internally in three rounds (§17); the third touched the bridge tokens through their invariants and one concern, and no finding or test of it concerns the keeper or the relayer. An internal review does not replace an external audit. Nothing here should hold real value.

---

## 17. Internal adversarial reviews, 1 Dec 2026

**First round.** Three reviews were run on 1 Dec 2026 against the code of draft 0.5 (git commit `d5a5534` on branch `pov-core`): the PoV core with the export, the money contracts (`EDSD`, `TradeSettlement`, `FeeRouter`, `BurnReserve`), and the energy stream. Each finding came with a proof-of-concept test that passed while the flaw existed. The fixes were made the same day; each proof of concept was turned into a regression test that asserts the attack now fails and was moved into the regular suite. §17.1 to §17.3.

**Second round.** Later the same day a second review was run against the fixed contracts (commit `b2d58d7`), aimed at the fixes of the first round and at the deployment. §17.4.

**Third round.** In the evening of the same day a third review was run against the working tree, with the bridge tokens, the keeper and the relayer in its brief. It reported four findings and one concern; §17.5.

**These reviews are internal. They were done by the same project that wrote the code, in one day, and they do not replace the external audit (G-4), which has not started.** The severities of the first round are the reviewers' own, taken from the titles of the proof-of-concept tests; the energy review did not label its findings with a severity, and none is invented here.

"Fixed" means the contract was changed and a regression test exists. "Accepted limit" means the behaviour remains, is documented in the interface, and has a test that states it. Test files are cited by the short names of "How to read this".

### 17.1 PoV core and export

| # | Severity | What it was | Outcome | Regression test |
|---|---|---|---|---|
| F-1 | Medium | The owner of any application allowed for a shared fact type could spend another application's shared fact with attestor keys it admitted itself; revoking its own record left the fact spent for ever. | **Fixed.** For a global schema every attestor must also be approved by the network for the fact type (`setFactTypeAttestor`, check 3b2, `E_ATTESTOR_NOT_NETWORK_APPROVED`). Owner decision of 1 Dec 2026. | T-creview "the owner of an allow-listed application cannot spend another application's shared fact with keys only it admitted → FAIL_SIG / E_ATTESTOR_NOT_NETWORK_APPROVED; the genuine claim then passes"; T-security "14. …" |
| F-2 | Medium | The shared key is (fact type, purpose, fact) and the purpose was free text of each application: a second allowed application got a VALID record for a fact already used, under its own spelling of the purpose. | **Fixed.** Purposes of a shared fact type are registered by the network (`registerFactPurpose`); `setSchema` reverts `SchemaPurposeNotRegistered` otherwise. | T-creview "a second allow-listed application cannot publish a shared schema under its own spelling of a purpose → SchemaPurposeNotRegistered; the fact stays used once"; T-security "15. …" |
| F-3 | Low | An attestation was not bound to a consumer: a second consumer of the same application could take a claim signed for the first; the record named the wrong consumer and the intended one was locked out. | **Fixed.** The signed struct names the consumer (§2.2.1). | T-creview "a second consumer of the same application cannot take a claim signed for the first → FAIL_SIG / E_SIG_INVALID; the intended consumer is not locked out"; T-security "13. …" |
| F-4 | Low | What a key signed while suspended, or before it was admitted, was honoured once the key was active. | **Fixed.** `activeSince`, check 3g2, `E_SIGNED_WHILE_INACTIVE`. The second review found the fix incomplete against post-dated signatures and replaced reinstatement by "new key" (§17.4, L-1). | T-creview "what a key signed while SUSPENDED by the application never counts: the key cannot be reinstated (round 2, L-1); the organisation returns with a new key, whose signatures count", "lifting a network-wide suspension restarts the active period in every application"; T-security "16. …" |
| F-5 | Low | `PoVMirror.recordOf` could end on a REVOKED record while the gate named the VALID replacement, and the answer depended on relay order (verify, export, revoke, verify again within one L2 block). | **Fixed, with one accepted limit.** `recordOf` is now a function of the set of delivered messages (§2.4.3). **Accepted limit** (owner decision, 1 Dec 2026): two records of one subject both verified and both revoked within one L2 block — the mirror returns the lower record id, which may be the earlier one; both are REVOKED. | T-xreview "the attack fails: in sending order the mirror ends on B, the gate's record, not on the revoked A", "every subset of the messages in every order: the answer depends on the set only and follows the documented rule"; limit: "KNOWN LIMIT (documented in IPoVMirror.recordOf): two REVOKED records of one L2 block — the answer is order-independent and REVOKED, but may be the earlier of the two" |
| F-6 | Informational | `setSchema` accepted schemas that could never pass (`minAttestations` above 16, a zero role), and a schema cannot be corrected. | **Fixed** as far as validation goes: such schemas are rejected and the id stays free. That a schema cannot be corrected is by design (P-19). | T-creview "setSchema rejects minAttestations above the gate's maximum, more than 16 roles, a zero role and duplicate roles; the id stays free" |
| F-7 | Informational | The example escrow never marked a record as used: the same record released every later funding, also after the record was revoked on L2. | **Fixed** in the example: a record releases once per escrow, and only after `releaseDelay` on L1. The example remains "not for production". | T-escrow "a record releases once: the same record cannot release a later funding", "no release before the delay after the record's arrival on L1 has passed" |
| O-1 (open question of draft 0.5; energy F4 is the same root) | — | Anyone could raise an attestor's `failCount` by resubmitting a failing attestation. | **Fixed.** Counted once per attestation digest. | T-creview "an expired attestation resubmitted many times, by anyone the consumer lets through, counts one failure"; T-security "17. …" |
| D-20 (departure of draft 0.5) | — | Nothing told anybody which revocations had not been sent to L1. | **Partly addressed.** `isStatusStale`; `exportStatus` open to anyone. A keeper was built afterwards (§2.4.7); nobody operates it (O-20). | T-xreview "isStatusStale is true exactly while the gate's status differs from the last status sent", "a keeper finds every unsent revocation from the exporter's events and brings L1 up to date" |
| — | — | While the rollup's L1 messenger is paused a revocation cannot reach L1 and the mirror keeps saying VALID. | **Accepted limit**, documented in `IPoVMirror`. | T-xreview "LIMIT (documented in IPoVMirror): while the L1 messenger is paused a revocation cannot reach L1, and the mirror keeps saying VALID" |

Attempted in this review and not broken (tests kept): signature malleability; one attestor covering two required roles; a second gate over the same registry (T-creview "attempted, not broken"); a relay that runs out of gas inside the mirror; resurrecting a revoked record with later nonces; the out-of-gas point of a 16-attestor list (T-xreview "attempted in the review, not broken").

### 17.2 Money: `EDSD`, `TradeSettlement`, `FeeRouter`, `BurnReserve`

| # | Severity | What it was | Outcome | Regression test |
|---|---|---|---|---|
| F1 | High | An operator could drain the whole reserve for a few wei of EDM: a close accepted any non-zero amount, nothing was then outstanding or overdue, and a 1-wei close also lifted the overdue lock. | **Fixed.** Price bound (`minEdmPerEdsd`, `PriceAboveBound`) and a rolling period cap (`periodCap`, `periodLength`). The worst case that remains is stated in §9.2. | T-blimits "regression (review F1, was HIGH): the reserve can no longer be drained for a few wei of EDM", "regression (review F1, second PoC): a 1-wei close no longer lifts the overdue lock"; T-mstate |
| F1, remainder | — | If an operator does not come back, the reserve stays shut until an operator returns or covers that buyback. No function writes the buyback off. | **Accepted limit.** | T-blimits "not coming back: the operator walks away with at most `periodCap`, once, and the reserve then stays shut" |
| F2 | Low | The deadline could be rolled for ever by cancelling and reopening, keeping USDvf out of the reserve without ever being overdue. | **Fixed.** The period cap counts a buyback when it is opened and gives nothing back on close or cancel. | T-blimits `"regression (review F2): cancel-and-reopen can no longer keep EDSD out of the reserve past its deadline"` |
| F3 | Informational | While USDvf is paused an open buyback cannot be cancelled and turns overdue. | **Accepted, documented.** The clock keeps running; being overdue carries no penalty and is resolved after the unpause (§9.2). | T-blimits "open and cancel revert, close and burnStray work, and the deadline keeps running", `"being overdue through an EDSD pause costs the operator nothing: after the unpause it cancels (flagged late) and buybacks resume"` |
| F4 | Medium | After an order was funded the fee admin could, in one transaction, raise its fee from 0.50% to 10% and remove the cumulative cap, also aimed at a single settlement. | **Fixed.** Fee terms are fixed at funding; a cumulative cap of 0 is refused; `FeeRouter` is under the common admin rules. | T-mreview "regression (review F4, was MEDIUM): raising the fee to 10% after funding changes nothing for the funded order", "regression (review F4, second PoC): a change aimed at one settlement — raised just before, restored just after — misses it"; T-fee "regression (review F4): 'no cumulative cap' cannot be configured — 0 is refused, and so is anything above 10%" |
| F5 | Low (High once a second controller exists) | A lock was not bound to the controller that minted it: any controller could release `TradeSettlement`'s lock without a PoV. | **Fixed.** Locks are keyed by (controller, lock id). | T-mreview "regression (review F5): a second controller can neither release, reclaim nor pre-empt TradeSettlement's locks" |
| F6 | Low | When a fee recipient was the supplier, the fee never left the wallet although events and the receipt reported it as paid. | **Fixed.** `EDSD.release` reverts `FeeRecipientIsHolder`; `createOrder` reverts `SupplierIsFeeRecipient`. | T-mreview `"EDSD.release reverts when a fee recipient is the holder, whatever the amount and position"`, "regression (review F6): an order whose supplier is the treasury or the burn reserve cannot be created" |
| F7 | Informational (trust model) | Role grants have no delay: the `EDSD` admin can make itself controller and mint free USDvf at once; `adminDelay` protects only the hand-over. | **Accepted limit.** It is why the admin must be a multisig (O-8, O-15). | T-mreview `"the EDSD admin can make itself CONTROLLER and mint free EDSD with no order, gate or PoV — adminDelay protects only the hand-over, so the admin must be a multisig"` |
| F8 | Informational | The default admin could be renounced; a pause after that would have been permanent. | **Fixed** on `EDSD`, `TradeSettlement`, `FeeRouter`, `BurnReserve` (`PermanentAdmin`) and `EnergyApplication`. | T-mreview "regression (review F8): a pause can no longer be made permanent — there is always an admin to lift it and to revoke the pauser"; T-blimits "no transfer to the zero address, no renounce — so a pause can always be lifted"; T-fee "regression (review F8): the admin cannot be renounced or handed to the zero address"; T-ehard "renounceRole(DEFAULT_ADMIN_ROLE) reverts, immediately and after a full waiting period" |

Changed in the same wave without a finding number: the close that reaches `BURN_CAP` now covers only the USDvf its burned EDM pays for and returns the rest in the same call (T-blimits "the close that reaches BURN_CAP covers only what it burns"). Defences the review could not break (tests kept in T-mreview "defences the review could not break (kept as evidence)"): 32 milestones on an order of 2^160 − 1; a holder verifier that tries to write; every combination of the three pauses. T-mstate is the review's randomized test, extended with the new rules.

### 17.3 Energy

The energy review did not assign severities.

| # | What it was | Outcome | Regression test |
|---|---|---|---|
| F1 | The documented hand-over (deactivate, register again under a new id) let the same physical window be minted twice, to two producers. | **Fixed** for devices linked by `replaces` or by the same device file: retirement is final, a successor's interval starts at or after its predecessor's end. | T-meter "F1 regression: the hand-over PoC (1,500 kWh physical, 3,000 kWh minted) is impossible in both directions"; T-estate |
| F1, remainder | The operator can register one physical device under two unrelated device files. The chain cannot know they describe the same meter. | **Accepted limit**, documented in `IEnergyApplication`. | none (it cannot be detected on-chain; T-meter "a device file (metadata hash) in service cannot be registered a second time" covers the case that can) |
| F2 | (a) A window lying inside the time a device was deactivated minted after reactivation. (b) The power bound did not bound a compromised meter key: a device registered a second ago could mint its nameplate output back to 1970. | **Fixed.** Validity interval `[validFrom, validUntil]`; no temporary suspension; a mandatory power bound. | T-meter "F2 regression: a device registered a second ago cannot mint its nameplate output back to 1970", "F2 regression: time a device spent out of service (between retirement and its successor) can never be minted" |
| F2, remainder | `validFrom` is chosen by the operator and is not bounded in the past. | **Accepted limit** (O-24). | T-meter "the commissioning time may lie in the past, and at most one day in the future" |
| F3 | The registry serial was an opaque string: (a) the same unit backed two GROs when the serial differed in letter case or a trailing space; (c) the same serial under two spellings of one registry gave a GRO and a bound CLE. | **Fixed.** Canonical serial alphabet; registry allow-list. | T-cert "F3a regression: letter case, whitespace and punctuation cannot make a second GRO for one registry unit", "F3c regression: the same serial under another spelling of the registry id gets neither a GRO nor a bound CLE" |
| F3b | Overlapping serial ranges are different strings: 250 units issued, then 201 of the same units again. | **Accepted limit**: refusing an overlapping range is the registry attestor's duty, off-chain. | T-cert "KNOWN LIMIT (documented): overlapping serial RANGES are different strings; refusing them is the registry attestor's duty" |
| F4 | A stranger could replay the calldata of a successful mint after its attestation expired and raise the honest attestor's `failCount` at will. | **Fixed** twice: an exact duplicate no longer reaches the gate, and the gate counts a failing attestation once. | T-meter "F4 regression: replaying a successful mint after its attestation expired does not touch the attestor's fail counter" |
| F5 | A producer could label its CLEs with any programme, including a carbon programme or an invented one; a genuine serial binding did not attest or correct the label. | **Fixed.** Allow-list of energy programmes at mint; the label is part of what the registry attestor signs at binding. An unbound CLE's label remains only declared (§16). | T-cert "F5 regression: a CLE takes only an allowed energy programme or no label; a carbon programme or an invented one reverts", "F5 regression: the registry attests the label when it binds: a serial of one programme does not bind to a CLE labelled with another" |
| F6 | Signatures made for the real application were accepted by a second consumer with its own device registry: the units went to its producer and the real producer lost the window for good. | **Fixed.** The producer is in the meter subject, and the gate binds every attestation to one consumer. | T-ehard "F6 regression: evidence made for the real application cannot be front-run into a second consumer; the real producer keeps its window", "producer binding on its own: signed for the second consumer but naming the real producer, the claim does not verify there" |

Held in the review (test kept): a replacement application with a fresh ledger cannot re-mint history (T-ehard "the gate's key still stops a replacement application from re-minting history"). T-estate is the review's randomized model check, extended with validity intervals, retirement and hand-overs.

### 17.4 Second internal review, 1 Dec 2026

Run against commit `b2d58d7`. Its proofs of concept (`review-poc/round2/`) were turned into regression tests and moved to `packages/contracts/test/review2/`, one file per area; the review's own report is not in the repository, so the descriptions below are taken from those tests and from the comments in the changed contracts. The identifiers are the review's. This document reads **L** as low and **I** as informational; no other severity appears in the test files. All test names below are in `test/review2/`.

| # | Severity | What it was | Outcome | Regression test (file → name) |
|---|---|---|---|---|
| L-1 | Low | A key suspended by an application could sign during the suspension with a post-dated `issuedAt`; after it was reinstated the gate, which compares `issuedAt` with the start of the active period, honoured the signature. | **Fixed** inside an application: a SUSPENDED key cannot be made ACTIVE again (`ReinstatementNotAllowed`); the organisation returns with a new key. **Accepted residual** at network level: lifting a network-wide suspension still honours a signature post-dated beyond the lift. Documented in `IPoVRegistry.setNetworkSuspended` with the operating rule: when the key may be compromised, revoke it and do not lift (§2.2.7). | `01-pov-active-period` → "L-1: a key that signs WHILE SUSPENDED by the application with a post-dated issuedAt is never honoured — the key cannot be reinstated (ReinstatementNotAllowed); the organisation returns with a new key"; "L-1, network level (accepted and documented residual): …" |
| L-2 | Low | The network's approval of a key for a shared fact type had no period: what the key signed before it was approved, or while its approval was withdrawn, counted once the approval was given or restored. | **Fixed.** `approvedSince`; under a global schema check 3g2 uses the later of the active period and the approval. The same post-dating residual as L-1 exists for a restored approval and is documented in `IPoVRegistry.setFactTypeAttestor`. | `01-pov-active-period` → "L-2: the network's approval of a key for a shared fact type has an active period — …"; "L-2: a key approved for a shared fact type only AFTER it signed is refused for what it signed before (first approval, another application)" |
| L-3 | Low | An operator could shut the burn reserve for a whole period with 64 buybacks of a few base units each, by reaching the count limit of the period. | **Fixed.** A buyback is at least `ceil(periodCap / 64)` (`BuybackTooSmall`, `minBuybackAmount()`), so the count is reached only together with the cap; `periodAllowance()` is exact. **Accepted residual:** an operator can still use up one period's cap, at no cost, by opening and cancelling buybacks of legal size (§9.2). | `02-burnreserve-period` → "L-3: an operator can no longer shut the reserve with 64 dust buybacks — …"; "L-3: periodAllowance is exact — …" |
| L-4 | Low | The same registry unit could back a second certificate when its serial was written with a hyphen dropped, moved, doubled, leading or trailing. | **Fixed.** A hyphen is allowed only between two alphanumeric characters, and uniqueness keys and fact hashes are computed without hyphens (`EnergySerial.keyHash`). **Accepted:** rejection events carry the hash of the spelling, not of the key; two serials that differ only in the position of a hyphen are one key. | `03-energy-serial-hyphen` → "L-4: the SAME registry unit written with a dropped, doubled, leading or trailing '-' gets no second GRO: …"; "L-4 (across families): …"; "L-4 (subjects keep the spelling as signed — …)" |
| L-5 | Low | After the hand-over to the multisig the deployer's key still held the operator roles and the redeemer role of `EDSD` unless `OPERATOR_ADDRESS` was given. | **Fixed** in the deploy script: `OPERATOR_ADDRESS` and `REDEEMER_ADDRESS` are required and must not be the deployer, on a public network and whenever the admin is not the deployer; the deployer renounces everything at the end; `verifyWiring` asserts it holds nothing. | `04-deploy-leftover-powers` → "L-5: a hand-over without OPERATOR_ADDRESS and REDEEMER_ADDRESS, or with either equal to the deployer, is refused before anything is sent — …"; "L-5: after the multisig has accepted everything the deployer's key holds no role on any contract, …" |
| L-6 | Low | The mirror kept reporting a record VALID although a later record of the same subject was mirrored, which proves the earlier one was revoked on L2; the example escrow released against it. | **Fixed.** `statusOf`, `isValid` and `getRecord` report a superseded record as REVOKED; `storedStatusOf` and `isSuperseded` added; the example escrow also requires the record to be the subject's current one (`EscrowRecordNotCurrent`). | `07-mirror-superseded-valid` → "L-6: once a LATER record of the subject is mirrored, statusOf / isValid / getRecord report the earlier one REVOKED without any revocation message (storedStatusOf still says what was delivered), and the example escrow refuses it"; "L-6: the answer does not depend on the order of delivery — …"; "L-6 (escrow): release requires the record to be the one the mirror holds for the subject" |
| I-1 | Informational | `edsdOutstanding ≤ periodCap` was derived from the relation between window and period and failed when the admin shortened the period or lowered the cap while buybacks were open. | **Fixed.** `openBuyback` checks the outstanding amount directly (`OutstandingAboveCap`). A cap lowered below what is already out returns nothing; it stops new opens. | `02-burnreserve-period` → "I-1: edsdOutstanding never exceeds periodCap even when the admin TIGHTENS window and period while buybacks are open — …"; "I-1: lowering the cap below what is out stops every open (it returns nothing); the allowance reads 0" |
| I-2 | Informational | The locks of a controller that lost `CONTROLLER_ROLE` were stranded: it could neither release nor reclaim, and nobody else could reach them. | **Fixed.** `EDSD.reclaimFor` (admin only, only while the controller does not hold the role) and `lockedByController`; the migration rule is documented in `EDSD.sol` (§7.2). | `05-controller-revoked-locks` → "I-2: once TradeSettlement loses CONTROLLER_ROLE the admin (and nobody else) unwinds its open locks with reclaimFor — …"; "I-2: the other way out still works — …" |
| I-3 | Informational | `PoVExporter.setMirror` belonged to the deployer: if the mirror was not set during deployment, the deployer's key kept that one-time power for ever. | **Fixed.** `setMirror` is authorised by the registry's network admin of the moment (`NotNetworkAdmin`), still once. The deploy script refuses a public deployment without the L1 step unless `ALLOW_EXPORTER_WITHOUT_MIRROR=1`. | `04-deploy-leftover-powers` → "I-3: the exporter's one-shot setMirror follows the network admin — …" |
| Concern (no proof of concept) | — | The hand-over delay of a default admin had no upper bound; with an absurd delay a hand-over could never complete and the role would be frozen with its holder. | **Closed.** At most 30 days at construction and in `changeDefaultAdminDelay` (`DefaultAdminDelayTooLong`), on `EDSD`, `TradeSettlement`, `FeeRouter`, `BurnReserve` (`PermanentAdmin`), `EnergyApplication`, and `L1EDSD` by inheritance. | `08-unproven-concerns` → `"EDSD, TradeSettlement, FeeRouter (PermanentAdmin) and EnergyApplication: changeDefaultAdminDelay above 30 days reverts DefaultAdminDelayTooLong; 30 days is accepted; only the admin can ask"`; `"a delay above 30 days is refused at deployment too (EDSD, FeeRouter, TradeSettlement, BurnReserve, EnergyApplication)"` |
| Concern (no proof of concept) | — | `TradeSettlement` accepted a milestone on the application's own (local) schema, for which the network approves no attestor: the operator could opt out of the network's control over who attests facts that release money. | **Closed.** `createOrder` reverts `SchemaNotGlobal` for a local schema. | `08-unproven-concerns` → "createOrder reverts SchemaNotGlobal for a milestone whose schema is the application's own (local) one — the operator cannot opt out of the network's approval of attestor keys" |

Attacks on the first round's fixes that did not work (kept as tests in `06-attempted-not-broken`): ending without an admin or skipping the delay under `PermanentAdmin`; raising a fail counter twice by submitting a post-dated attestation early; using a consumer-bound attestation through a second or re-added consumer; making a funded order unsettleable without the settlement admin; reaching the gate with a non-identical claim on a minted window; closing somebody else's buyback at the burn cap with nothing.

No regression test in `test/review2/` covers `L1EDSD`'s inherited delay cap; `test/bridge/L1EDSD.test.js` tests its two-step hand-over ("the admin cannot be renounced or handed to zero; a real handover takes two steps and the delay"), not the 30-day bound.

### 17.5 Third internal review, 1 Dec 2026

Run in the evening of 1 Dec 2026 against the working tree after the second round's fixes. Its proofs of concept (`review-poc/round3/`, empty when read for this draft) were turned into regression tests in `packages/contracts/test/review3/`; the review's own report is not in the repository, so the descriptions below are taken from those tests, from the comments in the changed contracts, and from the brief for this draft. **The severities are those the proofs of concept carried in their titles, as given in that brief; the files themselves are no longer in the tree and could not be checked.** All test names below are in `test/review3/`.

| # | Severity | What it was | Outcome | Regression test (file → name) |
|---|---|---|---|---|
| 01 | Low | `reclaimFor` left an unresolvable milestone. After the `EDSD` admin revoked `TradeSettlement`'s `CONTROLLER_ROLE`, burned one of its locks with `reclaimFor` and granted the role back, the milestone of that lock stayed PENDING with no lock behind it: `settle` and the cancel functions reverted in `EDSD`, so the order could never be closed. | **Fixed** twice. (a) `TradeSettlement` reads the lock state from `EDSD`: a RECLAIMED lock is not burned again on cancel (the milestone is still marked CANCELLED), and `settle` rejects such a milestone with FAIL_PENDING_FUNDS, `E_LOCK_RECLAIMED`, without asking the gate (§7.3). (b) The first `reclaimFor` on a controller retires it for good (`isRetiredController`, `ControllerRetiredForGood`); `CONTROLLER_ROLE` can never be granted to it again (`ControllerRetired`; §7.2). | `01-reclaimfor-zombie-order` → "01(b): the PoC's sequence fails — after reclaimFor the same contract can never get CONTROLLER_ROLE back (ControllerRetired); isRetiredController; ControllerRetiredForGood emitted once; other roles and other controllers unaffected"; "01(a): a milestone whose lock was burned by reclaimFor is cancelled without a second burn, settle rejects it cleanly (gate not asked), and the whole order can be closed; lockedByController stays exact"; "01(a): cancelMilestone of the last open milestone after reclaimFor completes the order (one milestone settled before the incident)" |
| 02 | Low (a documented limit, quantified) | Keys computed without hyphens merge different serials. The free format's documented limit (two serials that differ only in where a hyphen stands are one key) was shown on a realistic case: in a Verra-style serial of 13 fields, batch 9344 and batch 93448 gave one key, so whoever submitted first blocked the other unit for good. | **Fixed** by a per-registry serial format (`setRegistryFormat`; §8.3): in a format of n ≥ 2 fields the key keeps the hyphens and a serial must have exactly n − 1 of them. **Accepted:** a registry left on the default free format keeps the limit (§17.6). | `02-serial-format` → "02: default is unchanged — a registry never given a format is free (0): the PoC's two serials are still one key (the documented limit of the free format)"; "02: the PoC's attack fails in a registry of format 3 — 'AB-1-23' and 'AB-12-3' are two units, both issued; respellings with another hyphen count are refused (SerialFormatMismatch), the same spelling again is SerialAlreadyUsed"; "02: the realistic Verra-style case of the PoC — batch 9344 and batch 93448 are two keys in a 13-field registry, and whoever submits first no longer blocks the other"; "02: format 1 accepts no hyphen at all; its key equals the free-format key of the same hyphen-free serial"; "02: the format is locked after the registry's first serial (GRO issue or CLE bind) — RegistryFormatLocked; free to change before; admin only; zero id refused; other registries unaffected"; "02: the certificate contract enforces the format itself (defence in depth): a mint or bind from the application with a serial that does not fit reverts SerialFormatMismatch in the certificate" |
| 03 | Low / informational | Two VALID records of one subject at equal `verifiedAt`. With record A verified, revoked and record B verified in the same L2 block, and A's revocation not yet delivered, the mirror held both as VALID; `recordOf` named the one with the lower id, which could be the revoked A, and `isValid(A)` was true, so the example escrow paid against A. | **Fixed: fail closed** (§2.4.3). While more than one record of a subject's top group is stored VALID, `statusOf`, `isValid` and `getRecord` report each of them REVOKED; when the missing revocation arrives the survivor reads VALID again. `recordOf` is unchanged. Views only; nothing written. | `03-mirror-two-valid-one-block` → "03: the PoC's attack fails — with A's revocation not yet delivered, neither A nor B reads VALID, and the escrow refuses A (and B)"; "03: when A's revocation arrives the survivor B reads VALID again, recordOf names B (the gate's record), and the escrow pays on B only — the same in every order of the three messages" |
| 04 | Informational | An order's supplier could be the `L2StandardBridge`. Released USDvf would sit in the bridge for good: it holds tokens only against its `deposits` accounting and has no function that sends its own balance. | **Fixed.** `createOrder` refuses a supplier in the OP Stack predeploy range `0x4200…0000`–`0x4200…07ff`, the EDSD contract and the settlement contract itself (`SupplierNotAllowed`; A-1). **Accepted:** a bridge or system contract at any other address is not covered (§17.6). | `04-order-supplier-system-contract` → `"04: the PoC's order (supplier = the L2StandardBridge predeploy) is refused; so is every address of the predeploy range, EDSD and the settlement contract"`; "04: addresses just outside the range are ordinary suppliers (the check is the range, nothing wider)" |
| Concern (no proof of concept) | — | `L1EDMBurnLedger.setL2Token` is bound to the deploying account (`msg.sender` of the constructor). Deployed through a factory, the factory is the deployer, generally cannot call it, and the ledger can never be bound. | **Accepted and documented**, no code change (the constructor is kept for ABI stability): the contract's documentation states that it must be deployed directly, in a plain CREATE transaction, by the account that calls `setL2Token` (§9.2). The deploy scripts do so and bind it right after with the same key. | none in `test/review3/`; `test/bridge/L2EDM.test.js` checks that another account's `setL2Token` reverts `NotDeployer` |

Attempted in this review and not broken (kept as tests): the USDvf bridge's supply invariant — `L1EDSD.totalSupply` plus messages in transit equals the L2 escrow of the pair, nothing lost or duplicated by any replay order — under locks released and reclaimed in flight (also a lock held by the bridge address), redemptions requested, settled and rejected in flight, a hostile second L1 token naming `EDSD` as its remote, and the pauses of `EDSD`, `L1EDSD`, the L1 bridge and the L1 messenger (`05-bridge-stateful-not-broken`, two seeds of 260 steps); `BurnReserve.periodAllowance` against what `openBuyback` accepts at the same block under random changes of the limits, with `L2EDM` burned in supply, and `L1EDMBurnLedger` never exceeding the escrow or underflowing, whatever the order and lateness of reports (`06-burn-not-broken`, two seeds of 140 steps and one directed test).

No finding and no test in `test/review3/` concerns the keeper or the relayer.

### 17.6 Accepted limits in one place

From the first round:

1. Mirror tie: two records of one subject, both verified and both revoked within one L2 block — `recordOf` returns the lower id, which may be the earlier record (core F-5). Since the third round the related case of two such records both stored VALID fails closed: every stored-VALID record of the subject's newest group reads REVOKED until the missing revocation arrives, including the one that is VALID on L2, and that one then reads VALID again (third round, 03). What remains is this tie between REVOKED records, and the temporary REVOKED answer for the survivor.
2. Overlapping serial ranges are not detected (energy F3b).
3. The operator can register one physical device under two unrelated device files (energy F1).
4. Role grants have no delay (money F7).
5. No write-off path for a buyback whose operator absconds (money F1).
6. `validFrom` is not bounded in the past (energy F2).
7. While the rollup's L1 messenger is paused, no revocation reaches L1.
8. A USDvf pause lets buyback deadlines run (money F3).

Added by the second round:

9. **Post-dated signatures after a network-level lift.** A signature made while a key was suspended network-wide, or while its approval for a shared fact type was withdrawn, with an `issuedAt` after the lift or the re-approval, is honoured. Remedy by procedure: revoke and replace; do not lift (L-1, L-2).
10. **An operator can exhaust one period's buyback cap by opening and cancelling** buybacks of legal size, shutting the reserve for that period at no cost (L-3).
11. **Rejection events carry the spelling hash.** `CarbonClaimRejected` and `SerialBindRejected` carry `keccak256` of the serial as submitted, not the hyphen-free key hash under which uniqueness is decided (L-4).
12. Two serials that differ only in the position of a hyphen are one key (L-4; documented in `EnergySerial.sol`). Since the third round this holds only for registries on the free format (0, the default) — see 13.

Added by the third round:

13. **A registry left on the default free serial format keeps the hyphen-merge limit** (item 12) for good, because its format is locked after its first serial. Remedy by procedure: set a fixed format before the registry's first serial (§8.3, O-32) (finding 02).
14. **`L1EDMBurnLedger` must be deployed directly, not through a factory,** by the account that will call `setL2Token`; through a factory it can never be bound (concern).
15. **A bridge or system contract at an address outside the OP Stack predeploy range is not covered by the supplier check** of `createOrder` (finding 04).

Removed since draft 0.7 because fixed: nothing; the third round narrowed items 1 and 12 as stated there. Removed since draft 0.6 because fixed: nothing was on the list of draft 0.6 that the second round fixed; the second round fixed behaviour that draft 0.6 described as working (reinstatement restarting the active period, the derivation of outstanding ≤ cap, the exporter's deployer) or did not mention.

Not from a review, but limits of the same kind that this draft states for the first time: every message to Ethereum takes 7 days on a public network, and in phase 1 a wrong proposal is stopped only by the guardian (§2.4.6); a burn of EDM on L2 does not lower the L1 token's `totalSupply()` (§9.2); three user mistakes with the standard bridge lose USDvf for good (§7.5); one guardian key holds every pause on L2 (§10).

### 17.7 What the reviews did not cover

- **The keeper and the relayer.** They were in the third round's brief, but no finding and no test of that round concerns them; whether they were examined, and how far, is not recorded in the repository. The bridge tokens were reached through their invariants (§17.5, 05 and 06) and one concern; nothing records a line-by-line review of `L1EDSD`, `L2EDM` or `L1EDMBurnLedger`.
- The operations material (`ops/`, the drills in `test/ops/`), written after the third round.
- The demo script, the SDK and the explorer were not in scope of any round. The deploy script was in scope of the second round only as far as L-5 and I-3; its change of 20:46–20:48 EET to `L1EDSD`'s pauser grant (§7.5) came after all three rounds.
- The chain configuration and the OP Stack contracts were not in scope.
- Economic and legal questions (O-9, O-10) were not in scope.
- No formal verification and no coverage measurement is reported here.
- The proof-of-concept files of the first round's money review (`packages/contracts/review-poc/money/01…04*.poc.test.js`) were still in the tree when this was written; they demonstrate the old flaws and fail against the fixed contracts by design. `review-poc/round3/` was empty.

---

## Appendix A. Findings of the 30 Nov review (the code before the rewrite)

These are the "Today" statuses of draft 0.3. They describe the contracts now kept in `packages/contracts/legacy/` and are the reason for the rewrite. Rows that were ✅ in draft 0.3 and chain-level rows are omitted.

| # | Status in draft 0.3 |
|---|---|
| P-1 | ❌ Signature and events were built on `orderId` / `milestoneId`. |
| P-2 | ❌ The submitter controlled unsigned fields. |
| P-3 | ❌ Only order, milestone and evidence hash were signed. Timestamp, role, schema and uniqueness key were chosen by the submitter. |
| P-4 | ⚠️ All coded. Freshness and uniqueness were ineffective because of P-3. |
| P-5 | ❌ The key was free text from the submitter; the same evidence passed again under a new key. Proven by test. |
| P-6 | ❌ A PASS yielded a gate pass that expired after one block and stored only order and milestone. |
| P-7 | ❌ A pass for one order unlocked any other. Proven by test. |
| P-8 | ❌ Two calls; the pass did not survive to the second transaction. |
| P-9 | ⚠️ Recorded as events; a duplicate reverted instead; malformed signatures reverted. |
| P-10 | ⚠️ A separate contract recorded revocations; nothing consulted it. |
| P-12 | ⚠️ Only passes were counted, and anyone could inflate them by replaying a signature. Failures and reversals were never recorded. |
| P-13 | ❌ Field existed, never set. |
| P-14 | ❌ The gate and ledger were wired to EDMA's `SettlementController` specifically. |
| P-15 | ❌ One global set, admin-only. |
| P-16 | ❌ Roles were global: any registered attestor with a role satisfied any schema asking for it. |
| P-17 | ❌ |
| P-18 | ⚠️ Organisation id and admin suspension existed; figures were incomplete. |
| L-1, L-2, L-4 | ❌ Only `SettlementController` could consume a pass; no record existed to read; registration was admin-only. |
| X-1 to X-5 | ❌ |
| V-1, V-2, V-3, V-5 | ❌ |
| V-4 | ⚠️ Events only; no record. |
| `EDSD` | ⚠️ An ERC-20 with all transfers restricted to controllers; locking was a counter not tied to tokens. |
| EMT | ⚠️ A record inside `SettlementController`; the separate `EMT` contract was never called. |
| A-2 | ❌ Not checked. |
| A-3 | ❌ Admin could reconfigure any milestone at any time, including the supplier. |
| A-5 | ❌ The submitter passed any schema ID. |
| E-1 | ⚠️ `mint` existed; the deploy script authorised nobody; no order or reference was recorded. |
| E-2 | ❌ Nothing was held anywhere; "locked" was a number. In a test, 510,000 USDvf were locked with total supply 0. |
| E-3 | ❌ No locked balance existed. |
| E-4 | ❌ A flag flipped; no balance changed. |
| E-5 | ❌ Calculated and reported in an event only. |
| E-6 | ❌ All transfers were restricted to controllers. |
| E-7 | ⚠️ `burn` existed; no redemption flow, no notion of a verified holder. |
| E-8 | ⚠️ The check existed against the counter. |
| E-9 | ❌ Only the single milestone was checked. |
| A-6 | ❌ Two calls that could not both succeed on a live chain; only the `DemoSettler` helper worked. |
| A-9 | ❌ Settlement never consulted revocation. |
| A-10 | ⚠️ Recorded; no effect. |
| A-11 | ⚠️ Two events with most fields. Claim id, timestamp and counterparties were missing; the burn reference was always zero; receipts were not stored. |
| F-1 | ⚠️ 0.50% was calculated. Not collected. |
| F-3 | ⚠️ Applied against the tranche instead of the order total (300 instead of 450 in the test). |
| F-4 | ⚠️ Any rate, including above 100%. |
| F-5 | ❌ No treasury address existed. |
| F-6 | ❌ The code pulled EDM from `SettlementController`, which held none, and treated the raw USDvf number as EDM wei. |
| F-7 | ❌ The burner sent to a dead address, which does not reduce supply. |
| G-1 | ⚠️ Constants were hardcoded, but the admin could re-point the gate, fee router and burner at a different controller at any time. |
| G-3 | ❌ Not upgradeable. Admin was one address; 11 of 12 contracts could not change it. |
| I-1, I-2, I-4 | ❌ I-1 and I-2 proven by test. |
| I-3 | ⚠️ |
| I-5 | ❌ Nothing was charged or burned. |
