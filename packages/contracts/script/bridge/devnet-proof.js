// ── EDMA bridge — proof on the local devnet's REAL bridge contracts ─────────────
// Local devnet only (L1 chain 900, L2 chain 741): it refuses any other pair of chains.
// It deploys only new contracts (L1EDSD, a stand-in L1 EDM, L1EDMBurnLedger, L2EDM), sends its
// transactions from one otherwise unused account of the public test mnemonic
// (BRIDGE_DEV_INDEX, default 27), and leaves every existing contract and balance as it found
// it: the EDSD it uses is borrowed from the devnet treasury (public dev account #5) in the
// first step and returned in the last.
//
// One step per run (BRIDGE_PROOF_STEP); the L2→L1 legs between the steps are relayed with the
// existing relayer (script/relay). devnet-proof.sh runs the whole sequence. State and results
// are kept in <out>/bridge-proof.json.
//
//   setup        fund the account on L1, deploy L1EDSD, borrow EDSD
//   out          bridge EDSD L2 → L1                               → relay
//   back         check the L1 balance, bridge part back L1 → L2, wait for it to land
//   locked       what can be shown about locked balances on this devnet
//   pause-out    bridge out again, then pause L1EDSD               → relay (the message FAILS)
//   unpause      unpause L1EDSD                                    → relay (replay succeeds)
//   edm          deploy stand-in EDM + ledger + L2EDM, deposit, burn on L2, withdraw, report → relay
//   edm-check    the L1 ledger and the escrow after the relay
//   cleanup      bridge all L1EDSD back, return the borrowed EDSD, final balances
const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const { ethers } = hre;
const B = require("./lib");

const STEP = process.env.BRIDGE_PROOF_STEP;
const OUT = process.env.EDMA_OUT_DIR;
const STATE_FILE = OUT ? path.join(OUT, "bridge-proof.json") : null;
// minGasLimit: to L2 (deposits) B.DEPOSIT_GAS_LIMIT, to Ethereum B.BRIDGE_GAS_LIMIT (sized for Amsterdam, D-27).
const GAS = B.DEPOSIT_GAS_LIMIT;
const GAS_TO_L1 = B.BRIDGE_GAS_LIMIT;
const u = (n) => ethers.parseUnits(String(n), 6);
const e = (n) => ethers.parseUnits(String(n), 18);
const fmt6 = (x) => ethers.formatUnits(x, 6);
const fmt18 = (x) => ethers.formatUnits(x, 18);
const BORROW = u(100);
const OUT_1 = u(60);
const BACK_1 = u(25);
const OUT_2 = u(10);
const TREASURY_INDEX = 5;

const plain = (_, v) => (typeof v === "bigint" ? v.toString() : v);
const load = () => (STATE_FILE && fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) : { steps: {}, txs: [] });
const save = (s) => fs.writeFileSync(STATE_FILE, JSON.stringify(s, plain, 2) + "\n");
const line = (m = "") => console.log(m);

/// Name of the custom error a failed simulated call carries (decoded with `iface`), else its first line.
function revertName(err, iface) {
  const candidates = [err.data, err.info && err.info.error && err.info.error.data, err.error && err.error.data, err.error && err.error.error && err.error.error.data];
  const inText = /0x[0-9a-fA-F]{8,}/.exec(String(err.message || ""));
  if (inText) candidates.push(inText[0]);
  for (const data of candidates) {
    if (typeof data !== "string" || data.length < 10) continue;
    try { return iface.parseError(data).name; } catch (_) { /* next */ }
  }
  return String(err.shortMessage || err.message || err).split("\n")[0];
}

function must(condition, what) {
  if (!condition) throw new Error(`CHECK FAILED: ${what}`);
  line(`   ✓ ${what}`);
}

async function waitFor(what, read, done, seconds = 240) {
  const start = Date.now();
  for (;;) {
    const value = await read();
    if (done(value)) {
      line(`   … ${what}: after ${Math.round((Date.now() - start) / 1000)} s`);
      return value;
    }
    if (Date.now() - start > seconds * 1000) throw new Error(`timed out after ${seconds} s waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

async function main() {
  if (!STATE_FILE) throw new Error("run with --out <dir> (EDMA_OUT_DIR): the proof keeps its state there");
  const o = await B.optionsFromEnv(hre);
  if (o.l1ChainId !== 900 || o.l2ChainId !== 741) throw new Error(`this script is for the local devnet only (L1 900, L2 741), not L1 ${o.l1ChainId} / L2 ${o.l2ChainId}`);
  const state = load();
  const me = o.l1Signer.address;
  const l1 = o.l1Signer.provider;
  const l2 = o.l2Provider;
  const { l1Signer, l2Signer } = o;
  const edsdAddr = o.edsd || B.edsdFromDeployment(741);
  const edsd = await ethers.getContractAt("EDSD", edsdAddr, l2Signer);
  const l1Bridge = new ethers.Contract(o.l1Bridge, B.BRIDGE_ABI, l1Signer);
  const l2Bridge = new ethers.Contract(B.L2_STANDARD_BRIDGE, B.BRIDGE_ABI, l2Signer);
  const treasury = B.devWallet(TREASURY_INDEX).connect(l2);
  const l1Edsd = state.l1Edsd ? await ethers.getContractAt("L1EDSD", state.l1Edsd.address, l1Signer) : null;

  const record = async (label, chain, txPromise) => {
    const tx = await txPromise;
    const receipt = await tx.wait();
    if (receipt.status !== 1) throw new Error(`${label}: transaction ${receipt.hash} reverted`);
    state.txs.push({ step: STEP, label, chain, hash: receipt.hash, block: receipt.blockNumber, gasUsed: receipt.gasUsed });
    line(`   tx ${receipt.hash}  (${chain} block ${receipt.blockNumber}, gas ${receipt.gasUsed})  ${label}`);
    return receipt;
  };
  const snapshot = async () => {
    const s = {
      l2: { meEdsd: await edsd.balanceOf(me), treasuryEdsd: await edsd.balanceOf(treasury.address), bridgeEdsd: await edsd.balanceOf(B.L2_STANDARD_BRIDGE), edsdTotalSupply: await edsd.totalSupply(), edsdTotalLocked: await edsd.totalLocked() },
    };
    if (state.l1Edsd) {
      const t = await ethers.getContractAt("L1EDSD", state.l1Edsd.address, l1Signer);
      s.l1 = { meL1Edsd: await t.balanceOf(me), l1EdsdTotalSupply: await t.totalSupply() };
      s.l2.escrowForPair = await l2Bridge.deposits(edsdAddr, state.l1Edsd.address);
    }
    return s;
  };
  const show = (s) => {
    line(`   L2: account ${fmt6(s.l2.meEdsd)} USDvf · treasury ${fmt6(s.l2.treasuryEdsd)} · L2 bridge holds ${fmt6(s.l2.bridgeEdsd)} · USDvf total supply ${fmt6(s.l2.edsdTotalSupply)}`);
    if (s.l1) line(`   L1: account ${fmt6(s.l1.meL1Edsd)} L1EDSD · L1EDSD total supply ${fmt6(s.l1.l1EdsdTotalSupply)} · escrow for the pair on L2 ${fmt6(s.l2.escrowForPair)}`);
  };

  line(`── step ${STEP} — account ${me} (dev #${process.env.BRIDGE_DEV_INDEX || B.DEFAULT_DEV_INDEX}), L1 bridge ${o.l1Bridge}`);
  // USDvf crosses the bridge only once it is open (decision D-30): on a devnet deployed closed (the
  // default) neither the borrowed USDvf nor the bridge-out could reach this account or the bridge.
  if (!(await B.edsdTransfersOpen(l2, edsdAddr))) {
    throw new Error(
      "USDvf is closed (D-30): the admin must call openTransfers() first. This proof bridges USDvf, so it needs a devnet " +
        "deployed with EDSD_TRANSFERS=open (or the admin's openTransfers() on this one). Nothing was sent."
    );
  }

  if (STEP === "setup") {
    if (state.steps.setup) throw new Error("setup was already run (bridge-proof.json exists): use a fresh --out directory");
    must((await l1.getTransactionCount(me)) === 0 && (await l2.getTransactionCount(me)) === 0, `account ${me} has never sent a transaction on either chain`);
    state.account = me;
    state.before = await snapshot();
    show(state.before);
    if ((await l1.getBalance(me)) < ethers.parseEther("1")) {
      const deployer = B.devWallet(0).connect(l1);
      await record(`fund ${me} with 5 ETH on L1 from the deployer`, "L1", deployer.sendTransaction({ to: me, value: ethers.parseEther("5") }));
    }
    const r = await B.deployL1EDSD(hre, { l1Signer, l2Provider: l2, l1Bridge: o.l1Bridge, edsd: edsdAddr, guardian: me, adminDelay: 0n, log: line });
    state.l1Edsd = r;
    state.txs.push({ step: STEP, label: "deploy L1EDSD", chain: "L1", hash: r.deployTx, block: r.deployBlock });
    state.txs.push({ step: STEP, label: "grant PAUSER_ROLE on L1EDSD", chain: "L1", hash: r.guardianTx });
    must((await edsd.balanceOf(treasury.address)) >= BORROW, `the devnet treasury ${treasury.address} holds at least ${fmt6(BORROW)} free USDvf to lend`);
    await record(`treasury lends ${fmt6(BORROW)} USDvf to ${me}`, "L2", edsd.connect(treasury).transfer(me, BORROW));
    must((await edsd.freeBalanceOf(me)) === BORROW, `the account holds ${fmt6(BORROW)} free USDvf on L2`);
  } else if (STEP === "out") {
    const before = await snapshot();
    await record("approve the L2StandardBridge", "L2", edsd.approve(B.L2_STANDARD_BRIDGE, OUT_1));
    const r = await record(`L2StandardBridge.bridgeERC20To(EDSD, L1EDSD, self, ${fmt6(OUT_1)})`, "L2", l2Bridge.bridgeERC20To(edsdAddr, state.l1Edsd.address, me, OUT_1, GAS_TO_L1, "0x"));
    state.out1 = r.hash;
    const after = await snapshot();
    show(after);
    must(after.l2.meEdsd === before.l2.meEdsd - OUT_1, `the account's USDvf fell by ${fmt6(OUT_1)}`);
    must(after.l2.bridgeEdsd === before.l2.bridgeEdsd + OUT_1 && after.l2.escrowForPair === OUT_1, `the L2 bridge escrowed ${fmt6(OUT_1)} USDvf for the pair (deposits(EDSD, L1EDSD))`);
    must(after.l2.edsdTotalSupply === before.l2.edsdTotalSupply, "USDvf total supply on L2 is unchanged");
    must(after.l1.l1EdsdTotalSupply === 0n, "nothing exists on L1 before the withdrawal is finalized");
    line(`RELAY ${r.hash}`);
  } else if (STEP === "back") {
    let s = await snapshot();
    show(s);
    must(s.l1.meL1Edsd === OUT_1 && s.l1.l1EdsdTotalSupply === OUT_1, `after the relay the account holds ${fmt6(OUT_1)} L1EDSD on L1 (total supply ${fmt6(OUT_1)})`);
    must(s.l1.l1EdsdTotalSupply === s.l2.escrowForPair, "L1EDSD total supply == USDvf escrowed for the pair on L2");
    must((await l1Edsd.allowance(me, o.l1Bridge)) === 0n, "no allowance to the L1 bridge is needed (it burns from its caller)");
    const l2Before = s.l2.meEdsd;
    await record(`L1StandardBridge.bridgeERC20To(L1EDSD, USDvf, self, ${fmt6(BACK_1)})`, "L1", l1Bridge.bridgeERC20To(state.l1Edsd.address, edsdAddr, me, BACK_1, GAS, "0x"));
    must((await l1Edsd.totalSupply()) === OUT_1 - BACK_1, `L1EDSD burned at once on L1: total supply ${fmt6(OUT_1 - BACK_1)}`);
    await waitFor("the deposit to land on L2", () => edsd.balanceOf(me), (b) => b === l2Before + BACK_1);
    s = await snapshot();
    show(s);
    must(s.l2.meEdsd === l2Before + BACK_1, `the account received ${fmt6(BACK_1)} USDvf back on L2`);
    must(s.l1.l1EdsdTotalSupply === s.l2.escrowForPair && s.l2.escrowForPair === OUT_1 - BACK_1, `L1EDSD total supply == escrow == ${fmt6(OUT_1 - BACK_1)}`);
    must(s.l2.edsdTotalSupply === BigInt(state.before.l2.edsdTotalSupply), "USDvf total supply on L2 is what it was before the proof");
  } else if (STEP === "locked") {
    const totalLocked = await edsd.totalLocked();
    state.locked = { totalLocked, note: null };
    line(`   EDSD.totalLocked() on the devnet: ${fmt6(totalLocked)}`);
    if (totalLocked === 0n) {
      state.locked.note = "no locked USDvf exists on the devnet (every lock of the demo was released or reclaimed): a locked balance cannot be offered to the real bridge without a new funded order";
      line(`   ${state.locked.note}`);
    }
    // What CAN be shown on the real bridge: it moves EDSD by transferFrom, and EDSD's own
    // transfer rule decides. An amount above the balance is refused by EDSD inside the bridge call.
    const balance = await edsd.balanceOf(me);
    await (await edsd.approve(B.L2_STANDARD_BRIDGE, balance + 1n)).wait();
    let reason = null;
    try {
      await l2Bridge.bridgeERC20To.staticCall(edsdAddr, state.l1Edsd.address, me, balance + 1n, GAS_TO_L1, "0x");
    } catch (err) {
      reason = revertName(err, edsd.interface);
    }
    await (await edsd.approve(B.L2_STANDARD_BRIDGE, 0)).wait();
    state.locked.overBalance = reason;
    must(reason !== null, `the real L2StandardBridge refuses ${fmt6(balance + 1n)} USDvf from a wallet holding ${fmt6(balance)}: USDvf reverts inside transferFrom (${reason})`);
  } else if (STEP === "pause-out") {
    // Safe to run again after an interruption (or after the devnet dropped unsafe L2 blocks):
    // the withdrawal is sent only if the recorded one is not on the L2 chain, the pause only if needed.
    const known = state.out2 ? await l2.getTransactionReceipt(state.out2) : null;
    if (known && known.status === 1) {
      line(`   the withdrawal ${state.out2} is on the L2 chain (block ${known.blockNumber}): not sending it again`);
    } else {
      if (state.out2) line(`   the withdrawal ${state.out2} recorded earlier is no longer on the L2 chain: sending it again`);
      if ((await edsd.allowance(me, B.L2_STANDARD_BRIDGE)) < OUT_2) await record("approve the L2StandardBridge", "L2", edsd.approve(B.L2_STANDARD_BRIDGE, OUT_2));
      const r = await record(`L2StandardBridge.bridgeERC20To(EDSD, L1EDSD, self, ${fmt6(OUT_2)})`, "L2", l2Bridge.bridgeERC20To(edsdAddr, state.l1Edsd.address, me, OUT_2, GAS_TO_L1, "0x"));
      state.out2 = r.hash;
    }
    state.out2SupplyBefore = await l1Edsd.totalSupply();
    if (!(await l1Edsd.paused())) await record("L1EDSD.pause() by the guardian", "L1", l1Edsd.pause());
    must(await l1Edsd.paused(), "L1EDSD is paused");
    let reason = null;
    save(state); // the withdrawal is sent and the token paused: keep that even if a check below fails
    try { await l1Bridge.bridgeERC20To.staticCall(state.l1Edsd.address, edsdAddr, me, 1n, GAS, "0x"); } catch (err) {
      reason = revertName(err, l1Edsd.interface);
    }
    state.pausedBridgeBack = reason;
    must(reason !== null, `while L1EDSD is paused the real L1StandardBridge cannot bridge back (${reason})`);
    line(`RELAY ${state.out2}`);
  } else if (STEP === "unpause") {
    const s = await snapshot();
    show(s);
    must(s.l1.l1EdsdTotalSupply === BigInt(state.out2SupplyBefore), `the paused withdrawal minted nothing on L1 (total supply still ${fmt6(s.l1.l1EdsdTotalSupply)})`);
    must(s.l2.escrowForPair === s.l1.l1EdsdTotalSupply + OUT_2, `its ${fmt6(OUT_2)} USDvf wait in the L2 escrow`);
    await record("L1EDSD.unpause() by the admin", "L1", l1Edsd.unpause());
    line(`RELAY ${state.out2}`);
  } else if (STEP === "edm") {
    const s = await snapshot();
    must(s.l1.l1EdsdTotalSupply === s.l2.escrowForPair, `after the replay: L1EDSD total supply == escrow == ${fmt6(s.l2.escrowForPair)}`);
    const r = await B.deployEdmBridge(hre, { l1Signer, l2Signer, l1Bridge: o.l1Bridge, name: "EDMA (devnet proof)", symbol: "EDM", withLedger: true, log: line });
    state.edm = r;
    for (const [label, chain, hash] of [["deploy stand-in L1 EDM", "L1", r.l1Edm.deployTx], ["deploy L1EDMBurnLedger", "L1", r.ledger.deployTx], ["deploy L2EDM", "L2", r.l2Edm.deployTx], ["ledger.setL2Token", "L1", r.ledger.setL2TokenTx]]) {
      state.txs.push({ step: STEP, label, chain, hash });
    }
    const l1Edm = new ethers.Contract(r.l1Edm.address, [...B.TOKEN_ABI, "function approve(address,uint256) returns (bool)"], l1Signer);
    const l2Edm = await ethers.getContractAt("L2EDM", r.l2Edm.address, l2Signer);
    await record("approve the L1StandardBridge for 1,000 EDM", "L1", l1Edm.approve(o.l1Bridge, e(1000)));
    await record("L1StandardBridge.bridgeERC20To(EDM, L2EDM, self, 1000)", "L1", l1Bridge.bridgeERC20To(r.l1Edm.address, r.l2Edm.address, me, e(1000), GAS, "0x"));
    await waitFor("the EDM deposit to land on L2", () => l2Edm.balanceOf(me), (b) => b === e(1000));
    must((await l2Edm.totalSupply()) === e(1000) && (await l1Bridge.deposits(r.l1Edm.address, r.l2Edm.address)) === e(1000), "1,000 EDM minted on L2 by the real L2StandardBridge; 1,000 escrowed by the L1 bridge");
    await record("L2EDM.burn(400) by the holder", "L2", l2Edm["burn(uint256)"](e(400)));
    must((await l2Edm.totalSupply()) === e(600) && (await l2Edm.totalBurned()) === e(400), "L2 total supply fell to 600; totalBurned() == 400");
    const w = await record("L2StandardBridge.withdraw(L2EDM, 100) — a normal withdrawal", "L2", new ethers.Contract(B.L2_STANDARD_BRIDGE, ["function withdraw(address,uint256,uint32,bytes) payable"], l2Signer).withdraw(r.l2Edm.address, e(100), GAS_TO_L1, "0x"));
    must((await l2Edm.totalSupply()) === e(500) && (await l2Edm.totalBridgedOut()) === e(100), "the bridge burned 100 for the withdrawal: L2 total supply 500");
    const rep = await record(`L2EDM.reportBurned(${B.BURN_REPORT_GAS_LIMIT})`, "L2", l2Edm.reportBurned(B.BURN_REPORT_GAS_LIMIT));
    state.edmWithdraw = w.hash;
    state.edmReport = rep.hash;
    line(`RELAY ${w.hash} ${rep.hash}`);
  } else if (STEP === "edm-check") {
    const r = state.edm;
    const ledger = await ethers.getContractAt("L1EDMBurnLedger", r.ledger.address, l1Signer);
    const l1Edm = new ethers.Contract(r.l1Edm.address, B.TOKEN_ABI, l1);
    const l2Edm = await ethers.getContractAt("L2EDM", r.l2Edm.address, l2Signer);
    const v = {
      l1TotalSupply: await l1Edm.totalSupply(), l1Escrow: await l1Bridge.deposits(r.l1Edm.address, r.l2Edm.address), l1BridgeBalance: await l1Edm.balanceOf(o.l1Bridge),
      l1Account: await l1Edm.balanceOf(me), l2TotalSupply: await l2Edm.totalSupply(), l2TotalBurned: await l2Edm.totalBurned(),
      ledgerBurnedOnL2: await ledger.burnedOnL2(), ledgerEffectiveTotalSupply: await ledger.effectiveTotalSupply(), ledgerEscrowedNotBurned: await ledger.escrowedNotBurned(),
    };
    state.edmResult = v;
    for (const [k, x] of Object.entries(v)) line(`   ${k.padEnd(28)} ${fmt18(x)}`);
    must(v.ledgerBurnedOnL2 === e(400), "the L1 ledger received the counter through the real messenger: burnedOnL2 == 400");
    must(v.l1Escrow === e(900) && v.l1Escrow === v.l2TotalSupply + v.l2TotalBurned, "L1 escrow (900) == L2 total supply (500) + burned on L2 (400)");
    must(v.l1TotalSupply === e(500_000_000), "L1 totalSupply() is unchanged (500,000,000): the burn is not visible there");
    must(v.ledgerEffectiveTotalSupply === e(500_000_000) - e(400), "ledger.effectiveTotalSupply() == 500,000,000 − 400");
    must(v.l1Account === e(500_000_000) - e(900), "the withdrawn 100 EDM came back to the account on L1");
  } else if (STEP === "cleanup") {
    let s = await snapshot();
    show(s);
    const rest = s.l1.meL1Edsd;
    const l2Before = s.l2.meEdsd;
    if (rest > 0n) {
      await record(`L1StandardBridge.bridgeERC20To(L1EDSD, USDvf, self, ${fmt6(rest)}) — everything back`, "L1", l1Bridge.bridgeERC20To(state.l1Edsd.address, edsdAddr, me, rest, GAS, "0x"));
      await waitFor("the deposit to land on L2", () => edsd.balanceOf(me), (b) => b === l2Before + rest);
    }
    must((await edsd.balanceOf(me)) === BORROW, `the account holds the borrowed ${fmt6(BORROW)} USDvf again`);
    await record(`return ${fmt6(BORROW)} USDvf to the treasury`, "L2", edsd.transfer(treasury.address, BORROW));
    s = await snapshot();
    show(s);
    state.after = s;
    must(s.l1.l1EdsdTotalSupply === 0n && s.l2.escrowForPair === 0n, "L1EDSD total supply == escrow for the pair == 0");
    must(s.l2.treasuryEdsd === BigInt(state.before.l2.treasuryEdsd), `treasury balance as before the proof (${fmt6(s.l2.treasuryEdsd)} USDvf)`);
    must(s.l2.bridgeEdsd === BigInt(state.before.l2.bridgeEdsd), "the L2 bridge's USDvf balance as before the proof");
    must(s.l2.edsdTotalSupply === BigInt(state.before.l2.edsdTotalSupply) && s.l2.edsdTotalLocked === BigInt(state.before.l2.edsdTotalLocked), "USDvf total supply and total locked as before the proof");
    must(s.l2.meEdsd === 0n, "the account holds no USDvf");
  } else {
    throw new Error(`BRIDGE_PROOF_STEP must be one of setup, out, back, locked, pause-out, unpause, edm, edm-check, cleanup; got: ${STEP}`);
  }

  state.steps[STEP] = { at: new Date().toISOString(), l1Block: await l1.getBlockNumber(), l2Block: await l2.getBlockNumber() };
  save(state);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
