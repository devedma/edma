// records-by-attestor: ops/runbooks/emergency-attestor-compromise.md steps 2–5 and 7 as a
// command. Finds every record an attestor key took part in (PoVGate ClaimPassed events, then
// PoVGate.getRecordAttestors per record), with its status, consumer, subject, whether it was
// exported and whether the L1 mirror's stored status is behind; and plans the response:
//   key calls  — PoVRegistry.setNetworkSuspended (network admin), setAttestorStatus(REVOKED) in
//                every application that admitted the key (its owner), setFactTypeAttestor(false)
//                for every shared fact type it is approved for (network admin);
//   records    — PoVGate.revoke per VALID record (by the owner of the record's application);
//   export     — PoVExporter.exportStatus per exported record whose L1 status will be stale.
const { ethers } = require("ethers");
const { same, getLogsChunked, scanStart, findings, msg } = require("./core");
const { makeCall } = require("./calls");

const STATUS = ["NONE", "VALID", "REVOKED"];
const ATTESTOR_STATUS = ["NONE", "ACTIVE", "SUSPENDED", "REVOKED"];
const REVOKED = 3;

/// appId given as bytes32, or "trade" / "energy" from the deployment file.
function resolveApp(dep, app) {
  if (!app) return null;
  if (app === "trade") return dep.trade.appId;
  if (app === "energy") return dep.energy.appId;
  if (/^0x[0-9a-fA-F]{64}$/.test(app)) return app;
  throw new Error(`--app: give a bytes32 application id, "trade" or "energy" (got ${app})`);
}

function appLabel(dep, appId) {
  if (dep.trade && same(dep.trade.appId, appId)) return "trade";
  if (dep.energy && same(dep.energy.appId, appId)) return "energy";
  return appId;
}

/// Every record `attestor` signed. opts: { appId, fromBlock, toBlock, chunk }.
async function findRecords(ctx, attestor, opts = {}) {
  const gate = ctx.c.PoVGate;
  const exporter = ctx.c.PoVExporter;
  const mirror = ctx.c.PoVMirror;
  const start = await scanStart(ctx, opts);
  const toBlock = opts.toBlock !== undefined && opts.toBlock !== null && opts.toBlock !== "" ? Number(opts.toBlock) : ctx.latest;
  const ev = gate.interface.getEvent("ClaimPassed");
  const topics = [ev.topicHash, opts.appId ? ethers.zeroPadValue(opts.appId, 32) : null];
  const logs = await getLogsChunked(ctx.l2, { address: gate.target, topics }, start.block, toBlock, opts.chunk);
  const records = [];
  for (const log of logs) {
    const e = gate.interface.parseLog(log);
    const recordId = e.args.recordId;
    const [attestors, roles] = await gate.getRecordAttestors(recordId);
    const idx = attestors.findIndex((a) => same(a, attestor));
    if (idx < 0) continue;
    const r = await gate.getRecord(recordId);
    const exported = (await exporter.exportCount(recordId)) > 0n;
    const rec = {
      recordId, appId: r.appId, app: appLabel(ctx.dep, r.appId), subject: r.subject, schemaId: r.schemaId, consumer: r.consumer,
      role: roles[idx], coAttestors: attestors.filter((a) => !same(a, attestor)),
      status: STATUS[Number(r.status)], verifiedAt: Number(r.verifiedAt), block: log.blockNumber, tx: log.transactionHash,
      exported, statusSentToL1: exported ? STATUS[Number(await exporter.lastExportedStatus(recordId))] : null,
      statusStale: exported ? await exporter.isStatusStale(recordId) : false,
      mirror: null,
    };
    if (exported) {
      if (mirror) {
        try {
          const known = await mirror.isKnown(recordId);
          const stored = known ? STATUS[Number(await mirror.storedStatusOf(recordId))] : null;
          rec.mirror = { known, storedStatus: stored, behind: !known || stored !== rec.status };
        } catch (err) {
          rec.mirror = { error: msg(err) };
        }
      } else {
        rec.mirror = { error: ctx.l1Error || "no L1 RPC: the mirror was not read" };
      }
    }
    records.push(rec);
  }
  return { records, scanned: logs.length, from: start.block, to: toBlock };
}

/// The state of the key itself: applications that admitted it, its status there, network
/// suspension, network approvals per shared fact type.
async function keyState(ctx, attestor, opts = {}) {
  const reg = ctx.c.PoVRegistry;
  const start = await scanStart(ctx, opts);
  const admitted = await getLogsChunked(ctx.l2, { address: reg.target, topics: [reg.interface.getEvent("AttestorAdmitted").topicHash, null, ethers.zeroPadValue(attestor, 32)] },
    start.block, ctx.latest, opts.chunk);
  const approvals = await getLogsChunked(ctx.l2, { address: reg.target, topics: [reg.interface.getEvent("FactTypeAttestorSet").topicHash, null, ethers.zeroPadValue(attestor, 32)] },
    start.block, ctx.latest, opts.chunk);
  const apps = [];
  for (const appId of [...new Set(admitted.map((l) => reg.interface.parseLog(l).args.appId))]) {
    const info = await reg.getAttestor(appId, attestor);
    apps.push({ appId, app: appLabel(ctx.dep, appId), status: ATTESTOR_STATUS[Number(info.status)], networkSuspended: info.networkSuspended, owner: await reg.applicationOwner(appId) });
  }
  const factTypes = [];
  for (const ft of [...new Set(approvals.map((l) => reg.interface.parseLog(l).args.factType))]) {
    factTypes.push({ factType: ft, approved: await reg.isFactTypeAttestor(ft, attestor) });
  }
  const networkSuspended = apps.length ? apps[0].networkSuspended : false;
  return { apps, factTypes, networkSuspended, networkAdmin: await reg.networkAdmin() };
}

/// The response plan. opts: { incident (reason prefix), records: [ids] to restrict the revocations }.
async function revokePlan(ctx, attestor, found, key, opts) {
  const reason = `${opts.incident} suspected key compromise`;
  const reg = ctx.c.PoVRegistry;
  const calls = [];
  const notes = [];
  const admin = key.networkAdmin;
  // 1. stop the key everywhere (network admin)
  if (!key.networkSuspended) {
    calls.push(makeCall(ctx, { contract: "PoVRegistry", address: reg.target, fn: "setNetworkSuspended", args: [attestor, true, reason], sender: admin, senderRole: "network admin" }));
  }
  // 2. revoke it in every application that admitted it (application owner)
  for (const a of key.apps) {
    if (a.status === "REVOKED") continue;
    calls.push(makeCall(ctx, { contract: "PoVRegistry", address: reg.target, fn: "setAttestorStatus", args: [a.appId, attestor, REVOKED, opts.incident], sender: a.owner, senderRole: `owner of the ${a.app} application` }));
  }
  // 3. withdraw its network approvals (network admin)
  for (const ft of key.factTypes) {
    if (!ft.approved) continue;
    calls.push(makeCall(ctx, { contract: "PoVRegistry", address: reg.target, fn: "setFactTypeAttestor", args: [ft.factType, attestor, false], sender: admin, senderRole: "network admin" }));
  }
  // 5. revoke the records (owner of each record's application)
  const only = (opts.records || []).map((x) => x.toLowerCase());
  const chosen = found.records.filter((r) => only.length === 0 || only.includes(String(r.recordId).toLowerCase()));
  if (only.length && chosen.length !== only.length) notes.push(`${only.length - chosen.length} of the --records given are not records of this key and were ignored`);
  const owners = {};
  for (const r of chosen) {
    if (r.status !== "VALID") continue;
    const owner = owners[r.appId] || (owners[r.appId] = await reg.applicationOwner(r.appId));
    calls.push(makeCall(ctx, { contract: "PoVGate", address: ctx.c.PoVGate.target, fn: "revoke", args: [r.recordId, `${opts.incident} signed by a compromised key`], sender: owner, senderRole: `owner of the ${r.app} application` }));
  }
  // 7. carry the revocations to Ethereum: open to anyone; listed after the revocations of the same
  //    sender so that a Safe batch revokes and exports in one go (the keeper would do it otherwise).
  const minGas = await ctx.c.PoVExporter.MIN_STATUS_GAS_LIMIT();
  for (const r of chosen) {
    if (!r.exported) continue;
    const willBeRevoked = r.status === "VALID";
    if (!willBeRevoked && !r.statusStale) continue;
    const owner = owners[r.appId] || (owners[r.appId] = await reg.applicationOwner(r.appId));
    const c = makeCall(ctx, { contract: "PoVExporter", address: ctx.c.PoVExporter.target, fn: "exportStatus", args: [r.recordId, minGas], sender: owner, senderRole: `anyone (here: the owner of the ${r.app} application, after its revocations)` });
    if (willBeRevoked) c.dependsOnEarlier = true;
    calls.push(c);
  }
  if (chosen.some((r) => r.status === "VALID")) notes.push("every revocation burns the record's fact for good (FAIL_DUPLICATE on re-attestation): revoke only what you believe is false — restrict with --records");
  return { calls, notes };
}

/// Findings: a VALID record of the key; a revoked record whose status is not sent / not delivered.
function recordFindings(found, key) {
  const f = findings();
  for (const r of found.records) {
    if (r.status === "VALID") f.error("records", `record ${r.recordId} (${r.app}) signed by the key is VALID`);
    if (r.status === "REVOKED" && r.exported && r.statusStale) f.error("records", `record ${r.recordId} revoked, status not sent to L1 (PoVExporter.exportStatus)`);
    else if (r.exported && r.mirror && r.mirror.error) f.error("records", `record ${r.recordId}: mirror not read (${r.mirror.error})`);
    else if (r.status === "REVOKED" && r.exported && r.mirror && r.mirror.behind) f.warn("records", `record ${r.recordId} revoked, sent, not delivered to L1 yet (mirror stored status ${r.mirror.storedStatus})`);
  }
  for (const a of key.apps) if (a.status !== "REVOKED") f.error("key", `the key is ${a.status} in the ${a.app} application (not REVOKED)`);
  if (!key.networkSuspended && key.apps.length) f.error("key", "the key is not suspended network-wide");
  for (const ft of key.factTypes) if (ft.approved) f.error("key", `the key is still network-approved for fact type ${ft.factType}`);
  return f;
}

function render(found, key, out, attestor) {
  out(`records-by-attestor ${attestor} — ClaimPassed events from block ${found.from} to ${found.to}: ${found.scanned} scanned, ${found.records.length} signed by the key`);
  out(`  key: network suspended ${key.networkSuspended}; ${key.apps.map((a) => `${a.app}: ${a.status} (owner ${a.owner})`).join("; ") || "admitted nowhere"}`);
  for (const ft of key.factTypes) out(`  network approval for ${ft.factType}: ${ft.approved}`);
  for (const r of found.records) {
    const m = r.mirror ? (r.mirror.error ? `mirror not read` : r.mirror.known ? `mirror stored ${r.mirror.storedStatus}${r.mirror.behind ? " (BEHIND)" : ""}` : "mirror: not delivered") : "";
    out(`  ${r.recordId}  ${r.app}  ${r.status}  role ${r.role}  consumer ${r.consumer}  subject ${r.subject}  block ${r.block}`);
    out(`      exported ${r.exported}${r.exported ? `, status sent ${r.statusSentToL1}${r.statusStale ? " (STALE)" : ""}, ${m}` : ""}${r.coAttestors.length ? `; co-attestors ${r.coAttestors.join(", ")}` : ""}`);
  }
}

module.exports = { findRecords, keyState, revokePlan, recordFindings, render, resolveApp, STATUS };
