"use strict";
// ── BurnReserveClient ──────────────────────────────────────────────────────────
// The EDM buyback-and-burn reserve: an operator takes EDSD out (openBuyback), buys EDM
// off-chain, and comes back to burn it (closeBuyback) or to return the EDSD (cancelBuyback).
Object.defineProperty(exports, "__esModule", { value: true });
exports.BurnReserveClient = void 0;
const ethers_1 = require("ethers");
const base_1 = require("./base");
const convert_1 = require("./convert");
const decode_1 = require("./decode");
const ERC20_ABI = [
    "function balanceOf(address account) view returns (uint256)",
    "function allowance(address owner, address spender) view returns (uint256)",
    "function approve(address spender, uint256 value) returns (bool)",
    "function decimals() view returns (uint8)",
];
class BurnReserveClient extends base_1.ContractClient {
    constructor(address, runner) {
        super("BurnReserve", address, runner);
    }
    // ─── Reads ──────────────────────────────────────────────────────────────────
    /** The EDSD and EDM token contracts of the reserve (addresses read from the chain once). */
    async tokenContracts() {
        if (!this.tokens) {
            const [edsd, edm] = await Promise.all([this.view("edsd"), this.view("edm")]);
            this.tokens = {
                edsd: (0, base_1.contractOf)("EDSD", edsd, this.runner),
                edm: new ethers_1.ethers.Contract(edm, ERC20_ABI, this.runner),
            };
            this.book[ethers_1.ethers.getAddress(edsd)] = "EDSD";
        }
        return this.tokens;
    }
    /** The address EDM is moved to when the token cannot reduce its own supply. */
    async sink() {
        return this.view("sink");
    }
    async paused() {
        return this.view("paused");
    }
    async limits() {
        const [burnCap, maxOpenBuybacks, priceScale, minWindow, maxWindow] = await Promise.all(["BURN_CAP", "MAX_OPEN_BUYBACKS", "PRICE_SCALE", "MIN_BUYBACK_WINDOW", "MAX_BUYBACK_WINDOW"].map((m) => this.view(m)));
        return {
            burnCap,
            maxOpenBuybacks,
            priceScale,
            minBuybackWindow: Number(minWindow),
            maxBuybackWindow: Number(maxWindow),
        };
    }
    /** Every counter of the reserve and its EDSD balance. */
    async totals() {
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
            (0, base_1.callView)(edsd, "EDSD", "balanceOf", [this.address]),
        ]);
        const t = { edsdBalance };
        names.forEach((name, i) => (t[name] = values[i]));
        t.buybackWindow = Number(t.buybackWindow);
        return t;
    }
    /** EDSD the reserve holds and could hand to a buyback right now. */
    async edsdAvailable() {
        const { edsd } = await this.tokenContracts();
        return (0, base_1.callView)(edsd, "EDSD", "balanceOf", [this.address]);
    }
    /** The record of a buyback (reverts UnknownBuyback for an id that was never issued). */
    async getBuyback(id) {
        return (0, convert_1.toBuyback)(await this.view("getBuyback", id));
    }
    async buybackCount() {
        return this.view("buybackCount");
    }
    /** Ids of the buybacks that are OPEN now. */
    async openBuybacks() {
        return Array.from((await this.view("openBuybacks")));
    }
    /** Ids of the OVERDUE buybacks; while this is not empty `openBuyback` reverts. */
    async overdueBuybacks() {
        return Array.from((await this.view("overdueBuybacks")));
    }
    async isOverdue(id) {
        return this.view("isOverdue", id);
    }
    /** `BurnReserve.impliedPrice` as the chain computes it (see `impliedPrice` of evidence.ts for the local one). */
    async impliedPriceOnChain(edsdAmount, edmAmount) {
        return this.view("impliedPrice", edsdAmount, edmAmount);
    }
    // ─── Operator ───────────────────────────────────────────────────────────────
    /** OPERATOR_ROLE: take `edsdAmount` EDSD out of the reserve to `to` (the off-ramp wallet). */
    async openBuyback(edsdAmount, to, ref) {
        const tx = await this.send("openBuyback", edsdAmount, to, ref);
        const e = (0, decode_1.findEvent)(tx.events, "BuybackOpened", "BurnReserve");
        if (!e)
            throw new Error(`openBuyback: transaction ${tx.txHash} has no BuybackOpened event`);
        return {
            ...tx,
            id: e.args.id,
            edsdAmount: e.args.edsdAmount,
            to: e.args.to,
            dueAt: Number(e.args.dueAt),
        };
    }
    /** The caller approves the reserve to pull `amount` EDM (needed before `closeBuyback`). */
    async approveEdm(amount) {
        const { edm } = await this.tokenContracts();
        return (0, base_1.sendTx)(edm, "EDM", "approve", [this.address, amount], this.book);
    }
    /** The caller approves the reserve to pull `amount` EDSD (needed before `cancelBuyback`). */
    async approveEdsd(amount) {
        const { edsd } = await this.tokenContracts();
        return (0, base_1.sendTx)(edsd, "EDSD", "approve", [this.address, amount], this.book);
    }
    /**
     * OPERATOR_ROLE: burn the EDM bought with an OPEN buyback's EDSD and mark it CLOSED. The
     * caller must hold `edmAmount` EDM and have approved the reserve for it (`approveEdm`).
     */
    async closeBuyback(id, edmAmount, purchaseRef) {
        const tx = await this.send("closeBuyback", id, edmAmount, purchaseRef);
        const e = (0, decode_1.findEvent)(tx.events, "BuybackClosed", "BurnReserve");
        if (!e)
            throw new Error(`closeBuyback: transaction ${tx.txHash} has no BuybackClosed event`);
        return {
            ...tx,
            id: e.args.id,
            edsdAmount: e.args.edsdAmount,
            edmBought: e.args.edmBought,
            edmBurned: e.args.edmBurned,
            priceE18: e.args.priceE18,
            destroyedInSupply: e.args.destroyedInSupply,
            late: e.args.late,
            capReached: (0, decode_1.findEvent)(tx.events, "SupplyFloorReached", "BurnReserve") !== undefined,
        };
    }
    /**
     * OPERATOR_ROLE: return an OPEN buyback's whole EDSD to the reserve and mark it CANCELLED.
     * The caller must hold that EDSD and have approved the reserve for it (`approveEdsd`).
     */
    async cancelBuyback(id, reason) {
        const tx = await this.send("cancelBuyback", id, reason);
        const e = (0, decode_1.findEvent)(tx.events, "BuybackCancelled", "BurnReserve");
        if (!e)
            throw new Error(`cancelBuyback: transaction ${tx.txHash} has no BuybackCancelled event`);
        return { ...tx, id: e.args.id, edsdAmount: e.args.edsdAmount, late: e.args.late };
    }
    /** Anyone: destroy the EDM that sits in the reserve outside a close. */
    async burnStray() {
        const tx = await this.send("burnStray");
        const e = (0, decode_1.findEvent)(tx.events, "StrayBurned", "BurnReserve");
        if (!e)
            throw new Error(`burnStray: transaction ${tx.txHash} has no StrayBurned event`);
        return {
            ...tx,
            edmBurned: e.args.edmBurned,
            destroyedInSupply: e.args.destroyedInSupply,
            capReached: (0, decode_1.findEvent)(tx.events, "SupplyFloorReached", "BurnReserve") !== undefined,
        };
    }
    // ─── Pauser and admin ───────────────────────────────────────────────────────
    /** PAUSER_ROLE: stop `openBuyback` (nothing else is affected). */
    async pause() {
        return this.send("pause");
    }
    /** Default admin: let `openBuyback` work again. */
    async unpause() {
        return this.send("unpause");
    }
    /** Default admin: set the most EDSD one buyback may take out (never zero). */
    async setMaxBuybackAmount(newMax) {
        return this.send("setMaxBuybackAmount", newMax);
    }
    /** Default admin: set the seconds a buyback has to be closed or cancelled (1 hour to 90 days). */
    async setBuybackWindow(seconds) {
        return this.send("setBuybackWindow", seconds);
    }
    /** Default admin, once the cap is reached: move all EDSD held by the reserve to `treasury`. */
    async sweepAfterCap(treasury) {
        const tx = await this.send("sweepAfterCap", treasury);
        const e = (0, decode_1.findEvent)(tx.events, "SweptAfterCap", "BurnReserve");
        if (!e)
            throw new Error(`sweepAfterCap: transaction ${tx.txHash} has no SweptAfterCap event`);
        return { ...tx, amount: e.args.edsdAmount };
    }
}
exports.BurnReserveClient = BurnReserveClient;
//# sourceMappingURL=burn.js.map