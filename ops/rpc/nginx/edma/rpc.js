// EDMA public RPC edge: JSON-RPC method allow-list, batch limit, routing of
// eth_sendRawTransaction to the sequencer, and a freshness health check. Runs in nginx njs.
//
// Variables read (set in limits.conf): $edma_max_batch, $edma_health_max_age.

// Read methods a wallet, dapp, bridge UI or explorer needs, plus eth_sendRawTransaction.
// Anything else is refused: admin_, debug_, personal_, txpool_, engine_, miner_, trace_,
// eth_sign*, eth_sendTransaction, eth_accounts' signing relatives, eth_subscribe over HTTP, ...
const ALLOWED = [
  "eth_blockNumber", "eth_call", "eth_chainId", "eth_config", "eth_createAccessList", "eth_estimateGas",
  "eth_feeHistory", "eth_gasPrice", "eth_maxPriorityFeePerGas", "eth_blobBaseFee",
  "eth_getBalance", "eth_getBlockByHash", "eth_getBlockByNumber", "eth_getBlockReceipts",
  "eth_getBlockTransactionCountByHash", "eth_getBlockTransactionCountByNumber",
  "eth_getCode", "eth_getLogs", "eth_getProof", "eth_getStorageAt",
  "eth_getTransactionByBlockHashAndIndex", "eth_getTransactionByBlockNumberAndIndex",
  "eth_getTransactionByHash", "eth_getTransactionCount", "eth_getTransactionReceipt",
  "eth_getUncleCountByBlockHash", "eth_getUncleCountByBlockNumber",
  "eth_newFilter", "eth_newBlockFilter", "eth_getFilterChanges", "eth_getFilterLogs", "eth_uninstallFilter",
  "eth_syncing", "eth_protocolVersion",
  "eth_sendRawTransaction",
  "net_version", "net_listening", "web3_clientVersion", "web3_sha3",
];
const ALLOWED_SET = {};
for (const m of ALLOWED) ALLOWED_SET[m] = true;
const SEND_RAW = "eth_sendRawTransaction";

function num(r, name, dflt) {
  const v = r.variables[name];
  const n = v === undefined || v === "" ? NaN : Number(v);
  return isNaN(n) ? dflt : n;
}

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id === undefined ? null : id, error: { code: code, message: message } };
}

function reply(r, status, body) {
  r.headersOut["Content-Type"] = "application/json";
  r.return(status, JSON.stringify(body));
}

function isAllowed(call) {
  return call !== null && typeof call === "object" && typeof call.method === "string" && ALLOWED_SET[call.method] === true;
}

/// Splits a batch whose calls go to two upstreams, then merges the two answers back into the
/// order of the request (matched by id; notifications have no answer).
async function mixedBatch(r, calls) {
  const toSeq = [], toRep = [];
  for (const c of calls) (c.method === SEND_RAW ? toSeq : toRep).push(c);
  const [seq, rep] = await Promise.all([
    r.subrequest("/_sequencer", { method: "POST", body: JSON.stringify(toSeq) }),
    r.subrequest("/_replica", { method: "POST", body: JSON.stringify(toRep) }),
  ]);
  const parse = (res, part) => {
    if (res.status !== 200) return part.map((c) => rpcError(c.id, -32603, "upstream error " + res.status));
    try {
      const v = JSON.parse(res.responseText);
      return Array.isArray(v) ? v : [v];
    } catch (e) {
      return part.map((c) => rpcError(c.id, -32603, "upstream returned invalid JSON"));
    }
  };
  const pool = parse(seq, toSeq).concat(parse(rep, toRep));
  const out = [];
  for (const c of calls) {
    if (c.id === undefined) continue; // notification
    const i = pool.findIndex((x) => x && JSON.stringify(x.id) === JSON.stringify(c.id));
    if (i >= 0) out.push(pool.splice(i, 1)[0]);
    else out.push(rpcError(c.id, -32603, "no answer from upstream"));
  }
  reply(r, 200, out);
}

async function handle(r) {
  if (r.method === "OPTIONS") {
    r.return(204);
    return;
  }
  if (r.method !== "POST") {
    reply(r, 405, rpcError(null, -32600, "JSON-RPC over HTTP POST only"));
    return;
  }
  const text = r.requestText;
  if (text === undefined || text === null) {
    // the body did not fit in client_body_buffer_size (cannot happen while it equals client_max_body_size)
    reply(r, 413, rpcError(null, -32600, "request too large"));
    return;
  }
  let req;
  try {
    req = JSON.parse(text);
  } catch (e) {
    reply(r, 400, rpcError(null, -32700, "parse error"));
    return;
  }
  const batch = Array.isArray(req);
  const calls = batch ? req : [req];
  if (batch && calls.length === 0) {
    reply(r, 400, rpcError(null, -32600, "empty batch"));
    return;
  }
  const maxBatch = num(r, "edma_max_batch", 20);
  if (batch && calls.length > maxBatch) {
    reply(r, 400, rpcError(null, -32600, "batch too large: at most " + maxBatch + " calls"));
    return;
  }
  const denied = calls.filter((c) => !isAllowed(c));
  if (denied.length) {
    const msg = (c) => (c && typeof c.method === "string" ? "method not allowed: " + c.method.slice(0, 64) : "invalid request");
    if (!batch) {
      reply(r, 200, rpcError(calls[0] && calls[0].id, isAllowed(calls[0]) ? -32600 : -32601, msg(calls[0])));
      return;
    }
    // A batch with one refused call is refused as a whole: nothing reaches the node.
    reply(r, 200, calls.map((c) => isAllowed(c)
      ? rpcError(c.id, -32600, "batch refused: it contains a method that is not allowed")
      : rpcError(c && c.id, -32601, msg(c))));
    return;
  }
  const raw = calls.filter((c) => c.method === SEND_RAW).length;
  if (raw === 0) r.internalRedirect("@replica");
  else if (raw === calls.length) r.internalRedirect("@sequencer");
  else await mixedBatch(r, calls);
}

/// 200 while the replica answers and its newest block is younger than $edma_health_max_age
/// seconds; 503 otherwise. Body: {status, block, ageSeconds}.
async function health(r) {
  const maxAge = num(r, "edma_health_max_age", 60);
  let res;
  try {
    res = await r.subrequest("/_replica", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBlockByNumber", params: ["latest", false] }) });
  } catch (e) {
    reply(r, 503, { status: "down", error: String(e) });
    return;
  }
  if (res.status !== 200) {
    reply(r, 503, { status: "down", upstreamStatus: res.status });
    return;
  }
  try {
    const b = JSON.parse(res.responseText).result;
    const age = Math.floor(Date.now() / 1000) - parseInt(b.timestamp, 16);
    const block = parseInt(b.number, 16);
    reply(r, age <= maxAge ? 200 : 503, { status: age <= maxAge ? "ok" : "stale", block: block, ageSeconds: age });
  } catch (e) {
    reply(r, 503, { status: "down", error: "unexpected answer" });
  }
}

export default { handle, health, ALLOWED };
