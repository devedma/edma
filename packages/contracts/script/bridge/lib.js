// Deployment logic of the bridge tokens, as functions: the scripts in this directory are the
// command-line wrappers, test/bridge/Deploy.test.js runs the same code in-process.
//
//   bridgeRefusals(facts)            the safety rails: why a deployment on a public network is refused
//   standInL1EdmAllowed(l1, l2, f)   may a stand-in L1 EDM be deployed on this L1?
//   deployL1EDSD(hre, options)       L1EDSD on Ethereum (Part A): deployer first admin, guardian
//                                    granted, hand-over to the admin started; checked (checkL1EDSD).
//                                    Refused while USDvf is closed (D-30: EDSD.transfersOpen() false)
//   edsdTransfersOpen(provider, a)   EDSD.transfersOpen() of the L2 token (throws if it has none)
//   deployEdmBridge(hre, options)    L1EDMBurnLedger on Ethereum + L2EDM on EDMA L2 (Part B), wired
//   optionsFromEnv(hre, env)         the options of both, from environment variables
//   testEdmRefusals(facts)           why a TEST EDM (SepoliaTestEDM) is not deployed on this L1
//   deployTestL1Edm(hre, options)    the test EDM of a public testnet: a port of the live EDM, marked
//                                    as a test token; never on Ethereum. Supply and ownership leave
//                                    the deployer in the same run
//   testEdmOptionsFromEnv(hre, env)  its options, from environment variables
//
// Nothing here touches EDSD, BurnReserve or any contract that already exists: it only reads them.
const fs = require("fs");
const path = require("path");
const { ethers: E } = require("ethers");

// OP Stack predeploys on every L2.
const L2_STANDARD_BRIDGE = "0x4200000000000000000000000000000000000010";
const L2_MESSENGER = "0x4200000000000000000000000000000000000007";
// Chains on which the rails do not apply: the devnet's L1 (900) and L2 (741), in-process Hardhat.
const LOCAL_L1_CHAIN_IDS = [900, 31337];
const LOCAL_L2_CHAIN_IDS = [741, 31337];
// Public Ethereum networks an EDMA rollup can settle on: Ethereum, Sepolia, Holesky, Hoodi. A
// stand-in L1 EDM is never deployed on one of them, whatever is set (ALLOW_STANDIN_L1_EDM).
const PUBLIC_L1_CHAIN_IDS = [1, 11155111, 17000, 560048];
const DEV_MNEMONIC = "test test test test test test test test test test test junk";
// Local default key: an account of the public test mnemonic nobody else uses (the deployer is
// #0, the demo uses #1–#16, the relayer #9).
const DEFAULT_DEV_INDEX = 27;

// minGasLimit of a bridge message of either token to Ethereum (L2 → L1) and of L2EDM.reportBurned
// (its minimum, L2EDM.MIN_REPORT_GAS_LIMIT). Sized for Ethereum after the Amsterdam fork (EIP-8037,
// decision D-27): the L1 bridge's finalize call, first mint to a new holder included, used 275,802
// gas on a post-Amsterdam L1 (98,462 before; testnet/README.md 8.1); 450,000 = 1.63 × that.
// Deposits (L1 → L2) keep 200,000: the L2 has no EIP-8037 (the L1StandardBridge mint on L2 used
// 93,999 on the devnet), and every unit of a deposit's gas limit is paid on L1 through the
// portal's resource metering, so it is not raised without need.
const BRIDGE_GAS_LIMIT = 450_000;
const DEPOSIT_GAS_LIMIT = 200_000;
const BURN_REPORT_GAS_LIMIT = 400_000;
const DEFAULT_L1_EDSD_NAME = "USD Verified (bridged)";
const DEFAULT_L1_EDSD_SYMBOL = "USDvf";

const IFACE_OPTIMISM_MINTABLE = "0xec4fc8e3";
const IFACE_LEGACY_MINTABLE = "0x1d1d8b63";
const IFACE_ERC165 = "0x01ffc9a7";

const BRIDGE_ABI = [
  "function otherBridge() view returns (address)",
  "function messenger() view returns (address)",
  "function deposits(address,address) view returns (uint256)",
  "function paused() view returns (bool)",
  "function bridgeERC20To(address localToken, address remoteToken, address to, uint256 amount, uint32 minGasLimit, bytes extraData)",
];
const TOKEN_ABI = [
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function supportsInterface(bytes4) view returns (bool)",
];

const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const devWallet = (index) => E.HDNodeWallet.fromPhrase(DEV_MNEMONIC, undefined, `m/44'/60'/0'/0/${index}`);

function addressOption(value, what) {
  if (!E.isAddress(value)) throw new Error(`${what} is not a valid address: ${value}`);
  if (same(value, E.ZeroAddress)) throw new Error(`${what} must not be the zero address`);
  return E.getAddress(value);
}

/// Local: the devnet pair (L1 900, L2 741), or one in-process Hardhat chain playing both sides
/// (the tests; a real rollup never has the chain id of its L1).
function isLocalPair(l1ChainId, l2ChainId) {
  const [a, b] = [Number(l1ChainId), Number(l2ChainId)];
  if (a === b) return LOCAL_L2_CHAIN_IDS.includes(a);
  return LOCAL_L1_CHAIN_IDS.includes(a) && LOCAL_L2_CHAIN_IDS.includes(b);
}

/// May a stand-in L1 EDM (StandInL1EDM) be deployed on this L1? Decided by the L1 the script
/// actually talks to, not by the L2: always on a local pair; elsewhere only with the explicit
/// ALLOW_STANDIN_L1_EDM=1 AND an L1 that is not a public Ethereum network (a private rehearsal
/// L1, e.g. the anvil chain 7409 of testnet/). Never on 1, 11155111, 17000 or 560048.
function standInL1EdmAllowed(l1ChainId, l2ChainId, allowStandInL1Edm) {
  if (isLocalPair(l1ChainId, l2ChainId)) return true;
  return Boolean(allowStandInL1Edm) && !PUBLIC_L1_CHAIN_IDS.includes(Number(l1ChainId));
}

/// The safety rails. On a public network (L1 or L2 chain id not local) a deployment is refused
/// for each of these; returns the reasons (empty: nothing to refuse). Pure.
///
///   what: "l1edsd" | "edm"
///   l1ChainId, l2ChainId
///   l1edsd: adminDelay, admin, adminHasCode, allowEoaAdmin, guardian, nameGiven, symbolGiven,
///           deployer (the L1 deployer; optional)
///   edm:    l1EdmGiven, nameGiven, symbolGiven, ledgerDecided, allowStandInL1Edm (ALLOW_STANDIN_L1_EDM=1)
///   both:   l1KeyGiven, l2KeyGiven (keys named explicitly, not the local default)
function bridgeRefusals(f) {
  if (isLocalPair(f.l1ChainId, f.l2ChainId)) return [];
  const why = [];
  if (LOCAL_L1_CHAIN_IDS.includes(Number(f.l1ChainId)) !== LOCAL_L2_CHAIN_IDS.includes(Number(f.l2ChainId))) {
    why.push(`L1 chain ${f.l1ChainId} and L2 chain ${f.l2ChainId} do not belong together: one is a local chain, the other is not`);
  }
  if (!f.l1KeyGiven) why.push("EDMA_L1_DEPLOYER_KEY is required: the public development keys are never used on a public network");
  if (f.what === "edm" && !f.l2KeyGiven) {
    why.push("BRIDGE_L2_DEPLOYER_KEY is required: the public development keys are never used on a public network");
  }
  if (!f.nameGiven || !f.symbolGiven) {
    why.push(
      f.what === "l1edsd"
        ? "L1_EDSD_NAME and L1_EDSD_SYMBOL are required: what the token is called on Ethereum is the owner's decision and has no default on a public network"
        : "L2_EDM_NAME and L2_EDM_SYMBOL are required: they have no default on a public network (normally the name and symbol of EDM on Ethereum)"
    );
  }
  if (f.what === "l1edsd") {
    if (f.deployer && f.admin && same(f.admin, f.deployer)) {
      why.push(
        `the L1 deployer ${f.deployer} would be the admin of L1EDSD: on a public network the deployer's key must end ` +
          "the run with no power of its own. Name the admin of L1EDSD on Ethereum (a multisig there)"
      );
    }
    if (BigInt(f.adminDelay) === 0n) {
      why.push("ADMIN_DELAY is 0: a handover of the default admin would take effect at once. Set ADMIN_DELAY (seconds, e.g. 172800)");
    }
    if (!f.adminHasCode && !f.allowEoaAdmin) {
      why.push(
        `the admin ${f.admin} is an externally owned account on L1 chain ${f.l1ChainId}: one key could unpause and name pausers. ` +
          "Set ADMIN_ADDRESS to the multisig on Ethereum, or ALLOW_EOA_ADMIN=1 to accept a single-key admin explicitly"
      );
    }
    if (!f.guardian) {
      why.push("GUARDIAN_ADDRESS is required: without a pauser the token could not be stopped in an incident");
    } else if (same(f.guardian, f.admin)) {
      why.push("GUARDIAN_ADDRESS equals the admin: the guardian is meant to be a separate, fast key that can only pause");
    } else if (f.deployer && same(f.guardian, f.deployer)) {
      why.push(`GUARDIAN_ADDRESS is the L1 deployer ${f.deployer}: the deployer's key must end the run with no power of its own`);
    }
  }
  if (f.what === "edm" && !f.l1EdmGiven && !standInL1EdmAllowed(f.l1ChainId, f.l2ChainId, f.allowStandInL1Edm)) {
    if (f.allowStandInL1Edm) {
      why.push(
        `L1_EDM_ADDRESS is required: ALLOW_STANDIN_L1_EDM=1 is refused on L1 chain ${f.l1ChainId}, a public Ethereum network ` +
          `(${PUBLIC_L1_CHAIN_IDS.join(", ")}): a stand-in EDM (StandInL1EDM) is never deployed there`
      );
    } else {
      why.push(
        "L1_EDM_ADDRESS is required: a stand-in EDM (StandInL1EDM) is never deployed on a public network " +
          "(only a private rehearsal L1 may have one, with ALLOW_STANDIN_L1_EDM=1)"
      );
    }
  }
  if (f.what === "edm") {
    if (!f.ledgerDecided) {
      why.push("EDM_BURN_LEDGER is required (1 or 0): whether L2 burns are mirrored to an L1 ledger is fixed in L2EDM for ever");
    }
  }
  return why;
}

/// Read the facts every deployment needs about the pair of bridges, and refuse a mismatch.
async function checkBridges(l1Runner, l2Provider, l1BridgeAddr, l2BridgeAddr) {
  const l1Provider = l1Runner.provider || l1Runner;
  const [l1ChainId, l2ChainId] = [(await l1Provider.getNetwork()).chainId, (await l2Provider.getNetwork()).chainId];
  if ((await l1Provider.getCode(l1BridgeAddr)) === "0x") throw new Error(`L1_STANDARD_BRIDGE ${l1BridgeAddr} has no code on L1 chain ${l1ChainId}`);
  if ((await l2Provider.getCode(l2BridgeAddr)) === "0x") throw new Error(`the L2StandardBridge ${l2BridgeAddr} has no code on L2 chain ${l2ChainId}`);
  const l1Bridge = new E.Contract(l1BridgeAddr, BRIDGE_ABI, l1Provider);
  const l2Bridge = new E.Contract(l2BridgeAddr, BRIDGE_ABI, l2Provider);
  const [l1Other, l2Other] = [await l1Bridge.otherBridge(), await l2Bridge.otherBridge()];
  // The proxy, not the implementation: only the proxy is initialized with its counterpart.
  if (!same(l1Other, l2BridgeAddr)) {
    throw new Error(`L1_STANDARD_BRIDGE ${l1BridgeAddr}: its otherBridge() is ${l1Other}, expected the L2StandardBridge ${l2BridgeAddr}. Give the PROXY address of this rollup's L1StandardBridge`);
  }
  if (!same(l2Other, l1BridgeAddr)) {
    throw new Error(`the L2StandardBridge ${l2BridgeAddr} of chain ${l2ChainId} is paired with ${l2Other}, not with L1_STANDARD_BRIDGE ${l1BridgeAddr}: wrong rollup`);
  }
  return { l1ChainId, l2ChainId, l1Bridge, l2Bridge, l1Messenger: await l1Bridge.messenger(), l2Messenger: await l2Bridge.messenger() };
}

async function expectToken(provider, address, what, decimals) {
  if ((await provider.getCode(address)) === "0x") throw new Error(`${what} ${address} has no code`);
  const token = new E.Contract(address, TOKEN_ABI, provider);
  const actual = Number(await token.decimals());
  if (actual !== decimals) throw new Error(`${what} ${address} has ${actual} decimals, expected ${decimals}`);
  return token;
}

/// ERC-165 as the bridge asks it (ERC165Checker: a failing or malformed answer is "no").
async function supports(token, interfaceId) {
  try {
    return (await token.supportsInterface(IFACE_ERC165)) && !(await token.supportsInterface("0xffffffff")) && (await token.supportsInterface(interfaceId));
  } catch (_) {
    return false;
  }
}

function check(checks, name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), detail: detail === undefined ? undefined : String(detail) });
}

function failIfAny(checks, what) {
  const failed = checks.filter((c) => !c.ok);
  if (failed.length) throw new Error(`${what}: verification failed — ${failed.map((c) => `${c.name}${c.detail ? ` (${c.detail})` : ""}`).join("; ")}`);
}

/// Read an L1EDSD back and compare it with what it must be right after deployL1EDSD (or at any
/// time before the admin accepts the hand-over). Returns the list of checks (failIfAny throws).
/// A guardian holding PAUSER_ROLE is required on EVERY network: an L1EDSD nobody can pause is a
/// failed deployment, never a "to do".
///
///   token      an L1EDSD (ethers Contract with the L1EDSD ABI)
///   expected   { l1Bridge, edsd, admin (the default admin now), pendingAdmin (or null),
///                adminDelay, guardian, deployer }
async function checkL1EDSD(token, x) {
  const checks = [];
  const PAUSER_ROLE = await token.PAUSER_ROLE();
  const DEFAULT_ADMIN_ROLE = await token.DEFAULT_ADMIN_ROLE();
  const pending = await token.pendingDefaultAdmin();
  check(checks, "bridge()", same(await token.bridge(), x.l1Bridge));
  check(checks, "remoteToken()", same(await token.remoteToken(), x.edsd));
  check(checks, "decimals() == 6 == USDvf", Number(await token.decimals()) === 6);
  check(checks, "ERC-165 IOptimismMintableERC20", await supports(token, IFACE_OPTIMISM_MINTABLE));
  check(checks, "ERC-165 not ILegacyMintableERC20", !(await supports(token, IFACE_LEGACY_MINTABLE)));
  check(checks, "defaultAdmin()", same(await token.defaultAdmin(), x.admin), `expected ${x.admin}`);
  check(checks, `pendingDefaultAdmin() == ${x.pendingAdmin || "none"}`, same(pending[0], x.pendingAdmin || E.ZeroAddress), `got ${pending[0]}`);
  check(checks, "defaultAdminDelay()", (await token.defaultAdminDelay()) === BigInt(x.adminDelay));
  check(checks, "not paused", !(await token.paused()));
  check(checks, "totalSupply() == 0", (await token.totalSupply()) === 0n);
  check(checks, "a guardian is named (L1EDSD must have a pauser)", Boolean(x.guardian) && E.isAddress(x.guardian));
  if (x.guardian && E.isAddress(x.guardian)) {
    check(checks, "guardian has PAUSER_ROLE", await token.hasRole(PAUSER_ROLE, x.guardian), `${x.guardian} does not: L1EDSD has no pauser`);
    // (A guardian that is also the admin is refused on public networks; locally it is allowed —
    // the devnet proof pauses and unpauses with one key.)
    if (!same(x.guardian, x.pendingAdmin || x.admin)) {
      check(checks, "guardian does not hold DEFAULT_ADMIN_ROLE", !(await token.hasRole(DEFAULT_ADMIN_ROLE, x.guardian)));
    }
  }
  // The deployer keeps nothing once the admin accepts: it never holds PAUSER_ROLE, and its
  // default admin (which cannot be renounced) is on its way to the final admin.
  if (x.pendingAdmin) {
    check(checks, "the deployer does not hold PAUSER_ROLE", !(await token.hasRole(PAUSER_ROLE, x.deployer)));
    check(checks, "the final admin does not hold PAUSER_ROLE", !(await token.hasRole(PAUSER_ROLE, x.pendingAdmin)));
  }
  return checks;
}

/// EDSD.transfersOpen() of the L2 token at `edsd` (decision D-30: USDvf is deployed closed and
/// opened once, for good, by its admin). Throws when the token answers no transfersOpen().
async function edsdTransfersOpen(l2Provider, edsd) {
  const token = new E.Contract(edsd, ["function transfersOpen() view returns (bool)"], l2Provider);
  try {
    return await token.transfersOpen();
  } catch (error) {
    throw new Error(
      `the L2 token ${edsd} answers no transfersOpen(): it is not USDvf as decided in D-30 (closed loop) ` +
        `(${String(error?.shortMessage || error?.message || error).split("\n")[0]})`
    );
  }
}

/// Part A. Deploys L1EDSD on Ethereum and verifies it against both chains.
///
/// Refused while USDvf is closed (decision D-30): a closed USDvf can never reach the
/// L2StandardBridge, so an L1EDSD would be a token nothing can mint. The admin opens it first
/// (EDSD.openTransfers(), one-way), then this runs.
///
/// As the main deployment (script/lib/deploy.js) does for every L2 contract: L1EDSD is deployed
/// with the L1 DEPLOYER as its first default admin, the deployer grants PAUSER_ROLE to the
/// guardian, and when the admin is someone else it starts the two-step hand-over
/// (beginDefaultAdminTransfer). The deployer never holds PAUSER_ROLE; its default admin leaves it
/// when the admin calls acceptDefaultAdminTransfer() on L1 (listed in `pending`). So L1EDSD has a
/// pauser from its first block, on every network, whoever the admin is.
///
///   l1Signer   pays on L1                      l2Provider  reads EDMA L2
///   l1Bridge   L1StandardBridge PROXY          l2Bridge    default: the predeploy
///   edsd       EDSD on L2                      name, symbol
///   admin      final default admin (default: the deployer)  adminDelay (seconds)
///   guardian   PAUSER_ROLE (required on every network)      allowEoaAdmin
///   keys       { l1KeyGiven }                  log (optional)
///
/// Returns { admin: the default admin now (the deployer while a hand-over is pending),
///           pendingAdmin: the final admin while it has not accepted (null: no hand-over), … }.
async function deployL1EDSD(hre, o) {
  const log = o.log || (() => {});
  const l1 = o.l1Signer.provider;
  const l2BridgeAddr = o.l2Bridge || L2_STANDARD_BRIDGE;
  const b = await checkBridges(o.l1Signer, o.l2Provider, o.l1Bridge, l2BridgeAddr);
  const deployer = await o.l1Signer.getAddress();
  const finalAdmin = o.admin || deployer;
  const handover = !same(finalAdmin, deployer);
  const adminDelay = BigInt(o.adminDelay ?? 0);

  const refusals = bridgeRefusals({
    what: "l1edsd", l1ChainId: b.l1ChainId, l2ChainId: b.l2ChainId, adminDelay, admin: finalAdmin,
    adminHasCode: (await l1.getCode(finalAdmin)) !== "0x", allowEoaAdmin: Boolean(o.allowEoaAdmin), guardian: o.guardian,
    nameGiven: Boolean(o.name), symbolGiven: Boolean(o.symbol), l1KeyGiven: Boolean(o.keys && o.keys.l1KeyGiven), deployer,
  });
  // On every network, local ones included (on a public one bridgeRefusals says it already).
  const add = (why) => { if (!refusals.includes(why)) refusals.push(why); };
  if (!o.guardian) add("GUARDIAN_ADDRESS is required: without a pauser the token could not be stopped in an incident");
  else if (handover && same(o.guardian, deployer)) {
    add(`GUARDIAN_ADDRESS is the L1 deployer ${deployer}: the deployer's key must end the run with no power of its own`);
  }
  if (refusals.length) throw new Error(`refusing to deploy L1EDSD on L1 chain ${b.l1ChainId}:\n  - ${refusals.join("\n  - ")}`);

  // EDSD as the L2 bridge will see it: 6 decimals, and NOT a mintable token (so it is escrowed).
  const edsd = await expectToken(o.l2Provider, o.edsd, "USDvf (L2)", 6);
  for (const [iface, label] of [[IFACE_OPTIMISM_MINTABLE, "IOptimismMintableERC20"], [IFACE_LEGACY_MINTABLE, "ILegacyMintableERC20"]]) {
    if (await supports(edsd, iface)) throw new Error(`the L2 token ${o.edsd} claims ${label}: the L2 bridge would burn it instead of escrowing it. This is not USDvf`);
  }
  if (!(await edsdTransfersOpen(o.l2Provider, o.edsd))) {
    throw new Error(
      `refusing to deploy L1EDSD on L1 chain ${b.l1ChainId}: USDvf is closed (D-30): the admin must call openTransfers() first ` +
        `(the EDSD contract ${o.edsd} on L2 chain ${b.l2ChainId}: transfersOpen() is false, so nothing could ever be bridged to an L1EDSD)`
    );
  }
  const name = o.name || DEFAULT_L1_EDSD_NAME;
  const symbol = o.symbol || DEFAULT_L1_EDSD_SYMBOL;

  log(`deploying L1EDSD on L1 chain ${b.l1ChainId} (bridge ${o.l1Bridge}, remote ${o.edsd} on L2 chain ${b.l2ChainId}) as "${name}" / ${symbol}`);
  const F = await hre.ethers.getContractFactory("L1EDSD", o.l1Signer);
  // The deployer is the first default admin, so that it can name the pauser itself.
  const token = await F.deploy(o.l1Bridge, o.edsd, name, symbol, deployer, adminDelay);
  const receipt = await token.deploymentTransaction().wait();
  const address = await token.getAddress();
  log(`  L1EDSD ${address} (tx ${receipt.hash}, gas ${receipt.gasUsed}), first admin the deployer ${deployer}`);

  const PAUSER_ROLE = await token.PAUSER_ROLE();
  const guardianTx = (await (await token.grantRole(PAUSER_ROLE, o.guardian)).wait()).hash;
  log(`  PAUSER_ROLE granted to the guardian ${o.guardian} (tx ${guardianTx})`);

  const pending = [];
  let handoverTx = null;
  if (handover) {
    handoverTx = (await (await token.beginDefaultAdminTransfer(finalAdmin)).wait()).hash;
    log(`  hand-over of the default admin to ${finalAdmin} started (tx ${handoverTx})`);
    pending.push(
      `the admin ${finalAdmin} must call L1EDSD.acceptDefaultAdminTransfer() on L1 (not before ${adminDelay} s from now); ` +
        `until then the deployer ${deployer} is the default admin`
    );
  }

  const admin = handover ? deployer : finalAdmin;
  const pendingAdmin = handover ? E.getAddress(finalAdmin) : null;
  const checks = await checkL1EDSD(token, { l1Bridge: o.l1Bridge, edsd: o.edsd, admin, pendingAdmin, adminDelay, guardian: o.guardian, deployer });
  failIfAny(checks, "L1EDSD");

  return {
    l1ChainId: Number(b.l1ChainId), l2ChainId: Number(b.l2ChainId), address, deployTx: receipt.hash, deployBlock: receipt.blockNumber,
    name, symbol, decimals: 6, l1Bridge: E.getAddress(o.l1Bridge), l2Bridge: E.getAddress(l2BridgeAddr), remoteToken: E.getAddress(o.edsd),
    admin, pendingAdmin, adminDelay: Number(adminDelay), guardian: o.guardian, guardianTx, handoverTx, deployer, pending, checks,
  };
}

/// Heuristic, for the owner's decision only: does the bytecode at `address` contain the
/// selector of burn(uint256) (0x42966c68)? A proxy answers "false" whatever it delegates to.
async function hasBurnSelector(provider, address) {
  return (await provider.getCode(address)).toLowerCase().includes("42966c68");
}

/// Part B. Deploys L1EDMBurnLedger on Ethereum (unless withLedger === false) and L2EDM on
/// EDMA L2, wires the ledger to the token, verifies both.
///
///   l1Signer, l2Signer    l1Bridge (PROXY), l2Bridge (default: predeploy)
///   l1Edm                 EDM on Ethereum; if absent a StandInL1EDM is deployed — on local chains,
///                         or with allowStandInL1Edm on an L1 that is not a public Ethereum network
///   allowStandInL1Edm     ALLOW_STANDIN_L1_EDM=1 (see standInL1EdmAllowed)
///   name, symbol          of the L2 token       withLedger (default true on local chains)
///   l2Provider            optional: the provider the L2 is read through (default: the L2 signer's)
async function deployEdmBridge(hre, o) {
  const log = o.log || (() => {});
  const l1 = o.l1Signer.provider;
  const l2 = o.l2Provider || o.l2Signer.provider;
  const l2BridgeAddr = o.l2Bridge || L2_STANDARD_BRIDGE;
  const b = await checkBridges(o.l1Signer, l2, o.l1Bridge, l2BridgeAddr);

  const refusals = bridgeRefusals({
    what: "edm", l1ChainId: b.l1ChainId, l2ChainId: b.l2ChainId, l1EdmGiven: Boolean(o.l1Edm),
    nameGiven: Boolean(o.name), symbolGiven: Boolean(o.symbol), ledgerDecided: o.withLedger !== undefined,
    l1KeyGiven: Boolean(o.keys && o.keys.l1KeyGiven), l2KeyGiven: Boolean(o.keys && o.keys.l2KeyGiven),
    allowStandInL1Edm: Boolean(o.allowStandInL1Edm),
  });
  if (refusals.length) throw new Error(`refusing to deploy the EDM bridge tokens (L1 chain ${b.l1ChainId}, L2 chain ${b.l2ChainId}):\n  - ${refusals.join("\n  - ")}`);
  const withLedger = o.withLedger !== false;

  let l1EdmAddr = o.l1Edm;
  let standIn = null;
  if (!l1EdmAddr) {
    const S = await hre.ethers.getContractFactory("StandInL1EDM", o.l1Signer);
    const s = await S.deploy(E.parseUnits("500000000", 18));
    const r = await s.deploymentTransaction().wait();
    l1EdmAddr = await s.getAddress();
    standIn = { address: l1EdmAddr, deployTx: r.hash };
    log(`  stand-in L1 EDM ${l1EdmAddr} (tx ${r.hash}) — ${isLocalPair(b.l1ChainId, b.l2ChainId) ? "local chains" : `ALLOW_STANDIN_L1_EDM=1 on the private L1 chain ${b.l1ChainId}`}; NOT the real EDM`);
  }
  const l1Edm = await expectToken(l1, l1EdmAddr, "EDM (L1)", 18);
  for (const iface of [IFACE_OPTIMISM_MINTABLE, IFACE_LEGACY_MINTABLE]) {
    if (await supports(l1Edm, iface)) throw new Error(`the L1 token ${l1EdmAddr} claims to be bridge-mintable: the L1 bridge would burn it instead of escrowing it. This is not the native EDM`);
  }
  const name = o.name || (await l1Edm.name());
  const symbol = o.symbol || (await l1Edm.symbol());
  const l1EdmBurnable = await hasBurnSelector(l1, l1EdmAddr);

  let ledger = null;
  let ledgerAddr = E.ZeroAddress;
  let ledgerReceipt = null;
  if (withLedger) {
    const L = await hre.ethers.getContractFactory("L1EDMBurnLedger", o.l1Signer);
    ledger = await L.deploy(b.l1Messenger, o.l1Bridge, l1EdmAddr);
    ledgerReceipt = await ledger.deploymentTransaction().wait();
    ledgerAddr = await ledger.getAddress();
    log(`  L1EDMBurnLedger ${ledgerAddr} on L1 chain ${b.l1ChainId} (tx ${ledgerReceipt.hash})`);
  }

  const T = await hre.ethers.getContractFactory("L2EDM", o.l2Signer);
  const token = await T.deploy(l2BridgeAddr, l1EdmAddr, b.l2Messenger, ledgerAddr, name, symbol);
  const tokenReceipt = await token.deploymentTransaction().wait();
  const address = await token.getAddress();
  log(`  L2EDM ${address} on L2 chain ${b.l2ChainId} (tx ${tokenReceipt.hash}) as "${name}" / ${symbol}`);

  let setTx = null;
  if (ledger) {
    setTx = (await (await ledger.setL2Token(address)).wait()).hash;
    log(`  ledger.setL2Token(${address}) (tx ${setTx})`);
  }

  const checks = [];
  check(checks, "L2EDM.bridge()", same(await token.bridge(), l2BridgeAddr));
  check(checks, "L2EDM.remoteToken() / l1Token()", same(await token.remoteToken(), l1EdmAddr) && same(await token.l1Token(), l1EdmAddr));
  check(checks, "L2EDM.MESSENGER()", same(await token.MESSENGER(), b.l2Messenger));
  check(checks, "L2EDM.BURN_LEDGER()", same(await token.BURN_LEDGER(), ledgerAddr));
  check(checks, "L2EDM.decimals() == 18", Number(await token.decimals()) === 18);
  check(checks, "L2EDM ERC-165 IOptimismMintableERC20 + ILegacyMintableERC20", (await supports(token, IFACE_OPTIMISM_MINTABLE)) && (await supports(token, IFACE_LEGACY_MINTABLE)));
  check(checks, "L2EDM.totalSupply() == 0", (await token.totalSupply()) === 0n);
  if (ledger) {
    check(checks, "ledger.MESSENGER()", same(await ledger.MESSENGER(), b.l1Messenger));
    check(checks, "ledger.BRIDGE()", same(await ledger.BRIDGE(), o.l1Bridge));
    check(checks, "ledger.EDM()", same(await ledger.EDM(), l1EdmAddr));
    check(checks, "ledger.l2Token()", same(await ledger.l2Token(), address));
    check(checks, "ledger.burnedOnL2() == 0", (await ledger.burnedOnL2()) === 0n);
  }
  failIfAny(checks, "EDM bridge");

  return {
    l1ChainId: Number(b.l1ChainId), l2ChainId: Number(b.l2ChainId),
    l2Edm: { address, deployTx: tokenReceipt.hash, deployBlock: tokenReceipt.blockNumber, name, symbol, decimals: 18, deployer: await o.l2Signer.getAddress() },
    ledger: ledger ? { address: ledgerAddr, deployTx: ledgerReceipt.hash, setL2TokenTx: setTx, deployer: await o.l1Signer.getAddress() } : null,
    l1Edm: { address: E.getAddress(l1EdmAddr), standIn: Boolean(standIn), deployTx: standIn ? standIn.deployTx : null, hasBurnSelector: l1EdmBurnable },
    l1Bridge: E.getAddress(o.l1Bridge), l2Bridge: E.getAddress(l2BridgeAddr), l1Messenger: b.l1Messenger, l2Messenger: b.l2Messenger, checks,
  };
}

// ─── The test EDM of a public testnet ────────────────────────────────────────────
// Ethereum itself: the real EDM lives there, a test copy never does.
const MAINNET_CHAIN_ID = 1;
const TEST_EDM_CONTRACT = "SepoliaTestEDM";
const TEST_EDM_SUPPLY = E.parseUnits("500000000", 18);

/// A local L1: the devnet's (900) or the in-process Hardhat chain of the tests (31337, 741).
const isLocalL1 = (l1ChainId) => LOCAL_L1_CHAIN_IDS.includes(Number(l1ChainId)) || isLocalPair(l1ChainId, l1ChainId);

/// Why a test EDM is not deployed. Pure. On a local L1 (devnet, in-process) only chain 1 is
/// refused; on every other L1 the deployer must also end the run with nothing: an explicit key,
/// and an owner and a holder that are named and are not the deployer.
///
///   l1ChainId, deployer, owner, holder, l1KeyGiven
function testEdmRefusals(f) {
  const why = [];
  if (Number(f.l1ChainId) === MAINNET_CHAIN_ID) {
    why.push(`L1 chain ${f.l1ChainId} is Ethereum: the test EDM (${TEST_EDM_CONTRACT}) is never deployed there, the real EDM is used`);
    return why;
  }
  if (isLocalL1(f.l1ChainId)) return why;
  if (!f.l1KeyGiven) why.push("EDMA_L1_DEPLOYER_KEY is required: the public development keys are never used on a public network");
  for (const [who, name, what] of [[f.owner, "TEST_EDM_OWNER_ADDRESS", "owner"], [f.holder, "TEST_EDM_HOLDER_ADDRESS", "holder of the supply"]]) {
    if (!who) why.push(`${name} is required: the ${what} of the test EDM has no default on a public network`);
    else if (f.deployer && same(who, f.deployer)) {
      why.push(`${name} is the L1 deployer ${f.deployer}: the deployer's key must end the run with no power and no tokens of its own`);
    }
  }
  return why;
}

/// Deploys the test EDM on L1 with a plain CREATE from the deployer, sends the whole supply to
/// `holder` and the ownership to `owner` (each only when it is not the deployer), reads
/// everything back.
///
///   l1Signer   pays on L1                 owner, holder   default: the deployer (local L1 only)
///   keys       { l1KeyGiven }             log (optional)
async function deployTestL1Edm(hre, o) {
  const log = o.log || (() => {});
  const l1 = o.l1Signer.provider;
  const l1ChainId = (await l1.getNetwork()).chainId;
  const deployer = await o.l1Signer.getAddress();
  const refusals = testEdmRefusals({ l1ChainId, deployer, owner: o.owner, holder: o.holder, l1KeyGiven: Boolean(o.keys && o.keys.l1KeyGiven) });
  if (refusals.length) throw new Error(`refusing to deploy the test EDM on L1 chain ${l1ChainId}:\n  - ${refusals.join("\n  - ")}`);
  const owner = E.getAddress(o.owner || deployer);
  const holder = E.getAddress(o.holder || deployer);

  const F = await hre.ethers.getContractFactory(TEST_EDM_CONTRACT, o.l1Signer);
  const token = await F.deploy();
  const receipt = await token.deploymentTransaction().wait();
  const address = await token.getAddress();
  log(`  test EDM ${address} on L1 chain ${l1ChainId} (tx ${receipt.hash}, gas ${receipt.gasUsed}) — a TEST token, NOT the real EDM`);

  let supplyTx = null;
  let ownerTx = null;
  if (!same(holder, deployer)) {
    supplyTx = (await (await token.transfer(holder, TEST_EDM_SUPPLY)).wait()).hash;
    log(`  the whole supply sent to the holder ${holder} (tx ${supplyTx})`);
  }
  if (!same(owner, deployer)) {
    ownerTx = (await (await token.transferOwnership(owner)).wait()).hash;
    log(`  ownership transferred to ${owner} (tx ${ownerTx})`);
  }

  const [name, symbol] = [await token.name(), await token.symbol()];
  const checks = [];
  check(checks, "decimals() == 18", Number(await token.decimals()) === 18);
  check(checks, "totalSupply() == 500,000,000", (await token.totalSupply()) === TEST_EDM_SUPPLY);
  check(checks, "the holder has the whole supply", (await token.balanceOf(holder)) === TEST_EDM_SUPPLY, holder);
  check(checks, "owner()", same(await token.owner(), owner), `expected ${owner}`);
  check(checks, "the presale is active, as on Ethereum", await token.presaleActive());
  check(checks, "name() and symbol() mark a test token", /test/i.test(name) && symbol !== "EDM", `${name} / ${symbol}`);
  const erc165 = new E.Contract(address, TOKEN_ABI, l1); // the token has no supportsInterface: asked as the bridge asks
  check(checks, "not a bridge-mintable token (it is escrowed by the bridge)", !(await supports(erc165, IFACE_OPTIMISM_MINTABLE)) && !(await supports(erc165, IFACE_LEGACY_MINTABLE)));
  check(checks, "burn(uint256) is in the bytecode, as in the live EDM", await hasBurnSelector(l1, address));
  if (!same(holder, deployer)) check(checks, "the deployer holds no test EDM", (await token.balanceOf(deployer)) === 0n);
  failIfAny(checks, "test EDM");

  return {
    l1ChainId: Number(l1ChainId), address, deployTx: receipt.hash, deployBlock: receipt.blockNumber, gasUsed: receipt.gasUsed.toString(),
    contract: TEST_EDM_CONTRACT, name, symbol, decimals: 18, owner, holder, deployer, supplyTx, ownerTx, checks,
  };
}

/// Options of deployTestL1Edm from the environment: EDMA_L1_RPC_URL, EDMA_L1_DEPLOYER_KEY (local
/// L1: the development account BRIDGE_DEV_INDEX), TEST_EDM_OWNER_ADDRESS, TEST_EDM_HOLDER_ADDRESS.
async function testEdmOptionsFromEnv(hre, env = process.env) {
  if (!env.EDMA_L1_RPC_URL) throw new Error("EDMA_L1_RPC_URL is required: the RPC of the L1 the test EDM is deployed on");
  const l1Provider = new hre.ethers.JsonRpcProvider(env.EDMA_L1_RPC_URL);
  const l1ChainId = Number((await l1Provider.getNetwork()).chainId);
  const devIndex = env.BRIDGE_DEV_INDEX !== undefined && env.BRIDGE_DEV_INDEX !== "" ? Number(env.BRIDGE_DEV_INDEX) : DEFAULT_DEV_INDEX;
  if (!Number.isInteger(devIndex) || devIndex < 0) throw new Error(`BRIDGE_DEV_INDEX must be a non-negative integer, got: ${env.BRIDGE_DEV_INDEX}`);
  let key = env.EDMA_L1_DEPLOYER_KEY;
  if (!key) {
    if (!isLocalL1(l1ChainId)) throw new Error("EDMA_L1_DEPLOYER_KEY is required on a public network");
    key = devWallet(devIndex).privateKey;
  }
  const o = { l1Signer: new hre.ethers.Wallet(key, l1Provider), l1ChainId, keys: { l1KeyGiven: Boolean(env.EDMA_L1_DEPLOYER_KEY) } };
  if (env.TEST_EDM_OWNER_ADDRESS) o.owner = addressOption(env.TEST_EDM_OWNER_ADDRESS, "TEST_EDM_OWNER_ADDRESS");
  if (env.TEST_EDM_HOLDER_ADDRESS) o.holder = addressOption(env.TEST_EDM_HOLDER_ADDRESS, "TEST_EDM_HOLDER_ADDRESS");
  return o;
}

/// Options of both deployments from the environment (see README.md for the list).
/// `l2Provider` is Hardhat's provider (the --network), the L1 comes from EDMA_L1_RPC_URL.
async function optionsFromEnv(hre, env = process.env) {
  const { ethers } = hre;
  if (!env.EDMA_L1_RPC_URL) throw new Error("EDMA_L1_RPC_URL is required: the RPC of the L1 the rollup settles on");
  if (!env.L1_STANDARD_BRIDGE) throw new Error("L1_STANDARD_BRIDGE is required: the L1StandardBridge PROXY of the rollup");
  // Checked before anything is read from a chain.
  let allowStandInL1Edm = false;
  if (env.ALLOW_STANDIN_L1_EDM !== undefined && env.ALLOW_STANDIN_L1_EDM !== "") {
    if (env.ALLOW_STANDIN_L1_EDM !== "1") throw new Error(`ALLOW_STANDIN_L1_EDM must be 1 (or unset), got: ${env.ALLOW_STANDIN_L1_EDM}`);
    if (env.L1_EDM_ADDRESS) throw new Error("ALLOW_STANDIN_L1_EDM=1 and L1_EDM_ADDRESS exclude each other: the stand-in is deployed only when no L1 EDM is given");
    allowStandInL1Edm = true;
  }
  const l1Provider = new ethers.JsonRpcProvider(env.EDMA_L1_RPC_URL);
  const l2Provider = ethers.provider;
  const [l1ChainId, l2ChainId] = [Number((await l1Provider.getNetwork()).chainId), Number((await l2Provider.getNetwork()).chainId)];
  const local = isLocalPair(l1ChainId, l2ChainId);
  const devIndex = env.BRIDGE_DEV_INDEX !== undefined && env.BRIDGE_DEV_INDEX !== "" ? Number(env.BRIDGE_DEV_INDEX) : DEFAULT_DEV_INDEX;
  if (!Number.isInteger(devIndex) || devIndex < 0) throw new Error(`BRIDGE_DEV_INDEX must be a non-negative integer, got: ${env.BRIDGE_DEV_INDEX}`);
  const key = (name) => {
    if (env[name]) return env[name];
    if (local) return devWallet(devIndex).privateKey;
    throw new Error(`${name} is required on a public network`);
  };
  const o = {
    l1Signer: new ethers.Wallet(key("EDMA_L1_DEPLOYER_KEY"), l1Provider),
    l2Signer: new ethers.Wallet(key("BRIDGE_L2_DEPLOYER_KEY"), l2Provider),
    l2Provider, l1ChainId, l2ChainId, local,
    keys: { l1KeyGiven: Boolean(env.EDMA_L1_DEPLOYER_KEY), l2KeyGiven: Boolean(env.BRIDGE_L2_DEPLOYER_KEY) },
    l1Bridge: addressOption(env.L1_STANDARD_BRIDGE, "L1_STANDARD_BRIDGE"),
  };
  if (env.L2_STANDARD_BRIDGE) o.l2Bridge = addressOption(env.L2_STANDARD_BRIDGE, "L2_STANDARD_BRIDGE");
  if (env.EDSD_ADDRESS) o.edsd = addressOption(env.EDSD_ADDRESS, "EDSD_ADDRESS");
  if (env.L1_EDSD_NAME) o.l1EdsdName = env.L1_EDSD_NAME;
  if (env.L1_EDSD_SYMBOL) o.l1EdsdSymbol = env.L1_EDSD_SYMBOL;
  if (env.ADMIN_ADDRESS) o.admin = addressOption(env.ADMIN_ADDRESS, "ADMIN_ADDRESS");
  if (env.GUARDIAN_ADDRESS) o.guardian = addressOption(env.GUARDIAN_ADDRESS, "GUARDIAN_ADDRESS");
  if (env.ALLOW_EOA_ADMIN !== undefined && env.ALLOW_EOA_ADMIN !== "") {
    if (env.ALLOW_EOA_ADMIN !== "1") throw new Error(`ALLOW_EOA_ADMIN must be 1 (or unset), got: ${env.ALLOW_EOA_ADMIN}`);
    o.allowEoaAdmin = true;
  }
  if (env.ADMIN_DELAY !== undefined && env.ADMIN_DELAY !== "") {
    if (!/^\d+$/.test(env.ADMIN_DELAY)) throw new Error(`ADMIN_DELAY must be a number of seconds, got: ${env.ADMIN_DELAY}`);
    o.adminDelay = BigInt(env.ADMIN_DELAY);
  }
  if (env.L1_EDM_ADDRESS) o.l1Edm = addressOption(env.L1_EDM_ADDRESS, "L1_EDM_ADDRESS");
  if (allowStandInL1Edm) o.allowStandInL1Edm = true;
  if (env.L2_EDM_NAME) o.l2EdmName = env.L2_EDM_NAME;
  if (env.L2_EDM_SYMBOL) o.l2EdmSymbol = env.L2_EDM_SYMBOL;
  if (env.EDM_BURN_LEDGER !== undefined && env.EDM_BURN_LEDGER !== "") {
    if (!["0", "1"].includes(env.EDM_BURN_LEDGER)) throw new Error(`EDM_BURN_LEDGER must be 1 or 0, got: ${env.EDM_BURN_LEDGER}`);
    o.withLedger = env.EDM_BURN_LEDGER === "1";
  }
  return o;
}

/// EDSD of the deployment file of this network, when there is one.
function edsdFromDeployment(l2ChainId) {
  const candidates = [process.env.EDMA_ADDRESSES, path.resolve(__dirname, "../../../../deployments/devnet/addresses.json")].filter(Boolean);
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    if (Number(json.chainId) === Number(l2ChainId) && json.contracts && json.contracts.EDSD) return json.contracts.EDSD;
  }
  return null;
}

/// Write `name` into EDMA_OUT_DIR when set (merging into an existing JSON object); returns the path or null.
function writeOut(name, data) {
  const dir = process.env.EDMA_OUT_DIR;
  if (!dir) return null;
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  const previous = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  fs.writeFileSync(file, JSON.stringify({ ...previous, ...data }, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
  return file;
}

module.exports = {
  L2_STANDARD_BRIDGE, L2_MESSENGER, LOCAL_L1_CHAIN_IDS, LOCAL_L2_CHAIN_IDS, PUBLIC_L1_CHAIN_IDS, DEV_MNEMONIC, DEFAULT_DEV_INDEX,
  BRIDGE_GAS_LIMIT, DEPOSIT_GAS_LIMIT, BURN_REPORT_GAS_LIMIT, DEFAULT_L1_EDSD_NAME, DEFAULT_L1_EDSD_SYMBOL,
  IFACE_OPTIMISM_MINTABLE, IFACE_LEGACY_MINTABLE, IFACE_ERC165, BRIDGE_ABI, TOKEN_ABI,
  devWallet, addressOption, isLocalPair, standInL1EdmAllowed, bridgeRefusals, checkBridges, supports, hasBurnSelector,
  checkL1EDSD, failIfAny, deployL1EDSD, edsdTransfersOpen, deployEdmBridge, optionsFromEnv, edsdFromDeployment, writeOut,
  MAINNET_CHAIN_ID, TEST_EDM_CONTRACT, TEST_EDM_SUPPLY, testEdmRefusals, deployTestL1Edm, testEdmOptionsFromEnv,
};
