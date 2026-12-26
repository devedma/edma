// Unit tests of the pure parts of the revocation keeper (script/keeper/lib.js, relay-bridge.js,
// and the state → plan mapping of transport-op.js with the relayer's functions stubbed).
// No chain is needed.
//
//   scripts/docker-hardhat.sh --only "src test script" -- test test/keeper/keeper.lib.test.js
const { expect } = require("chai");
const fs = require("fs");
const os = require("os");
const path = require("path");

const K = require("../../script/keeper/lib");
const { loadRelay, NEEDED } = require("../../script/keeper/relay-bridge");
const { OpStackTransport } = require("../../script/keeper/transport-op");
const { acquireLock } = require("../../script/keeper/keeper");

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "keeper-lib-"));
const ID = (n) => "0x" + String(n).padStart(64, "0");

describe("keeper lib: amounts", function () {
  it("parses and formats decimals exactly", function () {
    expect(K.parseUnits("1", 18)).to.equal(10n ** 18n);
    expect(K.parseUnits("0.5", 18)).to.equal(5n * 10n ** 17n);
    expect(K.parseUnits("100", 9)).to.equal(100_000_000_000n);
    expect(K.parseUnits("0.000000001", 9)).to.equal(1n);
    expect(K.parseUnits("0", 18)).to.equal(0n);
    expect(K.formatUnits(1500000000000000000n, 18)).to.equal("1.5");
    expect(K.formatUnits(1n, 18)).to.equal("0.000000000000000001");
    expect(K.formatUnits(0n, 18)).to.equal("0");
    expect(K.formatUnits("1000000007", 9)).to.equal("1.000000007");
    for (const v of ["0.1", "123.456", "7"]) expect(K.formatUnits(K.parseUnits(v, 18), 18)).to.equal(v);
  });

  it("rejects what is not a plain decimal, and too many decimals", function () {
    for (const bad of ["", "abc", "-1", "1e9", "1.", ".5", "1,5"]) expect(() => K.parseUnits(bad, 18), bad).to.throw(/not a decimal/);
    expect(() => K.parseUnits("0.0000000001", 9)).to.throw(/too many decimals/);
  });
});

describe("keeper lib: configuration", function () {
  it("has safe defaults: safety level `safe`, rails on, HTTP on localhost", function () {
    const c = K.loadConfig({});
    expect(c.safety).to.equal("safe");
    expect(c.safetyLevel).to.deep.equal({ tag: "safe", confirmations: 0 });
    expect(c.limits.l1.maxGasPriceWei).to.equal(100n * 10n ** 9n);
    expect(c.limits.l1.maxSpendPerDayWei).to.equal(10n ** 18n); // 1.0 ETH since the Amsterdam re-sizing (was 0.5)
    expect(c.limits.l1.minBalanceWei).to.equal(4n * 10n ** 17n); // 0.4 ETH (was 0.2)
    expect(c.limits.l2.maxSpendPerDayWei).to.equal(5n * 10n ** 16n);
    expect(c.httpHost).to.equal("127.0.0.1");
    expect(c.once).to.equal(false);
    expect(c.statusFile).to.equal("/state/keeper-status.json");
  });

  it("orders the sources: defaults, then the JSON file, then the environment, then the command line", function () {
    const readFile = () => JSON.stringify({ pollSeconds: 30, safety: "finalized", maxL1GasPriceGwei: "20", httpPort: 1 });
    const fromFile = K.loadConfig({ env: { EDMA_KEEPER_CONFIG: "/c.json" }, readFile });
    expect([fromFile.pollSeconds, fromFile.safety, fromFile.httpPort]).to.deep.equal([30, "finalized", 1]);
    expect(fromFile.limits.l1.maxGasPriceWei).to.equal(20n * 10n ** 9n);
    const withEnv = K.loadConfig({ env: { EDMA_KEEPER_CONFIG: "/c.json", EDMA_KEEPER_POLL_SECONDS: "9", EDMA_KEEPER_SAFETY: "12" }, readFile });
    expect(withEnv.pollSeconds).to.equal(9);
    expect(withEnv.safetyLevel).to.deep.equal({ tag: null, confirmations: 12 });
    const withCli = K.loadConfig({
      env: { EDMA_KEEPER_CONFIG: "/c.json", EDMA_KEEPER_SAFETY: "12" }, readFile,
      argv: ["--once", "--sweep", "--safety", "latest", "--state", "/x/s.json", "--http-port", "0"],
    });
    expect([withCli.once, withCli.sweepNow, withCli.safety, withCli.stateFile, withCli.httpPort]).to.deep.equal([true, true, "latest", "/x/s.json", 0]);
    expect(withCli.statusFile).to.equal("/x/keeper-status.json");
  });

  it("refuses secrets and unknown keys in the config file, unknown arguments and bad values", function () {
    expect(() => K.loadConfig({ env: { EDMA_KEEPER_CONFIG: "/c" }, readFile: () => '{"privateKey":"0x01"}' })).to.throw(/must not contain secrets/);
    expect(() => K.loadConfig({ env: { EDMA_KEEPER_CONFIG: "/c" }, readFile: () => '{"mnemonic":"a b"}' })).to.throw(/must not contain secrets/);
    expect(() => K.loadConfig({ env: { EDMA_KEEPER_CONFIG: "/c" }, readFile: () => '{"polSeconds":1}' })).to.throw(/unknown key/);
    expect(() => K.loadConfig({ argv: ["--frobnicate"] })).to.throw(/unknown argument/);
    expect(() => K.loadConfig({ argv: ["--state"] })).to.throw(/needs a value/);
    expect(() => K.loadConfig({ env: { EDMA_KEEPER_POLL_SECONDS: "0" } })).to.throw(/pollSeconds/);
    expect(() => K.loadConfig({ env: { EDMA_KEEPER_POLL_SECONDS: "1.5" } })).to.throw(/non-negative integer/);
    expect(() => K.loadConfig({ env: { EDMA_KEEPER_SAFETY: "unsafe" } })).to.throw(/safety must be/);
    expect(() => K.loadConfig({ env: { EDMA_KEEPER_MAX_L1_GAS_PRICE_GWEI: "fast" } })).to.throw(/not a decimal/);
    expect(() => K.loadConfig({ env: { EDMA_KEEPER_RESOLVE_GAMES: "maybe" } })).to.throw(/not a boolean/);
  });

  it("urgent rails: defaults sized for Amsterdam, never below the ordinary rails, off with them, validated when given", function () {
    const gwei = (n) => BigInt(n) * 10n ** 9n;
    const ether = (s) => K.parseUnits(s, 18);
    const d = K.loadConfig({});
    expect(d.limits.l1).to.deep.include({
      urgentMaxGasPriceWei: gwei(500), urgentMaxSpendPerDayWei: ether("5"), urgentReserveGas: 1_100_000n,
    });
    expect(d.limits.l2).to.deep.include({ urgentMaxGasPriceWei: gwei(100), urgentMaxSpendPerDayWei: ether("0.5"), urgentReserveGas: 250_000n });
    expect([d.maxL1UrgentGasPriceGwei, d.maxL1UrgentSpendPerDayEth]).to.deep.equal(["500", "5"]); // resolved, printable
    // An ordinary rail raised above the built-in urgent default lifts the urgent one with it…
    const high = K.loadConfig({ env: { EDMA_KEEPER_MAX_L1_GAS_PRICE_GWEI: "800", EDMA_KEEPER_MAX_L1_SPEND_PER_DAY_ETH: "7" } });
    expect(high.limits.l1.urgentMaxGasPriceWei).to.equal(gwei(800));
    expect(high.limits.l1.urgentMaxSpendPerDayWei).to.equal(ether("7"));
    // …and an ordinary rail switched off switches the urgent one off.
    const off = K.loadConfig({ env: { EDMA_KEEPER_MAX_L1_GAS_PRICE_GWEI: "0", EDMA_KEEPER_MAX_L1_SPEND_PER_DAY_ETH: "0" } });
    expect([off.limits.l1.urgentMaxGasPriceWei, off.limits.l1.urgentMaxSpendPerDayWei]).to.deep.equal([0n, 0n]);
    // Explicit values, from the environment and from the file.
    const set = K.loadConfig({
      env: { EDMA_KEEPER_MAX_L1_URGENT_GAS_PRICE_GWEI: "250", EDMA_KEEPER_MAX_L1_URGENT_SPEND_PER_DAY_ETH: "2.5", EDMA_KEEPER_L1_URGENT_RESERVE_GAS: "0", EDMA_KEEPER_CONFIG: "/c" },
      readFile: () => JSON.stringify({ maxL2UrgentGasPriceGwei: "20", maxL2UrgentSpendPerDayEth: "0.1", l2UrgentReserveGas: 300000 }),
    });
    expect(set.limits.l1).to.deep.include({ urgentMaxGasPriceWei: gwei(250), urgentMaxSpendPerDayWei: ether("2.5"), urgentReserveGas: 0n });
    expect(set.limits.l2).to.deep.include({ urgentMaxGasPriceWei: gwei(20), urgentMaxSpendPerDayWei: ether("0.1"), urgentReserveGas: 300_000n });
    expect(K.loadConfig({ env: { EDMA_KEEPER_MAX_L1_URGENT_SPEND_PER_DAY_ETH: "0" } }).limits.l1.urgentMaxSpendPerDayWei).to.equal(0n); // 0 = off
    // Never tighter than the ordinary rail; never on while the ordinary rail is off; numbers only.
    expect(() => K.loadConfig({ env: { EDMA_KEEPER_MAX_L1_URGENT_GAS_PRICE_GWEI: "50" } })).to.throw(/maxL1UrgentGasPriceGwei \(50\) must be 0 \(off\) or at least maxL1GasPriceGwei \(100\)/);
    expect(() => K.loadConfig({ env: { EDMA_KEEPER_MAX_L1_URGENT_SPEND_PER_DAY_ETH: "0.5" } })).to.throw(/at least maxL1SpendPerDayEth/);
    expect(() => K.loadConfig({ env: { EDMA_KEEPER_MAX_L2_URGENT_SPEND_PER_DAY_ETH: "0.01" } })).to.throw(/maxL2UrgentSpendPerDayEth/);
    expect(() => K.loadConfig({ env: { EDMA_KEEPER_MAX_L1_SPEND_PER_DAY_ETH: "0", EDMA_KEEPER_MAX_L1_URGENT_SPEND_PER_DAY_ETH: "5" } })).to.throw(/must be 0 \(off\) while maxL1SpendPerDayEth is 0/);
    expect(() => K.loadConfig({ env: { EDMA_KEEPER_MAX_L1_URGENT_GAS_PRICE_GWEI: "lots" } })).to.throw(/not a decimal/);
    expect(() => K.loadConfig({ env: { EDMA_KEEPER_L1_URGENT_RESERVE_GAS: "-1" } })).to.throw(/l1UrgentReserveGas must be a non-negative integer/);
    expect(() => K.loadConfig({ env: { EDMA_KEEPER_L2_URGENT_RESERVE_GAS: "1.5" } })).to.throw(/l2UrgentReserveGas must be a non-negative integer/);
  });

  it("no configuration key is a secret, and the printable configuration carries no credentials", function () {
    for (const key of [...Object.keys(K.DEFAULTS), ...Object.keys(K.ENV)]) {
      if (K.SECRET_ENV.includes(key)) throw new Error(`${key} is a secret and a config key`);
    }
    for (const name of K.SECRET_ENV) expect(K.ENV[name], name).to.equal(undefined);
    const c = K.loadConfig({ env: { EDMA_L1_RPC_URL: "https://user:s3cret@rpc.example.org/v2/API-KEY-123?x=1", EDMA_L2_RPC_URL: "http://l2:8545" } });
    const pub = JSON.stringify(K.publicConfig(c));
    expect(pub).to.not.include("s3cret").and.to.not.include("API-KEY-123");
    expect(K.publicConfig(c).l1Rpc).to.equal("https://rpc.example.org");
    expect(K.publicConfig(c).l2Rpc).to.equal("http://l2:8545");
    expect(K.redactUrl("not a url")).to.equal("[unparseable url]");
  });

  it("safeError keeps the first line and blanks out keys and RPC URLs", function () {
    const key = "0x" + "ab".repeat(32);
    const url = "https://rpc.example.org/v2/API-KEY-123";
    const e = new Error(`could not reach ${url} with key ${key} (raw ${"ab".repeat(32)})\n    at stack line`);
    const s = K.safeError(e, [key, url]);
    expect(s).to.not.include("API-KEY-123").and.to.not.include("abab");
    expect(s).to.not.include("stack line");
    expect(s).to.include("[redacted]");
    expect(K.safeError(new Error("fetch https://u:p@host/x failed"))).to.equal("fetch https://[redacted]@host/x failed");
    expect(K.safeError({ shortMessage: "short", message: "long" })).to.equal("short");
    expect(K.safeError("x".repeat(600)).length).to.equal(501);
  });
});

describe("keeper lib: persisted state", function () {
  const identity = { l1ChainId: "900", l2ChainId: "741", exporter: "0xAa", gate: "0xBb", mirror: "0xCc" };

  it("round-trips through the file, atomically (no temporary file is left)", function () {
    const dir = tmp();
    const file = path.join(dir, "sub", "state.json");
    expect(K.loadState(file)).to.equal(null);
    const s = K.emptyState(identity);
    s.checkpoint = { block: 7, hash: ID(7) };
    s.messages[K.messageKey(ID(1), 2n)] = K.newMessage({ recordId: ID(1), nonce: 2n, kind: "status", status: 2, sender: "0x1", own: true, l2TxHash: ID(9), l2Block: 5, l2BlockHash: ID(5) });
    K.saveState(file, s);
    expect(fs.readdirSync(path.dirname(file))).to.deep.equal(["state.json"]);
    expect(K.loadState(file)).to.deep.equal(s);
    s.checkpoint.block = 8;
    K.saveState(file, s);
    expect(K.loadState(file).checkpoint.block).to.equal(8);
    expect(fs.statSync(file).mode & 0o077).to.equal(0);
  });

  it("refuses a state file of another version or another deployment", function () {
    const file = path.join(tmp(), "state.json");
    fs.writeFileSync(file, JSON.stringify({ ...K.emptyState(identity), version: 99 }));
    expect(() => K.loadState(file)).to.throw(/version 99/);
    const s = K.emptyState(identity);
    expect(() => K.checkIdentity(s, { ...identity, exporter: "0xaa" })).to.not.throw(); // case-insensitive
    expect(() => K.checkIdentity(s, { ...identity, mirror: "0xDd" })).to.throw(/another deployment: mirror/);
    expect(() => K.checkIdentity(s, { ...identity, l2ChainId: "7410" })).to.throw(/l2ChainId/);
    expect(() => K.checkIdentity(K.emptyState(null), identity)).to.not.throw();
  });

  it("an older state file without newer counters still loads", function () {
    const file = path.join(tmp(), "state.json");
    const s = K.emptyState(identity);
    delete s.counters.sweepMissed;
    delete s.lastDelivery;
    fs.writeFileSync(file, JSON.stringify(s));
    const loaded = K.loadState(file);
    expect(loaded.counters.sweepMissed).to.equal(0);
    expect(loaded.lastDelivery).to.equal(null);
  });

  it("message keys are case-insensitive in the record id and exact in the nonce", function () {
    expect(K.messageKey("0xABCD", 2n)).to.equal("0xabcd:2");
    expect(K.messageKey("0xabcd", "2")).to.equal(K.messageKey("0xABCD", 2));
    expect(K.messageKey("0xabcd", 12n)).to.not.equal(K.messageKey("0xabcd", 1n));
  });

  it("one keeper per state file: a live lock is refused, a stale one is taken over, release frees it", function () {
    const file = path.join(tmp(), "state.json");
    const a = acquireLock(file, 120);
    expect(() => acquireLock(file, 120)).to.throw(/another keeper uses the state file/);
    a.release();
    const b = acquireLock(file, 120);
    fs.writeFileSync(`${file}.lock`, JSON.stringify({ owner: "dead", at: Date.now() - 500_000 }));
    const c = acquireLock(file, 120); // heartbeat 500 s old: the owner died
    b.release(); // not the owner any more: must not remove c's lock
    expect(fs.existsSync(`${file}.lock`)).to.equal(true);
    c.release();
    expect(fs.existsSync(`${file}.lock`)).to.equal(false);
  });
});

describe("keeper lib: budget rails", function () {
  const limits = { maxGasPriceWei: 50n * 10n ** 9n, maxSpendPerDayWei: 10n ** 17n, minBalanceWei: 10n ** 17n };
  const entry = (t, fee, chain = "l1", worst = fee) => ({ t, chain, action: "x", hash: ID(t), worstCaseWei: String(worst), feeWei: fee === null ? null : String(fee) });
  const now = 1_000_000;

  it("sums the last 24 hours per chain: the fee paid when known, the worst case until then", function () {
    const ledger = [
      entry(now - 90_000, 5n), // older than a day: out
      entry(now - 86_400, 7n), // exactly a day old: out
      entry(now - 86_399, 11n),
      entry(now - 10, null, "l1", 1000n), // not booked yet: worst case counts
      entry(now - 5, 13n, "l2"),
    ];
    expect(K.spentInWindow(ledger, "l1", now)).to.equal(1011n);
    expect(K.spentInWindow(ledger, "l2", now)).to.equal(13n);
    expect(K.spentInWindow([], "l1", now)).to.equal(0n);
  });

  it("refuses above the gas price cap, and says so", function () {
    const v = K.checkBudget({ limits, ledger: [], chain: "l1", now, gasPriceWei: 51n * 10n ** 9n, worstCaseWei: 1n });
    expect(v.ok).to.equal(false);
    expect(v.reason).to.equal("L1 gas price 51 gwei is above the cap of 50 gwei");
    expect(K.checkBudget({ limits, ledger: [], chain: "l1", now, gasPriceWei: 50n * 10n ** 9n, worstCaseWei: 1n }).ok).to.equal(true);
  });

  it("refuses a transaction whose worst case would pass the daily limit, and allows it again when the window has moved on", function () {
    const ledger = [entry(now - 100, 6n * 10n ** 16n)];
    const tx = { limits, ledger, chain: "l1", gasPriceWei: 1n, worstCaseWei: 5n * 10n ** 16n };
    const v = K.checkBudget({ ...tx, now });
    expect(v.ok).to.equal(false);
    expect(v.reason).to.match(/^L1 spend in the last 24 h is 0\.06 ETH; this transaction could add 0\.05 and pass the daily limit of 0\.1 ETH$/);
    expect(K.checkBudget({ ...tx, worstCaseWei: 4n * 10n ** 16n, now }).ok).to.equal(true); // exactly at the limit
    expect(K.checkBudget({ ...tx, now: now + 86_400 }).ok).to.equal(true);
    expect(K.checkBudget({ ...tx, chain: "l2", now }).ok).to.equal(true); // the L1 spend does not count on L2
  });

  it("refuses a transaction the balance cannot cover; a limit of 0 switches a rail off", function () {
    const v = K.checkBudget({ limits, ledger: [], chain: "l2", now, gasPriceWei: 1n, worstCaseWei: 10n, balanceWei: 9n });
    expect(v.ok).to.equal(false);
    expect(v.reason).to.match(/^L2 balance .* cannot cover/);
    const off = { maxGasPriceWei: 0n, maxSpendPerDayWei: 0n, minBalanceWei: 0n };
    expect(K.checkBudget({ limits: off, ledger: [entry(now - 1, 10n ** 20n)], chain: "l1", now, gasPriceWei: 10n ** 12n, worstCaseWei: 10n ** 20n }).ok).to.equal(true);
  });

  it("prunes old ledger entries but never one that is not booked", function () {
    const ledger = [entry(now - 9 * K.DAY, 1n), entry(now - 9 * K.DAY, null), entry(now - K.DAY, 2n)];
    expect(K.pruneLedger(ledger, now).map((e) => e.feeWei)).to.deep.equal([null, "2"]);
  });

  describe("work classes (urgent revocations, deferrable everything else)", function () {
    const L = { ...limits, urgentMaxGasPriceWei: 200n * 10n ** 9n, urgentMaxSpendPerDayWei: 5n * 10n ** 17n, urgentReserveGas: 1_000_000n };
    const tx = (over = {}) => ({ limits: L, ledger: [], chain: "l1", now, gasPriceWei: 10n ** 9n, worstCaseWei: 10n ** 15n, balanceWei: 10n ** 18n, ...over });

    it("classifies: a REVOKED export message of a record L1 knows is urgent; burn reports, VALID messages and revocations of records L1 never received are deferrable", function () {
      const m = (kind, status) => ({ kind, status, recordId: ID(1), nonce: "2" });
      expect(K.workClass(m("status", K.REVOKED))).to.equal(K.URGENT); // L1 knowledge unknown: urgent
      expect(K.workClass(m("status", K.REVOKED), { l1Known: true })).to.equal(K.URGENT);
      expect(K.workClass(m("record", K.REVOKED), { l1Known: true })).to.equal(K.URGENT);
      expect(K.workClass(m("status", K.REVOKED), { l1Known: false })).to.equal(K.DEFERRABLE);
      expect(K.workClass(m("status", K.VALID), { l1Known: true })).to.equal(K.DEFERRABLE);
      expect(K.workClass(m("burn-report", 0))).to.equal(K.DEFERRABLE);
      expect(K.workClass(null)).to.equal(K.DEFERRABLE);
    });

    it("orders urgent records first, the oldest revocation first, records L1 never received last", function () {
      const records = { [ID(1)]: { revokedAtTime: 300 }, [ID(2)]: { revokedAtTime: 100, l1Known: false }, [ID(3)]: { revokedAtTime: 200, l1Known: true }, [ID(4)]: {} };
      const order = K.urgentFirst([ID(1), ID(2), ID(3), ID(4)].map((id) => [id, null]), records).map(([id]) => id);
      expect(order).to.deep.equal([ID(3), ID(1), ID(4), ID(2)]);
    });

    it("counts the pending urgent work: revocations not yet on L1, records awaiting their export, and the oldest", function () {
      const records = {
        [ID(1)]: { everValid: true, revokedAtTime: now - 50, deliveredAt: null, pending: false },
        [ID(2)]: { everValid: true, revokedAtTime: now - 70, deliveredAt: null, pending: true },
        [ID(3)]: { everValid: true, revokedAtTime: now - 90, deliveredAt: now - 1 }, // delivered
        [ID(4)]: { everValid: false, revokedAtTime: now - 99, deliveredAt: null }, // L1 never saw it VALID
        [ID(5)]: { everValid: true, revokedAtTime: now - 95, deliveredAt: null, pending: true, l1Known: false }, // not on L1: deferrable
      };
      expect(K.urgentBacklog(records, now)).to.deep.equal({ l1: 2, l2: 1, oldest: { recordId: ID(2), revokedAt: now - 70, ageSeconds: 70 } });
      expect(K.urgentBacklog({}, now)).to.deep.equal({ l1: 0, l2: 0, oldest: null });
      expect(K.reserveWei(3, 1_000_000n, 2n * 10n ** 9n)).to.equal(6n * 10n ** 15n);
      expect(K.reserveWei(0, 1_000_000n, 10n ** 9n)).to.equal(0n);
      expect(K.reserveWei(2, 1_000_000n, null)).to.equal(0n);
    });

    it("urgent work is not held by the ordinary daily limit: it is sent and flagged as over the ordinary budget", function () {
      const ledger = [entry(now - 100, 9n * 10n ** 16n)]; // 0.09 of the ordinary 0.1
      const big = 5n * 10n ** 16n; // would take the day to 0.14
      const deferred = K.checkBudget(tx({ ledger, worstCaseWei: big }));
      expect(deferred).to.include({ ok: false, kind: "daily" });
      const urgent = K.checkBudget(tx({ ledger, worstCaseWei: big, cls: K.URGENT }));
      expect(urgent).to.deep.equal({ ok: true, kind: null, reason: null, overOrdinary: true });
      expect(K.checkBudget(tx({ ledger, worstCaseWei: 10n ** 15n, cls: K.URGENT })).overOrdinary).to.equal(false); // fits the ordinary limit
    });

    it("the emergency ceiling stops urgent work; it counts everything the key spent in 24 hours", function () {
      const ledger = [entry(now - 100, 3n * 10n ** 17n), { ...entry(now - 50, 15n * 10n ** 16n), cls: K.URGENT }]; // 0.45 ETH
      const v = K.checkBudget(tx({ ledger, worstCaseWei: 6n * 10n ** 16n, cls: K.URGENT }));
      expect(v).to.include({ ok: false, kind: "ceiling" });
      expect(v.reason).to.equal("L1 spend in the last 24 h is 0.45 ETH; this urgent transaction could add 0.06 and pass the emergency ceiling of 0.5 ETH");
      expect(K.checkBudget(tx({ ledger, worstCaseWei: 5n * 10n ** 16n, cls: K.URGENT })).ok).to.equal(true); // exactly at the ceiling
      expect(K.checkBudget(tx({ ledger, worstCaseWei: 6n * 10n ** 16n, cls: K.URGENT, now: now + K.DAY })).ok).to.equal(true);
    });

    it("separate gas price caps: urgent work goes up to its own cap, deferrable work stops at the ordinary one", function () {
      const at = (gwei, cls) => K.checkBudget(tx({ gasPriceWei: BigInt(gwei) * 10n ** 9n, cls }));
      expect(at(60, K.DEFERRABLE)).to.include({ ok: false, kind: "gas_price", reason: "L1 gas price 60 gwei is above the cap of 50 gwei" });
      expect(at(60, K.URGENT).ok).to.equal(true);
      expect(at(200, K.URGENT).ok).to.equal(true);
      expect(at(201, K.URGENT)).to.include({ ok: false, kind: "gas_price", reason: "L1 gas price 201 gwei is above the urgent cap of 200 gwei" });
      // Limits without urgent values (older callers) fall back to the ordinary ones.
      expect(K.checkBudget({ ...tx({ gasPriceWei: 60n * 10n ** 9n, cls: K.URGENT }), limits })).to.include({ ok: false, kind: "gas_price" });
    });

    it("deferrable work leaves the reserve of the pending urgent work alone, in the daily limit and in the balance", function () {
      const reserve = 4n * 10n ** 16n; // e.g. 2 revocations × 1,000,000 gas × 20 gwei
      const ledger = [entry(now - 100, 5n * 10n ** 16n)]; // 0.05 of 0.1
      const fits = K.checkBudget(tx({ ledger, worstCaseWei: 10n ** 16n }));
      expect(fits.ok).to.equal(true);
      const v = K.checkBudget(tx({ ledger, worstCaseWei: 2n * 10n ** 16n, reserveWei: reserve, reserveCount: 2 }));
      expect(v).to.include({ ok: false, kind: "reserve" });
      expect(v.reason).to.equal("L1 spend in the last 24 h is 0.05 ETH; this deferrable transaction could add 0.02, and 0.04 ETH are reserved for 2 pending revocation(s): together they pass the daily limit of 0.1 ETH");
      expect(K.checkBudget(tx({ ledger, worstCaseWei: 10n ** 16n, reserveWei: reserve, reserveCount: 2 })).ok).to.equal(true); // exactly at the limit
      // The balance: enough for the transaction, not for the transaction and the reserve.
      const poor = K.checkBudget(tx({ worstCaseWei: 10n ** 16n, balanceWei: 3n * 10n ** 16n, reserveWei: reserve, reserveCount: 2 }));
      expect(poor).to.include({ ok: false, kind: "reserve" });
      expect(poor.reason).to.match(/^L1 balance 0\.03 ETH cannot cover this deferrable transaction of up to 0\.01 ETH while 0\.04 ETH are reserved for 2 pending revocation\(s\)$/);
      // Urgent work spends from the reserve: no reserve is applied to it.
      expect(K.checkBudget(tx({ worstCaseWei: 10n ** 16n, balanceWei: 3n * 10n ** 16n, reserveWei: reserve, cls: K.URGENT })).ok).to.equal(true);
      // …but it cannot spend what the key does not have.
      expect(K.checkBudget(tx({ worstCaseWei: 10n ** 16n, balanceWei: 10n ** 15n, cls: K.URGENT }))).to.include({ ok: false, kind: "balance" });
    });

    it("spend per class and the over-budget flag come from the ledger; entries from before the classes count as deferrable", function () {
      const ledger = [entry(now - 10, 7n), { ...entry(now - 20, 11n), cls: K.URGENT }, { ...entry(now - 30, 13n), cls: K.URGENT, overOrdinary: true }, { ...entry(now - 90_000, 17n), cls: K.URGENT, overOrdinary: true }];
      expect(K.spentInWindow(ledger, "l1", now)).to.equal(31n);
      expect(K.spentInWindow(ledger, "l1", now, K.DAY, K.URGENT)).to.equal(24n);
      expect(K.spentInWindow(ledger, "l1", now, K.DAY, K.DEFERRABLE)).to.equal(7n);
      expect(K.urgentOverBudget(ledger, "l1", now)).to.equal(true);
      expect(K.urgentOverBudget(ledger, "l1", now + K.DAY)).to.equal(false); // the window moved on
      expect(K.urgentOverBudget(ledger, "l2", now)).to.equal(false);
    });
  });

  it("BudgetError is recognisable", function () {
    const e = new K.BudgetError("no");
    expect(e.budget).to.equal(true);
    expect(e).to.be.instanceOf(Error);
  });
});

describe("keeper lib: retry", function () {
  it("backs off exponentially from the base to the cap", function () {
    expect([0, 1, 2, 3, 4, 5].map((n) => K.backoffSeconds(n, 15, 3600))).to.deep.equal([0, 15, 30, 60, 120, 240]);
    expect(K.backoffSeconds(9, 15, 3600)).to.equal(3600);
    expect(K.backoffSeconds(1000, 15, 3600)).to.equal(3600);
  });

  it("gives a replay more gas with every attempt, up to the cap", function () {
    expect([0, 1, 2, 3, 4, 5].map((n) => K.gasBufferFor(n, 25, 400))).to.deep.equal([25, 50, 100, 200, 400, 400]);
  });
});

describe("keeper lib: which message carries a record's revocation", function () {
  const msg = (nonce, status, kind = "status") => ({ recordId: ID(1), nonce: String(nonce), status, kind });
  const key = (n) => K.messageKey(ID(1), n);

  it("drives the REVOKED message with the lowest nonce; later ones are superseded, VALID ones ignored", function () {
    const r = K.assignRoles([msg(4, 2), msg(1, 1, "record"), msg(3, 2), msg(2, 2)], true);
    expect(r.drive).to.equal(key(2));
    expect(r.roles).to.deep.equal({ [key(1)]: "ignored", [key(2)]: "drive", [key(3)]: "superseded", [key(4)]: "superseded" });
  });

  it("orders nonces as numbers, not as strings", function () {
    const r = K.assignRoles([msg(10, 2), msg(9, 2), msg(1, 1, "record")], true);
    expect(r.drive).to.equal(key(9));
  });

  it("a flood of later exports cannot move the choice", function () {
    const base = [msg(1, 1, "record"), msg(2, 2)];
    const flooded = [...base, ...Array.from({ length: 50 }, (_, i) => msg(3 + i, 2))];
    expect(K.assignRoles(flooded, true).drive).to.equal(K.assignRoles(base, true).drive);
  });

  it("drives nothing for a record L1 never saw as VALID, or one with no REVOKED message", function () {
    expect(K.assignRoles([msg(1, 2, "record"), msg(2, 2)], false)).to.deep.equal({ drive: null, roles: { [key(1)]: "ignored", [key(2)]: "ignored" } });
    expect(K.assignRoles([msg(1, 1, "record"), msg(2, 1)], true).drive).to.equal(null);
    expect(K.assignRoles([], true)).to.deep.equal({ drive: null, roles: {} });
  });

  it("a record message that carries REVOKED after a VALID one can be the carrier", function () {
    const r = K.assignRoles([msg(1, 1, "record"), msg(2, 2, "record")], true);
    expect(r.drive).to.equal(key(2));
  });
});

describe("keeper lib: reconciliation", function () {
  const base = { gateStatus: 1, lastSent: 1, mirrorStatus: 1, mirrorKnown: true, mirrorNonce: 1n, exportCount: 1n, tracked: false };

  it("classifies the three views of a record", function () {
    expect(K.classifyDrift(base).kind).to.equal("in_sync");
    expect(K.classifyDrift({ ...base, gateStatus: 2 }).kind).to.equal("stale_unsent");
    expect(K.classifyDrift({ ...base, gateStatus: 2, lastSent: 2, exportCount: 2n, tracked: true }).kind).to.equal("in_flight");
    expect(K.classifyDrift({ ...base, gateStatus: 2, lastSent: 2, exportCount: 2n }).kind).to.equal("undelivered");
    expect(K.classifyDrift({ ...base, gateStatus: 2, lastSent: 2, mirrorStatus: 2, mirrorNonce: 2n, exportCount: 2n }).kind).to.equal("in_sync");
    expect(K.classifyDrift({ ...base, mirrorStatus: 0, mirrorKnown: false, mirrorNonce: 0n }).kind).to.equal("not_on_l1");
    expect(K.classifyDrift({ ...base, mirrorStatus: 2 }).kind).to.equal("inconsistent");
  });

  it("a revocation that reached L1 before its record counts as delivered", function () {
    const d = K.classifyDrift({ gateStatus: 2, lastSent: 2, mirrorStatus: 0, mirrorKnown: false, mirrorNonce: 2n, exportCount: 2n, tracked: false });
    expect(d.kind).to.equal("in_sync");
    // …but not while the mirror has seen nothing of the record's latest nonce.
    expect(K.classifyDrift({ gateStatus: 2, lastSent: 2, mirrorStatus: 0, mirrorKnown: false, mirrorNonce: 0n, exportCount: 2n, tracked: false }).kind).to.equal("undelivered");
  });

  it("stale_unsent wins over everything but an inconsistency", function () {
    expect(K.classifyDrift({ ...base, gateStatus: 2, mirrorKnown: false, mirrorStatus: 0 }).kind).to.equal("stale_unsent");
  });
});

describe("keeper lib: health and metrics", function () {
  const cfg = K.loadConfig({});
  const now = 2_000_000;
  const live = (over = {}) => ({
    now, startedAt: now - 100, address: { l1: "0xK", l2: "0xK" }, limits: cfg.limits, config: cfg, transport: { kind: "test" },
    l1: { latest: 50, gasPriceWei: 10n ** 9n, balanceWei: 10n ** 18n, paused: false },
    l2: { latest: 120, head: 110, gasPriceWei: 10n ** 6n, balanceWei: 10n ** 18n },
    lastTick: { at: now - 3, durationMs: 40, error: null, consecutiveErrors: 0 },
    ...over,
  });
  const state = () => {
    const s = K.emptyState({ l1ChainId: "900", l2ChainId: "741", exporter: "0xa", gate: "0xb", mirror: "0xc" });
    s.checkpoint = { block: 110, hash: ID(110) };
    s.records[ID(1)] = { everValid: true, pending: false, revokedAtBlock: 100, revokedAtTime: now - 500, deliveredAt: null };
    s.records[ID(2)] = { everValid: true, pending: true, revokedAtBlock: 90, revokedAtTime: now - 900, deliveredAt: null };
    s.records[ID(3)] = { everValid: true, pending: false, revokedAtBlock: 80, revokedAtTime: now - 5000, deliveredAt: now - 4000 };
    s.records[ID(4)] = { everValid: false, pending: false, revokedAtBlock: 70, revokedAtTime: now - 9000, deliveredAt: null };
    const m = (rec, nonce, stage) => ({ ...K.newMessage({ recordId: ID(rec), nonce, kind: "status", status: 2, sender: "0xK", own: true, l2TxHash: ID(7), l2Block: 101, l2BlockHash: ID(8), l2Time: now - 480 }), stage });
    s.messages[K.messageKey(ID(1), 2)] = m(1, 2, "proven");
    s.messages[K.messageKey(ID(3), 2)] = m(3, 2, "done");
    s.messages[K.messageKey(ID(3), 3)] = m(3, 3, "superseded");
    return s;
  };

  it("reports the last L2 block, pending messages per stage, the oldest pending revocation and the balances", function () {
    const h = K.buildHealth(state(), live());
    expect(h.status).to.equal("ok");
    expect(h.l2.lastBlockProcessed).to.equal(110);
    expect(h.l2.lagBlocks).to.equal(10);
    expect(h.messages.byStage).to.deep.equal({ sent: 0, proven: 1, finalized_failed: 0, done: 1, superseded: 1, ignored: 0, lost: 0 });
    expect(h.messages.pending).to.have.length(1);
    expect(h.messages.pending[0]).to.include({ recordId: ID(1), nonce: "2", stage: "proven", ageSeconds: 480 });
    // The oldest revocation not yet on L1 — not the delivered one, not the one L1 never saw VALID.
    expect(h.oldestPendingRevocation).to.deep.equal({ recordId: ID(2), revokedAt: now - 900, revokedAtBlock: 90, ageSeconds: 900 });
    expect(h.records).to.deep.equal({ exported: 4, revoked: 4, awaitingExport: 1, revokedNotYetOnL1: 2 });
    expect(h.balances.l1).to.deep.equal({ wei: (10n ** 18n).toString(), eth: "1", low: false });
    expect(h.keeper.safety).to.equal("safe");
    expect(() => JSON.stringify(h)).to.not.throw(); // no bigint leaks into the document
  });

  it("is degraded, with the reason, when a rail refuses, the balance is low or L1 is paused", function () {
    const over = K.buildHealth(state(), live({ l1: { latest: 1, gasPriceWei: 101n * 10n ** 9n, balanceWei: 10n ** 17n, paused: true } }));
    expect(over.status).to.equal("degraded");
    expect(over.budget.l1.refusing).to.equal(true);
    expect(over.budget.l1.reason).to.equal("L1 gas price 101 gwei is above the cap of 100 gwei");
    expect(over.balances.l1.low).to.equal(true);
    expect(over.problems).to.have.length(3);
    expect(over.problems.join(" | ")).to.match(/refusing to send on L1.*below the alarm level.*paused/);

    const s = state();
    s.ledger.push({ t: now - 10, chain: "l1", action: "finalize", hash: ID(1), worstCaseWei: "1", feeWei: (10n ** 18n).toString() });
    const spent = K.buildHealth(s, live());
    expect(spent.budget.l1.refusing).to.equal(true);
    expect(spent.budget.l1.reason).to.equal("L1 daily spend limit of 1 ETH is used up");

    const refused = K.buildHealth(state(), live({ l1: { latest: 1, gasPriceWei: 1n, balanceWei: 10n ** 18n, lastRefusal: { at: now - 5, reason: "L1 spend … daily limit" } } }));
    expect(refused.budget.l1).to.include({ refusing: true, reason: "L1 spend … daily limit" });
    const longAgo = K.buildHealth(state(), live({ l1: { latest: 1, gasPriceWei: 1n, balanceWei: 10n ** 18n, lastRefusal: { at: now - 5000, reason: "old" } } }));
    expect(longAgo.budget.l1.refusing).to.equal(false);
  });

  it("urgent work: held above the urgent gas price cap, with the number waiting and the age of the oldest; metrics say why", function () {
    // The state has two revocations not yet on L1 (records 1 and 2, the oldest revoked 900 s ago) and one awaiting its export.
    const calm = K.buildHealth(state(), live());
    expect(calm.budget.l1.urgent).to.deep.include({
      pending: 2, oldestAgeSeconds: 900, maxGasPriceGwei: "500", emergencyCeilingPerDayEth: "5", held: false, overOrdinaryBudget: false, reason: null,
      reserveGasPerItem: "1100000",
    });
    expect(calm.budget.l1.urgent.reserveEth).to.equal("0.0022"); // 2 × 1,100,000 gas × 1 gwei
    expect(calm.budget.l2.urgent.pending).to.equal(1);

    // 120 gwei: deferrable work refused (ordinary cap 100), urgent work still goes (cap 500): no urgent alarm.
    const mid = K.buildHealth(state(), live({ l1: { latest: 1, gasPriceWei: 120n * 10n ** 9n, balanceWei: 10n ** 18n } }));
    expect(mid.budget.l1.refusing).to.equal(true);
    expect(mid.budget.l1.urgent.held).to.equal(false);

    // 600 gwei: above the urgent cap too. Loud: a problem naming the count and the oldest's age.
    const h = K.buildHealth(state(), live({ l1: { latest: 1, gasPriceWei: 600n * 10n ** 9n, balanceWei: 10n ** 18n } }));
    expect(h.status).to.equal("degraded");
    expect(h.budget.l1.urgent).to.deep.include({ held: true, heldBy: { gas_price: true, ceiling: false, balance: false } });
    expect(h.problems[0]).to.equal("URGENT: 2 revocation(s) waiting, the oldest revoked 900 s ago; held on L1: L1 gas price 600 gwei is above the urgent cap of 500 gwei");
    const text = K.renderMetrics(h);
    expect(text).to.include('edma_keeper_urgent_held{chain="l1",reason="gas_price"} 1\n');
    expect(text).to.include('edma_keeper_urgent_held{chain="l1",reason="ceiling"} 0\n');
    expect(text).to.include('edma_keeper_urgent_pending{chain="l1"} 2\n');
    expect(text).to.include("edma_keeper_urgent_oldest_age_seconds 900\n");

    // Nothing urgent pending: a high price alone is no urgent alarm.
    const empty = state();
    for (const r of Object.values(empty.records)) r.deliveredAt = now - 1, r.pending = false;
    expect(K.buildHealth(empty, live({ l1: { latest: 1, gasPriceWei: 600n * 10n ** 9n, balanceWei: 10n ** 18n } })).budget.l1.urgent.held).to.equal(false);

    // A recent urgent refusal for the balance (or the ceiling) is reported with its kind.
    const poor = K.buildHealth(state(), live({ l1: { latest: 1, gasPriceWei: 1n, balanceWei: 1n, lastUrgentRefusal: { at: now - 5, kind: "balance", reason: "L1 balance 0 ETH cannot cover …" } } }));
    expect(poor.budget.l1.urgent).to.deep.include({ held: true, reason: "L1 balance 0 ETH cannot cover …" });
    expect(poor.budget.l1.urgent.heldBy.balance).to.equal(true);
  });

  it("urgent work over the ordinary budget: an alarm, not a stop; the emergency ceiling reached is a hold", function () {
    const s = state();
    s.ledger.push({ t: now - 100, chain: "l1", action: "prove", cls: "deferrable", hash: ID(1), worstCaseWei: "1", feeWei: (9n * 10n ** 17n).toString() });
    s.ledger.push({ t: now - 50, chain: "l1", action: "finalize", cls: "urgent", overOrdinary: true, hash: ID(2), worstCaseWei: "1", feeWei: (3n * 10n ** 17n).toString() });
    const h = K.buildHealth(s, live());
    expect(h.status).to.equal("degraded");
    expect(h.budget.l1.urgent).to.deep.include({ overOrdinaryBudget: true, held: false, spentLast24hEth: "0.3" });
    expect(h.budget.l1.spentLast24hEth).to.equal("1.2");
    expect(h.problems[0]).to.equal("URGENT spending on L1 went beyond the ordinary daily limit of 1 ETH (1.2 ETH in the last 24 h, 0.3 ETH of it urgent): revocations keep going out, up to the emergency ceiling of 5 ETH");
    const text = K.renderMetrics(h);
    expect(text).to.include('edma_keeper_urgent_over_budget{chain="l1"} 1\n');
    expect(text).to.include('edma_keeper_urgent_over_budget{chain="l2"} 0\n');
    expect(text).to.include('edma_keeper_urgent_spend_last_24h_ether{chain="l1"} 0.3\n');
    expect(text).to.include('edma_keeper_urgent_spend_ceiling_per_day_ether{chain="l1"} 5\n');

    s.ledger.push({ t: now - 10, chain: "l1", action: "finalize", cls: "urgent", overOrdinary: true, hash: ID(3), worstCaseWei: "1", feeWei: (4n * 10n ** 18n).toString() });
    const capped = K.buildHealth(s, live());
    expect(capped.budget.l1.urgent).to.deep.include({ held: true, heldBy: { gas_price: false, ceiling: true, balance: false } });
    expect(capped.budget.l1.urgent.reason).to.equal("L1 spend in the last 24 h (5.2 ETH) has reached the emergency ceiling of 5 ETH");
    expect(K.renderMetrics(capped)).to.include('edma_keeper_urgent_held{chain="l1",reason="ceiling"} 1\n');
    // A day later all of it has left the window.
    expect(K.buildHealth(s, live({ now: now + K.DAY })).budget.l1.urgent).to.deep.include({ held: false, overOrdinaryBudget: false });
  });

  it("is failing when passes keep failing or have stopped", function () {
    expect(K.buildHealth(state(), live({ lastTick: { at: now - 3, error: "rpc down", consecutiveErrors: 3 } })).status).to.equal("failing");
    expect(K.buildHealth(state(), live({ lastTick: { at: now - 3, error: "rpc down", consecutiveErrors: 2 } })).status).to.equal("ok");
    const stuck = K.buildHealth(state(), live({ lastTick: { at: now - 600, consecutiveErrors: 0 } }));
    expect(stuck.status).to.equal("failing");
    expect(stuck.failing[0]).to.equal("no pass completed for 600 s");
    expect(K.buildHealth(state(), live({ lastTick: {}, startedAt: now - 600 })).failing[0]).to.equal("no pass has completed since the start");
  });

  it("flags a lost message and an inconsistency found by the sweep", function () {
    const s = state();
    s.messages[K.messageKey(ID(1), 2)].stage = "lost";
    s.sweep = { at: now - 60, head: 110, records: 4, inSync: 3, drift: [{ recordId: ID(4), kind: "inconsistent" }] };
    const h = K.buildHealth(s, live());
    expect(h.status).to.equal("degraded");
    expect(h.problems.join(" | ")).to.match(/cannot be replayed.*REVOKED on L1 and not on L2/);
  });

  it("renders Prometheus text: one HELP and TYPE per metric, parseable samples, the required gauges", function () {
    const s = state();
    s.sweep = { at: now - 60, head: 110, records: 4, inSync: 2, drift: [{ recordId: ID(2), kind: "stale_unsent" }, { recordId: ID(1), kind: "in_flight" }] };
    s.lastDelivery = { recordId: ID(3), secondsFromRevocation: 1000, l1GasUsed: "400000" };
    const text = K.renderMetrics(K.buildHealth(s, live()));
    expect(text.endsWith("\n")).to.equal(true);
    const names = new Set();
    const samples = {};
    for (const line of text.trim().split("\n")) {
      if (line.startsWith("# HELP ")) {
        const name = line.split(" ")[2];
        expect(names.has(name), `duplicate ${name}`).to.equal(false);
        names.add(name);
      } else if (line.startsWith("# TYPE ")) {
        expect(line.split(" ")[3]).to.be.oneOf(["gauge", "counter"]);
      } else {
        const m = /^([a-z_0-9]+)(\{[^}]*\})? (-?[0-9.e+-]+)$/.exec(line);
        expect(m, line).to.not.equal(null);
        expect(names.has(m[1]), `sample before HELP: ${line}`).to.equal(true);
        samples[m[1] + (m[2] || "")] = Number(m[3]);
      }
    }
    expect(samples.edma_keeper_up).to.equal(1);
    expect(samples.edma_keeper_status).to.equal(0);
    expect(samples.edma_keeper_l2_last_block_processed).to.equal(110);
    expect(samples['edma_keeper_messages{stage="proven"}']).to.equal(1);
    expect(samples['edma_keeper_messages{stage="sent"}']).to.equal(0);
    expect(samples.edma_keeper_pending_messages).to.equal(1);
    expect(samples.edma_keeper_oldest_pending_revocation_age_seconds).to.equal(900);
    expect(samples['edma_keeper_balance_ether{chain="l1"}']).to.equal(1);
    expect(samples['edma_keeper_balance_ether{chain="l2"}']).to.equal(1);
    expect(samples['edma_keeper_budget_refusing{chain="l1"}']).to.equal(0);
    expect(samples['edma_keeper_sweep_drift{kind="stale_unsent"}']).to.equal(1);
    expect(samples['edma_keeper_sweep_drift{kind="undelivered"}']).to.equal(0);
    expect(samples.edma_keeper_last_delivery_seconds).to.equal(1000);
    expect(samples.edma_keeper_l1_paused).to.equal(0);
  });

  it("an empty keeper renders too (no revocation pending: age 0)", function () {
    const h = K.buildHealth(K.emptyState(null), { now, startedAt: now, address: {}, limits: cfg.limits, config: cfg, l1: {}, l2: {}, lastTick: {} });
    expect(h.status).to.equal("ok");
    expect(h.oldestPendingRevocation).to.equal(null);
    const text = K.renderMetrics(h);
    expect(text).to.include("edma_keeper_oldest_pending_revocation_age_seconds 0\n");
    expect(text).to.not.include("null").and.to.not.include("undefined").and.to.not.include("NaN");
  });
});

describe("keeper: the relayer as a library", function () {
  it("the bridge exposes the relayer's own exported stage functions (nothing recompiled)", function () {
    const relay = loadRelay(path.join(__dirname, "..", "..", "script", "relay"));
    for (const name of NEEDED) expect(typeof relay[name], name).to.equal("function");
    expect(relay.via).to.equal("exports");
    expect(relay.finalizeCheck).to.equal(require("../../script/relay/relay").finalizeCheck);
    expect(relay.lib.L2_TO_L1_MESSAGE_PASSER).to.equal("0x4200000000000000000000000000000000000016");
    // They are the relayer's functions, not copies: describeState speaks the relayer's words.
    expect(relay.describeState({ state: { relayed: true } })).to.equal("relayed on L1 (done)");
    expect(relay.describeState({ state: { finalized: false, proven: null } })).to.equal("not proven");
    expect(loadRelay(path.join(__dirname, "..", "..", "script", "relay"))).to.equal(relay); // loaded once
  });

  describe("OP Stack transport: what the relayer's reading of a withdrawal means for the keeper", function () {
    const message = { recordId: ID(1), nonce: "2", kind: "status", l2TxHash: ID(9) };
    /// A transport whose relayer functions are stubs returning the given chain reading.
    /// `check` is what the relayer's finalizeCheck reports for a proven withdrawal (its real
    /// behaviour on both portal generations is tested in test/relay/generations.test.js).
    function transport({ state, check = { kind: "ready" }, game = { index: 3, address: "0xGame" } }) {
      const t = new OpStackTransport({ cfg: K.loadConfig({}) });
      const calls = [];
      t.ctx = { o: { status: false, gasBuffer: 25 }, resolveTxs: [] };
      const item = { l2Block: 77, withdrawalHash: ID(5), message: { messageHash: ID(6) }, payload: { kind: "status", recordId: ID(1), nonce: 2n }, txs: {} };
      t.relay = {
        loadItems: async () => [item],
        readState: async () => (item.state = state),
        finalizeCheck: async (ctx) => {
          calls.push(["finalizeCheck", ctx.o.status]);
          return check;
        },
        tryResolve: async (ctx) => {
          calls.push(["tryResolve", ctx.o.status]);
          return { status: 2 };
        },
        findGame: async () => game,
        prove: async () => {
          calls.push(["prove"]);
          item.txs.prove = { hash: ID(11) };
        },
        finalize: async (ctx) => {
          calls.push(["finalize", ctx.o.gasBuffer]);
          return { hash: ID(12), logs: [] };
        },
        relayOutcome: () => true,
        replay: async (ctx) => {
          calls.push(["replay", ctx.o.gasBuffer]);
          item.txs.replay = { hash: ID(13) };
          item.replayError = "out of gas";
          return ctx.o.gasBuffer >= 100;
        },
      };
      t.L = { GAME_STATUS: ["IN_PROGRESS", "CHALLENGER_WINS", "DEFENDER_WINS"] };
      return { t, calls, item };
    }
    const proven = (over = {}) => ({ finalized: false, relayed: false, failed: false, proven: { submitter: "0xS", game: "0xG", usable: true, ...over } });

    it("relayed → done; finalized and failed → replay; finalized and neither → lost", async function () {
      expect(await transport({ state: { relayed: true, finalized: true } }).t.plan(message)).to.include({ stage: "done", action: null });
      expect(await transport({ state: { relayed: false, finalized: true, failed: true } }).t.plan(message)).to.include({ stage: "finalized_failed", action: "replay" });
      const lost = await transport({ state: { relayed: false, finalized: true, failed: false } }).t.plan(message);
      expect(lost).to.include({ stage: "lost", action: null });
    });

    it("not proven: prove when a game covers the block, wait for the proposer otherwise", async function () {
      const state = { finalized: false, relayed: false, proven: null };
      expect(await transport({ state }).t.plan(message)).to.include({ stage: "sent", action: "prove", blocker: null });
      const waiting = await transport({ state, game: null }).t.plan(message);
      expect(waiting).to.include({ stage: "sent", action: null });
      expect(waiting.blocker).to.match(/no usable dispute game covers L2 block 77/);
    });

    it("proven: finalize when the portal accepts it, otherwise say what it waits for", async function () {
      expect(await transport({ state: proven() }).t.plan(message)).to.include({ stage: "proven", action: "finalize" });
      const maturing = await transport({ state: proven(), check: { kind: "wait", blocker: "the proof is not old enough yet" } }).t.plan(message);
      expect(maturing).to.include({ stage: "proven", action: null, blocker: "the proof is not old enough yet" });
      const clock = await transport({ state: proven(), check: { kind: "wait", blocker: "the game's challenge clock has 302400 s left (1 claim(s))", waitSeconds: 302400 } }).t.plan(message);
      expect(clock).to.include({ stage: "proven", action: null, blocker: "the game's challenge clock has 302400 s left (1 claim(s))" });
      const done = await transport({ state: proven(), check: { kind: "done", blocker: "OptimismPortal_AlreadyFinalized()" } }).t.plan(message);
      expect(done).to.include({ stage: "proven", action: null });
    });

    it("proven and the game can be resolved: offers `resolve`, having asked the relayer read-only", async function () {
      const { t, calls } = transport({ state: proven(), check: { kind: "resolve", blocker: "the game can be resolved now" } });
      expect(await t.plan(message)).to.include({ stage: "proven", action: "resolve" });
      expect(calls).to.deep.equal([["finalizeCheck", true]]); // status mode: nothing was sent
      expect(t.ctx.o.status).to.equal(false);
    });

    it("a proof that can never be finalized (game lost, blacklisted, retired) means proving again", async function () {
      expect(await transport({ state: proven({ usable: false }) }).t.plan(message)).to.include({ stage: "sent", action: "prove" });
      const reprove = await transport({ state: proven(), check: { kind: "reprove", blocker: "OptimismPortal_ImproperDisputeGame()" } }).t.plan(message);
      expect(reprove).to.include({ stage: "sent", action: "prove" });
      expect(reprove.detail.note).to.match(/ImproperDisputeGame/);
      const noGame = await transport({ state: proven(), check: { kind: "reprove", blocker: "CHALLENGER_WINS" }, game: null }).t.plan(message);
      expect(noGame).to.include({ stage: "sent", action: null });
    });

    it("executes through the relayer's functions; a replay gets a larger gas buffer with every attempt", async function () {
      const { t, calls } = transport({ state: proven() });
      await t.plan(message);
      expect((await t.execute(message, "prove")).txs).to.deep.equal([{ hash: ID(11), action: "prove" }]);
      expect((await t.execute(message, "finalize")).outcome).to.equal("relayed");
      let error = null;
      try {
        await t.execute(message, "replay", { attempt: 0 });
      } catch (e) {
        error = e;
      }
      expect(error.message).to.equal("replay did not succeed: out of gas");
      expect(error.txs).to.deep.equal([{ hash: ID(13), action: "replay" }]);
      await t.execute(message, "replay", { attempt: 1 }).catch(() => {});
      expect((await t.execute(message, "replay", { attempt: 2 })).outcome).to.equal("relayed");
      expect(calls).to.deep.equal([["finalizeCheck", true], ["prove"], ["finalize", 25], ["replay", 25], ["replay", 50], ["replay", 100]]);
    });

    it("refuses a transaction that carries no such message", async function () {
      const { t } = transport({ state: proven() });
      let error = null;
      try {
        await t.plan({ ...message, nonce: "3" });
      } catch (e) {
        error = e;
      }
      expect(error.message).to.match(/carries no status message/);
    });
  });
});
