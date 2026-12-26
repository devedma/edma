// node --test: verify/make-inputs.js (Blockscout standard JSON inputs from a Hardhat build).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { solidityName, wantedContracts, importClosure, prunedInput } = require('../verify/make-inputs.js');

const imp = p => ({ nodeType: 'ImportDirective', absolutePath: p });
const ast = (...imports) => ({ ast: { nodeType: 'SourceUnit', nodes: [{ nodeType: 'PragmaDirective' }, ...imports] } });
// A: imports B and an OZ file; B imports the OZ file too (diamond) and C; D and E are unrelated.
const build = () => ({
  solcLongVersion: '0.8.24+commit.e11b9ed9',
  input: {
    language: 'Solidity',
    sources: {
      'src/A.sol': { content: 'A' }, 'src/B.sol': { content: 'B' }, 'src/lib/C.sol': { content: 'C' },
      '@openzeppelin/contracts/access/AccessControl.sol': { content: 'OZ' },
      'src/D.sol': { content: 'D' }, 'src/E.sol': { content: 'E' },
    },
    settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: 'cancun', outputSelection: { '*': { '*': ['abi'], '': ['ast'] } } },
  },
  output: {
    sources: {
      'src/A.sol': ast(imp('src/B.sol'), imp('@openzeppelin/contracts/access/AccessControl.sol')),
      'src/B.sol': ast(imp('@openzeppelin/contracts/access/AccessControl.sol'), imp('src/lib/C.sol')),
      'src/lib/C.sol': ast(),
      '@openzeppelin/contracts/access/AccessControl.sol': ast(),
      'src/D.sol': ast(imp('src/E.sol')),
      'src/E.sol': ast(),
    },
    contracts: { 'src/A.sol': { A: {} } },
  },
});

test('import closure: transitive, diamond-safe, excludes unrelated files', () => {
  assert.deepEqual(importClosure(build(), 'src/A.sol'),
    ['@openzeppelin/contracts/access/AccessControl.sol', 'src/A.sol', 'src/B.sol', 'src/lib/C.sol']);
  assert.deepEqual(importClosure(build(), 'src/lib/C.sol'), ['src/lib/C.sol']);
});

test('pruned input keeps every setting (viaIR, optimizer, evmVersion) and the source contents unchanged', () => {
  const b = build();
  const p = prunedInput(b, 'src/A.sol');
  assert.deepEqual(p.settings, b.input.settings);
  assert.equal(p.language, 'Solidity');
  assert.deepEqual(Object.keys(p.sources).sort(), importClosure(b, 'src/A.sol'));
  for (const s of Object.keys(p.sources)) assert.equal(p.sources[s], b.input.sources[s]);
  assert.equal(Object.keys(b.input.sources).length, 6, 'the build itself is not modified');
});

test('a build without ASTs or with an import missing from the input is refused (no silent partial input)', () => {
  const noAst = build(); delete noAst.output.sources['src/B.sol'];
  assert.throws(() => importClosure(noAst, 'src/A.sol'), /no AST for src\/B.sol/);
  const missing = build(); delete missing.input.sources['src/lib/C.sol'];
  assert.throws(() => importClosure(missing, 'src/A.sol'), /src\/lib\/C.sol is imported but not in the build input/);
});

test('EDM of a deployment maps to L2EDM when it is the bridge token, else MockBridgedEDM', () => {
  const A = '0x00000000000000000000000000000000000000aa';
  assert.equal(solidityName('EDM', { contracts: { EDM: A }, bridge: { L2EDM: A.toUpperCase().replace('0X', '0x') } }), 'L2EDM');
  assert.equal(solidityName('EDM', { contracts: { EDM: A } }), 'MockBridgedEDM');
  assert.equal(solidityName('PoVGate', {}), 'PoVGate');
});

test('the contracts to verify: every listed contract, L2EDM once, and the market module of TradeSettlement', () => {
  const A = '0x00000000000000000000000000000000000000aa';
  const T = '0x00000000000000000000000000000000000000bb';
  const M = '0x00000000000000000000000000000000000000cc';
  const L = '0x00000000000000000000000000000000000000dd';
  assert.deepEqual(wantedContracts({ contracts: { EDM: A, TradeSettlement: { address: T } }, bridge: { L2EDM: A }, market: { module: M } }),
    [['EDM', A], ['TradeSettlement', T], ['TradeSettlementMarket', M]]);
  assert.deepEqual(wantedContracts({ contracts: { TradeSettlement: T }, bridge: { L2EDM: L } }),
    [['TradeSettlement', T], ['L2EDM', L]], 'no market section (a deployment before market orders): no module');
  assert.deepEqual(wantedContracts({ contracts: { TradeSettlement: T }, market: { module: 'not an address' } }), [['TradeSettlement', T]]);
  assert.deepEqual(wantedContracts({ contracts: { TradeSettlementMarket: M }, market: { module: M.toUpperCase().replace('0X', '0x') } }),
    [['TradeSettlementMarket', M]], 'listed already: not twice');
  assert.equal(solidityName('TradeSettlementMarket', {}), 'TradeSettlementMarket');
});
