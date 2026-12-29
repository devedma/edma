// The TEST EDM of the public testnet (src/bridge/test/SepoliaTestEDM.sol):
//   1. it behaves like the live EDM on Ethereum: the same calls on this contract and on the live
//      creation code (test/fixtures/live-edm-ethereum.creationcode.hex, read from the verified
//      deployment 0xf6fb036c…5029) give the same results, reverts, events and state;
//   2. what is different is only what must be: the name, the holder, the refusal of chain 1;
//   3. the standard bridge and L1EDMBurnLedger with it: locked on L1, never burned by the bridge.
const fs = require("fs");
const path = require("path");
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const { e, EDM_SUPPLY, GAS, deployBridgeFixture, prng } = require("./_fixture");

const LIVE = fs.readFileSync(path.join(__dirname, "../fixtures/live-edm-ethereum.creationcode.hex"), "utf8").trim();
const DAY = 86400;
const TX = { gasLimit: 500_000 };
/// Reason string or panic code from the revert data itself: Hardhat's own message sometimes says
/// that it could not infer a reason that is in the data.
const reason = (iface, error) => {
  const data = typeof error.data === "object" ? error.data?.data : error.data;
  if (!/^0x[0-9a-f]*$/.test(data ?? "")) throw error; // not a revert
  const parsed = data === "0x" ? null : iface.parseError(data);
  return parsed ? `${parsed.name === "Error" ? "" : `${parsed.name} `}${parsed.args[0]}` : data;
};

describe("bridge / SepoliaTestEDM (the test EDM of the public testnet)", function () {
  async function pair() {
    const signers = await ethers.getSigners();
    const [holder] = signers;
    const F = await ethers.getContractFactory("SepoliaTestEDM");
    const test = await F.deploy(holder.address);
    const { contractAddress } = await (await holder.sendTransaction({ data: LIVE })).wait();
    const live = new ethers.Contract(contractAddress, F.interface, holder);
    return { holder, signers, test, live };
  }
  const accounts = (p) => p.signers.slice(0, 5);

  /// The same call on both tokens, in one block (one timestamp): same result, logs and state.
  async function both(p, from, fn, args) {
    const outcome = async (t) => {
      const call = { from: from.address, to: t.target, data: t.interface.encodeFunctionData(fn, args) };
      try { return `ok ${t.interface.decodeFunctionResult(fn, await network.provider.send("eth_call", [call, "latest"]))}`; } catch (error) { return `revert ${reason(t.interface, error)}`; }
    };
    const label = `${fn}(${args.join(", ")}) from ${from.address}`;
    const [a, b] = [await outcome(p.test), await outcome(p.live)];
    expect(a, label).to.equal(b);
    await network.provider.send("evm_setAutomine", [false]);
    let hashes;
    try {
      hashes = [];
      for (const t of [p.test, p.live]) hashes.push((await t.connect(from)[fn](...args, TX)).hash);
      await network.provider.send("evm_mine");
    } finally { await network.provider.send("evm_setAutomine", [true]); }
    const [ra, rb] = await Promise.all(hashes.map((h) => ethers.provider.getTransactionReceipt(h)));
    expect(ra.blockNumber, label).to.equal(rb.blockNumber);
    expect(ra.status, label).to.equal(rb.status);
    const logs = (r) => r.logs.map((l) => `${l.topics.join(",")}|${l.data}`);
    expect(logs(ra), label).to.deep.equal(logs(rb));
    return { outcome: a, receipt: ra };
  }

  async function sameState(p) {
    for (const g of ["totalSupply", "owner", "presaleActive", "presaleEndTime", "presaleAddress", "decimals", "VESTING_INTERVAL"]) {
      expect(await p.test[g](), g).to.equal(await p.live[g]());
    }
    for (const a of accounts(p)) {
      for (const g of ["balanceOf", "excludedFromVesting", "calculateUnlockableAmount"]) {
        expect(await p.test[g](a.address), g).to.equal(await p.live[g](a.address));
      }
      expect([...(await p.test.vesting(a.address))]).to.deep.equal([...(await p.live.vesting(a.address))]);
      for (const b of accounts(p)) expect(await p.test.allowance(a.address, b.address)).to.equal(await p.live.allowance(a.address, b.address));
    }
  }

  describe("against the live creation code", function () {
    it("starts in the same state: 18 decimals, 500M with the holder, presale active, no presale address", async function () {
      const p = await loadFixture(pair);
      await sameState(p);
      expect(await p.test.totalSupply()).to.equal(EDM_SUPPLY);
      expect(await p.test.balanceOf(p.holder.address)).to.equal(EDM_SUPPLY);
    });

    it("has the same functions: every selector of the test token is in the live code, and no mint", async function () {
      const p = await loadFixture(pair);
      const code = await ethers.provider.getCode(p.live.target);
      p.test.interface.forEachFunction((f) => expect(code, f.format()).to.include(f.selector.slice(2)));
      p.test.interface.forEachFunction((f) => expect(f.name).to.not.match(/mint|pause|upgrade|blacklist|fee/i));
    });

    it("burn: Burned and a lower supply, no Transfer to the zero address; zero and too much are refused", async function () {
      const p = await loadFixture(pair);
      const { receipt } = await both(p, p.holder, "burn", [e(1000)]);
      expect(receipt.logs.map((l) => p.test.interface.parseLog(l).name)).to.deep.equal(["Burned"]);
      expect(await p.test.totalSupply()).to.equal(EDM_SUPPLY - e(1000));
      expect((await both(p, p.holder, "burn", [0n])).outcome).to.equal("revert Invalid token amount");
      expect((await both(p, p.signers[1], "burn", [1n])).outcome).to.equal("revert Invalid token amount");
      await sameState(p);
    });

    it("presale lock and 5 × 20 % every 90 days, at each edge", async function () {
      const p = await loadFixture(pair);
      const [owner, presale, buyer, other] = p.signers;
      await both(p, owner, "transfer", [presale.address, e(10_000)]);
      expect((await both(p, presale, "transferAndVest", [buyer.address, e(1000)])).outcome).to.equal("revert EDMA: caller is not the presale");
      await both(p, owner, "setPresale", [presale.address]);
      await both(p, presale, "transferAndVest", [buyer.address, e(600)]);
      await both(p, presale, "transferAndVest", [buyer.address, e(400)]);
      expect((await both(p, buyer, "transfer", [other.address, 1n])).outcome).to.equal("revert Amount exceeds unlocked balance");
      expect((await both(p, buyer, "burn", [1n])).outcome).to.equal("revert Amount exceeds unlocked balance");
      await both(p, owner, "endPresale", []);
      const end = await p.test.presaleEndTime();
      for (let step = 1; step <= 5; step++) {
        if (step > 1) await time.increaseTo(end + BigInt((step - 1) * 90 * DAY) - 5n);
        if (step > 1) expect((await both(p, buyer, "transfer", [other.address, e(200)])).outcome).to.equal("revert Amount exceeds unlocked balance");
        if (step > 1) await time.increaseTo(end + BigInt((step - 1) * 90 * DAY) + 1n);
        expect((await both(p, buyer, "transfer", [other.address, e(200) + 1n])).outcome).to.match(/^revert/);
        expect((await both(p, buyer, "transfer", [other.address, e(200)])).outcome).to.equal("ok true");
        await sameState(p);
      }
      expect(await p.test.balanceOf(buyer.address)).to.equal(0);
    });

    it("600 pseudo-random calls of every function, time jumps included", async function () {
      this.timeout(600_000);
      const p = await loadFixture(pair);
      const r = prng(7410);
      const who = accounts(p);
      const [owner, presale] = who;
      for (const a of who.slice(1)) await both(p, owner, "transfer", [a.address, e(1_000_000)]);
      await both(p, owner, "setPresale", [presale.address]);
      const any = () => r.pick([...who.map((s) => s.address), ethers.ZeroAddress]);
      const amount = () => r.pick([0n, 1n, e(1 + r.int(1000)), e(200_000), e(3_000_000)]);
      const calls = {
        transfer: () => [any(), amount()], approve: () => [any(), amount()], transferFrom: () => [any(), any(), amount()],
        increaseAllowance: () => [any(), amount()], decreaseAllowance: () => [any(), amount()], burn: () => [amount()],
        transferAndVest: () => [any(), amount()], setExcludedFromVesting: () => [any(), r.next() < 0.5],
        setPresale: () => [r.next() < 0.8 ? presale.address : any()], recoverStuckTokens: () => [r.pick(["self"]), any(), amount()],
        recoverStuckETH: () => [any()],
      };
      const names = Object.keys(calls);
      const seen = { ok: 0, revert: 0 };
      for (let i = 0; i < 600; i++) {
        if (i === 250) await both(p, owner, "endPresale", []);
        if (i > 250 && r.next() < 0.1) await time.increase(r.pick([60, DAY, 45 * DAY, 90 * DAY]));
        const fn = r.pick(i < 250 ? [...names, "transferAndVest", "transferAndVest"] : names);
        const args = calls[fn]();
        if (args[0] === "self") args[0] = p.holder.address; // no token there: both must refuse alike
        const from = fn === "transferAndVest" ? r.pick([presale, presale, presale, who[2]]) : r.pick(who);
        seen[(await both(p, from, fn, args)).outcome.split(" ")[0]]++;
        if (i % 50 === 0) await sameState(p);
      }
      expect(seen.ok).to.be.greaterThan(100);
      expect(seen.revert).to.be.greaterThan(100);
      await sameState(p);
    });

    it("ownership in one step, renounce, and ETH sent to the token", async function () {
      const p = await loadFixture(pair);
      const [owner, other] = p.signers;
      for (const t of [p.test, p.live]) await owner.sendTransaction({ to: t.target, value: 5n });
      await both(p, owner, "recoverStuckETH", [other.address]);
      expect((await both(p, other, "transferOwnership", [other.address])).outcome).to.equal("revert Ownable: caller is not the owner");
      expect((await both(p, owner, "transferOwnership", [ethers.ZeroAddress])).outcome).to.equal("revert Ownable: zero address");
      await both(p, owner, "transferOwnership", [other.address]);
      await both(p, other, "renounceOwnership", []);
      await sameState(p);
    });
  });

  describe("what is different on purpose", function () {
    it("the name says test token; supply and ownership go to the holder, the deployer keeps nothing", async function () {
      const [deployer, holder] = await ethers.getSigners();
      const t = await (await ethers.getContractFactory("SepoliaTestEDM")).deploy(holder.address);
      expect(await t.name()).to.match(/test/i).and.to.match(/no value/i);
      expect(await t.symbol()).to.not.equal("EDM");
      expect(await t.owner()).to.equal(holder.address);
      expect(await t.balanceOf(holder.address)).to.equal(EDM_SUPPLY);
      expect(await t.balanceOf(deployer.address)).to.equal(0);
    });

    it("refuses the zero holder, and refuses Ethereum (chain id 1)", async function () {
      const F = await ethers.getContractFactory("SepoliaTestEDM");
      await expect(F.deploy(ethers.ZeroAddress)).to.be.revertedWith("EDMA: Address must not be zero");
      // Hardhat has one chain id, so the check is run with its CHAINID opcode (0x46) replaced by
      // SELFBALANCE (0x47): the new contract then "is on chain 1" when its address holds 1 wei.
      const [holder] = await ethers.getSigners();
      const code = ethers.getBytes((await F.getDeployTransaction(holder.address)).data);
      const at = [];
      for (let i = 0; i < code.length; i++) {
        if (code[i] === 0x46) at.push(i);
        if (code[i] >= 0x60 && code[i] <= 0x7f) i += code[i] - 0x5f; // PUSHn data
      }
      expect(at.length, "one CHAINID in the creation code").to.equal(1);
      code[at[0]] = 0x47;
      const next = async () => ethers.getCreateAddress({ from: holder.address, nonce: await holder.getNonce() });
      await (await holder.sendTransaction({ data: ethers.hexlify(code) })).wait(); // balance 0: another chain
      await network.provider.send("hardhat_setBalance", [await next(), "0x1"]);
      await expect(holder.sendTransaction({ data: ethers.hexlify(code) })).to.be.revertedWith("SepoliaTestEDM: never on Ethereum");
    });
  });

  describe("with the standard bridge and L1EDMBurnLedger", function () {
    const withTestEdm = () => deployBridgeFixture((deploy, admin) => deploy("SepoliaTestEDM", admin.address));
    const escrow = (f) => f.l1Bridge.deposits(f.addr.l1Edm, f.addr.l2Edm);

    it("a deposit locks on L1 (supply unchanged) and mints on L2; a withdrawal unlocks", async function () {
      const f = await loadFixture(withTestEdm);
      await f.fundEdmOnL2(f.alice, e(1000));
      expect(await f.l1Edm.balanceOf(f.addr.l1Bridge)).to.equal(e(1000));
      expect(await f.l1Edm.totalSupply()).to.equal(EDM_SUPPLY); // locked, not burned
      expect(await f.l2Edm.balanceOf(f.alice.address)).to.equal(e(1000));
      await f.relayToL1(await f.edmOut(f.alice, e(400)));
      expect(await f.l1Edm.balanceOf(f.alice.address)).to.equal(e(400));
      expect(await escrow(f)).to.equal(e(600));
      expect(await f.l1Edm.totalSupply()).to.equal(EDM_SUPPLY);
    });

    it("the ledger counts L2 burns and keeps working after a burn on L1", async function () {
      const f = await loadFixture(withTestEdm);
      await f.fundEdmOnL2(f.alice, e(1000));
      await f.l2Edm.connect(f.alice)["burn(uint256)"](e(250));
      await f.l2Edm.reportBurned(400_000);
      await f.relayToL1((await f.l2Messenger.sentCount()) - 1n);
      expect(await f.ledger.burnedOnL2()).to.equal(e(250));
      await f.l1Edm.connect(f.admin).burn(e(10)); // a holder's own burn on L1
      expect(await f.l1Edm.totalSupply()).to.equal(EDM_SUPPLY - e(10));
      expect(await escrow(f)).to.equal(e(1000)); // the bridge's lock is untouched by either burn
    });

    it("tokens under the presale lock cannot be bridged; unlocked ones can", async function () {
      const f = await loadFixture(withTestEdm);
      await f.l1Edm.connect(f.admin).setPresale(f.admin.address);
      await f.l1Edm.connect(f.admin).transferAndVest(f.bob.address, e(100));
      await f.l1Edm.connect(f.bob).approve(f.addr.l1Bridge, e(100));
      const deposit = (amount) => f.l1Bridge.connect(f.bob).bridgeERC20To(f.addr.l1Edm, f.addr.l2Edm, f.bob.address, amount, GAS, "0x");
      await expect(deposit(1n)).to.be.revertedWith("Amount exceeds unlocked balance");
      await f.l1Edm.connect(f.admin).endPresale();
      await expect(deposit(e(20) + 1n)).to.be.reverted;
      await f.relayToL2(await f.edmIn(f.bob, e(20)));
      expect(await f.l2Edm.balanceOf(f.bob.address)).to.equal(e(20));
    });

    it("tokens given to the bridge by the presale lock only themselves: withdrawals still work", async function () {
      const f = await loadFixture(withTestEdm);
      await f.fundEdmOnL2(f.alice, e(1000));
      await f.l1Edm.connect(f.admin).setPresale(f.admin.address);
      await f.l1Edm.connect(f.admin).transferAndVest(f.addr.l1Bridge, e(5000));
      await f.relayToL1(await f.edmOut(f.alice, e(1000)));
      expect(await f.l1Edm.balanceOf(f.alice.address)).to.equal(e(1000));
    });
  });
});
