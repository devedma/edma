// Shared by script/Deploy.s.js and script/demo.js: identifiers of the trade and energy applications,
// where the address file lives, and EIP-712 attestation signing. Not a runnable script.
//
// Every schema here is on a SHARED ("global") fact type. For those the network (EDMA) must
// register each (fact type, purpose) pair before a schema can use it, and must approve each
// attestor for the fact type in addition to the application admitting it.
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

/// (fact type, purpose) pairs of the trade schemas: the network registers each before setSchema.
const TRADE_FACT_PURPOSES = Object.keys(SCHEMA_IDS).map((name) => ({
  factTypeName: "BILL_OF_LADING", factType: FACT_TYPES.BILL_OF_LADING, purposeName: name, purpose: PURPOSES[name],
}));

// ── Market orders of the trade application (marketplace) ───────────────────────
// One shared fact type, MARKET_MILESTONE, allowed for the trade application only; three purposes;
// three roles; three global schemas (design P1 §5.1). TradeSettlement binds the approvers of a
// market milestone to organisations (client of the order, independent party of the milestone,
// arbiter of the order); the schemas fix how many attestations and of which roles.
const MARKET_FACT_TYPES = { MARKET_MILESTONE: id("MARKET_MILESTONE") };
const MARKET_PURPOSES = {
  MILESTONE_RELEASE: id("MILESTONE_RELEASE"),
  ADVANCE: id("ADVANCE"),
  DISPUTE_RELEASE: id("DISPUTE_RELEASE"),
};
const MARKET_ROLES = { CLIENT: id("CLIENT"), INDEPENDENT: id("INDEPENDENT"), ARBITER: id("ARBITER") };
const MARKET_SCHEMA_IDS = {
  MILESTONE: id("MARKET_MILESTONE_V1"),
  ADVANCE: id("MARKET_ADVANCE_V1"),
  DISPUTE: id("MARKET_DISPUTE_V1"),
};
// name → { roles, purpose }; every market schema: global, max age 7 days, one attestation per role.
const MARKET_SCHEMAS = {
  MILESTONE: { roles: ["CLIENT", "INDEPENDENT"], purpose: "MILESTONE_RELEASE" },
  ADVANCE: { roles: ["CLIENT"], purpose: "ADVANCE" },
  DISPUTE: { roles: ["ARBITER"], purpose: "DISPUTE_RELEASE" },
};
const MARKET_MAX_AGE_SECONDS = 7 * 24 * 3600;
/// TradeSettlement.setMaxAdvanceBps at deployment: advance milestones together at most 30% of an
/// order (the contract accepts up to 5000).
const MARKET_MAX_ADVANCE_BPS = 3000;
/// (fact type, purpose) pairs of the market schemas.
const MARKET_FACT_PURPOSES = Object.values(MARKET_SCHEMAS).map((s) => ({
  factTypeName: "MARKET_MILESTONE", factType: MARKET_FACT_TYPES.MARKET_MILESTONE, purposeName: s.purpose, purpose: MARKET_PURPOSES[s.purpose],
}));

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

/// (fact type, purpose) pairs of the energy schemas.
const ENERGY_FACT_PURPOSES = Object.values(ENERGY_SCHEMAS).map((s) => ({
  factTypeName: s.factType, factType: ENERGY_FACT_TYPES[s.factType], purposeName: s.purpose, purpose: ENERGY_PURPOSES[s.purpose],
}));

// Registries whose serials EnergyApplication accepts (setRegistryAllowed) and energy programmes a
// CLE may be labelled with (setEnergyProgramme). The deployment allows these by default; a
// deployment can name its own lists (ENERGY_REGISTRIES / ENERGY_PROGRAMMES, see Deploy.s.js).
const ENERGY_REGISTRIES = {
  "I-REC": id("registry.I-REC"),
  VERRA: id("registry.VERRA"),
  "GOLD-STANDARD": id("registry.GOLD-STANDARD"),
};
const ENERGY_PROGRAMME_TYPES = { REC: id("REC"), "I-REC": id("I-REC"), GO: id("GO") };

/// Names of the shared fact types an attestor holding `roleName` signs for: the fact types of
/// every schema that requires the role. The network approves the attestor for exactly these.
function tradeFactTypesOfRole(roleName) {
  return Object.keys(SCHEMA_ROLES).some((n) => SCHEMA_ROLES[n].includes(roleName)) ? ["BILL_OF_LADING"] : [];
}
function energyFactTypesOfRole(roleName) {
  return Array.from(new Set(Object.values(ENERGY_SCHEMAS).filter((s) => s.roles.includes(roleName)).map((s) => s.factType)));
}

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
// Market approvers (sign only, no funds): one organisation each, local chains only. Dev accounts
// #60..#62, far from the accounts other scripts use.
const MARKET_DEMO_ATTESTORS = [
  { who: "market client", signerIndex: 60, role: "CLIENT", org: "org:demo-market-client" },
  { who: "market inspector", signerIndex: 61, role: "INDEPENDENT", org: "org:demo-market-inspector" },
  { who: "market arbiter", signerIndex: 62, role: "ARBITER", org: "org:demo-market-arbiter" },
];
// Used only by the demo (never admitted by the deployment): a customs broker the trade
// application admits but the network does NOT approve for the shared BILL_OF_LADING fact type.
const UNAPPROVED_DEMO_ATTESTOR = { who: "unapproved customs broker", signerIndex: 16, role: "CUSTOMS", org: "org:demo-unapproved-broker" };
/// Chains where the demo attestors may be admitted, a mock EDM deployed, the admin be an EOA and
/// the admin delay be zero: the local devnet (741) and the in-process Hardhat network (also 741
/// in hardhat.config.js; 31337 by default). Everything else is treated as a public network.
const LOCAL_CHAIN_IDS = [741, 31337];

// The settlement token's PUBLIC name and symbol (spec §14, D-26, 2 Dec 2026), as the EDSD contract
// sets them in its constructor; "EDSD" stays the internal name of the contract. On Ethereum the
// L1EDSD token is "USD Verified (bridged)" with the same symbol (script/bridge/lib.js defaults).
const EDSD_NAME = "USD Verified";
const EDSD_SYMBOL = "USDvf";
const EDSD_DECIMALS = 6;
const TESTNET_CHAIN_ID = 7410;
const MAINNET_CHAIN_ID = 7411;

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
    { name: "consumer", type: "address" },
    { name: "issuedAt", type: "uint64" },
    { name: "expiresAt", type: "uint64" },
  ],
};

function gateDomain(chainId, gateAddress) {
  return { name: "EDMA PoV", version: "1", chainId, verifyingContract: gateAddress };
}

/// One PoVTypes.Attestation: `signer` signs `claim` as `role` for [issuedAt, expiresAt], for
/// `consumer`: the address that will call PoVGate.verify with it (TradeSettlement for a trade
/// claim, EnergyApplication for an energy claim). A signature made for one consumer is worthless
/// to any other. `issuedAt` must not be earlier than the block in which the attestor was admitted.
async function signAttestation(signer, domain, claim, role, consumer, issuedAt, expiresAt) {
  if (!ethers.isAddress(consumer)) throw new Error(`signAttestation: consumer is not an address: ${consumer}`);
  const signature = await signer.signTypedData(domain, ATTESTATION_TYPES, {
    appId: claim.appId,
    subject: claim.subject,
    schemaId: claim.schemaId,
    povHash: claim.povHash,
    factHash: claim.factHash,
    role,
    consumer,
    issuedAt,
    expiresAt,
  });
  return { attestor: await signer.getAddress(), role, issuedAt, expiresAt, signature };
}

module.exports = {
  id, APP_NAME, APP_ID, FACT_TYPES, ROLES, PURPOSES, SCHEMA_IDS, SCHEMA_ROLES, MAX_AGE_SECONDS,
  ENERGY_APP_NAME, ENERGY_APP_ID, ENERGY_FACT_TYPES, ENERGY_PURPOSES, ENERGY_ROLES, ENERGY_SCHEMA_IDS, ENERGY_SCHEMAS,
  TRADE_FACT_PURPOSES, ENERGY_FACT_PURPOSES, ENERGY_REGISTRIES, ENERGY_PROGRAMME_TYPES,
  MARKET_FACT_TYPES, MARKET_PURPOSES, MARKET_ROLES, MARKET_SCHEMA_IDS, MARKET_SCHEMAS, MARKET_MAX_AGE_SECONDS,
  MARKET_MAX_ADVANCE_BPS, MARKET_FACT_PURPOSES, MARKET_DEMO_ATTESTORS,
  tradeFactTypesOfRole, energyFactTypesOfRole,
  DEV_MNEMONIC, devWallet, TRADE_DEMO_ATTESTORS, ENERGY_DEMO_ATTESTORS, UNAPPROVED_DEMO_ATTESTOR,
  EDSD_NAME, EDSD_SYMBOL, EDSD_DECIMALS,
  LOCAL_CHAIN_IDS, TESTNET_CHAIN_ID, MAINNET_CHAIN_ID, L2_MESSENGER,
  REPO_ROOT, deploymentDirName, defaultAddressesPath, writeOut,
  ATTESTATION_TYPES, gateDomain, signAttestation,
};
