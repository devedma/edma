#!/usr/bin/env node
// Offline check of Safe Transaction Builder batch files (lib/txbuilder.js): the app's import rules
// and its meta.checksum, recomputed here. Nothing is sent anywhere.
//   node script/ops/txbuilder-check.js [--chain-id <id>] [--safe <address>] [--json] <file> [<file> …]
// Exit 0 when every file is valid, 1 when one is not, 2 on a usage error.
const fs = require("fs");
const tb = require("./lib/txbuilder");

function main(argv, out = (l) => process.stdout.write(l + "\n")) {
  const opts = {}, files = [];
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--chain-id") opts.chainId = argv[++i];
    else if (a === "--safe") opts.safe = argv[++i];
    else if (a === "--json") json = true;
    else if (a.startsWith("--")) { out(`unknown option ${a}`); return 2; }
    else files.push(a);
  }
  if (files.length === 0 || (opts.chainId !== undefined && !/^[0-9]+$/.test(String(opts.chainId)))) {
    out("usage: txbuilder-check.js [--chain-id <id>] [--safe <address>] [--json] <file> [<file> …]");
    return 2;
  }
  const results = files.map((file) => {
    let r;
    try { r = tb.validateBatchFile(fs.readFileSync(file, "utf8"), opts); } catch (e) { r = { ok: false, errors: [e.message], warnings: [], checksum: null }; }
    return { file, ...r };
  });
  if (json) out(JSON.stringify({ source: tb.SOURCE, results }, null, 2));
  else for (const r of results) {
    out(`${r.ok ? "OK  " : "FAIL"} ${r.file}${r.checksum ? `  checksum ${r.checksum}` : ""}`);
    for (const e of r.errors) out(`     ✗ ${e}`);
    for (const w of r.warnings) out(`     ! ${w}`);
  }
  return results.every((r) => r.ok) ? 0 : 1;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { main };
