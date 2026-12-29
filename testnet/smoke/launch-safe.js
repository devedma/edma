// The launch's Safe step (scripts/launch-safe.sh --send) — the owners' admin Safe on L2 chain 7410,
// created WITHOUT a Safe application: no Safe app serves a new chain, and creating a Safe needs
// no owner's signature — only the owners' ADDRESSES (SAFE_OWNER_n_ADDRESS of roles.env) and
// somebody who pays the gas. Here that is the EDMA deployer, whose key a human typed:
//   1. L2 gas money for the deployer (an L1→L2 deposit through the L1StandardBridge, if needed);
//   2. the Safe proxy factory, which is not in the genesis, at its canonical address;
//   3. a SafeL2 v1.3.0 proxy for the owners with the threshold EDMA_SAFE_THRESHOLD.
// The same three functions build the rehearsal's Safe (smoke/prepare-l2.js). Idempotent: a second
// run finds the deposit made, the factory present and the Safe recorded in /run/edma/safe.json.
// The deployer gets no power over the Safe. Writes /run/edma/safe.json; the owner then puts
// EDMA_ADMIN_SAFE_ADDRESS=<safe> into roles.env.
//   node launch-safe.js              all three
//   node launch-safe.js --gas-only   step 5a of the launch (the Safe exists by then): 1, and the L2
//                                    gas money of the accounts that will send L2 transactions —
//                                    EDMA_LAUNCH_L2_ROLE_GAS, "ROLE:ETH …", SAFE_OWNERS meaning
//                                    every owner: without it the owners could not approve the
//                                    hand-over, nor the guardian pause
const fs = require("fs");
const { context, ensureL2Balance, ensureL2Transfers, ensureSafeProxyFactory, createSafe, writeJson, L2_CHAIN_ID } = require("./lib");

const OUT = "/run/edma/safe.json";

async function main() {
  const c = await context();
  if (!c.launch) throw new Error("launch-safe.js is the launch's step: the rehearsal builds its Safe in prepare-l2.js");
  const owners = [];
  for (let i = 1; ; i++) {
    let a;
    try { a = c.address(`SAFE_OWNER_${i}`); } catch (_) { break; }
    owners.push(a);
  }
  if (process.argv.includes("--gas-only")) {
    console.log("[1] L2 gas money for the EDMA deployer");
    await ensureL2Balance(c, "EDMA_DEPLOYER", process.env.EDMA_LAUNCH_L2_MIN_ETH, process.env.EDMA_LAUNCH_L2_DEPOSIT_ETH);
    console.log("[2] L2 gas money for the accounts that send L2 transactions (EDMA_LAUNCH_L2_ROLE_GAS)");
    const list = [];
    for (const entry of (process.env.EDMA_LAUNCH_L2_ROLE_GAS || "").split(/\s+/).filter(Boolean)) {
      const [role, eth] = entry.split(":");
      if (!role || !/^\d+(\.\d+)?$/.test(eth || "")) throw new Error(`EDMA_LAUNCH_L2_ROLE_GAS: "${entry}" is not ROLE:ETH`);
      if (role === "SAFE_OWNERS") for (const o of owners) list.push([o, eth]);
      else list.push([role, eth]);
    }
    await ensureL2Transfers(c, "EDMA_DEPLOYER", list);
    return;
  }
  const threshold = Number(process.env.EDMA_SAFE_THRESHOLD);
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > owners.length) {
    throw new Error(`EDMA_SAFE_THRESHOLD ${process.env.EDMA_SAFE_THRESHOLD} does not fit ${owners.length} owner(s) (SAFE_OWNER_n_ADDRESS)`);
  }
  if (new Set(owners.map((o) => o.toLowerCase())).size !== owners.length) throw new Error("two SAFE_OWNER_n_ADDRESS are the same account");

  console.log("[1] L2 gas money for the EDMA deployer");
  const deposit = await ensureL2Balance(c, "EDMA_DEPLOYER", process.env.EDMA_LAUNCH_L2_MIN_ETH, process.env.EDMA_LAUNCH_L2_DEPOSIT_ETH);
  console.log(`[2] Safe contracts on L2 (chain ${L2_CHAIN_ID})`);
  const deployerL2 = c.wallet("EDMA_DEPLOYER", c.l2);
  const factory = await ensureSafeProxyFactory(c, deployerL2);
  console.log(`[3] The admin Safe: ${threshold} of ${owners.length}`);
  const known = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, "utf8")).safe : null;
  const s = await createSafe(c, deployerL2, owners, threshold, `EDMA testnet admin Safe ${owners.join(",").toLowerCase()} ${threshold}`, known);
  writeJson(OUT, { l2ChainId: L2_CHAIN_ID, safe: s.safe, safeOwners: s.owners, safeThreshold: s.threshold, createdBy: c.address("EDMA_DEPLOYER"),
    proxyFactoryDeployedHere: factory.proxyFactoryDeployedHere, deposit: deposit || undefined });
  console.log(`     ✓ wrote .run/edma/safe.json — put EDMA_ADMIN_SAFE_ADDRESS=${s.safe} into roles.env`);
}

main().catch((e) => { console.error(`\n✗ launch-safe failed: ${e.message}`); process.exit(1); });
