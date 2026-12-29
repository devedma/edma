// Shared helpers of the rehearsal's Node scripts (ethers v6 from the dependency volume).
// Runs in a container on the rehearsal network (scripts/lib.sh: node_net). Not a runnable script.
//
// Mounts: /testnet (this directory, read-only), /run (.run, writable), /secrets (.secrets, read-only).
//
// Two kinds of run (scripts/lib.sh, is_launch):
//   rehearsal  /secrets/keys.env exists: every role has a throw-away key on this machine;
//   launch     no key file: /secrets holds roles.env ALONE (addresses). The only key is the EDMA
//              deployer's, typed by a human and handed over by name (EDMA_TESTNET_DEPLOYER_KEY);
//              asking for any other role's wallet is an error.
const fs = require("fs");
const { ethers } = require("ethers");

const L1_RPC_URL = process.env.L1_RPC_URL || "http://l1:8545";
const L2_RPC_URL = process.env.L2_RPC_URL || "http://op-reth:8545";
const OP_NODE_RPC_URL = process.env.OP_NODE_RPC_URL || "http://op-node:9545";
const L2_CHAIN_ID = Number(process.env.L2_CHAIN_ID || 7410);

// A static network avoids a chain-id lookup before every call; polling fits 2-3 s blocks.
const provider = (url, chainId) => {
  const p = new ethers.JsonRpcProvider(url, chainId, { staticNetwork: true, batchMaxCount: 1 });
  p.pollingInterval = 500;
  return p;
};

function readEnvFile(path) {
  const out = {};
  for (const line of fs.readFileSync(path, "utf8").split("\n")) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2];
  }
  return out;
}

const LAUNCH = !fs.existsSync("/secrets/keys.env");

/// Providers, role keys (launch: role addresses and the one typed key) and the chain's L1
/// addresses. Keys never leave this process.
async function context() {
  const l1Probe = new ethers.JsonRpcProvider(L1_RPC_URL);
  const l1ChainId = Number((await l1Probe.getNetwork()).chainId);
  l1Probe.destroy();
  const l1 = provider(L1_RPC_URL, l1ChainId);
  const l2 = provider(L2_RPC_URL, L2_CHAIN_ID);
  const keys = LAUNCH ? {} : readEnvFile("/secrets/keys.env");
  const roles = LAUNCH ? readEnvFile("/secrets/roles.env") : {};
  const address = (role) => {
    if (!LAUNCH) return new ethers.Wallet(keys[role]).address;
    const a = roles[`${role}_ADDRESS`];
    if (!a || !ethers.isAddress(a) || a === ethers.ZeroAddress) throw new Error(`${role}_ADDRESS is missing, malformed or zero in roles.env`);
    return ethers.getAddress(a);
  };
  const wallet = (role, p) => {
    if (LAUNCH) {
      const key = process.env.EDMA_TESTNET_DEPLOYER_KEY;
      if (role !== "EDMA_DEPLOYER" || !key) throw new Error(`launch: this machine has no key for ${role} (only the EDMA deployer's, typed at the prompt of a --send run)`);
      const w = new ethers.Wallet(key, p);
      if (w.address !== address(role)) throw new Error("launch: the key that was typed is not the key of EDMA_DEPLOYER_ADDRESS in roles.env");
      return new ethers.NonceManager(w);
    }
    if (!keys[role]) throw new Error(`no key for role ${role} in .secrets/keys.env`);
    return new ethers.NonceManager(new ethers.Wallet(keys[role], p));
  };
  const l1Addresses = JSON.parse(fs.readFileSync("/run/config/l1.json", "utf8"));
  const rollup = JSON.parse(fs.readFileSync("/run/config/rollup.json", "utf8"));
  return { l1, l2, l1ChainId, wallet, address, l1Addresses, rollup, launch: LAUNCH };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(what, fn, { timeout = 300, every = 1 } = {}) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if ((Date.now() - start) / 1000 > timeout) throw new Error(`timed out after ${timeout} s waiting for: ${what}`);
    await sleep(every * 1000);
  }
}

/// Send and wait; throws when the transaction reverts. Returns the receipt.
async function send(label, txPromise, log = console.log) {
  const tx = await txPromise;
  const receipt = await tx.wait();
  if (!receipt || receipt.status !== 1) throw new Error(`${label}: transaction ${tx.hash} failed`);
  log(`     ✓ ${label}  (tx ${tx.hash}, gas ${receipt.gasUsed})`);
  return receipt;
}

async function opNode(method, params = []) {
  const res = await fetch(OP_NODE_RPC_URL, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const json = await res.json();
  if (json.error) throw new Error(`${method}: ${JSON.stringify(json.error)}`);
  return json.result;
}

// ── OP Stack predeploys and preinstalls on L2 (read from the generated genesis; see README) ──
const PREDEPLOYS = {
  L2CrossDomainMessenger: "0x4200000000000000000000000000000000000007",
  L2StandardBridge: "0x4200000000000000000000000000000000000010",
  OptimismMintableERC20Factory: "0x4200000000000000000000000000000000000012",
  L2ToL1MessagePasser: "0x4200000000000000000000000000000000000016",
};
const SAFE = {
  // Preinstalled by op-deployer v0.9.0 in the L2 genesis (Safe v1.3.0):
  singleton: "0x69f4D1788e39c87893C980c06EdF4b7f686e2938",
  singletonL2: "0xfb1bffC9d739B8D520DaF37dF666da4C687191EA",
  multiSend: "0x998739BFdAAdde7C933B942a68053933098f9EDa",
  multiSendCallOnly: "0xA1dabEF33b3B82c7814B6D82A79e50F4AC44102B",
  singletonFactory: "0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7",
  // NOT preinstalled: the proxy factory. This is the address of Safe v1.3.0's "eip155" deployment
  // set (the set the preinstalled singletons 0x69f4…2938 / 0xfb1b…91EA belong to): the official
  // creation code sent through the SafeSingletonFactory with salt 0. prepare-l2.js recomputes
  // the CREATE2 address from the creation code and refuses to deploy if it differs.
  proxyFactory: "0xc22834581ebc8527d974f8a1c97e1bea4ef910bc",
};

const SAFE_ABI = [
  "function setup(address[] _owners, uint256 _threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)",
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool success)",
  "function nonce() view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function VERSION() view returns (string)",
  "event ExecutionSuccess(bytes32 txHash, uint256 payment)",
  "event ExecutionFailure(bytes32 txHash, uint256 payment)",
];
const SAFE_TX_TYPES = {
  SafeTx: [
    { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "data", type: "bytes" },
    { name: "operation", type: "uint8" }, { name: "safeTxGas", type: "uint256" }, { name: "baseGas", type: "uint256" },
    { name: "gasPrice", type: "uint256" }, { name: "gasToken", type: "address" }, { name: "refundReceiver", type: "address" },
    { name: "nonce", type: "uint256" },
  ],
};

/// Execute `calls` ([{ to, data, value? }]) from the Safe as ONE Safe transaction: a single call
/// directly, several through MultiSendCallOnly (delegatecall), signed by `signers` (ethers
/// Wallets, at least the threshold), sent by `executor`. Throws unless ExecutionSuccess.
async function safeExec(label, safeAddress, calls, signers, executor, chainId, log = console.log) {
  const safe = new ethers.Contract(safeAddress, SAFE_ABI, executor);
  let to, data, operation, value;
  if (calls.length === 1) {
    [to, data, operation, value] = [calls[0].to, calls[0].data, 0, calls[0].value || 0n];
  } else {
    const packed = ethers.concat(calls.map((c) =>
      ethers.solidityPacked(["uint8", "address", "uint256", "uint256", "bytes"], [0, c.to, c.value || 0n, ethers.dataLength(c.data), c.data])));
    to = SAFE.multiSendCallOnly;
    data = new ethers.Interface(["function multiSend(bytes transactions) payable"]).encodeFunctionData("multiSend", [packed]);
    [operation, value] = [1, 0n];
  }
  const nonce = await safe.nonce();
  const safeTx = { to, value, data, operation, safeTxGas: 0n, baseGas: 0n, gasPrice: 0n, gasToken: ethers.ZeroAddress, refundReceiver: ethers.ZeroAddress, nonce };
  const domain = { chainId, verifyingContract: safeAddress };
  const sigs = [];
  for (const s of signers) sigs.push({ signer: (await s.getAddress()).toLowerCase(), sig: await s.signTypedData(domain, SAFE_TX_TYPES, safeTx) });
  sigs.sort((a, b) => (a.signer < b.signer ? -1 : 1)); // Safe requires signatures ordered by owner address
  const signatures = ethers.concat(sigs.map((s) => s.sig));
  const receipt = await send(label, safe.execTransaction(to, value, data, operation, 0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress, signatures), log);
  const ok = receipt.logs.some((l) => l.address.toLowerCase() === safeAddress.toLowerCase() && l.topics[0] === safe.interface.getEvent("ExecutionSuccess").topicHash);
  if (!ok) throw new Error(`${label}: the Safe transaction did not succeed (no ExecutionSuccess)`);
  return receipt;
}

// ── L2 prerequisites of the EDMA deployment (step 5a; the launch's Safe step) ────────────────
/// Gas limit of a plain-ETH deposit: the node's estimate plus 30 %. (A fixed 400,000 ran out of
/// gas on op-contracts v9.0.0: the first deposit used 375,148+; see README, "Findings".)
async function depositGasLimit(c, from, value) {
  const est = await c.l1.estimateGas({ from, to: c.l1Addresses.L1StandardBridgeProxy, value });
  return (est * 130n) / 100n;
}

/// L2 gas money for `role`: when its L2 balance is below `minEth`, `depositEth` is sent from its
/// L1 balance to the L1StandardBridge (a plain ETH transfer from an EOA bridges to the same
/// address on L2) and awaited on L2. Returns the deposit record, or null when none was needed.
async function ensureL2Balance(c, role, minEth, depositEth, log = console.log) {
  const me = c.address(role);
  const before = await c.l2.getBalance(me);
  if (before >= ethers.parseEther(minEth)) {
    log(`     · already funded on L2 (${ethers.formatEther(before)} ETH)`);
    return null;
  }
  const amount = ethers.parseEther(depositEth);
  const r = await send(`send ${ethers.formatEther(amount)} ETH to L1StandardBridge ${c.l1Addresses.L1StandardBridgeProxy}`,
    c.wallet(role, c.l1).sendTransaction({ to: c.l1Addresses.L1StandardBridgeProxy, value: amount, gasLimit: await depositGasLimit(c, me, amount) }), log);
  const t = Date.now();
  await waitFor("the deposit to arrive on L2", async () => (await c.l2.getBalance(me)) >= before + amount, { timeout: c.launch ? 900 : 180 });
  const deposit = { l1Tx: r.hash, l1Gas: r.gasUsed.toString(), amountWei: amount.toString(), secondsToArrive: Math.round((Date.now() - t) / 1000) };
  log(`     ✓ arrived on L2 after ${deposit.secondsToArrive} s; L2 balance ${ethers.formatEther(await c.l2.getBalance(me))} ETH`);
  return deposit;
}

/// L2 gas money for the accounts that send L2 transactions later: a plain L2 transfer from
/// `fromRole` to each [role or address, ETH] whose L2 balance is below half that amount.
async function ensureL2Transfers(c, fromRole, list, log = console.log) {
  const from = c.wallet(fromRole, c.l2);
  for (const [who, eth] of list) {
    const to = ethers.isAddress(who) ? who : c.address(who);
    if ((await c.l2.getBalance(to)) < ethers.parseEther(eth) / 2n) {
      await send(`L2 transfer ${eth} ETH to ${who}`, from.sendTransaction({ to, value: ethers.parseEther(eth) }), log);
    }
  }
}

/// The Safe contracts of the L2 genesis, and the proxy factory, which is not in it: deployed
/// through the preinstalled SafeSingletonFactory (calldata = salt ++ creation code) and required
/// to land on its canonical address. Returns { preinstalls, proxyFactoryDeployedHere }.
async function ensureSafeProxyFactory(c, signerL2, log = console.log) {
  const preinstalls = {};
  for (const [name, addr] of Object.entries(SAFE)) {
    const code = await c.l2.getCode(addr);
    preinstalls[name] = { address: addr, hasCode: code !== "0x", codeBytes: (code.length - 2) / 2 };
    log(`     ${code !== "0x" ? "present" : "ABSENT "}  ${name.padEnd(18)} ${addr}`);
  }
  if (!preinstalls.singletonL2.hasCode || !preinstalls.singletonFactory.hasCode) {
    throw new Error("the SafeL2 singleton or the SafeSingletonFactory is not in the genesis: cannot build a Safe");
  }
  if (preinstalls.proxyFactory.hasCode) return { preinstalls, proxyFactoryDeployedHere: false };
  const creation = fs.readFileSync("/testnet/safe/GnosisSafeProxyFactory-1.3.0.creationcode.hex", "utf8").trim();
  const predicted = ethers.getCreate2Address(SAFE.singletonFactory, ethers.ZeroHash, ethers.keccak256(creation));
  if (predicted.toLowerCase() !== SAFE.proxyFactory.toLowerCase()) {
    throw new Error(`the proxy factory creation code does not give the canonical address (${predicted}): refusing to deploy it`);
  }
  await send("deploy GnosisSafeProxyFactory 1.3.0 through the SafeSingletonFactory (salt 0)",
    signerL2.sendTransaction({ to: SAFE.singletonFactory, data: ethers.concat([ethers.ZeroHash, creation]) }), log);
  if ((await c.l2.getCode(SAFE.proxyFactory)) === "0x") throw new Error("the proxy factory did not appear at its canonical address");
  log(`     ✓ proxy factory at the canonical address ${SAFE.proxyFactory}`);
  return { preinstalls, proxyFactoryDeployedHere: true };
}

/// A SafeL2 v1.3.0 proxy for `owners` (addresses) with `threshold`, created through the proxy
/// factory by `signerL2` (any funded account: creating a Safe needs no owner's signature). The
/// salt comes from `saltLabel`, so a second call with the same owners, threshold and label finds
/// the address taken and returns `known` (the Safe recorded by the first call) instead.
/// Returns { safe, owners (as the Safe reports them), threshold, created }.
async function createSafe(c, signerL2, owners, threshold, saltLabel, known, log = console.log) {
  const setup = new ethers.Interface(SAFE_ABI).encodeFunctionData("setup",
    [owners, threshold, ethers.ZeroAddress, "0x", ethers.ZeroAddress, ethers.ZeroAddress, 0, ethers.ZeroAddress]);
  const factory = new ethers.Contract(SAFE.proxyFactory, [
    "function createProxyWithNonce(address _singleton, bytes initializer, uint256 saltNonce) returns (address proxy)",
    "event ProxyCreation(address proxy, address singleton)",
  ], signerL2);
  const saltNonce = BigInt(ethers.id(saltLabel)) & ((1n << 64n) - 1n);
  const predicted = await factory.createProxyWithNonce.staticCall(SAFE.singletonL2, setup, saltNonce).catch(() => null);
  let safe, created = false;
  if (predicted) {
    const r = await send(`createProxyWithNonce(SafeL2 singleton, setup ${threshold}-of-${owners.length})`, factory.createProxyWithNonce(SAFE.singletonL2, setup, saltNonce), log);
    safe = factory.interface.parseLog(r.logs.find((l) => l.address.toLowerCase() === SAFE.proxyFactory.toLowerCase())).args.proxy;
    created = true;
  } else if (known) {
    safe = known; // a re-run: the Safe exists
  } else throw new Error("createProxyWithNonce would revert and no earlier Safe is recorded");
  const safeC = new ethers.Contract(safe, SAFE_ABI, c.l2);
  const gotOwners = await safeC.getOwners();
  const same = (a, b) => a.map((x) => x.toLowerCase()).sort().join() === b.map((x) => x.toLowerCase()).sort().join();
  if (Number(await safeC.getThreshold()) !== threshold || !same(gotOwners, owners)) throw new Error(`the Safe ${safe} is not ${threshold}-of-${owners.length} with the owners given`);
  log(`     ✓ Safe ${safe}  version ${await safeC.VERSION()}  ${threshold}-of-${gotOwners.length}  code ${((await c.l2.getCode(safe)).length - 2) / 2} bytes`);
  return { safe, owners: [...gotOwners], threshold, created };
}

/// The same calls as a Safe Transaction Builder batch (what a human signs on the real launch):
/// built, checksummed and validated by the operator tools' module (packages/contracts/script/ops/
/// lib/txbuilder.js, the app's import rules and checksum, offline).
function txbuilder() { return require("/contracts/script/ops/lib/txbuilder.js"); }
function txBuilderJson(name, chainId, safeAddress, calls) {
  return txbuilder().buildBatchFile({
    name, description: `Prepared by edma-contracts/testnet (${LAUNCH ? "launch" : "rehearsal"}). Review every call before signing.`,
    chainId, safe: safeAddress, calls,
  });
}

/// Throw-away signers of the smoke test (the energy attestors, the sixteen signers of the max
/// export): derived from the rehearsal's THROWAWAY mnemonic at index 100 + i. They only sign, so
/// they need no funds.
function extraWallet(i) {
  const phrase = fs.readFileSync("/secrets/mnemonic.txt", "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))[0];
  return ethers.HDNodeWallet.fromPhrase(phrase, undefined, `m/44'/60'/0'/0/${100 + i}`);
}

/// The events of `contract` in a receipt, parsed; logs of other contracts are skipped.
function eventsOf(contract, receipt) {
  const at = String(contract.target).toLowerCase();
  return receipt.logs.filter((l) => l.address.toLowerCase() === at).map((l) => {
    try { return contract.interface.parseLog(l); } catch (_) { return null; }
  }).filter(Boolean);
}

function readJson(path) { return JSON.parse(fs.readFileSync(path, "utf8")); }
function writeJson(path, data) {
  fs.mkdirSync(require("path").dirname(path), { recursive: true });
  fs.writeFileSync(path, JSON.stringify(data, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
}

module.exports = {
  ethers, context, sleep, waitFor, send, opNode, PREDEPLOYS, SAFE, SAFE_ABI, safeExec, txBuilderJson, txbuilder,
  readJson, writeJson, readEnvFile, extraWallet, eventsOf, L2_CHAIN_ID, LAUNCH,
  ensureL2Balance, ensureL2Transfers, ensureSafeProxyFactory, createSafe,
};
