// Step 6 — the admin handover, accepted by the Safe after ADMIN_DELAY (H15 of the migration plan).
// The deploy script only STARTS the handover; until the Safe accepts, the deployer key is admin.
//   · shows that accepting before the delay is refused (simulated from the Safe's address);
//   · waits for the schedule of the five AccessControlDefaultAdminRules contracts;
//   · one Safe transaction (MultiSendCallOnly, signed by 2 of 3 owners) with the eight calls;
//   · reads everything back; writes the same batch as Safe Transaction Builder JSON.
const { ethers, context, waitFor, safeExec, txBuilderJson, readJson, writeJson, sleep, L2_CHAIN_ID } = require("./lib");

const AC = [
  "function acceptDefaultAdminTransfer()",
  "function defaultAdmin() view returns (address)",
  "function pendingDefaultAdmin() view returns (address newAdmin, uint48 schedule)",
  "function defaultAdminDelay() view returns (uint48)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
];
const REGISTRY = [
  "function acceptNetworkAdmin()",
  "function acceptApplication(bytes32 appId)",
  "function networkAdmin() view returns (address)",
  "function pendingNetworkAdmin() view returns (address)",
  "function applicationOwner(bytes32 appId) view returns (address)",
  "function pendingApplicationOwner(bytes32 appId) view returns (address)",
];
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

async function main() {
  const c = await context();
  const d = readJson("/run/edma/addresses.json");
  const safe = readJson("/run/edma/prereq.json").safe;
  if (!same(d.accounts.pendingAdmin, safe)) throw new Error(`the deployment's pending admin ${d.accounts.pendingAdmin} is not the Safe ${safe}`);
  const names = ["EDSD", "FeeRouter", "TradeSettlement", "BurnReserve", "EnergyApplication"];
  const ac = Object.fromEntries(names.map((n) => [n, new ethers.Contract(d.contracts[n], AC, c.l2)]));
  const registry = new ethers.Contract(d.contracts.PoVRegistry, REGISTRY, c.l2);
  const acI = new ethers.Interface(AC), regI = new ethers.Interface(REGISTRY);

  console.log(`[1] State before: deployer ${d.deployer} is still the admin of everything`);
  let latest = 0n;
  for (const n of names) {
    const [pending, schedule] = await ac[n].pendingDefaultAdmin();
    if (!same(await ac[n].defaultAdmin(), d.deployer) || !same(pending, safe)) throw new Error(`${n}: unexpected admin state`);
    if (schedule > latest) latest = schedule;
    console.log(`     ${n.padEnd(18)} admin = deployer, pending = Safe, acceptable from ${new Date(Number(schedule) * 1000).toISOString()} (delay ${await ac[n].defaultAdminDelay()} s)`);
  }

  const now = BigInt((await c.l2.getBlock("latest")).timestamp);
  if (now <= latest) {
    console.log("[2] Accepting before the delay has passed must be refused");
    let refused = false;
    try { await c.l2.call({ from: safe, to: d.contracts.EDSD, data: acI.encodeFunctionData("acceptDefaultAdminTransfer") }); }
    catch (e) { refused = true; console.log(`     ✓ refused: ${String(e.shortMessage || e.message).split("\n")[0]}`); }
    if (!refused) throw new Error("acceptDefaultAdminTransfer was NOT refused before the delay");
    console.log(`     waiting ${latest - now + 3n} s for the delay…`);
    await waitFor("the admin delay", async () => BigInt((await c.l2.getBlock("latest")).timestamp) > latest + 1n, { timeout: Number(latest - now) + 120, every: 2 });
  } else {
    console.log("[2] The delay has already passed (the early-acceptance refusal cannot be shown in this run)");
  }

  console.log("[3] One Safe transaction: 5 × acceptDefaultAdminTransfer, acceptNetworkAdmin, 2 × acceptApplication");
  const calls = [
    ...names.map((n) => ({ to: d.contracts[n], data: acI.encodeFunctionData("acceptDefaultAdminTransfer") })),
    { to: d.contracts.PoVRegistry, data: regI.encodeFunctionData("acceptNetworkAdmin") },
    { to: d.contracts.PoVRegistry, data: regI.encodeFunctionData("acceptApplication", [d.trade.appId]) },
    { to: d.contracts.PoVRegistry, data: regI.encodeFunctionData("acceptApplication", [d.energy.appId]) },
  ];
  writeJson("/run/edma/safe-handover.txbuilder.json", txBuilderJson("EDMA admin handover (accept)", L2_CHAIN_ID, safe, calls));
  const keys = require("./lib").readEnvFile("/secrets/keys.env");
  const signers = ["SAFE_OWNER_1", "SAFE_OWNER_2"].map((r) => new ethers.Wallet(keys[r]));
  const receipt = await safeExec("Safe.execTransaction(MultiSendCallOnly: 8 calls), signed by owners 1 and 2", safe, calls, signers, c.wallet("SAFE_OWNER_1", c.l2), L2_CHAIN_ID);

  console.log("[4] Read back");
  const DEFAULT_ADMIN_ROLE = ethers.ZeroHash;
  const checks = [];
  const check = (label, ok) => { checks.push({ label, ok }); console.log(`     ${ok ? "✓" : "✗"} ${label}`); };
  await sleep(500);
  for (const n of names) {
    check(`${n}.defaultAdmin == Safe`, same(await ac[n].defaultAdmin(), safe));
    check(`${n}: the deployer no longer holds DEFAULT_ADMIN_ROLE`, !(await ac[n].hasRole(DEFAULT_ADMIN_ROLE, d.deployer)));
  }
  check("PoVRegistry.networkAdmin == Safe", same(await registry.networkAdmin(), safe));
  check("trade application owner == Safe", same(await registry.applicationOwner(d.trade.appId), safe));
  check("energy application owner == Safe", same(await registry.applicationOwner(d.energy.appId), safe));
  const failed = checks.filter((x) => !x.ok);
  writeJson("/run/edma/handover.json", { safe, tx: receipt.hash, gasUsed: receipt.gasUsed, block: receipt.blockNumber, checks });
  if (failed.length) throw new Error(`${failed.length} check(s) failed`);
  console.log(`     ✓ handover complete: the Safe ${safe} is the admin; .run/edma/safe-handover.txbuilder.json holds the batch`);
}

main().catch((e) => { console.error(`\n✗ handover failed: ${e.message}`); process.exit(1); });
