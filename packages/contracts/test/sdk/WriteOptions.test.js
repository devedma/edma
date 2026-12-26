// @edma/sdk 0.7.0 against real deployed contracts in the Hardhat network: how writes are sent
// and how long they wait. Transaction overrides (nonce, gas, fees) through `withTxOptions`, the
// wait policy (confirmations, finality "safe" / "finalized" and the reorganisation check of
// `waitForFinality`), the receipt `settle` builds from its own transaction, and the default
// validity window of an attestation (min(3600, the schema's maxAgeSeconds)).
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const h = require("../helpers/fixture");
const sdk = require("./_sdk");

const { EdmaClient, RegistryClient } = sdk;
const id = (s) => ethers.id(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function rejectionOf(fn) {
  try {
    await fn();
  } catch (e) {
    return e;
  }
  throw new Error("expected an error");
}

describe("SDK write options, finality and receipts (0.7.0)", function () {
  let f, addresses, reader, asOperator, asAdmin, asStranger;

  beforeEach(async function () {
    f = await loadFixture(h.deployFixture);
    addresses = { settlement: await f.settlement.getAddress(), gate: await f.gate.getAddress(), edsd: await f.edsd.getAddress() };
    reader = new EdmaClient(addresses, ethers.provider);
    asOperator = new EdmaClient(addresses, f.operator);
    asAdmin = new EdmaClient(addresses, f.admin);
    asStranger = new EdmaClient(addresses, f.stranger);
  });

  const create = (client, orderId) => client.createOrder(orderId, f.supplier.address, h.CORRIDOR, h.PO_TOTAL, h.standardMilestones());

  /** Signed evidence for a milestone of a funded order (the SDK signs, with the schema's attestors). */
  async function evidence(orderId, milestoneId) {
    const povHash = sdk.povHashOf({ order: orderId, milestone: milestoneId });
    const factHash = sdk.billOfLadingFactHash({ blId: orderId, containerIds: ["C1"], voyageId: "V1" });
    const claim = await reader.claimFor(orderId, milestoneId, povHash, factHash);
    const issuedAt = await reader.latestBlockTimestamp();
    const attestations = [];
    for (const [signer, role] of f.signersOf[claim.schemaId]) {
      attestations.push(await (await reader.attestorSigner(signer)).attest(claim, role, { issuedAt }));
    }
    return { povHash, factHash, attestations };
  }

  describe("checkWriteOptions / withTxOptions", function () {
    it("bad options are refused before anything is sent, naming the field", function () {
      const bad = [
        [{ nonce: -1 }, "nonce"],
        [{ nonce: 1.5 }, "nonce"],
        [{ gasLimit: -1n }, "gasLimit"],
        [{ gasPrice: 1n, maxFeePerGas: 2n }, "cannot be combined"],
        [{ confirmations: 0 }, "confirmations"],
        [{ timeoutMs: 0 }, "timeoutMs"],
        [{ finality: "unsafe" }, "finality"],
        [{ value: 1n }, "value is not supported"],
      ];
      for (const [options, words] of bad) {
        expect(() => sdk.checkWriteOptions(options), JSON.stringify(options, (k, v) => (typeof v === "bigint" ? `${v}n` : v))).to.throw(words);
        expect(() => asOperator.withTxOptions(options)).to.throw(words);
      }
      expect(sdk.checkWriteOptions({ nonce: 0, gasLimit: 21000, maxFeePerGas: 1n, confirmations: 1, finality: "finalized" })).to.be.an("object");
    });

    it("withTxOptions returns a copy: the client itself is unchanged; options merge over the copy's", async function () {
      const c = asOperator.withTxOptions({ gasLimit: 900_000n });
      expect(c).to.be.instanceOf(EdmaClient);
      expect(c).to.not.equal(asOperator);
      expect(asOperator.txOptions).to.deep.equal({});
      expect(c.txOptions).to.deep.equal({ gasLimit: 900_000n });
      expect(c.withTxOptions({ finality: "safe" }).txOptions).to.deep.equal({ gasLimit: 900_000n, finality: "safe" });
      expect(c.addresses).to.deep.equal(asOperator.addresses);
      // the clients it holds carry the options too
      expect(c.pov.txOptions).to.deep.equal({ gasLimit: 900_000n });
      expect(c.settlementRoles.txOptions).to.deep.equal({ gasLimit: 900_000n });
      expect(asOperator.pov.txOptions).to.deep.equal({});
      const registry = new RegistryClient(await f.registry.getAddress(), f.admin);
      expect(registry.withTxOptions({ nonce: 3 })).to.be.instanceOf(RegistryClient);
    });
  });

  describe("transaction overrides", function () {
    it("gasLimit and EIP-1559 fees are used as given; legacy gasPrice makes a type-0 transaction", async function () {
      const r1 = await create(asOperator.withTxOptions({ gasLimit: 1_234_567n, maxFeePerGas: ethers.parseUnits("50", "gwei"), maxPriorityFeePerGas: 7n }), id("opt.1"));
      const t1 = await ethers.provider.getTransaction(r1.txHash);
      expect(t1.gasLimit).to.equal(1_234_567n);
      expect(t1.maxFeePerGas).to.equal(ethers.parseUnits("50", "gwei"));
      expect(t1.maxPriorityFeePerGas).to.equal(7n);
      expect(t1.type).to.equal(2);
      expect(r1.blockHash).to.equal((await ethers.provider.getBlock(r1.blockNumber)).hash);

      const r2 = await create(asOperator.withTxOptions({ gasPrice: ethers.parseUnits("20", "gwei") }), id("opt.2"));
      const t2 = await ethers.provider.getTransaction(r2.txHash);
      expect(t2.type).to.equal(0);
      expect(t2.gasPrice).to.equal(ethers.parseUnits("20", "gwei"));
    });

    it("a nonce is used by the copy's first transaction and counted up, across the clients it holds", async function () {
      const n = await ethers.provider.getTransactionCount(f.admin.address);
      const c = asAdmin.withTxOptions({ nonce: n });
      const a = await c.setTreasury(f.recipient.address);
      const b = await c.edsdRoles.grantRole("PAUSER", f.stranger.address); // a held client: same counter
      const d = await c.settlementRoles.grantRole("PAUSER", f.stranger.address);
      expect((await ethers.provider.getTransaction(a.txHash)).nonce).to.equal(n);
      expect((await ethers.provider.getTransaction(b.txHash)).nonce).to.equal(n + 1);
      expect((await ethers.provider.getTransaction(d.txHash)).nonce).to.equal(n + 2);
      // a fresh copy starts again at the nonce it was given: the node refuses it (used)
      const e = await rejectionOf(() => asAdmin.withTxOptions({ nonce: n }).setTreasury(f.treasury.address));
      expect(e).to.not.be.instanceOf(sdk.EdmaRevertError);
      expect(e.message).to.match(/nonce/i);
      // a revert is still decoded with options set, and does not use up the nonce
      const next = await ethers.provider.getTransactionCount(f.stranger.address);
      const s = asStranger.withTxOptions({ nonce: next, gasLimit: 500_000n });
      const revert = await rejectionOf(() => create(s, id("opt.3")));
      expect(revert).to.be.instanceOf(sdk.EdmaRevertError);
    });

    it("the bridge and burn clients take the options too", async function () {
      const bridge = new sdk.EdmClient({ l2Edm: f.recipient.address }, { l2: f.admin });
      expect(bridge.withTxOptions({ gasLimit: 1n })).to.be.instanceOf(sdk.EdmClient);
      const burn = new sdk.BurnReserveClient(f.recipient.address, f.admin);
      const copy = burn.withTxOptions({ nonce: 5 });
      expect(copy.roles.txOptions).to.deep.equal({ nonce: 5 });
      expect(burn.roles.txOptions).to.deep.equal({});
    });
  });

  describe("waiting: confirmations and finality", function () {
    it("confirmations: 2 returns only once another block is on top", async function () {
      const pending = create(asOperator.withTxOptions({ confirmations: 2 }), id("opt.conf"));
      let done = false;
      pending.then(() => (done = true), () => (done = true));
      let mined = 0;
      while (!done && mined < 50) {
        await sleep(100);
        if (!done) {
          await network.provider.send("evm_mine");
          mined++;
        }
      }
      const r = await pending;
      expect(mined).to.be.greaterThan(0);
      expect(await ethers.provider.getBlockNumber()).to.be.at.least(r.blockNumber + 1);
    });

    it("finality 'safe' / 'finalized': the write returns once the head covers its block (Hardhat: at once)", async function () {
      const r = await create(asOperator.withTxOptions({ finality: "safe", pollIntervalMs: 50 }), id("opt.safe"));
      const reached = await sdk.waitForFinality(ethers.provider, r, "finalized");
      expect(reached).to.include({ finality: "finalized", blockNumber: r.blockNumber, blockHash: r.blockHash });
      expect(reached.headNumber).to.be.at.least(r.blockNumber);
    });

    it("waitForFinality: a block replaced by a reorganisation is a TransactionReorgedError", async function () {
      const snapshot = await network.provider.send("evm_snapshot");
      const r = await create(asOperator, id("opt.reorg"));
      await network.provider.send("evm_revert", [snapshot]);
      await network.provider.send("evm_mine"); // another block at the same height
      const e = await rejectionOf(() => sdk.waitForFinality(ethers.provider, r, "latest", { pollIntervalMs: 20 }));
      expect(e).to.be.instanceOf(sdk.TransactionReorgedError);
      expect(e).to.include({ txHash: r.txHash, blockNumber: r.blockNumber, expectedBlockHash: r.blockHash, reincludedIn: null });
      expect(e.actualBlockHash).to.equal((await ethers.provider.getBlock(r.blockNumber)).hash);
      expect(e.message).to.contain("is not included any more");
    });

    it("waitForFinality: a head that does not reach the block in time is a FinalityTimeoutError", async function () {
      const head = await ethers.provider.getBlockNumber();
      const e = await rejectionOf(() =>
        sdk.waitForFinality(ethers.provider, { blockNumber: head + 5, blockHash: ethers.ZeroHash.replace(/0$/, "1") }, "safe", { pollIntervalMs: 20, timeoutMs: 150 })
      );
      expect(e).to.be.instanceOf(sdk.FinalityTimeoutError);
      expect(e).to.include({ finality: "safe", blockNumber: head + 5, headNumber: head });
      expect((await rejectionOf(() => sdk.waitForFinality(ethers.provider, { blockNumber: 1 }, "safe"))).message).to.contain("blockHash");
    });
  });

  describe("settle: the receipt comes from the mined transaction", function () {
    /** Count the reads of `getReceipt` the client makes (it should make none). */
    function spyReceiptReads(client) {
      const calls = [];
      const original = client.settlement.getFunction.bind(client.settlement);
      client.settlement.getFunction = (name) => {
        calls.push(typeof name === "string" ? name : name.name);
        return original(name);
      };
      return calls;
    }

    async function settleAndCompare(orderId) {
      const e = await evidence(orderId, h.ON_BOARD);
      const client = new EdmaClient(addresses, f.stranger);
      const calls = spyReceiptReads(client);
      const r = await client.settle(orderId, h.ON_BOARD, e.povHash, e.factHash, e.attestations);
      expect(r.settled).to.equal(true);
      expect(calls).to.not.include("getReceipt");
      expect(r.receipt).to.deep.equal(await reader.getReceipt(r.receiptId));
      return r;
    }

    it("fees split between treasury and burn reserve: equal to getReceipt, without reading it", async function () {
      await create(asOperator, id("rcpt.1"));
      await asOperator.fundOrder(id("rcpt.1"), id("pay.1"));
      const r = await settleAndCompare(id("rcpt.1"));
      expect(r.receipt.fee).to.be.greaterThan(0n);
      expect(r.receipt.treasuryAmount + r.receipt.burnReserveAmount).to.equal(r.receipt.fee);
    });

    it("treasury and burn reserve at one address, and a zero fee: still equal to getReceipt", async function () {
      await asAdmin.setBurnReserve(f.treasury.address);
      await create(asOperator, id("rcpt.2"));
      await asOperator.fundOrder(id("rcpt.2"), id("pay.2"));
      const same = await settleAndCompare(id("rcpt.2"));
      expect(same.receipt.treasuryAmount).to.be.greaterThan(0n);
      expect(same.receipt.burnReserveAmount).to.be.greaterThan(0n);

      await asAdmin.setCorridorOverride(h.CORRIDOR, await asAdmin.milestoneFeeCode(), 0, 150);
      await create(asOperator, id("rcpt.3"));
      await asOperator.fundOrder(id("rcpt.3"), id("pay.3"));
      const free = await settleAndCompare(id("rcpt.3"));
      expect(free.receipt).to.include({ fee: 0n, treasuryAmount: 0n, burnReserveAmount: 0n });
    });
  });

  describe("attestation validity: default min(3600, schema maxAgeSeconds)", function () {
    const claimOf = (schemaId) => ({ appId: h.TRADE_APP, subject: id("ttl.subject"), schemaId, povHash: id("p"), factHash: id("f") });

    it("reads the schema through the signer's provider; 3600 when it cannot", async function () {
      const signer = await reader.attestorSigner(f.carrier);
      expect(sdk.DEFAULT_ATTESTATION_TTL_SECONDS).to.equal(3600);
      // ON_BOARD allows 3600 s, CUSTOMS 7200 s: both give 3600
      expect(await signer.defaultTtlSeconds(claimOf(h.SCHEMA_ON_BOARD))).to.equal(3600);
      expect(await signer.defaultTtlSeconds(claimOf(h.SCHEMA_CUSTOMS))).to.equal(3600);
      // a schema that allows 900 s: 900
      const s = await f.registry.getSchema(h.TRADE_APP, h.SCHEMA_ON_BOARD);
      const SHORT = id("schema.trade.short.v1");
      await f.registry.connect(f.appOwner).setSchema(h.TRADE_APP, SHORT, {
        requiredRoles: [...s.requiredRoles], minAttestations: s.minAttestations, maxAgeSeconds: 900,
        factType: s.factType, purpose: s.purpose, globalFact: s.globalFact, active: s.active,
      });
      expect(await signer.defaultTtlSeconds(claimOf(SHORT))).to.equal(900);
      const issuedAt = await reader.latestBlockTimestamp();
      const a = await signer.attest(claimOf(SHORT), h.ROLE_CARRIER, { issuedAt });
      expect(a.expiresAt - a.issuedAt).to.equal(900);
      // explicit values win
      expect((await signer.attest(claimOf(h.SCHEMA_ON_BOARD), h.ROLE_CARRIER, { issuedAt, ttlSeconds: 5000 })).expiresAt).to.equal(issuedAt + 5000);
      expect((await signer.attest(claimOf(h.SCHEMA_ON_BOARD), h.ROLE_CARRIER, { issuedAt, expiresAt: issuedAt + 10 })).expiresAt).to.equal(issuedAt + 10);
      // unknown schema: 3600
      expect(await signer.defaultTtlSeconds(claimOf(id("no.such.schema")))).to.equal(3600);
      // no provider (an offline key): 3600
      const offline = new sdk.AttestorSigner(ethers.Wallet.createRandom(), 31337, addresses.gate, addresses.settlement);
      expect(await offline.defaultTtlSeconds(claimOf(h.SCHEMA_ON_BOARD))).to.equal(3600);
      expect((await offline.attest(claimOf(h.SCHEMA_ON_BOARD), h.ROLE_CARRIER, { issuedAt })).expiresAt).to.equal(issuedAt + 3600);
      // a gate address that is not a gate: the read fails, 3600
      const wrong = new sdk.AttestorSigner(f.carrier, 31337, f.recipient.address, addresses.settlement);
      expect(await wrong.defaultTtlSeconds(claimOf(h.SCHEMA_ON_BOARD))).to.equal(3600);
    });

    it("a default-window attestation still settles (the gate accepts what the schema allows)", async function () {
      await create(asOperator, id("ttl.order"));
      await asOperator.fundOrder(id("ttl.order"), id("ttl.pay"));
      const e = await evidence(id("ttl.order"), h.ON_BOARD);
      expect(e.attestations[0].expiresAt - e.attestations[0].issuedAt).to.equal(h.MAX_AGE_ON_BOARD);
      expect((await asStranger.settle(id("ttl.order"), h.ON_BOARD, e.povHash, e.factHash, e.attestations)).settled).to.equal(true);
    });
  });
});
