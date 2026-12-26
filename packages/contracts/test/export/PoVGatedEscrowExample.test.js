const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const {
  id, RecordStatus, APP_A, APP_B, SCHEMA_ON_BOARD, SCHEMA_CUSTOMS,
  deployExport, passClaim, revoke,
} = require("./_fixture");

const AMOUNT = ethers.parseEther("1000");
const SUBJECT = id("subject.1"); // the default subject of makeClaim()
/// Wait the example escrow imposes between a record's arrival on L1 and a release against it.
const RELEASE_DELAY = 3 * 24 * 3600;

/// The example L1 consumer: an escrow for (APP_A, SUBJECT) under SCHEMA_ON_BOARD, funded.
async function deployEscrow() {
  const f = await deployExport();
  const depositor = f.stranger;
  const beneficiary = f.outsider;

  const token = await (await ethers.getContractFactory("ExportTestToken")).deploy();
  const refundAfter = (await time.latest()) + 30 * 24 * 3600;
  const Escrow = await ethers.getContractFactory("PoVGatedEscrowExample");
  const mirrorAddr = await f.mirror.getAddress();
  const tokenAddr = await token.getAddress();
  const deploy = (appId, subject, schemaId) =>
    Escrow.deploy(
      mirrorAddr, tokenAddr, appId, subject, schemaId, beneficiary.address, depositor.address, refundAfter, RELEASE_DELAY
    );

  const escrow = await deploy(APP_A, SUBJECT, SCHEMA_ON_BOARD);
  await token.mint(depositor.address, AMOUNT * 10n);
  await token.connect(depositor).approve(await escrow.getAddress(), AMOUNT);
  await escrow.connect(depositor).fund(AMOUNT);

  const fundNew = async (appId, subject, schemaId) => {
    const e = await deploy(appId, subject, schemaId);
    await token.connect(depositor).approve(await e.getAddress(), AMOUNT);
    await e.connect(depositor).fund(AMOUNT);
    return e;
  };

  return { ...f, token, escrow, depositor, beneficiary, refundAfter, fundNew, deployUnfunded: deploy };
}

/// Export a record and relay it to L1; by default also let the escrow's release delay pass.
/// Returns the index of the message.
async function mirrorRecord(f, recordId, { wait = true } = {}) {
  const index = await f.l2Messenger.sentCount();
  await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
  await f.relay(index);
  if (wait) await time.increase(RELEASE_DELAY);
  return index;
}

describe("PoVGatedEscrowExample (example L1 consumer of the mirror)", function () {
  it("releases to the beneficiary once the mirror reports a VALID record for the subject", async function () {
    const f = await loadFixture(deployEscrow);
    const recordId = await passClaim(f); // the event is proven on L2…
    await mirrorRecord(f, recordId); // …and the record reaches L1

    await expect(f.escrow.connect(f.carrier).release(recordId)) // anyone may trigger it
      .to.emit(f.escrow, "EscrowReleased")
      .withArgs(recordId, await f.gate.recordHash(recordId), f.beneficiary.address, AMOUNT);
    expect(await f.token.balanceOf(f.beneficiary.address)).to.equal(AMOUNT);
    expect(await f.token.balanceOf(await f.escrow.getAddress())).to.equal(0);

    // The record is spent here (see "the two protections" below) …
    await expect(f.escrow.release(recordId)).to.be.revertedWithCustomError(f.escrow, "EscrowRecordAlreadyUsed");
    // … and an escrow that holds nothing pays nothing and spends no record.
    const empty = await f.deployUnfunded(APP_A, SUBJECT, SCHEMA_ON_BOARD);
    await expect(empty.release(recordId)).to.be.revertedWithCustomError(empty, "NothingToRelease");
    expect(await empty.recordUsed(recordId)).to.equal(false);
  });

  it("refuses a record that exists on L2 but is unknown on L1", async function () {
    const f = await loadFixture(deployEscrow);
    const recordId = await passClaim(f);
    await expect(f.escrow.release(recordId))
      .to.be.revertedWithCustomError(f.escrow, "EscrowRecordUnknown").withArgs(recordId);

    // Exported but not relayed yet: still unknown.
    await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
    await expect(f.escrow.release(recordId)).to.be.revertedWithCustomError(f.escrow, "EscrowRecordUnknown");
    await expect(f.escrow.release(id("made up"))).to.be.revertedWithCustomError(f.escrow, "EscrowRecordUnknown");
    expect(await f.token.balanceOf(f.beneficiary.address)).to.equal(0);
  });

  it("refuses a VALID record under another schema", async function () {
    const f = await loadFixture(deployEscrow);
    const recordId = await passClaim(f, { schemaId: SCHEMA_CUSTOMS });
    await mirrorRecord(f, recordId);
    expect(await f.mirror.isValid(recordId)).to.equal(true);
    await expect(f.escrow.release(recordId))
      .to.be.revertedWithCustomError(f.escrow, "WrongSchema").withArgs(SCHEMA_ON_BOARD, SCHEMA_CUSTOMS);
  });

  it("refuses a VALID record about another subject", async function () {
    const f = await loadFixture(deployEscrow);
    const other = id("subject.other");
    const recordId = await passClaim(f, { subject: other });
    await mirrorRecord(f, recordId);
    await expect(f.escrow.release(recordId))
      .to.be.revertedWithCustomError(f.escrow, "WrongSubject").withArgs(SUBJECT, other);
  });

  it("refuses a VALID record of another application with the same subject and schema", async function () {
    const f = await loadFixture(deployEscrow);
    const recordId = await passClaim(f, { appId: APP_B });
    await mirrorRecord(f, recordId);
    await expect(f.escrow.release(recordId))
      .to.be.revertedWithCustomError(f.escrow, "WrongApplication").withArgs(APP_A, APP_B);
  });

  it("refuses once the revocation has reached L1 — and only then", async function () {
    const f = await loadFixture(deployEscrow);
    const recordId = await passClaim(f);
    await mirrorRecord(f, recordId);
    await revoke(f, recordId);

    // The documented delay: revoked on L2, still VALID on L1 until the status is exported and relayed.
    expect(await f.gate.isValid(recordId)).to.equal(false);
    expect(await f.mirror.isValid(recordId)).to.equal(true);
    await f.escrow.release.staticCall(recordId);

    const index = await f.l2Messenger.sentCount();
    await f.exporter.exportStatus(recordId, f.MIN_STATUS_GAS);
    await f.relay(index);

    await expect(f.escrow.release(recordId))
      .to.be.revertedWithCustomError(f.escrow, "EscrowRecordNotValid").withArgs(recordId, RecordStatus.REVOKED);
    expect(await f.token.balanceOf(f.beneficiary.address)).to.equal(0);
  });

  it("refuses a record that was already REVOKED when it was exported", async function () {
    const f = await loadFixture(deployEscrow);
    const recordId = await passClaim(f);
    await revoke(f, recordId);
    await mirrorRecord(f, recordId);
    await expect(f.escrow.release(recordId)).to.be.revertedWithCustomError(f.escrow, "EscrowRecordNotValid");
  });

  it("after a revocation, a new record for the same subject releases", async function () {
    const f = await loadFixture(deployEscrow);
    const first = await passClaim(f);
    await revoke(f, first);
    await time.increase(10);
    const second = await passClaim(f, { factHash: id("fact.2") });
    await mirrorRecord(f, second);
    await mirrorRecord(f, first);

    await expect(f.escrow.release(first)).to.be.revertedWithCustomError(f.escrow, "EscrowRecordNotValid");
    expect(await f.mirror.recordOf(APP_A, SUBJECT)).to.equal(second);
    await f.escrow.release(second);
    expect(await f.token.balanceOf(f.beneficiary.address)).to.equal(AMOUNT);
  });

  it("an escrow for another schema or subject is satisfied only by its own record", async function () {
    const f = await loadFixture(deployEscrow);
    const customs = await f.fundNew(APP_A, id("subject.customs"), SCHEMA_CUSTOMS);
    const onBoard = await passClaim(f);
    await mirrorRecord(f, onBoard);
    await expect(customs.release(onBoard)).to.be.revertedWithCustomError(customs, "WrongSubject");

    const right = await passClaim(f, { subject: id("subject.customs"), schemaId: SCHEMA_CUSTOMS, factHash: id("fact.c") });
    await mirrorRecord(f, right);
    await customs.release(right);
    expect(await f.token.balanceOf(f.beneficiary.address)).to.equal(AMOUNT);
  });

  it("the depositor can take the funds back after the deadline, nobody before or else", async function () {
    const f = await loadFixture(deployEscrow);
    await expect(f.escrow.connect(f.depositor).refund())
      .to.be.revertedWithCustomError(f.escrow, "RefundNotOpen").withArgs(f.refundAfter);
    await time.increaseTo(f.refundAfter);
    await expect(f.escrow.connect(f.beneficiary).refund())
      .to.be.revertedWithCustomError(f.escrow, "NotDepositor").withArgs(f.beneficiary.address);

    const before = await f.token.balanceOf(f.depositor.address);
    await expect(f.escrow.connect(f.depositor).refund()).to.emit(f.escrow, "EscrowRefunded").withArgs(f.depositor.address, AMOUNT);
    expect(await f.token.balanceOf(f.depositor.address)).to.equal(before + AMOUNT);
  });

  // ─── Reference review (D-29): rollup pause, one deadline rule, empty refund ────────────────
  describe("pause, deadline and empty refund (D-29)", function () {
    it("release refuses while the rollup's L1 messenger is paused (EscrowMessengerPaused) and works again after the pause", async function () {
      const f = await loadFixture(deployEscrow);
      const recordId = await passClaim(f);
      await mirrorRecord(f, recordId);
      expect(await f.mirror.MESSENGER()).to.equal(await f.l1Messenger.getAddress());
      await f.l1Messenger.setPaused(true);
      await expect(f.escrow.release(recordId))
        .to.be.revertedWithCustomError(f.escrow, "EscrowMessengerPaused").withArgs(await f.l1Messenger.getAddress());
      expect(await f.escrow.recordUsed(recordId)).to.equal(false);
      await f.l1Messenger.setPaused(false);
      await f.escrow.release(recordId);
      expect(await f.token.balanceOf(f.beneficiary.address)).to.equal(AMOUNT);
    });

    it("one rule at the deadline: release works up to refundAfter - 1 and is closed from refundAfter (EscrowReleaseClosed), when only refund pays", async function () {
      const f = await loadFixture(deployEscrow);
      const recordId = await passClaim(f);
      await mirrorRecord(f, recordId);
      const deadline = BigInt(f.refundAfter);

      // At the deadline a VALID record no longer releases; the depositor's refund does.
      await time.setNextBlockTimestamp(deadline);
      await expect(f.escrow.release(recordId))
        .to.be.revertedWithCustomError(f.escrow, "EscrowReleaseClosed").withArgs(deadline);
      await expect(f.escrow.connect(f.depositor).refund()).to.emit(f.escrow, "EscrowRefunded").withArgs(f.depositor.address, AMOUNT);
      expect(await f.escrow.recordUsed(recordId)).to.equal(false);
      expect(await f.token.balanceOf(f.beneficiary.address)).to.equal(0);
    });

    it("one second before the deadline the record still releases", async function () {
      const f = await loadFixture(deployEscrow);
      const recordId = await passClaim(f);
      await mirrorRecord(f, recordId);
      const deadline = BigInt(f.refundAfter);
      await time.setNextBlockTimestamp(deadline - 1n);
      await f.escrow.release(recordId);
      expect(await f.escrow.recordUsed(recordId)).to.equal(true);
      expect(await f.token.balanceOf(f.beneficiary.address)).to.equal(AMOUNT);
    });

    it("refund reverts NothingToRefund on an empty escrow (after a release, or never funded)", async function () {
      const f = await loadFixture(deployEscrow);
      const recordId = await passClaim(f);
      await mirrorRecord(f, recordId);
      await f.escrow.release(recordId);
      const empty = await f.deployUnfunded(APP_A, SUBJECT, SCHEMA_ON_BOARD);
      await time.increaseTo(f.refundAfter);
      await expect(f.escrow.connect(f.depositor).refund()).to.be.revertedWithCustomError(f.escrow, "NothingToRefund");
      await expect(empty.connect(f.depositor).refund()).to.be.revertedWithCustomError(empty, "NothingToRefund");
    });

    it("a rollup pause does not hold a refund back", async function () {
      const f = await loadFixture(deployEscrow);
      await f.l1Messenger.setPaused(true);
      await time.increaseTo(f.refundAfter);
      await f.escrow.connect(f.depositor).refund();
      expect(await f.token.balanceOf(await f.escrow.getAddress())).to.equal(0);
    });
  });

  // ─── Review finding F-7: a record is used once, and only after a wait ──────────────────────
  describe("the two protections of the pattern (review F-7)", function () {
    it("a record releases once: the same record cannot release a later funding", async function () {
      const f = await loadFixture(deployEscrow);
      const recordId = await passClaim(f);
      await mirrorRecord(f, recordId);
      expect(await f.escrow.recordUsed(recordId)).to.equal(false);
      await f.escrow.release(recordId);
      expect(await f.escrow.recordUsed(recordId)).to.equal(true);
      expect(await f.token.balanceOf(f.beneficiary.address)).to.equal(AMOUNT);

      // The review's attack: the record is revoked on L2, nobody exports the revocation, the
      // depositor funds a second tranche, the beneficiary presents the old record again.
      await revoke(f, recordId);
      await f.token.connect(f.depositor).approve(await f.escrow.getAddress(), AMOUNT);
      await f.escrow.connect(f.depositor).fund(AMOUNT);
      expect(await f.mirror.isValid(recordId)).to.equal(true); // L1 still says VALID
      await expect(f.escrow.connect(f.beneficiary).release(recordId))
        .to.be.revertedWithCustomError(f.escrow, "EscrowRecordAlreadyUsed").withArgs(recordId);
      expect(await f.token.balanceOf(f.beneficiary.address)).to.equal(AMOUNT); // nothing more was paid
      expect(await f.token.balanceOf(await f.escrow.getAddress())).to.equal(AMOUNT);
    });

    it("\"used\" is kept per escrow: two escrows of one subject can each use the record once", async function () {
      const f = await loadFixture(deployEscrow);
      const empty = await f.fundNew(APP_A, SUBJECT, SCHEMA_ON_BOARD);
      const recordId = await passClaim(f);
      await mirrorRecord(f, recordId);
      await empty.release(recordId); // pays this escrow's balance …
      await expect(empty.release(recordId)).to.be.revertedWithCustomError(empty, "EscrowRecordAlreadyUsed");
      // … and "used" is per escrow: the other escrow of the same subject can still use the record.
      expect(await f.escrow.recordUsed(recordId)).to.equal(false);
      await f.escrow.release(recordId);
    });

    it("no release before the delay after the record's arrival on L1 has passed", async function () {
      const f = await loadFixture(deployEscrow);
      expect(await f.escrow.releaseDelay()).to.equal(RELEASE_DELAY);
      const recordId = await passClaim(f);
      await mirrorRecord(f, recordId, { wait: false });
      const releasableAt = (await f.mirror.receivedAt(recordId)) + BigInt(RELEASE_DELAY);

      await expect(f.escrow.release(recordId))
        .to.be.revertedWithCustomError(f.escrow, "EscrowReleaseDelayNotOver").withArgs(recordId, releasableAt);
      await time.setNextBlockTimestamp(releasableAt - 1n);
      await expect(f.escrow.release(recordId))
        .to.be.revertedWithCustomError(f.escrow, "EscrowReleaseDelayNotOver").withArgs(recordId, releasableAt);
      expect(await f.escrow.recordUsed(recordId)).to.equal(false);

      await time.setNextBlockTimestamp(releasableAt);
      await f.escrow.release(recordId);
      expect(await f.token.balanceOf(f.beneficiary.address)).to.equal(AMOUNT);
    });

    it("the delay counts from the arrival of the record, not from a later message about it", async function () {
      const f = await loadFixture(deployEscrow);
      const recordId = await passClaim(f);
      await mirrorRecord(f, recordId, { wait: false });
      const receivedAt = await f.mirror.receivedAt(recordId);
      await time.increase(RELEASE_DELAY / 2);
      await mirrorRecord(f, recordId, { wait: false }); // exported and relayed a second time
      expect(await f.mirror.receivedAt(recordId)).to.equal(receivedAt);
      await time.increaseTo(receivedAt + BigInt(RELEASE_DELAY));
      await f.escrow.release(recordId);
    });

    it("a revocation that arrives during the delay stops the release", async function () {
      const f = await loadFixture(deployEscrow);
      const recordId = await passClaim(f);
      await mirrorRecord(f, recordId, { wait: false });

      await revoke(f, recordId); // on L2, while the escrow is still waiting
      expect(await f.exporter.isStatusStale(recordId)).to.equal(true); // a keeper sees it …
      const index = await f.l2Messenger.sentCount();
      await f.exporter.connect(f.carrier).exportStatus(recordId, f.MIN_STATUS_GAS); // … and sends it
      await time.increase(RELEASE_DELAY / 2); // the bridge takes its time, but less than the delay
      await f.relay(index);

      await time.increase(RELEASE_DELAY);
      await expect(f.escrow.release(recordId))
        .to.be.revertedWithCustomError(f.escrow, "EscrowRecordNotValid").withArgs(recordId, RecordStatus.REVOKED);
      expect(await f.token.balanceOf(f.beneficiary.address)).to.equal(0);
    });

    it("RESIDUAL RISK (documented): a revocation nobody sends, or one slower than the delay, does not stop the release", async function () {
      const f = await loadFixture(deployEscrow);
      const recordId = await passClaim(f);
      await mirrorRecord(f, recordId, { wait: false });
      await revoke(f, recordId);
      await time.increase(RELEASE_DELAY);
      // Revoked on L2 for the whole delay; L1 never heard of it.
      expect(await f.gate.isValid(recordId)).to.equal(false);
      expect(await f.exporter.isStatusStale(recordId)).to.equal(true);
      await f.escrow.release(recordId);
      expect(await f.token.balanceOf(f.beneficiary.address)).to.equal(AMOUNT);
    });

    it("the example's events and errors cannot be mistaken for the core's Released / RecordNotValid", async function () {
      const f = await loadFixture(deployEscrow);
      const names = f.escrow.interface.fragments.filter((x) => x.type === "event" || x.type === "error").map((x) => x.name);
      expect(names).to.include.members(["EscrowReleased", "EscrowRecordNotValid", "EscrowRecordAlreadyUsed"]);
      expect(names).to.not.include("Released");
      expect(names).to.not.include("RecordNotValid");
      // Different selectors/topics, not only different names.
      const gateIface = f.gate.interface;
      const escrowError = f.escrow.interface.getError("EscrowRecordNotValid").selector;
      for (const frag of gateIface.fragments.filter((x) => x.type === "error")) {
        expect(gateIface.getError(frag.name).selector).to.not.equal(escrowError);
      }
    });
  });

  it("constructor refuses zero addresses", async function () {
    const f = await loadFixture(deployEscrow);
    const Escrow = await ethers.getContractFactory("PoVGatedEscrowExample");
    const a = f.stranger.address;
    const z = ethers.ZeroAddress;
    for (const args of [[z, a, a, a], [a, z, a, a], [a, a, z, a], [a, a, a, z]]) {
      await expect(Escrow.deploy(args[0], args[1], APP_A, SUBJECT, SCHEMA_ON_BOARD, args[2], args[3], 0, 0))
        .to.be.revertedWithCustomError(Escrow, "ZeroAddress");
    }
  });
});
