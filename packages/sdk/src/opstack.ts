// ── OP Stack: the rollup's own contracts, as far as the EDMA tokens use them ───
// The StandardBridges, the CrossDomainMessengers, the L2ToL1MessagePasser and the
// OptimismPortal2 are not EDMA contracts: their ABIs are not generated from this repository's
// artifacts but written here by hand, from optimism/packages/contracts-bedrock (October 2024
// checkout the devnet runs): src/universal/StandardBridge.sol, src/L1/L1StandardBridge.sol,
// src/L2/L2StandardBridge.sol, src/universal/CrossDomainMessenger.sol,
// src/L2/L2ToL1MessagePasser.sol, src/L1/OptimismPortal2.sol, src/dispute/FaultDisputeGame.sol.
//
// The pure withdrawal helpers below are copied from packages/contracts/script/relay/lib.js
// (hashWithdrawal, decodeVersionedNonce, the parsing of MessagePassed and of the relayMessage
// call), which follows src/libraries/Hashing.sol and src/libraries/Encoding.sol. The SDK does not
// import from script/: the two copies are kept equal by test/sdk/Bridge.test.js, which checks
// both against hashes a real devnet computed on-chain.

import { ethers } from "ethers";
import type { Hex } from "./types";

/** Predeploys on every OP Stack L2. */
export const L2_STANDARD_BRIDGE: Hex = "0x4200000000000000000000000000000000000010";
export const L2_CROSS_DOMAIN_MESSENGER: Hex = "0x4200000000000000000000000000000000000007";
export const L2_TO_L1_MESSAGE_PASSER: Hex = "0x4200000000000000000000000000000000000016";

/**
 * `minGasLimit` of a USDvf or EDM bridge message to Ethereum (L2 → L1), as script/bridge/README.md
 * recommends: sized for Ethereum after the Amsterdam fork (EIP-8037), where the L1 bridge's
 * finalize call with a first mint used 275,802 gas; 450,000 = 1.63 × that (200,000 before).
 */
export const DEFAULT_BRIDGE_GAS_LIMIT = 450_000;

/**
 * `minGasLimit` of a bridge message to EDMA L2 (L1 → L2, a deposit). The L2 does not reprice
 * state like Amsterdam, and every unit of a deposit's gas limit is paid on L1 (the portal's
 * resource metering), so it stays at 200,000.
 */
export const DEFAULT_DEPOSIT_GAS_LIMIT = 200_000;

/** The ERC-20 part of StandardBridge (both sides), with the legacy events of each side. */
export const STANDARD_BRIDGE_ABI: readonly string[] = [
  "function bridgeERC20(address _localToken, address _remoteToken, uint256 _amount, uint32 _minGasLimit, bytes _extraData)",
  "function bridgeERC20To(address _localToken, address _remoteToken, address _to, uint256 _amount, uint32 _minGasLimit, bytes _extraData)",
  "function deposits(address, address) view returns (uint256)",
  "function messenger() view returns (address)",
  "function otherBridge() view returns (address)",
  "function paused() view returns (bool)",
  "event ERC20BridgeInitiated(address indexed localToken, address indexed remoteToken, address indexed from, address to, uint256 amount, bytes extraData)",
  "event ERC20BridgeFinalized(address indexed localToken, address indexed remoteToken, address indexed from, address to, uint256 amount, bytes extraData)",
  // L2StandardBridge (legacy events, emitted next to the two above)
  "event WithdrawalInitiated(address indexed l1Token, address indexed l2Token, address indexed from, address to, uint256 amount, bytes extraData)",
  "event DepositFinalized(address indexed l1Token, address indexed l2Token, address indexed from, address to, uint256 amount, bytes extraData)",
  // L1StandardBridge (legacy events)
  "event ERC20DepositInitiated(address indexed l1Token, address indexed l2Token, address indexed from, address to, uint256 amount, bytes extraData)",
  "event ERC20WithdrawalFinalized(address indexed l1Token, address indexed l2Token, address indexed from, address to, uint256 amount, bytes extraData)",
];

/** CrossDomainMessenger (both sides). */
export const CROSS_DOMAIN_MESSENGER_ABI: readonly string[] = [
  "function relayMessage(uint256 _nonce, address _sender, address _target, uint256 _value, uint256 _minGasLimit, bytes _message) payable",
  "function successfulMessages(bytes32) view returns (bool)",
  "function failedMessages(bytes32) view returns (bool)",
  "function portal() view returns (address)",
  "function PORTAL() view returns (address)",
  "function paused() view returns (bool)",
  "event SentMessage(address indexed target, address sender, bytes message, uint256 messageNonce, uint256 gasLimit)",
  "event SentMessageExtension1(address indexed sender, uint256 value)",
  "event RelayedMessage(bytes32 indexed msgHash)",
  "event FailedRelayedMessage(bytes32 indexed msgHash)",
];

/** L2ToL1MessagePasser (predeploy 0x4200…0016). */
export const L2_TO_L1_MESSAGE_PASSER_ABI: readonly string[] = [
  "function sentMessages(bytes32) view returns (bool)",
  "event MessagePassed(uint256 indexed nonce, address indexed sender, address indexed target, uint256 value, uint256 gasLimit, bytes data, bytes32 withdrawalHash)",
];

/** OptimismPortal2: what a read of a withdrawal's stage needs, and the probe of a newer generation. */
export const OPTIMISM_PORTAL_ABI: readonly string[] = [
  "function provenWithdrawals(bytes32, address) view returns (address disputeGameProxy, uint64 timestamp)",
  "function finalizedWithdrawals(bytes32) view returns (bool)",
  "function numProofSubmitters(bytes32) view returns (uint256)",
  "function proofSubmitters(bytes32, uint256) view returns (address)",
  "function disputeGameFactory() view returns (address)",
  "function disputeGameBlacklist(address) view returns (bool)",
  "function respectedGameType() view returns (uint32)",
  "function proofMaturityDelaySeconds() view returns (uint256)",
  "function disputeGameFinalityDelaySeconds() view returns (uint256)",
  "function paused() view returns (bool)",
  "function version() view returns (string)",
  // op-contracts v9 (OptimismPortal2 6.x) only: its presence marks the newer generation
  "function anchorStateRegistry() view returns (address)",
  "event WithdrawalProven(bytes32 indexed withdrawalHash, address indexed from, address indexed to)",
  "event WithdrawalFinalized(bytes32 indexed withdrawalHash, bool success)",
];

/** A dispute game, as far as the stage of a proof needs it. */
export const DISPUTE_GAME_ABI: readonly string[] = [
  "function status() view returns (uint8)",
  "function resolvedAt() view returns (uint64)",
];

/** The OP Stack contracts by name: decoded like the EDMA contracts (`decodeLog(log, "StandardBridge")`). */
export const OP_STACK_ABIS: { readonly [contract: string]: readonly string[] } = {
  StandardBridge: STANDARD_BRIDGE_ABI,
  CrossDomainMessenger: CROSS_DOMAIN_MESSENGER_ABI,
  L2ToL1MessagePasser: L2_TO_L1_MESSAGE_PASSER_ABI,
  OptimismPortal2: OPTIMISM_PORTAL_ABI,
};

/** Names of `DisputeGame.status()`. */
export const GAME_STATUS = ["IN_PROGRESS", "CHALLENGER_WINS", "DEFENDER_WINS"] as const;

const coder = ethers.AbiCoder.defaultAbiCoder();
const passerInterface = new ethers.Interface(L2_TO_L1_MESSAGE_PASSER_ABI as string[]);
const messengerInterface = new ethers.Interface(CROSS_DOMAIN_MESSENGER_ABI as string[]);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

// ─── Withdrawals: hashing and parsing (copied from script/relay/lib.js) ─────────

/** A withdrawal transaction as the L2ToL1MessagePasser records it. */
export interface WithdrawalTx {
  nonce: bigint;
  sender: Hex;
  target: Hex;
  value: bigint;
  gasLimit: bigint;
  data: Hex;
}

/** A cross-domain message carried by a withdrawal (the arguments of `relayMessage` on L1). */
export interface CrossDomainMessage {
  nonce: bigint;
  sender: Hex;
  target: Hex;
  value: bigint;
  minGasLimit: bigint;
  message: Hex;
  /** key of `successfulMessages` / `failedMessages` on the L1 messenger (Hashing.hashCrossDomainMessageV1) */
  messageHash: Hex;
  /** message version (the top 16 bits of the nonce) */
  version: number;
}

/** One withdrawal initiated by an L2 transaction. */
export interface InitiatedWithdrawal {
  withdrawal: WithdrawalTx;
  /** Hashing.hashWithdrawal; checked against the hash the MessagePassed event carries */
  withdrawalHash: Hex;
  /** the cross-domain message inside, when the withdrawal was sent by the L2 messenger */
  message: CrossDomainMessage | null;
  logIndex: number;
}

/** Hashing.hashWithdrawal: keccak256(abi.encode(nonce, sender, target, value, gasLimit, data)). */
export function hashWithdrawal(w: WithdrawalTx): Hex {
  return ethers.keccak256(
    coder.encode(
      ["uint256", "address", "address", "uint256", "uint256", "bytes"],
      [w.nonce, w.sender, w.target, w.value, w.gasLimit, w.data]
    )
  );
}

/** Encoding.decodeVersionedNonce: the top 16 bits are the message version. */
export function decodeVersionedNonce(nonce: bigint | number | string): { version: number; nonce: bigint } {
  const n = BigInt(nonce);
  return { version: Number(n >> 240n), nonce: n & ((1n << 240n) - 1n) };
}

/** Hashing.hashCrossDomainMessageV1: keccak256 of the `relayMessage` calldata. */
export function hashCrossDomainMessage(m: Omit<CrossDomainMessage, "messageHash" | "version">): Hex {
  return ethers.keccak256(
    messengerInterface.encodeFunctionData("relayMessage", [m.nonce, m.sender, m.target, m.value, m.minGasLimit, m.message])
  );
}

/** The cross-domain message inside a withdrawal sent by the L2 messenger; null for any other withdrawal. */
export function decodeWithdrawalMessage(w: WithdrawalTx): CrossDomainMessage | null {
  if (!same(w.sender, L2_CROSS_DOMAIN_MESSENGER)) return null;
  let d: ethers.Result;
  try {
    d = messengerInterface.decodeFunctionData("relayMessage", w.data);
  } catch {
    return null;
  }
  return {
    nonce: d[0] as bigint,
    sender: ethers.getAddress(d[1] as string),
    target: ethers.getAddress(d[2] as string),
    value: d[3] as bigint,
    minGasLimit: d[4] as bigint,
    message: d[5] as Hex,
    messageHash: ethers.keccak256(w.data),
    version: decodeVersionedNonce(d[0] as bigint).version,
  };
}

/**
 * Every withdrawal a transaction initiated: its MessagePassed logs in order, each with the hash
 * recomputed (a mismatch with the event's own hash throws) and the message inside.
 */
export function parseWithdrawals(receipt: { logs: readonly { address: string; topics: readonly string[]; data: string; index?: number; logIndex?: number | string }[] }): InitiatedWithdrawal[] {
  const out: InitiatedWithdrawal[] = [];
  for (const log of receipt.logs) {
    if (!same(log.address, L2_TO_L1_MESSAGE_PASSER)) continue;
    let parsed: ethers.LogDescription | null;
    try {
      parsed = passerInterface.parseLog({ topics: [...log.topics], data: log.data });
    } catch {
      parsed = null;
    }
    if (!parsed || parsed.name !== "MessagePassed") continue;
    const a = parsed.args;
    const withdrawal: WithdrawalTx = {
      nonce: a.nonce,
      sender: ethers.getAddress(a.sender),
      target: ethers.getAddress(a.target),
      value: a.value,
      gasLimit: a.gasLimit,
      data: a.data,
    };
    const withdrawalHash = hashWithdrawal(withdrawal);
    if (withdrawalHash !== a.withdrawalHash) {
      throw new Error(`MessagePassed: computed withdrawal hash ${withdrawalHash} differs from the event's ${a.withdrawalHash}`);
    }
    out.push({
      withdrawal,
      withdrawalHash,
      message: decodeWithdrawalMessage(withdrawal),
      logIndex: Number(log.index ?? log.logIndex ?? 0),
    });
  }
  return out;
}

// ─── The stage of a withdrawal on L1 ──────────────────────────────────────────

/**
 * Where a withdrawal stands on L1:
 *   "not-proven"        nobody has proven it on the portal yet
 *   "proven"            proven, not finalized (see `proofs`: a proof against a game that the
 *                       challenger won or that is blacklisted can never be finalized: prove again)
 *   "finalized"         finalized, and its message (if it carries one) was relayed successfully
 *   "failed-replayable" finalized, but the message's call reverted on L1; anyone can replay it
 *                       (`relayMessage` on the L1 messenger with the same arguments) once the
 *                       cause is gone (e.g. L1EDSD unpaused)
 *   "unknown"           the SDK cannot tell for sure; `reason` says why (e.g. a portal of a
 *                       newer generation than the one it reads)
 */
export type WithdrawalStage = "not-proven" | "proven" | "finalized" | "failed-replayable" | "unknown";

export interface WithdrawalProof {
  submitter: Hex;
  game: Hex;
  /** L1 timestamp of the proof */
  timestamp: bigint;
  gameStatus: (typeof GAME_STATUS)[number] | string;
  blacklisted: boolean;
  /** false: this proof can never be finalized (game lost by the defender, or blacklisted) */
  usable: boolean;
}

export interface WithdrawalStatus extends InitiatedWithdrawal {
  stage: WithdrawalStage;
  /** one sentence: what the stage means for this withdrawal, or why it is unknown */
  reason: string;
  /** the portal that was read; null when it could not be found */
  portal: Hex | null;
  /** "portal" (OptimismPortal2 of October 2024, the devnet), "registry" (newer), or null */
  generation: "portal" | "registry" | null;
  /** the proofs found on the portal, usable ones first */
  proofs: WithdrawalProof[];
  finalized: boolean | null;
  /** L1 messenger: relayed successfully (null when the withdrawal carries no message or it was not read) */
  relayed: boolean | null;
  /** L1 messenger: recorded as failed (replayable) */
  failed: boolean | null;
}

/** Options of `withdrawalStatus`. */
export interface WithdrawalStatusOptions {
  /** the OptimismPortal2 proxy; default: asked from the L1 messenger the withdrawal targets */
  portal?: Hex;
  /** L1 block to read at (default latest) */
  blockTag?: ethers.BlockTag;
}

type ReceiptLike = { logs: readonly { address: string; topics: readonly string[]; data: string; index?: number; logIndex?: number | string }[] };

/**
 * The stage on L1 of every withdrawal an L2 transaction initiated, from read-only calls.
 *
 * `source` is the L2 transaction hash (then `l2` must be given) or its receipt. `l1` is a
 * provider (or signer) of the L1. Nothing is sent. The withdrawal's target is the
 * L1CrossDomainMessenger; the portal is asked from it (`portal()`, else `PORTAL()`) unless
 * given.
 *
 * Supported: the OptimismPortal2 of October 2024 (the devnet; it keeps the proofs, the game
 * blacklist and `finalizedWithdrawals` itself). A portal of op-contracts v9 (it names an
 * AnchorStateRegistry, which decides which games count) is recognised and answered with
 * `stage: "unknown"` and the reason, never with a guess; use script/relay there.
 */
export async function withdrawalStatus(
  source: Hex | ReceiptLike,
  l1: ethers.ContractRunner,
  l2?: ethers.Provider | null,
  options: WithdrawalStatusOptions = {}
): Promise<WithdrawalStatus[]> {
  let receipt: ReceiptLike | null;
  if (typeof source === "string") {
    if (!l2) throw new Error("withdrawalStatus: give an L2 provider to read the receipt of " + source);
    receipt = await l2.getTransactionReceipt(source);
    if (!receipt) throw new Error(`withdrawalStatus: no receipt on L2 for ${source} (not mined, or another chain)`);
  } else {
    receipt = source;
  }
  const items = parseWithdrawals(receipt);
  if (items.length === 0) throw new Error("withdrawalStatus: the transaction initiated no withdrawal (no MessagePassed log)");
  const at = { blockTag: options.blockTag ?? "latest" };
  const out: WithdrawalStatus[] = [];
  for (const item of items) out.push(await readStage(item, l1, options.portal, at));
  return out;
}

async function tryCall<T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    return { ok: false, error };
  }
}

async function readStage(
  item: InitiatedWithdrawal,
  l1: ethers.ContractRunner,
  portalGiven: Hex | undefined,
  at: { blockTag: ethers.BlockTag }
): Promise<WithdrawalStatus> {
  const base: WithdrawalStatus = {
    ...item,
    stage: "unknown",
    reason: "",
    portal: null,
    generation: null,
    proofs: [],
    finalized: null,
    relayed: null,
    failed: null,
  };
  const unknown = (reason: string): WithdrawalStatus => ({ ...base, stage: "unknown", reason });

  // The portal: given, or asked from the L1 messenger (the withdrawal's target).
  let portalAddr = portalGiven ? ethers.getAddress(portalGiven) : null;
  const messenger = new ethers.Contract(item.withdrawal.target, CROSS_DOMAIN_MESSENGER_ABI as string[], l1);
  if (!portalAddr) {
    for (const getter of ["portal", "PORTAL"]) {
      const r = await tryCall(() => messenger.getFunction(getter).staticCall(at));
      if (r.ok && r.value && r.value !== ethers.ZeroAddress) {
        portalAddr = ethers.getAddress(r.value as string);
        break;
      }
    }
    if (!portalAddr) {
      return unknown(
        `the withdrawal's target ${item.withdrawal.target} answers neither portal() nor PORTAL() on this L1: it is not the L1CrossDomainMessenger of this rollup, or the L1 is another chain`
      );
    }
  }
  base.portal = portalAddr;
  const portal = new ethers.Contract(portalAddr, OPTIMISM_PORTAL_ABI as string[], l1);

  // Which generation: a v9 portal names an AnchorStateRegistry.
  const asr = await tryCall(() => portal.getFunction("anchorStateRegistry").staticCall(at));
  if (asr.ok && asr.value && asr.value !== ethers.ZeroAddress) {
    base.generation = "registry";
    const version = await tryCall(() => portal.getFunction("version").staticCall(at));
    return unknown(
      `the portal ${portalAddr}${version.ok ? ` (version ${version.value})` : ""} is of a newer generation (op-contracts v9: an AnchorStateRegistry at ${asr.value} decides which dispute games count). The SDK reads only the October 2024 OptimismPortal2; use script/relay for this chain`
    );
  }
  const factory = await tryCall(() => portal.getFunction("disputeGameFactory").staticCall(at));
  if (!factory.ok) {
    return unknown(
      `${portalAddr} has no disputeGameFactory(): not an OptimismPortal2 with dispute games (a legacy L2OutputOracle portal, or not a portal)`
    );
  }
  base.generation = "portal";

  const h = item.withdrawalHash;
  const finalized = (await portal.getFunction("finalizedWithdrawals").staticCall(h, at)) as boolean;
  base.finalized = finalized;
  if (item.message) {
    const [relayed, failed] = await Promise.all([
      messenger.getFunction("successfulMessages").staticCall(item.message.messageHash, at) as Promise<boolean>,
      messenger.getFunction("failedMessages").staticCall(item.message.messageHash, at) as Promise<boolean>,
    ]);
    base.relayed = relayed;
    base.failed = failed;
  }
  if (finalized) {
    if (!item.message) return { ...base, stage: "finalized", reason: "finalized on L1 (a withdrawal without a cross-domain message)" };
    if (base.relayed) return { ...base, stage: "finalized", reason: "finalized on L1 and its message was relayed successfully" };
    if (base.failed) {
      return {
        ...base,
        stage: "failed-replayable",
        reason:
          "finalized on L1, but the message's call reverted there (FailedRelayedMessage); anyone can replay it with relayMessage on the L1 messenger, with the same arguments, once the cause is gone",
      };
    }
    return unknown(
      "finalized on the portal, but the L1 messenger records the message neither as relayed nor as failed (the messenger's own call reverted, e.g. an unsafe target): it cannot be replayed"
    );
  }
  if (base.relayed) {
    // A message can be relayed by a second withdrawal carrying the same message; not this one.
    return unknown("the message is recorded as relayed on L1 although this withdrawal is not finalized");
  }

  // Not finalized: proven?
  const n = Number(await portal.getFunction("numProofSubmitters").staticCall(h, at));
  const proofs: WithdrawalProof[] = [];
  for (let i = n - 1; i >= 0 && proofs.length < 16; i--) {
    const who = ethers.getAddress((await portal.getFunction("proofSubmitters").staticCall(h, i, at)) as string);
    if (proofs.some((p) => p.submitter === who)) continue;
    const [game, timestamp] = (await portal.getFunction("provenWithdrawals").staticCall(h, who, at)) as [string, bigint];
    if (timestamp === 0n) continue;
    const gameContract = new ethers.Contract(game, DISPUTE_GAME_ABI as string[], l1);
    const [statusRaw, blacklisted] = await Promise.all([
      gameContract.getFunction("status").staticCall(at) as Promise<bigint>,
      portal.getFunction("disputeGameBlacklist").staticCall(game, at) as Promise<boolean>,
    ]);
    const status = Number(statusRaw);
    proofs.push({
      submitter: who,
      game: ethers.getAddress(game),
      timestamp,
      gameStatus: GAME_STATUS[status] ?? `UNKNOWN(${status})`,
      blacklisted,
      usable: status !== 1 && !blacklisted,
    });
  }
  proofs.sort((a, b) => Number(b.usable) - Number(a.usable));
  base.proofs = proofs;
  if (proofs.length === 0) return { ...base, stage: "not-proven", reason: "not proven on L1 yet (prove it against a dispute game that covers its L2 block)" };
  if (proofs[0].usable) {
    return {
      ...base,
      stage: "proven",
      reason: `proven against game ${proofs[0].game} (${proofs[0].gameStatus}); not finalized yet: it can be finalized once the game is resolved for the defender and the delays have passed`,
    };
  }
  return {
    ...base,
    stage: "proven",
    reason: `proven only against unusable games (${proofs.map((p) => `${p.game}: ${p.blacklisted ? "blacklisted" : p.gameStatus}`).join(", ")}): it must be proven again`,
  };
}
