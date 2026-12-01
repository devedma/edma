// The deployment script, run in-process: script/lib/deploy.js is exactly what
// script/Deploy.s.js executes on the devnet. Asserts the complete wiring by reading it back
// independently of the script's own verification, and that the verification fails loudly.
const { expect } = require("chai");
const hre = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const { available, load, describeWithScripts, quiet } = require("./_lib");

const { ethers } = hre;
const lib = available ? load("lib/deploy.js") : {};
const common = available ? load("lib/common.js") : {};
const wrapper = available ? load("Deploy.s.js") : {};

const CONTRACT_NAMES = [
  "PoVRegistry", "OneClaimLedger", "PoVGate", "EDSD", "FeeRouter", "TradeSettlement", "BurnReserve", "EDM",
  "EnergyLedger", "EnergyCertificate", "EnergyApplication", "PoVExporter",
];

async function instances(d) {
  const c = d.contracts;
  const at = (n, a) => ethers.getContractAt(n, a);
  return {
    registry: await at("PoVRegistry", c.PoVRegistry),
    ledger: await at("OneClaimLedger", c.OneClaimLedger),
    gate: await at("PoVGate", c.PoVGate),
    edsd: await at("EDSD", c.EDSD),
    feeRouter: await at("FeeRouter", c.FeeRouter),
    settlement: await at("TradeSettlement", c.TradeSettlement),
    reserve: await at("BurnReserve", c.BurnReserve),
    edm: await at("MockBridgedEDM", c.EDM),
    energyLedger: await at("EnergyLedger", c.EnergyLedger),
    certificate: await at("EnergyCertificate", c.EnergyCertificate),
    energyApp: await at("EnergyApplication", c.EnergyApplication),
    exporter: await at("PoVExporter", c.PoVExporter),
  };
}

/// Plain deployment, as on a chain without an L1: defaults everywhere.
async function plainFixture() {
  const signers = await ethers.getSigners();
  const { deployment, checks } = await lib.deployAll(hre, { log: quiet });
  return { deployment, checks, signers, ...(await instances(deployment)) };
}

/// Deployment with the L1 leg. Hardhat is one chain, so two mock messengers stand in for the
/// L2 and L1 CrossDomainMessenger and the "L1" signer is another account of the same chain.
async function mirroredFixture() {
  const signers = await ethers.getSigners();
  const Messenger = await ethers.getContractFactory("MockCrossDomainMessenger");
  const l2Messenger = await Messenger.deploy();
  const l1Messenger = await Messenger.deploy();
  await l1Messenger.setOther(await l2Messenger.getAddress());
  const { deployment, checks } = await lib.deployAll(hre, {
    log: quiet,
    l2Messenger: await l2Messenger.getAddress(),
    l1: { signer: signers[10], messenger: await l1Messenger.getAddress() },
  });
  const mirror = await ethers.getContractAt("PoVMirror", deployment.export.mirror);
  return { deployment, checks, signers, l2Messenger, l1Messenger, mirror, ...(await instances(deployment)) };
}

describeWithScripts("deploy: script/lib/deploy.js", function () {
  this.timeout(300_000);

  describe("default deployment (no L1)", function () {
    it("deploys twelve contracts, each with code, and passes its own verification", async function () {
      const f = await loadFixture(plainFixture);
      expect(Object.keys(f.deployment.contracts)).to.deep.equal([
        "PoVRegistry", "OneClaimLedger", "PoVGate", "EDSD", "FeeRouter", "TradeSettlement", "BurnReserve", "EDM",
        "EnergyLedger", "EnergyCertificate", "EnergyApplication", "PoVExporter",
      ]);
      const addresses = Object.values(f.deployment.contracts);
      expect(new Set(addresses).size).to.equal(12);
      for (const name of CONTRACT_NAMES) {
        expect(await ethers.provider.getCode(f.deployment.contracts[name]), name).to.not.equal("0x");
      }
      expect(f.checks.length).to.be.greaterThan(120);
      expect(f.checks.filter((c) => !c.ok)).to.deep.equal([]);
    });

    it("writes the shape devnet-reset.sh and the explorer read, with the new sections", async function () {
      const { deployment: d, signers } = await loadFixture(plainFixture);
      const [deployer, , , , , treasury, guardian] = signers;
      expect(d.chainId).to.equal(741);
      expect(d.network).to.equal("hardhat");
      expect(d.deployer).to.equal(deployer.address);
      expect(d.blockNumber).to.equal(await ethers.provider.getBlockNumber());
      expect(new Date(d.deployedAt).getTime()).to.equal((await ethers.provider.getBlock(d.blockNumber)).timestamp * 1000);
      expect(Object.keys(d)).to.deep.equal([
        "chainId", "network", "deployer", "deployedAt", "blockNumber", "contracts", "accounts", "config", "roles",
        "trade", "energy", "burn", "export",
      ]);
      expect(d.accounts).to.deep.equal({
        admin: deployer.address, operator: deployer.address, redeemer: deployer.address, guardian: guardian.address,
        treasury: treasury.address, applicationOwner: deployer.address, pendingApplicationOwner: null,
      });
      expect(d.config).to.deep.equal({ adminDelay: 0, maxBuybackAmount: "50000000000", buybackWindow: 604800, demoAttestors: true });
      // keys the previous address file had under `trade` are all still there
      expect(d.trade).to.include.keys("appId", "schemas", "roles", "factTypes", "treasury", "burnReserve");
      expect(d.trade.appId).to.equal(common.APP_ID);
      expect(d.trade.schemas).to.deep.equal(common.SCHEMA_IDS);
      expect(d.trade.roles).to.deep.equal(common.ROLES);
      expect(d.trade.treasury).to.equal(treasury.address);
      expect(d.trade.burnReserve).to.equal(d.contracts.BurnReserve);
      expect(d.energy.appId).to.equal(common.ENERGY_APP_ID);
      expect(d.energy.schemas).to.deep.equal(common.ENERGY_SCHEMA_IDS);
      expect(d.burn.edm).to.equal(d.contracts.EDM);
      expect(d.burn.edmIsMock).to.equal(true);
      expect(d.export).to.deep.equal({
        exporter: d.contracts.PoVExporter, l2Messenger: "0x4200000000000000000000000000000000000007", mirror: null, l1: null,
      });
      // the file is JSON: it must survive a round trip unchanged
      expect(JSON.parse(JSON.stringify(d))).to.deep.equal(d);
    });

    it("PoV core: gate fixed in ledger and registry, admin and guardian set", async function () {
      const f = await loadFixture(plainFixture);
      const [deployer, , , , , , guardian] = f.signers;
      const c = f.deployment.contracts;
      expect(await f.gate.registry()).to.equal(c.PoVRegistry);
      expect(await f.gate.ledger()).to.equal(c.OneClaimLedger);
      expect(await f.ledger.gate()).to.equal(c.PoVGate);
      expect(await f.registry.gate()).to.equal(c.PoVGate);
      expect(await f.registry.networkAdmin()).to.equal(deployer.address);
      expect(await f.registry.guardian()).to.equal(guardian.address);
      expect(await f.registry.openRegistration()).to.equal(false);
      expect(await f.gate.paused()).to.equal(false);
    });

    it("the guardian can pause the gate and the four pausable contracts, and cannot unpause any", async function () {
      const f = await loadFixture(plainFixture);
      const [deployer, stranger, , , , , guardian] = f.signers;
      await expect(f.gate.connect(stranger).pause()).to.be.revertedWithCustomError(f.gate, "NotAuthorizedToPause");
      await f.gate.connect(guardian).pause();
      expect(await f.gate.paused()).to.equal(true);
      await expect(f.gate.connect(guardian).unpause()).to.be.revertedWithCustomError(f.gate, "NotNetworkAdmin");
      await f.gate.connect(deployer).unpause();
      for (const [name, contract] of [["EDSD", f.edsd], ["TradeSettlement", f.settlement], ["BurnReserve", f.reserve], ["EnergyApplication", f.energyApp]]) {
        await expect(contract.connect(stranger).pause(), name).to.be.revertedWithCustomError(contract, "AccessControlUnauthorizedAccount");
        // the admin holds no PAUSER_ROLE: pausing is the guardian's key only
        await expect(contract.connect(deployer).pause(), name).to.be.revertedWithCustomError(contract, "AccessControlUnauthorizedAccount");
        await contract.connect(guardian).pause();
        expect(await contract.paused(), name).to.equal(true);
        await expect(contract.connect(guardian).unpause(), name).to.be.revertedWithCustomError(contract, "AccessControlUnauthorizedAccount");
        await contract.connect(deployer).unpause();
        expect(await contract.paused(), name).to.equal(false);
      }
    });

    it("access control: admin, delay and every role on EDSD, TradeSettlement, BurnReserve, EnergyApplication", async function () {
      const f = await loadFixture(plainFixture);
      const [deployer, , , , , , guardian] = f.signers;
      const c = f.deployment.contracts;
      for (const [name, contract] of [["EDSD", f.edsd], ["TradeSettlement", f.settlement], ["BurnReserve", f.reserve], ["EnergyApplication", f.energyApp]]) {
        const ADMIN = await contract.DEFAULT_ADMIN_ROLE();
        const PAUSER = await contract.PAUSER_ROLE();
        expect(PAUSER, name).to.equal(ethers.id("PAUSER_ROLE"));
        expect(await contract.defaultAdmin(), name).to.equal(deployer.address);
        expect(await contract.defaultAdminDelay(), name).to.equal(0n);
        expect(await contract.hasRole(ADMIN, deployer.address), name).to.equal(true);
        expect(await contract.hasRole(ADMIN, guardian.address), name).to.equal(false);
        expect(await contract.hasRole(PAUSER, guardian.address), name).to.equal(true);
        expect(await contract.hasRole(PAUSER, deployer.address), name).to.equal(false);
      }
      expect(await f.edsd.hasRole(await f.edsd.CONTROLLER_ROLE(), c.TradeSettlement)).to.equal(true);
      expect(await f.edsd.hasRole(await f.edsd.CONTROLLER_ROLE(), deployer.address)).to.equal(false);
      expect(await f.edsd.hasRole(await f.edsd.REDEEMER_ROLE(), deployer.address)).to.equal(true);
      for (const contract of [f.settlement, f.reserve, f.energyApp]) {
        expect(await contract.hasRole(await contract.OPERATOR_ROLE(), deployer.address)).to.equal(true);
        expect(await contract.hasRole(await contract.OPERATOR_ROLE(), guardian.address)).to.equal(false);
      }
      // the roles section of the file names exactly these grants
      expect(f.deployment.roles).to.deep.equal({
        EDSD: { DEFAULT_ADMIN_ROLE: [deployer.address], CONTROLLER_ROLE: [c.TradeSettlement], REDEEMER_ROLE: [deployer.address], PAUSER_ROLE: [guardian.address] },
        TradeSettlement: { DEFAULT_ADMIN_ROLE: [deployer.address], OPERATOR_ROLE: [deployer.address], PAUSER_ROLE: [guardian.address] },
        BurnReserve: { DEFAULT_ADMIN_ROLE: [deployer.address], OPERATOR_ROLE: [deployer.address], PAUSER_ROLE: [guardian.address] },
        EnergyApplication: { DEFAULT_ADMIN_ROLE: [deployer.address], OPERATOR_ROLE: [deployer.address], PAUSER_ROLE: [guardian.address] },
      });
    });

    it("trade application: TradeSettlement wired to gate, EDSD, FeeRouter, treasury and the BurnReserve contract", async function () {
      const f = await loadFixture(plainFixture);
      const [deployer, , , , , treasury, guardian] = f.signers;
      const c = f.deployment.contracts;
      expect(await f.settlement.gate()).to.equal(c.PoVGate);
      expect(await f.settlement.registry()).to.equal(c.PoVRegistry);
      expect(await f.settlement.edsd()).to.equal(c.EDSD);
      expect(await f.settlement.feeRouter()).to.equal(c.FeeRouter);
      expect(await f.settlement.appId()).to.equal(common.APP_ID);
      expect(await f.settlement.treasury()).to.equal(treasury.address);
      expect(await f.settlement.burnReserve()).to.equal(c.BurnReserve);
      expect(await f.settlement.burnReserve()).to.not.equal(guardian.address); // signer #6 was the old burn reserve
      expect(await f.feeRouter.admin()).to.equal(deployer.address);
      const fee = await f.feeRouter.effectiveFee(ethers.ZeroHash, await f.feeRouter.FEE_MILESTONE());
      expect([fee.rateBps, fee.cumulativeCapBps, fee.active]).to.deep.equal([50n, 150n, true]);

      expect(await f.registry.applicationOwner(common.APP_ID)).to.equal(deployer.address);
      expect(await f.registry.pendingApplicationOwner(common.APP_ID)).to.equal(ethers.ZeroAddress);
      expect(await f.registry.isApplicationActive(common.APP_ID)).to.equal(true);
      expect(await f.registry.isFactTypeAllowed(common.FACT_TYPES.BILL_OF_LADING, common.APP_ID)).to.equal(true);
      expect(await f.registry.isConsumer(common.APP_ID, c.TradeSettlement)).to.equal(true);
      expect(await f.registry.isConsumer(common.APP_ID, c.EnergyApplication)).to.equal(false);
      for (const name of Object.keys(common.SCHEMA_IDS)) {
        const s = await f.registry.getSchema(common.APP_ID, common.SCHEMA_IDS[name]);
        expect([...s.requiredRoles], name).to.deep.equal(common.SCHEMA_ROLES[name].map((r) => common.ROLES[r]));
        expect(s.minAttestations, name).to.equal(BigInt(common.SCHEMA_ROLES[name].length));
        expect(s.maxAgeSeconds, name).to.equal(3600n);
        expect(s.factType, name).to.equal(common.FACT_TYPES.BILL_OF_LADING);
        expect(s.purpose, name).to.equal(common.PURPOSES[name]);
        expect([s.globalFact, s.active], name).to.deep.equal([true, true]);
      }
    });

    it("burn reserve: EDSD, mock EDM whose bridge is the deployer, bounds, sink", async function () {
      const f = await loadFixture(plainFixture);
      const [deployer] = f.signers;
      const c = f.deployment.contracts;
      expect(await f.reserve.edsd()).to.equal(c.EDSD);
      expect(await f.reserve.edm()).to.equal(c.EDM);
      expect(await f.reserve.maxBuybackAmount()).to.equal(ethers.parseUnits("50000", 6));
      expect(await f.reserve.buybackWindow()).to.equal(7n * 24n * 3600n);
      expect(await f.reserve.sink()).to.equal(f.deployment.burn.sink);
      expect(await ethers.provider.getCode(f.deployment.burn.sink)).to.not.equal("0x");
      expect(await f.reserve.totalEdmBurned()).to.equal(0n);
      expect(await f.edm.BRIDGE()).to.equal(deployer.address);
      expect(await f.edm.decimals()).to.equal(18n);
      expect(await f.edm.totalSupply()).to.equal(0n);
    });

    it("energy application: its own PoV application, consumer, three schemas, ledger and certificate bound to it", async function () {
      const f = await loadFixture(plainFixture);
      const [deployer] = f.signers;
      const c = f.deployment.contracts;
      const E = common;
      expect(E.ENERGY_APP_ID).to.not.equal(E.APP_ID);
      expect(await f.registry.applicationOwner(E.ENERGY_APP_ID)).to.equal(deployer.address);
      expect(await f.registry.isApplicationActive(E.ENERGY_APP_ID)).to.equal(true);
      expect(await f.registry.isConsumer(E.ENERGY_APP_ID, c.EnergyApplication)).to.equal(true);
      expect(await f.registry.isConsumer(E.ENERGY_APP_ID, c.TradeSettlement)).to.equal(false);
      for (const factType of Object.values(E.ENERGY_FACT_TYPES)) {
        expect(await f.registry.isFactTypeRegistered(factType)).to.equal(true);
        expect(await f.registry.isFactTypeAllowed(factType, E.ENERGY_APP_ID)).to.equal(true);
        expect(await f.registry.isFactTypeAllowed(factType, E.APP_ID)).to.equal(false);
      }
      expect(await f.registry.isFactTypeAllowed(E.FACT_TYPES.BILL_OF_LADING, E.ENERGY_APP_ID)).to.equal(false);
      expect(await f.energyApp.gate()).to.equal(c.PoVGate);
      expect(await f.energyApp.registry()).to.equal(c.PoVRegistry);
      expect(await f.energyApp.ledger()).to.equal(c.EnergyLedger);
      expect(await f.energyApp.certificate()).to.equal(c.EnergyCertificate);
      expect(await f.energyApp.appId()).to.equal(E.ENERGY_APP_ID);
      expect(await f.energyLedger.application()).to.equal(c.EnergyApplication);
      expect(await f.certificate.application()).to.equal(c.EnergyApplication);
      expect(await f.energyLedger.admin()).to.equal(deployer.address);
      expect(await f.certificate.admin()).to.equal(deployer.address);
      expect(await f.energyApp.meterSchemaId()).to.equal(E.ENERGY_SCHEMA_IDS.METER_WINDOW);
      expect(await f.energyApp.carbonSchemaId()).to.equal(E.ENERGY_SCHEMA_IDS.CARBON);
      expect(await f.energyApp.serialBindSchemaId()).to.equal(E.ENERGY_SCHEMA_IDS.CLE_BIND);
      // the ids in lib/common.js are the contract's own constants
      expect(await f.energyApp.METER_WINDOW_FACT_TYPE()).to.equal(E.ENERGY_FACT_TYPES.METER_WINDOW);
      expect(await f.energyApp.REGISTRY_SERIAL_FACT_TYPE()).to.equal(E.ENERGY_FACT_TYPES.REGISTRY_SERIAL);
      expect(await f.energyApp.ETT_MINT_PURPOSE()).to.equal(E.ENERGY_PURPOSES.ETT_MINT);
      expect(await f.energyApp.GRO_ISSUE_PURPOSE()).to.equal(E.ENERGY_PURPOSES.GRO_ISSUE);
      expect(await f.energyApp.CLE_BIND_PURPOSE()).to.equal(E.ENERGY_PURPOSES.CLE_BIND);
      const want = {
        METER_WINDOW: [["METER_OPERATOR"], 3600n, "METER_WINDOW", "ETT_MINT"],
        CARBON: [["VERIFIER", "REGISTRY"], 86400n, "REGISTRY_SERIAL", "GRO_ISSUE"],
        CLE_BIND: [["REGISTRY"], 86400n, "REGISTRY_SERIAL", "CLE_BIND"],
      };
      for (const [name, [roles, maxAge, factType, purpose]] of Object.entries(want)) {
        const s = await f.registry.getSchema(E.ENERGY_APP_ID, E.ENERGY_SCHEMA_IDS[name]);
        expect([...s.requiredRoles], name).to.deep.equal(roles.map((r) => E.ENERGY_ROLES[r]));
        expect(s.minAttestations, name).to.equal(BigInt(roles.length));
        expect(s.maxAgeSeconds, name).to.equal(maxAge);
        expect(s.factType, name).to.equal(E.ENERGY_FACT_TYPES[factType]);
        expect(s.purpose, name).to.equal(E.ENERGY_PURPOSES[purpose]);
        expect([s.globalFact, s.active], name).to.deep.equal([true, true]);
      }
    });

    it("demo attestors: four trade and three energy keys admitted, each in its own application only", async function () {
      const f = await loadFixture(plainFixture);
      const d = f.deployment;
      expect(d.trade.attestors.map((a) => a.role)).to.deep.equal(["TITLE", "CUSTOMS", "FORWARDER", "QA_LAB"]);
      expect(d.energy.attestors.map((a) => a.role)).to.deep.equal(["METER_OPERATOR", "VERIFIER", "REGISTRY"]);
      // trade attestors are signers #1..#4 of the network; energy attestors are dev accounts #7..#9
      expect(d.trade.attestors.map((a) => a.address)).to.deep.equal(f.signers.slice(1, 5).map((s) => s.address));
      expect(d.energy.attestors.map((a) => a.address)).to.deep.equal(f.signers.slice(7, 10).map((s) => s.address));
      const all = [...d.trade.attestors, ...d.energy.attestors];
      expect(new Set(all.map((a) => a.orgId)).size).to.equal(7);
      for (const [app, other, list] of [[d.trade, d.energy, d.trade.attestors], [d.energy, d.trade, d.energy.attestors]]) {
        for (const a of list) {
          expect(await f.registry.isAttestorActive(app.appId, a.address)).to.equal(true);
          expect(await f.registry.hasRole(app.appId, a.address, a.roleId)).to.equal(true);
          expect((await f.registry.getAttestor(app.appId, a.address)).orgId).to.equal(a.orgId);
          expect(await f.registry.isAttestorActive(other.appId, a.address)).to.equal(false);
        }
      }
    });

    it("exporter: reads the gate, sends through the L2 messenger predeploy, mirror unset → exports revert", async function () {
      const f = await loadFixture(plainFixture);
      expect(await f.exporter.GATE()).to.equal(f.deployment.contracts.PoVGate);
      expect(await f.exporter.MESSENGER()).to.equal("0x4200000000000000000000000000000000000007");
      expect(await f.exporter.mirror()).to.equal(ethers.ZeroAddress);
      await expect(f.exporter.exportRecord(ethers.id("any"), 400_000)).to.be.revertedWithCustomError(f.exporter, "MirrorNotSet");
    });
  });

  describe("with the L1 leg", function () {
    it("deploys PoVMirror with the L1 signer and wires exporter ↔ mirror", async function () {
      const f = await loadFixture(mirroredFixture);
      const d = f.deployment;
      expect(f.checks.filter((c) => !c.ok)).to.deep.equal([]);
      expect(d.export.mirror).to.equal(await f.mirror.getAddress());
      expect(d.export.l1).to.include({
        chainId: 741, messenger: await f.l1Messenger.getAddress(), PoVMirror: d.export.mirror, deployer: f.signers[10].address,
      });
      expect(d.export.l2Messenger).to.equal(await f.l2Messenger.getAddress());
      expect(await f.exporter.mirror()).to.equal(d.export.mirror);
      expect(await f.exporter.MESSENGER()).to.equal(await f.l2Messenger.getAddress());
      expect(await f.mirror.MESSENGER()).to.equal(await f.l1Messenger.getAddress());
      expect(await f.mirror.EXPORTER()).to.equal(d.contracts.PoVExporter);
      expect(await f.mirror.L2_GATE()).to.equal(d.contracts.PoVGate);
      expect(await f.mirror.L2_CHAIN_ID()).to.equal(741n);
      // the mirror was deployed by the L1 signer, not by the L2 deployer
      const tx = await ethers.provider.getTransaction(d.export.l1.deployTx);
      expect(tx.from).to.equal(f.signers[10].address);
      // setMirror is one-time
      await expect(f.exporter.setMirror(f.signers[11].address)).to.be.revertedWithCustomError(f.exporter, "MirrorAlreadySet");
      // the mirror is not among the L2 contracts of the file
      expect(Object.keys(d.contracts)).to.not.include("PoVMirror");
    });

    it("verification needs an L1 provider when a mirror is recorded, and checks the L1 side", async function () {
      const f = await loadFixture(mirroredFixture);
      await expect(lib.verifyWiring(hre, f.deployment, { log: quiet })).to.be.rejectedWith(/PoVMirror read back from L1 — no L1 provider given/);
      const checks = await lib.verifyWiring(hre, f.deployment, { log: quiet, l1Provider: ethers.provider });
      expect(checks.filter((c) => !c.ok)).to.deep.equal([]);
      expect(checks.map((c) => c.label)).to.include.members([
        "PoVMirror.EXPORTER == PoVExporter", "PoVMirror.L2_GATE == PoVGate", "PoVMirror.MESSENGER == L1 messenger",
        "PoVMirror.L2_CHAIN_ID == this chain", "PoVMirror and PoVGate agree on the record version",
      ]);
      const wrong = structuredClone(f.deployment);
      wrong.export.l1.messenger = f.signers[12].address;
      await expect(lib.verifyWiring(hre, wrong, { log: quiet, l1Provider: ethers.provider }))
        .to.be.rejectedWith(/PoVMirror\.MESSENGER == L1 messenger/);
    });

    it("refuses an L1 messenger without code", async function () {
      const signers = await ethers.getSigners();
      await expect(lib.deployAll(hre, { log: quiet, l1: { signer: signers[10], messenger: signers[11].address } }))
        .to.be.rejectedWith(/L1 messenger .* has no code/);
    });
  });

  describe("verifyWiring fails loudly", function () {
    const failing = async (deployment, pattern) => {
      await expect(lib.verifyWiring(hre, deployment, { log: quiet })).to.be.rejectedWith(pattern);
      const checks = await lib.verifyWiring(hre, deployment, { log: quiet, noThrow: true });
      expect(checks.some((c) => !c.ok)).to.equal(true);
      return checks.filter((c) => !c.ok).map((c) => c.label);
    };

    it("passes on the untouched deployment and logs every check", async function () {
      const f = await loadFixture(plainFixture);
      const lines = [];
      const checks = await lib.verifyWiring(hre, f.deployment, { log: (s) => lines.push(s) });
      expect(checks.every((c) => c.ok)).to.equal(true);
      expect(lines.filter((l) => l.includes("✓")).length).to.equal(checks.length);
      expect(lines.at(-1)).to.include(`${checks.length} of ${checks.length} checks passed`);
    });

    it("when the file names another guardian, treasury, operator or admin", async function () {
      const f = await loadFixture(plainFixture);
      const other = f.signers[15].address;
      for (const [field, label] of [
        ["guardian", /PoVRegistry\.guardian == guardian/],
        ["treasury", /TradeSettlement\.treasury == treasury/],
        ["operator", /TradeSettlement: operator has OPERATOR_ROLE/],
        ["admin", /PoVRegistry\.networkAdmin == admin/],
        ["redeemer", /EDSD: redeemer has REDEEMER_ROLE/],
      ]) {
        const d = structuredClone(f.deployment);
        d.accounts[field] = other;
        await failing(d, /deployment verification FAILED/);
        await failing(d, label);
      }
    });

    it("when two contract addresses are swapped, one is missing, or one has no code", async function () {
      const f = await loadFixture(plainFixture);
      let d = structuredClone(f.deployment);
      [d.contracts.EnergyLedger, d.contracts.EnergyCertificate] = [d.contracts.EnergyCertificate, d.contracts.EnergyLedger];
      await failing(d, /EnergyApplication\.ledger == EnergyLedger/);
      d = structuredClone(f.deployment);
      delete d.contracts.BurnReserve;
      expect(await failing(d, /BurnReserve has an address in the deployment/)).to.deep.equal(["BurnReserve has an address in the deployment"]);
      d = structuredClone(f.deployment);
      d.contracts.EDSD = f.signers[15].address;
      const labels = await failing(d, /EDSD has code at/);
      expect(labels).to.include("TradeSettlement.edsd == EDSD");
    });

    it("when a listed role holder does not hold the role, or a required role has no holder listed", async function () {
      const f = await loadFixture(plainFixture);
      let d = structuredClone(f.deployment);
      d.roles.BurnReserve.OPERATOR_ROLE = [f.signers[15].address];
      await failing(d, new RegExp(`BurnReserve: ${f.signers[15].address} has OPERATOR_ROLE`));
      d = structuredClone(f.deployment);
      d.roles.EDSD.CONTROLLER_ROLE = [];
      await failing(d, /EDSD: the deployment lists a holder of CONTROLLER_ROLE/);
      d = structuredClone(f.deployment);
      delete d.roles.EnergyApplication;
      await failing(d, /EnergyApplication has its role grants in the deployment/);
    });

    it("when the file is for another chain, or its config differs from the chain", async function () {
      const f = await loadFixture(plainFixture);
      let d = structuredClone(f.deployment);
      d.chainId = 7410;
      await failing(d, /deployment is for this chain \(741\) — the file says chain 7410/);
      d = structuredClone(f.deployment);
      d.config.adminDelay = 86400;
      await failing(d, /EDSD\.defaultAdminDelay == 86400 s/);
      d = structuredClone(f.deployment);
      d.burn.maxBuybackAmount = "1";
      await failing(d, /BurnReserve\.maxBuybackAmount/);
      d = structuredClone(f.deployment);
      d.export.mirror = f.signers[15].address;
      await failing(d, /PoVExporter\.mirror ==/);
    });

    it("when the chain drifts from the file: a revoked pauser, a paused contract, a new burn reserve, a removed consumer", async function () {
      const cases = [
        [async (f) => f.edsd.revokeRole(await f.edsd.PAUSER_ROLE(), f.signers[6].address), /EDSD: guardian holds PAUSER_ROLE/],
        [async (f) => f.settlement.connect(f.signers[6]).pause(), /TradeSettlement is not paused/],
        [async (f) => f.gate.connect(f.signers[6]).pause(), /PoVGate is not paused/],
        [async (f) => f.settlement.setBurnReserve(f.signers[6].address), /TradeSettlement\.burnReserve == BurnReserve/],
        [async (f) => f.registry.setConsumer(common.ENERGY_APP_ID, f.deployment.contracts.EnergyApplication, false), /isConsumer\(energy app, EnergyApplication\)/],
        [async (f) => f.registry.setGuardian(ethers.ZeroAddress), /PoVRegistry\.guardian == guardian/],
        [async (f) => f.registry.deactivateSchema(common.APP_ID, common.SCHEMA_IDS.CUSTOMS), /schema TRADE_CUSTOMS_V1 active/],
        [async (f) => f.registry.setAttestorStatus(common.ENERGY_APP_ID, f.deployment.energy.attestors[0].address, 2, "test"), /energy attestor .* is active/],
        [async (f) => f.registry.setFactTypeApplication(common.ENERGY_FACT_TYPES.METER_WINDOW, common.ENERGY_APP_ID, false), /isFactTypeAllowed\(METER_WINDOW, energy app\)/],
      ];
      for (const [mutate, pattern] of cases) {
        const f = await loadFixture(plainFixture);
        await mutate(f);
        await failing(f.deployment, pattern);
      }
    });
  });

  describe("options", function () {
    it("admin delay is applied to all four AccessControlDefaultAdminRules contracts", async function () {
      const { deployment } = await lib.deployAll(hre, { log: quiet, adminDelay: 172800 });
      const f = await instances(deployment);
      expect(deployment.config.adminDelay).to.equal(172800);
      for (const contract of [f.edsd, f.settlement, f.reserve, f.energyApp]) {
        expect(await contract.defaultAdminDelay()).to.equal(172800n);
      }
      await expect(lib.deployAll(hre, { log: quiet, adminDelay: 1n << 48n })).to.be.rejectedWith(/admin delay out of range/);
    });

    it("explicit treasury, guardian, operator and BurnReserve bounds are used", async function () {
      const s = await ethers.getSigners();
      const { deployment } = await lib.deployAll(hre, {
        log: quiet, treasury: s[11].address, guardian: s[12].address, operator: s[13].address,
        maxBuybackAmount: ethers.parseUnits("1000", 6), buybackWindow: 3600,
      });
      const f = await instances(deployment);
      expect(deployment.accounts).to.include({ treasury: s[11].address, guardian: s[12].address, operator: s[13].address, redeemer: s[13].address });
      expect(await f.settlement.treasury()).to.equal(s[11].address);
      expect(await f.registry.guardian()).to.equal(s[12].address);
      expect(await f.reserve.hasRole(await f.reserve.OPERATOR_ROLE(), s[13].address)).to.equal(true);
      expect(await f.reserve.hasRole(await f.reserve.OPERATOR_ROLE(), s[0].address)).to.equal(false);
      expect(await f.edsd.hasRole(await f.edsd.REDEEMER_ROLE(), s[13].address)).to.equal(true);
      expect(await f.reserve.maxBuybackAmount()).to.equal(ethers.parseUnits("1000", 6));
      expect(await f.reserve.buybackWindow()).to.equal(3600n);
    });

    it("a given EDM token is used instead of the mock", async function () {
      const edm = await (await ethers.getContractFactory("MockBurnableEDM")).deploy();
      const { deployment } = await lib.deployAll(hre, { log: quiet, edm: await edm.getAddress() });
      expect(deployment.contracts.EDM).to.equal(await edm.getAddress());
      expect(deployment.burn.edmIsMock).to.equal(false);
      const f = await instances(deployment);
      expect(await f.reserve.edm()).to.equal(await edm.getAddress());
      const s = await ethers.getSigners();
      await expect(lib.deployAll(hre, { log: quiet, edm: s[15].address })).to.be.rejectedWith(/EDM token .* has no code/);
    });

    it("an application owner starts the two-step transfer; the deployer owns until it is accepted", async function () {
      const s = await ethers.getSigners();
      const { deployment } = await lib.deployAll(hre, { log: quiet, appOwner: s[14].address });
      const f = await instances(deployment);
      expect(deployment.accounts.applicationOwner).to.equal(s[0].address);
      expect(deployment.accounts.pendingApplicationOwner).to.equal(s[14].address);
      for (const appId of [common.APP_ID, common.ENERGY_APP_ID]) {
        expect(await f.registry.applicationOwner(appId)).to.equal(s[0].address);
        expect(await f.registry.pendingApplicationOwner(appId)).to.equal(s[14].address);
        await expect(f.registry.connect(s[15]).acceptApplication(appId)).to.be.revertedWithCustomError(f.registry, "NotPendingApplicationOwner");
        await f.registry.connect(s[14]).acceptApplication(appId);
        expect(await f.registry.applicationOwner(appId)).to.equal(s[14].address);
      }
      // after the acceptance the file (which still names the deployer as owner) no longer matches
      await expect(lib.verifyWiring(hre, deployment, { log: quiet })).to.be.rejectedWith(/trade application owner == admin/);
    });

    it("without demo attestors nobody is admitted", async function () {
      const { deployment } = await lib.deployAll(hre, { log: quiet, demoAttestors: false });
      const f = await instances(deployment);
      expect(deployment.config.demoAttestors).to.equal(false);
      expect(deployment.trade.attestors).to.deep.equal([]);
      expect(deployment.energy.attestors).to.deep.equal([]);
      const s = await ethers.getSigners();
      expect(await f.registry.isAttestorActive(common.APP_ID, s[1].address)).to.equal(false);
      expect(await f.registry.isAttestorActive(common.ENERGY_APP_ID, s[7].address)).to.equal(false);
    });

    it("refuses a guardian that is the admin, and invalid addresses", async function () {
      const s = await ethers.getSigners();
      await expect(lib.deployAll(hre, { log: quiet, guardian: s[0].address })).to.be.rejectedWith(/guardian must be a different account/);
      await expect(lib.deployAll(hre, { log: quiet, treasury: "0x1234" })).to.be.rejectedWith(/treasury is not a valid address/);
      await expect(lib.deployAll(hre, { log: quiet, guardian: ethers.ZeroAddress })).to.be.rejectedWith(/must not be the zero address/);
    });
  });

  describe("optionsFromEnv", function () {
    const A = "0x00000000000000000000000000000000000000a1";
    it("no variables: no options (all defaults)", function () {
      expect(lib.optionsFromEnv(hre, {})).to.deep.equal({});
    });

    it("parses addresses, the admin delay and the BurnReserve bounds", function () {
      const o = lib.optionsFromEnv(hre, {
        TREASURY_ADDRESS: A, GUARDIAN_ADDRESS: A, OPERATOR_ADDRESS: A, APP_OWNER_ADDRESS: A, EDM_ADDRESS: A, EDMA_L2_MESSENGER: A,
        ADMIN_DELAY: "86400", BURN_MAX_BUYBACK_EDSD: "2500.5", BURN_BUYBACK_WINDOW_SECONDS: "7200", EDMA_DEMO_ATTESTORS: "false",
      });
      const a = ethers.getAddress(A);
      expect(o).to.deep.equal({
        treasury: a, guardian: a, operator: a, appOwner: a, edm: a, l2Messenger: a,
        adminDelay: 86400n, maxBuybackAmount: 2_500_500_000n, buybackWindow: 7200n, demoAttestors: false,
      });
    });

    it("rejects BURN_RESERVE_ADDRESS, malformed values and half an L1 configuration", function () {
      expect(() => lib.optionsFromEnv(hre, { BURN_RESERVE_ADDRESS: A })).to.throw(/BURN_RESERVE_ADDRESS is no longer supported/);
      expect(() => lib.optionsFromEnv(hre, { TREASURY_ADDRESS: "nope" })).to.throw(/TREASURY_ADDRESS is not a valid address/);
      expect(() => lib.optionsFromEnv(hre, { ADMIN_DELAY: "1 day" })).to.throw(/ADMIN_DELAY must be a number of seconds/);
      expect(() => lib.optionsFromEnv(hre, { BURN_MAX_BUYBACK_EDSD: "-5" })).to.throw(/BURN_MAX_BUYBACK_EDSD/);
      expect(() => lib.optionsFromEnv(hre, { BURN_BUYBACK_WINDOW_SECONDS: "1h" })).to.throw(/BURN_BUYBACK_WINDOW_SECONDS/);
      expect(() => lib.optionsFromEnv(hre, { EDMA_DEMO_ATTESTORS: "yes" })).to.throw(/EDMA_DEMO_ATTESTORS must be true or false/);
      expect(() => lib.optionsFromEnv(hre, { EDMA_L1_RPC_URL: "http://l1:8545" })).to.throw(/set both EDMA_L1_RPC_URL and EDMA_L1_MESSENGER/);
      expect(() => lib.optionsFromEnv(hre, { EDMA_L1_MESSENGER: A })).to.throw(/set both EDMA_L1_RPC_URL and EDMA_L1_MESSENGER/);
      // the in-process network has no private keys in its config: the L1 key must be given
      expect(() => lib.optionsFromEnv(hre, { EDMA_L1_RPC_URL: "http://l1:8545", EDMA_L1_MESSENGER: A })).to.throw(/set EDMA_L1_DEPLOYER_KEY/);
    });

    it("builds the L1 signer from EDMA_L1_DEPLOYER_KEY", function () {
      const key = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"; // dev account #1 (public)
      const o = lib.optionsFromEnv(hre, { EDMA_L1_RPC_URL: "http://l1:8545", EDMA_L1_MESSENGER: A, EDMA_L1_DEPLOYER_KEY: key });
      expect(o.l1.messenger).to.equal(ethers.getAddress(A));
      expect(o.l1.rpcUrl).to.equal("http://l1:8545");
      expect(o.l1.signer.address).to.equal("0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
    });
  });

  it("script/Deploy.s.js exports the same functions and does not run when required", function () {
    expect(wrapper.deployAll).to.equal(lib.deployAll);
    expect(wrapper.verifyWiring).to.equal(lib.verifyWiring);
    expect(wrapper.optionsFromEnv).to.equal(lib.optionsFromEnv);
  });
});
