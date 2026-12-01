#!/usr/bin/env node
// Standard JSON inputs for verifying the EDMA contracts on Blockscout, from a Hardhat build.
//
//   node make-inputs.js --build-info <artifacts/build-info dir> --deployments <deployments.json> --out <dir>
//
// For every contract of deployments.json on this chain (`contracts`, plus `bridge.L2EDM`) it finds
// the Hardhat build-info whose output contains that contract, and writes <out>/<Name>.json:
//   { name, address, contractName: "src/…/X.sol:X", compilerVersion: "v0.8.24+commit.…",
//     input: <the solc standard JSON input, exactly as Hardhat compiled it> }
// plus <out>/index.json listing them. The input is the build's whole standard JSON (all sources
// of that compilation, optimizer and viaIR settings as compiled), which is what Blockscout's
// "standard-input" verification expects. Constructor arguments are not needed: Blockscout reads
// them from the creation transaction (autodetect). Plain Node 22, no dependencies.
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

function main() {
  const dir = arg('build-info');
  const deployments = JSON.parse(fs.readFileSync(arg('deployments'), 'utf8'));
  const out = arg('out');
  fs.mkdirSync(out, { recursive: true });
  const builds = fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
  if (!builds.length) throw new Error(`no build-info in ${dir}`);
  const wanted = Object.entries(deployments.contracts || {}).map(([name, v]) => [name, typeof v === 'string' ? v : v?.address]);
  const l2Edm = deployments?.bridge?.L2EDM;
  if (l2Edm && !wanted.some(([, a]) => a && a.toLowerCase() === l2Edm.toLowerCase())) wanted.push(['L2EDM', l2Edm]);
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
    const entry = {
      name,
      address,
      contractName: `${found.source}:${contract}`,
      compilerVersion: `v${found.b.solcLongVersion}`,
      input: found.b.input,
    };
    fs.writeFileSync(path.join(out, `${name}.json`), JSON.stringify(entry));
    index.push({ name, address, contractName: entry.contractName, compilerVersion: entry.compilerVersion, file: `${name}.json`, sources: Object.keys(found.b.input.sources).length });
    console.error(`  ✓ ${name.padEnd(18)} ${address} ${entry.contractName} (${entry.compilerVersion}, ${Object.keys(found.b.input.sources).length} sources, viaIR ${found.b.input.settings?.viaIR === true})`);
  }
  fs.writeFileSync(path.join(out, 'index.json'), `${JSON.stringify(index, null, 2)}\n`);
  if (index.some(e => e.error)) process.exit(1);
}

try {
  main();
} catch (e) {
  console.error(e.message);
  process.exit(2);
}
