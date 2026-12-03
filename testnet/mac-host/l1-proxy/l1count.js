// Method names of a JSON-RPC request, for the L1 proxy's access log (bin/l1-requests.sh counts
// them). Runs in nginx njs (qjs engine) at log time, from $request_body. Returns:
//   "eth_getBlockByNumber"                  one call
//   "eth_getBlockByNumber,eth_getBalance"   a batch: every call, in order
//   "-"                                     no body (beacon GET requests)
//   "unparsed"                              not JSON
// Only names are returned (sanitised to [A-Za-z0-9_], at most 64 characters each): never
// parameters, addresses, transactions or anything else from the body.
function methods(r) {
  let body;
  try {
    body = r.variables.request_body;
  } catch (e) {
    return "?";
  }
  if (!body) return "-";
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch (e) {
    return "unparsed";
  }
  const calls = Array.isArray(parsed) ? parsed : [parsed];
  const names = calls.map((c) =>
    c && typeof c.method === "string" ? c.method.replace(/[^A-Za-z0-9_]/g, "").slice(0, 64) || "?" : "?");
  return names.length ? names.join(",") : "-";
}

export default { methods };
