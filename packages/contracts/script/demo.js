// ── EDMA L2 — end-to-end demo ────────────────────────────────────────────────────
// Runs the whole scenario on an existing deployment (script/Deploy.s.js):
//
//   trade    a $100,000 purchase order with four milestones (ON_BOARD 20% / CUSTOMS 20% /
//            ARRIVAL_QA 30% / DELIVERY 30%), funded as locked EDSD and released milestone by
//            milestone, each release in ONE transaction that verifies the attested evidence
//            through the PoV gate; the 0.50% fee is split between the treasury and BurnReserve
//   failures an unfunded settlement, a wrong-role settlement, a signature made for another
//            consumer, an attestor the network has not approved, and a wrong-role meter window:
//            each is recorded on-chain as a rejection and moves nothing
//   fees     the admin changes the fee rate while the order is funded: the order keeps its terms
//   energy   a device registered, a meter window verified through PoV, ETT minted, one CLE minted
//            and bound to a registry serial through PoV; a window before the device's validFrom
//            and a non-canonical serial revert
//   burn     the EDSD the reserve received is taken out in a buyback and covered by burning EDM;
//            a buyback beyond the period cap and a close below the price bound revert
//   export   when the exporter has a mirror on L1: the DELIVERY and ARRIVAL_QA records and their
//            attestors are exported; ARRIVAL_QA is then revoked and its new status exported
//            (five L2→L1 messages for script/relay to deliver)
//   bridges  with a `bridge` section in the address file: the buyback's EDM is deposited from L1
//            through the StandardBridge and burned for real (L2EDM supply falls; the burn counter is
//            reported towards L1EDMBurnLedger). USDvf open with an L1EDSD: the transfer recipient
//            (dev account #17) bridges 5,000 USDvf to L1EDSD; a LOCKED balance is refused by the
//            real bridge; the bridge withdrawal and the burn report are two more L2→L1 messages
//            for script/relay. USDvf closed: no L1EDSD; the recipient's bridge-out reverts
//            RecipientNotParticipant(L2StandardBridge) — only the burn report goes to L1
//   closed   USDvf is closed by default (decision D-30; read from chain, EDSD.transfersOpen()).
//   loop     Then the signer, as EDSD's default admin, admits the supplier (before funding), the
//            transfer recipient and the buyback's off-ramp desk as participants, after showing
//            that the transfer to the not-yet-admitted recipient reverts RecipientNotParticipant.
//            Protections shown: 7 (open), 8 (open, with L1EDSD), 8 (closed), 9 (closed, bridges)
//
// The signer must be the operator, the admin of FeeRouter, the network admin and the owner of
// both applications, and — while USDvf is closed — the default admin of EDSD (it is all of these
// on a deployment without ADMIN_ADDRESS). A 16-attestor export is a
// separate script: script/demo-export-max.js.
//
// Safe to run repeatedly on the same chain: every run uses a fresh order, bill of lading, device,
// supplier and producer, and admits the demo attestors only if they are not admitted yet.
// The scenario itself is script/lib/demo.js (runDemo), which the tests run in-process.
//
// Usage (see scripts/docker-hardhat.sh):
//   scripts/docker-hardhat.sh --devnet --out <dir> -- run script/demo.js --network edma_devnet
//
// Environment:
//   EDMA_ADDRESSES   path of the address file (default: deployments/<network>/addresses.json)
//   EDMA_OUT_DIR     when set, the summary is also written to $EDMA_OUT_DIR/demo-log.json
//   EDMA_L1_RPC_URL  optional: after the export, read the mirror on L1 and report (not assert)
//                    whether the record has arrived. Required when the EDM is an L2EDM: the
//                    demo deposits L1 EDM through the L1StandardBridge
//   EDMA_L1_DEPLOYER_KEY  key of that L1 deposit (default: the network's first key — on the
//                    devnet the L1 deployer, which holds the stand-in L1 EDM)
//
// Exits non-zero if any step behaves unexpectedly or any final assertion fails.
const fs = require("fs");
const hre = require("hardhat");
const { defaultAddressesPath, writeOut } = require("./lib/common");
const { runDemo } = require("./lib/demo");

function loadAddresses() {
  const file = process.env.EDMA_ADDRESSES || defaultAddressesPath(hre.network.name);
  if (!fs.existsSync(file)) {
    throw new Error(
      `address file not found: ${file}\n  Deploy first (script/Deploy.s.js) or set EDMA_ADDRESSES to the file's path.`
    );
  }
  return { file, deployment: JSON.parse(fs.readFileSync(file, "utf8")) };
}

/// The L1 signer of the EDM deposit: only when the address file's EDM is an L2EDM.
function l1SignerFor(deployment, l1Provider) {
  if (!deployment.bridge || !deployment.bridge.edm || !l1Provider) return undefined;
  let key = process.env.EDMA_L1_DEPLOYER_KEY;
  if (!key) {
    const accounts = hre.network.config.accounts;
    if (!Array.isArray(accounts) || typeof accounts[0] !== "string") return undefined; // runDemo says what is missing
    key = accounts[0];
  }
  return new hre.ethers.Wallet(key, l1Provider);
}

async function main() {
  const { file, deployment } = loadAddresses();
  const l1Provider = process.env.EDMA_L1_RPC_URL ? new hre.ethers.JsonRpcProvider(process.env.EDMA_L1_RPC_URL) : undefined;
  const summary = await runDemo(hre, deployment, { addressFile: file, l1Provider, l1Signer: l1SignerFor(deployment, l1Provider) });
  const written = writeOut("demo-log.json", summary);
  if (written) console.log(`\n   summary written to ${written}`);
  if (!summary.ok) {
    throw new Error(`${summary.failures.length} check(s) failed:\n  - ${summary.failures.join("\n  - ")}`);
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`\n✗ DEMO FAILED: ${error && error.message ? error.message : error}`);
    process.exit(1);
  });
}

module.exports = { runDemo, l1SignerFor };
