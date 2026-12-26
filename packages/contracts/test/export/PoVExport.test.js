const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const {
  id, RecordStatus, APP_A, APP_B, SCHEMA_ON_BOARD, RECORD_TYPE, RECORD_VERSION, RECORD_FIELDS,
  ROLE_INSPECTOR, ROLE_CARRIER, attestorsHashOf,
  deployExport, passClaim, passClaimWithAttestors, revoke, gateRecord, recordToObject, offchainRecordHash,
  encodeRecordMessage, encodeStatusMessage, encodeAttestorsMessage, relayAsExporter, RELAY_GAS,
} = require("./_fixture");

const ZERO32 = ethers.ZeroHash;

/// How the floors are sized since Ethereum's Amsterdam fork (PoVExporter, decision D-27).
///
/// Hardhat's EVM is pre-Amsterdam: it cannot price EIP-8037's state gas, so the Amsterdam cost
/// of each handler comes from a measurement on a post-Amsterdam L1 (testnet/README.md 8.1, real
/// L1CrossDomainMessenger, 2 Dec 2026). That figure describes the handler as it was when it was
/// taken; the local measurement of the same case is kept here as its baseline. Two rules:
///   1. the local measurement may not exceed its baseline by more than 2 % (a dearer handler
///      invalidates the Amsterdam figure: re-measure with testnet/smoke/message-gas.js);
///   2. floor ≥ 1.5 × the Amsterdam worst case.
const LOCAL_BASELINE = {
  record: 300_725n, // receiveRecord, first record of a subject
  status: 29_304n, // receiveStatus before the record (the dearest status case)
  attestorsBase: 33_364n, // receiveAttestors ≈ base + perAttestor × n (2 → 123,811; 16 → 756,943)
  perAttestor: 45_224n,
};
const LOCAL_TOLERANCE_PERCENT = 2n;
const AMSTERDAM = {
  record: 1_443_929n, // first record of a subject, 13 fresh slots
  attestors1: 342_348n, // 3 fresh slots
  attestors16: 3_659_803n, // 33 fresh slots
  statusRevocation: 38_396n, // a revocation of a mirrored record, no fresh slot
  statusFirst: 117_146n, // a status before its record, 1 fresh slot (rehearsal of 2 Dec 2026, relayed at the floor)
};
/// receiveAttestors on Amsterdam for n attestors: the line through the two measurements.
const amsterdamAttestors = (n) =>
  AMSTERDAM.attestors1 + ((AMSTERDAM.attestors16 - AMSTERDAM.attestors1) * (BigInt(n) - 1n)) / 15n;
/// The bound the status floor was first set on, before the status-first case was measured on
/// Amsterdam: local figure + one fresh slot (the dearest per-slot surcharge measured: 88,670) + an
/// allowance for Amsterdam's dearer cold accesses (the revocation, no fresh slot, rose by 14,400).
/// The measurement (117,146) came in below it.
const FRESH_SLOT_SURCHARGE = 88_700n;
const COLD_ACCESS_ALLOWANCE = 15_000n;
const amsterdamStatusFirst = LOCAL_BASELINE.status + FRESH_SLOT_SURCHARGE + COLD_ACCESS_ALLOWANCE;

function expectAmsterdamMargin(worst, floor, what) {
  expect(floor * 10n, `${what}: floor ${floor} must be at least 1.5 × ${worst}`).to.be.greaterThanOrEqual(worst * 15n);
}
function expectNotDearer(used, baseline, what) {
  expect(used * 100n, `${what}: ${used} gas locally, baseline ${baseline}: re-measure on Amsterdam`).to.be.lessThanOrEqual(
    baseline * (100n + LOCAL_TOLERANCE_PERCENT)
  );
}
function marginOf(worst, floor) {
  return Number((floor * 100n) / worst) / 100;
}

/// Assert that the mirror holds exactly the gate's record (all eleven fields).
async function expectMirrorEqualsGate(f, recordId) {
  const onGate = await gateRecord(f, recordId);
  const onMirror = recordToObject(await f.mirror.getRecord(recordId));
  for (const k of [...RECORD_FIELDS, "status"]) {
    expect(onMirror[k], `field ${k}`).to.equal(onGate[k]);
  }
}

/// Assert the mirror holds the gate's ten immutable fields, with the given status.
async function expectMirrorFields(f, recordId, status) {
  const onGate = await gateRecord(f, recordId);
  const onMirror = recordToObject(await f.mirror.getRecord(recordId));
  for (const k of RECORD_FIELDS) expect(onMirror[k], `field ${k}`).to.equal(onGate[k]);
  expect(onMirror.status).to.equal(status);
}

describe("PoV export: PoVExporter (L2) → PoVMirror (L1)", function () {
  describe("deployment and configuration", function () {
    it("fixes the gate, the messengers, the exporter and the mirrored L2 for ever", async function () {
      const f = await loadFixture(deployExport);
      expect(await f.exporter.GATE()).to.equal(await f.gate.getAddress());
      expect(await f.exporter.MESSENGER()).to.equal(await f.l2Messenger.getAddress());
      expect(await f.exporter.mirror()).to.equal(await f.mirror.getAddress());
      expect(await f.mirror.MESSENGER()).to.equal(await f.l1Messenger.getAddress());
      expect(await f.mirror.EXPORTER()).to.equal(await f.exporter.getAddress());
      expect(await f.mirror.L2_CHAIN_ID()).to.equal(f.chainId);
      expect(await f.mirror.L2_GATE()).to.equal(await f.gate.getAddress());
    });

    it("uses the gate's record type hash on L1", async function () {
      const f = await loadFixture(deployExport);
      expect(await f.mirror.RECORD_TYPEHASH()).to.equal(await f.gate.RECORD_TYPEHASH());
      expect(await f.mirror.RECORD_TYPEHASH()).to.equal(ethers.keccak256(ethers.toUtf8Bytes(RECORD_TYPE)));
    });

    it("uses the gate's record version and attestation bound on L1", async function () {
      const f = await loadFixture(deployExport);
      expect(await f.mirror.RECORD_VERSION()).to.equal(await f.gate.RECORD_VERSION());
      expect(await f.mirror.RECORD_VERSION()).to.equal(BigInt(RECORD_VERSION));
      expect(await f.mirror.MAX_ATTESTATIONS()).to.equal(await f.gate.MAX_ATTESTATIONS());
    });

    it("the mirror is set once, by the registry's network admin only (whoever deployed the exporter), and never to zero", async function () {
      const f = await loadFixture(deployExport);
      const fresh = await (await ethers.getContractFactory("PoVExporter", f.deployer)).deploy(
        await f.gate.getAddress(),
        await f.l2Messenger.getAddress()
      );
      const mirrorAddr = await f.mirror.getAddress();

      await expect(fresh.connect(f.stranger).setMirror(mirrorAddr))
        .to.be.revertedWithCustomError(fresh, "NotNetworkAdmin").withArgs(f.stranger.address);
      // Deploying the exporter gives no power over it: one deployed by a stranger is still
      // the network admin's to wire, and the power follows a hand-over of the network admin.
      const byStranger = await (await ethers.getContractFactory("PoVExporter", f.stranger)).deploy(
        await f.gate.getAddress(), await f.l2Messenger.getAddress()
      );
      await expect(byStranger.connect(f.stranger).setMirror(mirrorAddr))
        .to.be.revertedWithCustomError(byStranger, "NotNetworkAdmin").withArgs(f.stranger.address);
      await f.registry.connect(f.admin).transferNetworkAdmin(f.outsider.address);
      await expect(byStranger.connect(f.outsider).setMirror(mirrorAddr))
        .to.be.revertedWithCustomError(byStranger, "NotNetworkAdmin").withArgs(f.outsider.address); // pending is not admin
      await f.registry.connect(f.outsider).acceptNetworkAdmin();
      await expect(byStranger.connect(f.admin).setMirror(mirrorAddr))
        .to.be.revertedWithCustomError(byStranger, "NotNetworkAdmin").withArgs(f.admin.address);
      await expect(byStranger.connect(f.outsider).setMirror(mirrorAddr)).to.emit(byStranger, "MirrorSet").withArgs(mirrorAddr);
      await f.registry.connect(f.outsider).transferNetworkAdmin(f.admin.address);
      await f.registry.connect(f.admin).acceptNetworkAdmin();
      await expect(fresh.connect(f.deployer).setMirror(ethers.ZeroAddress))
        .to.be.revertedWithCustomError(fresh, "ZeroAddress");
      await expect(fresh.connect(f.deployer).setMirror(mirrorAddr)).to.emit(fresh, "MirrorSet").withArgs(mirrorAddr);
      await expect(fresh.connect(f.deployer).setMirror(f.stranger.address))
        .to.be.revertedWithCustomError(fresh, "MirrorAlreadySet");
      expect(await fresh.mirror()).to.equal(mirrorAddr);
    });

    it("nothing can be exported before the mirror is set", async function () {
      const f = await loadFixture(deployExport);
      const recordId = await passClaim(f);
      const fresh = await (await ethers.getContractFactory("PoVExporter")).deploy(
        await f.gate.getAddress(),
        await f.l2Messenger.getAddress()
      );
      await expect(fresh.exportRecord(recordId, f.MIN_RECORD_GAS)).to.be.revertedWithCustomError(fresh, "MirrorNotSet");
      await expect(fresh.exportStatus(recordId, f.MIN_STATUS_GAS)).to.be.revertedWithCustomError(fresh, "MirrorNotSet");
      await expect(fresh.exportAttestors(recordId, f.MIN_ATTESTORS_GAS)).to.be.revertedWithCustomError(fresh, "MirrorNotSet");
    });

    it("constructors refuse zero addresses and a zero chain id", async function () {
      const f = await loadFixture(deployExport);
      const Exporter = await ethers.getContractFactory("PoVExporter");
      const Mirror = await ethers.getContractFactory("PoVMirror");
      const a = f.stranger.address;
      await expect(Exporter.deploy(ethers.ZeroAddress, a)).to.be.revertedWithCustomError(Exporter, "ZeroAddress");
      await expect(Exporter.deploy(a, ethers.ZeroAddress)).to.be.revertedWithCustomError(Exporter, "ZeroAddress");
      await expect(Mirror.deploy(ethers.ZeroAddress, a, 1, a)).to.be.revertedWithCustomError(Mirror, "ZeroAddress");
      await expect(Mirror.deploy(a, ethers.ZeroAddress, 1, a)).to.be.revertedWithCustomError(Mirror, "ZeroAddress");
      await expect(Mirror.deploy(a, a, 1, ethers.ZeroAddress)).to.be.revertedWithCustomError(Mirror, "ZeroAddress");
      await expect(Mirror.deploy(a, a, 0, a)).to.be.revertedWithCustomError(Mirror, "ZeroChainId");
    });

    it("the mirror has no function besides the three message entry points and views", async function () {
      const f = await loadFixture(deployExport);
      const writers = f.mirror.interface.fragments
        .filter((x) => x.type === "function" && x.stateMutability !== "view" && x.stateMutability !== "pure")
        .map((x) => x.name)
        .sort();
      expect(writers).to.deep.equal(["receiveAttestors", "receiveRecord", "receiveStatus"]);
    });
  });

  describe("export of a VALID record, end to end", function () {
    it("anyone can export; the message goes to the mirror through the L2 messenger", async function () {
      const f = await loadFixture(deployExport);
      const recordId = await passClaim(f);
      const rec = await gateRecord(f, recordId);
      const hash = await f.gate.recordHash(recordId);

      await expect(f.exporter.connect(f.stranger).exportRecord(recordId, f.MIN_RECORD_GAS))
        .to.emit(f.exporter, "RecordExported")
        .withArgs(recordId, hash, RecordStatus.VALID, 1, f.stranger.address);

      expect(await f.l2Messenger.sentCount()).to.equal(1);
      const msg = await f.l2Messenger.sentMessage(0);
      expect(msg.sender).to.equal(await f.exporter.getAddress());
      expect(msg.target).to.equal(await f.mirror.getAddress());
      expect(msg.minGasLimit).to.equal(f.MIN_RECORD_GAS);
      expect(msg.message).to.equal(encodeRecordMessage(f.mirror, rec, hash, 1));

      expect(await f.exporter.exportCount(recordId)).to.equal(1);
      expect(await f.exporter.lastExportedStatus(recordId)).to.equal(RecordStatus.VALID);
    });

    it("nothing is visible on L1 until the message is relayed", async function () {
      const f = await loadFixture(deployExport);
      const recordId = await passClaim(f);
      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);

      expect(await f.mirror.isKnown(recordId)).to.equal(false);
      expect(await f.mirror.isValid(recordId)).to.equal(false);
      expect(await f.mirror.statusOf(recordId)).to.equal(RecordStatus.NONE);
      expect(await f.mirror.recordHashOf(recordId)).to.equal(ZERO32);
      expect(await f.mirror.attestorsHashOf(recordId)).to.equal(ZERO32);
      expect(await f.mirror.recordVersionOf(recordId)).to.equal(0n);
      expect(await f.mirror.receivedAt(recordId)).to.equal(0);
      const empty = recordToObject(await f.mirror.getRecord(recordId));
      expect(empty.recordId).to.equal(ZERO32);
      expect(empty.status).to.equal(RecordStatus.NONE);
    });

    it("after the relay the mirror holds exactly the gate's record", async function () {
      const f = await loadFixture(deployExport);
      const recordId = await passClaim(f);
      const rec = await gateRecord(f, recordId);
      const hash = await f.gate.recordHash(recordId);
      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);

      const tx = f.relay(0);
      await expect(tx)
        .to.emit(f.mirror, "RecordMirrored")
        .withArgs(recordId, hash, rec.appId, rec.subject, rec.schemaId, rec.uniquenessKey, RecordStatus.VALID, 1);
      await expect(tx)
        .to.emit(f.mirror, "StatusMirrored")
        .withArgs(recordId, RecordStatus.NONE, RecordStatus.VALID, 1);
      await expect(tx).to.emit(f.l1Messenger, "RelayedMessage").withArgs(0);

      await expectMirrorEqualsGate(f, recordId);
      expect(await f.mirror.recordHashOf(recordId)).to.equal(hash);
      expect(await f.mirror.attestorsHashOf(recordId)).to.equal(rec.attestorsHash);
      expect(await f.mirror.attestorsHashOf(recordId))
        .to.equal(attestorsHashOf([f.inspector.address, f.carrier.address], [ROLE_INSPECTOR, ROLE_CARRIER]));
      expect(await f.mirror.recordVersionOf(recordId)).to.equal(BigInt(RECORD_VERSION));
      expect(await f.mirror.isKnown(recordId)).to.equal(true);
      expect(await f.mirror.isValid(recordId)).to.equal(true);
      expect(await f.mirror.statusOf(recordId)).to.equal(RecordStatus.VALID);
      expect(await f.mirror.recordOf(rec.appId, rec.subject)).to.equal(recordId);
      expect(await f.mirror.claimedBy(rec.uniquenessKey)).to.equal(recordId);
      expect(await f.mirror.receivedAt(recordId)).to.equal(await time.latest());
      expect(await f.mirror.lastNonce(recordId)).to.equal(1);
    });

    it("the record hash computed off-chain equals the gate's and the mirror's", async function () {
      const f = await loadFixture(deployExport);
      const recordId = await passClaim(f);
      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
      await f.relay(0);

      const rec = await gateRecord(f, recordId);
      const offchain = offchainRecordHash(f.chainId, await f.gate.getAddress(), rec);
      expect(offchain).to.equal(await f.gate.recordHash(recordId));
      expect(offchain).to.equal(await f.mirror.recordHashOf(recordId));

      // ...and from the mirror's own data and configuration alone, as an L1 integrator would.
      const mirrored = recordToObject(await f.mirror.getRecord(recordId));
      expect(offchainRecordHash(await f.mirror.L2_CHAIN_ID(), await f.mirror.L2_GATE(), mirrored)).to.equal(offchain);
    });

    it("records of two applications are mirrored side by side", async function () {
      const f = await loadFixture(deployExport);
      const a = await passClaim(f);
      const b = await passClaim(f, { appId: APP_B, subject: id("subject.b"), factHash: id("fact.b") });
      await f.exporter.exportRecord(a, f.MIN_RECORD_GAS);
      await f.exporter.exportRecord(b, f.MIN_RECORD_GAS);
      await f.relay(1);
      await f.relay(0);
      await expectMirrorEqualsGate(f, a);
      await expectMirrorEqualsGate(f, b);
      expect(await f.mirror.recordOf(APP_B, id("subject.b"))).to.equal(b);
      expect(await f.mirror.recordOf(APP_A, id("subject.b"))).to.equal(ZERO32);
    });
  });

  describe("what the exporter refuses", function () {
    it("a record the gate does not hold", async function () {
      const f = await loadFixture(deployExport);
      const unknown = id("no such record");
      await expect(f.exporter.exportRecord(unknown, f.MIN_RECORD_GAS))
        .to.be.revertedWithCustomError(f.exporter, "RecordNotFound").withArgs(unknown);
      await expect(f.exporter.exportStatus(unknown, f.MIN_STATUS_GAS))
        .to.be.revertedWithCustomError(f.exporter, "RecordNotExported").withArgs(unknown);
      expect(await f.l2Messenger.sentCount()).to.equal(0);
    });

    it("a status-only export of a record whose fields were never exported", async function () {
      const f = await loadFixture(deployExport);
      const recordId = await passClaim(f);
      await expect(f.exporter.exportStatus(recordId, f.MIN_STATUS_GAS))
        .to.be.revertedWithCustomError(f.exporter, "RecordNotExported").withArgs(recordId);
    });

    it("a gas limit below the floor (the message could not succeed on L1)", async function () {
      const f = await loadFixture(deployExport);
      const recordId = await passClaim(f);
      await expect(f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS - 1n))
        .to.be.revertedWithCustomError(f.exporter, "GasLimitTooLow").withArgs(f.MIN_RECORD_GAS - 1n, f.MIN_RECORD_GAS);
      await expect(f.exporter.exportRecord(recordId, 0))
        .to.be.revertedWithCustomError(f.exporter, "GasLimitTooLow");
      // The status floor is lower and does not open the record path.
      await expect(f.exporter.exportRecord(recordId, f.MIN_STATUS_GAS))
        .to.be.revertedWithCustomError(f.exporter, "GasLimitTooLow");

      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
      await expect(f.exporter.exportStatus(recordId, f.MIN_STATUS_GAS - 1n))
        .to.be.revertedWithCustomError(f.exporter, "GasLimitTooLow").withArgs(f.MIN_STATUS_GAS - 1n, f.MIN_STATUS_GAS);
      await f.exporter.exportStatus(recordId, f.MIN_STATUS_GAS);
    });

    it("a gas limit above the ceiling (the withdrawal could not be finalized on L1)", async function () {
      const f = await loadFixture(deployExport);
      const recordId = await passClaim(f);
      await expect(f.exporter.exportRecord(recordId, f.MAX_GAS + 1n))
        .to.be.revertedWithCustomError(f.exporter, "GasLimitTooHigh").withArgs(f.MAX_GAS + 1n, f.MAX_GAS);
      await f.exporter.exportRecord(recordId, f.MAX_GAS);
      await expect(f.exporter.exportStatus(recordId, 0xffffffff))
        .to.be.revertedWithCustomError(f.exporter, "GasLimitTooHigh");
      await f.exporter.exportStatus(recordId, f.MAX_GAS);
    });
  });

  describe("authentication on L1", function () {
    async function exported() {
      const f = await deployExport();
      const recordId = await passClaim(f);
      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
      const rec = await gateRecord(f, recordId);
      const hash = await f.gate.recordHash(recordId);
      return { ...f, recordId, rec, hash };
    }

    it("a direct call to the mirror reverts (caller is not the messenger)", async function () {
      const f = await loadFixture(exported);
      await expect(f.mirror.connect(f.stranger).receiveRecord(f.rec, RECORD_VERSION, f.hash, 1))
        .to.be.revertedWithCustomError(f.mirror, "NotMessenger").withArgs(f.stranger.address);
      await expect(
        f.mirror.connect(f.stranger).receiveAttestors(
          f.recordId, [f.inspector.address, f.carrier.address], [ROLE_INSPECTOR, ROLE_CARRIER]
        )
      ).to.be.revertedWithCustomError(f.mirror, "NotMessenger").withArgs(f.stranger.address);
      await expect(f.mirror.connect(f.stranger).receiveStatus(f.recordId, RecordStatus.REVOKED, 1))
        .to.be.revertedWithCustomError(f.mirror, "NotMessenger").withArgs(f.stranger.address);
      // Not even EDMA's own accounts: deployer, network admin, application owner.
      for (const who of [f.deployer, f.admin, f.ownerA]) {
        await expect(f.mirror.connect(who).receiveStatus(f.recordId, RecordStatus.REVOKED, 1))
          .to.be.revertedWithCustomError(f.mirror, "NotMessenger");
      }
      expect(await f.mirror.isKnown(f.recordId)).to.equal(false);
    });

    it("a genuine message delivered by another messenger reverts (right sender, wrong caller)", async function () {
      const f = await loadFixture(exported);
      const fake = await (await ethers.getContractFactory("MockCrossDomainMessenger")).deploy();
      await fake.setOther(await f.l2Messenger.getAddress());
      await expect(fake.relayStrict(0))
        .to.be.revertedWithCustomError(f.mirror, "NotMessenger").withArgs(await fake.getAddress());
      expect(await f.mirror.isKnown(f.recordId)).to.equal(false);
    });

    it("the messenger relaying a message from another L2 sender reverts (right caller, wrong sender)", async function () {
      const f = await loadFixture(exported);
      const mirrorAddr = await f.mirror.getAddress();
      const recordMsg = encodeRecordMessage(f.mirror, f.rec, f.hash, 1);
      const statusMsg = encodeStatusMessage(f.mirror, f.recordId, RecordStatus.REVOKED, 1);
      for (const sender of [f.stranger.address, f.deployer.address, await f.gate.getAddress(), mirrorAddr]) {
        await expect(f.l1Messenger.relayCrafted(sender, mirrorAddr, recordMsg))
          .to.be.revertedWithCustomError(f.mirror, "NotExporter").withArgs(sender);
        await expect(f.l1Messenger.relayCrafted(sender, mirrorAddr, statusMsg))
          .to.be.revertedWithCustomError(f.mirror, "NotExporter").withArgs(sender);
      }
      expect(await f.mirror.isKnown(f.recordId)).to.equal(false);
      expect(await f.mirror.lastNonce(f.recordId)).to.equal(0);
    });

    it("a second exporter over the same gate cannot write to the mirror", async function () {
      const f = await loadFixture(exported);
      const rogue = await (await ethers.getContractFactory("PoVExporter", f.stranger)).deploy(
        await f.gate.getAddress(),
        await f.l2Messenger.getAddress()
      );
      // (only the network admin can point an exporter at a mirror; here it does so for the rogue
      // one, which shows that even then the mirror accepts nothing from it)
      await rogue.connect(f.admin).setMirror(await f.mirror.getAddress());
      await rogue.exportRecord(f.recordId, f.MIN_RECORD_GAS); // message index 1

      await expect(f.l1Messenger.relayStrict(1))
        .to.be.revertedWithCustomError(f.mirror, "NotExporter").withArgs(await rogue.getAddress());

      // The real messenger does not revert on a failing target: the message is marked failed.
      await expect(f.relay(1)).to.emit(f.l1Messenger, "FailedRelayedMessage").withArgs(1);
      expect(await f.l1Messenger.failedMessages(1)).to.equal(true);
      expect(await f.mirror.isKnown(f.recordId)).to.equal(false);

      // The genuine message is unaffected.
      await f.relay(0);
      await expectMirrorEqualsGate(f, f.recordId);
    });

    it("outside a relay the messenger reports no cross-domain sender", async function () {
      const f = await loadFixture(exported);
      await expect(f.l1Messenger.xDomainMessageSender()).to.be.revertedWith(
        "CrossDomainMessenger: xDomainMessageSender is not set"
      );
      await f.relay(0);
      await expect(f.l1Messenger.xDomainMessageSender()).to.be.reverted;
    });
  });

  describe("integrity of what is mirrored", function () {
    async function exported() {
      const f = await deployExport();
      const recordId = await passClaim(f);
      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
      const rec = await gateRecord(f, recordId);
      const hash = await f.gate.recordHash(recordId);
      return { ...f, recordId, rec, hash };
    }

    const altered = (rec, field) => {
      if (field === "consumer") return { ...rec, consumer: "0x00000000000000000000000000000000000000c1" };
      if (field === "verifiedAt") return { ...rec, verifiedAt: rec.verifiedAt + 1n };
      return { ...rec, [field]: id(`altered ${field}`) };
    };

    for (const field of RECORD_FIELDS) {
      it(`a message whose ${field} does not match the hash is rejected`, async function () {
        const f = await loadFixture(exported);
        const bad = altered(f.rec, field);
        await expect(relayAsExporter(f, encodeRecordMessage(f.mirror, bad, f.hash, 1)))
          .to.be.revertedWithCustomError(f.mirror, "RecordHashMismatch");
        expect(await f.mirror.isKnown(f.recordId)).to.equal(false);
        expect(await f.mirror.isKnown(bad.recordId)).to.equal(false);
      });
    }

    it("a message with an altered hash is rejected", async function () {
      const f = await loadFixture(exported);
      const badHash = id("not the hash");
      await expect(relayAsExporter(f, encodeRecordMessage(f.mirror, f.rec, badHash, 1)))
        .to.be.revertedWithCustomError(f.mirror, "RecordHashMismatch").withArgs(f.recordId, f.hash, badHash);
    });

    it("a message in another record format version is rejected, whatever its hash", async function () {
      const f = await loadFixture(exported);
      const gateAddr = await f.gate.getAddress();
      for (const version of [0, 2, 255]) {
        // the genuine hash, and a hash that is consistent with the claimed version
        await expect(relayAsExporter(f, encodeRecordMessage(f.mirror, f.rec, f.hash, 1, version)))
          .to.be.revertedWithCustomError(f.mirror, "UnsupportedRecordVersion").withArgs(version);
        const consistent = offchainRecordHash(f.chainId, gateAddr, f.rec, version);
        await expect(relayAsExporter(f, encodeRecordMessage(f.mirror, f.rec, consistent, 1, version)))
          .to.be.revertedWithCustomError(f.mirror, "UnsupportedRecordVersion").withArgs(version);
      }
      expect(await f.mirror.isKnown(f.recordId)).to.equal(false);
      // the exporter sends the gate's version, which the mirror accepts
      const sent = (await f.l2Messenger.sentMessage(0)).message;
      expect(sent).to.equal(encodeRecordMessage(f.mirror, f.rec, f.hash, 1, 1));
      await f.relay(0);
      expect(await f.mirror.isKnown(f.recordId)).to.equal(true);
    });

    it("a mirror configured for another L2 chain id or another gate rejects the genuine message", async function () {
      const f = await loadFixture(exported);
      const Mirror = await ethers.getContractFactory("PoVMirror");
      const l1 = await f.l1Messenger.getAddress();
      const exporterAddr = await f.exporter.getAddress();
      const message = encodeRecordMessage(f.mirror, f.rec, f.hash, 1);

      const otherChain = await Mirror.deploy(l1, exporterAddr, f.chainId + 1n, await f.gate.getAddress());
      await expect(f.l1Messenger.relayCrafted(exporterAddr, await otherChain.getAddress(), message))
        .to.be.revertedWithCustomError(otherChain, "RecordHashMismatch");

      const otherGate = await Mirror.deploy(l1, exporterAddr, f.chainId, f.stranger.address);
      await expect(f.l1Messenger.relayCrafted(exporterAddr, await otherGate.getAddress(), message))
        .to.be.revertedWithCustomError(otherGate, "RecordHashMismatch");
    });

    it("fields can never change: a second message with other fields for the same record reverts", async function () {
      const f = await loadFixture(exported);
      await f.relay(0);
      const gateAddr = await f.gate.getAddress();

      for (const field of RECORD_FIELDS.filter((x) => x !== "recordId")) {
        const other = altered(f.rec, field);
        const otherHash = offchainRecordHash(f.chainId, gateAddr, other); // internally consistent
        await expect(relayAsExporter(f, encodeRecordMessage(f.mirror, other, otherHash, 2)))
          .to.be.revertedWithCustomError(f.mirror, "RecordFieldsMismatch")
          .withArgs(f.recordId, f.hash, otherHash);
      }
      await expectMirrorEqualsGate(f, f.recordId);
      expect(await f.mirror.lastNonce(f.recordId)).to.equal(1);
    });

    it("a message must carry VALID or REVOKED and a nonce of at least 1", async function () {
      const f = await loadFixture(exported);
      await expect(relayAsExporter(f, encodeRecordMessage(f.mirror, { ...f.rec, status: RecordStatus.NONE }, f.hash, 1)))
        .to.be.revertedWithCustomError(f.mirror, "InvalidStatus");
      await expect(relayAsExporter(f, encodeStatusMessage(f.mirror, f.recordId, RecordStatus.NONE, 1)))
        .to.be.revertedWithCustomError(f.mirror, "InvalidStatus");
      await expect(relayAsExporter(f, encodeRecordMessage(f.mirror, f.rec, f.hash, 0)))
        .to.be.revertedWithCustomError(f.mirror, "InvalidNonce");
      await expect(relayAsExporter(f, encodeStatusMessage(f.mirror, f.recordId, RecordStatus.VALID, 0)))
        .to.be.revertedWithCustomError(f.mirror, "InvalidNonce");
      // An out-of-range status does not even decode.
      const raw = encodeStatusMessage(f.mirror, f.recordId, RecordStatus.REVOKED, 1).replace(/02(0{62})01$/, (_, zeros) => `03${zeros}01`);
      expect(raw).to.not.equal(encodeStatusMessage(f.mirror, f.recordId, RecordStatus.REVOKED, 1));
      await expect(relayAsExporter(f, raw)).to.be.reverted;
    });
  });

  describe("revocation", function () {
    async function mirroredValid() {
      const f = await deployExport();
      const recordId = await passClaim(f);
      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
      await f.relay(0);
      return { ...f, recordId };
    }

    it("is not visible on L1 until somebody exports it", async function () {
      const f = await loadFixture(mirroredValid);
      await revoke(f, f.recordId);
      expect(await f.gate.isValid(f.recordId)).to.equal(false);
      expect(await f.mirror.isValid(f.recordId)).to.equal(true); // the documented delay
    });

    it("propagates through exportStatus", async function () {
      const f = await loadFixture(mirroredValid);
      await revoke(f, f.recordId);

      await expect(f.exporter.connect(f.outsider).exportStatus(f.recordId, f.MIN_STATUS_GAS))
        .to.emit(f.exporter, "StatusExported")
        .withArgs(f.recordId, RecordStatus.REVOKED, 2, f.outsider.address);
      const msg = await f.l2Messenger.sentMessage(1);
      expect(msg.target).to.equal(await f.mirror.getAddress());
      expect(msg.minGasLimit).to.equal(f.MIN_STATUS_GAS);
      expect(msg.message).to.equal(encodeStatusMessage(f.mirror, f.recordId, RecordStatus.REVOKED, 2));
      expect(await f.exporter.exportCount(f.recordId)).to.equal(2);
      expect(await f.exporter.lastExportedStatus(f.recordId)).to.equal(RecordStatus.REVOKED);

      await expect(f.relay(1))
        .to.emit(f.mirror, "StatusMirrored")
        .withArgs(f.recordId, RecordStatus.VALID, RecordStatus.REVOKED, 2);

      expect(await f.mirror.statusOf(f.recordId)).to.equal(RecordStatus.REVOKED);
      expect(await f.mirror.isValid(f.recordId)).to.equal(false);
      expect(await f.mirror.isKnown(f.recordId)).to.equal(true);
      expect(await f.mirror.lastNonce(f.recordId)).to.equal(2);
      await expectMirrorEqualsGate(f, f.recordId);
    });

    it("propagates through a full exportRecord", async function () {
      const f = await loadFixture(mirroredValid);
      await revoke(f, f.recordId);
      const hash = await f.gate.recordHash(f.recordId);

      await expect(f.exporter.exportRecord(f.recordId, f.MIN_RECORD_GAS))
        .to.emit(f.exporter, "RecordExported")
        .withArgs(f.recordId, hash, RecordStatus.REVOKED, 2, f.admin.address);

      const tx = f.relay(1);
      await expect(tx).to.emit(f.mirror, "StatusMirrored").withArgs(f.recordId, RecordStatus.VALID, RecordStatus.REVOKED, 2);
      await expect(tx).to.not.emit(f.mirror, "RecordMirrored"); // fields were stored once already

      await expectMirrorEqualsGate(f, f.recordId);
      expect(await f.mirror.recordHashOf(f.recordId)).to.equal(hash); // the hash excludes status
    });

    it("a record that is already REVOKED when first exported is mirrored as REVOKED", async function () {
      const f = await loadFixture(deployExport);
      const recordId = await passClaim(f);
      await revoke(f, recordId);
      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
      await expect(f.relay(0))
        .to.emit(f.mirror, "StatusMirrored").withArgs(recordId, RecordStatus.NONE, RecordStatus.REVOKED, 1);
      await expectMirrorEqualsGate(f, recordId);
      expect(await f.mirror.isKnown(recordId)).to.equal(true);
      expect(await f.mirror.isValid(recordId)).to.equal(false);
    });

    it("exporting the status of a still-valid record changes nothing on L1", async function () {
      const f = await loadFixture(mirroredValid);
      await f.exporter.exportStatus(f.recordId, f.MIN_STATUS_GAS);
      await expect(f.relay(1)).to.not.emit(f.mirror, "StatusMirrored");
      expect(await f.mirror.isValid(f.recordId)).to.equal(true);
      expect(await f.mirror.lastNonce(f.recordId)).to.equal(2);
    });
  });

  describe("ordering, duplicates and stickiness", function () {
    /// Message 0: record (VALID, nonce 1). Message 1: status (REVOKED, nonce 2). Nothing relayed.
    async function validThenRevokedSent() {
      const f = await deployExport();
      const recordId = await passClaim(f);
      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
      await revoke(f, recordId);
      await f.exporter.exportStatus(recordId, f.MIN_STATUS_GAS);
      return { ...f, recordId };
    }

    it("REVOKED relayed before the original VALID record: final state is REVOKED with the right fields", async function () {
      const f = await loadFixture(validThenRevokedSent);

      await expect(f.relay(1))
        .to.emit(f.mirror, "StatusMirrored").withArgs(f.recordId, RecordStatus.NONE, RecordStatus.REVOKED, 2);
      // The revocation is remembered, but the record itself is still unknown on L1.
      expect(await f.mirror.isKnown(f.recordId)).to.equal(false);
      expect(await f.mirror.isValid(f.recordId)).to.equal(false);
      expect(await f.mirror.statusOf(f.recordId)).to.equal(RecordStatus.NONE);
      expect(await f.mirror.lastNonce(f.recordId)).to.equal(2);

      const tx = f.relay(0);
      await expect(tx).to.emit(f.mirror, "RecordMirrored");
      await expect(tx).to.emit(f.mirror, "StaleStatusIgnored").withArgs(f.recordId, 1, 2);
      await expect(tx).to.not.emit(f.mirror, "StatusMirrored");

      await expectMirrorFields(f, f.recordId, RecordStatus.REVOKED);
      await expectMirrorEqualsGate(f, f.recordId);
      expect(await f.mirror.isKnown(f.recordId)).to.equal(true);
      expect(await f.mirror.isValid(f.recordId)).to.equal(false);
      expect(await f.mirror.statusOf(f.recordId)).to.equal(RecordStatus.REVOKED);
      expect(await f.mirror.recordHashOf(f.recordId)).to.equal(await f.gate.recordHash(f.recordId));
      expect(await f.mirror.lastNonce(f.recordId)).to.equal(2);
    });

    it("the same two messages in order give the same final state", async function () {
      const f = await loadFixture(validThenRevokedSent);
      await f.relay(0);
      expect(await f.mirror.isValid(f.recordId)).to.equal(true);
      await f.relay(1);
      await expectMirrorEqualsGate(f, f.recordId);
      expect(await f.mirror.statusOf(f.recordId)).to.equal(RecordStatus.REVOKED);
    });

    it("a VALID status message that overtakes the record does not make it readable early", async function () {
      const f = await loadFixture(deployExport);
      const recordId = await passClaim(f);
      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS); // 0: nonce 1
      await f.exporter.exportStatus(recordId, f.MIN_STATUS_GAS); // 1: nonce 2, VALID

      await f.relay(1);
      expect(await f.mirror.isKnown(recordId)).to.equal(false);
      expect(await f.mirror.isValid(recordId)).to.equal(false);
      expect((await f.mirror.getRecord(recordId)).status).to.equal(RecordStatus.NONE);

      await f.relay(0);
      await expectMirrorEqualsGate(f, recordId);
      expect(await f.mirror.isValid(recordId)).to.equal(true);
      expect(await f.mirror.lastNonce(recordId)).to.equal(2);
    });

    it("the messenger refuses to relay a successful message twice", async function () {
      const f = await loadFixture(validThenRevokedSent);
      await f.relay(0);
      // Only a failed message can be replayed (CrossDomainMessenger.relayMessage).
      await expect(f.relay(0)).to.be.revertedWith("CrossDomainMessenger: message cannot be replayed");
    });

    it("even if a message were delivered twice, nothing changes", async function () {
      const f = await loadFixture(validThenRevokedSent);
      await f.relay(0);
      const receivedAt = await f.mirror.receivedAt(f.recordId);
      await time.increase(1000);

      const again = f.l1Messenger.forceRelay(0);
      await expect(again).to.emit(f.mirror, "StaleStatusIgnored").withArgs(f.recordId, 1, 1);
      await expect(again).to.not.emit(f.mirror, "RecordMirrored");
      await expect(again).to.not.emit(f.mirror, "StatusMirrored");
      expect(await f.mirror.isValid(f.recordId)).to.equal(true);
      expect(await f.mirror.receivedAt(f.recordId)).to.equal(receivedAt);
      expect(await f.mirror.lastNonce(f.recordId)).to.equal(1);

      await f.relay(1); // REVOKED
      for (const index of [0, 1, 0, 1]) await f.l1Messenger.forceRelay(index);
      await expectMirrorEqualsGate(f, f.recordId);
      expect(await f.mirror.statusOf(f.recordId)).to.equal(RecordStatus.REVOKED);
      expect(await f.mirror.receivedAt(f.recordId)).to.equal(receivedAt);
      expect(await f.mirror.lastNonce(f.recordId)).to.equal(2);
    });

    it("repeated exports of the same record are harmless in any relay order", async function () {
      const f = await loadFixture(deployExport);
      const recordId = await passClaim(f);
      for (let i = 0; i < 3; i++) await f.exporter.connect(f.stranger).exportRecord(recordId, f.MIN_RECORD_GAS);
      expect(await f.exporter.exportCount(recordId)).to.equal(3);
      for (const index of [2, 0, 1]) await f.relay(index);
      await expectMirrorEqualsGate(f, recordId);
      expect(await f.mirror.lastNonce(recordId)).to.equal(3);
    });

    it("an older VALID status never overrides a newer one, a newer VALID never undoes REVOKED", async function () {
      const f = await loadFixture(validThenRevokedSent);
      await f.relay(0);
      await f.relay(1);
      const rec = await gateRecord(f, f.recordId);
      const hash = await f.gate.recordHash(f.recordId);

      // The honest exporter can never send these (a record does not return to VALID on L2);
      // they are crafted as coming from the exporter to show the mirror's own rule.
      for (const nonce of [1, 2, 3, 1000]) {
        await relayAsExporter(f, encodeStatusMessage(f.mirror, f.recordId, RecordStatus.VALID, nonce));
        expect(await f.mirror.statusOf(f.recordId)).to.equal(RecordStatus.REVOKED);
        await relayAsExporter(f, encodeRecordMessage(f.mirror, { ...rec, status: RecordStatus.VALID }, hash, nonce + 5000));
        expect(await f.mirror.statusOf(f.recordId)).to.equal(RecordStatus.REVOKED);
        expect(await f.mirror.isValid(f.recordId)).to.equal(false);
      }
      expect(await f.mirror.lastNonce(f.recordId)).to.equal(6000);
    });

    it("REVOKED is applied even when it arrives with an old nonce", async function () {
      const f = await loadFixture(deployExport);
      const recordId = await passClaim(f);
      const rec = await gateRecord(f, recordId);
      const hash = await f.gate.recordHash(recordId);
      await relayAsExporter(f, encodeRecordMessage(f.mirror, rec, hash, 7));
      expect(await f.mirror.isValid(recordId)).to.equal(true);

      await expect(relayAsExporter(f, encodeStatusMessage(f.mirror, recordId, RecordStatus.REVOKED, 3)))
        .to.emit(f.mirror, "StatusMirrored").withArgs(recordId, RecordStatus.VALID, RecordStatus.REVOKED, 3);
      expect(await f.mirror.statusOf(recordId)).to.equal(RecordStatus.REVOKED);
      expect(await f.mirror.lastNonce(recordId)).to.equal(7);
    });

    it("a stale VALID does not override a newer status that arrived first", async function () {
      const f = await loadFixture(deployExport);
      const recordId = await passClaim(f);
      // nonce 2 (VALID) first, then nonce 1 (VALID): no change, no event besides the stale notice.
      await relayAsExporter(f, encodeStatusMessage(f.mirror, recordId, RecordStatus.VALID, 2));
      await expect(relayAsExporter(f, encodeStatusMessage(f.mirror, recordId, RecordStatus.VALID, 1)))
        .to.emit(f.mirror, "StaleStatusIgnored").withArgs(recordId, 1, 2);
      expect(await f.mirror.lastNonce(recordId)).to.equal(2);
    });
  });

  describe("one-claim and subjects on L1", function () {
    it("claimedBy mirrors the L2 One-Claim ledger and survives revocation", async function () {
      const f = await loadFixture(deployExport);
      const recordId = await passClaim(f);
      const rec = await gateRecord(f, recordId);
      expect(await f.mirror.claimedBy(rec.uniquenessKey)).to.equal(ZERO32); // not exported yet

      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
      await f.relay(0);
      expect(await f.ledger.claimedBy(rec.uniquenessKey)).to.equal(recordId);
      expect(await f.mirror.claimedBy(rec.uniquenessKey)).to.equal(recordId);

      await revoke(f, recordId);
      await f.exporter.exportStatus(recordId, f.MIN_STATUS_GAS);
      await f.relay(1);
      // A revoked fact stays claimed on L2, and so on L1.
      expect(await f.ledger.claimedBy(rec.uniquenessKey)).to.equal(recordId);
      expect(await f.mirror.claimedBy(rec.uniquenessKey)).to.equal(recordId);
    });

    it("the mirror refuses a second record for a uniqueness key that is already held", async function () {
      const f = await loadFixture(deployExport);
      const recordId = await passClaim(f);
      const rec = await gateRecord(f, recordId);
      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
      await f.relay(0);

      // The L2 ledger makes this impossible; crafted to show the L1 invariant holds on its own.
      const twin = { ...rec, recordId: id("another record"), subject: id("another subject") };
      const twinHash = offchainRecordHash(f.chainId, await f.gate.getAddress(), twin);
      await expect(relayAsExporter(f, encodeRecordMessage(f.mirror, twin, twinHash, 1)))
        .to.be.revertedWithCustomError(f.mirror, "UniquenessKeyConflict")
        .withArgs(rec.uniquenessKey, recordId, twin.recordId);
      expect(await f.mirror.isKnown(twin.recordId)).to.equal(false);
      expect(await f.mirror.claimedBy(rec.uniquenessKey)).to.equal(recordId);
    });

    /// A subject is verified, revoked and verified again on L2 (a new fact): two records.
    async function reverified() {
      const f = await deployExport();
      const first = await passClaim(f);
      await revoke(f, first);
      await time.increase(10);
      const second = await passClaim(f, { factHash: id("fact.2"), povHash: id("evidence.2") });
      await f.exporter.exportRecord(first, f.MIN_RECORD_GAS); // 0
      await f.exporter.exportRecord(second, f.MIN_RECORD_GAS); // 1
      const subject = (await f.gate.getRecord(first)).subject;
      return { ...f, first, second, subject };
    }

    for (const order of [[0, 1], [1, 0]]) {
      it(`recordOf points at the record verified last, relay order ${order.join(",")}`, async function () {
        const f = await loadFixture(reverified);
        expect(await f.gate.recordOf(APP_A, f.subject)).to.equal(f.second);
        for (const index of order) await f.relay(index);

        expect(await f.mirror.recordOf(APP_A, f.subject)).to.equal(f.second);
        expect(await f.mirror.isValid(f.second)).to.equal(true);
        expect(await f.mirror.statusOf(f.first)).to.equal(RecordStatus.REVOKED);
        await expectMirrorEqualsGate(f, f.first);
        await expectMirrorEqualsGate(f, f.second);
      });
    }

    it("two records of one subject with the same verifiedAt: the VALID one is the subject's record", async function () {
      const f = await loadFixture(deployExport);
      const gateAddr = await f.gate.getAddress();
      const base = await gateRecord(f, await passClaim(f));
      const make = (n, subject) => {
        const rec = { ...base, recordId: id(`rec ${n}`), subject, uniquenessKey: id(`key ${n}`), verifiedAt: 1_000_000n };
        return [rec, offchainRecordHash(f.chainId, gateAddr, rec)];
      };

      // Holder known REVOKED on L1 → the newcomer takes over.
      const s1 = id("tie.1");
      const [a, aHash] = make("a", s1);
      const [b, bHash] = make("b", s1);
      await relayAsExporter(f, encodeRecordMessage(f.mirror, { ...a, status: RecordStatus.REVOKED }, aHash, 1));
      await relayAsExporter(f, encodeRecordMessage(f.mirror, b, bHash, 1));
      expect(await f.mirror.recordOf(APP_A, s1)).to.equal(b.recordId);

      // One VALID and one REVOKED with the same verifiedAt → the VALID one, whichever came first.
      const s2 = id("tie.2");
      const [c, cHash] = make("c", s2);
      const [d, dHash] = make("d", s2);
      await relayAsExporter(f, encodeRecordMessage(f.mirror, c, cHash, 1));
      await relayAsExporter(f, encodeRecordMessage(f.mirror, { ...d, status: RecordStatus.REVOKED }, dHash, 1));
      expect(await f.mirror.recordOf(APP_A, s2)).to.equal(c.recordId);
    });
  });

  // The floors are measured with the real messenger's gas accounting: the first delivery gives
  // the messenger exactly `baseGas(message, minGasLimit)` — the least the portal can hand it
  // (MockCrossDomainMessenger.relayWithBaseGas) — and the messenger gives the target everything
  // but RELAY_RESERVED_GAS after checking SafeCall.hasMinGas. `lastRelayGasUsed` is what the
  // mirror's call consumed (the CALL and everything inside it), `lastRelayGasGiven` what it got.
  describe("gas", function () {
    /// First delivery of message `index` with exactly baseGas; returns what the target used.
    async function measure(f, index) {
      const m = await f.l2Messenger.sentMessage(index);
      await expect(f.l1Messenger.relayWithBaseGas(index, { gasLimit: RELAY_GAS }))
        .to.emit(f.l1Messenger, "RelayedMessage").withArgs(index);
      // With baseGas the target is given at least the minGasLimit of the message.
      expect(await f.l1Messenger.lastRelayGasGiven()).to.be.greaterThanOrEqual(m.minGasLimit);
      return f.l1Messenger.lastRelayGasUsed();
    }

    it("receiveRecord (worst case: first record of a subject): not dearer than measured; floor ≥ 1.5 × its Amsterdam cost", async function () {
      const f = await loadFixture(deployExport);
      const recordId = await passClaim(f);
      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
      const used = await measure(f, 0);
      console.log(
        `        receiveRecord, first receipt: ${used} gas locally (baseline ${LOCAL_BASELINE.record}); Amsterdam ${AMSTERDAM.record}, floor ${f.MIN_RECORD_GAS} = ${marginOf(AMSTERDAM.record, f.MIN_RECORD_GAS)} ×`
      );
      await expectMirrorEqualsGate(f, recordId);

      expect(used).to.be.greaterThan(200_000n); // sanity: the measurement saw the storage writes
      expectNotDearer(used, LOCAL_BASELINE.record, "receiveRecord");
      expectAmsterdamMargin(AMSTERDAM.record, f.MIN_RECORD_GAS, "record");
      expect(f.MIN_RECORD_GAS).to.equal(2_200_000n);
    });

    it("receiveRecord for a subject that already has a mirrored record is not more expensive", async function () {
      const f = await loadFixture(deployExport);
      const first = await passClaim(f);
      await revoke(f, first);
      await time.increase(10);
      const second = await passClaim(f, { factHash: id("fact.2") });
      await f.exporter.exportRecord(first, f.MIN_RECORD_GAS);
      await f.exporter.exportRecord(second, f.MIN_RECORD_GAS);
      const fresh = await measure(f, 0);
      const replacing = await measure(f, 1);
      console.log(`        receiveRecord, subject already mirrored (later verifiedAt): ${replacing} gas`);
      expect(replacing).to.be.lessThanOrEqual(fresh);

      // A record that joins another one with the same verifiedAt (crafted: same L2 block).
      const gateAddr = await f.gate.getAddress();
      const base = await gateRecord(f, second);
      const twin = { ...base, recordId: id("twin"), uniquenessKey: id("twin key") };
      await relayAsExporter(f, encodeRecordMessage(f.mirror, twin, offchainRecordHash(f.chainId, gateAddr, twin), 1));
      const joining = await f.l1Messenger.lastRelayGasUsed();
      console.log(`        receiveRecord, subject already mirrored (same verifiedAt): ${joining} gas`);
      expect(joining).to.be.lessThanOrEqual(fresh);
    });

    it("receiveStatus (worst case: before the record): not dearer than measured; floor ≥ 1.5 × its Amsterdam bound", async function () {
      const f = await loadFixture(deployExport);
      const recordId = await passClaim(f);
      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
      await revoke(f, recordId);
      await f.exporter.exportStatus(recordId, f.MIN_STATUS_GAS);

      // A status message that arrives first writes a fresh slot.
      const first = await measure(f, 1);
      // A revocation of a mirrored record that shares its verifiedAt with another record of the
      // subject updates the subject's bookkeeping too (crafted: two VALID records, one L2 block).
      const gateAddr = await f.gate.getAddress();
      const base = await gateRecord(f, recordId);
      const make = (n) => {
        const rec = { ...base, recordId: id(`g ${n}`), subject: id("gas.subject"), uniquenessKey: id(`g key ${n}`), status: RecordStatus.VALID };
        return [rec, offchainRecordHash(f.chainId, gateAddr, rec)];
      };
      const [a, aHash] = make("a");
      const [b, bHash] = make("b");
      await relayAsExporter(f, encodeRecordMessage(f.mirror, a, aHash, 1));
      await relayAsExporter(f, encodeRecordMessage(f.mirror, b, bHash, 1));
      await relayAsExporter(f, encodeStatusMessage(f.mirror, a.recordId, RecordStatus.REVOKED, 2));
      const grouped = await f.l1Messenger.lastRelayGasUsed();
      expect(await f.mirror.recordOf(APP_A, id("gas.subject"))).to.equal(b.recordId);
      // … and the plain case: revocation of the only record of a subject.
      await f.relay(0);
      const [c, cHash] = (() => {
        const rec = { ...base, recordId: id("g c"), subject: id("gas.subject.2"), uniquenessKey: id("g key c"), status: RecordStatus.VALID };
        return [rec, offchainRecordHash(f.chainId, gateAddr, rec)];
      })();
      await relayAsExporter(f, encodeRecordMessage(f.mirror, c, cHash, 1));
      await relayAsExporter(f, encodeStatusMessage(f.mirror, c.recordId, RecordStatus.REVOKED, 2));
      const single = await f.l1Messenger.lastRelayGasUsed();

      const worst = [first, grouped, single].reduce((x, y) => (x > y ? x : y));
      console.log(
        `        receiveStatus: before the record ${first}, revocation in a same-block group ${grouped}, ` +
          `revocation of a single record ${single} gas locally; Amsterdam bound ${amsterdamStatusFirst}, ` +
          `floor ${f.MIN_STATUS_GAS} = ${marginOf(amsterdamStatusFirst, f.MIN_STATUS_GAS)} ×`
      );
      // The status-first case is the dearest; the others write no fresh slot.
      expect(first).to.equal(worst);
      expectNotDearer(worst, LOCAL_BASELINE.status, "receiveStatus");
      expectAmsterdamMargin(AMSTERDAM.statusFirst, f.MIN_STATUS_GAS, "status (before its record, measured)");
      expect(AMSTERDAM.statusFirst).to.be.lessThanOrEqual(amsterdamStatusFirst); // the bound held
      expectAmsterdamMargin(amsterdamStatusFirst, f.MIN_STATUS_GAS, "status (bound)");
      expectAmsterdamMargin(AMSTERDAM.statusRevocation, f.MIN_STATUS_GAS, "status (revocation, measured)");
      expect(f.MIN_STATUS_GAS).to.equal(250_000n);
    });

    it("receiveAttestors grows linearly with the list; the per-call floor is ≥ 1.5 × its Amsterdam cost for 1 to 16 attestors", async function () {
      const f = await loadFixture(deployExport);
      const two = await passClaim(f);
      const eight = (await passClaimWithAttestors(f, 8, { subject: id("subject.8"), factHash: id("fact.8") })).recordId;
      const sixteen = await passClaimWithAttestors(f, 16, { subject: id("subject.16"), factHash: id("fact.16") });
      const used = [];
      let index = 0;
      for (const [n, recordId] of [[2, two], [8, eight], [16, sixteen.recordId]]) {
        const floor = await f.exporter.minAttestorsGasLimit(recordId);
        expect(floor).to.equal(f.ATTESTORS_BASE_GAS + BigInt(n) * f.ATTESTOR_GAS);
        await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
        await f.exporter.exportAttestors(recordId, floor); // exactly the floor of the record
        await f.relay(index++);
        const u = await measure(f, index++);
        used.push(u);
        expectNotDearer(u, LOCAL_BASELINE.attestorsBase + BigInt(n) * LOCAL_BASELINE.perAttestor, `receiveAttestors × ${n}`);
      }
      console.log(`        receiveAttestors, 2 / 8 / 16 attestors: ${used.join(" / ")} gas locally`);
      expect(used[0]).to.be.lessThan(used[1]);
      expect(used[1]).to.be.lessThan(used[2]);
      expect(used[2]).to.be.greaterThan(700_000n); // sanity: 33 fresh storage slots were written
      expect([...(await f.mirror.getRecordAttestors(sixteen.recordId))[0]]).to.deep.equal(sixteen.attestors);

      // The formula against the Amsterdam line, for every length the gate allows.
      const rows = [];
      for (let n = 1; n <= 16; n++) {
        const floor = f.ATTESTORS_BASE_GAS + BigInt(n) * f.ATTESTOR_GAS;
        expectAmsterdamMargin(amsterdamAttestors(n), floor, `attestors × ${n}`);
        if ([1, 2, 8, 16].includes(n)) rows.push(`${n}: ${floor} = ${marginOf(amsterdamAttestors(n), floor)} ×`);
      }
      console.log(`        attestor floors against Amsterdam — ${rows.join("; ")}`);
      expect(amsterdamAttestors(16)).to.equal(AMSTERDAM.attestors16);
      // The flat constant is the floor of the longest list, and within the ceiling.
      expect(f.MIN_ATTESTORS_GAS).to.equal(f.ATTESTORS_BASE_GAS + 16n * f.ATTESTOR_GAS);
      expect(f.MIN_ATTESTORS_GAS).to.equal(5_560_000n);
      expect(await f.exporter.minAttestorsGasLimit(sixteen.recordId)).to.equal(f.MIN_ATTESTORS_GAS);
      expect(f.MIN_ATTESTORS_GAS).to.be.lessThan(f.MAX_GAS);
    });

    it("the attestor floor of a call: below it reverts, at it passes (1 below / at, for 2 and 16 attestors; unknown record = base)", async function () {
      const f = await loadFixture(deployExport);
      expect(await f.exporter.minAttestorsGasLimit(id("record.unknown"))).to.equal(f.ATTESTORS_BASE_GAS);
      const two = await passClaim(f);
      const { recordId: sixteen } = await passClaimWithAttestors(f, 16, { subject: id("subject.16e"), factHash: id("fact.16e") });
      for (const recordId of [two, sixteen]) {
        await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
        const floor = await f.exporter.minAttestorsGasLimit(recordId);
        await expect(f.exporter.exportAttestors(recordId, floor - 1n))
          .to.be.revertedWithCustomError(f.exporter, "GasLimitTooLow").withArgs(floor - 1n, floor);
        await expect(f.exporter.exportAttestors(recordId, floor)).to.emit(f.exporter, "AttestorsExported");
      }
      // The two-attestor record's floor does not open the sixteen-attestor record's path.
      const floor2 = await f.exporter.minAttestorsGasLimit(two);
      await expect(f.exporter.exportAttestors(sixteen, floor2))
        .to.be.revertedWithCustomError(f.exporter, "GasLimitTooLow").withArgs(floor2, f.MIN_ATTESTORS_GAS);
    });

    it("the gas the portal must supply for each kind of message (baseGas at the floor, and at the ceiling) fits one L1 transaction", async function () {
      const f = await loadFixture(deployExport);
      const { recordId } = await passClaimWithAttestors(f, 16);
      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
      await f.exporter.exportStatus(recordId, f.MIN_STATUS_GAS);
      await f.exporter.exportAttestors(recordId, f.MIN_ATTESTORS_GAS);
      const base = [];
      for (const index of [0, 1, 2]) {
        const m = await f.l2Messenger.sentMessage(index);
        // Same formula as CrossDomainMessenger.baseGas.
        const expected = 200_000n + BigInt(ethers.getBytes(m.message).length) * 16n + (m.minGasLimit * 64n) / 63n + 40_000n + 40_000n + 5_000n;
        expect(await f.l1Messenger.baseGas(m.message, m.minGasLimit)).to.equal(expected);
        base.push(expected);
      }
      console.log(`        baseGas at the floors — record / status / attestors ×16: ${base.join(" / ")}`);
      // At the exporter's ceiling: the portal forwards baseGas with SafeCall.callWithMinGas (×64/63
      // plus its own overhead, well under 300,000): below EIP-7825's per-transaction cap of 2^24.
      const mAtt = await f.l2Messenger.sentMessage(2);
      const atCeiling = await f.l1Messenger.baseGas(mAtt.message, f.MAX_GAS);
      expect((atCeiling * 64n) / 63n + 300_000n).to.be.lessThan(16_777_216n);
      expect(f.MAX_GAS).to.equal(10_000_000n);
    });

    it("a relay that gives the mirror exactly the floor succeeds", async function () {
      const f = await loadFixture(deployExport);
      const { recordId } = await passClaimWithAttestors(f, 16);
      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
      await revoke(f, recordId);
      await f.exporter.exportStatus(recordId, f.MIN_STATUS_GAS);
      await f.exporter.exportAttestors(recordId, f.MIN_ATTESTORS_GAS);

      await expect(f.l1Messenger.relayWithExactGas(0, { gasLimit: RELAY_GAS })).to.emit(f.l1Messenger, "RelayedMessage").withArgs(0);
      await expect(f.l1Messenger.relayWithExactGas(1, { gasLimit: RELAY_GAS })).to.emit(f.l1Messenger, "RelayedMessage").withArgs(1);
      await expect(f.l1Messenger.relayWithExactGas(2, { gasLimit: RELAY_GAS })).to.emit(f.l1Messenger, "RelayedMessage").withArgs(2);
      await expectMirrorEqualsGate(f, recordId);
      expect(await f.mirror.attestorsKnown(recordId)).to.equal(true);
    });
  });

  describe("attestors on L1", function () {
    /// Record exported (message 0) and its attestor list exported (message 1); nothing relayed.
    async function exported() {
      const f = await deployExport();
      const recordId = await passClaim(f);
      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
      await f.exporter.connect(f.stranger).exportAttestors(recordId, f.MIN_ATTESTORS_GAS);
      const attestors = [f.inspector.address, f.carrier.address];
      const roles = [ROLE_INSPECTOR, ROLE_CARRIER];
      return { ...f, recordId, attestors, roles, attestorsHash: attestorsHashOf(attestors, roles) };
    }
    async function mirrored() {
      const f = await exported();
      await f.relay(0);
      return f;
    }

    it("anyone can export the list; the message carries exactly what the gate holds", async function () {
      const f = await loadFixture(deployExport);
      const recordId = await passClaim(f);
      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
      const [attestors, roles] = await f.gate.getRecordAttestors(recordId);

      await expect(f.exporter.connect(f.stranger).exportAttestors(recordId, f.MIN_ATTESTORS_GAS))
        .to.emit(f.exporter, "AttestorsExported")
        .withArgs(recordId, (await f.gate.getRecord(recordId)).attestorsHash, 2, f.stranger.address);

      expect(await f.l2Messenger.sentCount()).to.equal(2);
      const msg = await f.l2Messenger.sentMessage(1);
      expect(msg.sender).to.equal(await f.exporter.getAddress());
      expect(msg.target).to.equal(await f.mirror.getAddress());
      expect(msg.minGasLimit).to.equal(f.MIN_ATTESTORS_GAS);
      expect(msg.message).to.equal(encodeAttestorsMessage(f.mirror, recordId, [...attestors], [...roles]));
      expect([...attestors]).to.deep.equal([f.inspector.address, f.carrier.address]);
      expect([...roles]).to.deep.equal([ROLE_INSPECTOR, ROLE_CARRIER]);

      // not a status message: the per-record nonce and the exported status do not move
      expect(await f.exporter.exportCount(recordId)).to.equal(1);
      expect(await f.exporter.lastExportedStatus(recordId)).to.equal(RecordStatus.VALID);
    });

    it("the exporter refuses: unknown or never-exported records, gas outside the bounds", async function () {
      const f = await loadFixture(deployExport);
      const recordId = await passClaim(f);
      await expect(f.exporter.exportAttestors(id("record.unknown"), f.MIN_ATTESTORS_GAS))
        .to.be.revertedWithCustomError(f.exporter, "RecordNotExported");
      await expect(f.exporter.exportAttestors(recordId, f.MIN_ATTESTORS_GAS))
        .to.be.revertedWithCustomError(f.exporter, "RecordNotExported").withArgs(recordId);
      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);

      // The floor of this record (two attestors): base + 2 × per attestor.
      const floor = await f.exporter.minAttestorsGasLimit(recordId);
      expect(floor).to.equal(f.ATTESTORS_BASE_GAS + 2n * f.ATTESTOR_GAS);
      await expect(f.exporter.exportAttestors(recordId, floor - 1n))
        .to.be.revertedWithCustomError(f.exporter, "GasLimitTooLow")
        .withArgs(floor - 1n, floor);
      // the status floor is not enough for an attestor list
      await expect(f.exporter.exportAttestors(recordId, f.MIN_STATUS_GAS))
        .to.be.revertedWithCustomError(f.exporter, "GasLimitTooLow").withArgs(f.MIN_STATUS_GAS, floor);
      await expect(f.exporter.exportAttestors(recordId, f.MAX_GAS + 1n))
        .to.be.revertedWithCustomError(f.exporter, "GasLimitTooHigh").withArgs(f.MAX_GAS + 1n, f.MAX_GAS);
      expect(await f.l2Messenger.sentCount()).to.equal(1);
      await f.exporter.exportAttestors(recordId, f.MAX_GAS);
      expect(await f.l2Messenger.sentCount()).to.equal(2);
    });

    it("after the record and the list are relayed the mirror returns the gate's attestors and roles", async function () {
      const f = await loadFixture(mirrored);
      expect(await f.mirror.attestorsKnown(f.recordId)).to.equal(false);
      const empty = await f.mirror.getRecordAttestors(f.recordId);
      expect([empty[0].length, empty[1].length]).to.deep.equal([0, 0]);
      // the commitment is there before the list is
      expect(await f.mirror.attestorsHashOf(f.recordId)).to.equal(f.attestorsHash);

      const tx = f.relay(1);
      await expect(tx).to.emit(f.mirror, "AttestorsMirrored").withArgs(f.recordId, f.attestorsHash, 2);
      await expect(tx).to.emit(f.l1Messenger, "RelayedMessage").withArgs(1);

      expect(await f.mirror.attestorsKnown(f.recordId)).to.equal(true);
      const [attestors, roles] = await f.mirror.getRecordAttestors(f.recordId);
      const [gateAttestors, gateRoles] = await f.gate.getRecordAttestors(f.recordId);
      expect([...attestors]).to.deep.equal([...gateAttestors]);
      expect([...roles]).to.deep.equal([...gateRoles]);
      expect([...attestors]).to.deep.equal(f.attestors);
      expect([...roles]).to.deep.equal(f.roles);
      // an L1 integrator can check the list against the record with nothing but the mirror
      expect(attestorsHashOf([...attestors], [...roles])).to.equal(await f.mirror.attestorsHashOf(f.recordId));
      expect((await f.mirror.getRecord(f.recordId)).attestorsHash).to.equal(f.attestorsHash);
      // the record itself is untouched
      await expectMirrorEqualsGate(f, f.recordId);
      expect(await f.mirror.lastNonce(f.recordId)).to.equal(1);
    });

    it("a list that arrives before its record is refused, and can be replayed once the record is there", async function () {
      const f = await loadFixture(exported);
      // the real messenger marks it failed (replayable) …
      await expect(f.relay(1)).to.emit(f.l1Messenger, "FailedRelayedMessage").withArgs(1);
      expect(await f.mirror.attestorsKnown(f.recordId)).to.equal(false);
      // … for this reason:
      await expect(f.l1Messenger.relayStrict(1, { gasLimit: RELAY_GAS }))
        .to.be.revertedWithCustomError(f.mirror, "RecordNotMirrored").withArgs(f.recordId);
      // a status that overtook the record does not count as "mirrored" either
      await relayAsExporter(f, encodeStatusMessage(f.mirror, f.recordId, RecordStatus.VALID, 5));
      await expect(f.l1Messenger.relayStrict(1, { gasLimit: RELAY_GAS }))
        .to.be.revertedWithCustomError(f.mirror, "RecordNotMirrored");

      await f.relay(0);
      await expect(f.relay(1)).to.emit(f.mirror, "AttestorsMirrored").withArgs(f.recordId, f.attestorsHash, 2);
      expect([...(await f.mirror.getRecordAttestors(f.recordId))[0]]).to.deep.equal(f.attestors);
    });

    it("authentication is the same as for records: the L1 messenger, relaying a message of the exporter", async function () {
      const f = await loadFixture(mirrored);
      const message = encodeAttestorsMessage(f.mirror, f.recordId, f.attestors, f.roles);
      const mirrorAddr = await f.mirror.getAddress();
      // direct calls
      for (const who of [f.stranger, f.deployer, f.admin, f.ownerA, f.inspector]) {
        await expect(f.mirror.connect(who).receiveAttestors(f.recordId, f.attestors, f.roles))
          .to.be.revertedWithCustomError(f.mirror, "NotMessenger").withArgs(who.address);
      }
      // another messenger, although it relays the exporter's genuine message
      const rogueMessenger = await (await ethers.getContractFactory("MockCrossDomainMessenger")).deploy();
      await expect(rogueMessenger.relayCrafted(await f.exporter.getAddress(), mirrorAddr, message))
        .to.be.revertedWithCustomError(f.mirror, "NotMessenger").withArgs(await rogueMessenger.getAddress());
      // the right messenger relaying a message of somebody else on L2 (even the gate itself)
      for (const sender of [f.stranger.address, await f.gate.getAddress(), f.admin.address]) {
        await expect(f.l1Messenger.relayCrafted(sender, mirrorAddr, message))
          .to.be.revertedWithCustomError(f.mirror, "NotExporter").withArgs(sender);
      }
      expect(await f.mirror.attestorsKnown(f.recordId)).to.equal(false);
      // the genuine path works
      await relayAsExporter(f, message);
      expect(await f.mirror.attestorsKnown(f.recordId)).to.equal(true);
    });

    it("a list that does not hash to the record's attestorsHash is refused", async function () {
      const f = await loadFixture(mirrored);
      const [a0, a1] = f.attestors;
      const [r0, r1] = f.roles;
      const wrong = [
        [[a1, a0], [r1, r0]],                 // right pairs, wrong order
        [[a0, a1], [r1, r0]],                 // right sets, wrong pairing
        [[a0, f.stranger.address], [r0, r1]], // another attestor
        [[a0, a1], [r0, id("OTHER_ROLE")]],   // another role
        [[a0], [r0]],                         // one missing
        [[a0, a1, f.both.address], [r0, r1, r0]], // one added
      ];
      for (const [attestors, roles] of wrong) {
        await expect(relayAsExporter(f, encodeAttestorsMessage(f.mirror, f.recordId, attestors, roles)))
          .to.be.revertedWithCustomError(f.mirror, "AttestorsHashMismatch")
          .withArgs(f.recordId, attestorsHashOf(attestors, roles), f.attestorsHash);
      }
      expect(await f.mirror.attestorsKnown(f.recordId)).to.equal(false);
      // the genuine list of ANOTHER record does not fit this one
      const other = await passClaim(f, { subject: id("subject.2"), factHash: id("fact.2") });
      await f.exporter.exportRecord(other, f.MIN_RECORD_GAS); // message 2
      await f.relay(2);
      const [oa, or] = await f.gate.getRecordAttestors(other);
      // (same attestors and roles as the first record: the lists are equal, so it does fit — the
      // hash is over the list, not the record)
      expect(attestorsHashOf([...oa], [...or])).to.equal(f.attestorsHash);
      const many = await passClaimWithAttestors(f, 3, { subject: id("subject.3"), factHash: id("fact.3") });
      await expect(relayAsExporter(f, encodeAttestorsMessage(f.mirror, f.recordId, many.attestors, many.roles)))
        .to.be.revertedWithCustomError(f.mirror, "AttestorsHashMismatch");
    });

    it("malformed lists are refused before anything is hashed: empty, uneven, longer than 16", async function () {
      const f = await loadFixture(mirrored);
      const [a0, a1] = f.attestors;
      const [r0, r1] = f.roles;
      await expect(relayAsExporter(f, encodeAttestorsMessage(f.mirror, f.recordId, [], [])))
        .to.be.revertedWithCustomError(f.mirror, "InvalidAttestorList").withArgs(0, 0);
      await expect(relayAsExporter(f, encodeAttestorsMessage(f.mirror, f.recordId, [a0, a1], [r0])))
        .to.be.revertedWithCustomError(f.mirror, "InvalidAttestorList").withArgs(2, 1);
      await expect(relayAsExporter(f, encodeAttestorsMessage(f.mirror, f.recordId, [a0], [r0, r1])))
        .to.be.revertedWithCustomError(f.mirror, "InvalidAttestorList").withArgs(1, 2);
      await expect(relayAsExporter(f, encodeAttestorsMessage(f.mirror, f.recordId, Array(17).fill(a0), Array(17).fill(r0))))
        .to.be.revertedWithCustomError(f.mirror, "InvalidAttestorList").withArgs(17, 17);
      expect(await f.mirror.attestorsKnown(f.recordId)).to.equal(false);
    });

    it("the list is stored once: repeated exports and relays change nothing", async function () {
      const f = await loadFixture(mirrored);
      await f.relay(1);
      await expect(f.l1Messenger.relayMessage(1, { gasLimit: RELAY_GAS }))
        .to.be.revertedWith("CrossDomainMessenger: message cannot be replayed");
      // delivered again anyway, and exported again by somebody else
      const again = f.l1Messenger.forceRelay(1, { gasLimit: RELAY_GAS });
      await expect(again).to.not.emit(f.mirror, "AttestorsMirrored");
      await f.exporter.connect(f.outsider).exportAttestors(f.recordId, f.MIN_ATTESTORS_GAS); // message 2
      const relayed = f.relay(2);
      await expect(relayed).to.emit(f.l1Messenger, "RelayedMessage").withArgs(2);
      await expect(relayed).to.not.emit(f.mirror, "AttestorsMirrored");
      const [attestors, roles] = await f.mirror.getRecordAttestors(f.recordId);
      expect([...attestors]).to.deep.equal(f.attestors);
      expect([...roles]).to.deep.equal(f.roles);
    });

    it("a revoked record keeps its attestors, and they can still be exported", async function () {
      const f = await loadFixture(deployExport);
      const recordId = await passClaim(f);
      await revoke(f, recordId);
      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
      await f.exporter.exportAttestors(recordId, f.MIN_ATTESTORS_GAS);
      await f.relay(0);
      await f.relay(1);
      expect(await f.mirror.statusOf(recordId)).to.equal(RecordStatus.REVOKED);
      expect([...(await f.mirror.getRecordAttestors(recordId))[0]]).to.deep.equal([f.inspector.address, f.carrier.address]);
    });

    it("a record with the maximum of 16 attestors travels whole", async function () {
      const f = await loadFixture(deployExport);
      const { recordId, attestors, roles } = await passClaimWithAttestors(f, 16);
      await f.exporter.exportRecord(recordId, f.MIN_RECORD_GAS);
      await f.exporter.exportAttestors(recordId, f.MIN_ATTESTORS_GAS);
      await f.relay(0);
      await expect(f.relay(1)).to.emit(f.mirror, "AttestorsMirrored").withArgs(recordId, attestorsHashOf(attestors, roles), 16);
      const got = await f.mirror.getRecordAttestors(recordId);
      expect([...got[0]]).to.deep.equal(attestors);
      expect([...got[1]]).to.deep.equal(roles);
    });

    it("unknown records have no attestors", async function () {
      const f = await loadFixture(mirrored);
      const unknown = id("record.unknown");
      expect(await f.mirror.attestorsKnown(unknown)).to.equal(false);
      expect(await f.mirror.attestorsHashOf(unknown)).to.equal(ZERO32);
      expect((await f.mirror.getRecordAttestors(unknown))[0].length).to.equal(0);
      await expect(relayAsExporter(f, encodeAttestorsMessage(f.mirror, unknown, f.attestors, f.roles)))
        .to.be.revertedWithCustomError(f.mirror, "RecordNotMirrored").withArgs(unknown);
    });
  });
});
