// Deployment fixture and helpers for the energy-stream tests: the PoV core plus EnergyLedger,
// EnergyCertificate and EnergyApplication wired the way production would be. Not a test file.
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { signAttestation, setDefaultConsumer } = require("../helpers/attestation");

const id = (s) => ethers.id(s);
const coder = ethers.AbiCoder.defaultAbiCoder();

const Outcome = {
  PASS: 0,
  FAIL_INCOMPLETE: 1,
  FAIL_SIG: 2,
  FAIL_CONFLICT: 3,
  FAIL_DUPLICATE: 4,
  FAIL_STALE: 5,
  FAIL_PENDING_FUNDS: 6,
  FAIL_REVOKED: 7,
};
const Family = { NONE: 0, CLE: 1, GRO: 2 };
const AttestorStatus = { NONE: 0, ACTIVE: 1, SUSPENDED: 2, REVOKED: 3 };
const RecordStatus = { NONE: 0, VALID: 1, REVOKED: 2 };

const ENERGY_APP = id("EDMA_ENERGY");
const OTHER_APP = id("app.other");

const FACT_METER_WINDOW = id("METER_WINDOW");
const FACT_REGISTRY_SERIAL = id("REGISTRY_SERIAL");
const PURPOSE_ETT_MINT = id("ETT_MINT");
const PURPOSE_GRO_ISSUE = id("GRO_ISSUE");
const PURPOSE_CLE_BIND = id("CLE_BIND");

const SCHEMA_METER = id("schema.energy.meter_window.v1");
const SCHEMA_METER_V2 = id("schema.energy.meter_window.v2");
const SCHEMA_CARBON = id("schema.energy.carbon.v1");
const SCHEMA_CARBON_V2 = id("schema.energy.carbon.v2");
const SCHEMA_BIND = id("schema.energy.cle_bind.v1");
const SCHEMA_BIND_V2 = id("schema.energy.cle_bind.v2");
const OTHER_SCHEMA_BIND = id("schema.other.cle_bind");
const OTHER_SCHEMA_METER = id("schema.other.meter_window");
const OTHER_SCHEMA_CARBON = id("schema.other.carbon");

const ROLE_METER_OPERATOR = id("METER_OPERATOR");
const ROLE_VERIFIER = id("VERIFIER");
const ROLE_REGISTRY = id("REGISTRY");

const ORG_INSTALLER = id("org.installer");
const ORG_INSTALLER_2 = id("org.installer-2");
const ORG_VERIFIER = id("org.verifier");
const ORG_REGISTRY = id("org.registry");
const ORG_FOREIGN = id("org.foreign");

const MAX_AGE_METER = 3600;
const MAX_AGE_CARBON = 86400;

const DEVICE_1 = id("device.inverter-1");
const DEVICE_2 = id("device.inverter-2");
const DEVICE_3 = id("device.meter-3");
const META_1 = id("device-file.1");

const REG_VERRA = id("registry.VERRA");
const REG_IREC = id("registry.I-REC");
// Energy programmes the fixture's admin allows on a CLE; VCU is a CARBON programme and is not.
const PROG_REC = id("REC");
const PROG_GO = id("GO");
const PROG_VCU = id("VCU");
// Maximum power of the fixture's devices: 1 TW, so that the plausibility bound (which every
// device now has) never interferes with tests that are about something else.
const DEVICE_POWER = 10n ** 12n;
const CLE_MINT_REASON = id("CLE_MINT");

const HOUR = 3600;
const DAY = 86400;

function meterSchema(overrides = {}) {
  return {
    requiredRoles: [ROLE_METER_OPERATOR],
    minAttestations: 1,
    maxAgeSeconds: MAX_AGE_METER,
    factType: FACT_METER_WINDOW,
    purpose: PURPOSE_ETT_MINT,
    globalFact: true,
    active: true,
    ...overrides,
  };
}

function carbonSchema(overrides = {}) {
  return {
    requiredRoles: [ROLE_VERIFIER, ROLE_REGISTRY],
    minAttestations: 2,
    maxAgeSeconds: MAX_AGE_CARBON,
    factType: FACT_REGISTRY_SERIAL,
    purpose: PURPOSE_GRO_ISSUE,
    globalFact: true,
    active: true,
    ...overrides,
  };
}

/// The registry alone vouches that a serial was issued for a given CLE certificate.
function bindSchema(overrides = {}) {
  return {
    requiredRoles: [ROLE_REGISTRY],
    minAttestations: 1,
    maxAgeSeconds: MAX_AGE_CARBON,
    factType: FACT_REGISTRY_SERIAL,
    purpose: PURPOSE_CLE_BIND,
    globalFact: true,
    active: true,
    ...overrides,
  };
}

/// Everything except the application's own configuration (schemas chosen, operator, devices).
async function deployBare() {
  const [
    netAdmin, appOwner, energyAdmin, operator, producer, producer2,
    meterOp, meterOp2, verifier, registryAtt, verifierOrgRegistry,
    stranger, beneficiary, buyer, otherAppOwner, foreignAttestor, rawConsumer, attacker,
  ] = await ethers.getSigners();

  // PoV core: Registry → Ledger → Gate, then the two one-time setGate calls.
  const registry = await (await ethers.getContractFactory("PoVRegistry")).deploy(netAdmin.address);
  const oneClaim = await (await ethers.getContractFactory("OneClaimLedger")).deploy();
  const gate = await (await ethers.getContractFactory("PoVGate")).deploy(
    await registry.getAddress(),
    await oneClaim.getAddress()
  );
  await oneClaim.setGate(await gate.getAddress());
  await registry.connect(netAdmin).setGate(await gate.getAddress());

  // Network admin: the two shared fact types, the energy application and its allow-list.
  await registry.connect(netAdmin).registerFactType(FACT_METER_WINDOW, true);
  await registry.connect(netAdmin).registerFactType(FACT_REGISTRY_SERIAL, true);
  await registry.connect(netAdmin).registerApplication(ENERGY_APP, appOwner.address, "EDMA Energy");
  await registry.connect(netAdmin).setFactTypeApplication(FACT_METER_WINDOW, ENERGY_APP, true);
  await registry.connect(netAdmin).setFactTypeApplication(FACT_REGISTRY_SERIAL, ENERGY_APP, true);
  // Shared fact types: the network registers their purposes and approves the keys that attest them.
  await registry.connect(netAdmin).registerFactPurpose(FACT_METER_WINDOW, PURPOSE_ETT_MINT);
  await registry.connect(netAdmin).registerFactPurpose(FACT_REGISTRY_SERIAL, PURPOSE_GRO_ISSUE);
  await registry.connect(netAdmin).registerFactPurpose(FACT_REGISTRY_SERIAL, PURPOSE_CLE_BIND);
  for (const key of [meterOp, meterOp2, foreignAttestor]) {
    await registry.connect(netAdmin).setFactTypeAttestor(FACT_METER_WINDOW, key.address, true);
  }
  for (const key of [verifier, registryAtt, verifierOrgRegistry, foreignAttestor]) {
    await registry.connect(netAdmin).setFactTypeAttestor(FACT_REGISTRY_SERIAL, key.address, true);
  }

  // The three energy contracts.
  const ledger = await (await ethers.getContractFactory("EnergyLedger")).deploy(energyAdmin.address);
  const certificate = await (await ethers.getContractFactory("EnergyCertificate")).deploy(energyAdmin.address);
  const app = await (await ethers.getContractFactory("EnergyApplication")).deploy(
    await gate.getAddress(),
    await ledger.getAddress(),
    await certificate.getAddress(),
    ENERGY_APP,
    energyAdmin.address,
    0
  );
  await ledger.connect(energyAdmin).setApplication(await app.getAddress());
  await certificate.connect(energyAdmin).setApplication(await app.getAddress());

  // Application owner: consumer, schemas, attestors.
  await registry.connect(appOwner).setConsumer(ENERGY_APP, await app.getAddress(), true);
  // Attestations are signed for one consumer: EnergyApplication for energy claims, the EOA
  // `rawConsumer` for the other application.
  await setDefaultConsumer(gate, ENERGY_APP, app);
  await setDefaultConsumer(gate, OTHER_APP, rawConsumer);
  await registry.connect(appOwner).setSchema(ENERGY_APP, SCHEMA_METER, meterSchema());
  await registry.connect(appOwner).setSchema(ENERGY_APP, SCHEMA_CARBON, carbonSchema());
  await registry.connect(appOwner).setSchema(ENERGY_APP, SCHEMA_BIND, bindSchema());
  await registry.connect(appOwner).admitAttestor(ENERGY_APP, meterOp.address, ORG_INSTALLER, [ROLE_METER_OPERATOR]);
  await registry.connect(appOwner).admitAttestor(ENERGY_APP, meterOp2.address, ORG_INSTALLER_2, [ROLE_METER_OPERATOR]);
  await registry.connect(appOwner).admitAttestor(ENERGY_APP, verifier.address, ORG_VERIFIER, [ROLE_VERIFIER]);
  await registry.connect(appOwner).admitAttestor(ENERGY_APP, registryAtt.address, ORG_REGISTRY, [ROLE_REGISTRY]);
  // A second key of the verifier's organisation holding the registry role
  // (used to show one organisation cannot fill both seats of a carbon claim).
  await registry
    .connect(appOwner)
    .admitAttestor(ENERGY_APP, verifierOrgRegistry.address, ORG_VERIFIER, [ROLE_REGISTRY]);

  // Another application, allowed on the same shared fact types, with its own attestor (who
  // holds every energy role THERE) and an EOA consumer that talks to the gate directly.
  await registry.connect(netAdmin).registerApplication(OTHER_APP, otherAppOwner.address, "Other application");
  await registry.connect(netAdmin).setFactTypeApplication(FACT_METER_WINDOW, OTHER_APP, true);
  await registry.connect(netAdmin).setFactTypeApplication(FACT_REGISTRY_SERIAL, OTHER_APP, true);
  await registry.connect(otherAppOwner).setConsumer(OTHER_APP, rawConsumer.address, true);
  await registry.connect(otherAppOwner).setSchema(OTHER_APP, OTHER_SCHEMA_METER, meterSchema());
  await registry
    .connect(otherAppOwner)
    .setSchema(OTHER_APP, OTHER_SCHEMA_CARBON, carbonSchema({ requiredRoles: [ROLE_VERIFIER], minAttestations: 1 }));
  await registry.connect(otherAppOwner).setSchema(OTHER_APP, OTHER_SCHEMA_BIND, bindSchema());
  await registry
    .connect(otherAppOwner)
    .admitAttestor(OTHER_APP, foreignAttestor.address, ORG_FOREIGN, [ROLE_METER_OPERATOR, ROLE_VERIFIER, ROLE_REGISTRY]);

  return {
    registry, oneClaim, gate, ledger, certificate, app,
    netAdmin, appOwner, energyAdmin, operator, producer, producer2,
    meterOp, meterOp2, verifier, registryAtt, verifierOrgRegistry,
    stranger, beneficiary, buyer, otherAppOwner, foreignAttestor, rawConsumer, attacker,
  };
}

/// Register a device as the operator. opts: metadataHash (default: derived from the id, so
/// every device has its own file), maxPowerWatts (default DEVICE_POWER), validFrom (default
/// f.validFrom), replaces (default none), caller.
function registerDevice(f, deviceId, producer, opts = {}) {
  return f.app
    .connect(opts.caller ?? f.operator)
    .registerDevice(
      deviceId,
      producer.address ?? producer,
      opts.metadataHash ?? ethers.keccak256(ethers.concat([id("device-file"), deviceId])),
      opts.maxPowerWatts ?? DEVICE_POWER,
      opts.validFrom ?? f.validFrom,
      opts.replaces ?? ethers.ZeroHash
    );
}

/// The full, configured stream: schemas chosen, registries and energy programmes allowed,
/// operator appointed, three devices registered.
/// `validFrom` (the commissioning time of the fixture's devices) is one year before deployment;
/// `t0` is thirty days before deployment: device windows used by the tests start there.
async function deployFixture() {
  const f = await deployBare();
  await f.app.connect(f.energyAdmin).setMeterSchema(SCHEMA_METER);
  await f.app.connect(f.energyAdmin).setCarbonSchema(SCHEMA_CARBON);
  await f.app.connect(f.energyAdmin).setSerialBindSchema(SCHEMA_BIND);
  await f.app.connect(f.energyAdmin).setRegistryAllowed(REG_VERRA, true);
  await f.app.connect(f.energyAdmin).setRegistryAllowed(REG_IREC, true);
  await f.app.connect(f.energyAdmin).setEnergyProgramme(PROG_REC, true);
  await f.app.connect(f.energyAdmin).setEnergyProgramme(PROG_GO, true);
  await f.app.connect(f.energyAdmin).grantRole(await f.app.OPERATOR_ROLE(), f.operator.address);
  const now = await time.latest();
  f.validFrom = now - 365 * DAY;
  f.t0 = now - 30 * DAY;
  await registerDevice(f, DEVICE_1, f.producer, { metadataHash: META_1 });
  await registerDevice(f, DEVICE_2, f.producer, { metadataHash: id("device-file.2") });
  await registerDevice(f, DEVICE_3, f.producer2, { metadataHash: id("device-file.3") });
  return f;
}

// ─── Hashes, computed off-chain exactly as the contract does ────────────────────

/// `producer` is the address the device is registered to in the application the claim is for.
function meterSubject(deviceId, producer, windowStart, windowEnd, kWh) {
  return ethers.keccak256(
    coder.encode(
      ["string", "bytes32", "address", "uint64", "uint64", "uint256"],
      ["METER_WINDOW", deviceId, producer, windowStart, windowEnd, kWh]
    )
  );
}

function meterFact(deviceId, windowStart, windowEnd) {
  return ethers.keccak256(coder.encode(["bytes32", "uint64", "uint64"], [deviceId, windowStart, windowEnd]));
}

const serialHash = (serial) => ethers.keccak256(ethers.toUtf8Bytes(serial));

function carbonSubject(p) {
  return ethers.keccak256(
    coder.encode(
      ["string", "bytes32", "uint32", "bytes32", "bytes32", "uint256", "address", "bytes32"],
      ["CARBON", p.projectId, p.vintage, p.registryId, serialHash(p.serial), p.tCO2Amount, p.beneficiary, p.programmeType]
    )
  );
}

/// `programmeType` is the label the CLE certificate carries.
function bindSubject(tokenId, registryId, serial, programmeType) {
  return ethers.keccak256(
    coder.encode(
      ["string", "uint256", "bytes32", "bytes32", "bytes32"],
      ["CLE_BIND", tokenId, registryId, serialHash(serial), programmeType]
    )
  );
}

/// keccak256 of the serial with its hyphens removed: the hyphen is a separator, not part of a
/// serial's identity (EnergySerial.keyHash). Subjects keep `serialHash`, the spelling as signed.
const serialKeyHash = (serial) => ethers.keccak256(ethers.toUtf8Bytes(serial.split("-").join("")));

function carbonFact(registryId, serial) {
  return ethers.keccak256(coder.encode(["bytes32", "bytes32"], [registryId, serialKeyHash(serial)]));
}

const serialKey = carbonFact;

// ─── Meter windows ──────────────────────────────────────────────────────────────

const povOfWindow = (w) =>
  ethers.solidityPackedKeccak256(
    ["string", "bytes32", "uint64", "uint64", "uint256"],
    ["meter-evidence", w.deviceId, w.windowStart, w.windowEnd, w.kWh]
  );

/// A window object: {deviceId, windowStart, windowEnd, kWh}. An optional `prevEntryId` is the
/// hint to submit with; without it the helpers ask `findWindowHint`.
const win = (deviceId, windowStart, windowEnd, kWh) => ({ deviceId, windowStart, windowEnd, kWh });

/// The next free window of a device: starts where its history ends (or at t0), one hour long.
async function nextWindow(f, deviceId, kWh, length = HOUR) {
  const last = Number((await f.app.getDevice(deviceId)).lastWindowEnd);
  const windowStart = last === 0 ? f.t0 : last;
  return win(deviceId, windowStart, windowStart + length, kWh);
}

/// The producer a device is registered to (the zero address for an unknown device).
async function producerOf(f, deviceId) {
  return (await f.app.getDevice(deviceId)).producer;
}

/// The claim EnergyApplication builds for a window. The producer in the subject is
/// `opts.producer`, else `w.producer` (`meterEvidence` fills it in from the chain).
function meterClaim(w, opts = {}) {
  const producer = opts.producer ?? w.producer;
  if (opts.subject === undefined && producer === undefined) {
    throw new Error("meterClaim: the producer of the device is needed (opts.producer or w.producer)");
  }
  return {
    appId: opts.appId ?? ENERGY_APP,
    subject: opts.subject ?? meterSubject(w.deviceId, producer.address ?? producer, w.windowStart, w.windowEnd, w.kWh),
    schemaId: opts.schemaId ?? SCHEMA_METER,
    povHash: opts.povHash ?? povOfWindow(w),
    factHash: opts.factHash ?? meterFact(w.deviceId, w.windowStart, w.windowEnd),
  };
}

async function signAll(f, claim, signers, opts) {
  const now = await time.latest();
  const issuedAt = opts.issuedAt ?? now;
  const expiresAt = opts.expiresAt ?? now + 3600;
  const attestations = [];
  for (const [signer, role] of signers) {
    attestations.push(await signAttestation(signer, f.gate, claim, role, issuedAt, expiresAt, opts.consumer));
  }
  return attestations;
}

/// Genuine evidence for a window. opts: povHash, issuedAt, expiresAt, signers ([[signer, role]]),
/// schemaId, appId, subject, factHash.
async function meterEvidence(f, w, opts = {}) {
  const producer = opts.producer ?? w.producer ?? (await producerOf(f, w.deviceId));
  const claim = meterClaim(w, { ...opts, producer });
  const signers = opts.signers ?? [[f.meterOp, ROLE_METER_OPERATOR]];
  return { claim, attestations: await signAll(f, claim, signers, opts), povHash: claim.povHash };
}

/// The hint for a window: the one it carries, or the one the contract's view computes.
async function hintOf(f, w) {
  return w.prevEntryId ?? (await f.app.findWindowHint(w.deviceId, w.windowStart));
}

/// Submit a window with given evidence (from `caller`, default a stranger: anyone may submit).
async function submitWindow(f, w, ev, caller) {
  return f.app
    .connect(caller ?? f.stranger)
    .submitMeterWindow(w.deviceId, w.windowStart, w.windowEnd, w.kWh, await hintOf(f, w), ev.povHash, ev.attestations);
}

/// What `submitMeterWindow` would return, without sending the transaction.
async function windowResult(f, w, ev, caller) {
  return f.app
    .connect(caller ?? f.stranger)
    .submitMeterWindow.staticCall(
      w.deviceId, w.windowStart, w.windowEnd, w.kWh, await hintOf(f, w), ev.povHash, ev.attestations
    );
}

/// The device's windows in list order, read node by node from the contract:
/// [{entryId, windowStart, windowEnd}], and a check that the back links mirror the forward ones.
async function windowList(f, deviceId) {
  const d = await f.app.getDevice(deviceId);
  const list = [];
  let prev = 0n;
  for (let entryId = d.firstEntryId; entryId !== 0n; ) {
    const n = await f.app.getWindow(deviceId, entryId);
    if (n.prevEntryId !== prev) throw new Error(`window ${entryId}: prev is ${n.prevEntryId}, expected ${prev}`);
    list.push({ entryId, windowStart: n.windowStart, windowEnd: n.windowEnd });
    prev = entryId;
    entryId = n.nextEntryId;
  }
  if (d.lastEntryId !== prev) throw new Error(`device tail is ${d.lastEntryId}, expected ${prev}`);
  return list;
}

/// Sign and mint the next window of a device. Returns {tx, w, ev}.
async function mintWindow(f, deviceId, kWh, opts = {}) {
  const w = opts.window ?? (await nextWindow(f, deviceId, kWh, opts.length));
  const ev = await meterEvidence(f, w, opts);
  const tx = await submitWindow(f, w, ev, opts.caller);
  return { tx, w, ev };
}

// ─── Carbon claims ──────────────────────────────────────────────────────────────

function carbonParams(f, overrides = {}) {
  return {
    beneficiary: f.beneficiary.address,
    tCO2Amount: 250n,
    programmeType: PROG_VCU,
    registryId: REG_VERRA,
    serial: "9344-82392411-82392660-VCS-VCU-262-VER-BR-14-1686-01012025-31122025-0",
    projectId: id("project.1686"),
    vintage: 2025,
    ...overrides,
  };
}

const povOfCarbon = (p) =>
  ethers.solidityPackedKeccak256(["string", "bytes32", "string"], ["carbon-evidence", p.registryId, p.serial]);

function carbonClaim(p, opts = {}) {
  return {
    appId: opts.appId ?? ENERGY_APP,
    subject: opts.subject ?? carbonSubject(p),
    schemaId: opts.schemaId ?? SCHEMA_CARBON,
    povHash: opts.povHash ?? povOfCarbon(p),
    factHash: opts.factHash ?? carbonFact(p.registryId, p.serial),
  };
}

async function carbonEvidence(f, p, opts = {}) {
  const claim = carbonClaim(p, opts);
  const signers = opts.signers ?? [[f.verifier, ROLE_VERIFIER], [f.registryAtt, ROLE_REGISTRY]];
  return { claim, attestations: await signAll(f, claim, signers, opts), povHash: claim.povHash };
}

function submitCarbon(f, p, ev, caller) {
  return f.app
    .connect(caller ?? f.stranger)
    .submitCarbonClaim(
      p.beneficiary, p.tCO2Amount, p.programmeType, p.registryId, p.serial, p.projectId, p.vintage,
      ev.povHash, ev.attestations
    );
}

function carbonResult(f, p, ev, caller) {
  return f.app
    .connect(caller ?? f.stranger)
    .submitCarbonClaim.staticCall(
      p.beneficiary, p.tCO2Amount, p.programmeType, p.registryId, p.serial, p.projectId, p.vintage,
      ev.povHash, ev.attestations
    );
}

/// Sign and issue a GRO. Returns {tx, p, ev}.
async function issueCarbon(f, overrides = {}, opts = {}) {
  const p = carbonParams(f, overrides);
  const ev = await carbonEvidence(f, p, opts);
  const tx = await submitCarbon(f, p, ev, opts.caller);
  return { tx, p, ev };
}

// ─── Serial binding (a registry serial for an existing CLE) ─────────────────────

const povOfBind = (tokenId, registryId, serial) =>
  ethers.solidityPackedKeccak256(["string", "uint256", "bytes32", "string"], ["bind-evidence", tokenId, registryId, serial]);

/// A binding object: {tokenId, registryId, serial}.
const binding = (tokenId, registryId, serial) => ({ tokenId, registryId, serial });

/// The label a certificate carries (zero for a token that does not exist).
async function programmeOf(f, tokenId) {
  try {
    return (await f.certificate.getCertificate(tokenId)).programmeType;
  } catch (_) {
    return ethers.ZeroHash;
  }
}

/// The claim EnergyApplication builds for a binding. The programme type in the subject is
/// `opts.programmeType`, else `b.programmeType` (`bindEvidence` fills it in from the chain).
function bindClaim(b, opts = {}) {
  const programmeType = opts.programmeType ?? b.programmeType;
  if (opts.subject === undefined && programmeType === undefined) {
    throw new Error("bindClaim: the certificate's programme type is needed (opts.programmeType or b.programmeType)");
  }
  return {
    appId: opts.appId ?? ENERGY_APP,
    subject: opts.subject ?? bindSubject(b.tokenId, b.registryId, b.serial, programmeType),
    schemaId: opts.schemaId ?? SCHEMA_BIND,
    povHash: opts.povHash ?? povOfBind(b.tokenId, b.registryId, b.serial),
    factHash: opts.factHash ?? carbonFact(b.registryId, b.serial),
  };
}

async function bindEvidence(f, b, opts = {}) {
  const programmeType = opts.programmeType ?? b.programmeType ?? (await programmeOf(f, b.tokenId));
  const claim = bindClaim(b, { ...opts, programmeType });
  const signers = opts.signers ?? [[f.registryAtt, ROLE_REGISTRY]];
  return { claim, attestations: await signAll(f, claim, signers, opts), povHash: claim.povHash };
}

function submitBind(f, b, ev, caller) {
  return f.app.connect(caller ?? f.stranger).bindSerial(b.tokenId, b.registryId, b.serial, ev.povHash, ev.attestations);
}

function bindResult(f, b, ev, caller) {
  return f.app
    .connect(caller ?? f.stranger)
    .bindSerial.staticCall(b.tokenId, b.registryId, b.serial, ev.povHash, ev.attestations);
}

/// Sign and bind a serial to a CLE. Returns {tx, b, ev}.
async function bindOk(f, tokenId, registryId, serial, opts = {}) {
  const b = binding(tokenId, registryId, serial);
  const ev = await bindEvidence(f, b, opts);
  const tx = await submitBind(f, b, ev, opts.caller);
  return { tx, b, ev };
}

// ─── State snapshot ─────────────────────────────────────────────────────────────

/// Everything a failed verification or a reverted call must leave untouched, as plain strings.
async function energyState(f, extraHolders = []) {
  const s = {
    totalMinted: await f.ledger.totalMinted(),
    totalConsumed: await f.ledger.totalConsumed(),
    entryCount: await f.ledger.entryCount(),
    consumptionCount: await f.ledger.consumptionCount(),
    certificateCount: await f.certificate.certificateCount(),
    cleCount: await f.certificate.countOf(Family.CLE),
    groCount: await f.certificate.countOf(Family.GRO),
    groTonnes: await f.certificate.quantityOf(Family.GRO),
    retiredCount: await f.certificate.retiredCount(),
    ettConsumedForCLE: await f.app.ettConsumedForCLE(),
    recordCount: await f.gate.recordCount(),
    paused: await f.app.paused(),
    holders: {},
    devices: {},
  };
  for (const k of Object.keys(s)) if (typeof s[k] === "bigint") s[k] = s[k].toString();
  for (const h of [f.producer, f.producer2, f.stranger, f.beneficiary, f.buyer, f.attacker, ...extraHolders]) {
    s.holders[h.address] = [
      await f.ledger.balanceOf(h.address),
      await f.ledger.mintedOf(h.address),
      await f.ledger.consumedOf(h.address),
      await f.certificate.balanceOf(h.address),
    ].map(String);
  }
  const n = Number(await f.app.deviceCount());
  for (let i = 0; i < n; i++) {
    const deviceId = await f.app.deviceIdAt(i);
    const d = await f.app.getDevice(deviceId);
    s.devices[deviceId] = [
      d.producer, d.retired, d.validFrom, d.validUntil, d.replaces, d.replacedBy, d.maxPowerWatts, d.firstEntryId, d.lastEntryId, d.lastWindowEnd, d.windowCount, d.totalKWh,
    ].map(String);
  }
  return s;
}

module.exports = {
  id, coder, Outcome, Family, AttestorStatus, RecordStatus,
  ENERGY_APP, OTHER_APP,
  FACT_METER_WINDOW, FACT_REGISTRY_SERIAL, PURPOSE_ETT_MINT, PURPOSE_GRO_ISSUE, PURPOSE_CLE_BIND,
  SCHEMA_METER, SCHEMA_METER_V2, SCHEMA_CARBON, SCHEMA_CARBON_V2, SCHEMA_BIND, SCHEMA_BIND_V2,
  OTHER_SCHEMA_METER, OTHER_SCHEMA_CARBON, OTHER_SCHEMA_BIND,
  ROLE_METER_OPERATOR, ROLE_VERIFIER, ROLE_REGISTRY,
  ORG_INSTALLER, ORG_INSTALLER_2, ORG_VERIFIER, ORG_REGISTRY, ORG_FOREIGN,
  MAX_AGE_METER, MAX_AGE_CARBON,
  DEVICE_1, DEVICE_2, DEVICE_3, META_1,
  REG_VERRA, REG_IREC, PROG_REC, PROG_GO, PROG_VCU, DEVICE_POWER, CLE_MINT_REASON, HOUR, DAY,
  meterSchema, carbonSchema, bindSchema, deployBare, deployFixture, registerDevice, producerOf, programmeOf,
  meterSubject, meterFact, serialHash, serialKeyHash, carbonSubject, carbonFact, serialKey, bindSubject,
  povOfWindow, win, nextWindow, meterClaim, meterEvidence, submitWindow, windowResult, mintWindow,
  hintOf, windowList,
  povOfBind, binding, bindClaim, bindEvidence, submitBind, bindResult, bindOk,
  carbonParams, povOfCarbon, carbonClaim, carbonEvidence, submitCarbon, carbonResult, issueCarbon,
  energyState, signAttestation,
};
