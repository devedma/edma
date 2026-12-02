// node --test: scripts/to-explorer-deployments.js (rehearsal address files → explorer deployments.json).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { convert } = require('../scripts/to-explorer-deployments.js');

const A = n => '0x' + n.toString(16).padStart(40, '0');
const addresses = () => ({
  chainId: 7410,
  contracts: { PoVGate: A(1), EDSD: A(2), EDM: A(3), BurnReserve: A(4) },
  burn: { edm: A(3), edmKind: 'given', sink: A(5) },
  export: { l2Messenger: '0x4200000000000000000000000000000000000007', l1: { chainId: 7409, messenger: A(0x11), PoVMirror: A(0x12) } },
  bridge: null,
});
const bridge = () => ({
  edm: {
    l1ChainId: 7409, l2ChainId: 7410,
    l2Edm: { address: A(3), name: 'EDM', symbol: 'EDM' },
    ledger: { address: A(0x13) },
    l1Edm: { address: A(0x14), standIn: true, hasBurnSelector: false },
    l1Bridge: A(0x15), l2Bridge: '0x4200000000000000000000000000000000000010',
    l1Messenger: A(0x11), l2Messenger: '0x4200000000000000000000000000000000000007',
  },
  l1Edsd: { l1ChainId: 7409, l2ChainId: 7410, address: A(0x16), remoteToken: A(2), name: 'USD Verified (bridged)', symbol: 'USDvf', l1Bridge: A(0x15) },
});

test('adds the bridge section in bridgeSection shape and marks EDM as L2EDM', () => {
  const out = convert(addresses(), bridge(), null);
  assert.equal(out.bridge.L1EDSD, A(0x16));
  assert.equal(out.bridge.L2EDM, A(3));
  assert.equal(out.bridge.L1EDM, A(0x14));
  assert.equal(out.bridge.L1EDMBurnLedger, A(0x13));
  assert.equal(out.bridge.l1ChainId, 7409);
  assert.equal(out.bridge.edsd.l2Token, A(2));
  assert.equal(out.bridge.edm.l1TokenIsStandIn, true);
  assert.equal(out.burn.edmKind, 'L2EDM');
  // everything else unchanged
  assert.deepEqual(out.contracts, addresses().contracts);
  assert.deepEqual(out.export, addresses().export);
});

test('keeps an existing bridge section; no bridge file: no section', () => {
  const withSection = { ...addresses(), bridge: { L1EDSD: A(0x99), L2EDM: A(3) } };
  assert.equal(convert(withSection, bridge(), null).bridge.L1EDSD, A(0x99));
  const none = convert(addresses(), null, null);
  assert.equal('bridge' in none, false);
  assert.equal(none.burn.edmKind, 'given');
});

test('refuses an L1EDSD paired with another EDSD, a bridge of another chain, and malformed input', () => {
  const b = bridge();
  b.l1Edsd.remoteToken = A(0xbad);
  assert.throws(() => convert(addresses(), b, null), /remoteToken/);
  const c = bridge();
  c.edm.l2ChainId = 741;
  c.l1Edsd.l2ChainId = 741;
  assert.throws(() => convert(addresses(), c, null), /chain 741/);
  assert.throws(() => convert(null, null, null), /not a JSON object/);
  assert.throws(() => convert({ contracts: {} }, null, null), /no chainId/);
});
