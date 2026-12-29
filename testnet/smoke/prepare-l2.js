// Step 5a — what the EDMA deployment needs on L2 before script/Deploy.s.js can run with its
// public-network rails on:
//   1. L2 gas money for the EDMA deployer: an L1→L2 deposit through the L1StandardBridge
//      (fundDevAccounts is false: nobody has ETH on L2 until somebody deposits).
//   2. An admin that has code: a 2-of-3 Safe v1.3.0 on L2 (rehearsal: throw-away owners; launch:
//      SAFE_OWNER_1..3 of roles.env, whose keys are not needed here: scripts/launch-safe.sh). The Safe singletons are preinstalled
//      in the genesis; the proxy factory is not, so it is deployed first through the
//      preinstalled SafeSingletonFactory and must land on its canonical address.
// The EDM token is no longer made here: step 5b deploys a stand-in EDM on L1 and the real L2EDM
// (script/bridge/deploy-edm.js) before the main deployment, so BurnReserve is built on L2EDM.
// Writes /run/edma/prereq.json.
const fs = require("fs");
const { ethers, LAUNCH, context, waitFor, send, SAFE, SAFE_ABI, adminSafeSpec, checkSafe, readJson, writeJson, L2_CHAIN_ID } = require("./lib");

const DEPOSIT = "/run/edma/deposit.json";

/// Gas limit of a plain-ETH deposit: the node's estimate plus 30 %. (A fixed 400,000 ran out of
/// gas on op-contracts v9.0.0: the first deposit used 375,148+; see README, "Findings".)
async function depositGasLimit(c, from, value) {
  const est = await c.l1.estimateGas({ from, to: c.l1Addresses.L1StandardBridgeProxy, value });
  return (est * 130n) / 100n;
}

/// Wait until the deposit `sent` is on L2, and mark its record.
async function depositArrival(c, me, sent) {
  const t = Date.now();
  await waitFor("the deposit to arrive on L2", async () => (await c.l2.getBalance(me)) >= BigInt(sent.l2BalanceBefore) + BigInt(sent.amountWei), { timeout: LAUNCH ? 1800 : 180 });
  const done = { ...sent, arrived: true, secondsToArrive: Math.round((Date.now() - t) / 1000) };
  writeJson(DEPOSIT, done);
  console.log(`     ✓ arrived on L2 after ${done.secondsToArrive} s; L2 balance ${ethers.formatEther(await c.l2.getBalance(me))} ETH`);
  return done;
}

/// Sign the deposit, record it, then send it. The record comes first and holds the signed
/// transaction: whatever happens next, a later run can only send THIS one again (same nonce, same
/// hash), so the money cannot be deposited twice.
async function sendDeposit(c, me, signer, amount, before) {
  const to = c.l1Addresses.L1StandardBridgeProxy;
  const request = await signer.populateTransaction({ to, value: amount, gasLimit: await depositGasLimit(c, me, amount) });
  const raw = await signer.signTransaction(request);
  const sent = { l1Tx: ethers.keccak256(raw), nonce: request.nonce, raw, amountWei: amount.toString(), l2BalanceBefore: before.toString(), arrived: false };
  writeJson(DEPOSIT, sent);
  const receipt = await send(`send ${ethers.formatEther(amount)} ETH to L1StandardBridge ${to}`, c.l1.broadcastTransaction(raw));
  return { sent, receipt };
}

/// The receipt of a deposit of an earlier run. An L1 that no longer knows the transaction gets it
/// again. Returns null only when it can never be mined: its nonce is used in a FINALIZED block and
/// there is still no receipt (the owner replaced it from a wallet).
async function depositReceipt(c, me, sent) {
  let receipt = null, told = false, refusal = "";
  await waitFor("the deposit transaction on L1 (stuck? Send any transaction with the same nonce from the deployer's wallet; run this step again once that one is final)", async () => {
    receipt = await c.l1.getTransactionReceipt(sent.l1Tx);
    if (receipt) return true;
    if ((await c.l1.getTransactionCount(me, "finalized")) > sent.nonce) { receipt = await c.l1.getTransactionReceipt(sent.l1Tx); return true; }
    if (!(await c.l1.getTransaction(sent.l1Tx))) {
      if (!told) console.log("     · the L1 does not know it (any more): sending the same signed transaction again");
      told = true;
      await c.l1.broadcastTransaction(sent.raw).catch((e) => {
        const why = e.shortMessage || e.code;
        if (why !== refusal) console.log(`     · not taken: ${why} (trying on until the L1 settles it, up to 30 min)`);
        refusal = why;
      });
    }
    return false;
  }, { timeout: 1800, every: 5 });
  return receipt;
}

async function main() {
  const c = await context();
  const deployerL1 = c.wallet("EDMA_DEPLOYER", c.l1);
  const deployerL2 = c.wallet("EDMA_DEPLOYER", c.l2);
  const me = c.address("EDMA_DEPLOYER");
  const out = { l2ChainId: L2_CHAIN_ID, safePreinstalls: {} };

  console.log("[1] L1→L2 deposit: gas money for the EDMA deployer");
  const before = await c.l2.getBalance(me);
  const amount = ethers.parseEther(process.env.EDMA_L2_DEPOSIT_ETH || "1.5");
  // Recorded before it is waited for: a second run waits for the first deposit, it sends no other.
  const pending = fs.existsSync(DEPOSIT) ? readJson(DEPOSIT) : null;
  if (pending && !pending.arrived) {
    console.log(`     · the deposit of an earlier run is on its way (L1 tx ${pending.l1Tx})`);
    if (process.env.EDMA_DRY_RUN) await c.l2.send("anvil_setBalance", [me, ethers.toQuantity(before + BigInt(pending.amountWei))]);
    else {
      const r = await depositReceipt(c, me, pending);
      if (!r || r.status !== 1) {
        fs.unlinkSync(DEPOSIT);
        throw new Error(`the deposit ${pending.l1Tx} ${r ? "failed on L1" : "was replaced by another transaction and can never be mined"}: run this step again to send another`);
      }
    }
    out.deposit = await depositArrival(c, me, pending);
  } else if (before < amount / 5n) {
    // A plain ETH transfer from an EOA to the L1StandardBridge proxy bridges to the same address on L2.
    const { sent, receipt: r } = await sendDeposit(c, me, deployerL1.signer, amount, before);
    // A dry run's L1 and L2 are two separate forks: nothing carries the deposit across.
    if (process.env.EDMA_DRY_RUN) await c.l2.send("anvil_setBalance", [me, ethers.toQuantity(before + amount)]);
    out.deposit = { ...(await depositArrival(c, me, sent)), l1Gas: r.gasUsed.toString() };
  } else {
    console.log(`     · already funded on L2 (${ethers.formatEther(before)} ETH)`);
  }
  // L2 gas money for the accounts that send L2 transactions later (plain L2 transfers).
  // The keeper needs more than its own L2 alarm level (0.01 ETH) to stay "ok" in its health output.
  // On the launch every owner of the Safe needs some: they sign with ordinary L2 transactions
  // (smoke/safe-sheet.js), because no Safe interface knows this chain.
  const l2Funding = LAUNCH
    ? [["SAFE_OWNER_1", "0.01"], ["SAFE_OWNER_2", "0.01"], ["SAFE_OWNER_3", "0.01"], ["EDMA_OPERATOR", "0.02"], ["KEEPER", "0.05"]]
    : [["SAFE_OWNER_1", "0.02"], ["EDMA_OPERATOR", "0.05"], ["KEEPER", "0.05"], ["ENERGY_PRODUCER", "0.01"]];
  for (const [role, eth] of l2Funding) {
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
  const spec = adminSafeSpec(c);
  const setup = new ethers.Interface(SAFE_ABI).encodeFunctionData("setup",
    [spec.owners, spec.threshold, ethers.ZeroAddress, "0x", ethers.ZeroAddress, ethers.ZeroAddress, 0, ethers.ZeroAddress]);
  const factory = new ethers.Contract(SAFE.proxyFactory, [
    "function createProxyWithNonce(address _singleton, bytes initializer, uint256 saltNonce) returns (address proxy)",
    "function proxyCreationCode() view returns (bytes)",
  ], deployerL2);
  const saltNonce = BigInt(ethers.id(LAUNCH ? "EDMA testnet admin Safe" : "EDMA testnet rehearsal admin Safe")) & ((1n << 64n) - 1n);
  // The address follows from the owners, the threshold and the salt (CREATE2), so a second run
  // finds the Safe of the first one; whoever sends the creation, the owners are the same.
  const safe = ethers.getCreate2Address(SAFE.proxyFactory,
    ethers.solidityPackedKeccak256(["bytes32", "uint256"], [ethers.keccak256(setup), saltNonce]),
    ethers.keccak256(ethers.concat([await factory.proxyCreationCode(), ethers.zeroPadValue(SAFE.singletonL2, 32)])));
  if ((await c.l2.getCode(safe)) === "0x") {
    await send(`createProxyWithNonce(SafeL2 singleton, setup ${spec.threshold}-of-${spec.owners.length})`, factory.createProxyWithNonce(SAFE.singletonL2, setup, saltNonce));
  } else console.log("     · the Safe exists already");
  const got = await checkSafe(c.l2, safe, spec);
  console.log(`     ✓ Safe ${safe}  version ${got.version}  ${got.threshold}-of-${got.owners.length}: ${got.owners.join(", ")}`);
  Object.assign(out, { safe, safeOwners: got.owners, safeThreshold: got.threshold });

  writeJson("/run/edma/prereq.json", out);
  console.log("     ✓ wrote .run/edma/prereq.json");
}

main().catch((e) => { console.error(`\n✗ prepare-l2 failed: ${e.message}`); process.exit(1); });
