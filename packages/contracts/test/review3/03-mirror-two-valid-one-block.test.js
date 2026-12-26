// Round 3 of the internal adversarial review — finding 03 (two records of one L2 block both read
// VALID on the mirror), as a regression test: the review's proof of concept
// (review-poc/round3/03) replayed. Fix: fail closed — while more than one record of a subject's
// top group (highest verifiedAt) is stored VALID, `statusOf` / `isValid` / `getRecord` report
// each of them REVOKED; once the missing revocation arrives the survivor reads VALID again.
// `recordOf` is unchanged.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { loadFixture, time, takeSnapshot } = require("@nomicfoundation/hardhat-network-helpers");
const {
  id, RecordStatus, APP_A, SCHEMA_ON_BOARD, ROLE_INSPECTOR, ROLE_CARRIER,
  deployExport, makeClaim, attest,
} = require("../export/_fixture");

const AMOUNT = 1_000_000n;
const RELEASE_DELAY = 3 * 24 * 3600;

async function inOneBlock(sends) {
  await network.provider.send("evm_setAutomine", [false]);
  const txs = [];
  try {
    for (const [i, send] of sends.entries()) {
      txs.push(await send({ gasLimit: 3_000_000, gasPrice: ethers.parseUnits(String(200 - 10 * i), "gwei") }));
    }
    await network.provider.send("evm_mine");
  } finally {
    await network.provider.send("evm_setAutomine", [true]);
  }
  const receipts = await Promise.all(txs.map((t) => t.wait()));
  expect(new Set(receipts.map((r) => r.blockNumber)).size).to.equal(1);
  return receipts;
}

async function scenario() {
  const f = await deployExport();
  const { gate } = f;
  const sign = async (claim) => [
    await attest(gate, f.inspector, claim, ROLE_INSPECTOR),
    await attest(gate, f.carrier, claim, ROLE_CARRIER),
  ];
  // As in the PoC: a subject for which the first (revoked) record has the LOWER id, so that
  // `recordOf` names it while both are stored VALID.
  let subject, claimA, claimB, attsA, attsB, dryA, dryB;
  for (let n = 0; n < 64; n++) {
    subject = id(`subject.r3.${n}`);
    claimA = makeClaim({ subject });
    claimB = makeClaim({ subject, factHash: id("fact.2") });
    attsA = await sign(claimA);
    attsB = await sign(claimB);
    const snap = await takeSnapshot();
    dryA = (await gate.connect(f.consumer).verify.staticCall(claimA, attsA)).recordId;
    await gate.connect(f.consumer).verify(claimA, attsA);
    await gate.connect(f.ownerA).revoke(dryA, "wrong fact");
    dryB = (await gate.connect(f.consumer).verify.staticCall(claimB, attsB)).recordId;
    await snap.restore();
    if (BigInt(dryA) < BigInt(dryB)) break;
  }
  expect(BigInt(dryA)).to.be.lt(BigInt(dryB));

  const token = await (await ethers.getContractFactory("ExportTestToken")).deploy();
  const escrow = await (await ethers.getContractFactory("PoVGatedEscrowExample")).deploy(
    await f.mirror.getAddress(), await token.getAddress(), APP_A, subject, SCHEMA_ON_BOARD,
    f.outsider.address, f.stranger.address, (await time.latest()) + 365 * 24 * 3600, RELEASE_DELAY
  );
  await token.mint(await escrow.getAddress(), AMOUNT);

  await inOneBlock([
    (o) => gate.connect(f.consumer).verify(claimA, attsA, o),
    (o) => f.exporter.connect(f.stranger).exportRecord(dryA, f.MIN_RECORD_GAS, o), // message 0, VALID
    (o) => gate.connect(f.ownerA).revoke(dryA, "wrong fact", o),
    (o) => gate.connect(f.consumer).verify(claimB, attsB, o),
  ]);
  await f.exporter.exportRecord(dryB, f.MIN_RECORD_GAS); // message 1
  await f.exporter.exportStatus(dryA, f.MIN_STATUS_GAS); // message 2: A's revocation
  return { ...f, subject, recA: dryA, recB: dryB, token, escrow };
}

describe("ROUND 3 regression — mirror: two stored-VALID records of one L2 block fail closed", function () {
  it("03: the PoC's attack fails — with A's revocation not yet delivered, neither A nor B reads VALID, and the escrow refuses A (and B)", async function () {
    const f = await loadFixture(scenario);
    const { mirror, gate, escrow, token } = f;
    expect(await gate.isValid(f.recA)).to.equal(false);
    expect(await gate.isValid(f.recB)).to.equal(true);
    expect((await gate.getRecord(f.recA)).verifiedAt).to.equal((await gate.getRecord(f.recB)).verifiedAt);

    await f.relay(1);
    await f.relay(0);
    await time.increase(RELEASE_DELAY + 1);

    // Both stored VALID (that is what the messages said) …
    expect(await mirror.storedStatusOf(f.recA)).to.equal(RecordStatus.VALID);
    expect(await mirror.storedStatusOf(f.recB)).to.equal(RecordStatus.VALID);
    // … but the mirror knows at most one is VALID on L2 and cannot tell which: both read REVOKED.
    for (const r of [f.recA, f.recB]) {
      expect(await mirror.isValid(r)).to.equal(false);
      expect(await mirror.statusOf(r)).to.equal(RecordStatus.REVOKED);
      expect((await mirror.getRecord(r)).status).to.equal(RecordStatus.REVOKED);
      expect(await mirror.isSuperseded(r)).to.equal(false);
    }
    expect(await mirror.recordOf(APP_A, f.subject)).to.equal(f.recA); // unchanged rule 3: lowest id
    await expect(escrow.connect(f.outsider).release(f.recA))
      .to.be.revertedWithCustomError(escrow, "EscrowRecordNotValid").withArgs(f.recA, RecordStatus.REVOKED);
    await expect(escrow.connect(f.outsider).release(f.recB)).to.be.reverted;
    expect(await token.balanceOf(f.outsider.address)).to.equal(0n);
  });

  it("03: when A's revocation arrives the survivor B reads VALID again, recordOf names B (the gate's record), and the escrow pays on B only — the same in every order of the three messages", async function () {
    const f = await loadFixture(scenario);
    const snap = await takeSnapshot();
    for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
      await snap.restore();
      for (const i of order) await f.relay(i);
      const label = order.join(",");
      expect(await f.mirror.statusOf(f.recA), label).to.equal(RecordStatus.REVOKED);
      expect(await f.mirror.statusOf(f.recB), label).to.equal(RecordStatus.VALID);
      expect(await f.mirror.recordOf(APP_A, f.subject), label).to.equal(await f.gate.recordOf(APP_A, f.subject));
    }
    await time.increase(RELEASE_DELAY + 1);
    await expect(f.escrow.connect(f.outsider).release(f.recA)).to.be.reverted;
    await f.escrow.connect(f.outsider).release(f.recB);
    expect(await f.token.balanceOf(f.outsider.address)).to.equal(AMOUNT);
  });
});
