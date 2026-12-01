// Adversarial review PoC — what the self-declared CLE programme type is worth.
const { expect } = require("chai");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const {
  id, DEVICE_1, REG_IREC, PROG_REC, PROG_VCU, deployFixture, mintWindow, bindOk,
} = require("../../test/energy/_fixture");

describe("PoC energy/04 — CLE programme type", function () {
  it("F5: a producer labels 100% of its CLEs with any programme (REC, GO, the carbon programme VCU, or nonsense); a genuine serial binding does not attest or correct the label", async function () {
    const f = await loadFixture(deployFixture);
    await mintWindow(f, DEVICE_1, 4000); // 400 ETT = 4 MWh from one device in one place
    const labels = [PROG_REC, id("GO"), PROG_VCU, id("PLATINUM-AAA-CERTIFIED")];
    const tokens = [];
    for (const l of labels) {
      await f.app.connect(f.producer).mintCLE(1, l);
      tokens.push(await f.certificate.certificateCount());
    }
    for (let i = 0; i < labels.length; i++) {
      expect((await f.certificate.getCertificate(tokens[i])).programmeType).to.equal(labels[i]);
    }
    // The registry attests an I-REC serial for the token labelled VCU; what it signs is
    // (tokenId, registryId, serial) only. The certificate then carries a registry-attested
    // serial next to a programme label nobody attested, and both travel with a transfer.
    await bindOk(f, tokens[2], REG_IREC, "IREC-0000-0001");
    await f.certificate.connect(f.producer).transferFrom(f.producer.address, f.buyer.address, tokens[2]);
    const c = await f.certificate.getCertificate(tokens[2]);
    expect(c.programmeType).to.equal(PROG_VCU);
    expect(c.registryId).to.equal(REG_IREC);
    expect(c.bindRecordId).to.not.equal("0x" + "00".repeat(32));
    expect(await f.certificate.ownerOf(tokens[2])).to.equal(f.buyer.address);
  });
});
