"use strict";
// Example (integration guide, "Reading data: SDK, events, indexing"): verify a PoV record
// independently — recompute its hashes, recover every attestor signature from the transaction
// that created it, and read each attestor's standing in the registry. Only an RPC endpoint of
// EDMA L2 is needed; no EDMA service is trusted beyond the chain.
//
// Tested by packages/contracts/test/sdk/Examples.test.js.
const { ethers } = require("ethers");
const {
  GateClient,
  RegistryClient,
  attestorsHashOf,
  interfaceOf,
  povHashOf,
  recordHashOf,
  recoverAttestor,
  scanLogs,
  uniquenessKeyOf,
} = require("@edma/sdk");

// #region find-attestations
/**
 * The attestations of a record, read from the calldata of the transaction that created it (the
 * signatures are not stored on-chain). Works when that transaction called the consumer, or the
 * gate, directly; a consumer called through another contract (a multisig, a router) needs a
 * call trace instead, and this returns null.
 */
async function attestationsOf(provider, gateAddress, record, fromBlock = 0) {
  const topic = interfaceOf("PoVGate").getEvent("ClaimPassed").topicHash;
  // paginated eth_getLogs (5 000 blocks per call by default; a chunk the node refuses is halved)
  const [log] = await scanLogs(provider, { address: gateAddress, topics: [topic, null, null, record.recordId] }, { fromBlock });
  if (!log) return null;
  const tx = await provider.getTransaction(log.transactionHash);
  for (const name of ["TradeSettlement", "EnergyApplication", "PoVGate"]) {
    let parsed = null;
    try {
      parsed = interfaceOf(name).parseTransaction({ data: tx.data });
    } catch {
      parsed = null;
    }
    if (!parsed || !parsed.fragment.inputs.some((i) => i.name === "attestations")) continue;
    return {
      txHash: tx.hash,
      method: `${name}.${parsed.name}`,
      attestations: parsed.args.attestations.map((a) => ({
        attestor: a.attestor, role: a.role, issuedAt: Number(a.issuedAt), expiresAt: Number(a.expiresAt), signature: a.signature,
      })),
    };
  }
  return null;
}
// #endregion find-attestations

// #region verify
/** Every check a third party can make on a record; `evidence` is the document set, if known. */
async function verifyRecord(provider, gateAddress, recordId, { evidence, fromBlock = 0 } = {}) {
  const gate = new GateClient(gateAddress, provider);
  const registry = new RegistryClient(await gate.registryAddress(), provider);
  const chainId = await gate.chainId();
  const record = await gate.getRecord(recordId);
  if (record.recordId === ethers.ZeroHash) return { ok: false, checks: { exists: false } };
  const list = await gate.getRecordAttestors(recordId);
  const schema = await registry.getSchema(record.appId, record.schemaId);

  const checks = {
    exists: true,
    valid: await gate.isValid(recordId), // false once revoked
    // the commitment carried to other networks: recomputed here from the fields
    recordHash: recordHashOf(chainId, gateAddress, record) === (await gate.recordHash(recordId)),
    attestorsHash: attestorsHashOf(list.attestors, list.roles) === record.attestorsHash,
    // one-claim: the key is (scope, factType, purpose, factHash); scope 0 for a shared fact type
    uniquenessKey: uniquenessKeyOf(record.appId, schema, record.factHash) === record.uniquenessKey,
    evidence: evidence === undefined ? null : povHashOf(evidence) === record.povHash,
    signatures: null,
    attestors: [],
  };

  const found = await attestationsOf(provider, gateAddress, record, fromBlock);
  if (found) {
    const claim = { appId: record.appId, subject: record.subject, schemaId: record.schemaId, povHash: record.povHash, factHash: record.factHash };
    // each signature recovers to its attestor for this claim and this record's consumer, in the stored order
    checks.signatures =
      found.attestations.length === list.attestors.length &&
      found.attestations.every(
        (a, i) =>
          a.attestor === list.attestors[i] &&
          a.role === list.roles[i] &&
          recoverAttestor(chainId, gateAddress, claim, record.consumer, a) === a.attestor
      );
  }
  for (const [i, attestor] of list.attestors.entries()) {
    const info = await registry.getAttestor(record.appId, attestor); // standing NOW, not at verification
    checks.attestors.push({ attestor, role: list.roles[i], orgId: info.orgId, status: info.status, networkSuspended: info.networkSuspended });
  }
  const ok = checks.recordHash && checks.attestorsHash && checks.uniquenessKey && checks.evidence !== false && checks.signatures !== false;
  return { ok, record, checks, transaction: found && { txHash: found.txHash, method: found.method } };
}
// #endregion verify

module.exports = { attestationsOf, verifyRecord };
