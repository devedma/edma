// Round 2 of the internal adversarial review — attacks on the round-1 fixes that did NOT work.
// Kept as evidence: every test here asserts that the defence HOLDS.
//
// Moved from review-poc/round2/06 after the round-2 fixes. Unchanged except for the require
// paths and, in the BurnReserve test, the size of the buyback (1,000 EDSD is below the minimum
// buyback the L-3 fix introduced; 4,000 EDSD is used, with the figures that follow from it).
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const pov = require("../pov/_fixture");
const trade = require("../helpers/fixture");
const energy = require("../energy/_fixture");

const id = (s) => ethers.id(s);
const u = (n) => ethers.parseUnits(String(n), 6);
const e = (n) => ethers.parseUnits(String(n), 18);
const ADMIN_ROLE = ethers.ZeroHash;

describe("ROUND 2 — attempted, not broken", function () {
  describe("PermanentAdmin: no path ends without an admin, none skips the delay", function () {
    it("EDSD (PermanentAdmin): renounce, revoke, grant, transfer-to-zero all revert, before and after a cancelled hand-over and after the delay; a delay change does not shorten a hand-over begun before it takes effect", async function () {
      const f = await loadFixture(trade.deployFixture);
      const { edsd, admin, attacker, recipient } = f;
      const attempts = async (label) => {
        await expect(edsd.connect(admin).renounceRole(ADMIN_ROLE, admin.address), label)
          .to.be.revertedWithCustomError(edsd, "DefaultAdminRequired");
        await expect(edsd.connect(admin).revokeRole(ADMIN_ROLE, admin.address), label)
          .to.be.revertedWithCustomError(edsd, "AccessControlEnforcedDefaultAdminRules");
        await expect(edsd.connect(admin).grantRole(ADMIN_ROLE, attacker.address), label)
          .to.be.revertedWithCustomError(edsd, "AccessControlEnforcedDefaultAdminRules");
        await expect(edsd.connect(admin).beginDefaultAdminTransfer(ethers.ZeroAddress), label)
          .to.be.revertedWithCustomError(edsd, "DefaultAdminRequired");
        expect(await edsd.defaultAdmin(), label).to.equal(admin.address);
      };
      await attempts("fresh");
      await edsd.connect(admin).beginDefaultAdminTransfer(recipient.address);
      await edsd.connect(admin).cancelDefaultAdminTransfer();
      await attempts("after a cancelled hand-over");
      await time.increase(trade.ADMIN_DELAY + 1);
      await attempts("after the delay has passed with nothing pending");

      // Delay bypass: schedule the delay down to 0, then begin a hand-over at once.
      await edsd.connect(admin).changeDefaultAdminDelay(0);
      await edsd.connect(admin).beginDefaultAdminTransfer(recipient.address);
      await time.increase(trade.ADMIN_DELAY / 2);
      await expect(edsd.connect(recipient).acceptDefaultAdminTransfer())
        .to.be.revertedWithCustomError(edsd, "AccessControlEnforcedDefaultAdminDelay");
      await time.increase(trade.ADMIN_DELAY / 2 + 1);
      await edsd.connect(recipient).acceptDefaultAdminTransfer();
      expect(await edsd.defaultAdmin()).to.equal(recipient.address);
      expect(await edsd.hasRole(ADMIN_ROLE, admin.address)).to.equal(false);
      // The new admin cannot give it up either.
      await expect(edsd.connect(recipient).renounceRole(ADMIN_ROLE, recipient.address))
        .to.be.revertedWithCustomError(edsd, "DefaultAdminRequired");
    });

    it("EnergyApplication (its own copy of the rule, with a zero delay): renounce and transfer-to-zero revert at once and after waiting", async function () {
      const f = await loadFixture(energy.deployFixture);
      const { app, energyAdmin } = f;
      for (const wait of [0, 10, 6 * 86400]) {
        if (wait) await time.increase(wait);
        await expect(app.connect(energyAdmin).beginDefaultAdminTransfer(ethers.ZeroAddress))
          .to.be.revertedWithCustomError(app, "DefaultAdminRequired");
        await expect(app.connect(energyAdmin).renounceRole(ADMIN_ROLE, energyAdmin.address))
          .to.be.revertedWithCustomError(app, "DefaultAdminRequired");
        await expect(app.connect(energyAdmin).revokeRole(ADMIN_ROLE, energyAdmin.address))
          .to.be.revertedWithCustomError(app, "AccessControlEnforcedDefaultAdminRules");
      }
      expect(await app.defaultAdmin()).to.equal(energyAdmin.address);
    });
  });

  describe("fail counted once per attestation digest", function () {
    it("pre-poisoning a digest (submitting a post-dated attestation early) costs its signer exactly one fail; the same attestation then PASSES, and no replay before or after moves any counter twice", async function () {
      const f = await loadFixture(pov.deployWithApps);
      const { gate, registry, consumer, inspector, carrier } = f;
      const { APP_A, ROLE_INSPECTOR, ROLE_CARRIER, Outcome } = pov;
      const counts = async (who) => {
        const a = await registry.getAttestor(APP_A, who.address);
        return [a.passCount, a.failCount];
      };
      const claim = pov.makeClaim({ subject: id("r2.poison"), factHash: id("r2.fact.poison") });
      const now = await time.latest();
      const atts = [
        await pov.attest(gate, inspector, claim, ROLE_INSPECTOR, { issuedAt: now, expiresAt: now + 3000 }),
        await pov.attest(gate, carrier, claim, ROLE_CARRIER, { issuedAt: now + 600, expiresAt: now + 3000 }),
      ];
      for (let i = 0; i < 3; i++) {
        const res = await gate.connect(consumer).verify.staticCall(claim, atts);
        expect(res.reason).to.equal("E_NOT_YET_VALID");
        await gate.connect(consumer).verify(claim, atts);
      }
      expect(await counts(carrier)).to.deep.equal([0n, 1n]);
      expect(await counts(inspector)).to.deep.equal([0n, 0n]);

      await time.increaseTo(now + 600);
      const res = await gate.connect(consumer).verify.staticCall(claim, atts);
      expect(res.outcome).to.equal(Outcome.PASS);
      await gate.connect(consumer).verify(claim, atts);
      expect(await counts(carrier)).to.deep.equal([1n, 1n]);
      expect(await counts(inspector)).to.deep.equal([1n, 0n]);

      // Replays after expiry: the first attestation in the array fails, once.
      await time.increaseTo(now + 3001);
      for (let i = 0; i < 3; i++) await gate.connect(consumer).verify(claim, atts);
      for (let i = 0; i < 3; i++) await gate.connect(consumer).verify(claim, [atts[1], atts[0]]);
      expect(await counts(inspector)).to.deep.equal([1n, 1n]);
      // The carrier's attestation failed early (not yet valid) and fails again now (expired):
      // one digest, one fail.
      expect(await counts(carrier)).to.deep.equal([1n, 1n]);
    });
  });

  describe("consumer-bound attestations x setConsumer", function () {
    it("an attestation follows ONE consumer address: a second consumer cannot use it, removing the consumer blocks it, re-adding the same address revives it (nothing else is bound) — all of it the application owner's own power, no third party gains anything", async function () {
      const f = await loadFixture(pov.deployWithApps);
      const { gate, registry, ownerA, consumer, stranger, inspector, carrier } = f;
      const { APP_A, ROLE_INSPECTOR, ROLE_CARRIER, Outcome } = pov;
      const claim = pov.makeClaim({ subject: id("r2.consumer"), factHash: id("r2.fact.consumer") });
      const atts = [
        await pov.attest(gate, inspector, claim, ROLE_INSPECTOR),
        await pov.attest(gate, carrier, claim, ROLE_CARRIER),
      ];
      // A second consumer of the same application cannot take it.
      await registry.connect(ownerA).setConsumer(APP_A, stranger.address, true);
      expect((await gate.connect(stranger).verify.staticCall(claim, atts)).reason).to.equal("E_SIG_INVALID");
      // Only the owner names consumers.
      await expect(registry.connect(stranger).setConsumer(APP_A, stranger.address, true))
        .to.be.revertedWithCustomError(registry, "NotApplicationOwner");
      // Removed: the intended consumer is locked out (the owner's decision) …
      await registry.connect(ownerA).setConsumer(APP_A, consumer.address, false);
      await expect(gate.connect(consumer).verify(claim, atts)).to.be.revertedWithCustomError(gate, "NotConsumer");
      // … re-added: the old signatures count again, within their own validity.
      await registry.connect(ownerA).setConsumer(APP_A, consumer.address, true);
      expect((await gate.connect(consumer).verify.staticCall(claim, atts)).outcome).to.equal(Outcome.PASS);
      // A pending owner has no power before it accepts.
      await registry.connect(ownerA).transferApplication(APP_A, stranger.address);
      await expect(registry.connect(stranger).setConsumer(APP_A, stranger.address, false))
        .to.be.revertedWithCustomError(registry, "NotApplicationOwner");
    });
  });

  describe("FeeRecipientIsHolder x settle", function () {
    it("no admin-free path makes a funded order unsettleable: only the settlement admin can point a fee recipient at a supplier; cancelling still works and pointing it elsewhere restores settle", async function () {
      const f = await loadFixture(trade.deployFixture);
      const { settlement, edsd, admin, operator, supplier, treasury, stranger, attacker } = f;
      const order = id("r2.order.fee");
      await trade.createAndFund(f, order);
      for (const who of [operator, stranger, attacker, supplier]) {
        await expect(settlement.connect(who).setTreasury(supplier.address))
          .to.be.revertedWithCustomError(settlement, "AccessControlUnauthorizedAccount");
        await expect(settlement.connect(who).setBurnReserve(supplier.address))
          .to.be.revertedWithCustomError(settlement, "AccessControlUnauthorizedAccount");
      }
      await settlement.connect(admin).setTreasury(supplier.address);
      const ev = await trade.evidenceFor(f, order, trade.ON_BOARD);
      await expect(trade.settleWith(f, order, trade.ON_BOARD, ev))
        .to.be.revertedWithCustomError(edsd, "FeeRecipientIsHolder").withArgs(supplier.address);
      await settlement.connect(operator).cancelMilestone(order, trade.CUSTOMS, id("refund"));
      await settlement.connect(admin).setTreasury(treasury.address);
      const res = await trade.settleResult(f, order, trade.ON_BOARD, ev);
      expect(res.settled).to.equal(true);
    });
  });

  describe("energy: the duplicate short-circuit", function () {
    it("a NON-identical claim on a minted window (other kWh, no attestations) gets the verdict without reaching the gate and mints nothing; with any other hint it reverts; while paused it reverts", async function () {
      const f = await loadFixture(energy.deployFixture);
      const { app, gate, ledger, energyAdmin, attacker, producer } = f;
      const { w } = await energy.mintWindow(f, energy.DEVICE_1, 1000);
      const entryId = await ledger.entryOfWindow(w.deviceId, w.windowStart, w.windowEnd);
      const records = await gate.recordCount();
      const balance = await ledger.balanceOf(producer.address);
      const submit = (kWh, hint) =>
        app.connect(attacker).submitMeterWindow(w.deviceId, w.windowStart, w.windowEnd, kWh, hint, id("x"), []);

      await expect(submit(2000, entryId))
        .to.emit(app, "MeterWindowRejected")
        .withArgs(w.deviceId, w.windowStart, w.windowEnd, 2000, energy.Outcome.FAIL_DUPLICATE, "E_WINDOW_ALREADY_MINTED");
      await expect(submit(2000, entryId)).to.not.emit(gate, "ClaimFailed");
      await expect(submit(2000, 0)).to.be.revertedWithCustomError(app, "InvalidWindowHint");
      expect(await gate.recordCount()).to.equal(records);
      expect(await ledger.balanceOf(producer.address)).to.equal(balance);

      await app.connect(energyAdmin).grantRole(await app.PAUSER_ROLE(), attacker.address);
      await app.connect(attacker).pause();
      await expect(submit(2000, entryId)).to.be.revertedWithCustomError(app, "EnforcedPause");
    });
  });

  describe("BurnReserve: the close that reaches BURN_CAP", function () {
    it("covers EDSD only in proportion to the EDM it really burns, and takes the rest back from whoever closes — a caller with nothing cannot close somebody else's buyback", async function () {
      const [admin, operator, other, minter, holder, bridge, stranger] = await ethers.getSigners();
      const edsd = await (await ethers.getContractFactory("EDSD")).deploy(admin.address, 0);
      await edsd.connect(admin).grantRole(await edsd.CONTROLLER_ROLE(), minter.address);
      const edm = await (await ethers.getContractFactory("MockBridgedEDM")).deploy(bridge.address);
      const reserve = await (await ethers.getContractFactory("BurnReserve")).deploy(
        await edsd.getAddress(), await edm.getAddress(), admin.address, 0, u(100_000), 7 * 86400, u(250_000), 30 * 86400
      );
      const reserveAddr = await reserve.getAddress();
      for (const op of [operator, other]) {
        await reserve.connect(admin).grantRole(await reserve.OPERATOR_ROLE(), op.address);
        await edm.connect(op).approve(reserveAddr, ethers.MaxUint256);
        await edsd.connect(op).approve(reserveAddr, ethers.MaxUint256);
      }
      await reserve.connect(admin).setMinEdmPerEdsd(e(4));
      // USDvf is closed (D-30): the receivers here are admitted (the operators are their own desks).
      await edsd.connect(admin).admitParticipants([reserveAddr, holder.address, operator.address, other.address]);
      await edsd.connect(minter).mintLocked(holder.address, id("lock"), u(1_000_000), id("wire"));
      await edsd.connect(minter).release(id("lock"), [], []);
      await edsd.connect(holder).transfer(reserveAddr, u(1_000_000));

      // Bring the reserve to 1,000 EDM below the cap with stray EDM anyone may burn.
      const cap = await reserve.BURN_CAP();
      await edm.connect(bridge).mint(reserveAddr, cap - e(1000));
      await reserve.connect(stranger).burnStray();
      expect(await reserve.remainingBurnCapacity()).to.equal(e(1000));

      await reserve.connect(operator).openBuyback(u(4000), operator.address, id("ref"));
      await edm.connect(bridge).mint(operator.address, e(16000));
      // Another operator, holding neither EDM nor EDSD, cannot close it for the opener.
      await expect(reserve.connect(other).closeBuyback(1, e(16000), id("fills"))).to.be.reverted;
      // Below the price bound: refused even though only 1,000 EDM would be burned.
      await expect(reserve.connect(operator).closeBuyback(1, e(15999), id("fills")))
        .to.be.revertedWithCustomError(reserve, "PriceAboveBound");

      const before = await edsd.balanceOf(reserveAddr);
      await reserve.connect(operator).closeBuyback(1, e(16000), id("fills"));
      const b = await reserve.getBuyback(1);
      expect(b.edmBurned).to.equal(e(1000));
      expect(b.edsdCovered).to.equal(u(250)); // 1,000 of 16,000 EDM burned → 250 of 4,000 EDSD covered
      expect(await edsd.balanceOf(reserveAddr)).to.equal(before + u(3750));
      expect(await edm.balanceOf(operator.address)).to.equal(e(15000));
      expect(await reserve.edsdOutstanding()).to.equal(0n);
      expect(await reserve.totalEdmBurned()).to.equal(cap);
      await expect(reserve.connect(operator).openBuyback(u(1), operator.address, id("ref")))
        .to.be.revertedWithCustomError(reserve, "BurnCapReached");
    });
  });
});
