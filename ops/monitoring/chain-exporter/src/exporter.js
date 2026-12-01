"use strict";
// EDMA chain exporter: polls L1, L2 and op-node every EDMA_EXPORTER_POLL_SECONDS and serves the
// last snapshot on /metrics (Prometheus scrapes never cause chain reads). /healthz is 200 while
// passes complete; 503 when no pass has completed for 3 intervals.

const fs = require("fs");
const http = require("http");
const { loadConfig } = require("./config");
const { Reader } = require("./reader");
const { Collector } = require("./collect");

function redact(url) {
  if (!url) return url;
  try {
    const u = new URL(url);
    const auth = u.username || u.password ? "***:***@" : "";
    // API keys sit in the path or query of hosted providers' URLs.
    const p = u.pathname.length > 12 ? u.pathname.slice(0, 9) + "…" : u.pathname;
    return `${u.protocol}//${auth}${u.host}${p}${u.search ? "?…" : ""}`;
  } catch {
    return "<unparseable>";
  }
}

function createServer(getState) {
  return http.createServer((req, res) => {
    const st = getState();
    if (req.url === "/metrics") {
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4" });
      res.end(st.text || "edma_exporter_up 1\n");
    } else if (req.url === "/healthz") {
      const fresh = st.lastPassAt && Date.now() - st.lastPassAt < 3 * st.pollMs + 5000;
      res.writeHead(fresh ? 200 : 503, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: fresh ? "ok" : "stale", lastPassAt: st.lastPassAt, lastError: st.lastError || null }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
}

async function main() {
  const cfg = loadConfig(process.env, (p) => JSON.parse(fs.readFileSync(p, "utf8")));
  const reader = new Reader({ urls: { l1: cfg.l1RpcUrl, l2: cfg.l2RpcUrl, rollup: cfg.rollupRpcUrl }, timeoutMs: cfg.rpcTimeoutMs });
  const log = (m) => console.log(`${new Date().toISOString()} ${m}`);
  const collector = new Collector(cfg, reader, undefined, log);
  const st = { text: null, lastPassAt: null, pollMs: cfg.pollSeconds * 1000, lastError: null };

  log(`EDMA chain exporter: l1=${redact(cfg.l1RpcUrl)} l2=${redact(cfg.l2RpcUrl)} rollup=${redact(cfg.rollupRpcUrl)} poll=${cfg.pollSeconds}s`);
  log(`watching ${cfg.accounts.length} accounts; L2 contracts: ${Object.entries(cfg.l2).filter(([, v]) => v).map(([k]) => k).join(", ") || "none"}; L1 contracts: ${Object.entries(cfg.l1).filter(([, v]) => v).map(([k]) => k).join(", ") || "none"}`);

  const server = createServer(() => st);
  server.listen(cfg.port, cfg.host, () => log(`listening on ${cfg.host}:${cfg.port}`));

  let stopping = false;
  const stop = () => {
    stopping = true;
    server.close();
    setTimeout(() => process.exit(0), 200).unref();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  while (!stopping) {
    const started = Date.now();
    try {
      const snap = await collector.collect();
      st.text = snap.render();
      st.lastPassAt = Date.now();
      st.lastError = null;
    } catch (e) {
      st.lastError = e.message;
      log(`pass failed: ${e.message}`);
    }
    const wait = Math.max(1000, st.pollMs - (Date.now() - started));
    await new Promise((r) => setTimeout(r, wait));
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}

module.exports = { createServer, redact };
