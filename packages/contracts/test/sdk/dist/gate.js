"use strict";
// ── GateClient ─────────────────────────────────────────────────────────────────
// The PoV gate: records, their attestors, the emergency stop, revocation, and the off-chain
// re-computation of a record's hash.
Object.defineProperty(exports, "__esModule", { value: true });
exports.GateClient = void 0;
const ethers_1 = require("ethers");
const base_1 = require("./base");
const convert_1 = require("./convert");
const decode_1 = require("./decode");
const evidence_1 = require("./evidence");
const signer_1 = require("./signer");
const types_1 = require("./types");
class GateClient extends base_1.ContractClient {
    constructor(address, runner) {
        super("PoVGate", address, runner);
    }
    // ─── Reads ──────────────────────────────────────────────────────────────────
    /** True while `verify` is stopped for every application. */
    async paused() {
        return this.view("paused");
    }
    async registryAddress() {
        return this.view("registry");
    }
    async ledgerAddress() {
        return this.view("ledger");
    }
    async domainSeparator() {
        return this.view("DOMAIN_SEPARATOR");
    }
    async recordCount() {
        return this.view("recordCount");
    }
    /** The record with its eleven fields; all zero (status NONE) for an unknown id. */
    async getRecord(recordId) {
        return (0, convert_1.toRecord)(await this.view("getRecord", recordId));
    }
    /** Who attested the record and in which role, in submission order. */
    async getRecordAttestors(recordId) {
        const r = await this.view("getRecordAttestors", recordId);
        return { attestors: Array.from(r.attestors), roles: Array.from(r.roles) };
    }
    async isValid(recordId) {
        return this.view("isValid", recordId);
    }
    /** The record currently held by (appId, subject), valid or revoked; zero hash if none. */
    async recordOf(appId, subject) {
        return this.view("recordOf", appId, subject);
    }
    /** On-chain uniqueness key of a fact under a schema (reverts SchemaNotFound for an unknown schema). */
    async uniquenessKeyFor(appId, schemaId, factHash) {
        return this.view("uniquenessKeyFor", appId, schemaId, factHash);
    }
    /** The digest the gate recomputes for an attestation (compare with `attestationDigest` of signer.ts). */
    async attestationDigest(claim, role, issuedAt, expiresAt) {
        return this.view("attestationDigest", claim, role, issuedAt, expiresAt);
    }
    /** `gate.recordHash(recordId)` as the chain computes it (reverts RecordNotFound for an unknown id). */
    async recordHash(recordId) {
        return this.view("recordHash", recordId);
    }
    /** `gate.attestorsHashOf(attestors, roles)` as the chain computes it. */
    async attestorsHashOnChain(attestors, roles) {
        return this.view("attestorsHashOf", attestors, roles);
    }
    /**
     * Recompute the record's hash here, from its fields, the chain id and this gate's address,
     * and compare it with the gate's own `recordHash`.
     */
    async checkRecordHash(recordId) {
        const [record, onChain, chainId] = await Promise.all([
            this.getRecord(recordId),
            this.recordHash(recordId),
            this.chainId(),
        ]);
        const computed = (0, evidence_1.recordHashOf)(chainId, this.address, record);
        return { ok: computed === onChain, computed, onChain, record };
    }
    /** Recompute the hash of the record's attestor list and compare it with `record.attestorsHash`. */
    async checkAttestors(recordId) {
        const [record, list] = await Promise.all([this.getRecord(recordId), this.getRecordAttestors(recordId)]);
        const computed = (0, evidence_1.attestorsHashOf)(list.attestors, list.roles);
        return { ok: computed === record.attestorsHash, computed, expected: record.attestorsHash, ...list };
    }
    /** An attestation signer bound to this gate and the runner's chain. */
    async attestorSigner(signer) {
        return new signer_1.AttestorSigner(signer, await this.chainId(), this.address);
    }
    // ─── Writes ─────────────────────────────────────────────────────────────────
    /** Guardian or network admin: stop `verify` for every application. */
    async pause() {
        return this.send("pause");
    }
    /** Network admin only: resume `verify`. */
    async unpause() {
        return this.send("unpause");
    }
    /**
     * Owner of the record's application, or the network admin: mark a VALID record REVOKED.
     * Works while the gate is paused. The uniqueness key stays claimed.
     */
    async revoke(recordId, reason) {
        return this.send("revoke", recordId, reason);
    }
    /**
     * A registered consumer verifies a claim directly at the gate. A failed verification does not
     * revert: the result carries the outcome and its E_* reason. (Applications such as
     * TradeSettlement call the gate themselves; use their clients instead.)
     */
    async verify(claim, attestations) {
        const tx = await this.send("verify", claim, attestations);
        const passed = (0, decode_1.findEvent)(tx.events, "ClaimPassed", "PoVGate");
        if (passed) {
            return {
                ...tx,
                ...(0, decode_1.describeOutcome)(types_1.Outcome.PASS, "PASS"),
                passed: true,
                recordId: passed.args.recordId,
                uniquenessKey: passed.args.uniquenessKey,
            };
        }
        const failed = (0, decode_1.findEvent)(tx.events, "ClaimFailed", "PoVGate");
        if (!failed)
            throw new Error(`PoVGate.verify: transaction ${tx.txHash} has neither ClaimPassed nor ClaimFailed`);
        return {
            ...tx,
            ...(0, decode_1.describeOutcome)(failed.args.outcome, failed.args.reason),
            passed: false,
            recordId: ethers_1.ethers.ZeroHash,
            uniquenessKey: ethers_1.ethers.ZeroHash,
        };
    }
    /** What `verify` would return right now, without sending a transaction. */
    async simulateVerify(claim, attestations) {
        const r = await this.view("verify", claim, attestations);
        return {
            ...(0, decode_1.describeOutcome)(r.outcome, r.reason),
            passed: Number(r.outcome) === types_1.Outcome.PASS,
            recordId: r.recordId,
            uniquenessKey: r.uniquenessKey,
        };
    }
}
exports.GateClient = GateClient;
//# sourceMappingURL=gate.js.map