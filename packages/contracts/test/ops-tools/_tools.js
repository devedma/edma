// Shared set-up of test/ops-tools: runs the operator tools of script/ops in-process against the
// production-shaped deployment of test/ops/_drill.js (Hardhat network; "L1" = the same chain).
// Not a test file. Needs script/ copied: run with --only "src test script".
const fs = require("fs");
const os = require("os");
const path = require("path");
const hre = require("hardhat");
const { ethers } = hre;
const drill = require("../ops/_drill");

const opsDir = path.resolve(__dirname, "../../script/ops");
const available = drill.available && fs.existsSync(path.join(opsDir, "cli.js"));
const describeTools = (title, body) =>
  available ? describe(title, body) : describe.skip(`${title} — SKIPPED: script/ not copied (--only "src test script")`, body);

let abis;
const ops = () => ({
  cli: require(path.join(opsDir, "cli.js")),
  core: require(path.join(opsDir, "lib/core.js")),
  calls: require(path.join(opsDir, "lib/calls.js")),
  weekly: require(path.join(opsDir, "lib/weekly.js")),
  roles: require(path.join(opsDir, "lib/roles.js")),
});
function getAbis() {
  if (!abis) abis = ops().core.abisFromHre(hre);
  return abis;
}

/// Run `cli.js <argv>` in-process. Returns { code, lines, text, json } (json when --json was given).
async function run(argv, { dep, signers, l1 = ethers.provider, extraDeps = {} } = {}) {
  const lines = [];
  const code = await ops().cli.main(argv, { deployment: dep, l2: ethers.provider, l1, abis: getAbis(), signers, out: (l) => lines.push(l), ...extraDeps });
  const text = lines.join("\n");
  let json;
  if (argv.includes("--json")) json = JSON.parse(text);
  return { code, lines, text, json };
}

function tmpFile(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-tools-"));
  return path.join(dir, name);
}

/// address (lowercase) → contract name, for decoding Safe batches.
function contractsByAddress(dep) {
  const m = {};
  for (const [n, a] of Object.entries(dep.contracts)) if (a) m[a.toLowerCase()] = n;
  if (dep.export && dep.export.mirror) m[dep.export.mirror.toLowerCase()] = "PoVMirror";
  if (dep.bridge && dep.bridge.L1EDSD) m[dep.bridge.L1EDSD.toLowerCase()] = "L1EDSD";
  return m;
}

const messages = (json) => json.findings.map((x) => x.message);
const errors = (json) => json.findings.filter((x) => x.severity === "error").map((x) => x.message);

module.exports = { ...drill, available, describeTools, ops, getAbis, run, tmpFile, contractsByAddress, messages, errors };
