# EDMA L2 — What it does and what it must do

**Status:** Draft 0.6 for review · 1 Dec 2026
**Scope:** the chain and the on-chain protocol. Applications (Deal Room, Marketplace, tools) are out of scope except where they call the protocol.

This document states what the EDMA L2 is supposed to do and sets that against what the code does today, so that the protocol can be checked against an agreed description instead of against guesses.

Read §16 (trust assumptions and known limits) and §17 (the internal review of 1 Dec 2026 and the limits it left) before relying on anything a ✅ in this document seems to promise.

**What changed in 0.6.** On 1 Dec 2026 three internal adversarial reviews (PoV core and export; money; energy) were run against the code of draft 0.5, and their findings were fixed in the contracts the same day. This draft describes the contracts after those fixes, as read in `packages/contracts/src` that afternoon. §17 is new: one table of every finding, what was done about it, and the regression test. The main changes: an attestation names the consumer contract it is for (§2.2.1); for shared fact types the network approves attestors and registers purposes (P-25); an attestor's signatures count only from the start of its current active period (P-26); a failing attestation is counted once (P-12); fee terms are fixed when an order is funded, EDSD locks belong to the controller that minted them, a fee recipient cannot be the lock's holder, and the default admin of five contracts cannot be renounced (§7); `FeeRouter` is under the common admin rules and its cumulative cap cannot be removed (§9.1); `BurnReserve` has a price bound and a rolling period cap (§9.2); devices have validity intervals with retirement and hand-over, registries and energy programmes are allow-listed, serials have one spelling (§8); the mirror's `recordOf` no longer depends on delivery order, and the exporter can tell which revocations have not been sent (§2.4). A relayer exists and has delivered one export from the devnet L2 to the mirror on the devnet L1 (§2.4.6). The project owner took four decisions the same day (§14): a GRO is one certificate per registry serial; bought-back EDM is held in a sink on L2 for now, with a native EDM bridge and a real burn before mainnet; network-approved attestors and network-registered purposes for shared fact types; one corner case of the mirror accepted as a known limit. The deploy and demo scripts, the SDK and the explorer were being adapted to the changed contracts while this draft was written; what it says about them is what was read at the end (§12.1).

**What changed in 0.5.** The status columns were re-evaluated against the code in `packages/contracts/src` as read on 1 Dec 2026, after three further rounds of work on the same day. Three things that draft 0.4 listed as missing are now built and tested on a local Hardhat network: the export of records to Ethereum (`PoVExporter`, `PoVMirror`; §2.4), the energy stream on PoV (`EnergyLedger`, `EnergyCertificate`, `EnergyApplication`; §8) and the buyback-and-burn reserve (`BurnReserve`; §9). The PoV core gained a fact-type check at verification (check 1b, §2.2.2), a record that commits to its attestors and carries a format version (§2.2.4), an emergency stop with a guardian (§2.2.6) and a two-step transfer of application ownership. `EDSD` and `TradeSettlement` gained the admin model of decision D-17 (one default admin, transferred in two steps with a delay; a pause; §7). Receipts are no longer stored: `getReceipt` rebuilds them (§7.4). The old `ETT`, `CertificateNFT`, `EDMBurner` and `ParameterStore` moved to `packages/contracts/legacy` and are no longer compiled. New in this draft: §16, and §15.3, which lists where the code departs from a decision. None of the new modules has run on a real OP Stack chain. Whether and how they are deployed on the devnet was being reworked while this draft was written (§12.1).

**What changed in 0.4.** The protocol contracts were rewritten on 1 Dec 2026 (branch `pov-core`) around a generic PoV core. §2 gained the details the implementation fixed (signed struct, order of checks, key formula, record, consumer rule, revocation, limits) and three requirements added after the first implementation: immutable schemas (P-19), an allow-list for shared fact types (P-20), and a block on sending EDSD to the token contract (E-10). The status columns of draft 0.3, which described the code before the rewrite, are kept in Appendix A. On the same day the project owner decided every question that was open in draft 0.3 (§14).

**What changed in 0.2.** The document now starts from Proof-of-Verification as the foundation of the chain, usable both by contracts on EDMA L2 and from other networks (decided 1 Dec). Trade settlement, EDSD and energy are described as applications on top of it. The EDSD model decided on 30 Nov is recorded in §7.2 and §14.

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

And a status against today's code (the working tree of branch `pov-core`, read on 1 Dec 2026 after the review fixes):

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

**Test run: full run pending at the time of writing.** The command is `scripts/docker-hardhat.sh --only "src test script" -- test`. The suite was not run for this draft: every status comes from reading the code and the tests, and a ✅ says that a test exercising the behaviour was found, not that it was seen to pass. The files under `test/sdk/` and `test/deploy/` follow the SDK and the scripts, which were being adapted to the changed contracts (§12.1); T-sdk is cited only there.

A ✅ means the behaviour is implemented and tested on a local Hardhat network, with mocks standing in for the OP Stack messenger and for the EDM token. It does not mean deployed, exercised on a real chain, or audited (G-4), and it says nothing about the keys that hold the admin roles (C-6, G-3). The one thing observed on a running chain is the export of §2.4.6, on the local devnet.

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
| Public testnet (settles on Sepolia) | 7410 | Decided; the network does not exist yet. |
| Mainnet | 7411 | Decided; the network does not exist yet. |

No contract hard-codes a chain id: attestation signatures and record hashes use `block.chainid`, and `PoVMirror` takes the L2 chain id as a constructor argument. `packages/contracts/hardhat.config.js`, as read at the end of this draft's work, configures 741 (the `hardhat` and `edma_devnet` networks), 900 (`edma_l1`, the devnet L1), Sepolia L1, and two networks without a default RPC or key: `edma_testnet` (7410) and `edma_mainnet` (7411), whose URL and deployer key come from the environment only.

### 1.1 Layers

| Layer | What it is | Who uses it |
|---|---|---|
| **0 — Chain** | The rollup: blocks, data posted to Ethereum, bridge. | Everyone |
| **1 — PoV core** | Application and attestor registry, schemas, the gate, the One-Claim ledger, the record of verdicts, revocation. Generic: it knows nothing about purchase orders or energy. | Every application, on this chain or another |
| **2 — Applications on EDMA L2** | Contracts that act on PoV verdicts. EDMA's own (trade settlement with EDSD, energy tokens and certificates) and third parties'. | Their users |
| **3 — Other networks** | Contracts elsewhere (Ethereum, other L2s) that act on a verdict issued here. | Their users |

PoV is used in both directions of the last two rows [DECIDED]: third parties can build on EDMA L2 and call PoV directly, and contracts on other networks can consume PoV verdicts.

As built: layer 1 is `PoVRegistry`, `PoVGate` and `OneClaimLedger`. Layer 2 has two applications: `TradeSettlement` (with `EDSD`, `FeeRouter` and `BurnReserve`) and `EnergyApplication` (with `EnergyLedger` and `EnergyCertificate`). Layer 3 is `PoVExporter` on L2 and `PoVMirror` on Ethereum (§2.4), tested against a mock messenger and exercised once on the local devnet (§2.4.6).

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
| **Active period** | For an attestor in an application: the time since `activeSince(appId, attestor)`, the later of its admission (or last reinstatement) there and the last lifting of a network-wide suspension. Only attestations issued within it count (§2.2.7). |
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
| P-10 | **Revocation.** A record can be marked revoked, with a reason, by an authorised party. Revocation is visible to every application and network that relied on the record. | HIW §3.5 | ⚠️ `PoVGate.revoke`, callable by the application owner or the network admin, also while the gate is paused; visible on EDMA L2 through `isValid`, `getRecord` and the `RecordRevoked` event (T-gate "revocation", "emergency stop"). It reaches Ethereum only when somebody exports the new status and the message is finalised there (X-2); the exporter can tell which revocations are unsent (`isStatusStale`), and nothing sends them automatically (O-20). It has no automatic effect on an application (§2.2.5, A-9, §8). |
| P-11 | **Attestors** are registered with an organisation identity, roles and status (active, suspended, revoked). | HIW §3.1 | ✅ `PoVRegistry.admitAttestor`, `setAttestorStatus`, per application. A zero organisation id is rejected. REVOKED is final. Admission and every change back to ACTIVE start a new active period (`activeSince`, P-26). T-registry "attestors". Roles and organisation cannot be edited after admission (O-2). |
| P-12 | Attestor performance is tracked from real outcomes: passes, failures, latency, reversals. Suspension is automatic past the reversal threshold (0.50%). | HIW §6.3, CODE | ⚠️ `passCount`, `failCount` and `reversalCount` are kept per (application, attestor) and written only by the gate (T-registry "figures written by the gate"; T-gate). **A failing attestation is counted once**: the gate remembers the digest of every attestation whose failure it has counted, so resubmitting it raises nothing (T-creview "O-1 fail counters cannot be inflated by replay"; T-security "17. an attestor's fail counter cannot be inflated by replay (review O-1)"). Latency is not tracked. Nothing suspends automatically. |
| P-13 | Attestors post a bond. Not in this phase (D-11). | HIW §3.1, RM §3.4 | ❌ No bond field or function exists, as decided for this phase. |
| P-14 | The core has a stable, documented interface that applications depend on, and it does not depend on any application. | DECIDED (third parties build on it) | ✅ `src/interfaces/IPoVGate.sol`, `IPoVRegistry.sol`, `IOneClaimLedger.sol`, `src/libraries/PoVTypes.sol`. The core imports nothing from `src/settlement`, `src/energy`, `src/economics` or `src/export`. In the gate, registry and ledger are immutable; in the registry and the ledger, the gate is set once. T-gate "deployment"; T-ledger "setGate"; T-registry "setGate". |
| P-15 | **Applications bring their own schemas and attestors.** Each application has its own space in the registry, in which it defines its schemas and admits its attestors, under the registry's rules. EDMA's settlement and energy applications are two such spaces. For shared fact types the network decides more (P-25). | DECIDED (D-18; limit for shared fact types decided 1 Dec 2026) | ✅ `PoVRegistry.registerApplication`, then `setSchema`, `admitAttestor`, `setConsumer`, all restricted to the application owner. T-registry "application owner functions: access control". Both applications exist as contracts and each runs in its own space in the tests (T-trade, T-meter). For a local schema an application's own keys are enough (T-creview "local schemas are unaffected: an application's own, unapproved keys still satisfy them, also on a registered fact type"). |
| P-16 | **Scoped trust.** An application's attestors count only for that application's schemas. An attestor admitted by application B cannot satisfy a schema of application A. | DECIDED (condition of P-15) | ✅ Attestors and roles are stored per `appId`; the gate looks them up under `claim.appId` (`E_ATTESTOR_UNKNOWN`, `E_ROLE_NOT_ASSIGNED`). Within one application a signature also counts for one consumer only (P-27). T-gate 3b, 3d; T-security §7; T-meter "an attestor of another application cannot mint". |
| P-17 | **Every PoV record names the application it passed under.** A consumer, here or on another network, decides whose verifications it accepts. | DECIDED (condition of P-15) | ✅ `Record.appId` and `Record.consumer`; both are part of `recordHash` and are mirrored to L1. T-gate; T-export "records of two applications are mirrored side by side"; T-escrow "refuses a VALID record of another application with the same subject and schema". |
| P-18 | **Network-level floor.** Whoever admits them, every attestor has an identified organisation, public performance figures, and can be suspended network-wide in an emergency (fraud). | DECIDED (condition of P-15) | ✅ Organisation id required at admission; `getAttestor` is public; `PoVRegistry.setNetworkSuspended` (network admin) blocks a key in every application and cannot be lifted by an application owner; lifting it restarts the key's active period everywhere (P-26). T-registry; T-gate 3c; T-security §9; T-creview "lifting a network-wide suspension restarts the active period in every application". The figures are those of P-12, with its limits. |
| P-19 | **Schemas are immutable.** Attestors sign a schema id, not its content, so a schema must never change under a signed attestation. `setSchema` reverts `SchemaExists` for an id already used in the application. A schema can be deactivated; deactivation is final. A new version needs a new id. | BUILT (hardening, 1 Dec) | ✅ `PoVRegistry.setSchema` (`SchemaExists`), `deactivateSchema` (`SchemaNotActive` on a second call; no function reactivates). T-registry "a schema cannot be replaced", "SchemaExists: every kind of second setSchema", "deactivateSchema". |
| P-20 | **Shared fact types are allow-listed, and the list is enforced at every verification.** A schema may set `globalFact` only for a fact type the network admin registered (`registerFactType`) and only if the network admin allowed that application for that fact type (`setFactTypeApplication`, read with `isFactTypeAllowed`). The gate checks the same condition again each time a claim under such a schema is verified (check 1b): if the application has been disallowed, or the fact type unregistered, the claim fails until the allowance is restored. Records already written stay. | BUILT (hardening, 1 Dec; confirmed by the D-24 decision). The check at verification was added later the same day. The squatting risk of D-24 is closed only together with P-25. | ✅ At creation: `PoVRegistry.setSchema` reverts `SchemaFactTypeNotRegistered` or `SchemaFactTypeNotAllowed` (T-registry "setFactTypeApplication (per-fact-type application allow-list)"). At verification: `PoVRegistry.claimContext` returns `factTypeOk`, and the gate answers FAIL_INCOMPLETE, `E_FACT_TYPE_NOT_ALLOWED` (T-gate "1b. …", "a global schema created while allowed stops verifying once the application is disallowed, until it is allowed again", "unregistering a shared fact type stops every application's global schemas; records already made stay valid"; T-security "another registered application cannot occupy the trade application's bills of lading"). |
| P-21 | **Consumer rule.** Only an address registered as a consumer of the claim's application, on an active application, can call `verify`. Any other caller is reverted (`NotConsumer`); that is a caller error, not a verdict, and leaves no trace. | BUILT | ✅ `PoVGate.verify`, `PoVRegistry.setConsumer`, `setApplicationActive`. T-gate "caller errors (revert, not a verdict)"; T-security §8. |
| P-22 | **Limits.** A claim carries at most 16 attestations (`MAX_ATTESTATIONS`, in the gate and the registry); more reverts `TooManyAttestations`. A schema's `maxAgeSeconds` is at least 60 (`PoVRegistry.MIN_MAX_AGE_SECONDS`). A schema has 1 to 16 required roles, none zero, no duplicates; `minAttestations` at least the number of required roles and at most 16; a non-zero fact type and purpose. A schema that could never be satisfied is refused when it is created (`SchemaTooManyRoles`, `SchemaZeroRole`, `SchemaDuplicateRole`, `SchemaMinAttestationsTooLow`, `SchemaMinAttestationsTooHigh`). | BUILT; validation extended after the review (§17, F-6) | ✅ T-gate "more than 16 attestations reverts; 16 is evaluated"; T-registry "setSchema"; T-creview "F-6 schemas that could never pass". |
| P-23 | **Emergency stop of the gate.** The guardian or the network admin can pause the gate; only the network admin can unpause. While paused `verify` reverts for every application; `revoke` and all views keep working. | BUILT (extends D-17, which names a pause on settlement and EDSD only) | ✅ `PoVGate.pause`, `unpause`, `paused`; `PoVRegistry.setGuardian`, `guardian`. §2.2.6. T-gate "emergency stop"; T-registry "setGuardian: only admin, emits, can be replaced and removed"; T-trade "the three pauses together (gate, EDSD, settlement)". |
| P-24 | **Application ownership changes hands in two steps.** The owner names a successor; nothing changes until the successor accepts. | BUILT (closes one item of O-8) | ✅ `PoVRegistry.transferApplication` (records the pending owner; zero cancels), `acceptApplication`, `pendingApplicationOwner`. T-registry "application lifecycle". The network admin role is two-step as well (`transferNetworkAdmin`, `acceptNetworkAdmin`; T-registry "deployment and network admin"). Neither has a delay. |
| P-25 | **For shared fact types the network approves attestors and registers purposes.** An attestation counts under a global schema only if the network admin approved that attestor key for the schema's fact type, in addition to the application having admitted it. A global schema can be created only on a (fact type, purpose) pair the network admin registered. For an application's own (local) facts neither applies: the application chooses its attestors and its purposes. | DECIDED (1 Dec 2026, after the review; §17, F-1 and F-2) | ✅ `PoVRegistry.setFactTypeAttestor`, `isFactTypeAttestor`, `registerFactPurpose`, `isFactPurposeRegistered`; gate check 3b2 (`E_ATTESTOR_NOT_NETWORK_APPROVED`); `setSchema` reverts `SchemaPurposeNotRegistered`. §2.2.7. T-registry "shared fact types: purposes and attestors (network admin)"; T-creview "F-1 squatting a shared fact with self-admitted keys", "F-2 a shared fact reused under a purpose the application made up"; T-security "14. …", "15. …". |
| P-26 | **Signatures count only from the start of the attestor's current active period.** Nothing a key signed before it was admitted, while it was suspended in the application, or while it was suspended network-wide counts after it becomes active. | BUILT (review, §17, F-4) | ✅ `PoVRegistry.activeSince`; gate check 3g2 (`E_SIGNED_WHILE_INACTIVE`). §2.2.7. T-creview "F-4 signatures from a period in which the key was not active"; T-security "16. signatures from a suspended period release nothing later (review F-4)". |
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

Two things follow for whoever produces attestations. The signer must know the address of the consumer contract. And `issuedAt` must not be earlier than the block time at which the attestor became active (§2.2.7, check 3g2): an attestation dated before the key's admission fails.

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
| 3g2 | `issuedAt ≥ activeSince(appId, attestor)`: the attestation was issued within the attestor's current active period | FAIL_STALE | `E_SIGNED_WHILE_INACTIVE` | yes |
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
- notify or reverse anything in an application. `TradeSettlement` keeps the milestone SETTLED and the EDSD stays released (A-9, A-10). `EnergyLedger` keeps the ETT, and `EnergyCertificate` keeps the certificate and its serial (T-meter "revoking the PoV record does not make the window mintable again"; T-cert "a revoked GRO record does not free the serial", "a revoked binding record does not free the serial or the certificate");
- suspend an attestor;
- reach another network by itself. Somebody has to export the new status (X-2).

A revoked record cannot be revoked again or reinstated. (T-gate "revocation"; T-security §6.)

#### 2.2.6 Emergency stop and the guardian

`PoVGate.pause()` can be called by the address in `PoVRegistry.guardian()` or by the network admin. `PoVGate.unpause()` can be called only by the network admin. The network admin sets, replaces or removes the guardian with `PoVRegistry.setGuardian` (zero removes it). The right to pause follows the registry: a replaced guardian loses it at once.

While the gate is paused:

- `verify` reverts with `GatePaused` for every application, EDMA's and third parties' alike. No record is created anywhere. Because it is a revert, an application's call reverts with it: `TradeSettlement.settle` and the three verifying entry points of `EnergyApplication` revert and leave nothing behind.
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
| Which attestor keys may attest it | `setFactTypeAttestor(factType, attestor, approved)` | `isFactTypeAttestor` | Under a global schema every attestation's signer must be approved for the schema's fact type (check 3b2). The approval is per fact type, not per application; it is read at every verification and can be withdrawn. Records already made stay. |

The application still admits each key and gives it its organisation and roles (`admitAttestor`); the network's approval is additional. An application owner cannot approve its own keys, and one unapproved key among approved ones fails the claim.

**For an application's own (local) facts none of this applies.** A local schema (`globalFact = false`) takes any non-zero fact type and purpose the application chooses, and the application's own attestors satisfy it without any approval by the network. The network's floor still holds for them: an organisation id, public figures, and network-wide suspension (P-18).

Why purposes are registered: the shared key is (fact type, purpose, fact hash). If applications could spell purposes freely, a second application could use the same fact again under a purpose of its own spelling. A purpose the network registers is a different use of the fact, by design (one bill of lading for ON_BOARD, CUSTOMS and ARRIVAL_QA).

**Active period.** `activeSince(appId, attestor)` is the later of (a) the attestor's admission in the application, or its last change back to ACTIVE there, and (b) the last time a network-wide suspension of the key was lifted. It is zero for a key that is not admitted. The gate refuses an attestation whose `issuedAt` is earlier (check 3g2). So nothing a key signed before admission or during a suspension counts afterwards; an attestation issued exactly at `activeSince` counts. Only a change back to active moves `activeSince`; suspending does not.

**What a deployment must therefore do**, as network admin, for each shared fact type it uses: register the fact type; allow each application for it; register every purpose before any schema that uses it is created; approve every attestor key. Attestations must then be signed with the consumer's address and with `issuedAt` not earlier than the attestor's admission.

(T-registry "shared fact types: purposes and attestors (network admin)"; T-creview "F-1 …", "F-2 …", "F-4 …"; T-security "14." to "16.".)

### 2.3 Using PoV from a contract on EDMA L2

| # | Requirement | Source | Today |
|---|---|---|---|
| L-1 | Any contract on EDMA L2 can submit a claim for its own subjects and receive the verdict in the same call. | DECIDED | ✅ for a contract that an application owner registered as consumer (P-21). T-gate uses a consumer that is not one of EDMA's applications. |
| L-2 | Any contract can read a PoV record and its status. | DECIDED | ✅ `getRecord`, `isValid`, `recordOf`, `getRecordAttestors`, `recordHash` are unrestricted views and work while the gate is paused. T-gate "views", "emergency stop". |
| L-3 | Third parties can deploy contracts on EDMA L2. | DECIDED (follows from L-1) | ✅ The chain is open. This supersedes "token creation is PoV-gated" as a *chain* rule: it is a property of applications that choose to use PoV. Decided (D-15): deployment is open to anyone, as on any OP Stack chain; the restriction lives in the PoV core, where applications are approved. |
| L-4 | An application registers itself, then defines its schemas and admits its attestors (P-15). Applications are approved by EDMA (the network admin); the open-registration switch stays available for later (D-25). | DECIDED (D-18, D-25) | ✅ `registerApplication`. Only the network admin can register while registration is closed, which is the default; `setOpenRegistration(true)` would let anyone. T-registry "registerApplication". |
| L-5 | Third-party use of PoV carries no protocol fee in this phase. | DECIDED (D-19) | As decided: the gate has no fee logic and charges nothing. |

### 2.4 Using PoV from another network

Decided 1 Dec 2026 (D-20): the first export path is a native OP Stack message to Ethereum. It is built and tested against a model of the messenger on one Hardhat chain. **On the local devnet one record and its attestor list have been carried from L2 to the mirror on L1 through the real messenger and portal, by the relayer of §2.4.6. That devnet has no challenge clock and public keys; nothing has run on a public network, and no revocation has been carried on any real chain.**

#### 2.4.1 Components

| Contract | Chain | Role |
|---|---|---|
| `PoVExporter(gate, l2Messenger)` | EDMA L2 | Reads a record from the gate and sends it to the mirror through the rollup's `L2CrossDomainMessenger` (predeploy `0x4200000000000000000000000000000000000007`). Anyone may call it and pays the L2 gas. It cannot send anything the gate does not hold. Its only privileged action is `setMirror`, once, by its deployer; after that nobody has any power over it. |
| `PoVMirror(l1Messenger, exporter, l2ChainId, l2Gate)` | Ethereum L1 | Holds a copy of every exported record with its latest known status. No owner, no admin, not upgradeable. Accepts a call only from the `L1CrossDomainMessenger` while it relays a message whose L2 sender is the exporter. |
| `PoVGatedEscrowExample` | Ethereum L1 | An example of an L1 consumer: an escrow that releases when the mirror reports a VALID record for a given application, subject and schema. A record releases once per escrow, and only after `releaseDelay` seconds on L1 (constructor argument; zero disables the wait). Its events and errors carry an `Escrow` prefix. Marked "example only, not for production" in its source. |
| `MockCrossDomainMessenger` | tests | A model of the OP Stack messenger and of the portal in front of it, with the real gas constants and `baseGas` formula, the failed-message replay rules and a pause flag. It does not model proving a withdrawal, the finality delay, ETH value, message hashing or the gas-estimation address. |
| `script/relay/relay.js` | off-chain | The relayer: proves and finalises an export on L1 (§2.4.6). |

A mirror is bound to one L2 chain id and one gate address for ever. A new gate, or a new chain id (devnet 741, testnet 7410, mainnet 7411), needs a new exporter and a new mirror.

#### 2.4.2 Messages

| Exporter function | Message to the mirror | `minGasLimit` floor | Notes |
|---|---|---|---|
| `exportRecord(recordId, minGasLimit)` | `receiveRecord(record, version, recordHash, nonce)` | `MIN_RECORD_GAS_LIMIT` = 450,000 | The whole `PoVTypes.Record` with its current status, the gate's `RECORD_VERSION`, the gate's `recordHash`, and a per-record nonce. VALID and REVOKED records are both exportable. Can be repeated. |
| `exportStatus(recordId, minGasLimit)` | `receiveStatus(recordId, status, nonce)` | `MIN_STATUS_GAS_LIMIT` = 100,000 | Only the current status: the cheap way to carry a revocation. Anyone may call it, for any record that was exported, any number of times; the status need not have changed. Reverts `RecordNotExported` unless `exportRecord` was called for the record before. |
| `exportAttestors(recordId, minGasLimit)` | `receiveAttestors(recordId, attestors, roles)` | `MIN_ATTESTORS_GAS_LIMIT` = 1,200,000 | Optional: the list itself. Carries no status and no nonce. Reverts `RecordNotExported` unless `exportRecord` was called before. |

All three reject a `minGasLimit` above `MAX_GAS_LIMIT` = 2,000,000 (`GasLimitTooHigh`) or below the floor (`GasLimitTooLow`). The floors exist because a message relayed with too little gas fails on L1; the ceiling because a withdrawal whose gas limit exceeds what one L1 transaction can carry could never be finalised.

**The record floor is 450,000** (400,000 in draft 0.5); the measured worst case of `receiveRecord` rose from 278,195 to 300,725 gas with the changed mirror. The floors are sized from measurements against the mock messenger, recorded in `PoVExporter.sol`: 300,725 gas for the dearest `receiveRecord` (the first record of a subject), 29,304 for the dearest `receiveStatus`, 756,943 for `receiveAttestors` with 16 attestors. The rule the tests enforce is: floor ≥ 1.3 × (measured worst case + 5,000), the 5,000 standing for the proxy in front of the real L1 messenger (T-export "gas"). Measured on the devnet's real messenger, with the exporter and mirror that preceded the review fixes: 278,188 gas inside `receiveRecord` and 78,350 inside `receiveAttestors` with one attestor (§2.4.6). The current mirror has not been measured on a real messenger (O-21).

The nonce grows by one with each `exportRecord` or `exportStatus` of a record (first message: 1). It lets the mirror ignore a status older than the one it holds.

**Finding unsent revocations.** `PoVExporter.isStatusStale(recordId)` is true when the record was exported and the status carried by the latest message sent for it differs from the gate's current status: the record was revoked on L2 after its last export and nobody has sent the revocation. It is false for a record that was never exported and for an unknown id. It compares with what was sent from L2; whether the message has been relayed on L1 is a different question, answered by comparing `PoVMirror.lastNonce(recordId)` on L1 with `exportCount(recordId)` on L2. (T-xreview "isStatusStale is true exactly while the gate's status differs from the last status sent", "a full exportRecord clears it too; a record first exported after its revocation is never stale".)

#### 2.4.3 What the mirror does with a message

- **Authentication.** `msg.sender` must be the L1 messenger and `xDomainMessageSender()` must be the exporter; otherwise `NotMessenger` or `NotExporter`.
- **Format.** `version` must equal the mirror's `RECORD_VERSION` (1), else `UnsupportedRecordVersion`.
- **Integrity.** The mirror recomputes the record hash from the fields with its own `L2_CHAIN_ID` and `L2_GATE` and reverts `RecordHashMismatch` if it differs from the hash sent. It does not re-verify attestor signatures.
- **Fields are written once.** A later message for the same record id with other fields reverts `RecordFieldsMismatch`.
- **Status.** VALID is applied only if the nonce is greater than every nonce seen for the record. REVOKED is applied whenever it arrives and is never undone. A status that arrives before the record's fields is remembered and applies when they arrive; until then the record reads as unknown.
- **One claim on L1.** A uniqueness key is held by one record; a second record with the same key is refused (`UniquenessKeyConflict`).
- **Attestors.** The list is accepted only after the record's fields arrived (`RecordNotMirrored` otherwise; the message can be replayed later), only with 1 to 16 entries, and only if it hashes to the record's `attestorsHash`. It is stored once.
- **Order does not matter.** Messages may be relayed in any order, more than once, or never. Everything the views return depends only on which messages were delivered; the one exception is `receivedAt`, the L1 time of the first delivery.

**The `recordOf(appId, subject)` rule.** On L2 a subject has at most one VALID record at a time and gets a new one only after the previous one was revoked; the gate's `recordOf` names the one created last. The mirror does not see creation order, only `verifiedAt`, an L2 block time that is equal for records of one block. Its rule:

1. take the mirrored records of the subject with the highest `verifiedAt`. A record verified later proves that every earlier one was revoked on L2, even if that revocation has not reached L1, so an earlier record is never returned;
2. if exactly one of them is VALID on the mirror, return it;
3. otherwise (all REVOKED; or several VALID, which means a revocation has not arrived yet) return the one with the numerically lowest record id.

Once the gate's current record of the subject is mirrored and every revocation of the subject's records has been delivered, this returns what the gate's `recordOf` returns, **with one documented exception, accepted as a known limit** (owner decision, 1 Dec 2026): if the subject's last record is REVOKED and an earlier record of the same subject was verified in the same L2 block (verify, revoke, verify again and revoke again, all within one block), both are REVOKED with the same `verifiedAt`, and rule 3 returns the lower id, which may be the earlier of the two. The answer is the same for every order of delivery and is a REVOKED record of the right subject either way. Closing the gap would need a creation sequence number in `PoVTypes.Record`, which it does not carry. `recordOf` can name a REVOKED record in any case: a consumer must check the status of what it returns, and should use a record id it already knows where it has one. (T-xreview "review F-5: mirror.recordOf is a function of the set of delivered messages", eight tests, among them "KNOWN LIMIT (documented in IPoVMirror.recordOf): …".)

Views for L1 contracts: `getRecord`, `statusOf`, `isValid`, `isKnown`, `recordHashOf`, `attestorsHashOf`, `getRecordAttestors`, `attestorsKnown`, `recordVersionOf`, `recordOf(appId, subject)`, `claimedBy(uniquenessKey)`, `receivedAt`, `lastNonce`.

#### 2.4.4 Requirements

| # | Requirement | Source | Today |
|---|---|---|---|
| X-1 | A contract on another network can establish that a given PoV record exists on EDMA L2, read its content (subject, schema, evidence hash, attestors, time), and act on it. | DECIDED (D-20) | ⚠️ Built for Ethereum L1: `PoVExporter.exportRecord`, `exportAttestors`; `PoVMirror.getRecord`, `getRecordAttestors`. Tested against the mock messenger (T-export "export of a VALID record, end to end", "authentication on L1", "integrity of what is mirrored", "attestors on L1"; T-escrow; T-xreview). Delivered once on the local devnet by the relayer, and the mirror matched the gate field by field (§2.4.6; T-relay "the mirror matched the L2 gate field by field"). Not exercised on a public network. Other networks: not built. |
| X-2 | The same contract can learn that the record was later revoked. | PROPOSED; part of D-20 ("records and revocations") | ⚠️ `exportStatus`, or a second `exportRecord`; the mirror then reads REVOKED for good. T-export "revocation", "ordering, duplicates and stickiness"; T-escrow "refuses once the revocation has reached L1 — and only then"; T-xreview "review D-20: finding and sending unsent revocations". Limits: nothing exports a revocation automatically (O-20); a revocation has not been carried on any real chain; it cannot arrive while the L1 messenger is paused (§2.4.5). |
| X-3 | One-Claim stays global: records are issued only on EDMA L2, so a fact used for a claim on network A cannot be reused on network B. | follows from P-5 | ⚠️ There is one ledger, on EDMA L2 (P-5). On L1 the mirror exposes `claimedBy(uniquenessKey)` and refuses a second record for a key. T-export "one-claim and subjects on L1". A zero answer on L1 means "not exported yet", not "free". Same limits as X-1. |
| X-4 | Subjects are network-qualified, so a claim can be about something that lives on another network (an escrow on Ethereum, a token on another L2). | PROPOSED | ❌ The claim has no network field. An application can encode a network inside its opaque `subject`; nothing does. |
| X-5 | The record format is fixed and versioned independently of how it is transported. | PROPOSED | ✅ `RECORD_TYPEHASH`, `RECORD_VERSION` = 1 and `recordHash` (§2.2.4) are defined by the gate, not by the exporter; the hash covers the version and the attestors (through `attestorsHash`) and leaves the status out by design. T-gate "recordHash matches an ethers-side recomputation"; T-export "uses the gate's record type hash on L1", "a message in another record format version is rejected, whatever its hash". |

#### 2.4.5 What a contract on Ethereum can rely on, and what it cannot

It can rely on the following, given the trust listed next:

- A record the mirror returns as known was held by the L2 gate with exactly those fields, for the chain id and gate the mirror was deployed for.
- The record names its application, its consumer, its schema and, through `attestorsHash`, its attestors. If the list was exported, the mirror returns it; a list obtained any other way can be checked against `attestorsHashOf(recordId)`.
- A record the mirror shows as REVOKED was revoked on L2, and will never read VALID again.
- A uniqueness key has at most one record on the mirror.
- The mirror's answers do not depend on the order in which messages were relayed.

It trusts: Ethereum; the rollup's proof system and its challenge window, and whoever can upgrade or pause the rollup's L1 contracts; and the rules of the PoV gate on L2 — who the application admitted as attestors (and, for shared fact types, whom the network approved), what the schema requires, who may revoke. It does not have to trust any EDMA key for the export itself: nobody signs the export and anybody can trigger it.

It cannot rely on:

- **Timeliness.** Nothing is exported automatically. Somebody must call the exporter on L2, and somebody must then prove and finalise the withdrawal on L1 (two L1 transactions). Between the two lies the rollup's withdrawal delay: days on a public network (§2.4.6).
- **Knowing about a revocation in time.** A record revoked on L2 keeps reading VALID on L1 until somebody exports the new status and that message is finalised: the same delay again. During that window an L1 contract that pays out on `isValid` will pay out against a record that is already revoked on L2. A consumer that cannot accept this must add its own waiting period after `receivedAt` (the example escrow's `releaseDelay` shows the pattern; it narrows the window and does not close it), or its own dispute step.
- **Anybody sending the revocation at all.** Revocations are expected to be sent by a keeper: a service that watches the gate's `RecordRevoked` events (or the exporter's `RecordExported` events), calls `exportStatus` for every record for which `isStatusStale` is true, and then proves and finalises each message on L1. The contracts and a relayer script support this (T-xreview "a keeper finds every unsent revocation from the exporter's events and brings L1 up to date"). **No keeper runs today. Who runs one and who pays the L1 gas is an open operational question (O-20).** Anyone with an interest can do the same by hand: the application owner who revoked, or a counterparty who would lose from a stale VALID on L1.
- **Delivery during a pause of the rollup.** `L1CrossDomainMessenger.relayMessage` reverts while the rollup's L1 contracts are paused, and so do proving and finalising on the portal. During a pause no message reaches the mirror, neither new records nor revocations, whoever sends it. The mirror gives no sign of this: a record revoked on L2 during the pause reads VALID until the pause ends and the message is relayed. A relay attempted during the pause reverts and changes nothing; the message is not lost. A consumer that pays out on VALID should also read `paused()` on the address `MESSENGER()` returns and refuse to act while it is true. The pause is controlled by the rollup's guardian, not by the consumer. (T-xreview "LIMIT (documented in IPoVMirror): while the L1 messenger is paused a revocation cannot reach L1, and the mirror keeps saying VALID", "a failed message cannot be replayed during a pause either".)
- **"Not on the mirror" meaning "does not exist" or "free".** The mirror knows only what was exported. `claimedBy` returning zero says nothing about the L2 ledger.
- **The current standing of an attestor.** Suspension and revocation of attestors, and the network's approval of them, are not mirrored; the mirror shows who signed, not whether they are still trusted.
- **`recordOf(appId, subject)` in one corner case.** The tie described in §2.4.3. A consumer that knows the record id should use it.
- **Delivery after a failed relay.** A message whose first execution on L1 fails is not lost, but somebody has to replay it. A successful message can never be relayed again.

The options that were considered for transport differ in what the consumer has to trust; the first row is what was built:

| Mechanism | Reaches | Speed | Consumer trusts |
|---|---|---|---|
| Native rollup message (built): the record is sent through the OP Stack messenger and finalised like a withdrawal | Ethereum directly; others via a second hop | Slow (the withdrawal delay, days) | Ethereum and EDMA's fault-proof system |
| Messaging network relays the record | Many networks | Minutes | The messaging network's validators |
| EDMA-signed certificate | Any network | Immediate | An EDMA signing key |
| Attestor signatures re-checked on the destination | Any network | Immediate | The attestors — but **not** One-Claim or revocation, which only EDMA L2 knows |

The last row is why export cannot be signatures alone.

#### 2.4.6 The relayer, and what has been exercised on the devnet

`packages/contracts/script/relay/` holds a relayer (`relay.js`, `lib.js`, `run.sh`, and a `README.md` that is the reference for it). It is a Node script with ethers v6 that runs in a container. For each export it reads the L2 receipt, finds a dispute game of the portal's respected game type that covers the withdrawal's L2 block, builds and locally verifies the storage proof, sends `proveWithdrawalTransaction`, waits for the delays, sends the finalize transaction, replays a message the L1 messenger holds as failed, and at the end compares every field of the mirrored record with the gate's. Every stage reads the chain first and does only what is missing, so it can be stopped and started again, and run from a scheduler (`--all-pending --no-wait`). It supports `OptimismPortal2` (dispute games) only. It never makes a move in a game; it resolves a game whose clock has run out if nobody else has. The pure parts are unit-tested against a fixture captured from the devnet run (T-relay).

**What was exercised** (the relayer's README and the fixture `test/relay/fixtures/devnet-export.json`, captured 1 Dec 2026, 10:58 UTC):

- On the local devnet (L2 chain 741, L1 chain 900, OP Stack contracts of October 2024, `OptimismPortal2`), one `exportRecord` and one `exportAttestors` (one attestor) were proven, finalised and executed on L1. The whole path for the two messages took 59 seconds. The mirror then matched the L2 gate field by field, including `recordHash`, the record version and the attestor list.
- Gas, from the fixture: prove 214,695 and 210,435; finalize 449,186 (record) and 244,360 (attestors); inside the mirror, `receiveRecord` used 278,188 and `receiveAttestors` 78,350.
- The export was sent with `minGasLimit` 400,000, the record floor of the exporter of that time. **The run therefore used the exporter and mirror that preceded the review fixes.** The contracts described in this draft (record floor 450,000, the new `recordOf` bookkeeping) have not been carried through a real messenger.

**Why this says little about a public network.** The devnet's respected game type is 254, whose challenge clock is zero; `proofMaturityDelaySeconds` is 12 and `disputeGameFinalityDelaySeconds` is 6; no `op-challenger` runs, so the relayer resolved the game itself; every key is public. On Sepolia the delays are those the testnet is deployed with: the relayer's README gives about 7 days with the standard OP Stack values, and the migration plan (R1) estimates at least 4 days with the minimum delays its target release allows. The relayer reads the parameters from the contracts and prints them.

**Not exercised on any live chain:** a status (revocation) message; an attestor list of 16; the replay of a failed message; finalizing with a proof submitted by another address; a challenged, lost or blacklisted game; and the corrected gas estimate for finalize (`finalizeWithdrawalTransactionExternalProof` from the estimation address) — the devnet run finalized with a fallback, and the corrected call was checked only with `eth_estimateGas` at historical blocks. The ABI fragments in `lib.js` are those of the October 2024 contracts and must be checked against the release deployed on Sepolia before the first run there.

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

Not changed by the contract work. The statuses are those of the 30 Nov review of the devnet. Decided 1 Dec 2026: the public testnet settles on Sepolia, with an up-to-date OP Stack and properly configured fault proofs. That testnet does not exist yet; `EDMA_L2_Testnet_Migration_Plan.md` is the plan for it. The rows below describe the local devnet.

| # | Requirement | Source | Today |
|---|---|---|---|
| C-1 | Transaction data is posted to Ethereum L1 (data availability). | HIW §8.1 | ✅ on devnet, to a local L1 (chain 900) |
| C-2 | State roots are proposed to L1; withdrawals finalise after a 7-day challenge window. | HIW §8.1, RM §2.2 | ⚠️ Roots are proposed, but with a devnet-only game type (254) whose challenge clock is zero, no challenger, and delays of seconds. This underpins the export of §2.4: on the devnet a mirrored record is only as good as the devnet's proposer, whose key is public (§2.4.6). |
| C-3 | ETH and EDM move L1↔L2 through the canonical OP Standard Bridge. | HIW §3.6, PLAN | ❌ EDM is not bridged on devnet. `BurnReserve` works with a standard bridged EDM by holding it in a sink, and has been tested with mock tokens only (§9). Decided 1 Dec 2026: a native EDM bridge with a real burn before mainnet; not designed. |
| C-4 | EDSD can be bridged to Ethereum. | DECIDED | ❌ `EDSD` has no bridge-specific code and no bridge path has been exercised. The migration plan (§2.5) describes the standard-bridge path for an L2-native token; whether it works with EDSD's lock rule and pause has not been tested. |
| C-5 | End users should not need ETH (paymaster). | PLAN W5 | ❌ Not started. |
| C-6 | Privileged roles (sequencer, batcher, proposer, upgrade owner) are held by controlled keys. | implied | ❌ All are public test keys. Acceptable only on a local devnet. The contract admin roles are in the same position on the devnet (§10). |
| C-7 | Chain ids: 741 for the local devnet only; 7410 for the public testnet; 7411 for mainnet. | DECIDED (§14) | ⚠️ The devnet runs on 741. No contract hard-codes an id. `hardhat.config.js` has entries for 7410 (`edma_testnet`) and 7411 (`edma_mainnet`) that take their RPC URL and key from the environment; neither network exists. 7410 has not been registered in `ethereum-lists/chains` (migration plan, stream J; on the owner's pre-testnet list). |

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
| **Pauser** | Pauses one contract; cannot unpause it. | `PAUSER_ROLE` on `EDSD`, `TradeSettlement`, `EnergyApplication`, `BurnReserve` (a separate role on each). `FeeRouter` has no pause. |
| **Trade operator (EDMA)** | Creates orders, records funding (which mints locked EDSD), freezes and cancels. | `OPERATOR_ROLE` on `TradeSettlement`. |
| **Energy operator (EDMA)** | Registers devices with their producer, device file, maximum power and commissioning time; retires them (final); sets their maximum power. | `OPERATOR_ROLE` on `EnergyApplication`. |
| **Buyback operator (EDMA)** | Takes EDSD out of the burn reserve within the admin's limits, buys EDM off-chain, returns with at least the EDM the price bound requires. | `OPERATOR_ROLE` on `BurnReserve`. |
| **Redeemer (EDMA)** | Settles or rejects EDSD redemption requests. | `REDEEMER_ROLE` on `EDSD`. |
| **Admin** | One default admin per contract: grants and revokes that contract's roles, unpauses it, and sets its parameters (§10). It cannot be renounced. | `DEFAULT_ADMIN_ROLE` on `EDSD`, `TradeSettlement`, `FeeRouter`, `BurnReserve`, `EnergyApplication`. |
| **Buyer** | Funds an order off-chain. | None. The buyer does not appear on-chain. |
| **Supplier** | Receives each tranche when its milestone passes. | One address per order (`Order.supplier`). |
| **EDSD holder** | Anyone holding free EDSD; a holder can request redemption. [DECIDED] | Any address. |
| **Energy producer** | Receives the ETT of its devices; converts 100 ETT into a CLE certificate. | The `producer` address a device was registered to (fixed for the device). |
| **Certificate holder** | Holds, transfers and retires certificates. | Owner of the ERC-721 token in `EnergyCertificate`. |
| **Exporter caller, relayer** | Calls `PoVExporter` on L2; proves and finalises the message on L1. Anyone. | No role. `script/relay/relay.js` is a relayer (§2.4.6); nobody runs it as a service. |
| **Keeper for revocations** | Would watch for revoked records that were exported, send their status to L1 and relay it. | Does not exist. Who runs it and who pays is open (O-20). |
| **Governance** | "Will transition to DAO". [CODE] | Nothing on-chain. The old `ParameterStore` is in `legacy`; no contract ever read it. |

---

## 5. Assets

| Asset | What it is meant to be | Today |
|---|---|---|
| **ETH** | Gas. | ✅ |
| **EDM** | The protocol token. Fixed 500M supply on Ethereum L1 (`0xf6fb…5029`), bridged to L2. Burned from protocol fees toward a 100M floor. [RM §4.5] | ❌ Not present on L2. `BurnReserve` refers to an EDM token address given at deployment; the tests use mock tokens (`src/economics/test/`). Decided 1 Dec 2026: bought-back EDM is held in a sink on L2 for now; a native EDM bridge with a real burn is to be built before mainnet (§9.2). |
| **EDSD** | "EDMA Settlement Dollar": a dollar token minted 1:1 against funds received, held **locked in the supplier's wallet** until a milestone passes PoV, then **freely transferable, bridgeable to Ethereum, and redeemable by any verified holder**. [DECIDED] See §7.2. | ⚠️ `EDSD` is an ERC-20 (6 decimals) with locked balances, release, free transfer, redemption and a pause, all tested (T-edsd, T-security §10). Missing: the bridge (C-4). Holder verification is done off-chain by decision (D-22); the on-chain hook stays unset. |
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

`TradeSettlement` is a registered consumer of one PoV application. Its gate, registry, EDSD token, fee router and application id are fixed at deployment (immutable). It holds no EDSD: the money sits in the supplier's wallet as locked EDSD, and `TradeSettlement` holds `CONTROLLER_ROLE`, with which it mints locks and releases or reclaims its own.

Constructor: `TradeSettlement(gate, edsd, feeRouter, appId, admin, adminDelay, treasury, burnReserve)`.

**Roles.**

| Role | Can |
|---|---|
| `OPERATOR_ROLE` | `createOrder`, `fundOrder`, `setFrozen`, `cancelMilestone`, `cancelOrder` |
| `PAUSER_ROLE` | `pause` |
| `DEFAULT_ADMIN_ROLE` | `unpause`, `setTreasury`, `setBurnReserve`, grant and revoke the two roles above |
| nobody | `settle` is open to any caller |

The constructor grants only the admin role. No role can release a tranche; that needs a PASS (T-trade "no operator or admin function releases EDSD: the only way from locked to free is settle").

**Admin model** [DECIDED, D-17], the same on `EDSD`, `TradeSettlement`, `FeeRouter`, `BurnReserve` and `EnergyApplication` (OpenZeppelin `AccessControlDefaultAdminRules`; the first four through the shared base `PermanentAdmin`, `EnergyApplication` with the same two overrides of its own):

- There is exactly one default admin. `DEFAULT_ADMIN_ROLE` cannot be granted with `grantRole`, so there is never a second one.
- It changes hands in two steps with a delay: the admin calls `beginDefaultAdminTransfer`; after `defaultAdminDelay` seconds the new admin calls `acceptDefaultAdminTransfer`. The admin can cancel in between.
- **It cannot be renounced.** `beginDefaultAdminTransfer(address(0))` and `renounceRole(DEFAULT_ADMIN_ROLE, …)` both revert `DefaultAdminRequired`. A pauser can pause and only the admin can unpause, so a contract without an admin could be paused for ever; that state can no longer be reached. Other roles can still be renounced by their holder.
- The delay is the `adminDelay` constructor argument. The contracts accept zero ("zero is allowed (devnets)"); the transfer is then still two-step but immediate.
- The delay protects the hand-over of the admin role only. What the admin does — granting a role, changing a parameter — takes effect at once (§17, money F7).
- Whether the admin is a multisig is a matter of which address is given at deployment. The contracts cannot tell.

(T-edsd and T-trade "default admin: one account, two-step and delayed (D-17)"; T-fee "access control"; T-meter "the admin role is handed over in two steps, after the delay given at deployment"; T-burn "the admin role moves in two steps, after the delay, and cannot be granted directly"; not renounceable: T-mreview "F8: the default admin cannot be renounced or handed to the zero address", T-blimits "the admin cannot be renounced (F8)", T-ehard "the default admin cannot be renounced or handed to nobody".)

**Pause** [DECIDED, D-17]. `pause()` needs `PAUSER_ROLE`; `unpause()` needs the default admin, so a pauser cannot undo its own stop. While `TradeSettlement` is paused:

| Reverts (`EnforcedPause`) | Still works |
|---|---|
| `createOrder`, `fundOrder`, `settle` (also for an unfunded order, which would otherwise only be rejected) | `cancelMilestone`, `cancelOrder`, `setFrozen` (the operator can unwind); `setTreasury`, `setBurnReserve`, role administration; all views |

Three independent pauses can stop a settlement: this one, EDSD's (§7.2; `release` reverts, so a settlement that would pass reverts as a whole) and the gate's (§2.2.6; `settle` reverts with `GatePaused`). In each case nothing is recorded and the same evidence settles once the pause is lifted. Cancelling works under all three, because `EDSD.reclaim` is exempt from EDSD's pause. (T-trade "emergency pause (D-17)", "the three pauses together (gate, EDSD, settlement)".)

**Order lifecycle.**

| Order status | Meaning | Reached by |
|---|---|---|
| CREATED | Schedule fixed; nothing minted. | `createOrder` |
| FUNDED | Every milestone is locked EDSD in the supplier's wallet. | `fundOrder` |
| COMPLETED | No milestone is PENDING and at least one settled. | the last `settle`, or `cancelMilestone` on the last pending milestone when at least one settled |
| CANCELLED | Cancelled by the operator. | `cancelOrder` (from CREATED or FUNDED, even if some milestones settled); or `cancelMilestone` on the last pending milestone when none settled |

| Milestone status | Meaning |
|---|---|
| PENDING | Not yet settled. May be `frozen`. |
| SETTLED | Released by `settle`; carries `recordId` and `receiptId`. Final. |
| CANCELLED | Its locked EDSD was reclaimed (burned). Final. |

COMPLETED and CANCELLED are final for the order. An order id can be used once.

### 7.1 Order setup

| # | Requirement | Source | Today |
|---|---|---|---|
| A-1 | An order has a total value (in EDSD), a corridor, a supplier, and a schedule of milestones, each with a weight. | HIW §3.1 | ✅ `TradeSettlement.createOrder(orderId, supplier, corridorId, totalValue, milestones)`; 1 to 32 milestones (`MAX_MILESTONES`), each with id, weight in basis points and schema. The supplier must be neither the current treasury nor the current burn reserve (`SupplierIsFeeRecipient`; §7.2). The total must be above zero and at most `type(uint160).max` (about 1.4 × 10^42 EDSD); more reverts `TotalValueTooLarge`. T-trade "createOrder", "rejects a total above 2^160 - 1; accepts exactly that"; T-mreview "regression (review F6): an order whose supplier is the treasury or the burn reserve cannot be created". |
| A-2 | Milestone weights of one order sum to 100%. | implied by HIW §4 | ✅ Reverts `WeightsNotHundredPercent` unless the weights sum to exactly 10000; a zero weight reverts. T-trade. |
| A-3 | Once an order is funded, its schedule cannot be changed silently. | DECIDED (D-14: created and funded only by the EDMA operator; schedule fixed at creation) | ✅ Stricter than first proposed: the schedule, supplier, total and schemas are fixed at `createOrder` and no function changes them, funded or not. The operator can still freeze or cancel a milestone; both emit events. T-trade "rejects an order id already used, in any state". |
| A-4 | Each milestone type has a schema (§2.1). | HIW §3.1 | ✅ `PoVRegistry.setSchema`; `createOrder` reverts `SchemaNotActive` for a schema that is unknown, deactivated or belongs to another application. T-trade. |
| A-5 | Which schema applies to a milestone is fixed by the order, not chosen at claim time. | PROPOSED | ✅ `Milestone.schemaId` is stored at creation; `settle` takes no schema argument and builds the claim itself. T-security §1. If the application owner deactivates the schema after the order was created, or the network admin withdraws the application's allowance for the fact type, the milestone cannot settle until that is undone (deactivation cannot be undone; T-trade "schema deactivated after the order was created"); see O-4. |

**Fee terms are fixed at funding.** `fundOrder` copies into the order the rate and the cumulative cap the fee router has at that moment for the order's corridor (`FeeRouter.feeTerms`), and into each milestone its per-tranche cap (`FeeRouter.trancheCap`), and emits `OrderFeeTermsFixed(orderId, rateBps, cumulativeCapBps)`. Every later `settle` of that order computes its fee from the copy with the pure `FeeRouter.computeFee`. A change of the fee router's configuration reaches only orders funded after it. `feeTermsOf(orderId)` returns `(fixed, rateBps, cumulativeCapBps)`, false and zero until the order is funded; `trancheFeeCapOf(orderId, milestoneId)` returns a milestone's cap. If the router has no terms for the fee code, `fundOrder` reverts and nothing is minted. (T-mreview "F4: the fee terms of an order are fixed when it is funded", seven tests; T-mstate.)

**Tranche rounding rule.** Amounts are fixed at `createOrder`: `amount_i = totalValue × weight_i / 10000`, rounded down, for every milestone except the last; the last takes `totalValue` minus the sum of the others. The amounts therefore sum to `totalValue` exactly. An order so small that a tranche would be zero is rejected (`ZeroTranche`). (T-trade "tranche rounding".)

### 7.2 EDSD: funding, lock, release, redemption

Decided 30 Nov [DECIDED]; replaces "EDSD never leaves the rail" and "circulating EDSD always equals active escrow" from [HIW].

`EDSD(admin, adminDelay)` is an ERC-20 named "EDMA Settlement Dollar", symbol `EDSD`, 6 decimals. A locked balance is real tokens in the holder's wallet: `balanceOf` includes it, and `lockedOf(holder)` says how much of it cannot move. One rule, applied to every debit (transfer, `transferFrom`, burn, redemption escrow), keeps the balance at or above the locked amount; otherwise the call reverts `InsufficientFreeBalance`. The only way to create EDSD is `mintLocked`. The only ways to destroy it are `reclaim` and `settleRedemption`.

**Locks belong to the controller that minted them.** A lock is identified by (controller, lock id), where the controller is the account that called `mintLocked`. `release` and `reclaim` act only on the caller's own locks, so one controller can never release, reclaim or pre-empt (by using the id first) the lock of another; the same lock id under two controllers names two unrelated locks. `getLock(controller, lockId)` reads a lock, and the events `LockedMint`, `Released` and `Reclaimed` carry the controller as an indexed last argument. A revoked controller keeps no hold on its lock ids, and a re-granted one finds its locks as it left them. (T-mreview "F5: a lock belongs to the controller that minted it".)

**A fee recipient is never the lock's holder.** `release` reverts `FeeRecipientIsHolder` if a fee recipient is the holder of the lock: the "fee" would never leave the wallet while every event and receipt reported it as paid. `TradeSettlement.createOrder` refuses a supplier that is the treasury or the burn reserve. If the admin later makes an open order's supplier a fee recipient, `settle` of that supplier's milestones reverts with the EDSD error until the admin sets another address; cancelling still works. (T-mreview "F6: a fee recipient can never be the lock's holder".)

**Roles.**

| Role | Can |
|---|---|
| `CONTROLLER_ROLE` (held by `TradeSettlement`) | `mintLocked`; `release` and `reclaim` of its own locks |
| `REDEEMER_ROLE` | `settleRedemption`, `rejectRedemption` |
| `PAUSER_ROLE` | `pause` |
| `DEFAULT_ADMIN_ROLE` | `unpause`, `setHolderVerifier`, grant and revoke the three roles above |

The admin model is the one described at the top of §7. A controller creates EDSD, so `CONTROLLER_ROLE` is the root of trust of the token: whoever can grant it — the default admin, at once — can mint (§16).

**Pause.** While EDSD is paused:

| Reverts (`EnforcedPause`) | Still works |
|---|---|
| `transfer`, `transferFrom`, `mintLocked`, `release`, `requestRedemption`, `settleRedemption` | `reclaim` (burns a locked balance, so an order can be unwound); `rejectRedemption` (returns escrowed tokens to the holder who sent them); approvals, role administration, all views |

The two exceptions move tokens through a private function that skips the pause check but keeps the lock rule; nothing else calls it. What they return or unlock still cannot move while the pause lasts. (T-edsd "emergency pause (D-17)": "blocked while paused, working again after unpause", "still available while paused".) Because every transfer stops, a paused EDSD also stops `BurnReserve.openBuyback`, `cancelBuyback` and `sweepAfterCap`, which move EDSD; what that means for open buybacks is in §9.2 (T-blimits "EDSD paused (F3): what the reserve can and cannot do, and the deadline clock").

| # | Requirement | Today |
|---|---|---|
| E-1 | **Mint.** Only an EDMA operator role may mint, after the buyer's funds are received, for a specific order, recording a payment reference on-chain. | ✅ `TradeSettlement.fundOrder(orderId, paymentRef)` (operator only) calls `EDSD.mintLocked` once per milestone; the reference is non-zero and is stored on the order and emitted in `LockedMint` and `OrderFunded`. That the funds were in fact received is the operator's statement; nothing on-chain proves it. T-trade "fundOrder"; T-edsd "mintLocked". |
| E-2 | **Where it sits.** Minted EDSD appears in the **supplier's wallet** from the start, as a locked balance split per milestone. The supplier can see the money exists. | ✅ One lock per milestone, held under `TradeSettlement` as controller, lock id = `subjectOf(orderId, milestoneId)`; `balanceOf` and `lockedOf` of the supplier both rise. T-edsd "mintLocked"; T-trade "mints every tranche as locked EDSD in the supplier's wallet"; T-mreview "the lock id TradeSettlement uses is still subjectOf(orderId, milestoneId), which is also the PoV subject". |
| E-3 | **Locked means immovable.** A locked balance cannot be transferred, bridged or redeemed. | ✅ T-edsd "locked tokens cannot move (E-3)"; T-security §10. No bridge exists; any bridge that moves tokens by transfer would meet the same rule. |
| E-4 | **Release.** When the milestone's claim passes PoV, its tranche unlocks in the supplier's wallet, minus the protocol fee. | ✅ `EDSD.release(lockId, feeRecipients, feeAmounts)`, called only from `TradeSettlement.settle` after a PASS. T-edsd "release (E-4, E-5)"; T-trade "settle: happy path". |
| E-5 | **Fee.** The fee is taken from the tranche in EDSD at release and sent to the treasury (§9). In the example: 20,000 tranche, 100 fee, 19,900 to the supplier. [HIW §4.2] | ✅ The fee is moved in EDSD inside `release`: half to the treasury address, half to the burn-reserve address (F-5, F-6). Neither can be the supplier. The amount follows the terms fixed when the order was funded (§7.1). T-edsd "release (E-4, E-5)"; T-trade "fees go to the treasury and burn reserve set at the time of settlement"; T-mreview "F4: …", "F6: …". |
| E-6 | **Free after release.** Unlocked EDSD is an ordinary token: transferable to any address on EDMA L2 and bridgeable to Ethereum. Holding and transferring are unrestricted (D-22). | ⚠️ Transferable: ✅ while the token is not paused (T-trade "the supplier can transfer released EDSD to any address, and only the released part"), except to the token contract itself (E-10). Bridgeable: ❌ (C-4). |
| E-7 | **Redemption.** Any verified holder can redeem unlocked EDSD 1:1 with EDMA; redeemed EDSD is burned. The holder is verified off-chain by EDMA at redemption; the on-chain verifier hook stays unset (D-22). | ✅ The flow is built and tested (below): EDMA's redeemer settles a request, which burns the EDSD, or rejects it, which returns it. The verification and the 1:1 payout happen off-chain and are not visible on-chain. The hook exists and is tested with a mock (T-edsd "holder verifier (D-22 hook)"); the admin could set it at any time. |
| E-8 | **Must-Fund (I-3).** A milestone can settle only if its full tranche is present as locked EDSD in the supplier's wallet. | ✅ `settle` proceeds only for a FUNDED order, and `EDSD.release` reverts unless that milestone's lock is LOCKED. T-trade; T-security §11. |
| E-9 | The whole order is funded before shipping begins. | ✅ `fundOrder` mints every milestone in one transaction; there is no partially funded state. `settle` on a CREATED order is rejected with FAIL_PENDING_FUNDS. T-security §11. Decided (D-9): full funding only, in one step; no partial funding or top-up in this version. |
| E-10 | **No EDSD into the token contract.** EDSD cannot be sent or minted to the EDSD contract's own address, where it would be stuck. The one exception is the escrow made by `requestRedemption`. The token contract cannot hold a lock or be a fee recipient. | ✅ Reverts `InvalidRecipient`; `mintLocked` and `release` reject the token contract as holder and as fee recipient; `TradeSettlement` rejects it as treasury or burn reserve. T-edsd "EDSD sent directly to the token contract"; T-trade "admin". [BUILT, hardening, 1 Dec] |
| E-11 | **Emergency pause and admin model on EDSD and on settlement.** | ✅ As described above, including that the admin cannot be renounced. [DECIDED, D-17] T-edsd and T-trade "default admin: one account, two-step and delayed (D-17)", "emergency pause (D-17)"; T-mreview "regression (review F8): a pause can no longer be made permanent — there is always an admin to lift it and to revoke the pauser". That the admin is a multisig is not something the contracts establish (G-3). |

**Redemption as built** (T-edsd "redemption (E-7)", "holder verifier (D-22 hook)"):

1. *Request.* A holder calls `requestRedemption(amount, payoutRef)`. If a holder verifier is set, the caller must pass `isVerified`, else `HolderNotVerified`. The amount moves from the holder into the EDSD contract (escrow); only free balance can be escrowed. The request gets a numeric id, starting at 1, and state PENDING. Not possible while paused.
2. *Settle.* After paying out off-chain, the redeemer calls `settleRedemption(id)`: the escrowed EDSD is burned and `totalRedeemed` rises. Not possible while paused.
3. *Reject.* If the payout cannot be made, the redeemer calls `rejectRedemption(id, reason)`: the escrowed EDSD returns to the holder as free balance. Possible while paused.

A request has no deadline and the holder cannot withdraw it; it stays PENDING until the redeemer acts. The verifier gates redemption requests only; transfers are never restricted by it.

**Reclaim** [DECIDED, D-21: the operator can reclaim locked EDSD at any time while the milestone is unsettled]. A lock that is still LOCKED can be burned by the controller that minted it with `EDSD.reclaim(lockId, refundRef)`. `TradeSettlement` calls it from `cancelMilestone` and `cancelOrder`, both operator-only, with a non-zero refund reference, and both available under every pause. The refund itself is made off-chain. A released lock cannot be reclaimed (T-trade "the operator cannot take back EDSD that was already released").

**Consequences of this model:**

1. *Taking locked EDSD back.* Decided (D-21): operator reclaim, as built, above.
2. *Who is a "verified holder".* Decided (D-22): checked off-chain by EDMA at redemption. Free transfer to any address [E-6] means EDSD can be held by parties EDMA has never seen; they are checked only when they ask to redeem.
3. *Reserves.* Open (O-10). Unlocked EDSD circulates indefinitely, so EDMA holds the corresponding funds until redemption, not just until the supplier is paid. The contract exposes `totalSupply`, `totalLocked`, `pendingRedemptions`, `totalRedeemed` and `totalReclaimed`; it holds no reserves and proves none.
4. *Legal classification.* Open (O-9). A freely transferable, bridgeable, redeemable dollar token is a different thing from the "utility/settlement" token [PLAN] assumed for its Week 4 legal review. This needs that review before design is final. It is flagged here, not assessed.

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
| The fee computed is inconsistent, or EDSD refuses (for example because it is paused, or because the supplier has since become a fee recipient) or misreports the release | `InvalidFeeQuote`, `ReleaseMismatch`, or the EDSD error (`EnforcedPause`, `FeeRecipientIsHolder`) |

Because the call is atomic, a revert after the gate passed also undoes the gate's record and the claimed fact (T-trade "if EDSD refuses the release, the whole settlement reverts: no record, no claimed fact, no state"). `InvalidFeeQuote`, `ReleaseMismatch` and `GatePassWithoutRecord` are defensive checks against a fee router, token or gate that misbehaves; with the real contracts they cannot trigger, and they are tested through mocks (T-mreview "defensive: InvalidFeeQuote (a fee router that returns nonsense)", "defensive: ReleaseMismatch (an EDSD that reports a different net)", "defensive: GatePassWithoutRecord (a gate that says PASS and names no record)").

**2. Recorded rejection (no revert; `settled = false`; `SettlementRejected(orderId, milestoneId, outcome, reason)` is emitted; the milestone stays PENDING and can be settled later with good evidence):**

| Condition | Outcome | Reason |
|---|---|---|
| The order is not FUNDED | FAIL_PENDING_FUNDS | `E_ORDER_NOT_FUNDED` |
| The milestone is frozen | FAIL_REVOKED | `E_MILESTONE_FROZEN` |
| The gate does not return PASS | the gate's outcome | the gate's reason (§2.2.2); for example FAIL_INCOMPLETE, `E_FACT_TYPE_NOT_ALLOWED` when the network has withdrawn the application's allowance (T-mreview "the fact-type allowance is withdrawn while an order is open") |

The first two are decided before the gate is called, in that order, so the evidence is not consumed. (T-trade "settle: rejections that do not revert".)

**3. Settlement (`settled = true`), in this order within one transaction:** the gate returns PASS and writes the record; the fee is computed with `FeeRouter.computeFee` from the tranche, the rate, the milestone's per-tranche cap and the cumulative cap fixed at funding, the order total and the fees the order has already paid; the milestone becomes SETTLED and keeps the record id, the receipt id, the fee, the treasury share and the time; if no milestone is left PENDING the order becomes COMPLETED; EDSD releases the lock, sending the two fee shares to the treasury and the burn reserve; `MilestoneSettled` is emitted. `settle` is guarded against reentrancy and writes its own state before asking EDSD to move anything (T-trade "settle: reentrancy").

**Gas.** T-gas sets ceilings of 670,000 gas for a settlement with one attestation and 757,000 with two. The figures recorded in that file for the code after the review fixes are 582,654 and 565,578 (first and later milestone, one attestation) and 658,670 and 642,918 (two attestations); the file notes that the fixes added no storage to a settlement. These figures were not re-measured for this draft.

| # | Requirement | Source | Today |
|---|---|---|---|
| A-6 | Settlement is one atomic transaction: verify the claim (PoV) → record → release EDSD → fee → burn → receipt. | HIW §3.3, P-8 | ⚠️ One transaction: verify, record, release, fee, and the data a receipt is built from (T-trade "settle: happy path"; T-security). Inside the transaction, half of the fee is moved to the burn-reserve address in EDSD; by decision D-7 the burn itself happens later, outside settlement, through `BurnReserve` (F-6). |
| A-7 | Tranche = order total × milestone weight. | HIW §4 | ✅ With the rounding rule of §7.1. T-trade "tranche rounding". |
| A-8 | A milestone settles at most once. | implied | ✅ `MilestoneNotPending`; also the gate's check 5 and the EDSD lock state. T-trade "settling twice"; T-security §3. |
| A-9 | A milestone whose record is revoked, or that is frozen by a revocation upstream, cannot settle. | HIW §3.5, P-10 | ✅ as decided in D-10. A frozen milestone cannot settle: `setFrozen` (operator), `E_MILESTONE_FROZEN` (T-trade "setFrozen"). Freezing is an operator action; nothing links `PoVGate.revoke` to a freeze automatically. A milestone's own record exists only once it has settled, so the first half of the sentence reduces to A-10. |
| A-10 | When evidence for a paid milestone is later found wrong: unpaid milestones freeze; "paid slices remain paid"; the revocation counts against the attestors who signed. | HIW §3.5, CODE | ✅ as decided in D-10 (no on-chain clawback; the operator can freeze unpaid milestones). Paid slices remain paid: no function takes released EDSD back (T-trade). The revocation counts against the attestors: `reversalCount` (T-gate). Unpaid milestones do not freeze by themselves; the operator calls `setFrozen` for each (T-trade). |

**Freeze.** `setFrozen(orderId, milestoneId, frozen, reason)` works on a PENDING milestone of a CREATED or FUNDED order. It moves no EDSD. A frozen milestone can be unfrozen or cancelled.

**Cancel.** `cancelMilestone` works on a PENDING milestone of a FUNDED order and burns its lock. `cancelOrder` on a CREATED order only marks it CANCELLED; on a FUNDED order it burns every PENDING milestone's lock and leaves settled milestones settled. (T-trade "cancelMilestone", "cancelOrder".)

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

---

## 8. Stream B — energy and certificates

Built on 1 Dec 2026 as the second application on PoV; decisions D-12 and D-13. Reworked the same day after the internal review (§17): devices have validity intervals, the producer is part of what the meter attestor signs, registries and energy programmes are allow-listed, serials have one spelling. Three contracts, none upgradeable:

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
| `DEFAULT_ADMIN_ROLE` (admin model of §7; cannot be renounced) | `unpause`, `setMeterSchema`, `setCarbonSchema`, `setSerialBindSchema`, `setRegistryAllowed`, `setEnergyProgramme`, role administration |

No role can mint (T-meter "no role lets anyone mint ETT without a verified window").

**Schemas.** The admin chooses which schema of the energy application is in force for each of the three claim types. A schema is accepted only if it is active, is a global fact, and has the fixed fact type and purpose below, so a change of schema can never open a second key space for the same window or serial (T-meter "schemas", "moving to a new schema version keeps every minted window unmintable"). The required roles, the number of attestations and the freshness window belong to the schema and are set by the PoV application owner; the contracts do not fix them. Because the schemas are global, the network admin must have registered both fact types, registered the three (fact type, purpose) pairs, allowed the energy application for the fact types, and approved every attestor key for the fact type it attests (P-20, P-25).

| Claim | Fact type | Purpose | Subject (what attestors sign) | Fact hash |
|---|---|---|---|---|
| Meter window | `keccak256("METER_WINDOW")` | `keccak256("ETT_MINT")` | `keccak256(abi.encode("METER_WINDOW", deviceId, producer, windowStart, windowEnd, kWh))` | `keccak256(abi.encode(deviceId, windowStart, windowEnd))` |
| Carbon claim | `keccak256("REGISTRY_SERIAL")` | `keccak256("GRO_ISSUE")` | `keccak256(abi.encode("CARBON", projectId, vintage, registryId, keccak256(bytes(serial)), tCO2Amount, beneficiary, programmeType))` | `keccak256(abi.encode(registryId, keccak256(bytes(serial))))` |
| Serial binding | `keccak256("REGISTRY_SERIAL")` | `keccak256("CLE_BIND")` | `keccak256(abi.encode("CLE_BIND", tokenId, registryId, keccak256(bytes(serial)), programmeType))` | same as the carbon claim's |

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
- the serial is in canonical form: ASCII `0-9`, `A-Z` and `-` only, 1 to 128 bytes (`SerialNotCanonical`, `SerialTooLong`, `EmptySerial`). Lower case, whitespace and every other byte are refused. `EnergyCertificate.isCanonicalSerial` exposes the check. Converting a registry's own notation to this form is an off-chain convention the attestors of that registry must share.

Accepted limit: a serial that names a range of units is one opaque string. Two different strings whose ranges overlap are two different keys; refusing the second is a duty of the registry attestor, off-chain (T-cert "KNOWN LIMIT (documented): overlapping serial RANGES are different strings; refusing them is the registry attestor's duty"; §17).

**CLE.** `mintCLE(count, programmeType)` consumes exactly `100 × count` ETT from the caller's own balance and mints `count` certificates to the caller (1 to 50 per call, `MAX_CLE_PER_CALL`). Each CLE has `quantity = 100` and names the ledger consumption it came from. It involves no PoV claim: the proof is in the ETT. A CLE is minted without a registry serial. `programmeType` must be zero (unlabelled) or an energy programme on the admin's allow-list (`setEnergyProgramme`; otherwise `ProgrammeNotAllowed`), so a carbon programme or an invented label cannot be put on a CLE. Until a serial is bound the label is declared by the producer, from the allow-list, and confirmed by no attestor. (T-cert "CLE: 100 ETT (1 MWh) per certificate", "F5 regression: a CLE takes only an allowed energy programme or no label; a carbon programme or an invented one reverts".)

**Serial binding.** `bindSerial(tokenId, registryId, serial, povHash, attestations)` attaches an external registry serial to an existing CLE, once, and only after a PASS for exactly that token, that serial and the programme type the token carries. Anyone may submit. It reverts when the registry is not allowed, the token does not exist, is not a CLE, already has a serial or is retired, when the serial is not canonical, when the (registry, serial) pair already belongs to a certificate of either family, or when no binding schema is configured. Because the certificate's label is part of the signed subject, attestations made for a serial of one programme do not bind to a CLE labelled with another: the gate answers FAIL_SIG. A bound CLE therefore carries a label a registry attestor confirmed; an unbound one carries only a declared label. Binding does not change the label. The application emits `CLESerialBound(tokenId, registryId, recordId, programmeType, serial)`. (T-cert "CLE: binding a registry serial is a PoV-verified action", "F5 regression: the registry attests the label when it binds: a serial of one programme does not bind to a CLE labelled with another".)

**GRO.** `submitCarbonClaim(beneficiary, tCO2Amount, programmeType, registryId, serial, projectId, vintage, povHash, attestations)` mints **one GRO certificate per registry serial, carrying `tCO2Amount` whole tonnes**, to the beneficiary after a PASS. This is the decided granularity (D-13 as amended on 1 Dec 2026, §14): one certificate per serial with a quantity, not one certificate per tonne. A holder cannot retire part of such a certificate. The programme type, the amount and the beneficiary are in the subject, so the attestors sign them and a submitter cannot change them (T-cert "GRO: one certificate per attested registry serial", "the programme type is attested: a changed programmeType fails FAIL_SIG, also for a front-runner").

**Serial uniqueness.** A (registry, serial) pair belongs to at most one certificate, of either family, for ever; retirement does not free it. The rule is enforced by `EnergyCertificate`'s own mapping, not by the gate: GRO issuance and CLE binding have different purposes, so the gate's uniqueness keys differ and the gate alone would let one serial back one of each (T-cert "a registry serial is unique across families (EnergyCertificate is the single source of truth)", "F3a regression: letter case, whitespace and punctuation cannot make a second GRO for one registry unit", "F3c regression: the same serial under another spelling of the registry id gets neither a GRO nor a bound CLE"). "Unique network-wide" (D-13) therefore holds inside this certificate contract, and per purpose in the gate for any other application the network allows for the `REGISTRY_SERIAL` fact type.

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
| B-5 | A certificate records type, external registry and serial, corridor, evidence hash and source ETTs. The uniqueness key is registry + serial. | HIW §3.4; DECIDED (D-13: the serial is unique network-wide) | ⚠️ Recorded: family, quantity, programme type, registry and serial, the PoV record of the issue (GRO) or of the binding (CLE), the source consumption in the ledger (CLE), first owner, retirement data. Not recorded: a corridor; an evidence hash on the certificate (a GRO's is in `EnergyApplication.getCarbonIssue`, a binding's in its PoV record); individual source ETT entries (units are fungible, so a CLE names a consumption, not windows). Serial uniqueness: ✅ across both families, for allow-listed registries and canonical serials; T-cert "F3: registry ids are allow-listed and serials have one spelling"; T-ecert "a retired certificate keeps its registry serial occupied". Overlapping serial ranges are not detected (§17). |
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
| B-16 | Registries and energy programmes are allow-listed by the admin; serials have one canonical spelling. | BUILT (review, 1 Dec) | ✅ `setRegistryAllowed`, `setEnergyProgramme`, `EnergySerial.isCanonical`. T-cert "F3: registry ids are allow-listed and serials have one spelling", "F5: the programme type of a CLE". |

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

Decided 1 Dec 2026 (D-7): the burn reserve accumulates EDSD from fees; periodically EDMA buys EDM on the market with it, brings the EDM to L2 and removes it from circulation through a contract that records how much EDSD that covered; the price is the real purchase price; it stops after 400M EDM. **Built as `BurnReserve` and tested with mock EDM tokens. There is no bridged EDM on the devnet.**

`BurnReserve(edsd, edm, admin, adminDelay, maxBuybackAmount, buybackWindow, periodCap, periodLength)`. The constructor requires `maxBuybackAmount ≤ periodCap` and `buybackWindow ≤ periodLength`. It deploys its own `EdmSink`, a contract with no state-changing function. **After deployment the admin must call `setMinEdmPerEdsd`; until then `openBuyback` reverts `PriceBoundNotSet`.**

**How it works.**

1. *Receiving.* The reserve is the address set as `burnReserve` on `TradeSettlement`; the burn share of each fee arrives as a plain EDSD transfer. Anything sent to it counts as received.
2. *Opening a buyback.* The operator calls `openBuyback(edsdAmount, to, ref)`: the EDSD leaves for the off-ramp wallet `to`, and an OPEN buyback is recorded with a deadline `dueAt = now + buybackWindow`.
3. *Closing.* After buying EDM off-chain and bringing it to L2, the operator calls `closeBuyback(id, edmAmount, purchaseRef)`. The call reverts `PriceAboveBound` unless `edmAmount ≥ minEdmFor(edsdAmount)`. Otherwise the contract pulls the EDM from the caller and removes it from circulation, marks the buyback CLOSED, and records the implied price `edsdAmount × 10^30 / edmAmount` (EDSD per 1 EDM, 18 decimals) and the EDSD covered.
4. *Cancelling.* If the purchase does not happen, `cancelBuyback(id, reason)` pulls the whole EDSD amount back from the caller and marks the buyback CANCELLED. There is no partial cancel.

**Where the EDM goes: a sink on L2 for now** [DECIDED 1 Dec 2026, D-7(c) as amended, §14]. The contract first calls the token's own `burn(uint256)`, and counts a real burn only if its own balance and the token's total supply both fell by exactly the amount. A standard bridged token (OP Stack `OptimismMintableERC20`) does not let a holder burn, so for such a token the EDM is moved to the sink, from which nothing can ever move it. `totalEdmBurned` counts both; `totalEdmSunk` and `totalEdmDestroyedInSupply` say which. With a standard bridged EDM the L2 total supply therefore does not fall and the matching L1 EDM stays locked in the bridge. The owner has accepted this for the current phase; **a native EDM bridge that performs a real burn is to be built before mainnet** (§15.2 O-22, implementation plan). (T-burn "closeBuyback (bridged EDM → sink)", "closeBuyback (burnable EDM → real burn)", "closeBuyback does not trust the token's burn", "the sink".)

**The cap, and the close that reaches it.** `BURN_CAP` = 400,000,000 EDM (500M supply minus the 100M floor). `totalEdmBurned` never exceeds it. The close that reaches it burns only the EDM that still fits and pulls only that; the buyback's EDSD is covered in the same proportion (`edsdAmount × edmBurned / edmBought`, rounded down, recorded as `edsdCovered`), and **the uncovered EDSD is pulled back from the caller in the same call** (`BuybackRemainderReturned`). Without that EDSD approved, the close reverts and nothing is burned. The price bound applies to this close too. Afterwards nothing can be opened or closed; buybacks still open can only be cancelled; and the admin can move the reserve's remaining EDSD to a treasury address with `sweepAfterCap`. The counter counts EDM removed through this contract only. (T-burn "the supply floor (BURN_CAP)"; T-blimits "the close that reaches BURN_CAP covers only what it burns".)

**Stray EDM.** EDM sent to the reserve directly is removed by `burnStray`, which anyone may call. It counts towards the cap and covers no EDSD. (T-burn "burnStray".)

**Limits on the operator.**

| Limit | Value | Set by |
|---|---|---|
| Price bound (`minEdmPerEdsd`) | least EDM base units (18 decimals) a close must bring per whole EDSD taken out; unset (0) at deployment, and then no buyback can be opened; once set it cannot be set back to 0. The bound in force at the close applies, also to buybacks already open. `minEdmFor(edsdAmount) = ceil(edsdAmount × minEdmPerEdsd / 1e6)` | admin, `setMinEdmPerEdsd` |
| Period cap (`periodCap`, `periodLength`) | most EDSD that all buybacks opened within any `periodLength` seconds may take out. A buyback counts from the moment it is opened until it is `periodLength` old, whether it is open, closed or cancelled. `periodLength` is 1 hour to 365 days; the cap is never zero. A new limit looks back: buybacks already opened count against it | admin, `setPeriodLimit` |
| Buybacks per period (`MAX_BUYBACKS_PER_PERIOD`) | 64 (constant) | — |
| Most EDSD one buyback may take (`maxBuybackAmount`) | never zero, never above `periodCap` | admin, `setMaxBuybackAmount` |
| Buybacks open at once (`MAX_OPEN_BUYBACKS`) | 8 (constant) | — |
| Deadline of a buyback (`buybackWindow`) | 1 hour to 90 days, never longer than `periodLength` | admin, `setBuybackWindow` |
| Overdue lock | while any buyback is past its deadline, `openBuyback` reverts `BuybackOverdue` until it is closed or cancelled (both stay possible, and the event says `late`) | — |
| Pause | `PAUSER_ROLE` can stop `openBuyback`; closing, cancelling, `burnStray` and `sweepAfterCap` are not affected by the reserve's own pause; only the admin unpauses | — |

**Relations between the limits**, enforced by the constructor and by every setter: `maxBuybackAmount ≤ periodCap` (`MaxBuybackAbovePeriodCap`) and `buybackWindow ≤ periodLength` (`WindowLongerThanPeriod`). The second is what makes `edsdOutstanding() ≤ periodCap` hold: every open buyback that is not overdue was opened within the last `periodLength` seconds, and once one is overdue nothing more opens.

(T-blimits "deployment and the admin's setters", "the price bound (F1)", "the period cap (F1, F2)"; T-burn "the bound on a single buyback (maxBuybackAmount)", "the deadline of a buyback (buybackWindow) and the overdue lock", "pause", "openBuyback".)

**When EDSD is paused.** `openBuyback`, `cancelBuyback` and `sweepAfterCap` move EDSD and revert while the EDSD token is paused. `closeBuyback` and `burnStray` move only EDM and keep working, except the cap-reaching close that has EDSD to return. **The deadline clock does not stop during an EDSD pause**, so a buyback can become overdue while it cannot be cancelled. Being overdue has two effects only: it blocks `openBuyback`, which the EDSD pause blocks anyway, and it sets the `late` flag of the eventual event. There is no penalty, and the buyback is resolved normally after the unpause. A monitor that sees `late` should compare `dueAt` with EDSD's `Paused` and `Unpaused` events. (T-blimits "EDSD paused (F3): what the reserve can and cannot do, and the deadline clock".)

**Who is trusted for what, and the worst case.** Nothing on-chain can force the operator to come back, and there is no price oracle. With the limits unchanged, a dishonest or compromised operator can do exactly two things:

- *Trade at the worst allowed price.* In any `periodLength` seconds it can take out at most `periodCap` EDSD, and for every EDSD it does not return it must burn at least `minEdmPerEdsd / 1e6` EDM. Its gain per period is at most `periodCap × (1 − bound price / market price)`: the gap between the admin's price bound and the market price, never the whole amount. (T-blimits "trading at the worst allowed price: per period at most `periodCap` leaves, and each EDSD kept costs the full bound in burned EDM".)
- *Not come back.* `edsdOutstanding()` never exceeds `periodCap`, so it can walk away with at most `periodCap`, once. After that the overdue buyback blocks every further open until an operator returns that EDSD with `cancelBuyback` or covers it with `closeBuyback`. (T-blimits "not coming back: the operator walks away with at most `periodCap`, once, and the reserve then stays shut", "outstanding <= periodCap holds because the deadline can never be longer than the period".)

The attack the review found — draining the whole reserve for a few wei of EDM — now fails (T-blimits "regression (review F1, was HIGH): the reserve can no longer be drained for a few wei of EDM", "regression (review F1, second PoC): a 1-wei close no longer lifts the overdue lock", "regression (review F2): cancel-and-reopen can no longer keep EDSD out of the reserve past its deadline"). The random-sequence test T-mstate checks after every step that no span of `periodLength` saw more than `periodCap` leave, that the outstanding amount never passed the cap and that every close met the price bound.

Two consequences to know:

- The protection is as good as the price bound. A bound set far below the market price leaves a wide gap. The admin sets it by hand; nothing updates it when the market moves.
- **There is no write-off path.** If an operator absconds with an open buyback, the reserve stays shut for withdrawals until somebody holding `OPERATOR_ROLE` returns or covers that exact amount. No function lets the admin declare the buyback lost and reopen the reserve (accepted limit, §17).

Others who are trusted: *the admin* sets all four limits, including the bound for buybacks already open, grants the operator and pauser roles with immediate effect, unpauses, and sweeps after the cap; it must be a multisig. *The settlement admin* decides whether fees reach this contract at all: `TradeSettlement.setBurnReserve` can point the burn share at any address. *The EDM token* is not trusted: a burn that claims success without burning, or a transfer that delivers less than asked, is detected (T-burn "closeBuyback does not trust the token's burn").

**Accounting.** `totalEdsdReceived = balance + outstanding + covered + swept`; `totalEdsdWithdrawn = outstanding + covered + returned`, where `returned` is the EDSD of cancelled buybacks plus the uncovered part of the cap-reaching close. EDSD of a buyback must come back through `cancelBuyback`; sent back by a plain transfer it counts as newly received and the buyback stays outstanding. (T-burn "receiving", "random sequences keep the books straight", and the integration test "a real settlement's burn share lands in the reserve and can be bought back"; T-mstate.)

### 9.3 Requirements

| # | Requirement | Source | Today |
|---|---|---|---|
| F-1 | Milestone release fee: 0.50% of the tranche. The "0.6–1.2% per deal" of [RM §4.3] is superseded. | HIW §3.3, DECIDED (D-6) | ✅ 50 bps by default, collected in EDSD at release. T-fee "rate"; T-trade "settle: happy path". |
| F-2 | Per-tranche fee cap by size: $5k up to $1M, $25k up to $5M, $50k above. | CODE, DECIDED (D-6) | ✅ `CAP_TIER1_MAX`, `CAP_TIER2_MAX`, `CAP_TIER3_MAX` (constants); fixed per milestone at funding. T-fee "per-tranche cap"; T-mreview "the per-tranche cap is fixed per milestone, by the size of its tranche". |
| F-3 | Cumulative cap per order: 1.50% of the order total. | CODE, DECIDED (D-6) | ✅ Measured against the order total, never absent, fixed per order at funding. T-fee "cumulative cap (measured against the order total)"; T-mreview "the cumulative cap that binds is the one fixed at funding". At the default rate, fees total 0.50% of an order, so the cap binds only under a higher rate. |
| F-4 | Corridors can override rates. | CODE | ✅ `setCorridorOverride`, rate at most `MAX_RATE_BPS`, cumulative cap 1 to `MAX_CUMULATIVE_CAP_BPS`; a 0 bps rate means no fee in that corridor. T-fee "corridor overrides". |
| F-5 | Half of every fee goes to the treasury, in EDSD. | CODE, DECIDED (E-5) | ✅ `treasuryShare` to `TradeSettlement.treasury`. T-fee "split"; T-trade "fees go to the treasury and burn reserve set at the time of settlement". |
| F-6 | Half of every fee is burned in EDM (I-5), in aggregate over time: reserve → buyback → burn (D-7). | HIW, DECIDED (D-7) | ⚠️ All three steps exist as code and are tested with mock EDM: the fee half is set aside (T-trade), `BurnReserve` records buybacks and removes EDM from circulation at no worse than the admin's price bound (T-burn, T-blimits). No real EDM on the devnet; the buyback itself is an off-chain action that nothing on-chain forces to happen. For a standard bridged EDM "burned" means held in the sink (decided for now; real burn before mainnet). |
| F-7 | Burns stop when 400M EDM have been burned: the floor is measured as 500M minus cumulative burned, by a counter in the burn contract (D-7). | CODE, RM, DECIDED (D-7) | ✅ `BURN_CAP`, `totalEdmBurned`, `remainingBurnCapacity`, `SupplyFloorReached`. T-burn "the supply floor (BURN_CAP)"; T-blimits "the close that reaches BURN_CAP covers only what it burns". |
| F-8 | Fee for third-party use of PoV: none in this phase. | DECIDED (D-19) | As decided: none is charged. |
| F-9 | The buyback operator's access to the reserve is limited in amount, time and price, and can be stopped. | BUILT (review, 1 Dec) | ✅ The limits of §9.2: price bound, rolling period cap, per-buyback bound, deadline with overdue lock, pause. T-blimits; T-mstate. The limits bound the loss per period; they do not remove the trust in the operator, and the price bound is set by hand. |
| F-10 | The fee terms of an order cannot change after it is funded. | BUILT (review, 1 Dec) | ✅ `TradeSettlement.fundOrder`, `feeTermsOf`, `trancheFeeCapOf`, event `OrderFeeTermsFixed`. T-mreview "regression (review F4, was MEDIUM): raising the fee to 10% after funding changes nothing for the funded order"; T-mstate. |

Consequence for invariant I-5: it holds in aggregate over time (reserve → buyback → burn), not inside each settlement transaction, and only as far as the operator carries out the buybacks; the price it can pay is bounded by the admin's bound, not by the market.

---

## 10. Governance and administration

Who can do what today. Every row is a single address; whether it is a multisig is decided at deployment, not by the code.

| Role | Where | Powers | Transfer |
|---|---|---|---|
| Network admin | `PoVRegistry.networkAdmin` | register applications, open registration, shared fact types with their application allow-list, their purposes and their approved attestors, network suspension, deactivate an application, revoke any record, set the gate once, set the guardian, pause and unpause the gate | two-step, no delay (`transferNetworkAdmin`, `acceptNetworkAdmin`) |
| Guardian | `PoVRegistry.guardian` | pause the gate | set by the network admin |
| Application owner | `PoVRegistry` per `appId` | schemas, attestors, consumers, revoke the application's records | two-step, no delay (`transferApplication`, `acceptApplication`) |
| Ledger deployer | `OneClaimLedger.deployer` | set the gate once; nothing afterwards | none |
| EDSD admin | `DEFAULT_ADMIN_ROLE` on `EDSD` | grant and revoke `CONTROLLER_ROLE`, `REDEEMER_ROLE`, `PAUSER_ROLE`; set the holder verifier; unpause | two-step with delay; not renounceable |
| Settlement admin | `DEFAULT_ADMIN_ROLE` on `TradeSettlement` | grant and revoke `OPERATOR_ROLE`, `PAUSER_ROLE`; set treasury and burn reserve; unpause | two-step with delay; not renounceable |
| Energy admin | `DEFAULT_ADMIN_ROLE` on `EnergyApplication` | grant and revoke `OPERATOR_ROLE`, `PAUSER_ROLE`; choose the three schemas; set the registry allow-list and the energy-programme allow-list; unpause | two-step with delay; not renounceable |
| Ledger and certificate admin | `EnergyLedger.admin`, `EnergyCertificate.admin` | name the energy application once; nothing afterwards | none (immutable) |
| Burn admin | `DEFAULT_ADMIN_ROLE` on `BurnReserve` | grant and revoke `OPERATOR_ROLE`, `PAUSER_ROLE`; set the price bound, the period cap and length, the buyback bound and window; unpause; sweep after the cap | two-step with delay; not renounceable |
| Fee admin | `DEFAULT_ADMIN_ROLE` on `FeeRouter` | fee rates within `MAX_RATE_BPS`, cumulative caps within 1 to `MAX_CUMULATIVE_CAP_BPS`, for orders funded afterwards | two-step with delay; not renounceable |
| Exporter deployer | `PoVExporter` | set the mirror once; nothing afterwards | none |
| Pausers | `PAUSER_ROLE` on `EDSD`, `TradeSettlement`, `EnergyApplication`, `BurnReserve` | pause that contract | granted by its admin |

"Two-step with delay" is the model of §7; the delay is a constructor argument and the contracts accept zero. Role grants and parameter changes by an admin take effect at once. `PoVMirror`, `OneClaimLedger` after setup and `EdmSink` have no privileged caller at all.

Five independent switches stop parts of the protocol: the gate (every verification, every application), `EDSD` (every token movement except reclaim and reject), `TradeSettlement` (create, fund, settle), `EnergyApplication` (the four asset-creating entry points) and `BurnReserve` (opening buybacks). In each, the key that stops cannot restart, and the admin that can restart cannot be renounced. `FeeRouter`, `EnergyLedger`, `EnergyCertificate`, `PoVExporter` and `PoVMirror` have no pause.

On the devnet every role above is held by public test keys (C-6, §12.1).

| # | Requirement | Source | Today |
|---|---|---|---|
| G-1 | The invariants are hardcoded and cannot be changed by governance. | CODE | ⚠️ The wiring cannot be re-pointed: gate, EDSD, fee router and application id are immutable in `TradeSettlement`; gate, ledger and certificate in `EnergyApplication`; registry and ledger in the gate; the gate is set once in the registry and the ledger; the application is set once in `EnergyLedger` and `EnergyCertificate` (T-ledger, T-registry "works exactly once", T-eledger and T-ecert "the application is set once, by the admin only, and never to zero"). Admin powers that can still go around the invariants: the EDSD admin can grant `CONTROLLER_ROLE` to any address, at once, which could then mint EDSD outside settlement (it could not release or reclaim the locks of `TradeSettlement`; T-mreview "F5: …", "F7 (documented trust model): role grants take effect at once"); an application's owner can register a second consumer, which needs attestations signed for it to create records in that application's space; and whoever admits and approves the attestors — the application owner, and for shared fact types also the network admin — is where the trust of every stream finally sits. T-edsd "access control". |
| G-2 | Tunable parameters change only through a 72-hour timelock within fixed bounds. | CODE | ⚠️ Bounds exist: fee rates at most 10% (`MAX_RATE_BPS`) and cumulative caps between 0.01% and 10%, with funded orders unaffected; the buyback window 1 hour to 90 days and never above the period, the period 1 hour to 365 days, the buyback bound never above the period cap, a price bound that cannot be removed once set; a schema's freshness at least 60 seconds and fixed for the schema's life (P-19). There is no timelock on any parameter or role grant: each admin changes its own at once. The delay of the admin model applies to handing over the admin role, not to what the admin does. The old `ParameterStore` (72-hour timelock) was read by no contract and is now in `legacy`; whether the protocol gets a timelock is open (O-15). |
| G-3 | Admin model for the first public version: a multisig (Safe) as admin with two-step transfer; an emergency pause on settlement and EDSD; no upgradeability (a new version is a new deployment and a migration). This supersedes "UUPS proxies" in [PLAN W3–W4]. | DECIDED (D-17) | ⚠️ In the contracts: one default admin with two-step, delayed transfer, not renounceable, on `EDSD`, `TradeSettlement`, `FeeRouter`, `BurnReserve` and `EnergyApplication`; two-step transfer without delay for the network admin and application owners; a pause on `EDSD` and `TradeSettlement`, and beyond the decision on the gate, the energy application and the burn reserve; no contract is upgradeable. T-edsd, T-trade, T-fee, T-meter, T-burn, T-gate, T-registry, T-mreview, T-blimits, T-ehard (sections named in §7, §2.2.6, P-24). Not established by the contracts: that any admin is a Safe, or that the delay is non-zero. The deploy script refuses a public deployment with a zero delay or with an admin address that has no code, unless overridden (§12.1, §15.3 item 1). No Safe exists; on the devnet every admin is one public test key. |
| G-4 | Internal adversarial review runs continuously; an external audit is booked and starts when the code is frozen; mainnet waits for the audit. | PLAN W5–W8, DECIDED | ⚠️ Internal: three reviews were run on 1 Dec 2026 and their findings fixed or accepted, each with a regression test (§17); T-security is the regression suite of the 30 Nov review, extended. External: ❌ no audit has started, none is booked in this repository, and the code is not frozen. The internal review does not replace it. |
| G-5 | The PoV core is governed separately from EDMA's own applications, since others depend on it. | PROPOSED | ⚠️ The roles are separate in the code (network admin and guardian; application owners; one admin per application contract). Who holds them is a deployment matter, and no governance process exists. |

---

## 11. EDMA's five original invariants, restated

| | Invariant | In terms of this document | Today |
|---|---|---|---|
| **I-1** | No EMT, no funds | EDSD is released only by a settlement holding a PoV record for that exact milestone (V-3). | ✅ `EDSD.release` is called only from `TradeSettlement.settle`, after the gate returned PASS for that milestone's subject and schema, and no other controller can release its locks. T-security §1, §2, §7, §8; T-trade "no operator or admin function releases EDSD"; T-mreview "regression (review F5): …". Subject to the admin powers noted in G-1. |
| **I-2** | One claim | V-2. | ✅ T-security §6; T-gate "one claim". |
| **I-3** | Must fund | E-8, E-9. | ✅ T-security §11. |
| **I-4** | Locked → unlocked only on proof | The only path from locked to unlocked EDSD is a PASS for that milestone (V-1, V-3). | ✅ T-security §10 and §12 (accounting invariant under random sequences); T-edsd "randomised invariant test". The other exit from locked is `reclaim`, which burns. Subject to G-1. |
| **I-5** | 50% of every protocol fee burns EDM | F-6, F-7. | ⚠️ By decision D-7 this holds in aggregate over time (reserve → buyback → burn), not inside each settlement. The fee is charged on terms fixed at funding and split in half (T-trade, T-fee, T-mreview); the burn half reaches a reserve from which EDM is bought back under recorded buybacks bounded in amount, time and price (T-burn, T-blimits). It depends on the operator carrying out the buybacks. For a standard bridged EDM the tokens are held in a sink, not removed from supply (decided for now). No real EDM has been burned anywhere. |

The energy stream has its own invariants, stated in `IEnergyApplication.sol`, `IEnergyLedger.sol` and `IEnergyCertificate.sol` and checked under random sequences by T-einv: ETT is minted only after a PASS for that device, producer, window and reading; minted windows of a device never overlap and lie inside its validity interval; a device and its successor never share a second; every CLE is backed by exactly 100 consumed units; consumed units never come back; a serial belongs to at most one certificate. T-estate checks the same against an independent model.

---

## 12. Summary: does it do what it should?

| Area | Verdict |
|---|---|
| Chain produces blocks and posts to L1 | ✅ on a local devnet |
| Withdrawal security, real keys, bridged EDM | ❌ devnet placeholders |
| Public testnet (chain 7410, Sepolia) | ❌ planned (`EDMA_L2_Testnet_Migration_Plan.md`), not started |
| PoV gate checks | ✅ every verdict-relevant field is signed, including the consumer; each check tested, including the fact-type check, the network approval of attestors and the active period |
| PoV as a generic, permanent, bound record | ✅ the record commits to its attestors and carries a format version |
| One claim per fact | ✅ per purpose; shared across applications for allow-listed global fact types, with network-registered purposes and network-approved attestors |
| PoV usable by other contracts on EDMA L2 | ✅ through application registration (admin-only by default) |
| PoV usable from Ethereum | ⚠️ exporter and mirror built and tested against a mock messenger; one record delivered on the local devnet by the relayer, with the pre-fix contracts; no revocation carried on a real chain; delayed by design; nothing sends revocations automatically |
| PoV usable from other networks | ❌ |
| EDSD as locked-then-free balance in the supplier's wallet | ✅ |
| EDSD redemption | ✅ flow built; holder verification and payout off-chain, as decided |
| EDSD bridge to Ethereum | ❌ |
| Fee collection | ✅ in EDSD, half to treasury, half to burn reserve; terms fixed per order at funding; a cumulative cap always present |
| EDM burn | ⚠️ buyback reserve built and tested with mock EDM; operator bounded by a price bound and a rolling period cap; bridged EDM is held in a sink (decided for now; native bridge with a real burn before mainnet); no real EDM burned |
| Revocation with effect | ✅ as decided: recorded, counted against attestors, visible on-chain; freezing is an operator action; no clawback, in either stream |
| Attestor figures, bond, automatic suspension | ⚠️ pass / fail / reversal counters only; a failing attestation counts once; no latency; no bond; no automation |
| Energy stream | ⚠️ devices with validity intervals, meter windows, ETT, CLE, GRO, serial binding and retirement built and tested; registries and energy programmes allow-listed; an unbound CLE's programme type is only declared; accepted limits in §17; no marketplace, no revenue split, no attachment to trade receipts |
| Receipts | ⚠️ rebuilt on-chain from fixed state; no burn reference; Receipt v1 extras absent |
| Admin model and pause | ⚠️ in the contracts as decided (D-17), on five contracts, not renounceable, plus pauses the decision did not name; role grants and parameter changes have no delay; no multisig exists |
| External audit | ❌ not started. An internal adversarial review was done on 1 Dec 2026 (§17); it does not replace the audit |

The rewrite of 1 Dec supplied the binding the old code lacked: signature to claim (every field signed), record to subject and application, lock to tokens, settlement to payment. The work that followed added the three modules that were decided but missing in draft 0.4 (export, energy on PoV, the burn) and the admin model. The internal review of the same day (§17) then found that several bindings were still too loose — signature to consumer, shared fact to its attestors and purposes, lock to controller, fee to the funded order, buyback to a price, device to time — and each was tightened, with a regression test. Every critical finding of the 30 Nov review (Appendix A) is closed in the code and has a regression test.

What is still missing is of five kinds. Not built: the EDSD bridge, the native EDM bridge with a real burn, a marketplace, export to networks other than Ethereum, attestor bonds, a keeper for revocations. Built but not proven outside a Hardhat test: everything in §8 and §9.2, and the export except for one delivery on the devnet (§2.4.6). Accepted limits: §17.4. Open questions that need the owner's word: §15.2. Not production-ready: no external audit, no multisig, no testnet, and every role on the devnet held by public test keys.

### 12.1 What is deployed, and what has been observed running

This document was written from the source code and the tests. It does not rest on a deployment. The statements below about scripts and files are what was read at about 14:05 EET on 1 Dec 2026, while other agents were still changing those files; none of the scripts was run for this draft.

- **Tests.** Full run pending at the time of writing (`scripts/docker-hardhat.sh --only "src test script" -- test`). The lead's context for this wave reports the contract suites (`test/pov`, `test/invariants`, `test/settlement`, `test/economics`, `test/energy`, `test/export`) passing after the fixes and `test/sdk/**` and `test/deploy/**` failing until the scripts and the SDK are adapted. Neither statement was verified here.
- **Devnet.** `deployments/devnet/addresses.json` (deployed at 10:32 UTC on 1 Dec 2026, L2 block 122) lists twelve contracts: the PoV core, `EDSD`, `FeeRouter`, `TradeSettlement`, `BurnReserve`, a mock `EDM`, the three energy contracts and `PoVExporter`, with a `PoVMirror` on the devnet L1. Its recorded configuration has no period cap and no price bound: **it is a deployment of the contracts as they were before the review fixes.** The fixed contracts had not been deployed on the devnet when this was read.
- **Deploy script.** `script/Deploy.s.js` and `script/lib/deploy.js` were being adapted. As read, they deploy the whole set with the new constructors and, as network admin, register the purposes of every shared fact type before the schemas that use them, set the reserve's price bound (`setMinEdmPerEdsd`), and allow a list of registries and energy programmes on the energy application. Demo attestors are admitted and network-approved on local chains only. **Rails:** on any chain other than 741 and Hardhat's 31337 the script refuses, before sending anything, when `ADMIN_DELAY` is zero or unset; when the final admin address has no code, unless `ALLOW_EOA_ADMIN=1` is set; when the demo attestors would be admitted; when no `EDM_ADDRESS` is given (no mock EDM there); and when no `BURN_MIN_EDM_PER_EDSD` is given. It also refuses a guardian equal to the admin. The deployer wires everything as admin and then, when `ADMIN_ADDRESS` is given, starts the hand-over of every admin power; the final admin must accept each one, and until it does the deployer key remains admin. The rails check that the admin has code, not that it is a Safe. `test/deploy/Deploy.test.js`, which was still being edited, has a test of the rails ("publicNetworkRefusals: nothing on local chains, one reason per broken rail elsewhere"); it was not run.
- **Demo.** `script/demo.js` and `script/lib/demo.js` were being adapted to sign attestations with the consumer and to exercise the new rules (a signature for another consumer, an attestor the network has not approved, fee terms kept after a change, a window before `validFrom`, a non-canonical serial, a buyback beyond the period cap, a close below the price bound, and the export of a revocation). `script/demo-export-max.js` exports a record with 16 attestors. Neither was run for this draft.
- **Export on a real chain.** Observed once, on the local devnet, with the pre-fix contracts: §2.4.6. Not observed: a revocation, a 16-attestor list, the fixed contracts, any public network.
- **SDK and explorer.** Being adapted in the same wave; not read for this draft beyond the test file names. `test/sdk/Parity.test.js` (T-sdk) is meant to pin the SDK's attestation digest, subject and uniqueness-key formulas against the contracts; whether it passes with the new attestation struct was not checked.

---

## 13. Contradictions between the existing documents

These are contradictions between the documents and code that existed before the rewrite. The note after each says where it stands now.

1. **One transaction or two per milestone.** [HIW §4.2] says two; the gate pass is defined as same-transaction. (D-2) — *Resolved by the code:* one transaction, `TradeSettlement.settle`.
2. **EMT.** "Escrow Movement Ticket (ERC-721)" in the old README, [HIW], [RM]; "Event/Milestone Token", a plain record, in the old code. (D-8) — *Resolved in the code and the README:* there is no EMT contract; the PoV record plays the role. Decided (D-8): no separate token; "EMT" names the record. [HIW] and [RM] still say ERC-721.
3. **ETT.** "ERC-1155" in the old README and [HIW]; non-transferable custom record in code. "Energy Transition Token" in the old README, "Energy Tracking Token" elsewhere. (D-12) — *Resolved by the code:* `EnergyLedger`, a non-transferable ledger, as decided in D-12. [HIW] unchanged.
4. **EDSD name.** "Escrow Digital Settlement Depository" in the old README; "EDMA Settlement Dollar" in code. — *Resolved:* the token's name is "EDMA Settlement Dollar" and the README says so.
5. **EDSD scope.** "Never leaves the rail", "platform-bound" in [HIW] and the old code — superseded by §7.2. — *Resolved by the code:* released EDSD is freely transferable.
6. **Fee level.** 0.50% per milestone [HIW] versus 0.6–1.2% per deal [RM §4.3]. (D-6) — *Decided* (D-6): 0.50% per milestone, as built; the [RM] figure is superseded.
7. **Freshness.** "within 30 min SLA" [HIW §4.2]; 1 hour default in `ParameterStore`; 15-minute minimum in the old `PoVGate`. — *Changed, not settled:* freshness is `maxAgeSeconds` per schema, minimum 60 seconds; the deploy script's shared constants set 3600 for the four trade schemas. `ParameterStore` is retired. The intended value is open (O-7).
8. **Certificate names.** REC/SREC/GO/VCU in code; CLE and GRO in [RM]. — *Decided* (D-13) and built: CLE and GRO are the two families of `EnergyCertificate`; REC, SREC, GO, VCU are programme types. The decision was amended on 1 Dec 2026 to the granularity the code has (one GRO per registry serial).
9. **"Not a general-purpose chain".** [HIW §1.1] versus third parties building on EDMA L2 (L-3). — *Decided* (L-3). Deployment is open to anyone (D-15); applications of the PoV core are approved by EDMA (D-25), which is what the code does.

---

## 14. Decisions taken

The log records what was decided and when. Where a decision stands in the code is in §15.1, and where the code departs from one in §15.3; statements about implementation status were removed from this table in draft 0.5 for that reason. Two rows (D-7 and D-13) were amended by later decisions of the same day; the amendment is the row that says so, and the original wording is kept.

| Date | Decision |
|---|---|
| 30 Nov 2026 | EDSD is minted by an EDMA operator role against received funds, with a payment reference. (E-1) |
| 30 Nov 2026 | Locked EDSD sits in the supplier's wallet from the start and cannot be moved while locked. (E-2, E-3) |
| 30 Nov 2026 | On a PoV pass the tranche unlocks; the protocol fee is withheld from it in EDSD. (E-4, E-5) |
| 30 Nov 2026 | Unlocked EDSD is freely transferable on EDMA L2 and bridgeable to Ethereum. (E-6) |
| 30 Nov 2026 | Any verified holder can redeem unlocked EDSD; redemption burns it. (E-7) |
| 1 Dec 2026 | EDMA L2 is built around PoV as its foundation; settlement, EDSD and energy are applications on it. (§1, §2) |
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
| 1 Dec 2026 | **D-21** The operator can reclaim locked EDSD at any time while the milestone is unsettled; the tokens are burned and the refund is made off-chain with a recorded reference. Confirmed as built. (§7.2) |
| 1 Dec 2026 | **D-9** Full funding only, in one step. No partial funding or top-up in this version. Confirmed as built. (E-9) |
| 1 Dec 2026 | **D-6** Fee: 0.50% per milestone, with the per-tranche caps and the 1.50% cumulative cap on the order total. Confirmed as built. The "0.6–1.2% per deal" of the roadmap is superseded. (F-1 to F-3) |
| 1 Dec 2026 | **D-22** A verified holder is checked off-chain by EDMA at redemption. The on-chain verifier hook stays unset. Holding and transferring EDSD is unrestricted. Confirmed as built. (E-6, E-7) |
| 1 Dec 2026 | **D-7** EDM burn. (a) Source: periodic buyback. The burn reserve accumulates EDSD from fees; periodically EDMA buys EDM on the market with it, brings it to L2 and burns it through a contract that records on-chain how much EDSD the burn covered. (b) Price: the real purchase price; the $0.50/EDM floor does not apply. (c) Burned on L2: the bridged EDM is destroyed on L2 and the original stays locked forever in the L1 bridge; L1 totalSupply still reads 500M. *[(c) amended later the same day: see the row "D-7(c) amended" below.]* (d) The 100M floor is measured as 500M minus cumulative burned (burning stops after 400M burned), tracked by a counter in the burn contract. Consequence: I-5 holds in aggregate over time (reserve → buyback → burn), not inside each settlement transaction. (§9, I-5) |
| 1 Dec 2026 | **D-8** EMT: no separate token. The PoV record of the milestone, plus the stored receipt, is the EMT. Documents use "EMT" as the name of that record. Confirmed as built. (§5, §7.4) |
| 1 Dec 2026 | **D-12** ETT stays a non-transferable record, minted only through a PoV energy application: an attested meter window mints exactly 1 ETT per 10 kWh; uniqueness key = device + window. (§8) |
| 1 Dec 2026 | **D-13** Certificates: two families. CLE (clean energy, 1 per MWh = 100 ETT consumed) and GRO (carbon, 1 per tCO2, on its own attestation). Each certificate may carry a programme type (REC, SREC, GO, VCU) and an external registry serial that is unique network-wide. (§8) *[GRO granularity amended later the same day: see the row "D-13 amended" below.]* |
| 1 Dec 2026 | **D-10** Revocation and paid tranches: no on-chain clawback; paid tranches stay paid; a revocation counts against the attestors; the operator can freeze unpaid milestones. Revocation is by the application owner or the network admin. Confirmed as built. (A-9, A-10, §2.2.5) |
| 1 Dec 2026 | **D-11** Attestor bond: not in this phase. (P-13) |
| 1 Dec 2026 | **D-14** Orders are created and funded only by the EDMA operator; the schedule is fixed at creation. Confirmed as built. (A-3) |
| 1 Dec 2026 | **D-15** Contract deployment on EDMA L2 is open to anyone (standard OP Stack). The restriction lives in the PoV core (approved applications). (L-3) |
| 1 Dec 2026 | **D-17** Admin model for the first public version: a multisig (Safe) as admin with two-step transfer; an emergency pause on settlement and EDSD; no upgradeability (a new version is a new deployment and a migration). (G-3) |
| 1 Dec 2026 | **D-19** Fee for third-party use of PoV: none in this phase. (L-5, F-8) |
| 1 Dec 2026 | **D-20** Export to other networks: a native OP Stack message to Ethereum first. An L2 contract sends records and revocations to a mirror contract on L1; other networks later. (§2.4) |
| 1 Dec 2026 | Testnet: the public testnet settles on Sepolia, with an up-to-date OP Stack and properly configured fault proofs. (§3) |
| 1 Dec 2026 | Security: internal adversarial review runs continuously from now; an external audit is to be booked and starts when the code is frozen; mainnet waits for the audit. (G-4) |
| 1 Dec 2026 | Chain ids: **7410 for the public testnet, 7411 for mainnet.** 741 is registered to another network in `ethereum-lists/chains` ("Vention Smart Chain Testnet"; checked 1 Dec 2026, when 7410 and 7411 had no entry). The local devnet stays on 741 and is local only; nothing in the contracts hard-codes the id (signatures and record hashes use `block.chainid`). (§1, §3) |
| 1 Dec 2026 (after the internal review) | **D-13 amended.** GRO stays one certificate per registry serial carrying N whole tonnes, not one certificate per tonne. This is what the code does; it is no longer a departure. (§8.3, B-10) |
| 1 Dec 2026 (after the internal review) | **D-7(c) amended.** EDM that is bought back goes to a sink contract on L2 for now. A native EDM bridge with a real burn is to be built before mainnet. (§9.2; pre-mainnet list in the implementation plan) |
| 1 Dec 2026 (after the internal review) | For shared ("global") fact types, attestors must be approved by the network (EDMA) in addition to being admitted by the application, and the purposes of a shared fact type are registered by the network. For an application's own (local) facts, applications bring their own attestors. This limits D-18 for shared facts. (P-25, §2.2.7) |
| 1 Dec 2026 (after the internal review) | A corner case of the mirror is accepted as a known limit: two records of one subject both verified and both revoked in the same L2 block — `PoVMirror.recordOf` returns the lower record id (both are REVOKED). (§2.4.3) |

---

## 15. Decisions: where they stand, what is open, where the code departs

Every decision numbered D-1 to D-25 is taken (§14), and four more were taken on 1 Dec 2026 after the internal review. §15.1 records where each stands in the code. §15.2 gives the questions that remain open. §15.3 lists the places where the code does something other than what a decision says.

### 15.1 Decided (all on 1 Dec 2026 unless noted)

| # | Decision | In the code |
|---|---|---|
| D-1 | Anyone may submit a claim. | As built. The application's consumer is the only caller of the gate; the settling and submitting functions of both applications are open to anyone. |
| D-2 | One transaction. | As built (P-8). |
| D-3 | Attestors sign everything that affects the verdict. | As built (§2.2.1). Since the review the signed struct also names the consumer contract (P-27). |
| D-4 | Uniqueness key = fact + purpose. | Confirmed as built (§2.2.3). For shared fact types the purposes are registered by the network (P-25). |
| D-5, D-18 | Decided before draft 0.2 (D-18: applications bring their own schemas and attestors). | D-18 as built (P-15), with the limit decided on 1 Dec 2026 for shared fact types (P-25). |
| D-6 | 0.50% per milestone, per-tranche caps, 1.50% cumulative cap on the order total. | Confirmed as built (§9.1). The rate and the cumulative cap are defaults the fee admin can change within bounds for orders funded later; a funded order keeps its terms; the per-tranche caps are constants. §15.3 item 2. |
| D-7 | EDM burn by periodic buyback, floor by counter. (c) as amended on 1 Dec 2026: bought-back EDM is held in a sink on L2 for now; a native EDM bridge with a real burn before mainnet. | Built as `BurnReserve`, tested with mock EDM (§9.2). The sink is what the code does for a standard bridged token. The native bridge is not built (pre-mainnet list, implementation plan). |
| D-8 | EMT is the milestone's PoV record plus the receipt; no token. | Confirmed as built. The receipt is rebuilt from stored state instead of stored as one struct (§7.4). |
| D-9 | Full funding only, in one step. | Confirmed as built (E-9). |
| D-10 | No clawback; revocation counts against attestors; operator freezes unpaid milestones; revocation by application owner or network admin. | Confirmed as built. The same "no clawback" holds in the energy stream (§8.3), which the decision did not address (O-17). |
| D-11 | No attestor bond in this phase. | Nothing built, as decided. |
| D-12 | ETT: non-transferable record, minted only through a PoV energy application, 1 per 10 kWh, key = device + window. | Built (§8.2). |
| D-13 | Certificates: CLE and GRO families, programme type, network-wide unique registry serial. As amended on 1 Dec 2026: a GRO is one certificate per registry serial carrying N whole tonnes. | Built (§8.3). The GRO granularity is what the code does. A CLE's programme type is allow-listed at mint and attested when a serial is bound (B-12). |
| D-14 | Orders created and funded only by the operator; schedule fixed at creation. | Confirmed as built. |
| D-15 | Deployment on EDMA L2 open to anyone. | Chain property; nothing in these contracts restricts it. |
| D-16 | A failed claim is recorded, not reverted. | As built; the record of a FAIL is an event (P-9). |
| D-17 | Multisig (Safe) with two-step transfer; emergency pause on settlement and EDSD; no upgradeability. | Two-step delayed transfer, non-renounceable admin, pause and no upgradeability: built on `EDSD`, `TradeSettlement`, `FeeRouter`, `BurnReserve`, `EnergyApplication` (§7, G-3). Multisig: not established by the contracts; §15.3 item 1. |
| D-19 | No fee for third-party use of PoV in this phase. | As decided; the gate charges nothing. |
| D-20 | Export by native OP Stack message to Ethereum first. | Built; tested against a mock messenger; one record delivered to the L1 mirror on the local devnet with the relayer (§2.4.6). Revocations are not sent automatically; §15.3 item 3. |
| D-21 | Operator reclaim of locked EDSD while the milestone is unsettled. | Confirmed as built; available under every pause. A controller reclaims only its own locks. |
| D-22 | Verified holder checked off-chain at redemption; hook stays unset; transfers unrestricted. | Confirmed as built. The admin can set the hook at any time. |
| D-23 | The key of a revoked record stays spent. | Confirmed as built. |
| D-24 | One-Claim per schema: shared for allow-listed applications, otherwise local. | Confirmed as built, enforced at every verification (P-20), with network-approved attestors and registered purposes (P-25). |
| D-25 | Applications approved by EDMA; open-registration switch kept for later. | Confirmed as built. |
| — | 1 Dec 2026: for shared fact types, attestors are approved by the network in addition to being admitted by the application, and purposes are registered by the network; for local facts applications bring their own attestors. | Built (P-25). |
| — | 1 Dec 2026: the mirror's `recordOf` tie (two records of one subject, both verified and both revoked within one L2 block) is accepted as a known limit. | Documented in `IPoVMirror.recordOf` and tested (§2.4.3, §17). |

### 15.2 Open

Closed since draft 0.5, kept here by number so references still resolve: **O-1** (fail counters could be inflated by replay — a failing attestation is now counted once, P-12); **O-3** (the allow-list of shared fact types — closed by check 1b, and the remaining concern, that an allowed application could spend a shared fact with keys of its own, is closed by P-25).

**PoV core**

- **O-2. Attestor records cannot be edited.** After `admitAttestor`, the roles and the organisation of a key cannot be changed, and a key cannot be admitted twice in one application, even after REVOKED. An attestor that gains a role, loses one, or changes organisation needs a new key. Is that intended?
- **O-4. A schema can be deactivated under open orders.** The application owner can deactivate a schema that funded milestones depend on. Those milestones can then only be cancelled, because a schema is immutable and an order's schedule is fixed. `EnergyApplication` can follow a new schema id (`setMeterSchema` and its siblings); `TradeSettlement` cannot. Is that acceptable, or should an order be able to move to a successor schema?
- **O-5. A spent key cannot be released.** D-23 decides that a revoked record's key stays spent. A wrongful revocation, or a claim that passed with a mistyped subject, therefore burns the fact for good: the subject can be re-verified only with a different fact hash. For a meter window this means the energy of that window can never be minted. Is an exceptional release path wanted, and who would hold it?
- **O-6. How `factHash` is computed.** One-Claim depends on every party hashing the same fact to the same value. The energy application computes its fact hashes on-chain. For trade the contracts take `factHash` as given; the rule for a bill of lading is defined only in off-chain code (`script/lib/evidence.js`, `packages/sdk/src/evidence.ts`). It needs to be specified per fact type. For registry serials the chain now accepts one alphabet only (§8.3); how each registry's notation is converted to it is an off-chain convention that is not written down anywhere.
- **O-7. The freshness window.** [HIW] says 30 minutes; the deploy constants set `maxAgeSeconds = 3600` on the trade schemas; the registry's minimum is 60 seconds. Which value is intended, for trade and for each energy claim? Because schemas are immutable, changing it later means new schema ids.
- **O-23. Who approves attestors and registers purposes for shared fact types, and by what process.** P-25 moved this from the applications to the network admin. The contracts give the power to one address. The criteria for approving an attestor key for `BILL_OF_LADING`, `METER_WINDOW` or `REGISTRY_SERIAL`, and for adding a purpose (which is permanent), are not defined.

**Control**

- **O-8. Admin powers that go around the invariants.**
  - The EDSD admin can grant `CONTROLLER_ROLE` to any address, at once. Such a controller cannot touch another controller's locks (§7.2), but it can mint EDSD outside settlement (§17, money F7; accepted as part of the trust model). Should the role be fixed after setup, or the grant delayed?
  - An application's owner can register further consumers. Attestations made for one consumer do not count for another (P-27), and for a shared fact type the attestors must be network-approved (P-25), so a second consumer needs attestors who sign for it; with those it can create records in that application's space (G-1).
  - The gate is set once in the ledger and the registry; replacing the gate means a new ledger and registry, which is the "new deployment and migration" of D-17. The migration of spent keys and records is not designed, and a new gate also means a new exporter and mirror.
- **O-14. Choices made during implementation that nobody decided.** Each is tagged [BUILT] above and needs confirming or changing: the pause on the gate and the guardian (P-23); the pause on the energy application and on the burn reserve; the delay on admin transfers and its value per network; the limits on the buyback operator and their values (§9.2), in particular the price bound and the period cap; `MAX_CUMULATIVE_CAP_BPS` = 10%; stray EDM being burnable by anyone and counting towards the cap; the sweep of the reserve's EDSD to a treasury after the cap; serial binding for CLE through PoV (B-11); final retirement instead of temporary suspension of a device, and the one-day lead on `validFrom` (§8.1); the canonical serial alphabet; the 31-day window limit and the mandatory power bound (B-13); the refusal of readings that are not multiples of 10 kWh; the 50-certificate limit per `mintCLE` call; the gas floors and ceiling of the exporter; the 2^160 bound on an order total.
- **O-15. Timelock.** [CODE] asked for a 72-hour timelock on tunable parameters (G-2). No contract has one, and `ParameterStore` is retired. Parameter changes and role grants take effect at once (§17, money F7). Is a timelock wanted for fee rates, buyback limits, allow-lists, schema choices and role grants, or is the multisig of D-17 the whole answer?
- **O-16. Who holds each key.** D-17 names a Safe as admin. Open for every network: the signers and thresholds of each Safe; the admin delay; who the guardian and the pausers are, and whether one key holds all the pauser roles; who the three operators and the redeemer are. The owner's list for the public testnet names Safes and four operational keys as still to be provided (implementation plan).

**Money**

- **O-9. Legal classification of EDSD.** A freely transferable, redeemable dollar token is a different thing from the "utility/settlement" token [PLAN] assumed for its legal review (§7.2). The legal review has not taken place. It is a condition for mainnet.
- **O-10. Reserves.** How the funds backing circulating EDSD are held and reported. The contract exposes supply figures and proves no reserves (§7.2). Reserves reporting is a condition for mainnet.
- **O-11. Redemption requests have no deadline and cannot be withdrawn by the holder.** Escrowed EDSD waits until the redeemer settles or rejects. Should the holder be able to cancel, or a request expire?
- **O-12. The price bound of the buyback is set by hand.** A close is now refused below `minEdmPerEdsd` (§9.2), so the question of draft 0.5 ("the buyback has no price check") is closed. What remains: who sets the bound, from which price source and how often; what the period cap and length should be on each network; and whether a write-off path is wanted for a buyback whose operator never returns (there is none; §17).
- **O-13. Orders and milestones have no deadline on-chain.** A funded milestone stays locked until it settles or the operator cancels it. D-21 gives the operator the reclaim; nothing gives the supplier or the buyer a way to force an outcome.

**Energy**

- **O-17. What revocation should do to energy assets.** Revoking the record of a meter window leaves the ETT, and any CLE made from it, in place; revoking a GRO's or a binding's record leaves the certificate and its serial. D-10 decided "no clawback" for paid tranches. Is the same intended for certificates, which third parties buy and retire?
- **O-18. Marketplace, revenue split, attachment to trade receipts** (B-6, B-7, B-9) come from [HIW] and [RM] and are neither decided nor built.
- **O-19. Readings in whole tens of kWh.** The contract refuses any other reading and leaves the carrying of remainders to the meter operator off-chain. Is that acceptable to the attestors and registries involved?
- **O-24. What the device registry is trusted for.** The operator chooses `validFrom` (not bounded in the past), `maxPowerWatts` and the device file, and can register one physical device under two unrelated files (§17). Is a bound on back-dating wanted, or a second party for device registration? Related: overlapping serial ranges are left to the registry attestor.

**Export and chain**

- **O-20. Who sends revocations to L1, and who pays.** The exporter can now tell which revocations have not been sent (`isStatusStale`), and a relayer script exists (§2.4.6). Nothing runs either of them. A keeper is needed that watches `RecordRevoked`, calls `exportStatus` on L2 and then proves and finalises the message on L1. **Who runs it and who pays the L1 gas is not decided.** Until it is, an L1 consumer cannot assume it will ever hear of a revocation. A keeper for revocations is a condition for mainnet.
- **O-21. The export on the chain it will run on.** One record and one attestor list were delivered through the real messenger of the local devnet (OP Stack contracts of October 2024, game type 254, no challenge clock) with the exporter build that preceded the review fixes. Not yet exercised anywhere: a status (revocation) message; a list of 16 attestors; the replay of a failed message; the current exporter and mirror; real withdrawal delays. The gas floors, which are constants, must be re-measured against the L1 messenger of the OP Stack release the testnet will run (the migration plan notes changes to messenger gas constants in recent releases).
- **O-22. EDSD and EDM across the bridge.** Neither token has been bridged. For EDM the direction is decided (a native EDM bridge with a real burn before mainnet) and nothing is designed or built; until then the reserve uses the sink. For EDSD it is not known how the lock rule and the pause behave with the standard bridge.
- **O-25. A pause of the rollup's L1 contracts stops revocations.** While the L1 messenger is paused no message reaches the mirror (§2.4.5). The pause is held by the rollup's guardian. On EDMA's own testnet that is an EDMA Safe (migration plan D3); what an L1 consumer should be told to do during a pause, beyond reading `paused()`, is not written down.

### 15.3 Where the code departs from a decision

Removed since draft 0.5 because the decision was changed to what the code does (§14): GRO granularity (D-13), and "destroyed on L2" (D-7(c); the native bridge is now on the pre-mainnet list). Removed because the code changed: the unchecked CLE programme type (now allow-listed, and attested at binding; what remains is in §16).

1. **D-17, multisig.** The contracts cannot tell whether an admin is a Safe, and all five admin-bearing contracts accept `adminDelay = 0` ("zero is allowed (devnets)" in their constructors' documentation). The check is in the deploy script (§12.1): on any chain other than 741 and Hardhat's 31337 it refuses a zero delay and an admin address without code. That is weaker than "a Safe" in two ways: any contract address passes, and `ALLOW_EOA_ADMIN=1` switches the second check off. During a deployment the deployer key is the admin of everything until the final admin accepts each hand-over. On the devnet every admin is a public test key. The network admin and application owners of `PoVRegistry` transfer in two steps without a delay.
2. **D-6, the fee can be changed for future orders.** The decided 0.50% and 1.50% are constructor defaults of `FeeRouter`. The fee admin can set any rate up to 10% and any cumulative cap from 0.01% to 10%, at once. A funded order is no longer affected (F-10). If the decision meant fixed values for every order, the code is looser than the decision.
3. **D-20, "sends … revocations".** The exporter can send a revocation and can tell which ones are unsent (`isStatusStale`); nothing makes it happen. `PoVGate.revoke` does not call the exporter, and `exportStatus` works only for a record that somebody exported before. A record that was never exported and is then revoked never appears on L1, which is harmless; a record exported while VALID and later revoked stays VALID on L1 until a keeper acts (O-20).
4. **Chain ids.** Decided: 7410 and 7411 for the public networks. Neither network exists, and 7410 is not registered in `ethereum-lists/chains`. `hardhat.config.js` now names both; the in-process test network still runs as chain 741. No contract depends on the id, but every off-chain constant does (migration plan §2.3).

---

## 16. Trust assumptions and known limits

What each party can do, and what the system does not protect against. Everything here follows from the code as read on 1 Dec 2026, after the review fixes.

**Attestors.** A PASS means the attestors a schema requires signed the claim, for this consumer, while they were active. It does not mean the claim is true. Attestors who collude or are compromised can produce a PASS for an event that did not happen, limited by: the schema's roles and its rule of one attestation per organisation; the One-Claim ledger (a fact once, per purpose); freshness; and, for a meter, the device's validity interval and maximum power. There is no bond and no automatic suspension. For an application's own (local) facts, whoever admits the attestors — the application owner — holds the trust of that application. For shared fact types the network admin holds it as well: it approves every attestor key and registers every purpose.

**Fail counters.** A failing attestation is counted once, so the counters cannot be inflated by replay. They remain informative only: a genuine attestation that was not used in time can be submitted once by anyone who holds it, latency is not tracked, and nothing acts on the figures.

**Application owner.** Defines schemas, admits and suspends attestors, names consumers, revokes records. It cannot change an existing schema, release EDSD, or mint ETT or certificates directly. For a shared fact type it cannot make its own keys count (P-25) or invent a purpose. It can register a second consumer; that consumer needs attestations signed for it.

**Network admin.** Can stop any application (deactivate it, withdraw its fact-type allowance, pause the gate), suspend any attestor network-wide, withdraw an attestor's approval for a shared fact type, and revoke any record. It decides which keys can attest shared facts and which purposes exist. It cannot create a record, change one, free a uniqueness key, or move tokens. Its role moves in two steps without a delay.

**Guardian and pausers.** Can stop: the gate (every application at once), EDSD, settlement, the energy application, the opening of buybacks. They cannot restart anything and cannot move anything. A stolen pauser key is a denial of service until the admin replaces it and unpauses; because no admin can be renounced, there is always an admin who can. A paused EDSD freezes every holder's transfers, including third parties', and stops the reserve from opening or cancelling buybacks.

**Operators.**
- *Trade.* Creates and funds orders, and funding mints EDSD: that the buyer's money arrived is the operator's statement and nothing on-chain checks it. The operator can freeze and cancel, which burns locked EDSD. It cannot release a tranche or take back released EDSD.
- *Energy.* Registers devices and sets their producer, device file, maximum power and commissioning time, and retires them. It cannot mint. It is trusted not to back-date `validFrom` without cause and not to register one physical device under two unrelated device files; the contract cannot detect either (§17).
- *Buyback.* Trusted with the reserve's EDSD between opening and closing a buyback, within limits the admin sets. Worst case with unchanged limits (§9.2): per period, the gap between the admin's price bound and the market price on at most `periodCap` EDSD; or `periodCap` once, by not coming back, after which the reserve stays shut. There is no write-off path for that case.
- *Redeemer.* Burns escrowed EDSD on settling a redemption; whether the holder was paid is off-chain.

**Admins.** Each admin grants its contract's roles, and a grant takes effect at once: the admin delay protects only the hand-over of the admin role itself. In particular the EDSD admin can give `CONTROLLER_ROLE` to any address, which could then mint EDSD outside settlement (it could not touch the locks of `TradeSettlement`); the settlement admin can redirect the treasury and burn shares of future fees; the fee admin can change the terms of orders funded later, within 10%; the burn admin sets the buyback limits and the price bound; the energy admin sets the registry and programme allow-lists and the schemas. No parameter change has a timelock. An admin cannot be renounced. The contracts cannot tell whether an admin is a multisig; on the devnet none is.

**EDSD is a claim on EDMA.** The token proves no reserves. Redemption, holder verification and refunds after a reclaim all happen off-chain. Its legal classification has not been reviewed (O-9).

**Energy assets.** ETT is as good as the meter-window attestations and the device registry. A GRO's amount, beneficiary and programme type are attested. A CLE's programme type comes from an allow-list of energy programmes; it is confirmed by a registry attestor only once a serial is bound, and **an unbound CLE carries a label that only its producer declared**. Serial uniqueness is exact for canonical serials of allow-listed registries; overlapping serial ranges are not detected. Revoking a PoV record does not remove the ETT or certificate it produced.

**Export to Ethereum.** Delayed by design: a record, and a revocation, reach L1 only after somebody exports them and the withdrawal delay passes (days on a public network). During that time a revoked record reads VALID on L1. Nothing sends revocations automatically (O-20). While the rollup's L1 messenger is paused nothing reaches the mirror at all, and the mirror gives no sign of it. A consumer on L1 trusts the rollup's proof system and whoever controls the rollup's L1 contracts. `recordOf(appId, subject)` has one documented tie (§2.4.3). **The path has been exercised once, on the local devnet, whose proof system has no challenge clock and whose keys are public** (§2.4.6); it has not run on a public network.

**Chain.** The devnet (chain 741) is local only, its privileged keys are public, and its withdrawals are not secured. The public testnet (7410) and mainnet (7411) do not exist.

**No external audit.** The code has been reviewed internally (§17). An internal review does not replace an external audit. Nothing here should hold real value.

---

## 17. Internal adversarial review, 1 Dec 2026

Three reviews were run on 1 Dec 2026 against the code of draft 0.5 (git commit `d5a5534` on branch `pov-core`): the PoV core with the export, the money contracts (`EDSD`, `TradeSettlement`, `FeeRouter`, `BurnReserve`), and the energy stream. Each finding came with a proof-of-concept test that passed while the flaw existed. The fixes were made the same day; each proof of concept was turned into a regression test that asserts the attack now fails and was moved into the regular suite.

**This review is internal. It was done by the same project that wrote the code, in one day, and it does not replace the external audit (G-4), which has not started.** The severities are the reviewers' own, taken from the titles of the proof-of-concept tests; the energy review did not label its findings with a severity, and none is invented here.

"Fixed" means the contract was changed and a regression test exists. "Accepted limit" means the behaviour remains, is documented in the interface, and has a test that states it. Test files are cited by the short names of "How to read this".

### 17.1 PoV core and export

| # | Severity | What it was | Outcome | Regression test |
|---|---|---|---|---|
| F-1 | Medium | The owner of any application allowed for a shared fact type could spend another application's shared fact with attestor keys it admitted itself; revoking its own record left the fact spent for ever. | **Fixed.** For a global schema every attestor must also be approved by the network for the fact type (`setFactTypeAttestor`, check 3b2, `E_ATTESTOR_NOT_NETWORK_APPROVED`). Owner decision of 1 Dec 2026. | T-creview "the owner of an allow-listed application cannot spend another application's shared fact with keys only it admitted → FAIL_SIG / E_ATTESTOR_NOT_NETWORK_APPROVED; the genuine claim then passes"; T-security "14. …" |
| F-2 | Medium | The shared key is (fact type, purpose, fact) and the purpose was free text of each application: a second allowed application got a VALID record for a fact already used, under its own spelling of the purpose. | **Fixed.** Purposes of a shared fact type are registered by the network (`registerFactPurpose`); `setSchema` reverts `SchemaPurposeNotRegistered` otherwise. | T-creview "a second allow-listed application cannot publish a shared schema under its own spelling of a purpose → SchemaPurposeNotRegistered; the fact stays used once"; T-security "15. …" |
| F-3 | Low | An attestation was not bound to a consumer: a second consumer of the same application could take a claim signed for the first; the record named the wrong consumer and the intended one was locked out. | **Fixed.** The signed struct names the consumer (§2.2.1). | T-creview "a second consumer of the same application cannot take a claim signed for the first → FAIL_SIG / E_SIG_INVALID; the intended consumer is not locked out"; T-security "13. …" |
| F-4 | Low | What a key signed while suspended, or before it was admitted, was honoured once the key was active. | **Fixed.** `activeSince`, check 3g2, `E_SIGNED_WHILE_INACTIVE`. | T-creview "what a key signed while SUSPENDED is not honoured once it is reinstated → FAIL_STALE / E_SIGNED_WHILE_INACTIVE; what it signs afterwards is", "what a key signed before it was admitted does not count after admission"; T-security "16. …" |
| F-5 | Low | `PoVMirror.recordOf` could end on a REVOKED record while the gate named the VALID replacement, and the answer depended on relay order (verify, export, revoke, verify again within one L2 block). | **Fixed, with one accepted limit.** `recordOf` is now a function of the set of delivered messages (§2.4.3). **Accepted limit** (owner decision, 1 Dec 2026): two records of one subject both verified and both revoked within one L2 block — the mirror returns the lower record id, which may be the earlier one; both are REVOKED. | T-xreview "the attack fails: in sending order the mirror ends on B, the gate's record, not on the revoked A", "every subset of the messages in every order: the answer depends on the set only and follows the documented rule"; limit: "KNOWN LIMIT (documented in IPoVMirror.recordOf): two REVOKED records of one L2 block — the answer is order-independent and REVOKED, but may be the earlier of the two" |
| F-6 | Informational | `setSchema` accepted schemas that could never pass (`minAttestations` above 16, a zero role), and a schema cannot be corrected. | **Fixed** as far as validation goes: such schemas are rejected and the id stays free. That a schema cannot be corrected is by design (P-19). | T-creview "setSchema rejects minAttestations above the gate's maximum, more than 16 roles, a zero role and duplicate roles; the id stays free" |
| F-7 | Informational | The example escrow never marked a record as used: the same record released every later funding, also after the record was revoked on L2. | **Fixed** in the example: a record releases once per escrow, and only after `releaseDelay` on L1. The example remains "not for production". | T-escrow "a record releases once: the same record cannot release a later funding", "no release before the delay after the record's arrival on L1 has passed" |
| O-1 (open question of draft 0.5; energy F4 is the same root) | — | Anyone could raise an attestor's `failCount` by resubmitting a failing attestation. | **Fixed.** Counted once per attestation digest. | T-creview "an expired attestation resubmitted many times, by anyone the consumer lets through, counts one failure"; T-security "17. …" |
| D-20 (departure of draft 0.5) | — | Nothing told anybody which revocations had not been sent to L1. | **Partly addressed.** `isStatusStale`; `exportStatus` open to anyone. No keeper runs (O-20). | T-xreview "isStatusStale is true exactly while the gate's status differs from the last status sent", "a keeper finds every unsent revocation from the exporter's events and brings L1 up to date" |
| — | — | While the rollup's L1 messenger is paused a revocation cannot reach L1 and the mirror keeps saying VALID. | **Accepted limit**, documented in `IPoVMirror`. | T-xreview "LIMIT (documented in IPoVMirror): while the L1 messenger is paused a revocation cannot reach L1, and the mirror keeps saying VALID" |

Attempted in this review and not broken (tests kept): signature malleability; one attestor covering two required roles; a second gate over the same registry (T-creview "attempted, not broken"); a relay that runs out of gas inside the mirror; resurrecting a revoked record with later nonces; the out-of-gas point of a 16-attestor list (T-xreview "attempted in the review, not broken").

### 17.2 Money: EDSD, TradeSettlement, FeeRouter, BurnReserve

| # | Severity | What it was | Outcome | Regression test |
|---|---|---|---|---|
| F1 | High | An operator could drain the whole reserve for a few wei of EDM: a close accepted any non-zero amount, nothing was then outstanding or overdue, and a 1-wei close also lifted the overdue lock. | **Fixed.** Price bound (`minEdmPerEdsd`, `PriceAboveBound`) and a rolling period cap (`periodCap`, `periodLength`). The worst case that remains is stated in §9.2. | T-blimits "regression (review F1, was HIGH): the reserve can no longer be drained for a few wei of EDM", "regression (review F1, second PoC): a 1-wei close no longer lifts the overdue lock"; T-mstate |
| F1, remainder | — | If an operator does not come back, the reserve stays shut until an operator returns or covers that buyback. No function writes the buyback off. | **Accepted limit.** | T-blimits "not coming back: the operator walks away with at most `periodCap`, once, and the reserve then stays shut" |
| F2 | Low | The deadline could be rolled for ever by cancelling and reopening, keeping EDSD out of the reserve without ever being overdue. | **Fixed.** The period cap counts a buyback when it is opened and gives nothing back on close or cancel. | T-blimits "regression (review F2): cancel-and-reopen can no longer keep EDSD out of the reserve past its deadline" |
| F3 | Informational | While EDSD is paused an open buyback cannot be cancelled and turns overdue. | **Accepted, documented.** The clock keeps running; being overdue carries no penalty and is resolved after the unpause (§9.2). | T-blimits "open and cancel revert, close and burnStray work, and the deadline keeps running", "being overdue through an EDSD pause costs the operator nothing: after the unpause it cancels (flagged late) and buybacks resume" |
| F4 | Medium | After an order was funded the fee admin could, in one transaction, raise its fee from 0.50% to 10% and remove the cumulative cap, also aimed at a single settlement. | **Fixed.** Fee terms are fixed at funding; a cumulative cap of 0 is refused; `FeeRouter` is under the common admin rules. | T-mreview "regression (review F4, was MEDIUM): raising the fee to 10% after funding changes nothing for the funded order", "regression (review F4, second PoC): a change aimed at one settlement — raised just before, restored just after — misses it"; T-fee "regression (review F4): 'no cumulative cap' cannot be configured — 0 is refused, and so is anything above 10%" |
| F5 | Low (High once a second controller exists) | A lock was not bound to the controller that minted it: any controller could release `TradeSettlement`'s lock without a PoV. | **Fixed.** Locks are keyed by (controller, lock id). | T-mreview "regression (review F5): a second controller can neither release, reclaim nor pre-empt TradeSettlement's locks" |
| F6 | Low | When a fee recipient was the supplier, the fee never left the wallet although events and the receipt reported it as paid. | **Fixed.** `EDSD.release` reverts `FeeRecipientIsHolder`; `createOrder` reverts `SupplierIsFeeRecipient`. | T-mreview "EDSD.release reverts when a fee recipient is the holder, whatever the amount and position", "regression (review F6): an order whose supplier is the treasury or the burn reserve cannot be created" |
| F7 | Informational (trust model) | Role grants have no delay: the EDSD admin can make itself controller and mint free EDSD at once; `adminDelay` protects only the hand-over. | **Accepted limit.** It is why the admin must be a multisig (O-8, O-15). | T-mreview "the EDSD admin can make itself CONTROLLER and mint free EDSD with no order, gate or PoV — adminDelay protects only the hand-over, so the admin must be a multisig" |
| F8 | Informational | The default admin could be renounced; a pause after that would have been permanent. | **Fixed** on `EDSD`, `TradeSettlement`, `FeeRouter`, `BurnReserve` (`PermanentAdmin`) and `EnergyApplication`. | T-mreview "regression (review F8): a pause can no longer be made permanent — there is always an admin to lift it and to revoke the pauser"; T-blimits "no transfer to the zero address, no renounce — so a pause can always be lifted"; T-fee "regression (review F8): the admin cannot be renounced or handed to the zero address"; T-ehard "renounceRole(DEFAULT_ADMIN_ROLE) reverts, immediately and after a full waiting period" |

Changed in the same wave without a finding number: the close that reaches `BURN_CAP` now covers only the EDSD its burned EDM pays for and returns the rest in the same call (T-blimits "the close that reaches BURN_CAP covers only what it burns"). Defences the review could not break (tests kept in T-mreview "defences the review could not break (kept as evidence)"): 32 milestones on an order of 2^160 − 1; a holder verifier that tries to write; every combination of the three pauses. T-mstate is the review's randomized test, extended with the new rules.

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

### 17.4 Accepted limits in one place

1. Mirror tie: two records of one subject, both verified and both revoked within one L2 block — `recordOf` returns the lower id (core F-5).
2. Overlapping serial ranges are not detected (energy F3b).
3. The operator can register one physical device under two unrelated device files (energy F1).
4. Role grants have no delay (money F7).
5. No write-off path for a buyback whose operator absconds (money F1).
6. `validFrom` is not bounded in the past (energy F2).
7. While the rollup's L1 messenger is paused, no revocation reaches L1.
8. An EDSD pause lets buyback deadlines run (money F3).

### 17.5 What the review did not cover

The deploy and demo scripts, the SDK, the explorer and the relayer were not in scope. The chain configuration was not in scope. Economic and legal questions (O-9, O-10) were not in scope. No formal verification and no coverage measurement is reported here. The proof-of-concept files of the money review (`packages/contracts/review-poc/money/01…04*.poc.test.js`) were still in the tree when this was written; they demonstrate the old flaws and fail against the fixed contracts by design.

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
| EDSD | ⚠️ An ERC-20 with all transfers restricted to controllers; locking was a counter not tied to tokens. |
| EMT | ⚠️ A record inside `SettlementController`; the separate `EMT` contract was never called. |
| A-2 | ❌ Not checked. |
| A-3 | ❌ Admin could reconfigure any milestone at any time, including the supplier. |
| A-5 | ❌ The submitter passed any schema ID. |
| E-1 | ⚠️ `mint` existed; the deploy script authorised nobody; no order or reference was recorded. |
| E-2 | ❌ Nothing was held anywhere; "locked" was a number. In a test, 510,000 EDSD were locked with total supply 0. |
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
| F-6 | ❌ The code pulled EDM from `SettlementController`, which held none, and treated the raw EDSD number as EDM wei. |
| F-7 | ❌ The burner sent to a dead address, which does not reduce supply. |
| G-1 | ⚠️ Constants were hardcoded, but the admin could re-point the gate, fee router and burner at a different controller at any time. |
| G-3 | ❌ Not upgradeable. Admin was one address; 11 of 12 contracts could not change it. |
| I-1, I-2, I-4 | ❌ I-1 and I-2 proven by test. |
| I-3 | ⚠️ |
| I-5 | ❌ Nothing was charged or burned. |
