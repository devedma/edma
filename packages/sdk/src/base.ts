// ── Shared plumbing of the clients ─────────────────────────────────────────────
// One contract, one runner. A client built on a Provider is read-only; built on a Signer it can
// also send transactions. Every write waits until its transaction is mined and returns the
// decoded events; every revert, of a read or a write, is thrown as an `EdmaRevertError` that
// names the custom error and its arguments.

import { ethers } from "ethers";
import { ABIS } from "./abis";
import { OP_STACK_ABIS } from "./opstack";
import { EdmaRevertError, decodeLogs, extractRevertData, type AddressBook } from "./decode";
import type { Hex, TxResult } from "./types";

/** A Provider (read-only) or a Signer connected to a provider. */
export type Runner = ethers.Provider | ethers.Signer;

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

/** Send a transaction, wait until it is mined, decode its events; reverts are decoded. */
export async function sendTx(
  contract: ethers.Contract,
  label: string,
  method: string,
  args: readonly unknown[],
  book?: AddressBook
): Promise<TxResult> {
  if (!canWrite(contract.runner as Runner)) {
    throw new Error(`${label}.${method} needs a signer: this client was built on a provider and is read-only`);
  }
  let tx: ethers.ContractTransactionResponse;
  let receipt: ethers.ContractTransactionReceipt | null;
  try {
    tx = await contract.getFunction(method).send(...args);
    receipt = await tx.wait();
  } catch (error) {
    throw wrapError(`${label}.${method}`, error);
  }
  if (!receipt || receipt.status !== 1) throw new Error(`${label}.${method}: transaction ${tx.hash} failed`);
  return { txHash: tx.hash, blockNumber: receipt.blockNumber, events: decodeLogs(receipt.logs, book) };
}

/** Base of the single-contract clients. */
export abstract class ContractClient {
  /** Solidity name of the contract, e.g. "PoVRegistry" */
  readonly contractName: string;
  readonly address: Hex;
  readonly runner: Runner;
  readonly contract: ethers.Contract;
  /** addresses whose logs this client can attribute to a contract */
  protected readonly book: AddressBook = {};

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
    return sendTx(this.contract, this.contractName, method, args, this.book);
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
