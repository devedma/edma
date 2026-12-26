// EIP-712 attestation signing for the PoV gate. Not a test file.
//
// An attestation is signed for exactly one consumer: the contract (or account) that will call
// `gate.verify` with it. A fixture tells this module once which consumer each of its
// applications uses (`setDefaultConsumer`); `signAttestation` then derives the consumer from
// the claim's application unless the caller names one.
const { ethers } = require("hardhat");

const ATTESTATION_TYPES = {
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

async function gateDomain(gate) {
  const { chainId } = await ethers.provider.getNetwork();
  return { name: "EDMA PoV", version: "1", chainId, verifyingContract: await gate.getAddress() };
}

/// An address from an address string, a signer/wallet or a contract.
async function addressOf(x) {
  if (typeof x === "string") return x;
  if (typeof x.address === "string") return x.address;
  return x.getAddress();
}

// gate contract object → (appId → consumer address). Keyed by the object, not the address:
// every fixture deploys its own gate object, and different fixtures may reuse an address.
const defaultConsumers = new WeakMap();

/// Declare the consumer that claims of `appId` go through on this gate (fixture set-up).
async function setDefaultConsumer(gate, appId, consumer) {
  if (!defaultConsumers.has(gate)) defaultConsumers.set(gate, new Map());
  defaultConsumers.get(gate).set(appId, await addressOf(consumer));
}

/// The consumer an attestation for `claim` is signed for: the one given, else the fixture's
/// default for the claim's application.
async function consumerFor(gate, claim, consumer) {
  if (consumer !== undefined && consumer !== null) return addressOf(consumer);
  const known = defaultConsumers.get(gate)?.get(claim.appId);
  if (!known) {
    throw new Error(
      `signAttestation: no consumer given and no default consumer for application ${claim.appId}; ` +
        "pass the address that will call gate.verify"
    );
  }
  return known;
}

/// Sign one attestation for `claim` ({appId, subject, schemaId, povHash, factHash}) as `role`,
/// valid from `issuedAt` to `expiresAt` (unix seconds), for `consumer`: the address that will
/// call `gate.verify` (address, signer or contract; default: the fixture's consumer for
/// `claim.appId`). Returns a PoVTypes.Attestation.
async function signAttestation(signer, gate, claim, role, issuedAt, expiresAt, consumer) {
  const signature = await signer.signTypedData(await gateDomain(gate), ATTESTATION_TYPES, {
    appId: claim.appId,
    subject: claim.subject,
    schemaId: claim.schemaId,
    povHash: claim.povHash,
    factHash: claim.factHash,
    role,
    consumer: await consumerFor(gate, claim, consumer),
    issuedAt,
    expiresAt,
  });
  return { attestor: signer.address, role, issuedAt, expiresAt, signature };
}

module.exports = { ATTESTATION_TYPES, gateDomain, signAttestation, setDefaultConsumer, consumerFor, addressOf };
