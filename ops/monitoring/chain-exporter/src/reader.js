"use strict";
// Chain access for the exporter: plain JSON-RPC over fetch (Node 22) and ethers v6 for ABI
// encoding only. Distinguishes an RPC failure (counted as an RPC error of that chain) from a
// contract revert (the endpoint works; the read is wrong or the contract is not what we think).

const { Interface } = require("ethers");

class RevertError extends Error {
  constructor(msg) {
    super(msg);
    this.revert = true;
  }
}

class RpcError extends Error {
  constructor(msg) {
    super(msg);
    this.rpc = true;
  }
}

const ifaceCache = new Map();
function fragmentFor(signature) {
  let f = ifaceCache.get(signature);
  if (!f) {
    const iface = new Interface([signature]);
    let fn = null;
    iface.forEachFunction((x) => { fn = x; });
    f = { iface, fn };
    ifaceCache.set(signature, f);
  }
  return f;
}

function isRevert(err) {
  if (!err) return false;
  // geth / reth: code 3 with data; anvil and others: -32000/-32015 "execution reverted".
  if (err.code === 3) return true;
  return /revert/i.test(String(err.message || ""));
}

class Reader {
  constructor({ urls, timeoutMs = 10000, fetchImpl }) {
    this.urls = urls; // { l1, l2, rollup }
    this.timeoutMs = timeoutMs;
    this.fetch = fetchImpl || globalThis.fetch;
    this.stats = {};
    this.id = 1;
  }

  has(chain) {
    return Boolean(this.urls[chain]);
  }

  stat(chain) {
    if (!this.stats[chain]) this.stats[chain] = { requests: 0, errors: 0, reverts: 0 };
    return this.stats[chain];
  }

  async rpc(chain, method, params = []) {
    const url = this.urls[chain];
    if (!url) throw new RpcError(`no RPC configured for ${chain}`);
    const st = this.stat(chain);
    st.requests++;
    let res, body;
    try {
      res = await this.fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: this.id++, method, params }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      body = await res.json();
    } catch (e) {
      st.errors++;
      throw new RpcError(`${chain} ${method}: ${e.name === "TimeoutError" ? "timeout" : e.message}`);
    }
    if (body && body.error) {
      if (method === "eth_call" && isRevert(body.error)) {
        st.reverts++;
        throw new RevertError(`${chain} eth_call reverted: ${body.error.message}`);
      }
      st.errors++;
      throw new RpcError(`${chain} ${method}: ${body.error.code} ${body.error.message}`);
    }
    if (!res.ok) {
      st.errors++;
      throw new RpcError(`${chain} ${method}: HTTP ${res.status}`);
    }
    return body.result;
  }

  /// Calls a view function given as a human-readable signature, e.g.
  /// "function paused() view returns (bool)". One output → that value; several → an array.
  async call(chain, to, signature, args = []) {
    const { iface, fn } = fragmentFor(signature);
    const data = iface.encodeFunctionData(fn, args);
    const raw = await this.rpc(chain, "eth_call", [{ to, data }, "latest"]);
    if (raw === "0x") throw new RevertError(`${chain} ${fn.name} at ${to}: empty return (no code?)`);
    let out;
    try {
      out = iface.decodeFunctionResult(fn, raw);
    } catch (e) {
      throw new RevertError(`${chain} ${fn.name} at ${to}: cannot decode (${e.shortMessage || e.message})`);
    }
    return fn.outputs.length === 1 ? out[0] : Array.from(out);
  }

  async balance(chain, address) {
    return BigInt(await this.rpc(chain, "eth_getBalance", [address, "latest"]));
  }

  async blockNumber(chain) {
    return Number(BigInt(await this.rpc(chain, "eth_blockNumber", [])));
  }

  async block(chain, tag, full = false) {
    const t = typeof tag === "number" ? "0x" + tag.toString(16) : tag;
    return this.rpc(chain, "eth_getBlockByNumber", [t, full]);
  }

  async logs(chain, filter) {
    const hex = (n) => "0x" + n.toString(16);
    return this.rpc(chain, "eth_getLogs", [{ ...filter, fromBlock: hex(filter.fromBlock), toBlock: hex(filter.toBlock) }]);
  }
}

module.exports = { Reader, RevertError, RpcError, isRevert };
