// Step 5a — what the EDMA deployment needs on L2 before script/Deploy.s.js can run with its
// public-network rails on:
//   1. L2 gas money for the EDMA deployer: an L1→L2 deposit through the L1StandardBridge
//      (fundDevAccounts is false: nobody has ETH on L2 until somebody deposits).
//   2. An admin that has code: a 2-of-3 Safe v1.3.0 on L2. The Safe singletons are preinstalled
//      in the genesis; the proxy factory is not, so it is deployed first through the
//      preinstalled SafeSingletonFactory and must land on its canonical address.
// The EDM token is no longer made here: step 5b deploys a stand-in EDM on L1 and the real L2EDM
// (script/bridge/deploy-edm.js) before the main deployment, so BurnReserve is built on L2EDM.
// Writes /run/edma/prereq.json.
const fs = require("fs");
const { context, ensureL2Balance, ensureL2Transfers, ensureSafeProxyFactory, createSafe, writeJson, L2_CHAIN_ID } = require("./lib");

async function main() {
  const c = await context();
  const out = { l2ChainId: L2_CHAIN_ID, safePreinstalls: {} };

  console.log("[1] L1→L2 deposit: gas money for the EDMA deployer");
  const deposit = await ensureL2Balance(c, "EDMA_DEPLOYER", "0.2", "1.5");
  if (deposit) out.deposit = deposit;
  // L2 gas money for the accounts that send L2 transactions later (plain L2 transfers).
  // The keeper needs more than its own L2 alarm level (0.01 ETH) to stay "ok" in its health output.
  await ensureL2Transfers(c, "EDMA_DEPLOYER", [["SAFE_OWNER_1", "0.02"], ["EDMA_OPERATOR", "0.05"], ["KEEPER", "0.05"], ["ENERGY_PRODUCER", "0.01"]]);

  console.log("[2] Safe on L2 (chain " + L2_CHAIN_ID + ")");
  const deployerL2 = c.wallet("EDMA_DEPLOYER", c.l2); // made after the transfers above: its nonce is read fresh
  const factory = await ensureSafeProxyFactory(c, deployerL2);
  out.safePreinstalls = factory.preinstalls;
  if (factory.proxyFactoryDeployedHere) out.proxyFactoryDeployedHere = true;
  const owners = ["SAFE_OWNER_1", "SAFE_OWNER_2", "SAFE_OWNER_3"].map((r) => c.address(r));
  const known = fs.existsSync("/run/edma/prereq.json") ? JSON.parse(fs.readFileSync("/run/edma/prereq.json", "utf8")).safe : null;
  const s = await createSafe(c, deployerL2, owners, 2, "EDMA testnet rehearsal admin Safe", known);
  Object.assign(out, { safe: s.safe, safeOwners: s.owners, safeThreshold: s.threshold });

  writeJson("/run/edma/prereq.json", out);
  console.log("     ✓ wrote .run/edma/prereq.json");
}

main().catch((e) => { console.error(`\n✗ prepare-l2 failed: ${e.message}`); process.exit(1); });
