// How the owners sign a Safe Transaction Builder batch FILE on L2 chain 7410 WITHOUT a Safe
// application (no Safe app serves a new chain). Read-only: nothing is signed or sent here.
//   node safe-sheet.js <batch file under /run> [address of the owner who will execute]
// A Safe accepts, instead of a signature, an owner's on-chain approval of the transaction hash
// (Safe v1.3.0, approveHash / "pre-validated" signatures, v = 1). So with ordinary wallets
// (a hardware wallet behind any wallet that can send a transaction with data to chain 7410):
//   1. each approving owner sends ONE transaction to the Safe:  approveHash(<hash>);
//   2. one owner sends the execution:  execTransaction(…, signatures) — being the sender counts
//      as that owner's approval, so with a threshold of N, N−1 approvals and the executor suffice.
// This prints the hash, both calldata, and who has approved so far; scripts/06-handover.sh (and
// any later batch) runs it again to follow the approvals. What the file contains is validated
// first with the operator tools' module, as everywhere (import rules and checksum of the app);
// the Safe transaction is the one the Safe interface would propose for the file
// (lib/txbuilder.js: safeTransactionFor), so a Safe application, once one exists for the chain,
// produces the same hash for the same file and nonce.
// Writes <file>.sign.json next to the file. The hash depends on the Safe's nonce: when another
// Safe transaction is executed first, run this again and approve the new hash.
const fs = require("fs");
const { ethers, context, readJson, writeJson, SAFE, SAFE_ABI, txbuilder, L2_CHAIN_ID } = require("./lib");

const SAFE_SIGN_ABI = [
  ...SAFE_ABI,
  "function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)",
  "function approvedHashes(address owner, bytes32 hash) view returns (uint256)",
  "function approveHash(bytes32 hashToApprove)",
];
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

async function main() {
  const [file, executorArg] = process.argv.slice(2);
  if (!file) throw new Error("usage: safe-sheet.js <batch file> [executing owner]");
  const c = await context();
  const safeAddr = readJson("/run/edma/prereq.json").safe;
  const tb = txbuilder();
  const text = fs.readFileSync(file, "utf8");
  const v = tb.assertValidBatchFile(text, { chainId: String(L2_CHAIN_ID), safe: safeAddr });
  const raw = tb.rawTransactions(JSON.parse(text));
  const stx = tb.safeTransactionFor(raw, SAFE.multiSendCallOnly);
  if (stx.operation === 1 && (await c.l2.getCode(stx.to)) === "0x") throw new Error(`no MultiSendCallOnly at ${stx.to}`);

  const safe = new ethers.Contract(safeAddr, SAFE_SIGN_ABI, c.l2);
  const [nonce, owners, threshold] = [await safe.nonce(), [...(await safe.getOwners())], Number(await safe.getThreshold())];
  const args = [stx.to, stx.value, stx.data, stx.operation, 0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress];
  const hash = await safe.getTransactionHash(...args, nonce);
  const approved = [];
  for (const o of owners) if ((await safe.approvedHashes(o, hash)) !== 0n) approved.push(o);

  console.log(`   ${file.replace("/run/", ".run/")}: ${raw.length} transaction(s), checksum ${v.checksum}`);
  console.log(`   Safe ${safeAddr} on chain ${L2_CHAIN_ID}: ${threshold} of ${owners.length}, nonce ${nonce}`);
  console.log(`   Safe transaction: ${stx.operation === 1 ? "DELEGATECALL MultiSendCallOnly" : "CALL"} ${stx.to}, ${ethers.dataLength(stx.data)} bytes of data`);
  console.log(`   Safe transaction hash (what every owner approves): ${hash}`);
  for (const o of owners) console.log(`     ${approved.includes(o) ? "✓ approved    " : "· not approved"}  ${o}`);

  const approveData = safe.interface.encodeFunctionData("approveHash", [hash]);
  // The executor: the owner named, else the first owner who has not approved (else the first).
  if (executorArg && !owners.some((o) => same(o, executorArg))) throw new Error(`${executorArg} is not an owner of the Safe`);
  const executor = owners.find((o) => same(o, executorArg || "")) || owners.find((o) => !approved.includes(o)) || owners[0];
  // Exactly `threshold` pre-validated signatures, ordered by owner address: the executor and
  // the owners who have approved (r = owner, s = 0, v = 1).
  const counted = [executor, ...approved.filter((o) => !same(o, executor))].slice(0, threshold)
    .sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1));
  const signatures = ethers.concat(counted.map((o) => ethers.concat([ethers.zeroPadValue(o, 32), ethers.ZeroHash, "0x01"])));
  const ready = counted.length === threshold;
  const execData = ready ? safe.interface.encodeFunctionData("execTransaction", [...args, signatures]) : null;

  console.log(`\n   1. Approve — each owner, from the owner's own account, one transaction on chain ${L2_CHAIN_ID}:`);
  console.log(`        to    ${safeAddr}\n        value 0\n        data  ${approveData}`);
  console.log(`   2. Execute — the owner ${executor}, once ${threshold - 1} other owner(s) have approved:`);
  if (ready) console.log(`        to    ${safeAddr}\n        value 0\n        data  ${execData}\n      (counted: ${counted.join(", ")})`);
  else console.log(`        not yet: ${counted.length} of ${threshold} (the executor and ${approved.filter((o) => !same(o, executor)).length} approval(s)); run this again after the approvals`);

  const out = { file, checksum: v.checksum, chainId: L2_CHAIN_ID, safe: safeAddr, nonce, threshold, owners, approved, safeTxHash: hash,
    safeTransaction: { to: stx.to, value: stx.value, data: stx.data, operation: stx.operation },
    approve: { to: safeAddr, value: "0", data: approveData }, executor, ready, execute: ready ? { to: safeAddr, value: "0", data: execData, counted } : null };
  writeJson(`${file}.sign.json`, out);
  console.log(`   ✓ wrote ${file.replace("/run/", ".run/")}.sign.json`);
}

main().catch((e) => { console.error(`\n✗ safe-sheet failed: ${e.shortMessage || e.message}`); process.exit(1); });
