// Adversarial review PoC — what the attestors' signature does NOT bind: the consumer and the producer.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const {
  Outcome, ENERGY_APP, SCHEMA_METER, DEVICE_1, META_1,
  deployFixture, mintWindow, nextWindow, meterEvidence, submitWindow, windowResult,
} = require("../../test/energy/_fixture");

async function secondApplication(f) {
  const ledger2 = await (await ethers.getContractFactory("EnergyLedger")).deploy(f.attacker.address);
  const cert2 = await (await ethers.getContractFactory("EnergyCertificate")).deploy(f.attacker.address);
  const app2 = await (await ethers.getContractFactory("EnergyApplication")).deploy(
    await f.gate.getAddress(), await ledger2.getAddress(), await cert2.getAddress(), ENERGY_APP, f.attacker.address, 0
  );
  await ledger2.connect(f.attacker).setApplication(await app2.getAddress());
  await cert2.connect(f.attacker).setApplication(await app2.getAddress());
  await app2.connect(f.attacker).grantRole(await app2.OPERATOR_ROLE(), f.attacker.address);
  await app2.connect(f.attacker).registerDevice(DEVICE_1, f.attacker.address, META_1, 0);
  // The one step that needs a privileged party: the PoV application owner admits the consumer.
  await f.registry.connect(f.appOwner).setConsumer(ENERGY_APP, await app2.getAddress(), true);
  await app2.connect(f.attacker).setMeterSchema(SCHEMA_METER);
  return { ledger2, app2 };
}

describe("PoC energy/05 — a second consumer of the energy application", function () {
  it("HOLDS: a replacement application with a fresh ledger cannot re-mint history (the gate's key is spent)", async function () {
    const f = await loadFixture(deployFixture);
    const { w } = await mintWindow(f, DEVICE_1, 1000);
    const { ledger2, app2 } = await secondApplication(f);
    const ev = await meterEvidence(f, w);
    const res = await app2.submitMeterWindow.staticCall(w.deviceId, w.windowStart, w.windowEnd, w.kWh, 0, ev.povHash, ev.attestations);
    expect(res.minted).to.equal(false);
    expect(res.outcome).to.equal(BigInt(Outcome.FAIL_DUPLICATE));
    expect(await ledger2.totalMinted()).to.equal(0n);
  });

  it("F6: signatures made for the real application are accepted by a second consumer with its own device registry: the units go to ITS producer and the real producer loses the window for good", async function () {
    const f = await loadFixture(deployFixture);
    const { ledger2, app2 } = await secondApplication(f);
    // Genuine evidence for DEVICE_1 (registered to f.producer in the real application).
    const w = await nextWindow(f, DEVICE_1, 1000);
    const ev = await meterEvidence(f, w);
    // Front-run: the same bytes, sent to the other consumer.
    await app2.connect(f.attacker).submitMeterWindow(w.deviceId, w.windowStart, w.windowEnd, w.kWh, 0, ev.povHash, ev.attestations);
    expect(await ledger2.balanceOf(f.attacker.address)).to.equal(100n);

    const res = await windowResult(f, w, ev);
    expect(res.minted).to.equal(false);
    expect(res.outcome).to.equal(BigInt(Outcome.FAIL_DUPLICATE));
    await submitWindow(f, w, ev);
    expect(await f.ledger.balanceOf(f.producer.address)).to.equal(0n);
  });
});
