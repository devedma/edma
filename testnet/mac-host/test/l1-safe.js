// Rehearsal only (launch-rehearsal.sh): the owner's Safe on L1, with throw-away keys.
//   l1-safe.js make <salt> <threshold> <owner,owner,…>   create it (key: DEPLOYER_PRIVATE_KEY); prints its address
//   l1-safe.js act                                       what only this Safe can do, signed by two owners (KEY_1, KEY_2):
//     · as guardian: blacklist a dispute game (ops/runbooks/emergency-wrong-output-proposal.md);
//     · as L1 owner: a message through the portal to the L2 ProxyAdmin, which obeys only the ALIASED Safe.
const { ethers, context, waitFor, createSafe, safeExec, readEnvFile } = require("../../smoke/lib");
const L2_PROXY_ADMIN = "0x4200000000000000000000000000000000000018";

async function make(salt, threshold, owners) {
  const l1 = new ethers.JsonRpcProvider(process.env.L1_RPC_URL);
  const payer = new ethers.NonceManager(new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, l1));
  console.log(await createSafe(payer, { owners: owners.split(","), threshold: Number(threshold) }, salt));
}

async function act() {
  const c = await context(), env = readEnvFile("/secrets/roles.env"), at = c.l1Addresses;
  const signers = [process.env.KEY_1, process.env.KEY_2].map((k) => new ethers.Wallet(k, c.l1));
  const fromSafe = (label, safe, to, iface, fn, args) => safeExec(label, safe, [{ to, data: iface.encodeFunctionData(fn, args) }], signers, signers[0], c.l1ChainId);

  const factory = new ethers.Contract(at.DisputeGameFactoryProxy, ["function gameAtIndex(uint256) view returns (uint32, uint64, address)"], c.l1);
  const registry = new ethers.Contract(at.AnchorStateRegistryProxy, ["function blacklistDisputeGame(address)", "function isGameBlacklisted(address) view returns (bool)", "function isGameProper(address) view returns (bool)"], c.l1);
  const [, , game] = await factory.gameAtIndex(0);
  if (!(await registry.isGameProper(game))) throw new Error(`the game ${game} is not proper before the test`);
  await fromSafe(`the guardian Safe blacklists the game ${game}`, env.L1_GUARDIAN_ADDRESS, at.AnchorStateRegistryProxy, registry.interface, "blacklistDisputeGame", [game]);
  if (!(await registry.isGameBlacklisted(game)) || (await registry.isGameProper(game))) throw new Error("the game is not blacklisted");

  // The new owner is the old one: nothing changes, but only the owner may do it.
  const owner = env.L2_PROXY_ADMIN_OWNER_ADDRESS;
  const admin = new ethers.Contract(L2_PROXY_ADMIN, ["function transferOwnership(address)", "function owner() view returns (address)", "event OwnershipTransferred(address indexed from, address indexed to)"], c.l2);
  const portal = new ethers.Interface(["function depositTransaction(address,uint256,uint64,bool,bytes)"]);
  await fromSafe("the owner Safe sends the L2 ProxyAdmin a message", env.L1_PROXY_ADMIN_OWNER_ADDRESS, at.OptimismPortalProxy, portal, "depositTransaction",
    [L2_PROXY_ADMIN, 0, 200000, false, admin.interface.encodeFunctionData("transferOwnership", [owner])]);
  await waitFor("the message to arrive on L2", async () => (await admin.queryFilter(admin.filters.OwnershipTransferred(owner, owner), 1)).length > 0, { timeout: 180 });
  console.log(`     ✓ the L2 ProxyAdmin obeyed the aliased Safe ${await admin.owner()}`);
}

const [mode, ...args] = process.argv.slice(2);
(mode === "make" ? make(...args) : act()).then(() => process.exit(0), (e) => { console.error(`\n✗ l1-safe failed: ${e.message}`); process.exit(1); });
