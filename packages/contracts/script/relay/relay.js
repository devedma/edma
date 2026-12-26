#!/usr/bin/env node
// EDMA L2 → L1 relayer: proves and finalizes OP Stack withdrawals so that messages sent on L2
// reach their target on L1 — PoVExporter → PoVMirror, EDSD through the StandardBridge → L1EDSD,
// L2EDM.reportBurned → L1EDMBurnLedger. See README.md in this directory.
//
//   node relay.js [options] <l2 tx hash>...
//   node relay.js [options] --all-pending
//
// Works against two generations of the L1 contracts and finds out by itself which one it faces
// (lib.js, "Two generations"; `probeGeneration` and `gameKind` below).
//
// Every stage first reads the chain and does only what is still missing, so the script can be
// stopped and started again at any point (and run by several people at once: the worst case is
// a reverted duplicate transaction).
"use strict";

const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const L = require("./lib");

// ─── Options ─────────────────────────────────────────────────────────────────
const USAGE = `usage: relay.js [options] <l2 tx hash>... | --all-pending

  --all-pending           relay every message of the known sources (scans their events on L2):
                            export       PoVExporter: records, statuses, attestor lists
                            edsd-bridge  L2StandardBridge ERC-20 withdrawals of the USDvf token
                            edm-burn     L2EDM.BurnReported (the burn counter for L1EDMBurnLedger)
                          a source whose contract address is not known is skipped, and said so;
                          edsd-bridge is skipped while USDvf is closed (EDSD.transfersOpen() false,
                          decision D-30): no USDvf withdrawal can exist then
  --sources <a,b,...>     limit --all-pending to these sources (default: all three)
  --from-block <n>        first L2 block of that scan (default: the deployment's blockNumber, else 0)
  --l1-rpc <url>          L1 RPC            (env EDMA_L1_RPC_URL, default http://l1:8545)
  --l2-rpc <url>          L2 RPC            (env EDMA_L2_RPC_URL, default http://l2:8545)
  --deployment <file>     addresses.json of the deployment (env EDMA_ADDRESSES,
                          default /deployments/devnet/addresses.json when it exists)
  --exporter <address>    PoVExporter on L2          (default: from the deployment file)
  --l1-messenger <addr>   L1CrossDomainMessenger     (default: from the deployment file)
  --portal <address>      OptimismPortal on L1       (default: read from the L1 messenger)
  --mirror <address>      PoVMirror on L1            (default: from the deployment file)
  --bridge <file>         bridge-addresses.json of script/bridge (env EDMA_BRIDGE_ADDRESSES): L1EDSD, L2EDM, ledger
  --edsd <address>        USDvf on L2                 (default: contracts.EDSD of the deployment file)
  --l1-edsd <address>     L1EDSD on L1               (default: from the bridge file)
  --l2-edm <address>      L2EDM on L2                (default: from the bridge file, else the deployment's
                                                      EDM when it answers BURN_LEDGER())
  --rollup-config <file>  rollup.json of the L2 (env EDMA_ROLLUP_CONFIG): genesis time, block time and
                          genesis block, to turn the L2 timestamp of a super-root game into a block number
                          (default: read from L2 blocks 0 and 1, which holds for a chain that starts at 0)
  --status                read-only: print where every withdrawal stands, send nothing
  --no-wait               do what can be done now and exit instead of waiting (exit code 3 if not finished)
  --dump <file>           write everything that was computed (withdrawals, proofs, gas) as JSON
  --poll <seconds>        polling interval while waiting (default 6)
  --gas-buffer <percent>  added on top of the estimated gas of finalize and replay (default 25)
  --finalize-gas <mode>   how a finalize transaction's gas limit is chosen:
                            estimate  (default) the estimate of a SUCCESSFUL relay, from the portal's
                                      estimation address, plus --gas-buffer
                            floor     the least gas limit the portal accepts (found with eth_call):
                                      the messenger then gets only the withdrawal's baseGas and the
                                      target about the message's minGasLimit — what any finalizer can
                                      do. A test of the senders' gas floors: a message that fails is
                                      reported as a floor failure (exit 4), then replayed as usual

  The L1 key is read from EDMA_L1_RELAYER_KEY. On the local devnet (L1 chain 900) it defaults to
  account 9 of the public test mnemonic.`;

const SOURCES = ["export", "edsd-bridge", "edm-burn"];

function parseArgs(argv) {
  const o = { txs: [], allPending: false, status: false, noWait: false, poll: 6, gasBuffer: 25, finalizeGas: "estimate" };
  const value = (i, name) => {
    if (i + 1 >= argv.length) throw new Error(`${name} needs a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--all-pending") o.allPending = true;
    else if (a === "--status") o.status = true;
    else if (a === "--no-wait") o.noWait = true;
    else if (a === "--help" || a === "-h") o.help = true;
    else if (a === "--from-block") o.fromBlock = Number(value(i++, a));
    else if (a === "--l1-rpc") o.l1Rpc = value(i++, a);
    else if (a === "--l2-rpc") o.l2Rpc = value(i++, a);
    else if (a === "--deployment") o.deployment = value(i++, a);
    else if (a === "--exporter") o.exporter = value(i++, a);
    else if (a === "--l1-messenger") o.l1Messenger = value(i++, a);
    else if (a === "--portal") o.portal = value(i++, a);
    else if (a === "--mirror") o.mirror = value(i++, a);
    else if (a === "--bridge") o.bridge = value(i++, a);
    else if (a === "--edsd") o.edsd = value(i++, a);
    else if (a === "--l1-edsd") o.l1Edsd = value(i++, a);
    else if (a === "--l2-edm") o.l2Edm = value(i++, a);
    else if (a === "--sources") o.sources = value(i++, a).split(",").map((x) => x.trim()).filter(Boolean);
    else if (a === "--rollup-config") o.rollupConfig = value(i++, a);
    else if (a === "--dump") o.dump = value(i++, a);
    else if (a === "--poll") o.poll = Number(value(i++, a));
    else if (a === "--gas-buffer") o.gasBuffer = Number(value(i++, a));
    else if (a === "--finalize-gas") o.finalizeGas = value(i++, a);
    else if (ethers.isHexString(a, 32)) o.txs.push(a);
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!Number.isFinite(o.poll) || o.poll <= 0) throw new Error("--poll needs a positive number");
  if (!Number.isFinite(o.gasBuffer) || o.gasBuffer < 0) throw new Error("--gas-buffer needs a number ≥ 0");
  if (!["estimate", "floor"].includes(o.finalizeGas)) throw new Error(`--finalize-gas must be "estimate" or "floor", got: ${o.finalizeGas}`);
  for (const name of ["exporter", "l1Messenger", "portal", "mirror", "edsd", "l1Edsd", "l2Edm"]) {
    if (o[name] !== undefined && !ethers.isAddress(o[name])) throw new Error(`not an address: ${o[name]}`);
  }
  if (o.sources) {
    for (const x of o.sources) if (!SOURCES.includes(x)) throw new Error(`unknown source: ${x} (known: ${SOURCES.join(", ")})`);
    if (o.sources.length === 0) throw new Error("--sources needs at least one source");
  }
  return o;
}

// ─── Output ──────────────────────────────────────────────────────────────────
const t0 = Date.now();
const clock = () => new Date().toISOString().slice(11, 19);
const log = (msg = "") => console.log(msg === "" ? "" : `[${clock()}] ${msg}`);
const short = (h) => (typeof h === "string" && h.length > 20 ? `${h.slice(0, 10)}…${h.slice(-6)}` : String(h));
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));
const fmtGas = (g) => Number(g).toLocaleString("en-US");
const fmtDuration = (ms) => {
  const s = Math.round(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`;
};
const firstLine = (e) => String((e && (e.shortMessage || e.message)) || e).split("\n")[0];
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

const timings = [];
async function timed(name, fn) {
  const start = Date.now();
  try {
    return await fn();
  } finally {
    timings.push({ stage: name, ms: Date.now() - start });
  }
}

/// Name of the custom error (or the require message) a failed call carries, using `iface`.
function revertReason(error, ...ifaces) {
  const data = error && (error.data || (error.info && error.info.error && error.info.error.data) || (error.error && error.error.data));
  if (typeof data === "string" && data.length >= 10) {
    for (const iface of ifaces) {
      try {
        const parsed = iface.parseError(data);
        if (parsed && parsed.name === "Error") return String(parsed.args[0]);
        if (parsed) return parsed.args.length ? `${parsed.name}(${parsed.args.map(String).join(", ")})` : `${parsed.name}()`;
      } catch (_) { /* next */ }
    }
    if (data.startsWith("0x08c379a0")) {
      try {
        return ethers.AbiCoder.defaultAbiCoder().decode(["string"], "0x" + data.slice(10))[0];
      } catch (_) { /* fall through */ }
    }
    return `revert data ${data.slice(0, 74)}`;
  }
  if (error && error.reason) return error.reason;
  return firstLine(error);
}

// ─── Setup ───────────────────────────────────────────────────────────────────
const DEVNET_L1_CHAIN_ID = 900n;
const DEVNET_MNEMONIC = "test test test test test test test test test test test junk";
const DEVNET_RELAYER_PATH = "m/44'/60'/0'/0/9";

function loadDeployment(file) {
  const candidates = [file, process.env.EDMA_ADDRESSES, "/deployments/devnet/addresses.json"].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return { file: candidate, json: JSON.parse(fs.readFileSync(candidate, "utf8")) };
    if (candidate === file) throw new Error(`deployment file not found: ${file}`);
  }
  return { file: null, json: null };
}

/// Which generation of the L1 contracts this portal belongs to, found by calling it:
///   "registry"  the portal names an AnchorStateRegistry that answers the game predicates
///               (op-contracts v9: prefixed errors, the registry decides which games count)
///   "portal"    it does not (October 2024: the portal itself holds game type and blacklist)
/// The version string is read for the log only.
async function probeGeneration(portal, l1, makeRegistry = (address) => new ethers.Contract(address, L.ANCHOR_STATE_REGISTRY_ABI, l1)) {
  let registryAddr = null;
  try {
    registryAddr = await portal.anchorStateRegistry();
  } catch (_) { /* October 2024: no such function */ }
  if (registryAddr && registryAddr !== ethers.ZeroAddress) {
    const registry = makeRegistry(registryAddr);
    try {
      await registry.respectedGameType();
      await registry.retirementTimestamp();
      return { generation: "registry", registry, registryAddr };
    } catch (_) { /* an address that is not a registry we know: treat the portal as the authority */ }
  }
  return { generation: "portal", registry: null, registryAddr: null };
}

/// Everything the stage functions need (the relayer's own run and the keeper's L1 leg build the
/// same thing): contracts, the portal's parameters and which generation it is.
///   p: { o, l1, l2, signer (null = read-only), l1Messenger (address or null), portal (address or null) }
async function makeContext(p) {
  const { o, l1, l2, signer } = p;
  const [l1ChainId, l2ChainId] = [(await l1.getNetwork()).chainId, (await l2.getNetwork()).chainId];
  const runner = signer || l1;
  const messenger = p.l1Messenger ? new ethers.Contract(p.l1Messenger, L.MESSENGER_ABI, runner) : null;
  let portalAddr = p.portal;
  if (!portalAddr) {
    if (!messenger) throw new Error("give the L1 messenger or the portal address");
    portalAddr = await messenger.portal().catch(() => messenger.PORTAL());
  }
  const portal = new ethers.Contract(portalAddr, L.PORTAL_ABI, runner);
  const factoryAddr = await portal.disputeGameFactory().catch((e) => {
    throw new Error(
      `the portal ${portalAddr} has no disputeGameFactory(): this relayer supports OptimismPortal2 (dispute games) only, not the legacy L2OutputOracle portal (${firstLine(e)})`
    );
  });
  const factory = new ethers.Contract(factoryAddr, L.FACTORY_ABI, l1);
  const gen = await probeGeneration(portal, l1);
  // On v9 the registry is the authority for the game type and the finality delay; the portal
  // still answers the same getters (forwarding), which the October 2024 portal answers itself.
  const authority = gen.registry || portal;
  const cfg = {
    l1ChainId, l2ChainId,
    generation: gen.generation,
    anchorStateRegistry: gen.registryAddr,
    portalVersion: await portal.version().catch(() => "?"),
    respectedGameType: await authority.respectedGameType(),
    // v9: games created at or before the registry's retirement timestamp are not proper.
    respectedGameTypeUpdatedAt: gen.registry
      ? await gen.registry.retirementTimestamp()
      : await portal.respectedGameTypeUpdatedAt(),
    proofMaturityDelaySeconds: await portal.proofMaturityDelaySeconds(),
    disputeGameFinalityDelaySeconds: await authority.disputeGameFinalityDelaySeconds(),
  };
  return {
    o, l1, l2, signer, messenger, portal, factory, cfg, registry: gen.registry,
    deployment: { file: null, json: null }, exporter: null, mirror: null, known: {},
    game: (address) => new ethers.Contract(address, L.GAME_ABI, runner),
    messagePasser: new ethers.Contract(L.L2_TO_L1_MESSAGE_PASSER, L.MESSAGE_PASSER_ABI, l2),
    resolveTxs: [], gameKinds: new Map(), games: new Map(), timing: null,
  };
}

/// The addresses of the bridge tokens, from options, the bridge file and the deployment file.
/// Any of them may stay null: the source that needs it is then skipped. `edsdClosed` is true while
/// the USDvf closed loop holds (EDSD.transfersOpen() false, D-30): the L2StandardBridge can never
/// receive USDvf then, so there is no USDvf withdrawal and no L1EDSD (a deployment file then has
/// `bridge.L1EDSD` null). False when transfers are open, null when unknown (no EDSD address, or
/// an EDSD from before D-30 without transfersOpen(): treated as open).
async function knownTokens(o, dep, l2) {
  let bridge = null;
  const bridgeFile = o.bridge || process.env.EDMA_BRIDGE_ADDRESSES;
  if (bridgeFile) {
    if (!fs.existsSync(bridgeFile)) throw new Error(`bridge file not found: ${bridgeFile}`);
    bridge = JSON.parse(fs.readFileSync(bridgeFile, "utf8"));
  } else if (dep && dep.bridge) bridge = dep.bridge; // a deployment file that carries the same section
  const pick = (...xs) => xs.find((x) => typeof x === "string" && ethers.isAddress(x)) || null;
  const b = bridge || {};
  const known = {
    edsd: pick(o.edsd, b.l1Edsd && b.l1Edsd.remoteToken, dep && dep.contracts && dep.contracts.EDSD),
    l1Edsd: pick(o.l1Edsd, b.l1Edsd && b.l1Edsd.address, b.L1EDSD),
    l2Edm: pick(o.l2Edm, b.edm && b.edm.l2Edm && b.edm.l2Edm.address, b.L2EDM),
    burnLedger: pick(b.edm && b.edm.ledger && b.edm.ledger.address, b.L1EDMBurnLedger),
    l1Bridge: pick(b.l1Edsd && b.l1Edsd.l1Bridge, b.edm && b.edm.l1Bridge),
    edsdClosed: null,
  };
  if (known.edsd && l2) {
    const open = await new ethers.Contract(known.edsd, L.EDSD_CLOSED_LOOP_ABI, l2).transfersOpen().catch(() => null);
    if (open !== null) known.edsdClosed = !open;
  }
  if (!known.l2Edm) {
    // The reserve's EDM is an L2EDM when it names a burn ledger (a plain bridged token does not).
    const candidate = pick(dep && dep.burn && dep.burn.edm, dep && dep.contracts && dep.contracts.EDM);
    if (candidate) {
      const ledger = await new ethers.Contract(candidate, L.L2_EDM_ABI, l2).BURN_LEDGER().catch(() => null);
      if (ledger !== null) {
        known.l2Edm = candidate;
        if (!known.burnLedger && ledger !== ethers.ZeroAddress) known.burnLedger = ledger;
      }
    }
  }
  return known;
}

async function setup(o) {
  const l1 = new ethers.JsonRpcProvider(o.l1Rpc || process.env.EDMA_L1_RPC_URL || "http://l1:8545");
  const l2 = new ethers.JsonRpcProvider(o.l2Rpc || process.env.EDMA_L2_RPC_URL || "http://l2:8545");
  const [l1ChainId, l2ChainId] = [(await l1.getNetwork()).chainId, (await l2.getNetwork()).chainId];

  const dep = loadDeployment(o.deployment);
  const exp = (dep.json && dep.json.export) || {};
  if (dep.json && BigInt(dep.json.chainId) !== l2ChainId) {
    throw new Error(`the deployment file ${dep.file} is for chain ${dep.json.chainId}, the L2 RPC is chain ${l2ChainId}`);
  }
  if (exp.l1 && exp.l1.chainId !== undefined && BigInt(exp.l1.chainId) !== l1ChainId) {
    throw new Error(`the deployment file ${dep.file} names L1 chain ${exp.l1.chainId}, the L1 RPC is chain ${l1ChainId}`);
  }

  const exporterAddr = o.exporter || exp.exporter || null;
  const mirrorAddr = o.mirror || exp.mirror || null;
  const l1MessengerAddr = o.l1Messenger || (exp.l1 && exp.l1.messenger) || null;
  if (!l1MessengerAddr && !o.portal) throw new Error("give --l1-messenger (or --portal), or a deployment file with export.l1.messenger");

  let signer = null;
  if (!o.status) {
    const key = process.env.EDMA_L1_RELAYER_KEY;
    if (key) signer = new ethers.Wallet(key, l1);
    else if (l1ChainId === DEVNET_L1_CHAIN_ID) signer = ethers.HDNodeWallet.fromPhrase(DEVNET_MNEMONIC, undefined, DEVNET_RELAYER_PATH).connect(l1);
    else throw new Error("set EDMA_L1_RELAYER_KEY: the key that pays for the L1 transactions");
  }
  // One nonce counter for the whole run: every transaction is awaited before the next is sent.
  const ctx = await makeContext({ o, l1, l2, signer, l1Messenger: l1MessengerAddr, portal: o.portal });
  ctx.deployment = dep;
  ctx.exporter = exporterAddr ? new ethers.Contract(exporterAddr, L.EXPORTER_ABI, l2) : null;
  ctx.mirror = mirrorAddr ? new ethers.Contract(mirrorAddr, L.MIRROR_ABI, l1) : null;
  ctx.known = await knownTokens(o, dep.json, l2);
  return ctx;
}

// ─── Transactions ────────────────────────────────────────────────────────────
/// Send a transaction, wait for it, print hash, block and gas. Returns the receipt.
async function send(ctx, label, populate) {
  const tx = await populate();
  const receipt = await tx.wait();
  log(`   ✓ ${label}`);
  log(`     tx ${receipt.hash}  L1 block ${receipt.blockNumber}  gas used ${fmtGas(receipt.gasUsed)}`);
  return receipt;
}

const l1Now = async (ctx) => (await ctx.l1.getBlock("latest")).timestamp;

// ─── Stage 0: what was sent on L2 ────────────────────────────────────────────
/// The log filters of the --all-pending sources that can be scanned with what is known.
/// Returns { filters: [{ source, what, address, topics }], skipped: [{ source, why, closed? }] }. Pure.
/// `edsdClosed` true (the USDvf closed loop): edsd-bridge is skipped with `closed: true` — not a
/// missing address but a source that cannot have anything to relay.
function pendingSources({ sources = SOURCES, exporter = null, edsd = null, l2Edm = null, edsdClosed = null } = {}) {
  const pad = (address) => ethers.zeroPadValue(address, 32);
  const filters = [], skipped = [];
  for (const source of sources) {
    if (source === "export") {
      if (!exporter) skipped.push({ source, why: "no PoVExporter address (--exporter or a deployment file)" });
      else {
        filters.push({
          source, what: `PoVExporter ${exporter}`, address: exporter,
          topics: [["RecordExported", "StatusExported", "AttestorsExported"].map((n) => L.exporterInterface.getEvent(n).topicHash)],
        });
      }
    } else if (source === "edsd-bridge") {
      if (!edsd) skipped.push({ source, why: "no USDvf address (--edsd or a deployment file)" });
      else if (edsdClosed === true) {
        skipped.push({ source, closed: true, why: `USDvf is closed (EDSD.transfersOpen() is false, decision D-30): the L2StandardBridge cannot receive it, so there is no USDvf withdrawal to relay and no L1EDSD` });
      } else {
        // ERC20BridgeInitiated(localToken = EDSD, …) of the L2StandardBridge: every ERC-20 path
        // of the bridge (bridgeERC20, bridgeERC20To, the legacy withdraw functions) emits it.
        filters.push({
          source, what: `L2StandardBridge ${L.L2_STANDARD_BRIDGE}, token USDvf ${edsd}`, address: L.L2_STANDARD_BRIDGE,
          topics: [L.l2BridgeInterface.getEvent("ERC20BridgeInitiated").topicHash, pad(edsd)],
        });
      }
    } else if (source === "edm-burn") {
      if (!l2Edm) skipped.push({ source, why: "no L2EDM address (--l2-edm, a bridge file, or a deployment whose EDM is an L2EDM)" });
      else filters.push({ source, what: `L2EDM ${l2Edm}`, address: l2Edm, topics: [L.l2EdmInterface.getEvent("BurnReported").topicHash] });
    } else throw new Error(`unknown source: ${source}`);
  }
  return { filters, skipped };
}

async function collectTxHashes(ctx) {
  const hashes = [...ctx.o.txs];
  if (ctx.o.allPending) {
    const { filters, skipped } = pendingSources({
      sources: ctx.o.sources || SOURCES, exporter: ctx.exporter ? await ctx.exporter.getAddress() : null,
      edsd: ctx.known.edsd, l2Edm: ctx.known.l2Edm, edsdClosed: ctx.known.edsdClosed,
    });
    for (const s of skipped) {
      // A source that was asked for by name must not vanish silently. One that cannot have
      // anything (USDvf closed) is said and passed over, also when named.
      if (ctx.o.sources && !s.closed) throw new Error(`--sources ${s.source}: ${s.why}`);
      log(`source ${s.source}: skipped — ${s.why}`);
    }
    if (filters.length === 0) {
      if (skipped.length && skipped.every((s) => s.closed)) {
        log("--all-pending: nothing to scan (every source asked for is closed)");
        return hashes;
      }
      throw new Error("--all-pending has nothing to scan: no source address is known (--exporter, --edsd, --l2-edm, or a deployment file)");
    }
    const from = ctx.o.fromBlock ?? (ctx.deployment.json && ctx.deployment.json.blockNumber) ?? 0;
    const latest = await ctx.l2.getBlockNumber();
    const CHUNK = 5000;
    const found = [];
    for (const f of filters) {
      let n = 0;
      for (let start = from; start <= latest; start += CHUNK) {
        const logs = await ctx.l2.getLogs({ address: f.address, topics: f.topics, fromBlock: start, toBlock: Math.min(latest, start + CHUNK - 1) });
        found.push(...logs);
        n += logs.length;
      }
      log(`source ${f.source}: ${f.what}: ${n} event(s) in L2 blocks ${from}–${latest}`);
    }
    found.sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);
    for (const l of found) if (!hashes.includes(l.transactionHash)) hashes.push(l.transactionHash);
    log(`${found.length} event(s) in ${hashes.length} L2 transaction(s)`);
  }
  return hashes;
}

async function loadItems(ctx, hashes) {
  const items = [];
  for (const hash of hashes) {
    const receipt = await ctx.l2.getTransactionReceipt(hash);
    if (!receipt) throw new Error(`L2 transaction ${hash} not found`);
    if (receipt.status !== 1) throw new Error(`L2 transaction ${hash} reverted: it sent nothing`);
    const passed = L.parseMessagePassed(receipt);
    if (passed.length === 0) throw new Error(`L2 transaction ${hash} has no MessagePassed log: it is not an L2→L1 message`);
    const sent = L.parseSentMessages(receipt);
    for (const p of passed) {
      const message = L.decodeRelayMessage(p.withdrawal);
      if (message) {
        // The SentMessage log of the messenger must describe the same message as the withdrawal.
        const twin = sent.find((s) => s.nonce === message.nonce);
        if (!twin || L.hashCrossDomainMessageV1(twin) !== message.messageHash) {
          throw new Error(`L2 transaction ${hash}: the SentMessage log does not match the withdrawal ${p.withdrawalHash}`);
        }
      }
      // A message counts as an export only when it goes to the mirror this run knows (when it
      // knows one): the three mirror selectors mean nothing on another target.
      const forMirror = message && (!ctx.mirror || same(message.target, ctx.mirror.target));
      const payload = forMirror ? L.decodeMirrorMessage(message.message) : null;
      const bridge = message && !payload ? L.decodeBridgeMessage(message) : null;
      const { source, label } = L.describeWithdrawal({ withdrawal: p.withdrawal, message, payload, bridge, known: ctx.known || {} });
      items.push({ l2TxHash: hash, l2Block: receipt.blockNumber, ...p, message, payload, bridge, source, label: `[${source}] ${label}`, txs: {} });
    }
  }
  items.sort((a, b) => (a.withdrawal.nonce < b.withdrawal.nonce ? -1 : a.withdrawal.nonce > b.withdrawal.nonce ? 1 : 0));
  return items;
}

/// Read where a withdrawal stands on L1. Fills item.state.
async function readState(ctx, item) {
  const { portal, messenger } = ctx;
  const s = { finalized: await portal.finalizedWithdrawals(item.withdrawalHash), proven: null, relayed: null, failed: null };
  // Our own proof first, then anybody else's (newest first).
  const candidates = [];
  if (ctx.signer) candidates.push(ctx.signer.address);
  const n = Number(await portal.numProofSubmitters(item.withdrawalHash));
  for (let i = n - 1; i >= 0 && candidates.length < 8; i--) {
    const who = await portal.proofSubmitters(item.withdrawalHash, i);
    if (!candidates.includes(who)) candidates.push(who);
  }
  for (const who of candidates) {
    const [gameAddr, timestamp] = await portal.provenWithdrawals(item.withdrawalHash, who);
    if (timestamp === 0n) continue;
    const game = ctx.game(gameAddr);
    const status = Number(await game.status());
    const unusable = await gameRevoked(ctx, gameAddr);
    const blacklisted = unusable !== null;
    const usable = status !== 1 && !blacklisted;
    if (!s.proven || (usable && !s.proven.usable)) s.proven = { submitter: who, game: gameAddr, timestamp, gameStatus: status, blacklisted, unusable, usable };
    if (usable) break;
  }
  if (item.message && messenger) {
    s.relayed = await messenger.successfulMessages(item.message.messageHash);
    s.failed = await messenger.failedMessages(item.message.messageHash);
  }
  item.state = s;
  return s;
}

function describeState(item) {
  const s = item.state;
  if (s.relayed) return "relayed on L1 (done)";
  if (s.finalized && item.message) return s.failed ? "finalized, but the message FAILED on L1 (replay needed)" : "finalized, message state unknown";
  if (s.finalized) return "finalized (done)";
  if (s.proven && s.proven.usable) return `proven against game ${s.proven.game} (${L.GAME_STATUS[s.proven.gameStatus]}), not finalized`;
  if (s.proven) return `proven against an unusable game ${s.proven.game} (${s.proven.blacklisted ? s.proven.unusable || "blacklisted" : L.GAME_STATUS[s.proven.gameStatus]}): must be proven again`;
  return "not proven";
}

// ─── Stage 1: a dispute game that covers the L2 block ────────────────────────
/// Whether a game was taken out of service after it was created: the reason, or null.
///   portal generation: the portal's blacklist
///   registry generation: the registry's blacklist and retirement (a game created at or before
///                        the retirement timestamp can never be used again)
async function gameRevoked(ctx, gameAddr) {
  if (ctx.registry) {
    if (await ctx.registry.isGameBlacklisted(gameAddr)) return "blacklisted";
    if (await ctx.registry.isGameRetired(gameAddr)) return "retired by the AnchorStateRegistry";
    return null;
  }
  return (await ctx.portal.disputeGameBlacklist(gameAddr)) ? "blacklisted" : null;
}

/// The value of a view call, or null when the contract reverts (no such function on this game).
/// Anything else (the node is unreachable, …) is thrown: it says nothing about the game.
async function viewOrNull(fn) {
  try {
    return await fn();
  } catch (e) {
    if (e && (e.code === "CALL_EXCEPTION" || e.code === "BAD_DATA")) return null;
    throw e;
  }
}

/// "output" or "super" (lib.gameKindOf) for a game type, probed once on a game of that type.
async function gameKind(ctx, gameType, game) {
  if (!ctx.gameKinds) ctx.gameKinds = new Map();
  const key = String(gameType);
  if (ctx.gameKinds.has(key)) return ctx.gameKinds.get(key);
  const probe = { l2BlockNumber: await viewOrNull(() => game.l2BlockNumber()), l2SequenceNumber: null, rootClaimByChainId: null };
  if (probe.l2BlockNumber === null) {
    probe.l2SequenceNumber = await viewOrNull(() => game.l2SequenceNumber());
    probe.rootClaimByChainId = await viewOrNull(() => game.rootClaimByChainId(ctx.cfg.l2ChainId));
  }
  const kind = L.gameKindOf(probe); // throws for a game that fits neither: not cached
  ctx.gameKinds.set(key, kind);
  return kind;
}

/// Genesis time, block time and genesis block of the L2, to map a super game's L2 timestamp to
/// a block: from --rollup-config (rollup.json), else from L2 blocks 0 and 1.
async function l2Timing(ctx) {
  if (ctx.l2Timing) return ctx.l2Timing;
  const file = (ctx.o && ctx.o.rollupConfig) || process.env.EDMA_ROLLUP_CONFIG;
  let t;
  if (file) {
    const r = JSON.parse(fs.readFileSync(file, "utf8"));
    if (r.l2_chain_id !== undefined && BigInt(r.l2_chain_id) !== BigInt(ctx.cfg.l2ChainId)) {
      throw new Error(`the rollup config ${file} is for L2 chain ${r.l2_chain_id}, the L2 RPC is chain ${ctx.cfg.l2ChainId}`);
    }
    t = { genesisTime: BigInt(r.genesis.l2_time), blockTime: BigInt(r.block_time), genesisNumber: BigInt(r.genesis.l2.number), source: file };
  } else {
    const [b0, b1] = [await ctx.l2.getBlock(0), await ctx.l2.getBlock(1)];
    if (!b0 || !b1) throw new Error("cannot read L2 blocks 0 and 1 to learn the block time: give --rollup-config");
    t = { genesisTime: BigInt(b0.timestamp), blockTime: BigInt(b1.timestamp - b0.timestamp), genesisNumber: 0n, source: "L2 blocks 0 and 1" };
  }
  if (t.blockTime <= 0n) throw new Error(`L2 block time ${t.blockTime} from ${t.source}: not usable`);
  ctx.l2Timing = t;
  return t;
}

/// The L2 block a game commits to and the output root it claims for it, whatever its kind.
/// `withRoot` false skips the root (the bisection needs only the block). l2BlockNumber is -1n
/// for a super game whose timestamp is before the L2 genesis.
async function gameView(ctx, gameType, address, { withRoot = true } = {}) {
  const game = ctx.game(address);
  const kind = await gameKind(ctx, gameType, game);
  if (kind === "output") {
    return { kind, contract: game, l2BlockNumber: await game.l2BlockNumber(), rootClaim: withRoot ? await game.rootClaim() : null };
  }
  const l2Timestamp = await game.l2SequenceNumber();
  const t = await l2Timing(ctx);
  const n = L.l2BlockAtTimestamp(l2Timestamp, t.genesisTime, t.blockTime, t.genesisNumber);
  return {
    kind, contract: game, l2Timestamp, l2BlockNumber: n === null ? -1n : n,
    rootClaim: withRoot ? await game.rootClaimByChainId(ctx.cfg.l2ChainId) : null,
  };
}

async function gameAt(ctx, index) {
  const [gameType, timestamp, proxy] = await ctx.factory.gameAtIndex(index);
  const v = await gameView(ctx, gameType, proxy);
  return { index, gameType, createdAt: timestamp, address: proxy, ...v };
}

/// Why the portal would not accept a proof against game `g` (from gameAt), or null.
async function gameRejection(ctx, g) {
  if (BigInt(g.gameType) !== BigInt(ctx.cfg.respectedGameType)) return `game type ${g.gameType} is not the respected type ${ctx.cfg.respectedGameType}`;
  if (ctx.registry) {
    if (!(await ctx.registry.isGameRespected(g.address))) return "not respected by the AnchorStateRegistry";
    if (!(await ctx.registry.isGameProper(g.address))) return "not proper (blacklisted, retired, or the system is paused)";
  } else {
    if (g.createdAt < ctx.cfg.respectedGameTypeUpdatedAt) return "created before the respected game type was set";
    if (await ctx.portal.disputeGameBlacklist(g.address)) return "blacklisted";
  }
  g.status = Number(await g.contract.status());
  if (g.status === 1) return "CHALLENGER_WINS";
  return null;
}

/// The output root of an L2 block, computed from the L2 node (needs the state of that block:
/// an archive node, or a block recent enough to be still in the node's state cache).
async function outputAt(ctx, blockNumber, slots = []) {
  const tag = ethers.toQuantity(blockNumber);
  const block = await ctx.l2.send("eth_getBlockByNumber", [tag, false]);
  if (!block) throw new Error(`L2 block ${blockNumber} not found`);
  const proof = await ctx.l2.send("eth_getProof", [L.L2_TO_L1_MESSAGE_PASSER, slots, tag]);
  const outputRootProof = L.buildOutputRootProof(block, proof.storageHash);
  return { block, proof, outputRootProof, outputRoot: L.hashOutputRootProof(outputRootProof) };
}

/// The earliest game the portal will accept that covers `l2Block`, or null if none exists yet.
/// Accepts only games whose root claim equals the output root this script computes itself from
/// the L2 node: proving against a wrong proposal would be wasted (it will be challenged).
async function findGame(ctx, l2Block) {
  const count = Number(await ctx.factory.gameCount());
  if (count === 0) return null;
  // Proposals are made in L2 block order, so the first candidate is found by bisection; the
  // forward scan after it copes with games that are not usable (wrong type, invalid, blacklisted).
  // A game of a kind this chain cannot use (a super game of other chains) counts as "before".
  const blockOf = async (index) => {
    const [gameType, , proxy] = await ctx.factory.gameAtIndex(index);
    try {
      return (await gameView(ctx, gameType, proxy, { withRoot: false })).l2BlockNumber;
    } catch (_) {
      return -1n;
    }
  };
  let lo = 0, hi = count; // first index whose L2 block >= l2Block
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((await blockOf(mid)) >= BigInt(l2Block)) hi = mid;
    else lo = mid + 1;
  }
  const SCAN = 50;
  for (let index = lo; index < Math.min(count, lo + SCAN); index++) {
    let g;
    try {
      g = await gameAt(ctx, index);
    } catch (e) {
      log(`   ! game ${index}: ${firstLine(e)}: skipped`);
      continue;
    }
    if (g.l2BlockNumber < BigInt(l2Block)) continue;
    if (await gameRejection(ctx, g)) continue;
    const local = await outputAt(ctx, g.l2BlockNumber);
    if (g.kind === "super" && BigInt(local.block.timestamp) !== BigInt(g.l2Timestamp)) {
      log(`   ! game ${index} (${g.address}) is at L2 time ${g.l2Timestamp}; block ${g.l2BlockNumber} has time ${BigInt(local.block.timestamp)} (genesis or block time wrong: give --rollup-config): skipped`);
      continue;
    }
    if (local.outputRoot !== g.rootClaim) {
      log(`   ! game ${index} (${g.address}) claims ${g.rootClaim} for L2 block ${g.l2BlockNumber}, the L2 node gives ${local.outputRoot}: skipped`);
      continue;
    }
    return g;
  }
  return null;
}

async function waitForGame(ctx, l2Block) {
  let lastNote = 0;
  for (;;) {
    const g = await findGame(ctx, l2Block);
    if (g) return g;
    if (ctx.o.noWait) return null;
    if (Date.now() - lastNote > 60_000) {
      log(`   … no usable dispute game covers L2 block ${l2Block} yet (the proposer has not proposed it); waiting`);
      lastNote = Date.now();
    }
    await sleep(ctx.o.poll);
  }
}

// ─── Stage 2: prove ──────────────────────────────────────────────────────────
/// Everything proveWithdrawalTransaction needs for `item` against game `g`, checked locally.
async function buildProof(ctx, item, g) {
  const out = await outputAt(ctx, g.l2BlockNumber, [item.storageSlot]);
  if (out.outputRoot !== g.rootClaim) {
    throw new Error(`game ${g.index}: root claim ${g.rootClaim} is not the output root ${out.outputRoot} of L2 block ${g.l2BlockNumber}`);
  }
  const withdrawalProof = L.buildWithdrawalProof(item.storageSlot, out.proof);
  const value = L.verifyStorageProof(out.outputRootProof.messagePasserStorageRoot, item.storageSlot, withdrawalProof);
  if (value !== "0x01") throw new Error(`storage proof of ${item.withdrawalHash} proves the value ${value}, expected 0x01`);
  return {
    disputeGameIndex: g.index, disputeGame: g.address, gameType: g.gameType, gameKind: g.kind,
    l2Timestamp: g.l2Timestamp === undefined ? null : g.l2Timestamp, l2BlockNumber: g.l2BlockNumber, rootClaim: g.rootClaim,
    outputRootProof: out.outputRootProof, withdrawalProof,
    l2Block: { number: out.block.number, hash: out.block.hash, stateRoot: out.block.stateRoot, timestamp: out.block.timestamp },
    gameCreatedAt: g.createdAt,
    getProof: { address: out.proof.address, storageHash: out.proof.storageHash, storageProof: out.proof.storageProof },
  };
}

/// Wait until the L1 has a block after the current one (polls; at most two minutes).
async function nextL1Block(ctx) {
  const start = await ctx.l1.getBlockNumber();
  const deadline = Date.now() + 120_000;
  while ((await ctx.l1.getBlockNumber()) <= start) {
    if (Date.now() > deadline) throw new Error(`the L1 produced no block after ${start} for two minutes`);
    await sleep(1);
  }
}

async function prove(ctx, item, g) {
  const proof = await buildProof(ctx, item, g);
  item.proof = proof;
  const args = [item.withdrawal, proof.disputeGameIndex, proof.outputRootProof, proof.withdrawalProof];
  for (let attempt = 0; ; attempt++) {
    try {
      await ctx.portal.proveWithdrawalTransaction.staticCall(...args);
      break;
    } catch (e) {
      const reason = revertReason(e, ctx.portal.interface);
      // v9: a proof in the game's own L1 block is refused (InvalidProofTimestamp). The game was
      // created in the newest block: one more block and the same proof is accepted.
      if (L.classifyPortalError(reason, "prove") === "next-block" && attempt < 10) {
        if (attempt === 0) log(`   … ${reason}: the game was created in the newest L1 block; waiting for the next one`);
        await nextL1Block(ctx);
        continue;
      }
      throw new Error(`proveWithdrawalTransaction would revert: ${reason}`);
    }
  }
  const receipt = await send(ctx, `proved ${item.label} against game ${g.index} (L2 block ${g.l2BlockNumber})`, () => ctx.portal.proveWithdrawalTransaction(...args));
  item.txs.prove = { hash: receipt.hash, gasUsed: receipt.gasUsed, block: receipt.blockNumber };
}

// ─── Stage 3: the game must resolve in favour of the proposal ────────────────
/// Try to move the game to a resolved state. Returns { status, waitSeconds? }.
/// Nothing here plays the game: it only resolves claims whose clocks have run out, which is
/// what op-challenger does for an honest, unchallenged proposal. If nobody runs a challenger
/// (the local devnet does not), somebody has to send these two transactions.
async function tryResolve(ctx, gameAddr) {
  const game = ctx.game(gameAddr);
  let status = Number(await game.status());
  if (status !== 0) return { status };
  const [len, maxClock, elapsed] = [Number(await game.claimDataLen()), await game.maxClockDuration(), await game.getChallengerDuration(0)];
  if (elapsed < maxClock) return { status, waitSeconds: Number(maxClock - elapsed), claims: len };
  if (ctx.o.status) return { status, resolvable: true, claims: len };
  if (len > 1) log(`   ! game ${gameAddr} was challenged (${len} claims): resolving every claim whose clock has expired`);
  for (let i = len - 1; i >= 0; i--) {
    if (await game.resolvedSubgames(i)) continue;
    try {
      await game.resolveClaim.staticCall(i, 0);
    } catch (e) {
      const reason = revertReason(e, game.interface);
      if (reason.startsWith("ClaimAlreadyResolved") || reason.startsWith("GameNotInProgress")) continue; // somebody else did it
      if (reason.startsWith("ClockNotExpired")) return { status, waitSeconds: ctx.o.poll, claims: len };
      throw new Error(`resolveClaim(${i}) on game ${gameAddr} would revert: ${reason}`);
    }
    try {
      const r = await send(ctx, `resolveClaim(${i}, 0) on game ${gameAddr}`, () => game.resolveClaim(i, 0));
      ctx.resolveTxs.push({ game: gameAddr, call: `resolveClaim(${i},0)`, hash: r.hash, gasUsed: r.gasUsed, block: r.blockNumber });
    } catch (e) {
      if (await game.resolvedSubgames(i)) continue; // lost a race with another resolver
      throw e;
    }
  }
  status = Number(await game.status());
  if (status === 0) {
    try {
      const r = await send(ctx, `resolve() on game ${gameAddr}`, () => game.resolve());
      ctx.resolveTxs.push({ game: gameAddr, call: "resolve()", hash: r.hash, gasUsed: r.gasUsed, block: r.blockNumber });
    } catch (e) {
      if (Number(await game.status()) === 0) throw e;
    }
    status = Number(await game.status());
  }
  return { status };
}

// ─── Stage 4: finalize ───────────────────────────────────────────────────────
/// Why checkWithdrawal reverts right now, or null when the withdrawal can be finalized.
async function finalizeBlocker(ctx, item) {
  try {
    await ctx.portal.checkWithdrawal(item.withdrawalHash, item.state.proven.submitter);
    return null;
  } catch (e) {
    return revertReason(e, ctx.portal.interface);
  }
}

/// What stands between a proven withdrawal (item.state.proven set by readState) and its
/// finalization, on either generation. Resolves the game when its clocks have run out unless
/// ctx.o.status is set (read-only). Returns
///   { kind: "ready" }                          checkWithdrawal passes
///   { kind: "wait",    blocker, waitSeconds? } a delay or a clock is still running; the portal is paused
///   { kind: "resolve", blocker }               (read-only only) the game can be resolved now
///   { kind: "reprove", blocker }               this proof can never be finalized: prove again
///   { kind: "done",    blocker }               somebody finalized it
async function finalizeCheck(ctx, item) {
  const b = await finalizeBlocker(ctx, item);
  if (!b) return { kind: "ready" };
  const cls = L.classifyPortalError(b, "finalize");
  if (cls === "done") return { kind: "done", blocker: b };
  if (cls === "paused") return { kind: "wait", blocker: `the portal is paused (${b})` };
  if (cls === "maturity") return { kind: "wait", blocker: `the proof is not old enough yet (${b}; proof maturity delay ${ctx.cfg.proofMaturityDelaySeconds} s)` };
  if (cls === "reprove" || cls === "unproven") {
    // v9: a paused system makes every game improper; that is not a reason to prove again.
    if (await ctx.portal.paused().catch(() => false)) return { kind: "wait", blocker: `the portal is paused (${b})` };
    return { kind: "reprove", blocker: b };
  }
  if (cls === "game") {
    const game = item.state.proven.game;
    const r = await tryResolve(ctx, game);
    if (r.status === 1) return { kind: "reprove", blocker: `game ${game} resolved CHALLENGER_WINS: the proposal was rejected` };
    if (r.resolvable) return { kind: "resolve", blocker: "the game can be resolved now" };
    if (r.waitSeconds !== undefined) return { kind: "wait", blocker: `the game's challenge clock has ${r.waitSeconds} s left (${r.claims} claim(s))`, waitSeconds: r.waitSeconds };
    if (r.status === 2) {
      const revoked = await gameRevoked(ctx, game);
      if (revoked) return { kind: "reprove", blocker: `game ${game} is ${revoked}` };
      return { kind: "wait", blocker: `resolved; waiting for the dispute game finality delay (${ctx.cfg.disputeGameFinalityDelaySeconds} s)` };
    }
    return { kind: "wait", blocker: b };
  }
  return { kind: "wait", blocker: b };
}

async function gasWithBuffer(ctx, estimate) {
  const block = await ctx.l1.getBlock("latest");
  const wanted = (estimate * BigInt(100 + ctx.o.gasBuffer)) / 100n + 50_000n;
  const cap = (block.gasLimit * 9n) / 10n;
  return wanted > cap ? cap : wanted;
}

async function finalize(ctx, item) {
  // The "external proof" entry point names the proof submitter explicitly. The plain
  // finalizeWithdrawalTransaction uses msg.sender instead, which cannot be simulated from
  // ESTIMATION_ADDRESS (it has no proof: the estimate would always revert Unproven()).
  const submitter = item.state.proven.submitter;
  const fn = "finalizeWithdrawalTransactionExternalProof";
  const args = [item.withdrawal, submitter];
  const data = ctx.portal.interface.encodeFunctionData(fn, args);
  const to = await ctx.portal.getAddress();

  if (ctx.o.finalizeGas === "floor") {
    const gasLimit = await leastFinalizeGas(ctx, item, to, data);
    const receipt = await send(ctx, `finalized ${item.label} AT THE FLOOR (gas limit ${fmtGas(gasLimit)}: the least the portal accepts; withdrawal gas limit ${fmtGas(item.withdrawal.gasLimit)})`, () =>
      ctx.portal[fn](...args, { gasLimit })
    );
    item.txs.finalize = { hash: receipt.hash, gasUsed: receipt.gasUsed, block: receipt.blockNumber, gasLimit, estimate: null, atFloor: true };
    return receipt;
  }

  // Estimating from ESTIMATION_ADDRESS makes the portal and the messenger revert when the
  // inner call fails, so the estimate is the gas a SUCCESSFUL relay needs. A plain estimate
  // would return the gas at which the outer transaction merely does not revert, and the
  // message could then run out of gas inside the messenger and be marked failed.
  let estimate;
  let expectFailure = null;
  try {
    estimate = await ctx.l1.estimateGas({ from: L.ESTIMATION_ADDRESS, to, data });
  } catch (e) {
    expectFailure = revertReason(e, ctx.portal.interface, L.mirrorInterface);
    log(`   ! the message of ${item.label} would fail on L1 at any gas (${expectFailure}${await innerRevert(ctx, { from: L.ESTIMATION_ADDRESS, to, data })})`);
    log("     finalizing anyway: the messenger records it as failed and it can be replayed later");
    estimate = await ctx.l1.estimateGas({ from: ctx.signer.address, to, data });
    // Room for the messenger to reach its own bookkeeping whatever the estimate assumed.
    estimate += item.withdrawal.gasLimit;
  }
  const gasLimit = await gasWithBuffer(ctx, estimate);
  const receipt = await send(ctx, `finalized ${item.label} (gas limit ${fmtGas(gasLimit)}, estimate ${fmtGas(estimate)})`, () =>
    ctx.portal[fn](...args, { gasLimit })
  );
  item.txs.finalize = { hash: receipt.hash, gasUsed: receipt.gasUsed, block: receipt.blockNumber, gasLimit, estimate };
  return receipt;
}

/// The least gas limit with which the finalize transaction does not revert, by bisection over
/// eth_call from the relayer's own address (not the estimation address: there the portal also
/// reverts when the message fails, and the answer would be the gas of a successful relay). Below
/// it the portal's SafeCall.callWithMinGas cannot forward the withdrawal's gas limit (baseGas) and
/// reverts; at it the messenger gets about baseGas, and so the target about the message's
/// minGasLimit — the least any finalizer can give. Exact to the gas unit (eth_estimateGas may
/// overshoot by its error ratio).
async function leastFinalizeGas(ctx, item, to, data) {
  const from = ctx.signer.address;
  const ok = async (gas) => {
    try {
      await ctx.l1.call({ from, to, data, gasLimit: gas });
      return true;
    } catch (_) {
      return false;
    }
  };
  const block = await ctx.l1.getBlock("latest");
  let hi = (block.gasLimit * 9n) / 10n;
  if (hi > 30_000_000n) hi = 30_000_000n;
  if (!(await ok(hi))) throw new Error(`finalize of ${item.label} reverts even with ${fmtGas(hi)} gas`);
  let lo = BigInt(item.withdrawal.gasLimit); // the portal cannot forward baseGas with less
  if (await ok(lo)) return lo;
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if (await ok(mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}

/// " — inner revert X" from a call trace of a simulated transaction, or "" when the node has
/// no debug API or the trace shows nothing useful.
async function innerRevert(ctx, call) {
  try {
    const trace = await ctx.l1.send("debug_traceCall", [{ from: call.from, to: call.to, data: call.data }, "latest", { tracer: "callTracer" }]);
    let deepest = null;
    const walk = (frame) => {
      if (frame.error && frame.output && frame.output !== "0x") deepest = frame;
      for (const c of frame.calls || []) walk(c);
    };
    walk(trace);
    if (!deepest) return "";
    return ` — inner revert at ${deepest.to}: ${revertReason({ data: deepest.output }, L.mirrorInterface, ctx.portal.interface)}`;
  } catch (_) {
    return "";
  }
}

// ─── Stage 5: the message on L1 ──────────────────────────────────────────────
/// RelayedMessage / FailedRelayedMessage for this item in a receipt: true, false, or null.
function relayOutcome(ctx, item, receipt) {
  if (!item.message) return null;
  for (const l of receipt.logs) {
    let parsed;
    try {
      parsed = L.messengerInterface.parseLog({ topics: [...l.topics], data: l.data });
    } catch (_) {
      parsed = null;
    }
    if (!parsed || parsed.args.msgHash !== item.message.messageHash) continue;
    if (parsed.name === "RelayedMessage") return true;
    if (parsed.name === "FailedRelayedMessage") return false;
  }
  return null;
}

/// Gas of the call frames of a transaction: the messenger's call into the target (what the
/// exporter's minGasLimit must cover) and the portal's call into the messenger.
async function traceGas(ctx, txHash, item) {
  try {
    const trace = await ctx.l1.send("debug_traceTransaction", [txHash, { tracer: "callTracer" }]);
    const found = {};
    const target = (item.message ? item.message.target : item.withdrawal.target).toLowerCase();
    const messenger = ctx.messenger ? (await ctx.messenger.getAddress()).toLowerCase() : null;
    const walk = (frame, parent) => {
      const to = (frame.to || "").toLowerCase();
      if (to === target && frame.type === "CALL" && !found.target) {
        found.target = { gasGiven: BigInt(frame.gas), gasUsed: BigInt(frame.gasUsed), error: frame.error || null, output: frame.error ? frame.output : undefined };
      }
      if (messenger && to === messenger && frame.type === "CALL" && parent && !found.messenger) {
        found.messenger = { gasGiven: BigInt(frame.gas), gasUsed: BigInt(frame.gasUsed) };
      }
      for (const c of frame.calls || []) walk(c, frame);
    };
    walk(trace, null);
    return found;
  } catch (e) {
    return { unavailable: firstLine(e) };
  }
}

async function replay(ctx, item) {
  const m = item.message;
  const args = [m.nonce, m.sender, m.target, m.value, m.minGasLimit, m.message];
  const to = await ctx.messenger.getAddress();
  const data = ctx.messenger.interface.encodeFunctionData("relayMessage", args);
  let estimate;
  try {
    estimate = await ctx.l1.estimateGas({ from: L.ESTIMATION_ADDRESS, to, data });
  } catch (e) {
    const why = `${revertReason(e, ctx.messenger.interface)}${await innerRevert(ctx, { from: L.ESTIMATION_ADDRESS, to, data })}`;
    log(`   ✗ replay of ${item.label} would still fail: ${why}`);
    item.replayError = why;
    return false;
  }
  const gasLimit = await gasWithBuffer(ctx, estimate);
  const receipt = await send(ctx, `replayed ${item.label} through the L1 messenger (gas limit ${fmtGas(gasLimit)})`, () =>
    ctx.messenger.relayMessage(...args, { gasLimit })
  );
  item.txs.replay = { hash: receipt.hash, gasUsed: receipt.gasUsed, block: receipt.blockNumber, gasLimit, estimate };
  item.relayTx = receipt.hash;
  return relayOutcome(ctx, item, receipt) === true;
}

/// For a withdrawal finalized in an earlier run: the finalize transaction, from the portal's event.
async function findFinalizeTx(ctx, item) {
  try {
    const filter = ctx.portal.filters.WithdrawalFinalized(item.withdrawalHash);
    const latest = await ctx.l1.getBlockNumber();
    const CHUNK = 50_000;
    for (let end = latest; end >= 0; end -= CHUNK) {
      const logs = await ctx.portal.queryFilter(filter, Math.max(0, end - CHUNK + 1), end);
      if (logs.length) {
        const receipt = await ctx.l1.getTransactionReceipt(logs[logs.length - 1].transactionHash);
        return { hash: receipt.hash, gasUsed: receipt.gasUsed, block: receipt.blockNumber, fromEarlierRun: true };
      }
      if (latest - end > 2_000_000) break; // do not walk a public chain back to genesis
    }
  } catch (_) { /* reporting only */ }
  return null;
}

// ─── Stage 6: the mirror against the L2 gate ─────────────────────────────────
async function verifyMirror(ctx, items) {
  const recordIds = [...new Set(items.filter((i) => i.payload).map((i) => i.payload.recordId))];
  if (!ctx.mirror || recordIds.length === 0) return { checked: 0, ok: true, records: [] };
  const gateAddr = await ctx.mirror.L2_GATE();
  const gate = new ethers.Contract(gateAddr, L.GATE_ABI, ctx.l2);
  const mirrorAddr = await ctx.mirror.getAddress();
  log("");
  log(`Mirror ${mirrorAddr} (L1 chain ${ctx.cfg.l1ChainId}) against gate ${gateAddr} (L2 chain ${ctx.cfg.l2ChainId})`);
  const report = { checked: recordIds.length, ok: true, records: [] };
  for (const recordId of recordIds) {
    const entry = { recordId, fields: [], ok: true };
    const row = (name, l2Value, l1Value, hard = true) => {
      const equal = String(l2Value).toLowerCase() === String(l1Value).toLowerCase();
      entry.fields.push({ name, l2: String(l2Value), l1: String(l1Value), equal });
      if (!equal && hard) entry.ok = false;
      log(`   ${equal ? "✓" : hard ? "✗" : "!"} ${name.padEnd(15)} L2 ${l2Value}${equal ? "" : `\n${" ".repeat(13)}${" ".repeat(18)}L1 ${l1Value}`}`);
    };
    log(`  record ${recordId}`);
    entry.known = await ctx.mirror.isKnown(recordId);
    const recordMessageHere = items.some((i) => i.payload && i.payload.kind === "record" && i.payload.recordId === recordId);
    log(`   ${entry.known ? "✓" : recordMessageHere ? "✗" : "·"} PoVMirror.isKnown = ${entry.known}`);
    if (!entry.known && !recordMessageHere) {
      // Only a status message of this record was relayed here (messages may arrive in any
      // order): the mirror holds its status and nonce, not its fields. Nothing to compare yet.
      entry.lastNonce = (await ctx.mirror.lastNonce(recordId)).toString();
      log(`   · its record message was not relayed by this run: the mirror holds only its status (lastNonce ${entry.lastNonce})`);
      report.records.push(entry);
      continue;
    }
    if (!entry.known) {
      entry.ok = false;
      report.ok = false;
      report.records.push(entry);
      continue;
    }
    const [l2Record, l1Record] = [await gate.getRecord(recordId), await ctx.mirror.getRecord(recordId)];
    L.RECORD_FIELDS.forEach((f, i) => {
      const fmt = (v) => (f === "status" ? L.RECORD_STATUS[Number(v)] : v);
      // The status is the only field that can legitimately differ: a revocation on L2 reaches
      // L1 only when somebody exports it.
      row(f, fmt(l2Record[i]), fmt(l1Record[i]), f !== "status");
    });
    const version = await gate.RECORD_VERSION();
    const l2Hash = await gate.recordHash(recordId);
    row("recordHash", l2Hash, await ctx.mirror.recordHashOf(recordId));
    const recomputed = L.computeRecordHash(Object.fromEntries(L.RECORD_FIELDS.map((f, i) => [f, l1Record[i]])), version, ctx.cfg.l2ChainId, gateAddr);
    row("recordHash*", l2Hash, recomputed); // * recomputed here from the L1 fields
    row("recordVersion", version, await ctx.mirror.recordVersionOf(recordId));
    row("attestorsHash", l2Record[7], await ctx.mirror.attestorsHashOf(recordId));
    // What the messages delivered, against the gate: the comparison that says whether a status
    // (a revocation) reached L1. statusOf above also turns REVOKED when a newer record of the
    // same subject supersedes this one, which is not a delivery.
    const stored = Number(await ctx.mirror.storedStatusOf(recordId));
    entry.storedStatus = L.RECORD_STATUS[stored];
    entry.superseded = await ctx.mirror.isSuperseded(recordId);
    row("storedStatus", L.RECORD_STATUS[Number(l2Record[10])], L.RECORD_STATUS[stored], false);
    if (entry.superseded) log("   · superseded on L1 by a newer record of the same subject (statusOf reports REVOKED)");
    entry.receivedAt = (await ctx.mirror.receivedAt(recordId)).toString();
    entry.lastNonce = (await ctx.mirror.lastNonce(recordId)).toString();
    entry.isValidOnL1 = await ctx.mirror.isValid(recordId);
    log(`   · L1 receivedAt ${entry.receivedAt}, lastNonce ${entry.lastNonce}, isValid ${entry.isValidOnL1}`);

    entry.attestorsKnown = await ctx.mirror.attestorsKnown(recordId);
    const attestorsExported = items.some((i) => i.payload && i.payload.kind === "attestors" && i.payload.recordId === recordId);
    if (entry.attestorsKnown) {
      const [l2A, l2R] = await gate.getRecordAttestors(recordId);
      const [l1A, l1R] = await ctx.mirror.getRecordAttestors(recordId);
      row("attestors", `${l2A.length} attestor(s)`, `${l1A.length} attestor(s)`);
      for (let i = 0; i < Math.max(l2A.length, l1A.length); i++) {
        row(`  attestor[${i}]`, `${l2A[i]} role ${l2R[i]}`, `${l1A[i]} role ${l1R[i]}`);
      }
      row("  list hash", l2Record[7], L.computeAttestorsHash([...l1A], [...l1R]));
    } else {
      log(`   ${attestorsExported ? "✗" : "·"} attestor list not on L1${attestorsExported ? " although it was exported" : " (it was not exported)"}`);
      if (attestorsExported) entry.ok = false;
    }
    if (!entry.ok) report.ok = false;
    report.records.push(entry);
  }
  return report;
}

// ─── Stage 6b: bridge messages on L1 ─────────────────────────────────────────
/// For relayed bridge messages: the burn ledger holds at least the reported total, and L1EDSD
/// never has more supply than the L2 bridge holds in escrow for it.
async function verifyBridge(ctx, items) {
  const report = { ok: true, checks: [] };
  const relayed = items.filter((i) => i.bridge && i.state && i.state.relayed);
  if (relayed.length === 0) return report;
  log("");
  log("Bridge messages on L1");
  const check = (name, ok, detail) => {
    report.checks.push({ name, ok, detail });
    if (!ok) report.ok = false;
    log(`   ${ok ? "✓" : "✗"} ${name}: ${detail}`);
  };
  for (const item of relayed.filter((i) => i.bridge.kind === "burn-report")) {
    const ledger = new ethers.Contract(item.bridge.ledger, L.BURN_LEDGER_ABI, ctx.l1);
    const onL1 = await ledger.burnedOnL2();
    check(`L1EDMBurnLedger ${short(item.bridge.ledger)}.burnedOnL2`, onL1 >= item.bridge.totalBurned,
      `${L.formatUnits(onL1, 18)} EDM (this report: ${L.formatUnits(item.bridge.totalBurned, 18)})`);
  }
  if (relayed.some((i) => i.source === "edsd-bridge") && ctx.known.edsd && ctx.known.l1Edsd) {
    const supply = await new ethers.Contract(ctx.known.l1Edsd, L.ERC20_ABI, ctx.l1).totalSupply();
    const escrow = await new ethers.Contract(L.L2_STANDARD_BRIDGE, L.L2_BRIDGE_ABI, ctx.l2).deposits(ctx.known.edsd, ctx.known.l1Edsd);
    check("L1EDSD supply ≤ USDvf in escrow in the L2StandardBridge", supply <= escrow,
      `${L.formatUnits(supply, 6)} ≤ ${L.formatUnits(escrow, 6)} USDvf`);
  }
  return report;
}

// ─── Main ────────────────────────────────────────────────────────────────────
async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help || (o.txs.length === 0 && !o.allPending)) {
    console.log(USAGE);
    process.exit(o.help ? 0 : 2);
  }
  const ctx = await setup(o);
  ctx.resolveTxs = [];
  const { cfg } = ctx;

  log(`L1 chain ${cfg.l1ChainId}, L2 chain ${cfg.l2ChainId}${ctx.signer ? `, relayer ${ctx.signer.address}` : " (read-only)"}`);
  log(`OptimismPortal ${await ctx.portal.getAddress()} (version ${cfg.portalVersion}), DisputeGameFactory ${await ctx.factory.getAddress()}`);
  log(`L1 contracts: ${cfg.generation === "registry" ? `op-contracts v9 generation (AnchorStateRegistry ${cfg.anchorStateRegistry} decides which games count)` : "October 2024 generation (the portal holds game type and blacklist)"}`);
  log(
    `respected game type ${cfg.respectedGameType}, proof maturity delay ${cfg.proofMaturityDelaySeconds} s, dispute game finality delay ${cfg.disputeGameFinalityDelaySeconds} s`
  );
  if (await ctx.portal.paused()) throw new Error("the portal is paused (SuperchainConfig): withdrawals cannot be proven or finalized now");

  // Stage 0 ─ what was sent
  const items = await timed("read the L2 transactions", async () => loadItems(ctx, await collectTxHashes(ctx)));
  if (items.length === 0) {
    log("nothing to relay");
    return 0;
  }
  log("");
  log(`${items.length} withdrawal(s):`);
  for (const item of items) {
    await readState(ctx, item);
    const m = item.message;
    log(`  • ${item.label}`);
    log(`    L2 tx ${item.l2TxHash} (block ${item.l2Block}), message passer nonce ${L.decodeVersionedNonce(item.withdrawal.nonce).nonce}`);
    log(`    withdrawal hash ${item.withdrawalHash}`);
    log(`    storage slot    ${item.storageSlot}`);
    if (m) log(`    message hash    ${m.messageHash}  (min gas ${fmtGas(m.minGasLimit)}, withdrawal gas limit ${fmtGas(item.withdrawal.gasLimit)})`);
    log(`    state: ${describeState(item)}`);
  }

  let unfinished = false;

  // Stage 1 + 2 ─ prove
  const toProve = items.filter((i) => !i.state.finalized && !(i.state.proven && i.state.proven.usable));
  if (toProve.length) {
    log("");
    const highest = Math.max(...toProve.map((i) => i.l2Block));
    log(`Stage 1 — a dispute game covering L2 block ${highest}`);
    const g = await timed("wait for a dispute game", () => waitForGame(ctx, highest));
    if (!g) {
      log("   no usable game yet (--no-wait)");
      unfinished = true;
    } else {
      // A game resolved at creation (SuperPermissionedDisputeGame of v9) has no clock at all.
      const maxClock = g.status === 0 ? await viewOrNull(() => g.contract.maxClockDuration()) : null;
      const at = g.kind === "super" ? `super-root game at L2 time ${g.l2Timestamp} = L2 block ${g.l2BlockNumber}, output root of chain ${cfg.l2ChainId}` : `L2 block ${g.l2BlockNumber}, root claim`;
      log(`   game ${g.index} (type ${g.gameType}) at ${g.address}: ${at} ${g.rootClaim}, created ${new Date(Number(g.createdAt) * 1000).toISOString()}, ${L.GAME_STATUS[g.status]}`);
      log(`   its root claim equals the output root computed from the L2 node${maxClock !== null ? `; max clock duration ${maxClock} s` : ""}`);
      log("");
      log("Stage 2 — prove");
      if (o.status) log("   (--status: not sending)");
      else {
        await timed("prove", async () => {
          for (const item of toProve) {
            await prove(ctx, item, g);
            await readState(ctx, item);
          }
        });
      }
    }
  }
  // Proof data for withdrawals proven in an earlier run (for --dump; needs the L2 state of that block).
  if (o.dump) {
    for (const item of items) {
      if (item.proof || !item.state.proven) continue;
      try {
        const count = Number(await ctx.factory.gameCount());
        for (let index = count - 1; index >= 0; index--) {
          const [, , proxy] = await ctx.factory.gameAtIndex(index);
          if (proxy === item.state.proven.game) {
            item.proof = await buildProof(ctx, item, await gameAt(ctx, index));
            break;
          }
        }
      } catch (e) {
        log(`   ! could not rebuild the proof of ${item.label} for the dump: ${firstLine(e)}`);
      }
    }
  }

  // Stage 3 + 4 ─ wait for the game and the delays, then finalize, in L2 order
  const toFinalize = items.filter((i) => !i.state.finalized && i.state.proven && i.state.proven.usable);
  if (toFinalize.length && !unfinished) {
    log("");
    log("Stage 3 — wait until the portal accepts the finalization (game resolved for the proposal, both delays over)");
    const waitStart = Date.now();
    let lastNote = 0;
    let lastBlocker = "";
    for (;;) {
      // Any proof against a game that was lost must be redone: start over with a fresh run.
      let blocker = null;
      let wait = ctx.o.poll;
      for (const item of toFinalize) {
        const c = await finalizeCheck(ctx, item);
        if (c.kind === "ready" || c.kind === "done") continue;
        if (c.kind === "reprove") {
          throw new Error(`the proof of ${item.label} can no longer be finalized (${c.blocker}). Run the relayer again to prove against another game.`);
        }
        blocker = c.kind === "resolve" ? `${c.blocker} (--status: not sending)` : c.blocker;
        if (c.waitSeconds !== undefined) wait = Math.min(Math.max(c.waitSeconds, 1), 30);
        break;
      }
      if (!blocker) break;
      if (o.status || o.noWait) {
        log(`   not ready: ${blocker}`);
        unfinished = true;
        break;
      }
      if (blocker !== lastBlocker && !blocker.includes("s left")) {
        log(`   … ${blocker}`);
        lastBlocker = blocker;
        lastNote = Date.now();
      } else if (Date.now() - lastNote > 120_000) {
        log(`   … ${blocker}  (waited ${fmtDuration(Date.now() - waitStart)})`);
        lastNote = Date.now();
      }
      await sleep(wait);
    }
    timings.push({ stage: "wait for game resolution and delays", ms: Date.now() - waitStart });

    if (!unfinished) {
      log("");
      log("Stage 4 — finalize");
      await timed("finalize", async () => {
        for (const item of toFinalize) {
          // Re-read: an earlier finalization in this loop changes nothing for this one, but
          // somebody else may have finalized it meanwhile.
          await readState(ctx, item);
          if (item.state.finalized) {
            log(`   · ${item.label}: already finalized by somebody else`);
            continue;
          }
          const receipt = await finalize(ctx, item);
          item.relayTx = receipt.hash;
          const outcome = relayOutcome(ctx, item, receipt);
          if (item.message) log(`     L1CrossDomainMessenger: ${outcome === true ? "RelayedMessage" : outcome === false ? "FailedRelayedMessage" : "no relay event (!)"}`);
          if (item.txs.finalize.atFloor) {
            // A bridge withdrawal without a messenger message has no target floor to test.
            item.floor = { ok: item.message ? outcome === true : receipt.status === 1 };
            if (!item.floor.ok) log(`   ✗ FLOOR: ${item.label} did not succeed with the least gas the portal accepts`);
          }
          await readState(ctx, item);
        }
      });
    }
  }

  // Stage 5 ─ messages that failed on L1 are replayed (in L2 order, so a record precedes its attestors)
  if (!o.status) {
    const failed = items.filter((i) => i.message && i.state.finalized && !i.state.relayed);
    if (failed.length) {
      log("");
      log("Stage 5 — replay messages the L1 messenger recorded as failed");
      await timed("replay", async () => {
        for (const item of failed) {
          await readState(ctx, item);
          if (item.state.relayed) continue;
          if (!item.state.failed) {
            log(`   ✗ ${item.label}: finalized but the messenger has neither a success nor a failure for it`);
            continue;
          }
          await replay(ctx, item);
          await readState(ctx, item);
        }
      });
    }
  }

  // Report
  log("");
  log("Result");
  const gasRows = [];
  for (const item of items) {
    await readState(ctx, item);
    log(`  • ${item.label}: ${describeState(item)}`);
    if (!item.txs.finalize && item.state.finalized) {
      const earlier = await findFinalizeTx(ctx, item);
      if (earlier) item.txs.finalize = earlier;
    }
    if (item.txs.prove) log(`      prove     ${item.txs.prove.hash}  gas ${fmtGas(item.txs.prove.gasUsed)}`);
    if (item.txs.finalize) log(`      finalize  ${item.txs.finalize.hash}  gas ${fmtGas(item.txs.finalize.gasUsed)}${item.txs.finalize.fromEarlierRun ? "  (earlier run)" : ""}`);
    if (item.txs.replay) log(`      replay    ${item.txs.replay.hash}  gas ${fmtGas(item.txs.replay.gasUsed)}`);
    const relayTx = (item.txs.replay && item.txs.replay.hash) || (item.txs.finalize && item.txs.finalize.hash);
    if (relayTx && item.message) {
      const trace = await traceGas(ctx, relayTx, item);
      item.trace = trace;
      if (trace.target) {
        const floor = item.message.minGasLimit;
        const pct = ((Number(trace.target.gasUsed) / Number(floor)) * 100).toFixed(1);
        log(`      call into ${item.message.target}: gas used ${fmtGas(trace.target.gasUsed)} of ${fmtGas(trace.target.gasGiven)} given; minGasLimit of the message ${fmtGas(floor)} (${pct}% used)${trace.target.error ? `  REVERTED: ${revertReason({ data: trace.target.output }, L.mirrorInterface)}` : ""}`);
        if (item.floor && item.txs.finalize && relayTx === item.txs.finalize.hash) {
          Object.assign(item.floor, {
            minGasLimit: floor, targetGasGiven: trace.target.gasGiven, targetGasUsed: trace.target.gasUsed,
            withdrawalGasLimit: BigInt(item.withdrawal.gasLimit), messengerGasGiven: trace.messenger ? trace.messenger.gasGiven : null,
            finalizeGasLimit: item.txs.finalize.gasLimit,
          });
          const m = item.floor.messengerGasGiven;
          log(`      at the floor: finalize gas limit ${fmtGas(item.txs.finalize.gasLimit)}; messenger given ${m === null ? "?" : fmtGas(m)} for a withdrawal gas limit (baseGas) of ${fmtGas(item.withdrawal.gasLimit)}${m === null ? "" : ` (+${fmtGas(m - BigInt(item.withdrawal.gasLimit))})`}; target given ${fmtGas(trace.target.gasGiven)} = minGasLimit + ${fmtGas(trace.target.gasGiven - BigInt(floor))}, used ${fmtGas(trace.target.gasUsed)}: ${item.floor.ok ? "SUCCEEDED" : "FAILED"}`);
        }
        gasRows.push({ label: item.label, kind: item.payload ? item.payload.kind : item.bridge ? item.bridge.kind : "message", source: item.source, used: trace.target.gasUsed, floor, txGas: item.txs.replay ? item.txs.replay.gasUsed : item.txs.finalize.gasUsed, proveGas: item.txs.prove ? item.txs.prove.gasUsed : null });
      } else if (trace.unavailable) {
        log(`      (no call trace: ${trace.unavailable})`);
      }
    }
    if (item.message ? !item.state.relayed : !item.state.finalized) unfinished = true;
  }
  if (ctx.resolveTxs.length) {
    log("  game resolution sent by this run:");
    for (const r of ctx.resolveTxs) log(`      ${r.call.padEnd(18)} ${r.hash}  gas ${fmtGas(r.gasUsed)}`);
  }

  const verification = await verifyMirror(ctx, items);
  const bridgeCheck = await verifyBridge(ctx, items);
  verification.bridge = bridgeCheck;
  if (!bridgeCheck.ok) verification.ok = false;

  log("");
  log("Time per stage");
  for (const t of timings) log(`  ${t.stage.padEnd(38)} ${fmtDuration(t.ms)}`);
  log(`  ${"total".padEnd(38)} ${fmtDuration(Date.now() - t0)}`);

  if (o.dump) {
    const dump = {
      capturedAt: new Date().toISOString(),
      l1ChainId: cfg.l1ChainId, l2ChainId: cfg.l2ChainId,
      portal: await ctx.portal.getAddress(), disputeGameFactory: await ctx.factory.getAddress(),
      l1Messenger: ctx.messenger ? await ctx.messenger.getAddress() : null,
      mirror: ctx.mirror ? await ctx.mirror.getAddress() : null,
      exporter: ctx.exporter ? await ctx.exporter.getAddress() : null,
      l2Gate: ctx.mirror ? await ctx.mirror.L2_GATE().catch(() => null) : null,
      config: { ...cfg },
      l2Timing: ctx.l2Timing || null,
      gameKinds: Object.fromEntries(ctx.gameKinds || []),
      withdrawals: [],
      resolveTxs: ctx.resolveTxs,
      verification,
      timings,
    };
    for (const item of items) {
      const receipt = await ctx.l2.send("eth_getTransactionReceipt", [item.l2TxHash]);
      dump.withdrawals.push({
        label: item.label, l2TxHash: item.l2TxHash, l2Block: item.l2Block,
        l2Receipt: { status: receipt.status, blockNumber: receipt.blockNumber, logs: receipt.logs.map((l) => ({ address: l.address, topics: l.topics, data: l.data, logIndex: l.logIndex })) },
        withdrawal: item.withdrawal, withdrawalHash: item.withdrawalHash, storageSlot: item.storageSlot,
        message: item.message, payload: item.payload, bridge: item.bridge || null, source: item.source, proof: item.proof || null,
        state: item.state, txs: item.txs, trace: item.trace || null, floor: item.floor || null,
      });
    }
    fs.mkdirSync(path.dirname(path.resolve(o.dump)), { recursive: true });
    fs.writeFileSync(o.dump, JSON.stringify(L.toPlain(dump), null, 2) + "\n");
    log(`dump written to ${o.dump}`);
  }

  if (o.status) {
    log("");
    log(unfinished || !verification.ok ? "not everything is relayed yet (--status sends nothing)" : `all ${items.length} withdrawal(s) are relayed on L1`);
    return 0;
  }
  if (!verification.ok) {
    log("");
    log(`✗ ${bridgeCheck.ok ? "the mirror does not match the L2 gate" : "a bridge check on L1 failed"} (see above)`);
    return 1;
  }
  if (unfinished) {
    log("");
    log("✗ not everything is relayed (see above)");
    return 3;
  }
  const floorFailures = items.filter((i) => i.floor && !i.floor.ok);
  if (floorFailures.length) {
    log("");
    log(`✗ ${floorFailures.length} message(s) failed when finalized with the least gas the portal accepts (--finalize-gas floor): ${floorFailures.map((i) => i.label).join("; ")}`);
    return 4;
  }
  const atFloor = items.filter((i) => i.floor);
  if (atFloor.length) log(`✓ ${atFloor.length} withdrawal(s) finalized at the floor, every one succeeded on L1`);
  log("");
  log(`✓ all ${items.length} withdrawal(s) are relayed on L1${verification.checked ? ` and ${verification.checked} record(s) in the mirror match the L2 gate` : ""}`);
  return 0;
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      console.error(`[${clock()}] ✗ ${firstLine(error)}`);
      if (process.env.EDMA_RELAY_DEBUG) console.error(error);
      process.exit(1);
    }
  );
}

// The stage functions are exported for the revocation keeper (script/keeper), which drives
// the same prove → resolve → finalize path for status messages.
module.exports = {
  SOURCES,
  parseArgs,
  revertReason,
  makeContext,
  probeGeneration,
  knownTokens,
  pendingSources,
  collectTxHashes,
  gameKind,
  gameView,
  gameAt,
  gameRejection,
  gameRevoked,
  l2Timing,
  waitForGame,
  finalizeCheck,
  loadItems,
  readState,
  describeState,
  findGame,
  prove,
  tryResolve,
  finalizeBlocker,
  finalize,
  leastFinalizeGas,
  replay,
  relayOutcome,
  verifyMirror,
  verifyBridge,
};
