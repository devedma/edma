// Launch — the addresses of roles.env against the L1 (read-only, no key). What is wrong here is
// written into contracts for ever by the steps that follow (op-deployer apply, Deploy.s.js).
//   · every role is set, valid and not zero; the keys that sit on machines are all different, and
//     none of them is also an owner, a Safe or the fee recipient;
//   · the L1 answers with the expected chain id;
//   · the L1 owners are Safes with exactly the owners SAFE_OWNER_1..3, at least 2 signatures (1 with
//     EDMA_ACCEPT_WEAK_ADMIN=1), no module and no guard — or plain accounts with EDMA_LAUNCH_ALLOW_EOA_OWNERS=1;
//   · L2_PROXY_ADMIN_OWNER_ADDRESS is the ALIASED L1 owner when that is a contract (its messages
//     arrive on L2 from the aliased address), and the same address when it is not;
//   · no address used on L2 is an L1 contract: a Safe of Sepolia does not exist on L2.
const { ethers, readEnvFile, checkSafe, SEPOLIA_SAFE_SINGLETONS } = require("./lib");

const HOT = ["L1_DEPLOYER", "BATCHER", "PROPOSER", "CHALLENGER", "SEQUENCER", "RELAYER", "KEEPER", "EDMA_DEPLOYER", "EDMA_GUARDIAN", "EDMA_OPERATOR", "EDMA_REDEEMER"];
const L1_OWNERS = ["L1_PROXY_ADMIN_OWNER", "SYSTEM_CONFIG_OWNER", "L1_GUARDIAN"];
/// What one lost or stolen key means when an L1 owner is a plain account instead of a Safe.
const EOA_RISK = {
  L1_PROXY_ADMIN_OWNER: "ONE KEY can replace every L1 contract and take all the bridge holds; lost, nothing can be repaired any more",
  SYSTEM_CONFIG_OWNER: "ONE KEY can change the batcher, the block signer and the gas limit, and so stop the chain",
  L1_GUARDIAN: "ONE KEY can pause all withdrawals",
};
const SAFE_OWNERS = ["SAFE_OWNER_1", "SAFE_OWNER_2", "SAFE_OWNER_3"];
const ON_L2 = ["FEE_RECIPIENT", "EDMA_TREASURY", "EDMA_GUARDIAN", "EDMA_OPERATOR", "EDMA_REDEEMER", "EDMA_DEPLOYER", "KEEPER", ...SAFE_OWNERS];
const ALIAS = 0x1111000000000000000000000000000000001111n;
const aliased = (a) => ethers.getAddress(ethers.toBeHex((BigInt(a) + ALIAS) % (1n << 160n), 20));

async function main() {
  const env = readEnvFile("/secrets/roles.env");
  const problems = [], a = {};
  for (const role of new Set([...HOT, ...L1_OWNERS, ...SAFE_OWNERS, ...ON_L2])) {
    const v = env[`${role}_ADDRESS`];
    if (!v || !ethers.isAddress(v) || BigInt(v) === 0n) problems.push(`${role}_ADDRESS is ${v ? "not a valid address (or zero)" : "missing"}`);
    else a[role] = ethers.getAddress(v);
  }
  const report = () => {
    for (const p of problems) console.error(`     ✗ ${p}`);
    if (problems.length) process.exit(1);
  };
  report();

  HOT.forEach((r, i) => HOT.slice(i + 1).forEach((q) => { if (a[r] === a[q]) problems.push(`${r} and ${q} are the same address: one key per role`); }));
  for (const r of [...L1_OWNERS, ...SAFE_OWNERS, "FEE_RECIPIENT", "EDMA_TREASURY"]) {
    for (const h of HOT) if (a[r] === a[h]) problems.push(`${r} is the ${h} key: that key sits on a machine or signs every day`);
  }
  if (new Set(SAFE_OWNERS.map((r) => a[r])).size !== 3) problems.push("SAFE_OWNER_1..3 must be three different addresses");

  const l1 = new ethers.JsonRpcProvider(process.env.L1_RPC_URL);
  const chain = Number((await l1.getNetwork()).chainId);
  if (chain !== Number(process.env.L1_CHAIN_ID)) problems.push(`the L1 reports chain ${chain}, expected ${process.env.L1_CHAIN_ID}`);
  // An EIP-7702 delegation (0xef0100…) leaves an account an account.
  const isContract = async (x) => { const code = await l1.getCode(x); return code !== "0x" && !code.startsWith("0xef0100"); };
  for (const r of L1_OWNERS) {
    if (await isContract(a[r])) {
      try {
        const got = await checkSafe(l1, a[r], { owners: SAFE_OWNERS.map((o) => a[o]), minThreshold: process.env.EDMA_ACCEPT_WEAK_ADMIN === "1" ? 1 : 2, singletons: SEPOLIA_SAFE_SINGLETONS });
        console.log(`     ✓ ${r.padEnd(21)} ${a[r]}  Safe ${got.version}, ${got.threshold}-of-${got.owners.length}, no module, no guard; owners ${got.owners.join(", ")}`);
      } catch (e) { problems.push(`${r}: ${e.shortMessage || e.message}`); }
    } else if (process.env.EDMA_LAUNCH_ALLOW_EOA_OWNERS === "1") console.log(`     ! ${r.padEnd(21)} ${a[r]}  plain account (EDMA_LAUNCH_ALLOW_EOA_OWNERS=1): ${EOA_RISK[r]}`);
    else problems.push(`${r} ${a[r]} is not a contract on L1 chain ${chain}: give the Safe's address (created on Sepolia), or set EDMA_LAUNCH_ALLOW_EOA_OWNERS=1 to accept a single key`);
  }
  const l1Owner = a.L1_PROXY_ADMIN_OWNER;
  const want = (await isContract(l1Owner)) ? aliased(l1Owner) : l1Owner;
  const l2Owner = env.L2_PROXY_ADMIN_OWNER_ADDRESS || l1Owner;
  if (l2Owner.toLowerCase() !== want.toLowerCase()) problems.push(`L2_PROXY_ADMIN_OWNER_ADDRESS must be ${want} (${want === l1Owner ? "the L1 owner itself: it is a plain account" : "the aliased L1 Safe"}), it is ${env.L2_PROXY_ADMIN_OWNER_ADDRESS || "not set"}`);
  else console.log(`     ✓ L2 ProxyAdmin owner    ${want}${want === l1Owner ? "" : "  (the aliased L1 Safe)"}`);
  for (const r of ON_L2) if (await isContract(a[r])) problems.push(`${r} ${a[r]} is a contract on L1 (a Safe of Sepolia?): it is used on L2, where that contract does not exist`);
  report();
  console.log(`     ✓ roles.env: ${Object.keys(a).length} addresses, L1 chain ${chain}`);
}

main().catch((e) => { console.error(`\n✗ check-roles failed: ${e.message}`); process.exit(1); });
