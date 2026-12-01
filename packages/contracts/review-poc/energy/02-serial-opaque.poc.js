// Adversarial review PoCs — the registry serial is an opaque string. PASS = flaw exists.
const { expect } = require("chai");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const {
  id, Family, DEVICE_1, REG_VERRA, PROG_REC,
  deployFixture, mintWindow, issueCarbon, bindOk,
} = require("../../test/energy/_fixture");

describe("PoC energy/02 — registry serial uniqueness is byte-exact only", function () {
  it("F3a: the same registry unit backs two GROs when the serial differs only in letter case or a trailing space", async function () {
    const f = await loadFixture(deployFixture);
    const serial = "9344-82392411-82392660-VCS-VCU-262-VER-BR-14-1686-01012025-31122025-0";
    await issueCarbon(f, { serial });
    await issueCarbon(f, { serial: serial.toLowerCase() });
    await issueCarbon(f, { serial: serial + " " });
    expect(await f.certificate.countOf(Family.GRO)).to.equal(3n);
    expect(await f.certificate.quantityOf(Family.GRO)).to.equal(750n); // 250 t exist
  });

  it("F3b: overlapping serial RANGES are different strings: 250 units issued, then 201 of the same units again", async function () {
    const f = await loadFixture(deployFixture);
    await issueCarbon(f, { serial: "9344-82392411-82392660-VCS-VCU-262", tCO2Amount: 250n });
    // Units 82392460…82392660 are inside the first block.
    await issueCarbon(f, { serial: "9344-82392460-82392660-VCS-VCU-262", tCO2Amount: 201n });
    expect(await f.certificate.quantityOf(Family.GRO)).to.equal(451n);
  });

  it("F3c: registryId is a free bytes32: the same serial under two spellings of one registry gives a GRO and a serial-bound CLE", async function () {
    const f = await loadFixture(deployFixture);
    const serial = "VCS-0001";
    await issueCarbon(f, { serial, registryId: REG_VERRA });
    await mintWindow(f, DEVICE_1, 1000);
    await f.app.connect(f.producer).mintCLE(1, PROG_REC);
    const cle = await f.certificate.certificateCount();
    await bindOk(f, cle, id("registry.Verra"), serial); // not id("registry.VERRA")
    expect(await f.certificate.tokenOfSerial(REG_VERRA, serial)).to.equal(1n);
    expect(await f.certificate.tokenOfSerial(id("registry.Verra"), serial)).to.equal(cle);
  });
});
