// Round 3 — ATTEMPTED, NOT BROKEN: BurnReserve (round-2 fixes L-3 / I-1) with the real L2EDM,
// and the L1 burn ledger.
//   1. `periodAllowance()` against what `openBuyback` really accepts, at the same block, while
//      the admin changes cap, period, window and max mid-flight and buybacks are opened,
//      closed (burning L2EDM in supply), cancelled and left to age.
//   2. L1EDMBurnLedger: a report relayed late, after everything else was withdrawn, can never
//      exceed the escrow; the stored value never exceeds the escrow afterwards; no underflow.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { id, u, e, deployWithReserve, deployBridgeFixture, prng } = require("../bridge/_fixture");

const HOUR = 3600, DAY = 86400;

describe("ROUND 3 — attempted, not broken: BurnReserve x L2EDM and the burn ledger", function () {
  for (const seed of [5, 741]) {
    it(`periodAllowance agrees with openBuyback for min, max-of-allowance, allowance+1 and min-1 under random setter changes — seed ${seed}, 140 steps`, async function () {
      this.timeout(600_000);
      const f = await deployWithReserve();
      const r = prng(seed);
      const { reserve, admin, operator } = f;
      // Plenty of EDSD in the reserve, and the operator able to return what it took.
      await f.mintFree(f.alice, u(5_000_000));
      await f.edsd.connect(f.alice).transfer(f.addr.reserve, u(5_000_000));
      await f.edsd.connect(operator).approve(f.addr.reserve, ethers.MaxUint256);
      await f.fundEdmOnL2(operator, e(50_000_000));
      const PERIOD_ERRORS = ["PeriodCapExceeded", "OutstandingAboveCap", "TooManyBuybacksInPeriod"];
      const counts = {};
      const count = (k) => (counts[k] = (counts[k] || 0) + 1);

      const errorOf = async (amount, blockTag) => {
        try {
          await reserve.connect(operator).openBuyback.staticCall(amount, operator.address, id("ref"), { blockTag });
          return null;
        } catch (err) {
          const parsed = err.data ? reserve.interface.parseError(err.data) : null;
          return parsed ? parsed.name : "unknown: " + err.message;
        }
      };

      const compare = async (label) => {
        const blockTag = await ethers.provider.getBlockNumber();
        const o = { blockTag };
        const [allowance, min, max, bal, overdue, open, cap, used, outstanding] = await Promise.all([
          reserve.periodAllowance(o), reserve.minBuybackAmount(o), reserve.maxBuybackAmount(o),
          f.edsd.balanceOf(f.addr.reserve, o), reserve.overdueBuybacks(o), reserve.openBuybacks(o),
          reserve.periodCap(o), reserve.withdrawnInPeriod(o), reserve.edsdOutstanding(o),
        ]);
        // What the view does not look at (its documentation says so).
        const otherwiseFine = (a) => overdue.length === 0 && open.length < 8 && a <= max && a <= bal;
        if (allowance === 0n) {
          for (const a of [min, max, cap]) {
            expect(await errorOf(a, blockTag), `${label}: allowance 0 but ${a} opens`).to.not.equal(null);
          }
          count("allowance 0");
        } else {
          expect(allowance, `${label}: allowance below min`).to.be.gte(min);
          expect(allowance).to.equal(cap - (used > outstanding ? used : outstanding));
          for (const a of [min, allowance, min + (allowance - min) / 2n]) {
            const err = await errorOf(a, blockTag);
            if (otherwiseFine(a)) { expect(err, `${label}: ${a} within the allowance refused`).to.equal(null); count("opens as the view says"); }
            else expect(PERIOD_ERRORS, `${label}: a period error inside the allowance`).to.not.include(err);
          }
          const over = allowance + 1n;
          if (otherwiseFine(over)) { expect(PERIOD_ERRORS, `${label}: allowance+1`).to.include(await errorOf(over, blockTag)); count("allowance+1 refused"); }
        }
        if (min > 1n && min - 1n <= max) { expect(await errorOf(min - 1n, blockTag), `${label}: min-1`).to.equal("BuybackTooSmall"); }
      };

      for (let step = 0; step < 140; step++) {
        const op = r.int(100);
        const open = await reserve.openBuybacks();
        if (op < 38) {
          const allowance = await reserve.periodAllowance();
          const min = await reserve.minBuybackAmount();
          const max = await reserve.maxBuybackAmount();
          if (allowance === 0n || min > max) { count("open skipped"); }
          else {
            const hi = allowance < max ? allowance : max;
            if (hi >= min) {
              const amount = r.int(3) === 0 ? min : r.int(3) === 0 ? hi : min + (BigInt(Math.floor(r.next() * 1e9)) * (hi - min)) / 1_000_000_000n;
              try { await reserve.connect(operator).openBuyback(amount, operator.address, id("ref" + step)); count("open"); }
              catch (err) {
                // Only what the view does not look at may refuse it.
                expect(err.message, `step ${step}`).to.match(/BuybackOverdue|TooManyOpenBuybacks/);
                count("open refused (overdue / too many open)");
              }
            }
          }
        } else if (op < 52 && open.length) {
          const idNum = r.pick([...open]);
          const b = await reserve.getBuyback(idNum);
          await reserve.connect(operator).closeBuyback(idNum, await reserve.minEdmFor(b.edsdAmount), id("purchase"));
          count("close (burned in supply)");
        } else if (op < 64 && open.length) {
          await reserve.connect(operator).cancelBuyback(r.pick([...open]), id("cancel"));
          count("cancel");
        } else if (op < 78) {
          await time.increase(r.pick([10 * 60, HOUR, 5 * HOUR, DAY, 3 * DAY, 9 * DAY]));
          count("time");
        } else if (op < 86) {
          // Cap and period (kept consistent with max and window, as the setter demands).
          const max = await reserve.maxBuybackAmount();
          const window = await reserve.buybackWindow();
          const newCap = max + u(r.pick([0, 1, 777, 5_000, 40_000, 300_000])) + BigInt(r.int(64));
          const newLen = window + BigInt(r.pick([0, HOUR, DAY, 20 * DAY]));
          await reserve.connect(admin).setPeriodLimit(newCap, newLen);
          count("setPeriodLimit");
        } else if (op < 93) {
          const cap = await reserve.periodCap();
          const newMax = r.int(3) === 0 ? cap : cap / BigInt(1 + r.int(80)) + 1n > cap ? cap : cap / BigInt(1 + r.int(80)) + 1n;
          await reserve.connect(admin).setMaxBuybackAmount(newMax);
          count("setMaxBuybackAmount");
        } else {
          const period = await reserve.periodLength();
          const choices = [HOUR, 6 * HOUR, DAY, 7 * DAY].filter((w) => BigInt(w) <= period);
          await reserve.connect(admin).setBuybackWindow(r.pick(choices));
          count("setBuybackWindow");
        }
        await ethers.provider.send("evm_mine", []);
        await compare(`seed ${seed} step ${step}`);
        // The reserve's own books against the token's: every close burned in supply.
        expect(await reserve.totalEdmSunk()).to.equal(0n);
        expect(await f.l2Edm.totalBurned()).to.equal(await reserve.totalEdmBurned());
      }
      for (const k of ["open", "opens as the view says", "allowance+1 refused", "allowance 0", "close (burned in supply)", "setPeriodLimit"]) {
        expect(counts[k] || 0, `seed ${seed}: '${k}' never happened (${JSON.stringify(counts)})`).to.be.gt(0);
      }
    });
  }

  it("L1EDMBurnLedger: escrowedNotBurned and effectiveTotalSupply saturate at zero if the escrow or the supply ever fell below burnedOnL2 (only possible after a bridge upgrade; D-31)", async function () {
    const f = await deployBridgeFixture();
    const GASL = await f.l2Edm.MIN_REPORT_GAS_LIMIT();
    await f.fundEdmOnL2(f.alice, e(1000));
    await f.l2Edm.connect(f.alice)["burn(uint256)"](e(400));
    await f.l2Edm.reportBurned(GASL);
    await f.relayToL1((await f.l2Messenger.sentCount()) - 1n);
    expect(await f.ledger.burnedOnL2()).to.equal(e(400));
    expect(await f.ledger.escrowedNotBurned()).to.equal(e(600));
    const coder = ethers.AbiCoder.defaultAbiCoder();
    // MockStandardBridge.deposits is slot 0: deposits[EDM][L2EDM]. Pretend an upgraded bridge released
    // burned EDM: the escrow falls to 100 < burnedOnL2 = 400.
    const inner = ethers.keccak256(coder.encode(["address", "uint256"], [f.addr.l1Edm, 0]));
    const slot = ethers.keccak256(coder.encode(["address", "bytes32"], [f.addr.l2Edm, inner]));
    const bridgeAddr = await f.ledger.BRIDGE();
    await ethers.provider.send("hardhat_setStorageAt", [bridgeAddr, slot, ethers.toBeHex(e(100), 32)]);
    expect(await f.ledger.escrowed()).to.equal(e(100));
    expect(await f.ledger.escrowedNotBurned()).to.equal(0n);
    // Exactly equal is zero too.
    await ethers.provider.send("hardhat_setStorageAt", [bridgeAddr, slot, ethers.toBeHex(e(400), 32)]);
    expect(await f.ledger.escrowedNotBurned()).to.equal(0n);
    // OpenZeppelin ERC20 keeps _totalSupply in slot 2: Ethereum's supply below burnedOnL2.
    await ethers.provider.send("hardhat_setStorageAt", [f.addr.l1Edm, ethers.toBeHex(2, 32), ethers.toBeHex(e(399), 32)]);
    expect(await f.l1Edm.totalSupply()).to.equal(e(399));
    expect(await f.ledger.effectiveTotalSupply()).to.equal(0n);
    await ethers.provider.send("hardhat_setStorageAt", [f.addr.l1Edm, ethers.toBeHex(2, 32), ethers.toBeHex(e(401), 32)]);
    expect(await f.ledger.effectiveTotalSupply()).to.equal(e(1));
  });

  it("L1EDMBurnLedger: a report relayed after every other EDM was withdrawn equals the escrow exactly; later reports heal an undelivered one; escrowedNotBurned and effectiveTotalSupply never underflow; totalBurned <= bridged in − bridged out", async function () {
    const f = await deployBridgeFixture();
    const GASL = await f.l2Edm.MIN_REPORT_GAS_LIMIT();
    await f.fundEdmOnL2(f.alice, e(1000));
    await f.fundEdmOnL2(f.bob, e(500));
    await f.l2Edm.connect(f.alice)["burn(uint256)"](e(300));
    await f.l2Edm.reportBurned(GASL); const r1 = (await f.l2Messenger.sentCount()) - 1n; // 300, never relayed first
    await f.l2Edm.connect(f.bob)["burn(uint256)"](e(100));
    await f.l2Edm.reportBurned(GASL); const r2 = (await f.l2Messenger.sentCount()) - 1n; // 400
    // Everything that can leave leaves, and is finalized on L1 BEFORE any report arrives.
    const w1 = await f.edmOut(f.alice, e(700));
    const w2 = await f.edmOut(f.bob, e(400));
    await f.relayToL1(w1); await f.relayToL1(w2);
    expect(await f.l2Edm.totalSupply()).to.equal(0n);
    expect(await f.ledger.escrowed()).to.equal(e(400));
    // More than was burned cannot leave: the bridge burn reverts on L2.
    await expect(f.l2Bridge.connect(f.alice).bridgeERC20To(f.addr.l2Edm, f.addr.l1Edm, f.alice.address, 1n, 200_000, "0x")).to.be.reverted;
    // The later report alone brings the ledger up to date; the earlier one is then stale.
    await expect(f.relayToL1(r2)).to.emit(f.ledger, "BurnedOnL2Updated").withArgs(0, e(400));
    expect(await f.ledger.escrowedNotBurned()).to.equal(0n);
    await expect(f.relayToL1(r1)).to.emit(f.ledger, "StaleReportIgnored").withArgs(e(300), e(400));
    expect(await f.ledger.burnedOnL2()).to.equal(e(400));
    expect(await f.ledger.effectiveTotalSupply()).to.equal((await f.l1Edm.totalSupply()) - e(400));
    expect(await f.l2Edm.totalBurned()).to.equal((await f.l2Edm.totalBridgedIn()) - (await f.l2Edm.totalBridgedOut()));
    // A value that did not come from L2EDM through the messenger is refused, whoever relays.
    const forged = f.ledger.interface.encodeFunctionData("receiveTotalBurned", [e(401)]);
    await expect(f.l1Messenger.relayCrafted(f.stranger.address, f.addr.ledger, forged)).to.be.revertedWithCustomError(f.ledger, "NotL2Token");
    await expect(f.ledger.connect(f.stranger).receiveTotalBurned(e(401))).to.be.revertedWithCustomError(f.ledger, "NotMessenger");
    // Even a genuine sender cannot push the ledger above the escrow.
    await expect(f.l1Messenger.relayCrafted(f.addr.l2Edm, f.addr.ledger, forged)).to.be.revertedWithCustomError(f.ledger, "BurnedExceedsEscrow");
  });
});
