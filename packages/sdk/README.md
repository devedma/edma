# @edma/sdk

TypeScript client (ethers v6) for the EDMA L2 contracts. Version 0.8.0 adds market orders of
`TradeSettlement` (allocations to sub-suppliers, term changes, the arbiter path) with explicit gas
limits; see [Market orders](#market-orders) and [Changes in 0.8.0](#changes-in-080). Version 0.7.0 adds what an integrator
running it in production needs: transaction options and a wait policy for every write, OP Stack
finality (`waitForFinality`), paginated log scans and an `EventIndexer` with reorganisation
detection, and an installable tarball (`scripts/pack.sh`); nothing is removed, see
[Changes in 0.7.0](#changes-in-070). Version 0.6.0 follows decision D-30:
USDvf is a closed loop at launch (only participants can receive it until the default admin opens
transfers for good); see [Changes in 0.6.0](#changes-in-060) and
[The closed loop of USDvf](#the-closed-loop-of-usdvf-d-30). Version 0.5.3 follows the hardening of
decision D-29 (new custom errors); see [Changes in 0.5.3](#changes-in-053). Version 0.5.2 follows
the gas floors re-sized for Ethereum's Amsterdam fork; see [Changes in 0.5.2](#changes-in-052). Version 0.5.1
follows the public rename of the settlement token to USD Verified (USDvf); see
[Changes in 0.5.1](#changes-in-051). Version
0.5.0 added the bridge tokens (USDvf on Ethereum, EDM on EDMA L2) and follows the contracts after
the second and third internal reviews; see [Changes from 0.4.0](#changes-from-040). For exchanges
and wallets: [Integrating USDvf on Ethereum](#integrating-usdvf-on-ethereum).

| Module | What it does |
| --- | --- |
| `evidence.ts` | Deterministic hashing. Evidence: `povHashOf` (canonical JSON → keccak256), `billOfLadingFactHash`. Trade: `subjectOf`, `uniquenessKeyOf`, `receiptIdOf`. Records: `attestorsHashOf`, `recordHashOf`, `recordIdOf`, `RECORD_TYPEHASH`. Energy: `meterSubjectOf`, `meterFactOf`, `bindSubjectOf`, `carbonSubjectOf`, `serialKeyOf`. Registry serials: `canonicalSerial`, `isCanonicalSerial`, `serialProblem`, `assertCanonicalSerial`. Burn: `impliedPrice`, `minEdmFor` |
| `signer.ts` | `AttestorSigner`: EIP-712 attestations in the gate's domain (`"EDMA PoV"`, version `"1"`), signed for ONE consumer contract; `attestationDigest`, `recoverAttestor`, `isSignedFor` |
| `decode.ts` | Readable outcomes: `describeOutcome` (the `Outcome` enum + the `E_*` reason), `decodeError` (every custom error of every contract), `decodeLogs` (every event), `EdmaRevertError` |
| `roles.ts` | `RoleAdmin`: the AccessControl roles of `EDSD`, TradeSettlement, FeeRouter, BurnReserve and EnergyApplication — `hasRole` / `grantRole` / `revokeRole` / `renounceRole` by role name, the two-step default-admin hand-over with its delay, and who holds what (`holdersOf`, `roleHolders`, `rolesOf`) |
| `client.ts` | `EdmaClient`: TradeSettlement, `EDSD` (USDvf) and FeeRouter — order lifecycle, `settle` in one transaction, `simulateSettle` with the reason, locks (per controller), redemption and its fee (`redemptionFee`, `quoteRedemptionFee`, `setRedemptionFee`), the closed loop (`transfersOpen`, `isParticipant`, `canReceive`, `checkTransfer`, participant administration, `openTransfers`), pause state, fee terms fixed at funding and fee quoting, fee-router administration, `settlementRoles` / `edsdRoles` / `feeRouterRoles()` |
| `gate.ts` | `GateClient`: records and their attestors, pause / unpause, revoke, `checkRecordHash`, `simulateVerifyAs` (the gate's full result for a consumer contract) |
| `registry.ts` | `RegistryClient`: applications (two-step transfer), consumers, schemas, attestors and their active period, guardian, shared fact types (allow-list, purposes, network-approved attestors) |
| `burn.ts` | `BurnReserveClient`: buyback (open / close / cancel), burn, totals, the period limit and the price bound, preflight checks (`checkOpenBuyback`, `checkCloseBuyback`, `checkCancelBuyback`), `roles` |
| `energy.ts` | `EnergyClient`: devices (validity interval, retirement, hand-over), meter-window claims and submission (with the `prevEntryId` hint lookup), ETT, CLE mint, canonical serials, registry and programme allow-lists, serial binding, carbon claims, simulations with the reason, `roles` |
| `export.ts` | `ExporterClient` (L2) and `MirrorClient` (L1): export a record and its attestors, find and send stale statuses (`isStatusStale`, `staleRecords`, `exportStaleStatuses`), read the mirrored record (`statusDetail`: reported and stored status at one block), recompute and check its hash |
| `bridge.ts` | `EdsdBridgeClient`: USDvf between EDMA L2 and Ethereum (`EDSD` ↔ `L1EDSD`) through the canonical StandardBridge, every documented foot-gun refused before sending, escrow vs L1 supply (`supplyCheck`). `EdmClient`: L2EDM (balances, holder `burn` / `burnFrom`, counters, `reportBurned` with the gas floor read from chain) and the L1EDMBurnLedger (`burnedOnL2`, `escrowed`, `effectiveTotalSupply`), `checkConsistency` across the two chains |
| `opstack.ts` | The OP Stack contracts the bridge tokens use (StandardBridge, CrossDomainMessenger, L2ToL1MessagePasser, OptimismPortal2; hand-written fragments, decoded like the EDMA ones); withdrawal hashing (`hashWithdrawal`, `parseWithdrawals`, `hashCrossDomainMessage`) and `withdrawalStatus`: the stage of an L2 withdrawal on L1 |
| `cents.ts` | Whole cents of USDvf, the same functions as the contracts' `CentMath` library: `centFee` (fee rounded half up to the cent), `centSplit` (burn / treasury halves at cent granularity), `floorCent`, `isWholeCents`, `CENT`, `BPS`; see [Whole cents](#whole-cents) |
| `base.ts` | What every client shares: write options (`withTxOptions`: nonce, gas, fees, confirmations, finality), `waitForFinality` (safe / finalized head with a block-hash check), `resolveBlockNumber` |
| `events.ts` | Reading events: `scanLogs` / `logPages` (paginated `eth_getLogs`), `EventIndexer` (decoded events of the EDMA contracts from a checkpoint, up to the safe head, with reorganisation detection) |
| `deployment.ts` | Reading `deployments/<network>/addresses.json`: every client's `fromDeployment` (`EdmaClient` included), `DeploymentKeyError` naming a missing key, the `closedLoop` section (`closedLoopFromDeployment`), `isEdsdBridged` / `EdsdNotBridgedError` for a deployment without L1EDSD |
| `abis.ts` | The ABIs of the fifteen EDMA contracts (the twelve core ones and `L1EDSD`, `L2EDM`, `L1EDMBurnLedger`), generated from the compiled artifacts |
| `types.ts` | The Solidity structs and enums as TypeScript types |

A client built on a `Provider` is read-only; built on a `Signer` it can send transactions.
Every write waits until its transaction is mined and returns `{ txHash, blockNumber, blockHash,
events }`, `events` being the decoded logs of the EDMA contracts.

Every client's `fromDeployment(deployment, runner)` reads its addresses from the address file
and throws a `DeploymentKeyError` (with `key`, the first path tried) when one is missing:

```ts
try {
  EdmaClient.fromDeployment(deployment, provider);
} catch (e) {
  if (e instanceof DeploymentKeyError) e.key; // "contracts.EDSD"
}
```

## Writes: options, waiting, and finality on an OP Stack chain

Writes take no extra arguments. `withTxOptions(options)` returns a **copy** of a client whose
writes use the options (merged over the copy's own); the client itself is unchanged. Every
client has it (`EdmaClient`, `GateClient`, `RegistryClient`, `BurnReserveClient`,
`EnergyClient`, `ExporterClient`, `RoleAdmin`, `EdsdBridgeClient`, `EdmClient`); the clients a
copy holds (`EdmaClient.pov`, `.settlementRoles`, `.edsdRoles`, `feeRouterRoles()`, `.roles`)
use the same options and share one nonce counter.

```ts
const c = client.withTxOptions({
  nonce: 42,                         // the copy's first transaction; each one after it takes the next
  gasLimit: 900_000n,
  maxFeePerGas: 2_000_000_000n,      // or gasPrice (legacy), not both
  maxPriorityFeePerGas: 1_000_000n,
  confirmations: 1,                  // blocks on top of the inclusion block (default 1)
  finality: "safe",                  // "mined" (default) | "safe" | "finalized"
  pollIntervalMs: 2000,              // how often the safe / finalized head is read
  timeoutMs: 120_000,                // for mining, and separately for the finality wait
});
const result = await c.settle(orderId, milestoneId, povHash, factHash, attestations);
```

There is no `value`: no EDMA contract function is payable. `checkWriteOptions(options)` throws
for a bad field before anything is sent.

**"Mined" is the unsafe head.** On an OP Stack chain a transaction is mined as soon as the
sequencer puts it in a block. That block is first only in the sequencer's *unsafe* head: it
becomes *safe* once the batch holding it is posted to L1 and derived from there, and
*finalized* once that L1 data is final (about two L1 epochs later, roughly 13 minutes on
Ethereum). Before it is safe, the block can be replaced by a reorganisation. Act off-chain
(release goods, book revenue) on `finality: "safe"` or later, or wait afterwards:

```ts
const result = await client.fundOrder(orderId, paymentRef);   // returns when mined (unsafe head)
await waitForFinality(provider, result, "safe");               // polls eth_getBlockByNumber("safe")
```

`waitForFinality(provider, { blockNumber, blockHash, txHash? }, "safe" | "finalized")` polls the
head until it reaches the block, and on every poll checks that the block at that height still
has the hash the transaction was mined in. A replaced block throws `TransactionReorgedError`
(`reincludedIn` says where the node has the transaction now, or null); `timeoutMs` throws
`FinalityTimeoutError`. Any `TxResult` carries the `blockHash` it needs.

## Reading events: pagination and the EventIndexer

Nodes and RPC providers limit `eth_getLogs`. Every scan of the SDK reads in chunks of
`chunkSize` blocks (default `DEFAULT_LOG_CHUNK_SIZE`, 5 000) and halves a chunk the node refuses
as too large: `scanLogs(provider, filter, { fromBlock, toBlock, chunkSize })`, `logPages` (the
same, page by page), and the scan methods `ExporterClient.exportedRecords` / `staleRecords` /
`exportStaleStatuses` and `RoleAdmin.holdersOf` / `roleHolders`. These take `(fromBlock, toBlock)`
as before, or one `{ fromBlock, toBlock, chunkSize }` object. The exporter's scans start by
default at the address file's `blockNumber` when the client was built with `fromDeployment`
(`client.deploymentBlock`), else at 0. The role scans start at 0: roles are granted by the
constructors and the deploy script, before that block.

`EventIndexer` is the loop an ERP runs: decoded events of chosen contracts, from a checkpoint up
to a head it trusts, with reorganisation detection by block hash.

```ts
const indexer = EventIndexer.fromDeployment(deployment, provider, {
  contracts: ["TradeSettlement", "EDSD"],   // default: every contract of the file with an ABI
  head: "safe",                             // default; "latest" = unsafe head, "finalized"
  confirmations: 0,                         // blocks to stay behind that head
  chunkSize: 5_000, maxBlocksPerPoll: 100_000,
  events: ["MilestoneSettled", "Transfer"], // default: all
});
let checkpoint = await db.loadCheckpoint();  // null the first time: start at the file's blockNumber
const r = await indexer.poll(checkpoint);
if (r.reorg) {
  // the checkpoint's block was replaced: drop what came from blocks after r.reorg.rewindTo
  // (null: from the start), then poll again from r.checkpoint
} else {
  for (const e of r.events) { e.contract; e.name; e.args; e.blockNumber; e.blockHash; e.txHash; e.logIndex; }
}
await db.saveCheckpoint(r.checkpoint);       // with the effects of the events, in one transaction
```

The checkpoint is plain JSON (`{ blockNumber, blockHash, history }`): the last block processed
and the earlier checkpoints (`historySize`, default 32) the indexer uses to find the newest one
still on the chain after a reorganisation. `fromDeployment` starts at the file's `blockNumber`,
the latest block when the deploy script finished: every order, settlement, export or meter
reading comes after it; the events of the deployment itself (role grants, schemas, participants)
come before it (give `fromBlock: 0` for those). `indexer.scan(range)` / `indexer.events(range)`
read a range once, without a checkpoint.

## Outcomes: verdicts and reverts

The contracts answer in two ways, and the SDK keeps them apart.

**A rejected claim is a recorded verdict, not an error.** `settle`, `submitMeterWindow`,
`bindSerial`, `submitCarbonClaim` and `GateClient.verify` return it:

```ts
const result = await client.settle(orderId, milestoneId, povHash, factHash, attestations);
if (!result.settled) {
  result.outcome;      // Outcome.FAIL_SIG
  result.outcomeName;  // "FAIL_SIG"
  result.reason;       // "E_ATTESTOR_UNKNOWN"
  result.explanation;  // "FAIL_SIG (an attestation is not acceptable): a signer is not admitted as an attestor of this application [E_ATTESTOR_UNKNOWN]"
}
```

**A caller error or a paused contract reverts.** Every revert, of a read or a write, is thrown
as an `EdmaRevertError` that names the custom error and its arguments:

```ts
try {
  await client.settle(orderId, milestoneId, povHash, factHash, attestations);
} catch (e) {
  if (e instanceof EdmaRevertError) {
    e.errorName;   // "GatePaused", "EnforcedPause", "MilestoneNotPending", ...
    e.errorArgs;   // { orderId, milestoneId, status: 2n }
    e.message;     // "TradeSettlement.settle reverted: GatePaused()"
  }
}
```

`decodeError(anything)` does the same for an error caught elsewhere (or for raw revert data),
and `decodeLogs(receipt, { [address]: "PoVGate", ... })` decodes the logs of any transaction.

**A simulation gives the reason too.** `simulateSettle`, `simulateMeterWindow`, `simulateBindSerial`
and `simulateCarbonClaim` send nothing and return the outcome *and* its `E_*` reason:

```ts
const sim = await client.simulateSettle(orderId, milestoneId, povHash, factHash, attestations);
sim.settled;      // false
sim.reason;       // "E_SIGNED_WHILE_INACTIVE"
sim.reasonFrom;   // "gate" | "application"
sim.blockNumber;  // the block every read of the simulation was pinned to
```

The contracts return only the outcome from these calls; the reason exists in the events of a
mined transaction. The SDK derives it, at one block, the way the contract does: the reasons the
application gives itself (`E_ORDER_NOT_FUNDED`, `E_MILESTONE_FROZEN`, `E_WINDOW_ALREADY_MINTED`)
are read from its state; for every other one the claim the application would build is sent to
`PoVGate.verify` in an `eth_call` whose `from` is the consumer contract's address, which returns
the gate's full `Result`. No contract change and no tracing API is needed, only a node that
answers `eth_call` with a contract's address as `from`. That is tested on the Hardhat network,
where the simulated reason is compared with the reason the mined transaction records for every
reason code; it has not been exercised against the op-geth devnet yet.

## Attestations are signed for one consumer

The typed data an attestor signs now names the **consumer**: the contract that will call
`PoVGate.verify` (TradeSettlement for a milestone, EnergyApplication for an energy claim).
Through any other consumer the same signature is `FAIL_SIG` / `E_SIG_INVALID`. The SDK has no
default consumer anywhere:

```ts
const forTrade  = await client.attestorSigner(titleAgent);     // consumer = this TradeSettlement
const forEnergy = await energy.attestorSigner(meterOperator);  // consumer = this EnergyApplication
new AttestorSigner(key, chainId, gateAddress, consumerAddress); // explicit; throws without a consumer
await client.checkSignatures(claim, attestations);              // [true, false]: signed for THIS consumer?
```

`attest` returns the on-chain struct plus `consumer` (informational; not sent to the chain).
Without `expiresAt` or `ttlSeconds` the validity window is min(3600 s, the schema's
`maxAgeSeconds`), the schema read from the gate's registry through the signer's provider
(`signer.defaultTtlSeconds(claim)`); 3600 s (`DEFAULT_ATTESTATION_TTL_SECONDS`) when it cannot
be read (no provider, unknown schema). The gate refuses an attestation older than `maxAgeSeconds`
whatever its `expiresAt` says. Take `issuedAt` from the chain, and not earlier than
`RegistryClient.earliestIssuedAt(appId, attestor, sharedFactType?)`: what a key dated before its
admission, before the lift of a network-wide suspension or — under a shared ("global") fact
type — before the network's approval of the key is `E_SIGNED_WHILE_INACTIVE`.
For a schema on a shared fact type the network must approve the key
(`RegistryClient.setFactTypeAttestor`), else `E_ATTESTOR_NOT_NETWORK_APPROVED`. A key suspended
by an application cannot be reinstated (`ReinstatementNotAllowed`): the organisation is admitted
again with a new key.

## Example: sign an attestation and settle a milestone

```ts
import { ethers } from "ethers";
import { AttestorSigner, EdmaClient, billOfLadingFactHash, normalizeBillOfLading, povHashOf } from "@edma/sdk";
import deployment from "../../deployments/devnet/addresses.json";

const provider = new ethers.JsonRpcProvider("http://localhost:9545");
const submitter = new ethers.Wallet(process.env.SUBMITTER_KEY!, provider);     // anyone may submit
const titleAgent = new ethers.Wallet(process.env.TITLE_AGENT_KEY!, provider);  // admitted with role TITLE

const client = EdmaClient.fromDeployment(deployment, submitter);
const orderId = "0x…";                               // an existing, funded order
const milestoneId = ethers.id("ON_BOARD");

// 1. Hash the evidence. Nothing here depends on key order, container order, locale or time.
const bl = { blId: "MAEU123456789", containerIds: ["MSKU7654321", "HLXU1234567"], voyageId: "VOY-042" };
const factHash = billOfLadingFactHash(bl);
const povHash = povHashOf({ schema: "TRADE_ON_BOARD_V1", orderId, billOfLading: normalizeBillOfLading(bl) });

// 2. The attestor signs the claim the contract will build (application, subject, schema, both hashes).
const claim = await client.claimFor(orderId, milestoneId, povHash, factHash);
const attestor = await client.attestorSigner(titleAgent);       // signs for this TradeSettlement as consumer
const attestation = await attestor.attest(claim, deployment.trade.roles.TITLE, {
  issuedAt: await client.latestBlockTimestamp(),     // chain time, not the local clock
  ttlSeconds: 3600,
});

// 3. What it will cost (on the terms fixed when the order was funded), a dry run with the
//    reason, then verify and release in ONE transaction.
const quote = await client.quoteMilestoneFee(orderId, milestoneId);   // { fee, treasuryShare, burnShare, netToSupplier, termsFrom: "order", … }
const dryRun = await client.simulateSettle(orderId, milestoneId, povHash, factHash, [attestation]);
if (!dryRun.settled) throw new Error(dryRun.explanation);             // e.g. "… [E_ATTESTOR_NOT_NETWORK_APPROVED]"
const result = await client.settle(orderId, milestoneId, povHash, factHash, [attestation]);
if (result.settled) {
  console.log("released", result.receipt!.netToSupplier, "fee", result.receipt!.fee, "tx", result.txHash);
} else {
  console.log("rejected:", result.explanation, "tx", result.txHash);
}
```

## Fees: fixed at funding

`fundOrder` copies the fee router's terms into the order (`feeTermsOf`, `trancheFeeCapOf`, event
`OrderFeeTermsFixed`); every later `settle` uses the copy.

| Question | Call | Terms used |
| --- | --- | --- |
| What will this milestone of an existing order pay? | `quoteMilestoneFee(orderId, milestoneId)` | the order's fixed terms once funded (`termsFrom: "order"`); the router's current terms while it is not funded yet (`termsFrom: "router"`) |
| What would a prospective order pay? | `quoteFee(corridorId, base, orderTotal, feesSoFar)` | the router's current terms (`FeeRouter.quote`) |
| The raw pieces | `feeTerms`, `trancheCap`, `computeFee`, `feeLimits` | as given |

The fee router's admin is the AccessControl default admin (`feeRouterRoles()`); `setGlobalFee`,
`setCorridorOverride`, `clearCorridorOverride` change the terms for orders funded afterwards. A
cumulative cap of 0 is refused (`InvalidCumulativeCap`).

## Whole cents

`cents.ts` computes amounts the way `packages/contracts/src/libraries/CentMath.sol` does. One cent is `CENT` =
10^4 base units (USDvf has 6 decimals); every input and output is a `bigint` in base units.

| Helper | Result | Equals |
| --- | --- | --- |
| `centFee(amount, bps)` | `((amount × bps + BPS × CENT / 2) / (BPS × CENT)) × CENT`: the fee rounded half up to the cent (an exact half cent rounds up, less than half rounds down); any amount in, whole cents out | `CentMath.fee` |
| `centSplit(fee)` | `{ treasury, burn }`: `burn` = the fee's cents halved and rounded down, `treasury` the rest (an odd cent goes to the treasury); `treasury + burn === fee` | `CentMath.split` |
| `floorCent(x)` | `x` rounded down to whole cents | `CentMath.floorCent` |
| `isWholeCents(x)` | `x % CENT === 0n` (zero is whole cents) | `CentMath.isWholeCents` |

```ts
centFee(333_333_330_000n, 100); // 3_333_330_000n — 1% of 333,333.33 is 3,333.33
centFee(500_000n, 100);         // 10_000n        — 1% of 0.50 is 0.01 (exact half cent, up)
centFee(490_000n, 100);         // 0n             — 1% of 0.49 is 0.00
centSplit(3_333_330_000n);      // { treasury: 1_666_670_000n, burn: 1_666_660_000n }
```

`bps` is a `bigint` or a safe integer `number`. Negative inputs and values above 2^256 − 1 throw a
`RangeError`, and so does `centFee` where the contract would revert (`amount × bps` overflowing a
uint256, which cannot happen for `amount ≤ 2^160 − 1` and `bps ≤ 10_000`). A contract that requires
whole cents reverts with `NotWholeCents(uint256 amount)`. The golden vectors in
`packages/contracts/test/fixtures/cent-math.vectors.json` are checked against both this module and
the library, so the two cannot disagree.

## Roles

```ts
const roles = client.settlementRoles;            // also: client.edsdRoles, await client.feeRouterRoles(),
                                                 //       burn.roles, energy.roles
await roles.hasRole("OPERATOR_ROLE", account);   // names: "OPERATOR_ROLE" or "OPERATOR"; a bytes32 id works too
await roles.grantRole("PAUSER_ROLE", guardian);  // default admin only; immediate
await roles.revokeRole("PAUSER_ROLE", guardian);
await roles.roleHolders(deploymentBlock);        // { DEFAULT_ADMIN_ROLE: [...], OPERATOR_ROLE: [...], PAUSER_ROLE: [...] }

const { acceptSchedule } = await roles.beginDefaultAdminTransfer(newAdmin);  // now + defaultAdminDelay()
await rolesAsNewAdmin.acceptDefaultAdminTransfer();                          // after acceptSchedule
await roles.cancelDefaultAdminTransfer();                                    // or cancel
```

A role name the contract does not have is refused before anything is sent. The default admin
can be handed over, never renounced nor given to the zero address (`DefaultAdminRequired`).
`holdersOf` / `roleHolders` read the candidates from `RoleGranted` logs (AccessControl keeps no
list) and confirm each with `hasRole`; pass the deployment block on a long chain. PoVRegistry is
not an AccessControl contract: its network admin, guardian and owners are on `RegistryClient`.

## Example: a meter window, a CLE certificate and its serial

```ts
const energy = await EnergyClient.connect(energyApplicationAddress, submitter);

// Operator: a device has a producer, a device file, a maximum power and a commissioning time.
await energyAsOperator.registerDevice({ deviceId, producer, metadataHash, maxPowerWatts: 250_000n, validFrom });
// …and is retired for good (retireDevice); its successor names it with `replaces`.

const window = { deviceId, windowStart, windowEnd, kWh: 1000n };          // kWh in whole tens
const claim = await energy.meterClaimFor(window, povHash);                // the producer is read from the chain and signed
const meterSigner = await energy.attestorSigner(meterOperatorKey);        // consumer = this EnergyApplication
const attestation = await meterSigner.attest(claim, METER_OPERATOR, { issuedAt: await energy.latestBlockTimestamp() });
const minted = await energy.submitMeterWindow(window, povHash, [attestation]);
// The prevEntryId hint is looked up (findWindowHint) and, if it went stale, looked up again once.
minted.minted ? minted.units /* 100n ETT */ : minted.explanation;

const cle = await new EnergyClient(energy.addresses, producerKey).mintCLE(1, ethers.id("REC")); // an allowed energy programme, or none
const serial = await energy.canonicalSerial("irec 2025/000123");          // "IREC-2025-000123"
const binding = { tokenId: cle.tokenIds[0], registryId: ethers.id("registry.I-REC"), serial };
const bindClaim = await energy.bindClaimFor(binding, bindPovHash);        // the certificate's programme type is read from the chain and signed
await energy.bindSerial(binding, bindPovHash, [registryAttestation]);
```

### Registry serials

The chain accepts a serial only in ONE spelling: ASCII `0-9`, `A-Z` and `-`, 1 to 128 bytes.

| Function | What it does |
| --- | --- |
| `isCanonicalSerial(s)` | the on-chain rule exactly (`EnergyCertificate.isCanonicalSerial`): every byte in the alphabet, at least one, a `-` only between two alphanumeric characters (none leading, trailing or doubled); no length limit |
| `serialProblem(s, max?)` | `null`, or the error the application reverts with, in its order: `"EmptySerial"`, `"SerialTooLong"`, `"SerialNotCanonical"` |
| `serialKeyOf(registryId, s)` | the key of a serial (= `bindFactOf` = `carbonFactOf` = `EnergyCertificate.serialKey`): hyphens do not count, so `ABC-123` and `ABC123` are one key. Subjects (`bindSubjectOf`, `carbonSubjectOf`) keep the spelling as signed |
| `canonicalSerial(raw, max?)` | converts: trims, upper-cases ASCII letters, writes `/` `_` `.` and runs of inner whitespace as `-`, collapses runs of `-` and drops `-` at the two ends. Anything else that is not canonical (accented letters, `#`, …) throws `SerialNotCanonicalError`; nothing is dropped silently |
| `assertCanonicalSerial(s, max?)` | throws unless already canonical; converts nothing |

**Compare serials by key, not by string.** The chain identifies a serial by its key
(`serialKeyHashOf`: the serial with its hyphens removed), not by its spelling:
`"IREC-2025-000123"`, `"IREC2025000123"` and `"IREC-2025000123"` are three canonical spellings of
ONE key, and once one is bound the others are refused (`SerialAlreadyUsed`). Use
`sameSerialKey(a, b)` (or compare `serialKeyOf(registryId, s)`) to decide whether two serials are
the same unit; a string comparison says "different" for the same unit.

That is the FREE format, every registry's default. The application's admin can give a registry a
fixed format before its first serial (`setRegistryFormat(registryId, fieldCount)`, read with
`registryFormat`): 1 = no hyphen allowed; n >= 2 = exactly n fields (n − 1 hyphens), and the key is
then hashed WITH the hyphens (`AB-1-23` and `AB-12-3` are two units). Pass the format to
`serialKeyHashOf(s, n)`, `serialKeyOf(registryId, s, n)` and `sameSerialKey(a, b, n)`;
`fitsSerialFormat(s, n)` says whether a spelling is accepted. The EnergyClient reads the format
itself: its claim builders hash with it, and a serial that does not fit is refused before sending
(`SerialNotCanonicalError` with `errorName` `SerialFormatMismatch`, the chain's error).

`bindSerial`, `submitCarbonClaim`, their simulations and their claim builders refuse a
non-canonical serial **before anything is sent** (a `SerialNotCanonicalError`, not a revert).
`{ skipSerialCheck: true }` sends it as given; the chain then reverts `SerialNotCanonical`.
The conversion is an off-chain convention: the registry's attestors must use the same one.
The registry id must be on the application admin's allow-list (`setRegistryAllowed`), and a CLE
label on its list of energy programmes (`setEnergyProgramme`).

## Example: the burn reserve, with a preflight

```ts
const burn = new BurnReserveClient(burnReserveAddress, operator);
// After deployment the admin MUST set the price bound once, or no buyback can be opened:
await burnAsAdmin.setMinEdmPerEdsd(4n * 10n ** 18n);        // at least 4 EDM per USDvf (EDM costs at most 0.25)

const check = await burn.checkOpenBuyback(amount, offRampWallet, ticketRef);
if (!check.ok) throw new Error(`${check.errorName}: ${check.reason}`);
//   "PeriodCapExceeded: 400.0 USDvf was already opened in the last 2592000 seconds; 201.0 more would pass
//    the period cap of 600.0 USDvf (still available: 200.0 USDvf)"
const { id } = await burn.openBuyback(amount, offRampWallet, ticketRef);

const close = await burn.checkCloseBuyback(id, edmBought, purchaseRef);
close.minEdm;        // least EDM the close must declare (minEdmFor): below it → PriceAboveBound
close.edmToBurn;     // what will be pulled and burned
close.edsdToReturn;  // non-zero only on the close that reaches the burn cap (approve that USDvf too)
```

When the period rule (`TooManyBuybacksInPeriod` / `PeriodCapExceeded`) blocks an opening only
because of buybacks that were opened in the period and then cancelled — cancelling gives nothing
back, so an operator can shut the reserve for a period this way (a known, accepted limit) — the
preflight says so distinctly: `check.shutByCancelledBuybacks` is `{ ids, count, edsd, reopensAt }`
and the reason starts with "the period allowance was used up by buybacks that were opened and then
CANCELLED …, the reserve stays shut for openings until <time>".

A preflight reads the reserve's views and lists **every** problem in the contract's order, then
simulates the call itself as the operator (`eth_call`); the simulation decides `ok` and
`errorName`. A read-only client can pass the operator's address as the last argument; with no
address only the views are read (`simulated: false`, the role is not checked).

## Example: a record on Ethereum

```ts
const exporter = new ExporterClient(exporterAddress, l2Signer);           // on EDMA L2
const { recordHash, nonce } = await exporter.exportRecord(recordId);
await exporter.exportAttestors(recordId);
// … the two withdrawals are proven, finalized and relayed on L1 (not done by the SDK) …

const mirror = new MirrorClient(mirrorAddress, l1Provider);               // on Ethereum
const check = await mirror.checkRecord(recordId);   // recomputes the hash from the mirrored fields
check.ok;                                           // true: fields, L2 chain id and L2 gate hash to what the gate committed
(await mirror.checkAttestors(recordId)).ok;         // the list hashes to the record's attestorsHash

// A keeper: revocations do not travel by themselves.
const stale = await exporter.staleRecords(exporterDeploymentBlock);   // exported records whose revocation was not sent
await exporter.exportStaleStatuses(exporterDeploymentBlock);          // one exportStatus per stale record
// ExporterClient.fromDeployment starts these scans at the file's blockNumber; both read the logs in chunks:
await exporter.exportStaleStatuses({ chunkSize: 2_000 });                // or { fromBlock, toBlock, chunkSize, minGasLimit }
```

The gas floors (`MIN_RECORD_GAS_LIMIT` is 2,200,000 on the current exporter; the attestor floor
is 200,000 + 335,000 per attestor) are read from the exporter (`gasLimits()`,
`minAttestorsGasLimit(recordId)`), never written into the SDK: the defaults of `exportRecord`,
`exportStatus` and `exportAttestors` are the deployed contract's own minimums (for
`exportAttestors`, the record's own floor).

A mirrored record has two statuses; `statusDetail` reads both at one L1 block:

```ts
const d = await mirror.statusDetail(recordId);
d.status;                // statusOf: what a consumer that pays out acts on (REVOKED also when superseded)
d.storedStatus;          // storedStatusOf: what the relayed messages left
d.revocationDelivered;   // the record's own revocation reached L1
d.revokedBySupersession; // REVOKED only because a later record of the subject is mirrored
await mirror.statusDetail(recordId, "finalized"); // or "safe", "pending", a number, a bigint, "0x…"
```

## Market orders

A market order (`createMarketOrder`) has explicit whole-cent milestone amounts, a client
organisation, an optional arbiter organisation and, per milestone, the independent organisation
that approves it with the client (zero hash: an advance milestone approved by the client alone).

```js
const op = new EdmaClient(addresses, operatorSigner);
await op.createMarketOrder(orderId, supplier, corridorId, 1_000_000_000_000n, clientOrg, arbiterOrg, groupRef, [
  { milestoneId: lot1, amount: 500_000_000_000n, schemaId: MARKET_MILESTONE_V1, independentOrg: inspectorOrg },
  { milestoneId: lot2, amount: 500_000_000_000n, schemaId: MARKET_MILESTONE_V1, independentOrg: inspectorOrg2 },
]);
const codes = await op.marketFeeCodes();
const release = await op.feeTerms(corridorId, codes.release);
const transfer = await op.feeTerms(corridorId, codes.transfer);
await op.fundMarketOrder(orderId, paymentRef, release.rateBps, transfer.rateBps); // FeeTermsMismatch if they changed
const { index } = await op.allocate(orderId, lot1, subSupplier, 100_000_000_000n, false); // OFFERED
await op.acceptAllocation(orderId, lot1, index, consentRef);                               // ACCEPTED
console.log(await op.getAllocations(orderId, lot1)); // statuses: OFFERED, ACCEPTED, REVOKED; PAID, LAPSED, VOID derived
```

- **Approvals.** `settle` of a market milestone needs exactly one attestation of the client
  organisation and one of the milestone's independent organisation (advance: the client alone),
  checked before the gate (`E_APPROVER_MISMATCH`, no fact spent). Every ACCEPTED sub-supplier must
  be able to receive USDvf (`E_SUBSUPPLIER_NOT_PARTICIPANT`). `simulateSettle` derives both.
- **Arbiter path.** A frozen milestone settles with one attestation of the order's arbiter
  organisation under `arbitrationSchemaId()`; `arbiterClaimFor` builds the claim the arbiter signs.
  Without an arbiter on the order, or with no arbitration schema set, a frozen milestone is
  rejected `E_MILESTONE_FROZEN`.
- **Term changes.** `amendMilestones(orderId, replacement, amendRef, topUpRef?)` replaces every
  PENDING milestone (status REPLACED, allocations VOID) with new ones (allocations ACCEPTED); an
  increase needs `topUpRef`.
- **Gas limits.** `createMarketOrder`, `fundMarketOrder`, `amendMilestones` and `cancelOrder` of a
  market order are sent with `marketGasLimit(kind, counts)` (linear in the number of milestones,
  capped at `MARKET_GAS_LIMIT_CAP` = 16,000,000), because node estimates overshoot the 2^24 gas
  cap per transaction for large orders (64 lots: about 8.0 M used, about 24 M estimated). A client
  made with `withTxOptions({ gasLimit })` sends its own limit instead.
- **Errors.** The ABIs include `TradeSettlementMarket`, so `NotWholeCents` and `OnlyDelegateCall`
  decode; every market error has an explanation in `ERROR_EXPLANATIONS`.

## The redemption fee of USDvf (D-37)

The default admin of the `EDSD` contract can set a redemption fee of at most 1%
(`MAX_REDEMPTION_FEE_BPS` = 100 basis points) and its recipient; both are zero at deployment.
The fee is fixed when the holder requests the redemption (`centFee`, half up to the cent; zero
when the holder is the recipient), taken when the redeemer settles it (`amount − fee` burned,
`fee` transferred to the recipient) and never taken on a rejection.

```ts
await admin.setRedemptionFee(50, treasury);              // RedemptionFeeSet(50, treasury); requests from now on
await client.redemptionFee();                            // { bps: 50, recipient: treasury, maxBps: 100 }
const q = await holder.quoteRedemptionFee(356_400_000_000n); // { fee: 1_782_000_000n, net: 354_618_000_000n, … }
const r = await holder.requestRedemption(q.amount, payoutRef); // r.redemptionId, r.fee (fixed now)
const s = await redeemer.settleRedemption(r.redemptionId);     // s.burned = amount − fee, s.fee to the recipient
(await client.getRedemption(r.redemptionId)).fee;        // the fee fixed at request
(await client.edsdTotals()).totalRedemptionFees;         // Σ fee of settled redemptions
```

## The closed loop of USDvf (D-30)

USDvf is deployed CLOSED: until the default admin of the `EDSD` contract calls the one-way
`openTransfers`, only **participants** (an allow-list kept by that admin) can RECEIVE it — by
`transfer`, `transferFrom`, `mintLocked`, the fees paid at `release`, a pull by the bridge or the
burn reserve. Burns, the redemption escrow and the return of a rejected redemption are exempt.
The sender is never checked: a removed participant keeps its balance and can still send to a
participant or redeem. The OP Stack predeploys (0x4200…0000 – 0x4200…07ff, the L2StandardBridge
among them) can never be admitted, so nothing can be bridged to Ethereum while closed, and the
deploy script does not deploy L1EDSD then (`bridge.L1EDSD: null` in the address file).

```ts
const client = EdmaClient.fromDeployment(deployment, adminSigner);
await client.transfersOpen();                       // false at deployment
await client.admitParticipants([buyer, supplier]); // default admin; one ParticipantSet(account, true) each
await client.isParticipant(supplier);              // true
await client.canReceive(outsider);                 // transfersOpen() || isParticipant(outsider), one block (computed by the SDK)
const t = await client.checkTransfer(outsider, amount, holder);
t.errorName;                                       // "RecipientNotParticipant" — the transfer simulated as `holder`
await client.removeParticipant(supplier);          // ParticipantSet(supplier, false); its balance stays
await client.openTransfers();                      // TransfersOpened(by): for good, there is no way back
closedLoopFromDeployment(deployment);              // { transfersOpen, participants } as deployed, or null
```

- `canBeParticipant(account, edsd?)` says locally whether `admitParticipant` would accept the
  address (not zero, not the `EDSD` contract, not a predeploy).
- The three new errors decode with a sentence (`DecodedError.explanation`, also appended to
  `message`; the sentences are in `ERROR_EXPLANATIONS`): `RecipientNotParticipant(account)`,
  `ParticipantNotAllowed(account)`, `TransfersAlreadyOpen()`. A `settle`, `fundOrder` or
  `simulateSettle` whose supplier or fee recipient is not a participant reverts with the first.
- `BurnReserveClient.checkOpenBuyback` reports `RecipientNotParticipant` for a desk that is not a
  participant; `EdsdBridgeClient.checkBridgeToL1` reports it for every bridge-out while closed
  (the L2StandardBridge cannot be admitted), and `checkBridgeToL2` warns when the L2 recipient is
  not a participant (the release reverts until it is admitted or transfers open; replayable).
- `EdsdBridgeClient.fromDeployment` on a deployment without L1EDSD throws `EdsdNotBridgedError`
  (a `DeploymentKeyError`); `isEdsdBridged(deployment)` asks first. `EdmClient` is unaffected.

## Example: USDvf to Ethereum and back

```ts
import { EdsdBridgeClient, EdmClient } from "@edma/sdk";

const bridge = EdsdBridgeClient.fromDeployment(deployment, { l2: l2Signer, l1: l1Provider });
const check = await bridge.checkBridgeToL1(amount);          // nothing is sent
if (!check.ok) throw new Error(`${check.errorName}: ${check.reason}`);
const out = await bridge.bridgeToL1(amount);                 // approve (if short) + bridgeERC20
// … prove and finalize on L1 (script/relay, or any OP Stack relayer) …
(await bridge.withdrawalStatus(out.txHash))[0].stage;       // "not-proven" | "proven" | "finalized" | "failed-replayable" | "unknown"
(await bridge.supplyCheck()).status;                         // "equal" | "in-transit" | "violated"

const back = new EdsdBridgeClient(bridge.addresses, { l2: l2Provider, l1: l1Signer });
await back.bridgeToL2(amount, { to: recipientOnL2 });        // bridgeERC20To on the L1StandardBridge; no approval (it burns)
```

Refused before anything is sent (`BridgeRefusedError`, with the preflight attached), each because
the transfer would revert or be lost:

| `errorName` | When | What the chain does if it is sent anyway (`{ skipChecks: true }`) |
| --- | --- | --- |
| `WrongRemoteToken` | the L1 token is not an OptimismMintableERC20 paired with this `EDSD`, not minted by this L1 bridge, or that bridge is not paired with this L2 bridge | L2 → L1: accepted on L2, escrowed under another pair, the finalize fails on L1 at every relay: lost. L1 → L2: the L1 bridge reverts ("wrong remote token …", `errorName` `Error`) |
| `RemoteTokenNotVerified` | the client has no L1 runner, so the pair cannot be checked | — |
| `UnsafeRecipient` | recipient is zero, the EDSD contract, L1EDSD or a bridge | zero: the mint / release on the other side reverts `ERC20InvalidReceiver` at every replay; the `EDSD` contract on the return leg: `InvalidRecipient`; the others: tokens stuck in the contract |
| `InsufficientFreeBalance` / `ERC20InsufficientBalance` | more than the FREE balance (`freeBalanceOf`; locked USDvf cannot leave), or more L1EDSD than held | the same revert |
| `EnforcedPause` | USDvf paused (out), L1EDSD paused (back) | the same revert |
| `RecipientNotParticipant` | USDvf is in its closed loop (D-30) and the L2StandardBridge is not a participant (out) | the same revert: the bridge's pull is refused |
| `Error` (onlyEOA) | `bridgeERC20` from a contract | "StandardBridge: function can only be called from an EOA"; give `to` (`bridgeERC20To`) |

Not refused, reported in `warnings`: L1EDSD paused while bridging out (the mint fails on L1 and is
replayable after the unpause), USDvf paused while bridging back (the release fails on L2, replayable).

`withdrawalStatus(l2TxHash)` (also a free function: `withdrawalStatus(receiptOrHash, l1, l2?)`)
reads only views: the withdrawal hash is recomputed from the `MessagePassed` log (and checked
against the hash in it), the portal is asked from the L1 messenger the withdrawal targets, then
`finalizedWithdrawals`, the proofs (`numProofSubmitters`, `provenWithdrawals`, game status,
blacklist) and the messenger's `successfulMessages` / `failedMessages`. It supports the
OptimismPortal2 of October 2024 (the devnet). On an op-contracts v9 portal (it names an
AnchorStateRegistry) it answers `stage: "unknown"` with the reason instead of guessing; use
`script/relay` there.

EDM on L2 and its burns:

```ts
const edm = EdmClient.fromDeployment(deployment, { l2: l2Signer, l1: l1Provider });
await edm.burn(amount);                     // burn(uint256): destroyed for good; event PermanentBurn
await edm.reportBurned();                   // minGasLimit = the token's MIN_REPORT_GAS_LIMIT, read from chain
const c = await edm.checkConsistency();
c.report;   // "in-sync" | "report-in-flight" (sent, not yet relayed: normal) | "not-reported" | "violated"
c.escrow;   // L1 escrow vs L2 supply + burned: "equal" | "in-transit" | "violated"
await edm.effectiveTotalSupply();           // EDM.totalSupply() on Ethereum − burnedOnL2
```

## Integrating USDvf on Ethereum

For exchanges, wallets and explorers. Sources: `packages/contracts/script/bridge/README.md` and
`src/bridge/L1EDSD.sol`.

- **The token.** USDvf on Ethereum is `L1EDSD` at the published address only: a standard ERC-20
  with **6 decimals** (as USDvf; the bridge moves raw amounts and never converts), no `permit`,
  no Permit2 pre-approval. Anyone can create another L1 token whose remote is USDvf; it is not
  USDvf and cannot touch L1EDSD's escrow.
- **How supply is backed.** USDvf is native on EDMA L2; bridging neither mints nor burns USDvf.
  Each L1EDSD is backed by one USDvf held by the `L2StandardBridge` for the pair:
  `L1EDSD.totalSupply() <= L2StandardBridge.deposits(EDSD, L1EDSD)`, equal once nothing is in
  transit (`EdsdBridgeClient.supplyCheck`). **USDvf's whole supply is `EDSD.totalSupply()` on L2**;
  L1EDSD is part of it, never an addition. Only the `L1StandardBridge` can mint or burn L1EDSD
  (fixed at construction); the supply is as trustworthy as the rollup's bridge contracts and the
  key that can upgrade them. The escrowed USDvf cannot be moved by any EDMA role.
- **Redemption.** L1EDSD has none: bridge back to EDMA L2, then `EDSD.requestRedemption` there.
- **Deposit / withdraw.** L1 → L2:
  `L1StandardBridge.bridgeERC20To(L1EDSD, EDSD, to, amount, 200000, "")`, no approval. L2 → L1:
  `approve` + `L2StandardBridge.bridgeERC20To(EDSD, L1EDSD, to, amount, 450000, "")`,
  then prove and finalize on Ethereum. Never pass another remote-token address; never send to
  the token or bridge contracts or to the zero address (lost for good).
  Only free (unlocked) USDvf can be bridged. The legacy `withdraw` / `withdrawTo` do not work for
  USDvf.
- **Withdrawal delay.** An L2 → L1 withdrawal can be finalized only after it is proven and the
  rollup's delays have passed. On public networks with permissioned proofs (op-contracts v9,
  dispute game type 5) and the standard values (7 days proof maturity, 3.5 days dispute-game
  finality delay), that is **7 days** from proof to finalization (testnet rehearsal of 1 Dec
  2026). The local devnet uses seconds. L1 → L2 deposits arrive in minutes.
- **Pause.** A guardian (`PAUSER_ROLE`) can pause L1EDSD; only the default admin (a multisig,
  handed over in two steps with a delay, never renounced) unpauses. While paused nothing moves:
  transfers, mint and burn revert. USDvf on L2 has its own pause with the same rules.
- **Failed messages are replayed, not lost.** A withdrawal finalized while L1EDSD is paused:
  the mint reverts, the L1CrossDomainMessenger records the message as failed, the USDvf waits in
  the L2 escrow, and anyone can replay it (`relayMessage` on the L1 messenger with the same six
  arguments) after the unpause; `withdrawalStatus` reports `failed-replayable`. A deposit landing
  while USDvf is paused on L2: the same on the L2 messenger. Bridging back while L1EDSD is paused
  reverts at once (nothing is sent). A message to an address the token refuses (zero, the `EDSD`
  contract) fails at every replay.
- **Events.** On L1EDSD, `Mint` / `Burn` are the bridge's (with a `Transfer` from / to zero);
  on L2EDM, `Mint` / `Burn` are bridge deposits / withdrawals and `PermanentBurn` is a holder's
  burn.

## Parity with the contracts

`packages/contracts/test/sdk/` runs the built SDK against the contracts in the Hardhat network.
The chain's own computation is the oracle for every hash, subject, digest, quote and reason.

| Test file | What it pins |
| --- | --- |
| `Parity.test.js` | every hash, digest, key and role id the SDK computes equals the contract's own computation |
| `Abi.test.js` | `abis.ts` equals the compiled artifacts (fifteen contracts, the bridge tokens included); every custom error and every event decodes; the OP Stack events decode; every `E_*` code in the Solidity sources has an explanation |
| `Trade.test.js` | `EdmaClient`: order lifecycle, settle, USDvf, pause state, fee terms and quotes, roles, `simulateSettle` for every reason code, wrong consumer, rejected claims, reverts |
| `Registry.test.js` | `RegistryClient` and `GateClient` |
| `Burn.test.js` | `BurnReserveClient`: limits, price bound, every preflight against the real revert, roles |
| `Energy.test.js` | `EnergyClient`: devices, windows, serials (client-side and forced), allow-lists, simulations, roles |
| `Export.test.js` | `ExporterClient` and `MirrorClient`, the stale-status helpers, `statusDetail` through supersession and delivery |
| `Bridge.test.js` | `EdsdBridgeClient` and `EdmClient` on the real tokens with the StandardBridge / messenger mocks (ports of the OP Stack code paths): every refusal against what the chain does when the transfer is sent anyway; `withdrawalStatus` hashes against withdrawals a real devnet hashed on-chain, its stages against a scripted October-2024 portal; `fromDeployment` of every client |
| `WriteOptions.test.js` | `withTxOptions` (nonce counter across held clients, gas and fee fields, legacy pricing), confirmations, finality, `waitForFinality` on a reorganised block and on a timeout, the receipt `settle` builds from its own transaction, the attestation validity default |
| `Events.test.js` | `scanLogs` / `logPages` chunks and halving, block tags, the paginated exporter and role scans with their defaults, `statusDetail` with every tag, `EventIndexer` (checkpoints, bounded polls, confirmations, reorganisation and rewind) |
| `Devnet.test.js` | read-only, against the running devnet (skipped elsewhere): the indexer on op-geth's safe head, `waitForFinality` on safe / finalized, `simulateSettle`, `simulateVerifyAs` as TradeSettlement, `checkTransfer`; sends no transaction (checks the dev keys' nonces) |
| `Cents.test.js` | `cents.ts` against the golden vectors shared with `test/libraries/CentMath.test.js`, and against `CentMath` itself on 10,000 random (amount, bps) pairs |
| `Loader.test.js` | the stale-build guard of the test loader |

## Build and test (Docker only)

Nothing is run on the host: the TypeScript compiler and Hardhat both run in a container, with
the dependencies of the Docker volume `edma-contracts-work`.

```sh
packages/sdk/scripts/build.sh            # tsc → packages/sdk/dist, and a copy of the js in packages/contracts/test/sdk/dist
packages/sdk/scripts/build.sh --check    # tsc --noEmit
packages/sdk/scripts/test.sh             # build, then the test/sdk files in Hardhat
packages/sdk/scripts/pack.sh             # build from src/ and pack → packages/sdk/pack/edma-sdk-<version>.tgz
packages/sdk/scripts/pack.sh --test      # … then install it into an empty project in a clean container and load it
scripts/docker-hardhat.sh --only "src test script" -- test    # the full contract suite (from edma-contracts/; build first)
# read-only against the running devnet (deployments/devnet/addresses.json); sends no transaction:
scripts/docker-hardhat.sh --devnet --only "src test/sdk" -- test test/sdk/Devnet.test.js --network edma_devnet
```

### Installing the SDK in another project

The package is not published (it is `private`) and `dist/` is not committed. `pack.sh` builds it
from `src/` in Docker and runs `npm pack`: the tarball holds `package.json`, this README and
`dist/` (JavaScript and `.d.ts` declarations, and `SOURCE_SHA256`, the fingerprint of the
sources it was built from). npm gives every file a fixed timestamp, so the same sources give the
same tarball; its SHA-256 is written next to it. An integrator installs it from a file path:

```sh
npm install /path/to/edma-sdk-0.7.0.tgz     # ethers ^6.13 comes from the integrator's registry
```

```ts
import { EdmaClient, EventIndexer, waitForFinality } from "@edma/sdk"; // CommonJS: require("@edma/sdk")
```

`pack.sh --test` checks exactly that in a clean `node:22` container: `npm install` of the tarball
into an empty project (ethers from the npm registry; without network access it says so and
takes ethers from the Docker volume), `require("@edma/sdk")` with its main exports, and a
`tsc --strict` compile against the installed declarations.

### The tests cannot run against a stale build

Every build carries `dist/SOURCE_SHA256`: the SHA-256 of `src/*.ts` concatenated in byte order
of the file names. The test loader (`test/sdk/_sdk.js`) recomputes it from the sources before
loading anything and **stops with `STALE BUILD` — no test runs — when it differs**:

- `scripts/docker-hardhat.sh` mounts `packages/sdk` read-only into the test container and sets
  `EDMA_SDK_DIR`. The loader checks `$EDMA_SDK_DIR/dist` against `$EDMA_SDK_DIR/src` and loads
  the package from the mount itself (so the copy is not what is tested).
- In a full checkout without the mount it checks `test/sdk/dist` against `packages/sdk/src`.
- Where the sources cannot be seen it loads `test/sdk/dist`; `packages/sdk/scripts/test.sh`
  passes the fingerprint of the current sources (`EDMA_SDK_SOURCE_SHA256`) and the build must
  carry it. With neither, the loader prints that the guard could not run.

So after an edit under `packages/sdk/src` you either run `build.sh` or the tests tell you to.

When a contract's interface changes, regenerate the ABIs, then build:

```sh
scripts/docker-hardhat.sh --only "src test/sdk" --out /some/empty/dir -- run test/sdk/gen-abis.js
cp /some/empty/dir/abis.ts packages/sdk/src/abis.ts
packages/sdk/scripts/build.sh
```

`Abi.test.js` fails until this is done, naming the contract whose ABI moved.

With a working `npm install` on the host, `npm run build` (`tsc`) and `npm run typecheck` do the same.

## Changes in 0.8.0

- Market orders: `createMarketOrder`, `fundMarketOrder`, `allocate` (returns the index),
  `acceptAllocation`, `revokeAllocation`, `amendMilestones`, `setMaxAdvanceBps`,
  `setArbitrationSchema`; reads `isMarketOrder`, `getMarketOrder`, `getMarketMilestone`,
  `getAllocations`, `maxAdvanceBps`, `arbitrationSchemaId`, `marketModule`, `marketFeeCodes`,
  `marketLimits`, `arbiterClaimFor`.
- `marketGasLimit` and `MARKET_GAS_LIMIT_CAP`; `cancelOrder` sends an explicit gas limit for a
  market order (an ordinary order still uses the node's estimate).
- Types: `MilestoneStatus.REPLACED`, `AllocationStatus`, `RevokeReason`, `MarketMilestoneInput`,
  `AmendedMilestoneInput`, `AllocationInput`, `MarketOrder`, `MarketMilestone`, `Allocation`,
  `MarketLimits`.
- `simulateSettle` derives `E_APPROVER_MISMATCH` and `E_SUBSUPPLIER_NOT_PARTICIPANT` and follows the
  arbiter path; `REASONS` explains both codes.
- ABIs regenerated; `TradeSettlementMarket` added (sixteen contracts); explanations for the market
  errors.

## Changes in 0.7.0

For integrators running the SDK in production. New API, nothing removed; one default changed
(the attestation validity window) and one error type (`EdmaClient.fromDeployment`).

- `EdmaClient.fromDeployment` throws a `DeploymentKeyError` (key `contracts.TradeSettlement`,
  `contracts.PoVGate` or `contracts.EDSD`) through `deploymentAddress`, like every other
  client, instead of a plain `Error`; a missing `contracts` section or a zero address is the
  same error. `contracts.FeeRouter` stays optional.
- Write options: `withTxOptions(options)` on every client returns a copy whose writes use
  `nonce`, `gasLimit`, `gasPrice` or `maxFeePerGas` / `maxPriorityFeePerGas`, `confirmations`,
  `timeoutMs`, `finality` ("mined" | "safe" | "finalized") and `pollIntervalMs`; `txOptions` reads
  them back; `checkWriteOptions` validates. Types `WriteOptions`, `TxOverrides`, `WaitPolicy`,
  `Finality`.
- OP Stack finality: `waitForFinality(provider, mined, "safe" | "finalized", { pollIntervalMs,
  timeoutMs })` with `TransactionReorgedError` and `FinalityTimeoutError`; `TxResult` has
  `blockHash`.
- Block tags: `resolveBlockNumber(provider, tag)`. `MirrorClient.statusDetail(recordId, tag)`
  accepts "latest", "safe", "finalized", "pending", numbers, bigints, decimal and hex strings
  (it did `Number(tag)`, so a named tag read at block NaN).
- Paginated scans: `scanLogs`, `logPages`, `DEFAULT_LOG_CHUNK_SIZE`, `LogRange`. The exporter's
  `exportedRecords` / `staleRecords` / `exportStaleStatuses` and `RoleAdmin.holdersOf` /
  `roleHolders` read in chunks and also take a `{ fromBlock, toBlock, chunkSize }` object
  (`exportStaleStatuses` also `minGasLimit` in it). `ExporterClient.fromDeployment` sets
  `deploymentBlock` (the file's `blockNumber`), the default start of its scans.
- `EventIndexer` (`poll(checkpoint)`, `scan`, `events`, `fromDeployment`) with `IndexedEvent`,
  `IndexerCheckpoint`, `IndexerPoll`, `ReorgReport`, `EventIndexerOptions`.
- `AttestorSigner.attest` without `expiresAt` / `ttlSeconds`: min(3600, the schema's
  `maxAgeSeconds`) instead of 3600 always; `defaultTtlSeconds(claim)`,
  `DEFAULT_ATTESTATION_TTL_SECONDS`.
- `EdmaClient.settle` builds `receipt` from its own mined transaction (the `MilestoneSettled`
  event, the fee `Transfer`s, the block's timestamp) instead of reading `getReceipt` after
  mining; `getReceipt` is read, pinned to the transaction's block, only when the fee shares
  cannot be told apart from the logs.
- `scripts/pack.sh [--test]`: an installable tarball (see
  [Installing the SDK in another project](#installing-the-sdk-in-another-project)).
- Example `trade-erp.js`: `ErpOrderSync` uses `EventIndexer`; `verify-record.js` uses `scanLogs`.

## Changes in 0.6.0

USDvf is a closed loop at launch (spec decision D-30). New API, nothing removed:

- ABIs regenerated: `EDSD_ABI` has `admitParticipant(address)`, `admitParticipants(address[])`,
  `removeParticipant(address)`, `removeParticipants(address[])`, `openTransfers()`, the views
  `isParticipant(address)` and `transfersOpen()`, the events `ParticipantSet(address indexed
  account, bool admitted)` and `TransfersOpened(address indexed by)`, and the errors
  `RecipientNotParticipant(address account)`, `ParticipantNotAllowed(address account)`,
  `TransfersAlreadyOpen()`.
- `EdmaClient`: `transfersOpen()`, `isParticipant(account)`, `canReceive(account)` (client-side:
  `transfersOpen || isParticipant`, one block), `closedLoopState(accounts)`,
  `checkTransfer(to, amount, from?)` (views + simulation, names `RecipientNotParticipant`),
  `admitParticipant`, `admitParticipants`, `removeParticipant`, `removeParticipants`,
  `openTransfers`. Free function `canBeParticipant(account, edsd?)` and the constants
  `OP_STACK_PREDEPLOY_FIRST` / `OP_STACK_PREDEPLOY_LAST`.
- `decode.ts`: `ERROR_EXPLANATIONS` and `explainError(name)`; `DecodedError.explanation` (new,
  optional) for the three closed-loop errors, whose `message` now ends with that sentence.
- `deployment.ts`: the `closedLoop` section (`DeploymentFile.closedLoop`,
  `closedLoopFromDeployment`); `bridge.L1EDSD` / `bridge.edsd` may be null: `isEdsdBridged`, and
  `edsdBridgeAddressesFromDeployment` / `EdsdBridgeClient.fromDeployment` throw
  `EdsdNotBridgedError` (a `DeploymentKeyError` with key `bridge.L1EDSD`, as before) instead of a
  plain missing-key error.
- `EdsdBridgeClient.checkBridgeToL1` refuses with `RecipientNotParticipant` while closed;
  `checkBridgeToL2` warns about a recipient that is not a participant.
- `BurnReserveClient.checkOpenBuyback` lists `RecipientNotParticipant` for a desk that is not a
  participant.

Behaviour to know: on a closed `EDSD`, every recipient of `fundOrder` (the supplier's lock),
`settle` (supplier, treasury, burn reserve) and a buyback desk must be admitted first.

## Changes in 0.5.3

ABIs regenerated for the hardening of spec decision D-29; no function or event changed, three
custom errors are new, and the decoder names them:

- `EDSD_ABI`: `VerifierNotContract(address verifier)` — `setHolderVerifier` with a non-zero
  address that has no code.
- `ENERGY_APPLICATION_ABI`: `RegistryFormatUnsatisfiable(uint8 fieldCount, uint256 maxFieldCount)` —
  `setRegistryFormat` above 64 fields (`EnergyClient.setRegistryFormat` documents it).
- `POV_REGISTRY_ABI`: `GateRegistryMismatch(address gate)` — `setGate` with a gate whose
  `registry()` is not this registry.

Behaviour that changed without a new error: `TradeSettlement.setTreasury` / `setBurnReserve` (and
the constructor) also revert `InvalidRecipient` for the settlement contract itself and for an OP
Stack predeploy; `changeDefaultAdminDelay` checks the role before the 30-day bound
(`AccessControlUnauthorizedAccount` first).

## Changes in 0.5.2

The contracts' gas floors for messages to Ethereum were re-sized for the Amsterdam fork
(EIP-8037 state-gas pricing, live on Sepolia since 6 Oct 2026; spec decision D-27): the exporter's
record floor is 2,200,000, the status floor 250,000, the attestor floor `200,000 + 335,000 × n`
(new exporter constants `ATTESTORS_BASE_GAS_LIMIT`, `ATTESTOR_GAS_LIMIT` and view
`minAttestorsGasLimit(recordId)`; `MIN_ATTESTORS_GAS_LIMIT` is the floor of 16 attestors,
5,560,000), the ceiling 10,000,000, and `L2EDM.MIN_REPORT_GAS_LIMIT` 400,000.

- `ExporterClient.gasLimits()` also returns `attestorsBase` and `perAttestor`; new
  `ExporterClient.minAttestorsGasLimit(recordId)`; `exportAttestors` defaults to the record's own
  floor instead of the flat constant. ABIs regenerated (`POV_EXPORTER_ABI` has the new members).
- `DEFAULT_BRIDGE_GAS_LIMIT` (L2 → L1, used by `bridgeToL1`) is **450,000** (was 200,000): the
  L1 bridge's finalize with a first `L1EDSD` mint used 275,802 gas on Amsterdam. New
  `DEFAULT_DEPOSIT_GAS_LIMIT` = 200,000 is the default of `bridgeToL2` (deposits: the L2 is not
  repriced, and a deposit pays for its gas limit on L1).

Nothing else changed. An exporter or `L2EDM` deployed before this change keeps its old floors;
the SDK reads whatever the deployed contract says.

## Changes in 0.5.1

The settlement token's public name and symbol changed: it is **USD Verified**, symbol **USDvf**
(6 decimals, unchanged) on EDMA L2, and **USD Verified (bridged)**, symbol **USDvf**, on Ethereum
(both were formerly displayed under the internal name `EDSD`). `name()` and `symbol()` of the
deployed contracts return the new values. Reason texts, thrown error messages and doc comments say
USDvf; new constants `TOKEN_NAME`, `TOKEN_SYMBOL` and `BRIDGED_TOKEN_NAME` carry the public names.

**Not changed:** identifiers. Contract names (`EDSD`, `L1EDSD`), the ABIs, classes and methods
(`EdsdBridgeClient`, `edsdRoles`, `approveEdsd`, `setMinEdmPerEdsd`, …), fields (`edsd`,
`edsdAmount`, …), types (`EdsdTotals`, `EdsdBridgeAddresses`, …) and deployment keys
(`contracts.EDSD`, `bridge.L1EDSD`, `bridge.edsd.*`) keep the internal name. Code that compares a
reason or error message text containing the old token name must be updated.

## Changes from 0.4.0

0.5.0 adds the bridge tokens and follows the contracts after the second review. **Breaking or
behaviour-changing:**

- `ABIS`, `CONTRACT_NAMES` list fifteen contracts (`L1EDSD`, `L2EDM`, `L1EDMBurnLedger` added):
  code that iterates them sees three more.
- Errors declared by several contracts list the bridge tokens too in `decoded.contracts`
  (`DefaultAdminRequired`, `EnforcedPause`, `ZeroAddress`, `AccessControl…`, ERC-20 errors, …);
  code comparing that list exactly must be updated.
- `decodeLog` / `decodeLogs` without an address book now also decode the OP Stack events
  (`StandardBridge`, `CrossDomainMessenger`, `L2ToL1MessagePasser`, `OptimismPortal2`): logs that
  were dropped as foreign come back decoded. Pass an address book to restrict.
- `interfaceOf` / `contractOf` also accept the OP Stack names.
- `checkOpenBuyback`: when the period is shut by opened-and-cancelled buybacks, the reason text
  starts differently (the `errorName` is unchanged) and `shutByCancelledBuybacks` is set.

**Added:** `EdsdBridgeClient`, `EdmClient`, `BridgeRefusedError`; `withdrawalStatus`,
`parseWithdrawals`, `hashWithdrawal`, `hashCrossDomainMessage`, `decodeVersionedNonce`,
`decodeWithdrawalMessage`, the OP Stack ABIs and predeploy addresses, `DEFAULT_BRIDGE_GAS_LIMIT`;
`fromDeployment` on `RegistryClient`, `GateClient`, `BurnReserveClient`, `EnergyClient`,
`ExporterClient`, `MirrorClient`, `EdsdBridgeClient`, `EdmClient` (and `EdmaClient` as before),
`DeploymentKeyError`, `deploymentAddress`; `DeploymentFile` gained the optional `burn`, `energy`,
`export` and `bridge` sections; `MirrorClient.statusDetail`; `sameSerialKey`;
`BuybackPreflight.shutByCancelledBuybacks`.
After the third review: `EnergyClient.setRegistryFormat` / `registryFormat`, `fitsSerialFormat`,
an optional `fieldCount` on `serialKeyHashOf` / `serialKeyOf` / `bindFactOf` / `carbonFactOf` /
`sameSerialKey` (default 0: unchanged), `SerialNotCanonicalError.errorName` may be
`SerialFormatMismatch`; `EdmaClient.isRetiredController`; `simulateSettle` derives the new
TradeSettlement reason `E_LOCK_RECLAIMED`; the ABIs carry the new functions, events and errors
(`EDSD`: `isRetiredController`, `ControllerRetired`, `ControllerRetiredForGood`; TradeSettlement
`SupplierNotAllowed`; EnergyApplication / EnergyCertificate `setRegistryFormat`,
`registryFormat`, `registryFormatOf`, `RegistryFormatSet`, `RegistryFormatLocked`,
`SerialFormatMismatch`).

`fromDeployment` reads these keys of `addresses.json` (the first one present wins; a missing one
throws `DeploymentKeyError` naming it):
`contracts.{TradeSettlement, PoVGate, EDSD, FeeRouter, PoVRegistry, BurnReserve, EnergyApplication, EnergyLedger, EnergyCertificate, PoVExporter}`,
`trade.burnReserve`, `export.mirror` / `export.l1.PoVMirror`, `export.exporter`, and in the
`bridge` section (script/lib/bridge.js): `L1EDSD` / `edsd.l1Token`, `edsd.l2Token`,
`l2StandardBridge`, `l1StandardBridge`, `L2EDM` / `edm.l2Token`, `L1EDMBurnLedger` / `edm.ledger`.

## Changes after the second review (0.4.0)

The contracts changed again after the second internal review; the SDK follows.

- Registry: `setAttestorStatus(…, ACTIVE, …)` on a SUSPENDED key reverts `ReinstatementNotAllowed` (admit a new key instead). New reads `approvedSince(factType, attestor)`, `networkSuspensionLiftedAt(attestor)`, `earliestIssuedAt(appId, attestor, sharedFactType?)`. `attestorContext(…).activeSince` for a shared fact type is the later of `activeSince` and `approvedSince`.
- Serials: a leading, trailing or doubled `-` is not canonical; `serialKeyOf` / `bindFactOf` / `carbonFactOf` ignore hyphens (new `serialKeyHashOf`); `canonicalSerial` collapses and trims hyphens. Values computed with the earlier rule differ for every serial that contains a hyphen.
- `EDSD` (`EdmaClient`): `reclaimFor(controller, lockId, refundRef)` (admin; only for a controller without CONTROLLER_ROLE), `lockedByController(controller?)`; error `ControllerStillActive`.
- BurnReserve: errors `BuybackTooSmall`, `OutstandingAboveCap`; `minBuybackAmount()`, `openedInPeriod()`; `BurnTotals.minBuybackAmount`; `periodAllowance` is now `periodCap − max(withdrawnInPeriod, edsdOutstanding)` (0 below the minimum buyback); `checkOpenBuyback` reports the two new errors.
- TradeSettlement: `createOrder` reverts `SchemaNotGlobal` for a milestone on a local schema.
- Export: `MirrorClient.storedStatusOf`, `isSuperseded`; `statusOf` / `isValid` / `getRecord` report a superseded record REVOKED. `ExporterClient.setMirror` is for the registry's network admin (`NotNetworkAdmin`; `NotDeployer` is gone).
- Admin delay: `changeDefaultAdminDelay` above 30 days reverts `DefaultAdminDelayTooLong`; `MAX_DEFAULT_ADMIN_DELAY()` on `EDSD`, TradeSettlement, FeeRouter, BurnReserve and EnergyApplication.

## Changes from 0.3.0

0.4.0 follows the contracts after the review fixes. **Breaking:**

Attestations
- The EIP-712 type gained `address consumer` (`ATTESTATION_TYPE`, `ATTESTATION_TYPEHASH`, `ATTESTATION_TYPES`). Signatures made with 0.3.0 are not accepted by the new gate.
- `new AttestorSigner(signer, chainId, gate, consumer)`: the consumer is a required fourth argument.
- `attestationDigest(chainId, gate, claim, role, consumer, issuedAt, expiresAt)` and `recoverAttestor(chainId, gate, claim, consumer, attestation)`: `consumer` inserted. The old argument order throws instead of signing something else.
- `GateClient.attestorSigner(signer, consumer)` and `GateClient.attestationDigest(claim, role, consumer, issuedAt, expiresAt)`: `consumer` required. Use `EdmaClient.attestorSigner(signer)` / `EnergyClient.attestorSigner(signer)`.

Registry
- `attestorContext(appId, attestor, role, sharedFactType?)` returns `{ orgId, status, networkSuspended, holdsRole, networkApproved, activeSince }`.
- A global schema needs its purpose registered by the network (`registerFactPurpose`) and its attestors approved (`setFactTypeAttestor`).
- Errors `NotNetworkAdmin` and `SchemaNotFound` now carry arguments.

Trade, USDvf, fees
- `Lock` gained `controller`; `getLock(lockId, controller = settlement)` reads `EDSD.getLock(controller, lockId)`. Events `LockedMint`, `Released`, `Reclaimed` gained `controller`.
- `quoteMilestoneFee` uses the order's fixed terms for a funded order (it used the router's current configuration) and returns `MilestoneFeeQuote` (adds `rateBps`, `cumulativeCapBps`, `trancheCap`, `termsFrom`).
- `simulateSettle` returns `SimulatedSettle` (adds `reason`, `explanation`, `reasonFrom`, `blockNumber`).
- FeeRouter: `admin()` / `transferAdmin` / `acceptAdmin` are gone from the ABI (AccessControl default admin instead).
- `FeeConfig.cumulativeCapBps` is never 0 for an active fee.

Burn reserve
- `Buyback` gained `edsdCovered`; `BurnTotals` gained `periodCap`, `periodLength`, `minEdmPerEdsd`, `withdrawnInPeriod`, `periodAllowance`; `BurnLimits` gained `maxBuybacksPerPeriod`, `edsdUnit`, `minPeriod`, `maxPeriod`.
- `CloseBuybackResult.edsdAmount` is replaced by `edsdCovered` and `edsdReturned` (event `BuybackClosed` renamed its field).
- A deployed reserve needs `setMinEdmPerEdsd` before any buyback.

Energy
- `registerDevice(device: DeviceInput)` takes an object: `{ deviceId, producer, metadataHash, maxPowerWatts, validFrom, replaces? }`. There is no default maximum power.
- `setDeviceActive` is removed (the contract has no temporary switch-off); use `retireDevice` (final).
- `Device`: `active` is gone; added `retired`, `validFrom`, `validUntil`, `replaces`, `replacedBy`; `maxPowerWatts` is a `bigint` (uint64).
- `meterSubjectOf(deviceId, producer, windowStart, windowEnd, kWh)` and `bindSubjectOf(tokenId, registryId, serial, programmeType)`: one more argument each. `meterClaimFor` / `bindClaimFor` read the producer / the programme type from the chain.
- `maxKWhOf` returns a `bigint` (0 watts no longer means "no bound": it returns `0n`).
- `bindSerial`, `submitCarbonClaim` and the claim builders throw `SerialNotCanonicalError` for a non-canonical serial unless `{ skipSerialCheck: true }`.
- The application's event is `CLESerialBound` (was `SerialBound`); `BindSerialResult` gained `programmeType`.
- `simulateMeterWindow` returns `SimulatedMeterWindow` (adds the reason fields). The exact window of an existing entry is `E_WINDOW_ALREADY_MINTED` (it was the gate's `E_FACT_ALREADY_CLAIMED`).
- `EnergyConstants` gained `maxValidFromLead`, `maxSerialLength`.
- Errors: `CertificateRetired` → `CertificateIsRetired`; `SerialAlreadyUsed` has a third argument `tokenId`; `DeviceInactive` is gone.

**Added:**
- `roles.ts`: `RoleAdmin`, `CONTRACT_ROLES`, `DEFAULT_ADMIN_ROLE`, `roleId`; `EdmaClient.settlementRoles`, `.edsdRoles`, `.feeRouterRoles()`, `BurnReserveClient.roles`, `EnergyClient.roles`.
- Signer: `isSignedFor`, `requireConsumer`, `SignedAttestation`; `EdmaClient` / `EnergyClient`: `consumer`, `attestorSigner`, `checkSignatures`; `EdmaClient.chainId`.
- Gate: `simulateVerifyAs` (function and method), `maxAttestations`.
- Registry: `registerFactPurpose`, `isFactPurposeRegistered`, `setFactTypeAttestor`, `isFactTypeAttestor`, `activeSince`, `maxAttestations`, `minMaxAgeSeconds`, `attestorContextFor`.
- Trade: `feeTermsOf`, `trancheFeeCapOf`, `feeTerms`, `trancheCap`, `computeFee`, `feeLimits`, `setGlobalFee`, `setCorridorOverride`, `clearCorridorOverride`, `setTreasury`, `setBurnReserve`.
- Burn: `periodCap`, `periodLength`, `minEdmPerEdsd`, `minEdmFor`, `withdrawnInPeriod`, `periodAllowance`, `setPeriodLimit`, `setMinEdmPerEdsd`, `checkOpenBuyback`, `checkCloseBuyback`, `checkCancelBuyback`; `minEdmFor` in `evidence.ts`.
- Energy: `retireDevice`, `setRegistryAllowed`, `registryAllowed`, `setEnergyProgramme`, `energyProgrammeAllowed`, `deviceOfMetadata`, `maxSerialLength`, `canonicalSerial`, `isCanonicalSerialOnChain`, `simulateBindSerial`, `simulateCarbonClaim`; `canonicalSerial`, `isCanonicalSerial`, `serialProblem`, `assertCanonicalSerial`, `SerialNotCanonicalError`, `MAX_SERIAL_LENGTH` in `evidence.ts`.
- Export: `isStatusStale`, `exportedRecords`, `staleRecords`, `exportStaleStatuses`.
- Reasons: `E_ATTESTOR_NOT_NETWORK_APPROVED`, `E_SIGNED_WHILE_INACTIVE`, `E_WINDOW_ALREADY_MINTED`.
