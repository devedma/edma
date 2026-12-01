// ── ExporterClient and MirrorClient ────────────────────────────────────────────
// PoV records carried from EDMA L2 to Ethereum L1 by the rollup's own messenger.
//   ExporterClient  PoVExporter on L2: anyone sends a record, its status or its attestor list.
//   MirrorClient    PoVMirror on L1: read a mirrored record and check, off-chain, that its
//                   fields hash to the record hash the L2 gate committed to.
// The exporter only SENDS the message. It becomes visible on L1 after the withdrawal was proven,
// finalized and relayed there; none of that is done by these clients.

import { ContractClient, type Runner } from "./base";
import { toRecord } from "./convert";
import { findEvent } from "./decode";
import { attestorsHashOf, recordHashOf } from "./evidence";
import type {
  AttestorsCheck,
  ExportAttestorsResult,
  ExportGasLimits,
  ExportResult,
  Hex,
  Record,
  RecordAttestors,
  RecordHashCheck,
  RecordStatus,
  TxResult,
} from "./types";

export class ExporterClient extends ContractClient {
  private cachedLimits?: ExportGasLimits;

  constructor(address: Hex, runner: Runner) {
    super("PoVExporter", address, runner);
  }

  // ─── Reads ──────────────────────────────────────────────────────────────────

  /** The PoVMirror on L1; zero until `setMirror`. */
  async mirror(): Promise<Hex> {
    return this.view("mirror");
  }

  /** The PoV gate records are read from. */
  async gateAddress(): Promise<Hex> {
    return this.view("GATE");
  }

  /** The L2CrossDomainMessenger. */
  async messenger(): Promise<Hex> {
    return this.view("MESSENGER");
  }

  /** Bounds of `minGasLimit` for the three messages (constants, cached). */
  async gasLimits(): Promise<ExportGasLimits> {
    if (!this.cachedLimits) {
      const [minRecord, minStatus, minAttestors, max] = await Promise.all(
        ["MIN_RECORD_GAS_LIMIT", "MIN_STATUS_GAS_LIMIT", "MIN_ATTESTORS_GAS_LIMIT", "MAX_GAS_LIMIT"].map((m) =>
          this.view(m)
        )
      );
      this.cachedLimits = {
        minRecord: Number(minRecord),
        minStatus: Number(minStatus),
        minAttestors: Number(minAttestors),
        max: Number(max),
      };
    }
    return this.cachedLimits;
  }

  /** Number of record/status messages sent for the record (= nonce of the latest one). */
  async exportCount(recordId: Hex): Promise<number> {
    return Number(await this.view("exportCount", recordId));
  }

  /** Status carried by the latest message for the record; NONE if never exported. */
  async lastExportedStatus(recordId: Hex): Promise<RecordStatus> {
    return Number(await this.view("lastExportedStatus", recordId));
  }

  // ─── Writes ─────────────────────────────────────────────────────────────────

  /** Deployer, once: fix the address of the mirror on L1. */
  async setMirror(mirror: Hex): Promise<TxResult> {
    return this.send("setMirror", mirror);
  }

  /**
   * Anyone: send a record with all its fields and its current status to L1.
   * `minGasLimit` defaults to the exporter's minimum for this message.
   */
  async exportRecord(recordId: Hex, minGasLimit?: number): Promise<ExportResult> {
    const gas = minGasLimit ?? (await this.gasLimits()).minRecord;
    const tx = await this.send("exportRecord", recordId, gas);
    const e = findEvent(tx.events, "RecordExported", "PoVExporter");
    if (!e) throw new Error(`exportRecord: transaction ${tx.txHash} has no RecordExported event`);
    return {
      ...tx,
      recordId: e.args.recordId as Hex,
      recordHash: e.args.recordHash as Hex,
      status: Number(e.args.status),
      nonce: Number(e.args.nonce),
    };
  }

  /** Anyone: send only the current status of an already exported record (the cheap way to propagate a revocation). */
  async exportStatus(recordId: Hex, minGasLimit?: number): Promise<ExportResult> {
    const gas = minGasLimit ?? (await this.gasLimits()).minStatus;
    const tx = await this.send("exportStatus", recordId, gas);
    const e = findEvent(tx.events, "StatusExported", "PoVExporter");
    if (!e) throw new Error(`exportStatus: transaction ${tx.txHash} has no StatusExported event`);
    return { ...tx, recordId: e.args.recordId as Hex, status: Number(e.args.status), nonce: Number(e.args.nonce) };
  }

  /** Anyone: send the attestor list of an already exported record (who signed, and as what). */
  async exportAttestors(recordId: Hex, minGasLimit?: number): Promise<ExportAttestorsResult> {
    const gas = minGasLimit ?? (await this.gasLimits()).minAttestors;
    const tx = await this.send("exportAttestors", recordId, gas);
    const e = findEvent(tx.events, "AttestorsExported", "PoVExporter");
    if (!e) throw new Error(`exportAttestors: transaction ${tx.txHash} has no AttestorsExported event`);
    return {
      ...tx,
      recordId: e.args.recordId as Hex,
      attestorsHash: e.args.attestorsHash as Hex,
      count: Number(e.args.count),
    };
  }
}

/** Immutable configuration of a mirror. */
export interface MirrorConfig {
  messenger: Hex;
  exporter: Hex;
  l2ChainId: bigint;
  l2Gate: Hex;
  recordTypehash: Hex;
  recordVersion: number;
  maxAttestations: number;
}

export class MirrorClient extends ContractClient {
  private cachedConfig?: MirrorConfig;

  constructor(address: Hex, runner: Runner) {
    super("PoVMirror", address, runner);
  }

  /** The L2 chain id and gate this mirror copies, and its other constants (cached). */
  async config(): Promise<MirrorConfig> {
    if (!this.cachedConfig) {
      const [messenger, exporter, l2ChainId, l2Gate, recordTypehash, recordVersion, maxAttestations] =
        await Promise.all(
          [
            "MESSENGER",
            "EXPORTER",
            "L2_CHAIN_ID",
            "L2_GATE",
            "RECORD_TYPEHASH",
            "RECORD_VERSION",
            "MAX_ATTESTATIONS",
          ].map((m) => this.view(m))
        );
      this.cachedConfig = {
        messenger,
        exporter,
        l2ChainId,
        l2Gate,
        recordTypehash,
        recordVersion: Number(recordVersion),
        maxAttestations: Number(maxAttestations),
      };
    }
    return this.cachedConfig;
  }

  /** The mirrored record with its latest known status; all zero (status NONE) while not known on L1. */
  async getRecord(recordId: Hex): Promise<Record> {
    return toRecord(await this.view("getRecord", recordId));
  }

  /** NONE while the record is not known; otherwise VALID or REVOKED (as of the last message relayed). */
  async statusOf(recordId: Hex): Promise<RecordStatus> {
    return Number(await this.view("statusOf", recordId));
  }

  async isValid(recordId: Hex): Promise<boolean> {
    return this.view("isValid", recordId);
  }

  async isKnown(recordId: Hex): Promise<boolean> {
    return this.view("isKnown", recordId);
  }

  /** The L2 gate's record hash as stored by the mirror; zero while not known. */
  async recordHashOf(recordId: Hex): Promise<Hex> {
    return this.view("recordHashOf", recordId);
  }

  /** The record's commitment to its attestors; zero while not known. */
  async attestorsHashOf(recordId: Hex): Promise<Hex> {
    return this.view("attestorsHashOf", recordId);
  }

  /** The mirrored attestor list; empty until it was received (see `attestorsKnown`). */
  async getRecordAttestors(recordId: Hex): Promise<RecordAttestors> {
    const r = await this.view("getRecordAttestors", recordId);
    return { attestors: Array.from(r.attestors as Hex[]), roles: Array.from(r.roles as Hex[]) };
  }

  async attestorsKnown(recordId: Hex): Promise<boolean> {
    return this.view("attestorsKnown", recordId);
  }

  /** Version of the record format the record was mirrored in; 0 while not known. */
  async recordVersionOf(recordId: Hex): Promise<number> {
    return Number(await this.view("recordVersionOf", recordId));
  }

  /** The mirrored record of (appId, subject) with the latest `verifiedAt`; zero if none. Check its status. */
  async recordOf(appId: Hex, subject: Hex): Promise<Hex> {
    return this.view("recordOf", appId, subject);
  }

  /** The mirrored record that claimed a uniqueness key; zero means "not exported yet", not "free". */
  async claimedBy(uniquenessKey: Hex): Promise<Hex> {
    return this.view("claimedBy", uniquenessKey);
  }

  /** L1 timestamp at which the record's fields were first received; 0 if not known. */
  async receivedAt(recordId: Hex): Promise<number> {
    return Number(await this.view("receivedAt", recordId));
  }

  /** Highest exporter nonce received for the record. */
  async lastNonce(recordId: Hex): Promise<number> {
    return Number(await this.view("lastNonce", recordId));
  }

  /**
   * Recompute the record hash here from the mirrored fields, the mirror's L2 chain id and L2
   * gate, and compare it with the hash the mirror stores. `ok` is false for a record that is
   * not known on L1.
   */
  async checkRecord(recordId: Hex): Promise<RecordHashCheck> {
    const [record, onChain, version, config] = await Promise.all([
      this.getRecord(recordId),
      this.recordHashOf(recordId),
      this.recordVersionOf(recordId),
      this.config(),
    ]);
    const computed = recordHashOf(config.l2ChainId, config.l2Gate, record, version);
    return { ok: version !== 0 && computed === onChain, computed, onChain, record };
  }

  /**
   * Check an attestor list against the mirrored record's `attestorsHash`. With no list given,
   * the list the mirror itself holds is checked (`ok` is false while it has none).
   */
  async checkAttestors(recordId: Hex, list?: RecordAttestors): Promise<AttestorsCheck> {
    const [expected, mirrored] = await Promise.all([
      this.attestorsHashOf(recordId),
      list ? Promise.resolve(list) : this.getRecordAttestors(recordId),
    ]);
    const computed = attestorsHashOf(mirrored.attestors, mirrored.roles);
    return {
      ok: mirrored.attestors.length > 0 && computed === expected,
      computed,
      expected,
      attestors: mirrored.attestors,
      roles: mirrored.roles,
    };
  }
}
