// Part A — EDSD to Ethereum through the canonical StandardBridge.
// EDSD and the bridge logic are the real code paths (MockStandardBridge is a port of the OP
// Stack StandardBridge, MockCrossDomainMessenger of the messenger); L1EDSD is the contract
// under test.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const G = { gasLimit: 3_000_000 };
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const { id, u, GAS, ADMIN_DELAY, IFACE, interfaceId, deployBridgeFixture } = require("./_fixture");

describe("bridge / L1EDSD (EDSD on Ethereum)", function () {
  /// alice holds 1,000 free and 500 locked EDSD on L2.
  async function withFunds() {
    const f = await deployBridgeFixture();
    await f.mintFree(f.alice, u(1000));
    f.aliceLock = await f.mintLocked(f.alice, u(500));
    return f;
  }
  /// …and has bridged 400 to Ethereum (delivered).
  async function withBridged() {
    const f = await withFunds();
    await f.relayToL1(await f.edsdOut(f.alice, u(400)));
    return f;
  }
  const escrow = (f) => f.l2Bridge.deposits(f.addr.edsd, f.addr.l1Edsd);

  describe("the token", function () {
    it("has 6 decimals, the given name and symbol, and names the bridge and the L2 token", async function () {
      const f = await loadFixture(deployBridgeFixture);
      expect(await f.l1Edsd.decimals()).to.equal(6);
      expect(await f.l1Edsd.decimals()).to.equal(await f.edsd.decimals());
      expect(await f.l1Edsd.name()).to.equal("USD Verified (bridged)");
      expect(await f.l1Edsd.symbol()).to.equal("USDvf");
      expect(await f.l1Edsd.remoteToken()).to.equal(f.addr.edsd);
      expect(await f.l1Edsd.REMOTE_TOKEN()).to.equal(f.addr.edsd);
      expect(await f.l1Edsd.bridge()).to.equal(f.addr.l1Bridge);
      expect(await f.l1Edsd.BRIDGE()).to.equal(f.addr.l1Bridge);
      expect(await f.l1Edsd.totalSupply()).to.equal(0);
    });

    it("ERC-165: IOptimismMintableERC20 yes, ILegacyMintableERC20 no (what the bridge asks)", async function () {
      const f = await loadFixture(deployBridgeFixture);
      // The ids the real bridge uses, recomputed from the function signatures.
      expect(interfaceId(["remoteToken()", "bridge()", "mint(address,uint256)", "burn(address,uint256)"])).to.equal(IFACE.OPTIMISM_MINTABLE);
      expect(interfaceId(["l1Token()", "mint(address,uint256)", "burn(address,uint256)"])).to.equal(IFACE.LEGACY_MINTABLE);
      expect(await f.l1Edsd.supportsInterface(IFACE.ERC165)).to.equal(true);
      expect(await f.l1Edsd.supportsInterface(IFACE.OPTIMISM_MINTABLE)).to.equal(true);
      expect(await f.l1Edsd.supportsInterface(IFACE.LEGACY_MINTABLE)).to.equal(false);
      expect(await f.l1Edsd.supportsInterface(IFACE.INVALID)).to.equal(false);
      expect(await f.l1Edsd.supportsInterface(interfaceId([
        "hasRole(bytes32,address)", "getRoleAdmin(bytes32)", "grantRole(bytes32,address)",
        "revokeRole(bytes32,address)", "renounceRole(bytes32,address)",
      ]))).to.equal(true); // IAccessControl
    });

    it("EDSD itself answers no to both: the L2 bridge escrows it instead of burning it", async function () {
      const f = await loadFixture(deployBridgeFixture);
      expect(await f.edsd.supportsInterface(IFACE.ERC165)).to.equal(true);
      expect(await f.edsd.supportsInterface(IFACE.OPTIMISM_MINTABLE)).to.equal(false);
      expect(await f.edsd.supportsInterface(IFACE.LEGACY_MINTABLE)).to.equal(false);
    });

    it("constructor rejects zero addresses, a bridge without code, empty strings, a zero admin", async function () {
      const f = await loadFixture(deployBridgeFixture);
      const F = await ethers.getContractFactory("L1EDSD");
      const ok = [f.addr.l1Bridge, f.addr.edsd, "USD Verified (bridged)", "USDvf", f.admin.address, ADMIN_DELAY];
      const but = (i, v) => ok.map((x, j) => (j === i ? v : x));
      await expect(F.deploy(...but(0, ethers.ZeroAddress))).to.be.revertedWithCustomError(F, "ZeroAddress");
      await expect(F.deploy(...but(1, ethers.ZeroAddress))).to.be.revertedWithCustomError(F, "ZeroAddress");
      await expect(F.deploy(...but(0, f.stranger.address))).to.be.revertedWithCustomError(F, "NotAContract").withArgs(f.stranger.address);
      await expect(F.deploy(...but(2, ""))).to.be.revertedWithCustomError(F, "EmptyString");
      await expect(F.deploy(...but(3, ""))).to.be.revertedWithCustomError(F, "EmptyString");
      await expect(F.deploy(...but(4, ethers.ZeroAddress))).to.be.revertedWithCustomError(F, "AccessControlInvalidDefaultAdmin");
      await (await F.deploy(...ok)).waitForDeployment();
    });

    it("only the bridge mints and burns — not the admin, not the guardian, not a holder", async function () {
      const f = await loadFixture(withBridged);
      for (const who of [f.admin, f.guardian, f.alice, f.stranger]) {
        await expect(f.l1Edsd.connect(who).mint(who.address, 1)).to.be.revertedWithCustomError(f.l1Edsd, "OnlyBridge").withArgs(who.address);
        await expect(f.l1Edsd.connect(who).burn(f.alice.address, 1)).to.be.revertedWithCustomError(f.l1Edsd, "OnlyBridge").withArgs(who.address);
      }
      expect(await f.l1Edsd.totalSupply()).to.equal(u(400));
    });

    it("is an ordinary ERC-20 on L1: transfer, approve, transferFrom", async function () {
      const f = await loadFixture(withBridged);
      await f.l1Edsd.connect(f.alice).transfer(f.bob.address, u(100));
      await f.l1Edsd.connect(f.bob).approve(f.carol.address, u(60));
      await f.l1Edsd.connect(f.carol).transferFrom(f.bob.address, f.carol.address, u(60));
      expect(await f.l1Edsd.balanceOf(f.alice.address)).to.equal(u(300));
      expect(await f.l1Edsd.balanceOf(f.bob.address)).to.equal(u(40));
      expect(await f.l1Edsd.balanceOf(f.carol.address)).to.equal(u(60));
      expect(await f.l1Edsd.totalSupply()).to.equal(u(400));
    });
  });

  describe("administration and pause", function () {
    it("guardian pauses, only the admin unpauses; nobody else does either", async function () {
      const f = await loadFixture(withBridged);
      const PAUSER = await f.l1Edsd.PAUSER_ROLE();
      const ADMIN = await f.l1Edsd.DEFAULT_ADMIN_ROLE();
      expect(PAUSER).to.equal(id("PAUSER_ROLE"));
      for (const who of [f.admin, f.alice, f.stranger]) {
        await expect(f.l1Edsd.connect(who).pause()).to.be.revertedWithCustomError(f.l1Edsd, "AccessControlUnauthorizedAccount").withArgs(who.address, PAUSER);
      }
      await expect(f.l1Edsd.connect(f.guardian).pause()).to.emit(f.l1Edsd, "Paused").withArgs(f.guardian.address);
      await expect(f.l1Edsd.connect(f.guardian).pause()).to.be.revertedWithCustomError(f.l1Edsd, "EnforcedPause");
      for (const who of [f.guardian, f.alice, f.stranger]) {
        await expect(f.l1Edsd.connect(who).unpause()).to.be.revertedWithCustomError(f.l1Edsd, "AccessControlUnauthorizedAccount").withArgs(who.address, ADMIN);
      }
      await expect(f.l1Edsd.connect(f.admin).unpause()).to.emit(f.l1Edsd, "Unpaused").withArgs(f.admin.address);
      await expect(f.l1Edsd.connect(f.admin).unpause()).to.be.revertedWithCustomError(f.l1Edsd, "ExpectedPause");
    });

    it("while paused nothing moves: transfer, transferFrom; approvals still work", async function () {
      const f = await loadFixture(withBridged);
      await f.l1Edsd.connect(f.alice).approve(f.bob.address, u(10));
      await f.l1Edsd.connect(f.guardian).pause();
      await expect(f.l1Edsd.connect(f.alice).transfer(f.bob.address, 1)).to.be.revertedWithCustomError(f.l1Edsd, "EnforcedPause");
      await expect(f.l1Edsd.connect(f.bob).transferFrom(f.alice.address, f.bob.address, 1)).to.be.revertedWithCustomError(f.l1Edsd, "EnforcedPause");
      await f.l1Edsd.connect(f.alice).approve(f.bob.address, u(20));
      await f.l1Edsd.connect(f.admin).unpause();
      await f.l1Edsd.connect(f.alice).transfer(f.bob.address, 1);
    });

    it("the admin cannot be renounced or handed to zero; a real handover takes two steps and the delay", async function () {
      const f = await loadFixture(deployBridgeFixture);
      const ADMIN = await f.l1Edsd.DEFAULT_ADMIN_ROLE();
      expect(await f.l1Edsd.defaultAdmin()).to.equal(f.admin.address);
      expect(await f.l1Edsd.defaultAdminDelay()).to.equal(ADMIN_DELAY);
      await expect(f.l1Edsd.connect(f.admin).beginDefaultAdminTransfer(ethers.ZeroAddress)).to.be.revertedWithCustomError(f.l1Edsd, "DefaultAdminRequired");
      await expect(f.l1Edsd.connect(f.admin).renounceRole(ADMIN, f.admin.address)).to.be.revertedWithCustomError(f.l1Edsd, "DefaultAdminRequired");
      await expect(f.l1Edsd.connect(f.admin).grantRole(ADMIN, f.stranger.address)).to.be.revertedWithCustomError(f.l1Edsd, "AccessControlEnforcedDefaultAdminRules");
      await expect(f.l1Edsd.connect(f.stranger).grantRole(await f.l1Edsd.PAUSER_ROLE(), f.stranger.address)).to.be.revertedWithCustomError(f.l1Edsd, "AccessControlUnauthorizedAccount");

      await f.l1Edsd.connect(f.admin).beginDefaultAdminTransfer(f.newAdmin.address);
      await expect(f.l1Edsd.connect(f.newAdmin).acceptDefaultAdminTransfer()).to.be.revertedWithCustomError(f.l1Edsd, "AccessControlEnforcedDefaultAdminDelay");
      await time.increase(ADMIN_DELAY + 1);
      await f.l1Edsd.connect(f.newAdmin).acceptDefaultAdminTransfer();
      expect(await f.l1Edsd.defaultAdmin()).to.equal(f.newAdmin.address);
      // The new admin revokes the guardian; the old admin has no power left.
      await f.l1Edsd.connect(f.newAdmin).revokeRole(await f.l1Edsd.PAUSER_ROLE(), f.guardian.address);
      await expect(f.l1Edsd.connect(f.guardian).pause()).to.be.revertedWithCustomError(f.l1Edsd, "AccessControlUnauthorizedAccount");
      await expect(f.l1Edsd.connect(f.admin).unpause()).to.be.revertedWithCustomError(f.l1Edsd, "AccessControlUnauthorizedAccount");
    });
  });

  describe("L2 → L1 (bridging out)", function () {
    it("free EDSD is escrowed by the L2 bridge and minted 1:1 on L1 when the withdrawal is finalized", async function () {
      const f = await loadFixture(withFunds);
      const supplyBefore = await f.edsd.totalSupply();
      await f.edsd.connect(f.alice).approve(f.addr.l2Bridge, u(400));
      const tx = await f.l2Bridge.connect(f.alice).bridgeERC20To(f.addr.edsd, f.addr.l1Edsd, f.bob.address, u(400), GAS, "0x1234");
      await expect(tx).to.emit(f.edsd, "Transfer").withArgs(f.alice.address, f.addr.l2Bridge, u(400));
      await expect(tx).to.emit(f.l2Bridge, "ERC20BridgeInitiated").withArgs(f.addr.edsd, f.addr.l1Edsd, f.alice.address, f.bob.address, u(400), "0x1234");
      // On L2: escrowed, nothing burned, total supply unchanged.
      expect(await f.edsd.balanceOf(f.alice.address)).to.equal(u(1100));
      expect(await f.edsd.balanceOf(f.addr.l2Bridge)).to.equal(u(400));
      expect(await escrow(f)).to.equal(u(400));
      expect(await f.edsd.totalSupply()).to.equal(supplyBefore);
      expect(await f.l1Edsd.totalSupply()).to.equal(0); // nothing on L1 until finalized

      const relay = await f.relayToL1(0);
      await expect(relay).to.emit(f.l1Edsd, "Mint").withArgs(f.bob.address, u(400));
      await expect(relay).to.emit(f.l1Edsd, "Transfer").withArgs(ethers.ZeroAddress, f.bob.address, u(400));
      await expect(relay).to.emit(f.l1Bridge, "ERC20BridgeFinalized").withArgs(f.addr.l1Edsd, f.addr.edsd, f.alice.address, f.bob.address, u(400), "0x1234");
      expect(await f.l1Edsd.balanceOf(f.bob.address)).to.equal(u(400));
      expect(await f.l1Edsd.totalSupply()).to.equal(u(400));
      expect(await f.l1Edsd.totalSupply()).to.equal(await escrow(f));
      // A mintable token is not escrowed on its own side.
      expect(await f.l1Bridge.deposits(f.addr.l1Edsd, f.addr.edsd)).to.equal(0);
    });

    it("bridgeERC20 (to self) works from an EOA and is refused from a contract (onlyEOA)", async function () {
      const f = await loadFixture(withFunds);
      await f.edsd.connect(f.alice).approve(f.addr.l2Bridge, u(10));
      await f.l2Bridge.connect(f.alice).bridgeERC20(f.addr.edsd, f.addr.l1Edsd, u(10), GAS, "0x");
      await f.relayToL1(0);
      expect(await f.l1Edsd.balanceOf(f.alice.address)).to.equal(u(10));
      const caller = await (await ethers.getContractFactory("BridgeCaller")).deploy();
      const data = f.l2Bridge.interface.encodeFunctionData("bridgeERC20", [f.addr.edsd, f.addr.l1Edsd, 1, GAS, "0x"]);
      await expect(caller.call(f.addr.l2Bridge, data)).to.be.revertedWith("StandardBridge: function can only be called from an EOA");
    });

    it("a delivered withdrawal cannot be delivered twice", async function () {
      const f = await loadFixture(withBridged);
      await expect(f.relayToL1(0)).to.be.revertedWith("CrossDomainMessenger: message cannot be replayed");
      expect(await f.l1Edsd.totalSupply()).to.equal(u(400));
    });

    it("LOCKED EDSD cannot be bridged: an amount above the free balance reverts in EDSD", async function () {
      const f = await loadFixture(withFunds); // 1,000 free + 500 locked
      await f.edsd.connect(f.alice).approve(f.addr.l2Bridge, ethers.MaxUint256);
      const out = (amount) => f.l2Bridge.connect(f.alice).bridgeERC20To(f.addr.edsd, f.addr.l1Edsd, f.alice.address, amount, GAS, "0x");
      await expect(out(u(1500))).to.be.revertedWithCustomError(f.edsd, "InsufficientFreeBalance").withArgs(f.alice.address, u(1000), u(1500));
      await expect(out(u(1000) + 1n)).to.be.revertedWithCustomError(f.edsd, "InsufficientFreeBalance").withArgs(f.alice.address, u(1000), u(1000) + 1n);
      expect(await escrow(f)).to.equal(0);
      expect(await f.l2Messenger.sentCount()).to.equal(0);
      // Exactly the free balance goes; the locked part stays where it is.
      await out(u(1000));
      expect(await f.edsd.balanceOf(f.alice.address)).to.equal(u(500));
      expect(await f.edsd.lockedOf(f.alice.address)).to.equal(u(500));
      expect(await f.edsd.freeBalanceOf(f.alice.address)).to.equal(0);
      await expect(out(1)).to.be.revertedWithCustomError(f.edsd, "InsufficientFreeBalance").withArgs(f.alice.address, 0, 1);
    });

    it("a wallet holding only locked EDSD can bridge nothing; after release it can", async function () {
      const f = await loadFixture(deployBridgeFixture);
      const lockId = await f.mintLocked(f.bob, u(300));
      await f.edsd.connect(f.bob).approve(f.addr.l2Bridge, ethers.MaxUint256);
      const out = (amount) => f.l2Bridge.connect(f.bob).bridgeERC20(f.addr.edsd, f.addr.l1Edsd, amount, GAS, "0x");
      await expect(out(u(300))).to.be.revertedWithCustomError(f.edsd, "InsufficientFreeBalance").withArgs(f.bob.address, 0, u(300));
      await expect(out(1)).to.be.revertedWithCustomError(f.edsd, "InsufficientFreeBalance");
      await f.edsd.connect(f.minter).release(lockId, [], []);
      await out(u(300));
      expect(await escrow(f)).to.equal(u(300));
    });

    it("without an allowance to the bridge nothing moves", async function () {
      const f = await loadFixture(withFunds);
      await expect(f.l2Bridge.connect(f.alice).bridgeERC20(f.addr.edsd, f.addr.l1Edsd, u(1), GAS, "0x"))
        .to.be.revertedWithCustomError(f.edsd, "ERC20InsufficientAllowance");
    });

    it("EDSD paused: bridging out stops (the escrow transfer reverts)", async function () {
      const f = await loadFixture(withFunds);
      await f.edsd.connect(f.alice).approve(f.addr.l2Bridge, u(400));
      await f.edsd.connect(f.guardian).pause();
      await expect(f.l2Bridge.connect(f.alice).bridgeERC20(f.addr.edsd, f.addr.l1Edsd, u(400), GAS, "0x"))
        .to.be.revertedWithCustomError(f.edsd, "EnforcedPause");
      expect(await f.l2Messenger.sentCount()).to.equal(0);
      await f.edsd.connect(f.admin).unpause();
      await f.l2Bridge.connect(f.alice).bridgeERC20(f.addr.edsd, f.addr.l1Edsd, u(400), GAS, "0x");
    });

    it("EDSD paused AFTER the withdrawal was sent: it still finalizes on L1 (L1EDSD is a separate pause)", async function () {
      const f = await loadFixture(withFunds);
      const index = await f.edsdOut(f.alice, u(400));
      await f.edsd.connect(f.guardian).pause();
      await f.relayToL1(index);
      expect(await f.l1Edsd.balanceOf(f.alice.address)).to.equal(u(400));
    });

    it("L1EDSD paused when the withdrawal is finalized: the mint fails, the message is replayable, nothing is lost", async function () {
      const f = await loadFixture(withFunds);
      const index = await f.edsdOut(f.alice, u(400));
      await f.l1Edsd.connect(f.guardian).pause();

      await expect(f.relayToL1(index)).to.emit(f.l1Messenger, "FailedRelayedMessage").withArgs(index);
      expect(await f.l1Messenger.failedMessages(index)).to.equal(true);
      expect(await f.l1Messenger.successfulMessages(index)).to.equal(false);
      expect(await f.l1Edsd.totalSupply()).to.equal(0);
      expect(await escrow(f)).to.equal(u(400)); // the EDSD waits in the L2 escrow
      // The reason, seen by a strict relay: the token's pause.
      await expect(f.l1Messenger.relayStrict(index, G)).to.be.revertedWithCustomError(f.l1Edsd, "EnforcedPause");
      // Replaying while still paused fails again and stays replayable.
      await expect(f.relayToL1(index)).to.emit(f.l1Messenger, "FailedRelayedMessage").withArgs(index);

      await f.l1Edsd.connect(f.admin).unpause();
      // Anyone may replay.
      await expect(f.relayToL1(index, f.stranger)).to.emit(f.l1Messenger, "RelayedMessage").withArgs(index);
      expect(await f.l1Edsd.balanceOf(f.alice.address)).to.equal(u(400));
      expect(await f.l1Edsd.totalSupply()).to.equal(await escrow(f));
      await expect(f.relayToL1(index)).to.be.revertedWith("CrossDomainMessenger: message has already been relayed");
    });

    it("L1 bridge paused (SuperchainConfig): finalization fails 'StandardBridge: paused' and is replayable", async function () {
      const f = await loadFixture(withFunds);
      const index = await f.edsdOut(f.alice, u(400));
      await f.l1Bridge.setPaused(true);
      await expect(f.l1Messenger.relayStrict(index, G)).to.be.revertedWith("StandardBridge: paused");
      await expect(f.relayToL1(index)).to.emit(f.l1Messenger, "FailedRelayedMessage").withArgs(index);
      await f.l1Bridge.setPaused(false);
      await f.relayToL1(index);
      expect(await f.l1Edsd.balanceOf(f.alice.address)).to.equal(u(400));
    });

    it("L1 messenger / portal paused: the withdrawal cannot be finalized yet, and is not consumed", async function () {
      const f = await loadFixture(withFunds);
      const index = await f.edsdOut(f.alice, u(400));
      await f.l1Messenger.setPaused(true);
      await expect(f.relayToL1(index)).to.be.revertedWith("OptimismPortal: paused");
      expect(await f.l1Messenger.finalizedWithdrawals(index)).to.equal(false);
      await f.l1Messenger.setPaused(false);
      await f.relayToL1(index);
      expect(await f.l1Edsd.balanceOf(f.alice.address)).to.equal(u(400));
    });

    it("the legacy L2StandardBridge.withdraw / withdrawTo do not work for EDSD (no l1Token())", async function () {
      const f = await loadFixture(withFunds);
      await f.edsd.connect(f.alice).approve(f.addr.l2Bridge, u(10));
      await expect(f.l2Bridge.connect(f.alice).withdraw(f.addr.edsd, u(10), GAS, "0x")).to.be.reverted;
      await expect(f.l2Bridge.connect(f.alice).withdrawTo(f.addr.edsd, f.alice.address, u(10), GAS, "0x")).to.be.reverted;
      expect(await f.edsd.balanceOf(f.alice.address)).to.equal(u(1500));
    });

    it("HAZARD of the standard bridge: a wrong remote token on L2 strands the EDSD in the escrow for ever", async function () {
      const f = await loadFixture(withFunds);
      const wrong = f.stranger.address; // anything that is not L1EDSD
      await f.edsd.connect(f.alice).approve(f.addr.l2Bridge, u(50));
      await f.l2Bridge.connect(f.alice).bridgeERC20(f.addr.edsd, wrong, u(50), GAS, "0x");
      // Escrowed under another pair: it never touches the L1EDSD account.
      expect(await f.l2Bridge.deposits(f.addr.edsd, wrong)).to.equal(u(50));
      expect(await escrow(f)).to.equal(0);
      // On L1 the bridge has no such deposit to release: the message fails, now and on replay.
      await expect(f.relayToL1(0)).to.emit(f.l1Messenger, "FailedRelayedMessage");
      await expect(f.relayToL1(0)).to.emit(f.l1Messenger, "FailedRelayedMessage");
      expect(await f.l1Edsd.totalSupply()).to.equal(0);
      expect(await f.edsd.balanceOf(f.addr.l2Bridge)).to.equal(u(50));
    });

    it("another L1 token claiming EDSD as its remote has its own escrow account; L1EDSD is unaffected", async function () {
      const f = await loadFixture(withBridged); // 400 bridged to L1EDSD
      const other = await (await ethers.getContractFactory("L1EDSD")).connect(f.stranger)
        .deploy(f.addr.l1Bridge, f.addr.edsd, "Imitation", "EDSD", f.stranger.address, 0);
      const otherAddr = await other.getAddress();
      await f.edsd.connect(f.alice).approve(f.addr.l2Bridge, u(70));
      await f.l2Bridge.connect(f.alice).bridgeERC20(f.addr.edsd, otherAddr, u(70), GAS, "0x");
      await f.relayToL1(1);
      expect(await other.totalSupply()).to.equal(u(70));
      expect(await f.l2Bridge.deposits(f.addr.edsd, otherAddr)).to.equal(u(70));
      expect(await f.l1Edsd.totalSupply()).to.equal(u(400));
      expect(await escrow(f)).to.equal(u(400));
      // The bridge's EDSD balance is the sum of all pairs — the per-pair `deposits` is the figure to audit.
      expect(await f.edsd.balanceOf(f.addr.l2Bridge)).to.equal(u(470));
      // The imitation cannot be redeemed against L1EDSD's escrow.
      await expect(f.l1Bridge.connect(f.alice).bridgeERC20(otherAddr, f.addr.l1Edsd, 1, GAS, "0x"))
        .to.be.revertedWith("StandardBridge: wrong remote token for Optimism Mintable ERC20 local token");
    });
  });

  describe("L1 → L2 (bridging back)", function () {
    it("the L1 bridge burns L1EDSD without an allowance and the L2 bridge releases the escrowed EDSD", async function () {
      const f = await loadFixture(withBridged); // alice: 400 on L1, 600 free + 500 locked on L2
      const supplyBefore = await f.edsd.totalSupply();
      expect(await f.l1Edsd.allowance(f.alice.address, f.addr.l1Bridge)).to.equal(0);
      const tx = await f.l1Bridge.connect(f.alice).bridgeERC20To(f.addr.l1Edsd, f.addr.edsd, f.carol.address, u(150), GAS, "0x");
      await expect(tx).to.emit(f.l1Edsd, "Burn").withArgs(f.alice.address, u(150));
      expect(await f.l1Edsd.totalSupply()).to.equal(u(250));
      expect(await escrow(f)).to.equal(u(400)); // released only when the deposit lands on L2

      const relay = await f.relayToL2(0);
      await expect(relay).to.emit(f.edsd, "Transfer").withArgs(f.addr.l2Bridge, f.carol.address, u(150));
      expect(await f.edsd.balanceOf(f.carol.address)).to.equal(u(150));
      expect(await f.edsd.freeBalanceOf(f.carol.address)).to.equal(u(150));
      expect(await escrow(f)).to.equal(u(250));
      expect(await f.l1Edsd.totalSupply()).to.equal(await escrow(f));
      expect(await f.edsd.totalSupply()).to.equal(supplyBefore);
    });

    it("more than the L1 balance cannot be bridged back; a wrong L2 token is refused on L1", async function () {
      const f = await loadFixture(withBridged);
      await expect(f.l1Bridge.connect(f.alice).bridgeERC20(f.addr.l1Edsd, f.addr.edsd, u(401), GAS, "0x"))
        .to.be.revertedWithCustomError(f.l1Edsd, "ERC20InsufficientBalance");
      await expect(f.l1Bridge.connect(f.bob).bridgeERC20(f.addr.l1Edsd, f.addr.edsd, 1, GAS, "0x"))
        .to.be.revertedWithCustomError(f.l1Edsd, "ERC20InsufficientBalance");
      await expect(f.l1Bridge.connect(f.alice).bridgeERC20(f.addr.l1Edsd, f.stranger.address, 1, GAS, "0x"))
        .to.be.revertedWith("StandardBridge: wrong remote token for Optimism Mintable ERC20 local token");
      expect(await f.l1Edsd.totalSupply()).to.equal(u(400));
    });

    it("L1EDSD paused: bridging back stops on L1 (the burn reverts, nothing is sent)", async function () {
      const f = await loadFixture(withBridged);
      await f.l1Edsd.connect(f.guardian).pause();
      await expect(f.l1Bridge.connect(f.alice).bridgeERC20(f.addr.l1Edsd, f.addr.edsd, u(100), GAS, "0x"))
        .to.be.revertedWithCustomError(f.l1Edsd, "EnforcedPause");
      expect(await f.l1Messenger.sentCount()).to.equal(0);
      expect(await f.l1Edsd.totalSupply()).to.equal(u(400));
    });

    it("EDSD paused when the deposit lands on L2: it fails, stays replayable, and pays out after the unpause", async function () {
      const f = await loadFixture(withBridged);
      await f.edsd.connect(f.guardian).pause();
      // L1 does not know about the L2 pause: the burn goes through.
      const index = await f.edsdIn(f.alice, u(150));
      expect(await f.l1Edsd.totalSupply()).to.equal(u(250));

      await expect(f.relayToL2(index)).to.emit(f.l2Messenger, "FailedRelayedMessage").withArgs(index);
      expect(await f.l2Messenger.failedMessages(index)).to.equal(true);
      await expect(f.l2Messenger.relayStrict(index, G)).to.be.revertedWithCustomError(f.edsd, "EnforcedPause");
      // Nothing was paid, nothing was lost: the EDSD is still in the escrow, the bookkeeping untouched.
      expect(await f.edsd.balanceOf(f.alice.address)).to.equal(u(1100));
      expect(await f.edsd.balanceOf(f.addr.l2Bridge)).to.equal(u(400));
      expect(await escrow(f)).to.equal(u(400));
      // Still paused: a replay fails again.
      await expect(f.relayToL2(index)).to.emit(f.l2Messenger, "FailedRelayedMessage").withArgs(index);

      await f.edsd.connect(f.admin).unpause();
      await expect(f.relayToL2(index, f.stranger)).to.emit(f.l2Messenger, "RelayedMessage").withArgs(index);
      expect(await f.edsd.balanceOf(f.alice.address)).to.equal(u(1250));
      expect(await escrow(f)).to.equal(u(250));
      expect(await f.l1Edsd.totalSupply()).to.equal(await escrow(f));
      // Once only.
      await expect(f.relayToL2(index)).to.be.revertedWith("CrossDomainMessenger: message has already been relayed");
      expect(await f.edsd.balanceOf(f.alice.address)).to.equal(u(1250));
    });

    it("HAZARD: bridged back to the EDSD contract itself or to the zero address, the deposit can never land", async function () {
      const f = await loadFixture(withBridged);
      const toToken = await f.edsdIn(f.alice, u(10), f.addr.edsd);
      const toZero = await f.edsdIn(f.alice, u(5), ethers.ZeroAddress);
      await expect(f.l2Messenger.relayStrict(toToken, G)).to.be.revertedWithCustomError(f.edsd, "InvalidRecipient").withArgs(f.addr.edsd);
      await expect(f.l2Messenger.relayStrict(toZero, G)).to.be.revertedWithCustomError(f.edsd, "ERC20InvalidReceiver");
      await f.relayToL2(toToken);
      await f.relayToL2(toZero);
      expect(await f.l2Messenger.failedMessages(toToken)).to.equal(true);
      expect(await f.l2Messenger.failedMessages(toZero)).to.equal(true);
      // Burned on L1, stuck in the L2 escrow: the escrow now exceeds the L1 supply by exactly that.
      expect(await f.l1Edsd.totalSupply()).to.equal(u(385));
      expect(await escrow(f)).to.equal(u(400));
    });

    it("after bridging back, the holder redeems on L2 as usual; L1EDSD has no redemption", async function () {
      const f = await loadFixture(withBridged);
      expect(f.l1Edsd.interface.fragments.some((x) => x.type === "function" && /redeem|redemption/i.test(x.name))).to.equal(false);
      await f.relayToL2(await f.edsdIn(f.alice, u(400), f.bob));
      expect(await f.l1Edsd.totalSupply()).to.equal(0);
      await f.edsd.connect(f.bob).requestRedemption(u(400), id("iban"));
      await f.edsd.connect(f.admin).settleRedemption(1);
      expect(await f.edsd.totalRedeemed()).to.equal(u(400));
      expect(await f.edsd.balanceOf(f.bob.address)).to.equal(0);
    });

    it("EDSD in the bridge's escrow cannot be redeemed or reclaimed by anyone on L2", async function () {
      const f = await loadFixture(withBridged);
      // The bridge holds free EDSD; only the bridge could request a redemption for it, and it has no such code.
      expect(await f.edsd.lockedOf(f.addr.l2Bridge)).to.equal(0);
      expect(await f.edsd.pendingRedemptions()).to.equal(0);
      // A controller cannot burn it: reclaim works on that controller's own LOCKED locks only.
      await expect(f.edsd.connect(f.minter).reclaim(id("no-such-lock"), id("refund"))).to.be.revertedWithCustomError(f.edsd, "LockNotLocked");
      expect(await f.edsd.balanceOf(f.addr.l2Bridge)).to.equal(u(400));
    });
  });
});
