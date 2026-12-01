// Test-only L1 leg for the keeper, over MockCrossDomainMessenger. Not a test file.
//
// Hardhat is one chain and has no OptimismPortal, so the stages a real withdrawal goes through
// are modelled like this:
//   prove     the mock messenger has no proof stage. A proof is recorded ON CHAIN as an ERC-20
//             allowance of the prover on a test token: approve(address(0x1000 + index), time).
//             (On chain, not in JavaScript memory, so that it survives a simulated crash of the
//             keeper exactly as a real proof would.) Anybody's proof counts, as on the portal.
//   wait      `proofDelay` seconds of chain time after the proof.
//   resolve   optional (`world.needsResolve`): one marker approve(address(0x2000), 1) by anybody.
//   finalize  the mock messenger's first delivery: relayMessage(index) — real gas accounting.
//   replay    relayMessage(index) again for a message the messenger holds as failed; the gas limit
//             doubles with every attempt, starting at `replayGas`.
// Every transaction is simulated first and not sent if it would revert, as the relayer does.
const { ethers } = require("ethers");

const PROOF_BASE = 0x1000n;
// Burn reports travel through the bridge fixture's own pair of messengers (test/bridge): their
// indexes are counted separately, so their proofs are recorded at a distinct slot range.
const BURN_PROOF_OFFSET = 1_000_000n;
const LEDGER_IFACE = new ethers.Interface(["function receiveTotalBurned(uint256 totalBurned)"]);
const RESOLVE_MARK = ethers.getAddress("0x0000000000000000000000000000000000002000");
const proofSlot = (index) => ethers.getAddress(ethers.toBeHex(PROOF_BASE + BigInt(index), 20));

class MockMessengerTransport {
  /// @param p { provider, signer, l1Messenger, l2Messenger, token, mirror, world, proofDelay, finalizeGas, replayGas,
  ///             bridgeL1Messenger?, bridgeL2Messenger?, l2Bridge? }
  ///        l1Messenger, l2Messenger, token: contracts (any runner); world: { provers: [addresses], needsResolve, proposalReady }
  ///        bridge*: the messenger pair (and L2 bridge) of the bridge tokens, when they are not the export's
  constructor(p) {
    this.p = { proofDelay: 0, finalizeGas: 3_000_000, replayGas: 150_000, ...p };
    this.l1m = p.l1Messenger.connect(p.signer);
    this.bl1m = (p.bridgeL1Messenger || p.l1Messenger).connect(p.signer);
    this.bl2m = p.bridgeL2Messenger || p.l2Messenger;
    this.separateBridge = Boolean(p.bridgeL1Messenger);
    this.token = p.token.connect(p.signer);
    this.indexes = new Map();
    this.sent = [];
  }

  async init() {
    if (!this.p.world.provers.includes(this.p.signer.address)) this.p.world.provers.push(this.p.signer.address);
    return { kind: "mock-messenger", proofMaturityDelaySeconds: this.p.proofDelay };
  }

  async paused() {
    return this.l1m.paused();
  }

  /// Index of the message in the L2 messenger's list, from the SentMessage log of the L2 transaction.
  async index(message) {
    const key = `${message.recordId}:${message.nonce}`;
    if (this.indexes.has(key)) return this.indexes.get(key);
    if (message.kind === "burn-report") {
      const receipt = await this.p.provider.getTransactionReceipt(message.l2TxHash);
      const l2Address = (await this.bl2m.getAddress()).toLowerCase();
      for (const log of receipt.logs) {
        if (log.address.toLowerCase() !== l2Address) continue;
        const parsed = this.bl2m.interface.parseLog({ topics: [...log.topics], data: log.data });
        if (!parsed || parsed.name !== "SentMessage") continue;
        let call = null;
        try {
          call = LEDGER_IFACE.parseTransaction({ data: parsed.args.message });
        } catch (_) { /* another message */ }
        if (call && call.args[0] === BigInt(message.nonce)) {
          this.indexes.set(key, parsed.args.messageNonce);
          return parsed.args.messageNonce;
        }
      }
      throw new Error(`no burn report of ${message.nonce} in ${message.l2TxHash}`);
    }
    const receipt = await this.p.provider.getTransactionReceipt(message.l2TxHash);
    if (!receipt) throw new Error(`L2 transaction ${message.l2TxHash} not found`);
    const l2Address = (await this.p.l2Messenger.getAddress()).toLowerCase();
    const want = message.kind === "status" ? "receiveStatus" : "receiveRecord";
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== l2Address) continue;
      const parsed = this.p.l2Messenger.interface.parseLog({ topics: [...log.topics], data: log.data });
      if (!parsed || parsed.name !== "SentMessage") continue;
      const call = this.p.mirror.interface.parseTransaction({ data: parsed.args.message });
      if (!call || call.name !== want) continue;
      const recordId = (want === "receiveStatus" ? call.args[0] : call.args[0].recordId).toLowerCase();
      const nonce = want === "receiveStatus" ? call.args[2] : call.args[3];
      if (recordId === message.recordId && nonce === BigInt(message.nonce)) {
        this.indexes.set(key, parsed.args.messageNonce);
        return parsed.args.messageNonce;
      }
    }
    throw new Error(`no ${want} message for ${message.recordId} nonce ${message.nonce} in ${message.l2TxHash}`);
  }

  /// The L1 messenger of a message and the slot index of its proofs.
  async route(message) {
    const index = await this.index(message);
    const burn = message.kind === "burn-report";
    return { index, l1m: burn ? this.bl1m : this.l1m, slot: burn && this.separateBridge ? index + BURN_PROOF_OFFSET : index };
  }

  /// Where a bridge withdrawal stands on "L1" (the keeper's alerts).
  async messageState(w) {
    const receipt = await this.p.provider.getTransactionReceipt(w.l2TxHash);
    const l2Address = (await this.bl2m.getAddress()).toLowerCase();
    const bridge = this.p.l2Bridge ? (await this.p.l2Bridge.getAddress()).toLowerCase() : null;
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== l2Address) continue;
      const parsed = this.bl2m.interface.parseLog({ topics: [...log.topics], data: log.data });
      if (!parsed || parsed.name !== "SentMessage" || (bridge && parsed.args.sender.toLowerCase() !== bridge)) continue;
      const i = parsed.args.messageNonce;
      return { relayed: await this.bl1m.successfulMessages(i), failed: await this.bl1m.failedMessages(i), finalized: await this.bl1m.finalizedWithdrawals(i) };
    }
    throw new Error(`no bridge message in ${w.l2TxHash}`);
  }

  forget(message) {
    this.indexes.delete(`${message.recordId}:${message.nonce}`);
  }

  async provenAt(index) {
    let earliest = 0n;
    for (const prover of this.p.world.provers) {
      const at = await this.token.allowance(prover, proofSlot(index));
      if (at !== 0n && (earliest === 0n || at < earliest)) earliest = at;
    }
    return earliest;
  }

  async resolved() {
    if (!this.p.world.needsResolve) return true;
    for (const prover of this.p.world.provers) if ((await this.token.allowance(prover, RESOLVE_MARK)) !== 0n) return true;
    return false;
  }

  async plan(message) {
    const { index, l1m, slot } = await this.route(message);
    const detail = { index: index.toString() };
    if (await l1m.successfulMessages(index)) return { stage: "done", action: null, blocker: null, detail };
    if (await l1m.finalizedWithdrawals(index)) {
      if (await l1m.failedMessages(index)) return { stage: "finalized_failed", action: "replay", blocker: null, detail };
      return { stage: "lost", action: null, blocker: "finalized, neither successful nor failed", detail };
    }
    const provenAt = await this.provenAt(slot);
    if (provenAt === 0n) {
      if (this.p.world.proposalReady === false) return { stage: "sent", action: null, blocker: "no usable dispute game covers the L2 block yet (waiting for the proposer)", detail };
      return { stage: "sent", action: "prove", blocker: null, detail };
    }
    if (!(await this.resolved())) return { stage: "proven", action: "resolve", blocker: null, detail };
    const now = BigInt((await this.p.provider.getBlock("latest")).timestamp);
    const ready = provenAt + BigInt(this.p.proofDelay);
    if (now < ready) return { stage: "proven", action: null, blocker: `the proof matures in ${ready - now} s`, detail };
    return { stage: "proven", action: "finalize", blocker: null, detail };
  }

  async mine(action, populate) {
    const tx = await populate();
    const receipt = await tx.wait();
    this.sent.push({ action, hash: receipt.hash, gasUsed: receipt.gasUsed });
    return receipt;
  }

  outcome(receipt, index, l1m = this.l1m) {
    const at = l1m.target.toLowerCase();
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== at) continue;
      let parsed = null;
      try {
        parsed = l1m.interface.parseLog({ topics: [...log.topics], data: log.data });
      } catch (_) { /* another contract's log */ }
      if (!parsed || parsed.args.index !== index) continue;
      if (parsed.name === "RelayedMessage") return true;
      if (parsed.name === "FailedRelayedMessage") return false;
    }
    return null;
  }

  async execute(message, action, { attempt = 0 } = {}) {
    const { index, l1m, slot } = await this.route(message);
    if (action === "prove") {
      const now = (await this.p.provider.getBlock("latest")).timestamp + 1;
      const r = await this.mine(action, () => this.token.approve(proofSlot(slot), now));
      return { txs: [{ hash: r.hash, action }], outcome: "proven" };
    }
    if (action === "resolve") {
      const r = await this.mine(action, () => this.token.approve(RESOLVE_MARK, 1));
      return { txs: [{ hash: r.hash, action }], outcome: "resolved" };
    }
    if (action === "finalize") {
      if (await l1m.finalizedWithdrawals(index)) return { txs: [], outcome: "already finalized by somebody else" };
      await l1m.relayMessage.staticCall(index, { gasLimit: this.p.finalizeGas });
      const r = await this.mine(action, () => l1m.relayMessage(index, { gasLimit: this.p.finalizeGas }));
      const ok = this.outcome(r, index, l1m);
      return { txs: [{ hash: r.hash, action }], outcome: ok === true ? "relayed" : ok === false ? "failed on L1" : "no relay event" };
    }
    if (action === "replay") {
      const gasLimit = this.p.replayGas * 2 ** attempt;
      await l1m.relayMessage.staticCall(index, { gasLimit });
      const r = await this.mine(action, () => l1m.relayMessage(index, { gasLimit }));
      const txs = [{ hash: r.hash, action, gasLimit }];
      if (this.outcome(r, index, l1m) !== true) {
        const e = new Error(`replay did not succeed with a gas limit of ${gasLimit}: the message failed again`);
        e.txs = txs;
        throw e;
      }
      return { txs, outcome: "relayed" };
    }
    throw new Error(`unknown action ${action}`);
  }
}

module.exports = { MockMessengerTransport, proofSlot, RESOLVE_MARK };
