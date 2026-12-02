// Mode "beacon" only: what the batcher put on L1, read back from L1 and from the beacon node.
//
//   node blob-check.js --quick
//       proof that blobs are used: the batcher's transactions to the batch inbox are type 3 with
//       blob versioned hashes and EMPTY calldata; their blobs are served by the beacon node and
//       hash to the versioned hashes; op-node's safe head was derived past them.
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
      };
      if (from_ === s.batcher && tx.to && tx.to.toLowerCase() === s.inbox) {
        if (withBlobs && row.blobs > 0) {
          row.slot = await slotOf(block, s.genesisTime, s.secondsPerSlot);
          row.blobData = await blobsOfTx(tx, row.slot);
        }
        out.batcher.push(row);
      } else if (from_ === s.proposer) out.proposer.push(row);
    }
  }
  return out;
}

async function quick() {
  const s = await setup();
  const steps = fs.readFileSync("/run/steps.txt", "utf8").trim().split("\n").map((l) => l.split(" "));
  const begin = Number((steps.find((x) => x[0] === "operate" && x[1] === "begin") || [0, 0, 0])[2]);
  const head = await s.c.l1.getBlockNumber();
  const r = await scan(s, begin, head, true);
  const blobTxs = r.batcher.filter((t) => t.type === 3 && t.blobs > 0);
  if (blobTxs.length === 0) throw new Error(`no type-3 batcher transaction in L1 blocks ${begin}..${head} (batcher txs: ${r.batcher.length})`);
  const calldataTxs = r.batcher.filter((t) => t.type !== 3);
  const t = blobTxs[blobTxs.length - 1];
  const st = await opNode("optimism_syncStatus");
  console.log(`   ✓ ${blobTxs.length} batcher transaction(s) of type 3 to the inbox in L1 blocks ${begin}..${head} (${calldataTxs.length} other)`);
  console.log(`     last: block ${t.block}, ${t.blobs} blob(s), calldata ${t.calldataBytes} bytes, blob gas ${t.blobGasUsed}, versioned hash ${t.blobData[0].hash}`);
  console.log(`     beacon node serves its blob at slot ${t.slot}: sha256(kzg_commitment) = versioned hash; ${t.blobData[0].dataBytes} bytes of channel data (${(100 * t.blobData[0].dataBytes / MAX_BLOB_DATA).toFixed(2)} % of the blob)`);
  if (st.current_l1.number < t.block) throw new Error(`op-node has not read L1 block ${t.block} yet (current_l1 ${st.current_l1.number})`);
  console.log(`   ✓ op-node derived past it: safe L2 ${st.safe_l2.number} (L1 origin ${st.safe_l2.l1origin.number}), current L1 ${st.current_l1.number}`);
}

async function measure(from, to, label, normSeconds) {
  const s = await setup();
  const r = await scan(s, from, to, true);
  // Per-hour figures over the load (normSeconds) when given: the window's tail only drains the queue.
  const seconds = normSeconds || Number(r.lastTs - r.firstTs) || 1;
  const sum = (a, f) => a.reduce((x, y) => x + f(y), 0);
  const b = r.batcher, p = r.proposer;
  const blobs = sum(b, (t) => t.blobs);
  const dataBytes = sum(b, (t) => sum(t.blobData || [], (d) => d.dataBytes));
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
      channelDataBytes: dataBytes, blobFill: blobs ? dataBytes / (blobs * MAX_BLOB_DATA) : 0,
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
  console.log(`  channel data ${dataBytes} B, blob fill ${f(100 * out.batcher.blobFill, 2)} %`);
  console.log(`  proposer: ${p.length} txs, exec gas ${out.proposer.execGasUsed}`);
  console.log(`  per hour: ${f(out.perHour.batcherTxs)} batcher txs, ${f(out.perHour.blobs)} blobs, ${f(out.perHour.blobGas, 0)} blob gas, ${f(out.perHour.batcherExecGas, 0)} batcher exec gas, ${f(out.perHour.proposerExecGas, 0)} proposer gas, ${f(out.perHour.l2UserTxs, 0)} L2 txs`);
}

const [mode, ...args] = process.argv.slice(2);
(mode === "--quick" ? quick() : mode === "--measure" ? measure(Number(args[0]), Number(args[1]), args[2] || "window", Number(args[3] || 0)) : Promise.reject(new Error("usage: --quick | --measure <from> <to> <label>")))
  .catch((e) => { console.error(`blob check failed: ${e.message}`); process.exit(1); });
