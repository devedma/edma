// A PoV record signed by the MAXIMUM number of attestors (16), exported to L1 with its attestor
// list: the largest message the exporter can send (PoVMirror.receiveAttestors with 16 entries).
// script/demo-export-max.js is the command-line wrapper; test/deploy/ runs the same code
// in-process. Not a runnable script. Local chains only: the 16 signers are public development keys.
//
//   runExportMax(hre, deployment, options) → summary   (summary.ok is false when a check failed)
//
// What it sets up, once per chain (idempotent; a second run reuses it):
//   · a PoV application of its own, "EDMA demo: sixteen signers", owned by the deployer, whose
//     consumer is the deployer's account: the claim is verified by calling PoVGate.verify
//     directly, no application contract is involved
//   · one schema with 16 required roles on a LOCAL fact type (uniqueness inside this application
//     only, so the application brings its own attestors and no network approval is involved)
//   · 16 attestors (dev accounts #20..#35, they only sign), each of a distinct organisation
// Then, every run: one claim attested by all 16, verified through the gate, the record exported
// (exportRecord) and its attestors exported (exportAttestors).
const { ethers: E } = require("ethers");
const { id, devWallet, gateDomain, signAttestation, LOCAL_CHAIN_IDS } = require("./common");
const { povHashOf } = require("./evidence");

const MAX_APP_NAME = "EDMA demo: sixteen signers";
const MAX_APP_ID = id("EDMA_DEMO_SIXTEEN_SIGNERS");
const MAX_SCHEMA_ID = id("DEMO_SIXTEEN_SIGNERS_V1");
const MAX_FACT_TYPE = id("DEMO_SIXTEEN_SIGNERS_FACT");
const MAX_PURPOSE = id("DEMO_EXPORT");
const FIRST_SIGNER_INDEX = 20; // dev accounts #20.. : beyond the 20 accounts a Hardhat network funds
const ATTESTATION_TTL = 3600;

const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const short = (h) => `${h.slice(0, 10)}…${h.slice(-6)}`;
const nn = (i) => String(i + 1).padStart(2, "0");

/// The signers: `count` dev wallets with one role and one organisation each.
function maxAttestors(count) {
  return Array.from({ length: count }, (_, i) => ({
    wallet: devWallet(FIRST_SIGNER_INDEX + i), signerIndex: FIRST_SIGNER_INDEX + i,
    role: `DEMO_SIGNER_${nn(i)}`, roleId: id(`DEMO_SIGNER_${nn(i)}`),
    organisation: `org:demo-sixteen-${nn(i)}`, orgId: id(`org:demo-sixteen-${nn(i)}`),
  }));
}

/// options: log (default console.log), l1Provider (optional: report whether the mirror already
/// knows the record; it does not before a relay).
async function runExportMax(hre, deployment, options = {}) {
  const { ethers } = hre;
  const line = options.log || console.log;
  const txLog = [];
  const send = async (label, txPromise) => {
    const tx = await txPromise;
    const receipt = await tx.wait();
    if (!receipt || receipt.status !== 1) throw new Error(`${label}: transaction ${tx.hash} failed`);
    txLog.push({ label, hash: tx.hash, block: receipt.blockNumber, gasUsed: receipt.gasUsed.toString() });
    line(`   ✓ ${label}`);
    line(`     tx ${tx.hash}  (block ${receipt.blockNumber}, gas ${receipt.gasUsed})`);
    return receipt;
  };
  const failures = [];
  const assertions = [];
  const assertThat = (label, ok, detail = "") => {
    assertions.push({ label, ok: Boolean(ok) });
    line(`   ${ok ? "✓" : "✗"} ${label}${ok || !detail ? "" : `  — ${detail}`}`);
    if (!ok) failures.push(detail ? `${label} — ${detail}` : label);
  };

  const [deployer] = await ethers.getSigners();
  if (!deployer) throw new Error("no signer configured for this network");
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  if (!LOCAL_CHAIN_IDS.includes(chainId)) {
    throw new Error(`the sixteen signers are public development keys: refusing to run on chain ${chainId}`);
  }
  if (Number(deployment.chainId) !== chainId) {
    throw new Error(`the deployment is for chain ${deployment.chainId}, but this network is chain ${chainId}`);
  }
  const c = deployment.contracts || {};
  for (const name of ["PoVRegistry", "PoVGate", "PoVExporter"]) {
    if (!c[name] || (await ethers.provider.getCode(c[name])) === "0x") {
      throw new Error(`${name} has no code at ${c[name]} on this chain — the address file is stale; deploy again`);
    }
  }
  const registry = await ethers.getContractAt("PoVRegistry", c.PoVRegistry);
  const gate = await ethers.getContractAt("PoVGate", c.PoVGate);
  const exporter = await ethers.getContractAt("PoVExporter", c.PoVExporter);
  const mirrorAddr = await exporter.mirror();
  if (same(mirrorAddr, E.ZeroAddress)) {
    throw new Error("the exporter has no mirror (deployed without the L1 leg): there is nothing to export to");
  }
  const count = Number(await registry.MAX_ATTESTATIONS());
  const attestors = maxAttestors(count);

  line(`EDMA L2 — a record with the maximum of ${count} attestors, exported to L1`);
  line("═".repeat(78));
  line(`  network   ${hre.network.name} (chain ${chainId})`);
  line(`  gate      ${c.PoVGate}`);
  line(`  exporter  ${c.PoVExporter} → mirror ${mirrorAddr}`);
  line(`  consumer  ${deployer.address}  (the deployer's account calls PoVGate.verify itself)`);
  line("");

  // ── set-up, once per chain ────────────────────────────────────────────────
  const owner = await registry.applicationOwner(MAX_APP_ID);
  if (same(owner, E.ZeroAddress)) {
    await send(`registerApplication("${MAX_APP_NAME}")`, registry.registerApplication(MAX_APP_ID, deployer.address, MAX_APP_NAME));
  } else if (!same(owner, deployer.address)) {
    throw new Error(`the application "${MAX_APP_NAME}" exists and is owned by ${owner}, not by ${deployer.address}`);
  }
  if (!(await registry.isConsumer(MAX_APP_ID, deployer.address))) {
    await send("setConsumer(sixteen-signers app, deployer)", registry.setConsumer(MAX_APP_ID, deployer.address, true));
  }
  const schema = {
    requiredRoles: attestors.map((a) => a.roleId), minAttestations: count, maxAgeSeconds: 3600,
    factType: MAX_FACT_TYPE, purpose: MAX_PURPOSE, globalFact: false, active: true,
  };
  if ((await registry.getSchema(MAX_APP_ID, MAX_SCHEMA_ID)).requiredRoles.length === 0) {
    await send(`setSchema(DEMO_SIXTEEN_SIGNERS_V1)  ${count} required roles, local fact`, registry.setSchema(MAX_APP_ID, MAX_SCHEMA_ID, schema));
  }
  let admitted = 0;
  for (const a of attestors) {
    if (Number((await registry.getAttestor(MAX_APP_ID, a.wallet.address)).status) === 0) {
      await send(`admit signer ${a.role} (dev account #${a.signerIndex}, ${a.wallet.address})`, registry.admitAttestor(MAX_APP_ID, a.wallet.address, a.orgId, [a.roleId]));
      admitted += 1;
    }
  }
  line(`   · ${count} signers of ${count} organisations (${admitted} admitted now, ${count - admitted} already)`);

  // ── one claim, sixteen attestations ───────────────────────────────────────
  const head = await ethers.provider.getBlock("latest");
  const runTag = `${head.number}-${head.timestamp}`;
  const evidence = { schema: "DEMO_SIXTEEN_SIGNERS_V1", document: `sixteen-signers-${runTag}`, signers: count };
  const claim = {
    appId: MAX_APP_ID,
    subject: id(`EDMA-DEMO-SIXTEEN:${chainId}:${runTag}`),
    schemaId: MAX_SCHEMA_ID,
    povHash: povHashOf(evidence),
    factHash: id(`sixteen-signers-fact:${chainId}:${runTag}`),
  };
  const domain = gateDomain(chainId, c.PoVGate);
  const attestations = [];
  for (const a of attestors) {
    attestations.push(await signAttestation(a.wallet, domain, claim, a.roleId, deployer.address, head.timestamp, head.timestamp + ATTESTATION_TTL));
  }
  const before = await gate.recordCount();
  const verifyReceipt = await send(`PoVGate.verify with ${count} attestations`, gate.verify(claim, attestations));
  let recordId = null;
  let failure = null;
  for (const log of verifyReceipt.logs) {
    if (!same(log.address, c.PoVGate)) continue;
    const ev = gate.interface.parseLog(log);
    if (ev?.name === "ClaimPassed") recordId = ev.args.recordId;
    else if (ev?.name === "ClaimFailed") failure = `${ev.args.outcome} ${ev.args.reason}`;
  }
  if (recordId === null) throw new Error(`the claim did not pass: ${failure}`);
  const [signedBy, signedRoles] = await gate.getRecordAttestors(recordId);
  line(`     PASS → PoV record ${short(recordId)} with ${signedBy.length} attestors`);

  // ── export ────────────────────────────────────────────────────────────────
  const l2Messenger = await exporter.MESSENGER();
  const viaMessenger = (r) => r.logs.some((log) => same(log.address, l2Messenger));
  const recordHash = await gate.recordHash(recordId);
  const r1 = await send(`exportRecord ${short(recordId)} → mirror ${mirrorAddr}`, exporter.exportRecord(recordId, await exporter.MIN_RECORD_GAS_LIMIT()));
  const attestorsGasLimit = await exporter.minAttestorsGasLimit(recordId); // 16 attestors: = MIN_ATTESTORS_GAS_LIMIT
  const r2 = await send(`exportAttestors (${signedBy.length} attestors, minGasLimit ${attestorsGasLimit})`, exporter.exportAttestors(recordId, attestorsGasLimit));

  let mirroredOnL1 = null;
  if (options.l1Provider) {
    try {
      mirroredOnL1 = await (await ethers.getContractAt("PoVMirror", mirrorAddr)).connect(options.l1Provider).isKnown(recordId);
    } catch (_) {
      mirroredOnL1 = null;
    }
  }

  line("");
  const record = await gate.getRecord(recordId);
  assertThat("exactly one PoV record was added", (await gate.recordCount()) - before === 1n);
  assertThat(`the record is VALID and carries ${count} attestors, one per required role, in the order signed`,
    (await gate.isValid(recordId)) && signedBy.length === count &&
      attestors.every((a, i) => same(signedBy[i], a.wallet.address) && signedRoles[i] === a.roleId));
  assertThat(`the ${count} attestors belong to ${count} distinct organisations`, new Set(attestors.map((a) => a.orgId)).size === count);
  assertThat("the record's consumer is the deployer's account and its attestorsHash matches the list",
    same(record.consumer, deployer.address) && record.attestorsHash === (await gate.attestorsHashOf([...signedBy], [...signedRoles])));
  assertThat("the record and its attestors were exported through the L2 messenger, counted once with status VALID",
    viaMessenger(r1) && viaMessenger(r2) && (await exporter.exportCount(recordId)) === 1n && Number(await exporter.lastExportedStatus(recordId)) === 1);

  const summary = {
    ok: failures.length === 0,
    network: hre.network.name,
    chainId,
    ranAt: new Date(Number((await ethers.provider.getBlock("latest")).timestamp) * 1000).toISOString(),
    appId: MAX_APP_ID,
    schemaId: MAX_SCHEMA_ID,
    consumer: deployer.address,
    recordId,
    recordHash,
    subject: claim.subject,
    povHash: claim.povHash,
    factHash: claim.factHash,
    attestorCount: signedBy.length,
    attestors: attestors.map((a) => ({ role: a.role, roleId: a.roleId, address: a.wallet.address, organisation: a.organisation, orgId: a.orgId })),
    export: {
      mirror: mirrorAddr, l2Messenger, nonce: (await exporter.exportCount(recordId)).toString(),
      txHash: r1.hash, attestorsTxHash: r2.hash, attestorsMinGasLimit: Number(attestorsGasLimit), mirroredOnL1,
    },
    gas: { verify: verifyReceipt.gasUsed.toString(), exportRecord: r1.gasUsed.toString(), exportAttestors: r2.gasUsed.toString() },
    assertions,
    failures,
    transactions: txLog,
  };
  line("");
  line(summary.ok
    ? `Done: record ${recordId} with ${signedBy.length} attestors exported (${txLog.length} transactions, all ${assertions.length} checks passed).`
    : `Finished with ${failures.length} failed check(s).`);
  return summary;
}

module.exports = { runExportMax, maxAttestors, MAX_APP_ID, MAX_SCHEMA_ID, MAX_FACT_TYPE, MAX_PURPOSE, FIRST_SIGNER_INDEX };
