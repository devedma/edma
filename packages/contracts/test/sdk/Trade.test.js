// @edma/sdk against real deployed contracts in the Hardhat network: the trade stream.
// EdmaClient (TradeSettlement, EDSD, FeeRouter) and its GateClient (`client.pov`): order
// lifecycle, settle in one transaction, EDSD locks and redemption, pause state, fee quoting,
// and the failure paths (rejected claims decoded, paused contracts, wrong signer, wrong caller).
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const h = require("../helpers/fixture");
const sdk = require("./_sdk");

const { EdmaClient, AttestorSigner, Outcome, OrderStatus, MilestoneStatus, LockState, RedemptionState, RecordStatus } = sdk;
const id = (s) => ethers.id(s);

/** Runs `fn`, which must reject with an EdmaRevertError, and returns that error. */
async function revertOf(fn) {
  try {
    await fn();
  } catch (e) {
    expect(e, String(e)).to.be.instanceOf(sdk.EdmaRevertError);
    return e;
  }
  throw new Error("expected a revert");
}

describe("SDK EdmaClient: trade settlement, EDSD and fees", function () {
  let f, chainId, addresses;
  let reader, asOperator, asStranger, asSupplier, asAdmin, asGuardian;

  /** Evidence for a milestone, hashed and signed with the SDK (not with the test helpers). */
  async function evidence(client, orderId, milestoneId, opts = {}) {
    const povHash = opts.povHash ?? sdk.povHashOf({ order: orderId, milestone: milestoneId });
    const factHash = opts.factHash ?? sdk.billOfLadingFactHash({ blId: orderId, containerIds: ["C2", "C1"], voyageId: "V1" });
    const claim = await client.claimFor(orderId, milestoneId, povHash, factHash);
    const issuedAt = opts.issuedAt ?? (await client.latestBlockTimestamp());
    const attestations = [];
    for (const [signer, role] of opts.signers ?? f.signersOf[claim.schemaId]) {
      const attestor = new AttestorSigner(signer, chainId, addresses.gate);
      attestations.push(await attestor.attest(opts.signedClaim ?? claim, role, { issuedAt, ttlSeconds: opts.ttlSeconds ?? 3600 }));
    }
    return { claim, povHash, factHash, attestations };
  }

  async function funded(orderId) {
    await asOperator.createOrder(orderId, f.supplier.address, h.CORRIDOR, h.PO_TOTAL, h.standardMilestones());
    await asOperator.fundOrder(orderId, id("payment:" + orderId));
  }

  beforeEach(async function () {
    f = await loadFixture(h.deployFixture);
    chainId = (await ethers.provider.getNetwork()).chainId;
    addresses = {
      settlement: await f.settlement.getAddress(),
      gate: await f.gate.getAddress(),
      edsd: await f.edsd.getAddress(),
    };
    reader = new EdmaClient(addresses, ethers.provider);
    asOperator = new EdmaClient(addresses, f.operator);
    asStranger = new EdmaClient(addresses, f.stranger);
    asSupplier = new EdmaClient(addresses, f.supplier);
    asAdmin = new EdmaClient(addresses, f.admin);
    asGuardian = new EdmaClient(addresses, f.guardian);
  });

  describe("construction", function () {
    it("connect discovers gate, EDSD and fee router from TradeSettlement", async function () {
      const c = await EdmaClient.connect(addresses.settlement, ethers.provider);
      expect(c.addresses).to.deep.equal({ ...addresses, feeRouter: await f.feeRouter.getAddress() });
      expect(c.pov.address).to.equal(addresses.gate);
      expect(await c.appId()).to.equal(h.TRADE_APP);
      expect(await c.appId()).to.equal(h.TRADE_APP); // cached
    });

    it("fromDeployment reads the address file; a missing contract is an error", async function () {
      const file = {
        chainId: 741, network: "hardhat", deployer: f.admin.address, deployedAt: "", blockNumber: 0,
        contracts: {
          TradeSettlement: addresses.settlement, PoVGate: addresses.gate, EDSD: addresses.edsd,
          FeeRouter: await f.feeRouter.getAddress(),
        },
      };
      const c = EdmaClient.fromDeployment(file, ethers.provider);
      expect(c.addresses.settlement).to.equal(addresses.settlement);
      expect(c.addresses.feeRouter).to.equal(await f.feeRouter.getAddress());
      const { EDSD, ...rest } = file.contracts;
      expect(() => EdmaClient.fromDeployment({ ...file, contracts: rest }, ethers.provider)).to.throw("no address for EDSD");
      // Without a FeeRouter in the file it is read from the chain on first use.
      const { FeeRouter, ...noRouter } = file.contracts;
      const lazy = EdmaClient.fromDeployment({ ...file, contracts: noRouter }, ethers.provider);
      expect(lazy.addresses.feeRouter).to.equal(undefined);
      expect(await (await lazy.feeRouter()).getAddress()).to.equal(await f.feeRouter.getAddress());
      expect(lazy.addresses.feeRouter).to.equal(await f.feeRouter.getAddress());
    });

    it("a client built on a provider is read-only: writes are refused before anything is sent", async function () {
      expect(reader.canWrite).to.equal(false);
      expect(asOperator.canWrite).to.equal(true);
      let message = "";
      await reader.fundOrder(id("PO-x"), id("p")).catch((e) => (message = e.message));
      expect(message).to.equal("TradeSettlement.fundOrder needs a signer: this client was built on a provider and is read-only");
      await reader.pov.pause().catch((e) => (message = e.message));
      expect(message).to.contain("PoVGate.pause needs a signer");
    });

    it("a signer that is not connected to a provider cannot read the chain", async function () {
      const offline = new EdmaClient(addresses, ethers.Wallet.createRandom());
      expect(offline.canWrite).to.equal(true);
      let message = "";
      await offline.latestBlockTimestamp().catch((e) => (message = e.message));
      expect(message).to.equal("the runner has no provider");
      await offline.pov.chainId().catch((e) => (message = e.message + " (chainId)"));
      expect(message).to.equal("the runner has no provider (chainId)");
    });
  });

  describe("order lifecycle", function () {
    const ORDER = id("PO-sdk-1");

    it("createOrder → fundOrder: order, milestones, locks and events", async function () {
      const created = await asOperator.createOrder(ORDER, f.supplier.address, h.CORRIDOR, h.PO_TOTAL, h.standardMilestones());
      expect(created.txHash).to.match(/^0x[0-9a-f]{64}$/);
      expect(created.blockNumber).to.be.a("number");
      expect(created.events.map((e) => `${e.contract}.${e.name}`)).to.deep.equal(["TradeSettlement.OrderCreated"]);
      expect(created.events[0].args).to.deep.equal({
        orderId: ORDER, supplier: f.supplier.address, corridorId: h.CORRIDOR, totalValue: h.PO_TOTAL, milestoneCount: 3n,
      });
      expect(await reader.orderCount()).to.equal(1n);

      let order = await reader.getOrder(ORDER);
      expect(order).to.deep.equal({
        supplier: f.supplier.address, corridorId: h.CORRIDOR, totalValue: h.PO_TOTAL, status: OrderStatus.CREATED,
        feesCharged: 0n, milestoneCount: 3, openCount: 3, paymentRef: ethers.ZeroHash,
      });
      expect(await reader.getMilestoneIds(ORDER)).to.deep.equal([h.ON_BOARD, h.CUSTOMS, h.ARRIVAL_QA]);
      expect(await reader.getMilestone(ORDER, h.CUSTOMS)).to.deep.equal({
        weightBps: 4000, schemaId: h.SCHEMA_CUSTOMS, status: MilestoneStatus.PENDING, frozen: false,
        amount: h.u(120000), recordId: ethers.ZeroHash, receiptId: ethers.ZeroHash,
      });
      expect((await reader.lockOf(ORDER, h.ON_BOARD)).state).to.equal(LockState.NONE);

      const fundedTx = await asOperator.fundOrder(ORDER, id("payment-1"));
      const names = fundedTx.events.map((e) => `${e.contract}.${e.name}`);
      expect(names.filter((n) => n === "EDSD.LockedMint").length).to.equal(3);
      expect(names).to.include("TradeSettlement.OrderFunded");
      order = await reader.getOrder(ORDER);
      expect(order.status).to.equal(OrderStatus.FUNDED);
      expect(order.paymentRef).to.equal(id("payment-1"));

      expect(await reader.balancesOf(f.supplier.address)).to.deep.equal({ total: h.PO_TOTAL, locked: h.PO_TOTAL, free: 0n });
      expect(await reader.lockedBalanceOf(f.supplier.address)).to.equal(h.PO_TOTAL);
      expect(await reader.freeBalanceOf(f.supplier.address)).to.equal(0n);
      const lock = await reader.lockOf(ORDER, h.ON_BOARD);
      expect(lock).to.deep.equal({ holder: f.supplier.address, amount: h.u(90000), state: LockState.LOCKED });
      expect(await reader.getLock(sdk.subjectOf(ORDER, h.ON_BOARD))).to.deep.equal(lock);
      expect(await reader.getLock(await f.settlement.subjectOf(ORDER, h.ON_BOARD))).to.deep.equal(lock);
      const totals = await reader.edsdTotals();
      expect(totals).to.deep.equal({
        totalSupply: h.PO_TOTAL, totalLocked: h.PO_TOTAL, totalRedeemed: 0n, totalReclaimed: 0n,
        pendingRedemptions: 0n, redemptionCount: 0n,
      });
    });

    it("claimFor builds the claim the contract builds; unknown milestone is an error", async function () {
      await funded(ORDER);
      const claim = await reader.claimFor(ORDER, h.ON_BOARD, id("pov"), id("fact"));
      expect(claim).to.deep.equal({
        appId: h.TRADE_APP, subject: await f.settlement.subjectOf(ORDER, h.ON_BOARD), schemaId: h.SCHEMA_ON_BOARD,
        povHash: id("pov"), factHash: id("fact"),
      });
      let message = "";
      await reader.claimFor(ORDER, id("NOPE"), id("pov"), id("fact")).catch((e) => (message = e.message));
      expect(message).to.contain("does not exist");
      await reader.quoteMilestoneFee(ORDER, id("NOPE")).catch((e) => (message = e.message));
      expect(message).to.contain("does not exist");
      expect(await reader.latestBlockTimestamp()).to.equal(await time.latest());
    });

    it("settle: ONE transaction verifies and releases; receipt, record, fee and balances agree with the chain", async function () {
      await funded(ORDER);
      const quote = await reader.quoteMilestoneFee(ORDER, h.ON_BOARD);
      // 30% of 300,000 = 90,000; 0.50% = 450; half to the treasury, half to the burn reserve.
      expect(quote).to.deep.equal({
        fee: h.u(450), treasuryShare: h.u(225), burnShare: h.u(225), trancheGross: h.u(90000), netToSupplier: h.u(89550),
      });
      const ev = await evidence(reader, ORDER, h.ON_BOARD);
      const sim = await asStranger.simulateSettle(ORDER, h.ON_BOARD, ev.povHash, ev.factHash, ev.attestations);
      expect(sim).to.include({ settled: true, outcome: Outcome.PASS, outcomeName: "PASS" });

      const before = await ethers.provider.getBlockNumber();
      const result = await asStranger.settle(ORDER, h.ON_BOARD, ev.povHash, ev.factHash, ev.attestations);
      expect(await ethers.provider.getBlockNumber()).to.equal(before + 1); // one transaction
      expect(result.blockNumber).to.equal(before + 1);
      expect(result).to.include({ settled: true, outcome: Outcome.PASS, outcomeName: "PASS", reason: "PASS" });
      expect(result.explanation).to.equal("the claim was verified and its record written");
      expect(result.receiptId).to.equal(sim.receiptId);
      expect(result.receiptId).to.equal(sdk.receiptIdOf(chainId, addresses.settlement, ORDER, h.ON_BOARD, 1n));
      expect(result.recordId).to.equal(sdk.recordIdOf(chainId, addresses.gate, h.TRADE_APP, ev.claim.subject, 1n));

      // The receipt the SDK returns is the contract's.
      const onChain = await f.settlement.getReceipt(result.receiptId);
      expect(result.receipt).to.deep.equal({
        receiptId: result.receiptId, recordId: result.recordId, orderId: ORDER, milestoneId: h.ON_BOARD,
        corridorId: h.CORRIDOR, povHash: ev.povHash, supplier: f.supplier.address, trancheGross: h.u(90000),
        fee: quote.fee, treasuryAmount: quote.treasuryShare, burnReserveAmount: quote.burnShare,
        netToSupplier: quote.netToSupplier, settledAt: Number(onChain.settledAt),
      });
      expect(onChain.fee).to.equal(quote.fee);
      expect(await reader.getReceipt(result.receiptId)).to.deep.equal(result.receipt);
      expect(await reader.receiptCount()).to.equal(1n);
      expect((await reader.getReceipt(id("unknown"))).settledAt).to.equal(0);

      // Events of the three contracts, decoded and attributed.
      const names = result.events.map((e) => `${e.contract}.${e.name}`);
      expect(names).to.include.members(["PoVGate.ClaimPassed", "EDSD.Released", "TradeSettlement.MilestoneSettled"]);
      const released = sdk.findEvent(result.events, "Released");
      expect(released.args).to.include({ gross: h.u(90000), feeTotal: h.u(450), net: h.u(89550) });

      // The record: eleven fields, the same as the gate's, with a hash that can be recomputed.
      const record = await reader.getRecord(result.recordId);
      const raw = await f.gate.getRecord(result.recordId);
      expect(record).to.deep.equal({
        recordId: result.recordId, appId: h.TRADE_APP, subject: ev.claim.subject, schemaId: h.SCHEMA_ON_BOARD,
        povHash: ev.povHash, factHash: ev.factHash, uniquenessKey: raw.uniquenessKey, attestorsHash: raw.attestorsHash,
        consumer: addresses.settlement, verifiedAt: Number(raw.verifiedAt), status: RecordStatus.VALID,
      });
      expect(Object.keys(record).length).to.equal(11);
      expect(record.uniquenessKey).to.equal(await reader.uniquenessKeyFor(h.SCHEMA_ON_BOARD, ev.factHash));
      expect(record.uniquenessKey).to.equal(await reader.uniquenessKeyFor(h.SCHEMA_ON_BOARD, ev.factHash, h.TRADE_APP));
      expect(await reader.isRecordValid(result.recordId)).to.equal(true);
      expect(await reader.getRecordAttestors(result.recordId)).to.deep.equal({
        attestors: [f.carrier.address], roles: [h.ROLE_CARRIER],
      });
      expect(record.attestorsHash).to.equal(sdk.attestorsHashOf([f.carrier.address], [h.ROLE_CARRIER]));

      // Money.
      expect(await reader.balancesOf(f.supplier.address)).to.deep.equal({
        total: h.PO_TOTAL - h.u(450), locked: h.u(210000), free: h.u(89550),
      });
      expect((await reader.balancesOf(f.treasury.address)).free).to.equal(h.u(225));
      expect((await reader.balancesOf(f.burnReserve.address)).free).to.equal(h.u(225));
      expect((await reader.lockOf(ORDER, h.ON_BOARD)).state).to.equal(LockState.RELEASED);
      const m = await reader.getMilestone(ORDER, h.ON_BOARD);
      expect(m).to.include({ status: MilestoneStatus.SETTLED, recordId: result.recordId, receiptId: result.receiptId });
      expect((await reader.getOrder(ORDER)).feesCharged).to.equal(h.u(450));
      expect(await reader.feeRecipients()).to.deep.equal({ treasury: f.treasury.address, burnReserve: f.burnReserve.address });
    });

    it("the whole order: three settlements complete it; two attestors for ARRIVAL_QA", async function () {
      await funded(ORDER);
      for (const milestone of [h.ON_BOARD, h.CUSTOMS, h.ARRIVAL_QA]) {
        const quote = await reader.quoteMilestoneFee(ORDER, milestone);
        const ev = await evidence(reader, ORDER, milestone);
        const result = await asStranger.settle(ORDER, milestone, ev.povHash, ev.factHash, ev.attestations);
        expect(result.settled, result.explanation).to.equal(true);
        expect(result.receipt.fee).to.equal(quote.fee);
        expect(result.receipt.netToSupplier).to.equal(quote.netToSupplier);
      }
      const order = await reader.getOrder(ORDER);
      expect(order.status).to.equal(OrderStatus.COMPLETED);
      expect(order.openCount).to.equal(0);
      expect(order.feesCharged).to.equal(h.u(1500)); // 0.50% of 300,000
      const lastRecord = (await reader.getMilestone(ORDER, h.ARRIVAL_QA)).recordId;
      expect(await reader.getRecordAttestors(lastRecord)).to.deep.equal({
        attestors: [f.qaLab.address, f.port.address], roles: [h.ROLE_QA_LAB, h.ROLE_PORT_AUTHORITY],
      });
    });

    it("setFrozen, cancelMilestone and cancelOrder", async function () {
      await funded(ORDER);
      const frozen = await asOperator.setFrozen(ORDER, h.ON_BOARD, true, "upstream evidence revoked");
      expect(frozen.events[0]).to.include({ contract: "TradeSettlement", name: "MilestoneFrozen" });
      expect(frozen.events[0].args.reason).to.equal("upstream evidence revoked");
      expect((await reader.getMilestone(ORDER, h.ON_BOARD)).frozen).to.equal(true);

      // A frozen milestone is rejected by TradeSettlement itself, as a recorded verdict.
      const ev = await evidence(reader, ORDER, h.ON_BOARD);
      const rejected = await asStranger.settle(ORDER, h.ON_BOARD, ev.povHash, ev.factHash, ev.attestations);
      expect(rejected).to.include({ settled: false, outcome: Outcome.FAIL_REVOKED, reason: "E_MILESTONE_FROZEN" });
      expect(rejected.explanation).to.contain("the milestone is frozen");
      await asOperator.setFrozen(ORDER, h.ON_BOARD, false, "cleared");

      const cancelled = await asOperator.cancelMilestone(ORDER, h.CUSTOMS, id("refund-1"));
      expect(cancelled.events.map((e) => `${e.contract}.${e.name}`)).to.include.members([
        "EDSD.Reclaimed", "TradeSettlement.MilestoneCancelled",
      ]);
      expect((await reader.getMilestone(ORDER, h.CUSTOMS)).status).to.equal(MilestoneStatus.CANCELLED);
      expect((await reader.lockOf(ORDER, h.CUSTOMS)).state).to.equal(LockState.RECLAIMED);
      expect((await reader.edsdTotals()).totalReclaimed).to.equal(h.u(120000));

      await asOperator.cancelOrder(ORDER, id("refund-2"));
      expect((await reader.getOrder(ORDER)).status).to.equal(OrderStatus.CANCELLED);
      expect(await reader.balancesOf(f.supplier.address)).to.deep.equal({ total: 0n, locked: 0n, free: 0n });
    });
  });

  describe("rejected claims are decoded, not thrown", function () {
    const ORDER = id("PO-sdk-rejects");

    beforeEach(async function () {
      await funded(ORDER);
    });

    async function expectRejected(ev, outcome, reason) {
      const before = await reader.balancesOf(f.supplier.address);
      const result = await asStranger.settle(ORDER, h.ON_BOARD, ev.povHash, ev.factHash, ev.attestations);
      expect(result.settled).to.equal(false);
      expect(result.outcome).to.equal(outcome);
      expect(result.outcomeName).to.equal(Outcome[outcome]);
      expect(result.reason).to.equal(reason);
      expect(result.explanation).to.equal(asStranger.describe(outcome, reason).explanation);
      expect(result.explanation).to.contain(sdk.REASONS[reason]);
      expect(result.receiptId).to.equal(ethers.ZeroHash);
      expect(result.recordId).to.equal(ethers.ZeroHash);
      expect(result.receipt).to.equal(undefined);
      // The gate's own event says the same.
      const failed = sdk.findEvent(result.events, "ClaimFailed", "PoVGate");
      expect(failed.args).to.include({ outcome: BigInt(outcome), reason });
      expect(sdk.findEvent(result.events, "SettlementRejected").args.reason).to.equal(reason);
      expect(await reader.balancesOf(f.supplier.address)).to.deep.equal(before);
      return result;
    }

    it("wrong signer: an address that is not an attestor → FAIL_SIG, E_ATTESTOR_UNKNOWN", async function () {
      const ev = await evidence(reader, ORDER, h.ON_BOARD, { signers: [[f.stranger, h.ROLE_CARRIER]] });
      const sim = await asStranger.simulateSettle(ORDER, h.ON_BOARD, ev.povHash, ev.factHash, ev.attestations);
      expect(sim).to.include({ settled: false, outcome: Outcome.FAIL_SIG, outcomeName: "FAIL_SIG", receiptId: ethers.ZeroHash });
      await expectRejected(ev, Outcome.FAIL_SIG, "E_ATTESTOR_UNKNOWN");
    });

    it("a signature by somebody else than the named attestor → FAIL_SIG, E_SIG_INVALID", async function () {
      const ev = await evidence(reader, ORDER, h.ON_BOARD);
      const forged = await evidence(reader, ORDER, h.ON_BOARD, { signers: [[f.attacker, h.ROLE_CARRIER]] });
      ev.attestations[0] = { ...ev.attestations[0], signature: forged.attestations[0].signature };
      expect(sdk.recoverAttestor(chainId, addresses.gate, ev.claim, ev.attestations[0])).to.equal(f.attacker.address);
      await expectRejected(ev, Outcome.FAIL_SIG, "E_SIG_INVALID");
    });

    it("the attestor signed other evidence than the one submitted → FAIL_SIG, E_SIG_INVALID", async function () {
      const ev = await evidence(reader, ORDER, h.ON_BOARD);
      await expectRejected({ ...ev, povHash: id("other evidence") }, Outcome.FAIL_SIG, "E_SIG_INVALID");
    });

    it("an attestor without the role → FAIL_SIG, E_ROLE_NOT_ASSIGNED", async function () {
      const ev = await evidence(reader, ORDER, h.ON_BOARD, { signers: [[f.broker, h.ROLE_CARRIER]] });
      await expectRejected(ev, Outcome.FAIL_SIG, "E_ROLE_NOT_ASSIGNED");
    });

    it("no attestations → FAIL_INCOMPLETE, E_INSUFFICIENT_ATTESTATIONS", async function () {
      const ev = await evidence(reader, ORDER, h.ON_BOARD, { signers: [] });
      await expectRejected(ev, Outcome.FAIL_INCOMPLETE, "E_INSUFFICIENT_ATTESTATIONS");
    });

    it("expired and stale attestations → FAIL_STALE", async function () {
      const t = await time.latest();
      const expired = await evidence(reader, ORDER, h.ON_BOARD, { issuedAt: t - 100, ttlSeconds: 50 });
      await expectRejected(expired, Outcome.FAIL_STALE, "E_EXPIRED_ATTESTATION");
      const stale = await evidence(reader, ORDER, h.ON_BOARD, { issuedAt: t - h.MAX_AGE_ON_BOARD - 100, ttlSeconds: 1_000_000 });
      await expectRejected(stale, Outcome.FAIL_STALE, "E_STALE_ATTESTATION");
      const future = await evidence(reader, ORDER, h.ON_BOARD, { issuedAt: t + 10_000 });
      await expectRejected(future, Outcome.FAIL_STALE, "E_NOT_YET_VALID");
    });

    it("a suspended attestor → FAIL_REVOKED, E_ATTESTOR_NOT_ACTIVE", async function () {
      await f.registry.connect(f.appOwner).setAttestorStatus(h.TRADE_APP, f.carrier.address, h.AttestorStatus.SUSPENDED, "audit");
      await expectRejected(await evidence(reader, ORDER, h.ON_BOARD), Outcome.FAIL_REVOKED, "E_ATTESTOR_NOT_ACTIVE");
    });

    it("the same bill of lading for a second order → FAIL_DUPLICATE, E_FACT_ALREADY_CLAIMED", async function () {
      const first = await evidence(reader, ORDER, h.ON_BOARD, { factHash: id("shared-bol") });
      expect((await asStranger.settle(ORDER, h.ON_BOARD, first.povHash, first.factHash, first.attestations)).settled).to.equal(true);
      const ORDER_2 = id("PO-sdk-rejects-2");
      await funded(ORDER_2);
      const second = await evidence(reader, ORDER_2, h.ON_BOARD, { factHash: id("shared-bol") });
      const result = await asStranger.settle(ORDER_2, h.ON_BOARD, second.povHash, second.factHash, second.attestations);
      expect(result).to.include({ settled: false, outcome: Outcome.FAIL_DUPLICATE, reason: "E_FACT_ALREADY_CLAIMED" });
      expect(result.explanation).to.contain("one-claim");
    });

    it("fact type no longer allowed for the application → FAIL_INCOMPLETE, E_FACT_TYPE_NOT_ALLOWED", async function () {
      await f.registry.connect(f.admin).setFactTypeApplication(h.FACT_BOL, h.TRADE_APP, false);
      await expectRejected(await evidence(reader, ORDER, h.ON_BOARD), Outcome.FAIL_INCOMPLETE, "E_FACT_TYPE_NOT_ALLOWED");
    });

    it("an order that is not funded → FAIL_PENDING_FUNDS, E_ORDER_NOT_FUNDED (no gate verdict)", async function () {
      const UNFUNDED = id("PO-sdk-unfunded");
      await asOperator.createOrder(UNFUNDED, f.supplier.address, h.CORRIDOR, h.PO_TOTAL, h.standardMilestones());
      const ev = await evidence(reader, UNFUNDED, h.ON_BOARD);
      const result = await asStranger.settle(UNFUNDED, h.ON_BOARD, ev.povHash, ev.factHash, ev.attestations);
      expect(result).to.include({
        settled: false, outcome: Outcome.FAIL_PENDING_FUNDS, outcomeName: "FAIL_PENDING_FUNDS", reason: "E_ORDER_NOT_FUNDED",
      });
      expect(sdk.findEvent(result.events, "ClaimFailed")).to.equal(undefined);
    });
  });

  describe("caller errors revert and are decoded", function () {
    const ORDER = id("PO-sdk-errors");

    it("createOrder: not the operator, weights, total too large, duplicate order", async function () {
      const role = await f.settlement.OPERATOR_ROLE();
      let e = await revertOf(() => asStranger.createOrder(ORDER, f.supplier.address, h.CORRIDOR, h.PO_TOTAL, h.standardMilestones()));
      expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");
      expect(e.errorArgs).to.deep.equal({ account: f.stranger.address, neededRole: role });
      expect(e.method).to.equal("TradeSettlement.createOrder");
      expect(e.message).to.contain("TradeSettlement.createOrder reverted: AccessControlUnauthorizedAccount(");

      const half = [{ milestoneId: h.ON_BOARD, weightBps: 5000, schemaId: h.SCHEMA_ON_BOARD }];
      e = await revertOf(() => asOperator.createOrder(ORDER, f.supplier.address, h.CORRIDOR, h.PO_TOTAL, half));
      expect(e.errorName).to.equal("WeightsNotHundredPercent");
      expect(e.errorArgs).to.deep.equal({ sumBps: 5000n });

      const tooLarge = 2n ** 160n;
      e = await revertOf(() => asOperator.createOrder(ORDER, f.supplier.address, h.CORRIDOR, tooLarge, h.standardMilestones()));
      expect(e.errorName).to.equal("TotalValueTooLarge");
      expect(e.errorArgs).to.deep.equal({ totalValue: tooLarge });

      await asOperator.createOrder(ORDER, f.supplier.address, h.CORRIDOR, h.PO_TOTAL, h.standardMilestones());
      e = await revertOf(() => asOperator.createOrder(ORDER, f.supplier.address, h.CORRIDOR, h.PO_TOTAL, h.standardMilestones()));
      expect(e.errorName).to.equal("OrderExists");
      expect(e.errorArgs).to.deep.equal({ orderId: ORDER });
      expect(e.decoded.contracts).to.deep.equal(["TradeSettlement"]);
    });

    it("settle: unknown order, unknown milestone, already settled, cancelled order", async function () {
      let e = await revertOf(() => asStranger.settle(id("PO-none"), h.ON_BOARD, id("p"), id("f"), []));
      expect(e.errorName).to.equal("OrderNotFound");
      await funded(ORDER);
      e = await revertOf(() => asStranger.settle(ORDER, id("NOPE"), id("p"), id("f"), []));
      expect(e.errorName).to.equal("MilestoneNotFound");
      expect(e.errorArgs).to.deep.equal({ orderId: ORDER, milestoneId: id("NOPE") });

      const ev = await evidence(reader, ORDER, h.ON_BOARD);
      await asStranger.settle(ORDER, h.ON_BOARD, ev.povHash, ev.factHash, ev.attestations);
      e = await revertOf(() => asStranger.settle(ORDER, h.ON_BOARD, ev.povHash, ev.factHash, ev.attestations));
      expect(e.errorName).to.equal("MilestoneNotPending");
      expect(e.errorArgs).to.deep.equal({ orderId: ORDER, milestoneId: h.ON_BOARD, status: BigInt(MilestoneStatus.SETTLED) });
      // The simulation reverts the same way.
      e = await revertOf(() => asStranger.simulateSettle(ORDER, h.ON_BOARD, ev.povHash, ev.factHash, ev.attestations));
      expect(e.errorName).to.equal("MilestoneNotPending");

      await asOperator.cancelOrder(ORDER, id("refund"));
      e = await revertOf(() => asStranger.settle(ORDER, h.CUSTOMS, id("p"), id("f"), []));
      expect(e.errorName).to.equal("OrderIsCancelled");
      e = await revertOf(() => asOperator.fundOrder(ORDER, id("p")));
      expect(e.errorName).to.equal("OrderNotCreated");
      expect(e.errorArgs.status).to.equal(BigInt(OrderStatus.CANCELLED));
    });

    it("a revert of a view is decoded too", async function () {
      const e = await revertOf(() => reader.uniquenessKeyFor(id("no such schema"), id("fact")));
      expect(e.errorName).to.equal("SchemaNotFound");
      expect(e.method).to.equal("PoVGate.uniquenessKeyFor");
      expect(e.errorArgs).to.deep.equal({ appId: h.TRADE_APP, schemaId: id("no such schema") });
    });

    it("an error that is not a revert is passed through unchanged", async function () {
      let caught;
      await asOperator.fundOrder("not-a-bytes32", id("p")).catch((e) => (caught = e));
      expect(caught).to.be.instanceOf(Error);
      expect(caught).to.not.be.instanceOf(sdk.EdmaRevertError);
    });
  });

  describe("pause state", function () {
    const ORDER = id("PO-sdk-pause");

    beforeEach(async function () {
      await funded(ORDER);
    });

    it("pauseState reports the three contracts independently", async function () {
      expect(await reader.pauseState()).to.deep.equal({ settlement: false, edsd: false, gate: false });
      await asGuardian.pauseSettlement();
      expect(await reader.pauseState()).to.deep.equal({ settlement: true, edsd: false, gate: false });
      await asGuardian.pauseEdsd();
      await asGuardian.pov.pause();
      expect(await reader.pauseState()).to.deep.equal({ settlement: true, edsd: true, gate: true });
      expect(await reader.pov.paused()).to.equal(true);
      await asAdmin.unpauseSettlement();
      await asAdmin.unpauseEdsd();
      await asAdmin.pov.unpause();
      expect(await reader.pauseState()).to.deep.equal({ settlement: false, edsd: false, gate: false });
    });

    it("TradeSettlement paused: createOrder, fundOrder and settle revert EnforcedPause; unwinding still works", async function () {
      const paused = await asGuardian.pauseSettlement();
      expect(paused.events[0]).to.include({ contract: "TradeSettlement", name: "Paused" });
      const ev = await evidence(reader, ORDER, h.ON_BOARD);
      for (const call of [
        () => asStranger.settle(ORDER, h.ON_BOARD, ev.povHash, ev.factHash, ev.attestations),
        () => asStranger.simulateSettle(ORDER, h.ON_BOARD, ev.povHash, ev.factHash, ev.attestations),
        () => asOperator.createOrder(id("PO-new"), f.supplier.address, h.CORRIDOR, h.PO_TOTAL, h.standardMilestones()),
        () => asOperator.fundOrder(id("PO-new"), id("p")),
      ]) {
        const e = await revertOf(call);
        expect(e.errorName).to.equal("EnforcedPause");
        expect(e.decoded.contracts).to.include("TradeSettlement");
      }
      await asOperator.setFrozen(ORDER, h.ON_BOARD, true, "incident");
      await asOperator.cancelMilestone(ORDER, h.CUSTOMS, id("refund"));
      await asOperator.cancelOrder(ORDER, id("refund"));
      expect((await reader.getOrder(ORDER)).status).to.equal(OrderStatus.CANCELLED);

      // The pauser cannot unpause; a stranger cannot pause.
      let e = await revertOf(() => asGuardian.unpauseSettlement());
      expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");
      await asAdmin.unpauseSettlement();
      e = await revertOf(() => asStranger.pauseSettlement());
      expect(e.errorArgs).to.deep.equal({ account: f.stranger.address, neededRole: await f.settlement.PAUSER_ROLE() });
      e = await revertOf(() => asAdmin.unpauseSettlement());
      expect(e.errorName).to.equal("ExpectedPause");
    });

    it("gate paused: settle reverts GatePaused (nothing settled, nothing recorded); resumes after unpause", async function () {
      await asGuardian.pov.pause();
      const ev = await evidence(reader, ORDER, h.ON_BOARD);
      const e = await revertOf(() => asStranger.settle(ORDER, h.ON_BOARD, ev.povHash, ev.factHash, ev.attestations));
      expect(e.errorName).to.equal("GatePaused");
      expect(e.decoded.contracts).to.deep.equal(["PoVGate"]);
      expect(e.message).to.equal("TradeSettlement.settle reverted: GatePaused()");
      expect((await reader.getMilestone(ORDER, h.ON_BOARD)).status).to.equal(MilestoneStatus.PENDING);
      await asAdmin.pov.unpause();
      const fresh = await evidence(reader, ORDER, h.ON_BOARD);
      expect((await asStranger.settle(ORDER, h.ON_BOARD, fresh.povHash, fresh.factHash, fresh.attestations)).settled).to.equal(true);
    });

    it("EDSD paused: settle, transfer and requestRedemption revert EnforcedPause; cancel and rejectRedemption work", async function () {
      const ev = await evidence(reader, ORDER, h.ON_BOARD);
      await asStranger.settle(ORDER, h.ON_BOARD, ev.povHash, ev.factHash, ev.attestations);
      const { redemptionId } = await asSupplier.requestRedemption(h.u(1000), id("iban-1"));
      await f.edsd.connect(f.admin).grantRole(await f.edsd.REDEEMER_ROLE(), f.operator.address);

      await asGuardian.pauseEdsd();
      const ev2 = await evidence(reader, ORDER, h.CUSTOMS);
      for (const call of [
        () => asStranger.settle(ORDER, h.CUSTOMS, ev2.povHash, ev2.factHash, ev2.attestations),
        () => asSupplier.transfer(f.recipient.address, 1n),
        () => asSupplier.requestRedemption(1n, id("iban-2")),
        () => asOperator.settleRedemption(redemptionId),
      ]) {
        const e = await revertOf(call);
        expect(e.errorName).to.equal("EnforcedPause");
      }
      expect((await reader.getMilestone(ORDER, h.CUSTOMS)).status).to.equal(MilestoneStatus.PENDING);

      // Unwinding during the incident.
      const rejected = await asOperator.rejectRedemption(redemptionId, "incident");
      expect(sdk.findEvent(rejected.events, "RedemptionRejected").args.reason).to.equal("incident");
      await asOperator.cancelMilestone(ORDER, h.CUSTOMS, id("refund"));
      expect((await reader.lockOf(ORDER, h.CUSTOMS)).state).to.equal(LockState.RECLAIMED);

      const e = await revertOf(() => asGuardian.unpauseEdsd());
      expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");
      await asAdmin.unpauseEdsd();
      await asSupplier.transfer(f.recipient.address, 1n);
    });
  });

  describe("EDSD: transfers and redemption", function () {
    const ORDER = id("PO-sdk-edsd");

    beforeEach(async function () {
      await funded(ORDER);
      const ev = await evidence(reader, ORDER, h.ON_BOARD);
      await asStranger.settle(ORDER, h.ON_BOARD, ev.povHash, ev.factHash, ev.attestations);
      await f.edsd.connect(f.admin).grantRole(await f.edsd.REDEEMER_ROLE(), f.operator.address);
    });

    it("free EDSD transfers; locked EDSD does not", async function () {
      const tx = await asSupplier.transfer(f.recipient.address, h.u(550));
      expect(tx.events[0]).to.include({ contract: "EDSD", name: "Transfer" });
      expect(tx.events[0].args).to.deep.equal({ from: f.supplier.address, to: f.recipient.address, value: h.u(550) });
      expect(await reader.freeBalanceOf(f.recipient.address)).to.equal(h.u(550));
      expect(await reader.freeBalanceOf(f.supplier.address)).to.equal(h.u(89000));

      const e = await revertOf(() => asSupplier.transfer(f.recipient.address, h.u(89001)));
      expect(e.errorName).to.equal("InsufficientFreeBalance");
      expect(e.errorArgs).to.deep.equal({ holder: f.supplier.address, free: h.u(89000), needed: h.u(89001) });
    });

    it("requestRedemption → settleRedemption burns; → rejectRedemption returns", async function () {
      const first = await asSupplier.requestRedemption(h.u(10000), id("iban-1"));
      expect(first.redemptionId).to.equal(1n);
      expect(await reader.getRedemption(1n)).to.deep.equal({
        holder: f.supplier.address, amount: h.u(10000), payoutRef: id("iban-1"), state: RedemptionState.PENDING,
      });
      expect((await reader.edsdTotals()).pendingRedemptions).to.equal(h.u(10000));
      expect(await reader.freeBalanceOf(f.supplier.address)).to.equal(h.u(79550));

      const settled = await asOperator.settleRedemption(1n);
      expect(sdk.findEvent(settled.events, "RedemptionSettled").args).to.deep.equal({
        redemptionId: 1n, holder: f.supplier.address, amount: h.u(10000),
      });
      expect((await reader.getRedemption(1n)).state).to.equal(RedemptionState.SETTLED);
      let totals = await reader.edsdTotals();
      expect(totals.totalRedeemed).to.equal(h.u(10000));
      expect(totals.totalSupply).to.equal(h.PO_TOTAL - h.u(10000));

      const second = await asSupplier.requestRedemption(h.u(500), id("iban-2"));
      expect(second.redemptionId).to.equal(2n);
      await asOperator.rejectRedemption(2n, "KYC incomplete");
      expect((await reader.getRedemption(2n)).state).to.equal(RedemptionState.REJECTED);
      expect(await reader.freeBalanceOf(f.supplier.address)).to.equal(h.u(79550));
      totals = await reader.edsdTotals();
      expect(totals).to.include({ pendingRedemptions: 0n, redemptionCount: 2n });
      expect((await reader.getRedemption(99n)).state).to.equal(RedemptionState.NONE);
    });

    it("redemption failure paths are decoded", async function () {
      let e = await revertOf(() => asSupplier.requestRedemption(h.u(90000), id("iban")));
      expect(e.errorName).to.equal("InsufficientFreeBalance");
      e = await revertOf(() => asSupplier.requestRedemption(0n, id("iban")));
      expect(e.errorName).to.equal("ZeroAmount");
      await asSupplier.requestRedemption(h.u(1), id("iban"));
      e = await revertOf(() => asStranger.settleRedemption(1n));
      expect(e.errorArgs).to.deep.equal({ account: f.stranger.address, neededRole: await f.edsd.REDEEMER_ROLE() });
      await asOperator.settleRedemption(1n);
      e = await revertOf(() => asOperator.rejectRedemption(1n, "late"));
      expect(e.errorName).to.equal("RedemptionNotPending");
      expect(e.errorArgs).to.deep.equal({ redemptionId: 1n, state: BigInt(RedemptionState.SETTLED) });
    });
  });

  describe("fee quoting", function () {
    it("quoteFee equals FeeRouter.quote: rate, tranche cap, cumulative cap and the half-half split", async function () {
      const code = await f.feeRouter.FEE_MILESTONE();
      expect(await reader.milestoneFeeCode()).to.equal(code);
      const cases = [
        [h.u(90000), h.u(300000), 0n],            // plain 0.50%
        [h.u(2_000_000), h.u(4_000_000), 0n],      // above the first tranche cap
        [h.u(100000), h.u(300000), h.u(4400)],     // the cumulative cap (1.50% of the order) bites
        [h.u(100000), h.u(300000), h.u(4500)],     // nothing left under the cap
        [3n, 1000n, 0n],                           // rounding
      ];
      for (const [base, total, charged] of cases) {
        const [fee, treasuryShare, burnShare] = await f.feeRouter.quote(h.CORRIDOR, code, base, total, charged);
        const q = await reader.quoteFee(h.CORRIDOR, base, total, charged);
        expect(q).to.deep.equal({ fee, treasuryShare, burnShare });
        expect(q.treasuryShare + q.burnShare).to.equal(q.fee);
        expect(await reader.quoteFee(h.CORRIDOR, base, total, charged, code)).to.deep.equal(q);
      }
      expect((await reader.quoteFee(h.CORRIDOR, h.u(90000), h.u(300000))).fee).to.equal(h.u(450));
      expect((await reader.quoteFee(h.CORRIDOR, h.u(100000), h.u(300000), h.u(4400))).fee).to.equal(h.u(100));
    });

    it("effectiveFee follows a corridor override; an inactive fee code reverts decoded", async function () {
      expect(await reader.effectiveFee(h.CORRIDOR)).to.deep.equal({ rateBps: 50, cumulativeCapBps: 150, active: true });
      const code = await f.feeRouter.FEE_MILESTONE();
      await f.feeRouter.connect(f.admin).setCorridorOverride(h.CORRIDOR, code, 25, 100);
      expect(await reader.effectiveFee(h.CORRIDOR)).to.deep.equal({ rateBps: 25, cumulativeCapBps: 100, active: true });
      expect(await reader.effectiveFee(h.CORRIDOR, code)).to.deep.equal({ rateBps: 25, cumulativeCapBps: 100, active: true });
      expect((await reader.quoteFee(h.CORRIDOR, h.u(90000), h.u(300000))).fee).to.equal(h.u(225));
      expect((await reader.quoteFee(id("other corridor"), h.u(90000), h.u(300000))).fee).to.equal(h.u(450));

      const e = await revertOf(() => reader.quoteFee(h.CORRIDOR, 1n, 1n, 0n, id("NO_SUCH_FEE")));
      expect(e.errorName).to.equal("FeeCodeNotActive");
      expect(e.errorArgs).to.deep.equal({ feeCode: id("NO_SUCH_FEE") });
      expect(e.method).to.equal("FeeRouter.quote");
    });

    it("the fee charged by settle is the fee quoted, including under the cumulative cap", async function () {
      // One milestone of 100%: the tranche equals the order, so 0.50% applies once.
      const ORDER = id("PO-sdk-fee");
      await asOperator.createOrder(ORDER, f.supplier.address, h.CORRIDOR, h.u(2_000_000), [
        { milestoneId: h.ON_BOARD, weightBps: 10000, schemaId: h.SCHEMA_ON_BOARD },
      ]);
      await asOperator.fundOrder(ORDER, id("pay"));
      const quote = await reader.quoteMilestoneFee(ORDER, h.ON_BOARD);
      const [fee] = await f.feeRouter.quote(h.CORRIDOR, await f.feeRouter.FEE_MILESTONE(), h.u(2_000_000), h.u(2_000_000), 0n);
      expect(quote.fee).to.equal(fee);
      const ev = await evidence(reader, ORDER, h.ON_BOARD);
      const result = await asStranger.settle(ORDER, h.ON_BOARD, ev.povHash, ev.factHash, ev.attestations);
      expect(result.receipt.fee).to.equal(quote.fee);
      expect(result.receipt.treasuryAmount).to.equal(quote.treasuryShare);
      expect(result.receipt.burnReserveAmount).to.equal(quote.burnShare);
      expect(result.receipt.netToSupplier).to.equal(quote.netToSupplier);
    });
  });
});
