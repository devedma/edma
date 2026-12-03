"use strict";
// ── BurnReserveClient ──────────────────────────────────────────────────────────
// The EDM buyback-and-burn reserve: an operator takes USDvf out (openBuyback), buys EDM
// off-chain, and comes back to burn it (closeBuyback) or to return the USDvf (cancelBuyback).
Object.defineProperty(exports, "__esModule", { value: true });
exports.BurnReserveClient = void 0;
const ethers_1 = require("ethers");
const base_1 = require("./base");
const deployment_1 = require("./deployment");
const convert_1 = require("./convert");
const decode_1 = require("./decode");
const roles_1 = require("./roles");
const types_1 = require("./types");
const ERC20_ABI = [
    "function balanceOf(address account) view returns (uint256)",
    "function allowance(address owner, address spender) view returns (uint256)",
    "function approve(address spender, uint256 value) returns (bool)",
    "function decimals() view returns (uint8)",
];
/** "12.5" for 12_500000 with 6 decimals: amounts in the sentences of a preflight. */
function units(amount, decimals) {
    return ethers_1.ethers.formatUnits(amount, decimals);
}
/**
 * The error the EDSD contract reverts with when a holder cannot cover a debit: its own
 * `InsufficientFreeBalance` when part of the holder's balance is locked, OpenZeppelin's
 * `ERC20InsufficientBalance` when nothing is.
 */
function edsdShortError(locked) {
    return locked !== 0n ? "InsufficientFreeBalance" : "ERC20InsufficientBalance";
}
class BurnReserveClient extends base_1.ContractClient {
    constructor(address, runner) {
        super("BurnReserve", address, runner);
        this.roles = new roles_1.RoleAdmin("BurnReserve", this.address, runner);
    }
    /** From the address file: `contracts.BurnReserve` (else `trade.burnReserve`). */
    static fromDeployment(deployment, runner) {
        return new BurnReserveClient((0, deployment_1.deploymentAddress)(deployment, ["contracts.BurnReserve", "trade.burnReserve"], "the burn reserve"), runner);
    }
    // ─── Reads ──────────────────────────────────────────────────────────────────
    /** The USDvf and EDM token contracts of the reserve (addresses read from the chain once). */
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
        const [burnCap, maxOpenBuybacks, maxPerPeriod, priceScale, edsdUnit, minWindow, maxWindow, minPeriod, maxPeriod] = await Promise.all([
            "BURN_CAP",
            "MAX_OPEN_BUYBACKS",
            "MAX_BUYBACKS_PER_PERIOD",
            "PRICE_SCALE",
            "EDSD_UNIT",
            "MIN_BUYBACK_WINDOW",
            "MAX_BUYBACK_WINDOW",
            "MIN_PERIOD",
            "MAX_PERIOD",
        ].map((m) => this.view(m)));
        return {
            burnCap,
            maxOpenBuybacks,
            maxBuybacksPerPeriod: maxPerPeriod,
            priceScale,
            edsdUnit,
            minBuybackWindow: Number(minWindow),
            maxBuybackWindow: Number(maxWindow),
            minPeriod: Number(minPeriod),
            maxPeriod: Number(maxPeriod),
        };
    }
    /** Every counter of the reserve and its USDvf balance. */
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
            "periodCap",
            "periodLength",
            "minEdmPerEdsd",
            "withdrawnInPeriod",
            "periodAllowance",
            "minBuybackAmount",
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
        t.periodLength = Number(t.periodLength);
        return t;
    }
    /** USDvf the reserve holds and could hand to a buyback right now. */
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
    /** Most USDvf that may be opened within any `periodLength()` seconds. */
    async periodCap() {
        return this.view("periodCap");
    }
    /** Length, in seconds, of the period `periodCap()` applies to. */
    async periodLength() {
        return Number(await this.view("periodLength"));
    }
    /**
     * The price bound: least EDM base units (18 decimals) a close must declare per one whole USDvf
     * (that is, a maximum price). 0 = not set yet: no buyback can be opened (`PriceBoundNotSet`).
     */
    async minEdmPerEdsd() {
        return this.view("minEdmPerEdsd");
    }
    /**
     * Least EDM a close must declare for `edsdAmount` USDvf under the CURRENT bound:
     * `ceil(edsdAmount × minEdmPerEdsd / 1e6)`. Below it `closeBuyback` reverts `PriceAboveBound`.
     */
    async minEdmFor(edsdAmount) {
        return this.view("minEdmFor", edsdAmount);
    }
    /** USDvf of the buybacks opened in the last `periodLength()` seconds, whatever their state now. */
    async withdrawnInPeriod() {
        return this.view("withdrawnInPeriod");
    }
    /**
     * The most USDvf one `openBuyback` could take now as far as the period rules go:
     * `periodCap − max(withdrawnInPeriod, edsdOutstanding)`; 0 when that is not positive, when it
     * is below `minBuybackAmount` (nothing that small can be opened) and when
     * MAX_BUYBACKS_PER_PERIOD buybacks were already opened in the period.
     */
    async periodAllowance() {
        return this.view("periodAllowance");
    }
    /**
     * Number of buybacks opened in the last `periodLength` seconds, whatever their state now
     * (counting stops at MAX_BUYBACKS_PER_PERIOD, where `openBuyback` reverts).
     */
    async openedInPeriod() {
        return this.view("openedInPeriod");
    }
    /** Least USDvf one buyback may take out: ceil(periodCap / MAX_BUYBACKS_PER_PERIOD). */
    async minBuybackAmount() {
        return this.view("minBuybackAmount");
    }
    /** `BurnReserve.impliedPrice` as the chain computes it (see `impliedPrice` of evidence.ts for the local one). */
    async impliedPriceOnChain(edsdAmount, edmAmount) {
        return this.view("impliedPrice", edsdAmount, edmAmount);
    }
    // ─── Operator ───────────────────────────────────────────────────────────────
    /**
     * OPERATOR_ROLE: take `edsdAmount` USDvf out of the reserve to `to` (the off-ramp wallet).
     * `checkOpenBuyback` tells beforehand whether the call would pass, and why not.
     */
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
        return (0, base_1.sendTx)(edm, "EDM", "approve", [this.address, amount], this.book, this.writeState);
    }
    /** The caller approves the reserve to pull `amount` USDvf (needed before `cancelBuyback`). */
    async approveEdsd(amount) {
        const { edsd } = await this.tokenContracts();
        return (0, base_1.sendTx)(edsd, "EDSD", "approve", [this.address, amount], this.book, this.writeState);
    }
    /**
     * OPERATOR_ROLE: burn the EDM bought with an OPEN buyback's USDvf and mark it CLOSED. The
     * caller must hold `edmAmount` EDM and have approved the reserve for it (`approveEdm`).
     * Reverts `PriceAboveBound` when `edmAmount` is below `minEdmFor(buyback.edsdAmount)`. On the
     * one close that reaches the burn cap only the EDM that still fits is burned, the USDvf is
     * covered pro rata and the rest is pulled back from the caller (approve it with `approveEdsd`).
     * `checkCloseBuyback` tells beforehand whether the call would pass.
     */
    async closeBuyback(id, edmAmount, purchaseRef) {
        const tx = await this.send("closeBuyback", id, edmAmount, purchaseRef);
        const e = (0, decode_1.findEvent)(tx.events, "BuybackClosed", "BurnReserve");
        if (!e)
            throw new Error(`closeBuyback: transaction ${tx.txHash} has no BuybackClosed event`);
        return {
            ...tx,
            id: e.args.id,
            edsdCovered: e.args.edsdCovered,
            edsdReturned: (0, decode_1.findEvent)(tx.events, "BuybackRemainderReturned", "BurnReserve")?.args.edsdReturned ?? 0n,
            edmBought: e.args.edmBought,
            edmBurned: e.args.edmBurned,
            priceE18: e.args.priceE18,
            destroyedInSupply: e.args.destroyedInSupply,
            late: e.args.late,
            capReached: (0, decode_1.findEvent)(tx.events, "SupplyFloorReached", "BurnReserve") !== undefined,
        };
    }
    /**
     * OPERATOR_ROLE: return an OPEN buyback's whole USDvf to the reserve and mark it CANCELLED.
     * The caller must hold that USDvf and have approved the reserve for it (`approveEdsd`).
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
    // ─── Preflight: would the call pass, and why not ────────────────────────────
    /**
     * Would `openBuyback(edsdAmount, to, ref)` pass right now, and if not, why?
     *
     * Two things are done, at one block:
     *   1. the reserve's views are read and every limit is checked, in the contract's own order,
     *      so that ALL the problems are listed with their figures, not only the first;
     *   2. when an operator address is known (`operator`, else the client's signer), the call
     *      itself is simulated as that address (`eth_call`). The simulation is the authority for
     *      `ok` and `errorName`: it also sees what the views cannot (the USDvf token being paused,
     *      a concurrent change).
     * While USDvf is in its closed loop (D-30) the desk `to` must be a participant, else the
     * transfer out of the reserve reverts `RecipientNotParticipant` (listed with the other problems).
     * With no operator address only step 1 runs (`simulated: false`) and the role check is skipped.
     */
    async checkOpenBuyback(edsdAmount, to, ref, operator) {
        const from = await this.operatorAddress(operator);
        const blockNumber = await this.blockNumber();
        const at = { blockTag: blockNumber };
        const { edsd } = await this.tokenContracts();
        const read = (m, ...a) => this.view(m, ...a, at);
        const [paused, capReached, minEdmPerEdsd, maxBuybackAmount, overdue, open, maxOpen, maxPerPeriod, used, allowance, minBuyback, outstanding, openedCount, periodCap, periodLength, available, edsdPaused, isOperator,] = await Promise.all([
            read("paused"),
            read("burnCapReached"),
            read("minEdmPerEdsd"),
            read("maxBuybackAmount"),
            read("overdueBuybacks"),
            read("openBuybacks"),
            read("MAX_OPEN_BUYBACKS"),
            read("MAX_BUYBACKS_PER_PERIOD"),
            read("withdrawnInPeriod"),
            read("periodAllowance"),
            read("minBuybackAmount"),
            read("edsdOutstanding"),
            read("openedInPeriod"),
            read("periodCap"),
            read("periodLength"),
            (0, base_1.callView)(edsd, "EDSD", "balanceOf", [this.address, at]),
            (0, base_1.callView)(edsd, "EDSD", "paused", [at]),
            from ? read("hasRole", this.roles.roleId("OPERATOR_ROLE"), from) : Promise.resolve(true),
        ]);
        // The closed loop of USDvf (D-30): the desk must be able to receive the USDvf.
        const toValid = to !== ethers_1.ethers.ZeroAddress && ethers_1.ethers.isAddress(to);
        const [transfersOpen, deskAdmitted] = await Promise.all([
            (0, base_1.callView)(edsd, "EDSD", "transfersOpen", [at]),
            toValid ? (0, base_1.callView)(edsd, "EDSD", "isParticipant", [to, at]) : Promise.resolve(true),
        ]);
        const problems = [];
        const add = (errorName, reason) => problems.push({ errorName, reason });
        const edsdAddress = await edsd.getAddress();
        if (!isOperator)
            add("AccessControlUnauthorizedAccount", `${from} does not hold OPERATOR_ROLE on the reserve`);
        if (paused)
            add("EnforcedPause", "the reserve is paused: no buyback can be opened until the admin unpauses it");
        if (edsdAmount === 0n)
            add("ZeroAmount", "the amount is zero");
        if (to === ethers_1.ethers.ZeroAddress)
            add("ZeroAddress", "the recipient is the zero address");
        else if (ethers_1.ethers.getAddress(to) === this.address || ethers_1.ethers.getAddress(to) === edsdAddress) {
            add("InvalidRecipient", "the recipient is the reserve itself or the USDvf token");
        }
        if (ref === ethers_1.ethers.ZeroHash)
            add("ZeroReference", "the reference is zero");
        if (capReached)
            add("BurnCapReached", "the burn cap is reached: burning is over");
        if (minEdmPerEdsd === 0n) {
            add("PriceBoundNotSet", "the admin has not set the price bound yet (setMinEdmPerEdsd)");
        }
        if (edsdAmount > maxBuybackAmount) {
            add("BuybackTooLarge", `${units(edsdAmount, 6)} ${types_1.TOKEN_SYMBOL} is more than one buyback may take out (${units(maxBuybackAmount, 6)} ${types_1.TOKEN_SYMBOL})`);
        }
        if (edsdAmount !== 0n && edsdAmount < minBuyback) {
            add("BuybackTooSmall", `${units(edsdAmount, 6)} ${types_1.TOKEN_SYMBOL} is less than the smallest buyback (${units(minBuyback, 6)} ${types_1.TOKEN_SYMBOL} = period cap / ${maxPerPeriod})`);
        }
        const overdueIds = Array.from(overdue);
        if (overdueIds.length > 0) {
            const lowest = overdueIds.reduce((a, b) => (b < a ? b : a));
            add("BuybackOverdue", `buyback ${lowest} is past its deadline: close or cancel every overdue buyback first (overdue: ${overdueIds.join(", ")})`);
        }
        if (BigInt(open.length) >= maxOpen) {
            add("TooManyOpenBuybacks", `${maxOpen} buybacks are open already: close or cancel one first`);
        }
        // The three period rules, in the contract's order: the count, the sum, the EDSD outstanding.
        if (openedCount >= maxPerPeriod) {
            add("TooManyBuybacksInPeriod", `${maxPerPeriod} buybacks were already opened in the last ${periodLength} seconds`);
        }
        else if (used + edsdAmount > periodCap) {
            add("PeriodCapExceeded", `${units(used, 6)} ${types_1.TOKEN_SYMBOL} was already opened in the last ${periodLength} seconds; ${units(edsdAmount, 6)} more ` +
                `would pass the period cap of ${units(periodCap, 6)} ${types_1.TOKEN_SYMBOL} (still available: ${units(allowance, 6)} ${types_1.TOKEN_SYMBOL})`);
        }
        else if (outstanding + edsdAmount > periodCap) {
            add("OutstandingAboveCap", `${units(outstanding, 6)} ${types_1.TOKEN_SYMBOL} is out in open buybacks; ${units(edsdAmount, 6)} more would pass the period ` +
                `cap of ${units(periodCap, 6)} ${types_1.TOKEN_SYMBOL}: close or cancel a buyback first`);
        }
        if (edsdAmount > available) {
            add("InsufficientReserve", `the reserve holds ${units(available, 6)} ${types_1.TOKEN_SYMBOL}, less than the ${units(edsdAmount, 6)} ${types_1.TOKEN_SYMBOL} asked for`);
        }
        if (edsdPaused)
            add("EnforcedPause", "the USDvf token is paused: its transfer out of the reserve would revert");
        if (!transfersOpen && !deskAdmitted) {
            add("RecipientNotParticipant", `the desk ${ethers_1.ethers.getAddress(to)} is not a participant and USDvf is in its closed loop (D-30): the transfer out of the reserve ` +
                `would revert. The default admin of the EDSD contract admits the desk (admitParticipant) first`);
        }
        // The period rule blocks: is it only because of buybacks that were opened and cancelled?
        const extra = {};
        const periodProblem = problems.find((p) => p.errorName === "TooManyBuybacksInPeriod" || p.errorName === "PeriodCapExceeded");
        if (periodProblem) {
            const shut = await this.cancelledInPeriod(blockNumber, edsdAmount, {
                periodLength: BigInt(periodLength),
                periodCap,
                maxPerPeriod: BigInt(maxPerPeriod),
            });
            if (shut) {
                extra.shutByCancelledBuybacks = shut;
                periodProblem.reason =
                    `the period allowance was used up by buybacks that were opened and then CANCELLED (${shut.count}: ids ` +
                        `${shut.ids.join(", ")}, ${units(shut.edsd, 6)} ${types_1.TOKEN_SYMBOL}): cancelling gives nothing back, so the reserve stays shut ` +
                        `for openings until ${new Date(shut.reopensAt * 1000).toISOString()}, when enough of this period's buybacks have ` +
                        `left it. ` + periodProblem.reason;
            }
        }
        return this.conclude("openBuyback", [edsdAmount, to, ref], from, blockNumber, problems, extra);
    }
    /**
     * The buybacks opened in the current period (the contract's `_periodUsage` walk: newest first,
     * at most MAX_BUYBACKS_PER_PERIOD, while `openedAt + periodLength >= now`), read at
     * `blockNumber`. Returns the cancelled ones and when the period rule would let `edsdAmount`
     * pass, but only if the cancelled ones are what blocks it; otherwise null.
     */
    async cancelledInPeriod(blockNumber, edsdAmount, limits) {
        const provider = this.runner.provider;
        const block = await provider.getBlock(blockNumber);
        if (!block)
            return null;
        const now = BigInt(block.timestamp);
        const at = { blockTag: blockNumber };
        const count = await this.view("buybackCount", at);
        const inPeriod = [];
        for (let id = count; id !== 0n && BigInt(inPeriod.length) < limits.maxPerPeriod; id--) {
            const b = (0, convert_1.toBuyback)(await this.view("getBuyback", id, at));
            if (BigInt(b.openedAt) + limits.periodLength < now)
                break;
            inPeriod.push({ id, b });
        }
        const passes = (list) => BigInt(list.length) < limits.maxPerPeriod &&
            list.reduce((s, x) => s + x.b.edsdAmount, 0n) + edsdAmount <= limits.periodCap;
        const cancelled = inPeriod.filter((x) => x.b.state === types_1.BuybackState.CANCELLED);
        if (cancelled.length === 0 || !passes(inPeriod.filter((x) => x.b.state !== types_1.BuybackState.CANCELLED)))
            return null;
        // Oldest first: when does enough of the period leave it?
        const oldestFirst = [...inPeriod].reverse();
        let reopensAt = Number(now);
        for (let k = 1; k <= oldestFirst.length; k++) {
            if (passes(oldestFirst.slice(k))) {
                reopensAt = Number(BigInt(oldestFirst[k - 1].b.openedAt) + limits.periodLength + 1n);
                break;
            }
        }
        return {
            ids: cancelled.map((x) => x.id).reverse(),
            count: cancelled.length,
            edsd: cancelled.reduce((s, x) => s + x.b.edsdAmount, 0n),
            reopensAt,
        };
    }
    /**
     * Would `closeBuyback(id, edmAmount, purchaseRef)` pass right now, and if not, why? Same two
     * steps as `checkOpenBuyback`. Also reports the least EDM the close must declare (`minEdm`),
     * the EDM that would be pulled and burned (`edmToBurn`: `edmAmount`, or what still fits under
     * the cap) and the USDvf that would be pulled back (`edsdToReturn`: non-zero only on the close
     * that reaches the cap), and checks the operator's EDM / USDvf balance and allowance for them.
     */
    async checkCloseBuyback(id, edmAmount, purchaseRef, operator) {
        const from = await this.operatorAddress(operator);
        const blockNumber = await this.blockNumber();
        const at = { blockTag: blockNumber };
        const { edsd, edm } = await this.tokenContracts();
        const read = (m, ...a) => this.view(m, ...a, at);
        const problems = [];
        const add = (errorName, reason) => problems.push({ errorName, reason });
        const extra = {};
        const [count, capacity, isOperator] = await Promise.all([
            read("buybackCount"),
            read("remainingBurnCapacity"),
            from ? read("hasRole", this.roles.roleId("OPERATOR_ROLE"), from) : Promise.resolve(true),
        ]);
        if (!isOperator)
            add("AccessControlUnauthorizedAccount", `${from} does not hold OPERATOR_ROLE on the reserve`);
        if (id === 0n || id > count) {
            add("UnknownBuyback", `there is no buyback ${id} (ids are 1..${count})`);
        }
        else {
            const b = (0, convert_1.toBuyback)(await read("getBuyback", id));
            if (b.state !== types_1.BuybackState.OPEN) {
                add("BuybackNotOpen", `buyback ${id} is ${types_1.BuybackState[b.state]}, not OPEN`);
            }
            else {
                if (edmAmount === 0n)
                    add("ZeroAmount", "the EDM amount is zero");
                if (purchaseRef === ethers_1.ethers.ZeroHash)
                    add("ZeroReference", "the purchase reference is zero");
                if (capacity === 0n)
                    add("BurnCapReached", "the burn cap is reached: burning is over");
                const minEdm = await read("minEdmFor", b.edsdAmount);
                extra.minEdm = minEdm;
                if (edmAmount < minEdm) {
                    add("PriceAboveBound", `${units(edmAmount, 18)} EDM for ${units(b.edsdAmount, 6)} ${types_1.TOKEN_SYMBOL} is above the price bound: ` +
                        `the close must declare at least ${units(minEdm, 18)} EDM`);
                }
                if (edmAmount !== 0n && capacity !== 0n) {
                    const edmToBurn = edmAmount > capacity ? capacity : edmAmount;
                    const edsdToReturn = edmAmount > capacity ? b.edsdAmount - (b.edsdAmount * capacity) / edmAmount : 0n;
                    extra.edmToBurn = edmToBurn;
                    extra.edsdToReturn = edsdToReturn;
                    if (from) {
                        const [edmBalance, edmAllowance, edsdFree, edsdLocked, edsdAllowance] = await Promise.all([
                            edm.getFunction("balanceOf").staticCall(from, at),
                            edm.getFunction("allowance").staticCall(from, this.address, at),
                            (0, base_1.callView)(edsd, "EDSD", "freeBalanceOf", [from, at]),
                            (0, base_1.callView)(edsd, "EDSD", "lockedOf", [from, at]),
                            (0, base_1.callView)(edsd, "EDSD", "allowance", [from, this.address, at]),
                        ]);
                        if (edmAllowance < edmToBurn) {
                            add("ERC20InsufficientAllowance", `${from} approved the reserve for ${units(edmAllowance, 18)} EDM; ${units(edmToBurn, 18)} EDM is needed (approveEdm)`);
                        }
                        if (edmBalance < edmToBurn) {
                            add("ERC20InsufficientBalance", `${from} holds ${units(edmBalance, 18)} EDM; ${units(edmToBurn, 18)} EDM is needed`);
                        }
                        if (edsdToReturn !== 0n && edsdAllowance < edsdToReturn) {
                            add("ERC20InsufficientAllowance", `this close reaches the burn cap: ${units(edsdToReturn, 6)} ${types_1.TOKEN_SYMBOL} must come back, but ${from} approved ` +
                                `the reserve for ${units(edsdAllowance, 6)} ${types_1.TOKEN_SYMBOL} (approveEdsd)`);
                        }
                        if (edsdToReturn !== 0n && edsdFree < edsdToReturn) {
                            add(edsdShortError(edsdLocked), `this close reaches the burn cap: ${units(edsdToReturn, 6)} ${types_1.TOKEN_SYMBOL} must come back, but ${from} holds ` +
                                `${units(edsdFree, 6)} free ${types_1.TOKEN_SYMBOL}`);
                        }
                    }
                }
            }
        }
        return this.conclude("closeBuyback", [id, edmAmount, purchaseRef], from, blockNumber, problems, extra);
    }
    /**
     * Would `cancelBuyback(id, reason)` pass right now, and if not, why? The caller must hold the
     * buyback's whole USDvf and have approved the reserve for it; USDvf must not be paused.
     */
    async checkCancelBuyback(id, reason, operator) {
        const from = await this.operatorAddress(operator);
        const blockNumber = await this.blockNumber();
        const at = { blockTag: blockNumber };
        const { edsd } = await this.tokenContracts();
        const read = (m, ...a) => this.view(m, ...a, at);
        const problems = [];
        const add = (errorName, text) => problems.push({ errorName, reason: text });
        const [count, isOperator] = await Promise.all([
            read("buybackCount"),
            from ? read("hasRole", this.roles.roleId("OPERATOR_ROLE"), from) : Promise.resolve(true),
        ]);
        if (!isOperator)
            add("AccessControlUnauthorizedAccount", `${from} does not hold OPERATOR_ROLE on the reserve`);
        if (id === 0n || id > count) {
            add("UnknownBuyback", `there is no buyback ${id} (ids are 1..${count})`);
        }
        else {
            const b = (0, convert_1.toBuyback)(await read("getBuyback", id));
            if (b.state !== types_1.BuybackState.OPEN) {
                add("BuybackNotOpen", `buyback ${id} is ${types_1.BuybackState[b.state]}, not OPEN`);
            }
            else {
                if (reason === ethers_1.ethers.ZeroHash)
                    add("ZeroReference", "the reason is zero");
                const edsdPaused = await (0, base_1.callView)(edsd, "EDSD", "paused", [at]);
                if (edsdPaused)
                    add("EnforcedPause", "the USDvf token is paused: the USDvf cannot be returned until it is unpaused");
                if (from) {
                    const [free, locked, allowance] = await Promise.all([
                        (0, base_1.callView)(edsd, "EDSD", "freeBalanceOf", [from, at]),
                        (0, base_1.callView)(edsd, "EDSD", "lockedOf", [from, at]),
                        (0, base_1.callView)(edsd, "EDSD", "allowance", [from, this.address, at]),
                    ]);
                    if (allowance < b.edsdAmount) {
                        add("ERC20InsufficientAllowance", `${from} approved the reserve for ${units(allowance, 6)} ${types_1.TOKEN_SYMBOL}; the buyback's ${units(b.edsdAmount, 6)} ${types_1.TOKEN_SYMBOL} is needed (approveEdsd)`);
                    }
                    if (free < b.edsdAmount) {
                        add(edsdShortError(locked), `${from} holds ${units(free, 6)} free ${types_1.TOKEN_SYMBOL}; the buyback's ${units(b.edsdAmount, 6)} ${types_1.TOKEN_SYMBOL} must be returned whole`);
                    }
                }
            }
        }
        return this.conclude("cancelBuyback", [id, reason], from, blockNumber, problems, {});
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
    /**
     * Default admin: set the period limit — at most `newCap` USDvf opened within any
     * `newLengthSeconds`. The cap is not zero and not below `maxBuybackAmount`; the length is
     * MIN_PERIOD (1 hour) to MAX_PERIOD (365 days) and not shorter than `buybackWindow`.
     * Takes effect at once and looks back: buybacks already opened count against the new limit.
     */
    async setPeriodLimit(newCap, newLengthSeconds) {
        return this.send("setPeriodLimit", newCap, newLengthSeconds);
    }
    /**
     * Default admin: set the price bound — the least EDM base units (18 decimals) a close must
     * declare per one whole USDvf. Example: EDM may cost at most 0.25 USDvf → 4 EDM per USDvf → 4e18.
     * Never zero (the bound cannot be removed). MUST be called once after deployment: until then
     * `openBuyback` reverts `PriceBoundNotSet`. Applies to every close from now on.
     */
    async setMinEdmPerEdsd(newMin) {
        return this.send("setMinEdmPerEdsd", newMin);
    }
    /** Default admin: set the most USDvf one buyback may take out (never zero, never above `periodCap`). */
    async setMaxBuybackAmount(newMax) {
        return this.send("setMaxBuybackAmount", newMax);
    }
    /** Default admin: set the seconds a buyback has to be closed or cancelled (1 hour to 90 days, never longer than `periodLength`). */
    async setBuybackWindow(seconds) {
        return this.send("setBuybackWindow", seconds);
    }
    /** Default admin, once the cap is reached: move all USDvf held by the reserve to `treasury`. */
    async sweepAfterCap(treasury) {
        const tx = await this.send("sweepAfterCap", treasury);
        const e = (0, decode_1.findEvent)(tx.events, "SweptAfterCap", "BurnReserve");
        if (!e)
            throw new Error(`sweepAfterCap: transaction ${tx.txHash} has no SweptAfterCap event`);
        return { ...tx, amount: e.args.edsdAmount };
    }
    // ─── Internal ───────────────────────────────────────────────────────────────
    async blockNumber() {
        const provider = this.runner.provider;
        if (!provider)
            throw new Error("the runner has no provider");
        return provider.getBlockNumber();
    }
    /** The address a preflight simulates as: the one given, else the client's signer, else none. */
    async operatorAddress(operator) {
        if (operator !== undefined)
            return ethers_1.ethers.getAddress(operator);
        const signer = this.runner;
        return typeof signer.getAddress === "function" ? signer.getAddress() : undefined;
    }
    /**
     * Finish a preflight: simulate the call as the operator (when known) and let the simulation
     * decide `ok` and `errorName`; the problems found from the views explain it.
     */
    async conclude(method, args, from, blockNumber, problems, extra) {
        const first = problems[0];
        if (!from) {
            return {
                ok: problems.length === 0,
                errorName: first ? first.errorName : "",
                reason: first ? first.reason : "",
                problems,
                simulated: false,
                ...extra,
            };
        }
        const provider = this.runner.provider;
        const data = this.contract.interface.encodeFunctionData(method, args);
        let simulationError;
        let raw;
        let passed = false;
        try {
            // Through the provider: a Signer refuses a `from` other than itself.
            await provider.call({ to: this.address, from, data, blockTag: blockNumber });
            passed = true;
        }
        catch (error) {
            if ((0, decode_1.extractRevertData)(error) === null && error?.code !== "CALL_EXCEPTION")
                throw error;
            raw = error;
            simulationError = (0, decode_1.decodeError)(error);
        }
        if (passed) {
            return { ok: true, errorName: "", reason: "", problems, simulated: true, ...extra };
        }
        // The simulation reverted. Name its error; explain it with the matching view-level problem.
        const errorName = simulationError ? simulationError.name : first ? first.errorName : "revert";
        const explained = problems.find((x) => x.errorName === errorName) ?? (simulationError ? undefined : first);
        const reason = explained
            ? explained.reason
            : simulationError
                ? `the call would revert: ${simulationError.message}`
                : `the call would revert: ${raw instanceof Error ? raw.message : String(raw)}`;
        // Keep the contract's order: the simulation's error first.
        const ordered = explained ? [explained, ...problems.filter((x) => x !== explained)] : problems;
        return { ok: false, errorName, reason, problems: ordered, simulated: true, simulationError, ...extra };
    }
}
exports.BurnReserveClient = BurnReserveClient;
//# sourceMappingURL=burn.js.map