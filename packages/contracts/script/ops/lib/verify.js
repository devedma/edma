// verify-deployment: re-verify a LIVE deployment at any time. Runs verifyWiring of
// script/lib/deploy.js against the deployment as it should be NOW (expected holders from flags or
// expected-roles.json — after the hand-over the file still names the deployer), then lists the
// actual holders of every role and registry power from the chain's events and flags any holder
// not expected, and every pending hand-over. Optionally writes the address file as the chain has it.
const path = require("path");
const { hreShim, findings, same, nonZero, AC_CONTRACTS, writeJsonFile, msg } = require("./core");
const { expectedDeployment, rolePicture, roleFindings } = require("./roles");
const { closedLoopChecks, renderState } = require("./participants");

const libDir = path.resolve(__dirname, "../../lib");

/// verifyWiring of script/lib/deploy.js, against `deployment`, read-only and never throwing.
async function runVerifyWiring(ctx, deployment) {
  const { verifyWiring } = require(path.join(libDir, "deploy.js"));
  const lines = [];
  let checks;
  try {
    checks = await verifyWiring(hreShim(ctx), deployment, { log: (l) => lines.push(l), noThrow: true, l1Provider: ctx.l1 || undefined });
  } catch (e) {
    return { checks: [{ label: "verifyWiring ran to the end", ok: false, detail: msg(e) }], pendingHandovers: [], log: lines };
  }
  return { checks: [...checks], pendingHandovers: checks.pendingHandovers || [], log: lines };
}

/// The whole verification. Returns { findings, wiring, picture, expected, current? }.
async function verifyDeployment(ctx, expected, opts = {}) {
  const f = findings();
  const dep = expectedDeployment(ctx.dep, expected);
  const wiring = await runVerifyWiring(ctx, dep);
  for (const c of wiring.checks.filter((x) => !x.ok)) f.error("wiring", `wiring: ${c.label}`, c.detail || undefined);
  if (wiring.pendingHandovers.length) f.error("wiring", `pending hand-overs: ${wiring.pendingHandovers.join(", ")}`);
  if (ctx.l1Error && ((ctx.dep.export || {}).mirror || ctx.dep.bridge)) f.error("l1", ctx.l1Error);
  const picture = await rolePicture(ctx, expected, opts);
  roleFindings(ctx, expected, picture, f);
  // the USDvf closed loop (D-30): open or closed, the fee recipients admitted while closed
  let closedLoop = null;
  try {
    closedLoop = await closedLoopChecks(ctx, expected, f, opts);
  } catch (e) {
    f.error("closed-loop", `closed loop: the check could not run: ${msg(e)}`);
  }
  const result = { findings: f, wiring, picture, expected, expectedDeployment: dep, closedLoop };
  if (opts.writeCurrent) {
    result.current = currentDeployment(ctx, picture, closedLoop);
    writeJsonFile(opts.writeCurrent, result.current);
    result.writtenTo = opts.writeCurrent;
  }
  return result;
}

/// The address file as the chain has it now: accounts and roles from the holders found, the
/// hand-overs pending on chain, the L1EDSD admin and guardian, closedLoop.transfersOpen. Everything
/// else as in the file.
function currentDeployment(ctx, pic, closedLoop = null) {
  const d = structuredClone(ctx.dep);
  const one = (contract, role) => {
    const h = ((pic.holders[contract] || {})[role] || {}).holders || [];
    return h.length === 1 ? h[0] : h.length === 0 ? null : h;
  };
  const pendingOf = (what) => (pic.pending.find((p) => p.what.startsWith(what)) || {}).by || null;
  const reg = pic.registry;
  const tradeApp = reg.applications.find((a) => d.trade && same(a.appId, d.trade.appId));
  d.accounts = {
    ...d.accounts,
    admin: one("EDSD", "DEFAULT_ADMIN_ROLE"),
    pendingAdmin: pendingOf("EDSD.acceptDefaultAdminTransfer") || (nonZero(reg.pendingNetworkAdmin) ? reg.pendingNetworkAdmin : null),
    operator: one("TradeSettlement", "OPERATOR_ROLE"),
    redeemer: one("EDSD", "REDEEMER_ROLE"),
    guardian: reg.guardian,
    applicationOwner: tradeApp ? tradeApp.owner : d.accounts.applicationOwner,
    pendingApplicationOwner: tradeApp && nonZero(tradeApp.pendingOwner) ? tradeApp.pendingOwner : null,
  };
  d.roles = {};
  for (const [contract, roleNames] of Object.entries(AC_CONTRACTS)) {
    if (!pic.holders[contract]) continue;
    d.roles[contract] = {};
    for (const r of roleNames) d.roles[contract][r] = ((pic.holders[contract][r] || {}).holders || []).slice();
    for (const [r, info] of Object.entries(pic.holders[contract])) if (!roleNames.includes(r) && info.holders.length) d.roles[contract][r] = info.holders.slice();
  }
  if (d.bridge && d.bridge.edsd && pic.holders.L1EDSD) {
    d.bridge.edsd.admin = one("L1EDSD", "DEFAULT_ADMIN_ROLE");
    d.bridge.edsd.pendingAdmin = pendingOf("L1EDSD.acceptDefaultAdminTransfer");
    const pausers = pic.holders.L1EDSD.PAUSER_ROLE ? pic.holders.L1EDSD.PAUSER_ROLE.holders : [];
    d.bridge.edsd.guardian = pausers.length === 1 ? pausers[0] : pausers.length ? pausers : null;
    d.bridge.edsd.guardianGranted = pausers.length > 0 ? true : d.bridge.edsd.guardianGranted;
    if (!d.bridge.edsd.pendingAdmin) d.bridge.edsd.pending = (d.bridge.edsd.pending || []).filter((p) => !String(p).includes("acceptDefaultAdminTransfer"));
  }
  // closedLoop.participants stays as written (what the deployment admitted); the state is the chain's
  if (closedLoop && closedLoop.supported) d.closedLoop = { ...(d.closedLoop || { participants: [] }), transfersOpen: closedLoop.transfersOpen };
  d.verifiedState = {
    note: "written by script/ops verify-deployment --write-current from on-chain state",
    l2Block: pic.scan.to, roleScanFrom: pic.scan.from,
  };
  return d;
}

/// Human summary.
function render(result, out, ctx) {
  const { wiring, picture: p, expected: e, findings: f } = result;
  const failed = wiring.checks.filter((c) => !c.ok);
  out(`verify-deployment — ${ctx.networkName} (chain ${ctx.chainId}), L2 block ${ctx.latest}${ctx.l1 ? `, L1 chain ${ctx.l1ChainId}` : ", no L1"}`);
  out(`  expected holders from: ${e.sources.join(" + ")}`);
  out(`    admin ${e.admin}${e.pendingAdmin ? ` (pending ${e.pendingAdmin})` : ""}; application owner ${e.applicationOwner}; operator ${e.operator}; redeemer ${e.redeemer}; guardian ${e.guardian}`);
  out(`  verifyWiring: ${wiring.checks.length - failed.length} of ${wiring.checks.length} checks passed`);
  for (const c of failed) out(`    ✗ ${c.label}${c.detail ? `  — ${c.detail}` : ""}`);
  out(`  role holders (RoleGranted/RoleRevoked from block ${p.scan.from} [${p.scan.how}] to ${p.scan.to}, ${p.scan.logs} events; confirmed with hasRole):`);
  for (const [contract, roles] of Object.entries(p.holders)) {
    for (const [r, info] of Object.entries(roles)) {
      const flags = info.holders.map((a) => `${a}${(p.expected[contract]?.[r] || []).some((x) => same(x, a)) ? "" : " [NOT EXPECTED]"}`);
      out(`    ${contract}.${r}: ${flags.length ? flags.join(", ") : "nobody"}`);
    }
  }
  const reg = p.registry;
  out(`  registry: network admin ${reg.networkAdmin}${nonZero(reg.pendingNetworkAdmin) ? ` (pending ${reg.pendingNetworkAdmin})` : ""}; guardian ${reg.guardian}; open registration ${reg.openRegistration}`);
  for (const a of reg.applications) {
    out(`    application "${a.name}" ${a.appId}: owner ${a.owner}${nonZero(a.pendingOwner) ? ` (pending ${a.pendingOwner})` : ""}, ${a.active ? "active" : "INACTIVE"}, consumers [${a.consumers.join(", ")}]`);
  }
  out(`  USDvf closed loop (D-30): ${renderState(result.closedLoop)}`);
  out(`  pending hand-overs: ${p.pending.length ? "" : "none"}`);
  for (const x of p.pending) out(`    · ${x.what} by ${x.by || "?"}${x.from ? ` (from ${x.from})` : ""}`);
  if (result.writtenTo) out(`  current address file written to ${result.writtenTo}`);
  renderFindings(f, out);
}

function renderFindings(f, out) {
  const errors = f.filter((x) => x.severity === "error");
  const warnings = f.filter((x) => x.severity === "warning");
  out(`  findings: ${errors.length} error(s), ${warnings.length} warning(s)`);
  for (const x of errors) out(`    ✗ [${x.check}] ${x.message}${x.detail ? `  — ${x.detail}` : ""}`);
  for (const x of warnings) out(`    ! [${x.check}] ${x.message}${x.detail ? `  — ${x.detail}` : ""}`);
}

/// The JSON form (stable keys, no ethers objects).
function toJsonResult(result, ctx) {
  const p = result.picture;
  return {
    tool: "verify-deployment", network: ctx.networkName, chainId: ctx.chainId, l2Block: ctx.latest, l1ChainId: ctx.l1ChainId || null,
    expected: result.expected,
    wiring: { total: result.wiring.checks.length, failed: result.wiring.checks.filter((c) => !c.ok), pendingHandovers: result.wiring.pendingHandovers },
    roleScan: p.scan,
    holders: Object.fromEntries(Object.entries(p.holders).map(([c, roles]) => [c, Object.fromEntries(Object.entries(roles).map(([r, i]) => [r, i.holders]))])),
    roleDifferences: p.diffs,
    registry: p.registry,
    pendingHandovers: p.pending,
    closedLoop: result.closedLoop,
    findings: [...result.findings],
    writtenTo: result.writtenTo || null,
  };
}

module.exports = { runVerifyWiring, verifyDeployment, currentDeployment, render, renderFindings, toJsonResult };
