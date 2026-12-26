// The deployment code of script/bridge (lib.js), run in-process against the mock bridges, and
// its safety rails.
const { expect } = require("chai");
const hre = require("hardhat");
const { ethers } = hre;
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const { u, e, GAS, deployBridgeFixture } = require("./_fixture");
const B = require("../../script/bridge/lib");

describe("bridge / deployment scripts (script/bridge/lib.js)", function () {
  const rejects = async (promise, pattern) => {
    let error = null;
    try { await promise; } catch (err) { error = err; }
    expect(error, `expected a rejection matching ${pattern}`).to.not.equal(null);
    expect(String(error.message)).to.match(pattern);
  };

  describe("safety rails (bridgeRefusals)", function () {
    const l1edsd = {
      what: "l1edsd", l1ChainId: 11155111, l2ChainId: 7410, adminDelay: 172800n, admin: "0x00000000000000000000000000000000000000A1",
      adminHasCode: true, allowEoaAdmin: false, guardian: "0x00000000000000000000000000000000000000B2",
      nameGiven: true, symbolGiven: true, l1KeyGiven: true,
    };
    const edm = { what: "edm", l1ChainId: 1, l2ChainId: 7411, l1EdmGiven: true, nameGiven: true, symbolGiven: true, ledgerDecided: true, l1KeyGiven: true, l2KeyGiven: true };

    it("local chains are never refused: devnet (900 / 741) and in-process Hardhat", function () {
      for (const [l1ChainId, l2ChainId] of [[900, 741], [31337, 31337], [741, 741], [900, 31337]]) {
        expect(B.bridgeRefusals({ what: "l1edsd", l1ChainId, l2ChainId, adminDelay: 0n })).to.deep.equal([]);
        expect(B.bridgeRefusals({ what: "edm", l1ChainId, l2ChainId })).to.deep.equal([]);
      }
    });

    it("a complete public configuration passes", function () {
      expect(B.bridgeRefusals(l1edsd)).to.deep.equal([]);
      expect(B.bridgeRefusals(edm)).to.deep.equal([]);
      expect(B.bridgeRefusals({ ...l1edsd, adminHasCode: false, allowEoaAdmin: true })).to.deep.equal([]);
    });

    it("L1EDSD on a public network: each missing safeguard is a refusal", function () {
      const one = (change, pattern) => {
        const why = B.bridgeRefusals({ ...l1edsd, ...change });
        expect(why, Object.keys(change).join(",")).to.have.length(1);
        expect(why[0]).to.match(pattern);
      };
      one({ adminDelay: 0n }, /ADMIN_DELAY is 0/);
      one({ adminHasCode: false }, /externally owned account/);
      one({ guardian: undefined }, /GUARDIAN_ADDRESS is required/);
      one({ guardian: l1edsd.admin }, /equals the admin/);
      one({ nameGiven: false }, /L1_EDSD_NAME and L1_EDSD_SYMBOL/);
      one({ symbolGiven: false }, /L1_EDSD_NAME and L1_EDSD_SYMBOL/);
      one({ l1KeyGiven: false }, /EDMA_L1_DEPLOYER_KEY is required/);
      expect(B.bridgeRefusals({ what: "l1edsd", l1ChainId: 1, l2ChainId: 7411, adminDelay: 0n, admin: l1edsd.admin })).to.have.length(5);
    });

    it("EDM on a public network: stand-in token, undecided ledger, default names and dev keys are refused", function () {
      const one = (change, pattern) => {
        const why = B.bridgeRefusals({ ...edm, ...change });
        expect(why, Object.keys(change).join(",")).to.have.length(1);
        expect(why[0]).to.match(pattern);
      };
      one({ l1EdmGiven: false }, /L1_EDM_ADDRESS is required/);
      one({ ledgerDecided: false }, /EDM_BURN_LEDGER is required/);
      one({ nameGiven: false }, /L2_EDM_NAME and L2_EDM_SYMBOL/);
      one({ l1KeyGiven: false }, /EDMA_L1_DEPLOYER_KEY/);
      one({ l2KeyGiven: false }, /BRIDGE_L2_DEPLOYER_KEY/);
    });

    it("L1EDSD on a public network: the L1 deployer as guardian is refused (it would keep PAUSER_ROLE)", function () {
      const why = B.bridgeRefusals({ ...l1edsd, deployer: l1edsd.guardian });
      expect(why).to.have.length(1);
      expect(why[0]).to.match(/GUARDIAN_ADDRESS is the L1 deployer/);
    });

    describe("stand-in L1 EDM: decided by the L1 chain id and ALLOW_STANDIN_L1_EDM", function () {
      const standIn = (l1ChainId, l2ChainId, allowStandInL1Edm) =>
        B.bridgeRefusals({ ...edm, l1ChainId, l2ChainId, l1EdmGiven: false, allowStandInL1Edm });

      it("public Ethereum networks (1, 11155111, 17000, 560048): refused with and without the flag", function () {
        expect(B.PUBLIC_L1_CHAIN_IDS).to.deep.equal([1, 11155111, 17000, 560048]);
        for (const l1ChainId of B.PUBLIC_L1_CHAIN_IDS) {
          for (const l2ChainId of [7410, 7411]) {
            expect(B.standInL1EdmAllowed(l1ChainId, l2ChainId, true), `${l1ChainId} with the flag`).to.equal(false);
            expect(B.standInL1EdmAllowed(l1ChainId, l2ChainId, false), `${l1ChainId} without`).to.equal(false);
            const withFlag = standIn(l1ChainId, l2ChainId, true);
            expect(withFlag, `${l1ChainId} with the flag`).to.have.length(1);
            expect(withFlag[0]).to.match(new RegExp(`ALLOW_STANDIN_L1_EDM=1 is refused on L1 chain ${l1ChainId}, a public Ethereum network`));
            const without = standIn(l1ChainId, l2ChainId, false);
            expect(without, `${l1ChainId} without`).to.have.length(1);
            expect(without[0]).to.match(/L1_EDM_ADDRESS is required: a stand-in EDM \(StandInL1EDM\) is never deployed on a public network/);
          }
        }
      });

      it("a private, non-local L1 (the rehearsal's anvil chain 7409): allowed only with the flag", function () {
        for (const l1ChainId of [7409, 12345]) {
          expect(B.standInL1EdmAllowed(l1ChainId, 7410, true)).to.equal(true);
          expect(standIn(l1ChainId, 7410, true)).to.deep.equal([]);
          expect(B.standInL1EdmAllowed(l1ChainId, 7410, false)).to.equal(false);
          expect(B.standInL1EdmAllowed(l1ChainId, 7410, undefined)).to.equal(false);
          expect(standIn(l1ChainId, 7410, false).join("\n")).to.match(/L1_EDM_ADDRESS is required: .*only a private rehearsal L1 may have one, with ALLOW_STANDIN_L1_EDM=1/);
        }
        // the flag lifts no other rail
        expect(B.bridgeRefusals({ ...edm, l1ChainId: 7409, l2ChainId: 7410, l1EdmGiven: false, allowStandInL1Edm: true, ledgerDecided: false }))
          .to.have.length(1);
      });

      it("local pairs (devnet 900 / 741, in-process 31337): allowed with or without the flag", function () {
        for (const [l1ChainId, l2ChainId] of [[900, 741], [31337, 31337], [741, 741]]) {
          for (const flag of [true, false]) {
            expect(B.standInL1EdmAllowed(l1ChainId, l2ChainId, flag)).to.equal(true);
            expect(standIn(l1ChainId, l2ChainId, flag)).to.deep.equal([]);
          }
        }
      });
    });

    it("a local chain paired with a public one is refused", function () {
      expect(B.bridgeRefusals({ ...l1edsd, l1ChainId: 900 }).join("\n")).to.match(/do not belong together/);
      expect(B.bridgeRefusals({ ...edm, l2ChainId: 741 }).join("\n")).to.match(/do not belong together/);
      // The devnet's L2 id as an L1, with another L2: not local.
      expect(B.isLocalPair(741, 7410)).to.equal(false);
    });
  });

  describe("deployL1EDSD", function () {
    const options = (f, extra = {}) => ({
      l1Signer: f.admin, l2Provider: ethers.provider, l1Bridge: f.addr.l1Bridge, l2Bridge: f.addr.l2Bridge, edsd: f.addr.edsd,
      guardian: f.guardian.address, adminDelay: 3600n, ...extra,
    });

    it("deploys, grants the guardian, verifies; the result bridges real EDSD both ways", async function () {
      const f = await loadFixture(deployBridgeFixture);
      const r = await B.deployL1EDSD(hre, options(f, { name: "USD Verified (bridged)", symbol: "USDvf" }));
      expect(r.checks.every((c) => c.ok)).to.equal(true);
      expect(r.pending).to.deep.equal([]);
      expect(r.remoteToken).to.equal(f.addr.edsd);
      const token = await ethers.getContractAt("L1EDSD", r.address);
      expect(await token.hasRole(await token.PAUSER_ROLE(), f.guardian.address)).to.equal(true);
      expect(await token.defaultAdminDelay()).to.equal(3600);

      await f.mintFree(f.alice, u(100));
      await f.edsd.connect(f.alice).approve(f.addr.l2Bridge, u(100));
      await f.l2Bridge.connect(f.alice).bridgeERC20(f.addr.edsd, r.address, u(100), GAS, "0x");
      await f.relayToL1(0);
      expect(await token.balanceOf(f.alice.address)).to.equal(u(100));
      await f.l1Bridge.connect(f.alice).bridgeERC20(r.address, f.addr.edsd, u(40), GAS, "0x");
      await f.relayToL2(0);
      expect(await f.edsd.balanceOf(f.alice.address)).to.equal(u(40));
      expect(await token.totalSupply()).to.equal(await f.l2Bridge.deposits(f.addr.edsd, r.address));
    });

    it("with an admin that is not the deployer: the guardian is granted, the hand-over is pending, the deployer ends with nothing", async function () {
      const f = await loadFixture(deployBridgeFixture);
      const deployer = f.admin.address;
      const r = await B.deployL1EDSD(hre, options(f, { admin: f.newAdmin.address }));
      expect(r.checks.every((c) => c.ok)).to.equal(true);
      const token = await ethers.getContractAt("L1EDSD", r.address);
      const PAUSER = await token.PAUSER_ROLE();
      const ADMIN = await token.DEFAULT_ADMIN_ROLE();
      // a pauser from the first block, whoever the admin is
      expect(await token.hasRole(PAUSER, f.guardian.address)).to.equal(true);
      expect(r.guardianTx).to.match(/^0x[0-9a-f]{64}$/);
      // the deployer is the first admin and has started the hand-over; it never held PAUSER_ROLE
      expect(await token.defaultAdmin()).to.equal(deployer);
      expect((await token.pendingDefaultAdmin())[0]).to.equal(f.newAdmin.address);
      expect(await token.hasRole(PAUSER, deployer)).to.equal(false);
      expect(r).to.include({ admin: deployer, pendingAdmin: f.newAdmin.address, guardian: f.guardian.address, deployer });
      expect(r.handoverTx).to.match(/^0x[0-9a-f]{64}$/);
      expect(r.pending).to.have.length(1);
      expect(r.pending[0]).to.contain("acceptDefaultAdminTransfer").and.to.contain(f.newAdmin.address);
      expect(r.pending.join("\n")).to.not.contain("grantRole");
      // the admin accepts after the delay: the deployer holds nothing at all
      await time.increase(3601);
      await token.connect(f.newAdmin).acceptDefaultAdminTransfer();
      expect(await token.defaultAdmin()).to.equal(f.newAdmin.address);
      expect(await token.hasRole(ADMIN, deployer)).to.equal(false);
      expect(await token.hasRole(PAUSER, deployer)).to.equal(false);
      expect(await token.hasRole(PAUSER, f.guardian.address)).to.equal(true);
      await token.connect(f.guardian).pause();
      await token.connect(f.newAdmin).unpause();
    });

    it("refuses before deploying, on a local chain too: no guardian, or the deployer as guardian with a hand-over", async function () {
      const f = await loadFixture(deployBridgeFixture);
      const block = await ethers.provider.getBlockNumber();
      await rejects(B.deployL1EDSD(hre, options(f, { guardian: undefined })), /GUARDIAN_ADDRESS is required: without a pauser/);
      await rejects(B.deployL1EDSD(hre, options(f, { admin: f.newAdmin.address, guardian: f.admin.address })), /GUARDIAN_ADDRESS is the L1 deployer/);
      expect(await ethers.provider.getBlockNumber()).to.equal(block);
      // without a hand-over the deployer may keep both (the devnet proof pauses and unpauses itself)
      const r = await B.deployL1EDSD(hre, options(f, { guardian: f.admin.address }));
      expect(r.pendingAdmin).to.equal(null);
    });

    it("the verification fails when L1EDSD has no pauser (the grant skipped), on every network", async function () {
      const f = await loadFixture(deployBridgeFixture);
      const F = await ethers.getContractFactory("L1EDSD", f.admin);
      // deployed as the old script did with a foreign admin: nobody granted PAUSER_ROLE
      const bare = await F.deploy(f.addr.l1Bridge, f.addr.edsd, "USD Verified (bridged)", "USDvf", f.admin.address, 3600);
      await bare.beginDefaultAdminTransfer(f.newAdmin.address);
      const expected = {
        l1Bridge: f.addr.l1Bridge, edsd: f.addr.edsd, admin: f.admin.address, pendingAdmin: f.newAdmin.address,
        adminDelay: 3600n, guardian: f.guardian.address, deployer: f.admin.address,
      };
      const failedOf = (checks) => checks.filter((c) => !c.ok).map((c) => c.name);
      expect(failedOf(await B.checkL1EDSD(bare, expected))).to.deep.equal(["guardian has PAUSER_ROLE"]);
      expect(failedOf(await B.checkL1EDSD(bare, { ...expected, guardian: null }))).to.deep.equal(["a guardian is named (L1EDSD must have a pauser)"]);
      // the error deployL1EDSD (and so deploy-l1-edsd.js, exit 1) raises on it
      const checks = await B.checkL1EDSD(bare, expected);
      expect(() => B.failIfAny(checks, "L1EDSD")).to.throw(/L1EDSD: verification failed — guardian has PAUSER_ROLE \(.* L1EDSD has no pauser\)/);
      // once granted it passes
      await bare.grantRole(await bare.PAUSER_ROLE(), f.guardian.address);
      expect(failedOf(await B.checkL1EDSD(bare, expected))).to.deep.equal([]);
    });

    it("refuses a bridge that is not paired with this L2, an address without code, and a token that is not EDSD", async function () {
      const f = await loadFixture(deployBridgeFixture);
      const lone = await (await ethers.getContractFactory("MockStandardBridge")).deploy(f.addr.l1Messenger);
      await lone.setOtherBridge(f.stranger.address);
      await rejects(B.deployL1EDSD(hre, options(f, { l1Bridge: await lone.getAddress() })), /otherBridge\(\) is .* expected the L2StandardBridge/);
      await rejects(B.deployL1EDSD(hre, options(f, { l1Bridge: f.stranger.address })), /has no code on L1/);
      await rejects(B.deployL1EDSD(hre, options(f, { l2Bridge: f.stranger.address })), /has no code on L2/);
      await rejects(B.deployL1EDSD(hre, options(f, { edsd: f.stranger.address })), /USDvf \(L2\) .* has no code/);
      await rejects(B.deployL1EDSD(hre, options(f, { edsd: f.addr.l1Edm })), /has 18 decimals, expected 6/);
      // A bridge-mintable token (here L1EDSD itself) would be burned by the L2 bridge, not escrowed.
      await rejects(B.deployL1EDSD(hre, options(f, { edsd: f.addr.l1Edsd })), /claims IOptimismMintableERC20/);
    });

    it("refuses while USDvf is closed (D-30), before anything is sent; deploys once the admin has opened it", async function () {
      const f = await loadFixture(deployBridgeFixture);
      // a USDvf as deployed: closed
      const closed = await (await ethers.getContractFactory("EDSD")).deploy(f.admin.address, 0);
      const closedAddr = await closed.getAddress();
      expect(await B.edsdTransfersOpen(ethers.provider, closedAddr)).to.equal(false);
      const block = await ethers.provider.getBlockNumber();
      await rejects(
        B.deployL1EDSD(hre, options(f, { edsd: closedAddr })),
        /refusing to deploy L1EDSD on L1 chain \d+: USDvf is closed \(D-30\): the admin must call openTransfers\(\) first/
      );
      expect(await ethers.provider.getBlockNumber()).to.equal(block);
      // the admin opens it (one-way): now L1EDSD can be deployed against it
      await closed.connect(f.admin).openTransfers();
      expect(await B.edsdTransfersOpen(ethers.provider, closedAddr)).to.equal(true);
      const r = await B.deployL1EDSD(hre, options(f, { edsd: closedAddr }));
      expect(r.checks.every((c) => c.ok)).to.equal(true);
      expect(r.remoteToken).to.equal(closedAddr);
      // a token that answers no transfersOpen() is not USDvf
      await rejects(B.edsdTransfersOpen(ethers.provider, f.addr.l1Edm), /answers no transfersOpen\(\): it is not USDvf as decided in D-30/);
    });
  });

  describe("deployEdmBridge", function () {
    const options = (f, extra = {}) => ({
      l1Signer: f.admin, l2Signer: f.admin, l1Bridge: f.addr.l1Bridge, l2Bridge: f.addr.l2Bridge, l1Edm: f.addr.l1Edm, ...extra,
    });

    it("deploys ledger and token, wires them, and the pair bridges, burns and reports", async function () {
      const f = await loadFixture(deployBridgeFixture);
      const r = await B.deployEdmBridge(hre, options(f));
      expect(r.checks.every((c) => c.ok)).to.equal(true);
      expect(r.l2Edm.name).to.equal(await f.l1Edm.name()); // defaults to the L1 token's
      expect(r.l1Edm.standIn).to.equal(false);
      expect(r.l1Edm.hasBurnSelector).to.equal(false); // the stand-in has no burn
      const token = await ethers.getContractAt("L2EDM", r.l2Edm.address);
      const ledger = await ethers.getContractAt("L1EDMBurnLedger", r.ledger.address);

      await f.l1Edm.connect(f.admin).approve(f.addr.l1Bridge, e(1000));
      await f.l1Bridge.connect(f.admin).bridgeERC20To(f.addr.l1Edm, r.l2Edm.address, f.alice.address, e(1000), GAS, "0x");
      await f.relayToL2(0);
      await token.connect(f.alice)["burn(uint256)"](e(400));
      await token.reportBurned(400_000);
      await f.relayToL1(0);
      expect(await ledger.burnedOnL2()).to.equal(e(400));
      expect(await token.totalSupply()).to.equal(e(600));
    });

    it("without L1_EDM_ADDRESS a stand-in is deployed (local chains); EDM_BURN_LEDGER=0 leaves the ledger out", async function () {
      const f = await loadFixture(deployBridgeFixture);
      const r = await B.deployEdmBridge(hre, options(f, { l1Edm: undefined, withLedger: false, name: "EDMA", symbol: "EDM" }));
      expect(r.l1Edm.standIn).to.equal(true);
      expect(r.ledger).to.equal(null);
      const token = await ethers.getContractAt("L2EDM", r.l2Edm.address);
      expect(await token.BURN_LEDGER()).to.equal(ethers.ZeroAddress);
      expect(await token.remoteToken()).to.equal(r.l1Edm.address);
    });

    describe("a stand-in L1 EDM off the local chains (chain ids faked; everything else is the in-process chain)", function () {
      const providerOnChain = (chainId) => new Proxy(ethers.provider, {
        get(target, prop) {
          if (prop === "getNetwork") return async () => ({ chainId: BigInt(chainId), name: "fake" });
          const value = target[prop];
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const signerOnChain = (signer, chainId) => {
        const provider = providerOnChain(chainId);
        return new Proxy(signer, { get: (t, p, receiver) => (p === "provider" ? provider : Reflect.get(t, p, receiver)) });
      };
      const publicOptions = (f, l1ChainId, extra = {}) => options(f, {
        l1Signer: signerOnChain(f.admin, l1ChainId), l2Signer: signerOnChain(f.admin, 7410), l1Edm: undefined,
        name: "EDMA", symbol: "EDM", withLedger: true, keys: { l1KeyGiven: true, l2KeyGiven: true }, ...extra,
      });

      it("a private rehearsal L1 (7409) with ALLOW_STANDIN_L1_EDM: the stand-in is deployed and the pair verified", async function () {
        const f = await loadFixture(deployBridgeFixture);
        const r = await B.deployEdmBridge(hre, publicOptions(f, 7409, { allowStandInL1Edm: true }));
        expect(r).to.include({ l1ChainId: 7409, l2ChainId: 7410 });
        expect(r.l1Edm.standIn).to.equal(true);
        expect(r.checks.every((c) => c.ok)).to.equal(true);
        const standIn = await ethers.getContractAt("StandInL1EDM", r.l1Edm.address);
        expect(await standIn.balanceOf(f.admin.address)).to.equal(e(500_000_000));
      });

      it("refused before anything is sent: 7409 without the flag, and every public L1 even with it", async function () {
        const f = await loadFixture(deployBridgeFixture);
        const block = await ethers.provider.getBlockNumber();
        await rejects(B.deployEdmBridge(hre, publicOptions(f, 7409)), /L1_EDM_ADDRESS is required: .*ALLOW_STANDIN_L1_EDM=1/);
        for (const l1ChainId of B.PUBLIC_L1_CHAIN_IDS) {
          await rejects(
            B.deployEdmBridge(hre, publicOptions(f, l1ChainId, { allowStandInL1Edm: true })),
            new RegExp(`ALLOW_STANDIN_L1_EDM=1 is refused on L1 chain ${l1ChainId}, a public Ethereum network`)
          );
        }
        expect(await ethers.provider.getBlockNumber()).to.equal(block);
        // with the real EDM given, the same public L1 is accepted
        const r = await B.deployEdmBridge(hre, publicOptions(f, 11155111, { l1Edm: f.addr.l1Edm }));
        expect(r.l1Edm.standIn).to.equal(false);
      });
    });

    it("detects a burn(uint256) function on the L1 token (for the owner's choice of option)", async function () {
      const f = await loadFixture(deployBridgeFixture);
      const burnable = await (await ethers.getContractFactory("MockBurnableEDM")).deploy();
      expect(await B.hasBurnSelector(ethers.provider, await burnable.getAddress())).to.equal(true);
      expect(await B.hasBurnSelector(ethers.provider, f.addr.l1Edm)).to.equal(false);
    });

    it("refuses an L1 token with the wrong decimals or one that is itself bridge-mintable", async function () {
      const f = await loadFixture(deployBridgeFixture);
      await rejects(B.deployEdmBridge(hre, options(f, { l1Edm: f.addr.edsd })), /has 6 decimals, expected 18/);
      await rejects(B.deployEdmBridge(hre, options(f, { l1Edm: f.addr.l2Edm })), /claims to be bridge-mintable/);
      await rejects(B.deployEdmBridge(hre, options(f, { l1Edm: f.stranger.address })), /has no code/);
    });
  });

  describe("one code path for the standalone scripts and the main deployment", function () {
    it("deploy-edm.js / deploy-l1-edsd.js and script/lib/deploy.js call the same functions of this library", function () {
      const fs = require("fs");
      const path = require("path");
      const dir = path.resolve(__dirname, "../../script");
      const src = (f) => fs.readFileSync(path.join(dir, f), "utf8");
      expect(src("bridge/deploy-edm.js")).to.match(/require\("\.\/lib"\)[\s\S]*B\.deployEdmBridge\(/);
      expect(src("bridge/deploy-l1-edsd.js")).to.match(/require\("\.\/lib"\)[\s\S]*B\.deployL1EDSD\(/);
      if (!fs.existsSync(path.join(dir, "lib/deploy.js"))) this.skip();
      const deploy = src("lib/deploy.js");
      expect(deploy).to.match(/require\("\.\.\/bridge\/lib"\)/);
      expect(deploy).to.match(/B\.deployEdmBridge\(/);
      expect(deploy).to.match(/B\.deployL1EDSD\(/);
      expect(src("lib/bridge.js")).to.match(/B\.bridgeRefusals\(/);
      // the standalone scripts' default dev key is not one the demo uses (#17 is its recipient)
      expect(B.DEFAULT_DEV_INDEX).to.not.equal(require("../../script/lib/demo").RECIPIENT_INDEX);
    });
  });

  describe("optionsFromEnv", function () {
    it("requires the L1 RPC and the L1 bridge, and validates addresses and numbers", async function () {
      await rejects(B.optionsFromEnv(hre, {}), /EDMA_L1_RPC_URL is required/);
      await rejects(B.optionsFromEnv(hre, { EDMA_L1_RPC_URL: "http://127.0.0.1:1" }), /L1_STANDARD_BRIDGE is required/);
      expect(() => B.addressOption("0x1234", "X")).to.throw(/not a valid address/);
      expect(() => B.addressOption(ethers.ZeroAddress, "X")).to.throw(/zero address/);
      expect(B.devWallet(0).address).to.equal("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
      expect(B.devWallet(B.DEFAULT_DEV_INDEX).address).to.equal("0x87BdCE72c06C21cd96219BD8521bDF1F42C78b5e");
    });

    it("ALLOW_STANDIN_L1_EDM: only 1, and never together with L1_EDM_ADDRESS (checked before any chain is read)", async function () {
      const base = { EDMA_L1_RPC_URL: "http://127.0.0.1:1", L1_STANDARD_BRIDGE: "0xE37a5595976d66102d0401cecf685713116d1023" };
      await rejects(B.optionsFromEnv(hre, { ...base, ALLOW_STANDIN_L1_EDM: "yes" }), /ALLOW_STANDIN_L1_EDM must be 1/);
      await rejects(
        B.optionsFromEnv(hre, { ...base, ALLOW_STANDIN_L1_EDM: "1", L1_EDM_ADDRESS: "0x0000000000000000000000000000000000000ed1" }),
        /ALLOW_STANDIN_L1_EDM=1 and L1_EDM_ADDRESS exclude each other/
      );
    });
  });

  describe("the standalone scripts", function () {
    it("deploy-l1-edsd.js has no grant logic of its own and no 'admin must grant' to-do; deploy-edm.js forwards the stand-in flag", function () {
      const fs = require("fs");
      const path = require("path");
      const src = (f) => fs.readFileSync(path.resolve(__dirname, "../../script/bridge", f), "utf8");
      const l1edsd = src("deploy-l1-edsd.js");
      expect(l1edsd).to.not.match(/grantRole|beginDefaultAdminTransfer/);
      expect(src("lib.js")).to.not.match(/must call L1EDSD\.grantRole/);
      expect(src("deploy-edm.js")).to.match(/allowStandInL1Edm: o\.allowStandInL1Edm/);
    });

    it("deploy-l1-edsd.js refuses while USDvf is closed (D-30) before calling deployL1EDSD, which checks it again", function () {
      const fs = require("fs");
      const path = require("path");
      const src = (f) => fs.readFileSync(path.resolve(__dirname, "../../script/bridge", f), "utf8");
      const l1edsd = src("deploy-l1-edsd.js");
      const check = l1edsd.indexOf("B.edsdTransfersOpen(o.l2Provider, edsd)");
      expect(check).to.be.greaterThan(0);
      expect(check).to.be.lessThan(l1edsd.indexOf("B.deployL1EDSD("));
      expect(l1edsd).to.include("USDvf is closed (D-30): the admin must call openTransfers() first");
      expect(src("lib.js")).to.match(/edsdTransfersOpen\(o\.l2Provider, o\.edsd\)[\s\S]*USDvf is closed \(D-30\): the admin must call openTransfers\(\) first/);
    });
  });
});
