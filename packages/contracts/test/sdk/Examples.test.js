// The runnable examples of the integration guide (packages/sdk/examples/*.js and
// src/pov/examples/PoVGatedPayoutExample.sol), run against the Hardhat fixtures the SDK tests
// use, with the built SDK under test; and the guard that keeps the guide's code blocks equal to
// the example files they were taken from.
//
// The examples `require("@edma/sdk")` as an integrator would; here that name resolves to the
// build _sdk.js loaded (checked against its sources).
//
// Drift guard: the guide marks each code block taken from an example with
//   <!-- example: <path from the repository root>#<region> -->
// right before the fenced block; the region is the text between `// #region <name>` and
// `// #endregion <name>` in that file. The guide is docs/EDMA_L2_Protocol_and_Integration_Guide.md
// (EDMA_GUIDE_PATH overrides it, for a draft outside the repository). When the guide does not
// exist yet the guard is skipped with a message; every other test runs.
const { expect } = require("chai");
const fs = require("fs");
const path = require("path");
const Module = require("module");
const { ethers, network } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const h = require("../helpers/fixture");
const X = require("../export/_fixture");
const E = require("../energy/_fixture");
const core = require("../pov/_fixture");
const sdk = require("./_sdk");

const id = (s) => ethers.id(s);

// ─── Where things are ─────────────────────────────────────────────────────────
const REPO_ROOT = process.env.EDMA_REPO_DIR || path.resolve(__dirname, "..", "..", "..", "..");
const EXAMPLES_DIR = process.env.EDMA_SDK_DIR
  ? path.join(process.env.EDMA_SDK_DIR, "examples")
  : path.resolve(__dirname, "..", "..", "..", "sdk", "examples");
const GUIDE = process.env.EDMA_GUIDE_PATH || path.join(REPO_ROOT, "docs", "EDMA_L2_Protocol_and_Integration_Guide.md");

/** Load an example with `require("@edma/sdk")` resolved to the build under test. */
function loadExample(name) {
  const file = path.join(EXAMPLES_DIR, name);
  if (!fs.existsSync(file)) throw new Error(`example not found: ${file}`);
  const entry = path.join(sdk.__origin.dist, "index.js");
  const original = Module._resolveFilename;
  Module._resolveFilename = function (request, ...rest) {
    return request === "@edma/sdk" ? entry : original.call(this, request, ...rest);
  };
  try {
    return require(file);
  } finally {
    Module._resolveFilename = original;
  }
}

const connectEx = loadExample("connect.js");
const signEx = loadExample("sign-attestation.js");
const tradeEx = loadExample("trade-erp.js");
const errorsEx = loadExample("errors.js");
const appEx = loadExample("build-application.js");
const mirrorEx = loadExample("read-mirror.js");
const verifyEx = loadExample("verify-record.js");
const energyEx = loadExample("energy-certificate.js");

async function rejectionOf(fn) {
  try {
    await fn();
  } catch (e) {
    return e;
  }
  throw new Error("expected an error");
}

// ─── Trade: attestor, ERP, errors, independent verification ──────────────────

describe("integration guide examples: trade settlement (sign-attestation, trade-erp, errors, verify-record)", function () {
  let f, addresses, reader, op, submitter, registry;
  const BL = { blId: "MAEU123456789", containerIds: ["MSKU7654321", "HLXU1234567"], voyageId: "VOY-042" };
  const DOCS = [{ kind: "bill-of-lading", sha256: "11".repeat(32) }, { kind: "packing-list", sha256: "22".repeat(32) }];

  beforeEach(async function () {
    f = await loadFixture(h.deployFixture);
    addresses = { settlement: await f.settlement.getAddress(), gate: await f.gate.getAddress(), edsd: await f.edsd.getAddress() };
    reader = new sdk.EdmaClient(addresses, ethers.provider);
    op = new sdk.EdmaClient(addresses, f.operator);
    submitter = new sdk.EdmaClient(addresses, f.stranger);
    registry = new sdk.RegistryClient(await f.registry.getAddress(), ethers.provider);
  });

  const orderOf = (orderId, supplier) => ({
    orderId, supplier: supplier ?? f.supplier.address, corridorId: h.CORRIDOR, totalValue: h.PO_TOTAL, milestones: h.standardMilestones(),
  });

  it("connect.js: clients from an address file; a wrong chain is refused; the devnet file loads", async function () {
    const { chainId } = await ethers.provider.getNetwork();
    const deployment = {
      chainId: Number(chainId),
      contracts: { ...{ TradeSettlement: addresses.settlement, PoVGate: addresses.gate, EDSD: addresses.edsd }, PoVRegistry: await f.registry.getAddress() },
      closedLoop: { transfersOpen: false, participants: [f.treasury.address] },
    };
    const c = await connectEx.connect(deployment, ethers.provider);
    expect(await c.trade.appId()).to.equal(h.TRADE_APP);
    expect(await c.registry.gateAddress()).to.equal(addresses.gate);
    expect(c.energy).to.equal(null);
    expect(c.exporter).to.equal(null);
    expect(c.closedLoop).to.deep.equal({ transfersOpen: false, participants: [f.treasury.address] });
    const e = await rejectionOf(() => connectEx.connect({ ...deployment, chainId: 7410 }, ethers.provider));
    expect(e.message).to.contain("the address file is for chain 7410");
    const devnet = connectEx.loadDeployment(REPO_ROOT, "devnet");
    expect(devnet.chainId).to.equal(741);
    expect(ethers.isAddress(devnet.contracts.PoVGate)).to.equal(true);
  });

  it("sign-attestation.js: hashes, SDK and plain-ethers signatures agree with the gate; the pre-check names each problem", async function () {
    const orderId = tradeEx.orderIdOf("acme", "PO-1001");
    await tradeEx.ensureOrderCreated(op, orderOf(orderId));
    await tradeEx.ensureOrderFunded(op, orderId, tradeEx.paymentRefOf("BANK-TX-1"));

    const hashes = signEx.milestoneHashes(orderId, BL, DOCS);
    expect(hashes.factHash).to.equal(sdk.billOfLadingFactHash(BL));
    const reordered = signEx.milestoneHashes(orderId, { ...BL, containerIds: [...BL.containerIds].reverse() }, [...DOCS].reverse());
    expect(reordered).to.deep.equal(hashes);

    const { claim, attestation } = await signEx.signMilestone(reader, f.carrier, h.ROLE_CARRIER, orderId, h.ON_BOARD, hashes);
    expect(claim.subject).to.equal(await f.settlement.subjectOf(orderId, h.ON_BOARD));
    expect(attestation.expiresAt - attestation.issuedAt).to.equal(3600);
    const { chainId } = await ethers.provider.getNetwork();
    const plain = await signEx.signWithEthers(
      f.carrier, chainId, addresses.gate, addresses.settlement, claim, h.ROLE_CARRIER, attestation.issuedAt, attestation.expiresAt
    );
    expect(plain.signature).to.equal(attestation.signature);
    const digest = await f.gate.attestationDigest(claim, h.ROLE_CARRIER, addresses.settlement, attestation.issuedAt, attestation.expiresAt);
    expect(ethers.recoverAddress(digest, plain.signature)).to.equal(f.carrier.address);

    expect(await signEx.precheckAttestations(reader, registry, claim, [attestation])).to.deep.equal([]);
    const issuedAt = await reader.latestBlockTimestamp();
    const otherConsumer = await new sdk.AttestorSigner(f.carrier, chainId, addresses.gate, f.stranger.address).attest(claim, h.ROLE_CARRIER, { issuedAt });
    const unknown = await (await reader.attestorSigner(f.stranger)).attest(claim, h.ROLE_CARRIER, { issuedAt });
    const wrongRole = await (await reader.attestorSigner(f.carrier)).attest(claim, h.ROLE_QA_LAB, { issuedAt });
    const expired = await (await reader.attestorSigner(f.carrier)).attest(claim, h.ROLE_CARRIER, { issuedAt: issuedAt - 7200, expiresAt: issuedAt - 1 });
    const problems = await signEx.precheckAttestations(reader, registry, claim, [otherConsumer, unknown, wrongRole, expired]);
    expect(problems.some((p) => p.startsWith("#0 E_SIG_INVALID"))).to.equal(true);
    expect(problems.some((p) => p.startsWith("#1 E_ATTESTOR_UNKNOWN"))).to.equal(true);
    expect(problems.some((p) => p.startsWith("#2 E_ROLE_NOT_ASSIGNED"))).to.equal(true);
    expect(problems.some((p) => p.startsWith("#3 E_EXPIRED_ATTESTATION"))).to.equal(true);
    expect(problems.some((p) => p.startsWith("#3 E_STALE_ATTESTATION"))).to.equal(true);
    // The chain agrees with the first problem of each.
    for (const [a, reason] of [[otherConsumer, "E_SIG_INVALID"], [unknown, "E_ATTESTOR_UNKNOWN"], [wrongRole, "E_ROLE_NOT_ASSIGNED"], [expired, "E_EXPIRED_ATTESTATION"]]) {
      expect((await reader.simulateSettle(orderId, h.ON_BOARD, hashes.povHash, hashes.factHash, [a])).reason).to.equal(reason);
    }
  });

  it("trade-erp.js: idempotent create and fund, settle after a dry run, the ERP view from events, the chain's snapshot", async function () {
    const orderId = tradeEx.orderIdOf("acme", "PO-2002");
    expect(orderId).to.equal(tradeEx.orderIdOf("acme", "PO-2002"));
    const sync = new tradeEx.ErpOrderSync(ethers.provider, addresses.settlement, { level: "safe" });

    expect(await tradeEx.ensureOrderCreated(op, orderOf(orderId))).to.include({ created: true });
    expect(await tradeEx.ensureOrderCreated(op, orderOf(orderId))).to.deep.equal({ created: false, status: sdk.OrderStatus.CREATED });
    let e = await rejectionOf(() => tradeEx.ensureOrderCreated(op, { ...orderOf(orderId), totalValue: 1n }));
    expect(e.message).to.contain("other terms");
    e = await rejectionOf(() => tradeEx.ensureOrderCreated(op, orderOf(tradeEx.orderIdOf("acme", "PO-2003"), f.stranger.address)));
    expect(e.message).to.contain("not a USDvf participant");

    const paymentRef = tradeEx.paymentRefOf("BANK-TX-2002");
    const funded = await tradeEx.ensureOrderFunded(op, orderId, paymentRef);
    expect(funded).to.include({ funded: true, status: sdk.OrderStatus.FUNDED });
    expect(funded.terms).to.deep.equal({ fixed: true, rateBps: 50, cumulativeCapBps: 150 });
    expect(await tradeEx.ensureOrderFunded(op, orderId, paymentRef)).to.include({ funded: false });
    e = await rejectionOf(() => tradeEx.ensureOrderFunded(op, orderId, tradeEx.paymentRefOf("OTHER")));
    expect(e.message).to.contain("another payment reference");

    await sync.poll();
    expect(sync.orders.get(orderId)).to.deep.include({ status: "FUNDED", supplier: f.supplier.address, paymentRef, feeTerms: { rateBps: 50, cumulativeCapBps: 150 } });

    const hashes = signEx.milestoneHashes(orderId, BL, DOCS);
    // Wrong evidence: the dry run fails, nothing is sent.
    const bad = await signEx.signMilestone(reader, f.carrier, h.ROLE_CUSTOMS_BROKER, orderId, h.CUSTOMS, hashes);
    const before = await ethers.provider.getBlockNumber();
    const refused = await tradeEx.settleMilestone(submitter, orderId, h.CUSTOMS, hashes, [bad.attestation]);
    expect(refused).to.include({ sent: false, settled: false, reason: "E_ROLE_NOT_ASSIGNED" });
    expect(await ethers.provider.getBlockNumber()).to.equal(before);

    const good = await signEx.signMilestone(reader, f.carrier, h.ROLE_CARRIER, orderId, h.ON_BOARD, hashes);
    const settled = await tradeEx.settleMilestone(submitter, orderId, h.ON_BOARD, hashes, [good.attestation]);
    expect(settled).to.include({ sent: true, settled: true, reason: "PASS" });
    expect(settled.receipt.netToSupplier).to.equal(settled.quote.netToSupplier);
    expect(settled.receipt.fee).to.equal(h.u(450));

    await sync.poll();
    const milestone = sync.orders.get(orderId).milestones[h.ON_BOARD];
    expect(milestone).to.deep.include({ status: "PAID", receiptId: settled.receipt.receiptId, recordId: settled.receipt.recordId, net: h.u(89550) });

    await op.cancelMilestone(orderId, h.CUSTOMS, tradeEx.refundRefOf("CN-77"));
    await sync.poll();
    expect(sync.orders.get(orderId).milestones[h.CUSTOMS]).to.deep.include({ status: "REFUND_DUE", amount: h.u(120000), refundRef: tradeEx.refundRefOf("CN-77") });

    const snap = await tradeEx.orderSnapshot(reader, orderId);
    expect(snap.milestones.map((m) => m.status)).to.deep.equal([sdk.MilestoneStatus.SETTLED, sdk.MilestoneStatus.CANCELLED, sdk.MilestoneStatus.PENDING]);
    expect(snap.milestones.map((m) => m.lockState)).to.deep.equal([sdk.LockState.RELEASED, sdk.LockState.RECLAIMED, sdk.LockState.LOCKED]);
    expect(snap.milestones[0].receipt.receiptId).to.equal(settled.receipt.receiptId);
    expect(snap.balances).to.deep.equal({ total: h.u(89550) + h.u(90000), locked: h.u(90000), free: h.u(89550) });
  });

  it("trade-erp.js: fundOrderWhenSafe waits for the safe head, then for the finalized one (Hardhat: at once)", async function () {
    const orderId = tradeEx.orderIdOf("acme", "PO-2525");
    await tradeEx.ensureOrderCreated(op, orderOf(orderId));
    const r = await tradeEx.fundOrderWhenSafe(op, ethers.provider, orderId, tradeEx.paymentRefOf("BANK-TX-2525"));
    expect(r.finalizedHead).to.be.at.least(r.blockNumber);
    expect((await ethers.provider.getTransactionReceipt(r.txHash)).blockNumber).to.equal(r.blockNumber);
    expect((await op.getOrder(orderId)).status).to.equal(sdk.OrderStatus.FUNDED);
  });

  it("trade-erp.js: a reorganised block is detected and the ERP view is rebuilt from the events", async function () {
    const orderId = tradeEx.orderIdOf("acme", "PO-3003");
    await tradeEx.ensureOrderCreated(op, orderOf(orderId));
    await tradeEx.ensureOrderFunded(op, orderId, tradeEx.paymentRefOf("BANK-TX-3003"));
    const sync = new tradeEx.ErpOrderSync(ethers.provider, addresses.settlement, { level: "latest" });
    await sync.poll();
    const snapshot = await network.provider.send("evm_snapshot");
    await op.setFrozen(orderId, h.ON_BOARD, true, "dispute opened");
    await sync.poll();
    expect(sync.orders.get(orderId).milestones[h.ON_BOARD].onHold).to.equal(true);
    // The block that froze the milestone disappears; another block takes its height.
    await network.provider.send("evm_revert", [snapshot]);
    await network.provider.send("evm_mine");
    await sync.poll();
    expect(sync.resets).to.equal(1);
    expect(sync.orders.get(orderId).status).to.equal("FUNDED");
    expect(sync.orders.get(orderId).milestones[h.ON_BOARD]).to.equal(undefined);
  });

  it("errors.js: every revert becomes an action; a rejected claim is not an error", async function () {
    const orderId = tradeEx.orderIdOf("acme", "PO-4004");
    await tradeEx.ensureOrderCreated(op, orderOf(orderId));
    await tradeEx.ensureOrderFunded(op, orderId, tradeEx.paymentRefOf("BANK-TX-4004"));
    const hashes = signEx.milestoneHashes(orderId, BL, DOCS);
    const { attestation } = await signEx.signMilestone(reader, f.carrier, h.ROLE_CARRIER, orderId, h.ON_BOARD, hashes);

    let e = await rejectionOf(() => op.createOrder(orderId, f.supplier.address, h.CORRIDOR, h.PO_TOTAL, h.standardMilestones()));
    expect(errorsEx.classifyError(e)).to.include({ action: "already-done", errorName: "OrderExists" });

    await new sdk.EdmaClient(addresses, f.guardian).pauseSettlement();
    e = await rejectionOf(() => submitter.settle(orderId, h.ON_BOARD, hashes.povHash, hashes.factHash, [attestation]));
    expect(e).to.be.instanceOf(sdk.EdmaRevertError);
    expect(errorsEx.classifyError(e)).to.include({ action: "retry-after-unpause", errorName: "EnforcedPause" });
    await new sdk.EdmaClient(addresses, f.admin).unpauseSettlement();

    // The same evidence settles once the pause is lifted; a second submission is "already done".
    expect((await submitter.settle(orderId, h.ON_BOARD, hashes.povHash, hashes.factHash, [attestation])).settled).to.equal(true);
    e = await rejectionOf(() => submitter.settle(orderId, h.ON_BOARD, hashes.povHash, hashes.factHash, [attestation]));
    expect(errorsEx.classifyError(e)).to.include({ action: "already-done", errorName: "MilestoneNotPending" });

    // A supplier that is not a participant: createOrder passes, fundOrder reverts.
    const outsiderOrder = tradeEx.orderIdOf("acme", "PO-4005");
    await op.createOrder(outsiderOrder, f.stranger.address, h.CORRIDOR, h.PO_TOTAL, h.standardMilestones());
    e = await rejectionOf(() => op.fundOrder(outsiderOrder, tradeEx.paymentRefOf("BANK-TX-4005")));
    expect(errorsEx.classifyError(e)).to.include({ action: "onboarding", errorName: "RecipientNotParticipant" });
    e = await rejectionOf(() => submitter.fundOrder(outsiderOrder, tradeEx.paymentRefOf("BANK-TX-4005")));
    expect(errorsEx.classifyError(e)).to.include({ action: "wrong-key", errorName: "AccessControlUnauthorizedAccount" });
    e = await rejectionOf(() => op.cancelMilestone(outsiderOrder, h.ON_BOARD, tradeEx.refundRefOf("x")));
    expect(errorsEx.classifyError(e)).to.include({ action: "read-state", errorName: "OrderNotFunded" });
    expect(errorsEx.classifyError(new Error("connection refused"))).to.deep.equal({ action: "not-a-revert", errorName: "", message: "connection refused" });

    // A rejection is a verdict: settle returns, nothing to classify.
    const r = await submitter.settle(orderId, h.CUSTOMS, hashes.povHash, hashes.factHash, [attestation]);
    expect(r).to.include({ settled: false, reason: "E_SIG_INVALID" });
  });

  it("verify-record.js: hashes recomputed, signatures recovered from the settle transaction, attestor standing read", async function () {
    const orderId = tradeEx.orderIdOf("acme", "PO-5005");
    await tradeEx.ensureOrderCreated(op, orderOf(orderId));
    await tradeEx.ensureOrderFunded(op, orderId, tradeEx.paymentRefOf("BANK-TX-5005"));
    const evidence = { orderId, documents: DOCS.map((d) => d.sha256) };
    const hashes = { povHash: sdk.povHashOf(evidence), factHash: sdk.billOfLadingFactHash(BL) };
    const { attestation } = await signEx.signMilestone(reader, f.carrier, h.ROLE_CARRIER, orderId, h.ON_BOARD, hashes);
    const { receipt } = await tradeEx.settleMilestone(submitter, orderId, h.ON_BOARD, hashes, [attestation]);

    const v = await verifyEx.verifyRecord(ethers.provider, addresses.gate, receipt.recordId, { evidence });
    expect(v.ok).to.equal(true);
    expect(v.checks).to.deep.include({ exists: true, valid: true, recordHash: true, attestorsHash: true, uniquenessKey: true, evidence: true, signatures: true });
    expect(v.transaction.method).to.equal("TradeSettlement.settle");
    expect(v.checks.attestors).to.deep.equal([
      { attestor: f.carrier.address, role: h.ROLE_CARRIER, orgId: h.ORG_CARRIER, status: sdk.AttestorStatus.ACTIVE, networkSuspended: false },
    ]);
    const tampered = await verifyEx.verifyRecord(ethers.provider, addresses.gate, receipt.recordId, { evidence: { ...evidence, orderId: id("x") } });
    expect(tampered.ok).to.equal(false);
    expect(tampered.checks.evidence).to.equal(false);
    // Revocation changes the status, not the integrity of what was recorded.
    await new sdk.GateClient(addresses.gate, f.appOwner).revoke(receipt.recordId, "bill of lading withdrawn");
    const revoked = await verifyEx.verifyRecord(ethers.provider, addresses.gate, receipt.recordId);
    expect(revoked.ok).to.equal(true);
    expect(revoked.checks.valid).to.equal(false);
    expect((await verifyEx.verifyRecord(ethers.provider, addresses.gate, id("no such record"))).checks).to.deep.equal({ exists: false });
  });
});

// ─── Your own application on the gate ─────────────────────────────────────────

describe("integration guide examples: your own application (build-application.js + PoVGatedPayoutExample.sol)", function () {
  const APP = id("app.guide.payout");
  const SCHEMA = id("schema.guide.delivery.v1");
  const ROLE_CARRIER = id("CARRIER");
  const ROLE_RECEIVER = id("RECEIVER");

  async function deployApp() {
    const f = await core.deployCore();
    const signers = await ethers.getSigners();
    const [owner, payer, payee, carrier, receiver] = signers.slice(14, 19);
    const token = await (await ethers.getContractFactory("ExportTestToken")).deploy();
    return { ...f, owner, payer, payee, carrier, receiver, token };
  }

  it("register, configure, check onboarding, then a job pays on PASS and a short quorum sends nothing", async function () {
    const f = await loadFixture(deployApp);
    const regAdmin = new sdk.RegistryClient(await f.registry.getAddress(), f.admin);
    const regOwner = new sdk.RegistryClient(await f.registry.getAddress(), f.owner);
    const regReader = new sdk.RegistryClient(await f.registry.getAddress(), ethers.provider);
    const gate = new sdk.GateClient(await f.gate.getAddress(), ethers.provider);

    await appEx.registerApplication(regAdmin, APP, f.owner.address, "Guide example: payout on delivery");
    const e = await rejectionOf(() => appEx.registerApplication(regAdmin, APP, f.owner.address, "again"));
    expect(e.message).to.contain("exists");

    const job = await (await ethers.getContractFactory("PoVGatedPayoutExample")).deploy(await f.gate.getAddress(), APP, SCHEMA, await f.token.getAddress());
    const app = {
      appId: APP,
      consumer: await job.getAddress(),
      schemaId: SCHEMA,
      schema: {
        requiredRoles: [ROLE_CARRIER, ROLE_RECEIVER], minAttestations: 2, maxAgeSeconds: 3600,
        factType: id("DELIVERY_NOTE"), purpose: id("PAYOUT"), globalFact: false,
      },
      attestors: [
        { address: f.carrier.address, orgId: id("org.carrier"), roles: [ROLE_CARRIER] },
        { address: f.receiver.address, orgId: id("org.receiver"), roles: [ROLE_RECEIVER] },
      ],
    };
    expect((await appEx.onboardingStatus(regReader, app)).complete).to.equal(false);
    await appEx.configureApplication(regOwner, app);
    const status = await appEx.onboardingStatus(regReader, app);
    expect(status).to.deep.include({ applicationActive: true, consumerRegistered: true, schemaActive: true, factTypeAllowed: true, complete: true });
    expect(status.attestors[f.carrier.address]).to.deep.include({ active: true, rolesHeld: true, networkApproved: true, orgId: id("org.carrier") });
    expect(status.attestors[f.carrier.address].earliestIssuedAt).to.be.greaterThan(0);

    const jobId = id("job:DN-1001");
    await f.token.mint(f.payer.address, 500n);
    await f.token.connect(f.payer).approve(await job.getAddress(), 500n);
    await job.connect(f.payer).openJob(jobId, f.payee.address, 500n);
    const hashes = { povHash: sdk.povHashOf({ deliveryNote: "DN-1001", signedBy: "receiver" }), factHash: id("delivery-note:DN-1001") };

    const short = await appEx.completeJob(gate, job, jobId, hashes, [{ key: f.carrier, role: ROLE_CARRIER }]);
    expect(short).to.include({ sent: false, reason: "E_INSUFFICIENT_ATTESTATIONS" });
    const done = await appEx.completeJob(gate, job, jobId, hashes, [{ key: f.carrier, role: ROLE_CARRIER }, { key: f.receiver, role: ROLE_RECEIVER }]);
    expect(done).to.include({ sent: true, paid: true });
    expect(await f.token.balanceOf(f.payee.address)).to.equal(500n);
    const record = await gate.getRecord(done.recordId);
    expect(record).to.include({ appId: APP, schemaId: SCHEMA, consumer: await job.getAddress(), subject: await job.subjectOf(jobId) });
  });
});

// ─── Ethereum: export and the mirror ──────────────────────────────────────────

describe("integration guide examples: records on Ethereum (read-mirror.js)", function () {
  it("export, relay, act only when every check passes; pause, waiting period, revocation and a wrong schema refuse", async function () {
    const f = await loadFixture(X.deployExport);
    const recordId = await X.passClaim(f);
    const exporter = new sdk.ExporterClient(await f.exporter.getAddress(), f.stranger);
    const mirror = new sdk.MirrorClient(await f.mirror.getAddress(), ethers.provider);
    const claim = core.makeClaim();
    const expected = { appId: claim.appId, subject: claim.subject, schemaId: claim.schemaId };

    const sent = await mirrorEx.exportForEthereum(exporter, recordId);
    expect(sent.recordHash).to.equal(await f.gate.recordHash(recordId));
    expect(sent.nonce).to.equal(1);
    let r = await mirrorEx.canActOnMirroredRecord(mirror, ethers.provider, recordId, expected, 0);
    expect(r.ok).to.equal(false); // nothing on L1 before the relay
    await f.relay(0);
    await f.relay(1);
    r = await mirrorEx.canActOnMirroredRecord(mirror, ethers.provider, recordId, expected, 0);
    expect(r).to.include({ ok: true });
    expect(r.reasons).to.deep.equal([]);
    expect((await mirror.checkAttestors(recordId)).ok).to.equal(true);

    r = await mirrorEx.canActOnMirroredRecord(mirror, ethers.provider, recordId, expected, 3600);
    expect(r.ok).to.equal(false);
    expect(r.reasons[0]).to.contain("waiting period");
    await time.increase(3600);
    expect((await mirrorEx.canActOnMirroredRecord(mirror, ethers.provider, recordId, expected, 3600)).ok).to.equal(true);

    r = await mirrorEx.canActOnMirroredRecord(mirror, ethers.provider, recordId, { ...expected, schemaId: core.SCHEMA_CUSTOMS }, 0);
    expect(r.reasons).to.deep.equal(["another application, subject or schema"]);

    await f.l1Messenger.setPaused(true);
    r = await mirrorEx.canActOnMirroredRecord(mirror, ethers.provider, recordId, expected, 0);
    expect(r.reasons).to.deep.equal(["the L1 messenger is paused"]);
    await f.l1Messenger.setPaused(false);

    // Revoked on L2: VALID on L1 until the status is sent and relayed.
    await X.revoke(f, recordId);
    expect((await mirrorEx.canActOnMirroredRecord(mirror, ethers.provider, recordId, expected, 0)).ok).to.equal(true);
    const statuses = await mirrorEx.sendPendingRevocations(exporter, 0);
    expect(statuses).to.have.length(1);
    expect(statuses[0]).to.include({ recordId, status: sdk.RecordStatus.REVOKED, nonce: 2 });
    expect(await mirrorEx.sendPendingRevocations(exporter, 0)).to.deep.equal([]);
    await f.relay(2);
    r = await mirrorEx.canActOnMirroredRecord(mirror, ethers.provider, recordId, expected, 0);
    expect(r.ok).to.equal(false);
    expect(r.reasons).to.deep.equal(["status REVOKED (stored REVOKED)"]);
  });

  it("verify-record.js: a record made by a consumer that calls the gate directly", async function () {
    const f = await loadFixture(X.deployExport);
    const recordId = await X.passClaim(f);
    const v = await verifyEx.verifyRecord(ethers.provider, await f.gate.getAddress(), recordId);
    expect(v.ok).to.equal(true);
    expect(v.transaction.method).to.equal("PoVGate.verify");
    expect(v.checks.signatures).to.equal(true);
    expect(v.checks.evidence).to.equal(null);
  });
});

// ─── Energy ───────────────────────────────────────────────────────────────────

describe("integration guide examples: energy (energy-certificate.js)", function () {
  it("a reading mints ETT, 100 ETT become a CLE, a registry serial is bound, and the certificate checks out", async function () {
    const f = await loadFixture(E.deployFixture);
    const addresses = {
      application: await f.app.getAddress(), gate: await f.gate.getAddress(),
      ledger: await f.ledger.getAddress(), certificate: await f.certificate.getAddress(),
    };
    const submitter = new sdk.EnergyClient(addresses, f.stranger);
    const gate = new sdk.GateClient(addresses.gate, ethers.provider);
    const window = { deviceId: E.DEVICE_1, windowStart: f.t0, windowEnd: f.t0 + 3600, kWh: 1000n };
    const evidence = { meterExport: "sha256:" + "33".repeat(32), device: E.DEVICE_1 };

    const refused = await energyEx.submitReading(submitter, f.stranger, E.ROLE_METER_OPERATOR, window, evidence);
    expect(refused).to.include({ minted: false, reason: "E_ATTESTOR_UNKNOWN" });
    const minted = await energyEx.submitReading(submitter, f.meterOp, E.ROLE_METER_OPERATOR, window, evidence);
    expect(minted).to.include({ minted: true, units: 100n });

    const cle = await new sdk.EnergyClient(addresses, f.producer).mintCLE(1, E.PROG_REC);
    const tokenId = cle.tokenIds[0];
    let c = await energyEx.checkCertificate(submitter, gate, tokenId);
    expect(c).to.deep.include({ family: "CLE", quantity: 100n, owner: f.producer.address, retired: false, labelAttested: false, serial: "", serialKey: null, recordValid: null });

    const bound = await energyEx.bindRegistrySerial(submitter, f.registryAtt, E.ROLE_REGISTRY, tokenId, E.REG_IREC, "irec 2025/000123", { certificate: "IREC-2025-000123" });
    expect(bound).to.include({ bound: true, programmeType: E.PROG_REC });
    c = await energyEx.checkCertificate(submitter, gate, tokenId);
    expect(c).to.deep.include({ labelAttested: true, serial: "IREC-2025-000123", serialHeldByThisToken: true, recordId: bound.recordId, recordValid: true });
    // Hyphens are not part of the serial's identity in the free format.
    expect(c.serialKey).to.equal(sdk.serialKeyOf(E.REG_IREC, "IREC2025000123"));
  });
});

// ─── The guide's code blocks equal the example files ──────────────────────────

/** The lines between `// #region <name>` and `// #endregion <name>`, without their common indentation. */
function regionOf(file, name) {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const start = lines.findIndex((l) => l.trim() === `// #region ${name}`);
  const end = lines.findIndex((l, i) => i > start && l.trim() === `// #endregion ${name}`);
  if (start < 0 || end < 0) throw new Error(`${file}: no region "${name}"`);
  return normalise(lines.slice(start + 1, end));
}

function normalise(lines) {
  const trimmed = lines.map((l) => l.replace(/\s+$/, ""));
  while (trimmed.length && trimmed[0] === "") trimmed.shift();
  while (trimmed.length && trimmed[trimmed.length - 1] === "") trimmed.pop();
  const indent = Math.min(...trimmed.filter((l) => l !== "").map((l) => l.match(/^ */)[0].length));
  return trimmed.map((l) => l.slice(indent)).join("\n");
}

/** Every `<!-- example: path#region -->` followed by a fenced block. */
function markedBlocks(markdown) {
  const re = /<!--\s*example:\s*([^#\s]+)#([\w-]+)\s*-->[ \t]*\r?\n```[\w-]*\r?\n([\s\S]*?)\r?\n```/g;
  const out = [];
  for (const m of markdown.matchAll(re)) out.push({ file: m[1], region: m[2], code: normalise(m[3].split("\n")) });
  return out;
}

describe("integration guide: code blocks taken from the examples match the files", function () {
  it("every marked block equals its region; every example file is shown", function () {
    if (!fs.existsSync(GUIDE)) {
      console.log(`      (skipped: ${GUIDE} does not exist yet; the examples above ran)`);
      this.skip();
    }
    const markdown = fs.readFileSync(GUIDE, "utf8");
    const markers = (markdown.match(/<!--\s*example:/g) || []).length;
    const blocks = markedBlocks(markdown);
    expect(blocks.length, "a marker not followed by a fenced block").to.equal(markers);
    expect(blocks.length).to.be.greaterThan(10);
    for (const b of blocks) {
      const file = path.join(REPO_ROOT, b.file);
      const source = b.file.startsWith("packages/sdk/examples/") ? path.join(EXAMPLES_DIR, path.basename(b.file)) : file;
      expect(b.code, `${b.file}#${b.region} differs from the guide`).to.equal(regionOf(source, b.region));
    }
    const shown = new Set(blocks.map((b) => path.basename(b.file)));
    for (const name of fs.readdirSync(EXAMPLES_DIR).filter((n) => n.endsWith(".js"))) {
      expect(shown.has(name), `${name} is not shown in the guide`).to.equal(true);
    }
    expect(shown.has("PoVGatedPayoutExample.sol")).to.equal(true);
  });
});
