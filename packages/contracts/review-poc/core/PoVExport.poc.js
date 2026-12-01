// Adversarial review, 1 Dec 2026 — proof-of-concept tests for the PoV export (exporter, mirror,
// example escrow). Each test PASSES while the flaw it names exists. Not part of the main suite.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { loadFixture, time, takeSnapshot } = require("@nomicfoundation/hardhat-network-helpers");
const {
  id, RecordStatus, APP_A, ROLE_INSPECTOR, ROLE_CARRIER, SCHEMA_ON_BOARD,
  makeClaim, attest, deployExport, passClaim,
} = require("../../test/export/_fixture");

const GAS = 3_000_000;

describe("review-poc/core — PoV export", function () {
  it("LOW: mirror.recordOf ends on a REVOKED record while the gate's recordOf names the VALID replacement, and the result depends on relay order (verify, export, revoke, re-verify in one L2 block)", async function () {
    const f = await loadFixture(deployExport);
    const { gate, exporter, mirror, consumer, ownerA, stranger, chainId } = f;
    const gateAddr = await gate.getAddress();

    const claimA = makeClaim();
    const claimB = makeClaim({ factHash: id("fact.2") }); // same subject, corrected fact
    const sign = async (c) => [
      await attest(gate, f.inspector, c, ROLE_INSPECTOR),
      await attest(gate, f.carrier, c, ROLE_CARRIER),
    ];
    const attsA = await sign(claimA);
    const attsB = await sign(claimB);
    const n = (await gate.recordCount()) + 1n;
    const idOf = (k) => ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
      ["uint256", "address", "bytes32", "bytes32", "uint256"], [chainId, gateAddr, APP_A, claimA.subject, k]
    ));
    const recA = idOf(n);
    const recB = idOf(n + 1n);

    // One L2 block: A verified, A exported (anyone may, e.g. an indexer bot), A revoked by the
    // application owner, B verified. Descending gas prices fix the order inside the block.
    await network.provider.send("evm_setAutomine", [false]);
    const gwei = (x) => ({ gasLimit: GAS, gasPrice: ethers.parseUnits(String(x), "gwei") });
    const txs = [
      await gate.connect(consumer).verify(claimA, attsA, gwei(40)),
      await exporter.connect(stranger).exportRecord(recA, f.MIN_RECORD_GAS, gwei(30)),
      await gate.connect(ownerA).revoke(recA, "wrong fact", gwei(20)),
      await gate.connect(consumer).verify(claimB, attsB, gwei(10)),
    ];
    await network.provider.send("evm_mine");
    await network.provider.send("evm_setAutomine", [true]);
    const receipts = await Promise.all(txs.map((t) => t.wait()));
    expect(new Set(receipts.map((r) => r.blockNumber)).size).to.equal(1);
    expect(receipts.every((r) => r.status === 1)).to.equal(true);

    // L2 truth: the subject's record is B, VALID; A is REVOKED; both carry the same verifiedAt.
    expect(await gate.recordOf(APP_A, claimA.subject)).to.equal(recB);
    expect(await gate.isValid(recB)).to.equal(true);
    expect(await gate.isValid(recA)).to.equal(false);
    expect((await gate.getRecord(recA)).verifiedAt).to.equal((await gate.getRecord(recB)).verifiedAt);

    // Everything is exported: B's record (message 1) and A's revocation (message 2).
    await exporter.exportRecord(recB, f.MIN_RECORD_GAS);
    await exporter.exportStatus(recA, f.MIN_RECORD_GAS);

    const snap = await takeSnapshot();
    // Relay in sending order.
    await f.relay(0);
    await f.relay(1);
    await f.relay(2);
    expect(await mirror.isValid(recB)).to.equal(true);
    expect(await mirror.statusOf(recA)).to.equal(RecordStatus.REVOKED);
    // The mirror has every message and still names the revoked record for the subject, for ever.
    expect(await mirror.recordOf(APP_A, claimA.subject)).to.equal(recA);
    expect(await mirror.recordOf(APP_A, claimA.subject)).to.not.equal(await gate.recordOf(APP_A, claimA.subject));

    // Same three messages, other order → other answer: the mirror's state is not a function of
    // the set of messages (IPoVMirror: "its state is a pure function of the messages").
    await snap.restore();
    await f.relay(0);
    await f.relay(2);
    await f.relay(1);
    expect(await mirror.recordOf(APP_A, claimA.subject)).to.equal(recB);
  });

  it("INFORMATIONAL: the example escrow never marks a record as used: the same record releases every later funding, including one made after the record was revoked on L2", async function () {
    const f = await loadFixture(deployExport);
    const depositor = f.stranger;
    const beneficiary = f.outsider;
    const token = await (await ethers.getContractFactory("ExportTestToken")).deploy();
    const escrow = await (await ethers.getContractFactory("PoVGatedEscrowExample")).deploy(
      await f.mirror.getAddress(), await token.getAddress(), APP_A, id("subject.1"), SCHEMA_ON_BOARD,
      beneficiary.address, depositor.address, (await time.latest()) + 30 * 24 * 3600
    );
    const AMOUNT = ethers.parseEther("1000");
    await token.mint(depositor.address, AMOUNT * 2n);
    await token.connect(depositor).approve(await escrow.getAddress(), AMOUNT * 2n);

    const recordId = await passClaim(f);
    await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
    await f.relay(0);

    await escrow.connect(depositor).fund(AMOUNT);
    await escrow.release(recordId);

    // The record is revoked on L2. Only the party that loses from it has a reason to export
    // the status; the beneficiary does not, and until it lands the old record keeps paying.
    await f.gate.connect(f.ownerA).revoke(recordId, "fraud found");
    await escrow.connect(depositor).fund(AMOUNT); // second tranche
    await escrow.connect(beneficiary).release(recordId);
    expect(await token.balanceOf(beneficiary.address)).to.equal(AMOUNT * 2n);
    expect(await f.gate.isValid(recordId)).to.equal(false);
  });

  // Attacks that did NOT work.
  describe("attempted, not broken", function () {
    it("a relay that runs out of gas inside the mirror leaves no partial state and the message is replayable to the full result", async function () {
      const f = await loadFixture(deployExport);
      const recordId = await passClaim(f);
      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
      const m = await f.l2Messenger.sentMessage(0);
      // Starve the target: far less than receiveRecord needs.
      const tx = await f.l1Messenger.relayCrafted(m.sender, m.target, m.message, { gasLimit: 150_000 }).catch((e) => e);
      expect(tx).to.be.instanceOf(Error);
      expect(await f.mirror.isKnown(recordId)).to.equal(false);
      expect(await f.mirror.claimedBy((await f.gate.getRecord(recordId)).uniquenessKey)).to.equal(ethers.ZeroHash);
      await f.relay(0);
      expect(await f.mirror.isValid(recordId)).to.equal(true);
    });

    it("exporter nonces cannot be used to resurrect a revoked record: any number of later VALID-looking exports keeps it REVOKED on L1", async function () {
      const f = await loadFixture(deployExport);
      const recordId = await passClaim(f);
      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS); // 0: VALID, nonce 1
      await f.exporter.exportStatus(recordId, f.MIN_RECORD_GAS); // 1: VALID, nonce 2
      await f.gate.connect(f.ownerA).revoke(recordId, "x");
      await f.exporter.exportStatus(recordId, f.MIN_RECORD_GAS); // 2: REVOKED, nonce 3
      // Revocation first, then every older message, including a crafted replay of each.
      for (const i of [2, 1, 0]) await f.relay(i);
      for (const i of [0, 1, 2]) await f.l1Messenger.forceRelay(i);
      expect(await f.mirror.statusOf(recordId)).to.equal(RecordStatus.REVOKED);
      expect(await f.mirror.isValid(recordId)).to.equal(false);
    });
  });
});
