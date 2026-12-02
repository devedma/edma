// pause-all / unpause-all: ops/runbooks/emergency-pause.md as a command.
//
// Pause (guardian): EDSD, PoVGate, TradeSettlement, EnergyApplication, BurnReserve on L2, then
// L1EDSD on Ethereum when the deployment names one — money first. A deployment without L1EDSD
// (no bridge section, or `bridge.L1EDSD` null: the USDvf closed loop of D-30, where L1EDSD is
// deployed only after EDSD.openTransfers) has no L1 switch: it is left out, not reported. Already paused
// switches are skipped; after sending, every switch is read back; what remains unpaused is
// reported with the reason.
// Unpause (admin Safe; L1 Safe for L1EDSD): PoVGate, EnergyApplication, TradeSettlement,
// BurnReserve, EDSD, then L1EDSD — money last; refused while a precondition fails.
const { same, isAddr, msg, roleHash, findings } = require("./core");
const { makeCall } = require("./calls");
const { expectedHolders } = require("./roles");

const PAUSE_ORDER = ["EDSD", "PoVGate", "TradeSettlement", "EnergyApplication", "BurnReserve", "L1EDSD"];
const UNPAUSE_ORDER = ["PoVGate", "EnergyApplication", "TradeSettlement", "BurnReserve", "EDSD", "L1EDSD"];
const SWITCHES = PAUSE_ORDER;

/// Whether the deployment names an L1EDSD at all.
const hasL1Edsd = (dep) => Boolean(dep.bridge && isAddr(dep.bridge.L1EDSD));
/// A switch that does not exist in this deployment (L1EDSD absent): left out silently.
const absent = (ctx, s) => s.name === "L1EDSD" && !hasL1Edsd(ctx.dep);

function selectSwitches(order, only) {
  if (!only || only.length === 0) return order;
  const bad = only.filter((n) => !SWITCHES.includes(n));
  if (bad.length) throw new Error(`unknown contract(s) ${bad.join(", ")}: choose from ${SWITCHES.join(", ")}`);
  return order.filter((n) => only.includes(n));
}

/// The state of every switch: { name, chain, contract, paused, error }.
async function readSwitches(ctx, names) {
  const out = [];
  for (const name of names) {
    const chain = name === "L1EDSD" ? "l1" : "l2";
    const c = ctx.c[name];
    const s = { name, chain, address: c ? c.target : null, paused: null, error: null };
    if (!c) {
      s.error = name === "L1EDSD"
        ? (hasL1Edsd(ctx.dep) ? `L1 not readable: ${ctx.l1Error || "no L1 RPC given"}` : "no L1EDSD in the deployment (USDvf closed loop: deployed only after EDSD.openTransfers)")
        : "not in the deployment file";
    } else {
      try { s.paused = await c.paused(); } catch (e) { s.error = `paused() failed: ${msg(e)}`; }
    }
    out.push(s);
  }
  return out;
}

/// Plan the pause: one call per unpaused switch, from the guardian (L2) / the L1EDSD guardian.
/// Returns { calls, skipped: [{name, reason}], switches }.
async function planPause(ctx, { only, guardian, l1Guardian, includeL1 = true }) {
  const names = selectSwitches(PAUSE_ORDER, only).filter((n) => includeL1 || n !== "L1EDSD");
  const switches = await readSwitches(ctx, names);
  const calls = [];
  const skipped = [];
  const g = guardian || (await ctx.c.PoVRegistry.guardian());
  for (const s of switches) {
    if (s.error) { if (!absent(ctx, s)) skipped.push({ name: s.name, reason: s.error }); continue; }
    if (s.paused) { skipped.push({ name: s.name, reason: "already paused" }); continue; }
    if (s.name === "L1EDSD") {
      const lg = l1Guardian || (ctx.dep.bridge.edsd || {}).guardian;
      // emergency-pause.md step 6: check first that the L1 guardian holds PAUSER_ROLE.
      const ok = isAddr(lg) && (await ctx.c.L1EDSD.hasRole(roleHash("PAUSER_ROLE"), lg));
      if (!ok) {
        skipped.push({ name: s.name, reason: `the L1 guardian ${lg || "(none recorded)"} does not hold L1EDSD.PAUSER_ROLE: the L1 Safe must grant it (L1EDSD.grantRole(PAUSER_ROLE, guardian)) — L1EDSD cannot be paused` });
        continue;
      }
      calls.push(makeCall(ctx, { chain: "l1", contract: "L1EDSD", address: s.address, fn: "pause", sender: lg, senderRole: "L1EDSD guardian" }));
      continue;
    }
    if (s.name === "PoVGate") {
      calls.push(makeCall(ctx, { contract: "PoVGate", address: s.address, fn: "pause", sender: g, senderRole: "guardian" }));
      continue;
    }
    const holds = await ctx.c[s.name].hasRole(roleHash("PAUSER_ROLE"), g);
    if (!holds) skipped.push({ name: s.name, reason: `the guardian ${g} does not hold ${s.name}.PAUSER_ROLE (emergency-guardian-key.md: restore a guardian first)` });
    else calls.push(makeCall(ctx, { contract: s.name, address: s.address, fn: "pause", sender: g, senderRole: "guardian" }));
  }
  return { calls, skipped, switches, guardian: g };
}

/// Unpause preconditions (emergency-pause.md "Unpause", EdmaContractPaused.md, emergency-guardian-key.md,
/// EdmaBridgeSupplyInvariantViolated.md). Each: { id, ok, text, appliesTo }.
async function unpausePreconditions(ctx, expected, { names, decision, picture }) {
  const pre = [];
  const add = (id, ok, text, appliesTo = "all") => pre.push({ id, ok: Boolean(ok), text, appliesTo });
  add("U1", Boolean(decision && String(decision).trim()),
    "the incident lead's decision is recorded (--decision <ref>): do not unpause before the reason is known");
  // U2: the admin that will send is the admin of each contract
  const reg = ctx.c.PoVRegistry;
  for (const n of names) {
    if (n === "PoVGate") add("U2", same(await reg.networkAdmin(), expected.admin), `PoVRegistry.networkAdmin is the expected admin ${expected.admin} (it unpauses the gate)`, n);
    else if (n === "L1EDSD") {
      if (ctx.c.L1EDSD) add("U2", same(await ctx.c.L1EDSD.defaultAdmin(), expected.l1.admin), `L1EDSD.defaultAdmin is the expected L1 admin ${expected.l1.admin}`, n);
    } else add("U2", same(await ctx.c[n].defaultAdmin(), expected.admin), `${n}.defaultAdmin is the expected admin ${expected.admin}`, n);
  }
  // U3: the pausers are the expected guardian only (a stolen guardian key must be rotated first)
  const want = expectedHolders(ctx.dep, expected);
  const extra = [];
  if (picture) {
    for (const n of ["EDSD", "TradeSettlement", "EnergyApplication", "BurnReserve", "L1EDSD"]) {
      const holders = (((picture.holders[n] || {}).PAUSER_ROLE) || {}).holders || [];
      for (const a of holders) if (!((want[n] || {}).PAUSER_ROLE || []).some((w) => same(w, a))) extra.push(`${n}: ${a}`);
    }
  }
  add("U3", same(await reg.guardian(), expected.guardian) && extra.length === 0,
    `the registry guardian is the expected guardian ${expected.guardian} and nobody else holds PAUSER_ROLE${extra.length ? ` (unexpected: ${extra.join("; ")})` : ""} — rotate a stolen guardian key before unpausing`);
  // U4: EDSD supply identity holds (before EDSD is unpaused)
  if (names.includes("EDSD")) {
    const edsd = ctx.c.EDSD;
    // the controllers that hold CONTROLLER_ROLE now (from the scan; else the expected ones)
    const controllers = (picture ? ((picture.holders.EDSD || {}).CONTROLLER_ROLE || {}).holders : null) || expected.controllers;
    let sum = 0n;
    for (const c of controllers) sum += await edsd.lockedByController(c);
    const total = await edsd.totalLocked();
    const ok = sum === total && total <= (await edsd.totalSupply()) && (await edsd.pendingRedemptions()) === (await edsd.balanceOf(edsd.target));
    add("U4", ok,
      `USDvf supply identity holds (EDSD contract): locks of the controllers holding CONTROLLER_ROLE (${sum}) = totalLocked (${total}) ≤ totalSupply, pendingRedemptions = escrow; no stranded locks (SupplyInvariantViolated.md: unpause only after the identity holds again)`, "EDSD");
  }
  // U5: L1EDSD supply ≤ L2 escrow (before L1EDSD is unpaused; only a deployment with L1EDSD plans it)
  if (names.includes("L1EDSD") && ctx.c.L1EDSD) {
    const { ethers } = require("ethers");
    const bridge = new ethers.Contract(ctx.dep.bridge.l2StandardBridge, ["function deposits(address, address) view returns (uint256)"], ctx.l2);
    const escrow = await bridge.deposits(ctx.dep.contracts.EDSD, ctx.dep.bridge.L1EDSD);
    add("U5", (await ctx.c.L1EDSD.totalSupply()) <= escrow, "L1EDSD.totalSupply ≤ L2StandardBridge.deposits(EDSD, L1EDSD)", "L1EDSD");
  }
  return pre;
}

/// Plan the unpause: one call per paused switch, from the admin (L2) / the L1 admin, in the
/// runbook's order. Returns { calls, skipped, switches, preconditions, refused }.
async function planUnpause(ctx, expected, { only, decision, includeL1 = true, picture }) {
  const names = selectSwitches(UNPAUSE_ORDER, only).filter((n) => includeL1 || n !== "L1EDSD");
  const switches = await readSwitches(ctx, names);
  const calls = [];
  const skipped = [];
  for (const s of switches) {
    if (s.error) { if (!absent(ctx, s)) skipped.push({ name: s.name, reason: s.error }); continue; }
    if (!s.paused) { skipped.push({ name: s.name, reason: "not paused" }); continue; }
    if (s.name === "L1EDSD") calls.push(makeCall(ctx, { chain: "l1", contract: "L1EDSD", address: s.address, fn: "unpause", sender: expected.l1.admin, senderRole: "L1 admin Safe" }));
    else if (s.name === "PoVGate") calls.push(makeCall(ctx, { contract: "PoVGate", address: s.address, fn: "unpause", sender: expected.admin, senderRole: "admin Safe (network admin)" }));
    else calls.push(makeCall(ctx, { contract: s.name, address: s.address, fn: "unpause", sender: expected.admin, senderRole: "admin Safe (default admin)" }));
  }
  const toUnpause = calls.map((c) => c.contract);
  const preconditions = await unpausePreconditions(ctx, expected, { names: toUnpause, decision, picture });
  const failed = preconditions.filter((p) => !p.ok);
  return { calls, skipped, switches, preconditions, refused: failed.length > 0 && calls.length > 0, failed };
}

/// After sending: read every switch again and say what is not in the wanted state, and why.
async function verifySwitches(ctx, names, wantPaused, results, skipped) {
  const after = await readSwitches(ctx, names);
  const f = findings();
  for (const s of after) {
    if (s.error) {
      if (!absent(ctx, s)) f.error("switch", `${s.name}: ${s.error}`);
      continue;
    }
    if (s.paused === wantPaused) continue;
    const sent = (results || []).find((r) => r.call.contract === s.name);
    const skip = (skipped || []).find((x) => x.name === s.name);
    const why = sent ? (sent.error ? `the transaction failed: ${sent.error}` : sent.status !== "ok" ? `the transaction ${sent.status}` : "sent but still in the old state")
      : skip ? skip.reason : "not sent (dry run or Safe batch)";
    f.error("switch", `${s.name} remains ${wantPaused ? "UNPAUSED" : "PAUSED"}: ${why}`);
  }
  return { after, findings: f };
}

module.exports = { hasL1Edsd, PAUSE_ORDER, UNPAUSE_ORDER, SWITCHES, readSwitches, planPause, planUnpause, unpausePreconditions, verifySwitches, selectSwitches };
