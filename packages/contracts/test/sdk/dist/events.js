"use strict";
// ── Reading events: paginated log scans and an incremental indexer ─────────────
// Nodes and RPC providers limit `eth_getLogs` (a block range, a number of results). Every scan
// of the SDK goes through `scanLogs`, which reads in chunks of `chunkSize` blocks (default
// DEFAULT_LOG_CHUNK_SIZE) and halves a chunk the node refuses as too large.
//
// `EventIndexer` is what an ERP or a back office runs in a loop: it reads the decoded events of
// the EDMA contracts from its last checkpoint up to a head it trusts ("safe" by default: on an
// OP Stack chain, blocks derived from batches posted to L1), and checks on every poll that the
// block of its checkpoint is still on the chain. When it is not, it reports the reorganisation
// and the last checkpoint that is still valid, so the caller can drop what it derived from the
// blocks after it. The checkpoint is plain JSON: store it in the same database transaction as
// the effects of the events.
Object.defineProperty(exports, "__esModule", { value: true });
exports.EventIndexer = exports.DEFAULT_LOG_CHUNK_SIZE = void 0;
exports.logPages = logPages;
exports.scanLogs = scanLogs;
exports.rangeOf = rangeOf;
const ethers_1 = require("ethers");
const decode_1 = require("./decode");
const deployment_1 = require("./deployment");
const base_1 = require("./base");
/** Blocks per `eth_getLogs` call unless a scan says otherwise. */
exports.DEFAULT_LOG_CHUNK_SIZE = 5000;
/** True for the errors nodes and providers give for a range or a result set that is too large. */
function isRangeError(error) {
    const text = [
        error instanceof Error ? error.message : String(error),
        JSON.stringify(error?.error ?? "") ?? "",
        JSON.stringify(error?.info ?? "") ?? "",
    ].join(" ");
    return /block range|range (is )?too (large|wide)|too many (blocks|results|logs)|exceed|limit|response size|query returned more than|max results|10000 results/i.test(text);
}
function checkChunkSize(chunkSize) {
    const size = chunkSize ?? exports.DEFAULT_LOG_CHUNK_SIZE;
    if (!Number.isSafeInteger(size) || size < 1)
        throw new Error("chunkSize must be a positive integer (blocks per eth_getLogs call)");
    return size;
}
/**
 * The logs matching `filter` in `fromBlock`..`toBlock`, page by page (one page per chunk of
 * blocks, in block order). A chunk the node refuses as too large is halved and retried; any
 * other error is thrown. Named tags are resolved to numbers once, before the first page.
 */
async function* logPages(provider, filter, range) {
    let size = checkChunkSize(range.chunkSize);
    let from = await (0, base_1.resolveBlockNumber)(provider, range.fromBlock);
    const to = await (0, base_1.resolveBlockNumber)(provider, range.toBlock ?? "latest");
    while (from <= to) {
        const end = Math.min(to, from + size - 1);
        let logs;
        try {
            logs = await provider.getLogs({ ...filter, fromBlock: from, toBlock: end });
        }
        catch (error) {
            if (size > 1 && isRangeError(error)) {
                size = Math.max(1, Math.floor(size / 2));
                continue;
            }
            throw error;
        }
        yield { fromBlock: from, toBlock: end, logs };
        from = end + 1;
    }
}
/** Every log of `logPages`, in one list. */
async function scanLogs(provider, filter, range) {
    const out = [];
    for await (const page of logPages(provider, filter, range))
        out.push(...page.logs);
    return out;
}
/**
 * The arguments of the scan methods that took `(fromBlock, toBlock)`: either those two
 * positionally, or a `LogRange` as the first argument. `defaultFrom` fills a missing start.
 */
function rangeOf(first, toBlock, defaultFrom) {
    if (first !== null && typeof first === "object") {
        const r = first;
        return { fromBlock: r.fromBlock ?? defaultFrom ?? 0, toBlock: r.toBlock ?? toBlock ?? "latest", chunkSize: r.chunkSize };
    }
    return { fromBlock: first ?? defaultFrom ?? 0, toBlock: toBlock ?? "latest" };
}
/**
 * Reads the decoded events of the EDMA contracts incrementally, with reorganisation detection.
 *
 *   const indexer = EventIndexer.fromDeployment(deployment, provider, { contracts: ["TradeSettlement"] });
 *   let checkpoint = await db.loadCheckpoint();            // null the first time
 *   for (;;) {
 *     const r = await indexer.poll(checkpoint);
 *     if (r.reorg) { await db.dropAfter(r.reorg.rewindTo?.blockNumber ?? -1); }
 *     else await db.apply(r.events);                       // same database transaction as:
 *     checkpoint = r.checkpoint; await db.saveCheckpoint(checkpoint);
 *     if (r.caughtUp) await sleep(2000);
 *   }
 */
class EventIndexer {
    constructor(provider, options) {
        if (!provider || typeof provider.getLogs !== "function") {
            throw new Error("EventIndexer needs a provider");
        }
        const contracts = {};
        for (const [address, name] of Object.entries(options.contracts ?? {})) {
            if (!decode_1.CONTRACT_NAMES.includes(name))
                throw new Error(`EventIndexer: unknown contract "${name}" (known: ${decode_1.CONTRACT_NAMES.join(", ")})`);
            contracts[ethers_1.ethers.getAddress(address)] = name;
        }
        if (Object.keys(contracts).length === 0)
            throw new Error("EventIndexer: give at least one contract to read");
        const head = options.head ?? "safe";
        if (!["latest", "safe", "finalized"].includes(head))
            throw new Error(`EventIndexer: head must be "latest", "safe" or "finalized"`);
        const int = (name, v, d, min) => {
            const x = v ?? d;
            if (!Number.isSafeInteger(x) || x < min)
                throw new Error(`EventIndexer: ${name} must be an integer >= ${min}`);
            return x;
        };
        this.provider = provider;
        this.contracts = contracts;
        this.options = {
            events: options.events ? [...options.events] : null,
            fromBlock: int("fromBlock", options.fromBlock, 0, 0),
            head,
            confirmations: int("confirmations", options.confirmations, 0, 0),
            chunkSize: checkChunkSize(options.chunkSize),
            maxBlocksPerPoll: int("maxBlocksPerPoll", options.maxBlocksPerPoll, 100000, 1),
            historySize: int("historySize", options.historySize, 32, 0),
        };
    }
    /**
     * An indexer over contracts of an address file, by name (default: every contract of
     * `deployment.contracts` the SDK has an ABI for). `fromBlock` defaults to the file's
     * `blockNumber`, the latest block when the deploy script finished: every order, settlement,
     * export or meter reading comes after it. The events the deployment itself emitted (role
     * grants, schemas, participants admitted) are before it; give `fromBlock: 0` to read those.
     */
    static fromDeployment(deployment, provider, options = {}) {
        const names = options.contracts ?? Object.keys(deployment?.contracts ?? {}).filter((n) => decode_1.CONTRACT_NAMES.includes(n));
        const contracts = {};
        for (const name of names)
            contracts[(0, deployment_1.deploymentAddress)(deployment, [`contracts.${name}`], name)] = name;
        const fromBlock = options.fromBlock ?? (typeof deployment.blockNumber === "number" ? deployment.blockNumber : 0);
        return new EventIndexer(provider, { ...options, contracts, fromBlock });
    }
    /**
     * The decoded events of `fromBlock`..`toBlock` (defaults: the indexer's `fromBlock`, "latest"),
     * one page at a time. No checkpoint and no reorganisation check: for a one-off scan.
     */
    async *events(range = {}) {
        for await (const page of logPages(this.provider, { address: Object.keys(this.contracts) }, {
            fromBlock: range.fromBlock ?? this.options.fromBlock,
            toBlock: range.toBlock ?? "latest",
            chunkSize: range.chunkSize ?? this.options.chunkSize,
        })) {
            for (const e of this.decode(page.logs))
                yield e;
        }
    }
    /** `events(range)` collected into a list. */
    async scan(range = {}) {
        const out = [];
        for await (const e of this.events(range))
            out.push(e);
        return out;
    }
    /**
     * Read the events after `checkpoint` (from the indexer's `fromBlock` when it is null) up to the
     * head minus `confirmations`, at most `maxBlocksPerPoll` blocks. First checks that the
     * checkpoint's block still has its hash; if not, nothing is read and `reorg` says where to
     * rewind to. The range read is pinned by the hash of its last block, read before and after the
     * scan: if it changed during the scan, the poll is retried (up to three times).
     */
    async poll(checkpoint) {
        if (checkpoint) {
            const reorg = await this.checkReorg(checkpoint);
            if (reorg) {
                const from = (reorg.rewindTo?.blockNumber ?? this.options.fromBlock - 1) + 1;
                return { events: [], fromBlock: from, toBlock: from - 1, checkpoint: reorg.rewindTo, reorg, caughtUp: false };
            }
        }
        const start = checkpoint ? checkpoint.blockNumber + 1 : this.options.fromBlock;
        for (let attempt = 0;; attempt++) {
            const head = await this.provider.getBlock(this.options.head);
            if (!head)
                throw new Error(`the node does not serve a "${this.options.head}" block`);
            const target = head.number - this.options.confirmations;
            if (target < start) {
                return { events: [], fromBlock: start, toBlock: start - 1, checkpoint: checkpoint ?? null, reorg: null, caughtUp: true };
            }
            const end = Math.min(target, start + this.options.maxBlocksPerPoll - 1);
            const before = await this.provider.getBlock(end);
            if (!before || !before.hash)
                throw new Error(`cannot read block ${end}`);
            const logs = await scanLogs(this.provider, { address: Object.keys(this.contracts) }, {
                fromBlock: start,
                toBlock: end,
                chunkSize: this.options.chunkSize,
            });
            const after = await this.provider.getBlock(end);
            const stable = after && after.hash === before.hash && logs.every((l) => l.blockNumber !== end || l.blockHash === before.hash);
            if (!stable) {
                if (attempt < 2)
                    continue;
                throw new Error(`block ${end} changed three times while it was read: the chain is reorganising, poll again later`);
            }
            const keep = this.options.historySize;
            const history = checkpoint && keep > 0
                ? [...(checkpoint.history ?? []), { blockNumber: checkpoint.blockNumber, blockHash: checkpoint.blockHash }].slice(-keep)
                : [];
            return {
                events: this.decode(logs),
                fromBlock: start,
                toBlock: end,
                checkpoint: { blockNumber: end, blockHash: before.hash, history },
                reorg: null,
                caughtUp: end === target,
            };
        }
    }
    async checkReorg(checkpoint) {
        if (!Number.isSafeInteger(checkpoint.blockNumber) || !ethers_1.ethers.isHexString(checkpoint.blockHash, 32)) {
            throw new Error("EventIndexer.poll: the checkpoint needs a blockNumber and a blockHash");
        }
        const block = await this.provider.getBlock(checkpoint.blockNumber);
        if (block && block.hash === checkpoint.blockHash)
            return null;
        const history = checkpoint.history ?? [];
        let rewindTo = null;
        for (let i = history.length - 1; i >= 0; i--) {
            const ref = history[i];
            const b = await this.provider.getBlock(ref.blockNumber);
            if (b && b.hash === ref.blockHash) {
                rewindTo = { blockNumber: ref.blockNumber, blockHash: ref.blockHash, history: history.slice(0, i) };
                break;
            }
        }
        return {
            checkpoint: { blockNumber: checkpoint.blockNumber, blockHash: checkpoint.blockHash },
            actualHash: block ? block.hash : null,
            rewindTo,
        };
    }
    decode(logs) {
        const out = [];
        const wanted = this.options.events;
        for (const log of logs) {
            const e = (0, decode_1.decodeLog)(log, this.contracts);
            if (!e || (wanted && !wanted.includes(e.name)))
                continue;
            out.push({ ...e, blockNumber: log.blockNumber, blockHash: log.blockHash, txHash: log.transactionHash });
        }
        return out;
    }
}
exports.EventIndexer = EventIndexer;
//# sourceMappingURL=events.js.map