// ── EDMA bridge — deploy L2EDM (+ L1EDMBurnLedger) ──────────────────────────────
// Deploys src/bridge/L1EDMBurnLedger.sol on L1 (unless EDM_BURN_LEDGER=0) and
// src/bridge/L2EDM.sol on the L2, names the token in the ledger, reads everything back and
// writes bridge-addresses.json into the --out directory. Without L1_EDM_ADDRESS a stand-in L1
// EDM (StandInL1EDM, 500M to the L1 deployer, no burn) is deployed first — on local chains, or
// with ALLOW_STANDIN_L1_EDM=1 on an L1 that is not a public Ethereum network (a private
// rehearsal L1); never on chain 1, 11155111, 17000 or 560048.
// It does NOT deploy or change BurnReserve: the reserve takes its EDM address in its
// constructor, so L2EDM must exist before the reserve is deployed (README.md, "changes
// elsewhere").
//
//   scripts/docker-hardhat.sh --devnet --out <dir> --only "src script" \
//       --env EDMA_L1_RPC_URL=http://l1:8545 --env L1_STANDARD_BRIDGE=<L1StandardBridgeProxy> \
//       -- run script/bridge/deploy-edm.js --network edma_devnet
// Environment and safety rails: see README.md in this directory.
const hre = require("hardhat");
const B = require("./lib");

async function main() {
  const o = await B.optionsFromEnv(hre);
  const result = await B.deployEdmBridge(hre, {
    l1Signer: o.l1Signer, l2Signer: o.l2Signer, l1Bridge: o.l1Bridge, l2Bridge: o.l2Bridge, l1Edm: o.l1Edm, allowStandInL1Edm: o.allowStandInL1Edm,
    name: o.l2EdmName, symbol: o.l2EdmSymbol, withLedger: o.withLedger, keys: o.keys, log: console.log,
  });
  console.log(`\nL2EDM ${result.l2Edm.address} on L2 chain ${result.l2ChainId}; ledger ${result.ledger ? result.ledger.address : "none"} on L1 chain ${result.l1ChainId}: ${result.checks.length} checks passed`);
  console.log(`L1 EDM ${result.l1Edm.address}: burn(uint256) selector ${result.l1Edm.hasBurnSelector ? "FOUND in its bytecode" : "not found in its bytecode"} (heuristic; see README.md, the EDM options)`);
  const file = B.writeOut("bridge-addresses.json", { edm: result });
  if (file) console.log(`written: ${file}`);
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
