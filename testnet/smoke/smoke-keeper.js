// Step 7 G/J — what the revocation keeper (script/keeper, running as its own container, started by
// scripts/07-smoke.sh) must deliver to L1 with NO manual step:
//   G. the 16-attestor record (smoke-max.js) is revoked on L2 by its application owner; the keeper
//      exports the status and proves / finalizes it: PoVMirror.storedStatusOf turns REVOKED;
//   J. the buyback of smoke-bridge.js burned EDM: the keeper calls L2EDM.reportBurned and carries
//      the report: L1EDMBurnLedger.burnedOnL2 reaches L2EDM.totalBurned.
// This script only revokes and watches; it sends nothing else. Writes /run/smoke/keeper.json.
const { ethers, context, send, waitFor, readJson, writeJson } = require("./lib");

const GATE = ["function revoke(bytes32 recordId, string reason)", "function getRecord(bytes32) view returns ((bytes32,bytes32,bytes32,bytes32,bytes32,bytes32,bytes32,bytes32,address,uint64,uint8))"];
const MIRROR = ["function storedStatusOf(bytes32) view returns (uint8)", "function statusOf(bytes32) view returns (uint8)", "function isKnown(bytes32) view returns (bool)"];
const L2EDM = ["function totalBurned() view returns (uint256)", "function lastReportedBurned() view returns (uint256)"];
const LEDGER = ["function burnedOnL2() view returns (uint256)"];
const REVOKED = 2n;

async function main() {
  const c = await context();
  const d = readJson("/run/edma/addresses.json");
  const b = readJson("/run/edma/bridge-addresses.json");
  const max = readJson("/run/smoke/max.json");
  const timeout = Number(process.env.EDMA_KEEPER_WAIT_SECONDS || 900);
  const out = {};
  const mirror = new ethers.Contract(d.export.mirror, MIRROR, c.l1);
  if (!(await mirror.isKnown(max.recordId))) throw new Error("the 16-attestor record is not on L1: relay it first");

  console.log(`[G] Revoke record ${max.recordId} on L2 (application owner TEST_USER); the keeper must carry it`);
  const gate = new ethers.Contract(d.contracts.PoVGate, GATE, c.wallet("TEST_USER", c.l2));
  const r = await send("PoVGate.revoke", gate.revoke(max.recordId, "rehearsal: revocation carried by the keeper"));
  const t = Date.now();
  await waitFor("PoVMirror.storedStatusOf = REVOKED on L1 (delivered by the keeper)", async () => (await mirror.storedStatusOf(max.recordId)) === REVOKED, { timeout, every: 3 });
  out.revocation = { recordId: max.recordId, l2Tx: r.hash, l2Block: r.blockNumber, secondsToL1: Math.round((Date.now() - t) / 1000) };
  console.log(`     ✓ REVOKED on L1 ${out.revocation.secondsToL1} s after the L2 revocation, with no manual step`);

  console.log("[J] The EDM burn report: L1EDMBurnLedger.burnedOnL2 must reach L2EDM.totalBurned");
  const l2Edm = new ethers.Contract(b.edm.l2Edm.address, L2EDM, c.l2);
  const ledger = new ethers.Contract(b.edm.ledger.address, LEDGER, c.l1);
  const total = await l2Edm.totalBurned();
  const t2 = Date.now();
  await waitFor(`burnedOnL2 = ${ethers.formatUnits(total, 18)} EDM on L1`, async () => (await ledger.burnedOnL2()) >= total, { timeout, every: 3 });
  out.burnReport = { totalBurned: total, lastReportedBurned: await l2Edm.lastReportedBurned(), burnedOnL2: await ledger.burnedOnL2(), secondsWaited: Math.round((Date.now() - t2) / 1000) };
  console.log(`     ✓ ledger burnedOnL2 ${ethers.formatUnits(out.burnReport.burnedOnL2, 18)} EDM`);
  writeJson("/run/smoke/keeper.json", out);
}

main().catch((e) => { console.error(`\n✗ keeper smoke failed: ${e.message}`); process.exit(1); });
