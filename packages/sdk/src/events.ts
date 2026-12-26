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

import { ethers } from "ethers";
import { CONTRACT_NAMES, decodeLog, type AddressBook } from "./decode";
import { deploymentAddress } from "./deployment";
import { resolveBlockNumber } from "./base";
import type { DecodedEvent, DeploymentFile, Hex } from "./types";

/** Blocks per `eth_getLogs` call unless a scan says otherwise. */
export const DEFAULT_LOG_CHUNK_SIZE = 5_000;

/** A block range to scan. */
export interface LogRange {
  /** first block (default: the client's deployment block when known, else 0) */
  fromBlock?: ethers.BlockTag;
  /** last block (default "latest"); a named tag is resolved once, when the scan starts */
  toBlock?: ethers.BlockTag;
  /** blocks per `eth_getLogs` call (default DEFAULT_LOG_CHUNK_SIZE) */
  chunkSize?: number;
}

/** The address and topics of a log filter (the block range is given separately). */
export interface LogFilter {
  address?: string | string[];
  topics?: Array<string | string[] | null>;
}

/** One page of a scan: the logs of blocks `fromBlock`..`toBlock`. */
export interface LogPage {
  fromBlock: number;
  toBlock: number;
  logs: ethers.Log[];
}

/** True for the errors nodes and providers give for a range or a result set that is too large. */
function isRangeError(error: unknown): boolean {
  const text = [
    error instanceof Error ? error.message : String(error),
    JSON.stringify((error as { error?: unknown } | null)?.error ?? "") ?? "",
    JSON.stringify((error as { info?: unknown } | null)?.info ?? "") ?? "",
  ].join(" ");
  return /block range|range (is )?too (large|wide)|too many (blocks|results|logs)|exceed|limit|response size|query returned more than|max results|10000 results/i.test(text);
}

function checkChunkSize(chunkSize: number | undefined): number {
  const size = chunkSize ?? DEFAULT_LOG_CHUNK_SIZE;
  if (!Number.isSafeInteger(size) || size < 1) throw new Error("chunkSize must be a positive integer (blocks per eth_getLogs call)");
  return size;
}

/**
 * The logs matching `filter` in `fromBlock`..`toBlock`, page by page (one page per chunk of
 * blocks, in block order). A chunk the node refuses as too large is halved and retried; any
 * other error is thrown. Named tags are resolved to numbers once, before the first page.
 */
export async function* logPages(
  provider: ethers.Provider,
  filter: LogFilter,
  range: { fromBlock: ethers.BlockTag; toBlock?: ethers.BlockTag; chunkSize?: number }
): AsyncGenerator<LogPage> {
  let size = checkChunkSize(range.chunkSize);
  let from = await resolveBlockNumber(provider, range.fromBlock);
  const to = await resolveBlockNumber(provider, range.toBlock ?? "latest");
  while (from <= to) {
    const end = Math.min(to, from + size - 1);
    let logs: ethers.Log[];
    try {
      logs = await provider.getLogs({ ...filter, fromBlock: from, toBlock: end });
    } catch (error) {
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
export async function scanLogs(
  provider: ethers.Provider,
  filter: LogFilter,
  range: { fromBlock: ethers.BlockTag; toBlock?: ethers.BlockTag; chunkSize?: number }
): Promise<ethers.Log[]> {
  const out: ethers.Log[] = [];
  for await (const page of logPages(provider, filter, range)) out.push(...page.logs);
  return out;
}

/**
 * The arguments of the scan methods that took `(fromBlock, toBlock)`: either those two
 * positionally, or a `LogRange` as the first argument. `defaultFrom` fills a missing start.
 */
export function rangeOf(
  first: ethers.BlockTag | LogRange | undefined,
  toBlock: ethers.BlockTag | undefined,
  defaultFrom: number | undefined
): { fromBlock: ethers.BlockTag; toBlock: ethers.BlockTag; chunkSize?: number } {
  if (first !== null && typeof first === "object") {
    const r = first as LogRange;
    return { fromBlock: r.fromBlock ?? defaultFrom ?? 0, toBlock: r.toBlock ?? toBlock ?? "latest", chunkSize: r.chunkSize };
  }
  return { fromBlock: first ?? defaultFrom ?? 0, toBlock: toBlock ?? "latest" };
}

// ─── The indexer ──────────────────────────────────────────────────────────────

/** A decoded event with where it was emitted. */
export interface IndexedEvent extends DecodedEvent {
  blockNumber: number;
  blockHash: Hex;
  txHash: Hex;
}

/** A block the indexer has processed up to and including. */
export interface BlockRef {
  blockNumber: number;
  blockHash: Hex;
}

/**
 * Where an indexer stands: the last block processed (inclusive) and the checkpoints before it,
 * newest last (to find a valid one after a reorganisation). Plain JSON.
 */
export interface IndexerCheckpoint extends BlockRef {
  history?: BlockRef[];
}

/** What `EventIndexer.poll` found when its checkpoint was no longer on the chain. */
export interface ReorgReport {
  /** the checkpoint the poll was given */
  checkpoint: BlockRef;
  /** the hash now at that height; null when the node has no block there */
  actualHash: Hex | null;
  /**
   * the newest earlier checkpoint that is still on the chain: drop everything derived from
   * blocks after `rewindTo.blockNumber` and poll again from it. Null when none is: start over.
   */
  rewindTo: IndexerCheckpoint | null;
}

/** The result of one `EventIndexer.poll`. */
export interface IndexerPoll {
  /** decoded events of blocks `fromBlock`..`toBlock`, in chain order; empty on a reorganisation */
  events: IndexedEvent[];
  fromBlock: number;
  /** last block read; `toBlock < fromBlock` when there was nothing new */
  toBlock: number;
  /**
   * the checkpoint to store with the effects of `events` and pass to the next poll; on a
   * reorganisation `reorg.rewindTo` (null: start from scratch)
   */
  checkpoint: IndexerCheckpoint | null;
  /** set when the given checkpoint was reorganised away; nothing else was read */
  reorg: ReorgReport | null;
  /** true when `toBlock` is the target head (nothing more to read right now) */
  caughtUp: boolean;
}

/** Which head an indexer reads up to. */
export type IndexerHead = "latest" | "safe" | "finalized";

export interface EventIndexerOptions {
  /** the contracts to read: address → Solidity name (e.g. `{ [settlement]: "TradeSettlement" }`) */
  contracts: AddressBook;
  /** keep only these event names (default: every event of the contracts) */
  events?: readonly string[];
  /** first block of a fresh index, when `poll` gets no checkpoint (default 0) */
  fromBlock?: number;
  /**
   * the head to read up to (default "safe"). "latest" is the sequencer's unsafe head on an OP
   * Stack chain; "safe" is derived from batches posted to L1; "finalized" from final L1 data
   */
  head?: IndexerHead;
  /** blocks to stay behind that head (default 0) */
  confirmations?: number;
  /** blocks per `eth_getLogs` call (default DEFAULT_LOG_CHUNK_SIZE) */
  chunkSize?: number;
  /** at most this many blocks per poll (default 100 000); a poll that stops early has `caughtUp: false` */
  maxBlocksPerPoll?: number;
  /** earlier checkpoints kept for finding a rewind point (default 32) */
  historySize?: number;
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
export class EventIndexer {
  readonly provider: ethers.Provider;
  readonly contracts: AddressBook;
  readonly options: Required<Omit<EventIndexerOptions, "contracts" | "events">> & { events: readonly string[] | null };

  constructor(provider: ethers.Provider, options: EventIndexerOptions) {
    if (!provider || typeof (provider as ethers.Provider).getLogs !== "function") {
      throw new Error("EventIndexer needs a provider");
    }
    const contracts: AddressBook = {};
    for (const [address, name] of Object.entries(options.contracts ?? {})) {
      if (!CONTRACT_NAMES.includes(name)) throw new Error(`EventIndexer: unknown contract "${name}" (known: ${CONTRACT_NAMES.join(", ")})`);
      contracts[ethers.getAddress(address)] = name;
    }
    if (Object.keys(contracts).length === 0) throw new Error("EventIndexer: give at least one contract to read");
    const head = options.head ?? "safe";
    if (!["latest", "safe", "finalized"].includes(head)) throw new Error(`EventIndexer: head must be "latest", "safe" or "finalized"`);
    const int = (name: string, v: number | undefined, d: number, min: number) => {
      const x = v ?? d;
      if (!Number.isSafeInteger(x) || x < min) throw new Error(`EventIndexer: ${name} must be an integer >= ${min}`);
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
      maxBlocksPerPoll: int("maxBlocksPerPoll", options.maxBlocksPerPoll, 100_000, 1),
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
  static fromDeployment(
    deployment: DeploymentFile,
    provider: ethers.Provider,
    options: Omit<EventIndexerOptions, "contracts"> & { contracts?: readonly string[] } = {}
  ): EventIndexer {
    const names =
      options.contracts ?? Object.keys(deployment?.contracts ?? {}).filter((n) => CONTRACT_NAMES.includes(n));
    const contracts: AddressBook = {};
    for (const name of names) contracts[deploymentAddress(deployment, [`contracts.${name}`], name)] = name;
    const fromBlock = options.fromBlock ?? (typeof deployment.blockNumber === "number" ? deployment.blockNumber : 0);
    return new EventIndexer(provider, { ...options, contracts, fromBlock });
  }

  /**
   * The decoded events of `fromBlock`..`toBlock` (defaults: the indexer's `fromBlock`, "latest"),
   * one page at a time. No checkpoint and no reorganisation check: for a one-off scan.
   */
  async *events(range: LogRange = {}): AsyncGenerator<IndexedEvent> {
    for await (const page of logPages(this.provider, { address: Object.keys(this.contracts) }, {
      fromBlock: range.fromBlock ?? this.options.fromBlock,
      toBlock: range.toBlock ?? "latest",
      chunkSize: range.chunkSize ?? this.options.chunkSize,
    })) {
      for (const e of this.decode(page.logs)) yield e;
    }
  }

  /** `events(range)` collected into a list. */
  async scan(range: LogRange = {}): Promise<IndexedEvent[]> {
    const out: IndexedEvent[] = [];
    for await (const e of this.events(range)) out.push(e);
    return out;
  }

  /**
   * Read the events after `checkpoint` (from the indexer's `fromBlock` when it is null) up to the
   * head minus `confirmations`, at most `maxBlocksPerPoll` blocks. First checks that the
   * checkpoint's block still has its hash; if not, nothing is read and `reorg` says where to
   * rewind to. The range read is pinned by the hash of its last block, read before and after the
   * scan: if it changed during the scan, the poll is retried (up to three times).
   */
  async poll(checkpoint?: IndexerCheckpoint | null): Promise<IndexerPoll> {
    if (checkpoint) {
      const reorg = await this.checkReorg(checkpoint);
      if (reorg) {
        const from = (reorg.rewindTo?.blockNumber ?? this.options.fromBlock - 1) + 1;
        return { events: [], fromBlock: from, toBlock: from - 1, checkpoint: reorg.rewindTo, reorg, caughtUp: false };
      }
    }
    const start = checkpoint ? checkpoint.blockNumber + 1 : this.options.fromBlock;
    for (let attempt = 0; ; attempt++) {
      const head = await this.provider.getBlock(this.options.head);
      if (!head) throw new Error(`the node does not serve a "${this.options.head}" block`);
      const target = head.number - this.options.confirmations;
      if (target < start) {
        return { events: [], fromBlock: start, toBlock: start - 1, checkpoint: checkpoint ?? null, reorg: null, caughtUp: true };
      }
      const end = Math.min(target, start + this.options.maxBlocksPerPoll - 1);
      const before = await this.provider.getBlock(end);
      if (!before || !before.hash) throw new Error(`cannot read block ${end}`);
      const logs = await scanLogs(this.provider, { address: Object.keys(this.contracts) }, {
        fromBlock: start,
        toBlock: end,
        chunkSize: this.options.chunkSize,
      });
      const after = await this.provider.getBlock(end);
      const stable = after && after.hash === before.hash && logs.every((l) => l.blockNumber !== end || l.blockHash === before.hash);
      if (!stable) {
        if (attempt < 2) continue;
        throw new Error(`block ${end} changed three times while it was read: the chain is reorganising, poll again later`);
      }
      const keep = this.options.historySize;
      const history =
        checkpoint && keep > 0
          ? [...(checkpoint.history ?? []), { blockNumber: checkpoint.blockNumber, blockHash: checkpoint.blockHash }].slice(-keep)
          : [];
      return {
        events: this.decode(logs),
        fromBlock: start,
        toBlock: end,
        checkpoint: { blockNumber: end, blockHash: before.hash as Hex, history },
        reorg: null,
        caughtUp: end === target,
      };
    }
  }

  private async checkReorg(checkpoint: IndexerCheckpoint): Promise<ReorgReport | null> {
    if (!Number.isSafeInteger(checkpoint.blockNumber) || !ethers.isHexString(checkpoint.blockHash, 32)) {
      throw new Error("EventIndexer.poll: the checkpoint needs a blockNumber and a blockHash");
    }
    const block = await this.provider.getBlock(checkpoint.blockNumber);
    if (block && block.hash === checkpoint.blockHash) return null;
    const history = checkpoint.history ?? [];
    let rewindTo: IndexerCheckpoint | null = null;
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
      actualHash: block ? (block.hash as Hex) : null,
      rewindTo,
    };
  }

  private decode(logs: readonly ethers.Log[]): IndexedEvent[] {
    const out: IndexedEvent[] = [];
    const wanted = this.options.events;
    for (const log of logs) {
      const e = decodeLog(log, this.contracts);
      if (!e || (wanted && !wanted.includes(e.name))) continue;
      out.push({ ...e, blockNumber: log.blockNumber, blockHash: log.blockHash as Hex, txHash: log.transactionHash as Hex });
    }
    return out;
  }
}
