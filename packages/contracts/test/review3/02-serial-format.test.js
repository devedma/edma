// Round 3 of the internal adversarial review — finding 02 (hyphen-free serial keys merge two
// different serials), as a regression test: the review's proof of concept
// (review-poc/round3/02) replayed. Fix: a per-registry serial format set by the energy
// application's admin (`setRegistryFormat`), read by the certificate contract. Format 0 (free,
// the default) keeps the documented behaviour; format n >= 2 keys the serial WITH its hyphens
// and accepts only spellings with exactly n - 1 hyphens; format 1 accepts no hyphen.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, impersonateAccount, setBalance, stopImpersonatingAccount } =
  require("@nomicfoundation/hardhat-network-helpers");
const {
  coder, Family, REG_VERRA, REG_IREC, PROG_REC, PROG_VCU, DEVICE_1, id,
  deployFixture, issueCarbon, carbonParams, carbonEvidence, submitCarbon, carbonFact,
  mintWindow, binding, bindEvidence, submitBind, bindOk,
} = require("../energy/_fixture");

/// Key/fact of a serial in a registry of fixed format n >= 2: the serial WITH its hyphens.
const fixedFact = (registryId, serial) =>
  ethers.keccak256(coder.encode(["bytes32", "bytes32"], [registryId, ethers.keccak256(ethers.toUtf8Bytes(serial))]));

describe("ROUND 3 regression — per-registry serial format", function () {
  it("02: default is unchanged — a registry never given a format is free (0): the PoC's two serials are still one key (the documented limit of the free format)", async function () {
    const f = await loadFixture(deployFixture);
    expect(await f.app.registryFormat(REG_VERRA)).to.equal(0n);
    expect(await f.certificate.registryFormatOf(REG_VERRA)).to.equal(0n);
    expect(await f.certificate.serialKey(REG_VERRA, "AB-1-23")).to.equal(await f.certificate.serialKey(REG_VERRA, "AB-12-3"));
    expect(await f.certificate.serialKey(REG_VERRA, "AB-1-23")).to.equal(carbonFact(REG_VERRA, "AB123"));
    await issueCarbon(f, { serial: "AB-1-23", projectId: id("project.1") });
    expect(await f.app.registrySerialsUsed(REG_VERRA)).to.equal(1n);
    const p = carbonParams(f, { serial: "AB-12-3", projectId: id("project.12"), tCO2Amount: 40n });
    await expect(submitCarbon(f, p, await carbonEvidence(f, p)))
      .to.be.revertedWithCustomError(f.app, "SerialAlreadyUsed").withArgs(REG_VERRA, "AB-12-3", 1n);
  });

  it("02: the PoC's attack fails in a registry of format 3 — 'AB-1-23' and 'AB-12-3' are two units, both issued; respellings with another hyphen count are refused (SerialFormatMismatch), the same spelling again is SerialAlreadyUsed", async function () {
    const f = await loadFixture(deployFixture);
    await expect(f.app.connect(f.energyAdmin).setRegistryFormat(REG_VERRA, 3))
      .to.emit(f.app, "RegistryFormatSet").withArgs(REG_VERRA, 3);
    expect(await f.app.registryFormat(REG_VERRA)).to.equal(3n);
    expect(await f.certificate.registryFormatOf(REG_VERRA)).to.equal(3n);
    expect(await f.app.registryAllowed(REG_VERRA)).to.equal(true); // the allow-list is untouched

    const first = "AB-1-23";
    const second = "AB-12-3";
    expect(await f.certificate.serialKey(REG_VERRA, first)).to.equal(fixedFact(REG_VERRA, first));
    expect(await f.certificate.serialKey(REG_VERRA, first)).to.not.equal(await f.certificate.serialKey(REG_VERRA, second));
    expect(await f.app.carbonFactOf(REG_VERRA, first)).to.equal(fixedFact(REG_VERRA, first));
    expect(await f.app.bindFactOf(REG_VERRA, second)).to.equal(fixedFact(REG_VERRA, second));

    await issueCarbon(f, { serial: first, projectId: id("project.1") }, { factHash: fixedFact(REG_VERRA, first) });
    // The second GENUINE unit is now issued.
    await issueCarbon(f, { serial: second, projectId: id("project.12"), tCO2Amount: 40n }, { factHash: fixedFact(REG_VERRA, second) });
    expect(await f.certificate.countOf(Family.GRO)).to.equal(2n);
    expect(await f.certificate.tokenOfSerial(REG_VERRA, first)).to.equal(1n);
    expect(await f.certificate.tokenOfSerial(REG_VERRA, second)).to.equal(2n);
    expect(await f.app.registrySerialsUsed(REG_VERRA)).to.equal(2n);

    // Another hyphen count: refused by the format, never merged with an issued unit.
    for (const serial of ["AB123", "AB1-23", "AB-123", "A-B-1-23", "A-B-1-2-3", "AB-1-2-3"]) {
      const p = carbonParams(f, { serial });
      await expect(submitCarbon(f, p, await carbonEvidence(f, p, { factHash: fixedFact(REG_VERRA, serial) })), serial)
        .to.be.revertedWithCustomError(f.app, "SerialFormatMismatch").withArgs(REG_VERRA, 3);
    }
    // The same spelling again.
    const again = carbonParams(f, { serial: first, projectId: id("project.again") });
    await expect(submitCarbon(f, again, await carbonEvidence(f, again, { factHash: fixedFact(REG_VERRA, first) })))
      .to.be.revertedWithCustomError(f.app, "SerialAlreadyUsed").withArgs(REG_VERRA, first, 1n);
    // A third unit with the same characters but a third split is a third key.
    expect(await f.certificate.serialUsed(REG_VERRA, "A-B1-23")).to.equal(false);
  });

  it("02: the realistic Verra-style case of the PoC — batch 9344 and batch 93448 are two keys in a 13-field registry, and whoever submits first no longer blocks the other", async function () {
    const f = await loadFixture(deployFixture);
    const a = "9344-82392411-82392660-VCS-VCU-262-VER-BR-14-1686-01012025-31122025-0";
    const b = "93448-2392411-82392660-VCS-VCU-262-VER-BR-14-1686-01012025-31122025-0";
    await f.app.connect(f.energyAdmin).setRegistryFormat(REG_VERRA, 13);
    expect(await f.certificate.serialKey(REG_VERRA, a)).to.not.equal(await f.certificate.serialKey(REG_VERRA, b));
    await issueCarbon(f, { serial: b, projectId: id("project.b") }, { factHash: fixedFact(REG_VERRA, b) });
    await issueCarbon(f, { serial: a }, { factHash: fixedFact(REG_VERRA, a) });
    expect(await f.certificate.countOf(Family.GRO)).to.equal(2n);
  });

  it("02: format 1 accepts no hyphen at all; its key equals the free-format key of the same hyphen-free serial", async function () {
    const f = await loadFixture(deployFixture);
    await f.app.connect(f.energyAdmin).setRegistryFormat(REG_VERRA, 1);
    const p = carbonParams(f, { serial: "AB-123" });
    await expect(submitCarbon(f, p, await carbonEvidence(f, p)))
      .to.be.revertedWithCustomError(f.app, "SerialFormatMismatch").withArgs(REG_VERRA, 1);
    expect(await f.certificate.serialKey(REG_VERRA, "AB123")).to.equal(carbonFact(REG_VERRA, "AB123"));
    await issueCarbon(f, { serial: "AB123" });
    expect(await f.certificate.tokenOfSerial(REG_VERRA, "AB123")).to.equal(1n);
  });

  it("02: the format is locked after the registry's first serial (GRO issue or CLE bind) — RegistryFormatLocked; free to change before; admin only; zero id refused; other registries unaffected", async function () {
    const f = await loadFixture(deployFixture);
    await expect(f.app.connect(f.stranger).setRegistryFormat(REG_VERRA, 3))
      .to.be.revertedWithCustomError(f.app, "AccessControlUnauthorizedAccount");
    await expect(f.app.connect(f.energyAdmin).setRegistryFormat(ethers.ZeroHash, 3))
      .to.be.revertedWithCustomError(f.app, "ZeroRegistryId");
    // Before first use: may change any number of times, also on a registry not (yet) allowed.
    const NEW_REG = id("registry.NEW");
    await f.app.connect(f.energyAdmin).setRegistryFormat(NEW_REG, 4);
    expect(await f.app.registryAllowed(NEW_REG)).to.equal(false);
    await f.app.connect(f.energyAdmin).setRegistryFormat(REG_VERRA, 2);
    await f.app.connect(f.energyAdmin).setRegistryFormat(REG_VERRA, 0);
    await f.app.connect(f.energyAdmin).setRegistryFormat(REG_VERRA, 3);

    // First use by a CLE bind.
    await mintWindow(f, DEVICE_1, 1000n);
    await mintWindow(f, DEVICE_1, 1000n);
    await f.app.connect(f.producer).mintCLE(2, PROG_REC);
    await bindOk(f, 1n, REG_VERRA, "IREC-BR-000123", { factHash: fixedFact(REG_VERRA, "IREC-BR-000123") });
    expect(await f.app.registrySerialsUsed(REG_VERRA)).to.equal(1n);
    for (const n of [0, 2, 3, 4]) {
      await expect(f.app.connect(f.energyAdmin).setRegistryFormat(REG_VERRA, n))
        .to.be.revertedWithCustomError(f.app, "RegistryFormatLocked").withArgs(REG_VERRA);
    }
    // The bound serial blocks a GRO of the same spelling; a respelling is refused by the format.
    const p = carbonParams(f, { serial: "IREC-BR-000123", programmeType: PROG_VCU });
    await expect(submitCarbon(f, p, await carbonEvidence(f, p, { factHash: fixedFact(REG_VERRA, p.serial) })))
      .to.be.revertedWithCustomError(f.app, "SerialAlreadyUsed").withArgs(REG_VERRA, "IREC-BR-000123", 1n);
    const b = binding(2n, REG_VERRA, "IRECBR-000123");
    await expect(submitBind(f, b, await bindEvidence(f, b, { factHash: fixedFact(REG_VERRA, b.serial) })))
      .to.be.revertedWithCustomError(f.app, "SerialFormatMismatch").withArgs(REG_VERRA, 3);
    // Another registry is still free to set.
    expect(await f.app.registrySerialsUsed(REG_IREC)).to.equal(0n);
    await f.app.connect(f.energyAdmin).setRegistryFormat(REG_IREC, 2);
    // A rejected claim (bad evidence) does not count as a use.
    const bad = carbonParams(f, { registryId: REG_IREC, serial: "X-1" });
    await submitCarbon(f, bad, await carbonEvidence(f, bad, { factHash: fixedFact(REG_IREC, "X-1"), signers: [[f.stranger, id("NOT_A_ROLE")]] }));
    expect(await f.app.registrySerialsUsed(REG_IREC)).to.equal(0n);
    await f.app.connect(f.energyAdmin).setRegistryFormat(REG_IREC, 0);
  });

  it("02: the certificate contract enforces the format itself (defence in depth): a mint or bind from the application with a serial that does not fit reverts SerialFormatMismatch in the certificate", async function () {
    const f = await loadFixture(deployFixture);
    await f.app.connect(f.energyAdmin).setRegistryFormat(REG_VERRA, 3);
    const appAddr = await f.app.getAddress();
    await impersonateAccount(appAddr);
    await setBalance(appAddr, 10n ** 18n);
    const asApp = await ethers.getSigner(appAddr);
    const params = (serial) => ({
      family: Family.GRO, quantity: 1n, programmeType: PROG_VCU, registryId: REG_VERRA, serial,
      recordId: id("record"), sourceConsumptionId: 0n,
    });
    await expect(f.certificate.connect(asApp).mint(f.beneficiary.address, params("AB-123")))
      .to.be.revertedWithCustomError(f.certificate, "SerialFormatMismatch").withArgs(REG_VERRA, 3);
    await f.certificate.connect(asApp).mint(f.beneficiary.address, params("AB-12-3"));
    await expect(f.certificate.connect(asApp).mint(f.beneficiary.address, params("AB-12-3")))
      .to.be.revertedWithCustomError(f.certificate, "SerialAlreadyUsed");
    await f.certificate.connect(asApp).mint(f.beneficiary.address, params("AB-1-23"));
    await stopImpersonatingAccount(appAddr);
  });
});
