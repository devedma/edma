// @edma/sdk against real deployed contracts in the Hardhat network: PoV records on L1.
// ExporterClient (export record, status, attestors; the stale-status helpers a keeper uses to
// carry revocations to L1) and MirrorClient (read the mirrored record, recompute and check the
// record hash and the attestor list off-chain), with the failure paths.
// Hardhat is one chain: the exporter plays L2, the mirror plays L1, and two mock messengers
// stand in for the rollup's (see test/export/_fixture.js).
const { expect } = require("chai");
const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const X = require("../export/_fixture");
const sdk = require("./_sdk");

const { ExporterClient, MirrorClient, GateClient, RecordStatus } = sdk;
const id = (s) => ethers.id(s);

async function revertOf(fn) {
  try {
    await fn();
  } catch (e) {
    expect(e, String(e)).to.be.instanceOf(sdk.EdmaRevertError);
    return e;
  }
  throw new Error("expected a revert");
}

describe("SDK ExporterClient and MirrorClient: PoV records on L1", function () {
  let f, exporterAddr, mirrorAddr, gateAddr, exporter, mirror, gate;
  const exporterAs = (signer) => new ExporterClient(exporterAddr, signer);

  beforeEach(async function () {
    f = await loadFixture(X.deployExport);
    exporterAddr = await f.exporter.getAddress();
    mirrorAddr = await f.mirror.getAddress();
    gateAddr = await f.gate.getAddress();
    exporter = new ExporterClient(exporterAddr, ethers.provider);
    mirror = new MirrorClient(mirrorAddr, ethers.provider);
    gate = new GateClient(gateAddr, ethers.provider);
  });

  it("configuration of both sides equals the contracts'", async function () {
    expect(exporter.contractName).to.equal("PoVExporter");
    expect(await exporter.mirror()).to.equal(mirrorAddr);
    expect(await exporter.gateAddress()).to.equal(gateAddr);
    expect(await exporter.messenger()).to.equal(await f.l2Messenger.getAddress());
    const limits = await exporter.gasLimits();
    expect(limits).to.deep.equal({
      minRecord: Number(f.MIN_RECORD_GAS), minStatus: Number(f.MIN_STATUS_GAS), minAttestors: Number(f.MIN_ATTESTORS_GAS),
      attestorsBase: Number(f.ATTESTORS_BASE_GAS), perAttestor: Number(f.ATTESTOR_GAS), max: Number(f.MAX_GAS),
    });
    expect(limits.minAttestors).to.equal(5_560_000);
    expect([limits.attestorsBase, limits.perAttestor]).to.deep.equal([200_000, 335_000]);
    expect(await exporter.gasLimits()).to.equal(limits); // cached
    // The record floor is the deployed exporter's own constant (2,200,000 today), read from the chain…
    expect(limits.minRecord).to.equal(Number(await f.exporter.MIN_RECORD_GAS_LIMIT()));
    expect(limits.minStatus).to.equal(Number(await f.exporter.MIN_STATUS_GAS_LIMIT()));
    expect(limits.minAttestors).to.equal(Number(await f.exporter.MIN_ATTESTORS_GAS_LIMIT()));
    expect(limits.max).to.equal(Number(await f.exporter.MAX_GAS_LIMIT()));
    expect(limits.minRecord).to.equal(2_200_000);
    // …and nowhere in the SDK's code: no gas floor is written into the build that is under test.
    const built = fs.readFileSync(path.join(sdk.__origin.dist, "export.js"), "utf8");
    expect(built).to.contain("MIN_RECORD_GAS_LIMIT");
    for (const literal of ["2200000", "2_200_000", "250000", "250_000", "5560000", "5_560_000", "335000", "335_000", "450000", "1200000"]) {
      expect(built.includes(literal), literal).to.equal(false);
    }

    const config = await mirror.config();
    expect(config).to.deep.equal({
      messenger: await f.l1Messenger.getAddress(), exporter: exporterAddr, l2ChainId: f.chainId, l2Gate: gateAddr,
      recordTypehash: sdk.RECORD_TYPEHASH, recordVersion: sdk.RECORD_VERSION, maxAttestations: 16,
    });
    expect(config.recordTypehash).to.equal(await f.gate.RECORD_TYPEHASH());
    expect(await mirror.config()).to.equal(config); // cached
  });

  it("exportRecord → relay → the mirrored record equals the gate's, and its hash is recomputed off-chain", async function () {
    const recordId = await X.passClaim(f);
    expect(await exporter.exportCount(recordId)).to.equal(0);
    expect(await exporter.lastExportedStatus(recordId)).to.equal(RecordStatus.NONE);

    const exported = await exporterAs(f.stranger).exportRecord(recordId); // anyone; default gas limit
    expect(exported).to.include({ recordId, nonce: 1, status: RecordStatus.VALID });
    expect(exported.recordHash).to.equal(await f.gate.recordHash(recordId));
    expect(sdk.findEvent(exported.events, "RecordExported")).to.include({ contract: "PoVExporter" });
    // Since 0.5.0 the messenger's SentMessage is decoded too (OP Stack ABI), after the exporter's event.
    expect(exported.events.map((e) => `${e.contract}.${e.name}`).slice(-2)).to.deep.equal(["PoVExporter.RecordExported", "CrossDomainMessenger.SentMessage"]);
    expect(sdk.findEvent(exported.events, "RecordExported").args.sender).to.equal(f.stranger.address);
    expect(await exporter.exportCount(recordId)).to.equal(1);
    expect(await exporter.lastExportedStatus(recordId)).to.equal(RecordStatus.VALID);
    // The message asked for exactly the exporter's minimum.
    expect((await f.l2Messenger.sentMessage(0)).minGasLimit).to.equal(f.MIN_RECORD_GAS);

    // Nothing on L1 until the message is relayed.
    expect(await mirror.isKnown(recordId)).to.equal(false);
    expect(await mirror.statusOf(recordId)).to.equal(RecordStatus.NONE);
    expect((await mirror.getRecord(recordId)).status).to.equal(RecordStatus.NONE);
    expect((await mirror.checkRecord(recordId)).ok).to.equal(false);

    await f.relay(0);
    const l2Record = await gate.getRecord(recordId);
    const l1Record = await mirror.getRecord(recordId);
    expect(l1Record).to.deep.equal(l2Record);
    expect(Object.keys(l1Record).length).to.equal(11);
    expect(await mirror.isKnown(recordId)).to.equal(true);
    expect(await mirror.isValid(recordId)).to.equal(true);
    expect(await mirror.statusOf(recordId)).to.equal(RecordStatus.VALID);
    expect(await mirror.recordHashOf(recordId)).to.equal(exported.recordHash);
    expect(await mirror.attestorsHashOf(recordId)).to.equal(l2Record.attestorsHash);
    expect(await mirror.recordVersionOf(recordId)).to.equal(1);
    expect(await mirror.recordOf(l2Record.appId, l2Record.subject)).to.equal(recordId);
    expect(await mirror.claimedBy(l2Record.uniquenessKey)).to.equal(recordId);
    expect(await mirror.claimedBy(id("free key"))).to.equal(ethers.ZeroHash);
    expect(await mirror.receivedAt(recordId)).to.equal(await time.latest());
    expect(await mirror.lastNonce(recordId)).to.equal(1);

    // The off-chain check: fields + the mirror's L2 chain id and L2 gate → the stored hash.
    const check = await mirror.checkRecord(recordId);
    expect(check.ok).to.equal(true);
    expect(check.computed).to.equal(exported.recordHash);
    expect(check.onChain).to.equal(exported.recordHash);
    expect(check.record).to.deep.equal(l1Record);
    // And the same answer from the L2 side.
    const l2Check = await gate.checkRecordHash(recordId);
    expect(l2Check.ok).to.equal(true);
    expect(l2Check.computed).to.equal(check.computed);
    expect(sdk.recordHashOf(f.chainId, gateAddr, l1Record)).to.equal(X.offchainRecordHash(f.chainId, gateAddr, l1Record));
  });

  it("a mirror configured for another gate or chain is caught by the off-chain check", async function () {
    const recordId = await X.passClaim(f);
    await exporterAs(f.stranger).exportRecord(recordId);
    await f.relay(0);
    const record = await mirror.getRecord(recordId);
    const stored = await mirror.recordHashOf(recordId);
    expect(sdk.recordHashOf(f.chainId, gateAddr, record)).to.equal(stored);
    expect(sdk.recordHashOf(f.chainId + 1n, gateAddr, record)).to.not.equal(stored);
    expect(sdk.recordHashOf(f.chainId, exporterAddr, record)).to.not.equal(stored);
    expect(sdk.recordHashOf(f.chainId, gateAddr, { ...record, povHash: id("tampered") })).to.not.equal(stored);
    expect(sdk.recordHashOf(f.chainId, gateAddr, record, 2)).to.not.equal(stored);
    // The mirror itself refuses a record whose fields do not hash to the hash sent.
    const tampered = X.recordToObject(await f.gate.getRecord(recordId));
    tampered.povHash = id("tampered");
    tampered.recordId = id("another id");
    const e = await revertOf(async () => {
      try {
        await X.relayAsExporter(f, X.encodeRecordMessage(f.mirror, tampered, stored, 1));
      } catch (err) {
        throw new sdk.EdmaRevertError("PoVMirror.receiveRecord", err);
      }
    });
    expect(e.errorName).to.equal("RecordHashMismatch");
    expect(e.errorArgs.computed).to.equal(sdk.recordHashOf(f.chainId, gateAddr, { ...tampered, verifiedAt: Number(tampered.verifiedAt) }));
    expect(e.errorArgs.sentHash).to.equal(stored);
  });

  it("exportAttestors → relay → the list on L1 hashes to the record's attestorsHash", async function () {
    const recordId = await X.passClaim(f);
    await exporterAs(f.stranger).exportRecord(recordId);
    const sent = await exporterAs(f.stranger).exportAttestors(recordId);
    const l2List = await gate.getRecordAttestors(recordId);
    expect(sent).to.include({ recordId, count: 2 });
    expect(sent.attestorsHash).to.equal(sdk.attestorsHashOf(l2List.attestors, l2List.roles));
    expect(sent.attestorsHash).to.equal((await gate.getRecord(recordId)).attestorsHash);
    // The default is the record's own floor (two attestors), read from the exporter.
    const floor = await exporter.minAttestorsGasLimit(recordId);
    expect(floor).to.equal(Number(f.ATTESTORS_BASE_GAS + 2n * f.ATTESTOR_GAS));
    expect((await f.l2Messenger.sentMessage(1)).minGasLimit).to.equal(BigInt(floor));
    // The attestor message carries no nonce and does not count as an export.
    expect(await exporter.exportCount(recordId)).to.equal(1);

    await f.relay(0);
    expect(await mirror.attestorsKnown(recordId)).to.equal(false);
    expect(await mirror.getRecordAttestors(recordId)).to.deep.equal({ attestors: [], roles: [] });
    let check = await mirror.checkAttestors(recordId);
    expect(check.ok).to.equal(false); // the mirror has no list yet
    // A list obtained some other way (here: from L2) can already be checked against the mirror.
    check = await mirror.checkAttestors(recordId, l2List);
    expect(check.ok).to.equal(true);
    expect(check.computed).to.equal(check.expected);
    const swapped = { attestors: [...l2List.attestors].reverse(), roles: l2List.roles };
    expect((await mirror.checkAttestors(recordId, swapped)).ok).to.equal(false);

    await f.relay(1);
    expect(await mirror.attestorsKnown(recordId)).to.equal(true);
    expect(await mirror.getRecordAttestors(recordId)).to.deep.equal(l2List);
    check = await mirror.checkAttestors(recordId);
    expect(check).to.deep.equal({
      ok: true, computed: sent.attestorsHash, expected: sent.attestorsHash, attestors: l2List.attestors, roles: l2List.roles,
    });
    expect((await gate.checkAttestors(recordId)).ok).to.equal(true);
  });

  it("a revocation travels with exportStatus; the record hash on L1 does not change", async function () {
    const recordId = await X.passClaim(f);
    await exporterAs(f.stranger).exportRecord(recordId);
    await f.relay(0);
    const hash = await mirror.recordHashOf(recordId);

    await new GateClient(gateAddr, f.ownerA).revoke(recordId, "document withdrawn");
    expect(await mirror.isValid(recordId)).to.equal(true); // L1 is behind until somebody exports

    const status = await exporterAs(f.outsider).exportStatus(recordId);
    expect(status).to.include({ recordId, nonce: 2, status: RecordStatus.REVOKED });
    expect(status.recordHash).to.equal(undefined);
    expect((await f.l2Messenger.sentMessage(1)).minGasLimit).to.equal(f.MIN_STATUS_GAS);
    expect(await exporter.lastExportedStatus(recordId)).to.equal(RecordStatus.REVOKED);
    await f.relay(1);

    expect(await mirror.statusOf(recordId)).to.equal(RecordStatus.REVOKED);
    expect(await mirror.isValid(recordId)).to.equal(false);
    expect((await mirror.getRecord(recordId)).status).to.equal(RecordStatus.REVOKED);
    expect(await mirror.lastNonce(recordId)).to.equal(2);
    expect(await mirror.recordHashOf(recordId)).to.equal(hash);
    expect((await mirror.checkRecord(recordId)).ok).to.equal(true);

    // Exporting the record again carries the new status and the next nonce.
    const again = await exporterAs(f.stranger).exportRecord(recordId, Number(f.MIN_RECORD_GAS) + 1);
    expect(again).to.include({ nonce: 3, status: RecordStatus.REVOKED });
    expect((await f.l2Messenger.sentMessage(2)).minGasLimit).to.equal(f.MIN_RECORD_GAS + 1n);
  });

  it("statusDetail: reported and stored status together — superseded first, the revocation delivered later", async function () {
    const subject = id("detail.subject");
    const r1 = await X.passClaim(f, { subject, factHash: id("detail.fact.1") });
    await exporterAs(f.stranger).exportRecord(r1);
    await f.relay(0);
    let d = await mirror.statusDetail(r1);
    expect(d).to.include({
      recordId: r1, status: RecordStatus.VALID, storedStatus: RecordStatus.VALID, superseded: false,
      revocationDelivered: false, revokedBySupersession: false, revokedAsAmbiguous: false,
    });
    expect(d.blockNumber).to.equal(await ethers.provider.getBlockNumber());

    // Revoked on L2, a new record of the same subject verified later and mirrored; r1's own revocation not sent.
    await new GateClient(gateAddr, f.ownerA).revoke(r1, "superseded");
    await time.increase(10);
    const r2 = await X.passClaim(f, { subject, factHash: id("detail.fact.2"), povHash: id("detail.evidence.2") });
    await exporterAs(f.stranger).exportRecord(r2);
    await f.relay(1);
    d = await mirror.statusDetail(r1);
    expect(d).to.include({
      status: RecordStatus.REVOKED, storedStatus: RecordStatus.VALID, superseded: true,
      revocationDelivered: false, revokedBySupersession: true, revokedAsAmbiguous: false,
    });
    // Each value equals the contract's own view at that block.
    expect(d.status).to.equal(Number(await f.mirror.statusOf(r1)));
    expect(d.storedStatus).to.equal(Number(await f.mirror.storedStatusOf(r1)));
    expect(d.superseded).to.equal(await f.mirror.isSuperseded(r1));
    // The exporter still calls it stale: only storedStatus says why.
    expect(await exporter.isStatusStale(r1)).to.equal(true);

    await exporterAs(f.stranger).exportStatus(r1);
    await f.relay(2);
    d = await mirror.statusDetail(r1);
    expect(d).to.include({
      status: RecordStatus.REVOKED, storedStatus: RecordStatus.REVOKED, superseded: true,
      revocationDelivered: true, revokedBySupersession: false, revokedAsAmbiguous: false,
    });
    expect(await mirror.statusDetail(r2)).to.include({ status: RecordStatus.VALID, storedStatus: RecordStatus.VALID, superseded: false });
    // Pinned to an earlier block, the earlier answer.
    expect((await mirror.statusDetail(r1, d.blockNumber - 2)).storedStatus).to.equal(RecordStatus.VALID);
  });

  it("statusDetail: two stored-VALID records of one L2 block fail closed (revokedAsAmbiguous) until the revocation arrives", async function () {
    const { network } = require("hardhat");
    const subject = id("ambiguous.subject");
    const claimA = X.makeClaim({ subject });
    const claimB = X.makeClaim({ subject, factHash: id("ambiguous.fact.2") });
    const sign = async (claim) => [
      await X.attest(f.gate, f.inspector, claim, X.ROLE_INSPECTOR),
      await X.attest(f.gate, f.carrier, claim, X.ROLE_CARRIER),
    ];
    const [attsA, attsB] = [await sign(claimA), await sign(claimB)];
    const recA = (await f.gate.connect(f.consumer).verify.staticCall(claimA, attsA)).recordId;
    // verify A, revoke A, verify B — one L2 block, so A and B carry the same verifiedAt.
    await network.provider.send("evm_setAutomine", [false]);
    const txs = [];
    try {
      const o = (i) => ({ gasLimit: 3_000_000, gasPrice: ethers.parseUnits(String(200 - 10 * i), "gwei") });
      txs.push(await f.gate.connect(f.consumer).verify(claimA, attsA, o(0)));
      txs.push(await f.exporter.connect(f.stranger).exportRecord(recA, f.MIN_RECORD_GAS, o(1)));
      txs.push(await f.gate.connect(f.ownerA).revoke(recA, "wrong fact", o(2)));
      txs.push(await f.gate.connect(f.consumer).verify(claimB, attsB, o(3)));
      await network.provider.send("evm_mine");
    } finally {
      await network.provider.send("evm_setAutomine", [true]);
    }
    const receipts = await Promise.all(txs.map((t) => t.wait()));
    expect(new Set(receipts.map((r) => r.blockNumber)).size).to.equal(1);
    const recB = sdk.findEvent(sdk.decodeLogs(receipts[3]), "ClaimPassed").args.recordId;
    expect(recB).to.not.equal(recA);
    await exporterAs(f.stranger).exportRecord(recB);
    await f.relay(0);
    await f.relay(1);
    for (const r of [recA, recB]) {
      const d = await mirror.statusDetail(r);
      expect(d, r).to.include({
        status: RecordStatus.REVOKED, storedStatus: RecordStatus.VALID, superseded: false,
        revocationDelivered: false, revokedBySupersession: false, revokedAsAmbiguous: true,
      });
      expect(d.status).to.equal(Number(await f.mirror.statusOf(r)));
    }
    await exporterAs(f.stranger).exportStatus(recA);
    await f.relay(2);
    expect(await mirror.statusDetail(recA)).to.include({ status: RecordStatus.REVOKED, revocationDelivered: true, revokedAsAmbiguous: false });
    expect(await mirror.statusDetail(recB)).to.include({ status: RecordStatus.VALID, storedStatus: RecordStatus.VALID, revokedAsAmbiguous: false });
  });

  it("an explicit gas limit one below the chain's floor is refused by the chain; the default is exactly the floor", async function () {
    const recordId = await X.passClaim(f);
    const floor = Number(await f.exporter.MIN_RECORD_GAS_LIMIT());
    const e = await revertOf(() => exporterAs(f.stranger).exportRecord(recordId, floor - 1));
    expect(e.errorName).to.equal("GasLimitTooLow");
    expect(e.errorArgs).to.deep.equal({ given: BigInt(floor - 1), minimum: BigInt(floor) });
    // The old floor (400,000) is below it.
    expect((await revertOf(() => exporterAs(f.stranger).exportRecord(recordId, 400_000))).errorName).to.equal("GasLimitTooLow");
    await exporterAs(f.stranger).exportRecord(recordId);
    expect((await f.l2Messenger.sentMessage(0)).minGasLimit).to.equal(BigInt(floor));
  });

  describe("stale statuses: what a keeper must still send to L1", function () {
    it("isStatusStale equals the exporter's view through the life of a record", async function () {
      const recordId = await X.passClaim(f);
      const same = async (expected) => {
        expect(await exporter.isStatusStale(recordId)).to.equal(expected);
        expect(await f.exporter.isStatusStale(recordId)).to.equal(expected);
      };
      await same(false); // never exported: L1 holds nothing that could be behind
      expect(await exporter.isStatusStale(id("record.none"))).to.equal(false);
      await exporterAs(f.stranger).exportRecord(recordId);
      await same(false); // VALID sent, VALID on the gate
      await new GateClient(gateAddr, f.ownerA).revoke(recordId, "document withdrawn");
      await same(true); // revoked on L2, the revocation not sent yet
      await exporterAs(f.outsider).exportStatus(recordId);
      await same(false);
    });

    it("exportedRecords and staleRecords list, from the exporter's events, exactly the records the chain calls stale", async function () {
      const start = await ethers.provider.getBlockNumber();
      const ids = [];
      for (let i = 0; i < 5; i++) ids.push(await X.passClaim(f, { subject: id("stale.subject." + i), factHash: id("stale.fact." + i) }));
      // Records 0..3 are exported (record 1 twice); record 4 never is.
      for (const i of [0, 1, 2, 3, 1]) await exporterAs(f.stranger).exportRecord(ids[i]);
      expect(await exporter.exportedRecords()).to.deep.equal(ids.slice(0, 4)); // each once, in order of first export
      expect(await exporter.staleRecords()).to.deep.equal([]);

      // Revoke 1 and 3 (exported), and 4 (never exported: not stale, L1 has never seen it).
      const owner = new GateClient(gateAddr, f.ownerA);
      for (const i of [1, 3, 4]) await owner.revoke(ids[i], "revoked " + i);
      const stale = await exporter.staleRecords();
      expect(stale).to.deep.equal([
        { recordId: ids[1], lastExportedStatus: RecordStatus.VALID, exportCount: 2 },
        { recordId: ids[3], lastExportedStatus: RecordStatus.VALID, exportCount: 1 },
      ]);
      // The oracle: the exporter's own view, for every record.
      for (let i = 0; i < ids.length; i++) {
        expect(stale.some((r) => r.recordId === ids[i]), `record ${i}`).to.equal(await f.exporter.isStatusStale(ids[i]));
      }
      // A block range: only records exported within it are looked at.
      const latest = await ethers.provider.getBlockNumber();
      expect(await exporter.staleRecords(latest + 1)).to.deep.equal([]);
      expect(await exporter.exportedRecords(start, start)).to.deep.equal([]);
      expect((await exporter.staleRecords(start, latest)).map((r) => r.recordId)).to.deep.equal([ids[1], ids[3]]);

      // The keeper sends them: one exportStatus each, then nothing is stale.
      const sent = await exporterAs(f.outsider).exportStaleStatuses();
      expect(sent.map((r) => r.recordId)).to.deep.equal([ids[1], ids[3]]);
      expect(sent.map((r) => r.status)).to.deep.equal([RecordStatus.REVOKED, RecordStatus.REVOKED]);
      expect(sent.map((r) => r.nonce)).to.deep.equal([3, 2]);
      expect(await exporter.staleRecords()).to.deep.equal([]);
      expect(await exporterAs(f.outsider).exportStaleStatuses()).to.deep.equal([]);
      for (const i of [1, 3]) expect(await f.exporter.isStatusStale(ids[i])).to.equal(false);

      // A read-only client cannot send.
      await owner.revoke(ids[0], "revoked 0");
      let message = "";
      await exporter.exportStaleStatuses().catch((err) => (message = err.message));
      expect(message).to.contain("PoVExporter.exportStatus needs a signer");
      expect((await exporter.staleRecords()).map((r) => r.recordId)).to.deep.equal([ids[0]]);
    });
  });

  it("failure paths are decoded: unknown record, not exported yet, gas limits, the mirror set twice", async function () {
    const stranger = exporterAs(f.stranger);
    let e = await revertOf(() => stranger.exportRecord(id("record.none")));
    expect(e.errorName).to.equal("RecordNotFound");
    expect(e.errorArgs).to.deep.equal({ recordId: id("record.none") });
    expect(e.method).to.equal("PoVExporter.exportRecord");

    const recordId = await X.passClaim(f);
    e = await revertOf(() => stranger.exportStatus(recordId));
    expect(e.errorName).to.equal("RecordNotExported");
    expect(e.errorArgs).to.deep.equal({ recordId });
    e = await revertOf(() => stranger.exportAttestors(recordId));
    expect(e.errorName).to.equal("RecordNotExported");

    const { minRecord, minAttestors, max } = await exporter.gasLimits();
    e = await revertOf(() => stranger.exportRecord(recordId, minRecord - 1));
    expect(e.errorName).to.equal("GasLimitTooLow");
    expect(e.errorArgs).to.deep.equal({ given: BigInt(minRecord - 1), minimum: BigInt(minRecord) });
    e = await revertOf(() => stranger.exportRecord(recordId, max + 1));
    expect(e.errorName).to.equal("GasLimitTooHigh");
    expect(e.errorArgs).to.deep.equal({ given: BigInt(max + 1), maximum: BigInt(max) });
    await stranger.exportRecord(recordId);
    const attestorsFloor = await stranger.minAttestorsGasLimit(recordId);
    expect(attestorsFloor).to.be.lessThan(minAttestors); // two attestors, not sixteen
    e = await revertOf(() => stranger.exportAttestors(recordId, attestorsFloor - 1));
    expect(e.errorName).to.equal("GasLimitTooLow");
    expect(e.errorArgs).to.deep.equal({ given: BigInt(attestorsFloor - 1), minimum: BigInt(attestorsFloor) });

    e = await revertOf(() => exporterAs(f.deployer).setMirror(f.stranger.address));
    expect(e.errorName).to.equal("MirrorAlreadySet");
    e = await revertOf(() => stranger.setMirror(f.stranger.address));
    expect(e.errorName).to.equal("NotNetworkAdmin");
    expect(e.errorArgs).to.deep.equal({ caller: f.stranger.address });

    let message = "";
    await exporter.exportRecord(recordId).catch((err) => (message = err.message));
    expect(message).to.contain("PoVExporter.exportRecord needs a signer");
  });

  it("setMirror: before it exports revert MirrorNotSet; the registry's network admin sets it once", async function () {
    const fresh = await (await ethers.getContractFactory("PoVExporter", f.deployer)).deploy(
      gateAddr, await f.l2Messenger.getAddress()
    );
    const client = new ExporterClient(await fresh.getAddress(), f.deployer);
    expect(await client.mirror()).to.equal(ethers.ZeroAddress);
    const recordId = await X.passClaim(f);
    let e = await revertOf(() => client.exportRecord(recordId));
    expect(e.errorName).to.equal("MirrorNotSet");
    e = await revertOf(() => client.setMirror(ethers.ZeroAddress));
    expect(e.errorName).to.equal("ZeroAddress");
    const set = await client.setMirror(mirrorAddr);
    expect(set.events[0]).to.include({ contract: "PoVExporter", name: "MirrorSet" });
    expect(set.events[0].args).to.deep.equal({ mirror: mirrorAddr });
    expect(await client.mirror()).to.equal(mirrorAddr);
    expect((await client.exportRecord(recordId)).nonce).to.equal(1);
  });

  it("the mirror's own events and errors decode with the SDK", async function () {
    const recordId = await X.passClaim(f);
    await exporterAs(f.stranger).exportRecord(recordId);
    const receipt = await (await f.relay(0)).wait();
    const events = sdk.decodeLogs(receipt, { [mirrorAddr]: "PoVMirror" });
    const mirrored = sdk.findEvent(events, "RecordMirrored", "PoVMirror");
    const record = await gate.getRecord(recordId);
    expect(mirrored.args).to.deep.equal({
      recordId, recordHash: await f.gate.recordHash(recordId), appId: record.appId, subject: record.subject,
      schemaId: record.schemaId, uniquenessKey: record.uniquenessKey, status: BigInt(RecordStatus.VALID), nonce: 1n,
    });
    expect(sdk.findEvent(events, "StatusMirrored").args).to.deep.equal({
      recordId, previousStatus: 0n, newStatus: 1n, nonce: 1n,
    });

    // Calling the mirror directly is refused: only the L1 messenger may.
    const asMirrorCaller = sdk.contractOf("PoVMirror", mirrorAddr, f.stranger);
    let caught;
    await asMirrorCaller.receiveStatus(recordId, RecordStatus.REVOKED, 9).catch((err) => (caught = err));
    const decoded = sdk.decodeError(caught);
    expect(decoded.name).to.equal("NotMessenger");
    expect(decoded.args).to.deep.equal({ caller: f.stranger.address });
    expect(decoded.contracts).to.deep.equal(["PoVMirror", "L1EDMBurnLedger"]); // same error, same selector
  });
});
