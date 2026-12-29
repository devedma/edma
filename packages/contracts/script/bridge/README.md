# EDMA bridge tokens: USDvf to Ethereum, EDM to EDMA L2

Both tokens cross through the rollup's own (canonical) OP Stack `StandardBridge`. Nothing here
is a bridge: these are the two token contracts the standard bridge needs, one small L1 ledger,
the scripts that deploy them, and a proof on the local devnet's real bridge contracts.

| Contract | Chain | What it is |
|---|---|---|
| `src/bridge/L1EDSD.sol` | Ethereum | USDvf on Ethereum. Minted and burned only by the `L1StandardBridge`; pausable by a guardian. |
| `src/bridge/L2EDM.sol` | EDMA L2 | EDM on L2. Minted and burned by the `L2StandardBridge` like any bridged token, plus `burn(uint256)` / `burnFrom` for holders. |
| `src/bridge/L1EDMBurnLedger.sol` | Ethereum | Receives `L2EDM.totalBurned` through the rollup's messenger; publishes `EDM.totalSupply() − burnedOnL2`. |

Nothing that already exists was changed. `EDSD` and `BurnReserve` work with these contracts as
they are (proved in `test/bridge`).

## 1. How USDvf crosses (Part A)

**Not at launch: USDvf is a closed loop (decision D-30, 2 Dec 2026).** `EDSD` is deployed closed
(`transfersOpen() == false`): it can be received only by participants its default admin admits,
and the `L2StandardBridge` — an OP Stack predeploy — can never be one (`ParticipantNotAllowed`).
So while closed every bridge-out reverts `RecipientNotParticipant(L2StandardBridge)` inside the
bridge call, and **L1EDSD is not deployed**: `script/Deploy.s.js` deploys it only with
`EDSD_TRANSFERS=open`, and `deploy-l1-edsd.js` (`deployL1EDSD`) refuses while closed ("USDvf is
closed (D-30): the admin must call openTransfers() first"). The EDM leg (Part B) does not depend
on it. **Opening later:** the admin of the `EDSD` contract calls `openTransfers()` (one-way,
`TransfersOpened`), then `deploy-l1-edsd.js` deploys L1EDSD; from then on everything below
applies.

USDvf is native on L2, so the standard bridge works "backwards":

- **L2 → L1.** The holder approves the `L2StandardBridge` (`0x4200…0010`) and calls
  `bridgeERC20(EDSD, L1EDSD, amount, minGasLimit, "")` or `bridgeERC20To(…, to, …)`. The bridge
  takes the USDvf with `transferFrom` and keeps it (`deposits[EDSD][L1EDSD]`). The withdrawal
  must then be proven and finalized on Ethereum (anyone can; see `script/relay`), which makes
  the `L1StandardBridge` call `L1EDSD.mint(to, amount)`.
- **L1 → L2.** The holder calls `bridgeERC20[To](L1EDSD, EDSD, …)` on the `L1StandardBridge`.
  No approval: the bridge burns L1EDSD from its caller. A minute or two later the
  `L2StandardBridge` transfers the escrowed USDvf to the recipient.

USDvf's own rules apply unchanged, because the bridge moves USDvf with an ordinary
`transferFrom` / `transfer`:

- **Locked USDvf cannot be bridged.** An amount above the free balance reverts in `EDSD`
  (`InsufficientFreeBalance`), inside the bridge call.
- **USDvf paused: bridging out stops** (`EnforcedPause`).
- **USDvf paused when a deposit from L1 lands:** the transfer out of the escrow reverts, the
  `L2CrossDomainMessenger` records the message as failed, and anyone can replay it after the
  unpause by calling `relayMessage` on the L2 messenger with the same six arguments. Nothing
  is lost; the USDvf waits in the escrow.
- **L1EDSD paused when a withdrawal is finalized:** the mint reverts, the
  `L1CrossDomainMessenger` records the message as failed, same replay after the unpause.
- **L1EDSD paused:** bridging back cannot start (the burn reverts on L1).

### Custom token or factory token?

The L1 `OptimismMintableERC20Factory` can create the L1 representation with 6 decimals
(`createOptimismMintableERC20WithDecimals`, present in the October 2024 checkout the devnet runs
and in current releases). **Recommended: the custom `L1EDSD`, not the factory token**, because:

- the factory token has no pause and no admin at all. A dollar token on Ethereum that nobody
  can stop during an incident on L2 (a compromised controller minting free USDvf and bridging it
  out) was not acceptable under D-17 (multisig + pause);
- the factory token gives Permit2 an unlimited allowance over every holder's balance
  (`allowance()` returns `type(uint256).max` for the Permit2 address). `L1EDSD` does not;
- name and symbol are fixed by whoever calls the factory first with those arguments; with
  `L1EDSD` they are the owner's constructor arguments.

What is given up: block explorers and bridge UIs recognise a factory token automatically; a
custom token has to be listed (token list entry naming both addresses).

### Redemption and compliance

- L1EDSD has no redemption. **To redeem, bridge back to EDMA L2, then `EDSD.requestRedemption`.**
  KYC stays where it is: off-chain, at redemption (D-22).
- Holding and transferring L1EDSD is unrestricted, exactly as free USDvf on L2. There is **no
  blocklist or freeze of a single holder** in USDvf today, so there is nothing of that kind to
  bypass through Ethereum. If one is ever added to USDvf, it must be added to `L1EDSD` as well
  (a new L1 token), and a frozen L2 holder who had already bridged out would be beyond it.
- The optional holder-verifier hook of USDvf is checked only in `requestRedemption`. It does not
  apply to transfers, and so not to bridging, in either direction.
- For reserves and legal: bridging does not mint or burn USDvf. **USDvf total supply on L2 is the
  whole supply**; the part that circulates on Ethereum is the USDvf held by the
  `L2StandardBridge` for the pair, `L2StandardBridge.deposits(EDSD, L1EDSD)`, and equals
  `L1EDSD.totalSupply()` once every message in transit has been delivered. Reserves back
  `EDSD.totalSupply()`; L1EDSD must never be added to it.
- The escrowed USDvf cannot be redeemed, reclaimed or moved by any EDMA role. It can be released
  only by the L2 bridge on a message from the L1 bridge. It follows that the L1 supply is as
  trustworthy as the rollup's bridge contracts and the key that can upgrade them.

### Hazards of the standard bridge (not specific to USDvf; integrators must know)

- **A wrong `_remoteToken` on L2 strands the funds.** For a native token the L2 bridge does not
  check the L1 address the user passes. USDvf bridged out with any address other than L1EDSD is
  escrowed under another pair and can never be released. Always pass the published L1EDSD address.
- **Bridging back to an address `EDSD` refuses** (the EDSD contract itself, or the zero address)
  burns the L1EDSD and can never land on L2. Bridging out to the zero address likewise can
  never be minted on L1. The bridge checks no recipient.
- `L2StandardBridge.withdraw` / `withdrawTo` (the legacy functions) do **not** work for USDvf;
  use `bridgeERC20` / `bridgeERC20To`.
- `bridgeERC20` is refused when called by a contract; contracts and Safes use `bridgeERC20To`.
- Anyone can create another L1 token whose remote is `EDSD`. It has its own escrow account in the
  bridge and cannot touch L1EDSD's; it is simply not USDvf. Publish the one address.
- Use a `minGasLimit` of **450,000 to Ethereum** and 200,000 to EDMA L2 (`BRIDGE_GAS_LIMIT` /
  `DEPOSIT_GAS_LIMIT` in `lib.js`, the SDK's `DEFAULT_BRIDGE_GAS_LIMIT` /
  `DEFAULT_DEPOSIT_GAS_LIMIT`). On Ethereum after the Amsterdam fork (EIP-8037, live on Sepolia
  since 6 Oct 2026) the L1 bridge's finalize call, including the first mint of `L1EDSD` to a new
  holder, used 275,802 gas (93,999 on the pre-Amsterdam devnet); 450,000 = 1.63 × that (spec
  D-27). A message to Ethereum below what its target needs fails on L1 and must be replayed. The
  L2 does not reprice state, and every unit of a deposit's gas limit is paid on L1 (the portal's
  resource metering), so deposits keep 200,000.

## 2. How EDM crosses, and what a burn on L2 means (Part B)

EDM is native on Ethereum. `L2EDM` is its L2 representation: deposit on L1 with `approve` +
`bridgeERC20To(EDM, L2EDM, …)`, withdraw on L2 with `bridgeERC20[To]` or the legacy
`withdraw[To]`. On top of that a holder can call `burn(uint256)` / `burnFrom`, which is what
`BurnReserve` tries first; with `L2EDM` the reserve's close burns in supply and its sink stays
empty (no change to `BurnReserve`).

**The consequence, not hidden:** each EDM burned on L2 leaves one EDM in the `L1StandardBridge`
escrow that no withdrawal can ever claim. EDM that can circulate falls; Ethereum's
`EDM.totalSupply()` does not.

    L1StandardBridge.deposits(EDM, L2EDM)  ==  L2EDM.totalSupply()  +  L2EDM.totalBurned()   (+ in transit)

### The options

1. **Accept escrow-locked as burned, and publish it (built).** `L2EDM.totalBurned()` on L2;
   `reportBurned` sends the counter through the `L2CrossDomainMessenger` to `L1EDMBurnLedger`,
   which accepts it only from the L1 messenger relaying a message of L2EDM, refuses a value
   above the escrow, and exposes `burnedOnL2()` and `effectiveTotalSupply()`.
   + Works with any L1 EDM, including one with no burn function. Nothing new to trust: only the
     canonical bridge and messenger. No L1 transaction is needed for a burn to be final on L2.
   − `totalSupply()` on Ethereum still reads 500M. Explorers and data sites show that figure
     unless they are told to subtract the ledger (or the bridge's balance). "For ever" rests on
     the `L1StandardBridge` proxy not being upgraded to release the escrow.
2. **A custom bridge pair for EDM** whose L1 side holds the escrow and burns on a proven L2 burn
   message.
   + L1 `totalSupply()` really falls.
   − Needs L1 EDM to have a public `burn`. A second bridge to write, audit and operate; a
     second escrow holding all bridged EDM under EDMA's own code; no bridge UI or indexer knows
     it; EDM already bridged through the standard bridge would be a different L2 token.
3. **Burn by withdrawal (standard bridge, found during this work).** `L2EDM.burn` would not
   destroy the tokens locally but withdraw them through the standard bridge to a small L1
   contract (`L1EDMBurner`) that calls `EDM.burn`. The L2 supply falls at once (the bridge burns
   the L2 tokens), and after the withdrawal is finalized the L1 supply falls too.
   + L1 `totalSupply()` really falls, with the canonical bridge only.
   − Needs L1 EDM to have a public `burn` (otherwise the burner is just a sink on L1). Every
     burn costs a prove + finalize on Ethereum (about 500,000 gas, paid by whoever relays) and
     is complete on L1 only after the rollup's withdrawal delay; if nobody finalizes, it
     degrades to option 1.
4. **Change the L1 token** so that its `totalSupply()` subtracts the ledger. Only possible if L1
   EDM is upgradeable or not yet final; it is deployed, so this is listed for completeness.

**Recommendation: option 1 now**, because it is the only one that does not depend on a fact
this repository does not contain — whether EDM on Ethereum can be burned by a holder. If it
can, option 3 is the better end state and should replace option 1 **before** `L2EDM` is
deployed on a public network (the token is immutable; it is a change of about 40 lines in
`L2EDM.burn` plus the `L1EDMBurner`). `deploy-edm.js` prints whether the L1 token's bytecode
contains the `burn(uint256)` selector, as a first hint.

**What must be known about EDM on Ethereum** (spec §5 and O-26: a fixed supply of 500M) before a
public deployment: is `burn(uint256)` public (option 3)? 18 decimals (BurnReserve requires it)?
no fee on transfer, no rebasing (the standard bridge does not support them)? is it a proxy,
and who can upgrade, mint, pause or blacklist (a blacklisted or paused bridge address would
freeze every deposit and withdrawal)?

### EDM on Ethereum, as read on 29 Dec 2026 — and the test EDM of the testnet

The questions above have answers now. The contract `EDMA` at
`0xf6fb036ca17ceeb345fe39dfb132d1d80ab45029` (source verified, MIT, solc 0.8.20; read from the
public verification service and from the chain, nothing sent):

- **18 decimals, 500,000,000 minted once to the deployer, no mint function**; not a proxy, not
  upgradeable; no pause, no blacklist, no fee on transfer, no rebase. `totalSupply()` read
  500,000,000: nothing has been burned.
- **`burn(uint256)` is public.** It lowers the caller's balance and `totalSupply()` and emits
  `Burned(from, amount)`, **not** `Transfer(from, address(0), amount)`.
- An **owner** (one-step `transferOwnership`) can name the presale address, end the presale once,
  exclude addresses from the vesting check and recover ETH or other tokens sent to the token
  contract. It cannot stop or seize a holder's or the bridge's tokens.
- A **presale lock**: tokens sent by the presale address with `transferAndVest` are locked in
  the recipient's wallet; nothing unlocks while the presale is active (it still **was active** on
  that day), then 20 % when it ends and 20 % every 90 days.

What follows for the bridge (details in the header of `src/bridge/test/SepoliaTestEDM.sol`):
locked tokens cannot be deposited (the bridge's `transferFrom` reverts); a burn on L1 is not a
`Transfer`, so supply must be read from `totalSupply()` (as `L1EDMBurnLedger` does);
`transferFrom` lowers even an unlimited allowance; there is no ERC-165, which the bridge reads as
"not bridge-mintable" — correct. Nothing in it stops the standard bridge.

`burn(uint256)` being public means option 3 would be possible. **The decision in force is option
1: EDM is locked in the bridge on L1 and never burned there**; the recommendation of the
paragraph above ("option 3 … should replace option 1") is superseded by that decision.

**The test EDM.** Sepolia has no EDM. `src/bridge/test/SepoliaTestEDM.sol` is a port of the
contract above, function for function, named "EDMA Test Token (Sepolia, no value)" / `tEDM`.
`deploy-test-edm.js` (`deployTestL1Edm` in `lib.js`) deploys it with a plain CREATE, sends the
whole supply to `TEST_EDM_HOLDER_ADDRESS` and the ownership to `TEST_EDM_OWNER_ADDRESS`, and
records it as `testEdm` in `bridge-addresses.json`; its address is then `L1_EDM_ADDRESS` of
`deploy-edm.js`. Refused: chain 1 always; on any L1 that is not local, a missing key, owner or
holder, and the deployer as either. `StandInL1EDM` (no burn, no lock) remains what the tests and
the rehearsal's local L1 use; `script/bridge` still refuses it on a public network. Not measured
yet: the L1 gas of a finalized EDM withdrawal with this token on an Amsterdam L1 (the 450,000
`minGasLimit` was sized on `L1EDSD`'s mint).

## 3. Deploying

Everything runs in Docker (`scripts/docker-hardhat.sh`, from `edma-contracts/`). `--network` is
the **L2**; the L1 comes from `EDMA_L1_RPC_URL`. Each script checks both chains first (the L1
bridge proxy is paired with this L2's bridge; the tokens have the expected decimals and are
native where they must be), deploys, reads everything back, and writes
`bridge-addresses.json` into `--out`.

    # devnet
    scripts/docker-hardhat.sh --devnet --out <dir> --only "src script" \
        --env EDMA_L1_RPC_URL=http://l1:8545 --env L1_STANDARD_BRIDGE=<L1StandardBridgeProxy> \
        -- run script/bridge/deploy-l1-edsd.js --network edma_devnet
    scripts/docker-hardhat.sh --devnet --out <dir> --only "src script" \
        --env EDMA_L1_RPC_URL=http://l1:8545 --env L1_STANDARD_BRIDGE=<L1StandardBridgeProxy> \
        -- run script/bridge/deploy-edm.js --network edma_devnet

| Variable | For | Meaning |
|---|---|---|
| `EDMA_L1_RPC_URL` | both | RPC of the L1. Required. |
| `L1_STANDARD_BRIDGE` | both | The rollup's `L1StandardBridge` **proxy** on L1. Required. |
| `EDMA_L1_DEPLOYER_KEY` | both | Pays on L1. Required on a public network (local: dev account `BRIDGE_DEV_INDEX`, default 27). |
| `BRIDGE_L2_DEPLOYER_KEY` | EDM | Pays on L2. Same rule. |
| `EDSD_ADDRESS` | USDvf | USDvf on L2 (default: the deployment file of the network). Must be **open** (`transfersOpen()`, D-30): while it is closed the script refuses before sending anything. |
| `L1_EDSD_NAME`, `L1_EDSD_SYMBOL` | USDvf | Name and symbol on Ethereum. Local default (devnet, rehearsal): "USD Verified (bridged)" / "USDvf". Required on a public network, where they must be given explicitly as the owner decided them (spec D-26): `L1_EDSD_NAME="USD Verified (bridged)"`, `L1_EDSD_SYMBOL="USDvf"`. |
| `ADMIN_ADDRESS` | USDvf | Final default admin of L1EDSD **on Ethereum** (default: the deployer). When it is not the deployer, the deployer is the first admin and starts the two-step hand-over to it; it must call `acceptDefaultAdminTransfer()` on L1 after `ADMIN_DELAY` (printed as STILL TO DO). |
| `ADMIN_DELAY` | USDvf | Seconds a handover of the admin must wait. |
| `GUARDIAN_ADDRESS` | USDvf | Gets `PAUSER_ROLE`, granted by the deployer in the same run whoever the admin is. **Required on every network**; must not be the deployer when the admin is handed over. The run fails if L1EDSD ends without this pauser. |
| `ALLOW_EOA_ADMIN` | USDvf | `1`: accept an admin without code on a public network. |
| `L1_EDM_ADDRESS` | EDM | EDM on Ethereum. Required on a public network (local: a stand-in is deployed). |
| `ALLOW_STANDIN_L1_EDM` | EDM | `1`: without `L1_EDM_ADDRESS`, deploy the stand-in L1 EDM on an L1 that is not local but is **not a public Ethereum network** (a private rehearsal L1, e.g. `testnet/`'s anvil chain 7409). Refused on L1 chains 1, 11155111, 17000, 560048 whatever else is set. Read only by `deploy-edm.js` (the main deployment refuses it). |
| `L2_EDM_NAME`, `L2_EDM_SYMBOL` | EDM | Required on a public network (local default: the L1 token's). |
| `EDM_BURN_LEDGER` | EDM | `1`: deploy the ledger and bind L2EDM to it; `0`: no mirroring. Required on a public network. |
| `L2_STANDARD_BRIDGE` | both | Only for tests; default the predeploy `0x4200…0010`. |
| `TEST_EDM_OWNER_ADDRESS`, `TEST_EDM_HOLDER_ADDRESS` | test EDM | `deploy-test-edm.js` only: who owns the test EDM and who receives its supply. Required off the local chains; neither may be the deployer. Give them with `--env` (addresses, not in the pass-through list). |

`scripts/docker-hardhat.sh` passes all of these through from the caller's environment by name
(so a key never appears on a command line), except `ALLOW_STANDIN_L1_EDM`: give that one with
`--env ALLOW_STANDIN_L1_EDM=1`. The main deployment (`script/Deploy.s.js`) can also deploy both
bridge legs itself when `L1_STANDARD_BRIDGE` is set (its header lists the variables).

**Safety rails.** On any pair of chains other than the devnet (900 / 741) or in-process Hardhat,
a deployment is refused before anything is sent when: a key is not given explicitly (the public
development keys are never used); name or symbol is not given; for L1EDSD — `ADMIN_DELAY` is 0,
the admin has no code on L1 (unless `ALLOW_EOA_ADMIN=1`), there is no guardian or the guardian
is the admin or the L1 deployer; for EDM — `L1_EDM_ADDRESS` is missing (no stand-in is
deployed; the one exception is a private L1 with `ALLOW_STANDIN_L1_EDM=1`, decided by the chain
id of the L1 the script talks to, never on 1 / 11155111 / 17000 / 560048) or `EDM_BURN_LEDGER`
is not decided. A local chain paired with a public one is refused. On every network L1EDSD
needs a guardian, and the run fails if the guardian does not hold `PAUSER_ROLE` at the end.

**L1EDSD roles, as the main deployment does for the L2 contracts** (one function,
`deployL1EDSD`, for both): deployed with the L1 deployer as first default admin; the deployer
grants `PAUSER_ROLE` to the guardian; if `ADMIN_ADDRESS` is someone else, the deployer calls
`beginDefaultAdminTransfer(ADMIN_ADDRESS)`. The deployer never holds `PAUSER_ROLE`; its default
admin (which cannot be renounced) leaves it when the admin accepts. In `bridge-addresses.json`
(and the `bridge.edsd` section of `addresses.json`) `admin` is the default admin now (the
deployer while the hand-over is pending, like `accounts.admin`) and `pendingAdmin` the final
admin until it accepts.

**Order on a new network.** (1) the rollup and its bridge exist; (2) `deploy-edm.js` (needs L1
EDM); (3) the main deployment with `EDM_ADDRESS=<L2EDM>` (BurnReserve's EDM is immutable) — USDvf
closed by default (D-30); (4) only once the admin has opened USDvf (`openTransfers()`):
`deploy-l1-edsd.js` (needs USDvf, open); (5) publish the L1 addresses (L2EDM's pair at once,
L1EDSD when it exists); (6) after each buyback close, anyone calls `L2EDM.reportBurned(400000)`
and relays it.

**In the main deployment** (`script/Deploy.s.js` with `L1_STANDARD_BRIDGE`): with
`EDSD_TRANSFERS=closed` (the default) only the EDM leg is deployed; the `bridge` section of
`addresses.json` keeps its EDM fields and has `"L1EDSD": null` and `"edsd": null`, the
`L1_EDSD_*` variables are refused, and `verifyWiring` checks the EDM leg alone (and that no
L1EDSD is named). With `EDSD_TRANSFERS=open` the deployer calls `openTransfers()` before any
hand-over and L1EDSD is deployed as described here. Either way the file records
`closedLoop: { transfersOpen, participants }`.

## 4. Devnet proof

    script/bridge/devnet-proof.sh <new-out-dir>
    BRIDGE_PROOF_FROM=<n> script/bridge/devnet-proof.sh <same-out-dir>    # resume at entry n after a failure

Runs against the running devnet's real `L1StandardBridge`, `L2StandardBridge`, messengers and
portal. It bridges USDvf, so it needs **USDvf open** (D-30): on a devnet deployed closed (the
default) every step refuses before sending anything; deploy the devnet with
`EDSD_TRANSFERS=open`, or have the admin call `openTransfers()` first. It resets and redeploys nothing; it uses dev account #27 for every transaction
(including the relayer's), borrows 100 USDvf from the devnet treasury (public dev account #5)
and returns it at the end. Steps: bridge USDvf out and relay; bridge part back; refuse an amount
above the balance; bridge out with L1EDSD paused (the message fails on L1), unpause and replay;
deploy a stand-in EDM, the ledger and L2EDM, deposit, burn on L2, withdraw, report the counter
and relay; bridge everything back and return the loan. Results: `<out>/bridge-proof.json`.

The relayer (`script/relay`) handles bridge withdrawals: give it the L2 transaction hash and
`--l1-messenger`, or use `--all-pending`, which scans three sources — the exporter's events,
`L2StandardBridge` `ERC20BridgeInitiated` of USDvf (`edsd-bridge`) and `L2EDM` `BurnReported`
(`edm-burn`) — and labels each message (`script/relay/README.md`, "Sources of `--all-pending`").

**Run of 1 Dec 2026** (devnet L1 chain 900, L2 chain 741; contracts of that run: L1EDSD
`0x325d760Ec3f30e3e8342E961021E3D53e2Bc8C90`, stand-in L1 EDM
`0x62C7D99dc4fD199faEc6666615053d9CC0337Ab7`, L1EDMBurnLedger
`0x551e2120b66742A06002EC8eb641ef58EEA45d88` on L1; L2EDM
`0xFe17C34dDA26d815837761a14e05Fb60198718E9` on L2 — they live until the next devnet reset):

| What | Result |
|---|---|
| 60 USDvf L2 → L1 through the real bridges and portal | escrowed on L2, 60 L1EDSD minted on L1 after prove + finalize; L1 supply == escrow |
| 25 back L1 → L2 | burned on L1 without allowance, landed on L2 in seconds; supply == escrow == 35 |
| More than the balance | refused by USDvf inside the bridge's `transferFrom` |
| 10 out with L1EDSD paused | finalized on L1, `FailedRelayedMessage` (inner revert `EnforcedPause`), nothing minted, 10 USDvf waiting in the L2 escrow; bridging back refused meanwhile |
| Unpause, replay | `relayMessage` on the L1 messenger succeeded; supply == escrow == 45 |
| EDM: 1,000 deposited, 400 burned on L2, 100 withdrawn, counter reported | L2 supply 500, `totalBurned` 400, L1 escrow 900, ledger `burnedOnL2` 400, `effectiveTotalSupply` 499,999,600, L1 `totalSupply` 500,000,000 |
| Clean-up | everything bridged back, loan returned; treasury, bridge balance, USDvf supply as before |

Gas on the real L1 contracts: prove 240,839; finalize 258,627 (the bridge's mint call 93,999);
replay 146,780; ledger update 70,241 (pre-Amsterdam; the L2EDM of this run was built with a
floor of 100,000). On Amsterdam the ledger's first update used 247,525 (two fresh slots,
EIP-8037), which is why `MIN_REPORT_GAS_LIMIT` is now 400,000 (1.62 ×; it was 150,000; spec
D-27). L1 deposit 617,564–657,419.

Not shown on the devnet: a LOCKED balance offered to the bridge (no locked USDvf existed and
none can be made without a new funded order; covered by `test/bridge/L1EDSD.test.js`), and a
deposit landing while USDvf is paused (pausing the devnet's USDvf would have stopped the other
users of the devnet; covered by the same test file).

## 5. Tests

    scripts/docker-hardhat.sh --only "src test/bridge script/bridge" -- test \
        test/bridge/L1EDSD.test.js test/bridge/EDSDBridge.invariant.test.js \
        test/bridge/L2EDM.test.js test/bridge/Deploy.test.js test/bridge/SepoliaTestEDM.test.js

The mocks follow the real code: `src/bridge/test/MockStandardBridge.sol` is a line-for-line
port of the ERC-20 paths of `StandardBridge` / `L1StandardBridge` / `L2StandardBridge`
(October 2024 checkout), and the messenger is `src/export/test/MockCrossDomainMessenger.sol`.

## 6. To be decided by the owner

1. Name and symbol of USDvf on Ethereum: **decided 2 Dec 2026** (spec D-26): "USD Verified (bridged)",
   symbol "USDvf". On a public network give them explicitly (`L1_EDSD_NAME`, `L1_EDSD_SYMBOL`).
2. Admin (a multisig **on Ethereum**) and guardian of L1EDSD, and the admin delay.
3. The EDM option (1 as built, or 3 if EDM on Ethereum has a public burn), and the facts about
   L1 EDM listed in section 2.
4. Name and symbol of EDM on L2 (normally the same as on Ethereum).
5. Whether pausing L1EDSD should also stop mints (as built: yes, everything stops; a paused
   mint is replayable). The alternative — mints stay possible during a pause — was not chosen.
6. Who runs the keeper's burn-report duty (`EDMA_KEEPER_REPORT_BURNS=1`: it calls `reportBurned`
   after every `BuybackClosed` and carries the report to L1) and who pays for it — part of O-20.

## 7. What integrators (exchanges, wallets, explorers) need

- USDvf on Ethereum is `L1EDSD` at the published address: 6 decimals, a standard ERC-20, no
  permit, pausable. It is redeemable only by bridging back to EDMA L2.
- Deposit to L2: `L1StandardBridge.bridgeERC20To(L1EDSD, EDSD, to, amount, 200000, "")`; no
  approval. Withdraw from L2: `approve` + `L2StandardBridge.bridgeERC20To(EDSD, L1EDSD, to,
  amount, 450000, "")`, then prove and finalize (the rollup's withdrawal delay applies). Below
  450,000 the mint on Ethereum may run out of gas (Amsterdam pricing) and need a replay.
- Never pass any other remote-token address; never send to the token contracts themselves.
- Supply: USDvf's supply is `EDSD.totalSupply()` on EDMA L2. `L1EDSD.totalSupply()` is the part
  of it that is on Ethereum, not an addition.
- EDM on L2 is `L2EDM`. Events: `Mint` / `Burn` are bridge deposits / withdrawals;
  `PermanentBurn` is a real burn. `burn` has two overloads (`burn(uint256)` holder,
  `burn(address,uint256)` bridge only).
- EDM supply: `L1EDMBurnLedger.effectiveTotalSupply()` on Ethereum, or equivalently
  `EDM.totalSupply() − L2EDM.totalBurned()` (the ledger lags L2 by one relayed message).
- Neither token has EIP-2612 `permit` or the Permit2 pre-approval that factory-made
  `OptimismMintableERC20` tokens have.

## 8. Changes needed in files this work does not own

Everything this section asked for in wave 7 is done (checked 1 Dec 2026): the main deployment
deploys both bridge legs with `L1_STANDARD_BRIDGE`, records them in the `bridge` section of
`addresses.json` and reads them back on both chains (`script/lib/bridge.js` `verifyBridge`:
`contracts.EDM == L2EDM`, `BurnReserve.edm == L2EDM`, `L2EDM.bridge`, the burn kind); the wrapper
passes the bridge variables through; `devnet-reset.sh` builds BurnReserve on L2EDM and the demo
deposits EDM from L1; the relayer scans and labels bridge withdrawals and burn reports; the
keeper reports burns and raises the two bridge alerts; the SDK has the three ABIs and bridge
helpers (`packages/sdk/src/bridge.ts`); the explorer shows the escrow and L1EDSD; the
specification and the migration plan (§2.5) describe L1EDSD and L2EDM.

Still open:

- `scripts/docker-hardhat.sh`: `ALLOW_STANDIN_L1_EDM` is not in the pass-through list (not a
  secret; give it with `--env`).
- The owner decisions of section 6.
