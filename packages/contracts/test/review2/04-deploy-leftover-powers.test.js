// Round 2 of the internal adversarial review — deployment, findings L-5 and I-3, as regression
// tests: the review's proofs of concept (review-poc/round2/04) replayed, asserting that the
// deployer's key keeps nothing after the hand-over.
//
// Needs the deployment library: run with script/ copied (--only "src test script"); without it
// the tests are reported as pending.
const fs = require("fs");
const path = require("path");
const { expect } = require("chai");
const hre = require("hardhat");
const { ethers } = hre;
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");

const libPath = path.resolve(__dirname, "../../script/lib/deploy.js");
const available = fs.existsSync(libPath);
const id = (s) => ethers.id(s);
const u = (n) => ethers.parseUnits(String(n), 6);
const quiet = () => {};

(available ? describe : describe.skip)("ROUND 2 regression — deployment: the deployer key keeps nothing after the hand-over", function () {
  this.timeout(300000);

  /// A production-shaped run: ADMIN_ADDRESS is the multisig, operator and redeemer are their
  /// own accounts (now required). Then the multisig accepts everything.
  async function deployAndHandOver() {
    const lib = require(libPath);
    const signers = await ethers.getSigners();
    const deployer = signers[0];
    const [multisig, operator, redeemer] = [signers[10], signers[15], signers[16]];
    const lines = [];
    const { deployment, checks } = await lib.deployAll(hre, {
      admin: multisig.address, adminDelay: 0, operator: operator.address, redeemer: redeemer.address, log: (l) => lines.push(l),
    });
    const c = deployment.contracts;
    const at = (name, key = name) => ethers.getContractAt(name, c[key]);
    const k = {
      registry: await at("PoVRegistry"), edsd: await at("EDSD"), feeRouter: await at("FeeRouter"),
      settlement: await at("TradeSettlement"), burnReserve: await at("BurnReserve"),
      energyApp: await at("EnergyApplication"), exporter: await at("PoVExporter"),
    };
    await time.increase(10);
    for (const name of ["edsd", "feeRouter", "settlement", "burnReserve", "energyApp"]) {
      await k[name].connect(multisig).acceptDefaultAdminTransfer();
    }
    await k.registry.connect(multisig).acceptNetworkAdmin();
    await k.registry.connect(multisig).acceptApplication(deployment.trade.appId);
    await k.registry.connect(multisig).acceptApplication(deployment.energy.appId);
    return { lib, deployment, checks, lines, deployer, multisig, operator, redeemer, signers, ...k };
  }

  it("L-5: a hand-over without OPERATOR_ADDRESS and REDEEMER_ADDRESS, or with either equal to the deployer, is refused before anything is sent — on a local chain and by the public-network rails", async function () {
    const lib = require(libPath);
    const s = await ethers.getSigners();
    const block = await ethers.provider.getBlockNumber();
    const base = { admin: s[10].address, adminDelay: 0, log: quiet };
    // the run of the review: ADMIN_ADDRESS set, OPERATOR_ADDRESS unset
    await expect(lib.deployAll(hre, base)).to.be.rejectedWith(/REFUSED \(2\)[\s\S]*OPERATOR_ADDRESS is required[\s\S]*REDEEMER_ADDRESS is required/);
    await expect(lib.deployAll(hre, { ...base, operator: s[15].address })).to.be.rejectedWith(/REFUSED \(1\)[\s\S]*REDEEMER_ADDRESS is required/);
    await expect(lib.deployAll(hre, { ...base, operator: s[0].address, redeemer: s[16].address }))
      .to.be.rejectedWith(/REFUSED \(1\)[\s\S]*OPERATOR_ADDRESS is the deployer/);
    await expect(lib.deployAll(hre, { ...base, operator: s[15].address, redeemer: s[0].address }))
      .to.be.rejectedWith(/REFUSED \(1\)[\s\S]*REDEEMER_ADDRESS is the deployer/);
    expect(await ethers.provider.getBlockNumber()).to.equal(block);

    // The safety rails of a public network now look at the operating keys (the facts of the review's run).
    const facts = {
      chainId: 7411, adminDelay: 172800, admin: s[10].address, adminHasCode: true, allowEoaAdmin: false,
      demoAttestors: false, edmGiven: true, minEdmPerEdsdGiven: true, mirrorDeployed: true, deployer: s[0].address,
    };
    const refusals = lib.publicNetworkRefusals(facts);
    expect(refusals).to.have.lengthOf(2);
    expect(refusals[0]).to.match(/OPERATOR_ADDRESS is required on chain 7411/);
    expect(refusals[1]).to.match(/REDEEMER_ADDRESS is required on chain 7411/);
    expect(lib.publicNetworkRefusals({ ...facts, operator: s[0].address, redeemer: s[0].address })).to.have.lengthOf(2);
    expect(lib.publicNetworkRefusals({ ...facts, operator: s[15].address, redeemer: s[16].address })).to.deep.equal([]);
  });

  it("L-5: after the multisig has accepted everything the deployer's key holds no role on any contract, is neither network admin nor application owner, and can do nothing — and verifyWiring asserts exactly that", async function () {
    const f = await loadFixture(deployAndHandOver);
    const { lib, deployment, checks, deployer, multisig, operator, redeemer, signers, settlement, burnReserve, energyApp, edsd, feeRouter, registry } = f;

    // At deployment: every check passed, the pending hand-overs were listed, nothing had to be renounced.
    expect(checks.filter((c) => !c.ok)).to.deep.equal([]);
    expect(checks.pendingHandovers).to.have.lengthOf(8);
    expect(deployment.config.deployerRetires).to.equal(true);
    expect(deployment.accounts).to.include({ operator: operator.address, redeemer: redeemer.address });
    expect(f.lines.some((l) => l.includes("The deployer renounces every role it still holds"))).to.equal(true);
    expect(f.lines.some((l) => l.includes("nothing to renounce"))).to.equal(true);
    expect(checks.some((c) => c.label === "TradeSettlement: the deployer does not hold OPERATOR_ROLE" && c.ok)).to.equal(true);
    expect(checks.some((c) => c.label === "EDSD: the deployer does not hold REDEEMER_ROLE" && c.ok)).to.equal(true);

    // The deployer is admin of nothing and holds no operating role anywhere.
    expect(await registry.networkAdmin()).to.equal(multisig.address);
    expect(await registry.guardian()).to.not.equal(deployer.address);
    for (const appId of [deployment.trade.appId, deployment.energy.appId]) {
      expect(await registry.applicationOwner(appId)).to.equal(multisig.address);
    }
    const roleNames = {
      edsd: ["DEFAULT_ADMIN_ROLE", "CONTROLLER_ROLE", "REDEEMER_ROLE", "PAUSER_ROLE"], feeRouter: ["DEFAULT_ADMIN_ROLE"],
      settlement: ["DEFAULT_ADMIN_ROLE", "OPERATOR_ROLE", "PAUSER_ROLE"], burnReserve: ["DEFAULT_ADMIN_ROLE", "OPERATOR_ROLE", "PAUSER_ROLE"],
      energyApp: ["DEFAULT_ADMIN_ROLE", "OPERATOR_ROLE", "PAUSER_ROLE"],
    };
    for (const [name, names] of Object.entries(roleNames)) {
      for (const roleName of names) {
        expect(await f[name].hasRole(await f[name][roleName](), deployer.address), `${name}.${roleName}`).to.equal(false);
      }
    }
    expect(await settlement.hasRole(await settlement.OPERATOR_ROLE(), operator.address)).to.equal(true);
    expect(await edsd.hasRole(await edsd.REDEEMER_ROLE(), redeemer.address)).to.equal(true);
    expect(await edsd.hasRole(await edsd.REDEEMER_ROLE(), operator.address)).to.equal(false);

    // What the review's deployer key did on its own, long after the hand-over: all refused now.
    const supplier = signers[11];
    const order = [id("r2.order"), supplier.address, id("corridor"), u(1_000_000), [
      { milestoneId: id("m1"), weightBps: 10000, schemaId: deployment.trade.schemas.ON_BOARD },
    ]];
    await expect(settlement.connect(deployer).createOrder(...order))
      .to.be.revertedWithCustomError(settlement, "AccessControlUnauthorizedAccount");
    await settlement.connect(operator).createOrder(...order);
    await expect(settlement.connect(deployer).fundOrder(order[0], id("no wire ever arrived")))
      .to.be.revertedWithCustomError(settlement, "AccessControlUnauthorizedAccount");
    // USDvf is closed (D-30): the supplier is admitted first, by the admin Safe — never by the deployer.
    await expect(edsd.connect(deployer).admitParticipant(supplier.address))
      .to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount");
    await expect(edsd.connect(deployer).openTransfers())
      .to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount");
    await edsd.connect(multisig).admitParticipant(supplier.address);
    await settlement.connect(operator).fundOrder(order[0], id("wire"));
    await expect(settlement.connect(deployer).cancelOrder(order[0], id("r2.cancel")))
      .to.be.revertedWithCustomError(settlement, "AccessControlUnauthorizedAccount");
    await expect(energyApp.connect(deployer).registerDevice(id("r2.device"), signers[12].address, id("r2.file"), 10n ** 12n, 1, ethers.ZeroHash))
      .to.be.revertedWithCustomError(energyApp, "AccessControlUnauthorizedAccount");
    await expect(burnReserve.connect(deployer).openBuyback(u(1000), deployer.address, id("ref")))
      .to.be.revertedWithCustomError(burnReserve, "AccessControlUnauthorizedAccount");
    await expect(edsd.connect(deployer).settleRedemption(1))
      .to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount");
    await expect(feeRouter.connect(deployer).setGlobalFee(await feeRouter.FEE_MILESTONE(), 60, 150))
      .to.be.revertedWithCustomError(feeRouter, "AccessControlUnauthorizedAccount");
    await expect(registry.connect(deployer).setGuardian(deployer.address)).to.be.revertedWithCustomError(registry, "NotNetworkAdmin");
    expect(await edsd.lockedOf(supplier.address)).to.equal(u(1_000_000));

    // verifyWiring on the file rewritten for the accepted state: all green, nothing pending …
    const accepted = structuredClone(deployment);
    Object.assign(accepted.accounts, { admin: multisig.address, pendingAdmin: null, applicationOwner: multisig.address, pendingApplicationOwner: null });
    for (const grants of Object.values(accepted.roles)) grants.DEFAULT_ADMIN_ROLE = [multisig.address];
    const after = await lib.verifyWiring(hre, accepted, { log: quiet });
    expect(after.filter((c) => !c.ok)).to.deep.equal([]);
    expect(after.pendingHandovers).to.deep.equal([]);
    // … and it objects as soon as the deployer's key is given any role again.
    await settlement.connect(multisig).grantRole(await settlement.OPERATOR_ROLE(), deployer.address);
    await expect(lib.verifyWiring(hre, accepted, { log: quiet }))
      .to.be.rejectedWith(/TradeSettlement: the deployer does not hold OPERATOR_ROLE/);
    await settlement.connect(multisig).revokeRole(await settlement.OPERATOR_ROLE(), deployer.address);
    await edsd.connect(multisig).grantRole(await edsd.REDEEMER_ROLE(), deployer.address);
    await expect(lib.verifyWiring(hre, accepted, { log: quiet })).to.be.rejectedWith(/EDSD: the deployer does not hold REDEEMER_ROLE/);
  });

  it("I-3: the exporter's one-shot setMirror follows the network admin — after the hand-over the deployer cannot use it, the multisig can, once; a public network refuses an exporter without the L1 step unless ALLOW_EXPORTER_WITHOUT_MIRROR=1", async function () {
    const f = await loadFixture(deployAndHandOver);
    const { lib, deployer, multisig, signers, exporter } = f;
    expect(await exporter.mirror()).to.equal(ethers.ZeroAddress);

    const wrong = signers[14].address;
    await expect(exporter.connect(deployer).setMirror(wrong))
      .to.be.revertedWithCustomError(exporter, "NotNetworkAdmin").withArgs(deployer.address);
    expect(await exporter.mirror()).to.equal(ethers.ZeroAddress);
    await expect(exporter.connect(multisig).setMirror(signers[13].address)).to.emit(exporter, "MirrorSet").withArgs(signers[13].address);
    await expect(exporter.connect(multisig).setMirror(wrong)).to.be.revertedWithCustomError(exporter, "MirrorAlreadySet");
    expect(await exporter.mirror()).to.equal(signers[13].address);

    const facts = {
      chainId: 7410, adminDelay: 172800, admin: signers[10].address, adminHasCode: true, allowEoaAdmin: false,
      demoAttestors: false, edmGiven: true, minEdmPerEdsdGiven: true, deployer: deployer.address,
      operator: signers[15].address, redeemer: signers[16].address,
    };
    expect(lib.publicNetworkRefusals({ ...facts, mirrorDeployed: false })).to.have.lengthOf(1);
    expect(lib.publicNetworkRefusals({ ...facts, mirrorDeployed: false })[0]).to.match(/the L1 step is missing/);
    expect(lib.publicNetworkRefusals({ ...facts, mirrorDeployed: false, allowExporterWithoutMirror: true })).to.deep.equal([]);
    expect(lib.publicNetworkRefusals({ ...facts, mirrorDeployed: true })).to.deep.equal([]);
  });
});
