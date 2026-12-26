// Round 2 of the internal adversarial review — BurnReserve, findings L-3 and I-1, as regression
// tests: the review's proofs of concept (review-poc/round2/02) replayed, asserting that the
// attacks now FAIL.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");

const id = (s) => ethers.id(s);
const u = (n) => ethers.parseUnits(String(n), 6); // EDSD
const e = (n) => ethers.parseUnits(String(n), 18); // EDM

const HOUR = 3600;
const DAY = 86400;
const MAX_BUYBACK = u(100_000);
const WINDOW = 7 * DAY;
const PERIOD_CAP = u(250_000);
const PERIOD = 30 * DAY;
const MIN_BUYBACK = PERIOD_CAP / 64n; // 3,906.25 EDSD, exact
const MIN_EDM_PER_EDSD = e(4);
const REF = id("buyback");
const REASON = id("reason");
const MAX = ethers.MaxUint256;

describe("ROUND 2 regression — BurnReserve: the period cap", function () {
  /// Same set-up as test/economics/BurnReserveLimits.test.js: two operators, $10M in the reserve.
  async function deploy() {
    const [admin, operator, rogue, minter, holder, bridge, stranger, guardian] = await ethers.getSigners();
    const edsd = await (await ethers.getContractFactory("EDSD")).deploy(admin.address, 0);
    await edsd.connect(admin).grantRole(await edsd.CONTROLLER_ROLE(), minter.address);
    const edm = await (await ethers.getContractFactory("MockBridgedEDM")).deploy(bridge.address);
    const reserve = await (await ethers.getContractFactory("BurnReserve")).deploy(
      await edsd.getAddress(), await edm.getAddress(), admin.address, DAY, MAX_BUYBACK, WINDOW, PERIOD_CAP, PERIOD
    );
    const reserveAddr = await reserve.getAddress();
    const OPERATOR_ROLE = await reserve.OPERATOR_ROLE();
    for (const op of [operator, rogue]) {
      await reserve.connect(admin).grantRole(OPERATOR_ROLE, op.address);
      await edm.connect(op).approve(reserveAddr, MAX);
      await edsd.connect(op).approve(reserveAddr, MAX);
    }
    await reserve.connect(admin).setMinEdmPerEdsd(MIN_EDM_PER_EDSD);
    // USDvf is deployed closed (D-30): the receivers here are admitted (the operators are their own desks).
    await edsd.connect(admin).admitParticipants([reserveAddr, holder.address, operator.address, rogue.address]);
    await edsd.connect(minter).mintLocked(holder.address, id("lock"), u(10_000_000), id("wire"));
    await edsd.connect(minter).release(id("lock"), [], []);
    await edsd.connect(holder).transfer(reserveAddr, u(10_000_000));
    await edm.connect(bridge).mint(operator.address, e(100_000_000));
    return { admin, operator, rogue, stranger, guardian, edsd, edm, reserve, reserveAddr, OPERATOR_ROLE };
  }

  const open = (f, amount, who) => f.reserve.connect(who ?? f.operator).openBuyback(amount, (who ?? f.operator).address, REF);
  const cancel = (f, bid, who) => f.reserve.connect(who ?? f.operator).cancelBuyback(bid, REASON);

  it("L-3: an operator can no longer shut the reserve with 64 dust buybacks — a buyback below periodCap / 64 reverts BuybackTooSmall, so the count limit is reached only together with the cap itself", async function () {
    this.timeout(180000);
    const f = await loadFixture(deploy);
    const r = f.reserve;
    expect(await r.minBuybackAmount()).to.equal(MIN_BUYBACK);
    expect(MIN_BUYBACK * 64n).to.equal(PERIOD_CAP);

    // The attack of the review: one base unit, 64 times. Refused at the first attempt, as is
    // everything up to one base unit below the minimum.
    for (const dust of [1n, u(1), MIN_BUYBACK - 1n]) {
      await expect(open(f, dust, f.rogue)).to.be.revertedWithCustomError(r, "BuybackTooSmall").withArgs(dust, MIN_BUYBACK);
    }
    expect(await r.buybackCount()).to.equal(0n);
    expect(await r.periodAllowance()).to.equal(PERIOD_CAP);

    // The cheapest the rogue operator can do now: buybacks of the minimum size, cancelled at
    // once. Each one uses 1/64 of the cap — the period cap itself, which counts every open by
    // design — and after 63 of them the honest operator still has exactly what the cap leaves.
    for (let i = 1; i <= 63; i++) {
      await open(f, MIN_BUYBACK, f.rogue);
      await cancel(f, i, f.rogue);
    }
    expect(await r.withdrawnInPeriod()).to.equal(63n * MIN_BUYBACK);
    expect(await r.periodAllowance()).to.equal(MIN_BUYBACK);
    expect(await r.edsdOutstanding()).to.equal(0n);
    await open(f, MIN_BUYBACK); // the honest operator, 64th buyback of the period
    // Count limit and cap are reached at the same moment: 64 buybacks, the whole cap used.
    expect(await r.withdrawnInPeriod()).to.equal(PERIOD_CAP);
    expect(await r.periodAllowance()).to.equal(0n);
    await expect(open(f, MIN_BUYBACK)).to.be.revertedWithCustomError(r, "TooManyBuybacksInPeriod").withArgs(64n);
  });

  it("L-3: periodAllowance is exact — it is 0 when what is left of the cap is below the smallest buyback, and any amount from minBuybackAmount up to a non-zero allowance opens", async function () {
    const f = await loadFixture(deploy);
    const r = f.reserve;
    await open(f, u(100_000));
    await open(f, u(100_000));
    expect(await r.periodAllowance()).to.equal(u(50_000));
    await open(f, u(48_000));
    // 2,000 EDSD of the cap are left: less than the minimum buyback, so nothing can be opened.
    expect(await r.withdrawnInPeriod()).to.equal(u(248_000));
    expect(await r.periodAllowance()).to.equal(0n);
    await expect(open(f, u(2_000))).to.be.revertedWithCustomError(r, "BuybackTooSmall").withArgs(u(2_000), MIN_BUYBACK);
    await expect(open(f, MIN_BUYBACK)).to.be.revertedWithCustomError(r, "PeriodCapExceeded");

    // A fresh period: the allowance is the cap again and both ends of the range open.
    for (const bid of [1, 2, 3]) await cancel(f, bid);
    await time.increase(PERIOD + 1);
    expect(await r.periodAllowance()).to.equal(PERIOD_CAP);
    await open(f, MIN_BUYBACK);
    await r.connect(f.admin).setMaxBuybackAmount(PERIOD_CAP);
    const rest = await r.periodAllowance();
    expect(rest).to.equal(PERIOD_CAP - MIN_BUYBACK);
    await open(f, rest);
    expect(await r.periodAllowance()).to.equal(0n);
  });

  it("I-1: edsdOutstanding never exceeds periodCap even when the admin TIGHTENS window and period while buybacks are open — openBuyback reverts OutstandingAboveCap until EDSD came back", async function () {
    const f = await loadFixture(deploy);
    const r = f.reserve;
    // The operator takes the whole cap: 100k + 100k + 50k, due in 7 days.
    await open(f, u(100_000));
    await open(f, u(100_000));
    await open(f, u(50_000));
    expect(await r.edsdOutstanding()).to.equal(PERIOD_CAP);
    await expect(open(f, MIN_BUYBACK)).to.be.revertedWithCustomError(r, "PeriodCapExceeded");

    // The admin makes the limits STRICTER: deadline 1 hour, period 1 hour (cap unchanged).
    await r.connect(f.admin).setBuybackWindow(HOUR);
    await r.connect(f.admin).setPeriodLimit(PERIOD_CAP, HOUR);

    // An hour later the three open buybacks have left the period but keep their 7-day deadline.
    await time.increase(HOUR + 1);
    expect((await r.overdueBuybacks()).length).to.equal(0);
    expect(await r.withdrawnInPeriod()).to.equal(0n);
    // The period would allow the whole cap again; what is still out does not.
    expect(await r.periodAllowance()).to.equal(0n);
    for (const amount of [MIN_BUYBACK, u(50_000), u(100_000)]) {
      await expect(open(f, amount)).to.be.revertedWithCustomError(r, "OutstandingAboveCap").withArgs(PERIOD_CAP, amount, PERIOD_CAP);
    }
    expect(await r.edsdOutstanding()).to.equal(PERIOD_CAP);

    // Only EDSD that came back (a cancel) or was covered by a burn (a close) makes room, and
    // only that much.
    await cancel(f, 3);
    expect(await r.periodAllowance()).to.equal(u(50_000));
    await expect(open(f, u(50_000) + 1n)).to.be.revertedWithCustomError(r, "OutstandingAboveCap");
    await open(f, u(50_000));
    await r.connect(f.operator).closeBuyback(1, e(400_000), id("fills"));
    expect(await r.periodAllowance()).to.equal(u(100_000));
    await open(f, u(100_000));
    expect(await r.edsdOutstanding()).to.equal(PERIOD_CAP);
    expect(await r.edsdOutstanding()).to.be.lessThanOrEqual(await r.periodCap());
    await expect(open(f, MIN_BUYBACK)).to.be.revertedWithCustomError(r, "OutstandingAboveCap");
  });

  it("I-1: lowering the cap below what is out stops every open (it returns nothing); the allowance reads 0", async function () {
    const f = await loadFixture(deploy);
    const r = f.reserve;
    await open(f, u(100_000));
    await r.connect(f.admin).setMaxBuybackAmount(u(60_000));
    await r.connect(f.admin).setPeriodLimit(u(60_000), PERIOD);
    expect(await r.edsdOutstanding()).to.equal(u(100_000)); // out before the change: stays out
    expect(await r.periodAllowance()).to.equal(0n);
    await time.increase(PERIOD + 1 - 0); // the old buyback is overdue long before; cancel it first
    await cancel(f, 1);
    expect(await r.periodAllowance()).to.equal(u(60_000));
    await open(f, u(60_000));
    expect(await r.edsdOutstanding()).to.equal(await r.periodCap());
  });
});
