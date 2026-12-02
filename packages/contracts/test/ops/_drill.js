// Shared set-up of the operations drills (test/ops/*.drill.test.js). Not a test file.
//
// The drills run the procedures of edma-contracts/ops/runbooks/ against the system AS THE DEPLOY
// SCRIPT BUILDS IT: `deployAll` of script/lib/deploy.js in production shape — a separate final
// admin (signer #10 stands in for the admin Safe), a non-zero admin delay, separate operator,
// redeemer and guardian keys, the deployer retiring — followed by the admin's acceptance of every
// hand-over, exactly as testnet/smoke/handover.js does it in one Safe batch. "L1" is a second set
// of contracts on the same Hardhat chain: PoVMirror behind a MockCrossDomainMessenger pair
// (src/export/test/MockCrossDomainMessenger.sol), deployed by deployAll's own `l1` step.
//
// USDvf is closed (D-30): after the hand-over the Safe admits the supplier and the buyback desk
// as participants (see below), as routine-participants.md has it.
//
// What differs from a public network, and so is NOT drilled here: the admin is an EOA, not a
// Safe (a Safe executes the same calls); the L2→L1 path is a mock messenger without proofs or the
// 7-day delay; EDM is the fallback MockBridgedEDM (no L1 bridge), so BurnReserve moves bought EDM
// to its sink instead of burning it in supply.
//
// Needs script/ copied: run with --only "src test script".
const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const { ethers } = hre;
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { signAttestation, setDefaultConsumer } = require("../helpers/attestation");

const scriptDir = path.resolve(__dirname, "../../script/lib");
const available = fs.existsSync(path.join(scriptDir, "deploy.js"));
const describeDrill = (title, body) =>
  available ? describe(title, body) : describe.skip(`${title} — SKIPPED: script/ not copied (--only "src test script")`, body);

const id = (s) => ethers.id(s);
const u = (n) => ethers.parseUnits(String(n), 6); // EDSD
const e18 = (n) => ethers.parseUnits(String(n), 18); // EDM
const quiet = () => {};
const RELAY_GAS = 12_000_000; // above the largest message floor (attestors ×16: 5,560,000 since the Amsterdam re-sizing)
/// Admin hand-over delay used by the drills (2 days). A launch uses the value decided in H14.
const ADMIN_DELAY = 2 * 24 * 3600;

const Outcome = { PASS: 0, FAIL_INCOMPLETE: 1, FAIL_SIG: 2, FAIL_CONFLICT: 3, FAIL_DUPLICATE: 4, FAIL_STALE: 5, FAIL_PENDING_FUNDS: 6, FAIL_REVOKED: 7 };
const RecordStatus = { NONE: 0, VALID: 1, REVOKED: 2 };
const AttestorStatus = { NONE: 0, ACTIVE: 1, SUSPENDED: 2, REVOKED: 3 };
const OrderStatus = { NONE: 0, CREATED: 1, FUNDED: 2, COMPLETED: 3, CANCELLED: 4 };
const MilestoneStatus = { NONE: 0, PENDING: 1, SETTLED: 2, CANCELLED: 3 };
const LockState = { NONE: 0, LOCKED: 1, RELEASED: 2, RECLAIMED: 3 };
const BuybackState = { NONE: 0, OPEN: 1, CLOSED: 2, CANCELLED: 3 };

/// Production-shaped deployment and hand-over. Returns everything a drill needs.
async function deployProduction() {
  const lib = require(path.join(scriptDir, "deploy.js"));
  const common = require(path.join(scriptDir, "common.js"));
  const s = await ethers.getSigners();
  const k = {
    deployer: s[0], title: s[1], customs: s[2], forwarder: s[3], qaLab: s[4], treasury: s[5], guardian: s[6],
    meter: s[7], verifier: s[8], registrySigner: s[9], safe: s[10], supplier: s[11], producer: s[12],
    newKey: s[13], newOperator: s[14], operator: s[15], redeemer: s[16], stranger: s[17], newGuardian: s[18], safe2: s[19],
  };

  const Messenger = await ethers.getContractFactory("MockCrossDomainMessenger");
  const l2Messenger = await Messenger.deploy();
  const l1Messenger = await Messenger.deploy();
  await l1Messenger.setOther(await l2Messenger.getAddress());
  await l2Messenger.setOther(await l1Messenger.getAddress());

  const { deployment, checks } = await lib.deployAll(hre, {
    admin: k.safe.address, adminDelay: ADMIN_DELAY, operator: k.operator.address, redeemer: k.redeemer.address,
    guardian: k.guardian.address, treasury: k.treasury.address,
    l2Messenger: await l2Messenger.getAddress(), l1: { signer: k.deployer, messenger: await l1Messenger.getAddress() },
    log: quiet,
  });
  const c = deployment.contracts;
  const at = (name, addr) => ethers.getContractAt(name, addr);
  const f = {
    lib, common, deployment, deployChecks: checks, l1Messenger, l2Messenger, ...k,
    registry: await at("PoVRegistry", c.PoVRegistry), gate: await at("PoVGate", c.PoVGate), ledger: await at("OneClaimLedger", c.OneClaimLedger),
    edsd: await at("EDSD", c.EDSD), feeRouter: await at("FeeRouter", c.FeeRouter), settlement: await at("TradeSettlement", c.TradeSettlement),
    burnReserve: await at("BurnReserve", c.BurnReserve), edm: await at("MockBridgedEDM", c.EDM),
    energyApp: await at("EnergyApplication", c.EnergyApplication), energyLedger: await at("EnergyLedger", c.EnergyLedger),
    energyCertificate: await at("EnergyCertificate", c.EnergyCertificate), exporter: await at("PoVExporter", c.PoVExporter),
    mirror: await at("PoVMirror", deployment.export.mirror),
    TRADE_APP: deployment.trade.appId, ENERGY_APP: deployment.energy.appId,
    schemas: deployment.trade.schemas, purposes: deployment.trade.purposes, roles: deployment.trade.roles,
    BOL: deployment.trade.factTypes.BILL_OF_LADING,
    energySchemas: deployment.energy.schemas, energyRoles: deployment.energy.roles, energyFactTypes: deployment.energy.factTypes,
    relayed: 0,
  };
  f.signersOf = {
    [f.schemas.ON_BOARD]: [[k.title, f.roles.TITLE]],
    [f.schemas.CUSTOMS]: [[k.customs, f.roles.CUSTOMS]],
    [f.schemas.ARRIVAL_QA]: [[k.forwarder, f.roles.FORWARDER], [k.qaLab, f.roles.QA_LAB]],
    [f.schemas.DELIVERY]: [[k.forwarder, f.roles.FORWARDER]],
  };
  await setDefaultConsumer(f.gate, f.TRADE_APP, f.settlement);
  await setDefaultConsumer(f.gate, f.ENERGY_APP, f.energyApp);

  // The admin (the Safe) accepts every hand-over after the delay: one Safe batch of eight calls.
  await time.increase(ADMIN_DELAY + 1);
  for (const name of ["edsd", "feeRouter", "settlement", "burnReserve", "energyApp"]) {
    await f[name].connect(k.safe).acceptDefaultAdminTransfer();
  }
  await f.registry.connect(k.safe).acceptNetworkAdmin();
  await f.registry.connect(k.safe).acceptApplication(f.TRADE_APP);
  await f.registry.connect(k.safe).acceptApplication(f.ENERGY_APP);

  // USDvf is deployed closed (decision D-30; ops/runbooks/routine-participants.md): only
  // participants can receive it. The deployment admits the treasury and the BurnReserve
  // (`closedLoop.participants` of the address file); the Safe then admits, after KYC, the
  // supplier (before its first order is funded) and the buyback desk (the operator's off-ramp
  // wallet, the `to` of BurnReserve.openBuyback). Nobody else — the stranger stays an outsider.
  // A deploy script from before D-30 writes no `closedLoop` and admits nobody: the fee recipients
  // are then admitted here too, so the drills describe the same system either way.
  const admitted = [k.supplier.address, k.operator.address];
  if (!deployment.closedLoop) admitted.push(k.treasury.address, c.BurnReserve);
  await f.edsd.connect(k.safe).admitParticipants(admitted);

  // The address file as it must be rewritten after the hand-over (README, "After the hand-over").
  f.accepted = structuredClone(deployment);
  Object.assign(f.accepted.accounts, { admin: k.safe.address, pendingAdmin: null, applicationOwner: k.safe.address, pendingApplicationOwner: null });
  for (const grants of Object.values(f.accepted.roles)) grants.DEFAULT_ADMIN_ROLE = [k.safe.address];
  f.verify = (dep = f.accepted) => lib.verifyWiring(hre, dep, { log: quiet, l1Provider: ethers.provider, noThrow: true });
  return f;
}

// ─── Trade helpers ───────────────────────────────────────────────────────────
function milestonesOf(f) {
  return [
    { milestoneId: f.purposes.ON_BOARD, weightBps: 3000, schemaId: f.schemas.ON_BOARD },
    { milestoneId: f.purposes.CUSTOMS, weightBps: 4000, schemaId: f.schemas.CUSTOMS },
    { milestoneId: f.purposes.DELIVERY, weightBps: 3000, schemaId: f.schemas.DELIVERY },
  ];
}
async function createAndFund(f, orderId, opts = {}) {
  const op = opts.operator ?? f.operator;
  await f.settlement.connect(op).createOrder(orderId, opts.supplier ?? f.supplier.address, opts.corridor ?? id("corridor.AE-IN"),
    opts.total ?? u(100000), opts.milestones ?? milestonesOf(f));
  await f.settlement.connect(op).fundOrder(orderId, opts.paymentRef ?? id(`wire:${orderId}`));
}
async function tradeEvidence(f, orderId, milestoneId, opts = {}) {
  const schemaId = (await f.settlement.getMilestone(orderId, milestoneId)).schemaId;
  const claim = {
    appId: f.TRADE_APP, subject: await f.settlement.subjectOf(orderId, milestoneId), schemaId,
    povHash: opts.povHash ?? id(`evidence:${orderId}:${milestoneId}`), factHash: opts.factHash ?? id(`bol:${orderId}`),
  };
  const now = await time.latest();
  const issuedAt = opts.issuedAt ?? now;
  const expiresAt = opts.expiresAt ?? issuedAt + 3600;
  const attestations = [];
  for (const [signer, role] of opts.signers ?? f.signersOf[schemaId]) {
    attestations.push(await signAttestation(signer, f.gate, claim, role, issuedAt, expiresAt));
  }
  return { claim, attestations };
}
function settle(f, orderId, milestoneId, ev, caller) {
  return f.settlement.connect(caller ?? f.stranger).settle(orderId, milestoneId, ev.claim.povHash, ev.claim.factHash, ev.attestations);
}
async function settleOk(f, orderId, milestoneId, opts = {}) {
  const ev = await tradeEvidence(f, orderId, milestoneId, opts);
  await settle(f, orderId, milestoneId, ev);
  return (await f.settlement.getMilestone(orderId, milestoneId)).recordId;
}

// ─── Energy helpers ──────────────────────────────────────────────────────────
/// Operator registers a device for the producer (1 MW, commissioned 10 days ago).
async function registerDevice(f, name, opts = {}) {
  const deviceId = id(`device:${name}`);
  const now = await time.latest();
  await f.energyApp.connect(opts.operator ?? f.operator).registerDevice(
    deviceId, (opts.producer ?? f.producer).address, id(`device-file:${name}`), opts.maxPowerWatts ?? 1_000_000n,
    opts.validFrom ?? now - 10 * 24 * 3600, opts.replaces ?? ethers.ZeroHash
  );
  return deviceId;
}
/// The meter attestor attests a window and anyone submits it. Returns the transaction.
async function submitWindow(f, deviceId, windowStart, windowEnd, kWh, opts = {}) {
  const dev = await f.energyApp.getDevice(deviceId);
  const claim = {
    appId: f.ENERGY_APP, subject: await f.energyApp.meterSubjectOf(deviceId, dev.producer, windowStart, windowEnd, kWh),
    schemaId: f.energySchemas.METER_WINDOW, povHash: id(`meter:${deviceId}:${windowStart}`),
    factHash: await f.energyApp.meterFactOf(deviceId, windowStart, windowEnd),
  };
  const now = await time.latest();
  const att = await signAttestation(opts.signer ?? f.meter, f.gate, claim, f.energyRoles.METER_OPERATOR, now, now + 3600);
  const hint = await f.energyApp.findWindowHint(deviceId, windowStart);
  return f.energyApp.connect(f.stranger).submitMeterWindow(deviceId, windowStart, windowEnd, kWh, hint, claim.povHash, [att]);
}

// ─── Export helpers ──────────────────────────────────────────────────────────
/// Deliver on "L1" every message the exporter has sent that was not delivered yet (the relayer's
/// or the keeper's job on a real network). Returns the number delivered.
async function relayAll(f) {
  const sent = Number(await f.l2Messenger.sentCount());
  let n = 0;
  for (let i = f.relayed; i < sent; i++) {
    await f.l1Messenger.relayMessage(i, { gasLimit: RELAY_GAS });
    n++;
  }
  f.relayed = sent;
  return n;
}

module.exports = {
  available, describeDrill, id, u, e18, quiet, RELAY_GAS, ADMIN_DELAY,
  Outcome, RecordStatus, AttestorStatus, OrderStatus, MilestoneStatus, LockState, BuybackState,
  deployProduction, milestonesOf, createAndFund, tradeEvidence, settle, settleOk, relayAll, signAttestation,
  registerDevice, submitWindow,
};
