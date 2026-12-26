"use strict";
// The real Reader (fetch + ethers ABI coding) against a local JSON-RPC stub.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const { Interface } = require("ethers");
const { Reader } = require("../src/reader");
const { createServer, redact } = require("../src/exporter");

function stub(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => handler(JSON.parse(body), res));
    });
    srv.listen(0, "127.0.0.1", () => resolve(srv));
  });
}
const reply = (res, obj, status = 200) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
};

const iface = new Interface([
  "function paused() view returns (bool)",
  "function pendingDefaultAdmin() view returns (address newAdmin, uint48 schedule)",
  "function deposits(address,address) view returns (uint256)",
]);
const ADMIN = "0x8356679D24a21f32208E36cA33EFad46B0Ae3B5a";

test("Reader: ABI round trip, revert vs RPC error, HTTP error, timeout", async (t) => {
  let seen = [];
  const srv = await stub((req, res) => {
    seen.push(req);
    if (req.method === "eth_call") {
      const sel = req.params[0].data.slice(0, 10);
      if (sel === iface.getFunction("paused").selector) return reply(res, { jsonrpc: "2.0", id: req.id, result: iface.encodeFunctionResult("paused", [true]) });
      if (sel === iface.getFunction("pendingDefaultAdmin").selector) return reply(res, { jsonrpc: "2.0", id: req.id, result: iface.encodeFunctionResult("pendingDefaultAdmin", [ADMIN, 1234]) });
      if (sel === iface.getFunction("deposits").selector) {
        // arguments must arrive ABI-encoded
        const [a, b] = iface.decodeFunctionData("deposits", req.params[0].data);
        return reply(res, { jsonrpc: "2.0", id: req.id, result: iface.encodeFunctionResult("deposits", [a === b ? 0n : 42n]) });
      }
      return reply(res, { jsonrpc: "2.0", id: req.id, error: { code: 3, message: "execution reverted", data: "0x" } });
    }
    if (req.method === "eth_getBalance") return reply(res, { jsonrpc: "2.0", id: req.id, result: "0xde0b6b3a7640000" });
    if (req.method === "eth_blockNumber") return reply(res, {}, 502);
    if (req.method === "slow") return setTimeout(() => reply(res, { jsonrpc: "2.0", id: req.id, result: 1 }), 500);
    return reply(res, { jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "method not found" } });
  });
  t.after(() => srv.close());
  const url = `http://127.0.0.1:${srv.address().port}`;
  const r = new Reader({ urls: { l1: url }, timeoutMs: 200 });

  assert.equal(await r.call("l1", ADMIN, "function paused() view returns (bool)"), true);
  const [who, when] = await r.call("l1", ADMIN, "function pendingDefaultAdmin() view returns (address newAdmin, uint48 schedule)");
  assert.equal(who, ADMIN);
  assert.equal(when, 1234n);
  assert.equal(await r.call("l1", ADMIN, "function deposits(address,address) view returns (uint256)", [ADMIN, "0x0000000000000000000000000000000000000001"]), 42n);
  assert.equal(await r.balance("l1", ADMIN), 10n ** 18n);
  assert.equal(seen.find((x) => x.method === "eth_call").params[1], "latest");

  await assert.rejects(r.call("l1", ADMIN, "function totalSupply() view returns (uint256)"), (e) => e.revert === true);
  assert.equal(r.stats.l1.reverts, 1);
  assert.equal(r.stats.l1.errors, 0, "a revert is not an RPC error");

  await assert.rejects(r.rpc("l1", "eth_blockNumber"), (e) => e.rpc === true && /HTTP 502|Unexpected|JSON/.test(e.message));
  await assert.rejects(r.rpc("l1", "admin_nodeInfo"), (e) => e.rpc === true && /-32601/.test(e.message));
  await assert.rejects(r.rpc("l1", "slow"), (e) => e.rpc === true && /timeout/.test(e.message));
  assert.equal(r.stats.l1.errors, 3);
  await assert.rejects(r.rpc("l2", "eth_blockNumber"), /no RPC configured/);
});

test("Reader: unreachable endpoint is an RPC error", async () => {
  const r = new Reader({ urls: { l1: "http://127.0.0.1:1" }, timeoutMs: 500 });
  await assert.rejects(r.rpc("l1", "eth_blockNumber"), (e) => e.rpc === true);
  assert.equal(r.stats.l1.errors, 1);
});

test("HTTP server: /metrics serves the last snapshot, /healthz turns 503 when stale", async (t) => {
  const st = { text: "edma_exporter_up 1\n", lastPassAt: Date.now(), pollMs: 1000 };
  const srv = createServer(() => st);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`;
  let res = await fetch(`${base}/metrics`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "edma_exporter_up 1\n");
  res = await fetch(`${base}/healthz`);
  assert.equal(res.status, 200);
  st.lastPassAt = Date.now() - 60_000;
  res = await fetch(`${base}/healthz`);
  assert.equal(res.status, 503);
  res = await fetch(`${base}/other`);
  assert.equal(res.status, 404);
});

test("redact hides credentials and API keys of provider URLs", () => {
  assert.equal(redact("https://user:pw@rpc.example.test/v2/abcdefghijklmnopqrstuvwxyz"), "https://***:***@rpc.example.test/v2/abcde…");
  assert.equal(redact("http://l1:8545"), "http://l1:8545/");
  assert.equal(redact("https://x.test/?apikey=SECRET"), "https://x.test/?…");
  assert.equal(redact(null), null);
});
