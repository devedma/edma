"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("fs");
const { loadConfig, resolveAddresses, parseAccounts } = require("../src/config");

const fx = (f) => path.join(__dirname, "fixtures", f);
const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));

test("devnet format: bridge section inline", () => {
  const r = resolveAddresses(readJson(fx("devnet-addresses.json")));
  assert.equal(r.l2.PoVGate, "0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0");
  assert.equal(r.l2.L2EDM, "0x2279B7A0a67DB372996a5FaB50D91eAA73d2eBe6");
  assert.equal(r.l1.L1EDSD, "0xDc64a140Aa3E981100a9becA4E685f962f0cF6C9");
  assert.equal(r.l1.L1EDMBurnLedger, "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512");
  assert.equal(r.l1.PoVMirror, "0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9");
  assert.equal(r.l2.L2StandardBridge, "0x4200000000000000000000000000000000000010");
  assert.equal(r.startBlock, 207);
  assert.match(r.apps.trade, /^0x[0-9a-f]{64}$/);
  assert.equal(r.l1.DisputeGameFactory, null);
});

test("rehearsal format: bridge null, bridge and L1 files separate", () => {
  const r = resolveAddresses(readJson(fx("rehearsal-addresses.json")), readJson(fx("rehearsal-bridge-addresses.json")), readJson(fx("rehearsal-l1.json")));
  assert.equal(r.l2.L2EDM, "0xEaF445F5557B9BbA79Fe45258Ae18C1065D477b4");
  assert.equal(r.l1.L1EDSD, "0xBf155788448A2900283d302E44CCb3Bf1be4Ee1D");
  assert.equal(r.l1.L1EDMBurnLedger, "0x1a2455A62cC101730a2A172CbDBFf813B35A5CCd");
  assert.equal(r.l1.DisputeGameFactory, "0x94ca86f6423d677afbec246525ca933eac2ed43b");
  assert.equal(r.l1.OptimismPortal, "0xa673b9b2f84a232c8fc8ee5f5a0fea1c3c105f21");
  // operator and redeemer are watched on L2, the deployer on both chains
  const roles = r.accounts.map((a) => `${a.role}:${a.chain}`).sort();
  assert.deepEqual(roles, ["deployer:l1", "deployer:l2", "operator:l2", "redeemer:l2"]);
});

test("rehearsal without bridge file: L2EDM unknown (edmKind 'given' is not trusted), no crash", () => {
  const r = resolveAddresses(readJson(fx("rehearsal-addresses.json")));
  assert.equal(r.l2.L2EDM, null);
  assert.equal(r.l1.L1EDSD, null);
  assert.equal(r.l2.EDSD, "0xE34f7b6c622A10Fa98f51f522071131645D7d036");
});

test("missing or empty deployment: everything null, nothing throws", () => {
  for (const dep of [null, {}, { contracts: null, bridge: null, export: null }, { contracts: { PoVGate: "0x0000000000000000000000000000000000000000" } }]) {
    const r = resolveAddresses(dep);
    assert.equal(r.l2.PoVGate, null);
    assert.equal(r.l1.L1EDSD, null);
    assert.deepEqual(r.accounts, []);
    assert.equal(r.startBlock, 0);
  }
});

test("environment overrides win over the files", () => {
  const r = resolveAddresses(readJson(fx("devnet-addresses.json")), null, null, { EDMA_L1EDSD: "0x1111111111111111111111111111111111111111" });
  assert.equal(r.l1.L1EDSD, "0x1111111111111111111111111111111111111111");
});

test("parseAccounts", () => {
  assert.deepEqual(parseAccounts("relayer:both:0x1111111111111111111111111111111111111111"), [
    { role: "relayer", chain: "l1", address: "0x1111111111111111111111111111111111111111" },
    { role: "relayer", chain: "l2", address: "0x1111111111111111111111111111111111111111" },
  ]);
  assert.deepEqual(parseAccounts(""), []);
  assert.throws(() => parseAccounts("x:l3:0x1111111111111111111111111111111111111111"), /bad entry/);
  assert.throws(() => parseAccounts("x:l1:0x12"), /bad entry/);
});

test("loadConfig: env accounts, de-duplication, defaults, bad numbers", () => {
  const env = {
    EDMA_DEPLOYMENT: fx("rehearsal-addresses.json"),
    EDMA_KEEPER_ADDRESS: "0x2222222222222222222222222222222222222222",
    EDMA_WATCH_ACCOUNTS: "operator:l2:0xB98A5F0644BF3a9c34fAedeE63162D37a6B04D7b",
    EDMA_L2_RPC_URL: "http://l2:8545",
  };
  const cfg = loadConfig(env, readJson);
  assert.equal(cfg.port, 9465);
  assert.equal(cfg.pollSeconds, 15);
  assert.equal(cfg.l2RpcUrl, "http://l2:8545");
  assert.equal(cfg.l1RpcUrl, null);
  assert.equal(cfg.accounts.filter((a) => a.role === "operator").length, 1, "duplicate operator removed");
  assert.equal(cfg.accounts.filter((a) => a.role === "keeper").length, 2, "keeper on L1 and L2");
  assert.throws(() => loadConfig({ EDMA_EXPORTER_POLL_SECONDS: "-1" }, readJson), /non-negative/);
  assert.throws(() => loadConfig({ EDMA_DEPLOYMENT: "/nonexistent.json" }, readJson), /cannot read/);
  assert.throws(() => loadConfig({ EDMA_BATCHER_ADDRESS: "0x12" }, readJson), /not an address/);
});
