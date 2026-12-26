const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const { id, deployFixture, mintWindow, DEVICE_1, CLE_MINT_REASON } = require("./_fixture");

// The ledger on its own, with an ordinary account standing in for the energy application, so
// that the ledger's own rules can be exercised directly.
async function deployLedgerAlone() {
  const [admin, application, producer, producer2, stranger] = await ethers.getSigners();
  const ledger = await (await ethers.getContractFactory("EnergyLedger")).deploy(admin.address);
  await ledger.connect(admin).setApplication(application.address);
  return { ledger, admin, application, producer, producer2, stranger };
}

const DEVICE = id("device.x");
const RECORD = id("record.1");
const T = 1_700_000_000;

describe("EnergyLedger", function () {
  describe("deployment and wiring", function () {
    it("rejects a zero admin", async function () {
      const F = await ethers.getContractFactory("EnergyLedger");
      await expect(F.deploy(ethers.ZeroAddress)).to.be.revertedWithCustomError(F, "ZeroAddress");
    });

    it("starts empty, with 1 unit = 10 kWh", async function () {
      const [admin] = await ethers.getSigners();
      const ledger = await (await ethers.getContractFactory("EnergyLedger")).deploy(admin.address);
      expect(await ledger.admin()).to.equal(admin.address);
      expect(await ledger.application()).to.equal(ethers.ZeroAddress);
      expect(await ledger.KWH_PER_UNIT()).to.equal(10n);
      expect(await ledger.totalMinted()).to.equal(0n);
      expect(await ledger.totalConsumed()).to.equal(0n);
      expect(await ledger.totalAvailable()).to.equal(0n);
      expect(await ledger.entryCount()).to.equal(0n);
      expect(await ledger.consumptionCount()).to.equal(0n);
    });

    it("the application is set once, by the admin only, and never to zero", async function () {
      const [admin, application, stranger] = await ethers.getSigners();
      const ledger = await (await ethers.getContractFactory("EnergyLedger")).deploy(admin.address);

      await expect(ledger.connect(stranger).setApplication(application.address))
        .to.be.revertedWithCustomError(ledger, "NotAdmin")
        .withArgs(stranger.address);
      await expect(ledger.connect(admin).setApplication(ethers.ZeroAddress)).to.be.revertedWithCustomError(
        ledger,
        "ZeroAddress"
      );
      await expect(ledger.connect(admin).setApplication(application.address))
        .to.emit(ledger, "ApplicationSet")
        .withArgs(application.address);
      expect(await ledger.application()).to.equal(application.address);
      await expect(ledger.connect(admin).setApplication(stranger.address)).to.be.revertedWithCustomError(
        ledger,
        "ApplicationAlreadySet"
      );
    });

    it("nobody can mint or consume before the application is set", async function () {
      const [admin, , producer] = await ethers.getSigners();
      const ledger = await (await ethers.getContractFactory("EnergyLedger")).deploy(admin.address);
      await expect(ledger.connect(admin).mint(producer.address, DEVICE, T, T + 3600, 100, RECORD))
        .to.be.revertedWithCustomError(ledger, "NotApplication")
        .withArgs(admin.address);
      await expect(ledger.connect(admin).consume(producer.address, 1, CLE_MINT_REASON))
        .to.be.revertedWithCustomError(ledger, "NotApplication")
        .withArgs(admin.address);
    });
  });

  describe("ETT cannot be transferred", function () {
    it("the ABI has no transfer, approval or allowance function of any kind", async function () {
      const { ledger } = await loadFixture(deployLedgerAlone);
      const names = ledger.interface.fragments.filter((x) => x.type === "function").map((x) => x.name);
      for (const forbidden of [
        "transfer", "transferFrom", "safeTransferFrom", "approve", "allowance", "increaseAllowance",
        "decreaseAllowance", "setApprovalForAll", "isApprovedForAll", "permit", "burn", "burnFrom",
        "safeBatchTransferFrom", "move", "send",
      ]) {
        expect(names, forbidden).to.not.include(forbidden);
      }
      expect(names.filter((n) => /transfer|approv|allowance|permit/i.test(n))).to.deep.equal([]);
    });

    it("the only state-changing functions are setApplication, mint and consume", async function () {
      const { ledger } = await loadFixture(deployLedgerAlone);
      const writers = ledger.interface.fragments
        .filter((x) => x.type === "function" && x.stateMutability !== "view" && x.stateMutability !== "pure")
        .map((x) => x.name)
        .sort();
      expect(writers).to.deep.equal(["consume", "mint", "setApplication"]);
    });

    it("an ERC-20 style call to the deployed ledger reverts (no fallback)", async function () {
      const { ledger, producer, stranger } = await loadFixture(deployLedgerAlone);
      const erc20 = new ethers.Contract(
        await ledger.getAddress(),
        [
          "function transfer(address,uint256) returns (bool)",
          "function approve(address,uint256) returns (bool)",
          "function transferFrom(address,address,uint256) returns (bool)",
        ],
        producer
      );
      await expect(erc20.transfer(stranger.address, 1)).to.be.reverted;
      await expect(erc20.approve(stranger.address, 1)).to.be.reverted;
      await expect(erc20.transferFrom(producer.address, stranger.address, 1)).to.be.reverted;
      await expect(producer.sendTransaction({ to: await ledger.getAddress(), value: 1 })).to.be.reverted;
    });
  });

  describe("mint", function () {
    it("only the application", async function () {
      const { ledger, admin, producer, stranger } = await loadFixture(deployLedgerAlone);
      for (const caller of [admin, producer, stranger]) {
        await expect(ledger.connect(caller).mint(producer.address, DEVICE, T, T + 3600, 100, RECORD))
          .to.be.revertedWithCustomError(ledger, "NotApplication")
          .withArgs(caller.address);
      }
    });

    it("credits kWh / 10 units, stores the entry and emits ETTMinted", async function () {
      const { ledger, application, producer } = await loadFixture(deployLedgerAlone);
      const tx = await ledger.connect(application).mint(producer.address, DEVICE, T, T + 3600, 1230, RECORD);
      await expect(tx).to.emit(ledger, "ETTMinted").withArgs(1n, DEVICE, producer.address, T, T + 3600, 1230n, 123n, RECORD);

      expect(await ledger.balanceOf(producer.address)).to.equal(123n);
      expect(await ledger.mintedOf(producer.address)).to.equal(123n);
      expect(await ledger.consumedOf(producer.address)).to.equal(0n);
      expect(await ledger.totalMinted()).to.equal(123n);
      expect(await ledger.totalAvailable()).to.equal(123n);
      expect(await ledger.entryCount()).to.equal(1n);

      const e = await ledger.getEntry(1);
      expect(e.id).to.equal(1n);
      expect(e.deviceId).to.equal(DEVICE);
      expect(e.producer).to.equal(producer.address);
      expect(e.windowStart).to.equal(BigInt(T));
      expect(e.windowEnd).to.equal(BigInt(T + 3600));
      expect(e.kWh).to.equal(1230n);
      expect(e.units).to.equal(123n);
      expect(e.recordId).to.equal(RECORD);
      expect(e.mintedAt).to.equal(BigInt(await time.latest()));

      expect(await ledger.entryOfWindow(DEVICE, T, T + 3600)).to.equal(1n);
      expect(await ledger.entryOfRecord(RECORD)).to.equal(1n);
      expect(await ledger.windowKey(DEVICE, T, T + 3600)).to.equal(
        ethers.keccak256(
          ethers.AbiCoder.defaultAbiCoder().encode(["bytes32", "uint64", "uint64"], [DEVICE, T, T + 3600])
        )
      );
    });

    it("unknown ids return empty structs", async function () {
      const { ledger } = await loadFixture(deployLedgerAlone);
      expect((await ledger.getEntry(1)).id).to.equal(0n);
      expect((await ledger.getConsumption(1)).id).to.equal(0n);
      expect(await ledger.entryOfWindow(DEVICE, T, T + 3600)).to.equal(0n);
      expect(await ledger.entryOfRecord(RECORD)).to.equal(0n);
    });

    it("rejects bad input", async function () {
      const { ledger, application, producer } = await loadFixture(deployLedgerAlone);
      const l = ledger.connect(application);
      await expect(l.mint(ethers.ZeroAddress, DEVICE, T, T + 1, 10, RECORD)).to.be.revertedWithCustomError(ledger, "ZeroAddress");
      await expect(l.mint(producer.address, ethers.ZeroHash, T, T + 1, 10, RECORD)).to.be.revertedWithCustomError(ledger, "ZeroDeviceId");
      await expect(l.mint(producer.address, DEVICE, T, T + 1, 10, ethers.ZeroHash)).to.be.revertedWithCustomError(ledger, "ZeroRecordId");
      await expect(l.mint(producer.address, DEVICE, T, T, 10, RECORD))
        .to.be.revertedWithCustomError(ledger, "InvalidWindow")
        .withArgs(T, T);
      await expect(l.mint(producer.address, DEVICE, T, T - 1, 10, RECORD)).to.be.revertedWithCustomError(ledger, "InvalidWindow");
      await expect(l.mint(producer.address, DEVICE, T, T + 1, 0, RECORD))
        .to.be.revertedWithCustomError(ledger, "InvalidKWh")
        .withArgs(0);
      for (const kWh of [1, 9, 11, 15, 1001]) {
        await expect(l.mint(producer.address, DEVICE, T, T + 1, kWh, RECORD))
          .to.be.revertedWithCustomError(ledger, "InvalidKWh")
          .withArgs(kWh);
      }
      await expect(l.mint(producer.address, DEVICE, T, T + 1, 2n ** 128n + 4n, RECORD)).to.be.revertedWithCustomError(ledger, "InvalidKWh");
      expect(await ledger.totalMinted()).to.equal(0n);
      expect(await ledger.entryCount()).to.equal(0n);
    });

    it("stores a very large reading and the widest timestamps without truncation", async function () {
      const { ledger, application, producer } = await loadFixture(deployLedgerAlone);
      const kWh = 2n ** 128n - 6n; // the largest multiple of 10 below 2^128
      const end = 2n ** 64n - 1n;
      await ledger.connect(application).mint(producer.address, DEVICE, end - 1n, end, kWh, RECORD);
      const e = await ledger.getEntry(1);
      expect(e.kWh).to.equal(kWh);
      expect(e.units).to.equal(kWh / 10n);
      expect(e.windowStart).to.equal(end - 1n);
      expect(e.windowEnd).to.equal(end);
      expect(await ledger.balanceOf(producer.address)).to.equal(kWh / 10n);
    });

    it("a window has one entry and a record backs one entry, even for the application", async function () {
      const { ledger, application, producer, producer2 } = await loadFixture(deployLedgerAlone);
      const l = ledger.connect(application);
      await l.mint(producer.address, DEVICE, T, T + 3600, 100, RECORD);

      // Same window, another record, another reading, another producer.
      await expect(l.mint(producer2.address, DEVICE, T, T + 3600, 500, id("record.2")))
        .to.be.revertedWithCustomError(ledger, "WindowAlreadyMinted")
        .withArgs(DEVICE, T, T + 3600, 1n);
      // Another window, same record.
      await expect(l.mint(producer.address, DEVICE, T + 3600, T + 7200, 100, RECORD))
        .to.be.revertedWithCustomError(ledger, "RecordAlreadyUsed")
        .withArgs(RECORD, 1n);

      // Another device, same times: fine.
      await l.mint(producer.address, id("device.y"), T, T + 3600, 100, id("record.2"));
      expect(await ledger.entryCount()).to.equal(2n);
      expect(await ledger.totalMinted()).to.equal(20n);
    });
  });

  describe("consume", function () {
    async function withBalance() {
      const f = await deployLedgerAlone();
      await f.ledger.connect(f.application).mint(f.producer.address, DEVICE, T, T + 3600, 2500, RECORD); // 250 units
      return f;
    }

    it("only the application", async function () {
      const { ledger, admin, producer, stranger } = await loadFixture(withBalance);
      for (const caller of [admin, producer, stranger]) {
        await expect(ledger.connect(caller).consume(producer.address, 100, CLE_MINT_REASON))
          .to.be.revertedWithCustomError(ledger, "NotApplication")
          .withArgs(caller.address);
      }
      expect(await ledger.balanceOf(producer.address)).to.equal(250n);
    });

    it("lowers the balance, tracks totals, stores the consumption and emits ETTConsumed", async function () {
      const { ledger, application, producer } = await loadFixture(withBalance);
      const tx = await ledger.connect(application).consume(producer.address, 100, CLE_MINT_REASON);
      await expect(tx).to.emit(ledger, "ETTConsumed").withArgs(1n, producer.address, 100n, CLE_MINT_REASON);

      expect(await ledger.balanceOf(producer.address)).to.equal(150n);
      expect(await ledger.mintedOf(producer.address)).to.equal(250n);
      expect(await ledger.consumedOf(producer.address)).to.equal(100n);
      expect(await ledger.totalMinted()).to.equal(250n);
      expect(await ledger.totalConsumed()).to.equal(100n);
      expect(await ledger.totalAvailable()).to.equal(150n);
      expect(await ledger.consumptionCount()).to.equal(1n);

      const c = await ledger.getConsumption(1);
      expect(c.id).to.equal(1n);
      expect(c.producer).to.equal(producer.address);
      expect(c.units).to.equal(100n);
      expect(c.reason).to.equal(CLE_MINT_REASON);
      expect(c.consumedAt).to.equal(BigInt(await time.latest()));
    });

    it("can consume down to exactly zero, never below", async function () {
      const { ledger, application, producer } = await loadFixture(withBalance);
      const l = ledger.connect(application);
      await expect(l.consume(producer.address, 251, CLE_MINT_REASON))
        .to.be.revertedWithCustomError(ledger, "InsufficientBalance")
        .withArgs(producer.address, 250n, 251n);
      await l.consume(producer.address, 250, CLE_MINT_REASON);
      expect(await ledger.balanceOf(producer.address)).to.equal(0n);
      await expect(l.consume(producer.address, 1, CLE_MINT_REASON))
        .to.be.revertedWithCustomError(ledger, "InsufficientBalance")
        .withArgs(producer.address, 0n, 1n);
      expect(await ledger.totalConsumed()).to.equal(250n);
    });

    it("one producer's units cannot pay for another", async function () {
      const { ledger, application, producer, producer2 } = await loadFixture(withBalance);
      await expect(ledger.connect(application).consume(producer2.address, 1, CLE_MINT_REASON))
        .to.be.revertedWithCustomError(ledger, "InsufficientBalance")
        .withArgs(producer2.address, 0n, 1n);
      expect(await ledger.balanceOf(producer.address)).to.equal(250n);
    });

    it("rejects zero units and a zero reason", async function () {
      const { ledger, application, producer } = await loadFixture(withBalance);
      const l = ledger.connect(application);
      await expect(l.consume(producer.address, 0, CLE_MINT_REASON)).to.be.revertedWithCustomError(ledger, "ZeroUnits");
      await expect(l.consume(producer.address, 1, ethers.ZeroHash)).to.be.revertedWithCustomError(ledger, "ZeroReason");
    });
  });

  describe("in the wired deployment", function () {
    it("the application is the EnergyApplication and cannot be replaced", async function () {
      const f = await loadFixture(deployFixture);
      expect(await f.ledger.application()).to.equal(await f.app.getAddress());
      await expect(f.ledger.connect(f.energyAdmin).setApplication(f.attacker.address)).to.be.revertedWithCustomError(
        f.ledger,
        "ApplicationAlreadySet"
      );
    });

    it("no account, whatever its role, can mint or consume directly", async function () {
      const f = await loadFixture(deployFixture);
      await mintWindow(f, DEVICE_1, 1000);
      for (const caller of [f.netAdmin, f.appOwner, f.energyAdmin, f.operator, f.producer, f.meterOp, f.attacker]) {
        await expect(f.ledger.connect(caller).mint(caller.address, DEVICE_1, T, T + 3600, 1000, RECORD))
          .to.be.revertedWithCustomError(f.ledger, "NotApplication")
          .withArgs(caller.address);
        await expect(f.ledger.connect(caller).consume(f.producer.address, 100, CLE_MINT_REASON))
          .to.be.revertedWithCustomError(f.ledger, "NotApplication")
          .withArgs(caller.address);
      }
      expect(await f.ledger.balanceOf(f.producer.address)).to.equal(100n);
      expect(await f.ledger.totalMinted()).to.equal(100n);
    });
  });
});
