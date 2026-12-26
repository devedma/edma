// Step 7 I/J — the bridge tokens on the rehearsal chain (op-contracts v9 StandardBridge).
//   node smoke-bridge.js out    J: stand-in EDM deposited L1→L2 to the operator; EDSD from the
//                                  supplier into the BurnReserve; a buyback opened and closed: the
//                                  EDM is burned IN SUPPLY (BurnReserve's EDM is L2EDM)
//                               I: USDvf open (EDSD_TRANSFERS=open): the supplier sends EDSD L2→L1
//                                  through the L2StandardBridge (the withdrawal is then relayed by
//                                  script/relay, source edsd-bridge);
//                                  USDvf closed (the default, decision D-30): there is no L1EDSD;
//                                  the same bridge-out, simulated, must revert
//                                  RecipientNotParticipant(L2StandardBridge) — nothing to relay
//   node smoke-bridge.js back   I: (open only) after the relay, L1EDSD is in the supplier's L1 wallet
//                                  and backed by the L2 escrow; part of it goes back L1→L2 and
//                                  arrives as EDSD. Closed: nothing to do, says so
// The mode is read from chain (EDSD.transfersOpen()) and must agree with the deployment file.
// Writes /run/smoke/bridge.json (merged across both phases).
const fs = require("fs");
const { ethers, context, send, waitFor, readJson, writeJson, eventsOf, PREDEPLOYS } = require("./lib");
const common = require("/contracts/script/lib/common.js");

const ERC20 = [
  "function balanceOf(address) view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function approve(address, uint256) returns (bool)",
  "function transfer(address, uint256) returns (bool)",
  "function lockedOf(address) view returns (uint256)",
];
const CLOSED_LOOP = [
  "function transfersOpen() view returns (bool)",
  "function isParticipant(address) view returns (bool)",
  "error RecipientNotParticipant(address account)",
];
const L2EDM = [...ERC20, "function totalBurned() view returns (uint256)", "function lastReportedBurned() view returns (uint256)", "function BURN_LEDGER() view returns (address)"];
const BRIDGE = [
  "function bridgeERC20To(address _localToken, address _remoteToken, address _to, uint256 _amount, uint32 _minGasLimit, bytes _extraData)",
  "function deposits(address, address) view returns (uint256)",
];
const RESERVE = [
  "function openBuyback(uint256 edsdAmount, address to, bytes32 ref) returns (uint256 id)",
  "function closeBuyback(uint256 id, uint256 edmAmount, bytes32 purchaseRef) returns (uint256 edmBurned)",
  "function minBuybackAmount() view returns (uint256)",
  "function maxBuybackAmount() view returns (uint256)",
  "function periodAllowance() view returns (uint256)",
  "function minEdmFor(uint256 edsdAmount) view returns (uint256)",
  "event BuybackOpened(uint256 indexed id, address indexed operator, address indexed to, uint256 edsdAmount, bytes32 ref, uint64 dueAt)",
  "event BuybackClosed(uint256 indexed id, address indexed operator, uint256 edsdCovered, uint256 edmBought, uint256 edmBurned, uint256 priceE18, bytes32 purchaseRef, bool destroyedInSupply, bool late)",
];
// minGasLimit: deposits (L1 → L2) 200,000; withdrawals to Ethereum 450,000, sized for Amsterdam
// (script/bridge/lib.js BRIDGE_GAS_LIMIT, decision D-27).
const GAS = 200_000;
const GAS_TO_L1 = 450_000;
const OUT = "/run/smoke/bridge.json";

async function phaseOut(c, d, b, out) {
  const deployerL1 = c.wallet("EDMA_DEPLOYER", c.l1), deployerL2 = c.wallet("EDMA_DEPLOYER", c.l2);
  const operator = c.wallet("EDMA_OPERATOR", c.l2), opAddr = c.address("EDMA_OPERATOR");
  const supplierL2 = c.wallet("TEST_SUPPLIER", c.l2), supplier = c.address("TEST_SUPPLIER");
  const l1Edm = new ethers.Contract(b.edm.l1Edm.address, ERC20, deployerL1);
  const l2Edm = new ethers.Contract(b.edm.l2Edm.address, L2EDM, operator);
  const edsd = new ethers.Contract(d.contracts.EDSD, ERC20, supplierL2);
  const reserve = new ethers.Contract(d.contracts.BurnReserve, RESERVE, operator);
  const l1Bridge = new ethers.Contract(c.l1Addresses.L1StandardBridgeProxy, BRIDGE, deployerL1);
  if (String(d.burn.edm).toLowerCase() !== b.edm.l2Edm.address.toLowerCase()) throw new Error("BurnReserve's EDM is not the L2EDM of script/bridge");

  console.log("[J1] Stand-in EDM L1→L2 to the operator through the L1StandardBridge");
  const edmAmount = ethers.parseUnits("10000", 18);
  const before = await l2Edm.balanceOf(opAddr);
  await send("approve L1StandardBridge for 10,000 EDM (L1)", l1Edm.approve(l1Bridge.target, edmAmount));
  const dep = await send("L1StandardBridge.bridgeERC20To(EDM → L2EDM, operator, 10,000)", l1Bridge.bridgeERC20To(l1Edm.target, l2Edm.target, opAddr, edmAmount, GAS, "0x"));
  const t = Date.now();
  await waitFor("the EDM deposit on L2", async () => (await l2Edm.balanceOf(opAddr)) >= before + edmAmount, { timeout: 240 });
  out.edmDeposit = { l1Tx: dep.hash, l1Gas: dep.gasUsed, seconds: Math.round((Date.now() - t) / 1000) };
  console.log(`     ✓ 10,000 EDM on L2 after ${out.edmDeposit.seconds} s`);

  console.log("[J2] A buyback with L2EDM: USDvf into the reserve, open, close → EDM burned in supply");
  if ((await c.l2.getBalance(supplier)) < ethers.parseEther("0.005")) {
    await send("L2 gas money for TEST_SUPPLIER", deployerL2.sendTransaction({ to: supplier, value: ethers.parseEther("0.01") }));
  }
  const minAmount = await reserve.minBuybackAmount();
  const free = (await edsd.balanceOf(supplier)) - (await edsd.lockedOf(supplier));
  const amount = minAmount; // the smallest legal buyback
  const reserveHas = await edsd.balanceOf(d.contracts.BurnReserve);
  if (reserveHas < amount) {
    const top = amount - reserveHas;
    if (free < top + ethers.parseUnits("100", 6)) throw new Error(`the supplier has ${ethers.formatUnits(free, 6)} free USDvf; ${ethers.formatUnits(top, 6)} are needed for the reserve plus 100 for the bridge`);
    await send(`supplier tops the reserve up with ${ethers.formatUnits(top, 6)} USDvf (fees alone are below the minimum buyback)`, edsd.transfer(d.contracts.BurnReserve, top));
  }
  const supplyBefore = await l2Edm.totalSupply();
  const ref = common.id(`rehearsal-buyback:${Date.now()}`);
  const opened = await send(`openBuyback(${ethers.formatUnits(amount, 6)} USDvf → treasury as off-ramp)`, reserve.openBuyback(amount, c.address("EDMA_TREASURY"), ref));
  const id = eventsOf(reserve, opened).find((e) => e.name === "BuybackOpened").args.id;
  const edm = await reserve.minEdmFor(amount);
  await send(`approve BurnReserve for ${ethers.formatUnits(edm, 18)} L2EDM`, l2Edm.approve(reserve.target, edm));
  const closed = await send(`closeBuyback(#${id}, ${ethers.formatUnits(edm, 18)} EDM)`, reserve.closeBuyback(id, edm, common.id(`fills:${id}`)));
  const ev = eventsOf(reserve, closed).find((e) => e.name === "BuybackClosed");
  const supplyAfter = await l2Edm.totalSupply();
  if (!ev.args.destroyedInSupply) throw new Error("the burn did not happen in supply (EDM moved to the sink?)");
  if (supplyBefore - supplyAfter !== ev.args.edmBurned) throw new Error(`L2EDM supply fell by ${supplyBefore - supplyAfter}, the buyback burned ${ev.args.edmBurned}`);
  out.buyback = {
    id, edsd: amount, edmBurned: ev.args.edmBurned, destroyedInSupply: ev.args.destroyedInSupply, openTx: opened.hash, closeTx: closed.hash,
    closeGas: closed.gasUsed, totalBurned: await l2Edm.totalBurned(), lastReportedBurned: await l2Edm.lastReportedBurned(),
  };
  console.log(`     ✓ ${ethers.formatUnits(ev.args.edmBurned, 18)} EDM burned in supply; L2EDM.totalBurned ${ethers.formatUnits(out.buyback.totalBurned, 18)} (reported so far: ${ethers.formatUnits(out.buyback.lastReportedBurned, 18)}); the keeper reports it`);

  const l2Bridge = new ethers.Contract(PREDEPLOYS.L2StandardBridge, BRIDGE, supplierL2);
  const amt = ethers.parseUnits("100", 6);
  if (!(await transfersOpen(c, d))) {
    console.log("[I1] USDvf is CLOSED (D-30): no L1EDSD; a bridge-out of 100 USDvf must revert RecipientNotParticipant(L2StandardBridge)");
    if (b.l1Edsd && b.l1Edsd.address) throw new Error(`USDvf is closed but bridge-addresses.json names an L1EDSD ${b.l1Edsd.address}`);
    const loop = new ethers.Contract(d.contracts.EDSD, CLOSED_LOOP, c.l2);
    if (await loop.isParticipant(l2Bridge.target)) throw new Error("the L2StandardBridge is a USDvf participant: the token must refuse it");
    // With the allowance given, the only thing that can stop the bridge's pull is the closed loop.
    await send("approve L2StandardBridge for 100 USDvf", edsd.approve(l2Bridge.target, amt));
    const before = await edsd.balanceOf(supplier);
    let revert = null;
    try {
      await l2Bridge.bridgeERC20To.staticCall(d.contracts.EDSD, ethers.ZeroAddress, supplier, amt, GAS_TO_L1, "0x");
    } catch (e) {
      revert = decodeRevert(e, loop.interface);
    }
    const expected = `RecipientNotParticipant(${ethers.getAddress(PREDEPLOYS.L2StandardBridge)})`;
    if (revert !== expected) throw new Error(`the bridge-out of closed USDvf ${revert === null ? "did NOT revert" : `reverted ${revert}`}; expected ${expected}`);
    if ((await edsd.balanceOf(supplier)) !== before) throw new Error("the supplier's USDvf balance changed");
    out.edsdOut = { closed: true, simulated: true, amount: amt, revert, l2Escrow: await l2Bridge.deposits(d.contracts.EDSD, ethers.ZeroAddress) };
    console.log(`     ✓ refused (simulated, not sent): ${revert}; nothing to relay for USDvf`);
    return;
  }
  console.log("[I1] USDvf L2→L1: the supplier bridges 100 USDvf to its own L1 address (L2StandardBridge.bridgeERC20To)");
  await send("approve L2StandardBridge for 100 USDvf", edsd.approve(l2Bridge.target, amt));
  const w = await send("bridgeERC20To(USDvf → L1EDSD, 100)", l2Bridge.bridgeERC20To(d.contracts.EDSD, b.l1Edsd.address, supplier, amt, GAS_TO_L1, "0x"));
  out.edsdOut = { l2Tx: w.hash, l2Gas: w.gasUsed, amount: amt, escrow: await l2Bridge.deposits(d.contracts.EDSD, b.l1Edsd.address) };
  console.log(`     ✓ withdrawal initiated (L2 tx ${w.hash}); USDvf held by the L2 bridge for L1EDSD: ${ethers.formatUnits(out.edsdOut.escrow, 6)}`);
}

async function phaseBack(c, d, b, out) {
  if (!(await transfersOpen(c, d))) {
    console.log("[I2/I3] USDvf is CLOSED (D-30): no L1EDSD, nothing was bridged out — nothing to bring back");
    if (!out.edsdOut || out.edsdOut.closed !== true) throw new Error("phase out did not record the refused bridge-out of closed USDvf");
    return;
  }
  const supplier = c.address("TEST_SUPPLIER");
  const supplierL1 = c.wallet("TEST_SUPPLIER", c.l1);
  const l1Edsd = new ethers.Contract(b.l1Edsd.address, ERC20, supplierL1);
  const edsd = new ethers.Contract(d.contracts.EDSD, ERC20, c.l2);
  const l2Bridge = new ethers.Contract(PREDEPLOYS.L2StandardBridge, BRIDGE, c.l2);
  const onL1 = await l1Edsd.balanceOf(supplier);
  if (onL1 < out.edsdOut.amount) throw new Error(`the supplier holds ${ethers.formatUnits(onL1, 6)} L1EDSD on L1: the withdrawal was not relayed`);
  console.log(`[I2] L1EDSD on L1: ${ethers.formatUnits(onL1, 6)} in the supplier's wallet, supply ${ethers.formatUnits(await l1Edsd.totalSupply(), 6)}`);
  if ((await c.l1.getBalance(supplier)) < ethers.parseEther("0.01")) {
    await send("L1 gas money for TEST_SUPPLIER", c.wallet("EDMA_DEPLOYER", c.l1).sendTransaction({ to: supplier, value: ethers.parseEther("0.05") }));
  }
  console.log("[I3] 40 L1EDSD back L1→L2 (L1StandardBridge.bridgeERC20To; the bridge burns L1EDSD, the L2 bridge releases USDvf)");
  const back = ethers.parseUnits("40", 6);
  const before = await edsd.balanceOf(supplier);
  const l1Bridge = new ethers.Contract(c.l1Addresses.L1StandardBridgeProxy, BRIDGE, supplierL1);
  const r = await send("bridgeERC20To(L1EDSD → USDvf, 40)", l1Bridge.bridgeERC20To(b.l1Edsd.address, d.contracts.EDSD, supplier, back, GAS, "0x"));
  const t = Date.now();
  await waitFor("the USDvf deposit on L2", async () => (await edsd.balanceOf(supplier)) >= before + back, { timeout: 240 });
  const supply = await l1Edsd.totalSupply(), escrow = await l2Bridge.deposits(d.contracts.EDSD, b.l1Edsd.address);
  if (supply !== escrow) throw new Error(`L1EDSD supply ${supply} differs from the L2 escrow ${escrow}`);
  out.edsdBack = { l1Tx: r.hash, l1Gas: r.gasUsed, amount: back, seconds: Math.round((Date.now() - t) / 1000), l1EdsdSupply: supply, escrow };
  console.log(`     ✓ 40 USDvf back on L2 after ${out.edsdBack.seconds} s; L1EDSD supply ${ethers.formatUnits(supply, 6)} = L2 escrow ${ethers.formatUnits(escrow, 6)}`);
}

/// EDSD.transfersOpen() on chain; it must agree with the deployment file (closedLoop, D-30).
async function transfersOpen(c, d) {
  const open = await new ethers.Contract(d.contracts.EDSD, CLOSED_LOOP, c.l2).transfersOpen();
  const recorded = d.closedLoop ? d.closedLoop.transfersOpen : undefined;
  if (open !== recorded) throw new Error(`USDvf transfersOpen() is ${open} on chain, the deployment file records ${JSON.stringify(d.closedLoop)}`);
  return open;
}

/// "ErrorName(args)" of a failed eth_call, decoded with `iface`.
function decodeRevert(e, iface) {
  const inMessage = /return data: (0x[0-9a-fA-F]+)/.exec(String(e?.message || ""));
  const data = [e?.data, e?.data?.data, e?.error?.data, e?.info?.error?.data, inMessage && inMessage[1]]
    .find((x) => typeof x === "string" && x.startsWith("0x") && x.length >= 10);
  if (!data) return String(e?.shortMessage || e?.message || e).split("\n")[0];
  try {
    const parsed = iface.parseError(data);
    return `${parsed.name}(${parsed.args.join(", ")})`;
  } catch (_) {
    return `revert data ${data.slice(0, 74)}`;
  }
}

async function main() {
  const phase = process.argv[2];
  if (!["out", "back"].includes(phase)) throw new Error("usage: smoke-bridge.js out|back");
  const c = await context();
  const d = readJson("/run/edma/addresses.json");
  const b = readJson("/run/edma/bridge-addresses.json");
  const out = fs.existsSync(OUT) ? readJson(OUT) : {};
  if (phase === "out") await phaseOut(c, d, b, out);
  else {
    if (out.edsdOut) out.edsdOut.amount = BigInt(out.edsdOut.amount);
    await phaseBack(c, d, b, out);
  }
  writeJson(OUT, out);
  console.log(`\n✓ bridge smoke (${phase}) passed`);
}

main().catch((e) => { console.error(`\n✗ bridge smoke failed: ${e.message}`); process.exit(1); });
