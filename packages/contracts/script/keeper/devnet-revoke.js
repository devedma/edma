#!/usr/bin/env node
// Devnet helper for trying the keeper end to end: revoke ONE exported record on L2 as its
// application owner, then watch the L1 mirror until the revocation is effective there, and
// print the timings. It sends exactly one transaction (PoVGate.revoke) and nothing on L1: what
// happens after the revocation is the keeper's work, which is the point of the exercise.
//
//   node devnet-revoke.js --list                 exported records and where they stand (read-only)
//   node devnet-revoke.js <recordId> [--reason <text>] [--timeout <seconds>] [--out <file.json>]
//
// Local devnet only (L2 chain 741, L1 chain 900): the owner key defaults to account 0 of the
// public test mnemonic, the application owner of the devnet deployment. EDMA_REVOKER_KEY
// overrides it. It refuses any other chain.
"use strict";

const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const RL = require(path.join(process.env.EDMA_RELAY_DIR || path.join(__dirname, "..", "relay"), "lib.js"));

const MNEMONIC = "test test test test test test test test test test test junk";
const GATE_ABI = [
  ...RL.GATE_ABI,
  "function revoke(bytes32 recordId, string reason)",
  "function registry() view returns (address)",
  "event RecordRevoked(bytes32 indexed recordId, bytes32 indexed appId, bytes32 indexed subject, string reason, address by)",
];
const REGISTRY_ABI = ["function applicationOwner(bytes32) view returns (address)", "function networkAdmin() view returns (address)"];
const EXPORTER_ABI = [...RL.EXPORTER_ABI, "function isStatusStale(bytes32) view returns (bool)"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const iso = (t) => new Date(t * 1000).toISOString();

async function main() {
  const argv = process.argv.slice(2);
  const o = { reason: "keeper live test", timeout: 900 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--list") o.list = true;
    else if (argv[i] === "--reason") o.reason = argv[++i];
    else if (argv[i] === "--timeout") o.timeout = Number(argv[++i]);
    else if (argv[i] === "--out") o.out = argv[++i];
    else if (ethers.isHexString(argv[i], 32)) o.recordId = argv[i];
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  if (!o.list && !o.recordId) throw new Error("give a record id, or --list");

  const l1 = new ethers.JsonRpcProvider(process.env.EDMA_L1_RPC_URL || "http://l1:8545");
  const l2 = new ethers.JsonRpcProvider(process.env.EDMA_L2_RPC_URL || "http://l2:8545");
  const [c1, c2] = [(await l1.getNetwork()).chainId, (await l2.getNetwork()).chainId];
  if (c1 !== 900n || c2 !== 741n) throw new Error(`this helper is for the local devnet only (L1 900, L2 741), not L1 ${c1}, L2 ${c2}`);
  const dep = JSON.parse(fs.readFileSync(process.env.EDMA_ADDRESSES || "/deployments/devnet/addresses.json", "utf8"));
  const gate = new ethers.Contract(dep.contracts.PoVGate, GATE_ABI, l2);
  const exporter = new ethers.Contract(dep.export.exporter, EXPORTER_ABI, l2);
  const mirror = new ethers.Contract(dep.export.mirror, RL.MIRROR_ABI, l1);
  const registry = new ethers.Contract(await gate.registry(), REGISTRY_ABI, l2);

  if (o.list) {
    const logs = await exporter.queryFilter(exporter.filters.RecordExported(), dep.blockNumber || 0);
    for (const id of [...new Set(logs.map((l) => l.args.recordId))]) {
      const rec = await gate.getRecord(id);
      console.log(
        `${id}  gate ${RL.RECORD_STATUS[Number(rec.status)]}  last sent ${RL.RECORD_STATUS[Number(await exporter.lastExportedStatus(id))]}` +
          `  mirror ${RL.RECORD_STATUS[Number(await mirror.statusOf(id))]}  app owner ${await registry.applicationOwner(rec.appId)}`
      );
    }
    return;
  }

  const rec = await gate.getRecord(o.recordId);
  if (Number(rec.status) !== 1) throw new Error(`record ${o.recordId} is ${RL.RECORD_STATUS[Number(rec.status)]} on the gate, not VALID`);
  if ((await exporter.exportCount(o.recordId)) === 0n) throw new Error("the record was never exported: there is nothing for a keeper to carry");
  if (!(await mirror.isValid(o.recordId))) throw new Error("the record is not VALID on the L1 mirror: pick one that is");
  const owner = await registry.applicationOwner(rec.appId);
  const key = process.env.EDMA_REVOKER_KEY;
  const signer = key ? new ethers.Wallet(key, l2) : ethers.HDNodeWallet.fromPhrase(MNEMONIC, undefined, "m/44'/60'/0'/0/0").connect(l2);
  if (signer.address !== owner) throw new Error(`the application owner of ${rec.appId} is ${owner}, the key at hand is ${signer.address}`);

  const wallStart = Date.now();
  const tx = await gate.connect(signer).revoke(o.recordId, o.reason);
  const receipt = await tx.wait();
  const block = await l2.getBlock(receipt.blockNumber);
  console.log(`revoked ${o.recordId} on L2 as ${owner}`);
  console.log(`  tx ${receipt.hash}  L2 block ${receipt.blockNumber}  ${iso(block.timestamp)}  gas ${receipt.gasUsed}`);
  console.log(`  exporter.isStatusStale = ${await exporter.isStatusStale(o.recordId)}; mirror.isValid on L1 = ${await mirror.isValid(o.recordId)}`);
  console.log("watching the L1 mirror (this helper sends nothing more) …");

  const result = { recordId: o.recordId, revokeTx: receipt.hash, l2Block: receipt.blockNumber, l2Time: block.timestamp, minedWallMs: Date.now() };
  let staleCleared = null;
  for (;;) {
    if (!staleCleared && !(await exporter.isStatusStale(o.recordId))) {
      staleCleared = Date.now();
      result.statusExportedAfterSeconds = (staleCleared - result.minedWallMs) / 1000;
      console.log(`  +${result.statusExportedAfterSeconds.toFixed(1)} s  the status was exported on L2 (isStatusStale = false, exportCount ${await exporter.exportCount(o.recordId)})`);
    }
    if (!(await mirror.isValid(o.recordId))) break;
    if (Date.now() - wallStart > o.timeout * 1000) throw new Error(`mirror.isValid is still true after ${o.timeout} s`);
    await sleep(1000);
  }
  result.invalidSeenWallMs = Date.now();
  // The L1 block in which the mirror changed, from its event.
  const latest = await l1.getBlockNumber();
  const events = await mirror.queryFilter(mirror.filters.StatusMirrored(o.recordId), Math.max(0, latest - 500), latest);
  const ev = events[events.length - 1];
  if (ev) {
    const b = await l1.getBlock(ev.blockNumber);
    const r = await l1.getTransactionReceipt(ev.transactionHash);
    Object.assign(result, { l1Tx: ev.transactionHash, l1Block: ev.blockNumber, l1Time: b.timestamp, l1TxGasUsed: r.gasUsed.toString(), l1TxFrom: r.from });
  }
  result.secondsWallClock = (result.invalidSeenWallMs - result.minedWallMs) / 1000;
  result.secondsBlockTime = result.l1Time ? result.l1Time - result.l2Time : null;
  result.mirrorStatus = RL.RECORD_STATUS[Number(await mirror.statusOf(o.recordId))];
  result.mirrorLastNonce = (await mirror.lastNonce(o.recordId)).toString();
  console.log(`mirror.isValid(${o.recordId}) == false on L1`);
  console.log(`  ${result.secondsWallClock.toFixed(1)} s of wall clock after the revocation was mined (polled every second)`);
  if (ev) console.log(`  L1 tx ${result.l1Tx} from ${result.l1TxFrom}, block ${result.l1Block} at ${iso(result.l1Time)}: ${result.secondsBlockTime} s after the L2 block of the revocation (block timestamps)`);
  console.log(`  mirror status ${result.mirrorStatus}, lastNonce ${result.mirrorLastNonce}`);
  if (o.out) fs.writeFileSync(o.out, JSON.stringify(result, null, 2) + "\n");
}

main().catch((e) => {
  console.error(`✗ ${String((e && (e.shortMessage || e.message)) || e).split("\n")[0]}`);
  process.exit(1);
});
