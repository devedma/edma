// ── GateClient ─────────────────────────────────────────────────────────────────
// The PoV gate: records, their attestors, the emergency stop, revocation, and the off-chain
// re-computation of a record's hash.

import { ethers } from "ethers";
import { ContractClient, wrapError, type Runner } from "./base";
import type { DeploymentFile } from "./types";
import { deploymentAddress } from "./deployment";
import { toRecord } from "./convert";
import { describeOutcome, findEvent } from "./decode";
import { attestorsHashOf, recordHashOf } from "./evidence";
import { AttestorSigner, requireConsumer } from "./signer";
import {
  Outcome,
  type Attestation,
  type AttestorsCheck,
  type Claim,
  type Hex,
  type Record,
  type RecordAttestors,
  type RecordHashCheck,
  type TxResult,
  type Verdict,
} from "./types";

/** Result of `GateClient.verify` (for a consumer that talks to the gate directly). */
export interface VerifyResult extends TxResult, Verdict {
  passed: boolean;
  /** zero hash when the claim failed */
  recordId: Hex;
  /** zero hash when the claim failed */
  uniquenessKey: Hex;
}

/** What a simulated `PoVGate.verify` returns: the full PoVTypes.Result, read as a verdict. */
export interface SimulatedVerify extends Verdict {
  passed: boolean;
  /** the id the record would get; zero hash when the claim fails */
  recordId: Hex;
  /** the uniqueness key of the fact; zero hash when the schema does not exist */
  uniquenessKey: Hex;
}

/**
 * Simulate `PoVGate.verify(claim, attestations)` AS `consumer` — an `eth_call` whose `from` is
 * the consumer contract (TradeSettlement, EnergyApplication) — and return the full result,
 * including the E_* reason, which a transaction only puts in its events. Nothing is sent and no
 * key of the consumer is needed. `blockTag` pins the block the call is made at.
 *
 * This is how the clients give a reason for a simulated rejection: the gate's verdict depends
 * only on the claim, the attestations, the caller and the chain state, so the gate answers the
 * consumer's `eth_call` exactly as it would answer the consumer inside a transaction mined on
 * that state. Caller errors revert (decoded): `GatePaused`, `NotConsumer`, `TooManyAttestations`.
 */
export async function simulateVerifyAs(
  gate: ethers.Contract,
  consumer: Hex,
  claim: Claim,
  attestations: readonly Attestation[],
  blockTag?: number | string
): Promise<SimulatedVerify> {
  const provider = gate.runner?.provider;
  if (!provider) throw new Error("the runner has no provider");
  const from = requireConsumer(consumer, "simulateVerifyAs");
  const fn = gate.interface.getFunction("verify")!;
  const data = gate.interface.encodeFunctionData(fn, [claim, attestations]);
  let returned: string;
  try {
    // Through the provider, not the contract's runner: a Signer refuses a `from` other than itself.
    returned = await provider.call({ to: await gate.getAddress(), from, data, blockTag });
  } catch (error) {
    throw wrapError("PoVGate.verify", error);
  }
  const [r] = gate.interface.decodeFunctionResult(fn, returned);
  return {
    ...describeOutcome(r.outcome, r.reason),
    passed: Number(r.outcome) === Outcome.PASS,
    recordId: r.recordId,
    uniquenessKey: r.uniquenessKey,
  };
}

export class GateClient extends ContractClient {
  constructor(address: Hex, runner: Runner) {
    super("PoVGate", address, runner);
  }

  /** From the address file: `contracts.PoVGate`. */
  static fromDeployment(deployment: DeploymentFile, runner: Runner): GateClient {
    return new GateClient(deploymentAddress(deployment, ["contracts.PoVGate"], "the PoV gate"), runner);
  }

  // ─── Reads ──────────────────────────────────────────────────────────────────

  /** True while `verify` is stopped for every application. */
  async paused(): Promise<boolean> {
    return this.view("paused");
  }

  async registryAddress(): Promise<Hex> {
    return this.view("registry");
  }

  async ledgerAddress(): Promise<Hex> {
    return this.view("ledger");
  }

  async domainSeparator(): Promise<Hex> {
    return this.view("DOMAIN_SEPARATOR");
  }

  async recordCount(): Promise<bigint> {
    return this.view("recordCount");
  }

  /** The record with its eleven fields; all zero (status NONE) for an unknown id. */
  async getRecord(recordId: Hex): Promise<Record> {
    return toRecord(await this.view("getRecord", recordId));
  }

  /** Who attested the record and in which role, in submission order. */
  async getRecordAttestors(recordId: Hex): Promise<RecordAttestors> {
    const r = await this.view("getRecordAttestors", recordId);
    return { attestors: Array.from(r.attestors as Hex[]), roles: Array.from(r.roles as Hex[]) };
  }

  async isValid(recordId: Hex): Promise<boolean> {
    return this.view("isValid", recordId);
  }

  /** The record currently held by (appId, subject), valid or revoked; zero hash if none. */
  async recordOf(appId: Hex, subject: Hex): Promise<Hex> {
    return this.view("recordOf", appId, subject);
  }

  /** On-chain uniqueness key of a fact under a schema (reverts SchemaNotFound for an unknown schema). */
  async uniquenessKeyFor(appId: Hex, schemaId: Hex, factHash: Hex): Promise<Hex> {
    return this.view("uniquenessKeyFor", appId, schemaId, factHash);
  }

  /**
   * The digest the gate recomputes for an attestation made for `consumer` (compare with
   * `attestationDigest` of signer.ts).
   */
  async attestationDigest(
    claim: Claim,
    role: Hex,
    consumer: Hex,
    issuedAt: number,
    expiresAt: number
  ): Promise<Hex> {
    return this.view(
      "attestationDigest",
      claim,
      role,
      requireConsumer(consumer, "GateClient.attestationDigest"),
      issuedAt,
      expiresAt
    );
  }

  /** Upper bound on attestations per claim (16); `verify` reverts above it. */
  async maxAttestations(): Promise<number> {
    return Number(await this.view("MAX_ATTESTATIONS"));
  }

  /** `gate.recordHash(recordId)` as the chain computes it (reverts RecordNotFound for an unknown id). */
  async recordHash(recordId: Hex): Promise<Hex> {
    return this.view("recordHash", recordId);
  }

  /** `gate.attestorsHashOf(attestors, roles)` as the chain computes it. */
  async attestorsHashOnChain(attestors: readonly Hex[], roles: readonly Hex[]): Promise<Hex> {
    return this.view("attestorsHashOf", attestors, roles);
  }

  /**
   * Recompute the record's hash here, from its fields, the chain id and this gate's address,
   * and compare it with the gate's own `recordHash`.
   */
  async checkRecordHash(recordId: Hex): Promise<RecordHashCheck> {
    const [record, onChain, chainId] = await Promise.all([
      this.getRecord(recordId),
      this.recordHash(recordId),
      this.chainId(),
    ]);
    const computed = recordHashOf(chainId, this.address, record);
    return { ok: computed === onChain, computed, onChain, record };
  }

  /** Recompute the hash of the record's attestor list and compare it with `record.attestorsHash`. */
  async checkAttestors(recordId: Hex): Promise<AttestorsCheck> {
    const [record, list] = await Promise.all([this.getRecord(recordId), this.getRecordAttestors(recordId)]);
    const computed = attestorsHashOf(list.attestors, list.roles);
    return { ok: computed === record.attestorsHash, computed, expected: record.attestorsHash, ...list };
  }

  /**
   * An attestation signer bound to this gate, the runner's chain and `consumer`: the contract
   * that will call `verify` with what it signs. The consumer is required — the gate does not
   * know which application a signer works for. `EdmaClient.attestorSigner` and
   * `EnergyClient.attestorSigner` pass their own contract.
   */
  async attestorSigner(signer: ethers.Signer, consumer: Hex): Promise<AttestorSigner> {
    return new AttestorSigner(
      signer,
      await this.chainId(),
      this.address,
      requireConsumer(consumer, "GateClient.attestorSigner")
    );
  }

  // ─── Writes ─────────────────────────────────────────────────────────────────

  /** Guardian or network admin: stop `verify` for every application. */
  async pause(): Promise<TxResult> {
    return this.send("pause");
  }

  /** Network admin only: resume `verify`. */
  async unpause(): Promise<TxResult> {
    return this.send("unpause");
  }

  /**
   * Owner of the record's application, or the network admin: mark a VALID record REVOKED.
   * Works while the gate is paused. The uniqueness key stays claimed.
   */
  async revoke(recordId: Hex, reason: string): Promise<TxResult> {
    return this.send("revoke", recordId, reason);
  }

  /**
   * A registered consumer verifies a claim directly at the gate. A failed verification does not
   * revert: the result carries the outcome and its E_* reason. (Applications such as
   * TradeSettlement call the gate themselves; use their clients instead.)
   */
  async verify(claim: Claim, attestations: Attestation[]): Promise<VerifyResult> {
    const tx = await this.send("verify", claim, attestations);
    const passed = findEvent(tx.events, "ClaimPassed", "PoVGate");
    if (passed) {
      return {
        ...tx,
        ...describeOutcome(Outcome.PASS, "PASS"),
        passed: true,
        recordId: passed.args.recordId as Hex,
        uniquenessKey: passed.args.uniquenessKey as Hex,
      };
    }
    const failed = findEvent(tx.events, "ClaimFailed", "PoVGate");
    if (!failed) throw new Error(`PoVGate.verify: transaction ${tx.txHash} has neither ClaimPassed nor ClaimFailed`);
    return {
      ...tx,
      ...describeOutcome(failed.args.outcome as bigint, failed.args.reason as string),
      passed: false,
      recordId: ethers.ZeroHash,
      uniquenessKey: ethers.ZeroHash,
    };
  }

  /**
   * What `verify` would return right now for the runner's own address (a consumer that talks
   * to the gate directly), without sending a transaction.
   */
  async simulateVerify(claim: Claim, attestations: Attestation[]): Promise<SimulatedVerify> {
    const r = await this.view("verify", claim, attestations);
    return {
      ...describeOutcome(r.outcome, r.reason),
      passed: Number(r.outcome) === Outcome.PASS,
      recordId: r.recordId,
      uniquenessKey: r.uniquenessKey,
    };
  }

  /**
   * What `verify` would return to `consumer` (a consumer CONTRACT such as TradeSettlement):
   * an `eth_call` made as that contract. See `simulateVerifyAs`.
   */
  async simulateVerifyAs(
    consumer: Hex,
    claim: Claim,
    attestations: Attestation[],
    blockTag?: number | string
  ): Promise<SimulatedVerify> {
    return simulateVerifyAs(this.contract, consumer, claim, attestations, blockTag);
  }
}
