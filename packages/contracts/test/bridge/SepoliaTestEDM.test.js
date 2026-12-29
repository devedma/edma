// The TEST EDM of the public testnet (src/bridge/test/SepoliaTestEDM.sol): that it behaves like
// the EDM that is live on Ethereum (18 decimals, 500M, a public burn that emits Burned and no
// Transfer, no mint, presale lock and vesting), that the rollup's standard bridge and
// L1EDMBurnLedger work with it as they are (the bridge LOCKS it, it never burns it), and the
// script that deploys it (script/bridge/lib.js: deployTestL1Edm, testEdmRefusals).
const { expect } = require("chai");
const hre = require("hardhat");
const { ethers } = hre;
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const { e, GAS, EDM_SUPPLY, deployBridgeFixture, signerOnChain } = require("./_fixture");
const B = require("../../script/bridge/lib");

const DAYS_90 = 90 * 24 * 3600;
const LOCKED = "Amount exceeds unlocked balance";

describe("bridge / the test EDM of the public testnet (SepoliaTestEDM)", function () {
  const rejects = async (promise, pattern) => {
    let error = null;
    try { await promise; } catch (err) { error = err; }
    expect(error, `expected a rejection matching ${pattern}`).to.not.equal(null);
    expect(String(error.message)).to.match(pattern);
  };

  /// The token (all of it with `owner`), a presale account holding 10,000, and plain accounts.
  async function tokenFixture() {
    const [owner, presale, alice, bob, carol, stranger] = await ethers.getSigners();
    const token = await (await ethers.getContractFactory("SepoliaTestEDM", owner)).deploy();
    await token.setPresale(presale.address);
    await token.transfer(presale.address, e(10_000));
    return { token, address: await token.getAddress(), owner, presale, alice, bob, carol, stranger };
  }

  /// The bridge fixture with the test EDM as the L1 token: its own ledger and L2EDM, deployed by
  /// the same function the launch uses (deployEdmBridge).
  async function bridgedFixture() {
    const f = await deployBridgeFixture();
    const token = await (await ethers.getContractFactory("SepoliaTestEDM", f.admin)).deploy();
    const address = await token.getAddress();
    const r = await B.deployEdmBridge(hre, { l1Signer: f.admin, l2Signer: f.admin, l1Bridge: f.addr.l1Bridge, l2Bridge: f.addr.l2Bridge, l1Edm: address });
    const l2Edm = await ethers.getContractAt("L2EDM", r.l2Edm.address);
    const ledger = await ethers.getContractAt("L1EDMBurnLedger", r.ledger.address);
    const deposit = async (from, amount, to = from) => {
      await token.connect(from).approve(f.addr.l1Bridge, amount);
      await f.l1Bridge.connect(from).bridgeERC20To(address, r.l2Edm.address, to.address, amount, GAS, "0x");
      await f.relayToL2((await f.l1Messenger.sentCount()) - 1n);
    };
    const withdraw = async (from, amount, to = from) => {
      await f.l2Bridge.connect(from).bridgeERC20To(r.l2Edm.address, address, to.address, amount, GAS, "0x");
      return f.relayToL1((await f.l2Messenger.sentCount()) - 1n);
    };
    return { ...f, token, address, r, l2Edm, ledger, deposit, withdraw };
  }

  describe("what it copies from the live EDM", function () {
    it("18 decimals, 500,000,000 to the deployer, who is the owner; marked as a test token", async function () {
      const { token, owner, presale } = await loadFixture(tokenFixture);
      expect(Number(await token.decimals())).to.equal(18);
      expect(await token.totalSupply()).to.equal(EDM_SUPPLY);
      expect((await token.balanceOf(owner.address)) + (await token.balanceOf(presale.address))).to.equal(EDM_SUPPLY);
      expect(await token.owner()).to.equal(owner.address);
      expect(await token.name()).to.match(/test/i);
      expect(await token.name()).to.not.equal("EDMA");
      expect(await token.symbol()).to.not.equal("EDM");
      expect(await token.presaleActive()).to.equal(true);
      expect(await token.presaleEndTime()).to.equal(0n);
      expect(await token.VESTING_INTERVAL()).to.equal(BigInt(DAYS_90));
    });

    it("the deployment emits OwnershipTransferred and one Transfer of the whole supply from zero", async function () {
      const [deployer] = await ethers.getSigners();
      const token = await (await ethers.getContractFactory("SepoliaTestEDM", deployer)).deploy();
      await expect(token.deploymentTransaction()).to.emit(token, "OwnershipTransferred").withArgs(ethers.ZeroAddress, deployer.address);
      await expect(token.deploymentTransaction()).to.emit(token, "Transfer").withArgs(ethers.ZeroAddress, deployer.address, EDM_SUPPLY);
    });

    it("no mint, no pause, no blacklist, no upgrade: the function list is the live token's", async function () {
      const { token, address } = await loadFixture(tokenFixture);
      const names = token.interface.fragments.filter((x) => x.type === "function").map((x) => x.name).sort();
      expect(names).to.deep.equal([
        "VESTING_INTERVAL", "allowance", "approve", "balanceOf", "burn", "calculateUnlockableAmount", "decimals", "decreaseAllowance",
        "endPresale", "excludedFromVesting", "increaseAllowance", "name", "owner", "presaleActive", "presaleAddress", "presaleEndTime",
        "recoverStuckETH", "recoverStuckTokens", "renounceOwnership", "setExcludedFromVesting", "setPresale", "symbol", "totalSupply",
        "transfer", "transferAndVest", "transferFrom", "transferOwnership", "vesting",
      ]);
      const events = token.interface.fragments.filter((x) => x.type === "event").map((x) => x.name).sort();
      expect(events).to.deep.equal([
        "Approval", "Burned", "ETHRecovered", "ExclusionFromVestingUpdated", "OwnershipTransferred", "PresaleAddressUpdated", "PresaleEnded",
        "Received", "TokensRecovered", "TokensVested", "Transfer",
      ]);
      // not a proxy: the EIP-1967 implementation slot is empty
      expect(await ethers.provider.getStorage(address, "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc")).to.equal(ethers.ZeroHash);
    });

    it("burn(uint256) lowers the balance and the total supply, emits Burned and NO Transfer", async function () {
      const { token, owner, alice } = await loadFixture(tokenFixture);
      const before = await token.balanceOf(owner.address);
      const tx = await token.burn(e(100));
      await expect(tx).to.emit(token, "Burned").withArgs(owner.address, e(100));
      const receipt = await tx.wait();
      const transfer = token.interface.getEvent("Transfer").topicHash;
      expect(receipt.logs.filter((l) => l.topics[0] === transfer)).to.have.length(0);
      expect(receipt.logs).to.have.length(1);
      expect(await token.balanceOf(owner.address)).to.equal(before - e(100));
      expect(await token.totalSupply()).to.equal(EDM_SUPPLY - e(100));
      await expect(token.burn(0)).to.be.revertedWith("Invalid token amount");
      await expect(token.connect(alice).burn(1)).to.be.revertedWith("Invalid token amount");
    });

    it("transfers: zero address refused, transferFrom lowers the allowance every time (an unlimited one too)", async function () {
      const { token, owner, alice, bob } = await loadFixture(tokenFixture);
      await expect(token.transfer(ethers.ZeroAddress, 1)).to.be.revertedWith("EDMA: Address must not be zero");
      await token.approve(alice.address, ethers.MaxUint256);
      await expect(token.connect(alice).transferFrom(owner.address, bob.address, e(5)))
        .to.emit(token, "Approval").withArgs(owner.address, alice.address, ethers.MaxUint256 - e(5));
      expect(await token.allowance(owner.address, alice.address)).to.equal(ethers.MaxUint256 - e(5));
      expect(await token.balanceOf(bob.address)).to.equal(e(5));
      // no allowance: an arithmetic panic, not a named error
      await expect(token.connect(bob).transferFrom(owner.address, bob.address, 1)).to.be.revertedWithPanic(0x11);
    });

    it("the owner's powers are the live token's: one-step ownership, presale address, exclusion; nobody else's", async function () {
      const { token, owner, alice, stranger } = await loadFixture(tokenFixture);
      const t = token.connect(stranger);
      for (const call of [
        () => t.setPresale(stranger.address), () => t.endPresale(), () => t.setExcludedFromVesting(stranger.address, true),
        () => t.transferOwnership(stranger.address), () => t.renounceOwnership(), () => t.recoverStuckETH(stranger.address),
        () => t.recoverStuckTokens(stranger.address, stranger.address, 1),
      ]) await expect(call()).to.be.revertedWith("Ownable: caller is not the owner");
      await expect(token.transferOwnership(ethers.ZeroAddress)).to.be.revertedWith("Ownable: zero address");
      await expect(token.transferOwnership(alice.address)).to.emit(token, "OwnershipTransferred").withArgs(owner.address, alice.address);
      expect(await token.owner()).to.equal(alice.address);
      await expect(token.setPresale(owner.address)).to.be.revertedWith("Ownable: caller is not the owner");
    });
  });

  describe("presale lock and vesting", function () {
    it("only the presale address vests; vested tokens are locked while the presale is active, free ones are not", async function () {
      const { token, owner, presale, alice, bob } = await loadFixture(tokenFixture);
      await expect(token.transferAndVest(alice.address, e(100))).to.be.revertedWith("EDMA: caller is not the presale");
      const vest = await token.connect(presale).transferAndVest(alice.address, e(100));
      await expect(vest).to.emit(token, "TokensVested").withArgs(alice.address, e(100));
      await expect(vest).to.emit(token, "Transfer").withArgs(presale.address, alice.address, e(100));
      expect((await token.vesting(alice.address)).totalLocked).to.equal(e(100));
      expect(await token.calculateUnlockableAmount(alice.address)).to.equal(0n);
      await expect(token.connect(alice).transfer(bob.address, 1)).to.be.revertedWith(LOCKED);
      await expect(token.connect(alice).burn(1)).to.be.revertedWith(LOCKED);
      // free tokens on top of the locked ones move; the locked part stays
      await token.transfer(alice.address, e(50));
      await token.connect(alice).transfer(bob.address, e(50));
      await expect(token.connect(alice).transfer(bob.address, 1)).to.be.revertedWith(LOCKED);
      // a second vesting adds to the schedule
      await token.connect(presale).transferAndVest(alice.address, e(25));
      expect((await token.vesting(alice.address)).totalLocked).to.equal(e(125));
      expect(await token.balanceOf(owner.address)).to.equal(EDM_SUPPLY - e(10_000) - e(50));
    });

    it("after endPresale: 20 % at once, 20 % more every 90 days, everything after four intervals", async function () {
      const { token, presale, alice, bob } = await loadFixture(tokenFixture);
      await token.connect(presale).transferAndVest(alice.address, e(100));
      await expect(token.endPresale()).to.emit(token, "PresaleEnded");
      const end = await token.presaleEndTime();
      expect(end).to.equal(BigInt(await time.latest()));
      expect(await token.presaleActive()).to.equal(false);
      await expect(token.endPresale()).to.be.revertedWith("EDMA: presale already ended.");
      await expect(token.setPresale(bob.address)).to.be.revertedWith("EDMA: presale already ended.");
      await expect(token.connect(presale).transferAndVest(bob.address, 1)).to.be.revertedWith("EDMA: presale already ended.");

      expect(await token.calculateUnlockableAmount(alice.address)).to.equal(e(20));
      await expect(token.connect(alice).transfer(bob.address, e(21))).to.be.revertedWith(LOCKED);
      await token.connect(alice).transfer(bob.address, e(20));
      expect((await token.vesting(alice.address)).totalReleased).to.equal(e(20));
      expect((await token.vesting(alice.address)).isFirstReleased).to.equal(true);
      await expect(token.connect(alice).transfer(bob.address, 1)).to.be.revertedWith(LOCKED);

      await time.increaseTo(end + BigInt(DAYS_90));
      expect(await token.calculateUnlockableAmount(alice.address)).to.equal(e(20));
      await token.connect(alice).transfer(bob.address, e(20));
      await expect(token.connect(alice).transfer(bob.address, 1)).to.be.revertedWith(LOCKED);

      await time.increaseTo(end + BigInt(4 * DAYS_90));
      expect(await token.calculateUnlockableAmount(alice.address)).to.equal(e(60));
      await token.connect(alice).transfer(bob.address, e(60));
      expect(await token.balanceOf(alice.address)).to.equal(0n);
      expect(await token.balanceOf(bob.address)).to.equal(e(100));
      expect((await token.vesting(alice.address)).totalReleased).to.equal(e(100));
    });

    it("an address excluded by the owner transfers its locked tokens, but still cannot burn them", async function () {
      const { token, presale, carol, bob } = await loadFixture(tokenFixture);
      await token.connect(presale).transferAndVest(carol.address, e(10));
      await expect(token.setExcludedFromVesting(carol.address, true)).to.emit(token, "ExclusionFromVestingUpdated").withArgs(carol.address, true);
      await expect(token.connect(carol).burn(e(1))).to.be.revertedWith(LOCKED);
      await token.connect(carol).transfer(bob.address, e(10));
      expect(await token.balanceOf(bob.address)).to.equal(e(10));
    });
  });

  describe("with the standard bridge and L1EDMBurnLedger, unchanged", function () {
    it("deployEdmBridge accepts it: 18 decimals, not bridge-mintable, burn selector found; L2EDM takes its name", async function () {
      const f = await loadFixture(bridgedFixture);
      expect(f.r.checks.every((c) => c.ok)).to.equal(true);
      expect(f.r.l1Edm).to.include({ address: f.address, standIn: false, hasBurnSelector: true });
      expect(f.r.l2Edm.name).to.equal(await f.token.name());
      expect(f.r.l2Edm.symbol).to.equal(await f.token.symbol());
      expect(await B.supports(new ethers.Contract(f.address, B.TOKEN_ABI, ethers.provider), B.IFACE_OPTIMISM_MINTABLE)).to.equal(false);
    });

    it("a deposit LOCKS the tokens in the L1 bridge; a withdrawal releases them; the bridge never burns", async function () {
      const f = await loadFixture(bridgedFixture);
      await f.deposit(f.admin, e(1000), f.alice);
      expect(await f.l2Edm.balanceOf(f.alice.address)).to.equal(e(1000));
      expect(await f.token.balanceOf(f.addr.l1Bridge)).to.equal(e(1000));
      expect(await f.l1Bridge.deposits(f.address, f.r.l2Edm.address)).to.equal(e(1000));
      expect(await f.token.allowance(f.admin.address, f.addr.l1Bridge)).to.equal(0n);
      expect(await f.token.totalSupply()).to.equal(EDM_SUPPLY);

      const tx = await f.withdraw(f.alice, e(300));
      await expect(tx).to.emit(f.token, "Transfer").withArgs(f.addr.l1Bridge, f.alice.address, e(300));
      await expect(tx).to.not.emit(f.token, "Burned");
      expect(await f.token.balanceOf(f.alice.address)).to.equal(e(300));
      expect(await f.token.balanceOf(f.addr.l1Bridge)).to.equal(e(700));
      expect(await f.l2Edm.totalSupply()).to.equal(e(700));
      expect(await f.token.totalSupply()).to.equal(EDM_SUPPLY);
    });

    it("locked (vesting) tokens cannot be deposited; the free part can", async function () {
      const f = await loadFixture(bridgedFixture);
      await f.token.setPresale(f.operator.address);
      await f.token.transfer(f.operator.address, e(100));
      await f.token.connect(f.operator).transferAndVest(f.bob.address, e(100));
      await f.token.transfer(f.bob.address, e(40));
      await f.token.connect(f.bob).approve(f.addr.l1Bridge, e(140));
      await expect(f.l1Bridge.connect(f.bob).bridgeERC20To(f.address, f.r.l2Edm.address, f.bob.address, e(41), GAS, "0x")).to.be.revertedWith(LOCKED);
      expect(await f.token.balanceOf(f.addr.l1Bridge)).to.equal(0n);
      await f.l1Bridge.connect(f.bob).bridgeERC20To(f.address, f.r.l2Edm.address, f.bob.address, e(40), GAS, "0x");
      expect(await f.token.balanceOf(f.addr.l1Bridge)).to.equal(e(40));
      expect(await f.token.balanceOf(f.bob.address)).to.equal(e(100));
    });

    it("a burn on L2 stays locked in the bridge and is published by the ledger; a burn on L1 lowers totalSupply() itself", async function () {
      const f = await loadFixture(bridgedFixture);
      await f.deposit(f.admin, e(1000), f.alice);
      await f.l2Edm.connect(f.alice)["burn(uint256)"](e(400));
      await f.l2Edm.reportBurned(400_000);
      await f.relayToL1((await f.l2Messenger.sentCount()) - 1n);
      expect(await f.ledger.burnedOnL2()).to.equal(e(400));
      expect(await f.token.totalSupply()).to.equal(EDM_SUPPLY); // locked, not burned, on L1
      expect(await f.ledger.effectiveTotalSupply()).to.equal(EDM_SUPPLY - e(400));
      expect(await f.ledger.escrowed()).to.equal(e(1000));
      expect(await f.ledger.escrowedNotBurned()).to.equal(e(600));

      await f.token.connect(f.admin).burn(e(50)); // a holder's burn on L1: no Transfer, totalSupply falls
      expect(await f.token.totalSupply()).to.equal(EDM_SUPPLY - e(50));
      expect(await f.ledger.effectiveTotalSupply()).to.equal(EDM_SUPPLY - e(450));

      await f.withdraw(f.alice, e(600)); // everything that is left on L2
      expect(await f.token.balanceOf(f.alice.address)).to.equal(e(600));
      expect(await f.token.balanceOf(f.addr.l1Bridge)).to.equal(e(400)); // the burned 400, for ever
      expect(await f.ledger.escrowedNotBurned()).to.equal(0n);
    });

    it("tokens vested TO the bridge by the presale address are locked there, and no withdrawal is short of funds", async function () {
      const f = await loadFixture(bridgedFixture);
      await f.deposit(f.admin, e(500), f.alice);
      await f.token.setPresale(f.operator.address);
      await f.token.transfer(f.operator.address, e(7));
      await f.token.connect(f.operator).transferAndVest(f.addr.l1Bridge, e(7));
      expect((await f.token.vesting(f.addr.l1Bridge)).totalLocked).to.equal(e(7));
      expect(await f.l1Bridge.deposits(f.address, f.r.l2Edm.address)).to.equal(e(500)); // the 7 are not a deposit
      await f.withdraw(f.alice, e(500));
      expect(await f.token.balanceOf(f.alice.address)).to.equal(e(500));
      expect(await f.token.balanceOf(f.addr.l1Bridge)).to.equal(e(7));
    });
  });

  describe("deployment (script/bridge/lib.js: deployTestL1Edm)", function () {
    const complete = { l1ChainId: 11155111, deployer: "0x00000000000000000000000000000000000000D1", owner: "0x00000000000000000000000000000000000000A1", holder: "0x00000000000000000000000000000000000000B2", l1KeyGiven: true };

    it("testEdmRefusals: never on Ethereum; on a public testnet a key, an owner and a holder that are not the deployer", function () {
      expect(B.testEdmRefusals(complete)).to.deep.equal([]);
      for (const l1ChainId of [17000, 560048, 7409]) expect(B.testEdmRefusals({ ...complete, l1ChainId })).to.deep.equal([]);
      const one = (change, pattern) => {
        const why = B.testEdmRefusals({ ...complete, ...change });
        expect(why, Object.keys(change).join(",")).to.have.length(1);
        expect(why[0]).to.match(pattern);
      };
      one({ l1ChainId: 1 }, /is Ethereum: the test EDM \(SepoliaTestEDM\) is never deployed there/);
      one({ l1ChainId: 1, l1KeyGiven: false, owner: undefined, holder: undefined }, /is Ethereum/);
      one({ l1KeyGiven: false }, /EDMA_L1_DEPLOYER_KEY is required/);
      one({ owner: undefined }, /TEST_EDM_OWNER_ADDRESS is required/);
      one({ holder: undefined }, /TEST_EDM_HOLDER_ADDRESS is required/);
      one({ owner: complete.deployer }, /TEST_EDM_OWNER_ADDRESS is the L1 deployer/);
      one({ holder: complete.deployer.toLowerCase() }, /TEST_EDM_HOLDER_ADDRESS is the L1 deployer/);
      // local L1s: nothing is required, but chain 1 is refused whatever is given
      for (const l1ChainId of [900, 31337, 741]) expect(B.testEdmRefusals({ l1ChainId })).to.deep.equal([]);
    });

    it("local chain: deploys, hands the supply and the ownership over, the deployer ends with nothing", async function () {
      const f = await loadFixture(deployBridgeFixture);
      const r = await B.deployTestL1Edm(hre, { l1Signer: f.admin, owner: f.newAdmin.address, holder: f.carol.address });
      expect(r.checks.every((c) => c.ok)).to.equal(true);
      expect(r).to.include({ contract: "SepoliaTestEDM", owner: f.newAdmin.address, holder: f.carol.address, deployer: f.admin.address, decimals: 18 });
      const token = await ethers.getContractAt("SepoliaTestEDM", r.address);
      expect(await token.balanceOf(f.carol.address)).to.equal(EDM_SUPPLY);
      expect(await token.balanceOf(f.admin.address)).to.equal(0n);
      expect(await token.owner()).to.equal(f.newAdmin.address);
      await expect(token.connect(f.admin).endPresale()).to.be.revertedWith("Ownable: caller is not the owner");
      // and it is accepted as the L1 EDM of the bridge deployment
      const b = await B.deployEdmBridge(hre, { l1Signer: f.admin, l2Signer: f.admin, l1Bridge: f.addr.l1Bridge, l2Bridge: f.addr.l2Bridge, l1Edm: r.address });
      expect(b.l1Edm.address).to.equal(r.address);
    });

    it("local chain without owner and holder: the deployer keeps both (tests only)", async function () {
      const f = await loadFixture(deployBridgeFixture);
      const r = await B.deployTestL1Edm(hre, { l1Signer: f.admin });
      expect(r).to.include({ owner: f.admin.address, holder: f.admin.address, supplyTx: null, ownerTx: null });
    });

    it("a public testnet (chain id faked): deployed with the hand-over; refused before anything is sent when incomplete, and on Ethereum always", async function () {
      const f = await loadFixture(deployBridgeFixture);
      const options = (chainId, extra = {}) => ({
        l1Signer: signerOnChain(f.admin, chainId), owner: f.newAdmin.address, holder: f.carol.address, keys: { l1KeyGiven: true }, ...extra,
      });
      const block = await ethers.provider.getBlockNumber();
      await rejects(B.deployTestL1Edm(hre, options(1)), /refusing to deploy the test EDM on L1 chain 1:[\s\S]*is Ethereum/);
      await rejects(B.deployTestL1Edm(hre, options(11155111, { keys: {} })), /EDMA_L1_DEPLOYER_KEY is required/);
      await rejects(B.deployTestL1Edm(hre, options(11155111, { owner: undefined })), /TEST_EDM_OWNER_ADDRESS is required/);
      await rejects(B.deployTestL1Edm(hre, options(11155111, { holder: f.admin.address })), /TEST_EDM_HOLDER_ADDRESS is the L1 deployer/);
      expect(await ethers.provider.getBlockNumber()).to.equal(block);
      const r = await B.deployTestL1Edm(hre, options(11155111));
      expect(r).to.include({ l1ChainId: 11155111, owner: f.newAdmin.address, holder: f.carol.address });
      expect(r.supplyTx).to.be.a("string");
      expect(r.ownerTx).to.be.a("string");
    });

    it("testEdmOptionsFromEnv: the L1 RPC is required; addresses are validated", async function () {
      await rejects(B.testEdmOptionsFromEnv(hre, {}), /EDMA_L1_RPC_URL is required/);
    });

    it("deploy-test-edm.js has no logic of its own: it calls testEdmOptionsFromEnv and deployTestL1Edm and records `testEdm`", function () {
      const source = require("fs").readFileSync(require("path").join(__dirname, "../../script/bridge/deploy-test-edm.js"), "utf8");
      expect(source).to.match(/B\.testEdmOptionsFromEnv\(hre\)/);
      expect(source).to.match(/B\.deployTestL1Edm\(hre, /);
      expect(source).to.match(/B\.writeOut\("bridge-addresses\.json", \{ testEdm: result \}\)/);
      expect(source).to.not.match(/getContractFactory|transferOwnership/);
    });
  });
});
