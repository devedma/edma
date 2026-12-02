// DRILL — ops/runbooks/emergency-l1-messenger-paused.md, emergency-stuck-funds.md: the mirror
// during a revocation lag and while the L1 messenger is paused, failed-message replay, and every
// stuck-funds case the contracts can resolve (and the one they cannot).
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const {
  describeDrill, id, u, e18, RELAY_GAS, RecordStatus, OrderStatus, BuybackState,
  deployProduction, createAndFund, settleOk, relayAll,
} = require("./_drill");
const { deployBridgeFixture, GAS } = require("../bridge/_fixture");

async function exported() {
  const f = await deployProduction();
  f.order = id("ops.l1.order");
  await createAndFund(f, f.order);
  for (const m of ["ON_BOARD", "CUSTOMS", "DELIVERY"]) await settleOk(f, f.order, f.purposes[m]);
  f.record = (await f.settlement.getMilestone(f.order, f.purposes.ON_BOARD)).recordId;
  await f.exporter.connect(f.stranger).exportRecord(f.record, await f.exporter.MIN_RECORD_GAS_LIMIT());
  await relayAll(f);
  return f;
}

describeDrill("DRILL emergency-l1-messenger-paused", function () {
  this.timeout(600000);

  it("L1 messenger paused: a revocation sent on L2 cannot be delivered, the mirror keeps saying VALID and shows no sign of it; after the unpause the same message is delivered", async function () {
    const f = await loadFixture(exported);
    const { gate, exporter, mirror, l1Messenger, safe, stranger } = f;
    expect(await mirror.isValid(f.record)).to.equal(true);
    await gate.connect(safe).revoke(f.record, "drill");
    await exporter.connect(stranger).exportStatus(f.record, await exporter.MIN_STATUS_GAS_LIMIT());
    const index = Number(await f.l2Messenger.sentCount()) - 1;

    await l1Messenger.setPaused(true); // stands in for SuperchainConfig.pause by the L1 guardian
    await expect(l1Messenger.relayMessage(index, { gasLimit: RELAY_GAS })).to.be.revertedWith("OptimismPortal: paused");
    expect(await mirror.isValid(f.record)).to.equal(true);      // wrong, and nothing on the mirror says so
    expect(await mirror.storedStatusOf(f.record)).to.equal(RecordStatus.VALID);
    expect(await gate.isValid(f.record)).to.equal(false);
    // What an L1 consumer must read before acting: the messenger's pause.
    expect(await (await ethers.getContractAt("MockCrossDomainMessenger", await mirror.MESSENGER())).paused()).to.equal(true);

    await l1Messenger.setPaused(false);
    await relayAll(f);
    expect(await mirror.storedStatusOf(f.record)).to.equal(RecordStatus.REVOKED);
    expect(await exporter.isStatusStale(f.record)).to.equal(false);
  });

  it("failed message replay: an attestor list relayed before its record fails on L1, stays replayable, and succeeds on replay once the record is there", async function () {
    const f = await deployProduction();
    const order = id("ops.l1.replay");
    await createAndFund(f, order);
    const rec = await settleOk(f, order, f.purposes.ON_BOARD);
    const { exporter, mirror, l1Messenger, l2Messenger } = f;
    await exporter.exportRecord(rec, await exporter.MIN_RECORD_GAS_LIMIT());
    const iRecord = Number(await l2Messenger.sentCount()) - 1;
    await exporter.exportAttestors(rec, await exporter.MIN_ATTESTORS_GAS_LIMIT());
    const iAtt = iRecord + 1;
    await expect(l1Messenger.relayMessage(iAtt, { gasLimit: RELAY_GAS })).to.emit(l1Messenger, "FailedRelayedMessage").withArgs(iAtt);
    expect(await l1Messenger.failedMessages(iAtt)).to.equal(true);
    await l1Messenger.relayMessage(iRecord, { gasLimit: RELAY_GAS });
    await expect(l1Messenger.connect(f.stranger).relayMessage(iAtt, { gasLimit: RELAY_GAS })).to.emit(l1Messenger, "RelayedMessage").withArgs(iAtt);
    expect(await mirror.attestorsKnown(rec)).to.equal(true);
  });
});

describeDrill("DRILL emergency-stuck-funds", function () {
  this.timeout(600000);

  it("stuck funds, supplier lost its key: the operator cancels the order — the locked USDvf is burned on-chain and the refund is paid off-chain under the refund reference", async function () {
    const f = await deployProduction();
    const order = id("ops.stuck.lostkey");
    await f.edsd.connect(f.safe).admitParticipant(f.newKey.address); // a supplier is admitted before funding (D-30)
    await createAndFund(f, order, { supplier: f.newKey.address });
    const supply = await f.edsd.totalSupply();
    await expect(f.settlement.connect(f.operator).cancelOrder(order, id("refund:INC-030 supplier lost key")))
      .to.emit(f.settlement, "OrderCancelled").withArgs(order, id("refund:INC-030 supplier lost key"));
    expect(await f.edsd.balanceOf(f.newKey.address)).to.equal(0n);
    expect(await f.edsd.totalSupply()).to.equal(supply - u(100000));
    expect((await f.settlement.getOrder(order)).status).to.equal(OrderStatus.CANCELLED);
  });

  it("stuck funds, a redemption that cannot be paid: the redeemer rejects it and the escrowed USDvf returns to the holder (also while the EDSD contract is paused)", async function () {
    const f = await loadFixture(exported);
    const { edsd, supplier, redeemer, guardian, safe } = f;
    const before = await edsd.balanceOf(supplier.address);
    await edsd.connect(supplier).requestRedemption(u(1000), id("payout:bad-iban"));
    const rid = await edsd.redemptionCount();
    await edsd.connect(guardian).pause();
    await edsd.connect(redeemer).rejectRedemption(rid, "INC-031 payout account invalid");
    await edsd.connect(safe).unpause();
    expect(await edsd.balanceOf(supplier.address)).to.equal(before);
    expect((await edsd.getRedemption(rid)).state).to.equal(3n);
  });

  it("stuck funds, a buyback not closed in time: it turns overdue and blocks every open; the operator closes it late at the price bound (or cancels it) and buybacks resume", async function () {
    const f = await loadFixture(exported);
    const { burnReserve, edm, operator, deployer } = f;
    const amount = await burnReserve.minBuybackAmount();
    await burnReserve.connect(operator).openBuyback(amount, operator.address, id("bb:late"));
    const bb = await burnReserve.buybackCount();
    await time.increase(Number(await burnReserve.buybackWindow()) + 1);
    expect(await burnReserve.overdueBuybacks()).to.deep.equal([bb]);
    await expect(burnReserve.connect(operator).openBuyback(amount, operator.address, id("bb:2"))).to.be.revertedWithCustomError(burnReserve, "BuybackOverdue");
    const need = await burnReserve.minEdmFor(amount);
    await edm.connect(deployer).mint(operator.address, need);
    await edm.connect(operator).approve(await burnReserve.getAddress(), need);
    await expect(burnReserve.connect(operator).closeBuyback(bb, need - 1n, id("p"))).to.be.revertedWithCustomError(burnReserve, "PriceAboveBound");
    const tx = burnReserve.connect(operator).closeBuyback(bb, need, id("purchase:INC-032"));
    await expect(tx).to.emit(burnReserve, "BuybackClosed");
    const closed = await burnReserve.getBuyback(bb);
    expect(closed.state).to.equal(BuybackState.CLOSED);
    expect(await burnReserve.overdueBuybacks()).to.deep.equal([]);
    expect(await burnReserve.edsdOutstanding()).to.equal(0n);
  });

  it("stuck funds, USDvf bridged out with a wrong remote token: the USDvf sits in the L2 bridge escrow under another pair for good; no EDMA role can release it", async function () {
    const b = await loadFixture(deployBridgeFixture);
    await b.mintFree(b.alice, u(100));
    await b.edsd.connect(b.alice).approve(b.addr.l2Bridge, u(50));
    await b.l2Bridge.connect(b.alice).bridgeERC20(b.addr.edsd, b.stranger.address, u(50), GAS, "0x");
    expect(await b.l2Bridge.deposits(b.addr.edsd, b.stranger.address)).to.equal(u(50));
    await expect(b.relayToL1(0)).to.emit(b.l1Messenger, "FailedRelayedMessage");
    await expect(b.relayToL1(0)).to.emit(b.l1Messenger, "FailedRelayedMessage"); // replay fails too, for ever
    // EDSD admin powers do not reach the escrow: reclaimFor/reclaim act on locks only; there is no transfer power.
    await expect(b.edsd.connect(b.admin).reclaimFor(b.addr.l2Bridge, id("x"), id("y"))).to.be.revertedWithCustomError(b.edsd, "LockNotLocked");
    expect(await b.edsd.balanceOf(b.addr.l2Bridge)).to.equal(u(50));
    expect(await b.l1Edsd.totalSupply()).to.equal(0n);
  });

  it("stuck funds, USDvf paused when a deposit from L1 lands: the L2 message fails, stays replayable, and pays out on replay after the unpause", async function () {
    const b = await loadFixture(deployBridgeFixture);
    await b.mintFree(b.alice, u(500));
    await b.relayToL1(await b.edsdOut(b.alice, u(300)));
    const back = await b.edsdIn(b.alice, u(100));
    await b.edsd.connect(b.guardian).pause();
    await expect(b.relayToL2(back)).to.emit(b.l2Messenger, "FailedRelayedMessage").withArgs(back);
    await b.edsd.connect(b.admin).unpause();
    await expect(b.relayToL2(back, b.stranger)).to.emit(b.l2Messenger, "RelayedMessage").withArgs(back);
    expect(await b.edsd.balanceOf(b.alice.address)).to.equal(u(300));
    expect(e18(1)).to.be.gt(0n);
  });
});
