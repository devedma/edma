// ── EDMA bridge — deploy L1EDSD (EDSD on Ethereum) ──────────────────────────────
// Deploys src/bridge/L1EDSD.sol on the L1 the rollup settles on, after checking both chains:
// the L1StandardBridge proxy is paired with this L2's bridge, and the L2 token is EDSD (6
// decimals, not bridge-mintable). Same code as the main deployment (lib.js, deployL1EDSD): the
// L1 deployer is the first default admin, grants PAUSER_ROLE to GUARDIAN_ADDRESS, and when
// ADMIN_ADDRESS is someone else starts the two-step hand-over to it; the deployer never holds
// PAUSER_ROLE and its admin leaves it when ADMIN_ADDRESS calls acceptDefaultAdminTransfer() on L1.
// The run FAILS (exit 1) if, at the end, L1EDSD has no pauser — on every network.
// It is REFUSED, before anything is sent, while USDvf is closed (decision D-30: EDSD is deployed
// with transfersOpen() false and the L2StandardBridge can never receive it): the EDSD admin calls
// openTransfers() (one-way) first, then this script deploys L1EDSD.
// Reads everything back and writes bridge-addresses.json into the --out directory. Deploys
// nothing on L2 and changes nothing that exists.
//
// Run with --network <the L2> (it is read, not written); the L1 comes from EDMA_L1_RPC_URL.
//   scripts/docker-hardhat.sh --devnet --out <dir> --only "src script" \
//       --env EDMA_L1_RPC_URL=http://l1:8545 --env L1_STANDARD_BRIDGE=<L1StandardBridgeProxy> \
//       --env GUARDIAN_ADDRESS=<pause key> \
//       -- run script/bridge/deploy-l1-edsd.js --network edma_devnet
// Environment and safety rails: see README.md in this directory.
const hre = require("hardhat");
const B = require("./lib");

async function main() {
  const o = await B.optionsFromEnv(hre);
  const edsd = o.edsd || B.edsdFromDeployment(o.l2ChainId);
  if (!edsd) throw new Error("EDSD_ADDRESS is required: USDvf on the L2 (no deployment file for this chain was found)");
  // Also checked inside deployL1EDSD; said here first, in the operator's terms.
  if (!(await B.edsdTransfersOpen(o.l2Provider, edsd))) {
    throw new Error(`USDvf is closed (D-30): the admin must call openTransfers() first (the EDSD contract ${edsd}: transfersOpen() is false). Nothing was sent.`);
  }
  const result = await B.deployL1EDSD(hre, {
    l1Signer: o.l1Signer, l2Provider: o.l2Provider, l1Bridge: o.l1Bridge, l2Bridge: o.l2Bridge, edsd,
    name: o.l1EdsdName, symbol: o.l1EdsdSymbol, admin: o.admin, adminDelay: o.adminDelay, guardian: o.guardian,
    allowEoaAdmin: o.allowEoaAdmin, keys: o.keys, log: console.log,
  });
  console.log(`\nL1EDSD ${result.address} on L1 chain ${result.l1ChainId}: ${result.checks.length} checks passed`);
  console.log(`  pauser: ${result.guardian} holds PAUSER_ROLE (tx ${result.guardianTx})`);
  console.log(`  default admin: ${result.admin}${result.pendingAdmin ? `, hand-over to ${result.pendingAdmin} pending (tx ${result.handoverTx})` : ""}`);
  for (const p of result.pending) console.log(`  STILL TO DO (by the admin): ${p}`);
  const file = B.writeOut("bridge-addresses.json", { l1Edsd: result });
  if (file) console.log(`written: ${file}`);
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
