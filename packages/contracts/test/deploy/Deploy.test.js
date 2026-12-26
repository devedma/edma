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
        "fees", "trade", "market", "energy", "burn", "tokens", "closedLoop", "export", "bridge",
      ]);
      // the USDvf closed loop (D-30): closed by default, the two receiving addresses of the fees admitted
      expect(d.closedLoop).to.deep.equal({ transfersOpen: false, participants: [treasury.address, d.contracts.BurnReserve] });
      // the token's public name and symbol (spec D-26), read from chain into the file; the key
      // stays the internal contract name
      expect(d.tokens).to.deep.equal({ EDSD: { name: "USD Verified", symbol: "USDvf", decimals: 6 } });
      expect({ name: lib.EDSD_NAME, symbol: lib.EDSD_SYMBOL, decimals: lib.EDSD_DECIMALS }).to.deep.equal(d.tokens.EDSD);
      // no L1, no bridge: the fallback mock EDM, said so in the file
      expect(d.bridge).to.equal(null);
      expect(d.burn).to.include({ edmKind: "MockBridgedEDM", edmIsMock: true });
      expect(d.accounts).to.deep.equal({
        admin: deployer.address, pendingAdmin: null, operator: deployer.address, redeemer: deployer.address, guardian: guardian.address,
        treasury: treasury.address, applicationOwner: deployer.address, pendingApplicationOwner: null,
      });
      expect(d.config).to.deep.equal({
        adminDelay: 0, maxBuybackAmount: "10000000000", buybackWindow: 604800, demoAttestors: true, allowEoaAdmin: false,
        deployerRetires: false, allowExporterWithoutMirror: false,
      });
      expect(d.fees).to.deep.equal({
        milestone: { rateBps: 50, cumulativeCapBps: 150 },
        redemption: { bps: 0, recipient: ethers.ZeroAddress }, // no USDvf redemption fee by default (D-37)
      });
      expect(d.burn).to.include({ periodCap: "10000000000", periodLength: 2592000, minEdmPerEdsd: "2000000000000000000" });
      expect(d.trade.purposes).to.deep.equal(common.PURPOSES);
      expect(d.trade.factPurposes.map((p) => `${p.factTypeName}/${p.purposeName}`)).to.deep.equal([
        "BILL_OF_LADING/ON_BOARD", "BILL_OF_LADING/CUSTOMS", "BILL_OF_LADING/ARRIVAL_QA", "BILL_OF_LADING/DELIVERY",
      ]);
      expect(d.energy.factPurposes.map((p) => `${p.factTypeName}/${p.purposeName}`)).to.deep.equal([
        "METER_WINDOW/ETT_MINT", "REGISTRY_SERIAL/GRO_ISSUE", "REGISTRY_SERIAL/CLE_BIND",
      ]);
      expect(d.energy.registries).to.deep.equal({
        "I-REC": ethers.id("registry.I-REC"), VERRA: ethers.id("registry.VERRA"), "GOLD-STANDARD": ethers.id("registry.GOLD-STANDARD"),
      });
      expect(d.energy.programmes).to.deep.equal({ REC: ethers.id("REC"), "I-REC": ethers.id("I-REC"), GO: ethers.id("GO") });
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

    it("access control: admin, delay and every role on EDSD, FeeRouter, TradeSettlement, BurnReserve, EnergyApplication", async function () {
      const f = await loadFixture(plainFixture);
      const [deployer, , , , , , guardian] = f.signers;
      const c = f.deployment.contracts;
      for (const [name, contract] of [["EDSD", f.edsd], ["FeeRouter", f.feeRouter], ["TradeSettlement", f.settlement], ["BurnReserve", f.reserve], ["EnergyApplication", f.energyApp]]) {
        const ADMIN = await contract.DEFAULT_ADMIN_ROLE();
        expect(await contract.defaultAdmin(), name).to.equal(deployer.address);
        expect(await contract.defaultAdminDelay(), name).to.equal(0n);
        expect((await contract.pendingDefaultAdmin())[0], name).to.equal(ethers.ZeroAddress);
        expect(await contract.hasRole(ADMIN, deployer.address), name).to.equal(true);
        expect(await contract.hasRole(ADMIN, guardian.address), name).to.equal(false);
        if (name === "FeeRouter") continue; // FeeRouter has no pause and no other role
        const PAUSER = await contract.PAUSER_ROLE();
        expect(PAUSER, name).to.equal(ethers.id("PAUSER_ROLE"));
        expect(await contract.hasRole(PAUSER, guardian.address), name).to.equal(true);
        expect(await contract.hasRole(PAUSER, deployer.address), name).to.equal(false);
      }
      // FeeRouter: only its default admin can change a fee
      await expect(f.feeRouter.connect(guardian).setGlobalFee(await f.feeRouter.FEE_MILESTONE(), 60, 150))
        .to.be.revertedWithCustomError(f.feeRouter, "AccessControlUnauthorizedAccount");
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
        FeeRouter: { DEFAULT_ADMIN_ROLE: [deployer.address] },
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
      expect(await f.feeRouter.defaultAdmin()).to.equal(deployer.address);
      const fee = await f.feeRouter.effectiveFee(ethers.ZeroHash, await f.feeRouter.FEE_MILESTONE());
      expect([fee.rateBps, fee.cumulativeCapBps, fee.active]).to.deep.equal([50n, 150n, true]);
      expect([...(await f.feeRouter.feeTerms(ethers.id("any corridor"), await f.feeRouter.FEE_MILESTONE()))]).to.deep.equal([50n, 150n]);
      // the purposes of the shared fact type were registered by the network before the schemas
      for (const purpose of Object.values(common.PURPOSES)) {
        expect(await f.registry.isFactPurposeRegistered(common.FACT_TYPES.BILL_OF_LADING, purpose)).to.equal(true);
        expect(await f.registry.isFactPurposeRegistered(common.ENERGY_FACT_TYPES.METER_WINDOW, purpose)).to.equal(false);
      }
      expect(await f.registry.isFactPurposeRegistered(common.FACT_TYPES.BILL_OF_LADING, ethers.id("MADE_UP"))).to.equal(false);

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

    it("burn reserve: EDSD, mock EDM whose bridge is the deployer, bounds, period cap, price bound, sink", async function () {
      const f = await loadFixture(plainFixture);
      const [deployer] = f.signers;
      const c = f.deployment.contracts;
      expect(await f.reserve.edsd()).to.equal(c.EDSD);
      expect(await f.reserve.edm()).to.equal(c.EDM);
      expect(await f.reserve.maxBuybackAmount()).to.equal(ethers.parseUnits("10000", 6));
      expect(await f.reserve.minBuybackAmount()).to.equal(ethers.parseUnits("156.25", 6)); // periodCap / 64
      expect(await f.reserve.buybackWindow()).to.equal(7n * 24n * 3600n);
      expect(await f.reserve.periodCap()).to.equal(ethers.parseUnits("10000", 6));
      expect(await f.reserve.periodLength()).to.equal(30n * 24n * 3600n);
      expect(await f.reserve.periodAllowance()).to.equal(ethers.parseUnits("10000", 6));
      // the price bound is set, so a buyback is not refused with PriceBoundNotSet
      expect(await f.reserve.minEdmPerEdsd()).to.equal(ethers.parseUnits("2", 18));
      expect(await f.reserve.minEdmFor(ethers.parseUnits("250", 6))).to.equal(ethers.parseUnits("500", 18));
      await expect(f.reserve.openBuyback(1n, f.signers[15].address, ethers.id("ref")))
        .to.be.revertedWithCustomError(f.reserve, "BuybackTooSmall").withArgs(1n, ethers.parseUnits("156.25", 6));
      await expect(f.reserve.openBuyback(await f.reserve.minBuybackAmount(), f.signers[15].address, ethers.id("ref")))
        .to.be.revertedWithCustomError(f.reserve, "InsufficientReserve");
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
      expect(f.checks.map((c) => c.label)).to.include.members(["EnergyLedger.admin == deployer", "EnergyCertificate.admin == deployer"]);
      expect(await f.energyApp.meterSchemaId()).to.equal(E.ENERGY_SCHEMA_IDS.METER_WINDOW);
      expect(await f.energyApp.carbonSchemaId()).to.equal(E.ENERGY_SCHEMA_IDS.CARBON);
      expect(await f.energyApp.serialBindSchemaId()).to.equal(E.ENERGY_SCHEMA_IDS.CLE_BIND);
      // registries and energy programmes: exactly the listed ones are allowed
      for (const registryId of Object.values(E.ENERGY_REGISTRIES)) expect(await f.energyApp.registryAllowed(registryId)).to.equal(true);
      for (const programme of Object.values(E.ENERGY_PROGRAMME_TYPES)) expect(await f.energyApp.energyProgrammeAllowed(programme)).to.equal(true);
      expect(await f.energyApp.registryAllowed(ethers.id("registry.OTHER"))).to.equal(false);
      expect(await f.energyApp.registryAllowed(ethers.id("I-REC"))).to.equal(false); // the id is keccak256("registry.I-REC")
      expect(await f.energyApp.energyProgrammeAllowed(ethers.id("VCU"))).to.equal(false); // a carbon programme is not an energy programme
      for (const p of E.ENERGY_FACT_PURPOSES) expect(await f.registry.isFactPurposeRegistered(p.factType, p.purpose), p.purposeName).to.equal(true);
      expect(await f.registry.isFactPurposeRegistered(E.ENERGY_FACT_TYPES.METER_WINDOW, E.ENERGY_PURPOSES.CLE_BIND)).to.equal(false);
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

    it("demo attestors: each is network-approved for exactly the shared fact types its role signs", async function () {
      const f = await loadFixture(plainFixture);
      const d = f.deployment;
      const T = common.FACT_TYPES.BILL_OF_LADING;
      const { METER_WINDOW, REGISTRY_SERIAL } = common.ENERGY_FACT_TYPES;
      expect(d.trade.attestors.map((a) => a.factTypes)).to.deep.equal([["BILL_OF_LADING"], ["BILL_OF_LADING"], ["BILL_OF_LADING"], ["BILL_OF_LADING"]]);
      expect(d.energy.attestors.map((a) => a.factTypes)).to.deep.equal([["METER_WINDOW"], ["REGISTRY_SERIAL"], ["REGISTRY_SERIAL"]]);
      for (const a of d.trade.attestors) {
        expect(await f.registry.isFactTypeAttestor(T, a.address)).to.equal(true);
        expect(await f.registry.isFactTypeAttestor(METER_WINDOW, a.address)).to.equal(false);
        expect(await f.registry.isFactTypeAttestor(REGISTRY_SERIAL, a.address)).to.equal(false);
      }
      const [meterOperator, verifier, registryAttestor] = d.energy.attestors;
      expect(await f.registry.isFactTypeAttestor(METER_WINDOW, meterOperator.address)).to.equal(true);
      expect(await f.registry.isFactTypeAttestor(REGISTRY_SERIAL, meterOperator.address)).to.equal(false);
      for (const a of [verifier, registryAttestor]) {
        expect(await f.registry.isFactTypeAttestor(REGISTRY_SERIAL, a.address)).to.equal(true);
        expect(await f.registry.isFactTypeAttestor(METER_WINDOW, a.address)).to.equal(false);
        expect(await f.registry.isFactTypeAttestor(T, a.address)).to.equal(false);
      }
      // the demo's "unapproved broker" is not touched by the deployment
      const unapproved = common.devWallet(common.UNAPPROVED_DEMO_ATTESTOR.signerIndex).address;
      expect(await f.registry.isAttestorActive(d.trade.appId, unapproved)).to.equal(false);
      expect(await f.registry.isFactTypeAttestor(T, unapproved)).to.equal(false);
      // an attestation is admitted with a timestamp: activeSince is the admission block
      expect(await f.registry.activeSince(d.trade.appId, d.trade.attestors[0].address)).to.be.greaterThan(0n);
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
      // the public name, symbol and decimals are read back from the chain
      expect(checks.map((c) => c.label)).to.include.members([
        "USDvf: EDSD contract decimals() == 6",
        'USDvf: EDSD contract name() and symbol() are "USD Verified" / USDvf (as recorded)',
      ]);
    });

    it("when the recorded token name or symbol differs from the chain; a file without a tokens section is checked against the decided name", async function () {
      const f = await loadFixture(plainFixture);
      const edit = (fn) => { const d = structuredClone(f.deployment); fn(d); return d; };
      const label = 'USDvf: EDSD contract name() and symbol() are "USD Verified" / USDvf (as recorded)';
      expect(await failing(edit((d) => { d.tokens.EDSD.symbol = "EDSD"; }), /name\(\) and symbol\(\)/)).to.include(label);
      expect(await failing(edit((d) => { d.tokens.EDSD.name = "Something else"; }), /name\(\) and symbol\(\)/)).to.include(label);
      expect(await failing(edit((d) => { d.tokens.EDSD.decimals = 18; }), /name\(\) and symbol\(\)/)).to.include(label);
      const old = edit((d) => { delete d.tokens; });
      const checks = await lib.verifyWiring(hre, old, { log: quiet, noThrow: true });
      expect(checks.filter((c) => !c.ok)).to.deep.equal([]);
      expect(checks.map((c) => c.label)).to.include('USDvf: EDSD contract name() and symbol() are "USD Verified" / USDvf');
    });

    it("when the file names another guardian, treasury, operator or admin", async function () {
      const f = await loadFixture(plainFixture);
      const other = f.signers[15].address;
      for (const [field, label] of [
        ["guardian", /PoVRegistry\.guardian == guardian/],
        ["treasury", /TradeSettlement\.treasury == treasury/],
        ["operator", /TradeSettlement: operator has OPERATOR_ROLE/],
        ["admin", /PoVRegistry\.networkAdmin == admin/],
        ["redeemer", /EDSD contract: redeemer has REDEEMER_ROLE/],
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
      expect(labels).to.include("TradeSettlement.edsd == USDvf");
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

    it("when the file's new settings differ from the chain: fee terms, period limit, price bound, purposes, approvals, registries, pending admin", async function () {
      const f = await loadFixture(plainFixture);
      const edit = async (mutate, pattern) => {
        const d = structuredClone(f.deployment);
        mutate(d);
        return failing(d, pattern);
      };
      await edit((d) => { d.fees.milestone.rateBps = 60; }, /FeeRouter: milestone fee terms are 60 bps/);
      await edit((d) => { delete d.fees; }, /the deployment records the milestone fee terms/);
      await edit((d) => { d.burn.periodCap = "1"; }, /BurnReserve\.periodCap/);
      await edit((d) => { d.burn.periodLength = 3600; }, /BurnReserve\.periodLength/);
      await edit((d) => { d.burn.minEdmPerEdsd = "1"; }, /BurnReserve\.minEdmPerEdsd \(price bound\)/);
      await edit((d) => { d.trade.factPurposes[0].purpose = ethers.id("MADE_UP"); }, /fact purpose \(BILL_OF_LADING, ON_BOARD\) is registered by the network/);
      await edit((d) => { d.trade.factPurposes.pop(); }, /every trade schema's \(fact type, purpose\) is among the listed fact purposes/);
      await edit((d) => { d.energy.factPurposes = []; }, /the deployment lists the fact purposes of the energy application/);
      await edit((d) => { d.trade.attestors[0].factTypes = []; }, /trade attestor .*: the deployment lists its network approvals/);
      await edit((d) => { d.energy.attestors[0].factTypes = ["REGISTRY_SERIAL"]; }, /energy attestor .* is network-approved for REGISTRY_SERIAL/);
      await edit((d) => { d.energy.registries.OTHER = ethers.id("registry.OTHER"); }, /EnergyApplication: registry OTHER is allowed/);
      await edit((d) => { d.energy.programmes = {}; }, /the deployment lists the allowed energy programmes/);
      await edit((d) => { d.accounts.pendingAdmin = f.signers[15].address; }, /EDSD\.pendingDefaultAdmin == /);
      await edit((d) => { d.accounts.pendingAdmin = f.signers[15].address; }, /PoVRegistry\.pendingNetworkAdmin == /);
      await edit((d) => { delete d.roles.FeeRouter; }, /FeeRouter has its role grants in the deployment/);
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
        // the settings added by the fix wave
        [async (f) => f.registry.setFactTypeAttestor(common.FACT_TYPES.BILL_OF_LADING, f.deployment.trade.attestors[1].address, false), /trade attestor .* is network-approved for BILL_OF_LADING/],
        [async (f) => f.energyApp.setRegistryAllowed(common.ENERGY_REGISTRIES.VERRA, false), /EnergyApplication: registry VERRA is allowed/],
        [async (f) => f.energyApp.setEnergyProgramme(common.ENERGY_PROGRAMME_TYPES.GO, false), /EnergyApplication: energy programme GO is allowed/],
        [async (f) => f.feeRouter.setGlobalFee(await f.feeRouter.FEE_MILESTONE(), 75, 150), /FeeRouter: milestone fee terms are 50 bps with a 150 bps cumulative cap/],
        [async (f) => f.reserve.setMinEdmPerEdsd(1n), /BurnReserve\.minEdmPerEdsd \(price bound\)/],
        [async (f) => f.reserve.setPeriodLimit(ethers.parseUnits("60000", 6), 30 * 24 * 3600), /BurnReserve\.periodCap/],
        [async (f) => f.reserve.setPeriodLimit(ethers.parseUnits("10000", 6), 60 * 24 * 3600), /BurnReserve\.periodLength/],
        [async (f) => f.feeRouter.beginDefaultAdminTransfer(f.signers[15].address), /FeeRouter\.pendingDefaultAdmin == none/],
        [async (f) => f.registry.transferNetworkAdmin(f.signers[15].address), /PoVRegistry\.pendingNetworkAdmin == none/],
        [async (f) => f.settlement.grantRole(await f.settlement.PAUSER_ROLE(), f.signers[0].address), /TradeSettlement: admin does not hold PAUSER_ROLE/],
      ];
      for (const [mutate, pattern] of cases) {
        const f = await loadFixture(plainFixture);
        await mutate(f);
        await failing(f.deployment, pattern);
      }
    });
  });

  describe("market orders (TradeSettlement's market module, fee codes, fact type, schemas)", function () {
    const failing = async (deployment, pattern) => {
      await expect(lib.verifyWiring(hre, deployment, { log: quiet })).to.be.rejectedWith(pattern);
    };

    it("records and sets the market section: module, fees, MARKET_MILESTONE with three purposes and schemas, advance limit 3000, arbitration schema", async function () {
      const f = await loadFixture(plainFixture);
      const m = f.deployment.market;
      const id = ethers.id;
      expect(Object.keys(m)).to.deep.equal([
        "module", "fees", "factTypes", "purposes", "roles", "schemas", "factPurposes", "maxAdvanceBps", "arbitrationSchemaId", "attestors",
      ]);
      expect(m.module).to.equal(await f.settlement.marketModule());
      expect(await ethers.provider.getCode(m.module)).to.not.equal("0x");
      expect(m.fees).to.deep.equal({ transfer: { rateBps: 100, cumulativeCapBps: 100 }, marketRelease: { rateBps: 0, cumulativeCapBps: 1 } });
      expect(m.factTypes).to.deep.equal({ MARKET_MILESTONE: id("MARKET_MILESTONE") });
      expect(m.purposes).to.deep.equal({ MILESTONE_RELEASE: id("MILESTONE_RELEASE"), ADVANCE: id("ADVANCE"), DISPUTE_RELEASE: id("DISPUTE_RELEASE") });
      expect(m.roles).to.deep.equal({ CLIENT: id("CLIENT"), INDEPENDENT: id("INDEPENDENT"), ARBITER: id("ARBITER") });
      expect(m.schemas).to.deep.equal({ MILESTONE: id("MARKET_MILESTONE_V1"), ADVANCE: id("MARKET_ADVANCE_V1"), DISPUTE: id("MARKET_DISPUTE_V1") });
      expect(m.factPurposes.map((p) => `${p.factTypeName}/${p.purposeName}`)).to.deep.equal([
        "MARKET_MILESTONE/MILESTONE_RELEASE", "MARKET_MILESTONE/ADVANCE", "MARKET_MILESTONE/DISPUTE_RELEASE",
      ]);
      expect([m.maxAdvanceBps, m.arbitrationSchemaId]).to.deep.equal([3000, id("MARKET_DISPUTE_V1")]);
      // the chain
      expect(await f.settlement.maxAdvanceBps()).to.equal(3000n);
      expect(await f.settlement.arbitrationSchemaId()).to.equal(id("MARKET_DISPUTE_V1"));
      expect(await f.registry.isFactTypeAllowed(m.factTypes.MARKET_MILESTONE, f.deployment.trade.appId)).to.equal(true);
      for (const [name, roles, purpose] of [
        ["MILESTONE", ["CLIENT", "INDEPENDENT"], "MILESTONE_RELEASE"], ["ADVANCE", ["CLIENT"], "ADVANCE"], ["DISPUTE", ["ARBITER"], "DISPUTE_RELEASE"],
      ]) {
        const sc = await f.registry.getSchema(f.deployment.trade.appId, m.schemas[name]);
        expect([sc.active, sc.globalFact, Number(sc.minAttestations), Number(sc.maxAgeSeconds), sc.factType, sc.purpose], name)
          .to.deep.equal([true, true, roles.length, 604800, m.factTypes.MARKET_MILESTONE, m.purposes[purpose]]);
        expect([...sc.requiredRoles], name).to.deep.equal(roles.map((r) => m.roles[r]));
      }
      for (const [code, terms] of [[await f.settlement.FEE_TRANSFER(), m.fees.transfer], [await f.settlement.FEE_MARKET_RELEASE(), m.fees.marketRelease]]) {
        const t = await f.feeRouter.feeTerms(ethers.ZeroHash, code);
        expect([Number(t.rateBps), Number(t.cumulativeCapBps)]).to.deep.equal([terms.rateBps, terms.cumulativeCapBps]);
      }
      // demo approvers: client, inspector, arbiter; one organisation each; network-approved for MARKET_MILESTONE only
      expect(m.attestors.map((a) => [a.role, a.organisation])).to.deep.equal([
        ["CLIENT", "org:demo-market-client"], ["INDEPENDENT", "org:demo-market-inspector"], ["ARBITER", "org:demo-market-arbiter"],
      ]);
      for (const a of m.attestors) {
        expect(await f.registry.hasRole(f.deployment.trade.appId, a.address, a.roleId)).to.equal(true);
        expect(await f.registry.isFactTypeAttestor(m.factTypes.MARKET_MILESTONE, a.address)).to.equal(true);
        expect(await f.registry.isFactTypeAttestor(common.FACT_TYPES.BILL_OF_LADING, a.address)).to.equal(false);
      }
      // a market order can be created and funded on this deployment as it stands
      const op = f.signers[0];
      const client = m.attestors[0].orgId;
      const inspector = m.attestors[1].orgId;
      const arbiter = m.attestors[2].orgId;
      const lots = [
        { milestoneId: id("lot-a"), amount: 3_000_000_000n, schemaId: m.schemas.ADVANCE, independentOrg: ethers.ZeroHash },
        { milestoneId: id("lot-b"), amount: 7_000_000_000n, schemaId: m.schemas.MILESTONE, independentOrg: inspector },
      ];
      await f.edsd.admitParticipant(f.signers[11].address);
      await f.settlement.connect(op).createMarketOrder(id("MKT-deploy"), f.signers[11].address, ethers.ZeroHash, 10_000_000_000n, client, arbiter, ethers.ZeroHash, lots);
      await expect(f.settlement.connect(op).fundMarketOrder(id("MKT-deploy"), id("pay"), 0, 100)).to.emit(f.settlement, "TransferFeeTermsFixed");
    });

    it("verifyWiring fails when the file and the chain disagree, or the file has no market section", async function () {
      const f = await loadFixture(plainFixture);
      const edit = async (mutate, pattern) => {
        const d = structuredClone(f.deployment);
        mutate(d);
        return failing(d, pattern);
      };
      await edit((d) => { delete d.market; }, /the deployment has a market section/);
      await edit((d) => { delete d.market; }, /the deployment records the market fee terms/);
      await edit((d) => { d.market.module = f.signers[15].address; }, /TradeSettlement\.marketModule == market\.module/);
      await edit((d) => { d.market.fees.transfer.rateBps = 50; }, /FeeRouter: transfer fee \(TRANSFER_FEE\) terms are 50 bps/);
      await edit((d) => { d.market.maxAdvanceBps = 2000; }, /TradeSettlement\.maxAdvanceBps == 2000/);
      await edit((d) => { d.market.arbitrationSchemaId = ethers.ZeroHash; }, /TradeSettlement\.arbitrationSchemaId == market\.arbitrationSchemaId/);
      await edit((d) => { d.market.schemas.DISPUTE = ethers.id("OTHER"); }, /the deployment lists the three market schemas/);
      await edit((d) => { d.market.factPurposes.pop(); }, /every market schema's \(fact type, purpose\) is among the listed fact purposes/);
      await edit((d) => { d.market.attestors[2].orgId = ethers.id("org:other"); }, /market attestor .* organisation/);
    });

    it("verifyWiring fails when the chain drifts: advance limit, arbitration schema, a market schema, the fee codes, an approval", async function () {
      const cases = [
        [async (f) => f.settlement.setMaxAdvanceBps(0), /TradeSettlement\.maxAdvanceBps == 3000/],
        [async (f) => f.settlement.setArbitrationSchema(ethers.ZeroHash), /TradeSettlement\.arbitrationSchemaId == market\.arbitrationSchemaId/],
        [async (f) => f.registry.deactivateSchema(common.APP_ID, common.MARKET_SCHEMA_IDS.ADVANCE), /schema MARKET_ADVANCE_V1 active/],
        [async (f) => f.feeRouter.setGlobalFee(await f.settlement.FEE_MARKET_RELEASE(), 50, 150), /FeeRouter: market release fee \(MARKET_RELEASE_FEE\) terms are 0 bps/],
        [async (f) => f.registry.setFactTypeApplication(common.MARKET_FACT_TYPES.MARKET_MILESTONE, common.APP_ID, false), /isFactTypeAllowed\(MARKET_MILESTONE, trade app\)/],
        [async (f) => f.registry.setFactTypeAttestor(common.MARKET_FACT_TYPES.MARKET_MILESTONE, f.deployment.market.attestors[2].address, false), /market attestor .* is network-approved for MARKET_MILESTONE/],
      ];
      for (const [mutate, pattern] of cases) {
        const f = await loadFixture(plainFixture);
        await mutate(f);
        await failing(f.deployment, pattern);
      }
    });
  });

  describe("USDvf closed loop (D-30)", function () {
    const failing = async (deployment, pattern) => {
      await expect(lib.verifyWiring(hre, deployment, { log: quiet })).to.be.rejectedWith(pattern);
      const checks = await lib.verifyWiring(hre, deployment, { log: quiet, noThrow: true });
      return checks.filter((c) => !c.ok).map((c) => c.label);
    };

    it("default: deployed closed; the treasury and BurnReserve, and nobody else, are participants; verified", async function () {
      const f = await loadFixture(plainFixture);
      const d = f.deployment;
      const [deployer, , , , , treasury, guardian] = f.signers;
      expect(await f.edsd.transfersOpen()).to.equal(false);
      expect(await f.edsd.isParticipant(treasury.address)).to.equal(true);
      expect(await f.edsd.isParticipant(d.contracts.BurnReserve)).to.equal(true);
      for (const other of [d.contracts.TradeSettlement, deployer.address, guardian.address, d.accounts.operator, d.accounts.redeemer, d.contracts.EDSD]) {
        expect(await f.edsd.isParticipant(other), other).to.equal(false);
      }
      // exactly two ParticipantSet events, both admissions, in the recorded order; no TransfersOpened
      const set = await f.edsd.queryFilter(f.edsd.filters.ParticipantSet());
      expect(set.map((e) => [e.args.account, e.args.admitted])).to.deep.equal([[treasury.address, true], [d.contracts.BurnReserve, true]]);
      expect(await f.edsd.queryFilter(f.edsd.filters.TransfersOpened())).to.deep.equal([]);
      // verifyWiring read all of it back
      const labels = f.checks.map((c) => c.label);
      expect(labels).to.include.members([
        "the deployment records the USDvf closed loop (closedLoop: transfersOpen, participants)",
        "USDvf: EDSD contract transfersOpen() == false (as recorded)",
        `USDvf: recorded participant ${treasury.address} is a participant`,
        `USDvf: recorded participant ${d.contracts.BurnReserve} is a participant`,
        `USDvf closed: TradeSettlement's treasury ${treasury.address} is a participant (or every settlement reverts)`,
        `USDvf closed: TradeSettlement's burn reserve ${d.contracts.BurnReserve} is a participant (or every settlement reverts)`,
        "USDvf: the L2StandardBridge 0x4200000000000000000000000000000000000010 is not a participant",
      ]);
      expect(f.checks.filter((c) => !c.ok)).to.deep.equal([]);
    });

    it("admits the receiving addresses right after TradeSettlement exists, before any hand-over, and logs how to open later", async function () {
      const lines = [];
      const { deployment: d } = await lib.deployAll(hre, { log: (l) => lines.push(l) });
      const admitAt = lines.findIndex((l) => l.includes("EDSD.admitParticipants([treasury"));
      expect(admitAt).to.be.greaterThan(lines.findIndex((l) => l.includes("→ TradeSettlement:")));
      expect(admitAt).to.be.lessThan(lines.findIndex((l) => l.includes("→ EnergyLedger:")));
      expect(lines.join("\n")).to.match(/To open later: the admin of the EDSD contract calls openTransfers\(\) \(one-way\), then script\/bridge\/deploy-l1-edsd\.js deploys L1EDSD/);
      expect(lines.some((l) => l.includes("EDSD.openTransfers()"))).to.equal(false);
      expect(d.closedLoop.transfersOpen).to.equal(false);
    });

    it("EDSD_TRANSFERS=open: openTransfers() by the deployer before the hand-over; participants admitted and recorded all the same", async function () {
      const s = await ethers.getSigners();
      const lines = [];
      const { deployment: d, checks } = await lib.deployAll(hre, {
        log: (l) => lines.push(l), edsdTransfers: "open", admin: s[14].address, adminDelay: 3600, operator: s[15].address, redeemer: s[16].address,
      });
      const edsd = await ethers.getContractAt("EDSD", d.contracts.EDSD);
      expect(checks.filter((c) => !c.ok)).to.deep.equal([]);
      expect(await edsd.transfersOpen()).to.equal(true);
      expect(d.closedLoop).to.deep.equal({ transfersOpen: true, participants: [d.accounts.treasury, d.contracts.BurnReserve] });
      const opened = await edsd.queryFilter(edsd.filters.TransfersOpened());
      expect(opened.map((e) => e.args.by)).to.deep.equal([s[0].address]);
      // before the hand-over was started
      const begun = await edsd.queryFilter(edsd.filters.DefaultAdminTransferScheduled());
      expect(opened[0].blockNumber).to.be.lessThan(begun[0].blockNumber);
      expect(lines.findIndex((l) => l.includes("EDSD.openTransfers()"))).to.be.lessThan(lines.findIndex((l) => l.includes("EDSD.beginDefaultAdminTransfer")));
      expect(checks.map((c) => c.label)).to.include("USDvf: EDSD contract transfersOpen() == true (as recorded)");
      // an outsider can receive USDvf now (the admin's open is one-way)
      await expect(edsd.openTransfers()).to.be.revertedWithCustomError(edsd, "TransfersAlreadyOpen");
    });

    it("refuses any other value before sending anything", async function () {
      const block = await ethers.provider.getBlockNumber();
      for (const bad of ["half", "OPEN", true, ""]) {
        await expect(lib.deployAll(hre, { log: quiet, edsdTransfers: bad }), String(bad)).to.be.rejectedWith(/edsdTransfers must be "closed" or "open"/);
      }
      expect(await ethers.provider.getBlockNumber()).to.equal(block);
    });

    it("verifyWiring fails when transfersOpen differs from the file, a participant (treasury, BurnReserve) is removed, or the file predates D-30", async function () {
      let f = await loadFixture(plainFixture);
      const d = f.deployment;
      const treasury = d.accounts.treasury;
      // the file says open, the chain says closed
      let edited = structuredClone(d);
      edited.closedLoop.transfersOpen = true;
      expect(await failing(edited, /transfersOpen\(\) == true \(as recorded\)/)).to.deep.equal(["USDvf: EDSD contract transfersOpen() == true (as recorded)"]);
      // a recorded participant the chain does not have
      edited = structuredClone(d);
      edited.closedLoop.participants.push(f.signers[15].address);
      expect(await failing(edited, /recorded participant/)).to.deep.equal([`USDvf: recorded participant ${f.signers[15].address} is a participant`]);
      // no closedLoop at all: written before D-30
      edited = structuredClone(d);
      delete edited.closedLoop;
      expect(await failing(edited, /the deployment records the USDvf closed loop/))
        .to.deep.equal(["the deployment records the USDvf closed loop (closedLoop: transfersOpen, participants)"]);
      // a closed file that names an L1EDSD
      edited = structuredClone(d);
      edited.bridge = { l2StandardBridge: "0x4200000000000000000000000000000000000010", L1EDSD: f.signers[15].address, edsd: {} };
      expect((await lib.verifyWiring(hre, edited, { log: quiet, noThrow: true })).filter((c) => !c.ok).map((c) => c.label))
        .to.include("USDvf closed: no L1EDSD in the bridge section (L1EDSD exists only once USDvf is open)");
      // the chain drifts: the treasury removed (every settlement would revert)
      await f.edsd.removeParticipant(treasury);
      expect(await failing(d, /TradeSettlement's treasury/)).to.deep.equal([
        `USDvf: recorded participant ${treasury} is a participant`,
        `USDvf closed: TradeSettlement's treasury ${treasury} is a participant (or every settlement reverts)`,
      ]);
      // BurnReserve removed
      f = await loadFixture(plainFixture);
      await f.edsd.removeParticipant(d.contracts.BurnReserve);
      expect(await failing(d, /TradeSettlement's burn reserve/)).to.deep.equal([
        `USDvf: recorded participant ${d.contracts.BurnReserve} is a participant`,
        `USDvf closed: TradeSettlement's burn reserve ${d.contracts.BurnReserve} is a participant (or every settlement reverts)`,
      ]);
      // the admin opened it after the file was written: the file must be rewritten
      f = await loadFixture(plainFixture);
      await f.edsd.openTransfers();
      expect(await failing(d, /transfersOpen\(\) == false \(as recorded\)/)).to.deep.equal(["USDvf: EDSD contract transfersOpen() == false (as recorded)"]);
      const reopened = structuredClone(d);
      reopened.closedLoop.transfersOpen = true;
      expect((await lib.verifyWiring(hre, reopened, { log: quiet })).every((c) => c.ok)).to.equal(true);
    });
  });

  describe("USDvf redemption fee (D-37)", function () {
    it("default: no fee, setRedemptionFee not called, recorded as 0 / zero and verified", async function () {
      const f = await loadFixture(plainFixture);
      expect(await f.edsd.redemptionFeeBps()).to.equal(0n);
      expect(await f.edsd.redemptionFeeRecipient()).to.equal(ethers.ZeroAddress);
      expect(await f.edsd.queryFilter(f.edsd.filters.RedemptionFeeSet())).to.deep.equal([]);
      expect(f.deployment.fees.redemption).to.deep.equal({ bps: 0, recipient: ethers.ZeroAddress });
      expect(f.checks.map((c) => c.label)).to.include.members([
        "the deployment records the USDvf redemption fee (fees.redemption: bps 0..100, recipient)",
        "USDvf: EDSD contract redemptionFeeBps == 0",
        `USDvf: EDSD contract redemptionFeeRecipient == ${ethers.ZeroAddress}`,
      ]);
    });

    it("a rate: set to the treasury by the deployer after the treasury is admitted and before the hand-over; recorded and verified", async function () {
      const s = await ethers.getSigners();
      const lines = [];
      const { deployment: d, checks } = await lib.deployAll(hre, {
        log: (l) => lines.push(l), redemptionFeeBps: 50, admin: s[14].address, adminDelay: 3600, operator: s[15].address, redeemer: s[16].address,
      });
      const edsd = await ethers.getContractAt("EDSD", d.contracts.EDSD);
      expect(checks.filter((c) => !c.ok)).to.deep.equal([]);
      expect(await edsd.redemptionFeeBps()).to.equal(50n);
      expect(await edsd.redemptionFeeRecipient()).to.equal(d.accounts.treasury);
      expect(d.fees.redemption).to.deep.equal({ bps: 50, recipient: d.accounts.treasury });
      const set = await edsd.queryFilter(edsd.filters.RedemptionFeeSet());
      expect(set.map((e) => [e.args.bps, e.args.recipient])).to.deep.equal([[50n, d.accounts.treasury]]);
      const at = lines.findIndex((l) => l.includes("EDSD.setRedemptionFee(50 bps, treasury"));
      expect(at).to.be.greaterThan(lines.findIndex((l) => l.includes("EDSD.admitParticipants([treasury")));
      expect(at).to.be.lessThan(lines.findIndex((l) => l.includes("EDSD.beginDefaultAdminTransfer")));
      expect(checks.map((c) => c.label)).to.include.members([
        "USDvf: EDSD contract redemptionFeeBps == 50",
        `USDvf: EDSD contract redemptionFeeRecipient == ${d.accounts.treasury}`,
        "USDvf: the redemption fee recipient is the treasury",
      ]);
    });

    it("refuses a rate outside 0..100 before sending anything", async function () {
      const block = await ethers.provider.getBlockNumber();
      for (const bad of [101, -1, 1.5, "abc", "", 1000]) {
        await expect(lib.deployAll(hre, { log: quiet, redemptionFeeBps: bad }), String(bad))
          .to.be.rejectedWith(/redemptionFeeBps must be a whole number of basis points from 0 to 100/);
      }
      expect(await ethers.provider.getBlockNumber()).to.equal(block);
      expect(lib.MAX_REDEMPTION_FEE_BPS).to.equal(100);
    });

    it("verifyWiring fails when the file and the chain disagree on the fee, or the file predates D-37", async function () {
      const f = await loadFixture(plainFixture);
      const d = f.deployment;
      const failed = async (deployment) =>
        (await lib.verifyWiring(hre, deployment, { log: quiet, noThrow: true })).filter((c) => !c.ok).map((c) => c.label);
      let edited = structuredClone(d);
      edited.fees.redemption = { bps: 50, recipient: d.accounts.treasury };
      expect(await failed(edited)).to.deep.equal([
        "USDvf: EDSD contract redemptionFeeBps == 50",
        `USDvf: EDSD contract redemptionFeeRecipient == ${d.accounts.treasury}`,
      ]);
      await expect(lib.verifyWiring(hre, edited, { log: quiet })).to.be.rejectedWith(/redemptionFeeBps == 50/);
      edited = structuredClone(d);
      delete edited.fees.redemption;
      expect(await failed(edited)).to.deep.equal(["the deployment records the USDvf redemption fee (fees.redemption: bps 0..100, recipient)"]);
      for (const bad of [{ bps: 101, recipient: d.accounts.treasury }, { bps: 50, recipient: ethers.ZeroAddress }, { bps: "50", recipient: d.accounts.treasury }]) {
        edited = structuredClone(d);
        edited.fees.redemption = bad;
        expect(await failed(edited), JSON.stringify(bad)).to.deep.equal(["the deployment records the USDvf redemption fee (fees.redemption: bps 0..100, recipient)"]);
      }
      // the chain drifts: the admin sets a fee after the file was written
      await f.edsd.setRedemptionFee(25, d.accounts.treasury);
      expect(await failed(d)).to.deep.equal([
        "USDvf: EDSD contract redemptionFeeBps == 0",
        `USDvf: EDSD contract redemptionFeeRecipient == ${ethers.ZeroAddress}`,
      ]);
      // a fee to another account than the treasury is reported even when the file agrees with the chain
      await f.edsd.admitParticipant(f.signers[15].address);
      await f.edsd.setRedemptionFee(25, f.signers[15].address);
      edited = structuredClone(d);
      edited.fees.redemption = { bps: 25, recipient: f.signers[15].address };
      expect(await failed(edited)).to.deep.equal(["USDvf: the redemption fee recipient is the treasury"]);
    });
  });

  describe("options", function () {
    it("admin delay is applied to all five AccessControlDefaultAdminRules contracts", async function () {
      const { deployment } = await lib.deployAll(hre, { log: quiet, adminDelay: 172800 });
      const f = await instances(deployment);
      expect(deployment.config.adminDelay).to.equal(172800);
      for (const contract of [f.edsd, f.feeRouter, f.settlement, f.reserve, f.energyApp]) {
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

    it("period cap, period length, price bound and the energy lists are used; inconsistent bounds are refused before anything is sent", async function () {
      const { deployment } = await lib.deployAll(hre, {
        log: quiet, maxBuybackAmount: ethers.parseUnits("1000", 6), periodCap: ethers.parseUnits("4000", 6), periodLength: 14 * 24 * 3600,
        minEdmPerEdsd: ethers.parseUnits("3.5", 18), energyRegistries: ["I-REC", "NREL"], energyProgrammes: ["GO"],
      });
      const f = await instances(deployment);
      expect(await f.reserve.periodCap()).to.equal(ethers.parseUnits("4000", 6));
      expect(await f.reserve.periodLength()).to.equal(14n * 24n * 3600n);
      expect(await f.reserve.minEdmPerEdsd()).to.equal(ethers.parseUnits("3.5", 18));
      expect(deployment.burn).to.include({ periodCap: "4000000000", periodLength: 1209600, minEdmPerEdsd: "3500000000000000000" });
      expect(deployment.energy.registries).to.deep.equal({ "I-REC": ethers.id("registry.I-REC"), NREL: ethers.id("registry.NREL") });
      expect(deployment.energy.programmes).to.deep.equal({ GO: ethers.id("GO") });
      expect(await f.energyApp.registryAllowed(ethers.id("registry.NREL"))).to.equal(true);
      expect(await f.energyApp.registryAllowed(ethers.id("registry.VERRA"))).to.equal(false);
      expect(await f.energyApp.energyProgrammeAllowed(ethers.id("GO"))).to.equal(true);
      expect(await f.energyApp.energyProgrammeAllowed(ethers.id("REC"))).to.equal(false);
      // a larger per-buyback bound without a period cap lifts the default cap to it
      const big = await lib.deployAll(hre, { log: quiet, maxBuybackAmount: ethers.parseUnits("80000", 6) });
      expect(big.deployment.burn.periodCap).to.equal("80000000000");

      const block = await ethers.provider.getBlockNumber();
      await expect(lib.deployAll(hre, { log: quiet, maxBuybackAmount: ethers.parseUnits("5000", 6), periodCap: ethers.parseUnits("4000", 6) }))
        .to.be.rejectedWith(/above the period cap/);
      await expect(lib.deployAll(hre, { log: quiet, buybackWindow: 7200, periodLength: 3600 })).to.be.rejectedWith(/longer than the period/);
      await expect(lib.deployAll(hre, { log: quiet, minEdmPerEdsd: 0n })).to.be.rejectedWith(/price bound .* must be positive/);
      expect(await ethers.provider.getBlockNumber()).to.equal(block);
    });

    it("a final admin: the deployer wires, then starts the handover of every admin power; the admin accepts", async function () {
      const s = await ethers.getSigners();
      const finalAdmin = s[14];
      const [operator, redeemer] = [s[15], s[16]];
      // A hand-over needs an operator and a redeemer of their own (round 2, L-5): see the
      // regression tests in test/review2/04-deploy-leftover-powers.test.js.
      await expect(lib.deployAll(hre, { log: quiet, admin: finalAdmin.address, adminDelay: 3600 }))
        .to.be.rejectedWith(/REFUSED \(2\)[\s\S]*OPERATOR_ADDRESS is required[\s\S]*REDEEMER_ADDRESS is required/);
      const { deployment, checks } = await lib.deployAll(hre, {
        log: quiet, admin: finalAdmin.address, adminDelay: 3600, operator: operator.address, redeemer: redeemer.address,
      });
      const f = await instances(deployment);
      expect(checks.filter((c) => !c.ok)).to.deep.equal([]);
      expect(deployment.accounts).to.include({
        admin: s[0].address, pendingAdmin: finalAdmin.address, applicationOwner: s[0].address, pendingApplicationOwner: finalAdmin.address,
        operator: operator.address, redeemer: redeemer.address,
      });
      expect(deployment.config.deployerRetires).to.equal(true);
      expect(deployment.roles.EDSD.REDEEMER_ROLE).to.deep.equal([redeemer.address]);
      // every hand-over the deployer started is listed as pending: 5 admins, the network admin, 2 applications
      expect(checks.pendingHandovers).to.have.lengthOf(8);
      const five = [f.edsd, f.feeRouter, f.settlement, f.reserve, f.energyApp];
      for (const contract of five) {
        expect(await contract.defaultAdmin()).to.equal(s[0].address); // until accepted
        const [pending, schedule] = await contract.pendingDefaultAdmin();
        expect(pending).to.equal(finalAdmin.address);
        expect(schedule).to.be.greaterThan(0n);
        // not before the delay
        await expect(contract.connect(finalAdmin).acceptDefaultAdminTransfer()).to.be.revertedWithCustomError(contract, "AccessControlEnforcedDefaultAdminDelay");
      }
      expect(await f.registry.networkAdmin()).to.equal(s[0].address);
      expect(await f.registry.pendingNetworkAdmin()).to.equal(finalAdmin.address);
      for (const appId of [common.APP_ID, common.ENERGY_APP_ID]) {
        expect(await f.registry.pendingApplicationOwner(appId)).to.equal(finalAdmin.address);
      }
      // after the delay the admin accepts everything; the deployer then holds no admin power
      await hre.network.provider.send("evm_increaseTime", [3601]);
      await hre.network.provider.send("evm_mine");
      for (const contract of five) {
        await contract.connect(finalAdmin).acceptDefaultAdminTransfer();
        expect(await contract.defaultAdmin()).to.equal(finalAdmin.address);
        expect(await contract.hasRole(await contract.DEFAULT_ADMIN_ROLE(), s[0].address)).to.equal(false);
      }
      await f.registry.connect(finalAdmin).acceptNetworkAdmin();
      expect(await f.registry.networkAdmin()).to.equal(finalAdmin.address);
      for (const appId of [common.APP_ID, common.ENERGY_APP_ID]) await f.registry.connect(finalAdmin).acceptApplication(appId);
      await expect(f.feeRouter.connect(s[0]).setGlobalFee(await f.feeRouter.FEE_MILESTONE(), 60, 150))
        .to.be.revertedWithCustomError(f.feeRouter, "AccessControlUnauthorizedAccount");
      // the file describes the state at deployment: once accepted it must be rewritten
      await expect(lib.verifyWiring(hre, deployment, { log: quiet })).to.be.rejectedWith(/EDSD\.defaultAdmin == admin/);
      const accepted = structuredClone(deployment);
      Object.assign(accepted.accounts, { admin: finalAdmin.address, pendingAdmin: null, applicationOwner: finalAdmin.address, pendingApplicationOwner: null });
      for (const grants of Object.values(accepted.roles)) grants.DEFAULT_ADMIN_ROLE = [finalAdmin.address];
      const after = await lib.verifyWiring(hre, accepted, { log: quiet });
      expect(after.filter((c) => !c.ok)).to.deep.equal([]);
      // a guardian that is the final admin is refused
      expect(after.pendingHandovers).to.deep.equal([]);
      await expect(lib.deployAll(hre, {
        log: quiet, admin: finalAdmin.address, guardian: finalAdmin.address, operator: operator.address, redeemer: redeemer.address,
      })).to.be.rejectedWith(/guardian must be a different account/);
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

  describe("safety rails of a public network", function () {
    const SAFE = {
      chainId: 7410, adminDelay: 172800n, admin: "0x00000000000000000000000000000000000000A1", adminHasCode: true, allowEoaAdmin: false,
      demoAttestors: false, edmGiven: true, minEdmPerEdsdGiven: true,
      deployer: "0x00000000000000000000000000000000000000D1", operator: "0x00000000000000000000000000000000000000B1",
      redeemer: "0x00000000000000000000000000000000000000C1", mirrorDeployed: true, allowExporterWithoutMirror: false,
    };
    /// `hre` whose provider reports another chain id; everything else is the in-process network.
    const hreOnChain = (chainId) => {
      const provider = new Proxy(ethers.provider, {
        get(target, prop) {
          if (prop === "getNetwork") return async () => ({ chainId: BigInt(chainId), name: "fake" });
          const value = target[prop];
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const fakeEthers = new Proxy(ethers, { get: (target, prop) => (prop === "provider" ? provider : target[prop]) });
      return new Proxy(hre, { get: (target, prop) => (prop === "ethers" ? fakeEthers : target[prop]) });
    };

    it("publicNetworkRefusals: nothing on local chains, one reason per broken rail elsewhere", function () {
      const unsafe = {
        ...SAFE, adminDelay: 0n, adminHasCode: false, demoAttestors: true, edmGiven: false, minEdmPerEdsdGiven: false,
        operator: null, redeemer: null, mirrorDeployed: false,
      };
      for (const chainId of [741, 31337]) expect(lib.publicNetworkRefusals({ ...unsafe, chainId })).to.deep.equal([]);
      for (const chainId of [7410, 7411, 1, 11155111]) {
        expect(lib.publicNetworkRefusals({ ...SAFE, chainId }), String(chainId)).to.deep.equal([]);
        const all = lib.publicNetworkRefusals({ ...unsafe, chainId });
        expect(all.length, String(chainId)).to.equal(8);
      }
      const one = (change) => lib.publicNetworkRefusals({ ...SAFE, ...change });
      expect(one({ adminDelay: 0n })).to.have.lengthOf(1);
      expect(one({ adminDelay: 0n })[0]).to.match(/ADMIN_DELAY is 0/);
      expect(one({ adminDelay: 0 })[0]).to.match(/ADMIN_DELAY is 0/);
      expect(one({ adminHasCode: false })[0]).to.match(/is an externally owned account .* ALLOW_EOA_ADMIN=1/);
      expect(one({ adminHasCode: false, allowEoaAdmin: true })).to.deep.equal([]);
      expect(one({ demoAttestors: true })[0]).to.match(/demo attestors are public development keys/);
      expect(one({ edmGiven: false })[0]).to.match(/EDM_ADDRESS is required .*, or L1_STANDARD_BRIDGE with L1_EDM_ADDRESS .*: a mock EDM token \(MockBridgedEDM\) is never deployed on a public network/);
      expect(one({ minEdmPerEdsdGiven: false })[0]).to.match(/BURN_MIN_EDM_PER_EDSD is required/);
      // the operating keys (round 2, L-5) and the exporter without a mirror (I-3)
      expect(one({ operator: null })).to.have.lengthOf(1);
      expect(one({ operator: null })[0]).to.match(/OPERATOR_ADDRESS is required on chain 7410/);
      expect(one({ redeemer: undefined })[0]).to.match(/REDEEMER_ADDRESS is required on chain 7410/);
      expect(one({ operator: SAFE.deployer })[0]).to.match(/OPERATOR_ADDRESS is the deployer/);
      expect(one({ redeemer: SAFE.deployer.toLowerCase() })[0]).to.match(/REDEEMER_ADDRESS is the deployer/);
      expect(one({ redeemer: SAFE.operator })).to.deep.equal([]); // one account may be both; neither may be the deployer
      expect(one({ admin: SAFE.deployer })[0]).to.match(/would stay the admin of every contract/);
      expect(one({ mirrorDeployed: false })[0]).to.match(/the L1 step is missing .* ALLOW_EXPORTER_WITHOUT_MIRROR=1/);
      expect(one({ mirrorDeployed: false, allowExporterWithoutMirror: true })).to.deep.equal([]);
      // operatingKeyRefusals: the same rule on a local chain, but only when the admin is handed over
      const local = { chainId: 31337, deployer: SAFE.deployer, operator: null, redeemer: null };
      expect(lib.operatingKeyRefusals({ ...local, admin: SAFE.deployer })).to.deep.equal([]);
      expect(lib.operatingKeyRefusals({ ...local, admin: SAFE.admin })).to.have.lengthOf(2);
      expect(lib.operatingKeyRefusals({ ...local, admin: SAFE.admin })[0]).to.match(/OPERATOR_ADDRESS is required when the admin is handed over/);
      expect(lib.operatingKeyRefusals({ ...local, admin: SAFE.admin, operator: SAFE.operator, redeemer: SAFE.redeemer })).to.deep.equal([]);
      expect(lib.operatingKeyRefusals({ ...local, chainId: 7410, admin: SAFE.deployer })).to.have.lengthOf(2);
      // ALLOW_EOA_ADMIN excuses only the EOA admin
      expect(one({ adminHasCode: false, allowEoaAdmin: true, adminDelay: 0n })).to.have.lengthOf(1);
    });

    it("deployAll on chains 7410 and 7411 refuses what the devnet does, naming every rail, and sends nothing", async function () {
      for (const chainId of [7410, 7411]) {
        const block = await ethers.provider.getBlockNumber();
        // no options at all: eight refusals (the demo attestors are off by default there)
        const bare = await lib.deployAll(hreOnChain(chainId), { log: quiet }).then(() => null, (e) => e);
        expect(bare.message).to.match(new RegExp(`deployment on chain ${chainId} REFUSED \\(8\\)`));
        expect(bare.message).to.not.match(/demo attestors/);
        const error = await lib.deployAll(hreOnChain(chainId), { log: quiet, demoAttestors: true }).then(() => null, (e) => e);
        expect(error, String(chainId)).to.be.instanceOf(Error);
        expect(error.message).to.match(new RegExp(`deployment on chain ${chainId} REFUSED \\(9\\)`));
        expect(error.message).to.match(/would stay the admin of every contract/);
        expect(error.message).to.match(/OPERATOR_ADDRESS is required/);
        expect(error.message).to.match(/REDEEMER_ADDRESS is required/);
        expect(error.message).to.match(/the L1 step is missing/);
        expect(error.message).to.match(/ADMIN_DELAY is 0/);
        expect(error.message).to.match(/is an externally owned account/);
        expect(error.message).to.match(/demo attestors/);
        expect(error.message).to.match(/EDM_ADDRESS is required/);
        expect(error.message).to.match(/BURN_MIN_EDM_PER_EDSD is required/);
        expect(await ethers.provider.getBlockNumber()).to.equal(block);
      }
    });

    it("each rail alone refuses: zero delay, EOA admin (deployer or ADMIN_ADDRESS), demo attestors, mock EDM, no price bound", async function () {
      const s = await ethers.getSigners();
      const edm = await (await ethers.getContractFactory("MockBurnableEDM")).deploy();
      const multisig = await (await ethers.getContractFactory("MockCrossDomainMessenger")).deploy(); // any contract: an address with code
      const safe = {
        log: quiet, admin: await multisig.getAddress(), adminDelay: 172800, edm: await edm.getAddress(),
        minEdmPerEdsd: ethers.parseUnits("2", 18), demoAttestors: false,
        operator: s[15].address, redeemer: s[16].address, allowExporterWithoutMirror: true,
      };
      const fake = hreOnChain(7410);
      const block = await ethers.provider.getBlockNumber();
      const refused = async (change, pattern, count = 1) => {
        const options = { ...safe, ...change };
        for (const key of Object.keys(options)) if (options[key] === undefined) delete options[key];
        const error = await lib.deployAll(fake, options).then(() => null, (e) => e);
        expect(error, String(pattern)).to.be.instanceOf(Error);
        expect(error.message).to.match(new RegExp(`REFUSED \\(${count}\\)`));
        expect(error.message).to.match(pattern);
      };
      await refused({ adminDelay: 0 }, /ADMIN_DELAY is 0/);
      await refused({ adminDelay: undefined }, /ADMIN_DELAY is 0/);
      await refused({ admin: s[14].address }, new RegExp(`the admin ${s[14].address} is an externally owned account`));
      // the deployer itself: an EOA, and it would stay admin
      await refused({ admin: undefined }, new RegExp(`would stay the admin[\\s\\S]*the admin ${s[0].address} is an externally owned account`), 2);
      await refused({ admin: undefined, allowEoaAdmin: true }, /the deployer .* would stay the admin of every contract/);
      await refused({ demoAttestors: true }, /demo attestors are public development keys: refusing to admit them on chain 7410/);
      await refused({ edm: undefined }, /EDM_ADDRESS is required/);
      await refused({ minEdmPerEdsd: undefined }, /BURN_MIN_EDM_PER_EDSD is required/);
      await refused({ adminDelay: 0, edm: undefined }, /ADMIN_DELAY is 0[\s\S]*EDM_ADDRESS is required/, 2);
      await refused({ operator: undefined }, /OPERATOR_ADDRESS is required on chain 7410/);
      await refused({ redeemer: undefined }, /REDEEMER_ADDRESS is required on chain 7410/);
      await refused({ operator: s[0].address }, /OPERATOR_ADDRESS is the deployer/);
      await refused({ redeemer: s[0].address }, /REDEEMER_ADDRESS is the deployer/);
      await refused({ allowExporterWithoutMirror: undefined }, /the L1 step is missing/);
      expect(await ethers.provider.getBlockNumber()).to.equal(block);
    });

    it("with every rail satisfied the deployment goes through on chain 7410: multisig handover started, no demo keys, no mock", async function () {
      const s = await ethers.getSigners();
      const edm = await (await ethers.getContractFactory("MockBurnableEDM")).deploy();
      const multisig = await (await ethers.getContractFactory("MockCrossDomainMessenger")).deploy();
      const fake = hreOnChain(7410);
      const { deployment, checks } = await lib.deployAll(fake, {
        log: quiet, admin: await multisig.getAddress(), adminDelay: 172800, edm: await edm.getAddress(), minEdmPerEdsd: ethers.parseUnits("2.5", 18),
        operator: s[15].address, redeemer: s[16].address, allowExporterWithoutMirror: true,
      });
      expect(checks.filter((c) => !c.ok)).to.deep.equal([]);
      expect(deployment.config).to.include({ deployerRetires: true, allowExporterWithoutMirror: true });
      expect(deployment.chainId).to.equal(7410);
      expect(deployment.config).to.include({ adminDelay: 172800, demoAttestors: false, allowEoaAdmin: false });
      expect(deployment.accounts.pendingAdmin).to.equal(await multisig.getAddress());
      expect(deployment.burn.edmIsMock).to.equal(false);
      expect(deployment.trade.attestors).to.deep.equal([]);
      const f = await instances(deployment);
      for (const contract of [f.edsd, f.feeRouter, f.settlement, f.reserve, f.energyApp]) {
        expect(await contract.defaultAdminDelay()).to.equal(172800n);
        expect((await contract.pendingDefaultAdmin())[0]).to.equal(await multisig.getAddress());
      }
      expect(await f.registry.isAttestorActive(common.APP_ID, s[1].address)).to.equal(false);
      expect(await f.reserve.minEdmPerEdsd()).to.equal(ethers.parseUnits("2.5", 18));

      // ALLOW_EOA_ADMIN=1: a single-key admin is accepted only when said so explicitly
      const eoa = await lib.deployAll(fake, {
        log: quiet, allowEoaAdmin: true, adminDelay: 172800, edm: await edm.getAddress(), minEdmPerEdsd: ethers.parseUnits("2.5", 18),
        operator: s[15].address, redeemer: s[16].address, allowExporterWithoutMirror: true,
      }).then(() => null, (e) => e);
      // … but never the deployer itself: its key must end the run with no power of its own
      // (round 2, L-5), so a deployer that would STAY admin is refused before anything is sent.
      expect(eoa).to.be.instanceOf(Error);
      expect(eoa.message).to.match(/REFUSED \(1\)[\s\S]*the deployer .* would stay the admin of every contract/);
      // With a final admin that is a single key, said so explicitly, it goes through.
      const eoaAdmin = await lib.deployAll(fake, {
        log: quiet, admin: s[14].address, allowEoaAdmin: true, adminDelay: 172800, edm: await edm.getAddress(),
        minEdmPerEdsd: ethers.parseUnits("2.5", 18), operator: s[15].address, redeemer: s[16].address, allowExporterWithoutMirror: true,
      });
      expect(eoaAdmin.deployment.config.allowEoaAdmin).to.equal(true);
      expect(eoaAdmin.deployment.accounts).to.include({ admin: s[0].address, pendingAdmin: s[14].address });
    });

    it("hardhat.config.js has the two public networks, configured from the environment only", function () {
      const { edma_testnet: testnet, edma_mainnet: mainnet, edma_devnet: devnet } = hre.config.networks;
      expect(testnet.chainId).to.equal(7410);
      expect(mainnet.chainId).to.equal(7411);
      expect(devnet.chainId).to.equal(741);
      // no key in the test environment: no account, and no key baked into the config
      if (!process.env.EDMA_TESTNET_DEPLOYER_KEY) expect(testnet.accounts).to.deep.equal([]);
      if (!process.env.EDMA_MAINNET_DEPLOYER_KEY) expect(mainnet.accounts).to.deep.equal([]);
      if (!process.env.EDMA_TESTNET_RPC_URL) expect(testnet.url).to.equal("");
      if (!process.env.EDMA_MAINNET_RPC_URL) expect(mainnet.url).to.equal("");
      expect(common.LOCAL_CHAIN_IDS).to.deep.equal([741, 31337]);
      expect([common.TESTNET_CHAIN_ID, common.MAINNET_CHAIN_ID]).to.deep.equal([7410, 7411]);
    });
  });

  describe("optionsFromEnv", function () {
    const A = "0x00000000000000000000000000000000000000a1";
    it("no variables: no options (all defaults)", function () {
      expect(lib.optionsFromEnv(hre, {})).to.deep.equal({});
    });

    it("parses addresses, the admin delay and the BurnReserve bounds", function () {
      const o = lib.optionsFromEnv(hre, {
        TREASURY_ADDRESS: A, GUARDIAN_ADDRESS: A, OPERATOR_ADDRESS: A, REDEEMER_ADDRESS: A, APP_OWNER_ADDRESS: A, EDM_ADDRESS: A, EDMA_L2_MESSENGER: A,
        ADMIN_DELAY: "86400", BURN_MAX_BUYBACK_EDSD: "2500.5", BURN_BUYBACK_WINDOW_SECONDS: "7200", EDMA_DEMO_ATTESTORS: "false",
      });
      const a = ethers.getAddress(A);
      expect(o).to.deep.equal({
        treasury: a, guardian: a, operator: a, redeemer: a, appOwner: a, edm: a, l2Messenger: a,
        adminDelay: 86400n, maxBuybackAmount: 2_500_500_000n, buybackWindow: 7200n, demoAttestors: false,
      });
    });

    it("parses the admin, ALLOW_EOA_ADMIN, the period limit, the price bound and the energy lists", function () {
      const o = lib.optionsFromEnv(hre, {
        ADMIN_ADDRESS: A, ALLOW_EOA_ADMIN: "1", BURN_PERIOD_CAP_EDSD: "200000", BURN_PERIOD_SECONDS: "1209600",
        BURN_MIN_EDM_PER_EDSD: "2.5", ENERGY_REGISTRIES: "I-REC, VERRA", ENERGY_PROGRAMMES: "REC",
      });
      expect(o).to.deep.equal({
        admin: ethers.getAddress(A), allowEoaAdmin: true, periodCap: 200_000_000_000n, periodLength: 1209600n,
        minEdmPerEdsd: 2_500_000_000_000_000_000n, energyRegistries: ["I-REC", "VERRA"], energyProgrammes: ["REC"],
      });
      // unset or empty: not an option at all (so the rail sees "not given")
      expect(lib.optionsFromEnv(hre, { ALLOW_EOA_ADMIN: "", ADMIN_DELAY: "" })).to.deep.equal({});
      expect(() => lib.optionsFromEnv(hre, { ALLOW_EOA_ADMIN: "true" })).to.throw(/ALLOW_EOA_ADMIN must be 1/);
      expect(() => lib.optionsFromEnv(hre, { ALLOW_EOA_ADMIN: "0" })).to.throw(/ALLOW_EOA_ADMIN must be 1/);
      expect(lib.optionsFromEnv(hre, { ALLOW_EXPORTER_WITHOUT_MIRROR: "1" })).to.deep.equal({ allowExporterWithoutMirror: true });
      expect(lib.optionsFromEnv(hre, { ALLOW_EXPORTER_WITHOUT_MIRROR: "" })).to.deep.equal({});
      expect(() => lib.optionsFromEnv(hre, { ALLOW_EXPORTER_WITHOUT_MIRROR: "yes" })).to.throw(/ALLOW_EXPORTER_WITHOUT_MIRROR must be 1/);
      expect(() => lib.optionsFromEnv(hre, { REDEEMER_ADDRESS: "0x12" })).to.throw(/REDEEMER_ADDRESS is not a valid address/);
      expect(() => lib.optionsFromEnv(hre, { ADMIN_ADDRESS: "0x12" })).to.throw(/ADMIN_ADDRESS is not a valid address/);
      expect(() => lib.optionsFromEnv(hre, { BURN_PERIOD_CAP_EDSD: "lots" })).to.throw(/BURN_PERIOD_CAP_EDSD/);
      expect(() => lib.optionsFromEnv(hre, { BURN_PERIOD_SECONDS: "30d" })).to.throw(/BURN_PERIOD_SECONDS/);
      expect(() => lib.optionsFromEnv(hre, { BURN_MIN_EDM_PER_EDSD: "0" })).to.throw(/BURN_MIN_EDM_PER_EDSD must be a positive amount/);
      expect(() => lib.optionsFromEnv(hre, { BURN_MIN_EDM_PER_EDSD: "-1" })).to.throw(/BURN_MIN_EDM_PER_EDSD/);
      expect(() => lib.optionsFromEnv(hre, { ENERGY_REGISTRIES: "I-REC,i-rec" })).to.throw(/ENERGY_REGISTRIES must be a comma-separated list/);
      expect(() => lib.optionsFromEnv(hre, { ENERGY_PROGRAMMES: "REC,REC" })).to.throw(/ENERGY_PROGRAMMES must be a comma-separated list/);
    });

    it("EDSD_REDEMPTION_FEE_BPS: 0..100 whole basis points; unset or empty is no option (deployAll's default: 0); anything else is an error", function () {
      expect(lib.optionsFromEnv(hre, { EDSD_REDEMPTION_FEE_BPS: "50" })).to.deep.equal({ redemptionFeeBps: 50 });
      expect(lib.optionsFromEnv(hre, { EDSD_REDEMPTION_FEE_BPS: "0" })).to.deep.equal({ redemptionFeeBps: 0 });
      expect(lib.optionsFromEnv(hre, { EDSD_REDEMPTION_FEE_BPS: "100" })).to.deep.equal({ redemptionFeeBps: 100 });
      expect(lib.optionsFromEnv(hre, { EDSD_REDEMPTION_FEE_BPS: "" })).to.deep.equal({});
      for (const bad of ["101", "-1", "0.5", "50bps", " 50", "1%"]) {
        expect(() => lib.optionsFromEnv(hre, { EDSD_REDEMPTION_FEE_BPS: bad }), bad)
          .to.throw(/EDSD_REDEMPTION_FEE_BPS must be a whole number of basis points from 0 to 100 \(USDvf redemption fee, decision D-37\), got: /);
      }
    });

    it("EDSD_TRANSFERS: closed or open; unset or empty is no option (deployAll's default: closed); anything else is an error", function () {
      expect(lib.optionsFromEnv(hre, { EDSD_TRANSFERS: "closed" })).to.deep.equal({ edsdTransfers: "closed" });
      expect(lib.optionsFromEnv(hre, { EDSD_TRANSFERS: "open" })).to.deep.equal({ edsdTransfers: "open" });
      expect(lib.optionsFromEnv(hre, { EDSD_TRANSFERS: "" })).to.deep.equal({});
      for (const bad of ["OPEN", "Closed", "true", "1", "opened", " open"]) {
        expect(() => lib.optionsFromEnv(hre, { EDSD_TRANSFERS: bad }), bad).to.throw(/EDSD_TRANSFERS must be "closed" or "open" \(unset: closed; USDvf closed loop, decision D-30\), got: /);
      }
      expect(lib.EDSD_TRANSFERS_MODES).to.deep.equal(["closed", "open"]);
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
    expect(lib.publicNetworkRefusals).to.be.a("function");
    expect(lib.operatingKeyRefusals).to.be.a("function");
  });
});
