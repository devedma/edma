// ── GateClient ─────────────────────────────────────────────────────────────────
// The PoV gate: records, their attestors, the emergency stop, revocation, and the off-chain
// re-computation of a record's hash.

import { ethers } from "ethers";
import { ContractClient, type Runner } from "./base";
import { toRecord } from "./convert";
import { describeOutcome, findEvent } from "./decode";
import { attestorsHashOf, recordHashOf } from "./evidence";
import { AttestorSigner } from "./signer";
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

export class GateClient extends ContractClient {
  constructor(address: Hex, runner: Runner) {
    super("PoVGate", address, runner);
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

  /** The digest the gate recomputes for an attestation (compare with `attestationDigest` of signer.ts). */
  async attestationDigest(claim: Claim, role: Hex, issuedAt: number, expiresAt: number): Promise<Hex> {
    return this.view("attestationDigest", claim, role, issuedAt, expiresAt);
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

  /** An attestation signer bound to this gate and the runner's chain. */
  async attestorSigner(signer: ethers.Signer): Promise<AttestorSigner> {
    return new AttestorSigner(signer, await this.chainId(), this.address);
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

  /** What `verify` would return right now, without sending a transaction. */
  async simulateVerify(
    claim: Claim,
    attestations: Attestation[]
  ): Promise<Verdict & { passed: boolean; recordId: Hex; uniquenessKey: Hex }> {
    const r = await this.view("verify", claim, attestations);
    return {
      ...describeOutcome(r.outcome, r.reason),
      passed: Number(r.outcome) === Outcome.PASS,
      recordId: r.recordId,
      uniquenessKey: r.uniquenessKey,
    };
  }
}
