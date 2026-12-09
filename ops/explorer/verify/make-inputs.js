#!/usr/bin/env node
// Standard JSON inputs for verifying the EDMA contracts on Blockscout, from a Hardhat build.
//
//   node make-inputs.js --build-info <artifacts/build-info dir> --deployments <deployments.json> --out <dir>
//
// For every contract of deployments.json on this chain (`contracts`, plus `bridge.L2EDM` and the
// market module `market.module`, TradeSettlementMarket) it finds
// the Hardhat build-info whose output contains that contract, and writes <out>/<Name>.json:
//   { name, address, contractName: "src/…/X.sol:X", compilerVersion: "v0.8.24+commit.…",
//     input: <solc standard JSON input> }
// plus <out>/index.json listing them.
//
// The input keeps the build's settings exactly (optimizer, viaIR, evmVersion, remappings,
// libraries, metadata) but only the sources the contract's file imports, transitively (read from
// the build's ASTs: ImportDirective.absolutePath). The bytecode and its metadata hash depend only on
// that closure, so the result is identical; what changes is that the verifier compiles ~a dozen
// files instead of the whole build (viaIR under amd64 emulation: minutes and > 1 GiB per contract
// otherwise), and Blockscout stores and shows only the contract's own sources instead of all 85
// files of the repository as "additional sources" of every contract (README §7).
// Constructor arguments are not needed: Blockscout reads them from the creation transaction
// (autodetect). Plain Node 22, no dependencies.
'use strict';
const fs = require('node:fs');
const path = require('node:path');

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0 || !process.argv[i + 1]) throw new Error(`--${name} is required`);
  return process.argv[i + 1];
}

/** Solidity contract name of a deployment entry (the deployment calls the L2EDM token "EDM"). */
function solidityName(name, deployments) {
  if (name === 'EDM') {
    const l2Edm = deployments?.bridge?.L2EDM || deployments?.bridge?.edm?.l2Token;
    if (deployments?.burn?.edmKind === 'L2EDM' || (l2Edm && deployments?.contracts?.EDM && l2Edm.toLowerCase() === String(deployments.contracts.EDM).toLowerCase())) return 'L2EDM';
    return 'MockBridgedEDM';
  }
  return name;
}

/**
 * The contracts of a deployment file to verify, as [name, address]: every entry of `contracts`,
 * `bridge.L2EDM` unless already listed, and TradeSettlement's market module (`market.module`,
 * TradeSettlementMarket, created by TradeSettlement's constructor) unless already listed.
 */
function wantedContracts(deployments) {
  const wanted = Object.entries(deployments?.contracts || {}).map(([name, v]) => [name, typeof v === 'string' ? v : v?.address]);
  const listed = a => wanted.some(([, w]) => w && w.toLowerCase() === a.toLowerCase());
  const l2Edm = deployments?.bridge?.L2EDM;
  if (typeof l2Edm === 'string' && !listed(l2Edm)) wanted.push(['L2EDM', l2Edm]);
  const module = deployments?.market?.module;
  if (typeof module === 'string' && /^0x[0-9a-fA-F]{40}$/.test(module) && !listed(module)) wanted.push(['TradeSettlementMarket', module]);
  return wanted;
}

/** Source names `source` imports, transitively (itself included), from the build output's ASTs. */
function importClosure(build, source) {
  const asts = build.output?.sources || {};
  const seen = new Set();
  const todo = [source];
  while (todo.length) {
    const s = todo.pop();
    if (seen.has(s)) continue;
    const ast = asts[s]?.ast;
    if (!ast) throw new Error(`no AST for ${s} in the build output (outputSelection must include "ast")`);
    if (!build.input?.sources?.[s]) throw new Error(`${s} is imported but not in the build input`);
    seen.add(s);
    for (const n of ast.nodes || []) {
      if (n.nodeType === 'ImportDirective') {
        if (!n.absolutePath) throw new Error(`import without absolutePath in ${s}`);
        todo.push(n.absolutePath);
      }
    }
  }
  return [...seen].sort();
}

/** The build's standard JSON input restricted to the import closure of `source`, settings unchanged. */
function prunedInput(build, source) {
  const keep = importClosure(build, source);
  const sources = {};
  for (const s of keep) sources[s] = build.input.sources[s];
  return { ...build.input, sources };
}

function main() {
  const dir = arg('build-info');
  const deployments = JSON.parse(fs.readFileSync(arg('deployments'), 'utf8'));
  const out = arg('out');
  fs.mkdirSync(out, { recursive: true });
  const builds = fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
  if (!builds.length) throw new Error(`no build-info in ${dir}`);
  const wanted = wantedContracts(deployments);
  const index = [];
  for (const [name, address] of wanted) {
    const contract = solidityName(name, deployments);
    let found = null;
    for (const b of builds) {
      for (const [source, contracts] of Object.entries(b.output?.contracts || {})) {
        if (contracts[contract] && source.startsWith('src/')) found = { b, source };
      }
    }
    if (!found) {
      console.error(`  ✗ ${name}: no contract ${contract} under src/ in the build`);
      index.push({ name, address, error: `not found: ${contract}` });
      continue;
    }
    const input = prunedInput(found.b, found.source);
    const n = Object.keys(input.sources).length;
    const entry = {
      name,
      address,
      contractName: `${found.source}:${contract}`,
      compilerVersion: `v${found.b.solcLongVersion}`,
      input,
    };
    fs.writeFileSync(path.join(out, `${name}.json`), JSON.stringify(entry));
    index.push({ name, address, contractName: entry.contractName, compilerVersion: entry.compilerVersion, file: `${name}.json`, sources: n, buildSources: Object.keys(found.b.input.sources).length });
    console.error(`  ✓ ${name.padEnd(18)} ${address} ${entry.contractName} (${entry.compilerVersion}, ${n} of ${Object.keys(found.b.input.sources).length} sources, viaIR ${input.settings?.viaIR === true})`);
  }
  fs.writeFileSync(path.join(out, 'index.json'), `${JSON.stringify(index, null, 2)}\n`);
  if (index.some(e => e.error)) process.exit(1);
}

module.exports = { solidityName, wantedContracts, importClosure, prunedInput };

if (require.main === module) {
  try {
    main();
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
}
