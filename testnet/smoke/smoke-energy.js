// Step 7 F — the energy flow on the rehearsal chain, through the real contracts and the admin path:
//   1. the Safe admits a meter operator and a certificate registry to the energy application and
//      approves them for the shared fact types METER_WINDOW / REGISTRY_SERIAL (one Safe batch);
//   2. the operator registers a device for the producer;
//   3. a four-hour meter window, attested by the meter operator, is verified through PoV: ETT minted;
//   4. the producer converts 100 ETT into one CLE certificate;
//   5. the certificate is bound to an I-REC serial attested by the registry.
// Writes /run/smoke/energy.json. The attestors are throw-away keys of the rehearsal mnemonic.
const { ethers, context, send, safeExec, readJson, writeJson, readEnvFile, extraWallet, eventsOf, L2_CHAIN_ID } = require("./lib");
const common = require("/contracts/script/lib/common.js");
const evidence = require("/contracts/script/lib/evidence.js");

const ATT = "(address attestor, bytes32 role, uint64 issuedAt, uint64 expiresAt, bytes signature)[]";
const ENERGY_APP = [
  "function appId() view returns (bytes32)",
  "function ledger() view returns (address)",
  "function certificate() view returns (address)",
  "function meterSchemaId() view returns (bytes32)",
  "function serialBindSchemaId() view returns (bytes32)",
  "function registerDevice(bytes32 deviceId, address producer, bytes32 metadataHash, uint64 maxPowerWatts, uint64 validFrom, bytes32 replaces)",
  `function submitMeterWindow(bytes32 deviceId, uint64 windowStart, uint64 windowEnd, uint256 kWh, uint256 prevEntryId, bytes32 povHash, ${ATT} attestations) returns (bool, uint8, uint256)`,
  "function mintCLE(uint256 count, bytes32 programmeType) returns (uint256 firstTokenId, uint256 consumptionId)",
  `function bindSerial(uint256 tokenId, bytes32 registryId, string serial, bytes32 povHash, ${ATT} attestations) returns (bool, uint8)`,
  "function findWindowHint(bytes32 deviceId, uint64 windowStart) view returns (uint256)",
  "function meterSubjectOf(bytes32 deviceId, address producer, uint64 windowStart, uint64 windowEnd, uint256 kWh) view returns (bytes32)",
  "function meterFactOf(bytes32 deviceId, uint64 windowStart, uint64 windowEnd) pure returns (bytes32)",
  "function bindSubjectOf(uint256 tokenId, bytes32 registryId, string serial, bytes32 programmeType) view returns (bytes32)",
  "function bindFactOf(bytes32 registryId, string serial) pure returns (bytes32)",
  "event MeterWindowMinted(bytes32 indexed deviceId, address indexed producer, uint256 indexed entryId, uint64 windowStart, uint64 windowEnd, uint256 kWh, uint256 units, bytes32 recordId)",
  "event MeterWindowRejected(bytes32 indexed deviceId, uint64 windowStart, uint64 windowEnd, uint256 kWh, uint8 outcome, string reason)",
  "event CLEMinted(address indexed producer, uint256 indexed consumptionId, uint256 firstTokenId, uint256 count, uint256 unitsConsumed, bytes32 programmeType)",
  "event CLESerialBound(uint256 indexed tokenId, bytes32 indexed registryId, bytes32 indexed recordId, bytes32 programmeType, string serial)",
  "event SerialBindRejected(uint256 indexed tokenId, bytes32 indexed registryId, bytes32 indexed serialHash, uint8 outcome, string reason)",
];
const REGISTRY = [
  "function admitAttestor(bytes32 appId, address attestor, bytes32 orgId, bytes32[] roles)",
  "function setFactTypeAttestor(bytes32 factType, address attestor, bool approved)",
  "function isFactTypeAttestor(bytes32 factType, address attestor) view returns (bool)",
  "function activeSince(bytes32 appId, address attestor) view returns (uint64)",
];
const ERC20ish = ["function balanceOf(address) view returns (uint256)"];
const CERT = ["function ownerOf(uint256) view returns (address)", "function balanceOf(address) view returns (uint256)"];

const MAX_POWER_WATTS = 500_000n;
const WINDOW_SECONDS = 4 * 3600;
const WINDOW_KWH = 1250n;

async function main() {
  const c = await context();
  const d = readJson("/run/edma/addresses.json");
  const safe = readJson("/run/edma/prereq.json").safe;
  const keys = readEnvFile("/secrets/keys.env");
  const out = { startedAt: new Date().toISOString() };
  const operator = c.wallet("EDMA_OPERATOR", c.l2);
  const producer = c.wallet("ENERGY_PRODUCER", c.l2);
  const producerAddr = c.address("ENERGY_PRODUCER");
  const app = new ethers.Contract(d.contracts.EnergyApplication, ENERGY_APP, operator);
  const registry = new ethers.Contract(d.contracts.PoVRegistry, REGISTRY, c.l2);
  const appId = await app.appId();
  const meterOperator = extraWallet(0), certRegistry = extraWallet(1);

  console.log("[F1] Energy attestors through the Safe: admit to the energy app + network approval");
  const regI = new ethers.Interface(REGISTRY);
  const want = [
    [meterOperator, "METER_OPERATOR", common.ENERGY_FACT_TYPES.METER_WINDOW, "org:rehearsal-meter-operator"],
    [certRegistry, "REGISTRY", common.ENERGY_FACT_TYPES.REGISTRY_SERIAL, "org:rehearsal-certificate-registry"],
  ];
  const calls = [];
  for (const [w, role, factType, org] of want) {
    if ((await registry.activeSince(appId, w.address)) === 0n) {
      calls.push({ to: d.contracts.PoVRegistry, data: regI.encodeFunctionData("admitAttestor", [appId, w.address, common.id(org), [common.ENERGY_ROLES[role]]]) });
    }
    if (!(await registry.isFactTypeAttestor(factType, w.address))) {
      calls.push({ to: d.contracts.PoVRegistry, data: regI.encodeFunctionData("setFactTypeAttestor", [factType, w.address, true]) });
    }
  }
  if (calls.length) {
    const r = await safeExec(`Safe: ${calls.length} registry call(s) for the meter operator and the certificate registry`, safe, calls,
      ["SAFE_OWNER_2", "SAFE_OWNER_3"].map((x) => new ethers.Wallet(keys[x])), c.wallet("SAFE_OWNER_1", c.l2), L2_CHAIN_ID);
    out.safeTx = { hash: r.hash, gasUsed: r.gasUsed };
  } else console.log("     · already admitted and approved");

  console.log("[F2] The operator registers a device for the producer");
  const head = await c.l2.getBlock("latest");
  const windowEnd = Math.floor(head.timestamp / 3600) * 3600;
  const windowStart = windowEnd - WINDOW_SECONDS;
  const deviceId = common.id(`EDMA-REHEARSAL-DEVICE:${L2_CHAIN_ID}:${head.number}`);
  const metadataHash = evidence.povHashOf({ kind: "solar-plant", name: `rehearsal plant ${head.number}`, nameplateWatts: Number(MAX_POWER_WATTS) });
  const reg = await send(`registerDevice → producer ${producerAddr}, 500 kW, valid from ${new Date(windowStart * 1000).toISOString()}`,
    app.registerDevice(deviceId, producerAddr, metadataHash, MAX_POWER_WATTS, windowStart, ethers.ZeroHash));
  out.device = { deviceId, tx: reg.hash, gasUsed: reg.gasUsed };

  console.log("[F3] A four-hour meter window through PoV (attested by the meter operator) → ETT");
  const meterClaim = {
    appId,
    subject: await app.meterSubjectOf(deviceId, producerAddr, windowStart, windowEnd, WINDOW_KWH),
    schemaId: await app.meterSchemaId(),
    povHash: evidence.povHashOf({ schema: "ENERGY_METER_WINDOW_V1", deviceId, windowStart, windowEnd, kWh: WINDOW_KWH.toString() }),
    factHash: await app.meterFactOf(deviceId, windowStart, windowEnd),
  };
  const domain = common.gateDomain(L2_CHAIN_ID, d.contracts.PoVGate);
  const now = (await c.l2.getBlock("latest")).timestamp;
  const meterAtt = [await common.signAttestation(meterOperator, domain, meterClaim, common.ENERGY_ROLES.METER_OPERATOR, d.contracts.EnergyApplication, now, now + 3600)];
  const hint = await app.findWindowHint(deviceId, windowStart);
  const mw = await send(`submitMeterWindow ${WINDOW_KWH} kWh`, app.submitMeterWindow(deviceId, windowStart, windowEnd, WINDOW_KWH, hint, meterClaim.povHash, meterAtt));
  const mev = eventsOf(app, mw);
  const minted = mev.find((e) => e.name === "MeterWindowMinted");
  if (!minted) {
    const rej = mev.find((e) => e.name === "MeterWindowRejected");
    throw new Error(`the meter window was not minted: ${rej ? `${rej.args.outcome} ${rej.args.reason}` : "no event"}`);
  }
  const ett = new ethers.Contract(await app.ledger(), ERC20ish, c.l2);
  const ettBalance = await ett.balanceOf(producerAddr);
  if (minted.args.units !== WINDOW_KWH / 10n || ettBalance < minted.args.units) throw new Error(`ETT minted ${minted.args.units}, producer holds ${ettBalance}`);
  out.meterWindow = { tx: mw.hash, gasUsed: mw.gasUsed, units: minted.args.units, recordId: minted.args.recordId, entryId: minted.args.entryId };
  console.log(`     ✓ PASS: ${minted.args.units} ETT to the producer, PoV record ${minted.args.recordId}`);

  console.log("[F4] The producer converts 100 ETT into one CLE certificate");
  const programmeType = common.ENERGY_PROGRAMME_TYPES.REC;
  const cle = await send("mintCLE(1, REC)", app.connect(producer).mintCLE(1, programmeType));
  const cev = eventsOf(app, cle).find((e) => e.name === "CLEMinted");
  if (!cev) throw new Error("no CLEMinted event");
  const tokenId = cev.args.firstTokenId;
  const certificate = new ethers.Contract(await app.certificate(), CERT, c.l2);
  if ((await certificate.ownerOf(tokenId)).toLowerCase() !== producerAddr.toLowerCase()) throw new Error("the certificate is not the producer's");
  out.cle = { tx: cle.hash, gasUsed: cle.gasUsed, tokenId, ettLeft: await ett.balanceOf(producerAddr) };
  console.log(`     ✓ certificate #${tokenId}; ${out.cle.ettLeft} ETT left`);

  console.log("[F5] Bind the certificate to its I-REC serial through PoV (attested by the registry)");
  const registryId = common.ENERGY_REGISTRIES["I-REC"];
  const serial = `IREC-REHEARSAL-${head.number}`;
  const bindClaim = {
    appId,
    subject: await app.bindSubjectOf(tokenId, registryId, serial, programmeType),
    schemaId: await app.serialBindSchemaId(),
    povHash: evidence.povHashOf({ schema: "ENERGY_CLE_BIND_V1", tokenId: tokenId.toString(), registry: "I-REC", serial, programme: "REC" }),
    factHash: await app.bindFactOf(registryId, serial),
  };
  const t2 = (await c.l2.getBlock("latest")).timestamp;
  const bindAtt = [await common.signAttestation(certRegistry, domain, bindClaim, common.ENERGY_ROLES.REGISTRY, d.contracts.EnergyApplication, t2, t2 + 3600)];
  const bind = await send(`bindSerial #${tokenId} ← ${serial}`, app.connect(producer).bindSerial(tokenId, registryId, serial, bindClaim.povHash, bindAtt));
  const bev = eventsOf(app, bind);
  const bound = bev.find((e) => e.name === "CLESerialBound");
  if (!bound) {
    const rej = bev.find((e) => e.name === "SerialBindRejected");
    throw new Error(`the serial was not bound: ${rej ? `${rej.args.outcome} ${rej.args.reason}` : "no event"}`);
  }
  out.bind = { tx: bind.hash, gasUsed: bind.gasUsed, serial, recordId: bound.args.recordId };
  console.log(`     ✓ bound: record ${bound.args.recordId}`);
  writeJson("/run/smoke/energy.json", out);
  console.log("\n✓ energy flow passed: device, meter window → ETT, CLE, serial binding");
}

main().catch((e) => { console.error(`\n✗ energy smoke failed: ${e.message}`); process.exit(1); });
