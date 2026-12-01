// Shared by script/Deploy.s.js and script/demo.js: identifiers of the trade and energy applications,
// where the address file lives, and EIP-712 attestation signing. Not a runnable script.
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const id = (s) => ethers.id(s); // keccak256(utf8(s))

const APP_NAME = "EDMA Trade Settlement";
const APP_ID = id("EDMA_TRADE_SETTLEMENT");

const FACT_TYPES = { BILL_OF_LADING: id("BILL_OF_LADING") };

const ROLES = {
  TITLE: id("TITLE"),
  CUSTOMS: id("CUSTOMS"),
  FORWARDER: id("FORWARDER"),
  QA_LAB: id("QA_LAB"),
};

// Milestone ids double as schema purposes: one bill of lading backs one record per purpose.
const PURPOSES = {
  ON_BOARD: id("ON_BOARD"),
  CUSTOMS: id("CUSTOMS"),
  ARRIVAL_QA: id("ARRIVAL_QA"),
  DELIVERY: id("DELIVERY"),
};

const SCHEMA_IDS = {
  ON_BOARD: id("TRADE_ON_BOARD_V1"),
  CUSTOMS: id("TRADE_CUSTOMS_V1"),
  ARRIVAL_QA: id("TRADE_ARRIVAL_QA_V1"),
  DELIVERY: id("TRADE_DELIVERY_V1"),
};

// Which roles must sign each schema (role names are keys of ROLES).
const SCHEMA_ROLES = {
  ON_BOARD: ["TITLE"],
  CUSTOMS: ["CUSTOMS"],
  ARRIVAL_QA: ["FORWARDER", "QA_LAB"],
  DELIVERY: ["FORWARDER"],
};

const MAX_AGE_SECONDS = 3600;

// ── Energy application ──────────────────────────────────────────────────────────
const ENERGY_APP_NAME = "EDMA Energy";
const ENERGY_APP_ID = id("EDMA_ENERGY");

// Fact types and purposes are constants of EnergyApplication; Deploy reads them back and compares.
const ENERGY_FACT_TYPES = { METER_WINDOW: id("METER_WINDOW"), REGISTRY_SERIAL: id("REGISTRY_SERIAL") };
const ENERGY_PURPOSES = { ETT_MINT: id("ETT_MINT"), GRO_ISSUE: id("GRO_ISSUE"), CLE_BIND: id("CLE_BIND") };
const ENERGY_ROLES = { METER_OPERATOR: id("METER_OPERATOR"), VERIFIER: id("VERIFIER"), REGISTRY: id("REGISTRY") };
const ENERGY_SCHEMA_IDS = {
  METER_WINDOW: id("ENERGY_METER_WINDOW_V1"),
  CARBON: id("ENERGY_CARBON_V1"),
  CLE_BIND: id("ENERGY_CLE_BIND_V1"),
};
// name → { roles, maxAgeSeconds, factType, purpose }; every energy schema is a global fact.
const ENERGY_SCHEMAS = {
  METER_WINDOW: { roles: ["METER_OPERATOR"], maxAgeSeconds: 3600, factType: "METER_WINDOW", purpose: "ETT_MINT" },
  CARBON: { roles: ["VERIFIER", "REGISTRY"], maxAgeSeconds: 86400, factType: "REGISTRY_SERIAL", purpose: "GRO_ISSUE" },
  CLE_BIND: { roles: ["REGISTRY"], maxAgeSeconds: 86400, factType: "REGISTRY_SERIAL", purpose: "CLE_BIND" },
};

// ── Demo attestors (local chains only) ──────────────────────────────────────────
// Trade attestors are signers #1..#4 of the network. The energy attestors only sign (they never
// send a transaction), so they need no funds: they are accounts #7..#9 of the well-known
// Hardhat/devnet mnemonic. All of these keys are public; never admit them on a real network.
const DEV_MNEMONIC = "test test test test test test test test test test test junk";
const devWallet = (index) => ethers.HDNodeWallet.fromPhrase(DEV_MNEMONIC, undefined, `m/44'/60'/0'/0/${index}`);
const TRADE_DEMO_ATTESTORS = [
  { who: "title agent", signerIndex: 1, role: "TITLE", org: "org:demo-title-agent" },
  { who: "customs broker", signerIndex: 2, role: "CUSTOMS", org: "org:demo-customs-broker" },
  { who: "forwarder", signerIndex: 3, role: "FORWARDER", org: "org:demo-forwarder" },
  { who: "QA lab", signerIndex: 4, role: "QA_LAB", org: "org:demo-qa-lab" },
];
const ENERGY_DEMO_ATTESTORS = [
  { who: "meter operator", signerIndex: 7, role: "METER_OPERATOR", org: "org:demo-meter-operator" },
  { who: "carbon verifier", signerIndex: 8, role: "VERIFIER", org: "org:demo-carbon-verifier" },
  { who: "certificate registry", signerIndex: 9, role: "REGISTRY", org: "org:demo-certificate-registry" },
];
/// Chains where the demo attestors may be admitted and a mock EDM deployed: the local devnet
/// (741) and the in-process Hardhat network (also 741 in hardhat.config.js; 31337 by default).
const LOCAL_CHAIN_IDS = [741, 31337];

// OP Stack predeploy: L2CrossDomainMessenger.
const L2_MESSENGER = "0x4200000000000000000000000000000000000007";

const REPO_ROOT = path.resolve(__dirname, "../../../..");

/// Directory name under deployments/ for a Hardhat network. The devnet's files have always
/// lived in deployments/devnet, so `edma_devnet` maps there; any other network uses its name.
function deploymentDirName(networkName) {
  return networkName === "edma_devnet" ? "devnet" : networkName;
}

function defaultAddressesPath(networkName) {
  return path.join(REPO_ROOT, "deployments", deploymentDirName(networkName), "addresses.json");
}

/// Write `name` into EDMA_OUT_DIR when set; returns the path written, or null.
function writeOut(name, data) {
  const dir = process.env.EDMA_OUT_DIR;
  if (!dir) return null;
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
  return file;
}

const ATTESTATION_TYPES = {
  Attestation: [
    { name: "appId", type: "bytes32" },
    { name: "subject", type: "bytes32" },
    { name: "schemaId", type: "bytes32" },
    { name: "povHash", type: "bytes32" },
    { name: "factHash", type: "bytes32" },
    { name: "role", type: "bytes32" },
    { name: "issuedAt", type: "uint64" },
    { name: "expiresAt", type: "uint64" },
  ],
};

function gateDomain(chainId, gateAddress) {
  return { name: "EDMA PoV", version: "1", chainId, verifyingContract: gateAddress };
}

/// One PoVTypes.Attestation: `signer` signs `claim` as `role` for [issuedAt, expiresAt].
async function signAttestation(signer, domain, claim, role, issuedAt, expiresAt) {
  const signature = await signer.signTypedData(domain, ATTESTATION_TYPES, {
    appId: claim.appId,
    subject: claim.subject,
    schemaId: claim.schemaId,
    povHash: claim.povHash,
    factHash: claim.factHash,
    role,
    issuedAt,
    expiresAt,
  });
  return { attestor: await signer.getAddress(), role, issuedAt, expiresAt, signature };
}

module.exports = {
  id, APP_NAME, APP_ID, FACT_TYPES, ROLES, PURPOSES, SCHEMA_IDS, SCHEMA_ROLES, MAX_AGE_SECONDS,
  ENERGY_APP_NAME, ENERGY_APP_ID, ENERGY_FACT_TYPES, ENERGY_PURPOSES, ENERGY_ROLES, ENERGY_SCHEMA_IDS, ENERGY_SCHEMAS,
  DEV_MNEMONIC, devWallet, TRADE_DEMO_ATTESTORS, ENERGY_DEMO_ATTESTORS, LOCAL_CHAIN_IDS, L2_MESSENGER,
  REPO_ROOT, deploymentDirName, defaultAddressesPath, writeOut,
  ATTESTATION_TYPES, gateDomain, signAttestation,
};
