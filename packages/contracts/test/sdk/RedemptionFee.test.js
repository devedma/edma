// @edma/sdk and the redemption fee of USDvf (decision D-37), against the deployed EDSD contract:
// redemptionFee / setRedemptionFee, quoteRedemptionFee (centFee) equal to the fee the contract
// fixes at requestRedemption, the fee and the burned amount in the results of requestRedemption
// and settleRedemption, getRedemption(id).fee, edsdTotals().totalRedemptionFees, the decoded
// events and errors.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const h = require("../helpers/fixture");
const sdk = require("./_sdk");

const { EdmaClient, RedemptionState, centFee } = sdk;
const id = (s) => ethers.id(s);

/** Runs `fn`, which must reject with an EdmaRevertError, and returns that error. */
async function revertOf(fn) {
  try {
    await fn();
  } catch (e) {
    expect(e, String(e)).to.be.instanceOf(sdk.EdmaRevertError);
    return e;
  }
  throw new Error("expected a revert");
}

describe("SDK EdmaClient: USDvf redemption fee (D-37)", function () {
  let f, addresses, reader, asAdmin, asSupplier, asOperator, asTreasury;

  /** The trade fixture, with 400,000 free USDvf for the supplier and the operator as redeemer. */
  async function fixture() {
    const f = await h.deployFixture();
    // Free USDvf for the tests without going through a whole order: the admin acts as a controller here.
    await f.edsd.connect(f.admin).grantRole(await f.edsd.CONTROLLER_ROLE(), f.admin.address);
    await f.edsd.connect(f.admin).mintLocked(f.supplier.address, id("sdk-fee-lock"), h.u(400000), id("sdk-fee-pay"));
    await f.edsd.connect(f.admin).release(id("sdk-fee-lock"), [], []);
    await f.edsd.connect(f.admin).grantRole(await f.edsd.REDEEMER_ROLE(), f.operator.address);
    return f;
  }

  beforeEach(async function () {
    f = await loadFixture(fixture);
    addresses = { settlement: await f.settlement.getAddress(), gate: await f.gate.getAddress(), edsd: await f.edsd.getAddress() };
    reader = new EdmaClient(addresses, ethers.provider);
    asAdmin = new EdmaClient(addresses, f.admin);
    asSupplier = new EdmaClient(addresses, f.supplier);
    asOperator = new EdmaClient(addresses, f.operator);
    asTreasury = new EdmaClient(addresses, f.treasury);
  });

  it("default: no fee; the maximum is 100 bps; a quote is the whole amount", async function () {
    expect(await reader.redemptionFee()).to.deep.equal({ bps: 0, recipient: ethers.ZeroAddress, maxBps: 100 });
    expect(await reader.quoteRedemptionFee(h.u(100000), f.supplier.address)).to.deep.equal({
      amount: h.u(100000), fee: 0n, net: h.u(100000), bps: 0, recipient: ethers.ZeroAddress, recipientExempt: false,
    });
    expect((await reader.edsdTotals()).totalRedemptionFees).to.equal(0n);
    const { redemptionId, fee } = await asSupplier.requestRedemption(h.u(1000), id("iban-0"));
    expect(fee).to.equal(0n);
    expect((await reader.getRedemption(redemptionId)).fee).to.equal(0n);
    const settled = await asOperator.settleRedemption(redemptionId);
    expect([settled.burned, settled.fee]).to.deep.equal([h.u(1000), 0n]);
  });

  it("setRedemptionFee: the admin sets rate and recipient; RedemptionFeeSet decoded; redemptionFee reads it back", async function () {
    const tx = await asAdmin.setRedemptionFee(50, f.treasury.address);
    const event = sdk.findEvent(tx.events, "RedemptionFeeSet", "EDSD");
    expect(event.args).to.deep.equal({ bps: 50n, recipient: f.treasury.address });
    expect(await reader.redemptionFee()).to.deep.equal({ bps: 50, recipient: f.treasury.address, maxBps: 100 });
  });

  it("quote → request → settle: the quoted fee is the fee fixed at request; settle reports burned and fee; totals follow", async function () {
    await asAdmin.setRedemptionFee(50, f.treasury.address);
    const supplyBefore = (await reader.edsdTotals()).totalSupply;
    // the golden figures of the design: 356,400.00 → 1,782.00
    const quote = await asSupplier.quoteRedemptionFee(h.u("356400.00")); // holder: the client's signer
    expect(quote).to.deep.equal({
      amount: h.u(356400), fee: h.u(1782), net: h.u(354618), bps: 50, recipient: f.treasury.address, recipientExempt: false,
    });
    const requested = await asSupplier.requestRedemption(quote.amount, id("iban-1"));
    expect(requested.fee).to.equal(quote.fee);
    expect(sdk.findEvent(requested.events, "RedemptionRequested").args).to.deep.equal({
      redemptionId: requested.redemptionId, holder: f.supplier.address, amount: h.u(356400), fee: h.u(1782), payoutRef: id("iban-1"),
    });
    expect(await reader.getRedemption(requested.redemptionId)).to.deep.equal({
      holder: f.supplier.address, amount: h.u(356400), payoutRef: id("iban-1"), state: RedemptionState.PENDING, fee: h.u(1782),
    });
    // a rate change after the request does not move its fee
    await asAdmin.setRedemptionFee(100, f.treasury.address);
    const settled = await asOperator.settleRedemption(requested.redemptionId);
    expect([settled.burned, settled.fee]).to.deep.equal([h.u(354618), h.u(1782)]);
    expect(sdk.findEvent(settled.events, "RedemptionSettled").args).to.deep.equal({
      redemptionId: requested.redemptionId, holder: f.supplier.address, burned: h.u(354618), fee: h.u(1782),
    });
    const totals = await reader.edsdTotals();
    expect(totals).to.include({ totalRedeemed: h.u(354618), totalRedemptionFees: h.u(1782), pendingRedemptions: 0n });
    expect(totals.totalSupply).to.equal(supplyBefore - h.u(354618));
    expect(await reader.freeBalanceOf(f.treasury.address)).to.equal(h.u(1782));
  });

  it("reject: the whole amount returns, no fee is charged", async function () {
    await asAdmin.setRedemptionFee(50, f.treasury.address);
    const { redemptionId, fee } = await asSupplier.requestRedemption(h.u(100000), id("iban-2"));
    expect(fee).to.equal(h.u(500));
    await asOperator.rejectRedemption(redemptionId, "KYC incomplete");
    expect((await reader.getRedemption(redemptionId)).state).to.equal(RedemptionState.REJECTED);
    expect(await reader.freeBalanceOf(f.supplier.address)).to.equal(h.u(400000));
    expect(await reader.freeBalanceOf(f.treasury.address)).to.equal(0n);
    expect((await reader.edsdTotals()).totalRedemptionFees).to.equal(0n);
  });

  it("the recipient pays no fee: quoteRedemptionFee says so, by argument and by the client's signer", async function () {
    await asAdmin.setRedemptionFee(50, f.treasury.address);
    await asSupplier.transfer(f.treasury.address, h.u(1000));
    const byArg = await reader.quoteRedemptionFee(h.u(1000), f.treasury.address);
    const bySigner = await asTreasury.quoteRedemptionFee(h.u(1000));
    for (const q of [byArg, bySigner]) expect(q).to.include({ fee: 0n, net: h.u(1000), recipientExempt: true });
    // a read-only client without a holder: no exemption is assumed
    expect(await reader.quoteRedemptionFee(h.u(1000))).to.include({ fee: h.u(5), recipientExempt: false });
    const { fee } = await asTreasury.requestRedemption(h.u(1000), id("iban-t"));
    expect(fee).to.equal(0n);
  });

  it("quoteRedemptionFee equals the fee the contract fixes, for 60 random amounts and rates (fixed seed)", async function () {
    // mulberry32
    let a = 0xd37 >>> 0;
    const rand = () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    for (let i = 0; i < 60; i++) {
      const bps = Math.floor(rand() * 101);
      await asAdmin.setRedemptionFee(bps, bps === 0 && rand() < 0.5 ? ethers.ZeroAddress : f.treasury.address);
      // amounts from one base unit to 5,000 USDvf, a third of them whole cents
      let amount = 1n + BigInt(Math.floor(rand() * 5e9));
      if (i % 3 === 0) amount = (amount / 10_000n) * 10_000n || 10_000n;
      const quote = await asSupplier.quoteRedemptionFee(amount);
      expect(quote.fee, `${amount} @ ${bps}`).to.equal(centFee(amount, bps));
      const { fee } = await asSupplier.requestRedemption(amount, id(`iban-r${i}`));
      expect(fee, `${amount} @ ${bps}`).to.equal(quote.fee);
      expect(quote.net + quote.fee).to.equal(amount);
    }
  });

  it("refusals are decoded: rate above the maximum, recipient not a participant, the token itself, a zero recipient, a caller without the admin role", async function () {
    let e = await revertOf(() => asAdmin.setRedemptionFee(101, f.treasury.address));
    expect(e.errorName).to.equal("RedemptionFeeTooHigh");
    expect(e.errorArgs).to.deep.equal({ bps: 101n, maxBps: 100n });
    expect(e.decoded.explanation).to.equal(sdk.explainError("RedemptionFeeTooHigh"));
    expect(e.message).to.contain("MAX_REDEMPTION_FEE_BPS");
    e = await revertOf(() => asAdmin.setRedemptionFee(50, f.stranger.address));
    expect(e.errorName).to.equal("RecipientNotParticipant");
    expect(e.errorArgs).to.deep.equal({ account: f.stranger.address });
    e = await revertOf(() => asAdmin.setRedemptionFee(50, addresses.edsd));
    expect(e.errorName).to.equal("InvalidRecipient");
    e = await revertOf(() => asAdmin.setRedemptionFee(50, ethers.ZeroAddress));
    expect(e.errorName).to.equal("ZeroAddress");
    e = await revertOf(() => asSupplier.setRedemptionFee(50, f.treasury.address));
    expect(e.errorName).to.equal("AccessControlUnauthorizedAccount");
    // a pending fee whose recipient was removed from the participants: settle names it
    await asAdmin.setRedemptionFee(50, f.treasury.address);
    const { redemptionId } = await asSupplier.requestRedemption(h.u(100), id("iban-x"));
    await asAdmin.removeParticipant(f.treasury.address);
    e = await revertOf(() => asOperator.settleRedemption(redemptionId));
    expect(e.errorName).to.equal("RecipientNotParticipant");
    await expect(reader.quoteRedemptionFee(0n)).to.be.rejectedWith(RangeError);
  });
});
