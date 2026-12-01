"use strict";
// ── Shared plumbing of the clients ─────────────────────────────────────────────
// One contract, one runner. A client built on a Provider is read-only; built on a Signer it can
// also send transactions. Every write waits until its transaction is mined and returns the
// decoded events; every revert, of a read or a write, is thrown as an `EdmaRevertError` that
// names the custom error and its arguments.
Object.defineProperty(exports, "__esModule", { value: true });
exports.ContractClient = void 0;
exports.contractOf = contractOf;
exports.canWrite = canWrite;
exports.wrapError = wrapError;
exports.callView = callView;
exports.sendTx = sendTx;
exports.latestBlockTimestamp = latestBlockTimestamp;
exports.chainIdOf = chainIdOf;
const ethers_1 = require("ethers");
const abis_1 = require("./abis");
const opstack_1 = require("./opstack");
const decode_1 = require("./decode");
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
/** Send a transaction, wait until it is mined, decode its events; reverts are decoded. */
async function sendTx(contract, label, method, args, book) {
    if (!canWrite(contract.runner)) {
        throw new Error(`${label}.${method} needs a signer: this client was built on a provider and is read-only`);
    }
    let tx;
    let receipt;
    try {
        tx = await contract.getFunction(method).send(...args);
        receipt = await tx.wait();
    }
    catch (error) {
        throw wrapError(`${label}.${method}`, error);
    }
    if (!receipt || receipt.status !== 1)
        throw new Error(`${label}.${method}: transaction ${tx.hash} failed`);
    return { txHash: tx.hash, blockNumber: receipt.blockNumber, events: (0, decode_1.decodeLogs)(receipt.logs, book) };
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
        return sendTx(this.contract, this.contractName, method, args, this.book);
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