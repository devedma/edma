// L1 gas of every L2→L1 message type the rehearsal relayed, against its floor (the minGasLimit the
// sender gave the message), on op-contracts v9.0.0. Sources:
//   /run/smoke/relay.json          the relayer's --dump (exports, EDSD bridge withdrawal)
//   /run/keeper/keeper-state.json  the keeper's spend ledger (status message, EDM burn report)
// For each message: prove and finalize transactions (gas used), and, from a call trace of the
// finalize transaction (anvil's debug_traceTransaction), the gas the target's call used against
// the message's minGasLimit. Writes /run/smoke/message-gas.json and prints a table.
const fs = require("fs");
const { ethers, context, readJson, writeJson } = require("./lib");
const L = require("/contracts/script/relay/lib.js");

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

async function main() {
  const c = await context();
  const rows = [];
  const relay = readJson("/run/smoke/relay.json");
  for (const w of relay.withdrawals) {
    const kind = w.payload ? (w.payload.kind === "attestors" ? `receiveAttestors` : w.payload.kind === "record" ? "receiveRecord" : "receiveStatus") : w.bridge ? w.bridge.kind : "message";
    const fin = w.txs.finalize || w.txs.replay;
    const call = fin && w.message ? await targetCall(c, fin.hash, w.message.target) : null;
    let detail = "";
    if (w.payload && w.payload.kind === "attestors") detail = `${w.payload.attestors.length} attestor(s)`;
    if (w.bridge && w.bridge.kind === "bridge-erc20") detail = `${L.formatUnits(w.bridge.amount, 6)} USDvf → L1EDSD`;
    rows.push({
      by: "relayer", kind, detail, floor: w.message ? BigInt(w.message.minGasLimit) : null,
      targetGas: call ? call.gasUsed : null, proveGas: w.txs.prove ? BigInt(w.txs.prove.gasUsed) : null,
      finalizeGas: fin ? BigInt(fin.gasUsed) : null, finalizeLimit: fin && fin.gasLimit ? BigInt(fin.gasLimit) : null,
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
        floor: msg ? BigInt(msg.minGasLimit) : null, targetGas: call ? call.gasUsed : null,
        proveGas: prove ? BigInt(prove.gasUsed || 0) : null, finalizeGas: receipt ? receipt.gasUsed : null, finalizeLimit: null,
      });
    }
  }
  const f = (x) => (x === null || x === undefined ? "—" : Number(x).toLocaleString("en-US"));
  console.log(["by".padEnd(8), "message".padEnd(34), "detail".padEnd(26), "target gas".padStart(11), "floor".padStart(11), "used %".padStart(7), "prove".padStart(9), "finalize".padStart(10)].join(" "));
  for (const r of rows) {
    const pct = r.targetGas !== null && r.floor ? ((Number(r.targetGas) / Number(r.floor)) * 100).toFixed(1) : "—";
    console.log([r.by.padEnd(8), r.kind.padEnd(34), String(r.detail).padEnd(26), f(r.targetGas).padStart(11), f(r.floor).padStart(11), pct.padStart(7), f(r.proveGas).padStart(9), f(r.finalizeGas).padStart(10)].join(" "));
  }
  writeJson("/run/smoke/message-gas.json", rows);
}

main().catch((e) => { console.error(`message gas report failed: ${e.message}`); process.exit(1); });
