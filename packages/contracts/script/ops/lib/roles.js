// Who actually holds what. AccessControl in EDMA is not enumerable, so the holders of a role are
// found from the RoleGranted / RoleRevoked events since deployment and confirmed with hasRole;
// the registry's powers (network admin, guardian, application owners, consumers) from its
// getters and its events. Both are compared with an expected set (see expectedRoles).
const fs = require("fs");
const { ethers } = require("ethers");
const {
  AC_CONTRACTS, L1_AC_CONTRACTS, roleHash, roleName, same, isAddr, nonZero, ZERO, getLogsChunked, scanStart, findDeployBlock,
  UsageError, addressArg, msg,
} = require("./core");

const AC_EVENTS = new ethers.Interface([
  "event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)",
  "event RoleRevoked(bytes32 indexed role, address indexed account, address indexed sender)",
]);
const REGISTRY_EVENTS = new ethers.Interface([
  "event NetworkAdminTransferStarted(address indexed currentAdmin, address indexed pendingAdmin)",
  "event NetworkAdminChanged(address indexed previousAdmin, address indexed newAdmin)",
  "event ApplicationRegistered(bytes32 indexed appId, address indexed owner, string name)",
  "event ApplicationTransferStarted(bytes32 indexed appId, address indexed currentOwner, address indexed pendingOwner)",
  "event ApplicationOwnerChanged(bytes32 indexed appId, address indexed newOwner)",
  "event ConsumerSet(bytes32 indexed appId, address indexed consumer, bool allowed)",
  "event GuardianSet(address indexed guardian)",
]);

// ─── Expected holders ─────────────────────────────────────────────────────────
/// The expected holders of every power, from (lowest to highest precedence) the deployment file,
/// an expected-roles.json, and command-line flags. When an admin is given explicitly (file or
/// flag), the hand-over is taken as accepted: no pending admin unless one is given too, and the
/// application owner defaults to that admin. `afterHandover` does the same with the file's own
/// pendingAdmin as the admin.
function expectedRoles(dep, given = {}) {
  const acc = dep.accounts || {};
  const l1File = ((dep.bridge || {}).edsd) || {};
  const g = { ...given };
  const pick = (k, fallback) => (g[k] !== undefined ? g[k] : fallback);
  let admin = acc.admin;
  let pendingAdmin = acc.pendingAdmin || null;
  let applicationOwner = acc.applicationOwner || acc.admin;
  let pendingApplicationOwner = acc.pendingApplicationOwner || null;
  if (g.afterHandover) {
    admin = acc.pendingAdmin || acc.admin;
    applicationOwner = acc.pendingApplicationOwner || acc.pendingAdmin || applicationOwner;
    pendingAdmin = null;
    pendingApplicationOwner = null;
  }
  if (g.admin) {
    admin = g.admin;
    pendingAdmin = null;
    applicationOwner = g.admin;
    pendingApplicationOwner = null;
  }
  const e = {
    admin,
    pendingAdmin: pick("pendingAdmin", pendingAdmin) || null,
    applicationOwner: pick("applicationOwner", applicationOwner),
    pendingApplicationOwner: pick("pendingApplicationOwner", pendingApplicationOwner) || null,
    operator: pick("operator", acc.operator),
    redeemer: pick("redeemer", acc.redeemer),
    guardian: pick("guardian", acc.guardian),
    treasury: pick("treasury", acc.treasury),
    controllers: g.controllers && g.controllers.length ? g.controllers : (((dep.roles || {}).EDSD || {}).CONTROLLER_ROLE || [(dep.contracts || {}).TradeSettlement]),
    deployer: dep.deployer,
    l1: {
      admin: (g.l1 || {}).admin || (g.afterHandover ? l1File.pendingAdmin || l1File.admin : l1File.admin) || null,
      pendingAdmin: (g.l1 || {}).admin || g.afterHandover ? ((g.l1 || {}).pendingAdmin || null) : (l1File.pendingAdmin || null),
      guardian: (g.l1 || {}).guardian || l1File.guardian || null,
    },
    extraRoleHolders: g.extraRoleHolders || {},
    applications: g.applications || {},
    keys: g.keys || {},
    sources: g.sources || ["deployment file"],
  };
  return e;
}

/// Read an expected-roles.json (see README) and merge command-line flags over it.
function expectedFromFileAndFlags(dep, file, flags) {
  let j = {};
  const sources = ["deployment file"];
  if (file) {
    if (!fs.existsSync(file)) throw new UsageError(`expected-roles file not found: ${file}`);
    j = JSON.parse(fs.readFileSync(file, "utf8"));
    sources.push(file);
  }
  const a = (v, what) => addressArg(v, what);
  const given = {
    afterHandover: Boolean(flags["after-handover"] || j.afterHandover),
    admin: a(flags.admin || j.admin, "admin"),
    pendingAdmin: flags["pending-admin"] !== undefined ? a(flags["pending-admin"], "pending-admin") : j.pendingAdmin !== undefined ? a(j.pendingAdmin, "pendingAdmin") || null : undefined,
    applicationOwner: a(flags["app-owner"] || j.applicationOwner, "app-owner"),
    pendingApplicationOwner: j.pendingApplicationOwner !== undefined ? a(j.pendingApplicationOwner, "pendingApplicationOwner") || null : undefined,
    operator: a(flags.operator || j.operator, "operator"),
    redeemer: a(flags.redeemer || j.redeemer, "redeemer"),
    guardian: a(flags.guardian || j.guardian, "guardian"),
    treasury: a(flags.treasury || j.treasury, "treasury"),
    controllers: (flags.controller && flags.controller.length ? flags.controller : j.controllers || []).map((x) => a(x, "controller")),
    l1: {
      admin: a(flags["l1-admin"] || (j.l1 || {}).admin, "l1-admin"),
      pendingAdmin: a((j.l1 || {}).pendingAdmin, "l1.pendingAdmin"),
      guardian: a(flags["l1-guardian"] || (j.l1 || {}).guardian, "l1-guardian"),
    },
    extraRoleHolders: j.extraRoleHolders || {},
    applications: j.applications || {},
    keys: j.keys || {},
    sources: [...sources, ...(Object.keys(flags).some((k) => ["admin", "operator", "redeemer", "guardian", "app-owner", "l1-admin", "l1-guardian", "after-handover", "treasury", "controller", "pending-admin"].includes(k) && flags[k] && (!Array.isArray(flags[k]) || flags[k].length)) ? ["flags"] : [])],
  };
  for (const k of Object.keys(given)) if (given[k] === undefined) delete given[k];
  return expectedRoles(dep, given);
}

/// Expected holders of each (contract, role).
function expectedHolders(dep, e) {
  const out = {
    EDSD: { DEFAULT_ADMIN_ROLE: [e.admin], CONTROLLER_ROLE: [...e.controllers], REDEEMER_ROLE: [e.redeemer], PAUSER_ROLE: [e.guardian] },
    FeeRouter: { DEFAULT_ADMIN_ROLE: [e.admin] },
    TradeSettlement: { DEFAULT_ADMIN_ROLE: [e.admin], OPERATOR_ROLE: [e.operator], PAUSER_ROLE: [e.guardian] },
    BurnReserve: { DEFAULT_ADMIN_ROLE: [e.admin], OPERATOR_ROLE: [e.operator], PAUSER_ROLE: [e.guardian] },
    EnergyApplication: { DEFAULT_ADMIN_ROLE: [e.admin], OPERATOR_ROLE: [e.operator], PAUSER_ROLE: [e.guardian] },
  };
  if (dep.bridge && isAddr(dep.bridge.L1EDSD)) {
    out.L1EDSD = { DEFAULT_ADMIN_ROLE: [e.l1.admin], PAUSER_ROLE: [e.l1.guardian] };
  }
  for (const [contract, roles] of Object.entries(e.extraRoleHolders || {})) {
    out[contract] = out[contract] || {};
    for (const [r, holders] of Object.entries(roles)) out[contract][r] = [...(out[contract][r] || []), ...holders];
  }
  for (const roles of Object.values(out)) for (const r of Object.keys(roles)) roles[r] = roles[r].filter(Boolean).map((a) => ethers.getAddress(a));
  return out;
}

/// The deployment as it should read with the expected holders: what verifyWiring is given.
function expectedDeployment(dep, e) {
  const d = structuredClone(dep);
  Object.assign(d.accounts, {
    admin: e.admin, pendingAdmin: e.pendingAdmin, applicationOwner: e.applicationOwner, pendingApplicationOwner: e.pendingApplicationOwner,
    operator: e.operator, redeemer: e.redeemer, guardian: e.guardian, treasury: e.treasury,
  });
  if (d.trade) d.trade.treasury = e.treasury;
  const holders = expectedHolders(dep, e);
  d.roles = {};
  for (const name of Object.keys(AC_CONTRACTS)) d.roles[name] = holders[name];
  if (d.bridge && d.bridge.edsd) {
    Object.assign(d.bridge.edsd, { admin: e.l1.admin, pendingAdmin: e.l1.pendingAdmin, guardian: e.l1.guardian });
  }
  return d;
}

// ─── Actual holders ───────────────────────────────────────────────────────────
/// Scan RoleGranted/RoleRevoked of the AC contracts on one chain and confirm with hasRole.
/// Returns { [contract]: { [roleName]: { holders: [..], everHeld: [..], events: n } } } plus `from`.
async function scanRoleHolders(ctx, { chain = "l2", contracts, fromBlock, toBlock, chunk }) {
  const provider = chain === "l1" ? ctx.l1 : ctx.l2;
  const addresses = Object.values(contracts).map((c) => c.target);
  const logs = await getLogsChunked(provider, { address: addresses, topics: [[AC_EVENTS.getEvent("RoleGranted").topicHash, AC_EVENTS.getEvent("RoleRevoked").topicHash]] },
    fromBlock, toBlock, chunk);
  const byAddress = Object.fromEntries(Object.entries(contracts).map(([n, c]) => [String(c.target).toLowerCase(), n]));
  const result = {};
  const candidates = {}; // contract → role hash → Set(account)
  for (const [n] of Object.entries(contracts)) { result[n] = {}; candidates[n] = {}; }
  for (const log of logs) {
    const n = byAddress[log.address.toLowerCase()];
    const ev = AC_EVENTS.parseLog(log);
    const role = ev.args.role;
    (candidates[n][role] = candidates[n][role] || new Set()).add(ethers.getAddress(ev.args.account));
  }
  for (const [n, contract] of Object.entries(contracts)) {
    const definedRoles = (AC_CONTRACTS[n] || L1_AC_CONTRACTS[n] || []).map(roleHash);
    const allRoles = new Set([...definedRoles, ...Object.keys(candidates[n])]);
    for (const role of allRoles) {
      const everHeld = [...(candidates[n][role] || [])];
      const holders = [];
      for (const a of everHeld) if (await contract.hasRole(role, a)) holders.push(a);
      result[n][roleName(role)] = { role, holders, everHeld };
    }
  }
  return { holders: result, logs: logs.length, from: Number(fromBlock), to: Number(toBlock) };
}

/// Compare actual with expected holders. Returns [{ contract, role, kind: "unexpected" | "missing", account }].
function compareHolders(actual, expected) {
  const diffs = [];
  for (const [contract, roles] of Object.entries(actual)) {
    for (const [r, info] of Object.entries(roles)) {
      const want = ((expected[contract] || {})[r]) || [];
      for (const a of info.holders) if (!want.some((w) => same(w, a))) diffs.push({ contract, role: r, kind: "unexpected", account: a });
      for (const w of want) if (!info.holders.some((a) => same(a, w))) diffs.push({ contract, role: r, kind: "missing", account: w });
    }
  }
  return diffs;
}

/// The registry's powers: network admin (and pending), guardian, open registration, every
/// application (owner, pending owner, active) and every consumer, from getters and events.
async function scanRegistry(ctx, { fromBlock, toBlock, chunk }) {
  const reg = ctx.c.PoVRegistry;
  const logs = await getLogsChunked(ctx.l2, { address: reg.target }, fromBlock, toBlock, chunk);
  const appIds = new Map(); // appId → name
  const consumerCandidates = new Map(); // appId → Set
  for (const log of logs) {
    let ev;
    try { ev = REGISTRY_EVENTS.parseLog(log); } catch (_) { continue; }
    if (!ev) continue;
    if (ev.name === "ApplicationRegistered") appIds.set(ev.args.appId, ev.args.name);
    if (ev.name === "ConsumerSet") {
      if (!consumerCandidates.has(ev.args.appId)) consumerCandidates.set(ev.args.appId, new Set());
      consumerCandidates.get(ev.args.appId).add(ethers.getAddress(ev.args.consumer));
    }
  }
  const apps = [];
  for (const [appId, name] of appIds) {
    const consumers = [];
    for (const a of consumerCandidates.get(appId) || []) if (await reg.isConsumer(appId, a)) consumers.push(a);
    apps.push({
      appId, name, owner: await reg.applicationOwner(appId), pendingOwner: await reg.pendingApplicationOwner(appId),
      active: await reg.isApplicationActive(appId), consumers,
    });
  }
  return {
    networkAdmin: await reg.networkAdmin(), pendingNetworkAdmin: await reg.pendingNetworkAdmin(), guardian: await reg.guardian(),
    openRegistration: await reg.openRegistration(), applications: apps,
  };
}

/// Findings about the registry's powers against the expected holders.
function registryFindings(dep, e, reg, f) {
  if (!same(reg.networkAdmin, e.admin)) f.error("registry", `PoVRegistry.networkAdmin is ${reg.networkAdmin}, expected ${e.admin}`);
  if (!same(reg.pendingNetworkAdmin, e.pendingAdmin || ZERO)) {
    f.error("registry", `PoVRegistry.pendingNetworkAdmin is ${reg.pendingNetworkAdmin}, expected ${e.pendingAdmin || "none"}`);
  }
  if (!same(reg.guardian, e.guardian)) f.error("registry", `PoVRegistry.guardian is ${reg.guardian}, expected ${e.guardian}`);
  if (reg.openRegistration) f.error("registry", "PoVRegistry.openRegistration is true: anyone can register an application");
  const known = {};
  const c = dep.contracts || {};
  if (dep.trade) known[String(dep.trade.appId).toLowerCase()] = { label: "trade", owner: e.applicationOwner, pending: e.pendingApplicationOwner, consumers: [c.TradeSettlement] };
  if (dep.energy) known[String(dep.energy.appId).toLowerCase()] = { label: "energy", owner: e.applicationOwner, pending: e.pendingApplicationOwner, consumers: [c.EnergyApplication] };
  for (const [appId, x] of Object.entries(e.applications || {})) {
    const k = appId.toLowerCase();
    known[k] = { label: x.label || (known[k] || {}).label || appId, owner: x.owner || (known[k] || {}).owner, pending: x.pendingOwner || null,
      consumers: [...((known[k] || {}).consumers || []), ...(x.consumers || [])] };
  }
  for (const app of reg.applications) {
    const k = known[String(app.appId).toLowerCase()];
    if (!k) {
      f.error("registry", `application ${app.appId} ("${app.name}") is registered but not expected; owner ${app.owner}, consumers [${app.consumers.join(", ")}]`);
      continue;
    }
    if (!same(app.owner, k.owner)) f.error("registry", `${k.label} application owner is ${app.owner}, expected ${k.owner}`);
    if (!same(app.pendingOwner, k.pending || ZERO)) f.error("registry", `${k.label} application pending owner is ${app.pendingOwner}, expected ${k.pending || "none"}`);
    for (const a of app.consumers) if (!k.consumers.some((x) => same(x, a))) f.error("registry", `${k.label} application has an unexpected consumer ${a}`);
    for (const a of k.consumers) if (!app.consumers.some((x) => same(x, a))) f.error("registry", `${k.label} application: expected consumer ${a} is not a consumer`);
  }
  for (const [k, v] of Object.entries(known)) {
    if (!reg.applications.some((a) => String(a.appId).toLowerCase() === k)) f.error("registry", `expected application ${v.label} (${k}) is not registered`);
  }
}

/// Every hand-over that has been started and not accepted, on both chains.
async function pendingHandovers(ctx, reg) {
  const out = [];
  for (const name of Object.keys(AC_CONTRACTS)) {
    const c = ctx.c[name];
    if (!c) continue;
    const [p, schedule] = await c.pendingDefaultAdmin();
    if (nonZero(p)) out.push({ chain: "l2", what: `${name}.acceptDefaultAdminTransfer()`, by: p, from: await c.defaultAdmin(), acceptableFrom: Number(schedule) });
  }
  if (nonZero(reg.pendingNetworkAdmin)) out.push({ chain: "l2", what: "PoVRegistry.acceptNetworkAdmin()", by: reg.pendingNetworkAdmin, from: reg.networkAdmin });
  for (const app of reg.applications) {
    if (nonZero(app.pendingOwner)) out.push({ chain: "l2", what: `PoVRegistry.acceptApplication(${app.appId} "${app.name}")`, by: app.pendingOwner, from: app.owner });
  }
  if (ctx.c.L1EDSD) {
    try {
      const [p, schedule] = await ctx.c.L1EDSD.pendingDefaultAdmin();
      if (nonZero(p)) out.push({ chain: "l1", what: "L1EDSD.acceptDefaultAdminTransfer()", by: p, from: await ctx.c.L1EDSD.defaultAdmin(), acceptableFrom: Number(schedule) });
    } catch (e) {
      out.push({ chain: "l1", what: "L1EDSD pending admin could not be read", error: msg(e) });
    }
  }
  return out;
}

/// Where the L1 role scan starts: the L1EDSD deploy block from the file, else its creation block.
async function l1ScanStart(ctx, opts) {
  if (opts.l1FromBlock !== undefined && opts.l1FromBlock !== null && opts.l1FromBlock !== "") return Number(opts.l1FromBlock);
  const b = ((ctx.dep.bridge || {}).edsd || {}).deployBlock;
  if (Number.isInteger(b)) return b;
  const latest = await ctx.l1.getBlockNumber();
  return (await findDeployBlock(ctx.l1, ctx.c.L1EDSD.target, latest)).block;
}

/// The full picture used by verify-deployment and weekly-checks: actual holders on L2 (and L1),
/// differences from the expected holders, the registry, the pending hand-overs.
async function rolePicture(ctx, e, opts = {}) {
  const start = await scanStart(ctx, opts);
  const toBlock = ctx.latest;
  const l2Contracts = Object.fromEntries(Object.keys(AC_CONTRACTS).filter((n) => ctx.c[n]).map((n) => [n, ctx.c[n]]));
  const l2 = await scanRoleHolders(ctx, { chain: "l2", contracts: l2Contracts, fromBlock: start.block, toBlock, chunk: opts.chunk });
  const holders = { ...l2.holders };
  let l1Scan = null;
  if (ctx.c.L1EDSD) {
    try {
      const from = await l1ScanStart(ctx, opts);
      const to = await ctx.l1.getBlockNumber();
      l1Scan = await scanRoleHolders(ctx, { chain: "l1", contracts: { L1EDSD: ctx.c.L1EDSD }, fromBlock: from, toBlock: to, chunk: opts.chunk });
      Object.assign(holders, l1Scan.holders);
    } catch (err) {
      l1Scan = { error: msg(err) };
    }
  }
  const expected = expectedHolders(ctx.dep, e);
  const diffs = compareHolders(holders, expected);
  const registry = await scanRegistry(ctx, { fromBlock: start.block, toBlock, chunk: opts.chunk });
  const pending = await pendingHandovers(ctx, registry);
  return { scan: { from: start.block, how: start.how, to: toBlock, logs: l2.logs, l1: l1Scan && !l1Scan.error ? { from: l1Scan.from, to: l1Scan.to, logs: l1Scan.logs } : l1Scan }, holders, expected, diffs, registry, pending };
}

/// Findings of the role picture (shared by verify-deployment and weekly-checks).
function roleFindings(ctx, e, pic, f) {
  for (const d of pic.diffs) {
    if (d.kind === "unexpected") f.error("roles", `${d.contract}.${d.role} is held by ${d.account}, which is not an expected holder`);
    else f.error("roles", `${d.contract}.${d.role}: expected holder ${d.account} does not hold it`);
  }
  if (pic.scan.l1 && pic.scan.l1.error) f.error("roles", `L1EDSD role holders could not be scanned on L1: ${pic.scan.l1.error}`);
  if (ctx.dep.bridge && isAddr(ctx.dep.bridge.L1EDSD) && !ctx.c.L1EDSD) f.error("roles", `L1EDSD role holders not scanned: ${ctx.l1Error || "no L1 RPC given"}`);
  registryFindings(ctx.dep, e, pic.registry, f);
  // The deployer must hold nothing once the system is handed over (routine-role-rotation.md, 4).
  const deployer = ctx.dep.deployer;
  if (isAddr(deployer)) {
    const held = [];
    for (const [contract, roles] of Object.entries(pic.holders)) {
      for (const [r, info] of Object.entries(roles)) if (info.holders.some((a) => same(a, deployer))) held.push(`${contract}.${r}`);
    }
    if (same(pic.registry.networkAdmin, deployer)) held.push("PoVRegistry network admin");
    if (same(pic.registry.guardian, deployer)) held.push("PoVRegistry guardian");
    for (const app of pic.registry.applications) if (same(app.owner, deployer)) held.push(`owner of application "${app.name}"`);
    if (held.length) f.error("deployer", `the deployer ${deployer} still holds ${held.join(", ")} (hand-over not done: the deployer must hold nothing after launch)`);
  }
  for (const p of pic.pending) {
    if (p.error) f.error("pending", `${p.what}: ${p.error}`);
    else if (!(e.pendingAdmin && same(p.by, e.pendingAdmin)) && !(e.pendingApplicationOwner && same(p.by, e.pendingApplicationOwner)) && !(e.l1.pendingAdmin && same(p.by, e.l1.pendingAdmin))) {
      f.error("pending", `pending hand-over: ${p.what} by ${p.by} (from ${p.from})`);
    } else {
      f.warn("pending", `expected hand-over still pending: ${p.what} by ${p.by}`);
    }
  }
}

module.exports = {
  AC_EVENTS, REGISTRY_EVENTS, expectedRoles, expectedFromFileAndFlags, expectedHolders, expectedDeployment,
  scanRoleHolders, compareHolders, scanRegistry, registryFindings, pendingHandovers, rolePicture, roleFindings,
};
