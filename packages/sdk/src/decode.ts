// ── Decoding ───────────────────────────────────────────────────────────────────
// Turns what the contracts give back into something a person can read:
//   - a verdict (PoVTypes.Outcome + the E_* reason of a rejected claim),
//   - a revert (every custom error of every EDMA contract, Error(string), Panic(uint256)),
//   - the logs of a mined transaction (every event of every EDMA contract, and the events of
//     the OP Stack contracts the bridge tokens go through: StandardBridge, CrossDomainMessenger,
//     L2ToL1MessagePasser, OptimismPortal2).
// The EDMA ABIs come from abis.ts, which is generated from the compiled contracts; the OP Stack
// ones are hand-written in opstack.ts.

import { ethers } from "ethers";
import { ABIS } from "./abis";
import { OP_STACK_ABIS } from "./opstack";
import { Outcome, type DecodedError, type DecodedEvent, type Hex, type Verdict } from "./types";

// ─── Interfaces ───────────────────────────────────────────────────────────────

/** Solidity names of the EDMA contracts the SDK knows (their ABIs are in `ABIS`). */
export const CONTRACT_NAMES: readonly string[] = Object.keys(ABIS);

/** Names of the OP Stack contracts whose events are decoded too (their ABIs are in `OP_STACK_ABIS`). */
export const OP_STACK_CONTRACT_NAMES: readonly string[] = Object.keys(OP_STACK_ABIS);

const interfaces: { [contract: string]: ethers.Interface } = {};

/**
 * The ethers Interface of a contract by its Solidity name, e.g. `interfaceOf("PoVGate")`; also
 * the OP Stack names of `OP_STACK_CONTRACT_NAMES` ("StandardBridge", "CrossDomainMessenger", …).
 */
export function interfaceOf(contract: string): ethers.Interface {
  let iface = interfaces[contract];
  if (!iface) {
    const abi = ABIS[contract] ?? OP_STACK_ABIS[contract];
    if (!abi) {
      throw new Error(`unknown contract "${contract}" (known: ${[...CONTRACT_NAMES, ...OP_STACK_CONTRACT_NAMES].join(", ")})`);
    }
    iface = interfaces[contract] = new ethers.Interface(abi as string[]);
  }
  return iface;
}

// ─── Verdicts ─────────────────────────────────────────────────────────────────

const OUTCOME_MEANING: { [outcome: number]: string } = {
  [Outcome.PASS]: "the claim was verified",
  [Outcome.FAIL_INCOMPLETE]: "the claim is incomplete",
  [Outcome.FAIL_SIG]: "an attestation is not acceptable",
  [Outcome.FAIL_CONFLICT]: "two attestations conflict",
  [Outcome.FAIL_DUPLICATE]: "the fact or the subject was already verified",
  [Outcome.FAIL_STALE]: "an attestation is outside its validity window",
  [Outcome.FAIL_PENDING_FUNDS]: "funds are not in place",
  [Outcome.FAIL_REVOKED]: "an attestor or the milestone is blocked",
};

/**
 * Every reason code the contracts emit with a verdict, and what it means.
 * The E_* codes of the gate are listed in IPoVGate.verify; E_ORDER_NOT_FUNDED,
 * E_MILESTONE_FROZEN, E_LOCK_RECLAIMED, E_APPROVER_MISMATCH and E_SUBSUPPLIER_NOT_PARTICIPANT
 * are TradeSettlement's, E_WINDOW_ALREADY_MINTED is EnergyApplication's (these are answered by
 * the application itself: the gate is not asked, no fact is spent).
 */
export const REASONS: { readonly [code: string]: string } = {
  PASS: "the claim was verified and its record written",
  E_SCHEMA_NOT_FOUND: "the schema does not exist or was deactivated",
  E_FACT_TYPE_NOT_ALLOWED: "the application is not allowed, right now, to use the schema's shared fact type",
  E_INSUFFICIENT_ATTESTATIONS: "fewer attestations than the schema requires",
  E_SIG_INVALID:
    "a signature does not recover to the attestor named in the attestation (wrong key, another claim, or signed for another consumer contract)",
  E_ATTESTOR_UNKNOWN: "a signer is not admitted as an attestor of this application",
  E_ATTESTOR_NOT_NETWORK_APPROVED:
    "a signer is not approved by the network for the schema's shared fact type (PoVRegistry.setFactTypeAttestor)",
  E_ATTESTOR_NOT_ACTIVE: "an attestor is suspended or revoked (in the application or network-wide)",
  E_ROLE_NOT_ASSIGNED: "an attestor does not hold the role it signed as",
  E_NOT_YET_VALID: "an attestation was issued after the block that verifies it (issuedAt is in the future)",
  E_EXPIRED_ATTESTATION: "an attestation has expired",
  E_STALE_ATTESTATION: "an attestation is older than the schema allows",
  E_SIGNED_WHILE_INACTIVE:
    "an attestation was issued before the start of the attestor's current active period (before its admission, before a network-wide suspension was lifted or, under a shared fact type, before the network approved the key)",
  E_DUPLICATE_ATTESTOR: "the same attestor signed twice",
  E_SAME_ORG_DUPLICATE: "two attestors of the same organisation signed",
  E_QUORUM_MISSING: "a role the schema requires is not covered by a distinct attestation",
  E_SUBJECT_ALREADY_VERIFIED: "this subject already has a valid record",
  E_FACT_ALREADY_CLAIMED: "this fact was already used for the same purpose (one-claim)",
  E_ORDER_NOT_FUNDED: "the order is not funded",
  E_MILESTONE_FROZEN:
    "the milestone is frozen; a frozen milestone of a market order settles only on the arbiter path (exactly one attestation of the order's arbiter organisation, under TradeSettlement.arbitrationSchemaId, while both are set)",
  E_APPROVER_MISMATCH:
    "market order: the attestations are not exactly one of the order's client organisation and one of the milestone's independent organisation (for an advance milestone: one, of the client organisation); organisations are read from the PoV registry. An arbiter attestation on a milestone that is not frozen is refused here too",
  E_SUBSUPPLIER_NOT_PARTICIPANT:
    "market order: a sub-supplier with an ACCEPTED allocation on this milestone cannot receive USDvf (not a participant of the closed loop); the admin of the EDSD contract re-admits it, or the operator revokes the allocation (dispute decision)",
  E_LOCK_RECLAIMED:
    "the milestone's USDvf lock was reclaimed by the admin of the EDSD contract (reclaimFor, after TradeSettlement lost CONTROLLER_ROLE): the tranche no longer exists; the operator cancels the milestone",
  E_WINDOW_ALREADY_MINTED: "this exact meter window of the device was already minted",
};

/** "PASS", "FAIL_SIG", ...; "UNKNOWN(n)" for a value the enum does not have. */
export function outcomeName(outcome: number | bigint): string {
  return Outcome[Number(outcome)] ?? `UNKNOWN(${Number(outcome)})`;
}

/** What a reason code means; the code itself when it is not in `REASONS`. */
export function explainReason(reason: string): string {
  return REASONS[reason] ?? reason;
}

/** A verdict with its names and a one-sentence explanation. */
export function describeOutcome(outcome: number | bigint, reason: string): Verdict {
  const o = Number(outcome) as Outcome;
  const name = outcomeName(o);
  const meaning = OUTCOME_MEANING[o] ?? "unknown outcome";
  const explanation = o === Outcome.PASS ? REASONS.PASS : `${name} (${meaning}): ${explainReason(reason)} [${reason}]`;
  return { outcome: o, outcomeName: name, reason, explanation };
}

// ─── Errors ───────────────────────────────────────────────────────────────────

/**
 * A sentence for the custom errors whose name alone does not tell an operator what happened
 * or what to do. `decodeErrorData` puts it in `DecodedError.explanation` and appends it to
 * `message`. (SDK 0.6.0: the closed loop of USDvf, decision D-30.)
 */
export const ERROR_EXPLANATIONS: { readonly [errorName: string]: string } = {
  RecipientNotParticipant:
    "USDvf is in its closed loop (D-30): only participants can receive it, and this recipient is not one. " +
    "The default admin of the EDSD contract admits it (admitParticipant), or ends the closed loop for good (openTransfers). " +
    "While closed nothing can be bridged to Ethereum (the L2StandardBridge is a predeploy and can never be admitted)",
  ParticipantNotAllowed:
    "this address can never be a participant of the USDvf closed loop: the zero address, the EDSD contract itself or an OP Stack predeploy (0x4200…0000 – 0x4200…07ff)",
  TransfersAlreadyOpen: "USDvf transfers are already open: openTransfers is one-way and was called before",
  RedemptionFeeTooHigh:
    "the redemption fee rate is above MAX_REDEMPTION_FEE_BPS (100 basis points, 1%), the most the EDSD contract accepts (D-37)",
  // Market orders (SDK 0.8.0).
  NotWholeCents:
    "an amount of a market order (total, milestone, allocation) is not a whole number of cents: it must be a multiple of 10^4 base units of USDvf (CentMath; raised by TradeSettlement's market module)",
  OnlyDelegateCall:
    "TradeSettlementMarket (the market module) was called directly: its functions run only inside TradeSettlement; call TradeSettlement instead",
  NotMarketOrder: "the order is an ordinary order; this function is for market orders (createMarketOrder)",
  UseFundMarketOrder: "the order is a market order: fund it with fundMarketOrder (with the expected fee rates), not fundOrder",
  AmountsNotTotal: "the milestone amounts of a market order do not sum to its total value exactly (or one amount alone exceeds it)",
  FeeTermsMismatch:
    "the fee router's rate for this fee code is not the rate expected by the caller: the terms changed since they were shown; read them again (feeTerms) before funding",
  ZeroOrg: "the client organisation of a market order is the zero hash",
  ApproverOrgsNotDistinct: "a milestone's independent organisation equals the order's client organisation or its arbiter organisation",
  ArbiterOrgNotDistinct:
    "the arbiter organisation equals the client organisation, or the supplier's organisation (the supplier's address is an attestor of the trade application): the arbiter must be a separate organisation",
  SchemaApproverMismatch:
    "the schema does not ask for exactly the approvers of the milestone: 2 required roles and 2 attestations with an independent organisation, 1 and 1 for an advance milestone",
  AdvanceCapExceeded: "the advance milestones (no independent organisation) together exceed maxAdvanceBps of the order total",
  AdvanceLimitTooHigh: "setMaxAdvanceBps: above MAX_ADVANCE_BPS_LIMIT (5000 basis points)",
  InvalidArbitrationSchema:
    "setArbitrationSchema: the schema is not an active global schema of the trade application with exactly one required role and one attestation",
  AllocationExceedsTranche:
    "the allocations of the milestone would exceed its tranche minus the release fee (`available` is what is left)",
  AllocationLimitReached: "the milestone already has 16 allocations (revoked ones count)",
  SubSupplierNotAllowed:
    "this address cannot be a sub-supplier: zero, the order's supplier, a fee recipient, the EDSD contract, TradeSettlement or an OP Stack predeploy",
  SubSupplierNotParticipant: "the sub-supplier is not a participant of the USDvf closed loop: the admin of the EDSD contract admits it first",
  DuplicateSubSupplier: "the sub-supplier already has a live (OFFERED or ACCEPTED) allocation on this milestone",
  AllocationNotOffered: "only an OFFERED allocation can be accepted",
  AllocationNotLive: "the allocation is not OFFERED or ACCEPTED (already revoked)",
  RevokeReasonNotAllowed:
    "an ACCEPTED allocation is revoked only with SUB_SUPPLIER_CONSENT or DISPUTE_DECISION and a non-zero reference",
  TooManyMilestoneEntries: "amendMilestones: the order would have more than 128 milestone entries (replaced ones included)",
  NothingToAmend: "amendMilestones: no replacement milestone was given (or the order has no PENDING milestone)",
  TopUpRefRequired:
    "amendMilestones: the new milestones total more than the replaced ones; the reference of the client's top-up payment is required",
};

/** The sentence `ERROR_EXPLANATIONS` has for an error name, or undefined. */
export function explainError(errorName: string): string | undefined {
  return ERROR_EXPLANATIONS[errorName];
}

interface KnownError {
  fragment: ethers.ErrorFragment;
  contracts: string[];
}

const ERROR_STRING_SELECTOR = "0x08c379a0"; // Error(string)
const PANIC_SELECTOR = "0x4e487b71"; // Panic(uint256)

const PANIC_CODES: { [code: string]: string } = {
  "1": "assertion failed",
  "17": "arithmetic overflow or underflow",
  "18": "division by zero",
  "33": "invalid enum value",
  "34": "invalid storage byte array",
  "49": "pop on an empty array",
  "50": "array index out of bounds",
  "65": "out of memory",
  "81": "call to a zero-initialised function pointer",
};

let errorsBySelector: Map<string, KnownError> | undefined;

function knownErrors(): Map<string, KnownError> {
  if (!errorsBySelector) {
    errorsBySelector = new Map();
    for (const contract of CONTRACT_NAMES) {
      interfaceOf(contract).forEachError((fragment) => {
        const known = errorsBySelector!.get(fragment.selector);
        if (known) known.contracts.push(contract);
        else errorsBySelector!.set(fragment.selector, { fragment, contracts: [contract] });
      });
    }
  }
  return errorsBySelector;
}

/** Signatures of every custom error the SDK can decode, e.g. "GatePaused()". */
export function knownErrorSignatures(): string[] {
  return Array.from(knownErrors().values(), (k) => k.fragment.format("sighash")).sort();
}

function show(value: unknown): string {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return "[" + value.map(show).join(", ") + "]";
  return String(value);
}

/** An ABI-decoded value as plain data: tuples as objects by field name, arrays as arrays. */
export function plainValue(type: ethers.ParamType, value: unknown): unknown {
  if (type.isArray()) {
    const child = type.arrayChildren;
    return Array.from(value as ArrayLike<unknown>, (v) => plainValue(child, v));
  }
  if (type.isTuple()) {
    const out: { [name: string]: unknown } = {};
    type.components.forEach((component, i) => {
      out[component.name || `field${i}`] = plainValue(component, (value as ArrayLike<unknown>)[i]);
    });
    return out;
  }
  return value;
}

function namedArgs(inputs: readonly ethers.ParamType[], values: ethers.Result): { [name: string]: unknown } {
  const args: { [name: string]: unknown } = {};
  inputs.forEach((input, i) => {
    args[input.name || `arg${i}`] = plainValue(input, values[i]);
  });
  return args;
}

/**
 * Decode revert data: a custom error of any EDMA contract, `Error(string)` or `Panic(uint256)`.
 * Returns null for empty data or a selector no EDMA contract declares.
 */
export function decodeErrorData(data: Hex): DecodedError | null {
  if (typeof data !== "string" || !/^0x[0-9a-fA-F]{8,}$/.test(data)) return null;
  const selector = data.slice(0, 10).toLowerCase();
  const body = "0x" + data.slice(10);
  const coder = ethers.AbiCoder.defaultAbiCoder();
  try {
    if (selector === ERROR_STRING_SELECTOR) {
      const [text] = coder.decode(["string"], body);
      return {
        name: "Error",
        signature: "Error(string)",
        selector,
        args: { message: text },
        contracts: [],
        message: text as string,
        data,
      };
    }
    if (selector === PANIC_SELECTOR) {
      const [code] = coder.decode(["uint256"], body);
      const meaning = PANIC_CODES[(code as bigint).toString()] ?? "panic";
      return {
        name: "Panic",
        signature: "Panic(uint256)",
        selector,
        args: { code },
        contracts: [],
        message: `Panic(${code}): ${meaning}`,
        data,
      };
    }
    const known = knownErrors().get(selector);
    if (!known) return null;
    const values = coder.decode(known.fragment.inputs, body);
    const args = namedArgs(known.fragment.inputs, values);
    const shown = Object.keys(args)
      .map((k) => `${k}=${show(args[k])}`)
      .join(", ");
    const explanation = ERROR_EXPLANATIONS[known.fragment.name];
    const decoded: DecodedError = {
      name: known.fragment.name,
      signature: known.fragment.format("sighash"),
      selector,
      args,
      contracts: [...known.contracts],
      message: `${known.fragment.name}(${shown})${explanation ? `: ${explanation}` : ""}`,
      data,
    };
    if (explanation) decoded.explanation = explanation;
    return decoded;
  } catch {
    return null;
  }
}

/**
 * Find the revert data inside whatever a provider threw (ethers CALL_EXCEPTION, a Hardhat
 * ProviderError, a raw JSON-RPC error object). Returns null when there is none.
 */
export function extractRevertData(error: unknown): Hex | null {
  const seen = new Set<unknown>();
  const queue: unknown[] = [error];
  let empty = false;
  while (queue.length > 0) {
    const item = queue.shift();
    if (item === null || typeof item !== "object" || seen.has(item)) continue;
    seen.add(item);
    const o = item as { [key: string]: unknown };
    const data = o.data;
    if (typeof data === "string" && /^0x([0-9a-fA-F]{2})*$/.test(data)) {
      if (data.length >= 10) return data;
      empty = true;
    } else if (data !== undefined) {
      queue.push(data);
    }
    for (const key of ["error", "info", "cause", "revert", "originalError"]) {
      if (o[key] !== undefined) queue.push(o[key]);
    }
  }
  return empty ? "0x" : null;
}

/** Decode a thrown error (or raw revert data) into the custom error behind it, if any. */
export function decodeError(error: unknown): DecodedError | null {
  if (error instanceof EdmaRevertError) return error.decoded;
  if (typeof error === "string") return decodeErrorData(error);
  const data = extractRevertData(error);
  return data ? decodeErrorData(data) : null;
}

/**
 * Thrown by every SDK call that reverted. `decoded` names the custom error and its arguments;
 * it is null when the node returned no revert data or the error is not an EDMA one.
 */
export class EdmaRevertError extends Error {
  /** what was being done, e.g. "TradeSettlement.createOrder" */
  readonly method: string;
  readonly decoded: DecodedError | null;
  /** error name, e.g. "EnforcedPause"; "" when not decoded */
  readonly errorName: string;
  /** error arguments by name; empty when not decoded */
  readonly errorArgs: { [name: string]: unknown };
  /** raw revert data, when the node returned any */
  readonly revertData: Hex | null;
  /** what the provider threw */
  readonly cause: unknown;

  constructor(method: string, cause: unknown) {
    const revertData = extractRevertData(cause);
    const decoded = revertData ? decodeErrorData(revertData) : null;
    const detail = decoded
      ? decoded.message
      : cause instanceof Error
        ? cause.message
        : String(cause);
    super(`${method} reverted: ${detail}`);
    this.name = "EdmaRevertError";
    this.method = method;
    this.decoded = decoded;
    this.errorName = decoded ? decoded.name : "";
    this.errorArgs = decoded ? decoded.args : {};
    this.revertData = revertData;
    this.cause = cause;
  }
}

/** True when `error` is a revert whose custom error is called `name`, e.g. `isRevert(e, "GatePaused")`. */
export function isRevert(error: unknown, name: string): boolean {
  const decoded = decodeError(error);
  return decoded !== null && decoded.name === name;
}

// ─── Events ───────────────────────────────────────────────────────────────────

/** A log as ethers, Hardhat or a raw JSON-RPC receipt gives it. */
export interface RawLog {
  address: string;
  topics: readonly string[];
  data: string;
  index?: number;
  logIndex?: number | string;
}

/** Which contract lives at which address: `{ "0x…": "PoVGate" }` (any letter case). */
export type AddressBook = { [address: string]: string };

function tryParse(contract: string, log: RawLog): DecodedEvent | null {
  const iface = interfaceOf(contract);
  let fragment: ethers.EventFragment | null;
  try {
    fragment = iface.getEvent(log.topics[0]);
  } catch {
    return null;
  }
  if (!fragment) return null;
  const indexed = fragment.inputs.filter((i) => i.indexed).length;
  if (log.topics.length !== indexed + 1) return null; // e.g. ERC-20 Transfer against an ERC-721 log
  try {
    const values = iface.decodeEventLog(fragment, log.data, log.topics as string[]);
    const index = log.index ?? (log.logIndex !== undefined ? Number(log.logIndex) : -1);
    return {
      contract,
      name: fragment.name,
      signature: fragment.format("sighash"),
      args: namedArgs(fragment.inputs, values),
      address: ethers.getAddress(log.address),
      logIndex: index,
    };
  } catch {
    return null;
  }
}

/**
 * Decode one log. `source` is the emitting contract's Solidity name, or an address book; with
 * neither (or an address the book does not have) every EDMA ABI is tried, then the OP Stack
 * ones, and the first match wins — enough for the name and the arguments, but `contract` is then a guess when two
 * contracts declare the same event (Paused, RoleGranted, ...). Returns null for a foreign log.
 */
export function decodeLog(log: RawLog, source?: string | AddressBook): DecodedEvent | null {
  if (!log || !log.topics || log.topics.length === 0) return null;
  if (typeof source === "string") return tryParse(source, log);
  if (source) {
    const wanted = log.address.toLowerCase();
    for (const address of Object.keys(source)) {
      if (address.toLowerCase() === wanted) return tryParse(source[address], log);
    }
  }
  for (const contract of [...CONTRACT_NAMES, ...OP_STACK_CONTRACT_NAMES]) {
    const event = tryParse(contract, log);
    if (event) return event;
  }
  return null;
}

/** Decode the logs of a receipt (or any list of logs); foreign logs are left out. */
export function decodeLogs(
  receiptOrLogs: { logs: readonly RawLog[] } | readonly RawLog[],
  source?: string | AddressBook
): DecodedEvent[] {
  const logs = Array.isArray(receiptOrLogs)
    ? (receiptOrLogs as readonly RawLog[])
    : (receiptOrLogs as { logs: readonly RawLog[] }).logs;
  const events: DecodedEvent[] = [];
  for (const log of logs) {
    const event = decodeLog(log, source);
    if (event) events.push(event);
  }
  return events;
}

/** The first event called `name` (optionally: emitted by `contract`), or undefined. */
export function findEvent(events: readonly DecodedEvent[], name: string, contract?: string): DecodedEvent | undefined {
  return events.find((e) => e.name === name && (contract === undefined || e.contract === contract));
}

/** Signatures of every event of a contract, e.g. `eventSignatures("PoVGate")`. */
export function eventSignatures(contract: string): string[] {
  const out: string[] = [];
  interfaceOf(contract).forEachEvent((e) => out.push(e.format("sighash")));
  return out.sort();
}
