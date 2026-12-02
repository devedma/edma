// Shared helpers of the rehearsal's Node scripts (ethers v6 from the dependency volume).
// Runs in a container on the rehearsal network (scripts/lib.sh: node_net). Not a runnable script.
//
// Mounts: /testnet (this directory, read-only), /run (.run, writable), /secrets (.secrets, read-only).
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

/// Providers, role keys and the chain's L1 addresses. Keys never leave this process.
async function context() {
  const l1Probe = new ethers.JsonRpcProvider(L1_RPC_URL);
  const l1ChainId = Number((await l1Probe.getNetwork()).chainId);
  l1Probe.destroy();
  const l1 = provider(L1_RPC_URL, l1ChainId);
  const l2 = provider(L2_RPC_URL, L2_CHAIN_ID);
  const keys = readEnvFile("/secrets/keys.env");
  const wallet = (role, p) => {
    if (!keys[role]) throw new Error(`no key for role ${role} in .secrets/keys.env`);
    return new ethers.NonceManager(new ethers.Wallet(keys[role], p));
  };
  const address = (role) => new ethers.Wallet(keys[role]).address;
  const l1Addresses = JSON.parse(fs.readFileSync("/run/config/l1.json", "utf8"));
  const rollup = JSON.parse(fs.readFileSync("/run/config/rollup.json", "utf8"));
  return { l1, l2, l1ChainId, wallet, address, l1Addresses, rollup };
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

/// The same calls as a Safe Transaction Builder batch (what a human signs on the real launch):
/// built, checksummed and validated by the operator tools' module (packages/contracts/script/ops/
/// lib/txbuilder.js, the app's import rules and checksum, offline).
function txbuilder() { return require("/contracts/script/ops/lib/txbuilder.js"); }
function txBuilderJson(name, chainId, safeAddress, calls) {
  return txbuilder().buildBatchFile({
    name, description: "Prepared by edma-contracts/testnet (rehearsal). Review every call before signing.",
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
  readJson, writeJson, readEnvFile, extraWallet, eventsOf, L2_CHAIN_ID,
};
