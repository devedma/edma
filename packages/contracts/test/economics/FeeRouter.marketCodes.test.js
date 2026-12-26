// The fee codes of market orders in the FeeRouter (configuration only; FeeRouter's code is
// unchanged): TRANSFER_FEE (100 bps, cumulative cap 100 bps) and MARKET_RELEASE_FEE (0 bps,
// cumulative cap 1 bps), as the deploy script sets them, and how the router treats them.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");

const TRANSFER_FEE = ethers.id("TRANSFER_FEE");
const MARKET_RELEASE_FEE = ethers.id("MARKET_RELEASE_FEE");
const CORRIDOR = ethers.id("corridor.AE-IN");

describe("FeeRouter / fee codes of market orders", function () {
  async function deploy() {
    const [admin, stranger] = await ethers.getSigners();
    const router = await (await ethers.getContractFactory("FeeRouter")).deploy(admin.address, 0);
    return { router, admin, stranger };
  }

  it("unset codes are not active: feeTerms and quote revert FeeCodeNotActive", async function () {
    const { router } = await loadFixture(deploy);
    for (const code of [TRANSFER_FEE, MARKET_RELEASE_FEE]) {
      await expect(router.feeTerms(CORRIDOR, code)).to.be.revertedWithCustomError(router, "FeeCodeNotActive").withArgs(code);
      await expect(router.quote(CORRIDOR, code, 1n, 1n, 0n)).to.be.revertedWithCustomError(router, "FeeCodeNotActive");
      expect((await router.effectiveFee(CORRIDOR, code)).active).to.equal(false);
    }
  });

  it("the deploy terms are accepted and read back: transfer 100 / 100, market release 0 / 1", async function () {
    const { router, admin } = await loadFixture(deploy);
    await expect(router.connect(admin).setGlobalFee(TRANSFER_FEE, 100, 100)).to.emit(router, "GlobalFeeSet").withArgs(TRANSFER_FEE, 100, 100);
    await expect(router.connect(admin).setGlobalFee(MARKET_RELEASE_FEE, 0, 1)).to.emit(router, "GlobalFeeSet").withArgs(MARKET_RELEASE_FEE, 0, 1);
    expect(await router.feeTerms(CORRIDOR, TRANSFER_FEE)).to.deep.equal([100n, 100n]);
    expect(await router.feeTerms(CORRIDOR, MARKET_RELEASE_FEE)).to.deep.equal([0n, 1n]);
    // the milestone fee of ordinary orders is untouched
    expect(await router.feeTerms(CORRIDOR, await router.FEE_MILESTONE())).to.deep.equal([50n, 150n]);
    // a zero rate gives a zero fee whatever the caps
    const [fee] = await router.computeFee(1_000_000n, 0, 5_000n, 1, 1_000_000n, 0);
    expect(fee).to.equal(0n);
  });

  it("the router's bounds apply to the new codes: rate ≤ 1000, cumulative cap 1..1000; default admin only", async function () {
    const { router, admin, stranger } = await loadFixture(deploy);
    await expect(router.connect(admin).setGlobalFee(TRANSFER_FEE, 1001, 1000)).to.be.revertedWithCustomError(router, "RateTooHigh");
    await expect(router.connect(admin).setGlobalFee(MARKET_RELEASE_FEE, 0, 0)).to.be.revertedWithCustomError(router, "InvalidCumulativeCap");
    await expect(router.connect(admin).setGlobalFee(TRANSFER_FEE, 100, 1001)).to.be.revertedWithCustomError(router, "InvalidCumulativeCap");
    await expect(router.connect(stranger).setGlobalFee(TRANSFER_FEE, 100, 100)).to.be.revertedWithCustomError(router, "AccessControlUnauthorizedAccount");
  });

  it("a corridor override needs the global code first, and then wins for its corridor only", async function () {
    const { router, admin } = await loadFixture(deploy);
    await expect(router.connect(admin).setCorridorOverride(CORRIDOR, TRANSFER_FEE, 50, 50)).to.be.revertedWithCustomError(router, "FeeCodeNotActive");
    await router.connect(admin).setGlobalFee(TRANSFER_FEE, 100, 100);
    await router.connect(admin).setCorridorOverride(CORRIDOR, TRANSFER_FEE, 50, 50);
    expect(await router.feeTerms(CORRIDOR, TRANSFER_FEE)).to.deep.equal([50n, 50n]);
    expect(await router.feeTerms(ethers.ZeroHash, TRANSFER_FEE)).to.deep.equal([100n, 100n]);
  });

  it("the codes are the constants TradeSettlement reads", async function () {
    const artifact = await require("hardhat").artifacts.readArtifact("TradeSettlement");
    const iface = new ethers.Interface(artifact.abi);
    expect(iface.getFunction("FEE_TRANSFER")).to.not.equal(null);
    expect(iface.getFunction("FEE_MARKET_RELEASE")).to.not.equal(null);
    expect(TRANSFER_FEE).to.equal(ethers.keccak256(ethers.toUtf8Bytes("TRANSFER_FEE")));
    expect(MARKET_RELEASE_FEE).to.equal(ethers.keccak256(ethers.toUtf8Bytes("MARKET_RELEASE_FEE")));
  });
});
