"use strict";
// Example (integration guide, "Integrating as an attestor"): hash the evidence, sign an
// attestation for a trade milestone with the SDK and with plain ethers v6, and check it before
// handing it to the submitter.
//
// The attestor's key is an ethers.Signer. In production it is a signer backed by an HSM or a
// cloud KMS, held by the attestor's own signing service, never by an application server.
//
// Tested by packages/contracts/test/sdk/Examples.test.js.
const { ethers } = require("ethers");
const {
  AttestorStatus,
  billOfLadingFactHash,
  normalizeBillOfLading,
  povHashOf,
  sortedSet,
} = require("@edma/sdk");

// #region hashes
/**
 * The two hashes of a bill-of-lading milestone.
 *   factHash: identifies the FACT (this bill of lading): the same B/L gives the same factHash,
 *             whatever the order or duplicates of its container numbers. With the schema's fact
 *             type and purpose it becomes the uniqueness key: one B/L backs one ON_BOARD record.
 *   povHash:  identifies the EVIDENCE package (normalised JSON); documents stay off-chain.
 */
function milestoneHashes(orderId, billOfLading, documents) {
  const factHash = billOfLadingFactHash(billOfLading);
  const povHash = povHashOf({
    schema: "TRADE_ON_BOARD_V1",
    orderId,
    billOfLading: normalizeBillOfLading(billOfLading),
    // each document by its own content hash, in a fixed order
    documents: sortedSet(documents.map((d) => `${d.kind}:${d.sha256}`)),
  });
  return { factHash, povHash };
}
// #endregion hashes

// #region sign-with-sdk
/**
 * Sign the claim TradeSettlement will build for a milestone. `trade` is an EdmaClient (any
 * runner); `attestorKey` an ethers.Signer for the admitted attestor key.
 */
async function signMilestone(trade, attestorKey, role, orderId, milestoneId, hashes, ttlSeconds = 3600) {
  // application, subject and schema are read from the chain; the two hashes are the attestor's
  const claim = await trade.claimFor(orderId, milestoneId, hashes.povHash, hashes.factHash);
  // bound to this gate, this chain and this TradeSettlement as consumer
  const signer = await trade.attestorSigner(attestorKey);
  const issuedAt = await trade.latestBlockTimestamp(); // chain time, not the local clock
  const attestation = await signer.attest(claim, role, { issuedAt, ttlSeconds });
  return { claim, attestation };
}
// #endregion sign-with-sdk

// #region sign-with-ethers
/** The EIP-712 type the gate verifies (PoVTypes.Attestation plus the consumer). */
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

/** The same signature without the SDK: plain ethers v6 `signTypedData`. */
async function signWithEthers(signer, chainId, gateAddress, consumer, claim, role, issuedAt, expiresAt) {
  const domain = { name: "EDMA PoV", version: "1", chainId, verifyingContract: gateAddress };
  const value = { ...claim, role, consumer, issuedAt, expiresAt };
  const signature = await signer.signTypedData(domain, ATTESTATION_TYPES, value);
  // what the submitter passes on-chain, per attestation (the consumer is not passed)
  return { attestor: await signer.getAddress(), role, issuedAt, expiresAt, signature };
}
// #endregion sign-with-ethers

// #region precheck
/**
 * What the gate will say about each attestation, read from the chain before anything is sent.
 * An empty list means every per-attestation check is expected to pass; the final word is a
 * simulation of the settlement (`trade.simulateSettle`), which also covers the schema quorum,
 * one-claim and the application's own checks.
 */
async function precheckAttestations(trade, registry, claim, attestations) {
  const problems = [];
  const signedForThisConsumer = await trade.checkSignatures(claim, attestations);
  const schema = await registry.getSchema(claim.appId, claim.schemaId);
  if (schema.requiredRoles.length === 0 || !schema.active) problems.push("the schema does not exist or is inactive");
  const sharedFactType = schema.globalFact ? schema.factType : ethers.ZeroHash;
  const now = await trade.latestBlockTimestamp();
  for (const [i, a] of attestations.entries()) {
    const ctx = await registry.attestorContext(claim.appId, a.attestor, a.role, sharedFactType);
    if (!signedForThisConsumer[i]) problems.push(`#${i} E_SIG_INVALID: not signed by ${a.attestor} for this claim and consumer`);
    if (ctx.status === AttestorStatus.NONE) problems.push(`#${i} E_ATTESTOR_UNKNOWN: not admitted in the application`);
    else if (!ctx.networkApproved) problems.push(`#${i} E_ATTESTOR_NOT_NETWORK_APPROVED: not approved for the shared fact type`);
    else if (ctx.status !== AttestorStatus.ACTIVE || ctx.networkSuspended) problems.push(`#${i} E_ATTESTOR_NOT_ACTIVE`);
    else if (!ctx.holdsRole) problems.push(`#${i} E_ROLE_NOT_ASSIGNED: the key does not hold the role it signed as`);
    if (a.issuedAt > now) problems.push(`#${i} E_NOT_YET_VALID: issuedAt is after the latest block`);
    if (now > a.expiresAt) problems.push(`#${i} E_EXPIRED_ATTESTATION`);
    if (now > a.issuedAt + schema.maxAgeSeconds) problems.push(`#${i} E_STALE_ATTESTATION: older than the schema's maxAgeSeconds`);
    if (ctx.status !== AttestorStatus.NONE && a.issuedAt < ctx.activeSince) {
      problems.push(`#${i} E_SIGNED_WHILE_INACTIVE: issuedAt is before the key's active period (${ctx.activeSince})`);
    }
  }
  return problems;
}
// #endregion precheck

module.exports = { milestoneHashes, signMilestone, ATTESTATION_TYPES, signWithEthers, precheckAttestations };
