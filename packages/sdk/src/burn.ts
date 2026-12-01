// ── BurnReserveClient ──────────────────────────────────────────────────────────
// The EDM buyback-and-burn reserve: an operator takes EDSD out (openBuyback), buys EDM
// off-chain, and comes back to burn it (closeBuyback) or to return the EDSD (cancelBuyback).

import { ethers } from "ethers";
import { ContractClient, callView, contractOf, sendTx, type Runner } from "./base";
import { toBuyback } from "./convert";
import { findEvent } from "./decode";
import type { BurnTotals, Buyback, Hex, TxResult } from "./types";

const ERC20_ABI = [
  "function balanceOf(address account) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 value) returns (bool)",
  "function decimals() view returns (uint8)",
];

/** Constants of the reserve. */
export interface BurnLimits {
  /** most EDM that will ever be burned (18 decimals) */
  burnCap: bigint;
  maxOpenBuybacks: bigint;
  /** scale of `priceE18` */
  priceScale: bigint;
  minBuybackWindow: number;
  maxBuybackWindow: number;
}

export interface OpenBuybackResult extends TxResult {
  id: bigint;
  edsdAmount: bigint;
  to: Hex;
  /** unix seconds: the buyback must be closed or cancelled by then */
  dueAt: number;
}

export interface CloseBuybackResult extends TxResult {
  id: bigint;
  edsdAmount: bigint;
  edmBought: bigint;
  /** EDM destroyed by this call (< edmBought only when the cap was reached) */
  edmBurned: bigint;
  /** EDSD per 1 EDM, scaled by 1e18 */
  priceE18: bigint;
  /** true: the token's own burn reduced its supply; false: the EDM went to the sink */
  destroyedInSupply: boolean;
  /** true: the buyback was overdue when it was closed */
  late: boolean;
  /** true: this close reached the burn cap */
  capReached: boolean;
}

export interface CancelBuybackResult extends TxResult {
  id: bigint;
  edsdAmount: bigint;
  late: boolean;
}

export interface BurnStrayResult extends TxResult {
  edmBurned: bigint;
  destroyedInSupply: boolean;
  capReached: boolean;
}

export class BurnReserveClient extends ContractClient {
  private tokens?: { edsd: ethers.Contract; edm: ethers.Contract };

  constructor(address: Hex, runner: Runner) {
    super("BurnReserve", address, runner);
  }

  // ─── Reads ──────────────────────────────────────────────────────────────────

  /** The EDSD and EDM token contracts of the reserve (addresses read from the chain once). */
  async tokenContracts(): Promise<{ edsd: ethers.Contract; edm: ethers.Contract }> {
    if (!this.tokens) {
      const [edsd, edm] = await Promise.all([this.view("edsd"), this.view("edm")]);
      this.tokens = {
        edsd: contractOf("EDSD", edsd, this.runner),
        edm: new ethers.Contract(edm, ERC20_ABI, this.runner),
      };
      this.book[ethers.getAddress(edsd)] = "EDSD";
    }
    return this.tokens;
  }

  /** The address EDM is moved to when the token cannot reduce its own supply. */
  async sink(): Promise<Hex> {
    return this.view("sink");
  }

  async paused(): Promise<boolean> {
    return this.view("paused");
  }

  async limits(): Promise<BurnLimits> {
    const [burnCap, maxOpenBuybacks, priceScale, minWindow, maxWindow] = await Promise.all(
      ["BURN_CAP", "MAX_OPEN_BUYBACKS", "PRICE_SCALE", "MIN_BUYBACK_WINDOW", "MAX_BUYBACK_WINDOW"].map((m) =>
        this.view(m)
      )
    );
    return {
      burnCap,
      maxOpenBuybacks,
      priceScale,
      minBuybackWindow: Number(minWindow),
      maxBuybackWindow: Number(maxWindow),
    };
  }

  /** Every counter of the reserve and its EDSD balance. */
  async totals(): Promise<BurnTotals> {
    const names = [
      "totalEdsdReceived",
      "totalEdsdWithdrawn",
      "totalEdsdCovered",
      "totalEdsdReturned",
      "totalEdsdSwept",
      "edsdOutstanding",
      "edsdOverdue",
      "totalEdmBurned",
      "totalEdmBurnedStray",
      "totalEdmSunk",
      "totalEdmDestroyedInSupply",
      "remainingBurnCapacity",
      "burnCapReached",
      "burnedBalance",
      "buybackCount",
      "maxBuybackAmount",
      "buybackWindow",
      "paused",
    ];
    const { edsd } = await this.tokenContracts();
    const [values, edsdBalance] = await Promise.all([
      Promise.all(names.map((m) => this.view(m))),
      callView(edsd, "EDSD", "balanceOf", [this.address]),
    ]);
    const t: { [name: string]: any } = { edsdBalance };
    names.forEach((name, i) => (t[name] = values[i]));
    t.buybackWindow = Number(t.buybackWindow);
    return t as BurnTotals;
  }

  /** EDSD the reserve holds and could hand to a buyback right now. */
  async edsdAvailable(): Promise<bigint> {
    const { edsd } = await this.tokenContracts();
    return callView(edsd, "EDSD", "balanceOf", [this.address]);
  }

  /** The record of a buyback (reverts UnknownBuyback for an id that was never issued). */
  async getBuyback(id: bigint): Promise<Buyback> {
    return toBuyback(await this.view("getBuyback", id));
  }

  async buybackCount(): Promise<bigint> {
    return this.view("buybackCount");
  }

  /** Ids of the buybacks that are OPEN now. */
  async openBuybacks(): Promise<bigint[]> {
    return Array.from((await this.view("openBuybacks")) as bigint[]);
  }

  /** Ids of the OVERDUE buybacks; while this is not empty `openBuyback` reverts. */
  async overdueBuybacks(): Promise<bigint[]> {
    return Array.from((await this.view("overdueBuybacks")) as bigint[]);
  }

  async isOverdue(id: bigint): Promise<boolean> {
    return this.view("isOverdue", id);
  }

  /** `BurnReserve.impliedPrice` as the chain computes it (see `impliedPrice` of evidence.ts for the local one). */
  async impliedPriceOnChain(edsdAmount: bigint, edmAmount: bigint): Promise<bigint> {
    return this.view("impliedPrice", edsdAmount, edmAmount);
  }

  // ─── Operator ───────────────────────────────────────────────────────────────

  /** OPERATOR_ROLE: take `edsdAmount` EDSD out of the reserve to `to` (the off-ramp wallet). */
  async openBuyback(edsdAmount: bigint, to: Hex, ref: Hex): Promise<OpenBuybackResult> {
    const tx = await this.send("openBuyback", edsdAmount, to, ref);
    const e = findEvent(tx.events, "BuybackOpened", "BurnReserve");
    if (!e) throw new Error(`openBuyback: transaction ${tx.txHash} has no BuybackOpened event`);
    return {
      ...tx,
      id: e.args.id as bigint,
      edsdAmount: e.args.edsdAmount as bigint,
      to: e.args.to as Hex,
      dueAt: Number(e.args.dueAt),
    };
  }

  /** The caller approves the reserve to pull `amount` EDM (needed before `closeBuyback`). */
  async approveEdm(amount: bigint): Promise<TxResult> {
    const { edm } = await this.tokenContracts();
    return sendTx(edm, "EDM", "approve", [this.address, amount], this.book);
  }

  /** The caller approves the reserve to pull `amount` EDSD (needed before `cancelBuyback`). */
  async approveEdsd(amount: bigint): Promise<TxResult> {
    const { edsd } = await this.tokenContracts();
    return sendTx(edsd, "EDSD", "approve", [this.address, amount], this.book);
  }

  /**
   * OPERATOR_ROLE: burn the EDM bought with an OPEN buyback's EDSD and mark it CLOSED. The
   * caller must hold `edmAmount` EDM and have approved the reserve for it (`approveEdm`).
   */
  async closeBuyback(id: bigint, edmAmount: bigint, purchaseRef: Hex): Promise<CloseBuybackResult> {
    const tx = await this.send("closeBuyback", id, edmAmount, purchaseRef);
    const e = findEvent(tx.events, "BuybackClosed", "BurnReserve");
    if (!e) throw new Error(`closeBuyback: transaction ${tx.txHash} has no BuybackClosed event`);
    return {
      ...tx,
      id: e.args.id as bigint,
      edsdAmount: e.args.edsdAmount as bigint,
      edmBought: e.args.edmBought as bigint,
      edmBurned: e.args.edmBurned as bigint,
      priceE18: e.args.priceE18 as bigint,
      destroyedInSupply: e.args.destroyedInSupply as boolean,
      late: e.args.late as boolean,
      capReached: findEvent(tx.events, "SupplyFloorReached", "BurnReserve") !== undefined,
    };
  }

  /**
   * OPERATOR_ROLE: return an OPEN buyback's whole EDSD to the reserve and mark it CANCELLED.
   * The caller must hold that EDSD and have approved the reserve for it (`approveEdsd`).
   */
  async cancelBuyback(id: bigint, reason: Hex): Promise<CancelBuybackResult> {
    const tx = await this.send("cancelBuyback", id, reason);
    const e = findEvent(tx.events, "BuybackCancelled", "BurnReserve");
    if (!e) throw new Error(`cancelBuyback: transaction ${tx.txHash} has no BuybackCancelled event`);
    return { ...tx, id: e.args.id as bigint, edsdAmount: e.args.edsdAmount as bigint, late: e.args.late as boolean };
  }

  /** Anyone: destroy the EDM that sits in the reserve outside a close. */
  async burnStray(): Promise<BurnStrayResult> {
    const tx = await this.send("burnStray");
    const e = findEvent(tx.events, "StrayBurned", "BurnReserve");
    if (!e) throw new Error(`burnStray: transaction ${tx.txHash} has no StrayBurned event`);
    return {
      ...tx,
      edmBurned: e.args.edmBurned as bigint,
      destroyedInSupply: e.args.destroyedInSupply as boolean,
      capReached: findEvent(tx.events, "SupplyFloorReached", "BurnReserve") !== undefined,
    };
  }

  // ─── Pauser and admin ───────────────────────────────────────────────────────

  /** PAUSER_ROLE: stop `openBuyback` (nothing else is affected). */
  async pause(): Promise<TxResult> {
    return this.send("pause");
  }

  /** Default admin: let `openBuyback` work again. */
  async unpause(): Promise<TxResult> {
    return this.send("unpause");
  }

  /** Default admin: set the most EDSD one buyback may take out (never zero). */
  async setMaxBuybackAmount(newMax: bigint): Promise<TxResult> {
    return this.send("setMaxBuybackAmount", newMax);
  }

  /** Default admin: set the seconds a buyback has to be closed or cancelled (1 hour to 90 days). */
  async setBuybackWindow(seconds: number): Promise<TxResult> {
    return this.send("setBuybackWindow", seconds);
  }

  /** Default admin, once the cap is reached: move all EDSD held by the reserve to `treasury`. */
  async sweepAfterCap(treasury: Hex): Promise<TxResult & { amount: bigint }> {
    const tx = await this.send("sweepAfterCap", treasury);
    const e = findEvent(tx.events, "SweptAfterCap", "BurnReserve");
    if (!e) throw new Error(`sweepAfterCap: transaction ${tx.txHash} has no SweptAfterCap event`);
    return { ...tx, amount: e.args.edsdAmount as bigint };
  }
}
