#!/usr/bin/env node
// Convert the address files of a testnet deployment into the explorer's deployments.json.
//
// The main deploy script (script/Deploy.s.js) writes addresses.json; on chain 7410 the bridge
// tokens are deployed by separate scripts (script/bridge/deploy-edm.js, deploy-l1-edsd.js) whose
// output, bridge-addresses.json, the main file does not carry (`bridge: null`, `burn.edmKind`
// "given"). The explorer reads the bridge layer from a `bridge` section in the shape of
// script/lib/bridge.js `bridgeSection` (README of edma-explorer, "What deployments.json must
// contain"). This adds exactly that section and marks the EDM token as an L2EDM; everything else
// is copied unchanged.
//
//   node to-explorer-deployments.js --addresses <addresses.json> [--bridge <bridge-addresses.json>]
//        [--l1 <op-deployer l1.json>] [--out <deployments.json>]
//
// Rehearsal: the files are testnet/.run/edma/{addresses,bridge-addresses}.json and
// testnet/.run/config/l1.json (scripts/rehearsal-setup.sh runs this in a node container).
// Plain Node 22, no dependencies. Exit 0 = written; 2 = an input is missing or inconsistent.

'use strict';
const fs = require('node:fs');

const isAddress = v => typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v);
const same = (a, b) => isAddress(a) && isAddress(b) && a.toLowerCase() === b.toLowerCase();

function fail(message) {
  const e = new Error(message);
  e.exitCode = 2;
  throw e;
}

/** The bridge section (bridgeSection's shape) from bridge-addresses.json and the deployment. */
function bridgeSectionFrom(addresses, bridge, l1) {
  const edm = bridge?.edm || null;
  const l1Edsd = bridge?.l1Edsd || null;
  if (!edm && !l1Edsd) return null;
  const edsd = addresses?.contracts?.EDSD;
  if (l1Edsd && edsd && l1Edsd.remoteToken && !same(l1Edsd.remoteToken, edsd)) {
    fail(`bridge-addresses.json: L1EDSD's remoteToken ${l1Edsd.remoteToken} is not the deployment's EDSD contract ${edsd}`);
  }
  const pick = (...values) => values.find(isAddress) || null;
  return {
    l1ChainId: edm?.l1ChainId ?? l1Edsd?.l1ChainId ?? addresses?.export?.l1?.chainId ?? null,
    l2ChainId: edm?.l2ChainId ?? l1Edsd?.l2ChainId ?? addresses?.chainId ?? null,
    l1StandardBridge: pick(edm?.l1Bridge, l1Edsd?.l1Bridge, l1?.L1StandardBridgeProxy),
    l2StandardBridge: pick(edm?.l2Bridge, l1Edsd?.l2Bridge, '0x4200000000000000000000000000000000000010'),
    l1Messenger: pick(edm?.l1Messenger, addresses?.export?.l1?.messenger, l1?.L1CrossDomainMessengerProxy),
    l2Messenger: pick(edm?.l2Messenger, addresses?.export?.l2Messenger, '0x4200000000000000000000000000000000000007'),
    L1EDSD: pick(l1Edsd?.address),
    L1EDM: pick(edm?.l1Edm?.address),
    L2EDM: pick(edm?.l2Edm?.address),
    L1EDMBurnLedger: pick(edm?.ledger?.address),
    edsd: l1Edsd ? {
      l2Token: pick(edsd, l1Edsd.remoteToken),
      l1Token: l1Edsd.address,
      name: l1Edsd.name ?? null,
      symbol: l1Edsd.symbol ?? null,
      decimals: 6,
      admin: l1Edsd.admin ?? null,
      pendingAdmin: l1Edsd.pendingAdmin ?? null,
      adminDelay: l1Edsd.adminDelay ?? null,
      guardian: l1Edsd.guardian ?? null,
    } : null,
    edm: edm ? {
      l1Token: pick(edm.l1Edm?.address),
      l1TokenIsStandIn: edm.l1Edm?.standIn === true,
      l1TokenHasBurnSelector: edm.l1Edm?.hasBurnSelector ?? null,
      l2Token: pick(edm.l2Edm?.address),
      name: edm.l2Edm?.name ?? null,
      symbol: edm.l2Edm?.symbol ?? null,
      decimals: 18,
      ledger: pick(edm.ledger?.address),
    } : null,
    source: 'bridge-addresses.json (ops/explorer/scripts/to-explorer-deployments.js)',
  };
}

/** addresses.json (+ bridge-addresses.json, + l1.json) → the explorer's deployments.json. */
function convert(addresses, bridge, l1) {
  if (addresses == null || typeof addresses !== 'object' || Array.isArray(addresses)) fail('addresses.json: not a JSON object');
  if (!Number.isSafeInteger(addresses.chainId)) fail('addresses.json: no chainId');
  if (addresses.contracts == null || typeof addresses.contracts !== 'object') fail('addresses.json: no contracts');
  const out = JSON.parse(JSON.stringify(addresses));
  const existing = out.bridge && typeof out.bridge === 'object' ? out.bridge : null;
  const section = existing || bridgeSectionFrom(addresses, bridge, l1);
  if (section) out.bridge = section;
  else delete out.bridge;
  // BurnReserve's EDM is the L2EDM of the bridge section: say so (the deploy script wrote "given").
  if (out.burn && section?.L2EDM && same(out.burn.edm, section.L2EDM)) out.burn.edmKind = 'L2EDM';
  if (section?.l2ChainId != null && section.l2ChainId !== out.chainId) fail(`bridge section is for chain ${section.l2ChainId}, addresses.json for ${out.chainId}`);
  return out;
}

function main(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    if (!['--addresses', '--bridge', '--l1', '--out'].includes(key) || argv[i + 1] == null) fail(`usage: --addresses <file> [--bridge <file>] [--l1 <file>] [--out <file>] (got ${key})`);
    args[key.slice(2)] = argv[i + 1];
  }
  if (!args.addresses) fail('--addresses is required');
  const read = (file, what) => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      fail(`${what} ${file}: ${e.message}`);
    }
  };
  const out = convert(read(args.addresses, 'addresses'), args.bridge ? read(args.bridge, 'bridge') : null, args.l1 ? read(args.l1, 'l1') : null);
  const text = `${JSON.stringify(out, null, 2)}\n`;
  if (args.out) fs.writeFileSync(args.out, text);
  else process.stdout.write(text);
  const b = out.bridge;
  console.error(`deployments.json for chain ${out.chainId}: ${Object.keys(out.contracts).length} contracts; bridge: ${b ? `L1EDSD ${b.L1EDSD}, L2EDM ${b.L2EDM}, L1EDM ${b.L1EDM}, ledger ${b.L1EDMBurnLedger}` : 'none'}; EDM kind ${out.burn?.edmKind ?? '-'}`);
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exit(e.exitCode || 1);
  }
}

module.exports = { convert, bridgeSectionFrom };
