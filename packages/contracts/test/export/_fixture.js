// Shared deployment and helpers for the PoV export tests. Not a test file.
//
// Hardhat is one chain, so "L2" and "L1" live side by side: the real PoV core and the exporter
// play L2, the mirror plays L1, and two MockCrossDomainMessenger instances stand in for the
// L2CrossDomainMessenger and the L1CrossDomainMessenger.
const { ethers } = require("hardhat");
const core = require("../pov/_fixture");

const {
  RecordStatus, ROLE_INSPECTOR, ROLE_CARRIER, APP_A, APP_B, RECORD_TYPE, RECORD_VERSION, offchainRecordHash,
} = core;

/// Gas limit of relay transactions in the tests (well above any message's minGasLimit + overhead:
/// the largest floor, attestors ×16, is 5,560,000 since the Amsterdam re-sizing; the exporter's
/// ceiling is 10,000,000).
const RELAY_GAS = 12_000_000;

/// The immutable fields of PoVTypes.Record, in struct order (status comes last and is mutable).
const RECORD_FIELDS = [
  "recordId", "appId", "subject", "schemaId", "povHash", "factHash", "uniquenessKey", "attestorsHash",
  "consumer", "verifiedAt",
];

async function deployExport() {
  const f = await core.deployWithApps();
  const { chainId } = await ethers.provider.getNetwork();

  const Messenger = await ethers.getContractFactory("MockCrossDomainMessenger");
  const l2Messenger = await Messenger.deploy();
  const l1Messenger = await Messenger.deploy();
  await l1Messenger.setOther(await l2Messenger.getAddress());

  // Deployment order of a real rollout: exporter (L2) → mirror (L1) → exporter.setMirror.
  const deployer = f.admin;
  const exporter = await (await ethers.getContractFactory("PoVExporter", deployer)).deploy(
    await f.gate.getAddress(),
    await l2Messenger.getAddress()
  );
  const mirror = await (await ethers.getContractFactory("PoVMirror")).deploy(
    await l1Messenger.getAddress(),
    await exporter.getAddress(),
    chainId,
    await f.gate.getAddress()
  );
  await exporter.connect(deployer).setMirror(await mirror.getAddress());

  const MIN_RECORD_GAS = await exporter.MIN_RECORD_GAS_LIMIT();
  const MIN_STATUS_GAS = await exporter.MIN_STATUS_GAS_LIMIT();
  const MIN_ATTESTORS_GAS = await exporter.MIN_ATTESTORS_GAS_LIMIT();
  const MAX_GAS = await exporter.MAX_GAS_LIMIT();
  const ATTESTORS_BASE_GAS = await exporter.ATTESTORS_BASE_GAS_LIMIT();
  const ATTESTOR_GAS = await exporter.ATTESTOR_GAS_LIMIT();

  // Relay message `index` of the L2 messenger on "L1" the way the real messenger does (a
  // failing target marks the message failed, the relay itself does not revert). The gas limit
  // is explicit, as a real relayer's would be: eth_estimateGas is unreliable for a call that
  // must reserve far more gas (minGasLimit) than it ends up using.
  const relay = (index) => l1Messenger.relayMessage(index, { gasLimit: RELAY_GAS });

  return {
    ...f, chainId, l2Messenger, l1Messenger, exporter, mirror, deployer, relay,
    MIN_RECORD_GAS, MIN_STATUS_GAS, MIN_ATTESTORS_GAS, MAX_GAS, ATTESTORS_BASE_GAS, ATTESTOR_GAS,
  };
}

/// Create a real PASS on the gate for application A and return its record id.
async function passClaim(f, overrides = {}) {
  const claim = core.makeClaim(overrides);
  const inB = claim.appId === APP_B;
  const consumer = inB ? f.consumerB : f.consumer;
  const atts = [
    await core.attest(f.gate, inB ? f.bInspector : f.inspector, claim, ROLE_INSPECTOR),
    await core.attest(f.gate, inB ? f.bCarrier : f.carrier, claim, ROLE_CARRIER),
  ];
  const res = await f.gate.connect(consumer).verify.staticCall(claim, atts);
  if (res.outcome !== 0n) throw new Error(`claim did not pass: ${res.reason}`);
  await f.gate.connect(consumer).verify(claim, atts);
  return res.recordId;
}

/// Create a real PASS in application A attested by `n` fresh keys (n up to the gate's maximum
/// of 16), each of its own organisation, all in one role. Returns the record id; the attestors
/// and roles, in submission order, are returned alongside.
async function passClaimWithAttestors(f, n, overrides = {}) {
  const tag = `${n}.${overrides.subject ?? ""}`;
  const schemaId = core.id(`schema.many.${tag}`);
  const role = core.id("WITNESS");
  await f.registry.connect(f.ownerA).setSchema(
    APP_A, schemaId, core.schema({ requiredRoles: [role], minAttestations: n, purpose: core.id(`MANY.${tag}`) })
  );
  const wallets = Array.from({ length: n }, () => ethers.Wallet.createRandom());
  for (const [i, w] of wallets.entries()) {
    await f.registry.connect(f.ownerA).admitAttestor(APP_A, w.address, core.id(`org.many.${tag}.${i}`), [role]);
  }
  const claim = core.makeClaim({ schemaId, ...overrides });
  const atts = [];
  for (const w of wallets) atts.push(await core.attest(f.gate, w, claim, role));
  const res = await f.gate.connect(f.consumer).verify.staticCall(claim, atts);
  if (res.outcome !== 0n) throw new Error(`claim did not pass: ${res.reason}`);
  await f.gate.connect(f.consumer).verify(claim, atts);
  return { recordId: res.recordId, attestors: wallets.map((w) => w.address), roles: Array(n).fill(role) };
}

async function revoke(f, recordId) {
  const rec = await f.gate.getRecord(recordId);
  const owner = rec.appId === APP_B ? f.ownerB : f.ownerA;
  await f.gate.connect(owner).revoke(recordId, "test revocation");
}

/// The gate's record as a plain object (ethers Result → named fields, bigint kept).
async function gateRecord(f, recordId) {
  return recordToObject(await f.gate.getRecord(recordId));
}

function recordToObject(r) {
  return {
    recordId: r.recordId,
    appId: r.appId,
    subject: r.subject,
    schemaId: r.schemaId,
    povHash: r.povHash,
    factHash: r.factHash,
    uniquenessKey: r.uniquenessKey,
    attestorsHash: r.attestorsHash,
    consumer: r.consumer,
    verifiedAt: r.verifiedAt,
    status: r.status,
  };
}

/// Calldata of a receiveRecord / receiveStatus / receiveAttestors message, for crafted relays.
function encodeRecordMessage(mirror, rec, recordHash, nonce, version = RECORD_VERSION) {
  return mirror.interface.encodeFunctionData("receiveRecord", [rec, version, recordHash, nonce]);
}
function encodeAttestorsMessage(mirror, recordId, attestors, roles) {
  return mirror.interface.encodeFunctionData("receiveAttestors", [recordId, attestors, roles]);
}
function encodeStatusMessage(mirror, recordId, status, nonce) {
  return mirror.interface.encodeFunctionData("receiveStatus", [recordId, status, nonce]);
}

/// Deliver crafted calldata to the mirror as if the real exporter had sent it from L2.
async function relayAsExporter(f, message) {
  return f.l1Messenger.relayCrafted(await f.exporter.getAddress(), await f.mirror.getAddress(), message);
}

module.exports = {
  ...core,
  RecordStatus, RECORD_TYPE, RECORD_VERSION, RECORD_FIELDS, RELAY_GAS,
  deployExport, passClaim, passClaimWithAttestors, revoke, gateRecord, recordToObject, offchainRecordHash,
  encodeRecordMessage, encodeStatusMessage, encodeAttestorsMessage, relayAsExporter,
};
