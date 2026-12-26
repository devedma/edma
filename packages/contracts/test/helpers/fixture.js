// Deployment fixture for the trade-settlement tests: the PoV core, EDSD, the fee router and
// TradeSettlement wired the way production would be. Not a test file.
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { signAttestation, setDefaultConsumer } = require("./attestation");

const id = (s) => ethers.id(s);
const u = (n) => ethers.parseUnits(String(n), 6);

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
const OrderStatus = { NONE: 0, CREATED: 1, FUNDED: 2, COMPLETED: 3, CANCELLED: 4 };
const MilestoneStatus = { NONE: 0, PENDING: 1, SETTLED: 2, CANCELLED: 3 };
const LockState = { NONE: 0, LOCKED: 1, RELEASED: 2, RECLAIMED: 3 };
const AttestorStatus = { NONE: 0, ACTIVE: 1, SUSPENDED: 2, REVOKED: 3 };

const TRADE_APP = id("edma.trade-settlement");
const CORRIDOR = id("corridor.AE-IN");

const FACT_BOL = id("BILL_OF_LADING");

const ON_BOARD = id("ON_BOARD");
const CUSTOMS = id("CUSTOMS");
const ARRIVAL_QA = id("ARRIVAL_QA");

const SCHEMA_ON_BOARD = id("schema.trade.on_board.v1");
const SCHEMA_CUSTOMS = id("schema.trade.customs.v1");
const SCHEMA_ARRIVAL_QA = id("schema.trade.arrival_qa.v1");

const ROLE_CARRIER = id("CARRIER");
const ROLE_CUSTOMS_BROKER = id("CUSTOMS_BROKER");
const ROLE_QA_LAB = id("QA_LAB");
const ROLE_PORT_AUTHORITY = id("PORT_AUTHORITY");

const ORG_CARRIER = id("org.carrier-line");
const ORG_BROKER = id("org.customs-broker");
const ORG_LAB = id("org.qa-lab");
const ORG_PORT = id("org.port-authority");

const MAX_AGE_ON_BOARD = 3600;
const MAX_AGE_CUSTOMS = 7200;
const MAX_AGE_ARRIVAL = 3600;

const PO_TOTAL = u(300000);

/// Delay of a default-admin transfer on EDSD, FeeRouter and TradeSettlement in the tests (two days).
const ADMIN_DELAY = 2 * 24 * 3600;

function standardMilestones() {
  return [
    { milestoneId: ON_BOARD, weightBps: 3000, schemaId: SCHEMA_ON_BOARD },
    { milestoneId: CUSTOMS, weightBps: 4000, schemaId: SCHEMA_CUSTOMS },
    { milestoneId: ARRIVAL_QA, weightBps: 3000, schemaId: SCHEMA_ARRIVAL_QA },
  ];
}

async function deployFixture() {
  const [
    admin, appOwner, operator, treasury, burnReserve, supplier, supplier2,
    carrier, broker, qaLab, port, portLab, stranger, attacker, appBOwner, foreignCarrier, recipient,
    guardian,
  ] = await ethers.getSigners();

  // PoV core: Registry → Ledger → Gate, then the two one-time setGate calls.
  const registry = await (await ethers.getContractFactory("PoVRegistry")).deploy(admin.address);
  const ledger = await (await ethers.getContractFactory("OneClaimLedger")).deploy();
  const gate = await (await ethers.getContractFactory("PoVGate")).deploy(
    await registry.getAddress(),
    await ledger.getAddress()
  );
  await ledger.setGate(await gate.getAddress());
  await registry.connect(admin).setGate(await gate.getAddress());

  const edsd = await (await ethers.getContractFactory("EDSD")).deploy(admin.address, ADMIN_DELAY);
  const feeRouter = await (await ethers.getContractFactory("FeeRouter")).deploy(admin.address, ADMIN_DELAY);

  // The trade application: its own space, owner, schemas and attestors.
  await registry.connect(admin).registerFactType(FACT_BOL, true);
  await registry.connect(admin).registerApplication(TRADE_APP, appOwner.address, "EDMA Trade Settlement");
  await registry.connect(admin).setFactTypeApplication(FACT_BOL, TRADE_APP, true);

  const settlement = await (await ethers.getContractFactory("TradeSettlement")).deploy(
    await gate.getAddress(),
    await edsd.getAddress(),
    await feeRouter.getAddress(),
    TRADE_APP,
    admin.address,
    ADMIN_DELAY,
    treasury.address,
    burnReserve.address
  );
  await registry.connect(appOwner).setConsumer(TRADE_APP, await settlement.getAddress(), true);
  // Attestations are signed for one consumer: for trade claims that is the settlement contract.
  await setDefaultConsumer(gate, TRADE_APP, settlement);
  // Shared fact type: the network registers its purposes and approves the keys that attest it.
  for (const purpose of [ON_BOARD, CUSTOMS, ARRIVAL_QA]) {
    await registry.connect(admin).registerFactPurpose(FACT_BOL, purpose);
  }
  for (const key of [carrier, broker, qaLab, port, portLab]) {
    await registry.connect(admin).setFactTypeAttestor(FACT_BOL, key.address, true);
  }

  const schema = (requiredRoles, maxAgeSeconds, purpose) => ({
    requiredRoles,
    minAttestations: requiredRoles.length,
    maxAgeSeconds,
    factType: FACT_BOL,
    purpose,
    globalFact: true,
    active: true,
  });
  await registry.connect(appOwner).setSchema(TRADE_APP, SCHEMA_ON_BOARD, schema([ROLE_CARRIER], MAX_AGE_ON_BOARD, ON_BOARD));
  await registry.connect(appOwner).setSchema(TRADE_APP, SCHEMA_CUSTOMS, schema([ROLE_CUSTOMS_BROKER], MAX_AGE_CUSTOMS, CUSTOMS));
  await registry
    .connect(appOwner)
    .setSchema(TRADE_APP, SCHEMA_ARRIVAL_QA, schema([ROLE_QA_LAB, ROLE_PORT_AUTHORITY], MAX_AGE_ARRIVAL, ARRIVAL_QA));

  await registry.connect(appOwner).admitAttestor(TRADE_APP, carrier.address, ORG_CARRIER, [ROLE_CARRIER]);
  await registry.connect(appOwner).admitAttestor(TRADE_APP, broker.address, ORG_BROKER, [ROLE_CUSTOMS_BROKER]);
  await registry.connect(appOwner).admitAttestor(TRADE_APP, qaLab.address, ORG_LAB, [ROLE_QA_LAB]);
  await registry.connect(appOwner).admitAttestor(TRADE_APP, port.address, ORG_PORT, [ROLE_PORT_AUTHORITY]);
  // A second key of the port authority's organisation that also holds the lab role
  // (used to show that one organisation cannot fill both seats of ARRIVAL_QA).
  await registry.connect(appOwner).admitAttestor(TRADE_APP, portLab.address, ORG_PORT, [ROLE_QA_LAB]);

  await edsd.connect(admin).grantRole(await edsd.CONTROLLER_ROLE(), await settlement.getAddress());
  // USDvf is deployed closed (D-30): only participants can receive it. Admitted here: the two fee
  // recipients, the two suppliers and the transfer recipient. Not admitted: stranger, attacker,
  // the operator and the contracts — the tests that need an outsider use them.
  await edsd.connect(admin).admitParticipants([
    treasury.address, burnReserve.address, supplier.address, supplier2.address, recipient.address,
  ]);
  await settlement.connect(admin).grantRole(await settlement.OPERATOR_ROLE(), operator.address);

  // Emergency stop (D-17): one fast "guardian" key can pause the gate, EDSD and the settlement
  // contract; only the admin (a multisig in production) can unpause.
  await registry.connect(admin).setGuardian(guardian.address);
  await edsd.connect(admin).grantRole(await edsd.PAUSER_ROLE(), guardian.address);
  await settlement.connect(admin).grantRole(await settlement.PAUSER_ROLE(), guardian.address);

  const f = {
    registry, ledger, gate, edsd, feeRouter, settlement,
    admin, appOwner, operator, treasury, burnReserve, supplier, supplier2,
    carrier, broker, qaLab, port, portLab, stranger, attacker, appBOwner, foreignCarrier, recipient,
    guardian,
  };
  // Who signs, and as what, for each schema.
  f.signersOf = {
    [SCHEMA_ON_BOARD]: [[carrier, ROLE_CARRIER]],
    [SCHEMA_CUSTOMS]: [[broker, ROLE_CUSTOMS_BROKER]],
    [SCHEMA_ARRIVAL_QA]: [[qaLab, ROLE_QA_LAB], [port, ROLE_PORT_AUTHORITY]],
  };
  return f;
}

/// keccak256(abi.encode(orderId, milestoneId)), computed off-chain.
function subjectOf(orderId, milestoneId) {
  return ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["bytes32", "bytes32"], [orderId, milestoneId]));
}

/// Default bill-of-lading fact of an order (one B/L backs all its milestones, under different purposes).
const factOf = (orderId) => ethers.solidityPackedKeccak256(["string", "bytes32"], ["bol", orderId]);
const povOf = (orderId, milestoneId) =>
  ethers.solidityPackedKeccak256(["string", "bytes32", "bytes32"], ["evidence", orderId, milestoneId]);

async function createOrder(f, orderId, opts = {}) {
  return f.settlement
    .connect(opts.operator ?? f.operator)
    .createOrder(
      orderId,
      opts.supplier ?? f.supplier.address,
      opts.corridorId ?? CORRIDOR,
      opts.totalValue ?? PO_TOTAL,
      opts.milestones ?? standardMilestones()
    );
}

async function createAndFund(f, orderId, opts = {}) {
  await createOrder(f, orderId, opts);
  return f.settlement.connect(f.operator).fundOrder(orderId, opts.paymentRef ?? id("payment:" + orderId));
}

/// The claim TradeSettlement builds for a milestone (schema read from the stored order unless given).
async function claimFor(f, orderId, milestoneId, opts = {}) {
  const schemaId = opts.schemaId ?? (await f.settlement.getMilestone(orderId, milestoneId)).schemaId;
  return {
    appId: opts.appId ?? TRADE_APP,
    subject: opts.subject ?? subjectOf(orderId, milestoneId),
    schemaId,
    povHash: opts.povHash ?? povOf(orderId, milestoneId),
    factHash: opts.factHash ?? factOf(orderId),
  };
}

/// Genuine evidence for a milestone: the claim plus attestations from the schema's attestors.
/// opts: povHash, factHash, issuedAt, expiresAt, signers ([[signer, role], ...]), schemaId, appId, subject,
/// consumer (who will call gate.verify; default: the settlement contract for trade claims).
async function evidenceFor(f, orderId, milestoneId, opts = {}) {
  const claim = await claimFor(f, orderId, milestoneId, opts);
  const now = await time.latest();
  const issuedAt = opts.issuedAt ?? now;
  const expiresAt = opts.expiresAt ?? now + 3600;
  const signers = opts.signers ?? f.signersOf[claim.schemaId];
  const attestations = [];
  for (const [signer, role] of signers) {
    attestations.push(await signAttestation(signer, f.gate, claim, role, issuedAt, expiresAt, opts.consumer));
  }
  return { claim, attestations, povHash: claim.povHash, factHash: claim.factHash };
}

/// Submit evidence to `settle` (from `caller`, default a stranger: anyone may submit).
function settleWith(f, orderId, milestoneId, ev, caller) {
  return f.settlement
    .connect(caller ?? f.stranger)
    .settle(orderId, milestoneId, ev.povHash, ev.factHash, ev.attestations);
}

/// What `settle` would return, without sending the transaction.
function settleResult(f, orderId, milestoneId, ev, caller) {
  return f.settlement
    .connect(caller ?? f.stranger)
    .settle.staticCall(orderId, milestoneId, ev.povHash, ev.factHash, ev.attestations);
}

/// Sign fresh genuine evidence and settle.
async function settleOk(f, orderId, milestoneId, opts = {}) {
  const ev = await evidenceFor(f, orderId, milestoneId, opts);
  const tx = await settleWith(f, orderId, milestoneId, ev, opts.caller);
  return { tx, ev };
}

/// Everything money-related that a failed settlement must leave untouched, as plain strings.
async function moneyState(f, orderIds = [], holders = []) {
  const s = {
    totalSupply: (await f.edsd.totalSupply()).toString(),
    totalLocked: (await f.edsd.totalLocked()).toString(),
    receiptCount: (await f.settlement.receiptCount()).toString(),
    recordCount: (await f.gate.recordCount()).toString(),
    claimCount: (await f.ledger.claimCount()).toString(),
    holders: {},
    orders: {},
  };
  const all = [f.supplier, f.supplier2, f.treasury, f.burnReserve, f.stranger, f.attacker, f.recipient, ...holders];
  for (const h of all) {
    const a = h.address ?? h;
    s.holders[a] = [(await f.edsd.balanceOf(a)).toString(), (await f.edsd.lockedOf(a)).toString()];
  }
  for (const orderId of orderIds) {
    const o = await f.settlement.getOrder(orderId);
    const ms = {};
    for (const mid of await f.settlement.getMilestoneIds(orderId)) {
      const m = await f.settlement.getMilestone(orderId, mid);
      ms[mid] = [m.status, m.frozen, m.amount, m.recordId, m.receiptId].map(String);
    }
    s.orders[orderId] = { order: [o.status, o.feesCharged, o.openCount, o.paymentRef].map(String), ms };
  }
  return s;
}

module.exports = {
  id, u, Outcome, OrderStatus, MilestoneStatus, LockState, AttestorStatus,
  TRADE_APP, CORRIDOR, FACT_BOL, ON_BOARD, CUSTOMS, ARRIVAL_QA,
  SCHEMA_ON_BOARD, SCHEMA_CUSTOMS, SCHEMA_ARRIVAL_QA,
  ROLE_CARRIER, ROLE_CUSTOMS_BROKER, ROLE_QA_LAB, ROLE_PORT_AUTHORITY,
  ORG_CARRIER, ORG_BROKER, ORG_LAB, ORG_PORT,
  MAX_AGE_ON_BOARD, MAX_AGE_CUSTOMS, MAX_AGE_ARRIVAL, PO_TOTAL, ADMIN_DELAY,
  standardMilestones, deployFixture, subjectOf, factOf, povOf,
  createOrder, createAndFund, claimFor, evidenceFor, settleWith, settleResult, settleOk, moneyState,
  signAttestation,
};
