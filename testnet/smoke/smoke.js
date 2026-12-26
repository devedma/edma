// Step 7 — smoke test of the rehearsal chain, L2 side and rollup pipeline (the relay to L1 and the
// mirror check follow in scripts/07-smoke.sh):
//   A. an L1→L2 deposit of ETH arrives;
//   B. an L2 transaction is included, its batch lands on L1 (the safe head passes its block) and
//      the proposer publishes a dispute game that covers it;
//   C. an attestor is admitted through the admin path (the Safe: application owner + network admin);
//   D. one trade order is created, funded and settled through PoV; while USDvf is closed (decision
//      D-30, EDSD_TRANSFERS=closed, read from chain) the Safe — EDSD's admin after step 6 — first
//      admits TEST_SUPPLIER as a participant, since funding mints the order's USDvf to it;
//   D2. redemption, the way out of the closed loop: the supplier redeems part of its free USDvf
//      (requestRedemption) and the redeemer settles it (settleRedemption): the USDvf is burned,
//      totalRedeemed rises by as much, nothing is left pending (both modes);
//   E. the record and its attestor list are exported (PoVExporter → L2 messenger).
// Writes /run/smoke/smoke.json. Fails loudly (exit 1) at the first thing that does not hold.
const { ethers, context, waitFor, send, opNode, safeExec, readJson, writeJson, readEnvFile, L2_CHAIN_ID } = require("./lib");
// The repository's own constants, evidence hashing and attestation signing (read-only mount).
const common = require("/contracts/script/lib/common.js");
const evidence = require("/contracts/script/lib/evidence.js");

const REGISTRY = [
  "function admitAttestor(bytes32 appId, address attestor, bytes32 orgId, bytes32[] roles)",
  "function setFactTypeAttestor(bytes32 factType, address attestor, bool approved)",
  "function isFactTypeAttestor(bytes32 factType, address attestor) view returns (bool)",
  "function activeSince(bytes32 appId, address attestor) view returns (uint64)",
];
const SETTLEMENT = [
  "function createOrder(bytes32 orderId, address supplier, bytes32 corridorId, uint256 totalValue, (bytes32 milestoneId, uint16 weightBps, bytes32 schemaId)[] milestones)",
  "function fundOrder(bytes32 orderId, bytes32 paymentRef)",
  "function settle(bytes32 orderId, bytes32 milestoneId, bytes32 povHash, bytes32 factHash, (address attestor, bytes32 role, uint64 issuedAt, uint64 expiresAt, bytes signature)[] attestations) returns (bool settled, uint8 outcome, bytes32 receiptId)",
  "event MilestoneSettled(bytes32 indexed orderId, bytes32 indexed milestoneId, bytes32 indexed receiptId, bytes32 recordId, address supplier, uint256 trancheGross, uint256 fee, uint256 netToSupplier)",
  "event SettlementRejected(bytes32 indexed orderId, bytes32 indexed milestoneId, uint8 outcome, string reason)",
];
const GATE = [
  "function isValid(bytes32 recordId) view returns (bool)",
  "function getRecord(bytes32 recordId) view returns ((bytes32 recordId, bytes32 appId, bytes32 subject, bytes32 schemaId, bytes32 povHash, bytes32 factHash, bytes32 uniquenessKey, bytes32 attestorsHash, address consumer, uint64 verifiedAt, uint8 status))",
];
const EXPORTER = [
  "function exportRecord(bytes32 recordId, uint32 minGasLimit) returns (uint64 nonce)",
  "function exportAttestors(bytes32 recordId, uint32 minGasLimit)",
  "function MIN_RECORD_GAS_LIMIT() view returns (uint32)",
  "function MIN_ATTESTORS_GAS_LIMIT() view returns (uint32)",
  "function minAttestorsGasLimit(bytes32 recordId) view returns (uint32)",
  "function mirror() view returns (address)",
];
const FACTORY = [
  "function gameCount() view returns (uint256)",
  "function gameAtIndex(uint256) view returns (uint32 gameType, uint64 timestamp, address proxy)",
];
const GAME = ["function l2SequenceNumber() view returns (uint256)", "function rootClaim() view returns (bytes32)", "function status() view returns (uint8)"];
const EDSD = [
  "function balanceOf(address) view returns (uint256)", "function lockedOf(address) view returns (uint256)",
  "function transfersOpen() view returns (bool)", "function isParticipant(address) view returns (bool)",
  "function admitParticipant(address account)",
  "function totalSupply() view returns (uint256)", "function totalRedeemed() view returns (uint256)", "function pendingRedemptions() view returns (uint256)",
  "function requestRedemption(uint256 amount, bytes32 payoutRef) returns (uint256 redemptionId)",
  "function settleRedemption(uint256 redemptionId)",
  "event RedemptionRequested(uint256 indexed redemptionId, address indexed holder, uint256 amount, uint256 fee, bytes32 payoutRef)",
  "event RedemptionSettled(uint256 indexed redemptionId, address indexed holder, uint256 burned, uint256 fee)",
];

async function main() {
  const c = await context();
  const d = readJson("/run/edma/addresses.json");
  const safe = readJson("/run/edma/prereq.json").safe;
  const keys = readEnvFile("/secrets/keys.env");
  const out = { l1ChainId: c.l1ChainId, l2ChainId: L2_CHAIN_ID, startedAt: new Date().toISOString() };
  const t0 = Date.now();
  const secs = () => Math.round((Date.now() - t0) / 1000);

  // ── A ──────────────────────────────────────────────────────────────────────
  console.log("[A] L1→L2 deposit of ETH (plain transfer to the L1StandardBridge)");
  const user = c.address("TEST_USER");
  const userL1 = c.wallet("TEST_USER", c.l1), userL2 = c.wallet("TEST_USER", c.l2);
  const amount = ethers.parseEther("0.05");
  const before = await c.l2.getBalance(user);
  const bridge = c.l1Addresses.L1StandardBridgeProxy;
  const est = await c.l1.estimateGas({ from: user, to: bridge, value: amount });
  const dep = await send(`TEST_USER sends ${ethers.formatEther(amount)} ETH to ${bridge} on L1`, userL1.sendTransaction({ to: bridge, value: amount, gasLimit: (est * 130n) / 100n }));
  const tA = Date.now();
  await waitFor("the deposit on L2", async () => (await c.l2.getBalance(user)) === before + amount, { timeout: 180 });
  out.deposit = { l1Tx: dep.hash, l1Gas: dep.gasUsed, l1Block: dep.blockNumber, amountWei: amount, secondsToArrive: Math.round((Date.now() - tA) / 1000) };
  console.log(`     ✓ +${ethers.formatEther(amount)} ETH on L2 after ${out.deposit.secondsToArrive} s (exact amount: deposits pay no L2 fee)`);

  // ── B ──────────────────────────────────────────────────────────────────────
  console.log("[B] An L2 transaction → its batch on L1 → a dispute game that covers it");
  const l2tx = await send("TEST_USER sends 1 wei to TEST_SUPPLIER on L2", userL2.sendTransaction({ to: c.address("TEST_SUPPLIER"), value: 1n }));
  const l2Block = await c.l2.getBlock(l2tx.blockNumber);
  const tB = Date.now();
  const status = await waitFor("the safe head to pass the transaction's block", async () => {
    const s = await opNode("optimism_syncStatus");
    return s.safe_l2.number >= l2tx.blockNumber ? s : null;
  }, { timeout: 300 });
  const batcher = c.rollup.genesis.system_config.batcherAddr;
  out.l2Tx = {
    hash: l2tx.hash, block: l2tx.blockNumber, timestamp: l2Block.timestamp, secondsToSafe: Math.round((Date.now() - tB) / 1000),
    safeHead: status.safe_l2.number, safeL1Origin: status.safe_l2.l1origin.number,
    batcher, batcherL1Nonce: await c.l1.getTransactionCount(batcher), batchInbox: c.rollup.batch_inbox_address,
  };
  console.log(`     ✓ included in L2 block ${l2tx.blockNumber}; safe head ${status.safe_l2.number} after ${out.l2Tx.secondsToSafe} s (batcher ${batcher} has sent ${out.l2Tx.batcherL1Nonce} L1 transactions to ${c.rollup.batch_inbox_address})`);
  const factory = new ethers.Contract(c.l1Addresses.DisputeGameFactoryProxy, FACTORY, c.l1);
  const game = await waitFor("a dispute game at or after the transaction's block", async () => {
    const n = Number(await factory.gameCount());
    for (let i = n - 1; i >= 0 && i >= n - 3; i--) {
      const g = await factory.gameAtIndex(i);
      // Super-root games are keyed by L2 timestamp, not by block number.
      const seq = await new ethers.Contract(g.proxy, GAME, c.l1).l2SequenceNumber();
      if (seq >= BigInt(l2Block.timestamp)) return { index: i, proxy: g.proxy, gameType: Number(g.gameType), l2SequenceNumber: seq, count: n };
    }
    return null;
  }, { timeout: 600, every: 3 });
  out.game = { ...game, secondsAfterTx: Math.round((Date.now() - tB) / 1000) };
  console.log(`     ✓ game #${game.index} ${game.proxy} (type ${game.gameType}) covers L2 timestamp ${game.l2SequenceNumber} ≥ ${l2Block.timestamp}; ${game.count} games so far`);

  // ── C ──────────────────────────────────────────────────────────────────────
  console.log("[C] Admit an attestor through the admin path (the Safe)");
  const attestor = new ethers.Wallet(keys.ATTESTOR_TITLE);
  const regI = new ethers.Interface(REGISTRY);
  const registry = new ethers.Contract(d.contracts.PoVRegistry, REGISTRY, c.l2);
  const orgId = common.id("org:rehearsal-title-agent");
  const already = (await registry.activeSince(d.trade.appId, attestor.address)) > 0n && (await registry.isFactTypeAttestor(common.FACT_TYPES.BILL_OF_LADING, attestor.address));
  let admit = null;
  if (already) {
    console.log("     · already admitted and approved by an earlier run of this script on this chain: not sent again");
  } else {
    admit = await safeExec(
      `Safe: admitAttestor(trade app, ${attestor.address}, TITLE) + setFactTypeAttestor(BILL_OF_LADING)`, safe,
      [
        { to: d.contracts.PoVRegistry, data: regI.encodeFunctionData("admitAttestor", [d.trade.appId, attestor.address, orgId, [common.ROLES.TITLE]]) },
        { to: d.contracts.PoVRegistry, data: regI.encodeFunctionData("setFactTypeAttestor", [common.FACT_TYPES.BILL_OF_LADING, attestor.address, true]) },
      ],
      ["SAFE_OWNER_2", "SAFE_OWNER_3"].map((r) => new ethers.Wallet(keys[r])), c.wallet("SAFE_OWNER_1", c.l2), L2_CHAIN_ID);
  }
  if (!(await registry.isFactTypeAttestor(common.FACT_TYPES.BILL_OF_LADING, attestor.address))) throw new Error("the attestor is not network-approved");
  out.attestor = { address: attestor.address, role: "TITLE", safeTx: admit ? admit.hash : null, gasUsed: admit ? admit.gasUsed : null, activeSince: await registry.activeSince(d.trade.appId, attestor.address) };
  console.log(`     ✓ admitted and network-approved; active since ${out.attestor.activeSince}`);

  // ── D ──────────────────────────────────────────────────────────────────────
  console.log("[D] One trade order: create, fund, settle through PoV");
  const operator = c.wallet("EDMA_OPERATOR", c.l2);
  const settlement = new ethers.Contract(d.contracts.TradeSettlement, SETTLEMENT, operator);
  const edsd = new ethers.Contract(d.contracts.EDSD, EDSD, c.l2);
  const supplier = c.address("TEST_SUPPLIER");
  const tag = `rehearsal-${Date.now()}`;
  const orderId = common.id(`order:${tag}`);
  const total = ethers.parseUnits("1000", 6);
  out.closedLoop = { transfersOpen: await edsd.transfersOpen(), supplierAdmitted: null };
  if (out.closedLoop.transfersOpen !== Boolean(d.closedLoop && d.closedLoop.transfersOpen)) {
    throw new Error(`USDvf transfersOpen() is ${out.closedLoop.transfersOpen} on chain, the deployment recorded ${JSON.stringify(d.closedLoop)}`);
  }
  if (!out.closedLoop.transfersOpen && !(await edsd.isParticipant(supplier))) {
    // Closed loop: fundOrder mints the order's USDvf to the supplier, which must be a participant.
    const admitted = await safeExec(`Safe: USDvf admitParticipant(TEST_SUPPLIER ${supplier}) (closed loop, D-30)`, safe,
      [{ to: d.contracts.EDSD, data: new ethers.Interface(EDSD).encodeFunctionData("admitParticipant", [supplier]) }],
      ["SAFE_OWNER_2", "SAFE_OWNER_3"].map((r) => new ethers.Wallet(keys[r])), c.wallet("SAFE_OWNER_1", c.l2), L2_CHAIN_ID);
    if (!(await edsd.isParticipant(supplier))) throw new Error("the Safe's admitParticipant did not admit the supplier");
    out.closedLoop.supplierAdmitted = { safeTx: admitted.hash, gasUsed: admitted.gasUsed };
    console.log(`     ✓ USDvf is closed: the Safe admitted the supplier ${supplier} as a participant`);
  } else {
    console.log(`     · USDvf ${out.closedLoop.transfersOpen ? "is open: no admission needed" : "is closed; the supplier is a participant already"}`);
  }
  await send("createOrder  1,000 USDvf, one milestone ON_BOARD 100 %", settlement.createOrder(
    orderId, supplier, common.id("corridor:rehearsal"), total,
    [{ milestoneId: common.PURPOSES.ON_BOARD, weightBps: 10000, schemaId: common.SCHEMA_IDS.ON_BOARD }]));
  await send("fundOrder", settlement.fundOrder(orderId, common.id(`payment:${tag}`)));
  if ((await edsd.lockedOf(supplier)) < total) throw new Error("the order's USDvf is not locked in the supplier's wallet");
  const bl = { id: `BL-${tag}`, containers: ["MSKU0000001"], voyage: "V-REHEARSAL-1" };
  const claim = {
    appId: d.trade.appId,
    subject: evidence.subjectOf(orderId, common.PURPOSES.ON_BOARD),
    schemaId: common.SCHEMA_IDS.ON_BOARD,
    povHash: evidence.povHashOf({ schema: "TRADE_ON_BOARD_V1", orderId, billOfLading: bl }),
    factHash: evidence.billOfLadingFactHash(bl.id, bl.containers, bl.voyage),
  };
  // issuedAt = latest block time: not earlier than the attestor's admission (wave 6 rule).
  const now = (await c.l2.getBlock("latest")).timestamp;
  const attestation = await common.signAttestation(attestor, common.gateDomain(L2_CHAIN_ID, d.contracts.PoVGate), claim, common.ROLES.TITLE, d.contracts.TradeSettlement, now, now + 3600);
  const settled = await send("settle(ON_BOARD) with the TITLE attestation", settlement.settle(orderId, common.PURPOSES.ON_BOARD, claim.povHash, claim.factHash, [attestation]));
  const events = settled.logs.map((l) => { try { return settlement.interface.parseLog(l); } catch { return null; } }).filter(Boolean);
  const ok = events.find((e) => e.name === "MilestoneSettled");
  if (!ok) {
    const rej = events.find((e) => e.name === "SettlementRejected");
    throw new Error(`the settlement was rejected: outcome ${rej ? rej.args.outcome : "?"} ${rej ? rej.args.reason : ""}`);
  }
  const recordId = ok.args.recordId;
  const gate = new ethers.Contract(d.contracts.PoVGate, GATE, c.l2);
  if (!(await gate.isValid(recordId))) throw new Error("the gate does not hold a VALID record");
  out.order = {
    orderId, supplier, totalValue: total, settleTx: settled.hash, settleGas: settled.gasUsed, recordId, receiptId: ok.args.receiptId,
    fee: ok.args.fee, netToSupplier: ok.args.netToSupplier, supplierFreeAfter: (await edsd.balanceOf(supplier)) - (await edsd.lockedOf(supplier)),
  };
  console.log(`     ✓ settled: record ${recordId}; fee ${ethers.formatUnits(ok.args.fee, 6)} USDvf, ${ethers.formatUnits(ok.args.netToSupplier, 6)} USDvf released to the supplier`);

  // ── D2 ─────────────────────────────────────────────────────────────────────
  // Redemption is the way USDvf leaves EDMA while closed (D-30): the holder hands it to the token,
  // the redeemer settles it once the fiat payout is made off-chain, and the token burns it.
  console.log("[D2] Redemption: the supplier redeems 10 USDvf, the redeemer settles it (USDvf burned)");
  const deployerL2 = c.wallet("EDMA_DEPLOYER", c.l2);
  for (const role of ["TEST_SUPPLIER", "EDMA_REDEEMER"]) {
    if ((await c.l2.getBalance(c.address(role))) < ethers.parseEther("0.005")) {
      await send(`L2 gas money for ${role}`, deployerL2.sendTransaction({ to: c.address(role), value: ethers.parseEther("0.01") }));
    }
  }
  const redeemAmount = ethers.parseUnits("10", 6);
  const asSupplier = new ethers.Contract(d.contracts.EDSD, EDSD, c.wallet("TEST_SUPPLIER", c.l2));
  const asRedeemer = new ethers.Contract(d.contracts.EDSD, EDSD, c.wallet("EDMA_REDEEMER", c.l2));
  const [balBefore, supplyBefore, redeemedBefore, pendingBefore] = [await edsd.balanceOf(supplier), await edsd.totalSupply(), await edsd.totalRedeemed(), await edsd.pendingRedemptions()];
  const requested = await send("requestRedemption(10 USDvf) by the supplier", asSupplier.requestRedemption(redeemAmount, common.id(`payout:${tag}`)));
  const req = requested.logs.map((l) => { try { return edsd.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "RedemptionRequested");
  if (!req || req.args.amount !== redeemAmount || req.args.holder.toLowerCase() !== supplier.toLowerCase()) throw new Error("no RedemptionRequested for the supplier's 10 USDvf");
  // The rehearsal deploys without a redemption fee (EDSD_REDEMPTION_FEE_BPS unset, D-37): the whole amount is burned.
  if (req.args.fee !== 0n) throw new Error(`the redemption fixed a fee of ${req.args.fee}: this smoke test expects the redemption fee at 0`);
  if ((await edsd.pendingRedemptions()) !== pendingBefore + redeemAmount) throw new Error("the requested USDvf is not held as pending redemption");
  const settledR = await send(`settleRedemption(#${req.args.redemptionId}) by the redeemer`, asRedeemer.settleRedemption(req.args.redemptionId));
  if (!settledR.logs.some((l) => { try { return edsd.interface.parseLog(l).name === "RedemptionSettled"; } catch { return false; } })) throw new Error("no RedemptionSettled event");
  const [balAfter, supplyAfter, redeemedAfter, pendingAfter] = [await edsd.balanceOf(supplier), await edsd.totalSupply(), await edsd.totalRedeemed(), await edsd.pendingRedemptions()];
  if (balAfter !== balBefore - redeemAmount) throw new Error(`the supplier's balance moved by ${balBefore - balAfter}, expected ${redeemAmount}`);
  if (supplyAfter !== supplyBefore - redeemAmount) throw new Error("the redeemed USDvf was not burned (total supply)");
  if (redeemedAfter !== redeemedBefore + redeemAmount) throw new Error("totalRedeemed did not rise by the amount");
  if (pendingAfter !== pendingBefore) throw new Error("a redemption is left pending");
  out.redemption = {
    transfersOpen: out.closedLoop.transfersOpen, redemptionId: req.args.redemptionId, amount: redeemAmount,
    requestTx: requested.hash, requestGas: requested.gasUsed, settleTx: settledR.hash, settleGas: settledR.gasUsed, totalRedeemed: redeemedAfter,
  };
  console.log(`     ✓ redeemed: 10 USDvf burned (total supply ${ethers.formatUnits(supplyAfter, 6)}, totalRedeemed ${ethers.formatUnits(redeemedAfter, 6)}), nothing pending${out.closedLoop.transfersOpen ? "" : " — the way out while USDvf is closed"}`);

  // ── E ──────────────────────────────────────────────────────────────────────
  console.log("[E] Export the record and its attestors to L1 (PoVExporter → L2CrossDomainMessenger)");
  const exporter = new ethers.Contract(d.contracts.PoVExporter, EXPORTER, operator);
  if ((await exporter.mirror()).toLowerCase() !== String(d.export.mirror).toLowerCase()) throw new Error("the exporter's mirror is not the deployment's PoVMirror");
  const e1 = await send("exportRecord", exporter.exportRecord(recordId, await exporter.MIN_RECORD_GAS_LIMIT()));
  const e2 = await send("exportAttestors", exporter.exportAttestors(recordId, await exporter.minAttestorsGasLimit(recordId)));
  out.export = { recordId, exportRecordTx: e1.hash, exportAttestorsTx: e2.hash, l2Block: e2.blockNumber, mirror: d.export.mirror, gas: [e1.gasUsed, e2.gasUsed] };
  out.seconds = secs();
  writeJson("/run/smoke/smoke.json", out);
  console.log(`\n✓ smoke A–E passed in ${out.seconds} s; .run/smoke/smoke.json written. Next: the relay to L1 (scripts/07-smoke.sh does it).`);
}

main().catch((e) => { console.error(`\n✗ smoke test failed: ${e.message}`); process.exit(1); });
