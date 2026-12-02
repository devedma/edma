// @edma/sdk against real deployed contracts in the Hardhat network: the burn reserve.
// BurnReserveClient: buyback (open, close, cancel), burn, totals, the operator's limits (one
// buyback, the period cap, the price bound), the preflight checks that tell an operator whether
// a call would pass and why not (each against the revert of the real call), roles, pause, and
// the failure paths decoded. The reserve is fed by real settlements through TradeSettlement.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const h = require("../helpers/fixture");
const sdk = require("./_sdk");

const { BurnReserveClient, EdmaClient, BuybackState } = sdk;
const id = (s) => ethers.id(s);
const e18 = (n) => ethers.parseUnits(String(n), 18);

const MAX_BUYBACK = h.u(400);
const WINDOW = 7 * 24 * 3600;
const PERIOD_CAP = h.u(600);
const PERIOD = 30 * 24 * 3600;
// The price bound: at least 2 EDM per EDSD, i.e. EDM may cost at most 0.50 EDSD.
const MIN_EDM_PER_EDSD = e18(2);
const REF = id("ticket-1");
const PURCHASE = id("trade-confirmations-1");

async function revertOf(fn) {
  try {
    await fn();
  } catch (e) {
    expect(e, String(e)).to.be.instanceOf(sdk.EdmaRevertError);
    return e;
  }
  throw new Error("expected a revert");
}

describe("SDK BurnReserveClient: buyback and burn", function () {
  let f, edm, reserveAddr, reader;
  const as = (signer) => new BurnReserveClient(reserveAddr, signer);

  async function deployReserve(t, token, adminDelay = h.ADMIN_DELAY) {
    return (await ethers.getContractFactory("BurnReserve")).deploy(
      await t.edsd.getAddress(), await token.getAddress(), t.admin.address, adminDelay, MAX_BUYBACK, WINDOW, PERIOD_CAP, PERIOD
    );
  }

  /** The trade fixture with a real BurnReserve as TradeSettlement's burn reserve, holding 750 EDSD of fees. */
  async function deploy() {
    const t = await h.deployFixture();
    const token = await (await ethers.getContractFactory("MockBurnableEDM")).deploy();
    const reserve = await deployReserve(t, token);
    // USDvf is closed (D-30): the reserve receives fees and returned EDSD, and the operator is
    // used as a buyback desk below; both must be participants (recipient already is).
    await t.edsd.connect(t.admin).admitParticipants([await reserve.getAddress(), t.operator.address]);
    await t.settlement.connect(t.admin).setBurnReserve(await reserve.getAddress());
    await reserve.connect(t.admin).grantRole(await reserve.OPERATOR_ROLE(), t.operator.address);
    await reserve.connect(t.admin).grantRole(await reserve.PAUSER_ROLE(), t.guardian.address);
    await reserve.connect(t.admin).setMinEdmPerEdsd(MIN_EDM_PER_EDSD);
    // One order of 300,000 settled in full: fees 1,500, half of it (750) to the reserve.
    const ORDER = id("PO-burn-sdk");
    await h.createAndFund(t, ORDER);
    for (const m of [h.ON_BOARD, h.CUSTOMS, h.ARRIVAL_QA]) await h.settleOk(t, ORDER, m);
    await token.mint(t.operator.address, e18(1_000_000));
    return { ...t, token, reserve };
  }

  beforeEach(async function () {
    f = await loadFixture(deploy);
    edm = f.token;
    reserveAddr = await f.reserve.getAddress();
    reader = new BurnReserveClient(reserveAddr, ethers.provider);
  });

  it("totals and limits equal the contract's, counter by counter", async function () {
    const totals = await reader.totals();
    expect(totals).to.deep.equal({
      edsdBalance: h.u(750), totalEdsdReceived: h.u(750), totalEdsdWithdrawn: 0n, totalEdsdCovered: 0n,
      totalEdsdReturned: 0n, totalEdsdSwept: 0n, edsdOutstanding: 0n, edsdOverdue: 0n, totalEdmBurned: 0n,
      totalEdmBurnedStray: 0n, totalEdmSunk: 0n, totalEdmDestroyedInSupply: 0n,
      remainingBurnCapacity: e18(400_000_000), burnCapReached: false, burnedBalance: 0n, buybackCount: 0n,
      maxBuybackAmount: MAX_BUYBACK, buybackWindow: WINDOW, periodCap: PERIOD_CAP, periodLength: PERIOD,
      minEdmPerEdsd: MIN_EDM_PER_EDSD, withdrawnInPeriod: 0n, periodAllowance: PERIOD_CAP,
      minBuybackAmount: PERIOD_CAP / 64n, paused: false,
    });
    for (const name of Object.keys(totals).filter((k) => k !== "edsdBalance")) {
      const onChain = await f.reserve[name]();
      expect(typeof totals[name] === "number" ? BigInt(totals[name]) : totals[name], name).to.equal(onChain);
    }
    expect(await reader.edsdAvailable()).to.equal(await f.edsd.balanceOf(reserveAddr));
    expect(await reader.limits()).to.deep.equal({
      burnCap: await f.reserve.BURN_CAP(), maxOpenBuybacks: await f.reserve.MAX_OPEN_BUYBACKS(),
      maxBuybacksPerPeriod: await f.reserve.MAX_BUYBACKS_PER_PERIOD(), priceScale: await f.reserve.PRICE_SCALE(),
      edsdUnit: await f.reserve.EDSD_UNIT(), minBuybackWindow: Number(await f.reserve.MIN_BUYBACK_WINDOW()),
      maxBuybackWindow: Number(await f.reserve.MAX_BUYBACK_WINDOW()), minPeriod: Number(await f.reserve.MIN_PERIOD()),
      maxPeriod: Number(await f.reserve.MAX_PERIOD()),
    });
    expect(await reader.limits()).to.include({
      maxBuybacksPerPeriod: 64n, edsdUnit: 1_000_000n, minBuybackWindow: 3600, maxBuybackWindow: 90 * 24 * 3600,
      minPeriod: 3600, maxPeriod: 365 * 24 * 3600,
    });
    expect(await reader.periodCap()).to.equal(await f.reserve.periodCap());
    expect(await reader.periodLength()).to.equal(Number(await f.reserve.periodLength()));
    expect(await reader.minEdmPerEdsd()).to.equal(await f.reserve.minEdmPerEdsd());
    expect(await reader.withdrawnInPeriod()).to.equal(await f.reserve.withdrawnInPeriod());
    expect(await reader.periodAllowance()).to.equal(await f.reserve.periodAllowance());
    expect(await reader.sink()).to.equal(await f.reserve.sink());
    expect(await reader.paused()).to.equal(false);
    const tokens = await reader.tokenContracts();
    expect(await tokens.edsd.getAddress()).to.equal(await f.edsd.getAddress());
    expect(await tokens.edm.getAddress()).to.equal(await edm.getAddress());
    expect(await reader.tokenContracts()).to.equal(tokens); // cached
    // The reserve is where TradeSettlement sends the burn half of every fee.
    const trade = await EdmaClient.connect(await f.settlement.getAddress(), ethers.provider);
    expect((await trade.feeRecipients()).burnReserve).to.equal(reserveAddr);
  });

  it("minEdmFor: the client's, the local formula and the chain's agree (rounded up)", async function () {
    for (const amount of [0n, 1n, 3n, h.u(400), 123_456_789n, 2n ** 100n]) {
      const onChain = await f.reserve.minEdmFor(amount);
      expect(await reader.minEdmFor(amount)).to.equal(onChain);
      expect(sdk.minEdmFor(amount, MIN_EDM_PER_EDSD)).to.equal(onChain);
    }
    expect(await reader.minEdmFor(h.u(400))).to.equal(e18(800));
    // A bound that does not divide evenly: the least EDM is rounded UP.
    await as(f.admin).setMinEdmPerEdsd(3_333_333_333_333_333_333n);
    for (const amount of [1n, 2n, 7n, h.u(400) + 1n]) {
      const onChain = await f.reserve.minEdmFor(amount);
      expect(sdk.minEdmFor(amount, 3_333_333_333_333_333_333n)).to.equal(onChain);
      expect(await reader.minEdmFor(amount)).to.equal(onChain);
    }
    expect(sdk.minEdmFor(1n, 3_333_333_333_333_333_333n)).to.equal(3_333_333_333_334n);
  });

  it("openBuyback → closeBuyback: EDSD out, EDM burned, price implied, totals move", async function () {
    expect(await as(f.operator).checkOpenBuyback(h.u(400), f.recipient.address, REF)).to.deep.equal({
      ok: true, errorName: "", reason: "", problems: [], simulated: true,
    });
    const opened = await as(f.operator).openBuyback(h.u(400), f.recipient.address, REF);
    const t = await time.latest();
    expect(opened).to.include({ id: 1n, edsdAmount: h.u(400), to: f.recipient.address, dueAt: t + WINDOW });
    expect(opened.events.map((e) => `${e.contract}.${e.name}`)).to.deep.equal(["BurnReserve.BuybackOpened", "EDSD.Transfer"]);
    expect(await f.edsd.balanceOf(f.recipient.address)).to.equal(h.u(400));

    expect(await reader.getBuyback(1n)).to.deep.equal({
      state: BuybackState.OPEN, to: f.recipient.address, openedAt: t, dueAt: t + WINDOW, resolvedAt: 0,
      edsdAmount: h.u(400), edmBought: 0n, edmBurned: 0n, priceE18: 0n, ref: REF, resolveRef: ethers.ZeroHash,
      edsdCovered: 0n,
    });
    expect((await f.reserve.getBuyback(1n)).length).to.equal(12); // the struct has twelve fields; all are read
    expect(await reader.buybackCount()).to.equal(1n);
    expect(await reader.openBuybacks()).to.deep.equal([1n]);
    expect(await reader.overdueBuybacks()).to.deep.equal([]);
    expect(await reader.isOverdue(1n)).to.equal(false);
    let totals = await reader.totals();
    expect(totals).to.include({
      edsdBalance: h.u(350), totalEdsdWithdrawn: h.u(400), edsdOutstanding: h.u(400),
      withdrawnInPeriod: h.u(400), periodAllowance: h.u(200),
    });
    expect(await reader.withdrawnInPeriod()).to.equal(await f.reserve.withdrawnInPeriod());
    expect(await reader.periodAllowance()).to.equal(await f.reserve.periodAllowance());

    // 400 EDSD bought 1,600 EDM: 0.25 EDSD per EDM (the bound asks for at least 800 EDM).
    const approved = await as(f.operator).approveEdm(e18(1600));
    expect(approved.txHash).to.match(/^0x/);
    expect(await edm.allowance(f.operator.address, reserveAddr)).to.equal(e18(1600));
    const check = await as(f.operator).checkCloseBuyback(1n, e18(1600), PURCHASE);
    expect(check).to.deep.equal({
      ok: true, errorName: "", reason: "", problems: [], simulated: true,
      minEdm: e18(800), edmToBurn: e18(1600), edsdToReturn: 0n,
    });
    const supplyBefore = await edm.totalSupply();
    const closed = await as(f.operator).closeBuyback(1n, e18(1600), PURCHASE);
    expect(closed).to.include({
      id: 1n, edsdCovered: h.u(400), edsdReturned: 0n, edmBought: e18(1600), edmBurned: e18(1600), late: false,
      capReached: false, destroyedInSupply: true,
    });
    expect(closed.edmBurned).to.equal(check.edmToBurn);
    expect(closed.priceE18).to.equal(sdk.impliedPrice(h.u(400), e18(1600)));
    expect(closed.priceE18).to.equal(await reader.impliedPriceOnChain(h.u(400), e18(1600)));
    expect(closed.priceE18).to.equal(25n * 10n ** 16n);
    expect(await edm.totalSupply()).to.equal(supplyBefore - e18(1600));
    expect(sdk.findEvent(closed.events, "BuybackClosed", "BurnReserve").args).to.include({ edsdCovered: h.u(400) });

    const buyback = await reader.getBuyback(1n);
    expect(buyback).to.include({
      state: BuybackState.CLOSED, edmBought: e18(1600), edmBurned: e18(1600), priceE18: closed.priceE18,
      resolveRef: PURCHASE, resolvedAt: await time.latest(), edsdCovered: h.u(400),
    });
    expect(buyback.edsdCovered).to.equal((await f.reserve.getBuyback(1n)).edsdCovered);
    totals = await reader.totals();
    expect(totals).to.include({
      edsdBalance: h.u(350), totalEdsdReceived: h.u(750), totalEdsdWithdrawn: h.u(400), totalEdsdCovered: h.u(400),
      edsdOutstanding: 0n, totalEdmBurned: e18(1600), totalEdmDestroyedInSupply: e18(1600), totalEdmSunk: 0n,
      remainingBurnCapacity: e18(400_000_000) - e18(1600), buybackCount: 1n,
      // Closing gives nothing back under the period cap: the buyback still counts until it is a period old.
      withdrawnInPeriod: h.u(400), periodAllowance: h.u(200),
    });
    // The interface's accounting identity, from the SDK's numbers.
    expect(totals.totalEdsdReceived).to.equal(
      totals.edsdBalance + totals.edsdOutstanding + totals.totalEdsdCovered + totals.totalEdsdSwept
    );
    expect(await reader.openBuybacks()).to.deep.equal([]);
  });

  it("cancelBuyback returns the EDSD; nothing is burned", async function () {
    await as(f.operator).openBuyback(h.u(300), f.operator.address, REF);
    // Before the approval the preflight says what is missing; the real call reverts the same way.
    const missing = await as(f.operator).checkCancelBuyback(1n, id("no liquidity"));
    expect(missing).to.include({ ok: false, errorName: "ERC20InsufficientAllowance", simulated: true });
    expect(missing.reason).to.contain("approveEdsd");
    expect((await revertOf(() => as(f.operator).cancelBuyback(1n, id("no liquidity")))).errorName).to.equal(missing.errorName);
    await as(f.operator).approveEdsd(h.u(300));
    expect(await as(f.operator).checkCancelBuyback(1n, id("no liquidity"))).to.deep.equal({
      ok: true, errorName: "", reason: "", problems: [], simulated: true,
    });
    const cancelled = await as(f.operator).cancelBuyback(1n, id("no liquidity"));
    expect(cancelled).to.include({ id: 1n, edsdAmount: h.u(300), late: false });
    expect((await reader.getBuyback(1n)).state).to.equal(BuybackState.CANCELLED);
    expect((await reader.getBuyback(1n)).resolveRef).to.equal(id("no liquidity"));
    const totals = await reader.totals();
    expect(totals).to.include({
      edsdBalance: h.u(750), totalEdsdWithdrawn: h.u(300), totalEdsdReturned: h.u(300), edsdOutstanding: 0n,
      totalEdmBurned: 0n,
      // Cancelling does not reset the period either.
      withdrawnInPeriod: h.u(300), periodAllowance: h.u(300),
    });
    expect(totals.totalEdsdWithdrawn).to.equal(totals.edsdOutstanding + totals.totalEdsdCovered + totals.totalEdsdReturned);
  });

  it("an overdue buyback blocks new ones until it is closed (flagged late)", async function () {
    await as(f.operator).openBuyback(h.u(100), f.recipient.address, REF);
    await time.increase(WINDOW + 1);
    expect(await reader.isOverdue(1n)).to.equal(true);
    expect(await reader.overdueBuybacks()).to.deep.equal([1n]);
    expect((await reader.totals()).edsdOverdue).to.equal(h.u(100));

    const check = await as(f.operator).checkOpenBuyback(h.u(100), f.recipient.address, id("ticket-2"));
    expect(check).to.include({ ok: false, errorName: "BuybackOverdue" });
    expect(check.reason).to.contain("buyback 1 is past its deadline");
    const e = await revertOf(() => as(f.operator).openBuyback(h.u(100), f.recipient.address, id("ticket-2")));
    expect(e.errorName).to.equal("BuybackOverdue");
    expect(e.errorArgs).to.deep.equal({ id: 1n });
    expect(e.message).to.equal("BurnReserve.openBuyback reverted: BuybackOverdue(id=1)");

    await as(f.operator).approveEdm(e18(200));
    const closed = await as(f.operator).closeBuyback(1n, e18(200), PURCHASE);
    expect(closed.late).to.equal(true);
    expect(await reader.overdueBuybacks()).to.deep.equal([]);
    expect((await as(f.operator).openBuyback(h.u(100), f.recipient.address, id("ticket-2"))).id).to.equal(2n);
  });

  it("burnStray destroys EDM sent to the reserve directly", async function () {
    let e = await revertOf(() => as(f.stranger).burnStray());
    expect(e.errorName).to.equal("NothingToBurn");
    await edm.connect(f.operator).transfer(reserveAddr, e18(42));
    const burned = await as(f.stranger).burnStray(); // anyone
    expect(burned).to.include({ edmBurned: e18(42), destroyedInSupply: true, capReached: false });
    const totals = await reader.totals();
    expect(totals).to.include({ totalEdmBurned: e18(42), totalEdmBurnedStray: e18(42), totalEdsdCovered: 0n });
  });

  it("with a token that cannot burn itself the EDM goes to the sink", async function () {
    const bridged = await (await ethers.getContractFactory("MockBridgedEDM")).deploy(f.recipient.address);
    const reserve = await deployReserve(f, bridged, 0);
    const client = new BurnReserveClient(await reserve.getAddress(), f.stranger);
    await bridged.connect(f.recipient).mint(await reserve.getAddress(), e18(5));
    const burned = await client.burnStray();
    expect(burned).to.include({ edmBurned: e18(5), destroyedInSupply: false });
    const totals = await client.totals();
    expect(totals).to.include({ totalEdmSunk: e18(5), totalEdmDestroyedInSupply: 0n, burnedBalance: e18(5) });
    expect(await bridged.balanceOf(await client.sink())).to.equal(e18(5));
  });

  it("pause stops openBuyback only; the pauser cannot unpause", async function () {
    await as(f.operator).openBuyback(h.u(100), f.recipient.address, REF);
    const paused = await as(f.guardian).pause();
    expect(paused.events[0]).to.include({ contract: "BurnReserve", name: "Paused" });
    expect(await reader.paused()).to.equal(true);
    expect((await reader.totals()).paused).to.equal(true);

    const check = await as(f.operator).checkOpenBuyback(h.u(100), f.recipient.address, id("ticket-2"));
    expect(check).to.include({ ok: false, errorName: "EnforcedPause" });
    expect(check.reason).to.contain("the reserve is paused");
    let e = await revertOf(() => as(f.operator).openBuyback(h.u(100), f.recipient.address, id("ticket-2")));
    expect(e.errorName).to.equal("EnforcedPause");
    // Closing is never paused.
    await as(f.operator).approveEdm(e18(400));
    expect((await as(f.operator).checkCloseBuyback(1n, e18(400), PURCHASE)).ok).to.equal(true);
    expect((await as(f.operator).closeBuyback(1n, e18(400), PURCHASE)).edmBurned).to.equal(e18(400));

    e = await revertOf(() => as(f.guardian).unpause());
    expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");
    e = await revertOf(() => as(f.stranger).pause());
    expect(e.errorArgs).to.deep.equal({ account: f.stranger.address, neededRole: await f.reserve.PAUSER_ROLE() });
    await as(f.admin).unpause();
    expect(await reader.paused()).to.equal(false);
    expect((await as(f.operator).openBuyback(h.u(100), f.recipient.address, id("ticket-2"))).id).to.equal(2n);
  });

  it("admin settings: maximum buyback, window, period limit and price bound, each bound decoded by name", async function () {
    const max = await as(f.admin).setMaxBuybackAmount(h.u(50));
    expect(max.events[0].args).to.deep.equal({ previous: MAX_BUYBACK, current: h.u(50) });
    let e = await revertOf(() => as(f.operator).openBuyback(h.u(51), f.recipient.address, REF));
    expect(e.errorName).to.equal("BuybackTooLarge");
    expect(e.errorArgs).to.deep.equal({ edsdAmount: h.u(51), max: h.u(50) });
    e = await revertOf(() => as(f.admin).setMaxBuybackAmount(0n));
    expect(e.errorName).to.equal("ZeroAmount");
    // One buyback can never be allowed more than the period cap.
    e = await revertOf(() => as(f.admin).setMaxBuybackAmount(PERIOD_CAP + 1n));
    expect(e.errorName).to.equal("MaxBuybackAbovePeriodCap");
    expect(e.errorArgs).to.deep.equal({ maxBuybackAmount: PERIOD_CAP + 1n, periodCap: PERIOD_CAP });

    const window = await as(f.admin).setBuybackWindow(3600);
    expect(window.events[0].args).to.deep.equal({ previous: BigInt(WINDOW), current: 3600n });
    expect((await reader.totals()).buybackWindow).to.equal(3600);
    const opened = await as(f.operator).openBuyback(h.u(50), f.recipient.address, REF);
    expect(opened.dueAt).to.equal((await time.latest()) + 3600);
    e = await revertOf(() => as(f.admin).setBuybackWindow(60));
    expect(e.errorName).to.equal("InvalidBuybackWindow");
    expect(e.errorArgs).to.deep.equal({ window: 60n, min: 3600n, max: BigInt(90 * 24 * 3600) });
    e = await revertOf(() => as(f.operator).setBuybackWindow(7200));
    expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");
    // The deadline of a buyback can never be longer than the period.
    e = await revertOf(() => as(f.admin).setBuybackWindow(PERIOD + 1));
    expect(e.errorName).to.equal("WindowLongerThanPeriod");
    expect(e.errorArgs).to.deep.equal({ window: BigInt(PERIOD + 1), period: BigInt(PERIOD) });

    // The period limit.
    const limit = await as(f.admin).setPeriodLimit(h.u(900), 14 * 24 * 3600);
    expect(limit.events.map((x) => `${x.contract}.${x.name}`)).to.deep.equal(["BurnReserve.PeriodLimitSet"]);
    expect(limit.events[0].args).to.deep.equal({
      previousCap: PERIOD_CAP, previousLength: BigInt(PERIOD), currentCap: h.u(900), currentLength: BigInt(14 * 24 * 3600),
    });
    expect(await reader.periodCap()).to.equal(h.u(900));
    expect(await reader.periodLength()).to.equal(14 * 24 * 3600);
    expect(await f.reserve.periodCap()).to.equal(h.u(900));
    // It looks back: the buyback already opened counts against the new limit.
    expect(await reader.periodAllowance()).to.equal(h.u(850));
    e = await revertOf(() => as(f.admin).setPeriodLimit(0n, PERIOD));
    expect(e.errorName).to.equal("ZeroAmount");
    e = await revertOf(() => as(f.admin).setPeriodLimit(h.u(900), 3599));
    expect(e.errorName).to.equal("InvalidPeriod");
    expect(e.errorArgs).to.deep.equal({ period: 3599n, min: 3600n, max: BigInt(365 * 24 * 3600) });
    e = await revertOf(() => as(f.admin).setPeriodLimit(h.u(900), 365 * 24 * 3600 + 1));
    expect(e.errorName).to.equal("InvalidPeriod");
    e = await revertOf(() => as(f.admin).setPeriodLimit(h.u(49), PERIOD));
    expect(e.errorName).to.equal("MaxBuybackAbovePeriodCap");
    expect(e.errorArgs).to.deep.equal({ maxBuybackAmount: h.u(50), periodCap: h.u(49) });
    await as(f.admin).setBuybackWindow(2 * 24 * 3600);
    e = await revertOf(() => as(f.admin).setPeriodLimit(h.u(900), 24 * 3600));
    expect(e.errorName).to.equal("WindowLongerThanPeriod");
    expect(e.errorArgs).to.deep.equal({ window: BigInt(2 * 24 * 3600), period: BigInt(24 * 3600) });
    e = await revertOf(() => as(f.operator).setPeriodLimit(h.u(900), PERIOD));
    expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");

    // The price bound.
    const bound = await as(f.admin).setMinEdmPerEdsd(e18(4));
    expect(bound.events[0]).to.include({ contract: "BurnReserve", name: "MinEdmPerEdsdSet" });
    expect(bound.events[0].args).to.deep.equal({ previous: MIN_EDM_PER_EDSD, current: e18(4) });
    expect(await reader.minEdmPerEdsd()).to.equal(e18(4));
    expect(await reader.minEdmFor(h.u(50))).to.equal(e18(200));
    e = await revertOf(() => as(f.admin).setMinEdmPerEdsd(0n));
    expect(e.errorName).to.equal("ZeroAmount");
    e = await revertOf(() => as(f.operator).setMinEdmPerEdsd(1n));
    expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");
    // It applies to a buyback that was already open: 150 EDM was enough at 2 per EDSD, not at 4.
    await as(f.operator).approveEdm(e18(200));
    e = await revertOf(() => as(f.operator).closeBuyback(1n, e18(150), PURCHASE));
    expect(e.errorName).to.equal("PriceAboveBound");
    expect(e.errorArgs).to.deep.equal({ edmAmount: e18(150), minEdm: e18(200) });

    e = await revertOf(() => as(f.admin).sweepAfterCap(f.treasury.address));
    expect(e.errorName).to.equal("BurnCapNotReached");
    expect(e.errorArgs).to.deep.equal({ totalEdmBurned: 0n, cap: e18(400_000_000) });
  });

  it("the cap: the close that reaches it burns only what fits and returns the uncovered EDSD; then the reserve can be swept", async function () {
    const cap = e18(400_000_000);
    await edm.mint(f.operator.address, cap);
    // The operator is its own off-ramp here, so it holds the EDSD that must partly come back.
    await as(f.operator).openBuyback(h.u(100), f.operator.address, REF);
    await as(f.operator).openBuyback(h.u(100), f.operator.address, id("ticket-other")); // still open when the cap is reached
    await as(f.operator).approveEdm(cap + cap + cap);
    // Twice the cap is declared: half the EDM fits, so half the EDSD is covered and half comes back.
    const declared = cap + cap;
    let check = await as(f.operator).checkCloseBuyback(1n, declared, PURCHASE);
    expect(check).to.include({ ok: false, errorName: "ERC20InsufficientAllowance", edmToBurn: cap, edsdToReturn: h.u(50) });
    expect(check.reason).to.contain("this close reaches the burn cap: 50.0 USDvf must come back");
    let e = await revertOf(() => as(f.operator).closeBuyback(1n, declared, PURCHASE));
    expect(e.errorName).to.equal(check.errorName);
    await as(f.operator).approveEdsd(h.u(50));
    check = await as(f.operator).checkCloseBuyback(1n, declared, PURCHASE);
    expect(check).to.include({ ok: true, edmToBurn: cap, edsdToReturn: h.u(50), minEdm: e18(200) });

    const closed = await as(f.operator).closeBuyback(1n, declared, PURCHASE);
    expect(closed).to.include({
      edmBought: declared, edmBurned: cap, capReached: true, edsdCovered: h.u(50), edsdReturned: h.u(50),
    });
    expect(closed.edmBurned).to.equal(check.edmToBurn);
    expect(closed.edsdReturned).to.equal(check.edsdToReturn);
    const floor = sdk.findEvent(closed.events, "SupplyFloorReached");
    expect(floor.args).to.deep.equal({ id: 1n, edmBurned: cap, edmLeft: cap, totalEdmBurned: cap });
    expect(sdk.findEvent(closed.events, "BuybackRemainderReturned", "BurnReserve").args).to.deep.equal({
      id: 1n, operator: f.operator.address, edsdReturned: h.u(50),
    });
    const buyback = await reader.getBuyback(1n);
    expect(buyback).to.include({ state: BuybackState.CLOSED, edsdAmount: h.u(100), edsdCovered: h.u(50), edmBurned: cap });
    const totals = await reader.totals();
    expect(totals).to.include({
      burnCapReached: true, remainingBurnCapacity: 0n, totalEdmBurned: cap, totalEdsdCovered: h.u(50),
      totalEdsdReturned: h.u(50), edsdBalance: h.u(600), edsdOutstanding: h.u(100),
    });

    // The buyback that was still open can no longer be closed (preflight and chain agree), only cancelled.
    check = await as(f.operator).checkCloseBuyback(2n, e18(200), PURCHASE);
    expect(check).to.include({ ok: false, errorName: "BurnCapReached", simulated: true });
    expect(check.reason).to.contain("burning is over");
    e = await revertOf(() => as(f.operator).closeBuyback(2n, e18(200), PURCHASE));
    expect(e.errorName).to.equal("BurnCapReached");
    await as(f.operator).approveEdsd(h.u(100));
    expect((await as(f.operator).checkCancelBuyback(2n, id("cap reached"))).ok).to.equal(true);
    await as(f.operator).cancelBuyback(2n, id("cap reached"));

    // Burning is over: the preflight and the chain say so, for open and for close.
    check = await as(f.operator).checkOpenBuyback(h.u(100), f.recipient.address, id("ticket-2"));
    expect(check).to.include({ ok: false, errorName: "BurnCapReached" });
    e = await revertOf(() => as(f.operator).openBuyback(h.u(100), f.recipient.address, id("ticket-2")));
    expect(e.errorName).to.equal("BurnCapReached");
    const swept = await as(f.admin).sweepAfterCap(f.treasury.address);
    expect(swept.amount).to.equal(h.u(700));
    expect((await reader.totals()).totalEdsdSwept).to.equal(h.u(700));
    expect(await reader.edsdAvailable()).to.equal(0n);
  });

  describe("preflight: would the call pass, and why not — against the revert of the real call", function () {
    /** The preflight (as the operator, read-only for the operator, and from the views alone) must name the real revert. */
    async function expectOpenBlocked(args, errorName, { client = as(f.operator), who = f.operator, viewsToo = true, contains } = {}) {
      const check = await client.checkOpenBuyback(...args);
      const real = await revertOf(() => client.openBuyback(...args));
      expect(real.errorName, "the real call").to.equal(errorName);
      expect(check.ok).to.equal(false);
      expect(check.simulated).to.equal(true);
      expect(check.errorName).to.equal(real.errorName);
      expect(check.simulationError.name).to.equal(real.errorName);
      expect(check.simulationError.args).to.deep.equal(real.errorArgs);
      expect(check.problems[0].errorName).to.equal(real.errorName); // found from the views too, and first
      expect(check.reason).to.equal(check.problems[0].reason);
      expect(check.reason.length).to.be.greaterThan(10);
      if (contains) expect(check.reason).to.contain(contains);
      // A read-only client is told the operator's address.
      expect(await reader.checkOpenBuyback(...args, who.address)).to.deep.equal(check);
      if (viewsToo) {
        // No operator known: the views alone give the same first problem.
        const views = await reader.checkOpenBuyback(...args);
        expect(views).to.include({ ok: false, simulated: false, errorName: real.errorName, reason: check.reason });
        expect(views.simulationError).to.equal(undefined);
      }
      return check;
    }

    it("openBuyback: role, pause, zero values, recipient, the single-buyback limit", async function () {
      const ok = [h.u(100), f.recipient.address, REF];
      expect((await reader.checkOpenBuyback(...ok)).ok).to.equal(true);
      expect(await reader.checkOpenBuyback(...ok)).to.include({ simulated: false, errorName: "", reason: "" });
      expect((await reader.checkOpenBuyback(...ok, f.operator.address)).simulated).to.equal(true);

      // The views cannot know who will send: the role is checked only when an operator is known.
      const role = await expectOpenBlocked(ok, "AccessControlUnauthorizedAccount", {
        client: as(f.stranger), who: f.stranger, viewsToo: false, contains: "does not hold OPERATOR_ROLE",
      });
      expect(role.simulationError.args).to.deep.equal({ account: f.stranger.address, neededRole: await f.reserve.OPERATOR_ROLE() });

      await expectOpenBlocked([0n, f.recipient.address, REF], "ZeroAmount");
      await expectOpenBlocked([h.u(100), ethers.ZeroAddress, REF], "ZeroAddress");
      await expectOpenBlocked([h.u(100), reserveAddr, REF], "InvalidRecipient");
      await expectOpenBlocked([h.u(100), await f.edsd.getAddress(), REF], "InvalidRecipient");
      await expectOpenBlocked([h.u(100), f.recipient.address, ethers.ZeroHash], "ZeroReference");
      await expectOpenBlocked([h.u(401), f.recipient.address, REF], "BuybackTooLarge", { contains: "400.0 USDvf" });

      // Several problems at once: all are listed, in the contract's order; the first is the revert.
      const many = await expectOpenBlocked([0n, ethers.ZeroAddress, ethers.ZeroHash], "ZeroAmount");
      expect(many.problems.map((p) => p.errorName)).to.deep.equal(["ZeroAmount", "ZeroAddress", "ZeroReference"]);

      await as(f.guardian).pause();
      await expectOpenBlocked(ok, "EnforcedPause", { contains: "the reserve is paused" });
      // Paused AND not an operator: the role comes first, as in the contract.
      const both = await as(f.stranger).checkOpenBuyback(...ok);
      expect(both.problems.map((p) => p.errorName)).to.deep.equal(["AccessControlUnauthorizedAccount", "EnforcedPause"]);
      expect(both.errorName).to.equal("AccessControlUnauthorizedAccount");
    });

    it("openBuyback: the price bound must be set first (PriceBoundNotSet)", async function () {
      const fresh = await deployReserve(f, edm, 0);
      await fresh.connect(f.admin).grantRole(await fresh.OPERATOR_ROLE(), f.operator.address);
      await f.edsd.connect(f.admin).admitParticipant(await fresh.getAddress()); // USDvf is closed (D-30)
      await f.edsd.connect(f.treasury).transfer(await fresh.getAddress(), h.u(100));
      const client = new BurnReserveClient(await fresh.getAddress(), f.operator);
      expect(await client.minEdmPerEdsd()).to.equal(0n);
      const args = [h.u(50), f.recipient.address, REF];
      const check = await client.checkOpenBuyback(...args);
      expect(check).to.include({ ok: false, errorName: "PriceBoundNotSet", simulated: true });
      expect(check.reason).to.contain("setMinEdmPerEdsd");
      const e = await revertOf(() => client.openBuyback(...args));
      expect(e.errorName).to.equal("PriceBoundNotSet");
      expect(e.errorArgs).to.deep.equal({});
      // Once the admin sets it the same call passes.
      await new BurnReserveClient(await fresh.getAddress(), f.admin).setMinEdmPerEdsd(e18(1));
      expect((await client.checkOpenBuyback(...args)).ok).to.equal(true);
      expect((await client.openBuyback(...args)).id).to.equal(1n);
    });

    it("openBuyback: the period cap, the reserve's balance and the EDSD pause", async function () {
      await as(f.operator).openBuyback(h.u(400), f.recipient.address, REF);
      // 400 of 600 used: 200 more pass, 201 do not.
      expect((await as(f.operator).checkOpenBuyback(h.u(200), f.recipient.address, id("t2"))).ok).to.equal(true);
      const capped = await expectOpenBlocked([h.u(201), f.recipient.address, id("t2")], "PeriodCapExceeded", {
        contains: "still available: 200.0 USDvf",
      });
      expect(capped.simulationError.args).to.deep.equal({ used: h.u(400), requested: h.u(201), cap: PERIOD_CAP });

      // With a higher cap the reserve's own balance is the limit: 350 left.
      await as(f.admin).setPeriodLimit(h.u(10_000), PERIOD);
      const short = await expectOpenBlocked([h.u(351), f.recipient.address, id("t2")], "InsufficientReserve", {
        contains: "the reserve holds 350.0 USDvf",
      });
      expect(short.simulationError.args).to.deep.equal({ available: h.u(350), needed: h.u(351) });

      // The period is a sliding window: a period later the first buyback no longer counts.
      await as(f.admin).setPeriodLimit(PERIOD_CAP, PERIOD);
      await as(f.operator).approveEdm(e18(800));
      await as(f.operator).closeBuyback(1n, e18(800), PURCHASE);
      expect(await reader.periodAllowance()).to.equal(h.u(200));
      await time.increase(PERIOD + 1);
      expect(await reader.withdrawnInPeriod()).to.equal(0n);
      expect(await reader.periodAllowance()).to.equal(PERIOD_CAP);
      expect(await reader.periodAllowance()).to.equal(await f.reserve.periodAllowance());

      // EDSD itself paused: the reserve's own checks pass, the token's transfer does not.
      await f.edsd.connect(f.guardian).pause();
      await expectOpenBlocked([h.u(100), f.recipient.address, id("t3")], "EnforcedPause", {
        contains: "the USDvf token is paused",
      });
    });

    it("openBuyback to a desk that is not a participant: RecipientNotParticipant while USDvf is closed (D-30); passes once admitted or open", async function () {
      const args = [h.u(100), f.stranger.address, id("desk")];
      const check = await expectOpenBlocked(args, "RecipientNotParticipant", { contains: "is not a participant" });
      expect(check.simulationError.args).to.deep.equal({ account: f.stranger.address });
      expect(check.simulationError.explanation).to.equal(sdk.ERROR_EXPLANATIONS.RecipientNotParticipant);
      expect(check.simulationError.message).to.contain("closed loop (D-30)");
      // The real call's error carries the same sentence.
      const real = await revertOf(() => as(f.operator).openBuyback(...args));
      expect(real.message).to.contain(sdk.ERROR_EXPLANATIONS.RecipientNotParticipant);
      // Admitted: passes. Removed again, then transfers opened for good: passes as well.
      const trade = new EdmaClient({ settlement: await f.settlement.getAddress(), gate: await f.gate.getAddress(), edsd: await f.edsd.getAddress() }, f.admin);
      await trade.admitParticipant(f.stranger.address);
      expect((await as(f.operator).checkOpenBuyback(...args)).ok).to.equal(true);
      await trade.removeParticipant(f.stranger.address);
      expect((await as(f.operator).checkOpenBuyback(...args)).errorName).to.equal("RecipientNotParticipant");
      await trade.openTransfers();
      expect(await as(f.operator).checkOpenBuyback(...args)).to.include({ ok: true, simulated: true });
      expect((await as(f.operator).openBuyback(...args)).id).to.equal(1n);
    });

    it("openBuyback: no dust (BuybackTooSmall), at most 8 open at once (TooManyOpenBuybacks), and 64 per period — reached only together with the cap (TooManyBuybacksInPeriod)", async function () {
      const operator = as(f.operator);
      // The smallest buyback is the period cap / 64: 9.375 EDSD here.
      const min = await reader.minBuybackAmount();
      expect(min).to.equal(PERIOD_CAP / 64n);
      expect(min).to.equal(await f.reserve.minBuybackAmount());
      const dust = await expectOpenBlocked([min - 1n, f.operator.address, id("dust")], "BuybackTooSmall", {
        contains: "less than the smallest buyback (9.375 USDvf",
      });
      expect(dust.simulationError.args).to.deep.equal({ edsdAmount: min - 1n, min });
      await expectOpenBlocked([1n, f.operator.address, id("dust")], "BuybackTooSmall");

      for (let i = 0; i < 8; i++) await operator.openBuyback(min, f.operator.address, id("t" + i));
      const tooMany = await expectOpenBlocked([min, f.operator.address, id("t8")], "TooManyOpenBuybacks");
      expect(tooMany.simulationError.args).to.deep.equal({ limit: 8n });
      expect(await reader.openedInPeriod()).to.equal(8n);

      // Cancel and reopen until 64 were opened in the period: cancelling gives nothing back.
      await operator.approveEdsd(h.u(1000));
      for (let id_ = 1n; id_ <= 8n; id_++) await operator.cancelBuyback(id_, id("rotate"));
      for (let i = 8; i < 64; i++) {
        const opened = await operator.openBuyback(min, f.operator.address, id("t" + i));
        await operator.cancelBuyback(opened.id, id("rotate"));
      }
      expect(await reader.buybackCount()).to.equal(64n);
      expect(await reader.openedInPeriod()).to.equal(64n);
      expect(await reader.openedInPeriod()).to.equal(await f.reserve.openedInPeriod());
      // 64 buybacks of the smallest size ARE the cap: count and sum are reached together.
      expect(await reader.withdrawnInPeriod()).to.equal(PERIOD_CAP);
      expect(await reader.periodAllowance()).to.equal(0n);
      expect(await reader.periodAllowance()).to.equal(await f.reserve.periodAllowance());
      const counted = await expectOpenBlocked([min, f.operator.address, id("t64")], "TooManyBuybacksInPeriod", {
        contains: "64 buybacks were already opened",
      });
      expect(counted.simulationError.args).to.deep.equal({ limit: 64n });
      // The count binds alone only when the admin raises the cap afterwards: EDSD is left under
      // the new cap, the allowance still reads 0, and the preflight names the count.
      await as(f.admin).setPeriodLimit(PERIOD_CAP * 2n, PERIOD);
      expect(await reader.minBuybackAmount()).to.equal(min * 2n);
      expect(await reader.withdrawnInPeriod()).to.equal(PERIOD_CAP);
      expect(await reader.periodAllowance()).to.equal(0n);
      await expectOpenBlocked([min * 2n, f.operator.address, id("t64")], "TooManyBuybacksInPeriod");
    });

    it("openBuyback: never more out than the period cap, also after the admin shortened the period (OutstandingAboveCap)", async function () {
      const operator = as(f.operator);
      await operator.openBuyback(h.u(400), f.operator.address, id("a"));
      await operator.openBuyback(h.u(200), f.operator.address, id("b"));
      expect((await reader.totals()).edsdOutstanding).to.equal(PERIOD_CAP);
      // Window and period down to one hour: an hour later both buybacks have left the period
      // but are still open (they keep their 7-day deadline).
      await as(f.admin).setBuybackWindow(3600);
      await as(f.admin).setPeriodLimit(PERIOD_CAP, 3600);
      await time.increase(3601);
      expect(await reader.withdrawnInPeriod()).to.equal(0n);
      expect(await reader.openedInPeriod()).to.equal(0n);
      expect(await reader.periodAllowance()).to.equal(0n);
      const min = await reader.minBuybackAmount();
      const blocked = await expectOpenBlocked([min, f.operator.address, id("c")], "OutstandingAboveCap", {
        contains: "is out in open buybacks",
      });
      expect(blocked.simulationError.args).to.deep.equal({ outstanding: PERIOD_CAP, requested: min, cap: PERIOD_CAP });
      // What came back makes room, and only that much.
      await operator.approveEdsd(h.u(200));
      await operator.cancelBuyback(2n, id("back"));
      expect(await reader.periodAllowance()).to.equal(h.u(200));
      expect((await operator.checkOpenBuyback(h.u(150), f.operator.address, id("c"))).ok).to.equal(true);
      await expectOpenBlocked([h.u(201), f.operator.address, id("c")], "OutstandingAboveCap");
    });

    it("openBuyback: a period shut by opened-and-cancelled buybacks is explained as such, with when it reopens", async function () {
      const operator = as(f.operator);
      await operator.approveEdsd(h.u(1000));
      const first = await operator.openBuyback(h.u(400), f.operator.address, id("x1"));
      await operator.cancelBuyback(first.id, id("rotate"));
      const second = await operator.openBuyback(h.u(200), f.operator.address, id("x2"));
      await operator.cancelBuyback(second.id, id("rotate"));
      expect(await reader.withdrawnInPeriod()).to.equal(PERIOD_CAP);
      expect((await reader.totals()).edsdOutstanding).to.equal(0n);
      const blocked = await expectOpenBlocked([h.u(100), f.operator.address, id("x3")], "PeriodCapExceeded", {
        contains: "used up by buybacks that were opened and then CANCELLED (2: ids 1, 2, 600.0 USDvf)",
      });
      const openedAt = Number((await f.reserve.getBuyback(1n)).openedAt);
      expect(blocked.shutByCancelledBuybacks).to.deep.equal({ ids: [1n, 2n], count: 2, edsd: h.u(600), reopensAt: openedAt + PERIOD + 1 });
      expect(blocked.reason).to.contain(new Date((openedAt + PERIOD + 1) * 1000).toISOString());
      // The views alone tell the same.
      expect((await reader.checkOpenBuyback(h.u(100), f.operator.address, id("x3"))).shutByCancelledBuybacks).to.deep.equal(blocked.shutByCancelledBuybacks);
      // From the announced time the chain lets it pass (the first buyback has left the period).
      await time.increaseTo(blocked.shutByCancelledBuybacks.reopensAt);
      expect((await operator.checkOpenBuyback(h.u(100), f.operator.address, id("x3"))).ok).to.equal(true);
      await operator.openBuyback(h.u(100), f.operator.address, id("x3"));
    });

    it("openBuyback: a period used up by buybacks that are still open is NOT reported as shut by cancellations", async function () {
      const operator = as(f.operator);
      await operator.openBuyback(h.u(400), f.operator.address, id("y1"));
      await operator.openBuyback(h.u(200), f.operator.address, id("y2"));
      await operator.approveEdsd(h.u(200));
      await operator.cancelBuyback(2n, id("rotate"));
      // 400 open + 200 cancelled: 100 more fails the cap; without the cancelled one it would pass.
      const mixed = await expectOpenBlocked([h.u(100), f.operator.address, id("y3")], "PeriodCapExceeded");
      expect(mixed.shutByCancelledBuybacks).to.include({ count: 1, edsd: h.u(200) });
      // 300 more would fail even without the cancelled one: no cancellation explanation.
      const plain = await reader.checkOpenBuyback(h.u(300), f.operator.address, id("y3"), f.operator.address);
      expect(plain.errorName).to.equal("PeriodCapExceeded");
      expect(plain.shutByCancelledBuybacks).to.equal(undefined);
      expect(plain.reason).to.not.contain("CANCELLED");
    });

    /** Same for closeBuyback. */
    async function expectCloseBlocked(args, errorName, { client = as(f.operator), who = f.operator, contains } = {}) {
      const check = await client.checkCloseBuyback(...args);
      const real = await revertOf(() => client.closeBuyback(...args));
      expect(real.errorName, "the real call").to.equal(errorName);
      expect(check).to.include({ ok: false, simulated: true, errorName: real.errorName });
      expect(check.simulationError.args).to.deep.equal(real.errorArgs);
      expect(check.problems[0].errorName).to.equal(real.errorName);
      expect(check.reason).to.equal(check.problems[0].reason);
      if (contains) expect(check.reason).to.contain(contains);
      expect(await reader.checkCloseBuyback(...args, who.address)).to.deep.equal(check);
      return check;
    }

    it("closeBuyback: role, unknown and resolved buybacks, zero values, the price bound, EDM allowance and balance", async function () {
      await as(f.operator).openBuyback(h.u(400), f.recipient.address, REF);
      await expectCloseBlocked([1n, e18(800), PURCHASE], "AccessControlUnauthorizedAccount", { client: as(f.stranger), who: f.stranger });
      await expectCloseBlocked([9n, e18(800), PURCHASE], "UnknownBuyback", { contains: "ids are 1..1" });
      await expectCloseBlocked([0n, e18(800), PURCHASE], "UnknownBuyback");
      await expectCloseBlocked([1n, 0n, PURCHASE], "ZeroAmount");
      await expectCloseBlocked([1n, e18(800), ethers.ZeroHash], "ZeroReference");

      // The price bound: 400 EDSD must bring at least 800 EDM (one base unit less is refused).
      const bound = await expectCloseBlocked([1n, e18(800) - 1n, PURCHASE], "PriceAboveBound", {
        contains: "the close must declare at least 800.0 EDM",
      });
      expect(bound.minEdm).to.equal(e18(800));
      expect(bound.minEdm).to.equal(await f.reserve.minEdmFor(h.u(400)));
      expect(bound.simulationError.args).to.deep.equal({ edmAmount: e18(800) - 1n, minEdm: e18(800) });

      // Enough EDM declared, but not approved; then approved, but not held.
      const allowance = await expectCloseBlocked([1n, e18(800), PURCHASE], "ERC20InsufficientAllowance", { contains: "approveEdm" });
      expect(allowance).to.include({ minEdm: e18(800), edmToBurn: e18(800), edsdToReturn: 0n });
      await as(f.operator).approveEdm(e18(2_000_000));
      await expectCloseBlocked([1n, e18(1_000_001), PURCHASE], "ERC20InsufficientBalance", { contains: "holds 1000000.0 EDM" });

      // A read-only client with no operator: the views still find what does not depend on the caller.
      expect(await reader.checkCloseBuyback(1n, e18(700), PURCHASE)).to.include({
        ok: false, simulated: false, errorName: "PriceAboveBound", minEdm: e18(800),
      });
      expect(await reader.checkCloseBuyback(1n, e18(800), PURCHASE)).to.include({ ok: true, simulated: false });

      const ok = await as(f.operator).checkCloseBuyback(1n, e18(800), PURCHASE);
      expect(ok).to.deep.equal({
        ok: true, errorName: "", reason: "", problems: [], simulated: true, minEdm: e18(800), edmToBurn: e18(800), edsdToReturn: 0n,
      });
      expect((await as(f.operator).closeBuyback(1n, e18(800), PURCHASE)).edmBurned).to.equal(e18(800));
      const closedAlready = await expectCloseBlocked([1n, e18(800), PURCHASE], "BuybackNotOpen", { contains: "buyback 1 is CLOSED" });
      expect(closedAlready.simulationError.args).to.deep.equal({ id: 1n, state: BigInt(BuybackState.CLOSED) });
    });

    it("cancelBuyback: role, unknown and resolved buybacks, the reason, EDSD allowance and balance, the EDSD pause", async function () {
      const operator = as(f.operator);
      await operator.openBuyback(h.u(300), f.recipient.address, REF); // the EDSD is with the off-ramp, not the operator
      const blocked = async (args, errorName, client = operator, who = f.operator) => {
        const check = await client.checkCancelBuyback(...args);
        const real = await revertOf(() => client.cancelBuyback(...args));
        expect(real.errorName, "the real call").to.equal(errorName);
        expect(check).to.include({ ok: false, simulated: true, errorName: real.errorName });
        expect(check.simulationError.args).to.deep.equal(real.errorArgs);
        expect(check.problems[0].errorName).to.equal(real.errorName);
        expect(await reader.checkCancelBuyback(...args, who.address)).to.deep.equal(check);
        return check;
      };
      await blocked([1n, id("r")], "AccessControlUnauthorizedAccount", as(f.stranger), f.stranger);
      await blocked([7n, id("r")], "UnknownBuyback");
      await blocked([1n, ethers.ZeroHash], "ZeroReference");
      await blocked([1n, id("r")], "ERC20InsufficientAllowance");
      await operator.approveEdsd(h.u(300));
      // Nothing of the operator's balance is locked, so EDSD answers with the plain ERC-20 error…
      const short = await blocked([1n, id("r")], "ERC20InsufficientBalance");
      expect(short.reason).to.contain("must be returned whole");
      expect(short.simulationError.args).to.deep.equal({ sender: f.operator.address, balance: 0n, needed: h.u(300) });
      // …and with its own error for a holder whose balance is partly locked (a supplier with an open order).
      await f.reserve.connect(f.admin).grantRole(await f.reserve.OPERATOR_ROLE(), f.supplier.address);
      await h.createAndFund(f, id("PO-burn-locked"));
      await as(f.supplier).approveEdsd(h.u(300));
      const free = await f.edsd.freeBalanceOf(f.supplier.address);
      await f.edsd.connect(f.supplier).transfer(f.recipient.address, free - h.u(299)); // a participant (D-30)
      const locked = await blocked([1n, id("r")], "InsufficientFreeBalance", as(f.supplier), f.supplier);
      expect(locked.simulationError.args).to.deep.equal({ holder: f.supplier.address, free: h.u(299), needed: h.u(300) });
      // The off-ramp sends the EDSD back to the operator; but EDSD is paused.
      await f.edsd.connect(f.recipient).transfer(f.operator.address, h.u(300));
      await f.edsd.connect(f.guardian).pause();
      const paused = await blocked([1n, id("r")], "EnforcedPause");
      expect(paused.reason).to.contain("the USDvf token is paused");
      await f.edsd.connect(f.admin).unpause();
      expect((await operator.checkCancelBuyback(1n, id("r"))).ok).to.equal(true);
      await operator.cancelBuyback(1n, id("r"));
      const done = await blocked([1n, id("r")], "BuybackNotOpen");
      expect(done.reason).to.contain("buyback 1 is CANCELLED");
      // Views only.
      expect(await reader.checkCancelBuyback(1n, id("r"))).to.include({ ok: false, simulated: false, errorName: "BuybackNotOpen" });
    });
  });

  describe("roles of the reserve (RoleAdmin)", function () {
    it("named roles and their ids; grant and revoke the operator and the pauser; who holds what", async function () {
      const roles = reader.roles;
      expect(roles.contractName).to.equal("BurnReserve");
      expect(roles.roles.map((r) => r.name)).to.deep.equal(["DEFAULT_ADMIN_ROLE", "OPERATOR_ROLE", "PAUSER_ROLE"]);
      expect(roles.roleId("OPERATOR_ROLE")).to.equal(await f.reserve.OPERATOR_ROLE());
      expect(roles.roleId("PAUSER_ROLE")).to.equal(await f.reserve.PAUSER_ROLE());
      expect(roles.roleId("DEFAULT_ADMIN_ROLE")).to.equal(await f.reserve.DEFAULT_ADMIN_ROLE());
      expect(await roles.roleHolders()).to.deep.equal({
        DEFAULT_ADMIN_ROLE: [f.admin.address], OPERATOR_ROLE: [f.operator.address], PAUSER_ROLE: [f.guardian.address],
      });

      // A new operator works at once; the revoked one is refused (and the preflight says why).
      await as(f.admin).roles.grantRole("OPERATOR_ROLE", f.recipient.address);
      expect(await f.reserve.hasRole(await f.reserve.OPERATOR_ROLE(), f.recipient.address)).to.equal(true);
      expect((await as(f.recipient).openBuyback(h.u(10), f.recipient.address, REF)).id).to.equal(1n);
      const revoked = await as(f.admin).roles.revokeRole("OPERATOR_ROLE", f.operator.address);
      expect(revoked.events[0]).to.include({ contract: "BurnReserve", name: "RoleRevoked" });
      expect(await roles.hasRole("OPERATOR_ROLE", f.operator.address)).to.equal(false);
      expect(await roles.holdersOf("OPERATOR_ROLE")).to.deep.equal([f.recipient.address]);
      const check = await as(f.operator).checkOpenBuyback(h.u(10), f.recipient.address, id("t2"));
      expect(check).to.include({ ok: false, errorName: "AccessControlUnauthorizedAccount" });
      let e = await revertOf(() => as(f.operator).openBuyback(h.u(10), f.recipient.address, id("t2")));
      expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");

      await as(f.admin).roles.grantRole("PAUSER_ROLE", f.stranger.address);
      await as(f.stranger).pause();
      expect(await reader.paused()).to.equal(true);
      expect(await roles.rolesOf(f.stranger.address)).to.deep.equal(["PAUSER_ROLE"]);
      e = await revertOf(() => as(f.operator).roles.grantRole("OPERATOR_ROLE", f.operator.address));
      expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");
      expect(e.method).to.equal("BurnReserve.grantRole");
    });

    it("the default admin: handed over in two steps after the delay, never renounced", async function () {
      const admin = as(f.admin).roles;
      expect(await admin.defaultAdmin()).to.equal(f.admin.address);
      expect(await admin.defaultAdminDelay()).to.equal(h.ADMIN_DELAY);
      let e = await revertOf(() => admin.renounceRole("DEFAULT_ADMIN_ROLE"));
      expect(e.errorName).to.equal("DefaultAdminRequired");
      expect(e.decoded.contracts).to.include.members(["BurnReserve", "EDSD", "TradeSettlement", "FeeRouter", "EnergyApplication"]);
      e = await revertOf(() => admin.beginDefaultAdminTransfer(ethers.ZeroAddress));
      expect(e.errorName).to.equal("DefaultAdminRequired");

      const begun = await admin.beginDefaultAdminTransfer(f.recipient.address);
      expect(begun.acceptSchedule).to.equal((await time.latest()) + h.ADMIN_DELAY);
      expect(await reader.roles.pendingDefaultAdmin()).to.deep.equal({ newAdmin: f.recipient.address, acceptSchedule: begun.acceptSchedule });
      e = await revertOf(() => as(f.recipient).roles.acceptDefaultAdminTransfer());
      expect(e.errorName).to.equal("AccessControlEnforcedDefaultAdminDelay");
      await admin.cancelDefaultAdminTransfer();
      expect((await reader.roles.pendingDefaultAdmin()).newAdmin).to.equal(ethers.ZeroAddress);

      const again = await admin.beginDefaultAdminTransfer(f.recipient.address);
      await time.increaseTo(again.acceptSchedule + 1);
      await as(f.recipient).roles.acceptDefaultAdminTransfer();
      expect(await f.reserve.defaultAdmin()).to.equal(f.recipient.address);
      expect(await reader.roles.defaultAdmin()).to.equal(f.recipient.address);
      // The new admin has the admin's powers; the old one none.
      await as(f.recipient).setMinEdmPerEdsd(e18(3));
      e = await revertOf(() => as(f.admin).setMinEdmPerEdsd(e18(1)));
      expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");
    });
  });

  it("failure paths are decoded: role, amounts, references, unknown and resolved buybacks", async function () {
    let e = await revertOf(() => as(f.stranger).openBuyback(h.u(1), f.recipient.address, REF));
    expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");
    expect(e.errorArgs).to.deep.equal({ account: f.stranger.address, neededRole: await f.reserve.OPERATOR_ROLE() });
    e = await revertOf(() => as(f.operator).openBuyback(0n, f.recipient.address, REF));
    expect(e.errorName).to.equal("ZeroAmount");
    e = await revertOf(() => as(f.operator).openBuyback(h.u(1), f.recipient.address, ethers.ZeroHash));
    expect(e.errorName).to.equal("ZeroReference");
    e = await revertOf(() => as(f.operator).openBuyback(h.u(401), f.recipient.address, REF));
    expect(e.errorName).to.equal("BuybackTooLarge");

    await as(f.operator).openBuyback(h.u(400), f.recipient.address, REF);
    e = await revertOf(() => as(f.operator).openBuyback(h.u(400), f.recipient.address, id("ticket-2")));
    expect(e.errorName).to.equal("PeriodCapExceeded");
    expect(e.errorArgs).to.deep.equal({ used: h.u(400), requested: h.u(400), cap: PERIOD_CAP });
    expect(e.message).to.equal(
      "BurnReserve.openBuyback reverted: PeriodCapExceeded(used=400000000, requested=400000000, cap=600000000)"
    );

    e = await revertOf(() => reader.getBuyback(9n));
    expect(e.errorName).to.equal("UnknownBuyback");
    expect(e.errorArgs).to.deep.equal({ id: 9n });
    expect(e.method).to.equal("BurnReserve.getBuyback");
    e = await revertOf(() => reader.isOverdue(9n));
    expect(e.errorName).to.equal("UnknownBuyback");
    e = await revertOf(() => as(f.operator).closeBuyback(9n, e18(1), PURCHASE));
    expect(e.errorName).to.equal("UnknownBuyback");

    // Below the price bound.
    e = await revertOf(() => as(f.operator).closeBuyback(1n, e18(1), PURCHASE));
    expect(e.errorName).to.equal("PriceAboveBound");
    expect(e.errorArgs).to.deep.equal({ edmAmount: e18(1), minEdm: e18(800) });
    // Closing without an allowance: the EDM token's own error is passed on (not an EDMA contract's).
    e = await revertOf(() => as(f.operator).closeBuyback(1n, e18(800), PURCHASE));
    expect(e.errorName).to.equal("ERC20InsufficientAllowance");

    await as(f.operator).approveEdm(e18(800));
    await as(f.operator).closeBuyback(1n, e18(800), PURCHASE);
    e = await revertOf(() => as(f.operator).cancelBuyback(1n, id("late")));
    expect(e.errorName).to.equal("BuybackNotOpen");
    expect(e.errorArgs).to.deep.equal({ id: 1n, state: BigInt(BuybackState.CLOSED) });
    e = await revertOf(() => reader.impliedPriceOnChain(1n, 0n));
    expect(e.errorName).to.equal("ZeroAmount");

    let message = "";
    await reader.burnStray().catch((err) => (message = err.message));
    expect(message).to.contain("BurnReserve.burnStray needs a signer");
  });
});
