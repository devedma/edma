// Step 7 S — the dearest status message: a status that reaches the mirror BEFORE its record
// (PoVMirror.receiveStatus then writes the record's meta slot fresh, the worst case of
// PoVExporter.MIN_STATUS_GAS_LIMIT; decision D-27). The energy record of smoke-energy.js was
// never exported: it is exported now (record, then status), and scripts/07-smoke.sh relays ONLY
// the status message, at the floor (relay.js --finalize-gas floor). The record message stays
// unrelayed on purpose. Writes /run/smoke/status-first.json.
const { ethers, context, send, readJson, writeJson } = require("./lib");

const EXPORTER = [
  "function exportRecord(bytes32 recordId, uint32 minGasLimit) returns (uint64 nonce)",
  "function exportStatus(bytes32 recordId, uint32 minGasLimit) returns (uint64 nonce)",
  "function exportCount(bytes32 recordId) view returns (uint64)",
  "function MIN_RECORD_GAS_LIMIT() view returns (uint32)",
  "function MIN_STATUS_GAS_LIMIT() view returns (uint32)",
];
const MIRROR = ["function isKnown(bytes32) view returns (bool)", "function lastNonce(bytes32) view returns (uint64)"];

async function main() {
  const c = await context();
  const d = readJson("/run/edma/addresses.json");
  const energy = readJson("/run/smoke/energy.json");
  const recordId = energy.meterWindow.recordId;
  const exporter = new ethers.Contract(d.contracts.PoVExporter, EXPORTER, c.wallet("EDMA_OPERATOR", c.l2));
  const mirror = new ethers.Contract(d.export.mirror, MIRROR, c.l1);
  if ((await exporter.exportCount(recordId)) !== 0n) throw new Error(`record ${recordId} was exported before: pick a record L1 has never seen`);
  if (await mirror.isKnown(recordId)) throw new Error(`record ${recordId} is already on L1`);

  console.log(`[S] Status before its record: the meter-window record ${recordId} (never exported)`);
  const r1 = await send("exportRecord (left unrelayed)", exporter.exportRecord(recordId, await exporter.MIN_RECORD_GAS_LIMIT()));
  const statusGas = await exporter.MIN_STATUS_GAS_LIMIT();
  const r2 = await send(`exportStatus at the floor (${statusGas})`, exporter.exportStatus(recordId, statusGas));
  writeJson("/run/smoke/status-first.json", {
    recordId, exportRecordTx: r1.hash, exportStatusTx: r2.hash, statusGasLimit: statusGas, l2Block: r2.blockNumber,
  });
  console.log(`     → relay ${r2.hash} alone (07-smoke.sh), at the floor`);
}

main().catch((e) => { console.error(`status-first failed: ${e.message}`); process.exit(1); });
