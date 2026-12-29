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
  // No answer cache (250 ms by default): on the forks of a dry run a transaction is mined within it.
  const p = new ethers.JsonRpcProvider(url, chainId, { staticNetwork: true, batchMaxCount: 1, cacheTimeout: -1 });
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

/// The role keys this process may use. Rehearsal: all of the throw-away keys.env. Launch: no such
/// file exists; the one key is the deployer's, typed by a human (scripts/lib.sh: load_deployer_key).
const LAUNCH = !fs.existsSync("/secrets/keys.env");
function roleKeys() {
  if (!LAUNCH) return readEnvFile("/secrets/keys.env");
  const { DEPLOYER_ROLE: role, DEPLOYER_PRIVATE_KEY: key } = process.env;
  return role && key ? { [role]: key } : {};
}
/// The address of a role: of its key when this process has it, else roles.env.
function roleAddress(role, keys = roleKeys()) {
  if (keys[role]) return new ethers.Wallet(keys[role]).address;
  const a = readEnvFile("/secrets/roles.env")[`${role}_ADDRESS`];
  if (!a || !ethers.isAddress(a) || a === ethers.ZeroAddress) throw new Error(`${role}_ADDRESS is not set in roles.env`);
  return ethers.getAddress(a);
}

/// Providers, role keys and the chain's L1 addresses. Keys never leave this process.
async function context() {
  const l1Probe = new ethers.JsonRpcProvider(L1_RPC_URL);
  const l1ChainId = Number((await l1Probe.getNetwork()).chainId);
  l1Probe.destroy();
  const l1 = provider(L1_RPC_URL, l1ChainId);
  const l2 = provider(L2_RPC_URL, L2_CHAIN_ID);
  if (process.env.L1_CHAIN_ID && LAUNCH && l1ChainId !== Number(process.env.L1_CHAIN_ID)) throw new Error(`the L1 reports chain ${l1ChainId}, expected ${process.env.L1_CHAIN_ID}`);
  const l2Reported = Number(await l2.send("eth_chainId", []));
  if (l2Reported !== L2_CHAIN_ID) throw new Error(`the L2 reports chain ${l2Reported}, expected ${L2_CHAIN_ID}`);
  const keys = roleKeys();
  const wallet = (role, p) => {
    if (!keys[role]) throw new Error(`no key for role ${role} (rehearsal: .secrets/keys.env; launch: only the typed deployer key)`);
    return new ethers.NonceManager(new ethers.Wallet(keys[role], p));
  };
  const address = (role) => roleAddress(role, keys);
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

/// The singletons behind the Safes of Sepolia: what Safe publishes for chain 11155111 (github.com/
/// safe-global/safe-deployments; their code hashes compared with Sepolia, 29 Dec 2026).
const SEPOLIA_SAFE_SINGLETONS = [
  SAFE.singleton, SAFE.singletonL2,                                                              // 1.3.0, eip155 set
  "0xd9Db270c1B5E3Bd161E8c8503c55cEABeE709552", "0x3E5c63644E683549055b9Be8653de26E0B4CD36E",    // 1.3.0, canonical set
  "0x41675C099F32341bf84BFc5382aF534df5C7461a", "0x29fcB43b46531BcA003ddC8FCB67FFE91900C762",    // 1.4.1
  "0xFf51A5898e281Db6DfC7855790607438dF2ca44b", "0xEdd160fEBBD92E350D4D398fb636302fccd67C7e",    // 1.5.0
];

const SAFE_ABI = [
  "function setup(address[] _owners, uint256 _threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)",
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool success)",
  "function nonce() view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function VERSION() view returns (string)",
  "function approveHash(bytes32 hashToApprove)",
  "function approvedHashes(address owner, bytes32 hash) view returns (uint256)",
  "function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)",
  "function getModulesPaginated(address start, uint256 pageSize) view returns (address[] array, address next)",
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

/// The Safe transaction for `calls` ([{ to, data, value? }]): one call directly, several through
/// MultiSendCallOnly by DELEGATECALL — what the Transaction Builder app proposes for the same batch.
function safeTransaction(calls, nonce) {
  const t = txbuilder().safeTransactionFor(calls.map((c) => ({ ...c, value: c.value || 0n })), SAFE.multiSendCallOnly);
  return { ...t, safeTxGas: 0n, baseGas: 0n, gasPrice: 0n, gasToken: ethers.ZeroAddress, refundReceiver: ethers.ZeroAddress, nonce };
}
/// execTransaction's arguments: the Safe transaction without its nonce, then the signatures.
const execArgs = (t, signatures) => [t.to, t.value, t.data, t.operation, t.safeTxGas, t.baseGas, t.gasPrice, t.gasToken, t.refundReceiver, signatures];

/// Create a Safe v1.3.0 (SafeL2) with `spec`'s owners and threshold; its address. The singleton and
/// the SafeSingletonFactory must exist on the chain; the proxy factory is deployed when it is missing.
/// The address follows from the owners, the threshold and the salt (CREATE2), so a second run finds
/// the Safe of the first one; whoever sends the creation, the owners are the same.
async function createSafe(signer, { owners, threshold }, salt) {
  const hasCode = async (a) => (await signer.provider.getCode(a)) !== "0x";
  if (!(await hasCode(SAFE.proxyFactory))) {
    // SafeSingletonFactory: calldata = salt (32 bytes) ++ creation code; CREATE2 from the factory.
    const creation = fs.readFileSync("/testnet/safe/GnosisSafeProxyFactory-1.3.0.creationcode.hex", "utf8").trim();
    const predicted = ethers.getCreate2Address(SAFE.singletonFactory, ethers.ZeroHash, ethers.keccak256(creation));
    if (predicted.toLowerCase() !== SAFE.proxyFactory.toLowerCase()) {
      throw new Error(`the proxy factory creation code does not give the canonical address (${predicted}): refusing to deploy it`);
    }
    await send("deploy GnosisSafeProxyFactory 1.3.0 through the SafeSingletonFactory (salt 0)",
      signer.sendTransaction({ to: SAFE.singletonFactory, data: ethers.concat([ethers.ZeroHash, creation]) }));
    if (!(await hasCode(SAFE.proxyFactory))) throw new Error("the proxy factory did not appear at its canonical address");
    console.log(`     ✓ proxy factory at the canonical address ${SAFE.proxyFactory}`);
  }
  const setup = new ethers.Interface(SAFE_ABI).encodeFunctionData("setup",
    [owners, threshold, ethers.ZeroAddress, "0x", ethers.ZeroAddress, ethers.ZeroAddress, 0, ethers.ZeroAddress]);
  const factory = new ethers.Contract(SAFE.proxyFactory, [
    "function createProxyWithNonce(address _singleton, bytes initializer, uint256 saltNonce) returns (address proxy)",
    "function proxyCreationCode() view returns (bytes)",
  ], signer);
  const saltNonce = BigInt(ethers.id(salt)) & ((1n << 64n) - 1n);
  const safe = ethers.getCreate2Address(SAFE.proxyFactory,
    ethers.solidityPackedKeccak256(["bytes32", "uint256"], [ethers.keccak256(setup), saltNonce]),
    ethers.keccak256(ethers.concat([await factory.proxyCreationCode(), ethers.zeroPadValue(SAFE.singletonL2, 32)])));
  if (await hasCode(safe)) console.log("     · the Safe exists already");
  else await send(`createProxyWithNonce(SafeL2 singleton, setup ${threshold}-of-${owners.length})`, factory.createProxyWithNonce(SAFE.singletonL2, setup, saltNonce));
  return safe;
}

/// Throws unless `address` is a Safe of this chain with exactly `owners`, the `threshold` (or at least
/// `minThreshold`), no module (it acts without the owners), no guard (it can block every transaction
/// of the owners) and one of the known singletons behind it (default: v1.3.0, the L2's preinstalls).
async function checkSafe(provider, address, { owners, threshold, minThreshold, singletons = [SAFE.singleton, SAFE.singletonL2] }) {
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  if ((await provider.getCode(address)) === "0x") throw new Error(`no contract at the Safe address ${address} on this chain`);
  const singleton = ethers.getAddress(ethers.dataSlice(await provider.getStorage(address, 0), 12));
  if (!singletons.some((s) => same(s, singleton))) throw new Error(`${address} is not a proxy of a known Safe singleton (slot 0 = ${singleton})`);
  const safe = new ethers.Contract(address, SAFE_ABI, provider);
  const got = { owners: [...(await safe.getOwners())], threshold: Number(await safe.getThreshold()), version: await safe.VERSION() };
  const sorted = (list) => list.map((a) => a.toLowerCase()).sort().join(",");
  if (sorted(got.owners) !== sorted(owners)) throw new Error(`the owners of the Safe ${address} are ${got.owners.join(", ")}, expected ${owners.join(", ")}`);
  if (threshold !== undefined ? got.threshold !== threshold : got.threshold < minThreshold) throw new Error(`the Safe ${address} needs ${got.threshold} signature(s), expected ${threshold ?? `at least ${minThreshold}`}`);
  const [modules] = await safe.getModulesPaginated("0x0000000000000000000000000000000000000001", 10);
  if (modules.length) throw new Error(`the Safe ${address} has modules (${modules.join(", ")}): they can act without its owners`);
  const guard = ethers.dataSlice(await provider.getStorage(address, ethers.id("guard_manager.guard.address")), 12);
  if (BigInt(guard) !== 0n) throw new Error(`the Safe ${address} has a guard (${guard}): it can block every transaction of its owners`);
  return got;
}
/// The owners and the threshold the admin Safe on L2 must have (roles.env; EDMA_LAUNCH_SAFE_THRESHOLD).
const adminSafeSpec = (c) => ({
  owners: ["SAFE_OWNER_1", "SAFE_OWNER_2", "SAFE_OWNER_3"].map((r) => c.address(r)),
  threshold: Number(process.env.EDMA_LAUNCH_SAFE_THRESHOLD || 2),
});

/// Execute `calls` ([{ to, data, value? }]) from the Safe as ONE Safe transaction: a single call
/// directly, several through MultiSendCallOnly (delegatecall), signed by `signers` (ethers
/// Wallets, at least the threshold), sent by `executor`. Throws unless ExecutionSuccess.
async function safeExec(label, safeAddress, calls, signers, executor, chainId, log = console.log) {
  const safe = new ethers.Contract(safeAddress, SAFE_ABI, executor);
  const safeTx = safeTransaction(calls, await safe.nonce());
  const domain = { chainId, verifyingContract: safeAddress };
  const sigs = [];
  for (const s of signers) sigs.push({ signer: (await s.getAddress()).toLowerCase(), sig: await s.signTypedData(domain, SAFE_TX_TYPES, safeTx) });
  sigs.sort((a, b) => (a.signer < b.signer ? -1 : 1)); // Safe requires signatures ordered by owner address
  const signatures = ethers.concat(sigs.map((s) => s.sig));
  const receipt = await send(label, safe.execTransaction(...execArgs(safeTx, signatures)), log);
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
  ethers, LAUNCH, context, sleep, waitFor, send, opNode, PREDEPLOYS, SAFE, SEPOLIA_SAFE_SINGLETONS, SAFE_ABI, SAFE_TX_TYPES, safeTransaction, execArgs,
  createSafe, checkSafe, adminSafeSpec, safeExec, txBuilderJson, txbuilder,
  readJson, writeJson, readEnvFile, extraWallet, eventsOf, L2_CHAIN_ID,
};
