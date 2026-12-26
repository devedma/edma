// @edma/sdk against real contracts in the Hardhat network: the bridge tokens.
//   EdsdBridgeClient  EDSD (real) ↔ L1EDSD through two MockStandardBridges and two
//                     MockCrossDomainMessengers (src/bridge/test, src/export/test: ports of the OP
//                     Stack code paths). Every client-side refusal is checked against what the
//                     chain does when the transfer is sent anyway (`skipChecks`): the revert it
//                     predicts, or the failed message on the other side it predicts.
//   EdmClient         L2EDM + L1EDMBurnLedger: burn, counters, reportBurned with the gas floor
//                     read from chain, the ledger, the cross-chain consistency check.
//   withdrawalStatus  hashes against withdrawals a real devnet hashed on-chain
//                     (fixtures/devnet-withdrawals.json); the stage logic against a scripted
//                     October-2024 portal, and the refusal to guess on a newer one.
//   fromDeployment    every client, and the error naming a missing key.
// Hardhat runs one chain: "L1" and "L2" are two sets of contracts on it, so both runners of a
// client are the same signer or provider.
const { expect } = require("chai");
const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const sdk = require("./_sdk");

const { EdsdBridgeClient, EdmClient, BridgeRefusedError } = sdk;
const id = (s) => ethers.id(s);
const u = (n) => ethers.parseUnits(String(n), 6);
const e18 = (n) => ethers.parseUnits(String(n), 18);
const RELAY_GAS = 3_000_000;
const ADMIN_DELAY = 86400;

async function revertOf(fn) {
  try {
    await fn();
  } catch (e) {
    expect(e, String(e)).to.be.instanceOf(sdk.EdmaRevertError);
    return e;
  }
  throw new Error("expected a revert");
}

async function refusalOf(fn) {
  try {
    await fn();
  } catch (e) {
    expect(e, String(e)).to.be.instanceOf(BridgeRefusedError);
    return e;
  }
  throw new Error("expected a refusal");
}

/** What `from` calling `data` on `to` reverts with, decoded by the SDK (null: it does not revert). */
async function callRevert(from, to, data) {
  try {
    await ethers.provider.call({ from, to, data });
    return null;
  } catch (e) {
    return sdk.decodeError(e);
  }
}

/**
 * Two messengers, two bridges, the real EDSD, L1EDSD, a stand-in L1 EDM, the ledger and L2EDM.
 * Bridging USDvf is open-mode behaviour: transfers are opened (D-30) unless `closed`, in which
 * case only alice and bob are admitted as participants.
 */
async function deployBridges({ closed = false } = {}) {
  const [admin, guardian, minter, alice, bob, carol, stranger] = await ethers.getSigners();
  const deploy = async (name, ...args) => {
    const c = await (await ethers.getContractFactory(name)).deploy(...args);
    await c.waitForDeployment();
    return c;
  };
  const l1Messenger = await deploy("MockCrossDomainMessenger");
  const l2Messenger = await deploy("MockCrossDomainMessenger");
  await l1Messenger.setOther(await l2Messenger.getAddress());
  await l2Messenger.setOther(await l1Messenger.getAddress());
  const l1Bridge = await deploy("MockStandardBridge", await l1Messenger.getAddress());
  const l2Bridge = await deploy("MockStandardBridge", await l2Messenger.getAddress());
  await l1Bridge.setOtherBridge(await l2Bridge.getAddress());
  await l2Bridge.setOtherBridge(await l1Bridge.getAddress());

  const edsd = await deploy("EDSD", admin.address, 0);
  await edsd.connect(admin).grantRole(await edsd.CONTROLLER_ROLE(), minter.address);
  await edsd.connect(admin).grantRole(await edsd.PAUSER_ROLE(), guardian.address);
  if (closed) await edsd.connect(admin).admitParticipants([alice.address, bob.address]);
  else await edsd.connect(admin).openTransfers();
  const l1Edsd = await deploy("L1EDSD", await l1Bridge.getAddress(), await edsd.getAddress(), "USD Verified (bridged)", "USDvf", admin.address, ADMIN_DELAY);
  await l1Edsd.connect(admin).grantRole(await l1Edsd.PAUSER_ROLE(), guardian.address);

  const l1Edm = await deploy("StandInL1EDM", e18(500_000_000));
  const ledger = await deploy("L1EDMBurnLedger", await l1Messenger.getAddress(), await l1Bridge.getAddress(), await l1Edm.getAddress());
  const l2Edm = await deploy("L2EDM", await l2Bridge.getAddress(), await l1Edm.getAddress(), await l2Messenger.getAddress(), await ledger.getAddress(), "EDMA", "EDM");
  await ledger.setL2Token(await l2Edm.getAddress());
  const caller = await deploy("BridgeCaller");

  const f = {
    admin, guardian, minter, alice, bob, carol, stranger,
    l1Messenger, l2Messenger, l1Bridge, l2Bridge, edsd, l1Edsd, l1Edm, ledger, l2Edm, caller,
  };
  f.addr = {};
  for (const k of ["l1Messenger", "l2Messenger", "l1Bridge", "l2Bridge", "edsd", "l1Edsd", "l1Edm", "ledger", "l2Edm", "caller"]) {
    f.addr[k] = await f[k].getAddress();
  }
  let lockSeq = 0;
  f.mintLocked = async (holder, amount) => {
    const lockId = id(`lock:${++lockSeq}`);
    await edsd.connect(minter).mintLocked(holder.address ?? holder, lockId, amount, id("payment"));
    return lockId;
  };
  f.mintFree = async (holder, amount) => edsd.connect(minter).release(await f.mintLocked(holder, amount), [], []);
  f.lastSent = async (messenger) => (await messenger.sentCount()) - 1n;
  f.relayToL1 = (index) => l1Messenger.connect(stranger).relayMessage(index, { gasLimit: RELAY_GAS });
  f.relayToL2 = (index) => l2Messenger.connect(stranger).relayMessage(index, { gasLimit: RELAY_GAS });
  // alice: 1,000 free + 500 locked EDSD; bob: 300 free EDSD (nothing locked).
  await f.mintFree(alice, u(1000));
  await f.mintLocked(alice, u(500));
  await f.mintFree(bob, u(300));
  // alice: 10,000 EDM on L2, deposited from L1.
  await l1Edm.connect(admin).transfer(alice.address, e18(50_000));
  await l1Edm.connect(alice).approve(f.addr.l1Bridge, e18(10_000));
  await l1Bridge.connect(alice).bridgeERC20To(f.addr.l1Edm, f.addr.l2Edm, alice.address, e18(10_000), 200_000, "0x");
  await f.relayToL2(await f.lastSent(l1Messenger));
  return f;
}

const deployOpenBridges = () => deployBridges();
const deployClosedBridges = () => deployBridges({ closed: true });

describe("SDK bridge tokens: EdsdBridgeClient, EdmClient, withdrawalStatus", function () {
  let f;
  const addresses = () => ({ edsd: f.addr.edsd, l1Edsd: f.addr.l1Edsd, l2Bridge: f.addr.l2Bridge, l1Bridge: f.addr.l1Bridge });
  const edsdAs = (signer, extra = {}) => new EdsdBridgeClient({ ...addresses(), ...extra }, { l2: signer, l1: signer });
  const edmAs = (signer, ledger = true) =>
    new EdmClient({ l2Edm: f.addr.l2Edm, ...(ledger ? { ledger: f.addr.ledger } : {}) }, { l2: signer, l1: signer });

  beforeEach(async function () {
    f = await loadFixture(deployOpenBridges);
  });

  describe("EdsdBridgeClient", function () {
    it("views equal the contracts'; escrow and L1 supply: equal → in transit → equal", async function () {
      const reader = new EdsdBridgeClient(addresses(), { l2: ethers.provider, l1: ethers.provider });
      expect(await reader.escrow()).to.equal(0n);
      expect(await reader.supplyCheck()).to.include({ status: "equal", ok: true, escrow: 0n, l1Supply: 0n, difference: 0n });
      expect(await reader.freeBalanceOf(f.alice.address)).to.equal(await f.edsd.freeBalanceOf(f.alice.address));
      expect(await reader.freeBalanceOf(f.alice.address)).to.equal(u(1000));
      expect(await reader.l1BridgeAddress()).to.equal(f.addr.l1Bridge);
      // The L1 bridge is read from L1EDSD.BRIDGE() when not given.
      const noL1Bridge = new EdsdBridgeClient({ edsd: f.addr.edsd, l1Edsd: f.addr.l1Edsd, l2Bridge: f.addr.l2Bridge }, { l2: ethers.provider, l1: ethers.provider });
      expect(await noL1Bridge.l1BridgeAddress()).to.equal(await f.l1Edsd.BRIDGE());

      const out = await edsdAs(f.alice).bridgeToL1(u(400));
      expect(out).to.include({ from: f.alice.address, to: f.alice.address, amount: u(400) });
      expect(out.approveTxHash).to.match(/^0x[0-9a-f]{64}$/);
      expect(out.withdrawals).to.deep.equal([]); // the mock messenger passes no MessagePassed
      expect(out.events.map((e) => `${e.contract}.${e.name}`)).to.deep.equal([
        "EDSD.Transfer", "StandardBridge.ERC20BridgeInitiated", "CrossDomainMessenger.SentMessage",
      ]);
      const initiated = sdk.findEvent(out.events, "ERC20BridgeInitiated");
      expect(initiated.args).to.deep.equal({
        localToken: f.addr.edsd, remoteToken: f.addr.l1Edsd, from: f.alice.address, to: f.alice.address, amount: u(400), extraData: "0x",
      });
      // bridgeERC20 (no recipient given), with the default gas limit of the README
      const sent = await f.l2Messenger.sentMessage(await f.lastSent(f.l2Messenger));
      expect(sent.minGasLimit).to.equal(BigInt(sdk.DEFAULT_BRIDGE_GAS_LIMIT));
      expect(sdk.DEFAULT_BRIDGE_GAS_LIMIT).to.equal(450_000); // L2 → L1, sized for Amsterdam (D-27)
      expect(sdk.DEFAULT_DEPOSIT_GAS_LIMIT).to.equal(200_000); // L1 → L2

      expect(await reader.escrow()).to.equal(await f.l2Bridge.deposits(f.addr.edsd, f.addr.l1Edsd));
      const transit = await reader.supplyCheck();
      expect(transit).to.include({ status: "in-transit", ok: true, escrow: u(400), l1Supply: 0n, difference: u(400) });
      expect(transit.explanation).to.contain("400.0 USDvf is escrowed on L2 without L1EDSD");

      const relay = await (await f.relayToL1(await f.lastSent(f.l2Messenger))).wait();
      const events = reader.decodeEvents(relay);
      expect(events.map((e) => `${e.contract}.${e.name}`)).to.include.members(["L1EDSD.Transfer", "L1EDSD.Mint", "StandardBridge.ERC20BridgeFinalized"]);
      expect(sdk.findEvent(events, "Mint", "L1EDSD").args).to.deep.equal({ account: f.alice.address, amount: u(400) });
      expect(await reader.l1BalanceOf(f.alice.address)).to.equal(u(400));
      expect(await reader.l1TotalSupply()).to.equal(await f.l1Edsd.totalSupply());
      expect(await reader.supplyCheck()).to.include({ status: "equal", ok: true, escrow: u(400), l1Supply: u(400) });

      // To another recipient (bridgeERC20To), with an allowance already in place: no approval sent.
      await f.edsd.connect(f.alice).approve(f.addr.l2Bridge, u(50));
      const to = await edsdAs(f.alice).bridgeToL1(u(50), { to: f.carol.address, minGasLimit: 250_000 });
      expect(to.approveTxHash).to.equal(null);
      expect(sdk.findEvent(to.events, "ERC20BridgeInitiated").args.to).to.equal(f.carol.address);
      expect((await f.l2Messenger.sentMessage(await f.lastSent(f.l2Messenger))).minGasLimit).to.equal(250_000n);
      await f.relayToL1(await f.lastSent(f.l2Messenger));
      expect(await f.l1Edsd.balanceOf(f.carol.address)).to.equal(u(50));

      // Back to L2: no approval, the L1 bridge burns.
      const back = await edsdAs(f.alice).bridgeToL2(u(150));
      expect(back.events.map((e) => `${e.contract}.${e.name}`)).to.deep.equal([
        "L1EDSD.Transfer", "L1EDSD.Burn", "StandardBridge.ERC20BridgeInitiated", "CrossDomainMessenger.SentMessage",
      ]);
      expect(await reader.supplyCheck()).to.include({ status: "in-transit", escrow: u(450), l1Supply: u(300), difference: u(150) });
      await f.relayToL2(await f.lastSent(f.l1Messenger));
      expect(await reader.supplyCheck()).to.include({ status: "equal", escrow: u(300), l1Supply: u(300) });
      expect(await f.edsd.freeBalanceOf(f.alice.address)).to.equal(u(1000 - 450 + 150));
    });

    it("more than the FREE balance is refused (InsufficientFreeBalance / ERC20InsufficientBalance), as the chain reverts", async function () {
      const check = await edsdAs(f.alice).checkBridgeToL1(u(1001));
      expect(check).to.include({ ok: false, errorName: "InsufficientFreeBalance", from: f.alice.address });
      expect(check.reason).to.contain("1000.0 free USDvf (500.0 more is locked and cannot be bridged)");
      const refused = await refusalOf(() => edsdAs(f.alice).bridgeToL1(u(1001)));
      expect(refused.errorName).to.equal("InsufficientFreeBalance");
      expect(refused.preflight).to.deep.equal(check);
      const real = await revertOf(() => edsdAs(f.alice).bridgeToL1(u(1001), { skipChecks: true }));
      expect(real.errorName).to.equal("InsufficientFreeBalance");
      expect(real.errorArgs).to.deep.equal({ holder: f.alice.address, free: u(1000), needed: u(1001) });
      // Exactly the free balance passes.
      expect((await edsdAs(f.alice).checkBridgeToL1(u(1000))).ok).to.equal(true);

      // Nothing locked: OpenZeppelin's error.
      const bob = await edsdAs(f.bob).checkBridgeToL1(u(301));
      expect(bob.errorName).to.equal("ERC20InsufficientBalance");
      expect((await revertOf(() => edsdAs(f.bob).bridgeToL1(u(301), { skipChecks: true }))).errorName).to.equal("ERC20InsufficientBalance");
      // A read-only client checks for an address it is told.
      const reader = new EdsdBridgeClient(addresses(), { l2: ethers.provider, l1: ethers.provider });
      expect(await reader.checkBridgeToL1(u(301), { from: f.bob.address })).to.deep.equal(bob);
      await expect(reader.bridgeToL1(u(1))).to.be.rejectedWith("needs a signer");
    });

    it("EDSD paused: refused (EnforcedPause), as the chain reverts; L1EDSD paused: a warning out, a refusal back", async function () {
      await f.edsd.connect(f.guardian).pause();
      const check = await edsdAs(f.alice).checkBridgeToL1(u(10));
      expect(check).to.include({ ok: false, errorName: "EnforcedPause" });
      expect((await revertOf(() => edsdAs(f.alice).bridgeToL1(u(10), { skipChecks: true }))).errorName).to.equal("EnforcedPause");
      await f.edsd.connect(f.admin).unpause();

      // L1EDSD paused: bridging out still works on L2, the mint on L1 fails and is replayed after the unpause.
      await f.l1Edsd.connect(f.guardian).pause();
      const out = await edsdAs(f.alice).checkBridgeToL1(u(10));
      expect(out.ok).to.equal(true);
      expect(out.warnings).to.have.length(1);
      expect(out.warnings[0]).to.contain("L1EDSD is paused");
      await edsdAs(f.alice).bridgeToL1(u(10));
      const index = await f.lastSent(f.l2Messenger);
      expect(await callRevert(f.addr.l1Bridge, f.addr.l1Edsd, f.l1Edsd.interface.encodeFunctionData("mint", [f.alice.address, u(10)])))
        .to.include({ name: "EnforcedPause" }); // what the mint inside the relay reverts with
      await f.relayToL1(index);
      expect(await f.l1Messenger.failedMessages(index)).to.equal(true);
      expect((await edsdAs(f.alice).supplyCheck())).to.include({ status: "in-transit", difference: u(10) });

      // The return leg is refused while L1EDSD is paused (the burn reverts).
      await f.l1Edsd.connect(f.admin).unpause();
      await f.relayToL1(index); // replay
      expect(await f.l1Messenger.successfulMessages(index)).to.equal(true);
      await f.l1Edsd.connect(f.guardian).pause();
      const back = await edsdAs(f.alice).checkBridgeToL2(u(5));
      expect(back).to.include({ ok: false, errorName: "EnforcedPause" });
      expect(back.reason).to.contain("L1EDSD is paused");
      expect((await revertOf(() => edsdAs(f.alice).bridgeToL2(u(5), { skipChecks: true }))).errorName).to.equal("EnforcedPause");
      await f.l1Edsd.connect(f.admin).unpause();
      // EDSD paused while bridging back: a warning (the release on L2 fails and is replayable).
      await f.edsd.connect(f.guardian).pause();
      const warned = await edsdAs(f.alice).checkBridgeToL2(u(5));
      expect(warned.ok).to.equal(true);
      expect(warned.warnings[0]).to.contain("USDvf is paused on L2");
      // More L1EDSD than held.
      await f.edsd.connect(f.admin).unpause();
      const tooMuch = await edsdAs(f.alice).checkBridgeToL2(u(11));
      expect(tooMuch).to.include({ ok: false, errorName: "ERC20InsufficientBalance" });
      expect((await revertOf(() => edsdAs(f.alice).bridgeToL2(u(11), { skipChecks: true }))).errorName).to.equal("ERC20InsufficientBalance");
    });

    it("a wrong remote token is refused: sent anyway, the EDSD is escrowed under another pair and never minted", async function () {
      // Another token "on L1" that is a mintable token paired with something else.
      const other = await (await ethers.getContractFactory("L1EDSD")).deploy(
        f.addr.l1Bridge, f.addr.l2Edm, "Other", "OTH", f.admin.address, ADMIN_DELAY
      );
      const wrong = edsdAs(f.alice, { l1Edsd: await other.getAddress() });
      const check = await wrong.checkBridgeToL1(u(10));
      expect(check).to.include({ ok: false, errorName: "WrongRemoteToken" });
      expect(check.reason).to.contain(`is paired with ${f.addr.l2Edm}, not with USDvf ${f.addr.edsd}`);
      // A plain ERC-20 (no OptimismMintableERC20) and an address without code are refused too.
      expect((await edsdAs(f.alice, { l1Edsd: f.addr.l1Edm }).checkBridgeToL1(u(10))).reason).to.contain("not an OptimismMintableERC20");
      expect((await edsdAs(f.alice, { l1Edsd: f.stranger.address }).checkBridgeToL1(u(10))).reason).to.contain("has no code on L1");
      // Without an L1 runner the pair cannot be checked: refused until skipChecks.
      const blind = new EdsdBridgeClient(addresses(), { l2: f.alice });
      expect((await blind.checkBridgeToL1(u(10))).errorName).to.equal("RemoteTokenNotVerified");
      await expect(blind.l1TotalSupply()).to.be.rejectedWith("needs the L1 (Ethereum) runner");

      // Sent anyway: L2 accepts it (the bridge does not check a native token's remote) …
      await wrong.bridgeToL1(u(10), { skipChecks: true });
      expect(await f.l2Bridge.deposits(f.addr.edsd, await other.getAddress())).to.equal(u(10));
      // … and the L1 side refuses the pair for good: the message fails at every relay.
      const index = await f.lastSent(f.l2Messenger);
      await f.relayToL1(index);
      expect(await f.l1Messenger.failedMessages(index)).to.equal(true);
      await expect(f.relayToL1(index)).to.not.be.reverted; // a replay is accepted and fails again
      expect(await f.l1Messenger.successfulMessages(index)).to.equal(false);
      expect(await other.totalSupply()).to.equal(0n);

      // The return leg with a token paired elsewhere: the L1 bridge itself reverts with the string the client names.
      await f.relayToL2(0n).catch(() => {}); // nothing to do; keeps indices stable
      const back = await wrong.checkBridgeToL2(u(1));
      expect(back.errorName).to.equal("Error");
      expect(back.reason).to.contain("wrong remote token for Optimism Mintable ERC20 local token");
      const real = await revertOf(() => wrong.bridgeToL2(0n, { skipChecks: true }));
      expect(real.errorName).to.equal("Error");
      expect(real.errorArgs.message).to.equal("StandardBridge: wrong remote token for Optimism Mintable ERC20 local token");
    });

    it("unsafe recipients are refused: zero, the EDSD contract, the token and bridge contracts — and what happens if sent anyway", async function () {
      const client = edsdAs(f.alice);
      for (const [to, text] of [
        [ethers.ZeroAddress, "zero address"],
        [f.addr.edsd, "EDSD contract"],
        [f.addr.l1Edsd, "L1EDSD contract"],
        [f.addr.l1Bridge, "L1StandardBridge"],
        [f.addr.l2Bridge, "L2StandardBridge"],
      ]) {
        const out = await client.checkBridgeToL1(u(1), { to });
        expect(out, to).to.include({ ok: false, errorName: "UnsafeRecipient" });
        expect(out.reason, to).to.contain(text);
        const back = await client.checkBridgeToL2(u(1), { to });
        expect(back, to).to.include({ ok: false, errorName: "UnsafeRecipient" });
      }
      // L2 → L1 to zero, sent anyway: the mint on L1 reverts (ERC20InvalidReceiver), the message fails for good.
      expect(await callRevert(f.addr.l1Bridge, f.addr.l1Edsd, f.l1Edsd.interface.encodeFunctionData("mint", [ethers.ZeroAddress, u(5)])))
        .to.include({ name: "ERC20InvalidReceiver" });
      await client.bridgeToL1(u(5), { to: ethers.ZeroAddress, skipChecks: true });
      const out = await f.lastSent(f.l2Messenger);
      await f.relayToL1(out);
      expect(await f.l1Messenger.failedMessages(out)).to.equal(true);
      expect(await client.supplyCheck()).to.include({ status: "in-transit", difference: u(5) });

      // L1 → L2 to the EDSD contract, sent anyway: the L1EDSD is burned, the release on L2 reverts (InvalidRecipient) for good.
      await client.bridgeToL1(u(20));
      await f.relayToL1(await f.lastSent(f.l2Messenger));
      expect(await callRevert(f.addr.l2Bridge, f.addr.edsd, f.edsd.interface.encodeFunctionData("transfer", [f.addr.edsd, u(7)])))
        .to.include({ name: "InvalidRecipient" });
      expect(await callRevert(f.addr.l2Bridge, f.addr.edsd, f.edsd.interface.encodeFunctionData("transfer", [ethers.ZeroAddress, u(7)])))
        .to.include({ name: "ERC20InvalidReceiver" });
      const refused = await refusalOf(() => client.bridgeToL2(u(7), { to: f.addr.edsd }));
      expect(refused.reason ?? refused.preflight.reason).to.contain("InvalidRecipient");
      await client.bridgeToL2(u(7), { to: f.addr.edsd, skipChecks: true });
      const back = await f.lastSent(f.l1Messenger);
      await f.relayToL2(back);
      expect(await f.l2Messenger.failedMessages(back)).to.equal(true);
      expect(await f.l1Edsd.balanceOf(f.alice.address)).to.equal(u(13)); // burned on L1, never released on L2
    });

    it("bridgeERC20 from a contract is refused (onlyEOA), as the bridge reverts; with a recipient it is bridgeERC20To", async function () {
      const reader = new EdsdBridgeClient(addresses(), { l2: ethers.provider, l1: ethers.provider });
      const check = await reader.checkBridgeToL1(0n, { from: f.addr.caller });
      expect(check).to.include({ ok: false, errorName: "Error" });
      expect(check.reason).to.contain("StandardBridge: function can only be called from an EOA");
      const data = f.l2Bridge.interface.encodeFunctionData("bridgeERC20", [f.addr.edsd, f.addr.l1Edsd, 0n, 200_000, "0x"]);
      await expect(f.caller.call(f.addr.l2Bridge, data)).to.be.revertedWith("StandardBridge: function can only be called from an EOA");
      // With a recipient the contract may bridge (bridgeERC20To has no onlyEOA).
      expect((await reader.checkBridgeToL1(0n, { from: f.addr.caller, to: f.bob.address })).ok).to.equal(true);
      const dataTo = f.l2Bridge.interface.encodeFunctionData("bridgeERC20To", [f.addr.edsd, f.addr.l1Edsd, f.bob.address, 0n, 200_000, "0x"]);
      await expect(f.caller.call(f.addr.l2Bridge, dataTo)).to.not.be.reverted;
      // The L1 side the same way.
      expect((await reader.checkBridgeToL2(0n, { from: f.addr.caller })).errorName).to.equal("Error");
    });
  });

  describe("EdmClient", function () {
    it("balances and counters equal the contract's; burn and burnFrom destroy for good (PermanentBurn)", async function () {
      const reader = edmAs(ethers.provider);
      const c = await reader.counters();
      expect(c).to.deep.equal({
        totalSupply: await f.l2Edm.totalSupply(), totalBurned: await f.l2Edm.totalBurned(),
        totalBridgedIn: await f.l2Edm.totalBridgedIn(), totalBridgedOut: await f.l2Edm.totalBridgedOut(),
        lastReportedBurned: await f.l2Edm.lastReportedBurned(),
      });
      expect(c).to.include({ totalSupply: e18(10_000), totalBridgedIn: e18(10_000), totalBurned: 0n });
      expect(await reader.balanceOf(f.alice.address)).to.equal(e18(10_000));

      const burned = await edmAs(f.alice).burn(e18(400));
      expect(burned).to.include({ account: f.alice.address, amount: e18(400), totalBurned: e18(400) });
      expect(burned.events.map((e) => `${e.contract}.${e.name}`)).to.deep.equal(["L2EDM.Transfer", "L2EDM.PermanentBurn"]);
      expect(sdk.findEvent(burned.events, "PermanentBurn").args).to.deep.equal({
        account: f.alice.address, operator: f.alice.address, amount: e18(400), totalBurned: e18(400),
      });
      await f.l2Edm.connect(f.alice).approve(f.bob.address, e18(100));
      const from = await edmAs(f.bob).burnFrom(f.alice.address, e18(100));
      expect(from).to.include({ account: f.alice.address, amount: e18(100), totalBurned: e18(500) });
      expect(sdk.findEvent(from.events, "PermanentBurn").args.operator).to.equal(f.bob.address);
      expect(await reader.counters()).to.include({ totalSupply: e18(9_500), totalBurned: e18(500) });
    });

    it("burn refusals equal the chain's reverts: ZeroAmount, ERC20InsufficientBalance, ERC20InsufficientAllowance", async function () {
      const alice = edmAs(f.alice);
      for (const [amount, name] of [[0n, "ZeroAmount"], [e18(10_001), "ERC20InsufficientBalance"]]) {
        expect((await alice.checkBurn(amount)).errorName).to.equal(name);
        expect((await refusalOf(() => alice.burn(amount))).errorName).to.equal(name);
        expect((await revertOf(() => alice.burn(amount, { skipChecks: true }))).errorName).to.equal(name);
      }
      const bob = edmAs(f.bob);
      expect((await bob.checkBurn(e18(1), { account: f.alice.address })).errorName).to.equal("ERC20InsufficientAllowance");
      expect((await revertOf(() => bob.burnFrom(f.alice.address, e18(1), { skipChecks: true }))).errorName).to.equal("ERC20InsufficientAllowance");
    });

    it("reportBurned: the gas floor is read from chain; out of range and no ledger are refused as the chain reverts", async function () {
      const alice = edmAs(f.alice);
      expect(await alice.reportGasLimits()).to.deep.equal({
        min: Number(await f.l2Edm.MIN_REPORT_GAS_LIMIT()), max: Number(await f.l2Edm.MAX_REPORT_GAS_LIMIT()),
      });
      expect((await alice.reportGasLimits()).min).to.equal(400_000);
      const built = fs.readFileSync(path.join(sdk.__origin.dist, "bridge.js"), "utf8");
      for (const literal of ["400000", "400_000", "150000", "1000000", "1_000_000"]) expect(built.includes(literal), literal).to.equal(false);

      await alice.burn(e18(300));
      const report = await alice.reportBurned();
      expect(report).to.include({ reported: e18(300), ledger: f.addr.ledger, minGasLimit: 400_000 });
      expect(report.events.map((e) => `${e.contract}.${e.name}`)).to.deep.equal(["L2EDM.BurnReported", "CrossDomainMessenger.SentMessage"]);
      expect((await f.l2Messenger.sentMessage(await f.lastSent(f.l2Messenger))).minGasLimit).to.equal(400_000n);

      for (const gas of [399_999, 1_000_001]) {
        const check = await alice.checkReportBurned(gas);
        expect(check.errorName).to.equal("GasLimitOutOfRange");
        expect((await refusalOf(() => alice.reportBurned(gas))).errorName).to.equal("GasLimitOutOfRange");
        const real = await revertOf(() => alice.reportBurned(gas, { skipChecks: true }));
        expect(real.errorName).to.equal("GasLimitOutOfRange");
        expect(real.errorArgs).to.deep.equal({ given: BigInt(gas), min: 400_000n, max: 1_000_000n });
      }
      // An L2EDM without a ledger.
      const bare = await (await ethers.getContractFactory("L2EDM")).deploy(
        f.addr.l2Bridge, f.addr.l1Edm, f.addr.l2Messenger, ethers.ZeroAddress, "EDMA", "EDM"
      );
      const noLedger = new EdmClient({ l2Edm: await bare.getAddress() }, { l2: f.alice, l1: f.alice });
      expect(await noLedger.ledgerAddress()).to.equal(null);
      expect((await noLedger.checkReportBurned()).errorName).to.equal("LedgerNotSet");
      expect((await revertOf(() => noLedger.reportBurned(undefined, { skipChecks: true }))).errorName).to.equal("LedgerNotSet");
      await expect(noLedger.burnedOnL2()).to.be.rejectedWith("has no burn ledger");
    });

    it("the ledger and the consistency check: report in flight, in sync, not reported; escrow in transit; stale reports ignored", async function () {
      const alice = edmAs(f.alice);
      const reader = new EdmClient({ l2Edm: f.addr.l2Edm }, { l2: ethers.provider, l1: ethers.provider }); // ledger read from BURN_LEDGER()
      expect(await reader.ledgerAddress()).to.equal(f.addr.ledger);
      let state = await reader.ledgerState();
      expect(state).to.deep.equal({
        l2Token: await f.ledger.l2Token(), burnedOnL2: await f.ledger.burnedOnL2(), escrowed: await f.ledger.escrowed(),
        escrowedNotBurned: await f.ledger.escrowedNotBurned(), effectiveTotalSupply: await f.ledger.effectiveTotalSupply(),
        updatedAt: Number(await f.ledger.updatedAt()),
      });
      expect(state).to.include({ escrowed: e18(10_000), burnedOnL2: 0n, effectiveTotalSupply: e18(500_000_000) });
      let check = await reader.checkConsistency();
      expect(check).to.include({ ok: true, report: "in-sync", escrow: "equal" });

      await alice.burn(e18(400));
      check = await reader.checkConsistency();
      expect(check).to.include({ ok: true, report: "not-reported", escrow: "equal" });
      expect(check.notes[0]).to.contain("400.0 EDM burned on L2 is not reported");

      await alice.reportBurned();
      const first = await f.lastSent(f.l2Messenger);
      await alice.burn(e18(100));
      await alice.reportBurned();
      const second = await f.lastSent(f.l2Messenger);
      check = await reader.checkConsistency();
      expect(check).to.include({ ok: true, report: "report-in-flight", escrow: "equal" });
      expect(check.notes[0]).to.contain("a report of 500.0 EDM was sent and has not reached the ledger yet");

      // The newer report lands first; the older one is then ignored (StaleReportIgnored), never lowers the ledger.
      const newer = reader.decodeEvents(await (await f.relayToL1(second)).wait());
      expect(sdk.findEvent(newer, "BurnedOnL2Updated", "L1EDMBurnLedger").args).to.deep.equal({ previous: 0n, burnedOnL2: e18(500) });
      const older = reader.decodeEvents(await (await f.relayToL1(first)).wait());
      expect(sdk.findEvent(older, "StaleReportIgnored", "L1EDMBurnLedger").args).to.deep.equal({ reported: e18(400), burnedOnL2: e18(500) });
      expect(await reader.burnedOnL2()).to.equal(e18(500));
      expect(await reader.effectiveTotalSupply()).to.equal(e18(500_000_000) - e18(500));
      expect(await reader.escrowed()).to.equal(e18(10_000));
      check = await reader.checkConsistency();
      expect(check).to.include({ ok: true, report: "in-sync", escrow: "equal" });

      // A deposit initiated on L1 and not yet minted on L2: the escrow is ahead ("in-transit").
      await f.l1Edm.connect(f.alice).approve(f.addr.l1Bridge, e18(50));
      await f.l1Bridge.connect(f.alice).bridgeERC20To(f.addr.l1Edm, f.addr.l2Edm, f.alice.address, e18(50), 200_000, "0x");
      check = await reader.checkConsistency();
      expect(check).to.include({ ok: true, escrow: "in-transit" });
      expect(check.notes[1]).to.contain("50.0 EDM above L2 supply + burned");
      // A withdrawal: burned on L2 by the bridge, released on L1 later; also "in-transit" meanwhile.
      await f.relayToL2(await f.lastSent(f.l1Messenger));
      await f.l2Bridge.connect(f.alice).bridgeERC20To(f.addr.l2Edm, f.addr.l1Edm, f.alice.address, e18(30), 200_000, "0x");
      expect(await reader.counters()).to.include({ totalBridgedOut: e18(30) });
      expect((await reader.checkConsistency()).escrow).to.equal("in-transit");
      await f.relayToL1(await f.lastSent(f.l2Messenger));
      expect((await reader.checkConsistency())).to.include({ ok: true, escrow: "equal", report: "in-sync" });
    });

    it("ledger errors decode by name (NotMessenger, L2TokenAlreadySet, NotDeployer)", async function () {
      let e = await revertOf(async () => {
        try {
          await f.ledger.connect(f.stranger).receiveTotalBurned.staticCall(1n);
        } catch (err) {
          throw new sdk.EdmaRevertError("L1EDMBurnLedger.receiveTotalBurned", err);
        }
      });
      expect(e.errorName).to.equal("NotMessenger");
      expect(e.errorArgs).to.deep.equal({ caller: f.stranger.address });
      expect(e.decoded.contracts).to.include("L1EDMBurnLedger");
      const already = await callRevert(f.admin.address, f.addr.ledger, f.ledger.interface.encodeFunctionData("setL2Token", [f.addr.l2Edm]));
      expect(already).to.include({ name: "L2TokenAlreadySet" });
      const notDeployer = await callRevert(f.stranger.address, f.addr.ledger, f.ledger.interface.encodeFunctionData("setL2Token", [f.addr.l2Edm]));
      expect(notDeployer.name).to.equal("NotDeployer");
      expect(notDeployer.args).to.deep.equal({ caller: f.stranger.address });
      // OnlyBridge of both tokens: one selector, both contracts listed.
      const only = await callRevert(f.stranger.address, f.addr.l2Edm, f.l2Edm.interface.encodeFunctionData("mint", [f.stranger.address, 1n]));
      expect(only.name).to.equal("OnlyBridge");
      expect(only.contracts).to.include.members(["L1EDSD", "L2EDM"]);
    });
  });

  describe("withdrawalStatus", function () {
    const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "devnet-withdrawals.json"), "utf8"));

    it("withdrawal and message hashes equal what the devnet computed and accepted on-chain", function () {
      for (const w of fixture.withdrawals) {
        const parsed = sdk.parseWithdrawals(w.l2Receipt);
        expect(parsed).to.have.length(1);
        const p = parsed[0];
        // The L2ToL1MessagePasser's own hash (in its MessagePassed event) — parseWithdrawals throws on a mismatch.
        expect(p.withdrawalHash).to.equal(w.withdrawalHash);
        expect(sdk.hashWithdrawal(p.withdrawal)).to.equal(w.withdrawalHash);
        expect(p.withdrawal).to.deep.equal({
          nonce: BigInt(w.withdrawal.nonce), sender: ethers.getAddress(w.withdrawal.sender), target: ethers.getAddress(w.withdrawal.target),
          value: BigInt(w.withdrawal.value), gasLimit: BigInt(w.withdrawal.gasLimit), data: w.withdrawal.data,
        });
        // The L1 messenger recorded this message hash as relayed (successfulMessages, read on-chain at capture).
        expect(w.state.relayed).to.equal(true);
        expect(p.message.messageHash).to.equal(w.messageHash);
        expect(sdk.hashCrossDomainMessage(p.message)).to.equal(w.messageHash);
        expect(p.message).to.include({ sender: ethers.getAddress(w.message.sender), target: ethers.getAddress(w.message.target), version: 1 });
        expect(p.message.minGasLimit).to.equal(BigInt(w.message.minGasLimit));
        expect(sdk.decodeVersionedNonce(p.message.nonce)).to.deep.equal({ version: 1, nonce: BigInt(w.message.nonce) & ((1n << 240n) - 1n) });
        expect(p.withdrawal.target).to.equal(ethers.getAddress(fixture.l1Messenger));
      }
      // A tampered event is refused.
      const w = fixture.withdrawals[0];
      const logs = w.l2Receipt.logs.map((l) => ({ ...l }));
      const passer = logs.find((l) => l.address.toLowerCase() === sdk.L2_TO_L1_MESSAGE_PASSER.toLowerCase());
      const passerIface = new ethers.Interface(sdk.L2_TO_L1_MESSAGE_PASSER_ABI);
      const ev = passerIface.parseLog(passer);
      const forged = passerIface.encodeEventLog("MessagePassed", [...ev.args.slice(0, 6), ethers.id("forged")]);
      passer.data = forged.data;
      expect(() => sdk.parseWithdrawals({ logs })).to.throw("differs from the event's");
      // Every log of the real receipt decodes: the exporter's, the message passer's, the messenger's.
      const decoded = sdk.decodeLogs(w.l2Receipt.logs);
      expect(decoded.map((e) => `${e.contract}.${e.name}`)).to.deep.equal([
        "PoVExporter.RecordExported", "L2ToL1MessagePasser.MessagePassed", "CrossDomainMessenger.SentMessage", "CrossDomainMessenger.SentMessageExtension1",
      ]);
      expect(decoded[1].args.withdrawalHash).to.equal(w.withdrawalHash);
    });

    /**
     * An L1 that answers like the October 2024 OptimismPortal2 and L1CrossDomainMessenger (or a
     * newer portal): eth_call is decoded with the fragments of contracts-bedrock written here
     * independently of the SDK's, and answered from `state`.
     */
    function scriptedL1(state) {
      const iface = new ethers.Interface([
        "function portal() view returns (address)",
        "function PORTAL() view returns (address)",
        "function successfulMessages(bytes32) view returns (bool)",
        "function failedMessages(bytes32) view returns (bool)",
        "function anchorStateRegistry() view returns (address)",
        "function disputeGameFactory() view returns (address)",
        "function version() view returns (string)",
        "function finalizedWithdrawals(bytes32) view returns (bool)",
        "function numProofSubmitters(bytes32) view returns (uint256)",
        "function proofSubmitters(bytes32, uint256) view returns (address)",
        "function provenWithdrawals(bytes32, address) view returns (address disputeGameProxy, uint64 timestamp)",
        "function disputeGameBlacklist(address) view returns (bool)",
        "function status() view returns (uint8)",
      ]);
      const revert = () => Object.assign(new Error("execution reverted"), { code: "CALL_EXCEPTION", data: "0x" });
      const calls = [];
      return {
        calls,
        provider: null,
        async call(tx) {
          const to = ethers.getAddress(tx.to);
          const p = iface.parseTransaction({ data: tx.data });
          calls.push(`${to.slice(0, 6)}.${p.name}`);
          const answer = (v) => iface.encodeFunctionResult(p.name, v);
          const isMessenger = to === state.messenger;
          const isPortal = to === state.portal;
          switch (p.name) {
            case "portal":
              if (isMessenger && state.messengerGetter === "portal") return answer([state.portal]);
              throw revert();
            case "PORTAL":
              if (isMessenger && state.messengerGetter === "PORTAL") return answer([state.portal]);
              throw revert();
            case "successfulMessages": return answer([Boolean(state.relayed)]);
            case "failedMessages": return answer([Boolean(state.failed)]);
            case "anchorStateRegistry":
              if (isPortal && state.registry) return answer([state.registry]);
              throw revert();
            case "disputeGameFactory":
              if (isPortal && !state.legacy) return answer(["0x5e8176772863842cd9d692c9E793dc4958626E69"]);
              throw revert();
            case "version": return answer([state.version || "3.11.0-beta.5"]);
            case "finalizedWithdrawals": return answer([Boolean(state.finalized)]);
            case "numProofSubmitters": return answer([BigInt((state.proofs || []).length)]);
            case "proofSubmitters": return answer([state.proofs[Number(p.args[1])].submitter]);
            case "provenWithdrawals": {
              const proof = (state.proofs || []).find((x) => x.submitter === ethers.getAddress(p.args[1]));
              return answer(proof ? [proof.game, proof.timestamp] : [ethers.ZeroAddress, 0n]);
            }
            case "disputeGameBlacklist": return answer([Boolean((state.blacklisted || []).includes(ethers.getAddress(p.args[0])))]);
            case "status": return answer([state.gameStatus[to]]);
            default: throw revert();
          }
        },
      };
    }

    it("reads the stage on an October-2024 portal: not proven, proven, finalized, failed and replayable", async function () {
      const w = fixture.withdrawals[0];
      const base = { messenger: ethers.getAddress(fixture.l1Messenger), portal: ethers.getAddress(fixture.portal), messengerGetter: "portal" };
      const GAME = ethers.getAddress("0x105B7dfE689C324F0179adA6D6b5AdB1a69B9648");
      const LOST = ethers.getAddress("0x00000000000000000000000000000000000BAD01");
      const A = ethers.getAddress("0xa0Ee7A142d267C1f36714E4a8F75612F20a79720");
      const B = ethers.getAddress("0x00000000000000000000000000000000000000B2");
      const stageOf = async (state) => (await sdk.withdrawalStatus(w.l2Receipt, scriptedL1({ ...base, ...state })))[0];

      let s = await stageOf({});
      expect(s).to.include({ stage: "not-proven", generation: "portal", portal: base.portal, finalized: false, relayed: false, failed: false });
      expect(s.withdrawalHash).to.equal(w.withdrawalHash);

      s = await stageOf({ proofs: [{ submitter: A, game: GAME, timestamp: 1796122671n }], gameStatus: { [GAME]: 0 } });
      expect(s.stage).to.equal("proven");
      expect(s.proofs).to.deep.equal([{ submitter: A, game: GAME, timestamp: 1796122671n, gameStatus: "IN_PROGRESS", blacklisted: false, usable: true }]);
      // Only proofs against lost or blacklisted games: proven, but it must be proven again.
      s = await stageOf({
        proofs: [{ submitter: A, game: LOST, timestamp: 1n }, { submitter: B, game: GAME, timestamp: 2n }],
        gameStatus: { [LOST]: 1, [GAME]: 2 }, blacklisted: [GAME],
      });
      expect(s.stage).to.equal("proven");
      expect(s.proofs.every((p) => !p.usable)).to.equal(true);
      expect(s.reason).to.contain("must be proven again");
      // A usable proof is listed first.
      s = await stageOf({ proofs: [{ submitter: A, game: GAME, timestamp: 1n }, { submitter: B, game: LOST, timestamp: 2n }], gameStatus: { [LOST]: 1, [GAME]: 2 } });
      expect(s.proofs[0]).to.include({ game: GAME, usable: true, gameStatus: "DEFENDER_WINS" });

      // As captured on the devnet: finalized and relayed.
      s = await stageOf({ ...w.state, proofs: [], gameStatus: {} });
      expect(s).to.include({ stage: "finalized", finalized: true, relayed: true, failed: false });
      // Finalized, the message failed (e.g. L1EDSD paused): replayable. A later successful replay is "finalized".
      expect((await stageOf({ finalized: true, failed: true })).stage).to.equal("failed-replayable");
      expect((await stageOf({ finalized: true, failed: true, relayed: true })).stage).to.equal("finalized");
      // Finalized but the messenger has no record of the message: unknown, with the reason.
      s = await stageOf({ finalized: true });
      expect(s.stage).to.equal("unknown");
      expect(s.reason).to.contain("neither as relayed nor as failed");
      // The messenger names its portal with PORTAL() (newer messengers) — same answer.
      expect((await stageOf({ messengerGetter: "PORTAL", finalized: true, relayed: true })).stage).to.equal("finalized");
      // A portal given explicitly is used as it is.
      const given = await sdk.withdrawalStatus(w.l2Receipt, scriptedL1({ ...base, messengerGetter: "none" }), null, { portal: base.portal });
      expect(given[0].stage).to.equal("not-proven");
    });

    it("answers unknown with the reason — never a guess — on a newer portal, a legacy portal, or a target that is no messenger", async function () {
      const w = fixture.withdrawals[1];
      const base = { messenger: ethers.getAddress(fixture.l1Messenger), portal: ethers.getAddress(fixture.portal), messengerGetter: "portal" };
      const registry = ethers.getAddress("0x00000000000000000000000000000000000A5A01");
      const newer = scriptedL1({ ...base, registry, version: "5.0.0", finalized: true, relayed: true });
      let [s] = await sdk.withdrawalStatus(w.l2Receipt, newer);
      expect(s).to.include({ stage: "unknown", generation: "registry", finalized: null, relayed: null });
      expect(s.reason).to.contain("newer generation");
      expect(s.reason).to.contain("version 5.0.0");
      expect(s.reason).to.contain(registry);
      // Nothing about the withdrawal itself was read from it.
      expect(newer.calls.some((c) => c.endsWith("finalizedWithdrawals"))).to.equal(false);

      [s] = await sdk.withdrawalStatus(w.l2Receipt, scriptedL1({ ...base, legacy: true }));
      expect(s.stage).to.equal("unknown");
      expect(s.reason).to.contain("no disputeGameFactory()");
      [s] = await sdk.withdrawalStatus(w.l2Receipt, scriptedL1({ ...base, messengerGetter: "none" }));
      expect(s.stage).to.equal("unknown");
      expect(s.reason).to.contain("answers neither portal() nor PORTAL()");

      // A transaction that initiated no withdrawal, and a hash without an L2 provider.
      const tx = await (await f.edsd.connect(f.alice).transfer(f.bob.address, 1n)).wait();
      await expect(sdk.withdrawalStatus(tx, newer)).to.be.rejectedWith("initiated no withdrawal");
      await expect(sdk.withdrawalStatus(tx.hash, newer)).to.be.rejectedWith("give an L2 provider");
      await expect(sdk.withdrawalStatus(tx.hash, newer, ethers.provider)).to.be.rejectedWith("initiated no withdrawal");
    });
  });

  describe("fromDeployment", function () {
    /** An address file as script/lib/deploy.js writes it, with the bridge section of script/lib/bridge.js. */
    function deploymentFile() {
      const a = (n) => ethers.getAddress(ethers.zeroPadValue(ethers.toBeHex(0x1000 + n), 20));
      return {
        chainId: 741, network: "edma_devnet", deployer: a(0), deployedAt: "2026-12-01T00:00:00.000Z", blockNumber: 1,
        contracts: {
          PoVRegistry: a(1), PoVGate: a(2), OneClaimLedger: a(3), EDSD: f.addr.edsd, FeeRouter: a(5), TradeSettlement: a(6),
          BurnReserve: a(7), EDM: f.addr.l2Edm, EnergyLedger: a(9), EnergyCertificate: a(10), EnergyApplication: a(11), PoVExporter: a(12),
        },
        trade: { appId: id("trade"), schemas: {}, roles: {}, factTypes: {}, treasury: a(13), burnReserve: a(7) },
        burn: { edm: f.addr.l2Edm, edmKind: "L2EDM" },
        export: { exporter: a(12), l2Messenger: "0x4200000000000000000000000000000000000007", mirror: a(14), l1: { chainId: 900, PoVMirror: a(14) } },
        bridge: {
          l1ChainId: 900, l2ChainId: 741, l1StandardBridge: f.addr.l1Bridge, l2StandardBridge: f.addr.l2Bridge,
          l1Messenger: f.addr.l1Messenger, l2Messenger: f.addr.l2Messenger,
          L1EDSD: f.addr.l1Edsd, L1EDM: f.addr.l1Edm, L2EDM: f.addr.l2Edm, L1EDMBurnLedger: f.addr.ledger,
          edsd: { l2Token: f.addr.edsd, l1Token: f.addr.l1Edsd, decimals: 6 },
          edm: { l1Token: f.addr.l1Edm, l2Token: f.addr.l2Edm, ledger: f.addr.ledger, decimals: 18 },
          gasLimits: { bridgeMessage: 450000, depositMessage: 200000, burnReport: 400000 },
        },
      };
    }

    it("every client is built from the address file", async function () {
      const d = deploymentFile();
      const p = ethers.provider;
      expect(sdk.EdmaClient.fromDeployment(d, p).addresses).to.include({ settlement: d.contracts.TradeSettlement, gate: d.contracts.PoVGate, edsd: d.contracts.EDSD });
      expect(sdk.RegistryClient.fromDeployment(d, p).address).to.equal(d.contracts.PoVRegistry);
      expect(sdk.GateClient.fromDeployment(d, p).address).to.equal(d.contracts.PoVGate);
      expect(sdk.BurnReserveClient.fromDeployment(d, p).address).to.equal(d.contracts.BurnReserve);
      expect(sdk.EnergyClient.fromDeployment(d, p).addresses).to.deep.equal({
        application: d.contracts.EnergyApplication, gate: d.contracts.PoVGate, ledger: d.contracts.EnergyLedger, certificate: d.contracts.EnergyCertificate,
      });
      expect(sdk.ExporterClient.fromDeployment(d, p).address).to.equal(d.contracts.PoVExporter);
      expect(sdk.MirrorClient.fromDeployment(d, p).address).to.equal(d.export.mirror);
      const bridge = EdsdBridgeClient.fromDeployment(d, { l2: p, l1: p });
      expect(bridge.addresses).to.deep.equal({ edsd: f.addr.edsd, l1Edsd: f.addr.l1Edsd, l2Bridge: f.addr.l2Bridge, l1Bridge: f.addr.l1Bridge });
      expect((await bridge.supplyCheck()).status).to.equal("equal"); // and it works
      const edm = EdmClient.fromDeployment(d, { l2: p, l1: p });
      expect(edm.addresses).to.deep.equal({ l2Edm: f.addr.l2Edm, ledger: f.addr.ledger });
      expect((await edm.checkConsistency()).ok).to.equal(true);

      // The alternative keys: bridge.edsd.l1Token / bridge.edm.*, export.l1.PoVMirror, trade.burnReserve.
      const alt = deploymentFile();
      delete alt.bridge.L1EDSD; delete alt.bridge.L2EDM; delete alt.bridge.L1EDMBurnLedger;
      delete alt.export.mirror; delete alt.contracts.BurnReserve;
      expect(EdsdBridgeClient.fromDeployment(alt, { l2: p, l1: p }).addresses.l1Edsd).to.equal(f.addr.l1Edsd);
      expect(EdmClient.fromDeployment(alt, { l2: p, l1: p }).addresses).to.deep.equal({ l2Edm: f.addr.l2Edm, ledger: f.addr.ledger });
      expect(sdk.MirrorClient.fromDeployment(alt, p).address).to.equal(d.export.l1.PoVMirror);
      expect(sdk.BurnReserveClient.fromDeployment(alt, p).address).to.equal(d.trade.burnReserve);
    });

    it("a missing section or key is an error that names it", function () {
      const p = ethers.provider;
      const noBridge = deploymentFile();
      delete noBridge.bridge;
      for (const build of [() => EdsdBridgeClient.fromDeployment(noBridge, { l2: p }), () => EdmClient.fromDeployment(noBridge, { l2: p })]) {
        expect(build).to.throw(sdk.DeploymentKeyError, "deployment file has no bridge:");
      }
      expect(() => EdsdBridgeClient.fromDeployment({ ...noBridge, bridge: null }, { l2: p })).to.throw("deployment file has no bridge:");
      const noL1Edsd = deploymentFile();
      delete noL1Edsd.bridge.L1EDSD;
      delete noL1Edsd.bridge.edsd;
      let err;
      try {
        EdsdBridgeClient.fromDeployment(noL1Edsd, { l2: p });
      } catch (e) {
        err = e;
      }
      expect(err).to.be.instanceOf(sdk.DeploymentKeyError);
      expect(err.key).to.equal("bridge.L1EDSD");
      expect(err.tried).to.deep.equal(["bridge.L1EDSD", "bridge.edsd.l1Token"]);
      expect(err.message).to.contain("L1EDSD (USDvf on Ethereum)");
      const noEdm = deploymentFile();
      noEdm.bridge.L2EDM = null;
      noEdm.bridge.edm = null;
      expect(() => EdmClient.fromDeployment(noEdm, { l2: p })).to.throw("deployment file has no bridge.L2EDM");
      // Without a ledger key the ledger is read from the token.
      const noLedger = deploymentFile();
      noLedger.bridge.L1EDMBurnLedger = null;
      noLedger.bridge.edm.ledger = null;
      expect(EdmClient.fromDeployment(noLedger, { l2: p }).addresses).to.deep.equal({ l2Edm: f.addr.l2Edm, ledger: undefined });
      const noMirror = deploymentFile();
      noMirror.export = { exporter: noMirror.contracts.PoVExporter, mirror: null, l1: null };
      expect(() => sdk.MirrorClient.fromDeployment(noMirror, p)).to.throw("deployment file has no export.mirror");
      const noEnergy = deploymentFile();
      delete noEnergy.contracts.EnergyLedger;
      expect(() => sdk.EnergyClient.fromDeployment(noEnergy, p)).to.throw("deployment file has no contracts.EnergyLedger");
      expect(() => sdk.RegistryClient.fromDeployment(null, p)).to.throw("not a deployment file");
    });

    it("a deployment made closed (D-30): bridge.L1EDSD and bridge.edsd null, a closedLoop section — EdsdNotBridgedError, the EDM client still builds", function () {
      const p = ethers.provider;
      const d = deploymentFile();
      d.bridge.L1EDSD = null;
      d.bridge.edsd = null;
      d.closedLoop = { transfersOpen: false, participants: [f.alice.address.toLowerCase(), f.bob.address] };
      expect(sdk.isEdsdBridged(d)).to.equal(false);
      expect(sdk.isEdsdBridged(deploymentFile())).to.equal(true);
      let err;
      try {
        EdsdBridgeClient.fromDeployment(d, { l2: p, l1: p });
      } catch (e) {
        err = e;
      }
      expect(err).to.be.instanceOf(sdk.EdsdNotBridgedError);
      expect(err).to.be.instanceOf(sdk.DeploymentKeyError); // existing handlers keep working
      expect(err.name).to.equal("EdsdNotBridgedError");
      expect(err.key).to.equal("bridge.L1EDSD");
      expect(err.transfersOpen).to.equal(false);
      expect(err.message).to.contain("L1EDSD (USDvf on Ethereum)");
      expect(err.message).to.contain("closed loop (D-30");
      expect(() => sdk.edsdBridgeAddressesFromDeployment(d)).to.throw(sdk.EdsdNotBridgedError);
      // Without the closedLoop section the error still says why L1EDSD may be missing.
      delete d.closedLoop;
      expect(() => EdsdBridgeClient.fromDeployment(d, { l2: p })).to.throw(sdk.EdsdNotBridgedError, "closed loop (D-30)");
      // Everything else builds: the trade clients and EDM.
      expect(EdmClient.fromDeployment(d, { l2: p, l1: p }).addresses).to.deep.equal({ l2Edm: f.addr.l2Edm, ledger: f.addr.ledger });
      expect(sdk.EdmaClient.fromDeployment(d, p).addresses.edsd).to.equal(f.addr.edsd);
    });

    it("closedLoopFromDeployment: the section checked and checksummed; null when absent; a malformed section is an error", function () {
      const d = deploymentFile();
      expect(sdk.closedLoopFromDeployment(d)).to.equal(null);
      expect(sdk.closedLoopFromDeployment({ ...d, closedLoop: null })).to.equal(null);
      d.closedLoop = { transfersOpen: false, participants: [f.alice.address.toLowerCase(), f.bob.address] };
      expect(sdk.closedLoopFromDeployment(d)).to.deep.equal({ transfersOpen: false, participants: [f.alice.address, f.bob.address] });
      expect(sdk.closedLoopFromDeployment({ ...d, closedLoop: { transfersOpen: true } })).to.deep.equal({ transfersOpen: true, participants: [] });
      expect(() => sdk.closedLoopFromDeployment({ ...d, closedLoop: { participants: [] } })).to.throw("closedLoop.transfersOpen");
      expect(() => sdk.closedLoopFromDeployment({ ...d, closedLoop: { transfersOpen: false, participants: "0x1" } })).to.throw("closedLoop.participants");
      expect(() => sdk.closedLoopFromDeployment({ ...d, closedLoop: { transfersOpen: false, participants: ["nope"] } })).to.throw("closedLoop.participants[0]");
      expect(() => sdk.closedLoopFromDeployment(null)).to.throw("not a deployment file");
    });

    it("the devnet's address file: every client either builds or names the key it lacks", function () {
      const file = path.join(__dirname, "..", "..", "..", "..", "deployments", "devnet", "addresses.json");
      if (!fs.existsSync(file)) this.skip();
      let d;
      try {
        d = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch (_) {
        this.skip(); // being rewritten by the deploy script right now
      }
      const p = ethers.provider;
      const builders = {
        EdmaClient: () => sdk.EdmaClient.fromDeployment(d, p),
        RegistryClient: () => sdk.RegistryClient.fromDeployment(d, p),
        GateClient: () => sdk.GateClient.fromDeployment(d, p),
        BurnReserveClient: () => sdk.BurnReserveClient.fromDeployment(d, p),
        EnergyClient: () => sdk.EnergyClient.fromDeployment(d, p),
        ExporterClient: () => sdk.ExporterClient.fromDeployment(d, p),
        MirrorClient: () => sdk.MirrorClient.fromDeployment(d, p),
        EdsdBridgeClient: () => EdsdBridgeClient.fromDeployment(d, { l2: p, l1: p }),
        EdmClient: () => EdmClient.fromDeployment(d, { l2: p, l1: p }),
      };
      for (const [name, build] of Object.entries(builders)) {
        try {
          build();
        } catch (e) {
          expect(e, name).to.be.instanceOf(sdk.DeploymentKeyError);
        }
      }
      // The trade, energy, burn and export clients must always build from it.
      for (const name of ["EdmaClient", "RegistryClient", "GateClient", "BurnReserveClient", "EnergyClient", "ExporterClient"]) {
        expect(builders[name], name).to.not.throw();
      }
    });
  });
});

describe("SDK bridge tokens while USDvf is closed (D-30)", function () {
  let f;
  const addresses = () => ({ edsd: f.addr.edsd, l1Edsd: f.addr.l1Edsd, l2Bridge: f.addr.l2Bridge, l1Bridge: f.addr.l1Bridge });
  const edsdAs = (signer) => new EdsdBridgeClient(addresses(), { l2: signer, l1: signer });

  beforeEach(async function () {
    f = await loadFixture(deployClosedBridges);
  });

  it("every bridge-out is refused with RecipientNotParticipant (the bridge cannot receive), as the chain reverts; open: it goes through", async function () {
    expect(await f.edsd.transfersOpen()).to.equal(false);
    const alice = edsdAs(f.alice);
    const check = await alice.checkBridgeToL1(u(10));
    expect(check).to.include({ ok: false, errorName: "RecipientNotParticipant", from: f.alice.address });
    expect(check.reason).to.contain("closed loop (D-30)");
    expect(check.reason).to.contain(f.addr.l2Bridge);
    const refused = await refusalOf(() => alice.bridgeToL1(u(10)));
    expect(refused.errorName).to.equal("RecipientNotParticipant");
    expect(refused.message).to.contain("bridgeToL1 refused before sending: RecipientNotParticipant");
    // Sent anyway: the bridge's pull reverts with exactly that error.
    const e = await revertOf(() => alice.bridgeToL1(u(10), { skipChecks: true }));
    expect(e.errorName).to.equal("RecipientNotParticipant");
    expect(e.errorArgs).to.deep.equal({ account: f.addr.l2Bridge });
    expect(e.decoded.explanation).to.equal(sdk.ERROR_EXPLANATIONS.RecipientNotParticipant);
    expect(await alice.escrow()).to.equal(0n);

    // The real L2StandardBridge is a predeploy: it can never be admitted.
    expect(sdk.canBeParticipant(sdk.L2_STANDARD_BRIDGE)).to.equal(false);
    const iface = sdk.interfaceOf("EDSD");
    const notAllowed = await callRevert(f.admin.address, f.addr.edsd, iface.encodeFunctionData("admitParticipant", [sdk.L2_STANDARD_BRIDGE]));
    expect(notAllowed.name).to.equal("ParticipantNotAllowed");
    expect(notAllowed.explanation).to.equal(sdk.ERROR_EXPLANATIONS.ParticipantNotAllowed);

    // Opened for good: the same bridge-out passes the checks and is escrowed.
    await f.edsd.connect(f.admin).openTransfers();
    expect((await alice.checkBridgeToL1(u(10))).ok).to.equal(true);
    await alice.bridgeToL1(u(10));
    expect(await alice.escrow()).to.equal(u(10));
  });

  it("the check reads the chain: a (test) bridge that is a participant passes while closed", async function () {
    // The mock bridge of this test is an ordinary contract, so it can be admitted; the predeploy cannot.
    expect(sdk.canBeParticipant(f.addr.l2Bridge, f.addr.edsd)).to.equal(true);
    await f.edsd.connect(f.admin).admitParticipant(f.addr.l2Bridge);
    expect((await edsdAs(f.alice).checkBridgeToL1(u(10))).ok).to.equal(true);
  });

  it("bridging back warns when the L2 recipient is not a participant (the release would revert until admitted or opened)", async function () {
    const back = edsdAs(f.alice);
    const toStranger = await back.checkBridgeToL2(0n, { to: f.stranger.address });
    expect(toStranger.warnings.some((w) => w.includes("closed loop (D-30)") && w.includes(f.stranger.address))).to.equal(true);
    const toBob = await back.checkBridgeToL2(0n, { to: f.bob.address });
    expect(toBob.warnings.some((w) => w.includes("closed loop"))).to.equal(false);
    await f.edsd.connect(f.admin).openTransfers();
    expect((await back.checkBridgeToL2(0n, { to: f.stranger.address })).warnings.some((w) => w.includes("closed loop"))).to.equal(false);
  });

  it("EDM is not affected by the closed loop", async function () {
    const edm = new EdmClient({ l2Edm: f.addr.l2Edm, ledger: f.addr.ledger }, { l2: f.alice, l1: f.alice });
    expect(await edm.balanceOf(f.alice.address)).to.equal(e18(10_000));
    expect((await edm.checkBurn(e18(1))).ok).to.equal(true);
  });
});
