// Deployment logic of EDMA L2, as functions: script/Deploy.s.js is the command-line wrapper,
// test/deploy/ runs the same code in-process. Not a runnable script.
//
//   deployAll(hre, options)             deploy and wire the whole set, verify, return the deployment
//   verifyWiring(hre, deployment, opts) read every address and role back from chain; throws on mismatch
//   optionsFromEnv(hre)                 the options of deployAll, from environment variables
//   publicNetworkRefusals(facts)        the safety rails: why a deployment on a public network is refused
//   operatingKeyRefusals(facts)         the rule on operator and redeemer (public network, or any hand-over)
const { ethers: E } = require("ethers");
const {
  APP_NAME, APP_ID, FACT_TYPES, ROLES, PURPOSES, SCHEMA_IDS, SCHEMA_ROLES, MAX_AGE_SECONDS,
  ENERGY_APP_NAME, ENERGY_APP_ID, ENERGY_FACT_TYPES, ENERGY_PURPOSES, ENERGY_ROLES, ENERGY_SCHEMA_IDS, ENERGY_SCHEMAS,
  TRADE_FACT_PURPOSES, ENERGY_FACT_PURPOSES, ENERGY_REGISTRIES, ENERGY_PROGRAMME_TYPES,
  MARKET_FACT_TYPES, MARKET_PURPOSES, MARKET_ROLES, MARKET_SCHEMA_IDS, MARKET_SCHEMAS, MARKET_MAX_AGE_SECONDS,
  MARKET_MAX_ADVANCE_BPS, MARKET_FACT_PURPOSES, MARKET_DEMO_ATTESTORS,
  tradeFactTypesOfRole, energyFactTypesOfRole,
  devWallet, TRADE_DEMO_ATTESTORS, ENERGY_DEMO_ATTESTORS, LOCAL_CHAIN_IDS, L2_MESSENGER, id,
  EDSD_NAME, EDSD_SYMBOL, EDSD_DECIMALS,
} = require("./common");
const B = require("../bridge/lib");
const { bridgeOptionsFromEnv, resolveBridge, bridgeSection, verifyBridge } = require("./bridge");

// One buyback is at least periodCap / 64 (BurnReserve.minBuybackAmount): with a cap of 10,000 USDvf
// the smallest buyback is 156.25 USDvf, small enough for the fees of one demo order (250 USDvf).
const DEFAULT_MAX_BUYBACK = E.parseUnits("10000", 6); // EDSD one buyback may take out
const DEFAULT_BUYBACK_WINDOW = 7 * 24 * 3600;         // seconds a buyback has to be closed
const DEFAULT_PERIOD_CAP = DEFAULT_MAX_BUYBACK;       // EDSD all buybacks opened in one period may take out
const DEFAULT_PERIOD_LENGTH = 30 * 24 * 3600;         // seconds of that period
// Least EDM (base units) the reserve accepts per whole EDSD. A market fact, so there is no
// default on a public network; on local chains: 2 EDM per EDSD (EDM at no more than $0.50).
const LOCAL_MIN_EDM_PER_EDSD = E.parseUnits("2", 18);
const MILESTONE_FEE = { rateBps: 50, cumulativeCapBps: 150 }; // set by the FeeRouter constructor
// Fee codes of market orders (TradeSettlement.FEE_TRANSFER, TradeSettlement.FEE_MARKET_RELEASE),
// set by this script on the FeeRouter right after TradeSettlement is deployed. A market order copies
// both into itself when it is funded (fundMarketOrder checks them against the expected terms).
const MARKET_FEES = {
  transfer: { rateBps: 100, cumulativeCapBps: 100 },
  marketRelease: { rateBps: 0, cumulativeCapBps: 1 },
};
const MAX_UINT48 = (1n << 48n) - 1n;

const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

function addressOption(value, what) {
  if (!E.isAddress(value)) throw new Error(`${what} is not a valid address: ${value}`);
  if (same(value, E.ZeroAddress)) throw new Error(`${what} must not be the zero address`);
  return E.getAddress(value);
}

/// The two states of the USDvf closed loop (decision D-30): "closed" (the default: only the
/// participants the EDSD admin admits may receive USDvf; no L1EDSD) or "open" (anyone may).
const EDSD_TRANSFERS_MODES = ["closed", "open"];
function edsdTransfersOption(value, what = "edsdTransfers") {
  if (!EDSD_TRANSFERS_MODES.includes(value)) {
    throw new Error(`${what} must be "closed" or "open" (unset: closed; USDvf closed loop, decision D-30), got: ${value}`);
  }
  return value;
}

/// The redemption fee of USDvf (decision D-37): whole basis points, 0 to the contract's maximum
/// MAX_REDEMPTION_FEE_BPS (100 = 1%). 0, the default, means no fee and no setRedemptionFee call.
const MAX_REDEMPTION_FEE_BPS = 100;
function redemptionFeeOption(value, what = "redemptionFeeBps") {
  const text = String(value);
  if (!/^\d+$/.test(text) || Number(text) > MAX_REDEMPTION_FEE_BPS) {
    throw new Error(`${what} must be a whole number of basis points from 0 to ${MAX_REDEMPTION_FEE_BPS} (USDvf redemption fee, decision D-37), got: ${value}`);
  }
  return Number(text);
}

/// The demo attestors of both applications with their addresses (public development keys).
/// `factTypes` are the names of the shared fact types the network approves each one for.
function demoAttestors() {
  const resolve = (a, roles, factTypesOfRole) => ({
    who: a.who, role: a.role, roleId: roles[a.role], address: devWallet(a.signerIndex).address,
    signerIndex: a.signerIndex, organisation: a.org, orgId: id(a.org), factTypes: factTypesOfRole(a.role),
  });
  return {
    trade: TRADE_DEMO_ATTESTORS.map((a) => resolve(a, ROLES, tradeFactTypesOfRole)),
    energy: ENERGY_DEMO_ATTESTORS.map((a) => resolve(a, ENERGY_ROLES, energyFactTypesOfRole)),
    // Market approvers (client, independent inspector, arbiter): in the trade application, on the
    // shared fact type MARKET_MILESTONE.
    market: MARKET_DEMO_ATTESTORS.map((a) => resolve(a, MARKET_ROLES, () => ["MARKET_MILESTONE"])),
  };
}

/// The safety rails. On a public network (any chain that is not the local devnet or the
/// in-process Hardhat network) a deployment is refused for each of these; returns the reasons
/// (empty: nothing to refuse). Pure: deployAll gathers the facts from the chain and calls it.
///
///   chainId, adminDelay (seconds), admin (the final admin), adminHasCode (code size > 0 there),
///   allowEoaAdmin (ALLOW_EOA_ADMIN=1), demoAttestors, edmGiven (EDM_ADDRESS, or the bridge leg
///   that deploys L2EDM), minEdmPerEdsdGiven,
///   deployer, operator, redeemer (addresses; operator / redeemer null when not given),
///   mirrorDeployed (the L1 step is part of this run), allowExporterWithoutMirror
///   (ALLOW_EXPORTER_WITHOUT_MIRROR=1)
function publicNetworkRefusals(f) {
  if (LOCAL_CHAIN_IDS.includes(Number(f.chainId))) return [];
  const why = [...operatingKeyRefusals(f)];
  if (f.deployer && same(f.admin, f.deployer)) {
    why.push(
      `the deployer ${f.deployer} would stay the admin of every contract: on a public network the deployer's key ` +
        "must end the run with no power of its own. Set ADMIN_ADDRESS to the final admin (a multisig; or a " +
        "single key other than the deployer together with ALLOW_EOA_ADMIN=1)"
    );
  }
  if (!f.mirrorDeployed && !f.allowExporterWithoutMirror) {
    why.push(
      "the L1 step is missing (EDMA_L1_RPC_URL and EDMA_L1_MESSENGER): PoVExporter would be deployed with its " +
        "one-time setMirror unused, left for the network admin to call later with an address nothing on L2 can " +
        "check. Give the L1 variables so that PoVMirror is deployed and wired in this run, or set " +
        "ALLOW_EXPORTER_WITHOUT_MIRROR=1 to accept an exporter without a mirror explicitly"
    );
  }
  if (BigInt(f.adminDelay) === 0n) {
    why.push(
      "ADMIN_DELAY is 0: a handover of the default admin would take effect at once. Set ADMIN_DELAY to the " +
        "number of seconds a handover must wait (for example 172800 for two days)"
    );
  }
  if (!f.adminHasCode && !f.allowEoaAdmin) {
    why.push(
      `the admin ${f.admin} is an externally owned account (no code at that address on chain ${f.chainId}): ` +
        "one key would control every contract. Set ADMIN_ADDRESS to the multisig, or set ALLOW_EOA_ADMIN=1 " +
        "to accept a single-key admin explicitly"
    );
  }
  if (f.demoAttestors) {
    why.push(`the demo attestors are public development keys: refusing to admit them on chain ${f.chainId}`);
  }
  if (!f.edmGiven) {
    why.push(
      "EDM_ADDRESS is required (an EDM token that exists on this chain), or L1_STANDARD_BRIDGE with L1_EDM_ADDRESS so that " +
        "L2EDM is deployed in this run: a mock EDM token (MockBridgedEDM) is never deployed on a public network"
    );
  }
  if (!f.minEdmPerEdsdGiven) {
    why.push(
      "BURN_MIN_EDM_PER_EDSD is required: the least EDM the reserve accepts per USDvf is a market fact and has " +
        "no default on a public network (without it every buyback reverts PriceBoundNotSet)"
    );
  }
  return why;
}

/// The rule on the operating keys. It applies on every public network and, on any network,
/// whenever the admin is handed over (final admin ≠ deployer): the deployer's key is a hot key
/// that must end the run with no power at all, so the operator (TradeSettlement, BurnReserve,
/// EnergyApplication) and the EDSD redeemer must be named, each in its own variable, and neither
/// may be the deployer. Returns the reasons to refuse (empty: nothing to refuse). Pure.
///
///   chainId, deployer, admin (the final admin), operator, redeemer (null / undefined: not given)
function operatingKeyRefusals(f) {
  const isLocal = LOCAL_CHAIN_IDS.includes(Number(f.chainId));
  const handover = Boolean(f.deployer) && Boolean(f.admin) && !same(f.admin, f.deployer);
  if (isLocal && !handover) return [];
  const where = isLocal ? "when the admin is handed over (ADMIN_ADDRESS is not the deployer)" : `on chain ${f.chainId}`;
  const why = [];
  for (const [what, envName, value, power] of [
    ["operator", "OPERATOR_ADDRESS", f.operator, "create, fund and cancel orders, run buybacks and register meter devices"],
    ["redeemer", "REDEEMER_ADDRESS", f.redeemer, "settle and reject USDvf redemptions"],
  ]) {
    if (!value) {
      why.push(
        `${envName} is required ${where}: without it the deployer's key would stay ${what} (it could ${power}) ` +
          "after the admin has been handed over"
      );
    } else if (f.deployer && same(value, f.deployer)) {
      why.push(`${envName} is the deployer ${f.deployer}: the deployer's key must keep no operating role (${what})`);
    }
  }
  return why;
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

/// A market schema (MARKET_SCHEMAS): global, one attestation per required role, 7 days.
function marketSchema(name) {
  const s = MARKET_SCHEMAS[name];
  return {
    requiredRoles: s.roles.map((r) => MARKET_ROLES[r]),
    minAttestations: s.roles.length,
    maxAgeSeconds: MARKET_MAX_AGE_SECONDS,
    factType: MARKET_FACT_TYPES.MARKET_MILESTONE,
    purpose: MARKET_PURPOSES[s.purpose],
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
  if (env.ADMIN_ADDRESS) options.admin = addressOption(env.ADMIN_ADDRESS, "ADMIN_ADDRESS");
  if (env.ALLOW_EOA_ADMIN !== undefined && env.ALLOW_EOA_ADMIN !== "") {
    if (env.ALLOW_EOA_ADMIN !== "1") throw new Error(`ALLOW_EOA_ADMIN must be 1 (or unset), got: ${env.ALLOW_EOA_ADMIN}`);
    options.allowEoaAdmin = true;
  }
  if (env.OPERATOR_ADDRESS) options.operator = addressOption(env.OPERATOR_ADDRESS, "OPERATOR_ADDRESS");
  if (env.REDEEMER_ADDRESS) options.redeemer = addressOption(env.REDEEMER_ADDRESS, "REDEEMER_ADDRESS");
  if (env.ALLOW_EXPORTER_WITHOUT_MIRROR !== undefined && env.ALLOW_EXPORTER_WITHOUT_MIRROR !== "") {
    if (env.ALLOW_EXPORTER_WITHOUT_MIRROR !== "1") {
      throw new Error(`ALLOW_EXPORTER_WITHOUT_MIRROR must be 1 (or unset), got: ${env.ALLOW_EXPORTER_WITHOUT_MIRROR}`);
    }
    options.allowExporterWithoutMirror = true;
  }
  if (env.APP_OWNER_ADDRESS) options.appOwner = addressOption(env.APP_OWNER_ADDRESS, "APP_OWNER_ADDRESS");
  if (env.EDM_ADDRESS) options.edm = addressOption(env.EDM_ADDRESS, "EDM_ADDRESS");
  if (env.EDMA_L2_MESSENGER) options.l2Messenger = addressOption(env.EDMA_L2_MESSENGER, "EDMA_L2_MESSENGER");
  if (env.ADMIN_DELAY !== undefined && env.ADMIN_DELAY !== "") {
    if (!/^\d+$/.test(env.ADMIN_DELAY)) throw new Error(`ADMIN_DELAY must be a number of seconds, got: ${env.ADMIN_DELAY}`);
    options.adminDelay = BigInt(env.ADMIN_DELAY);
  }
  if (env.BURN_MAX_BUYBACK_EDSD) {
    if (!/^\d+(\.\d{1,6})?$/.test(env.BURN_MAX_BUYBACK_EDSD)) {
      throw new Error(`BURN_MAX_BUYBACK_EDSD must be an amount of USDvf (e.g. 50000), got: ${env.BURN_MAX_BUYBACK_EDSD}`);
    }
    options.maxBuybackAmount = E.parseUnits(env.BURN_MAX_BUYBACK_EDSD, 6);
  }
  if (env.BURN_BUYBACK_WINDOW_SECONDS) {
    if (!/^\d+$/.test(env.BURN_BUYBACK_WINDOW_SECONDS)) {
      throw new Error(`BURN_BUYBACK_WINDOW_SECONDS must be a number of seconds, got: ${env.BURN_BUYBACK_WINDOW_SECONDS}`);
    }
    options.buybackWindow = BigInt(env.BURN_BUYBACK_WINDOW_SECONDS);
  }
  if (env.BURN_PERIOD_CAP_EDSD) {
    if (!/^\d+(\.\d{1,6})?$/.test(env.BURN_PERIOD_CAP_EDSD)) {
      throw new Error(`BURN_PERIOD_CAP_EDSD must be an amount of USDvf (e.g. 200000), got: ${env.BURN_PERIOD_CAP_EDSD}`);
    }
    options.periodCap = E.parseUnits(env.BURN_PERIOD_CAP_EDSD, 6);
  }
  if (env.BURN_PERIOD_SECONDS) {
    if (!/^\d+$/.test(env.BURN_PERIOD_SECONDS)) {
      throw new Error(`BURN_PERIOD_SECONDS must be a number of seconds, got: ${env.BURN_PERIOD_SECONDS}`);
    }
    options.periodLength = BigInt(env.BURN_PERIOD_SECONDS);
  }
  if (env.BURN_MIN_EDM_PER_EDSD) {
    if (!/^\d+(\.\d{1,18})?$/.test(env.BURN_MIN_EDM_PER_EDSD) || E.parseUnits(env.BURN_MIN_EDM_PER_EDSD, 18) === 0n) {
      throw new Error(`BURN_MIN_EDM_PER_EDSD must be a positive amount of EDM per USDvf (e.g. 2.5), got: ${env.BURN_MIN_EDM_PER_EDSD}`);
    }
    options.minEdmPerEdsd = E.parseUnits(env.BURN_MIN_EDM_PER_EDSD, 18);
  }
  for (const [name, key] of [["ENERGY_REGISTRIES", "energyRegistries"], ["ENERGY_PROGRAMMES", "energyProgrammes"]]) {
    if (env[name] === undefined || env[name] === "") continue;
    const names = env[name].split(",").map((x) => x.trim());
    if (names.some((x) => !/^[A-Z0-9][A-Z0-9-]{0,31}$/.test(x)) || new Set(names).size !== names.length) {
      throw new Error(`${name} must be a comma-separated list of distinct names (A-Z, 0-9, -), got: ${env[name]}`);
    }
    options[key] = names;
  }
  if (env.EDMA_DEMO_ATTESTORS) {
    if (!["true", "false"].includes(env.EDMA_DEMO_ATTESTORS)) throw new Error("EDMA_DEMO_ATTESTORS must be true or false");
    options.demoAttestors = env.EDMA_DEMO_ATTESTORS === "true";
  }
  // The USDvf closed loop (D-30). Unset: closed (deployAll's default).
  if (env.EDSD_TRANSFERS !== undefined && env.EDSD_TRANSFERS !== "") {
    options.edsdTransfers = edsdTransfersOption(env.EDSD_TRANSFERS, "EDSD_TRANSFERS");
  }
  // The USDvf redemption fee (D-37). Unset or empty: 0 (deployAll's default).
  if (env.EDSD_REDEMPTION_FEE_BPS !== undefined && env.EDSD_REDEMPTION_FEE_BPS !== "") {
    options.redemptionFeeBps = redemptionFeeOption(env.EDSD_REDEMPTION_FEE_BPS, "EDSD_REDEMPTION_FEE_BPS");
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
    // No answer cache: script/bridge/lib.js, same reason.
    const provider = new ethers.JsonRpcProvider(env.EDMA_L1_RPC_URL, undefined, { cacheTimeout: -1 });
    options.l1 = {
      signer: new ethers.Wallet(key, provider),
      messenger: addressOption(env.EDMA_L1_MESSENGER, "EDMA_L1_MESSENGER"),
      rpcUrl: env.EDMA_L1_RPC_URL,
    };
  }
  // Bridge leg (L2EDM + L1EDMBurnLedger, L1EDSD): only with L1_STANDARD_BRIDGE.
  const bridge = bridgeOptionsFromEnv(env);
  if (bridge) options.bridge = bridge;
  return options;
}

/// Deploy and wire everything. All transactions are sent by the first signer (the deployer),
/// which is the admin of every contract while it wires them. Returns { deployment, checks }.
///
/// On a public network (any chain other than 741 and 31337) the safety rails apply before
/// anything is sent: see publicNetworkRefusals.
///
/// options:
///   admin                the final admin (a multisig). Default: the deployer stays admin. When it
///                        is another address the deployer wires everything and then STARTS the
///                        handover of every admin power: beginDefaultAdminTransfer on the five
///                        AccessControlDefaultAdminRules contracts, transferNetworkAdmin on the
///                        registry, transferApplication of both applications. The new admin must
///                        accept each (after the admin delay); until then the deployer is admin.
///   allowEoaAdmin        public networks only: accept a final admin without code (a single key)
///   treasury, guardian   addresses (default: signers #5 and #6; required when the network has fewer)
///   operator             operator of TradeSettlement, EnergyApplication and BurnReserve (default:
///                        the deployer). REQUIRED, and not the deployer, on a public network and
///                        whenever `admin` is not the deployer: see operatingKeyRefusals
///   redeemer             holder of EDSD's REDEEMER_ROLE (default: the operator). REQUIRED, and
///                        not the deployer, in the same cases as `operator`
///   allowExporterWithoutMirror   public networks only: accept a run without `l1` (the exporter's
///                        one-time setMirror then stays with the network admin)
///   appOwner             new owner of both PoV applications (default: `admin`). When it is not
///                        the deployer the applications are configured by the deployer and then
///                        handed over with the two-step transfer (the new owner must call
///                        acceptApplication)
///   adminDelay           seconds, for every AccessControlDefaultAdminRules contract (default 0;
///                        0 is refused on a public network)
///   edm                  address of an EDM token that already exists on this chain. Without it:
///                        with `bridge`, L2EDM is deployed (EDM bridged from L1 through the
///                        StandardBridge, burned by its holder for real); without `bridge`, the
///                        fallback MockBridgedEDM is deployed (a run with no L1 at all; refused on
///                        a public network)
///   bridge               { l1Bridge, l2Bridge?, l1Edm?, l2EdmName?, l2EdmSymbol?, withLedger?,
///                          l1EdsdName?, l1EdsdSymbol?, l1EdsdAdmin?, l1EdsdGuardian?, l1EdsdAdminDelay? }
///                        needs `l1`. Deploys, through script/bridge/lib.js: L1EDMBurnLedger on L1
///                        and L2EDM on L2 BEFORE BurnReserve (unless `edm` is given), and L1EDSD on
///                        L1 after EDSD exists. `l1Bridge` is the rollup's L1StandardBridge PROXY.
///                        Without `l1Edm` a stand-in L1 EDM is deployed — local chains only; on a
///                        public network `l1Edm`, both pairs of names, `withLedger`, a non-zero
///                        delay, an L1EDSD admin with code on L1 that is not the L1 deployer, and a
///                        separate guardian are required (bridgeRefusals). Defaults of L1EDSD:
///                        admin = `admin` (the L1 deployer when the deployer stays admin),
///                        guardian = `guardian`, delay = `adminDelay`
///   maxBuybackAmount, buybackWindow   BurnReserve bounds per buyback (default 10,000 USDvf, 7 days)
///   periodCap, periodLength           BurnReserve bound per period (default 10,000 USDvf per 30 days).
///                        The smallest buyback follows from the cap: periodCap / 64
///   minEdmPerEdsd        least EDM base units per whole EDSD a buyback may be closed at (default
///                        2 EDM on local chains; required on a public network)
///   energyRegistries, energyProgrammes   names of the registries EnergyApplication accepts
///                        serials of (id = keccak256("registry.<name>")) and of the energy
///                        programmes a CLE may carry (id = keccak256("<name>")); default: the
///                        lists in lib/common.js
///   l2Messenger          default: the OP Stack predeploy 0x42…07
///   l1                   { signer, messenger }: deploy PoVMirror with `signer` (connected to L1)
///                        and wire exporter ↔ mirror; without it the mirror stays unset
///   demoAttestors        admit the public demo attestor keys (default: only on local chains)
///   edsdTransfers        "closed" (default) or "open": the USDvf closed loop (decision D-30). In
///                        both modes the deployer, while still EDSD's admin, admits the system's
///                        receiving addresses as participants (treasury, BurnReserve) right after
///                        they exist. "open" then calls the one-way EDSD.openTransfers() and, with
///                        `bridge`, deploys L1EDSD; "closed" leaves USDvf closed and deploys no
///                        L1EDSD even with `bridge` (the EDM leg is unchanged). Recorded as
///                        deployment.closedLoop = { transfersOpen, participants }
///   redemptionFeeBps     the USDvf redemption fee (decision D-37), 0..100 basis points (default 0:
///                        no fee, setRedemptionFee is not called). Above 0 the deployer calls
///                        EDSD.setRedemptionFee(bps, treasury) once the treasury is a participant.
///                        Recorded as deployment.fees.redemption = { bps, recipient } (recipient
///                        the zero address when bps is 0)
///   log                function(string) for progress (default console.log; pass () => {} to silence)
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
  const finalAdmin = options.admin ? addressOption(options.admin, "admin") : admin;
  const allowEoaAdmin = options.allowEoaAdmin === true;
  const operator = options.operator ? addressOption(options.operator, "operator") : admin;
  const redeemer = options.redeemer ? addressOption(options.redeemer, "redeemer") : operator;
  const appOwner = options.appOwner ? addressOption(options.appOwner, "application owner") : finalAdmin;
  const adminDelay = BigInt(options.adminDelay ?? 0);
  if (adminDelay < 0n || adminDelay > MAX_UINT48) throw new Error(`admin delay out of range: ${adminDelay}`);
  const maxBuybackAmount = BigInt(options.maxBuybackAmount ?? DEFAULT_MAX_BUYBACK);
  const buybackWindow = BigInt(options.buybackWindow ?? DEFAULT_BUYBACK_WINDOW);
  const l2Messenger = options.l2Messenger ? addressOption(options.l2Messenger, "L2 messenger") : L2_MESSENGER;
  const periodCap = BigInt(options.periodCap ?? (maxBuybackAmount > DEFAULT_PERIOD_CAP ? maxBuybackAmount : DEFAULT_PERIOD_CAP));
  const periodLength = BigInt(options.periodLength ?? DEFAULT_PERIOD_LENGTH);
  const minEdmPerEdsd = BigInt(options.minEdmPerEdsd ?? (isLocal ? LOCAL_MIN_EDM_PER_EDSD : 0n));
  const namedIds = (given, defaults, idOf) =>
    given ? Object.fromEntries(given.map((name) => [name, idOf(name)])) : { ...defaults };
  const energyRegistries = namedIds(options.energyRegistries, ENERGY_REGISTRIES, (name) => id(`registry.${name}`));
  const energyProgrammes = namedIds(options.energyProgrammes, ENERGY_PROGRAMME_TYPES, (name) => id(name));
  const withDemoAttestors = options.demoAttestors ?? isLocal;
  const edsdTransfers = edsdTransfersOption(options.edsdTransfers ?? "closed");
  const transfersOpen = edsdTransfers === "open";
  const redemptionFeeBps = redemptionFeeOption(options.redemptionFeeBps ?? 0);
  const redemptionFeeRecipient = redemptionFeeBps > 0 ? treasury : E.ZeroAddress;

  // The safety rails of a public network: checked before anything is sent.
  const refusals = publicNetworkRefusals({
    chainId, adminDelay, admin: finalAdmin, allowEoaAdmin,
    adminHasCode: isLocal ? true : (await ethers.provider.getCode(finalAdmin)) !== "0x",
    demoAttestors: withDemoAttestors, edmGiven: Boolean(options.edm) || Boolean(options.bridge),
    minEdmPerEdsdGiven: options.minEdmPerEdsd !== undefined,
    deployer: admin, operator: options.operator ? operator : null, redeemer: options.redeemer ? redeemer : null,
    mirrorDeployed: Boolean(options.l1), allowExporterWithoutMirror: options.allowExporterWithoutMirror === true,
  });
  // The rule on the operating keys also holds on a local chain when the admin is handed over.
  if (isLocal) {
    refusals.push(...operatingKeyRefusals({
      chainId, deployer: admin, admin: finalAdmin,
      operator: options.operator ? operator : null, redeemer: options.redeemer ? redeemer : null,
    }));
  }
  // The bridge leg: both chains are read and its own rails applied, still before anything is sent.
  let plan = null;
  if (options.bridge) {
    if (!options.l1) throw new Error("the bridge tokens need the L1: give `l1` (EDMA_L1_RPC_URL and EDMA_L1_MESSENGER) together with `bridge`");
    plan = await resolveBridge(hre, {
      bridge: options.bridge, chainId, l2Provider: ethers.provider, l1Signer: options.l1.signer,
      l1Messenger: addressOption(options.l1.messenger, "L1 messenger"), l2Messenger,
      edmGiven: options.edm ? addressOption(options.edm, "EDM token") : null,
      deployer: admin, finalAdmin, guardian, adminDelay, allowEoaAdmin, deploysL1Edsd: transfersOpen,
    });
    refusals.push(...plan.refusals);
  }
  if (refusals.length > 0) {
    throw new Error(`deployment on chain ${chainId} REFUSED (${refusals.length}):\n  - ${refusals.join("\n  - ")}`);
  }
  // True when the deployer's key must end the run with no power of its own: every public
  // network, and every run that hands the admin over.
  const deployerRetires = !isLocal || !same(finalAdmin, admin);
  if (same(guardian, admin) || same(guardian, finalAdmin)) {
    throw new Error("the guardian must be a different account from the admin (it is the fast pause key)");
  }
  if (maxBuybackAmount > periodCap) {
    throw new Error(`the most one buyback may take out (${maxBuybackAmount}) is above the period cap (${periodCap})`);
  }
  if (buybackWindow > periodLength) {
    throw new Error(`the buyback window (${buybackWindow} s) is longer than the period (${periodLength} s)`);
  }
  if (minEdmPerEdsd <= 0n) throw new Error("the price bound (minEdmPerEdsd) must be positive");

  log("EDMA L2 — deployment");
  log("─".repeat(72));
  log(`  network       ${hre.network.name} (chain ${chainId})`);
  log(`  deployer      ${admin}  (admin of every contract${same(finalAdmin, admin) ? "" : " while it wires them"})`);
  if (!same(finalAdmin, admin)) log(`  final admin   ${finalAdmin}  (every admin power is handed over to it; it must accept)`);
  log(`  balance       ${ethers.formatEther(await ethers.provider.getBalance(admin))} ETH`);
  log(`  operator      ${operator}`);
  log(`  redeemer      ${redeemer}`);
  log(`  guardian      ${guardian}  (pause only)`);
  log(`  treasury      ${treasury}`);
  log(`  admin delay   ${adminDelay} s`);
  log(`  redemption    ${redemptionFeeBps > 0
    ? `fee ${redemptionFeeBps} bps of every USDvf redemption, to the treasury (EDSD_REDEMPTION_FEE_BPS, D-37)`
    : "no fee (EDSD_REDEMPTION_FEE_BPS unset or 0, D-37)"}`);
  log(`  buybacks      at most ${E.formatUnits(maxBuybackAmount, 6)} USDvf each, ${E.formatUnits(periodCap, 6)} USDvf per ${periodLength} s, at least ${E.formatUnits(minEdmPerEdsd, 18)} EDM per USDvf`);
  log(`  EDM token     ${options.edm
    ? `${options.edm} (given)`
    : plan
      ? `L2EDM is deployed, bridged from ${plan.l1Edm ? `EDM ${plan.l1Edm} on L1` : "a STAND-IN L1 EDM deployed here (local chains only)"}`
      : "NO L1 BRIDGE GIVEN → the fallback mock (MockBridgedEDM) is deployed: not a bridged token, nothing is really burned"}`);
  log(`  USDvf         ${transfersOpen
    ? "OPEN (EDSD_TRANSFERS=open): openTransfers() is called in this run, any address may receive USDvf"
    : "CLOSED loop (D-30, the default): only participants admitted by the admin of the EDSD contract may receive USDvf"}`);
  if (plan) {
    log(`  bridge        L1StandardBridge ${plan.l1Bridge} (L1 chain ${plan.l1ChainId}) ↔ L2StandardBridge ${plan.l2Bridge}`);
    log(transfersOpen
      ? `  L1EDSD        admin ${plan.l1EdsdAdmin}, guardian ${plan.l1EdsdGuardian}, admin delay ${plan.l1EdsdAdminDelay} s (on L1)`
      : "  L1EDSD        NOT deployed: USDvf is closed (D-30); only the EDM leg of the bridge is deployed");
  }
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
  step("EDSD contract (USDvf) and FeeRouter");
  const edsd = await deploy("EDSD", [admin, adminDelay]);
  const edsdAddr = await edsd.getAddress();
  const feeRouter = await deploy("FeeRouter", [admin, adminDelay]);

  step(plan && plan.deploysEdm ? "EDM: L1EDMBurnLedger on L1, L2EDM on L2 (bridged EDM with a real burn); then BurnReserve" : "EDM token and BurnReserve");
  let edmAddr;
  let edmIsMock = false;
  let edmKind = "given";
  let edmBridge = null; // result of deployEdmBridge
  if (options.edm) {
    edmAddr = addressOption(options.edm, "EDM token");
    if ((await ethers.provider.getCode(edmAddr)) === "0x") throw new Error(`the EDM token ${edmAddr} has no code on chain ${chainId}`);
    if (plan && plan.givenEdm) edmKind = "L2EDM";
    log(`     · EDM token given: ${edmAddr}${plan ? (plan.givenEdm ? " (an L2EDM of this bridge)" : " (NOT an L2EDM of this bridge: nothing about EDM is recorded in the bridge section)") : ""}`);
  } else if (plan) {
    // EDM as it really exists on L2: minted and burned by the L2StandardBridge for deposits and
    // withdrawals, and burnable by its holder — which is what BurnReserve does on a close.
    edmBridge = await B.deployEdmBridge(hre, {
      l1Signer: options.l1.signer, l2Signer: deployer, l2Provider: ethers.provider, l1Bridge: plan.l1Bridge, l2Bridge: plan.l2Bridge,
      l1Edm: plan.l1Edm, name: plan.l2EdmName, symbol: plan.l2EdmSymbol, withLedger: plan.withLedger,
      keys: { l1KeyGiven: true, l2KeyGiven: true }, log: (m) => log(`   ${m}`),
    });
    edmAddr = edmBridge.l2Edm.address;
    edmKind = "L2EDM";
    if (edmBridge.l1Edm.standIn) log(`     → StandInL1EDM (L1 chain ${plan.l1ChainId}): ${edmBridge.l1Edm.address}  (tx ${edmBridge.l1Edm.deployTx})`);
    if (edmBridge.ledger) log(`     → L1EDMBurnLedger (L1 chain ${plan.l1ChainId}): ${edmBridge.ledger.address}  (tx ${edmBridge.ledger.deployTx})`);
    log(`     → L2EDM: ${edmAddr}  (tx ${edmBridge.l2Edm.deployTx})`);
    log(`     ✓ ${edmBridge.checks.length} checks of the EDM pair passed`);
  } else {
    log("     ! NO L1 BRIDGE: deploying the fallback MockBridgedEDM. It is not bridged from anywhere and its holders cannot");
    log("       burn it, so BurnReserve moves bought EDM to its sink instead of destroying it. Local runs without an L1 only.");
    edmKind = "MockBridgedEDM";
    // Stand-in for EDM as it will exist on L2 (an OptimismMintableERC20): only the "bridge" mints,
    // holders cannot burn, so BurnReserve destroys through its sink. The deployer plays the bridge.
    const edm = await deploy("MockBridgedEDM", [admin]);
    edmAddr = await edm.getAddress();
    edmIsMock = true;
  }
  const burnReserve = await deploy("BurnReserve", [
    edsdAddr, edmAddr, admin, adminDelay, maxBuybackAmount, buybackWindow, periodCap, periodLength,
  ]);
  const burnReserveAddr = await burnReserve.getAddress();
  // Without a price bound no buyback can be opened (PriceBoundNotSet).
  await send(
    `BurnReserve.setMinEdmPerEdsd(${E.formatUnits(minEdmPerEdsd, 18)} EDM per USDvf)`,
    burnReserve.setMinEdmPerEdsd(minEdmPerEdsd)
  );

  // ── Trade application ─────────────────────────────────────────────────────
  step("Trade application: fact type and its purposes (network), application, fact-type permission");
  await send("registerFactType(BILL_OF_LADING)", registry.registerFactType(FACT_TYPES.BILL_OF_LADING, true));
  // A schema on a shared fact type can only use a purpose the network has registered for it.
  for (const p of TRADE_FACT_PURPOSES) {
    await send(`registerFactPurpose(${p.factTypeName}, ${p.purposeName})`, registry.registerFactPurpose(p.factType, p.purpose));
  }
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

  step("FeeRouter: the fee codes of market orders (transfer fee, market release fee)");
  {
    const t = MARKET_FEES.transfer;
    const r = MARKET_FEES.marketRelease;
    await send(
      `FeeRouter.setGlobalFee(TRANSFER_FEE, ${t.rateBps}, ${t.cumulativeCapBps})`,
      feeRouter.setGlobalFee(await settlement.FEE_TRANSFER(), t.rateBps, t.cumulativeCapBps)
    );
    await send(
      `FeeRouter.setGlobalFee(MARKET_RELEASE_FEE, ${r.rateBps}, ${r.cumulativeCapBps})`,
      feeRouter.setGlobalFee(await settlement.FEE_MARKET_RELEASE(), r.rateBps, r.cumulativeCapBps)
    );
  }

  step("Wire TradeSettlement, the EDSD contract (USDvf) and BurnReserve: consumer, roles, guardian");
  const CONTROLLER_ROLE = await edsd.CONTROLLER_ROLE();
  const REDEEMER_ROLE = await edsd.REDEEMER_ROLE();
  const PAUSER_ROLE = await edsd.PAUSER_ROLE();
  const OPERATOR_ROLE = await settlement.OPERATOR_ROLE();
  await send("PoVRegistry.setConsumer(trade app, TradeSettlement)", registry.setConsumer(APP_ID, settlementAddr, true));
  await send("EDSD.grantRole(CONTROLLER_ROLE, TradeSettlement)", edsd.grantRole(CONTROLLER_ROLE, settlementAddr));
  await send("EDSD.grantRole(REDEEMER_ROLE, redeemer)", edsd.grantRole(REDEEMER_ROLE, redeemer));
  await send("EDSD.grantRole(PAUSER_ROLE, guardian)", edsd.grantRole(PAUSER_ROLE, guardian));
  await send("TradeSettlement.grantRole(OPERATOR_ROLE, operator)", settlement.grantRole(OPERATOR_ROLE, operator));
  await send("TradeSettlement.grantRole(PAUSER_ROLE, guardian)", settlement.grantRole(await settlement.PAUSER_ROLE(), guardian));
  await send("BurnReserve.grantRole(OPERATOR_ROLE, operator)", burnReserve.grantRole(await burnReserve.OPERATOR_ROLE(), operator));
  await send("BurnReserve.grantRole(PAUSER_ROLE, guardian)", burnReserve.grantRole(await burnReserve.PAUSER_ROLE(), guardian));

  // ── USDvf closed loop (D-30) ──────────────────────────────────────────────
  // The token is deployed closed. The system's receiving addresses — where TradeSettlement sends
  // the fees (treasury, BurnReserve) — are admitted now, by the deployer while it is still the
  // admin, so that a settlement can pay its fee in either mode. Nobody else: suppliers, desks and
  // other holders are admitted by the admin as they are onboarded.
  step(`USDvf closed loop (D-30): admit the system's receiving addresses${transfersOpen ? ", then open transfers (EDSD_TRANSFERS=open)" : ""}`);
  const participants = [treasury, burnReserveAddr];
  await send(`EDSD.admitParticipants([treasury ${treasury}, BurnReserve ${burnReserveAddr}])`, edsd.admitParticipants(participants));
  if (transfersOpen) {
    await send("EDSD.openTransfers() — one-way: any address may receive USDvf from now on", edsd.openTransfers());
  } else {
    log("     · USDvf stays CLOSED: only participants may receive it (bridge-out to L1 included: no L1EDSD in this run).");
    log("       To open later: the admin of the EDSD contract calls openTransfers() (one-way), then script/bridge/deploy-l1-edsd.js deploys L1EDSD.");
  }
  // The redemption fee (D-37): set only when a rate is given; its recipient, the treasury, is a
  // participant from the step above.
  if (redemptionFeeBps > 0) {
    await send(
      `EDSD.setRedemptionFee(${redemptionFeeBps} bps, treasury ${treasury})`,
      edsd.setRedemptionFee(redemptionFeeBps, redemptionFeeRecipient)
    );
  } else {
    log("     · USDvf redemption fee: 0 (EDSD_REDEMPTION_FEE_BPS unset); the admin of the EDSD contract can set one with setRedemptionFee.");
  }

  step("Schemas of the trade application");
  for (const name of Object.keys(SCHEMA_IDS)) {
    await send(
      `setSchema(TRADE_${name}_V1)  roles [${SCHEMA_ROLES[name].join(", ")}]`,
      registry.setSchema(APP_ID, SCHEMA_IDS[name], tradeSchema(name))
    );
  }

  // ── Market orders of the trade application ────────────────────────────────
  step("Market orders: fact type MARKET_MILESTONE and its purposes (network), schemas, advance limit, arbitration schema");
  await send("registerFactType(MARKET_MILESTONE)", registry.registerFactType(MARKET_FACT_TYPES.MARKET_MILESTONE, true));
  for (const p of MARKET_FACT_PURPOSES) {
    await send(`registerFactPurpose(${p.factTypeName}, ${p.purposeName})`, registry.registerFactPurpose(p.factType, p.purpose));
  }
  await send(
    "setFactTypeApplication(MARKET_MILESTONE, trade app)",
    registry.setFactTypeApplication(MARKET_FACT_TYPES.MARKET_MILESTONE, APP_ID, true)
  );
  for (const name of Object.keys(MARKET_SCHEMA_IDS)) {
    await send(
      `setSchema(MARKET_${name}_V1)  roles [${MARKET_SCHEMAS[name].roles.join(", ")}]`,
      registry.setSchema(APP_ID, MARKET_SCHEMA_IDS[name], marketSchema(name))
    );
  }
  await send(`TradeSettlement.setMaxAdvanceBps(${MARKET_MAX_ADVANCE_BPS})`, settlement.setMaxAdvanceBps(MARKET_MAX_ADVANCE_BPS));
  await send("TradeSettlement.setArbitrationSchema(MARKET_DISPUTE_V1)", settlement.setArbitrationSchema(MARKET_SCHEMA_IDS.DISPUTE));
  const marketModule = await settlement.marketModule();
  log(`     · market module (TradeSettlementMarket, created by TradeSettlement, run by DELEGATECALL): ${marketModule}`);

  // ── Energy application ────────────────────────────────────────────────────
  step("Energy application: fact types and their purposes (network), application, fact-type permissions");
  for (const [name, factType] of Object.entries(ENERGY_FACT_TYPES)) {
    await send(`registerFactType(${name})`, registry.registerFactType(factType, true));
  }
  for (const p of ENERGY_FACT_PURPOSES) {
    await send(`registerFactPurpose(${p.factTypeName}, ${p.purposeName})`, registry.registerFactPurpose(p.factType, p.purpose));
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
  for (const [name, registryId] of Object.entries(energyRegistries)) {
    await send(`EnergyApplication.setRegistryAllowed(${name})`, energyApp.setRegistryAllowed(registryId, true));
  }
  for (const [name, programmeType] of Object.entries(energyProgrammes)) {
    await send(`EnergyApplication.setEnergyProgramme(${name})`, energyApp.setEnergyProgramme(programmeType, true));
  }
  await send("EnergyApplication.grantRole(OPERATOR_ROLE, operator)", energyApp.grantRole(await energyApp.OPERATOR_ROLE(), operator));
  await send("EnergyApplication.grantRole(PAUSER_ROLE, guardian)", energyApp.grantRole(await energyApp.PAUSER_ROLE(), guardian));

  // ── Demo attestors ────────────────────────────────────────────────────────
  const attestors = withDemoAttestors ? demoAttestors() : { trade: [], energy: [], market: [] };
  if (withDemoAttestors) {
    step("Admit the demo attestors and approve them for their shared fact types (public development keys; local chains only)");
    const factTypeIds = { ...FACT_TYPES, ...ENERGY_FACT_TYPES, ...MARKET_FACT_TYPES };
    for (const [appName, appId, list] of [
      ["trade", APP_ID, attestors.trade], ["energy", ENERGY_APP_ID, attestors.energy], ["trade (market)", APP_ID, attestors.market],
    ]) {
      for (const a of list) {
        await send(
          `admit ${a.who} ${a.address} as ${a.role} in the ${appName} application`,
          registry.admitAttestor(appId, a.address, a.orgId, [a.roleId])
        );
        // Admission is the application's decision; for a shared fact type the network must agree.
        for (const factTypeName of a.factTypes) {
          await send(
            `network approval: ${a.who} for ${factTypeName}`,
            registry.setFactTypeAttestor(factTypeIds[factTypeName], a.address, true)
          );
        }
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

  // ── L1EDSD (EDSD on Ethereum) ─────────────────────────────────────────────
  let bridge = null;
  if (plan) {
    let l1Edsd = null;
    if (transfersOpen) {
      step("L1EDSD on L1: the representation of USDvf for the rollup's StandardBridge");
      l1Edsd = await B.deployL1EDSD(hre, {
        l1Signer: options.l1.signer, l2Provider: ethers.provider, l1Bridge: plan.l1Bridge, l2Bridge: plan.l2Bridge, edsd: edsdAddr,
        name: plan.l1EdsdName, symbol: plan.l1EdsdSymbol, admin: plan.l1EdsdAdmin, adminDelay: plan.l1EdsdAdminDelay,
        guardian: plan.l1EdsdGuardian, allowEoaAdmin, keys: { l1KeyGiven: true }, log: (m) => log(`   ${m}`),
      });
      log(`     → L1EDSD (L1 chain ${plan.l1ChainId}): ${l1Edsd.address}  (tx ${l1Edsd.deployTx})  "${l1Edsd.name}" / ${l1Edsd.symbol}`);
      log(`     ✓ ${l1Edsd.checks.length} checks of L1EDSD passed`);
      for (const p of l1Edsd.pending) log(`     ! STILL TO DO: ${p}`);
    } else {
      step("L1EDSD on L1: NOT deployed — USDvf is closed (D-30)");
      log("     · while USDvf is closed it cannot leave EDMA L2: the L2StandardBridge (a predeploy) can never be a participant,");
      log("       so a bridge-out reverts RecipientNotParticipant. The EDM leg (L2EDM, L1EDMBurnLedger) is deployed as usual.");
      log("       To open later: the admin of the EDSD contract calls openTransfers(), then script/bridge/deploy-l1-edsd.js deploys L1EDSD.");
    }
    let given = null;
    let limits = null;
    if (edmKind === "L2EDM") {
      const token = await ethers.getContractAt("L2EDM", edmAddr);
      limits = { min: Number(await token.MIN_REPORT_GAS_LIMIT()), max: Number(await token.MAX_REPORT_GAS_LIMIT()) };
      if (plan.givenEdm) {
        given = { ...plan.givenEdm, l1TokenHasBurnSelector: await B.hasBurnSelector(options.l1.signer.provider, plan.givenEdm.l1Token) };
      }
    }
    bridge = bridgeSection(plan, { edsd: edsdAddr, l1Edsd, edm: edmBridge, given, limits });
  }

  // ── Hand the applications over (two-step) ─────────────────────────────────
  const handover = !same(appOwner, admin);
  if (handover) {
    step(`Start the two-step transfer of both applications to ${appOwner}`);
    await send("transferApplication(trade app)", registry.transferApplication(APP_ID, appOwner));
    await send("transferApplication(energy app)", registry.transferApplication(ENERGY_APP_ID, appOwner));
    log(`     ! ${appOwner} must call PoVRegistry.acceptApplication for each application; until then the deployer owns them`);
  }

  // ── Hand the admin powers over (two-step everywhere) ──────────────────────
  const adminHandover = !same(finalAdmin, admin);
  if (adminHandover) {
    step(`Start the handover of every admin power to ${finalAdmin}`);
    for (const [name, contract] of [
      ["EDSD", edsd], ["FeeRouter", feeRouter], ["TradeSettlement", settlement], ["BurnReserve", burnReserve], ["EnergyApplication", energyApp],
    ]) {
      await send(`${name}.beginDefaultAdminTransfer`, contract.beginDefaultAdminTransfer(finalAdmin));
    }
    await send("PoVRegistry.transferNetworkAdmin", registry.transferNetworkAdmin(finalAdmin));
    log(`     ! ${finalAdmin} must call acceptDefaultAdminTransfer on the contracts EDSD, FeeRouter, TradeSettlement, BurnReserve and`);
    log(`       EnergyApplication (not before ${adminDelay} s from now) and PoVRegistry.acceptNetworkAdmin;`);
    log(`       until then the deployer ${admin} is the admin. EnergyLedger and EnergyCertificate keep the deployer`);
    log("       as their (immutable) admin: its only power was to name the energy application, once, and is used up.");
  }

  // ── The deployer's key keeps nothing ──────────────────────────────────────
  // Last step of a run on a public network or with a hand-over: the deployer gives up every
  // role it still holds. With the rule on operator and redeemer it holds none; this makes it so
  // whatever the options were, and verifyWiring reads it back. (DEFAULT_ADMIN_ROLE cannot be
  // renounced: it leaves the deployer when the final admin accepts the hand-over started above.)
  if (deployerRetires) {
    step("The deployer renounces every role it still holds");
    let renounced = 0;
    for (const [name, contract, roleNames] of [
      ["EDSD", edsd, ["CONTROLLER_ROLE", "REDEEMER_ROLE", "PAUSER_ROLE"]],
      ["TradeSettlement", settlement, ["OPERATOR_ROLE", "PAUSER_ROLE"]],
      ["BurnReserve", burnReserve, ["OPERATOR_ROLE", "PAUSER_ROLE"]],
      ["EnergyApplication", energyApp, ["OPERATOR_ROLE", "PAUSER_ROLE"]],
    ]) {
      for (const roleName of roleNames) {
        const role = await contract[roleName]();
        if (!(await contract.hasRole(role, admin))) continue;
        await send(`${name}.renounceRole(${roleName}) by the deployer`, contract.renounceRole(role, admin));
        renounced += 1;
      }
    }
    log(`     · ${renounced === 0 ? "nothing to renounce: the deployer holds no operating role" : `${renounced} role(s) renounced`}`);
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
  const publicAttestor = (a) => ({
    role: a.role, roleId: a.roleId, address: a.address, organisation: a.organisation, orgId: a.orgId, factTypes: [...a.factTypes],
  });
  const deployment = {
    chainId,
    network: hre.network.name,
    deployer: admin,
    deployedAt: new Date(Number(block.timestamp) * 1000).toISOString(),
    blockNumber: block.number,
    contracts,
    accounts: {
      admin, pendingAdmin: adminHandover ? finalAdmin : null, operator, redeemer, guardian, treasury,
      applicationOwner: admin, pendingApplicationOwner: handover ? appOwner : null,
    },
    config: {
      adminDelay: Number(adminDelay),
      maxBuybackAmount: maxBuybackAmount.toString(),
      buybackWindow: Number(buybackWindow),
      demoAttestors: withDemoAttestors,
      allowEoaAdmin,
      // The deployer's key must hold no role and no admin power of its own (hand-overs it
      // started excepted): true on a public network and whenever the admin is handed over.
      deployerRetires,
      allowExporterWithoutMirror: options.allowExporterWithoutMirror === true,
    },
    // Access-control grants: contract → role name → holders. Read back by verifyWiring.
    roles: {
      EDSD: { DEFAULT_ADMIN_ROLE: [admin], CONTROLLER_ROLE: [settlementAddr], REDEEMER_ROLE: [redeemer], PAUSER_ROLE: [guardian] },
      FeeRouter: { DEFAULT_ADMIN_ROLE: [admin] },
      TradeSettlement: { DEFAULT_ADMIN_ROLE: [admin], OPERATOR_ROLE: [operator], PAUSER_ROLE: [guardian] },
      BurnReserve: { DEFAULT_ADMIN_ROLE: [admin], OPERATOR_ROLE: [operator], PAUSER_ROLE: [guardian] },
      EnergyApplication: { DEFAULT_ADMIN_ROLE: [admin], OPERATOR_ROLE: [operator], PAUSER_ROLE: [guardian] },
    },
    // The milestone fee as the FeeRouter constructor sets it (new orders take the terms in force
    // when they are funded; a funded order keeps its own).
    // and the USDvf redemption fee (D-37): rate and recipient as this run set them.
    fees: { milestone: { ...MILESTONE_FEE }, redemption: { bps: redemptionFeeBps, recipient: redemptionFeeRecipient } },
    trade: {
      appId: APP_ID,
      schemas: { ...SCHEMA_IDS },
      roles: { ...ROLES },
      factTypes: { ...FACT_TYPES },
      purposes: { ...PURPOSES },
      factPurposes: TRADE_FACT_PURPOSES.map((p) => ({ ...p })),
      treasury,
      burnReserve: burnReserveAddr,
      attestors: attestors.trade.map(publicAttestor),
    },
    // Market orders of the trade application (TradeSettlement's market module, fee codes,
    // fact type, purposes, roles, schemas, advance limit, arbitration schema, demo approvers).
    market: {
      module: marketModule,
      fees: { transfer: { ...MARKET_FEES.transfer }, marketRelease: { ...MARKET_FEES.marketRelease } },
      factTypes: { ...MARKET_FACT_TYPES },
      purposes: { ...MARKET_PURPOSES },
      roles: { ...MARKET_ROLES },
      schemas: { ...MARKET_SCHEMA_IDS },
      factPurposes: MARKET_FACT_PURPOSES.map((p) => ({ ...p })),
      maxAdvanceBps: MARKET_MAX_ADVANCE_BPS,
      arbitrationSchemaId: MARKET_SCHEMA_IDS.DISPUTE,
      attestors: attestors.market.map(publicAttestor),
    },
    energy: {
      appId: ENERGY_APP_ID,
      schemas: { ...ENERGY_SCHEMA_IDS },
      roles: { ...ENERGY_ROLES },
      factTypes: { ...ENERGY_FACT_TYPES },
      purposes: { ...ENERGY_PURPOSES },
      factPurposes: ENERGY_FACT_PURPOSES.map((p) => ({ ...p })),
      registries: energyRegistries,
      programmes: energyProgrammes,
      attestors: attestors.energy.map(publicAttestor),
    },
    burn: {
      edm: edmAddr,
      edmIsMock,
      // "L2EDM": bridged from L1, burned in supply by BurnReserve (the sink stays empty);
      // "MockBridgedEDM": the fallback of a run without an L1; "given": some other token.
      edmKind,
      sink: await burnReserve.sink(),
      maxBuybackAmount: maxBuybackAmount.toString(),
      buybackWindow: Number(buybackWindow),
      periodCap: periodCap.toString(),
      periodLength: Number(periodLength),
      minEdmPerEdsd: minEdmPerEdsd.toString(),
    },
    // The tokens' metadata as read from chain at the end of the deploy (public name and symbol;
    // the keys stay the internal contract names). The L1 token's is in bridge.edsd.
    tokens: {
      EDSD: { name: await edsd.name(), symbol: await edsd.symbol(), decimals: Number(await edsd.decimals()) },
    },
    // The USDvf closed loop (D-30) as this deployment left it: transfersOpen (EDSD.transfersOpen())
    // and the participants it admitted, in order. Ops tools read this exact shape.
    closedLoop: { transfersOpen, participants: [...participants] },
    export: {
      exporter: exporterAddr,
      l2Messenger,
      mirror: l1 ? l1.PoVMirror : null,
      l1,
    },
    // The bridge tokens (null: none deployed in this run). See script/lib/bridge.js, bridgeSection.
    bridge,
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
  await eq(
    `PoVRegistry.pendingNetworkAdmin == ${acc.pendingAdmin || "none"}`,
    () => registry.pendingNetworkAdmin(), acc.pendingAdmin || E.ZeroAddress
  );
  await eq("PoVRegistry.guardian == guardian", () => registry.guardian(), acc.guardian);
  await isFalse("PoVGate is not paused", () => gate.paused());
  check("guardian is not the admin", !same(acc.guardian, acc.admin) && !same(acc.guardian, acc.pendingAdmin || ""));

  // Access control: every grant listed in the deployment, the default admin, its delay and its
  // pending handover on all five AccessControlDefaultAdminRules contracts; on the four pausable
  // ones the guardian's PAUSER_ROLE and the pause state. (FeeRouter cannot be paused.)
  const acContracts = { EDSD: edsd, FeeRouter: feeRouter, TradeSettlement: settlement, BurnReserve: burnReserve, EnergyApplication: energyApp };
  const requiredRoles = {
    EDSD: ["DEFAULT_ADMIN_ROLE", "CONTROLLER_ROLE", "REDEEMER_ROLE", "PAUSER_ROLE"],
    FeeRouter: ["DEFAULT_ADMIN_ROLE"],
  };
  for (const [name, contract] of Object.entries(acContracts)) {
    const pausable = name !== "FeeRouter";
    const grants = (deployment.roles || {})[name];
    if (!grants) {
      check(`${name} has its role grants in the deployment`, false, "no roles entry");
      continue;
    }
    for (const required of requiredRoles[name] || ["DEFAULT_ADMIN_ROLE", "OPERATOR_ROLE", "PAUSER_ROLE"]) {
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
    await isTrue(`${name}: admin holds DEFAULT_ADMIN_ROLE`, async () => contract.hasRole(await contract.DEFAULT_ADMIN_ROLE(), acc.admin));
    await read(
      `${name}.pendingDefaultAdmin == ${acc.pendingAdmin || "none"}`,
      () => contract.pendingDefaultAdmin(), (p) => same(p[0], acc.pendingAdmin || E.ZeroAddress), acc.pendingAdmin || E.ZeroAddress
    );
    await isFalse(`${name}: guardian does not hold DEFAULT_ADMIN_ROLE`, async () => contract.hasRole(await contract.DEFAULT_ADMIN_ROLE(), acc.guardian));
    if (!pausable) continue;
    await isTrue(`${name}: guardian holds PAUSER_ROLE`, async () => contract.hasRole(await contract.PAUSER_ROLE(), acc.guardian));
    await isFalse(`${name}: admin does not hold PAUSER_ROLE`, async () => contract.hasRole(await contract.PAUSER_ROLE(), acc.admin));
    await isFalse(`${name} is not paused`, () => contract.paused());
  }
  await isTrue("EDSD contract: TradeSettlement has CONTROLLER_ROLE", async () => edsd.hasRole(await edsd.CONTROLLER_ROLE(), c.TradeSettlement));
  await isTrue("EDSD contract: redeemer has REDEEMER_ROLE", async () => edsd.hasRole(await edsd.REDEEMER_ROLE(), acc.redeemer));
  for (const [name, contract] of [["TradeSettlement", settlement], ["BurnReserve", burnReserve], ["EnergyApplication", energyApp]]) {
    await isTrue(`${name}: operator has OPERATOR_ROLE`, async () => contract.hasRole(await contract.OPERATOR_ROLE(), acc.operator));
  }

  // One-time setters: none may be left unused. An unset one stays callable (by the deployer for
  // the ledger and the two energy contracts, by the network admin for the registry and the
  // exporter) and whoever calls it decides what the contract obeys.
  const isSet = (label, fn) => read(label, fn, (a) => E.isAddress(a) && !same(a, E.ZeroAddress), "a non-zero address");
  await isSet("one-time setter used: OneClaimLedger.setGate", () => ledger.gate());
  await isSet("one-time setter used: PoVRegistry.setGate", () => registry.gate());
  await isSet("one-time setter used: EnergyLedger.setApplication", () => energyLedger.application());
  await isSet("one-time setter used: EnergyCertificate.setApplication", () => energyCertificate.application());
  const publicChain = !LOCAL_CHAIN_IDS.includes(chainId);
  if (publicChain && !deployment.config?.allowExporterWithoutMirror) {
    await isSet("one-time setter used: PoVExporter.setMirror (required on a public network)", () => exporter.mirror());
  } else if (!(deployment.export || {}).mirror) {
    log("     · PoVExporter.setMirror is unused: the registry's network admin can still call it, once");
  }

  // EDSD locks belong to their controller: a controller keeps CONTROLLER_ROLE until its locks
  // are all released or reclaimed (IEDSD, migration rule). Every locked EDSD must therefore
  // belong to a controller the deployment lists (each of which was checked above to hold the role).
  const controllers = ((deployment.roles || {}).EDSD || {}).CONTROLLER_ROLE || [];
  await read(
    "EDSD contract: every locked USDvf belongs to a listed controller that holds CONTROLLER_ROLE (no stranded locks)",
    async () => {
      let sum = 0n;
      for (const controller of controllers) sum += await edsd.lockedByController(controller);
      return [sum, await edsd.totalLocked()];
    },
    ([sum, total]) => sum === total, "the listed controllers' locks to add up to totalLocked"
  );

  // The deployer's key. On a public network, and whenever the admin was handed over, it must
  // hold no role anywhere and be neither network admin nor application owner — except for the
  // hand-overs it started and the new holder has not accepted yet, which are listed.
  const retired = deployment.config?.deployerRetires ?? (publicChain || Boolean(acc.pendingAdmin));
  if (retired) {
    const deployer = deployment.deployer;
    const pending = [];
    const nonAdminRoles = { EDSD: ["CONTROLLER_ROLE", "REDEEMER_ROLE", "PAUSER_ROLE"], FeeRouter: [] };
    check("the deployer is not the operator", !same(acc.operator, deployer), `operator ${acc.operator}`);
    check("the deployer is not the redeemer", !same(acc.redeemer, deployer), `redeemer ${acc.redeemer}`);
    check("the deployer is not the guardian", !same(acc.guardian, deployer), `guardian ${acc.guardian}`);
    for (const [name, contract] of Object.entries(acContracts)) {
      for (const roleName of nonAdminRoles[name] || ["OPERATOR_ROLE", "PAUSER_ROLE"]) {
        await isFalse(`${name}: the deployer does not hold ${roleName}`, async () => contract.hasRole(await contract[roleName](), deployer));
      }
      // The default admin cannot be renounced: either it has left the deployer already, or a
      // hand-over to the final admin is pending.
      await read(
        `${name}: the deployer is not the default admin (or its hand-over to ${acc.pendingAdmin || "the final admin"} is pending)`,
        async () => [await contract.defaultAdmin(), (await contract.pendingDefaultAdmin())[0]],
        ([current, next]) => {
          if (!same(current, deployer)) return true;
          const ok = Boolean(acc.pendingAdmin) && same(next, acc.pendingAdmin);
          if (ok) pending.push(`${name}.acceptDefaultAdminTransfer() by ${acc.pendingAdmin}`);
          return ok;
        },
        "another admin, or a pending hand-over"
      );
    }
    await read(
      "PoVRegistry: the deployer is not the network admin (or its hand-over is pending)",
      async () => [await registry.networkAdmin(), await registry.pendingNetworkAdmin()],
      ([current, next]) => {
        if (!same(current, deployer)) return true;
        const ok = Boolean(acc.pendingAdmin) && same(next, acc.pendingAdmin);
        if (ok) pending.push(`PoVRegistry.acceptNetworkAdmin() by ${acc.pendingAdmin}`);
        return ok;
      },
      "another network admin, or a pending hand-over"
    );
    for (const [appName, appId] of [["trade", (deployment.trade || {}).appId], ["energy", (deployment.energy || {}).appId]]) {
      await read(
        `PoVRegistry: the deployer does not own the ${appName} application (or its hand-over is pending)`,
        async () => [await registry.applicationOwner(appId), await registry.pendingApplicationOwner(appId)],
        ([current, next]) => {
          if (!same(current, deployer)) return true;
          const ok = Boolean(acc.pendingApplicationOwner) && same(next, acc.pendingApplicationOwner);
          if (ok) pending.push(`PoVRegistry.acceptApplication(${appName}) by ${acc.pendingApplicationOwner}`);
          return ok;
        },
        "another owner, or a pending hand-over"
      );
    }
    await read(
      "PoVRegistry: the deployer is not the guardian",
      () => registry.guardian(), (g) => !same(g, deployer), "another guardian"
    );
    if (pending.length > 0) {
      log(`     ! ${pending.length} hand-over(s) pending — until each is accepted the deployer ${deployer} still holds that power:`);
      for (const p of pending) log(`         · ${p}`);
    }
    checks.pendingHandovers = pending;
  }

  // Fees and the burn reserve
  const fee = (deployment.fees || {}).milestone || {};
  check("the deployment records the milestone fee terms", Number.isInteger(fee.rateBps) && Number.isInteger(fee.cumulativeCapBps), "no fees.milestone entry");
  await read(
    `FeeRouter: milestone fee terms are ${fee.rateBps} bps with a ${fee.cumulativeCapBps} bps cumulative cap`,
    async () => feeRouter.feeTerms(E.ZeroHash, await feeRouter.FEE_MILESTONE()),
    (t) => Number(t.rateBps) === fee.rateBps && Number(t.cumulativeCapBps) === fee.cumulativeCapBps, `${fee.rateBps} / ${fee.cumulativeCapBps} bps`
  );
  await read(
    "FeeRouter: the milestone fee code is active",
    async () => feeRouter.effectiveFee(E.ZeroHash, await feeRouter.FEE_MILESTONE()), (f) => f.active === true, "active"
  );
  // The USDvf redemption fee (D-37). A file without fees.redemption predates D-37 and fails.
  const redemption = (deployment.fees || {}).redemption || {};
  const redemptionOk = Number.isInteger(redemption.bps) && redemption.bps >= 0 && redemption.bps <= MAX_REDEMPTION_FEE_BPS &&
    E.isAddress(redemption.recipient || "") && (redemption.bps === 0 || !same(redemption.recipient, E.ZeroAddress));
  check("the deployment records the USDvf redemption fee (fees.redemption: bps 0..100, recipient)", redemptionOk,
    "no valid fees.redemption entry: the file predates decision D-37 — deploy again");
  if (redemptionOk) {
    await read(`USDvf: EDSD contract redemptionFeeBps == ${redemption.bps}`, () => edsd.redemptionFeeBps(),
      (v) => Number(v) === redemption.bps, redemption.bps);
    await eq(`USDvf: EDSD contract redemptionFeeRecipient == ${redemption.recipient}`, () => edsd.redemptionFeeRecipient(), redemption.recipient);
    if (redemption.bps > 0) {
      check("USDvf: the redemption fee recipient is the treasury", same(redemption.recipient, acc.treasury),
        `recipient ${redemption.recipient}, treasury ${acc.treasury}`);
    }
  }

  // Market orders: the two fee codes TradeSettlement reads for them, set by the deploy script and
  // recorded in market.fees. A file without a market section predates market orders: it fails.
  const market = deployment.market || null;
  const marketFees = (market && market.fees) || {};
  const termsOk = (t) => Boolean(t) && Number.isInteger(t.rateBps) && Number.isInteger(t.cumulativeCapBps);
  check("the deployment records the market fee terms (market.fees: transfer, marketRelease)",
    termsOk(marketFees.transfer) && termsOk(marketFees.marketRelease),
    "no valid market.fees entry: the file predates market orders — deploy again");
  for (const [name, getter, terms] of [
    ["transfer fee (TRANSFER_FEE)", "FEE_TRANSFER", termsOk(marketFees.transfer) ? marketFees.transfer : MARKET_FEES.transfer],
    ["market release fee (MARKET_RELEASE_FEE)", "FEE_MARKET_RELEASE", termsOk(marketFees.marketRelease) ? marketFees.marketRelease : MARKET_FEES.marketRelease],
  ]) {
    let code = null;
    try { code = await settlement[getter](); } catch (_) { /* reported below */ }
    check(`TradeSettlement names the fee code of the ${name}`, code !== null, `TradeSettlement.${getter}() not readable (contract predates market orders?)`);
    if (code === null) continue;
    await read(
      `FeeRouter: ${name} terms are ${terms.rateBps} bps with a ${terms.cumulativeCapBps} bps cumulative cap`,
      async () => feeRouter.effectiveFee(E.ZeroHash, code),
      (f) => f.active === true && Number(f.rateBps) === terms.rateBps && Number(f.cumulativeCapBps) === terms.cumulativeCapBps,
      `active, ${terms.rateBps} / ${terms.cumulativeCapBps} bps`
    );
  }
  await eq("BurnReserve.edsd == USDvf", () => burnReserve.edsd(), c.EDSD);
  await eq("BurnReserve.edm == EDM", () => burnReserve.edm(), c.EDM);
  await eq("deployment.burn.edm == EDM", async () => deployment.burn?.edm, c.EDM);
  await eq("BurnReserve.sink == deployment.burn.sink", () => burnReserve.sink(), deployment.burn?.sink);
  await read("BurnReserve sink has code", async () => ethers.provider.getCode(await burnReserve.sink()), (code) => code !== "0x", "contract code");
  await read("BurnReserve.maxBuybackAmount", () => burnReserve.maxBuybackAmount(), (v) => v.toString() === String(deployment.burn?.maxBuybackAmount), deployment.burn?.maxBuybackAmount);
  await read("BurnReserve.buybackWindow", () => burnReserve.buybackWindow(), (v) => Number(v) === Number(deployment.burn?.buybackWindow), deployment.burn?.buybackWindow);
  const burn = deployment.burn || {};
  await read("BurnReserve.periodCap", () => burnReserve.periodCap(), (v) => v.toString() === String(burn.periodCap), burn.periodCap);
  await read("BurnReserve.periodLength", () => burnReserve.periodLength(), (v) => Number(v) === Number(burn.periodLength), burn.periodLength);
  await read("BurnReserve.minEdmPerEdsd (price bound)", () => burnReserve.minEdmPerEdsd(), (v) => v.toString() === String(burn.minEdmPerEdsd), burn.minEdmPerEdsd);
  await read("BurnReserve: the price bound is set (buybacks can be opened)", () => burnReserve.minEdmPerEdsd(), (v) => v > 0n, "> 0");
  await read(
    "BurnReserve: the smallest buyback (periodCap / 64) is not above the largest (a buyback can be opened)",
    async () => [await burnReserve.minBuybackAmount(), await burnReserve.maxBuybackAmount()],
    ([min, max]) => min <= max, "minBuybackAmount ≤ maxBuybackAmount"
  );
  await read(
    "BurnReserve: one buyback ≤ the period cap, the window ≤ the period",
    async () => [await burnReserve.maxBuybackAmount(), await burnReserve.periodCap(), await burnReserve.buybackWindow(), await burnReserve.periodLength()],
    ([max, cap, window, period]) => max <= cap && window <= period, "max ≤ cap and window ≤ period"
  );
  await read("EDM token has 18 decimals", () => erc20(c.EDM).decimals(), (d) => Number(d) === 18, 18);
  await read(`USDvf: EDSD contract decimals() == ${EDSD_DECIMALS}`, () => edsd.decimals(), (d) => Number(d) === EDSD_DECIMALS, EDSD_DECIMALS);
  // The public name and symbol: what the contract says, what the file recorded (when it has a
  // tokens section: files written before 2 Dec 2026 have none) and what the owner decided.
  const recordedToken = (deployment.tokens || {}).EDSD || null;
  await read(`USDvf: EDSD contract name() and symbol() are "${EDSD_NAME}" / ${EDSD_SYMBOL}${recordedToken ? " (as recorded)" : ""}`,
    async () => [await edsd.name(), await edsd.symbol()],
    ([n, sym]) => n === EDSD_NAME && sym === EDSD_SYMBOL &&
      (!recordedToken || (recordedToken.name === n && recordedToken.symbol === sym && Number(recordedToken.decimals) === EDSD_DECIMALS)),
    `"${EDSD_NAME}" / ${EDSD_SYMBOL}${recordedToken ? ` (recorded "${recordedToken.name}" / ${recordedToken.symbol} / ${recordedToken.decimals})` : ""}`);

  // Trade application
  const trade = deployment.trade || {};
  await eq("trade application owner == admin", () => registry.applicationOwner(trade.appId), acc.applicationOwner);
  await eq("trade application pending owner", () => registry.pendingApplicationOwner(trade.appId), acc.pendingApplicationOwner || E.ZeroAddress);
  await isTrue("trade application is active", () => registry.isApplicationActive(trade.appId));
  for (const [name, factType] of Object.entries(trade.factTypes || {})) {
    await isTrue(`${name} is a registered fact type`, () => registry.isFactTypeRegistered(factType));
    await isTrue(`isFactTypeAllowed(${name}, trade app)`, () => registry.isFactTypeAllowed(factType, trade.appId));
  }
  await factPurposes("trade", trade, Object.keys(SCHEMA_IDS).map(tradeSchema));
  await isTrue("isConsumer(trade app, TradeSettlement)", () => registry.isConsumer(trade.appId, c.TradeSettlement));
  await eq("TradeSettlement.gate == PoVGate", () => settlement.gate(), c.PoVGate);
  await eq("TradeSettlement.registry == PoVRegistry", () => settlement.registry(), c.PoVRegistry);
  await eq("TradeSettlement.edsd == USDvf", () => settlement.edsd(), c.EDSD);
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

  // Market orders of the trade application
  check("the deployment has a market section (module, fees, fact type, schemas, advance limit, arbitration schema)", Boolean(market),
    "no market section: the file predates market orders — deploy again");
  if (market) {
    await eq("TradeSettlement.marketModule == market.module", () => settlement.marketModule(), market.module);
    await read("market module (TradeSettlementMarket) has code", () => ethers.provider.getCode(market.module || E.ZeroAddress), (code) => code !== "0x", "contract code");
    await read(
      "market module refuses a direct call (OnlyDelegateCall)",
      async () => {
        // A raw call (no ABI needed): setMaxAdvanceBps(0) sent to the module itself.
        const data = E.id("setMaxAdvanceBps(uint16)").slice(0, 10) + "0".repeat(64);
        try { await ethers.provider.call({ to: market.module, data }); return "no revert"; } catch (e) {
          const revert = String(e?.data ?? e?.error?.data ?? e?.info?.error?.data ?? "");
          return revert.startsWith(E.id("OnlyDelegateCall()").slice(0, 10)) ? "OnlyDelegateCall" : `reverted ${revert || String(e?.shortMessage || e?.message)}`;
        }
      },
      (r) => String(r).includes("OnlyDelegateCall"), "OnlyDelegateCall"
    );
    for (const [name, factType] of Object.entries(market.factTypes || {})) {
      await isTrue(`${name} is a registered fact type`, () => registry.isFactTypeRegistered(factType));
      await isTrue(`isFactTypeAllowed(${name}, trade app)`, () => registry.isFactTypeAllowed(factType, trade.appId));
    }
    check("the deployment lists the market fact type MARKET_MILESTONE", same((market.factTypes || {}).MARKET_MILESTONE, MARKET_FACT_TYPES.MARKET_MILESTONE));
    await factPurposes("market", market, Object.keys(MARKET_SCHEMA_IDS).map(marketSchema));
    check("the deployment lists the three market schemas", Object.keys(MARKET_SCHEMA_IDS).every((n) => same((market.schemas || {})[n], MARKET_SCHEMA_IDS[n])));
    for (const name of Object.keys(MARKET_SCHEMA_IDS)) {
      await read(
        `schema MARKET_${name}_V1 active with roles [${MARKET_SCHEMAS[name].roles.join(", ")}]`,
        () => registry.getSchema(trade.appId, MARKET_SCHEMA_IDS[name]), (s) => schemaOk(s, marketSchema(name)), "the schema as deployed"
      );
    }
    await read(`TradeSettlement.maxAdvanceBps == ${market.maxAdvanceBps}`, () => settlement.maxAdvanceBps(), (v) => Number(v) === Number(market.maxAdvanceBps), market.maxAdvanceBps);
    await eq("TradeSettlement.arbitrationSchemaId == market.arbitrationSchemaId", () => settlement.arbitrationSchemaId(), market.arbitrationSchemaId || E.ZeroHash);
    for (const a of market.attestors || []) {
      await isTrue(`market attestor ${a.address} is active in the trade application`, () => registry.isAttestorActive(trade.appId, a.address));
      await isTrue(`market attestor ${a.address} holds ${a.role}`, () => registry.hasRole(trade.appId, a.address, a.roleId));
      await read(`market attestor ${a.address} organisation`, () => registry.getAttestor(trade.appId, a.address), (i) => same(i.orgId, a.orgId), a.orgId);
      const approvedFor = Array.isArray(a.factTypes) ? a.factTypes : [];
      check(`market attestor ${a.address}: the deployment lists its network approvals`, approvedFor.length > 0, "no factTypes listed");
      for (const factTypeName of approvedFor) {
        await isTrue(
          `market attestor ${a.address} is network-approved for ${factTypeName}`,
          () => registry.isFactTypeAttestor((market.factTypes || {})[factTypeName], a.address)
        );
      }
    }
    check(
      "market demo attestors are admitted exactly when the deployment says so",
      Boolean(deployment.config?.demoAttestors) === ((market.attestors || []).length > 0)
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
  await factPurposes("energy", energy, Object.keys(ENERGY_SCHEMA_IDS).map(energySchema));
  await isTrue("isConsumer(energy app, EnergyApplication)", () => registry.isConsumer(energy.appId, c.EnergyApplication));
  await isFalse("TradeSettlement is NOT a consumer of the energy app", () => registry.isConsumer(energy.appId, c.TradeSettlement));
  await isFalse("EnergyApplication is NOT a consumer of the trade app", () => registry.isConsumer(trade.appId, c.EnergyApplication));
  await eq("EnergyApplication.gate == PoVGate", () => energyApp.gate(), c.PoVGate);
  await eq("EnergyApplication.registry == PoVRegistry", () => energyApp.registry(), c.PoVRegistry);
  await eq("EnergyApplication.ledger == EnergyLedger", () => energyApp.ledger(), c.EnergyLedger);
  await eq("EnergyApplication.certificate == EnergyCertificate", () => energyApp.certificate(), c.EnergyCertificate);
  await eq("EnergyApplication.appId == energy app", () => energyApp.appId(), energy.appId);
  await eq("EnergyLedger.application == EnergyApplication", () => energyLedger.application(), c.EnergyApplication);
  // Immutable and used up (its one power was to name the application): always the deployer.
  await eq("EnergyLedger.admin == deployer", () => energyLedger.admin(), deployment.deployer);
  await eq("EnergyCertificate.application == EnergyApplication", () => energyCertificate.application(), c.EnergyApplication);
  await eq("EnergyCertificate.admin == deployer", () => energyCertificate.admin(), deployment.deployer);
  await eq("EnergyApplication.meterSchemaId", () => energyApp.meterSchemaId(), ENERGY_SCHEMA_IDS.METER_WINDOW);
  await eq("EnergyApplication.carbonSchemaId", () => energyApp.carbonSchemaId(), ENERGY_SCHEMA_IDS.CARBON);
  await eq("EnergyApplication.serialBindSchemaId", () => energyApp.serialBindSchemaId(), ENERGY_SCHEMA_IDS.CLE_BIND);
  await eq("EnergyApplication.METER_WINDOW_FACT_TYPE", () => energyApp.METER_WINDOW_FACT_TYPE(), ENERGY_FACT_TYPES.METER_WINDOW);
  await eq("EnergyApplication.REGISTRY_SERIAL_FACT_TYPE", () => energyApp.REGISTRY_SERIAL_FACT_TYPE(), ENERGY_FACT_TYPES.REGISTRY_SERIAL);
  await eq("EnergyApplication.ETT_MINT_PURPOSE", () => energyApp.ETT_MINT_PURPOSE(), ENERGY_PURPOSES.ETT_MINT);
  await eq("EnergyApplication.GRO_ISSUE_PURPOSE", () => energyApp.GRO_ISSUE_PURPOSE(), ENERGY_PURPOSES.GRO_ISSUE);
  await eq("EnergyApplication.CLE_BIND_PURPOSE", () => energyApp.CLE_BIND_PURPOSE(), ENERGY_PURPOSES.CLE_BIND);
  for (const [what, list, getter] of [
    ["registries", energy.registries, (x) => energyApp.registryAllowed(x)],
    ["programmes", energy.programmes, (x) => energyApp.energyProgrammeAllowed(x)],
  ]) {
    const entries = Object.entries(list || {});
    check(`the deployment lists the allowed energy ${what}`, entries.length > 0, "none listed");
    for (const [name, value] of entries) {
      await isTrue(`EnergyApplication: ${what === "registries" ? "registry" : "energy programme"} ${name} is allowed`, () => getter(value));
    }
  }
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
      // Every schema is on a shared fact type: an attestor the network has not approved for it
      // could sign nothing that counts.
      const approvedFor = Array.isArray(a.factTypes) ? a.factTypes : [];
      check(`${appName} attestor ${a.address}: the deployment lists its network approvals`, approvedFor.length > 0, "no factTypes listed");
      for (const factTypeName of approvedFor) {
        await isTrue(
          `${appName} attestor ${a.address} is network-approved for ${factTypeName}`,
          () => registry.isFactTypeAttestor((app.factTypes || {})[factTypeName], a.address)
        );
      }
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

  // USDvf closed loop (D-30). A file without `closedLoop` was written before D-30: it fails (deploy
  // again), since nothing in it says whether the token was meant to be open.
  const loop = deployment.closedLoop;
  const loopOk = Boolean(loop) && typeof loop.transfersOpen === "boolean" && Array.isArray(loop.participants);
  check("the deployment records the USDvf closed loop (closedLoop: transfersOpen, participants)", loopOk,
    "no valid closedLoop section: the file was written by a Deploy.s.js older than decision D-30 — deploy again");
  let chainOpen = null;
  try {
    chainOpen = await edsd.transfersOpen();
  } catch (error) {
    check("USDvf: EDSD contract transfersOpen() can be read (closed loop, D-30)", false,
      `read failed: ${String(error?.shortMessage || error?.message || error).split("\n")[0]}`);
  }
  if (loopOk && chainOpen !== null) {
    check(`USDvf: EDSD contract transfersOpen() == ${loop.transfersOpen} (as recorded)`, chainOpen === loop.transfersOpen,
      `the chain says ${chainOpen}${chainOpen ? " (openTransfers() was called after this file was written: rewrite the file)" : ""}`);
  }
  if (loopOk) {
    for (const p of loop.participants) {
      await isTrue(`USDvf: recorded participant ${p} is a participant`, () => edsd.isParticipant(p));
    }
  }
  if (chainOpen !== null) {
    // The receiving addresses of the fees, as TradeSettlement names them: while closed, a
    // settlement whose treasury or burn reserve is not a participant reverts.
    for (const [what, getter] of [["treasury", () => settlement.treasury()], ["burn reserve", () => settlement.burnReserve()]]) {
      let who = null;
      try { who = await getter(); } catch (_) { /* reported by the TradeSettlement checks above */ }
      if (!who) continue;
      if (!chainOpen) {
        await isTrue(`USDvf closed: TradeSettlement's ${what} ${who} is a participant (or every settlement reverts)`, () => edsd.isParticipant(who));
      } else if (!(await edsd.isParticipant(who))) {
        log(`     · USDvf is open: TradeSettlement's ${what} ${who} is not a participant (no effect while open)`);
      }
    }
    // The L2StandardBridge must never hold USDvf while closed (the token refuses the predeploy).
    const l2BridgeAddr = (deployment.bridge && deployment.bridge.l2StandardBridge) || B.L2_STANDARD_BRIDGE;
    if (E.isAddress(l2BridgeAddr)) {
      await isFalse(`USDvf: the L2StandardBridge ${l2BridgeAddr} is not a participant`, () => edsd.isParticipant(l2BridgeAddr));
    }
  }
  if (loopOk && !loop.transfersOpen && deployment.bridge) {
    check("USDvf closed: no L1EDSD in the bridge section (L1EDSD exists only once USDvf is open)",
      deployment.bridge.L1EDSD === null && deployment.bridge.edsd === null,
      `the bridge section names L1EDSD ${deployment.bridge.L1EDSD}`);
  }

  // Bridge tokens
  const burnInfo = deployment.burn || {};
  if (deployment.bridge) {
    await verifyBridge(hre, deployment, {
      check, read, eq, isTrue, isFalse, log, l1Provider: options.l1Provider, l2Provider: ethers.provider, chainId, publicChain,
    });
  } else {
    check("without a bridge section the EDM is not recorded as an L2EDM", burnInfo.edmKind !== "L2EDM");
    if (burnInfo.edmIsMock) {
      check("the fallback MockBridgedEDM exists only on a local chain", !publicChain);
      log("     · no bridge tokens: EDM is the fallback MockBridgedEDM (a run without an L1); L1EDSD is not deployed");
    } else {
      log("     · no bridge tokens in this deployment: L1EDSD is not deployed (script/bridge/deploy-l1-edsd.js can add it once USDvf is open)");
    }
  }
  check("deployment.burn.edmIsMock agrees with edmKind", burnInfo.edmKind === undefined || (burnInfo.edmKind === "MockBridgedEDM") === Boolean(burnInfo.edmIsMock));

  return finish();

  /// Every (fact type, purpose) pair the deployment lists is registered by the network, and the
  /// list covers the pair of every schema of the application.
  async function factPurposes(appName, app, schemas) {
    const listed = Array.isArray(app.factPurposes) ? app.factPurposes : [];
    check(`the deployment lists the fact purposes of the ${appName} application`, listed.length > 0, "none listed");
    for (const p of listed) {
      await isTrue(
        `fact purpose (${p.factTypeName}, ${p.purposeName}) is registered by the network`,
        () => registry.isFactPurposeRegistered(p.factType, p.purpose)
      );
    }
    check(
      `every ${appName} schema's (fact type, purpose) is among the listed fact purposes`,
      schemas.every((s) => listed.some((p) => same(p.factType, s.factType) && same(p.purpose, s.purpose)))
    );
  }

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
  deployAll, verifyWiring, optionsFromEnv, publicNetworkRefusals, operatingKeyRefusals, demoAttestors, tradeSchema, energySchema, marketSchema,
  edsdTransfersOption, EDSD_TRANSFERS_MODES, redemptionFeeOption, MAX_REDEMPTION_FEE_BPS,
  EDSD_NAME, EDSD_SYMBOL, EDSD_DECIMALS,
  DEFAULT_MAX_BUYBACK, DEFAULT_BUYBACK_WINDOW, DEFAULT_PERIOD_CAP, DEFAULT_PERIOD_LENGTH, LOCAL_MIN_EDM_PER_EDSD, MILESTONE_FEE,
  MARKET_FEES,
};
