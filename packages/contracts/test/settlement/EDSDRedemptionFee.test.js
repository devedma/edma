// The redemption fee of the EDSD contract (USDvf), decision D-37: a rate of at most 1% set by the
// default admin, fixed at requestRedemption (half up to the cent, CentMath.fee), taken at
// settleRedemption (amount − fee burned, fee transferred to the recipient through the token's
// transfer rule), nothing taken at rejectRedemption. Default 0: EDSD.test.js and
// EDSDClosedLoop.test.js run with the fee at 0 and keep their expectations.
// Invariants R-1 and R-2 are checked over random sequences with fixed seeds at the end.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");

const U = (n) => ethers.parseUnits(String(n), 6); // 6 decimals
const id = (s) => ethers.id(s);
const ZERO_ADDR = ethers.ZeroAddress;
const CENT = 10_000n;
const RedemptionState = { NONE: 0n, PENDING: 1n, SETTLED: 2n, REJECTED: 3n };
const L2_STANDARD_BRIDGE = "0x4200000000000000000000000000000000000010";
const LAST_PREDEPLOY = "0x42000000000000000000000000000000000007fF";
const FIRST_AFTER_PREDEPLOYS = "0x4200000000000000000000000000000000000800";

/// CentMath.fee, written out independently of the SDK: half up to the cent.
const centFee = (amount, bps) => ((amount * BigInt(bps) + 50_000_000n) / 100_000_000n) * CENT;

describe("EDSD redemption fee (D-37)", function () {
  async function deploy() {
    const [admin, controller, redeemer, supplier, other, treasury, burnReserve, stranger, pauser] = await ethers.getSigners();
    const edsd = await (await ethers.getContractFactory("EDSD")).deploy(admin.address, 0);
    await edsd.connect(admin).grantRole(await edsd.CONTROLLER_ROLE(), controller.address);
    await edsd.connect(admin).grantRole(await edsd.REDEEMER_ROLE(), redeemer.address);
    await edsd.connect(admin).grantRole(await edsd.PAUSER_ROLE(), pauser.address);
    // Closed (D-30): the accounts of these tests are participants; `stranger` is not.
    await edsd.connect(admin).admitParticipants([supplier.address, other.address, treasury.address, burnReserve.address]);
    // supplier: 500,000 free (a released lock) and 20,000 locked
    await edsd.connect(controller).mintLocked(supplier.address, id("L0"), U(500000), id("PAY0"));
    await edsd.connect(controller).release(id("L0"), [], []);
    await edsd.connect(controller).mintLocked(supplier.address, id("L1"), U(20000), id("PAY1"));
    const self = await edsd.getAddress();
    return { edsd, self, admin, controller, redeemer, supplier, other, treasury, burnReserve, stranger, pauser };
  }

  /// The same, with a fee of 50 bps to the treasury.
  async function withFee() {
    const f = await deploy();
    await f.edsd.connect(f.admin).setRedemptionFee(50, f.treasury.address);
    return f;
  }

  async function totals(edsd, self) {
    return {
      supply: await edsd.totalSupply(),
      redeemed: await edsd.totalRedeemed(),
      fees: await edsd.totalRedemptionFees(),
      pending: await edsd.pendingRedemptions(),
      escrow: await edsd.balanceOf(self),
    };
  }

  // ════════════════════════════════════════════════════════════════════════════
  describe("default: no fee", function () {
    it("rate 0, no recipient, maximum 100 bps, no fees counted", async function () {
      const { edsd } = await loadFixture(deploy);
      expect(await edsd.redemptionFeeBps()).to.equal(0n);
      expect(await edsd.redemptionFeeRecipient()).to.equal(ZERO_ADDR);
      expect(await edsd.MAX_REDEMPTION_FEE_BPS()).to.equal(100n);
      expect(await edsd.totalRedemptionFees()).to.equal(0n);
    });

    it("a redemption stores fee 0, settle burns the whole amount and moves nothing else", async function () {
      const { edsd, self, redeemer, supplier } = await loadFixture(deploy);
      const supply = await edsd.totalSupply();
      await expect(edsd.connect(supplier).requestRedemption(U(100000), id("P1")))
        .to.emit(edsd, "RedemptionRequested").withArgs(1, supplier.address, U(100000), 0, id("P1"));
      expect((await edsd.getRedemption(1)).fee).to.equal(0n);
      const tx = await edsd.connect(redeemer).settleRedemption(1);
      await expect(tx).to.emit(edsd, "RedemptionSettled").withArgs(1, supplier.address, U(100000), 0);
      const transfers = (await tx.wait()).logs.map((l) => edsd.interface.parseLog(l)).filter((e) => e && e.name === "Transfer");
      expect(transfers.map((e) => [e.args.from, e.args.to, e.args.value])).to.deep.equal([[self, ZERO_ADDR, U(100000)]]);
      expect(await totals(edsd, self)).to.deep.equal({ supply: supply - U(100000), redeemed: U(100000), fees: 0n, pending: 0n, escrow: 0n });
    });
  });

  // ════════════════════════════════════════════════════════════════════════════
  describe("setRedemptionFee", function () {
    it("default admin sets rate and recipient; event RedemptionFeeSet; 100 bps is the maximum", async function () {
      const { edsd, admin, treasury, other } = await loadFixture(deploy);
      await expect(edsd.connect(admin).setRedemptionFee(50, treasury.address))
        .to.emit(edsd, "RedemptionFeeSet").withArgs(50, treasury.address);
      expect(await edsd.redemptionFeeBps()).to.equal(50n);
      expect(await edsd.redemptionFeeRecipient()).to.equal(treasury.address);
      await edsd.connect(admin).setRedemptionFee(100, other.address);
      expect(await edsd.redemptionFeeBps()).to.equal(100n);
      expect(await edsd.redemptionFeeRecipient()).to.equal(other.address);
      await expect(edsd.connect(admin).setRedemptionFee(101, treasury.address))
        .to.be.revertedWithCustomError(edsd, "RedemptionFeeTooHigh").withArgs(101, 100);
      await expect(edsd.connect(admin).setRedemptionFee(65535, treasury.address))
        .to.be.revertedWithCustomError(edsd, "RedemptionFeeTooHigh").withArgs(65535, 100);
      expect(await edsd.redemptionFeeBps()).to.equal(100n);
    });

    it("only the default admin: every other role and a stranger are refused", async function () {
      const { edsd, controller, redeemer, pauser, supplier, stranger, treasury } = await loadFixture(deploy);
      const ADMIN = await edsd.DEFAULT_ADMIN_ROLE();
      for (const caller of [controller, redeemer, pauser, supplier, stranger, treasury]) {
        await expect(edsd.connect(caller).setRedemptionFee(50, treasury.address))
          .to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount").withArgs(caller.address, ADMIN);
      }
      expect(await edsd.redemptionFeeBps()).to.equal(0n);
    });

    it("recipient rules: zero only with rate 0; never the token or an OP Stack predeploy; a participant while closed", async function () {
      const { edsd, self, admin, stranger, treasury } = await loadFixture(deploy);
      await expect(edsd.connect(admin).setRedemptionFee(1, ZERO_ADDR)).to.be.revertedWithCustomError(edsd, "ZeroAddress");
      for (const bad of [self, L2_STANDARD_BRIDGE, "0x4200000000000000000000000000000000000000", LAST_PREDEPLOY]) {
        await expect(edsd.connect(admin).setRedemptionFee(50, bad))
          .to.be.revertedWithCustomError(edsd, "InvalidRecipient").withArgs(ethers.getAddress(bad));
        await expect(edsd.connect(admin).setRedemptionFee(0, bad))
          .to.be.revertedWithCustomError(edsd, "InvalidRecipient").withArgs(ethers.getAddress(bad));
      }
      // just past the predeploy range: an ordinary address, refused only because it is no participant
      await expect(edsd.connect(admin).setRedemptionFee(50, FIRST_AFTER_PREDEPLOYS))
        .to.be.revertedWithCustomError(edsd, "RecipientNotParticipant").withArgs(FIRST_AFTER_PREDEPLOYS);
      await expect(edsd.connect(admin).setRedemptionFee(50, stranger.address))
        .to.be.revertedWithCustomError(edsd, "RecipientNotParticipant").withArgs(stranger.address);
      // switching off: (0, zero) is accepted, also after a fee was set
      await edsd.connect(admin).setRedemptionFee(50, treasury.address);
      await expect(edsd.connect(admin).setRedemptionFee(0, ZERO_ADDR)).to.emit(edsd, "RedemptionFeeSet").withArgs(0, ZERO_ADDR);
      expect(await edsd.redemptionFeeRecipient()).to.equal(ZERO_ADDR);
      // once transfers are open the participant list is not read
      await edsd.connect(admin).openTransfers();
      await edsd.connect(admin).setRedemptionFee(50, stranger.address);
      expect(await edsd.redemptionFeeRecipient()).to.equal(stranger.address);
      await expect(edsd.connect(admin).setRedemptionFee(50, L2_STANDARD_BRIDGE)).to.be.revertedWithCustomError(edsd, "InvalidRecipient");
    });

    it("works while paused (it moves nothing)", async function () {
      const { edsd, admin, pauser, treasury } = await loadFixture(deploy);
      await edsd.connect(pauser).pause();
      await expect(edsd.connect(admin).setRedemptionFee(50, treasury.address)).to.emit(edsd, "RedemptionFeeSet");
      expect(await edsd.redemptionFeeBps()).to.equal(50n);
    });
  });

  // ════════════════════════════════════════════════════════════════════════════
  describe("fee half up to the cent (CentMath.fee)", function () {
    // [amount, bps, fee]
    const vectors = [
      [U("356400.00"), 50, U("1782.00")],
      [U("100000.00"), 50, U("500.00")],
      [U("0.01"), 50, 0n],
      [U("1.00"), 50, U("0.01")], // 0.005 → exact half cent rounds up
      [U("0.99"), 50, 0n], // 0.00495 → down
      [U("333333.33"), 100, U("3333.33")],
      [U("0.50"), 100, U("0.01")],
      [U("0.49"), 100, 0n],
      [1n, 100, 0n], // one base unit
      [U("1234.567891"), 50, U("6.17")], // not whole cents: accepted, fee in whole cents
      [U("100000.00"), 1, U("10.00")],
    ];
    it("the stored fee and the event equal the vectors; the fee is always whole cents", async function () {
      const { edsd, admin, controller, treasury, supplier } = await loadFixture(deploy);
      // the vectors add up to more than the fixture's free balance
      await edsd.connect(controller).mintLocked(supplier.address, id("LV"), U(1000000), id("PAYV"));
      await edsd.connect(controller).release(id("LV"), [], []);
      let rid = 0;
      for (const [amount, bps, fee] of vectors) {
        expect(centFee(amount, bps), `vector ${amount} @ ${bps}`).to.equal(fee);
        await edsd.connect(admin).setRedemptionFee(bps, treasury.address);
        rid++;
        await expect(edsd.connect(supplier).requestRedemption(amount, id(`P${rid}`)))
          .to.emit(edsd, "RedemptionRequested").withArgs(rid, supplier.address, amount, fee, id(`P${rid}`));
        const r = await edsd.getRedemption(rid);
        expect(r.fee, `${amount} @ ${bps}`).to.equal(fee);
        expect(r.amount).to.equal(amount);
        expect(r.fee % CENT).to.equal(0n);
      }
    });
  });

  // ════════════════════════════════════════════════════════════════════════════
  describe("request, settle, reject with 50 bps", function () {
    it("request 100,000: fee 500 stored, the whole 100,000 escrowed", async function () {
      const { edsd, self, supplier } = await loadFixture(withFee);
      const tx = edsd.connect(supplier).requestRedemption(U(100000), id("P1"));
      await expect(tx).to.emit(edsd, "RedemptionRequested").withArgs(1, supplier.address, U(100000), U(500), id("P1"));
      await expect(tx).to.emit(edsd, "Transfer").withArgs(supplier.address, self, U(100000));
      const r = await edsd.getRedemption(1);
      expect([r.holder, r.amount, r.payoutRef, r.state, r.fee]).to.deep.equal([supplier.address, U(100000), id("P1"), RedemptionState.PENDING, U(500)]);
      expect(await edsd.pendingRedemptions()).to.equal(U(100000));
      expect(await edsd.balanceOf(self)).to.equal(U(100000));
      expect(await edsd.freeBalanceOf(supplier.address)).to.equal(U(400000));
    });

    it("settle burns 99,500, the treasury receives 500; totals and counters follow (R-1, R-2)", async function () {
      const { edsd, self, redeemer, supplier, treasury } = await loadFixture(withFee);
      await edsd.connect(supplier).requestRedemption(U(100000), id("P1"));
      const before = await totals(edsd, self);
      const tx = await edsd.connect(redeemer).settleRedemption(1);
      await expect(tx).to.emit(edsd, "RedemptionSettled").withArgs(1, supplier.address, U(99500), U(500));
      const transfers = (await tx.wait()).logs.map((l) => edsd.interface.parseLog(l)).filter((e) => e && e.name === "Transfer");
      expect(transfers.map((e) => [e.args.from, e.args.to, e.args.value])).to.deep.equal([
        [self, ZERO_ADDR, U(99500)],
        [self, treasury.address, U(500)],
      ]);
      expect(await edsd.balanceOf(treasury.address)).to.equal(U(500));
      expect(await totals(edsd, self)).to.deep.equal({
        supply: before.supply - U(99500), redeemed: U(99500), fees: U(500), pending: 0n, escrow: 0n,
      });
      expect((await edsd.getRedemption(1)).state).to.equal(RedemptionState.SETTLED);
      expect(await edsd.freeBalanceOf(supplier.address)).to.equal(U(400000));
    });

    it("reject returns the whole 100,000 and moves no fee", async function () {
      const { edsd, self, redeemer, supplier, treasury } = await loadFixture(withFee);
      const supply = await edsd.totalSupply();
      await edsd.connect(supplier).requestRedemption(U(100000), id("P1"));
      const tx = await edsd.connect(redeemer).rejectRedemption(1, "no");
      await expect(tx).to.emit(edsd, "RedemptionRejected").withArgs(1, supplier.address, U(100000), "no");
      const transfers = (await tx.wait()).logs.map((l) => edsd.interface.parseLog(l)).filter((e) => e && e.name === "Transfer");
      expect(transfers.map((e) => [e.args.from, e.args.to, e.args.value])).to.deep.equal([[self, supplier.address, U(100000)]]);
      expect(await edsd.freeBalanceOf(supplier.address)).to.equal(U(500000));
      expect(await edsd.balanceOf(treasury.address)).to.equal(0n);
      expect(await totals(edsd, self)).to.deep.equal({ supply, redeemed: 0n, fees: 0n, pending: 0n, escrow: 0n });
      // the stored fee stays as it was fixed; it was never charged
      expect((await edsd.getRedemption(1)).fee).to.equal(U(500));
      expect((await edsd.getRedemption(1)).state).to.equal(RedemptionState.REJECTED);
    });

    it("the fee is fixed at request: a later rate change, up, down or off, does not alter a pending request", async function () {
      const { edsd, self, admin, redeemer, supplier, treasury } = await loadFixture(withFee);
      await edsd.connect(supplier).requestRedemption(U(100000), id("P1")); // 500 at 50 bps
      await edsd.connect(admin).setRedemptionFee(100, treasury.address);
      await edsd.connect(supplier).requestRedemption(U(100000), id("P2")); // 1,000 at 100 bps
      await edsd.connect(admin).setRedemptionFee(0, treasury.address);
      await edsd.connect(supplier).requestRedemption(U(100000), id("P3")); // 0
      expect((await edsd.getRedemption(1)).fee).to.equal(U(500));
      expect((await edsd.getRedemption(2)).fee).to.equal(U(1000));
      expect((await edsd.getRedemption(3)).fee).to.equal(0n);
      await expect(edsd.connect(redeemer).settleRedemption(1)).to.emit(edsd, "RedemptionSettled").withArgs(1, supplier.address, U(99500), U(500));
      await expect(edsd.connect(redeemer).settleRedemption(2)).to.emit(edsd, "RedemptionSettled").withArgs(2, supplier.address, U(99000), U(1000));
      await expect(edsd.connect(redeemer).settleRedemption(3)).to.emit(edsd, "RedemptionSettled").withArgs(3, supplier.address, U(100000), 0);
      expect(await edsd.balanceOf(treasury.address)).to.equal(U(1500));
      const t = await totals(edsd, self);
      expect([t.redeemed, t.fees, t.pending, t.escrow]).to.deep.equal([U(298500), U(1500), 0n, 0n]);
      expect(t.redeemed + t.fees).to.equal(U(300000)); // R-2
    });

    it("the fee goes to the recipient in force at settlement", async function () {
      const { edsd, admin, redeemer, supplier, treasury, other } = await loadFixture(withFee);
      await edsd.connect(supplier).requestRedemption(U(100000), id("P1"));
      await edsd.connect(admin).setRedemptionFee(50, other.address);
      await edsd.connect(redeemer).settleRedemption(1);
      expect(await edsd.balanceOf(other.address)).to.equal(U(500));
      expect(await edsd.balanceOf(treasury.address)).to.equal(0n);
    });

    it("fee switched off with (0, zero) while a request with a fee is pending: settle reverts until a recipient is set; reject works", async function () {
      const { edsd, self, admin, redeemer, supplier, treasury } = await loadFixture(withFee);
      await edsd.connect(supplier).requestRedemption(U(100000), id("P1"));
      await edsd.connect(supplier).requestRedemption(U(100000), id("P2"));
      await edsd.connect(admin).setRedemptionFee(0, ZERO_ADDR);
      await expect(edsd.connect(redeemer).settleRedemption(1))
        .to.be.revertedWithCustomError(edsd, "ERC20InvalidReceiver").withArgs(ZERO_ADDR);
      expect((await edsd.getRedemption(1)).state).to.equal(RedemptionState.PENDING);
      await edsd.connect(redeemer).rejectRedemption(2, "fee recipient unset");
      await edsd.connect(admin).setRedemptionFee(0, treasury.address);
      await edsd.connect(redeemer).settleRedemption(1);
      expect(await edsd.balanceOf(treasury.address)).to.equal(U(500));
      const t = await totals(edsd, self);
      expect([t.redeemed, t.fees, t.pending, t.escrow]).to.deep.equal([U(99500), U(500), 0n, 0n]);
    });

    it("the recipient redeeming its own balance pays no fee", async function () {
      const { edsd, redeemer, supplier, treasury } = await loadFixture(withFee);
      await edsd.connect(supplier).transfer(treasury.address, U(100000));
      await expect(edsd.connect(treasury).requestRedemption(U(100000), id("T1")))
        .to.emit(edsd, "RedemptionRequested").withArgs(1, treasury.address, U(100000), 0, id("T1"));
      await expect(edsd.connect(redeemer).settleRedemption(1))
        .to.emit(edsd, "RedemptionSettled").withArgs(1, treasury.address, U(100000), 0);
      expect(await edsd.balanceOf(treasury.address)).to.equal(0n);
      expect(await edsd.totalRedemptionFees()).to.equal(0n);
    });

    it("a request made while the holder was the recipient keeps fee 0 after the recipient changes", async function () {
      const { edsd, admin, redeemer, supplier, other } = await loadFixture(withFee);
      await edsd.connect(admin).setRedemptionFee(50, supplier.address);
      await edsd.connect(supplier).requestRedemption(U(1000), id("S1"));
      await edsd.connect(admin).setRedemptionFee(50, other.address);
      await expect(edsd.connect(redeemer).settleRedemption(1)).to.emit(edsd, "RedemptionSettled").withArgs(1, supplier.address, U(1000), 0);
      expect(await edsd.balanceOf(other.address)).to.equal(0n);
    });
  });

  // ════════════════════════════════════════════════════════════════════════════
  describe("closed loop, pause and locks", function () {
    it("recipient removed from the participants: settle with a fee reverts RecipientNotParticipant; reject works; re-admitted, settle works", async function () {
      const { edsd, self, admin, redeemer, supplier, treasury } = await loadFixture(withFee);
      await edsd.connect(supplier).requestRedemption(U(100000), id("P1"));
      await edsd.connect(supplier).requestRedemption(U(100000), id("P2"));
      await edsd.connect(admin).removeParticipant(treasury.address);
      await expect(edsd.connect(redeemer).settleRedemption(1))
        .to.be.revertedWithCustomError(edsd, "RecipientNotParticipant").withArgs(treasury.address);
      expect((await edsd.getRedemption(1)).state).to.equal(RedemptionState.PENDING);
      await edsd.connect(redeemer).rejectRedemption(2, "no");
      // nor can the admin name it again while it is not a participant
      await expect(edsd.connect(admin).setRedemptionFee(50, treasury.address))
        .to.be.revertedWithCustomError(edsd, "RecipientNotParticipant").withArgs(treasury.address);
      await edsd.connect(admin).admitParticipant(treasury.address);
      await edsd.connect(redeemer).settleRedemption(1);
      expect(await edsd.balanceOf(treasury.address)).to.equal(U(500));
      const t = await totals(edsd, self);
      expect([t.redeemed, t.fees, t.pending, t.escrow]).to.deep.equal([U(99500), U(500), 0n, 0n]);
    });

    it("a fee-free request settles even when the recipient is no longer a participant", async function () {
      const { edsd, admin, redeemer, supplier, treasury } = await loadFixture(deploy);
      await edsd.connect(supplier).requestRedemption(U(100), id("P1")); // rate 0
      await edsd.connect(admin).setRedemptionFee(50, treasury.address);
      await edsd.connect(admin).removeParticipant(treasury.address);
      await expect(edsd.connect(redeemer).settleRedemption(1)).to.emit(edsd, "RedemptionSettled").withArgs(1, supplier.address, U(100), 0);
    });

    it("once transfers are open the recipient need not be a participant", async function () {
      const { edsd, admin, redeemer, supplier, treasury } = await loadFixture(withFee);
      await edsd.connect(supplier).requestRedemption(U(100000), id("P1"));
      await edsd.connect(admin).removeParticipant(treasury.address);
      await edsd.connect(admin).openTransfers();
      await edsd.connect(redeemer).settleRedemption(1);
      expect(await edsd.balanceOf(treasury.address)).to.equal(U(500));
    });

    it("a holder removed from the participants still redeems and pays the fee (the sender is never checked)", async function () {
      const { edsd, admin, redeemer, supplier, treasury } = await loadFixture(withFee);
      await edsd.connect(admin).removeParticipant(supplier.address);
      await edsd.connect(supplier).requestRedemption(U(100000), id("P1"));
      await edsd.connect(redeemer).settleRedemption(1);
      expect(await edsd.balanceOf(treasury.address)).to.equal(U(500));
    });

    it("paused: request and settle revert, reject returns everything with no fee, then settle works after unpause", async function () {
      const { edsd, self, admin, redeemer, supplier, treasury, pauser } = await loadFixture(withFee);
      await edsd.connect(supplier).requestRedemption(U(100000), id("P1"));
      await edsd.connect(supplier).requestRedemption(U(100000), id("P2"));
      await edsd.connect(pauser).pause();
      await expect(edsd.connect(redeemer).settleRedemption(1)).to.be.revertedWithCustomError(edsd, "EnforcedPause");
      await expect(edsd.connect(supplier).requestRedemption(U(1), id("P3"))).to.be.revertedWithCustomError(edsd, "EnforcedPause");
      await expect(edsd.connect(redeemer).rejectRedemption(2, "incident"))
        .to.emit(edsd, "RedemptionRejected").withArgs(2, supplier.address, U(100000), "incident");
      expect(await edsd.freeBalanceOf(supplier.address)).to.equal(U(400000));
      expect(await edsd.balanceOf(treasury.address)).to.equal(0n);
      expect(await edsd.balanceOf(self)).to.equal(await edsd.pendingRedemptions());
      await edsd.connect(admin).unpause();
      await edsd.connect(redeemer).settleRedemption(1);
      expect(await edsd.balanceOf(treasury.address)).to.equal(U(500));
    });

    it("locked balance: still cannot be redeemed with a fee set; the fee is computed on the free amount requested", async function () {
      const { edsd, self, redeemer, supplier, treasury } = await loadFixture(withFee);
      // supplier: 500,000 free, 20,000 locked
      await expect(edsd.connect(supplier).requestRedemption(U(500000) + 1n, id("P1")))
        .to.be.revertedWithCustomError(edsd, "InsufficientFreeBalance").withArgs(supplier.address, U(500000), U(500000) + 1n);
      await expect(edsd.connect(supplier).requestRedemption(U(520000), id("P1")))
        .to.be.revertedWithCustomError(edsd, "InsufficientFreeBalance");
      await edsd.connect(supplier).requestRedemption(U(500000), id("P1")); // exactly the free balance
      expect((await edsd.getRedemption(1)).fee).to.equal(U(2500));
      expect(await edsd.lockedOf(supplier.address)).to.equal(U(20000));
      expect(await edsd.freeBalanceOf(supplier.address)).to.equal(0n);
      await expect(edsd.connect(supplier).requestRedemption(1n, id("P2"))).to.be.revertedWithCustomError(edsd, "InsufficientFreeBalance");
      await edsd.connect(redeemer).settleRedemption(1);
      expect(await edsd.balanceOf(supplier.address)).to.equal(U(20000));
      expect(await edsd.lockedOf(supplier.address)).to.equal(U(20000));
      expect(await edsd.balanceOf(treasury.address)).to.equal(U(2500));
      expect(await edsd.totalLocked()).to.equal(U(20000));
      expect(await edsd.balanceOf(self)).to.equal(0n);
    });

    it("a recipient that holds locks receives the fee as free balance", async function () {
      const { edsd, controller, redeemer, supplier, treasury } = await loadFixture(withFee);
      await edsd.connect(controller).mintLocked(treasury.address, id("LT"), U(1000), id("PAYT"));
      await edsd.connect(supplier).requestRedemption(U(100000), id("P1"));
      await edsd.connect(redeemer).settleRedemption(1);
      expect(await edsd.balanceOf(treasury.address)).to.equal(U(1500));
      expect(await edsd.freeBalanceOf(treasury.address)).to.equal(U(500));
      expect(await edsd.lockedOf(treasury.address)).to.equal(U(1000));
    });
  });

  // ════════════════════════════════════════════════════════════════════════════
  describe("randomised invariant test (R-1, R-2 and the token's invariants)", function () {
    // mulberry32, as in EDSD.test.js
    function prng(seed) {
      let a = seed >>> 0;
      return function () {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }

    for (const seed of [0xfee5, 20261208]) {
      it(`holds over 250 random operations with changing rates and recipients (seed ${seed})`, async function () {
        this.timeout(300000);
        const { edsd, self, admin, controller, redeemer } = await loadFixture(deploy);
        const signers = await ethers.getSigners();
        const holders = signers.slice(10, 14);
        const sinks = signers.slice(14, 16); // fee recipients; they may also redeem
        const everyone = [...holders, ...sinks];
        await edsd.connect(admin).admitParticipants(everyone.map((s) => s.address));
        // the fixture's balances are not part of the model: start from the chain
        const supply0 = await edsd.totalSupply();
        const locked0 = await edsd.totalLocked(); // the fixture's own lock (supplier, 20,000)

        const rand = prng(seed);
        const randInt = (n) => Math.floor(rand() * n);
        const pick = (arr) => arr[randInt(arr.length)];
        const randAmount = (max) => 1n + (BigInt(Math.floor(rand() * 1e9)) * max) / 1000000000n;

        const bal = new Map(everyone.map((s) => [s.address, 0n]));
        const locked = new Map(everyone.map((s) => [s.address, 0n]));
        const locks = [];
        const reds = []; // { id, holder, amount, fee, state }
        let supply = supply0, redeemed = 0n, fees = 0n, pending = 0n, escrow = 0n;
        let rate = 0, recipient = ZERO_ADDR;
        const counts = { mint: 0, release: 0, transfer: 0, request: 0, requestByRecipient: 0, settle: 0, settleWithFee: 0, reject: 0, rejectWithFee: 0, setFee: 0 };
        const free = (a) => bal.get(a) - locked.get(a);

        async function step() {
          const op = randInt(100);
          const lockedLocks = locks.filter((l) => l.state === "LOCKED");
          const pendingReds = reds.filter((r) => r.state === "PENDING");
          const withFree = everyone.filter((s) => free(s.address) > 0n);

          if (op < 15 || (withFree.length === 0 && lockedLocks.length === 0)) {
            const h = pick(everyone);
            const amount = randAmount(U(200000));
            const lockId = id(`lock-${seed}-${locks.length}`);
            await edsd.connect(controller).mintLocked(h.address, lockId, amount, id("pay"));
            locks.push({ id: lockId, holder: h.address, amount, state: "LOCKED" });
            bal.set(h.address, bal.get(h.address) + amount);
            locked.set(h.address, locked.get(h.address) + amount);
            supply += amount;
            counts.mint++;
            return;
          }
          if ((op < 30 || withFree.length === 0) && lockedLocks.length) {
            const l = pick(lockedLocks);
            await edsd.connect(controller).release(l.id, [], []);
            l.state = "RELEASED";
            locked.set(l.holder, locked.get(l.holder) - l.amount);
            counts.release++;
            return;
          }
          if (op < 40) {
            // any rate 0..100 (the maximum), to one of the sinks; sometimes off
            const off = rand() < 0.15;
            rate = off ? 0 : randInt(101);
            recipient = off ? ZERO_ADDR : pick(sinks).address;
            await edsd.connect(admin).setRedemptionFee(rate, recipient);
            if (rand() < 0.3) {
              await expect(edsd.connect(admin).setRedemptionFee(101 + randInt(1000), pick(sinks).address))
                .to.be.revertedWithCustomError(edsd, "RedemptionFeeTooHigh");
            }
            counts.setFee++;
            return;
          }
          if (op < 50) {
            const from = pick(withFree);
            const to = pick(everyone);
            const amount = randAmount(free(from.address));
            await edsd.connect(from).transfer(to.address, amount);
            bal.set(from.address, bal.get(from.address) - amount);
            bal.set(to.address, bal.get(to.address) + amount);
            counts.transfer++;
            return;
          }
          if (op < 75) {
            const h = pick(withFree);
            const f = free(h.address);
            // whole cents most of the time, any amount sometimes, the whole free balance sometimes
            let amount = rand() < 0.2 ? f : randAmount(f);
            if (rand() < 0.7 && amount >= CENT) amount = (amount / CENT) * CENT;
            const fee = rate === 0 || h.address === recipient ? 0n : centFee(amount, rate);
            // one unit more than the free balance is refused whatever the fee
            if (locked.get(h.address) > 0n) {
              await expect(edsd.connect(h).requestRedemption(f + 1n, id("payout")))
                .to.be.revertedWithCustomError(edsd, "InsufficientFreeBalance");
            }
            await expect(edsd.connect(h).requestRedemption(amount, id("payout")))
              .to.emit(edsd, "RedemptionRequested").withArgs(reds.length + 1, h.address, amount, fee, id("payout"));
            reds.push({ id: reds.length + 1, holder: h.address, amount, fee, state: "PENDING" });
            bal.set(h.address, bal.get(h.address) - amount);
            pending += amount;
            escrow += amount;
            counts.request++;
            if (h.address === recipient && rate !== 0) counts.requestByRecipient++;
            return;
          }
          if (op < 90 && pendingReds.length) {
            const r = pick(pendingReds);
            if (r.fee > 0n && recipient === ZERO_ADDR) {
              await expect(edsd.connect(redeemer).settleRedemption(r.id)).to.be.revertedWithCustomError(edsd, "ERC20InvalidReceiver");
              return;
            }
            await expect(edsd.connect(redeemer).settleRedemption(r.id))
              .to.emit(edsd, "RedemptionSettled").withArgs(r.id, r.holder, r.amount - r.fee, r.fee);
            r.state = "SETTLED";
            pending -= r.amount;
            escrow -= r.amount;
            supply -= r.amount - r.fee;
            redeemed += r.amount - r.fee;
            fees += r.fee;
            if (r.fee > 0n) bal.set(recipient, bal.get(recipient) + r.fee);
            counts.settle++;
            if (r.fee > 0n) counts.settleWithFee++;
            return;
          }
          if (pendingReds.length) {
            const r = pick(pendingReds);
            await edsd.connect(redeemer).rejectRedemption(r.id, "rejected");
            r.state = "REJECTED";
            pending -= r.amount;
            escrow -= r.amount;
            bal.set(r.holder, bal.get(r.holder) + r.amount);
            counts.reject++;
            if (r.fee > 0n) counts.rejectWithFee++;
          }
        }

        async function check(stepNo) {
          const where = `seed ${seed}, step ${stepNo}`;
          for (const s of everyone) {
            const b = await edsd.balanceOf(s.address);
            const l = await edsd.lockedOf(s.address);
            expect(b >= l, `balanceOf >= lockedOf (${where})`).to.equal(true);
            expect(b, `balance of ${s.address} (${where})`).to.equal(bal.get(s.address));
            expect(l, `locked of ${s.address} (${where})`).to.equal(locked.get(s.address));
          }
          expect(await edsd.totalSupply(), `totalSupply (${where})`).to.equal(supply);
          expect(await edsd.pendingRedemptions(), `pendingRedemptions (${where})`).to.equal(pending);
          const selfBal = await edsd.balanceOf(self);
          expect(selfBal, `escrow (${where})`).to.equal(escrow);
          expect(selfBal >= pending, `balanceOf(EDSD) >= pendingRedemptions (${where})`).to.equal(true);
          expect(await edsd.totalRedeemed(), `totalRedeemed (${where})`).to.equal(redeemed);
          expect(await edsd.totalRedemptionFees(), `totalRedemptionFees (${where})`).to.equal(fees);
          // R-2: totalRedeemed + totalRedemptionFees = Σ amount of SETTLED; supply fell by Σ (amount − fee)
          const settled = reds.filter((r) => r.state === "SETTLED");
          expect(redeemed + fees, `R-2 (${where})`).to.equal(settled.reduce((a, r) => a + r.amount, 0n));
          expect(await edsd.totalLocked(), where).to.equal(locked0 + locks.filter((l) => l.state === "LOCKED").reduce((a, l) => a + l.amount, 0n));
        }

        for (let i = 0; i < 250; i++) {
          await step();
          await check(i);
        }
        // R-1 on every redemption, as fixed at request: whole cents, at most the amount, and at
        // most amount × MAX_REDEMPTION_FEE_BPS / 10000 rounded half up to the cent (so at most
        // half a cent above the exact 1%: 1% of 0.50 is 0.01)
        for (const r of reds) {
          const onChain = await edsd.getRedemption(r.id);
          expect(onChain.fee).to.equal(r.fee);
          expect(onChain.fee <= onChain.amount, `fee <= amount, redemption ${r.id}`).to.equal(true);
          expect(onChain.fee <= centFee(onChain.amount, 100), `R-1 bound, redemption ${r.id}`).to.equal(true);
          expect(onChain.fee % CENT).to.equal(0n);
          expect(onChain.state).to.equal(RedemptionState[r.state]);
        }
        for (const [name, n] of Object.entries(counts)) {
          expect(n, `operation '${name}' was never executed (seed ${seed})`).to.be.greaterThan(0);
        }
      });
    }
  });
});
