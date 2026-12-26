"use strict";
// Stub JSON-RPC upstream for the proxy test. ROLE=replica|sequencer.
// 8545 and 8546: JSON-RPC over HTTP (answers say which role served them) and WebSocket upgrade
// handshakes (held open). 9000: control, not reachable through the proxy:
//   GET /log → everything received; POST /reset; POST /stale?on=1|0 → latest block old/new.
const http = require("http");
const crypto = require("crypto");

const ROLE = process.env.ROLE || "replica";
let log = [];
let stale = false;
const sockets = new Set();

function answer(call) {
  if (call.id === undefined) return null;
  const now = Math.floor(Date.now() / 1000);
  let result;
  switch (call.method) {
    case "eth_chainId": result = "0x1cf2"; break;
    case "eth_getBlockByNumber": result = { number: "0x64", timestamp: "0x" + (stale ? now - 3600 : now - 1).toString(16) }; break;
    case "eth_sendRawTransaction": result = "0x" + "ab".repeat(32); break;
    default: result = { servedBy: ROLE, method: call.method };
  }
  return { jsonrpc: "2.0", id: call.id, result, servedBy: ROLE };
}

function rpcServer(port) {
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      let parsed;
      try { parsed = JSON.parse(body); } catch { parsed = null; }
      log.push({ port, path: req.url, method: req.method, headers: req.headers, body: parsed });
      if (!parsed) { res.writeHead(400); return res.end(); }
      const out = Array.isArray(parsed) ? parsed.map(answer).filter(Boolean) : answer(parsed);
      // answer batches in reverse order: JSON-RPC allows it, and the proxy must cope
      const payload = Array.isArray(out) ? out.reverse() : out;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    });
  });
  srv.on("upgrade", (req, socket) => {
    log.push({ port, path: req.url, method: "UPGRADE", headers: req.headers });
    const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
  });
  srv.listen(port, "0.0.0.0");
}

rpcServer(8545);
rpcServer(8546);

http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/log") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify(log));
  }
  if (u.pathname === "/reset") { log = []; res.writeHead(204); return res.end(); }
  if (u.pathname === "/stale") { stale = u.searchParams.get("on") === "1"; res.writeHead(204); return res.end(); }
  if (u.pathname === "/ready") { res.writeHead(200); return res.end(ROLE); }
  res.writeHead(404);
  res.end();
}).listen(9000, "0.0.0.0");

console.log(`stub ${ROLE} listening on 8545, 8546 (rpc/ws) and 9000 (control)`);
