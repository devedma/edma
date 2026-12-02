// Cost projection for the Sepolia testnet from the beacon-mode measurements (scripts/blob-cost.sh).
// Inputs: /run/blob/measure-*.json (smoke/blob-check.js --measure), /run/sepolia-fees.json
// (scripts/sepolia-fees.sh). Output: tables on stdout and /run/blob/cost.json.
//
// Model, per day of operation on Sepolia (12 s blocks, 7,200 blocks a day):
//   batcher  = txs/day x exec gas/tx x execution price  +  blobs/day x 131,072 x blob base fee
//   proposer = games/day x gas/game x execution price (bond 0 on type 5)
// A QUIET chain posts one transaction per channel, i.e. per max-channel-duration (L1 blocks): the
// measured exec gas and blobs per transaction carry over, the count is 7,200 / duration.
// A LOADED chain posts what its data needs: measured channel bytes per hour of L2 time, packed
// at the measured fill, but never fewer transactions than the quiet cadence.
const fs = require("fs");

const BLOB_GAS = 131072;
const BLOB_BYTES = 130044;
const DAY_BLOCKS = 7200;
const gwei = 1e-9;

const fees = fs.existsSync("/run/sepolia-fees.json") ? JSON.parse(fs.readFileSync("/run/sepolia-fees.json", "utf8")) : null;
const files = fs.readdirSync("/run/blob").filter((f) => /^measure-.*\.json$/.test(f));
const m = Object.fromEntries(files.map((f) => { const j = JSON.parse(fs.readFileSync(`/run/blob/${f}`, "utf8")); return [j.label, j]; }));
const runs = fs.existsSync("/run/blob/runs.txt") ? fs.readFileSync("/run/blob/runs.txt", "utf8").trim().split("\n") : [];
const setting = {};
for (const line of runs) { const kv = Object.fromEntries(line.split(" ").slice(1).map((x) => x.split("="))); setting[line.split(" ")[0]] = kv; }

const per = (j) => {
  const b = j.batcher;
  return {
    execPerTx: b.txs ? b.execGasUsed / b.txs : 0, blobsPerTx: b.txs ? b.blobs / b.txs : 0, fill: b.blobFill,
    calldataPerTx: b.txs ? b.calldataBytes / b.txs : 0, bytesPerHour: j.perHour.channelDataBytes,
    proposerPerTx: j.proposer.txs ? j.proposer.execGasUsed / j.proposer.txs : 0,
  };
};

// Measured table
console.log("Measured (beacon mode, 6 s L1 slots):");
console.log(["scenario", "da", "mcd", "frm", "L1 s", "L2 tx/h", "b.tx/h", "blobs/tx", "fill %", "exec/tx", "blobgas/h", "calldata B/tx", "chan B/h", "prop gas/tx"].join(" | "));
for (const [label, j] of Object.entries(m)) {
  const s = setting[label] || {}, p = per(j);
  console.log([label, s.da, s.mcd, s.frames, j.seconds, Math.round(j.perHour.l2UserTxs), j.perHour.batcherTxs.toFixed(1), p.blobsPerTx.toFixed(2),
    (100 * p.fill).toFixed(2), Math.round(p.execPerTx), Math.round(j.perHour.blobGas), Math.round(p.calldataPerTx), Math.round(p.bytesPerHour), Math.round(p.proposerPerTx)].join(" | "));
}

// Projection (see the header): quiet = one transaction per channel duration; loaded = data-driven.
const execPrices = [0.01, 0.1, 1, 10];                   // gwei, effective (base fee + tip)
const blobPrices = [0.001, 1, 3.54, 13.7, 100];          // gwei
const q = m["quiet-blobs-5"], qc = m["quiet-calldata-5"], lb = m["load-blobs-10"], lf = m["load-blobs-30-f6"], lc = m["load-calldata-10"];
const proposerGasPerTx = per(q).proposerPerTx;
const proposerGasPerDay = 24 * proposerGasPerTx;
const bytesPerDay = 24 * (lb ? lb.perHour.channelDataBytes : 0);
const calldataGasPerByte = lc ? lc.batcher.execGasUsed / lc.batcher.calldataBytes : 40;
const scen = [];
for (const mcd of [150, 300, 600, 1200]) {
  const txs = DAY_BLOCKS / mcd;
  scen.push({ name: `quiet, blobs, ${mcd} blocks`, txs, blobs: txs * per(q).blobsPerTx, execGas: txs * per(q).execPerTx });
  scen.push({ name: `quiet, calldata, ${mcd} blocks`, txs, blobs: 0, execGas: txs * per(qc).execPerTx });
}
if (lb) {
  const full = bytesPerDay / BLOB_BYTES;                                      // every blob full
  const at73 = bytesPerDay / (BLOB_BYTES * per(lf || lb).fill);               // fill measured with 6 frames, 30 blocks
  scen.push({ name: `loaded, blobs, full blobs, 6 per tx`, txs: full / 6, blobs: full, execGas: (full / 6) * 21000 });
  scen.push({ name: `loaded, blobs, fill ${(100 * per(lf || lb).fill).toFixed(0)} %, ${per(lf || lb).blobsPerTx.toFixed(1)} per tx`, txs: at73 / per(lf || lb).blobsPerTx, blobs: at73, execGas: (at73 / per(lf || lb).blobsPerTx) * 21000 });
  scen.push({ name: `loaded, calldata`, txs: bytesPerDay / 120000, blobs: 0, execGas: bytesPerDay * calldataGasPerByte });
}
console.log(`\nLoad of the loaded runs: ${Math.round(lb ? lb.perHour.l2UserTxs : 0)} L2 tx/h, ${Math.round(bytesPerDay / 24)} bytes of channel data per hour (${(bytesPerDay / 1e6).toFixed(1)} MB/day); calldata ${calldataGasPerByte.toFixed(2)} gas/byte`);
console.log(`Proposer, one game an hour: ${Math.round(proposerGasPerDay)} gas/day (${Math.round(proposerGasPerTx)} per game)`);
console.log("\nBatcher ETH per day on Sepolia (rows: execution price, columns: blob base fee):");
const out = { readAt: fees && fees.readAt, sepolia: fees, proposerGasPerDay, bytesPerDay, calldataGasPerByte, scenarios: {} };
for (const sc of scen) {
  const row = {};
  for (const e of execPrices) for (const bf of blobPrices) row[`${e}/${bf}`] = sc.execGas * e * gwei + sc.blobs * BLOB_GAS * bf * gwei;
  out.scenarios[sc.name] = { ...sc, ethPerDay: row };
  console.log(`${sc.name}: ${sc.txs.toFixed(1)} tx/day, ${sc.blobs.toFixed(1)} blobs/day, ${Math.round(sc.execGas)} exec gas/day`);
  console.log(`   | exec \\ blob | ${blobPrices.join(" | ")} |`);
  for (const e of execPrices) console.log(`   | ${e} | ` + blobPrices.map((bf) => row[`${e}/${bf}`].toPrecision(2)).join(" | ") + " |");
}
if (fees) {
  const e = fees.now.baseFeeNextWei * 1e-18 + 1e-9; // + op-batcher/op-proposer --txmgr.min-tip-cap default 1 gwei
  const bfMed = fees.blobBaseFeeWei.median * 1e-18, bfMax = fees.blobBaseFeeWei.max * 1e-18;
  console.log(`\nAt Sepolia's prices read ${fees.readAt} (blocks ${fees.oldestBlock}+${fees.blocks}): execution ${fees.now.baseFeeNextWei} wei base fee + 1 gwei minimum tip; blob base fee median ${(bfMed * 1e9).toFixed(2)} gwei, max ${(bfMax * 1e9).toFixed(2)} gwei`);
  console.log("| scenario | batcher ETH/day (median) | (max) | + proposer | days of 5.5 ETH (median) | (max) | days of the batcher's 1.0 ETH (median) |");
  out.atToday = {};
  const pr = proposerGasPerDay * e;
  for (const sc of scen) {
    const med = sc.execGas * e + sc.blobs * BLOB_GAS * bfMed, max = sc.execGas * e + sc.blobs * BLOB_GAS * bfMax;
    const r = { batcherMedian: med, batcherMax: max, proposer: pr, days55Median: 5.5 / (med + pr), days55Max: 5.5 / (max + pr), batcherDaysMedian: 1 / med };
    out.atToday[sc.name] = r;
    console.log(`| ${sc.name} | ${med.toPrecision(3)} | ${max.toPrecision(3)} | ${pr.toPrecision(2)} | ${r.days55Median.toFixed(0)} | ${r.days55Max.toFixed(0)} | ${r.batcherDaysMedian.toFixed(0)} |`);
  }
}
fs.writeFileSync("/run/blob/cost.json", JSON.stringify(out, null, 2));
