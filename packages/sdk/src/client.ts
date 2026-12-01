// ── EdmaClient ─────────────────────────────────────────────────────────────────
// Typed access to the trade stream: TradeSettlement, EDSD, the fee router and (through
// `client.pov`) the PoV gate.
//
// A client built on a Provider is read-only; built on a Signer it can also send transactions.
// Every write method waits until its transaction is mined. A revert, of a read or a write, is
// thrown as an `EdmaRevertError` that names the custom error (`EnforcedPause`, `GatePaused`,
// `MilestoneNotPending`, ...) and its arguments.

import { ethers } from "ethers";
import { EDSD_ABI, FEE_ROUTER_ABI, POV_GATE_ABI, TRADE_SETTLEMENT_ABI } from "./abis";
import { callView, canWrite, contractOf, latestBlockTimestamp, sendTx, type Runner } from "./base";
import { toFeeConfig, toLock, toMilestone, toOrder, toReceipt, toRecord, toRedemption } from "./convert";
import { describeOutcome, findEvent, type AddressBook } from "./decode";
import { subjectOf } from "./evidence";
import { GateClient } from "./gate";
import {
  Outcome,
  type Attestation,
  type Claim,
  type ContractAddresses,
  type DeploymentFile,
  type EdsdBalances,
  type FeeConfig,
  type FeeQuote,
  type Hex,
  type Lock,
  type Milestone,
  type MilestoneInput,
  type Order,
  type PauseState,
  type Receipt,
  type Record,
  type RecordAttestors,
  type Redemption,
  type SettleResult,
  type TxResult,
  type Verdict,
} from "./types";

export { TRADE_SETTLEMENT_ABI, POV_GATE_ABI, EDSD_ABI, FEE_ROUTER_ABI };

/** Supply-side counters of EDSD, in base units (6 decimals). */
export interface EdsdTotals {
  totalSupply: bigint;
  totalLocked: bigint;
  totalRedeemed: bigint;
  totalReclaimed: bigint;
  /** EDSD escrowed in redemptions that are still pending */
  pendingRedemptions: bigint;
  redemptionCount: bigint;
}

export class EdmaClient {
  readonly addresses: ContractAddresses;
  readonly runner: Runner;
  readonly settlement: ethers.Contract;
  readonly gate: ethers.Contract;
  readonly edsd: ethers.Contract;
  /** The PoV gate as a client: records, attestors, pause, revoke, record-hash checks. */
  readonly pov: GateClient;

  private cachedAppId?: Hex;
  private cachedFeeRouter?: ethers.Contract;
  private cachedFeeCode?: Hex;
  private readonly book: AddressBook = {};

  /**
   * @param addresses TradeSettlement, PoVGate and EDSD (and optionally the FeeRouter)
   * @param runner    a Provider (read-only client) or a Signer connected to a provider
   */
  constructor(addresses: ContractAddresses, runner: Runner) {
    this.addresses = {
      settlement: ethers.getAddress(addresses.settlement),
      gate: ethers.getAddress(addresses.gate),
      edsd: ethers.getAddress(addresses.edsd),
    };
    this.runner = runner;
    this.settlement = contractOf("TradeSettlement", this.addresses.settlement, runner);
    this.gate = contractOf("PoVGate", this.addresses.gate, runner);
    this.edsd = contractOf("EDSD", this.addresses.edsd, runner);
    this.pov = new GateClient(this.addresses.gate, runner);
    this.book[this.addresses.settlement] = "TradeSettlement";
    this.book[this.addresses.gate] = "PoVGate";
    this.book[this.addresses.edsd] = "EDSD";
    if (addresses.feeRouter) this.useFeeRouter(addresses.feeRouter);
  }

  /** Build a client from the TradeSettlement address alone; gate, EDSD and fee router are read from it. */
  static async connect(settlementAddress: Hex, runner: Runner): Promise<EdmaClient> {
    const settlement = contractOf("TradeSettlement", settlementAddress, runner);
    const [gate, edsd, feeRouter] = await Promise.all([settlement.gate(), settlement.edsd(), settlement.feeRouter()]);
    return new EdmaClient({ settlement: settlementAddress, gate, edsd, feeRouter }, runner);
  }

  /** Build a client from the address file written by the deploy script. */
  static fromDeployment(deployment: DeploymentFile, runner: Runner): EdmaClient {
    const c = deployment.contracts;
    for (const name of ["TradeSettlement", "PoVGate", "EDSD"]) {
      if (!c[name]) throw new Error(`deployment file has no address for ${name}`);
    }
    return new EdmaClient(
      { settlement: c.TradeSettlement, gate: c.PoVGate, edsd: c.EDSD, feeRouter: c.FeeRouter },
      runner
    );
  }

  /** True when this client can send transactions. */
  get canWrite(): boolean {
    return canWrite(this.runner);
  }

  // ─── Reads: orders ──────────────────────────────────────────────────────────

  /** The PoV application id TradeSettlement is a consumer of (cached). */
  async appId(): Promise<Hex> {
    if (this.cachedAppId === undefined) this.cachedAppId = (await this.read("appId")) as Hex;
    return this.cachedAppId;
  }

  async getOrder(orderId: Hex): Promise<Order> {
    return toOrder(await this.read("getOrder", orderId));
  }

  async getMilestone(orderId: Hex, milestoneId: Hex): Promise<Milestone> {
    return toMilestone(await this.read("getMilestone", orderId, milestoneId));
  }

  async getMilestoneIds(orderId: Hex): Promise<Hex[]> {
    return Array.from((await this.read("getMilestoneIds", orderId)) as Hex[]);
  }

  /** The receipt of a settled milestone; all zero for an unknown id. */
  async getReceipt(receiptId: Hex): Promise<Receipt> {
    return toReceipt(await this.read("getReceipt", receiptId));
  }

  async orderCount(): Promise<bigint> {
    return this.read("orderCount");
  }

  async receiptCount(): Promise<bigint> {
    return this.read("receiptCount");
  }

  /** Where the two halves of every fee go. */
  async feeRecipients(): Promise<{ treasury: Hex; burnReserve: Hex }> {
    const [treasury, burnReserve] = await Promise.all([this.read("treasury"), this.read("burnReserve")]);
    return { treasury, burnReserve };
  }

  // ─── Reads: PoV ─────────────────────────────────────────────────────────────

  async getRecord(recordId: Hex): Promise<Record> {
    return toRecord(await callView(this.gate, "PoVGate", "getRecord", [recordId]));
  }

  /** Who attested a record and in which role, in submission order. */
  async getRecordAttestors(recordId: Hex): Promise<RecordAttestors> {
    return this.pov.getRecordAttestors(recordId);
  }

  async isRecordValid(recordId: Hex): Promise<boolean> {
    return callView(this.gate, "PoVGate", "isValid", [recordId]);
  }

  /** On-chain uniqueness key of a fact under a schema of the trade application (or `appId`). */
  async uniquenessKeyFor(schemaId: Hex, factHash: Hex, appId?: Hex): Promise<Hex> {
    return callView(this.gate, "PoVGate", "uniquenessKeyFor", [appId ?? (await this.appId()), schemaId, factHash]);
  }

  /**
   * The claim TradeSettlement will build for a milestone: application and schema are read from
   * the chain, the subject is derived, the two hashes are the caller's. This is what attestors sign.
   */
  async claimFor(orderId: Hex, milestoneId: Hex, povHash: Hex, factHash: Hex): Promise<Claim> {
    const [appId, milestone] = await Promise.all([this.appId(), this.getMilestone(orderId, milestoneId)]);
    if (milestone.schemaId === ethers.ZeroHash) {
      throw new Error(`milestone ${milestoneId} of order ${orderId} does not exist`);
    }
    return { appId, subject: subjectOf(orderId, milestoneId), schemaId: milestone.schemaId, povHash, factHash };
  }

  /** Timestamp of the latest block: the right `issuedAt` for a fresh attestation. */
  async latestBlockTimestamp(): Promise<number> {
    return latestBlockTimestamp(this.runner);
  }

  // ─── Reads: EDSD ────────────────────────────────────────────────────────────

  /** EDSD balances of a holder: total, locked and free (`total = locked + free`). */
  async balancesOf(holder: Hex): Promise<EdsdBalances> {
    const [total, locked] = (await Promise.all([
      this.readEdsd("balanceOf", holder),
      this.readEdsd("lockedOf", holder),
    ])) as [bigint, bigint];
    return { total, locked, free: total - locked };
  }

  async freeBalanceOf(holder: Hex): Promise<bigint> {
    return this.readEdsd("freeBalanceOf", holder);
  }

  async lockedBalanceOf(holder: Hex): Promise<bigint> {
    return this.readEdsd("lockedOf", holder);
  }

  /** A lock by its id; state NONE for an unknown id. */
  async getLock(lockId: Hex): Promise<Lock> {
    return toLock(await this.readEdsd("getLock", lockId));
  }

  /** The lock of a milestone (lock id = `subjectOf(orderId, milestoneId)`). */
  async lockOf(orderId: Hex, milestoneId: Hex): Promise<Lock> {
    return this.getLock(subjectOf(orderId, milestoneId));
  }

  /** A redemption by its id; state NONE for an unknown id. */
  async getRedemption(redemptionId: bigint): Promise<Redemption> {
    return toRedemption(await this.readEdsd("getRedemption", redemptionId));
  }

  async edsdTotals(): Promise<EdsdTotals> {
    const [totalSupply, totalLocked, totalRedeemed, totalReclaimed, pendingRedemptions, redemptionCount] =
      await Promise.all(
        ["totalSupply", "totalLocked", "totalRedeemed", "totalReclaimed", "pendingRedemptions", "redemptionCount"].map(
          (m) => this.readEdsd(m)
        )
      );
    return { totalSupply, totalLocked, totalRedeemed, totalReclaimed, pendingRedemptions, redemptionCount };
  }

  // ─── Reads: pause state ─────────────────────────────────────────────────────

  /**
   * Which of the three contracts a settlement goes through are paused. `settle` reverts while
   * any of them is: `EnforcedPause` (TradeSettlement or EDSD) or `GatePaused` (the gate).
   */
  async pauseState(): Promise<PauseState> {
    const [settlement, edsd, gate] = await Promise.all([
      this.read("paused"),
      this.readEdsd("paused"),
      callView(this.gate, "PoVGate", "paused", []),
    ]);
    return { settlement, edsd, gate };
  }

  // ─── Reads: fees ────────────────────────────────────────────────────────────

  /** The FeeRouter contract TradeSettlement quotes from (read from the chain once). */
  async feeRouter(): Promise<ethers.Contract> {
    if (!this.cachedFeeRouter) this.useFeeRouter(await this.read("feeRouter"));
    return this.cachedFeeRouter!;
  }

  /** The fee code of a milestone release (`FeeRouter.FEE_MILESTONE`, cached). */
  async milestoneFeeCode(): Promise<Hex> {
    if (this.cachedFeeCode === undefined) {
      this.cachedFeeCode = (await callView(await this.feeRouter(), "FeeRouter", "FEE_MILESTONE", [])) as Hex;
    }
    return this.cachedFeeCode;
  }

  /**
   * `FeeRouter.quote`: the fee on `baseAmount` for an order of `orderTotal` that has already paid
   * `feesChargedSoFar`, with the corridor's rate and caps. `feeCode` defaults to the milestone fee.
   */
  async quoteFee(
    corridorId: Hex,
    baseAmount: bigint,
    orderTotal: bigint,
    feesChargedSoFar: bigint = 0n,
    feeCode?: Hex
  ): Promise<FeeQuote> {
    const router = await this.feeRouter();
    const code = feeCode ?? (await this.milestoneFeeCode());
    const r = await callView(router, "FeeRouter", "quote", [corridorId, code, baseAmount, orderTotal, feesChargedSoFar]);
    return { fee: r.fee, treasuryShare: r.treasuryShare, burnShare: r.burnShare };
  }

  /**
   * The fee `settle` would charge on a milestone right now (the order's corridor, total and fees
   * already charged are read from the chain), and what the supplier would receive.
   */
  async quoteMilestoneFee(orderId: Hex, milestoneId: Hex): Promise<FeeQuote & { trancheGross: bigint; netToSupplier: bigint }> {
    const [order, milestone] = await Promise.all([this.getOrder(orderId), this.getMilestone(orderId, milestoneId)]);
    if (milestone.schemaId === ethers.ZeroHash) {
      throw new Error(`milestone ${milestoneId} of order ${orderId} does not exist`);
    }
    const quote = await this.quoteFee(order.corridorId, milestone.amount, order.totalValue, order.feesCharged);
    return { ...quote, trancheGross: milestone.amount, netToSupplier: milestone.amount - quote.fee };
  }

  /** The rate and cumulative cap in force for a corridor (the override if one is set, else the global fee). */
  async effectiveFee(corridorId: Hex, feeCode?: Hex): Promise<FeeConfig> {
    const router = await this.feeRouter();
    const code = feeCode ?? (await this.milestoneFeeCode());
    return toFeeConfig(await callView(router, "FeeRouter", "effectiveFee", [corridorId, code]));
  }

  // ─── Writes: orders ─────────────────────────────────────────────────────────

  /** Operator: create an order with its full milestone schedule. */
  async createOrder(
    orderId: Hex,
    supplier: Hex,
    corridorId: Hex,
    totalValue: bigint,
    milestones: MilestoneInput[]
  ): Promise<TxResult> {
    return this.write("createOrder", orderId, supplier, corridorId, totalValue, milestones);
  }

  /** Operator: record that the buyer's funds arrived; mints the order as locked EDSD. */
  async fundOrder(orderId: Hex, paymentRef: Hex): Promise<TxResult> {
    return this.write("fundOrder", orderId, paymentRef);
  }

  /**
   * Verify the evidence of a milestone and, on PASS, release its EDSD — ONE transaction.
   * A rejected claim does not revert: the transaction is mined, the rejection is recorded
   * on-chain, and this returns `settled: false` with the outcome, its E_* reason and a sentence
   * explaining it. It does revert (an `EdmaRevertError`) for caller errors — unknown order or
   * milestone, milestone already settled or cancelled, order cancelled — and while
   * TradeSettlement, EDSD or the gate is paused.
   */
  async settle(
    orderId: Hex,
    milestoneId: Hex,
    povHash: Hex,
    factHash: Hex,
    attestations: Attestation[]
  ): Promise<SettleResult> {
    const tx = await this.write("settle", orderId, milestoneId, povHash, factHash, attestations);
    const settled = findEvent(tx.events, "MilestoneSettled", "TradeSettlement");
    if (settled) {
      const receiptId = settled.args.receiptId as Hex;
      return {
        settled: true,
        ...describeOutcome(Outcome.PASS, "PASS"),
        receiptId,
        recordId: settled.args.recordId as Hex,
        receipt: await this.getReceipt(receiptId),
        ...tx,
      };
    }
    const rejected = findEvent(tx.events, "SettlementRejected", "TradeSettlement");
    if (!rejected) {
      throw new Error(`settle: transaction ${tx.txHash} has neither MilestoneSettled nor SettlementRejected`);
    }
    return {
      settled: false,
      ...describeOutcome(rejected.args.outcome as bigint, rejected.args.reason as string),
      receiptId: ethers.ZeroHash,
      recordId: ethers.ZeroHash,
      ...tx,
    };
  }

  /**
   * What `settle` would return right now, without sending a transaction. The E_* reason of a
   * rejection exists only in the events of a mined transaction, so a simulation gives the
   * outcome but not the reason.
   */
  async simulateSettle(
    orderId: Hex,
    milestoneId: Hex,
    povHash: Hex,
    factHash: Hex,
    attestations: Attestation[]
  ): Promise<{ settled: boolean; outcome: Outcome; outcomeName: string; receiptId: Hex }> {
    const r = await this.read("settle", orderId, milestoneId, povHash, factHash, attestations);
    const outcome = Number(r.outcome) as Outcome;
    return { settled: r.settled, outcome, outcomeName: Outcome[outcome], receiptId: r.receiptId };
  }

  /** Operator: cancel one PENDING milestone of a FUNDED order (its locked EDSD is burned). Works while paused. */
  async cancelMilestone(orderId: Hex, milestoneId: Hex, refundRef: Hex): Promise<TxResult> {
    return this.write("cancelMilestone", orderId, milestoneId, refundRef);
  }

  /** Operator: cancel an order (every PENDING milestone of a FUNDED order is reclaimed). Works while paused. */
  async cancelOrder(orderId: Hex, refundRef: Hex): Promise<TxResult> {
    return this.write("cancelOrder", orderId, refundRef);
  }

  /** Operator: freeze or unfreeze a PENDING milestone. Works while paused. */
  async setFrozen(orderId: Hex, milestoneId: Hex, frozen: boolean, reason: string): Promise<TxResult> {
    return this.write("setFrozen", orderId, milestoneId, frozen, reason);
  }

  /** PAUSER_ROLE: stop createOrder, fundOrder and settle. */
  async pauseSettlement(): Promise<TxResult> {
    return this.write("pause");
  }

  /** Default admin only: resume TradeSettlement. */
  async unpauseSettlement(): Promise<TxResult> {
    return this.write("unpause");
  }

  // ─── Writes: EDSD ───────────────────────────────────────────────────────────

  /** Holder: transfer free EDSD. */
  async transfer(to: Hex, amount: bigint): Promise<TxResult> {
    return this.writeEdsd("transfer", to, amount);
  }

  /** Holder: ask to redeem free EDSD. The amount is escrowed until the redemption is settled or rejected. */
  async requestRedemption(amount: bigint, payoutRef: Hex): Promise<TxResult & { redemptionId: bigint }> {
    const tx = await this.writeEdsd("requestRedemption", amount, payoutRef);
    const event = findEvent(tx.events, "RedemptionRequested", "EDSD");
    if (!event) throw new Error(`requestRedemption: transaction ${tx.txHash} has no RedemptionRequested event`);
    return { ...tx, redemptionId: event.args.redemptionId as bigint };
  }

  /** REDEEMER_ROLE: the payout was made; burn the escrowed EDSD. */
  async settleRedemption(redemptionId: bigint): Promise<TxResult> {
    return this.writeEdsd("settleRedemption", redemptionId);
  }

  /** REDEEMER_ROLE: the payout cannot be made; return the escrowed EDSD. Works while EDSD is paused. */
  async rejectRedemption(redemptionId: bigint, reason: string): Promise<TxResult> {
    return this.writeEdsd("rejectRedemption", redemptionId, reason);
  }

  /** PAUSER_ROLE: stop every EDSD movement except reclaim and rejectRedemption. */
  async pauseEdsd(): Promise<TxResult> {
    return this.writeEdsd("pause");
  }

  /** Default admin only: resume EDSD. */
  async unpauseEdsd(): Promise<TxResult> {
    return this.writeEdsd("unpause");
  }

  // ─── Verdicts ───────────────────────────────────────────────────────────────

  /** Names and a one-sentence explanation for an outcome and its reason code. */
  describe(outcome: Outcome | number | bigint, reason: string): Verdict {
    return describeOutcome(outcome, reason);
  }

  // ─── Internal ───────────────────────────────────────────────────────────────

  private useFeeRouter(address: Hex): void {
    const feeRouter = ethers.getAddress(address);
    this.addresses.feeRouter = feeRouter;
    this.cachedFeeRouter = contractOf("FeeRouter", feeRouter, this.runner);
    this.book[feeRouter] = "FeeRouter";
  }

  private read(method: string, ...args: unknown[]): Promise<any> {
    return callView(this.settlement, "TradeSettlement", method, args);
  }

  private readEdsd(method: string, ...args: unknown[]): Promise<any> {
    return callView(this.edsd, "EDSD", method, args);
  }

  private write(method: string, ...args: unknown[]): Promise<TxResult> {
    return sendTx(this.settlement, "TradeSettlement", method, args, this.book);
  }

  private writeEdsd(method: string, ...args: unknown[]): Promise<TxResult> {
    return sendTx(this.edsd, "EDSD", method, args, this.book);
  }
}
