// @edma/sdk against real deployed contracts in the Hardhat network: the trade stream.
// EdmaClient (TradeSettlement, EDSD, FeeRouter) and its GateClient (`client.pov`): order
// lifecycle, settle in one transaction, EDSD locks and redemption, pause state, fee terms fixed
// at funding and fee quoting, role administration, simulated settlements with their E_* reason
// (every reason code, against the reason the mined transaction records), and the failure paths
// (rejected claims decoded, paused contracts, wrong signer, wrong consumer, wrong caller).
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
      // The client's signer is bound to its own TradeSettlement as consumer; opts.consumer signs for another one.
      const attestor = opts.consumer
        ? new AttestorSigner(signer, chainId, addresses.gate, opts.consumer)
        : await client.attestorSigner(signer);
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
      // A DeploymentKeyError naming the key, like every other client's fromDeployment (SDK 0.7.0).
      let e = null;
      try {
        EdmaClient.fromDeployment({ ...file, contracts: rest }, ethers.provider);
      } catch (error) {
        e = error;
      }
      expect(e).to.be.instanceOf(sdk.DeploymentKeyError);
      expect(e.key).to.equal("contracts.EDSD");
      expect(e.message).to.equal("deployment file has no contracts.EDSD: the EDSD contract (USDvf)");
      for (const [name, key] of [["TradeSettlement", "contracts.TradeSettlement"], ["PoVGate", "contracts.PoVGate"]]) {
        const { [name]: _gone, ...without } = file.contracts;
        expect(() => EdmaClient.fromDeployment({ ...file, contracts: without }, ethers.provider)).to.throw(sdk.DeploymentKeyError, key);
      }
      // no contracts section at all, and a zero address, are the same error
      expect(() => EdmaClient.fromDeployment({ ...file, contracts: undefined }, ethers.provider)).to.throw(sdk.DeploymentKeyError, "contracts.TradeSettlement");
      expect(() => EdmaClient.fromDeployment({ ...file, contracts: { ...file.contracts, PoVGate: ethers.ZeroAddress } }, ethers.provider)).to.throw(sdk.DeploymentKeyError, "contracts.PoVGate");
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
      expect(lock).to.deep.equal({
        controller: addresses.settlement, holder: f.supplier.address, amount: h.u(90000), state: LockState.LOCKED,
      });
      const lockId = await f.settlement.subjectOf(ORDER, h.ON_BOARD);
      expect(await reader.getLock(sdk.subjectOf(ORDER, h.ON_BOARD))).to.deep.equal(lock);
      expect(await reader.getLock(lockId)).to.deep.equal(lock);
      expect(await reader.getLock(lockId, addresses.settlement)).to.deep.equal(lock);
      // The chain's own answer, field by field.
      const raw = await f.edsd.getLock(addresses.settlement, lockId);
      expect(lock).to.deep.equal({ controller: raw.controller, holder: raw.holder, amount: raw.amount, state: Number(raw.state) });
      // Locks are per controller: the same id under another controller is an unrelated (here: absent) lock.
      expect(await reader.getLock(lockId, f.operator.address)).to.deep.equal({
        controller: ethers.ZeroAddress, holder: ethers.ZeroAddress, amount: 0n, state: LockState.NONE,
      });
      // LockedMint carries the controller.
      const minted = fundedTx.events.filter((e) => e.name === "LockedMint");
      expect(minted[0].args).to.deep.equal({
        lockId, holder: f.supplier.address, amount: h.u(90000), paymentRef: id("payment-1"), controller: addresses.settlement,
      });
      // OrderFeeTermsFixed: the terms every settlement of this order will use.
      expect(sdk.findEvent(fundedTx.events, "OrderFeeTermsFixed", "TradeSettlement").args).to.deep.equal({
        orderId: ORDER, rateBps: 50n, cumulativeCapBps: 150n,
      });
      const totals = await reader.edsdTotals();
      expect(totals).to.deep.equal({
        totalSupply: h.PO_TOTAL, totalLocked: h.PO_TOTAL, totalRedeemed: 0n, totalRedemptionFees: 0n, totalReclaimed: 0n,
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
        fee: h.u(450), treasuryShare: h.u(225), burnShare: h.u(225), rateBps: 50, cumulativeCapBps: 150,
        termsFrom: "order", trancheCap: await f.settlement.trancheFeeCapOf(ORDER, h.ON_BOARD),
        trancheGross: h.u(90000), netToSupplier: h.u(89550),
      });
      const ev = await evidence(reader, ORDER, h.ON_BOARD);
      expect(await reader.checkSignatures(ev.claim, ev.attestations)).to.deep.equal([true]);
      const sim = await asStranger.simulateSettle(ORDER, h.ON_BOARD, ev.povHash, ev.factHash, ev.attestations);
      expect(sim).to.include({ settled: true, outcome: Outcome.PASS, outcomeName: "PASS", reason: "PASS", reasonFrom: "gate" });
      expect(sim.blockNumber).to.equal(await ethers.provider.getBlockNumber());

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
      expect(released.args).to.include({
        gross: h.u(90000), feeTotal: h.u(450), net: h.u(89550), controller: addresses.settlement,
      });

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
      expect(sdk.findEvent(cancelled.events, "Reclaimed", "EDSD").args).to.include({
        amount: h.u(120000), refundRef: id("refund-1"), controller: addresses.settlement,
      });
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
      expect(sim).to.include({
        settled: false, outcome: Outcome.FAIL_SIG, outcomeName: "FAIL_SIG", reason: "E_ATTESTOR_UNKNOWN",
        reasonFrom: "gate", receiptId: ethers.ZeroHash,
      });
      await expectRejected(ev, Outcome.FAIL_SIG, "E_ATTESTOR_UNKNOWN");
    });

    it("a signature by somebody else than the named attestor → FAIL_SIG, E_SIG_INVALID", async function () {
      const ev = await evidence(reader, ORDER, h.ON_BOARD);
      const forged = await evidence(reader, ORDER, h.ON_BOARD, { signers: [[f.attacker, h.ROLE_CARRIER]] });
      ev.attestations[0] = { ...ev.attestations[0], signature: forged.attestations[0].signature };
      expect(sdk.recoverAttestor(chainId, addresses.gate, ev.claim, addresses.settlement, ev.attestations[0])).to.equal(
        f.attacker.address
      );
      expect(await reader.checkSignatures(ev.claim, ev.attestations)).to.deep.equal([false]);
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

    it("an attestation signed for ANOTHER consumer → FAIL_SIG, E_SIG_INVALID (and it is caught locally first)", async function () {
      const other = f.recipient.address;
      const ev = await evidence(reader, ORDER, h.ON_BOARD, { consumer: other });
      expect(ev.attestations[0].consumer).to.equal(other);
      // The digest signed is the gate's digest for THAT consumer, not for TradeSettlement.
      const a = ev.attestations[0];
      const forOther = await f.gate.attestationDigest(ev.claim, a.role, other, a.issuedAt, a.expiresAt);
      const forSettlement = await f.gate.attestationDigest(ev.claim, a.role, addresses.settlement, a.issuedAt, a.expiresAt);
      expect(ethers.recoverAddress(forOther, a.signature)).to.equal(f.carrier.address);
      expect(ethers.recoverAddress(forSettlement, a.signature)).to.not.equal(f.carrier.address);
      // Local check: not signed for this client's consumer.
      expect(await reader.checkSignatures(ev.claim, ev.attestations)).to.deep.equal([false]);
      expect(sdk.isSignedFor(chainId, addresses.gate, ev.claim, other, a)).to.equal(true);
      expect(sdk.isSignedFor(chainId, addresses.gate, ev.claim, addresses.settlement, a)).to.equal(false);
      expect(sdk.isSignedFor(chainId, addresses.gate, ev.claim, other, { ...a, signature: "0x1234" })).to.equal(false);

      const sim = await reader.simulateSettle(ORDER, h.ON_BOARD, ev.povHash, ev.factHash, ev.attestations);
      expect(sim).to.include({ settled: false, outcome: Outcome.FAIL_SIG, reason: "E_SIG_INVALID", reasonFrom: "gate" });
      await expectRejected(ev, Outcome.FAIL_SIG, "E_SIG_INVALID");

      // Even when that other address IS a consumer of the application, TradeSettlement cannot use
      // the signature; through the consumer it was made for, the very same attestation passes.
      await f.registry.connect(f.appOwner).setConsumer(h.TRADE_APP, other, true);
      await expectRejected(ev, Outcome.FAIL_SIG, "E_SIG_INVALID");
      const direct = await f.gate.connect(f.recipient).verify.staticCall(ev.claim, ev.attestations);
      expect(direct.outcome).to.equal(BigInt(Outcome.PASS));
    });

    it("there is no default consumer: a signer cannot be built, nor a digest computed, without one", async function () {
      expect(() => new AttestorSigner(f.carrier, chainId, addresses.gate)).to.throw("the consumer address is required");
      expect(() => new AttestorSigner(f.carrier, chainId, addresses.gate, "0x1234")).to.throw("the consumer address is required");
      expect(() => new AttestorSigner(f.carrier, chainId, addresses.gate, ethers.ZeroAddress)).to.throw(
        "the consumer cannot be the zero address"
      );
      const claim = await reader.claimFor(ORDER, h.ON_BOARD, id("p"), id("f"));
      expect(() => sdk.attestationDigest(chainId, addresses.gate, claim, h.ROLE_CARRIER, undefined, 1, 2)).to.throw(
        "the consumer address is required"
      );
      // The old six-argument call (issuedAt where the consumer now is) is refused, not mis-signed.
      expect(() => sdk.attestationDigest(chainId, addresses.gate, claim, h.ROLE_CARRIER, 1, 2)).to.throw(
        "the consumer address is required"
      );
      expect(() => sdk.recoverAttestor(chainId, addresses.gate, claim, { attestor: f.carrier.address })).to.throw(
        "the consumer address is required"
      );
      let message = "";
      await reader.pov.attestorSigner(f.carrier).catch((e) => (message = e.message));
      expect(message).to.contain("GateClient.attestorSigner: the consumer address is required");
      await reader.pov.attestationDigest(claim, h.ROLE_CARRIER, 1, 2).catch((e) => (message = e.message));
      expect(message).to.contain("GateClient.attestationDigest: the consumer address is required");
      // The trade client fills in its own TradeSettlement.
      expect(reader.consumer).to.equal(addresses.settlement);
      const signer = await reader.attestorSigner(f.carrier);
      expect(signer.consumer).to.equal(addresses.settlement);
      expect(signer.gateAddress).to.equal(addresses.gate);
      expect(signer.chainId).to.equal(chainId);
      expect((await reader.pov.attestorSigner(f.carrier, addresses.settlement)).consumer).to.equal(addresses.settlement);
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
      // (SDK 0.8.0: the market module declares OrderExists too, for createMarketOrder)
      expect(e.decoded.contracts).to.deep.equal(["TradeSettlement", "TradeSettlementMarket"]);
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
      // EDSD is reached only on a PASS: a claim the gate rejects is still answered (and recorded) as a
      // verdict while EDSD is paused, by the transaction and by the simulation alike.
      const bad = await evidence(reader, ORDER, h.CUSTOMS, { signers: [[f.stranger, h.ROLE_CUSTOMS_BROKER]] });
      const simulated = await reader.simulateSettle(ORDER, h.CUSTOMS, bad.povHash, bad.factHash, bad.attestations);
      expect(simulated).to.include({ settled: false, reason: "E_ATTESTOR_UNKNOWN" });
      const verdict = await asStranger.settle(ORDER, h.CUSTOMS, bad.povHash, bad.factHash, bad.attestations);
      expect(verdict).to.include({ settled: false, outcome: Outcome.FAIL_SIG, reason: "E_ATTESTOR_UNKNOWN" });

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
        holder: f.supplier.address, amount: h.u(10000), payoutRef: id("iban-1"), state: RedemptionState.PENDING, fee: 0n,
      });
      expect(first.fee).to.equal(0n); // no redemption fee by default (D-37)
      expect((await reader.edsdTotals()).pendingRedemptions).to.equal(h.u(10000));
      expect(await reader.freeBalanceOf(f.supplier.address)).to.equal(h.u(79550));

      const settled = await asOperator.settleRedemption(1n);
      expect(sdk.findEvent(settled.events, "RedemptionSettled").args).to.deep.equal({
        redemptionId: 1n, holder: f.supplier.address, burned: h.u(10000), fee: 0n,
      });
      expect([settled.burned, settled.fee]).to.deep.equal([h.u(10000), 0n]);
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

  describe("closed loop of USDvf (D-30): participants, transfersOpen, canReceive", function () {
    const ORDER = id("PO-sdk-closed");
    const PREDEPLOY_LAST = "0x42000000000000000000000000000000000007fF";
    const AFTER_PREDEPLOYS = "0x4200000000000000000000000000000000000800";

    it("views: transfersOpen, isParticipant, canReceive and closedLoopState equal the contract's", async function () {
      expect(await reader.transfersOpen()).to.equal(false);
      expect(await reader.transfersOpen()).to.equal(await f.edsd.transfersOpen());
      for (const who of [f.supplier, f.supplier2, f.recipient, f.treasury, f.burnReserve, f.stranger, f.operator, f.attacker]) {
        const onChain = await f.edsd.isParticipant(who.address);
        expect(await reader.isParticipant(who.address)).to.equal(onChain);
        expect(await reader.canReceive(who.address)).to.equal(onChain); // closed: canReceive = isParticipant
      }
      expect(await reader.isParticipant(f.supplier.address)).to.equal(true);
      expect(await reader.isParticipant(f.stranger.address)).to.equal(false);
      expect(await reader.closedLoopState([f.supplier.address, f.stranger.address.toLowerCase()])).to.deep.equal({
        transfersOpen: false,
        accounts: [
          { account: f.supplier.address, isParticipant: true, canReceive: true },
          { account: f.stranger.address, isParticipant: false, canReceive: false },
        ],
      });
      expect(await reader.closedLoopState()).to.deep.equal({ transfersOpen: false, accounts: [] });
    });

    it("admitParticipant(s) / removeParticipant(s): ParticipantSet decoded, idempotent, default admin only", async function () {
      let tx = await asAdmin.admitParticipant(f.stranger.address);
      expect(tx.events).to.have.length(1);
      expect(tx.events[0]).to.include({ contract: "EDSD", name: "ParticipantSet", signature: "ParticipantSet(address,bool)" });
      expect(tx.events[0].args).to.deep.equal({ account: f.stranger.address, admitted: true });
      expect(await reader.isParticipant(f.stranger.address)).to.equal(true);
      expect(await reader.canReceive(f.stranger.address)).to.equal(true);
      // Idempotent: no event the second time.
      expect((await asAdmin.admitParticipant(f.stranger.address)).events).to.deep.equal([]);

      tx = await asAdmin.admitParticipants([f.attacker.address, f.stranger.address, f.operator.address]);
      expect(tx.events.map((e) => [e.name, e.args.account, e.args.admitted])).to.deep.equal([
        ["ParticipantSet", f.attacker.address, true],
        ["ParticipantSet", f.operator.address, true],
      ]);

      tx = await asAdmin.removeParticipant(f.stranger.address);
      expect(tx.events[0].args).to.deep.equal({ account: f.stranger.address, admitted: false });
      expect((await asAdmin.removeParticipant(f.stranger.address)).events).to.deep.equal([]);
      tx = await asAdmin.removeParticipants([f.attacker.address, f.operator.address]);
      expect(tx.events.map((e) => [e.name, e.args.account, e.args.admitted])).to.deep.equal([
        ["ParticipantSet", f.attacker.address, false],
        ["ParticipantSet", f.operator.address, false],
      ]);
      expect((await reader.closedLoopState([f.stranger.address, f.attacker.address, f.operator.address])).accounts.map((a) => a.isParticipant))
        .to.deep.equal([false, false, false]);

      // Only the default admin.
      for (const call of [
        () => asStranger.admitParticipant(f.stranger.address),
        () => asStranger.admitParticipants([f.stranger.address]),
        () => asOperator.removeParticipant(f.supplier.address),
        () => asOperator.removeParticipants([f.supplier.address]),
        () => asGuardian.openTransfers(),
      ]) {
        const e = await revertOf(call);
        expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");
        expect(e.method).to.match(/^EDSD\./);
      }
      // The read-only client says it needs a signer.
      let thrown;
      try {
        await reader.admitParticipant(f.stranger.address);
      } catch (e) {
        thrown = e;
      }
      expect(thrown.message).to.contain("EDSD.admitParticipant needs a signer");
    });

    it("ParticipantNotAllowed: zero, the EDSD contract, every OP Stack predeploy — decoded with its sentence; canBeParticipant agrees", async function () {
      const refused = [ethers.ZeroAddress, addresses.edsd, sdk.OP_STACK_PREDEPLOY_FIRST, sdk.L2_STANDARD_BRIDGE, sdk.L2_CROSS_DOMAIN_MESSENGER, PREDEPLOY_LAST];
      for (const account of refused) {
        expect(sdk.canBeParticipant(account, addresses.edsd), account).to.equal(false);
        const e = await revertOf(() => asAdmin.admitParticipant(account));
        expect(e.errorName).to.equal("ParticipantNotAllowed");
        expect(e.errorArgs).to.deep.equal({ account: ethers.getAddress(account) });
        expect(e.decoded.explanation).to.equal(sdk.ERROR_EXPLANATIONS.ParticipantNotAllowed);
        expect(e.message).to.contain("OP Stack predeploy");
      }
      // All or nothing: one refused account in a batch admits nobody.
      const batch = await revertOf(() => asAdmin.admitParticipants([f.stranger.address, sdk.L2_STANDARD_BRIDGE]));
      expect(batch.errorName).to.equal("ParticipantNotAllowed");
      expect(await reader.isParticipant(f.stranger.address)).to.equal(false);
      // Just past the predeploy range: an ordinary address.
      expect(sdk.OP_STACK_PREDEPLOY_LAST).to.equal(PREDEPLOY_LAST);
      expect(sdk.canBeParticipant(AFTER_PREDEPLOYS, addresses.edsd)).to.equal(true);
      expect(sdk.canBeParticipant(f.stranger.address)).to.equal(true);
      expect(sdk.canBeParticipant(addresses.edsd)).to.equal(true); // without the token's address it cannot know
      await asAdmin.admitParticipant(AFTER_PREDEPLOYS);
      expect(await reader.isParticipant(AFTER_PREDEPLOYS)).to.equal(true);
    });

    it("closed: a transfer to an outsider reverts RecipientNotParticipant, decoded with its sentence; checkTransfer names it before sending", async function () {
      await funded(ORDER);
      const ev = await evidence(reader, ORDER, h.ON_BOARD);
      await asStranger.settle(ORDER, h.ON_BOARD, ev.povHash, ev.factHash, ev.attestations);

      const e = await revertOf(() => asSupplier.transfer(f.stranger.address, h.u(1)));
      expect(e.method).to.equal("EDSD.transfer");
      expect(e.errorName).to.equal("RecipientNotParticipant");
      expect(e.errorArgs).to.deep.equal({ account: f.stranger.address });
      expect(e.decoded.signature).to.equal("RecipientNotParticipant(address)");
      expect(e.decoded.contracts).to.deep.equal(["EDSD"]);
      expect(e.decoded.explanation).to.equal(sdk.ERROR_EXPLANATIONS.RecipientNotParticipant);
      expect(e.decoded.message).to.equal(`RecipientNotParticipant(account=${f.stranger.address}): ${sdk.ERROR_EXPLANATIONS.RecipientNotParticipant}`);
      expect(sdk.isRevert(e, "RecipientNotParticipant")).to.equal(true);
      expect(sdk.explainError("RecipientNotParticipant")).to.contain("openTransfers");
      expect(sdk.explainError("GatePaused")).to.equal(undefined);
      // Errors without a sentence keep their plain message.
      expect(sdk.decodeErrorData(f.edsd.interface.encodeErrorResult("ZeroAmount", [])).message).to.equal("ZeroAmount()");
      expect(sdk.decodeErrorData(f.edsd.interface.encodeErrorResult("ZeroAmount", [])).explanation).to.equal(undefined);

      // The preflight: simulated as the supplier, and from the views alone.
      const check = await asSupplier.checkTransfer(f.stranger.address, h.u(1));
      expect(check).to.include({ ok: false, errorName: "RecipientNotParticipant", simulated: true, from: f.supplier.address });
      expect(check.simulationError.args).to.deep.equal({ account: f.stranger.address });
      expect(check.reason).to.contain("is not a participant");
      expect(check.problems[0].errorName).to.equal("RecipientNotParticipant");
      expect(await reader.checkTransfer(f.stranger.address, h.u(1), f.supplier.address)).to.deep.equal(check);
      const views = await reader.checkTransfer(f.stranger.address, h.u(1));
      expect(views).to.include({ ok: false, simulated: false, errorName: "RecipientNotParticipant", from: null });
      // Two problems at once: not a participant AND more than the free balance.
      const both = await asSupplier.checkTransfer(f.stranger.address, h.u(1_000_000));
      expect(both.problems.map((p) => p.errorName)).to.deep.equal(["RecipientNotParticipant", "InsufficientFreeBalance"]);
      expect(both.errorName).to.equal("RecipientNotParticipant");
      // To a participant: fine.
      expect(await asSupplier.checkTransfer(f.recipient.address, h.u(1))).to.include({ ok: true, errorName: "", simulated: true });
      // Paused: the pause comes first, as in the token.
      await asGuardian.pauseEdsd();
      expect((await asSupplier.checkTransfer(f.stranger.address, h.u(1))).problems.map((p) => p.errorName))
        .to.deep.equal(["EnforcedPause", "RecipientNotParticipant"]);
      expect((await asSupplier.checkTransfer(f.stranger.address, h.u(1))).errorName).to.equal("EnforcedPause");
    });

    it("closed: the sender is never checked — a removed participant still sends to a participant and redeems", async function () {
      await funded(ORDER);
      const ev = await evidence(reader, ORDER, h.ON_BOARD);
      await asStranger.settle(ORDER, h.ON_BOARD, ev.povHash, ev.factHash, ev.attestations);
      await asAdmin.removeParticipant(f.supplier.address);
      expect(await reader.canReceive(f.supplier.address)).to.equal(false);
      expect((await asSupplier.checkTransfer(f.recipient.address, h.u(5))).ok).to.equal(true);
      await asSupplier.transfer(f.recipient.address, h.u(5));
      // Redemption escrow and the return of a rejected redemption are exempt.
      await f.edsd.connect(f.admin).grantRole(await f.edsd.REDEEMER_ROLE(), f.operator.address);
      const r = await asSupplier.requestRedemption(h.u(10), id("iban"));
      const before = await reader.freeBalanceOf(f.supplier.address);
      await asOperator.rejectRedemption(r.redemptionId, "test");
      expect(await reader.freeBalanceOf(f.supplier.address)).to.equal(before + h.u(10));
      // But nothing can come back to it.
      const e = await revertOf(() => new EdmaClient(addresses, f.recipient).transfer(f.supplier.address, h.u(1)));
      expect(e.errorName).to.equal("RecipientNotParticipant");
    });

    it("closed: funding an order whose supplier is not a participant reverts RecipientNotParticipant (the lock is minted to it)", async function () {
      const other = id("PO-sdk-outsider");
      await asOperator.createOrder(other, f.stranger.address, h.CORRIDOR, h.PO_TOTAL, h.standardMilestones());
      const e = await revertOf(() => asOperator.fundOrder(other, id("pay")));
      expect(e.method).to.equal("TradeSettlement.fundOrder");
      expect(e.errorName).to.equal("RecipientNotParticipant");
      expect(e.errorArgs).to.deep.equal({ account: f.stranger.address });
      await asAdmin.admitParticipant(f.stranger.address);
      await asOperator.fundOrder(other, id("pay"));
      expect((await reader.balancesOf(f.stranger.address)).locked).to.equal(h.PO_TOTAL);
    });

    it("open: openTransfers is one-way (TransfersOpened, then TransfersAlreadyOpen); anyone can receive", async function () {
      await funded(ORDER);
      const ev = await evidence(reader, ORDER, h.ON_BOARD);
      await asStranger.settle(ORDER, h.ON_BOARD, ev.povHash, ev.factHash, ev.attestations);

      const opened = await asAdmin.openTransfers();
      expect(opened.events).to.have.length(1);
      expect(opened.events[0]).to.include({ contract: "EDSD", name: "TransfersOpened", signature: "TransfersOpened(address)" });
      expect(opened.events[0].args).to.deep.equal({ by: f.admin.address });
      expect(await reader.transfersOpen()).to.equal(true);
      expect(await reader.isParticipant(f.stranger.address)).to.equal(false);
      expect(await reader.canReceive(f.stranger.address)).to.equal(true); // the list is no longer read
      expect(await reader.closedLoopState([f.stranger.address])).to.deep.equal({
        transfersOpen: true,
        accounts: [{ account: f.stranger.address, isParticipant: false, canReceive: true }],
      });
      expect(await asSupplier.checkTransfer(f.stranger.address, h.u(3))).to.include({ ok: true, simulated: true });
      const tx = await asSupplier.transfer(f.stranger.address, h.u(3));
      expect(tx.events[0].args).to.deep.equal({ from: f.supplier.address, to: f.stranger.address, value: h.u(3) });

      const again = await revertOf(() => asAdmin.openTransfers());
      expect(again.errorName).to.equal("TransfersAlreadyOpen");
      expect(again.decoded.explanation).to.equal(sdk.ERROR_EXPLANATIONS.TransfersAlreadyOpen);
      expect(again.message).to.contain("one-way");
      // The list can still be kept (it no longer matters).
      expect((await asAdmin.admitParticipant(f.stranger.address)).events[0].name).to.equal("ParticipantSet");
    });

    it("works while paused; the decoder knows the new events and errors by signature", async function () {
      await asGuardian.pauseEdsd();
      await asAdmin.openTransfers();
      expect(await reader.transfersOpen()).to.equal(true);
      expect(sdk.eventSignatures("EDSD")).to.include.members(["ParticipantSet(address,bool)", "TransfersOpened(address)"]);
      expect(sdk.knownErrorSignatures()).to.include.members([
        "RecipientNotParticipant(address)", "ParticipantNotAllowed(address)", "TransfersAlreadyOpen()",
      ]);
      // A raw log, decoded without an address book.
      const iface = f.edsd.interface;
      const log = iface.encodeEventLog("ParticipantSet", [f.stranger.address, true]);
      const decoded = sdk.decodeLog({ address: addresses.edsd, topics: log.topics, data: log.data }, "EDSD");
      expect(decoded).to.include({ name: "ParticipantSet", contract: "EDSD" });
      expect(decoded.args).to.deep.equal({ account: f.stranger.address, admitted: true });
    });
  });

  describe("simulateSettle: the outcome AND its reason, for every reason code", function () {
    const ORDER = id("PO-sdk-sim");
    const ORDER_2 = id("PO-sdk-sim-2");

    beforeEach(async function () {
      await funded(ORDER);
    });

    // One scenario per reason code a settlement can end with. Each returns what to submit.
    const scenarios = {
      E_SCHEMA_NOT_FOUND: async () => {
        await f.registry.connect(f.appOwner).deactivateSchema(h.TRADE_APP, h.SCHEMA_ON_BOARD);
        return { ev: await evidence(reader, ORDER, h.ON_BOARD) };
      },
      E_FACT_TYPE_NOT_ALLOWED: async () => {
        await f.registry.connect(f.admin).setFactTypeApplication(h.FACT_BOL, h.TRADE_APP, false);
        return { ev: await evidence(reader, ORDER, h.ON_BOARD) };
      },
      E_INSUFFICIENT_ATTESTATIONS: async () => ({ ev: await evidence(reader, ORDER, h.ON_BOARD, { signers: [] }) }),
      E_SIG_INVALID: async () => {
        const ev = await evidence(reader, ORDER, h.ON_BOARD);
        return { ev: { ...ev, povHash: id("other evidence") } };
      },
      E_ATTESTOR_UNKNOWN: async () => ({
        ev: await evidence(reader, ORDER, h.ON_BOARD, { signers: [[f.stranger, h.ROLE_CARRIER]] }),
      }),
      E_ATTESTOR_NOT_NETWORK_APPROVED: async () => {
        await f.registry.connect(f.admin).setFactTypeAttestor(h.FACT_BOL, f.carrier.address, false);
        return { ev: await evidence(reader, ORDER, h.ON_BOARD) };
      },
      E_ATTESTOR_NOT_ACTIVE: async () => {
        await f.registry.connect(f.appOwner).setAttestorStatus(h.TRADE_APP, f.carrier.address, h.AttestorStatus.SUSPENDED, "audit");
        return { ev: await evidence(reader, ORDER, h.ON_BOARD) };
      },
      E_ROLE_NOT_ASSIGNED: async () => ({
        ev: await evidence(reader, ORDER, h.ON_BOARD, { signers: [[f.broker, h.ROLE_CARRIER]] }),
      }),
      E_NOT_YET_VALID: async () => ({
        ev: await evidence(reader, ORDER, h.ON_BOARD, { issuedAt: (await time.latest()) + 10_000 }),
      }),
      E_EXPIRED_ATTESTATION: async () => ({
        ev: await evidence(reader, ORDER, h.ON_BOARD, { issuedAt: (await time.latest()) - 100, ttlSeconds: 50 }),
      }),
      E_STALE_ATTESTATION: async () => ({
        ev: await evidence(reader, ORDER, h.ON_BOARD, {
          issuedAt: (await time.latest()) - h.MAX_AGE_ON_BOARD - 100, ttlSeconds: 1_000_000,
        }),
      }),
      E_SIGNED_WHILE_INACTIVE: async () => {
        // Signed (dated) before the key's current active period began: suspended network-wide,
        // then the suspension lifted (an application's own suspension cannot be undone).
        const issuedAt = await time.latest();
        const registry = f.registry.connect(f.admin);
        await registry.setNetworkSuspended(f.carrier.address, true, "audit");
        await registry.setNetworkSuspended(f.carrier.address, false, "cleared");
        expect(Number(await f.registry.activeSince(h.TRADE_APP, f.carrier.address))).to.be.greaterThan(issuedAt);
        return { ev: await evidence(reader, ORDER, h.ON_BOARD, { issuedAt }) };
      },
      E_DUPLICATE_ATTESTOR: async () => ({
        milestoneId: h.ARRIVAL_QA,
        ev: await evidence(reader, ORDER, h.ARRIVAL_QA, { signers: [[f.qaLab, h.ROLE_QA_LAB], [f.qaLab, h.ROLE_QA_LAB]] }),
      }),
      E_SAME_ORG_DUPLICATE: async () => ({
        milestoneId: h.ARRIVAL_QA,
        ev: await evidence(reader, ORDER, h.ARRIVAL_QA, {
          signers: [[f.portLab, h.ROLE_QA_LAB], [f.port, h.ROLE_PORT_AUTHORITY]],
        }),
      }),
      E_QUORUM_MISSING: async () => ({
        milestoneId: h.ARRIVAL_QA,
        ev: await evidence(reader, ORDER, h.ARRIVAL_QA, {
          signers: [[f.qaLab, h.ROLE_QA_LAB], [f.portLab, h.ROLE_QA_LAB]],
        }),
      }),
      E_SUBJECT_ALREADY_VERIFIED: async () => {
        // A second consumer of the application verifies the milestone's subject first.
        await f.registry.connect(f.appOwner).setConsumer(h.TRADE_APP, f.recipient.address, true);
        const first = await evidence(reader, ORDER, h.ON_BOARD, { consumer: f.recipient.address, factHash: id("another fact") });
        await f.gate.connect(f.recipient).verify(first.claim, first.attestations);
        return { ev: await evidence(reader, ORDER, h.ON_BOARD) };
      },
      E_FACT_ALREADY_CLAIMED: async () => {
        const first = await evidence(reader, ORDER, h.ON_BOARD, { factHash: id("shared-bol") });
        expect((await asStranger.settle(ORDER, h.ON_BOARD, first.povHash, first.factHash, first.attestations)).settled).to.equal(true);
        await funded(ORDER_2);
        return { orderId: ORDER_2, ev: await evidence(reader, ORDER_2, h.ON_BOARD, { factHash: id("shared-bol") }) };
      },
      E_ORDER_NOT_FUNDED: async () => {
        await asOperator.createOrder(ORDER_2, f.supplier.address, h.CORRIDOR, h.PO_TOTAL, h.standardMilestones());
        return { orderId: ORDER_2, ev: await evidence(reader, ORDER_2, h.ON_BOARD), from: "application" };
      },
      E_MILESTONE_FROZEN: async () => {
        await asOperator.setFrozen(ORDER, h.ON_BOARD, true, "upstream evidence revoked");
        return { ev: await evidence(reader, ORDER, h.ON_BOARD), from: "application" };
      },
      E_LOCK_RECLAIMED: async () => {
        // TradeSettlement loses CONTROLLER_ROLE and EDSD's admin burns the milestone's lock (reclaimFor).
        const settlementAddr = await f.settlement.getAddress();
        await f.edsd.connect(f.admin).revokeRole(await f.edsd.CONTROLLER_ROLE(), settlementAddr);
        expect(await reader.isRetiredController()).to.equal(false);
        await f.edsd.connect(f.admin).reclaimFor(settlementAddr, sdk.subjectOf(ORDER, h.ON_BOARD), id("refund-reclaimed"));
        expect(await reader.isRetiredController()).to.equal(true);
        expect(await reader.isRetiredController()).to.equal(await f.edsd.isRetiredController(settlementAddr));
        return { ev: await evidence(reader, ORDER, h.ON_BOARD), from: "application" };
      },
    };
    // E_WINDOW_ALREADY_MINTED belongs to the energy application: test/sdk/Energy.test.js.
    // E_APPROVER_MISMATCH and E_SUBSUPPLIER_NOT_PARTICIPANT (market orders): test/sdk/Market.test.js
    const ELSEWHERE = ["E_WINDOW_ALREADY_MINTED", "E_APPROVER_MISMATCH", "E_SUBSUPPLIER_NOT_PARTICIPANT"];

    it("every reason code the contracts can emit has a scenario here (or in the energy tests)", function () {
      const codes = Object.keys(sdk.REASONS).filter((c) => c !== "PASS");
      expect([...Object.keys(scenarios), ...ELSEWHERE].sort()).to.deep.equal(codes.sort());
    });

    for (const code of Object.keys(scenarios)) {
      it(`${code}: the simulation gives the reason the mined transaction records`, async function () {
        const s = await scenarios[code]();
        const orderId = s.orderId ?? ORDER;
        const milestoneId = s.milestoneId ?? h.ON_BOARD;
        const args = [orderId, milestoneId, s.ev.povHash, s.ev.factHash, s.ev.attestations];

        // Simulated twice: by a client that can sign, and by a read-only one. Nothing is sent.
        const block = await ethers.provider.getBlockNumber();
        const attestor = s.ev.attestations[0]?.attestor;
        const failsBefore = attestor ? (await f.registry.getAttestor(h.TRADE_APP, attestor)).failCount : 0n;
        const sim = await asStranger.simulateSettle(...args);
        const simReadOnly = await reader.simulateSettle(...args);
        expect(await ethers.provider.getBlockNumber()).to.equal(block);
        if (attestor) expect((await f.registry.getAttestor(h.TRADE_APP, attestor)).failCount).to.equal(failsBefore);
        expect(simReadOnly).to.deep.equal(sim);
        expect(sim.settled).to.equal(false);
        expect(sim.reason).to.equal(code);
        expect(sim.reasonFrom).to.equal(s.from ?? "gate");
        expect(sim.receiptId).to.equal(ethers.ZeroHash);
        expect(sim.blockNumber).to.equal(block);
        expect(sim.explanation).to.contain(sdk.REASONS[code]);

        // The oracle: the reason the chain itself records when the transaction is mined.
        const mined = await asStranger.settle(...args);
        const recorded = sdk.findEvent(mined.events, "SettlementRejected", "TradeSettlement").args;
        expect(recorded.reason).to.equal(code);
        expect(sim.outcome).to.equal(Number(recorded.outcome));
        expect({ outcome: sim.outcome, outcomeName: sim.outcomeName, reason: sim.reason, explanation: sim.explanation }).to.deep.equal({
          outcome: mined.outcome, outcomeName: mined.outcomeName, reason: mined.reason, explanation: mined.explanation,
        });
        const gateEvent = sdk.findEvent(mined.events, "ClaimFailed", "PoVGate");
        if (sim.reasonFrom === "gate") expect(gateEvent.args.reason).to.equal(code);
        else expect(gateEvent).to.equal(undefined);
      });
    }

    it("GateClient.simulateVerifyAs: the gate's full result as the consumer contract; caller errors decoded", async function () {
      const ev = await evidence(reader, ORDER, h.ON_BOARD);
      const pass = await reader.pov.simulateVerifyAs(addresses.settlement, ev.claim, ev.attestations);
      expect(pass).to.include({ passed: true, outcome: Outcome.PASS, reason: "PASS" });
      expect(pass.recordId).to.equal(sdk.recordIdOf(chainId, addresses.gate, h.TRADE_APP, ev.claim.subject, 1n));
      expect(pass.uniquenessKey).to.equal(await f.gate.uniquenessKeyFor(h.TRADE_APP, h.SCHEMA_ON_BOARD, ev.factHash));
      // The same through a client built on a signer (the call is still made as the consumer).
      expect(await asStranger.pov.simulateVerifyAs(addresses.settlement, ev.claim, ev.attestations)).to.deep.equal(pass);
      expect(await sdk.simulateVerifyAs(f.gate, addresses.settlement, ev.claim, ev.attestations)).to.deep.equal(pass);
      expect(await f.gate.recordCount()).to.equal(0n); // nothing was written

      // Pinned to a block: before the order was funded the answer is the same (the gate does not know orders).
      const block = await ethers.provider.getBlockNumber();
      expect((await reader.pov.simulateVerifyAs(addresses.settlement, ev.claim, [], block)).reason).to.equal(
        "E_INSUFFICIENT_ATTESTATIONS"
      );

      // An address that is not a consumer of the application: the gate reverts, decoded.
      let e = await revertOf(() => reader.pov.simulateVerifyAs(f.stranger.address, ev.claim, ev.attestations));
      expect(e.errorName).to.equal("NotConsumer");
      expect(e.errorArgs).to.deep.equal({ appId: h.TRADE_APP, caller: f.stranger.address });
      expect(e.method).to.equal("PoVGate.verify");
      await asGuardian.pov.pause();
      e = await revertOf(() => reader.pov.simulateVerifyAs(addresses.settlement, ev.claim, ev.attestations));
      expect(e.errorName).to.equal("GatePaused");
      let message = "";
      await reader.pov.simulateVerifyAs(undefined, ev.claim, ev.attestations).catch((x) => (message = x.message));
      expect(message).to.contain("the consumer address is required");
    });

    it("a simulation pinned to an earlier block answers for the state of that block", async function () {
      const ev = await evidence(reader, ORDER, h.ON_BOARD);
      const before = await ethers.provider.getBlockNumber();
      await asOperator.setFrozen(ORDER, h.ON_BOARD, true, "hold");
      const args = [ORDER, h.ON_BOARD, ev.povHash, ev.factHash, ev.attestations];
      expect(await reader.simulateSettle(...args)).to.include({ settled: false, reason: "E_MILESTONE_FROZEN" });
      const earlier = await reader.simulateSettle(...args, { blockTag: before });
      expect(earlier).to.include({ settled: true, reason: "PASS", blockNumber: before });
    });
  });

  describe("fees: terms fixed at funding, quotes, the fee router", function () {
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

    it("feeTerms, trancheCap, computeFee and feeLimits equal the fee router's own answers", async function () {
      const code = await f.feeRouter.FEE_MILESTONE();
      const [rateBps, cumulativeCapBps] = await f.feeRouter.feeTerms(h.CORRIDOR, code);
      expect(await reader.feeTerms(h.CORRIDOR)).to.deep.equal({ rateBps: Number(rateBps), cumulativeCapBps: Number(cumulativeCapBps) });
      expect(await reader.feeTerms(h.CORRIDOR, code)).to.deep.equal({ rateBps: 50, cumulativeCapBps: 150 });
      for (const base of [1n, h.u(90000), h.u(1_000_000), h.u(1_000_001), h.u(5_000_000), h.u(5_000_001)]) {
        expect(await reader.trancheCap(base)).to.equal(await f.feeRouter.trancheCap(base));
      }
      expect(await reader.trancheCap(h.u(1_000_000))).to.equal(await f.feeRouter.CAP_TIER1_MAX());
      expect(await reader.trancheCap(h.u(5_000_001))).to.equal(await f.feeRouter.CAP_TIER3_MAX());
      const cases = [
        [h.u(90000), { rateBps: 50, cumulativeCapBps: 150 }, h.u(5000), h.u(300000), 0n],
        [h.u(2_000_000), { rateBps: 50, cumulativeCapBps: 150 }, h.u(25000), h.u(4_000_000), 0n],
        [h.u(100000), { rateBps: 75, cumulativeCapBps: 100 }, h.u(5000), h.u(300000), h.u(2900)],
        [7n, { rateBps: 1000, cumulativeCapBps: 1000 }, 1n, 7n, 0n],
      ];
      for (const [base, terms, cap, total, charged] of cases) {
        const [fee, treasuryShare, burnShare] = await f.feeRouter.computeFee(
          base, terms.rateBps, cap, terms.cumulativeCapBps, total, charged
        );
        expect(await reader.computeFee(base, terms, cap, total, charged)).to.deep.equal({ fee, treasuryShare, burnShare });
      }
      // On the router's current terms computeFee is quote.
      const terms = await reader.feeTerms(h.CORRIDOR);
      expect(await reader.computeFee(h.u(90000), terms, await reader.trancheCap(h.u(90000)), h.u(300000))).to.deep.equal(
        await reader.quoteFee(h.CORRIDOR, h.u(90000), h.u(300000))
      );
      expect(await reader.feeLimits()).to.deep.equal({
        maxRateBps: Number(await f.feeRouter.MAX_RATE_BPS()),
        maxCumulativeCapBps: Number(await f.feeRouter.MAX_CUMULATIVE_CAP_BPS()),
        burnRatioBps: Number(await f.feeRouter.BURN_RATIO_BPS()),
      });
      expect((await reader.feeLimits()).maxCumulativeCapBps).to.equal(1000);

      const e = await revertOf(() => reader.feeTerms(h.CORRIDOR, id("NO_SUCH_FEE")));
      expect(e.errorName).to.equal("FeeCodeNotActive");
      expect(e.method).to.equal("FeeRouter.feeTerms");
    });

    it("effectiveFee follows a corridor override; an inactive fee code reverts decoded", async function () {
      expect(await reader.effectiveFee(h.CORRIDOR)).to.deep.equal({ rateBps: 50, cumulativeCapBps: 150, active: true });
      const code = await f.feeRouter.FEE_MILESTONE();
      const set = await asAdmin.setCorridorOverride(h.CORRIDOR, code, 25, 100);
      expect(set.events.map((e) => `${e.contract}.${e.name}`)).to.deep.equal(["FeeRouter.CorridorOverrideSet"]);
      expect(set.events[0].args).to.deep.equal({ corridorId: h.CORRIDOR, feeCode: code, rateBps: 25n, cumulativeCapBps: 100n });
      expect(await reader.effectiveFee(h.CORRIDOR)).to.deep.equal({ rateBps: 25, cumulativeCapBps: 100, active: true });
      expect(await reader.effectiveFee(h.CORRIDOR, code)).to.deep.equal({ rateBps: 25, cumulativeCapBps: 100, active: true });
      expect(await reader.feeTerms(h.CORRIDOR)).to.deep.equal({ rateBps: 25, cumulativeCapBps: 100 });
      expect((await reader.quoteFee(h.CORRIDOR, h.u(90000), h.u(300000))).fee).to.equal(h.u(225));
      expect((await reader.quoteFee(id("other corridor"), h.u(90000), h.u(300000))).fee).to.equal(h.u(450));
      expect(await reader.effectiveFee(h.CORRIDOR, id("NO_SUCH_FEE"))).to.deep.equal({ rateBps: 0, cumulativeCapBps: 0, active: false });

      const cleared = await asAdmin.clearCorridorOverride(h.CORRIDOR, code);
      expect(cleared.events[0]).to.include({ contract: "FeeRouter", name: "CorridorOverrideCleared" });
      expect(await reader.feeTerms(h.CORRIDOR)).to.deep.equal({ rateBps: 50, cumulativeCapBps: 150 });

      const e = await revertOf(() => reader.quoteFee(h.CORRIDOR, 1n, 1n, 0n, id("NO_SUCH_FEE")));
      expect(e.errorName).to.equal("FeeCodeNotActive");
      expect(e.errorArgs).to.deep.equal({ feeCode: id("NO_SUCH_FEE") });
      expect(e.method).to.equal("FeeRouter.quote");
    });

    it("the fee router's configuration: bounds and the admin, decoded by name", async function () {
      const code = await f.feeRouter.FEE_MILESTONE();
      let e = await revertOf(() => asAdmin.setGlobalFee(code, 50, 0));
      expect(e.errorName).to.equal("InvalidCumulativeCap");
      expect(e.errorArgs).to.deep.equal({ cumulativeCapBps: 0n });
      expect(e.method).to.equal("FeeRouter.setGlobalFee");
      e = await revertOf(() => asAdmin.setGlobalFee(code, 50, 1001));
      expect(e.errorName).to.equal("InvalidCumulativeCap");
      e = await revertOf(() => asAdmin.setCorridorOverride(h.CORRIDOR, code, 1001, 150));
      expect(e.errorName).to.equal("RateTooHigh");
      expect(e.errorArgs).to.deep.equal({ rateBps: 1001n });
      e = await revertOf(() => asAdmin.setCorridorOverride(h.CORRIDOR, id("NO_SUCH_FEE"), 10, 10));
      expect(e.errorName).to.equal("FeeCodeNotActive");
      e = await revertOf(() => asOperator.setGlobalFee(code, 10, 10));
      expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");
      expect(e.errorArgs).to.deep.equal({ account: f.operator.address, neededRole: ethers.ZeroHash });
      e = await revertOf(() => asOperator.clearCorridorOverride(h.CORRIDOR, code));
      expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");

      const set = await asAdmin.setGlobalFee(id("NEW_FEE"), 10, 20);
      expect(set.events[0]).to.include({ contract: "FeeRouter", name: "GlobalFeeSet" });
      expect(set.events[0].args).to.deep.equal({ feeCode: id("NEW_FEE"), rateBps: 10n, cumulativeCapBps: 20n });
      expect(await reader.feeTerms(h.CORRIDOR, id("NEW_FEE"))).to.deep.equal({ rateBps: 10, cumulativeCapBps: 20 });
    });

    it("an EXISTING order is quoted on the terms fixed at funding; a PROSPECTIVE one on the router's current terms", async function () {
      const code = await f.feeRouter.FEE_MILESTONE();
      const FUNDED = id("PO-sdk-fee-funded");
      const LATER = id("PO-sdk-fee-later");
      await asOperator.createOrder(LATER, f.supplier.address, h.CORRIDOR, h.PO_TOTAL, h.standardMilestones());

      // Not funded: no terms yet; the quote comes from the router as it is now.
      expect(await reader.feeTermsOf(LATER)).to.deep.equal({ fixed: false, rateBps: 0, cumulativeCapBps: 0 });
      expect(await reader.trancheFeeCapOf(LATER, h.ON_BOARD)).to.equal(0n);
      let prospective = await reader.quoteMilestoneFee(LATER, h.ON_BOARD);
      expect(prospective).to.include({ termsFrom: "router", rateBps: 50, cumulativeCapBps: 150, fee: h.u(450) });
      expect(prospective.trancheCap).to.equal(await f.feeRouter.trancheCap(h.u(90000)));

      // Funded now: 0.50% / 1.50% are copied into the order.
      await funded(FUNDED);
      const [fixed_, rate, cap] = await f.settlement.feeTermsOf(FUNDED);
      expect(await reader.feeTermsOf(FUNDED)).to.deep.equal({ fixed: fixed_, rateBps: Number(rate), cumulativeCapBps: Number(cap) });
      expect(await reader.feeTermsOf(FUNDED)).to.deep.equal({ fixed: true, rateBps: 50, cumulativeCapBps: 150 });
      expect(await reader.trancheFeeCapOf(FUNDED, h.ON_BOARD)).to.equal(await f.settlement.trancheFeeCapOf(FUNDED, h.ON_BOARD));
      expect(await reader.trancheFeeCapOf(FUNDED, h.ON_BOARD)).to.equal(await f.feeRouter.trancheCap(h.u(90000)));
      expect(await reader.trancheFeeCapOf(FUNDED, id("NOPE"))).to.equal(0n);
      const fixedQuote = await reader.quoteMilestoneFee(FUNDED, h.ON_BOARD);
      expect(fixedQuote).to.include({ termsFrom: "order", rateBps: 50, cumulativeCapBps: 150, fee: h.u(450), netToSupplier: h.u(89550) });

      // The admin doubles the fee. The router's current terms change at once…
      await asAdmin.setGlobalFee(code, 100, 300);
      expect(await reader.feeTerms(h.CORRIDOR)).to.deep.equal({ rateBps: 100, cumulativeCapBps: 300 });
      expect((await reader.quoteFee(h.CORRIDOR, h.u(90000), h.PO_TOTAL)).fee).to.equal(h.u(900));
      // …the funded order is not re-priced…
      expect(await reader.feeTermsOf(FUNDED)).to.deep.equal({ fixed: true, rateBps: 50, cumulativeCapBps: 150 });
      expect(await reader.quoteMilestoneFee(FUNDED, h.ON_BOARD)).to.deep.equal(fixedQuote);
      // …and the order that is not funded yet is now quoted at the new terms, like FeeRouter.quote.
      prospective = await reader.quoteMilestoneFee(LATER, h.ON_BOARD);
      const [routerFee, routerTreasury, routerBurn] = await f.feeRouter.quote(h.CORRIDOR, code, h.u(90000), h.PO_TOTAL, 0n);
      expect(prospective).to.include({
        termsFrom: "router", rateBps: 100, cumulativeCapBps: 300, fee: routerFee, treasuryShare: routerTreasury, burnShare: routerBurn,
      });
      expect(prospective.fee).to.equal(h.u(900));

      // The chain charges exactly what was quoted for each.
      let ev = await evidence(reader, FUNDED, h.ON_BOARD);
      let result = await asStranger.settle(FUNDED, h.ON_BOARD, ev.povHash, ev.factHash, ev.attestations);
      expect(result.receipt.fee).to.equal(fixedQuote.fee);
      expect(result.receipt.netToSupplier).to.equal(fixedQuote.netToSupplier);

      const fundedLater = await asOperator.fundOrder(LATER, id("payment-later"));
      expect(sdk.findEvent(fundedLater.events, "OrderFeeTermsFixed").args).to.deep.equal({
        orderId: LATER, rateBps: 100n, cumulativeCapBps: 300n,
      });
      expect(await reader.feeTermsOf(LATER)).to.deep.equal({ fixed: true, rateBps: 100, cumulativeCapBps: 300 });
      await asAdmin.setGlobalFee(code, 10, 10); // a later change does not reach it either
      const laterQuote = await reader.quoteMilestoneFee(LATER, h.ON_BOARD);
      expect(laterQuote).to.include({ termsFrom: "order", rateBps: 100, cumulativeCapBps: 300, fee: h.u(900) });
      ev = await evidence(reader, LATER, h.ON_BOARD, { factHash: id("bol-later") });
      result = await asStranger.settle(LATER, h.ON_BOARD, ev.povHash, ev.factHash, ev.attestations);
      expect(result.receipt.fee).to.equal(h.u(900));
      expect(result.receipt.treasuryAmount).to.equal(laterQuote.treasuryShare);
      expect(result.receipt.burnReserveAmount).to.equal(laterQuote.burnShare);
      expect(await reader.quoteMilestoneFee(FUNDED, h.CUSTOMS)).to.include({ termsFrom: "order", rateBps: 50, fee: h.u(600) });
    });

    it("the fee charged by settle is the fee quoted, including the tranche cap and the cumulative cap", async function () {
      // One milestone of 100% on a 20,000,000 order: 0.50% would be 100,000; the tranche cap (50,000) applies.
      const ORDER = id("PO-sdk-fee");
      const TOTAL = h.u(20_000_000);
      await asOperator.createOrder(ORDER, f.supplier.address, h.CORRIDOR, TOTAL, [
        { milestoneId: h.ON_BOARD, weightBps: 10000, schemaId: h.SCHEMA_ON_BOARD },
      ]);
      await asOperator.fundOrder(ORDER, id("pay"));
      const quote = await reader.quoteMilestoneFee(ORDER, h.ON_BOARD);
      const [fee] = await f.feeRouter.quote(h.CORRIDOR, await f.feeRouter.FEE_MILESTONE(), TOTAL, TOTAL, 0n);
      expect(quote.fee).to.equal(fee);
      expect(quote.fee).to.equal(quote.trancheCap);
      expect(quote.fee).to.equal(await f.feeRouter.CAP_TIER3_MAX());
      const ev = await evidence(reader, ORDER, h.ON_BOARD);
      const result = await asStranger.settle(ORDER, h.ON_BOARD, ev.povHash, ev.factHash, ev.attestations);
      expect(result.receipt.fee).to.equal(quote.fee);
      expect(result.receipt.treasuryAmount).to.equal(quote.treasuryShare);
      expect(result.receipt.burnReserveAmount).to.equal(quote.burnShare);
      expect(result.receipt.netToSupplier).to.equal(quote.netToSupplier);
    });

    it("the cumulative cap of a funded order: later milestones are quoted and charged on what is left", async function () {
      // Rate 1.00%, cumulative cap 1.50% of the order: 3,000 + 1,500 + 0 on 300,000.
      const code = await f.feeRouter.FEE_MILESTONE();
      await asAdmin.setGlobalFee(code, 100, 150);
      const ORDER = id("PO-sdk-cumulative");
      await funded(ORDER);
      const expected = { [h.ON_BOARD]: h.u(900), [h.CUSTOMS]: h.u(1200), [h.ARRIVAL_QA]: h.u(900) };
      // Tighten the order's room by settling in order; each quote equals computeFee on the chain's own inputs.
      let charged = 0n;
      for (const milestone of [h.ON_BOARD, h.CUSTOMS, h.ARRIVAL_QA]) {
        const quote = await reader.quoteMilestoneFee(ORDER, milestone);
        const m = await f.settlement.getMilestone(ORDER, milestone);
        const [fee] = await f.feeRouter.computeFee(
          m.amount, 100, await f.settlement.trancheFeeCapOf(ORDER, milestone), 150, h.PO_TOTAL, charged
        );
        expect(quote.fee).to.equal(fee);
        expect(quote.fee).to.equal(expected[milestone]);
        const ev = await evidence(reader, ORDER, milestone);
        const result = await asStranger.settle(ORDER, milestone, ev.povHash, ev.factHash, ev.attestations);
        expect(result.receipt.fee).to.equal(quote.fee);
        charged += quote.fee;
      }
      expect((await reader.getOrder(ORDER)).feesCharged).to.equal(h.u(3000));
      // With a cap of 0.50% the last milestones pay what is left, then nothing.
      await asAdmin.setGlobalFee(code, 100, 50);
      const TIGHT = id("PO-sdk-cumulative-tight");
      await funded(TIGHT);
      const fees = [];
      for (const milestone of [h.ON_BOARD, h.CUSTOMS, h.ARRIVAL_QA]) {
        const quote = await reader.quoteMilestoneFee(TIGHT, milestone);
        const ev = await evidence(reader, TIGHT, milestone, { factHash: id("bol-tight") });
        const result = await asStranger.settle(TIGHT, milestone, ev.povHash, ev.factHash, ev.attestations);
        expect(result.receipt.fee).to.equal(quote.fee);
        fees.push(quote.fee);
      }
      expect(fees).to.deep.equal([h.u(900), h.u(600), 0n]); // 1,500 = 0.50% of 300,000 in total
    });

    it("fee recipients: setTreasury / setBurnReserve, and a supplier can never be one", async function () {
      const ORDER = id("PO-sdk-recipients");
      let e = await revertOf(() =>
        asOperator.createOrder(ORDER, f.treasury.address, h.CORRIDOR, h.PO_TOTAL, h.standardMilestones())
      );
      expect(e.errorName).to.equal("SupplierIsFeeRecipient");
      expect(e.errorArgs).to.deep.equal({ supplier: f.treasury.address });
      e = await revertOf(() => asOperator.createOrder(ORDER, f.burnReserve.address, h.CORRIDOR, h.PO_TOTAL, h.standardMilestones()));
      expect(e.errorName).to.equal("SupplierIsFeeRecipient");

      const set = await asAdmin.setTreasury(f.recipient.address);
      expect(set.events[0]).to.include({ contract: "TradeSettlement", name: "TreasurySet" });
      await asAdmin.setBurnReserve(f.stranger.address);
      expect(await reader.feeRecipients()).to.deep.equal({ treasury: f.recipient.address, burnReserve: f.stranger.address });
      e = await revertOf(() => asAdmin.setTreasury(ethers.ZeroAddress));
      expect(e.errorName).to.equal("ZeroAddress");
      e = await revertOf(() => asAdmin.setBurnReserve(addresses.edsd));
      expect(e.errorName).to.equal("InvalidRecipient");
      expect(e.errorArgs).to.deep.equal({ account: addresses.edsd });
      e = await revertOf(() => asOperator.setTreasury(f.operator.address));
      expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");

      // The treasury becomes the supplier of an open order: EDSD refuses the fee, settle reverts.
      await funded(ORDER);
      await asAdmin.setTreasury(f.supplier.address);
      const ev = await evidence(reader, ORDER, h.ON_BOARD);
      e = await revertOf(() => asStranger.settle(ORDER, h.ON_BOARD, ev.povHash, ev.factHash, ev.attestations));
      expect(e.errorName).to.equal("FeeRecipientIsHolder");
      expect(e.errorArgs).to.deep.equal({ holder: f.supplier.address });
      expect(e.decoded.contracts).to.deep.equal(["EDSD"]);
      // The simulation reverts the same way; unwinding still works.
      e = await revertOf(() => reader.simulateSettle(ORDER, h.ON_BOARD, ev.povHash, ev.factHash, ev.attestations));
      expect(e.errorName).to.equal("FeeRecipientIsHolder");
      await asOperator.cancelMilestone(ORDER, h.ON_BOARD, id("refund"));
    });
  });

  describe("role administration (RoleAdmin): TradeSettlement, EDSD, FeeRouter", function () {
    it("the named roles of each contract, and their ids, are the contract's own", async function () {
      const settlement = reader.settlementRoles;
      const edsd = reader.edsdRoles;
      const router = await reader.feeRouterRoles();
      expect(await reader.feeRouterRoles()).to.equal(router); // cached
      expect(settlement.roles.map((r) => r.name)).to.deep.equal(["DEFAULT_ADMIN_ROLE", "OPERATOR_ROLE", "PAUSER_ROLE"]);
      expect(edsd.roles.map((r) => r.name)).to.deep.equal(["DEFAULT_ADMIN_ROLE", "CONTROLLER_ROLE", "REDEEMER_ROLE", "PAUSER_ROLE"]);
      expect(router.roles.map((r) => r.name)).to.deep.equal(["DEFAULT_ADMIN_ROLE"]);
      expect(router.address).to.equal(await f.feeRouter.getAddress());

      expect(settlement.roleId("OPERATOR_ROLE")).to.equal(await f.settlement.OPERATOR_ROLE());
      expect(settlement.roleId("OPERATOR")).to.equal(await f.settlement.OPERATOR_ROLE());
      expect(settlement.roleId("PAUSER_ROLE")).to.equal(await f.settlement.PAUSER_ROLE());
      expect(settlement.roleId("DEFAULT_ADMIN")).to.equal(await f.settlement.DEFAULT_ADMIN_ROLE());
      expect(settlement.roleId(await f.settlement.PAUSER_ROLE())).to.equal(await f.settlement.PAUSER_ROLE());
      expect(edsd.roleId("CONTROLLER_ROLE")).to.equal(await f.edsd.CONTROLLER_ROLE());
      expect(edsd.roleId("REDEEMER_ROLE")).to.equal(await f.edsd.REDEEMER_ROLE());
      expect(edsd.roleId("PAUSER_ROLE")).to.equal(await f.edsd.PAUSER_ROLE());
      expect(edsd.roleId("DEFAULT_ADMIN_ROLE")).to.equal(await f.edsd.DEFAULT_ADMIN_ROLE());
      expect(router.roleId("DEFAULT_ADMIN_ROLE")).to.equal(await f.feeRouter.DEFAULT_ADMIN_ROLE());
      expect(sdk.DEFAULT_ADMIN_ROLE).to.equal(ethers.ZeroHash);
      expect(settlement.roleName(await f.settlement.OPERATOR_ROLE())).to.equal("OPERATOR_ROLE");
      expect(settlement.roleName(id("SOMETHING"))).to.equal(id("SOMETHING"));
      for (const r of [...settlement.roles, ...edsd.roles]) {
        expect(await settlement.getRoleAdmin(settlement.roles[0].id)).to.equal(ethers.ZeroHash);
        if (r.name !== "DEFAULT_ADMIN_ROLE") expect(r.id).to.equal(sdk.roleId(r.name));
      }
      expect(await edsd.getRoleAdmin("CONTROLLER_ROLE")).to.equal(await f.edsd.getRoleAdmin(await f.edsd.CONTROLLER_ROLE()));

      // A role the contract does not have is refused before anything is sent.
      expect(() => settlement.roleId("CONTROLLER_ROLE")).to.throw('TradeSettlement has no role "CONTROLLER_ROLE"');
      expect(() => edsd.roleId("OPERATOR")).to.throw('EDSD has no role "OPERATOR"');
      expect(() => router.roleId(id("PAUSER_ROLE"))).to.throw("FeeRouter has no role");
      let message = "";
      await asAdmin.settlementRoles.grantRole("REDEEMER_ROLE", f.stranger.address).catch((e) => (message = e.message));
      expect(message).to.contain('TradeSettlement has no role "REDEEMER_ROLE"');
      expect(() => new sdk.RoleAdmin("PoVGate", addresses.gate, ethers.provider)).to.throw("PoVGate has no AccessControl roles");
      expect(Object.keys(sdk.CONTRACT_ROLES).sort()).to.deep.equal(
        ["BurnReserve", "EDSD", "EnergyApplication", "FeeRouter", "TradeSettlement"]
      );
    });

    it("hasRole, grantRole, revokeRole, renounceRole: effect on the chain, events, and who may", async function () {
      const roles = asAdmin.settlementRoles;
      const OPERATOR = await f.settlement.OPERATOR_ROLE();
      expect(await reader.settlementRoles.hasRole("OPERATOR_ROLE", f.operator.address)).to.equal(true);
      expect(await reader.settlementRoles.hasRole("OPERATOR_ROLE", f.stranger.address)).to.equal(false);

      const granted = await roles.grantRole("OPERATOR_ROLE", f.stranger.address);
      expect(granted.events.map((e) => `${e.contract}.${e.name}`)).to.deep.equal(["TradeSettlement.RoleGranted"]);
      expect(granted.events[0].args).to.deep.equal({ role: OPERATOR, account: f.stranger.address, sender: f.admin.address });
      expect(await f.settlement.hasRole(OPERATOR, f.stranger.address)).to.equal(true);
      expect(await roles.hasRole(OPERATOR, f.stranger.address)).to.equal(true);
      // The new operator can act at once.
      await asStranger.createOrder(id("PO-by-new-operator"), f.supplier.address, h.CORRIDOR, h.PO_TOTAL, h.standardMilestones());

      const revoked = await roles.revokeRole("OPERATOR", f.stranger.address);
      expect(revoked.events[0]).to.include({ contract: "TradeSettlement", name: "RoleRevoked" });
      expect(await f.settlement.hasRole(OPERATOR, f.stranger.address)).to.equal(false);
      let e = await revertOf(() =>
        asStranger.createOrder(id("PO-after-revoke"), f.supplier.address, h.CORRIDOR, h.PO_TOTAL, h.standardMilestones())
      );
      expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");

      // Only the default admin grants and revokes.
      e = await revertOf(() => asOperator.settlementRoles.grantRole("OPERATOR_ROLE", f.attacker.address));
      expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");
      expect(e.errorArgs).to.deep.equal({ account: f.operator.address, neededRole: ethers.ZeroHash });
      expect(e.method).to.equal("TradeSettlement.grantRole");
      e = await revertOf(() => asOperator.edsdRoles.revokeRole("CONTROLLER_ROLE", addresses.settlement));
      expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");
      // The default admin role itself is neither granted nor revoked, only handed over.
      e = await revertOf(() => roles.grantRole("DEFAULT_ADMIN_ROLE", f.stranger.address));
      expect(e.errorName).to.equal("AccessControlEnforcedDefaultAdminRules");
      e = await revertOf(() => roles.revokeRole("DEFAULT_ADMIN_ROLE", f.admin.address));
      expect(e.errorName).to.equal("AccessControlEnforcedDefaultAdminRules");

      // A holder gives up its own role; the default admin cannot give up its own.
      const renounced = await asOperator.settlementRoles.renounceRole("OPERATOR_ROLE");
      expect(renounced.events[0].args).to.deep.equal({ role: OPERATOR, account: f.operator.address, sender: f.operator.address });
      expect(await f.settlement.hasRole(OPERATOR, f.operator.address)).to.equal(false);
      for (const admin of [asAdmin.settlementRoles, asAdmin.edsdRoles, await asAdmin.feeRouterRoles()]) {
        e = await revertOf(() => admin.renounceRole("DEFAULT_ADMIN_ROLE"));
        expect(e.errorName, admin.contractName).to.equal("DefaultAdminRequired");
        expect(await admin.defaultAdmin()).to.equal(f.admin.address);
      }
      let message = "";
      await reader.settlementRoles.renounceRole("PAUSER_ROLE").catch((x) => (message = x.message));
      expect(message).to.contain("TradeSettlement.renounceRole needs a signer");
    });

    it("PAUSER_ROLE: a granted pauser can pause at once, a revoked one cannot; only the admin unpauses", async function () {
      const PAUSER = await f.edsd.PAUSER_ROLE();
      expect(await reader.edsdRoles.hasRole("PAUSER_ROLE", f.guardian.address)).to.equal(true);
      expect(await reader.settlementRoles.hasRole("PAUSER", f.guardian.address)).to.equal(true);
      let e = await revertOf(() => asStranger.pauseEdsd());
      expect(e.errorArgs).to.deep.equal({ account: f.stranger.address, neededRole: PAUSER });

      await asAdmin.edsdRoles.grantRole("PAUSER_ROLE", f.stranger.address);
      await asStranger.pauseEdsd();
      expect((await reader.pauseState()).edsd).to.equal(true);
      e = await revertOf(() => asStranger.unpauseEdsd());
      expect(e.errorArgs).to.deep.equal({ account: f.stranger.address, neededRole: ethers.ZeroHash });
      await asAdmin.unpauseEdsd();

      await asAdmin.edsdRoles.revokeRole("PAUSER_ROLE", f.stranger.address);
      e = await revertOf(() => asStranger.pauseEdsd());
      expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");
      // Revoking the old guardian and naming a new one, on TradeSettlement.
      await asAdmin.settlementRoles.revokeRole("PAUSER_ROLE", f.guardian.address);
      await asAdmin.settlementRoles.grantRole("PAUSER_ROLE", f.recipient.address);
      e = await revertOf(() => asGuardian.pauseSettlement());
      expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");
      await new EdmaClient(addresses, f.recipient).pauseSettlement();
      expect((await reader.pauseState()).settlement).to.equal(true);
    });

    it("who holds what: holdersOf, roleHolders and rolesOf agree with hasRole on the chain", async function () {
      const settlement = reader.settlementRoles;
      const edsd = reader.edsdRoles;
      expect(await settlement.roleHolders()).to.deep.equal({
        DEFAULT_ADMIN_ROLE: [f.admin.address], OPERATOR_ROLE: [f.operator.address], PAUSER_ROLE: [f.guardian.address],
      });
      expect(await edsd.roleHolders()).to.deep.equal({
        DEFAULT_ADMIN_ROLE: [f.admin.address], CONTROLLER_ROLE: [addresses.settlement], REDEEMER_ROLE: [],
        PAUSER_ROLE: [f.guardian.address],
      });
      expect(await (await reader.feeRouterRoles()).roleHolders()).to.deep.equal({ DEFAULT_ADMIN_ROLE: [f.admin.address] });

      await asAdmin.edsdRoles.grantRole("REDEEMER_ROLE", f.operator.address);
      await asAdmin.edsdRoles.grantRole("REDEEMER_ROLE", f.recipient.address);
      await asAdmin.edsdRoles.grantRole("REDEEMER_ROLE", f.operator.address); // twice: listed once
      await asAdmin.edsdRoles.revokeRole("REDEEMER_ROLE", f.recipient.address);
      await asAdmin.edsdRoles.grantRole("PAUSER_ROLE", f.operator.address);
      expect(await edsd.holdersOf("REDEEMER_ROLE")).to.deep.equal([f.operator.address]);
      expect(await edsd.holdersOf(await f.edsd.PAUSER_ROLE())).to.deep.equal([f.guardian.address, f.operator.address]);
      // Every listed holder holds the role on the chain, and nobody else among the accounts does.
      const everyone = [f.admin, f.operator, f.guardian, f.recipient, f.stranger, f.supplier].map((x) => x.address);
      const holders = await edsd.roleHolders();
      for (const role of edsd.roles) {
        for (const account of [...everyone, addresses.settlement]) {
          expect(holders[role.name].includes(account), `${role.name} ${account}`).to.equal(await f.edsd.hasRole(role.id, account));
        }
      }
      expect(await edsd.rolesOf(f.operator.address)).to.deep.equal(["REDEEMER_ROLE", "PAUSER_ROLE"]);
      expect(await edsd.rolesOf(f.admin.address)).to.deep.equal(["DEFAULT_ADMIN_ROLE"]);
      expect(await edsd.rolesOf(f.stranger.address)).to.deep.equal([]);
      expect(await settlement.rolesOf(f.guardian.address)).to.deep.equal(["PAUSER_ROLE"]);
      // A block range that starts after the grants finds no candidates.
      const latest = await ethers.provider.getBlockNumber();
      expect(await edsd.holdersOf("REDEEMER_ROLE", latest + 1)).to.deep.equal([]);
      expect(await edsd.holdersOf("DEFAULT_ADMIN_ROLE", latest + 1)).to.deep.equal([f.admin.address]);
    });

    it("default-admin hand-over: begin, the delay, accept; cancel; never to the zero address", async function () {
      for (const [roles, contract] of [
        [asAdmin.settlementRoles, f.settlement],
        [asAdmin.edsdRoles, f.edsd],
        [await asAdmin.feeRouterRoles(), f.feeRouter],
      ]) {
        const name = roles.contractName;
        const asNew = new sdk.RoleAdmin(name, roles.address, f.recipient);
        const asOther = new sdk.RoleAdmin(name, roles.address, f.stranger);
        expect(await roles.defaultAdmin(), name).to.equal(f.admin.address);
        expect(await roles.defaultAdminDelay(), name).to.equal(h.ADMIN_DELAY);
        expect(await roles.defaultAdminDelay()).to.equal(Number(await contract.defaultAdminDelay()));
        expect(await roles.pendingDefaultAdmin()).to.deep.equal({ newAdmin: ethers.ZeroAddress, acceptSchedule: 0 });

        let e = await revertOf(() => roles.beginDefaultAdminTransfer(ethers.ZeroAddress));
        expect(e.errorName, name).to.equal("DefaultAdminRequired");
        e = await revertOf(() => asOther.beginDefaultAdminTransfer(f.stranger.address));
        expect(e.errorName, name).to.equal("AccessControlUnauthorizedAccount");

        // Begin, then cancel.
        let begun = await roles.beginDefaultAdminTransfer(f.stranger.address);
        expect(begun.newAdmin).to.equal(f.stranger.address);
        const cancelled = await roles.cancelDefaultAdminTransfer();
        expect(cancelled.events[0]).to.include({ contract: name, name: "DefaultAdminTransferCanceled" });
        expect(await roles.pendingDefaultAdmin()).to.deep.equal({ newAdmin: ethers.ZeroAddress, acceptSchedule: 0 });

        // Begin again: the schedule is the block time plus the delay, as the chain reports it.
        begun = await roles.beginDefaultAdminTransfer(f.recipient.address);
        expect(begun.acceptSchedule).to.equal((await time.latest()) + h.ADMIN_DELAY);
        const [pendingAdmin, schedule] = await contract.pendingDefaultAdmin();
        expect(await roles.pendingDefaultAdmin()).to.deep.equal({ newAdmin: pendingAdmin, acceptSchedule: Number(schedule) });
        expect(await roles.pendingDefaultAdmin()).to.deep.equal({ newAdmin: f.recipient.address, acceptSchedule: begun.acceptSchedule });
        expect(await roles.defaultAdmin()).to.equal(f.admin.address); // nothing changed yet

        // Too early; and nobody but the pending admin.
        e = await revertOf(() => asNew.acceptDefaultAdminTransfer());
        expect(e.errorName, name).to.equal("AccessControlEnforcedDefaultAdminDelay");
        expect(e.errorArgs).to.deep.equal({ schedule: BigInt(begun.acceptSchedule) });
        await time.increaseTo(begun.acceptSchedule + 1);
        e = await revertOf(() => asOther.acceptDefaultAdminTransfer());
        expect(e.errorName, name).to.equal("AccessControlInvalidDefaultAdmin");
        expect(e.errorArgs).to.deep.equal({ defaultAdmin: f.stranger.address });

        const accepted = await asNew.acceptDefaultAdminTransfer();
        expect(accepted.events.map((x) => x.name)).to.include.members(["RoleRevoked", "RoleGranted"]);
        expect(await roles.defaultAdmin(), name).to.equal(f.recipient.address);
        expect(await contract.defaultAdmin()).to.equal(f.recipient.address);
        expect(await roles.holdersOf("DEFAULT_ADMIN_ROLE")).to.deep.equal([f.recipient.address]);
        expect(await roles.hasRole("DEFAULT_ADMIN_ROLE", f.admin.address)).to.equal(false);
        expect(await roles.pendingDefaultAdmin()).to.deep.equal({ newAdmin: ethers.ZeroAddress, acceptSchedule: 0 });
        // The previous admin has no power left.
        e = await revertOf(() => roles.beginDefaultAdminTransfer(f.admin.address));
        expect(e.errorName, name).to.equal("AccessControlUnauthorizedAccount");
      }
    });

    it("the delay itself: changeDefaultAdminDelay schedules, rollbackDefaultAdminDelay cancels", async function () {
      const roles = asAdmin.settlementRoles;
      expect(await roles.pendingDefaultAdminDelay()).to.deep.equal({ newDelay: 0, effectSchedule: 0 });
      const changed = await roles.changeDefaultAdminDelay(h.ADMIN_DELAY * 2);
      expect(changed.events[0]).to.include({ contract: "TradeSettlement", name: "DefaultAdminDelayChangeScheduled" });
      const [newDelay, schedule] = await f.settlement.pendingDefaultAdminDelay();
      expect(await roles.pendingDefaultAdminDelay()).to.deep.equal({ newDelay: Number(newDelay), effectSchedule: Number(schedule) });
      expect((await roles.pendingDefaultAdminDelay()).newDelay).to.equal(h.ADMIN_DELAY * 2);
      expect(await roles.defaultAdminDelay()).to.equal(h.ADMIN_DELAY); // not yet
      const rolled = await roles.rollbackDefaultAdminDelay();
      expect(rolled.events[0]).to.include({ contract: "TradeSettlement", name: "DefaultAdminDelayChangeCanceled" });
      expect(await roles.pendingDefaultAdminDelay()).to.deep.equal({ newDelay: 0, effectSchedule: 0 });
      const e = await revertOf(() => asOperator.settlementRoles.changeDefaultAdminDelay(1));
      expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");
    });
  });
});
