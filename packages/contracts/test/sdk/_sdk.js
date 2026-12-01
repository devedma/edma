// Loads the built @edma/sdk for the tests. Not a test file.
//
// scripts/docker-hardhat.sh mounts only packages/contracts into its container, so the tests
// cannot reach packages/sdk. packages/sdk/scripts/build.sh compiles the SDK (tsc, in Docker) and
// puts a copy of the JavaScript in test/sdk/dist: that copy is what is tested here, i.e. the
// real build output, not a re-implementation.
const fs = require("fs");
const path = require("path");

const entry = path.join(__dirname, "dist", "index.js");
if (!fs.existsSync(entry)) {
  throw new Error(
    "test/sdk/dist is missing: build the SDK first with packages/sdk/scripts/build.sh (it runs tsc in Docker)"
  );
}

module.exports = require(entry);
