# legacy — the contracts before the PoV-core rewrite

This folder holds the contracts, the test file and the demo scripts that were replaced on
1 Dec 2026 (branch `pov-core`). They are kept for reference only.

- **Not compiled.** Hardhat's source path is `packages/contracts/src`, and
  `scripts/docker-hardhat.sh` copies only `src`, `test` and `script`. Nothing here is built,
  tested or deployed.
- **Do not deploy or import from here.** The files are known to be unsafe (see below).

## What is here

| Path | Content |
|---|---|
| `src/pov/` | Old `PoVGate`, `OneClaimLedger`, `AttestorRegistry`, `RevocationManager` |
| `src/settlement/` | Old `EDSD`, `SettlementController`, `EMT` |
| `src/economics/FeeRouter.sol` | Old fee router |
| `src/economics/EDMBurner.sol`, `src/assets/`, `src/governance/` | `EDMBurner`, `ETT`, `CertificateNFT`, `ParameterStore`, retired later (last section) |
| `test/Assets.test.js` | The tests of `ETT`, `CertificateNFT` and `ParameterStore` |
| `src/interfaces/`, `src/libraries/EdmaTypes.sol` | Old interfaces and shared types |
| `src/demo/DemoSettler.sol` | Helper that made the old two-call settlement work in one transaction |
| `test/EDMA.test.js` | The old test file |
| `script/demo.js`, `script/debug-settlement.js` | The old demo and debugging scripts |

`ETT`, `CertificateNFT`, `ParameterStore` and `EDMBurner` were not part of that rewrite. They
were retired later the same day: see "Retired after the energy and burn modules" at the end.

## Why they were replaced

The 30 Nov 2026 review compared this code with what the protocol is supposed to do. Its
findings are recorded per requirement in `docs/EDMA_L2_Specification.md`, Appendix A.

1. An attestor signed only the order, the milestone and the evidence hash, so the submitter
   chose the schema, role, timestamp and uniqueness key; freshness and One-Claim could be
   bypassed, and the same evidence passed again under a new key (spec P-3, P-5).
2. A gate pass was not bound to what it was issued for: a pass for one order unlocked a
   milestone of any other, and settlement needed two calls that could not both succeed on a
   live chain (spec P-7, P-8, A-6).
3. No money moved: "locked" EDSD was a counter not backed by tokens, fees were calculated but
   never collected, and nothing was burned (spec E-2 to E-5, F-1, F-6).

The replacement is described in the repository `README.md`, in
`docs/EDMA_L2_Specification.md` (draft 0.5) and in `docs/EDMA_L2_Implementation_Plan.md`.

## Snapshot of the state before the change

The complete working tree as it was before the rewrite (committed, staged and unstaged
changes) is saved in the git ref `refs/backup/pre-pov-core`:

```bash
git ls-tree -r --name-only refs/backup/pre-pov-core   # files in the snapshot
git show refs/backup/pre-pov-core:packages/contracts/src/pov/PoVGate.sol
```

The ref is a local ref of this clone. It is not a branch and is not pushed by a normal
`git push`.

## Retired after the energy and burn modules

Four more contracts, with their test file, were moved here on 1 Dec 2026, once the modules that
replace them were in place. They are no longer compiled or tested.
`src/assets/ETT.sol` is superseded by `src/energy/EnergyLedger.sol` (ETT is now a
non-transferable ledger minted only after a PoV PASS, not a token). `src/assets/CertificateNFT.sol`
is superseded by `src/energy/EnergyCertificate.sol` (CLE and GRO certificates with one registry
serial per certificate and permanent retirement). `src/economics/EDMBurner.sol` is superseded by
`src/economics/BurnReserve.sol` (recorded buybacks, a burn cap, a real burn or an unreachable
sink). `src/governance/ParameterStore.sol` was read by no contract; whether the protocol gets a
parameter store at all is an open question, so it is retired from the build, not deleted.
Their tests are in `test/Assets.test.js`.

As read on 1 Dec 2026 at 12:10 EET, `packages/contracts/script/Deploy.s.js` no longer deploys any
of the four. `deployments/devnet/addresses.json` in the working tree still listed `ETT`,
`CertificateNFT` and `ParameterStore` at that time, from a deployment made at 10:38 with the
previous script; those addresses belong to the old, unwired contracts.

Where the replacements differ from what was decided (one GRO certificate per registry serial
instead of one per tonne; bridged EDM moved to a sink instead of destroyed in supply) is listed
in `docs/EDMA_L2_Specification.md`, §15.3.
