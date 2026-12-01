// Access to the stage functions of the L2→L1 relayer (script/relay/relay.js), which exports
// them for the keeper. Nothing is copied or recompiled: the code that runs is the relayer's.
// EDMA_RELAY_DIR points at another copy of script/relay (the keeper's container mounts it).
"use strict";

const path = require("path");

const NEEDED = [
  "makeContext", "loadItems", "readState", "describeState", "findGame", "prove", "tryResolve", "finalizeCheck", "finalizeBlocker",
  "finalize", "replay", "relayOutcome", "revertReason",
];

function relayDir() {
  return process.env.EDMA_RELAY_DIR || path.join(__dirname, "..", "relay");
}

let cached = null;

function loadRelay(dir = relayDir()) {
  if (cached && cached.dir === dir) return cached.api;
  const relay = require(path.join(dir, "relay.js"));
  const missing = NEEDED.filter((n) => typeof relay[n] !== "function");
  if (missing.length) {
    throw new Error(`${path.join(dir, "relay.js")} does not export ${missing.join(", ")}: the relayer and the keeper are out of step`);
  }
  const api = { ...relay, via: "exports", lib: require(path.join(dir, "lib.js")) };
  cached = { dir, api };
  return api;
}

module.exports = { loadRelay, NEEDED };
