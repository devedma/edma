// Step 5a — what the EDMA deployment needs on L2 before script/Deploy.s.js can run with its
// public-network rails on:
//   1. L2 gas money for the EDMA deployer: an L1→L2 deposit through the L1StandardBridge
//      (fundDevAccounts is false: nobody has ETH on L2 until somebody deposits).
//   2. An admin that has code: a 2-of-3 Safe v1.3.0 on L2. The Safe singletons are preinstalled
//      in the genesis; the proxy factory is not, so it is deployed first through the
//      preinstalled SafeSingletonFactory and must land on its canonical address.
// The EDM token is no longer made here: step 5b deploys a stand-in EDM on L1 and the real L2EDM
// (script/bridge/deploy-edm.js) before the main deployment, so BurnReserve is built on L2EDM.
// Writes /run/edma/prereq.json.
const fs = require("fs");
const { ethers, context, waitFor, send, PREDEPLOYS, SAFE, SAFE_ABI, writeJson, L2_CHAIN_ID } = require("./lib");

/// Gas limit of a plain-ETH deposit: the node's estimate plus 30 %. (A fixed 400,000 ran out of
/// gas on op-contracts v9.0.0: the first deposit used 375,148+; see README, "Findings".)
async function depositGasLimit(c, from, value) {
  const est = await c.l1.estimateGas({ from, to: c.l1Addresses.L1StandardBridgeProxy, value });
  return (est * 130n) / 100n;
}

async function main() {
  const c = await context();
  const deployerL1 = c.wallet("EDMA_DEPLOYER", c.l1);
  const deployerL2 = c.wallet("EDMA_DEPLOYER", c.l2);
  const me = c.address("EDMA_DEPLOYER");
  const out = { l2ChainId: L2_CHAIN_ID, safePreinstalls: {} };

  console.log("[1] L1→L2 deposit: gas money for the EDMA deployer");
  const before = await c.l2.getBalance(me);
  if (before < ethers.parseEther("0.2")) {
    const amount = ethers.parseEther("1.5");
    // A plain ETH transfer from an EOA to the L1StandardBridge proxy bridges to the same address on L2.
    const r = await send(`send ${ethers.formatEther(amount)} ETH to L1StandardBridge ${c.l1Addresses.L1StandardBridgeProxy}`,
      deployerL1.sendTransaction({ to: c.l1Addresses.L1StandardBridgeProxy, value: amount, gasLimit: await depositGasLimit(c, me, amount) }));
    const t = Date.now();
    await waitFor("the deposit to arrive on L2", async () => (await c.l2.getBalance(me)) >= before + amount, { timeout: 180 });
    out.deposit = { l1Tx: r.hash, l1Gas: r.gasUsed.toString(), amountWei: amount.toString(), secondsToArrive: Math.round((Date.now() - t) / 1000) };
    console.log(`     ✓ arrived on L2 after ${out.deposit.secondsToArrive} s; L2 balance ${ethers.formatEther(await c.l2.getBalance(me))} ETH`);
  } else {
    console.log(`     · already funded on L2 (${ethers.formatEther(before)} ETH)`);
  }
  // L2 gas money for the accounts that send L2 transactions later (plain L2 transfers).
  // The keeper needs more than its own L2 alarm level (0.01 ETH) to stay "ok" in its health output.
  for (const [role, eth] of [["SAFE_OWNER_1", "0.02"], ["EDMA_OPERATOR", "0.05"], ["KEEPER", "0.05"], ["ENERGY_PRODUCER", "0.01"]]) {
    if ((await c.l2.getBalance(c.address(role))) < ethers.parseEther(eth) / 2n) {
      await send(`L2 transfer ${eth} ETH to ${role}`, deployerL2.sendTransaction({ to: c.address(role), value: ethers.parseEther(eth) }));
    }
  }

  console.log("[2] Safe on L2 (chain " + L2_CHAIN_ID + ")");
  for (const [name, addr] of Object.entries(SAFE)) {
    const code = await c.l2.getCode(addr);
    out.safePreinstalls[name] = { address: addr, hasCode: code !== "0x", codeBytes: (code.length - 2) / 2 };
    console.log(`     ${code !== "0x" ? "present" : "ABSENT "}  ${name.padEnd(18)} ${addr}`);
  }
  if (!out.safePreinstalls.singletonL2.hasCode || !out.safePreinstalls.singletonFactory.hasCode) {
    throw new Error("the SafeL2 singleton or the SafeSingletonFactory is not in the genesis: cannot build a Safe");
  }
  if (!out.safePreinstalls.proxyFactory.hasCode) {
    // SafeSingletonFactory: calldata = salt (32 bytes) ++ creation code; CREATE2 from the factory.
    const creation = fs.readFileSync("/testnet/safe/GnosisSafeProxyFactory-1.3.0.creationcode.hex", "utf8").trim();
    const predicted = ethers.getCreate2Address(SAFE.singletonFactory, ethers.ZeroHash, ethers.keccak256(creation));
    if (predicted.toLowerCase() !== SAFE.proxyFactory.toLowerCase()) {
      throw new Error(`the proxy factory creation code does not give the canonical address (${predicted}): refusing to deploy it`);
    }
    await send("deploy GnosisSafeProxyFactory 1.3.0 through the SafeSingletonFactory (salt 0)",
      deployerL2.sendTransaction({ to: SAFE.singletonFactory, data: ethers.concat([ethers.ZeroHash, creation]) }));
    if ((await c.l2.getCode(SAFE.proxyFactory)) === "0x") throw new Error("the proxy factory did not appear at its canonical address");
    out.proxyFactoryDeployedHere = true;
    console.log(`     ✓ proxy factory at the canonical address ${SAFE.proxyFactory}`);
  }
  const owners = ["SAFE_OWNER_1", "SAFE_OWNER_2", "SAFE_OWNER_3"].map((r) => c.address(r));
  const threshold = 2;
  const setup = new ethers.Interface(SAFE_ABI).encodeFunctionData("setup",
    [owners, threshold, ethers.ZeroAddress, "0x", ethers.ZeroAddress, ethers.ZeroAddress, 0, ethers.ZeroAddress]);
  const factory = new ethers.Contract(SAFE.proxyFactory, [
    "function createProxyWithNonce(address _singleton, bytes initializer, uint256 saltNonce) returns (address proxy)",
    "event ProxyCreation(address proxy, address singleton)",
  ], deployerL2);
  const saltNonce = BigInt(ethers.id("EDMA testnet rehearsal admin Safe")) & ((1n << 64n) - 1n);
  const safeAddress = await factory.createProxyWithNonce.staticCall(SAFE.singletonL2, setup, saltNonce).catch(() => null);
  let safe;
  if (safeAddress) {
    const r = await send("createProxyWithNonce(SafeL2 singleton, setup 2-of-3)", factory.createProxyWithNonce(SAFE.singletonL2, setup, saltNonce));
    safe = factory.interface.parseLog(r.logs.find((l) => l.address.toLowerCase() === SAFE.proxyFactory.toLowerCase())).args.proxy;
  } else if (fs.existsSync("/run/edma/prereq.json")) {
    safe = JSON.parse(fs.readFileSync("/run/edma/prereq.json", "utf8")).safe; // a re-run: the Safe exists
  } else throw new Error("createProxyWithNonce would revert and no earlier Safe is recorded");
  const safeC = new ethers.Contract(safe, SAFE_ABI, c.l2);
  const gotOwners = await safeC.getOwners();
  if (Number(await safeC.getThreshold()) !== threshold || gotOwners.length !== 3) throw new Error("the Safe is not 2-of-3");
  console.log(`     ✓ Safe ${safe}  version ${await safeC.VERSION()}  ${threshold}-of-${gotOwners.length}  code ${((await c.l2.getCode(safe)).length - 2) / 2} bytes`);
  Object.assign(out, { safe, safeOwners: gotOwners, safeThreshold: threshold });

  writeJson("/run/edma/prereq.json", out);
  console.log("     ✓ wrote .run/edma/prereq.json");
}

main().catch((e) => { console.error(`\n✗ prepare-l2 failed: ${e.message}`); process.exit(1); });
