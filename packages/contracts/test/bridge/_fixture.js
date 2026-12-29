// Shared fixture of test/bridge: two mock messengers and two mock StandardBridges (ports of the
// OP Stack code paths, see src/bridge/test/MockStandardBridge.sol and
// src/export/test/MockCrossDomainMessenger.sol), the real EDSD and BurnReserve, and the bridge
// tokens. Hardhat runs one chain; "L1" and "L2" are two sets of contracts on it.
const { ethers } = require("hardhat");

const id = (s) => ethers.id(s);
const u = (n) => ethers.parseUnits(String(n), 6); // EDSD
const e = (n) => ethers.parseUnits(String(n), 18); // EDM
const GAS = 200_000; // minGasLimit of bridge messages in the tests
// Gas of a relaying transaction, given explicitly: estimation is unreliable for a call whose
// result (relayed or failed) depends on the gas it is given.
const RELAY_GAS = 3_000_000;
const ADMIN_DELAY = 86400;
const EDM_SUPPLY = e(500_000_000);

const IFACE = {
  ERC165: "0x01ffc9a7",
  INVALID: "0xffffffff",
  OPTIMISM_MINTABLE: "0xec4fc8e3", // remoteToken ^ bridge ^ mint ^ burn
  LEGACY_MINTABLE: "0x1d1d8b63", // l1Token ^ mint ^ burn
};

/// XOR of the selectors of `signatures`, as type(I).interfaceId computes it.
function interfaceId(signatures) {
  let x = 0n;
  for (const s of signatures) x ^= BigInt(ethers.id(s).slice(0, 10));
  return ethers.toBeHex(x, 4);
}

/// `signer` as if its chain had another id (everything else is the in-process chain): the
/// deployment code decides its safety rails by the chain id it reads.
const providerOnChain = (chainId) => new Proxy(ethers.provider, {
  get(target, prop) {
    if (prop === "getNetwork") return async () => ({ chainId: BigInt(chainId), name: "fake" });
    const value = target[prop];
    return typeof value === "function" ? value.bind(target) : value;
  },
});
const signerOnChain = (signer, chainId) => {
  const provider = providerOnChain(chainId);
  return new Proxy(signer, { get: (t, p, receiver) => (p === "provider" ? provider : Reflect.get(t, p, receiver)) });
};

async function deployBridgeFixture() {
  const [admin, guardian, minter, alice, bob, carol, operator, offRamp, stranger, newAdmin] = await ethers.getSigners();
  const deploy = async (name, ...args) => (await ethers.getContractFactory(name)).deploy(...args);

  // Messengers: each relays what was sent into the other.
  const l1Messenger = await deploy("MockCrossDomainMessenger");
  const l2Messenger = await deploy("MockCrossDomainMessenger");
  await l1Messenger.setOther(await l2Messenger.getAddress());
  await l2Messenger.setOther(await l1Messenger.getAddress());

  const l1Bridge = await deploy("MockStandardBridge", await l1Messenger.getAddress());
  const l2Bridge = await deploy("MockStandardBridge", await l2Messenger.getAddress());
  await l1Bridge.setOtherBridge(await l2Bridge.getAddress());
  await l2Bridge.setOtherBridge(await l1Bridge.getAddress());

  // ── Part A: EDSD (real, L2) and L1EDSD
  const edsd = await deploy("EDSD", admin.address, 0);
  await edsd.connect(admin).grantRole(await edsd.CONTROLLER_ROLE(), minter.address);
  await edsd.connect(admin).grantRole(await edsd.PAUSER_ROLE(), guardian.address);
  await edsd.connect(admin).grantRole(await edsd.REDEEMER_ROLE(), admin.address);
  // L1EDSD exists only once USDvf is open to the outside (D-30): these tests describe that state.
  // The closed loop (the bridge refused while closed) is tested in test/settlement/EDSDClosedLoop.test.js.
  await edsd.connect(admin).openTransfers();

  const l1Edsd = await deploy(
    "L1EDSD", await l1Bridge.getAddress(), await edsd.getAddress(), "USD Verified (bridged)", "USDvf", admin.address, ADMIN_DELAY
  );
  await l1Edsd.connect(admin).grantRole(await l1Edsd.PAUSER_ROLE(), guardian.address);

  // ── Part B: stand-in L1 EDM, ledger, L2EDM
  const l1Edm = await deploy("StandInL1EDM", EDM_SUPPLY); // all of it with `admin` (the deployer)
  const ledger = await deploy(
    "L1EDMBurnLedger", await l1Messenger.getAddress(), await l1Bridge.getAddress(), await l1Edm.getAddress()
  );
  const l2Edm = await deploy(
    "L2EDM", await l2Bridge.getAddress(), await l1Edm.getAddress(), await l2Messenger.getAddress(),
    await ledger.getAddress(), "EDMA", "EDM"
  );
  await ledger.setL2Token(await l2Edm.getAddress());

  const f = {
    admin, guardian, minter, alice, bob, carol, operator, offRamp, stranger, newAdmin,
    l1Messenger, l2Messenger, l1Bridge, l2Bridge, edsd, l1Edsd, l1Edm, ledger, l2Edm,
    addr: {
      edsd: await edsd.getAddress(), l1Edsd: await l1Edsd.getAddress(), l1Edm: await l1Edm.getAddress(),
      l2Edm: await l2Edm.getAddress(), l1Bridge: await l1Bridge.getAddress(), l2Bridge: await l2Bridge.getAddress(),
      ledger: await ledger.getAddress(), l1Messenger: await l1Messenger.getAddress(), l2Messenger: await l2Messenger.getAddress(),
    },
  };
  let lockSeq = 0;

  /// Locked EDSD in `holder`'s wallet (as TradeSettlement.fundOrder does). Returns the lock id.
  f.mintLocked = async (holder, amount) => {
    const lockId = id(`lock:${++lockSeq}`);
    await edsd.connect(minter).mintLocked(holder.address ?? holder, lockId, amount, id("payment"));
    return lockId;
  };
  /// Free EDSD in `holder`'s wallet (minted locked, then released with no fee).
  f.mintFree = async (holder, amount) => {
    const lockId = await f.mintLocked(holder, amount);
    await edsd.connect(minter).release(lockId, [], []);
  };

  // ── Bridging helpers. Each returns the index of the message in the sending messenger.
  /// EDSD L2 → L1 (approve + L2StandardBridge.bridgeERC20To).
  f.edsdOut = async (from, amount, to = from) => {
    await edsd.connect(from).approve(f.addr.l2Bridge, amount);
    await l2Bridge.connect(from).bridgeERC20To(f.addr.edsd, f.addr.l1Edsd, to.address ?? to, amount, GAS, "0x");
    return (await l2Messenger.sentCount()) - 1n;
  };
  /// L1EDSD L1 → L2 (L1StandardBridge.bridgeERC20To; no approval needed).
  f.edsdIn = async (from, amount, to = from) => {
    await l1Bridge.connect(from).bridgeERC20To(f.addr.l1Edsd, f.addr.edsd, to.address ?? to, amount, GAS, "0x");
    return (await l1Messenger.sentCount()) - 1n;
  };
  /// EDM L1 → L2 (approve + L1StandardBridge.bridgeERC20To).
  f.edmIn = async (from, amount, to = from) => {
    await l1Edm.connect(from).approve(f.addr.l1Bridge, amount);
    await l1Bridge.connect(from).bridgeERC20To(f.addr.l1Edm, f.addr.l2Edm, to.address ?? to, amount, GAS, "0x");
    return (await l1Messenger.sentCount()) - 1n;
  };
  /// EDM L2 → L1 (L2StandardBridge.bridgeERC20To; the bridge burns, no approval needed).
  f.edmOut = async (from, amount, to = from) => {
    await l2Bridge.connect(from).bridgeERC20To(f.addr.l2Edm, f.addr.l1Edm, to.address ?? to, amount, GAS, "0x");
    return (await l2Messenger.sentCount()) - 1n;
  };
  /// Deliver message `index` (sent on L2) on L1: first call finalizes, later calls replay.
  f.relayToL1 = (index, by = stranger) => l1Messenger.connect(by).relayMessage(index, { gasLimit: RELAY_GAS });
  /// Deliver message `index` (sent on L1) on L2.
  f.relayToL2 = (index, by = stranger) => l2Messenger.connect(by).relayMessage(index, { gasLimit: RELAY_GAS });
  /// Deposit EDM for `to` on L2 and deliver it.
  f.fundEdmOnL2 = async (to, amount) => {
    await f.relayToL2(await f.edmIn(admin, amount, to));
  };
  return f;
}

/// The real BurnReserve on EDSD + L2EDM, an operator holding L2 EDM, and EDSD in the reserve.
async function deployWithReserve() {
  const f = await deployBridgeFixture();
  const DAY = 86400;
  // One buyback may take up to the whole period cap (10,000 EDSD); the buybacks of the tests are
  // well above any minimum size derived from the cap.
  f.reserve = await (await ethers.getContractFactory("BurnReserve")).deploy(
    f.addr.edsd, f.addr.l2Edm, f.admin.address, ADMIN_DELAY, u(10_000), 7 * DAY, u(10_000), 30 * DAY
  );
  f.addr.reserve = await f.reserve.getAddress();
  f.sink = await f.reserve.sink();
  await f.reserve.connect(f.admin).setMinEdmPerEdsd(e(2)); // at least 2 EDM per EDSD
  await f.reserve.connect(f.admin).grantRole(await f.reserve.OPERATOR_ROLE(), f.operator.address);
  // Fees: 10,000 free EDSD in the reserve.
  await f.mintFree(f.alice, u(10_000));
  await f.edsd.connect(f.alice).transfer(f.addr.reserve, u(10_000));
  // The operator's EDM comes from Ethereum through the bridge.
  await f.fundEdmOnL2(f.operator, e(100_000));
  await f.l2Edm.connect(f.operator).approve(f.addr.reserve, ethers.MaxUint256);
  return f;
}

/// Deterministic pseudo-random numbers (mulberry32), so a failing run can be repeated.
function prng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (n) => Math.floor(next() * n), pick: (list) => list[Math.floor(next() * list.length)] };
}

module.exports = { id, u, e, GAS, RELAY_GAS, ADMIN_DELAY, EDM_SUPPLY, IFACE, interfaceId, signerOnChain, deployBridgeFixture, deployWithReserve, prng };
