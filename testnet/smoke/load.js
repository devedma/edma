// Load generator for the blob cost measurement (mode "beacon"; works in any mode).
//   node load.js <seconds> <tx per second> [payload bytes, default 0]
// Funds 8 throw-away wallets on L2 (one L1→L2 deposit from L1_DEPLOYER, then L2 transfers), and
// sends a steady stream of transactions round-robin: plain ETH transfers to fresh addresses and,
// when a payload is set, calls with that many bytes of random (incompressible) calldata to an EOA —
// a stand-in for EDMA calls, whose signatures and hashes do not compress either.
// Prints sent / mined counts; writes /run/blob/load-<start>.json.
const { ethers, context, send, sleep, waitFor, writeJson } = require("./lib");

async function main() {
  const [seconds = 600, rate = 2, payload = 0] = process.argv.slice(2).map(Number);
  const c = await context();
  const n = 8;
  const wallets = Array.from({ length: n }, () => ethers.Wallet.createRandom().connect(c.l2));
  const funder = ethers.Wallet.createRandom().connect(c.l2);
  const need = ethers.parseEther("1");
  console.log(`[load] ${seconds} s at ${rate} tx/s, payload ${payload} B, ${n} wallets`);
  // one deposit L1 → L2 for the funder (plain ETH transfer to the L1StandardBridge proxy)
  const l1 = c.wallet("L1_DEPLOYER", c.l1);
  const bridge = c.l1Addresses.L1StandardBridgeProxy;
  const dep = await l1.sendTransaction({ to: bridge, value: need * BigInt(n + 1), gasLimit: 1_000_000 });
  await dep.wait();
  const l1from = await l1.getAddress();
  // A plain transfer to the bridge credits the same address on L2.
  await waitFor("deposit on L2", async () => (await c.l2.getBalance(l1from)) >= need * BigInt(n), { timeout: 300 });
  const l2dep = c.wallet("L1_DEPLOYER", c.l2);
  for (const w of wallets) await send(`fund ${w.address}`, l2dep.sendTransaction({ to: w.address, value: need }), () => {});
  const nonces = await Promise.all(wallets.map((w) => c.l2.getTransactionCount(w.address)));
  const fee = await c.l2.getFeeData();
  const sent = [];
  const start = Date.now();
  let i = 0;
  while (Date.now() - start < seconds * 1000) {
    const k = i % n, w = wallets[k];
    const tx = {
      to: ethers.Wallet.createRandom().address, value: 1n, nonce: nonces[k]++, chainId: 7410, type: 2,
      maxFeePerGas: fee.maxFeePerGas * 4n, maxPriorityFeePerGas: fee.maxPriorityFeePerGas || 1n,
      // EIP-7623 floor (Isthmus): random bytes are 4 tokens each, 10 gas per token = 40 gas a byte.
      gasLimit: 21000 + 40 * payload + 1000, data: payload ? ethers.hexlify(ethers.randomBytes(payload)) : "0x",
    };
    try { sent.push((await w.sendTransaction(tx)).hash); } catch (e) { nonces[k]--; console.log(`   send failed: ${(e.error && e.error.message) || e.shortMessage || e.message}`); await sleep(1000); }
    i++;
    const due = start + (i * 1000) / rate;
    if (due > Date.now()) await sleep(due - Date.now());
  }
  await sleep(6000);
  let mined = 0;
  for (const h of sent.slice(-50)) if (await c.l2.getTransactionReceipt(h)) mined++;
  const out = { seconds, rate, payload, sent: sent.length, lastFiftyMined: mined, startedAt: new Date(start).toISOString(), endedAt: new Date().toISOString() };
  require("fs").mkdirSync("/run/blob", { recursive: true });
  writeJson(`/run/blob/load-${start}.json`, out);
  console.log(`[load] sent ${sent.length} transactions in ${Math.round((Date.now() - start) / 1000)} s; ${mined}/50 of the last ones mined`);
}
main().catch((e) => { console.error(`load failed: ${e.message}`); process.exit(1); });
