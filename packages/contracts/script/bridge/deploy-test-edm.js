// ── EDMA bridge — deploy the TEST EDM of a public testnet on L1 ─────────────────
// Deploys src/bridge/test/SepoliaTestEDM.sol (a port of the EDM that is live on Ethereum, marked
// as a test token: see that file) on the L1 behind EDMA_L1_RPC_URL, sends the whole supply to
// TEST_EDM_HOLDER_ADDRESS and the ownership to TEST_EDM_OWNER_ADDRESS, reads everything back and
// writes it as `testEdm` into bridge-addresses.json of the --out directory. Its address is then
// the L1_EDM_ADDRESS of deploy-edm.js. Never on Ethereum (chain 1); on any L1 that is not local
// the key, the owner and the holder must be given and the deployer may be neither.
//
//   EDMA_L1_RPC_URL=… EDMA_L1_DEPLOYER_KEY=… scripts/docker-hardhat.sh --out <dir> --only "src script" \
//       --env TEST_EDM_OWNER_ADDRESS=<address> --env TEST_EDM_HOLDER_ADDRESS=<address> \
//       -- run script/bridge/deploy-test-edm.js --network edma_testnet
// (TEST_EDM_* are addresses, not secrets, and are not in the wrapper's pass-through list: --env.
// Hardhat's --network is not used by this script; it only reads the L1.)
const hre = require("hardhat");
const B = require("./lib");

async function main() {
  const o = await B.testEdmOptionsFromEnv(hre);
  const result = await B.deployTestL1Edm(hre, { ...o, log: console.log });
  console.log(`\ntest EDM ${result.address} on L1 chain ${result.l1ChainId} ("${result.name}" / ${result.symbol}): ${result.checks.length} checks passed`);
  console.log(`owner ${result.owner}; holder of the 500,000,000 ${result.symbol}: ${result.holder}`);
  const file = B.writeOut("bridge-addresses.json", { testEdm: result });
  if (file) console.log(`written: ${file}`);
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
