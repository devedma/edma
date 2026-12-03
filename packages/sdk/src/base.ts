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

import { ethers } from "ethers";
import { ABIS } from "./abis";
import { OP_STACK_ABIS } from "./opstack";
import { EdmaRevertError, decodeLogs, extractRevertData, type AddressBook } from "./decode";
import type { Hex, TxResult } from "./types";

// `lib` is ES2020 without DOM or Node types: the one timer the SDK uses, declared here.
declare function setTimeout(callback: () => void, ms: number): unknown;

/** A Provider (read-only) or a Signer connected to a provider. */
export type Runner = ethers.Provider | ethers.Signer;

// ─── Write options ────────────────────────────────────────────────────────────

/**
 * Transaction fields a write may set instead of letting the signer fill them. All optional.
 * No EDMA contract function is payable, so there is no `value`.
 */
export interface TxOverrides {
  /** the nonce of the (first) transaction; a method that sends several uses consecutive nonces */
  nonce?: number;
  gasLimit?: bigint | number;
  /** legacy pricing; not together with `maxFeePerGas` / `maxPriorityFeePerGas` */
  gasPrice?: bigint | number;
  /** EIP-1559 pricing */
  maxFeePerGas?: bigint | number;
  maxPriorityFeePerGas?: bigint | number;
}

/**
 * How far a write waits before it returns.
 *   "mined"      (default) the transaction is in a block of the head the node serves. On an OP
 *                Stack chain that is the sequencer's UNSAFE head: the block is not yet derived
 *                from data posted to L1 and can still be reorganised away.
 *   "safe"       the block is at or below the node's `safe` head: derived from batch data
 *                posted to L1 (what to wait for before acting off-chain on the result).
 *   "finalized"  the block is at or below the `finalized` head: derived from L1 data that is
 *                itself final on L1 (about two L1 epochs after posting, roughly 13 minutes on
 *                Ethereum; seconds on a devnet).
 */
export type Finality = "mined" | "safe" | "finalized";

/** The wait policy of a write. */
export interface WaitPolicy {
  /** blocks on top of the inclusion block before "mined" counts (default 1 = the block itself) */
  confirmations?: number;
  /** milliseconds; for the wait for mining and, separately, for the wait for `finality` (default: none) */
  timeoutMs?: number;
  /** default "mined" */
  finality?: Finality;
  /** milliseconds between two reads of the safe/finalized head (default 2000) */
  pollIntervalMs?: number;
}

/** What `withTxOptions` accepts: transaction fields and the wait policy. */
export interface WriteOptions extends TxOverrides, WaitPolicy {}

/** @internal the write options of a client copy, with the nonce of its next transaction */
export interface WriteState {
  options: WriteOptions;
  nextNonce?: number;
}

const FINALITIES: readonly string[] = ["mined", "safe", "finalized"];

function nonNegative(name: string, v: unknown): void {
  if (v === undefined) return;
  const ok =
    (typeof v === "bigint" && v >= 0n) || (typeof v === "number" && Number.isSafeInteger(v) && v >= 0);
  if (!ok) throw new Error(`write options: ${name} must be a non-negative integer (number or bigint)`);
}

/** Check write options; throws a plain Error naming the bad field. Returns them unchanged. */
export function checkWriteOptions(options: WriteOptions): WriteOptions {
  if (!options || typeof options !== "object") throw new Error("write options must be an object");
  if (options.nonce !== undefined && !(Number.isSafeInteger(options.nonce) && options.nonce >= 0)) {
    throw new Error("write options: nonce must be a non-negative integer");
  }
  for (const k of ["gasLimit", "gasPrice", "maxFeePerGas", "maxPriorityFeePerGas"] as const) nonNegative(k, options[k]);
  if (options.gasPrice !== undefined && (options.maxFeePerGas !== undefined || options.maxPriorityFeePerGas !== undefined)) {
    throw new Error("write options: gasPrice (legacy) cannot be combined with maxFeePerGas / maxPriorityFeePerGas (EIP-1559)");
  }
  if (options.confirmations !== undefined && !(Number.isSafeInteger(options.confirmations) && options.confirmations >= 1)) {
    throw new Error("write options: confirmations must be an integer >= 1");
  }
  for (const k of ["timeoutMs", "pollIntervalMs"] as const) {
    const v = options[k];
    if (v !== undefined && !(typeof v === "number" && Number.isFinite(v) && v > 0)) {
      throw new Error(`write options: ${k} must be a positive number of milliseconds`);
    }
  }
  if (options.finality !== undefined && !FINALITIES.includes(options.finality)) {
    throw new Error(`write options: finality must be one of ${FINALITIES.join(", ")}`);
  }
  if ((options as { value?: unknown }).value !== undefined) {
    throw new Error("write options: value is not supported (no EDMA contract function is payable)");
  }
  return options;
}

/** @internal A new write state from options merged over a previous one. */
export function writeStateOf(previous: WriteState | undefined, options: WriteOptions): WriteState {
  const merged = checkWriteOptions({ ...(previous?.options ?? {}), ...options });
  return { options: merged, nextNonce: merged.nonce };
}

/**
 * @internal A shallow copy of a client (same prototype, same fields) with `writeState` set. The
 * clients it holds (`EdmaClient.pov`, `.settlementRoles`, `BurnReserveClient.roles`, …) are
 * copied the same way and share the state, so one nonce counter serves them all.
 */
export function cloneWithWriteState<T extends object>(client: T, state: WriteState): T {
  const copy = Object.create(Object.getPrototypeOf(client)) as T;
  Object.assign(copy, client);
  const fields = copy as unknown as { [key: string]: unknown };
  for (const key of Object.keys(fields)) {
    const value = fields[key] as { withWriteState?: unknown } | null;
    if (value && typeof value === "object" && typeof value.withWriteState === "function") {
      fields[key] = (value.withWriteState as (s: WriteState) => unknown).call(value, state);
    }
  }
  fields.writeState = state;
  return copy;
}

function overridesOf(state: WriteState | undefined): ethers.Overrides {
  const o: ethers.Overrides = {};
  if (!state) return o;
  const { gasLimit, gasPrice, maxFeePerGas, maxPriorityFeePerGas } = state.options;
  if (state.nextNonce !== undefined) o.nonce = state.nextNonce;
  if (gasLimit !== undefined) o.gasLimit = gasLimit;
  if (gasPrice !== undefined) o.gasPrice = gasPrice;
  if (maxFeePerGas !== undefined) o.maxFeePerGas = maxFeePerGas;
  if (maxPriorityFeePerGas !== undefined) o.maxPriorityFeePerGas = maxPriorityFeePerGas;
  return o;
}

// ─── Finality ─────────────────────────────────────────────────────────────────

/** A mined transaction (any `TxResult` is one): where it was included. */
export interface MinedRef {
  blockNumber: number;
  blockHash: Hex;
  txHash?: Hex;
}

/** What `waitForFinality` returns once the block is covered by the head asked for. */
export interface FinalityReached {
  finality: "safe" | "finalized" | "latest";
  blockNumber: number;
  blockHash: Hex;
  /** number of the safe / finalized head when it was seen covering the block */
  headNumber: number;
}

/**
 * Thrown when the block a transaction was mined in is no longer on the chain: the unsafe head
 * was reorganised. `reincludedIn` is where the transaction is now, if the node has it in
 * another block (its events may differ: read them again); null when it is not included at all.
 */
export class TransactionReorgedError extends Error {
  readonly txHash?: Hex;
  readonly blockNumber: number;
  readonly expectedBlockHash: Hex;
  /** the hash now at `blockNumber`; null when the node has no block at that height */
  readonly actualBlockHash: Hex | null;
  readonly reincludedIn: { blockNumber: number; blockHash: Hex } | null;
  constructor(mined: MinedRef, actual: Hex | null, reincludedIn: { blockNumber: number; blockHash: Hex } | null) {
    super(
      `block ${mined.blockNumber} (${mined.blockHash}) is no longer on the chain` +
        (mined.txHash ? `: transaction ${mined.txHash} ` + (reincludedIn ? `is now in block ${reincludedIn.blockNumber}` : "is not included any more") : "")
    );
    this.name = "TransactionReorgedError";
    this.txHash = mined.txHash;
    this.blockNumber = mined.blockNumber;
    this.expectedBlockHash = mined.blockHash;
    this.actualBlockHash = actual;
    this.reincludedIn = reincludedIn;
  }
}

/** Thrown when the safe / finalized head did not reach the block in time. Nothing is wrong yet. */
export class FinalityTimeoutError extends Error {
  readonly finality: string;
  readonly blockNumber: number;
  readonly headNumber: number | null;
  constructor(finality: string, blockNumber: number, headNumber: number | null, timeoutMs: number) {
    super(`the ${finality} head (${headNumber ?? "unknown"}) did not reach block ${blockNumber} within ${timeoutMs} ms`);
    this.name = "FinalityTimeoutError";
    this.finality = finality;
    this.blockNumber = blockNumber;
    this.headNumber = headNumber;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function reorgError(provider: ethers.Provider, mined: MinedRef, actual: Hex | null): Promise<TransactionReorgedError> {
  let reincluded: { blockNumber: number; blockHash: Hex } | null = null;
  if (mined.txHash) {
    const r = await provider.getTransactionReceipt(mined.txHash).catch(() => null);
    if (r && r.blockHash !== mined.blockHash) reincluded = { blockNumber: r.blockNumber, blockHash: r.blockHash as Hex };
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
export async function waitForFinality(
  provider: ethers.Provider,
  mined: MinedRef,
  finality: "safe" | "finalized" | "latest" = "safe",
  options: { pollIntervalMs?: number; timeoutMs?: number } = {}
): Promise<FinalityReached> {
  if (!["safe", "finalized", "latest"].includes(finality)) throw new Error(`waitForFinality: unknown finality "${finality}"`);
  if (!Number.isSafeInteger(mined.blockNumber) || !ethers.isHexString(mined.blockHash, 32)) {
    throw new Error("waitForFinality: give the blockNumber and blockHash of the mined transaction");
  }
  const poll = options.pollIntervalMs ?? 2000;
  const deadline = options.timeoutMs === undefined ? Infinity : Date.now() + options.timeoutMs;
  let headNumber: number | null = null;
  for (;;) {
    const head = await provider.getBlock(finality);
    if (!head) throw new Error(`the node does not serve a "${finality}" block`);
    headNumber = head.number;
    const at = await provider.getBlock(mined.blockNumber);
    const actual = at ? (at.hash as Hex) : null;
    if (at && actual !== mined.blockHash) throw await reorgError(provider, mined, actual);
    if (at && head.number >= mined.blockNumber) {
      return { finality, blockNumber: mined.blockNumber, blockHash: mined.blockHash, headNumber };
    }
    if (!at && head.number >= mined.blockNumber) throw await reorgError(provider, mined, null);
    if (Date.now() + poll > deadline) throw new FinalityTimeoutError(finality, mined.blockNumber, headNumber, options.timeoutMs!);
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
export async function resolveBlockNumber(provider: ethers.Provider, tag: ethers.BlockTag | bigint): Promise<number> {
  if (typeof tag === "number") {
    if (!Number.isSafeInteger(tag) || tag < 0) throw new Error(`not a block number: ${tag}`);
    return tag;
  }
  if (typeof tag === "bigint") {
    if (tag < 0n || tag > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`not a block number: ${tag}`);
    return Number(tag);
  }
  if (typeof tag === "string") {
    if (/^0x[0-9a-fA-F]+$/.test(tag)) return resolveBlockNumber(provider, BigInt(tag));
    if (/^[0-9]+$/.test(tag)) return resolveBlockNumber(provider, BigInt(tag));
    if (NAMED_TAGS.includes(tag)) {
      if (tag === "earliest") return 0;
      // the block being built: the next number (some nodes serve a pending block without one)
      if (tag === "pending") return (await provider.getBlockNumber()) + 1;
      const block = await provider.getBlock(tag);
      if (!block) throw new Error(`the node does not serve a "${tag}" block`);
      return block.number;
    }
  }
  throw new Error(`not a block tag: ${String(tag)} (a number, a bigint, a hex string, or one of ${NAMED_TAGS.join(", ")})`);
}

// ─── Contracts, reads, writes ─────────────────────────────────────────────────

/** An ethers Contract for one of the EDMA contracts (or an OP Stack one of `OP_STACK_ABIS`), by name. */
export function contractOf(name: string, address: Hex, runner: Runner): ethers.Contract {
  const abi = ABIS[name] ?? OP_STACK_ABIS[name];
  if (!abi) throw new Error(`unknown contract "${name}"`);
  return new ethers.Contract(ethers.getAddress(address), abi as string[], runner);
}

/** True when the runner can send transactions. */
export function canWrite(runner: Runner): boolean {
  return typeof (runner as ethers.Signer).sendTransaction === "function";
}

/** A revert becomes an EdmaRevertError; anything else (network, bad argument) is left as it is. */
export function wrapError(label: string, error: unknown): unknown {
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : "";
  if (extractRevertData(error) !== null || code === "CALL_EXCEPTION" || /revert/i.test(message)) {
    return new EdmaRevertError(label, error);
  }
  return error;
}

/** Call a view (or simulate a transaction with `staticCall`); reverts are decoded. */
export async function callView(
  contract: ethers.Contract,
  label: string,
  method: string,
  args: readonly unknown[]
): Promise<any> {
  try {
    return await contract.getFunction(method).staticCall(...args);
  } catch (error) {
    throw wrapError(`${label}.${method}`, error);
  }
}

/**
 * Send a transaction, wait as the write state says (default: mined, one confirmation), decode
 * its events; reverts are decoded. Also returns the receipt's raw logs (not part of `TxResult`).
 */
export async function sendTxWithLogs(
  contract: ethers.Contract,
  label: string,
  method: string,
  args: readonly unknown[],
  book?: AddressBook,
  write?: WriteState
): Promise<TxResult & { logs: readonly ethers.Log[] }> {
  if (!canWrite(contract.runner as Runner)) {
    throw new Error(`${label}.${method} needs a signer: this client was built on a provider and is read-only`);
  }
  const options = write?.options ?? {};
  const overrides = overridesOf(write);
  let tx: ethers.ContractTransactionResponse;
  let receipt: ethers.ContractTransactionReceipt | null;
  try {
    tx = await contract.getFunction(method).send(...args, ...(Object.keys(overrides).length ? [overrides] : []));
    // The nonce is taken once the transaction was accepted: the next write of this copy uses the next one.
    if (write && write.nextNonce !== undefined) write.nextNonce = tx.nonce + 1;
    receipt = await tx.wait(options.confirmations ?? 1, options.timeoutMs);
  } catch (error) {
    throw wrapError(`${label}.${method}`, error);
  }
  if (!receipt || receipt.status !== 1) throw new Error(`${label}.${method}: transaction ${tx.hash} failed`);
  const result = {
    txHash: tx.hash as Hex,
    blockNumber: receipt.blockNumber,
    blockHash: receipt.blockHash as Hex,
    events: decodeLogs(receipt.logs, book),
    logs: receipt.logs,
  };
  if (options.finality && options.finality !== "mined") {
    const provider = (contract.runner as Runner).provider;
    if (!provider) throw new Error("the runner has no provider");
    await waitForFinality(provider, result, options.finality, { pollIntervalMs: options.pollIntervalMs, timeoutMs: options.timeoutMs });
  }
  return result;
}

/** `sendTxWithLogs` without the raw logs. */
export async function sendTx(
  contract: ethers.Contract,
  label: string,
  method: string,
  args: readonly unknown[],
  book?: AddressBook,
  write?: WriteState
): Promise<TxResult> {
  const { logs: _logs, ...result } = await sendTxWithLogs(contract, label, method, args, book, write);
  return result;
}

/** Base of the single-contract clients. */
export abstract class ContractClient {
  /** Solidity name of the contract, e.g. "PoVRegistry" */
  readonly contractName: string;
  readonly address: Hex;
  readonly runner: Runner;
  readonly contract: ethers.Contract;
  /**
   * Where log scans of this client start by default (`ExporterClient.exportedRecords` …): set
   * by `fromDeployment` to the address file's `blockNumber`; undefined means block 0.
   */
  deploymentBlock?: number;
  /** addresses whose logs this client can attribute to a contract */
  protected readonly book: AddressBook = {};
  /** @internal set on the copies `withTxOptions` returns */
  protected writeState?: WriteState;

  protected constructor(contractName: string, address: Hex, runner: Runner) {
    this.contractName = contractName;
    this.address = ethers.getAddress(address);
    this.runner = runner;
    this.contract = contractOf(contractName, this.address, runner);
    this.book[this.address] = contractName;
  }

  /** True when this client can send transactions. */
  get canWrite(): boolean {
    return canWrite(this.runner);
  }

  /** The write options of this client (empty for a client not made by `withTxOptions`). */
  get txOptions(): Readonly<WriteOptions> {
    return this.writeState?.options ?? {};
  }

  /**
   * A copy of this client whose writes use `options` (merged over this client's own): nonce,
   * gas limit, fees, confirmations, finality. This client is not changed. A `nonce` is used by
   * the copy's first transaction and counted up by each one after it.
   */
  withTxOptions(options: WriteOptions): this {
    return cloneWithWriteState(this, writeStateOf(this.writeState, options));
  }

  /** @internal a copy that shares an existing write state (and so its nonce counter) */
  withWriteState(state: WriteState): this {
    return cloneWithWriteState(this, state);
  }

  /** Timestamp of the latest block: the right `issuedAt` for a fresh attestation. */
  async latestBlockTimestamp(): Promise<number> {
    return latestBlockTimestamp(this.runner);
  }

  /** Chain id of the network the runner is connected to. */
  async chainId(): Promise<bigint> {
    return chainIdOf(this.runner);
  }

  protected view(method: string, ...args: unknown[]): Promise<any> {
    return callView(this.contract, this.contractName, method, args);
  }

  protected send(method: string, ...args: unknown[]): Promise<TxResult> {
    return sendTx(this.contract, this.contractName, method, args, this.book, this.writeState);
  }
}

export async function latestBlockTimestamp(runner: Runner): Promise<number> {
  const provider = runner.provider;
  if (!provider) throw new Error("the runner has no provider");
  const block = await provider.getBlock("latest");
  if (!block) throw new Error("cannot read the latest block");
  return block.timestamp;
}

export async function chainIdOf(runner: Runner): Promise<bigint> {
  const provider = runner.provider;
  if (!provider) throw new Error("the runner has no provider");
  return (await provider.getNetwork()).chainId;
}
