// script/ops records-by-attestor: one key admitted in BOTH applications signs a trade milestone and
// a meter window; other keys sign other records. The tool finds exactly the key's records, and its
// --revoke-plan (dry run, Safe batch, sent) carries out emergency-attestor-compromise.md steps 1–3, 5, 7.
const fs = require("fs");
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const T = require("./_tools");

async function twoApps() {
  const f = await T.deployProduction();
  const { registry, safe, newKey } = f;
  f.key = newKey;
  // the key is admitted in both applications and approved for both shared fact types
  await registry.connect(safe).admitAttestor(f.TRADE_APP, newKey.address, T.id("org:dual"), [f.roles.CUSTOMS]);
  await registry.connect(safe).setFactTypeAttestor(f.BOL, newKey.address, true);
  await registry.connect(safe).admitAttestor(f.ENERGY_APP, newKey.address, T.id("org:dual"), [f.energyRoles.METER_OPERATOR]);
  await registry.connect(safe).setFactTypeAttestor(f.energyFactTypes.METER_WINDOW, newKey.address, true);
  await time.increase(10);
  // trade: order A customs by the key (exported and relayed), order B customs by the regular key
  f.orderA = T.id("ops-tools.records.A");
  f.orderB = T.id("ops-tools.records.B");
  await T.createAndFund(f, f.orderA);
  await T.createAndFund(f, f.orderB);
  f.otherTrade = await T.settleOk(f, f.orderA, f.purposes.ON_BOARD);
  f.keyTrade = await T.settleOk(f, f.orderA, f.purposes.CUSTOMS, { signers: [[newKey, f.roles.CUSTOMS]] });
  await T.settleOk(f, f.orderB, f.purposes.CUSTOMS);
  await f.exporter.exportRecord(f.keyTrade, await f.exporter.MIN_RECORD_GAS_LIMIT());
  await f.exporter.exportRecord(f.otherTrade, await f.exporter.MIN_RECORD_GAS_LIMIT());
  await T.relayAll(f);
  // energy: one window by the key, one by the regular meter key
  const dev = await T.registerDevice(f, "records-tools");
  const now = await time.latest();
  const recordOf = async (tx) => {
    const rec = await (await tx).wait();
    return rec.logs.map((l) => { try { return f.gate.interface.parseLog(l); } catch (_) { return null; } }).find((e) => e && e.name === "ClaimPassed").args.recordId;
  };
  f.keyEnergy = await recordOf(T.submitWindow(f, dev, now - 9 * 3600, now - 8 * 3600, 500n, { signer: newKey }));
  f.otherEnergy = await recordOf(T.submitWindow(f, dev, now - 5 * 3600, now - 4 * 3600, 500n));
  return f;
}

const STATUS_REVOKED = 3;

T.describeTools("OPS TOOL records-by-attestor", function () {
  this.timeout(600000);

  it("finds exactly the records of a key across two applications, with status, consumer, subject, export and mirror state; --app narrows to one application", async function () {
    const f = await loadFixture(twoApps);
    const r = await T.run(["records-by-attestor", f.key.address, "--json", "--from-block", "0"], { dep: f.accepted });
    expect(r.code).to.equal(1); // VALID records of the key, key still active
    expect(r.json.records.map((x) => x.recordId).sort()).to.deep.equal([f.keyTrade, f.keyEnergy].sort());
    const trade = r.json.records.find((x) => x.recordId === f.keyTrade);
    expect(trade).to.include({ app: "trade", status: "VALID", consumer: await f.settlement.getAddress(), exported: true, statusSentToL1: "VALID", statusStale: false, role: f.roles.CUSTOMS });
    expect(trade.subject).to.equal(await f.settlement.subjectOf(f.orderA, f.purposes.CUSTOMS));
    expect(trade.mirror).to.deep.equal({ known: true, storedStatus: "VALID", behind: false });
    const energy = r.json.records.find((x) => x.recordId === f.keyEnergy);
    expect(energy).to.include({ app: "energy", status: "VALID", consumer: await f.energyApp.getAddress(), exported: false, mirror: null });
    expect(r.json.key.apps.map((a) => [a.app, a.status])).to.deep.equal([["trade", "ACTIVE"], ["energy", "ACTIVE"]]);
    // the regular customs key: its own records only, none of the dual key's
    const customs = await T.run(["records-by-attestor", f.customs.address, "--json", "--from-block", "0"], { dep: f.accepted });
    expect(customs.json.records.map((x) => x.recordId)).to.not.include(f.keyTrade);
    expect(customs.json.records).to.have.length(1);
    const onlyEnergy = await T.run(["records-by-attestor", "--attestor", f.key.address, "--app", "energy", "--json", "--from-block", "0"], { dep: f.accepted });
    expect(onlyEnergy.json.records.map((x) => x.recordId)).to.deep.equal([f.keyEnergy]);
  });

  it("--revoke-plan: dry run lists the runbook's calls; the Safe batch decodes to the same calls; sent by the Safe it equals the dry run, the key ends powerless everywhere and the revocations reach the mirror", async function () {
    const f = await loadFixture(twoApps);
    expect((await T.run(["records-by-attestor", f.key.address, "--revoke-plan", "--from-block", "0"], { dep: f.accepted })).code).to.equal(2); // no --incident
    const file = T.tmpFile("revoke.json");
    const plan = await T.run(["records-by-attestor", f.key.address, "--revoke-plan", "--incident", "INC-42", "--json", "--from-block", "0", "--safe-batch", file], { dep: f.accepted });
    const calls = plan.json.plan;
    expect(calls.map((c) => `${c.contract}.${c.function.split("(")[0]}`)).to.deep.equal([
      "PoVRegistry.setNetworkSuspended", "PoVRegistry.setAttestorStatus", "PoVRegistry.setAttestorStatus",
      "PoVRegistry.setFactTypeAttestor", "PoVRegistry.setFactTypeAttestor", "PoVGate.revoke", "PoVGate.revoke", "PoVExporter.exportStatus",
    ]);
    for (const c of calls) expect(c.sender).to.equal(f.safe.address);
    expect(calls[1].args.map((a) => a.value)).to.deep.equal([f.TRADE_APP, f.key.address, String(STATUS_REVOKED), "INC-42"]);
    expect(calls[2].args[0].value).to.equal(f.ENERGY_APP);
    expect(calls.slice(5, 7).map((c) => c.args[0].value).sort()).to.deep.equal([f.keyTrade, f.keyEnergy].sort());
    expect(calls[7].args[0].value).to.equal(f.keyTrade);
    expect(calls.slice(0, 7).every((c) => c.simulation === "ok")).to.equal(true);
    expect(calls[7].simulation).to.match(/depends on an earlier call/);
    // the Safe batch: one Safe holds every role here → one file, decoding to the same calls
    expect(plan.json.safeBatches).to.have.length(1);
    const batch = JSON.parse(fs.readFileSync(file, "utf8"));
    const decoded = T.ops().calls.decodeSafeBatch(batch, T.getAbis(), T.contractsByAddress(f.accepted));
    expect(decoded.map((d) => [d.to, d.fn, d.args])).to.deep.equal(calls.map((c) => [c.target, c.function.split("(")[0], c.args.map((a) => a.value)]));
    expect(batch.transactions.map((t) => t.data)).to.deep.equal(calls.map((c) => c.calldata));
    expect(require("../../script/ops/lib/txbuilder").validateBatchFile(fs.readFileSync(file, "utf8"), { safe: f.safe.address }).errors).to.deep.equal([]);
    // --records restricts the revocations (and the exports) to the records named
    const one = await T.run(["records-by-attestor", f.key.address, "--revoke-plan", "--incident", "INC-42", "--records", f.keyEnergy, "--json", "--from-block", "0"], { dep: f.accepted });
    expect(one.json.plan.filter((c) => c.contract !== "PoVRegistry").map((c) => `${c.contract}:${c.args[0].value}`)).to.deep.equal([`PoVGate:${f.keyEnergy}`]);

    // a key that is not the Safe is refused
    expect((await T.run(["records-by-attestor", f.key.address, "--revoke-plan", "--incident", "INC-42", "--send", "--from-block", "0"], { dep: f.accepted, signers: { l2: f.stranger } })).code).to.equal(4);
    const sent = await T.run(["records-by-attestor", f.key.address, "--revoke-plan", "--incident", "INC-42", "--send", "--json", "--from-block", "0"], { dep: f.accepted, signers: { l2: f.safe } });
    expect(sent.json.results).to.have.length(calls.length);
    for (let i = 0; i < calls.length; i++) {
      const tx = await ethers.provider.getTransaction(sent.json.results[i].hash);
      expect([tx.to, tx.data]).to.deep.equal([calls[i].target, calls[i].calldata]);
      expect(sent.json.results[i].status).to.equal("ok");
    }
    // after: the key is revoked in both applications, suspended, unapproved; both records REVOKED;
    // the revocation is sent and, until relayed, the mirror is behind (a warning only)
    expect(sent.json.after.key.apps.map((a) => a.status)).to.deep.equal(["REVOKED", "REVOKED"]);
    expect(sent.json.after.key.networkSuspended).to.equal(true);
    expect(sent.json.after.key.factTypes.every((x) => x.approved === false)).to.equal(true);
    expect(sent.json.after.records.map((x) => x.status)).to.deep.equal(["REVOKED", "REVOKED"]);
    expect(sent.json.findings).to.deep.equal([
      { check: "records", severity: "warning", message: `record ${f.keyTrade} revoked, sent, not delivered to L1 yet (mirror stored status VALID)` },
    ]);
    expect(sent.code).to.equal(0);
    expect(await f.gate.isValid(f.otherTrade)).to.equal(true);
    expect(await f.gate.isValid(f.otherEnergy)).to.equal(true);
    await T.relayAll(f);
    const done = await T.run(["records-by-attestor", f.key.address, "--json", "--from-block", "0"], { dep: f.accepted });
    expect(done.json.findings).to.deep.equal([]);
    expect(done.code).to.equal(0);
    expect(done.json.records.find((x) => x.recordId === f.keyTrade).mirror).to.deep.equal({ known: true, storedStatus: "REVOKED", behind: false });
    // nothing left to plan
    const empty = await T.run(["records-by-attestor", f.key.address, "--revoke-plan", "--incident", "INC-42", "--json", "--from-block", "0"], { dep: f.accepted });
    expect(empty.json.plan).to.deep.equal([]);
  });
});
