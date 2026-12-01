"use strict";
// An in-memory stand-in for Reader: contract reads keyed by chain, address and function name.

const { RevertError, RpcError } = require("../src/reader");

const hex = (n) => "0x" + BigInt(n).toString(16);

class FakeReader {
  constructor(chains = ["l1", "l2", "rollup"]) {
    this.chains = new Set(chains);
    this.views = new Map(); // `${chain}:${addr}:${fn}:${args}` → value | Error | function
    this.balances = new Map();
    this.blocks = { l1: new Map(), l2: new Map() };
    this.tags = { l1: {}, l2: {} };
    this.rpcs = new Map(); // `${chain}:${method}` → value | function
    this.logsList = [];
    this.down = new Set();
    this.stats = {};
    this.calls = [];
  }

  has(chain) {
    return this.chains.has(chain);
  }

  st(chain) {
    if (!this.stats[chain]) this.stats[chain] = { requests: 0, errors: 0, reverts: 0 };
    this.stats[chain].requests++;
    if (this.down.has(chain)) {
      this.stats[chain].errors++;
      throw new RpcError(`${chain} down`);
    }
  }

  view(chain, address, fn, value, args = []) {
    this.views.set(`${chain}:${address.toLowerCase()}:${fn}:${args.join(",")}`, value);
    return this;
  }

  async call(chain, address, signature, args = []) {
    this.st(chain);
    const fn = signature.replace(/^function\s+/, "").split("(")[0];
    this.calls.push({ chain, address, fn, args });
    const k = `${chain}:${address.toLowerCase()}:${fn}:${args.map(String).join(",")}`;
    if (!this.views.has(k)) {
      this.stats[chain].reverts++;
      throw new RevertError(`no view ${k}`);
    }
    const v = this.views.get(k);
    if (v instanceof Error) throw v;
    return typeof v === "function" ? v(args) : v;
  }

  async balance(chain, address) {
    this.st(chain);
    const v = this.balances.get(`${chain}:${address.toLowerCase()}`);
    return v === undefined ? 0n : v;
  }

  setBlock(chain, number, timestamp, txs = []) {
    this.blocks[chain].set(number, { number: hex(number), timestamp: hex(timestamp), baseFeePerGas: "0x3b9aca00", transactions: txs });
  }

  async block(chain, tag) {
    this.st(chain);
    if (typeof tag === "number") return this.blocks[chain].get(tag) || null;
    if (tag === "latest") {
      const max = Math.max(...this.blocks[chain].keys());
      return this.blocks[chain].get(max);
    }
    const n = this.tags[chain][tag];
    return n === undefined ? null : this.blocks[chain].get(n);
  }

  async blockNumber(chain) {
    this.st(chain);
    return Math.max(...this.blocks[chain].keys());
  }

  async rpc(chain, method, params) {
    this.st(chain);
    const v = this.rpcs.get(`${chain}:${method}`);
    if (v === undefined) throw new RpcError(`${chain} ${method}: -32601 method not found`);
    return typeof v === "function" ? v(params) : v;
  }

  async logs(chain, filter) {
    this.st(chain);
    return this.logsList.filter((l) => l.address.toLowerCase() === filter.address.toLowerCase() && l.topics[0] === filter.topics[0] && l.blockNumber >= filter.fromBlock && l.blockNumber <= filter.toBlock);
  }
}

module.exports = { FakeReader };
