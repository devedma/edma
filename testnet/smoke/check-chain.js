// Launch — the chain that step 03 deployed, read back before anything is built on it (read-only; no
// key). Through the PROXIES of config/l1.json, that is what users and the services will meet:
//   · the withdrawal clocks (standard clocks, decision D5);
//   · who owns and guards the L1 contracts, who may sequence, batch and propose;
//   · in the L2 genesis: the owner of the L2 ProxyAdmin (config/genesis.json; no L2 runs yet).
// None of it can be corrected by the deployer afterwards. Exit 1 = do not go on.
const { ethers, readEnvFile, readJson } = require("./lib");

const STANDARD = { "proof maturity": 604800n, "finality delay": 302400n, "later game: clock": 302400n, "later game: extension": 10800n, "withdrawal delay": 302400n };
const lower = (x) => String(x).toLowerCase();

async function main() {
  const env = readEnvFile("/secrets/roles.env");
  const l1 = readJson("/run/config/l1.json"), rollup = readJson("/run/config/rollup.json"), genesis = readJson("/run/config/genesis.json");
  const provider = new ethers.JsonRpcProvider(process.env.L1_RPC_URL);
  const read = async (address, signature, ...args) => {
    const contract = new ethers.Contract(address, [`function ${signature}`], provider);
    return contract[signature.split("(")[0]](...args);
  };
  const role = (name) => env[`${name}_ADDRESS`];
  let bad = 0;
  const check = (what, got, want) => {
    const ok = lower(got) === lower(want);
    if (!ok) bad++;
    console.log(`     ${ok ? "✓" : "✗"} ${what.padEnd(26)} ${got}${ok ? "" : `   expected ${want}`}`);
  };

  check("L1 chain", (await provider.getNetwork()).chainId, process.env.L1_CHAIN_ID);
  check("L1 chain in rollup.json", rollup.l1_chain_id, process.env.L1_CHAIN_ID);
  check("L2 chain in rollup.json", rollup.l2_chain_id, process.env.L2_CHAIN_ID);

  // The game in use from the start is type 5 (SUPER_PERMISSIONED): it has no clock and names no
  // challenger. The two game clocks are those of the implementation a later game type would use.
  const factory = l1.DisputeGameFactoryProxy;
  const type = await read(l1.AnchorStateRegistryProxy, "respectedGameType() view returns (uint32)");
  check("game type in use", type, 5);
  check("its implementation", await read(factory, "gameImpls(uint32) view returns (address)", type), l1.SuperPermissionedDisputeGameImpl);
  const laterGame = l1.SuperFaultDisputeGameImpl;
  const clocks = {
    "proof maturity": await read(l1.OptimismPortalProxy, "proofMaturityDelaySeconds() view returns (uint256)"),
    "finality delay": await read(l1.AnchorStateRegistryProxy, "disputeGameFinalityDelaySeconds() view returns (uint256)"),
    "later game: clock": await read(laterGame, "maxClockDuration() view returns (uint64)"),
    "later game: extension": await read(laterGame, "clockExtension() view returns (uint64)"),
    "withdrawal delay": await read(l1.DelayedWethPermissionedGameProxy, "delay() view returns (uint256)"),
  };
  for (const [what, got] of Object.entries(clocks)) {
    if (process.env.EDMA_STANDARD_CLOCKS === "1") check(`${what} (s)`, got, STANDARD[what]);
    else console.log(`     ! ${what} ${got} s (not the standard clocks: EDMA_STANDARD_CLOCKS)`);
  }

  const owner = "owner() view returns (address)";
  check("owner of ProxyAdmin", await read(l1.OpChainProxyAdminImpl, owner), role("L1_PROXY_ADMIN_OWNER"));
  check("owner of superchain admin", await read(readJson("/run/superchain.json").proxyAdminAddress, owner), role("L1_PROXY_ADMIN_OWNER"));
  check("owner of game factory", await read(factory, owner), role("L1_PROXY_ADMIN_OWNER"));
  check("owner of SystemConfig", await read(l1.SystemConfigProxy, owner), role("SYSTEM_CONFIG_OWNER"));
  check("guardian", await read(l1.OptimismPortalProxy, "guardian() view returns (address)"), role("L1_GUARDIAN"));
  check("block signer", await read(l1.SystemConfigProxy, "unsafeBlockSigner() view returns (address)"), role("SEQUENCER"));
  check("batcher", ethers.dataSlice(await read(l1.SystemConfigProxy, "batcherHash() view returns (bytes32)"), 12), role("BATCHER"));
  // The game's arguments in the factory, packed: AnchorStateRegistry (20 bytes), proposer (20 bytes).
  check("proposer", ethers.dataSlice(await read(factory, "gameArgs(uint32) view returns (bytes)", type), 20), role("PROPOSER"));

  const admin = Object.entries(genesis.alloc).find(([a]) => lower(a).replace(/^0x/, "") === "4200000000000000000000000000000000000018");
  const slot0 = Object.entries((admin && admin[1].storage) || {}).find(([k]) => BigInt(k) === 0n);
  check("owner of L2 ProxyAdmin", slot0 ? ethers.dataSlice(ethers.zeroPadValue(slot0[1], 32), 12) : "not in the genesis", role("L2_PROXY_ADMIN_OWNER") || role("L1_PROXY_ADMIN_OWNER"));
  if (bad) throw new Error(`${bad} value(s) differ`);
}

main().catch((e) => { console.error(`\n✗ check-chain failed: ${e.shortMessage || e.message}`); process.exit(1); });
