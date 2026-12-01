"use strict";
// Configuration of the chain exporter: environment variables plus up to three deployment files.
// Every section of every file is optional; what is missing is simply not monitored (and the
// exporter says so in edma_exporter_target_configured).

const L2_STANDARD_BRIDGE = "0x4200000000000000000000000000000000000010";

/// OP Stack L2 fee vault predeploys (the four that exist after Isthmus).
const FEE_VAULTS = {
  SequencerFeeVault: "0x4200000000000000000000000000000000000011",
  BaseFeeVault: "0x4200000000000000000000000000000000000019",
  L1FeeVault: "0x420000000000000000000000000000000000001A",
  OperatorFeeVault: "0x420000000000000000000000000000000000001b",
};

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;

function isAddress(a) {
  return typeof a === "string" && ADDRESS_RE.test(a) && !/^0x0{40}$/.test(a);
}

function addr(...candidates) {
  for (const c of candidates) if (isAddress(c)) return c;
  return null;
}

function get(obj, path) {
  let o = obj;
  for (const k of path.split(".")) {
    if (o === null || o === undefined || typeof o !== "object") return undefined;
    o = o[k];
  }
  return o;
}

function num(v, dflt) {
  if (v === undefined || v === null || v === "") return dflt;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`not a non-negative number: ${v}`);
  return n;
}

/// `role:chain:address[,role:chain:address…]`, chain = l1 | l2 | both.
function parseAccounts(s) {
  const out = [];
  if (!s) return out;
  for (const part of s.split(",").map((x) => x.trim()).filter(Boolean)) {
    const [role, chain, address] = part.split(":");
    if (!role || !["l1", "l2", "both"].includes(chain) || !isAddress(address)) {
      throw new Error(`EDMA_WATCH_ACCOUNTS: bad entry "${part}" (want role:l1|l2|both:0x…)`);
    }
    if (chain === "both") out.push({ role, chain: "l1", address }, { role, chain: "l2", address });
    else out.push({ role, chain, address });
  }
  return out;
}

/// Addresses from the deployment files. `dep` is the format of deployments/<net>/addresses.json
/// (devnet: `bridge` section inline; testnet rehearsal: `bridge: null`), `bridgeDep` the
/// rehearsal's bridge-addresses.json, `l1Dep` op-deployer's `inspect l1` output.
function resolveAddresses(dep, bridgeDep, l1Dep, env = {}) {
  dep = dep || {};
  bridgeDep = bridgeDep || {};
  l1Dep = l1Dep || {};
  const c = dep.contracts || {};
  const b = dep.bridge || {};
  const l2Edm = addr(env.EDMA_L2EDM, b.L2EDM, get(bridgeDep, "edm.l2Edm.address"), get(b, "edm.l2Token"),
    dep.burn && dep.burn.edmKind === "L2EDM" ? dep.burn.edm : null);
  const l2 = {
    PoVRegistry: addr(c.PoVRegistry),
    PoVGate: addr(c.PoVGate),
    OneClaimLedger: addr(c.OneClaimLedger),
    EDSD: addr(c.EDSD),
    FeeRouter: addr(c.FeeRouter),
    TradeSettlement: addr(c.TradeSettlement),
    BurnReserve: addr(c.BurnReserve),
    EnergyApplication: addr(c.EnergyApplication),
    EnergyLedger: addr(c.EnergyLedger),
    EnergyCertificate: addr(c.EnergyCertificate),
    PoVExporter: addr(c.PoVExporter, get(dep, "export.exporter")),
    L2EDM: l2Edm,
    L2StandardBridge: addr(env.EDMA_L2_STANDARD_BRIDGE, b.l2StandardBridge, get(bridgeDep, "l1Edsd.l2Bridge"), L2_STANDARD_BRIDGE),
  };
  const l1 = {
    L1EDSD: addr(env.EDMA_L1EDSD, b.L1EDSD, get(b, "edsd.l1Token"), get(bridgeDep, "l1Edsd.address")),
    L1EDMBurnLedger: addr(env.EDMA_L1_BURN_LEDGER, b.L1EDMBurnLedger, get(b, "edm.ledger"), get(bridgeDep, "edm.ledger.address")),
    PoVMirror: addr(get(dep, "export.mirror"), get(dep, "export.l1.PoVMirror")),
    OptimismPortal: addr(env.EDMA_OPTIMISM_PORTAL, l1Dep.OptimismPortalProxy, l1Dep.optimismPortalProxyAddress),
    SystemConfig: addr(env.EDMA_SYSTEM_CONFIG, l1Dep.SystemConfigProxy, l1Dep.systemConfigProxyAddress),
    DisputeGameFactory: addr(env.EDMA_DISPUTE_GAME_FACTORY, l1Dep.DisputeGameFactoryProxy, l1Dep.disputeGameFactoryProxyAddress),
  };
  const apps = {};
  for (const app of ["trade", "energy"]) {
    const id = get(dep, `${app}.appId`);
    if (typeof id === "string" && BYTES32_RE.test(id)) apps[app] = id;
  }
  const startBlock = Number.isInteger(dep.blockNumber) ? dep.blockNumber : 0;
  // Accounts whose balance matters (they pay gas). The deployer is watched on both chains until
  // it is empty or removed; operator / redeemer act on L2.
  const accounts = [];
  if (isAddress(dep.deployer)) accounts.push({ role: "deployer", chain: "l1", address: dep.deployer }, { role: "deployer", chain: "l2", address: dep.deployer });
  const acc = dep.accounts || {};
  for (const role of ["operator", "redeemer"]) if (isAddress(acc[role])) accounts.push({ role, chain: "l2", address: acc[role] });
  return { l1, l2, apps, startBlock, accounts };
}

function loadConfig(env, readJson) {
  const readOpt = (p) => {
    if (!p) return null;
    try {
      return readJson(p);
    } catch (e) {
      throw new Error(`cannot read ${p}: ${e.message}`);
    }
  };
  const dep = readOpt(env.EDMA_DEPLOYMENT);
  const bridgeDep = readOpt(env.EDMA_BRIDGE_DEPLOYMENT);
  const l1Dep = readOpt(env.EDMA_L1_DEPLOYMENT);
  const resolved = resolveAddresses(dep, bridgeDep, l1Dep, env);

  const accounts = [...resolved.accounts];
  const named = [
    ["batcher", "l1", env.EDMA_BATCHER_ADDRESS],
    ["proposer", "l1", env.EDMA_PROPOSER_ADDRESS],
    ["keeper", "l1", env.EDMA_KEEPER_ADDRESS],
    ["keeper", "l2", env.EDMA_KEEPER_ADDRESS],
    ["relayer", "l1", env.EDMA_RELAYER_ADDRESS],
  ];
  for (const [role, chain, a] of named) {
    if (a === undefined || a === "") continue;
    if (!isAddress(a)) throw new Error(`address for ${role} is not an address: ${a}`);
    accounts.push({ role, chain, address: a });
  }
  accounts.push(...parseAccounts(env.EDMA_WATCH_ACCOUNTS));

  // De-duplicate (role, chain, address).
  const seen = new Set();
  const uniq = accounts.filter((a) => {
    const k = `${a.role}|${a.chain}|${a.address.toLowerCase()}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  return {
    ...resolved,
    l1RpcUrl: env.EDMA_L1_RPC_URL || null,
    l2RpcUrl: env.EDMA_L2_RPC_URL || null,
    rollupRpcUrl: env.EDMA_ROLLUP_RPC_URL || null,
    host: env.EDMA_EXPORTER_HOST || "0.0.0.0",
    port: num(env.EDMA_EXPORTER_PORT, 9465),
    pollSeconds: num(env.EDMA_EXPORTER_POLL_SECONDS, 15),
    rpcTimeoutMs: num(env.EDMA_EXPORTER_RPC_TIMEOUT_MS, 10000),
    batchInbox: addr(env.EDMA_BATCH_INBOX),
    batcher: addr(env.EDMA_BATCHER_ADDRESS),
    proposer: addr(env.EDMA_PROPOSER_ADDRESS),
    batchLookbackBlocks: num(env.EDMA_BATCH_SCAN_LOOKBACK, 400),
    batchBlocksPerPoll: num(env.EDMA_BATCH_SCAN_MAX_PER_POLL, 40),
    logChunkBlocks: num(env.EDMA_LOG_CHUNK_BLOCKS, 5000),
    logChunksPerPoll: num(env.EDMA_LOG_CHUNKS_PER_POLL, 4),
    staleChecksPerPoll: num(env.EDMA_STALE_CHECKS_PER_POLL, 200),
    feeVaults: env.EDMA_FEE_VAULTS === "0" ? {} : FEE_VAULTS,
    accounts: uniq,
  };
}

module.exports = { loadConfig, resolveAddresses, parseAccounts, isAddress, FEE_VAULTS, L2_STANDARD_BRIDGE };
