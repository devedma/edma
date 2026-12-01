// L1 gas of the rehearsal, measured from the L1 chain itself: every transaction between the first
// and the last recorded step, grouped by sender role and (for op-deployer) by step.
// Writes /run/gas-report.json and prints a table with the cost at a few gas prices.
const fs = require("fs");
const { ethers, context, readEnvFile, writeJson } = require("./lib");

async function main() {
  const c = await context();
  const roles = readEnvFile("/secrets/roles.env");
  const roleOf = {};
  for (const [k, v] of Object.entries(roles)) roleOf[v.toLowerCase()] = k.replace(/_ADDRESS$/, "");
  const steps = {};
  for (const line of fs.readFileSync("/run/steps.txt", "utf8").trim().split("\n")) {
    const [name, edge, block] = line.split(" ");
    steps[name] = steps[name] || {};
    steps[name][edge] = Number(block); // a repeated step keeps its last range
  }
  const first = Math.min(...Object.values(steps).map((s) => s.begin));
  const head = await c.l1.getBlockNumber();
  const stepOf = (block) => {
    let found = "other";
    for (const [name, s] of Object.entries(steps)) if (block > s.begin && block <= (s.end ?? head)) found = name;
    return found;
  };
  const rows = {};
  const add = (key, gas, price) => {
    const r = (rows[key] = rows[key] || { txs: 0, gas: 0n, paidWei: 0n, maxTxGas: 0n });
    r.txs++; r.gas += gas; r.paidWei += gas * price; if (gas > r.maxTxGas) r.maxTxGas = gas;
  };
  for (let b = first; b <= head; b++) {
    const receipts = await c.l1.send("eth_getBlockReceipts", [ethers.toQuantity(b)]);
    for (const r of receipts || []) {
      const role = roleOf[r.from.toLowerCase()];
      if (!role) continue; // in fork mode the L1 carries other people's transactions
      const gas = BigInt(r.gasUsed), price = BigInt(r.effectiveGasPrice);
      const key = role === "L1_DEPLOYER" || role === "EDMA_DEPLOYER" || role === "RELAYER" || role === "TEST_USER" ? `${role} / ${stepOf(b)}` : role;
      add(key, gas, price);
    }
  }
  const prices = [["0.001 gwei", 10n ** 6n], ["0.1 gwei", 10n ** 8n], ["1 gwei", 10n ** 9n], ["10 gwei", 10n ** 10n], ["50 gwei", 5n * 10n ** 10n]];
  const eth = (wei) => Number(ethers.formatEther(wei)).toFixed(6);
  console.log(`L1 blocks ${first}..${head} (chain ${c.l1ChainId})`);
  console.log(["sender / step".padEnd(46), "txs".padStart(5), "gas".padStart(12), "largest tx".padStart(11), ...prices.map((p) => p[0].padStart(11)), "paid here".padStart(11)].join(" "));
  const out = { l1ChainId: c.l1ChainId, fromBlock: first, toBlock: head, rows: {} };
  let deployGas = 0n;
  for (const [key, r] of Object.entries(rows).sort()) {
    console.log([key.padEnd(46), String(r.txs).padStart(5), String(r.gas).padStart(12), String(r.maxTxGas).padStart(11), ...prices.map((p) => eth(r.gas * p[1]).padStart(11)), eth(r.paidWei).padStart(11)].join(" "));
    out.rows[key] = { txs: r.txs, gas: r.gas, largestTxGas: r.maxTxGas, paidWeiInRehearsal: r.paidWei, avgGasPerTx: r.gas / BigInt(r.txs) };
    if (key.startsWith("L1_DEPLOYER")) deployGas += r.gas;
  }
  console.log(["op-deployer total (bootstrap + apply)".padEnd(46), "".padStart(5), String(deployGas).padStart(12), "".padStart(11), ...prices.map((p) => eth(deployGas * p[1]).padStart(11))].join(" "));
  out.opDeployerTotalGas = deployGas;
  // Operating cadence, for the weekly projection in the README.
  const span = (steps.operate ? head - steps.operate.begin : 0);
  for (const role of ["BATCHER", "PROPOSER"]) {
    if (rows[role]) console.log(`${role}: ${rows[role].txs} txs in ${span} L1 blocks, average ${rows[role].gas / BigInt(rows[role].txs)} gas per tx`);
  }
  writeJson("/run/gas-report.json", out);
}
main().catch((e) => { console.error(`gas report failed: ${e.message}`); process.exit(1); });
