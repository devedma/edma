"use strict";
// ── EdmaClient ─────────────────────────────────────────────────────────────────
// Typed access to the trade stream: TradeSettlement, EDSD, the fee router and (through
// `client.pov`) the PoV gate.
//
// A client built on a Provider is read-only; built on a Signer it can also send transactions.
// Every write method waits until its transaction is mined. A revert, of a read or a write, is
// thrown as an `EdmaRevertError` that names the custom error (`EnforcedPause`, `GatePaused`,
// `MilestoneNotPending`, ...) and its arguments.
Object.defineProperty(exports, "__esModule", { value: true });
exports.EdmaClient = exports.FEE_ROUTER_ABI = exports.EDSD_ABI = exports.POV_GATE_ABI = exports.TRADE_SETTLEMENT_ABI = void 0;
const ethers_1 = require("ethers");
const abis_1 = require("./abis");
Object.defineProperty(exports, "EDSD_ABI", { enumerable: true, get: function () { return abis_1.EDSD_ABI; } });
Object.defineProperty(exports, "FEE_ROUTER_ABI", { enumerable: true, get: function () { return abis_1.FEE_ROUTER_ABI; } });
Object.defineProperty(exports, "POV_GATE_ABI", { enumerable: true, get: function () { return abis_1.POV_GATE_ABI; } });
Object.defineProperty(exports, "TRADE_SETTLEMENT_ABI", { enumerable: true, get: function () { return abis_1.TRADE_SETTLEMENT_ABI; } });
const base_1 = require("./base");
const convert_1 = require("./convert");
const decode_1 = require("./decode");
const evidence_1 = require("./evidence");
const gate_1 = require("./gate");
const types_1 = require("./types");
class EdmaClient {
    /**
     * @param addresses TradeSettlement, PoVGate and EDSD (and optionally the FeeRouter)
     * @param runner    a Provider (read-only client) or a Signer connected to a provider
     */
    constructor(addresses, runner) {
        this.book = {};
        this.addresses = {
            settlement: ethers_1.ethers.getAddress(addresses.settlement),
            gate: ethers_1.ethers.getAddress(addresses.gate),
            edsd: ethers_1.ethers.getAddress(addresses.edsd),
        };
        this.runner = runner;
        this.settlement = (0, base_1.contractOf)("TradeSettlement", this.addresses.settlement, runner);
        this.gate = (0, base_1.contractOf)("PoVGate", this.addresses.gate, runner);
        this.edsd = (0, base_1.contractOf)("EDSD", this.addresses.edsd, runner);
        this.pov = new gate_1.GateClient(this.addresses.gate, runner);
        this.book[this.addresses.settlement] = "TradeSettlement";
        this.book[this.addresses.gate] = "PoVGate";
        this.book[this.addresses.edsd] = "EDSD";
        if (addresses.feeRouter)
            this.useFeeRouter(addresses.feeRouter);
    }
    /** Build a client from the TradeSettlement address alone; gate, EDSD and fee router are read from it. */
    static async connect(settlementAddress, runner) {
        const settlement = (0, base_1.contractOf)("TradeSettlement", settlementAddress, runner);
        const [gate, edsd, feeRouter] = await Promise.all([settlement.gate(), settlement.edsd(), settlement.feeRouter()]);
        return new EdmaClient({ settlement: settlementAddress, gate, edsd, feeRouter }, runner);
    }
    /** Build a client from the address file written by the deploy script. */
    static fromDeployment(deployment, runner) {
        const c = deployment.contracts;
        for (const name of ["TradeSettlement", "PoVGate", "EDSD"]) {
            if (!c[name])
                throw new Error(`deployment file has no address for ${name}`);
        }
        return new EdmaClient({ settlement: c.TradeSettlement, gate: c.PoVGate, edsd: c.EDSD, feeRouter: c.FeeRouter }, runner);
    }
    /** True when this client can send transactions. */
    get canWrite() {
        return (0, base_1.canWrite)(this.runner);
    }
    // ─── Reads: orders ──────────────────────────────────────────────────────────
    /** The PoV application id TradeSettlement is a consumer of (cached). */
    async appId() {
        if (this.cachedAppId === undefined)
            this.cachedAppId = (await this.read("appId"));
        return this.cachedAppId;
    }
    async getOrder(orderId) {
        return (0, convert_1.toOrder)(await this.read("getOrder", orderId));
    }
    async getMilestone(orderId, milestoneId) {
        return (0, convert_1.toMilestone)(await this.read("getMilestone", orderId, milestoneId));
    }
    async getMilestoneIds(orderId) {
        return Array.from((await this.read("getMilestoneIds", orderId)));
    }
    /** The receipt of a settled milestone; all zero for an unknown id. */
    async getReceipt(receiptId) {
        return (0, convert_1.toReceipt)(await this.read("getReceipt", receiptId));
    }
    async orderCount() {
        return this.read("orderCount");
    }
    async receiptCount() {
        return this.read("receiptCount");
    }
    /** Where the two halves of every fee go. */
    async feeRecipients() {
        const [treasury, burnReserve] = await Promise.all([this.read("treasury"), this.read("burnReserve")]);
        return { treasury, burnReserve };
    }
    // ─── Reads: PoV ─────────────────────────────────────────────────────────────
    async getRecord(recordId) {
        return (0, convert_1.toRecord)(await (0, base_1.callView)(this.gate, "PoVGate", "getRecord", [recordId]));
    }
    /** Who attested a record and in which role, in submission order. */
    async getRecordAttestors(recordId) {
        return this.pov.getRecordAttestors(recordId);
    }
    async isRecordValid(recordId) {
        return (0, base_1.callView)(this.gate, "PoVGate", "isValid", [recordId]);
    }
    /** On-chain uniqueness key of a fact under a schema of the trade application (or `appId`). */
    async uniquenessKeyFor(schemaId, factHash, appId) {
        return (0, base_1.callView)(this.gate, "PoVGate", "uniquenessKeyFor", [appId ?? (await this.appId()), schemaId, factHash]);
    }
    /**
     * The claim TradeSettlement will build for a milestone: application and schema are read from
     * the chain, the subject is derived, the two hashes are the caller's. This is what attestors sign.
     */
    async claimFor(orderId, milestoneId, povHash, factHash) {
        const [appId, milestone] = await Promise.all([this.appId(), this.getMilestone(orderId, milestoneId)]);
        if (milestone.schemaId === ethers_1.ethers.ZeroHash) {
            throw new Error(`milestone ${milestoneId} of order ${orderId} does not exist`);
        }
        return { appId, subject: (0, evidence_1.subjectOf)(orderId, milestoneId), schemaId: milestone.schemaId, povHash, factHash };
    }
    /** Timestamp of the latest block: the right `issuedAt` for a fresh attestation. */
    async latestBlockTimestamp() {
        return (0, base_1.latestBlockTimestamp)(this.runner);
    }
    // ─── Reads: EDSD ────────────────────────────────────────────────────────────
    /** EDSD balances of a holder: total, locked and free (`total = locked + free`). */
    async balancesOf(holder) {
        const [total, locked] = (await Promise.all([
            this.readEdsd("balanceOf", holder),
            this.readEdsd("lockedOf", holder),
        ]));
        return { total, locked, free: total - locked };
    }
    async freeBalanceOf(holder) {
        return this.readEdsd("freeBalanceOf", holder);
    }
    async lockedBalanceOf(holder) {
        return this.readEdsd("lockedOf", holder);
    }
    /** A lock by its id; state NONE for an unknown id. */
    async getLock(lockId) {
        return (0, convert_1.toLock)(await this.readEdsd("getLock", lockId));
    }
    /** The lock of a milestone (lock id = `subjectOf(orderId, milestoneId)`). */
    async lockOf(orderId, milestoneId) {
        return this.getLock((0, evidence_1.subjectOf)(orderId, milestoneId));
    }
    /** A redemption by its id; state NONE for an unknown id. */
    async getRedemption(redemptionId) {
        return (0, convert_1.toRedemption)(await this.readEdsd("getRedemption", redemptionId));
    }
    async edsdTotals() {
        const [totalSupply, totalLocked, totalRedeemed, totalReclaimed, pendingRedemptions, redemptionCount] = await Promise.all(["totalSupply", "totalLocked", "totalRedeemed", "totalReclaimed", "pendingRedemptions", "redemptionCount"].map((m) => this.readEdsd(m)));
        return { totalSupply, totalLocked, totalRedeemed, totalReclaimed, pendingRedemptions, redemptionCount };
    }
    // ─── Reads: pause state ─────────────────────────────────────────────────────
    /**
     * Which of the three contracts a settlement goes through are paused. `settle` reverts while
     * any of them is: `EnforcedPause` (TradeSettlement or EDSD) or `GatePaused` (the gate).
     */
    async pauseState() {
        const [settlement, edsd, gate] = await Promise.all([
            this.read("paused"),
            this.readEdsd("paused"),
            (0, base_1.callView)(this.gate, "PoVGate", "paused", []),
        ]);
        return { settlement, edsd, gate };
    }
    // ─── Reads: fees ────────────────────────────────────────────────────────────
    /** The FeeRouter contract TradeSettlement quotes from (read from the chain once). */
    async feeRouter() {
        if (!this.cachedFeeRouter)
            this.useFeeRouter(await this.read("feeRouter"));
        return this.cachedFeeRouter;
    }
    /** The fee code of a milestone release (`FeeRouter.FEE_MILESTONE`, cached). */
    async milestoneFeeCode() {
        if (this.cachedFeeCode === undefined) {
            this.cachedFeeCode = (await (0, base_1.callView)(await this.feeRouter(), "FeeRouter", "FEE_MILESTONE", []));
        }
        return this.cachedFeeCode;
    }
    /**
     * `FeeRouter.quote`: the fee on `baseAmount` for an order of `orderTotal` that has already paid
     * `feesChargedSoFar`, with the corridor's rate and caps. `feeCode` defaults to the milestone fee.
     */
    async quoteFee(corridorId, baseAmount, orderTotal, feesChargedSoFar = 0n, feeCode) {
        const router = await this.feeRouter();
        const code = feeCode ?? (await this.milestoneFeeCode());
        const r = await (0, base_1.callView)(router, "FeeRouter", "quote", [corridorId, code, baseAmount, orderTotal, feesChargedSoFar]);
        return { fee: r.fee, treasuryShare: r.treasuryShare, burnShare: r.burnShare };
    }
    /**
     * The fee `settle` would charge on a milestone right now (the order's corridor, total and fees
     * already charged are read from the chain), and what the supplier would receive.
     */
    async quoteMilestoneFee(orderId, milestoneId) {
        const [order, milestone] = await Promise.all([this.getOrder(orderId), this.getMilestone(orderId, milestoneId)]);
        if (milestone.schemaId === ethers_1.ethers.ZeroHash) {
            throw new Error(`milestone ${milestoneId} of order ${orderId} does not exist`);
        }
        const quote = await this.quoteFee(order.corridorId, milestone.amount, order.totalValue, order.feesCharged);
        return { ...quote, trancheGross: milestone.amount, netToSupplier: milestone.amount - quote.fee };
    }
    /** The rate and cumulative cap in force for a corridor (the override if one is set, else the global fee). */
    async effectiveFee(corridorId, feeCode) {
        const router = await this.feeRouter();
        const code = feeCode ?? (await this.milestoneFeeCode());
        return (0, convert_1.toFeeConfig)(await (0, base_1.callView)(router, "FeeRouter", "effectiveFee", [corridorId, code]));
    }
    // ─── Writes: orders ─────────────────────────────────────────────────────────
    /** Operator: create an order with its full milestone schedule. */
    async createOrder(orderId, supplier, corridorId, totalValue, milestones) {
        return this.write("createOrder", orderId, supplier, corridorId, totalValue, milestones);
    }
    /** Operator: record that the buyer's funds arrived; mints the order as locked EDSD. */
    async fundOrder(orderId, paymentRef) {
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
    async settle(orderId, milestoneId, povHash, factHash, attestations) {
        const tx = await this.write("settle", orderId, milestoneId, povHash, factHash, attestations);
        const settled = (0, decode_1.findEvent)(tx.events, "MilestoneSettled", "TradeSettlement");
        if (settled) {
            const receiptId = settled.args.receiptId;
            return {
                settled: true,
                ...(0, decode_1.describeOutcome)(types_1.Outcome.PASS, "PASS"),
                receiptId,
                recordId: settled.args.recordId,
                receipt: await this.getReceipt(receiptId),
                ...tx,
            };
        }
        const rejected = (0, decode_1.findEvent)(tx.events, "SettlementRejected", "TradeSettlement");
        if (!rejected) {
            throw new Error(`settle: transaction ${tx.txHash} has neither MilestoneSettled nor SettlementRejected`);
        }
        return {
            settled: false,
            ...(0, decode_1.describeOutcome)(rejected.args.outcome, rejected.args.reason),
            receiptId: ethers_1.ethers.ZeroHash,
            recordId: ethers_1.ethers.ZeroHash,
            ...tx,
        };
    }
    /**
     * What `settle` would return right now, without sending a transaction. The E_* reason of a
     * rejection exists only in the events of a mined transaction, so a simulation gives the
     * outcome but not the reason.
     */
    async simulateSettle(orderId, milestoneId, povHash, factHash, attestations) {
        const r = await this.read("settle", orderId, milestoneId, povHash, factHash, attestations);
        const outcome = Number(r.outcome);
        return { settled: r.settled, outcome, outcomeName: types_1.Outcome[outcome], receiptId: r.receiptId };
    }
    /** Operator: cancel one PENDING milestone of a FUNDED order (its locked EDSD is burned). Works while paused. */
    async cancelMilestone(orderId, milestoneId, refundRef) {
        return this.write("cancelMilestone", orderId, milestoneId, refundRef);
    }
    /** Operator: cancel an order (every PENDING milestone of a FUNDED order is reclaimed). Works while paused. */
    async cancelOrder(orderId, refundRef) {
        return this.write("cancelOrder", orderId, refundRef);
    }
    /** Operator: freeze or unfreeze a PENDING milestone. Works while paused. */
    async setFrozen(orderId, milestoneId, frozen, reason) {
        return this.write("setFrozen", orderId, milestoneId, frozen, reason);
    }
    /** PAUSER_ROLE: stop createOrder, fundOrder and settle. */
    async pauseSettlement() {
        return this.write("pause");
    }
    /** Default admin only: resume TradeSettlement. */
    async unpauseSettlement() {
        return this.write("unpause");
    }
    // ─── Writes: EDSD ───────────────────────────────────────────────────────────
    /** Holder: transfer free EDSD. */
    async transfer(to, amount) {
        return this.writeEdsd("transfer", to, amount);
    }
    /** Holder: ask to redeem free EDSD. The amount is escrowed until the redemption is settled or rejected. */
    async requestRedemption(amount, payoutRef) {
        const tx = await this.writeEdsd("requestRedemption", amount, payoutRef);
        const event = (0, decode_1.findEvent)(tx.events, "RedemptionRequested", "EDSD");
        if (!event)
            throw new Error(`requestRedemption: transaction ${tx.txHash} has no RedemptionRequested event`);
        return { ...tx, redemptionId: event.args.redemptionId };
    }
    /** REDEEMER_ROLE: the payout was made; burn the escrowed EDSD. */
    async settleRedemption(redemptionId) {
        return this.writeEdsd("settleRedemption", redemptionId);
    }
    /** REDEEMER_ROLE: the payout cannot be made; return the escrowed EDSD. Works while EDSD is paused. */
    async rejectRedemption(redemptionId, reason) {
        return this.writeEdsd("rejectRedemption", redemptionId, reason);
    }
    /** PAUSER_ROLE: stop every EDSD movement except reclaim and rejectRedemption. */
    async pauseEdsd() {
        return this.writeEdsd("pause");
    }
    /** Default admin only: resume EDSD. */
    async unpauseEdsd() {
        return this.writeEdsd("unpause");
    }
    // ─── Verdicts ───────────────────────────────────────────────────────────────
    /** Names and a one-sentence explanation for an outcome and its reason code. */
    describe(outcome, reason) {
        return (0, decode_1.describeOutcome)(outcome, reason);
    }
    // ─── Internal ───────────────────────────────────────────────────────────────
    useFeeRouter(address) {
        const feeRouter = ethers_1.ethers.getAddress(address);
        this.addresses.feeRouter = feeRouter;
        this.cachedFeeRouter = (0, base_1.contractOf)("FeeRouter", feeRouter, this.runner);
        this.book[feeRouter] = "FeeRouter";
    }
    read(method, ...args) {
        return (0, base_1.callView)(this.settlement, "TradeSettlement", method, args);
    }
    readEdsd(method, ...args) {
        return (0, base_1.callView)(this.edsd, "EDSD", method, args);
    }
    write(method, ...args) {
        return (0, base_1.sendTx)(this.settlement, "TradeSettlement", method, args, this.book);
    }
    writeEdsd(method, ...args) {
        return (0, base_1.sendTx)(this.edsd, "EDSD", method, args, this.book);
    }
}
exports.EdmaClient = EdmaClient;
//# sourceMappingURL=client.js.map