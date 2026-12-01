// Loads the deployment scripts for the tests in this directory. Not a test file.
//
// The scripts live in script/, which scripts/docker-hardhat.sh copies by default
// (--only "src test script"). A run with --only "src test" leaves script/ out: these tests then
// cannot run and are reported as PENDING (skipped) with the reason, instead of breaking the suite.
const fs = require("fs");
const path = require("path");

const scriptDir = path.resolve(__dirname, "../../script");
const available = fs.existsSync(path.join(scriptDir, "lib", "deploy.js"));

const load = (name) => require(path.join(scriptDir, name));

/// `describe`, or `describe.skip` with the reason in the title when script/ is not there.
function describeWithScripts(title, body) {
  if (available) return describe(title, body);
  return describe.skip(`${title} — SKIPPED: script/ was not copied (run with --only "src test script")`, body);
}

const quiet = () => {};

module.exports = { available, load, describeWithScripts, quiet };
