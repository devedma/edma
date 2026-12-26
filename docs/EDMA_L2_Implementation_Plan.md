# EDMA L2 — Implementation plan

**Started:** 1 Dec 2026 · **Branch:** `pov-core` (edma-contracts) · **Spec:** `EDMA_L2_Specification.md`, draft 0.9

TEST-COUNT: 1910 passing, 4 pending, 0 failing (full run `scripts/docker-hardhat.sh -- test`, 3 Dec 2026, on the tree with the guide readers' fixes of D-31 and SDK 0.7.0; the 3 new pending are the SDK's devnet-only tests, `test/sdk/Devnet.test.js`, which run with `--devnet --network edma_devnet`; 1873 passing, 1 pending before it, on the tree with the reference hardening of D-29; 1755 before it, on the tree with the message gas floors of D-27, the keeper's two classes of work of D-28 and the Transaction Builder checks; 1733 before these two).

(The line above is the lead's to amend after the full run of the final tree: `scripts/docker-hardhat.sh --only "src test script" -- test`. No other total is stated in this plan. The operations drills in `test/ops/` were being written while this was written and may not be in that figure.)

## Status at the end of 1 Dec 2026

Every line was checked by reading the files named, between 20:40 and 21:00 EET. Nothing was run for this status; where a run is reported, the file that records it is named.

Where the work is: three internal review rounds are done and their fixes are in the contracts; the bridge tokens, the revocation keeper and the relayer for the current OP Stack release are built; the devnet runs the current contracts with the bridge tokens; the testnet launch was rehearsed end to end on the final tree. Operations material (monitoring, public RPC configuration, runbooks with drills) was being written when this was written. What remains needs the owner's items (below), an external audit and a public network.

Git: commit `b2d58d7` on branch `pov-core` holds the state after the first review's fixes. Everything since — the second and third reviews' fixes, `src/bridge`, `script/keeper`, `script/bridge`, the relayer's support for op-contracts v9, `testnet/`, `ops/`, `test/review2`, `test/review3`, `test/bridge`, `test/keeper`, `test/ops`, SDK 0.5.0, the documents — is uncommitted in the working tree as read. Commit `d5a5534` is the state before the first review's fixes; the state before the rewrite is in the git ref `refs/backup/pre-pov-core`.

### Done (code and tests in the working tree)

| Step | What | Where |
|---|---|---|
| 1. PoV core, USDvf, trade settlement, fees | Generic gate, application spaces, One-Claim ledger, records, revocation; USDvf with locked balances and redemption; orders settled one transaction per milestone; fee calculation | `src/pov`, `src/settlement`, `src/economics/FeeRouter.sol`; `test/pov`, `test/settlement`, `test/economics/FeeRouter.test.js`, `test/invariants/SecurityRegression.test.js` |
| 2. First hardening | Immutable schemas; allow-list for shared fact types; no USDvf into the token contract (spec P-19, P-20, E-10) | same files |
| 3. Energy stream | Devices, meter windows through PoV, ETT ledger, CLE and GRO certificates, serial binding through PoV, retirement | `src/energy`; `test/energy` |
| 4. Buyback and burn | `BurnReserve` with recorded buybacks, limits on the operator, the 400M cap, the sink | `src/economics/BurnReserve.sol`; `test/economics/BurnReserve.test.js` |
| 5. Export to Ethereum | `PoVExporter` (L2), `PoVMirror` (L1), an example L1 escrow, a mock messenger | `src/export`; `test/export` |
| 6. Second hardening | Fact-type check at every verification; record with `attestorsHash` and `RECORD_VERSION`; gate pause and guardian; two-step application transfer; default admin with delay and pause; receipts rebuilt from state | `src/pov`, `src/settlement`; `test/settlement/SettleGas.test.js` |
| 7. Old contracts retired | `ETT`, `CertificateNFT`, `EDMBurner`, `ParameterStore` and the pre-rewrite contracts are in `packages/contracts/legacy/`, not compiled | `legacy/README.md` |
| 8. Relayer for the export and the bridges | Proves and finalises L2 → L1 messages on both generations of the OP Stack L1 contracts (October 2024 on the devnet, op-contracts v9.0.0 with super-root games on the rehearsal chain); `--all-pending` from the exporter, the USDvf bridge and `L2EDM` burn reports; checks the mirror against the gate and `L1EDSD` supply against the escrow | `script/relay/`; `test/relay/relay.test.js`, `test/relay/generations.test.js`; spec §2.4.6 |
| 9. First internal review and its fixes | Three reviews (PoV core and export, money, energy); every finding fixed or accepted, each with a regression test | spec §17.1–17.3 |
| 10. Adaptation to those fixes | Deploy and demo scripts, SDK, explorer; committed as `b2d58d7` | `script/`, `packages/sdk`, the explorer repository |
| 11. Second internal review and its fixes | Findings L-1 to L-6, I-1 to I-3 and two concerns | spec §17.4; `test/review2/01…08` |
| 12. Bridge tokens | `L1EDSD`, `L2EDM`, `L1EDMBurnLedger`; deploy scripts with rails, and the same deployment inside the main deploy flow (`script/lib/bridge.js`) | `src/bridge`; `test/bridge`, `test/deploy/Bridge.test.js`; `script/bridge/`; spec §7.5, §9.2 |
| 13. Revocation keeper | Carries revocations of exported records to L1 with no privileged role; optionally reports `L2EDM` burns and watches the USDvf bridge; health, metrics, budget rails | `script/keeper/`; `test/keeper` (lib, chain, bridge); spec §2.4.7 |
| 14. Third internal review and its fixes | Four findings and one concern: a retired controller can never get its role back and a burned lock no longer blocks an order (`ControllerRetired`, `E_LOCK_RECLAIMED`); serial format per registry (`setRegistryFormat`); the mirror fails closed on ambiguous same-block records; system contracts refused as suppliers (`SupplierNotAllowed`); the burn ledger's deployment constraint documented | spec §17.5; `test/review3/01…06` |
| 15. Devnet on the current contracts | `devnet/devnet-reset.sh --demo --relay` redeployed the current set with the bridge tokens in one deployment run at L2 block 207 (285 wiring checks), ran the demo (34 checks) and the 16-attestor export (5), and relayed nine messages to L1 — three records, three attestor lists, a revocation, a USDvf withdrawal and a burn report — with the mirror equal to the gate and `L1EDSD` supply equal to the escrow; an independent read-only check of L1 against L2 by the deploy work stream reported all OK | `deployments/devnet/` (`addresses.json`, `demo-log.json`, `relay-output.txt`); `devnet/README.md`; spec §2.4.6, §12.1 |
| 16. Rehearsal of the testnet launch, final tree | `bash testnet/scripts/run-all.sh` from nothing (20:03–20:28 EET): chain 7410 with op-deployer v0.9.0 / op-contracts v9.0.0, the EDMA deployment with every rail on (210 checks, a 2-of-3 Safe as admin, separate operator and redeemer, the deployer retiring), hand-over, and a smoke test covering trade, energy, a 16-attestor export, USDvf both ways with `L1EDSD`, an `L2EDM` burn in supply, the relayer without a shim and the keeper's revocation (92–93 s) and burn report; L1 gas of every message type measured against the exporter's floors; also passed in fork mode against a Sepolia fork | `testnet/` (README sections 4, 5, 8.1); spec §2.4.6; migration plan §9.7 |
| 17. SDK 0.5.0 and explorer | SDK clients for the bridge tokens and the third review's additions; explorer decoding the bridge tokens and the escrow, with a live check against a deployment | `packages/sdk/README.md`; `edma-explorer/README.md` |

What "done" does not mean. No external party has reviewed any of it; the internal reviews do not replace the external audit. Nothing has run on a public network: every run named above was on the local devnet or on the rehearsal chain, with public or throw-away keys and withdrawal clocks of seconds (on purpose: with the standard values no L2→L1 leg could finish in a run). No real EDM has been bridged or burned. No finding or test of the third review concerns the keeper or the relayer. The specification's §16 lists the trust assumptions and known limits, §17 the reviews, §15.3 where the code departs from a decision.

### Running at the end of the day: operations preparation

Being written by another work stream while this plan was written; described as listed at 20:56 EET, not read in detail and not run for this plan:

| What | Where | As listed |
|---|---|---|
| Monitoring | `ops/monitoring/` | Prometheus configuration with alert rules, thresholds and rule unit tests; Alertmanager with a template; a blackbox probe; Grafana dashboards (chain health, keeper, operator balances, protocol) and a script that builds them; an EDMA chain exporter (Node) with tests and fixtures from the devnet and the rehearsal; a Compose file |
| Public RPC configuration | `ops/rpc/` | an nginx configuration, a Compose file, an example environment and a test set-up |
| Runbooks | `ops/runbooks/` | a README; one page per alert; emergency procedures (pause, chain, attestor, guardian, operator and admin-Safe compromise, retired controller, stuck funds, L1 messenger paused, wrong output proposal); routine procedures (attestors and schemas, buyback, energy, export and mirror, fee terms, orders and redemptions, role rotation, weekly checks) |
| Drills | `packages/contracts/test/ops/` | seven drill files and a meta-test that checks the runbooks against the compiled ABIs; Hardhat tests that perform the procedures on the contracts as the deploy script builds them in production shape (separate admin, delay, operator, redeemer, guardian; mock messenger; mock EDM) |

None of it has been run against the rehearsal chain or a public network as far as the files record.

### Before the public testnet (Sepolia, chain id 7410)

Plan: `EDMA_L2_Testnet_Migration_Plan.md` (§9.7 lists the launch commands as rehearsed). The public network has not been started. Nothing below can be done by the project without the owner's items.

**To be provided or decided by the owner:**

| # | Item | Why it blocks |
|---|---|---|
| 1 | A hosting VM | runs the sequencer, replica, batcher, proposer, monitoring, explorer, keeper (migration plan H2) |
| 2 | An L1 provider: Sepolia execution RPC and beacon API | the chain cannot derive or post without it (H3) |
| 3 | Safes: on Sepolia for the rollup's L1 contracts and for `L1EDSD`; on the L2 for the protocol contracts (the rehearsal showed how a Safe is created on a fresh L2) | owners of everything (H4; spec D-17, O-16) |
| 4 | Operational keys: batcher, proposer, challenger, sequencer signer; for the protocol an operator, a redeemer and a guardian that are not the deployer; a guardian for `L1EDSD`; a key for the keeper | hot keys of the chain and of the protocol (H5, H14, H17) |
| 5 | Sepolia ETH. The rehearsal measured the launch at 53.3 M L1 gas on Sepolia's state; operation and blobs, not measured, drive the rest | deployment and the first weeks (H9) |
| 6 | A domain and DNS records | RPC, explorer, bridge (H11, D12) |
| 7 | **The withdrawal delays (migration plan D5), before the bootstrap.** With op-deployer v0.9.0 they are set by `bootstrap implementations` and cannot be changed afterwards without new implementations: 7 days with standard values, or deliberately shorter values for the testnet (spec O-31) | every export, revocation and token withdrawal takes this long; the verification schedule depends on it |
| 8 | **The facts about the EDM token on Ethereum** (spec O-26) and with them burn option 1 (built) or 3 (O-28) | `L2EDM` is immutable once deployed |
| 9 | ~~Name and symbol of USDvf on Ethereum~~ **decided 2 Dec 2026** (spec D-26): "USD Verified (bridged)", symbol "USDvf", to be passed as `L1_EDSD_NAME` / `L1_EDSD_SYMBOL`. Still to give: the name and symbol of EDM on L2 (spec O-27) | constructor arguments that cannot be changed |
| 10 | The values the deployment needs: admin delay (at most 30 days); the reserve's price bound, period cap and length — **the defaults (10,000 USDvf) make the smallest buyback 156.25 USDvf, 62.5 times the 2.5 USDvf one 1,000 USDvf order sends to the reserve, so the reserve must accumulate the fees of about 63 such orders before the first buyback: are these the limits wanted?** (spec O-12); allowed registries and energy programmes, and **a serial format for each registry before its first serial** (O-32, O-14) | the deploy script refuses a public deployment without several of them; a registry format is locked after its first serial |
| 11 | Who operates the keeper (revocations and burn reports) and who pays (spec O-20); whether one guardian key for all pauses is wanted (O-16); whether a paused `L1EDSD` should block mints (O-29); **the procedure for `L1EDSD`'s pauser** — as read at 20:50 EET the scripts grant it to the guardian at deployment and hand the admin role to the L1 Safe in two steps, which the Safe must accept (O-30) | operation from day one; O-29 is a contract change if the answer is no |

**To be done by the project:**

1. Commit the working tree (the lead) after the full run.
2. Test and rehearse the `L1EDSD` pauser change of 20:46–20:48 EET (spec O-30): `test/bridge/Deploy.test.js`, `test/deploy/`, and a rehearsal run of step 5d.
3. Finish the operations material above and run each runbook once on the rehearsal chain by someone who did not write it (migration plan stream H).
4. Register chain id 7410 in `ethereum-lists/chains` as soon as the testnet RPC is public (entries prepared in `testnet/chain-registration/`).
5. Decide who approves attestors and registers purposes for the shared fact types, and by what process, including "revoke, do not lift" for a key that may be compromised (spec O-23, §2.2.7).
6. What the rehearsal could not cover (`testnet/README.md` §11): Sepolia itself, blobs and a blob archiver, the standard withdrawal clocks, Safes as L1 owners and the aliased L2 owner, KMS and op-signer, op-dispute-mon and blacklisting a wrong proposal, a replica and the public RPC, Blockscout as a rollup explorer, monitoring and backups on a running chain, an ETH withdrawal, bridging `L2EDM` back, the replay of a failed message on v9, a Linux host.
7. On Sepolia: the verification plan (migration plan §6), with real delays.
8. Phase 2 of the migration plan (a permissionless game), not rehearsed.

### Before mainnet (chain id 7411)

| # | Item | State |
|---|---|---|
| 1 | **External audit.** To be booked; starts when the code is frozen; mainnet waits for it. The internal reviews of 1 Dec 2026 do not replace it. | Not booked, not started |
| 2 | **Legal classification of USDvf** (a freely transferable, redeemable dollar token, also representable on Ethereum) **and reserves reporting.** Runs separately from the build and can change the design of USDvf. | Not started (spec O-9, O-10) |
| 3 | **EDM burn visible on Ethereum.** Built and run on the devnet and the rehearsal chain with a stand-in L1 token (option 1). Remaining: the owner's choice after the facts about the L1 token, and the deployment against the real EDM. | Built; choice and deployment open (spec O-26, O-28) |
| 4 | **Keeper for revocations and burn reports, operated.** The service exists and ran on both local chains. Remaining: an operator, a funded key, alerts, and a stated promise to L1 consumers. | Built; operated by nobody (spec O-20) |
| 5 | **Key ceremony**: the Safes on both chains, their signers and thresholds, the admin delay, the operational keys, on hardware and with a documented procedure. | Not started (spec O-16) |
| 6 | Chain id 7411 registered (entry prepared); the mainnet chain itself (migration plan §7), with permissionless proofs live before launch. | Not started |
| 7 | The testnet run through at least two full withdrawal cycles with the configuration mainnet will use. | Not started |

Open questions that are not on either list but need the owner's word before the code is frozen are in the specification, §15.2.

### Not built, and not scheduled here

A marketplace and revenue split for certificates; attachment of certificates to trade receipts; export to networks other than Ethereum; attestor bond, latency figures, automatic suspension; a timelock on parameters and role grants; a write-off path for an abandoned buyback; a bridge page for users; burn options 2 and 3.

---

## Phase 1 as planned (historical)

What follows is the plan written on the morning of 1 Dec 2026 for step 1. It is kept as a record of what was intended and assumed. Where a sentence says something is "left out", check the status above: the burn, the export and the energy stream were built later the same day.

Phase 1 delivers the PoV core as the foundation of the chain, USDvf with locked balances, and
trade settlement as the first application on top, running on the local devnet and visible in
the explorer. It closes every critical finding of the 30 Nov review except the EDM burn.

### What phase 1 contains

| Area | Spec | Result |
|---|---|---|
| PoV core | §2 P-1…P-18, V-1…V-5 | Generic gate, application spaces, One-Claim ledger, permanent records, revocation |
| USDvf | §7.2 E-1…E-8 | Locked balance in the supplier's wallet, release minus fee, free transfer, redemption |
| Trade settlement | §7.1, §7.3, §7.4 | Orders with fixed schedules, full funding, one-transaction settlement, receipts |
| Fees | §9 F-1…F-5 | Collected in USDvf; cumulative cap on the order total; half set aside for the burn |
| SDK, deploy, demo | — | Sign the new attestation, settle in one transaction, deploy script that wires everything |
| Explorer | review findings | Decodes the new contracts; error handling and unit fixes |
| Devnet tooling | review findings | Safer reset script; database ports closed; broken containers removed |

### What phase 1 left out

- **EDM burn (I-5).** Built later as `BurnReserve` (step 4).
- **Export to other networks (§2.4).** Built later for Ethereum (step 5).
- **USDvf bridge to Ethereum; on-chain holder verification** (D-22; a hook exists, unset). The token for the standard bridge was built later (step 12); on-chain holder verification is still not built, by decision.
- **Energy stream (§8).** Built later (step 3).
- **Upgradeability, multisig, audit** (D-17). The admin model and pause were built later (step 6); no multisig with real owners exists and no audit has started.

### Assumptions made to keep moving

Three decisions were still open when implementation started. All three, and the two noted below the table, were confirmed as built by the project owner on 1 Dec 2026 (spec §14).

| Decision | Default built | Where it lives |
|---|---|---|
| D-24 One-Claim shared or per application | **Both, chosen per schema.** A schema marks its fact type as global (shared ledger; fact type registered by the network and the application allowed for it) or local to the application. EDMA's trade and energy schemas use global. | `Schema.globalFact`, `PoVRegistry.registerFactType`, `setFactTypeApplication` |
| D-4 How the uniqueness key is formed | **Fact + purpose.** Key = hash(scope, fact type, purpose, fact hash). One bill of lading can back ON_BOARD, CUSTOMS and ARRIVAL once each, never the same one twice. Attestors sign the fact hash; type and purpose come from the signed schema. | `IPoVGate.uniquenessKeyFor` |
| D-21 Taking locked USDvf back | **Operator reclaim.** A lock that has not been released can be reclaimed by the operator: its USDvf is burned and the refund is made off-chain, with a reference recorded. | `IEDSD.reclaim`, `TradeSettlement.cancel…` |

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
2. A fresh devnet has the new contracts deployed and wired by one command. — Met for the
   current set: `devnet/devnet-reset.sh --demo --relay`, deployment at L2 block 207 with the
   bridge tokens, 285 wiring checks (`deployments/devnet/addresses.json`, 17:41 UTC).
3. A demo order is funded and settled on the devnet in one transaction per milestone. — Met for
   the current set: `deployments/devnet/demo-log.json` (17:48 UTC), 34 checks passed.
4. The explorer shows the settlement with decoded methods and events. — Not checked for this plan; the explorer's `live-check` is the tool for it (`edma-explorer/README.md`).
