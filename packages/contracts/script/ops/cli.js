#!/usr/bin/env node
// Operator command-line tools of EDMA L2 (ops/runbooks). One entry point:
//
//   node script/ops/cli.js <tool> [options]
//   script/ops/run.sh <tool> -- [options]        (in a container on the devnet's Docker network)
//
// Tools: verify-deployment, pause-all, unpause-all, records-by-attestor, revoked-settlements, weekly-checks,
// participants.
// See script/ops/README.md for every option, the exit codes and what each tool reads and sends.
//
// `main(argv, deps)` is also called in-process by test/ops-tools with deps = { l2, l1, abis,
// signers: { l2, l1 }, out } (a Hardhat provider, artifacts ABIs, Hardhat signers).
const { ethers } = require("ethers");
const core = require("./lib/core");
const { EXIT, UsageError, RefusedError, parseArgs, readDeployment, defaultDeploymentPath, loadAbis, makeContext, toJson, msg } = core;
const calls = require("./lib/calls");
const roles = require("./lib/roles");
const verify = require("./lib/verify");
const weekly = require("./lib/weekly");
const pause = require("./lib/pause");
const records = require("./lib/records");
const participants = require("./lib/participants");
const settlements = require("./lib/settlements");

const TOOLS = ["verify-deployment", "pause-all", "unpause-all", "records-by-attestor", "revoked-settlements", "weekly-checks", "participants"];

const COMMON = {
  help: "bool", json: "bool", strict: "bool",
  deployment: "string", "l2-rpc": "string", "l1-rpc": "string", "no-l1": "bool", "abi-dir": "string", "sdk-dir": "string",
  "from-block": "string", "l1-from-block": "string", "log-chunk": "string",
  expected: "string", admin: "string", "pending-admin": "string", "app-owner": "string", operator: "string", redeemer: "string",
  guardian: "string", treasury: "string", controller: "list", "l1-admin": "string", "l1-guardian": "string", "after-handover": "bool",
};
const WRITE = { "dry-run": "bool", "safe-batch": "string", send: "bool", "key-env": "string", keystore: "string", "l1-key-env": "string", "l1-keystore": "string" };
const SPECS = {
  "verify-deployment": { ...COMMON, "write-current": "string" },
  "weekly-checks": { ...COMMON, key: "list", "delivery-grace-days": "string", "participants-since": "string" },
  "pause-all": { ...COMMON, ...WRITE, only: "list" },
  "unpause-all": { ...COMMON, ...WRITE, only: "list", decision: "string" },
  "records-by-attestor": { ...COMMON, ...WRITE, attestor: "string", app: "string", "to-block": "string", "revoke-plan": "bool", incident: "string", records: "list" },
  "revoked-settlements": { ...COMMON, ...WRITE, "to-block": "string", orders: "list", "freeze-plan": "bool", incident: "string" },
  participants: { ...COMMON, ...WRITE, admit: "list", remove: "list", "open-transfers": "bool", decision: "string", force: "bool" },
};

const USAGE = `usage: cli.js <tool> [options]   tools: ${TOOLS.join(", ")}
common:  --deployment <addresses.json> --l2-rpc <url> --l1-rpc <url> | --no-l1  --json  --strict
         --from-block <n> --l1-from-block <n> --log-chunk <blocks>  --abi-dir <artifacts> | --sdk-dir <packages/sdk>
expected holders (default: the deployment file):  --expected <expected-roles.json>  --after-handover
         --admin --pending-admin --app-owner --operator --redeemer --guardian --treasury --controller --l1-admin --l1-guardian
write tools:  --dry-run (default)  --safe-batch <file>  --send  [--key-env NAME | --keystore <file>] [--l1-key-env NAME | --l1-keystore <file>]
verify-deployment:   --write-current <file>
weekly-checks:       --key name=0xaddr[@l1|@l2][:minEth] (repeatable)  --delivery-grace-days <n>  --participants-since <block>
pause-all:           --only <Contract,...>  (EDSD, PoVGate, TradeSettlement, EnergyApplication, BurnReserve, L1EDSD)
unpause-all:         --only <Contract,...>  --decision <incident decision ref>   (refused while a precondition fails)
records-by-attestor: <attestor> | --attestor <addr>  --app trade|energy|<appId>  --to-block <n>
                     --revoke-plan --incident <INC-n> [--records <id,...>]
revoked-settlements: --orders <orderId,...>  --to-block <n>  --freeze-plan --incident <INC-n>   (sender: the operator)
participants:        (no action: the USDvf closed loop as it is)  --admit <0xaddr,...>  --remove <0xaddr,...> [--force]
                     --open-transfers --decision <owner's decision ref>      (default admin of the EDSD contract: the admin Safe)
exit codes: 0 clean/done, 1 findings (or something left undone), 2 usage, 3 chain/runtime error, 4 refused`;

async function main(argv, deps = {}) {
  const out = core.outWriter(deps.out);
  const tool = argv[0];
  if (!tool || tool === "--help" || tool === "help") { out(USAGE); return tool ? EXIT.OK : EXIT.USAGE; }
  if (!TOOLS.includes(tool)) { out(`unknown tool ${tool}\n${USAGE}`); return EXIT.USAGE; }
  let args;
  try {
    args = parseArgs(argv.slice(1), SPECS[tool]);
  } catch (e) {
    out(`${tool}: ${e.message}\n${USAGE}`);
    return EXIT.USAGE;
  }
  if (args.help) { out(USAGE); return EXIT.OK; }
  // In --json mode only the JSON goes to the output.
  const human = args.json ? () => {} : out;
  try {
    const ctx = await context(args, deps);
    const expected = roles.expectedFromFileAndFlags(ctx.dep, args.expected, args);
    const opts = { fromBlock: args["from-block"], l1FromBlock: args["l1-from-block"], chunk: args["log-chunk"] ? Number(args["log-chunk"]) : undefined };
    switch (tool) {
      case "verify-deployment": return await runVerify(ctx, expected, args, opts, out, human);
      case "weekly-checks": return await runWeekly(ctx, expected, args, opts, out, human);
      case "pause-all": return await runPause(ctx, expected, args, opts, out, human, deps);
      case "unpause-all": return await runUnpause(ctx, expected, args, opts, out, human, deps);
      case "records-by-attestor": return await runRecords(ctx, expected, args, opts, out, human, deps);
      case "revoked-settlements": return await runRevokedSettlements(ctx, expected, args, opts, out, human, deps);
      case "participants": return await runParticipants(ctx, expected, args, opts, out, human, deps);
    }
  } catch (e) {
    if (e instanceof UsageError) { out(`${tool}: ${e.message}`); return EXIT.USAGE; }
    if (e instanceof RefusedError) {
      if (args.json) out(toJson({ tool, refused: e.message })); else out(`${tool}: REFUSED — ${e.message}`);
      return EXIT.REFUSED;
    }
    if (args.json) out(toJson({ tool, error: msg(e) })); else out(`${tool}: ERROR — ${msg(e)}`);
    if (process.env.EDMA_OPS_DEBUG) out(e.stack);
    return EXIT.ERROR;
  }
  return EXIT.USAGE;
}

async function context(args, deps) {
  const file = args.deployment || deps.deploymentFile || defaultDeploymentPath();
  const dep = deps.deployment || readDeployment(file);
  const abis = deps.abis || loadAbis({ abiDir: args["abi-dir"], sdkDir: args["sdk-dir"] });
  let l2 = deps.l2;
  if (!l2) {
    const url = args["l2-rpc"] || process.env.EDMA_L2_RPC_URL;
    if (!url) throw new UsageError("no L2 RPC: give --l2-rpc <url> or set EDMA_L2_RPC_URL");
    l2 = new ethers.JsonRpcProvider(url, undefined, { staticNetwork: true });
  }
  let l1 = args["no-l1"] ? null : deps.l1;
  let l1Error = args["no-l1"] ? "--no-l1 given" : null;
  if (!l1 && !args["no-l1"]) {
    const url = args["l1-rpc"] || process.env.EDMA_L1_RPC_URL;
    if (url) l1 = new ethers.JsonRpcProvider(url, undefined, { staticNetwork: true });
    else l1Error = "no L1 RPC given (--l1-rpc or EDMA_L1_RPC_URL)";
  }
  const ctx = await makeContext(dep, { l2, l1, abis, signers: deps.signers, l1Error });
  ctx.deploymentFile = deps.deployment ? "(given in-process)" : file;
  return ctx;
}

// ─── verify-deployment ───────────────────────────────────────────────────────
async function runVerify(ctx, expected, args, opts, out, human) {
  const res = await verify.verifyDeployment(ctx, expected, { ...opts, writeCurrent: args["write-current"] });
  if (args.json) out(toJson(verify.toJsonResult(res, ctx)));
  else verify.render(res, human, ctx);
  return core.exitFor(res.findings, args.strict);
}

// ─── weekly-checks ───────────────────────────────────────────────────────────
function blockArg(v, what) {
  if (v === undefined || v === null || v === "") return undefined;
  if (!/^[0-9]+$/.test(String(v))) throw new UsageError(`${what}: not a block number: ${v}`);
  return Number(v);
}

function parseKeys(list) {
  const keys = {};
  for (const item of list || []) {
    const m = /^([\w.-]+)=(0x[0-9a-fA-F]{40})(?:@(l1|l2))?(?::([0-9.]+))?$/.exec(item);
    if (!m) throw new UsageError(`--key ${item}: expected name=0xaddress[@l1|@l2][:minEth]`);
    keys[m[1]] = { address: ethers.getAddress(m[2]), chain: m[3] || "l2", ...(m[4] ? { min: m[4] } : {}) };
  }
  return keys;
}

async function runWeekly(ctx, expected, args, opts, out, human) {
  const res = await weekly.weeklyChecks(ctx, expected, {
    ...opts, keys: parseKeys(args.key), deliveryGraceDays: args["delivery-grace-days"] ? Number(args["delivery-grace-days"]) : undefined,
    participantsSince: blockArg(args["participants-since"], "--participants-since"),
  });
  if (args.json) {
    out(toJson({ tool: "weekly-checks", network: ctx.networkName, chainId: ctx.chainId, l2Block: ctx.latest, l1ChainId: ctx.l1ChainId || null, expected, report: res.report, findings: [...res.findings] }));
  } else {
    weekly.render(res, human, ctx);
    verify.renderFindings(res.findings, human);
  }
  return core.exitFor(res.findings, args.strict);
}

// ─── write paths ─────────────────────────────────────────────────────────────
function writeMode(args) {
  if (args.send && args["dry-run"]) throw new UsageError("--send and --dry-run exclude each other");
  if (args.send && args["safe-batch"]) throw new UsageError("--send and --safe-batch exclude each other");
  return { send: Boolean(args.send), dry: !args.send, safeBatch: args["safe-batch"] || null };
}

async function signersFor(ctx, args, deps) {
  const s = { l2: (deps.signers || {}).l2 || null, l1: (deps.signers || {}).l1 || null };
  if (!s.l2) s.l2 = await calls.signerFromEnv(ctx.l2, { keyEnv: args["key-env"] || "EDMA_OPS_KEY", keystore: args.keystore });
  if (!s.l1 && ctx.l1) s.l1 = await calls.signerFromEnv(ctx.l1, { keyEnv: args["l1-key-env"] || "EDMA_OPS_L1_KEY", keystore: args["l1-keystore"] });
  return s;
}

/// Print / write / send a plan. Returns { results, written }.
async function execute(ctx, plan, args, mode, out, human, deps, { name, pipeline }) {
  const result = { results: [], written: [], unsent: [] };
  if (mode.dry || mode.safeBatch) await calls.simulate(ctx, plan);
  if (mode.dry) {
    human(`  plan (${plan.length} call${plan.length === 1 ? "" : "s"}), nothing sent${mode.safeBatch ? "; written as Safe batch(es)" : ""}:`);
    calls.renderCalls(plan, human);
  }
  if (mode.safeBatch && plan.length) {
    result.written = calls.writeSafeBatches(mode.safeBatch, plan, name);
    for (const w of result.written) human(`  Safe batch for ${w.senderRole} ${w.sender} on ${w.chain.toUpperCase()} (chain ${w.chainId}): ${w.count} call(s) → ${w.file}`);
  }
  if (mode.send && plan.length) {
    const signers = await signersFor(ctx, args, deps);
    for (const chain of ["l2", "l1"]) {
      const part = plan.filter((c) => c.chain === chain);
      if (!part.length) continue;
      if (!signers[chain]) {
        result.unsent.push(...part.map((c) => ({ call: c, reason: `no ${chain.toUpperCase()} key (${chain === "l2" ? "--key-env/EDMA_OPS_KEY or --keystore" : "--l1-key-env/EDMA_OPS_L1_KEY or --l1-keystore"})` })));
        continue;
      }
      human(`  sending ${part.length} call(s) on ${chain.toUpperCase()} from ${await signers[chain].getAddress()}${pipeline ? " (consecutive nonces, back to back)" : ""}:`);
      result.results.push(...(await calls.sendCalls(part, signers[chain], { mode: pipeline ? "pipeline" : "sequential", out: human })));
    }
    for (const u of result.unsent) human(`  NOT SENT ${u.call.contract}.${u.call.fn}: ${u.reason}`);
  }
  return result;
}

const callJson = (c) => ({ chain: c.chain, chainId: c.chainId, target: c.to, contract: c.contract, function: c.function, args: c.args, calldata: c.data, sender: c.sender, senderRole: c.senderRole, simulation: c.simulation, note: c.note });
const resultJson = (r) => ({ contract: r.call.contract, function: r.call.function, target: r.call.to, calldata: r.call.data, hash: r.hash, status: r.status, error: r.error });

// ─── pause-all ───────────────────────────────────────────────────────────────
async function runPause(ctx, expected, args, opts, out, human, deps) {
  const mode = writeMode(args);
  let only;
  try { only = args.only.length ? pause.selectSwitches(pause.PAUSE_ORDER, args.only) : null; } catch (e) { throw new UsageError(e.message); }
  const plan = await pause.planPause(ctx, { only, guardian: args.guardian || undefined, l1Guardian: args["l1-guardian"] || undefined });
  human(`pause-all — ${ctx.networkName} (chain ${ctx.chainId}); order: ${(only || pause.PAUSE_ORDER).join(", ")}; guardian ${plan.guardian}`);
  for (const s of plan.switches) human(`  ${s.name}: ${s.error ? `not readable (${s.error})` : s.paused ? "paused" : "not paused"}`);
  for (const s of plan.skipped) human(`  skip ${s.name}: ${s.reason}`);
  const ex = await execute(ctx, plan.calls, args, mode, out, human, deps, { name: "EDMA emergency pause", pipeline: true });
  const names = plan.switches.map((s) => s.name);
  let exit;
  let after = null;
  if (mode.send) {
    const v = await pause.verifySwitches(ctx, names, true, ex.results, [...plan.skipped, ...ex.unsent.map((u) => ({ name: u.call.contract, reason: u.reason }))]);
    after = v.after;
    human("  after:");
    for (const s of v.after) human(`    ${s.name}: ${s.error ? s.error : s.paused ? "paused ✓" : "NOT PAUSED"}`);
    verify.renderFindings(v.findings, human);
    exit = core.exitFor(v.findings);
    if (args.json) out(toJson({ tool: "pause-all", mode: "send", calls: plan.calls.map(callJson), results: ex.results.map(resultJson), unsent: ex.unsent.map((u) => ({ contract: u.call.contract, reason: u.reason })), skipped: plan.skipped, after, findings: [...v.findings] }));
    return exit;
  }
  const blocked = plan.skipped.filter((s) => s.reason !== "already paused");
  if (blocked.length) human(`  ${blocked.length} switch(es) cannot be paused by this plan: see "skip" above`);
  if (args.json) out(toJson({ tool: "pause-all", mode: mode.safeBatch ? "safe-batch" : "dry-run", calls: plan.calls.map(callJson), skipped: plan.skipped, switches: plan.switches, safeBatches: ex.written }));
  return blocked.length ? EXIT.FINDINGS : EXIT.OK;
}

// ─── unpause-all ─────────────────────────────────────────────────────────────
async function runUnpause(ctx, expected, args, opts, out, human, deps) {
  const mode = writeMode(args);
  let only;
  try { only = args.only.length ? pause.selectSwitches(pause.UNPAUSE_ORDER, args.only) : null; } catch (e) { throw new UsageError(e.message); }
  const picture = await roles.rolePicture(ctx, expected, opts);
  const plan = await pause.planUnpause(ctx, expected, { only, decision: args.decision, picture });
  human(`unpause-all — ${ctx.networkName} (chain ${ctx.chainId}); order: ${(only || pause.UNPAUSE_ORDER).join(", ")}; admin ${expected.admin}${ctx.c.L1EDSD ? `; L1 admin ${expected.l1.admin}` : ""}`);
  for (const s of plan.switches) human(`  ${s.name}: ${s.error ? `not readable (${s.error})` : s.paused ? "paused" : "not paused"}`);
  human("  preconditions:");
  for (const p of plan.preconditions) human(`    ${p.ok ? "✓" : "✗"} ${p.id} [${p.appliesTo}] ${p.text}`);
  if (plan.refused) {
    human(`  REFUSED: ${plan.failed.length} precondition(s) fail; nothing is sent or written`);
    if (args.json) out(toJson({ tool: "unpause-all", refused: true, preconditions: plan.preconditions, calls: plan.calls.map(callJson) }));
    return EXIT.REFUSED;
  }
  const ex = await execute(ctx, plan.calls, args, mode, out, human, deps, { name: "EDMA unpause (emergency-pause.md, money last)", pipeline: false });
  if (plan.calls.some((c) => c.contract === "L1EDSD")) human("  then replay every withdrawal that failed during the L1EDSD pause (L1CrossDomainMessenger.relayMessage; the relayer's stage 5)");
  if (mode.send) {
    const v = await pause.verifySwitches(ctx, plan.switches.map((s) => s.name), false, ex.results, ex.unsent.map((u) => ({ name: u.call.contract, reason: u.reason })));
    human("  after:");
    for (const s of v.after) human(`    ${s.name}: ${s.error ? s.error : s.paused ? "STILL PAUSED" : "unpaused ✓"}`);
    verify.renderFindings(v.findings, human);
    if (args.json) out(toJson({ tool: "unpause-all", mode: "send", preconditions: plan.preconditions, calls: plan.calls.map(callJson), results: ex.results.map(resultJson), after: v.after, findings: [...v.findings] }));
    return core.exitFor(v.findings);
  }
  if (args.json) out(toJson({ tool: "unpause-all", mode: mode.safeBatch ? "safe-batch" : "dry-run", preconditions: plan.preconditions, calls: plan.calls.map(callJson), skipped: plan.skipped, safeBatches: ex.written }));
  return EXIT.OK;
}

// ─── records-by-attestor ─────────────────────────────────────────────────────
async function runRecords(ctx, expected, args, opts, out, human, deps) {
  const attestor = core.addressArg(args.attestor || args._[0], "attestor");
  if (!attestor) throw new UsageError("give the attestor address (positional or --attestor)");
  let appId;
  try { appId = records.resolveApp(ctx.dep, args.app); } catch (e) { throw new UsageError(e.message); }
  const scanOpts = { ...opts, appId, toBlock: args["to-block"] };
  let found = await records.findRecords(ctx, attestor, scanOpts);
  let key = await records.keyState(ctx, attestor, opts);
  records.render(found, key, human, attestor);
  let f = records.recordFindings(found, key);
  const json = { tool: "records-by-attestor", attestor, appId: appId || null, scan: { from: found.from, to: found.to, events: found.scanned }, key, records: found.records };
  if (args["revoke-plan"]) {
    if (!args.incident) throw new UsageError("--revoke-plan needs --incident <INC-n> (the reason recorded on chain)");
    const mode = writeMode(args);
    const plan = await records.revokePlan(ctx, attestor, found, key, { incident: args.incident, records: args.records });
    // A revoked trade record does not stop the other milestones of its order (D-31): say so.
    const toRevoke = found.records.filter((r) => r.status === "VALID" && (!args.records.length || args.records.map((x) => x.toLowerCase()).includes(String(r.recordId).toLowerCase())));
    plan.notes.push(...(await settlements.notesForRevocations(ctx, toRevoke)));
    for (const n of plan.notes) human(`  NOTE: ${n}`);
    const ex = await execute(ctx, plan.calls, args, mode, out, human, deps, { name: `EDMA ${args.incident}: attestor ${attestor}`, pipeline: false });
    json.plan = plan.calls.map(callJson);
    json.notes = plan.notes;
    json.safeBatches = ex.written;
    if (mode.send) {
      json.results = ex.results.map(resultJson);
      found = await records.findRecords(ctx, attestor, scanOpts);
      key = await records.keyState(ctx, attestor, opts);
      f = records.recordFindings(found, key);
      json.after = { key, records: found.records };
      human("  after:");
      records.render(found, key, human, attestor);
    }
  }
  if (args.json) out(toJson({ ...json, findings: [...f] }));
  else verify.renderFindings(f, human);
  return core.exitFor(f, args.strict);
}

// ─── revoked-settlements ─────────────────────────────────────────────────────
async function runRevokedSettlements(ctx, expected, args, opts, out, human, deps) {
  for (const o of args.orders) if (!/^0x[0-9a-fA-F]{64}$/.test(o)) throw new UsageError(`--orders: not a bytes32 order id: ${o}`);
  const scanOpts = { ...opts, toBlock: blockArg(args["to-block"], "--to-block"), orders: args.orders };
  let found = await settlements.findRevokedSettlements(ctx, scanOpts);
  settlements.render(found, human);
  let f = settlements.settlementFindings(found);
  const json = { tool: "revoked-settlements", scan: { from: found.from, to: found.to, events: found.settledScanned }, orders: found.orders };
  if (args["freeze-plan"]) {
    if (!args.incident) throw new UsageError("--freeze-plan needs --incident <INC-n> (the reason recorded on chain)");
    const mode = writeMode(args);
    const calls = settlements.freezePlan(ctx, found, { incident: args.incident, operator: expected.operator });
    const ex = await execute(ctx, calls, args, mode, out, human, deps, { name: `EDMA ${args.incident}: freeze open milestones of orders with revoked records`, pipeline: false });
    json.plan = calls.map(callJson);
    json.safeBatches = ex.written;
    if (mode.send) {
      json.results = ex.results.map(resultJson);
      found = await settlements.findRevokedSettlements(ctx, scanOpts);
      f = settlements.settlementFindings(found);
      for (const u of ex.unsent) f.error("revoked-settlements", `${u.call.contract}.${u.call.fn} not sent: ${u.reason}`);
      json.after = { orders: found.orders };
      human("  after:");
      settlements.render(found, human);
    }
  } else if (args.send || args["safe-batch"]) {
    throw new UsageError("nothing to send: give --freeze-plan --incident <INC-n>");
  }
  if (args.json) out(toJson({ ...json, findings: [...f] }));
  else verify.renderFindings(f, human);
  return core.exitFor(f, args.strict);
}

// ─── participants ────────────────────────────────────────────────────────────
async function runParticipants(ctx, expected, args, opts, out, human, deps) {
  const list = (xs, what) => xs.map((x) => core.addressArg(x, what));
  const admit = list(args.admit, "--admit");
  const remove = list(args.remove, "--remove");
  const open = Boolean(args["open-transfers"]);
  if (open && (admit.length || remove.length)) throw new UsageError("--open-transfers stands alone: admit or remove in a separate plan");
  const both = admit.filter((a) => remove.some((r) => r === a));
  if (both.length) throw new UsageError(`in both --admit and --remove: ${both.join(", ")}`);
  if (args.force && !remove.length) throw new UsageError("--force applies to --remove only");
  if (!open && !admit.length && !remove.length) {
    if (args.send || args["safe-batch"]) throw new UsageError("nothing to send: give --admit, --remove or --open-transfers");
    return runParticipantsStatus(ctx, expected, args, opts, out, human);
  }
  const mode = writeMode(args);
  const plan = await participants.planParticipants(ctx, expected, { admit, remove, open, decision: args.decision, force: Boolean(args.force) });
  human(`participants — ${ctx.networkName} (chain ${ctx.chainId}); EDSD contract ${ctx.dep.contracts.EDSD}; transfers ${plan.state.transfersOpen ? "OPEN" : "CLOSED"}; sender: the admin Safe ${expected.admin}`);
  for (const line of plan.explain) human(`  ${line}`);
  for (const w of plan.warnings) human(`  ${w}`);
  for (const n of plan.notes) human(`  NOTE: ${n}`);
  for (const s of plan.skipped) human(`  skip ${s.action} ${s.account}: ${s.reason}`);
  const ex = await execute(ctx, plan.calls, args, mode, out, human, deps, { name: open ? "EDMA USDvf: open transfers (D-30, one-way)" : "EDMA USDvf participants", pipeline: false });
  const json = {
    tool: "participants", mode: mode.send ? "send" : mode.safeBatch ? "safe-batch" : "dry-run", transfersOpen: plan.state.transfersOpen,
    calls: plan.calls.map(callJson), skipped: plan.skipped, notes: plan.notes, warnings: plan.warnings, explain: plan.explain, safeBatches: ex.written,
  };
  const f = core.findings();
  for (const w of plan.warnings) f.warn("participants", w);
  if (mode.send) {
    const v = await participants.verifyParticipants(ctx, plan, { open });
    f.push(...v.findings);
    for (const u of ex.unsent) f.error("participants", `${u.call.contract}.${u.call.fn} not sent: ${u.reason}`);
    json.results = ex.results.map(resultJson);
    json.after = v.after;
    human("  after:");
    human(`    EDSD.transfersOpen(): ${v.after.transfersOpen}`);
    for (const a of v.after.accounts) human(`    EDSD.isParticipant(${a.account}): ${a.participant}`);
  }
  if (open) human("  next: deploy L1EDSD (script/bridge/deploy-l1-edsd.js), record it and closedLoop.transfersOpen in the address file, then start the bridge monitoring (routine-participants.md)");
  if (args.json) out(toJson({ ...json, findings: [...f] }));
  else verify.renderFindings(f, human);
  return core.exitFor(f, args.strict);
}

async function runParticipantsStatus(ctx, expected, args, opts, out, human) {
  const f = core.findings();
  const report = await participants.closedLoopChecks(ctx, expected, f, { ...opts, eventsSince: "scan" });
  if (args.json) {
    out(toJson({ tool: "participants", network: ctx.networkName, chainId: ctx.chainId, l2Block: ctx.latest, closedLoop: report, findings: [...f] }));
  } else {
    human(`participants — ${ctx.networkName} (chain ${ctx.chainId}), L2 block ${ctx.latest}; EDSD contract ${ctx.dep.contracts.EDSD}`);
    human(`  closed loop (D-30): ${participants.renderState(report)}`);
    if (report.supported && !report.transfersOpen) {
      for (const r of report.feeRecipients) human(`    ${r.who} ${r.address} (${r.source}): ${r.participant ? "participant" : "NOT a participant"}`);
      human(`    participants now (ParticipantSet since block ${report.scan.from}, confirmed with isParticipant): ${report.participants.length ? "" : "none"}`);
      for (const a of report.participants) human(`      ${a}`);
    }
    participants.renderEvents(report, human);
    verify.renderFindings(f, human);
  }
  return core.exitFor(f, args.strict);
}

if (require.main === module) {
  // process.exit: the JSON-RPC providers would otherwise keep the process alive.
  // The empty write's callback runs once everything before it is flushed (stdout may be a pipe).
  const exit = (code) => process.stdout.write("", () => process.exit(code));
  main(process.argv.slice(2)).then(exit, (e) => { console.error(e); exit(EXIT.ERROR); });
}

module.exports = { main, TOOLS, USAGE, parseKeys };
