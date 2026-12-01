// ── EDMA L2 — deployment ────────────────────────────────────────────────────────
// Deploys and wires the whole current set, reads the wiring back from chain and writes the
// address file:
//
//   PoV core     PoVRegistry, OneClaimLedger, PoVGate (guardian named in the registry)
//   money        EDSD, FeeRouter, BurnReserve (+ a mock EDM token unless EDM_ADDRESS is given)
//   trade        TradeSettlement, registered as the trade application with its four schemas;
//                half of every fee goes to the treasury, half to the BurnReserve contract
//   energy       EnergyLedger, EnergyCertificate, EnergyApplication, registered as its own PoV
//                application with its three schemas
//   export       PoVExporter on L2; PoVMirror on L1 when EDMA_L1_RPC_URL and EDMA_L1_MESSENGER
//                are set (exporter ↔ mirror wired), otherwise the mirror stays unset
//
// The first signer deploys and is the admin of everything. The logic lives in
// script/lib/deploy.js (deployAll, verifyWiring) so the tests run exactly the same code.
//
// Usage (see scripts/docker-hardhat.sh):
//   scripts/docker-hardhat.sh -- run script/Deploy.s.js                       # in-process check
//   scripts/docker-hardhat.sh --devnet --out <dir> \
//       --env EDMA_L1_RPC_URL=http://l1:8545 --env EDMA_L1_MESSENGER=<L1CrossDomainMessengerProxy> \
//       -- run script/Deploy.s.js --network edma_devnet
//
// Environment (all optional on the devnet):
//   TREASURY_ADDRESS             treasury half of the fees (default: signer #5)
//   GUARDIAN_ADDRESS             pause-only key: registry guardian and PAUSER_ROLE on EDSD,
//                                TradeSettlement, BurnReserve, EnergyApplication (default: signer #6)
//   OPERATOR_ADDRESS             operator of TradeSettlement / EnergyApplication / BurnReserve and
//                                EDSD redeemer (default: the deployer)
//   APP_OWNER_ADDRESS            start the two-step transfer of both PoV applications to this account
//   ADMIN_DELAY                  seconds a handover of any default admin must wait (default 0)
//   EDM_ADDRESS                  the EDM token on this chain; without it MockBridgedEDM is deployed
//                                (never on mainnet)
//   BURN_MAX_BUYBACK_EDSD        most EDSD one buyback may take out (default 50000)
//   BURN_BUYBACK_WINDOW_SECONDS  time a buyback has to be closed (default 604800 = 7 days)
//   EDMA_L1_RPC_URL, EDMA_L1_MESSENGER   deploy PoVMirror on that L1 against that L1CrossDomainMessenger
//   EDMA_L1_DEPLOYER_KEY         key for the L1 deployment (default: the first key of this network)
//   EDMA_L2_MESSENGER            L2 messenger (default: the predeploy 0x4200…0007)
//   EDMA_DEMO_ATTESTORS          true/false: admit the public demo attestor keys (default: true on
//                                chain 741 only; refused elsewhere)
//   EDMA_OUT_DIR                 write addresses.json there instead of
//                                deployments/<network>/addresses.json
// BURN_RESERVE_ADDRESS is no longer accepted (the reserve is a contract deployed here).
const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const { defaultAddressesPath, writeOut } = require("./lib/common");
const { deployAll, verifyWiring, optionsFromEnv } = require("./lib/deploy");

const BEGIN_MARK = "-----BEGIN EDMA DEPLOYMENT-----";
const END_MARK = "-----END EDMA DEPLOYMENT-----";

async function main() {
  const { deployment, checks } = await deployAll(hre, optionsFromEnv(hre));

  console.log("\n[--] Write the address file");
  let written = writeOut("addresses.json", deployment);
  if (!written) {
    written = defaultAddressesPath(hre.network.name);
    fs.mkdirSync(path.dirname(written), { recursive: true });
    fs.writeFileSync(written, JSON.stringify(deployment, null, 2) + "\n");
  }
  console.log(`     ✓ ${written}`);

  console.log(`\n${BEGIN_MARK}`);
  console.log(JSON.stringify(deployment, null, 2));
  console.log(END_MARK);
  const mirror = deployment.export.mirror
    ? `PoVMirror ${deployment.export.mirror} on L1 chain ${deployment.export.l1.chainId}, wired`
    : "PoVMirror not deployed (mirror unset)";
  console.log(
    `\nDeployment complete: ${Object.keys(deployment.contracts).length} contracts on chain ${deployment.chainId} ` +
      `at block ${deployment.blockNumber}; ${mirror}; wiring verified (${checks.length} checks).`
  );
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`\n✗ DEPLOYMENT FAILED: ${error && error.message ? error.message : error}`);
    if (error && error.stack) console.error(error.stack);
    process.exit(1);
  });
}

module.exports = { deployAll, verifyWiring, optionsFromEnv };
