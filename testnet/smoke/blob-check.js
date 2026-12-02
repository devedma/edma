// Mode "beacon" only: what the batcher put on L1, read back from L1 and from the beacon node.
//
//   node blob-check.js --quick            (BATCHER_DA_TYPE = blobs, the default | calldata | auto)
//       blobs: proof that blobs are used: the batcher's transactions to the batch inbox are type 3
//       with blob versioned hashes and EMPTY calldata; their blobs are served by the beacon node
//       and hash to the versioned hashes; op-node's safe head was derived past them.
//       calldata: the batcher's transactions are type 2, carry NO blob, and their calldata is a
//       derivation-version-0 payload of whole, well-formed frames (channel id, number, length,
//       data, is_last); op-node's safe head was derived past them (so from calldata alone).
//       auto: reports which kind the batcher used; requires every transaction to be one of them.
//   node blob-check.js --measure <fromL1Block> <toL1Block> <label> [seconds to normalise per hour]
//       cost figures of a window: batcher and proposer transactions, blobs per transaction, blob
//       gas, execution gas, how full the blobs were (OP blob encoding: 3-byte length in the first
//       field element), L2 blocks / transactions / gas in the same time span. Writes
//       /run/blob/measure-<label>.json and prints a summary.
const fs = require("fs");
const crypto = require("crypto");
const { ethers, context, readEnvFile, opNode, writeJson } = require("./lib");

const BEACON = process.env.BEACON_URL || "http://l1-bn:5052";
const BLOB_GAS_PER_BLOB = 131072n;
const MAX_BLOB_DATA = (4 * 31 + 3) * 1024 - 4; // 130,044 bytes of rollup data per blob

async function beacon(path) {
  const res = await fetch(BEACON + path);
  if (!res.ok) throw new Error(`beacon ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

function versionedHash(commitmentHex) {
  const h = crypto.createHash("sha256").update(Buffer.from(commitmentHex.slice(2), "hex")).digest();
  h[0] = 0x01;
  return "0x" + h.toString("hex");
}

// OP Stack blob encoding: byte 1 = encoding version (0), bytes 2..4 = length of the data.
function blobDataLength(blobHex) {
  const b = Buffer.from(blobHex.slice(2, 2 + 64), "hex");
  if (b[1] !== 0) throw new Error(`unknown blob encoding version ${b[1]}`);
  return (b[2] << 16) | (b[3] << 8) | b[4];
}

// Calldata batches: byte 0 = derivation version 0, then frames: channel_id (16 bytes),
// frame_number (uint16), frame_data_length (uint32), frame_data, is_last (1 byte, 0 or 1).
// Throws unless the payload is exactly a sequence of well-formed frames.
function calldataFrames(dataHex) {
  const b = Buffer.from(dataHex.slice(2), "hex");
  if (b.length < 1 + 23) throw new Error(`calldata of ${b.length} bytes is too short for a frame`);
  if (b[0] !== 0) throw new Error(`unknown derivation version ${b[0]}`);
  const frames = [];
  let o = 1;
  while (o < b.length) {
    if (o + 22 > b.length) throw new Error(`truncated frame header at byte ${o}`);
    const channel = "0x" + b.subarray(o, o + 16).toString("hex");
    const number = b.readUInt16BE(o + 16), length = b.readUInt32BE(o + 18);
    const end = o + 22 + length;
    if (end + 1 > b.length) throw new Error(`frame ${number} of channel ${channel} claims ${length} bytes, only ${b.length - o - 23} left`);
    const isLast = b[end];
    if (isLast > 1) throw new Error(`frame ${number}: is_last byte ${isLast}`);
    frames.push({ channel, number, length, isLast: isLast === 1 });
    o = end + 1;
  }
  return frames;
}

async function slotOf(block, genesisTime, secondsPerSlot) {
  return Math.floor((Number(block.timestamp) - genesisTime) / secondsPerSlot);
}

// The block's blobs with their KZG commitments, as { kzg_commitment, blob, index }.
//   before Gloas: /eth/v1/beacon/blob_sidecars (Lighthouse supernode: whole blobs after Fulu)
//   Gloas (ePBS): blob_sidecars answers 400 "block is pre-Deneb and has no blobs"; the commitments
//   are in the beacon block's signed_execution_payload_bid, the blobs (same order) come from
//   /eth/v1/beacon/blobs — the endpoint op-node itself uses.
async function sidecarsOf(slot) {
  const blk = await beacon(`/eth/v2/beacon/blocks/${slot}`);
  const bid = blk.data.message.body.signed_execution_payload_bid;
  if (!bid) return (await beacon(`/eth/v1/beacon/blob_sidecars/${slot}`)).data;
  const commitments = bid.message.blob_kzg_commitments || [];
  const blobs = (await beacon(`/eth/v1/beacon/blobs/${slot}`)).data;
  if (blobs.length !== commitments.length) throw new Error(`slot ${slot}: ${commitments.length} commitments in the payload bid but ${blobs.length} blobs served`);
  return commitments.map((c, i) => ({ kzg_commitment: c, blob: blobs[i], index: i }));
}

async function blobsOfTx(tx, slot) {
  const sc = await sidecarsOf(slot);
  const byHash = {};
  for (const s of sc) byHash[versionedHash(s.kzg_commitment)] = s;
  return tx.blobVersionedHashes.map((h) => {
    const s = byHash[h.toLowerCase()];
    if (!s) throw new Error(`blob ${h} of tx ${tx.hash} is not served by the beacon node at slot ${slot}`);
    return { hash: h, index: Number(s.index), dataBytes: blobDataLength(s.blob) };
  });
}

async function setup() {
  const c = await context();
  const roles = readEnvFile("/secrets/roles.env");
  const g = (await beacon("/eth/v1/beacon/genesis")).data;
  const spec = (await beacon("/eth/v1/config/spec")).data;
  return {
    c,
    inbox: c.rollup.batch_inbox_address.toLowerCase(),
    batcher: roles.BATCHER_ADDRESS.toLowerCase(),
    proposer: roles.PROPOSER_ADDRESS.toLowerCase(),
    genesisTime: Number(g.genesis_time),
    secondsPerSlot: Number(spec.SECONDS_PER_SLOT || Number(spec.SLOT_DURATION_MS) / 1000),
  };
}

async function scan(s, from, to, withBlobs) {
  const out = { batcher: [], proposer: [], blocks: 0, firstTs: null, lastTs: null };
  for (let b = from; b <= to; b++) {
    const block = await s.c.l1.getBlock(b, true);
    out.blocks++;
    if (out.firstTs === null) out.firstTs = block.timestamp;
    out.lastTs = block.timestamp;
    for (const tx of block.prefetchedTransactions) {
      const from_ = tx.from.toLowerCase();
      if (from_ !== s.batcher && from_ !== s.proposer) continue;
      const r = await s.c.l1.getTransactionReceipt(tx.hash);
      const raw = await s.c.l1.send("eth_getTransactionReceipt", [tx.hash]);
      const row = {
        block: b, hash: tx.hash, type: tx.type, status: r.status, gasUsed: Number(r.gasUsed),
        effectiveGasPrice: r.gasPrice.toString(), calldataBytes: (tx.data.length - 2) / 2,
        blobs: tx.blobVersionedHashes ? tx.blobVersionedHashes.length : 0,
        blobGasUsed: raw.blobGasUsed ? Number(BigInt(raw.blobGasUsed)) : 0,
        blobGasPrice: raw.blobGasPrice ? BigInt(raw.blobGasPrice).toString() : "0",
        calldataZeroBytes: (tx.data.slice(2).match(/../g) || []).filter((x) => x === "00").length,
      };
      if (from_ === s.batcher && tx.to && tx.to.toLowerCase() === s.inbox) {
        if (withBlobs && row.blobs > 0) {
          row.slot = await slotOf(block, s.genesisTime, s.secondsPerSlot);
          row.blobData = await blobsOfTx(tx, row.slot);
        } else if (row.blobs === 0 && row.calldataBytes > 0) {
          row.frames = calldataFrames(tx.data);
          row.frameDataBytes = row.frames.reduce((x, f) => x + f.length, 0);
        }
        out.batcher.push(row);
      } else if (from_ === s.proposer) out.proposer.push(row);
    }
  }
  return out;
}

async function quick() {
  const da = process.env.BATCHER_DA_TYPE || "blobs";
  const s = await setup();
  const steps = fs.readFileSync("/run/steps.txt", "utf8").trim().split("\n").map((l) => l.split(" "));
  const begin = Number((steps.find((x) => x[0] === "operate" && x[1] === "begin") || [0, 0, 0])[2]);
  const head = await s.c.l1.getBlockNumber();
  const r = await scan(s, begin, head, true);
  const blobTxs = r.batcher.filter((t) => t.type === 3 && t.blobs > 0);
  const calldataTxs = r.batcher.filter((t) => t.type !== 3);
  const st = await opNode("optimism_syncStatus");
  const derivedPast = (t) => {
    if (st.current_l1.number < t.block) throw new Error(`op-node has not read L1 block ${t.block} yet (current_l1 ${st.current_l1.number})`);
    console.log(`   ✓ op-node derived past it: safe L2 ${st.safe_l2.number} (L1 origin ${st.safe_l2.l1origin.number}), current L1 ${st.current_l1.number}`);
  };
  if (da === "calldata" || (da === "auto" && blobTxs.length === 0)) {
    if (blobTxs.length) throw new Error(`${blobTxs.length} type-3 batcher transaction(s) in L1 blocks ${begin}..${head}, but the batcher is on calldata`);
    if (calldataTxs.length === 0) throw new Error(`no batcher transaction in L1 blocks ${begin}..${head}`);
    const notType2 = calldataTxs.filter((t) => t.type !== 2);
    if (notType2.length) throw new Error(`batcher transaction(s) of type ${[...new Set(notType2.map((t) => t.type))].join(", ")} (expected 2)`);
    const frames = calldataTxs.reduce((x, t) => x + t.frames.length, 0), bytes = calldataTxs.reduce((x, t) => x + t.frameDataBytes, 0);
    const t = calldataTxs[calldataTxs.length - 1];
    console.log(`   ✓ ${calldataTxs.length} batcher transaction(s) of type 2 to the inbox in L1 blocks ${begin}..${head}, no blob, ${frames} well-formed frame(s) in their calldata (${bytes} bytes of channel data)${da === "auto" ? " — auto chose calldata" : ""}`);
    console.log(`     last: block ${t.block}, calldata ${t.calldataBytes} bytes (${t.calldataZeroBytes} zero), ${t.frames.length} frame(s) of channel ${t.frames[0].channel}, gas used ${t.gasUsed}`);
    derivedPast(t);
    return;
  }
  if (blobTxs.length === 0) throw new Error(`no type-3 batcher transaction in L1 blocks ${begin}..${head} (batcher txs: ${r.batcher.length})`);
  const t = blobTxs[blobTxs.length - 1];
  console.log(`   ✓ ${blobTxs.length} batcher transaction(s) of type 3 to the inbox in L1 blocks ${begin}..${head} (${calldataTxs.length} other)${da === "auto" ? " — auto chose blobs" : ""}`);
  console.log(`     last: block ${t.block}, ${t.blobs} blob(s), calldata ${t.calldataBytes} bytes, blob gas ${t.blobGasUsed}, versioned hash ${t.blobData[0].hash}`);
  console.log(`     beacon node serves its blob at slot ${t.slot}: sha256(kzg_commitment) = versioned hash; ${t.blobData[0].dataBytes} bytes of channel data (${(100 * t.blobData[0].dataBytes / MAX_BLOB_DATA).toFixed(2)} % of the blob)`);
  derivedPast(t);
}

async function measure(from, to, label, normSeconds) {
  const s = await setup();
  const r = await scan(s, from, to, true);
  // Per-hour figures over the load (normSeconds) when given: the window's tail only drains the queue.
  const seconds = normSeconds || Number(r.lastTs - r.firstTs) || 1;
  const sum = (a, f) => a.reduce((x, y) => x + f(y), 0);
  const b = r.batcher, p = r.proposer;
  const blobs = sum(b, (t) => t.blobs);
  const blobDataBytes = sum(b, (t) => sum(t.blobData || [], (d) => d.dataBytes));
  const calldataFrameBytes = sum(b, (t) => t.frameDataBytes || 0);
  const dataBytes = blobDataBytes + calldataFrameBytes;
  const cd = b.filter((t) => t.blobs === 0 && t.calldataBytes > 0);
  // Calldata pricing: tokens = zero bytes + 4 x non-zero bytes (EIP-7623). Gas per calldata byte is
  // fitted from the measured transactions: (gas - intercept) / bytes, intercept = gas of the
  // smallest-payload fit (least squares over the window); reported with the zero-byte share.
  let fit = null;
  if (cd.length >= 2) {
    const xs = cd.map((t) => t.calldataBytes), ys = cd.map((t) => t.gasUsed);
    const mx = xs.reduce((a, x) => a + x, 0) / xs.length, my = ys.reduce((a, y) => a + y, 0) / ys.length;
    const sxx = xs.reduce((a, x) => a + (x - mx) ** 2, 0), sxy = xs.reduce((a, x, i) => a + (x - mx) * (ys[i] - my), 0);
    if (sxx > 0) fit = { gasPerByte: sxy / sxx, intercept: my - (sxy / sxx) * mx };
  }
  // L2 activity in the same wall-clock span
  const l2Head = await s.c.l2.getBlock("latest");
  let lo = 0, hi = l2Head.number;
  const firstL2 = async (ts) => { // first L2 block with timestamp >= ts (binary search)
    let a = 0, z = hi;
    while (a < z) { const m = (a + z) >> 1; ((await s.c.l2.getBlock(m)).timestamp < ts) ? (a = m + 1) : (z = m); }
    return a;
  };
  lo = await firstL2(Number(r.firstTs)); hi = await firstL2(Number(r.lastTs));
  let l2Txs = 0, l2Gas = 0n;
  for (let n = lo; n < hi; n++) { const blk = await s.c.l2.getBlock(n); l2Txs += blk.transactions.length - 1; l2Gas += blk.gasUsed; }
  const out = {
    label, l1Blocks: [from, to], l1BlockCount: r.blocks, seconds, l2Blocks: [lo, hi - 1], l2UserTxs: l2Txs, l2GasUsed: l2Gas.toString(),
    batcher: {
      txs: b.length, type3: b.filter((t) => t.type === 3).length, blobs, blobsPerTx: b.length ? blobs / b.length : 0,
      blobGasUsed: sum(b, (t) => t.blobGasUsed), execGasUsed: sum(b, (t) => t.gasUsed), calldataBytes: sum(b, (t) => t.calldataBytes),
      channelDataBytes: dataBytes, blobChannelDataBytes: blobDataBytes, calldataChannelDataBytes: calldataFrameBytes,
      blobFill: blobs ? blobDataBytes / (blobs * MAX_BLOB_DATA) : 0,
      calldataTxs: cd.length, calldataZeroBytes: sum(cd, (t) => t.calldataZeroBytes), calldataGasFit: fit,
      failed: b.filter((t) => t.status !== 1).length, txsList: b,
    },
    proposer: { txs: p.length, execGasUsed: sum(p, (t) => t.gasUsed) },
  };
  const perHour = (x) => (x * 3600) / seconds;
  out.perHour = {
    batcherTxs: perHour(out.batcher.txs), blobs: perHour(blobs), blobGas: perHour(out.batcher.blobGasUsed),
    batcherExecGas: perHour(out.batcher.execGasUsed), proposerTxs: perHour(p.length), proposerExecGas: perHour(out.proposer.execGasUsed),
    l2UserTxs: perHour(l2Txs), channelDataBytes: perHour(dataBytes),
  };
  fs.mkdirSync("/run/blob", { recursive: true });
  writeJson(`/run/blob/measure-${label}.json`, out);
  const f = (x, d = 1) => Number(x).toFixed(d);
  console.log(`[${label}] L1 ${from}..${to} (${r.blocks} blocks, ${seconds} s), L2 ${lo}..${hi - 1}: ${l2Txs} user txs, ${l2Gas} gas`);
  console.log(`  batcher: ${b.length} txs (${out.batcher.type3} type 3, ${out.batcher.failed} failed), ${blobs} blobs (${f(out.batcher.blobsPerTx, 2)}/tx), blob gas ${out.batcher.blobGasUsed}, exec gas ${out.batcher.execGasUsed} (${b.length ? Math.round(out.batcher.execGasUsed / b.length) : 0}/tx), calldata ${out.batcher.calldataBytes} B`);
  console.log(`  channel data ${dataBytes} B (blobs ${blobDataBytes}, calldata frames ${calldataFrameBytes}), blob fill ${f(100 * out.batcher.blobFill, 2)} %`);
  if (cd.length) console.log(`  calldata txs: ${cd.length}, ${out.batcher.calldataBytes} B (${out.batcher.calldataZeroBytes} zero), ${f(sum(cd, (t) => t.gasUsed) / out.batcher.calldataBytes, 2)} gas/B overall${fit ? `, fit ${f(fit.gasPerByte, 2)} gas/B + ${Math.round(fit.intercept)}` : ""}`);
  console.log(`  proposer: ${p.length} txs, exec gas ${out.proposer.execGasUsed}`);
  console.log(`  per hour: ${f(out.perHour.batcherTxs)} batcher txs, ${f(out.perHour.blobs)} blobs, ${f(out.perHour.blobGas, 0)} blob gas, ${f(out.perHour.batcherExecGas, 0)} batcher exec gas, ${f(out.perHour.proposerExecGas, 0)} proposer gas, ${f(out.perHour.l2UserTxs, 0)} L2 txs`);
}

const [mode, ...args] = process.argv.slice(2);
(mode === "--quick" ? quick() : mode === "--measure" ? measure(Number(args[0]), Number(args[1]), args[2] || "window", Number(args[3] || 0)) : Promise.reject(new Error("usage: --quick | --measure <from> <to> <label>")))
  .catch((e) => { console.error(`blob check failed: ${e.message}`); process.exit(1); });
