// ── EdmaClient ─────────────────────────────────────────────────────────────────
// Typed access to the trade stream: TradeSettlement, EDSD, the fee router and (through
// `client.pov`) the PoV gate.
//
// A client built on a Provider is read-only; built on a Signer it can also send transactions.
// Every write method waits until its transaction is mined. A revert, of a read or a write, is
// thrown as an `EdmaRevertError` that names the custom error (`EnforcedPause`, `GatePaused`,
// `MilestoneNotPending`, ...) and its arguments.

import { ethers } from "ethers";
import { EDSD_ABI, FEE_ROUTER_ABI, POV_GATE_ABI, TRADE_SETTLEMENT_ABI } from "./abis";
import {
  callView,
  canWrite,
  cloneWithWriteState,
  contractOf,
  latestBlockTimestamp,
  sendTx,
  writeStateOf,
  type Runner,
  type WriteOptions,
  type WriteState,
} from "./base";
import { deploymentAddress, optionalDeploymentAddress } from "./deployment";
import {
  toAllocation,
  toFeeConfig,
  toLock,
  toMarketMilestone,
  toMarketOrder,
  toMilestone,
  toOrder,
  toReceipt,
  toRecord,
  toRedemption,
} from "./convert";
import { decodeError, describeOutcome, explainError, extractRevertData, findEvent, type AddressBook } from "./decode";
import { subjectOf } from "./evidence";
import { centFee } from "./cents";
import { GateClient, simulateVerifyAs } from "./gate";
import { RoleAdmin } from "./roles";
import { AttestorSigner, isSignedFor } from "./signer";
import {
  Outcome,
  OrderStatus,
  LockState,
  AllocationStatus,
  type Allocation,
  type AmendedMilestoneInput,
  type MarketMilestone,
  type MarketMilestoneInput,
  type MarketOrder,
  RevokeReason,
  type Attestation,
  type Claim,
  type ClosedLoopState,
  type DecodedEvent,
  type ContractAddresses,
  type DeploymentFile,
  type EdsdBalances,
  type FeeConfig,
  type FeeQuote,
  type FeeTerms,
  type Hex,
  type Lock,
  type Milestone,
  type MilestoneFeeQuote,
  type MilestoneInput,
  type Order,
  type OrderFeeTerms,
  type PauseState,
  type PreflightProblem,
  type Receipt,
  type Record,
  type RecordAttestors,
  type Redemption,
  type RedemptionFee,
  type RedemptionFeeQuote,
  type SettleResult,
  type SimulatedVerdict,
  type TransferPreflight,
  type TxResult,
  type Verdict,
} from "./types";

export { TRADE_SETTLEMENT_ABI, POV_GATE_ABI, EDSD_ABI, FEE_ROUTER_ABI };

/** First address of the OP Stack predeploy range; none of them can be a USDvf participant. */
export const OP_STACK_PREDEPLOY_FIRST: Hex = "0x4200000000000000000000000000000000000000";
/** Last address of the OP Stack predeploy range (0x4200…0000 + 0x7ff), as the EDSD contract defines it. */
export const OP_STACK_PREDEPLOY_LAST: Hex = "0x42000000000000000000000000000000000007fF";

/**
 * Could `account` be admitted as a USDvf participant at all? Computed locally, with the token
 * contract's own rule: not the zero address, not the EDSD contract itself (`edsd`, when given),
 * not an OP Stack predeploy (0x4200…0000 – 0x4200…07ff; the L2StandardBridge 0x4200…0010 is one).
 * `admitParticipant` reverts `ParticipantNotAllowed` exactly when this is false.
 */
export function canBeParticipant(account: Hex, edsd?: Hex): boolean {
  const a = BigInt(ethers.getAddress(account));
  if (a === 0n) return false;
  if (edsd !== undefined && a === BigInt(ethers.getAddress(edsd))) return false;
  return !(a >= BigInt(OP_STACK_PREDEPLOY_FIRST) && a <= BigInt(OP_STACK_PREDEPLOY_LAST));
}

/**
 * Most gas an SDK market-order transaction is sent with: below the 16,777,216 (2^24) gas cap per
 * transaction that EIP-7825 nodes (and Hardhat) enforce.
 */
export const MARKET_GAS_LIMIT_CAP = 16_000_000n;

/**
 * The explicit gas limit the SDK sends with the market-order transactions whose gas grows with
 * the number of milestones. Node estimates of these calls overshoot by far (a 64-lot
 * `createMarketOrder` uses about 8.0 M gas, `eth_estimateGas` answers about 24 M, above the cap),
 * so the SDK does not ask the node. The formulas are linear in the counts, with margins of about
 * 25–60 % over the gas measured in the Hardhat network (packages/contracts
 * test/settlement/MarketplaceGas.test.js, Marketplace.amend.test.js), capped at
 * `MARKET_GAS_LIMIT_CAP`:
 *
 *   create  600,000 + 160,000 × lots                  (measured ≈ 343,000 + 121,300 × (lots − 1))
 *   fund    400,000 +  90,000 × lots                  (measured ≈ 237,000 +  61,800 × lots)
 *   cancel  250,000 +  50,000 × entries               (measured ≈  35,000 per pending milestone;
 *                                                      entries = getOrder().milestoneCount)
 *   amend   400,000 +  60,000 × replaced + 230,000 × new + 50,000 × allocations
 *
 * `lots` is the number of milestones of the call; `replaced` the PENDING milestones an amendment
 * replaces, `new` its entries and `allocations` the allocations they carry. A client made with
 * `withTxOptions({ gasLimit })` sends its own limit instead.
 */
export function marketGasLimit(
  kind: "create" | "fund" | "cancel" | "amend",
  counts: { lots?: number; entries?: number; replaced?: number; newMilestones?: number; allocations?: number }
): bigint {
  const n = (v: number | undefined) => BigInt(Math.max(0, Math.floor(v ?? 0)));
  let gas: bigint;
  if (kind === "create") gas = 600_000n + 160_000n * n(counts.lots);
  else if (kind === "fund") gas = 400_000n + 90_000n * n(counts.lots);
  else if (kind === "cancel") gas = 250_000n + 50_000n * n(counts.entries);
  else gas = 400_000n + 60_000n * n(counts.replaced) + 230_000n * n(counts.newMilestones) + 50_000n * n(counts.allocations);
  return gas > MARKET_GAS_LIMIT_CAP ? MARKET_GAS_LIMIT_CAP : gas;
}

/** Limits of market orders (constants of TradeSettlement). */
export interface MarketLimits {
  maxAllocationsPerMilestone: number;
  /** milestones of a market order not REPLACED */
  maxMarketMilestones: number;
  /** entries of a market order, REPLACED ones included */
  maxMilestoneEntries: number;
  /** highest value setMaxAdvanceBps accepts */
  maxAdvanceBpsLimit: number;
}

/** Supply-side counters of USDvf, in base units (6 decimals). */
export interface EdsdTotals {
  totalSupply: bigint;
  totalLocked: bigint;
  /** USDvf burned by settled redemptions: Σ (amount − fee) */
  totalRedeemed: bigint;
  /** redemption fees transferred to the fee recipient: Σ fee of settled redemptions (D-37) */
  totalRedemptionFees: bigint;
  totalReclaimed: bigint;
  /** USDvf escrowed in redemptions that are still pending */
  pendingRedemptions: bigint;
  redemptionCount: bigint;
}

/** What `EdmaClient.simulateSettle` returns. */
export interface SimulatedSettle extends SimulatedVerdict {
  settled: boolean;
  /** the id the receipt would get; zero hash when not settled */
  receiptId: Hex;
}

export class EdmaClient {
  readonly addresses: ContractAddresses;
  readonly runner: Runner;
  readonly settlement: ethers.Contract;
  readonly gate: ethers.Contract;
  readonly edsd: ethers.Contract;
  /** The PoV gate as a client: records, attestors, pause, revoke, record-hash checks. */
  readonly pov: GateClient;
  /** Roles of TradeSettlement: DEFAULT_ADMIN_ROLE, OPERATOR_ROLE, PAUSER_ROLE. */
  readonly settlementRoles: RoleAdmin;
  /** Roles of the EDSD contract: DEFAULT_ADMIN_ROLE, CONTROLLER_ROLE, REDEEMER_ROLE, PAUSER_ROLE. */
  readonly edsdRoles: RoleAdmin;

  private cachedAppId?: Hex;
  private cachedChainId?: bigint;
  private cachedFeeRouterRoles?: RoleAdmin;
  private cachedFeeRouter?: ethers.Contract;
  private cachedFeeCode?: Hex;
  private cachedRegistry?: ethers.Contract;
  private readonly book: AddressBook = {};
  /** @internal set on the copies `withTxOptions` returns */
  protected writeState?: WriteState;

  /**
   * @param addresses TradeSettlement, PoVGate and the EDSD contract (and optionally the FeeRouter)
   * @param runner    a Provider (read-only client) or a Signer connected to a provider
   */
  constructor(addresses: ContractAddresses, runner: Runner) {
    this.addresses = {
      settlement: ethers.getAddress(addresses.settlement),
      gate: ethers.getAddress(addresses.gate),
      edsd: ethers.getAddress(addresses.edsd),
    };
    this.runner = runner;
    this.settlement = contractOf("TradeSettlement", this.addresses.settlement, runner);
    this.gate = contractOf("PoVGate", this.addresses.gate, runner);
    this.edsd = contractOf("EDSD", this.addresses.edsd, runner);
    this.pov = new GateClient(this.addresses.gate, runner);
    this.settlementRoles = new RoleAdmin("TradeSettlement", this.addresses.settlement, runner);
    this.edsdRoles = new RoleAdmin("EDSD", this.addresses.edsd, runner);
    this.book[this.addresses.settlement] = "TradeSettlement";
    this.book[this.addresses.gate] = "PoVGate";
    this.book[this.addresses.edsd] = "EDSD";
    if (addresses.feeRouter) this.useFeeRouter(addresses.feeRouter);
  }

  /** Build a client from the TradeSettlement address alone; gate, EDSD contract and fee router are read from it. */
  static async connect(settlementAddress: Hex, runner: Runner): Promise<EdmaClient> {
    const settlement = contractOf("TradeSettlement", settlementAddress, runner);
    const [gate, edsd, feeRouter] = await Promise.all([settlement.gate(), settlement.edsd(), settlement.feeRouter()]);
    return new EdmaClient({ settlement: settlementAddress, gate, edsd, feeRouter }, runner);
  }

  /**
   * Build a client from the address file written by the deploy script: `contracts.TradeSettlement`,
   * `contracts.PoVGate`, `contracts.EDSD` (and `contracts.FeeRouter` when present). A missing key
   * throws a `DeploymentKeyError` naming it, like every other client's `fromDeployment`.
   */
  static fromDeployment(deployment: DeploymentFile, runner: Runner): EdmaClient {
    return new EdmaClient(
      {
        settlement: deploymentAddress(deployment, ["contracts.TradeSettlement"], "TradeSettlement"),
        gate: deploymentAddress(deployment, ["contracts.PoVGate"], "the PoV gate"),
        edsd: deploymentAddress(deployment, ["contracts.EDSD"], "the EDSD contract (USDvf)"),
        feeRouter: optionalDeploymentAddress(deployment, ["contracts.FeeRouter"]),
      },
      runner
    );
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
   * gas limit, fees, confirmations, finality. This client is not changed. The copy's `pov`,
   * `settlementRoles`, `edsdRoles` and `feeRouterRoles()` use the same options and share one
   * nonce counter: a `nonce` is used by the copy's first transaction, whichever client sends it,
   * and counted up by each one after it.
   *
   *   const r = await client.withTxOptions({ gasLimit: 900_000n, finality: "safe" }).settle(…);
   */
  withTxOptions(options: WriteOptions): EdmaClient {
    return cloneWithWriteState(this, writeStateOf(this.writeState, options));
  }

  /** @internal a copy that shares an existing write state */
  withWriteState(state: WriteState): EdmaClient {
    return cloneWithWriteState(this, state);
  }

  // ─── Reads: orders ──────────────────────────────────────────────────────────

  /** The PoV application id TradeSettlement is a consumer of (cached). */
  async appId(): Promise<Hex> {
    if (this.cachedAppId === undefined) this.cachedAppId = (await this.read("appId")) as Hex;
    return this.cachedAppId;
  }

  async getOrder(orderId: Hex): Promise<Order> {
    return toOrder(await this.read("getOrder", orderId));
  }

  async getMilestone(orderId: Hex, milestoneId: Hex): Promise<Milestone> {
    return toMilestone(await this.read("getMilestone", orderId, milestoneId));
  }

  async getMilestoneIds(orderId: Hex): Promise<Hex[]> {
    return Array.from((await this.read("getMilestoneIds", orderId)) as Hex[]);
  }

  /** The receipt of a settled milestone; all zero for an unknown id. */
  async getReceipt(receiptId: Hex): Promise<Receipt> {
    return toReceipt(await this.read("getReceipt", receiptId));
  }

  async orderCount(): Promise<bigint> {
    return this.read("orderCount");
  }

  async receiptCount(): Promise<bigint> {
    return this.read("receiptCount");
  }

  /** Where the two halves of every fee go. */
  async feeRecipients(): Promise<{ treasury: Hex; burnReserve: Hex }> {
    const [treasury, burnReserve] = await Promise.all([this.read("treasury"), this.read("burnReserve")]);
    return { treasury, burnReserve };
  }

  // ─── Reads: PoV ─────────────────────────────────────────────────────────────

  async getRecord(recordId: Hex): Promise<Record> {
    return toRecord(await callView(this.gate, "PoVGate", "getRecord", [recordId]));
  }

  /** Who attested a record and in which role, in submission order. */
  async getRecordAttestors(recordId: Hex): Promise<RecordAttestors> {
    return this.pov.getRecordAttestors(recordId);
  }

  async isRecordValid(recordId: Hex): Promise<boolean> {
    return callView(this.gate, "PoVGate", "isValid", [recordId]);
  }

  /** On-chain uniqueness key of a fact under a schema of the trade application (or `appId`). */
  async uniquenessKeyFor(schemaId: Hex, factHash: Hex, appId?: Hex): Promise<Hex> {
    return callView(this.gate, "PoVGate", "uniquenessKeyFor", [appId ?? (await this.appId()), schemaId, factHash]);
  }

  /**
   * The claim TradeSettlement will build for a milestone: application and schema are read from
   * the chain, the subject is derived, the two hashes are the caller's. This is what attestors sign.
   */
  async claimFor(orderId: Hex, milestoneId: Hex, povHash: Hex, factHash: Hex): Promise<Claim> {
    const [appId, milestone] = await Promise.all([this.appId(), this.getMilestone(orderId, milestoneId)]);
    if (milestone.schemaId === ethers.ZeroHash) {
      throw new Error(`milestone ${milestoneId} of order ${orderId} does not exist`);
    }
    return { appId, subject: subjectOf(orderId, milestoneId), schemaId: milestone.schemaId, povHash, factHash };
  }

  /** Timestamp of the latest block: the right `issuedAt` for a fresh attestation. */
  async latestBlockTimestamp(): Promise<number> {
    return latestBlockTimestamp(this.runner);
  }

  /**
   * The consumer every attestation for a milestone must be signed for: this TradeSettlement
   * contract (it is the one that calls `PoVGate.verify`).
   */
  get consumer(): Hex {
    return this.addresses.settlement;
  }

  /**
   * An attestation signer for milestones of THIS TradeSettlement: bound to the gate, the
   * runner's chain and this contract as consumer.
   */
  async attestorSigner(signer: ethers.Signer): Promise<AttestorSigner> {
    return new AttestorSigner(signer, await this.chainId(), this.addresses.gate, this.addresses.settlement);
  }

  /**
   * For each attestation, whether its signature recovers to its `attestor` for this claim AND
   * this TradeSettlement as consumer (the gate's check 3a, done locally). False means the gate
   * would answer FAIL_SIG / E_SIG_INVALID: wrong key, another claim, or signed for another consumer.
   */
  async checkSignatures(claim: Claim, attestations: readonly Attestation[]): Promise<boolean[]> {
    const chainId = await this.chainId();
    return attestations.map((a) => isSignedFor(chainId, this.addresses.gate, claim, this.addresses.settlement, a));
  }

  /** Chain id of the network the runner is connected to (cached). */
  async chainId(): Promise<bigint> {
    if (this.cachedChainId === undefined) {
      const provider = this.runner.provider;
      if (!provider) throw new Error("the runner has no provider");
      this.cachedChainId = (await provider.getNetwork()).chainId;
    }
    return this.cachedChainId;
  }

  // ─── Reads: EDSD ────────────────────────────────────────────────────────────

  /** USDvf balances of a holder: total, locked and free (`total = locked + free`). */
  async balancesOf(holder: Hex): Promise<EdsdBalances> {
    const [total, locked] = (await Promise.all([
      this.readEdsd("balanceOf", holder),
      this.readEdsd("lockedOf", holder),
    ])) as [bigint, bigint];
    return { total, locked, free: total - locked };
  }

  async freeBalanceOf(holder: Hex): Promise<bigint> {
    return this.readEdsd("freeBalanceOf", holder);
  }

  async lockedBalanceOf(holder: Hex): Promise<bigint> {
    return this.readEdsd("lockedOf", holder);
  }

  /**
   * Sum of the LOCKED locks minted by `controller` (default: this TradeSettlement). A settlement
   * contract must keep CONTROLLER_ROLE until this is zero.
   */
  async lockedByController(controller: Hex = this.addresses.settlement): Promise<bigint> {
    return this.readEdsd("lockedByController", controller);
  }

  /**
   * True once the admin of the EDSD contract used `reclaimFor` on `controller` (default: this TradeSettlement):
   * CONTROLLER_ROLE can never be granted to it again (`ControllerRetired`).
   */
  async isRetiredController(controller: Hex = this.addresses.settlement): Promise<boolean> {
    return this.readEdsd("isRetiredController", controller);
  }

  /**
   * A lock by its id. USDvf locks are per controller: `controller` is the contract that minted
   * the lock and defaults to this TradeSettlement. All zero (state NONE, controller zero) when
   * that controller never minted the id — in particular for an id only another controller used.
   */
  async getLock(lockId: Hex, controller: Hex = this.addresses.settlement): Promise<Lock> {
    return toLock(await this.readEdsd("getLock", controller, lockId));
  }

  /** The lock of a milestone: (this TradeSettlement, `subjectOf(orderId, milestoneId)`). */
  async lockOf(orderId: Hex, milestoneId: Hex): Promise<Lock> {
    return this.getLock(subjectOf(orderId, milestoneId));
  }

  /** A redemption by its id; state NONE for an unknown id. */
  async getRedemption(redemptionId: bigint): Promise<Redemption> {
    return toRedemption(await this.readEdsd("getRedemption", redemptionId));
  }

  async edsdTotals(): Promise<EdsdTotals> {
    const [totalSupply, totalLocked, totalRedeemed, totalRedemptionFees, totalReclaimed, pendingRedemptions, redemptionCount] =
      await Promise.all(
        [
          "totalSupply", "totalLocked", "totalRedeemed", "totalRedemptionFees", "totalReclaimed", "pendingRedemptions",
          "redemptionCount",
        ].map((m) => this.readEdsd(m))
      );
    return { totalSupply, totalLocked, totalRedeemed, totalRedemptionFees, totalReclaimed, pendingRedemptions, redemptionCount };
  }

  // ─── Reads: redemption fee (D-37) ───────────────────────────────────────────

  /** The redemption fee in force now: rate, recipient and the contract's maximum rate, read at one block. */
  async redemptionFee(): Promise<RedemptionFee> {
    const at = { blockTag: await this.blockNumber() };
    const [bps, recipient, maxBps] = await Promise.all([
      this.readEdsd("redemptionFeeBps", at),
      this.readEdsd("redemptionFeeRecipient", at),
      this.readEdsd("MAX_REDEMPTION_FEE_BPS", at),
    ]);
    return { bps: Number(bps), recipient, maxBps: Number(maxBps) };
  }

  /**
   * The fee a `requestRedemption(amount)` by `holder` would have fixed if it were made now:
   * `centFee(amount, bps)` (half up to the cent, as the contract's `CentMath.fee`), or 0 when
   * `holder` is the fee recipient. The rate can change before the request is mined; the fee
   * actually fixed is in `requestRedemption`'s result (and in `getRedemption(id).fee`).
   * `holder` defaults to this client's signer (no exemption when the client has none).
   */
  async quoteRedemptionFee(amount: bigint, holder?: Hex): Promise<RedemptionFeeQuote> {
    if (amount <= 0n) throw new RangeError(`quoteRedemptionFee: amount must be positive, got ${amount}`);
    const { bps, recipient } = await this.redemptionFee();
    const who = holder ?? (canWrite(this.runner) ? await (this.runner as ethers.Signer).getAddress() : undefined);
    const recipientExempt =
      who !== undefined && recipient !== ethers.ZeroAddress && ethers.getAddress(who) === ethers.getAddress(recipient);
    const fee = bps === 0 || recipientExempt ? 0n : centFee(amount, bps);
    return { amount, fee, net: amount - fee, bps, recipient, recipientExempt };
  }

  // ─── Reads: closed loop (D-30) ───────────────────────────────────────────────

  /**
   * True once the default admin called `openTransfers` (decision D-30). False at deployment:
   * USDvf is then a closed loop and only participants can receive it. One-way: never false again.
   */
  async transfersOpen(): Promise<boolean> {
    return this.readEdsd("transfersOpen");
  }

  /** True if `account` is on the participant list. The list matters only while `transfersOpen()` is false. */
  async isParticipant(account: Hex): Promise<boolean> {
    return this.readEdsd("isParticipant", account);
  }

  /**
   * Can `account` RECEIVE USDvf right now through the token's transfer rule (`transfer`,
   * `transferFrom`, `mintLocked`, fees at `release`, a pull by the bridge or the burn reserve)?
   * Computed by the SDK, not by the contract: `transfersOpen() || isParticipant(account)`, both
   * read at the same block. It does not look at the pause (`pauseState`) nor at the token's
   * other recipient rules (the zero address, the EDSD contract itself). Burns, the redemption
   * escrow and the return of a rejected redemption are exempt from the participant rule and
   * need no check. The SENDER is never checked: a removed participant keeps what it holds and
   * can still send it to a participant or redeem it.
   */
  async canReceive(account: Hex): Promise<boolean> {
    const at = { blockTag: await this.blockNumber() };
    const [open, participant] = await Promise.all([
      this.readEdsd("transfersOpen", at),
      this.readEdsd("isParticipant", account, at),
    ]);
    return Boolean(open) || Boolean(participant);
  }

  /** `transfersOpen` and, for each account, `isParticipant` and `canReceive` — one block. */
  async closedLoopState(accounts: readonly Hex[] = []): Promise<ClosedLoopState> {
    const at = { blockTag: await this.blockNumber() };
    const [open, ...flags] = (await Promise.all([
      this.readEdsd("transfersOpen", at),
      ...accounts.map((a) => this.readEdsd("isParticipant", a, at)),
    ])) as boolean[];
    return {
      transfersOpen: open,
      accounts: accounts.map((a, i) => ({
        account: ethers.getAddress(a),
        isParticipant: flags[i],
        canReceive: open || flags[i],
      })),
    };
  }

  /**
   * Would `transfer(to, amount)` from `from` (default: this client's signer) pass right now, and
   * if not, why? The token's views are read at one block and every problem is listed in the
   * order the token meets them (pause, closed loop, balance); when a sender is known the
   * transfer itself is also simulated as that address (`eth_call`), and the simulation decides
   * `ok` and `errorName`. A recipient that is not a participant while USDvf is closed is
   * reported as `RecipientNotParticipant`.
   */
  async checkTransfer(to: Hex, amount: bigint, from?: Hex): Promise<TransferPreflight> {
    const sender = from ? ethers.getAddress(from) : canWrite(this.runner) ? ethers.getAddress(await (this.runner as ethers.Signer).getAddress()) : null;
    const blockNumber = await this.blockNumber();
    const at = { blockTag: blockNumber };
    const problems: PreflightProblem[] = [];
    const add = (errorName: string, reason: string) => problems.push({ errorName, reason });
    const recipient = ethers.getAddress(to);
    const [paused, open, participant, free, locked] = await Promise.all([
      this.readEdsd("paused", at),
      this.readEdsd("transfersOpen", at),
      this.readEdsd("isParticipant", recipient, at),
      sender ? this.readEdsd("freeBalanceOf", sender, at) : Promise.resolve(null),
      sender ? this.readEdsd("lockedOf", sender, at) : Promise.resolve(null),
    ]);
    if (recipient === ethers.ZeroAddress) add("ERC20InvalidReceiver", "the recipient is the zero address");
    if (paused) add("EnforcedPause", "USDvf is paused: no transfer until the admin unpauses it");
    if (!open && recipient !== ethers.ZeroAddress && recipient !== this.addresses.edsd && !participant) {
      add(
        "RecipientNotParticipant",
        `${recipient} is not a participant and USDvf is in its closed loop (D-30): ${explainError("RecipientNotParticipant")}`
      );
    }
    if (recipient === this.addresses.edsd) add("InvalidRecipient", "the recipient is the EDSD contract: the USDvf would be stuck there");
    if (sender && free !== null && amount > free) {
      add(
        locked !== 0n ? "InsufficientFreeBalance" : "ERC20InsufficientBalance",
        `${sender} has ${ethers.formatUnits(free, 6)} free USDvf${locked ? ` (${ethers.formatUnits(locked, 6)} more is locked)` : ""}; ${ethers.formatUnits(amount, 6)} was asked for`
      );
    }
    const first = problems[0];
    if (!sender) {
      return { ok: problems.length === 0, errorName: first ? first.errorName : "", reason: first ? first.reason : "", problems, simulated: false, from: null };
    }
    const provider = this.runner.provider;
    if (!provider) throw new Error("the runner has no provider");
    const data = this.edsd.interface.encodeFunctionData("transfer", [recipient, amount]);
    try {
      await provider.call({ to: this.addresses.edsd, from: sender, data, blockTag: blockNumber });
      return { ok: true, errorName: "", reason: "", problems, simulated: true, from: sender };
    } catch (error) {
      if (extractRevertData(error) === null && (error as { code?: unknown } | null)?.code !== "CALL_EXCEPTION") throw error;
      const simulationError = decodeError(error);
      const errorName = simulationError ? simulationError.name : first ? first.errorName : "revert";
      const explained = problems.find((p) => p.errorName === errorName);
      const reason = explained
        ? explained.reason
        : simulationError
          ? `the transfer would revert: ${simulationError.message}`
          : `the transfer would revert: ${error instanceof Error ? error.message : String(error)}`;
      const ordered = explained ? [explained, ...problems.filter((p) => p !== explained)] : problems;
      return { ok: false, errorName, reason, problems: ordered, simulated: true, simulationError, from: sender };
    }
  }

  // ─── Reads: pause state ─────────────────────────────────────────────────────

  /**
   * Which of the three contracts a settlement goes through are paused. `settle` reverts while
   * any of them is: `EnforcedPause` (TradeSettlement or the EDSD contract) or `GatePaused` (the gate).
   */
  async pauseState(): Promise<PauseState> {
    const [settlement, edsd, gate] = await Promise.all([
      this.read("paused"),
      this.readEdsd("paused"),
      callView(this.gate, "PoVGate", "paused", []),
    ]);
    return { settlement, edsd, gate };
  }

  // ─── Reads: fees ────────────────────────────────────────────────────────────

  /** The FeeRouter contract TradeSettlement quotes from (read from the chain once). */
  async feeRouter(): Promise<ethers.Contract> {
    if (!this.cachedFeeRouter) this.useFeeRouter(await this.read("feeRouter"));
    return this.cachedFeeRouter!;
  }

  /** The fee code of a milestone release (`FeeRouter.FEE_MILESTONE`, cached). */
  async milestoneFeeCode(): Promise<Hex> {
    if (this.cachedFeeCode === undefined) {
      this.cachedFeeCode = (await callView(await this.feeRouter(), "FeeRouter", "FEE_MILESTONE", [])) as Hex;
    }
    return this.cachedFeeCode;
  }

  /** Roles of the FeeRouter (only DEFAULT_ADMIN_ROLE: the default admin alone changes fees). */
  async feeRouterRoles(): Promise<RoleAdmin> {
    if (!this.cachedFeeRouterRoles) {
      const router = await this.feeRouter();
      this.cachedFeeRouterRoles = new RoleAdmin("FeeRouter", await router.getAddress(), this.runner);
    }
    return this.writeState ? this.cachedFeeRouterRoles.withWriteState(this.writeState) : this.cachedFeeRouterRoles;
  }

  /**
   * `FeeRouter.quote`: the fee on `baseAmount` for an order of `orderTotal` that has already paid
   * `feesChargedSoFar`, under the fee router's CURRENT configuration for the corridor. This is
   * the quote for a PROSPECTIVE order (one that is not funded yet). For an existing order use
   * `quoteMilestoneFee`: a funded order pays on the terms fixed at funding, whatever the router
   * says now. `feeCode` defaults to the milestone fee.
   */
  async quoteFee(
    corridorId: Hex,
    baseAmount: bigint,
    orderTotal: bigint,
    feesChargedSoFar: bigint = 0n,
    feeCode?: Hex
  ): Promise<FeeQuote> {
    const router = await this.feeRouter();
    const code = feeCode ?? (await this.milestoneFeeCode());
    const r = await callView(router, "FeeRouter", "quote", [corridorId, code, baseAmount, orderTotal, feesChargedSoFar]);
    return { fee: r.fee, treasuryShare: r.treasuryShare, burnShare: r.burnShare };
  }

  /**
   * `FeeRouter.feeTerms`: the rate and cumulative cap in force NOW for (corridor, fee code) —
   * the corridor override if there is one, else the global fee. These are the terms `fundOrder`
   * would copy into an order funded now. Reverts `FeeCodeNotActive` for an unknown fee code.
   */
  async feeTerms(corridorId: Hex, feeCode?: Hex): Promise<FeeTerms> {
    const router = await this.feeRouter();
    const code = feeCode ?? (await this.milestoneFeeCode());
    const r = await callView(router, "FeeRouter", "feeTerms", [corridorId, code]);
    return { rateBps: Number(r.rateBps), cumulativeCapBps: Number(r.cumulativeCapBps) };
  }

  /** `FeeRouter.trancheCap`: the most a single tranche of `baseAmount` can pay (by tranche size). */
  async trancheCap(baseAmount: bigint): Promise<bigint> {
    return callView(await this.feeRouter(), "FeeRouter", "trancheCap", [baseAmount]);
  }

  /**
   * `FeeRouter.computeFee`: the fee arithmetic on explicit terms (pure; nothing is validated).
   * fee = min(baseAmount × rateBps / 10000, trancheCap, room left under orderTotal ×
   * cumulativeCapBps / 10000, baseAmount); burnShare = fee / 2; treasuryShare = fee − burnShare.
   */
  async computeFee(
    baseAmount: bigint,
    terms: FeeTerms,
    trancheCap: bigint,
    orderTotal: bigint,
    feesChargedSoFar: bigint = 0n
  ): Promise<FeeQuote> {
    const r = await callView(await this.feeRouter(), "FeeRouter", "computeFee", [
      baseAmount,
      terms.rateBps,
      trancheCap,
      terms.cumulativeCapBps,
      orderTotal,
      feesChargedSoFar,
    ]);
    return { fee: r.fee, treasuryShare: r.treasuryShare, burnShare: r.burnShare };
  }

  /**
   * The fee terms of an order. `fixed` is false (and both figures zero) until the order is
   * funded; `fundOrder` copies the router's terms of that moment and they never change after.
   */
  async feeTermsOf(orderId: Hex): Promise<OrderFeeTerms> {
    const r = await this.read("feeTermsOf", orderId);
    return { fixed: r.fixed_, rateBps: Number(r.rateBps), cumulativeCapBps: Number(r.cumulativeCapBps) };
  }

  /**
   * The most the fee of one milestone can be (USDvf base units), fixed at funding; zero until the
   * order is funded and for an unknown milestone.
   */
  async trancheFeeCapOf(orderId: Hex, milestoneId: Hex): Promise<bigint> {
    return this.read("trancheFeeCapOf", orderId, milestoneId);
  }

  /**
   * The fee `settle` would charge on a milestone, and what the supplier would receive.
   *   - An order that is FUNDED (or was): the terms FIXED at funding are used — `feeTermsOf`,
   *     `trancheFeeCapOf` and `FeeRouter.computeFee`, exactly as `settle` does. A later change of
   *     the fee router does not move this quote. (`termsFrom: "order"`)
   *   - An order that is not funded yet: the fee router's CURRENT terms for the order's corridor
   *     are used; they are what funding would fix if it happened now, and they can still change
   *     before it does. (`termsFrom: "router"`)
   * The order's total and the fees it has already paid are read from the chain.
   */
  async quoteMilestoneFee(orderId: Hex, milestoneId: Hex): Promise<MilestoneFeeQuote> {
    const [order, milestone, orderTerms] = await Promise.all([
      this.getOrder(orderId),
      this.getMilestone(orderId, milestoneId),
      this.feeTermsOf(orderId),
    ]);
    if (milestone.schemaId === ethers.ZeroHash) {
      throw new Error(`milestone ${milestoneId} of order ${orderId} does not exist`);
    }
    let terms: FeeTerms;
    let cap: bigint;
    if (orderTerms.fixed) {
      terms = { rateBps: orderTerms.rateBps, cumulativeCapBps: orderTerms.cumulativeCapBps };
      cap = await this.trancheFeeCapOf(orderId, milestoneId);
    } else {
      [terms, cap] = await Promise.all([this.feeTerms(order.corridorId), this.trancheCap(milestone.amount)]);
    }
    const quote = await this.computeFee(milestone.amount, terms, cap, order.totalValue, order.feesCharged);
    return {
      ...quote,
      ...terms,
      termsFrom: orderTerms.fixed ? "order" : "router",
      trancheCap: cap,
      trancheGross: milestone.amount,
      netToSupplier: milestone.amount - quote.fee,
    };
  }

  /**
   * The rate and cumulative cap in force for a corridor (the override if one is set, else the
   * global fee). Like `feeTerms` but never reverts: `active` is false for an unknown fee code.
   */
  async effectiveFee(corridorId: Hex, feeCode?: Hex): Promise<FeeConfig> {
    const router = await this.feeRouter();
    const code = feeCode ?? (await this.milestoneFeeCode());
    return toFeeConfig(await callView(router, "FeeRouter", "effectiveFee", [corridorId, code]));
  }

  /** Bounds of the fee configuration: highest rate and highest cumulative cap (basis points), burn share. */
  async feeLimits(): Promise<{ maxRateBps: number; maxCumulativeCapBps: number; burnRatioBps: number }> {
    const router = await this.feeRouter();
    const [maxRate, maxCap, burnRatio] = await Promise.all(
      ["MAX_RATE_BPS", "MAX_CUMULATIVE_CAP_BPS", "BURN_RATIO_BPS"].map((m) => callView(router, "FeeRouter", m, []))
    );
    return { maxRateBps: Number(maxRate), maxCumulativeCapBps: Number(maxCap), burnRatioBps: Number(burnRatio) };
  }

  // ─── Writes: fee router (default admin) ─────────────────────────────────────

  /**
   * FeeRouter default admin: set (or create) the global fee of a fee code. `rateBps` at most
   * MAX_RATE_BPS; `cumulativeCapBps` from 1 to MAX_CUMULATIVE_CAP_BPS (a cap of 0 is refused:
   * `InvalidCumulativeCap`). Affects quotes and orders funded afterwards, never a funded order.
   */
  async setGlobalFee(feeCode: Hex, rateBps: number, cumulativeCapBps: number): Promise<TxResult> {
    return sendTx(await this.feeRouter(), "FeeRouter", "setGlobalFee", [feeCode, rateBps, cumulativeCapBps], this.book, this.writeState);
  }

  /** FeeRouter default admin: override an active fee code in one corridor (same bounds as `setGlobalFee`). */
  async setCorridorOverride(corridorId: Hex, feeCode: Hex, rateBps: number, cumulativeCapBps: number): Promise<TxResult> {
    return sendTx(
      await this.feeRouter(),
      "FeeRouter",
      "setCorridorOverride",
      [corridorId, feeCode, rateBps, cumulativeCapBps],
      this.book,
      this.writeState
    );
  }

  /** FeeRouter default admin: remove a corridor override; the corridor falls back to the global fee. */
  async clearCorridorOverride(corridorId: Hex, feeCode: Hex): Promise<TxResult> {
    return sendTx(await this.feeRouter(), "FeeRouter", "clearCorridorOverride", [corridorId, feeCode], this.book, this.writeState);
  }

  // ─── Writes: orders ─────────────────────────────────────────────────────────

  /** Operator: create an order with its full milestone schedule. */
  async createOrder(
    orderId: Hex,
    supplier: Hex,
    corridorId: Hex,
    totalValue: bigint,
    milestones: MilestoneInput[]
  ): Promise<TxResult> {
    return this.write("createOrder", orderId, supplier, corridorId, totalValue, milestones);
  }

  /**
   * Operator: record that the buyer's funds arrived; mints the order as locked USDvf and fixes
   * the order's fee terms (event `OrderFeeTermsFixed`; read them back with `feeTermsOf`).
   */
  async fundOrder(orderId: Hex, paymentRef: Hex): Promise<TxResult> {
    return this.write("fundOrder", orderId, paymentRef);
  }

  /**
   * Verify the evidence of a milestone and, on PASS, release its USDvf — ONE transaction.
   * A rejected claim does not revert: the transaction is mined, the rejection is recorded
   * on-chain, and this returns `settled: false` with the outcome, its E_* reason and a sentence
   * explaining it. It does revert (an `EdmaRevertError`) for caller errors — unknown order or
   * milestone, milestone already settled or cancelled, order cancelled — and while
   * TradeSettlement, the EDSD contract or the gate is paused.
   */
  async settle(
    orderId: Hex,
    milestoneId: Hex,
    povHash: Hex,
    factHash: Hex,
    attestations: Attestation[]
  ): Promise<SettleResult> {
    // Read alongside the transaction, not after it: the order's corridor (fixed at createOrder)
    // and the two fee recipients, which tell the fee shares apart in the transaction's logs.
    const context = Promise.all([this.read("getOrder", orderId).then(toOrder), this.feeRecipients()]).catch(() => null);
    const tx = await this.write("settle", orderId, milestoneId, povHash, factHash, attestations);
    const settled = findEvent(tx.events, "MilestoneSettled", "TradeSettlement");
    if (settled) {
      const receiptId = settled.args.receiptId as Hex;
      return {
        settled: true,
        ...describeOutcome(Outcome.PASS, "PASS"),
        receiptId,
        recordId: settled.args.recordId as Hex,
        receipt: await this.receiptFromTransaction(tx, settled, orderId, milestoneId, povHash, await context),
        ...tx,
      };
    }
    const rejected = findEvent(tx.events, "SettlementRejected", "TradeSettlement");
    if (!rejected) {
      throw new Error(`settle: transaction ${tx.txHash} has neither MilestoneSettled nor SettlementRejected`);
    }
    return {
      settled: false,
      ...describeOutcome(rejected.args.outcome as bigint, rejected.args.reason as string),
      receiptId: ethers.ZeroHash,
      recordId: ethers.ZeroHash,
      ...tx,
    };
  }

  /**
   * What `settle` would return right now, without sending a transaction — the outcome AND its
   * E_* reason.
   *
   * `settle` itself returns only the outcome (the reason goes into events, which a simulation
   * does not have). The reason is derived, at the same block, the way the contract derives it:
   *   - order not FUNDED → E_ORDER_NOT_FUNDED; milestone frozen (and, for a market order, not
   *     on the arbiter path) → E_MILESTONE_FROZEN; the milestone's USDvf lock RECLAIMED
   *     (`EDSD.reclaimFor`) → E_LOCK_RECLAIMED; market order: approvers not the order's client
   *     and the milestone's independent organisation → E_APPROVER_MISMATCH, an ACCEPTED
   *     sub-supplier that cannot receive → E_SUBSUPPLIER_NOT_PARTICIPANT (TradeSettlement
   *     answers these itself, before asking the gate; organisations are read from the registry);
   *   - otherwise the claim TradeSettlement would build (on the arbiter path: under
   *     `arbitrationSchemaId`) is sent to `PoVGate.verify` in an
   *     `eth_call` made AS the TradeSettlement contract (`from` = its address), which returns
   *     the gate's full result including the reason.
   * Caller errors revert (an `EdmaRevertError`) exactly as `settle` would.
   */
  async simulateSettle(
    orderId: Hex,
    milestoneId: Hex,
    povHash: Hex,
    factHash: Hex,
    attestations: Attestation[],
    options: { blockTag?: number } = {}
  ): Promise<SimulatedSettle> {
    const provider = this.runner.provider;
    if (!provider) throw new Error("the runner has no provider");
    const blockNumber = options.blockTag ?? (await provider.getBlockNumber());
    const at = { blockTag: blockNumber };
    const r = await this.read("settle", orderId, milestoneId, povHash, factHash, attestations, at);
    const outcome = Number(r.outcome) as Outcome;
    if (r.settled) {
      return {
        settled: true,
        ...describeOutcome(Outcome.PASS, "PASS"),
        reasonFrom: "gate",
        receiptId: r.receiptId,
        blockNumber,
      };
    }
    const [order, milestone, appId] = await Promise.all([
      this.read("getOrder", orderId, at).then(toOrder),
      this.read("getMilestone", orderId, milestoneId, at).then(toMilestone),
      this.appId(),
    ]);
    let reason: string;
    let reasonFrom: "application" | "gate" = "application";
    const market = order.status === OrderStatus.FUNDED && ((await this.read("isMarketOrder", orderId, at)) as boolean);
    // A frozen market milestone: the arbiter path gives the claim's schema (zero when closed).
    const arbiterSchema = market && milestone.frozen ? await this.arbiterPathSchema(orderId, attestations, appId, at) : ethers.ZeroHash;
    if (order.status !== OrderStatus.FUNDED) reason = "E_ORDER_NOT_FUNDED";
    else if (milestone.frozen && arbiterSchema === ethers.ZeroHash) reason = "E_MILESTONE_FROZEN";
    else if (
      Number((await callView(this.edsd, "EDSD", "getLock", [this.addresses.settlement, subjectOf(orderId, milestoneId), at])).state) ===
      LockState.RECLAIMED
    ) {
      reason = "E_LOCK_RECLAIMED";
    } else if (market && !milestone.frozen && !(await this.approversMatch(orderId, milestoneId, attestations, appId, at))) {
      reason = "E_APPROVER_MISMATCH";
    } else if (market && !(await this.subSuppliersCanReceive(orderId, milestoneId, at))) {
      reason = "E_SUBSUPPLIER_NOT_PARTICIPANT";
    } else {
      const schemaId = milestone.frozen ? arbiterSchema : milestone.schemaId;
      const claim: Claim = { appId, subject: subjectOf(orderId, milestoneId), schemaId, povHash, factHash };
      const verdict = await simulateVerifyAs(this.gate, this.addresses.settlement, claim, attestations, blockNumber);
      if (verdict.outcome !== outcome) {
        throw new Error(
          `simulateSettle: settle answered ${Outcome[outcome]} but the gate answered ${verdict.outcomeName} ` +
            `[${verdict.reason}] at block ${blockNumber}`
        );
      }
      reason = verdict.reason;
      reasonFrom = "gate";
    }
    return {
      settled: false,
      ...describeOutcome(outcome, reason),
      reasonFrom,
      receiptId: ethers.ZeroHash,
      blockNumber,
    };
  }

  /** Operator: cancel one PENDING milestone of a FUNDED order (its locked USDvf is burned). Works while paused. */
  async cancelMilestone(orderId: Hex, milestoneId: Hex, refundRef: Hex): Promise<TxResult> {
    return this.write("cancelMilestone", orderId, milestoneId, refundRef);
  }

  /**
   * Operator: cancel an order (every PENDING milestone of a FUNDED order is reclaimed). Works while
   * paused. A market order is sent with an explicit gas limit (`marketGasLimit("cancel", …)`,
   * from its milestone entries); an ordinary order with the node's estimate.
   */
  async cancelOrder(orderId: Hex, refundRef: Hex): Promise<TxResult> {
    if (await this.isMarketOrder(orderId)) {
      const order = await this.getOrder(orderId);
      return this.writeWithGas(marketGasLimit("cancel", { entries: order.milestoneCount }), "cancelOrder", orderId, refundRef);
    }
    return this.write("cancelOrder", orderId, refundRef);
  }

  /** Operator: freeze or unfreeze a PENDING milestone. Works while paused. */
  async setFrozen(orderId: Hex, milestoneId: Hex, frozen: boolean, reason: string): Promise<TxResult> {
    return this.write("setFrozen", orderId, milestoneId, frozen, reason);
  }

  /**
   * Default admin: set the recipient of the treasury half of every fee (not the zero address,
   * not the EDSD contract). It must not be the supplier of an open order: the EDSD contract
   * refuses a fee paid to the lock's holder (`FeeRecipientIsHolder`), so that supplier's milestones could not settle.
   */
  async setTreasury(treasury: Hex): Promise<TxResult> {
    return this.write("setTreasury", treasury);
  }

  /** Default admin: set the recipient of the burn half of every fee. Same rules as `setTreasury`. */
  async setBurnReserve(burnReserve: Hex): Promise<TxResult> {
    return this.write("setBurnReserve", burnReserve);
  }

  /** PAUSER_ROLE: stop createOrder, fundOrder and settle. */
  async pauseSettlement(): Promise<TxResult> {
    return this.write("pause");
  }

  /** Default admin only: resume TradeSettlement. */
  async unpauseSettlement(): Promise<TxResult> {
    return this.write("unpause");
  }

  // ─── Market orders (SDK 0.8.0) ──────────────────────────────────────────────

  async isMarketOrder(orderId: Hex): Promise<boolean> {
    return this.read("isMarketOrder", orderId);
  }

  /** The market part of an order (all zero for an ordinary order). */
  async getMarketOrder(orderId: Hex): Promise<MarketOrder> {
    return toMarketOrder(await this.read("getMarketOrder", orderId));
  }

  async getMarketMilestone(orderId: Hex, milestoneId: Hex): Promise<MarketMilestone> {
    return toMarketMilestone(await this.read("getMarketMilestone", orderId, milestoneId));
  }

  /**
   * The allocations of a milestone in index order, with their derived statuses: PAID / LAPSED on
   * a SETTLED milestone, VOID on a CANCELLED or REPLACED one.
   */
  async getAllocations(orderId: Hex, milestoneId: Hex): Promise<Allocation[]> {
    const list = (await this.read("getAllocations", orderId, milestoneId)) as unknown[];
    return Array.from(list, (a, i) => toAllocation(a, i));
  }

  /** The most a market order created now may put into advance milestones, in basis points of its total. */
  async maxAdvanceBps(): Promise<number> {
    return Number(await this.read("maxAdvanceBps"));
  }

  /** The schema of arbiter decisions on frozen market milestones; zero hash = no arbiter path. */
  async arbitrationSchemaId(): Promise<Hex> {
    return this.read("arbitrationSchemaId");
  }

  /** Address of TradeSettlement's market module (TradeSettlementMarket, run only by DELEGATECALL). */
  async marketModule(): Promise<Hex> {
    return this.read("marketModule");
  }

  /** The fee codes of market orders: release fee and transfer fee on allocations. */
  async marketFeeCodes(): Promise<{ release: Hex; transfer: Hex }> {
    const [release, transfer] = await Promise.all([this.read("FEE_MARKET_RELEASE"), this.read("FEE_TRANSFER")]);
    return { release, transfer };
  }

  async marketLimits(): Promise<MarketLimits> {
    const [a, m, e, b] = await Promise.all(
      ["MAX_ALLOCATIONS_PER_MILESTONE", "MAX_MARKET_MILESTONES", "MAX_MILESTONE_ENTRIES", "MAX_ADVANCE_BPS_LIMIT"].map((k) => this.read(k))
    );
    return { maxAllocationsPerMilestone: Number(a), maxMarketMilestones: Number(m), maxMilestoneEntries: Number(e), maxAdvanceBpsLimit: Number(b) };
  }

  /**
   * The claim of the ARBITER PATH of a frozen market milestone: like `claimFor`, but under
   * `arbitrationSchemaId` instead of the milestone's schema. The arbiter signs this claim.
   * Throws when no arbitration schema is set.
   */
  async arbiterClaimFor(orderId: Hex, milestoneId: Hex, povHash: Hex, factHash: Hex): Promise<Claim> {
    const [claim, schemaId] = await Promise.all([this.claimFor(orderId, milestoneId, povHash, factHash), this.arbitrationSchemaId()]);
    if (schemaId === ethers.ZeroHash) throw new Error("no arbitration schema is set (TradeSettlement.arbitrationSchemaId is zero): there is no arbiter path");
    return { ...claim, schemaId };
  }

  /**
   * Operator: create a market order — explicit whole-cent milestone amounts summing to
   * `totalValue`, the client organisation, the arbiter organisation (zero hash: no arbiter path;
   * otherwise not the client's nor the supplier's organisation) and a group reference linking
   * orders of one contract. Sent with an explicit gas limit (`marketGasLimit("create", …)`).
   */
  async createMarketOrder(
    orderId: Hex,
    supplier: Hex,
    corridorId: Hex,
    totalValue: bigint,
    clientOrg: Hex,
    arbiterOrg: Hex,
    groupRef: Hex,
    milestones: MarketMilestoneInput[]
  ): Promise<TxResult> {
    const gas = marketGasLimit("create", { lots: milestones.length });
    return this.writeWithGas(gas, "createMarketOrder", orderId, supplier, corridorId, totalValue, clientOrg, arbiterOrg, groupRef, milestones);
  }

  /**
   * Operator: fund a market order. Reverts `FeeTermsMismatch` unless the fee router's rates now
   * equal the expected ones (release fee under FEE_MARKET_RELEASE, transfer fee under
   * FEE_TRANSFER); both are then fixed for the order (`OrderFeeTermsFixed`,
   * `TransferFeeTermsFixed`). Sent with an explicit gas limit computed from the order's
   * milestone count (`marketGasLimit("fund", …)`).
   */
  async fundMarketOrder(orderId: Hex, paymentRef: Hex, expectedReleaseRateBps: number, expectedTransferFeeBps: number): Promise<TxResult> {
    const order = await this.getOrder(orderId);
    const gas = marketGasLimit("fund", { lots: order.milestoneCount });
    return this.writeWithGas(gas, "fundMarketOrder", orderId, paymentRef, expectedReleaseRateBps, expectedTransferFeeBps);
  }

  /**
   * Operator: assign `amount` (whole cents) of a PENDING milestone's tranche to a sub-supplier,
   * OFFERED, or ACCEPTED when `accepted` (then `ref`, the consent reference, must be non-zero).
   * No USDvf moves. Returns the allocation's index (from `AllocationOffered`).
   */
  async allocate(
    orderId: Hex,
    milestoneId: Hex,
    subSupplier: Hex,
    amount: bigint,
    accepted: boolean,
    ref: Hex = ethers.ZeroHash
  ): Promise<TxResult & { index: number }> {
    const tx = await this.write("allocate", orderId, milestoneId, subSupplier, amount, accepted, ref);
    const event = findEvent(tx.events, "AllocationOffered", "TradeSettlement");
    if (!event) throw new Error(`allocate: transaction ${tx.txHash} has no AllocationOffered event`);
    return { ...tx, index: Number(event.args.index) };
  }

  /** Operator: OFFERED → ACCEPTED, recording the sub-supplier's consent `ref` (non-zero). */
  async acceptAllocation(orderId: Hex, milestoneId: Hex, index: number, ref: Hex): Promise<TxResult> {
    return this.write("acceptAllocation", orderId, milestoneId, index, ref);
  }

  /**
   * Operator: revoke an allocation. OFFERED: any reason. ACCEPTED: only SUB_SUPPLIER_CONSENT or
   * DISPUTE_DECISION, with a non-zero `ref`. Works while TradeSettlement is paused.
   */
  async revokeAllocation(orderId: Hex, milestoneId: Hex, index: number, reason: RevokeReason, ref: Hex): Promise<TxResult> {
    return this.write("revokeAllocation", orderId, milestoneId, index, reason, ref);
  }

  /**
   * Operator: term change of a funded market order — every PENDING milestone becomes REPLACED
   * (its lock reclaimed under `amendRef`, its allocations VOID) and `replacement` is created
   * (locks minted under `amendRef`, allocations ACCEPTED). An increase of the remaining amount
   * needs `topUpRef` (the client's top-up payment). Sent with an explicit gas limit
   * (`marketGasLimit("amend", …)`, from the order's PENDING milestones and the replacement).
   */
  async amendMilestones(
    orderId: Hex,
    replacement: AmendedMilestoneInput[],
    amendRef: Hex,
    topUpRef: Hex = ethers.ZeroHash
  ): Promise<TxResult> {
    const order = await this.getOrder(orderId);
    const gas = marketGasLimit("amend", {
      replaced: order.openCount,
      newMilestones: replacement.length,
      allocations: replacement.reduce((n, m) => n + m.allocations.length, 0),
    });
    return this.writeWithGas(gas, "amendMilestones", orderId, replacement, amendRef, topUpRef);
  }

  /** Default admin: the advance limit for market orders created from now on (≤ MAX_ADVANCE_BPS_LIMIT; 0 refuses advances). */
  async setMaxAdvanceBps(bps: number): Promise<TxResult> {
    return this.write("setMaxAdvanceBps", bps);
  }

  /**
   * Default admin: the schema of arbiter decisions (active, global, one required role and one
   * attestation); zero hash closes the arbiter path for every order.
   */
  async setArbitrationSchema(schemaId: Hex): Promise<TxResult> {
    return this.write("setArbitrationSchema", schemaId);
  }

  // ─── Writes: EDSD ───────────────────────────────────────────────────────────

  /** Holder: transfer free USDvf. */
  async transfer(to: Hex, amount: bigint): Promise<TxResult> {
    return this.writeEdsd("transfer", to, amount);
  }

  /**
   * Holder: ask to redeem free USDvf. The whole amount is escrowed until the redemption is settled
   * or rejected. `fee` is the redemption fee this request fixed (D-37; 0 while the rate is 0):
   * settlement burns `amount − fee` and pays `fee` to the fee recipient. Quote it beforehand with
   * `quoteRedemptionFee`.
   */
  async requestRedemption(amount: bigint, payoutRef: Hex): Promise<TxResult & { redemptionId: bigint; fee: bigint }> {
    const tx = await this.writeEdsd("requestRedemption", amount, payoutRef);
    const event = findEvent(tx.events, "RedemptionRequested", "EDSD");
    if (!event) throw new Error(`requestRedemption: transaction ${tx.txHash} has no RedemptionRequested event`);
    return { ...tx, redemptionId: event.args.redemptionId as bigint, fee: event.args.fee as bigint };
  }

  /**
   * REDEEMER_ROLE: the payout was made. Burns `amount − fee` (`burned`) and transfers the fee fixed
   * at request to the current fee recipient (`fee`). With a fee it reverts `RecipientNotParticipant`
   * while the recipient is not a participant of the closed loop, and `ERC20InvalidReceiver` while
   * no recipient is set; the redemption then stays pending.
   */
  async settleRedemption(redemptionId: bigint): Promise<TxResult & { burned: bigint; fee: bigint }> {
    const tx = await this.writeEdsd("settleRedemption", redemptionId);
    const event = findEvent(tx.events, "RedemptionSettled", "EDSD");
    if (!event) throw new Error(`settleRedemption: transaction ${tx.txHash} has no RedemptionSettled event`);
    return { ...tx, burned: event.args.burned as bigint, fee: event.args.fee as bigint };
  }

  /** REDEEMER_ROLE: the payout cannot be made; return the whole escrowed USDvf, no fee. Works while USDvf is paused. */
  async rejectRedemption(redemptionId: bigint, reason: string): Promise<TxResult> {
    return this.writeEdsd("rejectRedemption", redemptionId, reason);
  }

  /**
   * Default admin of the EDSD contract: set the redemption fee (D-37) for requests made from now
   * on — `bps` at most `MAX_REDEMPTION_FEE_BPS` (100), `recipient` a participant while USDvf is
   * closed (not the zero address when `bps` > 0, never the EDSD contract or an OP Stack
   * predeploy). `(0, ZeroAddress)` switches the fee off. Pending requests keep their fee.
   */
  async setRedemptionFee(bps: number, recipient: Hex): Promise<TxResult> {
    return this.writeEdsd("setRedemptionFee", bps, recipient);
  }

  /**
   * Default admin of the EDSD contract: burn the LOCKED lock (`controller`, `lockId`) of a controller that
   * no longer holds CONTROLLER_ROLE — the way to unwind the locks a retired settlement contract
   * left behind (same effect and event as the controller's own reclaim; works while USDvf is
   * paused). Reverts `ControllerStillActive` while `controller` holds the role. `refundRef`
   * is the reference of the off-chain refund (non-zero).
   */
  async reclaimFor(controller: Hex, lockId: Hex, refundRef: Hex): Promise<TxResult> {
    return this.writeEdsd("reclaimFor", controller, lockId, refundRef);
  }

  // ─── Writes: closed loop (D-30, default admin of the EDSD contract) ─────────

  /**
   * Default admin: admit `account` as a participant (it may receive USDvf while the token is
   * closed). Idempotent: no event when it already is one. Reverts `ParticipantNotAllowed` for the
   * zero address, the EDSD contract or an OP Stack predeploy (see `canBeParticipant`).
   */
  async admitParticipant(account: Hex): Promise<TxResult> {
    return this.writeEdsd("admitParticipant", account);
  }

  /** Default admin: `admitParticipant` for each account, all or nothing; one `ParticipantSet` per newly admitted account. */
  async admitParticipants(accounts: readonly Hex[]): Promise<TxResult> {
    return this.writeEdsd("admitParticipants", [...accounts]);
  }

  /**
   * Default admin: remove `account` from the participants. Idempotent. Its balance and locks
   * stay; it can still release, redeem and send to participants, but no longer receive while
   * the token is closed.
   */
  async removeParticipant(account: Hex): Promise<TxResult> {
    return this.writeEdsd("removeParticipant", account);
  }

  /** Default admin: `removeParticipant` for each account. */
  async removeParticipants(accounts: readonly Hex[]): Promise<TxResult> {
    return this.writeEdsd("removeParticipants", [...accounts]);
  }

  /**
   * Default admin: end the closed loop FOR GOOD (`TransfersOpened`); any address can receive
   * USDvf from then on and the participant list is no longer read. One-way: there is no way to
   * close again; a second call reverts `TransfersAlreadyOpen`. Works while USDvf is paused.
   */
  async openTransfers(): Promise<TxResult> {
    return this.writeEdsd("openTransfers");
  }

  /** PAUSER_ROLE: stop every USDvf movement except reclaim, reclaimFor and rejectRedemption. */
  async pauseEdsd(): Promise<TxResult> {
    return this.writeEdsd("pause");
  }

  /** Default admin only: resume USDvf. */
  async unpauseEdsd(): Promise<TxResult> {
    return this.writeEdsd("unpause");
  }

  // ─── Verdicts ───────────────────────────────────────────────────────────────

  /** Names and a one-sentence explanation for an outcome and its reason code. */
  describe(outcome: Outcome | number | bigint, reason: string): Verdict {
    return describeOutcome(outcome, reason);
  }

  // ─── Internal ───────────────────────────────────────────────────────────────

  /**
   * The receipt of a settlement, from the mined transaction itself: ids, supplier and amounts
   * from `MilestoneSettled`, the treasury and burn-reserve shares from the USDvf `Transfer`s the
   * release made (treasury first, then burn reserve; a zero share makes none), `povHash` from
   * the call, `settledAt` from the block the transaction is in (read by its hash). Only when
   * the shares cannot be told apart from the logs (both recipients the same address and one
   * share zero, or a recipient changed while the transaction was pending) is `getReceipt` read,
   * pinned to the transaction's block.
   */
  private async receiptFromTransaction(
    tx: TxResult,
    settled: DecodedEvent,
    orderId: Hex,
    milestoneId: Hex,
    povHash: Hex,
    context: [Order, { treasury: Hex; burnReserve: Hex }] | null
  ): Promise<Receipt> {
    const a = settled.args;
    const receiptId = a.receiptId as Hex;
    const pinned = async () =>
      toReceipt(await callView(this.settlement, "TradeSettlement", "getReceipt", [receiptId, { blockTag: tx.blockNumber }]));
    if (!context) return pinned();
    const [order, { treasury, burnReserve }] = context;
    const supplier = ethers.getAddress(a.supplier as string);
    const fee = a.fee as bigint;
    const shares = tx.events.filter(
      (e) => e.contract === "EDSD" && e.name === "Transfer" && ethers.getAddress(e.args.from as string) === supplier
    );
    const to = shares.map((e) => ethers.getAddress(e.args.to as string));
    const value = shares.map((e) => e.args.value as bigint);
    let split: [bigint, bigint] | null = null;
    if (shares.length === 0 && fee === 0n) split = [0n, 0n];
    else if (shares.length === 2 && to[0] === treasury && to[1] === burnReserve) split = [value[0], value[1]];
    else if (shares.length === 1 && to[0] === treasury && to[0] !== burnReserve) split = [value[0], 0n];
    else if (shares.length === 1 && to[0] === burnReserve && to[0] !== treasury) split = [0n, value[0]];
    if (!split || split[0] + split[1] !== fee || order.corridorId === ethers.ZeroHash) return pinned();
    const provider = this.runner.provider;
    if (!provider) throw new Error("the runner has no provider");
    const block = await provider.getBlock(tx.blockHash);
    if (!block) return pinned();
    return {
      receiptId,
      recordId: a.recordId as Hex,
      orderId,
      milestoneId,
      corridorId: order.corridorId,
      povHash,
      supplier,
      trancheGross: a.trancheGross as bigint,
      fee,
      treasuryAmount: split[0],
      burnReserveAmount: split[1],
      netToSupplier: a.netToSupplier as bigint,
      settledAt: block.timestamp,
    };
  }

  /** Organisation of an attestor of the trade application (zero hash for an unknown key). */
  private async orgOf(appId: Hex, attestor: Hex, at: { blockTag: number }): Promise<Hex> {
    if (this.cachedRegistry === undefined) {
      const registry = (await callView(this.gate, "PoVGate", "registry", [])) as Hex;
      this.cachedRegistry = contractOf("PoVRegistry", registry, this.runner);
    }
    return (await callView(this.cachedRegistry, "PoVRegistry", "getAttestor", [appId, attestor, at])).orgId;
  }

  /** TradeSettlement._arbitrationSchemaFor, read at `at`. */
  private async arbiterPathSchema(orderId: Hex, attestations: readonly Attestation[], appId: Hex, at: { blockTag: number }): Promise<Hex> {
    const [mo, schemaId] = await Promise.all([this.read("getMarketOrder", orderId, at), this.read("arbitrationSchemaId", at)]);
    if (mo.arbiterOrg === ethers.ZeroHash || schemaId === ethers.ZeroHash || attestations.length !== 1) return ethers.ZeroHash;
    return (await this.orgOf(appId, attestations[0].attestor, at)) === mo.arbiterOrg ? schemaId : ethers.ZeroHash;
  }

  /** TradeSettlement._approversMatch, read at `at`. */
  private async approversMatch(orderId: Hex, milestoneId: Hex, attestations: readonly Attestation[], appId: Hex, at: { blockTag: number }): Promise<boolean> {
    const [mo, mm] = await Promise.all([this.read("getMarketOrder", orderId, at), this.read("getMarketMilestone", orderId, milestoneId, at)]);
    const orgs = await Promise.all(attestations.map((a) => this.orgOf(appId, a.attestor, at)));
    if (mm.independentOrg === ethers.ZeroHash) return orgs.length === 1 && orgs[0] === mo.clientOrg;
    if (orgs.length !== 2) return false;
    return (orgs[0] === mo.clientOrg && orgs[1] === mm.independentOrg) || (orgs[0] === mm.independentOrg && orgs[1] === mo.clientOrg);
  }

  /** TradeSettlement._subSuppliersCanReceive, read at `at`. */
  private async subSuppliersCanReceive(orderId: Hex, milestoneId: Hex, at: { blockTag: number }): Promise<boolean> {
    const list = (await this.read("getAllocations", orderId, milestoneId, at)) as { subSupplier: Hex; status: bigint }[];
    const accepted = list.filter((a) => Number(a.status) === AllocationStatus.ACCEPTED);
    if (accepted.length === 0) return true;
    if (await this.readEdsd("transfersOpen", at)) return true;
    for (const a of accepted) if (!(await this.readEdsd("isParticipant", a.subSupplier, at))) return false;
    return true;
  }

  private useFeeRouter(address: Hex): void {
    const feeRouter = ethers.getAddress(address);
    this.addresses.feeRouter = feeRouter;
    this.cachedFeeRouter = contractOf("FeeRouter", feeRouter, this.runner);
    this.book[feeRouter] = "FeeRouter";
  }

  private async blockNumber(): Promise<number> {
    const provider = this.runner.provider;
    if (!provider) throw new Error("the runner has no provider");
    return provider.getBlockNumber();
  }

  private read(method: string, ...args: unknown[]): Promise<any> {
    return callView(this.settlement, "TradeSettlement", method, args);
  }

  private readEdsd(method: string, ...args: unknown[]): Promise<any> {
    return callView(this.edsd, "EDSD", method, args);
  }

  private write(method: string, ...args: unknown[]): Promise<TxResult> {
    return sendTx(this.settlement, "TradeSettlement", method, args, this.book, this.writeState);
  }

  /**
   * `write` with an explicit gas limit, unless this client's write options carry one of their
   * own (theirs wins). The nonce counter of a `withTxOptions` copy is kept.
   */
  private async writeWithGas(gasLimit: bigint, method: string, ...args: unknown[]): Promise<TxResult> {
    const state = this.writeState;
    if (state?.options.gasLimit !== undefined) return this.write(method, ...args);
    const temp: WriteState = { options: { ...(state?.options ?? {}), gasLimit }, nextNonce: state?.nextNonce };
    const result = await sendTx(this.settlement, "TradeSettlement", method, args, this.book, temp);
    if (state && state.nextNonce !== undefined) state.nextNonce = temp.nextNonce;
    return result;
  }

  private writeEdsd(method: string, ...args: unknown[]): Promise<TxResult> {
    return sendTx(this.edsd, "EDSD", method, args, this.book, this.writeState);
  }
}
