// Execute a Safe Transaction Builder batch FILE through the rehearsal's admin Safe, as the Safe
// interface would after "Load" in the Transaction Builder (scripts/safe-batch.sh):
//   node txbuilder-exec.js <batch file under /run> [owner roles, default SAFE_OWNER_1,SAFE_OWNER_2]
// 1. validates the file offline (packages/contracts/script/ops/lib/txbuilder.js: the app's import
//    rules and meta.checksum) for chain 7410 and the rehearsal's Safe;
// 2. takes its transactions as the app does (raw = to, value, data) and builds the Safe
//    transaction the Safe interface proposes for them (several: MultiSendCallOnly.multiSend by
//    DELEGATECALL; one: a plain CALL);
// 3. signs it with two owners (EIP-712, Safe v1.3.0) and executes it; requires ExecutionSuccess
//    and no failed inner call. Writes /run/safe-batch/<file name>.exec.json.
const fs = require("fs");
const path = require("path");
const { ethers, context, readJson, readEnvFile, writeJson, send, SAFE, SAFE_ABI, txbuilder, L2_CHAIN_ID } = require("./lib");

const SAFE_TX_TYPES = {
  SafeTx: [
    { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "data", type: "bytes" },
    { name: "operation", type: "uint8" }, { name: "safeTxGas", type: "uint256" }, { name: "baseGas", type: "uint256" },
    { name: "gasPrice", type: "uint256" }, { name: "gasToken", type: "address" }, { name: "refundReceiver", type: "address" },
    { name: "nonce", type: "uint256" },
  ],
};

async function main() {
  const [file, roles = "SAFE_OWNER_1,SAFE_OWNER_2"] = process.argv.slice(2);
  if (!file) throw new Error("usage: txbuilder-exec.js <batch file> [owner roles]");
  const c = await context();
  const safeAddr = readJson("/run/edma/prereq.json").safe;
  const tb = txbuilder();
  const text = fs.readFileSync(file, "utf8");
  const v = tb.assertValidBatchFile(text, { chainId: String(L2_CHAIN_ID), safe: safeAddr });
  const batch = JSON.parse(text);
  console.log(`   ✓ ${path.basename(file)}: valid Transaction Builder file — chain ${batch.chainId}, Safe ${batch.meta.createdFromSafeAddress}, ${batch.transactions.length} transaction(s), checksum ${v.checksum} recomputed = meta.checksum`);
  const raw = tb.rawTransactions(batch);
  const stx = tb.safeTransactionFor(raw, SAFE.multiSendCallOnly);
  console.log(`     Safe transaction: ${stx.operation === 1 ? "DELEGATECALL MultiSendCallOnly" : "CALL"} ${stx.to}, ${ethers.dataLength(stx.data)} bytes of data`);
  if (stx.operation === 1 && (await c.l2.getCode(stx.to)) === "0x") throw new Error(`no MultiSendCallOnly at ${stx.to}`);

  const safe = new ethers.Contract(safeAddr, SAFE_ABI, c.l2);
  const nonce = await safe.nonce();
  const keys = readEnvFile("/secrets/keys.env");
  const signers = roles.split(",").map((r) => new ethers.Wallet(keys[r.trim()]));
  const tx = { to: stx.to, value: stx.value, data: stx.data, operation: stx.operation, safeTxGas: 0n, baseGas: 0n, gasPrice: 0n, gasToken: ethers.ZeroAddress, refundReceiver: ethers.ZeroAddress, nonce };
  const domain = { chainId: L2_CHAIN_ID, verifyingContract: safeAddr };
  const sigs = [];
  for (const s of signers) sigs.push({ a: s.address.toLowerCase(), sig: await s.signTypedData(domain, SAFE_TX_TYPES, tx) });
  sigs.sort((x, y) => (x.a < y.a ? -1 : 1));
  const executor = c.wallet(roles.split(",")[0].trim(), c.l2);
  const receipt = await send(`Safe.execTransaction (nonce ${nonce}), signed by ${roles}`,
    safe.connect(executor).execTransaction(tx.to, tx.value, tx.data, tx.operation, 0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress, ethers.concat(sigs.map((s) => s.sig))));
  const topic = (n) => safe.interface.getEvent(n).topicHash;
  const ours = receipt.logs.filter((l) => l.address.toLowerCase() === safeAddr.toLowerCase());
  if (!ours.some((l) => l.topics[0] === topic("ExecutionSuccess"))) throw new Error("the Safe transaction did not succeed (no ExecutionSuccess)");
  if (Number(await safe.nonce()) !== Number(nonce) + 1) throw new Error("the Safe nonce did not advance");
  console.log(`   ✓ ExecutionSuccess in tx ${receipt.hash} (block ${receipt.blockNumber}, ${receipt.gasUsed} gas); Safe nonce ${nonce} → ${nonce + 1n}`);
  const out = { file, checksum: v.checksum, safe: safeAddr, operation: stx.operation, to: stx.to, tx: receipt.hash, block: receipt.blockNumber, gasUsed: receipt.gasUsed, nonce, transactions: raw };
  writeJson(`/run/safe-batch/${path.basename(file)}.exec.json`, out);
}

main().catch((e) => { console.error(`\n✗ txbuilder-exec failed: ${e.shortMessage || e.message}`); process.exit(1); });
