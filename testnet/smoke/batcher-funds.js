// scripts/beacon-failure.sh: drain the batcher's L1 balance (to the L1 deployer, leaving <dust> wei)
// or refill it from the L1 deployer.   node batcher-funds.js drain <dust wei> | refill <ETH> [ROLE, default BATCHER]
const { ethers, context } = require("./lib");
(async () => {
  const [mode, arg, role = "BATCHER"] = process.argv.slice(2);
  const c = await context();
  const batcher = c.wallet(role, c.l1), deployer = c.wallet("L1_DEPLOYER", c.l1);
  const addr = await batcher.getAddress();
  if (mode === "drain") {
    for (let i = 0; i < 20; i++) { // wait for the batcher's own pending transaction to clear
      if ((await c.l1.getTransactionCount(addr, "pending")) === (await c.l1.getTransactionCount(addr, "latest"))) break;
      await new Promise((r) => setTimeout(r, 2000));
    }
    const bal = await c.l1.getBalance(addr);
    const fee = await c.l1.getFeeData();
    const price = fee.maxFeePerGas;
    const value = bal - 21000n * price - BigInt(arg || "1000000000000");
    const tx = await batcher.sendTransaction({ to: await deployer.getAddress(), value, gasLimit: 21000, maxFeePerGas: price, maxPriorityFeePerGas: fee.maxPriorityFeePerGas });
    await tx.wait();
  } else {
    const tx = await deployer.sendTransaction({ to: addr, value: ethers.parseEther(arg || "1") });
    await tx.wait();
  }
  console.log(`   ${role.toLowerCase()} ${addr}: ${ethers.formatEther(await c.l1.getBalance(addr))} ETH`);
})().catch((e) => { console.error(`batcher-funds failed: ${e.shortMessage || e.message}`); process.exit(1); });
