// L2 gas of the EDMA deployment, from the transaction hashes in .run/edma/deploy.log: total, and
// the largest transaction against the 16,777,216 per-transaction cap of Karst (EIP-7825).
const fs = require("fs");
const { context, writeJson } = require("./lib");
(async () => {
  const c = await context();
  const hashes = [...new Set(fs.readFileSync("/run/edma/deploy.log", "utf8").match(/0x[0-9a-f]{64}(?=\))/g) || [])];
  let total = 0n, max = 0n, maxHash = "", n = 0, l1Fee = 0n, paid = 0n;
  for (const h of hashes) {
    const r = await c.l2.send("eth_getTransactionReceipt", [h]);
    if (!r) continue; // the PoVMirror deployment is an L1 transaction
    const g = BigInt(r.gasUsed); n++; total += g; if (g > max) { max = g; maxHash = h; }
    l1Fee += BigInt(r.l1Fee || 0); paid += g * BigInt(r.effectiveGasPrice) + BigInt(r.l1Fee || 0);
  }
  const out = { l2Transactions: n, totalGas: total, largestTxGas: max, largestTx: maxHash, perTxCap: 16777216, shareOfCap: Number(max * 10000n / 16777216n) / 100 + " %", l1DataFeeWei: l1Fee, paidWei: paid };
  writeJson("/run/edma/l2-deploy-gas.json", out);
  console.log(JSON.stringify(out, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
})().catch((e) => { console.error(e.message); process.exit(1); });
