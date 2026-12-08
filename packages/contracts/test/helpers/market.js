// Market-order fixture for the marketplace tests: the trade fixture of ./fixture.js plus the
// shared fact type MARKET_MILESTONE, its purposes, the CLIENT / INDEPENDENT / ARBITER roles, the
// schemas MARKET_MILESTONE_V1, MARKET_ADVANCE_V1 and MARKET_DISPUTE_V1, attestor keys of several
// organisations, admitted sub-suppliers, and the fee codes of market orders (transfer fee 100 bps,
// market release fee 0). Not a test file.
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const h = require("./fixture");
const { signAttestation } = require("./attestation");

const { id, u, TRADE_APP, CORRIDOR } = h;

const MARKET_FACT = id("MARKET_MILESTONE");
const P_RELEASE = id("MILESTONE_RELEASE");
const P_ADVANCE = id("ADVANCE");
const P_DISPUTE = id("DISPUTE_RELEASE");

const ROLE_CLIENT = id("CLIENT");
const ROLE_INDEPENDENT = id("INDEPENDENT");
const ROLE_ARBITER = id("ARBITER");

const SCHEMA_MARKET = id("MARKET_MILESTONE_V1");
const SCHEMA_ADVANCE = id("MARKET_ADVANCE_V1");
const SCHEMA_DISPUTE = id("MARKET_DISPUTE_V1");
const SEVEN_DAYS = 7 * 24 * 3600;

// Organisations (orgId = keccak256("org:" ‖ registry id), as the design proposes).
const ORG_CLIENT = id("org:client-1");
const ORG_CLIENT2 = id("org:client-2");
const ORG_INSPECTOR = id("org:inspector-1");
const ORG_INSPECTOR2 = id("org:inspector-2");
const ORG_ARBITER = id("org:arbiter");

const FEE_TRANSFER = id("TRANSFER_FEE");
const FEE_MARKET_RELEASE = id("MARKET_RELEASE_FEE");

const AllocationStatus = { NONE: 0, OFFERED: 1, ACCEPTED: 2, REVOKED: 3, PAID: 4, LAPSED: 5, VOID: 6 };
const RevokeReason = { OFFER_WITHDRAWN: 0, SUB_SUPPLIER_CONSENT: 1, DISPUTE_DECISION: 2 };
const MilestoneStatus = { ...h.MilestoneStatus, REPLACED: 4 };

const M1 = id("lot-1");
const M2 = id("lot-2");
const ADV = id("advance");

/// A key that only signs (attestations are EIP-712 signatures; it never sends a transaction).
const key = (name) => new ethers.Wallet(ethers.id(`edma-test-key:${name}`));
/// A sub-supplier address (receives USDvf, never signs).
const subAddress = (i) => ethers.getAddress(ethers.dataSlice(ethers.id(`edma-test-sub:${i}`), 12));

async function marketFixture() {
  const f = await h.deployFixture();
  const { registry, admin, appOwner, settlement, feeRouter, edsd } = f;

  await registry.connect(admin).registerFactType(MARKET_FACT, true);
  await registry.connect(admin).setFactTypeApplication(MARKET_FACT, TRADE_APP, true);
  for (const p of [P_RELEASE, P_ADVANCE, P_DISPUTE]) await registry.connect(admin).registerFactPurpose(MARKET_FACT, p);

  const schema = (requiredRoles, purpose) => ({
    requiredRoles,
    minAttestations: requiredRoles.length,
    maxAgeSeconds: SEVEN_DAYS,
    factType: MARKET_FACT,
    purpose,
    globalFact: true,
    active: true,
  });
  await registry.connect(appOwner).setSchema(TRADE_APP, SCHEMA_MARKET, schema([ROLE_CLIENT, ROLE_INDEPENDENT], P_RELEASE));
  await registry.connect(appOwner).setSchema(TRADE_APP, SCHEMA_ADVANCE, schema([ROLE_CLIENT], P_ADVANCE));
  await registry.connect(appOwner).setSchema(TRADE_APP, SCHEMA_DISPUTE, schema([ROLE_ARBITER], P_DISPUTE));

  f.keys = {
    client: key("client"),
    client2: key("client2"),           // the client of another order (other organisation)
    clientB: key("client-second-key"), // a second key of the client's organisation
    inspector: key("inspector"),
    inspector2: key("inspector2"),
    arbiter: key("arbiter"),
  };
  const admit = async (k, org, roles) => {
    await registry.connect(appOwner).admitAttestor(TRADE_APP, k.address, org, roles);
    await registry.connect(admin).setFactTypeAttestor(MARKET_FACT, k.address, true);
  };
  await admit(f.keys.client, ORG_CLIENT, [ROLE_CLIENT]);
  await admit(f.keys.client2, ORG_CLIENT2, [ROLE_CLIENT]);
  // The client's second key also holds INDEPENDENT, so that only the organisation rule (not a
  // missing role) can refuse it in the independent seat.
  await admit(f.keys.clientB, ORG_CLIENT, [ROLE_CLIENT, ROLE_INDEPENDENT]);
  await admit(f.keys.inspector, ORG_INSPECTOR, [ROLE_INDEPENDENT]);
  await admit(f.keys.inspector2, ORG_INSPECTOR2, [ROLE_INDEPENDENT]);
  await admit(f.keys.arbiter, ORG_ARBITER, [ROLE_ARBITER]);

  await feeRouter.connect(admin).setGlobalFee(FEE_TRANSFER, 100, 100);
  await feeRouter.connect(admin).setGlobalFee(FEE_MARKET_RELEASE, 0, 1);
  await settlement.connect(admin).setMaxAdvanceBps(3000);

  f.subs = Array.from({ length: 20 }, (_, i) => subAddress(i));
  await edsd.connect(admin).admitParticipants(f.subs);
  return f;
}

/// Two inspected lots of 500,000.00 each (inspector-1, inspector-2).
function twoLots() {
  return [
    { milestoneId: M1, amount: u(500_000), schemaId: SCHEMA_MARKET, independentOrg: ORG_INSPECTOR },
    { milestoneId: M2, amount: u(500_000), schemaId: SCHEMA_MARKET, independentOrg: ORG_INSPECTOR2 },
  ];
}

/// An advance of 30% and two inspected lots of 35% each, on 1,000,000.00.
function withAdvance() {
  return [
    { milestoneId: ADV, amount: u(300_000), schemaId: SCHEMA_ADVANCE, independentOrg: ethers.ZeroHash },
    { milestoneId: M1, amount: u(350_000), schemaId: SCHEMA_MARKET, independentOrg: ORG_INSPECTOR },
    { milestoneId: M2, amount: u(350_000), schemaId: SCHEMA_MARKET, independentOrg: ORG_INSPECTOR2 },
  ];
}

function createMarket(f, orderId, opts = {}) {
  const milestones = opts.milestones ?? twoLots();
  const total = opts.totalValue ?? milestones.reduce((s, m) => s + BigInt(m.amount), 0n);
  return f.settlement
    .connect(opts.operator ?? f.operator)
    .createMarketOrder(
      orderId,
      opts.supplier ?? f.supplier.address,
      opts.corridorId ?? CORRIDOR,
      total,
      opts.clientOrg ?? ORG_CLIENT,
      opts.arbiterOrg ?? ORG_ARBITER,
      opts.groupRef ?? id("group:" + orderId),
      milestones,
      ...(opts.gasLimit ? [{ gasLimit: opts.gasLimit }] : [])
    );
}

function fundMarket(f, orderId, opts = {}) {
  return f.settlement
    .connect(opts.operator ?? f.operator)
    .fundMarketOrder(
      orderId, opts.paymentRef ?? id("payment:" + orderId), opts.releaseBps ?? 0, opts.transferBps ?? 100,
      ...(opts.gasLimit ? [{ gasLimit: opts.gasLimit }] : [])
    );
}

async function createAndFundMarket(f, orderId, opts = {}) {
  await createMarket(f, orderId, opts);
  return fundMarket(f, orderId, opts);
}

/// One fact per milestone (the design's "EVIDENCE" convention, here keyed by order and milestone).
const marketFact = (orderId, milestoneId) =>
  ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["string", "bytes32", "bytes32"], ["EVIDENCE", orderId, milestoneId]));

/// The default approvers of a milestone of the fixtures' orders: the client and the milestone's
/// inspector (by its independentOrg), or the client alone for an advance.
async function defaultSigners(f, orderId, milestoneId) {
  const mm = await f.settlement.getMarketMilestone(orderId, milestoneId);
  const byOrg = { [ORG_INSPECTOR]: f.keys.inspector, [ORG_INSPECTOR2]: f.keys.inspector2 };
  if (mm.independentOrg === ethers.ZeroHash) return [[f.keys.client, ROLE_CLIENT]];
  return [[f.keys.client, ROLE_CLIENT], [byOrg[mm.independentOrg], ROLE_INDEPENDENT]];
}

/// Signed evidence for a market milestone. opts: signers, factHash, povHash, issuedAt, expiresAt.
async function marketEvidence(f, orderId, milestoneId, opts = {}) {
  const signers = opts.signers ?? (await defaultSigners(f, orderId, milestoneId));
  return h.evidenceFor(f, orderId, milestoneId, { factHash: marketFact(orderId, milestoneId), ...opts, signers });
}

async function settleMarket(f, orderId, milestoneId, opts = {}) {
  const ev = await marketEvidence(f, orderId, milestoneId, opts);
  const tx = await h.settleWith(f, orderId, milestoneId, ev, opts.caller);
  return { tx, ev };
}

function allocate(f, orderId, milestoneId, sub, amount, accepted = true, ref) {
  return f.settlement
    .connect(f.operator)
    .allocate(orderId, milestoneId, sub, amount, accepted, ref ?? (accepted ? id(`consent:${sub}:${amount}`) : ethers.ZeroHash));
}

/// CentMath.fee in JS (the SDK's function, re-implemented here independently).
const CENT = 10_000n;
const centFee = (amount, bps) => ((BigInt(amount) * BigInt(bps) + 50_000_000n) / 100_000_000n) * CENT;
const centSplit = (fee) => {
  const burn = ((BigInt(fee) / CENT) / 2n) * CENT;
  return [BigInt(fee) - burn, burn];
};

/// Recorded on the latest settle: everything a test of balances needs.
async function balances(f, addrs) {
  const out = {};
  for (const a of addrs) out[a] = [await f.edsd.balanceOf(a), await f.edsd.lockedOf(a)];
  return out;
}

module.exports = {
  ...h,
  MARKET_FACT, P_RELEASE, P_ADVANCE, P_DISPUTE, ROLE_CLIENT, ROLE_INDEPENDENT, ROLE_ARBITER,
  SCHEMA_MARKET, SCHEMA_ADVANCE, SCHEMA_DISPUTE, SEVEN_DAYS,
  ORG_CLIENT, ORG_CLIENT2, ORG_INSPECTOR, ORG_INSPECTOR2, ORG_ARBITER,
  FEE_TRANSFER, FEE_MARKET_RELEASE, AllocationStatus, RevokeReason, MilestoneStatus,
  M1, M2, ADV, key, subAddress, marketFixture, twoLots, withAdvance,
  createMarket, fundMarket, createAndFundMarket, marketFact, defaultSigners, marketEvidence, settleMarket,
  allocate, CENT, centFee, centSplit, balances, signAttestation, time,
};
