"use strict";
// Example (integration guide, "Energy and carbon integration"): submit an attested meter
// reading, bind a registry serial to a CLE certificate, and check a certificate the way a
// registry or a buyer would. `energy` is an EnergyClient; `gate` a GateClient.
//
// Tested by packages/contracts/test/sdk/Examples.test.js.
const { ethers } = require("ethers");
const { CertificateFamily, povHashOf, serialKeyOf } = require("@edma/sdk");

// #region reading
/**
 * Meter operator + submitter: one window of one device. `window` is
 * { deviceId, windowStart, windowEnd, kWh } with kWh a multiple of 10 (1 ETT = 10 kWh); the
 * units go to the producer the device is registered to, whoever submits.
 */
async function submitReading(energy, meterKey, meterRole, window, evidence) {
  const povHash = povHashOf(evidence);
  // subject = device, producer (read from the chain), window and reading: all signed
  const claim = await energy.meterClaimFor(window, povHash);
  const signer = await energy.attestorSigner(meterKey); // consumer = this EnergyApplication
  const attestation = await signer.attest(claim, meterRole, { issuedAt: await energy.latestBlockTimestamp() });
  const dryRun = await energy.simulateMeterWindow(window, povHash, [attestation]);
  if (!dryRun.minted) return { minted: false, reason: dryRun.reason, explanation: dryRun.explanation };
  return energy.submitMeterWindow(window, povHash, [attestation]); // finds the prevEntryId hint itself
}
// #endregion reading

// #region bind
/**
 * Registry attestor + submitter: attach a registry serial to an existing CLE certificate. The
 * serial is converted to the one spelling the chain accepts; the registry's attestors must use
 * the same conversion, or they sign another spelling.
 */
async function bindRegistrySerial(energy, registryKey, registryRole, tokenId, registryId, printedSerial, evidence) {
  const serial = await energy.canonicalSerial(printedSerial); // e.g. "irec 2025/000123" -> "IREC-2025-000123"
  const binding = { tokenId, registryId, serial };
  const povHash = povHashOf(evidence);
  // the certificate's programme type is read from the chain and signed: the attestor confirms the label
  const claim = await energy.bindClaimFor(binding, povHash);
  const signer = await energy.attestorSigner(registryKey);
  const attestation = await signer.attest(claim, registryRole, { issuedAt: await energy.latestBlockTimestamp() });
  return energy.bindSerial(binding, povHash, [attestation]);
}
// #endregion bind

// #region check-certificate
/** What a registry or a buyer checks about one certificate. */
async function checkCertificate(energy, gate, tokenId) {
  const c = await energy.getCertificate(tokenId);
  const owner = await energy.ownerOfCertificate(tokenId);
  const hasSerial = c.serial !== "";
  const format = hasSerial ? await energy.registryFormat(c.registryId) : 0;
  // the record that made the certificate's claim: the issue for a GRO, the binding for a CLE
  const recordId = c.family === CertificateFamily.GRO ? c.recordId : c.bindRecordId;
  return {
    family: CertificateFamily[c.family],
    quantity: c.quantity, // CLE: 100 ETT = 1 MWh; GRO: whole tonnes of CO2
    owner,
    retired: c.retired,
    programmeType: c.programmeType,
    // a CLE's label is attested only once a serial is bound; before that the producer declared it
    labelAttested: c.family === CertificateFamily.GRO || c.bindRecordId !== ethers.ZeroHash,
    registryId: c.registryId,
    serial: c.serial,
    // the serial's identity on chain: hyphens ignored in the free format (0) and in format 1
    serialKey: hasSerial ? serialKeyOf(c.registryId, c.serial, format) : null,
    serialHeldByThisToken: hasSerial ? (await energy.tokenOfSerial(c.registryId, c.serial)) === tokenId : null,
    recordId,
    recordValid: recordId === ethers.ZeroHash ? null : await gate.isValid(recordId), // a revocation changes no certificate
  };
}
// #endregion check-certificate

module.exports = { submitReading, bindRegistrySerial, checkCertificate };
