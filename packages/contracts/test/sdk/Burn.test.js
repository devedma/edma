// @edma/sdk against real deployed contracts in the Hardhat network: the burn reserve.
// BurnReserveClient: buyback (open, close, cancel), burn, totals, limits, pause, and the
// failure paths decoded. The reserve is fed by real settlements through TradeSettlement.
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

  /** The trade fixture with a real BurnReserve as TradeSettlement's burn reserve, holding 750 EDSD of fees. */
  async function deploy() {
    const t = await h.deployFixture();
    const token = await (await ethers.getContractFactory("MockBurnableEDM")).deploy();
    const reserve = await (await ethers.getContractFactory("BurnReserve")).deploy(
      await t.edsd.getAddress(), await token.getAddress(), t.admin.address, h.ADMIN_DELAY, MAX_BUYBACK, WINDOW
    );
    await t.settlement.connect(t.admin).setBurnReserve(await reserve.getAddress());
    await reserve.connect(t.admin).grantRole(await reserve.OPERATOR_ROLE(), t.operator.address);
    await reserve.connect(t.admin).grantRole(await reserve.PAUSER_ROLE(), t.guardian.address);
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
      maxBuybackAmount: MAX_BUYBACK, buybackWindow: WINDOW, paused: false,
    });
    for (const name of Object.keys(totals).filter((k) => k !== "edsdBalance")) {
      const onChain = await f.reserve[name]();
      expect(typeof totals[name] === "number" ? BigInt(totals[name]) : totals[name], name).to.equal(onChain);
    }
    expect(await reader.edsdAvailable()).to.equal(await f.edsd.balanceOf(reserveAddr));
    expect(await reader.limits()).to.deep.equal({
      burnCap: await f.reserve.BURN_CAP(), maxOpenBuybacks: await f.reserve.MAX_OPEN_BUYBACKS(),
      priceScale: await f.reserve.PRICE_SCALE(), minBuybackWindow: 3600, maxBuybackWindow: 90 * 24 * 3600,
    });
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

  it("openBuyback → closeBuyback: EDSD out, EDM burned, price implied, totals move", async function () {
    const opened = await as(f.operator).openBuyback(h.u(400), f.recipient.address, REF);
    const t = await time.latest();
    expect(opened).to.include({ id: 1n, edsdAmount: h.u(400), to: f.recipient.address, dueAt: t + WINDOW });
    expect(opened.events.map((e) => `${e.contract}.${e.name}`)).to.deep.equal(["BurnReserve.BuybackOpened", "EDSD.Transfer"]);
    expect(await f.edsd.balanceOf(f.recipient.address)).to.equal(h.u(400));

    expect(await reader.getBuyback(1n)).to.deep.equal({
      state: BuybackState.OPEN, to: f.recipient.address, openedAt: t, dueAt: t + WINDOW, resolvedAt: 0,
      edsdAmount: h.u(400), edmBought: 0n, edmBurned: 0n, priceE18: 0n, ref: REF, resolveRef: ethers.ZeroHash,
    });
    expect(await reader.buybackCount()).to.equal(1n);
    expect(await reader.openBuybacks()).to.deep.equal([1n]);
    expect(await reader.overdueBuybacks()).to.deep.equal([]);
    expect(await reader.isOverdue(1n)).to.equal(false);
    let totals = await reader.totals();
    expect(totals).to.include({ edsdBalance: h.u(350), totalEdsdWithdrawn: h.u(400), edsdOutstanding: h.u(400) });

    // 400 EDSD bought 1,600 EDM: 0.25 EDSD per EDM.
    const approved = await as(f.operator).approveEdm(e18(1600));
    expect(approved.txHash).to.match(/^0x/);
    expect(await edm.allowance(f.operator.address, reserveAddr)).to.equal(e18(1600));
    const supplyBefore = await edm.totalSupply();
    const closed = await as(f.operator).closeBuyback(1n, e18(1600), PURCHASE);
    expect(closed).to.include({
      id: 1n, edsdAmount: h.u(400), edmBought: e18(1600), edmBurned: e18(1600), late: false, capReached: false,
      destroyedInSupply: true,
    });
    expect(closed.priceE18).to.equal(sdk.impliedPrice(h.u(400), e18(1600)));
    expect(closed.priceE18).to.equal(await reader.impliedPriceOnChain(h.u(400), e18(1600)));
    expect(closed.priceE18).to.equal(25n * 10n ** 16n);
    expect(await edm.totalSupply()).to.equal(supplyBefore - e18(1600));

    const buyback = await reader.getBuyback(1n);
    expect(buyback).to.include({
      state: BuybackState.CLOSED, edmBought: e18(1600), edmBurned: e18(1600), priceE18: closed.priceE18,
      resolveRef: PURCHASE, resolvedAt: await time.latest(),
    });
    totals = await reader.totals();
    expect(totals).to.include({
      edsdBalance: h.u(350), totalEdsdReceived: h.u(750), totalEdsdWithdrawn: h.u(400), totalEdsdCovered: h.u(400),
      edsdOutstanding: 0n, totalEdmBurned: e18(1600), totalEdmDestroyedInSupply: e18(1600), totalEdmSunk: 0n,
      remainingBurnCapacity: e18(400_000_000) - e18(1600), buybackCount: 1n,
    });
    // The interface's accounting identity, from the SDK's numbers.
    expect(totals.totalEdsdReceived).to.equal(
      totals.edsdBalance + totals.edsdOutstanding + totals.totalEdsdCovered + totals.totalEdsdSwept
    );
    expect(await reader.openBuybacks()).to.deep.equal([]);
  });

  it("cancelBuyback returns the EDSD; nothing is burned", async function () {
    await as(f.operator).openBuyback(h.u(300), f.operator.address, REF);
    await as(f.operator).approveEdsd(h.u(300));
    const cancelled = await as(f.operator).cancelBuyback(1n, id("no liquidity"));
    expect(cancelled).to.include({ id: 1n, edsdAmount: h.u(300), late: false });
    expect((await reader.getBuyback(1n)).state).to.equal(BuybackState.CANCELLED);
    expect((await reader.getBuyback(1n)).resolveRef).to.equal(id("no liquidity"));
    const totals = await reader.totals();
    expect(totals).to.include({
      edsdBalance: h.u(750), totalEdsdWithdrawn: h.u(300), totalEdsdReturned: h.u(300), edsdOutstanding: 0n,
      totalEdmBurned: 0n,
    });
    expect(totals.totalEdsdWithdrawn).to.equal(totals.edsdOutstanding + totals.totalEdsdCovered + totals.totalEdsdReturned);
  });

  it("an overdue buyback blocks new ones until it is closed (flagged late)", async function () {
    await as(f.operator).openBuyback(h.u(100), f.recipient.address, REF);
    await time.increase(WINDOW + 1);
    expect(await reader.isOverdue(1n)).to.equal(true);
    expect(await reader.overdueBuybacks()).to.deep.equal([1n]);
    expect((await reader.totals()).edsdOverdue).to.equal(h.u(100));

    const e = await revertOf(() => as(f.operator).openBuyback(h.u(100), f.recipient.address, id("ticket-2")));
    expect(e.errorName).to.equal("BuybackOverdue");
    expect(e.errorArgs).to.deep.equal({ id: 1n });
    expect(e.message).to.equal("BurnReserve.openBuyback reverted: BuybackOverdue(id=1)");

    await as(f.operator).approveEdm(e18(10));
    const closed = await as(f.operator).closeBuyback(1n, e18(10), PURCHASE);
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
    const reserve = await (await ethers.getContractFactory("BurnReserve")).deploy(
      await f.edsd.getAddress(), await bridged.getAddress(), f.admin.address, 0, MAX_BUYBACK, WINDOW
    );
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

    let e = await revertOf(() => as(f.operator).openBuyback(h.u(100), f.recipient.address, id("ticket-2")));
    expect(e.errorName).to.equal("EnforcedPause");
    // Closing is never paused.
    await as(f.operator).approveEdm(e18(400));
    expect((await as(f.operator).closeBuyback(1n, e18(400), PURCHASE)).edmBurned).to.equal(e18(400));

    e = await revertOf(() => as(f.guardian).unpause());
    expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");
    e = await revertOf(() => as(f.stranger).pause());
    expect(e.errorArgs).to.deep.equal({ account: f.stranger.address, neededRole: await f.reserve.PAUSER_ROLE() });
    await as(f.admin).unpause();
    expect(await reader.paused()).to.equal(false);
    expect((await as(f.operator).openBuyback(h.u(100), f.recipient.address, id("ticket-2"))).id).to.equal(2n);
  });

  it("admin settings: maximum buyback and window; sweep only after the cap", async function () {
    const max = await as(f.admin).setMaxBuybackAmount(h.u(50));
    expect(max.events[0].args).to.deep.equal({ previous: MAX_BUYBACK, current: h.u(50) });
    let e = await revertOf(() => as(f.operator).openBuyback(h.u(51), f.recipient.address, REF));
    expect(e.errorName).to.equal("BuybackTooLarge");
    expect(e.errorArgs).to.deep.equal({ edsdAmount: h.u(51), max: h.u(50) });
    e = await revertOf(() => as(f.admin).setMaxBuybackAmount(0n));
    expect(e.errorName).to.equal("ZeroAmount");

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

    e = await revertOf(() => as(f.admin).sweepAfterCap(f.treasury.address));
    expect(e.errorName).to.equal("BurnCapNotReached");
    expect(e.errorArgs).to.deep.equal({ totalEdmBurned: 0n, cap: e18(400_000_000) });
  });

  it("the cap: the close that reaches it burns only what fits, then the reserve can be swept", async function () {
    const cap = e18(400_000_000);
    await edm.mint(f.operator.address, cap);
    await as(f.operator).openBuyback(h.u(100), f.recipient.address, REF);
    await as(f.operator).approveEdm(cap + e18(5));
    const closed = await as(f.operator).closeBuyback(1n, cap + e18(5), PURCHASE);
    expect(closed).to.include({ edmBought: cap + e18(5), edmBurned: cap, capReached: true });
    const floor = sdk.findEvent(closed.events, "SupplyFloorReached");
    expect(floor.args).to.deep.equal({ id: 1n, edmBurned: cap, edmLeft: e18(5), totalEdmBurned: cap });
    const totals = await reader.totals();
    expect(totals).to.include({ burnCapReached: true, remainingBurnCapacity: 0n, totalEdmBurned: cap });

    const e = await revertOf(() => as(f.operator).openBuyback(h.u(100), f.recipient.address, id("ticket-2")));
    expect(e.errorName).to.equal("BurnCapReached");
    const swept = await as(f.admin).sweepAfterCap(f.treasury.address);
    expect(swept.amount).to.equal(h.u(650));
    expect((await reader.totals()).totalEdsdSwept).to.equal(h.u(650));
    expect(await reader.edsdAvailable()).to.equal(0n);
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
    expect(e.errorName).to.equal("InsufficientReserve");
    expect(e.errorArgs).to.deep.equal({ available: h.u(350), needed: h.u(400) });

    e = await revertOf(() => reader.getBuyback(9n));
    expect(e.errorName).to.equal("UnknownBuyback");
    expect(e.errorArgs).to.deep.equal({ id: 9n });
    expect(e.method).to.equal("BurnReserve.getBuyback");
    e = await revertOf(() => reader.isOverdue(9n));
    expect(e.errorName).to.equal("UnknownBuyback");
    e = await revertOf(() => as(f.operator).closeBuyback(9n, e18(1), PURCHASE));
    expect(e.errorName).to.equal("UnknownBuyback");

    // Closing without an allowance: the EDM token's own error is passed on (not an EDMA contract's).
    e = await revertOf(() => as(f.operator).closeBuyback(1n, e18(1), PURCHASE));
    expect(e.errorName).to.equal("ERC20InsufficientAllowance");

    await as(f.operator).approveEdm(e18(1));
    await as(f.operator).closeBuyback(1n, e18(1), PURCHASE);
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
