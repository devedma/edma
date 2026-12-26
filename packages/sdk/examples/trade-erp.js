"use strict";
// Example (integration guide, "Integrating trade settlement into an ERP/marketplace"): map an
// ERP's purchase-order lifecycle onto TradeSettlement with idempotent writes, settle a milestone
// after a dry run, and drive the ERP's state machine from the contract's events with reorg
// detection.
//
// `op` is an EdmaClient on the operator's signer (OPERATOR_ROLE on TradeSettlement), `submitter`
// an EdmaClient on any funded key (settle needs no role), `reader` one on a provider.
//
// Tested by packages/contracts/test/sdk/Examples.test.js.
const { ethers } = require("ethers");
const { OrderStatus, MilestoneStatus, EventIndexer, waitForFinality } = require("@edma/sdk");

// #region ids
// Deterministic ids derived from the ERP's own keys: a retry computes the same id, and the
// contract refuses an id that was used before (OrderExists), so a write is never doubled.
const orderIdOf = (tenant, poNumber) => ethers.id(`edma-po:${tenant}:${poNumber}`);
const paymentRefOf = (bankTransactionId) => ethers.id(`payment:${bankTransactionId}`);
const refundRefOf = (creditNoteId) => ethers.id(`refund:${creditNoteId}`);
// milestone ids are the names of the schedule ("ON_BOARD", "CUSTOMS", ...), hashed
const milestoneIdOf = (name) => ethers.id(name);
// #endregion ids

// #region create-and-fund
/** PO accepted → createOrder, once. Safe to call again after a timeout or a crash. */
async function ensureOrderCreated(op, order) {
  const current = await op.getOrder(order.orderId);
  if (current.status !== OrderStatus.NONE) {
    if (current.supplier !== order.supplier || current.totalValue !== order.totalValue) {
      throw new Error(`order ${order.orderId} already exists with other terms`);
    }
    return { created: false, status: current.status };
  }
  // Closed loop (D-30): fundOrder mints to the supplier, which must be a participant by then.
  if (!(await op.canReceive(order.supplier))) {
    throw new Error(`supplier ${order.supplier} is not a USDvf participant: onboarding is not complete`);
  }
  const tx = await op.createOrder(order.orderId, order.supplier, order.corridorId, order.totalValue, order.milestones);
  return { created: true, status: OrderStatus.CREATED, txHash: tx.txHash };
}

/** Buyer's payment received → fundOrder, once, with the bank reference as paymentRef. */
async function ensureOrderFunded(op, orderId, paymentRef) {
  const current = await op.getOrder(orderId);
  if (current.paymentRef !== ethers.ZeroHash) {
    // funded before (the order may have completed or been cancelled since)
    if (current.paymentRef !== paymentRef) throw new Error(`order ${orderId} was funded under another payment reference`);
    return { funded: false, status: current.status, terms: await op.feeTermsOf(orderId) };
  }
  if (current.status !== OrderStatus.CREATED) throw new Error(`order ${orderId} cannot be funded in status ${current.status}`);
  const tx = await op.fundOrder(orderId, paymentRef);
  // the fee terms every settlement of this order will use, fixed now
  return { funded: true, status: OrderStatus.FUNDED, txHash: tx.txHash, terms: await op.feeTermsOf(orderId) };
}
// #endregion create-and-fund

// #region settle
/**
 * Inspection / shipping documents attested → settle the milestone, after a dry run. A dry run
 * that fails sends nothing; a sent settlement that is rejected is recorded on-chain and returned.
 */
async function settleMilestone(submitter, orderId, milestoneId, hashes, attestations) {
  const quote = await submitter.quoteMilestoneFee(orderId, milestoneId); // on the terms fixed at funding
  const dryRun = await submitter.simulateSettle(orderId, milestoneId, hashes.povHash, hashes.factHash, attestations);
  if (!dryRun.settled) return { sent: false, settled: false, reason: dryRun.reason, explanation: dryRun.explanation, quote };
  const result = await submitter.settle(orderId, milestoneId, hashes.povHash, hashes.factHash, attestations);
  return {
    sent: true,
    settled: result.settled,
    reason: result.reason,
    explanation: result.explanation,
    txHash: result.txHash,
    receipt: result.receipt, // receiptId, recordId, fee, treasuryAmount, burnReserveAmount, netToSupplier, ...
    quote,
  };
}
// #endregion settle

// #region finality
/**
 * Fund an order and return only once that is final enough to act on off-chain. "Mined" on an
 * OP Stack chain is the sequencer's unsafe head; "safe" is derived from data posted to L1.
 */
async function fundOrderWhenSafe(op, provider, orderId, paymentRef) {
  // the write itself returns only once its block is under the safe head
  const funded = await op.withTxOptions({ finality: "safe", timeoutMs: 600_000 }).fundOrder(orderId, paymentRef);
  // or wait afterwards for any result (every write result carries blockNumber and blockHash);
  // throws TransactionReorgedError if the block was replaced, FinalityTimeoutError after timeoutMs
  const final = await waitForFinality(provider, funded, "finalized", { pollIntervalMs: 2000, timeoutMs: 3_600_000 });
  return { txHash: funded.txHash, blockNumber: funded.blockNumber, finalizedHead: final.headNumber };
}
// #endregion finality

// #region sync
/**
 * The ERP's view of its orders, rebuilt from TradeSettlement's events. The SDK's EventIndexer
 * reads them page by page up to `level` ("safe" by default: derived from batches posted to L1;
 * "latest" is the sequencer's unsafe head; "finalized" waits for L1 finality) and checks that
 * the last block applied is still on the chain. The state is a pure function of the events, so
 * after a reorganisation it is simply rebuilt from `fromBlock`. A production ERP stores
 * `checkpoint` in the same database transaction as the state it derived.
 */
class ErpOrderSync {
  constructor(provider, settlementAddress, { fromBlock = 0, level = "safe" } = {}) {
    this.indexer = new EventIndexer(provider, { contracts: { [settlementAddress]: "TradeSettlement" }, fromBlock, head: level });
    this.reset();
  }

  reset() {
    this.orders = new Map();
    this.checkpoint = null; // { blockNumber, blockHash, history } of the last block applied
    this.resets = (this.resets ?? -1) + 1;
  }

  async poll() {
    const batch = await this.indexer.poll(this.checkpoint);
    if (batch.reorg) {
      this.reset(); // reorganised: rebuild
      return this.poll();
    }
    for (const e of batch.events) this.apply(e);
    this.checkpoint = batch.checkpoint;
    return batch.events;
  }

  apply(e) {
    const a = e.args;
    const order = this.orders.get(a.orderId) ?? { status: "UNKNOWN", milestones: {} };
    const milestone = (id) => (order.milestones[id] = order.milestones[id] ?? { status: "PENDING" });
    switch (e.name) {
      case "OrderCreated": Object.assign(order, { status: "PO_REGISTERED", supplier: a.supplier, totalValue: a.totalValue }); break;
      case "OrderFunded": Object.assign(order, { status: "FUNDED", paymentRef: a.paymentRef }); break;
      case "OrderFeeTermsFixed": order.feeTerms = { rateBps: Number(a.rateBps), cumulativeCapBps: Number(a.cumulativeCapBps) }; break;
      case "MilestoneSettled":
        Object.assign(milestone(a.milestoneId), { status: "PAID", receiptId: a.receiptId, recordId: a.recordId, fee: a.fee, net: a.netToSupplier });
        break;
      case "SettlementRejected": milestone(a.milestoneId).lastRejection = a.reason; break; // still PENDING
      case "MilestoneFrozen": milestone(a.milestoneId).onHold = a.frozen; break;
      case "MilestoneCancelled": Object.assign(milestone(a.milestoneId), { status: "REFUND_DUE", amount: a.amount, refundRef: a.refundRef }); break;
      case "OrderCancelled": Object.assign(order, { status: "CANCELLED", refundRef: a.refundRef }); break;
      case "OrderCompleted": order.status = "COMPLETED"; break;
      default: return; // role, pause and admin events are not order state
    }
    this.orders.set(a.orderId, order);
  }
}
// #endregion sync

// #region read-state
/** The chain's own view of an order, milestone by milestone, with each milestone's lock. */
async function orderSnapshot(reader, orderId) {
  const [order, ids, terms] = await Promise.all([reader.getOrder(orderId), reader.getMilestoneIds(orderId), reader.feeTermsOf(orderId)]);
  const milestones = [];
  for (const milestoneId of ids) {
    const [m, lock] = await Promise.all([reader.getMilestone(orderId, milestoneId), reader.lockOf(orderId, milestoneId)]);
    const receipt = m.status === MilestoneStatus.SETTLED ? await reader.getReceipt(m.receiptId) : null;
    milestones.push({ milestoneId, status: m.status, frozen: m.frozen, amount: m.amount, lockState: lock.state, receipt });
  }
  return { order, terms, milestones, balances: await reader.balancesOf(order.supplier) };
}
// #endregion read-state

module.exports = {
  orderIdOf, paymentRefOf, refundRefOf, milestoneIdOf,
  ensureOrderCreated, ensureOrderFunded, fundOrderWhenSafe, settleMilestone, ErpOrderSync, orderSnapshot,
};
