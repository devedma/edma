// Deployment logic of EDMA L2, as functions: script/Deploy.s.js is the command-line wrapper,
// test/deploy/ runs the same code in-process. Not a runnable script.
//
//   deployAll(hre, options)             deploy and wire the whole set, verify, return the deployment
//   verifyWiring(hre, deployment, opts) read every address and role back from chain; throws on mismatch
//   optionsFromEnv(hre)                 the options of deployAll, from environment variables
const { ethers: E } = require("ethers");
const {
  APP_NAME, APP_ID, FACT_TYPES, ROLES, PURPOSES, SCHEMA_IDS, SCHEMA_ROLES, MAX_AGE_SECONDS,
  ENERGY_APP_NAME, ENERGY_APP_ID, ENERGY_FACT_TYPES, ENERGY_PURPOSES, ENERGY_ROLES, ENERGY_SCHEMA_IDS, ENERGY_SCHEMAS,
  devWallet, TRADE_DEMO_ATTESTORS, ENERGY_DEMO_ATTESTORS, LOCAL_CHAIN_IDS, L2_MESSENGER, id,
} = require("./common");

const MAINNET_CHAIN_ID = 7411;
const DEFAULT_MAX_BUYBACK = E.parseUnits("50000", 6); // EDSD one buyback may take out
const DEFAULT_BUYBACK_WINDOW = 7 * 24 * 3600;         // seconds a buyback has to be closed
const MAX_UINT48 = (1n << 48n) - 1n;

const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

function addressOption(value, what) {
  if (!E.isAddress(value)) throw new Error(`${what} is not a valid address: ${value}`);
  if (same(value, E.ZeroAddress)) throw new Error(`${what} must not be the zero address`);
  return E.getAddress(value);
}

/// The demo attestors of both applications with their addresses (public development keys).
function demoAttestors() {
  const resolve = (a, roles) => ({
    who: a.who, role: a.role, roleId: roles[a.role], address: devWallet(a.signerIndex).address,
    signerIndex: a.signerIndex, organisation: a.org, orgId: id(a.org),
  });
  return {
    trade: TRADE_DEMO_ATTESTORS.map((a) => resolve(a, ROLES)),
    energy: ENERGY_DEMO_ATTESTORS.map((a) => resolve(a, ENERGY_ROLES)),
  };
}

function energySchema(name) {
  const s = ENERGY_SCHEMAS[name];
  return {
    requiredRoles: s.roles.map((r) => ENERGY_ROLES[r]),
    minAttestations: s.roles.length,
    maxAgeSeconds: s.maxAgeSeconds,
    factType: ENERGY_FACT_TYPES[s.factType],
    purpose: ENERGY_PURPOSES[s.purpose],
    globalFact: true,
    active: true,
  };
}

function tradeSchema(name) {
  return {
    requiredRoles: SCHEMA_ROLES[name].map((r) => ROLES[r]),
    minAttestations: SCHEMA_ROLES[name].length,
    maxAgeSeconds: MAX_AGE_SECONDS,
    factType: FACT_TYPES.BILL_OF_LADING,
    purpose: PURPOSES[name],
    globalFact: true,
    active: true,
  };
}

/// Options of deployAll from the environment (see script/Deploy.s.js for the list).
function optionsFromEnv(hre, env = process.env) {
  const { ethers } = hre;
  const options = {};
  if (env.BURN_RESERVE_ADDRESS) {
    throw new Error(
      "BURN_RESERVE_ADDRESS is no longer supported: the BurnReserve contract is deployed by this script " +
        "and becomes the burn reserve of TradeSettlement. Unset the variable."
    );
  }
  if (env.TREASURY_ADDRESS) options.treasury = addressOption(env.TREASURY_ADDRESS, "TREASURY_ADDRESS");
  if (env.GUARDIAN_ADDRESS) options.guardian = addressOption(env.GUARDIAN_ADDRESS, "GUARDIAN_ADDRESS");
  if (env.OPERATOR_ADDRESS) options.operator = addressOption(env.OPERATOR_ADDRESS, "OPERATOR_ADDRESS");
  if (env.APP_OWNER_ADDRESS) options.appOwner = addressOption(env.APP_OWNER_ADDRESS, "APP_OWNER_ADDRESS");
  if (env.EDM_ADDRESS) options.edm = addressOption(env.EDM_ADDRESS, "EDM_ADDRESS");
  if (env.EDMA_L2_MESSENGER) options.l2Messenger = addressOption(env.EDMA_L2_MESSENGER, "EDMA_L2_MESSENGER");
  if (env.ADMIN_DELAY !== undefined && env.ADMIN_DELAY !== "") {
    if (!/^\d+$/.test(env.ADMIN_DELAY)) throw new Error(`ADMIN_DELAY must be a number of seconds, got: ${env.ADMIN_DELAY}`);
    options.adminDelay = BigInt(env.ADMIN_DELAY);
  }
  if (env.BURN_MAX_BUYBACK_EDSD) {
    if (!/^\d+(\.\d{1,6})?$/.test(env.BURN_MAX_BUYBACK_EDSD)) {
      throw new Error(`BURN_MAX_BUYBACK_EDSD must be an amount of EDSD (e.g. 50000), got: ${env.BURN_MAX_BUYBACK_EDSD}`);
    }
    options.maxBuybackAmount = E.parseUnits(env.BURN_MAX_BUYBACK_EDSD, 6);
  }
  if (env.BURN_BUYBACK_WINDOW_SECONDS) {
    if (!/^\d+$/.test(env.BURN_BUYBACK_WINDOW_SECONDS)) {
      throw new Error(`BURN_BUYBACK_WINDOW_SECONDS must be a number of seconds, got: ${env.BURN_BUYBACK_WINDOW_SECONDS}`);
    }
    options.buybackWindow = BigInt(env.BURN_BUYBACK_WINDOW_SECONDS);
  }
  if (env.EDMA_DEMO_ATTESTORS) {
    if (!["true", "false"].includes(env.EDMA_DEMO_ATTESTORS)) throw new Error("EDMA_DEMO_ATTESTORS must be true or false");
    options.demoAttestors = env.EDMA_DEMO_ATTESTORS === "true";
  }
  // L1 leg (PoVMirror). Both variables or neither.
  if (env.EDMA_L1_RPC_URL || env.EDMA_L1_MESSENGER) {
    if (!env.EDMA_L1_RPC_URL || !env.EDMA_L1_MESSENGER) {
      throw new Error("set both EDMA_L1_RPC_URL and EDMA_L1_MESSENGER to deploy PoVMirror on L1, or neither");
    }
    let key = env.EDMA_L1_DEPLOYER_KEY;
    if (!key) {
      const accounts = hre.network.config.accounts;
      if (!Array.isArray(accounts) || typeof accounts[0] !== "string") {
        throw new Error(
          "no key for the L1 deployment: set EDMA_L1_DEPLOYER_KEY (this network has no private keys in hardhat.config.js)"
        );
      }
      key = accounts[0];
    }
    const provider = new ethers.JsonRpcProvider(env.EDMA_L1_RPC_URL);
    options.l1 = {
      signer: new ethers.Wallet(key, provider),
      messenger: addressOption(env.EDMA_L1_MESSENGER, "EDMA_L1_MESSENGER"),
      rpcUrl: env.EDMA_L1_RPC_URL,
    };
  }
  return options;
}

/// Deploy and wire everything. All transactions are sent by the first signer, which becomes the
/// admin of every contract. Returns { deployment, checks }.
///
/// options:
///   treasury, guardian   addresses (default: signers #5 and #6; required when the network has fewer)
///   operator             operator of TradeSettlement, EnergyApplication and BurnReserve, and EDSD
///                        redeemer (default: the deployer)
///   appOwner             when set and different from the deployer: both PoV applications are
///                        configured by the deployer and then handed over with the two-step
///                        transfer (transferApplication; the new owner must call acceptApplication)
///   adminDelay           seconds, for every AccessControlDefaultAdminRules contract (default 0)
///   edm                  address of the EDM token on this chain; default: deploy MockBridgedEDM
///                        (refused on mainnet)
///   maxBuybackAmount, buybackWindow   BurnReserve bounds (default 50,000 EDSD, 7 days)
///   l2Messenger          default: the OP Stack predeploy 0x42…07
///   l1                   { signer, messenger }: deploy PoVMirror with `signer` (connected to L1)
///                        and wire exporter ↔ mirror; without it the mirror stays unset
///   demoAttestors        admit the public demo attestor keys (default: only on local chains)
///   log                  function(string) for progress (default console.log; pass () => {} to silence)
async function deployAll(hre, options = {}) {
  const { ethers } = hre;
  const log = options.log || console.log;
  let stepNo = 0;
  const step = (title) => log(`\n[${String(++stepNo).padStart(2, "0")}] ${title}`);

  const signers = await ethers.getSigners();
  if (signers.length === 0) throw new Error("no signer configured for this network");
  const deployer = signers[0];
  const admin = deployer.address;
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  const isLocal = LOCAL_CHAIN_IDS.includes(chainId);

  const fallback = (value, signer, what, envName) => {
    if (value) return addressOption(value, what);
    if (!signer) throw new Error(`no ${what} address: set ${envName} (this network has fewer than 7 signers)`);
    return signer.address;
  };
  const treasury = fallback(options.treasury, signers[5], "treasury", "TREASURY_ADDRESS");
  const guardian = fallback(options.guardian, signers[6], "guardian", "GUARDIAN_ADDRESS");
  const operator = options.operator ? addressOption(options.operator, "operator") : admin;
  const appOwner = options.appOwner ? addressOption(options.appOwner, "application owner") : admin;
  const adminDelay = BigInt(options.adminDelay ?? 0);
  if (adminDelay < 0n || adminDelay > MAX_UINT48) throw new Error(`admin delay out of range: ${adminDelay}`);
  const maxBuybackAmount = BigInt(options.maxBuybackAmount ?? DEFAULT_MAX_BUYBACK);
  const buybackWindow = BigInt(options.buybackWindow ?? DEFAULT_BUYBACK_WINDOW);
  const l2Messenger = options.l2Messenger ? addressOption(options.l2Messenger, "L2 messenger") : L2_MESSENGER;
  const withDemoAttestors = options.demoAttestors ?? isLocal;
  if (withDemoAttestors && !isLocal) {
    throw new Error(`the demo attestors are public development keys: refusing to admit them on chain ${chainId}`);
  }
  if (same(guardian, admin)) {
    throw new Error("the guardian must be a different account from the admin (it is the fast pause key)");
  }
  if (!options.edm && chainId === MAINNET_CHAIN_ID) {
    throw new Error("EDM_ADDRESS is required on mainnet: a mock EDM token is never deployed there");
  }

  log("EDMA L2 — deployment");
  log("─".repeat(72));
  log(`  network       ${hre.network.name} (chain ${chainId})`);
  log(`  deployer      ${admin}  (admin of every contract)`);
  log(`  balance       ${ethers.formatEther(await ethers.provider.getBalance(admin))} ETH`);
  log(`  operator      ${operator}`);
  log(`  guardian      ${guardian}  (pause only)`);
  log(`  treasury      ${treasury}`);
  log(`  admin delay   ${adminDelay} s`);
  log(`  EDM token     ${options.edm ? options.edm : "none given → a mock (MockBridgedEDM) is deployed"}`);
  log(`  L1 mirror     ${options.l1 ? `deploy through ${options.l1.rpcUrl || "the given L1 signer"}` : "not deployed (mirror left unset)"}`);

  const deploy = async (name, args = [], signer = deployer) => {
    const factory = await ethers.getContractFactory(name, signer);
    const contract = await factory.deploy(...args);
    await contract.waitForDeployment();
    log(`     → ${name}: ${await contract.getAddress()}  (tx ${contract.deploymentTransaction().hash})`);
    return contract;
  };
  const send = async (label, txPromise) => {
    const tx = await txPromise;
    const receipt = await tx.wait();
    if (!receipt || receipt.status !== 1) throw new Error(`${label}: transaction ${tx.hash} failed`);
    log(`     ✓ ${label}  (tx ${tx.hash})`);
    return receipt;
  };

  // ── PoV core ──────────────────────────────────────────────────────────────
  step("PoV core: PoVRegistry → OneClaimLedger → PoVGate");
  const registry = await deploy("PoVRegistry", [admin]);
  const ledger = await deploy("OneClaimLedger");
  const gate = await deploy("PoVGate", [await registry.getAddress(), await ledger.getAddress()]);
  const gateAddr = await gate.getAddress();

  step("Fix the gate in the ledger and the registry (one-time); name the guardian");
  await send("OneClaimLedger.setGate", ledger.setGate(gateAddr));
  await send("PoVRegistry.setGate", registry.setGate(gateAddr));
  await send(`PoVRegistry.setGuardian(${guardian})`, registry.setGuardian(guardian));

  // ── Money ─────────────────────────────────────────────────────────────────
  step("EDSD and FeeRouter");
  const edsd = await deploy("EDSD", [admin, adminDelay]);
  const edsdAddr = await edsd.getAddress();
  const feeRouter = await deploy("FeeRouter", [admin]);

  step("EDM token and BurnReserve");
  let edmAddr;
  let edmIsMock = false;
  if (options.edm) {
    edmAddr = addressOption(options.edm, "EDM token");
    if ((await ethers.provider.getCode(edmAddr)) === "0x") throw new Error(`the EDM token ${edmAddr} has no code on chain ${chainId}`);
    log(`     · EDM token given: ${edmAddr}`);
  } else {
    // Stand-in for EDM as it will exist on L2 (an OptimismMintableERC20): only the "bridge" mints,
    // holders cannot burn, so BurnReserve destroys through its sink. The deployer plays the bridge.
    const edm = await deploy("MockBridgedEDM", [admin]);
    edmAddr = await edm.getAddress();
    edmIsMock = true;
  }
  const burnReserve = await deploy("BurnReserve", [edsdAddr, edmAddr, admin, adminDelay, maxBuybackAmount, buybackWindow]);
  const burnReserveAddr = await burnReserve.getAddress();

  // ── Trade application ─────────────────────────────────────────────────────
  step("Trade application: fact type, application, fact-type permission");
  await send("registerFactType(BILL_OF_LADING)", registry.registerFactType(FACT_TYPES.BILL_OF_LADING, true));
  await send(`registerApplication("${APP_NAME}")`, registry.registerApplication(APP_ID, admin, APP_NAME));
  await send(
    "setFactTypeApplication(BILL_OF_LADING, trade app)",
    registry.setFactTypeApplication(FACT_TYPES.BILL_OF_LADING, APP_ID, true)
  );

  step("TradeSettlement (burn reserve = the BurnReserve contract)");
  const settlement = await deploy("TradeSettlement", [
    gateAddr, edsdAddr, await feeRouter.getAddress(), APP_ID, admin, adminDelay, treasury, burnReserveAddr,
  ]);
  const settlementAddr = await settlement.getAddress();

  step("Wire TradeSettlement, EDSD and BurnReserve: consumer, roles, guardian");
  const CONTROLLER_ROLE = await edsd.CONTROLLER_ROLE();
  const REDEEMER_ROLE = await edsd.REDEEMER_ROLE();
  const PAUSER_ROLE = await edsd.PAUSER_ROLE();
  const OPERATOR_ROLE = await settlement.OPERATOR_ROLE();
  await send("PoVRegistry.setConsumer(trade app, TradeSettlement)", registry.setConsumer(APP_ID, settlementAddr, true));
  await send("EDSD.grantRole(CONTROLLER_ROLE, TradeSettlement)", edsd.grantRole(CONTROLLER_ROLE, settlementAddr));
  await send("EDSD.grantRole(REDEEMER_ROLE, operator)", edsd.grantRole(REDEEMER_ROLE, operator));
  await send("EDSD.grantRole(PAUSER_ROLE, guardian)", edsd.grantRole(PAUSER_ROLE, guardian));
  await send("TradeSettlement.grantRole(OPERATOR_ROLE, operator)", settlement.grantRole(OPERATOR_ROLE, operator));
  await send("TradeSettlement.grantRole(PAUSER_ROLE, guardian)", settlement.grantRole(await settlement.PAUSER_ROLE(), guardian));
  await send("BurnReserve.grantRole(OPERATOR_ROLE, operator)", burnReserve.grantRole(await burnReserve.OPERATOR_ROLE(), operator));
  await send("BurnReserve.grantRole(PAUSER_ROLE, guardian)", burnReserve.grantRole(await burnReserve.PAUSER_ROLE(), guardian));

  step("Schemas of the trade application");
  for (const name of Object.keys(SCHEMA_IDS)) {
    await send(
      `setSchema(TRADE_${name}_V1)  roles [${SCHEMA_ROLES[name].join(", ")}]`,
      registry.setSchema(APP_ID, SCHEMA_IDS[name], tradeSchema(name))
    );
  }

  // ── Energy application ────────────────────────────────────────────────────
  step("Energy application: fact types, application, fact-type permissions");
  for (const [name, factType] of Object.entries(ENERGY_FACT_TYPES)) {
    await send(`registerFactType(${name})`, registry.registerFactType(factType, true));
  }
  await send(`registerApplication("${ENERGY_APP_NAME}")`, registry.registerApplication(ENERGY_APP_ID, admin, ENERGY_APP_NAME));
  for (const [name, factType] of Object.entries(ENERGY_FACT_TYPES)) {
    await send(
      `setFactTypeApplication(${name}, energy app)`,
      registry.setFactTypeApplication(factType, ENERGY_APP_ID, true)
    );
  }

  step("EnergyLedger, EnergyCertificate, EnergyApplication");
  const energyLedger = await deploy("EnergyLedger", [admin]);
  const energyCertificate = await deploy("EnergyCertificate", [admin]);
  const energyApp = await deploy("EnergyApplication", [
    gateAddr, await energyLedger.getAddress(), await energyCertificate.getAddress(), ENERGY_APP_ID, admin, adminDelay,
  ]);
  const energyAppAddr = await energyApp.getAddress();

  step("Wire the energy application: minter, consumer, schemas, roles");
  await send("EnergyLedger.setApplication (one-time)", energyLedger.setApplication(energyAppAddr));
  await send("EnergyCertificate.setApplication (one-time)", energyCertificate.setApplication(energyAppAddr));
  await send("PoVRegistry.setConsumer(energy app, EnergyApplication)", registry.setConsumer(ENERGY_APP_ID, energyAppAddr, true));
  for (const name of Object.keys(ENERGY_SCHEMA_IDS)) {
    await send(
      `setSchema(ENERGY_${name}_V1)  roles [${ENERGY_SCHEMAS[name].roles.join(", ")}]`,
      registry.setSchema(ENERGY_APP_ID, ENERGY_SCHEMA_IDS[name], energySchema(name))
    );
  }
  await send("EnergyApplication.setMeterSchema", energyApp.setMeterSchema(ENERGY_SCHEMA_IDS.METER_WINDOW));
  await send("EnergyApplication.setCarbonSchema", energyApp.setCarbonSchema(ENERGY_SCHEMA_IDS.CARBON));
  await send("EnergyApplication.setSerialBindSchema", energyApp.setSerialBindSchema(ENERGY_SCHEMA_IDS.CLE_BIND));
  await send("EnergyApplication.grantRole(OPERATOR_ROLE, operator)", energyApp.grantRole(await energyApp.OPERATOR_ROLE(), operator));
  await send("EnergyApplication.grantRole(PAUSER_ROLE, guardian)", energyApp.grantRole(await energyApp.PAUSER_ROLE(), guardian));

  // ── Demo attestors ────────────────────────────────────────────────────────
  const attestors = withDemoAttestors ? demoAttestors() : { trade: [], energy: [] };
  if (withDemoAttestors) {
    step("Admit the demo attestors (public development keys; local chains only)");
    for (const [appName, appId, list] of [["trade", APP_ID, attestors.trade], ["energy", ENERGY_APP_ID, attestors.energy]]) {
      for (const a of list) {
        await send(
          `admit ${a.who} ${a.address} as ${a.role} in the ${appName} application`,
          registry.admitAttestor(appId, a.address, a.orgId, [a.roleId])
        );
      }
    }
  }

  // ── Export ────────────────────────────────────────────────────────────────
  step("PoVExporter (L2 → L1 export of PoV records)");
  const exporter = await deploy("PoVExporter", [gateAddr, l2Messenger]);
  const exporterAddr = await exporter.getAddress();
  let l1 = null;
  if (options.l1) {
    const l1Signer = options.l1.signer;
    const l1Messenger = addressOption(options.l1.messenger, "L1 messenger");
    const l1ChainId = Number((await l1Signer.provider.getNetwork()).chainId);
    if ((await l1Signer.provider.getCode(l1Messenger)) === "0x") {
      throw new Error(`the L1 messenger ${l1Messenger} has no code on chain ${l1ChainId}`);
    }
    log(`     L1: chain ${l1ChainId}, deployer ${await l1Signer.getAddress()}, messenger ${l1Messenger}`);
    const mirror = await deploy("PoVMirror", [l1Messenger, exporterAddr, chainId, gateAddr], l1Signer);
    const mirrorAddr = await mirror.getAddress();
    await send(`PoVExporter.setMirror(${mirrorAddr}) (one-time)`, exporter.setMirror(mirrorAddr));
    l1 = {
      chainId: l1ChainId,
      messenger: l1Messenger,
      PoVMirror: mirrorAddr,
      deployer: await l1Signer.getAddress(),
      deployTx: mirror.deploymentTransaction().hash,
    };
  } else {
    log("     · no L1 given: PoVMirror is not deployed and the exporter's mirror stays unset (exports revert MirrorNotSet)");
  }

  // ── Hand the applications over (two-step) ─────────────────────────────────
  const handover = !same(appOwner, admin);
  if (handover) {
    step(`Start the two-step transfer of both applications to ${appOwner}`);
    await send("transferApplication(trade app)", registry.transferApplication(APP_ID, appOwner));
    await send("transferApplication(energy app)", registry.transferApplication(ENERGY_APP_ID, appOwner));
    log(`     ! ${appOwner} must call PoVRegistry.acceptApplication for each application; until then the deployer owns them`);
  }

  const contracts = {
    PoVRegistry: await registry.getAddress(),
    OneClaimLedger: await ledger.getAddress(),
    PoVGate: gateAddr,
    EDSD: edsdAddr,
    FeeRouter: await feeRouter.getAddress(),
    TradeSettlement: settlementAddr,
    BurnReserve: burnReserveAddr,
    EDM: edmAddr,
    EnergyLedger: await energyLedger.getAddress(),
    EnergyCertificate: await energyCertificate.getAddress(),
    EnergyApplication: energyAppAddr,
    PoVExporter: exporterAddr,
  };

  const block = await ethers.provider.getBlock("latest");
  const publicAttestor = (a) => ({ role: a.role, roleId: a.roleId, address: a.address, organisation: a.organisation, orgId: a.orgId });
  const deployment = {
    chainId,
    network: hre.network.name,
    deployer: admin,
    deployedAt: new Date(Number(block.timestamp) * 1000).toISOString(),
    blockNumber: block.number,
    contracts,
    accounts: { admin, operator, redeemer: operator, guardian, treasury, applicationOwner: admin, pendingApplicationOwner: handover ? appOwner : null },
    config: {
      adminDelay: Number(adminDelay),
      maxBuybackAmount: maxBuybackAmount.toString(),
      buybackWindow: Number(buybackWindow),
      demoAttestors: withDemoAttestors,
    },
    // Access-control grants: contract → role name → holders. Read back by verifyWiring.
    roles: {
      EDSD: { DEFAULT_ADMIN_ROLE: [admin], CONTROLLER_ROLE: [settlementAddr], REDEEMER_ROLE: [operator], PAUSER_ROLE: [guardian] },
      TradeSettlement: { DEFAULT_ADMIN_ROLE: [admin], OPERATOR_ROLE: [operator], PAUSER_ROLE: [guardian] },
      BurnReserve: { DEFAULT_ADMIN_ROLE: [admin], OPERATOR_ROLE: [operator], PAUSER_ROLE: [guardian] },
      EnergyApplication: { DEFAULT_ADMIN_ROLE: [admin], OPERATOR_ROLE: [operator], PAUSER_ROLE: [guardian] },
    },
    trade: {
      appId: APP_ID,
      schemas: { ...SCHEMA_IDS },
      roles: { ...ROLES },
      factTypes: { ...FACT_TYPES },
      treasury,
      burnReserve: burnReserveAddr,
      attestors: attestors.trade.map(publicAttestor),
    },
    energy: {
      appId: ENERGY_APP_ID,
      schemas: { ...ENERGY_SCHEMA_IDS },
      roles: { ...ENERGY_ROLES },
      factTypes: { ...ENERGY_FACT_TYPES },
      purposes: { ...ENERGY_PURPOSES },
      attestors: attestors.energy.map(publicAttestor),
    },
    burn: {
      edm: edmAddr,
      edmIsMock,
      sink: await burnReserve.sink(),
      maxBuybackAmount: maxBuybackAmount.toString(),
      buybackWindow: Number(buybackWindow),
    },
    export: {
      exporter: exporterAddr,
      l2Messenger,
      mirror: l1 ? l1.PoVMirror : null,
      l1,
    },
  };

  step("Verify the wiring by reading it back from chain");
  const checks = await verifyWiring(hre, deployment, { log, l1Provider: options.l1 ? options.l1.signer.provider : undefined });

  return { deployment, checks };
}

/// Read every address, role and setting of `deployment` back from chain and compare. Uses only
/// the deployment object and the chain, so it can be run against an address file at any time.
/// Returns the list of checks; throws an Error naming every mismatch unless options.noThrow.
///
/// options: log, noThrow, l1Provider (an ethers provider of the L1; needed when the deployment
/// has a mirror — without it the L1 side is reported as a failed check, never skipped silently).
async function verifyWiring(hre, deployment, options = {}) {
  const { ethers } = hre;
  const log = options.log || console.log;
  const checks = [];
  const check = (label, ok, detail = "") => {
    checks.push({ label, ok: Boolean(ok), detail: ok ? "" : detail });
    log(`     ${ok ? "✓" : "✗"} ${label}${ok || !detail ? "" : `  — ${detail}`}`);
  };
  /// Run a read; a failed read (wrong address, no code, missing function) is a failed check.
  const read = async (label, fn, test, expected) => {
    let actual;
    try {
      actual = await fn();
    } catch (error) {
      check(label, false, `read failed: ${String(error?.shortMessage || error?.message || error).split("\n")[0]}`);
      return;
    }
    check(label, test(actual), `expected ${expected}, got ${actual}`);
  };
  const eq = (label, fn, expected) => read(label, fn, (a) => same(a, expected), expected);
  const isTrue = (label, fn) => read(label, fn, (a) => a === true, "true");
  const isFalse = (label, fn) => read(label, fn, (a) => a === false, "false");

  const c = deployment.contracts || {};
  const acc = deployment.accounts || {};
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  check(`deployment is for this chain (${chainId})`, Number(deployment.chainId) === chainId, `the file says chain ${deployment.chainId}`);

  const names = [
    "PoVRegistry", "OneClaimLedger", "PoVGate", "EDSD", "FeeRouter", "TradeSettlement", "BurnReserve", "EDM",
    "EnergyLedger", "EnergyCertificate", "EnergyApplication", "PoVExporter",
  ];
  const missing = names.filter((n) => !E.isAddress(c[n] || ""));
  for (const n of missing) check(`${n} has an address in the deployment`, false, `got ${c[n]}`);
  if (missing.length > 0) return finish();
  for (const n of names) {
    await read(`${n} has code at ${c[n]}`, () => ethers.provider.getCode(c[n]), (code) => code !== "0x", "contract code");
  }

  const at = (name, address) => ethers.getContractAt(name, address);
  const registry = await at("PoVRegistry", c.PoVRegistry);
  const ledger = await at("OneClaimLedger", c.OneClaimLedger);
  const gate = await at("PoVGate", c.PoVGate);
  const edsd = await at("EDSD", c.EDSD);
  const feeRouter = await at("FeeRouter", c.FeeRouter);
  const settlement = await at("TradeSettlement", c.TradeSettlement);
  const burnReserve = await at("BurnReserve", c.BurnReserve);
  const energyLedger = await at("EnergyLedger", c.EnergyLedger);
  const energyCertificate = await at("EnergyCertificate", c.EnergyCertificate);
  const energyApp = await at("EnergyApplication", c.EnergyApplication);
  const exporter = await at("PoVExporter", c.PoVExporter);
  const erc20 = (address) => new ethers.Contract(address, ["function decimals() view returns (uint8)"], ethers.provider);

  // PoV core
  await eq("PoVGate.registry == PoVRegistry", () => gate.registry(), c.PoVRegistry);
  await eq("PoVGate.ledger == OneClaimLedger", () => gate.ledger(), c.OneClaimLedger);
  await eq("OneClaimLedger.gate == PoVGate", () => ledger.gate(), c.PoVGate);
  await eq("PoVRegistry.gate == PoVGate", () => registry.gate(), c.PoVGate);
  await eq("PoVRegistry.networkAdmin == admin", () => registry.networkAdmin(), acc.admin);
  await eq("PoVRegistry.guardian == guardian", () => registry.guardian(), acc.guardian);
  await isFalse("PoVGate is not paused", () => gate.paused());
  check("guardian is not the admin", !same(acc.guardian, acc.admin));

  // Access control: every grant listed in the deployment, the admin and its delay, pause state.
  const acContracts = { EDSD: edsd, TradeSettlement: settlement, BurnReserve: burnReserve, EnergyApplication: energyApp };
  for (const [name, contract] of Object.entries(acContracts)) {
    const grants = (deployment.roles || {})[name];
    if (!grants) {
      check(`${name} has its role grants in the deployment`, false, "no roles entry");
      continue;
    }
    for (const required of name === "EDSD" ? ["DEFAULT_ADMIN_ROLE", "CONTROLLER_ROLE", "REDEEMER_ROLE", "PAUSER_ROLE"] : ["DEFAULT_ADMIN_ROLE", "OPERATOR_ROLE", "PAUSER_ROLE"]) {
      if (!Array.isArray(grants[required]) || grants[required].length === 0) {
        check(`${name}: the deployment lists a holder of ${required}`, false, "none listed");
      }
    }
    for (const [roleName, holders] of Object.entries(grants)) {
      for (const holder of holders) {
        await isTrue(`${name}: ${holder} has ${roleName}`, async () => contract.hasRole(await contract[roleName](), holder));
      }
    }
    await eq(`${name}.defaultAdmin == admin`, () => contract.defaultAdmin(), acc.admin);
    await read(
      `${name}.defaultAdminDelay == ${deployment.config?.adminDelay} s`,
      () => contract.defaultAdminDelay(), (d) => Number(d) === Number(deployment.config?.adminDelay), deployment.config?.adminDelay
    );
    await isFalse(`${name}: guardian does not hold DEFAULT_ADMIN_ROLE`, async () => contract.hasRole(await contract.DEFAULT_ADMIN_ROLE(), acc.guardian));
    await isTrue(`${name}: guardian holds PAUSER_ROLE`, async () => contract.hasRole(await contract.PAUSER_ROLE(), acc.guardian));
    await isFalse(`${name} is not paused`, () => contract.paused());
  }
  await isTrue("EDSD: TradeSettlement has CONTROLLER_ROLE", async () => edsd.hasRole(await edsd.CONTROLLER_ROLE(), c.TradeSettlement));
  await isTrue("EDSD: redeemer has REDEEMER_ROLE", async () => edsd.hasRole(await edsd.REDEEMER_ROLE(), acc.redeemer));
  for (const [name, contract] of [["TradeSettlement", settlement], ["BurnReserve", burnReserve], ["EnergyApplication", energyApp]]) {
    await isTrue(`${name}: operator has OPERATOR_ROLE`, async () => contract.hasRole(await contract.OPERATOR_ROLE(), acc.operator));
  }

  // Fees and the burn reserve
  await eq("FeeRouter.admin == admin", () => feeRouter.admin(), acc.admin);
  await read(
    "FeeRouter: milestone fee is 0.50% with a 1.50% cumulative cap",
    async () => feeRouter.effectiveFee(E.ZeroHash, await feeRouter.FEE_MILESTONE()),
    (f) => f.active && Number(f.rateBps) === 50 && Number(f.cumulativeCapBps) === 150, "50 / 150 bps, active"
  );
  await eq("BurnReserve.edsd == EDSD", () => burnReserve.edsd(), c.EDSD);
  await eq("BurnReserve.edm == EDM", () => burnReserve.edm(), c.EDM);
  await eq("deployment.burn.edm == EDM", async () => deployment.burn?.edm, c.EDM);
  await eq("BurnReserve.sink == deployment.burn.sink", () => burnReserve.sink(), deployment.burn?.sink);
  await read("BurnReserve sink has code", async () => ethers.provider.getCode(await burnReserve.sink()), (code) => code !== "0x", "contract code");
  await read("BurnReserve.maxBuybackAmount", () => burnReserve.maxBuybackAmount(), (v) => v.toString() === String(deployment.burn?.maxBuybackAmount), deployment.burn?.maxBuybackAmount);
  await read("BurnReserve.buybackWindow", () => burnReserve.buybackWindow(), (v) => Number(v) === Number(deployment.burn?.buybackWindow), deployment.burn?.buybackWindow);
  await read("EDM token has 18 decimals", () => erc20(c.EDM).decimals(), (d) => Number(d) === 18, 18);
  await read("EDSD has 6 decimals", () => edsd.decimals(), (d) => Number(d) === 6, 6);

  // Trade application
  const trade = deployment.trade || {};
  await eq("trade application owner == admin", () => registry.applicationOwner(trade.appId), acc.applicationOwner);
  await eq("trade application pending owner", () => registry.pendingApplicationOwner(trade.appId), acc.pendingApplicationOwner || E.ZeroAddress);
  await isTrue("trade application is active", () => registry.isApplicationActive(trade.appId));
  for (const [name, factType] of Object.entries(trade.factTypes || {})) {
    await isTrue(`${name} is a registered fact type`, () => registry.isFactTypeRegistered(factType));
    await isTrue(`isFactTypeAllowed(${name}, trade app)`, () => registry.isFactTypeAllowed(factType, trade.appId));
  }
  await isTrue("isConsumer(trade app, TradeSettlement)", () => registry.isConsumer(trade.appId, c.TradeSettlement));
  await eq("TradeSettlement.gate == PoVGate", () => settlement.gate(), c.PoVGate);
  await eq("TradeSettlement.registry == PoVRegistry", () => settlement.registry(), c.PoVRegistry);
  await eq("TradeSettlement.edsd == EDSD", () => settlement.edsd(), c.EDSD);
  await eq("TradeSettlement.feeRouter == FeeRouter", () => settlement.feeRouter(), c.FeeRouter);
  await eq("TradeSettlement.appId == trade app", () => settlement.appId(), trade.appId);
  await eq("TradeSettlement.treasury == treasury", () => settlement.treasury(), acc.treasury);
  await eq("deployment.trade.treasury == treasury", async () => trade.treasury, acc.treasury);
  await eq("TradeSettlement.burnReserve == BurnReserve", () => settlement.burnReserve(), c.BurnReserve);
  await eq("deployment.trade.burnReserve == BurnReserve", async () => trade.burnReserve, c.BurnReserve);
  const schemaOk = (s, want) =>
    s.active && s.globalFact === want.globalFact && same(s.factType, want.factType) && same(s.purpose, want.purpose) &&
    Number(s.minAttestations) === want.minAttestations && Number(s.maxAgeSeconds) === want.maxAgeSeconds &&
    s.requiredRoles.length === want.requiredRoles.length && want.requiredRoles.every((r, i) => same(s.requiredRoles[i], r));
  check("the deployment lists the four trade schemas", Object.keys(SCHEMA_IDS).every((n) => same((trade.schemas || {})[n], SCHEMA_IDS[n])));
  for (const name of Object.keys(SCHEMA_IDS)) {
    await read(
      `schema TRADE_${name}_V1 active with roles [${SCHEMA_ROLES[name].join(", ")}]`,
      () => registry.getSchema(trade.appId, SCHEMA_IDS[name]), (s) => schemaOk(s, tradeSchema(name)), "the schema as deployed"
    );
  }

  // Energy application
  const energy = deployment.energy || {};
  await eq("energy application owner == admin", () => registry.applicationOwner(energy.appId), acc.applicationOwner);
  await eq("energy application pending owner", () => registry.pendingApplicationOwner(energy.appId), acc.pendingApplicationOwner || E.ZeroAddress);
  await isTrue("energy application is active", () => registry.isApplicationActive(energy.appId));
  for (const [name, factType] of Object.entries(energy.factTypes || {})) {
    await isTrue(`${name} is a registered fact type`, () => registry.isFactTypeRegistered(factType));
    await isTrue(`isFactTypeAllowed(${name}, energy app)`, () => registry.isFactTypeAllowed(factType, energy.appId));
  }
  await isTrue("isConsumer(energy app, EnergyApplication)", () => registry.isConsumer(energy.appId, c.EnergyApplication));
  await isFalse("TradeSettlement is NOT a consumer of the energy app", () => registry.isConsumer(energy.appId, c.TradeSettlement));
  await isFalse("EnergyApplication is NOT a consumer of the trade app", () => registry.isConsumer(trade.appId, c.EnergyApplication));
  await eq("EnergyApplication.gate == PoVGate", () => energyApp.gate(), c.PoVGate);
  await eq("EnergyApplication.registry == PoVRegistry", () => energyApp.registry(), c.PoVRegistry);
  await eq("EnergyApplication.ledger == EnergyLedger", () => energyApp.ledger(), c.EnergyLedger);
  await eq("EnergyApplication.certificate == EnergyCertificate", () => energyApp.certificate(), c.EnergyCertificate);
  await eq("EnergyApplication.appId == energy app", () => energyApp.appId(), energy.appId);
  await eq("EnergyLedger.application == EnergyApplication", () => energyLedger.application(), c.EnergyApplication);
  await eq("EnergyLedger.admin == admin", () => energyLedger.admin(), acc.admin);
  await eq("EnergyCertificate.application == EnergyApplication", () => energyCertificate.application(), c.EnergyApplication);
  await eq("EnergyCertificate.admin == admin", () => energyCertificate.admin(), acc.admin);
  await eq("EnergyApplication.meterSchemaId", () => energyApp.meterSchemaId(), ENERGY_SCHEMA_IDS.METER_WINDOW);
  await eq("EnergyApplication.carbonSchemaId", () => energyApp.carbonSchemaId(), ENERGY_SCHEMA_IDS.CARBON);
  await eq("EnergyApplication.serialBindSchemaId", () => energyApp.serialBindSchemaId(), ENERGY_SCHEMA_IDS.CLE_BIND);
  await eq("EnergyApplication.METER_WINDOW_FACT_TYPE", () => energyApp.METER_WINDOW_FACT_TYPE(), ENERGY_FACT_TYPES.METER_WINDOW);
  await eq("EnergyApplication.REGISTRY_SERIAL_FACT_TYPE", () => energyApp.REGISTRY_SERIAL_FACT_TYPE(), ENERGY_FACT_TYPES.REGISTRY_SERIAL);
  await eq("EnergyApplication.ETT_MINT_PURPOSE", () => energyApp.ETT_MINT_PURPOSE(), ENERGY_PURPOSES.ETT_MINT);
  await eq("EnergyApplication.GRO_ISSUE_PURPOSE", () => energyApp.GRO_ISSUE_PURPOSE(), ENERGY_PURPOSES.GRO_ISSUE);
  await eq("EnergyApplication.CLE_BIND_PURPOSE", () => energyApp.CLE_BIND_PURPOSE(), ENERGY_PURPOSES.CLE_BIND);
  check("the deployment lists the three energy schemas", Object.keys(ENERGY_SCHEMA_IDS).every((n) => same((energy.schemas || {})[n], ENERGY_SCHEMA_IDS[n])));
  for (const name of Object.keys(ENERGY_SCHEMA_IDS)) {
    await read(
      `schema ENERGY_${name}_V1 active with roles [${ENERGY_SCHEMAS[name].roles.join(", ")}]`,
      () => registry.getSchema(energy.appId, ENERGY_SCHEMA_IDS[name]), (s) => schemaOk(s, energySchema(name)), "the schema as deployed"
    );
  }

  // Attestors listed in the deployment
  for (const [appName, app] of [["trade", trade], ["energy", energy]]) {
    for (const a of app.attestors || []) {
      await isTrue(`${appName} attestor ${a.address} is active`, () => registry.isAttestorActive(app.appId, a.address));
      await isTrue(`${appName} attestor ${a.address} holds ${a.role}`, () => registry.hasRole(app.appId, a.address, a.roleId));
      await read(`${appName} attestor ${a.address} organisation`, () => registry.getAttestor(app.appId, a.address), (i) => same(i.orgId, a.orgId), a.orgId);
    }
  }
  check(
    "demo attestors are admitted exactly when the deployment says so",
    Boolean(deployment.config?.demoAttestors) === ((trade.attestors || []).length > 0 && (energy.attestors || []).length > 0)
  );

  // Export
  const exp = deployment.export || {};
  await eq("PoVExporter.GATE == PoVGate", () => exporter.GATE(), c.PoVGate);
  await eq("PoVExporter.MESSENGER == L2 messenger", () => exporter.MESSENGER(), exp.l2Messenger);
  await eq("deployment.export.exporter == PoVExporter", async () => exp.exporter, c.PoVExporter);
  await eq(`PoVExporter.mirror == ${exp.mirror || "unset"}`, () => exporter.mirror(), exp.mirror || E.ZeroAddress);
  if (exp.mirror) {
    const l1 = exp.l1 || {};
    check("the deployment describes the L1 side of the mirror", same(l1.PoVMirror, exp.mirror) && E.isAddress(l1.messenger || ""));
    if (!options.l1Provider) {
      check("PoVMirror read back from L1", false, "no L1 provider given: the L1 side could not be verified");
    } else {
      const p = options.l1Provider;
      const mirror = (await at("PoVMirror", exp.mirror)).connect(p);
      await read(`L1 is chain ${l1.chainId}`, async () => (await p.getNetwork()).chainId, (v) => Number(v) === Number(l1.chainId), l1.chainId);
      await read(`PoVMirror has code on L1 at ${exp.mirror}`, () => p.getCode(exp.mirror), (code) => code !== "0x", "contract code");
      await read("L1 messenger has code", () => p.getCode(l1.messenger), (code) => code !== "0x", "contract code");
      await eq("PoVMirror.MESSENGER == L1 messenger", () => mirror.MESSENGER(), l1.messenger);
      await eq("PoVMirror.EXPORTER == PoVExporter", () => mirror.EXPORTER(), c.PoVExporter);
      await eq("PoVMirror.L2_GATE == PoVGate", () => mirror.L2_GATE(), c.PoVGate);
      await read("PoVMirror.L2_CHAIN_ID == this chain", () => mirror.L2_CHAIN_ID(), (v) => Number(v) === chainId, chainId);
      await eq("PoVMirror.RECORD_TYPEHASH == PoVGate.RECORD_TYPEHASH", () => mirror.RECORD_TYPEHASH(), await gate.RECORD_TYPEHASH());
      const [mv, gv] = [await mirror.RECORD_VERSION().catch(() => null), await gate.RECORD_VERSION().catch(() => null)];
      check("PoVMirror and PoVGate agree on the record version", mv !== null && mv === gv, `mirror ${mv}, gate ${gv}`);
    }
  } else {
    check("no L1 side is described when the mirror is unset", !exp.l1);
  }

  return finish();

  function finish() {
    const problems = checks.filter((x) => !x.ok);
    log(`     ${checks.length - problems.length} of ${checks.length} checks passed`);
    if (problems.length > 0 && !options.noThrow) {
      throw new Error(
        `deployment verification FAILED (${problems.length} of ${checks.length}):\n  - ` +
          problems.map((p) => (p.detail ? `${p.label} — ${p.detail}` : p.label)).join("\n  - ")
      );
    }
    return checks;
  }
}

module.exports = {
  deployAll, verifyWiring, optionsFromEnv, demoAttestors, tradeSchema, energySchema,
  DEFAULT_MAX_BUYBACK, DEFAULT_BUYBACK_WINDOW,
};
