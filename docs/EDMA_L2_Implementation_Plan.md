# EDMA L2 — Implementation plan

**Started:** 1 Dec 2026 · **Branch:** `pov-core` (edma-contracts) · **Spec:** `EDMA_L2_Specification.md`, draft 0.5

## Status

As of 1 Dec 2026, about 12:20 EET. Each line was checked by reading the files named. Nothing below was re-run for this status except a compile of `src` (72 Solidity files, successful); the test figure is the last verified one and predates `test/deploy/`.

None of this work is committed. `git status` shows it as changes to the working tree, and `pov-core` points at the same commit as `main`. The state before the rewrite is saved in the git ref `refs/backup/pre-pov-core`.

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

Test suite: 829 passing at last run (1 Dec 2026), `scripts/docker-hardhat.sh --only "src test" -- test`, on an in-process Hardhat network.

What "done" does not mean: nothing in steps 3 to 6 has been observed running on the devnet, the export has never crossed a real L2 → L1 messenger, the burn has only met mock EDM tokens, and no external party has reviewed any of it. The specification's §16 lists the trust assumptions and known limits; §15.3 lists where the code departs from a decision.

### In progress: the integration wave (1 Dec 2026)

Several agents are working in parallel, each on its own files. State of each as read between 12:10 and 12:20 EET (file times in brackets); none was run for this status.

| Stream | State when read |
|---|---|
| Deploy script | `script/Deploy.s.js` and the new `script/lib/deploy.js` (12:06) deploy and wire the whole current set (PoV core with guardian, EDSD, FeeRouter, BurnReserve with a mock EDM unless an address is given, TradeSettlement, the energy contracts with their own PoV application, PoVExporter, and PoVMirror when an L1 RPC and messenger are given). `test/deploy/Deploy.test.js` (12:15) runs the same code in-process. |
| Devnet deployment | `deployments/devnet/addresses.json` (written 10:38) still listed the earlier nine contracts, three of them since retired. A fresh deployment with the new script was not observed. |
| Demo | `script/demo.js` and the new `script/lib/demo.js` (12:11) cover trade, three rejected claims, energy (device, meter window, ETT, one CLE), a buyback with mock EDM, and the export when a mirror exists. `test/deploy/Demo.test.js` (12:15) runs it in-process. |
| Devnet reset | `devnet-reset.sh` in the parent directory (last changed 10:54) resets the chain and deploys the contracts. Not checked against the new deploy script. |
| SDK | `packages/sdk/src` has a new `abis.ts` that includes the energy, burn and export contracts. `packages/sdk/README.md` describes the trade flow only. Not compiled for this status. |
| Explorer | Not read for this status. |
| Documentation | Specification draft 0.5, this plan, `README.md`, `legacy/README.md`. |

The wave is finished when: a fresh devnet has the whole set deployed and wired by one command; the demo runs against it; the explorer shows it; and the full test suite passes on the final tree. None of the four had been observed when this was written.

### Remaining after the wave

1. **Fixes from the internal adversarial review.** The review runs continuously (spec G-4). Its findings on the modules of steps 3 to 6 are to be applied, each with a regression test, before the code is frozen. The specification's §15.3 and §16 are inputs.
2. **Decisions.** The departures in spec §15.3 (GRO granularity, sink instead of burn, CLE programme type, fee values not fixed) and the choices listed in O-14 need the owner's word; O-16 (who holds each key) is needed before any public deployment.
3. **Public testnet on Sepolia, chain id 7410.** Plan: `EDMA_L2_Testnet_Migration_Plan.md`. Not started. It is also the first place the export path can be exercised for real: one full prove-and-finalise cycle takes about four days there. `hardhat.config.js` has no network for 7410 yet.
4. **External audit.** To be booked; starts when the code is frozen; mainnet (chain id 7411) waits for it.
5. **Legal review of EDSD** (spec O-9, O-10): a freely transferable, redeemable dollar token. Not started. It runs separately from the build and can change the design of EDSD.
6. **Not built, and not scheduled here:** EDSD bridge to Ethereum, marketplace and revenue split for certificates, export to networks other than Ethereum, attestor bond, a timelock on parameters.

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
   and rejected. — Met for the tree of that time (458 passing at 10:35 EET) and at the last
   verified run of the current tree (829 passing).
2. A fresh devnet has the new contracts deployed and wired by one command. — Observed for the
   earlier contract set only (`deployments/devnet/addresses.json`, 10:38). Not observed for the
   current set.
3. A demo order is funded and settled on the devnet in one transaction per milestone. — A
   `demo-log.json` written at 10:38 exists for the earlier set. Not observed for the current set.
4. The explorer shows the settlement with decoded methods and events. — Not checked.
