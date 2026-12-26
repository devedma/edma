// The L1 leg of the keeper on a real OP Stack chain: a thin adapter that asks the relayer's own
// stage functions (script/relay/relay.js, through relay-bridge.js) where a withdrawal stands
// and lets them send the next transaction. Nothing about proofs or the portal is reimplemented
// here.
//
// The interface the keeper needs from any transport (test/keeper/_mock-transport.js is the
// second implementation, over the mock messenger):
//   init()                      → parameters for the health output
//   paused()                    → true while the rollup's L1 contracts are paused
//   plan(message)               → { stage, action, blocker }
//        stage   sent | proven | finalized_failed | done | lost
//        action  null | "prove" | "resolve" | "finalize" | "replay"  — what could be sent now
//        blocker why nothing can be sent now (null when an action is possible)
//   execute(message, action, { attempt }) → { txs: [{ hash, action }], outcome }
//        sends through the signer it was given (the keeper's guarded signer: budget rails)
"use strict";

const { ethers } = require("ethers");
const { loadRelay } = require("./relay-bridge");
const { gasBufferFor } = require("./lib");

class OpStackTransport {
  /// @param p { l1, l2, signer, l1Messenger, portal?, mirror?, exporter?, cfg, log }
  constructor(p) {
    this.p = p;
    this.relay = loadRelay();
    this.L = this.relay.lib;
    this.items = new Map();
    this.games = new Map();
  }

  async init() {
    const { l1, l2, signer, cfg } = this.p;
    // The relayer's own context: the same contracts, the same probe of the L1 generation
    // (October 2024 portal or op-contracts v9 with its AnchorStateRegistry). `status`/`noWait`
    // make its functions return instead of looping; `status` is switched on while planning
    // (read-only) and off to act.
    const o = { txs: [], allPending: false, status: false, noWait: true, poll: cfg.pollSeconds, gasBuffer: cfg.gasBufferPercent, finalizeGas: cfg.finalizeGas || "estimate" };
    this.ctx = await this.relay.makeContext({ o, l1, l2, signer, l1Messenger: this.p.l1Messenger, portal: this.p.portal || null });
    const c = this.ctx.cfg;
    this.info = {
      kind: "op-stack", relayFunctions: this.relay.via, generation: c.generation, anchorStateRegistry: c.anchorStateRegistry,
      portal: await this.ctx.portal.getAddress(), disputeGameFactory: await this.ctx.factory.getAddress(),
      portalVersion: c.portalVersion, respectedGameType: Number(c.respectedGameType),
      proofMaturityDelaySeconds: Number(c.proofMaturityDelaySeconds),
      disputeGameFinalityDelaySeconds: Number(c.disputeGameFinalityDelaySeconds),
    };
    return this.info;
  }

  /// SuperchainConfig.paused(), as the L1 messenger reports it (the portal reports the same flag).
  async paused() {
    return Boolean(await this.ctx.messenger.paused());
  }

  /// The relayer's item for a message: read from the L2 receipt once, then kept.
  ///   kind "record" | "status": the export message of (recordId, nonce)
  ///   kind "burn-report":        L2EDM.reportBurned of the value `nonce` (totalBurned)
  async item(message) {
    const key = `${message.recordId}:${message.nonce}`;
    if (this.items.has(key)) return this.items.get(key);
    const items = await this.relay.loadItems(this.ctx, [message.l2TxHash]);
    const item = message.kind === "burn-report"
      ? items.find((i) => i.bridge && i.bridge.kind === "burn-report" && BigInt(i.bridge.totalBurned) === BigInt(message.nonce))
      : items.find(
        (i) => i.payload && i.payload.kind === message.kind && String(i.payload.recordId).toLowerCase() === message.recordId &&
          BigInt(i.payload.nonce) === BigInt(message.nonce)
      );
    if (!item) throw new Error(`L2 transaction ${message.l2TxHash} carries no ${message.kind} message for ${message.recordId} with nonce ${message.nonce}`);
    this.items.set(key, item);
    return item;
  }

  /// Where a bridge withdrawal seen on L2 stands on L1 (for the alerts; the keeper does not
  /// relay users' withdrawals). `w` { l2TxHash, logIndex, l2Token, amount }. Returns
  /// { relayed, failed, finalized }.
  async messageState(w) {
    const key = `bridge:${w.l2TxHash}:${w.logIndex}`;
    let item = this.items.get(key);
    if (!item) {
      const items = await this.relay.loadItems(this.ctx, [w.l2TxHash]);
      item = items.find((i) => i.bridge && i.bridge.kind === "bridge-erc20" && String(i.bridge.l2Token).toLowerCase() === String(w.l2Token).toLowerCase() &&
        BigInt(i.bridge.amount) === BigInt(w.amount));
      if (!item) throw new Error(`L2 transaction ${w.l2TxHash} carries no bridge message for ${w.l2Token}`);
      this.items.set(key, item);
    }
    const s = await this.relay.readState(this.ctx, item);
    return { relayed: Boolean(s.relayed), failed: Boolean(s.failed), finalized: Boolean(s.finalized) };
  }

  forget(message) {
    this.items.delete(`${message.recordId}:${message.nonce}`);
  }

  async plan(message) {
    const { relay, ctx } = this;
    const item = await this.item(message);
    const s = await relay.readState(ctx, item);
    const detail = { withdrawalHash: item.withdrawalHash, messageHash: item.message && item.message.messageHash };
    if (s.relayed) return { stage: "done", action: null, blocker: null, detail };
    if (s.finalized) {
      if (s.failed) return { stage: "finalized_failed", action: "replay", blocker: null, detail };
      return { stage: "lost", action: null, blocker: "finalized on L1, but the messenger holds neither a success nor a failure for the message", detail };
    }
    if (s.proven && s.proven.usable) {
      detail.game = s.proven.game;
      detail.proofSubmitter = s.proven.submitter;
      ctx.o.status = true; // read-only: finalizeCheck reports instead of resolving
      let c;
      try {
        c = await relay.finalizeCheck(ctx, item);
      } finally {
        ctx.o.status = false;
      }
      if (c.kind === "ready") return { stage: "proven", action: "finalize", blocker: null, detail };
      if (c.kind === "resolve") return { stage: "proven", action: "resolve", blocker: null, detail };
      if (c.kind === "done") return { stage: "proven", action: null, blocker: "finalized by somebody else a moment ago", detail };
      // The proof can never be finalized (game lost, blacklisted, retired …): prove again.
      if (c.kind === "reprove") return this.planProve(message, item, detail, `the earlier proof is unusable (${c.blocker})`);
      return { stage: "proven", action: null, blocker: c.blocker, detail };
    }
    return this.planProve(message, item, detail, s.proven ? "the earlier proof was made against a game that was lost or blacklisted" : null);
  }

  async planProve(message, item, detail, note) {
    const g = await this.relay.findGame(this.ctx, item.l2Block);
    if (!g) {
      return { stage: "sent", action: null, blocker: `no usable dispute game covers L2 block ${item.l2Block} yet (waiting for the proposer)`, detail };
    }
    this.games.set(`${message.recordId}:${message.nonce}`, g);
    detail.game = g.address;
    detail.note = note;
    return { stage: "sent", action: "prove", blocker: null, detail };
  }

  async execute(message, action, { attempt = 0 } = {}) {
    const { relay, ctx } = this;
    const item = await this.item(message);
    const cfg = this.p.cfg;
    ctx.o.status = false;
    if (action === "prove") {
      const g = this.games.get(`${message.recordId}:${message.nonce}`) || (await relay.findGame(ctx, item.l2Block));
      if (!g) throw new Error("no usable dispute game any more");
      await relay.prove(ctx, item, g);
      return { txs: [{ hash: item.txs.prove.hash, action }], outcome: "proven" };
    }
    if (action === "resolve") {
      await relay.readState(ctx, item);
      const before = ctx.resolveTxs.length;
      const r = await relay.tryResolve(ctx, item.state.proven.game);
      return { txs: ctx.resolveTxs.slice(before).map((t) => ({ hash: t.hash, action: `resolve:${t.call}` })), outcome: `game status ${this.L.GAME_STATUS[r.status]}` };
    }
    if (action === "finalize") {
      await relay.readState(ctx, item);
      if (item.state.finalized) return { txs: [], outcome: "already finalized by somebody else" };
      ctx.o.gasBuffer = gasBufferFor(attempt, cfg.gasBufferPercent, cfg.maxGasBufferPercent);
      const receipt = await relay.finalize(ctx, item);
      const outcome = relay.relayOutcome(ctx, item, receipt);
      return { txs: [{ hash: receipt.hash, action }], outcome: outcome === true ? "relayed" : outcome === false ? "failed on L1" : "no relay event" };
    }
    if (action === "replay") {
      // More gas with every attempt: the buffer on top of the estimate doubles.
      ctx.o.gasBuffer = gasBufferFor(attempt, cfg.gasBufferPercent, cfg.maxGasBufferPercent);
      const ok = await relay.replay(ctx, item);
      const txs = item.txs.replay ? [{ hash: item.txs.replay.hash, action }] : [];
      if (!ok) {
        const e = new Error(`replay did not succeed: ${item.replayError || "the message failed again"}`);
        e.txs = txs;
        throw e;
      }
      return { txs, outcome: "relayed" };
    }
    throw new Error(`unknown action ${action}`);
  }
}

module.exports = { OpStackTransport };
