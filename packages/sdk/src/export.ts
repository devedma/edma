// ── ExporterClient and MirrorClient ────────────────────────────────────────────
// PoV records carried from EDMA L2 to Ethereum L1 by the rollup's own messenger.
//   ExporterClient  PoVExporter on L2: anyone sends a record, its status or its attestor list.
//   MirrorClient    PoVMirror on L1: read a mirrored record and check, off-chain, that its
//                   fields hash to the record hash the L2 gate committed to.
// The exporter only SENDS the message. It becomes visible on L1 after the withdrawal was proven,
// finalized and relayed there; none of that is done by these clients.

import { ethers } from "ethers";
import { ContractClient, resolveBlockNumber, type Runner } from "./base";
import { rangeOf, scanLogs, type LogRange } from "./events";
import type { DeploymentFile } from "./types";
import { deploymentAddress } from "./deployment";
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
  StaleRecord,
  TxResult,
} from "./types";

export class ExporterClient extends ContractClient {
  private cachedLimits?: ExportGasLimits;

  constructor(address: Hex, runner: Runner) {
    super("PoVExporter", address, runner);
  }

  /**
   * From the address file: `contracts.PoVExporter` (else `export.exporter`); `runner` is on L2.
   * Log scans (`exportedRecords`, `staleRecords`, `exportStaleStatuses`) then start by default at
   * the file's `blockNumber` (no record can be exported before the deployment finished).
   */
  static fromDeployment(deployment: DeploymentFile, runner: Runner): ExporterClient {
    const client = new ExporterClient(
      deploymentAddress(deployment, ["contracts.PoVExporter", "export.exporter"], "the PoV exporter"),
      runner
    );
    if (typeof deployment.blockNumber === "number") client.deploymentBlock = deployment.blockNumber;
    return client;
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

  /**
   * Bounds of `minGasLimit` for the three messages. They are read from the exporter itself
   * (its constants `MIN_RECORD_GAS_LIMIT`, `MIN_STATUS_GAS_LIMIT`, `MIN_ATTESTORS_GAS_LIMIT`,
   * `ATTESTORS_BASE_GAS_LIMIT`, `ATTESTOR_GAS_LIMIT`, `MAX_GAS_LIMIT`), once per client: the SDK
   * hard-codes none of them, so the floors of the deployed exporter are the ones used as
   * defaults by `exportRecord`, `exportStatus` and `exportAttestors`.
   */
  async gasLimits(): Promise<ExportGasLimits> {
    if (!this.cachedLimits) {
      const [minRecord, minStatus, minAttestors, attestorsBase, perAttestor, max] = await Promise.all(
        [
          "MIN_RECORD_GAS_LIMIT",
          "MIN_STATUS_GAS_LIMIT",
          "MIN_ATTESTORS_GAS_LIMIT",
          "ATTESTORS_BASE_GAS_LIMIT",
          "ATTESTOR_GAS_LIMIT",
          "MAX_GAS_LIMIT",
        ].map((m) => this.view(m))
      );
      this.cachedLimits = {
        minRecord: Number(minRecord),
        minStatus: Number(minStatus),
        minAttestors: Number(minAttestors),
        attestorsBase: Number(attestorsBase),
        perAttestor: Number(perAttestor),
        max: Number(max),
      };
    }
    return this.cachedLimits;
  }

  /**
   * The least `minGasLimit` `exportAttestors(recordId, …)` accepts: it grows with the record's
   * attestor list (base + per attestor × n), read from the exporter.
   */
  async minAttestorsGasLimit(recordId: Hex): Promise<number> {
    return Number(await this.view("minAttestorsGasLimit", recordId));
  }

  /** Number of record/status messages sent for the record (= nonce of the latest one). */
  async exportCount(recordId: Hex): Promise<number> {
    return Number(await this.view("exportCount", recordId));
  }

  /** Status carried by the latest message for the record; NONE if never exported. */
  async lastExportedStatus(recordId: Hex): Promise<RecordStatus> {
    return Number(await this.view("lastExportedStatus", recordId));
  }

  /**
   * True if the record was exported and the status carried by the latest message for it differs
   * from the gate's current status: it was revoked on L2 after its last export and nobody has
   * sent the revocation yet. False for a record that was never exported and for an unknown id.
   * (This compares with what was SENT from L2; whether the message was relayed on L1 is
   * `MirrorClient.lastNonce(recordId)` against `exportCount(recordId)`.)
   */
  async isStatusStale(recordId: Hex): Promise<boolean> {
    return this.view("isStatusStale", recordId);
  }

  /**
   * Ids of the records exported between `fromBlock` and `toBlock`, each once, in the order of
   * their first export: read from the exporter's `RecordExported` events, in chunks of
   * `chunkSize` blocks (default DEFAULT_LOG_CHUNK_SIZE; a chunk the node refuses is halved).
   * `fromBlock` defaults to `deploymentBlock` (set by `fromDeployment`), else 0; `toBlock` to
   * "latest". Either `(fromBlock, toBlock)` or one `LogRange` object.
   */
  async exportedRecords(fromBlock?: ethers.BlockTag | LogRange, toBlock?: ethers.BlockTag): Promise<Hex[]> {
    const provider = this.runner.provider;
    if (!provider) throw new Error("the runner has no provider");
    const topic = this.contract.interface.getEvent("RecordExported")!.topicHash;
    const logs = await scanLogs(provider, { address: this.address, topics: [topic] }, rangeOf(fromBlock, toBlock, this.deploymentBlock));
    const seen = new Set<string>();
    const ids: Hex[] = [];
    for (const log of logs) {
      const recordId = log.topics[1];
      if (!seen.has(recordId)) {
        seen.add(recordId);
        ids.push(recordId);
      }
    }
    return ids;
  }

  /**
   * For a keeper: the exported records whose revocation has not been sent to L1 yet. Every
   * record with a `RecordExported` event in the range (as `exportedRecords`: default from the
   * deployment block, paginated) is asked `isStatusStale`; the stale ones are returned with the
   * status last sent and the number of messages so far. Call `exportStatus` for each (see
   * `exportStaleStatuses`).
   */
  async staleRecords(fromBlock?: ethers.BlockTag | LogRange, toBlock?: ethers.BlockTag): Promise<StaleRecord[]> {
    const ids = await this.exportedRecords(fromBlock, toBlock);
    const stale = await Promise.all(ids.map((id) => this.isStatusStale(id)));
    const out: StaleRecord[] = [];
    for (let i = 0; i < ids.length; i++) {
      if (!stale[i]) continue;
      const [lastExportedStatus, exportCount] = await Promise.all([
        this.lastExportedStatus(ids[i]),
        this.exportCount(ids[i]),
      ]);
      out.push({ recordId: ids[i], lastExportedStatus, exportCount });
    }
    return out;
  }

  // ─── Writes ─────────────────────────────────────────────────────────────────

  /**
   * Keeper: send the current status of every stale record found by `staleRecords` (one
   * `exportStatus` transaction each, in order). Returns the results; stops at the first revert.
   * Either `(fromBlock, toBlock, minGasLimit)` or `({ fromBlock, toBlock, chunkSize, minGasLimit })`.
   */
  async exportStaleStatuses(
    fromBlock?: ethers.BlockTag | (LogRange & { minGasLimit?: number }),
    toBlock?: ethers.BlockTag,
    minGasLimit?: number
  ): Promise<ExportResult[]> {
    const gas = fromBlock !== null && typeof fromBlock === "object" ? (fromBlock as { minGasLimit?: number }).minGasLimit ?? minGasLimit : minGasLimit;
    const results: ExportResult[] = [];
    for (const record of await this.staleRecords(fromBlock, toBlock)) {
      results.push(await this.exportStatus(record.recordId, gas));
    }
    return results;
  }

  /**
   * Network admin of the gate's registry, once: fix the address of the mirror on L1 (any other
   * caller reverts `NotNetworkAdmin`). Nothing on L2 can check the address.
   */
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

  /**
   * Anyone, for any record that was exported, at any time: send only its current status (the
   * cheap way to propagate a revocation). `minGasLimit` defaults to the exporter's minimum.
   */
  async exportStatus(recordId: Hex, minGasLimit?: number): Promise<ExportResult> {
    const gas = minGasLimit ?? (await this.gasLimits()).minStatus;
    const tx = await this.send("exportStatus", recordId, gas);
    const e = findEvent(tx.events, "StatusExported", "PoVExporter");
    if (!e) throw new Error(`exportStatus: transaction ${tx.txHash} has no StatusExported event`);
    return { ...tx, recordId: e.args.recordId as Hex, status: Number(e.args.status), nonce: Number(e.args.nonce) };
  }

  /**
   * Anyone: send the attestor list of an already exported record (who signed, and as what).
   * `minGasLimit` defaults to the record's own floor (`minAttestorsGasLimit`).
   */
  async exportAttestors(recordId: Hex, minGasLimit?: number): Promise<ExportAttestorsResult> {
    const gas = minGasLimit ?? (await this.minAttestorsGasLimit(recordId));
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

/** What `MirrorClient.statusDetail` returns. */
export interface MirrorStatusDetail {
  recordId: Hex;
  /** the L1 block all three values were read at */
  blockNumber: number;
  /** `statusOf`: NONE, VALID, or REVOKED (also when superseded) */
  status: RecordStatus;
  /** `storedStatusOf`: as the relayed messages left it */
  storedStatus: RecordStatus;
  superseded: boolean;
  /** the record's own revocation message was relayed */
  revocationDelivered: boolean;
  /** REVOKED only through the superseded rule; the revocation message has not arrived */
  revokedBySupersession: boolean;
  /** REVOKED only because the mirror fails closed on two stored-VALID records of one subject with the same top verifiedAt */
  revokedAsAmbiguous: boolean;
}

export class MirrorClient extends ContractClient {
  private cachedConfig?: MirrorConfig;

  constructor(address: Hex, runner: Runner) {
    super("PoVMirror", address, runner);
  }

  /** From the address file: `export.mirror` (else `export.l1.PoVMirror`); `runner` is on L1. */
  static fromDeployment(deployment: DeploymentFile, runner: Runner): MirrorClient {
    return new MirrorClient(
      deploymentAddress(deployment, ["export.mirror", "export.l1.PoVMirror"], "the L1 mirror (the deployment ran without the L1 step?)"),
      runner
    );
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

  /**
   * The mirrored record with its status as `statusOf` reports it; all zero (status NONE) while
   * not known on L1.
   */
  async getRecord(recordId: Hex): Promise<Record> {
    return toRecord(await this.view("getRecord", recordId));
  }

  /**
   * NONE while the record is not known; otherwise VALID or REVOKED. REVOKED when a revocation
   * message was relayed for the record AND when the record is superseded: a record of the same
   * (appId, subject) verified later is mirrored, which proves this one was revoked on L2 even
   * if its own revocation never arrived.
   */
  async statusOf(recordId: Hex): Promise<RecordStatus> {
    return Number(await this.view("statusOf", recordId));
  }

  /**
   * The status as the relayed messages left it, without the superseded rule: VALID until a
   * revocation message for this very record was relayed. For indexers and for comparing with
   * the exporter; a consumer that pays out must use `statusOf` / `isValid`.
   */
  async storedStatusOf(recordId: Hex): Promise<RecordStatus> {
    return Number(await this.view("storedStatusOf", recordId));
  }

  /**
   * The reported and the stored status together, read at ONE L1 block:
   *   `status`        what `statusOf` / `isValid` report (REVOKED also when superseded) — what a
   *                   consumer that pays out must act on;
   *   `storedStatus`  what the relayed messages left (`storedStatusOf`) — what tells whether the
   *                   record's own revocation was DELIVERED (compare it with the exporter's
   *                   `isStatusStale`, never `status`);
   *   `superseded`    a later record of the same (appId, subject) is mirrored;
   *   `revocationDelivered`  storedStatus is REVOKED;
   *   `revokedBySupersession` status is REVOKED only because of the superseded rule (the
   *                   revocation message itself has not arrived);
   *   `revokedAsAmbiguous` status is REVOKED only because the mirror fails closed: another
   *                   record of the subject with the same top `verifiedAt` is also stored VALID
   *                   (at most one of them is VALID on L2). The only REVOKED that can turn
   *                   VALID again, once the other revocations are delivered.
   * `blockTag` (default "latest") is a block number (number, bigint, decimal or hex string) or
   * "latest", "safe", "finalized", "pending"; a named tag is resolved to its number first, and
   * the three values are read at that number (returned as `blockNumber`; for "pending" they are
   * read at the tag, and `blockNumber` is the pending block's number).
   */
  async statusDetail(recordId: Hex, blockTag?: ethers.BlockTag): Promise<MirrorStatusDetail> {
    const provider = this.runner.provider;
    if (!provider) throw new Error("the runner has no provider");
    const blockNumber = await resolveBlockNumber(provider, blockTag ?? "latest");
    // "pending" has no number a node accepts for eth_call yet: read at the tag itself.
    const at = { blockTag: blockTag === "pending" ? "pending" : blockNumber };
    const [status, storedStatus, superseded] = await Promise.all([
      this.view("statusOf", recordId, at),
      this.view("storedStatusOf", recordId, at),
      this.view("isSuperseded", recordId, at),
    ]);
    const s = Number(status) as RecordStatus;
    const stored = Number(storedStatus) as RecordStatus;
    return {
      recordId,
      blockNumber,
      status: s,
      storedStatus: stored,
      superseded: Boolean(superseded),
      revocationDelivered: stored === 2,
      revokedBySupersession: s === 2 && stored !== 2 && Boolean(superseded),
      revokedAsAmbiguous: s === 2 && stored !== 2 && !superseded,
    };
  }

  /** True when a later record of the same (appId, subject) is mirrored: `statusOf` is then REVOKED. */
  async isSuperseded(recordId: Hex): Promise<boolean> {
    return this.view("isSuperseded", recordId);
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

  /**
   * The mirrored record of (appId, subject): among the mirrored records of the subject with the
   * highest `verifiedAt`, the single VALID one if there is exactly one, else the lowest record
   * id; zero if none. Check its status.
   */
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
