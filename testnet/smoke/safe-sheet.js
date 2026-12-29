// How the owners sign a Safe Transaction Builder batch on chain 7410 (scripts/safe-sheet.sh).
// The hosted Safe interface does not know this chain, and the Safe needs no interface: each owner
// sends one ordinary L2 transaction from their own wallet.
//   · owners who only agree send   Safe.approveHash(hash);
//   · the last one sends           Safe.execTransaction(…), which counts its sender as agreed.
// No key and no signature reaches this machine. The hash is computed here (EIP-712) and by the Safe
// itself (getTransactionHash); both must be equal.
//   node safe-sheet.js <batch file> [--rehearse <seconds to jump>]
// Writes <batch file>.sign.json. --rehearse (a dry run: L2 = an anvil fork) sends exactly the
// printed transactions as the owners would, after moving the fork's clock, and requires success.
const fs = require("fs");
const { ethers, context, SAFE, SAFE_ABI, SAFE_TX_TYPES, safeTransaction, execArgs, readJson, writeJson, txbuilder, waitFor, L2_CHAIN_ID } = require("./lib");

const lower = (a) => a.toLowerCase();
/// Each call of the batch in words, from the ABIs that step 05 kept (run/edma/artifacts) and the
/// names of addresses.json; what they do not explain is said to be unknown.
function explain(calls) {
  let abis = {}, names = {};
  try {
    const { loadAbis } = require("/contracts/script/ops/lib/core.js");
    abis = loadAbis({ abiDir: "/run/edma/artifacts" });
    names = Object.fromEntries(Object.entries(readJson("/run/edma/addresses.json").contracts).map(([n, a]) => [lower(a), n === "EDM" ? "L2EDM" : n]));
  } catch (e) { console.error(`     ! the calls are shown undecoded: ${e.message}`); }
  const { decodeSafeBatch } = require("/contracts/script/ops/lib/calls.js");
  return calls.map((c) => {
    try { const [d] = decodeSafeBatch({ transactions: [c] }, abis, names); return `${d.contract} ${d.to}  ${d.fn}(${d.args.map((a) => JSON.stringify(a)).join(", ")})`; }
    catch (_) { return `NOT KNOWN ${c.to}  data ${c.data}  — do not sign before you know what it does`; }
  });
}
/// Safe's signature of an owner who approved on-chain or is the sender: r = owner, s = 0, v = 1;
/// ordered by owner address.
const preApproved = (owners) => ethers.concat([...owners].sort((a, b) => (lower(a) < lower(b) ? -1 : 1))
  .map((o) => ethers.concat([ethers.zeroPadValue(o, 32), ethers.ZeroHash, "0x01"])));

async function sheetOf(c, file, safeAddr) {
  const text = fs.readFileSync(file, "utf8");
  const tb = txbuilder();
  const { checksum } = tb.assertValidBatchFile(text, { chainId: String(L2_CHAIN_ID), safe: safeAddr });
  const calls = tb.rawTransactions(JSON.parse(text));
  const safe = new ethers.Contract(safeAddr, SAFE_ABI, c.l2);
  const [owners, threshold, nonce] = [[...(await safe.getOwners())], Number(await safe.getThreshold()), await safe.nonce()];
  const tx = safeTransaction(calls, nonce);
  if (tx.operation === 1 && (await c.l2.getCode(SAFE.multiSendCallOnly)) === "0x") throw new Error(`no MultiSendCallOnly at ${SAFE.multiSendCallOnly}`);
  const hash = ethers.TypedDataEncoder.hash({ chainId: L2_CHAIN_ID, verifyingContract: safeAddr }, SAFE_TX_TYPES, tx);
  const onChain = await safe.getTransactionHash(...execArgs(tx, nonce));
  if (hash !== onChain) throw new Error(`the Safe computes ${onChain} for this transaction, not ${hash}`);

  const approved = [];
  for (const o of owners) if ((await safe.approvedHashes(o, hash)) !== 0n) approved.push(o);
  // The approvals still needed, then who executes: the first owners in order take part.
  const waiting = owners.filter((o) => !approved.includes(o));
  const missing = Math.max(0, threshold - approved.length);
  const taking = [...approved, ...waiting.slice(0, missing)].slice(0, threshold);
  const executor = missing ? waiting[missing - 1] : owners[0];
  const step = (from, what, fn, args) => ({ from, what, to: safeAddr, value: "0", chainId: L2_CHAIN_ID, data: safe.interface.encodeFunctionData(fn, args) });
  const transactions = [
    ...waiting.slice(0, Math.max(0, missing - 1)).map((o) => step(o, "approveHash", "approveHash", [hash])),
    step(executor, "execTransaction", "execTransaction", execArgs(tx, preApproved(taking))),
  ];
  return { batch: file, checksum, safe: safeAddr, chainId: L2_CHAIN_ID, nonce: nonce.toString(), safeTxHash: hash, threshold, owners, approved, calls, explained: explain(calls), transactions };
}

function print(s) {
  console.log(`   Safe ${s.safe}, chain ${s.chainId}, nonce ${s.nonce}, ${s.threshold}-of-${s.owners.length}; safeTxHash ${s.safeTxHash}`);
  console.log(`   ${s.calls.length} call(s) of ${s.batch.replace("/run/", "run/")}, already approved by: ${s.approved.join(", ") || "nobody"}`);
  s.explained.forEach((x, i) => console.log(`      ${i + 1}) ${x}`));
  s.transactions.forEach((t, i) => {
    console.log(`\n   ${i + 1}. ${t.what}: FROM the wallet ${t.from} on chain ${t.chainId}\n      to     ${t.to}\n      value  0\n      data   ${t.data}`);
  });
}

async function rehearse(c, s, seconds) {
  const rpc = (m, p = []) => c.l2.send(m, p);
  if (seconds > 0) { await rpc("evm_increaseTime", [seconds]); await rpc("anvil_mine", ["0x1"]); }
  const topic = new ethers.Interface(SAFE_ABI).getEvent("ExecutionSuccess").topicHash;
  let receipt;
  for (const t of s.transactions) {
    await rpc("anvil_impersonateAccount", [t.from]); // the owner's own balance pays, as it will
    const hash = await rpc("eth_sendTransaction", [{ from: t.from, to: t.to, data: t.data }]);
    // Polled: the fork mines at once and then no further block, which ethers' waitForTransaction can miss.
    receipt = await waitFor(`${t.what} on the fork`, () => c.l2.getTransactionReceipt(hash), { timeout: 60, every: 1 });
    if (receipt.status !== 1) throw new Error(`${t.what} from ${t.from} reverted on the fork`);
    console.log(`     ✓ on the fork: ${t.what} from ${t.from} (gas ${receipt.gasUsed})`);
  }
  if (!receipt.logs.some((l) => l.topics[0] === topic && lower(l.address) === lower(s.safe))) throw new Error("the Safe did not execute the batch (no ExecutionSuccess)");
}

async function main() {
  const [file, flag, seconds] = process.argv.slice(2);
  if (!file || (flag && (flag !== "--rehearse" || !process.env.EDMA_DRY_RUN))) throw new Error("usage: safe-sheet.js <batch file> [--rehearse <seconds>] (--rehearse in a dry run only)");
  const c = await context();
  const sheet = await sheetOf(c, file, readJson("/run/edma/prereq.json").safe);
  writeJson(`${file}.sign.json`, sheet);
  if (flag) await rehearse(c, sheet, Number(seconds || 0));
  else print(sheet);
}

main().catch((e) => { console.error(`\n✗ safe-sheet failed: ${e.shortMessage || e.message}`); process.exit(1); });
