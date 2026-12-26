// Parity between the off-chain formulas of @edma/sdk and the contracts: every hash, digest and
// key the SDK computes is compared with the contract's own on-chain computation.
// The SDK under test is the built package (see _sdk.js), not a copy of its formulas.
// Self-contained on purpose: it deploys what it needs and uses no shared fixture.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const sdk = require("./_sdk");

const coder = ethers.AbiCoder.defaultAbiCoder();
const id = (s) => ethers.id(s);

const {
  ATTESTATION_TYPES, ATTESTATION_TYPE, ATTESTATION_TYPEHASH, POV_DOMAIN_NAME, POV_DOMAIN_VERSION,
  povDomain, domainSeparator, attestationDigest, recoverAttestor, AttestorSigner,
  canonicalJson, sortedSet, povHashOf, billOfLadingFactHash, normalizeBillOfLading, subjectOf, uniquenessKeyOf, idOf,
  RECORD_TYPE, RECORD_TYPEHASH, RECORD_VERSION, attestorsHashOf, recordHashOf, recordIdOf, receiptIdOf,
  serialHashOf, serialKeyOf, meterSubjectOf, meterFactOf, bindSubjectOf, bindFactOf, carbonSubjectOf, carbonFactOf,
  maxKWhOf, impliedPrice, minEdmFor, roleId, DEFAULT_ADMIN_ROLE, CONTRACT_ROLES, MAX_SERIAL_LENGTH,
} = sdk;

const APP = id("EDMA_TRADE_SETTLEMENT");
const FACT_BOL = id("BILL_OF_LADING");
const FACT_LOCAL = id("WAREHOUSE_RECEIPT");
const SCHEMA_GLOBAL = id("TRADE_ON_BOARD_V1");
const SCHEMA_LOCAL = id("TRADE_WAREHOUSE_V1");
const ROLE_TITLE = id("TITLE");
const ROLE_QA = id("QA_LAB");

describe("SDK parity with the contracts", function () {
  let admin, attestor, attestor2, treasury, burnReserve, supplier, consumer;
  let registry, gate, settlement, edsd, feeRouter, chainId, gateAddr, settlementAddr;

  before(async function () {
    [admin, attestor, attestor2, treasury, burnReserve, supplier, consumer] = await ethers.getSigners();
    chainId = (await ethers.provider.getNetwork()).chainId;

    registry = await (await ethers.getContractFactory("PoVRegistry")).deploy(admin.address);
    const ledger = await (await ethers.getContractFactory("OneClaimLedger")).deploy();
    gate = await (await ethers.getContractFactory("PoVGate")).deploy(await registry.getAddress(), await ledger.getAddress());
    gateAddr = await gate.getAddress();
    await ledger.setGate(gateAddr);
    await registry.setGate(gateAddr);
    edsd = await (await ethers.getContractFactory("EDSD")).deploy(admin.address, 0);
    feeRouter = await (await ethers.getContractFactory("FeeRouter")).deploy(admin.address, 0);

    await registry.registerFactType(FACT_BOL, true);
    await registry.registerApplication(APP, admin.address, "EDMA Trade Settlement");
    await registry.setFactTypeApplication(FACT_BOL, APP, true);
    // Shared fact type: the network registers the purpose and approves the attestor key.
    await registry.registerFactPurpose(FACT_BOL, id("ON_BOARD"));
    await registry.setFactTypeAttestor(FACT_BOL, attestor.address, true);
    const schema = (factType, purpose, globalFact, requiredRoles = [ROLE_TITLE]) => ({
      requiredRoles,
      minAttestations: requiredRoles.length,
      maxAgeSeconds: 3600,
      factType,
      purpose,
      globalFact,
      active: true,
    });
    await registry.setSchema(APP, SCHEMA_GLOBAL, schema(FACT_BOL, id("ON_BOARD"), true));
    await registry.setSchema(APP, SCHEMA_LOCAL, schema(FACT_LOCAL, id("STORAGE"), false, [ROLE_TITLE, ROLE_QA]));
    await registry.admitAttestor(APP, attestor.address, id("org.1"), [ROLE_TITLE]);
    await registry.admitAttestor(APP, attestor2.address, id("org.2"), [ROLE_QA]);

    settlement = await (await ethers.getContractFactory("TradeSettlement")).deploy(
      gateAddr,
      await edsd.getAddress(),
      await feeRouter.getAddress(),
      APP,
      admin.address,
      0,
      treasury.address,
      burnReserve.address
    );
    settlementAddr = await settlement.getAddress();
    await registry.setConsumer(APP, settlementAddr, true);
    await registry.setConsumer(APP, consumer.address, true);
    await edsd.grantRole(await edsd.CONTROLLER_ROLE(), await settlement.getAddress());
    await settlement.grantRole(await settlement.OPERATOR_ROLE(), admin.address);
    // USDvf is deployed closed (D-30): the supplier and the two fee recipients must be participants.
    await edsd.admitParticipants([supplier.address, treasury.address, burnReserve.address]);
  });

  const sampleClaim = (n = 1) => ({
    appId: APP,
    subject: subjectOf(id(`order-${n}`), id("ON_BOARD")),
    schemaId: SCHEMA_GLOBAL,
    povHash: povHashOf({ order: `order-${n}`, milestone: "ON_BOARD" }),
    factHash: billOfLadingFactHash({ blId: `BL-${n}`, containerIds: ["MSKU0000002", "MSKU0000001"], voyageId: "V1" }),
  });

  const now = async () => (await ethers.provider.getBlock("latest")).timestamp;

  describe("attestation digest (signer.ts)", function () {
    it("domain name, version and separator equal the gate's", async function () {
      expect(POV_DOMAIN_NAME).to.equal("EDMA PoV");
      expect(POV_DOMAIN_VERSION).to.equal("1");
      expect(domainSeparator(chainId, gateAddr)).to.equal(await gate.DOMAIN_SEPARATOR());
      expect(ethers.TypedDataEncoder.hashDomain(povDomain(chainId, gateAddr))).to.equal(await gate.DOMAIN_SEPARATOR());
      const d = await gate.eip712Domain();
      expect(d.name).to.equal(POV_DOMAIN_NAME);
      expect(d.version).to.equal(POV_DOMAIN_VERSION);
    });

    it("the type string and type hash equal the gate's ATTESTATION_TYPEHASH", async function () {
      expect(ATTESTATION_TYPE).to.equal(
        "Attestation(bytes32 appId,bytes32 subject,bytes32 schemaId,bytes32 povHash,bytes32 factHash,bytes32 role,address consumer,uint64 issuedAt,uint64 expiresAt)"
      );
      const encoder = ethers.TypedDataEncoder.from(ATTESTATION_TYPES);
      expect(encoder.encodeType("Attestation")).to.equal(ATTESTATION_TYPE);
      expect(ATTESTATION_TYPEHASH).to.equal(await gate.ATTESTATION_TYPEHASH());
    });

    it("attestationDigest equals gate.attestationDigest for several claims, roles, consumers and windows", async function () {
      const cases = [
        [sampleClaim(1), ROLE_TITLE, consumer.address, 1_800_000_000, 1_800_003_600],
        [sampleClaim(2), id("QA_LAB"), settlementAddr, 1, 2],
        [{ ...sampleClaim(3), schemaId: SCHEMA_LOCAL }, id("FORWARDER"), supplier.address, 0, 2 ** 48],
        [sampleClaim(1), ROLE_TITLE, settlementAddr.toLowerCase(), 1_800_000_000, 1_800_003_600], // any letter case
      ];
      for (const [claim, role, who, issuedAt, expiresAt] of cases) {
        const onChain = await gate.attestationDigest(claim, role, who, issuedAt, expiresAt);
        expect(attestationDigest(chainId, gateAddr, claim, role, who, issuedAt, expiresAt)).to.equal(onChain);
        expect(new AttestorSigner(attestor, chainId, gateAddr, who).digest(claim, role, issuedAt, expiresAt)).to.equal(onChain);
      }
      // The consumer is signed content: the same claim for two consumers gives two digests.
      const [claim, role] = cases[0];
      expect(attestationDigest(chainId, gateAddr, claim, role, consumer.address, 1, 2)).to.not.equal(
        attestationDigest(chainId, gateAddr, claim, role, settlementAddr, 1, 2)
      );
    });

    it("every signed field changes the digest", async function () {
      const claim = sampleClaim(1);
      const who = consumer.address;
      const base = attestationDigest(chainId, gateAddr, claim, ROLE_TITLE, who, 100, 200);
      const other = id("other");
      const variants = [
        attestationDigest(chainId, gateAddr, { ...claim, appId: other }, ROLE_TITLE, who, 100, 200),
        attestationDigest(chainId, gateAddr, { ...claim, subject: other }, ROLE_TITLE, who, 100, 200),
        attestationDigest(chainId, gateAddr, { ...claim, schemaId: other }, ROLE_TITLE, who, 100, 200),
        attestationDigest(chainId, gateAddr, { ...claim, povHash: other }, ROLE_TITLE, who, 100, 200),
        attestationDigest(chainId, gateAddr, { ...claim, factHash: other }, ROLE_TITLE, who, 100, 200),
        attestationDigest(chainId, gateAddr, claim, other, who, 100, 200),
        attestationDigest(chainId, gateAddr, claim, ROLE_TITLE, settlementAddr, 100, 200),
        attestationDigest(chainId, gateAddr, claim, ROLE_TITLE, who, 101, 200),
        attestationDigest(chainId, gateAddr, claim, ROLE_TITLE, who, 100, 201),
        attestationDigest(chainId + 1n, gateAddr, claim, ROLE_TITLE, who, 100, 200),
        attestationDigest(chainId, await registry.getAddress(), claim, ROLE_TITLE, who, 100, 200),
      ];
      expect(new Set([base, ...variants]).size).to.equal(variants.length + 1);
    });

    it("AttestorSigner.attest signs exactly the gate's digest; recoverAttestor finds the signer", async function () {
      const claim = sampleClaim(4);
      const signer = new AttestorSigner(attestor, chainId, gateAddr, consumer.address);
      expect(signer.domain()).to.deep.equal(povDomain(chainId, gateAddr));
      const att = await signer.attest(claim, ROLE_TITLE, { issuedAt: 100, expiresAt: 200 });
      expect(att).to.include({
        attestor: attestor.address, role: ROLE_TITLE, issuedAt: 100, expiresAt: 200, consumer: consumer.address,
      });
      const onChainDigest = await gate.attestationDigest(claim, ROLE_TITLE, consumer.address, 100, 200);
      expect(ethers.recoverAddress(onChainDigest, att.signature)).to.equal(attestor.address);
      expect(recoverAttestor(chainId, gateAddr, claim, consumer.address, att)).to.equal(attestor.address);
      // A different claim, or a different consumer, recovers to some other address: the signature does not cover it.
      expect(recoverAttestor(chainId, gateAddr, sampleClaim(5), consumer.address, att)).to.not.equal(attestor.address);
      expect(recoverAttestor(chainId, gateAddr, claim, settlementAddr, att)).to.not.equal(attestor.address);
      const forSettlement = await gate.attestationDigest(claim, ROLE_TITLE, settlementAddr, 100, 200);
      expect(ethers.recoverAddress(forSettlement, att.signature)).to.not.equal(attestor.address);
    });

    it("AttestorSigner.attest: ttlSeconds, the default validity and the argument checks", async function () {
      const signer = new AttestorSigner(attestor, chainId, gateAddr, consumer.address);
      const claim = sampleClaim(6);
      expect((await signer.attest(claim, ROLE_TITLE, { issuedAt: 1000, ttlSeconds: 60 })).expiresAt).to.equal(1060);
      expect((await signer.attest(claim, ROLE_TITLE, { issuedAt: 1000 })).expiresAt).to.equal(4600);
      let threw = 0;
      for (const options of [{ issuedAt: 100, expiresAt: 99 }, { issuedAt: -1 }, { issuedAt: 1.5 }]) {
        await signer.attest(claim, ROLE_TITLE, options).catch(() => threw++);
      }
      expect(threw).to.equal(3);
    });

    it("the gate accepts an attestation made by AttestorSigner (verify → PASS)", async function () {
      const claim = sampleClaim(7);
      const att = await new AttestorSigner(attestor, chainId, gateAddr, consumer.address).attest(claim, ROLE_TITLE, {
        issuedAt: await now(),
      });
      const res = await gate.connect(consumer).verify.staticCall(claim, [att]);
      expect(res.outcome).to.equal(0n);
      expect(res.reason).to.equal("PASS");
      // The same claim signed for another consumer is not accepted from this one.
      const forOther = await new AttestorSigner(attestor, chainId, gateAddr, settlementAddr).attest(claim, ROLE_TITLE, {
        issuedAt: await now(),
      });
      const rejected = await gate.connect(consumer).verify.staticCall(claim, [forOther]);
      expect(rejected.reason).to.equal("E_SIG_INVALID");
    });
  });

  describe("subjectOf and uniqueness key (evidence.ts)", function () {
    it("subjectOf equals TradeSettlement.subjectOf", async function () {
      for (const [o, m] of [["order-1", "ON_BOARD"], ["order-1", "CUSTOMS"], ["order-2", "ON_BOARD"]]) {
        expect(subjectOf(id(o), id(m))).to.equal(await settlement.subjectOf(id(o), id(m)));
      }
      expect(subjectOf(id("a"), id("b"))).to.not.equal(subjectOf(id("b"), id("a")));
    });

    it("idOf is keccak256 of the UTF-8 text (how the contracts derive role and type ids)", async function () {
      expect(idOf("OPERATOR_ROLE")).to.equal(await settlement.OPERATOR_ROLE());
      expect(idOf("PAUSER_ROLE")).to.equal(await edsd.PAUSER_ROLE());
    });

    it("uniquenessKeyOf equals gate.uniquenessKeyFor — global fact: scope 0", async function () {
      const factHash = billOfLadingFactHash({ blId: "BL-9", containerIds: ["C1"], voyageId: "V9" });
      const schema = await registry.getSchema(APP, SCHEMA_GLOBAL);
      expect(schema.globalFact).to.equal(true);
      const local = uniquenessKeyOf(APP, schema, factHash);
      expect(local).to.equal(await gate.uniquenessKeyFor(APP, SCHEMA_GLOBAL, factHash));
      expect(local).to.equal(
        ethers.keccak256(
          coder.encode(["bytes32", "bytes32", "bytes32", "bytes32"], [ethers.ZeroHash, FACT_BOL, id("ON_BOARD"), factHash])
        )
      );
    });

    it("uniquenessKeyOf — application-local fact: scope is the application id", async function () {
      const factHash = id("warehouse-receipt-77");
      const schema = await registry.getSchema(APP, SCHEMA_LOCAL);
      expect(schema.globalFact).to.equal(false);
      const local = uniquenessKeyOf(APP, schema, factHash);
      expect(local).to.equal(await gate.uniquenessKeyFor(APP, SCHEMA_LOCAL, factHash));
      expect(local).to.equal(
        ethers.keccak256(coder.encode(["bytes32", "bytes32", "bytes32", "bytes32"], [APP, FACT_LOCAL, id("STORAGE"), factHash]))
      );
    });
  });

  describe("records: attestorsHash, recordHash, record id, receipt id (evidence.ts)", function () {
    it("RECORD_TYPE, RECORD_TYPEHASH and RECORD_VERSION equal the gate's", async function () {
      expect(RECORD_TYPE).to.equal(
        "PoVRecord(uint8 version,uint256 chainId,address gate,bytes32 recordId,bytes32 appId,bytes32 subject,bytes32 schemaId,bytes32 povHash,bytes32 factHash,bytes32 uniquenessKey,bytes32 attestorsHash,address consumer,uint64 verifiedAt)"
      );
      expect(RECORD_TYPEHASH).to.equal(await gate.RECORD_TYPEHASH());
      expect(BigInt(RECORD_VERSION)).to.equal(await gate.RECORD_VERSION());
    });

    it("attestorsHashOf equals gate.attestorsHashOf, depends on order, and rejects uneven lists", async function () {
      const a = [attestor.address, attestor2.address];
      const r = [ROLE_TITLE, ROLE_QA];
      expect(attestorsHashOf(a, r)).to.equal(await gate.attestorsHashOf(a, r));
      expect(attestorsHashOf([], [])).to.equal(await gate.attestorsHashOf([], []));
      expect(attestorsHashOf([a[1], a[0]], [r[1], r[0]])).to.not.equal(attestorsHashOf(a, r));
      expect(attestorsHashOf(a, [r[1], r[0]])).to.not.equal(attestorsHashOf(a, r));
      expect(() => attestorsHashOf(a, [ROLE_TITLE])).to.throw("2 attestors but 1 roles");
    });

    it("a real record: record id, 11 fields, attestorsHash and recordHash all match the chain", async function () {
      const claim = { ...sampleClaim(20), schemaId: SCHEMA_LOCAL, factHash: id("warehouse-receipt-20") };
      const t = await now();
      const atts = [
        await new AttestorSigner(attestor, chainId, gateAddr, consumer.address).attest(claim, ROLE_TITLE, { issuedAt: t }),
        await new AttestorSigner(attestor2, chainId, gateAddr, consumer.address).attest(claim, ROLE_QA, { issuedAt: t }),
      ];
      const res = await gate.connect(consumer).verify.staticCall(claim, atts);
      await gate.connect(consumer).verify(claim, atts);
      const nonce = await gate.recordCount();
      expect(recordIdOf(chainId, gateAddr, claim.appId, claim.subject, nonce)).to.equal(res.recordId);

      const rec = await gate.getRecord(res.recordId);
      expect(rec.length).to.equal(11); // PoVTypes.Record has eleven fields
      const [attestors, roles] = await gate.getRecordAttestors(res.recordId);
      expect(Array.from(attestors)).to.deep.equal([attestor.address, attestor2.address]);
      expect(attestorsHashOf(Array.from(attestors), Array.from(roles))).to.equal(rec.attestorsHash);
      expect(rec.uniquenessKey).to.equal(uniquenessKeyOf(APP, await registry.getSchema(APP, SCHEMA_LOCAL), claim.factHash));

      const fields = {
        recordId: rec.recordId, appId: rec.appId, subject: rec.subject, schemaId: rec.schemaId, povHash: rec.povHash,
        factHash: rec.factHash, uniquenessKey: rec.uniquenessKey, attestorsHash: rec.attestorsHash,
        consumer: rec.consumer, verifiedAt: Number(rec.verifiedAt),
      };
      const onChain = await gate.recordHash(res.recordId);
      expect(recordHashOf(chainId, gateAddr, fields)).to.equal(onChain);
      expect(recordHashOf(chainId, gateAddr, fields, RECORD_VERSION)).to.equal(onChain);

      // Every committed field, the version, the chain and the gate change the hash.
      const other = id("other");
      const variants = [
        ...["recordId", "appId", "subject", "schemaId", "povHash", "factHash", "uniquenessKey", "attestorsHash"].map((k) =>
          recordHashOf(chainId, gateAddr, { ...fields, [k]: other })
        ),
        recordHashOf(chainId, gateAddr, { ...fields, consumer: admin.address }),
        recordHashOf(chainId, gateAddr, { ...fields, verifiedAt: fields.verifiedAt + 1 }),
        recordHashOf(chainId, gateAddr, fields, 2),
        recordHashOf(chainId + 1n, gateAddr, fields),
        recordHashOf(chainId, await registry.getAddress(), fields),
      ];
      expect(new Set([onChain, ...variants]).size).to.equal(variants.length + 1);
      // The status is not committed: revoking leaves the hash as it is.
      await gate.revoke(res.recordId, "parity");
      expect(await gate.recordHash(res.recordId)).to.equal(onChain);
    });

    it("receiptIdOf equals the receipt id TradeSettlement assigns", async function () {
      const orderId = id("parity-order-1");
      const milestoneId = id("ON_BOARD");
      await settlement.createOrder(orderId, supplier.address, id("corridor"), 1_000_000n, [
        { milestoneId, weightBps: 10000, schemaId: SCHEMA_GLOBAL },
      ]);
      await settlement.fundOrder(orderId, id("payment"));
      const povHash = id("evidence");
      const factHash = id("fact-receipt");
      const claim = { appId: APP, subject: subjectOf(orderId, milestoneId), schemaId: SCHEMA_GLOBAL, povHash, factHash };
      const att = await new AttestorSigner(attestor, chainId, gateAddr, settlementAddr).attest(claim, ROLE_TITLE, {
        issuedAt: await now(),
      });
      await settlement.settle(orderId, milestoneId, povHash, factHash, [att]);
      const count = await settlement.receiptCount();
      const m = await settlement.getMilestone(orderId, milestoneId);
      expect(receiptIdOf(chainId, await settlement.getAddress(), orderId, milestoneId, count)).to.equal(m.receiptId);
      expect(recordIdOf(chainId, gateAddr, APP, claim.subject, await gate.recordCount())).to.equal(m.recordId);
    });
  });

  describe("energy subjects and facts (evidence.ts)", function () {
    let app, ledger, certificate;
    const DEVICE = id("device.1");
    const REG = id("registry.VERRA");
    const SERIALS = [
      "VCS-1", "", "9344-82392411-82392660-VCS-VCU-262-VER-BR-14-1686-01012025-31122025-0", "séria-ü-✓",
      "VCS1", "V-C-S-1", "-VCS--1-", "-", "---", "A", "ü-", "a-b",
    ];

    before(async function () {
      ledger = await (await ethers.getContractFactory("EnergyLedger")).deploy(admin.address);
      certificate = await (await ethers.getContractFactory("EnergyCertificate")).deploy(admin.address);
      app = await (await ethers.getContractFactory("EnergyApplication")).deploy(
        gateAddr, await ledger.getAddress(), await certificate.getAddress(), id("EDMA_ENERGY"), admin.address, 0
      );
    });

    it("meterSubjectOf and meterFactOf equal EnergyApplication's and EnergyLedger.windowKey", async function () {
      for (const producer of [supplier.address, attestor.address, ethers.ZeroAddress]) {
        for (const [s, e, k] of [[1_700_000_000, 1_700_003_600, 120n], [0, 1, 10n], [5, 2 ** 40, 2n ** 200n]]) {
          expect(meterSubjectOf(DEVICE, producer, s, e, k)).to.equal(await app.meterSubjectOf(DEVICE, producer, s, e, k));
          expect(meterFactOf(DEVICE, s, e)).to.equal(await app.meterFactOf(DEVICE, s, e));
          expect(meterFactOf(DEVICE, s, e)).to.equal(await ledger.windowKey(DEVICE, s, e));
        }
      }
      // The reading and the producer are in the subject, not in the fact.
      expect(meterSubjectOf(DEVICE, supplier.address, 1, 2, 10n)).to.not.equal(meterSubjectOf(DEVICE, supplier.address, 1, 2, 20n));
      expect(meterSubjectOf(DEVICE, supplier.address, 1, 2, 10n)).to.not.equal(meterSubjectOf(DEVICE, attestor.address, 1, 2, 10n));
    });

    it("registry formats: serialKeyOf(…, fieldCount), serialKeyHashOf and fitsSerialFormat follow the application's registryFormat", async function () {
      const FIXED = id("registry.FIXED3");
      const NOHYPHEN = id("registry.ONEFIELD");
      await app.connect(admin).setRegistryFormat(FIXED, 3);
      await app.connect(admin).setRegistryFormat(NOHYPHEN, 1);
      expect(await app.registryFormat(FIXED)).to.equal(3n);
      for (const [reg, format] of [[REG, 0], [NOHYPHEN, 1], [FIXED, 3]]) {
        expect(Number(await app.registryFormat(reg))).to.equal(format);
        for (const serial of ["AB-1-23", "AB-12-3", "AB123", "AB-123", "A-B-C-D"]) {
          const onChain = await app.bindFactOf(reg, serial);
          expect(serialKeyOf(reg, serial, format), `${format} ${serial}`).to.equal(onChain);
          expect(bindFactOf(reg, serial, format)).to.equal(onChain);
          expect(carbonFactOf(reg, serial, format)).to.equal(await app.carbonFactOf(reg, serial));
        }
      }
      // Fixed format (n >= 2): hyphens count — two units; free format: one key.
      expect(sdk.sameSerialKey("AB-1-23", "AB-12-3", 3)).to.equal(false);
      expect(await app.bindFactOf(FIXED, "AB-1-23")).to.not.equal(await app.bindFactOf(FIXED, "AB-12-3"));
      expect(sdk.sameSerialKey("AB-1-23", "AB-12-3")).to.equal(true);
      expect(await app.bindFactOf(REG, "AB-1-23")).to.equal(await app.bindFactOf(REG, "AB-12-3"));
      expect(sdk.serialKeyHashOf("AB-1-23", 3)).to.equal(ethers.keccak256(ethers.toUtf8Bytes("AB-1-23")));
      expect(sdk.serialKeyHashOf("AB123", 1)).to.equal(sdk.serialKeyHashOf("AB123"));
      // Which spellings each format accepts (the chain refuses the others: SerialFormatMismatch).
      expect(["AB-1-23", "AB-12-3", "AB123", "A-B-C-D"].map((x) => sdk.fitsSerialFormat(x, 3))).to.deep.equal([true, true, false, false]);
      expect(["AB-1-23", "AB123"].map((x) => sdk.fitsSerialFormat(x, 1))).to.deep.equal([false, true]);
      expect(["AB-1-23", "AB123"].map((x) => sdk.fitsSerialFormat(x, 0))).to.deep.equal([true, true]);
    });

    it("serialKeyOf / bindFactOf / carbonFactOf equal the three on-chain functions", async function () {
      for (const serial of SERIALS) {
        const onChain = await certificate.serialKey(REG, serial);
        expect(serialKeyOf(REG, serial)).to.equal(onChain);
        expect(bindFactOf(REG, serial)).to.equal(await app.bindFactOf(REG, serial));
        expect(carbonFactOf(REG, serial)).to.equal(await app.carbonFactOf(REG, serial));
        expect(bindFactOf(REG, serial)).to.equal(onChain);
        expect(serialHashOf(serial)).to.equal(ethers.keccak256(ethers.toUtf8Bytes(serial)));
      }
      // The hyphen does not take part in the key: every hyphenation of one serial is one key,
      // on-chain and in the SDK; any other difference is another key.
      const key = await certificate.serialKey(REG, "VCS-1");
      for (const same of ["VCS1", "V-C-S-1", "-VCS--1-"]) {
        expect(await certificate.serialKey(REG, same)).to.equal(key);
        expect(serialKeyOf(REG, same)).to.equal(key);
      }
      expect(serialKeyOf(REG, "VCS-2")).to.not.equal(key);
      expect(serialKeyOf(REG, "vcs-1")).to.not.equal(key);
      expect(serialKeyOf(id("registry.I-REC"), "VCS-1")).to.not.equal(key);
      expect(serialKeyOf(REG, "-")).to.equal(serialKeyOf(REG, ""));
      // Two spellings, one key: compare serials by key (sameSerialKey), never as strings.
      const typed = sdk.canonicalSerial("irec 2025/000123");
      expect(typed).to.equal("IREC-2025-000123");
      for (const other of ["IREC2025000123", "IREC-2025000123", sdk.canonicalSerial("IREC_2025_000123")]) {
        expect(sdk.sameSerialKey(typed, other), other).to.equal(true);
        expect(await certificate.serialKey(REG, other)).to.equal(await certificate.serialKey(REG, typed));
        expect(sdk.serialKeyHashOf(other)).to.equal(sdk.serialKeyHashOf(typed));
      }
      for (const other of ["IREC-2025-000124", "irec-2025-000123"]) {
        expect(sdk.sameSerialKey(typed, other), other).to.equal(false);
        expect(await certificate.serialKey(REG, other)).to.not.equal(await certificate.serialKey(REG, typed));
      }
      expect(serialKeyOf(REG, "VCS-1")).to.equal(
        ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["bytes32", "bytes32"], [REG, ethers.keccak256(ethers.toUtf8Bytes("VCS1"))]))
      );
    });

    it("isCanonicalSerial equals EnergyCertificate.isCanonicalSerial byte for byte, hyphen rules included", async function () {
      const cases = [
        "A", "0", "Z9", "A-B", "A-B-C", "IREC-BR-2025-000123", "9344-82392411-82392660-VCS-VCU-262-VER-BR-14-1686-01012025-31122025-0",
        "", "-", "--", "-A", "A-", "A--B", "-A-", "A-B-", "--A", "A---B", "a", "A B", "A_B", "A/B", "A.B", "é", "A-é", "A\n", " A", "A ",
        "A".repeat(200), "A-".repeat(64) + "A", "A-".repeat(64),
      ];
      for (const serial of cases) {
        expect(sdk.isCanonicalSerial(serial), JSON.stringify(serial)).to.equal(await certificate.isCanonicalSerial(serial));
      }
      for (const ok of ["A", "A-B", "IREC-BR-2025-000123"]) expect(sdk.isCanonicalSerial(ok), ok).to.equal(true);
      for (const bad of ["", "-", "--", "-A", "A-", "A--B", "a", "A B"]) expect(sdk.isCanonicalSerial(bad), bad).to.equal(false);
    });

    it("canonicalSerial: outer whitespace trimmed, inner whitespace and / _ . written as '-', runs of '-' collapsed and trimmed — and the result is canonical on-chain", async function () {
      const conversions = [
        ["  irec 2025/000123 ", "IREC-2025-000123"], ["vcs / vcu_262.ver", "VCS-VCU-262-VER"], ["-abc--123-", "ABC-123"],
        ["a . b", "A-B"], ["__x__", "X"], ["9344-82392411", "9344-82392411"], ["A\tB\nC", "A-B-C"],
      ];
      for (const [raw, expected] of conversions) {
        const converted = sdk.canonicalSerial(raw);
        expect(converted, JSON.stringify(raw)).to.equal(expected);
        expect(await certificate.isCanonicalSerial(converted)).to.equal(true);
        expect(sdk.canonicalSerial(converted)).to.equal(converted); // idempotent
      }
      // Converters that disagree on separators still name the same key.
      expect(serialKeyOf(REG, sdk.canonicalSerial("vcs / vcu"))).to.equal(serialKeyOf(REG, "VCSVCU"));
      for (const bad of ["", "   ", "-", " / ", "é", "A#B"]) {
        expect(() => sdk.canonicalSerial(bad), JSON.stringify(bad)).to.throw(sdk.SerialNotCanonicalError);
      }
    });

    it("bindSubjectOf equals EnergyApplication.bindSubjectOf (the programme type is part of it)", async function () {
      for (const serial of SERIALS) {
        for (const tokenId of [1n, 77n, 2n ** 255n]) {
          for (const programme of [ethers.ZeroHash, id("REC"), id("GO")]) {
            expect(bindSubjectOf(tokenId, REG, serial, programme)).to.equal(
              await app.bindSubjectOf(tokenId, REG, serial, programme)
            );
          }
        }
      }
      expect(bindSubjectOf(1n, REG, "S-1", id("REC"))).to.not.equal(bindSubjectOf(1n, REG, "S-1", id("GO")));
      expect(bindSubjectOf(1n, REG, "S-1", id("REC"))).to.not.equal(bindSubjectOf(1n, REG, "S-1", ethers.ZeroHash));
    });

    it("MAX_SERIAL_LENGTH equals EnergyCertificate.MAX_SERIAL_LENGTH", async function () {
      expect(BigInt(MAX_SERIAL_LENGTH)).to.equal(await certificate.MAX_SERIAL_LENGTH());
    });

    it("carbonSubjectOf equals EnergyApplication.carbonSubjectOf (the programme type is part of it)", async function () {
      const base = {
        projectId: id("project.1686"), vintage: 2025, registryId: REG, serial: SERIALS[2], tCO2Amount: 250n,
        beneficiary: supplier.address, programmeType: id("VCU"),
      };
      const onChain = (c) =>
        app.carbonSubjectOf(c.projectId, c.vintage, c.registryId, c.serial, c.tCO2Amount, c.beneficiary, c.programmeType);
      expect(carbonSubjectOf(base)).to.equal(await onChain(base));
      const other = { ...base, programmeType: id("REC"), vintage: 2024, tCO2Amount: 1n };
      expect(carbonSubjectOf(other)).to.equal(await onChain(other));
      expect(carbonSubjectOf(other)).to.not.equal(carbonSubjectOf(base));
    });

    it("maxKWhOf is the bound of ReadingAboveCapacity: floor(watts × seconds / 3,600,000)", async function () {
      const perKWh = await app.WATT_SECONDS_PER_KWH();
      for (const [watts, seconds] of [[5000, 3600], [4999, 3600], [1, 1], [4_000_000_000, 31 * 86400]]) {
        expect(maxKWhOf(watts, seconds)).to.equal((BigInt(watts) * BigInt(seconds)) / perKWh);
      }
      expect(maxKWhOf(5000, 3600)).to.equal(5n);
      expect(maxKWhOf(5_000_000_000n, 3600)).to.equal(5_000_000n); // uint64 watts: 5 GW for an hour
      expect(maxKWhOf(0, 3600)).to.equal(0n);
    });
  });

  describe("burn reserve arithmetic (evidence.ts)", function () {
    let reserve;

    before(async function () {
      const edm = await (await ethers.getContractFactory("MockBurnableEDM")).deploy();
      reserve = await (await ethers.getContractFactory("BurnReserve")).deploy(
        await edsd.getAddress(), await edm.getAddress(), admin.address, 0, 1_000_000_000n, 86400, 5_000_000_000n, 30 * 86400
      );
    });

    it("impliedPrice equals BurnReserve.impliedPrice", async function () {
      const cases = [
        [500_000_000n, 2000n * 10n ** 18n],
        [1n, 3n],
        [123_456_789n, 987_654_321_000_000_000_000n],
        [0n, 1n],
      ];
      for (const [edsdAmount, edmAmount] of cases) {
        expect(impliedPrice(edsdAmount, edmAmount)).to.equal(await reserve.impliedPrice(edsdAmount, edmAmount));
      }
      expect(impliedPrice(500_000_000n, 2000n * 10n ** 18n)).to.equal(25n * 10n ** 16n); // 0.25 EDSD per EDM
      expect(() => impliedPrice(1n, 0n)).to.throw("edmAmount is zero");
    });

    it("minEdmFor equals BurnReserve.minEdmFor under several price bounds (rounded up)", async function () {
      const amounts = [0n, 1n, 2n, 999_999n, 1_000_000n, 1_000_001n, 400_000_000n, 123_456_789n, 2n ** 96n];
      for (const bound of [1n, 3n, 10n ** 18n, 4n * 10n ** 18n, 3_333_333_333_333_333_333n, 2n ** 80n + 7n]) {
        await reserve.setMinEdmPerEdsd(bound);
        for (const amount of amounts) {
          expect(minEdmFor(amount, bound), `${amount} at ${bound}`).to.equal(await reserve.minEdmFor(amount));
        }
      }
      expect(minEdmFor(400_000_000n, 4n * 10n ** 18n)).to.equal(1600n * 10n ** 18n); // 400 EDSD at 0.25 EDSD per EDM
      expect(minEdmFor(1n, 1n)).to.equal(1n); // 1e-6 rounded up
    });
  });

  describe("role ids (roles.ts)", function () {
    it("roleId equals every role constant of every AccessControl contract", async function () {
      const edm = await (await ethers.getContractFactory("MockBurnableEDM")).deploy();
      const reserve = await (await ethers.getContractFactory("BurnReserve")).deploy(
        await edsd.getAddress(), await edm.getAddress(), admin.address, 0, 1n, 3600, 1n, 3600
      );
      const ledger = await (await ethers.getContractFactory("EnergyLedger")).deploy(admin.address);
      const certificate = await (await ethers.getContractFactory("EnergyCertificate")).deploy(admin.address);
      const app = await (await ethers.getContractFactory("EnergyApplication")).deploy(
        gateAddr, await ledger.getAddress(), await certificate.getAddress(), id("EDMA_ENERGY"), admin.address, 0
      );
      const contracts = { EDSD: edsd, TradeSettlement: settlement, FeeRouter: feeRouter, BurnReserve: reserve, EnergyApplication: app };
      expect(Object.keys(CONTRACT_ROLES).sort()).to.deep.equal(Object.keys(contracts).sort());
      let checked = 0;
      for (const [name, contract] of Object.entries(contracts)) {
        // Every *_ROLE getter of the compiled contract is a role the SDK names, and the other way round.
        const getters = contract.interface.fragments
          .filter((x) => x.type === "function" && /_ROLE$/.test(x.name) && x.inputs.length === 0)
          .map((x) => x.name);
        expect([...CONTRACT_ROLES[name]].sort(), name).to.deep.equal(getters.sort());
        for (const role of CONTRACT_ROLES[name]) {
          expect(roleId(role), `${name}.${role}`).to.equal(await contract[role]());
          checked++;
        }
        expect(await contract.hasRole(roleId("DEFAULT_ADMIN_ROLE"), admin.address)).to.equal(true);
      }
      expect(checked).to.equal(14);
      expect(DEFAULT_ADMIN_ROLE).to.equal(ethers.ZeroHash);
      expect(roleId("OPERATOR_ROLE")).to.equal(id("OPERATOR_ROLE"));
    });
  });

  describe("evidence hashing is deterministic (evidence.ts)", function () {
    const bl = { blId: "MAEU123456789", containerIds: ["MSKU7654321", "HLXU1234567", "TCLU0000001"], voyageId: "VOY-042" };

    it("canonical JSON sorts keys at every depth and has no whitespace", function () {
      expect(canonicalJson({ b: 1, a: { d: [3, { z: true, y: null }], c: "x" } })).to.equal(
        '{"a":{"c":"x","d":[3,{"y":null,"z":true}]},"b":1}'
      );
      expect(canonicalJson({ a: 1, skipped: undefined })).to.equal('{"a":1}');
      expect(canonicalJson([1, undefined, false])).to.equal("[1,null,false]");
      expect(canonicalJson({ amount: 100000000000n })).to.equal('{"amount":"100000000000"}');
      // Code-unit order, not locale order: "Z" (0x5a) sorts before "a" (0x61).
      expect(canonicalJson({ a: 1, Z: 2 })).to.equal('{"Z":2,"a":1}');
      expect(() => canonicalJson({ x: NaN })).to.throw();
      expect(() => canonicalJson({ x: () => 1 })).to.throw("unsupported value");
    });

    it("povHash does not depend on key order", function () {
      const a = { schema: "TRADE_ON_BOARD_V1", billOfLading: normalizeBillOfLading(bl), documents: [{ type: "EBL", sha256: "0x01" }] };
      const b = { documents: [{ sha256: "0x01", type: "EBL" }], billOfLading: { voyageId: bl.voyageId, containerIds: sortedSet(bl.containerIds), blId: bl.blId }, schema: "TRADE_ON_BOARD_V1" };
      expect(povHashOf(a)).to.equal(povHashOf(b));
      expect(povHashOf(a)).to.equal(ethers.keccak256(ethers.toUtf8Bytes(canonicalJson(a))));
      expect(povHashOf({ ...a, schema: "TRADE_CUSTOMS_V1" })).to.not.equal(povHashOf(a));
    });

    it("povHash does not depend on container order once the set is normalised", function () {
      const shuffled = { ...bl, containerIds: [bl.containerIds[2], bl.containerIds[0], bl.containerIds[1], bl.containerIds[0]] };
      expect(povHashOf({ billOfLading: normalizeBillOfLading(bl) })).to.equal(
        povHashOf({ billOfLading: normalizeBillOfLading(shuffled) })
      );
    });

    it("factHash of a bill of lading does not depend on container order or duplicates", function () {
      const reference = billOfLadingFactHash(bl);
      expect(billOfLadingFactHash({ ...bl, containerIds: [...bl.containerIds].reverse() })).to.equal(reference);
      expect(billOfLadingFactHash({ ...bl, containerIds: [...bl.containerIds, bl.containerIds[1]] })).to.equal(reference);
      expect(reference).to.equal(
        ethers.keccak256(
          coder.encode(["string", "string[]", "string"], [bl.blId, ["HLXU1234567", "MSKU7654321", "TCLU0000001"], bl.voyageId])
        )
      );
    });

    it("factHash separates its fields: adjacent strings cannot run into each other", function () {
      const h = (blId, containerIds, voyageId) => billOfLadingFactHash({ blId, containerIds, voyageId });
      expect(h("AB", ["C"], "V")).to.not.equal(h("A", ["BC"], "V"));
      expect(h("A", ["BC"], "V")).to.not.equal(h("A", ["B", "C"], "V"));
      expect(h("A", ["B"], "CV")).to.not.equal(h("A", ["BC"], "V"));
      expect(h("A", ["B"], "V")).to.not.equal(h("A", ["B"], "W"));
      expect(h("A", ["B"], "V")).to.not.equal(h("A", ["B", "X"], "V"));
    });
  });
});
