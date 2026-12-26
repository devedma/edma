// Step 7 H — the largest export: one record attested by 16 attestors of 16 organisations, exported
// with its attestor list (the biggest message PoVExporter sends; PoVMirror.receiveAttestors at its
// worst case against its per-call floor, 5,560,000 gas for 16 attestors since the Amsterdam re-sizing).
//   1. the Safe (network admin) registers an application "rehearsal: sixteen signers" owned by
//      TEST_USER (an EOA, so that the smoke test can also revoke its record without the Safe);
//   2. TEST_USER, as application owner: consumer = itself, one schema with 16 required roles on a
//      LOCAL fact type, 16 attestors (throw-away keys 102..117 of the rehearsal mnemonic);
//   3. TEST_USER calls PoVGate.verify with the 16 attestations, then exports record and attestors.
// Same logic as script/lib/export-max.js (which refuses non-local chains: its signers are public
// development keys). Writes /run/smoke/max.json.
const { ethers, context, send, safeExec, readJson, writeJson, readEnvFile, extraWallet, eventsOf, L2_CHAIN_ID } = require("./lib");
const common = require("/contracts/script/lib/common.js");
const evidence = require("/contracts/script/lib/evidence.js");

const COUNT = 16;
const APP_NAME = "EDMA rehearsal: sixteen signers";
const APP_ID = common.id("EDMA_REHEARSAL_SIXTEEN_SIGNERS");
const SCHEMA_ID = common.id("REHEARSAL_SIXTEEN_SIGNERS_V1");
const FACT_TYPE = common.id("REHEARSAL_SIXTEEN_SIGNERS_FACT");
const PURPOSE = common.id("REHEARSAL_EXPORT");
const nn = (i) => String(i + 1).padStart(2, "0");

const SCHEMA = "(bytes32[] requiredRoles, uint32 minAttestations, uint32 maxAgeSeconds, bytes32 factType, bytes32 purpose, bool globalFact, bool active)";
const REGISTRY = [
  "function registerApplication(bytes32 appId, address owner, string name)",
  "function applicationOwner(bytes32 appId) view returns (address)",
  "function setConsumer(bytes32 appId, address consumer, bool allowed)",
  "function isConsumer(bytes32 appId, address consumer) view returns (bool)",
  `function setSchema(bytes32 appId, bytes32 schemaId, ${SCHEMA} schema)`,
  `function getSchema(bytes32 appId, bytes32 schemaId) view returns (${SCHEMA})`,
  "function admitAttestor(bytes32 appId, address attestor, bytes32 orgId, bytes32[] roles)",
  "function activeSince(bytes32 appId, address attestor) view returns (uint64)",
];
const GATE = [
  "function verify((bytes32 appId, bytes32 subject, bytes32 schemaId, bytes32 povHash, bytes32 factHash) claim, (address attestor, bytes32 role, uint64 issuedAt, uint64 expiresAt, bytes signature)[] attestations) returns ((uint8 outcome, bytes32 recordId, string reason))",
  "function getRecordAttestors(bytes32) view returns (address[], bytes32[])",
  "function isValid(bytes32) view returns (bool)",
  "event ClaimPassed(bytes32 indexed appId, bytes32 indexed subject, bytes32 indexed recordId, bytes32 schemaId, bytes32 povHash, bytes32 uniquenessKey, address consumer)",
  "event ClaimFailed(bytes32 indexed appId, bytes32 indexed subject, bytes32 schemaId, uint8 outcome, string reason)",
];
const EXPORTER = [
  "function exportRecord(bytes32 recordId, uint32 minGasLimit) returns (uint64 nonce)",
  "function exportAttestors(bytes32 recordId, uint32 minGasLimit)",
  "function MIN_RECORD_GAS_LIMIT() view returns (uint32)",
  "function MIN_ATTESTORS_GAS_LIMIT() view returns (uint32)",
  "function minAttestorsGasLimit(bytes32 recordId) view returns (uint32)",
];

async function main() {
  const c = await context();
  const d = readJson("/run/edma/addresses.json");
  const safe = readJson("/run/edma/prereq.json").safe;
  const keys = readEnvFile("/secrets/keys.env");
  const owner = c.wallet("TEST_USER", c.l2);
  const ownerAddr = c.address("TEST_USER");
  const registry = new ethers.Contract(d.contracts.PoVRegistry, REGISTRY, owner);
  const out = { appId: APP_ID, count: COUNT };

  console.log(`[H1] Application "${APP_NAME}" (Safe: registerApplication, owner TEST_USER ${ownerAddr})`);
  const current = await registry.applicationOwner(APP_ID);
  if (current === ethers.ZeroAddress) {
    const r = await safeExec("Safe: registerApplication(sixteen signers)", safe,
      [{ to: d.contracts.PoVRegistry, data: registry.interface.encodeFunctionData("registerApplication", [APP_ID, ownerAddr, APP_NAME]) }],
      ["SAFE_OWNER_2", "SAFE_OWNER_3"].map((x) => new ethers.Wallet(keys[x])), c.wallet("SAFE_OWNER_1", c.l2), L2_CHAIN_ID);
    out.registerTx = { hash: r.hash, gasUsed: r.gasUsed };
  } else if (current.toLowerCase() !== ownerAddr.toLowerCase()) throw new Error(`the application exists and is owned by ${current}`);

  console.log("[H2] TEST_USER as application owner: consumer, schema with 16 roles, 16 attestors");
  const signers = Array.from({ length: COUNT }, (_, i) => ({ wallet: extraWallet(2 + i), roleId: common.id(`REHEARSAL_SIGNER_${nn(i)}`), orgId: common.id(`org:rehearsal-sixteen-${nn(i)}`) }));
  if (!(await registry.isConsumer(APP_ID, ownerAddr))) await send("setConsumer(app, TEST_USER)", registry.setConsumer(APP_ID, ownerAddr, true));
  if ((await registry.getSchema(APP_ID, SCHEMA_ID)).requiredRoles.length === 0) {
    await send("setSchema: 16 required roles, local fact", registry.setSchema(APP_ID, SCHEMA_ID, {
      requiredRoles: signers.map((s) => s.roleId), minAttestations: COUNT, maxAgeSeconds: 3600, factType: FACT_TYPE, purpose: PURPOSE, globalFact: false, active: true,
    }));
  }
  let admitted = 0;
  for (const s of signers) {
    if ((await registry.activeSince(APP_ID, s.wallet.address)) === 0n) {
      await send(`admitAttestor ${s.wallet.address}`, registry.admitAttestor(APP_ID, s.wallet.address, s.orgId, [s.roleId]), () => {});
      admitted += 1;
    }
  }
  console.log(`     ✓ ${COUNT} attestors (${admitted} admitted now)`);

  console.log("[H3] PoVGate.verify with 16 attestations, then export record and attestor list");
  const gate = new ethers.Contract(d.contracts.PoVGate, GATE, owner);
  const head = await c.l2.getBlock("latest");
  const claim = {
    appId: APP_ID, subject: common.id(`EDMA-REHEARSAL-SIXTEEN:${head.number}`), schemaId: SCHEMA_ID,
    povHash: evidence.povHashOf({ schema: "REHEARSAL_SIXTEEN_SIGNERS_V1", block: head.number }), factHash: common.id(`sixteen-fact:${head.number}`),
  };
  const domain = common.gateDomain(L2_CHAIN_ID, d.contracts.PoVGate);
  const atts = [];
  for (const s of signers) atts.push(await common.signAttestation(s.wallet, domain, claim, s.roleId, ownerAddr, head.timestamp, head.timestamp + 3600));
  const v = await send("verify (16 attestations)", gate.verify(claim, atts));
  const ev = eventsOf(gate, v);
  const passed = ev.find((e) => e.name === "ClaimPassed");
  if (!passed) {
    const f = ev.find((e) => e.name === "ClaimFailed");
    throw new Error(`the claim did not pass: ${f ? `${f.args.outcome} ${f.args.reason}` : "no event"}`);
  }
  const recordId = passed.args.recordId;
  const [list] = await gate.getRecordAttestors(recordId);
  if (list.length !== COUNT) throw new Error(`the record has ${list.length} attestors`);
  const exporter = new ethers.Contract(d.contracts.PoVExporter, EXPORTER, owner);
  const e1 = await send("exportRecord", exporter.exportRecord(recordId, await exporter.MIN_RECORD_GAS_LIMIT()));
  const e2 = await send("exportAttestors (16)", exporter.exportAttestors(recordId, await exporter.minAttestorsGasLimit(recordId)));
  Object.assign(out, { recordId, verifyTx: v.hash, verifyGas: v.gasUsed, exportRecordTx: e1.hash, exportAttestorsTx: e2.hash, exportGas: [e1.gasUsed, e2.gasUsed] });
  writeJson("/run/smoke/max.json", out);
  console.log(`\n✓ 16-attestor record ${recordId} verified and exported (verify gas ${v.gasUsed})`);
}

main().catch((e) => { console.error(`\n✗ max export smoke failed: ${e.message}`); process.exit(1); });
