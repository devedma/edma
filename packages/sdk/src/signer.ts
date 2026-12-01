// ── Attestor signer ────────────────────────────────────────────────────────────
// EIP-712 attestations for the PoV gate. The typed data is
//   Attestation(bytes32 appId,bytes32 subject,bytes32 schemaId,bytes32 povHash,
//               bytes32 factHash,bytes32 role,uint64 issuedAt,uint64 expiresAt)
// in the gate's domain: name "EDMA PoV", version "1", the chain id, the gate's address.

import { ethers } from "ethers";
import type { Attestation, Claim, Hex } from "./types";

export const POV_DOMAIN_NAME = "EDMA PoV";
export const POV_DOMAIN_VERSION = "1";

/** The type string behind `PoVGate.ATTESTATION_TYPEHASH` (no spaces after commas). */
export const ATTESTATION_TYPE =
  "Attestation(bytes32 appId,bytes32 subject,bytes32 schemaId,bytes32 povHash,bytes32 factHash," +
  "bytes32 role,uint64 issuedAt,uint64 expiresAt)";

/** Equals `PoVGate.ATTESTATION_TYPEHASH()`. */
export const ATTESTATION_TYPEHASH: Hex = ethers.id(ATTESTATION_TYPE);

export const ATTESTATION_TYPES: { [name: string]: ethers.TypedDataField[] } = {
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
export function povDomain(chainId: bigint | number, gateAddress: Hex): ethers.TypedDataDomain {
  return {
    name: POV_DOMAIN_NAME,
    version: POV_DOMAIN_VERSION,
    chainId,
    verifyingContract: gateAddress,
  };
}

/** The gate's EIP-712 domain separator; equals `PoVGate.DOMAIN_SEPARATOR()`. */
export function domainSeparator(chainId: bigint | number, gateAddress: Hex): Hex {
  return ethers.TypedDataEncoder.hashDomain(povDomain(chainId, gateAddress));
}

function typedValue(claim: Claim, role: Hex, issuedAt: number, expiresAt: number) {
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
export function attestationDigest(
  chainId: bigint | number,
  gateAddress: Hex,
  claim: Claim,
  role: Hex,
  issuedAt: number,
  expiresAt: number
): Hex {
  return ethers.TypedDataEncoder.hash(
    povDomain(chainId, gateAddress),
    ATTESTATION_TYPES,
    typedValue(claim, role, issuedAt, expiresAt)
  );
}

/** The address that signed an attestation for `claim` (compare it with `attestation.attestor`). */
export function recoverAttestor(
  chainId: bigint | number,
  gateAddress: Hex,
  claim: Claim,
  attestation: Attestation
): Hex {
  return ethers.verifyTypedData(
    povDomain(chainId, gateAddress),
    ATTESTATION_TYPES,
    typedValue(claim, attestation.role, attestation.issuedAt, attestation.expiresAt),
    attestation.signature
  );
}

export interface AttestOptions {
  /** unix seconds; must not be later than the block that verifies the claim. */
  issuedAt: number;
  /** unix seconds; give this or `ttlSeconds`. */
  expiresAt?: number;
  /** validity after `issuedAt` in seconds (default 3600) when `expiresAt` is not given. */
  ttlSeconds?: number;
}

/** Signs attestations with one attestor key, for one gate on one chain. */
export class AttestorSigner {
  readonly signer: ethers.Signer;
  readonly chainId: bigint;
  readonly gateAddress: Hex;

  constructor(signer: ethers.Signer, chainId: bigint | number, gateAddress: Hex) {
    this.signer = signer;
    this.chainId = BigInt(chainId);
    this.gateAddress = ethers.getAddress(gateAddress);
  }

  /** The gate's EIP-712 domain this signer signs in. */
  domain(): ethers.TypedDataDomain {
    return povDomain(this.chainId, this.gateAddress);
  }

  /** The EIP-712 digest for this claim, role and validity window (what the gate recomputes). */
  digest(claim: Claim, role: Hex, issuedAt: number, expiresAt: number): Hex {
    return attestationDigest(this.chainId, this.gateAddress, claim, role, issuedAt, expiresAt);
  }

  /**
   * Sign `claim` as `role`. The validity window is explicit on purpose: the gate rejects an
   * attestation whose `issuedAt` is later than the block timestamp, so take `issuedAt` from
   * the chain (latest block timestamp), not from the local clock.
   */
  async attest(claim: Claim, role: Hex, options: AttestOptions): Promise<Attestation> {
    const issuedAt = options.issuedAt;
    const expiresAt = options.expiresAt ?? issuedAt + (options.ttlSeconds ?? 3600);
    if (!Number.isSafeInteger(issuedAt) || !Number.isSafeInteger(expiresAt) || issuedAt < 0) {
      throw new Error("AttestorSigner.attest: issuedAt and expiresAt must be unix seconds");
    }
    if (expiresAt < issuedAt) {
      throw new Error("AttestorSigner.attest: expiresAt is before issuedAt");
    }
    const signature = await this.signer.signTypedData(
      this.domain(),
      ATTESTATION_TYPES,
      typedValue(claim, role, issuedAt, expiresAt)
    );
    return { attestor: await this.signer.getAddress(), role, issuedAt, expiresAt, signature };
  }
}
