"use strict";
// Proves the RPC edge behaves as configured: run by run.sh inside the test Compose project.
// PROXY = the nginx under test; stubs record what reached them (control port 9000).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");

const PROXY = process.env.PROXY || "http://proxy:8080";
const REPLICA = "http://stub-replica:9000";
const SEQUENCER = "http://stub-sequencer:9000";
const CONF = process.env.CONF_DIR || "/conf";

// The limits as configured (read from the files, not repeated here).
const limits = fs.readFileSync(`${CONF}/limits.conf`, "utf8");
const locations = fs.readFileSync(`${CONF}/rpc-locations.conf`, "utf8");
const RATE = Number(/zone=rpc_per_ip:\S+ rate=(\d+)r\/s/.exec(limits)[1]);
const BURST = Number(/limit_req zone=rpc_per_ip burst=(\d+)/.exec(locations)[1]);
const MAX_BATCH = Number(/js_var \$edma_max_batch (\d+);/.exec(limits)[1]);
const MAX_BODY_KB = Number(/client_max_body_size (\d+)k;/.exec(limits)[1]);
const MAX_CONN = Number(/limit_conn conn_per_ip (\d+);/.exec(locations)[1]);
const ALLOWED = (() => {
  const src = fs.readFileSync(`${CONF}/rpc.js`, "utf8");
  const body = /const ALLOWED = \[([\s\S]*?)\];/.exec(src)[1];
  return [...body.matchAll(/"([a-z0-9_A-Z]+)"/g)].map((m) => m[1]);
})();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Functional tests pace themselves below the configured rate so that only the rate test hits it.
const pace = () => sleep(Math.ceil(1000 / RATE) + 20);

async function rpc(body, { raw = false, headers = {} } = {}) {
  await pace();
  const res = await fetch(PROXY + "/", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: raw ? body : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, headers: res.headers, text };
}
const call = (method, id = 1, params = []) => ({ jsonrpc: "2.0", id, method, params });
const logOf = async (stub) => (await fetch(stub + "/log")).json();
const reset = async () => { await fetch(REPLICA + "/reset", { method: "POST" }); await fetch(SEQUENCER + "/reset", { method: "POST" }); };
const calls = (log) => log.filter((e) => e.method === "POST").flatMap((e) => (Array.isArray(e.body) ? e.body : [e.body])).map((c) => c.method);

function upgrade(path) {
  return new Promise((resolve, reject) => {
    const u = new URL(PROXY);
    const req = http.request({ host: u.hostname, port: u.port, path, headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==" } });
    req.on("upgrade", (res, socket) => resolve({ status: res.statusCode, socket }));
    req.on("response", (res) => { res.resume(); resolve({ status: res.statusCode, socket: null }); });
    req.on("error", reject);
    req.end();
  });
}

test("configuration read from the files", () => {
  assert.ok(RATE > 0 && BURST > 0 && MAX_BATCH > 1 && MAX_BODY_KB > 0 && MAX_CONN > 0);
  assert.ok(ALLOWED.includes("eth_sendRawTransaction") && ALLOWED.includes("eth_call"));
  for (const m of ALLOWED) assert.doesNotMatch(m, /^(admin|debug|personal|txpool|engine|miner|trace)_/);
  console.log(`# limits: ${RATE} r/s, burst ${BURST}, batch ${MAX_BATCH}, body ${MAX_BODY_KB}k, ${MAX_CONN} connections per IP; ${ALLOWED.length} methods allowed`);
});

test("an allowed read goes to the replica, nothing to the sequencer", async () => {
  await reset();
  const r = await rpc(call("eth_blockNumber", 7));
  assert.equal(r.status, 200);
  assert.equal(r.json.id, 7);
  assert.equal(r.json.servedBy, "replica");
  assert.deepEqual(calls(await logOf(REPLICA)), ["eth_blockNumber"]);
  assert.deepEqual(calls(await logOf(SEQUENCER)), []);
});

test("every allowed method except eth_sendRawTransaction reaches the replica", async () => {
  await reset();
  for (const m of ALLOWED.filter((x) => x !== "eth_sendRawTransaction")) {
    const r = await rpc(call(m));
    assert.equal(r.status, 200, m);
    assert.equal(r.json.error, undefined, m);
  }
  assert.equal(calls(await logOf(REPLICA)).length, ALLOWED.length - 1);
  assert.deepEqual(calls(await logOf(SEQUENCER)), []);
});

test("refused methods: -32601, and no upstream sees them", async () => {
  await reset();
  const refused = [
    "admin_nodeInfo", "admin_addPeer", "admin_startSequencer", "debug_traceTransaction", "debug_setHead",
    "personal_unlockAccount", "personal_sign", "txpool_content", "txpool_inspect", "engine_forkchoiceUpdatedV3",
    "engine_getPayloadV4", "miner_setMaxDASize", "trace_block", "optimism_syncStatus", "eth_sendTransaction",
    "eth_sign", "eth_signTransaction", "eth_subscribe", "eth_accounts", "ETH_BLOCKNUMBER", "eth_blockNumber ",
  ];
  for (const m of refused) {
    const r = await rpc(call(m, 3));
    assert.equal(r.status, 200, m);
    assert.equal(r.json.error.code, -32601, m);
    assert.equal(r.json.id, 3);
  }
  assert.deepEqual(calls(await logOf(REPLICA)), []);
  assert.deepEqual(calls(await logOf(SEQUENCER)), []);
});

test("malformed requests", async () => {
  await reset();
  let r = await rpc("{not json", { raw: true });
  assert.equal(r.status, 400);
  assert.equal(r.json.error.code, -32700);
  r = await rpc([]);
  assert.equal(r.status, 400);
  assert.equal(r.json.error.code, -32600);
  r = await rpc({ jsonrpc: "2.0", id: 1 });
  assert.equal(r.json.error.code, -32601);
  r = await rpc({ jsonrpc: "2.0", id: 1, method: 5 });
  assert.equal(r.json.error.code, -32601);
  r = await rpc("null", { raw: true });
  assert.equal(r.json.error.code, -32601);
  assert.deepEqual(calls(await logOf(REPLICA)), []);
});

test("eth_sendRawTransaction goes to the sequencer", async () => {
  await reset();
  const r = await rpc(call("eth_sendRawTransaction", 9, ["0x02f8"]));
  assert.equal(r.status, 200);
  assert.equal(r.json.servedBy, "sequencer");
  assert.deepEqual(calls(await logOf(SEQUENCER)), ["eth_sendRawTransaction"]);
  assert.deepEqual(calls(await logOf(REPLICA)), []);
});

test("client headers are not forwarded upstream", async () => {
  await reset();
  await rpc(call("eth_chainId"), { headers: { Cookie: "session=secret", Authorization: "Bearer x", "X-Forwarded-For": "1.2.3.4" } });
  const [e] = await logOf(REPLICA);
  assert.equal(e.headers.cookie, undefined);
  assert.equal(e.headers.authorization, undefined);
  assert.equal(e.headers["x-forwarded-for"], undefined);
  assert.equal(e.headers["content-type"], "application/json");
});

test("batches: reads to the replica; mixed batches split and merged in request order", async () => {
  await reset();
  let r = await rpc([call("eth_blockNumber", 1), call("eth_chainId", 2), call("eth_gasPrice", 3)]);
  assert.equal(r.status, 200);
  assert.equal(r.json.length, 3);
  assert.deepEqual(calls(await logOf(SEQUENCER)), []);

  await reset();
  r = await rpc([call("eth_blockNumber", "a"), call("eth_sendRawTransaction", "b", ["0x01"]), { jsonrpc: "2.0", method: "eth_chainId" }, call("eth_chainId", "c")]);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.map((x) => x.id), ["a", "b", "c"], "order of the request, notification omitted");
  assert.deepEqual(r.json.map((x) => x.servedBy), ["replica", "sequencer", "replica"]);
  assert.deepEqual(calls(await logOf(SEQUENCER)), ["eth_sendRawTransaction"]);
  assert.deepEqual(calls(await logOf(REPLICA)).sort(), ["eth_blockNumber", "eth_chainId", "eth_chainId"]);

  await reset();
  r = await rpc([call("eth_sendRawTransaction", 1, ["0x01"]), call("eth_sendRawTransaction", 2, ["0x02"])]);
  assert.deepEqual(r.json.map((x) => x.servedBy).sort(), ["sequencer", "sequencer"]);
  assert.deepEqual(calls(await logOf(REPLICA)), []);
});

test("a batch with one refused method is refused whole", async () => {
  await reset();
  const r = await rpc([call("eth_blockNumber", 1), call("debug_traceTransaction", 2), call("eth_sendRawTransaction", 3, ["0x01"])]);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.map((x) => x.error.code), [-32600, -32601, -32600]);
  assert.deepEqual(calls(await logOf(REPLICA)), []);
  assert.deepEqual(calls(await logOf(SEQUENCER)), []);
});

test("batch size limit: the configured maximum passes, one more is refused", async () => {
  await reset();
  const mk = (n) => Array.from({ length: n }, (_, i) => call("eth_blockNumber", i + 1));
  let r = await rpc(mk(MAX_BATCH));
  assert.equal(r.status, 200);
  assert.equal(r.json.length, MAX_BATCH);
  r = await rpc(mk(MAX_BATCH + 1));
  assert.equal(r.status, 400);
  assert.equal(r.json.error.code, -32600);
  assert.match(r.json.error.message, new RegExp(`at most ${MAX_BATCH}`));
  assert.equal(calls(await logOf(REPLICA)).length, MAX_BATCH);
});

test("request size limit: just under passes, over is 413", async () => {
  await reset();
  const pad = (bytes) => JSON.stringify(call("eth_call", 1, [{ to: "0x" + "00".repeat(20), data: "0x" + "a".repeat(bytes) }, "latest"]));
  let r = await rpc(pad(MAX_BODY_KB * 1024 - 400), { raw: true });
  assert.equal(r.status, 200);
  r = await rpc(pad(MAX_BODY_KB * 1024 + 1), { raw: true });
  assert.equal(r.status, 413);
  assert.equal(calls(await logOf(REPLICA)).length, 1);
});

test("HTTP methods, paths and CORS", async () => {
  await pace();
  let res = await fetch(PROXY + "/");
  assert.equal(res.status, 405);
  await pace();
  res = await fetch(PROXY + "/", { method: "OPTIONS", headers: { Origin: "https://dapp.example", "Access-Control-Request-Method": "POST" } });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  assert.match(res.headers.get("access-control-allow-methods"), /POST/);
  assert.match(res.headers.get("access-control-allow-headers"), /Content-Type/i);
  const r = await rpc(call("eth_chainId"), { headers: { Origin: "https://dapp.example" } });
  assert.equal(r.headers.get("access-control-allow-origin"), "*");
  for (const p of ["/admin", "/_replica", "/_sequencer", "/_ws", "/metrics", "/debug"]) {
    await pace();
    res = await fetch(PROXY + p, { method: "POST", body: JSON.stringify(call("admin_nodeInfo")) });
    assert.equal(res.status, 404, p);
  }
  assert.equal(res.headers.get("server"), "nginx", "no version in the Server header");
});

test("health: 200 while the replica's head is fresh, 503 when stale", async () => {
  await pace();
  let res = await fetch(PROXY + "/health");
  assert.equal(res.status, 200);
  assert.equal((await res.json()).status, "ok");
  await fetch(REPLICA + "/stale?on=1", { method: "POST" });
  await pace();
  res = await fetch(PROXY + "/health");
  assert.equal(res.status, 503);
  assert.equal((await res.json()).status, "stale");
  await fetch(REPLICA + "/stale?on=0", { method: "POST" });
});

test("WebSocket upgrades on / and /ws reach the replica's WS port", async () => {
  await reset();
  for (const p of ["/", "/ws"]) {
    await pace();
    const { status, socket } = await upgrade(p);
    assert.equal(status, 101, p);
    socket.destroy();
  }
  const ups = (await logOf(REPLICA)).filter((e) => e.method === "UPGRADE");
  assert.deepEqual(ups.map((e) => [e.port, e.path]), [[8546, "/"], [8546, "/"]]);
  assert.deepEqual(calls(await logOf(SEQUENCER)), []);
});

test("per-IP connection limit: the configured number of WebSockets, then 429", async () => {
  await sleep(1500);
  const held = [];
  let refused = 0;
  for (let i = 0; i < MAX_CONN + 5; i++) {
    await pace();
    const { status, socket } = await upgrade("/ws");
    if (status === 101) held.push(socket);
    else if (status === 429) refused++;
  }
  for (const s of held) s.destroy();
  assert.equal(held.length, MAX_CONN);
  assert.equal(refused, 5);
  await sleep(500);
});

test("per-IP rate limit: a burst beyond rate+burst gets 429", async () => {
  await sleep(BURST / RATE * 1000 + 1000); // let the bucket drain
  // 8 parallel clients (below the connection limit, so only limit_req can refuse) send N requests
  // back to back, far faster than RATE. nginx must serve the burst plus what the rate refills
  // while the run lasts, and refuse the rest with 429.
  const N = BURST * 2 + 20;
  const results = [];
  let next = 0;
  const t0 = Date.now();
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (next < N) {
      next++;
      const r = await fetch(PROXY + "/", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(call("eth_blockNumber")) });
      await r.arrayBuffer();
      results.push(r.status);
    }
  }));
  const elapsed = (Date.now() - t0) / 1000;
  const ok = results.filter((s) => s === 200).length;
  const limited = results.filter((s) => s === 429).length;
  const expected = BURST + 1 + RATE * elapsed;
  console.log(`# ${N} requests in ${elapsed.toFixed(2)} s: ${ok} × 200, ${limited} × 429 (expected ≈ ${expected.toFixed(1)} served)`);
  assert.equal(ok + limited, N);
  assert.ok(limited > 0, "the limit must refuse something");
  assert.ok(ok >= BURST && ok <= Math.ceil(expected) + 2, `served ${ok}, expected ${BURST}…${Math.ceil(expected) + 2}`);
});
