// @edma/sdk against real deployed contracts in the Hardhat network: the PoV core.
// RegistryClient (two-step application transfer, guardian, shared fact types — allow-list,
// purposes, network-approved attestors — schemas, attestors and their active period, network
// administration) and GateClient (verify, pause state, revoke, records, off-chain record-hash
// checks), with their failure paths.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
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

  /**
   * Attestations for a claim, signed with the SDK for `consumer` (default: the EOA consumer of
   * application A, which calls the gate directly in these tests).
   */
  async function attestations(claim, signers, consumer = f.consumer.address, issuedAt) {
    const at = issuedAt ?? (await gate.latestBlockTimestamp());
    const out = [];
    for (const [signer, role] of signers) {
      out.push(await (await gate.attestorSigner(signer, consumer)).attest(claim, role, { issuedAt: at }));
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

      // Local schema (no shared fact type): no network approval is needed, and none is read.
      const activeSince = Number(await f.registry.activeSince(core.APP_A, f.inspector.address));
      expect(await registry.attestorContext(core.APP_A, f.inspector.address, core.ROLE_INSPECTOR)).to.deep.equal({
        orgId: core.ORG_1, status: AttestorStatus.ACTIVE, networkSuspended: false, holdsRole: true,
        networkApproved: true, activeSince,
      });
      // The chain's own answer, field by field, for a shared fact type.
      const raw = await f.registry.attestorContext(core.APP_A, f.inspector.address, core.ROLE_INSPECTOR, core.FACT_BOL);
      expect(await registry.attestorContext(core.APP_A, f.inspector.address, core.ROLE_INSPECTOR, core.FACT_BOL)).to.deep.equal({
        orgId: raw.orgId, status: Number(raw.status), networkSuspended: raw.networkSuspended, holdsRole: raw.holdsRole,
        networkApproved: raw.networkApproved, activeSince: Number(raw.activeSince_),
      });
      expect(raw.networkApproved).to.equal(true);
      // An admitted key whose network approval was withdrawn: not approved under a global schema
      // of FACT_BOL, while a local schema (no shared fact type) does not ask.
      await f.registry.connect(f.admin).setFactTypeAttestor(core.FACT_BOL, f.sameOrg.address, false);
      expect((await registry.attestorContext(core.APP_A, f.sameOrg.address, core.ROLE_CARRIER, core.FACT_BOL)).networkApproved).to.equal(false);
      expect((await registry.attestorContext(core.APP_A, f.sameOrg.address, core.ROLE_CARRIER)).networkApproved).to.equal(true);
      // A key that is not admitted in the application: status NONE, everything else empty.
      expect(await registry.attestorContext(core.APP_A, f.outsider.address, core.ROLE_INSPECTOR)).to.deep.equal({
        orgId: ethers.ZeroHash, status: AttestorStatus.NONE, networkSuspended: false, holdsRole: false,
        networkApproved: false, activeSince: 0,
      });
      expect(await registry.attestorContext(core.APP_A, f.inspector.address, core.ROLE_CARRIER, core.FACT_BOL)).to.include({
        holdsRole: false, networkApproved: true,
      });
      const none = await registry.attestorContext(core.APP_A, f.stranger.address, core.ROLE_INSPECTOR);
      expect(none).to.include({ status: AttestorStatus.NONE, orgId: ethers.ZeroHash, activeSince: 0 });

      // attestorContextFor takes the shared fact type from the schema, as the gate does.
      expect(await registry.attestorContextFor(core.APP_A, core.SCHEMA_GLOBAL, f.inspector.address, core.ROLE_INSPECTOR)).to.deep.equal(
        await registry.attestorContext(core.APP_A, f.inspector.address, core.ROLE_INSPECTOR, core.FACT_BOL)
      );
      expect(await registry.attestorContextFor(core.APP_A, core.SCHEMA_ON_BOARD, f.inspector.address, core.ROLE_INSPECTOR)).to.deep.equal(
        await registry.attestorContext(core.APP_A, f.inspector.address, core.ROLE_INSPECTOR, ethers.ZeroHash)
      );
    });

    it("shared fact types: purposes, network-approved attestors, the limits and the active period", async function () {
      expect(await registry.isFactPurposeRegistered(core.FACT_BOL, core.PURPOSE_ON_BOARD)).to.equal(true);
      expect(await registry.isFactPurposeRegistered(core.FACT_BOL, core.PURPOSE_CUSTOMS)).to.equal(false);
      expect(await registry.isFactPurposeRegistered(core.FACT_LOCAL, core.PURPOSE_ON_BOARD)).to.equal(false);
      expect(await registry.isFactTypeAttestor(core.FACT_BOL, f.inspector.address)).to.equal(true);
      expect(await registry.isFactTypeAttestor(core.FACT_BOL, f.outsider.address)).to.equal(false);
      expect(await registry.isFactTypeAttestor(core.FACT_LOCAL, f.inspector.address)).to.equal(false);
      expect(await registry.maxAttestations()).to.equal(Number(await f.registry.MAX_ATTESTATIONS()));
      expect(await registry.maxAttestations()).to.equal(await gate.maxAttestations());
      expect(await gate.maxAttestations()).to.equal(Number(await f.gate.MAX_ATTESTATIONS()));
      expect(await registry.minMaxAgeSeconds()).to.equal(Number(await f.registry.MIN_MAX_AGE_SECONDS()));
      const info = await registry.getAttestor(core.APP_A, f.inspector.address);
      expect(await registry.activeSince(core.APP_A, f.inspector.address)).to.equal(info.admittedAt);
      expect(await registry.activeSince(core.APP_A, f.inspector.address)).to.equal(
        Number(await f.registry.activeSince(core.APP_A, f.inspector.address))
      );
      expect(await registry.activeSince(core.APP_A, f.stranger.address)).to.equal(0);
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
        // New rules: role count, zero roles, a quorum no claim could carry, unregistered purposes.
        [{ ...input, requiredRoles: Array.from({ length: 17 }, (_, i) => id("ROLE_" + i)), minAttestations: 17 }, "SchemaTooManyRoles"],
        [{ ...input, requiredRoles: [core.ROLE_INSPECTOR, ethers.ZeroHash], minAttestations: 2 }, "SchemaZeroRole"],
        [{ ...input, minAttestations: 17 }, "SchemaMinAttestationsTooHigh"],
        [{ ...input, factType: core.FACT_BOL, purpose: id("UNREGISTERED_PURPOSE"), globalFact: true }, "SchemaPurposeNotRegistered"],
      ];
      // 16 roles and 16 attestations are the most a schema may ask for.
      await registryAs(f.ownerA).setSchema(core.APP_A, id("schema.sixteen"), {
        ...input, purpose: id("P16"), requiredRoles: Array.from({ length: 16 }, (_, i) => id("ROLE_" + i)), minAttestations: 16,
      });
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
      expect(e.decoded.signature).to.equal("SchemaNotFound(bytes32,bytes32)");
      expect(e.errorArgs).to.deep.equal({ appId: core.APP_A, schemaId: id("schema.none") });
    });

    it("admitAttestor and setAttestorStatus (suspend, no reinstatement, revoke is final)", async function () {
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
      // The active period starts at admission and never restarts: a suspended key cannot be
      // reinstated (the organisation is admitted again with a new key).
      const admittedAt = (await registry.getAttestor(core.APP_A, f.outsider.address)).admittedAt;
      expect(await registry.activeSince(core.APP_A, f.outsider.address)).to.equal(admittedAt);
      e = await revertOf(() => registryAs(f.ownerA).setAttestorStatus(core.APP_A, f.outsider.address, AttestorStatus.ACTIVE, "cleared"));
      expect(e.errorName).to.equal("ReinstatementNotAllowed");
      expect(await registry.isAttestorActive(core.APP_A, f.outsider.address)).to.equal(false);
      expect(await registry.activeSince(core.APP_A, f.outsider.address)).to.equal(admittedAt);
      expect(await registry.activeSince(core.APP_A, f.outsider.address)).to.equal(
        Number(await f.registry.activeSince(core.APP_A, f.outsider.address))
      );
      // The network's approval for a shared fact type has its own period.
      expect(await registry.approvedSince(core.FACT_BOL, f.outsider.address)).to.equal(0);
      expect(await registry.earliestIssuedAt(core.APP_A, f.outsider.address, core.FACT_BOL)).to.equal(admittedAt);
      await registryAs(f.admin).setFactTypeAttestor(core.FACT_BOL, f.outsider.address, true);
      const approvedAt = await time.latest();
      expect(await registry.approvedSince(core.FACT_BOL, f.outsider.address)).to.equal(approvedAt);
      expect(approvedAt).to.be.greaterThan(admittedAt);
      expect(await registry.earliestIssuedAt(core.APP_A, f.outsider.address, core.FACT_BOL)).to.equal(approvedAt);
      expect(await registry.earliestIssuedAt(core.APP_A, f.outsider.address)).to.equal(admittedAt);
      expect(await registry.earliestIssuedAt(core.APP_B, f.outsider.address, core.FACT_BOL)).to.equal(0); // not admitted there
      expect((await registry.attestorContext(core.APP_A, f.outsider.address, core.ROLE_CUSTOMS, core.FACT_BOL)).activeSince).to.equal(approvedAt);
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
      expect(e.decoded.signature).to.equal("NotNetworkAdmin(address)");
      expect(e.errorArgs).to.deep.equal({ caller: f.guardian.address });
      expect(e.decoded.contracts).to.include.members(["PoVRegistry", "PoVGate"]);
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

      // The purpose of a shared fact type is registered by the network, not chosen by the application.
      e = await revertOf(() => registryAs(f.ownerA).setSchema(core.APP_A, SCHEMA_NEW, schema));
      expect(e.errorName).to.equal("SchemaPurposeNotRegistered");
      e = await revertOf(() => registryAs(f.ownerA).registerFactPurpose(FACT_NEW, id("STORAGE")));
      expect(e.errorName).to.equal("NotNetworkAdmin");
      expect(e.errorArgs).to.deep.equal({ caller: f.ownerA.address });
      const purpose = await registryAs(f.admin).registerFactPurpose(FACT_NEW, id("STORAGE"));
      expect(purpose.events.map((x) => `${x.contract}.${x.name}`)).to.deep.equal(["PoVRegistry.FactPurposeRegistered"]);
      expect(purpose.events[0].args).to.deep.equal({ factType: FACT_NEW, purpose: id("STORAGE") });
      expect(await registry.isFactPurposeRegistered(FACT_NEW, id("STORAGE"))).to.equal(true);
      expect(await f.registry.isFactPurposeRegistered(FACT_NEW, id("STORAGE"))).to.equal(true);
      e = await revertOf(() => registryAs(f.admin).registerFactPurpose(id("UNKNOWN_TYPE"), id("STORAGE")));
      expect(e.errorName).to.equal("FactTypeNotRegistered");
      expect(e.errorArgs).to.deep.equal({ factType: id("UNKNOWN_TYPE") });
      e = await revertOf(() => registryAs(f.admin).registerFactPurpose(FACT_NEW, ethers.ZeroHash));
      expect(e.errorName).to.equal("ZeroValue");
      await registryAs(f.ownerA).setSchema(core.APP_A, SCHEMA_NEW, schema);

      // The application admitted its attestors, but for a shared fact type the network must approve them too.
      const early = core.makeClaim({ schemaId: SCHEMA_NEW, subject: id("subject.unapproved") });
      const notApproved = await gateAs(f.consumer).verify(early, await attestations(early, standardSigners()));
      expect(notApproved).to.include({ passed: false, outcome: Outcome.FAIL_SIG, reason: "E_ATTESTOR_NOT_NETWORK_APPROVED" });
      expect(notApproved.explanation).to.contain("not approved by the network");
      e = await revertOf(() => registryAs(f.ownerA).setFactTypeAttestor(FACT_NEW, f.inspector.address, true));
      expect(e.errorName).to.equal("NotNetworkAdmin");
      e = await revertOf(() => registryAs(f.admin).setFactTypeAttestor(FACT_NEW, ethers.ZeroAddress, true));
      expect(e.errorName).to.equal("ZeroAddress");
      const approved = await registryAs(f.admin).setFactTypeAttestor(FACT_NEW, f.inspector.address, true);
      expect(approved.events[0]).to.include({ contract: "PoVRegistry", name: "FactTypeAttestorSet" });
      expect(approved.events[0].args).to.deep.equal({ factType: FACT_NEW, attestor: f.inspector.address, approved: true });
      await registryAs(f.admin).setFactTypeAttestor(FACT_NEW, f.carrier.address, true);
      expect(await registry.isFactTypeAttestor(FACT_NEW, f.carrier.address)).to.equal(true);
      expect(await f.registry.isFactTypeAttestor(FACT_NEW, f.carrier.address)).to.equal(true);
      // Withdrawing one approval is felt at the next verification.
      await registryAs(f.admin).setFactTypeAttestor(FACT_NEW, f.carrier.address, false);
      expect(await registry.isFactTypeAttestor(FACT_NEW, f.carrier.address)).to.equal(false);
      expect(await gateAs(f.consumer).simulateVerify(early, await attestations(early, standardSigners()))).to.include({
        passed: false, reason: "E_ATTESTOR_NOT_NETWORK_APPROVED",
      });
      await registryAs(f.admin).setFactTypeAttestor(FACT_NEW, f.carrier.address, true);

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
      // Lifting the suspension restarts the key's active period: what it signed before no longer counts.
      const signedDuring = await time.latest();
      await registryAs(f.admin).setNetworkSuspended(f.inspector.address, false, "rotated");
      const liftedAt = await time.latest();
      expect(await registry.activeSince(core.APP_A, f.inspector.address)).to.equal(liftedAt);
      expect(await registry.networkSuspensionLiftedAt(f.inspector.address)).to.equal(liftedAt);
      expect(await registry.networkSuspensionLiftedAt(f.carrier.address)).to.equal(0);
      expect(await registry.activeSince(core.APP_A, f.inspector.address)).to.equal(
        Number(await f.registry.activeSince(core.APP_A, f.inspector.address))
      );
      const old = await attestations(claim, standardSigners(), f.consumer.address, signedDuring);
      const inactive = await gateAs(f.consumer).verify(claim, old);
      expect(inactive).to.include({ passed: false, outcome: Outcome.FAIL_STALE, reason: "E_SIGNED_WHILE_INACTIVE" });
      expect(inactive.explanation).to.contain("before the start of the attestor's current active period");
      // Signed again after the lifting, the same claim passes.
      expect((await gateAs(f.consumer).simulateVerify(claim, await attestations(claim, standardSigners()))).passed).to.equal(true);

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
      const signer = await gate.attestorSigner(f.inspector, f.consumer.address);
      expect(signer).to.be.instanceOf(AttestorSigner);
      expect(signer.chainId).to.equal(chainId);
      expect(signer.gateAddress).to.equal(gateAddr);
      expect(signer.consumer).to.equal(f.consumer.address);
      const claim = core.makeClaim();
      // The client's digest is the chain's; the signer's is the same; another consumer gives another digest.
      const onChain = await f.gate.attestationDigest(claim, core.ROLE_INSPECTOR, f.consumer.address, 100, 200);
      expect(await gate.attestationDigest(claim, core.ROLE_INSPECTOR, f.consumer.address, 100, 200)).to.equal(onChain);
      expect(signer.digest(claim, core.ROLE_INSPECTOR, 100, 200)).to.equal(onChain);
      expect(await gate.attestationDigest(claim, core.ROLE_INSPECTOR, f.consumerB.address, 100, 200)).to.not.equal(onChain);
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

    it("verify → an attestation signed for another consumer is FAIL_SIG / E_SIG_INVALID", async function () {
      const claim = core.makeClaim({ subject: id("subject.consumer") });
      // Signed for consumerB (a consumer of application B), submitted by application A's consumer.
      const forB = await attestations(claim, standardSigners(), f.consumerB.address);
      expect(forB.map((a) => a.consumer)).to.deep.equal([f.consumerB.address, f.consumerB.address]);
      const result = await gateAs(f.consumer).verify(claim, forB);
      expect(result).to.include({ passed: false, outcome: Outcome.FAIL_SIG, reason: "E_SIG_INVALID" });
      expect(result.explanation).to.contain("signed for another consumer contract");
      // The same result simulated as that consumer from a read-only client.
      expect(await gate.simulateVerifyAs(f.consumer.address, claim, forB)).to.include({ passed: false, reason: "E_SIG_INVALID" });
      // Signed for the right consumer, the same claim passes.
      const forA = await attestations(claim, standardSigners());
      expect((await gate.simulateVerifyAs(f.consumer.address, claim, forA)).passed).to.equal(true);
      expect((await gateAs(f.consumer).verify(claim, forA)).passed).to.equal(true);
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
