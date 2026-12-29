// REHEARSAL ONLY — proves that what smoke/safe-sheet.js prints is enough to execute a batch file
// through the Safe with ordinary transactions and no Safe application (the launch's way to sign
// on chain 7410): the throw-away owners send, byte for byte, the calldata of the sheet.
//   node safe-sheet-exec.js <batch file under /run> [approving roles, default SAFE_OWNER_2] [executing role, default SAFE_OWNER_1]
// 1. each approving owner sends the sheet's `approve` transaction (approveHash);
// 2. safe-sheet.js is expected to have been run again for the executor (scripts/safe-batch.sh
//    does): the sheet must then be `ready`; the executing owner sends its `execute` transaction;
// 3. ExecutionSuccess and the advanced nonce are required. With --approve-only it stops after 1.
// On the launch no owner key is on this machine and this script refuses to run.
const { ethers, context, readJson, send, SAFE_ABI } = require("./lib");

async function main() {
  const argv = process.argv.slice(2).filter((a) => a !== "--approve-only");
  const approveOnly = process.argv.includes("--approve-only");
  const [file, approvers = "SAFE_OWNER_2", executorRole = "SAFE_OWNER_1"] = argv;
  if (!file) throw new Error("usage: safe-sheet-exec.js <batch file> [approving roles] [executing role] [--approve-only]");
  const c = await context();
  if (c.launch) throw new Error("the launch has no owner keys on this machine: the owners send these transactions from their own wallets");
  const sheet = readJson(`${file}.sign.json`);
  const safe = new ethers.Contract(sheet.safe, SAFE_ABI, c.l2);
  if (approveOnly) {
    for (const role of approvers.split(",").map((r) => r.trim())) {
      await send(`${role} approves the Safe transaction hash ${sheet.safeTxHash}`, c.wallet(role, c.l2).sendTransaction({ to: sheet.approve.to, value: sheet.approve.value, data: sheet.approve.data }));
    }
    return;
  }
  if (!sheet.ready) throw new Error("the sheet is not ready: approvals are missing (run safe-sheet.js again after them)");
  if (c.address(executorRole).toLowerCase() !== sheet.executor.toLowerCase()) throw new Error(`the sheet was made for the executor ${sheet.executor}, not for ${executorRole}`);
  const nonce = await safe.nonce();
  const receipt = await send(`${executorRole} executes the sheet's execTransaction (Safe nonce ${nonce})`, c.wallet(executorRole, c.l2).sendTransaction({ to: sheet.execute.to, value: sheet.execute.value, data: sheet.execute.data }));
  const ok = receipt.logs.some((l) => l.address.toLowerCase() === sheet.safe.toLowerCase() && l.topics[0] === safe.interface.getEvent("ExecutionSuccess").topicHash);
  if (!ok) throw new Error("the Safe transaction did not succeed (no ExecutionSuccess)");
  if ((await safe.nonce()) !== nonce + 1n) throw new Error("the Safe nonce did not advance");
  console.log(`   ✓ executed without a Safe application: ExecutionSuccess in tx ${receipt.hash} (${receipt.gasUsed} gas)`);
}

main().catch((e) => { console.error(`\n✗ safe-sheet-exec failed: ${e.shortMessage || e.message}`); process.exit(1); });
