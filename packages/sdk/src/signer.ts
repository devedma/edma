// ── Attestor signer ────────────────────────────────────────────────────────────
// EIP-712 attestations for the PoV gate. The typed data is
//   Attestation(bytes32 appId,bytes32 subject,bytes32 schemaId,bytes32 povHash,
//               bytes32 factHash,bytes32 role,address consumer,uint64 issuedAt,uint64 expiresAt)
// in the gate's domain: name "EDMA PoV", version "1", the chain id, the gate's address.
//
// `consumer` is the contract that will call `PoVGate.verify` with the attestation
// (TradeSettlement for a milestone, EnergyApplication for an energy claim). A signature is valid
// for that consumer only: through any other consumer the gate answers FAIL_SIG / E_SIG_INVALID.
// Nothing in this file has a default consumer: it must always be given.

import { ethers } from "ethers";
import { contractOf } from "./base";
import type { Attestation, Claim, Hex, SignedAttestation } from "./types";

export const POV_DOMAIN_NAME = "EDMA PoV";
export const POV_DOMAIN_VERSION = "1";

/** The type string behind `PoVGate.ATTESTATION_TYPEHASH` (no spaces after commas). */
export const ATTESTATION_TYPE =
  "Attestation(bytes32 appId,bytes32 subject,bytes32 schemaId,bytes32 povHash,bytes32 factHash," +
  "bytes32 role,address consumer,uint64 issuedAt,uint64 expiresAt)";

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
    { name: "consumer", type: "address" },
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

/**
 * The consumer address, checksummed. Throws when it is missing, not an address or the zero
 * address: an attestation is never signed (or checked) for an unnamed consumer.
 */
export function requireConsumer(consumer: unknown, where: string): Hex {
  if (typeof consumer !== "string" || !ethers.isAddress(consumer)) {
    throw new Error(
      `${where}: the consumer address is required (the contract that will call PoVGate.verify: ` +
        "TradeSettlement or EnergyApplication); there is no default"
    );
  }
  const address = ethers.getAddress(consumer);
  if (address === ethers.ZeroAddress) throw new Error(`${where}: the consumer cannot be the zero address`);
  return address;
}

function typedValue(claim: Claim, role: Hex, consumer: Hex, issuedAt: number, expiresAt: number) {
  return {
    appId: claim.appId,
    subject: claim.subject,
    schemaId: claim.schemaId,
    povHash: claim.povHash,
    factHash: claim.factHash,
    role,
    consumer,
    issuedAt,
    expiresAt,
  };
}

/**
 * The digest an attestor signs. Equals
 * `PoVGate.attestationDigest(claim, role, consumer, issuedAt, expiresAt)` on the gate at
 * `gateAddress` on chain `chainId`.
 */
export function attestationDigest(
  chainId: bigint | number,
  gateAddress: Hex,
  claim: Claim,
  role: Hex,
  consumer: Hex,
  issuedAt: number,
  expiresAt: number
): Hex {
  return ethers.TypedDataEncoder.hash(
    povDomain(chainId, gateAddress),
    ATTESTATION_TYPES,
    typedValue(claim, role, requireConsumer(consumer, "attestationDigest"), issuedAt, expiresAt)
  );
}

/**
 * The address that signed an attestation for `claim` and `consumer` (compare it with
 * `attestation.attestor`). An attestation signed for another consumer recovers to some other,
 * meaningless address.
 */
export function recoverAttestor(
  chainId: bigint | number,
  gateAddress: Hex,
  claim: Claim,
  consumer: Hex,
  attestation: Attestation
): Hex {
  const wanted = requireConsumer(consumer, "recoverAttestor");
  return ethers.verifyTypedData(
    povDomain(chainId, gateAddress),
    ATTESTATION_TYPES,
    typedValue(claim, attestation.role, wanted, attestation.issuedAt, attestation.expiresAt),
    attestation.signature
  );
}

/**
 * True when the signature of `attestation` recovers to `attestation.attestor` for this claim and
 * this consumer (the gate's check 3a). A malformed signature is false, not an exception.
 */
export function isSignedFor(
  chainId: bigint | number,
  gateAddress: Hex,
  claim: Claim,
  consumer: Hex,
  attestation: Attestation
): boolean {
  const wanted = requireConsumer(consumer, "isSignedFor");
  try {
    return (
      recoverAttestor(chainId, gateAddress, claim, wanted, attestation).toLowerCase() ===
      attestation.attestor.toLowerCase()
    );
  } catch {
    return false;
  }
}

export interface AttestOptions {
  /**
   * unix seconds; must not be later than the block that verifies the claim, and not earlier than
   * the start of the attestor's current active period (`RegistryClient.activeSince`).
   */
  issuedAt: number;
  /** unix seconds; give this or `ttlSeconds`. */
  expiresAt?: number;
  /**
   * validity after `issuedAt` in seconds, when `expiresAt` is not given. Default (SDK 0.7.0):
   * min(3600, the schema's `maxAgeSeconds`), the schema read from the gate's registry through
   * the signer's provider; 3600 when it cannot be read (no provider, unknown schema, read error).
   * The gate refuses an attestation older than `maxAgeSeconds` whatever its `expiresAt` says, so
   * a longer window would only be misleading.
   */
  ttlSeconds?: number;
}

/** The validity window `AttestorSigner.attest` uses when neither `expiresAt` nor `ttlSeconds` is given and the schema cannot be read (or allows more). */
export const DEFAULT_ATTESTATION_TTL_SECONDS = 3600;

/**
 * Signs attestations with one attestor key, for one gate on one chain and ONE consumer.
 * The consumer is mandatory: `EdmaClient.attestorSigner` and `EnergyClient.attestorSigner`
 * fill it with their own TradeSettlement / EnergyApplication address.
 */
export class AttestorSigner {
  readonly signer: ethers.Signer;
  readonly chainId: bigint;
  readonly gateAddress: Hex;
  /** the contract that will call `PoVGate.verify` with what this signer signs */
  readonly consumer: Hex;

  constructor(signer: ethers.Signer, chainId: bigint | number, gateAddress: Hex, consumer: Hex) {
    this.signer = signer;
    this.chainId = BigInt(chainId);
    this.gateAddress = ethers.getAddress(gateAddress);
    this.consumer = requireConsumer(consumer, "AttestorSigner");
  }

  /**
   * The validity window `attest` gives when none is asked for: min(3600, `maxAgeSeconds` of the
   * claim's schema), read from the gate's registry through the signer's provider. 3600
   * (`DEFAULT_ATTESTATION_TTL_SECONDS`) when the schema cannot be read: no provider, a schema
   * that does not exist (max age 0), or a failed read.
   */
  async defaultTtlSeconds(claim: Pick<Claim, "appId" | "schemaId">): Promise<number> {
    const provider = this.signer.provider;
    if (!provider) return DEFAULT_ATTESTATION_TTL_SECONDS;
    try {
      const gate = contractOf("PoVGate", this.gateAddress, provider);
      const registry = contractOf("PoVRegistry", await gate.registry(), provider);
      const maxAge = Number((await registry.getSchema(claim.appId, claim.schemaId)).maxAgeSeconds);
      return maxAge > 0 ? Math.min(DEFAULT_ATTESTATION_TTL_SECONDS, maxAge) : DEFAULT_ATTESTATION_TTL_SECONDS;
    } catch {
      return DEFAULT_ATTESTATION_TTL_SECONDS;
    }
  }

  /** The gate's EIP-712 domain this signer signs in. */
  domain(): ethers.TypedDataDomain {
    return povDomain(this.chainId, this.gateAddress);
  }

  /** The EIP-712 digest for this claim, role and validity window (what the gate recomputes). */
  digest(claim: Claim, role: Hex, issuedAt: number, expiresAt: number): Hex {
    return attestationDigest(this.chainId, this.gateAddress, claim, role, this.consumer, issuedAt, expiresAt);
  }

  /**
   * Sign `claim` as `role`, for this signer's consumer. The validity window is explicit on
   * purpose: the gate rejects an attestation whose `issuedAt` is later than the block timestamp,
   * so take `issuedAt` from the chain (latest block timestamp), not from the local clock.
   * The result carries `consumer` (not part of the on-chain struct; ignored when submitted).
   */
  async attest(claim: Claim, role: Hex, options: AttestOptions): Promise<SignedAttestation> {
    const issuedAt = options.issuedAt;
    const ttl =
      options.expiresAt !== undefined ? 0 : options.ttlSeconds ?? (await this.defaultTtlSeconds(claim));
    const expiresAt = options.expiresAt ?? issuedAt + ttl;
    if (!Number.isSafeInteger(issuedAt) || !Number.isSafeInteger(expiresAt) || issuedAt < 0) {
      throw new Error("AttestorSigner.attest: issuedAt and expiresAt must be unix seconds");
    }
    if (expiresAt < issuedAt) {
      throw new Error("AttestorSigner.attest: expiresAt is before issuedAt");
    }
    const signature = await this.signer.signTypedData(
      this.domain(),
      ATTESTATION_TYPES,
      typedValue(claim, role, this.consumer, issuedAt, expiresAt)
    );
    return {
      attestor: await this.signer.getAddress(),
      role,
      issuedAt,
      expiresAt,
      signature,
      consumer: this.consumer,
    };
  }
}
