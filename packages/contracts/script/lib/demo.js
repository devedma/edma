// The end-to-end demo scenario as a function: script/demo.js is the command-line wrapper,
// test/deploy/ runs the same code in-process. Not a runnable script.
//
//   runDemo(hre, deployment, options) → summary   (summary.ok is false when a check failed)
//
// The scenario, on an existing deployment (script/Deploy.s.js):
//   trade    a $100,000 order with four milestones, funded as locked EDSD and released milestone
//            by milestone through the PoV gate; every fee split between the treasury and the
//            BurnReserve contract; four rejected claims recorded on-chain (unfunded, wrong role,
//            a signature made for another consumer, an attestor the network has not approved);
//            the fee rate is changed after funding and the funded order keeps its own terms
//   energy   a device registered, one meter window rejected and one verified through PoV, ETT
//            minted to the producer, 100 ETT converted into one CLE certificate, a registry
//            serial bound to it through PoV; a window before the device's validFrom and a
//            non-canonical serial revert
//   burn     the EDSD the reserve received is taken out in a buyback and covered by burning EDM;
//            a buyback beyond the period cap and a close below the price bound revert
//   export   when the exporter has a mirror: two PoV records (and their attestors) sent to L1,
//            one of them then revoked on L2 and its new status sent after it
//   bridges  when the deployment has a `bridge` section (script/lib/bridge.js):
//            · the EDM of the buyback comes from L1: stand-in EDM is deposited through the
//              L1StandardBridge to the operator (the account that closes the buyback and pays the
//              EDM), the close burns it for real (L2EDM supply falls, the sink stays empty), and
//              L2EDM.reportBurned sends the new counter towards L1EDMBurnLedger;
//            · USDvf open (and an L1EDSD in the section): the transfer recipient (a dev account with
//              a key) bridges part of its free EDSD to L1EDSD on Ethereum; the withdrawal is left
//              pending for the relayer (script/relay); with one milestone still unsettled, the
//              supplier tries to bridge its whole balance, locked part included, through the real
//              L2StandardBridge: refused by EDSD's lock;
//            · USDvf closed: there is no L1EDSD; the recipient's bridge-out is simulated and must
//              revert RecipientNotParticipant(L2StandardBridge): nothing goes to L1, nothing to relay.
//            Without a bridge section the EDM is the fallback MockBridgedEDM (minted here, sunk).
//   closed   the USDvf closed loop (decision D-30), read from chain (EDSD.transfersOpen()). While
//   loop     closed, the signer, as EDSD's default admin, admits the supplier (before the order is
//            funded), the transfer recipient and the off-ramp desk of the buyback as participants;
//            first, the transfer to the not-yet-admitted recipient is shown to revert
//            RecipientNotParticipant. Open: exactly the scenario above, nobody is admitted.
//
// The protections are shown live and asserted (summary.protections): seven always; with USDvf open
// and an L1EDSD in the bridge section one more (a locked balance bridged); with USDvf closed one
// more (USDvf to an outsider) and, with a bridge section, another (USDvf bridged while closed).
// So 7 / 8 open (no bridge / bridge), 8 / 9 closed. Each is a verdict recorded on-chain by a mined
// transaction, a revert of a call simulated against the live state (eth_call; nothing is sent),
// or, for the fee terms, a mined settlement at the old rate.
const { ethers: E } = require("ethers");
const B = require("../bridge/lib");
const {
  id, ROLES, PURPOSES, SCHEMA_IDS, SCHEMA_ROLES, ENERGY_ROLES, ENERGY_SCHEMA_IDS, FACT_TYPES, ENERGY_FACT_TYPES,
  ENERGY_REGISTRIES, ENERGY_PROGRAMME_TYPES, tradeFactTypesOfRole, energyFactTypesOfRole,
  TRADE_DEMO_ATTESTORS, ENERGY_DEMO_ATTESTORS, UNAPPROVED_DEMO_ATTESTOR, devWallet, gateDomain, signAttestation,
} = require("./common");
const { povHashOf, billOfLadingFactHash, subjectOf, uniquenessKey } = require("./evidence");

const OUTCOME = [
  "PASS", "FAIL_INCOMPLETE", "FAIL_SIG", "FAIL_CONFLICT", "FAIL_DUPLICATE", "FAIL_STALE",
  "FAIL_PENDING_FUNDS", "FAIL_REVOKED",
];
const ORDER_STATUS = ["NONE", "CREATED", "FUNDED", "COMPLETED", "CANCELLED"];
const MILESTONE_STATUS = ["NONE", "PENDING", "SETTLED", "CANCELLED"];
const BUYBACK_STATE = ["NONE", "OPEN", "CLOSED", "CANCELLED"];
const RECORD_STATUS = ["NONE", "VALID", "REVOKED"];

const ORDER_TOTAL = E.parseUnits("100000", 6);
const MILESTONES = [
  { name: "ON_BOARD", weightBps: 2000 },
  { name: "CUSTOMS", weightBps: 2000 },
  { name: "ARRIVAL_QA", weightBps: 3000 },
  { name: "DELIVERY", weightBps: 3000 },
];
const TRANSFER_AMOUNT = E.parseUnits("25000", 6);
// The recipient of that transfer: a dev account of the public test mnemonic (its key is known, so
// what it bridges to L1 can be used there). #17 is used by nothing else (attestors #1–#9 and #16,
// export-max #20–#35, script/bridge #27).
const RECIPIENT_INDEX = 17;
// Part of the transfer the recipient bridges to Ethereum (L1EDSD) when the deployment has a bridge.
const BRIDGE_OUT_AMOUNT = E.parseUnits("5000", 6);
const GAS_FUNDS = E.parseEther("0.01");
const ATTESTATION_TTL = 3600;

// Energy: a 500 kW plant, one four-hour window, 1,250 kWh → 125 ETT → 1 CLE + 25 ETT left.
const DEVICE_MAX_POWER_WATTS = 500_000;
const WINDOW_SECONDS = 4 * 3600;
const WINDOW_KWH = 1250n;
const CLE_COUNT = 1n;
// Buyback: the EDM bought with the EDSD the reserve received in this run (a made-up price).
const EDM_BOUGHT = E.parseUnits("1000", 18);
// The fee rate the admin switches to while the order is funded (and back): 1.00%.
const CHANGED_RATE_BPS = 100;
// The seven protections the demo must show, in the order of summary.protections.
const PROTECTIONS = [
  "signature made for another consumer",
  "attestor not network-approved for a shared fact type",
  "fee rate changed after funding",
  "meter window before the device's validFrom",
  "non-canonical registry serial",
  "buyback beyond the period cap",
  "buyback closed below the price bound",
];
// The protection added when USDvf is open and the deployment has an L1EDSD to bridge to.
const BRIDGE_PROTECTIONS = ["locked USDvf bridged to L1"];
// The protections of the USDvf closed loop (D-30): always while closed, and with a bridge section.
const CLOSED_PROTECTIONS = ["USDvf to an outsider (closed loop)"];
const CLOSED_BRIDGE_PROTECTIONS = ["USDvf bridged to L1 while closed"];
/// The protections a run must show, in order: transfersOpen (EDSD.transfersOpen()), hasBridge (a
/// bridge section), edsdBridged (open and the section names an L1EDSD).
function protectionsFor({ transfersOpen, hasBridge, edsdBridged }) {
  if (transfersOpen) return [...PROTECTIONS, ...(edsdBridged ? BRIDGE_PROTECTIONS : [])];
  return [...PROTECTIONS, ...CLOSED_PROTECTIONS, ...(hasBridge ? CLOSED_BRIDGE_PROTECTIONS : [])];
}
// How long the demo waits for the EDM deposit to arrive on L2 (devnet; default 10 minutes).
const DEPOSIT_WAIT_MS = 600_000;

const usd = (v) => {
  const [whole, frac] = E.formatUnits(v, 6).split(".");
  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${(frac + "00").slice(0, 2)}`;
};
const short = (h) => `${h.slice(0, 10)}…${h.slice(-6)}`;
const u = (v) => ({ raw: v.toString(), edsd: E.formatUnits(v, 6) });
const edmU = (v) => ({ raw: v.toString(), edm: E.formatUnits(v, 18) });
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

/// Decode a revert from a failed call into "ErrorName(args)" using the given contracts' ABIs.
function describeRevert(error, contracts) {
  // Where the revert data sits depends on the node (Hardhat puts it in the message, geth in `data`).
  const inMessage = /return data: (0x[0-9a-fA-F]+)/.exec(String(error?.message || ""));
  const candidates = [
    error?.data, error?.data?.data, error?.error?.data, error?.error?.data?.data, error?.info?.error?.data,
    inMessage && inMessage[1],
  ];
  const data = candidates.find((d) => typeof d === "string" && d.startsWith("0x") && d.length >= 10);
  if (data) {
    for (const c of contracts) {
      try {
        const parsed = c.interface.parseError(data);
        if (parsed) return `${parsed.name}(${parsed.args.map((a) => a.toString()).join(", ")})`;
      } catch (_) {
        // not an error of this contract
      }
    }
    return `revert data ${data.slice(0, 74)}`;
  }
  if (error?.revert?.name) return `${error.revert.name}(${error.revert.args.map((a) => a.toString()).join(", ")})`;
  return String(error?.shortMessage || error?.message || error).split("\n")[0];
}

/// Run the scenario against `deployment` (the object written by Deploy.s.js).
/// options: log (default console.log), addressFile (only for messages),
///          l1Provider (optional: used to report, not assert, whether the export reached L1),
///          l1Signer (an ethers signer connected to L1; required when the deployment's EDM is an
///            L2EDM: it holds the L1 EDM deposited for the buyback — on the devnet the L1 deployer,
///            which received the whole stand-in supply),
///          deliverToL2 (optional async function(l1Receipt): makes an L1 → L2 message arrive. The
///            in-process tests pass one that relays through the mock messenger; without it the
///            demo waits until the deposit shows on L2, as the devnet delivers it by itself),
///          depositWaitMs (how long to wait for that, default 10 minutes).
async function runDemo(hre, deployment, options = {}) {
  const { ethers } = hre;
  const line = options.log || console.log;
  const addressFile = options.addressFile || "the deployment";

  let stepNo = 0;
  const step = (title) => {
    stepNo += 1;
    line("");
    line(`── ${stepNo}. ${title} ${"─".repeat(Math.max(0, 74 - title.length))}`);
  };
  const txLog = [];
  /// Send a transaction, wait until it is mined, record its hash. Throws if it reverted.
  /// `chain` is "L2" (the default) or "L1" (the transaction was sent with options.l1Signer).
  const send = async (label, txPromise, chain = "L2") => {
    const tx = await txPromise;
    const receipt = await tx.wait();
    if (!receipt || receipt.status !== 1) throw new Error(`${label}: transaction ${tx.hash} failed`);
    txLog.push({ step: stepNo, label, hash: tx.hash, block: receipt.blockNumber, gasUsed: receipt.gasUsed.toString(), chain });
    line(`   ✓ ${label}${chain === "L1" ? "  [on L1]" : ""}`);
    line(`     tx ${tx.hash}  (${chain === "L1" ? "L1 " : ""}block ${receipt.blockNumber}, gas ${receipt.gasUsed})`);
    return receipt;
  };
  const failures = [];
  const expect = (label, ok, detail = "") => {
    if (!ok) {
      failures.push(detail ? `${label} — ${detail}` : label);
      line(`   ✗ EXPECTATION FAILED: ${label}${detail ? ` — ${detail}` : ""}`);
    }
    return ok;
  };
  /// Run a call that must revert (nothing is sent). Returns the decoded reason.
  const mustRevert = async (label, call, contracts) => {
    try {
      await call();
    } catch (error) {
      return describeRevert(error, contracts);
    }
    throw new Error(`${label}: expected a revert, but the call succeeded`);
  };

  const signers = await ethers.getSigners();
  if (signers.length === 0) throw new Error("no signer configured for this network");
  const deployer = signers[0];
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  if (Number(deployment.chainId) !== chainId) {
    throw new Error(`${addressFile} is for chain ${deployment.chainId}, but this network is chain ${chainId}`);
  }

  const c = deployment.contracts || {};
  const needed = [
    "PoVRegistry", "OneClaimLedger", "PoVGate", "EDSD", "FeeRouter", "TradeSettlement", "BurnReserve", "EDM",
    "EnergyLedger", "EnergyCertificate", "EnergyApplication", "PoVExporter",
  ];
  for (const name of needed) {
    if (!c[name]) throw new Error(`${addressFile} has no address for ${name} — it was written by an older Deploy.s.js; deploy again`);
    if ((await ethers.provider.getCode(c[name])) === "0x") {
      throw new Error(`${name} has no code at ${c[name]} on this chain — the address file is stale; deploy again`);
    }
  }
  const registry = await ethers.getContractAt("PoVRegistry", c.PoVRegistry);
  const ledger = await ethers.getContractAt("OneClaimLedger", c.OneClaimLedger);
  const gate = await ethers.getContractAt("PoVGate", c.PoVGate);
  const edsd = await ethers.getContractAt("EDSD", c.EDSD);
  const feeRouter = await ethers.getContractAt("FeeRouter", c.FeeRouter);
  const settlement = await ethers.getContractAt("TradeSettlement", c.TradeSettlement);
  const reserve = await ethers.getContractAt("BurnReserve", c.BurnReserve);
  // The bridges (deployment.bridge, written by script/lib/deploy.js). EDM comes through the bridge
  // when the deployment says its EDM is the L2EDM of that section.
  const bridge = deployment.bridge || null;
  const edmBridged = Boolean(
    bridge && bridge.edm && deployment.burn && deployment.burn.edmKind === "L2EDM" && same(bridge.L2EDM, c.EDM)
  );
  // ERC-20 surface (+ mint for the mock, + the burn counters for L2EDM)
  const edm = await ethers.getContractAt(edmBridged ? "L2EDM" : "MockBridgedEDM", c.EDM);
  // The USDvf closed loop (D-30), as the chain says now (not as the file says).
  let transfersOpen;
  try {
    transfersOpen = await edsd.transfersOpen();
  } catch (_) {
    throw new Error(`the EDSD contract at ${c.EDSD} answers no transfersOpen(): it predates the closed loop (D-30) — deploy again`);
  }
  // USDvf crosses to L1EDSD only when it is open and the section names an L1EDSD.
  const edsdBridged = Boolean(bridge && transfersOpen && E.isAddress(bridge.L1EDSD || ""));
  let l2Bridge = null;
  let l1Edm = null;
  if (bridge) {
    if (!E.isAddress(bridge.l2StandardBridge || "")) {
      throw new Error(`${addressFile}: its bridge section names no L2StandardBridge — deploy again`);
    }
    if ((await ethers.provider.getCode(bridge.l2StandardBridge)) === "0x") {
      throw new Error(`the L2StandardBridge ${bridge.l2StandardBridge} of ${addressFile} has no code on this chain`);
    }
    l2Bridge = new ethers.Contract(bridge.l2StandardBridge, B.BRIDGE_ABI, ethers.provider);
  }
  if (edmBridged) {
    if (!E.isAddress(bridge.edm.ledger || "")) {
      throw new Error("the L2EDM of this deployment has no burn ledger (EDM_BURN_LEDGER=0): the demo reports the burn to L1 and needs one");
    }
    const l1Signer = options.l1Signer;
    if (!l1Signer || !l1Signer.provider) {
      throw new Error(
        `the deployment's EDM is an L2EDM bridged from ${bridge.edm.l1Token} on L1: the demo needs an L1 signer holding ` +
          "that EDM to deposit it for the buyback (script/demo.js: EDMA_L1_RPC_URL, and EDMA_L1_DEPLOYER_KEY or the network's first key)"
      );
    }
    l1Edm = new ethers.Contract(bridge.edm.l1Token, [...B.TOKEN_ABI, "function approve(address, uint256) returns (bool)"], l1Signer);
    const held = await l1Edm.balanceOf(await l1Signer.getAddress());
    if (held < EDM_BOUGHT) {
      throw new Error(
        `the L1 signer ${await l1Signer.getAddress()} holds ${E.formatUnits(held, 18)} EDM on L1 (${bridge.edm.l1Token}), ` +
          `less than the ${E.formatUnits(EDM_BOUGHT, 18)} the buyback needs`
      );
    }
  }
  const energyLedger = await ethers.getContractAt("EnergyLedger", c.EnergyLedger);
  const certificate = await ethers.getContractAt("EnergyCertificate", c.EnergyCertificate);
  const energyApp = await ethers.getContractAt("EnergyApplication", c.EnergyApplication);
  const exporter = await ethers.getContractAt("PoVExporter", c.PoVExporter);
  const known = [settlement, edsd, gate, registry, ledger, reserve, energyApp, energyLedger, certificate, exporter, feeRouter];

  const appId = await settlement.appId();
  const energyAppId = await energyApp.appId();
  const treasury = await settlement.treasury();
  const burnReserve = await settlement.burnReserve();
  const domain = gateDomain(chainId, c.PoVGate);

  if (!same(burnReserve, c.BurnReserve)) {
    throw new Error(`TradeSettlement.burnReserve is ${burnReserve}, not the BurnReserve contract ${c.BurnReserve}`);
  }
  for (const [name, contract] of [["TradeSettlement", settlement], ["EnergyApplication", energyApp], ["BurnReserve", reserve]]) {
    if (!(await contract.hasRole(await contract.OPERATOR_ROLE(), deployer.address))) {
      throw new Error(`${deployer.address} is not an operator of ${name}`);
    }
  }
  if (!(await edsd.hasRole(await edsd.REDEEMER_ROLE(), deployer.address))) {
    throw new Error(`${deployer.address} is not a redeemer of USDvf`);
  }
  // Closed loop: the supplier, the transfer recipient and the off-ramp desk must be admitted as
  // participants, which only EDSD's default admin can do.
  if (!transfersOpen && !(await edsd.hasRole(await edsd.DEFAULT_ADMIN_ROLE(), deployer.address))) {
    throw new Error(
      `USDvf is closed (D-30) and ${deployer.address} is not the default admin of the EDSD contract ${c.EDSD}: the demo ` +
        "admits the supplier, the transfer recipient and the off-ramp desk as participants, which only that admin can do. " +
        "Run it with the key of the EDSD contract's admin (a deployment without ADMIN_ADDRESS), or open USDvf first (openTransfers())"
    );
  }
  // The demo changes the fee rate and back, admits and approves attestors and revokes a record:
  // it needs the admin of FeeRouter, the network admin and the owner of both applications.
  if (!(await feeRouter.hasRole(await feeRouter.DEFAULT_ADMIN_ROLE(), deployer.address))) {
    throw new Error(`${deployer.address} is not the admin of FeeRouter`);
  }
  if (!same(await registry.networkAdmin(), deployer.address)) {
    throw new Error(`${deployer.address} is not the network admin of PoVRegistry`);
  }
  for (const [name, app] of [["trade", appId], ["energy", energyAppId]]) {
    if (!same(await registry.applicationOwner(app), deployer.address)) {
      throw new Error(`${deployer.address} is not the owner of the ${name} application`);
    }
  }
  const FEE_MILESTONE = await feeRouter.FEE_MILESTONE();
  const programmeType = ENERGY_PROGRAMME_TYPES.REC;
  const serialRegistryId = ENERGY_REGISTRIES["I-REC"];
  if (!(await energyApp.energyProgrammeAllowed(programmeType))) {
    throw new Error("EnergyApplication does not allow the energy programme REC (setEnergyProgramme) — deploy again");
  }
  if (!(await energyApp.registryAllowed(serialRegistryId))) {
    throw new Error("EnergyApplication does not allow the registry I-REC (setRegistryAllowed) — deploy again");
  }

  // Attestor keys: public development keys (see lib/common.js). They only sign.
  const tradeAttestors = TRADE_DEMO_ATTESTORS.map((a) => ({
    ...a, wallet: devWallet(a.signerIndex), roleId: ROLES[a.role], app: appId, appName: "trade",
    factTypes: tradeFactTypesOfRole(a.role).map((n) => [n, FACT_TYPES[n]]),
  }));
  const energyAttestors = ENERGY_DEMO_ATTESTORS.map((a) => ({
    ...a, wallet: devWallet(a.signerIndex), roleId: ENERGY_ROLES[a.role], app: energyAppId, appName: "energy",
    factTypes: energyFactTypesOfRole(a.role).map((n) => [n, ENERGY_FACT_TYPES[n]]),
  }));
  // Admitted by the trade application, never approved by the network (see step 6d).
  const unapproved = {
    ...UNAPPROVED_DEMO_ATTESTOR, wallet: devWallet(UNAPPROVED_DEMO_ATTESTOR.signerIndex),
    roleId: ROLES[UNAPPROVED_DEMO_ATTESTOR.role], app: appId, appName: "trade", factTypes: [],
  };
  const byRole = (list, role) => list.find((a) => a.role === role).wallet;
  const titleAgent = byRole(tradeAttestors, "TITLE");
  const customsBroker = byRole(tradeAttestors, "CUSTOMS");
  const forwarder = byRole(tradeAttestors, "FORWARDER");
  const qaLab = byRole(tradeAttestors, "QA_LAB");
  const meterOperator = byRole(energyAttestors, "METER_OPERATOR");
  const carbonVerifier = byRole(energyAttestors, "VERIFIER");
  const certificateRegistry = byRole(energyAttestors, "REGISTRY");

  // Fresh per run: order, bill of lading, supplier, transfer recipient, device, producer.
  const head = await ethers.provider.getBlock("latest");
  const runTag = `${head.number}-${head.timestamp}`;
  const orderId = id(`EDMA-DEMO-ORDER:${chainId}:${runTag}`);
  const corridorId = id("corridor.AE-IN");
  const billOfLading = {
    id: `EDMA-DEMO-BL-${runTag}`,
    containers: [`MSKU${String(head.number).padStart(7, "0")}`, `HLXU${String(head.timestamp).slice(-7)}`],
    voyage: `VOY-${head.number}`,
  };
  // ONE fact for the whole order: the same bill of lading backs all four milestones, each under
  // a different purpose ("fact + purpose" rule).
  const factHash = billOfLadingFactHash(billOfLading.id, billOfLading.containers, billOfLading.voyage);
  // Brand-new random wallets used for nothing else (their keys exist only in this process).
  const supplier = ethers.Wallet.createRandom().connect(ethers.provider);
  const producer = ethers.Wallet.createRandom().connect(ethers.provider);
  const recipientWallet = devWallet(RECIPIENT_INDEX).connect(ethers.provider);
  const recipient = recipientWallet.address;
  const offRamp = ethers.Wallet.createRandom().address;
  const deviceId = id(`EDMA-DEMO-DEVICE:${chainId}:${runTag}`);

  line("EDMA L2 — end-to-end demo: trade settlement, energy, buyback-and-burn, export");
  line("═".repeat(78));
  line(`  network          ${hre.network.name} (chain ${chainId}), block ${head.number}`);
  line(`  addresses from   ${addressFile}`);
  line(`  TradeSettlement  ${c.TradeSettlement}`);
  line(`  PoVGate          ${c.PoVGate}`);
  line(`  USDvf             ${c.EDSD}`);
  line(`  BurnReserve      ${c.BurnReserve}  (EDM ${c.EDM})`);
  line(`  EnergyApp        ${c.EnergyApplication}`);
  line(`  operator         ${deployer.address}  (signer #0, also application owner and redeemer)`);
  line(`  supplier         ${supplier.address}  (fresh random wallet, used for nothing else)`);
  line(`  producer         ${producer.address}  (fresh random wallet, owner of the demo device)`);
  line(`  recipient        ${recipient}  (dev account #${RECIPIENT_INDEX}, receives a transfer${edsdBridged ? " and bridges part of it to L1" : ""})`);
  line(`  USDvf            ${transfersOpen
    ? "OPEN: any address may receive it"
    : "CLOSED loop (D-30): only participants may receive it; the signer, as admin of the EDSD contract, admits the supplier, the recipient and the off-ramp desk"}`);
  if (bridge) {
    line(`  bridge           L2StandardBridge ${bridge.l2StandardBridge} ↔ L1StandardBridge ${bridge.l1StandardBridge} (L1 chain ${bridge.l1ChainId})`);
    line(`                   USDvf → ${edsdBridged ? `L1EDSD ${bridge.L1EDSD}` : transfersOpen ? "no L1EDSD in this deployment (USDvf is not bridged)" : "nothing: USDvf is closed, no L1EDSD"}; EDM ${edmBridged ? `= L2EDM, bridged from ${bridge.edm.l1Token}` : "not bridged in this deployment"}`);
  }
  line(`  treasury         ${treasury}`);
  line(`  order id         ${orderId}`);
  line(`  bill of lading   ${billOfLading.id}  → factHash ${factHash}`);

  const before = {
    treasury: await edsd.balanceOf(treasury),
    burnReserve: await edsd.balanceOf(burnReserve),
    totalSupply: await edsd.totalSupply(),
    totalLocked: await edsd.totalLocked(),
    receiptCount: await settlement.receiptCount(),
    recordCount: await gate.recordCount(),
    edsdReceived: await reserve.totalEdsdReceived(),
    edsdCovered: await reserve.totalEdsdCovered(),
    edsdOutstanding: await reserve.edsdOutstanding(),
    edmBurned: await reserve.totalEdmBurned(),
    edmSunk: await reserve.totalEdmSunk(),
    edmDestroyed: await reserve.totalEdmDestroyedInSupply(),
    edmSupply: await edm.totalSupply(),
    edmOperator: await edm.balanceOf(deployer.address),
    edmTotalBurned: edmBridged ? await edm.totalBurned() : null,
    recipient: await edsd.balanceOf(recipient),
    edsdEscrow: edsdBridged ? await l2Bridge.deposits(c.EDSD, bridge.L1EDSD) : null,
    ettTotalMinted: await energyLedger.totalMinted(),
    ettTotalConsumed: await energyLedger.totalConsumed(),
    cleCount: await certificate.countOf(1),
    certificateCount: await certificate.certificateCount(),
  };

  const balances = async (who) => ({
    total: await edsd.balanceOf(who),
    locked: await edsd.lockedOf(who),
    free: await edsd.freeBalanceOf(who),
  });
  const showBalances = async (label, who) => {
    const b = await balances(who);
    line(`     ${label}: total ${usd(b.total)}  locked ${usd(b.locked)}  free ${usd(b.free)}  USDvf`);
    return b;
  };

  // Evidence document of a milestone (no wall-clock time inside: the hash must be reproducible).
  const evidenceOf = (name) => ({
    schema: `TRADE_${name}_V1`,
    orderId,
    milestone: name,
    billOfLading: { ...billOfLading, containers: [...billOfLading.containers].sort() },
    documents: [{ type: `${name}_CERTIFICATE`, sha256: ethers.sha256(ethers.toUtf8Bytes(`${name}:${billOfLading.id}`)) }],
  });
  const claimOf = (name) => ({
    appId,
    subject: subjectOf(orderId, PURPOSES[name]),
    schemaId: SCHEMA_IDS[name],
    povHash: povHashOf(evidenceOf(name)),
    factHash,
  });
  /// The contract that calls PoVGate.verify for a claim of each application: attestations are
  /// signed for it and for nobody else.
  const consumerOf = (claim) => (claim.appId === energyAppId ? c.EnergyApplication : c.TradeSettlement);
  /// Sign `claim` with each [signer, roleId] for `consumer` (default: the application's own
  /// contract); issuedAt = latest block timestamp, expiresAt = +1h.
  const attest = async (claim, signerRoles, consumer = consumerOf(claim)) => {
    const now = (await ethers.provider.getBlock("latest")).timestamp;
    const out = [];
    for (const [signer, roleId] of signerRoles) {
      out.push(await signAttestation(signer, domain, claim, roleId, consumer, now, now + ATTESTATION_TTL));
    }
    return out;
  };
  // The protections shown live: name → { kind, observed, ... }. kind is "recorded" (a verdict in
  // a mined transaction), "revert" (a call simulated against the live state) or "unchanged".
  const protections = [];
  const protection = (name, kind, ok, detail, extra = {}) => {
    if (![...PROTECTIONS, ...BRIDGE_PROTECTIONS, ...CLOSED_PROTECTIONS, ...CLOSED_BRIDGE_PROTECTIONS].includes(name)) {
      throw new Error(`unknown protection: ${name}`);
    }
    protections.push({ name, kind, ok: Boolean(ok), detail, ...extra });
    expect(`protection shown: ${name}`, ok, detail);
  };
  /// Submit a settlement and read its verdict from the events of the mined transaction.
  const settleTx = async (label, name, claim, attestations) => {
    const receipt = await send(
      label,
      settlement.connect(deployer).settle(orderId, PURPOSES[name], claim.povHash, claim.factHash, attestations)
    );
    const result = { txHash: receipt.hash, settled: false, outcome: null, reason: null, receiptId: null, gateReason: null };
    for (const log of receipt.logs) {
      if (same(log.address, c.TradeSettlement)) {
        const ev = settlement.interface.parseLog(log);
        if (ev?.name === "MilestoneSettled") {
          Object.assign(result, { settled: true, outcome: "PASS", reason: "PASS", receiptId: ev.args.receiptId, recordId: ev.args.recordId });
        } else if (ev?.name === "SettlementRejected") {
          Object.assign(result, { outcome: OUTCOME[Number(ev.args.outcome)], reason: ev.args.reason });
        }
      } else if (same(log.address, c.PoVGate)) {
        const ev = gate.interface.parseLog(log);
        if (ev?.name === "ClaimFailed") result.gateReason = `${OUTCOME[Number(ev.args.outcome)]} ${ev.args.reason}`;
      }
    }
    if (result.outcome === null) throw new Error(`${label}: no MilestoneSettled or SettlementRejected event in ${receipt.hash}`);
    return result;
  };
  const rejected = [];
  // What the bridges did in this run (summary.bridge); the L2 transactions whose L2 → L1 message
  // the relayer must deliver are listed in bridgeInfo.toRelay.
  const bridgeInfo = bridge
    ? {
      l1ChainId: bridge.l1ChainId, l2StandardBridge: bridge.l2StandardBridge, L1EDSD: bridge.L1EDSD ?? null, transfersOpen,
      edmDeposit: null, edsdOut: null, lockedRefused: null, closedRefused: null, burn: null, toRelay: [],
    }
    : null;
  // The closed loop in this run (summary.closedLoop): who the signer admitted (or removed and
  // admitted again), as EDSD's admin.
  const closedLoop = { transfersOpen, admitted: [], removed: [] };
  /// Closed loop: admit `who` as a USDvf participant (the signer is EDSD's admin), unless it is one.
  const admitParticipant = async (who, label) => {
    if (await edsd.isParticipant(who)) {
      line(`   · ${label} ${who} is a USDvf participant already`);
      return;
    }
    await send(`EDSD.admitParticipant(${who}) — ${label} (closed loop, D-30; by the admin of the EDSD contract)`, edsd.connect(deployer).admitParticipant(who));
    closedLoop.admitted.push({ account: who, as: label });
  };

  // ── 0. EDM for the buyback, from L1 ───────────────────────────────────────
  // Sent first so that it arrives on L2 while the rest of the demo runs.
  let depositArrival = null; // promise of the deposit's arrival on L2
  if (edmBridged) {
    step("EDM for the buyback comes from Ethereum: deposit L1 EDM through the L1StandardBridge to the operator");
    const l1Signer = options.l1Signer;
    const from = await l1Signer.getAddress();
    line(`     ${E.formatUnits(EDM_BOUGHT, 18)} EDM ${bridge.edm.l1Token} on L1 chain ${bridge.l1ChainId}, from ${from} to the operator ${deployer.address} on L2`);
    line("     (stands for the EDM the off-ramp desk buys with the buyback's USDvf; the operator closes the buyback with it)");
    const l1Bridge = new ethers.Contract(bridge.l1StandardBridge, B.BRIDGE_ABI, l1Signer);
    await send(`approve the L1StandardBridge for ${E.formatUnits(EDM_BOUGHT, 18)} EDM`, l1Edm.approve(bridge.l1StandardBridge, EDM_BOUGHT), "L1");
    const operatorBefore = await edm.balanceOf(deployer.address);
    const l2BlockBefore = await ethers.provider.getBlockNumber();
    const escrowBefore = await l1Bridge.deposits(bridge.edm.l1Token, c.EDM);
    const depositReceipt = await send(
      `L1StandardBridge.bridgeERC20To(EDM → L2EDM, to the operator, ${E.formatUnits(EDM_BOUGHT, 18)} EDM, minGasLimit ${B.DEPOSIT_GAS_LIMIT})`,
      l1Bridge.bridgeERC20To(bridge.edm.l1Token, c.EDM, deployer.address, EDM_BOUGHT, B.DEPOSIT_GAS_LIMIT, "0x"), "L1"
    );
    bridgeInfo.edmDeposit = {
      l1TxHash: depositReceipt.hash, l1Block: depositReceipt.blockNumber, from, to: deployer.address, amount: edmU(EDM_BOUGHT),
      l1Escrow: { before: escrowBefore.toString(), after: (await l1Bridge.deposits(bridge.edm.l1Token, c.EDM)).toString() },
      l2TxHash: null, l2Block: null, arrived: false,
    };
    const deliver = async () => {
      if (options.deliverToL2) await options.deliverToL2(depositReceipt);
      const deadline = Date.now() + (options.depositWaitMs ?? DEPOSIT_WAIT_MS);
      while ((await edm.balanceOf(deployer.address)) < operatorBefore + EDM_BOUGHT) {
        if (Date.now() > deadline) {
          throw new Error(`the EDM deposit ${depositReceipt.hash} (L1) has not arrived on L2 after ${(options.depositWaitMs ?? DEPOSIT_WAIT_MS) / 1000} s`);
        }
        await new Promise((r) => setTimeout(r, 3000));
      }
      // The L2 transaction that minted it: the deposit's Mint by the L2 bridge (L2EDM emits Mint).
      const minted = await edm.queryFilter(edm.filters.Mint(deployer.address), l2BlockBefore);
      const mine = minted.find((ev) => ev.args.amount === EDM_BOUGHT) || minted.at(-1) || null;
      Object.assign(bridgeInfo.edmDeposit, { arrived: true, l2TxHash: mine ? mine.transactionHash : null, l2Block: mine ? mine.blockNumber : null });
    };
    if (options.deliverToL2) {
      await deliver();
      line(`     arrived on L2 (tx ${bridgeInfo.edmDeposit.l2TxHash})`);
    } else {
      depositArrival = deliver();
      depositArrival.catch(() => {}); // awaited in the buyback step; do not crash the process meanwhile
      line("     the rollup carries the deposit to L2 by itself (a deposit transaction); the demo goes on and waits for it at the buyback");
    }
  }

  // ── 1 ─────────────────────────────────────────────────────────────────────
  step("Attestors: four for trade, three for energy, one organisation each; one more the network has not approved");
  for (const a of [...tradeAttestors, ...energyAttestors, unapproved]) {
    const address = a.wallet.address;
    const info = await registry.getAttestor(a.app, address);
    if (Number(info.status) === 0) {
      await send(
        `admit ${a.who} (dev account #${a.signerIndex}, ${address}) as ${a.role} in the ${a.appName} application`,
        registry.admitAttestor(a.app, address, id(a.org), [a.roleId])
      );
    } else {
      line(`   · ${a.who} (dev account #${a.signerIndex}, ${address}) is admitted as ${a.role} in the ${a.appName} application`);
    }
    if (!(await registry.isAttestorActive(a.app, address))) {
      throw new Error(`${a.who} ${address} is admitted but not active — cannot run the demo`);
    }
    if (!(await registry.hasRole(a.app, address, a.roleId))) {
      throw new Error(`${a.who} ${address} is admitted without the ${a.role} role — cannot run the demo`);
    }
    // Every schema is on a shared fact type: the network must approve the attestor for it too.
    for (const [factTypeName, factType] of a.factTypes) {
      if (!(await registry.isFactTypeAttestor(factType, address))) {
        await send(`network approval: ${a.who} for the shared fact type ${factTypeName}`, registry.setFactTypeAttestor(factType, address, true));
      }
    }
  }
  if (await registry.isFactTypeAttestor(FACT_TYPES.BILL_OF_LADING, unapproved.wallet.address)) {
    throw new Error(`${unapproved.who} ${unapproved.wallet.address} is network-approved for BILL_OF_LADING — it must not be`);
  }
  line(`   · ${unapproved.who} ${unapproved.wallet.address}: admitted by the trade application, NOT approved by the network for BILL_OF_LADING`);
  const signersOf = {
    ON_BOARD: [[titleAgent, ROLES.TITLE]],
    CUSTOMS: [[customsBroker, ROLES.CUSTOMS]],
    ARRIVAL_QA: [[forwarder, ROLES.FORWARDER], [qaLab, ROLES.QA_LAB]],
    DELIVERY: [[forwarder, ROLES.FORWARDER]],
  };

  // ── 2 ─────────────────────────────────────────────────────────────────────
  step("Create the order: $100,000, four milestones");
  await send(
    "createOrder  ON_BOARD 20% / CUSTOMS 20% / ARRIVAL_QA 30% / DELIVERY 30%",
    settlement.createOrder(
      orderId,
      supplier.address,
      corridorId,
      ORDER_TOTAL,
      MILESTONES.map((m) => ({ milestoneId: PURPOSES[m.name], weightBps: m.weightBps, schemaId: SCHEMA_IDS[m.name] }))
    )
  );
  for (const m of MILESTONES) {
    const ms = await settlement.getMilestone(orderId, PURPOSES[m.name]);
    line(`     ${m.name.padEnd(11)} ${String(m.weightBps / 100).padStart(3)}%  ${usd(ms.amount).padStart(11)} USDvf   signed by ${SCHEMA_ROLES[m.name].join(" + ")}`);
  }

  // ── 3 ─────────────────────────────────────────────────────────────────────
  step("Try to settle ON_BOARD before the order is funded (must be rejected)");
  {
    const claim = claimOf("ON_BOARD");
    const r = await settleTx("settle ON_BOARD with genuine evidence, order not funded", "ON_BOARD", claim, await attest(claim, signersOf.ON_BOARD));
    line(`     verdict: ${r.outcome} ${r.reason}  — recorded on-chain (SettlementRejected), nothing moved`);
    expect("unfunded settlement is rejected with FAIL_PENDING_FUNDS", !r.settled && r.outcome === "FAIL_PENDING_FUNDS", `got ${r.outcome} ${r.reason}`);
    expect("no USDvf exists for the order yet", (await edsd.balanceOf(supplier.address)) === 0n);
    expect("no receipt was written", (await settlement.receiptCount()) === before.receiptCount);
    rejected.push({ what: "trade: ON_BOARD before funding", outcome: r.outcome, reason: r.reason, txHash: r.txHash });
  }

  // ── 4 ─────────────────────────────────────────────────────────────────────
  step("Fund the order: $100,000 minted as LOCKED USDvf in the supplier's wallet");
  if (!transfersOpen) {
    line("     USDvf is closed (D-30): the mint goes to the supplier, so the supplier is admitted first");
    await admitParticipant(supplier.address, "the supplier");
  }
  const paymentRef = id(`payment:SWIFT-MT103:${runTag}`);
  const termsAtStart = await feeRouter.feeTerms(corridorId, FEE_MILESTONE);
  await send(`fundOrder  paymentRef ${short(paymentRef)}`, settlement.fundOrder(orderId, paymentRef));
  const fixedTerms = await settlement.feeTermsOf(orderId);
  line(`     fee terms fixed for this order at funding: ${(Number(fixedTerms.rateBps) / 100).toFixed(2)}% per milestone, at most ${Number(fixedTerms.cumulativeCapBps) / 100}% of the order`);
  expect("the order's fee terms are fixed at funding and equal the router's at that moment",
    fixedTerms.fixed_ && fixedTerms.rateBps === termsAtStart.rateBps && fixedTerms.cumulativeCapBps === termsAtStart.cumulativeCapBps);
  {
    const lock = await edsd.getLock(c.TradeSettlement, subjectOf(orderId, PURPOSES.ON_BOARD));
    line(`     lock of ON_BOARD (controller TradeSettlement): ${usd(lock.amount)} USDvf held for ${lock.holder}`);
    expect("the ON_BOARD tranche is a lock of TradeSettlement for the supplier",
      same(lock.controller, c.TradeSettlement) && same(lock.holder, supplier.address) && lock.amount === (ORDER_TOTAL * 2000n) / 10_000n,
      `controller ${lock.controller}, holder ${lock.holder}, amount ${lock.amount}`);
  }
  {
    const b = await showBalances("supplier", supplier.address);
    expect("supplier holds 100,000 USDvf, all locked, 0 free", b.total === ORDER_TOTAL && b.locked === ORDER_TOTAL && b.free === 0n);
    // While closed the recipient is not a participant yet: the treasury (one) shows the lock alone.
    const lockedTo = transfersOpen ? recipient : treasury;
    const reason = await mustRevert(
      "transfer of locked USDvf",
      () => edsd.connect(supplier).transfer.staticCall(lockedTo, ethers.parseUnits("1", 6)),
      known
    );
    line(`     transfer of 1 locked USDvf to ${transfersOpen ? "the recipient" : "the treasury (a participant)"} (simulated, not sent) reverts: ${reason}`);
  }
  await send(`send ${ethers.formatEther(GAS_FUNDS)} ETH to the supplier for gas (used in step 9)`, deployer.sendTransaction({ to: supplier.address, value: GAS_FUNDS }));

  // ── 5 ─────────────────────────────────────────────────────────────────────
  const results = {};
  const settleMilestone = async (name) => {
    const claim = claimOf(name);
    const attestations = await attest(claim, signersOf[name]);
    const r = await settleTx(`settle ${name}  (attested by ${SCHEMA_ROLES[name].join(" + ")})`, name, claim, attestations);
    if (!expect(`${name} settles`, r.settled, `got ${r.outcome} ${r.reason}`)) {
      throw new Error(`${name} did not settle: ${r.outcome} ${r.reason}`);
    }
    const rc = await settlement.getReceipt(r.receiptId);
    const schema = await registry.getSchema(appId, SCHEMA_IDS[name]);
    results[name] = {
      txHash: r.txHash,
      receiptId: r.receiptId,
      recordId: rc.recordId,
      povHash: claim.povHash,
      uniquenessKey: uniquenessKey(appId, schema, factHash),
      gross: rc.trancheGross,
      fee: rc.fee,
      treasury: rc.treasuryAmount,
      burnReserve: rc.burnReserveAmount,
      net: rc.netToSupplier,
    };
    line(`     PASS → receipt ${short(r.receiptId)}, PoV record ${short(rc.recordId)}`);
    line(`     gross ${usd(rc.trancheGross)}  fee ${usd(rc.fee)} (treasury ${usd(rc.treasuryAmount)} + burn reserve ${usd(rc.burnReserveAmount)})  net ${usd(rc.netToSupplier)} USDvf`);
    await showBalances("supplier", supplier.address);
    return r;
  };

  step("Settle ON_BOARD: verification + release in ONE transaction");
  await settleMilestone("ON_BOARD");

  // ── 6 ─────────────────────────────────────────────────────────────────────
  step("Four attempts that must NOT move money");
  {
    line("   (a) CUSTOMS submitted with the TITLE agent's signature (it does not hold the CUSTOMS role)");
    const claim = claimOf("CUSTOMS");
    const supplierBefore = await balances(supplier.address);
    const r = await settleTx("settle CUSTOMS signed by the title agent as CUSTOMS", "CUSTOMS", claim, await attest(claim, [[titleAgent, ROLES.CUSTOMS]]));
    line(`     verdict: ${r.outcome} ${r.reason}  — the transaction succeeded and recorded the failure`);
    line(`     (PoVGate emitted ClaimFailed: ${r.gateReason}; TradeSettlement emitted SettlementRejected)`);
    expect("wrong-role settlement is rejected with FAIL_SIG", !r.settled && r.outcome === "FAIL_SIG", `got ${r.outcome} ${r.reason}`);
    const supplierAfter = await balances(supplier.address);
    expect("supplier balances unchanged by the failed claim", supplierAfter.free === supplierBefore.free && supplierAfter.locked === supplierBefore.locked);
    const ms = await settlement.getMilestone(orderId, PURPOSES.CUSTOMS);
    expect("CUSTOMS is still PENDING", MILESTONE_STATUS[Number(ms.status)] === "PENDING");
    rejected.push({ what: "trade: CUSTOMS signed by a key without the CUSTOMS role", outcome: r.outcome, reason: r.reason, txHash: r.txHash });

    line("   (b) replay of the already-settled ON_BOARD (same evidence, freshly signed)");
    const replay = claimOf("ON_BOARD");
    const replayAtt = await attest(replay, signersOf.ON_BOARD);
    const reason = await mustRevert(
      "replay of ON_BOARD",
      () => settlement.connect(deployer).settle.staticCall(orderId, PURPOSES.ON_BOARD, replay.povHash, replay.factHash, replayAtt),
      known
    );
    line(`     simulated with staticCall (not sent): reverts ${reason}`);
    line("     Why a revert and not a recorded verdict: the milestone is already SETTLED, which is a caller");
    line("     error, so TradeSettlement refuses before asking the gate (a milestone settles at most once).");
    line("     Behind it the gate holds the same line twice more: the subject already has a VALID record,");
    line("     and the uniqueness key (BILL_OF_LADING, ON_BOARD, this B/L) is claimed in the One-Claim ledger:");
    const key = results.ON_BOARD.uniquenessKey;
    const claimedBy = await ledger.claimedBy(key);
    line(`     ledger.claimedBy(${short(key)}) = record ${short(claimedBy)}`);
    expect("ON_BOARD uniqueness key is claimed by its record", claimedBy === results.ON_BOARD.recordId);

    /// A CUSTOMS settlement that the gate must fail with FAIL_SIG and `reason`, moving nothing.
    const rejectedCustoms = async (label, what, attestations, reason) => {
      const balancesBefore = await balances(supplier.address);
      const r = await settleTx(label, "CUSTOMS", claim, attestations);
      line(`     verdict: ${r.outcome} ${r.reason}  — recorded on-chain (PoVGate ClaimFailed: ${r.gateReason})`);
      const balancesAfter = await balances(supplier.address);
      const status = MILESTONE_STATUS[Number((await settlement.getMilestone(orderId, PURPOSES.CUSTOMS)).status)];
      const ok = !r.settled && r.outcome === "FAIL_SIG" && r.reason === reason &&
        balancesAfter.free === balancesBefore.free && balancesAfter.locked === balancesBefore.locked && status === "PENDING";
      rejected.push({ what, outcome: r.outcome, reason: r.reason, txHash: r.txHash });
      return { ok, r };
    };

    line("   (c) CUSTOMS signed by the genuine customs broker, but FOR ANOTHER CONSUMER (EnergyApplication)");
    line("       An attestation names the one contract that may present it to the gate.");
    {
      const forOther = await attest(claim, signersOf.CUSTOMS, c.EnergyApplication);
      const { ok, r } = await rejectedCustoms(
        "settle CUSTOMS with the broker's signature made for EnergyApplication",
        "trade: CUSTOMS signature made for another consumer", forOther, "E_SIG_INVALID"
      );
      protection("signature made for another consumer", "recorded", ok,
        `expected FAIL_SIG E_SIG_INVALID and nothing moved, got ${r.outcome} ${r.reason}`,
        { outcome: r.outcome, reason: r.reason, txHash: r.txHash, signedFor: c.EnergyApplication, presentedBy: c.TradeSettlement });
    }

    line(`   (d) CUSTOMS signed by ${unapproved.who}: admitted by the application with the CUSTOMS role,`);
    line("       but not approved by the network for the shared fact type BILL_OF_LADING");
    {
      const { ok, r } = await rejectedCustoms(
        "settle CUSTOMS signed by an attestor the network has not approved",
        "trade: CUSTOMS signed by an attestor not network-approved for BILL_OF_LADING",
        await attest(claim, [[unapproved.wallet, ROLES.CUSTOMS]]), "E_ATTESTOR_NOT_NETWORK_APPROVED"
      );
      protection("attestor not network-approved for a shared fact type", "recorded", ok,
        `expected FAIL_SIG E_ATTESTOR_NOT_NETWORK_APPROVED and nothing moved, got ${r.outcome} ${r.reason}`,
        { outcome: r.outcome, reason: r.reason, txHash: r.txHash, attestor: unapproved.wallet.address });
    }
  }

  // ── 7 ─────────────────────────────────────────────────────────────────────
  step("The admin changes the fee rate; the funded order keeps the terms fixed at funding");
  {
    const changedRate = Number(fixedTerms.rateBps) === CHANGED_RATE_BPS ? CHANGED_RATE_BPS / 2 : CHANGED_RATE_BPS;
    await send(
      `FeeRouter.setGlobalFee(MILESTONE_FEE, ${changedRate} bps, ${fixedTerms.cumulativeCapBps} bps)  — ${(Number(fixedTerms.rateBps) / 100).toFixed(2)}% → ${changedRate / 100}%`,
      feeRouter.setGlobalFee(FEE_MILESTONE, changedRate, fixedTerms.cumulativeCapBps)
    );
    let settledAtOldRate = false;
    let detail = "";
    let customsTx = null;
    try {
      const routerNow = await feeRouter.feeTerms(corridorId, FEE_MILESTONE);
      const orderNow = await settlement.feeTermsOf(orderId);
      line(`     router now: ${Number(routerNow.rateBps) / 100}%   this order: still ${Number(orderNow.rateBps) / 100}% (fixed at funding)`);
      const r = await settleMilestone("CUSTOMS");
      customsTx = r.txHash;
      const gross = results.CUSTOMS.gross;
      const feeAtFixed = (gross * BigInt(fixedTerms.rateBps)) / 10_000n;
      const feeAtChanged = (gross * BigInt(changedRate)) / 10_000n;
      settledAtOldRate = Number(routerNow.rateBps) === changedRate && orderNow.rateBps === fixedTerms.rateBps &&
        results.CUSTOMS.fee === feeAtFixed && results.CUSTOMS.fee !== feeAtChanged;
      detail = `CUSTOMS fee ${usd(results.CUSTOMS.fee)} USDvf; at the fixed rate ${usd(feeAtFixed)}, at the changed rate it would be ${usd(feeAtChanged)}`;
      line(`     ${detail}`);
    } finally {
      // Put the rate back whatever happened, so a later run starts from the deployed terms.
      await send(
        `FeeRouter.setGlobalFee(MILESTONE_FEE, ${fixedTerms.rateBps} bps, ${fixedTerms.cumulativeCapBps} bps)  — restored`,
        feeRouter.setGlobalFee(FEE_MILESTONE, fixedTerms.rateBps, fixedTerms.cumulativeCapBps)
      );
    }
    const restored = await feeRouter.feeTerms(corridorId, FEE_MILESTONE);
    expect("the fee rate is restored", restored.rateBps === fixedTerms.rateBps && restored.cumulativeCapBps === fixedTerms.cumulativeCapBps);
    protection("fee rate changed after funding", "unchanged", settledAtOldRate, detail,
      { fixedRateBps: Number(fixedTerms.rateBps), changedRateBps: changedRate, fee: results.CUSTOMS ? results.CUSTOMS.fee.toString() : null, txHash: customsTx });
  }

  step(edsdBridged ? "Settle ARRIVAL_QA (two attestors, two organisations)" : "Settle ARRIVAL_QA (two attestors, two organisations) and DELIVERY");
  await settleMilestone("ARRIVAL_QA");
  if (edsdBridged) {
    step("DELIVERY is still unsettled: the supplier tries to bridge its LOCKED USDvf to Ethereum (must be refused)");
    const b = await balances(supplier.address);
    line(`     supplier: ${usd(b.free)} USDvf free (released tranches), ${usd(b.locked)} USDvf locked (the DELIVERY tranche)`);
    // The real L2StandardBridge pulls the tokens with transferFrom: the allowance is given, so the
    // only thing that can stop the transfer is EDSD's lock check.
    await send(`supplier approves the L2StandardBridge for its whole balance (${usd(b.total)} USDvf)`,
      edsd.connect(supplier).approve(bridge.l2StandardBridge, b.total));
    const asSupplier = l2Bridge.connect(supplier);
    const reason = await mustRevert(
      "bridging a locked balance to L1",
      () => asSupplier.bridgeERC20To.staticCall(c.EDSD, bridge.L1EDSD, supplier.address, b.total, B.BRIDGE_GAS_LIMIT, "0x"),
      known
    );
    line(`     L2StandardBridge.bridgeERC20To(USDvf → L1EDSD, ${usd(b.total)} USDvf) from the supplier (simulated, not sent) reverts:`);
    line(`       ${reason}`);
    // The same call for the free part alone goes through: the refusal is the lock, nothing else.
    let freePasses = false;
    try {
      await asSupplier.bridgeERC20To.staticCall(c.EDSD, bridge.L1EDSD, supplier.address, b.free, B.BRIDGE_GAS_LIMIT, "0x");
      freePasses = true;
    } catch (error) {
      line(`     ! the free part alone was refused too: ${describeRevert(error, known)}`);
    }
    line(`     the same call for the ${usd(b.free)} free USDvf alone (simulated, not sent): ${freePasses ? "would go through" : "refused"}`);
    const expected = `InsufficientFreeBalance(${supplier.address}, ${b.free}, ${b.total})`;
    const escrowNow = await l2Bridge.deposits(c.EDSD, bridge.L1EDSD);
    bridgeInfo.lockedRefused = {
      supplier: supplier.address, free: u(b.free), locked: u(b.locked), attempted: u(b.total), revert: reason, freePartWouldPass: freePasses,
      bridge: bridge.l2StandardBridge, milestoneUnsettled: "DELIVERY",
    };
    protection("locked USDvf bridged to L1", "revert", reason === expected && freePasses && b.locked > 0n,
      `expected ${expected} with the free part passing, got ${reason}${freePasses ? "" : " (free part refused too)"}`,
      { revert: reason, supplier: supplier.address, attempted: b.total.toString(), free: b.free.toString(), locked: b.locked.toString(), freePartWouldPass: freePasses });
    expect("nothing was escrowed by the refused attempt and the supplier's balance is whole",
      escrowNow === before.edsdEscrow && (await balances(supplier.address)).total === b.total);
    step("Settle DELIVERY");
  }
  await settleMilestone("DELIVERY");
  const order = await settlement.getOrder(orderId);
  line(`     order status: ${ORDER_STATUS[Number(order.status)]}  (fees charged ${usd(order.feesCharged)} USDvf)`);
  expect("order is COMPLETED", ORDER_STATUS[Number(order.status)] === "COMPLETED");
  // Read now: the export step later revokes one of these records on purpose.
  const allSettledAndValid = await (async () => {
    if (ORDER_STATUS[Number(order.status)] !== "COMPLETED") return false;
    for (const m of MILESTONES) {
      const ms = await settlement.getMilestone(orderId, PURPOSES[m.name]);
      if (MILESTONE_STATUS[Number(ms.status)] !== "SETTLED") return false;
      if (ms.recordId !== results[m.name].recordId || !(await gate.isValid(ms.recordId))) return false;
      if ((await ledger.claimedBy(results[m.name].uniquenessKey)) !== ms.recordId) return false;
    }
    return true;
  })();
  const afterFees = { treasury: await edsd.balanceOf(treasury), burnReserve: await edsd.balanceOf(burnReserve) };

  // ── 8 ─────────────────────────────────────────────────────────────────────
  step("Free USDvf is an ordinary ERC-20: transfer part, redeem the rest");
  const freeAfterSettlement = (await balances(supplier.address)).free;
  if (!transfersOpen) {
    // The closed loop: the recipient is an outsider until the admin admits it.
    line(`   USDvf is closed (D-30): the recipient ${recipient} must be a participant to receive it`);
    if (await edsd.isParticipant(recipient)) {
      // An earlier run admitted it: removed (and admitted again below) so the refusal can be shown.
      await send(`EDSD.removeParticipant(${recipient}) — admitted by an earlier run; removed to show the refusal (by the admin of the EDSD contract)`,
        edsd.connect(deployer).removeParticipant(recipient));
      closedLoop.removed.push({ account: recipient, as: "the transfer recipient" });
    }
    const reason = await mustRevert(
      "transfer to an outsider while closed",
      () => edsd.connect(supplier).transfer.staticCall(recipient, TRANSFER_AMOUNT),
      known
    );
    line(`     supplier → recipient, ${usd(TRANSFER_AMOUNT)} free USDvf, recipient not a participant (simulated, not sent) reverts: ${reason}`);
    const expected = `RecipientNotParticipant(${recipient})`;
    protection("USDvf to an outsider (closed loop)", "revert", reason === expected && !(await edsd.isParticipant(recipient)),
      `expected ${expected}, got ${reason}`, { revert: reason, from: supplier.address, to: recipient, amount: TRANSFER_AMOUNT.toString() });
    await admitParticipant(recipient, "the transfer recipient");
  }
  await send(`supplier transfers ${usd(TRANSFER_AMOUNT)} USDvf to ${recipient}`, edsd.connect(supplier).transfer(recipient, TRANSFER_AMOUNT));
  if (bridge && !transfersOpen) {
    // No L1EDSD while closed; the L2StandardBridge (a predeploy) can never be a participant, so
    // its pull of the recipient's USDvf reverts: nothing reaches L1, nothing to relay.
    line(`   The recipient tries to bridge ${usd(BRIDGE_OUT_AMOUNT)} of its free USDvf to Ethereum while USDvf is closed (must be refused)`);
    await send(`send ${ethers.formatEther(GAS_FUNDS)} ETH to the recipient for gas`, deployer.sendTransaction({ to: recipient, value: GAS_FUNDS }));
    // The allowance is given, so the only thing that can stop the bridge's pull is the closed loop.
    await send(`recipient approves the L2StandardBridge for ${usd(BRIDGE_OUT_AMOUNT)} USDvf`, edsd.connect(recipientWallet).approve(bridge.l2StandardBridge, BRIDGE_OUT_AMOUNT));
    const recipientBefore = await edsd.balanceOf(recipient);
    const bridgeHeldBefore = await edsd.balanceOf(bridge.l2StandardBridge);
    const reason = await mustRevert(
      "bridging USDvf while closed",
      () => l2Bridge.connect(recipientWallet).bridgeERC20To.staticCall(c.EDSD, E.ZeroAddress, recipient, BRIDGE_OUT_AMOUNT, B.BRIDGE_GAS_LIMIT, "0x"),
      known
    );
    line(`     L2StandardBridge.bridgeERC20To(USDvf, ${usd(BRIDGE_OUT_AMOUNT)} USDvf; no L1EDSD exists) from the recipient (simulated, not sent) reverts:`);
    line(`       ${reason}`);
    const expected = `RecipientNotParticipant(${E.getAddress(bridge.l2StandardBridge)})`;
    const unchanged = (await edsd.balanceOf(recipient)) === recipientBefore && (await edsd.balanceOf(bridge.l2StandardBridge)) === bridgeHeldBefore;
    bridgeInfo.closedRefused = {
      from: recipient, amount: u(BRIDGE_OUT_AMOUNT), bridge: bridge.l2StandardBridge, revert: reason, balancesUnchanged: unchanged,
    };
    protection("USDvf bridged to L1 while closed", "revert", reason === expected && unchanged,
      `expected ${expected} with nothing moved, got ${reason}`, { revert: reason, from: recipient, bridge: bridge.l2StandardBridge, amount: BRIDGE_OUT_AMOUNT.toString() });
  }
  if (edsdBridged) {
    // Free EDSD crosses to Ethereum: escrowed by the L2StandardBridge, minted as L1EDSD on L1 once
    // the withdrawal is proven and finalized there (the relayer's job; this demo leaves it pending).
    line(`   The recipient (dev account #${RECIPIENT_INDEX}) bridges ${usd(BRIDGE_OUT_AMOUNT)} of its free USDvf to L1EDSD on Ethereum`);
    await send(`send ${ethers.formatEther(GAS_FUNDS)} ETH to the recipient for gas`, deployer.sendTransaction({ to: recipient, value: GAS_FUNDS }));
    const escrowBefore = await l2Bridge.deposits(c.EDSD, bridge.L1EDSD);
    const bridgeHeldBefore = await edsd.balanceOf(bridge.l2StandardBridge);
    const recipientBefore = await edsd.balanceOf(recipient);
    await send(`recipient approves the L2StandardBridge for ${usd(BRIDGE_OUT_AMOUNT)} USDvf`, edsd.connect(recipientWallet).approve(bridge.l2StandardBridge, BRIDGE_OUT_AMOUNT));
    const out = await send(
      `L2StandardBridge.bridgeERC20To(USDvf → L1EDSD ${bridge.L1EDSD}, to ${recipient} on L1, ${usd(BRIDGE_OUT_AMOUNT)} USDvf, minGasLimit ${B.BRIDGE_GAS_LIMIT})`,
      l2Bridge.connect(recipientWallet).bridgeERC20To(c.EDSD, bridge.L1EDSD, recipient, BRIDGE_OUT_AMOUNT, B.BRIDGE_GAS_LIMIT, "0x")
    );
    const escrowAfter = await l2Bridge.deposits(c.EDSD, bridge.L1EDSD);
    const bridgeHeldAfter = await edsd.balanceOf(bridge.l2StandardBridge);
    const initiated = out.logs.some((log) => same(log.address, bridge.l2StandardBridge));
    let l1Balance = null;
    if (options.l1Provider) {
      try {
        l1Balance = (await new ethers.Contract(bridge.L1EDSD, B.TOKEN_ABI, options.l1Provider).balanceOf(recipient)).toString();
      } catch (error) {
        line(`     ! could not read L1EDSD on L1: ${String(error?.shortMessage || error?.message || error).split("\n")[0]}`);
      }
    }
    bridgeInfo.edsdOut = {
      txHash: out.hash, block: out.blockNumber, from: recipient, to: recipient, amount: u(BRIDGE_OUT_AMOUNT), minGasLimit: B.BRIDGE_GAS_LIMIT,
      escrow: { before: u(escrowBefore), after: u(escrowAfter) }, bridgeHeld: { before: u(bridgeHeldBefore), after: u(bridgeHeldAfter) },
      recipient: { before: u(recipientBefore), after: u(await edsd.balanceOf(recipient)) }, initiatedEvent: initiated,
      l1BalanceAtDemoEnd: l1Balance, pending: "proven and finalized on L1 by the relayer (script/relay --all-pending, source edsd-bridge)",
    };
    bridgeInfo.toRelay.push({ what: "USDvf withdrawal to L1EDSD", l2TxHash: out.hash });
    line(`     escrowed by the L2StandardBridge for L1EDSD: ${usd(escrowBefore)} → ${usd(escrowAfter)} USDvf; the withdrawal waits for the relayer`);
    expect("the bridge escrows exactly the bridged USDvf (deposits and its balance), taken from the recipient",
      escrowAfter - escrowBefore === BRIDGE_OUT_AMOUNT && bridgeHeldAfter - bridgeHeldBefore === BRIDGE_OUT_AMOUNT &&
        recipientBefore - (await edsd.balanceOf(recipient)) === BRIDGE_OUT_AMOUNT && initiated);
  }
  const redeemAmount = freeAfterSettlement - TRANSFER_AMOUNT;
  const payoutRef = id(`payout:IBAN-demo:${runTag}`);
  await send(`supplier requests redemption of ${usd(redeemAmount)} USDvf`, edsd.connect(supplier).requestRedemption(redeemAmount, payoutRef));
  const redemptionId = await edsd.redemptionCount();
  // The redemption fee fixed at request (D-37): 0 unless the deployment set a rate
  // (EDSD_REDEMPTION_FEE_BPS); settlement burns amount − fee and pays the fee to the treasury.
  let redemptionFee;
  {
    const red = await edsd.getRedemption(redemptionId);
    if (!same(red.holder, supplier.address) || red.amount !== redeemAmount) {
      throw new Error(`redemption #${redemptionId} is not the supplier's (another redemption was requested at the same time)`);
    }
    redemptionFee = red.fee;
  }
  const feeRecipient = redemptionFee > 0n ? await edsd.redemptionFeeRecipient() : null;
  line(`     redemption #${redemptionId} pending: ${usd(await edsd.pendingRedemptions())} USDvf held in escrow by the token contract; redemption fee ${usd(redemptionFee)} USDvf`);
  await send(
    `redeemer settles redemption #${redemptionId} (payout made off-chain → ${usd(redeemAmount - redemptionFee)} USDvf burned${redemptionFee > 0n ? `, ${usd(redemptionFee)} fee to the recipient` : ""})`,
    edsd.connect(deployer).settleRedemption(redemptionId)
  );
  await showBalances("supplier ", supplier.address);
  await showBalances("recipient", recipient);

  // ── 9 ─────────────────────────────────────────────────────────────────────
  step("Energy: register a device, verify a meter window through PoV, mint ETT");
  const meterSchemaId = await energyApp.meterSchemaId();
  if (!same(meterSchemaId, ENERGY_SCHEMA_IDS.METER_WINDOW)) {
    throw new Error(`EnergyApplication.meterSchemaId is ${meterSchemaId}, not ENERGY_METER_WINDOW_V1`);
  }
  const deviceFile = { kind: "solar-plant", name: `EDMA demo plant ${runTag}`, nameplateWatts: DEVICE_MAX_POWER_WATTS, site: "AE-DXB" };
  const deviceMetadataHash = povHashOf(deviceFile);
  // The last four whole hours that have already ended on this chain. The device is in service
  // from the start of that window: nothing before it can ever be minted for this device.
  const chainNow = (await ethers.provider.getBlock("latest")).timestamp;
  const windowEnd = Math.floor(chainNow / 3600) * 3600;
  const windowStart = windowEnd - WINDOW_SECONDS;
  const deviceValidFrom = windowStart;
  await send(
    `registerDevice ${short(deviceId)} → producer ${producer.address}, max power ${DEVICE_MAX_POWER_WATTS / 1000} kW, valid from ${new Date(deviceValidFrom * 1000).toISOString()}`,
    energyApp.registerDevice(deviceId, producer.address, deviceMetadataHash, DEVICE_MAX_POWER_WATTS, deviceValidFrom, ethers.ZeroHash)
  );
  const meterEvidence = {
    schema: "ENERGY_METER_WINDOW_V1", deviceId, windowStart, windowEnd, kWh: WINDOW_KWH.toString(),
    readings: [{ register: "1.8.0", unit: "kWh", delta: WINDOW_KWH.toString() }],
  };
  const meterClaim = {
    appId: energyAppId,
    // the producer is part of what the meter operator signs: who receives the units
    subject: await energyApp.meterSubjectOf(deviceId, producer.address, windowStart, windowEnd, WINDOW_KWH),
    schemaId: meterSchemaId,
    povHash: povHashOf(meterEvidence),
    factHash: await energyApp.meterFactOf(deviceId, windowStart, windowEnd),
  };
  /// Submit the window and read the verdict from the events of the mined transaction.
  const submitWindow = async (label, attestations) => {
    const hint = await energyApp.findWindowHint(deviceId, windowStart);
    const receipt = await send(
      label,
      energyApp.connect(deployer).submitMeterWindow(deviceId, windowStart, windowEnd, WINDOW_KWH, hint, meterClaim.povHash, attestations)
    );
    const result = { txHash: receipt.hash, minted: false, outcome: null, reason: null, entryId: null, recordId: null, units: null };
    for (const log of receipt.logs) {
      if (!same(log.address, c.EnergyApplication)) continue;
      const ev = energyApp.interface.parseLog(log);
      if (ev?.name === "MeterWindowMinted") {
        Object.assign(result, { minted: true, outcome: "PASS", reason: "PASS", entryId: ev.args.entryId, recordId: ev.args.recordId, units: ev.args.units });
      } else if (ev?.name === "MeterWindowRejected") {
        Object.assign(result, { outcome: OUTCOME[Number(ev.args.outcome)], reason: ev.args.reason });
      }
    }
    if (result.outcome === null) throw new Error(`${label}: no MeterWindowMinted or MeterWindowRejected event in ${receipt.hash}`);
    return result;
  };
  line(`     window [${new Date(windowStart * 1000).toISOString()}, ${new Date(windowEnd * 1000).toISOString()})  reading ${WINDOW_KWH} kWh`);
  {
    line("   (a) the reading signed by the carbon verifier's key (not approved by the network for METER_WINDOW,");
    line("       and without the METER_OPERATOR role)");
    const r = await submitWindow(
      "submitMeterWindow signed by the carbon verifier as METER_OPERATOR",
      await attest(meterClaim, [[carbonVerifier, ENERGY_ROLES.METER_OPERATOR]])
    );
    line(`     verdict: ${r.outcome} ${r.reason}  — recorded on-chain (MeterWindowRejected), nothing minted`);
    expect("wrong-role meter window is rejected with FAIL_SIG", !r.minted && r.outcome === "FAIL_SIG", `got ${r.outcome} ${r.reason}`);
    expect("no ETT was minted by the rejected window", (await energyLedger.balanceOf(producer.address)) === 0n);
    rejected.push({ what: "energy: meter window signed by a key that is neither approved for METER_WINDOW nor a METER_OPERATOR", outcome: r.outcome, reason: r.reason, txHash: r.txHash });
  }
  {
    line("   (b) the four hours BEFORE the device's validFrom, correctly signed by the meter operator");
    const earlyStart = windowStart - WINDOW_SECONDS;
    const earlyClaim = {
      appId: energyAppId,
      subject: await energyApp.meterSubjectOf(deviceId, producer.address, earlyStart, windowStart, WINDOW_KWH),
      schemaId: meterSchemaId,
      povHash: povHashOf({ ...meterEvidence, windowStart: earlyStart, windowEnd: windowStart }),
      factHash: await energyApp.meterFactOf(deviceId, earlyStart, windowStart),
    };
    const earlyAtt = await attest(earlyClaim, [[meterOperator, ENERGY_ROLES.METER_OPERATOR]]);
    const reason = await mustRevert(
      "meter window before validFrom",
      () => energyApp.connect(deployer).submitMeterWindow.staticCall(deviceId, earlyStart, windowStart, WINDOW_KWH, 0, earlyClaim.povHash, earlyAtt),
      known
    );
    line(`     simulated against the live state (not sent): reverts ${reason}`);
    protection("meter window before the device's validFrom", "revert", reason.startsWith("WindowBeforeValidFrom("), `got ${reason}`,
      { revert: reason, windowStart: earlyStart, validFrom: deviceValidFrom });
    expect("nothing was minted for the early window", (await energyLedger.balanceOf(producer.address)) === 0n);
  }
  line("   (c) the same reading as (a), signed by the meter operator");
  const windowResult = await submitWindow(
    "submitMeterWindow  (attested by METER_OPERATOR)",
    await attest(meterClaim, [[meterOperator, ENERGY_ROLES.METER_OPERATOR]])
  );
  if (!expect("the meter window is verified and minted", windowResult.minted, `got ${windowResult.outcome} ${windowResult.reason}`)) {
    throw new Error(`the meter window was not minted: ${windowResult.outcome} ${windowResult.reason}`);
  }
  const ettMinted = WINDOW_KWH / 10n;
  line(`     PASS → ledger entry #${windowResult.entryId}, PoV record ${short(windowResult.recordId)}, ${windowResult.units} ETT to the producer`);
  expect("ETT minted = kWh / 10", windowResult.units === ettMinted && (await energyLedger.balanceOf(producer.address)) === ettMinted);

  // ── 10 ────────────────────────────────────────────────────────────────────
  step("Energy: convert 100 ETT into one CLE certificate (1 MWh)");
  await send(`send ${ethers.formatEther(GAS_FUNDS)} ETH to the producer for gas`, deployer.sendTransaction({ to: producer.address, value: GAS_FUNDS }));
  const cleReceipt = await send(`producer mints ${CLE_COUNT} CLE (programme type REC, declared)`, energyApp.connect(producer).mintCLE(CLE_COUNT, programmeType));
  let cleTokenId = null;
  let cleConsumptionId = null;
  for (const log of cleReceipt.logs) {
    if (!same(log.address, c.EnergyApplication)) continue;
    const ev = energyApp.interface.parseLog(log);
    if (ev?.name === "CLEMinted") {
      cleTokenId = ev.args.firstTokenId;
      cleConsumptionId = ev.args.consumptionId;
    }
  }
  if (cleTokenId === null) throw new Error(`no CLEMinted event in ${cleReceipt.hash}`);
  const ettLeft = ettMinted - 100n * CLE_COUNT;
  let cle = await certificate.getCertificate(cleTokenId);
  line(`     certificate #${cleTokenId}: family CLE, quantity ${cle.quantity} ETT, owner ${await certificate.ownerOf(cleTokenId)}`);
  line(`     producer: ${await energyLedger.balanceOf(producer.address)} ETT left, ${await certificate.balanceOf(producer.address)} certificate(s)`);

  // ── serial binding ────────────────────────────────────────────────────────
  step("Energy: bind the certificate to its registry serial through PoV");
  const serial = `IREC-AE-${head.number}-${head.timestamp}`; // canonical: 0-9, A-Z and '-' only
  const badSerial = serial.toLowerCase().replace(/-/g, "/"); // what a registry export might look like
  const bindEvidence = { schema: "ENERGY_CLE_BIND_V1", tokenId: cleTokenId.toString(), registry: "I-REC", serial, programme: "REC" };
  const bindClaim = {
    appId: energyAppId,
    // the certificate's programme label is part of what the registry attestor signs
    subject: await energyApp.bindSubjectOf(cleTokenId, serialRegistryId, serial, programmeType),
    schemaId: await energyApp.serialBindSchemaId(),
    povHash: povHashOf(bindEvidence),
    factHash: await energyApp.bindFactOf(serialRegistryId, serial),
  };
  if (!same(bindClaim.schemaId, ENERGY_SCHEMA_IDS.CLE_BIND)) {
    throw new Error(`EnergyApplication.serialBindSchemaId is ${bindClaim.schemaId}, not ENERGY_CLE_BIND_V1`);
  }
  const bindAttestations = await attest(bindClaim, [[certificateRegistry, ENERGY_ROLES.REGISTRY]]);
  {
    line(`   (a) the serial as written "${badSerial}" (lower case, slashes): not canonical`);
    const reason = await mustRevert(
      "bindSerial with a non-canonical serial",
      () => energyApp.connect(deployer).bindSerial.staticCall(cleTokenId, serialRegistryId, badSerial, bindClaim.povHash, bindAttestations),
      known
    );
    line(`     simulated against the live state (not sent): reverts ${reason}`);
    line("     One serial has exactly one spelling on-chain (0-9, A-Z, '-'), so it cannot be issued twice under two spellings.");
    protection("non-canonical registry serial", "revert",
      reason.startsWith("SerialNotCanonical(") && !(await certificate.isCanonicalSerial(badSerial)) && (await certificate.isCanonicalSerial(serial)),
      `got ${reason}`, { revert: reason, serial: badSerial });
  }
  line(`   (b) the canonical serial "${serial}", attested by the certificate registry`);
  const bindReceipt = await send(`bindSerial #${cleTokenId} ← I-REC ${serial}  (attested by REGISTRY)`,
    energyApp.connect(deployer).bindSerial(cleTokenId, serialRegistryId, serial, bindClaim.povHash, bindAttestations));
  let bindRecordId = null;
  let bindRejection = null;
  for (const log of bindReceipt.logs) {
    if (!same(log.address, c.EnergyApplication)) continue;
    const ev = energyApp.interface.parseLog(log);
    if (ev?.name === "CLESerialBound") bindRecordId = ev.args.recordId;
    else if (ev?.name === "SerialBindRejected") bindRejection = `${OUTCOME[Number(ev.args.outcome)]} ${ev.args.reason}`;
  }
  if (!expect("the serial is bound", bindRecordId !== null, `got ${bindRejection}`)) {
    throw new Error(`the serial was not bound: ${bindRejection}`);
  }
  line(`     PASS → PoV record ${short(bindRecordId)}; certificate #${cleTokenId} now carries ${serial}`);
  cle = await certificate.getCertificate(cleTokenId);

  // ── 11 ────────────────────────────────────────────────────────────────────
  step("Buyback and burn: the reserve's USDvf buys EDM, which is destroyed on L2");
  const feesToReserve = afterFees.burnReserve - before.burnReserve;
  const buybackRef = id(`buyback:${runTag}`);
  const purchaseRef = id(`purchase:${runTag}`);
  line(`     reserve holds ${usd(await edsd.balanceOf(c.BurnReserve))} USDvf (+${usd(feesToReserve)} from this order's fees)`);
  if (!transfersOpen) {
    line("     USDvf is closed (D-30): the buyback sends the USDvf to the off-ramp desk, so the desk is admitted first");
    await admitParticipant(offRamp, "the off-ramp desk of the buyback");
  }
  await send(`openBuyback ${usd(feesToReserve)} USDvf → off-ramp ${offRamp}`, reserve.openBuyback(feesToReserve, offRamp, buybackRef));
  const buybackId = await reserve.buybackCount();
  {
    const b = await reserve.getBuyback(buybackId);
    if (b.ref !== buybackRef || b.edsdAmount !== feesToReserve) {
      throw new Error(`buyback #${buybackId} is not this run's (another buyback was opened at the same time)`);
    }
    line(`     buyback #${buybackId} OPEN: ${usd(await reserve.edsdOutstanding())} USDvf outstanding, due ${new Date(Number(b.dueAt) * 1000).toISOString()}`);
  }
  {
    // (a) The period cap: everything OPENED in the last period counts, closed or not.
    const [cap, length, used, maxOne] = [await reserve.periodCap(), await reserve.periodLength(), await reserve.withdrawnInPeriod(), await reserve.maxBuybackAmount()];
    const allowance = cap - used;
    const tooMuch = allowance + 1n;
    line(`   (a) period cap ${usd(cap)} USDvf per ${Number(length) / 86400} days: ${usd(used)} used, ${usd(allowance)} left`);
    if (tooMuch > maxOne) {
      protection("buyback beyond the period cap", "revert", false,
        `not demonstrable on this configuration: the period allowance (${usd(allowance)}) is not below the most one buyback may take out (${usd(maxOne)})`);
    } else {
      const reason = await mustRevert("openBuyback beyond the period cap", () => reserve.openBuyback.staticCall(tooMuch, offRamp, id(`buyback-over-cap:${runTag}`)), known);
      line(`     openBuyback of ${usd(tooMuch)} USDvf (simulated, not sent) reverts: ${reason}`);
      protection("buyback beyond the period cap", "revert", reason === `PeriodCapExceeded(${cap - allowance}, ${tooMuch}, ${cap})`, `got ${reason}`,
        { revert: reason, periodCap: cap.toString(), usedInPeriod: (cap - allowance).toString(), requested: tooMuch.toString() });
    }
    // (b) The price bound: a close must bring at least minEdmPerEdsd EDM for every EDSD taken out.
    const minEdm = await reserve.minEdmFor(feesToReserve);
    line(`   (b) price bound ${ethers.formatUnits(await reserve.minEdmPerEdsd(), 18)} EDM per USDvf: closing ${usd(feesToReserve)} USDvf needs at least ${ethers.formatUnits(minEdm, 18)} EDM`);
    if (EDM_BOUGHT < minEdm) {
      throw new Error(`the demo's purchase (${ethers.formatUnits(EDM_BOUGHT, 18)} EDM) is below the reserve's price bound (${ethers.formatUnits(minEdm, 18)} EDM); buyback #${buybackId} stays OPEN — cancel it with cancelBuyback`);
    }
    const reason = await mustRevert("closeBuyback below the price bound", () => reserve.closeBuyback.staticCall(buybackId, minEdm - 1n, purchaseRef), known);
    line(`     closeBuyback with 1 base unit less (simulated, not sent) reverts: ${reason}`);
    protection("buyback closed below the price bound", "revert", reason === `PriceAboveBound(${minEdm - 1n}, ${minEdm})`, `got ${reason}`,
      { revert: reason, minEdm: minEdm.toString(), offered: (minEdm - 1n).toString() });
  }
  // The purchase happens off-chain. With L2EDM the bought EDM came from L1 through the bridge
  // (step 0); with the fallback mock its "bridge" is the deployer, so the EDM is minted; any other
  // token must already be in the operator's wallet.
  const edmIsMock = Boolean(deployment.burn && deployment.burn.edmIsMock);
  let edmBroughtIn = 0n; // EDM this run put into the operator's wallet itself (minted or deposited)
  if (edmBridged) {
    if (depositArrival) {
      line(`   waiting for the EDM deposit ${short(bridgeInfo.edmDeposit.l1TxHash)} (L1) to arrive on L2...`);
      try {
        await depositArrival;
      } catch (error) {
        throw new Error(`${error.message}; buyback #${buybackId} stays OPEN — close it once the EDM has arrived, or cancel it with cancelBuyback`);
      }
    }
    line(`   ✓ the deposit arrived: ${E.formatUnits(EDM_BOUGHT, 18)} L2EDM minted to the operator by the L2StandardBridge (L2 tx ${bridgeInfo.edmDeposit.l2TxHash})`);
    edmBroughtIn = EDM_BOUGHT;
  } else if (edmIsMock) {
    await send(`mint ${ethers.formatUnits(EDM_BOUGHT, 18)} mock EDM to the operator (stands for the market purchase + bridge)`, edm.mint(deployer.address, EDM_BOUGHT));
    edmBroughtIn = EDM_BOUGHT;
  } else if ((await edm.balanceOf(deployer.address)) < EDM_BOUGHT) {
    throw new Error(
      `the operator holds less than ${ethers.formatUnits(EDM_BOUGHT, 18)} EDM (${c.EDM} is not a mock, so it cannot be minted here); ` +
        `buyback #${buybackId} stays OPEN — cancel it with cancelBuyback or fund the operator and close it`
    );
  }
  await send("approve the reserve for the EDM", edm.approve(c.BurnReserve, EDM_BOUGHT));
  const supplyBeforeClose = await edm.totalSupply();
  const burnedBeforeClose = edmBridged ? await edm.totalBurned() : null;
  const sunkBeforeClose = await reserve.totalEdmSunk();
  const closeReceipt = await send(`closeBuyback #${buybackId}: burn ${ethers.formatUnits(EDM_BOUGHT, 18)} EDM`, reserve.closeBuyback(buybackId, EDM_BOUGHT, purchaseRef));
  const buyback = await reserve.getBuyback(buybackId);
  const expectedPrice = (feesToReserve * 10n ** 30n) / EDM_BOUGHT;
  line(`     buyback #${buybackId} ${BUYBACK_STATE[Number(buyback.state)]}: ${ethers.formatUnits(buyback.edmBurned, 18)} EDM burned for ${usd(buyback.edsdAmount)} USDvf → ${ethers.formatUnits(buyback.priceE18, 18)} USDvf per EDM`);
  if (edmBridged) {
    const supplyAfterClose = await edm.totalSupply();
    const burnedAfterClose = await edm.totalBurned();
    const sunkAfterClose = await reserve.totalEdmSunk();
    const permanentBurns = closeReceipt.logs
      .filter((log) => same(log.address, c.EDM))
      .map((log) => { try { return edm.interface.parseLog(log); } catch (_) { return null; } })
      .filter((ev) => ev && ev.name === "PermanentBurn");
    line(`     L2EDM: totalSupply ${E.formatUnits(supplyBeforeClose, 18)} → ${E.formatUnits(supplyAfterClose, 18)}, totalBurned ${E.formatUnits(burnedBeforeClose, 18)} → ${E.formatUnits(burnedAfterClose, 18)}; reserve sink: ${E.formatUnits(sunkAfterClose, 18)} EDM sunk in total`);
    // The counter goes to Ethereum: L1EDMBurnLedger learns it once the message is relayed.
    const reportGas = B.BURN_REPORT_GAS_LIMIT;
    const report = await send(`L2EDM.reportBurned(${reportGas}) → L1EDMBurnLedger ${bridge.edm.ledger} (totalBurned ${E.formatUnits(burnedAfterClose, 18)} EDM)`, edm.reportBurned(reportGas));
    const reported = report.logs
      .filter((log) => same(log.address, c.EDM))
      .map((log) => { try { return edm.interface.parseLog(log); } catch (_) { return null; } })
      .find((ev) => ev && ev.name === "BurnReported");
    let ledgerAtDemoEnd = null;
    if (options.l1Provider && bridge.edm.ledger) {
      try {
        ledgerAtDemoEnd = (await new ethers.Contract(bridge.edm.ledger, ["function burnedOnL2() view returns (uint256)"], options.l1Provider).burnedOnL2()).toString();
      } catch (_) { /* reported as null */ }
    }
    bridgeInfo.burn = {
      buybackId: buybackId.toString(), closeTxHash: closeReceipt.hash,
      supply: { before: edmU(supplyBeforeClose), after: edmU(supplyAfterClose) }, totalBurned: { before: edmU(burnedBeforeClose), after: edmU(burnedAfterClose) },
      totalEdmSunk: edmU(sunkAfterClose), sunkInThisClose: edmU(sunkAfterClose - sunkBeforeClose),
      permanentBurnEvent: permanentBurns.length === 1 ? { account: permanentBurns[0].args.account, operator: permanentBurns[0].args.operator, amount: edmU(permanentBurns[0].args.amount) } : null,
      report: {
        txHash: report.hash, block: report.blockNumber, minGasLimit: reportGas, ledger: bridge.edm.ledger,
        reported: reported ? edmU(reported.args.totalBurned) : null, lastReportedBurned: edmU(await edm.lastReportedBurned()),
        ledgerBurnedOnL2AtDemoEnd: ledgerAtDemoEnd,
      },
    };
    bridgeInfo.toRelay.push({ what: "L2EDM burn report to L1EDMBurnLedger", l2TxHash: report.hash });
  }

  // ── 12 ────────────────────────────────────────────────────────────────────
  step("Export PoV records to Ethereum (L1); revoke one and send its new status after it");
  const exportInfo = {
    wired: false, mirror: null, recordId: null, recordHash: null, nonce: null, attestorsExported: false, mirroredOnL1: null, note: null,
    records: [], revoked: null,
  };
  const mirrorAddr = await exporter.mirror();
  if (same(mirrorAddr, E.ZeroAddress)) {
    const reason = await mustRevert("exportRecord without a mirror", () => exporter.exportRecord.staticCall(results.DELIVERY.recordId, 2_200_000), known);
    exportInfo.note = `skipped: the exporter has no mirror (exportRecord reverts ${reason})`;
    line(`   · ${exportInfo.note}`);
    line("   · no record is revoked either: the revocation is shown only together with its export");
  } else {
    const l2Messenger = await exporter.MESSENGER();
    const viaMessenger = (r) => r.logs.some((log) => same(log.address, l2Messenger));
    // The attestor floor depends on the list's length: each record's own (minAttestorsGasLimit).
    const [recordGas, statusGas] = [await exporter.MIN_RECORD_GAS_LIMIT(), await exporter.MIN_STATUS_GAS_LIMIT()];
    /// exportRecord + exportAttestors of one milestone's record.
    const exportOne = async (name) => {
      const recordId = results[name].recordId;
      const recordHash = await gate.recordHash(recordId);
      const r1 = await send(`exportRecord ${short(recordId)} (the ${name} record) → mirror ${mirrorAddr}`, exporter.exportRecord(recordId, recordGas));
      const r2 = await send(`exportAttestors of the ${name} record (who signed, with roles)`, exporter.exportAttestors(recordId, await exporter.minAttestorsGasLimit(recordId)));
      const [attestors] = await gate.getRecordAttestors(recordId);
      const info = {
        milestone: name, recordId, recordHash, nonce: (await exporter.exportCount(recordId)).toString(), attestors: attestors.length,
        txHash: r1.hash, attestorsTxHash: r2.hash, sentThroughMessenger: viaMessenger(r1) && viaMessenger(r2),
        lastExportedStatus: RECORD_STATUS[Number(await exporter.lastExportedStatus(recordId))],
      };
      line(`     recordHash ${recordHash}, export nonce ${info.nonce}, ${info.attestors} attestor(s), through the L2 messenger ${l2Messenger}`);
      exportInfo.records.push(info);
      return info;
    };
    const delivery = await exportOne("DELIVERY");
    const arrival = await exportOne("ARRIVAL_QA");
    Object.assign(exportInfo, {
      wired: true, mirror: mirrorAddr, recordId: delivery.recordId, recordHash: delivery.recordHash, nonce: delivery.nonce,
      attestorsExported: true, l2Messenger, txHash: delivery.txHash, attestorsTxHash: delivery.attestorsTxHash,
      sentThroughMessenger: delivery.sentThroughMessenger && arrival.sentThroughMessenger,
      lastExportedStatus: delivery.lastExportedStatus,
    });
    expect("each record export is counted once with status VALID",
      exportInfo.records.every((r) => r.nonce === "1" && r.lastExportedStatus === "VALID"));
    expect("all four exports went out through the L2 messenger", exportInfo.sentThroughMessenger);

    // Revocation. The proof is withdrawn; what it released is not clawed back on-chain, and
    // the fact stays spent: nobody can claim this bill of lading for ARRIVAL_QA again.
    line("");
    line("   The ARRIVAL_QA record is revoked by the application owner (demo: \"QA certificate withdrawn by the lab\")");
    const revokedId = arrival.recordId;
    const supplierBeforeRevoke = await balances(supplier.address);
    const r3 = await send(`PoVGate.revoke ${short(revokedId)}`, gate.revoke(revokedId, "demo: QA certificate withdrawn by the lab"));
    const staleAfterRevoke = await exporter.isStatusStale(revokedId);
    line(`     gate: isValid = ${await gate.isValid(revokedId)};  exporter.isStatusStale = ${staleAfterRevoke} (L1 still believes VALID)`);
    const r4 = await send("exportStatus (callable by anyone) → the mirror learns REVOKED", exporter.exportStatus(revokedId, statusGas));
    const supplierAfterRevoke = await balances(supplier.address);
    exportInfo.revoked = {
      milestone: "ARRIVAL_QA", recordId: revokedId, reason: "demo: QA certificate withdrawn by the lab",
      revokeTxHash: r3.hash, statusTxHash: r4.hash, nonce: (await exporter.exportCount(revokedId)).toString(),
      staleBeforeStatusExport: staleAfterRevoke, staleAfterStatusExport: await exporter.isStatusStale(revokedId),
      lastExportedStatus: RECORD_STATUS[Number(await exporter.lastExportedStatus(revokedId))],
      gateStatus: RECORD_STATUS[Number((await gate.getRecord(revokedId)).status)],
      keyStillClaimed: (await ledger.claimedBy(results.ARRIVAL_QA.uniquenessKey)) === revokedId,
      milestoneStatus: MILESTONE_STATUS[Number((await settlement.getMilestone(orderId, PURPOSES.ARRIVAL_QA)).status)],
      moneyUnchanged: supplierAfterRevoke.total === supplierBeforeRevoke.total && supplierAfterRevoke.locked === supplierBeforeRevoke.locked,
      sentThroughMessenger: viaMessenger(r4),
    };
    line(`     status export nonce ${exportInfo.revoked.nonce}; the uniqueness key is still claimed by the revoked record: ${exportInfo.revoked.keyStillClaimed}`);
    if (options.l1Provider) {
      try {
        const mirror = (await ethers.getContractAt("PoVMirror", mirrorAddr)).connect(options.l1Provider);
        exportInfo.mirroredOnL1 = await mirror.isKnown(delivery.recordId);
      } catch (error) {
        exportInfo.mirroredOnL1 = null;
        line(`     ! could not read the mirror on L1: ${String(error?.shortMessage || error?.message || error).split("\n")[0]}`);
      }
    }
    exportInfo.note = exportInfo.mirroredOnL1
      ? "the record is already known to the mirror on L1"
      : "sent from L2; the five messages reach the mirror only after each withdrawal is proven and finalised on L1 and relayed (script/relay; not done by this demo)";
    line(`     ${exportInfo.note}`);
  }

  // ── 13 ────────────────────────────────────────────────────────────────────
  step("Summary");
  const after = {
    supplier: await balances(supplier.address),
    recipient: await edsd.balanceOf(recipient),
    treasury: await edsd.balanceOf(treasury),
    burnReserve: await edsd.balanceOf(burnReserve),
    offRamp: await edsd.balanceOf(offRamp),
    totalSupply: await edsd.totalSupply(),
    totalLocked: await edsd.totalLocked(),
    edsdReceived: await reserve.totalEdsdReceived(),
    edsdCovered: await reserve.totalEdsdCovered(),
    edsdOutstanding: await reserve.edsdOutstanding(),
    edmBurned: await reserve.totalEdmBurned(),
    edmSunk: await reserve.totalEdmSunk(),
    edmDestroyed: await reserve.totalEdmDestroyedInSupply(),
    edmSupply: await edm.totalSupply(),
    edmOperator: await edm.balanceOf(deployer.address),
    edmSink: await reserve.burnedBalance(),
    edmTotalBurned: edmBridged ? await edm.totalBurned() : null,
    edsdEscrow: edsdBridged ? await l2Bridge.deposits(c.EDSD, bridge.L1EDSD) : null,
    ettProducer: await energyLedger.balanceOf(producer.address),
    ettMintedProducer: await energyLedger.mintedOf(producer.address),
    ettConsumedProducer: await energyLedger.consumedOf(producer.address),
    ettTotalMinted: await energyLedger.totalMinted(),
    ettTotalConsumed: await energyLedger.totalConsumed(),
    certificatesProducer: await certificate.balanceOf(producer.address),
    cleCount: await certificate.countOf(1),
    certificateCount: await certificate.certificateCount(),
  };
  let sumGross = 0n, sumFee = 0n, sumNet = 0n, sumTreasury = 0n, sumBurn = 0n;
  const col = (s, w) => String(s).padStart(w);
  line(`   ${"milestone".padEnd(11)} ${col("gross", 13)} ${col("fee", 9)} ${col("net", 13)}   PoV record`);
  line(`   ${"─".repeat(11)} ${"─".repeat(13)} ${"─".repeat(9)} ${"─".repeat(13)}   ${"─".repeat(66)}`);
  for (const m of MILESTONES) {
    const r = results[m.name];
    sumGross += r.gross; sumFee += r.fee; sumNet += r.net; sumTreasury += r.treasury; sumBurn += r.burnReserve;
    line(`   ${m.name.padEnd(11)} ${col(usd(r.gross), 13)} ${col(usd(r.fee), 9)} ${col(usd(r.net), 13)}   ${r.recordId}`);
  }
  line(`   ${"─".repeat(11)} ${"─".repeat(13)} ${"─".repeat(9)} ${"─".repeat(13)}`);
  line(`   ${"TOTAL".padEnd(11)} ${col(usd(sumGross), 13)} ${col(usd(sumFee), 9)} ${col(usd(sumNet), 13)}   USDvf`);
  line("");
  // The redemption fee, if any, went to its recipient (the treasury when deployed with a rate).
  const redemptionFeeToTreasury = redemptionFee > 0n && same(feeRecipient, treasury) ? redemptionFee : 0n;
  const treasuryDelta = after.treasury - before.treasury - redemptionFeeToTreasury;
  const burnDelta = afterFees.burnReserve - before.burnReserve; // fees received, before the buyback took them out
  const supplyDelta = after.totalSupply - before.totalSupply;
  const edmBurnedDelta = after.edmBurned - before.edmBurned;
  line(`   supplier        ${col(usd(after.supplier.total), 13)} USDvf  (received net ${usd(sumNet)}, transferred ${usd(TRANSFER_AMOUNT)}, redeemed ${usd(redeemAmount)})`);
  line(`   recipient       ${col(usd(after.recipient), 13)} USDvf${edsdBridged ? `  (${usd(BRIDGE_OUT_AMOUNT)} bridged to L1EDSD, escrowed by the L2StandardBridge: ${usd(after.edsdEscrow)} USDvf in all)` : ""}`);
  line(`   treasury        ${col(usd(after.treasury), 13)} USDvf  (+${usd(treasuryDelta)} fees of the order in this run${redemptionFeeToTreasury > 0n ? `, +${usd(redemptionFeeToTreasury)} redemption fee` : ""})`);
  line(`   burn reserve    ${col(usd(after.burnReserve), 13)} USDvf  (+${usd(burnDelta)} fees in this run, −${usd(feesToReserve)} taken out by buyback #${buybackId})`);
  line(`   off-ramp        ${col(usd(after.offRamp), 13)} USDvf  (the buyback's USDvf, to be redeemed off-chain)`);
  line(`   total supply    ${col(usd(after.totalSupply), 13)} USDvf  (${supplyDelta >= 0n ? "+" : "-"}${usd(supplyDelta >= 0n ? supplyDelta : -supplyDelta)} in this run: minted ${usd(ORDER_TOTAL)}, burned ${usd(redeemAmount - redemptionFee)})`);
  line(`   total locked    ${col(usd(after.totalLocked), 13)} USDvf  (${usd(before.totalLocked)} before this run)`);
  line(`   EDM burned      ${col(ethers.formatUnits(after.edmBurned, 18), 13)} EDM   (+${ethers.formatUnits(edmBurnedDelta, 18)} in this run; ${ethers.formatUnits(after.edmSink, 18)} in the sink)`);
  line(`   producer        ${col(after.ettProducer, 13)} ETT   (minted ${after.ettMintedProducer}, consumed ${after.ettConsumedProducer}) and ${after.certificatesProducer} CLE certificate (#${cleTokenId})`);
  line("");
  line("   Transactions:");
  for (const t of txLog) line(`     [${t.step}] ${t.hash}  ${t.label}`);

  // Final assertions.
  line("");
  const assertions = [];
  const assertThat = (label, ok, detail = "") => {
    assertions.push({ label, ok: Boolean(ok) });
    line(`   ${ok ? "✓" : "✗"} ${label}${ok || !detail ? "" : `  — ${detail}`}`);
    if (!ok) failures.push(label);
  };
  // trade
  assertThat("sum of nets + fees = order total", sumNet + sumFee === ORDER_TOTAL && sumGross === ORDER_TOTAL, `${sumNet} + ${sumFee} vs ${ORDER_TOTAL}`);
  assertThat(`fees are ${(Number(fixedTerms.rateBps) / 100).toFixed(2)}% of the order: ${usd((ORDER_TOTAL * BigInt(fixedTerms.rateBps)) / 10_000n)} USDvf`,
    sumFee === (ORDER_TOTAL * BigInt(fixedTerms.rateBps)) / 10_000n, `${sumFee}`);
  assertThat("treasury + burn reserve received = total fees, half each", treasuryDelta + burnDelta === sumFee && sumTreasury + sumBurn === sumFee && treasuryDelta === burnDelta, `${treasuryDelta} + ${burnDelta} vs ${sumFee}`);
  assertThat("order fees charged on-chain = total fees", order.feesCharged === sumFee);
  // On a chain with no other open order "total locked" is 0. If an earlier, interrupted run left
  // locked EDSD behind, that is not this run's doing: this run must return to where it started.
  assertThat("total locked = 0 for this order (supplier locked 0, total locked back to its starting value)",
    after.supplier.locked === 0n && after.totalLocked === before.totalLocked, `supplier ${after.supplier.locked}, total ${after.totalLocked} vs ${before.totalLocked} before`);
  if (before.totalLocked === 0n) assertThat("total locked = 0 chain-wide", after.totalLocked === 0n);
  else line(`   ! total locked was already ${usd(before.totalLocked)} USDvf before this run (other open orders); chain-wide zero not asserted`);
  assertThat("order is COMPLETED and every milestone SETTLED with a VALID PoV record (read when the order completed)", allSettledAndValid);
  assertThat(`every milestone paid the fee fixed at funding (${(Number(fixedTerms.rateBps) / 100).toFixed(2)}%), also the one settled while the router said otherwise`,
    MILESTONES.every((m) => results[m.name].fee === (results[m.name].gross * BigInt(fixedTerms.rateBps)) / 10_000n));
  assertThat("four distinct uniqueness keys from ONE bill of lading (fact + purpose)", new Set(MILESTONES.map((m) => results[m.name].uniquenessKey)).size === 4);
  const bridgedOut = edsdBridged ? BRIDGE_OUT_AMOUNT : 0n;
  assertThat(`supplier ends with 0 USDvf; the recipient gained the transfer${edsdBridged ? ` less the ${usd(BRIDGE_OUT_AMOUNT)} USDvf it bridged to L1` : ""}`,
    after.supplier.total === 0n && after.recipient - before.recipient === TRANSFER_AMOUNT - bridgedOut,
    `supplier ${after.supplier.total}, recipient +${after.recipient - before.recipient}`);
  assertThat("total supply changed by minted − burned (redeemed − redemption fee)", supplyDelta === ORDER_TOTAL - (redeemAmount - redemptionFee),
    `${supplyDelta} vs ${ORDER_TOTAL - (redeemAmount - redemptionFee)}`);
  assertThat("exactly 4 receipts were added", (await settlement.receiptCount()) - before.receiptCount === 4n);
  assertThat("exactly 6 PoV records were added (4 milestones + 1 meter window + 1 serial binding)", (await gate.recordCount()) - before.recordCount === 6n);
  assertThat("five rejected claims were recorded on-chain and moved nothing", rejected.length === 5 && rejected.every((r) => r.outcome !== "PASS"));
  const expectedProtections = protectionsFor({ transfersOpen, hasBridge: Boolean(bridge), edsdBridged });
  assertThat(`all ${expectedProtections.length} protections were shown live: ${expectedProtections.join("; ")}`,
    protections.length === expectedProtections.length &&
      expectedProtections.every((name) => protections.filter((p) => p.name === name).length === 1 && protections.find((p) => p.name === name).ok),
    protections.filter((p) => !p.ok).map((p) => `${p.name} — ${p.detail}`).join("; ") || "one was not reached");
  // energy
  assertThat(`producer holds ${ettLeft} ETT: ${ettMinted} minted for ${WINDOW_KWH} kWh, ${100n * CLE_COUNT} consumed`,
    after.ettProducer === ettLeft && after.ettMintedProducer === ettMinted && after.ettConsumedProducer === 100n * CLE_COUNT,
    `balance ${after.ettProducer}, minted ${after.ettMintedProducer}, consumed ${after.ettConsumedProducer}`);
  assertThat("ledger totals moved by exactly this run's mint and consumption",
    after.ettTotalMinted - before.ettTotalMinted === ettMinted && after.ettTotalConsumed - before.ettTotalConsumed === 100n * CLE_COUNT);
  assertThat("the meter window's ledger entry carries a VALID PoV record of the energy application", await (async () => {
    const entry = await energyLedger.getEntry(windowResult.entryId);
    const rec = await gate.getRecord(windowResult.recordId);
    return entry.recordId === windowResult.recordId && entry.kWh === WINDOW_KWH && same(entry.producer, producer.address) &&
      (await gate.isValid(windowResult.recordId)) && rec.appId === energyAppId && same(rec.consumer, c.EnergyApplication);
  })());
  assertThat(`the certificate carries the canonical serial ${serial} of the I-REC registry, bound by a VALID PoV record`, await (async () => {
    const rec = await gate.getRecord(bindRecordId);
    return cle.serial === serial && same(cle.registryId, serialRegistryId) && same(cle.bindRecordId, bindRecordId) &&
      same(cle.programmeType, programmeType) && (await certificate.tokenOfSerial(serialRegistryId, serial)) === cleTokenId &&
      (await gate.isValid(bindRecordId)) && rec.appId === energyAppId && same(rec.consumer, c.EnergyApplication) &&
      same(rec.subject, bindClaim.subject);
  })());
  assertThat("the device is in service from the start of the minted window",
    Number((await energyApp.getDevice(deviceId)).validFrom) === deviceValidFrom && !(await energyApp.getDevice(deviceId)).retired);
  assertThat("producer owns exactly one CLE certificate of 100 ETT, not retired",
    after.certificatesProducer === 1n && same(await certificate.ownerOf(cleTokenId), producer.address) &&
      Number(cle.family) === 1 && cle.quantity === 100n && !cle.retired && cle.sourceConsumptionId === cleConsumptionId &&
      after.cleCount - before.cleCount === CLE_COUNT && after.certificateCount - before.certificateCount === CLE_COUNT);
  // burn
  assertThat(`buyback #${buybackId} is CLOSED: ${usd(feesToReserve)} USDvf covered by ${ethers.formatUnits(EDM_BOUGHT, 18)} EDM burned`,
    BUYBACK_STATE[Number(buyback.state)] === "CLOSED" && buyback.edsdAmount === feesToReserve && buyback.edmBought === EDM_BOUGHT &&
      buyback.edmBurned === EDM_BOUGHT && buyback.priceE18 === expectedPrice && same(buyback.to, offRamp));
  assertThat("reserve accounting: received +fees, covered +fees, nothing outstanding from this run",
    after.edsdReceived - before.edsdReceived === feesToReserve && after.edsdCovered - before.edsdCovered === feesToReserve &&
      after.edsdOutstanding === before.edsdOutstanding,
    `received +${after.edsdReceived - before.edsdReceived}, covered +${after.edsdCovered - before.edsdCovered}`);
  assertThat("reserve USDvf balance is back to its starting value; the off-ramp holds the buyback's USDvf",
    after.burnReserve === before.burnReserve && after.offRamp === feesToReserve, `reserve ${after.burnReserve} vs ${before.burnReserve}, off-ramp ${after.offRamp}`);
  // The operator ends where it started when this run brought the EDM in itself (deposited from L1,
  // or minted for the mock) and EDM_BOUGHT lower with a token already in its wallet.
  assertThat(`EDM burned through the reserve: +${ethers.formatUnits(EDM_BOUGHT, 18)} EDM, all of it out of the operator's wallet`,
    edmBurnedDelta === EDM_BOUGHT && after.edmOperator === before.edmOperator + edmBroughtIn - EDM_BOUGHT &&
      (after.edmSunk - before.edmSunk) + (after.edmDestroyed - before.edmDestroyed) === EDM_BOUGHT &&
      // destroyed in supply: what was brought in is gone again; sunk: the minted EDM stays in the supply, in the sink
      after.edmSupply - before.edmSupply === edmBroughtIn - (after.edmDestroyed - before.edmDestroyed),
    `burned +${edmBurnedDelta}, sunk +${after.edmSunk - before.edmSunk}, destroyed in supply +${after.edmDestroyed - before.edmDestroyed}`);
  if (edmBridged) {
    const bb = bridgeInfo.burn;
    assertThat(`the EDM came from L1 through the bridge: ${ethers.formatUnits(EDM_BOUGHT, 18)} EDM deposited, escrowed on L1, minted on L2 to the operator`,
      bridgeInfo.edmDeposit.arrived && BigInt(bridgeInfo.edmDeposit.l1Escrow.after) - BigInt(bridgeInfo.edmDeposit.l1Escrow.before) === EDM_BOUGHT &&
        typeof bridgeInfo.edmDeposit.l2TxHash === "string");
    assertThat(`burned in supply, not sunk: L2EDM totalSupply fell by ${ethers.formatUnits(EDM_BOUGHT, 18)} and totalBurned rose by as much in the close; totalEdmSunk == 0`,
      BigInt(bb.supply.before.raw) - BigInt(bb.supply.after.raw) === EDM_BOUGHT &&
        BigInt(bb.totalBurned.after.raw) - BigInt(bb.totalBurned.before.raw) === EDM_BOUGHT &&
        after.edmSunk === 0n && bb.sunkInThisClose.raw === "0" && after.edmSink === 0n &&
        bb.permanentBurnEvent !== null && same(bb.permanentBurnEvent.account, c.BurnReserve) && bb.permanentBurnEvent.amount.raw === EDM_BOUGHT.toString() &&
        after.edmTotalBurned - before.edmTotalBurned === EDM_BOUGHT,
      JSON.stringify({ supply: bb.supply, totalBurned: bb.totalBurned, sunk: bb.totalEdmSunk.raw }));
    assertThat("L2EDM.reportBurned sent the new totalBurned towards L1EDMBurnLedger (pending for the relayer)",
      bb.report.reported !== null && bb.report.reported.raw === after.edmTotalBurned.toString() && bb.report.lastReportedBurned.raw === after.edmTotalBurned.toString());
  }
  if (!transfersOpen) {
    assertThat("closed loop: the supplier, the recipient and the off-ramp desk are participants; the transfer reached the recipient only after it was admitted",
      (await edsd.isParticipant(supplier.address)) && (await edsd.isParticipant(recipient)) && (await edsd.isParticipant(offRamp)) &&
        !(await edsd.transfersOpen()) && protections.some((p) => p.name === "USDvf to an outsider (closed loop)" && p.ok));
  }
  if (bridge && !transfersOpen) {
    assertThat("USDvf cannot leave EDMA L2 while closed: the L2StandardBridge's pull is refused, nothing escrowed, nothing to relay for USDvf",
      bridgeInfo.closedRefused !== null && bridgeInfo.closedRefused.balancesUnchanged && bridgeInfo.edsdOut === null &&
        !bridgeInfo.toRelay.some((x) => /USDvf/.test(x.what)) && protections.some((p) => p.name === "USDvf bridged to L1 while closed" && p.ok));
  }
  if (edsdBridged) {
    assertThat(`${usd(BRIDGE_OUT_AMOUNT)} USDvf bridged to L1EDSD: escrowed by the L2StandardBridge, withdrawal pending for the relayer`,
      bridgeInfo.edsdOut !== null && after.edsdEscrow - before.edsdEscrow === BRIDGE_OUT_AMOUNT && bridgeInfo.edsdOut.initiatedEvent);
    assertThat("a LOCKED balance cannot be bridged: the real L2StandardBridge's pull of the supplier's USDvf is refused by the lock",
      bridgeInfo.lockedRefused !== null && protections.some((p) => p.name === "locked USDvf bridged to L1" && p.ok));
  }
  // export
  if (exportInfo.wired) {
    assertThat("the DELIVERY record and its attestors were exported towards L1", exportInfo.nonce === "1" && exportInfo.attestorsExported && exportInfo.sentThroughMessenger);
    const rv = exportInfo.revoked;
    assertThat("the ARRIVAL_QA record was exported, then revoked on L2, and its REVOKED status exported (nonce 2)",
      exportInfo.records.length === 2 && rv.gateStatus === "REVOKED" && !(await gate.isValid(rv.recordId)) && rv.staleBeforeStatusExport === true &&
        rv.staleAfterStatusExport === false && rv.nonce === "2" && rv.lastExportedStatus === "REVOKED" && rv.sentThroughMessenger);
    assertThat("the revocation spent nothing back: the fact stays claimed, the milestone stays SETTLED, the supplier's balance is untouched",
      rv.keyStillClaimed && rv.milestoneStatus === "SETTLED" && rv.moneyUnchanged);
    assertThat("the other three milestone records are still VALID", await (async () => {
      for (const m of MILESTONES) {
        if (m.name !== "ARRIVAL_QA" && !(await gate.isValid(results[m.name].recordId))) return false;
      }
      return true;
    })());
  } else {
    line("   · export not asserted: the exporter has no mirror on this deployment");
  }

  const summary = {
    ok: failures.length === 0,
    network: hre.network.name,
    chainId,
    ranAt: new Date(Number((await ethers.provider.getBlock("latest")).timestamp) * 1000).toISOString(),
    startBlock: head.number,
    endBlock: await ethers.provider.getBlockNumber(),
    contracts: c,
    order: {
      orderId, corridorId, status: ORDER_STATUS[Number(order.status)], total: u(ORDER_TOTAL),
      supplier: supplier.address, paymentRef, billOfLading, factHash,
    },
    attestors: tradeAttestors.map((a) => ({ role: a.role, address: a.wallet.address, organisation: a.org, orgId: id(a.org) })),
    milestones: MILESTONES.map((m) => {
      const r = results[m.name];
      return {
        milestone: m.name, milestoneId: PURPOSES[m.name], schemaId: SCHEMA_IDS[m.name], weightBps: m.weightBps,
        gross: u(r.gross), fee: u(r.fee), treasury: u(r.treasury), burnReserve: u(r.burnReserve), net: u(r.net),
        povHash: r.povHash, uniquenessKey: r.uniquenessKey, recordId: r.recordId, receiptId: r.receiptId, txHash: r.txHash,
      };
    }),
    totals: { gross: u(sumGross), fee: u(sumFee), net: u(sumNet) },
    redemption: {
      redemptionId: redemptionId.toString(), amount: u(redeemAmount), fee: u(redemptionFee), burned: u(redeemAmount - redemptionFee),
      payoutRef, transferredTo: recipient, transferred: u(TRANSFER_AMOUNT),
    },
    rejected,
    protections,
    feeTerms: { fixedAtFunding: { rateBps: Number(fixedTerms.rateBps), cumulativeCapBps: Number(fixedTerms.cumulativeCapBps) } },
    energy: {
      appId: energyAppId,
      attestors: energyAttestors.map((a) => ({ role: a.role, address: a.wallet.address, organisation: a.org, orgId: id(a.org) })),
      device: { deviceId, producer: producer.address, metadataHash: deviceMetadataHash, maxPowerWatts: DEVICE_MAX_POWER_WATTS, validFrom: deviceValidFrom },
      window: {
        windowStart, windowEnd, kWh: WINDOW_KWH.toString(), povHash: meterClaim.povHash, subject: meterClaim.subject, factHash: meterClaim.factHash,
        schemaId: meterSchemaId, entryId: windowResult.entryId.toString(), recordId: windowResult.recordId, txHash: windowResult.txHash,
      },
      ett: { minted: ettMinted.toString(), consumed: (100n * CLE_COUNT).toString(), balance: after.ettProducer.toString() },
      cle: { tokenId: cleTokenId.toString(), count: CLE_COUNT.toString(), quantity: cle.quantity.toString(), programmeType, consumptionId: cleConsumptionId.toString(), owner: producer.address, txHash: cleReceipt.hash },
      serial: { registry: "I-REC", registryId: serialRegistryId, serial, rejectedSpelling: badSerial, recordId: bindRecordId, povHash: bindClaim.povHash, subject: bindClaim.subject, factHash: bindClaim.factHash, txHash: bindReceipt.hash },
    },
    buyback: {
      id: buybackId.toString(), state: BUYBACK_STATE[Number(buyback.state)], edsd: u(buyback.edsdAmount), to: offRamp, ref: buybackRef, purchaseRef,
      edmBought: edmU(buyback.edmBought), edmBurned: edmU(buyback.edmBurned), priceE18: buyback.priceE18.toString(),
      priceEdsdPerEdm: ethers.formatUnits(buyback.priceE18, 18), edmIsMock, edmKind: (deployment.burn && deployment.burn.edmKind) || null,
      edmBroughtIn: edmU(edmBroughtIn), edmFromL1: edmBridged,
      totalEdmBurned: edmU(after.edmBurned), totalEdmSunk: edmU(after.edmSunk), totalEdmDestroyedInSupply: edmU(after.edmDestroyed),
      totalEdsdReceived: u(after.edsdReceived), totalEdsdCovered: u(after.edsdCovered), edsdOutstanding: u(after.edsdOutstanding),
      periodCap: u(await reserve.periodCap()), periodLength: Number(await reserve.periodLength()), withdrawnInPeriod: u(await reserve.withdrawnInPeriod()),
      minEdmPerEdsd: edmU(await reserve.minEdmPerEdsd()),
    },
    export: exportInfo,
    // null without a bridge section in the deployment
    bridge: bridgeInfo,
    // the USDvf closed loop (D-30): transfersOpen as read from chain, and who this run admitted
    closedLoop,
    balances: {
      supplier: u(after.supplier.total), supplierLocked: u(after.supplier.locked), recipient: u(after.recipient),
      treasury: u(after.treasury), treasuryDelta: u(treasuryDelta), burnReserve: u(after.burnReserve), burnReserveDelta: u(burnDelta),
      burnReserveBeforeBuyback: u(afterFees.burnReserve), offRamp: u(after.offRamp),
      totalSupply: u(after.totalSupply), totalLocked: u(after.totalLocked),
      edmBurned: edmU(after.edmBurned), edmBurnedDelta: edmU(edmBurnedDelta), edmSink: edmU(after.edmSink),
      producerEtt: after.ettProducer.toString(), producerCle: after.certificatesProducer.toString(),
    },
    addresses: { treasury, burnReserve, recipient, recipientDevIndex: RECIPIENT_INDEX, operator: deployer.address, producer: producer.address, offRamp },
    assertions,
    failures,
    transactions: txLog,
  };
  line("");
  line(summary.ok
    ? `Demo complete: ${txLog.length} transactions, all ${assertions.length} checks passed.`
    : `Demo finished with ${failures.length} failed check(s).`);
  return summary;
}

module.exports = {
  runDemo, describeRevert, ORDER_TOTAL, TRANSFER_AMOUNT, WINDOW_KWH, EDM_BOUGHT, MILESTONES, PROTECTIONS, BRIDGE_PROTECTIONS,
  CLOSED_PROTECTIONS, CLOSED_BRIDGE_PROTECTIONS, protectionsFor,
  RECIPIENT_INDEX, BRIDGE_OUT_AMOUNT,
};
