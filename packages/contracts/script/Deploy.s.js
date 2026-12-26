// ── EDMA L2 — deployment ────────────────────────────────────────────────────────
// Deploys and wires the whole current set, reads the wiring back from chain and writes the
// address file:
//
//   PoV core     PoVRegistry, OneClaimLedger, PoVGate (guardian named in the registry)
//   money        EDSD, FeeRouter, BurnReserve (+ a mock EDM token unless EDM_ADDRESS is given)
//   closed loop  USDvf (contract EDSD) is deployed CLOSED (decision D-30): only participants may
//                receive it. The deployer admits the system's receiving addresses (treasury,
//                BurnReserve) right after they exist; EDSD_TRANSFERS=open then also calls the
//                one-way openTransfers(). Recorded as `closedLoop` in addresses.json
//   redemption   the USDvf redemption fee (D-37) is 0 unless EDSD_REDEMPTION_FEE_BPS sets a rate;
//                its recipient is then the treasury. Recorded as `fees.redemption`
//   trade        TradeSettlement, registered as the trade application with its four schemas;
//                half of every fee goes to the treasury, half to the BurnReserve contract
//   energy       EnergyLedger, EnergyCertificate, EnergyApplication, registered as its own PoV
//                application with its three schemas
//   export       PoVExporter on L2; PoVMirror on L1 when EDMA_L1_RPC_URL and EDMA_L1_MESSENGER
//                are set (exporter ↔ mirror wired), otherwise the mirror stays unset
//   bridges      with L1_STANDARD_BRIDGE (and the L1 variables): EDM on L2 is an L2EDM bridged
//                from the L1 EDM through the rollup's StandardBridge (a stand-in L1 EDM is
//                deployed on the devnet), with L1EDMBurnLedger on L1, both deployed BEFORE
//                BurnReserve so the reserve burns it for real; and L1EDSD, EDSD's token on L1,
//                deployed after EDSD — ONLY with EDSD_TRANSFERS=open (closed: no L1EDSD, the
//                bridge section has L1EDSD null; open later with openTransfers() and then
//                script/bridge/deploy-l1-edsd.js). Recorded in the `bridge` section of addresses.json and read
//                back from both chains. Without L1_STANDARD_BRIDGE (and without EDM_ADDRESS) the
//                EDM is the fallback MockBridgedEDM (no L1 at all; refused on a public network).
//
// Order: PoV core → EDSD, FeeRouter → [StandInL1EDM, L1EDMBurnLedger (L1), L2EDM] → BurnReserve
// → trade application (TradeSettlement; then treasury and BurnReserve admitted as USDvf
// participants, and openTransfers() when open) → energy application → PoVExporter, PoVMirror (L1)
// → [L1EDSD (L1), open only] →
// hand-overs → renunciations → verification of everything, both chains.
//
// As the network admin it also registers the purposes of every shared fact type (before the
// schemas that use them), sets the reserve's price bound, and allows the registries and energy
// programmes of the energy application. The first signer deploys and is the admin of everything
// while it wires; with ADMIN_ADDRESS it then starts the handover of every admin power. The logic
// lives in script/lib/deploy.js (deployAll, verifyWiring) so the tests run exactly the same code.
//
// Usage (see scripts/docker-hardhat.sh):
//   scripts/docker-hardhat.sh -- run script/Deploy.s.js                       # in-process check
//   scripts/docker-hardhat.sh --devnet --out <dir> \
//       --env EDMA_L1_RPC_URL=http://l1:8545 --env EDMA_L1_MESSENGER=<L1CrossDomainMessengerProxy> \
//       -- run script/Deploy.s.js --network edma_devnet
//   # public testnet (chain 7410; mainnet: edma_mainnet, chain 7411, EDMA_MAINNET_*). The
//   # variables are taken from the caller's environment, so the key never appears on a command line:
//   EDMA_TESTNET_RPC_URL=… EDMA_TESTNET_DEPLOYER_KEY=… ADMIN_ADDRESS=<multisig> ADMIN_DELAY=172800 \
//   TREASURY_ADDRESS=… GUARDIAN_ADDRESS=… OPERATOR_ADDRESS=… EDM_ADDRESS=… BURN_MIN_EDM_PER_EDSD=… \
//   EDMA_L1_RPC_URL=… EDMA_L1_MESSENGER=… REDEEMER_ADDRESS=… \
//       scripts/docker-hardhat.sh --out <dir> -- run script/Deploy.s.js --network edma_testnet
//   # (the wrapper passes every variable listed below through from the caller's environment,
//   #  REDEEMER_ADDRESS, ALLOW_EXPORTER_WITHOUT_MIRROR and the L1_EDSD_* included; EDMA_OUT_DIR
//   #  is set by its --out. --env NAME=VALUE also works.)
//
// SAFETY RAILS. On any chain other than the local devnet (741) and the in-process Hardhat network
// the deployment is refused, before anything is sent, when:
//   · ADMIN_DELAY is 0 or unset;
//   · the admin (ADMIN_ADDRESS, or the deployer without it) has no code, i.e. is a single key —
//     unless ALLOW_EOA_ADMIN=1 is set explicitly;
//   · the demo attestors would be admitted (EDMA_DEMO_ATTESTORS=true);
//   · neither EDM_ADDRESS nor L1_STANDARD_BRIDGE is given (a mock EDM is never deployed there);
//   · with L1_STANDARD_BRIDGE: L1_EDM_ADDRESS, L2_EDM_NAME/SYMBOL, EDM_BURN_LEDGER, L1_EDSD_NAME/SYMBOL
//     missing; the L1EDSD admin without code on L1 (unless ALLOW_EOA_ADMIN=1) or equal to the L1
//     deployer; the L1EDSD guardian missing or equal to its admin; a zero L1EDSD delay; the bridge's
//     messengers not those of EDMA_L1_MESSENGER / the exporter; L1 and L2 not both public;
//   · BURN_MIN_EDM_PER_EDSD is not given (a price bound has no default there);
//   · OPERATOR_ADDRESS or REDEEMER_ADDRESS is not given, or either is the deployer: the deployer's
//     key must end the run with no operating role (this rule also applies on a local chain
//     whenever ADMIN_ADDRESS is not the deployer);
//   · the L1 step is missing (no EDMA_L1_RPC_URL / EDMA_L1_MESSENGER), which would leave the
//     exporter's one-time setMirror unused — unless ALLOW_EXPORTER_WITHOUT_MIRROR=1 is set.
// On such a run (public network, or any hand-over) the deployer, as its last step, renounces
// every role it still holds, and the verification asserts that it holds no role on any contract
// and is neither network admin nor application owner, the pending hand-overs excepted and listed.
//
// Environment (all optional on the devnet):
//   ADMIN_ADDRESS                the final admin (a multisig). The deployer wires everything, then
//                                starts the handover: beginDefaultAdminTransfer on EDSD, FeeRouter,
//                                TradeSettlement, BurnReserve, EnergyApplication; transferNetworkAdmin
//                                on PoVRegistry; transferApplication of both applications. The admin
//                                must accept each. Default: the deployer stays admin.
//   ALLOW_EOA_ADMIN              1: accept an admin without code on a public network
//   TREASURY_ADDRESS             treasury half of the fees (default: signer #5)
//   GUARDIAN_ADDRESS             pause-only key: registry guardian and PAUSER_ROLE on EDSD,
//                                TradeSettlement, BurnReserve, EnergyApplication (default: signer #6)
//   OPERATOR_ADDRESS             operator of TradeSettlement / EnergyApplication / BurnReserve
//                                (default: the deployer; required, and not the deployer, on a
//                                public network and whenever ADMIN_ADDRESS is not the deployer)
//   REDEEMER_ADDRESS             holder of EDSD's REDEEMER_ROLE (default: the operator; required,
//                                and not the deployer, in the same cases as OPERATOR_ADDRESS)
//   ALLOW_EXPORTER_WITHOUT_MIRROR  1: accept, on a public network, a run without the L1 step
//                                (PoVExporter.setMirror then stays with the network admin)
//   APP_OWNER_ADDRESS            start the two-step transfer of both PoV applications to this account
//                                (default: ADMIN_ADDRESS)
//   ADMIN_DELAY                  seconds a handover of any default admin must wait (default 0;
//                                0 is refused on a public network)
//   EDM_ADDRESS                  an EDM token that already exists on this chain (excludes the L2EDM
//                                options below); without it and without L1_STANDARD_BRIDGE
//                                MockBridgedEDM is deployed (never on a public network)
//   BURN_MAX_BUYBACK_EDSD        most EDSD one buyback may take out (default 10000)
//   BURN_BUYBACK_WINDOW_SECONDS  time a buyback has to be closed (default 604800 = 7 days)
//   BURN_PERIOD_CAP_EDSD         most EDSD all buybacks opened within one period may take out
//                                (default 10000, or BURN_MAX_BUYBACK_EDSD when that is larger). The
//                                smallest buyback the reserve accepts is this cap / 64.
//   BURN_PERIOD_SECONDS          length of that period (default 2592000 = 30 days)
//   BURN_MIN_EDM_PER_EDSD        price bound: least EDM per EDSD a buyback may be closed at, e.g. 2.5
//                                (default 2 on local chains; required on a public network)
//   ENERGY_REGISTRIES            comma-separated names of the registries whose serials are accepted;
//                                the id of NAME is keccak256("registry.NAME") (default I-REC,VERRA,GOLD-STANDARD)
//   ENERGY_PROGRAMMES            comma-separated names of the energy programmes a CLE may carry;
//                                the id of NAME is keccak256("NAME") (default REC,I-REC,GO)
//   EDMA_L1_RPC_URL, EDMA_L1_MESSENGER   deploy PoVMirror on that L1 against that L1CrossDomainMessenger
//   EDMA_L1_DEPLOYER_KEY         key for the L1 deployment (default: the first key of this network)
//   EDMA_L2_MESSENGER            L2 messenger (default: the predeploy 0x4200…0007)
//   L1_STANDARD_BRIDGE           the rollup's L1StandardBridge PROXY: deploy the bridge tokens (needs
//                                EDMA_L1_RPC_URL and EDMA_L1_MESSENGER, the bridge's own messenger)
//   L2_STANDARD_BRIDGE           default: the predeploy 0x4200…0010
//   L1_EDM_ADDRESS               EDM on L1 (required on a public network; without it, on the
//                                devnet, a StandInL1EDM is deployed with its supply to the L1 deployer)
//   L2_EDM_NAME, L2_EDM_SYMBOL   of L2EDM (default: the L1 token's; required on a public network)
//   EDM_BURN_LEDGER              1 / 0: deploy L1EDMBurnLedger and name it in L2EDM (default 1 on
//                                local chains; required on a public network — fixed for ever)
//   L1_EDSD_NAME, L1_EDSD_SYMBOL of L1EDSD (default "USD Verified (bridged)" / USDvf on local chains
//                                only; required on a public network)
//   L1_EDSD_ADMIN_ADDRESS        default admin of L1EDSD on L1 (default: ADMIN_ADDRESS, or the L1
//                                deployer when the deployer stays admin). Public network: must have
//                                code on L1 (or ALLOW_EOA_ADMIN=1) and not be the L1 deployer
//   L1_EDSD_GUARDIAN_ADDRESS     PAUSER_ROLE of L1EDSD (default: GUARDIAN_ADDRESS; never the admin)
//   L1_EDSD_ADMIN_DELAY          seconds (default ADMIN_DELAY; 0 refused on a public network)
//                                (the three L1_EDSD_* above are passed through by the wrapper
//                                like the other variables)
//   EDSD_TRANSFERS               closed / open (default closed; anything else is an error): the
//                                USDvf closed loop of decision D-30. closed: only participants (the
//                                treasury and BurnReserve, admitted here; others later by the EDSD
//                                admin) may receive USDvf, and L1EDSD is NOT deployed even with
//                                L1_STANDARD_BRIDGE (the L1_EDSD_* variables are then refused).
//                                open: openTransfers() is called before any hand-over and L1EDSD is
//                                deployed with the bridge leg. Opening later: the admin calls
//                                EDSD.openTransfers(), then script/bridge/deploy-l1-edsd.js
//   EDSD_REDEMPTION_FEE_BPS      redemption fee of USDvf (decision D-37), whole basis points 0..100
//                                (100 = 1%, the contract's maximum). Default 0: no fee, and
//                                setRedemptionFee is not called. Above 0 the deployer, while still the
//                                EDSD admin, calls EDSD.setRedemptionFee(bps, treasury) after the
//                                treasury is admitted as a participant. Recorded as fees.redemption
//                                { bps, recipient } in addresses.json and checked by the verification
//   EDMA_DEMO_ATTESTORS          true/false: admit the public demo attestor keys and approve them for
//                                their shared fact types (default: true on local chains only;
//                                refused elsewhere)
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
  const b = deployment.bridge;
  const bridges = b
    ? `bridges: L1EDSD ${b.L1EDSD || "not deployed (USDvf closed)"}${b.L2EDM ? `, L2EDM ${b.L2EDM} (from ${b.L1EDM}${b.edm && b.edm.l1TokenIsStandIn ? ", a stand-in" : ""}), L1EDMBurnLedger ${b.L1EDMBurnLedger || "none"}` : ""} on L1 chain ${b.l1ChainId}`
    : `no bridge tokens (EDM: ${deployment.burn.edmKind})`;
  console.log(
    `\nDeployment complete: ${Object.keys(deployment.contracts).length} contracts on chain ${deployment.chainId} ` +
      `at block ${deployment.blockNumber}; USDvf ${deployment.closedLoop.transfersOpen ? "OPEN" : "CLOSED (participants only, D-30)"}; ` +
      `${mirror}; ${bridges}; wiring verified (${checks.length} checks).`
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
