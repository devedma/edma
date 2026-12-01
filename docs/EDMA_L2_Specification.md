# EDMA L2 — What it does and what it must do

**Status:** Draft 0.5 for review · 1 Dec 2026
**Scope:** the chain and the on-chain protocol. Applications (Deal Room, Marketplace, tools) are out of scope except where they call the protocol.

This document states what the EDMA L2 is supposed to do and sets that against what the code does today, so that the protocol can be checked against an agreed description instead of against guesses.

Read §16 (trust assumptions and known limits) before relying on anything a ✅ in this document seems to promise.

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

And a status against today's code (the working tree of branch `pov-core`, read on 1 Dec 2026):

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
| T-sdk | `sdk/Parity.test.js` |

The last verified full run of this suite reported 829 passing (at last run, 1 Dec 2026; `scripts/docker-hardhat.sh --only "src test" -- test`). The suite was not re-run for this draft: statuses come from reading the code and the tests.

A ✅ means the behaviour is implemented and tested on a local Hardhat network, with mocks standing in for the OP Stack messenger and for the EDM token. It does not mean deployed, exercised on a real chain, or audited (G-4), and it says nothing about the keys that hold the admin roles (C-6, G-3).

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

No contract hard-codes a chain id: attestation signatures and record hashes use `block.chainid`, and `PoVMirror` takes the L2 chain id as a constructor argument. `packages/contracts/hardhat.config.js` configures only 741 (the `hardhat` and `edma_devnet` networks); it has no network for 7410 or 7411.

### 1.1 Layers

| Layer | What it is | Who uses it |
|---|---|---|
| **0 — Chain** | The rollup: blocks, data posted to Ethereum, bridge. | Everyone |
| **1 — PoV core** | Application and attestor registry, schemas, the gate, the One-Claim ledger, the record of verdicts, revocation. Generic: it knows nothing about purchase orders or energy. | Every application, on this chain or another |
| **2 — Applications on EDMA L2** | Contracts that act on PoV verdicts. EDMA's own (trade settlement with EDSD, energy tokens and certificates) and third parties'. | Their users |
| **3 — Other networks** | Contracts elsewhere (Ethereum, other L2s) that act on a verdict issued here. | Their users |

PoV is used in both directions of the last two rows [DECIDED]: third parties can build on EDMA L2 and call PoV directly, and contracts on other networks can consume PoV verdicts.

As built: layer 1 is `PoVRegistry`, `PoVGate` and `OneClaimLedger`. Layer 2 has two applications: `TradeSettlement` (with `EDSD`, `FeeRouter` and `BurnReserve`) and `EnergyApplication` (with `EnergyLedger` and `EnergyCertificate`). Layer 3 is `PoVExporter` on L2 and `PoVMirror` on Ethereum (§2.4), tested against a mock messenger only.

### 1.2 Why a chain at all

Attestor signatures can be checked anywhere. What needs a single place is the guarantee that the same evidence has not already been used somewhere else. That place is the **One-Claim ledger**, and it is the reason the PoV core lives on its own chain: one ledger, one answer, for every network that relies on it.

---

## 2. PoV core

The core is three contracts. `PoVRegistry` holds applications, their schemas and their attestors. `PoVGate` verifies claims and keeps the records. `OneClaimLedger` holds one entry per uniqueness key. None of them refers to orders, milestones or energy. None is upgradeable.

### 2.1 Terms

| Term | Meaning |
|---|---|
| **Application** | A space in the registry, identified by `appId` (a `bytes32`), with one owner address. The owner defines the application's schemas, admits its attestors and names its consumers. |
| **Consumer** | A contract address an application owner has allowed to call `PoVGate.verify` for that application. Records in an application's space are created only through its consumers. |
| **Claim** | A request to verify one real-world event. As built (`PoVTypes.Claim`): `appId`, `subject`, `schemaId`, `povHash`, `factHash`. The attestations travel beside it. |
| **Subject** | What the claim is about, as an opaque `bytes32` defined by the application. For trade settlement it is `keccak256(abi.encode(orderId, milestoneId))`; for the energy subjects see §8. The claim also names the application; it has no separate network field (X-4). |
| **Schema** | The rules a claim of a given type must meet (`PoVTypes.Schema`): required roles, minimum number of attestations, maximum age of an attestation, fact type, purpose, and whether the fact type is shared by all applications (`globalFact`). A schema cannot be changed after it is created (P-19). |
| **Evidence hash (`povHash`)** | Hash of the normalised evidence. Documents stay off-chain. [HIW §8.3] |
| **Fact hash (`factHash`)** | Hash of the fact pattern (this bill of lading; this device and time window; this registry serial). Attestors sign it. For trade it is computed off-chain; the energy application computes it on-chain from the submitted data (§8). |
| **Uniqueness key** | Derived by the gate from the schema and the fact hash (§2.2.3). The One-Claim ledger allows one record per key, ever. |
| **Attestation** | An attestor's EIP-712 signature over the claim, the role it signs as, and a validity window (§2.2.1). |
| **Verdict** | PASS, or FAIL with an outcome and a reason code (§2.2.2). |
| **PoV record** | The permanent on-chain result of a PASS (§2.2.4). |
| **Network admin** | The address in `PoVRegistry.networkAdmin`. |
| **Guardian** | An address in `PoVRegistry.guardian` whose only power is to pause the gate (§2.2.6). |

### 2.2 Requirements

| # | Requirement | Source | Today |
|---|---|---|---|
| P-1 | The gate is generic. It verifies claims about any subject; it contains no trade- or energy-specific fields. | DECIDED (PoV as foundation) | ✅ `PoVTypes.Claim` has only `appId`, `subject`, `schemaId`, `povHash`, `factHash`. The same gate serves a test consumer (T-gate), `TradeSettlement` (T-trade) and `EnergyApplication` (T-meter, T-cert). |
| P-2 | Anyone may submit a claim, and it must not matter who does: the verdict depends only on what the attestors signed. | DECIDED (D-1) | ✅ with one qualification. `PoVGate.verify` itself can be called only by a consumer of the application (P-21). "Anyone" is granted by the application: `TradeSettlement.settle`, `EnergyApplication.submitMeterWindow`, `submitCarbonClaim` and `bindSerial` have no access restriction. The verdict does not depend on the sender (T-trade "anyone may submit"; T-gate "neutrality"; T-meter "anyone may submit"; T-security §3). |
| P-3 | An attestation signs **everything that affects the verdict**: subject, schema, evidence hash, uniqueness key, the signer's role, signing time, expiry, and the chain and gate it is meant for. | DECIDED (D-3) | ✅ `PoVGate.ATTESTATION_TYPEHASH` and the EIP-712 domain (§2.2.1). The uniqueness key is not signed as such: the attestor signs `factHash` and `schemaId`, and the key is derived from them; this is sound because a schema cannot change (P-19). T-gate "signature binding (every signed field)"; T-sdk "attestation digest". |
| P-4 | The gate checks, in order: schema exists and is active; enough attestations; each signature valid; each attestor active and holding the role it signed as; all attestations refer to the same evidence and key; no two from the same organisation; all required roles present; none expired or stale; the uniqueness key is free. | HIW §3.2, CODE | ✅ `PoVGate.verify`. The exact order built is in §2.2.2; it differs from this sentence in sequence, and adds check 1b, not in content. "Same evidence and key" holds because every attestation is checked against the one claim submitted. T-gate "verify checks, one by one" and "order: the first failing check wins". |
| P-5 | **One claim.** A uniqueness key has at most one PoV record, ever. The rule that forms the key belongs to the schema; attestors sign the fact the key is formed from. Whether the key is shared by all applications or local to one is set per schema. [DECIDED, D-24, D-4] | HIW §3.2 (I-2) | ✅ `OneClaimLedger.claim` (reverts `AlreadyClaimed`), `PoVGate` check 6. Shared across applications only for schemas with `globalFact = true`; a local schema is unique within its application. T-gate "one claim"; T-ledger; T-security §6. |
| P-6 | A PASS writes a permanent **PoV record**: record id, application, subject, schema, evidence hash, uniqueness key, attestors and roles, time, status. It can be read by id, by uniqueness key and by subject. | PROPOSED | ✅ `PoVGate.getRecord` (by id), `PoVGate.recordOf(appId, subject)`, `OneClaimLedger.claimedBy(key)`, `PoVGate.getRecordAttestors`. The record commits to its attestors through `attestorsHash`. Fields in §2.2.4. T-gate "PASS writes a record with exactly the claimed fields", "a record with the maximum of 16 attestations stores and commits to all of them". |
| P-7 | **Binding.** A record names the application, the subject and the consumer it was issued for. An application can act only on records issued for its own subjects, and acts on each at most once. | PROPOSED (fixes I-1) | ✅ The gate creates a record only for a consumer of `claim.appId` and refuses a second VALID record for the same `(appId, subject)` (`E_SUBJECT_ALREADY_VERIFIED`). `TradeSettlement` and `EnergyApplication` build the claim themselves from stored or submitted data. T-gate "caller errors"; T-security §1, §2, §7, §8; T-meter "attestations cannot be replayed for anything else". |
| P-8 | An application can verify and act in a single transaction. | HIW §3.3 "atomic" (D-2, decided) | ✅ `verify` returns the verdict to its caller. T-gate "a consumer contract verifies and acts in a single transaction"; `TradeSettlement.settle` (§7.3); `EnergyApplication.submitMeterWindow` (§8). |
| P-9 | A FAIL is recorded with its reason code: FAIL_INCOMPLETE, FAIL_SIG, FAIL_CONFLICT, FAIL_DUPLICATE, FAIL_STALE, FAIL_REVOKED (and application-level codes such as FAIL_PENDING_FUNDS). | HIW §3.2 (D-16, decided) | ✅ as an event. A failed verification does not revert; the gate emits `ClaimFailed(appId, subject, schemaId, outcome, reason)` and returns the outcome. A duplicate and a malformed signature are failures, not reverts. A FAIL is not stored in contract state; the only state it leaves is an attestor fail counter (P-12). Caller errors still revert and leave no trace (P-21, P-22, P-23). T-gate; T-trade "rejections that do not revert"; T-meter "rejections do not revert and change nothing". |
| P-10 | **Revocation.** A record can be marked revoked, with a reason, by an authorised party. Revocation is visible to every application and network that relied on the record. | HIW §3.5 | ⚠️ `PoVGate.revoke`, callable by the application owner or the network admin, also while the gate is paused; visible on EDMA L2 through `isValid`, `getRecord` and the `RecordRevoked` event (T-gate "revocation", "emergency stop"). It reaches Ethereum only when somebody exports the new status and the message is finalised there (X-2); nothing sends it automatically. It has no automatic effect on an application (§2.2.5, A-9, §8). |
| P-11 | **Attestors** are registered with an organisation identity, roles and status (active, suspended, revoked). | HIW §3.1 | ✅ `PoVRegistry.admitAttestor`, `setAttestorStatus`, per application. A zero organisation id is rejected. REVOKED is final. T-registry "attestors". Roles and organisation cannot be edited after admission (O-2). |
| P-12 | Attestor performance is tracked from real outcomes: passes, failures, latency, reversals. Suspension is automatic past the reversal threshold (0.50%). | HIW §6.3, CODE | ⚠️ `passCount`, `failCount` and `reversalCount` are kept per (application, attestor) and written only by the gate (T-registry "figures written by the gate"; T-gate). Latency is not tracked. Nothing suspends automatically. `failCount` can be raised by anyone who resubmits an attestor's expired attestation (T-security "anyone can raise an attestor's fail counter by resubmitting its expired attestation"), so it must not drive suspension (O-1). |
| P-13 | Attestors post a bond. Not in this phase (D-11). | HIW §3.1, RM §3.4 | ❌ No bond field or function exists, as decided for this phase. |
| P-14 | The core has a stable, documented interface that applications depend on, and it does not depend on any application. | DECIDED (third parties build on it) | ✅ `src/interfaces/IPoVGate.sol`, `IPoVRegistry.sol`, `IOneClaimLedger.sol`, `src/libraries/PoVTypes.sol`. The core imports nothing from `src/settlement`, `src/energy`, `src/economics` or `src/export`. In the gate, registry and ledger are immutable; in the registry and the ledger, the gate is set once. T-gate "deployment"; T-ledger "setGate"; T-registry "setGate". |
| P-15 | **Applications bring their own schemas and attestors.** Each application has its own space in the registry, in which it defines its schemas and admits its attestors, under the registry's rules. EDMA's settlement and energy applications are two such spaces. | DECIDED (D-18) | ✅ `PoVRegistry.registerApplication`, then `setSchema`, `admitAttestor`, `setConsumer`, all restricted to the application owner. T-registry "application owner functions: access control". Both applications exist as contracts and each runs in its own space in the tests (T-trade, T-meter). |
| P-16 | **Scoped trust.** An application's attestors count only for that application's schemas. An attestor admitted by application B cannot satisfy a schema of application A. | DECIDED (condition of P-15) | ✅ Attestors and roles are stored per `appId`; the gate looks them up under `claim.appId` (`E_ATTESTOR_UNKNOWN`, `E_ROLE_NOT_ASSIGNED`). T-gate 3b, 3d; T-security §7; T-meter "an attestor of another application cannot mint". |
| P-17 | **Every PoV record names the application it passed under.** A consumer, here or on another network, decides whose verifications it accepts. | DECIDED (condition of P-15) | ✅ `Record.appId` and `Record.consumer`; both are part of `recordHash` and are mirrored to L1. T-gate; T-export "records of two applications are mirrored side by side"; T-escrow "refuses a VALID record of another application with the same subject and schema". |
| P-18 | **Network-level floor.** Whoever admits them, every attestor has an identified organisation, public performance figures, and can be suspended network-wide in an emergency (fraud). | DECIDED (condition of P-15) | ✅ Organisation id required at admission; `getAttestor` is public; `PoVRegistry.setNetworkSuspended` (network admin) blocks a key in every application and cannot be lifted by an application owner. T-registry; T-gate 3c; T-security §9. The figures are those of P-12, with its limits. |
| P-19 | **Schemas are immutable.** Attestors sign a schema id, not its content, so a schema must never change under a signed attestation. `setSchema` reverts `SchemaExists` for an id already used in the application. A schema can be deactivated; deactivation is final. A new version needs a new id. | BUILT (hardening, 1 Dec) | ✅ `PoVRegistry.setSchema` (`SchemaExists`), `deactivateSchema` (`SchemaNotActive` on a second call; no function reactivates). T-registry "a schema cannot be replaced", "SchemaExists: every kind of second setSchema", "deactivateSchema". |
| P-20 | **Shared fact types are allow-listed, and the list is enforced at every verification.** A schema may set `globalFact` only for a fact type the network admin registered (`registerFactType`) and only if the network admin allowed that application for that fact type (`setFactTypeApplication`, read with `isFactTypeAllowed`). The gate checks the same condition again each time a claim under such a schema is verified (check 1b): if the application has been disallowed, or the fact type unregistered, the claim fails until the allowance is restored. Records already written stay. | BUILT (hardening, 1 Dec; resolves the squatting risk of D-24; confirmed by the D-24 decision). The check at verification was added later the same day and closes O-3. | ✅ At creation: `PoVRegistry.setSchema` reverts `SchemaFactTypeNotRegistered` or `SchemaFactTypeNotAllowed` (T-registry "setFactTypeApplication (per-fact-type application allow-list)"). At verification: `PoVRegistry.claimContext` returns `factTypeOk`, and the gate answers FAIL_INCOMPLETE, `E_FACT_TYPE_NOT_ALLOWED` (T-gate "1b. …", "a global schema created while allowed stops verifying once the application is disallowed, until it is allowed again", "unregistering a shared fact type stops every application's global schemas; records already made stay valid"; T-security "another registered application cannot occupy the trade application's bills of lading"). |
| P-21 | **Consumer rule.** Only an address registered as a consumer of the claim's application, on an active application, can call `verify`. Any other caller is reverted (`NotConsumer`); that is a caller error, not a verdict, and leaves no trace. | BUILT | ✅ `PoVGate.verify`, `PoVRegistry.setConsumer`, `setApplicationActive`. T-gate "caller errors (revert, not a verdict)"; T-security §8. |
| P-22 | **Limits.** A claim carries at most 16 attestations (`PoVGate.MAX_ATTESTATIONS`); more reverts `TooManyAttestations`. A schema's `maxAgeSeconds` is at least 60 (`PoVRegistry.MIN_MAX_AGE_SECONDS`). A schema has at least one required role, no duplicate roles, `minAttestations` at least the number of required roles, and a non-zero fact type and purpose. | BUILT | ✅ T-gate "more than 16 attestations reverts; 16 is evaluated"; T-registry "setSchema". |
| P-23 | **Emergency stop of the gate.** The guardian or the network admin can pause the gate; only the network admin can unpause. While paused `verify` reverts for every application; `revoke` and all views keep working. | BUILT (extends D-17, which names a pause on settlement and EDSD only) | ✅ `PoVGate.pause`, `unpause`, `paused`; `PoVRegistry.setGuardian`, `guardian`. §2.2.6. T-gate "emergency stop"; T-registry "setGuardian: only admin, emits, can be replaced and removed"; T-trade "the three pauses together (gate, EDSD, settlement)". |
| P-24 | **Application ownership changes hands in two steps.** The owner names a successor; nothing changes until the successor accepts. | BUILT (closes one item of O-8) | ✅ `PoVRegistry.transferApplication` (records the pending owner; zero cancels), `acceptApplication`, `pendingApplicationOwner`. T-registry "application lifecycle". The network admin role is two-step as well (`transferNetworkAdmin`, `acceptNetworkAdmin`; T-registry "deployment and network admin"). Neither has a delay. |

#### 2.2.1 What an attestor signs

An attestation is an EIP-712 signature over this struct:

```
Attestation(bytes32 appId,bytes32 subject,bytes32 schemaId,bytes32 povHash,bytes32 factHash,bytes32 role,uint64 issuedAt,uint64 expiresAt)
```

in this domain:

| Domain field | Value |
|---|---|
| `name` | `"EDMA PoV"` |
| `version` | `"1"` |
| `chainId` | the chain the gate runs on (741 on the devnet; 7410 and 7411 on the public networks) |
| `verifyingContract` | the address of `PoVGate` |

The first five fields are the claim. `role` is the role the attestor signs as. `issuedAt` and `expiresAt` are Unix seconds. The submitter passes, per attestation, `(attestor, role, issuedAt, expiresAt, signature)`; changing any of them, or any claim field, makes the signature recover to a different address and the claim fails with `E_SIG_INVALID`. A signature made for another chain or another gate address fails the same way, so attestations made on the devnet are worthless on the testnet. `PoVGate.attestationDigest` returns the digest to sign. (T-gate "signature binding", "attestationDigest matches ethers TypedDataEncoder.hash"; T-sdk.)

#### 2.2.2 Order of checks

`PoVGate.verify(claim, attestations)`. Three caller errors revert before any check, in this order: the gate is paused (`GatePaused`); the caller is not a consumer of `claim.appId` or the application is inactive (`NotConsumer`); more than 16 attestations (`TooManyAttestations`). After that the first failing check decides the verdict, and nothing reverts.

| # | Check | Outcome on failure | Reason code |
|---|---|---|---|
| 1 | The schema exists in this application and is active | FAIL_INCOMPLETE | `E_SCHEMA_NOT_FOUND` |
| 1b | If the schema uses a shared fact type (`globalFact`): the application is allowed for that fact type now, and the fact type is still registered (`isFactTypeAllowed`) | FAIL_INCOMPLETE | `E_FACT_TYPE_NOT_ALLOWED` |
| 2 | Number of attestations ≥ `schema.minAttestations` | FAIL_INCOMPLETE | `E_INSUFFICIENT_ATTESTATIONS` |
| 3 | For each attestation, in array order: | | |
| 3a | the signature recovers to `attestor` (a malformed signature fails here) | FAIL_SIG | `E_SIG_INVALID` |
| 3b | the attestor is admitted in this application | FAIL_SIG | `E_ATTESTOR_UNKNOWN` |
| 3c | the attestor is ACTIVE here and not suspended network-wide | FAIL_REVOKED | `E_ATTESTOR_NOT_ACTIVE` |
| 3d | the attestor holds `role` in this application | FAIL_SIG | `E_ROLE_NOT_ASSIGNED` |
| 3e | `issuedAt ≤ block.timestamp` | FAIL_STALE | `E_NOT_YET_VALID` |
| 3f | `block.timestamp ≤ expiresAt` | FAIL_STALE | `E_EXPIRED_ATTESTATION` |
| 3g | `block.timestamp ≤ issuedAt + schema.maxAgeSeconds` | FAIL_STALE | `E_STALE_ATTESTATION` |
| 3h | the same attestor has not appeared earlier in this claim | FAIL_CONFLICT | `E_DUPLICATE_ATTESTOR` |
| 3i | the same organisation has not appeared earlier in this claim | FAIL_CONFLICT | `E_SAME_ORG_DUPLICATE` |
| 4 | Every required role is covered by an attestation | FAIL_INCOMPLETE | `E_QUORUM_MISSING` |
| 5 | `(appId, subject)` has no VALID record | FAIL_DUPLICATE | `E_SUBJECT_ALREADY_VERIFIED` |
| 6 | The uniqueness key is free in the One-Claim ledger | FAIL_DUPLICATE | `E_FACT_ALREADY_CLAIMED` |

Check 1b is a verdict, not a revert, and comes before any attestation is looked at, so it raises no fail counter (T-gate "1b. it is a verdict, not a revert, and it precedes every attestation check").

On PASS the gate claims the key in the ledger, stores the record with its attestors and roles, raises each attestor's `passCount` (one registry call, `recordPasses`), emits `ClaimPassed` and returns `(PASS, recordId, uniquenessKey, "PASS")`.

On FAIL it emits `ClaimFailed` and returns the outcome and reason, with a zero `recordId`. An attestor's `failCount` is raised only when its own attestation failed checks 3c to 3g, where its signature was valid and it is admitted, so the failure is attributable to it.

The outcome FAIL_PENDING_FUNDS exists in `PoVTypes.Outcome` for applications; the gate never returns it.

(T-gate tests each row, the boundaries of 3e to 3g, and the precedence.)

#### 2.2.3 Uniqueness key

```
uniquenessKey = keccak256(abi.encode(scope, schema.factType, schema.purpose, claim.factHash))
scope = bytes32(0)   if schema.globalFact
scope = claim.appId  otherwise
```

Consequences, each tested in T-gate "one claim" and T-security §6:

- The same fact under the same purpose can back one record. A second claim fails with `E_FACT_ALREADY_CLAIMED`, under any subject.
- The same fact under a schema with a different purpose yields a different key. One bill of lading can back ON_BOARD, CUSTOMS and ARRIVAL_QA once each. [DECIDED, D-4] The same holds for a registry serial under the two energy purposes; there the certificate contract adds the rule the gate does not have (§8, B-5).
- With a global fact type the key is shared by every application allowed for that type (P-20). With a local fact type two applications can each use the same fact once. [DECIDED, D-24]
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

The guardian has no other power: it cannot unpause, revoke, register or change anything. (T-gate "emergency stop"; T-trade "gate paused: settle reverts with GatePaused and leaves nothing behind; unwinding still works". For `EnergyApplication` the behaviour under a paused gate follows from the code; no test of it was found.)

### 2.3 Using PoV from a contract on EDMA L2

| # | Requirement | Source | Today |
|---|---|---|---|
| L-1 | Any contract on EDMA L2 can submit a claim for its own subjects and receive the verdict in the same call. | DECIDED | ✅ for a contract that an application owner registered as consumer (P-21). T-gate uses a consumer that is not one of EDMA's applications. |
| L-2 | Any contract can read a PoV record and its status. | DECIDED | ✅ `getRecord`, `isValid`, `recordOf`, `getRecordAttestors`, `recordHash` are unrestricted views and work while the gate is paused. T-gate "views", "emergency stop". |
| L-3 | Third parties can deploy contracts on EDMA L2. | DECIDED (follows from L-1) | ✅ The chain is open. This supersedes "token creation is PoV-gated" as a *chain* rule: it is a property of applications that choose to use PoV. Decided (D-15): deployment is open to anyone, as on any OP Stack chain; the restriction lives in the PoV core, where applications are approved. |
| L-4 | An application registers itself, then defines its schemas and admits its attestors (P-15). Applications are approved by EDMA (the network admin); the open-registration switch stays available for later (D-25). | DECIDED (D-18, D-25) | ✅ `registerApplication`. Only the network admin can register while registration is closed, which is the default; `setOpenRegistration(true)` would let anyone. T-registry "registerApplication". |
| L-5 | Third-party use of PoV carries no protocol fee in this phase. | DECIDED (D-19) | As decided: the gate has no fee logic and charges nothing. |

### 2.4 Using PoV from another network

Decided 1 Dec 2026 (D-20): the first export path is a native OP Stack message to Ethereum. It is now built. **It has been tested only against a mock messenger on one Hardhat chain. No record has been observed travelling between a real L2 and L1 pair, on the devnet or elsewhere (§12.1).**

#### 2.4.1 Components

| Contract | Chain | Role |
|---|---|---|
| `PoVExporter(gate, l2Messenger)` | EDMA L2 | Reads a record from the gate and sends it to the mirror through the rollup's `L2CrossDomainMessenger` (predeploy `0x4200000000000000000000000000000000000007`). Anyone may call it and pays the L2 gas. It cannot send anything the gate does not hold. Its only privileged action is `setMirror`, once, by its deployer; after that nobody has any power over it. |
| `PoVMirror(l1Messenger, exporter, l2ChainId, l2Gate)` | Ethereum L1 | Holds a copy of every exported record with its latest known status. No owner, no admin, not upgradeable. Accepts a call only from the `L1CrossDomainMessenger` while it relays a message whose L2 sender is the exporter. |
| `PoVGatedEscrowExample` | Ethereum L1 | An example of an L1 consumer: an escrow that releases when the mirror reports a VALID record for a given application, subject and schema. Marked "example only, not for production" in its source. |
| `MockCrossDomainMessenger` | tests | A model of the OP Stack messenger. It does not model proving and finalising a withdrawal, the delay, pausing, ETH value, or message hashing. |

A mirror is bound to one L2 chain id and one gate address for ever. A new gate, or a new chain id (devnet 741, testnet 7410, mainnet 7411), needs a new exporter and a new mirror.

#### 2.4.2 Messages

| Exporter function | Message to the mirror | `minGasLimit` floor | Notes |
|---|---|---|---|
| `exportRecord(recordId, minGasLimit)` | `receiveRecord(record, version, recordHash, nonce)` | `MIN_RECORD_GAS_LIMIT` = 400,000 | The whole `PoVTypes.Record` with its current status, the gate's `RECORD_VERSION`, the gate's `recordHash`, and a per-record nonce. VALID and REVOKED records are both exportable. Can be repeated. |
| `exportStatus(recordId, minGasLimit)` | `receiveStatus(recordId, status, nonce)` | `MIN_STATUS_GAS_LIMIT` = 100,000 | Only the current status: the cheap way to carry a revocation. Reverts `RecordNotExported` unless `exportRecord` was called for the record before. |
| `exportAttestors(recordId, minGasLimit)` | `receiveAttestors(recordId, attestors, roles)` | `MIN_ATTESTORS_GAS_LIMIT` = 1,200,000 | Optional: the list itself. Carries no status and no nonce. Reverts `RecordNotExported` unless `exportRecord` was called before. |

All three reject a `minGasLimit` above `MAX_GAS_LIMIT` = 2,000,000 (`GasLimitTooHigh`) or below the floor (`GasLimitTooLow`). The floors exist because a message relayed with too little gas fails on L1; the ceiling because a withdrawal whose gas limit exceeds what one L1 transaction can carry could never be finalised. The floors are sized from measurements against the mock messenger, recorded in `PoVExporter.sol`: 278,195 gas for the dearest `receiveRecord`, 29,003 for `receiveStatus`, 756,622 for `receiveAttestors` with 16 attestors. T-export "gas" fails if the measured cost of `receiveRecord` or `receiveAttestors`, times 1.3, exceeds its floor, or if `receiveStatus` costs more than half of its floor. On a real chain the L1 messenger sits behind a proxy and costs somewhat more; that has not been measured.

The nonce grows by one with each `exportRecord` or `exportStatus` of a record (first message: 1). It lets the mirror ignore a status older than the one it holds.

#### 2.4.3 What the mirror does with a message

- **Authentication.** `msg.sender` must be the L1 messenger and `xDomainMessageSender()` must be the exporter; otherwise `NotMessenger` or `NotExporter`.
- **Format.** `version` must equal the mirror's `RECORD_VERSION` (1), else `UnsupportedRecordVersion`.
- **Integrity.** The mirror recomputes the record hash from the fields with its own `L2_CHAIN_ID` and `L2_GATE` and reverts `RecordHashMismatch` if it differs from the hash sent. It does not re-verify attestor signatures.
- **Fields are written once.** A later message for the same record id with other fields reverts `RecordFieldsMismatch`.
- **Status.** VALID is applied only if the nonce is greater than every nonce seen for the record. REVOKED is applied whenever it arrives and is never undone. A status that arrives before the record's fields is remembered and applies when they arrive; until then the record reads as unknown.
- **One claim on L1.** A uniqueness key is held by one record; a second record with the same key is refused (`UniquenessKeyConflict`).
- **Attestors.** The list is accepted only after the record's fields arrived (`RecordNotMirrored` otherwise; the message can be replayed later), only with 1 to 16 entries, and only if it hashes to the record's `attestorsHash`. It is stored once.

Views for L1 contracts: `getRecord`, `statusOf`, `isValid`, `isKnown`, `recordHashOf`, `attestorsHashOf`, `getRecordAttestors`, `attestorsKnown`, `recordVersionOf`, `recordOf(appId, subject)`, `claimedBy(uniquenessKey)`, `receivedAt`, `lastNonce`.

#### 2.4.4 Requirements

| # | Requirement | Source | Today |
|---|---|---|---|
| X-1 | A contract on another network can establish that a given PoV record exists on EDMA L2, read its content (subject, schema, evidence hash, attestors, time), and act on it. | DECIDED (D-20) | ⚠️ Built for Ethereum L1 and tested against the mock messenger: `PoVExporter.exportRecord`, `exportAttestors`; `PoVMirror.getRecord`, `getRecordAttestors`. T-export "export of a VALID record, end to end", "authentication on L1", "integrity of what is mirrored", "attestors on L1"; T-escrow. Not exercised on a real chain (§12.1); no script in this repository proves and finalises the withdrawal on L1. Other networks: not built. |
| X-2 | The same contract can learn that the record was later revoked. | PROPOSED; part of D-20 ("records and revocations") | ⚠️ `exportStatus`, or a second `exportRecord`; the mirror then reads REVOKED for good. T-export "revocation", "ordering, duplicates and stickiness"; T-escrow "refuses once the revocation has reached L1 — and only then". Same limits as X-1, plus the lag described below: nothing exports a revocation automatically. |
| X-3 | One-Claim stays global: records are issued only on EDMA L2, so a fact used for a claim on network A cannot be reused on network B. | follows from P-5 | ⚠️ There is one ledger, on EDMA L2 (P-5). On L1 the mirror exposes `claimedBy(uniquenessKey)` and refuses a second record for a key. T-export "one-claim and subjects on L1". A zero answer on L1 means "not exported yet", not "free". Same limits as X-1. |
| X-4 | Subjects are network-qualified, so a claim can be about something that lives on another network (an escrow on Ethereum, a token on another L2). | PROPOSED | ❌ The claim has no network field. An application can encode a network inside its opaque `subject`; nothing does. |
| X-5 | The record format is fixed and versioned independently of how it is transported. | PROPOSED | ✅ `RECORD_TYPEHASH`, `RECORD_VERSION` = 1 and `recordHash` (§2.2.4) are defined by the gate, not by the exporter; the hash covers the version and the attestors (through `attestorsHash`) and leaves the status out by design. T-gate "recordHash matches an ethers-side recomputation"; T-export "uses the gate's record type hash on L1", "a message in another record format version is rejected, whatever its hash". |

#### 2.4.5 What a contract on Ethereum can rely on, and what it cannot

It can rely on the following, given the trust listed next:

- A record the mirror returns as known was held by the L2 gate with exactly those fields, for the chain id and gate the mirror was deployed for.
- The record names its application, its consumer, its schema and, through `attestorsHash`, its attestors. If the list was exported, the mirror returns it; a list obtained any other way can be checked against `attestorsHashOf(recordId)`.
- A record the mirror shows as REVOKED was revoked on L2, and will never read VALID again.
- A uniqueness key has at most one record on the mirror.

It trusts: Ethereum; the rollup's proof system and its challenge window, and whoever can upgrade or pause the rollup's L1 contracts; and the rules of the PoV gate on L2 — who the application admitted as attestors, what the schema requires, who may revoke. It does not have to trust any EDMA key for the export itself: nobody signs the export and anybody can trigger it.

It cannot rely on:

- **Timeliness.** Nothing is exported automatically. Somebody must call the exporter on L2, and somebody must then prove and finalise the withdrawal on L1 (two L1 transactions). Between the two lies the rollup's withdrawal delay: days on a standard configuration. The testnet migration plan (`EDMA_L2_Testnet_Migration_Plan.md`, R1) estimates at least four days per withdrawal on the planned Sepolia testnet.
- **Knowing about a revocation in time.** A record revoked on L2 keeps reading VALID on L1 until somebody exports the new status and that message is finalised: the same delay again. During that window an L1 contract that pays out on `isValid` will pay out against a record that is already revoked on L2 (T-escrow shows exactly this). A consumer that cannot accept this must add its own waiting period after `receivedAt`, or its own dispute step.
- **"Not on the mirror" meaning "does not exist" or "free".** The mirror knows only what was exported. `claimedBy` returning zero says nothing about the L2 ledger.
- **The current standing of an attestor.** Suspension and revocation of attestors are not mirrored; the mirror shows who signed, not whether they are still trusted.
- **`recordOf(appId, subject)` in one corner case.** If a subject was revoked and verified again within one L2 block, the two records carry the same `verifiedAt` and the mirror may return either. A consumer that knows the record id should use it.
- **Delivery after a failed relay.** A message whose first execution on L1 fails is not lost, but somebody has to replay it.

The options that were considered for transport differ in what the consumer has to trust; the first row is what was built:

| Mechanism | Reaches | Speed | Consumer trusts |
|---|---|---|---|
| Native rollup message (built): the record is sent through the OP Stack messenger and finalised like a withdrawal | Ethereum directly; others via a second hop | Slow (the withdrawal delay, days) | Ethereum and EDMA's fault-proof system |
| Messaging network relays the record | Many networks | Minutes | The messaging network's validators |
| EDMA-signed certificate | Any network | Immediate | An EDMA signing key |
| Attestor signatures re-checked on the destination | Any network | Immediate | The attestors — but **not** One-Claim or revocation, which only EDMA L2 knows |

The last row is why export cannot be signatures alone.

### 2.5 PoV invariants

The network's promises, as properties a test can check. EDMA's five original invariants (§11) are these applied to trade settlement, plus two that belong to the settlement application.

| | Invariant | Today |
|---|---|---|
| **V-1 Authenticity** | A PASS exists only if the attestors required by the schema signed exactly this claim, and their signatures had not expired. | ✅ T-gate "signature binding", checks 3a to 3g; T-security §1, §4, §5; T-meter "attestations cannot be replayed for anything else". |
| **V-2 One claim** | One uniqueness key, at most one record. | ✅ T-ledger; T-gate "one claim"; T-security §6. |
| **V-3 Binding** | A record can be acted on only for the subject it names, and only once per application. | ✅ T-gate "caller errors", check 5; T-security §1, §2, §7, §8; T-trade "settling twice". |
| **V-4 Permanence** | Every PASS, FAIL and revocation is a public, permanent fact. | ✅ PASS: stored record and `ClaimPassed`. FAIL: `ClaimFailed` event only. Revocation: stored status and `RecordRevoked`. T-gate. A call that reverts (caller error, paused gate) leaves nothing. |
| **V-5 Neutrality** | The verdict is the same whoever submits the claim, and whenever, within the signed validity window. | ✅ T-gate "neutrality", "the order of attestations does not matter"; T-trade "anyone may submit"; T-security §3. Check 1b and the pause make the verdict depend on chain state set by the network admin, not on the submitter. |

---

## 3. Chain-level properties

Not changed by the contract work. The statuses are those of the 30 Nov review of the devnet. Decided 1 Dec 2026: the public testnet settles on Sepolia, with an up-to-date OP Stack and properly configured fault proofs. That testnet does not exist yet; `EDMA_L2_Testnet_Migration_Plan.md` is the plan for it. The rows below describe the local devnet.

| # | Requirement | Source | Today |
|---|---|---|---|
| C-1 | Transaction data is posted to Ethereum L1 (data availability). | HIW §8.1 | ✅ on devnet, to a local L1 (chain 900) |
| C-2 | State roots are proposed to L1; withdrawals finalise after a 7-day challenge window. | HIW §8.1, RM §2.2 | ⚠️ Roots are proposed, but with a devnet-only game type, no challenger, and delays of seconds. This underpins the export of §2.4: until it is real, a mirrored record is only as good as the devnet's proposer. |
| C-3 | ETH and EDM move L1↔L2 through the canonical OP Standard Bridge. | HIW §3.6, PLAN | ❌ EDM is not bridged on devnet. `BurnReserve` is written for a bridged EDM and has been tested with mock tokens only (§9). |
| C-4 | EDSD can be bridged to Ethereum. | DECIDED | ❌ `EDSD` has no bridge-specific code and no bridge path has been exercised. The migration plan (§2.5) describes the standard-bridge path for an L2-native token; whether it works with EDSD's lock rule and pause has not been tested. |
| C-5 | End users should not need ETH (paymaster). | PLAN W5 | ❌ Not started. |
| C-6 | Privileged roles (sequencer, batcher, proposer, upgrade owner) are held by controlled keys. | implied | ❌ All are public test keys. Acceptable only on a local devnet. The contract admin roles are in the same position on the devnet (§10). |
| C-7 | Chain ids: 741 for the local devnet only; 7410 for the public testnet; 7411 for mainnet. | DECIDED (§14) | ⚠️ The devnet runs on 741. No contract hard-codes an id. `hardhat.config.js` has no network entry for 7410 or 7411, and the id has not been registered in `ethereum-lists/chains` (migration plan, stream J). |

---

## 4. Actors

| Actor | What they do | On-chain identity today |
|---|---|---|
| **Attestor** | Independent party (title agent, customs broker, forwarder/terminal, QA lab, meter operator, verifier, registry) that signs that an event happened. [HIW §3.1] | A key admitted per application in `PoVRegistry`, with an organisation id and roles. |
| **Submitter** | Sends the transaction that carries the claim. Anyone. (P-2) | Not restricted in `TradeSettlement.settle`, `EnergyApplication.submitMeterWindow`, `submitCarbonClaim`, `bindSerial`. |
| **Application owner** | Defines an application's schemas, admits its attestors, names its consumers, can revoke its records. | `PoVRegistry.applicationOwner(appId)` (two-step transfer). |
| **Application (consumer)** | A contract that acts on verdicts. | An address allowed by `PoVRegistry.setConsumer`. EDMA's: `TradeSettlement`, `EnergyApplication`. |
| **Network admin** | Registers applications (unless registration is open), registers shared fact types and allows applications for them, suspends attestors network-wide, can deactivate an application, can revoke any record, sets the guardian, pauses and unpauses the gate. | `PoVRegistry.networkAdmin` (two-step transfer). |
| **Guardian** | Pauses the gate. Nothing else. | `PoVRegistry.guardian`. |
| **Pauser** | Pauses one contract; cannot unpause it. | `PAUSER_ROLE` on `EDSD`, `TradeSettlement`, `EnergyApplication`, `BurnReserve` (a separate role on each). |
| **Trade operator (EDMA)** | Creates orders, records funding (which mints locked EDSD), freezes and cancels. | `OPERATOR_ROLE` on `TradeSettlement`. |
| **Energy operator (EDMA)** | Registers devices, switches them on and off, sets their maximum power. | `OPERATOR_ROLE` on `EnergyApplication`. |
| **Buyback operator (EDMA)** | Takes EDSD out of the burn reserve, buys EDM off-chain, returns with EDM to burn. | `OPERATOR_ROLE` on `BurnReserve`. |
| **Redeemer (EDMA)** | Settles or rejects EDSD redemption requests. | `REDEEMER_ROLE` on `EDSD`. |
| **Admin** | One default admin per contract: grants and revokes that contract's roles, unpauses it, and sets its parameters (§10). | `DEFAULT_ADMIN_ROLE` on `EDSD`, `TradeSettlement`, `EnergyApplication`, `BurnReserve`; `FeeRouter.admin`. |
| **Buyer** | Funds an order off-chain. | None. The buyer does not appear on-chain. |
| **Supplier** | Receives each tranche when its milestone passes. | One address per order (`Order.supplier`). |
| **EDSD holder** | Anyone holding free EDSD; a holder can request redemption. [DECIDED] | Any address. |
| **Energy producer** | Receives the ETT of its devices; converts 100 ETT into a CLE certificate. | The `producer` address a device was registered to (fixed for the device). |
| **Certificate holder** | Holds, transfers and retires certificates. | Owner of the ERC-721 token in `EnergyCertificate`. |
| **Exporter caller, relayer** | Calls `PoVExporter` on L2; proves and finalises the message on L1. Anyone. | No role. No relayer script exists in this repository. |
| **Governance** | "Will transition to DAO". [CODE] | Nothing on-chain. The old `ParameterStore` is in `legacy`; no contract ever read it. |

---

## 5. Assets

| Asset | What it is meant to be | Today |
|---|---|---|
| **ETH** | Gas. | ✅ |
| **EDM** | The protocol token. Fixed 500M supply on Ethereum L1 (`0xf6fb…5029`), bridged to L2. Burned from protocol fees toward a 100M floor. [RM §4.5] | ❌ Not present on L2. `BurnReserve` refers to an EDM token address given at deployment; the tests use mock tokens (`src/economics/test/`). |
| **EDSD** | "EDMA Settlement Dollar": a dollar token minted 1:1 against funds received, held **locked in the supplier's wallet** until a milestone passes PoV, then **freely transferable, bridgeable to Ethereum, and redeemable by any verified holder**. [DECIDED] See §7.2. | ⚠️ `EDSD` is an ERC-20 (6 decimals) with locked balances, release, free transfer, redemption and a pause, all tested (T-edsd, T-security §10). Missing: the bridge (C-4). Holder verification is done off-chain by decision (D-22); the on-chain hook stays unset. |
| **EMT** | Proof that a specific milestone passed PoV and funds were authorised to move. Decided (D-8): there is no separate token; "EMT" is the name of the milestone's PoV record together with its receipt. Named *Escrow Movement Ticket* in [HIW]/[RM] and *Event/Milestone Token* in the old code. | ✅ as the PoV record. There is no EMT contract or token. The record id is kept on the milestone (`Milestone.recordId`) and returned in the receipt (`Receipt.recordId`); T-trade. |
| **ETT** | Energy Tracking Token. 1 ETT = 10 kWh of verified renewable generation. Non-transferable; consumed when bundled. [HIW §3.4] Decided (D-12): a non-transferable record minted only through a PoV energy application. | ✅ `EnergyLedger`: balances of non-transferable units, not an ERC token (no transfer, approval or allowance). Minted and consumed only by `EnergyApplication`. T-eledger; T-meter; T-einv. |
| **Certificate** | Two families (decided, D-13): CLE, clean energy, one per MWh (100 ETT consumed); GRO, carbon, one per tCO2, on its own attestation. A certificate may carry a programme type (REC, SREC, GO, VCU) and an external registry serial that is unique network-wide. Tradable until retired. | ⚠️ `EnergyCertificate`: an ERC-721 ("EDMA Energy Certificate", `EDMA-CERT`) with both families, serial uniqueness across families and permanent retirement (T-ecert, T-cert). Two differences from D-13: a GRO is one certificate per registry serial carrying N whole tonnes, not one per tonne; and a CLE's programme type is declared by the producer and checked by nobody (§8, §15.3). |

---

## 6. EDMA's applications on PoV

EDMA runs two applications of its own on the PoV core. They are the first users of it, not part of it. [HIW §2]

- **Stream A — trade settlement (§7).** Escrowed money for a purchase order is released milestone by milestone as attestors prove each milestone happened. Built: `TradeSettlement`.
- **Stream B — energy and carbon (§8).** Verified generation becomes energy tokens, which bundle into certificates that are traded and retired. Built: `EnergyApplication`, `EnergyLedger`, `EnergyCertificate`. There is no marketplace contract.

They can meet on one deal: a certificate attached to a trade milestone's receipt. [HIW §2.3] Not built (B-7).

---

## 7. Stream A — trade settlement

Worked example from [HIW §4]: a $100,000 order with four milestones — ON_BOARD 20%, CUSTOMS 20%, ARRIVAL_QA 30%, DELIVERY 30%. Each milestone is one PoV subject.

`TradeSettlement` is a registered consumer of one PoV application. Its gate, registry, EDSD token, fee router and application id are fixed at deployment (immutable). It holds no EDSD: the money sits in the supplier's wallet as locked EDSD and `TradeSettlement` holds the `CONTROLLER_ROLE` that can mint, release or reclaim locks.

Constructor: `TradeSettlement(gate, edsd, feeRouter, appId, admin, adminDelay, treasury, burnReserve)`.

**Roles.**

| Role | Can |
|---|---|
| `OPERATOR_ROLE` | `createOrder`, `fundOrder`, `setFrozen`, `cancelMilestone`, `cancelOrder` |
| `PAUSER_ROLE` | `pause` |
| `DEFAULT_ADMIN_ROLE` | `unpause`, `setTreasury`, `setBurnReserve`, grant and revoke the two roles above |
| nobody | `settle` is open to any caller |

The constructor grants only the admin role. No role can release a tranche; that needs a PASS (T-trade "no operator or admin function releases EDSD: the only way from locked to free is settle").

**Admin model** [DECIDED, D-17], the same on `EDSD`, `TradeSettlement`, `EnergyApplication` and `BurnReserve` (OpenZeppelin `AccessControlDefaultAdminRules`):

- There is exactly one default admin. `DEFAULT_ADMIN_ROLE` cannot be granted with `grantRole`, so there is never a second one.
- It changes hands in two steps with a delay: the admin calls `beginDefaultAdminTransfer`; after `defaultAdminDelay` seconds the new admin calls `acceptDefaultAdminTransfer`. The admin can cancel in between.
- The delay is the `adminDelay` constructor argument. Zero is accepted; the transfer is then still two-step but immediate.
- Whether the admin is a multisig is a matter of which address is given at deployment. The contracts cannot tell.

(T-edsd and T-trade "default admin: one account, two-step and delayed (D-17)"; T-meter "the admin role is handed over in two steps, after the delay given at deployment"; T-burn "the admin role moves in two steps, after the delay, and cannot be granted directly".)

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
| A-1 | An order has a total value (in EDSD), a corridor, a supplier, and a schedule of milestones, each with a weight. | HIW §3.1 | ✅ `TradeSettlement.createOrder(orderId, supplier, corridorId, totalValue, milestones)`; 1 to 32 milestones (`MAX_MILESTONES`), each with id, weight in basis points and schema. The total must be above zero and at most `type(uint160).max` (about 1.4 × 10^42 EDSD); more reverts `TotalValueTooLarge`. The bound exists so that a milestone's treasury share fits beside its status in one storage slot. T-trade "createOrder", "rejects a total above 2^160 - 1; accepts exactly that". |
| A-2 | Milestone weights of one order sum to 100%. | implied by HIW §4 | ✅ Reverts `WeightsNotHundredPercent` unless the weights sum to exactly 10000; a zero weight reverts. T-trade. |
| A-3 | Once an order is funded, its schedule cannot be changed silently. | DECIDED (D-14: created and funded only by the EDMA operator; schedule fixed at creation) | ✅ Stricter than first proposed: the schedule, supplier, total and schemas are fixed at `createOrder` and no function changes them, funded or not. The operator can still freeze or cancel a milestone; both emit events. T-trade "rejects an order id already used, in any state". |
| A-4 | Each milestone type has a schema (§2.1). | HIW §3.1 | ✅ `PoVRegistry.setSchema`; `createOrder` reverts `SchemaNotActive` for a schema that is unknown, deactivated or belongs to another application. T-trade. |
| A-5 | Which schema applies to a milestone is fixed by the order, not chosen at claim time. | PROPOSED | ✅ `Milestone.schemaId` is stored at creation; `settle` takes no schema argument and builds the claim itself. T-security §1. If the application owner deactivates the schema after the order was created, or the network admin withdraws the application's allowance for the fact type, the milestone cannot settle until that is undone (deactivation cannot be undone; T-trade "schema deactivated after the order was created"); see O-4. |

**Tranche rounding rule.** Amounts are fixed at `createOrder`: `amount_i = totalValue × weight_i / 10000`, rounded down, for every milestone except the last; the last takes `totalValue` minus the sum of the others. The amounts therefore sum to `totalValue` exactly. An order so small that a tranche would be zero is rejected (`ZeroTranche`). (T-trade "tranche rounding".)

### 7.2 EDSD: funding, lock, release, redemption

Decided 30 Nov [DECIDED]; replaces "EDSD never leaves the rail" and "circulating EDSD always equals active escrow" from [HIW].

`EDSD(admin, adminDelay)` is an ERC-20 named "EDMA Settlement Dollar", symbol `EDSD`, 6 decimals. A locked balance is real tokens in the holder's wallet: `balanceOf` includes it, and `lockedOf(holder)` says how much of it cannot move. One rule, applied to every debit (transfer, `transferFrom`, burn, redemption escrow), keeps the balance at or above the locked amount; otherwise the call reverts `InsufficientFreeBalance`. The only way to create EDSD is `mintLocked`. The only ways to destroy it are `reclaim` and `settleRedemption`.

**Roles.**

| Role | Can |
|---|---|
| `CONTROLLER_ROLE` (held by `TradeSettlement`) | `mintLocked`, `release`, `reclaim` |
| `REDEEMER_ROLE` | `settleRedemption`, `rejectRedemption` |
| `PAUSER_ROLE` | `pause` |
| `DEFAULT_ADMIN_ROLE` | `unpause`, `setHolderVerifier`, grant and revoke the three roles above |

The admin model is the one described at the top of §7.

**Pause.** While EDSD is paused:

| Reverts (`EnforcedPause`) | Still works |
|---|---|
| `transfer`, `transferFrom`, `mintLocked`, `release`, `requestRedemption`, `settleRedemption` | `reclaim` (burns a locked balance, so an order can be unwound); `rejectRedemption` (returns escrowed tokens to the holder who sent them); approvals, role administration, all views |

The two exceptions move tokens through a private function that skips the pause check but keeps the lock rule; nothing else calls it. What they return or unlock still cannot move while the pause lasts. (T-edsd "emergency pause (D-17)": "blocked while paused, working again after unpause", "still available while paused".) Because every transfer stops, a paused EDSD also stops `BurnReserve.openBuyback`, `cancelBuyback` and `sweepAfterCap`, which move EDSD; so "cancelling is never paused" in §9.2 refers to the reserve's own pause only. This follows from the code; no test of the two contracts paused together was found.

| # | Requirement | Today |
|---|---|---|
| E-1 | **Mint.** Only an EDMA operator role may mint, after the buyer's funds are received, for a specific order, recording a payment reference on-chain. | ✅ `TradeSettlement.fundOrder(orderId, paymentRef)` (operator only) calls `EDSD.mintLocked` once per milestone; the reference is non-zero and is stored on the order and emitted in `LockedMint` and `OrderFunded`. That the funds were in fact received is the operator's statement; nothing on-chain proves it. T-trade "fundOrder"; T-edsd "mintLocked". |
| E-2 | **Where it sits.** Minted EDSD appears in the **supplier's wallet** from the start, as a locked balance split per milestone. The supplier can see the money exists. | ✅ One lock per milestone, lock id = `subjectOf(orderId, milestoneId)`; `balanceOf` and `lockedOf` of the supplier both rise. T-edsd "mintLocked"; T-trade "mints every tranche as locked EDSD in the supplier's wallet". |
| E-3 | **Locked means immovable.** A locked balance cannot be transferred, bridged or redeemed. | ✅ T-edsd "locked tokens cannot move (E-3)"; T-security §10. No bridge exists; any bridge that moves tokens by transfer would meet the same rule. |
| E-4 | **Release.** When the milestone's claim passes PoV, its tranche unlocks in the supplier's wallet, minus the protocol fee. | ✅ `EDSD.release(lockId, feeRecipients, feeAmounts)`, called only from `TradeSettlement.settle` after a PASS. T-edsd "release (E-4, E-5)"; T-trade "settle: happy path". |
| E-5 | **Fee.** The fee is taken from the tranche in EDSD at release and sent to the treasury (§9). In the example: 20,000 tranche, 100 fee, 19,900 to the supplier. [HIW §4.2] | ✅ The fee is moved in EDSD inside `release`: half to the treasury address, half to the burn-reserve address (F-5, F-6). T-edsd "release (E-4, E-5)"; T-trade "fees go to the treasury and burn reserve set at the time of settlement". |
| E-6 | **Free after release.** Unlocked EDSD is an ordinary token: transferable to any address on EDMA L2 and bridgeable to Ethereum. Holding and transferring are unrestricted (D-22). | ⚠️ Transferable: ✅ while the token is not paused (T-trade "the supplier can transfer released EDSD to any address, and only the released part"), except to the token contract itself (E-10). Bridgeable: ❌ (C-4). |
| E-7 | **Redemption.** Any verified holder can redeem unlocked EDSD 1:1 with EDMA; redeemed EDSD is burned. The holder is verified off-chain by EDMA at redemption; the on-chain verifier hook stays unset (D-22). | ✅ The flow is built and tested (below): EDMA's redeemer settles a request, which burns the EDSD, or rejects it, which returns it. The verification and the 1:1 payout happen off-chain and are not visible on-chain. The hook exists and is tested with a mock (T-edsd "holder verifier (D-22 hook)"); the admin could set it at any time. |
| E-8 | **Must-Fund (I-3).** A milestone can settle only if its full tranche is present as locked EDSD in the supplier's wallet. | ✅ `settle` proceeds only for a FUNDED order, and `EDSD.release` reverts unless that milestone's lock is LOCKED. T-trade; T-security §11. |
| E-9 | The whole order is funded before shipping begins. | ✅ `fundOrder` mints every milestone in one transaction; there is no partially funded state. `settle` on a CREATED order is rejected with FAIL_PENDING_FUNDS. T-security §11. Decided (D-9): full funding only, in one step; no partial funding or top-up in this version. |
| E-10 | **No EDSD into the token contract.** EDSD cannot be sent or minted to the EDSD contract's own address, where it would be stuck. The one exception is the escrow made by `requestRedemption`. The token contract cannot hold a lock or be a fee recipient. | ✅ Reverts `InvalidRecipient`; `mintLocked` and `release` reject the token contract as holder and as fee recipient; `TradeSettlement` rejects it as treasury or burn reserve. T-edsd "EDSD sent directly to the token contract"; T-trade "admin". [BUILT, hardening, 1 Dec] |
| E-11 | **Emergency pause and admin model on EDSD and on settlement.** | ✅ As described above. [DECIDED, D-17] T-edsd and T-trade "default admin: one account, two-step and delayed (D-17)", "emergency pause (D-17)". That the admin is a multisig is not something the code establishes (G-3). |

**Redemption as built** (T-edsd "redemption (E-7)", "holder verifier (D-22 hook)"):

1. *Request.* A holder calls `requestRedemption(amount, payoutRef)`. If a holder verifier is set, the caller must pass `isVerified`, else `HolderNotVerified`. The amount moves from the holder into the EDSD contract (escrow); only free balance can be escrowed. The request gets a numeric id, starting at 1, and state PENDING. Not possible while paused.
2. *Settle.* After paying out off-chain, the redeemer calls `settleRedemption(id)`: the escrowed EDSD is burned and `totalRedeemed` rises. Not possible while paused.
3. *Reject.* If the payout cannot be made, the redeemer calls `rejectRedemption(id, reason)`: the escrowed EDSD returns to the holder as free balance. Possible while paused.

A request has no deadline and the holder cannot withdraw it; it stays PENDING until the redeemer acts. The verifier gates redemption requests only; transfers are never restricted by it.

**Reclaim** [DECIDED, D-21: the operator can reclaim locked EDSD at any time while the milestone is unsettled]. A lock that is still LOCKED can be burned by the controller with `EDSD.reclaim(lockId, refundRef)`. `TradeSettlement` calls it from `cancelMilestone` and `cancelOrder`, both operator-only, with a non-zero refund reference, and both available under every pause. The refund itself is made off-chain. A released lock cannot be reclaimed (T-trade "the operator cannot take back EDSD that was already released").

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
| The fee quote is inconsistent, or EDSD refuses (for example because it is paused) or misreports the release | `InvalidFeeQuote`, `ReleaseMismatch`, or the EDSD error |

Because the call is atomic, a revert after the gate passed also undoes the gate's record and the claimed fact (T-trade "if EDSD refuses the release, the whole settlement reverts: no record, no claimed fact, no state"). `InvalidFeeQuote`, `ReleaseMismatch` and `GatePassWithoutRecord` are defensive checks against a fee router, token or gate that misbehaves; with the real contracts they cannot trigger, and no test of them was found.

**2. Recorded rejection (no revert; `settled = false`; `SettlementRejected(orderId, milestoneId, outcome, reason)` is emitted; the milestone stays PENDING and can be settled later with good evidence):**

| Condition | Outcome | Reason |
|---|---|---|
| The order is not FUNDED | FAIL_PENDING_FUNDS | `E_ORDER_NOT_FUNDED` |
| The milestone is frozen | FAIL_REVOKED | `E_MILESTONE_FROZEN` |
| The gate does not return PASS | the gate's outcome | the gate's reason (§2.2.2) |

The first two are decided before the gate is called, in that order, so the evidence is not consumed. (T-trade "settle: rejections that do not revert".)

**3. Settlement (`settled = true`), in this order within one transaction:** the gate returns PASS and writes the record; the fee is quoted from `FeeRouter` with the tranche, the order total and the fees the order has already paid; the milestone becomes SETTLED and keeps the record id, the receipt id, the fee, the treasury share and the time; if no milestone is left PENDING the order becomes COMPLETED; EDSD releases the lock, sending the two fee shares to the treasury and the burn reserve; `MilestoneSettled` is emitted. `settle` is guarded against reentrancy and writes its own state before asking EDSD to move anything (T-trade "settle: reentrancy").

**Gas.** T-gas fails the build if a settlement with one attestation costs 675,000 gas or more, or with two attestations 760,000 or more. The figures recorded in that file for the current code are about 570,000 to 587,000 and 644,000 to 660,000.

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

Built on 1 Dec 2026 as the second application on PoV; decisions D-12 and D-13. Three contracts, none upgradeable:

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

**Roles on `EnergyApplication`.** `OPERATOR_ROLE`: `registerDevice`, `setDeviceActive`, `setDeviceMaxPower`. `PAUSER_ROLE`: `pause`. `DEFAULT_ADMIN_ROLE` (admin model of §7): `unpause`, `setMeterSchema`, `setCarbonSchema`, `setSerialBindSchema`, role administration. No role can mint (T-meter "no role lets anyone mint ETT without a verified window").

**Schemas.** The admin chooses which schema of the energy application is in force for each of the three claim types. A schema is accepted only if it is active, is a global fact, and has the fixed fact type and purpose below, so a change of schema can never open a second key space for the same window or serial (T-meter "schemas", "moving to a new schema version keeps every minted window unmintable"). The required roles, the number of attestations and the freshness window belong to the schema and are set by the PoV application owner; the contracts do not fix them. Because the schemas are global, the network admin must have registered both fact types and allowed the energy application for them (P-20).

| Claim | Fact type | Purpose | Subject (what attestors sign) | Fact hash |
|---|---|---|---|---|
| Meter window | `keccak256("METER_WINDOW")` | `keccak256("ETT_MINT")` | `keccak256(abi.encode("METER_WINDOW", deviceId, windowStart, windowEnd, kWh))` | `keccak256(abi.encode(deviceId, windowStart, windowEnd))` |
| Carbon claim | `keccak256("REGISTRY_SERIAL")` | `keccak256("GRO_ISSUE")` | `keccak256(abi.encode("CARBON", projectId, vintage, registryId, keccak256(bytes(serial)), tCO2Amount, beneficiary, programmeType))` | `keccak256(abi.encode(registryId, keccak256(bytes(serial))))` |
| Serial binding | `keccak256("REGISTRY_SERIAL")` | `keccak256("CLE_BIND")` | `keccak256(abi.encode("CLE_BIND", tokenId, registryId, keccak256(bytes(serial))))` | same as the carbon claim's |

The contract builds each claim itself. A submitter supplies the data of the event, the evidence hash and the attestations, never the application, the subject, the schema or the fact hash.

### 8.1 Devices

`registerDevice(deviceId, producer, metadataHash, maxPowerWatts)` (operator) binds a device to the producer that will receive its ETT. The producer can never be changed: a device that changes hands is deactivated and registered again under a new id. `maxPowerWatts` is the most the device can deliver; 0 means no bound. `setDeviceActive` switches minting off and on without touching history; `setDeviceMaxPower` changes the bound for windows submitted afterwards.

### 8.2 Meter windows and ETT

`submitMeterWindow(deviceId, windowStart, windowEnd, kWh, prevEntryId, povHash, attestations)` returns `(minted, outcome, entryId)`. Anyone may call it; the units always go to the device's registered producer.

It reverts, before the gate is asked, when: the contract is paused; the device is unknown or inactive; `windowEnd ≤ windowStart`; the window is longer than 31 days (`MAX_WINDOW_SECONDS`); the window ends in the future; `kWh` is zero or not a multiple of 10; the device has a maximum power and `kWh × 3,600,000 > maxPowerWatts × windowSeconds`; no meter schema is configured; the hint is wrong; or the window overlaps a minted window of the same device.

- **Exactly 1 ETT per 10 kWh.** A reading that is not a multiple of 10 is refused; nothing is rounded and nothing is carried over. The meter operator must attest readings in whole tens.
- **The reading is signed but is not part of the fact.** `kWh` is in the subject, so the attestors sign it; it is not in the fact hash, so a window that has been minted cannot be claimed again with another reading (T-meter "the same window with a DIFFERENT, genuinely attested reading is FAIL_DUPLICATE").
- **Windows of a device never overlap, in any order of submission.** A window `[start, end)` is accepted when no minted window of the same device shares a second with it; touching boundaries and gaps are allowed; an earlier window can be minted after a later one. The uniqueness key alone would stop only the identical window. The minted windows of a device are kept in a list ordered by start; the submitter passes `prevEntryId`, the entry with the greatest start at or before the new start (0 if none), which `findWindowHint` computes off-chain. A wrong or stale hint reverts and the submission is sent again. (T-meter "overlapping and out-of-order windows", "the hint".)
- **The identical window** goes to the gate, which answers FAIL_DUPLICATE: a recorded verdict, not a revert.
- **Plausibility.** The power bound limits what a compromised meter operator can attest for a device (T-meter "plausibility: a device's maximum power bounds its readings").

If the gate does not return PASS, the call returns `minted = false` and emits `MeterWindowRejected`; nothing changes in the application, the ledger or the certificate contract. On PASS the window is inserted in the device's list and `EnergyLedger.mint` records an entry (device, producer, window, kWh, PoV record id) and credits `kWh / 10` units.

ETT units cannot be transferred: the ledger has no transfer, approval or allowance function. A balance rises only through `mint` and falls only through `consume`, both callable only by the energy application.

### 8.3 Certificates

**CLE.** `mintCLE(count, programmeType)` consumes exactly `100 × count` ETT from the caller's own balance and mints `count` certificates to the caller (1 to 50 per call, `MAX_CLE_PER_CALL`). Each CLE has `quantity = 100` and names the ledger consumption it came from. It involves no PoV claim: the proof is in the ETT. A CLE is minted without a registry serial. **The programme type of a CLE is declared by the producer and checked by nobody; it is a label.** (T-cert "CLE: 100 ETT (1 MWh) per certificate".)

**Serial binding.** `bindSerial(tokenId, registryId, serial, povHash, attestations)` attaches an external registry serial to an existing CLE, once, and only after a PASS for exactly that token and serial. Anyone may submit. It reverts when the token does not exist, is not a CLE, already has a serial or is retired, when the serial is empty or longer than 128 bytes, when the (registry, serial) pair already belongs to a certificate of either family, or when no binding schema is configured. Binding does not change or confirm the programme type: the binding claim does not contain it. (T-cert "CLE: binding a registry serial is a PoV-verified action".)

**GRO.** `submitCarbonClaim(beneficiary, tCO2Amount, programmeType, registryId, serial, projectId, vintage, povHash, attestations)` mints one GRO certificate carrying `tCO2Amount` whole tonnes to the beneficiary after a PASS. The programme type, the amount and the beneficiary are in the subject, so the attestors sign them and a submitter cannot change them (T-cert "the programme type is attested: a changed programmeType fails FAIL_SIG, also for a front-runner"). Decision D-13 says "GRO, 1 per tCO2"; the code issues one certificate per registry serial with a quantity (§15.3).

**Serial uniqueness.** A (registry, serial) pair belongs to at most one certificate, of either family, for ever; retirement does not free it. The rule is enforced by `EnergyCertificate`'s own mapping, not by the gate: GRO issuance and CLE binding have different purposes, so the gate's uniqueness keys differ and the gate alone would let one serial back one of each (T-cert "a registry serial is unique across families (EnergyCertificate is the single source of truth)"). Serials are compared byte for byte; callers must normalise case and whitespace before submitting. "Unique network-wide" (D-13) therefore holds inside this certificate contract, and per purpose in the gate for any other application allowed for the `REGISTRY_SERIAL` fact type.

**Trading and retirement.** A certificate transfers like any ERC-721. `retire(tokenId, retirementRef)` can be called by the owner or an approved address; it is permanent, and a retired certificate cannot be transferred, approved or retired again. It is never burned. (T-ecert "trading before retirement", "retire".)

**Pause.** While `EnergyApplication` is paused, `submitMeterWindow`, `mintCLE`, `bindSerial` and `submitCarbonClaim` revert. Certificates still transfer and retire, and the admin and operator can still configure. (T-meter "emergency stop".)

**Revocation.** Revoking the PoV record of a meter window, a GRO or a binding changes nothing in the ledger or the certificate contract (§2.2.5): the ETT, the certificate and the serial stay. There is no on-chain clawback here either.

### 8.4 Requirements

| # | Requirement | Source | Today |
|---|---|---|---|
| B-1 | A device (inverter, meter) is registered and bound to a producer. | RM §4.1 | ✅ `EnergyApplication.registerDevice`, `setDeviceActive`, `setDeviceMaxPower`. T-meter "devices". |
| B-2 | For each meter window that passes PoV, 1 ETT is minted per 10 kWh. The uniqueness key is device + window. | HIW §3.4, §5; DECIDED (D-12) | ✅ `submitMeterWindow`; fact hash = device + window under a global schema. T-meter "meter window: happy path", "the same window cannot be minted twice", "overlapping and out-of-order windows"; T-eledger "mint". |
| B-3 | ETTs are non-transferable. | CODE; DECIDED (D-12) | ✅ `EnergyLedger` has no transfer or approval function. T-eledger "ETT cannot be transferred". [HIW §3.4] calls ETT an ERC-1155; decided (D-12): it is a non-transferable record. |
| B-4 | 100 ETT (1 MWh) are consumed to mint one certificate; consumed ETTs can never be used again. | HIW §3.4; DECIDED (D-13, for the CLE family) | ✅ `mintCLE` → `EnergyLedger.consume`; `ettConsumedForCLE` is always 100 × the number of CLE certificates. T-cert "CLE: 100 ETT (1 MWh) per certificate"; T-einv (200 random operations per seed keep the conservation invariants). |
| B-5 | A certificate records type, external registry and serial, corridor, evidence hash and source ETTs. The uniqueness key is registry + serial. | HIW §3.4; DECIDED (D-13: the serial is unique network-wide) | ⚠️ Recorded: family, quantity, programme type, registry and serial, the PoV record of the issue (GRO) or of the binding (CLE), the source consumption in the ledger (CLE), first owner, retirement data. Not recorded: a corridor; an evidence hash on the certificate (a GRO's is in `EnergyApplication.getCarbonIssue`, a binding's in its PoV record); individual source ETT entries (units are fungible, so a CLE names a consumption, not windows). Serial uniqueness: ✅ across both families, T-cert, T-ecert "a retired certificate keeps its registry serial occupied". |
| B-6 | Certificates trade on the marketplace: 2% seller + 2% buyer, seller's fee payable in EDM with a $0.50/EDM floor; 50% of fees burned. | HIW §3.6, §5 | ❌ No marketplace contract. Certificates transfer as plain ERC-721 with no fee. |
| B-7 | A certificate can be attached to a trade milestone's receipt. | HIW §2.3 | ❌ |
| B-8 | Retirement is permanent; a retired certificate cannot be transferred. | HIW §3.4 | ✅ `EnergyCertificate.retire`. T-ecert "retire". |
| B-9 | Revenue split for clean-energy credits: 70% producer, 30% platform. | RM §4.2 | ❌ |
| B-10 | GRO: carbon certificates, one per tCO2, each on its own attestation. | DECIDED (D-13) | ⚠️ Issued only after a PASS (T-cert "GRO: one certificate per attested registry serial"), but as one certificate per registry serial carrying N whole tonnes, not one per tonne (§15.3). |
| B-11 | A CLE gets an external registry serial only through a PoV-verified binding, once. | BUILT | ✅ `EnergyApplication.bindSerial` → `EnergyCertificate.bindSerial`. T-cert "CLE: binding a registry serial is a PoV-verified action". |
| B-12 | A certificate's programme type (REC, SREC, GO, VCU) can be relied on. | DECIDED (D-13: "may carry a programme type") | ⚠️ GRO: attested (T-cert). CLE: self-declared by the producer and unchecked; do not rely on it (§16). |
| B-13 | A device cannot mint more energy than its maximum power sustained over the window; a window is at most 31 days and has ended. | BUILT | ✅ T-meter "plausibility: a device's maximum power bounds its readings", "meter window: caller errors revert". A device registered with `maxPowerWatts = 0` has no bound. |
| B-14 | Emergency stop and admin model on the energy application. | BUILT (same model as D-17) | ✅ T-meter "emergency stop", "the admin role is handed over in two steps, after the delay given at deployment". |

---

## 9. Fees and the EDM burn

### 9.1 FeeRouter

`FeeRouter(admin)` calculates; it holds no funds and keeps no per-order state. `TradeSettlement` passes it the tranche, the order total and the fees the order has paid so far (`Order.feesCharged`), and moves the result in EDSD through `EDSD.release`.

`FeeRouter.quote(corridorId, feeCode, baseAmount, orderTotal, feesChargedSoFar)` computes, in this order:

1. `fee = baseAmount × rateBps / 10000`, rounded down. The rate is the corridor override if one is set, else the global rate for the fee code. Milestone release (`FEE_MILESTONE`) is 50 bps.
2. Per-tranche cap by tranche size: at most $5,000 for a tranche up to $1M, $25,000 up to $5M, $50,000 above.
3. Cumulative cap: the order never pays more than `orderTotal × cumulativeCapBps / 10000` in total (150 bps for milestone fees). A cap of 0 means no cumulative cap.
4. `burnShare = fee / 2` rounded down; `treasuryShare = fee − burnShare`. An odd fee gives the extra unit to the treasury. The ratio is the constant `BURN_RATIO_BPS = 5000`.

Rates are set by `FeeRouter.admin` (two-step transfer, no delay) with `setGlobalFee`, `setCorridorOverride` and `clearCorridorOverride`. No rate can exceed `MAX_RATE_BPS = 1000` (10%). The decided values (0.50%, 1.50%) are the defaults written by the constructor, not constants: the fee admin can change the rate up to 10% and can set the cumulative cap to any value, including 0 (none), at once and without a timelock. `FeeRouter` has no pause.

### 9.2 BurnReserve: buyback and burn

Decided 1 Dec 2026 (D-7): the burn reserve accumulates EDSD from fees; periodically EDMA buys EDM on the market with it, brings the EDM to L2 and burns it through a contract that records how much EDSD the burn covered; the price is the real purchase price; burning stops after 400M EDM. **Built as `BurnReserve` and tested with mock EDM tokens. There is no bridged EDM on the devnet. Whether the `burnReserve` address of a given deployment is this contract depends on that deployment (§12.1).**

`BurnReserve(edsd, edm, admin, adminDelay, maxBuybackAmount, buybackWindow)`. It deploys its own `EdmSink`, a contract with no state-changing function.

**How it works.**

1. *Receiving.* The reserve is the address set as `burnReserve` on `TradeSettlement`; the burn share of each fee arrives as a plain EDSD transfer. Anything sent to it counts as received.
2. *Opening a buyback.* The operator calls `openBuyback(edsdAmount, to, ref)`: the EDSD leaves for the off-ramp wallet `to`, and an OPEN buyback is recorded with a deadline `dueAt = now + buybackWindow`.
3. *Closing.* After buying EDM off-chain and bringing it to L2, the operator calls `closeBuyback(id, edmAmount, purchaseRef)`: the contract pulls the EDM from the caller and destroys it, marks the buyback CLOSED, and records the implied price `edsdAmount × 10^30 / edmAmount` (EDSD per 1 EDM, 18 decimals).
4. *Cancelling.* If the purchase does not happen, `cancelBuyback(id, reason)` pulls the whole EDSD amount back from the caller and marks the buyback CANCELLED. There is no partial cancel.

**How EDM is destroyed.** The contract first calls the token's own `burn(uint256)`, and counts a real burn only if its own balance and the token's total supply both fell by exactly the amount. A standard bridged token (OP Stack `OptimismMintableERC20`) does not let a holder burn, so for such a token the EDM is moved to the sink instead, where nothing can ever move it. `totalEdmBurned` counts both; `totalEdmSunk` and `totalEdmDestroyedInSupply` say which. With a standard bridged EDM the L2 total supply therefore does not fall. Decision D-7(c) says "destroyed on L2" (§15.3). (T-burn "closeBuyback (bridged EDM → sink)", "closeBuyback (burnable EDM → real burn)", "closeBuyback does not trust the token's burn", "the sink".)

**The cap.** `BURN_CAP` = 400,000,000 EDM (500M supply minus the 100M floor). `totalEdmBurned` never exceeds it. The close that reaches it burns only what still fits and pulls only that. Afterwards nothing can be opened or closed; buybacks still open can only be cancelled; and the admin can move the reserve's remaining EDSD to a treasury address with `sweepAfterCap`. The counter counts EDM destroyed through this contract only. (T-burn "the supply floor (BURN_CAP)".)

**Stray EDM.** EDM sent to the reserve directly is destroyed by `burnStray`, which anyone may call. It counts towards the cap and covers no EDSD. (T-burn "burnStray".)

**Limits on the operator.**

| Limit | Value | Set by |
|---|---|---|
| Most EDSD one buyback may take (`maxBuybackAmount`) | given at deployment; never zero; no upper bound in the code | admin, `setMaxBuybackAmount` |
| Buybacks open at once (`MAX_OPEN_BUYBACKS`) | 8 (constant) | — |
| Deadline of a buyback (`buybackWindow`) | given at deployment; 1 hour to 90 days | admin, `setBuybackWindow` |
| Overdue lock | while any buyback is past its deadline, `openBuyback` reverts `BuybackOverdue` until it is closed or cancelled (both stay possible, and the event says `late`) | — |
| Pause | `PAUSER_ROLE` can stop `openBuyback`; closing, cancelling, `burnStray` and `sweepAfterCap` are not affected; only the admin unpauses | — |

(T-burn "the bound on a single buyback (maxBuybackAmount)", "the deadline of a buyback (buybackWindow) and the overdue lock", "pause", "openBuyback".)

**Who is trusted for what.**

- *The operator* is trusted with the EDSD between open and close. Nothing on-chain forces it to come back with EDM, and **nothing checks the price**: a buyback can be closed with any non-zero amount of EDM, however small, and then counts as covered (T-burn "implied price" records such a case). What the contract guarantees is narrower: at most 8 × `maxBuybackAmount` is outstanding at any moment; nothing more can be taken while a buyback is overdue; and every unit taken out, every amount of EDM destroyed and every implied price is on-chain for anyone to check. The trust is bounded per step and made visible. It is not removed.
- *The admin* sets both bounds (the amount bound has no ceiling), grants the operator and pauser roles, unpauses, and sweeps after the cap.
- *The settlement admin* decides whether fees reach this contract at all: `TradeSettlement.setBurnReserve` can point the burn share at any address.
- *The EDM token* is not trusted: a burn that claims success without burning, or a transfer that delivers less than asked, is detected (T-burn "closeBuyback does not trust the token's burn").

**Accounting.** `totalEdsdReceived = balance + outstanding + covered + swept`; `totalEdsdWithdrawn = outstanding + covered + returned`. EDSD of a buyback must come back through `cancelBuyback`; sent back by a plain transfer it counts as newly received and the buyback stays outstanding. (T-burn "receiving", "random sequences keep the books straight", and the integration test "a real settlement's burn share lands in the reserve and can be bought back".)

### 9.3 Requirements

| # | Requirement | Source | Today |
|---|---|---|---|
| F-1 | Milestone release fee: 0.50% of the tranche. The "0.6–1.2% per deal" of [RM §4.3] is superseded. | HIW §3.3, DECIDED (D-6) | ✅ 50 bps by default, collected in EDSD at release. T-fee "rate"; T-trade "settle: happy path". |
| F-2 | Per-tranche fee cap by size: $5k up to $1M, $25k up to $5M, $50k above. | CODE, DECIDED (D-6) | ✅ `CAP_TIER1_MAX`, `CAP_TIER2_MAX`, `CAP_TIER3_MAX` (constants). T-fee "per-tranche cap". |
| F-3 | Cumulative cap per order: 1.50% of the order total. | CODE, DECIDED (D-6) | ✅ Measured against the order total. T-fee "cumulative cap (measured against the order total)"; T-trade "the cumulative cap is applied with the order's own feesCharged". At the default rate, fees total 0.50% of an order, so the cap binds only under a corridor override that charges more. |
| F-4 | Corridors can override rates. | CODE | ✅ `setCorridorOverride`, bounded by `MAX_RATE_BPS`; a 0 bps override means no fee in that corridor. T-fee "corridor overrides". The override's cumulative cap is not bounded. |
| F-5 | Half of every fee goes to the treasury, in EDSD. | CODE, DECIDED (E-5) | ✅ `treasuryShare` to `TradeSettlement.treasury`. T-fee "split"; T-trade "fees go to the treasury and burn reserve set at the time of settlement". |
| F-6 | Half of every fee is burned in EDM (I-5), in aggregate over time: reserve → buyback → burn (D-7). | HIW, DECIDED (D-7) | ⚠️ All three steps exist as code and are tested with mock EDM: the fee half is set aside (T-trade), `BurnReserve` records buybacks and destroys EDM (T-burn). No real EDM on the devnet (§12.1); the buyback itself is an off-chain action that nothing on-chain forces to happen or prices. |
| F-7 | Burns stop when 400M EDM have been burned: the floor is measured as 500M minus cumulative burned, by a counter in the burn contract (D-7). | CODE, RM, DECIDED (D-7) | ✅ `BURN_CAP`, `totalEdmBurned`, `remainingBurnCapacity`, `SupplyFloorReached`. T-burn "the supply floor (BURN_CAP)". For a standard bridged EDM "burned" means moved to the sink (§9.2). |
| F-8 | Fee for third-party use of PoV: none in this phase. | DECIDED (D-19) | As decided: none is charged. |
| F-9 | The buyback operator's access to the reserve is limited in amount and time and can be stopped. | BUILT | ✅ The limits of §9.2. T-burn. They bound what is outstanding at one moment, not what the operator can lose over time. |

Consequence for invariant I-5: it holds in aggregate over time (reserve → buyback → burn), not inside each settlement transaction, and only as far as the operator carries out the buybacks at a fair price.

---

## 10. Governance and administration

Who can do what today. Every row is a single address; whether it is a multisig is decided at deployment, not by the code.

| Role | Where | Powers | Transfer |
|---|---|---|---|
| Network admin | `PoVRegistry.networkAdmin` | register applications, open registration, fact types and their allow-list, network suspension, deactivate an application, revoke any record, set the gate once, set the guardian, pause and unpause the gate | two-step, no delay (`transferNetworkAdmin`, `acceptNetworkAdmin`) |
| Guardian | `PoVRegistry.guardian` | pause the gate | set by the network admin |
| Application owner | `PoVRegistry` per `appId` | schemas, attestors, consumers, revoke the application's records | two-step, no delay (`transferApplication`, `acceptApplication`) |
| Ledger deployer | `OneClaimLedger.deployer` | set the gate once; nothing afterwards | none |
| EDSD admin | `DEFAULT_ADMIN_ROLE` on `EDSD` | grant and revoke `CONTROLLER_ROLE`, `REDEEMER_ROLE`, `PAUSER_ROLE`; set the holder verifier; unpause | two-step with delay |
| Settlement admin | `DEFAULT_ADMIN_ROLE` on `TradeSettlement` | grant and revoke `OPERATOR_ROLE`, `PAUSER_ROLE`; set treasury and burn reserve; unpause | two-step with delay |
| Energy admin | `DEFAULT_ADMIN_ROLE` on `EnergyApplication` | grant and revoke `OPERATOR_ROLE`, `PAUSER_ROLE`; choose the three schemas; unpause | two-step with delay |
| Ledger and certificate admin | `EnergyLedger.admin`, `EnergyCertificate.admin` | name the energy application once; nothing afterwards | none (immutable) |
| Burn admin | `DEFAULT_ADMIN_ROLE` on `BurnReserve` | grant and revoke `OPERATOR_ROLE`, `PAUSER_ROLE`; set the buyback bound and window; unpause; sweep after the cap | two-step with delay |
| Fee admin | `FeeRouter.admin` | fee rates within `MAX_RATE_BPS`, cumulative caps | two-step, no delay |
| Exporter deployer | `PoVExporter` | set the mirror once; nothing afterwards | none |
| Pausers | `PAUSER_ROLE` on `EDSD`, `TradeSettlement`, `EnergyApplication`, `BurnReserve` | pause that contract | granted by its admin |

"Two-step with delay" is the model of §7; the delay is a constructor argument and may be zero. `PoVMirror`, `OneClaimLedger` after setup and `EdmSink` have no privileged caller at all.

Five independent switches stop parts of the protocol: the gate (every verification, every application), `EDSD` (every token movement except reclaim and reject), `TradeSettlement` (create, fund, settle), `EnergyApplication` (the four asset-creating entry points) and `BurnReserve` (opening buybacks). In each, the key that stops cannot restart. `FeeRouter`, `EnergyLedger`, `EnergyCertificate`, `PoVExporter` and `PoVMirror` have no pause.

On the devnet every role above is held by public test keys (C-6, §12.1).

| # | Requirement | Source | Today |
|---|---|---|---|
| G-1 | The invariants are hardcoded and cannot be changed by governance. | CODE | ⚠️ The wiring cannot be re-pointed: gate, EDSD, fee router and application id are immutable in `TradeSettlement`; gate, ledger and certificate in `EnergyApplication`; registry and ledger in the gate; the gate is set once in the registry and the ledger; the application is set once in `EnergyLedger` and `EnergyCertificate` (T-ledger, T-registry "works exactly once", T-eledger and T-ecert "the application is set once, by the admin only, and never to zero"). Three admin powers can still go around the invariants: the EDSD admin can grant `CONTROLLER_ROLE` to any address, which could then mint, release or reclaim outside settlement; an application's owner can register a second consumer, which could create records in that application's space (in the trade space it could not move EDSD but could occupy a milestone's subject; in the energy space it could occupy a window or a serial but could not mint); and an application's owner decides who the attestors are, which is where the trust of every stream finally sits. T-edsd "access control". |
| G-2 | Tunable parameters change only through a 72-hour timelock within fixed bounds. | CODE | ⚠️ Bounds exist: fee rates at most 10% (`MAX_RATE_BPS`), the buyback window 1 hour to 90 days, a schema's freshness at least 60 seconds and fixed for the schema's life (P-19). There is no timelock on any parameter: the fee admin, the burn admin and the energy admin change theirs at once. The delay of the admin model applies to handing over the admin role, not to what the admin does. The old `ParameterStore` (72-hour timelock) was read by no contract and is now in `legacy`; whether the protocol gets a timelock is open (O-15). |
| G-3 | Admin model for the first public version: a multisig (Safe) as admin with two-step transfer; an emergency pause on settlement and EDSD; no upgradeability (a new version is a new deployment and a migration). This supersedes "UUPS proxies" in [PLAN W3–W4]. | DECIDED (D-17) | ⚠️ In the code: one default admin with two-step, delayed transfer on `EDSD`, `TradeSettlement`, `EnergyApplication` and `BurnReserve`; two-step transfer without delay for the network admin, application owners and the fee admin; a pause on `EDSD` and `TradeSettlement`, and beyond the decision on the gate, the energy application and the burn reserve; no contract is upgradeable. T-edsd, T-trade, T-meter, T-burn, T-gate, T-registry (sections named in §7, §2.2.6, P-24). Not established by the code: that any admin is a Safe. No Safe exists; on the devnet every admin is one public test key; a zero `adminDelay` is accepted. |
| G-4 | Internal adversarial review runs continuously; an external audit is booked and starts when the code is frozen; mainnet waits for the audit. | PLAN W5–W8, DECIDED | ❌ No external audit has started and the code is not frozen. T-security is the regression suite of the internal review of 30 Nov; the fixes from the continuing internal adversarial review are listed as remaining work in `EDMA_L2_Implementation_Plan.md`. |
| G-5 | The PoV core is governed separately from EDMA's own applications, since others depend on it. | PROPOSED | ⚠️ The roles are separate in the code (network admin and guardian; application owners; one admin per application contract). Who holds them is a deployment matter, and no governance process exists. |

---

## 11. EDMA's five original invariants, restated

| | Invariant | In terms of this document | Today |
|---|---|---|---|
| **I-1** | No EMT, no funds | EDSD is released only by a settlement holding a PoV record for that exact milestone (V-3). | ✅ `EDSD.release` is called only from `TradeSettlement.settle`, after the gate returned PASS for that milestone's subject and schema. T-security §1, §2, §7, §8; T-trade "no operator or admin function releases EDSD". Subject to the admin powers noted in G-1. |
| **I-2** | One claim | V-2. | ✅ T-security §6; T-gate "one claim". |
| **I-3** | Must fund | E-8, E-9. | ✅ T-security §11. |
| **I-4** | Locked → unlocked only on proof | The only path from locked to unlocked EDSD is a PASS for that milestone (V-1, V-3). | ✅ T-security §10 and §12 (accounting invariant under random sequences); T-edsd "randomised invariant test". The other exit from locked is `reclaim`, which burns. Subject to G-1. |
| **I-5** | 50% of every protocol fee burns EDM | F-6, F-7. | ⚠️ By decision D-7 this holds in aggregate over time (reserve → buyback → burn), not inside each settlement. The fee is charged and split in half (T-trade, T-fee); the burn half reaches a reserve from which EDM is bought back and destroyed under recorded, bounded buybacks (T-burn). It depends on the operator carrying out the buybacks at a fair price, and no real EDM has been burned anywhere. |

The energy stream has its own invariants, stated in `IEnergyApplication.sol`, `IEnergyLedger.sol` and `IEnergyCertificate.sol` and checked under random sequences by T-einv: ETT is minted only after a PASS for that device, window and reading; minted windows of a device never overlap; every CLE is backed by exactly 100 consumed units; consumed units never come back; a serial belongs to at most one certificate.

---

## 12. Summary: does it do what it should?

| Area | Verdict |
|---|---|
| Chain produces blocks and posts to L1 | ✅ on a local devnet |
| Withdrawal security, real keys, bridged EDM | ❌ devnet placeholders |
| Public testnet (chain 7410, Sepolia) | ❌ planned (`EDMA_L2_Testnet_Migration_Plan.md`), not started |
| PoV gate checks | ✅ every verdict-relevant field is signed; each check tested, including the fact-type check at verification |
| PoV as a generic, permanent, bound record | ✅ the record commits to its attestors and carries a format version |
| One claim per fact | ✅ per purpose; shared across applications for allow-listed global fact types |
| PoV usable by other contracts on EDMA L2 | ✅ through application registration (admin-only by default) |
| PoV usable from Ethereum | ⚠️ exporter and mirror built and tested against a mock messenger; never exercised on a real chain; delayed by design |
| PoV usable from other networks | ❌ |
| EDSD as locked-then-free balance in the supplier's wallet | ✅ |
| EDSD redemption | ✅ flow built; holder verification and payout off-chain, as decided |
| EDSD bridge to Ethereum | ❌ |
| Fee collection | ✅ in EDSD, half to treasury, half to burn reserve |
| EDM burn | ⚠️ buyback-and-burn reserve built and tested with mock EDM; operator trusted within limits; no real EDM burned |
| Revocation with effect | ✅ as decided: recorded, counted against attestors, visible on-chain; freezing is an operator action; no clawback, in either stream |
| Attestor figures, bond, automatic suspension | ⚠️ pass / fail / reversal counters only; fail counters can be inflated; no bond; no automation |
| Energy stream | ⚠️ devices, meter windows, ETT, CLE, GRO, serial binding and retirement built and tested; GRO granularity differs from D-13; CLE programme type unchecked; no marketplace, no revenue split, no attachment to trade receipts |
| Receipts | ⚠️ rebuilt on-chain from fixed state; no burn reference; Receipt v1 extras absent |
| Admin model and pause | ⚠️ in the code as decided (D-17), plus pauses the decision did not name; no multisig exists |
| External audit | ❌ not started |

The rewrite of 1 Dec supplied the binding the old code lacked: signature to claim (every field signed), record to subject and application, lock to tokens, settlement to payment. The work since then added the three modules that were decided but missing in draft 0.4 (export, energy on PoV, the burn) and the admin model. Every critical finding of the 30 Nov review (Appendix A) is closed in the code and has a regression test.

What is still missing is of four kinds. Not built: the EDSD bridge, a marketplace, export to networks other than Ethereum, attestor bonds. Built but not proven outside a Hardhat test: everything in §2.4, §8 and §9.2. Departures from a decision that need the owner's word: §15.3. Not production-ready: no audit, no multisig, no testnet, and every role on the devnet held by public test keys.

### 12.1 What is deployed, and what has been observed running

This document was written from the source code and the tests. It does not rest on a deployment.

- **Tests.** 829 passing at last run (1 Dec 2026), on an in-process Hardhat network. That figure covers the test files listed under "How to read this". `test/deploy/Deploy.test.js` and `test/deploy/Demo.test.js`, which run the deploy and demo scripts in-process, appeared at about 12:15 EET and are not part of it.
- **Devnet.** `deployments/devnet/addresses.json`, as it stood at 12:10 EET on 1 Dec 2026 (written at 10:38), listed nine contracts of the earlier set: the PoV core, `EDSD`, `FeeRouter`, `TradeSettlement` and the three since-retired contracts `ETT`, `CertificateNFT`, `ParameterStore`, with an ordinary address as burn reserve. It did not list `BurnReserve`, the energy contracts, `PoVExporter` or `PoVMirror`. That deployment predates the changes of this draft to the constructors and the record format.
- **Deploy script.** `script/Deploy.s.js` and `script/lib/deploy.js` were being rewritten while this draft was written. As read at 12:10 EET they deploy the whole current set: the PoV core with a guardian, `EDSD`, `FeeRouter`, `BurnReserve` (with a mock EDM token unless an EDM address is given), `TradeSettlement` with the reserve contract as its burn reserve, the three energy contracts with their own PoV application, and `PoVExporter`; `PoVMirror` is deployed only when an L1 RPC URL and an L1 messenger address are given, otherwise the exporter's mirror stays unset and exports revert. The script was not run for this draft.
- **Export on a real chain.** Not observed. No record has been proven and finalised from the devnet L2 to the devnet L1, let alone on a public network.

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
8. **Certificate names.** REC/SREC/GO/VCU in code; CLE and GRO in [RM]. — *Decided* (D-13) and built: CLE and GRO are the two families of `EnergyCertificate`; REC, SREC, GO, VCU are programme types. Two differences from the decision remain (§15.3).
9. **"Not a general-purpose chain".** [HIW §1.1] versus third parties building on EDMA L2 (L-3). — *Decided* (L-3). Deployment is open to anyone (D-15); applications of the PoV core are approved by EDMA (D-25), which is what the code does.

---

## 14. Decisions taken

The log records what was decided and when. Where a decision stands in the code is in §15.1, and where the code departs from one in §15.3; statements about implementation status were removed from this table in draft 0.5 for that reason.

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
| 1 Dec 2026 | **D-7** EDM burn. (a) Source: periodic buyback. The burn reserve accumulates EDSD from fees; periodically EDMA buys EDM on the market with it, brings it to L2 and burns it through a contract that records on-chain how much EDSD the burn covered. (b) Price: the real purchase price; the $0.50/EDM floor does not apply. (c) Burned on L2: the bridged EDM is destroyed on L2 and the original stays locked forever in the L1 bridge; L1 totalSupply still reads 500M. (d) The 100M floor is measured as 500M minus cumulative burned (burning stops after 400M burned), tracked by a counter in the burn contract. Consequence: I-5 holds in aggregate over time (reserve → buyback → burn), not inside each settlement transaction. (§9, I-5) |
| 1 Dec 2026 | **D-8** EMT: no separate token. The PoV record of the milestone, plus the stored receipt, is the EMT. Documents use "EMT" as the name of that record. Confirmed as built. (§5, §7.4) |
| 1 Dec 2026 | **D-12** ETT stays a non-transferable record, minted only through a PoV energy application: an attested meter window mints exactly 1 ETT per 10 kWh; uniqueness key = device + window. (§8) |
| 1 Dec 2026 | **D-13** Certificates: two families. CLE (clean energy, 1 per MWh = 100 ETT consumed) and GRO (carbon, 1 per tCO2, on its own attestation). Each certificate may carry a programme type (REC, SREC, GO, VCU) and an external registry serial that is unique network-wide. (§8) |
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

---

## 15. Decisions: where they stand, what is open, where the code departs

Every decision numbered D-1 to D-25 is taken (§14). §15.1 records where each stands in the code. §15.2 gives the questions that remain open. §15.3 lists the places where the code does something other than what a decision says.

### 15.1 Decided (all on 1 Dec 2026 unless noted)

| # | Decision | In the code |
|---|---|---|
| D-1 | Anyone may submit a claim. | As built. The application's consumer is the only caller of the gate; the settling and submitting functions of both applications are open to anyone. |
| D-2 | One transaction. | As built (P-8). |
| D-3 | Attestors sign everything that affects the verdict. | As built (§2.2.1). |
| D-4 | Uniqueness key = fact + purpose. | Confirmed as built (§2.2.3). |
| D-5, D-18 | Decided before draft 0.2 (D-18: applications bring their own schemas and attestors). | D-18 as built (P-15). |
| D-6 | 0.50% per milestone, per-tranche caps, 1.50% cumulative cap on the order total. | Confirmed as built (§9.1). The rate and the cumulative cap are defaults the fee admin can change; the per-tranche caps are constants. |
| D-7 | EDM burn by periodic buyback, burned on L2, floor by counter. | Built as `BurnReserve`, tested with mock EDM (§9.2). One departure: §15.3 item 2. |
| D-8 | EMT is the milestone's PoV record plus the receipt; no token. | Confirmed as built. The receipt is now rebuilt from stored state instead of stored as one struct (§7.4). |
| D-9 | Full funding only, in one step. | Confirmed as built (E-9). |
| D-10 | No clawback; revocation counts against attestors; operator freezes unpaid milestones; revocation by application owner or network admin. | Confirmed as built. The same "no clawback" holds in the energy stream (§8.3), which the decision did not address. |
| D-11 | No attestor bond in this phase. | Nothing built, as decided. |
| D-12 | ETT: non-transferable record, minted only through a PoV energy application, 1 per 10 kWh, key = device + window. | Built (§8.2). |
| D-13 | Certificates: CLE and GRO families, programme type, network-wide unique registry serial. | Built (§8.3). Two departures: §15.3 items 1 and 3. |
| D-14 | Orders created and funded only by the operator; schedule fixed at creation. | Confirmed as built. |
| D-15 | Deployment on EDMA L2 open to anyone. | Chain property; nothing in these contracts restricts it. |
| D-16 | A failed claim is recorded, not reverted. | As built; the record of a FAIL is an event (P-9). |
| D-17 | Multisig (Safe) with two-step transfer; emergency pause on settlement and EDSD; no upgradeability. | Two-step transfer, pause and no upgradeability: built (§7, G-3). Multisig: not established by the code; §15.3 item 4. |
| D-19 | No fee for third-party use of PoV in this phase. | As decided; the gate charges nothing. |
| D-20 | Export by native OP Stack message to Ethereum first. | Built, tested against a mock messenger, not exercised on a real chain (§2.4). |
| D-21 | Operator reclaim of locked EDSD while the milestone is unsettled. | Confirmed as built; available under every pause. |
| D-22 | Verified holder checked off-chain at redemption; hook stays unset; transfers unrestricted. | Confirmed as built. The admin can set the hook at any time. |
| D-23 | The key of a revoked record stays spent. | Confirmed as built. |
| D-24 | One-Claim per schema: shared for allow-listed applications, otherwise local. | Confirmed as built, and now enforced at every verification as well (P-20). |
| D-25 | Applications approved by EDMA; open-registration switch kept for later. | Confirmed as built. |

### 15.2 Open

**PoV core**

- **O-1. Fail counters can be inflated.** Anyone can resubmit an attestor's expired or stale attestation and raise its `failCount` (T-security "anyone can raise an attestor's fail counter by resubmitting its expired attestation"). Pass counts cannot be inflated this way. Fail counts must not drive automatic suspension or any ranking until this is closed, for example by counting a given attestation once. Which figures are authoritative for P-12?
- **O-2. Attestor records cannot be edited.** After `admitAttestor`, the roles and the organisation of a key cannot be changed, and a key cannot be admitted twice in one application, even after REVOKED. An attestor that gains a role, loses one, or changes organisation needs a new key. Is that intended?
- **O-3. Closed.** Removing a fact type, or an application from its allow-list, now stops existing global schemas from passing claims until the allowance is restored (check 1b, P-20). What remains: an allowed application with its own attestors can still claim a shared fact before another allowed application does, so the allow-list is only as good as the admission of applications to it.
- **O-4. A schema can be deactivated under open orders.** The application owner can deactivate a schema that funded milestones depend on. Those milestones can then only be cancelled, because a schema is immutable and an order's schedule is fixed. `EnergyApplication` can follow a new schema id (`setMeterSchema` and its siblings); `TradeSettlement` cannot. Is that acceptable, or should an order be able to move to a successor schema?
- **O-5. A spent key cannot be released.** D-23 decides that a revoked record's key stays spent. A wrongful revocation, or a claim that passed with a mistyped subject, therefore burns the fact for good: the subject can be re-verified only with a different fact hash. For a meter window this means the energy of that window can never be minted. Is an exceptional release path wanted, and who would hold it?
- **O-6. How `factHash` is computed.** One-Claim depends on every party hashing the same fact to the same value. The energy application computes its fact hashes on-chain. For trade the contracts take `factHash` as given; the rule for a bill of lading is defined only in off-chain code (`script/lib/evidence.js`, `packages/sdk/src/evidence.ts`; T-sdk pins the two against each other). It needs to be specified per fact type. For registry serials, normalisation of the serial text (case, whitespace) is left to the caller.
- **O-7. The freshness window.** [HIW] says 30 minutes; the deploy constants set `maxAgeSeconds = 3600` on the four trade schemas; the registry's minimum is 60 seconds. Which value is intended, for trade and for each energy claim? Because schemas are immutable, changing it later means new schema ids.

**Control**

- **O-8. Admin powers that go around the invariants.** Two items of this question in draft 0.4 are closed: application ownership now transfers in two steps (P-24), and `EDSD` and `TradeSettlement` have the two-step, delayed admin of D-17. Still open:
  - The EDSD admin can grant `CONTROLLER_ROLE` to any address, which could then mint, release or reclaim outside settlement (G-1). Should the role be fixed after setup?
  - An application's owner can register further consumers, which could create records in that application's space (G-1).
  - The gate is set once in the ledger and the registry; replacing the gate means a new ledger and registry, which is the "new deployment and migration" of D-17. The migration of spent keys and records is not designed, and a new gate also means a new exporter and mirror.
- **O-14. Choices made during implementation that nobody decided.** Each is tagged [BUILT] above and needs confirming or changing: the pause on the gate and the guardian (P-23); the pause on the energy application and on the burn reserve; the delay on admin transfers and its value per network; the limits on the buyback operator and their values (§9.2); stray EDM being burnable by anyone and counting towards the cap; the sweep of the reserve's EDSD to a treasury after the cap; serial binding for CLE through PoV (B-11); the 31-day window limit and the per-device power bound (B-13); the refusal of readings that are not multiples of 10 kWh; the 50-certificate limit per `mintCLE` call; the gas floors and ceiling of the exporter; the 2^160 bound on an order total.
- **O-15. Timelock.** [CODE] asked for a 72-hour timelock on tunable parameters (G-2). No contract has one, and `ParameterStore` is retired. Is a timelock wanted for fee rates, buyback bounds and schema choices, or is the multisig of D-17 the whole answer?
- **O-16. Who holds each key.** D-17 names a Safe as admin. Open for every network: the signers and thresholds; the admin delay; who the guardian and the pausers are, and whether one key holds all the pauser roles; who the three operators and the redeemer are.

**Money**

- **O-9. Legal classification of EDSD.** A freely transferable, redeemable dollar token is a different thing from the "utility/settlement" token [PLAN] assumed for its legal review (§7.2). The legal review has not taken place.
- **O-10. Reserves.** How the funds backing circulating EDSD are held and reported. The contract exposes supply figures and proves no reserves (§7.2).
- **O-11. Redemption requests have no deadline and cannot be withdrawn by the holder.** Escrowed EDSD waits until the redeemer settles or rejects. Should the holder be able to cancel, or a request expire?
- **O-12. The buyback has no price check.** (The O-12 of draft 0.4, "the burn reserve is an ordinary address", is closed by `BurnReserve` wherever a deployment uses it.) `BurnReserve` records what was bought and at what implied price, and bounds what is outstanding, but a buyback can be closed with any non-zero amount of EDM (§9.2). Is public visibility enough, or should a close be checked against a price reference or approved by a second party? Related: `maxBuybackAmount` has no upper bound in the code.
- **O-13. Orders and milestones have no deadline on-chain.** A funded milestone stays locked until it settles or the operator cancels it. D-21 gives the operator the reclaim; nothing gives the supplier or the buyer a way to force an outcome.

**Energy**

- **O-17. What revocation should do to energy assets.** Revoking the record of a meter window leaves the ETT, and any CLE made from it, in place; revoking a GRO's or a binding's record leaves the certificate and its serial. D-10 decided "no clawback" for paid tranches. Is the same intended for certificates, which third parties buy and retire?
- **O-18. Marketplace, revenue split, attachment to trade receipts** (B-6, B-7, B-9) come from [HIW] and [RM] and are neither decided nor built.
- **O-19. Readings in whole tens of kWh.** The contract refuses any other reading and leaves the carrying of remainders to the meter operator off-chain. Is that acceptable to the attestors and registries involved?

**Export and chain**

- **O-20. Who exports, and who relays.** Nothing sends a record or a revocation to L1 automatically, and nothing proves and finalises the message there. Is EDMA to run a service that exports every revocation, and who pays the L1 gas? Until that is settled an L1 consumer cannot assume it will ever hear of a revocation.
- **O-21. The export on a real chain.** Gas floors were measured against a mock. They must be re-measured against the real L1 messenger, on the OP Stack release the testnet will run (the migration plan notes changes to messenger gas constants in recent releases), before the floors in `PoVExporter`, which are constants, are relied on.
- **O-22. EDSD and EDM across the bridge.** Neither token has been bridged. For EDSD it is not known how the lock rule and the pause behave with the standard bridge; for EDM it is not known whether the bridged token will be a standard `OptimismMintableERC20` (sink) or a custom token that lets the reserve burn.

### 15.3 Where the code departs from a decision

These are not papered over elsewhere in this document. Each needs either a change to the code or a change to the decision.

1. **D-13, GRO granularity.** The decision says "GRO (carbon, 1 per tCO2, on its own attestation)". The code mints one GRO certificate per attested registry serial, carrying `tCO2Amount` whole tonnes as its `quantity` (`EnergyApplication.submitCarbonClaim`, `src/energy/EnergyApplication.sol` lines 375–386; `IEnergyCertificate.sol` lines 11–14). A holder cannot retire part of such a certificate.
2. **D-7(c), "destroyed on L2".** For a standard bridged EDM the code cannot reduce the L2 supply: it moves the EDM to a sink contract from which it can never leave (`BurnReserve._destroyHeld`, `src/economics/BurnReserve.sol` lines 505–519; `EdmSink`, lines 21–33). The effect on circulation is the same; the L2 `totalSupply` does not fall, and the decision's word "destroyed" is not met literally. Draft 0.4 criticised the old `EDMBurner` for sending EDM to a dead address for this reason.
3. **D-13, programme type.** The decision lets a certificate "carry a programme type". For a CLE the type is whatever the producer passes to `mintCLE` (`src/energy/EnergyApplication.sol` lines 404–433) and no attestor confirms it, before or after a serial is bound. The code and its interfaces say so plainly; a reader of the decision would not expect it.
4. **D-17, multisig.** Nothing in the contracts or in the deploy script makes an admin a Safe, and both `EDSD` and `TradeSettlement` accept `adminDelay = 0` (`src/settlement/EDSD.sol` lines 88–93; `src/settlement/TradeSettlement.sol` lines 156–170). The deploy script, as read on 1 Dec, makes the first signer the admin of every contract and defaults the delay to 0. On the devnet that signer is a public test key. This is acceptable only there.
5. **D-6, the fee is not fixed.** The decided 0.50% and 1.50% are constructor defaults. `FeeRouter.setGlobalFee` (`src/economics/FeeRouter.sol` lines 75–79) lets the fee admin set any rate up to 10% and any cumulative cap, including none, at once. If the decision meant fixed values, the code is looser than the decision.
6. **D-20, "sends … revocations".** The exporter can send a revocation; nothing makes it happen. `PoVGate.revoke` (`src/pov/PoVGate.sol` lines 210–227) does not call the exporter, and `exportStatus` works only for a record that somebody exported before (`src/export/PoVExporter.sol` line 112). A record that was never exported and is then revoked simply never appears on L1, which is harmless; a record exported while VALID and later revoked stays VALID on L1 until somebody acts.
7. **Chain ids.** Decided: 7410 and 7411 for the public networks. `packages/contracts/hardhat.config.js` (lines 33 and 40) knows only 741, also for the in-process test network. No contract depends on it, but every off-chain constant does (migration plan §2.3).

Comments in the code that contradict the code or a decision, for the owners of those files: `src/interfaces/IEDSD.sol` line 15 ("assumed, D-21") and line 106 ("decision D-22 is open") — both decisions are taken; `src/interfaces/ITradeSettlement.sol` lines 148–151 describe the order "release … update state; store the receipt", while the implementation writes its state first and stores no receipt struct; `src/interfaces/IPoVGate.sol` line 117 calls `recordHash` "chain-independent" although it includes the chain id.

---

## 16. Trust assumptions and known limits

What each party can do, and what the system does not protect against. Everything here follows from the code as read on 1 Dec 2026.

**Attestors.** A PASS means the attestors a schema requires signed the claim. It does not mean the claim is true. Attestors who collude or are compromised can produce a PASS for an event that did not happen, limited by: the schema's roles and its rule of one attestation per organisation; the One-Claim ledger (a fact once, per purpose); freshness; and, for a meter with a registered maximum power, the plausibility bound. There is no bond and no automatic suspension. Whoever admits the attestors (the application owner) holds the trust of that application.

**Fail counters can be inflated.** Anyone can resubmit an attestor's expired attestation and raise its `failCount`. The counters are informative only (O-1).

**Application owner.** Defines schemas, admits and suspends attestors, names consumers, revokes records. It can admit attestors of its own, and it can register a second consumer that creates records in the application's space. It cannot change an existing schema, release EDSD, or mint ETT or certificates directly.

**Network admin.** Can stop any application (deactivate it, withdraw its fact-type allowance, pause the gate), suspend any attestor network-wide, and revoke any record. It cannot create a record, change one, free a uniqueness key, or move tokens.

**Guardian and pausers.** Can stop: the gate (every application at once), EDSD, settlement, the energy application, the opening of buybacks. They cannot restart anything and cannot move anything. A stolen pauser key is a denial of service until the admin replaces it and unpauses. A paused EDSD freezes every holder's transfers, including third parties'.

**Operators.**
- *Trade.* Creates and funds orders, and funding mints EDSD: that the buyer's money arrived is the operator's statement and nothing on-chain checks it. The operator can freeze and cancel, which burns locked EDSD. It cannot release a tranche or take back released EDSD.
- *Energy.* Registers devices and sets their producer and maximum power. A device registered with no power bound has no plausibility check. It cannot mint.
- *Buyback.* Trusted with the reserve's EDSD between opening and closing a buyback. The trust is bounded, not removed: at most 8 × `maxBuybackAmount` outstanding at once, a deadline with a lock on further withdrawals, a pause. Nothing checks the purchase price, so over repeated buybacks an operator that returns too little EDM is stopped only by people reading the chain and by the pauser or admin.
- *Redeemer.* Burns escrowed EDSD on settling a redemption; whether the holder was paid is off-chain.

**Admins.** Each admin grants its contract's roles. In particular the EDSD admin can give `CONTROLLER_ROLE` to any address, which could then mint, release and reclaim outside settlement; the settlement admin can redirect the treasury and burn shares of future fees; the fee admin can change rates up to 10%; the burn admin sets the buyback bounds. No parameter change has a timelock. No admin is a multisig today.

**EDSD is a claim on EDMA.** The token proves no reserves. Redemption, holder verification and refunds after a reclaim all happen off-chain. Its legal classification has not been reviewed (O-9).

**Energy assets.** ETT is as good as the meter-window attestations. A GRO's amount, beneficiary and programme type are attested. **A CLE's programme type is self-declared by the producer and checked by nobody.** A CLE has no registry serial unless one was bound. Revoking a PoV record does not remove the ETT or certificate it produced.

**Export to Ethereum.** Delayed by design: a record, and a revocation, reach L1 only after somebody exports them and the withdrawal delay passes (days). During that time a revoked record reads VALID on L1. A consumer on L1 trusts the rollup's proof system and whoever controls the rollup's L1 contracts. **The path has not been exercised on a real chain**: it has run only against a mock messenger that does not model proving, finalising or the delay.

**Chain.** The devnet (chain 741) is local only, its privileged keys are public, and its withdrawals are not secured. The public testnet (7410) and mainnet (7411) do not exist.

**No external audit.** The code has been reviewed internally only and is not frozen. Nothing here should hold real value.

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
