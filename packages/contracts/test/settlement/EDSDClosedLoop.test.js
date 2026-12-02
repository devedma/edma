// USDvf closed loop at launch (decision D-30, owner's decision of 2 Dec 2026).
//
// EDSD is deployed CLOSED: until the default admin calls the one-way `openTransfers`, USDvf can be
// RECEIVED only by participants (an allow-list kept by the default admin). The rule sits in
// `_update`, so it covers every path; burns, the redemption escrow and the return of a rejected
// redemption are exempt; the sender is never checked, so nobody can be trapped: any holder can
// always redeem. The OP Stack predeploys (the L2StandardBridge among them) can never be admitted.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");

const U = (n) => ethers.parseUnits(String(n), 6);
const E18 = (n) => ethers.parseUnits(String(n), 18);
const id = (s) => ethers.id(s);
const ZERO_ADDR = ethers.ZeroAddress;
const ADMIN_DELAY = 2 * 24 * 3600;
const PREDEPLOY = (suffix) => ethers.getAddress("0x4200000000000000000000000000000000000" + suffix);
const L2_STANDARD_BRIDGE = PREDEPLOY("010");
const RedemptionState = { NONE: 0n, PENDING: 1n, SETTLED: 2n, REJECTED: 3n };

describe("EDSD closed loop (D-30)", function () {
  async function deploy() {
    const [admin, controller, redeemer, supplier, participant, treasury, burnReserve, outsider, pauser, spender, other] =
      await ethers.getSigners();
    const edsd = await (await ethers.getContractFactory("EDSD")).deploy(admin.address, ADMIN_DELAY);
    await edsd.connect(admin).grantRole(await edsd.CONTROLLER_ROLE(), controller.address);
    await edsd.connect(admin).grantRole(await edsd.REDEEMER_ROLE(), redeemer.address);
    await edsd.connect(admin).grantRole(await edsd.PAUSER_ROLE(), pauser.address);
    await edsd.connect(admin).admitParticipants([supplier.address, participant.address, treasury.address, burnReserve.address]);
    let seq = 0;
    const f = { edsd, admin, controller, redeemer, supplier, participant, treasury, burnReserve, outsider, pauser, spender, other };
    f.lock = async (holder, amount) => {
      const lockId = id(`lock:${++seq}`);
      await edsd.connect(controller).mintLocked(holder.address ?? holder, lockId, amount, id("pay"));
      return lockId;
    };
    f.free = async (holder, amount) => {
      const lockId = await f.lock(holder, amount);
      await edsd.connect(controller).release(lockId, [], []);
    };
    return f;
  }

  /// supplier: 1,000 free and one LOCKED lock of 2,000
  async function withBalance() {
    const f = await deploy();
    await f.free(f.supplier, U(1000));
    f.lockId = await f.lock(f.supplier, U(2000));
    return f;
  }

  describe("deployment, views and administration", function () {
    it("starts closed with an empty list", async function () {
      const [admin, a] = await ethers.getSigners();
      const edsd = await (await ethers.getContractFactory("EDSD")).deploy(admin.address, 0);
      expect(await edsd.transfersOpen()).to.equal(false);
      expect(await edsd.isParticipant(a.address)).to.equal(false);
      expect(await edsd.isParticipant(admin.address)).to.equal(false);
    });

    it("only the default admin admits, removes and opens; no other role can", async function () {
      const { edsd, controller, redeemer, pauser, outsider, participant } = await loadFixture(deploy);
      for (const who of [controller, redeemer, pauser, outsider]) {
        await expect(edsd.connect(who).admitParticipant(outsider.address)).to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount");
        await expect(edsd.connect(who).admitParticipants([outsider.address])).to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount");
        await expect(edsd.connect(who).removeParticipant(participant.address)).to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount");
        await expect(edsd.connect(who).removeParticipants([participant.address])).to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount");
        await expect(edsd.connect(who).openTransfers()).to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount");
      }
      expect(await edsd.isParticipant(outsider.address)).to.equal(false);
      expect(await edsd.isParticipant(participant.address)).to.equal(true);
      expect(await edsd.transfersOpen()).to.equal(false);
    });

    it("admit and remove emit ParticipantSet only on a change (idempotent)", async function () {
      const { edsd, admin, outsider } = await loadFixture(deploy);
      await expect(edsd.connect(admin).admitParticipant(outsider.address))
        .to.emit(edsd, "ParticipantSet").withArgs(outsider.address, true);
      expect(await edsd.isParticipant(outsider.address)).to.equal(true);
      await expect(edsd.connect(admin).admitParticipant(outsider.address)).to.not.emit(edsd, "ParticipantSet");
      await expect(edsd.connect(admin).removeParticipant(outsider.address))
        .to.emit(edsd, "ParticipantSet").withArgs(outsider.address, false);
      expect(await edsd.isParticipant(outsider.address)).to.equal(false);
      await expect(edsd.connect(admin).removeParticipant(outsider.address)).to.not.emit(edsd, "ParticipantSet");
    });

    it("batches admit and remove; one refused entry reverts the whole batch", async function () {
      const { edsd, admin, outsider, other, spender } = await loadFixture(deploy);
      await expect(edsd.connect(admin).admitParticipants([outsider.address, other.address]))
        .to.emit(edsd, "ParticipantSet").withArgs(outsider.address, true)
        .and.to.emit(edsd, "ParticipantSet").withArgs(other.address, true);
      await expect(edsd.connect(admin).admitParticipants([spender.address, L2_STANDARD_BRIDGE]))
        .to.be.revertedWithCustomError(edsd, "ParticipantNotAllowed").withArgs(L2_STANDARD_BRIDGE);
      expect(await edsd.isParticipant(spender.address)).to.equal(false);
      await edsd.connect(admin).removeParticipants([outsider.address, other.address, spender.address]);
      expect(await edsd.isParticipant(outsider.address)).to.equal(false);
      expect(await edsd.isParticipant(other.address)).to.equal(false);
      await edsd.connect(admin).admitParticipants([]); // empty batch: nothing
      await edsd.connect(admin).removeParticipants([]);
    });

    it("refuses zero, the token contract and every OP Stack predeploy (the L2StandardBridge among them)", async function () {
      const { edsd, admin } = await loadFixture(deploy);
      const self = await edsd.getAddress();
      for (const a of [ZERO_ADDR, self, PREDEPLOY("000"), L2_STANDARD_BRIDGE, PREDEPLOY("007"), PREDEPLOY("016"), PREDEPLOY("7ff")]) {
        await expect(edsd.connect(admin).admitParticipant(a)).to.be.revertedWithCustomError(edsd, "ParticipantNotAllowed").withArgs(a);
      }
      // just outside the predeploy range: an ordinary address
      await edsd.connect(admin).admitParticipant(PREDEPLOY("800"));
      expect(await edsd.isParticipant(PREDEPLOY("800"))).to.equal(true);
      // removal of a never-admitted address is a no-op, not an error
      await expect(edsd.connect(admin).removeParticipant(L2_STANDARD_BRIDGE)).to.not.emit(edsd, "ParticipantSet");
    });
  });

  describe("who can receive while closed", function () {
    it("transfer: to a participant passes, to an outsider reverts RecipientNotParticipant", async function () {
      const { edsd, supplier, participant, outsider } = await loadFixture(withBalance);
      await expect(edsd.connect(supplier).transfer(outsider.address, U(1)))
        .to.be.revertedWithCustomError(edsd, "RecipientNotParticipant").withArgs(outsider.address);
      await expect(edsd.connect(supplier).transfer(participant.address, U(1))).to.changeTokenBalances(edsd, [supplier, participant], [-U(1), U(1)]);
      expect(await edsd.balanceOf(outsider.address)).to.equal(0n);
    });

    it("a zero-amount transfer to an outsider reverts too (the rule does not look at the amount)", async function () {
      const { edsd, supplier, outsider } = await loadFixture(withBalance);
      await expect(edsd.connect(supplier).transfer(outsider.address, 0n))
        .to.be.revertedWithCustomError(edsd, "RecipientNotParticipant");
    });

    it("transferFrom: only the recipient matters, not the spender; an allowance does not open the door", async function () {
      const { edsd, supplier, participant, outsider, spender } = await loadFixture(withBalance);
      // approving anyone is allowed (approvals move nothing)
      await edsd.connect(supplier).approve(spender.address, U(10));
      await edsd.connect(supplier).approve(outsider.address, U(10));
      await expect(edsd.connect(spender).transferFrom(supplier.address, outsider.address, U(1)))
        .to.be.revertedWithCustomError(edsd, "RecipientNotParticipant").withArgs(outsider.address);
      await expect(edsd.connect(outsider).transferFrom(supplier.address, outsider.address, U(1)))
        .to.be.revertedWithCustomError(edsd, "RecipientNotParticipant").withArgs(outsider.address);
      // a non-participant spender may move tokens between participants
      await expect(edsd.connect(spender).transferFrom(supplier.address, participant.address, U(1)))
        .to.changeTokenBalances(edsd, [supplier, participant], [-U(1), U(1)]);
      expect(await edsd.allowance(supplier.address, outsider.address)).to.equal(U(10));
    });

    it("self-transfer: a participant may, a removed holder may not (harmless: nothing would move)", async function () {
      const { edsd, admin, supplier } = await loadFixture(withBalance);
      await edsd.connect(supplier).transfer(supplier.address, U(1));
      await edsd.connect(admin).removeParticipant(supplier.address);
      await expect(edsd.connect(supplier).transfer(supplier.address, U(1)))
        .to.be.revertedWithCustomError(edsd, "RecipientNotParticipant");
    });

    it("the lock rule still comes first for the locked part, whatever the recipient", async function () {
      const { edsd, supplier, participant } = await loadFixture(withBalance);
      await expect(edsd.connect(supplier).transfer(participant.address, U(1001)))
        .to.be.revertedWithCustomError(edsd, "InsufficientFreeBalance");
    });

    it("the token contract stays InvalidRecipient (E-10), not RecipientNotParticipant", async function () {
      const { edsd, supplier } = await loadFixture(withBalance);
      await expect(edsd.connect(supplier).transfer(await edsd.getAddress(), U(1)))
        .to.be.revertedWithCustomError(edsd, "InvalidRecipient");
    });

    it("mintLocked: a holder that is not a participant is refused; admitted first, it can be funded", async function () {
      const { edsd, admin, controller, outsider } = await loadFixture(deploy);
      await expect(edsd.connect(controller).mintLocked(outsider.address, id("L"), U(5), id("pay")))
        .to.be.revertedWithCustomError(edsd, "RecipientNotParticipant").withArgs(outsider.address);
      await edsd.connect(admin).admitParticipant(outsider.address);
      await edsd.connect(controller).mintLocked(outsider.address, id("L"), U(5), id("pay"));
      expect(await edsd.lockedOf(outsider.address)).to.equal(U(5));
    });

    it("release: a fee recipient that is not a participant reverts and leaves the lock LOCKED", async function () {
      const { edsd, controller, supplier, treasury, outsider, lockId } = await loadFixture(withBalance);
      await expect(edsd.connect(controller).release(lockId, [treasury.address, outsider.address], [U(1), U(1)]))
        .to.be.revertedWithCustomError(edsd, "RecipientNotParticipant").withArgs(outsider.address);
      expect((await edsd.getLock(controller.address, lockId)).state).to.equal(1n);
      expect(await edsd.lockedOf(supplier.address)).to.equal(U(2000));
    });

    it("release: a ZERO fee to an outsider moves nothing and is skipped, as before (no USDvf reaches it)", async function () {
      const { edsd, controller, treasury, outsider, lockId } = await loadFixture(withBalance);
      await edsd.connect(controller).release(lockId, [treasury.address, outsider.address], [U(10), 0n]);
      expect(await edsd.balanceOf(outsider.address)).to.equal(0n);
      expect(await edsd.balanceOf(treasury.address)).to.equal(U(10));
    });

    it("a removed participant can no longer receive, from anyone, by any path", async function () {
      const { edsd, admin, controller, supplier, participant, spender } = await loadFixture(withBalance);
      await edsd.connect(admin).removeParticipant(participant.address);
      await expect(edsd.connect(supplier).transfer(participant.address, U(1))).to.be.revertedWithCustomError(edsd, "RecipientNotParticipant");
      await edsd.connect(supplier).approve(spender.address, U(1));
      await expect(edsd.connect(spender).transferFrom(supplier.address, participant.address, U(1))).to.be.revertedWithCustomError(edsd, "RecipientNotParticipant");
      await expect(edsd.connect(controller).mintLocked(participant.address, id("x"), U(1), id("pay"))).to.be.revertedWithCustomError(edsd, "RecipientNotParticipant");
    });
  });

  describe("nobody is trapped: a removed holder keeps every way out", function () {
    it("removed with free and locked balance: its lock still releases (fees go out), it can pay a participant and redeem", async function () {
      const { edsd, admin, controller, redeemer, supplier, participant, treasury, burnReserve, lockId } = await loadFixture(withBalance);
      await edsd.connect(admin).removeParticipant(supplier.address);
      expect(await edsd.balanceOf(supplier.address)).to.equal(U(3000));
      expect(await edsd.lockedOf(supplier.address)).to.equal(U(2000));

      // the lock releases: the net stays in its wallet, the fees reach the (admitted) recipients
      await edsd.connect(controller).release(lockId, [treasury.address, burnReserve.address], [U(5), U(5)]);
      expect(await edsd.freeBalanceOf(supplier.address)).to.equal(U(2990));

      // it can still pay a participant
      await edsd.connect(supplier).transfer(participant.address, U(90));
      // and redeem everything else
      await edsd.connect(supplier).requestRedemption(U(2900), id("iban"));
      const rid = await edsd.redemptionCount();
      expect(await edsd.balanceOf(supplier.address)).to.equal(0n);
      await edsd.connect(redeemer).settleRedemption(rid);
      expect((await edsd.getRedemption(rid)).state).to.equal(RedemptionState.SETTLED);
      expect(await edsd.totalSupply()).to.equal(U(100));
    });

    it("a rejected redemption returns to the removed holder (the return is not subject to the list), even while paused", async function () {
      const { edsd, admin, redeemer, supplier, pauser } = await loadFixture(withBalance);
      await edsd.connect(supplier).requestRedemption(U(400), id("iban"));
      const rid = await edsd.redemptionCount();
      await edsd.connect(admin).removeParticipant(supplier.address);
      await edsd.connect(pauser).pause();
      await expect(edsd.connect(redeemer).rejectRedemption(rid, "payout bounced"))
        .to.emit(edsd, "RedemptionRejected").withArgs(rid, supplier.address, U(400), "payout bounced");
      expect(await edsd.freeBalanceOf(supplier.address)).to.equal(U(1000));
      await edsd.connect(admin).unpause();
      // ... and it can ask again
      await edsd.connect(supplier).requestRedemption(U(1000), id("iban2"));
      expect(await edsd.balanceOf(supplier.address)).to.equal(U(2000));
    });

    it("a lock of a removed holder can still be reclaimed (burn), also while paused", async function () {
      const { edsd, admin, controller, supplier, pauser, lockId } = await loadFixture(withBalance);
      await edsd.connect(admin).removeParticipant(supplier.address);
      await edsd.connect(pauser).pause();
      await edsd.connect(controller).reclaim(lockId, id("refund"));
      expect(await edsd.lockedOf(supplier.address)).to.equal(0n);
      expect(await edsd.balanceOf(supplier.address)).to.equal(U(1000));
    });

    it("pause: redemption requests stop as they always did (EnforcedPause), and resume after unpause, for any holder", async function () {
      const { edsd, admin, supplier, pauser } = await loadFixture(withBalance);
      await edsd.connect(admin).removeParticipant(supplier.address);
      await edsd.connect(pauser).pause();
      await expect(edsd.connect(supplier).requestRedemption(U(1), id("iban"))).to.be.revertedWithCustomError(edsd, "EnforcedPause");
      await edsd.connect(admin).unpause();
      await edsd.connect(supplier).requestRedemption(U(1), id("iban"));
    });

    it("the holder verifier hook (D-22) gates redemption the same way in closed mode", async function () {
      const { edsd, admin, supplier } = await loadFixture(withBalance);
      const verifier = await (await ethers.getContractFactory("MockHolderVerifier")).deploy();
      await edsd.connect(admin).setHolderVerifier(await verifier.getAddress());
      await expect(edsd.connect(supplier).requestRedemption(U(1), id("iban"))).to.be.revertedWithCustomError(edsd, "HolderNotVerified");
      await verifier.setVerified(supplier.address, true);
      await edsd.connect(supplier).requestRedemption(U(1), id("iban"));
    });
  });

  describe("opening transfers (one-way)", function () {
    it("openTransfers: event, view, and anyone can receive afterwards (a predeploy too, as before D-30)", async function () {
      const { edsd, admin, supplier, outsider } = await loadFixture(withBalance);
      await expect(edsd.connect(admin).openTransfers()).to.emit(edsd, "TransfersOpened").withArgs(admin.address);
      expect(await edsd.transfersOpen()).to.equal(true);
      await edsd.connect(supplier).transfer(outsider.address, U(1));
      await edsd.connect(supplier).transfer(L2_STANDARD_BRIDGE, U(1));
      expect(await edsd.balanceOf(L2_STANDARD_BRIDGE)).to.equal(U(1));
      expect(await edsd.isParticipant(outsider.address)).to.equal(false);
    });

    it("cannot be undone or repeated: the second call reverts TransfersAlreadyOpen", async function () {
      const { edsd, admin } = await loadFixture(deploy);
      await edsd.connect(admin).openTransfers();
      await expect(edsd.connect(admin).openTransfers()).to.be.revertedWithCustomError(edsd, "TransfersAlreadyOpen");
      expect(await edsd.transfersOpen()).to.equal(true);
    });

    it("after opening the list is not read: removing a participant does not stop it receiving", async function () {
      const { edsd, admin, controller, supplier, participant } = await loadFixture(withBalance);
      await edsd.connect(admin).openTransfers();
      await edsd.connect(admin).removeParticipant(participant.address);
      await edsd.connect(supplier).transfer(participant.address, U(1));
      await edsd.connect(controller).mintLocked(participant.address, id("after"), U(1), id("pay"));
      // the list can still be edited (harmless), but the predeploy rule is kept
      await expect(edsd.connect(admin).admitParticipant(L2_STANDARD_BRIDGE)).to.be.revertedWithCustomError(edsd, "ParticipantNotAllowed");
    });

    it("can be called while paused (it moves nothing); the pause still stops the transfers", async function () {
      const { edsd, admin, supplier, pauser, outsider } = await loadFixture(withBalance);
      await edsd.connect(pauser).pause();
      await edsd.connect(admin).openTransfers();
      await expect(edsd.connect(supplier).transfer(outsider.address, U(1))).to.be.revertedWithCustomError(edsd, "EnforcedPause");
      await edsd.connect(admin).unpause();
      await edsd.connect(supplier).transfer(outsider.address, U(1));
    });

    it("the pause check comes before the list: a paused, closed token reports EnforcedPause", async function () {
      const { edsd, supplier, pauser, outsider } = await loadFixture(withBalance);
      await edsd.connect(pauser).pause();
      await expect(edsd.connect(supplier).transfer(outsider.address, U(1))).to.be.revertedWithCustomError(edsd, "EnforcedPause");
    });
  });

  describe("bridge: nothing leaves to Ethereum while closed", function () {
    it("a StandardBridge pull (transferFrom into the bridge) reverts: the bridge is no participant and the predeploy can never be one", async function () {
      const { edsd, admin, supplier } = await loadFixture(withBalance);
      const l1Messenger = await (await ethers.getContractFactory("MockCrossDomainMessenger")).deploy();
      const l2Messenger = await (await ethers.getContractFactory("MockCrossDomainMessenger")).deploy();
      await l1Messenger.setOther(await l2Messenger.getAddress());
      await l2Messenger.setOther(await l1Messenger.getAddress());
      const l1Bridge = await (await ethers.getContractFactory("MockStandardBridge")).deploy(await l1Messenger.getAddress());
      const l2Bridge = await (await ethers.getContractFactory("MockStandardBridge")).deploy(await l2Messenger.getAddress());
      await l1Bridge.setOtherBridge(await l2Bridge.getAddress());
      await l2Bridge.setOtherBridge(await l1Bridge.getAddress());
      const l1Edsd = await (await ethers.getContractFactory("L1EDSD")).deploy(
        await l1Bridge.getAddress(), await edsd.getAddress(), "USD Verified (bridged)", "USDvf", admin.address, ADMIN_DELAY
      );
      const l2BridgeAddr = await l2Bridge.getAddress();
      await edsd.connect(supplier).approve(l2BridgeAddr, U(10));
      await expect(
        l2Bridge.connect(supplier).bridgeERC20To(await edsd.getAddress(), await l1Edsd.getAddress(), supplier.address, U(10), 200_000, "0x")
      ).to.be.revertedWithCustomError(edsd, "RecipientNotParticipant").withArgs(l2BridgeAddr);
      expect(await l2Bridge.deposits(await edsd.getAddress(), await l1Edsd.getAddress())).to.equal(0n);
      expect(await l1Edsd.totalSupply()).to.equal(0n);
      // the real L2StandardBridge sits at a predeploy address, which the admin cannot admit
      await expect(edsd.connect(admin).admitParticipant(L2_STANDARD_BRIDGE)).to.be.revertedWithCustomError(edsd, "ParticipantNotAllowed");
      // once opened, the same bridging works
      await edsd.connect(admin).openTransfers();
      await l2Bridge.connect(supplier).bridgeERC20To(await edsd.getAddress(), await l1Edsd.getAddress(), supplier.address, U(10), 200_000, "0x");
      expect(await l2Bridge.deposits(await edsd.getAddress(), await l1Edsd.getAddress())).to.equal(U(10));
    });
  });

  describe("BurnReserve in closed mode: the buyback counterparty must be a participant", function () {
    async function withReserve() {
      const f = await deploy();
      const [, , , , , , , , , , , bridgeKey, operator, desk] = await ethers.getSigners();
      const edm = await (await ethers.getContractFactory("MockBridgedEDM")).deploy(bridgeKey.address);
      const reserve = await (await ethers.getContractFactory("BurnReserve")).deploy(
        await f.edsd.getAddress(), await edm.getAddress(), f.admin.address, 0, U(1000), 7 * 86400, U(6400), 30 * 86400
      );
      await reserve.connect(f.admin).grantRole(await reserve.OPERATOR_ROLE(), operator.address);
      await reserve.connect(f.admin).setMinEdmPerEdsd(1n);
      await f.edsd.connect(f.admin).admitParticipant(await reserve.getAddress());
      // fees arrive at release
      const lockId = await f.lock(f.supplier, U(100_000));
      await f.edsd.connect(f.controller).release(lockId, [await reserve.getAddress()], [U(1000)]);
      await edm.connect(bridgeKey).mint(operator.address, E18(1_000_000));
      return { ...f, reserve, edm, operator, desk };
    }

    it("fees reach the reserve only because it is a participant", async function () {
      const f = await deploy();
      const [, , , , , , , , , , , bridgeKey] = await ethers.getSigners();
      const edm = await (await ethers.getContractFactory("MockBridgedEDM")).deploy(bridgeKey.address);
      const reserve = await (await ethers.getContractFactory("BurnReserve")).deploy(
        await f.edsd.getAddress(), await edm.getAddress(), f.admin.address, 0, U(1000), 7 * 86400, U(6400), 30 * 86400
      );
      const lockId = await f.lock(f.supplier, U(1000));
      await expect(f.edsd.connect(f.controller).release(lockId, [await reserve.getAddress()], [U(5)]))
        .to.be.revertedWithCustomError(f.edsd, "RecipientNotParticipant").withArgs(await reserve.getAddress());
    });

    it("openBuyback to an outsider reverts with the token's RecipientNotParticipant; nothing leaves", async function () {
      const { edsd, reserve, operator, desk } = await loadFixture(withReserve);
      await expect(reserve.connect(operator).openBuyback(U(500), desk.address, id("bb")))
        .to.be.revertedWithCustomError(edsd, "RecipientNotParticipant").withArgs(desk.address);
      expect(await reserve.edsdOutstanding()).to.equal(0n);
      expect(await edsd.balanceOf(await reserve.getAddress())).to.equal(U(1000));
    });

    it("to an admitted desk it works; cancel and the remainder of a close come back (the reserve is a participant), even after the desk is removed", async function () {
      const { edsd, admin, reserve, operator, desk } = await loadFixture(withReserve);
      await edsd.connect(admin).admitParticipant(desk.address);
      await reserve.connect(operator).openBuyback(U(500), desk.address, id("bb1"));
      expect(await edsd.balanceOf(desk.address)).to.equal(U(500));
      // the desk hands the USDvf to the operator (which must be a participant to receive it) to cancel
      await expect(edsd.connect(desk).transfer(operator.address, U(500))).to.be.revertedWithCustomError(edsd, "RecipientNotParticipant");
      await edsd.connect(admin).admitParticipant(operator.address);
      await edsd.connect(desk).transfer(operator.address, U(500));
      await edsd.connect(admin).removeParticipants([desk.address, operator.address]);
      await edsd.connect(operator).approve(await reserve.getAddress(), U(500));
      await reserve.connect(operator).cancelBuyback(1, id("cancel"));
      expect(await edsd.balanceOf(await reserve.getAddress())).to.equal(U(1000));
      expect(await reserve.edsdOutstanding()).to.equal(0n);
    });

    it("the desk can also redeem what it took (the off-ramp in closed mode) and the buyback is closed with EDM", async function () {
      const { edsd, admin, redeemer, reserve, edm, operator, desk } = await loadFixture(withReserve);
      await edsd.connect(admin).admitParticipant(desk.address);
      await reserve.connect(operator).openBuyback(U(500), desk.address, id("bb1"));
      await edsd.connect(desk).requestRedemption(U(500), id("desk-iban"));
      await edsd.connect(redeemer).settleRedemption(await edsd.redemptionCount());
      await edm.connect(operator).approve(await reserve.getAddress(), E18(1000));
      await reserve.connect(operator).closeBuyback(1, E18(1000), id("fills"));
      expect(await reserve.totalEdsdCovered()).to.equal(U(500));
    });
  });

  describe("TradeSettlement in closed mode", function () {
    const h = require("../helpers/fixture");
    const ORDER = id("order:closed-loop");

    async function funded() {
      const f = await h.deployFixture();
      await h.createAndFund(f, ORDER);
      return f;
    }

    it("the shared fixture admits exactly the receivers it needs (treasury, burn reserve, suppliers, recipient)", async function () {
      const f = await loadFixture(h.deployFixture);
      expect(await f.edsd.transfersOpen()).to.equal(false);
      for (const a of [f.treasury, f.burnReserve, f.supplier, f.supplier2, f.recipient]) {
        expect(await f.edsd.isParticipant(a.address)).to.equal(true);
      }
      for (const a of [f.stranger, f.attacker, f.operator, f.settlement]) {
        expect(await f.edsd.isParticipant(await a.getAddress())).to.equal(false);
      }
    });

    it("fundOrder reverts for a supplier that is not a participant; admitted, the same order funds", async function () {
      const f = await loadFixture(h.deployFixture);
      const outsiderSupplier = (await ethers.getSigners())[19];
      await h.createOrder(f, ORDER, { supplier: outsiderSupplier.address });
      await expect(f.settlement.connect(f.operator).fundOrder(ORDER, id("pay")))
        .to.be.revertedWithCustomError(f.edsd, "RecipientNotParticipant").withArgs(outsiderSupplier.address);
      await f.edsd.connect(f.admin).admitParticipant(outsiderSupplier.address);
      await f.settlement.connect(f.operator).fundOrder(ORDER, id("pay"));
      expect(await f.edsd.lockedOf(outsiderSupplier.address)).to.equal(h.PO_TOTAL);
    });

    it("a treasury that is not a participant blocks settle (atomic, nothing spent); re-admitted, the milestone settles", async function () {
      const f = await loadFixture(funded);
      await f.edsd.connect(f.admin).removeParticipant(f.treasury.address);
      const before = await f.edsd.lockedOf(f.supplier.address);
      await expect(h.settleOk(f, ORDER, h.ON_BOARD))
        .to.be.revertedWithCustomError(f.edsd, "RecipientNotParticipant").withArgs(f.treasury.address);
      expect(await f.edsd.lockedOf(f.supplier.address)).to.equal(before);
      await f.edsd.connect(f.admin).admitParticipant(f.treasury.address);
      await h.settleOk(f, ORDER, h.ON_BOARD);
      expect(await f.edsd.lockedOf(f.supplier.address)).to.be.lessThan(before);
    });

    it("a supplier removed after funding still settles its milestones and can redeem the net", async function () {
      const f = await loadFixture(funded);
      await f.edsd.connect(f.admin).removeParticipant(f.supplier.address);
      await h.settleOk(f, ORDER, h.ON_BOARD);
      const free = await f.edsd.freeBalanceOf(f.supplier.address);
      expect(free).to.be.greaterThan(0n);
      await f.edsd.connect(f.supplier).requestRedemption(free, id("iban"));
      expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(0n);
    });

    it("cancelling a funded order of a removed supplier burns its locks as before", async function () {
      const f = await loadFixture(funded);
      await f.edsd.connect(f.admin).removeParticipant(f.supplier.address);
      await f.settlement.connect(f.operator).cancelOrder(ORDER, id("refund"));
      expect(await f.edsd.lockedOf(f.supplier.address)).to.equal(0n);
      expect(await f.edsd.balanceOf(f.supplier.address)).to.equal(0n);
    });
  });
});
