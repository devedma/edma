// The relayer against both generations of the OP Stack L1 contracts, with no live chain:
//   · the local devnet (October 2024 OptimismPortal2, FaultDisputeGame keyed by L2 block):
//     fixtures/devnet-export.json, captured by `relay.js --dump` on the devnet;
//   · op-contracts v9.0.0 as the testnet rehearsal deploys it (OptimismPortal2 6.1.0 with its
//     AnchorStateRegistry, SuperPermissionedDisputeGame keyed by L2 TIMESTAMP, resolved at
//     creation, prefixed errors): fixtures/rehearsal-v9-export.json, captured by `relay.js --dump`
//     on the rehearsal chain (testnet/, steps 1–7).
// The chain is replaced by small fakes that answer exactly what the captured runs answered; the
// code under test is relay.js's own (probeGeneration, findGame, prove, finalizeCheck, …) and lib.js.
//
//   scripts/docker-hardhat.sh --only "src test script" -- test test/relay/generations.test.js
const { expect } = require("chai");
const { ethers } = require("ethers");

const L = require("../../script/relay/lib");
const R = require("../../script/relay/relay");
const devnet = require("./fixtures/devnet-export.json");
const v9 = require("./fixtures/rehearsal-v9-export.json");

const portalIface = new ethers.Interface(L.PORTAL_ABI);
const gameIface = new ethers.Interface(L.GAME_ABI);
/// What ethers throws for a reverted eth_call: CALL_EXCEPTION with the revert data.
const reverts = (iface, name, args = []) => Object.assign(new Error(`execution reverted (${name})`), { code: "CALL_EXCEPTION", data: iface ? iface.encodeErrorResult(name, args) : "0x" });
const noSuchFunction = () => Object.assign(new Error("execution reverted"), { code: "CALL_EXCEPTION", data: "0x" });
const fail = (e) => async () => { throw e; };
const big = (x) => BigInt(x);

const exportsOf = (f) => f.withdrawals.filter((w) => w.payload);
const v9Record = exportsOf(v9).find((w) => w.payload.kind === "record");
const v9Bridge = v9.withdrawals.find((w) => w.source === "edsd-bridge");

/// An L2 node that knows the blocks and proofs of the fixture's withdrawals.
/// Blocks the fixture does not hold are answered with made-up roots (the timestamp follows the
/// chain's clock), so a game for such a block never matches and is passed over, as on a node.
function fakeL2(fixture, extraBlocks = {}) {
  const clock = fixture.l2Timing || { genesisTime: "0", blockTime: "2", genesisNumber: "0" };
  const madeUp = (n) => ({
    number: ethers.toQuantity(n), hash: ethers.id(`made-up block ${n}`), stateRoot: ethers.id(`made-up state ${n}`),
    timestamp: ethers.toQuantity(big(clock.genesisTime) + (big(n) - big(clock.genesisNumber)) * big(clock.blockTime)),
  });
  const blocks = new Map();
  const proofs = new Map();
  for (const w of fixture.withdrawals) {
    if (!w.proof) continue;
    const b = w.proof.l2Block;
    blocks.set(Number(b.number), b);
    if (!proofs.has(Number(b.number))) proofs.set(Number(b.number), []);
    proofs.get(Number(b.number)).push(w.proof.getProof);
  }
  for (const [n, b] of Object.entries(extraBlocks)) blocks.set(Number(n), b);
  return {
    send: async (method, params) => {
      const n = Number(params[method === "eth_getProof" ? 2 : 0]);
      if (method === "eth_getBlockByNumber") return blocks.get(n) || madeUp(n);
      if (method === "eth_getProof") {
        if (!proofs.has(n)) return [...proofs.values()][0][0]; // any storage root: the made-up block's root claim cannot match
        // the proof of the slot asked for (any of them when no slot is asked: same storage root)
        const slot = params[1][0];
        const list = proofs.get(n);
        const hit = slot === undefined ? list[0] : list.find((p) => BigInt(p.storageProof[0].key) === BigInt(slot));
        if (!hit) throw new Error(`no proof of slot ${slot} at block ${n} in the fixture`);
        return hit;
      }
      throw new Error(`unexpected L2 call ${method}`);
    },
    getBlock: async (n) => {
      const b = blocks.get(Number(n));
      return b ? { number: Number(b.number), timestamp: Number(b.timestamp), hash: b.hash } : null;
    },
  };
}

/// A dispute game that answers like the real contract: functions it does not have revert.
function fakeGame(spec) {
  const g = {};
  for (const name of ["l2BlockNumber", "l2SequenceNumber", "rootClaim", "status", "maxClockDuration", "claimDataLen", "createdAt"]) {
    g[name] = spec[name] === undefined ? fail(noSuchFunction()) : async () => spec[name];
  }
  g.rootClaimByChainId = spec.rootClaimByChainId === undefined
    ? fail(noSuchFunction())
    : async (chainId) => {
      const v = spec.rootClaimByChainId[String(chainId)];
      if (v === undefined) throw reverts(gameIface, "UnknownChainId");
      return v;
    };
  g.getChallengerDuration = async () => spec.elapsed || 0n;
  g.resolvedSubgames = async () => false;
  g.resolveClaim = Object.assign(async () => { throw new Error("not in these tests"); }, { staticCall: async () => {} });
  g.resolve = async () => { throw new Error("not in these tests"); };
  g.interface = gameIface;
  return g;
}

/// A context in the shape makeContext builds, over fakes.
function ctxOf({ generation, cfg, games, l2, registry = null, portal = {}, o = {} }) {
  const factory = {
    gameCount: async () => BigInt(games.length),
    gameAtIndex: async (i) => {
      const g = games[Number(i)];
      return [big(g.gameType), big(g.createdAt), g.address];
    },
  };
  const byAddress = new Map(games.map((g) => [g.address.toLowerCase(), fakeGame(g)]));
  return {
    o: { poll: 1, gasBuffer: 25, status: false, noWait: true, ...o },
    cfg: { generation, ...cfg },
    factory, registry, l2, signer: null, resolveTxs: [],
    l1: { getBlockNumber: portal.getBlockNumber || (async () => 1) },
    portal: {
      interface: portalIface,
      disputeGameBlacklist: async () => false,
      paused: async () => false,
      ...portal,
    },
    game: (address) => byAddress.get(String(address).toLowerCase()),
  };
}

// ─── The two fixtures ────────────────────────────────────────────────────────
describe("relay generations: the captured runs", function () {
  it("devnet: October 2024 portal, game type 254, output games keyed by L2 block", function () {
    expect(devnet.config.respectedGameType).to.equal("254");
    expect(devnet.config.portalVersion).to.match(/^3\./);
  });

  it("rehearsal: op-contracts v9 — registry generation, super-root game type 5 keyed by L2 timestamp, everything relayed", function () {
    expect(v9.l1ChainId).to.equal("7409");
    expect(v9.l2ChainId).to.equal("7410");
    expect(v9.config.generation).to.equal("registry");
    expect(v9.config.anchorStateRegistry).to.match(/^0x[0-9a-fA-F]{40}$/);
    expect(v9.config.portalVersion).to.equal("6.1.0");
    expect(v9.config.respectedGameType).to.equal("5");
    expect(v9.gameKinds).to.deep.equal({ 5: "super" });
    expect(v9.l2Timing).to.include({ blockTime: "2" });
    for (const w of v9.withdrawals) {
      expect(w.state.relayed, w.label).to.equal(true);
      expect(w.proof.gameKind, w.label).to.equal("super");
      // the game's L2 timestamp is the timestamp of the block its output root is for
      expect(big(w.proof.l2Timestamp)).to.equal(big(w.proof.l2Block.timestamp));
      expect(L.l2BlockAtTimestamp(w.proof.l2Timestamp, v9.l2Timing.genesisTime, v9.l2Timing.blockTime, v9.l2Timing.genesisNumber)).to.equal(big(w.proof.l2BlockNumber));
    }
    expect(v9.verification.ok).to.equal(true);
  });

  it("rehearsal: the per-chain output root of the super game is the output root of that block (keccak of the proof)", function () {
    for (const w of v9.withdrawals) {
      const p = w.proof;
      expect(L.hashOutputRootProof(p.outputRootProof), w.label).to.equal(p.rootClaim);
      expect(p.outputRootProof.latestBlockhash).to.equal(p.l2Block.hash);
      expect(L.verifyStorageProof(p.outputRootProof.messagePasserStorageRoot, w.storageSlot, p.withdrawalProof)).to.equal("0x01");
    }
  });

  it("rehearsal: withdrawal hashes and slots recompute from the captured L2 receipts", function () {
    for (const w of v9.withdrawals) {
      const parsed = L.parseMessagePassed({ logs: w.l2Receipt.logs.map((l) => ({ ...l, index: Number(l.logIndex) })) });
      expect(parsed.map((p) => p.withdrawalHash), w.label).to.include(w.withdrawalHash);
      expect(L.messagePasserStorageSlot(w.withdrawalHash)).to.equal(w.storageSlot);
    }
  });
});

// ─── lib.js: errors, games, bridge messages ──────────────────────────────────
describe("relay generations: lib helpers", function () {
  it("portalErrorName strips the v9 prefix", function () {
    expect(L.portalErrorName("OptimismPortal_Unproven()")).to.equal("Unproven");
    expect(L.portalErrorName("Unproven()")).to.equal("Unproven");
    expect(L.portalErrorName("OptimismPortal: proven withdrawal has not matured yet")).to.equal("OptimismPortal: proven withdrawal has not matured yet");
  });

  it("classifyPortalError: the same condition under both generations' names", function () {
    const table = [
      ["OptimismPortal_ProofNotOldEnough()", "finalize", "maturity"],
      ["OptimismPortal: proven withdrawal has not matured yet", "finalize", "maturity"],
      ["ProposalNotValidated()", "finalize", "game"],
      ["OptimismPortal_InvalidRootClaim()", "finalize", "game"],
      ["OptimismPortal_InvalidProofTimestamp()", "prove", "next-block"],
      ["OptimismPortal_InvalidProofTimestamp()", "finalize", "reprove"],
      ["OptimismPortal: withdrawal timestamp less than dispute game creation timestamp", "finalize", "reprove"],
      ["Blacklisted()", "finalize", "reprove"],
      ["OptimismPortal_ImproperDisputeGame()", "finalize", "reprove"],
      ["OptimismPortal_InvalidDisputeGame()", "prove", "reprove"],
      ["InvalidGameType()", "finalize", "reprove"],
      ["CallPaused()", "finalize", "paused"],
      ["OptimismPortal_CallPaused()", "prove", "paused"],
      ["OptimismPortal_Unproven()", "finalize", "unproven"],
      ["OptimismPortal_AlreadyFinalized()", "finalize", "done"],
      ["AlreadyFinalized()", "finalize", "done"],
      ["revert data 0x12345678", "finalize", "unknown"],
    ];
    for (const [reason, stage, want] of table) expect(L.classifyPortalError(reason, stage), `${reason} @${stage}`).to.equal(want);
  });

  it("the v9 errors decode by name from their selectors (as the rehearsal agent recorded them)", function () {
    expect(portalIface.getError("OptimismPortal_ProofNotOldEnough").selector).to.equal("0xd9bc01be");
    expect(portalIface.getError("OptimismPortal_InvalidProofTimestamp").selector).to.equal("0xb4caa4e5");
    expect(R.revertReason({ data: "0xb4caa4e5" }, portalIface)).to.equal("OptimismPortal_InvalidProofTimestamp()");
  });

  it("gameKindOf: output games answer l2BlockNumber, super games l2SequenceNumber + rootClaimByChainId", function () {
    expect(L.gameKindOf({ l2BlockNumber: 5n, l2SequenceNumber: null, rootClaimByChainId: null })).to.equal("output");
    expect(L.gameKindOf({ l2BlockNumber: 5n, l2SequenceNumber: 5n, rootClaimByChainId: null })).to.equal("output");
    expect(L.gameKindOf({ l2BlockNumber: null, l2SequenceNumber: 9n, rootClaimByChainId: ethers.ZeroHash })).to.equal("super");
    expect(() => L.gameKindOf({ l2BlockNumber: null, l2SequenceNumber: 9n, rootClaimByChainId: null })).to.throw(/does not cover this chain/);
    expect(() => L.gameKindOf({ l2BlockNumber: null, l2SequenceNumber: null, rootClaimByChainId: null })).to.throw(/unknown game interface/);
  });

  it("l2BlockAtTimestamp: (t − genesis) / block time from the genesis block; null before genesis", function () {
    expect(L.l2BlockAtTimestamp(1000, 1000, 2)).to.equal(0n);
    expect(L.l2BlockAtTimestamp(1007, 1000, 2)).to.equal(3n);
    expect(L.l2BlockAtTimestamp(1007, 1000, 2, 100n)).to.equal(103n);
    expect(L.l2BlockAtTimestamp(999, 1000, 2)).to.equal(null);
    expect(() => L.l2BlockAtTimestamp(1, 0, 0)).to.throw(/positive/);
  });

  it("decodeBridgeMessage and describeWithdrawal: the real EDSD withdrawal of the rehearsal is labelled edsd-bridge", function () {
    expect(v9Bridge, "the rehearsal fixture holds an EDSD bridge withdrawal").to.not.equal(undefined);
    const b = L.decodeBridgeMessage(v9Bridge.message);
    expect(b).to.include({ kind: "bridge-erc20" });
    expect(b.l2Token.toLowerCase()).to.equal(v9Bridge.bridge.l2Token.toLowerCase());
    expect(b.amount).to.equal(100_000000n);
    const d = L.describeWithdrawal({ withdrawal: v9Bridge.withdrawal, message: v9Bridge.message, payload: null, bridge: b, known: { edsd: b.l2Token, l1Edsd: b.l1Token } });
    expect(d.source).to.equal("edsd-bridge");
    expect(d.label).to.match(/^bridge withdrawal of 100 USDvf to /);
    // Another L1 token than L1EDSD is called out.
    const wrong = L.describeWithdrawal({ withdrawal: v9Bridge.withdrawal, message: v9Bridge.message, payload: null, bridge: b, known: { edsd: b.l2Token, l1Edsd: ethers.ZeroAddress } });
    expect(wrong.label).to.match(/is NOT L1EDSD/);
    // Unknown token: plain "bridge".
    expect(L.describeWithdrawal({ withdrawal: v9Bridge.withdrawal, message: v9Bridge.message, payload: null, bridge: b }).source).to.equal("bridge");
  });

  it("decodeBridgeMessage: an L2EDM burn report and ETH; non-bridge messages give null", function () {
    const ledger = "0x" + "11".repeat(20), l2Edm = "0x" + "22".repeat(20);
    const report = { sender: l2Edm, target: ledger, message: L.burnLedgerInterface.encodeFunctionData("receiveTotalBurned", [ethers.parseUnits("4000", 18)]) };
    const b = L.decodeBridgeMessage(report);
    expect(b).to.deep.include({ kind: "burn-report", ledger, totalBurned: ethers.parseUnits("4000", 18) });
    expect(L.describeWithdrawal({ withdrawal: {}, message: report, payload: null, bridge: b })).to.deep.equal({ source: "edm-burn", label: "EDM burn report: 4000 EDM burned on L2 in total" });
    const eth = { sender: L.L2_STANDARD_BRIDGE, target: "0x" + "33".repeat(20), message: L.l1BridgeInterface.encodeFunctionData("finalizeBridgeETH", [ledger, ledger, 10n ** 18n, "0x"]) };
    expect(L.describeWithdrawal({ withdrawal: {}, message: eth, payload: null, bridge: L.decodeBridgeMessage(eth) }).label).to.match(/1 ETH/);
    expect(L.decodeBridgeMessage({ sender: L.L2_STANDARD_BRIDGE, target: ledger, message: "0x12345678" })).to.equal(null);
    expect(L.decodeBridgeMessage(v9Record.message)).to.equal(null);
    expect(L.decodeBridgeMessage(null)).to.equal(null);
  });

  it("formatUnits: exact, no trailing zeros", function () {
    expect(L.formatUnits(100_000000n, 6)).to.equal("100");
    expect(L.formatUnits(1_500000n, 6)).to.equal("1.5");
    expect(L.formatUnits(1n, 18)).to.equal("0.000000000000000001");
  });
});

// ─── relay.js: --all-pending sources and options ─────────────────────────────
describe("relay generations: --all-pending sources", function () {
  const exporter = "0x" + "aa".repeat(20), edsd = "0x" + "bb".repeat(20), l2Edm = "0x" + "cc".repeat(20);
  it("one filter per source whose address is known, each labelled; the others are skipped with a reason", function () {
    const all = R.pendingSources({ exporter, edsd, l2Edm });
    expect(all.filters.map((f) => f.source)).to.deep.equal(["export", "edsd-bridge", "edm-burn"]);
    expect(all.skipped).to.deep.equal([]);
    const bridge = all.filters[1];
    expect(bridge.address).to.equal(L.L2_STANDARD_BRIDGE);
    expect(bridge.topics[0]).to.equal(L.l2BridgeInterface.getEvent("ERC20BridgeInitiated").topicHash);
    expect(bridge.topics[1]).to.equal(ethers.zeroPadValue(edsd, 32)); // localToken = EDSD only
    expect(all.filters[2].topics[0]).to.equal(L.l2EdmInterface.getEvent("BurnReported").topicHash);
    const some = R.pendingSources({ exporter });
    expect(some.filters.map((f) => f.source)).to.deep.equal(["export"]);
    expect(some.skipped.map((s) => s.source)).to.deep.equal(["edsd-bridge", "edm-burn"]);
    expect(R.pendingSources({ sources: ["edm-burn"], l2Edm }).filters).to.have.length(1);
  });

  it("USDvf closed loop (D-30): edsd-bridge is skipped as closed — not an error, also when named — while the other sources scan", function () {
    const closed = R.pendingSources({ exporter, edsd, l2Edm, edsdClosed: true });
    expect(closed.filters.map((f) => f.source)).to.deep.equal(["export", "edm-burn"]);
    expect(closed.skipped).to.have.length(1);
    expect(closed.skipped[0]).to.include({ source: "edsd-bridge", closed: true });
    expect(closed.skipped[0].why).to.match(/EDSD.transfersOpen\(\) is false, decision D-30/);
    // open, or unknown (an EDSD from before D-30): scanned as before
    for (const edsdClosed of [false, null]) expect(R.pendingSources({ edsd, edsdClosed }).filters.map((f) => f.source)).to.deep.equal(["edsd-bridge"]);
  });

  it("USDvf closed loop: knownTokens reads EDSD.transfersOpen() on L2 and tolerates L1EDSD null in the bridge section; collectTxHashes passes over a closed edsd-bridge even when named", async function () {
    const sel = (sig) => ethers.id(sig).slice(0, 10);
    const coder = ethers.AbiCoder.defaultAbiCoder();
    /// An L2 that answers transfersOpen() with `open` (or reverts for an EDSD from before D-30) and reverts everything else.
    const l2 = (open) => ({
      provider: null,
      call: async (tx) => {
        if (tx.data.startsWith(sel("transfersOpen()")) && open !== undefined) return coder.encode(["bool"], [open]);
        throw noSuchFunction();
      },
    });
    const dep = {
      contracts: { EDSD: edsd, EDM: l2Edm },
      bridge: { L1EDSD: null, edsd: null, L2EDM: null, L1EDMBurnLedger: null, edm: null },
    };
    const closed = await R.knownTokens({}, dep, l2(false));
    expect(closed).to.include({ edsd, l1Edsd: null, edsdClosed: true });
    expect((await R.knownTokens({}, dep, l2(true))).edsdClosed).to.equal(false);
    expect((await R.knownTokens({}, dep, l2(undefined))).edsdClosed).to.equal(null);
    expect((await R.knownTokens({}, { contracts: {} }, l2(false))).edsdClosed).to.equal(null); // no EDSD address: nothing read

    const logs = [];
    const realLog = console.log;
    console.log = (...a) => logs.push(a.join(" "));
    try {
      const ctx = {
        o: { txs: [], allPending: true, sources: ["edsd-bridge"] }, known: closed, exporter: null, deployment: { json: null },
        l2: { getBlockNumber: async () => 10, getLogs: async () => { throw new Error("must not scan"); } },
      };
      expect(await R.collectTxHashes(ctx)).to.deep.equal([]);
      ctx.o.sources = null;
      ctx.exporter = { getAddress: async () => exporter };
      let scanned = 0;
      ctx.l2.getLogs = async (filter) => { scanned++; expect(filter.address).to.equal(exporter); return []; };
      expect(await R.collectTxHashes(ctx)).to.deep.equal([]);
      expect(scanned).to.equal(1);
    } finally {
      console.log = realLog;
    }
    expect(logs.join("\n")).to.match(/source edsd-bridge: skipped — USDvf is closed/);
  });

  it("the rehearsal's EDSD withdrawal matches the edsd-bridge filter", function () {
    const f = R.pendingSources({ edsd: v9Bridge.bridge.l2Token }).filters[0];
    const log = v9Bridge.l2Receipt.logs.find((l) => l.address.toLowerCase() === f.address.toLowerCase() && l.topics[0] === f.topics[0]);
    expect(log, "ERC20BridgeInitiated in the receipt").to.not.equal(undefined);
    expect(log.topics[1].toLowerCase()).to.equal(f.topics[1].toLowerCase());
  });

  it("options: --sources, --rollup-config and the bridge addresses", function () {
    const o = R.parseArgs(["--all-pending", "--sources", "export,edsd-bridge", "--rollup-config", "/x/rollup.json", "--edsd", edsd, "--l2-edm", l2Edm]);
    expect(o).to.deep.include({ allPending: true, sources: ["export", "edsd-bridge"], rollupConfig: "/x/rollup.json", edsd, l2Edm });
    expect(() => R.parseArgs(["--sources", "export,nope"])).to.throw(/unknown source: nope/);
    expect(() => R.parseArgs(["--edsd", "0x1234"])).to.throw(/not an address/);
  });
});

// ─── relay.js: which generation, which game ──────────────────────────────────
describe("relay generations: probing the L1 contracts", function () {
  it("a portal without anchorStateRegistry() is the October 2024 generation", async function () {
    const portal = { anchorStateRegistry: fail(noSuchFunction()) };
    expect(await R.probeGeneration(portal, null)).to.deep.equal({ generation: "portal", registry: null, registryAddr: null });
  });

  it("a portal that names a working AnchorStateRegistry is the v9 generation (decided by calling it)", async function () {
    const registryAddr = v9.config.anchorStateRegistry;
    const asked = [];
    const working = (address) => {
      asked.push(address);
      return { respectedGameType: async () => 5n, retirementTimestamp: async () => big(v9.config.respectedGameTypeUpdatedAt) };
    };
    const got = await R.probeGeneration({ anchorStateRegistry: async () => registryAddr }, null, working);
    expect(got.generation).to.equal("registry");
    expect(got.registryAddr).to.equal(registryAddr);
    expect(asked).to.deep.equal([registryAddr]);
    // An address that is not such a registry (its getters revert): the portal stays the authority.
    const broken = () => ({ respectedGameType: fail(noSuchFunction()), retirementTimestamp: fail(noSuchFunction()) });
    expect((await R.probeGeneration({ anchorStateRegistry: async () => registryAddr }, null, broken)).generation).to.equal("portal");
    // A zero address: no registry, nothing asked.
    expect((await R.probeGeneration({ anchorStateRegistry: async () => ethers.ZeroAddress }, null, working)).generation).to.equal("portal");
    expect(asked).to.have.length(1);
  });
});

/// The games of the devnet run: index 18 covers the withdrawals; the ones before cover earlier blocks.
function devnetGames({ blacklisted = [] } = {}) {
  const p = exportsOf(devnet)[0].proof;
  const games = [];
  for (let i = 0; i <= 20; i++) {
    const n = big(p.l2BlockNumber) - big(18 - i) * 10n;
    games.push({
      address: ethers.getAddress(ethers.toBeHex(0x1000 + i, 20)), gameType: 254, createdAt: 100 + i,
      l2BlockNumber: n, rootClaim: i === 18 ? p.rootClaim : ethers.id(`other root ${i}`), status: 0n,
    });
  }
  const ctx = ctxOf({
    generation: "portal", games, l2: fakeL2(devnet),
    cfg: { l2ChainId: 741n, respectedGameType: 254n, respectedGameTypeUpdatedAt: 1n },
    portal: { disputeGameBlacklist: async (a) => blacklisted.includes(a) },
  });
  return { ctx, games, p };
}

/// The super games of the rehearsal run: the captured one, and its neighbours (earlier timestamps,
/// a game of other chains only, a game with a wrong root, a later one).
function v9Games({ improper = [] } = {}) {
  const p = v9Record.proof;
  const t = v9.l2Timing;
  const ts = big(p.l2Timestamp);
  const chain = v9.l2ChainId;
  const mk = (i, over) => ({
    address: ethers.getAddress(ethers.toBeHex(0x5000 + i, 20)), gameType: 5, createdAt: 1000 + i, status: 2n,
    l2SequenceNumber: ts, rootClaim: ethers.id(`super root ${i}`), rootClaimByChainId: { [chain]: p.rootClaim }, ...over,
  });
  const games = [
    mk(0, { l2SequenceNumber: ts - 60n, rootClaimByChainId: { [chain]: ethers.id("old") } }),
    mk(1, { l2SequenceNumber: ts - 30n, rootClaimByChainId: { [chain]: ethers.id("old2") } }),
    mk(2, { rootClaimByChainId: { 999: ethers.id("another chain") } }), // covers other chains only
    mk(3, { rootClaimByChainId: { [chain]: ethers.id("a wrong output root") } }), // wrong proposal
    mk(4, {}), // the right one
    mk(5, { l2SequenceNumber: ts + 30n, rootClaimByChainId: { [chain]: ethers.id("later") } }),
  ];
  const registry = {
    isGameRespected: async () => true,
    isGameProper: async (a) => !improper.includes(a),
    isGameBlacklisted: async (a) => improper.includes(a),
    isGameRetired: async () => false,
  };
  const ctx = ctxOf({
    generation: "registry", games, registry,
    l2: fakeL2(v9, {
      0: { number: "0x0", timestamp: ethers.toQuantity(big(t.genesisTime)), hash: ethers.ZeroHash, stateRoot: ethers.ZeroHash },
      1: { number: "0x1", timestamp: ethers.toQuantity(big(t.genesisTime) + big(t.blockTime)), hash: ethers.ZeroHash, stateRoot: ethers.ZeroHash },
    }),
    cfg: { l2ChainId: big(chain), respectedGameType: 5n, respectedGameTypeUpdatedAt: big(v9.config.respectedGameTypeUpdatedAt) },
  });
  return { ctx, games, p };
}

describe("relay generations: finding the dispute game", function () {
  it("devnet (output games): bisects by L2 block and takes the game whose root claim the L2 node confirms", async function () {
    const { ctx, p } = devnetGames();
    const g = await R.findGame(ctx, Number(p.l2Block.number));
    expect(g.index).to.equal(18);
    expect(g.kind).to.equal("output");
    expect(g.rootClaim).to.equal(p.rootClaim);
  });

  it("devnet: a blacklisted game is passed over", async function () {
    const { ctx, games, p } = devnetGames();
    const again = devnetGames({ blacklisted: [games[18].address] });
    expect(await R.findGame(again.ctx, Number(p.l2Block.number))).to.equal(null); // 19 and 20 claim other roots
    expect((await R.findGame(ctx, Number(p.l2Block.number))).index).to.equal(18);
  });

  it("v9 (super games): maps the L2 timestamp to the block, skips other chains' and wrong games, compares rootClaimByChainId", async function () {
    const { ctx, p } = v9Games();
    const g = await R.findGame(ctx, Number(p.l2Block.number));
    expect(g.index).to.equal(4);
    expect(g.kind).to.equal("super");
    expect(g.l2Timestamp).to.equal(big(p.l2Timestamp));
    expect(g.l2BlockNumber).to.equal(big(p.l2BlockNumber));
    expect(g.rootClaim).to.equal(p.rootClaim);
    expect(ctx.gameKinds.get("5")).to.equal("super");
    expect(ctx.l2Timing).to.include({ source: "L2 blocks 0 and 1" });
  });

  it("v9: a game the AnchorStateRegistry does not hold proper is passed over", async function () {
    const { games, p } = v9Games();
    const { ctx } = v9Games({ improper: [games[4].address] });
    expect(await R.findGame(ctx, Number(p.l2Block.number))).to.equal(null);
  });

  it("v9: with a wrong genesis time the mapped block's own timestamp does not match: no game is accepted", async function () {
    const { ctx, p } = v9Games();
    // One block time off: every super game maps to the block before its timestamp.
    ctx.l2Timing = { genesisTime: big(v9.l2Timing.genesisTime) + 2n, blockTime: 2n, genesisNumber: 0n, source: "test" };
    expect(await R.findGame(ctx, Number(p.l2Block.number) - 1)).to.equal(null);
  });

  it("gameView of an output game and of a super game", async function () {
    const d = devnetGames();
    const vd = await R.gameView(d.ctx, 254, d.games[18].address);
    expect(vd).to.deep.include({ kind: "output", l2BlockNumber: big(d.p.l2BlockNumber), rootClaim: d.p.rootClaim });
    const s = v9Games();
    const vs = await R.gameView(s.ctx, 5, s.games[4].address, { withRoot: false });
    expect(vs).to.deep.include({ kind: "super", l2BlockNumber: big(s.p.l2BlockNumber), rootClaim: null });
  });
});

// ─── relay.js: prove ─────────────────────────────────────────────────────────
describe("relay generations: prove", function () {
  function proveCtx(fixture, w, staticErrors) {
    let block = 100;
    const sent = [];
    const proveFn = async (...args) => {
      sent.push(args);
      return { wait: async () => ({ hash: ethers.id("prove tx"), gasUsed: 276_363n, blockNumber: block }) };
    };
    proveFn.staticCall = async () => {
      const e = staticErrors.shift();
      if (e) throw e;
    };
    const ctx = ctxOf({
      generation: fixture === v9 ? "registry" : "portal", games: [], l2: fakeL2(fixture), cfg: {},
      portal: { proveWithdrawalTransaction: proveFn, getBlockNumber: async () => block++ },
    });
    const item = {
      label: w.label, withdrawal: { ...w.withdrawal, nonce: big(w.withdrawal.nonce), value: big(w.withdrawal.value), gasLimit: big(w.withdrawal.gasLimit) },
      withdrawalHash: w.withdrawalHash, storageSlot: w.storageSlot, txs: {},
    };
    const g = {
      index: w.proof.disputeGameIndex, address: w.proof.disputeGame, gameType: w.proof.gameType, kind: w.proof.gameKind,
      l2Timestamp: w.proof.l2Timestamp, l2BlockNumber: big(w.proof.l2BlockNumber), rootClaim: w.proof.rootClaim, createdAt: w.proof.gameCreatedAt,
    };
    return { ctx, item, g, sent };
  }

  it("v9: OptimismPortal_InvalidProofTimestamp right after the proposal → waits one L1 block and proves", async function () {
    const { ctx, item, g, sent } = proveCtx(v9, v9Record, [reverts(portalIface, "OptimismPortal_InvalidProofTimestamp")]);
    await R.prove(ctx, item, g);
    expect(sent).to.have.length(1);
    const [withdrawal, gameIndex, outputRootProof, withdrawalProof] = sent[0];
    expect(withdrawal.nonce).to.equal(big(v9Record.withdrawal.nonce));
    expect(String(gameIndex)).to.equal(String(v9Record.proof.disputeGameIndex));
    expect(L.hashOutputRootProof(outputRootProof)).to.equal(v9Record.proof.rootClaim);
    expect(withdrawalProof).to.deep.equal(v9Record.proof.withdrawalProof);
    expect(item.txs.prove.gasUsed).to.equal(276_363n);
  });

  it("v9: any other prove error is reported by name, nothing is sent", async function () {
    const { ctx, item, g, sent } = proveCtx(v9, v9Record, [reverts(portalIface, "OptimismPortal_InvalidDisputeGame")]);
    let error = null;
    try {
      await R.prove(ctx, item, g);
    } catch (e) {
      error = e;
    }
    expect(error.message).to.equal("proveWithdrawalTransaction would revert: OptimismPortal_InvalidDisputeGame()");
    expect(sent).to.have.length(0);
  });

  it("devnet: the proof of the captured run is rebuilt and sent as it was", async function () {
    const w = exportsOf(devnet)[0];
    const { ctx, item, g, sent } = proveCtx(devnet, w, []);
    g.kind = "output";
    await R.prove(ctx, item, g);
    expect(L.hashOutputRootProof(sent[0][2])).to.equal(w.proof.rootClaim);
  });

  it("a game whose root claim is not the L2 node's output root is refused before anything is sent", async function () {
    const { ctx, item, g, sent } = proveCtx(v9, v9Record, []);
    g.rootClaim = ethers.id("not this root");
    let error = null;
    try {
      await R.prove(ctx, item, g);
    } catch (e) {
      error = e;
    }
    expect(error.message).to.match(/is not the output root/);
    expect(sent).to.have.length(0);
  });
});

// ─── relay.js: what stands between a proof and its finalization ──────────────
describe("relay generations: finalizeCheck", function () {
  const GAME = "0x" + "9a".repeat(20);
  function check({ generation, blocker, game = {}, registry = {}, paused = false, status = false }) {
    const games = [{ address: GAME, gameType: generation === "registry" ? 5 : 254, createdAt: 1, ...game }];
    const reg = generation === "registry"
      ? { isGameBlacklisted: async () => Boolean(registry.blacklisted), isGameRetired: async () => Boolean(registry.retired) }
      : null;
    const ctx = ctxOf({
      generation, games, registry: reg, l2: null, o: { status },
      cfg: { proofMaturityDelaySeconds: 12n, disputeGameFinalityDelaySeconds: 6n },
      portal: {
        checkWithdrawal: blocker ? fail(blocker) : async () => {},
        paused: async () => paused,
        disputeGameBlacklist: async () => Boolean(registry.blacklisted),
      },
    });
    const item = { withdrawalHash: ethers.ZeroHash, state: { proven: { submitter: "0x" + "01".repeat(20), game: GAME } } };
    return R.finalizeCheck(ctx, item);
  }
  const v9err = (name) => reverts(portalIface, name);
  const strErr = (s) => Object.assign(new Error(s), { code: "CALL_EXCEPTION", data: portalIface.encodeErrorResult("Error", [s]) });

  it("ready when checkWithdrawal passes", async function () {
    expect(await check({ generation: "registry", blocker: null })).to.deep.equal({ kind: "ready" });
  });

  it("v9: proof too young → wait; already finalized → done", async function () {
    expect((await check({ generation: "registry", blocker: v9err("OptimismPortal_ProofNotOldEnough") })).kind).to.equal("wait");
    expect((await check({ generation: "registry", blocker: v9err("OptimismPortal_AlreadyFinalized") })).kind).to.equal("done");
  });

  it("v9: InvalidRootClaim on a super game resolved at creation → waiting for the finality delay", async function () {
    const c = await check({ generation: "registry", blocker: v9err("OptimismPortal_InvalidRootClaim"), game: { status: 2n } });
    expect(c.kind).to.equal("wait");
    expect(c.blocker).to.match(/finality delay \(6 s\)/);
  });

  it("v9: … but a blacklisted or retired game means proving again", async function () {
    const b = await check({ generation: "registry", blocker: v9err("OptimismPortal_InvalidRootClaim"), game: { status: 2n }, registry: { blacklisted: true } });
    expect(b).to.deep.include({ kind: "reprove" });
    expect(b.blocker).to.match(/blacklisted/);
    const r = await check({ generation: "registry", blocker: v9err("OptimismPortal_InvalidRootClaim"), game: { status: 2n }, registry: { retired: true } });
    expect(r.blocker).to.match(/retired/);
    expect((await check({ generation: "registry", blocker: v9err("OptimismPortal_InvalidRootClaim"), game: { status: 1n } })).kind).to.equal("reprove");
  });

  it("v9: ImproperDisputeGame → prove again, unless the system is paused (then every game is improper: wait)", async function () {
    expect((await check({ generation: "registry", blocker: v9err("OptimismPortal_ImproperDisputeGame") })).kind).to.equal("reprove");
    const p = await check({ generation: "registry", blocker: v9err("OptimismPortal_ImproperDisputeGame"), paused: true });
    expect(p.kind).to.equal("wait");
    expect(p.blocker).to.match(/paused/);
  });

  it("devnet: a require string about maturity → wait; ProposalNotValidated with a running clock → wait with seconds", async function () {
    expect((await check({ generation: "portal", blocker: strErr("OptimismPortal: proven withdrawal has not matured yet") })).kind).to.equal("wait");
    const c = await check({
      generation: "portal", blocker: Object.assign(new Error("x"), { code: "CALL_EXCEPTION", data: ethers.id("ProposalNotValidated()").slice(0, 10) }),
      game: { status: 0n, claimDataLen: 1n, maxClockDuration: 302400n, elapsed: 2400n },
    });
    expect(c).to.deep.include({ kind: "wait", waitSeconds: 300000 });
  });

  it("devnet: ProposalNotValidated with the clock run out → `resolve` (read-only mode sends nothing)", async function () {
    const c = await check({
      generation: "portal", status: true, blocker: Object.assign(new Error("x"), { code: "CALL_EXCEPTION", data: ethers.id("ProposalNotValidated()").slice(0, 10) }),
      game: { status: 0n, claimDataLen: 1n, maxClockDuration: 0n, elapsed: 0n },
    });
    expect(c.kind).to.equal("resolve");
  });

  it("devnet: Blacklisted → prove again", async function () {
    const c = await check({ generation: "portal", blocker: Object.assign(new Error("x"), { code: "CALL_EXCEPTION", data: ethers.id("Blacklisted()").slice(0, 10) }) });
    expect(c.kind).to.equal("reprove");
  });
});
