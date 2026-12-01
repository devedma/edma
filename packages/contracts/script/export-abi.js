// Export the ABI tables the block explorer decodes with (edma-explorer/frontend/src/lib/abi.json).
//
// Regenerate (from the edma-contracts repository root; Hardhat runs in a container, so the
// JSON comes out on stdout between two marker lines):
//
//   scripts/docker-hardhat.sh --only "src script/export-abi.js" -- run script/export-abi.js \
//     | sed -n '/^=====EDMA-ABI-BEGIN=====$/,/^=====EDMA-ABI-END=====$/p' | sed '1d;$d' \
//     > ../edma-explorer/frontend/src/lib/abi.json
//
// Output: { contracts: { <Contract>: { layer, artifacts: [{ name, source }] } },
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

/** Every `enum` definition in a compiler AST: name → member names. */
function enumsOfAst(node, into) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) enumsOfAst(child, into);
    return;
  }
  if (node.nodeType === "EnumDefinition") {
    const members = node.members.map(m => m.name);
    const known = into.get(node.name);
    if (known && JSON.stringify(known) !== JSON.stringify(members)) {
      throw new Error(`two enums are named ${node.name} and their members differ`);
    }
    into.set(node.name, members);
    return;
  }
  if (Array.isArray(node.nodes)) enumsOfAst(node.nodes, into);
}

async function main() {
  const out = { contracts: {}, functions: {}, events: {}, errors: {}, enums: {} };
  const declaredEnums = new Map();
  const seenBuildInfo = new Set();
  for (const { name: contract, layer, artifacts, optional } of CONTRACTS) {
    out.contracts[contract] = { layer, artifacts: [] };
    for (const artifactName of artifacts || [contract]) {
      if (optional && !(await hre.artifacts.artifactExists(artifactName))) continue;
      const artifact = await hre.artifacts.readArtifact(artifactName);
      out.contracts[contract].artifacts.push({ name: artifact.contractName, source: artifact.sourceName });
      const buildInfo = await hre.artifacts.getBuildInfo(`${artifact.sourceName}:${artifact.contractName}`);
      if (buildInfo && !seenBuildInfo.has(buildInfo.id)) {
        seenBuildInfo.add(buildInfo.id);
        for (const source of Object.values(buildInfo.output.sources)) enumsOfAst(source.ast, declaredEnums);
      }
      for (const item of artifact.abi) {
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
    if (out.contracts[contract].artifacts.length === 0) {
      throw new Error(`no artifact found for ${contract} (looked for ${(artifacts || [contract]).join(", ")})`);
    }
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
    out.enums[name] = declaredEnums.get(name);
  }

  console.log(BEGIN);
  console.log(JSON.stringify(out));
  console.log(END);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
