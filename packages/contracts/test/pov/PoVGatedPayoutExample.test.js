// PoVGatedPayoutExample: a third-party application ("consumer") on EDMA L2 that pays out only
// when the PoV gate passes a claim for a job. The example of the integration guide, section
// "Building your own application on the verification layer". It runs against the real PoV core:
// its own application space, a local schema, two attestors of two organisations.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const core = require("./_fixture");

const { id, Outcome, RecordStatus } = core;

const APP = id("app.example.payout");
const SCHEMA = id("schema.example.delivery.v1");
const ROLE_CARRIER = id("CARRIER");
const ROLE_RECEIVER = id("RECEIVER");
const ORG_CARRIER = id("org.example.carrier");
const ORG_RECEIVER = id("org.example.receiver");
const FACT_DELIVERY = id("DELIVERY_NOTE");
const PURPOSE_PAYOUT = id("PAYOUT");
const AMOUNT = 1_000n * 10n ** 18n;

async function deployPayout() {
  const f = await core.deployCore();
  const [, , , , , , , , , , , , , , owner, payer, payee, carrier, receiver, outsider] = await ethers.getSigners();

  // Network admin: register the application space (registration is closed by default).
  await f.registry.connect(f.admin).registerApplication(APP, owner.address, "Example payout");
  // Application owner: a local schema (its own fact type and purpose, no network approval needed).
  await f.registry.connect(owner).setSchema(APP, SCHEMA, {
    requiredRoles: [ROLE_CARRIER, ROLE_RECEIVER],
    minAttestations: 2,
    maxAgeSeconds: 3600,
    factType: FACT_DELIVERY,
    purpose: PURPOSE_PAYOUT,
    globalFact: false,
    active: true,
  });
  await f.registry.connect(owner).admitAttestor(APP, carrier.address, ORG_CARRIER, [ROLE_CARRIER]);
  await f.registry.connect(owner).admitAttestor(APP, receiver.address, ORG_RECEIVER, [ROLE_RECEIVER]);

  const token = await (await ethers.getContractFactory("ExportTestToken")).deploy();
  const example = await (await ethers.getContractFactory("PoVGatedPayoutExample")).deploy(
    await f.gate.getAddress(), APP, SCHEMA, await token.getAddress()
  );
  await f.registry.connect(owner).setConsumer(APP, await example.getAddress(), true);

  await token.mint(payer.address, 10n * AMOUNT);
  await token.connect(payer).approve(await example.getAddress(), 10n * AMOUNT);
  return { ...f, owner, payer, payee, carrier, receiver, outsider, token, example };
}

describe("PoVGatedPayoutExample (integration guide: a consumer contract on the gate)", function () {
  let f;
  beforeEach(async function () {
    f = await loadFixture(deployPayout);
  });

  async function evidence(jobId, opts = {}) {
    const claim = {
      appId: APP,
      subject: await f.example.subjectOf(jobId),
      schemaId: SCHEMA,
      povHash: opts.povHash ?? id(`delivery-evidence:${jobId}`),
      factHash: opts.factHash ?? id(`delivery-note:${jobId}`),
    };
    const consumer = opts.consumer ?? f.example;
    const signers = opts.signers ?? [[f.carrier, ROLE_CARRIER], [f.receiver, ROLE_RECEIVER]];
    const attestations = [];
    for (const [signer, role] of signers) attestations.push(await core.attest(f.gate, signer, claim, role, { consumer }));
    return { claim, attestations };
  }

  async function open(jobId) {
    await f.example.connect(f.payer).openJob(jobId, f.payee.address, AMOUNT);
  }

  it("subjectOf names the chain, the contract and the job", async function () {
    const { chainId } = await ethers.provider.getNetwork();
    const jobId = id("job-1");
    const expected = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(["uint256", "address", "bytes32"], [chainId, await f.example.getAddress(), jobId])
    );
    expect(await f.example.subjectOf(jobId)).to.equal(expected);
  });

  it("pays on PASS in the same transaction; the record names this contract as consumer", async function () {
    const jobId = id("job-1");
    await open(jobId);
    const ev = await evidence(jobId);
    const r = await f.example.complete.staticCall(jobId, ev.claim.povHash, ev.claim.factHash, ev.attestations);
    expect(r.paid).to.equal(true);
    expect(r.outcome).to.equal(BigInt(Outcome.PASS));
    await expect(f.example.connect(f.outsider).complete(jobId, ev.claim.povHash, ev.claim.factHash, ev.attestations))
      .to.emit(f.example, "JobPaid")
      .withArgs(jobId, r.recordId, f.payee.address, AMOUNT)
      .and.to.emit(f.gate, "ClaimPassed");
    expect(await f.token.balanceOf(f.payee.address)).to.equal(AMOUNT);
    const job = await f.example.getJob(jobId);
    expect(job.paid).to.equal(true);
    expect(job.recordId).to.equal(r.recordId);
    const record = await f.gate.getRecord(r.recordId);
    expect(record.consumer).to.equal(await f.example.getAddress());
    expect(record.subject).to.equal(ev.claim.subject);
    expect(record.status).to.equal(BigInt(RecordStatus.VALID));
    expect(await f.example.jobRecordValid(jobId)).to.equal(true);
    // A paid job is closed.
    await expect(f.example.complete(jobId, ev.claim.povHash, ev.claim.factHash, ev.attestations))
      .to.be.revertedWithCustomError(f.example, "JobClosed")
      .withArgs(jobId);
  });

  it("a rejected claim is a verdict: no revert, nothing paid, the job stays open", async function () {
    const jobId = id("job-2");
    await open(jobId);
    const missingRole = await evidence(jobId, { signers: [[f.carrier, ROLE_CARRIER]] });
    await expect(f.example.complete(jobId, missingRole.claim.povHash, missingRole.claim.factHash, missingRole.attestations))
      .to.emit(f.example, "JobRejected")
      .withArgs(jobId, Outcome.FAIL_INCOMPLETE, "E_INSUFFICIENT_ATTESTATIONS");
    expect(await f.token.balanceOf(f.payee.address)).to.equal(0n);
    expect((await f.example.getJob(jobId)).paid).to.equal(false);
    const good = await evidence(jobId);
    await f.example.complete(jobId, good.claim.povHash, good.claim.factHash, good.attestations);
    expect(await f.token.balanceOf(f.payee.address)).to.equal(AMOUNT);
  });

  it("attestations signed for another consumer fail E_SIG_INVALID", async function () {
    const jobId = id("job-3");
    await open(jobId);
    const ev = await evidence(jobId, { consumer: f.outsider.address });
    await expect(f.example.complete(jobId, ev.claim.povHash, ev.claim.factHash, ev.attestations))
      .to.emit(f.example, "JobRejected")
      .withArgs(jobId, Outcome.FAIL_SIG, "E_SIG_INVALID");
  });

  it("one claim: the same fact cannot pay a second job (E_FACT_ALREADY_CLAIMED)", async function () {
    const [a, b] = [id("job-a"), id("job-b")];
    await open(a);
    await open(b);
    const fact = id("delivery-note:DN-1001");
    const first = await evidence(a, { factHash: fact });
    await f.example.complete(a, first.claim.povHash, first.claim.factHash, first.attestations);
    const again = await evidence(b, { factHash: fact });
    await expect(f.example.complete(b, again.claim.povHash, again.claim.factHash, again.attestations))
      .to.emit(f.example, "JobRejected")
      .withArgs(b, Outcome.FAIL_DUPLICATE, "E_FACT_ALREADY_CLAIMED");
    expect(await f.token.balanceOf(f.payee.address)).to.equal(AMOUNT);
  });

  it("caller errors revert: paused gate, consumer not registered", async function () {
    const jobId = id("job-4");
    await open(jobId);
    const ev = await evidence(jobId);
    await f.gate.connect(f.guardian).pause();
    await expect(f.example.complete(jobId, ev.claim.povHash, ev.claim.factHash, ev.attestations))
      .to.be.revertedWithCustomError(f.gate, "GatePaused");
    await f.gate.connect(f.admin).unpause();
    await f.registry.connect(f.owner).setConsumer(APP, await f.example.getAddress(), false);
    await expect(f.example.complete(jobId, ev.claim.povHash, ev.claim.factHash, ev.attestations))
      .to.be.revertedWithCustomError(f.gate, "NotConsumer");
    expect((await f.example.getJob(jobId)).paid).to.equal(false);
    await expect(f.example.complete(id("nope"), ev.claim.povHash, ev.claim.factHash, ev.attestations))
      .to.be.revertedWithCustomError(f.example, "JobUnknown");
  });

  it("revocation after payout: the record reads REVOKED, the payout stays", async function () {
    const jobId = id("job-5");
    await open(jobId);
    const ev = await evidence(jobId);
    const r = await f.example.complete.staticCall(jobId, ev.claim.povHash, ev.claim.factHash, ev.attestations);
    await f.example.complete(jobId, ev.claim.povHash, ev.claim.factHash, ev.attestations);
    await f.gate.connect(f.owner).revoke(r.recordId, "delivery note withdrawn by the receiver");
    expect(await f.example.jobRecordValid(jobId)).to.equal(false);
    expect(await f.token.balanceOf(f.payee.address)).to.equal(AMOUNT);
  });

  it("the payer can cancel an unpaid job and only then; open checks its inputs", async function () {
    const jobId = id("job-6");
    await open(jobId);
    await expect(f.example.connect(f.outsider).cancelJob(jobId)).to.be.revertedWithCustomError(f.example, "NotPayer");
    const before = await f.token.balanceOf(f.payer.address);
    await expect(f.example.connect(f.payer).cancelJob(jobId)).to.emit(f.example, "JobCancelled").withArgs(jobId, f.payer.address, AMOUNT);
    expect(await f.token.balanceOf(f.payer.address)).to.equal(before + AMOUNT);
    await expect(f.example.connect(f.payer).cancelJob(jobId)).to.be.revertedWithCustomError(f.example, "JobClosed");
    await expect(f.example.connect(f.payer).openJob(jobId, f.payee.address, AMOUNT)).to.be.revertedWithCustomError(f.example, "JobExists");
    await expect(f.example.connect(f.payer).openJob(id("j"), ethers.ZeroAddress, AMOUNT)).to.be.revertedWithCustomError(f.example, "ZeroAddress");
    await expect(f.example.connect(f.payer).openJob(id("j"), f.payee.address, 0)).to.be.revertedWithCustomError(f.example, "ZeroAmount");
    await expect(f.example.connect(f.payer).openJob(ethers.ZeroHash, f.payee.address, AMOUNT)).to.be.revertedWithCustomError(f.example, "ZeroJobId");
  });
});
