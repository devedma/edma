"use strict";
// ── Shared plumbing of the clients ─────────────────────────────────────────────
// One contract, one runner. A client built on a Provider is read-only; built on a Signer it can
// also send transactions. Every write waits until its transaction is mined (by default: included
// in the head the node serves, which on an OP Stack chain is the sequencer's UNSAFE head) and
// returns the decoded events; every revert, of a read or a write, is thrown as an
// `EdmaRevertError` that names the custom error and its arguments.
//
// Write options (SDK 0.7.0): `client.withTxOptions({ nonce, gasLimit, maxFeePerGas, …,
// confirmations, finality: "safe" })` returns a copy of the client whose writes use them; the
// client itself is unchanged. See `WriteOptions` and `waitForFinality`.
Object.defineProperty(exports, "__esModule", { value: true });
exports.ContractClient = exports.FinalityTimeoutError = exports.TransactionReorgedError = void 0;
exports.checkWriteOptions = checkWriteOptions;
exports.writeStateOf = writeStateOf;
exports.cloneWithWriteState = cloneWithWriteState;
exports.waitForFinality = waitForFinality;
exports.resolveBlockNumber = resolveBlockNumber;
exports.contractOf = contractOf;
exports.canWrite = canWrite;
exports.wrapError = wrapError;
exports.callView = callView;
exports.sendTxWithLogs = sendTxWithLogs;
exports.sendTx = sendTx;
exports.latestBlockTimestamp = latestBlockTimestamp;
exports.chainIdOf = chainIdOf;
const ethers_1 = require("ethers");
const abis_1 = require("./abis");
const opstack_1 = require("./opstack");
const decode_1 = require("./decode");
const FINALITIES = ["mined", "safe", "finalized"];
function nonNegative(name, v) {
    if (v === undefined)
        return;
    const ok = (typeof v === "bigint" && v >= 0n) || (typeof v === "number" && Number.isSafeInteger(v) && v >= 0);
    if (!ok)
        throw new Error(`write options: ${name} must be a non-negative integer (number or bigint)`);
}
/** Check write options; throws a plain Error naming the bad field. Returns them unchanged. */
function checkWriteOptions(options) {
    if (!options || typeof options !== "object")
        throw new Error("write options must be an object");
    if (options.nonce !== undefined && !(Number.isSafeInteger(options.nonce) && options.nonce >= 0)) {
        throw new Error("write options: nonce must be a non-negative integer");
    }
    for (const k of ["gasLimit", "gasPrice", "maxFeePerGas", "maxPriorityFeePerGas"])
        nonNegative(k, options[k]);
    if (options.gasPrice !== undefined && (options.maxFeePerGas !== undefined || options.maxPriorityFeePerGas !== undefined)) {
        throw new Error("write options: gasPrice (legacy) cannot be combined with maxFeePerGas / maxPriorityFeePerGas (EIP-1559)");
    }
    if (options.confirmations !== undefined && !(Number.isSafeInteger(options.confirmations) && options.confirmations >= 1)) {
        throw new Error("write options: confirmations must be an integer >= 1");
    }
    for (const k of ["timeoutMs", "pollIntervalMs"]) {
        const v = options[k];
        if (v !== undefined && !(typeof v === "number" && Number.isFinite(v) && v > 0)) {
            throw new Error(`write options: ${k} must be a positive number of milliseconds`);
        }
    }
    if (options.finality !== undefined && !FINALITIES.includes(options.finality)) {
        throw new Error(`write options: finality must be one of ${FINALITIES.join(", ")}`);
    }
    if (options.value !== undefined) {
        throw new Error("write options: value is not supported (no EDMA contract function is payable)");
    }
    return options;
}
/** @internal A new write state from options merged over a previous one. */
function writeStateOf(previous, options) {
    const merged = checkWriteOptions({ ...(previous?.options ?? {}), ...options });
    return { options: merged, nextNonce: merged.nonce };
}
/**
 * @internal A shallow copy of a client (same prototype, same fields) with `writeState` set. The
 * clients it holds (`EdmaClient.pov`, `.settlementRoles`, `BurnReserveClient.roles`, …) are
 * copied the same way and share the state, so one nonce counter serves them all.
 */
function cloneWithWriteState(client, state) {
    const copy = Object.create(Object.getPrototypeOf(client));
    Object.assign(copy, client);
    const fields = copy;
    for (const key of Object.keys(fields)) {
        const value = fields[key];
        if (value && typeof value === "object" && typeof value.withWriteState === "function") {
            fields[key] = value.withWriteState.call(value, state);
        }
    }
    fields.writeState = state;
    return copy;
}
function overridesOf(state) {
    const o = {};
    if (!state)
        return o;
    const { gasLimit, gasPrice, maxFeePerGas, maxPriorityFeePerGas } = state.options;
    if (state.nextNonce !== undefined)
        o.nonce = state.nextNonce;
    if (gasLimit !== undefined)
        o.gasLimit = gasLimit;
    if (gasPrice !== undefined)
        o.gasPrice = gasPrice;
    if (maxFeePerGas !== undefined)
        o.maxFeePerGas = maxFeePerGas;
    if (maxPriorityFeePerGas !== undefined)
        o.maxPriorityFeePerGas = maxPriorityFeePerGas;
    return o;
}
/**
 * Thrown when the block a transaction was mined in is no longer on the chain: the unsafe head
 * was reorganised. `reincludedIn` is where the transaction is now, if the node has it in
 * another block (its events may differ: read them again); null when it is not included at all.
 */
class TransactionReorgedError extends Error {
    constructor(mined, actual, reincludedIn) {
        super(`block ${mined.blockNumber} (${mined.blockHash}) is no longer on the chain` +
            (mined.txHash ? `: transaction ${mined.txHash} ` + (reincludedIn ? `is now in block ${reincludedIn.blockNumber}` : "is not included any more") : ""));
        this.name = "TransactionReorgedError";
        this.txHash = mined.txHash;
        this.blockNumber = mined.blockNumber;
        this.expectedBlockHash = mined.blockHash;
        this.actualBlockHash = actual;
        this.reincludedIn = reincludedIn;
    }
}
exports.TransactionReorgedError = TransactionReorgedError;
/** Thrown when the safe / finalized head did not reach the block in time. Nothing is wrong yet. */
class FinalityTimeoutError extends Error {
    constructor(finality, blockNumber, headNumber, timeoutMs) {
        super(`the ${finality} head (${headNumber ?? "unknown"}) did not reach block ${blockNumber} within ${timeoutMs} ms`);
        this.name = "FinalityTimeoutError";
        this.finality = finality;
        this.blockNumber = blockNumber;
        this.headNumber = headNumber;
    }
}
exports.FinalityTimeoutError = FinalityTimeoutError;
function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
async function reorgError(provider, mined, actual) {
    let reincluded = null;
    if (mined.txHash) {
        const r = await provider.getTransactionReceipt(mined.txHash).catch(() => null);
        if (r && r.blockHash !== mined.blockHash)
            reincluded = { blockNumber: r.blockNumber, blockHash: r.blockHash };
    }
    return new TransactionReorgedError(mined, actual, reincluded);
}
/**
 * Wait until the block of a mined transaction is covered by the node's `safe` (or `finalized`)
 * head, polling `eth_getBlockByNumber("safe" | "finalized")`, and check on every poll that the
 * block at that height still has the hash the transaction was mined in.
 *
 * Returns when `head.number >= mined.blockNumber` and the hash still matches. Throws a
 * `TransactionReorgedError` when the hash changed (the unsafe block was replaced) and a
 * `FinalityTimeoutError` after `timeoutMs`. Any `TxResult` of the SDK can be passed as `mined`.
 */
async function waitForFinality(provider, mined, finality = "safe", options = {}) {
    if (!["safe", "finalized", "latest"].includes(finality))
        throw new Error(`waitForFinality: unknown finality "${finality}"`);
    if (!Number.isSafeInteger(mined.blockNumber) || !ethers_1.ethers.isHexString(mined.blockHash, 32)) {
        throw new Error("waitForFinality: give the blockNumber and blockHash of the mined transaction");
    }
    const poll = options.pollIntervalMs ?? 2000;
    const deadline = options.timeoutMs === undefined ? Infinity : Date.now() + options.timeoutMs;
    let headNumber = null;
    for (;;) {
        const head = await provider.getBlock(finality);
        if (!head)
            throw new Error(`the node does not serve a "${finality}" block`);
        headNumber = head.number;
        const at = await provider.getBlock(mined.blockNumber);
        const actual = at ? at.hash : null;
        if (at && actual !== mined.blockHash)
            throw await reorgError(provider, mined, actual);
        if (at && head.number >= mined.blockNumber) {
            return { finality, blockNumber: mined.blockNumber, blockHash: mined.blockHash, headNumber };
        }
        if (!at && head.number >= mined.blockNumber)
            throw await reorgError(provider, mined, null);
        if (Date.now() + poll > deadline)
            throw new FinalityTimeoutError(finality, mined.blockNumber, headNumber, options.timeoutMs);
        await sleep(poll);
    }
}
// ─── Block tags ───────────────────────────────────────────────────────────────
const NAMED_TAGS = ["latest", "safe", "finalized", "pending", "earliest"];
/**
 * A block tag as a block number: a number, a bigint, a decimal or 0x-hex string, or one of
 * "latest", "safe", "finalized", "earliest" (read from the node) or "pending" (the latest number
 * + 1). Anything else throws.
 */
async function resolveBlockNumber(provider, tag) {
    if (typeof tag === "number") {
        if (!Number.isSafeInteger(tag) || tag < 0)
            throw new Error(`not a block number: ${tag}`);
        return tag;
    }
    if (typeof tag === "bigint") {
        if (tag < 0n || tag > BigInt(Number.MAX_SAFE_INTEGER))
            throw new Error(`not a block number: ${tag}`);
        return Number(tag);
    }
    if (typeof tag === "string") {
        if (/^0x[0-9a-fA-F]+$/.test(tag))
            return resolveBlockNumber(provider, BigInt(tag));
        if (/^[0-9]+$/.test(tag))
            return resolveBlockNumber(provider, BigInt(tag));
        if (NAMED_TAGS.includes(tag)) {
            if (tag === "earliest")
                return 0;
            // the block being built: the next number (some nodes serve a pending block without one)
            if (tag === "pending")
                return (await provider.getBlockNumber()) + 1;
            const block = await provider.getBlock(tag);
            if (!block)
                throw new Error(`the node does not serve a "${tag}" block`);
            return block.number;
        }
    }
    throw new Error(`not a block tag: ${String(tag)} (a number, a bigint, a hex string, or one of ${NAMED_TAGS.join(", ")})`);
}
// ─── Contracts, reads, writes ─────────────────────────────────────────────────
/** An ethers Contract for one of the EDMA contracts (or an OP Stack one of `OP_STACK_ABIS`), by name. */
function contractOf(name, address, runner) {
    const abi = abis_1.ABIS[name] ?? opstack_1.OP_STACK_ABIS[name];
    if (!abi)
        throw new Error(`unknown contract "${name}"`);
    return new ethers_1.ethers.Contract(ethers_1.ethers.getAddress(address), abi, runner);
}
/** True when the runner can send transactions. */
function canWrite(runner) {
    return typeof runner.sendTransaction === "function";
}
/** A revert becomes an EdmaRevertError; anything else (network, bad argument) is left as it is. */
function wrapError(label, error) {
    const code = error?.code;
    const message = error instanceof Error ? error.message : "";
    if ((0, decode_1.extractRevertData)(error) !== null || code === "CALL_EXCEPTION" || /revert/i.test(message)) {
        return new decode_1.EdmaRevertError(label, error);
    }
    return error;
}
/** Call a view (or simulate a transaction with `staticCall`); reverts are decoded. */
async function callView(contract, label, method, args) {
    try {
        return await contract.getFunction(method).staticCall(...args);
    }
    catch (error) {
        throw wrapError(`${label}.${method}`, error);
    }
}
/**
 * Send a transaction, wait as the write state says (default: mined, one confirmation), decode
 * its events; reverts are decoded. Also returns the receipt's raw logs (not part of `TxResult`).
 */
async function sendTxWithLogs(contract, label, method, args, book, write) {
    if (!canWrite(contract.runner)) {
        throw new Error(`${label}.${method} needs a signer: this client was built on a provider and is read-only`);
    }
    const options = write?.options ?? {};
    const overrides = overridesOf(write);
    let tx;
    let receipt;
    try {
        tx = await contract.getFunction(method).send(...args, ...(Object.keys(overrides).length ? [overrides] : []));
        // The nonce is taken once the transaction was accepted: the next write of this copy uses the next one.
        if (write && write.nextNonce !== undefined)
            write.nextNonce = tx.nonce + 1;
        receipt = await tx.wait(options.confirmations ?? 1, options.timeoutMs);
    }
    catch (error) {
        throw wrapError(`${label}.${method}`, error);
    }
    if (!receipt || receipt.status !== 1)
        throw new Error(`${label}.${method}: transaction ${tx.hash} failed`);
    const result = {
        txHash: tx.hash,
        blockNumber: receipt.blockNumber,
        blockHash: receipt.blockHash,
        events: (0, decode_1.decodeLogs)(receipt.logs, book),
        logs: receipt.logs,
    };
    if (options.finality && options.finality !== "mined") {
        const provider = contract.runner.provider;
        if (!provider)
            throw new Error("the runner has no provider");
        await waitForFinality(provider, result, options.finality, { pollIntervalMs: options.pollIntervalMs, timeoutMs: options.timeoutMs });
    }
    return result;
}
/** `sendTxWithLogs` without the raw logs. */
async function sendTx(contract, label, method, args, book, write) {
    const { logs: _logs, ...result } = await sendTxWithLogs(contract, label, method, args, book, write);
    return result;
}
/** Base of the single-contract clients. */
class ContractClient {
    constructor(contractName, address, runner) {
        /** addresses whose logs this client can attribute to a contract */
        this.book = {};
        this.contractName = contractName;
        this.address = ethers_1.ethers.getAddress(address);
        this.runner = runner;
        this.contract = contractOf(contractName, this.address, runner);
        this.book[this.address] = contractName;
    }
    /** True when this client can send transactions. */
    get canWrite() {
        return canWrite(this.runner);
    }
    /** The write options of this client (empty for a client not made by `withTxOptions`). */
    get txOptions() {
        return this.writeState?.options ?? {};
    }
    /**
     * A copy of this client whose writes use `options` (merged over this client's own): nonce,
     * gas limit, fees, confirmations, finality. This client is not changed. A `nonce` is used by
     * the copy's first transaction and counted up by each one after it.
     */
    withTxOptions(options) {
        return cloneWithWriteState(this, writeStateOf(this.writeState, options));
    }
    /** @internal a copy that shares an existing write state (and so its nonce counter) */
    withWriteState(state) {
        return cloneWithWriteState(this, state);
    }
    /** Timestamp of the latest block: the right `issuedAt` for a fresh attestation. */
    async latestBlockTimestamp() {
        return latestBlockTimestamp(this.runner);
    }
    /** Chain id of the network the runner is connected to. */
    async chainId() {
        return chainIdOf(this.runner);
    }
    view(method, ...args) {
        return callView(this.contract, this.contractName, method, args);
    }
    send(method, ...args) {
        return sendTx(this.contract, this.contractName, method, args, this.book, this.writeState);
    }
}
exports.ContractClient = ContractClient;
async function latestBlockTimestamp(runner) {
    const provider = runner.provider;
    if (!provider)
        throw new Error("the runner has no provider");
    const block = await provider.getBlock("latest");
    if (!block)
        throw new Error("cannot read the latest block");
    return block.timestamp;
}
async function chainIdOf(runner) {
    const provider = runner.provider;
    if (!provider)
        throw new Error("the runner has no provider");
    return (await provider.getNetwork()).chainId;
}
//# sourceMappingURL=base.js.map