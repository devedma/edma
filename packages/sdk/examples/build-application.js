"use strict";
// Example (integration guide, "Building your own application on the verification layer"):
// register an application, define its schema, admit its attestors, check that onboarding is
// complete, and submit evidence to the application's own consumer contract
// (packages/contracts/src/pov/examples/PoVGatedPayoutExample.sol).
//
// Tested by packages/contracts/test/sdk/Examples.test.js.
const { ethers } = require("ethers");
const { AttestorStatus } = require("@edma/sdk");

// #region register
/**
 * Network admin (EDMA), while registration is closed: create the application space. `owner`
 * then administers it alone; ownership moves only in two steps (transferApplication, then
 * acceptApplication by the new owner).
 */
async function registerApplication(registryAsNetworkAdmin, appId, owner, name) {
  if ((await registryAsNetworkAdmin.applicationOwner(appId)) !== ethers.ZeroAddress) throw new Error(`application ${appId} exists`);
  return registryAsNetworkAdmin.registerApplication(appId, owner, name);
}
// #endregion register

// #region configure
/**
 * Application owner: name the consumer contract, create the schema (immutable; a new version
 * needs a new id), admit the attestor keys with their organisation and roles.
 */
async function configureApplication(registryAsOwner, app) {
  await registryAsOwner.setConsumer(app.appId, app.consumer, true);
  await registryAsOwner.setSchema(app.appId, app.schemaId, app.schema);
  for (const a of app.attestors) {
    await registryAsOwner.admitAttestor(app.appId, a.address, a.orgId, a.roles);
  }
}
// #endregion configure

// #region onboarding-status
/** Every on-chain condition the gate will check before a claim of this application can pass. */
async function onboardingStatus(registry, app) {
  const schema = await registry.getSchema(app.appId, app.schemaId);
  const checks = {
    applicationActive: await registry.isApplicationActive(app.appId),
    consumerRegistered: await registry.isConsumer(app.appId, app.consumer),
    schemaActive: schema.requiredRoles.length > 0 && schema.active,
    factTypeAllowed: !schema.globalFact || (await registry.isFactTypeAllowed(schema.factType, app.appId)),
    attestors: {},
  };
  for (const a of app.attestors) {
    const info = await registry.getAttestor(app.appId, a.address);
    const roles = await Promise.all(a.roles.map((r) => registry.hasRole(app.appId, a.address, r)));
    checks.attestors[a.address] = {
      active: info.status === AttestorStatus.ACTIVE && !info.networkSuspended,
      orgId: info.orgId,
      rolesHeld: roles.every(Boolean),
      // only for a schema on a shared fact type: the network's approval of the key
      networkApproved: !schema.globalFact || (await registry.isFactTypeAttestor(schema.factType, a.address)),
      // sign nothing dated before this (E_SIGNED_WHILE_INACTIVE)
      earliestIssuedAt: await registry.earliestIssuedAt(app.appId, a.address, schema.globalFact ? schema.factType : undefined),
    };
  }
  const attestorsOk = Object.values(checks.attestors).every((x) => x.active && x.rolesHeld && x.networkApproved);
  checks.complete = checks.applicationActive && checks.consumerRegistered && checks.schemaActive && checks.factTypeAllowed && attestorsOk;
  return checks;
}
// #endregion onboarding-status

// #region submit
/**
 * Attestors sign for the application's consumer contract (`job`, an ethers.Contract of
 * PoVGatedPayoutExample); a submitter dry-runs `complete` and sends it. `gate` is a GateClient.
 */
async function completeJob(gate, job, jobId, hashes, signers) {
  const consumer = await job.getAddress();
  const claim = {
    appId: await job.appId(),
    subject: await job.subjectOf(jobId), // the contract derives the subject; read it, do not rebuild it
    schemaId: await job.schemaId(),
    povHash: hashes.povHash,
    factHash: hashes.factHash,
  };
  const issuedAt = await gate.latestBlockTimestamp();
  const attestations = [];
  for (const { key, role } of signers) {
    const signer = await gate.attestorSigner(key, consumer); // bound to THIS consumer
    attestations.push(await signer.attest(claim, role, { issuedAt, ttlSeconds: 3600 }));
  }
  const dryRun = await gate.simulateVerifyAs(consumer, claim, attestations); // the gate's verdict with its reason
  if (!dryRun.passed) return { sent: false, reason: dryRun.reason, explanation: dryRun.explanation };
  const receipt = await (await job.complete(jobId, hashes.povHash, hashes.factHash, attestations)).wait();
  const paid = (await job.getJob(jobId)).paid; // false if the state changed between dry run and mining
  return { sent: true, paid, txHash: receipt.hash, recordId: (await job.getJob(jobId)).recordId };
}
// #endregion submit

module.exports = { registerApplication, configureApplication, onboardingStatus, completeJob };
