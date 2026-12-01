// Adversarial review PoCs — device identity and time bounds. Each test PASSES when the flaw exists.
const { expect } = require("chai");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const {
  id, DEVICE_1, META_1, HOUR, DAY,
  deployFixture, win, mintWindow, meterEvidence, submitWindow,
} = require("../../test/energy/_fixture");

describe("PoC energy/01 — device identity and time bounds", function () {
  it("F1: the documented hand-over (deactivate, register again under a new id) lets the SAME physical window be minted twice, to two producers", async function () {
    const f = await loadFixture(deployFixture);
    // The physical meter (device file META_1) produces 1,000 kWh in one hour. Producer A mints it.
    const { w } = await mintWindow(f, DEVICE_1, 1000);
    expect(await f.ledger.balanceOf(f.producer.address)).to.equal(100n);

    // Hand-over exactly as IEnergyApplication.registerDevice prescribes.
    await f.app.connect(f.operator).setDeviceActive(DEVICE_1, false);
    const NEW_ID = id("device.inverter-1.new-owner");
    // Same device file hash: nothing links or distinguishes the two ids on-chain.
    await f.app.connect(f.operator).registerDevice(NEW_ID, f.producer2.address, META_1, 0);

    // The very same hour, same reading, now under the new id: accepted.
    const again = win(NEW_ID, w.windowStart, w.windowEnd, w.kWh);
    await expect(submitWindow(f, again, await meterEvidence(f, again))).to.emit(f.app, "MeterWindowMinted");
    expect(await f.ledger.balanceOf(f.producer2.address)).to.equal(100n);
    // 1,000 kWh were produced; 2,000 kWh are on the ledger.
    expect(await f.ledger.totalMinted()).to.equal(200n);

    // And the other direction: the new owner mints a later hour, the old id is switched back on
    // (nothing records that it was superseded) and mints that hour too.
    const later = win(NEW_ID, w.windowEnd, w.windowEnd + HOUR, 500);
    await submitWindow(f, later, await meterEvidence(f, later));
    await f.app.connect(f.operator).setDeviceActive(DEVICE_1, true);
    const laterOld = win(DEVICE_1, later.windowStart, later.windowEnd, 500);
    await expect(submitWindow(f, laterOld, await meterEvidence(f, laterOld))).to.emit(f.app, "MeterWindowMinted");
    // 1,500 kWh physical, 3,000 kWh minted.
    expect(await f.ledger.totalMinted()).to.equal(300n);
  });

  it("F2a: a window lying wholly inside the time a device was DEACTIVATED mints after reactivation (the inactive interval is not recorded)", async function () {
    const f = await loadFixture(deployFixture);
    await f.app.connect(f.operator).setDeviceActive(DEVICE_1, false);
    const off = await time.latest();
    await time.increase(3 * HOUR);
    await f.app.connect(f.operator).setDeviceActive(DEVICE_1, true);
    const on = await time.latest();

    const w = win(DEVICE_1, off + 60, off + 60 + HOUR, 1000);
    expect(w.windowStart).to.be.greaterThan(off);
    expect(w.windowEnd).to.be.lessThan(on);
    await expect(submitWindow(f, w, await meterEvidence(f, w))).to.emit(f.app, "MeterWindowMinted");
    expect(await f.ledger.balanceOf(f.producer.address)).to.equal(100n);
  });

  it("F2b: the power bound does not bound a compromised meter key: a device registered a second ago mints its full nameplate output back to 1970", async function () {
    const f = await loadFixture(deployFixture);
    const DEV = id("device.new-1MW");
    await f.app.connect(f.operator).registerDevice(DEV, f.attacker.address, id("file"), 1_000_000); // 1 MW
    const registeredAt = Number((await f.app.getDevice(DEV)).registeredAt);

    const MAX = 31 * DAY;
    const full = 744_000; // kWh: 1 MW for 31 days, the exact cap
    // Three consecutive full-capacity 31-day windows starting at unix time 0.
    for (let i = 0; i < 3; i++) {
      const w = win(DEV, i * MAX, (i + 1) * MAX, full);
      await expect(submitWindow(f, w, await meterEvidence(f, w))).to.emit(f.app, "MeterWindowMinted");
    }
    expect(await f.ledger.balanceOf(f.attacker.address)).to.equal(BigInt(3 * full) / 10n);
    // Every one of them ended decades before the device existed on-chain.
    expect(3 * MAX).to.be.lessThan(registeredAt - 50 * 365 * DAY);

    // What one key can mint at once for this 1 MW device: every 31-day slot since 1970.
    const slots = Math.floor(registeredAt / MAX);
    const units = (BigInt(slots) * BigInt(full)) / 10n;
    expect(slots).to.be.greaterThan(660);
    expect(units / 100n).to.be.greaterThan(490_000n); // > 490,000 CLE (MWh) from a device that produced nothing yet
  });
});
