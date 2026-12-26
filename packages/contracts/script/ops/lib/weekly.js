// weekly-checks: ops/runbooks/routine-weekly-checks.md as a command. The checks of the drill's
// reference `weeklyChecks()` (test/ops/06-weekly-checks.drill.test.js), with the same messages
// and in the runbook's order, plus what the drill leaves out: actual role holders (item 2),
// L1EDSD pause, bridge supplies (item 4), burn ledger (item 7), balances of operational keys
// (item 8), stranded controllers, the buyback period allowance, the USDvf closed loop (D-30:
// open or closed, treasury and BurnReserve admitted, ParticipantSet / TransfersOpened since a block).
// A deployment without L1EDSD (closed loop: `bridge.L1EDSD` null) skips every L1EDSD check.
//
// `weeklyChecksForDrill(f, dep)` is the drill's function on top of this one implementation: it
// takes the drill fixture and returns the list of messages the drill asserts on.
const { ethers } = require("ethers");
const { findings, same, isAddr, msg, getLogsChunked, scanStart } = require("./core");
const { runVerifyWiring } = require("./verify");
const { expectedDeployment, rolePicture, roleFindings, expectedRoles } = require("./roles");
const participants = require("./participants");
const settlements = require("./settlements");

const DAY = 24 * 3600;
/// Default thresholds (ETH) of the operational keys found in the deployment file. Batcher,
/// proposer, keeper and relayer keys are not in the file: name them in expected-roles.json `keys`
/// or with --key name=address[@l1|@l2][:min].
const DEFAULT_MIN_BALANCE = { guardian: "0.05", operator: "0.1", redeemer: "0.05" };

/// Run every check. opts: { fromBlock, chunk, deliveryGraceDays (8), keys: { name: { address, chain, min } }, now,
/// participantsSince (list ParticipantSet / TransfersOpened from that block) }
async function weeklyChecks(ctx, expected, opts = {}) {
  const f = findings();
  const report = {};
  const dep = expectedDeployment(ctx.dep, expected);
  const { EDSD: edsd, BurnReserve: burnReserve, PoVExporter: exporter, PoVGate: gate, PoVMirror: mirror,
    EnergyApplication: energyApp, EnergyCertificate: energyCertificate, TradeSettlement: settlement } = ctx.c;
  const step = async (name, fn) => {
    try {
      await fn();
    } catch (e) {
      f.error(name, `${name}: the check could not run: ${msg(e)}`);
    }
  };

  // 1. wiring and pending hand-overs (verifyWiring on the expected deployment)
  await step("wiring", async () => {
    const v = await runVerifyWiring(ctx, dep);
    for (const c of v.checks.filter((x) => !x.ok)) f.error("wiring", `wiring: ${c.label}`, c.detail || undefined);
    if (v.pendingHandovers.length) f.error("wiring", `pending hand-overs: ${v.pendingHandovers.join(", ")}`);
    report.wiring = { total: v.checks.length, failed: v.checks.filter((x) => !x.ok).length };
  });

  // 2. extra role holders, registry powers, every pending hand-over (verify-deployment's scan)
  let picture = null;
  await step("roles", async () => {
    picture = await rolePicture(ctx, expected, opts);
    roleFindings(ctx, expected, picture, f);
    report.roles = { scanFrom: picture.scan.from, events: picture.scan.logs, differences: picture.diffs.length, pending: picture.pending.length };
  });

  // 3. pauses (L2, and L1EDSD on Ethereum)
  await step("pauses", async () => {
    report.paused = [];
    for (const [n, c] of [["PoVGate", gate], ["EDSD", edsd], ["TradeSettlement", settlement], ["EnergyApplication", energyApp], ["BurnReserve", burnReserve], ["L1EDSD", ctx.c.L1EDSD]]) {
      if (!c) continue;
      if (await c.paused()) {
        f.error("pauses", `paused: ${n}`);
        report.paused.push(n);
      }
    }
  });

  // 3b. the USDvf closed loop (D-30)
  await step("closed-loop", async () => {
    report.closedLoop = await participants.closedLoopChecks(ctx, expected, f, { ...opts, eventsSince: opts.participantsSince });
  });

  // 4. EDSD supply invariants, stranded controllers
  await step("edsd", async () => {
    const controllers = dep.roles.EDSD.CONTROLLER_ROLE;
    let byController = 0n;
    for (const ctl of controllers) byController += await edsd.lockedByController(ctl);
    const totalLocked = await edsd.totalLocked();
    const totalSupply = await edsd.totalSupply();
    if (byController !== totalLocked) f.error("edsd", `EDSD contract: lockedByController sum ${byController} != totalLocked ${totalLocked}`);
    if (totalLocked > totalSupply) f.error("edsd", "EDSD contract: totalLocked > totalSupply");
    const pendingRedemptions = await edsd.pendingRedemptions();
    if (pendingRedemptions !== (await edsd.balanceOf(edsd.target))) f.error("edsd", "EDSD contract: pendingRedemptions != escrow balance");
    // every address that ever held CONTROLLER_ROLE and still has locks, without the role now
    const ever = picture ? ((picture.holders.EDSD || {}).CONTROLLER_ROLE || {}).everHeld || [] : [];
    const now = picture ? ((picture.holders.EDSD || {}).CONTROLLER_ROLE || {}).holders || [] : [];
    report.stranded = [];
    for (const ctl of ever) {
      if (now.some((x) => same(x, ctl))) continue;
      const locked = await edsd.lockedByController(ctl);
      if (locked > 0n) {
        f.error("edsd", `EDSD contract: stranded controller ${ctl}: ${locked} locked (base units) and no CONTROLLER_ROLE — unwind with EDSD.reclaimFor (emergency-retired-controller.md)`);
        report.stranded.push({ controller: ctl, locked });
      }
    }
    report.edsd = { totalSupply, totalLocked, byController, pendingRedemptions };
  });

  // 5. BurnReserve accounting identities, overdue buybacks, the period allowance
  await step("burn", async () => {
    const bal = await edsd.balanceOf(burnReserve.target);
    const [rec, wd, out, cov, ret, sw] = await Promise.all([
      burnReserve.totalEdsdReceived(), burnReserve.totalEdsdWithdrawn(), burnReserve.edsdOutstanding(),
      burnReserve.totalEdsdCovered(), burnReserve.totalEdsdReturned(), burnReserve.totalEdsdSwept(),
    ]);
    if (rec !== bal + out + cov + sw) f.error("burn", "BurnReserve: received != balance + outstanding + covered + swept");
    if (wd !== out + cov + ret) f.error("burn", "BurnReserve: withdrawn != outstanding + covered + returned");
    const overdue = await burnReserve.overdueBuybacks();
    if (overdue.length) f.error("burn", `BurnReserve: overdue buybacks ${overdue.join(",")}`);
    const [allowance, minBuyback] = [await burnReserve.periodAllowance(), await burnReserve.minBuybackAmount()];
    if (allowance < minBuyback) {
      f.warn("burn", `BurnReserve: period allowance ${allowance} is below the smallest buyback ${minBuyback}: no buyback can be opened until the period ends`);
    }
    report.burn = { balance: bal, received: rec, outstanding: out, overdue: [...overdue].map(String), periodAllowance: allowance, minBuyback };
  });

  // 6. energy: every CLE is backed by 100 consumed ETT units
  await step("energy", async () => {
    const cleCount = await energyCertificate.countOf(1); // Family.CLE
    if ((await energyApp.ettConsumedForCLE()) !== 100n * cleCount) f.error("energy", "Energy: ettConsumedForCLE != 100 x CLE count");
  });

  // 6b. settlement after revocation (D-31): open milestones of orders whose settled milestone
  //     rests on a record revoked since. TradeSettlement does not react to a revocation.
  await step("revoked-settlements", async () => {
    const found = await settlements.findRevokedSettlements(ctx, opts);
    settlements.settlementFindings(found, f);
    report.revokedSettlements = { orders: found.orders.length, openMilestones: found.orders.reduce((n, o) => n + o.open.length, 0), unfrozen: found.orders.reduce((n, o) => n + o.open.filter((m) => !m.frozen).length, 0) };
  });

  // 7. exports: no stale status on L2; the mirror's stored status equals the gate's for delivered records
  await step("exports", async () => {
    const start = await scanStart(ctx, opts);
    const logs = await getLogsChunked(ctx.l2, { address: exporter.target, topics: [exporter.interface.getEvent("RecordExported").topicHash] }, start.block, ctx.latest, opts.chunk);
    const ids = [...new Set(logs.map((l) => exporter.interface.parseLog(l).args.recordId))];
    const graceDays = opts.deliveryGraceDays ?? 8;
    const nowTs = opts.now ?? Number((await ctx.l2.getBlock("latest")).timestamp);
    report.exports = { exported: ids.length, unsent: [], undelivered: [] };
    if (!mirror && ids.length && (ctx.dep.export || {}).mirror) f.error("exports", `export: the mirror on L1 could not be read (${ctx.l1Error || "no L1 RPC"}): delivery not checked`);
    for (const r of ids) {
      if (await exporter.isStatusStale(r)) {
        f.error("exports", `export: status of ${r} not sent`);
        report.exports.unsent.push(r);
      } else if (mirror && (await mirror.isKnown(r)) && (await mirror.storedStatusOf(r)) !== (await gate.getRecord(r)).status) {
        const sent = await exporter.queryFilter(exporter.filters.StatusExported(r), start.block, ctx.latest);
        const last = sent.length ? sent[sent.length - 1] : null;
        const age = last ? nowTs - Number((await ctx.l2.getBlock(last.blockNumber)).timestamp) : null;
        const text = `export: status of ${r} sent but not delivered to L1`;
        if (age !== null && age < graceDays * DAY) f.warn("exports", text, `sent ${Math.round(age / 3600)} h ago; the L2→L1 path takes about 7 days`);
        else f.error("exports", text, age === null ? "no StatusExported found" : `sent ${Math.round(age / DAY)} days ago`);
        report.exports.undelivered.push(r);
      }
    }
  });

  // 7b. bridges: supplies and the burn ledger
  if (ctx.dep.bridge) await step("bridge", async () => bridgeChecks(ctx, f, report));

  // 8. balances of operational keys
  await step("balances", async () => balanceChecks(ctx, expected, opts.keys || {}, f, report));

  return { findings: f, report };
}

/// Bridge supply invariants (routine-weekly-checks.md items 4 and 7; EdmaBridgeSupplyInvariantViolated.md).
async function bridgeChecks(ctx, f, report) {
  const b = ctx.dep.bridge;
  const B = new ethers.Interface(["function deposits(address, address) view returns (uint256)"]);
  const deposits = (provider, bridge, a, c) => new ethers.Contract(bridge, B, provider).deposits(a, c);
  report.bridge = {};
  // No L1EDSD (the closed loop of D-30: it is deployed only after EDSD.openTransfers): no USDvf
  // on Ethereum, nothing to check for it.
  const hasL1Edsd = isAddr(b.L1EDSD);
  const hasEdm = isAddr(b.L2EDM) && isAddr(b.L1EDM);
  if (!hasL1Edsd) report.bridge.edsd = "no L1EDSD in the deployment (USDvf closed loop): not checked";
  if (!hasL1Edsd && !hasEdm) return;
  if (!ctx.l1) {
    f.error("bridge", `bridge: L1 not readable (${ctx.l1Error || "no L1 RPC"}): ${[hasL1Edsd && "L1EDSD", hasEdm && "EDM"].filter(Boolean).join(" and ")} supplies not checked`);
    return;
  }
  if (hasL1Edsd) {
    const supply = await ctx.c.L1EDSD.totalSupply();
    const escrow = await deposits(ctx.l2, b.l2StandardBridge, ctx.dep.contracts.EDSD, b.L1EDSD);
    report.bridge.edsd = { l1Supply: supply, l2Escrow: escrow };
    if (supply > escrow) f.error("bridge", `bridge: L1EDSD.totalSupply ${supply} > L2StandardBridge.deposits(EDSD, L1EDSD) ${escrow} (EdmaBridgeSupplyInvariantViolated)`);
  }
  if (hasEdm) {
    const token = ctx.c.L2EDM;
    const [supply, burned, escrow] = [await token.totalSupply(), await token.totalBurned(), await deposits(ctx.l1, b.l1StandardBridge, b.L1EDM, b.L2EDM)];
    report.bridge.edm = { l2Supply: supply, l2Burned: burned, l1Escrow: escrow };
    if (escrow < supply + burned) f.error("bridge", `bridge: L1StandardBridge.deposits(EDM, L2EDM) ${escrow} < L2EDM.totalSupply ${supply} + totalBurned ${burned} (EDM escrow below L2 supply plus burned; routine-weekly-checks.md)`);
    const reported = await token.lastReportedBurned();
    if (reported < burned) f.warn("bridge", `burn ledger: ${burned - reported} EDM burned on L2 not reported yet (L2EDM.reportBurned)`);
    if (isAddr(b.L1EDMBurnLedger)) {
      const onL1 = await ctx.c.L1EDMBurnLedger.burnedOnL2();
      report.bridge.ledger = { burnedOnL2: onL1, l2TotalBurned: burned, lastReported: reported };
      if (onL1 > burned) f.error("bridge", `burn ledger: L1EDMBurnLedger.burnedOnL2 ${onL1} > L2EDM.totalBurned ${burned} (the ledger overstates)`);
      else if (onL1 < reported) f.warn("bridge", `burn ledger: L1EDMBurnLedger.burnedOnL2 ${onL1} behind the last report ${reported} (report not relayed yet)`);
    }
  }
}

/// Balances of operational keys against thresholds.
async function balanceChecks(ctx, expected, keys, f, report) {
  const list = {};
  for (const [name, min] of Object.entries(DEFAULT_MIN_BALANCE)) {
    if (isAddr(expected[name])) list[name] = { address: expected[name], chain: "l2", min };
  }
  for (const [name, k] of Object.entries(expected.keys || {})) list[name] = { chain: "l2", ...list[name], ...k };
  for (const [name, k] of Object.entries(keys)) list[name] = { chain: "l2", ...list[name], ...k };
  report.balances = [];
  for (const [name, k] of Object.entries(list)) {
    if (!isAddr(k.address)) { f.error("balances", `balance: key ${name} has no address`); continue; }
    const provider = k.chain === "l1" ? ctx.l1 : ctx.l2;
    if (!provider) { f.error("balances", `balance: ${name} ${k.address} on L1 not read (${ctx.l1Error || "no L1 RPC"})`); continue; }
    const bal = await provider.getBalance(k.address);
    const min = ethers.parseEther(String(k.min ?? "0"));
    report.balances.push({ name, address: k.address, chain: k.chain, balance: ethers.formatEther(bal), min: ethers.formatEther(min) });
    if (bal < min) f.error("balances", `balance: ${name} ${k.address} on ${k.chain.toUpperCase()} holds ${ethers.formatEther(bal)} ETH, below ${ethers.formatEther(min)}`);
  }
}

/// The drill's `weeklyChecks(f, dep)`: same input (the drill fixture and the address file as
/// rewritten after the hand-over), same output (the list of messages, [] when clean).
async function weeklyChecksForDrill(f, dep = f.accepted) {
  const hre = require("hardhat");
  const { abisFromHre, makeContext } = require("./core");
  const ctx = await makeContext(dep, { l2: hre.ethers.provider, l1: hre.ethers.provider, abis: abisFromHre(hre) });
  const res = await weeklyChecks(ctx, expectedRoles(dep), { fromBlock: 0 });
  return res.findings.map((x) => x.message);
}

function render(res, out, ctx) {
  out(`weekly-checks — ${ctx.networkName} (chain ${ctx.chainId}), L2 block ${ctx.latest}${ctx.l1 ? `, L1 chain ${ctx.l1ChainId}` : ", no L1"}`);
  const r = res.report;
  if (r.wiring) out(`  1. wiring: ${r.wiring.total - r.wiring.failed} of ${r.wiring.total} checks passed`);
  if (r.roles) out(`  2. role holders: ${r.roles.events} role events since block ${r.roles.scanFrom}; ${r.roles.differences} difference(s) from the expected holders; ${r.roles.pending} pending hand-over(s)`);
  if (r.paused) out(`  3. pauses: ${r.paused.length ? r.paused.join(", ") : "nothing paused"}`);
  if (r.closedLoop) {
    out(`     USDvf closed loop (D-30): ${participants.renderState(r.closedLoop)}`);
    participants.renderEvents(r.closedLoop, out, "       ");
  }
  if (r.edsd) out(`  4. USDvf: supply ${r.edsd.totalSupply}, locked ${r.edsd.totalLocked} (by listed controllers ${r.edsd.byController}), pending redemptions ${r.edsd.pendingRedemptions}; stranded controllers ${r.stranded.length}`);
  if (r.bridge) out(`     bridges: ${JSON.stringify(r.bridge, (k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
  if (r.burn) out(`  5. BurnReserve: balance ${r.burn.balance}, outstanding ${r.burn.outstanding}, overdue [${r.burn.overdue.join(",")}], period allowance ${r.burn.periodAllowance} (smallest buyback ${r.burn.minBuyback})`);
  if (r.revokedSettlements) out(`  6b. settlement after revocation: ${r.revokedSettlements.orders} order(s) with a settled milestone on a REVOKED record; open milestones ${r.revokedSettlements.openMilestones}, not frozen ${r.revokedSettlements.unfrozen}`);
  if (r.exports) out(`  7. exports: ${r.exports.exported} exported record(s); status not sent ${r.exports.unsent.length}; sent, not delivered ${r.exports.undelivered.length}`);
  if (r.balances) for (const b of r.balances) out(`  8. balance ${b.name} ${b.address} (${b.chain}): ${b.balance} ETH (min ${b.min})`);
  out("  not covered here (no chain state): keeper/relayer health, chain heads, disk, clock (items 9–10), bank reconciliation");
}

module.exports = { weeklyChecks, weeklyChecksForDrill, bridgeChecks, balanceChecks, render, DEFAULT_MIN_BALANCE };
