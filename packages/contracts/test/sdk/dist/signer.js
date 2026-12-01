"use strict";
// ── Attestor signer ────────────────────────────────────────────────────────────
// EIP-712 attestations for the PoV gate. The typed data is
//   Attestation(bytes32 appId,bytes32 subject,bytes32 schemaId,bytes32 povHash,
//               bytes32 factHash,bytes32 role,uint64 issuedAt,uint64 expiresAt)
// in the gate's domain: name "EDMA PoV", version "1", the chain id, the gate's address.
Object.defineProperty(exports, "__esModule", { value: true });
exports.AttestorSigner = exports.ATTESTATION_TYPES = exports.ATTESTATION_TYPEHASH = exports.ATTESTATION_TYPE = exports.POV_DOMAIN_VERSION = exports.POV_DOMAIN_NAME = void 0;
exports.povDomain = povDomain;
exports.domainSeparator = domainSeparator;
exports.attestationDigest = attestationDigest;
exports.recoverAttestor = recoverAttestor;
const ethers_1 = require("ethers");
exports.POV_DOMAIN_NAME = "EDMA PoV";
exports.POV_DOMAIN_VERSION = "1";
/** The type string behind `PoVGate.ATTESTATION_TYPEHASH` (no spaces after commas). */
exports.ATTESTATION_TYPE = "Attestation(bytes32 appId,bytes32 subject,bytes32 schemaId,bytes32 povHash,bytes32 factHash," +
    "bytes32 role,uint64 issuedAt,uint64 expiresAt)";
/** Equals `PoVGate.ATTESTATION_TYPEHASH()`. */
exports.ATTESTATION_TYPEHASH = ethers_1.ethers.id(exports.ATTESTATION_TYPE);
exports.ATTESTATION_TYPES = {
    Attestation: [
        { name: "appId", type: "bytes32" },
        { name: "subject", type: "bytes32" },
        { name: "schemaId", type: "bytes32" },
        { name: "povHash", type: "bytes32" },
        { name: "factHash", type: "bytes32" },
        { name: "role", type: "bytes32" },
        { name: "issuedAt", type: "uint64" },
        { name: "expiresAt", type: "uint64" },
    ],
};
/** The gate's EIP-712 domain. */
function povDomain(chainId, gateAddress) {
    return {
        name: exports.POV_DOMAIN_NAME,
        version: exports.POV_DOMAIN_VERSION,
        chainId,
        verifyingContract: gateAddress,
    };
}
/** The gate's EIP-712 domain separator; equals `PoVGate.DOMAIN_SEPARATOR()`. */
function domainSeparator(chainId, gateAddress) {
    return ethers_1.ethers.TypedDataEncoder.hashDomain(povDomain(chainId, gateAddress));
}
function typedValue(claim, role, issuedAt, expiresAt) {
    return {
        appId: claim.appId,
        subject: claim.subject,
        schemaId: claim.schemaId,
        povHash: claim.povHash,
        factHash: claim.factHash,
        role,
        issuedAt,
        expiresAt,
    };
}
/**
 * The digest an attestor signs. Equals `PoVGate.attestationDigest(claim, role, issuedAt, expiresAt)`
 * on the gate at `gateAddress` on chain `chainId`.
 */
function attestationDigest(chainId, gateAddress, claim, role, issuedAt, expiresAt) {
    return ethers_1.ethers.TypedDataEncoder.hash(povDomain(chainId, gateAddress), exports.ATTESTATION_TYPES, typedValue(claim, role, issuedAt, expiresAt));
}
/** The address that signed an attestation for `claim` (compare it with `attestation.attestor`). */
function recoverAttestor(chainId, gateAddress, claim, attestation) {
    return ethers_1.ethers.verifyTypedData(povDomain(chainId, gateAddress), exports.ATTESTATION_TYPES, typedValue(claim, attestation.role, attestation.issuedAt, attestation.expiresAt), attestation.signature);
}
/** Signs attestations with one attestor key, for one gate on one chain. */
class AttestorSigner {
    constructor(signer, chainId, gateAddress) {
        this.signer = signer;
        this.chainId = BigInt(chainId);
        this.gateAddress = ethers_1.ethers.getAddress(gateAddress);
    }
    /** The gate's EIP-712 domain this signer signs in. */
    domain() {
        return povDomain(this.chainId, this.gateAddress);
    }
    /** The EIP-712 digest for this claim, role and validity window (what the gate recomputes). */
    digest(claim, role, issuedAt, expiresAt) {
        return attestationDigest(this.chainId, this.gateAddress, claim, role, issuedAt, expiresAt);
    }
    /**
     * Sign `claim` as `role`. The validity window is explicit on purpose: the gate rejects an
     * attestation whose `issuedAt` is later than the block timestamp, so take `issuedAt` from
     * the chain (latest block timestamp), not from the local clock.
     */
    async attest(claim, role, options) {
        const issuedAt = options.issuedAt;
        const expiresAt = options.expiresAt ?? issuedAt + (options.ttlSeconds ?? 3600);
        if (!Number.isSafeInteger(issuedAt) || !Number.isSafeInteger(expiresAt) || issuedAt < 0) {
            throw new Error("AttestorSigner.attest: issuedAt and expiresAt must be unix seconds");
        }
        if (expiresAt < issuedAt) {
            throw new Error("AttestorSigner.attest: expiresAt is before issuedAt");
        }
        const signature = await this.signer.signTypedData(this.domain(), exports.ATTESTATION_TYPES, typedValue(claim, role, issuedAt, expiresAt));
        return { attestor: await this.signer.getAddress(), role, issuedAt, expiresAt, signature };
    }
}
exports.AttestorSigner = AttestorSigner;
//# sourceMappingURL=signer.js.map