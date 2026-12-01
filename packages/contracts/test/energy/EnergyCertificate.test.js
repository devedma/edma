const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const {
  id, Family, deployFixture, mintWindow, issueCarbon, serialKey, bindOk,
  DEVICE_1, REG_VERRA, REG_IREC, PROG_REC, PROG_VCU,
} = require("./_fixture");

const RECORD = id("record.1");
const RETIRE_REF = id("retirement.statement.1");

const cle = (overrides = {}) => ({
  family: Family.CLE,
  quantity: 100,
  programmeType: PROG_REC,
  registryId: ethers.ZeroHash,
  serial: "",
  recordId: ethers.ZeroHash,
  sourceConsumptionId: 1,
  ...overrides,
});
const gro = (overrides = {}) => ({
  family: Family.GRO,
  quantity: 250,
  programmeType: PROG_VCU,
  registryId: REG_VERRA,
  serial: "VCS-1",
  recordId: RECORD,
  sourceConsumptionId: 0,
  ...overrides,
});

// The certificate contract on its own, with an ordinary account standing in for the application.
async function deployCertificateAlone() {
  const [admin, application, alice, bob, carol, stranger] = await ethers.getSigners();
  const certificate = await (await ethers.getContractFactory("EnergyCertificate")).deploy(admin.address);
  await certificate.connect(admin).setApplication(application.address);
  return { certificate, admin, application, alice, bob, carol, stranger };
}

// The wired stream with three certificates: CLE #1 and #2 (producer), GRO #3 (beneficiary).
async function withCertificates() {
  const f = await deployFixture();
  await mintWindow(f, DEVICE_1, 2000); // 200 units
  await f.app.connect(f.producer).mintCLE(2, PROG_REC);
  await bindOk(f, 1, REG_IREC, "IREC-0001");
  await bindOk(f, 2, REG_IREC, "IREC-0002");
  const { p } = await issueCarbon(f);
  f.groParams = p;
  return f;
}

describe("EnergyCertificate", function () {
  describe("deployment and wiring", function () {
    it("has the agreed name and symbol and supports ERC-721", async function () {
      const { certificate } = await loadFixture(deployCertificateAlone);
      expect(await certificate.name()).to.equal("EDMA Energy Certificate");
      expect(await certificate.symbol()).to.equal("EDMA-CERT");
      expect(await certificate.supportsInterface("0x80ac58cd")).to.equal(true); // ERC-721
      expect(await certificate.supportsInterface("0x5b5e139f")).to.equal(true); // metadata
      expect(await certificate.MAX_SERIAL_LENGTH()).to.equal(128n);
      expect(await certificate.certificateCount()).to.equal(0n);
    });

    it("rejects a zero admin", async function () {
      const F = await ethers.getContractFactory("EnergyCertificate");
      await expect(F.deploy(ethers.ZeroAddress)).to.be.revertedWithCustomError(F, "ZeroAddress");
    });

    it("the application is set once, by the admin only, and never to zero", async function () {
      const [admin, application, stranger] = await ethers.getSigners();
      const certificate = await (await ethers.getContractFactory("EnergyCertificate")).deploy(admin.address);
      await expect(certificate.connect(stranger).setApplication(application.address))
        .to.be.revertedWithCustomError(certificate, "NotAdmin")
        .withArgs(stranger.address);
      await expect(certificate.connect(admin).setApplication(ethers.ZeroAddress)).to.be.revertedWithCustomError(
        certificate,
        "ZeroAddress"
      );
      await expect(certificate.connect(admin).setApplication(application.address))
        .to.emit(certificate, "ApplicationSet")
        .withArgs(application.address);
      await expect(certificate.connect(admin).setApplication(stranger.address)).to.be.revertedWithCustomError(
        certificate,
        "ApplicationAlreadySet"
      );
    });

    it("has no burn and no public mint besides the application's", async function () {
      const { certificate } = await loadFixture(deployCertificateAlone);
      const names = certificate.interface.fragments.filter((x) => x.type === "function").map((x) => x.name);
      expect(names.filter((n) => /burn/i.test(n))).to.deep.equal([]);
      expect(names.filter((n) => /mint/i.test(n))).to.deep.equal(["mint"]);
    });
  });

  describe("mint", function () {
    it("only the application", async function () {
      const { certificate, admin, alice, stranger } = await loadFixture(deployCertificateAlone);
      for (const caller of [admin, alice, stranger]) {
        await expect(certificate.connect(caller).mint(caller.address, cle()))
          .to.be.revertedWithCustomError(certificate, "NotApplication")
          .withArgs(caller.address);
      }
    });

    it("mints a CLE without a registry reference", async function () {
      const { certificate, application, alice } = await loadFixture(deployCertificateAlone);
      const tx = await certificate.connect(application).mint(alice.address, cle());
      await expect(tx)
        .to.emit(certificate, "CertificateMinted")
        .withArgs(1n, alice.address, Family.CLE, 100n, PROG_REC, ethers.ZeroHash, "", ethers.ZeroHash, 1n);
      await expect(tx).to.emit(certificate, "Transfer").withArgs(ethers.ZeroAddress, alice.address, 1n);

      expect(await certificate.ownerOf(1)).to.equal(alice.address);
      const c = await certificate.getCertificate(1);
      expect(c.family).to.equal(BigInt(Family.CLE));
      expect(c.quantity).to.equal(100n);
      expect(c.programmeType).to.equal(PROG_REC);
      expect(c.registryId).to.equal(ethers.ZeroHash);
      expect(c.serial).to.equal("");
      expect(c.recordId).to.equal(ethers.ZeroHash);
      expect(c.sourceConsumptionId).to.equal(1n);
      expect(c.issuedTo).to.equal(alice.address);
      expect(c.mintedAt).to.equal(BigInt(await time.latest()));
      expect(c.retired).to.equal(false);
      expect(c.retirementRef).to.equal(ethers.ZeroHash);
      expect(c.retiredAt).to.equal(0n);
      expect(c.retiredBy).to.equal(ethers.ZeroAddress);

      expect(await certificate.certificateCount()).to.equal(1n);
      expect(await certificate.countOf(Family.CLE)).to.equal(1n);
      expect(await certificate.quantityOf(Family.CLE)).to.equal(100n);
      expect(await certificate.countOf(Family.GRO)).to.equal(0n);
    });

    it("mints a GRO with its registry serial and PoV record", async function () {
      const { certificate, application, bob } = await loadFixture(deployCertificateAlone);
      await expect(certificate.connect(application).mint(bob.address, gro()))
        .to.emit(certificate, "CertificateMinted")
        .withArgs(1n, bob.address, Family.GRO, 250n, PROG_VCU, REG_VERRA, "VCS-1", RECORD, 0n);
      const c = await certificate.getCertificate(1);
      expect(c.family).to.equal(BigInt(Family.GRO));
      expect(c.quantity).to.equal(250n);
      expect(c.registryId).to.equal(REG_VERRA);
      expect(c.serial).to.equal("VCS-1");
      expect(c.recordId).to.equal(RECORD);
      expect(c.sourceConsumptionId).to.equal(0n);
      expect(await certificate.serialUsed(REG_VERRA, "VCS-1")).to.equal(true);
      expect(await certificate.tokenOfSerial(REG_VERRA, "VCS-1")).to.equal(1n);
      expect(await certificate.serialKey(REG_VERRA, "VCS-1")).to.equal(serialKey(REG_VERRA, "VCS-1"));
      expect(await certificate.countOf(Family.GRO)).to.equal(1n);
      expect(await certificate.quantityOf(Family.GRO)).to.equal(250n);
    });

    it("rejects bad input", async function () {
      const { certificate, application, alice } = await loadFixture(deployCertificateAlone);
      const c = certificate.connect(application);
      await expect(c.mint(ethers.ZeroAddress, cle())).to.be.revertedWithCustomError(certificate, "ZeroAddress");
      await expect(c.mint(alice.address, cle({ quantity: 0 }))).to.be.revertedWithCustomError(certificate, "ZeroQuantity");
      await expect(c.mint(alice.address, cle({ family: Family.NONE }))).to.be.revertedWithCustomError(certificate, "InvalidFamily");
      // registry and serial: both or neither
      await expect(c.mint(alice.address, cle({ registryId: REG_IREC }))).to.be.revertedWithCustomError(
        certificate,
        "RegistryReferenceIncomplete"
      );
      await expect(c.mint(alice.address, cle({ serial: "S-1" }))).to.be.revertedWithCustomError(
        certificate,
        "RegistryReferenceIncomplete"
      );
      await expect(c.mint(alice.address, gro({ serial: "X".repeat(129) })))
        .to.be.revertedWithCustomError(certificate, "SerialTooLong")
        .withArgs(129, 128);
      // a CLE is minted without a registry reference: a serial comes only through bindSerial
      await expect(c.mint(alice.address, cle({ registryId: REG_IREC, serial: "S-1" }))).to.be.revertedWithCustomError(
        certificate,
        "RegistryReferenceNotAllowed"
      );
      // provenance: a CLE names a consumption and no record; a GRO names a record and no consumption
      await expect(c.mint(alice.address, cle({ sourceConsumptionId: 0 }))).to.be.revertedWithCustomError(certificate, "InvalidProvenance");
      await expect(c.mint(alice.address, cle({ recordId: RECORD }))).to.be.revertedWithCustomError(certificate, "InvalidProvenance");
      await expect(c.mint(alice.address, gro({ recordId: ethers.ZeroHash }))).to.be.revertedWithCustomError(certificate, "InvalidProvenance");
      await expect(c.mint(alice.address, gro({ sourceConsumptionId: 1 }))).to.be.revertedWithCustomError(certificate, "InvalidProvenance");
      // a GRO must carry a registry serial
      await expect(c.mint(alice.address, gro({ registryId: ethers.ZeroHash, serial: "" }))).to.be.revertedWithCustomError(
        certificate,
        "RegistryReferenceRequired"
      );
      // values that would not fit the packed storage
      await expect(c.mint(alice.address, gro({ quantity: 2n ** 128n }))).to.be.revertedWithCustomError(certificate, "ValueOutOfRange");
      await expect(c.mint(alice.address, cle({ sourceConsumptionId: 2n ** 64n }))).to.be.revertedWithCustomError(
        certificate,
        "ValueOutOfRange"
      );
      expect(await certificate.certificateCount()).to.equal(0n);
    });

    it("stores the largest values it accepts without truncation", async function () {
      const { certificate, application, alice } = await loadFixture(deployCertificateAlone);
      await certificate.connect(application).mint(alice.address, gro({ quantity: 2n ** 128n - 1n }));
      await certificate.connect(application).mint(alice.address, cle({ quantity: 7, sourceConsumptionId: 2n ** 64n - 1n }));
      expect((await certificate.getCertificate(1)).quantity).to.equal(2n ** 128n - 1n);
      expect((await certificate.getCertificate(2)).sourceConsumptionId).to.equal(2n ** 64n - 1n);
      expect((await certificate.getCertificate(2)).quantity).to.equal(7n);
    });

    it("accepts a serial of exactly the maximum length", async function () {
      const { certificate, application, alice } = await loadFixture(deployCertificateAlone);
      const serial = "X".repeat(128);
      await certificate.connect(application).mint(alice.address, gro({ registryId: REG_IREC, serial }));
      expect(await certificate.serialUsed(REG_IREC, serial)).to.equal(true);
      await certificate.connect(application).mint(alice.address, cle());
      await certificate.connect(application).bindSerial(2, REG_VERRA, serial, RECORD);
      expect(await certificate.tokenOfSerial(REG_VERRA, serial)).to.equal(2n);
    });

    it("a (registry, serial) pair is used once, across families; other registries are separate", async function () {
      const { certificate, application, alice, bob } = await loadFixture(deployCertificateAlone);
      const c = certificate.connect(application);
      await c.mint(alice.address, gro()); // #1: VERRA / VCS-1

      await expect(c.mint(bob.address, gro({ recordId: id("record.2") })))
        .to.be.revertedWithCustomError(certificate, "SerialAlreadyUsed")
        .withArgs(REG_VERRA, "VCS-1", 1n);
      await c.mint(bob.address, cle()); // #2
      await c.mint(bob.address, cle()); // #3
      // GRO serial → CLE: refused.
      await expect(c.bindSerial(2, REG_VERRA, "VCS-1", id("record.bind")))
        .to.be.revertedWithCustomError(certificate, "SerialAlreadyUsed")
        .withArgs(REG_VERRA, "VCS-1", 1n);

      // The same text in another registry, and another serial in the same registry, are free.
      expect(await certificate.serialUsed(REG_IREC, "VCS-1")).to.equal(false);
      await c.bindSerial(2, REG_IREC, "VCS-1", id("record.bind.2"));
      await c.bindSerial(3, REG_VERRA, "VCS-2", id("record.bind.3"));
      // CLE serial → GRO, and → another CLE: refused.
      await expect(c.mint(alice.address, gro({ serial: "VCS-2", recordId: id("record.4") })))
        .to.be.revertedWithCustomError(certificate, "SerialAlreadyUsed")
        .withArgs(REG_VERRA, "VCS-2", 3n);
      await c.mint(bob.address, cle()); // #4
      await expect(c.bindSerial(4, REG_VERRA, "VCS-2", id("record.bind.4")))
        .to.be.revertedWithCustomError(certificate, "SerialAlreadyUsed")
        .withArgs(REG_VERRA, "VCS-2", 3n);
      // Serials are compared byte for byte, and only canonical ones are ever stored: another
      // spelling of a taken serial is not "used", and it cannot be used either.
      expect(await certificate.serialUsed(REG_VERRA, "vcs-1")).to.equal(false);
      for (const serial of ["vcs-1", "VCS-1 ", " VCS-1", "VCS 1", "VCS_1", "VCS-1\n", "VCS/1", "VÇS-1"]) {
        expect(await certificate.isCanonicalSerial(serial)).to.equal(false);
        await expect(c.mint(alice.address, gro({ serial, recordId: id("record.5") }))).to.be.revertedWithCustomError(
          certificate,
          "SerialNotCanonical"
        );
        await expect(c.bindSerial(4, REG_VERRA, serial, id("record.bind.5"))).to.be.revertedWithCustomError(
          certificate,
          "SerialNotCanonical"
        );
      }
      expect(await certificate.isCanonicalSerial("VCS-1")).to.equal(true);
      expect(await certificate.certificateCount()).to.equal(4n);
      expect(await certificate.tokenOfSerial(REG_IREC, "VCS-1")).to.equal(2n);
    });

    it("minting does not call the recipient (a contract without a receiver hook can hold one)", async function () {
      const { certificate, application } = await loadFixture(deployCertificateAlone);
      // The certificate contract itself has no onERC721Received.
      const holder = await certificate.getAddress();
      await certificate.connect(application).mint(holder, cle());
      expect(await certificate.ownerOf(1)).to.equal(holder);
    });

    it("bindSerial: only the application, once per CLE, never for a GRO or a retired certificate", async function () {
      const { certificate, application, admin, alice, stranger } = await loadFixture(deployCertificateAlone);
      const c = certificate.connect(application);
      await c.mint(alice.address, cle()); // #1
      await c.mint(alice.address, gro()); // #2
      await c.mint(alice.address, cle()); // #3
      const BIND = id("record.bind");

      for (const caller of [admin, alice, stranger]) {
        await expect(certificate.connect(caller).bindSerial(1, REG_IREC, "S-1", BIND))
          .to.be.revertedWithCustomError(certificate, "NotApplication")
          .withArgs(caller.address);
      }
      await expect(c.bindSerial(9, REG_IREC, "S-1", BIND))
        .to.be.revertedWithCustomError(certificate, "ERC721NonexistentToken")
        .withArgs(9);
      await expect(c.bindSerial(2, REG_IREC, "S-1", BIND)).to.be.revertedWithCustomError(certificate, "NotCLE").withArgs(2);
      await expect(c.bindSerial(1, REG_IREC, "S-1", ethers.ZeroHash)).to.be.revertedWithCustomError(certificate, "ZeroRecordId");
      await expect(c.bindSerial(1, ethers.ZeroHash, "S-1", BIND)).to.be.revertedWithCustomError(
        certificate,
        "RegistryReferenceIncomplete"
      );
      await expect(c.bindSerial(1, REG_IREC, "", BIND)).to.be.revertedWithCustomError(certificate, "RegistryReferenceIncomplete");
      await expect(c.bindSerial(1, REG_IREC, "X".repeat(129), BIND))
        .to.be.revertedWithCustomError(certificate, "SerialTooLong")
        .withArgs(129, 128);

      const before = await certificate.getCertificate(1);
      expect(before.bindRecordId).to.equal(ethers.ZeroHash);
      await expect(c.bindSerial(1, REG_IREC, "S-1", BIND))
        .to.emit(certificate, "SerialBound")
        .withArgs(1n, REG_IREC, "S-1", BIND);
      const after = await certificate.getCertificate(1);
      expect(after.registryId).to.equal(REG_IREC);
      expect(after.serial).to.equal("S-1");
      expect(after.bindRecordId).to.equal(BIND);
      // Nothing else about the certificate changed: not its programme type, not its provenance.
      expect(after.programmeType).to.equal(before.programmeType);
      expect(after.recordId).to.equal(ethers.ZeroHash);
      expect(after.sourceConsumptionId).to.equal(before.sourceConsumptionId);
      expect(await certificate.tokenOfSerial(REG_IREC, "S-1")).to.equal(1n);
      // A GRO has no bind record.
      expect((await certificate.getCertificate(2)).bindRecordId).to.equal(ethers.ZeroHash);

      // Once: neither the same serial again nor another one.
      await expect(c.bindSerial(1, REG_IREC, "S-1", BIND)).to.be.revertedWithCustomError(certificate, "SerialAlreadyBound").withArgs(1);
      await expect(c.bindSerial(1, REG_IREC, "S-2", BIND)).to.be.revertedWithCustomError(certificate, "SerialAlreadyBound").withArgs(1);

      await certificate.connect(alice).retire(3, RETIRE_REF);
      await expect(c.bindSerial(3, REG_IREC, "S-3", BIND))
        .to.be.revertedWithCustomError(certificate, "CertificateIsRetired")
        .withArgs(3);
      expect(await certificate.serialUsed(REG_IREC, "S-3")).to.equal(false);
    });

    it("getCertificate reverts for a token that does not exist", async function () {
      const { certificate } = await loadFixture(deployCertificateAlone);
      await expect(certificate.getCertificate(1))
        .to.be.revertedWithCustomError(certificate, "ERC721NonexistentToken")
        .withArgs(1);
      expect(await certificate.isRetired(1)).to.equal(false);
    });
  });

  describe("trading before retirement", function () {
    it("a certificate transfers like any ERC-721", async function () {
      const f = await loadFixture(withCertificates);
      const c = f.certificate;
      await expect(c.connect(f.producer).transferFrom(f.producer.address, f.buyer.address, 1))
        .to.emit(c, "Transfer")
        .withArgs(f.producer.address, f.buyer.address, 1n);
      expect(await c.ownerOf(1)).to.equal(f.buyer.address);

      await c.connect(f.producer).approve(f.stranger.address, 2);
      await c
        .connect(f.stranger)
        ["safeTransferFrom(address,address,uint256)"](f.producer.address, f.buyer.address, 2);
      expect(await c.ownerOf(2)).to.equal(f.buyer.address);

      await c.connect(f.beneficiary).setApprovalForAll(f.stranger.address, true);
      await c.connect(f.stranger).transferFrom(f.beneficiary.address, f.buyer.address, 3);
      expect(await c.balanceOf(f.buyer.address)).to.equal(3n);

      // The certificate data, including who it was first issued to, does not change.
      expect((await c.getCertificate(1)).issuedTo).to.equal(f.producer.address);
      expect((await c.getCertificate(3)).issuedTo).to.equal(f.beneficiary.address);
    });

    it("a stranger cannot move it", async function () {
      const f = await loadFixture(withCertificates);
      await expect(f.certificate.connect(f.attacker).transferFrom(f.producer.address, f.attacker.address, 1))
        .to.be.revertedWithCustomError(f.certificate, "ERC721InsufficientApproval")
        .withArgs(f.attacker.address, 1);
    });
  });

  describe("retire", function () {
    it("the owner retires: data, counters and event", async function () {
      const f = await loadFixture(withCertificates);
      const c = f.certificate;
      const tx = await c.connect(f.producer).retire(1, RETIRE_REF);
      await expect(tx)
        .to.emit(c, "CertificateRetired")
        .withArgs(1n, f.producer.address, f.producer.address, Family.CLE, 100n, RETIRE_REF);

      const cert = await c.getCertificate(1);
      expect(cert.retired).to.equal(true);
      expect(cert.retirementRef).to.equal(RETIRE_REF);
      expect(cert.retiredAt).to.equal(BigInt(await time.latest()));
      expect(cert.retiredBy).to.equal(f.producer.address);
      expect(await c.isRetired(1)).to.equal(true);
      expect(await c.isRetired(2)).to.equal(false);

      // Still owned, still on record: retirement is not a burn.
      expect(await c.ownerOf(1)).to.equal(f.producer.address);
      expect(await c.balanceOf(f.producer.address)).to.equal(2n);
      expect(await c.certificateCount()).to.equal(3n);
      expect(await c.retiredCount()).to.equal(1n);
      expect(await c.retiredCountOf(Family.CLE)).to.equal(1n);
      expect(await c.retiredQuantityOf(Family.CLE)).to.equal(100n);
      expect(await c.retiredCountOf(Family.GRO)).to.equal(0n);
    });

    it("a GRO retires with its tonnes", async function () {
      const f = await loadFixture(withCertificates);
      await expect(f.certificate.connect(f.beneficiary).retire(3, RETIRE_REF))
        .to.emit(f.certificate, "CertificateRetired")
        .withArgs(3n, f.beneficiary.address, f.beneficiary.address, Family.GRO, 250n, RETIRE_REF);
      expect(await f.certificate.retiredQuantityOf(Family.GRO)).to.equal(250n);
      expect(await f.certificate.retiredCountOf(Family.GRO)).to.equal(1n);
    });

    it("an address approved for the token can retire it", async function () {
      const f = await loadFixture(withCertificates);
      await f.certificate.connect(f.producer).approve(f.buyer.address, 1);
      await expect(f.certificate.connect(f.buyer).retire(1, RETIRE_REF))
        .to.emit(f.certificate, "CertificateRetired")
        .withArgs(1n, f.producer.address, f.buyer.address, Family.CLE, 100n, RETIRE_REF);
      expect((await f.certificate.getCertificate(1)).retiredBy).to.equal(f.buyer.address);
      // The approval that was used is gone.
      expect(await f.certificate.getApproved(1)).to.equal(ethers.ZeroAddress);
    });

    it("an operator approved for all can retire", async function () {
      const f = await loadFixture(withCertificates);
      await f.certificate.connect(f.producer).setApprovalForAll(f.buyer.address, true);
      await f.certificate.connect(f.buyer).retire(2, RETIRE_REF);
      expect(await f.certificate.isRetired(2)).to.equal(true);
    });

    it("nobody else can: not a stranger, not the issuer chain, not a former owner", async function () {
      const f = await loadFixture(withCertificates);
      const c = f.certificate;
      for (const caller of [f.stranger, f.attacker, f.energyAdmin, f.operator, f.appOwner, f.netAdmin, f.meterOp, f.beneficiary]) {
        await expect(c.connect(caller).retire(1, RETIRE_REF))
          .to.be.revertedWithCustomError(c, "ERC721InsufficientApproval")
          .withArgs(caller.address, 1);
      }
      // An approval for another token does not help.
      await c.connect(f.producer).approve(f.stranger.address, 2);
      await expect(c.connect(f.stranger).retire(1, RETIRE_REF)).to.be.revertedWithCustomError(c, "ERC721InsufficientApproval");

      // After a sale the seller has no say; the buyer has.
      await c.connect(f.producer).transferFrom(f.producer.address, f.buyer.address, 1);
      await expect(c.connect(f.producer).retire(1, RETIRE_REF))
        .to.be.revertedWithCustomError(c, "ERC721InsufficientApproval")
        .withArgs(f.producer.address, 1);
      await c.connect(f.buyer).retire(1, RETIRE_REF);
      expect((await c.getCertificate(1)).retiredBy).to.equal(f.buyer.address);
      expect(await c.retiredCount()).to.equal(1n);
    });

    it("rejects an unknown token, a zero reference and a second retirement", async function () {
      const f = await loadFixture(withCertificates);
      const c = f.certificate;
      await expect(c.connect(f.producer).retire(99, RETIRE_REF))
        .to.be.revertedWithCustomError(c, "ERC721NonexistentToken")
        .withArgs(99);
      await expect(c.connect(f.producer).retire(1, ethers.ZeroHash)).to.be.revertedWithCustomError(c, "ZeroReference");
      await c.connect(f.producer).retire(1, RETIRE_REF);
      await expect(c.connect(f.producer).retire(1, id("another.ref")))
        .to.be.revertedWithCustomError(c, "CertificateRetiredAlready")
        .withArgs(1);
      const cert = await c.getCertificate(1);
      expect(cert.retirementRef).to.equal(RETIRE_REF);
      expect(await c.retiredCount()).to.equal(1n);
    });

    it("a retired certificate cannot be transferred by anyone, by any route", async function () {
      const f = await loadFixture(withCertificates);
      const c = f.certificate;
      // Approvals given BEFORE retirement must not survive it.
      await c.connect(f.producer).approve(f.buyer.address, 1);
      await c.connect(f.producer).setApprovalForAll(f.stranger.address, true);
      await c.connect(f.producer).retire(1, RETIRE_REF);
      expect(await c.getApproved(1)).to.equal(ethers.ZeroAddress);

      const from = f.producer.address;
      const to = f.buyer.address;
      await expect(c.connect(f.producer).transferFrom(from, to, 1))
        .to.be.revertedWithCustomError(c, "CertificateIsRetired")
        .withArgs(1);
      await expect(c.connect(f.producer)["safeTransferFrom(address,address,uint256)"](from, to, 1))
        .to.be.revertedWithCustomError(c, "CertificateIsRetired")
        .withArgs(1);
      await expect(c.connect(f.producer)["safeTransferFrom(address,address,uint256,bytes)"](from, to, 1, "0x"))
        .to.be.revertedWithCustomError(c, "CertificateIsRetired")
        .withArgs(1);
      // the operator-for-all
      await expect(c.connect(f.stranger).transferFrom(from, to, 1))
        .to.be.revertedWithCustomError(c, "CertificateIsRetired")
        .withArgs(1);
      // the formerly approved address
      await expect(c.connect(f.buyer).transferFrom(from, to, 1))
        .to.be.revertedWithCustomError(c, "CertificateIsRetired")
        .withArgs(1);
      expect(await c.ownerOf(1)).to.equal(from);

      // The owner's other, unretired certificate still moves.
      await c.connect(f.stranger).transferFrom(from, to, 2);
      expect(await c.ownerOf(2)).to.equal(to);
    });

    it("a retired certificate cannot be given a new approval", async function () {
      const f = await loadFixture(withCertificates);
      const c = f.certificate;
      await c.connect(f.producer).retire(1, RETIRE_REF);
      await expect(c.connect(f.producer).approve(f.buyer.address, 1))
        .to.be.revertedWithCustomError(c, "CertificateIsRetired")
        .withArgs(1);
      // Clearing is harmless and allowed.
      await c.connect(f.producer).approve(ethers.ZeroAddress, 1);
      expect(await c.getApproved(1)).to.equal(ethers.ZeroAddress);
    });

    it("retirement is permanent: time, later mints and later sales of other tokens do not undo it", async function () {
      const f = await loadFixture(withCertificates);
      const c = f.certificate;
      await c.connect(f.beneficiary).retire(3, RETIRE_REF);
      await time.increase(365 * 86400);
      await mintWindow(f, DEVICE_1, 1000, { window: { deviceId: DEVICE_1, windowStart: f.t0 + 7200, windowEnd: f.t0 + 10800, kWh: 1000 } });
      await f.app.connect(f.producer).mintCLE(1, PROG_REC);
      await c.connect(f.producer).transferFrom(f.producer.address, f.buyer.address, 4);

      expect(await c.isRetired(3)).to.equal(true);
      await expect(c.connect(f.beneficiary).transferFrom(f.beneficiary.address, f.buyer.address, 3))
        .to.be.revertedWithCustomError(c, "CertificateIsRetired")
        .withArgs(3);
      // No function exists that clears the flag.
      const names = c.interface.fragments.filter((x) => x.type === "function").map((x) => x.name);
      expect(names.filter((n) => /unretire|reactivate|restore|reissue/i.test(n))).to.deep.equal([]);
    });

    it("a retired certificate keeps its registry serial occupied", async function () {
      const f = await loadFixture(withCertificates);
      await f.certificate.connect(f.producer).retire(1, RETIRE_REF);
      expect(await f.certificate.serialUsed(REG_IREC, "IREC-0001")).to.equal(true);
      await mintWindow(f, DEVICE_1, 1000);
      await f.app.connect(f.producer).mintCLE(1, PROG_REC); // #4
      await expect(bindOk(f, 4, REG_IREC, "IREC-0001"))
        .to.be.revertedWithCustomError(f.app, "SerialAlreadyUsed")
        .withArgs(REG_IREC, "IREC-0001", 1n);
    });
  });
});
