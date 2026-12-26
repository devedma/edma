// Hardening found while writing the function-by-function reference (spec decision D-29):
// small foot-guns closed, each tested below and at its boundary.
//   B1 EnergyApplication.setRegistryFormat refuses a format no serial can fit (RegistryFormatUnsatisfiable)
//   B2 EDSD.setHolderVerifier refuses a non-zero address without code (VerifierNotContract)
//   B3 TradeSettlement fee recipients: also not this contract nor an OP Stack predeploy (InvalidRecipient)
//   B4 PoVRegistry.setGate requires gate.registry() == this registry (GateRegistryMismatch)
//   B6 changeDefaultAdminDelay checks the role before the 30-day bound
// (B5, the L1 escrow example, is tested in test/export/PoVGatedEscrowExample.test.js.)
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const trade = require("../helpers/fixture");
const energy = require("../energy/_fixture");

const { coder, REG_VERRA, id, deployFixture: deployEnergy, issueCarbon } = energy;

const DAYS_30 = 30 * 24 * 3600;
const L2_STANDARD_BRIDGE = "0x4200000000000000000000000000000000000010";
const PREDEPLOY_FIRST = "0x4200000000000000000000000000000000000000";
const PREDEPLOY_LAST = "0x42000000000000000000000000000000000007ff";
const JUST_ABOVE = "0x4200000000000000000000000000000000000800";

/// Key/fact of a serial in a registry of fixed format n >= 2: the serial WITH its hyphens.
const fixedFact = (registryId, serial) =>
  ethers.keccak256(coder.encode(["bytes32", "bytes32"], [registryId, ethers.keccak256(ethers.toUtf8Bytes(serial))]));

/// A canonical serial of `n` one-character fields: 2n - 1 bytes.
const fields = (n) => Array.from({ length: n }, (_, i) => "ABCDEFGHJK"[i % 10]).join("-");

async function tradeAndEnergy() {
  const f = await trade.deployFixture();
  const e = await energy.deployFixture();
  return { f, e };
}

describe("Reference hardening (D-29)", function () {
  describe("B1 EnergyApplication.setRegistryFormat: no format that no serial can fit", function () {
    it("64 fields (127 bytes, within the 128-byte limit) is accepted and a 64-field serial issues; 65 and above revert RegistryFormatUnsatisfiable(n, 64)", async function () {
      const f = await loadFixture(deployEnergy);
      expect(await f.certificate.MAX_SERIAL_LENGTH()).to.equal(128n);
      for (const n of [65, 66, 128, 255]) {
        await expect(f.app.connect(f.energyAdmin).setRegistryFormat(REG_VERRA, n))
          .to.be.revertedWithCustomError(f.app, "RegistryFormatUnsatisfiable").withArgs(n, 64);
      }
      expect(await f.app.registryFormat(REG_VERRA)).to.equal(0n);

      await expect(f.app.connect(f.energyAdmin).setRegistryFormat(REG_VERRA, 64))
        .to.emit(f.app, "RegistryFormatSet").withArgs(REG_VERRA, 64);
      const serial = fields(64);
      expect(serial.length).to.equal(127);
      await issueCarbon(f, { serial, projectId: id("project.64") }, { factHash: fixedFact(REG_VERRA, serial) });
      expect(await f.certificate.tokenOfSerial(REG_VERRA, serial)).to.equal(1n);
      expect(await f.app.registrySerialsUsed(REG_VERRA)).to.equal(1n);
    });

    it("the access check comes first, and 0, 1 and 2 stay accepted", async function () {
      const f = await loadFixture(deployEnergy);
      await expect(f.app.connect(f.stranger).setRegistryFormat(REG_VERRA, 65))
        .to.be.revertedWithCustomError(f.app, "AccessControlUnauthorizedAccount");
      for (const n of [2, 1, 0]) {
        await f.app.connect(f.energyAdmin).setRegistryFormat(REG_VERRA, n);
        expect(await f.app.registryFormat(REG_VERRA)).to.equal(BigInt(n));
      }
    });
  });

  describe("B2 EDSD.setHolderVerifier: a contract or nothing", function () {
    it("an address without code reverts VerifierNotContract; a contract and zero are accepted; access first", async function () {
      const f = await loadFixture(trade.deployFixture);
      const edsd = f.edsd;
      await expect(edsd.connect(f.admin).setHolderVerifier(f.stranger.address))
        .to.be.revertedWithCustomError(edsd, "VerifierNotContract").withArgs(f.stranger.address);
      await expect(edsd.connect(f.admin).setHolderVerifier("0x000000000000000000000000000000000000dEaD"))
        .to.be.revertedWithCustomError(edsd, "VerifierNotContract");
      await expect(edsd.connect(f.stranger).setHolderVerifier(f.stranger.address))
        .to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount");
      expect(await edsd.holderVerifier()).to.equal(ethers.ZeroAddress);

      const verifier = await (await ethers.getContractFactory("MockHolderVerifier")).deploy();
      const vAddr = await verifier.getAddress();
      await expect(edsd.connect(f.admin).setHolderVerifier(vAddr)).to.emit(edsd, "HolderVerifierSet").withArgs(vAddr);
      expect(await edsd.holderVerifier()).to.equal(vAddr);
      await expect(edsd.connect(f.admin).setHolderVerifier(ethers.ZeroAddress))
        .to.emit(edsd, "HolderVerifierSet").withArgs(ethers.ZeroAddress);
      expect(await edsd.holderVerifier()).to.equal(ethers.ZeroAddress);
    });
  });

  describe("B3 TradeSettlement: a fee recipient must be able to move what it receives", function () {
    it("setTreasury / setBurnReserve refuse this contract, EDSD and the whole predeploy range (InvalidRecipient); the address just above the range is accepted", async function () {
      const f = await loadFixture(trade.deployFixture);
      const s = f.settlement.connect(f.admin);
      const self = await f.settlement.getAddress();
      const edsd = await f.edsd.getAddress();
      for (const set of ["setTreasury", "setBurnReserve"]) {
        for (const bad of [self, edsd, L2_STANDARD_BRIDGE, PREDEPLOY_FIRST, PREDEPLOY_LAST]) {
          await expect(s[set](bad), `${set}(${bad})`)
            .to.be.revertedWithCustomError(f.settlement, "InvalidRecipient").withArgs(ethers.getAddress(bad));
        }
        await expect(s[set](ethers.ZeroAddress)).to.be.revertedWithCustomError(f.settlement, "ZeroAddress");
      }
      expect(await f.settlement.treasury()).to.equal(f.treasury.address);
      expect(await f.settlement.burnReserve()).to.equal(f.burnReserve.address);
      await s.setTreasury(JUST_ABOVE);
      await s.setBurnReserve(f.recipient.address);
      expect(await f.settlement.treasury()).to.equal(ethers.getAddress(JUST_ABOVE));
    });

    it("the constructor applies the same rule to both recipients", async function () {
      const f = await loadFixture(trade.deployFixture);
      const T = await ethers.getContractFactory("TradeSettlement");
      const [gate, edsd, router] = await Promise.all([f.gate.getAddress(), f.edsd.getAddress(), f.feeRouter.getAddress()]);
      const args = (treasury, burn) => [gate, edsd, router, trade.TRADE_APP, f.admin.address, 0, treasury, burn];
      for (const bad of [L2_STANDARD_BRIDGE, PREDEPLOY_LAST, edsd]) {
        await expect(T.deploy(...args(bad, f.burnReserve.address)))
          .to.be.revertedWithCustomError(T, "InvalidRecipient").withArgs(ethers.getAddress(bad));
        await expect(T.deploy(...args(f.treasury.address, bad)))
          .to.be.revertedWithCustomError(T, "InvalidRecipient").withArgs(ethers.getAddress(bad));
      }
      // The contract's own address, predicted from the deployer's nonce.
      const [deployer] = await ethers.getSigners();
      const next = ethers.getCreateAddress({ from: deployer.address, nonce: await ethers.provider.getTransactionCount(deployer.address) });
      await expect(T.connect(deployer).deploy(...args(next, f.burnReserve.address)))
        .to.be.revertedWithCustomError(T, "InvalidRecipient").withArgs(next);
      await (await T.deploy(...args(f.treasury.address, f.burnReserve.address))).waitForDeployment();
    });
  });

  describe("B4 PoVRegistry.setGate: the gate must name this registry", function () {
    async function fresh() {
      const [admin, stranger] = await ethers.getSigners();
      const Registry = await ethers.getContractFactory("PoVRegistry");
      const registry = await Registry.deploy(admin.address);
      const other = await Registry.deploy(admin.address);
      const Ledger = await ethers.getContractFactory("OneClaimLedger");
      const Gate = await ethers.getContractFactory("PoVGate");
      const gate = await Gate.deploy(await registry.getAddress(), await (await Ledger.deploy()).getAddress());
      const foreignGate = await Gate.deploy(await other.getAddress(), await (await Ledger.deploy()).getAddress());
      return { admin, stranger, registry, gate, foreignGate };
    }

    it("refuses a gate of another registry, an account without code and a contract without registry() (GateRegistryMismatch); accepts its own gate once", async function () {
      const { admin, stranger, registry, gate, foreignGate } = await loadFixture(fresh);
      const r = registry.connect(admin);
      const foreign = await foreignGate.getAddress();
      await expect(r.setGate(foreign)).to.be.revertedWithCustomError(registry, "GateRegistryMismatch").withArgs(foreign);
      await expect(r.setGate(stranger.address)).to.be.revertedWithCustomError(registry, "GateRegistryMismatch").withArgs(stranger.address);
      const noView = await (await ethers.getContractFactory("OneClaimLedger")).deploy(); // has code, no registry()
      await expect(r.setGate(await noView.getAddress())).to.be.revertedWithCustomError(registry, "GateRegistryMismatch");
      await expect(registry.connect(stranger).setGate(await gate.getAddress()))
        .to.be.revertedWithCustomError(registry, "NotNetworkAdmin");
      expect(await registry.gate()).to.equal(ethers.ZeroAddress);

      const own = await gate.getAddress();
      await expect(r.setGate(own)).to.emit(registry, "GateSet").withArgs(own);
      await expect(r.setGate(foreign)).to.be.revertedWithCustomError(registry, "GateAlreadySet");
      expect(await registry.gate()).to.equal(own);
    });
  });

  describe("B6 changeDefaultAdminDelay: the role is checked before the 30-day bound", function () {
    it("a caller without the role gets AccessControlUnauthorizedAccount even for a delay above 30 days (EDSD, TradeSettlement, FeeRouter, EnergyApplication)", async function () {
      const { f, e } = await loadFixture(tradeAndEnergy);
      const cases = [[f.edsd, f.admin, f.stranger], [f.settlement, f.admin, f.stranger], [f.feeRouter, f.admin, f.stranger], [e.app, e.energyAdmin, e.stranger]];
      for (const [contract, admin, stranger] of cases) {
        await expect(contract.connect(stranger).changeDefaultAdminDelay(DAYS_30 + 1))
          .to.be.revertedWithCustomError(contract, "AccessControlUnauthorizedAccount");
        await expect(contract.connect(admin).changeDefaultAdminDelay(DAYS_30 + 1))
          .to.be.revertedWithCustomError(contract, "DefaultAdminDelayTooLong").withArgs(DAYS_30 + 1, DAYS_30);
        await expect(contract.connect(admin).changeDefaultAdminDelay(DAYS_30)).to.emit(contract, "DefaultAdminDelayChangeScheduled");
      }
    });
  });
});
