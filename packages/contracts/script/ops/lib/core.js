// Shared parts of the operator tools in script/ops: argument parsing, the chain context
// (providers, ABIs, contracts of a deployment file), log scanning, findings and output.
// Not a runnable script. Node + ethers v6 only; nothing here imports Hardhat, so the tools run as
// plain `node` in a container (script/ops/run.sh) and in-process from the Hardhat tests, which
// pass their own provider, signers and ABIs.
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const EXIT = { OK: 0, FINDINGS: 1, USAGE: 2, ERROR: 3, REFUSED: 4 };

class UsageError extends Error {}
class RefusedError extends Error {}

const same = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();
const isAddr = (x) => typeof x === "string" && ethers.isAddress(x);
const ZERO = ethers.ZeroAddress;
const nonZero = (a) => isAddr(a) && !same(a, ZERO);
const short = (a) => (isAddr(a) ? `${a.slice(0, 6)}…${a.slice(-4)}` : String(a));

/// Contracts whose ABI the tools need. Names as in src/ (and as the SDK's ABIS map names them).
const CONTRACT_NAMES = [
  "PoVRegistry", "PoVGate", "OneClaimLedger", "EDSD", "TradeSettlement", "FeeRouter", "BurnReserve",
  "EnergyLedger", "EnergyCertificate", "EnergyApplication", "PoVExporter", "PoVMirror",
  "L1EDSD", "L2EDM", "L1EDMBurnLedger",
];
/// The five AccessControlDefaultAdminRules contracts on L2 and the roles they define.
const AC_CONTRACTS = {
  EDSD: ["DEFAULT_ADMIN_ROLE", "CONTROLLER_ROLE", "REDEEMER_ROLE", "PAUSER_ROLE"],
  FeeRouter: ["DEFAULT_ADMIN_ROLE"],
  TradeSettlement: ["DEFAULT_ADMIN_ROLE", "OPERATOR_ROLE", "PAUSER_ROLE"],
  BurnReserve: ["DEFAULT_ADMIN_ROLE", "OPERATOR_ROLE", "PAUSER_ROLE"],
  EnergyApplication: ["DEFAULT_ADMIN_ROLE", "OPERATOR_ROLE", "PAUSER_ROLE"],
};
const L1_AC_CONTRACTS = { L1EDSD: ["DEFAULT_ADMIN_ROLE", "PAUSER_ROLE"] };
/// role hash → name, for every role name used anywhere in the system.
const ROLE_BY_HASH = Object.fromEntries(
  ["CONTROLLER_ROLE", "REDEEMER_ROLE", "PAUSER_ROLE", "OPERATOR_ROLE", "MINTER_ROLE", "BURNER_ROLE"].map((n) => [ethers.id(n), n])
);
ROLE_BY_HASH[ethers.ZeroHash] = "DEFAULT_ADMIN_ROLE";
const roleHash = (name) => (name === "DEFAULT_ADMIN_ROLE" ? ethers.ZeroHash : ethers.id(name));
const roleName = (hash) => ROLE_BY_HASH[String(hash).toLowerCase()] || ROLE_BY_HASH[hash] || String(hash);

// ─── Arguments ────────────────────────────────────────────────────────────────
/// Parse `argv` against `spec` ({ name: "bool" | "string" | "list" }). Accepts `--name value`,
/// `--name=value`; a "list" may be repeated or comma separated. Unknown options are usage errors.
function parseArgs(argv, spec) {
  const out = { _: [] };
  for (const [k, t] of Object.entries(spec)) if (t === "list") out[k] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { out._.push(a); continue; }
    let [name, inline] = a.slice(2).split(/=(.*)/s, 2);
    const type = spec[name];
    if (!type) throw new UsageError(`unknown option --${name}`);
    if (type === "bool") {
      if (inline !== undefined) throw new UsageError(`--${name} takes no value`);
      out[name] = true;
      continue;
    }
    const value = inline !== undefined ? inline : argv[++i];
    if (value === undefined || (inline === undefined && value.startsWith("--"))) throw new UsageError(`--${name} needs a value`);
    if (type === "list") out[name].push(...value.split(",").map((s) => s.trim()).filter(Boolean));
    else out[name] = value;
  }
  return out;
}

function addressArg(value, what) {
  if (value === undefined || value === null || value === "") return undefined;
  if (!isAddr(value)) throw new UsageError(`${what}: not an address: ${value}`);
  return ethers.getAddress(value);
}

// ─── ABIs ─────────────────────────────────────────────────────────────────────
/// ABIs by contract name from (1) a Hardhat artifacts directory (any depth, `<Name>.json` with an
/// `abi`), else (2) the SDK's generated `dist/abis.js` (`ABIS`). Throws a usage error naming what
/// is missing.
function loadAbis({ abiDir, sdkDir } = {}) {
  const abis = {};
  if (abiDir) {
    if (!fs.existsSync(abiDir)) throw new UsageError(`--abi-dir ${abiDir} does not exist`);
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith(".json") && !e.name.endsWith(".dbg.json")) {
          const name = e.name.slice(0, -5);
          if (!CONTRACT_NAMES.includes(name) || abis[name]) continue;
          try {
            const j = JSON.parse(fs.readFileSync(p, "utf8"));
            if (Array.isArray(j.abi)) abis[name] = j.abi;
          } catch (_) { /* not an artifact */ }
        }
      }
    };
    walk(abiDir);
  } else {
    const candidates = [sdkDir, process.env.EDMA_SDK_DIR, path.resolve(__dirname, "../../../../sdk")].filter(Boolean);
    const dir = candidates.find((d) => fs.existsSync(path.join(d, "dist", "abis.js")));
    if (!dir) throw new UsageError("no ABIs: give --abi-dir <hardhat artifacts> or mount the SDK (EDMA_SDK_DIR with dist/abis.js)");
    const { ABIS } = require(path.join(dir, "dist", "abis.js"));
    for (const n of CONTRACT_NAMES) if (ABIS[n]) abis[n] = [...ABIS[n]];
  }
  const missing = CONTRACT_NAMES.filter((n) => !abis[n]);
  if (missing.length) throw new UsageError(`ABIs missing for ${missing.join(", ")}`);
  return abis;
}

/// ABIs from a Hardhat runtime environment (tests).
function abisFromHre(hre) {
  return Object.fromEntries(CONTRACT_NAMES.map((n) => [n, hre.artifacts.readArtifactSync(n).abi]));
}

// ─── Context ──────────────────────────────────────────────────────────────────
/// Everything a tool needs to read a deployment: the file, the L2 provider and (optional) the L1
/// provider, the ABIs, and handles on every contract the file names.
///   deps: { l2, l1, abis, signers: { l2, l1 }, out, now }
async function makeContext(deployment, deps) {
  if (!deps.l2) throw new UsageError("no L2 provider");
  const ctx = {
    dep: deployment, l2: deps.l2, l1: deps.l1 || null, abis: deps.abis, signers: deps.signers || {},
    networkName: deployment.network || "unknown", l1Error: deps.l1Error || null,
  };
  const chainId = Number((await ctx.l2.getNetwork()).chainId);
  ctx.chainId = chainId;
  if (Number(deployment.chainId) !== chainId) {
    throw new UsageError(`the deployment file is for chain ${deployment.chainId}, the L2 RPC answers chain ${chainId}`);
  }
  if (ctx.l1) {
    try {
      ctx.l1ChainId = Number((await ctx.l1.getNetwork()).chainId);
    } catch (e) {
      ctx.l1Error = `L1 RPC not reachable: ${msg(e)}`;
      ctx.l1 = null;
    }
  }
  const c = deployment.contracts || {};
  ctx.at = (name, address, chain = "l2") => new ethers.Contract(address, ctx.abis[name], chain === "l1" ? ctx.l1 : ctx.l2);
  ctx.c = {};
  for (const n of ["PoVRegistry", "PoVGate", "OneClaimLedger", "EDSD", "TradeSettlement", "FeeRouter", "BurnReserve",
    "EnergyLedger", "EnergyCertificate", "EnergyApplication", "PoVExporter"]) {
    if (isAddr(c[n])) ctx.c[n] = ctx.at(n, c[n]);
  }
  const mirror = (deployment.export || {}).mirror;
  if (isAddr(mirror) && ctx.l1) ctx.c.PoVMirror = ctx.at("PoVMirror", mirror, "l1");
  const b = deployment.bridge;
  if (b) {
    if (isAddr(b.L1EDSD) && ctx.l1) ctx.c.L1EDSD = ctx.at("L1EDSD", b.L1EDSD, "l1");
    if (isAddr(b.L2EDM)) ctx.c.L2EDM = ctx.at("L2EDM", b.L2EDM);
    if (isAddr(b.L1EDMBurnLedger) && ctx.l1) ctx.c.L1EDMBurnLedger = ctx.at("L1EDMBurnLedger", b.L1EDMBurnLedger, "l1");
  }
  ctx.latest = await ctx.l2.getBlockNumber();
  return ctx;
}

/// The `hre` that script/lib/deploy.js verifyWiring reads: ethers with this context's provider
/// and a getContractAt built from this context's ABIs. Read-only.
function hreShim(ctx) {
  const e = Object.create(ethers);
  e.provider = ctx.l2;
  e.getContractAt = async (name, address) => {
    if (!ctx.abis[name]) throw new Error(`no ABI for ${name}`);
    return new ethers.Contract(address, ctx.abis[name], ctx.l2);
  };
  return { ethers: e, network: { name: ctx.networkName } };
}

/// Load a deployment file (addresses.json). Usage error if missing or not JSON.
function readDeployment(file) {
  if (!file) throw new UsageError("no deployment file: give --deployment <addresses.json>");
  if (!fs.existsSync(file)) throw new UsageError(`deployment file not found: ${file}`);
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new UsageError(`deployment file ${file} is not JSON: ${e.message}`);
  }
}

function defaultDeploymentPath() {
  if (process.env.EDMA_DEPLOYMENT) return process.env.EDMA_DEPLOYMENT;
  for (const p of ["/deployments/devnet/addresses.json", path.resolve(__dirname, "../../../../../deployments/devnet/addresses.json")]) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

function msg(e) {
  return String(e?.shortMessage || e?.reason || e?.message || e).split("\n")[0];
}

// ─── Logs ─────────────────────────────────────────────────────────────────────
/// eth_getLogs over [fromBlock, toBlock] in chunks; a chunk the node refuses as too large is
/// halved and retried.
async function getLogsChunked(provider, filter, fromBlock, toBlock, chunk = 50_000) {
  const logs = [];
  let from = Number(fromBlock);
  const to = Number(toBlock);
  let size = Math.max(1, Number(chunk));
  while (from <= to) {
    const end = Math.min(to, from + size - 1);
    try {
      logs.push(...(await provider.getLogs({ ...filter, fromBlock: from, toBlock: end })));
      from = end + 1;
    } catch (e) {
      if (size === 1) throw e;
      size = Math.max(1, Math.floor(size / 2));
    }
  }
  return logs;
}

/// The first block at which `address` has code (binary search over eth_getCode). Returns 0 if the
/// node cannot answer for old blocks (not an archive node) — the scan then starts at genesis.
async function findDeployBlock(provider, address, latest) {
  try {
    if ((await provider.getCode(address, latest)) === "0x") return { block: 0, how: "no code at latest" };
    let lo = 0;
    let hi = Number(latest);
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if ((await provider.getCode(address, mid)) !== "0x") hi = mid;
      else lo = mid + 1;
    }
    return { block: lo, how: `first block with code at ${address}` };
  } catch (e) {
    return { block: 0, how: `history not available (${msg(e)}): from genesis` };
  }
}

/// The block the tools scan from: --from-block, else the deployment's PoVRegistry creation.
async function scanStart(ctx, opts = {}) {
  if (opts.fromBlock !== undefined && opts.fromBlock !== null && opts.fromBlock !== "") {
    return { block: Number(opts.fromBlock), how: "--from-block" };
  }
  if (ctx._scanStart) return ctx._scanStart;
  const reg = (ctx.dep.contracts || {}).PoVRegistry;
  ctx._scanStart = isAddr(reg) ? await findDeployBlock(ctx.l2, reg, ctx.latest) : { block: 0, how: "no PoVRegistry address" };
  return ctx._scanStart;
}

// ─── Findings ─────────────────────────────────────────────────────────────────
/// A finding: { check, severity: "error" | "warning", message, detail? }. Errors make a tool
/// exit 1; warnings are printed and counted only with --strict.
function findings() {
  const list = [];
  list.error = (check, message, detail) => list.push({ check, severity: "error", message, ...(detail ? { detail } : {}) });
  list.warn = (check, message, detail) => list.push({ check, severity: "warning", message, ...(detail ? { detail } : {}) });
  return list;
}
function exitFor(list, strict) {
  return list.some((f) => f.severity === "error" || (strict && f.severity === "warning")) ? EXIT.FINDINGS : EXIT.OK;
}

/// JSON with bigints as strings.
const toJson = (x) => JSON.stringify(x, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2);

function writeJsonFile(file, data) {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, toJson(data) + "\n");
}

/// A writer collecting or printing lines.
function outWriter(out) {
  if (typeof out === "function") return out;
  return (line = "") => process.stdout.write(line + "\n");
}

module.exports = {
  EXIT, UsageError, RefusedError, same, isAddr, nonZero, short, ZERO, msg,
  CONTRACT_NAMES, AC_CONTRACTS, L1_AC_CONTRACTS, ROLE_BY_HASH, roleHash, roleName,
  parseArgs, addressArg, loadAbis, abisFromHre, makeContext, hreShim, readDeployment, defaultDeploymentPath,
  getLogsChunked, findDeployBlock, scanStart, findings, exitFor, toJson, writeJsonFile, outWriter,
};
