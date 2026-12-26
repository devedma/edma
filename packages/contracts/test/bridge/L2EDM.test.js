// Part B — EDM on L2 with a burn that is real on L2, and its mirror on Ethereum.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const G = { gasLimit: 3_000_000 };
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const { id, u, e, GAS, EDM_SUPPLY, IFACE, deployBridgeFixture, deployWithReserve, prng } = require("./_fixture");

const BURN = "burn(uint256)";
const BRIDGE_BURN = "burn(address,uint256)";
const REPORT_GAS = 400_000;

describe("bridge / L2EDM (EDM on L2 with a holder burn) and L1EDMBurnLedger", function () {
  /// alice holds 10,000 EDM on L2 (deposited from Ethereum).
  async function withEdm() {
    const f = await deployBridgeFixture();
    await f.l1Edm.connect(f.admin).transfer(f.alice.address, e(50_000));
    await f.relayToL2(await f.edmIn(f.alice, e(10_000)));
    return f;
  }
  const escrow = (f) => f.l1Bridge.deposits(f.addr.l1Edm, f.addr.l2Edm);

  describe("the token", function () {
    it("has 18 decimals and names the bridge, the messenger, the L1 token and the ledger", async function () {
      const f = await loadFixture(deployBridgeFixture);
      expect(await f.l2Edm.decimals()).to.equal(18);
      expect(await f.l2Edm.name()).to.equal("EDMA");
      expect(await f.l2Edm.symbol()).to.equal("EDM");
      expect(await f.l2Edm.remoteToken()).to.equal(f.addr.l1Edm);
      expect(await f.l2Edm.l1Token()).to.equal(f.addr.l1Edm);
      expect(await f.l2Edm.REMOTE_TOKEN()).to.equal(f.addr.l1Edm);
      expect(await f.l2Edm.bridge()).to.equal(f.addr.l2Bridge);
      expect(await f.l2Edm.l2Bridge()).to.equal(f.addr.l2Bridge);
      expect(await f.l2Edm.BRIDGE()).to.equal(f.addr.l2Bridge);
      expect(await f.l2Edm.MESSENGER()).to.equal(f.addr.l2Messenger);
      expect(await f.l2Edm.BURN_LEDGER()).to.equal(f.addr.ledger);
      expect(await f.l2Edm.totalSupply()).to.equal(0);
      expect(await f.l2Edm.totalBurned()).to.equal(0);
    });

    it("ERC-165 answers exactly as OptimismMintableERC20: IERC165, legacy and current, nothing else", async function () {
      const f = await loadFixture(deployBridgeFixture);
      expect(await f.l2Edm.supportsInterface(IFACE.ERC165)).to.equal(true);
      expect(await f.l2Edm.supportsInterface(IFACE.OPTIMISM_MINTABLE)).to.equal(true);
      expect(await f.l2Edm.supportsInterface(IFACE.LEGACY_MINTABLE)).to.equal(true);
      expect(await f.l2Edm.supportsInterface(IFACE.INVALID)).to.equal(false);
      expect(await f.l2Edm.supportsInterface("0x36372b07")).to.equal(false); // IERC20
    });

    it("constructor rejects zero addresses, non-contracts and empty strings; a zero ledger is allowed", async function () {
      const f = await loadFixture(deployBridgeFixture);
      const F = await ethers.getContractFactory("L2EDM");
      const ok = [f.addr.l2Bridge, f.addr.l1Edm, f.addr.l2Messenger, f.addr.ledger, "EDMA", "EDM"];
      const but = (i, v) => ok.map((x, j) => (j === i ? v : x));
      for (const i of [0, 1, 2]) await expect(F.deploy(...but(i, ethers.ZeroAddress))).to.be.revertedWithCustomError(F, "ZeroAddress");
      await expect(F.deploy(...but(0, f.stranger.address))).to.be.revertedWithCustomError(F, "NotAContract").withArgs(f.stranger.address);
      await expect(F.deploy(...but(2, f.stranger.address))).to.be.revertedWithCustomError(F, "NotAContract").withArgs(f.stranger.address);
      await expect(F.deploy(...but(4, ""))).to.be.revertedWithCustomError(F, "EmptyString");
      await expect(F.deploy(...but(5, ""))).to.be.revertedWithCustomError(F, "EmptyString");
      const noLedger = await F.deploy(...but(3, ethers.ZeroAddress));
      await expect(noLedger.reportBurned(REPORT_GAS)).to.be.revertedWithCustomError(noLedger, "LedgerNotSet");
    });

    it("only the bridge can mint, and burn from somebody else's balance", async function () {
      const f = await loadFixture(withEdm);
      for (const who of [f.admin, f.alice, f.stranger]) {
        await expect(f.l2Edm.connect(who).mint(who.address, 1)).to.be.revertedWithCustomError(f.l2Edm, "OnlyBridge").withArgs(who.address);
        await expect(f.l2Edm.connect(who)[BRIDGE_BURN](f.alice.address, 1)).to.be.revertedWithCustomError(f.l2Edm, "OnlyBridge").withArgs(who.address);
      }
      expect(await f.l2Edm.totalSupply()).to.equal(e(10_000));
    });
  });

  describe("bridging (unchanged standard-bridge behaviour)", function () {
    it("L1 → L2: the L1 bridge escrows EDM, the L2 bridge mints", async function () {
      const f = await loadFixture(deployBridgeFixture);
      await f.l1Edm.connect(f.admin).transfer(f.alice.address, e(1000));
      const index = await f.edmIn(f.alice, e(1000), f.bob);
      expect(await f.l1Edm.balanceOf(f.addr.l1Bridge)).to.equal(e(1000));
      expect(await escrow(f)).to.equal(e(1000));
      const relay = await f.relayToL2(index);
      await expect(relay).to.emit(f.l2Edm, "Mint").withArgs(f.bob.address, e(1000));
      expect(await f.l2Edm.balanceOf(f.bob.address)).to.equal(e(1000));
      expect(await f.l2Edm.totalSupply()).to.equal(e(1000));
      expect(await f.l2Edm.totalBridgedIn()).to.equal(e(1000));
      expect(await f.l1Edm.totalSupply()).to.equal(EDM_SUPPLY);
    });

    it("L2 → L1 by bridgeERC20To and by the legacy withdraw / withdrawTo: the bridge burns, L1 releases", async function () {
      const f = await loadFixture(withEdm);
      const i0 = await f.edmOut(f.alice, e(100));
      await f.l2Bridge.connect(f.alice).withdraw(f.addr.l2Edm, e(200), GAS, "0x");
      await f.l2Bridge.connect(f.alice).withdrawTo(f.addr.l2Edm, f.bob.address, e(300), GAS, "0x");
      expect(await f.l2Edm.totalSupply()).to.equal(e(9400));
      expect(await f.l2Edm.totalBridgedOut()).to.equal(e(600));
      expect(await f.l2Edm.totalBurned()).to.equal(0); // a withdrawal is not a burn
      for (const i of [i0, i0 + 1n, i0 + 2n]) await f.relayToL1(i);
      expect(await f.l1Edm.balanceOf(f.alice.address)).to.equal(e(40_300));
      expect(await f.l1Edm.balanceOf(f.bob.address)).to.equal(e(300));
      expect(await escrow(f)).to.equal(e(9400));
      expect(await escrow(f)).to.equal(await f.l2Edm.totalSupply());
    });

    it("a wrong L1 token is refused on L2", async function () {
      const f = await loadFixture(withEdm);
      await expect(f.l2Bridge.connect(f.alice).bridgeERC20(f.addr.l2Edm, f.stranger.address, 1, GAS, "0x"))
        .to.be.revertedWith("StandardBridge: wrong remote token for Optimism Mintable ERC20 local token");
    });
  });

  describe("the holder's burn", function () {
    it("burn(uint256) destroys the caller's EDM: balance and total supply fall, the counter rises", async function () {
      const f = await loadFixture(withEdm);
      const tx = await f.l2Edm.connect(f.alice)[BURN](e(2500));
      await expect(tx).to.emit(f.l2Edm, "PermanentBurn").withArgs(f.alice.address, f.alice.address, e(2500), e(2500));
      await expect(tx).to.emit(f.l2Edm, "Transfer").withArgs(f.alice.address, ethers.ZeroAddress, e(2500));
      await expect(tx).to.not.emit(f.l2Edm, "Burn"); // that event is the bridge's (a withdrawal)
      expect(await f.l2Edm.balanceOf(f.alice.address)).to.equal(e(7500));
      expect(await f.l2Edm.totalSupply()).to.equal(e(7500));
      expect(await f.l2Edm.totalBurned()).to.equal(e(2500));
      expect(await f.l2Edm.totalBridgedOut()).to.equal(0);
      expect(await f.l2Messenger.sentCount()).to.equal(0); // a burn sends nothing to L1 by itself
    });

    it("burnFrom needs and spends an allowance", async function () {
      const f = await loadFixture(withEdm);
      await expect(f.l2Edm.connect(f.bob).burnFrom(f.alice.address, e(1))).to.be.revertedWithCustomError(f.l2Edm, "ERC20InsufficientAllowance");
      await f.l2Edm.connect(f.alice).approve(f.bob.address, e(100));
      await expect(f.l2Edm.connect(f.bob).burnFrom(f.alice.address, e(60)))
        .to.emit(f.l2Edm, "PermanentBurn").withArgs(f.alice.address, f.bob.address, e(60), e(60));
      expect(await f.l2Edm.allowance(f.alice.address, f.bob.address)).to.equal(e(40));
      await expect(f.l2Edm.connect(f.bob).burnFrom(f.alice.address, e(41))).to.be.revertedWithCustomError(f.l2Edm, "ERC20InsufficientAllowance");
      expect(await f.l2Edm.totalBurned()).to.equal(e(60));
    });

    it("zero and more than the balance revert", async function () {
      const f = await loadFixture(withEdm);
      await expect(f.l2Edm.connect(f.alice)[BURN](0)).to.be.revertedWithCustomError(f.l2Edm, "ZeroAmount");
      await f.l2Edm.connect(f.alice).approve(f.bob.address, e(1));
      await expect(f.l2Edm.connect(f.bob).burnFrom(f.alice.address, 0)).to.be.revertedWithCustomError(f.l2Edm, "ZeroAmount");
      await expect(f.l2Edm.connect(f.alice)[BURN](e(10_000) + 1n)).to.be.revertedWithCustomError(f.l2Edm, "ERC20InsufficientBalance");
      await expect(f.l2Edm.connect(f.stranger)[BURN](1)).to.be.revertedWithCustomError(f.l2Edm, "ERC20InsufficientBalance");
      expect(await f.l2Edm.totalBurned()).to.equal(0);
    });

    it("the consequence: the EDM that backed the burn stays in the L1 bridge and can never be withdrawn", async function () {
      const f = await loadFixture(withEdm);
      await f.l2Edm.connect(f.alice)[BURN](e(2500));
      // escrow == L2 supply + burned
      expect(await escrow(f)).to.equal(e(10_000));
      expect(await escrow(f)).to.equal((await f.l2Edm.totalSupply()) + (await f.l2Edm.totalBurned()));
      // L1 total supply is what it was.
      expect(await f.l1Edm.totalSupply()).to.equal(EDM_SUPPLY);
      // Everything that still exists on L2 is withdrawn; the bridge keeps exactly the burned amount.
      await expect(f.l2Bridge.connect(f.alice).bridgeERC20(f.addr.l2Edm, f.addr.l1Edm, e(7500) + 1n, GAS, "0x"))
        .to.be.revertedWithCustomError(f.l2Edm, "ERC20InsufficientBalance");
      await f.relayToL1(await f.edmOut(f.alice, e(7500)));
      expect(await f.l2Edm.totalSupply()).to.equal(0);
      expect(await escrow(f)).to.equal(e(2500));
      expect(await f.l1Edm.balanceOf(f.addr.l1Bridge)).to.equal(e(2500));
      // No message can release it: a forged finalize is not from the other bridge.
      await expect(f.l1Bridge.connect(f.alice).finalizeBridgeERC20(f.addr.l1Edm, f.addr.l2Edm, f.alice.address, f.alice.address, e(2500), "0x"))
        .to.be.revertedWith("StandardBridge: function can only be called from the other bridge");
    });
  });

  describe("mirroring the counter to Ethereum (L1EDMBurnLedger)", function () {
    async function burned() {
      const f = await withEdm();
      await f.l2Edm.connect(f.alice)[BURN](e(2500));
      return f;
    }

    it("reportBurned (anyone) sends totalBurned; after the relay Ethereum reads supply − burned", async function () {
      const f = await loadFixture(burned);
      expect(await f.ledger.burnedOnL2()).to.equal(0);
      expect(await f.ledger.effectiveTotalSupply()).to.equal(EDM_SUPPLY);
      const tx = await f.l2Edm.connect(f.stranger).reportBurned(REPORT_GAS);
      await expect(tx).to.emit(f.l2Edm, "BurnReported").withArgs(e(2500), f.addr.ledger, REPORT_GAS);
      expect(await f.l2Edm.lastReportedBurned()).to.equal(e(2500));
      const index = (await f.l2Messenger.sentCount()) - 1n;
      const sent = await f.l2Messenger.sentMessage(index);
      expect(sent.sender).to.equal(f.addr.l2Edm);
      expect(sent.target).to.equal(f.addr.ledger);
      expect(sent.message).to.equal(f.ledger.interface.encodeFunctionData("receiveTotalBurned", [e(2500)]));

      await expect(f.relayToL1(index)).to.emit(f.ledger, "BurnedOnL2Updated").withArgs(0, e(2500));
      expect(await f.l1Messenger.successfulMessages(index)).to.equal(true);
      expect(await f.ledger.burnedOnL2()).to.equal(e(2500));
      expect(await f.ledger.updatedAt()).to.be.gt(0);
      expect(await f.ledger.escrowed()).to.equal(e(10_000));
      expect(await f.ledger.escrowedNotBurned()).to.equal(e(7500));
      expect(await f.ledger.effectiveTotalSupply()).to.equal(EDM_SUPPLY - e(2500));
      expect(await f.l1Edm.totalSupply()).to.equal(EDM_SUPPLY); // the raw L1 figure does not move
    });

    it("gas: delivered with exactly MIN_REPORT_GAS_LIMIT the message succeeds", async function () {
      const f = await loadFixture(burned);
      expect(await f.l2Edm.MIN_REPORT_GAS_LIMIT()).to.equal(REPORT_GAS);
      await f.l2Edm.reportBurned(REPORT_GAS);
      await f.l1Messenger.relayWithExactGas(0, G);
      expect(await f.l1Messenger.successfulMessages(0)).to.equal(true);
      const used = await f.l1Messenger.lastRelayGasUsed();
      expect(used).to.be.lt(REPORT_GAS);
      console.log(`        receiveTotalBurned (first update): ${used} gas of ${REPORT_GAS}`);
    });

    it("gas: the floor is ≥ 1.5 × the Amsterdam cost of the first update, and the handler is not dearer than when that was measured", async function () {
      // receiveTotalBurned's first update (two fresh slots) used 247,525 gas on a post-Amsterdam
      // L1 (testnet/README.md 8.1; 70,285 there before the fork). Locally (pre-Amsterdam EVM, mock
      // bridge) the same case uses 57,767; a dearer handler invalidates the Amsterdam figure.
      const AMSTERDAM_FIRST_UPDATE = 247_525n;
      const LOCAL_BASELINE = 57_767n;
      const f = await loadFixture(burned);
      const floor = await f.l2Edm.MIN_REPORT_GAS_LIMIT();
      expect(floor * 10n).to.be.greaterThanOrEqual(AMSTERDAM_FIRST_UPDATE * 15n);
      await f.l2Edm.reportBurned(floor);
      await f.l1Messenger.relayWithExactGas(0, G);
      const used = await f.l1Messenger.lastRelayGasUsed();
      expect(used * 100n).to.be.lessThanOrEqual(LOCAL_BASELINE * 102n);
      // A later update overwrites the same slots: cheaper than the first.
      await f.l2Edm.connect(f.alice)[BURN](e(1));
      await f.l2Edm.reportBurned(floor);
      await f.l1Messenger.relayWithExactGas(1, G);
      expect(await f.l1Messenger.lastRelayGasUsed()).to.be.lt(used);
      // The ceiling still admits the floor, and a withdrawal at the ceiling fits one L1 transaction.
      expect(await f.l2Edm.MAX_REPORT_GAS_LIMIT()).to.be.gt(floor);
    });

    it("the gas limit must be within MIN..MAX", async function () {
      const f = await loadFixture(burned);
      const max = await f.l2Edm.MAX_REPORT_GAS_LIMIT();
      await expect(f.l2Edm.reportBurned(REPORT_GAS - 1)).to.be.revertedWithCustomError(f.l2Edm, "GasLimitOutOfRange").withArgs(REPORT_GAS - 1, REPORT_GAS, max);
      await expect(f.l2Edm.reportBurned(max + 1n)).to.be.revertedWithCustomError(f.l2Edm, "GasLimitOutOfRange");
      await f.l2Edm.reportBurned(max);
    });

    it("messages delivered out of order or twice: the ledger keeps the highest value", async function () {
      const f = await loadFixture(burned);
      await f.l2Edm.reportBurned(REPORT_GAS); // #0: 2,500
      await f.l2Edm.connect(f.alice)[BURN](e(500));
      await f.l2Edm.reportBurned(REPORT_GAS); // #1: 3,000
      await f.l2Edm.reportBurned(REPORT_GAS); // #2: 3,000 again
      await expect(f.relayToL1(1)).to.emit(f.ledger, "BurnedOnL2Updated").withArgs(0, e(3000));
      const at = await f.ledger.updatedAt();
      await expect(f.relayToL1(0)).to.emit(f.ledger, "StaleReportIgnored").withArgs(e(2500), e(3000));
      await expect(f.relayToL1(2)).to.emit(f.ledger, "StaleReportIgnored").withArgs(e(3000), e(3000));
      expect(await f.ledger.burnedOnL2()).to.equal(e(3000));
      expect(await f.ledger.updatedAt()).to.equal(at);
      // Stale messages are consumed, not left failed.
      for (const i of [0, 1, 2]) expect(await f.l1Messenger.successfulMessages(i)).to.equal(true);
    });

    it("only the L1 messenger, and only for a message sent by L2EDM", async function () {
      const f = await loadFixture(burned);
      await expect(f.ledger.connect(f.stranger).receiveTotalBurned(e(1))).to.be.revertedWithCustomError(f.ledger, "NotMessenger").withArgs(f.stranger.address);
      await expect(f.ledger.connect(f.admin).receiveTotalBurned(e(1))).to.be.revertedWithCustomError(f.ledger, "NotMessenger");
      const data = f.ledger.interface.encodeFunctionData("receiveTotalBurned", [e(1)]);
      // Through the real messenger, but sent by somebody else on L2.
      await expect(f.l1Messenger.relayCrafted(f.stranger.address, f.addr.ledger, data, G)).to.be.revertedWithCustomError(f.ledger, "NotL2Token").withArgs(f.stranger.address);
      await expect(f.l1Messenger.relayCrafted(f.addr.l2Bridge, f.addr.ledger, data, G)).to.be.revertedWithCustomError(f.ledger, "NotL2Token");
      // Through another messenger, even with the right L2 sender.
      const rogue = await (await ethers.getContractFactory("MockCrossDomainMessenger")).deploy();
      await expect(rogue.relayCrafted(f.addr.l2Edm, f.addr.ledger, data, G)).to.be.revertedWithCustomError(f.ledger, "NotMessenger");
      expect(await f.ledger.burnedOnL2()).to.equal(0);
    });

    it("a value above what the L1 bridge holds for the pair is refused", async function () {
      const f = await loadFixture(burned);
      const data = (v) => f.ledger.interface.encodeFunctionData("receiveTotalBurned", [v]);
      await expect(f.l1Messenger.relayCrafted(f.addr.l2Edm, f.addr.ledger, data(e(10_000) + 1n)))
        .to.be.revertedWithCustomError(f.ledger, "BurnedExceedsEscrow").withArgs(e(10_000) + 1n, e(10_000));
      await f.l1Messenger.relayCrafted(f.addr.l2Edm, f.addr.ledger, data(e(10_000))); // the bound itself is fine
      expect(await f.ledger.escrowedNotBurned()).to.equal(0);
    });

    it("setL2Token: once, by the deployer; before it nothing is accepted", async function () {
      const f = await loadFixture(deployBridgeFixture);
      const F = await ethers.getContractFactory("L1EDMBurnLedger");
      const fresh = await F.connect(f.admin).deploy(f.addr.l1Messenger, f.addr.l1Bridge, f.addr.l1Edm);
      const data = fresh.interface.encodeFunctionData("receiveTotalBurned", [1]);
      await expect(f.l1Messenger.relayCrafted(f.addr.l2Edm, await fresh.getAddress(), data, G)).to.be.revertedWithCustomError(fresh, "L2TokenNotSet");
      expect(await fresh.escrowed()).to.equal(0);
      await expect(fresh.connect(f.stranger).setL2Token(f.addr.l2Edm)).to.be.revertedWithCustomError(fresh, "NotDeployer").withArgs(f.stranger.address);
      await expect(fresh.connect(f.admin).setL2Token(ethers.ZeroAddress)).to.be.revertedWithCustomError(fresh, "ZeroAddress");
      await expect(fresh.connect(f.admin).setL2Token(f.addr.l2Edm)).to.emit(fresh, "L2TokenSet").withArgs(f.addr.l2Edm);
      await expect(fresh.connect(f.admin).setL2Token(f.addr.l2Edm)).to.be.revertedWithCustomError(fresh, "L2TokenAlreadySet");
      expect(await fresh.l2Token()).to.equal(f.addr.l2Edm);
    });

    it("ledger constructor rejects zero addresses and non-contracts", async function () {
      const f = await loadFixture(deployBridgeFixture);
      const F = await ethers.getContractFactory("L1EDMBurnLedger");
      const ok = [f.addr.l1Messenger, f.addr.l1Bridge, f.addr.l1Edm];
      for (const i of [0, 1, 2]) {
        await expect(F.deploy(...ok.map((x, j) => (j === i ? ethers.ZeroAddress : x)))).to.be.revertedWithCustomError(F, "ZeroAddress");
        await expect(F.deploy(...ok.map((x, j) => (j === i ? f.stranger.address : x)))).to.be.revertedWithCustomError(F, "NotAContract").withArgs(f.stranger.address);
      }
    });

    it("L1 messenger paused: the report waits; it is delivered after the unpause", async function () {
      const f = await loadFixture(burned);
      await f.l2Edm.reportBurned(REPORT_GAS);
      await f.l1Messenger.setPaused(true);
      await expect(f.relayToL1(0)).to.be.revertedWith("OptimismPortal: paused");
      await f.l1Messenger.setPaused(false);
      await f.relayToL1(0);
      expect(await f.ledger.burnedOnL2()).to.equal(e(2500));
    });
  });

  describe("with the real BurnReserve", function () {
    it("the reserve's burnable-token detection accepts L2EDM unchanged: a close burns in supply, nothing goes to the sink", async function () {
      const f = await loadFixture(deployWithReserve);
      const supplyBefore = await f.l2Edm.totalSupply();
      expect(supplyBefore).to.equal(e(100_000));
      await f.reserve.connect(f.operator).openBuyback(u(1000), f.offRamp.address, id("buyback-1"));
      // 1,000 EDSD bought 4,000 EDM (0.25 EDSD per EDM).
      const tx = await f.reserve.connect(f.operator).closeBuyback(1, e(4000), id("fills-1"));
      await expect(tx).to.emit(f.reserve, "BuybackClosed")
        .withArgs(1, f.operator.address, u(1000), e(4000), e(4000), ethers.parseUnits("0.25", 18), id("fills-1"), true, false);
      await expect(tx).to.emit(f.l2Edm, "PermanentBurn").withArgs(f.addr.reserve, f.addr.reserve, e(4000), e(4000));

      expect(await f.l2Edm.totalSupply()).to.equal(supplyBefore - e(4000));
      expect(await f.l2Edm.totalBurned()).to.equal(e(4000));
      expect(await f.l2Edm.balanceOf(f.sink)).to.equal(0);
      expect(await f.l2Edm.balanceOf(f.addr.reserve)).to.equal(0);
      expect(await f.reserve.burnedBalance()).to.equal(0);
      expect(await f.reserve.totalEdmBurned()).to.equal(e(4000));
      expect(await f.reserve.totalEdmSunk()).to.equal(0);
      expect(await f.reserve.totalEdmDestroyedInSupply()).to.equal(e(4000));
      expect((await f.reserve.getBuyback(1)).edmBurned).to.equal(e(4000));
      // The L1 side: escrow still holds it, supply − burned is published after a report.
      expect(await f.l1Bridge.deposits(f.addr.l1Edm, f.addr.l2Edm)).to.equal(e(100_000));
      await f.l2Edm.reportBurned(REPORT_GAS);
      await f.relayToL1((await f.l2Messenger.sentCount()) - 1n);
      expect(await f.ledger.burnedOnL2()).to.equal(await f.reserve.totalEdmDestroyedInSupply());
      expect(await f.ledger.effectiveTotalSupply()).to.equal(EDM_SUPPLY - e(4000));
    });

    it("burnStray burns in supply too", async function () {
      const f = await loadFixture(deployWithReserve);
      await f.l2Edm.connect(f.operator).transfer(f.addr.reserve, e(123));
      await expect(f.reserve.connect(f.stranger).burnStray()).to.emit(f.reserve, "StrayBurned").withArgs(f.stranger.address, e(123), true);
      expect(await f.l2Edm.totalSupply()).to.equal(e(100_000) - e(123));
      expect(await f.l2Edm.totalBurned()).to.equal(e(123));
      expect(await f.reserve.totalEdmSunk()).to.equal(0);
      expect(await f.l2Edm.balanceOf(f.sink)).to.equal(0);
    });

    it("several buybacks: the token's counter equals the reserve's, and L2 supply == deposited − burned", async function () {
      const f = await loadFixture(deployWithReserve);
      let total = 0n;
      for (let i = 1; i <= 4; i++) {
        await f.reserve.connect(f.operator).openBuyback(u(500 * i), f.offRamp.address, id(`b${i}`));
        const edm = e(1000 * i) + BigInt(i);
        await f.reserve.connect(f.operator).closeBuyback(i, edm, id(`p${i}`));
        total += edm;
      }
      expect(await f.reserve.totalEdmDestroyedInSupply()).to.equal(total);
      expect(await f.l2Edm.totalBurned()).to.equal(total);
      expect(await f.l2Edm.totalSupply()).to.equal(e(100_000) - total);
      expect(await f.l2Edm.balanceOf(f.sink)).to.equal(0);
    });
  });

  describe("supply invariant (random deposits, withdrawals and burns)", function () {
    for (const seed of [7, 20261201]) {
      it(`L1 escrow == L2 supply + burned + in transit; ledger ≤ burned — seed ${seed}`, async function () {
        this.timeout(300_000);
        const f = await deployBridgeFixture();
        const r = prng(seed);
        const actors = [f.alice, f.bob, f.carol];
        for (const a of actors) {
          await f.l1Edm.connect(f.admin).transfer(a.address, e(1_000_000));
          await f.l1Edm.connect(a).approve(f.addr.l1Bridge, ethers.MaxUint256);
        }
        const pendingIn = new Map(), pendingOut = new Map(), reports = [];
        let burnedTotal = 0n;
        const sum = (m) => [...m.values()].reduce((a, b) => a + b, 0n);
        const part = (x) => (x === 0n ? 0n : 1n + (BigInt(Math.floor(r.next() * 1e9)) * (x - 1n)) / 1_000_000_000n);
        const check = async (label) => {
          const esc = await f.l1Bridge.deposits(f.addr.l1Edm, f.addr.l2Edm);
          const supply = await f.l2Edm.totalSupply();
          expect(esc, `${label}: escrow`).to.equal(supply + burnedTotal + sum(pendingIn) + sum(pendingOut));
          expect(await f.l1Edm.balanceOf(f.addr.l1Bridge), label).to.equal(esc);
          expect(await f.l2Edm.totalBurned(), label).to.equal(burnedTotal);
          expect(supply, label).to.equal((await f.l2Edm.totalBridgedIn()) - (await f.l2Edm.totalBridgedOut()) - burnedTotal);
          expect(await f.ledger.burnedOnL2(), label).to.be.lte(burnedTotal);
          expect(await f.ledger.burnedOnL2(), label).to.be.lte(esc);
          expect(await f.l1Edm.totalSupply(), label).to.equal(EDM_SUPPLY);
        };
        for (let step = 0; step < 160; step++) {
          const a = r.pick(actors);
          const op = r.int(100);
          if (op < 25) {
            const amount = part(await f.l1Edm.balanceOf(a.address));
            if (amount === 0n) continue;
            await f.l1Bridge.connect(a).bridgeERC20To(f.addr.l1Edm, f.addr.l2Edm, r.pick(actors).address, amount / 4n + 1n, GAS, "0x");
            pendingIn.set((await f.l1Messenger.sentCount()) - 1n, amount / 4n + 1n);
          } else if (op < 45) {
            if (pendingIn.size === 0) continue;
            const i = r.pick([...pendingIn.keys()]);
            await f.relayToL2(i); pendingIn.delete(i);
          } else if (op < 60) {
            const amount = part(await f.l2Edm.balanceOf(a.address));
            if (amount === 0n) continue;
            await f.l2Bridge.connect(a).bridgeERC20To(f.addr.l2Edm, f.addr.l1Edm, r.pick(actors).address, amount, GAS, "0x");
            pendingOut.set((await f.l2Messenger.sentCount()) - 1n, amount);
          } else if (op < 72) {
            if (pendingOut.size === 0) continue;
            const i = r.pick([...pendingOut.keys()]);
            await f.relayToL1(i); pendingOut.delete(i);
          } else if (op < 88) {
            const amount = part(await f.l2Edm.balanceOf(a.address));
            if (amount === 0n) continue;
            await f.l2Edm.connect(a)[BURN](amount);
            burnedTotal += amount;
          } else if (op < 94) {
            await f.l2Edm.reportBurned(REPORT_GAS);
            reports.push((await f.l2Messenger.sentCount()) - 1n);
          } else {
            if (reports.length === 0) continue;
            const i = reports.splice(r.int(reports.length), 1)[0]; // any order
            await f.relayToL1(i);
          }
          await check(`seed ${seed} step ${step}`);
        }
        for (const i of [...pendingIn.keys()]) { await f.relayToL2(i); pendingIn.delete(i); }
        for (const i of [...pendingOut.keys()]) { await f.relayToL1(i); pendingOut.delete(i); }
        await f.l2Edm.reportBurned(REPORT_GAS);
        await f.relayToL1((await f.l2Messenger.sentCount()) - 1n);
        await check(`seed ${seed} settled`);
        expect(burnedTotal).to.be.gt(0);
        expect(await f.ledger.burnedOnL2()).to.equal(burnedTotal);
        expect(await f.l1Bridge.deposits(f.addr.l1Edm, f.addr.l2Edm)).to.equal((await f.l2Edm.totalSupply()) + burnedTotal);
        expect(await f.ledger.effectiveTotalSupply()).to.equal(EDM_SUPPLY - burnedTotal);
      });
    }
  });
});
