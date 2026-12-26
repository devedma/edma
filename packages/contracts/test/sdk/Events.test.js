// @edma/sdk 0.7.0 against real deployed contracts in the Hardhat network: reading events.
// Paginated log scans (`scanLogs`, `logPages`: chunks, halving a chunk the node refuses), the
// scan methods that use them with a deployment-block default (`ExporterClient.exportedRecords`,
// `staleRecords`, `exportStaleStatuses`, `RoleAdmin.holdersOf`), `MirrorClient.statusDetail`
// with every kind of block tag, and `EventIndexer`: decoded events from a checkpoint, bounded
// polls, confirmations, and reorganisation detection by block hash with a rewind point.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const h = require("../helpers/fixture");
const X = require("../export/_fixture");
const sdk = require("./_sdk");

const { EdmaClient, EventIndexer, ExporterClient, MirrorClient, GateClient, RecordStatus } = sdk;
const id = (s) => ethers.id(s);

async function rejectionOf(fn) {
  try {
    await fn();
  } catch (e) {
    return e;
  }
  throw new Error("expected an error");
}

/** The Hardhat provider, with every getLogs call recorded; `refuseAbove` blocks per call fail like a provider's range limit. */
function recordingProvider(refuseAbove) {
  const calls = [];
  const provider = new Proxy(ethers.provider, {
    get(target, prop) {
      if (prop === "getLogs") {
        return async (filter) => {
          calls.push([filter.fromBlock, filter.toBlock]);
          if (refuseAbove && filter.toBlock - filter.fromBlock + 1 > refuseAbove) {
            throw new Error(`query exceeds max block range ${refuseAbove}`);
          }
          return target.getLogs(filter);
        };
      }
      const v = target[prop];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return { provider, calls };
}

describe("SDK events: paginated scans and the EventIndexer (0.7.0)", function () {
  describe("scanLogs / logPages", function () {
    let f, settlementAddr, op;
    beforeEach(async function () {
      f = await loadFixture(h.deployFixture);
      settlementAddr = await f.settlement.getAddress();
      op = new EdmaClient({ settlement: settlementAddr, gate: await f.gate.getAddress(), edsd: await f.edsd.getAddress() }, f.operator);
    });

    it("reads in chunks of chunkSize blocks and returns what one getLogs returns", async function () {
      const start = await ethers.provider.getBlockNumber();
      for (let i = 0; i < 5; i++) await op.createOrder(id("scan." + i), f.supplier.address, h.CORRIDOR, h.PO_TOTAL, h.standardMilestones());
      const end = await ethers.provider.getBlockNumber();
      const whole = await ethers.provider.getLogs({ address: settlementAddr, fromBlock: start, toBlock: end });
      expect(whole.length).to.be.greaterThan(4);
      const { provider, calls } = recordingProvider();
      const paged = await sdk.scanLogs(provider, { address: settlementAddr }, { fromBlock: start, toBlock: end, chunkSize: 2 });
      expect(paged.map((l) => [l.blockNumber, l.index])).to.deep.equal(whole.map((l) => [l.blockNumber, l.index]));
      expect(calls.length).to.equal(Math.ceil((end - start + 1) / 2));
      expect(calls[0]).to.deep.equal([start, start + 1]);
      // pages, in order, covering the range exactly
      const pages = [];
      for await (const p of sdk.logPages(ethers.provider, { address: settlementAddr }, { fromBlock: start, toBlock: "latest", chunkSize: 4 })) pages.push(p);
      expect(pages[0].fromBlock).to.equal(start);
      expect(pages.at(-1).toBlock).to.equal(end);
      for (let i = 1; i < pages.length; i++) expect(pages[i].fromBlock).to.equal(pages[i - 1].toBlock + 1);
      expect(sdk.DEFAULT_LOG_CHUNK_SIZE).to.equal(5000);
      for (const bad of [0, -1, 1.5]) {
        expect((await rejectionOf(() => sdk.scanLogs(ethers.provider, {}, { fromBlock: 0, chunkSize: bad }))).message).to.contain("chunkSize");
      }
    });

    it("a chunk the node refuses as too large is halved; any other error is thrown", async function () {
      const start = await ethers.provider.getBlockNumber();
      for (let i = 0; i < 4; i++) await op.createOrder(id("halve." + i), f.supplier.address, h.CORRIDOR, h.PO_TOTAL, h.standardMilestones());
      const end = await ethers.provider.getBlockNumber();
      const { provider, calls } = recordingProvider(2);
      const logs = await sdk.scanLogs(provider, { address: settlementAddr }, { fromBlock: start, toBlock: end, chunkSize: 16 });
      expect(logs.length).to.equal((await ethers.provider.getLogs({ address: settlementAddr, fromBlock: start, toBlock: end })).length);
      const sizes = calls.map(([a, b]) => b - a + 1);
      expect(sizes.some((n) => n > 2)).to.equal(true); // refused at first …
      const refusedUntil = sizes.findIndex((n) => n <= 2);
      expect(sizes.slice(refusedUntil).every((n) => n <= 2)).to.equal(true); // … then halved to what the node takes
      expect(sizes.slice(0, refusedUntil)).to.deep.equal([...sizes.slice(0, refusedUntil)].sort((x, y) => y - x));
      const broken = new Proxy(ethers.provider, {
        get(target, prop) {
          if (prop === "getLogs") return async () => { throw new Error("connection reset"); };
          const v = target[prop];
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      expect((await rejectionOf(() => sdk.scanLogs(broken, {}, { fromBlock: 0, toBlock: 3 }))).message).to.equal("connection reset");
    });

    it("block tags: numbers, bigints, hex and decimal strings, named tags; anything else is refused", async function () {
      const latest = await ethers.provider.getBlockNumber();
      expect(await sdk.resolveBlockNumber(ethers.provider, 3)).to.equal(3);
      expect(await sdk.resolveBlockNumber(ethers.provider, 3n)).to.equal(3);
      expect(await sdk.resolveBlockNumber(ethers.provider, "0x3")).to.equal(3);
      expect(await sdk.resolveBlockNumber(ethers.provider, "3")).to.equal(3);
      expect(await sdk.resolveBlockNumber(ethers.provider, "earliest")).to.equal(0);
      for (const tag of ["latest", "safe", "finalized"]) expect(await sdk.resolveBlockNumber(ethers.provider, tag)).to.equal(latest);
      for (const bad of ["soon", -1, 1.5, "0xzz"]) {
        expect((await rejectionOf(() => sdk.resolveBlockNumber(ethers.provider, bad))).message).to.match(/not a block/);
      }
    });

    it("RoleAdmin.holdersOf / roleHolders paginate (chunkSize) and keep the positional form", async function () {
      const roles = new EdmaClient({ settlement: settlementAddr, gate: await f.gate.getAddress(), edsd: await f.edsd.getAddress() }, ethers.provider).settlementRoles;
      const positional = await roles.holdersOf("OPERATOR", 0, "latest");
      expect(positional).to.deep.equal([f.operator.address]);
      expect(await roles.holdersOf("OPERATOR", { chunkSize: 1 })).to.deep.equal(positional);
      expect(await roles.roleHolders({ chunkSize: 3 })).to.deep.equal(await roles.roleHolders());
    });
  });

  describe("ExporterClient scans and MirrorClient.statusDetail block tags", function () {
    let f, exporterAddr, mirrorAddr, gateAddr;
    beforeEach(async function () {
      f = await loadFixture(X.deployExport);
      exporterAddr = await f.exporter.getAddress();
      mirrorAddr = await f.mirror.getAddress();
      gateAddr = await f.gate.getAddress();
    });

    it("exportedRecords / staleRecords / exportStaleStatuses: chunked, from the deployment block by default", async function () {
      const keeper = new ExporterClient(exporterAddr, f.stranger);
      const r1 = await X.passClaim(f, { subject: id("ev.s1"), factHash: id("ev.f1") });
      await keeper.exportRecord(r1);
      const after1 = await ethers.provider.getBlockNumber();
      const r2 = await X.passClaim(f, { subject: id("ev.s2"), factHash: id("ev.f2") });
      await keeper.exportRecord(r2);
      expect(await keeper.exportedRecords()).to.deep.equal([r1, r2]);
      expect(await keeper.exportedRecords({ chunkSize: 1 })).to.deep.equal([r1, r2]);
      expect(await keeper.exportedRecords(after1 + 1)).to.deep.equal([r2]); // positional form
      expect(await keeper.exportedRecords({ fromBlock: 0, toBlock: after1 })).to.deep.equal([r1]);

      // fromDeployment: scans start at the file's blockNumber
      const file = { chainId: 31337, contracts: { PoVExporter: exporterAddr }, blockNumber: after1 + 1 };
      const fromFile = ExporterClient.fromDeployment(file, f.stranger);
      expect(fromFile.deploymentBlock).to.equal(after1 + 1);
      expect(await fromFile.exportedRecords()).to.deep.equal([r2]);
      expect(await fromFile.exportedRecords({ fromBlock: 0 })).to.deep.equal([r1, r2]);
      expect(ExporterClient.fromDeployment({ contracts: { PoVExporter: exporterAddr } }, f.stranger).deploymentBlock).to.equal(undefined);

      await new GateClient(gateAddr, f.ownerA).revoke(r1, "withdrawn");
      await new GateClient(gateAddr, f.ownerA).revoke(r2, "withdrawn");
      expect((await fromFile.staleRecords()).map((s) => s.recordId)).to.deep.equal([r2]);
      expect((await keeper.staleRecords({ chunkSize: 2 })).map((s) => s.recordId)).to.deep.equal([r1, r2]);
      // the options form carries minGasLimit too
      const limits = await keeper.gasLimits();
      const sent = await fromFile.exportStaleStatuses({ chunkSize: 1, minGasLimit: limits.minStatus + 1 });
      expect(sent.map((s) => s.recordId)).to.deep.equal([r2]);
      expect(await keeper.staleRecords()).to.have.length(1);
      const sentPositional = await keeper.exportStaleStatuses(0, "latest");
      expect(sentPositional.map((s) => s.recordId)).to.deep.equal([r1]);
    });

    it("statusDetail accepts latest / safe / finalized / pending, numbers, bigints, hex; refuses the rest", async function () {
      const mirror = new MirrorClient(mirrorAddr, ethers.provider);
      const r = await X.passClaim(f);
      await new ExporterClient(exporterAddr, f.stranger).exportRecord(r);
      await f.relay(0);
      const latest = await ethers.provider.getBlockNumber();
      for (const tag of [undefined, "latest", "safe", "finalized", latest, BigInt(latest), ethers.toQuantity(latest), String(latest)]) {
        const d = await mirror.statusDetail(r, tag);
        expect(d, String(tag)).to.include({ blockNumber: latest, status: RecordStatus.VALID, storedStatus: RecordStatus.VALID });
      }
      const pending = await mirror.statusDetail(r, "pending");
      expect(pending.status).to.equal(RecordStatus.VALID);
      expect(pending.blockNumber).to.be.at.least(latest);
      // before the relay the record was unknown on L1
      expect((await mirror.statusDetail(r, latest - 1)).status).to.equal(RecordStatus.NONE);
      expect((await rejectionOf(() => mirror.statusDetail(r, "yesterday"))).message).to.contain("not a block tag");
    });
  });

  describe("EventIndexer", function () {
    let f, addresses, op;
    beforeEach(async function () {
      f = await loadFixture(h.deployFixture);
      addresses = { settlement: await f.settlement.getAddress(), gate: await f.gate.getAddress(), edsd: await f.edsd.getAddress() };
      op = new EdmaClient(addresses, f.operator);
    });
    const order = (n) => op.createOrder(id("ix." + n), f.supplier.address, h.CORRIDOR, h.PO_TOTAL, h.standardMilestones());

    it("refuses a bad configuration", function () {
      expect(() => new EventIndexer(ethers.provider, { contracts: {} })).to.throw("at least one contract");
      expect(() => new EventIndexer(ethers.provider, { contracts: { [addresses.edsd]: "NoSuch" } })).to.throw('unknown contract "NoSuch"');
      expect(() => new EventIndexer(ethers.provider, { contracts: { [addresses.edsd]: "EDSD" }, head: "unsafe" })).to.throw("head");
      expect(() => new EventIndexer(ethers.provider, { contracts: { [addresses.edsd]: "EDSD" }, confirmations: -1 })).to.throw("confirmations");
      expect(() => new EventIndexer(null, { contracts: { [addresses.edsd]: "EDSD" } })).to.throw("provider");
    });

    it("fromDeployment: the contracts by name, starting at the file's blockNumber; a missing name is a DeploymentKeyError", async function () {
      const file = { chainId: 31337, blockNumber: 7, contracts: { TradeSettlement: addresses.settlement, EDSD: addresses.edsd, EDM: f.recipient.address } };
      const all = EventIndexer.fromDeployment(file, ethers.provider);
      expect(all.contracts).to.deep.equal({ [addresses.settlement]: "TradeSettlement", [addresses.edsd]: "EDSD" }); // EDM: no ABI, left out
      expect(all.options).to.include({ fromBlock: 7, head: "safe", confirmations: 0, chunkSize: 5000 });
      expect(EventIndexer.fromDeployment(file, ethers.provider, { contracts: ["EDSD"], fromBlock: 0 }).options.fromBlock).to.equal(0);
      expect(() => EventIndexer.fromDeployment(file, ethers.provider, { contracts: ["PoVGate"] })).to.throw(sdk.DeploymentKeyError, "contracts.PoVGate");
    });

    it("poll: decoded events with block, hash and transaction, a checkpoint, then nothing new", async function () {
      const start = await ethers.provider.getBlockNumber() + 1;
      await order(1);
      await op.fundOrder(id("ix.1"), id("ix.pay.1"));
      const ix = new EventIndexer(ethers.provider, { contracts: { [addresses.settlement]: "TradeSettlement", [addresses.edsd]: "EDSD" }, fromBlock: start, chunkSize: 1 });
      const r = await ix.poll(null);
      const head = await ethers.provider.getBlock("latest");
      expect(r).to.include({ fromBlock: start, toBlock: head.number, reorg: null, caughtUp: true });
      expect(r.checkpoint).to.deep.equal({ blockNumber: head.number, blockHash: head.hash, history: [] });
      expect(r.events.map((e) => `${e.contract}.${e.name}`)).to.include.members(["TradeSettlement.OrderCreated", "TradeSettlement.OrderFunded", "EDSD.Transfer"]);
      for (const e of r.events) {
        const block = await ethers.provider.getBlock(e.blockNumber);
        expect(e.blockHash).to.equal(block.hash);
        expect(block.transactions).to.include(e.txHash);
      }
      // ordered by block, then log index
      for (let i = 1; i < r.events.length; i++) {
        const [a, b] = [r.events[i - 1], r.events[i]];
        expect(a.blockNumber < b.blockNumber || (a.blockNumber === b.blockNumber && a.logIndex < b.logIndex)).to.equal(true);
      }
      const again = await ix.poll(r.checkpoint);
      expect(again).to.include({ fromBlock: head.number + 1, toBlock: head.number, caughtUp: true, reorg: null });
      expect(again.events).to.deep.equal([]);
      expect(again.checkpoint).to.equal(r.checkpoint);
      // the checkpoint is plain JSON
      expect(JSON.parse(JSON.stringify(r.checkpoint))).to.deep.equal(r.checkpoint);
    });

    it("events filter, maxBlocksPerPoll, confirmations, one-off scan()", async function () {
      const start = await ethers.provider.getBlockNumber() + 1;
      for (let i = 2; i < 6; i++) await order(i);
      const end = await ethers.provider.getBlockNumber();
      const contracts = { [addresses.settlement]: "TradeSettlement" };
      const small = new EventIndexer(ethers.provider, { contracts, fromBlock: start, maxBlocksPerPoll: 2, events: ["OrderCreated"] });
      let cp = null;
      const seen = [];
      for (let i = 0; i < 10; i++) {
        const r = await small.poll(cp);
        seen.push(...r.events.map((e) => e.args.orderId));
        cp = r.checkpoint;
        if (r.caughtUp) break;
        expect(r.toBlock - r.fromBlock + 1).to.equal(2);
      }
      expect(seen).to.deep.equal([2, 3, 4, 5].map((i) => id("ix." + i)));
      expect(cp.blockNumber).to.equal(end);
      expect(cp.history.length).to.be.greaterThan(0);

      const behind = new EventIndexer(ethers.provider, { contracts, fromBlock: start, confirmations: 2, head: "latest" });
      expect((await behind.poll()).toBlock).to.equal(end - 2);
      const scanned = await new EventIndexer(ethers.provider, { contracts, fromBlock: start, events: ["OrderCreated"] }).scan({ chunkSize: 1 });
      expect(scanned.map((e) => e.args.orderId)).to.deep.equal(seen);
    });

    it("a reorganised checkpoint is reported with the newest earlier checkpoint still on the chain", async function () {
      const contracts = { [addresses.settlement]: "TradeSettlement" };
      const ix = new EventIndexer(ethers.provider, { contracts, fromBlock: await ethers.provider.getBlockNumber(), head: "latest" });
      await order(10);
      const first = await ix.poll(null);
      const snapshot = await network.provider.send("evm_snapshot");
      await op.setFrozen(id("ix.10"), h.ON_BOARD, true, "dispute");
      const second = await ix.poll(first.checkpoint);
      expect(second.events.map((e) => e.name)).to.deep.equal(["MilestoneFrozen"]);
      expect(second.checkpoint.history).to.deep.equal([{ blockNumber: first.checkpoint.blockNumber, blockHash: first.checkpoint.blockHash }]);

      await network.provider.send("evm_revert", [snapshot]);
      await network.provider.send("evm_mine"); // another block at the frozen block's height
      const third = await ix.poll(second.checkpoint);
      expect(third.events).to.deep.equal([]);
      expect(third.reorg.checkpoint).to.deep.equal({ blockNumber: second.checkpoint.blockNumber, blockHash: second.checkpoint.blockHash });
      expect(third.reorg.actualHash).to.equal((await ethers.provider.getBlock(second.checkpoint.blockNumber)).hash);
      expect(third.reorg.rewindTo).to.deep.equal({ blockNumber: first.checkpoint.blockNumber, blockHash: first.checkpoint.blockHash, history: [] });
      expect(third.checkpoint).to.equal(third.reorg.rewindTo);
      // polling on from the rewind point reads the new block: the freeze is gone
      const fourth = await ix.poll(third.checkpoint);
      expect(fourth.reorg).to.equal(null);
      expect(fourth.events).to.deep.equal([]);
      expect(fourth.toBlock).to.equal(second.checkpoint.blockNumber);

      // no earlier checkpoint survives: start over
      const lost = await ix.poll({ blockNumber: first.checkpoint.blockNumber, blockHash: ethers.ZeroHash.replace(/0$/, "2"), history: [] });
      expect(lost.reorg.rewindTo).to.equal(null);
      expect(lost.checkpoint).to.equal(null);
      expect((await rejectionOf(() => ix.poll({ blockNumber: 1 }))).message).to.contain("blockHash");
    });

    it("works on safe and finalized heads (on Hardhat they equal latest)", async function () {
      await order(20);
      for (const head of ["safe", "finalized"]) {
        const r = await new EventIndexer(ethers.provider, { contracts: { [addresses.settlement]: "TradeSettlement" }, head }).poll();
        expect(r.toBlock).to.equal(await ethers.provider.getBlockNumber());
        expect(r.events.some((e) => e.name === "OrderCreated" && e.args.orderId === id("ix.20"))).to.equal(true);
      }
    });
  });
});
