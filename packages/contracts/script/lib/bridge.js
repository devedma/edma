// The bridge leg of the EDMA deployment, as functions used by script/lib/deploy.js (deployAll,
// verifyWiring) and script/lib/demo.js. Not a runnable script.
//
// It adds nothing to script/bridge/lib.js, which holds the deployment of the bridge tokens
// (deployL1EDSD, deployEdmBridge) and their safety rails: this file decides WHEN they run inside
// the one deployment flow, what the address file says about them, and reads all of it back.
//
//   bridgeOptionsFromEnv(env)        the `bridge` option of deployAll, from environment variables
//   resolveBridge(hre, facts)        read both chains, apply defaults; returns the plan + refusals
//   inspectGivenEdm(provider, …)     is a given EDM token an L2EDM of this bridge?
//   bridgeSection(plan, results)     the `bridge` section of addresses.json
//   verifyBridge(hre, deployment, t) read the whole section back from both chains
const { ethers: E } = require("ethers");
const B = require("../bridge/lib");

const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

const L2EDM_ABI = [
  ...B.TOKEN_ABI,
  "function bridge() view returns (address)",
  "function remoteToken() view returns (address)",
  "function l1Token() view returns (address)",
  "function l2Bridge() view returns (address)",
  "function MESSENGER() view returns (address)",
  "function BURN_LEDGER() view returns (address)",
  "function MIN_REPORT_GAS_LIMIT() view returns (uint32)",
  "function MAX_REPORT_GAS_LIMIT() view returns (uint32)",
  "function totalBurned() view returns (uint256)",
  "function totalBridgedIn() view returns (uint256)",
  "function totalBridgedOut() view returns (uint256)",
  "function lastReportedBurned() view returns (uint256)",
  "function burn(uint256 amount)",
  "function reportBurned(uint32 minGasLimit) returns (uint256)",
  "event PermanentBurn(address indexed account, address indexed operator, uint256 amount, uint256 totalBurned)",
  "event BurnReported(uint256 totalBurned, address indexed ledger, uint32 minGasLimit)",
  "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)",
  "error OnlyBridge(address caller)",
  "error ZeroAmount()",
];
const LEDGER_ABI = [
  "function MESSENGER() view returns (address)",
  "function BRIDGE() view returns (address)",
  "function EDM() view returns (address)",
  "function l2Token() view returns (address)",
  "function burnedOnL2() view returns (uint256)",
  "function escrowed() view returns (uint256)",
  "function effectiveTotalSupply() view returns (uint256)",
];
// The options of L1EDSD in the `bridge` option, with the variable each comes from.
const L1EDSD_OPTIONS = [
  ["l1EdsdName", "L1_EDSD_NAME"], ["l1EdsdSymbol", "L1_EDSD_SYMBOL"], ["l1EdsdAdmin", "L1_EDSD_ADMIN_ADDRESS"],
  ["l1EdsdGuardian", "L1_EDSD_GUARDIAN_ADDRESS"], ["l1EdsdAdminDelay", "L1_EDSD_ADMIN_DELAY"],
];
const L1EDSD_ABI = [
  ...B.TOKEN_ABI,
  "function bridge() view returns (address)",
  "function remoteToken() view returns (address)",
  "function paused() view returns (bool)",
  "function PAUSER_ROLE() view returns (bytes32)",
  "function DEFAULT_ADMIN_ROLE() view returns (bytes32)",
  "function hasRole(bytes32, address) view returns (bool)",
  "function defaultAdmin() view returns (address)",
  "function defaultAdminDelay() view returns (uint48)",
  "function pendingDefaultAdmin() view returns (address, uint48)",
];

/// The `bridge` option of deployAll from the environment; undefined when L1_STANDARD_BRIDGE is
/// not set (then no bridge token is deployed). The L1 itself (RPC, key, messenger) is the `l1`
/// option of deployAll (EDMA_L1_RPC_URL, EDMA_L1_MESSENGER, EDMA_L1_DEPLOYER_KEY).
function bridgeOptionsFromEnv(env = process.env) {
  // A stand-in L1 EDM on a private, non-local L1 is a rehearsal step of script/bridge/deploy-edm.js
  // (run before this deployment, then EDM_ADDRESS=<L2EDM>). In this flow the EDM pair is deployed
  // after the L2 core, so a stand-in decided here could only be refused half-way: refuse it now.
  if (env.ALLOW_STANDIN_L1_EDM !== undefined && env.ALLOW_STANDIN_L1_EDM !== "") {
    throw new Error(
      "ALLOW_STANDIN_L1_EDM is read only by script/bridge/deploy-edm.js: deploy the EDM pair with it first, then run this " +
        "deployment with EDM_ADDRESS=<its L2EDM> (on local chains no flag is needed: the stand-in is deployed here). Unset it"
    );
  }
  const bridgeOnly = [
    "L2_STANDARD_BRIDGE", "L1_EDM_ADDRESS", "L2_EDM_NAME", "L2_EDM_SYMBOL", "EDM_BURN_LEDGER", "L1_EDSD_NAME", "L1_EDSD_SYMBOL",
    "L1_EDSD_ADMIN_ADDRESS", "L1_EDSD_GUARDIAN_ADDRESS", "L1_EDSD_ADMIN_DELAY",
  ];
  if (!env.L1_STANDARD_BRIDGE) {
    const stray = bridgeOnly.filter((name) => env[name] !== undefined && env[name] !== "");
    if (stray.length > 0) {
      throw new Error(
        `${stray.join(", ")} given without L1_STANDARD_BRIDGE: the bridge tokens are deployed only when the rollup's ` +
          "L1StandardBridge proxy is named. Set L1_STANDARD_BRIDGE (with EDMA_L1_RPC_URL and EDMA_L1_MESSENGER), or unset these"
      );
    }
    return undefined;
  }
  if (!env.EDMA_L1_RPC_URL || !env.EDMA_L1_MESSENGER) {
    throw new Error("L1_STANDARD_BRIDGE needs the L1: set EDMA_L1_RPC_URL and EDMA_L1_MESSENGER as well");
  }
  const o = { l1Bridge: B.addressOption(env.L1_STANDARD_BRIDGE, "L1_STANDARD_BRIDGE") };
  if (env.L2_STANDARD_BRIDGE) o.l2Bridge = B.addressOption(env.L2_STANDARD_BRIDGE, "L2_STANDARD_BRIDGE");
  if (env.L1_EDM_ADDRESS) o.l1Edm = B.addressOption(env.L1_EDM_ADDRESS, "L1_EDM_ADDRESS");
  for (const [name, key] of [
    ["L2_EDM_NAME", "l2EdmName"], ["L2_EDM_SYMBOL", "l2EdmSymbol"], ["L1_EDSD_NAME", "l1EdsdName"], ["L1_EDSD_SYMBOL", "l1EdsdSymbol"],
  ]) {
    if (env[name] === undefined || env[name] === "") continue;
    if (env[name].trim() !== env[name] || env[name].length > 64) throw new Error(`${name} must be at most 64 characters with no space at either end, got: "${env[name]}"`);
    o[key] = env[name];
  }
  if (env.EDM_BURN_LEDGER !== undefined && env.EDM_BURN_LEDGER !== "") {
    if (!["0", "1"].includes(env.EDM_BURN_LEDGER)) throw new Error(`EDM_BURN_LEDGER must be 1 or 0, got: ${env.EDM_BURN_LEDGER}`);
    o.withLedger = env.EDM_BURN_LEDGER === "1";
  }
  if (env.L1_EDSD_ADMIN_ADDRESS) o.l1EdsdAdmin = B.addressOption(env.L1_EDSD_ADMIN_ADDRESS, "L1_EDSD_ADMIN_ADDRESS");
  if (env.L1_EDSD_GUARDIAN_ADDRESS) o.l1EdsdGuardian = B.addressOption(env.L1_EDSD_GUARDIAN_ADDRESS, "L1_EDSD_GUARDIAN_ADDRESS");
  if (env.L1_EDSD_ADMIN_DELAY !== undefined && env.L1_EDSD_ADMIN_DELAY !== "") {
    if (!/^\d+$/.test(env.L1_EDSD_ADMIN_DELAY)) throw new Error(`L1_EDSD_ADMIN_DELAY must be a number of seconds, got: ${env.L1_EDSD_ADMIN_DELAY}`);
    o.l1EdsdAdminDelay = BigInt(env.L1_EDSD_ADMIN_DELAY);
  }
  return o;
}

/// Is `address` (a token given as EDM_ADDRESS) an L2EDM of the bridge `l2Bridge`? Returns its
/// description, or null when it is some other token (then nothing about EDM goes into the
/// bridge section).
async function inspectGivenEdm(provider, address, l2Bridge) {
  const token = new E.Contract(address, L2EDM_ABI, provider);
  try {
    if (!(await B.supports(token, B.IFACE_OPTIMISM_MINTABLE))) return null;
    if (!same(await token.bridge(), l2Bridge)) return null;
    const ledger = await token.BURN_LEDGER();
    return {
      address: E.getAddress(address), l1Token: await token.remoteToken(), messenger: await token.MESSENGER(),
      ledger: same(ledger, E.ZeroAddress) ? null : ledger, name: await token.name(), symbol: await token.symbol(),
    };
  } catch (_) {
    return null;
  }
}

/// Read what the bridge leg needs from both chains, apply the defaults, and list why it must be
/// refused (bridge pair and messengers inconsistent with the rest of the deployment, or a rail of
/// script/bridge/lib.js on a public network). Sends nothing.
///
///   chainId          of the L2 (as the deployment sees it)
///   l2Provider       reads the L2            l1Signer   pays on L1 (options.l1.signer)
///   l1Messenger      options.l1.messenger    l2Messenger   the exporter's L2 messenger
///   bridge           the `bridge` option     edmGiven   options.edm (an existing L2 token) or null
///   finalAdmin, guardian, adminDelay, allowEoaAdmin   of the L2 deployment (defaults of L1EDSD)
///   deploysL1Edsd    false when USDvf stays closed (D-30, EDSD_TRANSFERS=closed): no L1EDSD is
///                    deployed, its rails do not apply, and an L1EDSD option given anyway is refused
///                    (default true)
async function resolveBridge(hre, f) {
  const o = f.bridge;
  const l1Provider = f.l1Signer.provider;
  const l1Bridge = B.addressOption(o.l1Bridge, "L1 standard bridge");
  const l2Bridge = o.l2Bridge ? B.addressOption(o.l2Bridge, "L2 standard bridge") : B.L2_STANDARD_BRIDGE;
  const pair = await B.checkBridges(f.l1Signer, f.l2Provider, l1Bridge, l2Bridge);
  const l1ChainId = Number(pair.l1ChainId);
  const l1Deployer = await f.l1Signer.getAddress();
  const local = B.isLocalPair(l1ChainId, f.chainId);

  const refusals = [];
  if (!same(pair.l1Messenger, f.l1Messenger)) {
    refusals.push(
      `EDMA_L1_MESSENGER ${f.l1Messenger} is not the messenger of the L1StandardBridge ${l1Bridge} (${pair.l1Messenger}): ` +
        "PoVMirror and the bridge tokens must listen to the same rollup"
    );
  }
  if (!same(pair.l2Messenger, f.l2Messenger)) {
    refusals.push(
      `the L2 messenger ${f.l2Messenger} is not the messenger of the L2StandardBridge ${l2Bridge} (${pair.l2Messenger})`
    );
  }

  const l1EdsdAdmin = o.l1EdsdAdmin ? B.addressOption(o.l1EdsdAdmin, "L1EDSD admin") : (same(f.finalAdmin, f.deployer) ? l1Deployer : f.finalAdmin);
  const l1EdsdGuardian = o.l1EdsdGuardian ? B.addressOption(o.l1EdsdGuardian, "L1EDSD guardian") : f.guardian;
  const l1EdsdAdminDelay = BigInt(o.l1EdsdAdminDelay ?? f.adminDelay);
  // On every chain (bridgeRefusals says the same on a public one, in its own words).
  if (f.deploysL1Edsd !== false && local && same(l1EdsdGuardian, l1EdsdAdmin)) {
    refusals.push("the guardian of L1EDSD equals its admin: the guardian is a separate, fast key that can only pause");
  }
  // L1EDSD is deployed with the L1 deployer as first admin, which grants the guardian and hands
  // the admin over (deployL1EDSD): a deployer that is also the guardian would keep PAUSER_ROLE.
  if (f.deploysL1Edsd !== false && local && !same(l1EdsdAdmin, l1Deployer) && same(l1EdsdGuardian, l1Deployer)) {
    refusals.push(`the guardian of L1EDSD is the L1 deployer ${l1Deployer}: the deployer's key must end the run with no power of its own`);
  }
  const add = (list) => { for (const why of list) if (!refusals.includes(why)) refusals.push(why); };
  const deploysL1Edsd = f.deploysL1Edsd !== false;
  if (deploysL1Edsd) {
    add(B.bridgeRefusals({
      what: "l1edsd", l1ChainId, l2ChainId: f.chainId, adminDelay: l1EdsdAdminDelay, admin: l1EdsdAdmin,
      adminHasCode: local ? true : (await l1Provider.getCode(l1EdsdAdmin)) !== "0x", allowEoaAdmin: f.allowEoaAdmin,
      guardian: l1EdsdGuardian, nameGiven: Boolean(o.l1EdsdName), symbolGiven: Boolean(o.l1EdsdSymbol),
      // In this flow both keys are the network's own (hardhat.config.js): never a default dev key.
      l1KeyGiven: true, deployer: l1Deployer,
    }));
  } else {
    const given = L1EDSD_OPTIONS.filter(([key]) => o[key] !== undefined).map(([, envName]) => envName);
    if (given.length > 0) {
      refusals.push(
        `${given.join(", ")} given, but USDvf stays closed (EDSD_TRANSFERS=closed, decision D-30): L1EDSD is not deployed in ` +
          "this run. Unset them, or deploy with EDSD_TRANSFERS=open"
      );
    }
  }

  // EDM: deployed here (L2EDM, and the stand-in L1 token on local chains), or given.
  let givenEdm = null;
  if (f.edmGiven) {
    for (const name of ["l1Edm", "l2EdmName", "l2EdmSymbol", "withLedger"]) {
      if (o[name] !== undefined) {
        refusals.push(
          "EDM_ADDRESS (an EDM token that already exists on L2) and the options of a new L2EDM (L1_EDM_ADDRESS, L2_EDM_NAME, " +
            "L2_EDM_SYMBOL, EDM_BURN_LEDGER) exclude each other: give one or the other"
        );
        break;
      }
    }
    givenEdm = await inspectGivenEdm(f.l2Provider, f.edmGiven, l2Bridge);
  } else {
    add(B.bridgeRefusals({
      what: "edm", l1ChainId, l2ChainId: f.chainId, l1EdmGiven: Boolean(o.l1Edm), nameGiven: Boolean(o.l2EdmName),
      symbolGiven: Boolean(o.l2EdmSymbol), ledgerDecided: o.withLedger !== undefined, l1KeyGiven: true, l2KeyGiven: true,
    }));
  }

  return {
    refusals, local, l1ChainId, l2ChainId: f.chainId, l1Bridge, l2Bridge, l1Messenger: pair.l1Messenger, l2Messenger: pair.l2Messenger,
    l1Deployer, l1EdsdAdmin, l1EdsdGuardian, l1EdsdAdminDelay, l1EdsdName: o.l1EdsdName, l1EdsdSymbol: o.l1EdsdSymbol,
    l1Edm: o.l1Edm, l2EdmName: o.l2EdmName, l2EdmSymbol: o.l2EdmSymbol, withLedger: o.withLedger, givenEdm,
    deploysEdm: !f.edmGiven, deploysL1Edsd,
  };
}

/// The `bridge` section of the address file.
///   plan     of resolveBridge       edsd   L2 EDSD address
///   l1Edsd   result of deployL1EDSD, or null: not deployed (USDvf closed, D-30) — then L1EDSD and
///            edsd are null and the section describes the EDM leg only
///   edm      result of deployEdmBridge, or null     given   plan.givenEdm with l1TokenHasBurnSelector, or null
function bridgeSection(plan, { edsd, l1Edsd, edm, given, limits }) {
  let edmPart = null;
  if (edm) {
    edmPart = {
      l1Token: edm.l1Edm.address, l1TokenIsStandIn: edm.l1Edm.standIn, l1TokenHasBurnSelector: edm.l1Edm.hasBurnSelector,
      l2Token: edm.l2Edm.address, name: edm.l2Edm.name, symbol: edm.l2Edm.symbol, decimals: 18,
      ledger: edm.ledger ? edm.ledger.address : null, deployedHere: true,
      l2Deployer: edm.l2Edm.deployer, l1Deployer: edm.ledger ? edm.ledger.deployer : plan.l1Deployer,
      l2DeployTx: edm.l2Edm.deployTx, l2DeployBlock: edm.l2Edm.deployBlock,
      ledgerDeployTx: edm.ledger ? edm.ledger.deployTx : null, ledgerSetL2TokenTx: edm.ledger ? edm.ledger.setL2TokenTx : null,
      standInDeployTx: edm.l1Edm.deployTx,
    };
  } else if (given) {
    edmPart = {
      l1Token: E.getAddress(given.l1Token), l1TokenIsStandIn: false, l1TokenHasBurnSelector: given.l1TokenHasBurnSelector ?? null,
      l2Token: given.address, name: given.name, symbol: given.symbol, decimals: 18,
      ledger: given.ledger ? E.getAddress(given.ledger) : null, deployedHere: false,
      l2Deployer: null, l1Deployer: null, l2DeployTx: null, l2DeployBlock: null, ledgerDeployTx: null, ledgerSetL2TokenTx: null, standInDeployTx: null,
    };
  }
  return {
    l1ChainId: plan.l1ChainId,
    l2ChainId: plan.l2ChainId,
    l1StandardBridge: plan.l1Bridge,
    l2StandardBridge: plan.l2Bridge,
    l1Messenger: E.getAddress(plan.l1Messenger),
    l2Messenger: E.getAddress(plan.l2Messenger),
    // The four token-side contracts by name (null: not part of this deployment).
    L1EDSD: l1Edsd ? l1Edsd.address : null,
    L1EDM: edmPart ? edmPart.l1Token : null,
    L2EDM: edmPart ? edmPart.l2Token : null,
    L1EDMBurnLedger: edmPart ? edmPart.ledger : null,
    edsd: l1Edsd ? {
      l2Token: E.getAddress(edsd), l1Token: l1Edsd.address, name: l1Edsd.name, symbol: l1Edsd.symbol, decimals: 6,
      // admin: the default admin now (the L1 deployer while a hand-over is pending, as
      // accounts.admin of the L2 contracts); pendingAdmin: the final admin until it accepts.
      admin: l1Edsd.admin, pendingAdmin: l1Edsd.pendingAdmin ?? null, adminDelay: l1Edsd.adminDelay, guardian: l1Edsd.guardian,
      guardianGranted: Boolean(l1Edsd.guardianTx),
      pending: [...l1Edsd.pending], deployer: l1Edsd.deployer, deployTx: l1Edsd.deployTx, deployBlock: l1Edsd.deployBlock,
      guardianTx: l1Edsd.guardianTx,
    } : null,
    edm: edmPart,
    gasLimits: {
      bridgeMessage: B.BRIDGE_GAS_LIMIT,
      depositMessage: B.DEPOSIT_GAS_LIMIT,
      burnReport: B.BURN_REPORT_GAS_LIMIT,
      minBurnReport: limits ? limits.min : null,
      maxBurnReport: limits ? limits.max : null,
    },
  };
}

/// Revert data of a failed eth_call, wherever the node put it.
function revertDataOf(error) {
  const inMessage = /return data: (0x[0-9a-fA-F]+)/.exec(String(error?.message || ""));
  const candidates = [error?.data, error?.data?.data, error?.error?.data, error?.error?.data?.data, error?.info?.error?.data, inMessage && inMessage[1]];
  return candidates.find((d) => typeof d === "string" && d.startsWith("0x") && d.length >= 10) || null;
}

/// Would `holder` be allowed to destroy L2EDM with burn(uint256)? Simulated (eth_call from the
/// holder, nothing is sent): the call either succeeds (the holder has EDM) or stops at the
/// balance check of the ERC-20 burn — which is past every permission check. Returns
/// { ok, detail }.
async function holderBurnReachable(provider, token, holder) {
  const iface = new E.Interface(L2EDM_ABI);
  try {
    await provider.call({ from: holder, to: token, data: iface.encodeFunctionData("burn", [1n]) });
    return { ok: true, detail: "the call succeeds" };
  } catch (error) {
    const data = revertDataOf(error);
    let parsed = null;
    try { parsed = data ? iface.parseError(data) : null; } catch (_) { parsed = null; }
    if (parsed && parsed.name === "ERC20InsufficientBalance" && same(parsed.args[0], holder)) {
      return { ok: true, detail: "stops only at the holder's balance" };
    }
    return { ok: false, detail: parsed ? `${parsed.name}(${parsed.args.join(", ")})` : String(error?.shortMessage || error?.message || error).split("\n")[0] };
  }
}

/// The messenger on the other side, as a CrossDomainMessenger names it: `otherMessenger()` (current
/// OP Stack), `OTHER_MESSENGER()` (older releases) or `other()` (the test mock). Throws if none answers.
async function otherMessengerOf(provider, messenger) {
  for (const sig of ["otherMessenger", "OTHER_MESSENGER", "other"]) {
    const c = new E.Contract(messenger, [`function ${sig}() view returns (address)`], provider);
    try {
      return await c[sig]();
    } catch (_) {
      // try the next name
    }
  }
  throw new Error(`the messenger ${messenger} answers neither otherMessenger(), OTHER_MESSENGER() nor other()`);
}

/// Read the `bridge` section of `deployment` back from both chains. `t` are the tools of
/// verifyWiring: { check, read, eq, isTrue, isFalse, log, l1Provider, l2Provider, chainId, publicChain }.
async function verifyBridge(hre, deployment, t) {
  const b = deployment.bridge;
  const c = deployment.contracts || {};
  const { check, read, eq, isTrue, isFalse } = t;
  const l2 = t.l2Provider;
  const addr = (x) => E.isAddress(x || "");
  // No L1EDSD: USDvf was closed when this was deployed (D-30); the section describes the EDM leg.
  const hasL1Edsd = b.L1EDSD !== null && b.L1EDSD !== undefined;

  check(hasL1Edsd ? "bridge section: bridges, messengers and L1EDSD are addresses" : "bridge section: bridges and messengers are addresses (no L1EDSD: USDvf closed)",
    [b.l1StandardBridge, b.l2StandardBridge, b.l1Messenger, b.l2Messenger, ...(hasL1Edsd ? [b.L1EDSD] : [])].every(addr));
  check("bridge section is for this L2 chain", Number(b.l2ChainId) === t.chainId, `the file says ${b.l2ChainId}`);
  check("bridge section agrees with itself (flat addresses == detailed entries)",
    (hasL1Edsd ? same(b.L1EDSD, b.edsd?.l1Token) && same(b.edsd?.l2Token, c.EDSD) : b.edsd === null) &&
      (b.edm ? same(b.L2EDM, b.edm.l2Token) && same(b.L1EDM, b.edm.l1Token) && same(b.L1EDMBurnLedger || E.ZeroAddress, b.edm.ledger || E.ZeroAddress)
        : b.L2EDM === null && b.L1EDM === null && b.L1EDMBurnLedger === null));
  check("bridge messages: gas limits recorded", Number(b.gasLimits?.bridgeMessage) >= 100_000 && Number(b.gasLimits?.burnReport) >= 100_000);
  if (![b.l1StandardBridge, b.l2StandardBridge, b.l1Messenger, b.l2Messenger, ...(hasL1Edsd ? [b.L1EDSD] : [])].every(addr)) return;

  // ── L2 side ───────────────────────────────────────────────────────────────
  const l2Bridge = new E.Contract(b.l2StandardBridge, B.BRIDGE_ABI, l2);
  await read("L2StandardBridge has code", () => l2.getCode(b.l2StandardBridge), (code) => code !== "0x", "contract code");
  await eq("L2StandardBridge.otherBridge == L1StandardBridge", () => l2Bridge.otherBridge(), b.l1StandardBridge);
  await eq("L2StandardBridge.messenger == L2 messenger", () => l2Bridge.messenger(), b.l2Messenger);
  await eq("the exporter and the bridge use the same L2 messenger", async () => (deployment.export || {}).l2Messenger, b.l2Messenger);
  const edsdToken = new E.Contract(c.EDSD, B.TOKEN_ABI, l2);
  // What the L2 bridge asks EDSD: not a bridge-mintable token, so it is escrowed, never burned.
  await isFalse("USDvf (L2) does not claim IOptimismMintableERC20 (the bridge escrows it)", () => B.supports(edsdToken, B.IFACE_OPTIMISM_MINTABLE));
  await isFalse("USDvf (L2) does not claim ILegacyMintableERC20", () => B.supports(edsdToken, B.IFACE_LEGACY_MINTABLE));

  const edm = b.edm;
  if (edm) {
    const token = new E.Contract(edm.l2Token, L2EDM_ABI, l2);
    await eq("contracts.EDM == L2EDM", async () => c.EDM, edm.l2Token);
    await eq("BurnReserve.edm == L2EDM", async () => (await hre.ethers.getContractAt("BurnReserve", c.BurnReserve)).edm(), edm.l2Token);
    check("deployment.burn says the EDM is the L2EDM, not a mock", (deployment.burn || {}).edmKind === "L2EDM" && (deployment.burn || {}).edmIsMock === false);
    await eq("L2EDM.bridge == L2StandardBridge", () => token.bridge(), b.l2StandardBridge);
    await eq("L2EDM.l2Bridge (legacy getter) == L2StandardBridge", () => token.l2Bridge(), b.l2StandardBridge);
    await eq("L2EDM.remoteToken == EDM on L1", () => token.remoteToken(), edm.l1Token);
    await eq("L2EDM.l1Token (legacy getter) == EDM on L1", () => token.l1Token(), edm.l1Token);
    await eq("L2EDM.MESSENGER == L2 messenger", () => token.MESSENGER(), b.l2Messenger);
    await eq(`L2EDM.BURN_LEDGER == ${edm.ledger || "none"}`, () => token.BURN_LEDGER(), edm.ledger || E.ZeroAddress);
    await isTrue("L2EDM answers ERC-165 IOptimismMintableERC20 (the bridge mints and burns it)", () => B.supports(token, B.IFACE_OPTIMISM_MINTABLE));
    await isTrue("L2EDM answers ERC-165 ILegacyMintableERC20 (the legacy withdraw path)", () => B.supports(token, B.IFACE_LEGACY_MINTABLE));
    await read("L2EDM has 18 decimals", () => token.decimals(), (d) => Number(d) === 18, 18);
    await read(`L2EDM name and symbol are "${edm.name}" / ${edm.symbol}`, async () => [await token.name(), await token.symbol()],
      ([n, s]) => n === edm.name && s === edm.symbol, `${edm.name} / ${edm.symbol}`);
    await read("L2EDM.MIN_REPORT_GAS_LIMIT ≤ the recorded burn-report gas limit ≤ MAX_REPORT_GAS_LIMIT",
      async () => [await token.MIN_REPORT_GAS_LIMIT(), await token.MAX_REPORT_GAS_LIMIT()],
      ([min, max]) => Number(min) <= Number(b.gasLimits.burnReport) && Number(b.gasLimits.burnReport) <= Number(max) &&
        Number(b.gasLimits.minBurnReport) === Number(min) && Number(b.gasLimits.maxBurnReport) === Number(max),
      `${b.gasLimits.minBurnReport}..${b.gasLimits.maxBurnReport}`);
    // The reserve's EDM is burnable by its holder: a close destroys it in supply, nothing goes to the sink.
    const reserve = await hre.ethers.getContractAt("BurnReserve", c.BurnReserve);
    await read("L2EDM.burn(uint256) is open to the BurnReserve (simulated from the reserve: stops at most at its balance)",
      () => holderBurnReachable(l2, edm.l2Token, c.BurnReserve), (r) => r.ok, "a burn that reaches the balance check");
    await read("BurnReserve.totalEdmSunk == 0 (every EDM burned so far left the supply; the sink path was never taken)",
      () => reserve.totalEdmSunk(), (v) => v === 0n, 0);
    await read("BurnReserve: the sink holds no EDM", () => reserve.burnedBalance(), (v) => v === 0n, 0);
    await read("BurnReserve.totalEdmBurned == totalEdmDestroyedInSupply",
      async () => [await reserve.totalEdmBurned(), await reserve.totalEdmDestroyedInSupply()], ([burned, destroyed]) => burned === destroyed, "equal");
  } else {
    check("no EDM pairing is described: the deployment's EDM is not an L2EDM of this bridge", b.L2EDM === null);
  }

  // ── L1 side ───────────────────────────────────────────────────────────────
  if (!t.l1Provider) {
    check("bridge tokens read back from L1", false, "no L1 provider given: the L1 side could not be verified");
    return;
  }
  const l1 = t.l1Provider;
  await read(`bridge: L1 is chain ${b.l1ChainId}`, async () => (await l1.getNetwork()).chainId, (v) => Number(v) === Number(b.l1ChainId), b.l1ChainId);
  check("bridge: L1 and L2 chain ids belong together (both local, or both public)",
    B.isLocalPair(b.l1ChainId, b.l2ChainId) || (!B.LOCAL_L1_CHAIN_IDS.includes(Number(b.l1ChainId)) && !B.LOCAL_L2_CHAIN_IDS.includes(Number(b.l2ChainId))));
  const l1Bridge = new E.Contract(b.l1StandardBridge, B.BRIDGE_ABI, l1);
  await read("L1StandardBridge has code", () => l1.getCode(b.l1StandardBridge), (code) => code !== "0x", "contract code");
  await eq("L1StandardBridge.otherBridge == L2StandardBridge", () => l1Bridge.otherBridge(), b.l2StandardBridge);
  await eq("L1StandardBridge.messenger == L1 messenger", () => l1Bridge.messenger(), b.l1Messenger);
  if ((deployment.export || {}).l1) {
    await eq("PoVMirror and the bridge listen to the same L1 messenger", async () => deployment.export.l1.messenger, b.l1Messenger);
    await read("the bridge section and the mirror name the same L1 chain", async () => deployment.export.l1.chainId,
      (v) => Number(v) === Number(b.l1ChainId), b.l1ChainId);
  }
  // The L1 messenger relays only messages of its own L2 messenger: what L1EDSD (through the
  // bridge) and the burn ledger accept comes from this rollup and no other.
  await eq("the L1 messenger's counterpart is this L2's messenger (messages of this rollup only)",
    () => otherMessengerOf(l1, b.l1Messenger), b.l2Messenger);

  if (hasL1Edsd) await verifyL1Edsd();
  else t.log("     · no L1EDSD in the bridge section: USDvf was closed at deployment (D-30); the EDM leg is checked alone");
  if (edm) await verifyL1Edm();
  return;

  async function verifyL1Edsd() {
    // L1EDSD
    const s = b.edsd || {};
    const l1Edsd = new E.Contract(b.L1EDSD, L1EDSD_ABI, l1);
    await read(`L1EDSD has code on L1 at ${b.L1EDSD}`, () => l1.getCode(b.L1EDSD), (code) => code !== "0x", "contract code");
    await eq("L1EDSD.bridge == L1StandardBridge", () => l1Edsd.bridge(), b.l1StandardBridge);
    await eq("L1EDSD.remoteToken == USDvf on L2", () => l1Edsd.remoteToken(), c.EDSD);
    await read("L1EDSD has 6 decimals, as USDvf", () => l1Edsd.decimals(), (d) => Number(d) === 6, 6);
    await isTrue("L1EDSD answers ERC-165 IOptimismMintableERC20 (the L1 bridge mints and burns it)", () => B.supports(l1Edsd, B.IFACE_OPTIMISM_MINTABLE));
    await isFalse("L1EDSD does not answer ILegacyMintableERC20 (the bridge pairs it through remoteToken)", () => B.supports(l1Edsd, B.IFACE_LEGACY_MINTABLE));
    await read(`L1EDSD name and symbol are "${s.name}" / ${s.symbol}`, async () => [await l1Edsd.name(), await l1Edsd.symbol()],
      ([n, sym]) => n === s.name && sym === s.symbol, `${s.name} / ${s.symbol}`);
    // As the L2 contracts in verifyWiring: `admin` is the default admin now, `pendingAdmin` the
    // final admin while it has not accepted the hand-over the deployer started.
    const finalL1Admin = s.pendingAdmin || s.admin;
    await eq("L1EDSD.defaultAdmin == its recorded admin", () => l1Edsd.defaultAdmin(), s.admin);
    await read(`L1EDSD.defaultAdminDelay == ${s.adminDelay} s`, () => l1Edsd.defaultAdminDelay(), (d) => Number(d) === Number(s.adminDelay), s.adminDelay);
    await read(`L1EDSD.pendingDefaultAdmin == ${s.pendingAdmin || "none"}`, () => l1Edsd.pendingDefaultAdmin(),
      (p) => same(p[0], s.pendingAdmin || E.ZeroAddress), s.pendingAdmin || "none");
    check("L1EDSD: a guardian is recorded and is not the admin", addr(s.guardian) && !same(s.guardian, s.admin) && !same(s.guardian, finalL1Admin),
      `guardian ${s.guardian}`);
    // L1EDSD must have a pauser on every network: a guardian without PAUSER_ROLE is a failure,
    // never a "to do" for the admin.
    check("L1EDSD: the guardian's PAUSER_ROLE was granted in the deployment", s.guardianGranted === true && Boolean(s.guardianTx),
      "bridge.edsd.guardianGranted is not true: L1EDSD was deployed without a pauser");
    if (addr(s.guardian)) {
      await isTrue("L1EDSD: guardian holds PAUSER_ROLE", async () => l1Edsd.hasRole(await l1Edsd.PAUSER_ROLE(), s.guardian));
      await isFalse("L1EDSD: guardian does not hold DEFAULT_ADMIN_ROLE", async () => l1Edsd.hasRole(await l1Edsd.DEFAULT_ADMIN_ROLE(), s.guardian));
    }
    await isFalse("L1EDSD: admin does not hold PAUSER_ROLE", async () => l1Edsd.hasRole(await l1Edsd.PAUSER_ROLE(), finalL1Admin));
    await isFalse("L1EDSD is not paused", () => l1Edsd.paused());
    if (t.publicChain || s.pendingAdmin || (s.deployer && !same(s.deployer, finalL1Admin))) {
      await isFalse("L1EDSD: its deployer does not hold PAUSER_ROLE", async () => l1Edsd.hasRole(await l1Edsd.PAUSER_ROLE(), s.deployer));
      // The default admin cannot be renounced: either it has left the deployer already, or its
      // hand-over to the final admin is pending (listed in bridge.edsd.pending).
      await read(`L1EDSD: its deployer is not the default admin (or its hand-over to ${s.pendingAdmin || "the final admin"} is pending)`,
        async () => [await l1Edsd.defaultAdmin(), (await l1Edsd.pendingDefaultAdmin())[0]],
        ([current, next]) => !same(current, s.deployer) || (Boolean(s.pendingAdmin) && same(next, s.pendingAdmin) &&
          Array.isArray(s.pending) && s.pending.some((p) => p.includes("acceptDefaultAdminTransfer"))),
        "another admin, or a pending hand-over");
    }
    if (t.publicChain) {
      check("L1EDSD: the admin delay is not zero (public network)", Number(s.adminDelay) > 0);
      await read("L1EDSD: the admin has code on L1 (or a single key was accepted explicitly)", () => l1.getCode(finalL1Admin),
        (code) => code !== "0x" || Boolean(deployment.config?.allowEoaAdmin), "contract code");
    }
    // Supply: one L1EDSD for every EDSD the L2 bridge holds for the pair, never more (less while a
    // withdrawal is on its way to L1).
    await read("L1EDSD.totalSupply ≤ L2StandardBridge.deposits(EDSD, L1EDSD) (never more on L1 than escrowed on L2)",
      async () => [await l1Edsd.totalSupply(), await l2Bridge.deposits(c.EDSD, b.L1EDSD)], ([supply, escrow]) => supply <= escrow, "supply ≤ escrow");
  }

  async function verifyL1Edm() {
    const l1Edm = new E.Contract(edm.l1Token, B.TOKEN_ABI, l1);
    const token = new E.Contract(edm.l2Token, L2EDM_ABI, l2);
    await read(`EDM (L1) has code at ${edm.l1Token}`, () => l1.getCode(edm.l1Token), (code) => code !== "0x", "contract code");
    await read("EDM (L1) has 18 decimals", () => l1Edm.decimals(), (d) => Number(d) === 18, 18);
    await isFalse("EDM (L1) is not bridge-mintable (the L1 bridge escrows it)",
      async () => (await B.supports(l1Edm, B.IFACE_OPTIMISM_MINTABLE)) || (await B.supports(l1Edm, B.IFACE_LEGACY_MINTABLE)));
    check("a stand-in L1 EDM is never on a public Ethereum network (local chains, or a private rehearsal L1)",
      !edm.l1TokenIsStandIn || B.isLocalPair(b.l1ChainId, b.l2ChainId) || !B.PUBLIC_L1_CHAIN_IDS.includes(Number(b.l1ChainId)));
    // Escrow ≥ L2 supply + burned on L2 (more while a deposit is on its way to L2).
    await read("L1StandardBridge.deposits(EDM, L2EDM) ≥ L2EDM.totalSupply + L2EDM.totalBurned",
      async () => [await l1Bridge.deposits(edm.l1Token, edm.l2Token), await token.totalSupply(), await token.totalBurned()],
      ([escrow, supply, burned]) => escrow >= supply + burned, "escrow ≥ supply + burned");
    if (edm.ledger) {
      const ledger = new E.Contract(edm.ledger, LEDGER_ABI, l1);
      await read(`L1EDMBurnLedger has code on L1 at ${edm.ledger}`, () => l1.getCode(edm.ledger), (code) => code !== "0x", "contract code");
      // Authentication of a burn report: only the L1 messenger, only relaying a message of L2EDM.
      await eq("L1EDMBurnLedger.MESSENGER == L1 messenger", () => ledger.MESSENGER(), b.l1Messenger);
      await eq("L1EDMBurnLedger.l2Token == L2EDM (one-time setter used)", () => ledger.l2Token(), edm.l2Token);
      await eq("L1EDMBurnLedger.BRIDGE == L1StandardBridge", () => ledger.BRIDGE(), b.l1StandardBridge);
      await eq("L1EDMBurnLedger.EDM == EDM on L1", () => ledger.EDM(), edm.l1Token);
      await read("L1EDMBurnLedger.burnedOnL2 ≤ L2EDM.totalBurned (the ledger never overstates)",
        async () => [await ledger.burnedOnL2(), await token.totalBurned()], ([onL1, onL2]) => onL1 <= onL2, "ledger ≤ L2 counter");
    } else {
      t.log("     · L2EDM has no burn ledger (EDM_BURN_LEDGER=0): burns on L2 are not mirrored to L1, reportBurned reverts");
    }
  }
}

module.exports = {
  L2EDM_ABI, LEDGER_ABI, L1EDSD_ABI, L1EDSD_OPTIONS,
  bridgeOptionsFromEnv, resolveBridge, inspectGivenEdm, bridgeSection, verifyBridge, holderBurnReachable, revertDataOf, otherMessengerOf,
};
