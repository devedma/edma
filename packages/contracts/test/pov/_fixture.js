// Shared deployment and helpers for the PoV core tests. Not a test file.
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { ATTESTATION_TYPES, setDefaultConsumer, consumerFor } = require("../helpers/attestation");

const id = (s) => ethers.id(s);

const Outcome = {
  PASS: 0,
  FAIL_INCOMPLETE: 1,
  FAIL_SIG: 2,
  FAIL_CONFLICT: 3,
  FAIL_DUPLICATE: 4,
  FAIL_STALE: 5,
  FAIL_PENDING_FUNDS: 6,
  FAIL_REVOKED: 7,
};
const RecordStatus = { NONE: 0, VALID: 1, REVOKED: 2 };
const AttestorStatus = { NONE: 0, ACTIVE: 1, SUSPENDED: 2, REVOKED: 3 };

const APP_A = id("app.A");
const APP_B = id("app.B");
const ROLE_INSPECTOR = id("INSPECTOR");
const ROLE_CARRIER = id("CARRIER");
const ROLE_CUSTOMS = id("CUSTOMS_BROKER");
const ORG_1 = id("org.1");
const ORG_2 = id("org.2");
const ORG_3 = id("org.3");
const ORG_4 = id("org.4");
const FACT_BOL = id("BILL_OF_LADING");
const FACT_LOCAL = id("LOCAL_FACT");
const PURPOSE_ON_BOARD = id("ON_BOARD");
const PURPOSE_CUSTOMS = id("CUSTOMS");
const SCHEMA_ON_BOARD = id("schema.on_board");
const SCHEMA_ON_BOARD_2 = id("schema.on_board.2");
const SCHEMA_CUSTOMS = id("schema.customs");
const SCHEMA_GLOBAL = id("schema.global");
const MAX_AGE = 3600;

/// The record type of `IPoVGate.recordHash` (format version 1).
const RECORD_VERSION = 1;
const RECORD_TYPE =
  "PoVRecord(uint8 version,uint256 chainId,address gate,bytes32 recordId,bytes32 appId,bytes32 subject,bytes32 schemaId,bytes32 povHash,bytes32 factHash,bytes32 uniquenessKey,bytes32 attestorsHash,address consumer,uint64 verifiedAt)";

/// keccak256(abi.encode(address[] attestors, bytes32[] roles)), computed off-chain.
function attestorsHashOf(attestors, roles) {
  return ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address[]", "bytes32[]"], [attestors, roles]));
}

/// Record hash computed off-chain, the way any third party would. `rec` has the fields of
/// PoVTypes.Record (status is not part of the hash).
function offchainRecordHash(chainId, gateAddress, rec, version = RECORD_VERSION) {
  return ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      [
        "bytes32", "uint8", "uint256", "address", "bytes32", "bytes32", "bytes32", "bytes32", "bytes32", "bytes32",
        "bytes32", "bytes32", "address", "uint64",
      ],
      [
        ethers.id(RECORD_TYPE), version, chainId, gateAddress, rec.recordId, rec.appId, rec.subject, rec.schemaId,
        rec.povHash, rec.factHash, rec.uniquenessKey, rec.attestorsHash, rec.consumer, rec.verifiedAt,
      ]
    )
  );
}

function schema(overrides = {}) {
  return {
    requiredRoles: [ROLE_INSPECTOR, ROLE_CARRIER],
    minAttestations: 2,
    maxAgeSeconds: MAX_AGE,
    factType: FACT_LOCAL,
    purpose: PURPOSE_ON_BOARD,
    globalFact: false,
    active: true,
    ...overrides,
  };
}

function makeClaim(overrides = {}) {
  return {
    appId: APP_A,
    subject: id("subject.1"),
    schemaId: SCHEMA_ON_BOARD,
    povHash: id("evidence.1"),
    factHash: id("fact.1"),
    ...overrides,
  };
}

async function domainOf(gate, overrides = {}) {
  const { chainId } = await ethers.provider.getNetwork();
  return {
    name: "EDMA PoV",
    version: "1",
    chainId,
    verifyingContract: await gate.getAddress(),
    ...overrides,
  };
}

/// Sign an attestation. `opts.domain` overrides domain fields; `opts.issuedAt` / `opts.expiresAt`
/// override the validity window (default: issued now, expires in one hour); `opts.consumer` is
/// the address (or signer, or contract) that will call `gate.verify` (default: the fixture's
/// consumer of the claim's application: `consumer` for A, `consumerB` for B).
async function attest(gate, signer, claim, role, opts = {}) {
  const now = await time.latest();
  const issuedAt = opts.issuedAt ?? now;
  const expiresAt = opts.expiresAt ?? now + 3600;
  const domain = await domainOf(gate, opts.domain ?? {});
  const signature = await signer.signTypedData(domain, ATTESTATION_TYPES, {
    ...claim,
    role,
    consumer: await consumerFor(gate, claim, opts.consumer),
    issuedAt,
    expiresAt,
  });
  return { attestor: signer.address, role, issuedAt, expiresAt, signature };
}

async function deployCore() {
  const [admin, ownerA, ownerB, consumer, consumerB, stranger, inspector, carrier, both, sameOrg, outsider, bInspector, bCarrier, guardian] =
    await ethers.getSigners();

  const registry = await (await ethers.getContractFactory("PoVRegistry")).deploy(admin.address);
  const ledger = await (await ethers.getContractFactory("OneClaimLedger")).deploy();
  const gate = await (await ethers.getContractFactory("PoVGate")).deploy(
    await registry.getAddress(),
    await ledger.getAddress()
  );
  await ledger.setGate(await gate.getAddress());
  await registry.connect(admin).setGate(await gate.getAddress());
  // The fast key that can pause the gate (and nothing else).
  await registry.connect(admin).setGuardian(guardian.address);

  return {
    registry, ledger, gate,
    admin, ownerA, ownerB, consumer, consumerB, stranger,
    inspector, carrier, both, sameOrg, outsider, bInspector, bCarrier, guardian,
  };
}

/// Core + application A with schemas, attestors and an EOA consumer; application B registered
/// with its own attestors and consumer.
async function deployWithApps() {
  const f = await deployCore();
  const { registry, admin, ownerA, ownerB, consumer, consumerB, inspector, carrier, both, sameOrg, bInspector, bCarrier } = f;

  await setDefaultConsumer(f.gate, APP_A, consumer);
  await setDefaultConsumer(f.gate, APP_B, consumerB);

  // Shared fact type: the network registers it, its purpose, and the keys that may attest it.
  await registry.connect(admin).registerFactType(FACT_BOL, true);
  await registry.connect(admin).registerFactPurpose(FACT_BOL, PURPOSE_ON_BOARD);
  for (const key of [inspector, carrier, both, sameOrg, bInspector, bCarrier]) {
    await registry.connect(admin).setFactTypeAttestor(FACT_BOL, key.address, true);
  }

  await registry.connect(admin).registerApplication(APP_A, ownerA.address, "Application A");
  await registry.connect(admin).setFactTypeApplication(FACT_BOL, APP_A, true);
  await registry.connect(ownerA).setConsumer(APP_A, consumer.address, true);
  await registry.connect(ownerA).setSchema(APP_A, SCHEMA_ON_BOARD, schema());
  await registry.connect(ownerA).setSchema(APP_A, SCHEMA_ON_BOARD_2, schema());
  await registry.connect(ownerA).setSchema(APP_A, SCHEMA_CUSTOMS, schema({ purpose: PURPOSE_CUSTOMS }));
  await registry.connect(ownerA).setSchema(APP_A, SCHEMA_GLOBAL, schema({ factType: FACT_BOL, globalFact: true }));
  await registry.connect(ownerA).admitAttestor(APP_A, inspector.address, ORG_1, [ROLE_INSPECTOR]);
  await registry.connect(ownerA).admitAttestor(APP_A, carrier.address, ORG_2, [ROLE_CARRIER]);
  await registry.connect(ownerA).admitAttestor(APP_A, both.address, ORG_3, [ROLE_INSPECTOR, ROLE_CARRIER]);
  await registry.connect(ownerA).admitAttestor(APP_A, sameOrg.address, ORG_1, [ROLE_CARRIER]);

  await registry.connect(admin).registerApplication(APP_B, ownerB.address, "Application B");
  await registry.connect(admin).setFactTypeApplication(FACT_BOL, APP_B, true);
  await registry.connect(ownerB).setConsumer(APP_B, consumerB.address, true);
  await registry.connect(ownerB).setSchema(APP_B, SCHEMA_ON_BOARD, schema());
  await registry.connect(ownerB).setSchema(APP_B, SCHEMA_GLOBAL, schema({ factType: FACT_BOL, globalFact: true }));
  await registry.connect(ownerB).admitAttestor(APP_B, bInspector.address, ORG_1, [ROLE_INSPECTOR]);
  await registry.connect(ownerB).admitAttestor(APP_B, bCarrier.address, ORG_2, [ROLE_CARRIER]);

  return f;
}

module.exports = {
  id, Outcome, RecordStatus, AttestorStatus,
  APP_A, APP_B, ROLE_INSPECTOR, ROLE_CARRIER, ROLE_CUSTOMS,
  ORG_1, ORG_2, ORG_3, ORG_4,
  FACT_BOL, FACT_LOCAL, PURPOSE_ON_BOARD, PURPOSE_CUSTOMS,
  SCHEMA_ON_BOARD, SCHEMA_ON_BOARD_2, SCHEMA_CUSTOMS, SCHEMA_GLOBAL, MAX_AGE,
  ATTESTATION_TYPES, RECORD_VERSION, RECORD_TYPE, attestorsHashOf, offchainRecordHash,
  schema, makeClaim, domainOf, attest, deployCore, deployWithApps,
};
