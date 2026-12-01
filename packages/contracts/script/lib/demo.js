// The end-to-end demo scenario as a function: script/demo.js is the command-line wrapper,
// test/deploy/ runs the same code in-process. Not a runnable script.
//
//   runDemo(hre, deployment, options) → summary   (summary.ok is false when a check failed)
//
// The scenario, on an existing deployment (script/Deploy.s.js):
//   trade    a $100,000 order with four milestones, funded as locked EDSD and released milestone
//            by milestone through the PoV gate; every fee split between the treasury and the
//            BurnReserve contract; two rejected claims (unfunded, wrong role) recorded on-chain
//   energy   a device registered, one meter window rejected and one verified through PoV, ETT
//            minted to the producer, 100 ETT converted into one CLE certificate
//   burn     the EDSD the reserve received is taken out in a buyback and covered by burning EDM
//   export   when the exporter has a mirror: one PoV record (and its attestors) sent to L1
const { ethers: E } = require("ethers");
const {
  id, ROLES, PURPOSES, SCHEMA_IDS, SCHEMA_ROLES, ENERGY_ROLES, ENERGY_SCHEMA_IDS,
  TRADE_DEMO_ATTESTORS, ENERGY_DEMO_ATTESTORS, devWallet, gateDomain, signAttestation,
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
const GAS_FUNDS = E.parseEther("0.01");
const ATTESTATION_TTL = 3600;

// Energy: a 500 kW plant, one four-hour window, 1,250 kWh → 125 ETT → 1 CLE + 25 ETT left.
const DEVICE_MAX_POWER_WATTS = 500_000;
const WINDOW_SECONDS = 4 * 3600;
const WINDOW_KWH = 1250n;
const CLE_COUNT = 1n;
// Buyback: the EDM bought with the EDSD the reserve received in this run (a made-up price).
const EDM_BOUGHT = E.parseUnits("1000", 18);

const usd = (v) => {
  const [whole, frac] = E.formatUnits(v, 6).split(".");
  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${(frac + "00").slice(0, 2)}`;
};
const short = (h) => `${h.slice(0, 10)}…${h.slice(-6)}`;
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
///          l1Provider (optional: used to report, not assert, whether the export reached L1).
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
  const send = async (label, txPromise) => {
    const tx = await txPromise;
    const receipt = await tx.wait();
    if (!receipt || receipt.status !== 1) throw new Error(`${label}: transaction ${tx.hash} failed`);
    txLog.push({ step: stepNo, label, hash: tx.hash, block: receipt.blockNumber, gasUsed: receipt.gasUsed.toString() });
    line(`   ✓ ${label}`);
    line(`     tx ${tx.hash}  (block ${receipt.blockNumber}, gas ${receipt.gasUsed})`);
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
  const settlement = await ethers.getContractAt("TradeSettlement", c.TradeSettlement);
  const reserve = await ethers.getContractAt("BurnReserve", c.BurnReserve);
  const edm = await ethers.getContractAt("MockBridgedEDM", c.EDM); // ERC-20 surface + mint for the mock
  const energyLedger = await ethers.getContractAt("EnergyLedger", c.EnergyLedger);
  const certificate = await ethers.getContractAt("EnergyCertificate", c.EnergyCertificate);
  const energyApp = await ethers.getContractAt("EnergyApplication", c.EnergyApplication);
  const exporter = await ethers.getContractAt("PoVExporter", c.PoVExporter);
  const known = [settlement, edsd, gate, registry, ledger, reserve, energyApp, energyLedger, certificate, exporter];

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
    throw new Error(`${deployer.address} is not a redeemer of EDSD`);
  }

  // Attestor keys: public development keys (see lib/common.js). They only sign.
  const tradeAttestors = TRADE_DEMO_ATTESTORS.map((a) => ({ ...a, wallet: devWallet(a.signerIndex), roleId: ROLES[a.role], app: appId, appName: "trade" }));
  const energyAttestors = ENERGY_DEMO_ATTESTORS.map((a) => ({ ...a, wallet: devWallet(a.signerIndex), roleId: ENERGY_ROLES[a.role], app: energyAppId, appName: "energy" }));
  const byRole = (list, role) => list.find((a) => a.role === role).wallet;
  const titleAgent = byRole(tradeAttestors, "TITLE");
  const customsBroker = byRole(tradeAttestors, "CUSTOMS");
  const forwarder = byRole(tradeAttestors, "FORWARDER");
  const qaLab = byRole(tradeAttestors, "QA_LAB");
  const meterOperator = byRole(energyAttestors, "METER_OPERATOR");
  const carbonVerifier = byRole(energyAttestors, "VERIFIER");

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
  const recipient = ethers.Wallet.createRandom().address;
  const offRamp = ethers.Wallet.createRandom().address;
  const deviceId = id(`EDMA-DEMO-DEVICE:${chainId}:${runTag}`);

  line("EDMA L2 — end-to-end demo: trade settlement, energy, buyback-and-burn, export");
  line("═".repeat(78));
  line(`  network          ${hre.network.name} (chain ${chainId}), block ${head.number}`);
  line(`  addresses from   ${addressFile}`);
  line(`  TradeSettlement  ${c.TradeSettlement}`);
  line(`  PoVGate          ${c.PoVGate}`);
  line(`  EDSD             ${c.EDSD}`);
  line(`  BurnReserve      ${c.BurnReserve}  (EDM ${c.EDM})`);
  line(`  EnergyApp        ${c.EnergyApplication}`);
  line(`  operator         ${deployer.address}  (signer #0, also application owner and redeemer)`);
  line(`  supplier         ${supplier.address}  (fresh random wallet, used for nothing else)`);
  line(`  producer         ${producer.address}  (fresh random wallet, owner of the demo device)`);
  line(`  recipient        ${recipient}  (fresh random address, receives a transfer in step 8)`);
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
    line(`     ${label}: total ${usd(b.total)}  locked ${usd(b.locked)}  free ${usd(b.free)}  EDSD`);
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
  /// Sign `claim` with each [signer, roleId]; issuedAt = latest block timestamp, expiresAt = +1h.
  const attest = async (claim, signerRoles) => {
    const now = (await ethers.provider.getBlock("latest")).timestamp;
    const out = [];
    for (const [signer, roleId] of signerRoles) {
      out.push(await signAttestation(signer, domain, claim, roleId, now, now + ATTESTATION_TTL));
    }
    return out;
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

  // ── 1 ─────────────────────────────────────────────────────────────────────
  step("Attestors: four for trade, three for energy, one organisation each");
  for (const a of [...tradeAttestors, ...energyAttestors]) {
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
  }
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
    line(`     ${m.name.padEnd(11)} ${String(m.weightBps / 100).padStart(3)}%  ${usd(ms.amount).padStart(11)} EDSD   signed by ${SCHEMA_ROLES[m.name].join(" + ")}`);
  }

  // ── 3 ─────────────────────────────────────────────────────────────────────
  step("Try to settle ON_BOARD before the order is funded (must be rejected)");
  {
    const claim = claimOf("ON_BOARD");
    const r = await settleTx("settle ON_BOARD with genuine evidence, order not funded", "ON_BOARD", claim, await attest(claim, signersOf.ON_BOARD));
    line(`     verdict: ${r.outcome} ${r.reason}  — recorded on-chain (SettlementRejected), nothing moved`);
    expect("unfunded settlement is rejected with FAIL_PENDING_FUNDS", !r.settled && r.outcome === "FAIL_PENDING_FUNDS", `got ${r.outcome} ${r.reason}`);
    expect("no EDSD exists for the order yet", (await edsd.balanceOf(supplier.address)) === 0n);
    expect("no receipt was written", (await settlement.receiptCount()) === before.receiptCount);
    rejected.push({ what: "trade: ON_BOARD before funding", outcome: r.outcome, reason: r.reason, txHash: r.txHash });
  }

  // ── 4 ─────────────────────────────────────────────────────────────────────
  step("Fund the order: $100,000 minted as LOCKED EDSD in the supplier's wallet");
  const paymentRef = id(`payment:SWIFT-MT103:${runTag}`);
  await send(`fundOrder  paymentRef ${short(paymentRef)}`, settlement.fundOrder(orderId, paymentRef));
  {
    const b = await showBalances("supplier", supplier.address);
    expect("supplier holds 100,000 EDSD, all locked, 0 free", b.total === ORDER_TOTAL && b.locked === ORDER_TOTAL && b.free === 0n);
    const reason = await mustRevert(
      "transfer of locked EDSD",
      () => edsd.connect(supplier).transfer.staticCall(recipient, ethers.parseUnits("1", 6)),
      known
    );
    line(`     transfer of 1 locked EDSD (simulated, not sent) reverts: ${reason}`);
  }
  await send(`send ${ethers.formatEther(GAS_FUNDS)} ETH to the supplier for gas (used in step 8)`, deployer.sendTransaction({ to: supplier.address, value: GAS_FUNDS }));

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
    line(`     gross ${usd(rc.trancheGross)}  fee ${usd(rc.fee)} (treasury ${usd(rc.treasuryAmount)} + burn reserve ${usd(rc.burnReserveAmount)})  net ${usd(rc.netToSupplier)} EDSD`);
    await showBalances("supplier", supplier.address);
    return r;
  };

  step("Settle ON_BOARD: verification + release in ONE transaction");
  await settleMilestone("ON_BOARD");

  // ── 6 ─────────────────────────────────────────────────────────────────────
  step("Two attempts that must NOT move money");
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
  }

  // ── 7 ─────────────────────────────────────────────────────────────────────
  step("Settle CUSTOMS, ARRIVAL_QA (two attestors, two organisations) and DELIVERY");
  await settleMilestone("CUSTOMS");
  await settleMilestone("ARRIVAL_QA");
  await settleMilestone("DELIVERY");
  const order = await settlement.getOrder(orderId);
  line(`     order status: ${ORDER_STATUS[Number(order.status)]}  (fees charged ${usd(order.feesCharged)} EDSD)`);
  expect("order is COMPLETED", ORDER_STATUS[Number(order.status)] === "COMPLETED");
  const afterFees = { treasury: await edsd.balanceOf(treasury), burnReserve: await edsd.balanceOf(burnReserve) };

  // ── 8 ─────────────────────────────────────────────────────────────────────
  step("Free EDSD is an ordinary ERC-20: transfer part, redeem the rest");
  const freeAfterSettlement = (await balances(supplier.address)).free;
  await send(`supplier transfers ${usd(TRANSFER_AMOUNT)} EDSD to ${recipient}`, edsd.connect(supplier).transfer(recipient, TRANSFER_AMOUNT));
  const redeemAmount = freeAfterSettlement - TRANSFER_AMOUNT;
  const payoutRef = id(`payout:IBAN-demo:${runTag}`);
  await send(`supplier requests redemption of ${usd(redeemAmount)} EDSD`, edsd.connect(supplier).requestRedemption(redeemAmount, payoutRef));
  const redemptionId = await edsd.redemptionCount();
  {
    const red = await edsd.getRedemption(redemptionId);
    if (!same(red.holder, supplier.address) || red.amount !== redeemAmount) {
      throw new Error(`redemption #${redemptionId} is not the supplier's (another redemption was requested at the same time)`);
    }
  }
  line(`     redemption #${redemptionId} pending: ${usd(await edsd.pendingRedemptions())} EDSD held in escrow by the token contract`);
  await send(`redeemer settles redemption #${redemptionId} (payout made off-chain → EDSD burned)`, edsd.connect(deployer).settleRedemption(redemptionId));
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
  await send(
    `registerDevice ${short(deviceId)} → producer ${producer.address}, max power ${DEVICE_MAX_POWER_WATTS / 1000} kW`,
    energyApp.registerDevice(deviceId, producer.address, deviceMetadataHash, DEVICE_MAX_POWER_WATTS)
  );
  // The last four whole hours that have already ended on this chain.
  const chainNow = (await ethers.provider.getBlock("latest")).timestamp;
  const windowEnd = Math.floor(chainNow / 3600) * 3600;
  const windowStart = windowEnd - WINDOW_SECONDS;
  const meterEvidence = {
    schema: "ENERGY_METER_WINDOW_V1", deviceId, windowStart, windowEnd, kWh: WINDOW_KWH.toString(),
    readings: [{ register: "1.8.0", unit: "kWh", delta: WINDOW_KWH.toString() }],
  };
  const meterClaim = {
    appId: energyAppId,
    subject: await energyApp.meterSubjectOf(deviceId, windowStart, windowEnd, WINDOW_KWH),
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
    line("   (a) the reading signed by the carbon verifier's key (it does not hold the METER_OPERATOR role)");
    const r = await submitWindow(
      "submitMeterWindow signed by the carbon verifier as METER_OPERATOR",
      await attest(meterClaim, [[carbonVerifier, ENERGY_ROLES.METER_OPERATOR]])
    );
    line(`     verdict: ${r.outcome} ${r.reason}  — recorded on-chain (MeterWindowRejected), nothing minted`);
    expect("wrong-role meter window is rejected with FAIL_SIG", !r.minted && r.outcome === "FAIL_SIG", `got ${r.outcome} ${r.reason}`);
    expect("no ETT was minted by the rejected window", (await energyLedger.balanceOf(producer.address)) === 0n);
    rejected.push({ what: "energy: meter window signed by a key without the METER_OPERATOR role", outcome: r.outcome, reason: r.reason, txHash: r.txHash });
  }
  line("   (b) the same reading signed by the meter operator");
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
  const programmeType = id("REC");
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
  const cle = await certificate.getCertificate(cleTokenId);
  line(`     certificate #${cleTokenId}: family CLE, quantity ${cle.quantity} ETT, owner ${await certificate.ownerOf(cleTokenId)}`);
  line(`     producer: ${await energyLedger.balanceOf(producer.address)} ETT left, ${await certificate.balanceOf(producer.address)} certificate(s)`);

  // ── 11 ────────────────────────────────────────────────────────────────────
  step("Buyback and burn: the reserve's EDSD buys EDM, which is destroyed on L2");
  const feesToReserve = afterFees.burnReserve - before.burnReserve;
  const buybackRef = id(`buyback:${runTag}`);
  const purchaseRef = id(`purchase:${runTag}`);
  line(`     reserve holds ${usd(await edsd.balanceOf(c.BurnReserve))} EDSD (+${usd(feesToReserve)} from this order's fees)`);
  await send(`openBuyback ${usd(feesToReserve)} EDSD → off-ramp ${offRamp}`, reserve.openBuyback(feesToReserve, offRamp, buybackRef));
  const buybackId = await reserve.buybackCount();
  {
    const b = await reserve.getBuyback(buybackId);
    if (b.ref !== buybackRef || b.edsdAmount !== feesToReserve) {
      throw new Error(`buyback #${buybackId} is not this run's (another buyback was opened at the same time)`);
    }
    line(`     buyback #${buybackId} OPEN: ${usd(await reserve.edsdOutstanding())} EDSD outstanding, due ${new Date(Number(b.dueAt) * 1000).toISOString()}`);
  }
  // The purchase happens off-chain. On the devnet the EDM is a mock whose "bridge" is the
  // deployer, so the bought EDM is minted; a real EDM must already be in the operator's wallet.
  const edmIsMock = Boolean(deployment.burn && deployment.burn.edmIsMock);
  if (edmIsMock) {
    await send(`mint ${ethers.formatUnits(EDM_BOUGHT, 18)} mock EDM to the operator (stands for the market purchase + bridge)`, edm.mint(deployer.address, EDM_BOUGHT));
  } else if ((await edm.balanceOf(deployer.address)) < EDM_BOUGHT) {
    throw new Error(
      `the operator holds less than ${ethers.formatUnits(EDM_BOUGHT, 18)} EDM (${c.EDM} is not a mock, so it cannot be minted here); ` +
        `buyback #${buybackId} stays OPEN — cancel it with cancelBuyback or fund the operator and close it`
    );
  }
  await send("approve the reserve for the EDM", edm.approve(c.BurnReserve, EDM_BOUGHT));
  await send(`closeBuyback #${buybackId}: burn ${ethers.formatUnits(EDM_BOUGHT, 18)} EDM`, reserve.closeBuyback(buybackId, EDM_BOUGHT, purchaseRef));
  const buyback = await reserve.getBuyback(buybackId);
  const expectedPrice = (feesToReserve * 10n ** 30n) / EDM_BOUGHT;
  line(`     buyback #${buybackId} ${BUYBACK_STATE[Number(buyback.state)]}: ${ethers.formatUnits(buyback.edmBurned, 18)} EDM burned for ${usd(buyback.edsdAmount)} EDSD → ${ethers.formatUnits(buyback.priceE18, 18)} EDSD per EDM`);

  // ── 12 ────────────────────────────────────────────────────────────────────
  step("Export a PoV record to Ethereum (L1)");
  const exportInfo = { wired: false, mirror: null, recordId: null, recordHash: null, nonce: null, attestorsExported: false, mirroredOnL1: null, note: null };
  const mirrorAddr = await exporter.mirror();
  if (same(mirrorAddr, E.ZeroAddress)) {
    const reason = await mustRevert("exportRecord without a mirror", () => exporter.exportRecord.staticCall(results.DELIVERY.recordId, 400_000), known);
    exportInfo.note = `skipped: the exporter has no mirror (exportRecord reverts ${reason})`;
    line(`   · ${exportInfo.note}`);
  } else {
    const recordId = results.DELIVERY.recordId;
    const l2Messenger = await exporter.MESSENGER();
    const recordHash = await gate.recordHash(recordId);
    const r1 = await send(`exportRecord ${short(recordId)} (the DELIVERY record) → mirror ${mirrorAddr}`, exporter.exportRecord(recordId, await exporter.MIN_RECORD_GAS_LIMIT()));
    const r2 = await send("exportAttestors (who signed, with roles)", exporter.exportAttestors(recordId, await exporter.MIN_ATTESTORS_GAS_LIMIT()));
    const viaMessenger = (r) => r.logs.some((log) => same(log.address, l2Messenger));
    Object.assign(exportInfo, {
      wired: true, mirror: mirrorAddr, recordId, recordHash, nonce: (await exporter.exportCount(recordId)).toString(),
      attestorsExported: true, l2Messenger, txHash: r1.hash, attestorsTxHash: r2.hash,
      sentThroughMessenger: viaMessenger(r1) && viaMessenger(r2),
      lastExportedStatus: RECORD_STATUS[Number(await exporter.lastExportedStatus(recordId))],
    });
    expect("the record export is counted once with status VALID", exportInfo.nonce === "1" && exportInfo.lastExportedStatus === "VALID");
    expect("both exports went out through the L2 messenger", exportInfo.sentThroughMessenger);
    line(`     recordHash ${recordHash}, export nonce ${exportInfo.nonce}, sent through the L2 messenger ${l2Messenger}`);
    if (options.l1Provider) {
      try {
        const mirror = (await ethers.getContractAt("PoVMirror", mirrorAddr)).connect(options.l1Provider);
        exportInfo.mirroredOnL1 = await mirror.isKnown(recordId);
      } catch (error) {
        exportInfo.mirroredOnL1 = null;
        line(`     ! could not read the mirror on L1: ${String(error?.shortMessage || error?.message || error).split("\n")[0]}`);
      }
    }
    exportInfo.note = exportInfo.mirroredOnL1
      ? "the record is already known to the mirror on L1"
      : "sent from L2; it reaches the mirror only after the withdrawal is proven and finalised on L1 and the message relayed (not done by this demo)";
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
  line(`   ${"TOTAL".padEnd(11)} ${col(usd(sumGross), 13)} ${col(usd(sumFee), 9)} ${col(usd(sumNet), 13)}   EDSD`);
  line("");
  const treasuryDelta = after.treasury - before.treasury;
  const burnDelta = afterFees.burnReserve - before.burnReserve; // fees received, before the buyback took them out
  const supplyDelta = after.totalSupply - before.totalSupply;
  const edmBurnedDelta = after.edmBurned - before.edmBurned;
  line(`   supplier        ${col(usd(after.supplier.total), 13)} EDSD  (received net ${usd(sumNet)}, transferred ${usd(TRANSFER_AMOUNT)}, redeemed ${usd(redeemAmount)})`);
  line(`   recipient       ${col(usd(after.recipient), 13)} EDSD`);
  line(`   treasury        ${col(usd(after.treasury), 13)} EDSD  (+${usd(treasuryDelta)} in this run)`);
  line(`   burn reserve    ${col(usd(after.burnReserve), 13)} EDSD  (+${usd(burnDelta)} fees in this run, −${usd(feesToReserve)} taken out by buyback #${buybackId})`);
  line(`   off-ramp        ${col(usd(after.offRamp), 13)} EDSD  (the buyback's EDSD, to be redeemed off-chain)`);
  line(`   total supply    ${col(usd(after.totalSupply), 13)} EDSD  (${supplyDelta >= 0n ? "+" : "-"}${usd(supplyDelta >= 0n ? supplyDelta : -supplyDelta)} in this run: minted ${usd(ORDER_TOTAL)}, burned ${usd(redeemAmount)})`);
  line(`   total locked    ${col(usd(after.totalLocked), 13)} EDSD  (${usd(before.totalLocked)} before this run)`);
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
  assertThat("fees are 0.50% of the order: 500.00 EDSD", sumFee === (ORDER_TOTAL * 50n) / 10_000n, `${sumFee}`);
  assertThat("treasury + burn reserve received = total fees, half each", treasuryDelta + burnDelta === sumFee && sumTreasury + sumBurn === sumFee && treasuryDelta === burnDelta, `${treasuryDelta} + ${burnDelta} vs ${sumFee}`);
  assertThat("order fees charged on-chain = total fees", order.feesCharged === sumFee);
  // On a chain with no other open order "total locked" is 0. If an earlier, interrupted run left
  // locked EDSD behind, that is not this run's doing: this run must return to where it started.
  assertThat("total locked = 0 for this order (supplier locked 0, total locked back to its starting value)",
    after.supplier.locked === 0n && after.totalLocked === before.totalLocked, `supplier ${after.supplier.locked}, total ${after.totalLocked} vs ${before.totalLocked} before`);
  if (before.totalLocked === 0n) assertThat("total locked = 0 chain-wide", after.totalLocked === 0n);
  else line(`   ! total locked was already ${usd(before.totalLocked)} EDSD before this run (other open orders); chain-wide zero not asserted`);
  assertThat("order is COMPLETED and every milestone SETTLED with a VALID PoV record", await (async () => {
    if (ORDER_STATUS[Number(order.status)] !== "COMPLETED") return false;
    for (const m of MILESTONES) {
      const ms = await settlement.getMilestone(orderId, PURPOSES[m.name]);
      if (MILESTONE_STATUS[Number(ms.status)] !== "SETTLED") return false;
      if (ms.recordId !== results[m.name].recordId || !(await gate.isValid(ms.recordId))) return false;
      if ((await ledger.claimedBy(results[m.name].uniquenessKey)) !== ms.recordId) return false;
    }
    return true;
  })());
  assertThat("four distinct uniqueness keys from ONE bill of lading (fact + purpose)", new Set(MILESTONES.map((m) => results[m.name].uniquenessKey)).size === 4);
  assertThat("supplier ends with 0 EDSD; recipient holds the transfer", after.supplier.total === 0n && after.recipient === TRANSFER_AMOUNT);
  assertThat("total supply changed by minted − redeemed", supplyDelta === ORDER_TOTAL - redeemAmount, `${supplyDelta} vs ${ORDER_TOTAL - redeemAmount}`);
  assertThat("exactly 4 receipts were added", (await settlement.receiptCount()) - before.receiptCount === 4n);
  assertThat("exactly 5 PoV records were added (4 milestones + 1 meter window)", (await gate.recordCount()) - before.recordCount === 5n);
  assertThat("three rejected claims were recorded on-chain and moved nothing", rejected.length === 3 && rejected.every((r) => r.outcome !== "PASS"));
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
  assertThat("producer owns exactly one CLE certificate of 100 ETT, not retired",
    after.certificatesProducer === 1n && same(await certificate.ownerOf(cleTokenId), producer.address) &&
      Number(cle.family) === 1 && cle.quantity === 100n && !cle.retired && cle.sourceConsumptionId === cleConsumptionId &&
      after.cleCount - before.cleCount === CLE_COUNT && after.certificateCount - before.certificateCount === CLE_COUNT);
  // burn
  assertThat(`buyback #${buybackId} is CLOSED: ${usd(feesToReserve)} EDSD covered by ${ethers.formatUnits(EDM_BOUGHT, 18)} EDM burned`,
    BUYBACK_STATE[Number(buyback.state)] === "CLOSED" && buyback.edsdAmount === feesToReserve && buyback.edmBought === EDM_BOUGHT &&
      buyback.edmBurned === EDM_BOUGHT && buyback.priceE18 === expectedPrice && same(buyback.to, offRamp));
  assertThat("reserve accounting: received +fees, covered +fees, nothing outstanding from this run",
    after.edsdReceived - before.edsdReceived === feesToReserve && after.edsdCovered - before.edsdCovered === feesToReserve &&
      after.edsdOutstanding === before.edsdOutstanding,
    `received +${after.edsdReceived - before.edsdReceived}, covered +${after.edsdCovered - before.edsdCovered}`);
  assertThat("reserve EDSD balance is back to its starting value; the off-ramp holds the buyback's EDSD",
    after.burnReserve === before.burnReserve && after.offRamp === feesToReserve, `reserve ${after.burnReserve} vs ${before.burnReserve}, off-ramp ${after.offRamp}`);
  // The operator ends where it started with a mock (the EDM was minted for the purchase) and
  // EDM_BOUGHT lower with a real token (the EDM came out of its wallet).
  assertThat(`EDM burned through the reserve: +${ethers.formatUnits(EDM_BOUGHT, 18)} EDM, all of it out of the operator's wallet`,
    edmBurnedDelta === EDM_BOUGHT && before.edmOperator - after.edmOperator === (edmIsMock ? 0n : EDM_BOUGHT) &&
      (after.edmSunk - before.edmSunk) + (after.edmDestroyed - before.edmDestroyed) === EDM_BOUGHT &&
      // destroyed in supply: the supply returns to its starting value; sunk: the minted EDM stays in the supply, in the sink
      after.edmSupply - before.edmSupply === (edmIsMock ? EDM_BOUGHT : 0n) - (after.edmDestroyed - before.edmDestroyed),
    `burned +${edmBurnedDelta}, sunk +${after.edmSunk - before.edmSunk}, destroyed in supply +${after.edmDestroyed - before.edmDestroyed}`);
  // export
  if (exportInfo.wired) {
    assertThat("the DELIVERY record and its attestors were exported towards L1", exportInfo.nonce === "1" && exportInfo.attestorsExported && exportInfo.sentThroughMessenger);
  } else {
    line("   · export not asserted: the exporter has no mirror on this deployment");
  }

  const u = (v) => ({ raw: v.toString(), edsd: ethers.formatUnits(v, 6) });
  const edmU = (v) => ({ raw: v.toString(), edm: ethers.formatUnits(v, 18) });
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
    redemption: { redemptionId: redemptionId.toString(), amount: u(redeemAmount), payoutRef, transferredTo: recipient, transferred: u(TRANSFER_AMOUNT) },
    rejected,
    energy: {
      appId: energyAppId,
      attestors: energyAttestors.map((a) => ({ role: a.role, address: a.wallet.address, organisation: a.org, orgId: id(a.org) })),
      device: { deviceId, producer: producer.address, metadataHash: deviceMetadataHash, maxPowerWatts: DEVICE_MAX_POWER_WATTS },
      window: {
        windowStart, windowEnd, kWh: WINDOW_KWH.toString(), povHash: meterClaim.povHash, subject: meterClaim.subject, factHash: meterClaim.factHash,
        schemaId: meterSchemaId, entryId: windowResult.entryId.toString(), recordId: windowResult.recordId, txHash: windowResult.txHash,
      },
      ett: { minted: ettMinted.toString(), consumed: (100n * CLE_COUNT).toString(), balance: after.ettProducer.toString() },
      cle: { tokenId: cleTokenId.toString(), count: CLE_COUNT.toString(), quantity: cle.quantity.toString(), programmeType, consumptionId: cleConsumptionId.toString(), owner: producer.address, txHash: cleReceipt.hash },
    },
    buyback: {
      id: buybackId.toString(), state: BUYBACK_STATE[Number(buyback.state)], edsd: u(buyback.edsdAmount), to: offRamp, ref: buybackRef, purchaseRef,
      edmBought: edmU(buyback.edmBought), edmBurned: edmU(buyback.edmBurned), priceE18: buyback.priceE18.toString(),
      priceEdsdPerEdm: ethers.formatUnits(buyback.priceE18, 18), edmIsMock,
      totalEdmBurned: edmU(after.edmBurned), totalEdmSunk: edmU(after.edmSunk), totalEdmDestroyedInSupply: edmU(after.edmDestroyed),
      totalEdsdReceived: u(after.edsdReceived), totalEdsdCovered: u(after.edsdCovered), edsdOutstanding: u(after.edsdOutstanding),
    },
    export: exportInfo,
    balances: {
      supplier: u(after.supplier.total), supplierLocked: u(after.supplier.locked), recipient: u(after.recipient),
      treasury: u(after.treasury), treasuryDelta: u(treasuryDelta), burnReserve: u(after.burnReserve), burnReserveDelta: u(burnDelta),
      burnReserveBeforeBuyback: u(afterFees.burnReserve), offRamp: u(after.offRamp),
      totalSupply: u(after.totalSupply), totalLocked: u(after.totalLocked),
      edmBurned: edmU(after.edmBurned), edmBurnedDelta: edmU(edmBurnedDelta), edmSink: edmU(after.edmSink),
      producerEtt: after.ettProducer.toString(), producerCle: after.certificatesProducer.toString(),
    },
    addresses: { treasury, burnReserve, recipient, operator: deployer.address, producer: producer.address, offRamp },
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

module.exports = { runDemo, describeRevert, ORDER_TOTAL, TRANSFER_AMOUNT, WINDOW_KWH, EDM_BOUGHT, MILESTONES };
