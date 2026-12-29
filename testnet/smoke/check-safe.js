// Launch, step 5a — the owner's admin Safe on L2, given by address (EDMA_ADMIN_SAFE_ADDRESS in
// roles.env) and only checked: a Safe v1.3.0 with exactly the owners SAFE_OWNER_1..3, the threshold
// EDMA_LAUNCH_SAFE_THRESHOLD, no module and no guard. Records it in /run/edma/prereq.json for the later steps.
const fs = require("fs");
const { context, checkSafe, adminSafeSpec, readJson, writeJson } = require("./lib");
const OUT = "/run/edma/prereq.json";

async function main() {
  const c = await context();
  const safe = c.address("EDMA_ADMIN_SAFE");
  const got = await checkSafe(c.l2, safe, adminSafeSpec(c));
  console.log(`     ✓ admin Safe ${safe} on L2: version ${got.version}, ${got.threshold}-of-${got.owners.length}, no module`);
  writeJson(OUT, { ...(fs.existsSync(OUT) ? readJson(OUT) : {}), safe, safeOwners: got.owners, safeThreshold: got.threshold });
}

main().catch((e) => { console.error(`\n✗ check-safe failed: ${e.message}`); process.exit(1); });
