// Round 2 of the internal adversarial review — export, finding L-6, as a regression test: the
// review's proof of concept (review-poc/round2/07) replayed, asserting that the attack now FAILS.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const {
  id, RecordStatus, APP_A, SCHEMA_ON_BOARD, SCHEMA_ON_BOARD_2,
  deployExport, passClaim, revoke,
} = require("../export/_fixture");

const SUBJECT = id("subject.1"); // the default subject of makeClaim()
const AMOUNT = 1_000_000n;
const RELEASE_DELAY = 3 * 24 * 3600;

describe("ROUND 2 regression — PoVMirror: a record the mirror can prove revoked no longer reads VALID", function () {
  it("L-6: once a LATER record of the subject is mirrored, statusOf / isValid / getRecord report the earlier one REVOKED without any revocation message (storedStatusOf still says what was delivered), and the example escrow refuses it", async function () {
    const f = await loadFixture(deployExport);
    const { gate, mirror, exporter } = f;
    const depositor = f.stranger;
    const beneficiary = f.outsider;

    const token = await (await ethers.getContractFactory("ExportTestToken")).deploy();
    const escrow = await (await ethers.getContractFactory("PoVGatedEscrowExample")).deploy(
      await mirror.getAddress(), await token.getAddress(), APP_A, SUBJECT, SCHEMA_ON_BOARD,
      beneficiary.address, depositor.address, (await time.latest()) + 365 * 24 * 3600, RELEASE_DELAY
    );
    await token.mint(depositor.address, AMOUNT);
    await token.connect(depositor).approve(await escrow.getAddress(), AMOUNT);
    await escrow.connect(depositor).fund(AMOUNT);

    // L2: record A passes under SCHEMA_ON_BOARD and is exported; L1 receives it.
    const recA = await passClaim(f);
    await exporter.exportRecord(recA, f.MIN_RECORD_GAS); // message 0
    await f.relay(0);
    await time.increase(RELEASE_DELAY + 1);
    expect(await mirror.isValid(recA)).to.equal(true);
    expect(await mirror.isSuperseded(recA)).to.equal(false);

    // L2: A is revoked and the subject verified again under ANOTHER schema. Only the new record
    // is exported: nobody sends A's revocation.
    await revoke(f, recA);
    const recC = await passClaim(f, { schemaId: SCHEMA_ON_BOARD_2, factHash: id("fact.replacement") });
    await exporter.exportRecord(recC, f.MIN_RECORD_GAS); // message 1
    await f.relay(1);

    expect(await gate.isValid(recA)).to.equal(false);
    expect(await mirror.recordOf(APP_A, SUBJECT)).to.equal(recC);
    // Every per-record view now agrees with what the mirror can prove …
    expect(await mirror.isSuperseded(recA)).to.equal(true);
    expect(await mirror.isValid(recA)).to.equal(false);
    expect(await mirror.statusOf(recA)).to.equal(RecordStatus.REVOKED);
    expect((await mirror.getRecord(recA)).status).to.equal(RecordStatus.REVOKED);
    // … while the status as delivered stays readable, and the exporter still shows it unsent.
    expect(await mirror.storedStatusOf(recA)).to.equal(RecordStatus.VALID);
    expect(await exporter.isStatusStale(recA)).to.equal(true);
    // The later record is untouched.
    expect(await mirror.isSuperseded(recC)).to.equal(false);
    expect(await mirror.isValid(recC)).to.equal(true);
    expect(await mirror.statusOf(recC)).to.equal(RecordStatus.VALID);
    expect(await mirror.storedStatusOf(recC)).to.equal(RecordStatus.VALID);

    // The escrow pays on neither: the real record has the wrong schema, the superseded one is REVOKED.
    await expect(escrow.release(recC)).to.be.revertedWithCustomError(escrow, "WrongSchema");
    await expect(escrow.connect(beneficiary).release(recA))
      .to.be.revertedWithCustomError(escrow, "EscrowRecordNotValid").withArgs(recA, RecordStatus.REVOKED);
    expect(await token.balanceOf(beneficiary.address)).to.equal(0n);
    expect(await token.balanceOf(await escrow.getAddress())).to.equal(AMOUNT);

    // When A's revocation finally arrives the stored status follows; nothing else changes.
    await exporter.exportStatus(recA, f.MIN_STATUS_GAS); // message 2
    await expect(f.relay(2)).to.emit(mirror, "StatusMirrored").withArgs(recA, RecordStatus.VALID, RecordStatus.REVOKED, 2n);
    expect(await mirror.storedStatusOf(recA)).to.equal(RecordStatus.REVOKED);
    expect(await mirror.statusOf(recA)).to.equal(RecordStatus.REVOKED);
    expect(await mirror.recordOf(APP_A, SUBJECT)).to.equal(recC);
  });

  it("L-6: the answer does not depend on the order of delivery — the later record arriving FIRST makes the earlier one read REVOKED from the moment it is mirrored; unknown records stay NONE", async function () {
    const f = await loadFixture(deployExport);
    const { mirror, exporter } = f;
    const recA = await passClaim(f);
    await exporter.exportRecord(recA, f.MIN_RECORD_GAS); // message 0 (carries VALID)
    await revoke(f, recA);
    await time.increase(10);
    const recC = await passClaim(f, { schemaId: SCHEMA_ON_BOARD_2, factHash: id("fact.replacement") });
    await exporter.exportRecord(recC, f.MIN_RECORD_GAS); // message 1

    expect(await mirror.statusOf(recA)).to.equal(RecordStatus.NONE);
    expect(await mirror.storedStatusOf(recA)).to.equal(RecordStatus.NONE);
    expect(await mirror.isSuperseded(recA)).to.equal(false);
    await f.relay(1); // C first
    expect(await mirror.statusOf(recA)).to.equal(RecordStatus.NONE);
    await f.relay(0); // then A, with the VALID status it had when it was exported
    expect(await mirror.storedStatusOf(recA)).to.equal(RecordStatus.VALID);
    expect(await mirror.statusOf(recA)).to.equal(RecordStatus.REVOKED);
    expect(await mirror.isValid(recA)).to.equal(false);
    expect((await mirror.getRecord(recA)).status).to.equal(RecordStatus.REVOKED);
    expect(await mirror.recordOf(APP_A, SUBJECT)).to.equal(recC);
    expect(await mirror.isValid(recC)).to.equal(true);
  });

  it("L-6 (escrow): release requires the record to be the one the mirror holds for the subject", async function () {
    const f = await loadFixture(deployExport);
    const { mirror, exporter } = f;
    const token = await (await ethers.getContractFactory("ExportTestToken")).deploy();
    const escrow = await (await ethers.getContractFactory("PoVGatedEscrowExample")).deploy(
      await mirror.getAddress(), await token.getAddress(), APP_A, SUBJECT, SCHEMA_ON_BOARD,
      f.outsider.address, f.stranger.address, (await time.latest()) + 365 * 24 * 3600, 0
    );
    await token.mint(await escrow.getAddress(), AMOUNT);
    const recA = await passClaim(f);
    await exporter.exportRecord(recA, f.MIN_RECORD_GAS);
    await f.relay(0);
    expect(await mirror.recordOf(APP_A, SUBJECT)).to.equal(recA);
    await escrow.release(recA);
    expect(await token.balanceOf(f.outsider.address)).to.equal(AMOUNT);
  });
});
