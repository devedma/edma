// L2 gas money for a role key of this machine (scripts/safe-batch.sh: the EDMA guardian, which
// sends pause() on L2 and has no L2 ETH otherwise). From EDMA_DEPLOYER's L2 balance, only when the
// role holds less than half the amount.   node l2-fund.js <ROLE> <ETH> [FROM ROLE]
const { ethers, context, send } = require("./lib");
(async () => {
  const [role, eth = "0.01", from = "EDMA_DEPLOYER"] = process.argv.slice(2);
  const c = await context();
  const to = c.address(role), want = ethers.parseEther(eth);
  if ((await c.l2.getBalance(to)) < want / 2n) await send(`L2 transfer ${eth} ETH ${from} → ${role}`, c.wallet(from, c.l2).sendTransaction({ to, value: want }));
  console.log(`   ${role} ${to}: ${ethers.formatEther(await c.l2.getBalance(to))} ETH on L2`);
})().catch((e) => { console.error(`l2-fund failed: ${e.shortMessage || e.message}`); process.exit(1); });
