// Round 2 of the internal adversarial review — energy, finding L-4, as regression tests: the
// review's proofs of concept (review-poc/round2/03) replayed, asserting that the attack now
// FAILS. One registry unit has one key whatever its hyphenation.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, impersonateAccount, setBalance } = require("@nomicfoundation/hardhat-network-helpers");
const {
  Outcome, Family, REG_VERRA, REG_IREC, PROG_REC, DEVICE_1, SCHEMA_CARBON,
  deployFixture, mintWindow, issueCarbon, carbonParams, carbonEvidence, carbonSubject, submitCarbon, bindOk,
  binding, bindEvidence, submitBind,
} = require("../energy/_fixture");

// The serial of test/energy: one Verra unit block of 250 t, as the registry prints it with
// its separators written as hyphens.
const SERIAL = "9344-82392411-82392660-VCS-VCU-262-VER-BR-14-1686-01012025-31122025-0";

describe("ROUND 2 regression — energy: one registry unit, one key, whatever the hyphenation", function () {
  it("L-4: the SAME registry unit written with a dropped, doubled, leading or trailing '-' gets no second GRO: malformed hyphenation is not canonical, and every canonical hyphenation is the same key (250 t exist, 250 t issued)", async function () {
    const f = await loadFixture(deployFixture);
    await issueCarbon(f, { serial: SERIAL });
    expect(await f.certificate.quantityOf(Family.GRO)).to.equal(250n);
    const key = await f.certificate.serialKey(REG_VERRA, SERIAL);

    const notCanonical = [
      SERIAL.replace("-VCS-", "-VCS--"),    // separator doubled
      "-" + SERIAL,                         // leading separator
      SERIAL + "-",                         // trailing separator
      "-", "--", "A--B", "-A", "A-",        // and the degenerate ones
    ];
    for (const serial of notCanonical) {
      expect(await f.certificate.isCanonicalSerial(serial), serial).to.equal(false);
      const p = carbonParams(f, { serial });
      await expect(submitCarbon(f, p, await carbonEvidence(f, p)), serial).to.be.revertedWithCustomError(f.app, "SerialNotCanonical");
    }

    const sameUnit = [
      SERIAL.replace("-VCS-", "VCS-"),      // separator dropped
      SERIAL.replace("9344-", "93-44-"),    // separator added
      SERIAL.split("-").join(""),           // no separators at all
    ];
    for (const serial of sameUnit) {
      expect(await f.certificate.isCanonicalSerial(serial), serial).to.equal(true);
      // the same key on the certificate contract and the same fact on the gate …
      expect(await f.certificate.serialKey(REG_VERRA, serial)).to.equal(key);
      expect(await f.app.carbonFactOf(REG_VERRA, serial)).to.equal(key);
      expect(await f.app.bindFactOf(REG_VERRA, serial)).to.equal(key);
      expect(await f.certificate.serialUsed(REG_VERRA, serial)).to.equal(true);
      expect(await f.certificate.tokenOfSerial(REG_VERRA, serial)).to.equal(1n);
      // … so the unit is refused, with genuine attestations for that very spelling.
      const p = carbonParams(f, { serial });
      await expect(submitCarbon(f, p, await carbonEvidence(f, p)), serial)
        .to.be.revertedWithCustomError(f.app, "SerialAlreadyUsed").withArgs(REG_VERRA, serial, 1n);
    }
    expect(await f.certificate.countOf(Family.GRO)).to.equal(1n);
    expect(await f.certificate.quantityOf(Family.GRO)).to.equal(250n);
    // The certificate keeps the spelling that was submitted; the same serial in another registry
    // is another key.
    expect((await f.certificate.getCertificate(1n)).serial).to.equal(SERIAL);
    expect(await f.certificate.serialKey(REG_IREC, SERIAL)).to.not.equal(key);
    expect(await f.certificate.serialUsed(REG_IREC, SERIAL.split("-").join(""))).to.equal(false);
  });

  it("L-4 (across families): a serial bound to a CLE cannot back a GRO under another hyphenation, and a GRO's serial cannot be bound to a CLE under another hyphenation", async function () {
    const f = await loadFixture(deployFixture);
    // 200 ETT → two CLE; the first is bound to an I-REC-style serial.
    await mintWindow(f, DEVICE_1, 1000n);
    await mintWindow(f, DEVICE_1, 1000n);
    await f.app.connect(f.producer).mintCLE(2, PROG_REC);
    const CLE_SERIAL = "IREC-BR-2025-000123";
    await bindOk(f, 1n, REG_VERRA, CLE_SERIAL);
    expect((await f.certificate.getCertificate(1n)).serial).to.equal(CLE_SERIAL);

    for (const serial of [CLE_SERIAL, "IRECBR2025000123", "IREC-BR2025-000123", "I-R-E-C-B-R-2-0-2-5-0-0-0-1-2-3"]) {
      const p = carbonParams(f, { serial });
      await expect(submitCarbon(f, p, await carbonEvidence(f, p)), serial)
        .to.be.revertedWithCustomError(f.app, "SerialAlreadyUsed").withArgs(REG_VERRA, serial, 1n);
    }
    expect(await f.certificate.countOf(Family.GRO)).to.equal(0n);

    // The other direction: a GRO holds SERIAL (token 3); CLE 2 cannot be bound to it respelled.
    await issueCarbon(f, { serial: SERIAL });
    const respelled = SERIAL.split("-").join("");
    const b = binding(2n, REG_VERRA, respelled);
    await expect(submitBind(f, b, await bindEvidence(f, b)))
      .to.be.revertedWithCustomError(f.app, "SerialAlreadyUsed").withArgs(REG_VERRA, respelled, 3n);
    expect((await f.certificate.getCertificate(2n)).registryId).to.equal(ethers.ZeroHash);
  });

  it("L-4 (subjects keep the spelling as signed — proof that two spellings cannot yield two valid records): the two claims have different subjects but ONE fact, so the gate itself answers FAIL_DUPLICATE / E_FACT_ALREADY_CLAIMED for the second, before and after the first record is revoked", async function () {
    const f = await loadFixture(deployFixture);
    const { p } = await issueCarbon(f, { serial: SERIAL });
    const recordA = await f.gate.recordOf(await f.app.appId(), carbonSubject(p));
    expect(await f.gate.isValid(recordA)).to.equal(true);

    // The second spelling: another subject (the attestors sign the spelling), the same fact.
    const q = carbonParams(f, { serial: SERIAL.split("-").join("") });
    const evB = await carbonEvidence(f, q);
    expect(evB.claim.subject).to.not.equal(carbonSubject(p));
    expect(evB.claim.subject).to.equal(
      await f.app.carbonSubjectOf(q.projectId, q.vintage, q.registryId, q.serial, q.tCO2Amount, q.beneficiary, q.programmeType)
    );
    expect(evB.claim.factHash).to.equal((await f.gate.getRecord(recordA)).factHash);
    expect(await f.gate.uniquenessKeyFor(evB.claim.appId, SCHEMA_CARBON, evB.claim.factHash))
      .to.equal((await f.gate.getRecord(recordA)).uniquenessKey);

    // Ask the gate directly, as the application would (the application's own check, which
    // reverts SerialAlreadyUsed first, is deliberately bypassed here): genuine attestations,
    // every check passes up to the One-Claim ledger.
    const appAddr = await f.app.getAddress();
    await impersonateAccount(appAddr);
    await setBalance(appAddr, 10n ** 18n);
    const asApp = f.gate.connect(await ethers.getSigner(appAddr));
    let res = await asApp.verify.staticCall(evB.claim, evB.attestations);
    expect(res.outcome).to.equal(BigInt(Outcome.FAIL_DUPLICATE));
    expect(res.reason).to.equal("E_FACT_ALREADY_CLAIMED");

    // Revoking the first record does not free the fact: still no second record.
    await f.gate.connect(f.appOwner).revoke(recordA, "wrong");
    res = await asApp.verify.staticCall(evB.claim, evB.attestations);
    expect(res.outcome).to.equal(BigInt(Outcome.FAIL_DUPLICATE));
    expect(res.reason).to.equal("E_FACT_ALREADY_CLAIMED");
    expect(await f.gate.recordOf(evB.claim.appId, evB.claim.subject)).to.equal(ethers.ZeroHash);
    expect(await f.gate.recordCount()).to.equal(1n);
  });
});
