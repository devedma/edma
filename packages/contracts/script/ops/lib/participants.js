// The USDvf closed loop (decision D-30): the participant list of the EDSD contract and the
// one-way `openTransfers`. Two uses:
//   · `closedLoopChecks` — the read-only checks shared by verify-deployment and weekly-checks:
//     whether transfers are open, the participants (from ParticipantSet events, confirmed with
//     isParticipant), the fee recipients (treasury, BurnReserve) admitted while closed, the
//     deployment file's `closedLoop` section against the chain, the events since a block;
//   · the `participants` tool (ops/runbooks/routine-participants.md): plan admissions, removals
//     and the opening as calls from the EDSD default admin (the admin Safe), with the checks the
//     runbook asks for before each.
// While closed, EDSD refuses any movement whose RECIPIENT is not a participant
// (`RecipientNotParticipant`); burns, the redemption escrow and a rejected redemption's return are
// exempt; the sender is never checked. Zero, the EDSD contract and the OP Stack predeploys
// (0x4200…0000–0x4200…07ff, the L2StandardBridge among them) can never be admitted.
const { ethers } = require("ethers");
const { same, isAddr, nonZero, msg, getLogsChunked, scanStart, findings, RefusedError } = require("./core");
const { makeCall } = require("./calls");

const PREDEPLOY_FIRST = BigInt("0x4200000000000000000000000000000000000000");
const PREDEPLOY_LAST = PREDEPLOY_FIRST + 0x7ffn;

/// The closed-loop part of the EDSD ABI. Merged into the EDSD ABI the tools were given when that
/// one predates D-30 (an SDK build not regenerated yet), so the tools work with either.
const CLOSED_LOOP_ABI = [
  "function admitParticipant(address account)",
  "function admitParticipants(address[] accounts)",
  "function removeParticipant(address account)",
  "function removeParticipants(address[] accounts)",
  "function openTransfers()",
  "function transfersOpen() view returns (bool)",
  "function isParticipant(address account) view returns (bool)",
  "event ParticipantSet(address indexed account, bool admitted)",
  "event TransfersOpened(address indexed by)",
  "error RecipientNotParticipant(address account)",
  "error ParticipantNotAllowed(address account)",
  "error TransfersAlreadyOpen()",
];
const EVENTS = new ethers.Interface(CLOSED_LOOP_ABI.filter((x) => x.startsWith("event")));
const READ = new ethers.Interface([
  ...CLOSED_LOOP_ABI.filter((x) => x.includes(" view ")),
  "function lockedOf(address account) view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "function defaultAdmin() view returns (address)",
]);
const SETTLEMENT_READ = new ethers.Interface(["function treasury() view returns (address)", "function burnReserve() view returns (address)"]);
const RESERVE_READ = new ethers.Interface([
  "function openBuybacks() view returns (uint256[])",
  "function getBuyback(uint256 id) view returns ((uint8 state, address to, uint64 openedAt, uint64 dueAt, uint64 resolvedAt, uint256 edsdAmount, uint256 edmBought, uint256 edmBurned, uint256 priceE18, bytes32 ref, bytes32 resolveRef, uint256 edsdCovered))",
]);

/// ctx.abis.EDSD with every closed-loop fragment it lacks. Idempotent.
function withClosedLoopAbi(ctx) {
  if (ctx._closedLoopAbi) return;
  const abi = [...(ctx.abis.EDSD || [])];
  const have = new ethers.Interface(abi);
  for (const frag of CLOSED_LOOP_ABI) {
    const f = ethers.Fragment.from(frag);
    const exists = f.type === "function" ? have.getFunction(f.name) : f.type === "event" ? have.getEvent(f.name) : have.getError(f.name);
    if (!exists) abi.push(JSON.parse(f.format("json")));
  }
  ctx.abis = { ...ctx.abis, EDSD: abi };
  ctx._closedLoopAbi = true;
}

const edsdReader = (ctx) => new ethers.Contract(ctx.dep.contracts.EDSD, READ, ctx.l2);

/// Why `account` can never be a participant (null when it can): what ParticipantNotAllowed refuses.
function notAllowedReason(ctx, account) {
  if (!isAddr(account)) return "not an address";
  if (same(account, ethers.ZeroAddress)) return "the zero address";
  if (same(account, ctx.dep.contracts.EDSD)) return "the EDSD contract itself";
  const n = BigInt(account);
  if (n >= PREDEPLOY_FIRST && n <= PREDEPLOY_LAST) {
    return `an OP Stack predeploy (0x4200…0000–0x4200…07ff${same(account, "0x4200000000000000000000000000000000000010") ? "; this is the L2StandardBridge: while closed nothing may be bridged" : ""})`;
  }
  return null;
}

/// { supported, transfersOpen, error }. `supported` false: the EDSD contract predates D-30.
async function readClosedLoop(ctx) {
  try {
    return { supported: true, transfersOpen: await edsdReader(ctx).transfersOpen(), error: null };
  } catch (e) {
    return { supported: false, transfersOpen: null, error: msg(e) };
  }
}

/// The accounts that receive fees and must stay participants while closed: the treasury and the
/// BurnReserve as TradeSettlement has them, and as expected / as the deployment file names them
/// when those differ. [{ who, address, source }]
async function feeRecipients(ctx, expected = {}) {
  const out = [];
  const add = (who, address, source) => {
    if (!nonZero(address)) return;
    if (out.some((x) => x.who === who && same(x.address, address))) return;
    out.push({ who, address: ethers.getAddress(address), source });
  };
  const c = ctx.dep.contracts || {};
  if (isAddr(c.TradeSettlement)) {
    const s = new ethers.Contract(c.TradeSettlement, SETTLEMENT_READ, ctx.l2);
    try { add("treasury", await s.treasury(), "TradeSettlement.treasury()"); } catch (_) { /* not readable: file below */ }
    try { add("BurnReserve", await s.burnReserve(), "TradeSettlement.burnReserve()"); } catch (_) { /* idem */ }
  }
  add("treasury", expected.treasury || (ctx.dep.accounts || {}).treasury, "expected treasury");
  add("BurnReserve", c.BurnReserve, "contracts.BurnReserve");
  return out;
}

/// Every ParticipantSet / TransfersOpened of the EDSD contract in [fromBlock, toBlock], and the
/// current participants (every account ever named, confirmed with isParticipant).
async function scanParticipants(ctx, { fromBlock, toBlock, chunk }) {
  const edsd = edsdReader(ctx);
  const logs = await getLogsChunked(ctx.l2, {
    address: ctx.dep.contracts.EDSD, topics: [[EVENTS.getEvent("ParticipantSet").topicHash, EVENTS.getEvent("TransfersOpened").topicHash]],
  }, fromBlock, toBlock, chunk);
  const events = [];
  const named = [];
  for (const l of logs) {
    const ev = EVENTS.parseLog(l);
    if (ev.name === "ParticipantSet") {
      const account = ethers.getAddress(ev.args.account);
      events.push({ block: l.blockNumber, tx: l.transactionHash, event: "ParticipantSet", account, admitted: ev.args.admitted });
      if (!named.some((a) => same(a, account))) named.push(account);
    } else {
      events.push({ block: l.blockNumber, tx: l.transactionHash, event: "TransfersOpened", by: ethers.getAddress(ev.args.by) });
    }
  }
  const participants = [];
  for (const a of named) if (await edsd.isParticipant(a)) participants.push(a);
  return { from: Number(fromBlock), to: Number(toBlock), events, participants, everNamed: named };
}

/// The closed-loop checks of verify-deployment and weekly-checks. Adds findings to `f`; returns
/// the report. opts: { fromBlock, chunk, eventsSince } (eventsSince: list the events from that
/// block; "scan": from where the participant scan starts).
async function closedLoopChecks(ctx, expected, f, opts = {}) {
  const C = "closed-loop";
  const file = ctx.dep.closedLoop || null;
  const state = await readClosedLoop(ctx);
  const report = { supported: state.supported, transfersOpen: state.transfersOpen, file };
  if (!state.supported) {
    f.warn(C, `closed loop: EDSD.transfersOpen() not readable (${state.error}): an EDSD contract from before D-30, nothing checked`);
    return report;
  }
  const edsd = edsdReader(ctx);
  const start = await scanStart(ctx, opts);
  const scan = await scanParticipants(ctx, { fromBlock: start.block, toBlock: ctx.latest, chunk: opts.chunk });
  report.participants = scan.participants;
  report.scan = { from: scan.from, how: start.how, to: scan.to, events: scan.events.length };
  if (opts.eventsSince !== undefined && opts.eventsSince !== null && opts.eventsSince !== "") {
    const since = opts.eventsSince === "scan" ? scan.from : Number(opts.eventsSince);
    report.eventsSince = since;
    // the events since a block the full scan may not cover (a --participants-since before --from-block)
    report.events = since >= scan.from ? scan.events.filter((e) => e.block >= since)
      : (await scanParticipants(ctx, { fromBlock: since, toBlock: ctx.latest, chunk: opts.chunk })).events;
  }
  report.feeRecipients = [];
  for (const r of await feeRecipients(ctx, expected)) {
    const participant = await edsd.isParticipant(r.address);
    report.feeRecipients.push({ ...r, participant });
  }
  const bridge = ctx.dep.bridge || null;
  const hasL1Edsd = Boolean(bridge && isAddr(bridge.L1EDSD));
  if (file && typeof file.transfersOpen === "boolean" && file.transfersOpen !== state.transfersOpen) {
    if (state.transfersOpen) f.warn(C, "closed loop: the deployment file records transfersOpen false, EDSD.transfersOpen() is true: update closedLoop.transfersOpen in the address file (routine-participants.md, \"Open transfers\")");
    else f.error(C, "closed loop: the deployment file records transfersOpen true, EDSD.transfersOpen() is false: a wrong file or a wrong address of the EDSD contract");
  }
  if (state.transfersOpen) {
    if (!hasL1Edsd) f.warn(C, "closed loop ended (EDSD.transfersOpen() true) but the deployment names no L1EDSD: deploy it (script/bridge/deploy-l1-edsd.js) and record bridge.L1EDSD, then start the bridge monitoring (routine-participants.md)");
    return report;
  }
  for (const r of report.feeRecipients) {
    if (!r.participant) {
      f.error(C, `closed loop: the ${r.who} ${r.address} (${r.source}) is not a participant: TradeSettlement.settle reverts RecipientNotParticipant on every fee — admit it (routine-participants.md)`);
    }
  }
  for (const a of (file && Array.isArray(file.participants) ? file.participants : [])) {
    if (!isAddr(a) || report.feeRecipients.some((r) => same(r.address, a))) continue;
    if (!(await edsd.isParticipant(a))) f.warn(C, `closed loop: ${a}, admitted by the deployment (closedLoop.participants), is no longer a participant`);
  }
  if (hasL1Edsd) f.warn(C, `closed loop: the deployment names an L1EDSD (${bridge.L1EDSD}) while USDvf is closed: nothing can be bridged until EDSD.openTransfers() (the L2StandardBridge is never a participant)`);
  return report;
}

/// One line for the human summaries.
function renderState(r) {
  if (!r) return "not checked";
  if (!r.supported) return "the EDSD contract has no closed loop (deployed before D-30)";
  if (r.transfersOpen) return "transfers OPEN (the participant list is no longer read)";
  const fee = (r.feeRecipients || []).map((x) => `${x.who} ${x.participant ? "✓" : "✗ NOT a participant"}`).join(", ");
  return `CLOSED; ${(r.participants || []).length} participant(s)${fee ? `; ${fee}` : ""}`;
}

function renderEvents(r, out, indent = "    ") {
  if (!r || !r.events) return;
  out(`${indent}ParticipantSet / TransfersOpened since block ${r.eventsSince}: ${r.events.length ? "" : "none"}`);
  for (const e of r.events) {
    out(`${indent}  block ${e.block} ${e.event === "ParticipantSet" ? `${e.admitted ? "admitted" : "removed "} ${e.account}` : `TransfersOpened by ${e.by}`}  tx ${e.tx}`);
  }
}

// ─── The participants tool ───────────────────────────────────────────────────
/// Plan the calls. req: { admit: [addr], remove: [addr], open: bool, decision, force, admin }.
/// Returns { state, calls, skipped: [{ account, reason }], notes: [..], warnings: [..], explain: [..] }.
/// Throws RefusedError for what the runbook forbids (a predeploy, a fee recipient without
/// --force, opening without the owner's decision, opening twice).
async function planParticipants(ctx, expected, req) {
  withClosedLoopAbi(ctx);
  const state = await readClosedLoop(ctx);
  if (!state.supported) throw new RefusedError(`the EDSD contract ${ctx.dep.contracts.EDSD} has no closed loop (transfersOpen() not readable: ${state.error}); nothing to plan`);
  const edsd = edsdReader(ctx);
  const address = ctx.dep.contracts.EDSD;
  const admin = req.admin || expected.admin;
  const sender = { sender: admin, senderRole: "admin Safe (default admin of the EDSD contract)" };
  const calls = [], skipped = [], notes = [], warnings = [], explain = [];
  try {
    const onChain = await edsd.defaultAdmin();
    if (!same(onChain, admin)) warnings.push(`EDSD.defaultAdmin() is ${onChain}, not the expected admin ${admin}: the plan names ${admin} as sender and will not execute from it`);
  } catch (_) { /* simulation tells */ }

  if (req.open) {
    if (state.transfersOpen) throw new RefusedError("transfers are already open (EDSD.transfersOpen() is true; a second openTransfers reverts TransfersAlreadyOpen)");
    if (!req.decision || !String(req.decision).trim()) {
      throw new RefusedError("opening transfers is one-way and needs the owner's recorded decision: give --decision <ref> (routine-participants.md, \"Open transfers\")");
    }
    explain.push(
      "EDSD.openTransfers() ends the USDvf closed loop FOR GOOD: there is no function to close it again.",
      "From then on ANY address can receive USDvf (the participant list is no longer read): transfers to anyone, and bridging to Ethereum through the L2StandardBridge.",
      `Owner's decision: ${req.decision}.`,
      "Afterwards: deploy L1EDSD (script/bridge/deploy-l1-edsd.js), record bridge.L1EDSD and closedLoop.transfersOpen true in the address file, grant the L1EDSD guardian PAUSER_ROLE, then start the bridge monitoring (chain exporter EdmaBridgeSupplyInvariantViolated, keeper bridge checks, relayer source edsd-bridge).",
    );
    calls.push(makeCall(ctx, { contract: "EDSD", address, fn: "openTransfers", ...sender, note: `one-way: ends the closed loop (decision ${req.decision})` }));
    return { state, calls, skipped, notes, warnings, explain };
  }

  if (state.transfersOpen) notes.push("transfers are OPEN: the participant list is no longer read; changing it has no effect on who can receive USDvf");
  const fee = await feeRecipients(ctx, expected);

  // removals first, then admissions (an account in both lists is refused by the caller)
  const toRemove = [];
  for (const a of req.remove || []) {
    if (!(await edsd.isParticipant(a))) { skipped.push({ account: a, action: "remove", reason: "not a participant" }); continue; }
    const recipients = fee.filter((r) => same(r.address, a));
    if (recipients.length && !state.transfersOpen) {
      const what = recipients.map((r) => `the ${r.who} (${r.source})`).join(" and ");
      if (!req.force) {
        throw new RefusedError(`${a} is ${what}: removing it makes every TradeSettlement.settle revert (RecipientNotParticipant)${recipients.some((r) => r.who === "treasury") ? " and BurnReserve.sweepAfterCap to it fail" : ""}. Never remove the treasury or the BurnReserve while closed; --force only after changing TradeSettlement.setTreasury / setBurnReserve`);
      }
      warnings.push(`WARNING: ${a} is ${what}: TradeSettlement.settle reverts RecipientNotParticipant until another participant receives the fees (planned because of --force)`);
    }
    const locked = await edsd.lockedOf(a);
    if (locked > 0n) notes.push(`${a} holds ${ethers.formatUnits(locked, 6)} USDvf locked: its locks still release to it (the sender is never checked), and it can redeem or pay participants; it can no longer receive anything else`);
    const desks = await openBuybacksTo(ctx, a);
    if (desks.length) notes.push(`${a} is the buyback desk of open buyback(s) ${desks.join(", ")}: closing or cancelling them pulls USDvf FROM it (still works); a new buyback to it reverts`);
    toRemove.push(a);
  }
  const toAdmit = [];
  for (const a of req.admit || []) {
    const why = notAllowedReason(ctx, a);
    if (why) throw new RefusedError(`${a} can never be a participant: ${why} (the EDSD contract reverts ParticipantNotAllowed)`);
    if (await edsd.isParticipant(a)) { skipped.push({ account: a, action: "admit", reason: "already a participant" }); continue; }
    if ((await ctx.l2.getCode(a)) !== "0x") notes.push(`${a} is a contract: check it is the wallet or Safe the KYC record names and that it can hand USDvf on`);
    toAdmit.push(a);
  }
  if (toRemove.length === 1) calls.push(makeCall(ctx, { contract: "EDSD", address, fn: "removeParticipant", args: [toRemove[0]], ...sender }));
  else if (toRemove.length > 1) calls.push(makeCall(ctx, { contract: "EDSD", address, fn: "removeParticipants", args: [toRemove], ...sender }));
  if (toAdmit.length === 1) calls.push(makeCall(ctx, { contract: "EDSD", address, fn: "admitParticipant", args: [toAdmit[0]], ...sender }));
  else if (toAdmit.length > 1) calls.push(makeCall(ctx, { contract: "EDSD", address, fn: "admitParticipants", args: [toAdmit], ...sender }));
  return { state, calls, skipped, notes, warnings, explain, toAdmit, toRemove };
}

/// Ids of the OPEN buybacks whose desk (`to`) is `account`.
async function openBuybacksTo(ctx, account) {
  const c = (ctx.dep.contracts || {}).BurnReserve;
  if (!isAddr(c)) return [];
  try {
    const r = new ethers.Contract(c, RESERVE_READ, ctx.l2);
    const ids = await r.openBuybacks();
    const out = [];
    for (const id of ids) if (same((await r.getBuyback(id)).to, account)) out.push(id.toString());
    return out;
  } catch (_) {
    return [];
  }
}

/// After sending: the wanted state read back. Returns { after, findings }.
async function verifyParticipants(ctx, plan, req) {
  const edsd = edsdReader(ctx);
  const f = findings();
  const after = { transfersOpen: await edsd.transfersOpen(), accounts: [] };
  if (req.open && !after.transfersOpen) f.error("participants", "EDSD.transfersOpen() is still false");
  for (const a of plan.toAdmit || []) {
    const p = await edsd.isParticipant(a);
    after.accounts.push({ account: a, participant: p });
    if (!p) f.error("participants", `${a} is not a participant after the admission`);
  }
  for (const a of plan.toRemove || []) {
    const p = await edsd.isParticipant(a);
    after.accounts.push({ account: a, participant: p });
    if (p) f.error("participants", `${a} is still a participant after the removal`);
  }
  return { after, findings: f };
}

module.exports = {
  CLOSED_LOOP_ABI, PREDEPLOY_FIRST, PREDEPLOY_LAST, withClosedLoopAbi, notAllowedReason, readClosedLoop, feeRecipients,
  scanParticipants, closedLoopChecks, renderState, renderEvents, planParticipants, verifyParticipants, openBuybacksTo,
};
