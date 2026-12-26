const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");

const U = (n) => ethers.parseUnits(String(n), 6); // 6 decimals
const id = (s) => ethers.id(s);
const ZERO32 = ethers.ZeroHash;
const ZERO_ADDR = ethers.ZeroAddress;

const LockState = { NONE: 0n, LOCKED: 1n, RELEASED: 2n, RECLAIMED: 3n };
const RedemptionState = { NONE: 0n, PENDING: 1n, SETTLED: 2n, REJECTED: 3n };
/// Delay of a default-admin transfer in these tests.
const ADMIN_DELAY = 2 * 24 * 3600;

describe("EDSD", function () {
  /// The controller of every fixture below is the second signer. A lock is identified by
  /// (controller, lockId); the events carry the controller as their last argument.
  let CONTROLLER;
  before(async function () {
    CONTROLLER = (await ethers.getSigners())[1].address;
  });
  const lockOf = (edsd, lockId, controller) => edsd.getLock(controller ?? CONTROLLER, lockId);

  async function deploy() {
    const [admin, controller, redeemer, supplier, other, treasury, burnReserve, stranger, pauser, newAdmin] =
      await ethers.getSigners();
    const EDSD = await ethers.getContractFactory("EDSD");
    const edsd = await EDSD.deploy(admin.address, ADMIN_DELAY);
    const CONTROLLER_ROLE = await edsd.CONTROLLER_ROLE();
    const REDEEMER_ROLE = await edsd.REDEEMER_ROLE();
    const PAUSER_ROLE = await edsd.PAUSER_ROLE();
    const DEFAULT_ADMIN_ROLE = await edsd.DEFAULT_ADMIN_ROLE();
    await edsd.connect(admin).grantRole(CONTROLLER_ROLE, controller.address);
    await edsd.connect(admin).grantRole(REDEEMER_ROLE, redeemer.address);
    await edsd.connect(admin).grantRole(PAUSER_ROLE, pauser.address);
    // Deployed closed (D-30): admit the accounts these tests send USDvf to, so that this file keeps
    // testing the lock, release, redemption and pause rules on their own. The closed loop itself
    // (outsiders, removal, opening) is tested in EDSDClosedLoop.test.js.
    await edsd.connect(admin).admitParticipants([
      supplier.address, other.address, treasury.address, burnReserve.address, stranger.address,
    ]);
    return {
      edsd, admin, controller, redeemer, supplier, other, treasury, burnReserve, stranger, pauser, newAdmin,
      CONTROLLER_ROLE, REDEEMER_ROLE, PAUSER_ROLE, DEFAULT_ADMIN_ROLE,
    };
  }

  /// supplier holds one LOCKED lock of 20,000
  async function withLock() {
    const f = await deploy();
    await f.edsd.connect(f.controller).mintLocked(f.supplier.address, id("L1"), U(20000), id("PAY1"));
    return f;
  }

  /// supplier holds 500 free (released lock L0) and 1,000 locked (L1)
  async function mixed() {
    const f = await deploy();
    await f.edsd.connect(f.controller).mintLocked(f.supplier.address, id("L0"), U(500), id("PAY0"));
    await f.edsd.connect(f.controller).release(id("L0"), [], []);
    await f.edsd.connect(f.controller).mintLocked(f.supplier.address, id("L1"), U(1000), id("PAY1"));
    return f;
  }

  // ════════════════════════════════════════════════════════════════════════════
  describe("deployment and metadata", function () {
    it("has name, symbol and 6 decimals, and starts empty", async function () {
      const { edsd } = await loadFixture(deploy);
      expect(await edsd.name()).to.equal("USD Verified");
      expect(await edsd.symbol()).to.equal("USDvf");
      expect(await edsd.decimals()).to.equal(6n);
      expect(await edsd.totalSupply()).to.equal(0n);
      expect(await edsd.totalLocked()).to.equal(0n);
      expect(await edsd.totalRedeemed()).to.equal(0n);
      expect(await edsd.totalReclaimed()).to.equal(0n);
      expect(await edsd.pendingRedemptions()).to.equal(0n);
      expect(await edsd.redemptionCount()).to.equal(0n);
      expect(await edsd.holderVerifier()).to.equal(ZERO_ADDR);
    });

    it("exposes role constants and grants only the admin role to the constructor argument", async function () {
      const { edsd, admin, CONTROLLER_ROLE, REDEEMER_ROLE, PAUSER_ROLE, DEFAULT_ADMIN_ROLE } =
        await loadFixture(deploy);
      expect(CONTROLLER_ROLE).to.equal(id("CONTROLLER_ROLE"));
      expect(REDEEMER_ROLE).to.equal(id("REDEEMER_ROLE"));
      expect(PAUSER_ROLE).to.equal(id("PAUSER_ROLE"));
      expect(DEFAULT_ADMIN_ROLE).to.equal(ZERO32);
      expect(await edsd.hasRole(DEFAULT_ADMIN_ROLE, admin.address)).to.equal(true);
      expect(await edsd.hasRole(CONTROLLER_ROLE, admin.address)).to.equal(false);
      expect(await edsd.hasRole(REDEEMER_ROLE, admin.address)).to.equal(false);
      expect(await edsd.hasRole(PAUSER_ROLE, admin.address)).to.equal(false);
      expect(await edsd.defaultAdmin()).to.equal(admin.address);
      expect(await edsd.owner()).to.equal(admin.address);
      expect(await edsd.defaultAdminDelay()).to.equal(BigInt(ADMIN_DELAY));
      expect(await edsd.paused()).to.equal(false);
    });

    it("rejects a zero admin; accepts a zero admin delay (devnets)", async function () {
      const [admin] = await ethers.getSigners();
      const EDSD = await ethers.getContractFactory("EDSD");
      await expect(EDSD.deploy(ZERO_ADDR, ADMIN_DELAY))
        .to.be.revertedWithCustomError(EDSD, "AccessControlInvalidDefaultAdmin")
        .withArgs(ZERO_ADDR);
      const instant = await EDSD.deploy(admin.address, 0);
      expect(await instant.defaultAdminDelay()).to.equal(0n);
      expect(await instant.defaultAdmin()).to.equal(admin.address);
    });
  });

  // ════════════════════════════════════════════════════════════════════════════
  describe("access control", function () {
    async function expectUnauthorized(edsd, promise, account, role) {
      await expect(promise)
        .to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount")
        .withArgs(account.address, role);
    }

    it("mintLocked: only CONTROLLER_ROLE", async function () {
      const { edsd, admin, redeemer, stranger, supplier, CONTROLLER_ROLE } = await loadFixture(deploy);
      for (const caller of [admin, redeemer, stranger, supplier]) {
        await expectUnauthorized(
          edsd,
          edsd.connect(caller).mintLocked(supplier.address, id("L1"), U(1), id("PAY")),
          caller, CONTROLLER_ROLE
        );
      }
      expect(await edsd.totalSupply()).to.equal(0n);
    });

    it("release: only CONTROLLER_ROLE", async function () {
      const { edsd, admin, redeemer, stranger, supplier, CONTROLLER_ROLE } = await loadFixture(withLock);
      for (const caller of [admin, redeemer, stranger, supplier]) {
        await expectUnauthorized(edsd, edsd.connect(caller).release(id("L1"), [], []), caller, CONTROLLER_ROLE);
      }
      expect((await lockOf(edsd, id("L1"))).state).to.equal(LockState.LOCKED);
    });

    it("reclaim: only CONTROLLER_ROLE", async function () {
      const { edsd, admin, redeemer, stranger, supplier, CONTROLLER_ROLE } = await loadFixture(withLock);
      for (const caller of [admin, redeemer, stranger, supplier]) {
        await expectUnauthorized(edsd, edsd.connect(caller).reclaim(id("L1"), id("REF")), caller, CONTROLLER_ROLE);
      }
      expect((await lockOf(edsd, id("L1"))).state).to.equal(LockState.LOCKED);
    });

    it("settleRedemption / rejectRedemption: only REDEEMER_ROLE", async function () {
      const { edsd, admin, controller, stranger, supplier, REDEEMER_ROLE } = await loadFixture(mixed);
      await edsd.connect(supplier).requestRedemption(U(100), id("PAYOUT"));
      for (const caller of [admin, controller, stranger, supplier]) {
        await expectUnauthorized(edsd, edsd.connect(caller).settleRedemption(1), caller, REDEEMER_ROLE);
        await expectUnauthorized(edsd, edsd.connect(caller).rejectRedemption(1, "no"), caller, REDEEMER_ROLE);
      }
      expect((await edsd.getRedemption(1)).state).to.equal(RedemptionState.PENDING);
    });

    it("setHolderVerifier: only DEFAULT_ADMIN_ROLE", async function () {
      const { edsd, controller, redeemer, stranger, DEFAULT_ADMIN_ROLE } = await loadFixture(deploy);
      for (const caller of [controller, redeemer, stranger]) {
        await expectUnauthorized(
          edsd, edsd.connect(caller).setHolderVerifier(stranger.address), caller, DEFAULT_ADMIN_ROLE
        );
      }
      expect(await edsd.holderVerifier()).to.equal(ZERO_ADDR);
    });

    it("only the admin can grant roles; a revoked controller loses access", async function () {
      const { edsd, admin, controller, stranger, supplier, CONTROLLER_ROLE, DEFAULT_ADMIN_ROLE } =
        await loadFixture(deploy);
      await expectUnauthorized(
        edsd, edsd.connect(stranger).grantRole(CONTROLLER_ROLE, stranger.address), stranger, DEFAULT_ADMIN_ROLE
      );
      await expectUnauthorized(
        edsd, edsd.connect(controller).grantRole(CONTROLLER_ROLE, stranger.address), controller, DEFAULT_ADMIN_ROLE
      );
      await edsd.connect(admin).revokeRole(CONTROLLER_ROLE, controller.address);
      await expectUnauthorized(
        edsd,
        edsd.connect(controller).mintLocked(supplier.address, id("L1"), U(1), id("PAY")),
        controller, CONTROLLER_ROLE
      );
    });
  });

  // ════════════════════════════════════════════════════════════════════════════
  describe("mintLocked", function () {
    it("mints real tokens into the holder's wallet as a locked balance", async function () {
      const { edsd, controller, supplier } = await loadFixture(deploy);
      const tx = edsd.connect(controller).mintLocked(supplier.address, id("L1"), U(20000), id("PAY1"));
      await expect(tx).to.emit(edsd, "LockedMint").withArgs(id("L1"), supplier.address, U(20000), id("PAY1"), CONTROLLER);
      await expect(tx).to.emit(edsd, "Transfer").withArgs(ZERO_ADDR, supplier.address, U(20000));

      expect(await edsd.balanceOf(supplier.address)).to.equal(U(20000));
      expect(await edsd.lockedOf(supplier.address)).to.equal(U(20000));
      expect(await edsd.freeBalanceOf(supplier.address)).to.equal(0n);
      expect(await edsd.totalLocked()).to.equal(U(20000));
      expect(await edsd.totalSupply()).to.equal(U(20000));

      const lock = await lockOf(edsd, id("L1"));
      expect(lock.holder).to.equal(supplier.address);
      expect(lock.amount).to.equal(U(20000));
      expect(lock.state).to.equal(LockState.LOCKED);
    });

    it("keeps one lock per milestone and sums them per holder", async function () {
      const { edsd, controller, supplier, other } = await loadFixture(deploy);
      await edsd.connect(controller).mintLocked(supplier.address, id("M1"), U(20000), id("PAY"));
      await edsd.connect(controller).mintLocked(supplier.address, id("M2"), U(30000), id("PAY"));
      await edsd.connect(controller).mintLocked(other.address, id("M3"), U(7), id("PAY"));

      expect(await edsd.balanceOf(supplier.address)).to.equal(U(50000));
      expect(await edsd.lockedOf(supplier.address)).to.equal(U(50000));
      expect(await edsd.lockedOf(other.address)).to.equal(U(7));
      expect(await edsd.totalLocked()).to.equal(U(50007));
      expect(await edsd.totalSupply()).to.equal(U(50007));
      expect((await lockOf(edsd, id("M2"))).amount).to.equal(U(30000));
    });

    it("returns an empty lock for an unknown id", async function () {
      const { edsd } = await loadFixture(deploy);
      const lock = await lockOf(edsd, id("nope"));
      expect(lock.holder).to.equal(ZERO_ADDR);
      expect(lock.amount).to.equal(0n);
      expect(lock.state).to.equal(LockState.NONE);
    });

    it("reverts on zero holder / amount / lockId / paymentRef", async function () {
      const { edsd, controller, supplier } = await loadFixture(deploy);
      const c = edsd.connect(controller);
      await expect(c.mintLocked(ZERO_ADDR, id("L1"), U(1), id("PAY")))
        .to.be.revertedWithCustomError(edsd, "ZeroAddress");
      await expect(c.mintLocked(supplier.address, id("L1"), 0, id("PAY")))
        .to.be.revertedWithCustomError(edsd, "ZeroAmount");
      await expect(c.mintLocked(supplier.address, ZERO32, U(1), id("PAY")))
        .to.be.revertedWithCustomError(edsd, "ZeroLockId");
      await expect(c.mintLocked(supplier.address, id("L1"), U(1), ZERO32))
        .to.be.revertedWithCustomError(edsd, "ZeroReference");
      expect(await edsd.totalSupply()).to.equal(0n);
    });

    it("reverts when the holder is the token contract itself", async function () {
      const { edsd, controller } = await loadFixture(deploy);
      const self = await edsd.getAddress();
      await expect(edsd.connect(controller).mintLocked(self, id("L1"), U(1), id("PAY")))
        .to.be.revertedWithCustomError(edsd, "InvalidRecipient").withArgs(self);
    });

    it("a lockId can be used only once, ever (LOCKED, RELEASED or RECLAIMED)", async function () {
      const { edsd, controller, supplier, other } = await loadFixture(deploy);
      const c = edsd.connect(controller);
      await c.mintLocked(supplier.address, id("A"), U(10), id("PAY"));
      await c.mintLocked(supplier.address, id("B"), U(10), id("PAY"));
      await c.mintLocked(supplier.address, id("C"), U(10), id("PAY"));
      await c.release(id("B"), [], []);
      await c.reclaim(id("C"), id("REF"));

      for (const used of ["A", "B", "C"]) {
        await expect(c.mintLocked(other.address, id(used), U(5), id("PAY2")))
          .to.be.revertedWithCustomError(edsd, "LockIdAlreadyUsed").withArgs(id(used));
      }
      expect(await edsd.totalSupply()).to.equal(U(20)); // A locked + B released; C burned
      expect(await edsd.totalLocked()).to.equal(U(10));
    });
  });

  // ════════════════════════════════════════════════════════════════════════════
  describe("locked tokens cannot move (E-3)", function () {
    it("fully locked balance: transfer of any amount reverts", async function () {
      const { edsd, supplier, other } = await loadFixture(withLock);
      await expect(edsd.connect(supplier).transfer(other.address, 1))
        .to.be.revertedWithCustomError(edsd, "InsufficientFreeBalance")
        .withArgs(supplier.address, 0, 1);
      await expect(edsd.connect(supplier).transfer(other.address, U(20000)))
        .to.be.revertedWithCustomError(edsd, "InsufficientFreeBalance")
        .withArgs(supplier.address, 0, U(20000));
      expect(await edsd.balanceOf(supplier.address)).to.equal(U(20000));
      expect(await edsd.balanceOf(other.address)).to.equal(0n);
    });

    it("fully locked balance: transferFrom with a full approval reverts", async function () {
      const { edsd, supplier, other, stranger } = await loadFixture(withLock);
      await edsd.connect(supplier).approve(other.address, ethers.MaxUint256);
      expect(await edsd.allowance(supplier.address, other.address)).to.equal(ethers.MaxUint256);
      await expect(edsd.connect(other).transferFrom(supplier.address, stranger.address, 1))
        .to.be.revertedWithCustomError(edsd, "InsufficientFreeBalance")
        .withArgs(supplier.address, 0, 1);
      await expect(edsd.connect(other).transferFrom(supplier.address, other.address, U(20000)))
        .to.be.revertedWithCustomError(edsd, "InsufficientFreeBalance");
      expect(await edsd.balanceOf(supplier.address)).to.equal(U(20000));
    });

    it("fully locked balance: redemption reverts", async function () {
      const { edsd, supplier } = await loadFixture(withLock);
      await expect(edsd.connect(supplier).requestRedemption(1, id("PAYOUT")))
        .to.be.revertedWithCustomError(edsd, "InsufficientFreeBalance")
        .withArgs(supplier.address, 0, 1);
      expect(await edsd.pendingRedemptions()).to.equal(0n);
      expect(await edsd.redemptionCount()).to.equal(0n);
    });

    it("a zero-value transfer from a fully locked wallet is allowed and moves nothing", async function () {
      const { edsd, supplier, other } = await loadFixture(withLock);
      await edsd.connect(supplier).transfer(other.address, 0);
      expect(await edsd.balanceOf(supplier.address)).to.equal(U(20000));
      expect(await edsd.lockedOf(supplier.address)).to.equal(U(20000));
    });

    it("mixed balance: reports locked / free correctly", async function () {
      const { edsd, supplier } = await loadFixture(mixed);
      expect(await edsd.balanceOf(supplier.address)).to.equal(U(1500));
      expect(await edsd.lockedOf(supplier.address)).to.equal(U(1000));
      expect(await edsd.freeBalanceOf(supplier.address)).to.equal(U(500));
    });

    it("mixed balance, transfer: free + 1 reverts, exactly free succeeds, then nothing more", async function () {
      const { edsd, supplier, other } = await loadFixture(mixed);
      await expect(edsd.connect(supplier).transfer(other.address, U(500) + 1n))
        .to.be.revertedWithCustomError(edsd, "InsufficientFreeBalance")
        .withArgs(supplier.address, U(500), U(500) + 1n);
      await expect(edsd.connect(supplier).transfer(other.address, U(1500)))
        .to.be.revertedWithCustomError(edsd, "InsufficientFreeBalance");

      await edsd.connect(supplier).transfer(other.address, U(500));
      expect(await edsd.balanceOf(other.address)).to.equal(U(500));
      expect(await edsd.balanceOf(supplier.address)).to.equal(U(1000));
      expect(await edsd.lockedOf(supplier.address)).to.equal(U(1000));
      expect(await edsd.freeBalanceOf(supplier.address)).to.equal(0n);

      await expect(edsd.connect(supplier).transfer(other.address, 1))
        .to.be.revertedWithCustomError(edsd, "InsufficientFreeBalance")
        .withArgs(supplier.address, 0, 1);
    });

    it("mixed balance, transferFrom: free + 1 reverts, exactly free succeeds", async function () {
      const { edsd, supplier, other, stranger } = await loadFixture(mixed);
      await edsd.connect(supplier).approve(other.address, U(1500));
      await expect(edsd.connect(other).transferFrom(supplier.address, stranger.address, U(500) + 1n))
        .to.be.revertedWithCustomError(edsd, "InsufficientFreeBalance")
        .withArgs(supplier.address, U(500), U(500) + 1n);
      await edsd.connect(other).transferFrom(supplier.address, stranger.address, U(500));
      expect(await edsd.balanceOf(stranger.address)).to.equal(U(500));
      expect(await edsd.balanceOf(supplier.address)).to.equal(U(1000));
      // allowance remains but the rest is locked
      expect(await edsd.allowance(supplier.address, other.address)).to.equal(U(1000));
      await expect(edsd.connect(other).transferFrom(supplier.address, stranger.address, 1))
        .to.be.revertedWithCustomError(edsd, "InsufficientFreeBalance");
    });

    it("mixed balance, redemption: free + 1 reverts, exactly free succeeds", async function () {
      const { edsd, supplier } = await loadFixture(mixed);
      await expect(edsd.connect(supplier).requestRedemption(U(500) + 1n, id("PAYOUT")))
        .to.be.revertedWithCustomError(edsd, "InsufficientFreeBalance")
        .withArgs(supplier.address, U(500), U(500) + 1n);
      await edsd.connect(supplier).requestRedemption(U(500), id("PAYOUT"));
      expect(await edsd.balanceOf(supplier.address)).to.equal(U(1000));
      expect(await edsd.freeBalanceOf(supplier.address)).to.equal(0n);
      expect(await edsd.pendingRedemptions()).to.equal(U(500));
    });

    it("receiving tokens does not unlock anything, but the received tokens are free", async function () {
      const { edsd, controller, supplier, other, stranger } = await loadFixture(mixed);
      // `other` gets a locked balance, then receives 200 free from supplier
      await edsd.connect(controller).mintLocked(other.address, id("L2"), U(300), id("PAY2"));
      await edsd.connect(supplier).transfer(other.address, U(200));
      expect(await edsd.lockedOf(other.address)).to.equal(U(300));
      expect(await edsd.freeBalanceOf(other.address)).to.equal(U(200));
      await expect(edsd.connect(other).transfer(stranger.address, U(200) + 1n))
        .to.be.revertedWithCustomError(edsd, "InsufficientFreeBalance");
      await edsd.connect(other).transfer(stranger.address, U(200));
      expect(await edsd.balanceOf(other.address)).to.equal(U(300));
    });

    it("with nothing locked the token behaves as a plain ERC-20 (standard insufficient-balance error)", async function () {
      const { edsd, stranger, other } = await loadFixture(mixed);
      await expect(edsd.connect(stranger).transfer(other.address, 1))
        .to.be.revertedWithCustomError(edsd, "ERC20InsufficientBalance")
        .withArgs(stranger.address, 0, 1);
    });

    it("transferFrom without allowance still reverts for free tokens", async function () {
      const { edsd, supplier, other } = await loadFixture(mixed);
      await expect(edsd.connect(other).transferFrom(supplier.address, other.address, U(1)))
        .to.be.revertedWithCustomError(edsd, "ERC20InsufficientAllowance");
    });
  });

  // ════════════════════════════════════════════════════════════════════════════
  describe("release (E-4, E-5)", function () {
    it("with no fees: the whole amount becomes free", async function () {
      const { edsd, controller, supplier } = await loadFixture(withLock);
      expect(await edsd.connect(controller).release.staticCall(id("L1"), [], [])).to.equal(U(20000));
      await expect(edsd.connect(controller).release(id("L1"), [], []))
        .to.emit(edsd, "Released").withArgs(id("L1"), supplier.address, U(20000), 0, U(20000), CONTROLLER);

      expect(await edsd.balanceOf(supplier.address)).to.equal(U(20000));
      expect(await edsd.lockedOf(supplier.address)).to.equal(0n);
      expect(await edsd.freeBalanceOf(supplier.address)).to.equal(U(20000));
      expect(await edsd.totalLocked()).to.equal(0n);
      expect(await edsd.totalSupply()).to.equal(U(20000));
      const lock = await lockOf(edsd, id("L1"));
      expect(lock.state).to.equal(LockState.RELEASED);
      expect(lock.amount).to.equal(U(20000));
      expect(lock.holder).to.equal(supplier.address);
    });

    it("with two fee recipients: 20,000 tranche, 50 + 50 fee, 19,900 to the supplier", async function () {
      const { edsd, controller, supplier, treasury, burnReserve } = await loadFixture(withLock);
      const args = [id("L1"), [treasury.address, burnReserve.address], [U(50), U(50)]];
      expect(await edsd.connect(controller).release.staticCall(...args)).to.equal(U(19900));
      const tx = edsd.connect(controller).release(...args);
      await expect(tx).to.emit(edsd, "Released").withArgs(id("L1"), supplier.address, U(20000), U(100), U(19900), CONTROLLER);
      await expect(tx).to.emit(edsd, "Transfer").withArgs(supplier.address, treasury.address, U(50));
      await expect(tx).to.emit(edsd, "Transfer").withArgs(supplier.address, burnReserve.address, U(50));

      expect(await edsd.balanceOf(supplier.address)).to.equal(U(19900));
      expect(await edsd.freeBalanceOf(supplier.address)).to.equal(U(19900));
      expect(await edsd.lockedOf(supplier.address)).to.equal(0n);
      expect(await edsd.balanceOf(treasury.address)).to.equal(U(50));
      expect(await edsd.balanceOf(burnReserve.address)).to.equal(U(50));
      expect(await edsd.totalSupply()).to.equal(U(20000));
      expect(await edsd.totalLocked()).to.equal(0n);
    });

    it("needs no allowance from the holder", async function () {
      const { edsd, controller, supplier, treasury } = await loadFixture(withLock);
      expect(await edsd.allowance(supplier.address, controller.address)).to.equal(0n);
      await edsd.connect(controller).release(id("L1"), [treasury.address], [U(100)]);
      expect(await edsd.balanceOf(treasury.address)).to.equal(U(100));
    });

    it("with fees == amount: net is zero", async function () {
      const { edsd, controller, supplier, treasury, burnReserve } = await loadFixture(withLock);
      const args = [id("L1"), [treasury.address, burnReserve.address], [U(12000), U(8000)]];
      expect(await edsd.connect(controller).release.staticCall(...args)).to.equal(0n);
      await expect(edsd.connect(controller).release(...args))
        .to.emit(edsd, "Released").withArgs(id("L1"), supplier.address, U(20000), U(20000), 0, CONTROLLER);
      expect(await edsd.balanceOf(supplier.address)).to.equal(0n);
      expect(await edsd.balanceOf(treasury.address)).to.equal(U(12000));
      expect(await edsd.balanceOf(burnReserve.address)).to.equal(U(8000));
    });

    it("fees > amount revert and leave the lock untouched", async function () {
      const { edsd, controller, supplier, treasury, burnReserve } = await loadFixture(withLock);
      await expect(edsd.connect(controller).release(id("L1"), [treasury.address], [U(20000) + 1n]))
        .to.be.revertedWithCustomError(edsd, "FeesExceedAmount").withArgs(U(20000) + 1n, U(20000));
      await expect(
        edsd.connect(controller).release(id("L1"), [treasury.address, burnReserve.address], [U(20000), 1])
      ).to.be.revertedWithCustomError(edsd, "FeesExceedAmount").withArgs(U(20000) + 1n, U(20000));

      expect((await lockOf(edsd, id("L1"))).state).to.equal(LockState.LOCKED);
      expect(await edsd.lockedOf(supplier.address)).to.equal(U(20000));
      expect(await edsd.totalLocked()).to.equal(U(20000));
      expect(await edsd.balanceOf(treasury.address)).to.equal(0n);
    });

    it("fees cannot dip into another lock of the same holder", async function () {
      const { edsd, controller, supplier, treasury } = await loadFixture(withLock);
      await edsd.connect(controller).mintLocked(supplier.address, id("L2"), U(5000), id("PAY2"));
      await expect(edsd.connect(controller).release(id("L2"), [treasury.address], [U(5000) + 1n]))
        .to.be.revertedWithCustomError(edsd, "FeesExceedAmount");
      await edsd.connect(controller).release(id("L2"), [treasury.address], [U(5000)]);
      expect(await edsd.balanceOf(supplier.address)).to.equal(U(20000));
      expect(await edsd.lockedOf(supplier.address)).to.equal(U(20000));
      expect(await edsd.freeBalanceOf(supplier.address)).to.equal(0n);
    });

    it("mismatched arrays revert", async function () {
      const { edsd, controller, treasury, burnReserve } = await loadFixture(withLock);
      await expect(edsd.connect(controller).release(id("L1"), [treasury.address], []))
        .to.be.revertedWithCustomError(edsd, "LengthMismatch").withArgs(1, 0);
      await expect(edsd.connect(controller).release(id("L1"), [], [U(1)]))
        .to.be.revertedWithCustomError(edsd, "LengthMismatch").withArgs(0, 1);
      await expect(
        edsd.connect(controller).release(id("L1"), [treasury.address, burnReserve.address], [U(1)])
      ).to.be.revertedWithCustomError(edsd, "LengthMismatch").withArgs(2, 1);
    });

    it("a zero recipient reverts, even with a zero fee", async function () {
      const { edsd, controller } = await loadFixture(withLock);
      await expect(edsd.connect(controller).release(id("L1"), [ZERO_ADDR], [U(1)]))
        .to.be.revertedWithCustomError(edsd, "ZeroAddress");
      await expect(edsd.connect(controller).release(id("L1"), [ZERO_ADDR], [0]))
        .to.be.revertedWithCustomError(edsd, "ZeroAddress");
      expect((await lockOf(edsd, id("L1"))).state).to.equal(LockState.LOCKED);
    });

    it("the token contract cannot be a fee recipient", async function () {
      const { edsd, controller } = await loadFixture(withLock);
      const self = await edsd.getAddress();
      await expect(edsd.connect(controller).release(id("L1"), [self], [U(1)]))
        .to.be.revertedWithCustomError(edsd, "InvalidRecipient").withArgs(self);
    });

    it("a zero fee amount is skipped without reverting", async function () {
      const { edsd, controller, supplier, treasury, burnReserve } = await loadFixture(withLock);
      await expect(
        edsd.connect(controller).release(id("L1"), [treasury.address, burnReserve.address], [0, U(100)])
      ).to.emit(edsd, "Released").withArgs(id("L1"), supplier.address, U(20000), U(100), U(19900), CONTROLLER);
      expect(await edsd.balanceOf(treasury.address)).to.equal(0n);
      expect(await edsd.balanceOf(burnReserve.address)).to.equal(U(100));
    });

    it("double release reverts", async function () {
      const { edsd, controller, treasury } = await loadFixture(withLock);
      await edsd.connect(controller).release(id("L1"), [treasury.address], [U(100)]);
      await expect(edsd.connect(controller).release(id("L1"), [treasury.address], [U(100)]))
        .to.be.revertedWithCustomError(edsd, "LockNotLocked").withArgs(id("L1"), LockState.RELEASED);
      await expect(edsd.connect(controller).release(id("L1"), [], []))
        .to.be.revertedWithCustomError(edsd, "LockNotLocked");
      expect(await edsd.balanceOf(treasury.address)).to.equal(U(100));
    });

    it("an unknown lock reverts", async function () {
      const { edsd, controller } = await loadFixture(withLock);
      await expect(edsd.connect(controller).release(id("nope"), [], []))
        .to.be.revertedWithCustomError(edsd, "LockNotLocked").withArgs(id("nope"), LockState.NONE);
    });

    it("releasing one lock leaves the holder's other locks locked", async function () {
      const { edsd, controller, supplier, other } = await loadFixture(withLock);
      await edsd.connect(controller).mintLocked(supplier.address, id("L2"), U(5000), id("PAY2"));
      await edsd.connect(controller).release(id("L1"), [], []);
      expect(await edsd.lockedOf(supplier.address)).to.equal(U(5000));
      expect(await edsd.freeBalanceOf(supplier.address)).to.equal(U(20000));
      expect(await edsd.totalLocked()).to.equal(U(5000));
      await expect(edsd.connect(supplier).transfer(other.address, U(20000) + 1n))
        .to.be.revertedWithCustomError(edsd, "InsufficientFreeBalance");
      await edsd.connect(supplier).transfer(other.address, U(20000));
      expect(await edsd.balanceOf(supplier.address)).to.equal(U(5000));
    });

    it("after release the net is transferable to an arbitrary address and onward (E-6, once transfers are open — D-30)", async function () {
      const { edsd, admin, controller, supplier, treasury, stranger } = await loadFixture(withLock);
      await edsd.connect(admin).openTransfers(); // E-6 as it reads after the closed loop ends
      await edsd.connect(controller).release(id("L1"), [treasury.address], [U(100)]);

      const arbitrary = ethers.Wallet.createRandom().connect(ethers.provider);
      await stranger.sendTransaction({ to: arbitrary.address, value: ethers.parseEther("1") });

      await edsd.connect(supplier).transfer(arbitrary.address, U(19900));
      expect(await edsd.balanceOf(supplier.address)).to.equal(0n);
      expect(await edsd.balanceOf(arbitrary.address)).to.equal(U(19900));

      // onward: plain transfer, then approve + transferFrom
      await edsd.connect(arbitrary).transfer(stranger.address, U(900));
      await edsd.connect(arbitrary).approve(stranger.address, U(19000));
      await edsd.connect(stranger).transferFrom(arbitrary.address, stranger.address, U(19000));
      expect(await edsd.balanceOf(arbitrary.address)).to.equal(0n);
      expect(await edsd.balanceOf(stranger.address)).to.equal(U(19900));
      // the fee recipient can spend its fee too
      await edsd.connect(treasury).transfer(stranger.address, U(100));
      expect(await edsd.balanceOf(stranger.address)).to.equal(U(20000));
      expect(await edsd.totalSupply()).to.equal(U(20000));
    });
  });

  // ════════════════════════════════════════════════════════════════════════════
  describe("reclaim (D-21)", function () {
    it("burns the locked amount from the holder", async function () {
      const { edsd, controller, supplier } = await loadFixture(withLock);
      const tx = edsd.connect(controller).reclaim(id("L1"), id("REFUND1"));
      await expect(tx).to.emit(edsd, "Reclaimed").withArgs(id("L1"), supplier.address, U(20000), id("REFUND1"), CONTROLLER);
      await expect(tx).to.emit(edsd, "Transfer").withArgs(supplier.address, ZERO_ADDR, U(20000));

      expect(await edsd.balanceOf(supplier.address)).to.equal(0n);
      expect(await edsd.lockedOf(supplier.address)).to.equal(0n);
      expect(await edsd.totalLocked()).to.equal(0n);
      expect(await edsd.totalSupply()).to.equal(0n);
      expect(await edsd.totalReclaimed()).to.equal(U(20000));
      expect((await lockOf(edsd, id("L1"))).state).to.equal(LockState.RECLAIMED);
    });

    it("burns only that lock: free balance and other locks are untouched", async function () {
      const { edsd, controller, supplier } = await loadFixture(mixed); // 500 free + L1 1000 locked
      await edsd.connect(controller).mintLocked(supplier.address, id("L2"), U(300), id("PAY2"));
      await edsd.connect(controller).reclaim(id("L1"), id("REFUND1"));
      expect(await edsd.balanceOf(supplier.address)).to.equal(U(800));
      expect(await edsd.lockedOf(supplier.address)).to.equal(U(300));
      expect(await edsd.freeBalanceOf(supplier.address)).to.equal(U(500));
      expect(await edsd.totalLocked()).to.equal(U(300));
      expect(await edsd.totalSupply()).to.equal(U(800));
      expect(await edsd.totalReclaimed()).to.equal(U(1000));
    });

    it("requires a non-zero refund reference", async function () {
      const { edsd, controller } = await loadFixture(withLock);
      await expect(edsd.connect(controller).reclaim(id("L1"), ZERO32))
        .to.be.revertedWithCustomError(edsd, "ZeroReference");
      expect((await lockOf(edsd, id("L1"))).state).to.equal(LockState.LOCKED);
    });

    it("cannot be applied to a released lock", async function () {
      const { edsd, controller, supplier } = await loadFixture(withLock);
      await edsd.connect(controller).release(id("L1"), [], []);
      await expect(edsd.connect(controller).reclaim(id("L1"), id("REFUND1")))
        .to.be.revertedWithCustomError(edsd, "LockNotLocked").withArgs(id("L1"), LockState.RELEASED);
      expect(await edsd.balanceOf(supplier.address)).to.equal(U(20000));
      expect(await edsd.totalReclaimed()).to.equal(0n);
    });

    it("a reclaimed lock cannot be released or reclaimed again", async function () {
      const { edsd, controller } = await loadFixture(withLock);
      await edsd.connect(controller).reclaim(id("L1"), id("REFUND1"));
      await expect(edsd.connect(controller).release(id("L1"), [], []))
        .to.be.revertedWithCustomError(edsd, "LockNotLocked").withArgs(id("L1"), LockState.RECLAIMED);
      await expect(edsd.connect(controller).reclaim(id("L1"), id("REFUND2")))
        .to.be.revertedWithCustomError(edsd, "LockNotLocked").withArgs(id("L1"), LockState.RECLAIMED);
      expect(await edsd.totalReclaimed()).to.equal(U(20000));
    });

    it("an unknown lock reverts", async function () {
      const { edsd, controller } = await loadFixture(withLock);
      await expect(edsd.connect(controller).reclaim(id("nope"), id("REF")))
        .to.be.revertedWithCustomError(edsd, "LockNotLocked").withArgs(id("nope"), LockState.NONE);
    });
  });

  // ════════════════════════════════════════════════════════════════════════════
  describe("redemption (E-7)", function () {
    it("request escrows free EDSD in the token contract", async function () {
      const { edsd, supplier } = await loadFixture(mixed);
      const self = await edsd.getAddress();
      expect(await edsd.connect(supplier).requestRedemption.staticCall(U(200), id("PAYOUT1"))).to.equal(1n);
      const tx = edsd.connect(supplier).requestRedemption(U(200), id("PAYOUT1"));
      await expect(tx).to.emit(edsd, "RedemptionRequested").withArgs(1, supplier.address, U(200), 0, id("PAYOUT1")); // fee 0 by default (D-37)
      await expect(tx).to.emit(edsd, "Transfer").withArgs(supplier.address, self, U(200));

      expect(await edsd.balanceOf(supplier.address)).to.equal(U(1300));
      expect(await edsd.freeBalanceOf(supplier.address)).to.equal(U(300));
      expect(await edsd.lockedOf(supplier.address)).to.equal(U(1000));
      expect(await edsd.balanceOf(self)).to.equal(U(200));
      expect(await edsd.pendingRedemptions()).to.equal(U(200));
      expect(await edsd.totalSupply()).to.equal(U(1500));
      expect(await edsd.totalRedeemed()).to.equal(0n);
      expect(await edsd.redemptionCount()).to.equal(1n);

      const r = await edsd.getRedemption(1);
      expect(r.holder).to.equal(supplier.address);
      expect(r.amount).to.equal(U(200));
      expect(r.payoutRef).to.equal(id("PAYOUT1"));
      expect(r.state).to.equal(RedemptionState.PENDING);
    });

    it("ids increment from 1", async function () {
      const { edsd, supplier, other } = await loadFixture(mixed);
      await edsd.connect(supplier).transfer(other.address, U(100));
      await edsd.connect(supplier).requestRedemption(U(10), id("P1"));
      expect(await edsd.connect(other).requestRedemption.staticCall(U(20), id("P2"))).to.equal(2n);
      await edsd.connect(other).requestRedemption(U(20), id("P2"));
      await edsd.connect(supplier).requestRedemption(U(30), id("P3"));
      expect((await edsd.getRedemption(2)).holder).to.equal(other.address);
      expect((await edsd.getRedemption(3)).amount).to.equal(U(30));
      expect(await edsd.pendingRedemptions()).to.equal(U(60));
      expect((await edsd.getRedemption(0)).state).to.equal(RedemptionState.NONE);
      expect((await edsd.getRedemption(4)).state).to.equal(RedemptionState.NONE);
    });

    it("rejects zero amount and zero payout reference", async function () {
      const { edsd, supplier } = await loadFixture(mixed);
      await expect(edsd.connect(supplier).requestRedemption(0, id("P")))
        .to.be.revertedWithCustomError(edsd, "ZeroAmount");
      await expect(edsd.connect(supplier).requestRedemption(U(1), ZERO32))
        .to.be.revertedWithCustomError(edsd, "ZeroReference");
    });

    it("a holder with no EDSD cannot request", async function () {
      const { edsd, stranger } = await loadFixture(mixed);
      await expect(edsd.connect(stranger).requestRedemption(1, id("P")))
        .to.be.revertedWithCustomError(edsd, "ERC20InsufficientBalance");
      expect(await edsd.pendingRedemptions()).to.equal(0n);
    });

    it("settle burns the escrowed EDSD", async function () {
      const { edsd, redeemer, supplier } = await loadFixture(mixed);
      const self = await edsd.getAddress();
      await edsd.connect(supplier).requestRedemption(U(200), id("PAYOUT1"));
      const tx = edsd.connect(redeemer).settleRedemption(1);
      await expect(tx).to.emit(edsd, "RedemptionSettled").withArgs(1, supplier.address, U(200), 0); // burned, fee 0
      await expect(tx).to.emit(edsd, "Transfer").withArgs(self, ZERO_ADDR, U(200));

      expect(await edsd.balanceOf(self)).to.equal(0n);
      expect(await edsd.pendingRedemptions()).to.equal(0n);
      expect(await edsd.totalRedeemed()).to.equal(U(200));
      expect(await edsd.totalSupply()).to.equal(U(1300));
      expect(await edsd.balanceOf(supplier.address)).to.equal(U(1300));
      expect((await edsd.getRedemption(1)).state).to.equal(RedemptionState.SETTLED);
    });

    it("reject returns the escrowed EDSD to the holder as free balance", async function () {
      const { edsd, redeemer, supplier } = await loadFixture(mixed);
      const self = await edsd.getAddress();
      await edsd.connect(supplier).requestRedemption(U(200), id("PAYOUT1"));
      const tx = edsd.connect(redeemer).rejectRedemption(1, "bank details invalid");
      await expect(tx).to.emit(edsd, "RedemptionRejected")
        .withArgs(1, supplier.address, U(200), "bank details invalid");
      await expect(tx).to.emit(edsd, "Transfer").withArgs(self, supplier.address, U(200));

      expect(await edsd.balanceOf(self)).to.equal(0n);
      expect(await edsd.pendingRedemptions()).to.equal(0n);
      expect(await edsd.totalRedeemed()).to.equal(0n);
      expect(await edsd.totalSupply()).to.equal(U(1500));
      expect(await edsd.balanceOf(supplier.address)).to.equal(U(1500));
      expect(await edsd.freeBalanceOf(supplier.address)).to.equal(U(500));
      expect((await edsd.getRedemption(1)).state).to.equal(RedemptionState.REJECTED);
    });

    it("settle / reject work only on PENDING redemptions", async function () {
      const { edsd, redeemer, supplier } = await loadFixture(mixed);
      const r = edsd.connect(redeemer);
      await edsd.connect(supplier).requestRedemption(U(100), id("P1"));
      await edsd.connect(supplier).requestRedemption(U(100), id("P2"));
      await r.settleRedemption(1);
      await r.rejectRedemption(2, "no");

      await expect(r.settleRedemption(1))
        .to.be.revertedWithCustomError(edsd, "RedemptionNotPending").withArgs(1, RedemptionState.SETTLED);
      await expect(r.rejectRedemption(1, "x"))
        .to.be.revertedWithCustomError(edsd, "RedemptionNotPending").withArgs(1, RedemptionState.SETTLED);
      await expect(r.settleRedemption(2))
        .to.be.revertedWithCustomError(edsd, "RedemptionNotPending").withArgs(2, RedemptionState.REJECTED);
      await expect(r.rejectRedemption(2, "x"))
        .to.be.revertedWithCustomError(edsd, "RedemptionNotPending").withArgs(2, RedemptionState.REJECTED);
      await expect(r.settleRedemption(0))
        .to.be.revertedWithCustomError(edsd, "RedemptionNotPending").withArgs(0, RedemptionState.NONE);
      await expect(r.rejectRedemption(99, "x"))
        .to.be.revertedWithCustomError(edsd, "RedemptionNotPending").withArgs(99, RedemptionState.NONE);

      expect(await edsd.totalRedeemed()).to.equal(U(100));
      expect(await edsd.pendingRedemptions()).to.equal(0n);
      expect(await edsd.totalSupply()).to.equal(U(1400));
    });

    it("a rejected redemption returns into a wallet that has since received a new lock", async function () {
      const { edsd, controller, redeemer, supplier } = await loadFixture(mixed);
      await edsd.connect(supplier).requestRedemption(U(500), id("P1"));
      await edsd.connect(controller).mintLocked(supplier.address, id("L9"), U(50), id("PAY9"));
      await edsd.connect(redeemer).rejectRedemption(1, "no");
      expect(await edsd.lockedOf(supplier.address)).to.equal(U(1050));
      expect(await edsd.freeBalanceOf(supplier.address)).to.equal(U(500));
    });

    it("accounting across several redemptions", async function () {
      const { edsd, redeemer, supplier } = await loadFixture(mixed);
      const self = await edsd.getAddress();
      await edsd.connect(supplier).requestRedemption(U(100), id("P1"));
      await edsd.connect(supplier).requestRedemption(U(150), id("P2"));
      await edsd.connect(supplier).requestRedemption(U(250), id("P3"));
      expect(await edsd.pendingRedemptions()).to.equal(U(500));
      expect(await edsd.balanceOf(self)).to.equal(U(500));

      await edsd.connect(redeemer).settleRedemption(2);
      expect(await edsd.pendingRedemptions()).to.equal(U(350));
      expect(await edsd.totalRedeemed()).to.equal(U(150));
      await edsd.connect(redeemer).rejectRedemption(1, "no");
      expect(await edsd.pendingRedemptions()).to.equal(U(250));
      await edsd.connect(redeemer).settleRedemption(3);

      expect(await edsd.pendingRedemptions()).to.equal(0n);
      expect(await edsd.totalRedeemed()).to.equal(U(400));
      expect(await edsd.balanceOf(self)).to.equal(0n);
      expect(await edsd.totalSupply()).to.equal(U(1100));
      expect(await edsd.balanceOf(supplier.address)).to.equal(U(1100));
      expect(await edsd.freeBalanceOf(supplier.address)).to.equal(U(100));
    });
  });

  // ════════════════════════════════════════════════════════════════════════════
  describe("holder verifier (D-22 hook)", function () {
    async function withVerifier() {
      const f = await mixed();
      const Mock = await ethers.getContractFactory("MockHolderVerifier");
      const verifier = await Mock.deploy();
      return { ...f, verifier };
    }

    it("admin sets and clears the verifier", async function () {
      const { edsd, admin, verifier } = await loadFixture(withVerifier);
      const vAddr = await verifier.getAddress();
      await expect(edsd.connect(admin).setHolderVerifier(vAddr))
        .to.emit(edsd, "HolderVerifierSet").withArgs(vAddr);
      expect(await edsd.holderVerifier()).to.equal(vAddr);
      await expect(edsd.connect(admin).setHolderVerifier(ZERO_ADDR))
        .to.emit(edsd, "HolderVerifierSet").withArgs(ZERO_ADDR);
      expect(await edsd.holderVerifier()).to.equal(ZERO_ADDR);
    });

    it("unset: anyone with free EDSD can request a redemption", async function () {
      const { edsd, supplier } = await loadFixture(withVerifier);
      await edsd.connect(supplier).requestRedemption(U(1), id("P"));
      expect(await edsd.pendingRedemptions()).to.equal(U(1));
    });

    it("set: an unverified holder cannot request, a verified one can", async function () {
      const { edsd, admin, supplier, verifier } = await loadFixture(withVerifier);
      await edsd.connect(admin).setHolderVerifier(await verifier.getAddress());

      await expect(edsd.connect(supplier).requestRedemption(U(1), id("P")))
        .to.be.revertedWithCustomError(edsd, "HolderNotVerified").withArgs(supplier.address);
      expect(await edsd.pendingRedemptions()).to.equal(0n);

      await verifier.setVerified(supplier.address, true);
      await edsd.connect(supplier).requestRedemption(U(1), id("P"));
      expect(await edsd.pendingRedemptions()).to.equal(U(1));

      await verifier.setVerified(supplier.address, false);
      await expect(edsd.connect(supplier).requestRedemption(U(1), id("P")))
        .to.be.revertedWithCustomError(edsd, "HolderNotVerified");
    });

    it("set: transfers stay unrestricted (the verifier gates redemption only)", async function () {
      const { edsd, admin, supplier, stranger, verifier } = await loadFixture(withVerifier);
      await edsd.connect(admin).setHolderVerifier(await verifier.getAddress());
      await edsd.connect(supplier).transfer(stranger.address, U(10));
      await edsd.connect(stranger).transfer(supplier.address, U(4));
      expect(await edsd.balanceOf(stranger.address)).to.equal(U(6));
    });

    it("clearing the verifier re-opens redemption; pending ones can be settled regardless", async function () {
      const { edsd, admin, redeemer, supplier, verifier } = await loadFixture(withVerifier);
      await verifier.setVerified(supplier.address, true);
      await edsd.connect(admin).setHolderVerifier(await verifier.getAddress());
      await edsd.connect(supplier).requestRedemption(U(5), id("P1"));
      await verifier.setVerified(supplier.address, false);
      await edsd.connect(redeemer).settleRedemption(1);
      expect(await edsd.totalRedeemed()).to.equal(U(5));

      await edsd.connect(admin).setHolderVerifier(ZERO_ADDR);
      await edsd.connect(supplier).requestRedemption(U(5), id("P2"));
      expect(await edsd.pendingRedemptions()).to.equal(U(5));
    });
  });

  // ════════════════════════════════════════════════════════════════════════════
  describe("EDSD sent directly to the token contract", function () {
    it("transfer, transferFrom and mintLocked to the token contract revert InvalidRecipient; nothing moves", async function () {
      const { edsd, controller, redeemer, supplier, other } = await loadFixture(mixed);
      const self = await edsd.getAddress();
      const snapshot = async () => ({
        supplier: await edsd.balanceOf(supplier.address),
        free: await edsd.freeBalanceOf(supplier.address),
        self: await edsd.balanceOf(self),
        supply: await edsd.totalSupply(),
        locked: await edsd.totalLocked(),
        pending: await edsd.pendingRedemptions(),
        redeemed: await edsd.totalRedeemed(),
        redemptions: await edsd.redemptionCount(),
      });
      const before = await snapshot();
      expect(before.free).to.equal(U(500));

      // transfer: part of the free balance, all of it, and a zero amount
      for (const amount of [U(100), U(500), 1n, 0n]) {
        await expect(edsd.connect(supplier).transfer(self, amount))
          .to.be.revertedWithCustomError(edsd, "InvalidRecipient").withArgs(self);
      }
      // the recipient check comes before the free-balance check
      await expect(edsd.connect(supplier).transfer(self, U(501)))
        .to.be.revertedWithCustomError(edsd, "InvalidRecipient").withArgs(self);

      // transferFrom, with a full allowance, by a third party
      await edsd.connect(supplier).approve(other.address, U(500));
      await expect(edsd.connect(other).transferFrom(supplier.address, self, U(100)))
        .to.be.revertedWithCustomError(edsd, "InvalidRecipient").withArgs(self);
      expect(await edsd.allowance(supplier.address, other.address)).to.equal(U(500)); // not spent
      await edsd.connect(supplier).approve(other.address, 0);

      // mintLocked with the token contract as holder
      await expect(edsd.connect(controller).mintLocked(self, id("L-self"), U(1), id("PAY-self")))
        .to.be.revertedWithCustomError(edsd, "InvalidRecipient").withArgs(self);
      expect((await lockOf(edsd, id("L-self"))).state).to.equal(LockState.NONE);

      // a fee routed to the token contract on release
      await expect(edsd.connect(controller).release(id("L1"), [self], [U(1)]))
        .to.be.revertedWithCustomError(edsd, "InvalidRecipient").withArgs(self);
      expect((await lockOf(edsd, id("L1"))).state).to.equal(LockState.LOCKED);

      expect(await snapshot()).to.deep.equal(before);
      expect(before.self).to.equal(0n);
      expect(await edsd.lockedOf(self)).to.equal(0n);

      // with no stray tokens possible there is nothing to settle or reject without a request
      await expect(edsd.connect(redeemer).settleRedemption(1))
        .to.be.revertedWithCustomError(edsd, "RedemptionNotPending");
      await expect(edsd.connect(redeemer).rejectRedemption(1, "x"))
        .to.be.revertedWithCustomError(edsd, "RedemptionNotPending");
    });

    it("requestRedemption still escrows into the token contract, and settle / reject still work", async function () {
      const { edsd, redeemer, supplier } = await loadFixture(mixed);
      const self = await edsd.getAddress();

      const tx = edsd.connect(supplier).requestRedemption(U(150), id("P1"));
      await expect(tx).to.emit(edsd, "Transfer").withArgs(supplier.address, self, U(150));
      await edsd.connect(supplier).requestRedemption(U(50), id("P2"));
      expect(await edsd.balanceOf(self)).to.equal(U(200));
      expect(await edsd.pendingRedemptions()).to.equal(U(200));
      expect(await edsd.freeBalanceOf(supplier.address)).to.equal(U(300));

      // the escrow exception ends with the request: a plain transfer right after it still reverts
      await expect(edsd.connect(supplier).transfer(self, U(100)))
        .to.be.revertedWithCustomError(edsd, "InvalidRecipient").withArgs(self);
      expect(await edsd.balanceOf(self)).to.equal(U(200));

      await expect(edsd.connect(redeemer).settleRedemption(1))
        .to.emit(edsd, "Transfer").withArgs(self, ZERO_ADDR, U(150));
      expect(await edsd.pendingRedemptions()).to.equal(U(50));
      expect(await edsd.totalRedeemed()).to.equal(U(150));
      expect(await edsd.balanceOf(self)).to.equal(U(50));

      await expect(edsd.connect(redeemer).rejectRedemption(2, "no"))
        .to.emit(edsd, "Transfer").withArgs(self, supplier.address, U(50));
      expect(await edsd.pendingRedemptions()).to.equal(0n);
      expect(await edsd.balanceOf(self)).to.equal(0n); // the escrow is exactly the pending redemptions: nothing is left behind
      expect(await edsd.balanceOf(supplier.address)).to.equal(U(1350)); // 1500 - 150 settled
      expect(await edsd.freeBalanceOf(supplier.address)).to.equal(U(350));
      expect(await edsd.totalSupply()).to.equal(U(1350));
      expect(await edsd.lockedOf(self)).to.equal(0n);

      // still closed after the escrow has been emptied
      await expect(edsd.connect(supplier).transfer(self, U(1)))
        .to.be.revertedWithCustomError(edsd, "InvalidRecipient").withArgs(self);
    });

    it("a failed redemption request does not leave the escrow exception open", async function () {
      const { edsd, supplier } = await loadFixture(mixed);
      const self = await edsd.getAddress();
      await expect(edsd.connect(supplier).requestRedemption(U(501), id("P1")))
        .to.be.revertedWithCustomError(edsd, "InsufficientFreeBalance");
      await expect(edsd.connect(supplier).transfer(self, U(1)))
        .to.be.revertedWithCustomError(edsd, "InvalidRecipient").withArgs(self);
      expect(await edsd.balanceOf(self)).to.equal(0n);
      expect(await edsd.pendingRedemptions()).to.equal(0n);
    });
  });

  // ════════════════════════════════════════════════════════════════════════════
  describe("default admin: one account, two-step and delayed (D-17)", function () {
    it("DEFAULT_ADMIN_ROLE cannot be granted, so there is never a second admin", async function () {
      const { edsd, admin, newAdmin, DEFAULT_ADMIN_ROLE } = await loadFixture(deploy);
      await expect(edsd.connect(admin).grantRole(DEFAULT_ADMIN_ROLE, newAdmin.address))
        .to.be.revertedWithCustomError(edsd, "AccessControlEnforcedDefaultAdminRules");
      expect(await edsd.hasRole(DEFAULT_ADMIN_ROLE, newAdmin.address)).to.equal(false);
      // … nor revoked or renounced in one step
      await expect(edsd.connect(admin).revokeRole(DEFAULT_ADMIN_ROLE, admin.address))
        .to.be.revertedWithCustomError(edsd, "AccessControlEnforcedDefaultAdminRules");
      await expect(edsd.connect(admin).renounceRole(DEFAULT_ADMIN_ROLE, admin.address))
        .to.be.revertedWithCustomError(edsd, "DefaultAdminRequired");
      expect(await edsd.defaultAdmin()).to.equal(admin.address);
    });

    it("only the admin can start a transfer; nothing changes until the new admin accepts", async function () {
      const { edsd, admin, newAdmin, stranger, DEFAULT_ADMIN_ROLE } = await loadFixture(deploy);
      await expect(edsd.connect(stranger).beginDefaultAdminTransfer(stranger.address))
        .to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount")
        .withArgs(stranger.address, DEFAULT_ADMIN_ROLE);

      await expect(edsd.connect(admin).beginDefaultAdminTransfer(newAdmin.address))
        .to.emit(edsd, "DefaultAdminTransferScheduled");
      const [pending, schedule] = await edsd.pendingDefaultAdmin();
      expect(pending).to.equal(newAdmin.address);
      expect(schedule).to.equal(BigInt((await time.latest()) + ADMIN_DELAY));

      // still the old admin, with all its powers
      expect(await edsd.defaultAdmin()).to.equal(admin.address);
      expect(await edsd.hasRole(DEFAULT_ADMIN_ROLE, newAdmin.address)).to.equal(false);
      await edsd.connect(admin).setHolderVerifier(await edsd.getAddress());
      await expect(edsd.connect(newAdmin).setHolderVerifier(ZERO_ADDR))
        .to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount");
    });

    it("the new admin cannot accept before the delay, and nobody else can accept at all", async function () {
      const { edsd, admin, newAdmin, stranger } = await loadFixture(deploy);
      await edsd.connect(admin).beginDefaultAdminTransfer(newAdmin.address);
      const [, schedule] = await edsd.pendingDefaultAdmin();

      await expect(edsd.connect(newAdmin).acceptDefaultAdminTransfer())
        .to.be.revertedWithCustomError(edsd, "AccessControlEnforcedDefaultAdminDelay")
        .withArgs(schedule);
      // exactly at the schedule is still too early (OpenZeppelin: the schedule must have passed)
      await time.setNextBlockTimestamp(schedule);
      await expect(edsd.connect(newAdmin).acceptDefaultAdminTransfer())
        .to.be.revertedWithCustomError(edsd, "AccessControlEnforcedDefaultAdminDelay");

      await time.increaseTo(schedule + 1n);
      await expect(edsd.connect(stranger).acceptDefaultAdminTransfer())
        .to.be.revertedWithCustomError(edsd, "AccessControlInvalidDefaultAdmin")
        .withArgs(stranger.address);
      await expect(edsd.connect(admin).acceptDefaultAdminTransfer())
        .to.be.revertedWithCustomError(edsd, "AccessControlInvalidDefaultAdmin")
        .withArgs(admin.address);
    });

    it("after the delay the new admin accepts: the old admin has no power left", async function () {
      const { edsd, admin, newAdmin, stranger, controller, DEFAULT_ADMIN_ROLE, CONTROLLER_ROLE } =
        await loadFixture(deploy);
      await edsd.connect(admin).beginDefaultAdminTransfer(newAdmin.address);
      await time.increase(ADMIN_DELAY + 1);
      await edsd.connect(newAdmin).acceptDefaultAdminTransfer();

      expect(await edsd.defaultAdmin()).to.equal(newAdmin.address);
      expect(await edsd.hasRole(DEFAULT_ADMIN_ROLE, newAdmin.address)).to.equal(true);
      expect(await edsd.hasRole(DEFAULT_ADMIN_ROLE, admin.address)).to.equal(false);
      expect((await edsd.pendingDefaultAdmin())[0]).to.equal(ZERO_ADDR);

      await expect(edsd.connect(admin).setHolderVerifier(await edsd.getAddress()))
        .to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount");
      await expect(edsd.connect(admin).grantRole(CONTROLLER_ROLE, stranger.address))
        .to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount");
      await edsd.connect(newAdmin).setHolderVerifier(await edsd.getAddress());
      await edsd.connect(newAdmin).revokeRole(CONTROLLER_ROLE, controller.address);
      expect(await edsd.hasRole(CONTROLLER_ROLE, controller.address)).to.equal(false);
    });

    it("the admin can cancel a pending transfer; the cancelled candidate can never accept", async function () {
      const { edsd, admin, newAdmin, stranger, DEFAULT_ADMIN_ROLE } = await loadFixture(deploy);
      await edsd.connect(admin).beginDefaultAdminTransfer(newAdmin.address);
      await expect(edsd.connect(stranger).cancelDefaultAdminTransfer())
        .to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount")
        .withArgs(stranger.address, DEFAULT_ADMIN_ROLE);
      await expect(edsd.connect(admin).cancelDefaultAdminTransfer())
        .to.emit(edsd, "DefaultAdminTransferCanceled");
      await time.increase(ADMIN_DELAY + 1);
      await expect(edsd.connect(newAdmin).acceptDefaultAdminTransfer())
        .to.be.revertedWithCustomError(edsd, "AccessControlInvalidDefaultAdmin")
        .withArgs(newAdmin.address);
      expect(await edsd.defaultAdmin()).to.equal(admin.address);
    });

    it("with a zero delay (devnet) the transfer is still two-step", async function () {
      const [admin, newAdmin] = await ethers.getSigners();
      const edsd = await (await ethers.getContractFactory("EDSD")).deploy(admin.address, 0);
      await edsd.connect(admin).beginDefaultAdminTransfer(newAdmin.address);
      expect(await edsd.defaultAdmin()).to.equal(admin.address);
      await edsd.connect(newAdmin).acceptDefaultAdminTransfer();
      expect(await edsd.defaultAdmin()).to.equal(newAdmin.address);
    });
  });

  // ════════════════════════════════════════════════════════════════════════════
  describe("emergency pause (D-17)", function () {
    /// supplier: 500 free + lock L1 of 1,000; a PENDING redemption of 100 (id 1) and one of 50
    /// (id 2) escrowed; `other` holds 30 free and has approved `stranger`.
    async function busy() {
      const f = await mixed();
      await f.edsd.connect(f.supplier).requestRedemption(U(100), id("PAYOUT1"));
      await f.edsd.connect(f.supplier).requestRedemption(U(50), id("PAYOUT2"));
      await f.edsd.connect(f.supplier).transfer(f.other.address, U(30));
      await f.edsd.connect(f.other).approve(f.stranger.address, U(30));
      return f;
    }
    async function paused() {
      const f = await busy();
      await f.edsd.connect(f.pauser).pause();
      return f;
    }
    const expectPaused = (edsd, promise) => expect(promise).to.be.revertedWithCustomError(edsd, "EnforcedPause");

    it("pause: only PAUSER_ROLE (not even the admin); emits Paused; cannot pause twice", async function () {
      const { edsd, admin, controller, redeemer, stranger, pauser, PAUSER_ROLE } = await loadFixture(busy);
      for (const caller of [admin, controller, redeemer, stranger]) {
        await expect(edsd.connect(caller).pause())
          .to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount")
          .withArgs(caller.address, PAUSER_ROLE);
      }
      expect(await edsd.paused()).to.equal(false);
      await expect(edsd.connect(pauser).pause()).to.emit(edsd, "Paused").withArgs(pauser.address);
      expect(await edsd.paused()).to.equal(true);
      await expectPaused(edsd, edsd.connect(pauser).pause());
    });

    it("unpause: only the default admin (the pauser cannot); emits Unpaused; cannot unpause twice", async function () {
      const { edsd, admin, controller, redeemer, stranger, pauser, DEFAULT_ADMIN_ROLE } = await loadFixture(paused);
      for (const caller of [pauser, controller, redeemer, stranger]) {
        await expect(edsd.connect(caller).unpause())
          .to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount")
          .withArgs(caller.address, DEFAULT_ADMIN_ROLE);
      }
      expect(await edsd.paused()).to.equal(true);
      await expect(edsd.connect(admin).unpause()).to.emit(edsd, "Unpaused").withArgs(admin.address);
      expect(await edsd.paused()).to.equal(false);
      await expect(edsd.connect(admin).unpause()).to.be.revertedWithCustomError(edsd, "ExpectedPause");
    });

    it("the admin can take the pauser's key away and name another", async function () {
      const { edsd, admin, pauser, stranger, PAUSER_ROLE } = await loadFixture(busy);
      await edsd.connect(admin).revokeRole(PAUSER_ROLE, pauser.address);
      await expect(edsd.connect(pauser).pause())
        .to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount");
      await edsd.connect(admin).grantRole(PAUSER_ROLE, stranger.address);
      await edsd.connect(stranger).pause();
      expect(await edsd.paused()).to.equal(true);
    });

    describe("blocked while paused, working again after unpause", function () {
      it("transfer", async function () {
        const { edsd, admin, supplier, other } = await loadFixture(paused);
        const before = await edsd.balanceOf(other.address);
        await expectPaused(edsd, edsd.connect(supplier).transfer(other.address, U(1)));
        // a zero-value transfer is a movement too
        await expectPaused(edsd, edsd.connect(supplier).transfer(other.address, 0));
        expect(await edsd.balanceOf(other.address)).to.equal(before);
        await edsd.connect(admin).unpause();
        await edsd.connect(supplier).transfer(other.address, U(1));
        expect(await edsd.balanceOf(other.address)).to.equal(before + U(1));
      });

      it("transferFrom", async function () {
        const { edsd, admin, other, stranger } = await loadFixture(paused);
        await expectPaused(edsd, edsd.connect(stranger).transferFrom(other.address, stranger.address, U(30)));
        expect(await edsd.balanceOf(stranger.address)).to.equal(0n);
        expect(await edsd.allowance(other.address, stranger.address)).to.equal(U(30));
        await edsd.connect(admin).unpause();
        await edsd.connect(stranger).transferFrom(other.address, stranger.address, U(30));
        expect(await edsd.balanceOf(stranger.address)).to.equal(U(30));
      });

      it("mintLocked", async function () {
        const { edsd, admin, controller, supplier } = await loadFixture(paused);
        const supply = await edsd.totalSupply();
        await expectPaused(edsd, edsd.connect(controller).mintLocked(supplier.address, id("L9"), U(10), id("PAY9")));
        expect(await edsd.totalSupply()).to.equal(supply);
        expect((await lockOf(edsd, id("L9"))).state).to.equal(LockState.NONE);
        await edsd.connect(admin).unpause();
        await edsd.connect(controller).mintLocked(supplier.address, id("L9"), U(10), id("PAY9"));
        expect((await lockOf(edsd, id("L9"))).state).to.equal(LockState.LOCKED);
      });

      it("release, with fees", async function () {
        const { edsd, admin, controller, supplier, treasury } = await loadFixture(paused);
        const locked = await edsd.lockedOf(supplier.address);
        await expectPaused(edsd, edsd.connect(controller).release(id("L1"), [treasury.address], [U(5)]));
        expect((await lockOf(edsd, id("L1"))).state).to.equal(LockState.LOCKED);
        expect(await edsd.lockedOf(supplier.address)).to.equal(locked);
        expect(await edsd.balanceOf(treasury.address)).to.equal(0n);
        await edsd.connect(admin).unpause();
        await edsd.connect(controller).release(id("L1"), [treasury.address], [U(5)]);
        expect(await edsd.balanceOf(treasury.address)).to.equal(U(5));
      });

      it("release, without fees (no token moves, the lock would still open)", async function () {
        const { edsd, admin, controller, supplier } = await loadFixture(paused);
        await expectPaused(edsd, edsd.connect(controller).release(id("L1"), [], []));
        expect((await lockOf(edsd, id("L1"))).state).to.equal(LockState.LOCKED);
        expect(await edsd.lockedOf(supplier.address)).to.equal(U(1000));
        await edsd.connect(admin).unpause();
        await edsd.connect(controller).release(id("L1"), [], []);
        expect(await edsd.lockedOf(supplier.address)).to.equal(0n);
      });

      it("requestRedemption", async function () {
        const { edsd, admin, supplier } = await loadFixture(paused);
        const pending = await edsd.pendingRedemptions();
        await expectPaused(edsd, edsd.connect(supplier).requestRedemption(U(10), id("PAYOUT3")));
        expect(await edsd.pendingRedemptions()).to.equal(pending);
        expect(await edsd.redemptionCount()).to.equal(2n);
        await edsd.connect(admin).unpause();
        await edsd.connect(supplier).requestRedemption(U(10), id("PAYOUT3"));
        expect(await edsd.redemptionCount()).to.equal(3n);
      });

      it("settleRedemption", async function () {
        const { edsd, admin, redeemer } = await loadFixture(paused);
        const supply = await edsd.totalSupply();
        await expectPaused(edsd, edsd.connect(redeemer).settleRedemption(1));
        expect((await edsd.getRedemption(1)).state).to.equal(RedemptionState.PENDING);
        expect(await edsd.totalSupply()).to.equal(supply);
        await edsd.connect(admin).unpause();
        await edsd.connect(redeemer).settleRedemption(1);
        expect((await edsd.getRedemption(1)).state).to.equal(RedemptionState.SETTLED);
        expect(await edsd.totalSupply()).to.equal(supply - U(100));
      });
    });

    describe("still available while paused", function () {
      it("reclaim burns a locked balance", async function () {
        const { edsd, controller, supplier } = await loadFixture(paused);
        const supply = await edsd.totalSupply();
        const balance = await edsd.balanceOf(supplier.address);
        const tx = edsd.connect(controller).reclaim(id("L1"), id("REFUND"));
        await expect(tx).to.emit(edsd, "Reclaimed").withArgs(id("L1"), supplier.address, U(1000), id("REFUND"), CONTROLLER);
        await expect(tx).to.emit(edsd, "Transfer").withArgs(supplier.address, ZERO_ADDR, U(1000));
        expect(await edsd.paused()).to.equal(true);
        expect((await lockOf(edsd, id("L1"))).state).to.equal(LockState.RECLAIMED);
        expect(await edsd.totalSupply()).to.equal(supply - U(1000));
        expect(await edsd.balanceOf(supplier.address)).to.equal(balance - U(1000));
        expect(await edsd.lockedOf(supplier.address)).to.equal(0n);
        expect(await edsd.totalLocked()).to.equal(0n);
        expect(await edsd.totalReclaimed()).to.equal(U(1000));
      });

      it("reclaim keeps its own rules: role, reference, lock state", async function () {
        const { edsd, controller, stranger, CONTROLLER_ROLE } = await loadFixture(paused);
        await expect(edsd.connect(stranger).reclaim(id("L1"), id("REFUND")))
          .to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount")
          .withArgs(stranger.address, CONTROLLER_ROLE);
        await expect(edsd.connect(controller).reclaim(id("L1"), ZERO32))
          .to.be.revertedWithCustomError(edsd, "ZeroReference");
        await expect(edsd.connect(controller).reclaim(id("L0"), id("REFUND")))
          .to.be.revertedWithCustomError(edsd, "LockNotLocked");
        await edsd.connect(controller).reclaim(id("L1"), id("REFUND"));
        await expect(edsd.connect(controller).reclaim(id("L1"), id("REFUND")))
          .to.be.revertedWithCustomError(edsd, "LockNotLocked");
      });

      it("rejectRedemption returns escrowed tokens to their holder", async function () {
        const { edsd, redeemer, supplier } = await loadFixture(paused);
        const self = await edsd.getAddress();
        const balance = await edsd.balanceOf(supplier.address);
        const tx = edsd.connect(redeemer).rejectRedemption(1, "incident");
        await expect(tx).to.emit(edsd, "RedemptionRejected").withArgs(1, supplier.address, U(100), "incident");
        await expect(tx).to.emit(edsd, "Transfer").withArgs(self, supplier.address, U(100));
        expect(await edsd.paused()).to.equal(true);
        expect((await edsd.getRedemption(1)).state).to.equal(RedemptionState.REJECTED);
        expect(await edsd.balanceOf(supplier.address)).to.equal(balance + U(100));
        expect(await edsd.balanceOf(self)).to.equal(U(50));
        expect(await edsd.pendingRedemptions()).to.equal(U(50));
      });

      it("rejectRedemption keeps its own rules: role and state", async function () {
        const { edsd, redeemer, stranger, REDEEMER_ROLE } = await loadFixture(paused);
        await expect(edsd.connect(stranger).rejectRedemption(1, "x"))
          .to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount")
          .withArgs(stranger.address, REDEEMER_ROLE);
        await edsd.connect(redeemer).rejectRedemption(1, "incident");
        await expect(edsd.connect(redeemer).rejectRedemption(1, "again"))
          .to.be.revertedWithCustomError(edsd, "RedemptionNotPending");
        await expect(edsd.connect(redeemer).rejectRedemption(99, "unknown"))
          .to.be.revertedWithCustomError(edsd, "RedemptionNotPending");
      });

      it("the two exceptions open nothing else: what they returned or unlocked still cannot move", async function () {
        const { edsd, controller, redeemer, supplier, other, stranger } = await loadFixture(paused);
        await edsd.connect(redeemer).rejectRedemption(1, "incident");
        await edsd.connect(controller).reclaim(id("L1"), id("REFUND"));
        // every ordinary path is still shut, in the same transaction order an attacker would try
        await expectPaused(edsd, edsd.connect(supplier).transfer(other.address, U(100)));
        await expectPaused(edsd, edsd.connect(stranger).transferFrom(other.address, stranger.address, U(1)));
        await expectPaused(edsd, edsd.connect(supplier).requestRedemption(U(100), id("PAYOUT4")));
        await expectPaused(edsd, edsd.connect(redeemer).settleRedemption(2));
        await expectPaused(edsd, edsd.connect(controller).mintLocked(supplier.address, id("LX"), U(1), id("PAYX")));
        // invariants
        expect(await edsd.balanceOf(await edsd.getAddress())).to.equal(await edsd.pendingRedemptions());
        expect(await edsd.totalLocked()).to.equal(0n);
      });

      it("approvals, role administration and views", async function () {
        const { edsd, admin, supplier, other, stranger, CONTROLLER_ROLE } = await loadFixture(paused);
        await edsd.connect(supplier).approve(other.address, U(7));
        expect(await edsd.allowance(supplier.address, other.address)).to.equal(U(7));
        await edsd.connect(admin).grantRole(CONTROLLER_ROLE, stranger.address);
        await edsd.connect(admin).setHolderVerifier(await edsd.getAddress());
        expect(await edsd.lockedOf(supplier.address)).to.equal(U(1000));
        expect(await edsd.freeBalanceOf(supplier.address)).to.equal(U(500 - 150 - 30));
      });
    });

    it("reclaim and rejectRedemption behave exactly the same when not paused", async function () {
      const { edsd, controller, redeemer, supplier } = await loadFixture(busy);
      const balance = await edsd.balanceOf(supplier.address);
      await expect(edsd.connect(controller).reclaim(id("L1"), id("REFUND")))
        .to.emit(edsd, "Transfer").withArgs(supplier.address, ZERO_ADDR, U(1000));
      await expect(edsd.connect(redeemer).rejectRedemption(1, "no"))
        .to.emit(edsd, "Transfer").withArgs(await edsd.getAddress(), supplier.address, U(100));
      expect(await edsd.balanceOf(supplier.address)).to.equal(balance - U(1000) + U(100));
    });
  });

  // ════════════════════════════════════════════════════════════════════════════
  describe("randomised invariant test", function () {
    // mulberry32: small deterministic PRNG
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

    for (const seed of [0xed5d, 20261130]) {
      it(`holds the invariants over 300 random operations (seed ${seed})`, async function () {
        this.timeout(300000);
        const { edsd, controller, redeemer } = await loadFixture(deploy);
        const self = await edsd.getAddress();
        const signers = await ethers.getSigners();
        const holders = signers.slice(8, 13); // 5 holders
        const feeSinks = signers.slice(13, 15); // treasury-like, never hold locks
        const everyone = [...holders, ...feeSinks];
        // USDvf is closed (D-30): every account of this run may receive.
        await edsd.connect((await ethers.getSigners())[0]).admitParticipants(everyone.map((x) => x.address));

        const rand = prng(seed);
        const randInt = (n) => Math.floor(rand() * n); // 0..n-1
        const pick = (arr) => arr[randInt(arr.length)];
        // 1..max (bigint), max >= 1
        const randAmount = (max) => 1n + (BigInt(Math.floor(rand() * 1e9)) * max) / 1000000000n;

        // ── model ──
        const bal = new Map(everyone.map((s) => [s.address, 0n]));
        bal.set(self, 0n);
        const locked = new Map(everyone.map((s) => [s.address, 0n]));
        const locks = []; // { id, holder, amount, state }
        const redemptions = []; // { id, holder, amount, state }
        let supply = 0n, redeemed = 0n, reclaimed = 0n, pending = 0n;
        const counts = { mint: 0, release: 0, reclaim: 0, transfer: 0, request: 0, settle: 0, reject: 0, blocked: 0, toSelfBlocked: 0 };

        const free = (addr) => bal.get(addr) - locked.get(addr);
        const move = (from, to, amt) => {
          bal.set(from, bal.get(from) - amt);
          bal.set(to, bal.get(to) + amt);
        };

        async function doMint() {
          const h = pick(holders);
          const amount = randAmount(U(50000));
          const lockId = id(`lock-${seed}-${locks.length}`);
          await edsd.connect(controller).mintLocked(h.address, lockId, amount, id(`pay-${locks.length}`));
          locks.push({ id: lockId, holder: h.address, amount, state: "LOCKED" });
          bal.set(h.address, bal.get(h.address) + amount);
          locked.set(h.address, locked.get(h.address) + amount);
          supply += amount;
          counts.mint++;
        }

        async function step() {
          const op = randInt(100);
          const lockedLocks = locks.filter((l) => l.state === "LOCKED");
          const pendingReds = redemptions.filter((r) => r.state === "PENDING");
          const withFree = everyone.filter((s) => free(s.address) > 0n);
          const withLocked = holders.filter((s) => locked.get(s.address) > 0n);

          if (op < 18) return doMint();

          if (op < 34 && lockedLocks.length) {
            const l = pick(lockedLocks);
            const nFees = randInt(3);
            const recipients = [], amounts = [];
            const exact = rand() < 0.1; // sometimes fees == amount
            let budget = exact ? l.amount : l.amount / 50n;
            for (let i = 0; i < nFees; i++) {
              let fee;
              if (exact && i === nFees - 1) fee = budget;
              else if (budget === 0n || rand() < 0.2) fee = 0n; // zero fees are skipped by the contract
              else fee = randAmount(budget);
              recipients.push(pick(everyone.filter((s) => s.address !== l.holder)).address);
              amounts.push(fee);
              budget -= fee;
            }
            // A fee recipient equal to the holder is refused, whatever else is in the list.
            if (nFees > 0 && rand() < 0.3) {
              const bad = [...recipients];
              bad[randInt(nFees)] = l.holder;
              await expect(edsd.connect(controller).release(l.id, bad, amounts))
                .to.be.revertedWithCustomError(edsd, "FeeRecipientIsHolder").withArgs(l.holder);
            }
            const net = await edsd.connect(controller).release.staticCall(l.id, recipients, amounts);
            await edsd.connect(controller).release(l.id, recipients, amounts);
            l.state = "RELEASED";
            locked.set(l.holder, locked.get(l.holder) - l.amount);
            let feeTotal = 0n;
            recipients.forEach((r, i) => { move(l.holder, r, amounts[i]); feeTotal += amounts[i]; });
            expect(net).to.equal(l.amount - feeTotal);
            counts.release++;
            return;
          }

          if (op < 44 && lockedLocks.length) {
            const l = pick(lockedLocks);
            await edsd.connect(controller).reclaim(l.id, id("refund"));
            l.state = "RECLAIMED";
            locked.set(l.holder, locked.get(l.holder) - l.amount);
            bal.set(l.holder, bal.get(l.holder) - l.amount);
            supply -= l.amount;
            reclaimed += l.amount;
            counts.reclaim++;
            return;
          }

          if (op < 64 && withFree.length) {
            const from = pick(withFree);
            const to = pick(everyone);
            const f = free(from.address);
            const amount = rand() < 0.25 ? f : randAmount(f); // often the exact boundary
            // the token contract is never a valid recipient, by either route (uses no randomness)
            await expect(edsd.connect(from).transfer(self, amount))
              .to.be.revertedWithCustomError(edsd, "InvalidRecipient").withArgs(self);
            await edsd.connect(from).approve(to.address, amount);
            await expect(edsd.connect(to).transferFrom(from.address, self, amount))
              .to.be.revertedWithCustomError(edsd, "InvalidRecipient").withArgs(self);
            await edsd.connect(from).approve(to.address, 0);
            counts.toSelfBlocked++;
            if (rand() < 0.3) {
              await edsd.connect(from).approve(to.address, amount);
              await edsd.connect(to).transferFrom(from.address, to.address, amount);
            } else {
              await edsd.connect(from).transfer(to.address, amount);
            }
            move(from.address, to.address, amount);
            counts.transfer++;
            return;
          }

          if (op < 76 && withFree.length) {
            const h = pick(withFree);
            const f = free(h.address);
            const amount = rand() < 0.25 ? f : randAmount(f);
            await edsd.connect(h).requestRedemption(amount, id("payout"));
            redemptions.push({ id: redemptions.length + 1, holder: h.address, amount, state: "PENDING" });
            move(h.address, self, amount);
            pending += amount;
            counts.request++;
            return;
          }

          if (op < 84 && pendingReds.length) {
            const r = pick(pendingReds);
            await edsd.connect(redeemer).settleRedemption(r.id);
            r.state = "SETTLED";
            bal.set(self, bal.get(self) - r.amount);
            supply -= r.amount;
            pending -= r.amount;
            redeemed += r.amount;
            counts.settle++;
            return;
          }

          if (op < 90 && pendingReds.length) {
            const r = pick(pendingReds);
            await edsd.connect(redeemer).rejectRedemption(r.id, "rejected");
            r.state = "REJECTED";
            move(self, r.holder, r.amount);
            pending -= r.amount;
            counts.reject++;
            return;
          }

          if (withLocked.length) {
            // an attempt to move one unit more than the free balance must fail, by every route
            const h = pick(withLocked);
            const tooMuch = free(h.address) + 1n;
            const to = pick(everyone);
            await expect(edsd.connect(h).transfer(to.address, tooMuch))
              .to.be.revertedWithCustomError(edsd, "InsufficientFreeBalance");
            await edsd.connect(h).approve(to.address, tooMuch);
            await expect(edsd.connect(to).transferFrom(h.address, to.address, tooMuch))
              .to.be.revertedWithCustomError(edsd, "InsufficientFreeBalance");
            await edsd.connect(h).approve(to.address, 0);
            await expect(edsd.connect(h).requestRedemption(tooMuch, id("payout")))
              .to.be.revertedWithCustomError(edsd, "InsufficientFreeBalance");
            counts.blocked++;
            return;
          }

          return doMint();
        }

        async function check(stepNo) {
          const where = `seed ${seed}, step ${stepNo}`;
          const sumLocked = locks.filter((l) => l.state === "LOCKED").reduce((a, l) => a + l.amount, 0n);
          const totalLocked = await edsd.totalLocked();
          const totalSupply = await edsd.totalSupply();

          // the invariants, read from the chain
          let sumLockedOf = 0n, sumBalances = 0n;
          for (const s of everyone) {
            const b = await edsd.balanceOf(s.address);
            const l = await edsd.lockedOf(s.address);
            expect(b >= l, `balanceOf >= lockedOf for ${s.address} (${where})`).to.equal(true);
            expect(await edsd.freeBalanceOf(s.address), where).to.equal(b - l);
            // and against the model
            expect(b, `balance of ${s.address} (${where})`).to.equal(bal.get(s.address));
            expect(l, `locked of ${s.address} (${where})`).to.equal(locked.get(s.address));
            sumLockedOf += l;
            sumBalances += b;
          }
          const selfBal = await edsd.balanceOf(self);
          expect(totalLocked, `totalLocked == sum of LOCKED locks (${where})`).to.equal(sumLocked);
          expect(totalLocked, `totalLocked == sum of lockedOf (${where})`).to.equal(sumLockedOf);
          expect(totalLocked <= totalSupply, `totalLocked <= totalSupply (${where})`).to.equal(true);
          expect(totalSupply, `totalSupply (${where})`).to.equal(supply);
          expect(sumBalances + selfBal, `sum of balances == totalSupply (${where})`).to.equal(totalSupply);
          expect(await edsd.lockedOf(self), where).to.equal(0n);
          expect(await edsd.pendingRedemptions(), `pendingRedemptions (${where})`).to.equal(pending);
          expect(selfBal, `escrow balance (${where})`).to.equal(pending);
          expect(await edsd.totalRedeemed(), where).to.equal(redeemed);
          expect(await edsd.totalReclaimed(), where).to.equal(reclaimed);
        }

        for (let i = 0; i < 300; i++) {
          await step();
          await check(i);
        }

        // every kind of operation must actually have been exercised
        for (const [name, n] of Object.entries(counts)) {
          expect(n, `operation '${name}' was never executed`).to.be.greaterThan(0);
        }
        // on-chain lock states agree with the model at the end
        const stateNo = { LOCKED: LockState.LOCKED, RELEASED: LockState.RELEASED, RECLAIMED: LockState.RECLAIMED };
        for (const l of locks) {
          expect((await lockOf(edsd, l.id)).state).to.equal(stateNo[l.state]);
        }
      });
    }
  });
});
