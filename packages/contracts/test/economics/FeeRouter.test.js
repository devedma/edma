const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");

describe("FeeRouter", function () {
  const u = (n) => ethers.parseUnits(String(n), 6);
  const id = (s) => ethers.id(s);
  const CORRIDOR = id("corridor.AE-IN");
  const OTHER_CORRIDOR = id("corridor.SG-DE");
  const UNKNOWN_FEE = id("UNKNOWN_FEE");
  const ADMIN_DELAY = 2 * 24 * 3600;
  const ADMIN_ROLE = ethers.ZeroHash;

  async function deploy() {
    const [admin, newAdmin, stranger] = await ethers.getSigners();
    const router = await (await ethers.getContractFactory("FeeRouter")).deploy(admin.address, ADMIN_DELAY);
    const FEE = await router.FEE_MILESTONE();
    return { router, admin, newAdmin, stranger, FEE };
  }

  /// quote with no prior fees and the tranche as the whole order unless stated.
  const quote = (router, FEE, base, total, charged = 0n, corridor = CORRIDOR) =>
    router.quote(corridor, FEE, base, total ?? base, charged);

  describe("deployment", function () {
    it("rejects a zero admin", async function () {
      const F = await ethers.getContractFactory("FeeRouter");
      await expect(F.deploy(ethers.ZeroAddress, ADMIN_DELAY))
        .to.be.revertedWithCustomError(F, "AccessControlInvalidDefaultAdmin").withArgs(ethers.ZeroAddress);
      // a zero delay is allowed (devnets)
      const [admin] = await ethers.getSigners();
      expect(await (await F.deploy(admin.address, 0)).defaultAdminDelay()).to.equal(0n);
    });

    it("starts with the milestone fee at 50 bps, 150 bps cumulative, and fixed constants", async function () {
      const { router, admin, FEE } = await loadFixture(deploy);
      expect(FEE).to.equal(id("MILESTONE_FEE"));
      expect(await router.defaultAdmin()).to.equal(admin.address);
      expect(await router.defaultAdminDelay()).to.equal(BigInt(ADMIN_DELAY));
      expect(await router.BURN_RATIO_BPS()).to.equal(5000n);
      expect(await router.MAX_RATE_BPS()).to.equal(1000n);
      expect(await router.MAX_CUMULATIVE_CAP_BPS()).to.equal(1000n);
      expect(await router.feeTerms(CORRIDOR, FEE)).to.deep.equal([50n, 150n]);
      await expect(router.deploymentTransaction()).to.emit(router, "GlobalFeeSet").withArgs(FEE, 50, 150);
      const cfg = await router.effectiveFee(CORRIDOR, FEE);
      expect(cfg.rateBps).to.equal(50n);
      expect(cfg.cumulativeCapBps).to.equal(150n);
      expect(cfg.active).to.equal(true);
    });
  });

  describe("rate", function () {
    it("charges 0.50% of the tranche by default", async function () {
      const { router, FEE } = await loadFixture(deploy);
      const [fee, treasuryShare, burnShare] = await quote(router, FEE, u(20000), u(100000));
      expect(fee).to.equal(u(100)); // spec E-5: 20,000 tranche, 100 fee
      expect(treasuryShare).to.equal(u(50));
      expect(burnShare).to.equal(u(50));
    });

    it("rounds the fee down and charges nothing on dust", async function () {
      const { router, FEE } = await loadFixture(deploy);
      expect((await quote(router, FEE, 199n))[0]).to.equal(0n);
      expect((await quote(router, FEE, 200n))[0]).to.equal(1n);
      expect((await quote(router, FEE, 399n))[0]).to.equal(1n);
      expect((await quote(router, FEE, 0n))[0]).to.equal(0n);
    });

    it("reverts for a fee code that is not active", async function () {
      const { router } = await loadFixture(deploy);
      await expect(router.quote(CORRIDOR, UNKNOWN_FEE, u(1000), u(1000), 0))
        .to.be.revertedWithCustomError(router, "FeeCodeNotActive")
        .withArgs(UNKNOWN_FEE);
      const cfg = await router.effectiveFee(CORRIDOR, UNKNOWN_FEE);
      expect(cfg.active).to.equal(false);
    });
  });

  describe("per-tranche cap", function () {
    it("default rate: exactly $1M pays $5k; above $1M the fee keeps growing up to $25k", async function () {
      const { router, FEE } = await loadFixture(deploy);
      expect((await quote(router, FEE, u(1000000)))[0]).to.equal(u(5000));
      expect((await quote(router, FEE, u(1000000) + 1n))[0]).to.equal(u(5000)); // 0.5% of $1M + 1 unit, rounded down
      expect((await quote(router, FEE, u(2000000)))[0]).to.equal(u(10000));
      expect((await quote(router, FEE, u(5000000)))[0]).to.equal(u(25000));
      expect((await quote(router, FEE, u(5000000) + 1n))[0]).to.equal(u(25000));
      expect((await quote(router, FEE, u(8000000)))[0]).to.equal(u(40000));
      expect((await quote(router, FEE, u(10000000)))[0]).to.equal(u(50000));
      expect((await quote(router, FEE, u(20000000)))[0]).to.equal(u(50000)); // capped
    });

    it("tier 1 boundary: at $1M the cap is $5k, one unit above it is $25k", async function () {
      const { router, admin, FEE } = await loadFixture(deploy);
      await router.connect(admin).setGlobalFee(FEE, 1000, 1000); // 10% with the highest cumulative cap: the tranche cap decides
      expect((await quote(router, FEE, u(1000000) - 1n))[0]).to.equal(u(5000));
      expect((await quote(router, FEE, u(1000000)))[0]).to.equal(u(5000));
      expect((await quote(router, FEE, u(1000000) + 1n))[0]).to.equal(u(25000));
      // below the cap the rate applies
      expect((await quote(router, FEE, u(40000)))[0]).to.equal(u(4000));
      expect((await quote(router, FEE, u(50000)))[0]).to.equal(u(5000));
      expect((await quote(router, FEE, u(50001)))[0]).to.equal(u(5000));
    });

    it("tier 2 boundary: at $5M the cap is $25k, one unit above it is $50k", async function () {
      const { router, admin, FEE } = await loadFixture(deploy);
      await router.connect(admin).setGlobalFee(FEE, 1000, 1000);
      expect((await quote(router, FEE, u(5000000)))[0]).to.equal(u(25000));
      expect((await quote(router, FEE, u(5000000) + 1n))[0]).to.equal(u(50000));
      expect((await quote(router, FEE, u(100000000)))[0]).to.equal(u(50000));
    });

    it("tier boundaries at 1%: the cap, not the rate, changes across the threshold", async function () {
      const { router, admin, FEE } = await loadFixture(deploy);
      await router.connect(admin).setGlobalFee(FEE, 100, 1000);
      expect((await quote(router, FEE, u(1000000)))[0]).to.equal(u(5000)); // 10,000 capped to 5,000
      expect((await quote(router, FEE, u(1000000) + 1n))[0]).to.equal(u(10000)); // tier 2: under its 25,000 cap
      expect((await quote(router, FEE, u(5000000)))[0]).to.equal(u(25000)); // 50,000 capped to 25,000
      expect((await quote(router, FEE, u(5000000) + 1n))[0]).to.equal(u(50000)); // tier 3: exactly its cap
    });
  });

  describe("cumulative cap (measured against the order total)", function () {
    const TOTAL = u(300000); // cap = 1.5% = 4,500

    it("does not bind for an ordinary order", async function () {
      const { router, FEE } = await loadFixture(deploy);
      expect((await quote(router, FEE, u(90000), TOTAL, 0n))[0]).to.equal(u(450));
      expect((await quote(router, FEE, u(120000), TOTAL, u(450)))[0]).to.equal(u(600));
      expect((await quote(router, FEE, u(90000), TOTAL, u(1050)))[0]).to.equal(u(450));
      expect((await quote(router, FEE, u(90000), TOTAL, u(4050)))[0]).to.equal(u(450)); // lands exactly on the cap
    });

    it("regression: the 30/40/30 $300k order pays 450 / 600 / 450 (the old contract charged 300 on the last)", async function () {
      const { router, FEE } = await loadFixture(deploy);
      const tranches = [u(90000), u(120000), u(90000)];
      const expected = [u(450), u(600), u(450)];
      let charged = 0n;
      for (let i = 0; i < 3; i++) {
        const [fee, treasuryShare, burnShare] = await router.quote(CORRIDOR, FEE, tranches[i], TOTAL, charged);
        expect(fee, `milestone ${i}`).to.equal(expected[i]);
        expect(treasuryShare + burnShare).to.equal(fee);
        charged += fee;
      }
      expect(charged).to.equal(u(1500));
      // The old behaviour capped against the tranche: 1.5% of 90,000 = 1,350, minus 1,050 already paid = 300.
      expect((await router.quote(CORRIDOR, FEE, u(90000), TOTAL, u(1050)))[0]).to.not.equal(u(300));
    });

    it("binds when earlier fees have used up most of the room", async function () {
      const { router, FEE } = await loadFixture(deploy);
      expect((await quote(router, FEE, u(90000), TOTAL, u(4300)))[0]).to.equal(u(200));
      expect((await quote(router, FEE, u(90000), TOTAL, u(4500) - 1n))[0]).to.equal(1n);
      expect((await quote(router, FEE, u(90000), TOTAL, u(4500)))[0]).to.equal(0n);
      expect((await quote(router, FEE, u(90000), TOTAL, u(9999)))[0]).to.equal(0n); // already over: no underflow
    });

    it("binds on a high rate: the order never pays more than 1.5% in total", async function () {
      const { router, admin, FEE } = await loadFixture(deploy);
      await router.connect(admin).setGlobalFee(FEE, 1000, 150);
      // 10% of 90,000 = 9,000 → tranche cap 5,000 → cumulative cap 4,500
      const [fee1] = await quote(router, FEE, u(90000), TOTAL, 0n);
      expect(fee1).to.equal(u(4500));
      expect((await quote(router, FEE, u(120000), TOTAL, fee1))[0]).to.equal(0n);
    });

    it("regression (review F4): 'no cumulative cap' cannot be configured — 0 is refused, and so is anything above 10%", async function () {
      const { router, admin, FEE } = await loadFixture(deploy);
      for (const cap of [0, 1001, 10000, 65535]) {
        await expect(router.connect(admin).setGlobalFee(FEE, 50, cap))
          .to.be.revertedWithCustomError(router, "InvalidCumulativeCap").withArgs(cap);
        await expect(router.connect(admin).setCorridorOverride(CORRIDOR, FEE, 50, cap))
          .to.be.revertedWithCustomError(router, "InvalidCumulativeCap").withArgs(cap);
        await expect(router.connect(admin).setGlobalFee(UNKNOWN_FEE, 50, cap))
          .to.be.revertedWithCustomError(router, "InvalidCumulativeCap").withArgs(cap);
      }
      // nothing changed
      expect(await router.feeTerms(CORRIDOR, FEE)).to.deep.equal([50n, 150n]);
      expect((await router.effectiveFee(CORRIDOR, UNKNOWN_FEE)).active).to.equal(false);
      // the two ends of the range are accepted
      await router.connect(admin).setGlobalFee(FEE, 50, 1);
      await router.connect(admin).setGlobalFee(FEE, 50, 1000);
      await router.connect(admin).setCorridorOverride(CORRIDOR, FEE, 50, 1);
      await router.connect(admin).setCorridorOverride(CORRIDOR, FEE, 50, 1000);
    });

    it("with the highest rate and the highest cap an order still never pays more than 10% in total", async function () {
      const { router, admin, FEE } = await loadFixture(deploy);
      await router.connect(admin).setGlobalFee(FEE, 1000, 1000);
      const total = u(30000);
      let charged = 0n;
      for (const base of [u(9000), u(12000), u(9000)]) charged += (await quote(router, FEE, base, total, charged))[0];
      expect(charged).to.equal(u(3000));
      expect((await quote(router, FEE, u(9000), total, charged))[0]).to.equal(0n);
    });

    it("in the arithmetic itself a cap of 0 leaves no room: it never means unlimited", async function () {
      const { router } = await loadFixture(deploy);
      expect(await router.computeFee(u(90000), 50, u(5000), 0, TOTAL, 0)).to.deep.equal([0n, 0n, 0n]);
      expect(await router.computeFee(u(90000), 50, u(5000), 150, TOTAL, 0)).to.deep.equal([u(450), u(225), u(225)]);
    });

    it("a corridor override with a lower cumulative cap binds earlier, only in that corridor", async function () {
      const { router, admin, FEE } = await loadFixture(deploy);
      await router.connect(admin).setCorridorOverride(CORRIDOR, FEE, 50, 30); // at most 0.30% of the order = 900
      const f1 = (await quote(router, FEE, u(90000), TOTAL, 0n))[0];
      const f2 = (await quote(router, FEE, u(120000), TOTAL, f1))[0];
      const f3 = (await quote(router, FEE, u(90000), TOTAL, f1 + f2))[0];
      expect([f1, f2, f3]).to.deep.equal([u(450), u(450), 0n]);
      // another corridor still uses the global 150 bps
      expect((await quote(router, FEE, u(120000), TOTAL, u(450), OTHER_CORRIDOR))[0]).to.equal(u(600));
    });
  });

  describe("split", function () {
    it("fee == treasuryShare + burnShare and burnShare == fee / 2, including odd fees", async function () {
      const { router, FEE } = await loadFixture(deploy);
      const bases = [0n, 199n, 200n, 600n, 601n, 1000n, 123457n, u(1) + 1n, u(90000), u(33333) + 333n, u(1000000), u(7654321)];
      let sawOdd = false;
      for (const base of bases) {
        const [fee, treasuryShare, burnShare] = await quote(router, FEE, base);
        expect(treasuryShare + burnShare, `base ${base}`).to.equal(fee);
        expect(burnShare, `base ${base}`).to.equal(fee / 2n);
        expect(treasuryShare - burnShare).to.be.oneOf([0n, 1n]); // the odd unit goes to the treasury
        expect(fee <= base).to.equal(true);
        if (fee % 2n === 1n) sawOdd = true;
      }
      expect(sawOdd).to.equal(true);
      const [fee, treasuryShare, burnShare] = await quote(router, FEE, 600n); // fee 3
      expect([fee, treasuryShare, burnShare]).to.deep.equal([3n, 2n, 1n]);
    });
  });

  describe("corridor overrides", function () {
    it("set: replaces rate and cap for that corridor only, and emits", async function () {
      const { router, admin, FEE } = await loadFixture(deploy);
      await expect(router.connect(admin).setCorridorOverride(CORRIDOR, FEE, 25, 100))
        .to.emit(router, "CorridorOverrideSet")
        .withArgs(CORRIDOR, FEE, 25, 100);
      const cfg = await router.effectiveFee(CORRIDOR, FEE);
      expect([cfg.rateBps, cfg.cumulativeCapBps, cfg.active]).to.deep.equal([25n, 100n, true]);
      expect((await quote(router, FEE, u(90000), u(300000)))[0]).to.equal(u(225));
      expect((await router.effectiveFee(OTHER_CORRIDOR, FEE)).rateBps).to.equal(50n);
      expect((await quote(router, FEE, u(90000), u(300000), 0n, OTHER_CORRIDOR))[0]).to.equal(u(450));
    });

    it("an override of 0 bps means no fee in that corridor", async function () {
      const { router, admin, FEE } = await loadFixture(deploy);
      await router.connect(admin).setCorridorOverride(CORRIDOR, FEE, 0, 150);
      expect(await quote(router, FEE, u(90000), u(300000))).to.deep.equal([0n, 0n, 0n]);
    });

    it("clear: the corridor falls back to the global fee, and emits", async function () {
      const { router, admin, FEE } = await loadFixture(deploy);
      await router.connect(admin).setCorridorOverride(CORRIDOR, FEE, 25, 100);
      await expect(router.connect(admin).clearCorridorOverride(CORRIDOR, FEE))
        .to.emit(router, "CorridorOverrideCleared")
        .withArgs(CORRIDOR, FEE);
      const cfg = await router.effectiveFee(CORRIDOR, FEE);
      expect([cfg.rateBps, cfg.cumulativeCapBps]).to.deep.equal([50n, 150n]);
      expect((await quote(router, FEE, u(90000), u(300000)))[0]).to.equal(u(450));
    });

    it("cannot exceed MAX_RATE_BPS (10%)", async function () {
      const { router, admin, FEE } = await loadFixture(deploy);
      await expect(router.connect(admin).setCorridorOverride(CORRIDOR, FEE, 1001, 150))
        .to.be.revertedWithCustomError(router, "RateTooHigh")
        .withArgs(1001);
      await expect(router.connect(admin).setCorridorOverride(CORRIDOR, FEE, 65535, 150)).to.be.revertedWithCustomError(
        router,
        "RateTooHigh"
      );
      await router.connect(admin).setCorridorOverride(CORRIDOR, FEE, 1000, 1000); // exactly the maximum is allowed
      expect((await quote(router, FEE, u(1000), u(1000)))[0]).to.equal(u(100));
    });

    it("cannot be set for a fee code that is not active", async function () {
      const { router, admin } = await loadFixture(deploy);
      await expect(router.connect(admin).setCorridorOverride(CORRIDOR, UNKNOWN_FEE, 10, 150))
        .to.be.revertedWithCustomError(router, "FeeCodeNotActive")
        .withArgs(UNKNOWN_FEE);
    });
  });

  describe("global fees", function () {
    it("admin can set a fee code within the maximum", async function () {
      const { router, admin } = await loadFixture(deploy);
      await expect(router.feeTerms(CORRIDOR, UNKNOWN_FEE))
        .to.be.revertedWithCustomError(router, "FeeCodeNotActive").withArgs(UNKNOWN_FEE);
      await expect(router.connect(admin).setGlobalFee(UNKNOWN_FEE, 20, 100))
        .to.emit(router, "GlobalFeeSet")
        .withArgs(UNKNOWN_FEE, 20, 100);
      expect(await router.feeTerms(CORRIDOR, UNKNOWN_FEE)).to.deep.equal([20n, 100n]);
      expect((await router.quote(CORRIDOR, UNKNOWN_FEE, u(1000), u(1000), 0))[0]).to.equal(u(2));
    });

    it("a global rate cannot exceed MAX_RATE_BPS", async function () {
      const { router, admin, FEE } = await loadFixture(deploy);
      await expect(router.connect(admin).setGlobalFee(FEE, 1001, 150))
        .to.be.revertedWithCustomError(router, "RateTooHigh")
        .withArgs(1001);
      await router.connect(admin).setGlobalFee(FEE, 1000, 150);
    });

    it("the fee never exceeds what it is charged on", async function () {
      const { router, admin, FEE } = await loadFixture(deploy);
      await router.connect(admin).setGlobalFee(FEE, 1000, 1000);
      for (const base of [1n, 9n, 10n, 11n, u(1), u(123456)]) {
        const [fee] = await quote(router, FEE, base);
        expect(fee <= base, `base ${base}`).to.equal(true);
      }
    });
  });

  describe("fixed terms: feeTerms, trancheCap and the pure computeFee", function () {
    it("trancheCap is the tier table", async function () {
      const { router } = await loadFixture(deploy);
      expect(await router.trancheCap(0)).to.equal(u(5000));
      expect(await router.trancheCap(u(1000000))).to.equal(u(5000));
      expect(await router.trancheCap(u(1000000) + 1n)).to.equal(u(25000));
      expect(await router.trancheCap(u(5000000))).to.equal(u(25000));
      expect(await router.trancheCap(u(5000000) + 1n)).to.equal(u(50000));
      expect(await router.trancheCap(ethers.MaxUint256)).to.equal(u(50000));
      expect(await router.CAP_TIER1_THRESHOLD()).to.equal(u(1000000));
      expect(await router.CAP_TIER1_MAX()).to.equal(u(5000));
      expect(await router.CAP_TIER2_THRESHOLD()).to.equal(u(5000000));
      expect(await router.CAP_TIER2_MAX()).to.equal(u(25000));
      expect(await router.CAP_TIER3_MAX()).to.equal(u(50000));
    });

    it("feeTerms follows the corridor override, then the global fee", async function () {
      const { router, admin, FEE } = await loadFixture(deploy);
      await router.connect(admin).setCorridorOverride(CORRIDOR, FEE, 25, 100);
      expect(await router.feeTerms(CORRIDOR, FEE)).to.deep.equal([25n, 100n]);
      expect(await router.feeTerms(OTHER_CORRIDOR, FEE)).to.deep.equal([50n, 150n]);
      await router.connect(admin).clearCorridorOverride(CORRIDOR, FEE);
      expect(await router.feeTerms(CORRIDOR, FEE)).to.deep.equal([50n, 150n]);
    });

    it("computeFee on terms read now equals quote now, and keeps its answer when the configuration changes", async function () {
      const { router, admin, FEE } = await loadFixture(deploy);
      const cases = [];
      for (const base of [0n, 199n, 601n, u(90000), u(1000000), u(1000000) + 1n, u(7654321), u(20000000)]) {
        for (const charged of [0n, u(450), u(4499), u(1000000)]) cases.push([base, base * 3n + 7n, charged]);
      }
      for (const [rate, cap] of [[50, 150], [1000, 1000], [0, 1], [333, 77]]) {
        await router.connect(admin).setGlobalFee(FEE, rate, cap);
        const [rateBps, capBps] = await router.feeTerms(CORRIDOR, FEE);
        const fixed = [];
        for (const [base, total, charged] of cases) {
          const q = await router.quote(CORRIDOR, FEE, base, total, charged);
          const c = await router.computeFee(base, rateBps, await router.trancheCap(base), capBps, total, charged);
          expect([...c], `rate ${rate} cap ${cap} base ${base} charged ${charged}`).to.deep.equal([...q]);
          fixed.push([...c]);
        }
        // The admin changes everything; the same explicit terms still give the same fees.
        await router.connect(admin).setGlobalFee(FEE, 999, 999);
        await router.connect(admin).setCorridorOverride(CORRIDOR, FEE, 1, 1);
        for (let i = 0; i < cases.length; i++) {
          const [base, total, charged] = cases[i];
          const c = await router.computeFee(base, rateBps, await router.trancheCap(base), capBps, total, charged);
          expect([...c]).to.deep.equal(fixed[i]);
        }
        await router.connect(admin).clearCorridorOverride(CORRIDOR, FEE);
      }
    });
  });

  describe("access control", function () {
    it("only the default admin can change fees", async function () {
      const { router, stranger, newAdmin, admin, FEE } = await loadFixture(deploy);
      for (const who of [stranger, newAdmin]) {
        await expect(router.connect(who).setGlobalFee(FEE, 10, 150))
          .to.be.revertedWithCustomError(router, "AccessControlUnauthorizedAccount").withArgs(who.address, ADMIN_ROLE);
        await expect(router.connect(who).setCorridorOverride(CORRIDOR, FEE, 10, 150))
          .to.be.revertedWithCustomError(router, "AccessControlUnauthorizedAccount").withArgs(who.address, ADMIN_ROLE);
        await expect(router.connect(who).clearCorridorOverride(CORRIDOR, FEE))
          .to.be.revertedWithCustomError(router, "AccessControlUnauthorizedAccount").withArgs(who.address, ADMIN_ROLE);
        await expect(router.connect(who).beginDefaultAdminTransfer(who.address))
          .to.be.revertedWithCustomError(router, "AccessControlUnauthorizedAccount").withArgs(who.address, ADMIN_ROLE);
      }
      // the admin role cannot be handed out with grantRole
      await expect(router.connect(admin).grantRole(ADMIN_ROLE, stranger.address))
        .to.be.revertedWithCustomError(router, "AccessControlEnforcedDefaultAdminRules");
    });

    it("the admin moves in two steps, after the delay (AccessControlDefaultAdminRules)", async function () {
      const { router, admin, newAdmin, stranger, FEE } = await loadFixture(deploy);
      await expect(router.connect(admin).beginDefaultAdminTransfer(newAdmin.address))
        .to.emit(router, "DefaultAdminTransferScheduled");
      expect((await router.pendingDefaultAdmin())[0]).to.equal(newAdmin.address);
      // Nothing changes until the delay has passed and the new admin accepts.
      expect(await router.defaultAdmin()).to.equal(admin.address);
      await expect(router.connect(newAdmin).setGlobalFee(FEE, 10, 150))
        .to.be.revertedWithCustomError(router, "AccessControlUnauthorizedAccount");
      await expect(router.connect(newAdmin).acceptDefaultAdminTransfer())
        .to.be.revertedWithCustomError(router, "AccessControlEnforcedDefaultAdminDelay");
      await time.increase(ADMIN_DELAY + 1);
      await expect(router.connect(stranger).acceptDefaultAdminTransfer())
        .to.be.revertedWithCustomError(router, "AccessControlInvalidDefaultAdmin").withArgs(stranger.address);
      await router.connect(newAdmin).acceptDefaultAdminTransfer();
      expect(await router.defaultAdmin()).to.equal(newAdmin.address);

      await expect(router.connect(admin).setGlobalFee(FEE, 10, 150))
        .to.be.revertedWithCustomError(router, "AccessControlUnauthorizedAccount");
      await router.connect(newAdmin).setGlobalFee(FEE, 10, 150);
    });

    it("the admin can cancel or replace a pending transfer before it is accepted", async function () {
      const { router, admin, newAdmin, stranger } = await loadFixture(deploy);
      await router.connect(admin).beginDefaultAdminTransfer(stranger.address);
      await router.connect(admin).beginDefaultAdminTransfer(newAdmin.address);
      await time.increase(ADMIN_DELAY + 1);
      await expect(router.connect(stranger).acceptDefaultAdminTransfer())
        .to.be.revertedWithCustomError(router, "AccessControlInvalidDefaultAdmin");
      await router.connect(admin).cancelDefaultAdminTransfer();
      await expect(router.connect(newAdmin).acceptDefaultAdminTransfer()).to.be.reverted;
      expect(await router.defaultAdmin()).to.equal(admin.address);
    });

    it("regression (review F8): the admin cannot be renounced or handed to the zero address", async function () {
      const { router, admin, newAdmin, FEE } = await loadFixture(deploy);
      await expect(router.connect(admin).beginDefaultAdminTransfer(ethers.ZeroAddress))
        .to.be.revertedWithCustomError(router, "DefaultAdminRequired");
      await expect(router.connect(admin).renounceRole(ADMIN_ROLE, admin.address))
        .to.be.revertedWithCustomError(router, "DefaultAdminRequired");
      await expect(router.connect(admin).revokeRole(ADMIN_ROLE, admin.address))
        .to.be.revertedWithCustomError(router, "AccessControlEnforcedDefaultAdminRules");
      // not even with a real transfer pending and the delay over
      await router.connect(admin).beginDefaultAdminTransfer(newAdmin.address);
      await time.increase(ADMIN_DELAY + 1);
      await expect(router.connect(admin).renounceRole(ADMIN_ROLE, admin.address))
        .to.be.revertedWithCustomError(router, "DefaultAdminRequired");
      expect(await router.defaultAdmin()).to.equal(admin.address);
      await router.connect(admin).setGlobalFee(FEE, 50, 150); // still in charge
    });
  });
});
