// ── EDMA L2 — a 16-attestor record exported to L1 ────────────────────────────────
// Run AFTER script/demo.js (or on its own) on a deployment that has the L1 leg: verifies one
// claim attested by the maximum of 16 attestors of 16 organisations and exports the record and
// its attestor list. That attestor message is the largest the exporter can send; relaying it
// (script/relay) measures PoVMirror.receiveAttestors at its worst case against the exporter's
// per-call floor for 16 attestors, 5,560,000 gas (1,200,000 before the Amsterdam re-sizing). The logic is script/lib/export-max.js (runExportMax).
//
// Kept out of the main demo on purpose: it needs an application, a schema and 16 attestors of
// its own, which would bury the trade and energy story.
//
// Usage (see scripts/docker-hardhat.sh):
//   scripts/docker-hardhat.sh --devnet --out <dir> -- run script/demo-export-max.js --network edma_devnet
//
// Environment: EDMA_ADDRESSES, EDMA_OUT_DIR (writes export-max-log.json), EDMA_L1_RPC_URL — as
// for script/demo.js. Local chains only. Exits non-zero if a check fails.
const fs = require("fs");
const hre = require("hardhat");
const { defaultAddressesPath, writeOut } = require("./lib/common");
const { runExportMax } = require("./lib/export-max");

async function main() {
  const file = process.env.EDMA_ADDRESSES || defaultAddressesPath(hre.network.name);
  if (!fs.existsSync(file)) {
    throw new Error(`address file not found: ${file}\n  Deploy first (script/Deploy.s.js) or set EDMA_ADDRESSES to the file's path.`);
  }
  const deployment = JSON.parse(fs.readFileSync(file, "utf8"));
  const l1Provider = process.env.EDMA_L1_RPC_URL ? new hre.ethers.JsonRpcProvider(process.env.EDMA_L1_RPC_URL) : undefined;
  const summary = await runExportMax(hre, deployment, { l1Provider });
  const written = writeOut("export-max-log.json", summary);
  if (written) console.log(`\n   summary written to ${written}`);
  if (!summary.ok) throw new Error(`${summary.failures.length} check(s) failed:\n  - ${summary.failures.join("\n  - ")}`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`\n✗ EXPORT-MAX FAILED: ${error && error.message ? error.message : error}`);
    process.exit(1);
  });
}

module.exports = { runExportMax };
