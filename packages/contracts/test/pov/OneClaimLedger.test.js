const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const { id, APP_A, APP_B } = require("./_fixture");

describe("OneClaimLedger", function () {
  async function deploy() {
    const [deployer, gateEoa, stranger, other] = await ethers.getSigners();
    const ledger = await (await ethers.getContractFactory("OneClaimLedger")).deploy();
    return { ledger, deployer, gateEoa, stranger, other };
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
