# Emergency: a wrong output proposal on L1 (permissioned-proof phase)

**Severity:** SEV-1. **Acts:** the OP Stack **Guardian** of EDMA's chain on Ethereum —
`SuperchainConfig.guardian()`, the `L1_GUARDIAN_ADDRESS` of the launch intent (a Safe on
Sepolia; an EOA in the rehearsal). EDMA deploys its **own** SuperchainConfig (decision D3), so
this is EDMA's key, not Optimism's.
**Drill:** none in Hardhat (the OP contracts are not part of this repository). What was checked,
and how, is in "Verification status" at the end.

## Why it matters

In phase 1 the respected game type is **5** (`SuperPermissionedDisputeGame` 1.1.0 of
op-contracts v9.0.0). Only EDMA's proposer key can create games, and a type-5 game **resolves
DEFENDER_WINS in the transaction that creates it**: it has no claims, no clock and cannot be
challenged (`testnet/README.md` §6.4) [local]. A wrong root (proposer bug, compromised proposer
key) is therefore "won" at once. What stands between it and a forged withdrawal — USDvf minted on
L1, a PoV record or status forged on the mirror, a burn report inflated on the ledger — is:

- `AnchorStateRegistry.isGameClaimValid(<game>)` must be true for the portal to finalize a
  withdrawal against it. It requires the game to be **proper** (registered, not blacklisted, not
  retired, the system not paused), respected, **finalized** (resolved more than
  `AnchorStateRegistry.disputeGameFinalityDelaySeconds()` ago) and DEFENDER_WINS [docs: op-contracts
  v9.0.0 source of `AnchorStateRegistry` 4.0.0];
- a withdrawal also needs `OptimismPortal.proofMaturityDelaySeconds()` after its proof.

With the standard values (finality delay 3.5 days, proof maturity 7 days) a forged withdrawal can
be finalized at the earliest **7 days after the wrong game was created**. Blacklisting is checked
at finalization time, so it stops withdrawals not yet finalized; but **the rule is: blacklist
before the finality delay has passed** (`resolvedAt + disputeGameFinalityDelaySeconds`), because
from then on the game is finalized and anyone can make it the anchor state
(`AnchorStateRegistry.setAnchorState`, open to anyone, needs a valid claim). A blacklist cannot be
undone (there is no un-blacklist function) [docs].

## Detection

Every new game must be checked against EDMA's own node (op-dispute-mon or an equivalent; the
rehearsal ran none — §11 of the rehearsal README): for each `DisputeGameCreated` of
`DisputeGameFactory` (or `DisputeGameFactory.gameAtIndex(<i>)` for `i < DisputeGameFactory.gameCount()`),
compare the game's root for chain 7410 with the super/output root your op-node computes for the
same L2 timestamp. The relayer does this comparison before it proves (`script/relay/relay.js`
stage 1: a game whose recomputed root differs is skipped). Any mismatch is this incident.

## Procedure

1. **Blacklist the game** (Guardian, on L1):
   `AnchorStateRegistry.blacklistDisputeGame(<game address>)`.
   Address of the registry: `OptimismPortal.anchorStateRegistry()` (rehearsal:
   `AnchorStateRegistryProxy` in `.run/config/l1.json`). Repeat for every wrong game.
   Verify: `AnchorStateRegistry.isGameBlacklisted(<game>)` true,
   `AnchorStateRegistry.isGameProper(<game>)` false, `AnchorStateRegistry.isGameClaimValid(<game>)` false.
2. **If the proposer key is compromised or the wrong games are many**, retire every game created
   up to now in one call: `AnchorStateRegistry.updateRetirementTimestamp()` (Guardian). Every game
   with `createdAt <= AnchorStateRegistry.retirementTimestamp()` stops being proper. Consequence:
   **every pending withdrawal must be proven again** against a later game and waits its full
   proof maturity again (USDvf withdrawals, exports, revocations, burn reports). The relayer and
   the keeper re-prove by themselves ("game retired by the AnchorStateRegistry").
3. **Stop the proposer** (it is EDMA's own service): stop op-proposer until the cause is
   understood. Rotating the proposer key needs a new permissioned game implementation registered
   in `DisputeGameFactory` by the L1 owner (an upgrade) — **not rehearsed, no script** (gap).
4. **If withdrawals must stop entirely** while you work: `SuperchainConfig.pause(<identifier>)`
   (Guardian) with `<identifier>` = the chain's ETH lockbox (`OptimismPortal.ethLockbox()`) or
   `address(0)` (every chain using this SuperchainConfig — only EDMA's own chain). While paused,
   proofs, finalizations and messenger relays revert, and `AnchorStateRegistry.paused()` makes every
   game improper. The pause **expires by itself** after `SuperchainConfig.pauseExpiry()` seconds
   (7,884,000 s ≈ 91 days; rehearsal value read on-chain [local]) unless
   `SuperchainConfig.extend(<identifier>)` is called; an expired pause cannot be re-paused without
   `SuperchainConfig.unpause(<identifier>)` first [docs]. **Unlike EDMA's own pauses, the OP
   Guardian both pauses and unpauses.** Effects on EDMA: `emergency-l1-messenger-paused.md`.
5. **Communicate**: integrators of L1EDSD and of the mirror; say which games were blacklisted and
   that withdrawals proven against them must be re-proven.
6. When the proposer is fixed: restart it; new games are proposed; relayer and keeper continue.
   `SuperchainConfig.unpause(<identifier>)` if step 4 was used.

## Undo

A blacklist and a retirement cannot be undone [docs]. A pause is lifted with
`SuperchainConfig.unpause(<identifier>)`.

## Do NOT

- Do not wait for the finality delay "to be sure": once a wrong game is finalized it can become
  the anchor.
- Do not use `AnchorStateRegistry.setRespectedGameType(<type>)` as a fix in phase 1: type 5 is the
  only type with an implementation in this deployment [local: only type 5 has an implementation].

## Verification status

| statement | how it was checked |
| --- | --- |
| registry version 4.0.0, `respectedGameType()` 5, `disputeGameFinalityDelaySeconds()` 6 (rehearsal clock), `retirementTimestamp()`, `paused()`, portal `anchorStateRegistry()`, `guardian()`, `proofMaturityDelaySeconds()` 12, `ethLockbox()`, SuperchainConfig 2.5.0 `guardian()`, `pauseExpiry()` 7,884,000, game 1.1.0 type 5 | `cast call` against the rehearsal L1 (chain 7409, op-contracts v9.0.0), 1 Dec 2026 [local] |
| `blacklistDisputeGame`, `updateRetirementTimestamp`, `setRespectedGameType` succeed from the Guardian and revert `AnchorStateRegistry_Unauthorized` from any other address; `SuperchainConfig.pause(address)` succeeds from the Guardian for `address(0)` and for the lockbox | `eth_call` simulation against the rehearsal's deployed contracts (nothing sent) [local] |
| `isGameBlacklisted`, `isGameProper`, `isGameRespected`, `isGameFinalized`, `isGameClaimValid` exist and answer on a real type-5 game | `cast call` on the rehearsal [local] |
| what `isGameProper` / `isGameClaimValid` check, no un-blacklist, `setAnchorState` open to anyone, pause expiry and `extend`, guardian read through the lockbox | op-contracts v9.0.0 source on GitHub (`AnchorStateRegistry.sol`, `SuperchainConfig.sol`) [docs] |
| a blacklisted game actually blocks a finalization; the portal and messenger report paused after `SuperchainConfig.pause`; the effect of a retirement on the relayer | **not verified** — would need a transaction on a fork of the rehearsal L1 (attempted; the rehearsal chain was down at the time) or on Sepolia |
| the standard 7 d / 3.5 d values on Sepolia | not observed; deployment parameters (`testnet/README.md` §6.4) |
