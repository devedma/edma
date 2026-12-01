# EDMA L2 — Implementation plan

**Started:** 1 Dec 2026 · **Branch:** `pov-core` (edma-contracts) · **Spec:** `EDMA_L2_Specification.md`, draft 0.6

TEST-COUNT: 1347 passing, 0 failing (full run `scripts/docker-hardhat.sh --only "src test script" -- test`, 1 Dec 2026, on the final tree of this wave)

(The line above is for the lead to fill after the full run of the final tree: `scripts/docker-hardhat.sh --only "src test script" -- test`. Full run pending at the time of writing; no total is stated anywhere in this plan.)

## Status

As of 1 Dec 2026, afternoon (EET). Every line was checked by reading the files named. Nothing was run for this status.

Where the work is: the internal adversarial review is done; its fixes are done in the contracts; the adaptation wave (deploy and demo scripts, SDK, explorer, documentation) was in progress when this was written.

Git: commit `d5a5534` on branch `pov-core` holds the state before the review fixes. The fixes and everything after them are uncommitted changes in the working tree. The state before the rewrite is in the git ref `refs/backup/pre-pov-core`.

### Done (code and tests in the working tree)

| Step | What | Where |
|---|---|---|
| 1. PoV core, EDSD, trade settlement, fees | Generic gate, application spaces, One-Claim ledger, records, revocation; EDSD with locked balances and redemption; orders settled one transaction per milestone; fee calculation | `src/pov`, `src/settlement`, `src/economics/FeeRouter.sol`; `test/pov`, `test/settlement`, `test/economics/FeeRouter.test.js`, `test/invariants/SecurityRegression.test.js` |
| 2. First hardening | Immutable schemas; allow-list for shared fact types; no EDSD into the token contract (spec P-19, P-20, E-10) | same files |
| 3. Energy stream | Devices, meter windows through PoV, ETT ledger, CLE and GRO certificates, serial binding through PoV, retirement | `src/energy`; `test/energy` |
| 4. Buyback and burn | `BurnReserve` with recorded buybacks, limits on the operator, the 400M cap, the sink | `src/economics/BurnReserve.sol`; `test/economics/BurnReserve.test.js` |
| 5. Export to Ethereum | `PoVExporter` (L2), `PoVMirror` (L1), an example L1 escrow, a mock messenger | `src/export`; `test/export` |
| 6. Second hardening | Fact-type check at every verification (check 1b); record with `attestorsHash` and `RECORD_VERSION`; gate pause and guardian; two-step application transfer; default admin with delay and pause on EDSD and TradeSettlement; receipts rebuilt from state; lower settle gas | `src/pov`, `src/settlement`; `test/settlement/SettleGas.test.js` |
| 7. Old contracts retired | `ETT`, `CertificateNFT`, `EDMBurner`, `ParameterStore` and the pre-rewrite contracts are in `packages/contracts/legacy/`, not compiled | `legacy/README.md` |
| 8. Relayer for the export | Proves and finalises an L2 → L1 export; delivered one record and its attestor list to the mirror on the local devnet in 59 s (devnet proof system: no challenge clock, public keys), with the contracts as they were before step 10 | `script/relay/`; `test/relay/relay.test.js`; spec §2.4.6 |
| 9. Internal adversarial review | Three reviews on 1 Dec 2026: PoV core and export, money, energy. Each finding with a proof-of-concept test | spec §17 |
| 10. Fixes from the review | Every finding fixed or accepted as a documented limit, each with a regression test in the regular suite | spec §17 (one table per review); `test/pov/PoVCore.review.test.js`, `test/export/PoVExportReview.test.js`, `test/settlement/ReviewRegressions.test.js`, `test/settlement/Stateful.test.js`, `test/economics/BurnReserveLimits.test.js`, `test/energy/EnergyApplication.hardening.test.js`, `test/energy/EnergyStateful.test.js`, and regressions next to the entry points in `test/energy/EnergyApplication.meter.test.js` and `…certificates.test.js` |

What step 10 changed, in one paragraph (details in the specification): an attestation names the consumer contract; for shared fact types the network approves attestors and registers purposes; signatures count only from the start of the attestor's active period; a failing attestation is counted once; schemas that could never pass are refused; fee terms are fixed at funding; EDSD locks are bound to their controller; a fee recipient cannot be the lock's holder; the default admin of `EDSD`, `TradeSettlement`, `FeeRouter`, `BurnReserve` and `EnergyApplication` cannot be renounced; `FeeRouter` is under the common admin rules and its cumulative cap cannot be removed; `BurnReserve` has a price bound and a rolling period cap; devices have validity intervals with final retirement and hand-over; registries and energy programmes are allow-listed and serials have one spelling; the mirror's `recordOf` does not depend on delivery order; the exporter reports unsent revocations (`isStatusStale`); the record gas floor is 450,000.

Decisions taken by the owner on 1 Dec 2026 after the review (spec §14): a GRO is one certificate per registry serial carrying N tonnes; bought-back EDM is held in a sink on L2 for now, with a native EDM bridge and a real burn before mainnet; network-approved attestors and network-registered purposes for shared fact types; the mirror's same-block tie accepted as a known limit.

What "done" does not mean: the fixed contracts have not been observed running on the devnet when this was written; the export has crossed a real messenger once, on the devnet only and with the contracts as they were before the fixes; no revocation has crossed; the burn has only met mock EDM tokens; and no external party has reviewed any of it. The internal review does not replace the external audit. The specification's §16 lists the trust assumptions and known limits, §17 the review, and §15.3 where the code departs from a decision.

### In progress: the adaptation wave (1 Dec 2026)

The review fixes changed constructors, events, errors and the signed attestation. Everything outside `src/` that speaks to the contracts has to follow. Four streams, each on its own files:

| Stream | Files | What it has to do |
|---|---|---|
| Deploy and demo | `packages/contracts/script/**` (except `export-abi.js`), `test/deploy/**`, `test/relay/**`, `scripts/docker-hardhat.sh`, `deployments/**`, `devnet-reset.sh` | Deploy with the new constructors; as network admin register the purposes of each shared fact type and approve each attestor; set the price bound and period limits of the reserve; set the registry and programme allow-lists; sign attestations with the consumer; refuse a public deployment without a Safe and a non-zero admin delay |
| SDK | `packages/sdk/**`, `test/sdk/**` | New ABIs; the attestation digest with `consumer`; changed events and errors |
| Explorer | `edma-explorer/**`, `script/export-abi.js` | Decode the changed events and errors |
| Documentation | `docs/**`, `README.md` | Specification draft 0.6, this plan, the migration plan, the README |

State when this was written (files read at about 14:05 EET; nothing run): `script/Deploy.s.js`, `script/lib/deploy.js`, `script/lib/common.js` and `script/lib/demo.js` had been rewritten for the new constructors and setup steps, with the rails for public networks, and `hardhat.config.js` had gained the networks `edma_testnet` (7410) and `edma_mainnet` (7411); `script/demo-export-max.js` (a 16-attestor export) was new. `deployments/devnet/addresses.json` still recorded the deployment of 10:32 UTC, made with the contracts before the fixes. `devnet-reset.sh` was last changed at 12:15 EET, before the fixes. The SDK and the explorer were not read. The lead's context for the wave reports the contract suites passing and `test/sdk/**` and `test/deploy/**` failing until this wave is done; that was not verified here.

The wave is finished when: the full suite passes on the final tree (fill `TEST-COUNT` at the top); a fresh devnet has the whole fixed set deployed and wired by one command; the demo runs against it; one export, including one revocation, is relayed to the L1 mirror with the fixed contracts; and the explorer decodes it. All five were observed on 1 Dec 2026: the full suite (see `TEST-COUNT`), `devnet-reset.sh --demo --relay` (215 wiring checks, demo 29 checks), seven messages including one revocation relayed to the L1 mirror, and the explorer's `live-check` with nothing undecoded.

### Before the public testnet (Sepolia, chain id 7410)

Plan: `EDMA_L2_Testnet_Migration_Plan.md`. Not started. The chain work (new OP Stack release, op-deployer, fault proofs) is described there; its §9 lists what the contracts need at deployment.

**To be provided by the owner** (the owner's list; migration plan §4 has the detail of each):

| # | Item | Why it blocks |
|---|---|---|
| 1 | A hosting VM | runs the sequencer, replica, batcher, proposer, challenger, explorer (migration plan H2) |
| 2 | An L1 provider: Sepolia execution RPC and beacon API | the chain cannot derive or post without it (H3) |
| 3 | Safes on Sepolia | owners of the rollup's L1 contracts and, on L2, the admin of every protocol contract (H4; spec D-17, O-16) |
| 4 | Four operational keys: batcher, proposer, challenger, sequencer signer | hot keys of the chain (H5) |
| 5 | About 5.5 Sepolia ETH | deployment and the first weeks of operation (H9) |
| 6 | A domain and DNS records | RPC, explorer, bridge, prestate host (H11, D12) |

**To be done by the project:**

1. Register chain id 7410 in `ethereum-lists/chains` as soon as the testnet RPC is public (migration plan stream J, H12). `hardhat.config.js` already names 7410 and 7411; the SDK constants and the explorer configuration still have to follow.
2. Finish the adaptation wave above.
3. Decide the values the deployment needs and nobody has fixed yet: admin delay; the reserve's price bound, period cap and period length; which registries and energy programmes are allowed; who the operators, pausers, guardian and redeemer are (spec O-12, O-14, O-16).
4. Decide who approves attestors and registers purposes for the shared fact types, and by what process (spec O-23).
5. Exercise the export on Sepolia with real delays, including one revocation, a 16-attestor list and the replay of a failed message; re-measure the exporter's gas floors against the L1 messenger of the release deployed (spec O-21). One prove-and-finalise cycle takes days there.
6. Run the keeper for revocations at least as a scheduled job on the testnet, to learn its cost (spec O-20).

### Before mainnet (chain id 7411)

| # | Item | State |
|---|---|---|
| 1 | **External audit.** To be booked; starts when the code is frozen; mainnet waits for it. The internal review of 1 Dec 2026 does not replace it. | Not booked, not started |
| 2 | **Legal classification of EDSD** (a freely transferable, redeemable dollar token) **and reserves reporting.** Runs separately from the build and can change the design of EDSD. | Not started (spec O-9, O-10) |
| 3 | **Native EDM bridge with a real burn**, replacing the sink for bought-back EDM (owner decision, 1 Dec 2026). | Not designed (spec O-22) |
| 4 | **Keeper for revocations**: a service that sends every revocation of an exported record to L1 and relays it. Who runs it and who pays the L1 gas is open. | Contracts and relayer script support it; no service exists (spec O-20) |
| 5 | **Key ceremony**: the Safes, their signers and thresholds, the admin delay, the operational keys, on hardware and with a documented procedure. | Not started (spec O-16) |
| 6 | Chain id 7411 registered; the mainnet chain itself (migration plan §7). | Not started |

Open questions that are not on either list but need the owner's word before the code is frozen are in the specification, §15.2.

### Not built, and not scheduled here

EDSD bridge to Ethereum; a marketplace and revenue split for certificates; attachment of certificates to trade receipts; export to networks other than Ethereum; attestor bond, latency figures, automatic suspension; a timelock on parameters and role grants; a write-off path for an abandoned buyback.

---

## Phase 1 as planned (historical)

What follows is the plan written on the morning of 1 Dec 2026 for step 1. It is kept as a record of what was intended and assumed. Where a sentence says something is "left out", check the status above: the burn, the export and the energy stream were built later the same day.

Phase 1 delivers the PoV core as the foundation of the chain, EDSD with locked balances, and
trade settlement as the first application on top, running on the local devnet and visible in
the explorer. It closes every critical finding of the 30 Nov review except the EDM burn.

### What phase 1 contains

| Area | Spec | Result |
|---|---|---|
| PoV core | §2 P-1…P-18, V-1…V-5 | Generic gate, application spaces, One-Claim ledger, permanent records, revocation |
| EDSD | §7.2 E-1…E-8 | Locked balance in the supplier's wallet, release minus fee, free transfer, redemption |
| Trade settlement | §7.1, §7.3, §7.4 | Orders with fixed schedules, full funding, one-transaction settlement, receipts |
| Fees | §9 F-1…F-5 | Collected in EDSD; cumulative cap on the order total; half set aside for the burn |
| SDK, deploy, demo | — | Sign the new attestation, settle in one transaction, deploy script that wires everything |
| Explorer | review findings | Decodes the new contracts; error handling and unit fixes |
| Devnet tooling | review findings | Safer reset script; database ports closed; broken containers removed |

### What phase 1 left out

- **EDM burn (I-5).** Built later as `BurnReserve` (step 4).
- **Export to other networks (§2.4).** Built later for Ethereum (step 5).
- **EDSD bridge to Ethereum; on-chain holder verification** (D-22; a hook exists, unset). Still not built.
- **Energy stream (§8).** Built later (step 3).
- **Upgradeability, multisig, audit** (D-17). The admin model and pause were built later (step 6); no multisig exists and no audit has started.

### Assumptions made to keep moving

Three decisions were still open when implementation started. All three, and the two noted below the table, were confirmed as built by the project owner on 1 Dec 2026 (spec §14).

| Decision | Default built | Where it lives |
|---|---|---|
| D-24 One-Claim shared or per application | **Both, chosen per schema.** A schema marks its fact type as global (shared ledger; fact type registered by the network and the application allowed for it) or local to the application. EDMA's trade and energy schemas use global. | `Schema.globalFact`, `PoVRegistry.registerFactType`, `setFactTypeApplication` |
| D-4 How the uniqueness key is formed | **Fact + purpose.** Key = hash(scope, fact type, purpose, fact hash). One bill of lading can back ON_BOARD, CUSTOMS and ARRIVAL once each, never the same one twice. Attestors sign the fact hash; type and purpose come from the signed schema. | `IPoVGate.uniquenessKeyFor` |
| D-21 Taking locked EDSD back | **Operator reclaim.** A lock that has not been released can be reclaimed by the operator: its EDSD is burned and the refund is made off-chain, with a reference recorded. | `IEDSD.reclaim`, `TradeSettlement.cancel…` |

Also assumed: a revoked record keeps its uniqueness key (D-23); application registration is by the network admin unless opened (D-25); a failed claim is recorded, not reverted (D-16).

### Design

Shared types and interfaces are written first and are the contract between work streams:
`src/libraries/PoVTypes.sol`, `src/interfaces/*.sol`.

```
        anyone
          │ settle(order, milestone, evidence, attestations)
          ▼
  TradeSettlement ──verify(claim, attestations)──▶ PoVGate ──▶ PoVRegistry   (apps, schemas, attestors)
     (application)                                    │
          │                                           └──────▶ OneClaimLedger (one fact, one record)
          ├── quote ──▶ FeeRouter
          └── release / mintLocked / reclaim ──▶ EDSD
```

### "Done means" of phase 1, and where each item stands

1. The test suite passes, including an invariant suite in which each attack from the review
   (cross-milestone pass, cross-order pass, replay with a new key, stale replay) is attempted
   and rejected. — Recorded as met for the tree of that morning in the earlier version of this plan.
   For the current tree: see `TEST-COUNT` at the top.
2. A fresh devnet has the new contracts deployed and wired by one command. — Observed for the
   earlier contract set only (`deployments/devnet/addresses.json`, 10:38). Not observed for the
   current set.
3. A demo order is funded and settled on the devnet in one transaction per milestone. — A
   `demo-log.json` written at 10:38 exists for the earlier set. Not observed for the current set.
4. The explorer shows the settlement with decoded methods and events. — Not checked.
