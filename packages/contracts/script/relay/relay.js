#!/usr/bin/env node
// EDMA L2 → L1 relayer: proves and finalizes OP Stack withdrawals so that messages sent by
// PoVExporter on L2 reach PoVMirror on L1. See README.md in this directory.
//
//   node relay.js [options] <l2 tx hash>...
//   node relay.js [options] --all-pending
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

  --all-pending           relay every message PoVExporter has sent (scans its events on L2)
  --from-block <n>        first L2 block of that scan (default: the deployment's blockNumber, else 0)
  --l1-rpc <url>          L1 RPC            (env EDMA_L1_RPC_URL, default http://l1:8545)
  --l2-rpc <url>          L2 RPC            (env EDMA_L2_RPC_URL, default http://l2:8545)
  --deployment <file>     addresses.json of the deployment (env EDMA_ADDRESSES,
                          default /deployments/devnet/addresses.json when it exists)
  --exporter <address>    PoVExporter on L2          (default: from the deployment file)
  --l1-messenger <addr>   L1CrossDomainMessenger     (default: from the deployment file)
  --portal <address>      OptimismPortal on L1       (default: read from the L1 messenger)
  --mirror <address>      PoVMirror on L1            (default: from the deployment file)
  --status                read-only: print where every withdrawal stands, send nothing
  --no-wait               do what can be done now and exit instead of waiting (exit code 3 if not finished)
  --dump <file>           write everything that was computed (withdrawals, proofs, gas) as JSON
  --poll <seconds>        polling interval while waiting (default 6)
  --gas-buffer <percent>  added on top of the estimated gas of finalize and replay (default 25)

  The L1 key is read from EDMA_L1_RELAYER_KEY. On the local devnet (L1 chain 900) it defaults to
  account 9 of the public test mnemonic.`;

function parseArgs(argv) {
  const o = { txs: [], allPending: false, status: false, noWait: false, poll: 6, gasBuffer: 25 };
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
    else if (a === "--dump") o.dump = value(i++, a);
    else if (a === "--poll") o.poll = Number(value(i++, a));
    else if (a === "--gas-buffer") o.gasBuffer = Number(value(i++, a));
    else if (ethers.isHexString(a, 32)) o.txs.push(a);
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!Number.isFinite(o.poll) || o.poll <= 0) throw new Error("--poll needs a positive number");
  if (!Number.isFinite(o.gasBuffer) || o.gasBuffer < 0) throw new Error("--gas-buffer needs a number ≥ 0");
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
  const runner = signer || l1;

  const messenger = l1MessengerAddr ? new ethers.Contract(l1MessengerAddr, L.MESSENGER_ABI, runner) : null;
  let portalAddr = o.portal;
  if (!portalAddr) {
    portalAddr = await messenger.portal().catch(() => messenger.PORTAL());
  }
  const portal = new ethers.Contract(portalAddr, L.PORTAL_ABI, runner);
  const factoryAddr = await portal.disputeGameFactory().catch((e) => {
    throw new Error(
      `the portal ${portalAddr} has no disputeGameFactory(): this relayer supports OptimismPortal2 (fault proofs) only, not the legacy L2OutputOracle portal (${firstLine(e)})`
    );
  });
  const factory = new ethers.Contract(factoryAddr, L.FACTORY_ABI, l1);

  const cfg = {
    l1ChainId, l2ChainId,
    portalVersion: await portal.version().catch(() => "?"),
    respectedGameType: await portal.respectedGameType(),
    respectedGameTypeUpdatedAt: await portal.respectedGameTypeUpdatedAt(),
    proofMaturityDelaySeconds: await portal.proofMaturityDelaySeconds(),
    disputeGameFinalityDelaySeconds: await portal.disputeGameFinalityDelaySeconds(),
  };

  return {
    o, l1, l2, signer, messenger, portal, factory, cfg, deployment: dep,
    exporter: exporterAddr ? new ethers.Contract(exporterAddr, L.EXPORTER_ABI, l2) : null,
    mirror: mirrorAddr ? new ethers.Contract(mirrorAddr, L.MIRROR_ABI, l1) : null,
    game: (address) => new ethers.Contract(address, L.GAME_ABI, runner),
    messagePasser: new ethers.Contract(L.L2_TO_L1_MESSAGE_PASSER, L.MESSAGE_PASSER_ABI, l2),
  };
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
async function collectTxHashes(ctx) {
  const hashes = [...ctx.o.txs];
  if (ctx.o.allPending) {
    if (!ctx.exporter) throw new Error("--all-pending needs the exporter address (--exporter or a deployment file)");
    const from = ctx.o.fromBlock ?? (ctx.deployment.json && ctx.deployment.json.blockNumber) ?? 0;
    const latest = await ctx.l2.getBlockNumber();
    const exporterAddr = await ctx.exporter.getAddress();
    const topics = ["RecordExported", "StatusExported", "AttestorsExported"].map((n) => L.exporterInterface.getEvent(n).topicHash);
    const CHUNK = 5000;
    const found = [];
    for (let start = from; start <= latest; start += CHUNK) {
      const logs = await ctx.l2.getLogs({ address: exporterAddr, topics: [topics], fromBlock: start, toBlock: Math.min(latest, start + CHUNK - 1) });
      found.push(...logs);
    }
    found.sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);
    for (const l of found) if (!hashes.includes(l.transactionHash)) hashes.push(l.transactionHash);
    log(`PoVExporter ${exporterAddr}: ${found.length} export event(s) in L2 blocks ${from}–${latest}, ${hashes.length} transaction(s)`);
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
      const payload = message ? L.decodeMirrorMessage(message.message) : null;
      items.push({
        l2TxHash: hash, l2Block: receipt.blockNumber, ...p, message, payload,
        label: payload ? `${payload.kind} of ${short(payload.recordId)}` : message ? `message to ${message.target}` : `withdrawal to ${p.withdrawal.target}`,
        txs: {},
      });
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
    const blacklisted = await portal.disputeGameBlacklist(gameAddr);
    const usable = status !== 1 && !blacklisted;
    if (!s.proven || (usable && !s.proven.usable)) s.proven = { submitter: who, game: gameAddr, timestamp, gameStatus: status, blacklisted, usable };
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
  if (s.proven) return `proven against an unusable game ${s.proven.game} (${s.proven.blacklisted ? "blacklisted" : L.GAME_STATUS[s.proven.gameStatus]}): must be proven again`;
  return "not proven";
}

// ─── Stage 1: a dispute game that covers the L2 block ────────────────────────
async function gameAt(ctx, index) {
  const [gameType, timestamp, proxy] = await ctx.factory.gameAtIndex(index);
  const game = ctx.game(proxy);
  return { index, gameType, createdAt: timestamp, address: proxy, l2BlockNumber: await game.l2BlockNumber(), rootClaim: await game.rootClaim(), contract: game };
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
  let lo = 0, hi = count; // first index whose l2BlockNumber >= l2Block
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const [, , proxy] = await ctx.factory.gameAtIndex(mid);
    if ((await ctx.game(proxy).l2BlockNumber()) >= BigInt(l2Block)) hi = mid;
    else lo = mid + 1;
  }
  const SCAN = 50;
  for (let index = lo; index < Math.min(count, lo + SCAN); index++) {
    const g = await gameAt(ctx, index);
    if (g.l2BlockNumber < BigInt(l2Block)) continue;
    if (g.gameType !== ctx.cfg.respectedGameType) continue;
    if (g.createdAt < ctx.cfg.respectedGameTypeUpdatedAt) continue;
    if (await ctx.portal.disputeGameBlacklist(g.address)) continue;
    g.status = Number(await g.contract.status());
    if (g.status === 1) continue;
    const local = await outputAt(ctx, g.l2BlockNumber);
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
    disputeGameIndex: g.index, disputeGame: g.address, l2BlockNumber: g.l2BlockNumber, rootClaim: g.rootClaim,
    outputRootProof: out.outputRootProof, withdrawalProof,
    l2Block: { number: out.block.number, hash: out.block.hash, stateRoot: out.block.stateRoot },
    getProof: { address: out.proof.address, storageHash: out.proof.storageHash, storageProof: out.proof.storageProof },
  };
}

async function prove(ctx, item, g) {
  const proof = await buildProof(ctx, item, g);
  item.proof = proof;
  const args = [item.withdrawal, proof.disputeGameIndex, proof.outputRootProof, proof.withdrawalProof];
  try {
    await ctx.portal.proveWithdrawalTransaction.staticCall(...args);
  } catch (e) {
    throw new Error(`proveWithdrawalTransaction would revert: ${revertReason(e, ctx.portal.interface)}`);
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
    log(`   ${entry.known ? "✓" : "✗"} PoVMirror.isKnown = ${entry.known}`);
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
      const maxClock = await g.contract.maxClockDuration();
      log(`   game ${g.index} at ${g.address}: L2 block ${g.l2BlockNumber}, root claim ${g.rootClaim}, created ${new Date(Number(g.createdAt) * 1000).toISOString()}, ${L.GAME_STATUS[g.status]}`);
      log(`   its root claim equals the output root computed from the L2 node; max clock duration ${maxClock} s`);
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
        const b = await finalizeBlocker(ctx, item);
        if (!b) continue;
        blocker = b;
        if (b.startsWith("ProposalNotValidated")) {
          const r = await tryResolve(ctx, item.state.proven.game);
          if (r.status === 1) {
            throw new Error(`game ${item.state.proven.game} resolved CHALLENGER_WINS: the proposal was rejected. Run the relayer again to prove against another game.`);
          }
          if (r.waitSeconds !== undefined) {
            blocker = `the game's challenge clock has ${r.waitSeconds} s left (${r.claims} claim(s))`;
            wait = Math.min(Math.max(r.waitSeconds, 1), 30);
          } else if (r.resolvable) blocker = "the game can be resolved now (--status: not sending)";
          else blocker = r.status === 2 ? "resolved; waiting for the finality delay" : b;
        } else if (b.startsWith("Blacklisted") || b.startsWith("InvalidGameType") || b.includes("created before respected game type")) {
          throw new Error(`the proof of ${item.label} can no longer be finalized (${b}). Run the relayer again to prove against another game.`);
        }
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
        gasRows.push({ label: item.label, kind: item.payload ? item.payload.kind : "message", used: trace.target.gasUsed, floor, txGas: item.txs.replay ? item.txs.replay.gasUsed : item.txs.finalize.gasUsed, proveGas: item.txs.prove ? item.txs.prove.gasUsed : null });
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
        message: item.message, payload: item.payload, proof: item.proof || null,
        state: item.state, txs: item.txs, trace: item.trace || null,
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
    log("✗ the mirror does not match the L2 gate (see above)");
    return 1;
  }
  if (unfinished) {
    log("");
    log("✗ not everything is relayed (see above)");
    return 3;
  }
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

module.exports = { parseArgs, revertReason };
