"use strict";
// ── ExporterClient and MirrorClient ────────────────────────────────────────────
// PoV records carried from EDMA L2 to Ethereum L1 by the rollup's own messenger.
//   ExporterClient  PoVExporter on L2: anyone sends a record, its status or its attestor list.
//   MirrorClient    PoVMirror on L1: read a mirrored record and check, off-chain, that its
//                   fields hash to the record hash the L2 gate committed to.
// The exporter only SENDS the message. It becomes visible on L1 after the withdrawal was proven,
// finalized and relayed there; none of that is done by these clients.
Object.defineProperty(exports, "__esModule", { value: true });
exports.MirrorClient = exports.ExporterClient = void 0;
const base_1 = require("./base");
const convert_1 = require("./convert");
const decode_1 = require("./decode");
const evidence_1 = require("./evidence");
class ExporterClient extends base_1.ContractClient {
    constructor(address, runner) {
        super("PoVExporter", address, runner);
    }
    // ─── Reads ──────────────────────────────────────────────────────────────────
    /** The PoVMirror on L1; zero until `setMirror`. */
    async mirror() {
        return this.view("mirror");
    }
    /** The PoV gate records are read from. */
    async gateAddress() {
        return this.view("GATE");
    }
    /** The L2CrossDomainMessenger. */
    async messenger() {
        return this.view("MESSENGER");
    }
    /** Bounds of `minGasLimit` for the three messages (constants, cached). */
    async gasLimits() {
        if (!this.cachedLimits) {
            const [minRecord, minStatus, minAttestors, max] = await Promise.all(["MIN_RECORD_GAS_LIMIT", "MIN_STATUS_GAS_LIMIT", "MIN_ATTESTORS_GAS_LIMIT", "MAX_GAS_LIMIT"].map((m) => this.view(m)));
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
    async exportCount(recordId) {
        return Number(await this.view("exportCount", recordId));
    }
    /** Status carried by the latest message for the record; NONE if never exported. */
    async lastExportedStatus(recordId) {
        return Number(await this.view("lastExportedStatus", recordId));
    }
    // ─── Writes ─────────────────────────────────────────────────────────────────
    /** Deployer, once: fix the address of the mirror on L1. */
    async setMirror(mirror) {
        return this.send("setMirror", mirror);
    }
    /**
     * Anyone: send a record with all its fields and its current status to L1.
     * `minGasLimit` defaults to the exporter's minimum for this message.
     */
    async exportRecord(recordId, minGasLimit) {
        const gas = minGasLimit ?? (await this.gasLimits()).minRecord;
        const tx = await this.send("exportRecord", recordId, gas);
        const e = (0, decode_1.findEvent)(tx.events, "RecordExported", "PoVExporter");
        if (!e)
            throw new Error(`exportRecord: transaction ${tx.txHash} has no RecordExported event`);
        return {
            ...tx,
            recordId: e.args.recordId,
            recordHash: e.args.recordHash,
            status: Number(e.args.status),
            nonce: Number(e.args.nonce),
        };
    }
    /** Anyone: send only the current status of an already exported record (the cheap way to propagate a revocation). */
    async exportStatus(recordId, minGasLimit) {
        const gas = minGasLimit ?? (await this.gasLimits()).minStatus;
        const tx = await this.send("exportStatus", recordId, gas);
        const e = (0, decode_1.findEvent)(tx.events, "StatusExported", "PoVExporter");
        if (!e)
            throw new Error(`exportStatus: transaction ${tx.txHash} has no StatusExported event`);
        return { ...tx, recordId: e.args.recordId, status: Number(e.args.status), nonce: Number(e.args.nonce) };
    }
    /** Anyone: send the attestor list of an already exported record (who signed, and as what). */
    async exportAttestors(recordId, minGasLimit) {
        const gas = minGasLimit ?? (await this.gasLimits()).minAttestors;
        const tx = await this.send("exportAttestors", recordId, gas);
        const e = (0, decode_1.findEvent)(tx.events, "AttestorsExported", "PoVExporter");
        if (!e)
            throw new Error(`exportAttestors: transaction ${tx.txHash} has no AttestorsExported event`);
        return {
            ...tx,
            recordId: e.args.recordId,
            attestorsHash: e.args.attestorsHash,
            count: Number(e.args.count),
        };
    }
}
exports.ExporterClient = ExporterClient;
class MirrorClient extends base_1.ContractClient {
    constructor(address, runner) {
        super("PoVMirror", address, runner);
    }
    /** The L2 chain id and gate this mirror copies, and its other constants (cached). */
    async config() {
        if (!this.cachedConfig) {
            const [messenger, exporter, l2ChainId, l2Gate, recordTypehash, recordVersion, maxAttestations] = await Promise.all([
                "MESSENGER",
                "EXPORTER",
                "L2_CHAIN_ID",
                "L2_GATE",
                "RECORD_TYPEHASH",
                "RECORD_VERSION",
                "MAX_ATTESTATIONS",
            ].map((m) => this.view(m)));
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
    async getRecord(recordId) {
        return (0, convert_1.toRecord)(await this.view("getRecord", recordId));
    }
    /** NONE while the record is not known; otherwise VALID or REVOKED (as of the last message relayed). */
    async statusOf(recordId) {
        return Number(await this.view("statusOf", recordId));
    }
    async isValid(recordId) {
        return this.view("isValid", recordId);
    }
    async isKnown(recordId) {
        return this.view("isKnown", recordId);
    }
    /** The L2 gate's record hash as stored by the mirror; zero while not known. */
    async recordHashOf(recordId) {
        return this.view("recordHashOf", recordId);
    }
    /** The record's commitment to its attestors; zero while not known. */
    async attestorsHashOf(recordId) {
        return this.view("attestorsHashOf", recordId);
    }
    /** The mirrored attestor list; empty until it was received (see `attestorsKnown`). */
    async getRecordAttestors(recordId) {
        const r = await this.view("getRecordAttestors", recordId);
        return { attestors: Array.from(r.attestors), roles: Array.from(r.roles) };
    }
    async attestorsKnown(recordId) {
        return this.view("attestorsKnown", recordId);
    }
    /** Version of the record format the record was mirrored in; 0 while not known. */
    async recordVersionOf(recordId) {
        return Number(await this.view("recordVersionOf", recordId));
    }
    /** The mirrored record of (appId, subject) with the latest `verifiedAt`; zero if none. Check its status. */
    async recordOf(appId, subject) {
        return this.view("recordOf", appId, subject);
    }
    /** The mirrored record that claimed a uniqueness key; zero means "not exported yet", not "free". */
    async claimedBy(uniquenessKey) {
        return this.view("claimedBy", uniquenessKey);
    }
    /** L1 timestamp at which the record's fields were first received; 0 if not known. */
    async receivedAt(recordId) {
        return Number(await this.view("receivedAt", recordId));
    }
    /** Highest exporter nonce received for the record. */
    async lastNonce(recordId) {
        return Number(await this.view("lastNonce", recordId));
    }
    /**
     * Recompute the record hash here from the mirrored fields, the mirror's L2 chain id and L2
     * gate, and compare it with the hash the mirror stores. `ok` is false for a record that is
     * not known on L1.
     */
    async checkRecord(recordId) {
        const [record, onChain, version, config] = await Promise.all([
            this.getRecord(recordId),
            this.recordHashOf(recordId),
            this.recordVersionOf(recordId),
            this.config(),
        ]);
        const computed = (0, evidence_1.recordHashOf)(config.l2ChainId, config.l2Gate, record, version);
        return { ok: version !== 0 && computed === onChain, computed, onChain, record };
    }
    /**
     * Check an attestor list against the mirrored record's `attestorsHash`. With no list given,
     * the list the mirror itself holds is checked (`ok` is false while it has none).
     */
    async checkAttestors(recordId, list) {
        const [expected, mirrored] = await Promise.all([
            this.attestorsHashOf(recordId),
            list ? Promise.resolve(list) : this.getRecordAttestors(recordId),
        ]);
        const computed = (0, evidence_1.attestorsHashOf)(mirrored.attestors, mirrored.roles);
        return {
            ok: mirrored.attestors.length > 0 && computed === expected,
            computed,
            expected,
            attestors: mirrored.attestors,
            roles: mirrored.roles,
        };
    }
}
exports.MirrorClient = MirrorClient;
//# sourceMappingURL=export.js.map