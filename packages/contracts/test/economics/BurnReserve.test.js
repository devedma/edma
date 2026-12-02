const { expect } = require("chai");
const { ethers, artifacts } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const { anyValue } = require("@nomicfoundation/hardhat-chai-matchers/withArgs");
const h = require("../helpers/fixture");

const id = (s) => ethers.id(s);
const u = (n) => ethers.parseUnits(String(n), 6); // EDSD
const e = (n) => ethers.parseUnits(String(n), 18); // EDM

const State = { NONE: 0, OPEN: 1, CLOSED: 2, CANCELLED: 3 };
const BURN_CAP = e(400_000_000);
const MAX_OPEN = 8;
const ADMIN_DELAY = 86400;
const HOUR = 3600;
const DAY = 86400;
const MAX_BUYBACK = u(4000); // most EDSD one buyback may take in these tests
const WINDOW = 7 * DAY; // time a buyback has to be closed or cancelled
const MIN_WINDOW = HOUR;
const MAX_WINDOW = 90 * DAY;
// The period limit has its own file (BurnReserveLimits.test.js). It cannot be switched off: one
// buyback is at least periodCap / 64, so the cap is chosen to make the amounts of this file
// legal — 6,400 EDSD per 90 days, hence buybacks of 100 EDSD and more — and no test here takes
// out more than the cap within a period unless it says so.
const PERIOD_CAP = u(6400);
const MIN_BUYBACK = PERIOD_CAP / 64n; // 100 EDSD
const PERIOD = 90 * DAY;
const MIN_EDM_PER_EDSD = 1n; // 1 wei of EDM per whole EDSD
const REF = id("buyback:2026-12");
const PURCHASE = id("fills:2026-12");
const REASON = id("off-ramp rejected");
const MAX = ethers.MaxUint256;

describe("BurnReserve", function () {
  // ─── Fixtures ────────────────────────────────────────────────────────────────

  /// The real EDSD. Its constructor is (admin) or (admin, adminDelay) depending on the build.
  async function deployEdsd(admin) {
    const F = await ethers.getContractFactory("EDSD");
    const extra = F.interface.deploy.inputs.length > 1 ? [0] : [];
    return F.deploy(admin.address, ...extra);
  }

  /// EDSD (real) + an EDM token + the reserve. `edmKind`: "bridged" | "burnable" | "odd".
  /// `limits`: maxBuyback, periodCap, period (defaults: the constants above).
  async function deploy(edmKind = "bridged", limits = {}) {
    const [admin, operator, operator2, minter, holder, offRamp, treasury, bridge, stranger, newAdmin] =
      await ethers.getSigners();

    const edsd = await deployEdsd(admin);
    await edsd.connect(admin).grantRole(await edsd.CONTROLLER_ROLE(), minter.address);

    let edm;
    if (edmKind === "bridged") {
      edm = await (await ethers.getContractFactory("MockBridgedEDM")).deploy(bridge.address);
    } else if (edmKind === "burnable") {
      edm = await (await ethers.getContractFactory("MockBurnableEDM")).deploy();
    } else {
      edm = await (await ethers.getContractFactory("MockOddEDM")).deploy(18);
    }
    const mintEdm = (to, amount) =>
      edmKind === "bridged" ? edm.connect(bridge).mint(to.address ?? to, amount) : edm.mint(to.address ?? to, amount);

    const reserve = await (await ethers.getContractFactory("BurnReserve")).deploy(
      await edsd.getAddress(),
      await edm.getAddress(),
      admin.address,
      ADMIN_DELAY,
      limits.maxBuyback ?? MAX_BUYBACK,
      WINDOW,
      limits.periodCap ?? PERIOD_CAP,
      limits.period ?? PERIOD
    );
    // The price bound must be set before anything can be opened. Most of this file is about the
    // mechanics, so it uses the weakest bound there is; the bound itself is tested in
    // BurnReserveLimits.test.js.
    await reserve.connect(admin).setMinEdmPerEdsd(MIN_EDM_PER_EDSD);
    // USDvf is deployed closed (D-30): admit everyone these tests pay USDvf to — the reserve, the
    // holder that funds it, the off-ramp desk, both operators and the treasury. `stranger` stays an
    // outsider; the closed-loop rules for buybacks are tested in test/settlement/EDSDClosedLoop.test.js.
    await edsd.connect(admin).admitParticipants([
      await reserve.getAddress(), holder.address, offRamp.address, operator.address, operator2.address, treasury.address,
    ]);
    const sink = await ethers.getContractAt("EdmSink", await reserve.sink());
    const OPERATOR_ROLE = await reserve.OPERATOR_ROLE();
    const PAUSER_ROLE = await reserve.PAUSER_ROLE();
    await reserve.connect(admin).grantRole(OPERATOR_ROLE, operator.address);

    // The operator holds plenty of EDM and has approved the reserve for both tokens.
    await mintEdm(operator, e(1_000_000));
    await edm.connect(operator).approve(await reserve.getAddress(), MAX);
    await edsd.connect(operator).approve(await reserve.getAddress(), MAX);
    await edsd.connect(offRamp).approve(await reserve.getAddress(), MAX);

    const f = {
      admin, operator, operator2, minter, holder, offRamp, treasury, bridge, stranger, newAdmin,
      edsd, edm, reserve, sink, OPERATOR_ROLE, PAUSER_ROLE, mintEdm, lockNonce: 0,
    };
    return f;
  }
  const deployBridged = () => deploy("bridged");
  const deployBurnable = () => deploy("burnable");
  const deployOdd = () => deploy("odd");

  /// Free EDSD into `to`, minted the way production does it: locked mint, release, transfer.
  async function mintFree(f, to, amount) {
    const lockId = id("lock:" + f.lockNonce++);
    await f.edsd.connect(f.minter).mintLocked(f.holder.address, lockId, amount, id("wire"));
    await f.edsd.connect(f.minter).release(lockId, [], []);
    await f.edsd.connect(f.holder).transfer(to.address ?? to, amount);
  }
  const fund = async (f, amount) => mintFree(f, await f.reserve.getAddress(), amount);

  async function funded() {
    const f = await deployBridged();
    await fund(f, u(10_000));
    return f;
  }
  async function fundedBurnable() {
    const f = await deployBurnable();
    await fund(f, u(10_000));
    return f;
  }
  async function fundedOdd() {
    const f = await deployOdd();
    await fund(f, u(10_000));
    return f;
  }

  const open = (f, amount, opts = {}) =>
    f.reserve.connect(opts.from ?? f.operator).openBuyback(amount, (opts.to ?? f.offRamp).address, opts.ref ?? REF);
  const close = (f, buybackId, edmAmount, opts = {}) =>
    f.reserve.connect(opts.from ?? f.operator).closeBuyback(buybackId, edmAmount, opts.ref ?? PURCHASE);
  const cancel = (f, buybackId, opts = {}) =>
    f.reserve.connect(opts.from ?? f.operator).cancelBuyback(buybackId, opts.reason ?? REASON);

  /// The accounting identities of IBurnReserve, checked against the chain and the records.
  /// `opts.strayHeld`: EDM expected to sit in the reserve (sent directly, not yet burned).
  async function checkIdentities(f, label = "", opts = {}) {
    const r = f.reserve;
    const balance = await f.edsd.balanceOf(await r.getAddress());
    const [received, withdrawn, covered, returned, swept, outstanding, burned, sunk, inSupply, capacity, count] =
      await Promise.all([
        r.totalEdsdReceived(), r.totalEdsdWithdrawn(), r.totalEdsdCovered(), r.totalEdsdReturned(),
        r.totalEdsdSwept(), r.edsdOutstanding(), r.totalEdmBurned(), r.totalEdmSunk(),
        r.totalEdmDestroyedInSupply(), r.remainingBurnCapacity(), r.buybackCount(),
      ]);
    const [stray, overdue, overdueIds] = await Promise.all([r.totalEdmBurnedStray(), r.edsdOverdue(), r.overdueBuybacks()]);
    const now = BigInt(await time.latest());
    expect(received, label + " received").to.equal(balance + outstanding + covered + swept);
    expect(withdrawn, label + " withdrawn").to.equal(outstanding + covered + returned);
    expect(burned, label + " burned split").to.equal(sunk + inSupply);
    expect(capacity, label + " capacity").to.equal(BURN_CAP - burned);
    expect(await r.burnCapReached()).to.equal(burned === BURN_CAP);
    expect(burned <= BURN_CAP).to.equal(true);
    expect(await r.burnedBalance(), label + " sink").to.equal(await f.edm.balanceOf(await f.sink.getAddress()));
    expect(await f.sink.balance()).to.equal(await r.burnedBalance());
    expect(await r.burnedBalance(), label + " sink >= sunk").to.equal(sunk); // nobody donates to the sink in these tests
    expect(await f.edm.balanceOf(await r.getAddress()), label + " EDM left in the reserve").to.equal(opts.strayHeld ?? 0n);
    expect(stray <= burned, label + " stray is part of burned").to.equal(true);

    // Rebuild every total from the records.
    let sOpen = 0n, sClosed = 0n, sCancelled = 0n, sBurned = 0n, sOverdue = 0n;
    const openIds = [];
    const lateIds = [];
    for (let i = 1n; i <= count; i++) {
      const b = await r.getBuyback(i);
      expect(b.dueAt > b.openedAt, label + " deadline after opening").to.equal(true);
      expect(b.dueAt - b.openedAt >= BigInt(MIN_WINDOW) && b.dueAt - b.openedAt <= BigInt(MAX_WINDOW)).to.equal(true);
      const isLate = Number(b.state) === State.OPEN && now > b.dueAt;
      expect(await r.isOverdue(i), label + ` isOverdue(${i})`).to.equal(isLate);
      if (isLate) {
        sOverdue += b.edsdAmount;
        lateIds.push(i);
      }
      if (Number(b.state) === State.OPEN) {
        sOpen += b.edsdAmount;
        openIds.push(i);
        expect(b.resolvedAt).to.equal(0n);
      } else if (Number(b.state) === State.CLOSED) {
        sClosed += b.edsdCovered;
        sCancelled += b.edsdAmount - b.edsdCovered; // the part returned by the close that reached the cap
        expect(b.edsdCovered <= b.edsdAmount).to.equal(true);
        if (b.edmBurned === b.edmBought) expect(b.edsdCovered).to.equal(b.edsdAmount);
        else expect(b.edsdCovered).to.equal((b.edsdAmount * b.edmBurned) / b.edmBought);
        expect(b.edmBought >= (await r.minEdmFor(b.edsdAmount)), label + " price bound").to.equal(true);
        sBurned += b.edmBurned;
        expect(b.edmBurned <= b.edmBought).to.equal(true);
        expect(b.priceE18).to.equal((b.edsdAmount * 10n ** 30n) / b.edmBought);
      } else {
        expect(Number(b.state)).to.equal(State.CANCELLED);
        sCancelled += b.edsdAmount;
        expect(b.edmBurned).to.equal(0n);
        expect(b.edsdCovered).to.equal(0n);
      }
    }
    expect(outstanding, label + " Σ open").to.equal(sOpen);
    expect(covered, label + " Σ closed").to.equal(sClosed);
    expect(returned, label + " Σ cancelled + returned by the capped close").to.equal(sCancelled);
    expect(burned, label + " Σ burned").to.equal(sBurned + stray);
    expect(overdue, label + " Σ overdue").to.equal(sOverdue);
    expect(overdue <= outstanding, label + " overdue is part of outstanding").to.equal(true);
    expect([...overdueIds].sort((a, b) => (a < b ? -1 : 1)), label + " overdue list").to.deep.equal(lateIds);
    const listed = [...(await r.openBuybacks())].sort((a, b) => (a < b ? -1 : 1));
    expect(listed, label + " open list").to.deep.equal(openIds);
    expect(listed.length <= MAX_OPEN).to.equal(true);
    // No test of this file changes the period limit: what is out never exceeds the cap.
    expect(outstanding <= (await r.periodCap()), label + " outstanding <= periodCap").to.equal(true);
    return { balance, received, withdrawn, covered, returned, swept, outstanding, burned, stray, overdue, lateIds };
  }

  // ─────────────────────────────────────────────────────────────────────────────
  describe("deployment", function () {
    it("stores its wiring, deploys its own sink and grants only the admin role", async function () {
      const f = await loadFixture(deployBridged);
      const r = f.reserve;
      expect(await r.edsd()).to.equal(await f.edsd.getAddress());
      expect(await r.edm()).to.equal(await f.edm.getAddress());
      expect(await f.sink.token()).to.equal(await f.edm.getAddress());
      expect((await ethers.provider.getCode(await r.sink())).length).to.be.greaterThan(2);
      expect(await r.BURN_CAP()).to.equal(BURN_CAP);
      expect(await r.BURN_CAP()).to.equal(e(500_000_000) - e(100_000_000));
      expect(await r.MAX_OPEN_BUYBACKS()).to.equal(BigInt(MAX_OPEN));
      expect(await r.PRICE_SCALE()).to.equal(10n ** 18n);
      expect(await r.defaultAdmin()).to.equal(f.admin.address);
      expect(await r.defaultAdminDelay()).to.equal(BigInt(ADMIN_DELAY));
      expect(await r.hasRole(await r.DEFAULT_ADMIN_ROLE(), f.admin.address)).to.equal(true);
      expect(await r.hasRole(f.OPERATOR_ROLE, f.admin.address)).to.equal(false);
      expect(await r.hasRole(f.OPERATOR_ROLE, f.operator.address)).to.equal(true);
      expect(await r.hasRole(f.PAUSER_ROLE, f.admin.address)).to.equal(false);
      expect(f.PAUSER_ROLE).to.equal(id("PAUSER_ROLE"));
      expect(await r.paused()).to.equal(false);
      expect(await r.maxBuybackAmount()).to.equal(MAX_BUYBACK);
      expect(await r.periodCap()).to.equal(PERIOD_CAP);
      expect(await r.minBuybackAmount()).to.equal(MIN_BUYBACK);
      expect(await r.MAX_DEFAULT_ADMIN_DELAY()).to.equal(BigInt(30 * DAY));
      expect(await r.buybackWindow()).to.equal(BigInt(WINDOW));
      expect(await r.MIN_BUYBACK_WINDOW()).to.equal(BigInt(MIN_WINDOW));
      expect(await r.MAX_BUYBACK_WINDOW()).to.equal(BigInt(MAX_WINDOW));
      expect(await r.totalEdmBurnedStray()).to.equal(0n);
      expect(await r.edsdOverdue()).to.equal(0n);
      expect(await r.overdueBuybacks()).to.deep.equal([]);
      const deployTx = r.deploymentTransaction();
      await expect(deployTx).to.emit(r, "MaxBuybackAmountSet").withArgs(0n, MAX_BUYBACK);
      await expect(deployTx).to.emit(r, "BuybackWindowSet").withArgs(0n, WINDOW);
      expect(await r.buybackCount()).to.equal(0n);
      expect(await r.openBuybacks()).to.deep.equal([]);
      expect(await r.remainingBurnCapacity()).to.equal(BURN_CAP);
      expect(await r.burnCapReached()).to.equal(false);
      await checkIdentities(f);
    });

    it("rejects zero addresses, non-contracts, equal tokens and wrong decimals", async function () {
      const f = await loadFixture(deployBridged);
      const F = await ethers.getContractFactory("BurnReserve");
      const edsd = await f.edsd.getAddress();
      const edm = await f.edm.getAddress();
      const Z = ethers.ZeroAddress;
      await expect(F.deploy(Z, edm, f.admin.address, 0, MAX_BUYBACK, WINDOW, PERIOD_CAP, PERIOD)).to.be.revertedWithCustomError(F, "ZeroAddress");
      await expect(F.deploy(edsd, Z, f.admin.address, 0, MAX_BUYBACK, WINDOW, PERIOD_CAP, PERIOD)).to.be.revertedWithCustomError(F, "ZeroAddress");
      await expect(F.deploy(edsd, edm, Z, 0, MAX_BUYBACK, WINDOW, PERIOD_CAP, PERIOD)).to.be.revertedWithCustomError(F, "AccessControlInvalidDefaultAdmin");
      await expect(F.deploy(edsd, edsd, f.admin.address, 0, MAX_BUYBACK, WINDOW, PERIOD_CAP, PERIOD)).to.be.revertedWithCustomError(F, "InvalidRecipient");
      await expect(F.deploy(f.stranger.address, edm, f.admin.address, 0, MAX_BUYBACK, WINDOW, PERIOD_CAP, PERIOD))
        .to.be.revertedWithCustomError(F, "NotAContract").withArgs(f.stranger.address);
      await expect(F.deploy(edsd, f.stranger.address, f.admin.address, 0, MAX_BUYBACK, WINDOW, PERIOD_CAP, PERIOD))
        .to.be.revertedWithCustomError(F, "NotAContract").withArgs(f.stranger.address);
      // tokens swapped: EDM where EDSD belongs
      await expect(F.deploy(edm, edsd, f.admin.address, 0, MAX_BUYBACK, WINDOW, PERIOD_CAP, PERIOD))
        .to.be.revertedWithCustomError(F, "WrongDecimals").withArgs(edm, 6, 18);
      const edm6 = await (await ethers.getContractFactory("MockOddEDM")).deploy(6);
      await expect(F.deploy(edsd, await edm6.getAddress(), f.admin.address, 0, MAX_BUYBACK, WINDOW, PERIOD_CAP, PERIOD))
        .to.be.revertedWithCustomError(F, "WrongDecimals").withArgs(await edm6.getAddress(), 18, 6);
    });

    it("rejects a zero buyback bound and a window outside 1 hour … 90 days", async function () {
      const f = await loadFixture(deployBridged);
      const F = await ethers.getContractFactory("BurnReserve");
      const edsd = await f.edsd.getAddress();
      const edm = await f.edm.getAddress();
      const a = f.admin.address;
      await expect(F.deploy(edsd, edm, a, 0, 0, WINDOW, PERIOD_CAP, PERIOD)).to.be.revertedWithCustomError(F, "ZeroAmount");
      for (const w of [0, 1, MIN_WINDOW - 1, MAX_WINDOW + 1, 365 * DAY]) {
        await expect(F.deploy(edsd, edm, a, 0, MAX_BUYBACK, w, PERIOD_CAP, PERIOD))
          .to.be.revertedWithCustomError(F, "InvalidBuybackWindow").withArgs(w, MIN_WINDOW, MAX_WINDOW);
      }
      // The two ends of the range, and the smallest bound, deploy.
      const low = await F.deploy(edsd, edm, a, 0, 1, MIN_WINDOW, PERIOD_CAP, PERIOD);
      expect(await low.maxBuybackAmount()).to.equal(1n);
      expect(await low.buybackWindow()).to.equal(BigInt(MIN_WINDOW));
      const high = await F.deploy(edsd, edm, a, 0, MAX, MAX_WINDOW, MAX, PERIOD);
      expect(await high.maxBuybackAmount()).to.equal(MAX);
      expect(await high.buybackWindow()).to.equal(BigInt(MAX_WINDOW));
      // The smallest buyback follows the period cap (rounded up), whatever the largest is.
      expect(await low.minBuybackAmount()).to.equal(MIN_BUYBACK);
      expect(await high.minBuybackAmount()).to.equal(MAX / 64n + 1n);
      // The hand-over delay of the admin is bounded.
      await expect(F.deploy(edsd, edm, a, 30 * DAY + 1, MAX_BUYBACK, WINDOW, PERIOD_CAP, PERIOD))
        .to.be.revertedWithCustomError(F, "DefaultAdminDelayTooLong").withArgs(30 * DAY + 1, 30 * DAY);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("access control", function () {
    it("only an operator can open, close and cancel; the admin is not an operator", async function () {
      const f = await loadFixture(funded);
      await open(f, u(100));
      for (const who of [f.stranger, f.admin, f.offRamp]) {
        const denied = (tx) =>
          expect(tx).to.be.revertedWithCustomError(f.reserve, "AccessControlUnauthorizedAccount")
            .withArgs(who.address, f.OPERATOR_ROLE);
        await denied(open(f, u(1), { from: who }));
        await denied(close(f, 1, e(1), { from: who }));
        await denied(cancel(f, 1, { from: who }));
      }
      await checkIdentities(f);
    });

    it("only the admin can sweep, even once the cap is reached", async function () {
      const f = await loadFixture(funded);
      for (const who of [f.stranger, f.operator]) {
        await expect(f.reserve.connect(who).sweepAfterCap(f.treasury.address))
          .to.be.revertedWithCustomError(f.reserve, "AccessControlUnauthorizedAccount")
          .withArgs(who.address, await f.reserve.DEFAULT_ADMIN_ROLE());
      }
    });

    it("only the admin grants and revokes the operator role; a revoked operator is locked out", async function () {
      const f = await loadFixture(funded);
      await expect(f.reserve.connect(f.operator).grantRole(f.OPERATOR_ROLE, f.operator2.address))
        .to.be.revertedWithCustomError(f.reserve, "AccessControlUnauthorizedAccount");
      await f.reserve.connect(f.admin).grantRole(f.OPERATOR_ROLE, f.operator2.address);
      await open(f, u(100), { from: f.operator2 });

      await f.reserve.connect(f.admin).revokeRole(f.OPERATOR_ROLE, f.operator.address);
      await expect(open(f, u(1))).to.be.revertedWithCustomError(f.reserve, "AccessControlUnauthorizedAccount");
      await expect(close(f, 1, e(1))).to.be.revertedWithCustomError(f.reserve, "AccessControlUnauthorizedAccount");
      await expect(cancel(f, 1)).to.be.revertedWithCustomError(f.reserve, "AccessControlUnauthorizedAccount");
    });

    it("a buyback opened by one operator can be closed by another, with that one's EDM", async function () {
      const f = await loadFixture(funded);
      await f.reserve.connect(f.admin).grantRole(f.OPERATOR_ROLE, f.operator2.address);
      await f.mintEdm(f.operator2, e(50));
      await f.edm.connect(f.operator2).approve(await f.reserve.getAddress(), MAX);
      await open(f, u(100));
      const before = await f.edm.balanceOf(f.operator.address);
      await close(f, 1, e(50), { from: f.operator2 });
      expect(await f.edm.balanceOf(f.operator2.address)).to.equal(0n);
      expect(await f.edm.balanceOf(f.operator.address)).to.equal(before);
      await checkIdentities(f);
    });

    it("the admin role moves in two steps, after the delay, and cannot be granted directly", async function () {
      const f = await loadFixture(deployBridged);
      const r = f.reserve;
      const ADMIN = await r.DEFAULT_ADMIN_ROLE();
      await expect(r.connect(f.admin).grantRole(ADMIN, f.newAdmin.address))
        .to.be.revertedWithCustomError(r, "AccessControlEnforcedDefaultAdminRules");
      await expect(r.connect(f.stranger).beginDefaultAdminTransfer(f.stranger.address))
        .to.be.revertedWithCustomError(r, "AccessControlUnauthorizedAccount");

      await r.connect(f.admin).beginDefaultAdminTransfer(f.newAdmin.address);
      // nothing has changed yet, and it is too early to accept
      expect(await r.defaultAdmin()).to.equal(f.admin.address);
      await expect(r.connect(f.newAdmin).acceptDefaultAdminTransfer())
        .to.be.revertedWithCustomError(r, "AccessControlEnforcedDefaultAdminDelay");
      await time.increase(ADMIN_DELAY + 1);
      await expect(r.connect(f.stranger).acceptDefaultAdminTransfer())
        .to.be.revertedWithCustomError(r, "AccessControlInvalidDefaultAdmin");
      await r.connect(f.newAdmin).acceptDefaultAdminTransfer();

      expect(await r.defaultAdmin()).to.equal(f.newAdmin.address);
      expect(await r.hasRole(ADMIN, f.admin.address)).to.equal(false);
      await expect(r.connect(f.admin).grantRole(f.OPERATOR_ROLE, f.stranger.address))
        .to.be.revertedWithCustomError(r, "AccessControlUnauthorizedAccount");
      await r.connect(f.newAdmin).grantRole(f.OPERATOR_ROLE, f.operator2.address);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("receiving", function () {
    it("counts plain EDSD transfers as received", async function () {
      const f = await loadFixture(deployBridged);
      expect(await f.reserve.totalEdsdReceived()).to.equal(0n);
      await fund(f, u(225));
      expect(await f.reserve.totalEdsdReceived()).to.equal(u(225));
      await fund(f, 1n);
      expect(await f.reserve.totalEdsdReceived()).to.equal(u(225) + 1n);
      await checkIdentities(f);
    });

    it("received does not move when EDSD leaves in a buyback, is covered, or comes back", async function () {
      const f = await loadFixture(funded);
      await open(f, u(4000));
      await open(f, u(1000));
      expect(await f.reserve.totalEdsdReceived()).to.equal(u(10_000));
      await close(f, 1, e(8000));
      expect(await f.reserve.totalEdsdReceived()).to.equal(u(10_000));
      await mintFree(f, f.operator, u(1000));
      await cancel(f, 2);
      expect(await f.reserve.totalEdsdReceived()).to.equal(u(10_000));
      await fund(f, u(5));
      expect(await f.reserve.totalEdsdReceived()).to.equal(u(10_005));
      const s = await checkIdentities(f);
      expect(s.balance).to.equal(u(6005));
      expect(s.covered).to.equal(u(4000));
      expect(s.returned).to.equal(u(1000));
      expect(s.withdrawn).to.equal(u(5000));
      expect(s.outstanding).to.equal(0n);
    });

    it("integration: a real settlement's burn share lands in the reserve and can be bought back", async function () {
      const t = await h.deployFixture();
      const edm = await (await ethers.getContractFactory("MockBridgedEDM")).deploy(t.recipient.address);
      const reserve = await (await ethers.getContractFactory("BurnReserve")).deploy(
        await t.edsd.getAddress(), await edm.getAddress(), t.admin.address, ADMIN_DELAY, MAX_BUYBACK, WINDOW,
        PERIOD_CAP, PERIOD
      );
      await reserve.connect(t.admin).setMinEdmPerEdsd(MIN_EDM_PER_EDSD);
      const reserveAddr = await reserve.getAddress();
      await t.settlement.connect(t.admin).setBurnReserve(reserveAddr);
      expect(await t.settlement.burnReserve()).to.equal(reserveAddr);
      // closed loop (D-30): the new reserve and the buyback desk must be participants
      await t.edsd.connect(t.admin).admitParticipants([reserveAddr, t.stranger.address]);

      const ORDER = id("PO-burn-1");
      await h.createAndFund(t, ORDER);
      expect(await reserve.totalEdsdReceived()).to.equal(0n);

      // 300,000 order, 30% tranche = 90,000; fee 0.50% = 450; burn share 225.
      await h.settleOk(t, ORDER, h.ON_BOARD);
      expect(await t.edsd.balanceOf(reserveAddr)).to.equal(u(225));
      expect(await reserve.totalEdsdReceived()).to.equal(u(225));
      expect(await t.edsd.balanceOf(t.treasury.address)).to.equal(u(225));

      // 40% tranche = 120,000; fee 600; burn share 300.
      await h.settleOk(t, ORDER, h.CUSTOMS);
      expect(await reserve.totalEdsdReceived()).to.equal(u(525));
      // the reserve's share is exactly what FeeRouter quotes as the burn share
      expect((await t.settlement.getOrder(ORDER)).feesCharged).to.equal(u(1050));

      // The operator buys back with the first 500 and burns 2,000 EDM for it.
      await reserve.connect(t.admin).grantRole(await reserve.OPERATOR_ROLE(), t.operator.address);
      await reserve.connect(t.operator).openBuyback(u(500), t.stranger.address, REF);
      expect(await t.edsd.balanceOf(t.stranger.address)).to.equal(u(500));
      await edm.connect(t.recipient).mint(t.operator.address, e(2000));
      await edm.connect(t.operator).approve(reserveAddr, e(2000));
      await reserve.connect(t.operator).closeBuyback(1, e(2000), PURCHASE);

      // The last milestone settles while the reserve is mid-life.
      await h.settleOk(t, ORDER, h.ARRIVAL_QA);

      expect(await reserve.totalEdsdReceived()).to.equal(u(750)); // half of the order's 1,500 fees
      expect(await reserve.totalEdsdCovered()).to.equal(u(500));
      expect(await reserve.edsdOutstanding()).to.equal(0n);
      expect(await t.edsd.balanceOf(reserveAddr)).to.equal(u(250));
      expect(await reserve.totalEdmBurned()).to.equal(e(2000));
      expect(await reserve.burnedBalance()).to.equal(e(2000));
      expect((await reserve.getBuyback(1)).priceE18).to.equal(e("0.25"));
      await checkIdentities({ reserve, edsd: t.edsd, edm, sink: await ethers.getContractAt("EdmSink", await reserve.sink()) });
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("openBuyback", function () {
    it("moves the EDSD to the off-ramp wallet and records an OPEN buyback", async function () {
      const f = await loadFixture(funded);
      const tx = await open(f, u(4000));
      const openedAt = BigInt(await time.latest());
      await expect(tx).to.emit(f.reserve, "BuybackOpened")
        .withArgs(1n, f.operator.address, f.offRamp.address, u(4000), REF, openedAt + BigInt(WINDOW));
      await expect(tx).to.changeTokenBalances(f.edsd, [f.reserve, f.offRamp], [-u(4000), u(4000)]);

      const b = await f.reserve.getBuyback(1);
      expect(Number(b.state)).to.equal(State.OPEN);
      expect(b.to).to.equal(f.offRamp.address);
      expect(b.openedAt).to.equal(BigInt(await time.latest()));
      expect(b.dueAt).to.equal(openedAt + BigInt(WINDOW));
      expect(await f.reserve.isOverdue(1)).to.equal(false);
      expect(b.resolvedAt).to.equal(0n);
      expect(b.edsdAmount).to.equal(u(4000));
      expect(b.edmBought).to.equal(0n);
      expect(b.edmBurned).to.equal(0n);
      expect(b.priceE18).to.equal(0n);
      expect(b.ref).to.equal(REF);
      expect(b.resolveRef).to.equal(ethers.ZeroHash);

      expect(await f.reserve.buybackCount()).to.equal(1n);
      expect(await f.reserve.openBuybacks()).to.deep.equal([1n]);
      expect(await f.reserve.totalEdsdWithdrawn()).to.equal(u(4000));
      expect(await f.reserve.edsdOutstanding()).to.equal(u(4000));
      expect(await f.reserve.totalEdsdCovered()).to.equal(0n);
      expect(await f.reserve.totalEdsdReceived()).to.equal(u(10_000));
      await checkIdentities(f);
    });

    it("returns the id; ids count up from 1", async function () {
      const f = await loadFixture(funded);
      expect(await f.reserve.connect(f.operator).openBuyback.staticCall(u(100), f.offRamp.address, REF)).to.equal(1n);
      await open(f, u(100));
      expect(await f.reserve.connect(f.operator).openBuyback.staticCall(u(100), f.offRamp.address, REF)).to.equal(2n);
      await open(f, u(100));
      expect(await f.reserve.buybackCount()).to.equal(2n);
    });

    it("can take the whole balance, and not one unit more", async function () {
      const f = await loadFixture(deployBridged);
      await fund(f, u(2500));
      await expect(open(f, u(2500) + 1n))
        .to.be.revertedWithCustomError(f.reserve, "InsufficientReserve").withArgs(u(2500), u(2500) + 1n);
      await open(f, u(2500));
      expect(await f.edsd.balanceOf(await f.reserve.getAddress())).to.equal(0n);
      await expect(open(f, u(100))).to.be.revertedWithCustomError(f.reserve, "InsufficientReserve").withArgs(0n, u(100));
      await checkIdentities(f);
    });

    it("refuses a buyback below minBuybackAmount (periodCap / 64), before the overdue lock, the open slots and the balance are looked at", async function () {
      const f = await loadFixture(funded);
      const r = f.reserve;
      expect(await r.minBuybackAmount()).to.equal(MIN_BUYBACK);
      for (const small of [1n, u(1), u(50), MIN_BUYBACK - 1n]) {
        await expect(open(f, small)).to.be.revertedWithCustomError(r, "BuybackTooSmall").withArgs(small, MIN_BUYBACK);
      }
      expect(await r.buybackCount()).to.equal(0n);
      await open(f, MIN_BUYBACK); // exactly the minimum opens
      // Too small is reported before "overdue" …
      await time.increase(WINDOW + 1);
      await expect(open(f, 1n)).to.be.revertedWithCustomError(r, "BuybackTooSmall").withArgs(1n, MIN_BUYBACK);
      await expect(open(f, MIN_BUYBACK)).to.be.revertedWithCustomError(r, "BuybackOverdue").withArgs(1n);
      // … and after "too large" (the two bounds are checked together, largest first).
      await expect(open(f, MAX_BUYBACK + 1n)).to.be.revertedWithCustomError(r, "BuybackTooLarge");
      await checkIdentities(f);
    });

    it("rejects a zero amount, a zero or invalid recipient and a zero reference", async function () {
      const f = await loadFixture(funded);
      const r = f.reserve.connect(f.operator);
      await expect(r.openBuyback(0, f.offRamp.address, REF)).to.be.revertedWithCustomError(f.reserve, "ZeroAmount");
      await expect(r.openBuyback(u(1), ethers.ZeroAddress, REF)).to.be.revertedWithCustomError(f.reserve, "ZeroAddress");
      await expect(r.openBuyback(u(1), await f.reserve.getAddress(), REF))
        .to.be.revertedWithCustomError(f.reserve, "InvalidRecipient").withArgs(await f.reserve.getAddress());
      await expect(r.openBuyback(u(1), await f.edsd.getAddress(), REF))
        .to.be.revertedWithCustomError(f.reserve, "InvalidRecipient").withArgs(await f.edsd.getAddress());
      await expect(r.openBuyback(u(1), f.offRamp.address, ethers.ZeroHash))
        .to.be.revertedWithCustomError(f.reserve, "ZeroReference");
      expect(await f.reserve.buybackCount()).to.equal(0n);
      await checkIdentities(f);
    });

    it("allows at most MAX_OPEN_BUYBACKS open at once; closing or cancelling frees a slot", async function () {
      const f = await loadFixture(funded);
      for (let i = 0; i < MAX_OPEN; i++) await open(f, u(100));
      expect((await f.reserve.openBuybacks()).length).to.equal(MAX_OPEN);
      await expect(open(f, u(100)))
        .to.be.revertedWithCustomError(f.reserve, "TooManyOpenBuybacks").withArgs(BigInt(MAX_OPEN));
      await checkIdentities(f, "full");

      await close(f, 3, e(10));
      await open(f, u(100)); // id 9
      await expect(open(f, u(100))).to.be.revertedWithCustomError(f.reserve, "TooManyOpenBuybacks");

      await mintFree(f, f.operator, u(100));
      await cancel(f, 8);
      await open(f, u(100)); // id 10
      await expect(open(f, u(100))).to.be.revertedWithCustomError(f.reserve, "TooManyOpenBuybacks");

      const ids = [...(await f.reserve.openBuybacks())].sort((a, b) => (a < b ? -1 : 1));
      expect(ids).to.deep.equal([1n, 2n, 4n, 5n, 6n, 7n, 9n, 10n]);
      await checkIdentities(f, "after churn");

      // drain the list completely, in an awkward order
      for (const i of [10, 1, 5, 9, 2, 7, 4, 6]) await close(f, i, e(1));
      expect(await f.reserve.openBuybacks()).to.deep.equal([]);
      await checkIdentities(f, "drained");
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("closeBuyback (bridged EDM → sink)", function () {
    it("pulls the EDM from the operator into the sink and records the burn and the price", async function () {
      const f = await loadFixture(funded);
      await open(f, u(4000));
      const supply = await f.edm.totalSupply();
      const tx = await close(f, 1, e(16_000));
      // 4,000 EDSD for 16,000 EDM → 0.25 EDSD per EDM
      await expect(tx).to.emit(f.reserve, "BuybackClosed")
        .withArgs(1n, f.operator.address, u(4000), e(16_000), e(16_000), e("0.25"), PURCHASE, false, false);
      await expect(tx).to.not.emit(f.reserve, "SupplyFloorReached");
      await expect(tx).to.changeTokenBalances(f.edm, [f.operator, f.sink, f.reserve], [-e(16_000), e(16_000), 0n]);

      const b = await f.reserve.getBuyback(1);
      expect(Number(b.state)).to.equal(State.CLOSED);
      expect(b.resolvedAt).to.equal(BigInt(await time.latest()));
      expect(b.edsdAmount).to.equal(u(4000));
      expect(b.edmBought).to.equal(e(16_000));
      expect(b.edmBurned).to.equal(e(16_000));
      expect(b.priceE18).to.equal(e("0.25"));
      expect(b.ref).to.equal(REF);
      expect(b.resolveRef).to.equal(PURCHASE);

      expect(await f.reserve.totalEdmBurned()).to.equal(e(16_000));
      expect(await f.reserve.totalEdmSunk()).to.equal(e(16_000));
      expect(await f.reserve.totalEdmDestroyedInSupply()).to.equal(0n);
      expect(await f.reserve.burnedBalance()).to.equal(e(16_000));
      expect(await f.reserve.remainingBurnCapacity()).to.equal(BURN_CAP - e(16_000));
      expect(await f.reserve.totalEdsdCovered()).to.equal(u(4000));
      expect(await f.reserve.edsdOutstanding()).to.equal(0n);
      expect(await f.reserve.openBuybacks()).to.deep.equal([]);
      // a bridged token's supply on L2 is untouched: the EDM sits in the sink
      expect(await f.edm.totalSupply()).to.equal(supply);
      await checkIdentities(f);
    });

    it("returns the amount burned", async function () {
      const f = await loadFixture(funded);
      await open(f, u(100));
      expect(await f.reserve.connect(f.operator).closeBuyback.staticCall(1, e(7), PURCHASE)).to.equal(e(7));
    });

    it("the bridged token really refuses a holder's burn, so the sink is the only way", async function () {
      const f = await loadFixture(funded);
      await expect(f.edm.connect(f.operator)["burn(address,uint256)"](f.operator.address, 1n))
        .to.be.revertedWithCustomError(f.edm, "OnlyBridge");
      expect(f.edm.interface.fragments.some((x) => x.type === "function" && x.format("sighash") === "burn(uint256)"))
        .to.equal(false);
    });

    it("rejects a zero EDM amount, a zero reference, an unknown id and a buyback that is not open", async function () {
      const f = await loadFixture(funded);
      await open(f, u(100));
      await open(f, u(100));
      await expect(close(f, 1, 0n)).to.be.revertedWithCustomError(f.reserve, "ZeroAmount");
      await expect(close(f, 1, e(1), { ref: ethers.ZeroHash })).to.be.revertedWithCustomError(f.reserve, "ZeroReference");
      await expect(close(f, 0, e(1))).to.be.revertedWithCustomError(f.reserve, "UnknownBuyback").withArgs(0n);
      await expect(close(f, 3, e(1))).to.be.revertedWithCustomError(f.reserve, "UnknownBuyback").withArgs(3n);

      await close(f, 1, e(1));
      await expect(close(f, 1, e(1)))
        .to.be.revertedWithCustomError(f.reserve, "BuybackNotOpen").withArgs(1n, State.CLOSED);
      await mintFree(f, f.operator, u(100));
      await cancel(f, 2);
      await expect(close(f, 2, e(1)))
        .to.be.revertedWithCustomError(f.reserve, "BuybackNotOpen").withArgs(2n, State.CANCELLED);
      expect(await f.reserve.totalEdmBurned()).to.equal(e(1));
      await checkIdentities(f);
    });

    it("reverts, changing nothing, without enough allowance or EDM", async function () {
      const f = await loadFixture(funded);
      await open(f, u(100));
      await f.edm.connect(f.operator).approve(await f.reserve.getAddress(), e(5) - 1n);
      await expect(close(f, 1, e(5))).to.be.revertedWithCustomError(f.edm, "ERC20InsufficientAllowance");
      await f.edm.connect(f.operator).approve(await f.reserve.getAddress(), MAX);
      const bal = await f.edm.balanceOf(f.operator.address);
      await expect(close(f, 1, bal + 1n)).to.be.revertedWithCustomError(f.edm, "ERC20InsufficientBalance");

      expect(Number((await f.reserve.getBuyback(1)).state)).to.equal(State.OPEN);
      expect(await f.reserve.totalEdmBurned()).to.equal(0n);
      expect(await f.reserve.edsdOutstanding()).to.equal(u(100));
      await checkIdentities(f);
    });

    it("EDM sent straight to the sink shows in burnedBalance but not in totalEdmBurned", async function () {
      const f = await loadFixture(funded);
      await open(f, u(100));
      await close(f, 1, e(40));
      await f.edm.connect(f.operator).transfer(await f.sink.getAddress(), e(3));
      expect(await f.reserve.burnedBalance()).to.equal(e(43));
      expect(await f.reserve.totalEdmSunk()).to.equal(e(40));
      expect(await f.reserve.totalEdmBurned()).to.equal(e(40));
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("closeBuyback (burnable EDM → real burn)", function () {
    it("burns in supply when the token lets its holder burn; the sink stays empty", async function () {
      const f = await loadFixture(fundedBurnable);
      await open(f, u(4000));
      const supply = await f.edm.totalSupply();
      const tx = await close(f, 1, e(16_000));
      await expect(tx).to.emit(f.reserve, "BuybackClosed")
        .withArgs(1n, f.operator.address, u(4000), e(16_000), e(16_000), e("0.25"), PURCHASE, true, false);
      await expect(tx).to.changeTokenBalances(f.edm, [f.operator, f.sink, f.reserve], [-e(16_000), 0n, 0n]);

      expect(await f.edm.totalSupply()).to.equal(supply - e(16_000));
      expect(await f.reserve.totalEdmBurned()).to.equal(e(16_000));
      expect(await f.reserve.totalEdmDestroyedInSupply()).to.equal(e(16_000));
      expect(await f.reserve.totalEdmSunk()).to.equal(0n);
      expect(await f.reserve.burnedBalance()).to.equal(0n);
      await checkIdentities(f);
    });

    it("stray EDM already sitting in the reserve is neither burned nor counted", async function () {
      const f = await loadFixture(fundedBurnable);
      const reserveAddr = await f.reserve.getAddress();
      await f.edm.mint(reserveAddr, e(9));
      await open(f, u(100));
      const supply = await f.edm.totalSupply();
      await close(f, 1, e(50));
      expect(await f.edm.balanceOf(reserveAddr)).to.equal(e(9));
      expect(await f.edm.totalSupply()).to.equal(supply - e(50));
      expect(await f.reserve.totalEdmBurned()).to.equal(e(50));
      expect(await f.reserve.totalEdmBurnedStray()).to.equal(0n);
      await checkIdentities(f, "stray untouched by a close", { strayHeld: e(9) });
    });

    it("the cap works the same on the burnable path", async function () {
      const f = await loadFixture(fundedBurnable);
      await f.edm.mint(f.operator.address, BURN_CAP);
      await open(f, u(100));
      await open(f, u(100));
      await close(f, 1, BURN_CAP - e(1));
      const before = await f.edm.balanceOf(f.operator.address);
      const supply = await f.edm.totalSupply();
      // Only 1 of the 5 EDM fits: 20 of the 100 EDSD are covered, the operator returns the other 80.
      await f.edsd.connect(f.offRamp).transfer(f.operator.address, u(80));
      const tx = close(f, 2, e(5));
      await expect(tx).to.emit(f.reserve, "SupplyFloorReached").withArgs(2n, e(1), e(4), BURN_CAP);
      await expect(tx).to.emit(f.reserve, "BuybackRemainderReturned").withArgs(2n, f.operator.address, u(80));
      expect(await f.edm.balanceOf(f.operator.address)).to.equal(before - e(1));
      expect(await f.edm.totalSupply()).to.equal(supply - e(1));
      expect(await f.reserve.totalEdmDestroyedInSupply()).to.equal(BURN_CAP);
      await checkIdentities(f);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("closeBuyback does not trust the token's burn", function () {
    const Mode = { NOOP: 0, HALF: 1, MOVE: 2, REVERT: 3, HONEST: 4 };

    it("a burn that claims success but burns nothing → the EDM goes to the sink", async function () {
      const f = await loadFixture(fundedOdd);
      await f.edm.setMode(Mode.NOOP);
      await open(f, u(100));
      const tx = await close(f, 1, e(50));
      await expect(tx).to.emit(f.reserve, "BuybackClosed")
        .withArgs(1n, f.operator.address, u(100), e(50), e(50), anyValue, PURCHASE, false, false);
      expect(await f.reserve.burnedBalance()).to.equal(e(50));
      expect(await f.reserve.totalEdmSunk()).to.equal(e(50));
      await checkIdentities(f);
    });

    it("a burn that reverts → the EDM goes to the sink", async function () {
      const f = await loadFixture(fundedOdd);
      await f.edm.setMode(Mode.REVERT);
      await open(f, u(100));
      await close(f, 1, e(50));
      expect(await f.reserve.burnedBalance()).to.equal(e(50));
      expect(await f.reserve.totalEdmDestroyedInSupply()).to.equal(0n);
      await checkIdentities(f);
    });

    it("an honest burn → counted as destroyed in supply", async function () {
      const f = await loadFixture(fundedOdd);
      await f.edm.setMode(Mode.HONEST);
      await open(f, u(100));
      await close(f, 1, e(50));
      expect(await f.reserve.burnedBalance()).to.equal(0n);
      expect(await f.reserve.totalEdmDestroyedInSupply()).to.equal(e(50));
      await checkIdentities(f);
    });

    it("a burn that burns only part, or moves the tokens elsewhere → the close reverts", async function () {
      const f = await loadFixture(fundedOdd);
      await open(f, u(100));
      for (const mode of [Mode.HALF, Mode.MOVE]) {
        await f.edm.setMode(mode);
        await expect(close(f, 1, e(50))).to.be.revertedWithCustomError(f.reserve, "BurnInconsistent");
      }
      expect(Number((await f.reserve.getBuyback(1)).state)).to.equal(State.OPEN);
      expect(await f.reserve.totalEdmBurned()).to.equal(0n);
      await checkIdentities(f);
    });

    it("a token that delivers less than it was asked to transfer → the close reverts", async function () {
      const f = await loadFixture(fundedOdd);
      await f.edm.setMode(Mode.REVERT);
      await f.edm.setTransferFeeBps(100);
      await open(f, u(100));
      await expect(close(f, 1, e(50)))
        .to.be.revertedWithCustomError(f.reserve, "TransferMismatch")
        .withArgs(await f.edm.getAddress(), e(50), e("49.5"));
      await checkIdentities(f);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("cancelBuyback", function () {
    it("pulls the same EDSD back from the caller and marks the buyback CANCELLED", async function () {
      const f = await loadFixture(funded);
      await open(f, u(4000));
      // the off-ramp wallet sends the EDSD back to the operator, who returns it
      await f.edsd.connect(f.offRamp).transfer(f.operator.address, u(4000));
      const tx = await cancel(f, 1);
      await expect(tx).to.emit(f.reserve, "BuybackCancelled").withArgs(1n, f.operator.address, u(4000), REASON, false);
      await expect(tx).to.changeTokenBalances(f.edsd, [f.operator, f.reserve], [-u(4000), u(4000)]);

      const b = await f.reserve.getBuyback(1);
      expect(Number(b.state)).to.equal(State.CANCELLED);
      expect(b.resolvedAt).to.equal(BigInt(await time.latest()));
      expect(b.edsdAmount).to.equal(u(4000));
      expect(b.edmBurned).to.equal(0n);
      expect(b.priceE18).to.equal(0n);
      expect(b.resolveRef).to.equal(REASON);

      expect(await f.reserve.edsdOutstanding()).to.equal(0n);
      expect(await f.reserve.totalEdsdReturned()).to.equal(u(4000));
      expect(await f.reserve.totalEdsdWithdrawn()).to.equal(u(4000));
      expect(await f.reserve.totalEdsdCovered()).to.equal(0n);
      expect(await f.reserve.totalEdsdReceived()).to.equal(u(10_000));
      expect(await f.reserve.totalEdmBurned()).to.equal(0n);
      expect(await f.reserve.openBuybacks()).to.deep.equal([]);
      await checkIdentities(f);

      // the returned EDSD can go out again (as far as the period cap allows: it counts every
      // buyback opened in the period, cancelled or not — 4,000 of 6,400 are used)
      await open(f, u(2400));
      expect(await f.reserve.totalEdsdWithdrawn()).to.equal(u(6400));
      expect(await f.reserve.totalEdsdReceived()).to.equal(u(10_000));
      await checkIdentities(f);
    });

    it("rejects a zero reason, an unknown id and a buyback that is not open", async function () {
      const f = await loadFixture(funded);
      await open(f, u(100));
      await open(f, u(100));
      await mintFree(f, f.operator, u(500));
      await expect(cancel(f, 1, { reason: ethers.ZeroHash })).to.be.revertedWithCustomError(f.reserve, "ZeroReference");
      await expect(cancel(f, 0)).to.be.revertedWithCustomError(f.reserve, "UnknownBuyback").withArgs(0n);
      await expect(cancel(f, 3)).to.be.revertedWithCustomError(f.reserve, "UnknownBuyback").withArgs(3n);
      await cancel(f, 1);
      await expect(cancel(f, 1))
        .to.be.revertedWithCustomError(f.reserve, "BuybackNotOpen").withArgs(1n, State.CANCELLED);
      await close(f, 2, e(1));
      await expect(cancel(f, 2))
        .to.be.revertedWithCustomError(f.reserve, "BuybackNotOpen").withArgs(2n, State.CLOSED);
      await checkIdentities(f);
    });

    it("no partial cancel: the caller must hold and have approved the whole amount", async function () {
      const f = await loadFixture(funded);
      await open(f, u(4000));
      await mintFree(f, f.operator, u(4000) - 1n);
      await expect(cancel(f, 1)).to.be.revertedWithCustomError(f.edsd, "ERC20InsufficientBalance");
      await mintFree(f, f.operator, 1n);
      await f.edsd.connect(f.operator).approve(await f.reserve.getAddress(), u(4000) - 1n);
      await expect(cancel(f, 1)).to.be.revertedWithCustomError(f.edsd, "ERC20InsufficientAllowance");
      expect(Number((await f.reserve.getBuyback(1)).state)).to.equal(State.OPEN);
      expect(await f.reserve.edsdOutstanding()).to.equal(u(4000));
      await f.edsd.connect(f.operator).approve(await f.reserve.getAddress(), u(4000));
      await cancel(f, 1);
      await checkIdentities(f);
    });

    it("EDSD sent back by a plain transfer does NOT cancel: it counts as received, the buyback stays outstanding", async function () {
      const f = await loadFixture(funded);
      await open(f, u(4000));
      await f.edsd.connect(f.offRamp).transfer(await f.reserve.getAddress(), u(4000));
      expect(await f.reserve.edsdOutstanding()).to.equal(u(4000));
      expect(await f.reserve.totalEdsdReceived()).to.equal(u(14_000));
      await checkIdentities(f);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("the supply floor (BURN_CAP)", function () {
    async function nearCap() {
      const f = await deployBridged();
      await fund(f, u(10_000));
      await f.mintEdm(f.operator, BURN_CAP);
      return f;
    }

    it("burning exactly to the cap succeeds and announces the floor", async function () {
      const f = await loadFixture(nearCap);
      await open(f, u(1000));
      const tx = await close(f, 1, BURN_CAP);
      await expect(tx).to.emit(f.reserve, "SupplyFloorReached").withArgs(1n, BURN_CAP, 0n, BURN_CAP);
      await expect(tx).to.emit(f.reserve, "BuybackClosed")
        .withArgs(1n, f.operator.address, u(1000), BURN_CAP, BURN_CAP, anyValue, PURCHASE, false, false);
      expect(await f.reserve.totalEdmBurned()).to.equal(BURN_CAP);
      expect(await f.reserve.remainingBurnCapacity()).to.equal(0n);
      expect(await f.reserve.burnCapReached()).to.equal(true);
      expect(await f.reserve.burnedBalance()).to.equal(BURN_CAP);
      // 500M − 400M: what is left of the supply is the 100M floor
      expect(e(500_000_000) - (await f.reserve.totalEdmBurned())).to.equal(e(100_000_000));
      await checkIdentities(f);
    });

    it("one unit below the cap is not the cap", async function () {
      const f = await loadFixture(nearCap);
      await open(f, u(1000));
      await expect(close(f, 1, BURN_CAP - 1n)).to.not.emit(f.reserve, "SupplyFloorReached");
      expect(await f.reserve.burnCapReached()).to.equal(false);
      expect(await f.reserve.remainingBurnCapacity()).to.equal(1n);
      await open(f, u(100)); // still allowed
      await expect(f.reserve.connect(f.admin).sweepAfterCap(f.treasury.address))
        .to.be.revertedWithCustomError(f.reserve, "BurnCapNotReached").withArgs(BURN_CAP - 1n, BURN_CAP);
      // The last wei: 100 EDSD need at least 100 wei of EDM under the bound; 1 wei fits, so 1 of
      // the 100 EDSD is covered and the other 99 come back.
      await f.edsd.connect(f.offRamp).transfer(f.operator.address, u(99));
      const last = close(f, 2, 100n);
      await expect(last).to.emit(f.reserve, "SupplyFloorReached").withArgs(2n, 1n, 99n, BURN_CAP);
      await expect(last).to.emit(f.reserve, "BuybackRemainderReturned").withArgs(2n, f.operator.address, u(99));
      await checkIdentities(f);
    });

    it("a close that crosses the cap burns only the remainder, covers the EDSD pro rata and takes the rest of the EDSD back", async function () {
      const f = await loadFixture(nearCap);
      await open(f, u(1000));
      await open(f, u(500));
      await close(f, 1, BURN_CAP - e(1));

      // 1 of the 5 EDM fits under the cap: 100 of the 500 EDSD are covered, 400 must come back.
      await f.edsd.connect(f.offRamp).transfer(f.operator.address, u(400));
      const before = await f.edm.balanceOf(f.operator.address);
      expect(await f.reserve.connect(f.operator).closeBuyback.staticCall(2, e(5), PURCHASE)).to.equal(e(1));
      const tx = await close(f, 2, e(5));
      // price is the purchase price: 500 EDSD for the 5 EDM bought = 100 per EDM
      await expect(tx).to.emit(f.reserve, "BuybackClosed")
        .withArgs(2n, f.operator.address, u(100), e(5), e(1), e(100), PURCHASE, false, false);
      await expect(tx).to.emit(f.reserve, "BuybackRemainderReturned").withArgs(2n, f.operator.address, u(400));
      await expect(tx).to.changeTokenBalances(f.edsd, [f.operator, f.reserve], [-u(400), u(400)]);
      await expect(tx).to.emit(f.reserve, "SupplyFloorReached").withArgs(2n, e(1), e(4), BURN_CAP);
      expect(await f.edm.balanceOf(f.operator.address)).to.equal(before - e(1));
      expect(await f.edm.balanceOf(await f.reserve.getAddress())).to.equal(0n);

      const b = await f.reserve.getBuyback(2);
      expect(Number(b.state)).to.equal(State.CLOSED);
      expect(b.edmBought).to.equal(e(5));
      expect(b.edmBurned).to.equal(e(1));
      expect(b.priceE18).to.equal(e(100));
      expect(b.edsdAmount).to.equal(u(500));
      expect(b.edsdCovered).to.equal(u(100));
      expect(await f.reserve.totalEdmBurned()).to.equal(BURN_CAP);
      expect(await f.reserve.burnedBalance()).to.equal(BURN_CAP);
      expect(await f.reserve.totalEdsdCovered()).to.equal(u(1100));
      expect(await f.reserve.totalEdsdReturned()).to.equal(u(400));
      expect(await f.reserve.edsdOutstanding()).to.equal(0n);
      await checkIdentities(f);
    });

    it("a crossing close needs allowance only for what is burned", async function () {
      const f = await loadFixture(nearCap);
      await open(f, u(1000));
      await open(f, u(500));
      await close(f, 1, BURN_CAP - e(1));
      await f.edm.connect(f.operator).approve(await f.reserve.getAddress(), e(1));
      await f.edsd.connect(f.offRamp).transfer(f.operator.address, u(400)); // the uncovered EDSD comes back
      await close(f, 2, e(5));
      expect(await f.reserve.totalEdmBurned()).to.equal(BURN_CAP);
    });

    it("after the cap: nothing opens, nothing closes, open buybacks can only be cancelled", async function () {
      const f = await loadFixture(nearCap);
      await open(f, u(1000));
      await open(f, u(500)); // still open when the cap is hit
      await close(f, 1, BURN_CAP);

      await expect(open(f, u(1))).to.be.revertedWithCustomError(f.reserve, "BurnCapReached");
      await expect(close(f, 2, e(1))).to.be.revertedWithCustomError(f.reserve, "BurnCapReached");
      expect(await f.reserve.totalEdmBurned()).to.equal(BURN_CAP);
      expect(await f.reserve.edsdOutstanding()).to.equal(u(500));

      await f.edsd.connect(f.offRamp).transfer(f.operator.address, u(500));
      await cancel(f, 2);
      expect(await f.reserve.edsdOutstanding()).to.equal(0n);
      await expect(open(f, u(1))).to.be.revertedWithCustomError(f.reserve, "BurnCapReached");
      await checkIdentities(f);
    });

    it("sweepAfterCap: refused before the cap, moves everything to the treasury after it", async function () {
      const f = await loadFixture(nearCap);
      const admin = f.reserve.connect(f.admin);
      await expect(admin.sweepAfterCap(f.treasury.address))
        .to.be.revertedWithCustomError(f.reserve, "BurnCapNotReached").withArgs(0n, BURN_CAP);

      await open(f, u(1000));
      await open(f, u(500));
      await close(f, 1, BURN_CAP);

      await expect(admin.sweepAfterCap(ethers.ZeroAddress)).to.be.revertedWithCustomError(f.reserve, "ZeroAddress");
      await expect(admin.sweepAfterCap(await f.reserve.getAddress()))
        .to.be.revertedWithCustomError(f.reserve, "InvalidRecipient");
      await expect(admin.sweepAfterCap(await f.edsd.getAddress()))
        .to.be.revertedWithCustomError(f.reserve, "InvalidRecipient");
      expect(await admin.sweepAfterCap.staticCall(f.treasury.address)).to.equal(u(8500));

      const tx = await admin.sweepAfterCap(f.treasury.address);
      await expect(tx).to.emit(f.reserve, "SweptAfterCap").withArgs(f.treasury.address, u(8500));
      await expect(tx).to.changeTokenBalances(f.edsd, [f.reserve, f.treasury], [-u(8500), u(8500)]);
      expect(await f.reserve.totalEdsdSwept()).to.equal(u(8500));
      expect(await f.reserve.totalEdsdReceived()).to.equal(u(10_000));
      await checkIdentities(f, "swept");

      await expect(admin.sweepAfterCap(f.treasury.address)).to.be.revertedWithCustomError(f.reserve, "NothingToSweep");

      // later fees and the returned buyback can be swept too
      await fund(f, u(225));
      await f.edsd.connect(f.offRamp).transfer(f.operator.address, u(500));
      await cancel(f, 2);
      await admin.sweepAfterCap(f.treasury.address);
      expect(await f.edsd.balanceOf(f.treasury.address)).to.equal(u(9225));
      expect(await f.reserve.totalEdsdSwept()).to.equal(u(9225));
      expect(await f.reserve.totalEdsdReceived()).to.equal(u(10_225));
      const s = await checkIdentities(f, "swept twice");
      expect(s.balance).to.equal(0n);
      expect(s.covered).to.equal(u(1000));
      expect(s.returned).to.equal(u(500));
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("the bound on a single buyback (maxBuybackAmount)", function () {
    /// A period cap of three times the bound, so that the bound on ONE buyback is what binds.
    async function rich() {
      const f = await deploy("bridged", { periodCap: MAX_BUYBACK * 3n });
      await fund(f, MAX_BUYBACK * 3n);
      return f;
    }
    async function poor() {
      const f = await deployBridged();
      await fund(f, u(1000));
      return f;
    }

    it("a buyback of exactly the bound opens; one unit more reverts", async function () {
      const f = await loadFixture(rich);
      await expect(open(f, MAX_BUYBACK + 1n))
        .to.be.revertedWithCustomError(f.reserve, "BuybackTooLarge").withArgs(MAX_BUYBACK + 1n, MAX_BUYBACK);
      await expect(open(f, MAX_BUYBACK * 3n))
        .to.be.revertedWithCustomError(f.reserve, "BuybackTooLarge").withArgs(MAX_BUYBACK * 3n, MAX_BUYBACK);
      expect(await f.reserve.buybackCount()).to.equal(0n);
      await open(f, MAX_BUYBACK);
      expect(await f.reserve.edsdOutstanding()).to.equal(MAX_BUYBACK);
      // The bound is per buyback: a second one of the same size is allowed.
      await open(f, MAX_BUYBACK);
      await checkIdentities(f);
    });

    it("the bound is checked before the reserve's balance", async function () {
      const f = await loadFixture(poor); // 1,000 EDSD in the reserve
      await expect(open(f, MAX_BUYBACK + 1n)).to.be.revertedWithCustomError(f.reserve, "BuybackTooLarge");
      await expect(open(f, MAX_BUYBACK)).to.be.revertedWithCustomError(f.reserve, "InsufficientReserve");
    });

    it("only the admin changes it; zero is refused; the change is announced and applies to new buybacks only", async function () {
      const f = await loadFixture(rich);
      const r = f.reserve;
      for (const who of [f.operator, f.stranger]) {
        await expect(r.connect(who).setMaxBuybackAmount(u(1)))
          .to.be.revertedWithCustomError(r, "AccessControlUnauthorizedAccount")
          .withArgs(who.address, await r.DEFAULT_ADMIN_ROLE());
      }
      await expect(r.connect(f.admin).setMaxBuybackAmount(0)).to.be.revertedWithCustomError(r, "ZeroAmount");
      expect(await r.maxBuybackAmount()).to.equal(MAX_BUYBACK);

      await open(f, MAX_BUYBACK); // id 1, under the old bound
      await expect(r.connect(f.admin).setMaxBuybackAmount(u(500)))
        .to.emit(r, "MaxBuybackAmountSet").withArgs(MAX_BUYBACK, u(500));
      expect(await r.maxBuybackAmount()).to.equal(u(500));
      await expect(open(f, u(500) + 1n))
        .to.be.revertedWithCustomError(r, "BuybackTooLarge").withArgs(u(500) + 1n, u(500));
      await open(f, u(500));
      // The larger buyback opened earlier is untouched and closes normally.
      await close(f, 1, e(10));
      await r.connect(f.admin).setMaxBuybackAmount(MAX_BUYBACK * 2n);
      await open(f, MAX_BUYBACK + 1n);
      await checkIdentities(f);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("the deadline of a buyback (buybackWindow) and the overdue lock", function () {
    it("only the admin sets the window, within 1 hour … 90 days; open buybacks keep their deadline", async function () {
      const f = await loadFixture(funded);
      const r = f.reserve;
      for (const who of [f.operator, f.stranger]) {
        await expect(r.connect(who).setBuybackWindow(DAY))
          .to.be.revertedWithCustomError(r, "AccessControlUnauthorizedAccount")
          .withArgs(who.address, await r.DEFAULT_ADMIN_ROLE());
      }
      for (const w of [0, MIN_WINDOW - 1, MAX_WINDOW + 1]) {
        await expect(r.connect(f.admin).setBuybackWindow(w))
          .to.be.revertedWithCustomError(r, "InvalidBuybackWindow").withArgs(w, MIN_WINDOW, MAX_WINDOW);
      }
      await open(f, u(100)); // id 1: due in 7 days
      const due1 = (await r.getBuyback(1)).dueAt;

      await expect(r.connect(f.admin).setBuybackWindow(MIN_WINDOW))
        .to.emit(r, "BuybackWindowSet").withArgs(WINDOW, MIN_WINDOW);
      expect(await r.buybackWindow()).to.equal(BigInt(MIN_WINDOW));
      await open(f, u(100)); // id 2: due in 1 hour
      const b2 = await r.getBuyback(2);
      expect(b2.dueAt).to.equal(b2.openedAt + BigInt(MIN_WINDOW));
      expect((await r.getBuyback(1)).dueAt).to.equal(due1);

      await r.connect(f.admin).setBuybackWindow(MAX_WINDOW);
      // (id 2 is not overdue yet, so a third can open)
      await open(f, u(100));
      const b3 = await r.getBuyback(3);
      expect(b3.dueAt).to.equal(b3.openedAt + BigInt(MAX_WINDOW));
      await checkIdentities(f);
    });

    it("the boundary is exact: on time AT dueAt, overdue one second later", async function () {
      const f = await loadFixture(funded);
      const r = f.reserve;
      await open(f, u(100));
      const due = Number((await r.getBuyback(1)).dueAt);

      await time.increaseTo(due);
      expect(await r.isOverdue(1)).to.equal(false);
      expect(await r.overdueBuybacks()).to.deep.equal([]);
      expect(await r.edsdOverdue()).to.equal(0n);
      await time.increaseTo(due + 1);
      expect(await r.isOverdue(1)).to.equal(true);
      expect(await r.overdueBuybacks()).to.deep.equal([1n]);
      expect(await r.edsdOverdue()).to.equal(u(100));
      await checkIdentities(f);
    });

    it("a transaction mined exactly at dueAt may still open; one second later it may not", async function () {
      const f = await loadFixture(funded);
      await open(f, u(100));
      const due = Number((await f.reserve.getBuyback(1)).dueAt);
      await time.setNextBlockTimestamp(due);
      await open(f, u(100)); // id 2, mined at id 1's deadline
      await time.setNextBlockTimestamp(due + 1);
      await expect(open(f, u(100))).to.be.revertedWithCustomError(f.reserve, "BuybackOverdue").withArgs(1n);
    });

    it("closing exactly at dueAt is on time; one second later it is late", async function () {
      const f = await loadFixture(funded);
      await open(f, u(100));
      await open(f, u(200));
      const due1 = Number((await f.reserve.getBuyback(1)).dueAt);
      const due2 = Number((await f.reserve.getBuyback(2)).dueAt);
      await time.setNextBlockTimestamp(due1);
      await expect(close(f, 1, e(10))).to.emit(f.reserve, "BuybackClosed")
        .withArgs(1n, f.operator.address, u(100), e(10), e(10), anyValue, PURCHASE, false, false);
      await time.setNextBlockTimestamp(due2 + 1);
      await expect(close(f, 2, e(10))).to.emit(f.reserve, "BuybackClosed")
        .withArgs(2n, f.operator.address, u(200), e(10), e(10), anyValue, PURCHASE, false, true);
      await checkIdentities(f);
    });

    it("while ANY buyback is overdue nothing more can be taken out; closing it lifts the lock", async function () {
      const f = await loadFixture(funded);
      const r = f.reserve;
      await open(f, u(100)); // id 1
      await time.increase(3 * DAY);
      await open(f, u(200)); // id 2, due three days after id 1
      await time.increase(4 * DAY + 1); // id 1 is overdue, id 2 is not

      expect(await r.isOverdue(1)).to.equal(true);
      expect(await r.isOverdue(2)).to.equal(false);
      expect(await r.overdueBuybacks()).to.deep.equal([1n]);
      expect(await r.edsdOverdue()).to.equal(u(100));
      expect(await r.edsdOutstanding()).to.equal(u(300));
      // Even the smallest buyback there is, wherever to, whoever of the operators asks.
      await r.connect(f.admin).grantRole(f.OPERATOR_ROLE, f.operator2.address);
      await expect(open(f, MIN_BUYBACK)).to.be.revertedWithCustomError(r, "BuybackOverdue").withArgs(1n);
      await expect(open(f, u(150), { from: f.operator2, to: f.treasury }))
        .to.be.revertedWithCustomError(r, "BuybackOverdue").withArgs(1n);
      // The admin cannot wave it through by stretching the window: deadlines do not move.
      await r.connect(f.admin).setBuybackWindow(MAX_WINDOW);
      await expect(open(f, MIN_BUYBACK)).to.be.revertedWithCustomError(r, "BuybackOverdue").withArgs(1n);
      await checkIdentities(f, "locked");

      // Closing the overdue one is allowed, is flagged late, and lifts the lock.
      const tx = await close(f, 1, e(400));
      await expect(tx).to.emit(r, "BuybackClosed")
        .withArgs(1n, f.operator.address, u(100), e(400), e(400), e("0.25"), PURCHASE, false, true);
      expect(await r.isOverdue(1)).to.equal(false); // closed, not overdue
      expect(await r.overdueBuybacks()).to.deep.equal([]);
      expect(await r.edsdOverdue()).to.equal(0n);
      await open(f, u(100)); // id 3
      await checkIdentities(f, "unlocked");
    });

    it("cancelling an overdue buyback is allowed, is flagged late, and lifts the lock", async function () {
      const f = await loadFixture(funded);
      const r = f.reserve;
      await open(f, u(100));
      await time.increase(WINDOW + 1);
      await expect(open(f, u(100))).to.be.revertedWithCustomError(r, "BuybackOverdue").withArgs(1n);
      await f.edsd.connect(f.offRamp).transfer(f.operator.address, u(100));
      await expect(cancel(f, 1)).to.emit(r, "BuybackCancelled").withArgs(1n, f.operator.address, u(100), REASON, true);
      expect(await r.edsdOverdue()).to.equal(0n);
      await open(f, u(100));
      await checkIdentities(f);
    });

    it("several overdue: the error names the lowest id, and the lock holds until the last one is resolved", async function () {
      const f = await loadFixture(funded);
      const r = f.reserve;
      for (let i = 0; i < 4; i++) await open(f, u(100 * (i + 1))); // ids 1..4: 100, 200, 300, 400
      await close(f, 1, e(1)); // on time; the open list is now reordered internally
      await time.increase(WINDOW + 1);

      const sorted = async () => [...(await r.overdueBuybacks())].sort((a, b) => (a < b ? -1 : 1));
      expect(await sorted()).to.deep.equal([2n, 3n, 4n]);
      expect(await r.edsdOverdue()).to.equal(u(900));
      expect(await r.edsdOverdue()).to.equal(await r.edsdOutstanding());
      await expect(open(f, u(100))).to.be.revertedWithCustomError(r, "BuybackOverdue").withArgs(2n);

      await close(f, 3, e(1));
      await expect(open(f, u(100))).to.be.revertedWithCustomError(r, "BuybackOverdue").withArgs(2n);
      await close(f, 2, e(1));
      await expect(open(f, u(100))).to.be.revertedWithCustomError(r, "BuybackOverdue").withArgs(4n);
      expect(await sorted()).to.deep.equal([4n]);
      expect(await r.edsdOverdue()).to.equal(u(400));
      await f.edsd.connect(f.offRamp).transfer(f.operator.address, u(400));
      await cancel(f, 4);
      await open(f, u(100));
      await checkIdentities(f);
    });

    it("isOverdue reverts for an id that was never issued and is false for resolved buybacks, however old", async function () {
      const f = await loadFixture(funded);
      const r = f.reserve;
      await expect(r.isOverdue(0)).to.be.revertedWithCustomError(r, "UnknownBuyback").withArgs(0n);
      await expect(r.isOverdue(1)).to.be.revertedWithCustomError(r, "UnknownBuyback").withArgs(1n);
      await open(f, u(100));
      await open(f, u(100));
      await close(f, 1, e(1));
      await f.edsd.connect(f.offRamp).transfer(f.operator.address, u(100));
      await cancel(f, 2);
      await time.increase(MAX_WINDOW * 2);
      expect(await r.isOverdue(1)).to.equal(false);
      expect(await r.isOverdue(2)).to.equal(false);
      expect(await r.overdueBuybacks()).to.deep.equal([]);
      await open(f, u(100));
    });

    it("the overdue lock and the cap: after the cap an overdue buyback can still be cancelled", async function () {
      const f = await loadFixture(funded);
      await f.mintEdm(f.operator, BURN_CAP);
      await open(f, u(100));
      await open(f, u(200));
      await close(f, 1, BURN_CAP);
      await time.increase(WINDOW + 1);
      expect(await f.reserve.edsdOverdue()).to.equal(u(200));
      // The cap is reported first: burning is over, whatever is overdue.
      await expect(open(f, u(1))).to.be.revertedWithCustomError(f.reserve, "BurnCapReached");
      await f.edsd.connect(f.offRamp).transfer(f.operator.address, u(200));
      await expect(cancel(f, 2)).to.emit(f.reserve, "BuybackCancelled").withArgs(2n, f.operator.address, u(200), REASON, true);
      await checkIdentities(f);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("pause", function () {
    async function withPauser() {
      const f = await funded();
      f.pauser = f.holder;
      await f.reserve.connect(f.admin).grantRole(f.PAUSER_ROLE, f.pauser.address);
      return f;
    }

    it("only a pauser pauses; only the admin unpauses", async function () {
      const f = await loadFixture(withPauser);
      const r = f.reserve;
      for (const who of [f.admin, f.operator, f.stranger]) {
        await expect(r.connect(who).pause())
          .to.be.revertedWithCustomError(r, "AccessControlUnauthorizedAccount").withArgs(who.address, f.PAUSER_ROLE);
      }
      await expect(r.connect(f.admin).unpause()).to.be.revertedWithCustomError(r, "ExpectedPause");
      await expect(r.connect(f.pauser).pause()).to.emit(r, "Paused").withArgs(f.pauser.address);
      expect(await r.paused()).to.equal(true);
      await expect(r.connect(f.pauser).pause()).to.be.revertedWithCustomError(r, "EnforcedPause");
      for (const who of [f.pauser, f.operator, f.stranger]) {
        await expect(r.connect(who).unpause())
          .to.be.revertedWithCustomError(r, "AccessControlUnauthorizedAccount")
          .withArgs(who.address, await r.DEFAULT_ADMIN_ROLE());
      }
      await expect(r.connect(f.admin).unpause()).to.emit(r, "Unpaused").withArgs(f.admin.address);
      expect(await r.paused()).to.equal(false);
    });

    it("only the admin grants the pauser role; a revoked pauser cannot pause", async function () {
      const f = await loadFixture(withPauser);
      await expect(f.reserve.connect(f.operator).grantRole(f.PAUSER_ROLE, f.operator.address))
        .to.be.revertedWithCustomError(f.reserve, "AccessControlUnauthorizedAccount");
      await f.reserve.connect(f.admin).revokeRole(f.PAUSER_ROLE, f.pauser.address);
      await expect(f.reserve.connect(f.pauser).pause())
        .to.be.revertedWithCustomError(f.reserve, "AccessControlUnauthorizedAccount");
    });

    it("paused: no EDSD can be taken out; the pause is the first check", async function () {
      const f = await loadFixture(withPauser);
      await f.reserve.connect(f.pauser).pause();
      await expect(open(f, u(100))).to.be.revertedWithCustomError(f.reserve, "EnforcedPause");
      await expect(open(f, 0n)).to.be.revertedWithCustomError(f.reserve, "EnforcedPause");
      await expect(open(f, MAX_BUYBACK + 1n)).to.be.revertedWithCustomError(f.reserve, "EnforcedPause");
      // A non-operator is still told it is not an operator.
      await expect(open(f, u(100), { from: f.stranger }))
        .to.be.revertedWithCustomError(f.reserve, "AccessControlUnauthorizedAccount");
      expect(await f.reserve.buybackCount()).to.equal(0n);
      expect(await f.edsd.balanceOf(await f.reserve.getAddress())).to.equal(u(10_000));
      await f.reserve.connect(f.admin).unpause();
      await open(f, u(100));
      await checkIdentities(f);
    });

    it("paused: closing, cancelling, burning stray EDM and receiving stay available", async function () {
      const f = await loadFixture(withPauser);
      await open(f, u(100));
      await open(f, u(200));
      await f.reserve.connect(f.pauser).pause();

      await expect(close(f, 1, e(400))).to.emit(f.reserve, "BuybackClosed");
      await f.edsd.connect(f.offRamp).transfer(f.operator.address, u(200));
      await expect(cancel(f, 2)).to.emit(f.reserve, "BuybackCancelled");
      await f.mintEdm(await f.reserve.getAddress(), e(3));
      await expect(f.reserve.connect(f.stranger).burnStray()).to.emit(f.reserve, "StrayBurned");
      await fund(f, u(5));
      expect(await f.reserve.totalEdsdReceived()).to.equal(u(10_005));
      expect(await f.reserve.edsdOutstanding()).to.equal(0n);
      await checkIdentities(f);
    });

    it("paused after the cap: the admin can still sweep", async function () {
      const f = await loadFixture(withPauser);
      await f.mintEdm(f.operator, BURN_CAP);
      await open(f, u(100));
      await f.reserve.connect(f.pauser).pause();
      await close(f, 1, BURN_CAP);
      await expect(f.reserve.connect(f.admin).sweepAfterCap(f.treasury.address))
        .to.emit(f.reserve, "SweptAfterCap").withArgs(f.treasury.address, u(9900));
      await checkIdentities(f);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("burnStray", function () {
    it("bridged EDM: anyone moves the stray balance to the sink; counted apart from buybacks", async function () {
      const f = await loadFixture(funded);
      const r = f.reserve;
      const reserveAddr = await r.getAddress();
      await expect(r.connect(f.stranger).burnStray()).to.be.revertedWithCustomError(r, "NothingToBurn");

      await f.mintEdm(reserveAddr, e(9));
      await checkIdentities(f, "stray waiting", { strayHeld: e(9) });
      expect(await r.connect(f.stranger).burnStray.staticCall()).to.equal(e(9));
      const supply = await f.edm.totalSupply();
      const tx = await r.connect(f.stranger).burnStray();
      await expect(tx).to.emit(r, "StrayBurned").withArgs(f.stranger.address, e(9), false);
      await expect(tx).to.not.emit(r, "SupplyFloorReached");
      await expect(tx).to.changeTokenBalances(f.edm, [r, f.sink, f.stranger], [-e(9), e(9), 0n]);

      expect(await f.edm.totalSupply()).to.equal(supply);
      expect(await r.totalEdmBurnedStray()).to.equal(e(9));
      expect(await r.totalEdmBurned()).to.equal(e(9));
      expect(await r.totalEdmSunk()).to.equal(e(9));
      expect(await r.totalEdmDestroyedInSupply()).to.equal(0n);
      expect(await r.remainingBurnCapacity()).to.equal(BURN_CAP - e(9));
      // It covered no EDSD and created no buyback.
      expect(await r.totalEdsdCovered()).to.equal(0n);
      expect(await r.buybackCount()).to.equal(0n);
      expect(await r.totalEdsdReceived()).to.equal(u(10_000));
      await checkIdentities(f, "stray burned");
      await expect(r.connect(f.stranger).burnStray()).to.be.revertedWithCustomError(r, "NothingToBurn");

      // Buybacks and stray burns add up.
      await open(f, u(100));
      await close(f, 1, e(40));
      await f.edm.connect(f.operator).transfer(reserveAddr, e(1));
      await r.connect(f.operator).burnStray();
      expect(await r.totalEdmBurned()).to.equal(e(50));
      expect(await r.totalEdmBurnedStray()).to.equal(e(10));
      await checkIdentities(f, "mixed");
    });

    it("burnable EDM: the stray balance is burned in supply", async function () {
      const f = await loadFixture(fundedBurnable);
      const r = f.reserve;
      await f.edm.mint(await r.getAddress(), e(9));
      const supply = await f.edm.totalSupply();
      await expect(r.connect(f.stranger).burnStray()).to.emit(r, "StrayBurned").withArgs(f.stranger.address, e(9), true);
      expect(await f.edm.totalSupply()).to.equal(supply - e(9));
      expect(await r.totalEdmBurnedStray()).to.equal(e(9));
      expect(await r.totalEdmDestroyedInSupply()).to.equal(e(9));
      expect(await r.totalEdmSunk()).to.equal(0n);
      expect(await r.burnedBalance()).to.equal(0n);
      await checkIdentities(f);
    });

    it("a close never touches stray EDM, and a stray burn never touches a buyback", async function () {
      const f = await loadFixture(fundedBurnable);
      const r = f.reserve;
      await f.edm.mint(await r.getAddress(), e(9));
      await open(f, u(100));
      await close(f, 1, e(50));
      expect(await r.totalEdmBurned()).to.equal(e(50));
      expect(await f.edm.balanceOf(await r.getAddress())).to.equal(e(9));
      await open(f, u(200));
      await r.connect(f.stranger).burnStray();
      expect(await r.totalEdmBurned()).to.equal(e(59));
      expect(await r.totalEdmBurnedStray()).to.equal(e(9));
      const b2 = await r.getBuyback(2);
      expect(Number(b2.state)).to.equal(State.OPEN);
      expect(await r.totalEdsdCovered()).to.equal(u(100));
      expect(await r.edsdOutstanding()).to.equal(u(200));
      await checkIdentities(f);
    });

    it("does not trust the token's burn either", async function () {
      const Mode = { NOOP: 0, HALF: 1, MOVE: 2, REVERT: 3, HONEST: 4 };
      const f = await loadFixture(fundedOdd);
      const r = f.reserve;
      const reserveAddr = await r.getAddress();
      for (const [mode, inSupply] of [[Mode.NOOP, false], [Mode.REVERT, false], [Mode.HONEST, true]]) {
        await f.edm.setMode(mode);
        await f.edm.mint(reserveAddr, e(5));
        await expect(r.burnStray()).to.emit(r, "StrayBurned").withArgs(f.admin.address, e(5), inSupply);
      }
      expect(await r.totalEdmBurnedStray()).to.equal(e(15));
      expect(await r.totalEdmSunk()).to.equal(e(10));
      expect(await r.totalEdmDestroyedInSupply()).to.equal(e(5));
      await checkIdentities(f);

      await f.edm.mint(reserveAddr, e(5));
      for (const mode of [Mode.HALF, Mode.MOVE]) {
        await f.edm.setMode(mode);
        await expect(r.burnStray()).to.be.revertedWithCustomError(r, "BurnInconsistent");
      }
      expect(await r.totalEdmBurnedStray()).to.equal(e(15));
      expect(await f.edm.balanceOf(reserveAddr)).to.equal(e(5));
    });

    it("respects the cap: burns only what fits, announces the floor with id 0, then refuses", async function () {
      const f = await loadFixture(funded);
      const r = f.reserve;
      const reserveAddr = await r.getAddress();
      await f.mintEdm(f.operator, BURN_CAP);
      await open(f, u(100));
      await open(f, u(200));
      await close(f, 1, BURN_CAP - e(2));

      await f.mintEdm(reserveAddr, e(5));
      expect(await r.connect(f.stranger).burnStray.staticCall()).to.equal(e(2));
      const tx = await r.connect(f.stranger).burnStray();
      await expect(tx).to.emit(r, "StrayBurned").withArgs(f.stranger.address, e(2), false);
      await expect(tx).to.emit(r, "SupplyFloorReached").withArgs(0n, e(2), e(3), BURN_CAP);
      expect(await r.totalEdmBurned()).to.equal(BURN_CAP);
      expect(await r.totalEdmBurnedStray()).to.equal(e(2));
      expect(await r.burnCapReached()).to.equal(true);
      expect(await f.edm.balanceOf(reserveAddr)).to.equal(e(3));

      // The cap is the cap for everything: no more stray burns, no closes, no opens.
      await expect(r.connect(f.stranger).burnStray()).to.be.revertedWithCustomError(r, "BurnCapReached");
      await expect(close(f, 2, e(1))).to.be.revertedWithCustomError(r, "BurnCapReached");
      await expect(open(f, u(1))).to.be.revertedWithCustomError(r, "BurnCapReached");
      await checkIdentities(f, "cap by stray", { strayHeld: e(3) });
      // The buyback left open can be cancelled and the reserve swept.
      await f.edsd.connect(f.offRamp).transfer(f.operator.address, u(200));
      await cancel(f, 2);
      await r.connect(f.admin).sweepAfterCap(f.treasury.address);
      await checkIdentities(f, "swept", { strayHeld: e(3) });
    });

    it("a stray burn of exactly the remaining capacity reaches the cap with nothing left", async function () {
      const f = await loadFixture(fundedBurnable);
      const r = f.reserve;
      await f.edm.mint(await r.getAddress(), BURN_CAP);
      await expect(r.burnStray()).to.emit(r, "SupplyFloorReached").withArgs(0n, BURN_CAP, 0n, BURN_CAP);
      expect(await r.totalEdmBurnedStray()).to.equal(BURN_CAP);
      await checkIdentities(f);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("the sink", function () {
    it("has no state-changing function, no fallback and no receive in its ABI", async function () {
      const { abi } = await artifacts.readArtifact("EdmSink");
      const fns = abi.filter((x) => x.type === "function");
      expect(fns.map((x) => x.name).sort()).to.deep.equal(["balance", "token"]);
      for (const fn of fns) expect(fn.stateMutability, fn.name).to.equal("view");
      expect(abi.filter((x) => x.type === "fallback" || x.type === "receive")).to.deep.equal([]);
      expect(abi.filter((x) => x.type === "constructor").length).to.equal(1);
      expect(abi.filter((x) => x.type === "event")).to.deep.equal([]);
    });

    it("every call that is not one of its two views reverts, whoever sends it; it accepts no ETH", async function () {
      const f = await loadFixture(funded);
      await open(f, u(100));
      await close(f, 1, e(40));
      const sinkAddr = await f.sink.getAddress();
      const erc20 = new ethers.Interface([
        "function transfer(address,uint256)",
        "function approve(address,uint256)",
        "function burn(uint256)",
        "function withdraw()",
        "function sweep(address)",
      ]);
      const calls = [
        "0x",
        "0xdeadbeef",
        erc20.encodeFunctionData("transfer", [f.stranger.address, 1n]),
        erc20.encodeFunctionData("approve", [f.stranger.address, MAX]),
        erc20.encodeFunctionData("burn", [1n]),
        erc20.encodeFunctionData("withdraw"),
        erc20.encodeFunctionData("sweep", [f.stranger.address]),
      ];
      for (const who of [f.admin, f.operator, f.stranger]) {
        for (const data of calls) {
          await expect(who.sendTransaction({ to: sinkAddr, data }), data).to.be.reverted;
        }
      }
      await expect(f.admin.sendTransaction({ to: sinkAddr, value: 1n })).to.be.reverted;
      expect(await f.sink.balance()).to.equal(e(40));
    });

    it("has given nobody an allowance, and the reserve has no way to move its EDM", async function () {
      const f = await loadFixture(funded);
      await open(f, u(100));
      await close(f, 1, e(40));
      const sinkAddr = await f.sink.getAddress();
      for (const who of [f.reserve, f.admin, f.operator, f.bridge]) {
        expect(await f.edm.allowance(sinkAddr, who.address ?? (await who.getAddress()))).to.equal(0n);
      }
      await expect(f.edm.connect(f.operator).transferFrom(sinkAddr, f.operator.address, 1n))
        .to.be.revertedWithCustomError(f.edm, "ERC20InsufficientAllowance");
      // No function of the reserve takes EDM out of anywhere but the caller; `burnStray` moves
      // only EDM the reserve itself holds, and only to destroy it.
      const { abi } = await artifacts.readArtifact("BurnReserve");
      const mutating = abi
        .filter((x) => x.type === "function" && x.stateMutability !== "view" && x.stateMutability !== "pure")
        .map((x) => x.name)
        .sort();
      expect(mutating).to.deep.equal([
        "acceptDefaultAdminTransfer", "beginDefaultAdminTransfer", "burnStray", "cancelBuyback",
        "cancelDefaultAdminTransfer", "changeDefaultAdminDelay", "closeBuyback", "grantRole", "openBuyback",
        "pause", "renounceRole", "revokeRole", "rollbackDefaultAdminDelay", "setBuybackWindow",
        "setMaxBuybackAmount", "setMinEdmPerEdsd", "setPeriodLimit", "sweepAfterCap", "unpause",
      ]);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("implied price", function () {
    const price = (edsdAmount, edmAmount) => (edsdAmount * 10n ** 30n) / edmAmount;

    it("is EDSD per 1 EDM scaled by 1e18", async function () {
      const f = await loadFixture(deployBridged);
      const r = f.reserve;
      expect(await r.impliedPrice(u(1), e(1))).to.equal(e(1)); // 1 EDSD per EDM
      expect(await r.impliedPrice(u(1), e(4))).to.equal(e("0.25"));
      expect(await r.impliedPrice(u(250), e(1))).to.equal(e(250));
      expect(await r.impliedPrice(u("0.000001"), e(1))).to.equal(e("0.000001")); // one EDSD unit per EDM
      expect(await r.impliedPrice(u(1), e(3))).to.equal(333333333333333333n); // rounds down
      expect(await r.impliedPrice(0n, e(1))).to.equal(0n);
    });

    it("rejects a zero EDM amount instead of dividing by zero", async function () {
      const f = await loadFixture(deployBridged);
      await expect(f.reserve.impliedPrice(u(1), 0n)).to.be.revertedWithCustomError(f.reserve, "ZeroAmount");
    });

    it("tiny and huge amounts neither overflow nor lose the price", async function () {
      const f = await loadFixture(deployBridged);
      const r = f.reserve;
      const cases = [
        [1n, 1n], // one unit of each: 1e30
        [1n, BURN_CAP], // the cheapest possible: 1 EDSD unit for the whole cap → 2500
        [1n, e(1)],
        [u(1_000_000_000_000), 1n], // a trillion dollars for one wei of EDM
        [2n ** 128n, 1n],
        [2n ** 155n, 1n], // near the documented bound
        [2n ** 200n, 2n ** 200n], // intermediate product far beyond 2^256
        [MAX, MAX],
        [MAX, 10n ** 30n],
        [u(123_456_789), e("987654321.123456789")],
      ];
      for (const [a, b] of cases) {
        expect(await r.impliedPrice(a, b), `${a} / ${b}`).to.equal(price(a, b));
      }
      expect(await r.impliedPrice(1n, BURN_CAP)).to.equal(2500n);
      // the result itself must fit: beyond that it reverts rather than wrapping
      await expect(r.impliedPrice(2n ** 160n, 1n)).to.be.reverted;
    });

    it("a 1-unit buyback (the smallest there can be: a period cap of 64 units) closed with the whole cap, and a huge buyback closed with the least EDM the bound allows, both record a non-zero price", async function () {
      // One base unit of EDSD can be a buyback only when the period cap is at most 64 units.
      const tiny = await deploy("bridged", { maxBuyback: 64n, periodCap: 64n });
      await tiny.mintEdm(tiny.operator, BURN_CAP);
      await fund(tiny, 64n);
      expect(await tiny.reserve.minBuybackAmount()).to.equal(1n);
      await open(tiny, 1n);
      await close(tiny, 1, BURN_CAP); // exactly reaches the cap
      expect((await tiny.reserve.getBuyback(1)).priceE18).to.equal(price(1n, BURN_CAP));
      expect((await tiny.reserve.getBuyback(1)).priceE18).to.equal(2500n);
      expect(await tiny.reserve.burnCapReached()).to.equal(true);
      await checkIdentities(tiny);

      const HUGE = 10n ** 30n; // 1e24 EDSD, far above any real bound
      const f = await deploy("bridged", { maxBuyback: HUGE, periodCap: HUGE });
      await f.mintEdm(f.operator, BURN_CAP);
      await fund(f, HUGE + 1n);
      await open(f, HUGE);
      // The weakest bound there is (1 wei of EDM per whole EDSD) still asks 1e24 wei for 1e24 EDSD.
      const least = HUGE / 10n ** 6n;
      expect(await f.reserve.minEdmFor(HUGE)).to.equal(least);
      await expect(close(f, 1, 1n)).to.be.revertedWithCustomError(f.reserve, "PriceAboveBound").withArgs(1n, least);
      await close(f, 1, least);
      expect((await f.reserve.getBuyback(1)).priceE18).to.equal(10n ** 36n); // 1e18 EDSD per EDM
      expect(await f.reserve.totalEdmBurned()).to.equal(least);
      await checkIdentities(f);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("views", function () {
    it("getBuyback reverts for ids that were never issued", async function () {
      const f = await loadFixture(funded);
      await expect(f.reserve.getBuyback(0)).to.be.revertedWithCustomError(f.reserve, "UnknownBuyback").withArgs(0n);
      await expect(f.reserve.getBuyback(1)).to.be.revertedWithCustomError(f.reserve, "UnknownBuyback").withArgs(1n);
      await open(f, u(100));
      await f.reserve.getBuyback(1);
      await expect(f.reserve.getBuyback(2)).to.be.revertedWithCustomError(f.reserve, "UnknownBuyback").withArgs(2n);
    });

    it("the history can be rebuilt from the events alone", async function () {
      const f = await loadFixture(funded);
      await open(f, u(4000));
      await open(f, u(1000), { ref: id("second") });
      await open(f, u(500), { ref: id("third") });
      await close(f, 1, e(16_000));
      await f.edsd.connect(f.offRamp).transfer(f.operator.address, u(1000));
      await cancel(f, 2);
      await close(f, 3, e(1000), { ref: id("fills-3") });
      await f.mintEdm(await f.reserve.getAddress(), e(7));
      await f.reserve.connect(f.stranger).burnStray();

      const r = f.reserve;
      const opened = await r.queryFilter(r.filters.BuybackOpened());
      const closed = await r.queryFilter(r.filters.BuybackClosed());
      const cancelled = await r.queryFilter(r.filters.BuybackCancelled());
      const sum = (xs, k) => xs.reduce((a, x) => a + x.args[k], 0n);
      expect(sum(opened, "edsdAmount")).to.equal(await r.totalEdsdWithdrawn());
      expect(sum(closed, "edsdCovered")).to.equal(await r.totalEdsdCovered());
      expect(sum(cancelled, "edsdAmount")).to.equal(await r.totalEdsdReturned());
      const stray = await r.queryFilter(r.filters.StrayBurned());
      expect(sum(closed, "edmBurned") + sum(stray, "edmBurned")).to.equal(await r.totalEdmBurned());
      expect(sum(stray, "edmBurned")).to.equal(await r.totalEdmBurnedStray());
      for (const ev of opened) expect((await r.getBuyback(ev.args.id)).dueAt).to.equal(ev.args.dueAt);
      expect(sum(opened, "edsdAmount") - sum(closed, "edsdCovered") - sum(cancelled, "edsdAmount"))
        .to.equal(await r.edsdOutstanding());
      // average price actually paid: 4,500 EDSD for 17,000 EDM
      expect(await r.impliedPrice(await r.totalEdsdCovered(), (await r.totalEdmBurned()) - (await r.totalEdmBurnedStray())))
        .to.equal((u(4500) * 10n ** 30n) / e(17_000));
      for (const ev of closed) {
        const b = await r.getBuyback(ev.args.id);
        expect(b.priceE18).to.equal(ev.args.priceE18);
        expect(b.resolveRef).to.equal(ev.args.purchaseRef);
      }
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  describe("random sequences keep the books straight", function () {
    // mulberry32: deterministic, so a failure can be replayed from the seed.
    function rng(seed) {
      let a = seed >>> 0;
      return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }

    for (const [seed, kind] of [[20261201, "bridged"], [7, "burnable"], [424242, "bridged"]]) {
      it(`seed ${seed} (${kind} EDM): 160 steps of receive / open / close / cancel / stray, with time passing`, async function () {
        this.timeout(300_000);
        // Its own limits, so that every rule of openBuyback is met by the run: one buyback is
        // 1,000 … 8,000 EDSD, at most 64,000 EDSD (and 64 buybacks) are opened in any 7 days.
        const S_MAX = u(8000);
        const S_CAP = u(64_000);
        const S_MIN = S_CAP / 64n;
        const S_PERIOD = WINDOW;
        const f = await deploy(kind, { maxBuyback: S_MAX, periodCap: S_CAP, period: S_PERIOD });
        expect(await f.reserve.minBuybackAmount()).to.equal(S_MIN);
        const rand = rng(seed);
        const pick = (n) => Math.floor(rand() * n);
        const amount = (max) => BigInt(1 + pick(max));
        const reserveAddr = await f.reserve.getAddress();

        // The model the contract must agree with. `open` maps id → {amount, dueAt}.
        const m = {
          balance: 0n, received: 0n, withdrawn: 0n, covered: 0n, returned: 0n, burned: 0n,
          stray: 0n, strayHeld: 0n, open: new Map(), history: [],
        };
        let count = 0;
        const done = {
          receive: 0, open: 0, close: 0, cancel: 0, rejected: 0,
          timeTravel: 0, blockedByOverdue: 0, tooLarge: 0, tooSmall: 0, periodCap: 0, late: 0, onTime: 0, strayBurned: 0,
        };
        /// EDSD and number of the buybacks opened in the period that ends at timestamp `ts`
        /// (openedAt + period >= ts), whatever became of them: the contract's `_periodUsage`.
        const periodUsageAt = (ts) => {
          const inPeriod = m.history.filter((b) => b.openedAt + BigInt(S_PERIOD) >= BigInt(ts));
          return { used: inPeriod.reduce((x, b) => x + b.amount, 0n), opened: inPeriod.length };
        };
        const outstandingNow = () => [...m.open.values()].reduce((x, y) => x + y.amount, 0n);
        /// Lowest id among the model's open buybacks that are overdue at timestamp `ts`, or 0.
        const firstOverdueAt = (ts) =>
          [...m.open.entries()].filter(([, b]) => BigInt(ts) > b.dueAt).map(([i]) => i).sort((x, y) => x - y)[0] ?? 0;
        const tsOf = async (tx) => BigInt((await ethers.provider.getBlock((await tx.wait()).blockNumber)).timestamp);

        for (let step = 0; step < 160; step++) {
          const roll = pick(100);
          const label = `seed ${seed} step ${step}`;
          if (roll < 22) {
            const a = amount(10_000_000_000); // up to 10,000 EDSD, down to one unit
            await fund(f, a);
            m.balance += a;
            m.received += a;
            done.receive++;
          } else if (roll < 50) {
            const r6 = pick(8);
            // More than the reserve holds, more than one buyback may take, less than one must
            // take, or (mostly) a legal amount of 1,000 … 6,000 EDSD.
            const a =
              r6 === 0 ? m.balance + amount(1000)
              : r6 === 1 ? S_MAX + amount(1000)
              : r6 === 2 ? amount(Number(S_MIN) - 1)
              : S_MIN + amount(5_000_000_000) - 1n;
            // Pin the timestamp of the next block so the model knows what is overdue in it.
            const ts = (await time.latest()) + 1;
            await time.setNextBlockTimestamp(ts);
            const overdueId = firstOverdueAt(ts);
            const usage = periodUsageAt(ts);
            const out = outstandingNow();
            // The contract's order: largest, smallest, overdue lock, open slots, the count and
            // the sum of the period, the EDSD outstanding, balance.
            if (a > S_MAX) {
              await expect(open(f, a), label).to.be.revertedWithCustomError(f.reserve, "BuybackTooLarge").withArgs(a, S_MAX);
              done.tooLarge++;
              done.rejected++;
            } else if (a < S_MIN) {
              await expect(open(f, a), label).to.be.revertedWithCustomError(f.reserve, "BuybackTooSmall").withArgs(a, S_MIN);
              done.tooSmall++;
              done.rejected++;
            } else if (overdueId !== 0) {
              await expect(open(f, a), label).to.be.revertedWithCustomError(f.reserve, "BuybackOverdue").withArgs(overdueId);
              done.blockedByOverdue++;
              done.rejected++;
            } else if (m.open.size >= MAX_OPEN) {
              await expect(open(f, a), label).to.be.revertedWithCustomError(f.reserve, "TooManyOpenBuybacks");
              done.rejected++;
            } else if (usage.opened >= 64) {
              await expect(open(f, a), label).to.be.revertedWithCustomError(f.reserve, "TooManyBuybacksInPeriod").withArgs(64n);
              done.periodCap++;
              done.rejected++;
            } else if (usage.used + a > S_CAP) {
              await expect(open(f, a), label)
                .to.be.revertedWithCustomError(f.reserve, "PeriodCapExceeded").withArgs(usage.used, a, S_CAP);
              done.periodCap++;
              done.rejected++;
            } else if (out + a > S_CAP) {
              await expect(open(f, a), label)
                .to.be.revertedWithCustomError(f.reserve, "OutstandingAboveCap").withArgs(out, a, S_CAP);
              done.periodCap++;
              done.rejected++;
            } else if (a > m.balance) {
              await expect(open(f, a), label).to.be.revertedWithCustomError(f.reserve, "InsufficientReserve");
              done.rejected++;
            } else {
              const tx = await open(f, a);
              const dueAt = (await tsOf(tx)) + BigInt(WINDOW);
              await expect(tx).to.emit(f.reserve, "BuybackOpened")
                .withArgs(BigInt(count + 1), f.operator.address, f.offRamp.address, a, REF, dueAt);
              m.open.set(++count, { amount: a, dueAt });
              m.history.push({ amount: a, openedAt: dueAt - BigInt(WINDOW) });
              m.balance -= a;
              m.withdrawn += a;
              done.open++;
            }
          } else if (roll < 59) {
            // Time passes: an hour, a day, most of a window, or more than a whole window.
            await time.increase([HOUR, DAY, 4 * DAY, 8 * DAY][pick(4)]);
            done.timeTravel++;
          } else if (roll < 67) {
            // Somebody sends EDM straight to the reserve; sometimes it is burned at once,
            // sometimes it waits (and a close in between must not touch it).
            const a = BigInt(1 + pick(1_000_000)) * 10n ** BigInt(pick(14));
            await f.mintEdm(reserveAddr, a);
            m.strayHeld += a;
            if (pick(2) === 0) {
              const who = [f.stranger, f.operator, f.admin][pick(3)];
              await expect(f.reserve.connect(who).burnStray(), label)
                .to.emit(f.reserve, "StrayBurned").withArgs(who.address, m.strayHeld, kind === "burnable");
              m.burned += m.strayHeld;
              m.stray += m.strayHeld;
              m.strayHeld = 0n;
              done.strayBurned++;
            }
          } else if (m.open.size === 0) {
            const bogus = BigInt(count + 1 + pick(3));
            await expect(close(f, bogus, e(1)), label).to.be.revertedWithCustomError(f.reserve, "UnknownBuyback");
            done.rejected++;
          } else {
            const ids = [...m.open.keys()];
            const which = ids[pick(ids.length)];
            const { amount: a, dueAt } = m.open.get(which);
            if (roll < 88) {
              const edmAmount = BigInt(1 + pick(1_000_000)) * 10n ** BigInt(pick(16));
              const tx = await close(f, which, edmAmount);
              const late = (await tsOf(tx)) > dueAt;
              await expect(tx).to.emit(f.reserve, "BuybackClosed")
                .withArgs(BigInt(which), f.operator.address, a, edmAmount, edmAmount, anyValue, PURCHASE, kind === "burnable", late);
              m.covered += a;
              m.burned += edmAmount;
              done.close++;
              done[late ? "late" : "onTime"]++;
            } else {
              await f.edsd.connect(f.offRamp).transfer(f.operator.address, a);
              const tx = await cancel(f, which);
              const late = (await tsOf(tx)) > dueAt;
              await expect(tx).to.emit(f.reserve, "BuybackCancelled")
                .withArgs(BigInt(which), f.operator.address, a, REASON, late);
              m.balance += a;
              m.returned += a;
              done.cancel++;
              done[late ? "late" : "onTime"]++;
            }
            m.open.delete(which);
            // resolved buybacks stay resolved
            await expect(close(f, which, e(1)), label).to.be.revertedWithCustomError(f.reserve, "BuybackNotOpen");
          }

          const s = await checkIdentities(f, label, { strayHeld: m.strayHeld });
          expect(s.balance, label).to.equal(m.balance);
          expect(s.received, label).to.equal(m.received);
          expect(s.withdrawn, label).to.equal(m.withdrawn);
          expect(s.covered, label).to.equal(m.covered);
          expect(s.returned, label).to.equal(m.returned);
          expect(s.burned, label).to.equal(m.burned);
          expect(s.stray, label).to.equal(m.stray);
          expect(s.outstanding, label).to.equal(outstandingNow());
          expect(s.swept, label).to.equal(0n);
          // The period views agree with the model, and what is out never exceeds the cap.
          const nowTs = await time.latest();
          const usageNow = periodUsageAt(nowTs);
          expect(await f.reserve.withdrawnInPeriod(), label).to.equal(usageNow.used);
          expect(s.outstanding <= S_CAP, label).to.equal(true);
          const room = S_CAP - (usageNow.used > s.outstanding ? usageNow.used : s.outstanding);
          expect(await f.reserve.periodAllowance(), label)
            .to.equal(usageNow.opened >= 64 || room < S_MIN ? 0n : room);
          // What is overdue on-chain is exactly what the model says is past its deadline.
          const now = BigInt(await time.latest());
          const lateNow = [...m.open.entries()].filter(([, b]) => now > b.dueAt);
          expect(s.lateIds, label).to.deep.equal(lateNow.map(([i]) => BigInt(i)).sort((x, y) => (x < y ? -1 : 1)));
          expect(s.overdue, label).to.equal(lateNow.reduce((x, [, b]) => x + b.amount, 0n));
        }

        // The run must have exercised every action, or it proves little.
        for (const k of ["receive", "open", "close", "cancel", "rejected", "timeTravel", "strayBurned"]) {
          expect(done[k], `${k} steps in seed ${seed}: ${JSON.stringify(done)}`).to.be.greaterThan(3);
        }
        // Time really made buybacks overdue: the lock was hit, and overdue ones were resolved late.
        for (const k of ["blockedByOverdue", "late", "onTime", "tooLarge", "tooSmall"]) {
          expect(done[k], `${k} steps in seed ${seed}: ${JSON.stringify(done)}`).to.be.greaterThan(0);
        }
        // Whatever the operator did, the money is all accounted for.
        const offRamp = await f.edsd.balanceOf(f.offRamp.address);
        expect(offRamp).to.equal(m.withdrawn - m.returned);
        expect(await f.edsd.totalSupply()).to.equal(m.balance + offRamp);
      });
    }
  });
});
