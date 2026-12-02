// L1 gas of every L2→L1 message type the rehearsal relayed, against its floor (the minGasLimit the
// sender gave the message), on op-contracts v9.0.0. Sources:
//   /run/smoke/relay.json          the relayer's --dump (exports, EDSD bridge withdrawal)
//   /run/keeper/keeper-state.json  the keeper's spend ledger (status message, EDM burn report)
// For each message: prove and finalize transactions (gas used), and, from a call trace of the
// finalize transaction (anvil's debug_traceTransaction), the gas the target's call used against
// the message's minGasLimit. Writes /run/smoke/message-gas.json and prints a table.
//
// Also the floor check (D-27): for every finalize transaction, the gas the portal handed the L1
// messenger against the withdrawal's gas limit (the messenger's baseGas of the message's
// minGasLimit), and whether the message succeeded. A finalization is "at the floor" when the
// messenger got less than FLOOR_SLACK above baseGas — the least any finalizer can give (the
// portal's SafeCall forwards gasleft, which at the least accepted gas limit is baseGas plus about
// 40,000). With --require-floor every listed message must have been finalized at the floor and
// succeeded (exit 2 otherwise). Extra relayer dumps (e.g. the status-first message) are read from
// /run/smoke/relay-*.json besides /run/smoke/relay.json.
const fs = require("fs");
const { ethers, context, readJson, writeJson } = require("./lib");
const L = require("/contracts/script/relay/lib.js");

const FLOOR_SLACK = 60_000n;
const PORTAL_ABI = ["function finalizeWithdrawalTransactionExternalProof((uint256 nonce, address sender, address target, uint256 value, uint256 gasLimit, bytes data) _tx, address _proofSubmitter)"];
const portalIface = new ethers.Interface(PORTAL_ABI);

async function targetCall(c, txHash, target) {
  const trace = await c.l1.send("debug_traceTransaction", [txHash, { tracer: "callTracer" }]);
  let found = null;
  const walk = (f) => {
    if (!found && f.type === "CALL" && (f.to || "").toLowerCase() === target.toLowerCase()) found = f;
    for (const x of f.calls || []) walk(x);
  };
  walk(trace);
  return found ? { gasUsed: BigInt(found.gasUsed), gasGiven: BigInt(found.gas), error: found.error || null } : null;
}

/// The floor view of a finalize transaction: withdrawal gas limit (from its input), gas the portal
/// gave the withdrawal's target (the L1 messenger), the transaction's gas limit, the relay outcome.
async function floorOf(c, txHash) {
  const tx = await c.l1.getTransaction(txHash);
  let w;
  try {
    w = portalIface.decodeFunctionData("finalizeWithdrawalTransactionExternalProof", tx.data)[0];
  } catch (_) {
    return null; // a replay, or another entry point
  }
  const messenger = await targetCall(c, txHash, w.target);
  const receipt = await c.l1.getTransactionReceipt(txHash);
  const relayed = receipt.logs.some((l) => l.topics[0] === ethers.id("RelayedMessage(bytes32)"));
  const failed = receipt.logs.some((l) => l.topics[0] === ethers.id("FailedRelayedMessage(bytes32)"));
  const slack = messenger ? messenger.gasGiven - BigInt(w.gasLimit) : null;
  return {
    txGasLimit: tx.gasLimit, withdrawalGasLimit: BigInt(w.gasLimit), messengerGiven: messenger ? messenger.gasGiven : null, slack,
    atFloor: slack !== null && slack < FLOOR_SLACK, outcome: relayed ? "relayed" : failed ? "FAILED" : "none",
  };
}

async function main() {
  const c = await context();
  const rows = [];
  const dumps = ["/run/smoke/relay.json", ...fs.readdirSync("/run/smoke").filter((f) => /^relay-.*\.json$/.test(f)).map((f) => `/run/smoke/${f}`)];
  const withdrawals = [];
  for (const file of dumps) if (fs.existsSync(file)) withdrawals.push(...readJson(file).withdrawals);
  for (const w of withdrawals) {
    const kind = w.payload ? (w.payload.kind === "attestors" ? `receiveAttestors` : w.payload.kind === "record" ? "receiveRecord" : "receiveStatus") : w.bridge ? w.bridge.kind : "message";
    const fin = w.txs.finalize || w.txs.replay;
    const call = fin && w.message ? await targetCall(c, fin.hash, w.message.target) : null;
    let detail = "";
    if (w.payload && w.payload.kind === "attestors") detail = `${w.payload.attestors.length} attestor(s)`;
    if (w.bridge && w.bridge.kind === "bridge-erc20") detail = `${L.formatUnits(w.bridge.amount, 6)} USDvf → L1EDSD`;
    if (w.payload && w.payload.kind === "status" && w.payload.status !== undefined) detail = `status ${w.payload.status}`;
    rows.push({
      by: "relayer", kind, detail, floor: w.message ? BigInt(w.message.minGasLimit) : null,
      targetGas: call ? call.gasUsed : null, targetGiven: call ? call.gasGiven : null, proveGas: w.txs.prove ? BigInt(w.txs.prove.gasUsed) : null,
      finalizeGas: fin ? BigInt(fin.gasUsed) : null, finalizeLimit: fin && fin.gasLimit ? BigInt(fin.gasLimit) : null,
      floorCheck: w.txs.finalize ? await floorOf(c, w.txs.finalize.hash) : null,
    });
  }
  const statePath = "/run/keeper/keeper-state.json";
  if (fs.existsSync(statePath)) {
    const st = readJson(statePath);
    const msgs = { ...st.messages, ...(st.burns || {}) };
    for (const [key, m] of Object.entries(msgs)) {
      const txs = st.ledger.filter((e) => e.chain === "l1" && e.ref === key);
      if (!txs.length) continue;
      const prove = txs.find((e) => e.action === "prove"), fin = txs.find((e) => e.action === "finalize") || txs.find((e) => e.action === "replay");
      const finOnly = txs.find((e) => e.action === "finalize");
      const receipt = await c.l1.getTransactionReceipt(fin.hash);
      // The target of the message: from the relayer's decoding of the L2 transaction.
      const l2r = await c.l2.getTransactionReceipt(m.l2TxHash);
      const passed = L.parseMessagePassed({ logs: l2r.logs.map((l) => ({ address: l.address, topics: [...l.topics], data: l.data, index: l.index })) });
      const sent = passed.map((p) => L.decodeRelayMessage(p.withdrawal)).filter(Boolean);
      const msg = sent[0];
      const call = msg ? await targetCall(c, fin.hash, msg.target) : null;
      rows.push({
        by: "keeper", kind: m.kind === "burn-report" ? "burn-report (receiveTotalBurned)" : `receiveStatus (${m.status === 2 ? "REVOKED" : m.status})`,
        detail: m.kind === "burn-report" ? `${L.formatUnits(m.nonce, 18)} EDM` : m.recordId.slice(0, 10),
        floor: msg ? BigInt(msg.minGasLimit) : null, targetGas: call ? call.gasUsed : null, targetGiven: call ? call.gasGiven : null,
        proveGas: prove ? BigInt(prove.gasUsed || 0) : null, finalizeGas: receipt ? receipt.gasUsed : null, finalizeLimit: null,
        floorCheck: finOnly ? await floorOf(c, finOnly.hash) : null,
      });
    }
  }
  const f = (x) => (x === null || x === undefined ? "—" : Number(x).toLocaleString("en-US"));
  console.log(["by".padEnd(8), "message".padEnd(34), "detail".padEnd(26), "target gas".padStart(11), "floor".padStart(11), "used %".padStart(7), "prove".padStart(9), "finalize".padStart(10)].join(" "));
  for (const r of rows) {
    const pct = r.targetGas !== null && r.floor ? ((Number(r.targetGas) / Number(r.floor)) * 100).toFixed(1) : "—";
    console.log([r.by.padEnd(8), r.kind.padEnd(34), String(r.detail).padEnd(26), f(r.targetGas).padStart(11), f(r.floor).padStart(11), pct.padStart(7), f(r.proveGas).padStart(9), f(r.finalizeGas).padStart(10)].join(" "));
  }
  console.log("");
  console.log("Floor check: gas the portal gave the L1 messenger above the withdrawal's gas limit (baseGas of minGasLimit), and the outcome");
  console.log(["by".padEnd(8), "message".padEnd(34), "detail".padEnd(26), "finalize limit".padStart(14), "baseGas".padStart(10), "slack".padStart(9), "target given".padStart(13), "at floor".padStart(9), "outcome".padStart(8)].join(" "));
  const bad = [];
  for (const r of rows) {
    const x = r.floorCheck;
    if (!x) {
      console.log([r.by.padEnd(8), r.kind.padEnd(34), String(r.detail).padEnd(26), "(no finalize transaction of its own: replayed or finalized earlier)".padStart(14)].join(" "));
      bad.push(`${r.kind} ${r.detail}: no finalize transaction to check`);
      continue;
    }
    console.log([r.by.padEnd(8), r.kind.padEnd(34), String(r.detail).padEnd(26), f(x.txGasLimit).padStart(14), f(x.withdrawalGasLimit).padStart(10), f(x.slack).padStart(9), f(r.targetGiven).padStart(13), String(x.atFloor).padStart(9), x.outcome.padStart(8)].join(" "));
    if (!x.atFloor || x.outcome !== "relayed") bad.push(`${r.kind} ${r.detail}: ${x.atFloor ? "" : "not at the floor; "}${x.outcome}`);
  }
  writeJson("/run/smoke/message-gas.json", rows);
  if (process.argv.includes("--require-floor")) {
    if (bad.length) {
      console.log(`FLOOR CHECK FAILED: ${bad.join("; ")}`);
      process.exit(2);
    }
    console.log(`FLOOR CHECK PASSED: all ${rows.length} messages were finalized with the least gas the portal accepts and succeeded on L1`);
  }
}

main().catch((e) => { console.error(`message gas report failed: ${e.message}`); process.exit(1); });
