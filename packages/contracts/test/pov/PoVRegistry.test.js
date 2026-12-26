const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time, impersonateAccount, setBalance } = require("@nomicfoundation/hardhat-network-helpers");
const {
  id, AttestorStatus,
  APP_A, APP_B, ROLE_INSPECTOR, ROLE_CARRIER, ROLE_CUSTOMS, ORG_1, ORG_2, ORG_4,
  FACT_BOL, FACT_LOCAL, PURPOSE_ON_BOARD, SCHEMA_ON_BOARD, SCHEMA_CUSTOMS, SCHEMA_GLOBAL, MAX_AGE,
  schema, deployCore, deployWithApps,
} = require("./_fixture");

const UNKNOWN_APP = id("app.unknown");
const ZERO32 = ethers.ZeroHash;

/// Both steps of an application hand-over: the owner names the successor, the successor accepts.
async function handOver(registry, from, to, appId) {
  await registry.connect(from).transferApplication(appId, to.address);
  await registry.connect(to).acceptApplication(appId);
}

describe("PoVRegistry", function () {
  describe("deployment and network admin", function () {
    it("sets the network admin and starts closed, with no gate", async function () {
      const Registry = await ethers.getContractFactory("PoVRegistry");
      const [a] = await ethers.getSigners();
      const registry = await Registry.deploy(a.address);
      expect(await registry.networkAdmin()).to.equal(a.address);
      expect(await registry.pendingNetworkAdmin()).to.equal(ethers.ZeroAddress);
      expect(await registry.openRegistration()).to.equal(false);
      expect(await registry.gate()).to.equal(ethers.ZeroAddress);
    });

    it("rejects a zero network admin", async function () {
      const Registry = await ethers.getContractFactory("PoVRegistry");
      await expect(Registry.deploy(ethers.ZeroAddress)).to.be.revertedWithCustomError(Registry, "ZeroAddress");
    });

    it("transfers the network admin in two steps", async function () {
      const { registry, admin, stranger, ownerA } = await loadFixture(deployCore);
      await expect(registry.connect(stranger).transferNetworkAdmin(stranger.address))
        .to.be.revertedWithCustomError(registry, "NotNetworkAdmin");

      await expect(registry.connect(admin).transferNetworkAdmin(ownerA.address))
        .to.emit(registry, "NetworkAdminTransferStarted").withArgs(admin.address, ownerA.address);
      expect(await registry.networkAdmin()).to.equal(admin.address);
      expect(await registry.pendingNetworkAdmin()).to.equal(ownerA.address);

      await expect(registry.connect(stranger).acceptNetworkAdmin())
        .to.be.revertedWithCustomError(registry, "NotPendingNetworkAdmin");
      await expect(registry.connect(admin).acceptNetworkAdmin())
        .to.be.revertedWithCustomError(registry, "NotPendingNetworkAdmin");

      await expect(registry.connect(ownerA).acceptNetworkAdmin())
        .to.emit(registry, "NetworkAdminChanged").withArgs(admin.address, ownerA.address);
      expect(await registry.networkAdmin()).to.equal(ownerA.address);
      expect(await registry.pendingNetworkAdmin()).to.equal(ethers.ZeroAddress);

      // the old admin has lost its powers, the new one has them
      await expect(registry.connect(admin).setOpenRegistration(true))
        .to.be.revertedWithCustomError(registry, "NotNetworkAdmin");
      await registry.connect(ownerA).setOpenRegistration(true);
    });

    it("lets the admin cancel a pending transfer", async function () {
      const { registry, admin, ownerA } = await loadFixture(deployCore);
      await registry.connect(admin).transferNetworkAdmin(ownerA.address);
      await registry.connect(admin).transferNetworkAdmin(ethers.ZeroAddress);
      await expect(registry.connect(ownerA).acceptNetworkAdmin())
        .to.be.revertedWithCustomError(registry, "NotPendingNetworkAdmin");
      expect(await registry.networkAdmin()).to.equal(admin.address);
    });
  });

  describe("setGate", function () {
    async function noGate() {
      const [admin, stranger, g1, g2] = await ethers.getSigners();
      const registry = await (await ethers.getContractFactory("PoVRegistry")).deploy(admin.address);
      return { registry, admin, stranger, g1, g2 };
    }

    it("only the network admin", async function () {
      const { registry, stranger, g1 } = await loadFixture(noGate);
      await expect(registry.connect(stranger).setGate(g1.address))
        .to.be.revertedWithCustomError(registry, "NotNetworkAdmin");
    });

    it("rejects zero", async function () {
      const { registry, admin } = await loadFixture(noGate);
      await expect(registry.connect(admin).setGate(ethers.ZeroAddress))
        .to.be.revertedWithCustomError(registry, "ZeroAddress");
    });

    it("works exactly once", async function () {
      const { registry, admin } = await loadFixture(noGate);
      // Two gates that both name this registry (setGate requires it: GateRegistryMismatch otherwise).
      const Gate = await ethers.getContractFactory("PoVGate");
      const Ledger = await ethers.getContractFactory("OneClaimLedger");
      const reg = await registry.getAddress();
      const g1 = { address: await (await Gate.deploy(reg, await (await Ledger.deploy()).getAddress())).getAddress() };
      const g2 = { address: await (await Gate.deploy(reg, await (await Ledger.deploy()).getAddress())).getAddress() };
      await expect(registry.connect(admin).setGate(g1.address)).to.emit(registry, "GateSet").withArgs(g1.address);
      expect(await registry.gate()).to.equal(g1.address);
      await expect(registry.connect(admin).setGate(g2.address))
        .to.be.revertedWithCustomError(registry, "GateAlreadySet");
      await expect(registry.connect(admin).setGate(g1.address))
        .to.be.revertedWithCustomError(registry, "GateAlreadySet");
      expect(await registry.gate()).to.equal(g1.address);
    });
  });

  describe("network administration", function () {
    it("setGuardian: only admin, emits, can be replaced and removed", async function () {
      const { admin, stranger, ownerA } = await loadFixture(deployCore);
      // a registry of its own: the shared fixture already names a guardian
      const registry = await (await ethers.getContractFactory("PoVRegistry")).deploy(admin.address);
      expect(await registry.guardian()).to.equal(ethers.ZeroAddress);
      for (const who of [stranger, ownerA]) {
        await expect(registry.connect(who).setGuardian(who.address))
          .to.be.revertedWithCustomError(registry, "NotNetworkAdmin");
      }
      await expect(registry.connect(admin).setGuardian(stranger.address))
        .to.emit(registry, "GuardianSet").withArgs(stranger.address);
      expect(await registry.guardian()).to.equal(stranger.address);
      // the guardian has no power in the registry itself
      await expect(registry.connect(stranger).setGuardian(stranger.address))
        .to.be.revertedWithCustomError(registry, "NotNetworkAdmin");
      await expect(registry.connect(stranger).setOpenRegistration(true))
        .to.be.revertedWithCustomError(registry, "NotNetworkAdmin");
      await registry.connect(admin).setGuardian(ownerA.address);
      expect(await registry.guardian()).to.equal(ownerA.address);
      await expect(registry.connect(admin).setGuardian(ethers.ZeroAddress))
        .to.emit(registry, "GuardianSet").withArgs(ethers.ZeroAddress);
      expect(await registry.guardian()).to.equal(ethers.ZeroAddress);
    });

    it("setOpenRegistration: only admin, emits", async function () {
      const { registry, admin, stranger } = await loadFixture(deployCore);
      await expect(registry.connect(stranger).setOpenRegistration(true))
        .to.be.revertedWithCustomError(registry, "NotNetworkAdmin");
      await expect(registry.connect(admin).setOpenRegistration(true))
        .to.emit(registry, "OpenRegistrationSet").withArgs(true);
      expect(await registry.openRegistration()).to.equal(true);
    });

    it("registerFactType: only admin, register and unregister, rejects zero", async function () {
      const { registry, admin, stranger } = await loadFixture(deployCore);
      await expect(registry.connect(stranger).registerFactType(FACT_BOL, true))
        .to.be.revertedWithCustomError(registry, "NotNetworkAdmin");
      await expect(registry.connect(admin).registerFactType(ZERO32, true))
        .to.be.revertedWithCustomError(registry, "ZeroValue");
      expect(await registry.isFactTypeRegistered(FACT_BOL)).to.equal(false);
      await expect(registry.connect(admin).registerFactType(FACT_BOL, true))
        .to.emit(registry, "FactTypeRegistered").withArgs(FACT_BOL, true);
      expect(await registry.isFactTypeRegistered(FACT_BOL)).to.equal(true);
      await expect(registry.connect(admin).registerFactType(FACT_BOL, false))
        .to.emit(registry, "FactTypeRegistered").withArgs(FACT_BOL, false);
      expect(await registry.isFactTypeRegistered(FACT_BOL)).to.equal(false);
    });

    it("setApplicationActive: only admin, unknown app reverts, toggles", async function () {
      const { registry, admin, ownerA } = await loadFixture(deployWithApps);
      await expect(registry.connect(ownerA).setApplicationActive(APP_A, false))
        .to.be.revertedWithCustomError(registry, "NotNetworkAdmin");
      await expect(registry.connect(admin).setApplicationActive(UNKNOWN_APP, false))
        .to.be.revertedWithCustomError(registry, "ApplicationNotFound");
      await expect(registry.connect(admin).setApplicationActive(APP_A, false))
        .to.emit(registry, "ApplicationStatusChanged").withArgs(APP_A, false);
      expect(await registry.isApplicationActive(APP_A)).to.equal(false);
      expect(await registry.isApplicationActive(APP_B)).to.equal(true);
      await registry.connect(admin).setApplicationActive(APP_A, true);
      expect(await registry.isApplicationActive(APP_A)).to.equal(true);
    });

    it("setNetworkSuspended: only admin, affects the key in every application", async function () {
      const { registry, admin, ownerA, ownerB, inspector } = await loadFixture(deployWithApps);
      await registry.connect(ownerB).admitAttestor(APP_B, inspector.address, ORG_1, [ROLE_INSPECTOR]);

      await expect(registry.connect(ownerA).setNetworkSuspended(inspector.address, true, "fraud"))
        .to.be.revertedWithCustomError(registry, "NotNetworkAdmin");
      await expect(registry.connect(admin).setNetworkSuspended(ethers.ZeroAddress, true, "x"))
        .to.be.revertedWithCustomError(registry, "ZeroAddress");

      await expect(registry.connect(admin).setNetworkSuspended(inspector.address, true, "fraud"))
        .to.emit(registry, "AttestorNetworkSuspended").withArgs(inspector.address, true, "fraud");

      for (const app of [APP_A, APP_B]) {
        expect(await registry.isAttestorActive(app, inspector.address)).to.equal(false);
        const info = await registry.getAttestor(app, inspector.address);
        expect(info.networkSuspended).to.equal(true);
        expect(info.status).to.equal(AttestorStatus.ACTIVE); // application status is untouched
      }

      await expect(registry.connect(admin).setNetworkSuspended(inspector.address, false, "cleared"))
        .to.emit(registry, "AttestorNetworkSuspended").withArgs(inspector.address, false, "cleared");
      expect(await registry.isAttestorActive(APP_A, inspector.address)).to.equal(true);
      expect(await registry.isAttestorActive(APP_B, inspector.address)).to.equal(true);
    });

    it("an application owner cannot lift a network suspension", async function () {
      const { registry, admin, ownerA, inspector } = await loadFixture(deployWithApps);
      await registry.connect(admin).setNetworkSuspended(inspector.address, true, "fraud");
      // ACTIVE on a key that is ACTIVE in the application is a no-op: the network flag stays.
      await registry.connect(ownerA).setAttestorStatus(APP_A, inspector.address, AttestorStatus.ACTIVE, "try");
      expect(await registry.isAttestorActive(APP_A, inspector.address)).to.equal(false);
      await expect(registry.connect(ownerA).setNetworkSuspended(inspector.address, false, "try"))
        .to.be.revertedWithCustomError(registry, "NotNetworkAdmin");
    });
  });

  describe("registerApplication", function () {
    it("closed registration: only the network admin", async function () {
      const { registry, admin, stranger, ownerA } = await loadFixture(deployCore);
      await expect(registry.connect(stranger).registerApplication(APP_A, stranger.address, "A"))
        .to.be.revertedWithCustomError(registry, "NotAuthorizedToRegister");
      await expect(registry.connect(admin).registerApplication(APP_A, ownerA.address, "Application A"))
        .to.emit(registry, "ApplicationRegistered").withArgs(APP_A, ownerA.address, "Application A");
      expect(await registry.applicationOwner(APP_A)).to.equal(ownerA.address);
      expect(await registry.isApplicationActive(APP_A)).to.equal(true);
    });

    it("open registration: anyone; closing it again restores the restriction", async function () {
      const { registry, admin, stranger } = await loadFixture(deployCore);
      await registry.connect(admin).setOpenRegistration(true);
      await registry.connect(stranger).registerApplication(APP_A, stranger.address, "A");
      expect(await registry.applicationOwner(APP_A)).to.equal(stranger.address);

      await registry.connect(admin).setOpenRegistration(false);
      await expect(registry.connect(stranger).registerApplication(APP_B, stranger.address, "B"))
        .to.be.revertedWithCustomError(registry, "NotAuthorizedToRegister");
      // the application registered while open stays
      expect(await registry.applicationOwner(APP_A)).to.equal(stranger.address);
    });

    it("rejects zero appId, zero owner and a used appId", async function () {
      const { registry, admin, ownerA, ownerB } = await loadFixture(deployCore);
      await expect(registry.connect(admin).registerApplication(ZERO32, ownerA.address, "A"))
        .to.be.revertedWithCustomError(registry, "ZeroValue");
      await expect(registry.connect(admin).registerApplication(APP_A, ethers.ZeroAddress, "A"))
        .to.be.revertedWithCustomError(registry, "ZeroAddress");
      await registry.connect(admin).registerApplication(APP_A, ownerA.address, "A");
      await expect(registry.connect(admin).registerApplication(APP_A, ownerB.address, "A again"))
        .to.be.revertedWithCustomError(registry, "ApplicationExists");
      expect(await registry.applicationOwner(APP_A)).to.equal(ownerA.address);
    });

    it("an unknown application has no owner and is not active", async function () {
      const { registry } = await loadFixture(deployCore);
      expect(await registry.applicationOwner(UNKNOWN_APP)).to.equal(ethers.ZeroAddress);
      expect(await registry.isApplicationActive(UNKNOWN_APP)).to.equal(false);
    });
  });

  describe("application owner functions: access control", function () {
    // each entry: [name, (registry, signer, appId) => tx promise]
    const calls = [
      ["transferApplication", (r, s, app) => r.connect(s).transferApplication(app, s.address)],
      ["setConsumer", (r, s, app) => r.connect(s).setConsumer(app, s.address, true)],
      ["setSchema", (r, s, app) => r.connect(s).setSchema(app, id("schema.x"), schema())],
      ["deactivateSchema", (r, s, app) => r.connect(s).deactivateSchema(app, SCHEMA_ON_BOARD)],
      ["admitAttestor", (r, s, app) => r.connect(s).admitAttestor(app, s.address, ORG_4, [ROLE_INSPECTOR])],
      ["setAttestorStatus", (r, s, app) => r.connect(s).setAttestorStatus(app, s.address, AttestorStatus.SUSPENDED, "x")],
    ];

    for (const [name, call] of calls) {
      it(`${name}: reverts for a stranger, the network admin and another application's owner`, async function () {
        const { registry, admin, stranger, ownerB } = await loadFixture(deployWithApps);
        for (const signer of [stranger, admin, ownerB]) {
          await expect(call(registry, signer, APP_A)).to.be.revertedWithCustomError(registry, "NotApplicationOwner");
        }
      });

      it(`${name}: reverts for an unknown application`, async function () {
        const { registry, admin, ownerA, stranger } = await loadFixture(deployWithApps);
        for (const signer of [stranger, admin, ownerA]) {
          await expect(call(registry, signer, UNKNOWN_APP)).to.be.revertedWithCustomError(registry, "ApplicationNotFound");
        }
        // the zero appId is unknown too
        await expect(call(registry, stranger, ZERO32)).to.be.revertedWithCustomError(registry, "ApplicationNotFound");
      });
    }
  });

  describe("application lifecycle", function () {
    it("transferApplication only names a pending owner: the current owner keeps control", async function () {
      const { registry, ownerA, stranger } = await loadFixture(deployWithApps);
      expect(await registry.pendingApplicationOwner(APP_A)).to.equal(ethers.ZeroAddress);
      const started = registry.connect(ownerA).transferApplication(APP_A, stranger.address);
      await expect(started)
        .to.emit(registry, "ApplicationTransferStarted").withArgs(APP_A, ownerA.address, stranger.address);
      await expect(started).to.not.emit(registry, "ApplicationOwnerChanged");
      expect(await registry.pendingApplicationOwner(APP_A)).to.equal(stranger.address);
      expect(await registry.applicationOwner(APP_A)).to.equal(ownerA.address);
      // the pending owner has no power yet, the current owner has all of it
      await expect(registry.connect(stranger).setConsumer(APP_A, stranger.address, true))
        .to.be.revertedWithCustomError(registry, "NotApplicationOwner");
      await expect(registry.connect(stranger).transferApplication(APP_A, stranger.address))
        .to.be.revertedWithCustomError(registry, "NotApplicationOwner");
      await registry.connect(ownerA).setConsumer(APP_A, ownerA.address, true);
      // other applications are untouched
      expect(await registry.pendingApplicationOwner(APP_B)).to.equal(ethers.ZeroAddress);
    });

    it("acceptApplication: only the pending owner; it completes the hand-over", async function () {
      const { registry, admin, ownerA, ownerB, stranger } = await loadFixture(deployWithApps);
      // nothing pending: nobody can accept
      for (const who of [stranger, ownerA, admin]) {
        await expect(registry.connect(who).acceptApplication(APP_A))
          .to.be.revertedWithCustomError(registry, "NotPendingApplicationOwner");
      }
      await registry.connect(ownerA).transferApplication(APP_A, stranger.address);
      for (const who of [ownerA, ownerB, admin]) {
        await expect(registry.connect(who).acceptApplication(APP_A))
          .to.be.revertedWithCustomError(registry, "NotPendingApplicationOwner");
      }
      // pending for A gives nothing in B
      await expect(registry.connect(stranger).acceptApplication(APP_B))
        .to.be.revertedWithCustomError(registry, "NotPendingApplicationOwner");
      await expect(registry.connect(stranger).acceptApplication(UNKNOWN_APP))
        .to.be.revertedWithCustomError(registry, "ApplicationNotFound");

      await expect(registry.connect(stranger).acceptApplication(APP_A))
        .to.emit(registry, "ApplicationOwnerChanged").withArgs(APP_A, stranger.address);
      expect(await registry.applicationOwner(APP_A)).to.equal(stranger.address);
      expect(await registry.pendingApplicationOwner(APP_A)).to.equal(ethers.ZeroAddress);

      // the old owner is out, the new one is in
      await expect(registry.connect(ownerA).setConsumer(APP_A, ownerA.address, true))
        .to.be.revertedWithCustomError(registry, "NotApplicationOwner");
      await registry.connect(stranger).setConsumer(APP_A, ownerA.address, true);
      // accepting is not repeatable
      await expect(registry.connect(stranger).acceptApplication(APP_A))
        .to.be.revertedWithCustomError(registry, "NotPendingApplicationOwner");
    });

    it("the owner can name somebody else or cancel (zero) before acceptance", async function () {
      const { registry, ownerA, ownerB, stranger } = await loadFixture(deployWithApps);
      await registry.connect(ownerA).transferApplication(APP_A, stranger.address);
      await registry.connect(ownerA).transferApplication(APP_A, ownerB.address);
      await expect(registry.connect(stranger).acceptApplication(APP_A))
        .to.be.revertedWithCustomError(registry, "NotPendingApplicationOwner");

      await expect(registry.connect(ownerA).transferApplication(APP_A, ethers.ZeroAddress))
        .to.emit(registry, "ApplicationTransferStarted").withArgs(APP_A, ownerA.address, ethers.ZeroAddress);
      expect(await registry.pendingApplicationOwner(APP_A)).to.equal(ethers.ZeroAddress);
      await expect(registry.connect(ownerB).acceptApplication(APP_A))
        .to.be.revertedWithCustomError(registry, "NotPendingApplicationOwner");
      expect(await registry.applicationOwner(APP_A)).to.equal(ownerA.address);
    });

    it("a hand-over to an address that never accepts changes nothing (the reason for two steps)", async function () {
      const { registry, ownerA } = await loadFixture(deployWithApps);
      const dead = "0x000000000000000000000000000000000000dEaD";
      await registry.connect(ownerA).transferApplication(APP_A, dead);
      expect(await registry.applicationOwner(APP_A)).to.equal(ownerA.address);
      await registry.connect(ownerA).setConsumer(APP_A, ownerA.address, true);
      expect(await registry.isConsumer(APP_A, ownerA.address)).to.equal(true);
    });

    it("a pending owner named by a previous owner cannot take the application from the next one", async function () {
      const { registry, ownerA, ownerB, stranger } = await loadFixture(deployWithApps);
      await handOver(registry, ownerA, stranger, APP_A);
      // nothing is left pending after acceptance, whoever was named before
      await expect(registry.connect(ownerA).acceptApplication(APP_A))
        .to.be.revertedWithCustomError(registry, "NotPendingApplicationOwner");
      await expect(registry.connect(ownerA).transferApplication(APP_A, ownerB.address))
        .to.be.revertedWithCustomError(registry, "NotApplicationOwner");
    });

    it("setConsumer allows and disallows, per application", async function () {
      const { registry, ownerA, stranger } = await loadFixture(deployWithApps);
      await expect(registry.connect(ownerA).setConsumer(APP_A, ethers.ZeroAddress, true))
        .to.be.revertedWithCustomError(registry, "ZeroAddress");
      await expect(registry.connect(ownerA).setConsumer(APP_A, stranger.address, true))
        .to.emit(registry, "ConsumerSet").withArgs(APP_A, stranger.address, true);
      expect(await registry.isConsumer(APP_A, stranger.address)).to.equal(true);
      expect(await registry.isConsumer(APP_B, stranger.address)).to.equal(false);
      await expect(registry.connect(ownerA).setConsumer(APP_A, stranger.address, false))
        .to.emit(registry, "ConsumerSet").withArgs(APP_A, stranger.address, false);
      expect(await registry.isConsumer(APP_A, stranger.address)).to.equal(false);
    });
  });

  describe("setSchema", function () {
    const S = id("schema.new");

    it("stores every field and emits SchemaSet", async function () {
      const { registry, ownerA } = await loadFixture(deployWithApps);
      const input = schema({ requiredRoles: [ROLE_CARRIER, ROLE_CUSTOMS, ROLE_INSPECTOR], minAttestations: 4, maxAgeSeconds: 7200 });
      await expect(registry.connect(ownerA).setSchema(APP_A, S, input))
        .to.emit(registry, "SchemaSet").withArgs(APP_A, S, FACT_LOCAL, PURPOSE_ON_BOARD, false);
      const s = await registry.getSchema(APP_A, S);
      expect([...s.requiredRoles]).to.deep.equal([ROLE_CARRIER, ROLE_CUSTOMS, ROLE_INSPECTOR]);
      expect(s.minAttestations).to.equal(4);
      expect(s.maxAgeSeconds).to.equal(7200);
      expect(s.factType).to.equal(FACT_LOCAL);
      expect(s.purpose).to.equal(PURPOSE_ON_BOARD);
      expect(s.globalFact).to.equal(false);
      expect(s.active).to.equal(true);
    });

    it("stores the schema active even when passed active = false", async function () {
      const { registry, ownerA } = await loadFixture(deployWithApps);
      await registry.connect(ownerA).setSchema(APP_A, S, schema({ active: false }));
      expect((await registry.getSchema(APP_A, S)).active).to.equal(true);
    });

    it("is scoped to the application", async function () {
      const { registry, ownerA } = await loadFixture(deployWithApps);
      await registry.connect(ownerA).setSchema(APP_A, S, schema());
      const other = await registry.getSchema(APP_B, S);
      expect(other.requiredRoles.length).to.equal(0);
      expect(other.active).to.equal(false);
    });

    it("a schema cannot be replaced: a second setSchema with the same id reverts SchemaExists and the stored schema is unchanged", async function () {
      const { registry, ownerA } = await loadFixture(deployWithApps);
      const first = schema({ requiredRoles: [ROLE_CARRIER, ROLE_CUSTOMS, ROLE_INSPECTOR], minAttestations: 3, maxAgeSeconds: 7200 });
      await registry.connect(ownerA).setSchema(APP_A, S, first);
      const before = await registry.getSchema(APP_A, S);

      // Attestors sign the schema id, not its content: weakening the content under the same id
      // (here: one role instead of three) must be impossible.
      const tx = registry.connect(ownerA).setSchema(APP_A, S, schema({ requiredRoles: [ROLE_CUSTOMS], minAttestations: 1, maxAgeSeconds: 60 }));
      await expect(tx).to.be.revertedWithCustomError(registry, "SchemaExists");

      const s = await registry.getSchema(APP_A, S);
      expect(s).to.deep.equal(before);
      expect([...s.requiredRoles]).to.deep.equal([ROLE_CARRIER, ROLE_CUSTOMS, ROLE_INSPECTOR]);
      expect(s.minAttestations).to.equal(3);
      expect(s.maxAgeSeconds).to.equal(7200);
      expect(s.factType).to.equal(FACT_LOCAL);
      expect(s.purpose).to.equal(PURPOSE_ON_BOARD);
      expect(s.globalFact).to.equal(false);
      expect(s.active).to.equal(true);
    });

    describe("SchemaExists: every kind of second setSchema", function () {
      // each entry: [name, the content of the second call]
      const seconds = [
        ["identical content", schema()],
        ["a longer role list", schema({ requiredRoles: [ROLE_INSPECTOR, ROLE_CARRIER, ROLE_CUSTOMS], minAttestations: 3 })],
        ["a shorter role list", schema({ requiredRoles: [ROLE_CUSTOMS], minAttestations: 1 })],
        ["a different minAttestations", schema({ minAttestations: 5 })],
        ["a different maxAgeSeconds", schema({ maxAgeSeconds: 60 })],
        ["a different fact type", schema({ factType: id("OTHER_LOCAL_FACT") })],
        ["a different purpose", schema({ purpose: id("OTHER_PURPOSE") })],
        ["local → global on an allowed fact type", schema({ factType: FACT_BOL, globalFact: true })],
        // content that would fail validation on its own: the id check comes first
        ["no required roles", schema({ requiredRoles: [] })],
        ["duplicate roles", schema({ requiredRoles: [ROLE_INSPECTOR, ROLE_INSPECTOR] })],
        ["maxAgeSeconds too low", schema({ maxAgeSeconds: 1 })],
        ["a zero fact type", schema({ factType: ZERO32 })],
        ["a zero purpose", schema({ purpose: ZERO32 })],
        ["a global schema on an unregistered fact type", schema({ factType: id("UNREGISTERED_FACT"), globalFact: true })],
      ];

      for (const [name, second] of seconds) {
        it(`${name} → SchemaExists, nothing stored, no event`, async function () {
          const { registry, ownerA } = await loadFixture(deployWithApps);
          // SCHEMA_ON_BOARD was created by the fixture with schema()
          const before = await registry.getSchema(APP_A, SCHEMA_ON_BOARD);
          await expect(registry.connect(ownerA).setSchema(APP_A, SCHEMA_ON_BOARD, second))
            .to.be.revertedWithCustomError(registry, "SchemaExists");
          expect(await registry.getSchema(APP_A, SCHEMA_ON_BOARD)).to.deep.equal(before);
          expect((await registry.getSchema(APP_A, SCHEMA_ON_BOARD)).maxAgeSeconds).to.equal(MAX_AGE);
        });
      }

      it("a global schema cannot be turned local (or otherwise changed) either", async function () {
        const { registry, ownerA } = await loadFixture(deployWithApps);
        const before = await registry.getSchema(APP_A, SCHEMA_GLOBAL);
        expect(before.globalFact).to.equal(true);
        for (const second of [schema({ factType: FACT_BOL, globalFact: false }), schema({ factType: FACT_BOL, globalFact: true }), schema()]) {
          await expect(registry.connect(ownerA).setSchema(APP_A, SCHEMA_GLOBAL, second))
            .to.be.revertedWithCustomError(registry, "SchemaExists");
        }
        expect(await registry.getSchema(APP_A, SCHEMA_GLOBAL)).to.deep.equal(before);
      });

      it("after deactivation: identical or different content → SchemaExists, the schema stays inactive", async function () {
        const { registry, ownerA } = await loadFixture(deployWithApps);
        await registry.connect(ownerA).deactivateSchema(APP_A, SCHEMA_ON_BOARD);
        const before = await registry.getSchema(APP_A, SCHEMA_ON_BOARD);
        expect(before.active).to.equal(false);
        for (const second of [schema(), schema({ requiredRoles: [ROLE_CUSTOMS], minAttestations: 1 }), schema({ active: true })]) {
          await expect(registry.connect(ownerA).setSchema(APP_A, SCHEMA_ON_BOARD, second))
            .to.be.revertedWithCustomError(registry, "SchemaExists");
        }
        expect(await registry.getSchema(APP_A, SCHEMA_ON_BOARD)).to.deep.equal(before);
      });

      it("after the application changed owner the new owner cannot replace it either", async function () {
        const { registry, ownerA, stranger } = await loadFixture(deployWithApps);
        await handOver(registry, ownerA, stranger, APP_A);
        await expect(registry.connect(stranger).setSchema(APP_A, SCHEMA_ON_BOARD, schema({ maxAgeSeconds: 60 })))
          .to.be.revertedWithCustomError(registry, "SchemaExists");
        expect((await registry.getSchema(APP_A, SCHEMA_ON_BOARD)).maxAgeSeconds).to.equal(MAX_AGE);
      });

      it("immutability is per application: the same id is still free in an application that has not used it", async function () {
        const { registry, ownerA, ownerB } = await loadFixture(deployWithApps);
        // SCHEMA_CUSTOMS exists in A only
        await expect(registry.connect(ownerA).setSchema(APP_A, SCHEMA_CUSTOMS, schema()))
          .to.be.revertedWithCustomError(registry, "SchemaExists");
        await expect(registry.connect(ownerB).setSchema(APP_B, SCHEMA_CUSTOMS, schema({ maxAgeSeconds: 120 })))
          .to.emit(registry, "SchemaSet");
        expect((await registry.getSchema(APP_B, SCHEMA_CUSTOMS)).maxAgeSeconds).to.equal(120);
        // ...and A's schema of that id is untouched by B's
        expect((await registry.getSchema(APP_A, SCHEMA_CUSTOMS)).maxAgeSeconds).to.equal(MAX_AGE);
      });
    });

    it("rejects a zero schemaId", async function () {
      const { registry, ownerA } = await loadFixture(deployWithApps);
      await expect(registry.connect(ownerA).setSchema(APP_A, ZERO32, schema()))
        .to.be.revertedWithCustomError(registry, "ZeroValue");
    });

    it("rejects no required roles", async function () {
      const { registry, ownerA } = await loadFixture(deployWithApps);
      await expect(registry.connect(ownerA).setSchema(APP_A, S, schema({ requiredRoles: [] })))
        .to.be.revertedWithCustomError(registry, "SchemaNoRequiredRoles");
    });

    it("rejects duplicate required roles (adjacent or not)", async function () {
      const { registry, ownerA } = await loadFixture(deployWithApps);
      await expect(registry.connect(ownerA).setSchema(APP_A, S, schema({ requiredRoles: [ROLE_INSPECTOR, ROLE_INSPECTOR] })))
        .to.be.revertedWithCustomError(registry, "SchemaDuplicateRole");
      await expect(registry.connect(ownerA).setSchema(APP_A, S, schema({ requiredRoles: [ROLE_INSPECTOR, ROLE_CARRIER, ROLE_INSPECTOR], minAttestations: 3 })))
        .to.be.revertedWithCustomError(registry, "SchemaDuplicateRole");
    });

    it("rejects minAttestations below the number of required roles; accepts equal", async function () {
      const { registry, ownerA } = await loadFixture(deployWithApps);
      await expect(registry.connect(ownerA).setSchema(APP_A, S, schema({ minAttestations: 1 })))
        .to.be.revertedWithCustomError(registry, "SchemaMinAttestationsTooLow");
      await expect(registry.connect(ownerA).setSchema(APP_A, S, schema({ minAttestations: 0 })))
        .to.be.revertedWithCustomError(registry, "SchemaMinAttestationsTooLow");
      await registry.connect(ownerA).setSchema(APP_A, S, schema({ minAttestations: 2 }));
    });

    it("rejects maxAgeSeconds below 60; accepts 60", async function () {
      const { registry, ownerA } = await loadFixture(deployWithApps);
      await expect(registry.connect(ownerA).setSchema(APP_A, S, schema({ maxAgeSeconds: 59 })))
        .to.be.revertedWithCustomError(registry, "SchemaMaxAgeTooLow");
      await expect(registry.connect(ownerA).setSchema(APP_A, S, schema({ maxAgeSeconds: 0 })))
        .to.be.revertedWithCustomError(registry, "SchemaMaxAgeTooLow");
      await registry.connect(ownerA).setSchema(APP_A, S, schema({ maxAgeSeconds: 60 }));
    });

    it("rejects a zero factType", async function () {
      const { registry, ownerA } = await loadFixture(deployWithApps);
      await expect(registry.connect(ownerA).setSchema(APP_A, S, schema({ factType: ZERO32 })))
        .to.be.revertedWithCustomError(registry, "SchemaZeroFactType");
    });

    it("rejects a zero purpose", async function () {
      const { registry, ownerA } = await loadFixture(deployWithApps);
      await expect(registry.connect(ownerA).setSchema(APP_A, S, schema({ purpose: ZERO32 })))
        .to.be.revertedWithCustomError(registry, "SchemaZeroPurpose");
    });

    it("rejects a global schema whose fact type is not registered, then one whose application is not allowed; accepts once both hold", async function () {
      const { registry, admin, ownerA } = await loadFixture(deployWithApps);
      const unregistered = id("UNREGISTERED_FACT");
      const S_LOCAL = id("schema.new.local");
      await expect(registry.connect(ownerA).setSchema(APP_A, S, schema({ factType: unregistered, globalFact: true })))
        .to.be.revertedWithCustomError(registry, "SchemaFactTypeNotRegistered");
      // a local schema may use any fact type (under its own id: a schema id is used once)
      await registry.connect(ownerA).setSchema(APP_A, S_LOCAL, schema({ factType: unregistered, globalFact: false }));
      expect((await registry.getSchema(APP_A, S_LOCAL)).globalFact).to.equal(false);

      // registered, but the application is not on the fact type's allow-list
      await registry.connect(admin).registerFactType(unregistered, true);
      await expect(registry.connect(ownerA).setSchema(APP_A, S, schema({ factType: unregistered, globalFact: true })))
        .to.be.revertedWithCustomError(registry, "SchemaFactTypeNotAllowed");
      // the rejected attempts stored nothing and did not use up the id
      expect((await registry.getSchema(APP_A, S)).requiredRoles.length).to.equal(0);

      await registry.connect(admin).setFactTypeApplication(unregistered, APP_A, true);
      // allowed, but the network has not registered this purpose for the fact type
      await expect(registry.connect(ownerA).setSchema(APP_A, S, schema({ factType: unregistered, globalFact: true })))
        .to.be.revertedWithCustomError(registry, "SchemaPurposeNotRegistered");
      expect((await registry.getSchema(APP_A, S)).requiredRoles.length).to.equal(0);

      await registry.connect(admin).registerFactPurpose(unregistered, PURPOSE_ON_BOARD);
      await expect(registry.connect(ownerA).setSchema(APP_A, S, schema({ factType: unregistered, globalFact: true })))
        .to.emit(registry, "SchemaSet").withArgs(APP_A, S, unregistered, PURPOSE_ON_BOARD, true);
      expect((await registry.getSchema(APP_A, S)).globalFact).to.equal(true);
      // the local schema created earlier did not become global
      expect((await registry.getSchema(APP_A, S_LOCAL)).globalFact).to.equal(false);
    });

    it("a rejected setSchema on an existing id leaves the stored schema untouched (SchemaExists comes before validation)", async function () {
      const { registry, ownerA } = await loadFixture(deployWithApps);
      const before = await registry.getSchema(APP_A, SCHEMA_ON_BOARD);
      await expect(registry.connect(ownerA).setSchema(APP_A, SCHEMA_ON_BOARD, schema({ maxAgeSeconds: 1 })))
        .to.be.revertedWithCustomError(registry, "SchemaExists");
      expect(await registry.getSchema(APP_A, SCHEMA_ON_BOARD)).to.deep.equal(before);
      expect((await registry.getSchema(APP_A, SCHEMA_ON_BOARD)).maxAgeSeconds).to.equal(MAX_AGE);
    });

    it("a setSchema rejected by validation stores nothing and does not use up the id", async function () {
      const { registry, ownerA } = await loadFixture(deployWithApps);
      const invalid = [
        [schema({ requiredRoles: [] }), "SchemaNoRequiredRoles"],
        [schema({ requiredRoles: [ROLE_INSPECTOR, ROLE_INSPECTOR] }), "SchemaDuplicateRole"],
        [schema({ minAttestations: 1 }), "SchemaMinAttestationsTooLow"],
        [schema({ maxAgeSeconds: 1 }), "SchemaMaxAgeTooLow"],
        [schema({ factType: ZERO32 }), "SchemaZeroFactType"],
        [schema({ purpose: ZERO32 }), "SchemaZeroPurpose"],
        [schema({ factType: id("UNREGISTERED_FACT"), globalFact: true }), "SchemaFactTypeNotRegistered"],
      ];
      for (const [input, error] of invalid) {
        await expect(registry.connect(ownerA).setSchema(APP_A, S, input)).to.be.revertedWithCustomError(registry, error);
        const s = await registry.getSchema(APP_A, S);
        expect(s.requiredRoles.length, error).to.equal(0);
        expect(s.active, error).to.equal(false);
      }
      // the id is still free for a valid schema
      await expect(registry.connect(ownerA).setSchema(APP_A, S, schema()))
        .to.emit(registry, "SchemaSet").withArgs(APP_A, S, FACT_LOCAL, PURPOSE_ON_BOARD, false);
    });
  });

  describe("setFactTypeApplication (per-fact-type application allow-list)", function () {
    const S = id("schema.new.global");
    const FACT_X = id("FACT_X");
    const globalBol = (overrides = {}) => schema({ factType: FACT_BOL, globalFact: true, ...overrides });

    it("only the network admin: a stranger and the application's own owner are rejected", async function () {
      const { registry, stranger, ownerA, ownerB } = await loadFixture(deployWithApps);
      for (const signer of [stranger, ownerA, ownerB]) {
        for (const allowed of [true, false]) {
          await expect(registry.connect(signer).setFactTypeApplication(FACT_BOL, APP_A, allowed))
            .to.be.revertedWithCustomError(registry, "NotNetworkAdmin");
        }
      }
      // nothing changed
      expect(await registry.isFactTypeAllowed(FACT_BOL, APP_A)).to.equal(true);
    });

    it("the access check comes first: a non-admin gets NotNetworkAdmin even for an unknown fact type or application", async function () {
      const { registry, stranger } = await loadFixture(deployWithApps);
      await expect(registry.connect(stranger).setFactTypeApplication(FACT_X, APP_A, true))
        .to.be.revertedWithCustomError(registry, "NotNetworkAdmin");
      await expect(registry.connect(stranger).setFactTypeApplication(FACT_BOL, UNKNOWN_APP, true))
        .to.be.revertedWithCustomError(registry, "NotNetworkAdmin");
    });

    it("allowing on a fact type that is not registered (never, zero, or unregistered again) reverts FactTypeNotRegistered; disallowing does not", async function () {
      const { registry, admin } = await loadFixture(deployWithApps);
      for (const ft of [FACT_X, ZERO32]) {
        await expect(registry.connect(admin).setFactTypeApplication(ft, APP_A, true))
          .to.be.revertedWithCustomError(registry, "FactTypeNotRegistered").withArgs(ft);
        await expect(registry.connect(admin).setFactTypeApplication(ft, APP_A, false))
          .to.emit(registry, "FactTypeApplicationSet").withArgs(ft, APP_A, false);
      }
      expect(await registry.isFactTypeAllowed(FACT_X, APP_A)).to.equal(false);

      await registry.connect(admin).registerFactType(FACT_BOL, false);
      await expect(registry.connect(admin).setFactTypeApplication(FACT_BOL, APP_A, true))
        .to.be.revertedWithCustomError(registry, "FactTypeNotRegistered").withArgs(FACT_BOL);
    });

    it("an allowance withdrawn while the fact type is unregistered stays withdrawn when it is registered again; one not withdrawn comes back", async function () {
      const { registry, admin } = await loadFixture(deployWithApps);
      expect(await registry.isFactTypeAllowed(FACT_BOL, APP_A)).to.equal(true);
      expect(await registry.isFactTypeAllowed(FACT_BOL, APP_B)).to.equal(true);
      await registry.connect(admin).registerFactType(FACT_BOL, false);
      await registry.connect(admin).setFactTypeApplication(FACT_BOL, APP_A, false); // withdrawn while unregistered
      await registry.connect(admin).registerFactType(FACT_BOL, true);
      expect(await registry.isFactTypeAllowed(FACT_BOL, APP_A)).to.equal(false);
      // documented (IPoVRegistry.registerFactType, D-31): what was not withdrawn returns
      expect(await registry.isFactTypeAllowed(FACT_BOL, APP_B)).to.equal(true);
    });

    it("reverts ApplicationNotFound for an application that does not exist", async function () {
      const { registry, admin } = await loadFixture(deployWithApps);
      for (const app of [UNKNOWN_APP, ZERO32]) {
        for (const allowed of [true, false]) {
          await expect(registry.connect(admin).setFactTypeApplication(FACT_BOL, app, allowed))
            .to.be.revertedWithCustomError(registry, "ApplicationNotFound");
        }
        expect(await registry.isFactTypeAllowed(FACT_BOL, app)).to.equal(false);
      }
    });

    it("an application cannot be allowed before it is registered (no pre-seeding of the list)", async function () {
      const { registry, admin, ownerA } = await loadFixture(deployCore);
      await registry.connect(admin).registerFactType(FACT_BOL, true);
      await expect(registry.connect(admin).setFactTypeApplication(FACT_BOL, APP_A, true))
        .to.be.revertedWithCustomError(registry, "ApplicationNotFound");
      await registry.connect(admin).registerApplication(APP_A, ownerA.address, "A");
      // registering the application does not put it on any allow-list
      expect(await registry.isFactTypeAllowed(FACT_BOL, APP_A)).to.equal(false);
      await expect(registry.connect(ownerA).setSchema(APP_A, S, globalBol()))
        .to.be.revertedWithCustomError(registry, "SchemaFactTypeNotAllowed");
    });

    it("allows and disallows, emits FactTypeApplicationSet, and isFactTypeAllowed follows", async function () {
      const { registry, admin, ownerA } = await loadFixture(deployCore);
      await registry.connect(admin).registerFactType(FACT_BOL, true);
      await registry.connect(admin).registerApplication(APP_A, ownerA.address, "A");
      expect(await registry.isFactTypeAllowed(FACT_BOL, APP_A)).to.equal(false);

      await expect(registry.connect(admin).setFactTypeApplication(FACT_BOL, APP_A, true))
        .to.emit(registry, "FactTypeApplicationSet").withArgs(FACT_BOL, APP_A, true);
      expect(await registry.isFactTypeAllowed(FACT_BOL, APP_A)).to.equal(true);

      // setting the same value again is accepted and emits again
      await expect(registry.connect(admin).setFactTypeApplication(FACT_BOL, APP_A, true))
        .to.emit(registry, "FactTypeApplicationSet").withArgs(FACT_BOL, APP_A, true);
      expect(await registry.isFactTypeAllowed(FACT_BOL, APP_A)).to.equal(true);

      await expect(registry.connect(admin).setFactTypeApplication(FACT_BOL, APP_A, false))
        .to.emit(registry, "FactTypeApplicationSet").withArgs(FACT_BOL, APP_A, false);
      expect(await registry.isFactTypeAllowed(FACT_BOL, APP_A)).to.equal(false);
    });

    it("the allowance is per (fact type, application): neither another application nor another fact type gains anything", async function () {
      const { registry, admin, ownerA, ownerB } = await loadFixture(deployCore);
      await registry.connect(admin).registerFactType(FACT_BOL, true);
      await registry.connect(admin).registerFactType(FACT_X, true);
      await registry.connect(admin).registerApplication(APP_A, ownerA.address, "A");
      await registry.connect(admin).registerApplication(APP_B, ownerB.address, "B");
      await registry.connect(admin).setFactTypeApplication(FACT_BOL, APP_A, true);
      await registry.connect(admin).registerFactPurpose(FACT_BOL, PURPOSE_ON_BOARD);
      await registry.connect(admin).registerFactPurpose(FACT_X, PURPOSE_ON_BOARD);

      expect(await registry.isFactTypeAllowed(FACT_BOL, APP_A)).to.equal(true);
      expect(await registry.isFactTypeAllowed(FACT_BOL, APP_B)).to.equal(false);
      expect(await registry.isFactTypeAllowed(FACT_X, APP_A)).to.equal(false);
      expect(await registry.isFactTypeAllowed(FACT_X, APP_B)).to.equal(false);

      // B cannot make a global schema on A's fact type; A cannot on the other fact type
      await expect(registry.connect(ownerB).setSchema(APP_B, S, globalBol()))
        .to.be.revertedWithCustomError(registry, "SchemaFactTypeNotAllowed");
      await expect(registry.connect(ownerA).setSchema(APP_A, S, globalBol({ factType: FACT_X })))
        .to.be.revertedWithCustomError(registry, "SchemaFactTypeNotAllowed");
      expect((await registry.getSchema(APP_B, S)).requiredRoles.length).to.equal(0);
      // A can on its own
      await expect(registry.connect(ownerA).setSchema(APP_A, S, globalBol()))
        .to.emit(registry, "SchemaSet").withArgs(APP_A, S, FACT_BOL, PURPOSE_ON_BOARD, true);
      // local schemas need no allowance
      await registry.connect(ownerB).setSchema(APP_B, S, schema({ factType: FACT_BOL, globalFact: false }));
      expect((await registry.getSchema(APP_B, S)).globalFact).to.equal(false);
    });

    it("the allowance belongs to the application, not its owner: it survives a transfer of the application", async function () {
      const { registry, ownerA, stranger } = await loadFixture(deployWithApps);
      await handOver(registry, ownerA, stranger, APP_A);
      expect(await registry.isFactTypeAllowed(FACT_BOL, APP_A)).to.equal(true);
      await registry.connect(stranger).setSchema(APP_A, S, globalBol());
    });

    it("disallowing later prevents NEW global schemas; existing ones stay stored but the gate refuses their claims", async function () {
      const { registry, admin, ownerA, ownerB } = await loadFixture(deployWithApps);
      const existing = await registry.getSchema(APP_A, SCHEMA_GLOBAL);
      await registry.connect(admin).setFactTypeApplication(FACT_BOL, APP_A, false);
      expect(await registry.isFactTypeAllowed(FACT_BOL, APP_A)).to.equal(false);

      await expect(registry.connect(ownerA).setSchema(APP_A, S, globalBol()))
        .to.be.revertedWithCustomError(registry, "SchemaFactTypeNotAllowed");
      expect((await registry.getSchema(APP_A, S)).requiredRoles.length).to.equal(0);

      // The registry does not rewrite a schema that already exists: it stays stored, active and
      // global. What changes is what the gate is told about it: `claimContext` reports the fact
      // type as not allowed, and the gate fails every claim under the schema with
      // E_FACT_TYPE_NOT_ALLOWED until the allowance is restored (see PoVGate.test.js, "one claim").
      const after = await registry.getSchema(APP_A, SCHEMA_GLOBAL);
      expect(after).to.deep.equal(existing);
      expect(after.active).to.equal(true);
      expect(after.globalFact).to.equal(true);
      const consumerA = (await ethers.getSigners())[3];
      expect(await registry.isConsumer(APP_A, consumerA.address)).to.equal(true);
      const ctx = await registry.claimContext(APP_A, SCHEMA_GLOBAL, consumerA.address);
      expect(ctx.consumerOk).to.equal(true);
      expect(ctx.factTypeOk).to.equal(false);
      expect(ctx.schema).to.deep.equal(existing);
      // a local schema of the same application is not concerned by the allow-list
      expect((await registry.claimContext(APP_A, SCHEMA_ON_BOARD, consumerA.address)).factTypeOk).to.equal(true);

      // the other application is unaffected and can still create global schemas
      expect(await registry.isFactTypeAllowed(FACT_BOL, APP_B)).to.equal(true);
      await registry.connect(ownerB).setSchema(APP_B, S, globalBol());

      // allowing again restores the ability, for new schemas and for the existing one
      await registry.connect(admin).setFactTypeApplication(FACT_BOL, APP_A, true);
      await registry.connect(ownerA).setSchema(APP_A, S, globalBol());
      expect((await registry.claimContext(APP_A, SCHEMA_GLOBAL, consumerA.address)).factTypeOk).to.equal(true);
    });

    it("unregistering the fact type makes isFactTypeAllowed false and blocks new global schemas", async function () {
      const { registry, admin, ownerA } = await loadFixture(deployWithApps);
      expect(await registry.isFactTypeAllowed(FACT_BOL, APP_A)).to.equal(true);
      const existing = await registry.getSchema(APP_A, SCHEMA_GLOBAL);

      await registry.connect(admin).registerFactType(FACT_BOL, false);
      expect(await registry.isFactTypeAllowed(FACT_BOL, APP_A)).to.equal(false);
      expect(await registry.isFactTypeAllowed(FACT_BOL, APP_B)).to.equal(false);
      await expect(registry.connect(ownerA).setSchema(APP_A, S, globalBol()))
        .to.be.revertedWithCustomError(registry, "SchemaFactTypeNotRegistered");
      // Existing global schemas stay stored as they were, but they are reported to the gate as
      // not allowed, for every application, while the fact type is unregistered.
      expect(await registry.getSchema(APP_A, SCHEMA_GLOBAL)).to.deep.equal(existing);
      const [, , , consumerA, consumerB] = await ethers.getSigners();
      expect((await registry.claimContext(APP_A, SCHEMA_GLOBAL, consumerA.address)).factTypeOk).to.equal(false);
      expect((await registry.claimContext(APP_B, SCHEMA_GLOBAL, consumerB.address)).factTypeOk).to.equal(false);
      expect((await registry.claimContext(APP_A, SCHEMA_ON_BOARD, consumerA.address)).factTypeOk).to.equal(true);

      // CURRENT BEHAVIOUR: the per-application flags are kept in storage while the fact type is
      // unregistered (and cannot be edited then), so registering it again restores the old list.
      await registry.connect(admin).registerFactType(FACT_BOL, true);
      expect(await registry.isFactTypeAllowed(FACT_BOL, APP_A)).to.equal(true);
      expect(await registry.isFactTypeAllowed(FACT_BOL, APP_B)).to.equal(true);
      await registry.connect(ownerA).setSchema(APP_A, S, globalBol());
      expect((await registry.claimContext(APP_A, SCHEMA_GLOBAL, consumerA.address)).factTypeOk).to.equal(true);
      expect((await registry.claimContext(APP_B, SCHEMA_GLOBAL, consumerB.address)).factTypeOk).to.equal(true);
    });

    it("isFactTypeAllowed is false for unknown fact types and unknown applications", async function () {
      const { registry } = await loadFixture(deployWithApps);
      expect(await registry.isFactTypeAllowed(FACT_X, APP_A)).to.equal(false);
      expect(await registry.isFactTypeAllowed(FACT_LOCAL, APP_A)).to.equal(false);
      expect(await registry.isFactTypeAllowed(FACT_BOL, UNKNOWN_APP)).to.equal(false);
      expect(await registry.isFactTypeAllowed(ZERO32, ZERO32)).to.equal(false);
    });
  });

  describe("deactivateSchema", function () {
    it("deactivates and emits; deactivation is final (setSchema neither reactivates nor replaces)", async function () {
      const { registry, ownerA } = await loadFixture(deployWithApps);
      await expect(registry.connect(ownerA).deactivateSchema(APP_A, SCHEMA_ON_BOARD))
        .to.emit(registry, "SchemaDeactivated").withArgs(APP_A, SCHEMA_ON_BOARD);
      const s = await registry.getSchema(APP_A, SCHEMA_ON_BOARD);
      expect(s.active).to.equal(false);
      expect(s.requiredRoles.length).to.equal(2); // content kept
      // the same schema id in another application is unaffected
      expect((await registry.getSchema(APP_B, SCHEMA_ON_BOARD)).active).to.equal(true);

      await expect(registry.connect(ownerA).deactivateSchema(APP_A, SCHEMA_ON_BOARD))
        .to.be.revertedWithCustomError(registry, "SchemaNotActive");

      // no way back: the id is taken for good, with the same or with new content
      await expect(registry.connect(ownerA).setSchema(APP_A, SCHEMA_ON_BOARD, schema()))
        .to.be.revertedWithCustomError(registry, "SchemaExists");
      await expect(registry.connect(ownerA).setSchema(APP_A, SCHEMA_ON_BOARD, schema({ maxAgeSeconds: 60 })))
        .to.be.revertedWithCustomError(registry, "SchemaExists");
      const after = await registry.getSchema(APP_A, SCHEMA_ON_BOARD);
      expect(after).to.deep.equal(s);
      expect(after.active).to.equal(false);

      // the way forward is a new schema id
      const next = id("schema.on_board.v2");
      await expect(registry.connect(ownerA).setSchema(APP_A, next, schema()))
        .to.emit(registry, "SchemaSet").withArgs(APP_A, next, FACT_LOCAL, PURPOSE_ON_BOARD, false);
      expect((await registry.getSchema(APP_A, next)).active).to.equal(true);
      expect((await registry.getSchema(APP_A, SCHEMA_ON_BOARD)).active).to.equal(false);
    });

    it("the network admin cannot reactivate or replace a schema either", async function () {
      const { registry, admin, ownerA } = await loadFixture(deployWithApps);
      await registry.connect(ownerA).deactivateSchema(APP_A, SCHEMA_ON_BOARD);
      await expect(registry.connect(admin).setSchema(APP_A, SCHEMA_ON_BOARD, schema()))
        .to.be.revertedWithCustomError(registry, "NotApplicationOwner");
      expect((await registry.getSchema(APP_A, SCHEMA_ON_BOARD)).active).to.equal(false);
    });

    it("reverts for an unknown schema", async function () {
      const { registry, ownerA } = await loadFixture(deployWithApps);
      await expect(registry.connect(ownerA).deactivateSchema(APP_A, id("schema.nope")))
        .to.be.revertedWithCustomError(registry, "SchemaNotFound");
    });
  });

  describe("attestors", function () {
    it("admitAttestor stores organisation, status, time and roles, and emits", async function () {
      const { registry, ownerA, outsider } = await loadFixture(deployWithApps);
      const tx = registry.connect(ownerA).admitAttestor(APP_A, outsider.address, ORG_4, [ROLE_INSPECTOR, ROLE_CUSTOMS]);
      await expect(tx).to.emit(registry, "AttestorAdmitted")
        .withArgs(APP_A, outsider.address, ORG_4, [ROLE_INSPECTOR, ROLE_CUSTOMS]);
      const info = await registry.getAttestor(APP_A, outsider.address);
      expect(info.orgId).to.equal(ORG_4);
      expect(info.status).to.equal(AttestorStatus.ACTIVE);
      expect(info.networkSuspended).to.equal(false);
      expect(info.admittedAt).to.equal(await time.latest());
      expect(info.passCount).to.equal(0);
      expect(info.failCount).to.equal(0);
      expect(info.reversalCount).to.equal(0);
      expect(await registry.hasRole(APP_A, outsider.address, ROLE_INSPECTOR)).to.equal(true);
      expect(await registry.hasRole(APP_A, outsider.address, ROLE_CUSTOMS)).to.equal(true);
      expect(await registry.hasRole(APP_A, outsider.address, ROLE_CARRIER)).to.equal(false);
      expect(await registry.isAttestorActive(APP_A, outsider.address)).to.equal(true);
    });

    it("rejects zero key, zero orgId, no roles, a zero role, and re-admission", async function () {
      const { registry, ownerA, outsider, inspector } = await loadFixture(deployWithApps);
      await expect(registry.connect(ownerA).admitAttestor(APP_A, ethers.ZeroAddress, ORG_4, [ROLE_INSPECTOR]))
        .to.be.revertedWithCustomError(registry, "ZeroAddress");
      await expect(registry.connect(ownerA).admitAttestor(APP_A, outsider.address, ZERO32, [ROLE_INSPECTOR]))
        .to.be.revertedWithCustomError(registry, "ZeroValue");
      await expect(registry.connect(ownerA).admitAttestor(APP_A, outsider.address, ORG_4, []))
        .to.be.revertedWithCustomError(registry, "AttestorNoRoles");
      await expect(registry.connect(ownerA).admitAttestor(APP_A, outsider.address, ORG_4, [ROLE_INSPECTOR, ZERO32]))
        .to.be.revertedWithCustomError(registry, "ZeroValue");
      await expect(registry.connect(ownerA).admitAttestor(APP_A, inspector.address, ORG_4, [ROLE_CARRIER]))
        .to.be.revertedWithCustomError(registry, "AttestorAlreadyAdmitted");
      // nothing changed for the already admitted key
      expect((await registry.getAttestor(APP_A, inspector.address)).orgId).to.equal(ORG_1);
      expect(await registry.hasRole(APP_A, inspector.address, ROLE_CARRIER)).to.equal(false);
    });

    it("scoping: an attestor of application A has nothing in application B", async function () {
      const { registry, inspector, both } = await loadFixture(deployWithApps);
      for (const a of [inspector, both]) {
        expect(await registry.hasRole(APP_A, a.address, ROLE_INSPECTOR)).to.equal(true);
        expect(await registry.hasRole(APP_B, a.address, ROLE_INSPECTOR)).to.equal(false);
        expect(await registry.hasRole(APP_B, a.address, ROLE_CARRIER)).to.equal(false);
        expect(await registry.isAttestorActive(APP_B, a.address)).to.equal(false);
        const info = await registry.getAttestor(APP_B, a.address);
        expect(info.status).to.equal(AttestorStatus.NONE);
        expect(info.orgId).to.equal(ZERO32);
        expect(info.admittedAt).to.equal(0);
      }
    });

    it("scoping: the same key can be admitted separately in two applications with different roles and status", async function () {
      const { registry, ownerA, ownerB, inspector } = await loadFixture(deployWithApps);
      await registry.connect(ownerB).admitAttestor(APP_B, inspector.address, ORG_2, [ROLE_CARRIER]);
      expect(await registry.hasRole(APP_A, inspector.address, ROLE_CARRIER)).to.equal(false);
      expect(await registry.hasRole(APP_B, inspector.address, ROLE_INSPECTOR)).to.equal(false);
      expect((await registry.getAttestor(APP_A, inspector.address)).orgId).to.equal(ORG_1);
      expect((await registry.getAttestor(APP_B, inspector.address)).orgId).to.equal(ORG_2);

      await registry.connect(ownerA).setAttestorStatus(APP_A, inspector.address, AttestorStatus.REVOKED, "out");
      expect(await registry.isAttestorActive(APP_A, inspector.address)).to.equal(false);
      expect(await registry.isAttestorActive(APP_B, inspector.address)).to.equal(true);
    });

    it("status transitions are one-way: suspend, then revoke; a SUSPENDED key cannot be reinstated (ReinstatementNotAllowed), REVOKED is final", async function () {
      const { registry, ownerA, stranger, inspector, outsider } = await loadFixture(deployWithApps);
      const set = (status, reason) => registry.connect(ownerA).setAttestorStatus(APP_A, inspector.address, status, reason);

      await expect(set(AttestorStatus.SUSPENDED, "review"))
        .to.emit(registry, "AttestorStatusChanged").withArgs(APP_A, inspector.address, AttestorStatus.SUSPENDED, "review");
      expect((await registry.getAttestor(APP_A, inspector.address)).status).to.equal(AttestorStatus.SUSPENDED);
      expect(await registry.isAttestorActive(APP_A, inspector.address)).to.equal(false);

      // No way back to ACTIVE for this key, whoever asks and however often …
      await expect(set(AttestorStatus.ACTIVE, "cleared")).to.be.revertedWithCustomError(registry, "ReinstatementNotAllowed");
      await expect(registry.connect(stranger).setAttestorStatus(APP_A, inspector.address, AttestorStatus.ACTIVE, "x"))
        .to.be.revertedWithCustomError(registry, "NotApplicationOwner");
      expect(await registry.isAttestorActive(APP_A, inspector.address)).to.equal(false);
      // … and it cannot be admitted afresh either: the organisation returns with a NEW key.
      await expect(registry.connect(ownerA).admitAttestor(APP_A, inspector.address, ORG_1, [ROLE_INSPECTOR]))
        .to.be.revertedWithCustomError(registry, "AttestorAlreadyAdmitted");
      await registry.connect(ownerA).admitAttestor(APP_A, outsider.address, ORG_1, [ROLE_INSPECTOR]);
      expect(await registry.isAttestorActive(APP_A, outsider.address)).to.equal(true);
      // Repeating the current status is allowed and changes nothing.
      await expect(set(AttestorStatus.SUSPENDED, "again"))
        .to.emit(registry, "AttestorStatusChanged").withArgs(APP_A, inspector.address, AttestorStatus.SUSPENDED, "again");
      await expect(registry.connect(ownerA).setAttestorStatus(APP_A, outsider.address, AttestorStatus.ACTIVE, "still"))
        .to.emit(registry, "AttestorStatusChanged").withArgs(APP_A, outsider.address, AttestorStatus.ACTIVE, "still");

      await expect(set(AttestorStatus.REVOKED, "fraud"))
        .to.emit(registry, "AttestorStatusChanged").withArgs(APP_A, inspector.address, AttestorStatus.REVOKED, "fraud");
      expect((await registry.getAttestor(APP_A, inspector.address)).status).to.equal(AttestorStatus.REVOKED);
      expect(await registry.isAttestorActive(APP_A, inspector.address)).to.equal(false);

      for (const s of [AttestorStatus.ACTIVE, AttestorStatus.SUSPENDED, AttestorStatus.REVOKED]) {
        await expect(set(s, "undo")).to.be.revertedWithCustomError(registry, "AttestorIsRevoked");
      }
      // and a revoked key cannot be admitted again
      await expect(registry.connect(ownerA).admitAttestor(APP_A, inspector.address, ORG_1, [ROLE_INSPECTOR]))
        .to.be.revertedWithCustomError(registry, "AttestorAlreadyAdmitted");
    });

    it("ACTIVE can be revoked directly", async function () {
      const { registry, ownerA, carrier } = await loadFixture(deployWithApps);
      await registry.connect(ownerA).setAttestorStatus(APP_A, carrier.address, AttestorStatus.REVOKED, "x");
      expect((await registry.getAttestor(APP_A, carrier.address)).status).to.equal(AttestorStatus.REVOKED);
    });

    it("NONE is not a valid target; unknown attestor reverts", async function () {
      const { registry, ownerA, inspector, outsider } = await loadFixture(deployWithApps);
      await expect(registry.connect(ownerA).setAttestorStatus(APP_A, inspector.address, AttestorStatus.NONE, "x"))
        .to.be.revertedWithCustomError(registry, "InvalidAttestorStatus");
      await expect(registry.connect(ownerA).setAttestorStatus(APP_A, outsider.address, AttestorStatus.SUSPENDED, "x"))
        .to.be.revertedWithCustomError(registry, "AttestorNotFound");
      // an out-of-range enum value is rejected by the ABI decoder
      await expect(registry.connect(ownerA).setAttestorStatus(APP_A, inspector.address, 4, "x")).to.be.reverted;
    });

    it("an application owner cannot change an attestor's status in another application", async function () {
      const { registry, ownerA, bInspector } = await loadFixture(deployWithApps);
      await expect(registry.connect(ownerA).setAttestorStatus(APP_B, bInspector.address, AttestorStatus.REVOKED, "x"))
        .to.be.revertedWithCustomError(registry, "NotApplicationOwner");
      // and in its own application that key is unknown
      await expect(registry.connect(ownerA).setAttestorStatus(APP_A, bInspector.address, AttestorStatus.REVOKED, "x"))
        .to.be.revertedWithCustomError(registry, "AttestorNotFound");
    });
  });

  describe("figures written by the gate", function () {
    // a registry whose gate's address is impersonated, so the gate-only functions can be called directly
    async function eoaGate() {
      const [admin, ownerA, , stranger, attestor, other] = await ethers.getSigners();
      const registry = await (await ethers.getContractFactory("PoVRegistry")).deploy(admin.address);
      await registry.connect(admin).registerApplication(APP_A, ownerA.address, "A");
      await registry.connect(admin).registerApplication(APP_B, ownerA.address, "B");
      await registry.connect(ownerA).admitAttestor(APP_A, attestor.address, ORG_1, [ROLE_INSPECTOR]);
      await registry.connect(ownerA).admitAttestor(APP_B, attestor.address, ORG_1, [ROLE_INSPECTOR]);
      // setGate requires a gate that names this registry: deploy a real one and act from its address.
      const ledger = await (await ethers.getContractFactory("OneClaimLedger")).deploy();
      const gate = await (await ethers.getContractFactory("PoVGate")).deploy(await registry.getAddress(), await ledger.getAddress());
      const gateAddr = await gate.getAddress();
      await registry.connect(admin).setGate(gateAddr);
      await impersonateAccount(gateAddr);
      await setBalance(gateAddr, ethers.parseEther("10"));
      const gateEoa = await ethers.getSigner(gateAddr);
      return { registry, admin, ownerA, gateEoa, stranger, attestor, other };
    }

    it("recordPasses: only the gate; counts one pass for each attestor, or reverts as a whole", async function () {
      const { registry, admin, ownerA, gateEoa, stranger, attestor, other } = await loadFixture(eoaGate);
      for (const s of [admin, ownerA, stranger, attestor]) {
        await expect(registry.connect(s).recordPasses(APP_A, [attestor.address]))
          .to.be.revertedWithCustomError(registry, "NotGate");
      }
      await registry.connect(ownerA).admitAttestor(APP_A, other.address, ORG_2, [ROLE_CARRIER]);
      await registry.connect(gateEoa).recordPasses(APP_A, [attestor.address, other.address]);
      await registry.connect(gateEoa).recordPasses(APP_A, [other.address]);
      await registry.connect(gateEoa).recordPasses(APP_A, []);
      expect((await registry.getAttestor(APP_A, attestor.address)).passCount).to.equal(1n);
      expect((await registry.getAttestor(APP_A, other.address)).passCount).to.equal(2n);
      // per application
      expect((await registry.getAttestor(APP_B, attestor.address)).passCount).to.equal(0n);
      // one key that is not admitted in the application reverts the whole batch
      await expect(registry.connect(gateEoa).recordPasses(APP_A, [attestor.address, stranger.address]))
        .to.be.revertedWithCustomError(registry, "AttestorNotFound");
      expect((await registry.getAttestor(APP_A, attestor.address)).passCount).to.equal(1n);
      // the single-attestor recordPass no longer exists (decision D-31)
      expect(registry.interface.getFunction("recordPass")).to.equal(null);
    });

    // recordPasses takes a list; the others one key.
    const arg = (fn, a) => (fn === "recordPasses" ? [a] : a);
    for (const fn of ["recordPasses", "recordFail", "recordReversal"]) {
      it(`${fn}: only the gate`, async function () {
        const { registry, admin, ownerA, stranger, attestor } = await loadFixture(eoaGate);
        for (const s of [admin, ownerA, stranger, attestor]) {
          await expect(registry.connect(s)[fn](APP_A, arg(fn, attestor.address)))
            .to.be.revertedWithCustomError(registry, "NotGate");
        }
      });

      it(`${fn}: reverts for a key not admitted in the application`, async function () {
        const { registry, gateEoa, other } = await loadFixture(eoaGate);
        await expect(registry.connect(gateEoa)[fn](APP_A, arg(fn, other.address)))
          .to.be.revertedWithCustomError(registry, "AttestorNotFound");
      });
    }

    it("before a gate is set nobody can write figures", async function () {
      const [admin, ownerA, attestor] = await ethers.getSigners();
      const registry = await (await ethers.getContractFactory("PoVRegistry")).deploy(admin.address);
      await registry.connect(admin).registerApplication(APP_A, ownerA.address, "A");
      await registry.connect(ownerA).admitAttestor(APP_A, attestor.address, ORG_1, [ROLE_INSPECTOR]);
      await expect(registry.connect(admin).recordPasses(APP_A, [attestor.address]))
        .to.be.revertedWithCustomError(registry, "NotGate");
    });

    it("counters are kept per (application, attestor)", async function () {
      const { registry, gateEoa, attestor } = await loadFixture(eoaGate);
      await registry.connect(gateEoa).recordPasses(APP_A, [attestor.address]);
      await registry.connect(gateEoa).recordPasses(APP_A, [attestor.address]);
      await registry.connect(gateEoa).recordFail(APP_A, attestor.address);
      await registry.connect(gateEoa).recordReversal(APP_B, attestor.address);

      const a = await registry.getAttestor(APP_A, attestor.address);
      expect([a.passCount, a.failCount, a.reversalCount]).to.deep.equal([2n, 1n, 0n]);
      const b = await registry.getAttestor(APP_B, attestor.address);
      expect([b.passCount, b.failCount, b.reversalCount]).to.deep.equal([0n, 0n, 1n]);
    });

    it("figures can still be written for a suspended or revoked attestor", async function () {
      const { registry, ownerA, gateEoa, attestor } = await loadFixture(eoaGate);
      await registry.connect(ownerA).setAttestorStatus(APP_A, attestor.address, AttestorStatus.REVOKED, "x");
      await registry.connect(gateEoa).recordFail(APP_A, attestor.address);
      await registry.connect(gateEoa).recordReversal(APP_A, attestor.address);
      const a = await registry.getAttestor(APP_A, attestor.address);
      expect([a.failCount, a.reversalCount]).to.deep.equal([1n, 1n]);
    });
  });

  describe("views made for the gate", function () {
    it("claimContext agrees with isConsumer, isApplicationActive, getSchema and isFactTypeAllowed", async function () {
      const { registry, admin, ownerA, consumer, consumerB, stranger } = await loadFixture(deployWithApps);
      const check = async (appId, schemaId, who) => {
        const ctx = await registry.claimContext(appId, schemaId, who.address);
        const consumerOk = (await registry.isConsumer(appId, who.address)) && (await registry.isApplicationActive(appId));
        expect(ctx.consumerOk, "consumerOk").to.equal(consumerOk);
        const sch = await registry.getSchema(appId, schemaId);
        if (!consumerOk) {
          // nothing else is disclosed to a caller that would be turned away anyway
          expect(ctx.factTypeOk).to.equal(false);
          expect(ctx.schema.requiredRoles.length).to.equal(0);
          expect(ctx.schema.active).to.equal(false);
          return ctx;
        }
        expect(ctx.schema).to.deep.equal(sch);
        const allowed = await registry.isFactTypeAllowed(sch.factType, appId);
        expect(ctx.factTypeOk, "factTypeOk").to.equal(!sch.globalFact || allowed);
        return ctx;
      };

      for (const who of [consumer, consumerB, stranger, ownerA]) {
        for (const app of [APP_A, APP_B, UNKNOWN_APP]) {
          for (const sch of [SCHEMA_ON_BOARD, SCHEMA_GLOBAL, SCHEMA_CUSTOMS, id("schema.unknown")]) {
            await check(app, sch, who);
          }
        }
      }
      // spot checks of the values themselves
      let ctx = await check(APP_A, SCHEMA_GLOBAL, consumer);
      expect([ctx.consumerOk, ctx.factTypeOk, ctx.schema.globalFact, ctx.schema.active]).to.deep.equal([true, true, true, true]);
      ctx = await check(APP_A, id("schema.unknown"), consumer);
      expect([ctx.consumerOk, ctx.factTypeOk, ctx.schema.requiredRoles.length]).to.deep.equal([true, true, 0]);
      ctx = await check(APP_B, SCHEMA_GLOBAL, consumer); // A's consumer is nobody in B
      expect(ctx.consumerOk).to.equal(false);

      // every switch that matters, flipped one at a time
      await registry.connect(ownerA).deactivateSchema(APP_A, SCHEMA_ON_BOARD);
      ctx = await check(APP_A, SCHEMA_ON_BOARD, consumer);
      expect(ctx.schema.active).to.equal(false);
      await registry.connect(admin).setFactTypeApplication(FACT_BOL, APP_A, false);
      expect((await check(APP_A, SCHEMA_GLOBAL, consumer)).factTypeOk).to.equal(false);
      expect((await check(APP_B, SCHEMA_GLOBAL, consumerB)).factTypeOk).to.equal(true);
      await registry.connect(admin).registerFactType(FACT_BOL, false);
      expect((await check(APP_B, SCHEMA_GLOBAL, consumerB)).factTypeOk).to.equal(false);
      await registry.connect(admin).setApplicationActive(APP_A, false);
      expect((await check(APP_A, SCHEMA_GLOBAL, consumer)).consumerOk).to.equal(false);
      await registry.connect(admin).setApplicationActive(APP_A, true);
      await registry.connect(ownerA).setConsumer(APP_A, consumer.address, false);
      expect((await check(APP_A, SCHEMA_GLOBAL, consumer)).consumerOk).to.equal(false);
    });

    it("attestorContext agrees with getAttestor and hasRole", async function () {
      const { registry, admin, ownerA, inspector, carrier, both, sameOrg, outsider, bInspector } =
        await loadFixture(deployWithApps);
      const UNREGISTERED = id("UNREGISTERED_FACT");
      const check = async (appId, who, role) => {
        let last;
        // local schema (zero), the shared fact type, and a fact type nobody registered
        for (const factType of [UNREGISTERED, FACT_BOL, ZERO32]) {
          const ctx = await registry.attestorContext(appId, who.address, role, factType);
          const info = await registry.getAttestor(appId, who.address);
          expect(ctx.status).to.equal(info.status);
          expect(ctx.activeSince_).to.equal(await registry.activeSince(appId, who.address));
          if (info.status === BigInt(AttestorStatus.NONE)) {
            expect([ctx.orgId, ctx.networkSuspended, ctx.holdsRole, ctx.networkApproved, ctx.activeSince_])
              .to.deep.equal([ZERO32, false, false, false, 0n]);
          } else {
            expect(ctx.orgId).to.equal(info.orgId);
            expect(ctx.networkSuspended).to.equal(info.networkSuspended);
            expect(ctx.holdsRole).to.equal(await registry.hasRole(appId, who.address, role));
            // a local schema needs no network approval; a shared fact type needs the admin's
            expect(ctx.networkApproved).to.equal(
              factType === ZERO32 ? true : await registry.isFactTypeAttestor(factType, who.address)
            );
            expect(ctx.activeSince_).to.be.greaterThanOrEqual(info.admittedAt);
          }
          last = ctx;
        }
        return last;
      };
      const all = async () => {
        for (const who of [inspector, carrier, both, sameOrg, outsider, bInspector]) {
          for (const app of [APP_A, APP_B, UNKNOWN_APP]) {
            for (const role of [ROLE_INSPECTOR, ROLE_CARRIER, ROLE_CUSTOMS, ZERO32]) await check(app, who, role);
          }
        }
      };
      await all();

      let ctx = await check(APP_A, inspector, ROLE_INSPECTOR);
      expect([ctx.orgId, ctx.status, ctx.networkSuspended, ctx.holdsRole])
        .to.deep.equal([ORG_1, BigInt(AttestorStatus.ACTIVE), false, true]);
      expect((await check(APP_A, inspector, ROLE_CARRIER)).holdsRole).to.equal(false);
      expect((await check(APP_B, inspector, ROLE_INSPECTOR)).status).to.equal(BigInt(AttestorStatus.NONE));

      await registry.connect(ownerA).setAttestorStatus(APP_A, inspector.address, AttestorStatus.SUSPENDED, "x");
      await registry.connect(admin).setNetworkSuspended(carrier.address, true, "x");
      // a key suspended network-wide but not admitted in the application still reads as NONE
      await registry.connect(admin).setNetworkSuspended(outsider.address, true, "x");
      await all();
      expect((await check(APP_A, inspector, ROLE_INSPECTOR)).status).to.equal(BigInt(AttestorStatus.SUSPENDED));
      expect((await check(APP_A, carrier, ROLE_CARRIER)).networkSuspended).to.equal(true);
      expect((await check(APP_A, outsider, ROLE_CARRIER)).status).to.equal(BigInt(AttestorStatus.NONE));
    });
  });

  describe("shared fact types: purposes and attestors (network admin)", function () {
    const FACT_X = id("FACT_X");
    const PURPOSE_X = id("PURPOSE_X");

    it("registerFactPurpose: only the network admin, fact type registered, purpose non-zero; emits; permanent and idempotent", async function () {
      const { registry, admin, ownerA, stranger } = await loadFixture(deployWithApps);
      for (const s of [ownerA, stranger]) {
        await expect(registry.connect(s).registerFactPurpose(FACT_BOL, PURPOSE_X))
          .to.be.revertedWithCustomError(registry, "NotNetworkAdmin").withArgs(s.address);
      }
      await expect(registry.connect(admin).registerFactPurpose(FACT_X, PURPOSE_X))
        .to.be.revertedWithCustomError(registry, "FactTypeNotRegistered").withArgs(FACT_X);
      await expect(registry.connect(admin).registerFactPurpose(FACT_BOL, ZERO32))
        .to.be.revertedWithCustomError(registry, "ZeroValue");
      expect(await registry.isFactPurposeRegistered(FACT_BOL, PURPOSE_X)).to.equal(false);

      await expect(registry.connect(admin).registerFactPurpose(FACT_BOL, PURPOSE_X))
        .to.emit(registry, "FactPurposeRegistered").withArgs(FACT_BOL, PURPOSE_X);
      expect(await registry.isFactPurposeRegistered(FACT_BOL, PURPOSE_X)).to.equal(true);
      // per fact type
      expect(await registry.isFactPurposeRegistered(FACT_LOCAL, PURPOSE_X)).to.equal(false);
      await expect(registry.connect(admin).registerFactPurpose(FACT_BOL, PURPOSE_X))
        .to.emit(registry, "FactPurposeRegistered").withArgs(FACT_BOL, PURPOSE_X);
      expect(await registry.isFactPurposeRegistered(FACT_BOL, PURPOSE_X)).to.equal(true);
    });

    it("setSchema with globalFact needs the (factType, purpose) pair; a purpose registered for one fact type does not serve another; local schemas need nothing", async function () {
      const { registry, admin, ownerA } = await loadFixture(deployWithApps);
      const S1 = id("schema.purpose.1");
      await registry.connect(admin).registerFactType(FACT_X, true);
      await registry.connect(admin).setFactTypeApplication(FACT_X, APP_A, true);
      await registry.connect(admin).registerFactPurpose(FACT_X, PURPOSE_X);
      // PURPOSE_X exists for FACT_X, not for BILL_OF_LADING; ON_BOARD the other way round
      await expect(registry.connect(ownerA).setSchema(APP_A, S1, schema({ factType: FACT_BOL, globalFact: true, purpose: PURPOSE_X })))
        .to.be.revertedWithCustomError(registry, "SchemaPurposeNotRegistered");
      await expect(registry.connect(ownerA).setSchema(APP_A, S1, schema({ factType: FACT_X, globalFact: true })))
        .to.be.revertedWithCustomError(registry, "SchemaPurposeNotRegistered");
      await registry.connect(ownerA).setSchema(APP_A, id("schema.purpose.local"), schema({ factType: FACT_X, purpose: id("anything") }));
      await expect(registry.connect(ownerA).setSchema(APP_A, S1, schema({ factType: FACT_X, globalFact: true, purpose: PURPOSE_X })))
        .to.emit(registry, "SchemaSet").withArgs(APP_A, S1, FACT_X, PURPOSE_X, true);
    });

    it("setFactTypeAttestor: only the network admin, fact type registered, attestor non-zero; emits; can be withdrawn; follows the fact type's registration", async function () {
      const { registry, admin, ownerA, stranger, outsider, inspector } = await loadFixture(deployWithApps);
      for (const s of [ownerA, stranger]) {
        await expect(registry.connect(s).setFactTypeAttestor(FACT_BOL, outsider.address, true))
          .to.be.revertedWithCustomError(registry, "NotNetworkAdmin").withArgs(s.address);
      }
      await expect(registry.connect(admin).setFactTypeAttestor(FACT_X, outsider.address, true))
        .to.be.revertedWithCustomError(registry, "FactTypeNotRegistered").withArgs(FACT_X);
      await expect(registry.connect(admin).setFactTypeAttestor(FACT_BOL, ethers.ZeroAddress, true))
        .to.be.revertedWithCustomError(registry, "ZeroAddress");

      expect(await registry.isFactTypeAttestor(FACT_BOL, outsider.address)).to.equal(false);
      await expect(registry.connect(admin).setFactTypeAttestor(FACT_BOL, outsider.address, true))
        .to.emit(registry, "FactTypeAttestorSet").withArgs(FACT_BOL, outsider.address, true);
      expect(await registry.isFactTypeAttestor(FACT_BOL, outsider.address)).to.equal(true);
      // approval is not admission: the key is still nobody's attestor
      expect((await registry.getAttestor(APP_A, outsider.address)).status).to.equal(AttestorStatus.NONE);
      await expect(registry.connect(admin).setFactTypeAttestor(FACT_BOL, outsider.address, false))
        .to.emit(registry, "FactTypeAttestorSet").withArgs(FACT_BOL, outsider.address, false);
      expect(await registry.isFactTypeAttestor(FACT_BOL, outsider.address)).to.equal(false);

      // unregistering the fact type: the view says no; registering it again restores the approvals
      expect(await registry.isFactTypeAttestor(FACT_BOL, inspector.address)).to.equal(true);
      await registry.connect(admin).registerFactType(FACT_BOL, false);
      expect(await registry.isFactTypeAttestor(FACT_BOL, inspector.address)).to.equal(false);
      await registry.connect(admin).registerFactType(FACT_BOL, true);
      expect(await registry.isFactTypeAttestor(FACT_BOL, inspector.address)).to.equal(true);
    });

    it("setFactTypeAttestor: withdrawing is accepted while the fact type is unregistered (approving is not), and the withdrawal survives re-registration; a kept approval returns with its old approvedSince", async function () {
      const { registry, admin, inspector, carrier, outsider } = await loadFixture(deployWithApps);
      const sinceInspector = await registry.approvedSince(FACT_BOL, inspector.address);
      const sinceCarrier = await registry.approvedSince(FACT_BOL, carrier.address);
      expect(sinceInspector).to.be.greaterThan(0n);
      expect(await registry.isFactTypeAttestor(FACT_BOL, carrier.address)).to.equal(true);

      await registry.connect(admin).registerFactType(FACT_BOL, false);
      await expect(registry.connect(admin).setFactTypeAttestor(FACT_BOL, outsider.address, true))
        .to.be.revertedWithCustomError(registry, "FactTypeNotRegistered").withArgs(FACT_BOL);
      await expect(registry.connect(admin).setFactTypeAttestor(FACT_BOL, inspector.address, false))
        .to.emit(registry, "FactTypeAttestorSet").withArgs(FACT_BOL, inspector.address, false);
      // zero address still refused when withdrawing
      await expect(registry.connect(admin).setFactTypeAttestor(FACT_BOL, ethers.ZeroAddress, false))
        .to.be.revertedWithCustomError(registry, "ZeroAddress");
      // a fact type never registered: withdrawing is accepted too (no-op that emits)
      await expect(registry.connect(admin).setFactTypeAttestor(id("FACT_NEVER"), outsider.address, false))
        .to.emit(registry, "FactTypeAttestorSet");

      await ethers.provider.send("evm_increaseTime", [100]);
      await registry.connect(admin).registerFactType(FACT_BOL, true);
      expect(await registry.isFactTypeAttestor(FACT_BOL, inspector.address)).to.equal(false);
      // the kept approval is back, with the approvedSince of before (documented, D-31)
      expect(await registry.isFactTypeAttestor(FACT_BOL, carrier.address)).to.equal(true);
      expect(await registry.approvedSince(FACT_BOL, carrier.address)).to.equal(sinceCarrier);
      // re-approving the withdrawn key starts a new period
      await registry.connect(admin).setFactTypeAttestor(FACT_BOL, inspector.address, true);
      expect(await registry.approvedSince(FACT_BOL, inspector.address)).to.be.greaterThan(sinceInspector);
    });
  });

  describe("interface completeness (IPoVRegistry, IPoVGate, IOneClaimLedger)", function () {
    // What the implementations inherit from OpenZeppelin and the interfaces do not repeat.
    const INHERITED = new Set([
      "event Paused(address)", "event Unpaused(address)", "error EnforcedPause()", "error ExpectedPause()",
      "function eip712Domain()", "event EIP712DomainChanged()", "error InvalidShortString()", "error StringTooLong(string)",
    ]);
    const signatures = (artifact) =>
      new Set(
        artifact.abi
          .filter((x) => x.type !== "constructor")
          .map((x) => `${x.type} ${x.name}(${x.inputs.map((i) => i.type).join(",")})`)
      );

    for (const [impl, iface] of [["PoVRegistry", "IPoVRegistry"], ["PoVGate", "IPoVGate"], ["OneClaimLedger", "IOneClaimLedger"]]) {
      it(`${iface} declares every external function, event and custom error of ${impl}`, async function () {
        const { artifacts } = require("hardhat");
        const declared = signatures(await artifacts.readArtifact(iface));
        const exposed = signatures(await artifacts.readArtifact(impl));
        const missing = [...exposed].filter((x) => !declared.has(x) && !INHERITED.has(x));
        expect(missing, `missing from ${iface}`).to.deep.equal([]);
        // and nothing is declared that the implementation does not have
        expect([...declared].filter((x) => !exposed.has(x)), `declared but absent in ${impl}`).to.deep.equal([]);
      });
    }

    it("an error name means one signature across the registry and the gate", async function () {
      const { artifacts } = require("hardhat");
      const errors = async (name) =>
        new Map((await artifacts.readArtifact(name)).abi.filter((x) => x.type === "error").map((x) => [x.name, x.inputs.map((i) => i.type).join(",")]));
      const [reg, gate] = [await errors("IPoVRegistry"), await errors("IPoVGate")];
      const shared = [...reg.keys()].filter((n) => gate.has(n));
      expect(shared).to.include.members(["SchemaNotFound", "NotNetworkAdmin", "ZeroAddress"]);
      for (const n of shared) expect(gate.get(n), n).to.equal(reg.get(n));
      expect(reg.get("SchemaNotFound")).to.equal("bytes32,bytes32");
      expect(reg.get("NotNetworkAdmin")).to.equal("address");
    });

    it("the registry's errors carry their arguments", async function () {
      const { registry, ownerA, stranger } = await loadFixture(deployWithApps);
      await expect(registry.connect(stranger).setGuardian(stranger.address))
        .to.be.revertedWithCustomError(registry, "NotNetworkAdmin").withArgs(stranger.address);
      const missing = id("schema.missing");
      await expect(registry.connect(ownerA).deactivateSchema(APP_A, missing))
        .to.be.revertedWithCustomError(registry, "SchemaNotFound").withArgs(APP_A, missing);
    });
  });
});
