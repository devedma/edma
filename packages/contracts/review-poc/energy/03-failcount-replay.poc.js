// Adversarial review PoC — a failed verification DOES leave state behind (in the registry).
const { expect } = require("chai");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const {
  Outcome, ENERGY_APP, DEVICE_1, deployFixture, mintWindow, submitWindow, windowResult, energyState,
} = require("../../test/energy/_fixture");

describe("PoC energy/03 — fail counters through the duplicate-window path (spec O-1, reachable by anyone via EnergyApplication)", function () {
  it("F4: a stranger replays the calldata of a SUCCESSFUL mint after its attestation expired and raises the honest attestor's failCount at will", async function () {
    const f = await loadFixture(deployFixture);
    const { w, ev } = await mintWindow(f, DEVICE_1, 1000); // honest, successful
    const before = await f.registry.getAttestor(ENERGY_APP, f.meterOp.address);
    expect(before.failCount).to.equal(0n);
    expect(before.passCount).to.equal(1n);

    await time.increase(3601);
    const state = await energyState(f);
    const res = await windowResult(f, w, ev, f.attacker);
    expect(res.minted).to.equal(false);
    expect(res.outcome).to.equal(BigInt(Outcome.FAIL_STALE));
    for (let i = 0; i < 25; i++) await submitWindow(f, w, ev, f.attacker);

    const after = await f.registry.getAttestor(ENERGY_APP, f.meterOp.address);
    expect(after.failCount).to.equal(25n); // 25 "failures" against 1 pass: a 96% failure rate
    expect(after.passCount).to.equal(1n);
    // Invariant E-5 holds for the energy contracts themselves.
    expect(await energyState(f)).to.deep.equal(state);
  });
});
