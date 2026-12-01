const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");

// Tests for three contracts that are used as they are: ETT, CertificateNFT, ParameterStore.
// Every test starts from a fixture snapshot, so no test depends on another.

const id = (s) => ethers.id(s);
const ZERO32 = ethers.ZeroHash;
const ZERO_ADDR = ethers.ZeroAddress;

async function blockTime(tx) {
  const receipt = await (await tx).wait();
  return BigInt((await ethers.provider.getBlock(receipt.blockNumber)).timestamp);
}

// ══════════════════════════════════════════════════════════════════════════════
describe("ETT", function () {
  async function deploy() {
    const [admin, settlement, producer, producer2, stranger] = await ethers.getSigners();
    const ETT = await ethers.getContractFactory("ETT");
    const ett = await ETT.deploy(admin.address);
    await ett.connect(admin).setSettlementController(settlement.address);
    return { ETT, ett, admin, settlement, producer, producer2, stranger };
  }

  const mintArgs = (producer, kWh = 47, tag = "1") =>
    [producer.address, id("DEVICE" + tag), 1700000000, 1700003600, kWh, id("POV" + tag), id("CLAIM" + tag)];

  describe("constructor and admin", function () {
    it("stores the admin and starts with no settlement controller", async function () {
      const [admin] = await ethers.getSigners();
      const ETT = await ethers.getContractFactory("ETT");
      const ett = await ETT.deploy(admin.address);
      expect(await ett.admin()).to.equal(admin.address);
      expect(await ett.settlementController()).to.equal(ZERO_ADDR);
      expect(await ett.totalMinted()).to.equal(0n);
      expect(await ett.totalConsumed()).to.equal(0n);
    });

    it("rejects a zero admin", async function () {
      const ETT = await ethers.getContractFactory("ETT");
      await expect(ETT.deploy(ZERO_ADDR)).to.be.revertedWith("ETT: zero admin");
    });

    it("setSettlementController: admin only", async function () {
      const { ett, admin, settlement, stranger } = await loadFixture(deploy);
      await expect(ett.connect(stranger).setSettlementController(stranger.address))
        .to.be.revertedWith("ETT: not admin");
      await expect(ett.connect(settlement).setSettlementController(stranger.address))
        .to.be.revertedWith("ETT: not admin");
      expect(await ett.settlementController()).to.equal(settlement.address);

      await ett.connect(admin).setSettlementController(stranger.address);
      expect(await ett.settlementController()).to.equal(stranger.address);
      // the previous controller has lost access, the new one has it
      await expect(ett.connect(settlement).mint(...mintArgs(stranger))).to.be.revertedWith("ETT: not settlement");
      await ett.connect(stranger).mint(...mintArgs(stranger));
      expect(await ett.totalMinted()).to.equal(1n);
    });

    it("is not transferable: the ABI has no transfer or approval function", async function () {
      const { ett } = await loadFixture(deploy);
      const names = ett.interface.fragments.filter((f) => f.type === "function").map((f) => f.name);
      for (const n of names) {
        expect(n.toLowerCase()).to.not.include("transfer");
        expect(n.toLowerCase()).to.not.include("approve");
      }
    });
  });

  describe("mint", function () {
    it("mints, stores every field and tracks the producer", async function () {
      const { ett, settlement, producer } = await loadFixture(deploy);
      expect(await ett.connect(settlement).mint.staticCall(...mintArgs(producer))).to.equal(1n);
      const tx = ett.connect(settlement).mint(...mintArgs(producer));
      await expect(tx).to.emit(ett, "ETTMinted").withArgs(1, producer.address, id("DEVICE1"), 47, id("POV1"));
      const ts = await blockTime(tx);

      const t = await ett.getToken(1);
      expect(t.id).to.equal(1n);
      expect(t.deviceId).to.equal(id("DEVICE1"));
      expect(t.windowStart).to.equal(1700000000n);
      expect(t.windowEnd).to.equal(1700003600n);
      expect(t.kWh).to.equal(47n);
      expect(t.povHash).to.equal(id("POV1"));
      expect(t.claimId).to.equal(id("CLAIM1"));
      expect(t.producer).to.equal(producer.address);
      expect(t.mintedAt).to.equal(ts);
      expect(t.consumed).to.equal(false);

      // public mapping getter returns the same record
      const raw = await ett.tokens(1);
      expect(raw.kWh).to.equal(47n);
      expect(raw.producer).to.equal(producer.address);

      expect(await ett.totalMinted()).to.equal(1n);
      expect(await ett.getProducerTokenCount(producer.address)).to.equal(1n);
      expect(await ett.producerTokens(producer.address, 0)).to.equal(1n);
    });

    it("assigns sequential ids and keeps a list per producer", async function () {
      const { ett, settlement, producer, producer2 } = await loadFixture(deploy);
      await ett.connect(settlement).mint(...mintArgs(producer, 10, "a"));
      await ett.connect(settlement).mint(...mintArgs(producer2, 20, "b"));
      await ett.connect(settlement).mint(...mintArgs(producer, 30, "c"));
      expect(await ett.totalMinted()).to.equal(3n);
      expect(await ett.getProducerTokenCount(producer.address)).to.equal(2n);
      expect(await ett.getProducerTokenCount(producer2.address)).to.equal(1n);
      expect(await ett.producerTokens(producer.address, 0)).to.equal(1n);
      expect(await ett.producerTokens(producer.address, 1)).to.equal(3n);
      expect(await ett.producerTokens(producer2.address, 0)).to.equal(2n);
      expect((await ett.getToken(3)).kWh).to.equal(30n);
    });

    it("only the settlement controller can mint", async function () {
      const { ett, admin, producer, stranger } = await loadFixture(deploy);
      for (const caller of [admin, producer, stranger]) {
        await expect(ett.connect(caller).mint(...mintArgs(producer))).to.be.revertedWith("ETT: not settlement");
      }
      expect(await ett.totalMinted()).to.equal(0n);
    });

    it("rejects a zero producer", async function () {
      const { ett, settlement } = await loadFixture(deploy);
      await expect(ett.connect(settlement).mint(ZERO_ADDR, id("D"), 100, 200, 50, id("P"), id("C")))
        .to.be.revertedWith("ETT: zero producer");
    });

    it("rejects less than 10 kWh; exactly 10 is accepted", async function () {
      const { ett, settlement, producer } = await loadFixture(deploy);
      await expect(ett.connect(settlement).mint(...mintArgs(producer, 0))).to.be.revertedWith("ETT: minimum 10 kWh");
      await expect(ett.connect(settlement).mint(...mintArgs(producer, 9))).to.be.revertedWith("ETT: minimum 10 kWh");
      await ett.connect(settlement).mint(...mintArgs(producer, 10));
      expect((await ett.getToken(1)).kWh).to.equal(10n);
    });

    it("rejects a window that does not end after it starts", async function () {
      const { ett, settlement, producer } = await loadFixture(deploy);
      const s = ett.connect(settlement);
      await expect(s.mint(producer.address, id("D"), 200, 200, 50, id("P"), id("C")))
        .to.be.revertedWith("ETT: invalid window");
      await expect(s.mint(producer.address, id("D"), 201, 200, 50, id("P"), id("C")))
        .to.be.revertedWith("ETT: invalid window");
      await s.mint(producer.address, id("D"), 200, 201, 50, id("P"), id("C"));
      expect(await ett.totalMinted()).to.equal(1n);
    });

    it("an unknown token id reads as an empty record", async function () {
      const { ett } = await loadFixture(deploy);
      const t = await ett.getToken(42);
      expect(t.id).to.equal(0n);
      expect(t.producer).to.equal(ZERO_ADDR);
      expect(await ett.getProducerTokenCount(ZERO_ADDR)).to.equal(0n);
    });
  });

  describe("consume", function () {
    async function minted() {
      const f = await deploy();
      await f.ett.connect(f.settlement).mint(...mintArgs(f.producer, 30, "a"));
      await f.ett.connect(f.settlement).mint(...mintArgs(f.producer, 20, "b"));
      await f.ett.connect(f.settlement).mint(...mintArgs(f.producer2, 15, "c"));
      return f;
    }

    it("marks one token consumed", async function () {
      const { ett, settlement } = await loadFixture(minted);
      await expect(ett.connect(settlement).consume(2, id("CLE_AGGREGATE")))
        .to.emit(ett, "ETTConsumed").withArgs(2, id("CLE_AGGREGATE"));
      expect((await ett.getToken(2)).consumed).to.equal(true);
      expect((await ett.getToken(1)).consumed).to.equal(false);
      expect((await ett.getToken(3)).consumed).to.equal(false);
      expect(await ett.totalConsumed()).to.equal(1n);
      expect(await ett.totalMinted()).to.equal(3n);
    });

    it("only the settlement controller can consume", async function () {
      const { ett, admin, producer, stranger } = await loadFixture(minted);
      for (const caller of [admin, producer, stranger]) {
        await expect(ett.connect(caller).consume(1, id("R"))).to.be.revertedWith("ETT: not settlement");
      }
      expect((await ett.getToken(1)).consumed).to.equal(false);
    });

    it("rejects an unknown token", async function () {
      const { ett, settlement } = await loadFixture(minted);
      await expect(ett.connect(settlement).consume(0, id("R"))).to.be.revertedWith("ETT: not found");
      await expect(ett.connect(settlement).consume(4, id("R"))).to.be.revertedWith("ETT: not found");
    });

    it("rejects a second consume", async function () {
      const { ett, settlement } = await loadFixture(minted);
      await ett.connect(settlement).consume(1, id("R"));
      await expect(ett.connect(settlement).consume(1, id("R"))).to.be.revertedWith("ETT: already consumed");
      expect(await ett.totalConsumed()).to.equal(1n);
    });
  });

  describe("consumeBatch", function () {
    async function minted() {
      const f = await deploy();
      await f.ett.connect(f.settlement).mint(...mintArgs(f.producer, 30, "a"));
      await f.ett.connect(f.settlement).mint(...mintArgs(f.producer, 20, "b"));
      await f.ett.connect(f.settlement).mint(...mintArgs(f.producer2, 15, "c"));
      return f;
    }

    it("returns the total kWh of the batch and consumes each token", async function () {
      const { ett, settlement } = await loadFixture(minted);
      // the return value of a transaction is not visible to an EOA: read it with a static call
      expect(await ett.connect(settlement).consumeBatch.staticCall([1, 2], id("AGG"))).to.equal(50n);
      expect(await ett.connect(settlement).consumeBatch.staticCall([1, 2, 3], id("AGG"))).to.equal(65n);
      expect(await ett.connect(settlement).consumeBatch.staticCall([3], id("AGG"))).to.equal(15n);
      expect(await ett.totalConsumed()).to.equal(0n); // static calls changed nothing

      const tx = ett.connect(settlement).consumeBatch([1, 3], id("AGG"));
      await expect(tx).to.emit(ett, "ETTConsumed").withArgs(1, id("AGG"));
      await expect(tx).to.emit(ett, "ETTConsumed").withArgs(3, id("AGG"));
      expect((await ett.getToken(1)).consumed).to.equal(true);
      expect((await ett.getToken(2)).consumed).to.equal(false);
      expect((await ett.getToken(3)).consumed).to.equal(true);
      expect(await ett.totalConsumed()).to.equal(2n);
    });

    it("an empty batch returns 0 and changes nothing", async function () {
      const { ett, settlement } = await loadFixture(minted);
      expect(await ett.connect(settlement).consumeBatch.staticCall([], id("AGG"))).to.equal(0n);
      await ett.connect(settlement).consumeBatch([], id("AGG"));
      expect(await ett.totalConsumed()).to.equal(0n);
    });

    it("only the settlement controller can batch-consume", async function () {
      const { ett, admin, producer, stranger } = await loadFixture(minted);
      for (const caller of [admin, producer, stranger]) {
        await expect(ett.connect(caller).consumeBatch([1], id("R"))).to.be.revertedWith("ETT: not settlement");
      }
    });

    it("reverts as a whole on an unknown, already-consumed or duplicated id", async function () {
      const { ett, settlement } = await loadFixture(minted);
      const s = ett.connect(settlement);
      await expect(s.consumeBatch([1, 99], id("R"))).to.be.revertedWith("ETT: invalid");
      await expect(s.consumeBatch([0], id("R"))).to.be.revertedWith("ETT: invalid");
      await expect(s.consumeBatch([1, 2, 1], id("R"))).to.be.revertedWith("ETT: invalid"); // duplicate
      // nothing was consumed by the failed batches
      expect(await ett.totalConsumed()).to.equal(0n);
      expect((await ett.getToken(1)).consumed).to.equal(false);

      await s.consume(2, id("R"));
      await expect(s.consumeBatch([1, 2], id("R"))).to.be.revertedWith("ETT: invalid");
      expect((await ett.getToken(1)).consumed).to.equal(false);
      expect(await ett.totalConsumed()).to.equal(1n);
    });
  });
});

// ══════════════════════════════════════════════════════════════════════════════
describe("CertificateNFT", function () {
  const CORRIDOR = id("CORRIDOR_US_PJM");

  async function deploy() {
    const [admin, settlement, buyer, other, stranger] = await ethers.getSigners();
    const Cert = await ethers.getContractFactory("CertificateNFT");
    const cert = await Cert.deploy(admin.address);
    await cert.connect(admin).setSettlementController(settlement.address);
    return { Cert, cert, admin, settlement, buyer, other, stranger };
  }

  async function minted() {
    const f = await deploy();
    await f.cert.connect(f.settlement).mint(
      f.buyer.address, id("REC"), id("PJM-GATS"), "SERIAL-001", CORRIDOR, id("POV"), [1, 2, 3]
    );
    return f;
  }

  describe("constructor and admin", function () {
    it("has name and symbol, stores the admin, starts with no settlement controller", async function () {
      const [admin] = await ethers.getSigners();
      const Cert = await ethers.getContractFactory("CertificateNFT");
      const cert = await Cert.deploy(admin.address);
      expect(await cert.name()).to.equal("EDMA Certificate");
      expect(await cert.symbol()).to.equal("EDMA-CERT");
      expect(await cert.admin()).to.equal(admin.address);
      expect(await cert.settlementController()).to.equal(ZERO_ADDR);
      expect(await cert.totalMinted()).to.equal(0n);
      expect(await cert.totalRetired()).to.equal(0n);
    });

    it("rejects a zero admin", async function () {
      const Cert = await ethers.getContractFactory("CertificateNFT");
      await expect(Cert.deploy(ZERO_ADDR)).to.be.revertedWith("CertNFT: zero admin");
    });

    it("setSettlementController: admin only", async function () {
      const { cert, admin, settlement, stranger, buyer } = await loadFixture(deploy);
      await expect(cert.connect(stranger).setSettlementController(stranger.address))
        .to.be.revertedWith("CertNFT: not admin");
      await expect(cert.connect(settlement).setSettlementController(stranger.address))
        .to.be.revertedWith("CertNFT: not admin");
      expect(await cert.settlementController()).to.equal(settlement.address);

      await cert.connect(admin).setSettlementController(stranger.address);
      expect(await cert.settlementController()).to.equal(stranger.address);
      await expect(
        cert.connect(settlement).mint(buyer.address, id("REC"), id("REG"), "S", CORRIDOR, id("P"), [])
      ).to.be.revertedWith("CertNFT: not settlement");
    });
  });

  describe("mint", function () {
    it("mints to the recipient and stores the certificate data", async function () {
      const { cert, settlement, buyer } = await loadFixture(deploy);
      const args = [buyer.address, id("REC"), id("PJM-GATS"), "SERIAL-001", CORRIDOR, id("POV"), [1, 2, 3]];
      expect(await cert.connect(settlement).mint.staticCall(...args)).to.equal(1n);
      const tx = cert.connect(settlement).mint(...args);
      await expect(tx).to.emit(cert, "CertificateMinted").withArgs(1, id("REC"), id("PJM-GATS"), "SERIAL-001");
      await expect(tx).to.emit(cert, "Transfer").withArgs(ZERO_ADDR, buyer.address, 1);
      const ts = await blockTime(tx);

      expect(await cert.ownerOf(1)).to.equal(buyer.address);
      expect(await cert.balanceOf(buyer.address)).to.equal(1n);
      expect(await cert.totalMinted()).to.equal(1n);
      expect(await cert.isRetired(1)).to.equal(false);

      const c = await cert.getCert(1);
      expect(c.certType).to.equal(id("REC"));
      expect(c.registryId).to.equal(id("PJM-GATS"));
      expect(c.serialNumber).to.equal("SERIAL-001");
      expect(c.corridorId).to.equal(CORRIDOR);
      expect(c.povHash).to.equal(id("POV"));
      expect(c.sourceETTs).to.deep.equal([1n, 2n, 3n]);
      expect(c.mintedAt).to.equal(ts);
      expect(c.retired).to.equal(false);
      expect(c.retirementReceiptId).to.equal(ZERO32);
      expect(c.retiredAt).to.equal(0n);

      // public mapping getter (omits the array)
      const raw = await cert.certs(1);
      expect(raw.serialNumber).to.equal("SERIAL-001");
      expect(raw.retired).to.equal(false);
    });

    it("assigns sequential ids", async function () {
      const { cert, settlement, buyer, other } = await loadFixture(minted);
      await cert.connect(settlement).mint(other.address, id("GO"), id("AIB"), "S-2", CORRIDOR, id("P2"), []);
      expect(await cert.totalMinted()).to.equal(2n);
      expect(await cert.ownerOf(1)).to.equal(buyer.address);
      expect(await cert.ownerOf(2)).to.equal(other.address);
      expect((await cert.getCert(2)).sourceETTs).to.deep.equal([]);
      expect((await cert.getCert(2)).certType).to.equal(id("GO"));
    });

    it("only the settlement controller can mint", async function () {
      const { cert, admin, buyer, stranger } = await loadFixture(deploy);
      for (const caller of [admin, buyer, stranger]) {
        await expect(
          cert.connect(caller).mint(buyer.address, id("REC"), id("REG"), "S", CORRIDOR, id("P"), [])
        ).to.be.revertedWith("CertNFT: not settlement");
      }
      expect(await cert.totalMinted()).to.equal(0n);
    });

    it("rejects the zero address as recipient (ERC-721 rule) and does not consume an id", async function () {
      const { cert, settlement, buyer } = await loadFixture(deploy);
      await expect(
        cert.connect(settlement).mint(ZERO_ADDR, id("REC"), id("REG"), "S", CORRIDOR, id("P"), [])
      ).to.be.revertedWithCustomError(cert, "ERC721InvalidReceiver").withArgs(ZERO_ADDR);
      expect(await cert.totalMinted()).to.equal(0n);
      await cert.connect(settlement).mint(buyer.address, id("REC"), id("REG"), "S", CORRIDOR, id("P"), []);
      expect(await cert.ownerOf(1)).to.equal(buyer.address);
    });
  });

  describe("transfer before retirement", function () {
    it("an unretired certificate is an ordinary ERC-721", async function () {
      const { cert, buyer, other, stranger } = await loadFixture(minted);
      await cert.connect(buyer).transferFrom(buyer.address, other.address, 1);
      expect(await cert.ownerOf(1)).to.equal(other.address);
      await cert.connect(other).approve(stranger.address, 1);
      await cert.connect(stranger)["safeTransferFrom(address,address,uint256)"](other.address, buyer.address, 1);
      expect(await cert.ownerOf(1)).to.equal(buyer.address);
    });

    it("a non-owner without approval cannot transfer", async function () {
      const { cert, buyer, stranger } = await loadFixture(minted);
      await expect(cert.connect(stranger).transferFrom(buyer.address, stranger.address, 1))
        .to.be.revertedWithCustomError(cert, "ERC721InsufficientApproval");
    });
  });

  describe("retire", function () {
    it("retires irreversibly and records receipt and time", async function () {
      const { cert, settlement, buyer } = await loadFixture(minted);
      const tx = cert.connect(settlement).retire(1, id("RECEIPT"));
      const ts = await blockTime(tx);
      await expect(tx).to.emit(cert, "CertificateRetired").withArgs(1, id("RECEIPT"), ts);

      expect(await cert.isRetired(1)).to.equal(true);
      expect(await cert.totalRetired()).to.equal(1n);
      const c = await cert.getCert(1);
      expect(c.retired).to.equal(true);
      expect(c.retirementReceiptId).to.equal(id("RECEIPT"));
      expect(c.retiredAt).to.equal(ts);
      // retirement keeps the token with its owner
      expect(await cert.ownerOf(1)).to.equal(buyer.address);
    });

    it("only the settlement controller can retire (not even the owner)", async function () {
      const { cert, admin, buyer, stranger } = await loadFixture(minted);
      for (const caller of [admin, buyer, stranger]) {
        await expect(cert.connect(caller).retire(1, id("R"))).to.be.revertedWith("CertNFT: not settlement");
      }
      expect(await cert.isRetired(1)).to.equal(false);
    });

    it("rejects a double retirement", async function () {
      const { cert, settlement } = await loadFixture(minted);
      await cert.connect(settlement).retire(1, id("R1"));
      await expect(cert.connect(settlement).retire(1, id("R2"))).to.be.revertedWith("CertNFT: already retired");
      expect(await cert.totalRetired()).to.equal(1n);
      expect((await cert.getCert(1)).retirementReceiptId).to.equal(id("R1"));
    });

    it("reverts for a token that does not exist", async function () {
      // With OpenZeppelin v5, ownerOf() itself reverts for an unknown token, so the contract's
      // own "CertNFT: not found" message can never be produced. The call still reverts.
      const { cert, settlement } = await loadFixture(minted);
      await expect(cert.connect(settlement).retire(99, id("R")))
        .to.be.revertedWithCustomError(cert, "ERC721NonexistentToken").withArgs(99);
      await expect(cert.connect(settlement).retire(0, id("R")))
        .to.be.revertedWithCustomError(cert, "ERC721NonexistentToken").withArgs(0);
      expect(await cert.totalRetired()).to.equal(0n);
      expect(await cert.isRetired(99)).to.equal(false);
    });

    it("freezes a retired certificate: owner, approved address and operator cannot move it", async function () {
      const { cert, settlement, buyer, other, stranger } = await loadFixture(minted);
      await cert.connect(buyer).approve(other.address, 1);
      await cert.connect(buyer).setApprovalForAll(stranger.address, true);
      await cert.connect(settlement).retire(1, id("R"));

      const frozen = "CertNFT: retired certificates are frozen";
      await expect(cert.connect(buyer).transferFrom(buyer.address, other.address, 1)).to.be.revertedWith(frozen);
      await expect(
        cert.connect(buyer)["safeTransferFrom(address,address,uint256)"](buyer.address, other.address, 1)
      ).to.be.revertedWith(frozen);
      await expect(cert.connect(other).transferFrom(buyer.address, other.address, 1)).to.be.revertedWith(frozen);
      await expect(cert.connect(stranger).transferFrom(buyer.address, stranger.address, 1)).to.be.revertedWith(frozen);
      expect(await cert.ownerOf(1)).to.equal(buyer.address);
    });

    it("retiring one certificate does not freeze another", async function () {
      const { cert, settlement, buyer, other } = await loadFixture(minted);
      await cert.connect(settlement).mint(buyer.address, id("REC"), id("REG"), "S-2", CORRIDOR, id("P"), []);
      await cert.connect(settlement).retire(1, id("R"));
      await cert.connect(buyer).transferFrom(buyer.address, other.address, 2);
      expect(await cert.ownerOf(2)).to.equal(other.address);
      expect(await cert.isRetired(2)).to.equal(false);
    });
  });
});

// ══════════════════════════════════════════════════════════════════════════════
describe("ParameterStore", function () {
  const HOUR = 3600n;
  const TIMELOCK = 72n * HOUR;

  async function deploy() {
    const [admin, newAdmin, stranger] = await ethers.getSigners();
    const Store = await ethers.getContractFactory("ParameterStore");
    const store = await Store.deploy(admin.address);
    const keys = {
      BUYER_REVIEW_WINDOW: await store.BUYER_REVIEW_WINDOW(),
      TOPUP_DEADLINE: await store.TOPUP_DEADLINE(),
      DEFAULT_FRESHNESS_WINDOW: await store.DEFAULT_FRESHNESS_WINDOW(),
      ATTESTOR_SUSPENSION_THRESHOLD: await store.ATTESTOR_SUSPENSION_THRESHOLD(),
    };
    return { Store, store, admin, newAdmin, stranger, keys };
  }

  /// BUYER_REVIEW_WINDOW 2h -> 3h proposed
  async function proposed() {
    const f = await deploy();
    const key = f.keys.BUYER_REVIEW_WINDOW;
    const tx = await f.store.connect(f.admin).proposeChange(key, 3n * HOUR);
    const proposedAt = await blockTime(tx);
    return { ...f, key, proposedAt, effectiveAfter: proposedAt + TIMELOCK };
  }

  describe("constructor", function () {
    it("stores the admin and the 72h timelock", async function () {
      const { store, admin } = await loadFixture(deploy);
      expect(await store.admin()).to.equal(admin.address);
      expect(await store.TIMELOCK_DURATION()).to.equal(TIMELOCK);
    });

    it("rejects a zero admin", async function () {
      const Store = await ethers.getContractFactory("ParameterStore");
      await expect(Store.deploy(ZERO_ADDR)).to.be.revertedWith("ParamStore: zero admin");
    });

    it("has the well-known keys", async function () {
      const { keys } = await loadFixture(deploy);
      for (const [name, value] of Object.entries(keys)) expect(value).to.equal(id(name));
    });

    it("has the default values and bounds", async function () {
      const { store, keys } = await loadFixture(deploy);
      const expected = [
        [keys.BUYER_REVIEW_WINDOW, 2n * HOUR, 0n, 4n * HOUR],
        [keys.TOPUP_DEADLINE, 48n * HOUR, 12n * HOUR, 96n * HOUR],
        [keys.DEFAULT_FRESHNESS_WINDOW, 1n * HOUR, 900n, 24n * HOUR],
        [keys.ATTESTOR_SUSPENSION_THRESHOLD, 50n, 10n, 200n],
      ];
      for (const [key, value, min, max] of expected) {
        expect(await store.get(key)).to.equal(value);
        expect(await store.params(key)).to.equal(value);
        const bounds = await store.getBounds(key);
        expect(bounds.min).to.equal(min);
        expect(bounds.max).to.equal(max);
        expect(await store.minBounds(key)).to.equal(min);
        expect(await store.maxBounds(key)).to.equal(max);
        const pending = await store.getPending(key);
        expect(pending.exists).to.equal(false);
      }
    });

    it("an unknown key reads as zero", async function () {
      const { store } = await loadFixture(deploy);
      expect(await store.get(id("NOPE"))).to.equal(0n);
      const bounds = await store.getBounds(id("NOPE"));
      expect(bounds.min).to.equal(0n);
      expect(bounds.max).to.equal(0n);
    });
  });

  describe("proposeChange", function () {
    it("records a pending change with a 72h timelock and leaves the value unchanged", async function () {
      const { store, admin, keys } = await loadFixture(deploy);
      const key = keys.BUYER_REVIEW_WINDOW;
      const tx = store.connect(admin).proposeChange(key, 3n * HOUR);
      const ts = await blockTime(tx);
      await expect(tx).to.emit(store, "ParameterChangeProposed").withArgs(key, 2n * HOUR, 3n * HOUR, ts + TIMELOCK);

      const pending = await store.getPending(key);
      expect(pending.newValue).to.equal(3n * HOUR);
      expect(pending.effectiveAfter).to.equal(ts + TIMELOCK);
      expect(pending.exists).to.equal(true);
      const raw = await store.pendingChanges(key);
      expect(raw.key).to.equal(key);
      expect(raw.newValue).to.equal(3n * HOUR);

      expect(await store.get(key)).to.equal(2n * HOUR);
    });

    it("admin only", async function () {
      const { store, stranger, keys } = await loadFixture(deploy);
      await expect(store.connect(stranger).proposeChange(keys.BUYER_REVIEW_WINDOW, 3n * HOUR))
        .to.be.revertedWith("ParamStore: not admin");
      expect((await store.getPending(keys.BUYER_REVIEW_WINDOW)).exists).to.equal(false);
    });

    it("rejects an unknown key", async function () {
      const { store, admin } = await loadFixture(deploy);
      await expect(store.connect(admin).proposeChange(id("NOPE"), 1)).to.be.revertedWith("ParamStore: unknown key");
      await expect(store.connect(admin).proposeChange(id("NOPE"), 0)).to.be.revertedWith("ParamStore: unknown key");
    });

    it("rejects values outside the bounds; the bounds themselves are accepted", async function () {
      const { store, admin, keys } = await loadFixture(deploy);
      const s = store.connect(admin);
      const oob = "ParamStore: out of bounds";
      // TOPUP_DEADLINE: 12h … 96h
      await expect(s.proposeChange(keys.TOPUP_DEADLINE, 12n * HOUR - 1n)).to.be.revertedWith(oob);
      await expect(s.proposeChange(keys.TOPUP_DEADLINE, 96n * HOUR + 1n)).to.be.revertedWith(oob);
      await expect(s.proposeChange(keys.TOPUP_DEADLINE, 0)).to.be.revertedWith(oob);
      expect((await store.getPending(keys.TOPUP_DEADLINE)).exists).to.equal(false);
      await s.proposeChange(keys.TOPUP_DEADLINE, 12n * HOUR);
      expect((await store.getPending(keys.TOPUP_DEADLINE)).newValue).to.equal(12n * HOUR);
      await s.proposeChange(keys.TOPUP_DEADLINE, 96n * HOUR);
      expect((await store.getPending(keys.TOPUP_DEADLINE)).newValue).to.equal(96n * HOUR);

      // BUYER_REVIEW_WINDOW: 0 … 4h
      await expect(s.proposeChange(keys.BUYER_REVIEW_WINDOW, 5n * HOUR)).to.be.revertedWith(oob);
      await expect(s.proposeChange(keys.BUYER_REVIEW_WINDOW, 4n * HOUR + 1n)).to.be.revertedWith(oob);
      await s.proposeChange(keys.BUYER_REVIEW_WINDOW, 0);
      expect((await store.getPending(keys.BUYER_REVIEW_WINDOW)).exists).to.equal(true);

      // ATTESTOR_SUSPENSION_THRESHOLD: 10 … 200
      await expect(s.proposeChange(keys.ATTESTOR_SUSPENSION_THRESHOLD, 9)).to.be.revertedWith(oob);
      await expect(s.proposeChange(keys.ATTESTOR_SUSPENSION_THRESHOLD, 201)).to.be.revertedWith(oob);
    });

    it("a new proposal for the same key replaces the old one and restarts the timelock", async function () {
      const { store, admin, key, effectiveAfter } = await loadFixture(proposed);
      await time.increase(71n * HOUR);
      const tx = await store.connect(admin).proposeChange(key, 1n * HOUR);
      const ts = await blockTime(tx);
      const pending = await store.getPending(key);
      expect(pending.newValue).to.equal(1n * HOUR);
      expect(pending.effectiveAfter).to.equal(ts + TIMELOCK);
      expect(pending.effectiveAfter > effectiveAfter).to.equal(true);

      // the first proposal's deadline no longer counts
      await time.increaseTo(effectiveAfter + 10n);
      await expect(store.connect(admin).executeChange(key)).to.be.revertedWith("ParamStore: timelock not expired");
      await time.increaseTo(ts + TIMELOCK);
      await store.connect(admin).executeChange(key);
      expect(await store.get(key)).to.equal(1n * HOUR);
    });

    it("pending changes of different keys are independent", async function () {
      const { store, admin, keys, key } = await loadFixture(proposed);
      await store.connect(admin).proposeChange(keys.ATTESTOR_SUSPENSION_THRESHOLD, 100);
      await store.connect(admin).cancelChange(key);
      expect((await store.getPending(key)).exists).to.equal(false);
      expect((await store.getPending(keys.ATTESTOR_SUSPENSION_THRESHOLD)).newValue).to.equal(100n);
    });
  });

  describe("executeChange", function () {
    it("reverts before the timelock expires, up to the last second", async function () {
      const { store, admin, key, effectiveAfter } = await loadFixture(proposed);
      await expect(store.connect(admin).executeChange(key)).to.be.revertedWith("ParamStore: timelock not expired");

      await time.increase(71n * HOUR);
      await expect(store.connect(admin).executeChange(key)).to.be.revertedWith("ParamStore: timelock not expired");

      // a transaction mined exactly one second before the deadline still fails
      await time.setNextBlockTimestamp(effectiveAfter - 1n);
      await ethers.provider.send("evm_setAutomine", [false]);
      let receipt;
      try {
        const tx = await store.connect(admin).executeChange(key, { gasLimit: 200000 });
        await ethers.provider.send("evm_mine", []);
        receipt = await ethers.provider.getTransactionReceipt(tx.hash);
      } finally {
        await ethers.provider.send("evm_setAutomine", [true]);
      }
      expect(receipt.status).to.equal(0);
      expect(BigInt((await ethers.provider.getBlock(receipt.blockNumber)).timestamp)).to.equal(effectiveAfter - 1n);
      expect(await store.get(key)).to.equal(2n * HOUR);
      expect((await store.getPending(key)).exists).to.equal(true);
    });

    it("executes at exactly the deadline", async function () {
      const { store, admin, key, effectiveAfter } = await loadFixture(proposed);
      await time.setNextBlockTimestamp(effectiveAfter);
      const tx = store.connect(admin).executeChange(key);
      await expect(tx).to.emit(store, "ParameterChangeExecuted").withArgs(key, 2n * HOUR, 3n * HOUR);
      expect(await blockTime(tx)).to.equal(effectiveAfter);

      expect(await store.get(key)).to.equal(3n * HOUR);
      const pending = await store.getPending(key);
      expect(pending.exists).to.equal(false);
      expect(pending.newValue).to.equal(0n);
      expect(pending.effectiveAfter).to.equal(0n);
    });

    it("executes long after the deadline, once only", async function () {
      const { store, admin, key } = await loadFixture(proposed);
      await time.increase(TIMELOCK * 10n);
      await store.connect(admin).executeChange(key);
      expect(await store.get(key)).to.equal(3n * HOUR);
      await expect(store.connect(admin).executeChange(key)).to.be.revertedWith("ParamStore: no pending change");
    });

    it("admin only, even after the timelock", async function () {
      const { store, stranger, key } = await loadFixture(proposed);
      await time.increase(TIMELOCK + 1n);
      await expect(store.connect(stranger).executeChange(key)).to.be.revertedWith("ParamStore: not admin");
      expect(await store.get(key)).to.equal(2n * HOUR);
    });

    it("reverts when nothing is pending", async function () {
      const { store, admin, keys } = await loadFixture(deploy);
      await expect(store.connect(admin).executeChange(keys.TOPUP_DEADLINE))
        .to.be.revertedWith("ParamStore: no pending change");
      await expect(store.connect(admin).executeChange(id("NOPE")))
        .to.be.revertedWith("ParamStore: no pending change");
    });

    it("can set a parameter to its lower bound of zero, and the key stays known", async function () {
      const { store, admin, keys } = await loadFixture(deploy);
      const key = keys.BUYER_REVIEW_WINDOW;
      await store.connect(admin).proposeChange(key, 0);
      await time.increase(TIMELOCK);
      await expect(store.connect(admin).executeChange(key))
        .to.emit(store, "ParameterChangeExecuted").withArgs(key, 2n * HOUR, 0);
      expect(await store.get(key)).to.equal(0n);
      await store.connect(admin).proposeChange(key, 1n * HOUR); // still a known key
      expect((await store.getPending(key)).exists).to.equal(true);
    });
  });

  describe("cancelChange", function () {
    it("removes the pending change; it can no longer be executed", async function () {
      const { store, admin, key } = await loadFixture(proposed);
      await expect(store.connect(admin).cancelChange(key)).to.emit(store, "ParameterChangeCancelled").withArgs(key);
      const pending = await store.getPending(key);
      expect(pending.exists).to.equal(false);
      expect(pending.newValue).to.equal(0n);

      await time.increase(TIMELOCK + 1n);
      await expect(store.connect(admin).executeChange(key)).to.be.revertedWith("ParamStore: no pending change");
      expect(await store.get(key)).to.equal(2n * HOUR);
    });

    it("admin only", async function () {
      const { store, stranger, key } = await loadFixture(proposed);
      await expect(store.connect(stranger).cancelChange(key)).to.be.revertedWith("ParamStore: not admin");
      expect((await store.getPending(key)).exists).to.equal(true);
    });

    it("reverts when nothing is pending (including a second cancel)", async function () {
      const { store, admin, key, keys } = await loadFixture(proposed);
      await expect(store.connect(admin).cancelChange(keys.TOPUP_DEADLINE))
        .to.be.revertedWith("ParamStore: no pending change");
      await store.connect(admin).cancelChange(key);
      await expect(store.connect(admin).cancelChange(key)).to.be.revertedWith("ParamStore: no pending change");
    });
  });

  describe("transferAdmin", function () {
    it("hands every admin right to the new admin", async function () {
      const { store, admin, newAdmin, key } = await loadFixture(proposed);
      await store.connect(admin).transferAdmin(newAdmin.address);
      expect(await store.admin()).to.equal(newAdmin.address);

      await expect(store.connect(admin).proposeChange(key, 1n * HOUR)).to.be.revertedWith("ParamStore: not admin");
      await expect(store.connect(admin).cancelChange(key)).to.be.revertedWith("ParamStore: not admin");
      await expect(store.connect(admin).transferAdmin(admin.address)).to.be.revertedWith("ParamStore: not admin");

      // the change proposed by the old admin is still pending and the new admin can execute it
      await time.increase(TIMELOCK);
      await store.connect(newAdmin).executeChange(key);
      expect(await store.get(key)).to.equal(3n * HOUR);
    });

    it("admin only", async function () {
      const { store, admin, stranger } = await loadFixture(deploy);
      await expect(store.connect(stranger).transferAdmin(stranger.address)).to.be.revertedWith("ParamStore: not admin");
      expect(await store.admin()).to.equal(admin.address);
    });

    it("rejects the zero address", async function () {
      const { store, admin } = await loadFixture(deploy);
      await expect(store.connect(admin).transferAdmin(ZERO_ADDR)).to.be.revertedWith("ParamStore: zero admin");
      expect(await store.admin()).to.equal(admin.address);
    });
  });
});
