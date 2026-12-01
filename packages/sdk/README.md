# @edma/sdk

TypeScript client (ethers v6) for the EDMA L2 contracts. Version 0.4.0 follows the contracts
after the review fixes; it is not compatible with 0.3.0 (see [Changes from 0.3.0](#changes-from-030)).

| Module | What it does |
| --- | --- |
| `evidence.ts` | Deterministic hashing. Evidence: `povHashOf` (canonical JSON → keccak256), `billOfLadingFactHash`. Trade: `subjectOf`, `uniquenessKeyOf`, `receiptIdOf`. Records: `attestorsHashOf`, `recordHashOf`, `recordIdOf`, `RECORD_TYPEHASH`. Energy: `meterSubjectOf`, `meterFactOf`, `bindSubjectOf`, `carbonSubjectOf`, `serialKeyOf`. Registry serials: `canonicalSerial`, `isCanonicalSerial`, `serialProblem`, `assertCanonicalSerial`. Burn: `impliedPrice`, `minEdmFor` |
| `signer.ts` | `AttestorSigner`: EIP-712 attestations in the gate's domain (`"EDMA PoV"`, version `"1"`), signed for ONE consumer contract; `attestationDigest`, `recoverAttestor`, `isSignedFor` |
| `decode.ts` | Readable outcomes: `describeOutcome` (the `Outcome` enum + the `E_*` reason), `decodeError` (every custom error of every contract), `decodeLogs` (every event), `EdmaRevertError` |
| `roles.ts` | `RoleAdmin`: the AccessControl roles of EDSD, TradeSettlement, FeeRouter, BurnReserve and EnergyApplication — `hasRole` / `grantRole` / `revokeRole` / `renounceRole` by role name, the two-step default-admin hand-over with its delay, and who holds what (`holdersOf`, `roleHolders`, `rolesOf`) |
| `client.ts` | `EdmaClient`: TradeSettlement, EDSD and FeeRouter — order lifecycle, `settle` in one transaction, `simulateSettle` with the reason, locks (per controller), redemption, pause state, fee terms fixed at funding and fee quoting, fee-router administration, `settlementRoles` / `edsdRoles` / `feeRouterRoles()` |
| `gate.ts` | `GateClient`: records and their attestors, pause / unpause, revoke, `checkRecordHash`, `simulateVerifyAs` (the gate's full result for a consumer contract) |
| `registry.ts` | `RegistryClient`: applications (two-step transfer), consumers, schemas, attestors and their active period, guardian, shared fact types (allow-list, purposes, network-approved attestors) |
| `burn.ts` | `BurnReserveClient`: buyback (open / close / cancel), burn, totals, the period limit and the price bound, preflight checks (`checkOpenBuyback`, `checkCloseBuyback`, `checkCancelBuyback`), `roles` |
| `energy.ts` | `EnergyClient`: devices (validity interval, retirement, hand-over), meter-window claims and submission (with the `prevEntryId` hint lookup), ETT, CLE mint, canonical serials, registry and programme allow-lists, serial binding, carbon claims, simulations with the reason, `roles` |
| `export.ts` | `ExporterClient` (L2) and `MirrorClient` (L1): export a record and its attestors, find and send stale statuses (`isStatusStale`, `staleRecords`, `exportStaleStatuses`), read the mirrored record, recompute and check its hash |
| `abis.ts` | The ABIs of the twelve contracts, generated from the compiled artifacts |
| `types.ts` | The Solidity structs and enums as TypeScript types |

A client built on a `Provider` is read-only; built on a `Signer` it can send transactions.
Every write waits until its transaction is mined and returns `{ txHash, blockNumber, events }`,
`events` being the decoded logs of the EDMA contracts.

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
Take `issuedAt` from the chain, and not earlier than `RegistryClient.activeSince(appId, attestor)`:
what a key signed before its admission or during a suspension is `E_SIGNED_WHILE_INACTIVE`.
For a schema on a shared ("global") fact type the network must also approve the key
(`RegistryClient.setFactTypeAttestor`), else `E_ATTESTOR_NOT_NETWORK_APPROVED`.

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
| `isCanonicalSerial(s)` | the on-chain rule exactly (`EnergyCertificate.isCanonicalSerial`): every byte in the alphabet, at least one; no length limit |
| `serialProblem(s, max?)` | `null`, or the error the application reverts with, in its order: `"EmptySerial"`, `"SerialTooLong"`, `"SerialNotCanonical"` |
| `canonicalSerial(raw, max?)` | converts: trims, upper-cases ASCII letters, writes `/` `_` `.` and runs of inner whitespace as `-`. Anything else that is not canonical (accented letters, `#`, …) throws `SerialNotCanonicalError`; nothing is dropped silently |
| `assertCanonicalSerial(s, max?)` | throws unless already canonical; converts nothing |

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
await burnAsAdmin.setMinEdmPerEdsd(4n * 10n ** 18n);        // at least 4 EDM per EDSD (EDM costs at most 0.25)

const check = await burn.checkOpenBuyback(amount, offRampWallet, ticketRef);
if (!check.ok) throw new Error(`${check.errorName}: ${check.reason}`);
//   "PeriodCapExceeded: 400.0 EDSD was already opened in the last 2592000 seconds; 201.0 more would pass
//    the period cap of 600.0 EDSD (still available: 200.0 EDSD)"
const { id } = await burn.openBuyback(amount, offRampWallet, ticketRef);

const close = await burn.checkCloseBuyback(id, edmBought, purchaseRef);
close.minEdm;        // least EDM the close must declare (minEdmFor): below it → PriceAboveBound
close.edmToBurn;     // what will be pulled and burned
close.edsdToReturn;  // non-zero only on the close that reaches the burn cap (approve that EDSD too)
```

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
```

The gas floors (`MIN_RECORD_GAS_LIMIT` is 450,000 on the current exporter) are read from the
exporter (`gasLimits()`), never written into the SDK: the defaults of `exportRecord`,
`exportStatus` and `exportAttestors` are the deployed contract's own minimums.

## Parity with the contracts

`packages/contracts/test/sdk/` runs the built SDK against the contracts in the Hardhat network.
The chain's own computation is the oracle for every hash, subject, digest, quote and reason.

| Test file | What it pins |
| --- | --- |
| `Parity.test.js` | every hash, digest, key and role id the SDK computes equals the contract's own computation |
| `Abi.test.js` | `abis.ts` equals the compiled artifacts; every custom error and every event decodes; every `E_*` code in the Solidity sources has an explanation |
| `Trade.test.js` | `EdmaClient`: order lifecycle, settle, EDSD, pause state, fee terms and quotes, roles, `simulateSettle` for every reason code, wrong consumer, rejected claims, reverts |
| `Registry.test.js` | `RegistryClient` and `GateClient` |
| `Burn.test.js` | `BurnReserveClient`: limits, price bound, every preflight against the real revert, roles |
| `Energy.test.js` | `EnergyClient`: devices, windows, serials (client-side and forced), allow-lists, simulations, roles |
| `Export.test.js` | `ExporterClient` and `MirrorClient`, the stale-status helpers |
| `Loader.test.js` | the stale-build guard of the test loader |

## Build and test (Docker only)

Nothing is run on the host: the TypeScript compiler and Hardhat both run in a container, with
the dependencies of the Docker volume `edma-contracts-work`.

```sh
packages/sdk/scripts/build.sh            # tsc → packages/sdk/dist, and a copy of the js in packages/contracts/test/sdk/dist
packages/sdk/scripts/build.sh --check    # tsc --noEmit
packages/sdk/scripts/test.sh             # build, then the test/sdk files in Hardhat
scripts/docker-hardhat.sh --only "src test script" -- test    # the full contract suite (from edma-contracts/; build first)
```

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

Trade, EDSD, fees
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
