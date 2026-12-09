// Export the ABI tables the block explorer decodes with (edma-explorer/frontend/src/lib/abi.json).
//
// Regenerate (from the edma-contracts repository root; Hardhat runs in a container, so the
// JSON comes out on stdout between two marker lines):
//
//   scripts/docker-hardhat.sh --only "src script/export-abi.js" -- run script/export-abi.js \
//     | sed -n '/^=====EDMA-ABI-BEGIN=====$/,/^=====EDMA-ABI-END=====$/p' | sed '1d;$d' \
//     > ../edma-explorer/frontend/src/lib/abi.json
//
// Output: { contracts: { <Contract>: { layer, artifacts: [{ name, source }], predeploy?, delegatedBy? } },
//           functions: { <4-byte selector>: { name, sig, contracts[], inputs[], outputs[], view } },
//           events:    { <topic0>:          { name, sig, contracts[], inputs[] } },
//           errors:    { <4-byte selector>: { name, sig, contracts[], inputs[] } },
//           enums:     { <Enum>: [member names in order] } }
// Every function, event and custom error of each contract's compiled ABI is exported, inherited
// ones (OpenZeppelin's AccessControl, Pausable, ERC-20/721…) included.
// When two contracts share a selector or topic but declare the inputs differently (ERC-20 and
// ERC-721 `Transfer`), the entry also has `byContract: { <Contract>: inputs[] }` for the ones
// that differ from `inputs` (and `outputsByContract` likewise for function outputs).
// An input is { name, type, indexed? (events), enum?, components? }. `type` is the full canonical
// type, e.g. "tuple(address,bytes32,uint64,uint64,bytes)[]"; `components` (same shape, recursive)
// carries the field names of a tuple; `enum` is the Solidity enum name of a uint8 that is one.
// `enums` lists the members of every enum the exported ABIs mention, read from the compiler's AST.
// A module that another contract runs by DELEGATECALL (TradeSettlementMarket, `marketModule()` of
// TradeSettlement) has `delegatedBy: <Contract>`: its events and custom errors are listed under
// that contract too (named first), because they are emitted and reverted at its address.
// test/explorer/ExportAbi.test.js checks the export against the compiled contracts.
//
// Besides the EDMA contracts the export carries the few members of three OP Stack predeploys the
// explorer needs to show bridging (see OP_STACK below). They are not compiled here: each is given
// as a fragment list copied from the OP sources, and its entry has `predeploy`, the address the
// OP Stack fixes for it on every L2.

const hre = require("hardhat");

// `contracts.<Contract>.artifacts` records which compiled artifacts the entry was built from
// (contract name and source file), so a reader can tell which EDM mock "MockEDM" stands for.
// Members a contract inherits (PermanentAdmin, AccessControlDefaultAdminRules, Pausable…) are in
// its artifact's ABI, so they are exported without being listed here.

// The current contract set, by layer. `artifacts` lists the compiled contracts whose ABIs are
// merged under the exported name when it differs from the artifact (the devnet deploys one of the
// EDM test tokens under the name MockEDM). `optional: true` exports whichever of them exist in
// this build (at least one must) instead of failing on a mock that was removed or renamed.
const CONTRACTS = [
  { name: "PoVRegistry", layer: "pov" },
  { name: "OneClaimLedger", layer: "pov" },
  { name: "PoVGate", layer: "pov" },
  { name: "EDSD", layer: "settlement" },
  { name: "TradeSettlement", layer: "settlement" },
  { name: "FeeRouter", layer: "economics" },
  { name: "BurnReserve", layer: "economics" },
  { name: "EdmSink", layer: "economics" },
  { name: "MockEDM", layer: "economics", artifacts: ["MockBridgedEDM", "MockBurnableEDM"], optional: true },
  { name: "EnergyLedger", layer: "energy" },
  { name: "EnergyCertificate", layer: "energy" },
  { name: "EnergyApplication", layer: "energy" },
  { name: "PoVExporter", layer: "export" },
  { name: "PoVMirror", layer: "export" },
  { name: "PoVGatedEscrowExample", layer: "export" },
  { name: "MockCrossDomainMessenger", layer: "export" },
  // Bridge tokens (src/bridge). L2EDM lives on this chain; L1EDSD and L1EDMBurnLedger on Ethereum.
  { name: "L2EDM", layer: "bridge" },
  { name: "L1EDSD", layer: "bridge" },
  { name: "L1EDMBurnLedger", layer: "bridge" },
  // TradeSettlement's market module, created by its constructor and run only by DELEGATECALL from
  // it (`marketModule()`): what the module emits or reverts with appears at the TradeSettlement
  // address. Its events and custom errors are therefore exported under TradeSettlement as well
  // (`delegatedBy`), so the explorer decodes them there; the module's two own errors
  // (NotWholeCents of CentMath, OnlyDelegateCall) are not in TradeSettlement's ABI. Listed last (as the SDK
  // does, test/sdk/gen-abis.js), after TradeSettlement, so that what both declare keeps
  // TradeSettlement first and the order of the other entries is unchanged.
  { name: "TradeSettlementMarket", layer: "settlement", delegatedBy: "TradeSettlement" },
];

// The members of the OP Stack predeploys the explorer decodes: what the L2StandardBridge emits
// and is called with when an ERC-20 crosses (EDSD is escrowed in it, L2EDM is minted and burned
// by it), the escrow counter `deposits`, and the messages those crossings and the PoV exporter
// send. Copied from optimism/packages/contracts-bedrock/src (the checkout the devnet runs):
//   universal/StandardBridge.sol, L2/L2StandardBridge.sol, universal/CrossDomainMessenger.sol,
//   L2/L2ToL1MessagePasser.sol. Parameter names are the sources' without the leading underscore.
// Nothing else of these contracts is exported: a log or call that is not listed stays raw.
const OP_STACK = [
  {
    name: "L2StandardBridge",
    layer: "bridge",
    predeploy: "0x4200000000000000000000000000000000000010",
    source: "optimism/packages/contracts-bedrock/src/L2/L2StandardBridge.sol",
    abi: [
      "event ERC20BridgeInitiated(address indexed localToken, address indexed remoteToken, address indexed from, address to, uint256 amount, bytes extraData)",
      "event ERC20BridgeFinalized(address indexed localToken, address indexed remoteToken, address indexed from, address to, uint256 amount, bytes extraData)",
      // Legacy events the L2 bridge emits beside the two above, for the same crossing.
      "event WithdrawalInitiated(address indexed l1Token, address indexed l2Token, address indexed from, address to, uint256 amount, bytes extraData)",
      "event DepositFinalized(address indexed l1Token, address indexed l2Token, address indexed from, address to, uint256 amount, bytes extraData)",
      // ETH crossing the same bridge (deposits of gas money land here too).
      "event ETHBridgeInitiated(address indexed from, address indexed to, uint256 amount, bytes extraData)",
      "event ETHBridgeFinalized(address indexed from, address indexed to, uint256 amount, bytes extraData)",
      "function bridgeERC20(address localToken, address remoteToken, uint256 amount, uint32 minGasLimit, bytes extraData)",
      "function bridgeERC20To(address localToken, address remoteToken, address to, uint256 amount, uint32 minGasLimit, bytes extraData)",
      "function bridgeETH(uint32 minGasLimit, bytes extraData) payable",
      "function bridgeETHTo(address to, uint32 minGasLimit, bytes extraData) payable",
      "function withdraw(address l2Token, uint256 amount, uint32 minGasLimit, bytes extraData) payable",
      "function withdrawTo(address l2Token, address to, uint256 amount, uint32 minGasLimit, bytes extraData) payable",
      "function deposits(address localToken, address remoteToken) view returns (uint256)",
    ],
  },
  {
    name: "L2CrossDomainMessenger",
    layer: "bridge",
    predeploy: "0x4200000000000000000000000000000000000007",
    source: "optimism/packages/contracts-bedrock/src/universal/CrossDomainMessenger.sol",
    abi: [
      "event SentMessage(address indexed target, address sender, bytes message, uint256 messageNonce, uint256 gasLimit)",
      "event SentMessageExtension1(address indexed sender, uint256 value)",
      "event RelayedMessage(bytes32 indexed msgHash)",
      "event FailedRelayedMessage(bytes32 indexed msgHash)",
      "function relayMessage(uint256 nonce, address sender, address target, uint256 value, uint256 minGasLimit, bytes message) payable",
      "function sendMessage(address target, bytes message, uint32 minGasLimit) payable",
    ],
  },
  {
    name: "L2ToL1MessagePasser",
    layer: "bridge",
    predeploy: "0x4200000000000000000000000000000000000016",
    source: "optimism/packages/contracts-bedrock/src/L2/L2ToL1MessagePasser.sol",
    abi: [
      "event MessagePassed(uint256 indexed nonce, address indexed sender, address indexed target, uint256 value, uint256 gasLimit, bytes data, bytes32 withdrawalHash)",
      "event WithdrawerBalanceBurnt(uint256 indexed amount)",
      "function initiateWithdrawal(address target, uint256 gasLimit, bytes data) payable",
      "function burn()",
    ],
  },
];

const BEGIN = "=====EDMA-ABI-BEGIN=====";
const END = "=====EDMA-ABI-END=====";

function canonicalType(input) {
  if (!input.type.startsWith("tuple")) return input.type;
  const inner = (input.components || []).map(canonicalType).join(",");
  return `tuple(${inner})${input.type.slice("tuple".length)}`;
}

function describe(input, withIndexed) {
  const out = { name: input.name || "", type: canonicalType(input) };
  if (withIndexed) out.indexed = Boolean(input.indexed);
  const enumMatch = /^enum (?:\w+\.)?(\w+)/.exec(input.internalType || "");
  if (enumMatch) out.enum = enumMatch[1];
  if (input.components) out.components = input.components.map(c => describe(c, false));
  return out;
}

function add(table, key, contract, entry) {
  if (!table[key]) table[key] = { ...entry, contracts: [] };
  const existing = table[key];
  if (!existing.contracts.includes(contract)) existing.contracts.push(contract);
  if (JSON.stringify(existing.inputs) !== JSON.stringify(entry.inputs)) {
    existing.byContract = { ...existing.byContract, [contract]: entry.inputs };
  }
  if (entry.outputs && JSON.stringify(existing.outputs) !== JSON.stringify(entry.outputs)) {
    existing.outputsByContract = { ...existing.outputsByContract, [contract]: entry.outputs };
  }
}

/** Names of the enums an input (or any of its tuple fields) is declared as. */
function collectEnums(inputs, into) {
  for (const input of inputs || []) {
    if (input.enum) into.add(input.enum);
    collectEnums(input.components, into);
  }
}

/**
 * Every `enum` definition in a compiler AST: name → the distinct member lists declared under that
 * name (JSON strings). Two enums of one name are only an error when an exported ABI uses the name
 * (checked in buildAbiTables): the build also holds test mocks under src/settlement/test (two
 * reentrancy mocks each declare their own `Mode`), which are not exported.
 */
function enumsOfAst(node, into) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) enumsOfAst(child, into);
    return;
  }
  if (node.nodeType === "EnumDefinition") {
    if (!into.has(node.name)) into.set(node.name, new Set());
    into.get(node.name).add(JSON.stringify(node.members.map(m => m.name)));
    return;
  }
  if (Array.isArray(node.nodes)) enumsOfAst(node.nodes, into);
}

/**
 * Add every function, event and error of a JSON ABI to the tables, under `contract`.
 * `kinds` limits it to some item types ("function", "event", "error"); default all three.
 */
function addAbi(out, contract, abi, kinds = ["function", "event", "error"]) {
  for (const item of abi) {
    if (!kinds.includes(item.type)) continue;
    if (item.type === "function") {
      const f = hre.ethers.FunctionFragment.from(item);
      add(out.functions, f.selector, contract, {
        name: f.name,
        sig: f.format("sighash"),
        view: item.stateMutability === "view" || item.stateMutability === "pure",
        inputs: item.inputs.map(i => describe(i, false)),
        outputs: (item.outputs || []).map(i => describe(i, false)),
      });
    } else if (item.type === "event") {
      const e = hre.ethers.EventFragment.from(item);
      add(out.events, e.topicHash, contract, {
        name: e.name,
        sig: e.format("sighash"),
        inputs: item.inputs.map(i => describe(i, true)),
      });
    } else if (item.type === "error") {
      const e = hre.ethers.ErrorFragment.from(item);
      add(out.errors, e.selector, contract, {
        name: e.name,
        sig: e.format("sighash"),
        inputs: item.inputs.map(i => describe(i, false)),
      });
    }
  }
}

/** The ABI tables of every contract in CONTRACTS and OP_STACK (the object written as abi.json). */
async function buildAbiTables() {
  const out = { contracts: {}, functions: {}, events: {}, errors: {}, enums: {} };
  const declaredEnums = new Map();
  const seenBuildInfo = new Set();
  for (const { name: contract, layer, artifacts, optional, delegatedBy } of CONTRACTS) {
    out.contracts[contract] = delegatedBy ? { layer, delegatedBy, artifacts: [] } : { layer, artifacts: [] };
    for (const artifactName of artifacts || [contract]) {
      if (optional && !(await hre.artifacts.artifactExists(artifactName))) continue;
      const artifact = await hre.artifacts.readArtifact(artifactName);
      out.contracts[contract].artifacts.push({ name: artifact.contractName, source: artifact.sourceName });
      const buildInfo = await hre.artifacts.getBuildInfo(`${artifact.sourceName}:${artifact.contractName}`);
      if (buildInfo && !seenBuildInfo.has(buildInfo.id)) {
        seenBuildInfo.add(buildInfo.id);
        for (const source of Object.values(buildInfo.output.sources)) enumsOfAst(source.ast, declaredEnums);
      }
      // A module run by DELEGATECALL emits and reverts at the address of the contract that runs it:
      // its events and errors are added under that contract first, so it is named first in each.
      if (delegatedBy) {
        if (!out.contracts[delegatedBy]) throw new Error(`${contract}: delegatedBy ${delegatedBy} must be listed before it`);
        addAbi(out, delegatedBy, artifact.abi, ["event", "error"]);
      }
      addAbi(out, contract, artifact.abi);
    }
    if (out.contracts[contract].artifacts.length === 0) {
      throw new Error(`no artifact found for ${contract} (looked for ${(artifacts || [contract]).join(", ")})`);
    }
  }

  for (const { name, layer, predeploy, source, abi } of OP_STACK) {
    out.contracts[name] = { layer, predeploy, artifacts: [{ name, source }] };
    addAbi(out, name, JSON.parse(new hre.ethers.Interface(abi).formatJson()));
  }

  const usedEnums = new Set();
  for (const table of [out.functions, out.events, out.errors]) {
    for (const entry of Object.values(table)) {
      collectEnums(entry.inputs, usedEnums);
      collectEnums(entry.outputs, usedEnums);
      for (const inputs of Object.values(entry.byContract || {})) collectEnums(inputs, usedEnums);
      for (const outputs of Object.values(entry.outputsByContract || {})) collectEnums(outputs, usedEnums);
    }
  }
  for (const name of [...usedEnums].sort()) {
    if (!declaredEnums.has(name)) throw new Error(`enum ${name} is used in an ABI but its definition was not found`);
    const variants = [...declaredEnums.get(name)];
    if (variants.length > 1) throw new Error(`two enums are named ${name} and their members differ`);
    out.enums[name] = JSON.parse(variants[0]);
  }
  return out;
}

async function main() {
  const out = await buildAbiTables();
  console.log(BEGIN);
  console.log(JSON.stringify(out));
  console.log(END);
}

module.exports = { CONTRACTS, OP_STACK, buildAbiTables, BEGIN, END };

// `hardhat run script/export-abi.js` runs this file as the main module; a test only requires it.
if (require.main === module) {
  main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
