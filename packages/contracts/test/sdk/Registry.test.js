// @edma/sdk against real deployed contracts in the Hardhat network: the PoV core.
// RegistryClient (two-step application transfer, guardian, fact-type allow-list, schemas,
// attestors, network administration) and GateClient (verify, pause state, revoke, records,
// off-chain record-hash checks), with their failure paths.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const core = require("../pov/_fixture");
const sdk = require("./_sdk");

const { RegistryClient, GateClient, AttestorSigner, Outcome, AttestorStatus, RecordStatus } = sdk;
const id = (s) => ethers.id(s);

async function revertOf(fn) {
  try {
    await fn();
  } catch (e) {
    expect(e, String(e)).to.be.instanceOf(sdk.EdmaRevertError);
    return e;
  }
  throw new Error("expected a revert");
}

describe("SDK RegistryClient and GateClient: the PoV core", function () {
  let f, chainId, registryAddr, gateAddr;
  const registryAs = (signer) => new RegistryClient(registryAddr, signer);
  const gateAs = (signer) => new GateClient(gateAddr, signer);
  let registry, gate; // read-only clients

  /** Attestations for a claim, signed with the SDK. */
  async function attestations(claim, signers) {
    const issuedAt = await gate.latestBlockTimestamp();
    const out = [];
    for (const [signer, role] of signers) {
      out.push(await (await gate.attestorSigner(signer)).attest(claim, role, { issuedAt }));
    }
    return out;
  }
  const standardSigners = () => [[f.inspector, core.ROLE_INSPECTOR], [f.carrier, core.ROLE_CARRIER]];

  beforeEach(async function () {
    f = await loadFixture(core.deployWithApps);
    chainId = (await ethers.provider.getNetwork()).chainId;
    registryAddr = await f.registry.getAddress();
    gateAddr = await f.gate.getAddress();
    registry = new RegistryClient(registryAddr, ethers.provider);
    gate = new GateClient(gateAddr, ethers.provider);
  });

  describe("RegistryClient: reads", function () {
    it("network configuration", async function () {
      expect(registry.contractName).to.equal("PoVRegistry");
      expect(registry.address).to.equal(registryAddr);
      expect(registry.canWrite).to.equal(false);
      expect(await registry.chainId()).to.equal(chainId);
      expect(await registry.networkAdmin()).to.equal(f.admin.address);
      expect(await registry.pendingNetworkAdmin()).to.equal(ethers.ZeroAddress);
      expect(await registry.gateAddress()).to.equal(gateAddr);
      expect(await registry.guardian()).to.equal(f.guardian.address);
      expect(await registry.openRegistration()).to.equal(false);
    });

    it("applications, consumers, fact types, schemas and attestors", async function () {
      expect(await registry.applicationOwner(core.APP_A)).to.equal(f.ownerA.address);
      expect(await registry.applicationOwner(id("app.none"))).to.equal(ethers.ZeroAddress);
      expect(await registry.pendingApplicationOwner(core.APP_A)).to.equal(ethers.ZeroAddress);
      expect(await registry.isApplicationActive(core.APP_A)).to.equal(true);
      expect(await registry.isConsumer(core.APP_A, f.consumer.address)).to.equal(true);
      expect(await registry.isConsumer(core.APP_A, f.stranger.address)).to.equal(false);
      expect(await registry.isFactTypeRegistered(core.FACT_BOL)).to.equal(true);
      expect(await registry.isFactTypeRegistered(core.FACT_LOCAL)).to.equal(false);
      expect(await registry.isFactTypeAllowed(core.FACT_BOL, core.APP_A)).to.equal(true);

      expect(await registry.getSchema(core.APP_A, core.SCHEMA_GLOBAL)).to.deep.equal({
        requiredRoles: [core.ROLE_INSPECTOR, core.ROLE_CARRIER], minAttestations: 2, maxAgeSeconds: core.MAX_AGE,
        factType: core.FACT_BOL, purpose: core.PURPOSE_ON_BOARD, globalFact: true, active: true,
      });
      expect(await registry.schemaExists(core.APP_A, core.SCHEMA_GLOBAL)).to.equal(true);
      expect(await registry.schemaExists(core.APP_A, id("schema.none"))).to.equal(false);
      expect((await registry.getSchema(core.APP_A, id("schema.none"))).requiredRoles).to.deep.equal([]);

      const info = await registry.getAttestor(core.APP_A, f.inspector.address);
      const raw = await f.registry.getAttestor(core.APP_A, f.inspector.address);
      expect(info).to.deep.equal({
        orgId: core.ORG_1, status: AttestorStatus.ACTIVE, networkSuspended: false, admittedAt: Number(raw.admittedAt),
        passCount: 0n, failCount: 0n, reversalCount: 0n,
      });
      expect((await registry.getAttestor(core.APP_A, f.stranger.address)).status).to.equal(AttestorStatus.NONE);
      expect(await registry.hasRole(core.APP_A, f.inspector.address, core.ROLE_INSPECTOR)).to.equal(true);
      expect(await registry.hasRole(core.APP_A, f.inspector.address, core.ROLE_CARRIER)).to.equal(false);
      expect(await registry.isAttestorActive(core.APP_A, f.inspector.address)).to.equal(true);
    });

    it("claimContext and attestorContext: what the gate reads", async function () {
      const ctx = await registry.claimContext(core.APP_A, core.SCHEMA_GLOBAL, f.consumer.address);
      expect(ctx.consumerOk).to.equal(true);
      expect(ctx.factTypeOk).to.equal(true);
      expect(ctx.schema).to.deep.equal(await registry.getSchema(core.APP_A, core.SCHEMA_GLOBAL));
      expect((await registry.claimContext(core.APP_A, core.SCHEMA_GLOBAL, f.stranger.address)).consumerOk).to.equal(false);

      expect(await registry.attestorContext(core.APP_A, f.inspector.address, core.ROLE_INSPECTOR)).to.deep.equal({
        orgId: core.ORG_1, status: AttestorStatus.ACTIVE, networkSuspended: false, holdsRole: true,
      });
      expect((await registry.attestorContext(core.APP_A, f.stranger.address, core.ROLE_INSPECTOR)).status).to.equal(
        AttestorStatus.NONE
      );
    });
  });

  describe("RegistryClient: two-step application transfer", function () {
    it("transfer → accept: nothing changes until the pending owner accepts", async function () {
      const started = await registryAs(f.ownerA).transferApplication(core.APP_A, f.stranger.address);
      expect(started.events).to.have.length(1);
      expect(started.events[0]).to.include({ contract: "PoVRegistry", name: "ApplicationTransferStarted" });
      expect(started.events[0].args).to.deep.equal({
        appId: core.APP_A, currentOwner: f.ownerA.address, pendingOwner: f.stranger.address,
      });
      expect(await registry.pendingApplicationOwner(core.APP_A)).to.equal(f.stranger.address);
      expect(await registry.applicationOwner(core.APP_A)).to.equal(f.ownerA.address);

      // The current owner keeps every power; the pending one has none yet.
      await registryAs(f.ownerA).setConsumer(core.APP_A, f.outsider.address, true);
      let e = await revertOf(() => registryAs(f.stranger).setConsumer(core.APP_A, f.stranger.address, true));
      expect(e.errorName).to.equal("NotApplicationOwner");

      const accepted = await registryAs(f.stranger).acceptApplication(core.APP_A);
      expect(accepted.events[0].name).to.equal("ApplicationOwnerChanged");
      expect(accepted.events[0].args).to.deep.equal({ appId: core.APP_A, newOwner: f.stranger.address });
      expect(await registry.applicationOwner(core.APP_A)).to.equal(f.stranger.address);
      expect(await registry.pendingApplicationOwner(core.APP_A)).to.equal(ethers.ZeroAddress);

      e = await revertOf(() => registryAs(f.ownerA).setConsumer(core.APP_A, f.outsider.address, false));
      expect(e.errorName).to.equal("NotApplicationOwner");
      await registryAs(f.stranger).setConsumer(core.APP_A, f.outsider.address, false);
    });

    it("only the pending owner accepts; the owner can rename or cancel the hand-over", async function () {
      let e = await revertOf(() => registryAs(f.stranger).acceptApplication(core.APP_A));
      expect(e.errorName).to.equal("NotPendingApplicationOwner");
      expect(e.method).to.equal("PoVRegistry.acceptApplication");
      e = await revertOf(() => registryAs(f.stranger).transferApplication(core.APP_A, f.stranger.address));
      expect(e.errorName).to.equal("NotApplicationOwner");

      await registryAs(f.ownerA).transferApplication(core.APP_A, f.stranger.address);
      await registryAs(f.ownerA).transferApplication(core.APP_A, f.outsider.address);
      e = await revertOf(() => registryAs(f.stranger).acceptApplication(core.APP_A));
      expect(e.errorName).to.equal("NotPendingApplicationOwner");

      const cancelled = await registryAs(f.ownerA).cancelApplicationTransfer(core.APP_A);
      expect(cancelled.events[0].args.pendingOwner).to.equal(ethers.ZeroAddress);
      expect(await registry.pendingApplicationOwner(core.APP_A)).to.equal(ethers.ZeroAddress);
      e = await revertOf(() => registryAs(f.outsider).acceptApplication(core.APP_A));
      expect(e.errorName).to.equal("NotPendingApplicationOwner");
      expect(await registry.applicationOwner(core.APP_A)).to.equal(f.ownerA.address);
    });
  });

  describe("RegistryClient: applications, schemas and attestors", function () {
    const APP_C = id("app.C");
    const SCHEMA_NEW = id("schema.new");

    it("registerApplication: by the admin, by anyone once registration is open", async function () {
      let e = await revertOf(() => registryAs(f.stranger).registerApplication(APP_C, f.stranger.address, "C"));
      expect(e.errorName).to.equal("NotAuthorizedToRegister");
      const tx = await registryAs(f.admin).registerApplication(APP_C, f.stranger.address, "Application C");
      expect(tx.events[0].args).to.deep.equal({ appId: APP_C, owner: f.stranger.address, name: "Application C" });
      expect(await registry.applicationOwner(APP_C)).to.equal(f.stranger.address);
      e = await revertOf(() => registryAs(f.admin).registerApplication(APP_C, f.stranger.address, "again"));
      expect(e.errorName).to.equal("ApplicationExists");

      await registryAs(f.admin).setOpenRegistration(true);
      expect(await registry.openRegistration()).to.equal(true);
      await registryAs(f.outsider).registerApplication(id("app.D"), f.outsider.address, "D");
      expect(await registry.applicationOwner(id("app.D"))).to.equal(f.outsider.address);
    });

    it("setSchema (always stored active), deactivateSchema, and the schema rules decoded", async function () {
      const input = {
        requiredRoles: [core.ROLE_INSPECTOR], minAttestations: 1, maxAgeSeconds: 600,
        factType: core.FACT_LOCAL, purpose: id("NEW_PURPOSE"), globalFact: false,
      };
      const tx = await registryAs(f.ownerA).setSchema(core.APP_A, SCHEMA_NEW, input);
      expect(tx.events[0].name).to.equal("SchemaSet");
      expect(tx.events[0].args).to.deep.equal({
        appId: core.APP_A, schemaId: SCHEMA_NEW, factType: core.FACT_LOCAL, purpose: id("NEW_PURPOSE"), globalFact: false,
      });
      expect(await registry.getSchema(core.APP_A, SCHEMA_NEW)).to.deep.equal({ ...input, active: true });
      // `active: false` on the way in is ignored by the contract.
      await registryAs(f.ownerA).setSchema(core.APP_A, id("schema.new.2"), { ...input, purpose: id("P2"), active: false });
      expect((await registry.getSchema(core.APP_A, id("schema.new.2"))).active).to.equal(true);

      const cases = [
        [{ ...input }, "SchemaExists", SCHEMA_NEW],
        [{ ...input, requiredRoles: [] }, "SchemaNoRequiredRoles"],
        [{ ...input, requiredRoles: [core.ROLE_INSPECTOR, core.ROLE_INSPECTOR], minAttestations: 2 }, "SchemaDuplicateRole"],
        [{ ...input, minAttestations: 0 }, "SchemaMinAttestationsTooLow"],
        [{ ...input, maxAgeSeconds: 59 }, "SchemaMaxAgeTooLow"],
        [{ ...input, factType: ethers.ZeroHash }, "SchemaZeroFactType"],
        [{ ...input, purpose: ethers.ZeroHash }, "SchemaZeroPurpose"],
        [{ ...input, globalFact: true }, "SchemaFactTypeNotRegistered"],
      ];
      for (const [schema, error, schemaId] of cases) {
        const e = await revertOf(() => registryAs(f.ownerA).setSchema(core.APP_A, schemaId ?? id("schema.bad"), schema));
        expect(e.errorName, error).to.equal(error);
      }
      let e = await revertOf(() => registryAs(f.stranger).setSchema(core.APP_A, id("schema.bad"), input));
      expect(e.errorName).to.equal("NotApplicationOwner");

      const off = await registryAs(f.ownerA).deactivateSchema(core.APP_A, SCHEMA_NEW);
      expect(off.events[0].name).to.equal("SchemaDeactivated");
      expect((await registry.getSchema(core.APP_A, SCHEMA_NEW)).active).to.equal(false);
      e = await revertOf(() => registryAs(f.ownerA).deactivateSchema(core.APP_A, id("schema.none")));
      expect(e.errorName).to.equal("SchemaNotFound");
      expect(e.decoded.signature).to.equal("SchemaNotFound()");
    });

    it("admitAttestor and setAttestorStatus (suspend, reinstate, revoke is final)", async function () {
      const admitted = await registryAs(f.ownerA).admitAttestor(core.APP_A, f.outsider.address, core.ORG_4, [core.ROLE_CUSTOMS]);
      expect(admitted.events[0].args).to.deep.equal({
        appId: core.APP_A, attestor: f.outsider.address, orgId: core.ORG_4, roles: [core.ROLE_CUSTOMS],
      });
      expect(await registry.hasRole(core.APP_A, f.outsider.address, core.ROLE_CUSTOMS)).to.equal(true);
      let e = await revertOf(() => registryAs(f.ownerA).admitAttestor(core.APP_A, f.outsider.address, core.ORG_4, [core.ROLE_CUSTOMS]));
      expect(e.errorName).to.equal("AttestorAlreadyAdmitted");
      e = await revertOf(() => registryAs(f.ownerA).admitAttestor(core.APP_A, f.stranger.address, core.ORG_4, []));
      expect(e.errorName).to.equal("AttestorNoRoles");

      const suspended = await registryAs(f.ownerA).setAttestorStatus(core.APP_A, f.outsider.address, AttestorStatus.SUSPENDED, "audit");
      expect(suspended.events[0].args).to.deep.equal({
        appId: core.APP_A, attestor: f.outsider.address, status: BigInt(AttestorStatus.SUSPENDED), reason: "audit",
      });
      expect(await registry.isAttestorActive(core.APP_A, f.outsider.address)).to.equal(false);
      await registryAs(f.ownerA).setAttestorStatus(core.APP_A, f.outsider.address, AttestorStatus.ACTIVE, "cleared");
      expect(await registry.isAttestorActive(core.APP_A, f.outsider.address)).to.equal(true);
      await registryAs(f.ownerA).setAttestorStatus(core.APP_A, f.outsider.address, AttestorStatus.REVOKED, "fraud");
      expect((await registry.getAttestor(core.APP_A, f.outsider.address)).status).to.equal(AttestorStatus.REVOKED);
      e = await revertOf(() => registryAs(f.ownerA).setAttestorStatus(core.APP_A, f.outsider.address, AttestorStatus.ACTIVE, "back"));
      expect(e.errorName).to.equal("AttestorIsRevoked");
      e = await revertOf(() => registryAs(f.ownerA).setAttestorStatus(core.APP_A, f.inspector.address, AttestorStatus.NONE, "x"));
      expect(e.errorName).to.equal("InvalidAttestorStatus");
      e = await revertOf(() => registryAs(f.ownerA).setAttestorStatus(core.APP_A, f.stranger.address, AttestorStatus.SUSPENDED, "x"));
      expect(e.errorName).to.equal("AttestorNotFound");
    });
  });

  describe("RegistryClient: network administration", function () {
    it("guardian: set, replace, remove; only the network admin", async function () {
      const set = await registryAs(f.admin).setGuardian(f.stranger.address);
      expect(set.events[0]).to.include({ contract: "PoVRegistry", name: "GuardianSet" });
      expect(set.events[0].args).to.deep.equal({ guardian: f.stranger.address });
      expect(await registry.guardian()).to.equal(f.stranger.address);
      await registryAs(f.admin).removeGuardian();
      expect(await registry.guardian()).to.equal(ethers.ZeroAddress);
      const e = await revertOf(() => registryAs(f.guardian).setGuardian(f.guardian.address));
      expect(e.errorName).to.equal("NotNetworkAdmin");
      expect(e.decoded.signature).to.equal("NotNetworkAdmin()");
    });

    it("fact-type allow-list: register a type, allow an application, and the gate follows it at once", async function () {
      const FACT_NEW = id("WAREHOUSE_RECEIPT");
      const SCHEMA_NEW = id("schema.warehouse");
      const schema = { ...core.schema({ factType: FACT_NEW, globalFact: true, purpose: id("STORAGE") }) };

      let e = await revertOf(() => registryAs(f.ownerA).setSchema(core.APP_A, SCHEMA_NEW, schema));
      expect(e.errorName).to.equal("SchemaFactTypeNotRegistered");
      const registered = await registryAs(f.admin).registerFactType(FACT_NEW);
      expect(registered.events[0].args).to.deep.equal({ factType: FACT_NEW, registered: true });
      expect(await registry.isFactTypeRegistered(FACT_NEW)).to.equal(true);
      e = await revertOf(() => registryAs(f.ownerA).setSchema(core.APP_A, SCHEMA_NEW, schema));
      expect(e.errorName).to.equal("SchemaFactTypeNotAllowed");

      const allowed = await registryAs(f.admin).setFactTypeApplication(FACT_NEW, core.APP_A, true);
      expect(allowed.events[0].args).to.deep.equal({ factType: FACT_NEW, appId: core.APP_A, allowed: true });
      expect(await registry.isFactTypeAllowed(FACT_NEW, core.APP_A)).to.equal(true);
      await registryAs(f.ownerA).setSchema(core.APP_A, SCHEMA_NEW, schema);

      // Disallow: the existing schema stops passing claims (gate check 1b) until the allowance is back.
      await registryAs(f.admin).setFactTypeApplication(FACT_NEW, core.APP_A, false);
      expect((await registry.claimContext(core.APP_A, SCHEMA_NEW, f.consumer.address)).factTypeOk).to.equal(false);
      const claim = core.makeClaim({ schemaId: SCHEMA_NEW, subject: id("subject.allow") });
      const atts = await attestations(claim, standardSigners());
      const blocked = await gateAs(f.consumer).verify(claim, atts);
      expect(blocked).to.include({ passed: false, outcome: Outcome.FAIL_INCOMPLETE, reason: "E_FACT_TYPE_NOT_ALLOWED" });
      await registryAs(f.admin).setFactTypeApplication(FACT_NEW, core.APP_A, true);
      expect((await gateAs(f.consumer).verify(claim, await attestations(claim, standardSigners()))).passed).to.equal(true);

      // Unregistering the type has the same effect.
      await registryAs(f.admin).registerFactType(FACT_NEW, false);
      expect(await registry.isFactTypeRegistered(FACT_NEW)).to.equal(false);
      expect(await registry.isFactTypeAllowed(FACT_NEW, core.APP_A)).to.equal(false);

      e = await revertOf(() => registryAs(f.ownerA).registerFactType(id("X")));
      expect(e.errorName).to.equal("NotNetworkAdmin");
      e = await revertOf(() => registryAs(f.ownerA).setFactTypeApplication(FACT_NEW, core.APP_A, true));
      expect(e.errorName).to.equal("NotNetworkAdmin");
    });

    it("network suspension of an attestor, and deactivating an application", async function () {
      const suspended = await registryAs(f.admin).setNetworkSuspended(f.inspector.address, true, "key leaked");
      expect(suspended.events[0].args).to.deep.equal({ attestor: f.inspector.address, suspended: true, reason: "key leaked" });
      expect(await registry.isAttestorActive(core.APP_A, f.inspector.address)).to.equal(false);
      expect((await registry.getAttestor(core.APP_A, f.inspector.address)).networkSuspended).to.equal(true);
      const claim = core.makeClaim({ subject: id("subject.suspended") });
      const result = await gateAs(f.consumer).verify(claim, await attestations(claim, standardSigners()));
      expect(result).to.include({ passed: false, outcome: Outcome.FAIL_REVOKED, reason: "E_ATTESTOR_NOT_ACTIVE" });
      await registryAs(f.admin).setNetworkSuspended(f.inspector.address, false, "rotated");

      await registryAs(f.admin).setApplicationActive(core.APP_A, false);
      expect(await registry.isApplicationActive(core.APP_A)).to.equal(false);
      // An inactive application is a caller error at the gate, not a verdict.
      const e = await revertOf(() => gateAs(f.consumer).verify(claim, []));
      expect(e.errorName).to.equal("NotConsumer");
      expect(e.errorArgs).to.deep.equal({ appId: core.APP_A, caller: f.consumer.address });
      await registryAs(f.admin).setApplicationActive(core.APP_A, true);
    });

    it("network admin hand-over in two steps; setGate only once", async function () {
      await registryAs(f.admin).transferNetworkAdmin(f.stranger.address);
      expect(await registry.pendingNetworkAdmin()).to.equal(f.stranger.address);
      expect(await registry.networkAdmin()).to.equal(f.admin.address);
      let e = await revertOf(() => registryAs(f.outsider).acceptNetworkAdmin());
      expect(e.errorName).to.equal("NotPendingNetworkAdmin");
      const accepted = await registryAs(f.stranger).acceptNetworkAdmin();
      expect(accepted.events[0].args).to.deep.equal({ previousAdmin: f.admin.address, newAdmin: f.stranger.address });
      expect(await registry.networkAdmin()).to.equal(f.stranger.address);
      e = await revertOf(() => registryAs(f.stranger).setGate(f.stranger.address));
      expect(e.errorName).to.equal("GateAlreadySet");
    });
  });

  describe("GateClient: verify, records and the record hash", function () {
    it("reads of the gate's configuration", async function () {
      expect(gate.contractName).to.equal("PoVGate");
      expect(await gate.registryAddress()).to.equal(registryAddr);
      expect(await gate.ledgerAddress()).to.equal(await f.ledger.getAddress());
      expect(await gate.domainSeparator()).to.equal(sdk.domainSeparator(chainId, gateAddr));
      expect(await gate.paused()).to.equal(false);
      expect(await gate.recordCount()).to.equal(0n);
      const signer = await gate.attestorSigner(f.inspector);
      expect(signer).to.be.instanceOf(AttestorSigner);
      expect(signer.chainId).to.equal(chainId);
      expect(signer.gateAddress).to.equal(gateAddr);
      const claim = core.makeClaim();
      expect(await gate.attestationDigest(claim, core.ROLE_INSPECTOR, 100, 200)).to.equal(
        signer.digest(claim, core.ROLE_INSPECTOR, 100, 200)
      );
      const a = [f.inspector.address, f.carrier.address];
      const r = [core.ROLE_INSPECTOR, core.ROLE_CARRIER];
      expect(await gate.attestorsHashOnChain(a, r)).to.equal(sdk.attestorsHashOf(a, r));
    });

    it("verify → PASS: record, attestors, uniqueness key, and both off-chain checks", async function () {
      const claim = core.makeClaim({ schemaId: core.SCHEMA_GLOBAL, subject: id("subject.pass") });
      const atts = await attestations(claim, standardSigners());
      const sim = await gateAs(f.consumer).simulateVerify(claim, atts);
      expect(sim).to.include({ passed: true, outcome: Outcome.PASS, reason: "PASS" });

      const result = await gateAs(f.consumer).verify(claim, atts);
      expect(result).to.include({ passed: true, outcome: Outcome.PASS, outcomeName: "PASS", reason: "PASS" });
      expect(result.recordId).to.equal(sim.recordId);
      expect(result.recordId).to.equal(sdk.recordIdOf(chainId, gateAddr, claim.appId, claim.subject, 1n));
      expect(result.uniquenessKey).to.equal(sim.uniquenessKey);
      expect(result.uniquenessKey).to.equal(await gate.uniquenessKeyFor(claim.appId, claim.schemaId, claim.factHash));
      expect(result.uniquenessKey).to.equal(
        sdk.uniquenessKeyOf(claim.appId, await registry.getSchema(claim.appId, claim.schemaId), claim.factHash)
      );
      expect(result.events.map((e) => e.name)).to.include("ClaimPassed");

      const record = await gate.getRecord(result.recordId);
      expect(record).to.include({
        recordId: result.recordId, appId: claim.appId, subject: claim.subject, schemaId: claim.schemaId,
        povHash: claim.povHash, factHash: claim.factHash, uniquenessKey: result.uniquenessKey,
        consumer: f.consumer.address, status: RecordStatus.VALID,
      });
      expect(record.verifiedAt).to.equal(await gate.latestBlockTimestamp());
      expect(await gate.isValid(result.recordId)).to.equal(true);
      expect(await gate.recordOf(claim.appId, claim.subject)).to.equal(result.recordId);
      expect(await gate.recordCount()).to.equal(1n);
      expect(await gate.getRecordAttestors(result.recordId)).to.deep.equal({
        attestors: [f.inspector.address, f.carrier.address], roles: [core.ROLE_INSPECTOR, core.ROLE_CARRIER],
      });

      // Recompute the record hash and the attestors hash here and compare with the chain.
      const check = await gate.checkRecordHash(result.recordId);
      expect(check.ok).to.equal(true);
      expect(check.computed).to.equal(await f.gate.recordHash(result.recordId));
      expect(check.onChain).to.equal(await gate.recordHash(result.recordId));
      expect(check.record).to.deep.equal(record);
      expect(check.computed).to.equal(core.offchainRecordHash(chainId, gateAddr, record));
      const attestorsCheck = await gate.checkAttestors(result.recordId);
      expect(attestorsCheck.ok).to.equal(true);
      expect(attestorsCheck.computed).to.equal(record.attestorsHash);
      expect(attestorsCheck.expected).to.equal(record.attestorsHash);
      expect(attestorsCheck.attestors).to.deep.equal([f.inspector.address, f.carrier.address]);
      // A client pointed at another address computes another hash: the gate is part of it.
      expect(sdk.recordHashOf(chainId, registryAddr, record)).to.not.equal(check.onChain);
    });

    it("verify → a rejected claim is returned decoded (wrong signer, missing quorum)", async function () {
      const claim = core.makeClaim({ subject: id("subject.fail") });
      const wrongSigner = await attestations(claim, [[f.stranger, core.ROLE_INSPECTOR], [f.carrier, core.ROLE_CARRIER]]);
      const sim = await gateAs(f.consumer).simulateVerify(claim, wrongSigner);
      expect(sim).to.include({ passed: false, outcome: Outcome.FAIL_SIG, outcomeName: "FAIL_SIG", reason: "E_ATTESTOR_UNKNOWN" });
      expect(sim.explanation).to.contain("not admitted as an attestor");
      const result = await gateAs(f.consumer).verify(claim, wrongSigner);
      expect(result).to.include({
        passed: false, outcome: Outcome.FAIL_SIG, reason: "E_ATTESTOR_UNKNOWN", recordId: ethers.ZeroHash,
        uniquenessKey: ethers.ZeroHash,
      });
      expect(result.events[0]).to.include({ contract: "PoVGate", name: "ClaimFailed" });

      const twoOfOneRole = await attestations(claim, [[f.inspector, core.ROLE_INSPECTOR], [f.both, core.ROLE_INSPECTOR]]);
      expect(await gateAs(f.consumer).verify(claim, twoOfOneRole)).to.include({
        passed: false, outcome: Outcome.FAIL_INCOMPLETE, reason: "E_QUORUM_MISSING",
      });
      const sameOrg = await attestations(claim, [[f.inspector, core.ROLE_INSPECTOR], [f.sameOrg, core.ROLE_CARRIER]]);
      expect(await gateAs(f.consumer).verify(claim, sameOrg)).to.include({
        passed: false, outcome: Outcome.FAIL_CONFLICT, reason: "E_SAME_ORG_DUPLICATE",
      });
      expect(await gate.recordCount()).to.equal(0n);
    });

    it("verify: caller errors revert decoded (not a consumer, too many attestations); unknown record", async function () {
      const claim = core.makeClaim();
      let e = await revertOf(() => gateAs(f.stranger).verify(claim, []));
      expect(e.errorName).to.equal("NotConsumer");
      expect(e.errorArgs).to.deep.equal({ appId: claim.appId, caller: f.stranger.address });
      const one = (await attestations(claim, [[f.inspector, core.ROLE_INSPECTOR]]))[0];
      e = await revertOf(() => gateAs(f.consumer).verify(claim, Array(17).fill(one)));
      expect(e.errorName).to.equal("TooManyAttestations");
      expect(e.errorArgs).to.deep.equal({ given: 17n, max: 16n });

      const unknown = id("record.none");
      expect((await gate.getRecord(unknown)).status).to.equal(RecordStatus.NONE);
      expect(await gate.getRecordAttestors(unknown)).to.deep.equal({ attestors: [], roles: [] });
      expect(await gate.isValid(unknown)).to.equal(false);
      e = await revertOf(() => gate.recordHash(unknown));
      expect(e.errorName).to.equal("RecordNotFound");
      expect(e.errorArgs).to.deep.equal({ recordId: unknown });
      e = await revertOf(() => gate.checkRecordHash(unknown));
      expect(e.errorName).to.equal("RecordNotFound");
    });
  });

  describe("GateClient: pause state and revoke", function () {
    async function passed(subject) {
      const claim = core.makeClaim({ subject: id(subject), factHash: id("fact." + subject) });
      const result = await gateAs(f.consumer).verify(claim, await attestations(claim, standardSigners()));
      expect(result.passed, result.explanation).to.equal(true);
      return { claim, recordId: result.recordId };
    }

    it("guardian pauses, only the network admin unpauses; verify reverts GatePaused meanwhile", async function () {
      const claim = core.makeClaim({ subject: id("subject.paused") });
      const atts = await attestations(claim, standardSigners());

      let e = await revertOf(() => gateAs(f.stranger).pause());
      expect(e.errorName).to.equal("NotAuthorizedToPause");
      expect(e.errorArgs).to.deep.equal({ caller: f.stranger.address });

      const paused = await gateAs(f.guardian).pause();
      expect(paused.events[0]).to.include({ contract: "PoVGate", name: "Paused" });
      expect(paused.events[0].args).to.deep.equal({ account: f.guardian.address });
      expect(await gate.paused()).to.equal(true);

      e = await revertOf(() => gateAs(f.consumer).verify(claim, atts));
      expect(e.errorName).to.equal("GatePaused");
      expect(e.message).to.equal("PoVGate.verify reverted: GatePaused()");
      e = await revertOf(() => gateAs(f.consumer).simulateVerify(claim, atts));
      expect(e.errorName).to.equal("GatePaused");
      e = await revertOf(() => gateAs(f.guardian).pause());
      expect(e.errorName).to.equal("EnforcedPause"); // already paused

      // The guardian cannot unpause.
      e = await revertOf(() => gateAs(f.guardian).unpause());
      expect(e.errorName).to.equal("NotNetworkAdmin");
      expect(e.errorArgs).to.deep.equal({ caller: f.guardian.address });
      expect(e.decoded.signature).to.equal("NotNetworkAdmin(address)");

      const unpaused = await gateAs(f.admin).unpause();
      expect(unpaused.events[0].name).to.equal("Unpaused");
      expect(await gate.paused()).to.equal(false);
      expect((await gateAs(f.consumer).verify(claim, await attestations(claim, standardSigners()))).passed).to.equal(true);
      e = await revertOf(() => gateAs(f.admin).unpause());
      expect(e.errorName).to.equal("ExpectedPause");
      // The network admin can pause too.
      await gateAs(f.admin).pause();
      expect(await gate.paused()).to.equal(true);
    });

    it("revoke: by the application owner or the network admin, also while paused; the key stays spent", async function () {
      const first = await passed("subject.revoke.1");
      const second = await passed("subject.revoke.2");

      let e = await revertOf(() => gateAs(f.stranger).revoke(first.recordId, "nope"));
      expect(e.errorName).to.equal("NotAuthorizedToRevoke");
      expect(e.errorArgs).to.deep.equal({ caller: f.stranger.address });
      e = await revertOf(() => gateAs(f.ownerB).revoke(first.recordId, "another application's owner"));
      expect(e.errorName).to.equal("NotAuthorizedToRevoke");

      await gateAs(f.guardian).pause();
      const hashBefore = await gate.recordHash(first.recordId);
      const revoked = await gateAs(f.ownerA).revoke(first.recordId, "document withdrawn");
      const event = sdk.findEvent(revoked.events, "RecordRevoked");
      expect(event.args).to.deep.equal({
        recordId: first.recordId, appId: first.claim.appId, subject: first.claim.subject, reason: "document withdrawn",
        by: f.ownerA.address,
      });
      expect((await gate.getRecord(first.recordId)).status).to.equal(RecordStatus.REVOKED);
      expect(await gate.isValid(first.recordId)).to.equal(false);
      // Status is not part of the record hash: the check still holds after revocation.
      expect(await gate.recordHash(first.recordId)).to.equal(hashBefore);
      expect((await gate.checkRecordHash(first.recordId)).ok).to.equal(true);
      expect((await registry.getAttestor(core.APP_A, f.inspector.address)).reversalCount).to.equal(1n);

      await gateAs(f.admin).revoke(second.recordId, "network decision");
      expect(await gate.isValid(second.recordId)).to.equal(false);
      await gateAs(f.admin).unpause();

      e = await revertOf(() => gateAs(f.ownerA).revoke(first.recordId, "twice"));
      expect(e.errorName).to.equal("RecordNotValid");
      expect(e.errorArgs).to.deep.equal({ recordId: first.recordId });
      e = await revertOf(() => gateAs(f.ownerA).revoke(id("record.none"), "unknown"));
      expect(e.errorName).to.equal("RecordNotFound");

      // A revoked fact cannot be claimed again, even under a new subject.
      const again = core.makeClaim({ subject: id("subject.revoke.again"), factHash: first.claim.factHash });
      expect(await gateAs(f.consumer).verify(again, await attestations(again, standardSigners()))).to.include({
        passed: false, outcome: Outcome.FAIL_DUPLICATE, reason: "E_FACT_ALREADY_CLAIMED",
      });
    });
  });
});
