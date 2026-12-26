// BurnReserve: the limits on the operator added after the internal adversarial review
// (findings F1 "drain", F2 "cancel-and-reopen", F3 "EDSD pause", F8 "renounced admin").
//
// The first tests are the review's proofs of concept turned round: each attack is replayed and
// must now FAIL. The "worst case" tests quantify what a compromised operator can still do; the
// figures they assert are the ones stated in the trust note of BurnReserve.sol.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");

const id = (s) => ethers.id(s);
const u = (n) => ethers.parseUnits(String(n), 6); // EDSD
const e = (n) => ethers.parseUnits(String(n), 18); // EDM

const State = { NONE: 0, OPEN: 1, CLOSED: 2, CANCELLED: 3 };
const HOUR = 3600;
const DAY = 86400;
const ADMIN_DELAY = DAY;
const MAX_BUYBACK = u(100_000); // one buyback
const WINDOW = 7 * DAY; // deadline of a buyback
const PERIOD_CAP = u(250_000); // all buybacks opened within PERIOD
const PERIOD = 30 * DAY;
// The smallest buyback follows from the cap: periodCap / MAX_BUYBACKS_PER_PERIOD = 3,906.25 EDSD.
const MIN_BUYBACK = PERIOD_CAP / 64n;
// The price bound: EDM may cost at most 0.25 EDSD, so every EDSD must buy at least 4 EDM.
const MIN_EDM_PER_EDSD = e(4);
const BURN_CAP = e(400_000_000);
const REF = id("buyback");
const PURCHASE = id("fills");
const REASON = id("reason");
const MAX = ethers.MaxUint256;
const ADMIN_ROLE = ethers.ZeroHash;

/// Least EDM the bound asks for `edsd` EDSD: ceil(edsd × bound / 1e6).
const minEdm = (edsd, bound = MIN_EDM_PER_EDSD) => (edsd * bound + 999_999n) / 1_000_000n;

describe("BurnReserve limits (review F1, F2, F3, F8)", function () {
  async function deployBare() {
    const [admin, operator, thief, minter, holder, offRamp, treasury, bridge, stranger, guardian, newAdmin] =
      await ethers.getSigners();
    const edsd = await (await ethers.getContractFactory("EDSD")).deploy(admin.address, 0);
    await edsd.connect(admin).grantRole(await edsd.CONTROLLER_ROLE(), minter.address);
    await edsd.connect(admin).grantRole(await edsd.PAUSER_ROLE(), guardian.address);
    const edm = await (await ethers.getContractFactory("MockBridgedEDM")).deploy(bridge.address);
    const F = await ethers.getContractFactory("BurnReserve");
    const reserve = await F.deploy(
      await edsd.getAddress(), await edm.getAddress(), admin.address, ADMIN_DELAY,
      MAX_BUYBACK, WINDOW, PERIOD_CAP, PERIOD
    );
    const reserveAddr = await reserve.getAddress();
    for (const op of [operator, thief]) {
      await reserve.connect(admin).grantRole(await reserve.OPERATOR_ROLE(), op.address);
      await edm.connect(op).approve(reserveAddr, MAX);
      await edsd.connect(op).approve(reserveAddr, MAX);
    }
    await reserve.connect(admin).grantRole(await reserve.PAUSER_ROLE(), guardian.address);
    // USDvf is deployed closed (D-30): the receivers of these tests are admitted (the operators
    // are their own buyback desks here, the thief included: the limits must hold against an
    // admitted operator). `stranger` stays an outsider.
    await edsd.connect(admin).admitParticipants([reserveAddr, holder.address, operator.address, thief.address, offRamp.address, treasury.address]);
    let n = 0;
    /// Free EDSD into `to`, minted the way production does it: locked mint, release, transfer.
    const mintFree = async (to, amount) => {
      const lockId = id("lock:" + n++);
      await edsd.connect(minter).mintLocked(holder.address, lockId, amount, id("wire"));
      await edsd.connect(minter).release(lockId, [], []);
      await edsd.connect(holder).transfer(to.address ?? to, amount);
    };
    const fund = (amount) => mintFree(reserveAddr, amount);
    const mintEdm = (to, amount) => edm.connect(bridge).mint(to.address ?? to, amount);
    return {
      admin, operator, thief, minter, holder, offRamp, treasury, bridge, stranger, guardian, newAdmin,
      edsd, edm, reserve, reserveAddr, F, mintFree, fund, mintEdm,
    };
  }

  /// The reserve holds $10M, the price bound is set, and the operators hold plenty of EDM.
  async function deploy() {
    const f = await deployBare();
    await f.reserve.connect(f.admin).setMinEdmPerEdsd(MIN_EDM_PER_EDSD);
    await f.fund(u(10_000_000));
    await f.mintEdm(f.operator, e(100_000_000));
    return f;
  }

  const open = (f, amount, who) => f.reserve.connect(who ?? f.operator).openBuyback(amount, (who ?? f.operator).address, REF);
  const close = (f, bid, edmAmount, who) => f.reserve.connect(who ?? f.operator).closeBuyback(bid, edmAmount, PURCHASE);
  const cancel = (f, bid, who) => f.reserve.connect(who ?? f.operator).cancelBuyback(bid, REASON);

  // ─────────────────────────────────────────────────────────────────────────────
  describe("deployment and the admin's setters", function () {
    it("stores the period limit, starts with NO price bound, and exposes the constants", async function () {
      const f = await loadFixture(deployBare);
      const r = f.reserve;
      expect(await r.periodCap()).to.equal(PERIOD_CAP);
      expect(await r.periodLength()).to.equal(BigInt(PERIOD));
      expect(await r.maxBuybackAmount()).to.equal(MAX_BUYBACK);
      expect(await r.buybackWindow()).to.equal(BigInt(WINDOW));
      expect(await r.minEdmPerEdsd()).to.equal(0n);
      expect(await r.MIN_PERIOD()).to.equal(BigInt(HOUR));
      expect(await r.MAX_PERIOD()).to.equal(BigInt(365 * DAY));
      expect(await r.MAX_BUYBACKS_PER_PERIOD()).to.equal(64n);
      expect(await r.EDSD_UNIT()).to.equal(1_000_000n);
      expect(await r.withdrawnInPeriod()).to.equal(0n);
      expect(await r.periodAllowance()).to.equal(PERIOD_CAP);
      expect(await r.minBuybackAmount()).to.equal(MIN_BUYBACK);
      expect(MIN_BUYBACK * 64n).to.equal(PERIOD_CAP);
      expect(await r.MAX_DEFAULT_ADMIN_DELAY()).to.equal(BigInt(30 * DAY));
      await expect(r.deploymentTransaction()).to.emit(r, "PeriodLimitSet").withArgs(0n, 0n, PERIOD_CAP, PERIOD);
    });

    it("the constructor refuses a zero cap, a period outside 1 hour … 365 days, a buyback above the cap and a deadline beyond the period", async function () {
      const f = await loadFixture(deployBare);
      const F = f.F;
      const a = [await f.edsd.getAddress(), await f.edm.getAddress(), f.admin.address, 0];
      await expect(F.deploy(...a, MAX_BUYBACK, WINDOW, 0, PERIOD)).to.be.revertedWithCustomError(F, "ZeroAmount");
      for (const p of [0, HOUR - 1, 365 * DAY + 1]) {
        await expect(F.deploy(...a, MAX_BUYBACK, HOUR, PERIOD_CAP, p))
          .to.be.revertedWithCustomError(F, "InvalidPeriod").withArgs(p, HOUR, 365 * DAY);
      }
      await expect(F.deploy(...a, PERIOD_CAP + 1n, WINDOW, PERIOD_CAP, PERIOD))
        .to.be.revertedWithCustomError(F, "MaxBuybackAbovePeriodCap").withArgs(PERIOD_CAP + 1n, PERIOD_CAP);
      await expect(F.deploy(...a, MAX_BUYBACK, 8 * DAY, PERIOD_CAP, 7 * DAY))
        .to.be.revertedWithCustomError(F, "WindowLongerThanPeriod").withArgs(8 * DAY, 7 * DAY);
      // The edges deploy: one buyback == the cap, deadline == the period.
      const edge = await F.deploy(...a, PERIOD_CAP, 7 * DAY, PERIOD_CAP, 7 * DAY);
      expect(await edge.maxBuybackAmount()).to.equal(await edge.periodCap());
      expect(await edge.buybackWindow()).to.equal(await edge.periodLength());
    });

    it("setPeriodLimit: admin only, bounded, keeps maxBuybackAmount <= cap and window <= period, and emits", async function () {
      const f = await loadFixture(deploy);
      const r = f.reserve;
      for (const who of [f.operator, f.stranger, f.guardian]) {
        await expect(r.connect(who).setPeriodLimit(PERIOD_CAP, PERIOD))
          .to.be.revertedWithCustomError(r, "AccessControlUnauthorizedAccount").withArgs(who.address, ADMIN_ROLE);
      }
      const admin = r.connect(f.admin);
      await expect(admin.setPeriodLimit(0, PERIOD)).to.be.revertedWithCustomError(r, "ZeroAmount");
      await expect(admin.setPeriodLimit(PERIOD_CAP, HOUR - 1)).to.be.revertedWithCustomError(r, "InvalidPeriod");
      await expect(admin.setPeriodLimit(PERIOD_CAP, 365 * DAY + 1)).to.be.revertedWithCustomError(r, "InvalidPeriod");
      await expect(admin.setPeriodLimit(MAX_BUYBACK - 1n, PERIOD))
        .to.be.revertedWithCustomError(r, "MaxBuybackAbovePeriodCap").withArgs(MAX_BUYBACK, MAX_BUYBACK - 1n);
      await expect(admin.setPeriodLimit(PERIOD_CAP, WINDOW - 1))
        .to.be.revertedWithCustomError(r, "WindowLongerThanPeriod").withArgs(WINDOW, WINDOW - 1);
      await expect(admin.setPeriodLimit(MAX_BUYBACK, WINDOW))
        .to.emit(r, "PeriodLimitSet").withArgs(PERIOD_CAP, PERIOD, MAX_BUYBACK, WINDOW);
      expect(await r.periodCap()).to.equal(MAX_BUYBACK);
      expect(await r.periodLength()).to.equal(BigInt(WINDOW));
      // The smallest buyback follows the cap, rounded up.
      expect(await r.minBuybackAmount()).to.equal(MAX_BUYBACK / 64n);
      await admin.setPeriodLimit(MAX_BUYBACK + 1n, WINDOW);
      expect(await r.minBuybackAmount()).to.equal(MAX_BUYBACK / 64n + 1n);
    });

    it("setMaxBuybackAmount can never pass the period cap; setBuybackWindow can never pass the period", async function () {
      const f = await loadFixture(deploy);
      const admin = f.reserve.connect(f.admin);
      await expect(admin.setMaxBuybackAmount(PERIOD_CAP + 1n))
        .to.be.revertedWithCustomError(f.reserve, "MaxBuybackAbovePeriodCap").withArgs(PERIOD_CAP + 1n, PERIOD_CAP);
      await admin.setMaxBuybackAmount(PERIOD_CAP); // exactly the cap is allowed
      await expect(admin.setBuybackWindow(PERIOD + 1))
        .to.be.revertedWithCustomError(f.reserve, "WindowLongerThanPeriod").withArgs(PERIOD + 1, PERIOD);
      await admin.setBuybackWindow(PERIOD);
      // to raise the single-buyback bound further the admin must raise the cap first
      await admin.setPeriodLimit(PERIOD_CAP * 2n, PERIOD);
      await admin.setMaxBuybackAmount(PERIOD_CAP + 1n);
    });

    it("setMinEdmPerEdsd: admin only, never zero, emits; minEdmFor rounds up", async function () {
      const f = await loadFixture(deployBare);
      const r = f.reserve;
      for (const who of [f.operator, f.thief, f.stranger]) {
        await expect(r.connect(who).setMinEdmPerEdsd(MIN_EDM_PER_EDSD))
          .to.be.revertedWithCustomError(r, "AccessControlUnauthorizedAccount").withArgs(who.address, ADMIN_ROLE);
      }
      await expect(r.connect(f.admin).setMinEdmPerEdsd(0)).to.be.revertedWithCustomError(r, "ZeroAmount");
      await expect(r.connect(f.admin).setMinEdmPerEdsd(MIN_EDM_PER_EDSD))
        .to.emit(r, "MinEdmPerEdsdSet").withArgs(0n, MIN_EDM_PER_EDSD);
      expect(await r.minEdmPerEdsd()).to.equal(MIN_EDM_PER_EDSD);
      expect(await r.minEdmFor(u(1))).to.equal(e(4));
      expect(await r.minEdmFor(1n)).to.equal(e(4) / 1_000_000n);
      await r.connect(f.admin).setMinEdmPerEdsd(1_500_001n); // 1.500001 wei of EDM per EDSD unit
      expect(await r.minEdmFor(1n)).to.equal(2n); // rounded UP
      expect(await r.minEdmFor(3n)).to.equal(5n); // 4.500003 → 5
      await expect(r.connect(f.admin).setMinEdmPerEdsd(0)).to.be.revertedWithCustomError(r, "ZeroAmount"); // cannot be removed
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("the price bound (F1)", function () {
    it("no bound set ⇒ no buyback can be opened; setting it is what enables buybacks", async function () {
      const f = await loadFixture(deployBare);
      await f.fund(u(1_000_000));
      for (const amount of [1n, u(1), MAX_BUYBACK]) {
        await expect(open(f, amount)).to.be.revertedWithCustomError(f.reserve, "PriceBoundNotSet");
      }
      expect(await f.reserve.totalEdsdWithdrawn()).to.equal(0n);
      await f.reserve.connect(f.admin).setMinEdmPerEdsd(MIN_EDM_PER_EDSD);
      await open(f, MAX_BUYBACK);
      expect(await f.reserve.edsdOutstanding()).to.equal(MAX_BUYBACK);
    });

    it("a close below the bound reverts and changes nothing; exactly at the bound it succeeds", async function () {
      const f = await loadFixture(deploy);
      await open(f, MAX_BUYBACK);
      const need = minEdm(MAX_BUYBACK);
      expect(need).to.equal(e(400_000));
      expect(await f.reserve.minEdmFor(MAX_BUYBACK)).to.equal(need);
      for (const edm of [1n, e(1), need / 2n, need - 1n]) {
        await expect(close(f, 1, edm))
          .to.be.revertedWithCustomError(f.reserve, "PriceAboveBound").withArgs(edm, need);
      }
      expect(Number((await f.reserve.getBuyback(1)).state)).to.equal(State.OPEN);
      expect(await f.reserve.totalEdmBurned()).to.equal(0n);
      expect(await f.reserve.totalEdsdCovered()).to.equal(0n);

      const tx = await close(f, 1, need);
      await expect(tx).to.emit(f.reserve, "BuybackClosed")
        .withArgs(1n, f.operator.address, MAX_BUYBACK, need, need, e("0.25"), PURCHASE, false, false);
      await expect(tx).to.changeTokenBalance(f.edm, f.operator, -need);
      const b = await f.reserve.getBuyback(1);
      expect(b.edsdCovered).to.equal(MAX_BUYBACK);
      expect(b.priceE18).to.equal(e("0.25")); // exactly the maximum price
    });

    it("the bound is exact for dust and odd amounts (rounding never favours the operator)", async function () {
      const f = await loadFixture(deploy);
      await f.reserve.connect(f.admin).setMinEdmPerEdsd(3_333_333_333_333_333_333n); // 3.33… EDM per EDSD
      // Dust cannot be a buyback (it is below minBuybackAmount), but the bound is defined for
      // every amount and never rounds in the operator's favour.
      for (const dust of [1n, 2n, 7n, 999_999n, u(1) + 1n]) {
        const need = minEdm(dust, 3_333_333_333_333_333_333n);
        expect(await f.reserve.minEdmFor(dust)).to.equal(need);
        expect(need * 1_000_000n >= dust * 3_333_333_333_333_333_333n).to.equal(true);
        await expect(open(f, dust)).to.be.revertedWithCustomError(f.reserve, "BuybackTooSmall").withArgs(dust, MIN_BUYBACK);
      }
      let bid = 0n;
      for (const amount of [MIN_BUYBACK, MIN_BUYBACK + 1n, MIN_BUYBACK + 7n, u(4000) + 999_999n, u(12_345) + 678n, u(99_999) + 1n]) {
        await open(f, amount);
        bid += 1n;
        const need = minEdm(amount, 3_333_333_333_333_333_333n);
        expect(await f.reserve.minEdmFor(amount)).to.equal(need);
        // what is delivered is worth at least the bound: need × 1e6 >= amount × bound
        expect(need * 1_000_000n >= amount * 3_333_333_333_333_333_333n).to.equal(true);
        await expect(close(f, bid, need - 1n)).to.be.revertedWithCustomError(f.reserve, "PriceAboveBound");
        await close(f, bid, need);
      }
    });

    it("the bound in force AT THE CLOSE applies: the admin can tighten or loosen it for open buybacks, the operator cannot", async function () {
      const f = await loadFixture(deploy);
      await open(f, u(4000));
      await open(f, u(4000));
      await f.reserve.connect(f.admin).setMinEdmPerEdsd(e(8)); // EDM got cheaper: ask for more
      await expect(close(f, 1, e(16_000)))
        .to.be.revertedWithCustomError(f.reserve, "PriceAboveBound").withArgs(e(16_000), e(32_000));
      await close(f, 1, e(32_000));
      await f.reserve.connect(f.admin).setMinEdmPerEdsd(e(2)); // EDM got dearer: the admin lets it close
      await close(f, 2, e(8000));
      await expect(f.reserve.connect(f.operator).setMinEdmPerEdsd(1n))
        .to.be.revertedWithCustomError(f.reserve, "AccessControlUnauthorizedAccount");
    });

    it("regression (review F1, was HIGH): the reserve can no longer be drained for a few wei of EDM", async function () {
      const f = await loadFixture(deploy); // $10M in the reserve
      const TOTAL = await f.edsd.balanceOf(f.reserveAddr);
      await f.mintEdm(f.thief, 10n); // all the EDM the thief ever owns: 10 wei
      const t0 = await time.latest();

      // The review's loop: open the maximum, "close" it with 1 wei, repeat.
      let opened = 0n;
      for (let i = 0; i < 10; i++) {
        const tx = open(f, MAX_BUYBACK, f.thief);
        if (opened + MAX_BUYBACK > PERIOD_CAP) {
          await expect(tx).to.be.revertedWithCustomError(f.reserve, "PeriodCapExceeded")
            .withArgs(opened, MAX_BUYBACK, PERIOD_CAP);
          continue;
        }
        await tx;
        opened += MAX_BUYBACK;
        const bid = await f.reserve.buybackCount();
        // 1 wei, all 10 wei, anything the thief has: every close is refused.
        await expect(close(f, bid, 1n, f.thief))
          .to.be.revertedWithCustomError(f.reserve, "PriceAboveBound").withArgs(1n, minEdm(MAX_BUYBACK));
        await expect(close(f, bid, 10n, f.thief)).to.be.revertedWithCustomError(f.reserve, "PriceAboveBound");
      }
      // What the attack got: 2 buybacks ($200k of the $250k period cap), not $10M …
      expect(opened).to.equal(u(200_000));
      expect(await f.edsd.balanceOf(f.thief.address)).to.equal(u(200_000));
      expect(await f.edsd.balanceOf(f.reserveAddr)).to.equal(TOTAL - u(200_000));
      // … and none of it is "covered": the contract shows all of it as outstanding.
      expect(await f.reserve.totalEdsdCovered()).to.equal(0n);
      expect(await f.reserve.totalEdmBurned()).to.equal(0n);
      expect(await f.reserve.edsdOutstanding()).to.equal(u(200_000));
      expect((await f.reserve.openBuybacks()).length).to.equal(2);
      expect((await time.latest()) - t0).to.be.lessThan(HOUR);
    });

    it("regression (review F1, second PoC): a 1-wei close no longer lifts the overdue lock", async function () {
      const f = await loadFixture(deploy);
      await f.mintEdm(f.thief, 2n);
      await open(f, MAX_BUYBACK, f.thief); // id 1
      await time.increase(WINDOW + 1);
      await expect(open(f, MAX_BUYBACK, f.thief)).to.be.revertedWithCustomError(f.reserve, "BuybackOverdue").withArgs(1n);
      await expect(close(f, 1, 1n, f.thief)).to.be.revertedWithCustomError(f.reserve, "PriceAboveBound");
      await expect(open(f, MAX_BUYBACK, f.thief)).to.be.revertedWithCustomError(f.reserve, "BuybackOverdue").withArgs(1n);
      await expect(open(f, MIN_BUYBACK, f.operator)).to.be.revertedWithCustomError(f.reserve, "BuybackOverdue").withArgs(1n);
      expect(await f.edsd.balanceOf(f.thief.address)).to.equal(MAX_BUYBACK); // one buyback, and it is visibly overdue
      expect(await f.reserve.edsdOverdue()).to.equal(MAX_BUYBACK);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("the period cap (F1, F2)", function () {
    it("counts every buyback when it is OPENED; exactly the cap fits, one unit more does not", async function () {
      const f = await loadFixture(deploy);
      await open(f, MAX_BUYBACK);
      await open(f, MAX_BUYBACK);
      expect(await f.reserve.withdrawnInPeriod()).to.equal(u(200_000));
      expect(await f.reserve.periodAllowance()).to.equal(u(50_000));
      await expect(open(f, u(50_000) + 1n))
        .to.be.revertedWithCustomError(f.reserve, "PeriodCapExceeded").withArgs(u(200_000), u(50_000) + 1n, PERIOD_CAP);
      await open(f, u(50_000));
      expect(await f.reserve.withdrawnInPeriod()).to.equal(PERIOD_CAP);
      expect(await f.reserve.periodAllowance()).to.equal(0n);
      await expect(open(f, MIN_BUYBACK))
        .to.be.revertedWithCustomError(f.reserve, "PeriodCapExceeded").withArgs(PERIOD_CAP, MIN_BUYBACK, PERIOD_CAP);
      // (anything smaller is not a buyback at all)
      await expect(open(f, 1n)).to.be.revertedWithCustomError(f.reserve, "BuybackTooSmall").withArgs(1n, MIN_BUYBACK);
    });

    it("periodAllowance is exact: what is left of the cap, and 0 when that is less than the smallest buyback", async function () {
      const f = await loadFixture(deploy);
      await open(f, MAX_BUYBACK);
      await open(f, MAX_BUYBACK);
      await open(f, u(50_000) - MIN_BUYBACK); // exactly one minimum buyback is left
      expect(await f.reserve.periodAllowance()).to.equal(MIN_BUYBACK);
      await cancel(f, 3);
      await open(f, MIN_BUYBACK);
      expect(await f.reserve.withdrawnInPeriod()).to.equal(PERIOD_CAP);
      expect(await f.reserve.periodAllowance()).to.equal(0n);
      // A new period; this time 1 unit less than a minimum buyback is left: nothing can use it.
      for (const bid of [1, 2, 4]) await cancel(f, bid);
      await time.increase(PERIOD + 1);
      expect(await f.reserve.periodAllowance()).to.equal(PERIOD_CAP);
      await open(f, MAX_BUYBACK);
      await open(f, MAX_BUYBACK);
      await open(f, u(50_000) - MIN_BUYBACK + 1n);
      expect(await f.reserve.withdrawnInPeriod()).to.equal(PERIOD_CAP - MIN_BUYBACK + 1n);
      expect(await f.reserve.periodAllowance()).to.equal(0n);
      await expect(open(f, MIN_BUYBACK - 1n))
        .to.be.revertedWithCustomError(f.reserve, "BuybackTooSmall").withArgs(MIN_BUYBACK - 1n, MIN_BUYBACK);
      await expect(open(f, MIN_BUYBACK)).to.be.revertedWithCustomError(f.reserve, "PeriodCapExceeded");
    });

    it("closing or cancelling gives nothing back within the period", async function () {
      const f = await loadFixture(deploy);
      await open(f, MAX_BUYBACK); // 1
      await open(f, MAX_BUYBACK); // 2
      await open(f, u(50_000)); // 3: the cap is used up
      await close(f, 1, minEdm(MAX_BUYBACK));
      await cancel(f, 2);
      await cancel(f, 3);
      expect(await f.reserve.edsdOutstanding()).to.equal(0n);
      expect(await f.reserve.withdrawnInPeriod()).to.equal(PERIOD_CAP); // unchanged
      await expect(open(f, MIN_BUYBACK)).to.be.revertedWithCustomError(f.reserve, "PeriodCapExceeded");
      await time.increase(PERIOD / 2);
      await expect(open(f, MIN_BUYBACK)).to.be.revertedWithCustomError(f.reserve, "PeriodCapExceeded");
    });

    it("the period rolls: a buyback stops counting one second after it is `periodLength` old, not before", async function () {
      const f = await loadFixture(deploy);
      await open(f, MAX_BUYBACK); // 1
      const t1 = Number((await f.reserve.getBuyback(1)).openedAt);
      await cancel(f, 1); // (before its deadline; it keeps counting all the same)
      await time.increase(10 * DAY);
      await open(f, MAX_BUYBACK); // 2
      const t2 = Number((await f.reserve.getBuyback(2)).openedAt);
      await open(f, u(50_000)); // 3
      for (const bid of [2, 3]) await cancel(f, bid);

      // Exactly `periodLength` after the first: it still counts. (The explicit gas limit skips
      // the gas estimate, so the refused transaction is really mined, at exactly that second.)
      await time.setNextBlockTimestamp(t1 + PERIOD);
      await expect(f.reserve.connect(f.operator).openBuyback(MIN_BUYBACK, f.operator.address, REF, { gasLimit: 1_000_000 }))
        .to.be.revertedWithCustomError(f.reserve, "PeriodCapExceeded").withArgs(PERIOD_CAP, MIN_BUYBACK, PERIOD_CAP);
      expect(await time.latest()).to.equal(t1 + PERIOD);
      // One second later the first has left the window, and only the first.
      await time.setNextBlockTimestamp(t1 + PERIOD + 1);
      await open(f, MAX_BUYBACK); // 4
      expect(Number((await f.reserve.getBuyback(4)).openedAt)).to.equal(t1 + PERIOD + 1);
      expect(await f.reserve.withdrawnInPeriod()).to.equal(PERIOD_CAP); // 2, 3 and 4
      expect(await f.reserve.periodAllowance()).to.equal(0n);
      await expect(open(f, MIN_BUYBACK)).to.be.revertedWithCustomError(f.reserve, "PeriodCapExceeded");
      await cancel(f, 4);
      // After the second and third have aged out too, only the fourth counts.
      await time.increaseTo(t2 + PERIOD + 60);
      expect(await f.reserve.withdrawnInPeriod()).to.equal(MAX_BUYBACK);
      expect(await f.reserve.periodAllowance()).to.equal(PERIOD_CAP - MAX_BUYBACK);
    });

    it("regression (review F2): cancel-and-reopen can no longer keep EDSD out of the reserve past its deadline", async function () {
      const f = await loadFixture(deploy);
      // The review's rolling: take as much as possible, and just before the deadline cancel each
      // buyback and reopen it at once, for ever.
      const ids = [];
      for (const amount of [MAX_BUYBACK, MAX_BUYBACK, u(50_000)]) {
        await open(f, amount, f.thief);
        ids.push(await f.reserve.buybackCount());
      }
      expect(await f.edsd.balanceOf(f.thief.address)).to.equal(PERIOD_CAP);
      await time.increase(WINDOW - 600);
      for (const bid of ids) {
        const amount = (await f.reserve.getBuyback(bid)).edsdAmount;
        await cancel(f, bid, f.thief); // the EDSD is back …
        await expect(open(f, amount, f.thief)) // … and cannot leave again
          .to.be.revertedWithCustomError(f.reserve, "PeriodCapExceeded");
        await expect(open(f, MIN_BUYBACK, f.thief)).to.be.revertedWithCustomError(f.reserve, "PeriodCapExceeded");
      }
      expect(await f.edsd.balanceOf(f.thief.address)).to.equal(0n);
      expect(await f.reserve.edsdOutstanding()).to.equal(0n);
      // Nothing can be taken again before the first opens are a whole period old.
      await time.increase(PERIOD - WINDOW - 600);
      await expect(open(f, MIN_BUYBACK, f.thief)).to.be.revertedWithCustomError(f.reserve, "PeriodCapExceeded");
      // Not rolling means going overdue instead, which locks every operator out.
      await time.increase(1300);
      await open(f, MAX_BUYBACK, f.thief);
      const last = await f.reserve.buybackCount();
      await time.increase(WINDOW + 1);
      await expect(open(f, MIN_BUYBACK, f.operator)).to.be.revertedWithCustomError(f.reserve, "BuybackOverdue").withArgs(last);
    });

    it("a new period limit looks back: buybacks already opened count against it", async function () {
      const f = await loadFixture(deploy);
      await open(f, MAX_BUYBACK);
      await cancel(f, 1);
      await f.reserve.connect(f.admin).setPeriodLimit(MAX_BUYBACK, PERIOD);
      const min = MAX_BUYBACK / 64n; // the smallest buyback under the new cap
      expect(await f.reserve.minBuybackAmount()).to.equal(min);
      await expect(open(f, min)).to.be.revertedWithCustomError(f.reserve, "PeriodCapExceeded").withArgs(MAX_BUYBACK, min, MAX_BUYBACK);
      expect(await f.reserve.periodAllowance()).to.equal(0n);
      await f.reserve.connect(f.admin).setPeriodLimit(MAX_BUYBACK * 2n, PERIOD);
      await open(f, MAX_BUYBACK);
    });

    it("at most MAX_BUYBACKS_PER_PERIOD buybacks are opened within one period — and since none is smaller than periodCap / 64, the count is reached only together with the cap (no dust lock-out)", async function () {
      this.timeout(120000);
      const f = await loadFixture(deploy);
      // "However small" is over: one base unit, one EDSD, one unit below the minimum are refused.
      for (const dust of [1n, u(1), MIN_BUYBACK - 1n]) {
        await expect(open(f, dust)).to.be.revertedWithCustomError(f.reserve, "BuybackTooSmall").withArgs(dust, MIN_BUYBACK);
      }
      expect(await f.reserve.buybackCount()).to.equal(0n);
      // 63 buybacks of the smallest size, each cancelled at once: the reserve is still open for
      // exactly what the cap leaves.
      for (let i = 1; i <= 63; i++) {
        await open(f, MIN_BUYBACK);
        await cancel(f, i);
      }
      expect(await f.reserve.withdrawnInPeriod()).to.equal(63n * MIN_BUYBACK);
      expect(await f.reserve.periodAllowance()).to.equal(MIN_BUYBACK);
      await open(f, MIN_BUYBACK); // the 64th uses up count and cap together
      await cancel(f, 64);
      expect(await f.reserve.withdrawnInPeriod()).to.equal(PERIOD_CAP);
      expect(await f.reserve.periodAllowance()).to.equal(0n);
      await expect(open(f, MIN_BUYBACK)).to.be.revertedWithCustomError(f.reserve, "TooManyBuybacksInPeriod").withArgs(64n);
      // The count binds on its own only when the admin RAISES the cap after such a run: the sum
      // would allow more, the count does not.
      await f.reserve.connect(f.admin).setPeriodLimit(PERIOD_CAP * 2n, PERIOD);
      expect(await f.reserve.minBuybackAmount()).to.equal(MIN_BUYBACK * 2n);
      expect(await f.reserve.periodAllowance()).to.equal(0n);
      await expect(open(f, MAX_BUYBACK)).to.be.revertedWithCustomError(f.reserve, "TooManyBuybacksInPeriod").withArgs(64n);
      await f.reserve.connect(f.admin).setPeriodLimit(PERIOD_CAP, PERIOD);
      await time.increase(PERIOD + 1);
      await open(f, MIN_BUYBACK);
      expect(await f.reserve.withdrawnInPeriod()).to.equal(MIN_BUYBACK);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("worst case for a compromised operator (the figures of the trust note)", function () {
    it("trading at the worst allowed price: per period at most `periodCap` leaves, and each EDSD kept costs the full bound in burned EDM", async function () {
      this.timeout(300000);
      const f = await loadFixture(deploy);
      await f.mintEdm(f.thief, e(100_000_000));
      const r = f.reserve;
      const edmBefore = await f.edm.balanceOf(f.thief.address);
      const log = []; // [openedAt, amount] of every successful open

      // A greedy thief, for three and a half periods: at every step it tries to take the maximum,
      // then smaller amounts; closes what it holds at EXACTLY the bound (never a wei more); and
      // also tries the tricks of the review (1-wei close, cancel-and-reopen).
      const t0 = await time.latest();
      const end = t0 + Math.floor(3.5 * PERIOD);
      const held = [];
      while ((await time.latest()) < end) {
        for (const amount of [MAX_BUYBACK, u(50_000), u(10_000), MIN_BUYBACK]) {
          for (;;) {
            const allowance = await r.periodAllowance();
            const tx = open(f, amount, f.thief);
            if (amount > allowance) {
              await expect(tx).to.be.reverted; // PeriodCapExceeded / OutstandingAboveCap (or TooManyOpenBuybacks / TooManyBuybacksInPeriod)
              break;
            }
            if ((await r.openBuybacks()).length >= 8) {
              await expect(tx).to.be.revertedWithCustomError(r, "TooManyOpenBuybacks");
              break;
            }
            await tx;
            const bid = await r.buybackCount();
            log.push([Number((await r.getBuyback(bid)).openedAt), amount]);
            held.push([bid, amount]);
          }
        }
        while (held.length) {
          const [bid, amount] = held.pop();
          await expect(close(f, bid, 1n, f.thief)).to.be.revertedWithCustomError(r, "PriceAboveBound");
          await expect(close(f, bid, minEdm(amount) - 1n, f.thief)).to.be.revertedWithCustomError(r, "PriceAboveBound");
          await close(f, bid, minEdm(amount), f.thief);
        }
        // outstanding never passes the cap, at any point
        expect((await r.edsdOutstanding()) <= PERIOD_CAP).to.equal(true);
        expect((await r.withdrawnInPeriod()) <= PERIOD_CAP).to.equal(true);
        await time.increase(3 * DAY + 4321);
      }

      // 1. In EVERY span of PERIOD seconds (each one starting at an open) at most the cap left.
      let worst = 0n;
      for (const [start] of log) {
        let sum = 0n;
        for (const [t, amount] of log) if (t >= start && t <= start + PERIOD) sum += amount;
        if (sum > worst) worst = sum;
      }
      expect(worst <= PERIOD_CAP).to.equal(true);
      expect(worst).to.equal(PERIOD_CAP); // and the thief really did reach the cap
      // 2. Over the whole run: at most 4 full caps in 3.5 periods (the first is available at once).
      const taken = await f.edsd.balanceOf(f.thief.address);
      expect(taken).to.equal(await r.totalEdsdCovered());
      expect(taken <= PERIOD_CAP * 4n).to.equal(true);
      expect(taken >= PERIOD_CAP * 3n).to.equal(true);
      // 3. Every EDSD it kept was paid for at the bound: 4 EDM burned per EDSD, to the wei.
      const burned = await r.totalEdmBurned();
      expect(edmBefore - (await f.edm.balanceOf(f.thief.address))).to.equal(burned);
      expect(burned >= (taken * MIN_EDM_PER_EDSD) / 1_000_000n).to.equal(true);
      expect(await r.edsdOutstanding()).to.equal(0n);
      // So the gain is the gap between bound and market on `taken`: with EDM really worth 0.20
      // EDSD (5 EDM per EDSD) the thief spent 0.20 × 4 = 0.80 EDSD of EDM per EDSD taken and
      // gained 20% of at most the period cap per period. With the market AT the bound, nothing.
      console.log(
        `        worst case, price: ${ethers.formatUnits(taken, 6)} EDSD taken in 3.5 periods ` +
          `(cap ${ethers.formatUnits(PERIOD_CAP, 6)} per period) for ${ethers.formatUnits(burned, 18)} EDM burned`
      );
    });

    it("not coming back: the operator walks away with at most `periodCap`, once, and the reserve then stays shut", async function () {
      const f = await loadFixture(deploy); // $10M in the reserve
      const r = f.reserve;
      // Take everything the limits allow and disappear.
      for (const amount of [MAX_BUYBACK, MAX_BUYBACK, u(50_000)]) await open(f, amount, f.thief);
      for (const amount of [MAX_BUYBACK, u(50_000), MIN_BUYBACK]) {
        await expect(open(f, amount, f.thief)).to.be.revertedWithCustomError(r, "PeriodCapExceeded");
      }
      expect(await f.edsd.balanceOf(f.thief.address)).to.equal(PERIOD_CAP);
      expect(await r.edsdOutstanding()).to.equal(PERIOD_CAP);
      // Before the cap frees up again (PERIOD) every one of its buybacks is overdue (WINDOW <= PERIOD):
      await time.increase(WINDOW + 1);
      expect(await r.edsdOverdue()).to.equal(PERIOD_CAP);
      // … so nothing more can be taken, by anybody, however long they wait.
      for (const wait of [0, PERIOD, 10 * PERIOD]) {
        if (wait > 0) await time.increase(wait);
        for (const who of [f.thief, f.operator]) {
          await expect(open(f, MIN_BUYBACK, who)).to.be.revertedWithCustomError(r, "BuybackOverdue").withArgs(1n);
        }
      }
      expect(await f.edsd.balanceOf(f.thief.address)).to.equal(PERIOD_CAP); // 2.5% of the reserve, not all of it
      expect(await f.edsd.balanceOf(f.reserveAddr)).to.equal(u(10_000_000) - PERIOD_CAP);
      expect(await r.edsdOutstanding()).to.equal(PERIOD_CAP); // and it is on the books as missing
      // The reserve reopens only when that EDSD is brought back (or covered at the bound) by an operator.
      await f.mintFree(f.operator, PERIOD_CAP);
      for (const bid of [1, 2, 3]) await cancel(f, bid, f.operator);
      await open(f, MIN_BUYBACK, f.operator);
    });

    it("outstanding <= periodCap, limits unchanged: with the deadline equal to the period the cap and the overdue lock hand over without a gap", async function () {
      const f = await loadFixture(deploy);
      // deadline == period, the loosest setting allowed
      await f.reserve.connect(f.admin).setPeriodLimit(PERIOD_CAP, WINDOW);
      await open(f, MAX_BUYBACK, f.thief);
      const t1 = Number((await f.reserve.getBuyback(1)).openedAt);
      await time.increase(DAY);
      await open(f, MAX_BUYBACK, f.thief);
      await open(f, u(50_000), f.thief);
      // At exactly t1 + WINDOW the first is still on time AND still inside the period: no room.
      await time.setNextBlockTimestamp(t1 + WINDOW);
      await expect(open(f, MIN_BUYBACK, f.thief)).to.be.revertedWithCustomError(f.reserve, "PeriodCapExceeded");
      // One second later it has left the period, but it is overdue: still nothing.
      await time.setNextBlockTimestamp(t1 + WINDOW + 1);
      await expect(open(f, MIN_BUYBACK, f.thief)).to.be.revertedWithCustomError(f.reserve, "BuybackOverdue").withArgs(1n);
      expect(await f.reserve.edsdOutstanding()).to.equal(PERIOD_CAP);
    });

    it("outstanding <= periodCap, limits CHANGED: when the admin shortens window and period under open buybacks, openBuyback itself refuses what would put more than the cap out (OutstandingAboveCap)", async function () {
      const f = await loadFixture(deploy);
      const r = f.reserve;
      for (const amount of [MAX_BUYBACK, MAX_BUYBACK, u(50_000)]) await open(f, amount, f.thief); // due in 7 days
      await r.connect(f.admin).setBuybackWindow(HOUR);
      await r.connect(f.admin).setPeriodLimit(PERIOD_CAP, HOUR);
      await time.increase(HOUR + 1);
      // The three buybacks have left the (now one-hour) period and are not overdue …
      expect(await r.withdrawnInPeriod()).to.equal(0n);
      expect(await r.overdueBuybacks()).to.deep.equal([]);
      // … but their EDSD is still out: no room, and the allowance says so.
      expect(await r.periodAllowance()).to.equal(0n);
      for (const amount of [MIN_BUYBACK, u(50_000), MAX_BUYBACK]) {
        await expect(open(f, amount, f.thief))
          .to.be.revertedWithCustomError(r, "OutstandingAboveCap").withArgs(PERIOD_CAP, amount, PERIOD_CAP);
      }
      // Only EDSD that came back makes room, and only that much.
      await cancel(f, 3, f.thief);
      expect(await r.periodAllowance()).to.equal(u(50_000));
      await expect(open(f, u(50_000) + 1n, f.thief))
        .to.be.revertedWithCustomError(r, "OutstandingAboveCap").withArgs(u(200_000), u(50_000) + 1n, PERIOD_CAP);
      await open(f, u(50_000), f.thief);
      expect(await r.edsdOutstanding()).to.equal(PERIOD_CAP);
      // Lowering the cap below what is out returns nothing; it only stops every open.
      await r.connect(f.admin).setMaxBuybackAmount(u(100_000));
      await r.connect(f.admin).setPeriodLimit(u(100_000), HOUR);
      expect(await r.edsdOutstanding()).to.equal(PERIOD_CAP);
      expect(await r.periodAllowance()).to.equal(0n);
      await expect(open(f, u(50_000), f.thief)).to.be.revertedWithCustomError(r, "OutstandingAboveCap");
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("the close that reaches BURN_CAP covers only what it burns", function () {
    /// 1 EDM of burn capacity is left; the operator holds one open buyback of 4,000 EDSD.
    async function oneEdmLeft() {
      const f = await deploy();
      await f.mintEdm(f.reserveAddr, BURN_CAP - e(1));
      await f.reserve.connect(f.stranger).burnStray();
      expect(await f.reserve.remainingBurnCapacity()).to.equal(e(1));
      await open(f, u(4000));
      return f;
    }

    it("the EDSD is covered pro rata and the rest is pulled back in the same call", async function () {
      const f = await loadFixture(oneEdmLeft);
      const r = f.reserve;
      // 4,000 EDSD bought 16,000 EDM (the bound); only 1 EDM still fits under the cap.
      expect(await r.connect(f.operator).closeBuyback.staticCall(1, e(16_000), PURCHASE)).to.equal(e(1));
      const tx = await close(f, 1, e(16_000));
      const covered = u(4000) / 16_000n; // 0.25 EDSD for the 1 EDM burned
      await expect(tx).to.emit(r, "BuybackClosed")
        .withArgs(1n, f.operator.address, covered, e(16_000), e(1), e("0.25"), PURCHASE, false, false);
      await expect(tx).to.emit(r, "SupplyFloorReached").withArgs(1n, e(1), e(15_999), BURN_CAP);
      await expect(tx).to.emit(r, "BuybackRemainderReturned").withArgs(1n, f.operator.address, u(4000) - covered);
      await expect(tx).to.changeTokenBalance(f.edm, f.operator, -e(1));
      await expect(tx).to.changeTokenBalances(f.edsd, [f.operator, r], [-(u(4000) - covered), u(4000) - covered]);
      const b = await r.getBuyback(1);
      expect(Number(b.state)).to.equal(State.CLOSED);
      expect([b.edsdAmount, b.edsdCovered, b.edmBought, b.edmBurned]).to.deep.equal([u(4000), covered, e(16_000), e(1)]);
      expect(await r.totalEdsdCovered()).to.equal(covered);
      expect(await r.totalEdsdReturned()).to.equal(u(4000) - covered);
      expect(await r.edsdOutstanding()).to.equal(0n);
      expect(await r.totalEdsdWithdrawn()).to.equal(u(4000));
      expect(await r.burnCapReached()).to.equal(true);
      // the operator kept nothing it did not pay for: 0.25 EDSD for 1 EDM is the bound price
      expect(await f.edsd.balanceOf(f.operator.address)).to.equal(covered);
    });

    it("without the EDSD to return, the cap-reaching close reverts and nothing is burned", async function () {
      const f = await loadFixture(oneEdmLeft);
      await f.edsd.connect(f.operator).transfer(f.treasury.address, u(4000)); // spent
      await expect(close(f, 1, e(16_000))).to.be.reverted;
      expect(await f.reserve.remainingBurnCapacity()).to.equal(e(1));
      expect(Number((await f.reserve.getBuyback(1)).state)).to.equal(State.OPEN);
    });

    it("the price bound applies to the cap-reaching close too", async function () {
      const f = await loadFixture(oneEdmLeft);
      await expect(close(f, 1, e(1)))
        .to.be.revertedWithCustomError(f.reserve, "PriceAboveBound").withArgs(e(1), e(16_000));
      await expect(close(f, 1, e(15_999))).to.be.revertedWithCustomError(f.reserve, "PriceAboveBound");
    });

    it("a close that fits exactly returns nothing", async function () {
      const f = await deploy();
      await f.mintEdm(f.reserveAddr, BURN_CAP - e(16_000));
      await f.reserve.connect(f.stranger).burnStray();
      await open(f, u(4000));
      const tx = await close(f, 1, e(16_000));
      await expect(tx).to.not.emit(f.reserve, "BuybackRemainderReturned");
      await expect(tx).to.emit(f.reserve, "SupplyFloorReached").withArgs(1n, e(16_000), 0n, BURN_CAP);
      expect((await f.reserve.getBuyback(1)).edsdCovered).to.equal(u(4000));
      expect(await f.reserve.totalEdsdReturned()).to.equal(0n);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("EDSD paused (F3): what the reserve can and cannot do, and the deadline clock", function () {
    it("open and cancel revert, close and burnStray work, and the deadline keeps running", async function () {
      const f = await loadFixture(deploy);
      const r = f.reserve;
      await open(f, u(4000)); // 1
      await open(f, u(8000)); // 2
      const due = Number((await r.getBuyback(1)).dueAt);
      await f.edsd.connect(f.guardian).pause();

      // EDSD cannot move: nothing leaves, nothing comes back.
      await expect(open(f, u(4000))).to.be.revertedWithCustomError(f.edsd, "EnforcedPause");
      await expect(cancel(f, 1)).to.be.revertedWithCustomError(f.edsd, "EnforcedPause");
      expect(Number((await r.getBuyback(1)).state)).to.equal(State.OPEN);
      expect(await r.totalEdsdReturned()).to.equal(0n);
      expect(await r.buybackCount()).to.equal(2n);
      // EDM still moves: a buyback can be closed, stray EDM burned.
      await close(f, 2, minEdm(u(8000)));
      await f.mintEdm(f.reserveAddr, e(3));
      await r.connect(f.stranger).burnStray();
      expect(await r.totalEdmBurned()).to.equal(minEdm(u(8000)) + e(3));

      // The clock does not stop: the buyback that cannot be cancelled becomes overdue on time.
      await time.increaseTo(due);
      expect(await r.isOverdue(1)).to.equal(false);
      await time.increaseTo(due + 1);
      expect(await r.isOverdue(1)).to.equal(true);
      expect(await r.edsdOverdue()).to.equal(u(4000));
      await expect(cancel(f, 1)).to.be.revertedWithCustomError(f.edsd, "EnforcedPause");
    });

    it("being overdue through an EDSD pause costs the operator nothing: after the unpause it cancels (flagged late) and buybacks resume", async function () {
      const f = await loadFixture(deploy);
      const r = f.reserve;
      await open(f, u(4000));
      await f.edsd.connect(f.guardian).pause();
      await time.increase(WINDOW + DAY);
      expect(await r.isOverdue(1)).to.equal(true);
      // While paused, "overdue" blocks only what the pause blocks anyway.
      await expect(open(f, u(4000))).to.be.revertedWithCustomError(r, "BuybackOverdue").withArgs(1n);

      await f.edsd.connect(f.admin).unpause();
      const before = await f.edsd.balanceOf(f.operator.address);
      await expect(cancel(f, 1))
        .to.emit(r, "BuybackCancelled").withArgs(1n, f.operator.address, u(4000), REASON, true); // late = true, nothing else
      expect(before - (await f.edsd.balanceOf(f.operator.address))).to.equal(u(4000)); // exactly what it took: no penalty
      expect(await r.edsdOutstanding()).to.equal(0n);
      expect(await r.overdueBuybacks()).to.deep.equal([]);
      await open(f, u(4000)); // and the reserve works again
    });

    it("a late close during the pause is accepted at the same price bound", async function () {
      const f = await loadFixture(deploy);
      await open(f, u(4000));
      await f.edsd.connect(f.guardian).pause();
      await time.increase(WINDOW + 1);
      await expect(close(f, 1, minEdm(u(4000)) - 1n)).to.be.revertedWithCustomError(f.reserve, "PriceAboveBound");
      await expect(close(f, 1, minEdm(u(4000))))
        .to.emit(f.reserve, "BuybackClosed")
        .withArgs(1n, f.operator.address, u(4000), e(16_000), e(16_000), e("0.25"), PURCHASE, false, true);
    });

    it("both paused: the reserve's own pause is reported first; unpausing one does not lift the other", async function () {
      const f = await loadFixture(deploy);
      await open(f, u(4000));
      await f.reserve.connect(f.guardian).pause();
      await f.edsd.connect(f.guardian).pause();
      await expect(open(f, u(4000))).to.be.revertedWithCustomError(f.reserve, "EnforcedPause");
      await expect(cancel(f, 1)).to.be.revertedWithCustomError(f.edsd, "EnforcedPause");
      await f.reserve.connect(f.admin).unpause();
      await expect(open(f, u(4000))).to.be.revertedWithCustomError(f.edsd, "EnforcedPause");
      await f.edsd.connect(f.admin).unpause();
      await f.reserve.connect(f.guardian).pause();
      await expect(open(f, u(4000))).to.be.revertedWithCustomError(f.reserve, "EnforcedPause");
      await cancel(f, 1); // the reserve's own pause never blocks a return
    });

    it("after the cap, with EDSD paused: the sweep and the cancel wait for the unpause; nothing is lost", async function () {
      const f = await loadFixture(deploy);
      const r = f.reserve;
      await open(f, u(4000));
      await f.mintEdm(f.reserveAddr, BURN_CAP);
      await r.connect(f.stranger).burnStray(); // the cap is reached
      await f.edsd.connect(f.guardian).pause();
      const held = await f.edsd.balanceOf(f.reserveAddr);
      await expect(r.connect(f.admin).sweepAfterCap(f.treasury.address)).to.be.revertedWithCustomError(f.edsd, "EnforcedPause");
      await expect(cancel(f, 1)).to.be.revertedWithCustomError(f.edsd, "EnforcedPause");
      expect(await r.totalEdsdSwept()).to.equal(0n);
      await f.edsd.connect(f.admin).unpause();
      await cancel(f, 1);
      await r.connect(f.admin).sweepAfterCap(f.treasury.address);
      expect(await f.edsd.balanceOf(f.treasury.address)).to.equal(held + u(4000));
    });

    it("the cap-reaching close that has EDSD to return waits for the unpause too", async function () {
      const f = await loadFixture(deploy);
      await f.mintEdm(f.reserveAddr, BURN_CAP - e(1));
      await f.reserve.connect(f.stranger).burnStray();
      await open(f, u(4000));
      await f.edsd.connect(f.guardian).pause();
      await expect(close(f, 1, e(16_000))).to.be.revertedWithCustomError(f.edsd, "EnforcedPause");
      expect(await f.reserve.burnCapReached()).to.equal(false);
      await f.edsd.connect(f.admin).unpause();
      await close(f, 1, e(16_000));
      expect(await f.reserve.burnCapReached()).to.equal(true);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("the admin cannot be renounced (F8)", function () {
    it("no transfer to the zero address, no renounce — so a pause can always be lifted", async function () {
      const f = await loadFixture(deploy);
      const r = f.reserve;
      await expect(r.connect(f.admin).beginDefaultAdminTransfer(ethers.ZeroAddress))
        .to.be.revertedWithCustomError(r, "DefaultAdminRequired");
      await expect(r.connect(f.admin).renounceRole(ADMIN_ROLE, f.admin.address))
        .to.be.revertedWithCustomError(r, "DefaultAdminRequired");
      await r.connect(f.admin).beginDefaultAdminTransfer(f.newAdmin.address);
      await time.increase(ADMIN_DELAY + 1);
      await expect(r.connect(f.admin).renounceRole(ADMIN_ROLE, f.admin.address))
        .to.be.revertedWithCustomError(r, "DefaultAdminRequired");
      await expect(r.connect(f.admin).revokeRole(ADMIN_ROLE, f.admin.address))
        .to.be.revertedWithCustomError(r, "AccessControlEnforcedDefaultAdminRules");
      expect(await r.defaultAdmin()).to.equal(f.admin.address);
      // a real hand-over still works, and other roles can still be renounced by their holders
      await r.connect(f.newAdmin).acceptDefaultAdminTransfer();
      expect(await r.defaultAdmin()).to.equal(f.newAdmin.address);
      await r.connect(f.guardian).pause();
      await r.connect(f.guardian).renounceRole(await r.PAUSER_ROLE(), f.guardian.address);
      await r.connect(f.newAdmin).unpause();
      expect(await r.paused()).to.equal(false);
    });
  });
});
