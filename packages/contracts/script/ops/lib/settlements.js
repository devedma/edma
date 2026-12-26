// revoked-settlements: what a PoV revocation leaves open in TradeSettlement.
//
// A record is the PASS of ONE milestone (subject = TradeSettlement.subjectOf(orderId, milestoneId);
// MilestoneSettled carries its recordId). Revoking it (PoVGate.revoke) changes nothing in
// TradeSettlement: the tranche already paid stays paid, and the OTHER milestones of the same order
// stay settleable by anyone who brings a PASS for them. The contracts are deliberately not coupled
// (spec §16, decision D-31): the operator decides, per order, whether to freeze
// (`setFrozen`), cancel (`cancelMilestone` / `cancelOrder`) or let the rest of the order run.
//
// This tool finds those orders: every MilestoneSettled whose record is REVOKED now, grouped by
// order, with the order's milestones that are still PENDING (open, unsettled) and whether each is
// frozen. Findings: an open milestone that is not frozen is an error (a decision is due); a frozen
// one a warning (decided for now, but the order is still open). With --freeze-plan it plans
// `TradeSettlement.setFrozen(orderId, milestoneId, true, "<incident> …")` for every open, unfrozen
// milestone, sent by the operator (OPERATOR_ROLE), through the usual --dry-run / --safe-batch /
// --send paths.
const { same, getLogsChunked, scanStart, findings } = require("./core");
const { makeCall } = require("./calls");

const ORDER_STATUS = ["NONE", "CREATED", "FUNDED", "COMPLETED", "CANCELLED"];
const MILESTONE_STATUS = ["NONE", "PENDING", "SETTLED", "CANCELLED"];
const RECORD_STATUS = ["NONE", "VALID", "REVOKED"];

/// opts: { fromBlock, toBlock, chunk, orders: [orderId] to restrict }.
/// Returns { from, to, settledScanned, orders: [{ orderId, status, supplier, revoked: [...], open: [...] }] }.
async function findRevokedSettlements(ctx, opts = {}) {
  const settlement = ctx.c.TradeSettlement;
  const gate = ctx.c.PoVGate;
  if (!settlement || !gate) throw new Error("the deployment has no TradeSettlement or PoVGate");
  const start = await scanStart(ctx, opts);
  const toBlock = opts.toBlock !== undefined && opts.toBlock !== null && opts.toBlock !== "" ? Number(opts.toBlock) : ctx.latest;
  const ev = settlement.interface.getEvent("MilestoneSettled");
  const logs = await getLogsChunked(ctx.l2, { address: settlement.target, topics: [ev.topicHash] }, start.block, toBlock, opts.chunk);
  const only = (opts.orders || []).map((x) => String(x).toLowerCase());
  const byOrder = new Map();
  for (const log of logs) {
    const e = settlement.interface.parseLog(log);
    const orderId = e.args.orderId;
    if (only.length && !only.includes(orderId.toLowerCase())) continue;
    const recordId = e.args.recordId;
    const record = await gate.getRecord(recordId);
    const status = RECORD_STATUS[Number(record.status)];
    if (status !== "REVOKED") continue;
    if (!byOrder.has(orderId)) byOrder.set(orderId, []);
    byOrder.get(orderId).push({
      milestoneId: e.args.milestoneId, recordId, receiptId: e.args.receiptId, trancheGross: e.args.trancheGross,
      settledBlock: log.blockNumber, settledTx: log.transactionHash,
    });
  }
  const orders = [];
  for (const [orderId, revoked] of byOrder) {
    const o = await settlement.getOrder(orderId);
    const open = [];
    for (const milestoneId of await settlement.getMilestoneIds(orderId)) {
      const m = await settlement.getMilestone(orderId, milestoneId);
      if (MILESTONE_STATUS[Number(m.status)] !== "PENDING") continue;
      open.push({ milestoneId, frozen: m.frozen, amount: m.amount, schemaId: m.schemaId });
    }
    orders.push({ orderId, status: ORDER_STATUS[Number(o.status)], supplier: o.supplier, openCount: Number(o.openCount), revoked, open });
  }
  return { from: start.block, to: toBlock, settledScanned: logs.length, orders };
}

/// An open, unfrozen milestone of an order with a revoked settled milestone: error. Frozen: warning.
function settlementFindings(found, f = findings()) {
  for (const o of found.orders) {
    const revoked = o.revoked.map((r) => `${r.milestoneId} (record ${r.recordId})`).join(", ");
    for (const m of o.open) {
      if (m.frozen) {
        f.warn("revoked-settlements", `order ${o.orderId}: milestone ${m.milestoneId} is open and frozen; settled milestone(s) ${revoked} rest on REVOKED record(s): decide whether to cancel or unfreeze`);
      } else {
        f.error("revoked-settlements", `order ${o.orderId}: milestone ${m.milestoneId} is open and NOT frozen, anyone with a PASS can still settle it; settled milestone(s) ${revoked} rest on REVOKED record(s): freeze (TradeSettlement.setFrozen), cancel (cancelMilestone / cancelOrder) or accept (ops/runbooks/emergency-attestor-compromise.md)`);
      }
    }
  }
  return f;
}

/// setFrozen(true) for every open, unfrozen milestone, by the operator. opts: { incident, operator }.
function freezePlan(ctx, found, opts) {
  const calls = [];
  for (const o of found.orders) {
    for (const m of o.open) {
      if (m.frozen) continue;
      calls.push(makeCall(ctx, {
        contract: "TradeSettlement", address: ctx.c.TradeSettlement.target, fn: "setFrozen",
        args: [o.orderId, m.milestoneId, true, `${opts.incident} settled milestone of this order rests on a revoked PoV record`],
        sender: opts.operator, senderRole: "operator of TradeSettlement (OPERATOR_ROLE)",
      }));
    }
  }
  return calls;
}

function render(found, out) {
  out(`revoked-settlements — MilestoneSettled events from block ${found.from} to ${found.to}: ${found.settledScanned} scanned, ${found.orders.length} order(s) with a settled milestone whose record is REVOKED`);
  for (const o of found.orders) {
    out(`  order ${o.orderId}  ${o.status}  supplier ${o.supplier}  open milestones ${o.open.length}`);
    for (const r of o.revoked) out(`      settled ${r.milestoneId}  record ${r.recordId} REVOKED  receipt ${r.receiptId}  tranche ${r.trancheGross}  block ${r.settledBlock}`);
    for (const m of o.open) out(`      OPEN    ${m.milestoneId}  ${m.frozen ? "frozen" : "NOT FROZEN"}  amount ${m.amount}  schema ${m.schemaId}`);
  }
}

/// For records-by-attestor --revoke-plan: the trade records about to be revoked whose order still
/// has open milestones. Returns note strings.
async function notesForRevocations(ctx, tradeRecords) {
  const settlement = ctx.c.TradeSettlement;
  if (!settlement || !tradeRecords.length) return [];
  const notes = [];
  for (const r of tradeRecords) {
    if (!same(r.consumer, settlement.target)) continue;
    const settledLogs = await ctx.l2.getLogs({
      address: settlement.target, topics: [settlement.interface.getEvent("MilestoneSettled").topicHash],
      fromBlock: r.block, toBlock: r.block,
    });
    for (const log of settledLogs) {
      const e = settlement.interface.parseLog(log);
      if (e.args.recordId !== r.recordId) continue;
      const ids = await settlement.getMilestoneIds(e.args.orderId);
      let open = 0;
      for (const id of ids) if (MILESTONE_STATUS[Number((await settlement.getMilestone(e.args.orderId, id)).status)] === "PENDING") open += 1;
      if (open) notes.push(`record ${r.recordId} settled milestone ${e.args.milestoneId} of order ${e.args.orderId}, which has ${open} open milestone(s): revoking does not stop them; afterwards run revoked-settlements (--freeze-plan) and decide`);
    }
  }
  return notes;
}

module.exports = { findRevokedSettlements, settlementFindings, freezePlan, render, notesForRevocations, ORDER_STATUS, MILESTONE_STATUS };
