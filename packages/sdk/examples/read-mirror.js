"use strict";
// Example (integration guide, "Using verified records on Ethereum"): export a record from EDMA L2,
// and decide on Ethereum whether a mirrored record may be acted on, with the checks IPoVMirror
// recommends. `exporter` is an ExporterClient on L2; `mirror` a MirrorClient on L1.
//
// Between the export and the mirror lies the rollup's withdrawal path (prove, wait, finalize;
// script/relay or any OP Stack relayer): 7 days on a public network with standard values.
//
// Tested by packages/contracts/test/sdk/Examples.test.js.
const { ethers } = require("ethers");
const { RecordStatus } = require("@edma/sdk");

// #region export
/**
 * Anyone, on L2: send a record and its attestor list to the mirror. The L2 caller pays L2 gas;
 * the gas floors on L1 are read from the deployed exporter (none is written here).
 */
async function exportForEthereum(exporter, recordId) {
  const record = await exporter.exportRecord(recordId); // minGasLimit = MIN_RECORD_GAS_LIMIT
  const attestors = await exporter.exportAttestors(recordId); // = minAttestorsGasLimit(recordId)
  return { recordHash: record.recordHash, nonce: record.nonce, attestorsHash: attestors.attestorsHash, l2TxHashes: [record.txHash, attestors.txHash] };
}
// #endregion export

// #region can-act
const MESSENGER_ABI = ["function paused() view returns (bool)"];

/**
 * May an L1 integration act on `recordId` now? `expected` holds the application, subject and
 * schema it waits for; `minAgeSeconds` is its own waiting period after the record reached L1.
 */
async function canActOnMirroredRecord(mirror, l1Provider, recordId, expected, minAgeSeconds) {
  const reasons = [];
  const [check, detail, config] = await Promise.all([mirror.checkRecord(recordId), mirror.statusDetail(recordId), mirror.config()]);
  const r = check.record;
  if (!check.ok) reasons.push("not on L1, or its fields do not hash to the L2 gate's commitment");
  if (detail.status !== RecordStatus.VALID) reasons.push(`status ${RecordStatus[detail.status]} (stored ${RecordStatus[detail.storedStatus]})`);
  if (r.appId !== expected.appId || r.subject !== expected.subject || r.schemaId !== expected.schemaId) {
    reasons.push("another application, subject or schema");
  }
  if ((await mirror.recordOf(r.appId, r.subject)) !== recordId) reasons.push("not the record the mirror holds for the subject");
  // while the rollup is paused no revocation can reach the mirror
  if (await new ethers.Contract(config.messenger, MESSENGER_ABI, l1Provider).paused()) reasons.push("the L1 messenger is paused");
  const receivedAt = await mirror.receivedAt(recordId);
  const now = (await l1Provider.getBlock("latest")).timestamp;
  if (receivedAt === 0 || now < receivedAt + minAgeSeconds) reasons.push(`waiting period not over (received at ${receivedAt})`);
  return { ok: reasons.length === 0, reasons, record: r, detail };
}
// #endregion can-act

// #region keeper
/** Exported records revoked on L2 whose revocation has not been sent: send each one's status. */
async function sendPendingRevocations(exporter, exporterDeploymentBlock) {
  const stale = await exporter.staleRecords(exporterDeploymentBlock);
  const sent = [];
  for (const s of stale) sent.push(await exporter.exportStatus(s.recordId)); // minGasLimit = MIN_STATUS_GAS_LIMIT
  return sent.map((x) => ({ recordId: x.recordId, status: x.status, nonce: x.nonce, l2TxHash: x.txHash }));
}
// #endregion keeper

module.exports = { exportForEthereum, canActOnMirroredRecord, sendPendingRevocations };
