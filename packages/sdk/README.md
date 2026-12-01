# @edma/sdk

TypeScript client (ethers v6) for the EDMA L2 contracts.

| Module | What it does |
| --- | --- |
| `evidence.ts` | Deterministic hashing. Evidence: `povHashOf` (canonical JSON → keccak256), `billOfLadingFactHash`. Trade: `subjectOf`, `uniquenessKeyOf`, `receiptIdOf`. Records: `attestorsHashOf`, `recordHashOf`, `recordIdOf`, `RECORD_TYPEHASH`. Energy: `meterSubjectOf`, `meterFactOf`, `bindSubjectOf`, `carbonSubjectOf`, `serialKeyOf`. Burn: `impliedPrice` |
| `signer.ts` | `AttestorSigner`: EIP-712 attestations in the gate's domain (`"EDMA PoV"`, version `"1"`) |
| `decode.ts` | Readable outcomes: `describeOutcome` (the `Outcome` enum + the `E_*` reason), `decodeError` (every custom error of every contract), `decodeLogs` (every event), `EdmaRevertError` |
| `client.ts` | `EdmaClient`: TradeSettlement, EDSD and FeeRouter — order lifecycle, `settle` in one transaction, locks, redemption, pause state, fee quoting |
| `gate.ts` | `GateClient`: records and their attestors, pause / unpause, revoke, `checkRecordHash` |
| `registry.ts` | `RegistryClient`: applications (two-step transfer), consumers, schemas, attestors, guardian, fact-type allow-list |
| `burn.ts` | `BurnReserveClient`: buyback (open / close / cancel), burn, totals |
| `energy.ts` | `EnergyClient`: devices, meter-window claims and submission (with the `prevEntryId` hint lookup), ETT, CLE mint, serial binding, carbon claims |
| `export.ts` | `ExporterClient` (L2) and `MirrorClient` (L1): export a record and its attestors, read the mirrored record, recompute and check its hash |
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
const attestor = await client.pov.attestorSigner(titleAgent);
const attestation = await attestor.attest(claim, deployment.trade.roles.TITLE, {
  issuedAt: await client.latestBlockTimestamp(),     // chain time, not the local clock
  ttlSeconds: 3600,
});

// 3. What it will cost, then verify and release in ONE transaction.
const quote = await client.quoteMilestoneFee(orderId, milestoneId);   // { fee, treasuryShare, burnShare, netToSupplier }
const result = await client.settle(orderId, milestoneId, povHash, factHash, [attestation]);
if (result.settled) {
  console.log("released", result.receipt!.netToSupplier, "fee", result.receipt!.fee, "tx", result.txHash);
} else {
  console.log("rejected:", result.explanation, "tx", result.txHash);
}
```

## Example: a meter window, a CLE certificate and its serial

```ts
const energy = await EnergyClient.connect(energyApplicationAddress, submitter);

const window = { deviceId, windowStart, windowEnd, kWh: 1000n };          // kWh in whole tens
const claim = await energy.meterClaimFor(window, povHash);                // what the meter operator signs
const minted = await energy.submitMeterWindow(window, povHash, [attestation]);
// The prevEntryId hint is looked up (findWindowHint) and, if it went stale, looked up again once.
minted.minted ? minted.units /* 100n ETT */ : minted.explanation;

const cle = await new EnergyClient(energy.addresses, producer).mintCLE(1, ethers.id("REC"));
const binding = { tokenId: cle.tokenIds[0], registryId: ethers.id("registry.I-REC"), serial: "IREC-2025-000123" };
const bindClaim = await energy.bindClaimFor(binding, bindPovHash);        // what the registry signs
await energy.bindSerial(binding, bindPovHash, [registryAttestation]);
```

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
```

## Parity with the contracts

`packages/contracts/test/sdk/` runs the built SDK against the contracts in the Hardhat network:

| Test file | What it pins |
| --- | --- |
| `Parity.test.js` | every hash, digest and key the SDK computes equals the contract's own computation |
| `Abi.test.js` | `abis.ts` equals the compiled artifacts; every custom error and every event decodes; every `E_*` code in the Solidity sources has an explanation |
| `Trade.test.js` | `EdmaClient`: order lifecycle, settle, EDSD, pause state, fees, rejected claims, reverts |
| `Registry.test.js` | `RegistryClient` and `GateClient` |
| `Burn.test.js` | `BurnReserveClient` |
| `Energy.test.js` | `EnergyClient` |
| `Export.test.js` | `ExporterClient` and `MirrorClient` |

## Build and test (Docker only)

Nothing is run on the host: the TypeScript compiler and Hardhat both run in a container, with
the dependencies of the Docker volume `edma-contracts-work`.

```sh
packages/sdk/scripts/build.sh            # tsc → packages/sdk/dist, and a copy of the js in packages/contracts/test/sdk/dist
packages/sdk/scripts/build.sh --check    # tsc --noEmit
packages/sdk/scripts/test.sh             # build, then the seven test/sdk files in Hardhat
scripts/docker-hardhat.sh --only "src test" -- test    # the full contract suite (from edma-contracts/; build first)
```

The tests load `test/sdk/dist` (see `test/sdk/_sdk.js`) because `scripts/docker-hardhat.sh`
mounts only `packages/contracts` into its container; **run `build.sh` after every change under
`packages/sdk/src`**, or the tests run against the previous build.

When a contract's interface changes, regenerate the ABIs, then build:

```sh
scripts/docker-hardhat.sh --only "src test/sdk" --out /some/empty/dir -- run test/sdk/gen-abis.js
cp /some/empty/dir/abis.ts packages/sdk/src/abis.ts
packages/sdk/scripts/build.sh
```

`Abi.test.js` fails until this is done, naming the contract whose ABI moved.

With a working `npm install` on the host, `npm run build` (`tsc`) and `npm run typecheck` do the same.
