const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const { id, APP_A, APP_B } = require("./_fixture");

describe("OneClaimLedger", function () {
  // The gate must be a contract whose `ledger()` is this ledger (GateLedgerMismatch otherwise).
  // A LedgerGateStub plays the gate; its address is impersonated so `claim` can be called from it.
  async function stubSigner(stub) {
    const addr = await stub.getAddress();
    await ethers.provider.send("hardhat_impersonateAccount", [addr]);
    await ethers.provider.send("hardhat_setBalance", [addr, "0x56BC75E2D63100000"]);
    return ethers.getSigner(addr);
  }

  async function deploy() {
    const [deployer, stranger] = await ethers.getSigners();
    const ledger = await (await ethers.getContractFactory("OneClaimLedger")).deploy();
    const Stub = await ethers.getContractFactory("LedgerGateStub");
    const stub = await Stub.deploy(await ledger.getAddress());
    const otherStub = await Stub.deploy(await ledger.getAddress());
    const gateEoa = await stubSigner(stub); // name kept: the account that acts as the gate
    const other = await stubSigner(otherStub);
    return { ledger, deployer, gateEoa, stranger, other, Stub };
  }

  async function withGate() {
    const f = await deploy();
    await f.ledger.connect(f.deployer).setGate(f.gateEoa.address);
    return f;
  }

  const KEY = id("key.1");
  const REC = id("record.1");

  describe("setGate", function () {
    it("starts without a gate and records the deployer", async function () {
      const { ledger, deployer } = await loadFixture(deploy);
      expect(await ledger.gate()).to.equal(ethers.ZeroAddress);
      expect(await ledger.deployer()).to.equal(deployer.address);
      expect(await ledger.claimCount()).to.equal(0);
    });

    it("only the deployer", async function () {
      const { ledger, stranger, gateEoa } = await loadFixture(deploy);
      await expect(ledger.connect(stranger).setGate(gateEoa.address))
        .to.be.revertedWithCustomError(ledger, "NotDeployer");
    });

    it("rejects zero", async function () {
      const { ledger, deployer } = await loadFixture(deploy);
      await expect(ledger.connect(deployer).setGate(ethers.ZeroAddress))
        .to.be.revertedWithCustomError(ledger, "ZeroAddress");
    });

    it("sets once, emits, and can never be changed", async function () {
      const { ledger, deployer, gateEoa, other } = await loadFixture(deploy);
      await expect(ledger.connect(deployer).setGate(gateEoa.address))
        .to.emit(ledger, "GateSet").withArgs(gateEoa.address);
      expect(await ledger.gate()).to.equal(gateEoa.address);
      await expect(ledger.connect(deployer).setGate(other.address))
        .to.be.revertedWithCustomError(ledger, "GateAlreadySet");
      await expect(ledger.connect(deployer).setGate(gateEoa.address))
        .to.be.revertedWithCustomError(ledger, "GateAlreadySet");
      expect(await ledger.gate()).to.equal(gateEoa.address);
    });
  });

  describe("setGate: the gate must name this ledger", function () {
    it("rejects an account without code", async function () {
      const { ledger, deployer, stranger } = await loadFixture(deploy);
      await expect(ledger.connect(deployer).setGate(stranger.address))
        .to.be.revertedWithCustomError(ledger, "GateLedgerMismatch").withArgs(stranger.address);
    });

    it("rejects a gate of another ledger", async function () {
      const { ledger, deployer, Stub } = await loadFixture(deploy);
      const otherLedger = await (await ethers.getContractFactory("OneClaimLedger")).deploy();
      const foreign = await Stub.deploy(await otherLedger.getAddress());
      await expect(ledger.connect(deployer).setGate(await foreign.getAddress()))
        .to.be.revertedWithCustomError(ledger, "GateLedgerMismatch").withArgs(await foreign.getAddress());
      expect(await ledger.gate()).to.equal(ethers.ZeroAddress);
    });

    it("rejects a contract without ledger()", async function () {
      const { ledger, deployer } = await loadFixture(deploy);
      const noLedger = await (await ethers.getContractFactory("OneClaimLedger")).deploy();
      await expect(ledger.connect(deployer).setGate(await noLedger.getAddress()))
        .to.be.revertedWithCustomError(ledger, "GateLedgerMismatch");
    });

    it("accepts a real PoVGate built on this ledger, refuses one built on another", async function () {
      const [admin] = await ethers.getSigners();
      const registry = await (await ethers.getContractFactory("PoVRegistry")).deploy(admin.address);
      const ledger = await (await ethers.getContractFactory("OneClaimLedger")).deploy();
      const otherLedger = await (await ethers.getContractFactory("OneClaimLedger")).deploy();
      const Gate = await ethers.getContractFactory("PoVGate");
      const wrong = await Gate.deploy(await registry.getAddress(), await otherLedger.getAddress());
      await expect(ledger.setGate(await wrong.getAddress()))
        .to.be.revertedWithCustomError(ledger, "GateLedgerMismatch");
      const right = await Gate.deploy(await registry.getAddress(), await ledger.getAddress());
      await expect(ledger.setGate(await right.getAddress())).to.emit(ledger, "GateSet");
    });
  });

  describe("claim", function () {
    it("nobody can claim before the gate is set", async function () {
      const { ledger, deployer } = await loadFixture(deploy);
      await expect(ledger.connect(deployer).claim(KEY, REC, APP_A))
        .to.be.revertedWithCustomError(ledger, "NotGate");
    });

    it("only the gate", async function () {
      const { ledger, deployer, stranger } = await loadFixture(withGate);
      for (const s of [deployer, stranger]) {
        await expect(ledger.connect(s).claim(KEY, REC, APP_A)).to.be.revertedWithCustomError(ledger, "NotGate");
      }
    });

    it("claims a free key, emits FactClaimed and counts", async function () {
      const { ledger, gateEoa } = await loadFixture(withGate);
      expect(await ledger.isClaimed(KEY)).to.equal(false);
      expect(await ledger.claimedBy(KEY)).to.equal(ethers.ZeroHash);

      await expect(ledger.connect(gateEoa).claim(KEY, REC, APP_A))
        .to.emit(ledger, "FactClaimed").withArgs(KEY, REC, APP_A);
      expect(await ledger.isClaimed(KEY)).to.equal(true);
      expect(await ledger.claimedBy(KEY)).to.equal(REC);
      expect(await ledger.claimCount()).to.equal(1);

      await ledger.connect(gateEoa).claim(id("key.2"), id("record.2"), APP_B);
      expect(await ledger.claimCount()).to.equal(2);
      expect(await ledger.claimedBy(KEY)).to.equal(REC);
    });

    it("reverts when the key is already claimed, by the same or another record or application", async function () {
      const { ledger, gateEoa } = await loadFixture(withGate);
      await ledger.connect(gateEoa).claim(KEY, REC, APP_A);
      await expect(ledger.connect(gateEoa).claim(KEY, REC, APP_A))
        .to.be.revertedWithCustomError(ledger, "AlreadyClaimed").withArgs(KEY, REC);
      await expect(ledger.connect(gateEoa).claim(KEY, id("record.2"), APP_B))
        .to.be.revertedWithCustomError(ledger, "AlreadyClaimed").withArgs(KEY, REC);
      expect(await ledger.claimedBy(KEY)).to.equal(REC);
      expect(await ledger.claimCount()).to.equal(1);
    });

    it("rejects a zero record id (zero means free)", async function () {
      const { ledger, gateEoa } = await loadFixture(withGate);
      await expect(ledger.connect(gateEoa).claim(KEY, ethers.ZeroHash, APP_A))
        .to.be.revertedWithCustomError(ledger, "ZeroRecordId");
      expect(await ledger.isClaimed(KEY)).to.equal(false);
    });
  });
});
