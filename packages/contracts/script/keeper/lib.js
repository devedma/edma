// Pure parts of the revocation keeper: configuration, persisted state, budget rails, backoff,
// message selection, drift classification, health and Prometheus rendering. Nothing here talks
// to a chain; everything is unit-tested in test/keeper/keeper.lib.test.js.
"use strict";

const fs = require("fs");
const path = require("path");

const STATE_VERSION = 1;
const RECORD_STATUS = ["NONE", "VALID", "REVOKED"];
const VALID = 1;
const REVOKED = 2;

/// Stages of a tracked L2→L1 message.
///   sent              exported on L2, not proven on L1 (waiting for a proposal, or for the prove tx)
///   proven            proven on L1, waiting for the game / the delays, or for the finalize tx
///   finalized_failed  finalized, but the L1 messenger holds the message as failed (replay needed)
///   done              executed on L1 (or made unnecessary by another message that was)
///   superseded        another message of the same record carries the same status and is driven instead
///   ignored           carries nothing the keeper has to deliver (a VALID status, or a record L1 never saw VALID)
///   lost              finalized, neither successful nor failed on L1: cannot be delivered, a new export is needed
const STAGES = ["sent", "proven", "finalized_failed", "done", "superseded", "ignored", "lost"];
const ACTIVE_STAGES = ["sent", "proven", "finalized_failed"];

// ─── Configuration ───────────────────────────────────────────────────────────
const DEFAULTS = {
  l1Rpc: "http://l1:8545",
  l2Rpc: "http://l2:8545",
  deployment: null, // addresses.json (export.exporter, export.mirror, export.l1.messenger, contracts.PoVGate, blockNumber)
  exporter: null,
  gate: null,
  mirror: null,
  l1Messenger: null,
  portal: null,
  startBlock: null,
  stateFile: "/state/keeper-state.json",
  statusFile: null, // default: next to the state file
  safety: "safe", // latest | safe | finalized | <n> (n confirmations behind latest)
  pollSeconds: 6,
  sweepIntervalSeconds: 3600,
  logChunk: 5000,
  statusGasLimit: null, // default: the exporter's MIN_STATUS_GAS_LIMIT
  foreignGraceSeconds: 600,
  resolveGames: true,
  resolveGraceSeconds: 120,
  gasBufferPercent: 25,
  maxGasBufferPercent: 400,
  backoffBaseSeconds: 15,
  backoffMaxSeconds: 3600,
  txTimeoutSeconds: 300,
  maxL1GasPriceGwei: "100",
  maxL1SpendPerDayEth: "1.0",
  minL1BalanceEth: "0.4",
  maxL2GasPriceGwei: "10",
  maxL2SpendPerDayEth: "0.05",
  minL2BalanceEth: "0.01",
  httpPort: 9464,
  httpHost: "127.0.0.1",
  // Bridge tokens (optional; script/bridge). Addresses default to the bridge file
  // (bridge-addresses.json of script/bridge, or a `bridge` section of the deployment file).
  bridgeFile: null,
  edsd: null, // EDSD on L2 (default: contracts.EDSD of the deployment file)
  l1Edsd: null, // L1EDSD on L1
  l2Edm: null, // L2EDM on L2 (default: the deployment's EDM when it is an L2EDM)
  burnReserve: null, // BurnReserve on L2 (default: contracts.BurnReserve of the deployment file)
  l2StandardBridge: "0x4200000000000000000000000000000000000010",
  reportBurns: false, // after BuybackClosed: L2EDM.reportBurned and carry the report to L1EDMBurnLedger
  burnReportGasLimit: 400000, // minGasLimit of the report (L2EDM.MIN_REPORT_GAS_LIMIT is 400,000 since the Amsterdam re-sizing)
  // How finalize transactions get their gas limit: "estimate" (from the estimation address, plus
  // the buffer: what a successful relay needs) or "floor" (the least gas limit the portal accepts,
  // so the target gets only what the message's minGasLimit guarantees — a test of the floors, for
  // rehearsals; a message that fails there is replayed with the estimate).
  finalizeGas: "estimate",
  bridgeChecks: true, // alerts: L1EDSD supply above the escrow, bridge messages failed on L1
  once: false,
  sweepNow: false,
};

const ENV = {
  EDMA_L1_RPC_URL: "l1Rpc",
  EDMA_L2_RPC_URL: "l2Rpc",
  EDMA_ADDRESSES: "deployment",
  EDMA_KEEPER_EXPORTER: "exporter",
  EDMA_KEEPER_GATE: "gate",
  EDMA_KEEPER_MIRROR: "mirror",
  EDMA_KEEPER_L1_MESSENGER: "l1Messenger",
  EDMA_KEEPER_PORTAL: "portal",
  EDMA_KEEPER_START_BLOCK: "startBlock",
  EDMA_KEEPER_STATE: "stateFile",
  EDMA_KEEPER_STATUS_FILE: "statusFile",
  EDMA_KEEPER_SAFETY: "safety",
  EDMA_KEEPER_POLL_SECONDS: "pollSeconds",
  EDMA_KEEPER_SWEEP_SECONDS: "sweepIntervalSeconds",
  EDMA_KEEPER_LOG_CHUNK: "logChunk",
  EDMA_KEEPER_STATUS_GAS_LIMIT: "statusGasLimit",
  EDMA_KEEPER_FOREIGN_GRACE_SECONDS: "foreignGraceSeconds",
  EDMA_KEEPER_RESOLVE_GAMES: "resolveGames",
  EDMA_KEEPER_RESOLVE_GRACE_SECONDS: "resolveGraceSeconds",
  EDMA_KEEPER_GAS_BUFFER_PERCENT: "gasBufferPercent",
  EDMA_KEEPER_MAX_GAS_BUFFER_PERCENT: "maxGasBufferPercent",
  EDMA_KEEPER_BACKOFF_BASE_SECONDS: "backoffBaseSeconds",
  EDMA_KEEPER_BACKOFF_MAX_SECONDS: "backoffMaxSeconds",
  EDMA_KEEPER_TX_TIMEOUT_SECONDS: "txTimeoutSeconds",
  EDMA_KEEPER_MAX_L1_GAS_PRICE_GWEI: "maxL1GasPriceGwei",
  EDMA_KEEPER_MAX_L1_SPEND_PER_DAY_ETH: "maxL1SpendPerDayEth",
  EDMA_KEEPER_MIN_L1_BALANCE_ETH: "minL1BalanceEth",
  EDMA_KEEPER_MAX_L2_GAS_PRICE_GWEI: "maxL2GasPriceGwei",
  EDMA_KEEPER_MAX_L2_SPEND_PER_DAY_ETH: "maxL2SpendPerDayEth",
  EDMA_KEEPER_MIN_L2_BALANCE_ETH: "minL2BalanceEth",
  EDMA_KEEPER_HTTP_PORT: "httpPort",
  EDMA_KEEPER_HTTP_HOST: "httpHost",
  EDMA_BRIDGE_ADDRESSES: "bridgeFile",
  EDMA_KEEPER_EDSD: "edsd",
  EDMA_KEEPER_L1_EDSD: "l1Edsd",
  EDMA_KEEPER_L2_EDM: "l2Edm",
  EDMA_KEEPER_BURN_RESERVE: "burnReserve",
  EDMA_KEEPER_L2_STANDARD_BRIDGE: "l2StandardBridge",
  EDMA_KEEPER_REPORT_BURNS: "reportBurns",
  EDMA_KEEPER_BURN_REPORT_GAS_LIMIT: "burnReportGasLimit",
  EDMA_KEEPER_FINALIZE_GAS: "finalizeGas",
  EDMA_KEEPER_BRIDGE_CHECKS: "bridgeChecks",
};

/// Keys that hold secrets. They are accepted from the environment only, never from the JSON
/// file echo, and never appear in logs, the status file or the HTTP endpoints.
const SECRET_ENV = ["EDMA_KEEPER_KEY", "EDMA_KEEPER_L1_KEY", "EDMA_KEEPER_L2_KEY"];

const INTEGER_KEYS = [
  "pollSeconds", "sweepIntervalSeconds", "logChunk", "foreignGraceSeconds", "resolveGraceSeconds", "gasBufferPercent",
  "maxGasBufferPercent", "backoffBaseSeconds", "backoffMaxSeconds", "txTimeoutSeconds", "httpPort", "burnReportGasLimit",
];
const AMOUNT_KEYS = {
  maxL1GasPriceGwei: 9, maxL1SpendPerDayEth: 18, minL1BalanceEth: 18,
  maxL2GasPriceGwei: 9, maxL2SpendPerDayEth: 18, minL2BalanceEth: 18,
};

/// "1.5" with `decimals` → bigint. No floats: a budget must not be rounded by IEEE arithmetic.
function parseUnits(text, decimals) {
  const s = String(text).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`not a decimal number: ${text}`);
  const [whole, frac = ""] = s.split(".");
  if (frac.length > decimals) throw new Error(`too many decimals in ${text} (at most ${decimals})`);
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
}

function formatUnits(value, decimals) {
  const v = BigInt(value);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const base = 10n ** BigInt(decimals);
  const frac = (abs % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${abs / base}${frac ? "." + frac : ""}`;
}

function parseSafety(value) {
  const s = String(value).trim().toLowerCase();
  if (["latest", "safe", "finalized"].includes(s)) return { tag: s, confirmations: 0 };
  if (/^\d+$/.test(s)) return { tag: null, confirmations: Number(s) };
  throw new Error(`safety must be latest, safe, finalized or a number of confirmations, got: ${value}`);
}

function parseBool(v) {
  if (typeof v === "boolean") return v;
  const s = String(v).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  throw new Error(`not a boolean: ${v}`);
}

/// Build the configuration: defaults ← JSON file ← environment ← command line.
/// `argv` understands --once, --sweep, --config <file>, --state <file>, --safety <level>, --http-port <n>.
function loadConfig({ env = {}, argv = [], readFile = (f) => fs.readFileSync(f, "utf8") } = {}) {
  const cli = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === "--once") cli.once = true;
    else if (a === "--sweep") cli.sweepNow = true;
    else if (a === "--help" || a === "-h") cli.help = true;
    else if (a === "--config") cli.configFile = value();
    else if (a === "--state") cli.stateFile = value();
    else if (a === "--safety") cli.safety = value();
    else if (a === "--http-port") cli.httpPort = value();
    else throw new Error(`unknown argument: ${a}`);
  }
  const configFile = cli.configFile || env.EDMA_KEEPER_CONFIG || null;
  let fromFile = {};
  if (configFile) {
    fromFile = JSON.parse(readFile(configFile));
    for (const k of Object.keys(fromFile)) {
      if (/key|secret|mnemonic/i.test(k)) throw new Error(`the config file must not contain secrets (${k}): give keys through the environment`);
      if (!(k in DEFAULTS)) throw new Error(`unknown key in the config file: ${k}`);
    }
  }
  const fromEnv = {};
  for (const [name, key] of Object.entries(ENV)) if (env[name] !== undefined && env[name] !== "") fromEnv[key] = env[name];
  delete cli.configFile;
  const help = cli.help;
  delete cli.help;
  const c = { ...DEFAULTS, ...fromFile, ...fromEnv, ...cli };

  for (const k of INTEGER_KEYS) {
    const n = Number(c[k]);
    if (!Number.isInteger(n) || n < 0) throw new Error(`${k} must be a non-negative integer, got: ${c[k]}`);
    c[k] = n;
  }
  if (c.pollSeconds <= 0) throw new Error("pollSeconds must be positive");
  if (c.logChunk <= 0) throw new Error("logChunk must be positive");
  if (c.startBlock !== null) {
    c.startBlock = Number(c.startBlock);
    if (!Number.isInteger(c.startBlock) || c.startBlock < 0) throw new Error("startBlock must be a non-negative integer");
  }
  if (c.statusGasLimit !== null) {
    c.statusGasLimit = Number(c.statusGasLimit);
    if (!Number.isInteger(c.statusGasLimit) || c.statusGasLimit <= 0) throw new Error("statusGasLimit must be a positive integer");
  }
  c.resolveGames = parseBool(c.resolveGames);
  c.reportBurns = parseBool(c.reportBurns);
  c.bridgeChecks = parseBool(c.bridgeChecks);
  for (const k of ["edsd", "l1Edsd", "l2Edm", "burnReserve", "l2StandardBridge"]) {
    if (c[k] !== null && !/^0x[0-9a-fA-F]{40}$/.test(String(c[k]))) throw new Error(`${k} must be an address, got: ${c[k]}`);
  }
  if (c.burnReportGasLimit < 400000) throw new Error(`burnReportGasLimit must be at least 400000 (L2EDM.MIN_REPORT_GAS_LIMIT), got: ${c.burnReportGasLimit}`);
  c.finalizeGas = String(c.finalizeGas).toLowerCase();
  if (!["estimate", "floor"].includes(c.finalizeGas)) throw new Error(`finalizeGas must be "estimate" or "floor", got: ${c.finalizeGas}`);
  c.safetyLevel = parseSafety(c.safety);
  c.safety = String(c.safety).toLowerCase();
  c.limits = {
    l1: {
      maxGasPriceWei: parseUnits(c.maxL1GasPriceGwei, AMOUNT_KEYS.maxL1GasPriceGwei),
      maxSpendPerDayWei: parseUnits(c.maxL1SpendPerDayEth, 18),
      minBalanceWei: parseUnits(c.minL1BalanceEth, 18),
    },
    l2: {
      maxGasPriceWei: parseUnits(c.maxL2GasPriceGwei, AMOUNT_KEYS.maxL2GasPriceGwei),
      maxSpendPerDayWei: parseUnits(c.maxL2SpendPerDayEth, 18),
      minBalanceWei: parseUnits(c.minL2BalanceEth, 18),
    },
  };
  if (!c.statusFile && c.stateFile) c.statusFile = path.join(path.dirname(c.stateFile), "keeper-status.json");
  c.configFile = configFile;
  c.help = Boolean(help);
  return c;
}

/// The URL without credentials, path or query: what may appear in logs and health output.
function redactUrl(url) {
  try {
    const u = new URL(String(url));
    return `${u.protocol}//${u.hostname}${u.port ? ":" + u.port : ""}`;
  } catch (_) {
    return "[unparseable url]";
  }
}

/// The configuration as it may be printed: no keys, RPC URLs reduced to scheme and host.
function publicConfig(c) {
  const out = {};
  for (const k of Object.keys(DEFAULTS)) out[k] = c[k];
  out.l1Rpc = redactUrl(c.l1Rpc);
  out.l2Rpc = redactUrl(c.l2Rpc);
  return out;
}

/// First line of an error, with every given secret (keys, full RPC URLs) blanked out.
function safeError(error, secrets = []) {
  let msg = String((error && (error.shortMessage || error.message)) || error).split("\n")[0];
  for (const s of secrets) {
    if (!s || String(s).length < 6) continue;
    msg = msg.split(String(s)).join("[redacted]");
    const bare = String(s).replace(/^0x/, "");
    if (bare.length >= 32) msg = msg.split(bare).join("[redacted]");
  }
  // Any 32-byte hex string preceded by "key" wording, and URLs with credentials, whatever their origin.
  msg = msg.replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/g, "$1[redacted]@");
  return msg.length > 500 ? msg.slice(0, 500) + "…" : msg;
}

// ─── Persisted state ─────────────────────────────────────────────────────────
function emptyState(identity = null) {
  return {
    version: STATE_VERSION,
    identity, // { l1ChainId, l2ChainId, exporter, gate, mirror }: a state file is never reused for another deployment
    checkpoint: null, // { block, hash }: last L2 block whose events were processed
    records: {}, // recordId → { firstExportBlock, everValid, pending, revokedAtBlock, revokedAtTime, exportTx, deliveredAt }
    messages: {}, // `${recordId}:${nonce}` → message (see newMessage)
    ledger: [], // transactions sent: { t, chain, action, hash, worstCaseWei, feeWei, gasUsed }
    totals: { l1: { txs: 0, gasUsed: "0", feeWei: "0" }, l2: { txs: 0, gasUsed: "0", feeWei: "0" } },
    counters: {
      ticks: 0, tickErrors: 0, reorgs: 0, exportsSent: 0, exportsSkippedAlreadySent: 0, revocationsSeen: 0,
      revocationsIgnoredNotExported: 0, delivered: 0, l1Actions: 0, l1ActionErrors: 0, budgetRefusals: 0, sweeps: 0,
      sweepMissed: 0, buybacksSeen: 0, burnReportsSent: 0, burnReportsDelivered: 0,
    },
    sweep: null, // { at, head, records, inSync, drift: [...] }
    lastDelivery: null,
    burns: {}, // `burn:${totalBurned}` → message of kind "burn-report" (see newMessage)
    burnDue: false, // a BuybackClosed was seen since the last report
    bridgeWatch: {}, // `${l2TxHash}:${logIndex}` → an L2→L1 bridge withdrawal of EDSD or EDM (alerts only)
    alerts: [], // [{ kind, severity: "failing"|"problem", detail }] from the last bridge check
    bridgeCheck: null, // { at, l1EdsdSupply, escrow } of the last check
  };
}

const messageKey = (recordId, nonce) => `${String(recordId).toLowerCase()}:${String(nonce)}`;

function newMessage(f) {
  return {
    recordId: String(f.recordId).toLowerCase(), nonce: String(f.nonce), kind: f.kind, status: Number(f.status), sender: f.sender,
    own: Boolean(f.own), l2TxHash: f.l2TxHash, l2Block: Number(f.l2Block), l2BlockHash: f.l2BlockHash, l2Time: f.l2Time ?? null,
    stage: "sent", stageSince: f.now ?? null, blocker: null, attempts: {}, nextAttemptAt: 0, lastError: null,
    actionableSince: {}, txs: [], doneAt: null, doneBy: null,
  };
}

function loadState(file) {
  if (!fs.existsSync(file)) return null;
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  if (state.version !== STATE_VERSION) throw new Error(`state file ${file} has version ${state.version}, this keeper writes version ${STATE_VERSION}`);
  const base = emptyState();
  return {
    ...base, ...state, counters: { ...base.counters, ...state.counters }, totals: { ...base.totals, ...state.totals },
    burns: state.burns || {}, bridgeWatch: state.bridgeWatch || {}, alerts: state.alerts || [],
  };
}

/// Atomic: write a temporary file in the same directory, fsync, rename over the old one. A crash
/// leaves either the old state or the new one, never half a file.
function saveState(file, state) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(state, null, 1) + "\n");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

function checkIdentity(state, identity) {
  if (!state.identity) return;
  for (const k of Object.keys(identity)) {
    if (String(state.identity[k]).toLowerCase() !== String(identity[k]).toLowerCase()) {
      throw new Error(`the state file belongs to another deployment: ${k} is ${state.identity[k]} there, ${identity[k]} here`);
    }
  }
}

// ─── Budget rails ────────────────────────────────────────────────────────────
const DAY = 86400;

/// Wei committed in the 24 hours before `now`: the fee actually paid for booked transactions, the
/// worst case (gas limit × fee cap) for transactions whose receipt has not been read yet.
function spentInWindow(ledger, chain, now, window = DAY) {
  let sum = 0n;
  for (const e of ledger) {
    if (e.chain !== chain || e.t <= now - window) continue;
    sum += BigInt(e.feeWei !== null && e.feeWei !== undefined ? e.feeWei : e.worstCaseWei);
  }
  return sum;
}

/// Decide whether a transaction may be sent. `gasPriceWei` is the network's current price,
/// `worstCaseWei` the most the transaction can cost. Returns { ok, reason, feeCapWei }.
function checkBudget({ limits, ledger, chain, now, gasPriceWei, worstCaseWei, balanceWei }) {
  const name = chain.toUpperCase();
  if (limits.maxGasPriceWei > 0n && BigInt(gasPriceWei) > limits.maxGasPriceWei) {
    return {
      ok: false,
      reason: `${name} gas price ${formatUnits(gasPriceWei, 9)} gwei is above the cap of ${formatUnits(limits.maxGasPriceWei, 9)} gwei`,
    };
  }
  const spent = spentInWindow(ledger, chain, now);
  if (limits.maxSpendPerDayWei > 0n && spent + BigInt(worstCaseWei) > limits.maxSpendPerDayWei) {
    return {
      ok: false,
      reason: `${name} spend in the last 24 h is ${formatUnits(spent, 18)} ETH; this transaction could add ${formatUnits(worstCaseWei, 18)} and pass the daily limit of ${formatUnits(limits.maxSpendPerDayWei, 18)} ETH`,
    };
  }
  if (balanceWei !== undefined && balanceWei !== null && BigInt(balanceWei) < BigInt(worstCaseWei)) {
    return { ok: false, reason: `${name} balance ${formatUnits(balanceWei, 18)} ETH cannot cover a transaction of up to ${formatUnits(worstCaseWei, 18)} ETH` };
  }
  return { ok: true, reason: null };
}

/// Drop ledger entries older than `keep` seconds (their totals stay in state.totals).
function pruneLedger(ledger, now, keep = 8 * DAY) {
  return ledger.filter((e) => e.t > now - keep || e.feeWei === null || e.feeWei === undefined);
}

class BudgetError extends Error {
  constructor(message) {
    super(message);
    this.name = "BudgetError";
    this.budget = true;
  }
}

// ─── Retry ───────────────────────────────────────────────────────────────────
/// Seconds to wait before attempt number `attempts + 1`: base × 2^(attempts−1), capped.
function backoffSeconds(attempts, base, max) {
  if (attempts <= 0) return 0;
  const s = base * 2 ** Math.min(attempts - 1, 30);
  return Math.min(s, max);
}

/// Gas buffer (percent on top of the estimate) for attempt number `attempt` (0 = first):
/// doubles with every failed attempt, capped.
function gasBufferFor(attempt, base, max) {
  return Math.min(base * 2 ** Math.min(attempt, 20), max);
}

// ─── Which message carries a record's revocation ─────────────────────────────
/// Among the messages of ONE record, decide what each is for. The keeper has to bring a
/// revocation to L1 only if L1 can have seen the record as VALID (`everValid`). It then drives
/// exactly one message: the REVOKED-carrying one with the lowest nonce. That rule is the same
/// for every keeper and cannot be moved by anybody sending more messages later (nonces only
/// grow), so a flood of `exportStatus` calls costs the keeper nothing on L1.
/// Returns { drive: key|null, roles: { key: "drive"|"superseded"|"ignored" } }.
function assignRoles(messages, everValid) {
  const roles = {};
  let drive = null;
  const sorted = [...messages].sort((a, b) => (BigInt(a.nonce) < BigInt(b.nonce) ? -1 : 1));
  for (const m of sorted) {
    const key = messageKey(m.recordId, m.nonce);
    if (m.status !== REVOKED || !everValid) roles[key] = "ignored";
    else if (drive === null) {
      drive = key;
      roles[key] = "drive";
    } else roles[key] = "superseded";
  }
  return { drive, roles };
}

// ─── Reconciliation ──────────────────────────────────────────────────────────
/// Compare the three views of one exported record. Returns { kind, note } where kind is
///   in_sync             L1 shows what the gate shows
///   stale_unsent        the gate's status differs from the last status sent: exportStatus is due
///   in_flight           sent, not yet on L1, and the keeper tracks the message
///   undelivered         sent, not on L1, and the keeper tracked no message for it (somebody else's export)
///   not_on_l1           the record itself never arrived on L1 and it is VALID on L2: nothing to correct
///   inconsistent        L1 shows REVOKED while the gate shows VALID: must not happen
function classifyDrift({ gateStatus, lastSent, mirrorStatus, mirrorKnown, mirrorNonce, exportCount, tracked }) {
  const g = Number(gateStatus), s = Number(lastSent), m = Number(mirrorStatus);
  if (m === REVOKED && g !== REVOKED) return { kind: "inconsistent", note: "the mirror shows REVOKED, the gate does not" };
  if (g !== s) return { kind: "stale_unsent", note: `gate ${RECORD_STATUS[g]}, last sent ${RECORD_STATUS[s]}` };
  if (g === REVOKED && m !== REVOKED) {
    // A status can arrive before its record: then statusOf is NONE but the nonce shows it arrived.
    if (!mirrorKnown && BigInt(mirrorNonce) >= BigInt(exportCount)) return { kind: "in_sync", note: "revocation on L1 ahead of the record" };
    return tracked
      ? { kind: "in_flight", note: "revocation sent, not yet executed on L1" }
      : { kind: "undelivered", note: "revocation sent by somebody, not on L1, not tracked" };
  }
  if (!mirrorKnown) return { kind: "not_on_l1", note: "the record was exported but never relayed" };
  return { kind: "in_sync", note: null };
}

// ─── EDM burns and bridge alerts ─────────────────────────────────────────────
/// Whether L2EDM.reportBurned should be sent now: a buyback closed (or a sweep runs) and the
/// counter on L2 is ahead of the last value sent. Nothing is sent while an earlier report of
/// the same value or a higher one is still on its way.
function burnReportDue({ totalBurned, lastReportedBurned, triggered }) {
  return Boolean(triggered) && BigInt(totalBurned) > BigInt(lastReportedBurned);
}

/// Which burn report to carry to L1: the ledger keeps the highest value, so only the highest
/// report not yet covered by the ledger matters; lower ones are superseded.
/// `reports` [{ key, total }], `onL1` the ledger's burnedOnL2. Returns { drive, done: [keys], superseded: [keys] }.
function planBurnReports(reports, onL1) {
  const l1 = BigInt(onL1);
  const done = [], superseded = [];
  let drive = null;
  for (const r of [...reports].sort((a, b) => (BigInt(a.total) > BigInt(b.total) ? -1 : 1))) {
    if (BigInt(r.total) <= l1) done.push(r.key);
    else if (drive === null) drive = r.key;
    else superseded.push(r.key);
  }
  return { drive, done, superseded };
}

/// Alerts of the bridge check. `l1EdsdSupply` / `escrow` may be null (not configured);
/// `watch` the bridge withdrawals seen on L2 with their L1 state.
function bridgeAlerts({ l1EdsdSupply = null, escrow = null, watch = [] }) {
  const alerts = [];
  if (l1EdsdSupply !== null && escrow !== null && BigInt(l1EdsdSupply) > BigInt(escrow)) {
    alerts.push({
      kind: "l1edsd_supply_exceeds_escrow", severity: "failing",
      detail: `L1EDSD.totalSupply() ${formatUnits(l1EdsdSupply, 6)} is above the USDvf the L2StandardBridge holds for it (${formatUnits(escrow, 6)}): USDvf on Ethereum is not fully backed`,
    });
  }
  for (const w of watch) {
    if (w.failed && !w.relayed) {
      alerts.push({
        kind: "bridge_message_failed", severity: "problem",
        detail: `${w.label} (L2 tx ${w.l2TxHash}) was finalized on L1 and FAILED in the messenger: it must be replayed (relayMessage)`,
      });
    }
  }
  return alerts;
}

// ─── Health ──────────────────────────────────────────────────────────────────
function countStages(messages) {
  const by = Object.fromEntries(STAGES.map((s) => [s, 0]));
  for (const m of Object.values(messages)) by[m.stage] = (by[m.stage] || 0) + 1;
  return by;
}

/// The oldest revocation that is known on L2 and not yet effective on L1.
function oldestPendingRevocation(records, now) {
  let oldest = null;
  for (const [recordId, r] of Object.entries(records)) {
    if (!r.revokedAtTime || r.deliveredAt || !r.everValid) continue;
    if (!oldest || r.revokedAtTime < oldest.revokedAt) oldest = { recordId, revokedAt: r.revokedAtTime, revokedAtBlock: r.revokedAtBlock };
  }
  return oldest ? { ...oldest, ageSeconds: Math.max(0, Math.floor(now - oldest.revokedAt)) } : null;
}

/// Assemble the health document from the state and the live readings the keeper took.
/// `live`: { now, startedAt, address, l1, l2, limits, lastTick, config, transport }.
function buildHealth(state, live) {
  const now = live.now;
  const problems = [];
  const failing = [];
  const budget = {};
  for (const chain of ["l1", "l2"]) {
    const lim = live.limits[chain];
    const c = live[chain] || {};
    const spent = spentInWindow(state.ledger, chain, now);
    const overPrice = c.gasPriceWei !== undefined && c.gasPriceWei !== null && lim.maxGasPriceWei > 0n && BigInt(c.gasPriceWei) > lim.maxGasPriceWei;
    const overSpend = lim.maxSpendPerDayWei > 0n && spent >= lim.maxSpendPerDayWei;
    const refusal = c.lastRefusal && now - c.lastRefusal.at < 3 * live.config.pollSeconds + 60 ? c.lastRefusal.reason : null;
    const refusing = Boolean(overPrice || overSpend || refusal);
    const reason = overPrice
      ? `${chain.toUpperCase()} gas price ${formatUnits(c.gasPriceWei, 9)} gwei is above the cap of ${formatUnits(lim.maxGasPriceWei, 9)} gwei`
      : overSpend
      ? `${chain.toUpperCase()} daily spend limit of ${formatUnits(lim.maxSpendPerDayWei, 18)} ETH is used up`
      : refusal;
    const balanceLow = c.balanceWei !== undefined && c.balanceWei !== null && BigInt(c.balanceWei) < lim.minBalanceWei;
    budget[chain] = {
      spentLast24hWei: spent.toString(), spentLast24hEth: formatUnits(spent, 18),
      maxSpendPerDayEth: formatUnits(lim.maxSpendPerDayWei, 18), maxGasPriceGwei: formatUnits(lim.maxGasPriceWei, 9),
      gasPriceGwei: c.gasPriceWei !== undefined && c.gasPriceWei !== null ? formatUnits(c.gasPriceWei, 9) : null,
      refusing, reason: refusing ? reason : null,
      balanceWei: c.balanceWei !== undefined && c.balanceWei !== null ? String(c.balanceWei) : null,
      balanceEth: c.balanceWei !== undefined && c.balanceWei !== null ? formatUnits(c.balanceWei, 18) : null,
      minBalanceEth: formatUnits(lim.minBalanceWei, 18), balanceLow,
      totalFeeEth: formatUnits(state.totals[chain].feeWei, 18), totalGasUsed: state.totals[chain].gasUsed, totalTxs: state.totals[chain].txs,
    };
    if (refusing) problems.push(`refusing to send on ${chain.toUpperCase()}: ${reason}`);
    if (balanceLow) problems.push(`${chain.toUpperCase()} balance ${formatUnits(c.balanceWei, 18)} ETH is below the alarm level of ${formatUnits(lim.minBalanceWei, 18)} ETH`);
  }
  if (live.l1 && live.l1.paused) problems.push("the L1 messenger is paused: nothing can be proven, finalized or relayed until the rollup is unpaused");

  const byStage = countStages(state.messages);
  const pending = Object.values(state.messages)
    .filter((m) => ACTIVE_STAGES.includes(m.stage))
    .map((m) => ({
      recordId: m.recordId, nonce: m.nonce, kind: m.kind, stage: m.stage, own: m.own, blocker: m.blocker, lastError: m.lastError,
      attempts: m.attempts, l2TxHash: m.l2TxHash, l2Block: m.l2Block,
      ageSeconds: m.l2Time ? Math.max(0, Math.floor(now - m.l2Time)) : null,
    }));
  const lost = Object.values(state.messages).filter((m) => m.stage === "lost");
  if (lost.length) problems.push(`${lost.length} message(s) are finalized on L1 without having been executed and cannot be replayed`);
  const recs = Object.values(state.records);
  const oldest = oldestPendingRevocation(state.records, now);
  const drift = state.sweep ? state.sweep.drift.filter((d) => ["stale_unsent", "undelivered", "inconsistent"].includes(d.kind)) : [];
  if (drift.some((d) => d.kind === "inconsistent")) problems.push("the reconciliation sweep found a record that is REVOKED on L1 and not on L2");

  for (const a of state.alerts || []) (a.severity === "failing" ? failing : problems).push(a.detail);
  const burnMsgs = Object.values(state.burns || {});
  const lostBurns = burnMsgs.filter((m) => m.stage === "lost");
  if (lostBurns.length) problems.push(`${lostBurns.length} burn report(s) are finalized on L1 without having been executed`);

  const lt = live.lastTick || {};
  if (lt.consecutiveErrors >= 3) failing.push(`the last ${lt.consecutiveErrors} passes failed: ${lt.error}`);
  if (lt.at && !live.config.once && now - lt.at > Math.max(60, 5 * live.config.pollSeconds)) failing.push(`no pass completed for ${Math.floor(now - lt.at)} s`);
  if (!lt.at && now - live.startedAt > Math.max(60, 5 * live.config.pollSeconds)) failing.push("no pass has completed since the start");

  return {
    service: "edma-revocation-keeper",
    status: failing.length ? "failing" : problems.length ? "degraded" : "ok",
    failing, problems,
    now: Math.floor(now), startedAt: Math.floor(live.startedAt), uptimeSeconds: Math.floor(now - live.startedAt),
    keeper: { address: live.address, mode: live.config.once ? "once" : "daemon", safety: live.config.safety },
    l2: {
      chainId: state.identity ? state.identity.l2ChainId : null,
      lastBlockProcessed: state.checkpoint ? state.checkpoint.block : null,
      lastBlockProcessedHash: state.checkpoint ? state.checkpoint.hash : null,
      head: live.l2 ? live.l2.head ?? null : null,
      latest: live.l2 ? live.l2.latest ?? null : null,
      lagBlocks: live.l2 && live.l2.latest != null && state.checkpoint ? live.l2.latest - state.checkpoint.block : null,
    },
    l1: {
      chainId: state.identity ? state.identity.l1ChainId : null,
      latest: live.l1 ? live.l1.latest ?? null : null,
      paused: live.l1 ? Boolean(live.l1.paused) : null,
      transport: live.transport || null,
    },
    balances: {
      l1: { wei: budget.l1.balanceWei, eth: budget.l1.balanceEth, low: budget.l1.balanceLow },
      l2: { wei: budget.l2.balanceWei, eth: budget.l2.balanceEth, low: budget.l2.balanceLow },
    },
    budget,
    records: {
      exported: recs.length,
      revoked: recs.filter((r) => r.revokedAtTime).length,
      awaitingExport: recs.filter((r) => r.pending).length,
      revokedNotYetOnL1: recs.filter((r) => r.revokedAtTime && r.everValid && !r.deliveredAt).length,
    },
    messages: { byStage, pending },
    oldestPendingRevocation: oldest,
    lastDelivery: state.lastDelivery,
    sweep: state.sweep ? { at: state.sweep.at, head: state.sweep.head, records: state.sweep.records, inSync: state.sweep.inSync, drift: state.sweep.drift } : null,
    bridge: {
      alerts: state.alerts || [],
      check: state.bridgeCheck || null,
      burns: {
        due: Boolean(state.burnDue),
        pending: burnMsgs.filter((m) => ACTIVE_STAGES.includes(m.stage)).map((m) => ({ totalBurned: m.nonce, stage: m.stage, blocker: m.blocker, lastError: m.lastError, l2TxHash: m.l2TxHash })),
        delivered: burnMsgs.filter((m) => m.stage === "done").length,
      },
      watched: Object.keys(state.bridgeWatch || {}).length,
    },
    counters: state.counters,
    lastTick: { at: lt.at ? Math.floor(lt.at) : null, durationMs: lt.durationMs ?? null, error: lt.error ?? null, consecutiveErrors: lt.consecutiveErrors ?? 0 },
  };
}

/// Prometheus text exposition (version 0.0.4) of a health document.
function renderMetrics(h) {
  const lines = [];
  const metric = (name, help, type, samples) => {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    for (const [labels, value] of samples) {
      if (value === null || value === undefined || Number.isNaN(Number(value))) continue;
      const l = labels && Object.keys(labels).length
        ? "{" + Object.entries(labels).map(([k, v]) => `${k}="${String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`).join(",") + "}"
        : "";
      lines.push(`${name}${l} ${value}`);
    }
  };
  const eth = (wei) => (wei === null || wei === undefined ? null : Number(formatUnits(wei, 18)));
  metric("edma_keeper_up", "1 while the keeper answers.", "gauge", [[null, 1]]);
  metric("edma_keeper_status", "Health: 0 ok, 1 degraded, 2 failing.", "gauge", [[null, { ok: 0, degraded: 1, failing: 2 }[h.status]]]);
  metric("edma_keeper_uptime_seconds", "Seconds since the process started.", "gauge", [[null, h.uptimeSeconds]]);
  metric("edma_keeper_l2_last_block_processed", "Last L2 block whose events were processed.", "gauge", [[null, h.l2.lastBlockProcessed]]);
  metric("edma_keeper_l2_latest_block", "Latest L2 block the node reports.", "gauge", [[null, h.l2.latest]]);
  metric("edma_keeper_l2_lag_blocks", "L2 blocks between the node's latest block and the last one processed.", "gauge", [[null, h.l2.lagBlocks]]);
  metric("edma_keeper_messages", "Tracked L2 to L1 messages by stage.", "gauge", Object.entries(h.messages.byStage).map(([stage, n]) => [{ stage }, n]));
  metric("edma_keeper_pending_messages", "Messages not yet executed on L1.", "gauge", [[null, h.messages.pending.length]]);
  metric("edma_keeper_records_exported", "Records the exporter has ever sent.", "gauge", [[null, h.records.exported]]);
  metric("edma_keeper_records_awaiting_export", "Exported records whose revocation has not been sent from L2.", "gauge", [[null, h.records.awaitingExport]]);
  metric("edma_keeper_revocations_not_on_l1", "Revoked records that still read VALID on L1.", "gauge", [[null, h.records.revokedNotYetOnL1]]);
  metric("edma_keeper_oldest_pending_revocation_age_seconds", "Age of the oldest revocation not yet effective on L1 (0 when none).", "gauge", [[null, h.oldestPendingRevocation ? h.oldestPendingRevocation.ageSeconds : 0]]);
  metric("edma_keeper_balance_ether", "Balance of the keeper key.", "gauge", [[{ chain: "l1" }, eth(h.balances.l1.wei)], [{ chain: "l2" }, eth(h.balances.l2.wei)]]);
  metric("edma_keeper_balance_low", "1 when the balance is below the alarm level.", "gauge", [[{ chain: "l1" }, h.balances.l1.low ? 1 : 0], [{ chain: "l2" }, h.balances.l2.low ? 1 : 0]]);
  metric("edma_keeper_spend_last_24h_ether", "Fees committed in the last 24 hours.", "gauge", [[{ chain: "l1" }, eth(h.budget.l1.spentLast24hWei)], [{ chain: "l2" }, eth(h.budget.l2.spentLast24hWei)]]);
  metric("edma_keeper_spend_limit_per_day_ether", "Configured daily spend limit.", "gauge", [[{ chain: "l1" }, Number(h.budget.l1.maxSpendPerDayEth)], [{ chain: "l2" }, Number(h.budget.l2.maxSpendPerDayEth)]]);
  metric("edma_keeper_gas_price_gwei", "Gas price last seen.", "gauge", [[{ chain: "l1" }, h.budget.l1.gasPriceGwei], [{ chain: "l2" }, h.budget.l2.gasPriceGwei]]);
  metric("edma_keeper_budget_refusing", "1 while the keeper refuses to send because of a budget rail.", "gauge", [[{ chain: "l1" }, h.budget.l1.refusing ? 1 : 0], [{ chain: "l2" }, h.budget.l2.refusing ? 1 : 0]]);
  metric("edma_keeper_l1_paused", "1 while the L1 messenger is paused.", "gauge", [[null, h.l1.paused ? 1 : 0]]);
  metric("edma_keeper_fees_total_ether", "Fees paid since the state file was created.", "counter", [[{ chain: "l1" }, Number(h.budget.l1.totalFeeEth)], [{ chain: "l2" }, Number(h.budget.l2.totalFeeEth)]]);
  metric("edma_keeper_gas_used_total", "Gas used since the state file was created.", "counter", [[{ chain: "l1" }, h.budget.l1.totalGasUsed], [{ chain: "l2" }, h.budget.l2.totalGasUsed]]);
  metric("edma_keeper_transactions_total", "Transactions sent since the state file was created.", "counter", [[{ chain: "l1" }, h.budget.l1.totalTxs], [{ chain: "l2" }, h.budget.l2.totalTxs]]);
  const c = h.counters;
  metric("edma_keeper_ticks_total", "Passes completed.", "counter", [[null, c.ticks]]);
  metric("edma_keeper_tick_errors_total", "Passes that ended with an error.", "counter", [[null, c.tickErrors]]);
  metric("edma_keeper_reorgs_total", "L2 reorganisations seen below the safety level.", "counter", [[null, c.reorgs]]);
  metric("edma_keeper_exports_sent_total", "exportStatus transactions sent.", "counter", [[null, c.exportsSent]]);
  metric("edma_keeper_revocations_seen_total", "RecordRevoked events of exported records.", "counter", [[null, c.revocationsSeen]]);
  metric("edma_keeper_revocations_delivered_total", "Revocations that became effective on L1.", "counter", [[null, c.delivered]]);
  metric("edma_keeper_l1_actions_total", "L1 actions (prove, resolve, finalize, replay) carried out.", "counter", [[null, c.l1Actions]]);
  metric("edma_keeper_l1_action_errors_total", "L1 actions that failed.", "counter", [[null, c.l1ActionErrors]]);
  metric("edma_keeper_budget_refusals_total", "Transactions refused by a budget rail.", "counter", [[null, c.budgetRefusals]]);
  metric("edma_keeper_sweeps_total", "Reconciliation sweeps completed.", "counter", [[null, c.sweeps]]);
  metric("edma_keeper_burn_reports_sent_total", "L2EDM.reportBurned transactions sent.", "counter", [[null, c.burnReportsSent]]);
  metric("edma_keeper_burn_reports_delivered_total", "Burn reports that reached L1EDMBurnLedger.", "counter", [[null, c.burnReportsDelivered]]);
  const alertKinds = {};
  for (const a of (h.bridge && h.bridge.alerts) || []) alertKinds[a.kind] = (alertKinds[a.kind] || 0) + 1;
  metric("edma_keeper_bridge_alerts", "Bridge alerts of the last check, by kind.", "gauge",
    ["l1edsd_supply_exceeds_escrow", "bridge_message_failed"].map((kind) => [{ kind }, alertKinds[kind] || 0]));
  const driftKinds = {};
  if (h.sweep) for (const d of h.sweep.drift) driftKinds[d.kind] = (driftKinds[d.kind] || 0) + 1;
  metric("edma_keeper_sweep_drift", "Records the last sweep found out of sync, by kind.", "gauge",
    ["stale_unsent", "undelivered", "in_flight", "not_on_l1", "inconsistent"].map((kind) => [{ kind }, driftKinds[kind] || 0]));
  metric("edma_keeper_sweep_last_timestamp_seconds", "Unix time of the last sweep (0 when none).", "gauge", [[null, h.sweep ? h.sweep.at : 0]]);
  metric("edma_keeper_last_tick_timestamp_seconds", "Unix time of the last completed pass (0 when none).", "gauge", [[null, h.lastTick.at || 0]]);
  metric("edma_keeper_last_delivery_seconds", "Seconds from the L2 revocation to its execution on L1, last delivery.", "gauge", [[null, h.lastDelivery ? h.lastDelivery.secondsFromRevocation : null]]);
  return lines.join("\n") + "\n";
}

module.exports = {
  STATE_VERSION, RECORD_STATUS, VALID, REVOKED, STAGES, ACTIVE_STAGES, DEFAULTS, ENV, SECRET_ENV, DAY,
  parseUnits, formatUnits, parseSafety, parseBool, loadConfig, redactUrl, publicConfig, safeError,
  emptyState, messageKey, newMessage, loadState, saveState, checkIdentity,
  spentInWindow, checkBudget, pruneLedger, BudgetError,
  backoffSeconds, gasBufferFor, assignRoles, classifyDrift, burnReportDue, planBurnReports, bridgeAlerts,
  countStages, oldestPendingRevocation, buildHealth, renderMetrics,
};
