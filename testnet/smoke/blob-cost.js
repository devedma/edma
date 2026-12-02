// Cost projection for the Sepolia testnet from the beacon-mode measurements.
// Inputs: /run/blob/measure-*.json (smoke/blob-check.js --measure), /run/sepolia-fees.json
// (scripts/sepolia-fees.sh). Output: tables on stdout and /run/blob/<COST_OUT, default cost>.json.
// Which measurement plays which part (labels of scripts/blob-measure.sh; defaults = README 8.2):
//   COST_QUIET_BLOBS (quiet-blobs-5)  COST_QUIET_CALLDATA (quiet-calldata-5)  COST_LOAD_BLOBS
//   (load-blobs-10)  COST_LOAD_BLOBS_F6 (load-blobs-30-f6)  COST_LOAD_CALLDATA (load-calldata-10)
// Overrides for an L1 whose rules differ from the measurement's (Amsterdam, README 8.0/8.2):
//   COST_BLOB_TX_EXEC_GAS  execution gas of one blob transaction (default: measured, or 21,000)
//   COST_PROPOSER_GAS      gas of one dispute game (default: measured in the quiet blob window)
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
const L = (k, d) => process.env[k] || d;
const q = m[L("COST_QUIET_BLOBS", "quiet-blobs-5")], qc = m[L("COST_QUIET_CALLDATA", "quiet-calldata-5")], lb = m[L("COST_LOAD_BLOBS", "load-blobs-10")],
  lf = m[L("COST_LOAD_BLOBS_F6", "load-blobs-30-f6")], lc = m[L("COST_LOAD_CALLDATA", "load-calldata-10")];
const blobTxExec = Number(process.env.COST_BLOB_TX_EXEC_GAS || 0) || (q ? per(q).execPerTx : 21000);
const proposerGasPerTx = Number(process.env.COST_PROPOSER_GAS || 0) || per(q || qc).proposerPerTx;
const proposerGasPerDay = 24 * proposerGasPerTx;
const bytesPerDay = 24 * (lb ? lb.perHour.channelDataBytes : 0);
const calldataGasPerByte = lc ? lc.batcher.execGasUsed / lc.batcher.calldataBytes : 40;
// A quiet calldata batch grows with the L2 blocks its channel spans (a few bytes each). With a
// second quiet calldata window at a longer channel (COST_QUIET_CALLDATA_LONG), calldata bytes per
// transaction are fitted linearly against L2 blocks per transaction and projected to Sepolia's
// 12 s L1 blocks (6 L2 blocks of 2 s per L1 block); without it, the measured transaction is used
// for every duration (an underestimate for long channels).
const qcl = m[process.env.COST_QUIET_CALLDATA_LONG || ""];
const l2PerTx = (j) => (j.l2Blocks[1] - j.l2Blocks[0] + 1) / j.batcher.txs;
let quietFit = null;
if (qc && qcl) {
  const x1 = l2PerTx(qc), y1 = per(qc).calldataPerTx, x2 = l2PerTx(qcl), y2 = per(qcl).calldataPerTx;
  const slope = (y2 - y1) / (x2 - x1), base = qc.batcher.calldataGasFit ? qc.batcher.calldataGasFit.intercept : 21000;
  const gpb = qc.batcher.calldataGasFit ? qc.batcher.calldataGasFit.gasPerByte : 40;
  quietFit = { bytesPerL2Block: slope, bytesAtZero: y1 - slope * x1, txBaseGas: base, gasPerByte: gpb, points: [[x1, y1], [x2, y2]] };
  console.log(`Quiet calldata: ${y1.toFixed(0)} B/tx over ${x1.toFixed(1)} L2 blocks, ${y2.toFixed(0)} B/tx over ${x2.toFixed(1)}: ${slope.toFixed(3)} B per L2 block + ${quietFit.bytesAtZero.toFixed(0)} B; gas = ${Math.round(base)} + ${gpb.toFixed(2)} x bytes`);
}
const quietCalldataGas = (mcd) => {
  if (!quietFit) return per(qc).execPerTx;
  const bytes = quietFit.bytesAtZero + quietFit.bytesPerL2Block * mcd * 6;
  return quietFit.txBaseGas + quietFit.gasPerByte * bytes;
};
const scen = [];
for (const mcd of [150, 300, 600, 1200]) {
  const txs = DAY_BLOCKS / mcd;
  if (q) scen.push({ name: `quiet, blobs, ${mcd} blocks`, txs, blobs: txs * per(q).blobsPerTx, execGas: txs * blobTxExec });
  scen.push({ name: `quiet, calldata, ${mcd} blocks`, txs, blobs: 0, execGas: txs * quietCalldataGas(mcd) });
}
if (lb) {
  const full = bytesPerDay / BLOB_BYTES;                                      // every blob full
  const at73 = bytesPerDay / (BLOB_BYTES * per(lf || lb).fill);               // fill measured with 6 frames, 30 blocks
  scen.push({ name: `loaded, blobs, full blobs, 6 per tx`, txs: full / 6, blobs: full, execGas: (full / 6) * blobTxExec });
  scen.push({ name: `loaded, blobs, fill ${(100 * per(lf || lb).fill).toFixed(0)} %, ${per(lf || lb).blobsPerTx.toFixed(1)} per tx`, txs: at73 / per(lf || lb).blobsPerTx, blobs: at73, execGas: (at73 / per(lf || lb).blobsPerTx) * blobTxExec });
  scen.push({ name: `loaded, calldata`, txs: bytesPerDay / 120000, blobs: 0, execGas: bytesPerDay * calldataGasPerByte });
}
console.log(`\nLoad of the loaded runs: ${Math.round(lb ? lb.perHour.l2UserTxs : 0)} L2 tx/h, ${Math.round(bytesPerDay / 24)} bytes of channel data per hour (${(bytesPerDay / 1e6).toFixed(1)} MB/day); calldata ${calldataGasPerByte.toFixed(2)} gas/byte`);
console.log(`Proposer, one game an hour: ${Math.round(proposerGasPerDay)} gas/day (${Math.round(proposerGasPerTx)} per game); blob transaction ${blobTxExec} exec gas`);
if (qc) console.log(`Quiet calldata transaction: ${Math.round(per(qc).execPerTx)} gas for ${Math.round(per(qc).calldataPerTx)} B of calldata${qc.batcher.calldataGasFit ? ` (fit ${qc.batcher.calldataGasFit.gasPerByte.toFixed(2)} gas/B + ${Math.round(qc.batcher.calldataGasFit.intercept)})` : ""}`);
console.log("\nBatcher ETH per day on Sepolia (rows: execution price, columns: blob base fee):");
for (const mcd of [150, 300, 600]) if (qc) console.log(`Quiet calldata transaction at ${mcd} Sepolia blocks: ${Math.round(quietCalldataGas(mcd))} gas`);
const out = { quietFit, readAt: fees && fees.readAt, sepolia: fees, proposerGasPerDay, bytesPerDay, calldataGasPerByte, scenarios: {} };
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
  // Break-even of the plan's cadence (150 blocks, 48 tx/day): blobs cost at least one blob a
  // transaction; calldata costs per byte. Calldata stays cheaper below this many bytes a day.
  const txs150 = DAY_BLOCKS / 150, cdBase = qc ? (qc.batcher.calldataGasFit ? qc.batcher.calldataGasFit.intercept : per(qc).execPerTx - calldataGasPerByte * per(qc).calldataPerTx) : 21000;
  const blobFloor = (bf) => txs150 * (blobTxExec * e + BLOB_GAS * bf);
  const breakEven = (bf) => (blobFloor(bf) - txs150 * cdBase * e) / (calldataGasPerByte * e);
  out.breakEven = { calldataGasPerByte, calldataTxBaseGas: cdBase, bytesPerDayMedian: breakEven(bfMed), bytesPerDayMax: breakEven(bfMax), blobFloorEthPerDayMedian: blobFloor(bfMed) };
  console.log(`Break-even at 150 blocks: blobs cost ≥ ${blobFloor(bfMed).toPrecision(3)} ETH/day (median blob fee); calldata (${calldataGasPerByte.toFixed(1)} gas/B, ${Math.round(cdBase)} gas/tx base) reaches that at ${Math.round(breakEven(bfMed))} B/day of channel data (${Math.round(breakEven(bfMax))} B/day at the max blob fee)`);
  // op-batcher's own `auto` rule (channel_config_provider.go, v1.19.0): blobs while
  //   blobCost(N full blobs)/(N x 130,044 B) <= calldataCost(one full 120,000 B frame)/120,001 B
  // i.e. it assumes full frames and full blobs, priced at ITS view of the execution price:
  // SuggestGasPriceCaps raises the base fee to --txmgr.min-basefee and the tip to
  // --txmgr.min-tip-cap (1 gwei each by default; seen in its log: base_fee=1,000,000,000 on an L1
  // whose base fee was a few wei). The blob base fee above which it would pick calldata:
  const N = 1, eAuto = Math.max(fees.now.baseFeeNextWei * 1e-18, 1e-9) + Math.max(fees.now.maxPriorityFeePerGasWei * 1e-18, 1e-9);
  const cdFull = (cdBase + 120001 * calldataGasPerByte) * eAuto;
  const bfAuto = ((cdFull / 120001) * BLOB_BYTES * N - blobTxExec * eAuto) / (BLOB_GAS * N);
  out.autoSwitch = { blobBaseFeeGwei: bfAuto * 1e9, batcherExecPriceGwei: eAuto * 1e9 };
  console.log(`op-batcher auto (target frames ${N}): picks blobs while the blob base fee is below ${(bfAuto * 1e9).toFixed(1)} gwei (its execution price ${(eAuto * 1e9).toFixed(3)} gwei) — at today's median ${(bfMed * 1e9).toFixed(2)} / max ${(bfMax * 1e9).toFixed(2)} gwei it picks ${bfMax < bfAuto ? "BLOBS" : bfMed < bfAuto ? "blobs (median) / calldata (max)" : "calldata"}`);
}
fs.writeFileSync(`/run/blob/${process.env.COST_OUT || "cost"}.json`, JSON.stringify(out, null, 2));
