// EIP-712 attestation signing for the PoV gate. Not a test file.
const { ethers } = require("hardhat");

const ATTESTATION_TYPES = {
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

async function gateDomain(gate) {
  const { chainId } = await ethers.provider.getNetwork();
  return { name: "EDMA PoV", version: "1", chainId, verifyingContract: await gate.getAddress() };
}

/// Sign one attestation for `claim` ({appId, subject, schemaId, povHash, factHash}) as `role`,
/// valid from `issuedAt` to `expiresAt` (unix seconds). Returns a PoVTypes.Attestation.
async function signAttestation(signer, gate, claim, role, issuedAt, expiresAt) {
  const signature = await signer.signTypedData(await gateDomain(gate), ATTESTATION_TYPES, {
    appId: claim.appId,
    subject: claim.subject,
    schemaId: claim.schemaId,
    povHash: claim.povHash,
    factHash: claim.factHash,
    role,
    issuedAt,
    expiresAt,
  });
  return { attestor: signer.address, role, issuedAt, expiresAt, signature };
}

module.exports = { ATTESTATION_TYPES, gateDomain, signAttestation };
