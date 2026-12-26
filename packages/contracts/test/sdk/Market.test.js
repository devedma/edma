// @edma/sdk 0.8.0 and market orders, against TradeSettlement and its market module in the Hardhat
// network: create / fund / allocate / accept / revoke / amend / cancel through EdmaClient (explicit
// gas limits), the market reads, the arbiter claim, simulateSettle's market reasons, the decoded
// errors of the module (NotWholeCents, OnlyDelegateCall) and marketGasLimit.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const m = require("../helpers/market");
const sdk = require("./_sdk");

const { EdmaClient, AllocationStatus, RevokeReason, MilestoneStatus } = sdk;
const { id, u, CORRIDOR, ORG_CLIENT, ORG_INSPECTOR, ORG_INSPECTOR2, ORG_ARBITER, SCHEMA_MARKET, SCHEMA_DISPUTE, ROLE_ARBITER, ROLE_CLIENT, M1, M2 } = m;

const ORDER = id("SDK-MKT");

async function revertOf(fn) {
  try {
    await fn();
  } catch (e) {
    expect(e, String(e)).to.be.instanceOf(sdk.EdmaRevertError);
    return e;
  }
  throw new Error("expected a revert");
}

describe("SDK EdmaClient: market orders (0.8.0)", function () {
  this.timeout(300_000);
  let f, addresses, reader, op, admin;

  async function fixture() {
    const f = await m.marketFixture();
    await f.settlement.connect(f.admin).setArbitrationSchema(SCHEMA_DISPUTE);
    return f;
  }

  beforeEach(async function () {
    f = await loadFixture(fixture);
    addresses = { settlement: await f.settlement.getAddress(), gate: await f.gate.getAddress(), edsd: await f.edsd.getAddress() };
    reader = new EdmaClient(addresses, ethers.provider);
    op = new EdmaClient(addresses, f.operator);
    admin = new EdmaClient(addresses, f.admin);
  });

  const lots = () => m.twoLots();

  it("marketGasLimit: the documented formulas, capped at 16,000,000", function () {
    expect(sdk.MARKET_GAS_LIMIT_CAP).to.equal(16_000_000n);
    expect(sdk.marketGasLimit("create", { lots: 2 })).to.equal(920_000n);
    expect(sdk.marketGasLimit("create", { lots: 64 })).to.equal(10_840_000n);
    expect(sdk.marketGasLimit("fund", { lots: 64 })).to.equal(6_160_000n);
    expect(sdk.marketGasLimit("cancel", { entries: 128 })).to.equal(6_650_000n);
    expect(sdk.marketGasLimit("amend", { replaced: 2, newMilestones: 2, allocations: 1 })).to.equal(1_030_000n);
    expect(sdk.marketGasLimit("amend", { replaced: 64, newMilestones: 64, allocations: 64 })).to.equal(16_000_000n);
  });

  it("create, fund, allocate, accept, revoke, read back; explicit gas limits are sent", async function () {
    const created = await op.createMarketOrder(ORDER, f.supplier.address, CORRIDOR, u(1_000_000), ORG_CLIENT, ORG_ARBITER, id("group"), lots());
    expect((await ethers.provider.getTransaction(created.txHash)).gasLimit).to.equal(sdk.marketGasLimit("create", { lots: 2 }));
    expect(sdk.findEvent(created.events, "MarketOrderCreated", "TradeSettlement")).to.not.equal(undefined);
    expect(await reader.isMarketOrder(ORDER)).to.equal(true);
    const funded = await op.fundMarketOrder(ORDER, id("pay"), 0, 100);
    expect((await ethers.provider.getTransaction(funded.txHash)).gasLimit).to.equal(sdk.marketGasLimit("fund", { lots: 2 }));
    expect(await reader.getMarketOrder(ORDER)).to.deep.equal({
      clientOrg: ORG_CLIENT, arbiterOrg: ORG_ARBITER, maxAdvanceBps: 3000, transferFeeBps: 100, transferFeeCapBps: 100, transferFeesCharged: 0n,
    });
    const a = await op.allocate(ORDER, M1, f.subs[0], u(100_000), false);
    const b = await op.allocate(ORDER, M1, f.subs[1], u(50_000), true, id("consent-b"));
    expect([a.index, b.index]).to.deep.equal([0, 1]);
    await op.acceptAllocation(ORDER, M1, 0, id("consent-a"));
    await op.revokeAllocation(ORDER, M1, 1, RevokeReason.SUB_SUPPLIER_CONSENT, id("consent-b-out"));
    expect(await reader.getAllocations(ORDER, M1)).to.deep.equal([
      { index: 0, subSupplier: f.subs[0], status: AllocationStatus.ACCEPTED, amount: u(100_000) },
      { index: 1, subSupplier: f.subs[1], status: AllocationStatus.REVOKED, amount: u(50_000) },
    ]);
    expect(await reader.getMarketMilestone(ORDER, M1)).to.deep.equal({ independentOrg: ORG_INSPECTOR, allocatedLive: u(100_000), allocationCount: 2, transferFee: 0n });
    expect(await reader.marketLimits()).to.deep.equal({ maxAllocationsPerMilestone: 16, maxMarketMilestones: 64, maxMilestoneEntries: 128, maxAdvanceBpsLimit: 5000 });
    expect(await reader.marketFeeCodes()).to.deep.equal({ release: id("MARKET_RELEASE_FEE"), transfer: id("TRANSFER_FEE") });
    expect([await reader.maxAdvanceBps(), await reader.arbitrationSchemaId()]).to.deep.equal([3000, SCHEMA_DISPUTE]);
    expect(await reader.marketModule()).to.equal(await f.settlement.marketModule());
    // cancelOrder of a market order: explicit gas limit from its entries
    const cancelled = await op.cancelOrder(ORDER, id("refund"));
    expect((await ethers.provider.getTransaction(cancelled.txHash)).gasLimit).to.equal(sdk.marketGasLimit("cancel", { entries: 2 }));
    expect((await reader.getAllocations(ORDER, M1))[0].status).to.equal(AllocationStatus.VOID);
  });

  it("a 64-lot order: create, fund and cancel go through with the SDK's gas limits (node estimates would exceed the cap)", async function () {
    const many = Array.from({ length: 64 }, (_, i) => ({ milestoneId: id(`lot-${i}`), amount: u(10_000), schemaId: SCHEMA_MARKET, independentOrg: ORG_INSPECTOR }));
    await op.createMarketOrder(ORDER, f.supplier.address, CORRIDOR, u(640_000), ORG_CLIENT, ORG_ARBITER, id("g"), many);
    await op.fundMarketOrder(ORDER, id("pay"), 0, 100);
    await op.cancelOrder(ORDER, id("refund"));
    expect((await reader.getOrder(ORDER)).status).to.equal(sdk.OrderStatus.CANCELLED);
  });

  it("amendMilestones: replaces the pending milestones; REPLACED status; withTxOptions gasLimit wins", async function () {
    await op.createMarketOrder(ORDER, f.supplier.address, CORRIDOR, u(1_000_000), ORG_CLIENT, ORG_ARBITER, id("g"), lots());
    await op.fundMarketOrder(ORDER, id("pay"), 0, 100);
    const replacement = [{
      milestoneId: id("new-0"), amount: u(1_000_000), schemaId: SCHEMA_MARKET, independentOrg: ORG_INSPECTOR2, frozen: false,
      allocations: [{ subSupplier: f.subs[2], amount: u(10_000) }],
    }];
    const tx = await op.withTxOptions({ gasLimit: 2_000_000n }).amendMilestones(ORDER, replacement, id("amend"));
    expect((await ethers.provider.getTransaction(tx.txHash)).gasLimit).to.equal(2_000_000n);
    expect(sdk.findEvent(tx.events, "MilestonesAmended", "TradeSettlement").args.newTotalValue).to.equal(u(1_000_000));
    expect((await reader.getMilestone(ORDER, M1)).status).to.equal(MilestoneStatus.REPLACED);
    expect((await reader.getAllocations(ORDER, id("new-0")))[0].status).to.equal(AllocationStatus.ACCEPTED);
    const e = await revertOf(() => op.amendMilestones(ORDER, [{ ...replacement[0], milestoneId: id("new-1"), amount: u(2_000_000), allocations: [] }], id("amend-2")));
    expect(e.errorName).to.equal("TopUpRefRequired");
    expect(e.decoded.explanation).to.equal(sdk.explainError("TopUpRefRequired"));
  });

  it("arbiter path: arbiterClaimFor, simulateSettle on frozen milestones and approver mismatch", async function () {
    await op.createMarketOrder(ORDER, f.supplier.address, CORRIDOR, u(1_000_000), ORG_CLIENT, ORG_ARBITER, id("g"), lots());
    await op.fundMarketOrder(ORDER, id("pay"), 0, 100);
    await op.setFrozen(ORDER, M1, true, "dispute");
    const povHash = m.povOf(ORDER, M1);
    const factHash = id("dispute-decision");
    const claim = await reader.arbiterClaimFor(ORDER, M1, povHash, factHash);
    expect(claim.schemaId).to.equal(SCHEMA_DISPUTE);
    const ev = await m.marketEvidence(f, ORDER, M1, { schemaId: SCHEMA_DISPUTE, signers: [[f.keys.arbiter, ROLE_ARBITER]], factHash });
    expect(ev.claim).to.deep.equal(claim);
    const sim = await reader.simulateSettle(ORDER, M1, ev.povHash, ev.factHash, ev.attestations);
    expect(sim.settled).to.equal(true);
    // the client alone on a frozen milestone: E_MILESTONE_FROZEN; the arbiter on M2 (not frozen): E_APPROVER_MISMATCH
    const byClient = await m.marketEvidence(f, ORDER, M1, { schemaId: SCHEMA_DISPUTE, signers: [[f.keys.client, ROLE_CLIENT]], factHash });
    expect((await reader.simulateSettle(ORDER, M1, byClient.povHash, byClient.factHash, byClient.attestations)).reason).to.equal("E_MILESTONE_FROZEN");
    const onM2 = await m.marketEvidence(f, ORDER, M2, { schemaId: SCHEMA_DISPUTE, signers: [[f.keys.arbiter, ROLE_ARBITER]] });
    const mismatch = await reader.simulateSettle(ORDER, M2, onM2.povHash, onM2.factHash, onM2.attestations);
    expect([mismatch.reason, mismatch.reasonFrom]).to.deep.equal(["E_APPROVER_MISMATCH", "application"]);
    expect(mismatch.explanation).to.contain("organisation");
    // the real settlement agrees
    const r = await new EdmaClient(addresses, f.stranger).settle(ORDER, M1, ev.povHash, ev.factHash, ev.attestations);
    expect(r.settled).to.equal(true);
    await admin.setArbitrationSchema(ethers.ZeroHash);
    await expect(reader.arbiterClaimFor(ORDER, M2, povHash, factHash)).to.be.rejectedWith(/no arbitration schema/);
  });

  it("simulateSettle: E_SUBSUPPLIER_NOT_PARTICIPANT when an ACCEPTED sub-supplier was removed; agrees with settle", async function () {
    await op.createMarketOrder(ORDER, f.supplier.address, CORRIDOR, u(1_000_000), ORG_CLIENT, ORG_ARBITER, id("g"), lots());
    await op.fundMarketOrder(ORDER, id("pay"), 0, 100);
    await op.allocate(ORDER, M1, f.subs[0], u(10_000), true, id("consent"));
    await f.edsd.connect(f.admin).removeParticipant(f.subs[0]);
    const ev = await m.marketEvidence(f, ORDER, M1);
    const sim = await reader.simulateSettle(ORDER, M1, ev.povHash, ev.factHash, ev.attestations);
    expect([sim.settled, sim.reason, sim.reasonFrom]).to.deep.equal([false, "E_SUBSUPPLIER_NOT_PARTICIPANT", "application"]);
    const r = await new EdmaClient(addresses, f.stranger).settle(ORDER, M1, ev.povHash, ev.factHash, ev.attestations);
    expect([r.settled, r.reason]).to.deep.equal([false, "E_SUBSUPPLIER_NOT_PARTICIPANT"]);
  });

  it("decodes the module's own errors (NotWholeCents, OnlyDelegateCall) and explains the market errors", async function () {
    const e = await revertOf(() => op.createMarketOrder(ORDER, f.supplier.address, CORRIDOR, u(1) + 1n, ORG_CLIENT, ORG_ARBITER, id("g"), lots()));
    expect(e.errorName).to.equal("NotWholeCents");
    expect(e.decoded.contracts).to.include("TradeSettlementMarket");
    expect(e.decoded.explanation).to.equal(sdk.ERROR_EXPLANATIONS.NotWholeCents);
    const iface = sdk.interfaceOf("TradeSettlementMarket");
    expect(sdk.decodeErrorData(iface.encodeErrorResult("OnlyDelegateCall", [])).explanation).to.contain("TradeSettlement");
    const arb = await revertOf(() => op.createMarketOrder(ORDER, f.supplier.address, CORRIDOR, u(1_000_000), ORG_CLIENT, ORG_CLIENT, id("g"), lots()));
    expect(arb.errorName).to.equal("ArbiterOrgNotDistinct");
    for (const name of ["TooManyMilestoneEntries", "NothingToAmend", "ApproverOrgsNotDistinct", "AllocationExceedsTranche"]) {
      expect(sdk.explainError(name), name).to.be.a("string");
    }
    expect(sdk.explainReason("E_SUBSUPPLIER_NOT_PARTICIPANT")).to.contain("participant");
  });
});
