// The bridge leg of the deployment (script/lib/bridge.js inside script/lib/deploy.js) and the
// demo's bridge steps (script/lib/demo.js), run in-process. Hardhat is one chain: two mock
// messengers and two mock StandardBridges (src/bridge/test, src/export/test) play the L1 and L2
// sides, and the "L1" signer is another account of the same chain.
const { expect } = require("chai");
const hre = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const { available, load, describeWithScripts, quiet } = require("./_lib");

const { ethers } = hre;
const lib = available ? load("lib/deploy.js") : {};
const bridgeLib = available ? load("lib/bridge.js") : {};
const demoLib = available ? load("lib/demo.js") : {};
const B = available ? load("bridge/lib.js") : {};
const demoWrapper = available ? load("demo.js") : {};
const common = available ? load("lib/common.js") : {};

const usd = (n) => ethers.parseUnits(String(n), 6);
const edmUnits = (n) => ethers.parseUnits(String(n), 18);
const RELAY_GAS = 3_000_000;

/// Mock messengers and StandardBridges paired with each other.
async function bridgeEnv() {
  const s = await ethers.getSigners();
  const Messenger = await ethers.getContractFactory("MockCrossDomainMessenger");
  const l1Messenger = await Messenger.deploy();
  const l2Messenger = await Messenger.deploy();
  await l1Messenger.setOther(await l2Messenger.getAddress());
  await l2Messenger.setOther(await l1Messenger.getAddress());
  const Bridge = await ethers.getContractFactory("MockStandardBridge");
  const l1Bridge = await Bridge.deploy(await l1Messenger.getAddress());
  const l2Bridge = await Bridge.deploy(await l2Messenger.getAddress());
  await l1Bridge.setOtherBridge(await l2Bridge.getAddress());
  await l2Bridge.setOtherBridge(await l1Bridge.getAddress());
  return {
    s, l1Messenger, l2Messenger, l1Bridge, l2Bridge,
    addr: {
      l1Messenger: await l1Messenger.getAddress(), l2Messenger: await l2Messenger.getAddress(),
      l1Bridge: await l1Bridge.getAddress(), l2Bridge: await l2Bridge.getAddress(),
    },
  };
}

/// deployAll options of a run with the L1 leg and the bridge leg. USDvf is OPEN here (the bridge
/// leg as before D-30, L1EDSD deployed) unless `extra.edsdTransfers` says otherwise.
const bridgedOptions = (env, extra = {}) => ({
  log: quiet,
  edsdTransfers: "open",
  l2Messenger: env.addr.l2Messenger,
  l1: { signer: env.s[10], messenger: env.addr.l1Messenger },
  bridge: { l1Bridge: env.addr.l1Bridge, l2Bridge: env.addr.l2Bridge, ...(extra.bridge || {}) },
  ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== "bridge")),
});

async function bridgedFixture() {
  const env = await bridgeEnv();
  const { deployment, checks } = await lib.deployAll(hre, bridgedOptions(env));
  const b = deployment.bridge;
  const at = (name, a) => ethers.getContractAt(name, a);
  return {
    ...env, deployment, checks,
    l1Edsd: await at("L1EDSD", b.L1EDSD), l2Edm: await at("L2EDM", b.L2EDM), ledger: await at("L1EDMBurnLedger", b.L1EDMBurnLedger),
    l1Edm: await at("StandInL1EDM", b.L1EDM), edsd: await at("EDSD", deployment.contracts.EDSD),
    reserve: await at("BurnReserve", deployment.contracts.BurnReserve), mirror: await at("PoVMirror", deployment.export.mirror),
  };
}

/// The bridge leg with USDvf CLOSED (the default of D-30): the EDM leg only, no L1EDSD.
async function closedBridgedFixture() {
  const env = await bridgeEnv();
  const { deployment, checks } = await lib.deployAll(hre, bridgedOptions(env, { edsdTransfers: "closed" }));
  const b = deployment.bridge;
  const at = (name, a) => ethers.getContractAt(name, a);
  return {
    ...env, deployment, checks,
    l2Edm: await at("L2EDM", b.L2EDM), ledger: await at("L1EDMBurnLedger", b.L1EDMBurnLedger),
    l1Edm: await at("StandInL1EDM", b.L1EDM), edsd: await at("EDSD", deployment.contracts.EDSD),
    reserve: await at("BurnReserve", deployment.contracts.BurnReserve),
  };
}

/// The demo on the closed bridged deployment.
async function closedBridgedDemoFixture() {
  const f = await closedBridgedFixture();
  const lines = [];
  const relayer = f.s[11];
  const summary = await demoLib.runDemo(hre, f.deployment, {
    log: (l) => lines.push(l), l1Provider: ethers.provider, l1Signer: f.s[10],
    deliverToL2: async () => f.l2Messenger.connect(relayer).relayMessage((await f.l1Messenger.sentCount()) - 1n, { gasLimit: RELAY_GAS }),
  });
  return { ...f, summary, lines, relayer };
}

/// The demo on the bridged deployment; L1 → L2 messages are relayed through the mock messenger.
async function bridgedDemoFixture() {
  const f = await bridgedFixture();
  const lines = [];
  const relayer = f.s[11];
  const summary = await demoLib.runDemo(hre, f.deployment, {
    log: (l) => lines.push(l), l1Provider: ethers.provider, l1Signer: f.s[10],
    deliverToL2: async () => f.l2Messenger.connect(relayer).relayMessage((await f.l1Messenger.sentCount()) - 1n, { gasLimit: RELAY_GAS }),
  });
  return { ...f, summary, lines, relayer };
}

/// address → block of its creation, for every contract created up to `last`.
async function creationBlocks(last) {
  const out = {};
  for (let n = 0; n <= last; n++) {
    const blk = await ethers.provider.getBlock(n, true);
    for (const tx of blk.prefetchedTransactions) {
      if (tx.to !== null) continue;
      const r = await ethers.provider.getTransactionReceipt(tx.hash);
      out[r.contractAddress] = n;
    }
  }
  return out;
}

const rejects = async (promise, pattern) => {
  const error = await promise.then(() => null, (e) => e);
  expect(error, `expected a rejection matching ${pattern}`).to.be.instanceOf(Error);
  expect(String(error.message)).to.match(pattern);
  return error;
};

describeWithScripts("deploy: the bridge leg (script/lib/bridge.js in deployAll, verifyWiring)", function () {
  this.timeout(300_000);

  describe("one deployment with the bridges", function () {
    it("deploys L2EDM (bridged EDM) before BurnReserve, L1EDMBurnLedger and L1EDSD on L1, and verifies everything", async function () {
      const f = await loadFixture(bridgedFixture);
      const d = f.deployment;
      expect(f.checks.filter((c) => !c.ok)).to.deep.equal([]);
      expect(f.checks.length).to.be.greaterThan(200);
      expect(d.contracts.EDM).to.equal(d.bridge.L2EDM);
      expect(d.burn).to.include({ edm: d.bridge.L2EDM, edmKind: "L2EDM", edmIsMock: false });
      expect(await f.reserve.edm()).to.equal(d.bridge.L2EDM);
      // order: L2EDM exists before the reserve is built on it; L1EDSD comes after EDSD and the reserve
      const created = await creationBlocks(d.blockNumber);
      const l2EdmBlock = (await ethers.provider.getTransactionReceipt(d.bridge.edm.l2DeployTx)).blockNumber;
      expect(created[d.bridge.L2EDM]).to.equal(l2EdmBlock);
      expect(created[d.contracts.BurnReserve]).to.be.greaterThan(l2EdmBlock);
      expect(created[d.bridge.L1EDMBurnLedger]).to.be.lessThan(l2EdmBlock);
      expect(created[d.bridge.L1EDM]).to.be.lessThan(created[d.bridge.L1EDMBurnLedger]);
      expect(d.bridge.edsd.deployBlock).to.equal(created[d.bridge.L1EDSD]);
      expect(created[d.bridge.L1EDSD]).to.be.greaterThan(created[d.contracts.EDSD]);
      expect(created[d.bridge.L1EDSD]).to.be.greaterThan(created[d.contracts.BurnReserve]);
      expect(created[d.bridge.L1EDSD]).to.be.greaterThan(created[d.export.mirror]);
    });

    it("writes the bridge section the SDK and the explorer read: exact keys and values", async function () {
      const f = await loadFixture(bridgedFixture);
      const { deployment: d, s, addr } = f;
      const b = d.bridge;
      expect(Object.keys(d).at(-1)).to.equal("bridge");
      expect(Object.keys(b)).to.deep.equal([
        "l1ChainId", "l2ChainId", "l1StandardBridge", "l2StandardBridge", "l1Messenger", "l2Messenger",
        "L1EDSD", "L1EDM", "L2EDM", "L1EDMBurnLedger", "edsd", "edm", "gasLimits",
      ]);
      expect(b).to.include({
        l1ChainId: 741, l2ChainId: 741, l1StandardBridge: addr.l1Bridge, l2StandardBridge: addr.l2Bridge,
        l1Messenger: addr.l1Messenger, l2Messenger: addr.l2Messenger,
      });
      expect(Object.keys(b.edsd)).to.deep.equal([
        "l2Token", "l1Token", "name", "symbol", "decimals", "admin", "pendingAdmin", "adminDelay", "guardian", "guardianGranted", "pending",
        "deployer", "deployTx", "deployBlock", "guardianTx",
      ]);
      expect(b.edsd).to.include({
        l2Token: d.contracts.EDSD, l1Token: b.L1EDSD, name: "USD Verified (bridged)", symbol: "USDvf", decimals: 6,
        admin: s[10].address, pendingAdmin: null, adminDelay: 0, guardian: s[6].address, guardianGranted: true, deployer: s[10].address,
      });
      expect(b.edsd.pending).to.deep.equal([]);
      // devnet path, no L1_EDSD_NAME / L1_EDSD_SYMBOL given: the decided defaults (spec D-26), on
      // chain as in the file; the L2 token has the same symbol
      expect([B.DEFAULT_L1_EDSD_NAME, B.DEFAULT_L1_EDSD_SYMBOL]).to.deep.equal(["USD Verified (bridged)", "USDvf"]);
      const l1Token = await ethers.getContractAt("L1EDSD", b.L1EDSD);
      expect([await l1Token.name(), await l1Token.symbol(), await l1Token.decimals()]).to.deep.equal(["USD Verified (bridged)", "USDvf", 6n]);
      expect(d.tokens.EDSD).to.deep.equal({ name: "USD Verified", symbol: "USDvf", decimals: 6 });
      expect(await l1Token.symbol()).to.equal(d.tokens.EDSD.symbol);
      expect(Object.keys(b.edm)).to.deep.equal([
        "l1Token", "l1TokenIsStandIn", "l1TokenHasBurnSelector", "l2Token", "name", "symbol", "decimals", "ledger", "deployedHere",
        "l2Deployer", "l1Deployer", "l2DeployTx", "l2DeployBlock", "ledgerDeployTx", "ledgerSetL2TokenTx", "standInDeployTx",
      ]);
      expect(b.edm).to.include({
        l1Token: b.L1EDM, l1TokenIsStandIn: true, l1TokenHasBurnSelector: false, l2Token: b.L2EDM, name: "EDMA (stand-in, test only)",
        symbol: "EDM", decimals: 18, ledger: b.L1EDMBurnLedger, deployedHere: true, l2Deployer: s[0].address, l1Deployer: s[10].address,
      });
      expect(b.gasLimits).to.deep.equal({ bridgeMessage: 450_000, depositMessage: 200_000, burnReport: 400_000, minBurnReport: 400_000, maxBurnReport: Number(await f.l2Edm.MAX_REPORT_GAS_LIMIT()) });
      // the stand-in's whole supply is with the L1 deployer
      expect(await f.l1Edm.balanceOf(s[10].address)).to.equal(edmUnits(500_000_000));
      expect(JSON.parse(JSON.stringify(d))).to.deep.equal(d);
    });

    it("both sides are wired as the real bridge checks them: pairings, ERC-165, ledger authentication, L1EDSD roles", async function () {
      const f = await loadFixture(bridgedFixture);
      const { deployment: d, addr, s } = f;
      // L2EDM ↔ L1 EDM through the bridge pair
      expect(await f.l2Edm.bridge()).to.equal(addr.l2Bridge);
      expect(await f.l2Edm.remoteToken()).to.equal(d.bridge.L1EDM);
      expect(await f.l2Edm.l1Token()).to.equal(d.bridge.L1EDM);
      expect(await f.l2Edm.supportsInterface("0xec4fc8e3")).to.equal(true);
      expect(await f.l2Edm.supportsInterface("0x1d1d8b63")).to.equal(true);
      // L1EDSD ↔ EDSD
      expect(await f.l1Edsd.bridge()).to.equal(addr.l1Bridge);
      expect(await f.l1Edsd.remoteToken()).to.equal(d.contracts.EDSD);
      expect(await f.l1Edsd.supportsInterface("0xec4fc8e3")).to.equal(true);
      expect(await f.l1Edsd.supportsInterface("0x1d1d8b63")).to.equal(false);
      expect(await f.edsd.supportsInterface("0xec4fc8e3").catch(() => false)).to.equal(false);
      // ledger: only the L1 messenger relaying a message of L2EDM
      expect(await f.ledger.MESSENGER()).to.equal(addr.l1Messenger);
      expect(await f.ledger.l2Token()).to.equal(d.bridge.L2EDM);
      expect(await f.ledger.BRIDGE()).to.equal(addr.l1Bridge);
      expect(await f.ledger.EDM()).to.equal(d.bridge.L1EDM);
      await expect(f.ledger.connect(s[3]).receiveTotalBurned(1)).to.be.revertedWithCustomError(f.ledger, "NotMessenger");
      await expect(f.ledger.connect(s[10]).setL2Token(s[3].address)).to.be.revertedWithCustomError(f.ledger, "L2TokenAlreadySet");
      // L1EDSD roles
      expect(await f.l1Edsd.defaultAdmin()).to.equal(s[10].address);
      expect(await f.l1Edsd.hasRole(await f.l1Edsd.PAUSER_ROLE(), s[6].address)).to.equal(true);
      expect(await f.l1Edsd.hasRole(await f.l1Edsd.PAUSER_ROLE(), s[10].address)).to.equal(false);
      // the reserve's EDM can be burned by its holder: a close destroys it in supply
      const r = await bridgeLib.holderBurnReachable(ethers.provider, d.bridge.L2EDM, d.contracts.BurnReserve);
      expect(r.ok).to.equal(true);
      // a token without a holder burn is not "reachable"
      const mock = await (await ethers.getContractFactory("MockBridgedEDM")).deploy(s[0].address);
      expect((await bridgeLib.holderBurnReachable(ethers.provider, await mock.getAddress(), d.contracts.BurnReserve)).ok).to.equal(false);
      expect(await bridgeLib.otherMessengerOf(ethers.provider, addr.l1Messenger)).to.equal(addr.l2Messenger);
    });

    it("L1EDSD's admin, guardian and delay follow the deployment's, or the explicit L1EDSD options", async function () {
      const env = await bridgeEnv();
      const [s0, , , , , , , , , , , , g1, , , op, rd] = env.s;
      const multisig = await (await ethers.getContractFactory("MockCrossDomainMessenger")).deploy();
      const { deployment: d, checks } = await lib.deployAll(hre, bridgedOptions(env, {
        admin: await multisig.getAddress(), adminDelay: 3600, operator: op.address, redeemer: rd.address,
        bridge: { l1EdsdGuardian: g1.address, l1EdsdAdminDelay: 7200n, l1EdsdName: "EDSD on L1", l1EdsdSymbol: "EDSD1" },
      }));
      expect(checks.filter((c) => !c.ok)).to.deep.equal([]);
      const multisigAddr = await multisig.getAddress();
      const l1Deployer = env.s[10].address;
      const l1Edsd = await ethers.getContractAt("L1EDSD", d.bridge.L1EDSD);
      const PAUSER = await l1Edsd.PAUSER_ROLE();
      // as every L2 contract: the deployer is the admin until the final admin accepts the hand-over it started
      expect(await l1Edsd.defaultAdmin()).to.equal(l1Deployer);
      expect((await l1Edsd.pendingDefaultAdmin())[0]).to.equal(multisigAddr);
      expect(await l1Edsd.defaultAdminDelay()).to.equal(7200n);
      expect([await l1Edsd.name(), await l1Edsd.symbol()]).to.deep.equal(["EDSD on L1", "EDSD1"]);
      // the admin is not the L1 deployer, and still the guardian is the pauser from the start
      expect(await l1Edsd.hasRole(PAUSER, g1.address)).to.equal(true);
      expect(await l1Edsd.hasRole(PAUSER, l1Deployer)).to.equal(false);
      expect(d.bridge.edsd).to.include({ admin: l1Deployer, pendingAdmin: multisigAddr, guardian: g1.address, guardianGranted: true, adminDelay: 7200 });
      expect(d.bridge.edsd.pending).to.have.lengthOf(1);
      expect(d.bridge.edsd.pending[0]).to.match(new RegExp(`${multisigAddr} must call L1EDSD\\.acceptDefaultAdminTransfer\\(\\)`));
      expect(s0.address).to.not.equal(d.bridge.edsd.admin);
      const labels = checks.map((c) => c.label);
      expect(labels).to.include(`L1EDSD.pendingDefaultAdmin == ${multisigAddr}`);
      expect(labels).to.include(`L1EDSD: its deployer is not the default admin (or its hand-over to ${multisigAddr} is pending)`);
      // the grant skipped (here: revoked by the deployer while it is still the admin) fails the verification
      await l1Edsd.connect(env.s[10]).revokeRole(PAUSER, g1.address);
      const after = await lib.verifyWiring(hre, d, { log: quiet, noThrow: true, l1Provider: ethers.provider });
      expect(after.filter((c) => !c.ok).map((c) => c.label)).to.deep.equal(["L1EDSD: guardian holds PAUSER_ROLE"]);
      await rejects(lib.verifyWiring(hre, d, { log: quiet, l1Provider: ethers.provider }), /L1EDSD: guardian holds PAUSER_ROLE/);
    });

    it("refuses an L1EDSD guardian that is the L1 deployer when the admin is handed over (local chain too)", async function () {
      const env = await bridgeEnv();
      const [, , , , , , , , , , , , , , , op, rd] = env.s;
      const multisig = await (await ethers.getContractFactory("MockCrossDomainMessenger")).deploy();
      const block = await ethers.provider.getBlockNumber();
      await rejects(
        lib.deployAll(hre, bridgedOptions(env, {
          admin: await multisig.getAddress(), operator: op.address, redeemer: rd.address, bridge: { l1EdsdGuardian: env.s[10].address },
        })),
        /REFUSED \(1\)[\s\S]*the guardian of L1EDSD is the L1 deployer/
      );
      expect(await ethers.provider.getBlockNumber()).to.equal(block);
    });

    it("an EDM token given (EDM_ADDRESS) that is an L2EDM of this bridge is recorded; another token is not", async function () {
      const f = await loadFixture(bridgedFixture);
      const env = await bridgeEnv();
      // an L2EDM of the NEW bridge pair, deployed by script/bridge's function
      const pair = await B.deployEdmBridge(hre, {
        l1Signer: env.s[10], l2Signer: env.s[0], l1Bridge: env.addr.l1Bridge, l2Bridge: env.addr.l2Bridge, l1Edm: f.deployment.bridge.L1EDM,
      });
      const given = await lib.deployAll(hre, bridgedOptions(env, { edm: pair.l2Edm.address }));
      expect(given.checks.filter((c) => !c.ok)).to.deep.equal([]);
      expect(given.deployment.burn.edmKind).to.equal("L2EDM");
      expect(given.deployment.bridge.edm).to.include({ l2Token: pair.l2Edm.address, ledger: pair.ledger.address, deployedHere: false });
      // some other token: the deployment runs, nothing about EDM goes into the bridge section
      const other = await (await ethers.getContractFactory("MockBurnableEDM")).deploy();
      const plain = await lib.deployAll(hre, bridgedOptions(env, { edm: await other.getAddress() }));
      expect(plain.checks.filter((c) => !c.ok)).to.deep.equal([]);
      expect(plain.deployment.burn.edmKind).to.equal("given");
      expect(plain.deployment.bridge).to.include({ L2EDM: null, L1EDM: null, L1EDMBurnLedger: null, edm: null });
      expect(plain.deployment.bridge.L1EDSD).to.match(/^0x[0-9a-fA-F]{40}$/);
    });

    it("refuses before sending anything: no L1, the wrong messenger, an unpaired bridge, EDM_ADDRESS with L2EDM options", async function () {
      const env = await bridgeEnv();
      const block = await ethers.provider.getBlockNumber();
      await rejects(lib.deployAll(hre, { log: quiet, bridge: { l1Bridge: env.addr.l1Bridge } }), /the bridge tokens need the L1/);
      const otherMessenger = await (await ethers.getContractFactory("MockCrossDomainMessenger")).deploy();
      const afterOne = await ethers.provider.getBlockNumber();
      await rejects(
        lib.deployAll(hre, { ...bridgedOptions(env), l1: { signer: env.s[10], messenger: await otherMessenger.getAddress() } }),
        /REFUSED \(1\)[\s\S]*EDMA_L1_MESSENGER .* is not the messenger of the L1StandardBridge/
      );
      await rejects(
        lib.deployAll(hre, { ...bridgedOptions(env), l2Messenger: await otherMessenger.getAddress() }),
        /REFUSED \(1\)[\s\S]*the L2 messenger .* is not the messenger of the L2StandardBridge/
      );
      const lone = await (await ethers.getContractFactory("MockStandardBridge")).deploy(env.addr.l1Messenger);
      const afterTwo = await ethers.provider.getBlockNumber();
      await rejects(lib.deployAll(hre, bridgedOptions(env, { bridge: { l1Bridge: await lone.getAddress() } })), /otherBridge\(\) is .* expected the L2StandardBridge/);
      const token = await (await ethers.getContractFactory("MockBurnableEDM")).deploy();
      const afterThree = await ethers.provider.getBlockNumber();
      await rejects(
        lib.deployAll(hre, bridgedOptions(env, { edm: await token.getAddress(), bridge: { l1Edm: env.addr.l1Bridge } })),
        /EDM_ADDRESS .* and the options of a new L2EDM .* exclude each other/
      );
      await rejects(
        lib.deployAll(hre, bridgedOptions(env, { bridge: { l1EdsdGuardian: env.s[10].address } })),
        /REFUSED \(1\)[\s\S]*the guardian of L1EDSD equals its admin/
      );
      expect(await ethers.provider.getBlockNumber()).to.equal(afterThree);
      expect([afterOne, afterTwo, afterThree]).to.deep.equal([block + 1, afterOne + 1, afterTwo + 1]); // only the helper deployments above
    });
  });

  describe("safety rails of a public network (bridge leg)", function () {
    /// A provider that reports another chain id; everything else is the in-process network.
    const providerOnChain = (chainId) => new Proxy(ethers.provider, {
      get(target, prop) {
        if (prop === "getNetwork") return async () => ({ chainId: BigInt(chainId), name: "fake" });
        const value = target[prop];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const facts = async (env, l1ChainId, l2ChainId, bridge, extra = {}) => ({
      bridge, chainId: l2ChainId, l2Provider: providerOnChain(l2ChainId),
      l1Signer: { provider: providerOnChain(l1ChainId), getAddress: async () => env.s[10].address },
      l1Messenger: env.addr.l1Messenger, l2Messenger: env.addr.l2Messenger, edmGiven: null,
      deployer: env.s[0].address, finalAdmin: env.addr.l1Messenger /* has code */, guardian: env.s[6].address,
      adminDelay: 172800n, allowEoaAdmin: false, ...extra,
    });

    it("a complete public configuration is accepted (Sepolia + 7410)", async function () {
      const env = await bridgeEnv();
      const token = await (await ethers.getContractFactory("StandInL1EDM")).deploy(1n);
      const plan = await bridgeLib.resolveBridge(hre, await facts(env, 11155111, 7410, {
        l1Bridge: env.addr.l1Bridge, l2Bridge: env.addr.l2Bridge, l1Edm: await token.getAddress(), l2EdmName: "EDMA", l2EdmSymbol: "EDM",
        withLedger: true, l1EdsdName: "USD Verified (bridged)", l1EdsdSymbol: "USDvf",
      }));
      expect(plan.refusals).to.deep.equal([]);
      expect(plan).to.include({ local: false, l1ChainId: 11155111, l2ChainId: 7410, deploysEdm: true, l1EdsdAdmin: env.addr.l1Messenger });
      expect(plan.l1EdsdAdminDelay).to.equal(172800n);
    });

    it("each missing safeguard is a refusal: stand-in EDM, names, ledger decision, delay, EOA admin, deployer as admin, guardian", async function () {
      const env = await bridgeEnv();
      const token = await (await ethers.getContractFactory("StandInL1EDM")).deploy(1n);
      const full = {
        l1Bridge: env.addr.l1Bridge, l2Bridge: env.addr.l2Bridge, l1Edm: await token.getAddress(), l2EdmName: "EDMA", l2EdmSymbol: "EDM",
        withLedger: true, l1EdsdName: "USD Verified (bridged)", l1EdsdSymbol: "USDvf",
      };
      const refusals = async (change, extra = {}) => {
        const o = { ...full, ...change };
        for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
        return (await bridgeLib.resolveBridge(hre, await facts(env, 11155111, 7410, o, extra))).refusals;
      };
      const one = async (change, pattern, extra) => {
        const why = await refusals(change, extra);
        expect(why, pattern.source).to.have.lengthOf(1);
        expect(why[0]).to.match(pattern);
      };
      await one({ l1Edm: undefined }, /L1_EDM_ADDRESS is required: a stand-in EDM \(StandInL1EDM\) is never deployed on a public network/);
      await one({ l2EdmName: undefined }, /L2_EDM_NAME and L2_EDM_SYMBOL are required/);
      await one({ withLedger: undefined }, /EDM_BURN_LEDGER is required/);
      await one({ l1EdsdSymbol: undefined }, /L1_EDSD_NAME and L1_EDSD_SYMBOL are required/);
      await one({ l1EdsdAdminDelay: 0n }, /ADMIN_DELAY is 0/);
      await one({ l1EdsdAdmin: env.s[14].address }, /is an externally owned account on L1 chain 11155111/);
      expect(await refusals({ l1EdsdAdmin: env.s[14].address }, { allowEoaAdmin: true })).to.deep.equal([]);
      await one({}, /the L1 deployer .* would be the admin of L1EDSD/, { finalAdmin: env.s[10].address, allowEoaAdmin: true });
      await one({ l1EdsdGuardian: env.addr.l1Messenger }, /GUARDIAN_ADDRESS equals the admin/);
      // a local L2 with a public L1 (or the reverse) is refused whatever else is given
      const mixed = await bridgeLib.resolveBridge(hre, await facts(env, 11155111, 741, full));
      expect(mixed.refusals.join("\n")).to.match(/do not belong together/);
      // the devnet pair and in-process Hardhat are never refused
      expect((await bridgeLib.resolveBridge(hre, await facts(env, 900, 741, { l1Bridge: env.addr.l1Bridge, l2Bridge: env.addr.l2Bridge }, { adminDelay: 0n }))).refusals).to.deep.equal([]);
    });

    it("deployAll on chain 7410 with a bridge but nothing else names the bridge rails too, and sends nothing", async function () {
      const env = await bridgeEnv();
      const fakeEthers = new Proxy(ethers, { get: (t, p) => (p === "provider" ? providerOnChain(7410) : t[p]) });
      const fake = new Proxy(hre, { get: (t, p) => (p === "ethers" ? fakeEthers : t[p]) });
      const block = await ethers.provider.getBlockNumber();
      const l1Signer = { provider: providerOnChain(11155111), getAddress: async () => env.s[10].address };
      const base = { log: quiet, l2Messenger: env.addr.l2Messenger, l1: { signer: l1Signer, messenger: env.addr.l1Messenger }, bridge: { l1Bridge: env.addr.l1Bridge, l2Bridge: env.addr.l2Bridge } };
      // USDvf open: the rails of L1EDSD are among them
      const error = await rejects(lib.deployAll(fake, { ...base, edsdTransfers: "open" }), /deployment on chain 7410 REFUSED/);
      for (const p of [/L1_EDM_ADDRESS is required/, /L2_EDM_NAME and L2_EDM_SYMBOL/, /EDM_BURN_LEDGER is required/, /L1_EDSD_NAME and L1_EDSD_SYMBOL/, /ADMIN_DELAY is 0/]) {
        expect(error.message).to.match(p);
      }
      // L1_STANDARD_BRIDGE counts as "an EDM is provided": the mock-EDM rail is not among them
      expect(error.message).to.not.match(/a mock EDM token \(MockBridgedEDM\) is never deployed/);
      // USDvf closed (the default): no L1EDSD is deployed, so none of its rails apply; the EDM rails do
      const closed = await rejects(lib.deployAll(fake, base), /deployment on chain 7410 REFUSED/);
      for (const p of [/L1_EDM_ADDRESS is required/, /L2_EDM_NAME and L2_EDM_SYMBOL/, /EDM_BURN_LEDGER is required/]) expect(closed.message).to.match(p);
      expect(closed.message).to.not.match(/L1_EDSD_NAME|admin of L1EDSD|GUARDIAN_ADDRESS/);
      expect(await ethers.provider.getBlockNumber()).to.equal(block);
    });

    it("resolveBridge with USDvf closed: no L1EDSD rail, and an L1EDSD option given anyway is refused", async function () {
      const env = await bridgeEnv();
      const token = await (await ethers.getContractFactory("StandInL1EDM")).deploy(1n);
      const edmOnly = { l1Bridge: env.addr.l1Bridge, l2Bridge: env.addr.l2Bridge, l1Edm: await token.getAddress(), l2EdmName: "EDMA", l2EdmSymbol: "EDM", withLedger: true };
      const plan = await bridgeLib.resolveBridge(hre, await facts(env, 11155111, 7410, edmOnly, { deploysL1Edsd: false, adminDelay: 0n }));
      expect(plan.refusals).to.deep.equal([]);
      expect(plan.deploysL1Edsd).to.equal(false);
      // the same with USDvf open: the L1EDSD names and the delay are missing
      const open = await bridgeLib.resolveBridge(hre, await facts(env, 11155111, 7410, edmOnly, { adminDelay: 0n }));
      expect(open.refusals.join("\n")).to.match(/L1_EDSD_NAME and L1_EDSD_SYMBOL[\s\S]*ADMIN_DELAY is 0/);
      // on every chain, the devnet pair included
      for (const [l1ChainId, l2ChainId] of [[11155111, 7410], [900, 741]]) {
        const given = await bridgeLib.resolveBridge(hre, await facts(env, l1ChainId, l2ChainId,
          { ...edmOnly, l1EdsdName: "USD Verified (bridged)", l1EdsdGuardian: env.s[6].address }, { deploysL1Edsd: false }));
        expect(given.refusals).to.have.lengthOf(1);
        expect(given.refusals[0]).to.match(/L1_EDSD_NAME, L1_EDSD_GUARDIAN_ADDRESS given, but USDvf stays closed \(EDSD_TRANSFERS=closed, decision D-30\): L1EDSD is not deployed/);
      }
    });
  });

  describe("verifyWiring reads the bridge section back from both chains", function () {
    const failed = async (deployment, options = {}) => {
      const checks = await lib.verifyWiring(hre, deployment, { log: quiet, noThrow: true, l1Provider: ethers.provider, ...options });
      return checks.filter((c) => !c.ok).map((c) => c.label);
    };

    it("passes on the untouched deployment, with every bridge check present", async function () {
      const f = await loadFixture(bridgedFixture);
      const checks = await lib.verifyWiring(hre, f.deployment, { log: quiet, l1Provider: ethers.provider });
      const labels = checks.map((c) => c.label);
      for (const want of [
        "L2EDM.remoteToken == EDM on L1", "L2EDM.bridge == L2StandardBridge", "L1EDSD.remoteToken == USDvf on L2", "L1EDSD.bridge == L1StandardBridge",
        "L2EDM answers ERC-165 IOptimismMintableERC20 (the bridge mints and burns it)", "L1EDSD answers ERC-165 IOptimismMintableERC20 (the L1 bridge mints and burns it)",
        "USDvf (L2) does not claim IOptimismMintableERC20 (the bridge escrows it)", "L1EDMBurnLedger.MESSENGER == L1 messenger",
        "L1EDMBurnLedger.l2Token == L2EDM (one-time setter used)", "BurnReserve.edm == L2EDM", "L1EDSD: guardian holds PAUSER_ROLE",
        "L1EDSD.defaultAdmin == its recorded admin", "the L1 messenger's counterpart is this L2's messenger (messages of this rollup only)",
        "BurnReserve.totalEdmSunk == 0 (every EDM burned so far left the supply; the sink path was never taken)",
      ]) expect(labels, want).to.include(want);
      expect(labels.some((l) => l.startsWith("L2EDM.burn(uint256) is open to the BurnReserve"))).to.equal(true);
    });

    it("fails, naming it, when the file's bridge section differs from the chains", async function () {
      const f = await loadFixture(bridgedFixture);
      const s = f.s;
      const edit = (fn) => { const d = structuredClone(f.deployment); fn(d.bridge, d); return d; };
      expect(await failed(edit((b) => { b.edsd.guardian = s[7].address; }))).to.include("L1EDSD: guardian holds PAUSER_ROLE");
      expect(await failed(edit((b) => { b.edsd.admin = s[7].address; }))).to.include("L1EDSD.defaultAdmin == its recorded admin");
      expect(await failed(edit((b) => { b.edsd.pendingAdmin = s[7].address; }))).to.include(`L1EDSD.pendingDefaultAdmin == ${s[7].address}`);
      // a deployment that recorded no grant is a failure, never a "to do" for the admin
      expect(await failed(edit((b) => { b.edsd.guardianGranted = false; b.edsd.guardianTx = null; b.edsd.pending = ["grantRole"]; })))
        .to.include("L1EDSD: the guardian's PAUSER_ROLE was granted in the deployment");
      expect(await failed(edit((b) => { b.edsd.adminDelay = 60; }))).to.include("L1EDSD.defaultAdminDelay == 60 s");
      expect(await failed(edit((b) => { b.edsd.symbol = "X"; }))).to.include(`L1EDSD name and symbol are "USD Verified (bridged)" / X`);
      // a token that is not the L1 EDM of the pairing
      const other = await (await ethers.getContractFactory("StandInL1EDM")).deploy(1n);
      const swapped = await failed(edit((b) => { b.L1EDM = b.edm.l1Token = other.target; }));
      expect(swapped).to.include("L2EDM.remoteToken == EDM on L1");
      expect(swapped).to.include("L1EDMBurnLedger.EDM == EDM on L1");
      // the file disagrees with itself
      expect(await failed(edit((b) => { b.L2EDM = s[4].address; }))).to.include("bridge section agrees with itself (flat addresses == detailed entries)");
      // an L1EDSD at an address that is not one
      expect((await failed(edit((b) => { b.L1EDSD = b.edsd.l1Token = s[4].address; }))).join("\n")).to.match(/L1EDSD has code on L1/);
      // the burn info says mock while the bridge says L2EDM
      expect(await failed(edit((b, d) => { d.burn.edmKind = "MockBridgedEDM"; d.burn.edmIsMock = true; })))
        .to.include("deployment.burn says the EDM is the L2EDM, not a mock");
      // the wrong L1 chain
      expect(await failed(edit((b) => { b.l1ChainId = 900; }))).to.include("bridge: L1 is chain 900");
      // no L1 provider: the L1 side is a failed check, never skipped
      const noL1 = await lib.verifyWiring(hre, f.deployment, { log: quiet, noThrow: true });
      expect(noL1.filter((c) => !c.ok).map((c) => c.label)).to.include("bridge tokens read back from L1");
    });

    it("fails when the chain drifts: a paused L1EDSD, a revoked guardian", async function () {
      const f = await loadFixture(bridgedFixture);
      const PAUSER = await f.l1Edsd.PAUSER_ROLE();
      await f.l1Edsd.connect(f.s[6]).pause();
      expect(await failed(f.deployment)).to.include("L1EDSD is not paused");
      await f.l1Edsd.connect(f.s[10]).unpause();
      await f.l1Edsd.connect(f.s[10]).revokeRole(PAUSER, f.s[6].address);
      expect(await failed(f.deployment)).to.include("L1EDSD: guardian holds PAUSER_ROLE");
    });
  });

  describe("USDvf closed (D-30): the bridge leg without L1EDSD", function () {
    it("deploys the EDM leg as before and no L1EDSD; the section keeps its EDM fields with L1EDSD and edsd null; verified", async function () {
      const f = await loadFixture(closedBridgedFixture);
      const d = f.deployment;
      const b = d.bridge;
      expect(f.checks.filter((c) => !c.ok)).to.deep.equal([]);
      expect(d.closedLoop).to.deep.equal({ transfersOpen: false, participants: [d.accounts.treasury, d.contracts.BurnReserve] });
      expect(await f.edsd.transfersOpen()).to.equal(false);
      expect(Object.keys(b)).to.deep.equal([
        "l1ChainId", "l2ChainId", "l1StandardBridge", "l2StandardBridge", "l1Messenger", "l2Messenger",
        "L1EDSD", "L1EDM", "L2EDM", "L1EDMBurnLedger", "edsd", "edm", "gasLimits",
      ]);
      expect(b.L1EDSD).to.equal(null);
      expect(b.edsd).to.equal(null);
      expect(b.L2EDM).to.equal(d.contracts.EDM);
      expect(b.edm).to.include({ l2Token: b.L2EDM, l1Token: b.L1EDM, ledger: b.L1EDMBurnLedger, deployedHere: true, l1TokenIsStandIn: true });
      expect(d.burn).to.include({ edmKind: "L2EDM", edmIsMock: false });
      expect(await f.reserve.edm()).to.equal(b.L2EDM);
      expect(await f.ledger.l2Token()).to.equal(b.L2EDM);
      // no L1EDSD anywhere: no contract was created whose remote token is USDvf
      const created = await creationBlocks(d.blockNumber);
      for (const address of Object.keys(created)) {
        const code = await ethers.provider.getCode(address);
        if (code === "0x") continue;
        const remote = await new ethers.Contract(address, ["function remoteToken() view returns (address)"], ethers.provider).remoteToken().catch(() => null);
        expect(remote, address).to.not.equal(d.contracts.EDSD);
      }
      const labels = f.checks.map((c) => c.label);
      expect(labels).to.include.members([
        "bridge section: bridges and messengers are addresses (no L1EDSD: USDvf closed)",
        "bridge section agrees with itself (flat addresses == detailed entries)",
        "USDvf closed: no L1EDSD in the bridge section (L1EDSD exists only once USDvf is open)",
        "L2EDM.remoteToken == EDM on L1", "L1EDMBurnLedger.l2Token == L2EDM (one-time setter used)",
        `USDvf: the L2StandardBridge ${b.l2StandardBridge} is not a participant`,
      ]);
      expect(labels.some((l) => l.startsWith("L1EDSD"))).to.equal(false);
    });

    it("logs why L1EDSD is not deployed and how to open later", async function () {
      const env = await bridgeEnv();
      const lines = [];
      await lib.deployAll(hre, bridgedOptions(env, { edsdTransfers: "closed", log: (l) => lines.push(l) }));
      const all = lines.join("\n");
      expect(all).to.match(/L1EDSD on L1: NOT deployed — USDvf is closed \(D-30\)/);
      expect(all).to.match(/To open later: the admin of the EDSD contract calls openTransfers\(\), then script\/bridge\/deploy-l1-edsd\.js deploys L1EDSD/);
      expect(all).to.not.match(/→ L1EDSD/);
    });

    it("refuses an L1EDSD option while closed, before sending anything", async function () {
      const env = await bridgeEnv();
      const block = await ethers.provider.getBlockNumber();
      await rejects(
        lib.deployAll(hre, bridgedOptions(env, { edsdTransfers: "closed", bridge: { l1EdsdName: "USD Verified (bridged)" } })),
        /REFUSED \(1\)[\s\S]*L1_EDSD_NAME given, but USDvf stays closed/
      );
      expect(await ethers.provider.getBlockNumber()).to.equal(block);
    });

    it("verifyWiring fails when a closed file names an L1EDSD, or when the file and the chain disagree on transfersOpen", async function () {
      const f = await loadFixture(closedBridgedFixture);
      const failed = async (deployment) => (await lib.verifyWiring(hre, deployment, { log: quiet, noThrow: true, l1Provider: ethers.provider }))
        .filter((c) => !c.ok).map((c) => c.label);
      const named = structuredClone(f.deployment);
      named.bridge.L1EDSD = f.s[4].address;
      expect(await failed(named)).to.include("USDvf closed: no L1EDSD in the bridge section (L1EDSD exists only once USDvf is open)");
      const half = structuredClone(f.deployment);
      half.bridge.edsd = { l1Token: null };
      expect(await failed(half)).to.include("bridge section agrees with itself (flat addresses == detailed entries)");
      // the admin opens USDvf: the file (closed) no longer matches the chain
      await f.edsd.openTransfers();
      expect(await failed(f.deployment)).to.deep.equal(["USDvf: EDSD contract transfersOpen() == false (as recorded)"]);
    });

    it("opening later: deploy-l1-edsd's deployL1EDSD refuses while closed, and works once the admin has called openTransfers()", async function () {
      const f = await loadFixture(closedBridgedFixture);
      const d = f.deployment;
      const options = {
        l1Signer: f.s[10], l2Provider: ethers.provider, l1Bridge: d.bridge.l1StandardBridge, l2Bridge: d.bridge.l2StandardBridge,
        edsd: d.contracts.EDSD, guardian: f.s[6].address, keys: { l1KeyGiven: true },
      };
      const block = await ethers.provider.getBlockNumber();
      await rejects(B.deployL1EDSD(hre, options), /USDvf is closed \(D-30\): the admin must call openTransfers\(\) first/);
      expect(await ethers.provider.getBlockNumber()).to.equal(block);
      await f.edsd.openTransfers();
      const r = await B.deployL1EDSD(hre, options);
      expect(r.checks.every((c) => c.ok)).to.equal(true);
      expect(r.remoteToken).to.equal(d.contracts.EDSD);
    });
  });

  describe("the demo with the bridges, USDvf closed (D-30)", function () {
    it("completes with nine protections; the recipient's bridge-out reverts RecipientNotParticipant(L2StandardBridge); nothing to relay for USDvf", async function () {
      const f = await loadFixture(closedBridgedDemoFixture);
      const { summary: s, deployment: d } = f;
      expect(s.failures).to.deep.equal([]);
      expect(s.ok).to.equal(true);
      expect(s.protections.map((p) => p.name)).to.have.members([...demoLib.PROTECTIONS, ...demoLib.CLOSED_PROTECTIONS, ...demoLib.CLOSED_BRIDGE_PROTECTIONS]);
      expect(s.protections).to.have.lengthOf(9);
      expect(s.protections.every((p) => p.ok)).to.equal(true);
      expect(demoLib.protectionsFor({ transfersOpen: false, hasBridge: true, edsdBridged: false })).to.have.lengthOf(9);
      const p = s.protections.find((x) => x.name === "USDvf bridged to L1 while closed");
      expect(p).to.include({ kind: "revert", revert: `RecipientNotParticipant(${d.bridge.l2StandardBridge})`, from: s.addresses.recipient });
      expect(s.bridge.closedRefused).to.include({ from: s.addresses.recipient, balancesUnchanged: true, revert: p.revert });
      expect(s.bridge.edsdOut).to.equal(null);
      expect(s.bridge.lockedRefused).to.equal(null);
      expect(s.bridge.L1EDSD).to.equal(null);
      expect(s.bridge.transfersOpen).to.equal(false);
      expect(s.protections.some((x) => x.name === "locked USDvf bridged to L1")).to.equal(false);
      // USDvf never left: the recipient keeps the whole transfer, the bridge holds none
      expect(await f.edsd.balanceOf(s.addresses.recipient)).to.equal(usd(25000));
      expect(await f.edsd.balanceOf(d.bridge.l2StandardBridge)).to.equal(0n);
      expect(await f.edsd.isParticipant(d.bridge.l2StandardBridge)).to.equal(false);
      // the EDM leg is unchanged: deposit from L1, burned in supply, report pending
      expect(s.bridge.edmDeposit.arrived).to.equal(true);
      expect(await f.l2Edm.totalBurned()).to.equal(edmUnits(1000));
      expect(s.bridge.toRelay.map((x) => x.what)).to.deep.equal(["L2EDM burn report to L1EDMBurnLedger"]);
      expect(s.transactions.filter((t) => t.chain === "L1").map((t) => t.label.split(" ")[0])).to.deep.equal(["approve", "L1StandardBridge.bridgeERC20To(EDM"]);
      // burn report + five exports, and no USDvf withdrawal
      expect(await f.l2Messenger.sentCount()).to.equal(6n);
      // the final state still verifies
      const checks = await lib.verifyWiring(hre, d, { log: quiet, l1Provider: ethers.provider });
      expect(checks.filter((c) => !c.ok)).to.deep.equal([]);
    });
  });

  describe("bridgeOptionsFromEnv", function () {
    const env0 = { EDMA_L1_RPC_URL: "http://l1:8545", EDMA_L1_MESSENGER: "0x93ACc49FB6ea5E81726c99Af6C05C58ACA48f309" };
    it("nothing without L1_STANDARD_BRIDGE; bridge-only variables without it are an error", function () {
      expect(bridgeLib.bridgeOptionsFromEnv({})).to.equal(undefined);
      expect(() => bridgeLib.bridgeOptionsFromEnv({ L1_EDM_ADDRESS: "0x0000000000000000000000000000000000000001", L1_EDSD_NAME: "x" }))
        .to.throw(/L1_EDM_ADDRESS, L1_EDSD_NAME given without L1_STANDARD_BRIDGE/);
      expect(() => bridgeLib.bridgeOptionsFromEnv({ L1_STANDARD_BRIDGE: "0xE37a5595976d66102d0401cecf685713116d1023" }))
        .to.throw(/needs the L1: set EDMA_L1_RPC_URL and EDMA_L1_MESSENGER/);
    });

    it("ALLOW_STANDIN_L1_EDM is refused in this flow, with or without L1_STANDARD_BRIDGE (it belongs to script/bridge/deploy-edm.js)", function () {
      for (const extra of [{}, { L1_STANDARD_BRIDGE: "0xE37a5595976d66102d0401cecf685713116d1023" }]) {
        expect(() => bridgeLib.bridgeOptionsFromEnv({ ...env0, ...extra, ALLOW_STANDIN_L1_EDM: "1" }))
          .to.throw(/ALLOW_STANDIN_L1_EDM is read only by script\/bridge\/deploy-edm\.js/);
      }
      expect(bridgeLib.bridgeOptionsFromEnv({ ...env0, ALLOW_STANDIN_L1_EDM: "" })).to.equal(undefined);
    });

    it("parses every variable and rejects malformed values", function () {
      const o = bridgeLib.bridgeOptionsFromEnv({
        ...env0, L1_STANDARD_BRIDGE: "0xe37a5595976d66102d0401cecf685713116d1023", L2_STANDARD_BRIDGE: "0x4200000000000000000000000000000000000010",
        L1_EDM_ADDRESS: "0x0000000000000000000000000000000000000ed1", L2_EDM_NAME: "EDMA", L2_EDM_SYMBOL: "EDM", EDM_BURN_LEDGER: "0",
        L1_EDSD_NAME: "USD Verified (bridged)", L1_EDSD_SYMBOL: "USDvf", L1_EDSD_ADMIN_ADDRESS: "0x00000000000000000000000000000000000000a1",
        L1_EDSD_GUARDIAN_ADDRESS: "0x00000000000000000000000000000000000000b2", L1_EDSD_ADMIN_DELAY: "86400",
      });
      expect(o).to.deep.equal({
        l1Bridge: "0xE37a5595976d66102d0401cecf685713116d1023", l2Bridge: "0x4200000000000000000000000000000000000010",
        l1Edm: ethers.getAddress("0x0000000000000000000000000000000000000ed1"), l2EdmName: "EDMA", l2EdmSymbol: "EDM", withLedger: false,
        l1EdsdName: "USD Verified (bridged)", l1EdsdSymbol: "USDvf", l1EdsdAdmin: ethers.getAddress("0x00000000000000000000000000000000000000a1"),
        l1EdsdGuardian: ethers.getAddress("0x00000000000000000000000000000000000000b2"), l1EdsdAdminDelay: 86400n,
      });
      const bad = (extra, pattern) => expect(() => bridgeLib.bridgeOptionsFromEnv({ ...env0, L1_STANDARD_BRIDGE: "0xE37a5595976d66102d0401cecf685713116d1023", ...extra })).to.throw(pattern);
      bad({ EDM_BURN_LEDGER: "yes" }, /EDM_BURN_LEDGER must be 1 or 0/);
      bad({ L1_EDSD_ADMIN_DELAY: "2d" }, /L1_EDSD_ADMIN_DELAY must be a number of seconds/);
      bad({ L2_EDM_NAME: " EDMA" }, /L2_EDM_NAME must be at most 64 characters/);
      bad({ L1_EDM_ADDRESS: "0x1234" }, /L1_EDM_ADDRESS is not a valid address/);
      bad({ L1_EDSD_GUARDIAN_ADDRESS: ethers.ZeroAddress }, /must not be the zero address/);
    });

    it("optionsFromEnv of the deployment carries it as `bridge`", function () {
      const o = lib.optionsFromEnv(hre, { ...env0, L1_STANDARD_BRIDGE: "0xE37a5595976d66102d0401cecf685713116d1023", EDMA_L1_DEPLOYER_KEY: "0x" + "11".repeat(32) });
      expect(o.bridge).to.deep.equal({ l1Bridge: "0xE37a5595976d66102d0401cecf685713116d1023" });
      expect(o.l1.messenger).to.equal("0x93ACc49FB6ea5E81726c99Af6C05C58ACA48f309");
      expect(lib.optionsFromEnv(hre, {}).bridge).to.equal(undefined);
    });
  });

  describe("the demo with the bridges", function () {
    it("completes with every check, eight protections (USDvf open), and all its transactions on chain", async function () {
      const { summary, lines } = await loadFixture(bridgedDemoFixture);
      expect(summary.closedLoop).to.deep.equal({ transfersOpen: true, admitted: [], removed: [] });
      expect(summary.failures).to.deep.equal([]);
      expect(summary.ok).to.equal(true);
      expect(summary.protections.map((p) => p.name)).to.have.members([...demoLib.PROTECTIONS, ...demoLib.BRIDGE_PROTECTIONS]);
      expect(summary.protections).to.have.lengthOf(8);
      expect(summary.protections.every((p) => p.ok)).to.equal(true);
      expect(lines.at(-1)).to.match(/^Demo complete: \d+ transactions, all \d+ checks passed\.$/);
      for (const t of summary.transactions) {
        expect((await ethers.provider.getTransactionReceipt(t.hash)).status, t.label).to.equal(1);
      }
      expect(summary.transactions.filter((t) => t.chain === "L1").map((t) => t.label.split(" ")[0])).to.deep.equal(["approve", "L1StandardBridge.bridgeERC20To(EDM"]);
      expect(JSON.parse(JSON.stringify(summary))).to.deep.equal(summary);
    });

    it("the buyback's EDM came from L1 through the bridge and was burned in supply; the counter went to the ledger", async function () {
      const f = await loadFixture(bridgedDemoFixture);
      const { summary: s, deployment: d } = f;
      const b = s.bridge;
      // deposit: 1,000 stand-in EDM escrowed on L1, minted on L2 to the operator
      expect(b.edmDeposit).to.include({ from: f.s[10].address, to: f.s[0].address, arrived: true });
      expect(await f.l1Bridge.deposits(d.bridge.L1EDM, d.bridge.L2EDM)).to.equal(edmUnits(1000));
      expect(await f.l1Edm.balanceOf(f.l1Bridge.target)).to.equal(edmUnits(1000));
      expect(await f.l1Edm.balanceOf(f.s[10].address)).to.equal(edmUnits(500_000_000) - edmUnits(1000));
      const mint = await ethers.provider.getTransactionReceipt(b.edmDeposit.l2TxHash);
      expect(mint.status).to.equal(1);
      // the close: burned in supply, nothing sunk
      expect(BigInt(b.burn.supply.before.raw) - BigInt(b.burn.supply.after.raw)).to.equal(edmUnits(1000));
      expect(await f.l2Edm.totalSupply()).to.equal(0n);
      expect(await f.l2Edm.totalBurned()).to.equal(edmUnits(1000));
      expect(await f.reserve.totalEdmSunk()).to.equal(0n);
      expect(await f.reserve.totalEdmDestroyedInSupply()).to.equal(edmUnits(1000));
      expect(await f.reserve.burnedBalance()).to.equal(0n);
      expect(await f.l2Edm.balanceOf(d.burn.sink)).to.equal(0n);
      expect(b.burn.permanentBurnEvent).to.deep.equal({ account: d.contracts.BurnReserve, operator: d.contracts.BurnReserve, amount: { raw: edmUnits(1000).toString(), edm: "1000.0" } });
      expect(s.buyback).to.include({ edmKind: "L2EDM", edmFromL1: true, edmIsMock: false });
      // the report: pending until relayed, then the ledger equals the L2 counter
      expect(b.burn.report.reported.raw).to.equal(edmUnits(1000).toString());
      expect(await f.ledger.burnedOnL2()).to.equal(0n);
      expect(b.toRelay.map((x) => x.what)).to.deep.equal(["USDvf withdrawal to L1EDSD", "L2EDM burn report to L1EDMBurnLedger"]);
      // relay everything the L2 messenger holds (bridge withdrawal, burn report, five exports)
      const n = Number(await f.l2Messenger.sentCount());
      expect(n).to.equal(7);
      for (let i = 0; i < n; i++) {
        await f.l1Messenger.connect(f.relayer).relayMessage(i, { gasLimit: RELAY_GAS });
        expect(await f.l1Messenger.successfulMessages(i), `message ${i}`).to.equal(true);
      }
      expect(await f.ledger.burnedOnL2()).to.equal(await f.l2Edm.totalBurned());
      expect(await f.ledger.effectiveTotalSupply()).to.equal(edmUnits(500_000_000) - edmUnits(1000));
    });

    it("EDSD: the recipient (a dev account) bridged 5,000 to L1EDSD; a LOCKED balance was refused by the bridge", async function () {
      const f = await loadFixture(bridgedDemoFixture);
      const { summary: s, deployment: d } = f;
      const recipient = s.addresses.recipient;
      expect(recipient).to.equal(common.devWallet(17).address);
      expect(s.addresses.recipientDevIndex).to.equal(demoLib.RECIPIENT_INDEX);
      expect(s.redemption.transferredTo).to.equal(recipient);
      expect(await f.edsd.balanceOf(recipient)).to.equal(usd(20000));
      expect(await f.l2Bridge.deposits(d.contracts.EDSD, d.bridge.L1EDSD)).to.equal(usd(5000));
      expect(await f.edsd.balanceOf(f.l2Bridge.target)).to.equal(usd(5000));
      expect(s.bridge.edsdOut).to.include({ from: recipient, to: recipient, initiatedEvent: true, l1BalanceAtDemoEnd: "0" });
      // locked: refused with EDSD's lock error, the free part alone would have gone
      const p = s.protections.find((x) => x.name === "locked USDvf bridged to L1");
      expect(p.kind).to.equal("revert");
      expect(p.revert).to.equal(`InsufficientFreeBalance(${s.order.supplier}, ${p.free}, ${p.attempted})`);
      expect(BigInt(p.locked)).to.equal(usd(30000)); // the DELIVERY tranche
      expect(BigInt(p.attempted)).to.equal(BigInt(p.free) + BigInt(p.locked));
      expect(p.freePartWouldPass).to.equal(true);
      expect(s.bridge.lockedRefused.milestoneUnsettled).to.equal("DELIVERY");
      // the EDSD supply on L2 is unchanged by bridging (escrow), and the order still reconciles
      expect(await f.edsd.totalSupply()).to.equal(usd(25500));
      // relay the withdrawal (message 0): minted on L1 to the recipient, supply == escrow
      await f.l1Messenger.connect(f.relayer).relayMessage(0, { gasLimit: RELAY_GAS });
      expect(await f.l1Edsd.balanceOf(recipient)).to.equal(usd(5000));
      expect(await f.l1Edsd.totalSupply()).to.equal(await f.l2Bridge.deposits(d.contracts.EDSD, d.bridge.L1EDSD));
      // and the verification still passes on the final state
      const checks = await lib.verifyWiring(hre, d, { log: quiet, l1Provider: ethers.provider });
      expect(checks.filter((c) => !c.ok)).to.deep.equal([]);
    });

    it("runs a second time: deltas add up, the recipient accumulates, the counter is reported again", async function () {
      const f = await loadFixture(bridgedDemoFixture);
      const second = await demoLib.runDemo(hre, f.deployment, {
        log: quiet, l1Signer: f.s[10],
        deliverToL2: async () => f.l2Messenger.connect(f.relayer).relayMessage((await f.l1Messenger.sentCount()) - 1n, { gasLimit: RELAY_GAS }),
      });
      expect(second.failures).to.deep.equal([]);
      expect(await f.l2Edm.totalBurned()).to.equal(edmUnits(2000));
      expect(second.bridge.burn.report.reported.raw).to.equal(edmUnits(2000).toString());
      expect(await f.edsd.balanceOf(second.addresses.recipient)).to.equal(usd(40000));
      expect(await f.l2Bridge.deposits(f.deployment.contracts.EDSD, f.deployment.bridge.L1EDSD)).to.equal(usd(10000));
    });

    it("refuses to start when the EDM is an L2EDM and no L1 signer (or one without EDM) is given; the wrapper builds the signer", async function () {
      const f = await loadFixture(bridgedFixture);
      const block = await ethers.provider.getBlockNumber();
      await rejects(demoLib.runDemo(hre, f.deployment, { log: quiet }), /the demo needs an L1 signer holding that EDM/);
      await rejects(demoLib.runDemo(hre, f.deployment, { log: quiet, l1Signer: f.s[12] }), /holds 0\.0 EDM on L1 .* less than the 1000\.0/);
      const d = structuredClone(f.deployment);
      d.bridge.edm.ledger = null;
      await rejects(demoLib.runDemo(hre, d, { log: quiet, l1Signer: f.s[10] }), /has no burn ledger/);
      expect(await ethers.provider.getBlockNumber()).to.equal(block);
      expect(demoWrapper.l1SignerFor({}, ethers.provider)).to.equal(undefined);
      expect(demoWrapper.l1SignerFor(f.deployment, undefined)).to.equal(undefined);
      expect(demoWrapper.runDemo).to.equal(demoLib.runDemo);
    });
  });
});
