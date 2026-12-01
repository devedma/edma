const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const {
  id, RecordStatus, APP_A, APP_B, SCHEMA_ON_BOARD, SCHEMA_CUSTOMS,
  deployExport, passClaim, revoke,
} = require("./_fixture");

const AMOUNT = ethers.parseEther("1000");
const SUBJECT = id("subject.1"); // the default subject of makeClaim()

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
    Escrow.deploy(mirrorAddr, tokenAddr, appId, subject, schemaId, beneficiary.address, depositor.address, refundAfter);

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

  return { ...f, token, escrow, depositor, beneficiary, refundAfter, fundNew };
}

/// Export a record and relay it to L1. Returns the index of the message.
async function mirrorRecord(f, recordId) {
  const index = await f.l2Messenger.sentCount();
  await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
  await f.relay(index);
  return index;
}

describe("PoVGatedEscrowExample (example L1 consumer of the mirror)", function () {
  it("releases to the beneficiary once the mirror reports a VALID record for the subject", async function () {
    const f = await loadFixture(deployEscrow);
    const recordId = await passClaim(f); // the event is proven on L2…
    await mirrorRecord(f, recordId); // …and the record reaches L1

    await expect(f.escrow.connect(f.carrier).release(recordId)) // anyone may trigger it
      .to.emit(f.escrow, "Released")
      .withArgs(recordId, await f.gate.recordHash(recordId), f.beneficiary.address, AMOUNT);
    expect(await f.token.balanceOf(f.beneficiary.address)).to.equal(AMOUNT);
    expect(await f.token.balanceOf(await f.escrow.getAddress())).to.equal(0);

    await expect(f.escrow.release(recordId)).to.be.revertedWithCustomError(f.escrow, "NothingToRelease");
  });

  it("refuses a record that exists on L2 but is unknown on L1", async function () {
    const f = await loadFixture(deployEscrow);
    const recordId = await passClaim(f);
    await expect(f.escrow.release(recordId))
      .to.be.revertedWithCustomError(f.escrow, "RecordUnknown").withArgs(recordId);

    // Exported but not relayed yet: still unknown.
    await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
    await expect(f.escrow.release(recordId)).to.be.revertedWithCustomError(f.escrow, "RecordUnknown");
    await expect(f.escrow.release(id("made up"))).to.be.revertedWithCustomError(f.escrow, "RecordUnknown");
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
      .to.be.revertedWithCustomError(f.escrow, "RecordNotValid").withArgs(recordId, RecordStatus.REVOKED);
    expect(await f.token.balanceOf(f.beneficiary.address)).to.equal(0);
  });

  it("refuses a record that was already REVOKED when it was exported", async function () {
    const f = await loadFixture(deployEscrow);
    const recordId = await passClaim(f);
    await revoke(f, recordId);
    await mirrorRecord(f, recordId);
    await expect(f.escrow.release(recordId)).to.be.revertedWithCustomError(f.escrow, "RecordNotValid");
  });

  it("after a revocation, a new record for the same subject releases", async function () {
    const f = await loadFixture(deployEscrow);
    const first = await passClaim(f);
    await revoke(f, first);
    await time.increase(10);
    const second = await passClaim(f, { factHash: id("fact.2") });
    await mirrorRecord(f, second);
    await mirrorRecord(f, first);

    await expect(f.escrow.release(first)).to.be.revertedWithCustomError(f.escrow, "RecordNotValid");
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
    await expect(f.escrow.connect(f.depositor).refund()).to.emit(f.escrow, "Refunded").withArgs(f.depositor.address, AMOUNT);
    expect(await f.token.balanceOf(f.depositor.address)).to.equal(before + AMOUNT);
  });

  it("constructor refuses zero addresses", async function () {
    const f = await loadFixture(deployEscrow);
    const Escrow = await ethers.getContractFactory("PoVGatedEscrowExample");
    const a = f.stranger.address;
    const z = ethers.ZeroAddress;
    for (const args of [[z, a, a, a], [a, z, a, a], [a, a, z, a], [a, a, a, z]]) {
      await expect(Escrow.deploy(args[0], args[1], APP_A, SUBJECT, SCHEMA_ON_BOARD, args[2], args[3], 0))
        .to.be.revertedWithCustomError(Escrow, "ZeroAddress");
    }
  });
});
