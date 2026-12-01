// The end-to-end demo scenario, run in-process on a deployment made by the deploy script:
// script/lib/demo.js is exactly what script/demo.js executes on the devnet. Every end balance
// the demo claims is read back here from the contracts, independently of the demo's own checks.
const { expect } = require("chai");
const hre = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const { available, load, describeWithScripts, quiet } = require("./_lib");

const { ethers } = hre;
const deployLib = available ? load("lib/deploy.js") : {};
const demoLib = available ? load("lib/demo.js") : {};
const wrapper = available ? load("demo.js") : {};

const usd = (n) => ethers.parseUnits(String(n), 6);
const edmUnits = (n) => ethers.parseUnits(String(n), 18);

async function contractsOf(d) {
  const c = d.contracts;
  const at = (n, a) => ethers.getContractAt(n, a);
  return {
    registry: await at("PoVRegistry", c.PoVRegistry),
    oneClaim: await at("OneClaimLedger", c.OneClaimLedger),
    gate: await at("PoVGate", c.PoVGate),
    edsd: await at("EDSD", c.EDSD),
    settlement: await at("TradeSettlement", c.TradeSettlement),
    reserve: await at("BurnReserve", c.BurnReserve),
    edm: await at("MockBridgedEDM", c.EDM),
    energyLedger: await at("EnergyLedger", c.EnergyLedger),
    certificate: await at("EnergyCertificate", c.EnergyCertificate),
    energyApp: await at("EnergyApplication", c.EnergyApplication),
    exporter: await at("PoVExporter", c.PoVExporter),
  };
}

/// Deployment with mock messengers and a mirror ("L1" is the same Hardhat chain).
async function mirroredFixture() {
  const signers = await ethers.getSigners();
  const Messenger = await ethers.getContractFactory("MockCrossDomainMessenger");
  const l2Messenger = await Messenger.deploy();
  const l1Messenger = await Messenger.deploy();
  await l1Messenger.setOther(await l2Messenger.getAddress());
  const { deployment } = await deployLib.deployAll(hre, {
    log: quiet,
    l2Messenger: await l2Messenger.getAddress(),
    l1: { signer: signers[10], messenger: await l1Messenger.getAddress() },
  });
  const mirror = await ethers.getContractAt("PoVMirror", deployment.export.mirror);
  return { deployment, signers, l2Messenger, l1Messenger, mirror, ...(await contractsOf(deployment)) };
}

/// Default deployment: no L1, the exporter has no mirror.
async function plainFixture() {
  const signers = await ethers.getSigners();
  const { deployment } = await deployLib.deployAll(hre, { log: quiet });
  return { deployment, signers, ...(await contractsOf(deployment)) };
}

/// Deployment whose EDM is a given, really burnable token (not the bridged mock).
async function burnableEdmFixture() {
  const signers = await ethers.getSigners();
  const burnable = await (await ethers.getContractFactory("MockBurnableEDM")).deploy();
  const { deployment } = await deployLib.deployAll(hre, { log: quiet, edm: await burnable.getAddress() });
  return { deployment, signers, burnable, ...(await contractsOf(deployment)) };
}

describeWithScripts("demo: script/lib/demo.js on a fresh deployment", function () {
  this.timeout(300_000);

  describe("with a mirror", function () {
    async function ranOnce() {
      const f = await mirroredFixture();
      const lines = [];
      const summary = await demoLib.runDemo(hre, f.deployment, { log: (s) => lines.push(s), l1Provider: ethers.provider });
      return { ...f, summary, lines };
    }

    it("completes with every check passed", async function () {
      const { summary, lines } = await loadFixture(ranOnce);
      expect(summary.failures).to.deep.equal([]);
      expect(summary.ok).to.equal(true);
      expect(summary.assertions.length).to.be.greaterThan(18);
      expect(summary.assertions.every((a) => a.ok)).to.equal(true);
      expect(lines.at(-1)).to.match(/^Demo complete: \d+ transactions, all \d+ checks passed\.$/);
      expect(lines.some((l) => l.includes("EXPECTATION FAILED"))).to.equal(false);
      // every transaction the demo logged was mined successfully
      for (const t of summary.transactions) {
        const receipt = await ethers.provider.getTransactionReceipt(t.hash);
        expect(receipt.status, t.label).to.equal(1);
      }
      // the log is plain JSON
      expect(JSON.parse(JSON.stringify(summary))).to.deep.equal(summary);
    });

    it("trade: order completed, supplier paid net, fees 500 split 250 / 250, EDSD supply reconciles", async function () {
      const f = await loadFixture(ranOnce);
      const s = f.summary;
      const treasury = f.signers[5].address;
      const order = await f.settlement.getOrder(s.order.orderId);
      expect(order.status).to.equal(3n); // COMPLETED
      expect(order.totalValue).to.equal(usd(100000));
      expect(order.feesCharged).to.equal(usd(500));
      expect(order.openCount).to.equal(0n);
      expect(order.supplier).to.equal(s.order.supplier);
      // per milestone: gross by weight, fee 0.50%, half to each side, record valid
      const want = { ON_BOARD: 20000, CUSTOMS: 20000, ARRIVAL_QA: 30000, DELIVERY: 30000 };
      for (const m of s.milestones) {
        const gross = usd(want[m.milestone]);
        const rc = await f.settlement.getReceipt(m.receiptId);
        expect(rc.trancheGross, m.milestone).to.equal(gross);
        expect(rc.fee, m.milestone).to.equal(gross / 200n);
        expect(rc.treasuryAmount, m.milestone).to.equal(gross / 400n);
        expect(rc.burnReserveAmount, m.milestone).to.equal(gross / 400n);
        expect(rc.netToSupplier, m.milestone).to.equal(gross - gross / 200n);
        expect(rc.recordId, m.milestone).to.equal(m.recordId);
        expect(await f.gate.isValid(m.recordId), m.milestone).to.equal(true);
        expect(await f.oneClaim.claimedBy(m.uniquenessKey), m.milestone).to.equal(m.recordId);
      }
      // the supplier received 99,500 net, transferred 25,000 and redeemed 74,500
      expect(await f.edsd.balanceOf(s.order.supplier)).to.equal(0n);
      expect(await f.edsd.lockedOf(s.order.supplier)).to.equal(0n);
      expect(await f.edsd.balanceOf(s.redemption.transferredTo)).to.equal(usd(25000));
      expect(s.redemption.amount.raw).to.equal(usd(74500).toString());
      expect(await f.edsd.totalRedeemed()).to.equal(usd(74500));
      expect(await f.edsd.pendingRedemptions()).to.equal(0n);
      expect(await f.edsd.totalLocked()).to.equal(0n);
      // fees
      expect(await f.edsd.balanceOf(treasury)).to.equal(usd(250));
      expect(s.balances.treasuryDelta.raw).to.equal(usd(250).toString());
      expect(s.balances.burnReserveDelta.raw).to.equal(usd(250).toString());
      expect(s.balances.burnReserveBeforeBuyback.raw).to.equal(usd(250).toString());
      // supply: 100,000 minted − 74,500 redeemed = recipient 25,000 + treasury 250 + off-ramp 250
      expect(await f.edsd.totalSupply()).to.equal(usd(25500));
      expect(await f.settlement.receiptCount()).to.equal(4n);
      expect(await f.settlement.orderCount()).to.equal(1n);
    });

    it("failures: three rejected claims are on-chain and moved nothing", async function () {
      const f = await loadFixture(ranOnce);
      const s = f.summary;
      expect(s.rejected.map((r) => r.outcome)).to.deep.equal(["FAIL_PENDING_FUNDS", "FAIL_SIG", "FAIL_SIG"]);
      const [unfunded, wrongRole, wrongMeter] = s.rejected;
      const rejectedTopic = f.settlement.interface.getEvent("SettlementRejected").topicHash;
      for (const r of [unfunded, wrongRole]) {
        const receipt = await ethers.provider.getTransactionReceipt(r.txHash);
        expect(receipt.status).to.equal(1);
        const log = receipt.logs.find((l) => l.topics[0] === rejectedTopic);
        expect(log, r.what).to.not.equal(undefined);
        expect(log.topics[1]).to.equal(s.order.orderId);
        // a rejected settlement emits no EDSD transfer at all
        expect(receipt.logs.filter((l) => l.address === f.deployment.contracts.EDSD)).to.deep.equal([]);
      }
      const meterReceipt = await ethers.provider.getTransactionReceipt(wrongMeter.txHash);
      const meterTopic = f.energyApp.interface.getEvent("MeterWindowRejected").topicHash;
      expect(meterReceipt.logs.some((l) => l.topics[0] === meterTopic)).to.equal(true);
      expect(meterReceipt.logs.filter((l) => l.address === f.deployment.contracts.EnergyLedger)).to.deep.equal([]);
      // only the five passes became records: four milestones and one meter window
      expect(await f.gate.recordCount()).to.equal(5n);
    });

    it("energy: device registered, 1,250 kWh verified → 125 ETT, one CLE minted, 25 ETT left", async function () {
      const f = await loadFixture(ranOnce);
      const e = f.summary.energy;
      const producer = e.device.producer;
      const device = await f.energyApp.getDevice(e.device.deviceId);
      expect(device.producer).to.equal(producer);
      expect(device.active).to.equal(true);
      expect(device.maxPowerWatts).to.equal(500000n);
      expect(device.windowCount).to.equal(1n);
      expect(device.totalKWh).to.equal(1250n);
      expect(await f.energyApp.deviceCount()).to.equal(1n);

      expect(e.window.windowEnd - e.window.windowStart).to.equal(4 * 3600);
      const entry = await f.energyLedger.getEntry(e.window.entryId);
      expect(entry.deviceId).to.equal(e.device.deviceId);
      expect(entry.producer).to.equal(producer);
      expect(entry.kWh).to.equal(1250n);
      expect(entry.units).to.equal(125n);
      expect(entry.recordId).to.equal(e.window.recordId);
      const record = await f.gate.getRecord(e.window.recordId);
      expect(record.appId).to.equal(f.deployment.energy.appId);
      expect(record.schemaId).to.equal(f.deployment.energy.schemas.METER_WINDOW);
      expect(record.consumer).to.equal(f.deployment.contracts.EnergyApplication);
      expect(record.povHash).to.equal(e.window.povHash);
      expect(record.status).to.equal(1n); // VALID
      const [attestors, roles] = await f.gate.getRecordAttestors(e.window.recordId);
      expect([...attestors]).to.deep.equal([f.signers[7].address]);
      expect([...roles]).to.deep.equal([ethers.id("METER_OPERATOR")]);

      expect(await f.energyLedger.mintedOf(producer)).to.equal(125n);
      expect(await f.energyLedger.consumedOf(producer)).to.equal(100n);
      expect(await f.energyLedger.balanceOf(producer)).to.equal(25n);
      expect(await f.energyLedger.totalMinted()).to.equal(125n);
      expect(await f.energyLedger.totalConsumed()).to.equal(100n);
      expect(await f.energyApp.ettConsumedForCLE()).to.equal(100n);

      expect(await f.certificate.balanceOf(producer)).to.equal(1n);
      expect(await f.certificate.ownerOf(e.cle.tokenId)).to.equal(producer);
      const cert = await f.certificate.getCertificate(e.cle.tokenId);
      expect(cert.family).to.equal(1n); // CLE
      expect(cert.quantity).to.equal(100n);
      expect(cert.programmeType).to.equal(ethers.id("REC"));
      expect(cert.retired).to.equal(false);
      expect(cert.serial).to.equal("");
      expect(await f.certificate.certificateCount()).to.equal(1n);
      expect(await f.certificate.countOf(1)).to.equal(1n);
      expect(f.summary.balances.producerEtt).to.equal("25");
      expect(f.summary.balances.producerCle).to.equal("1");
    });

    it("burn: 250 EDSD taken out and covered by 1,000 EDM burned (sunk) at 0.25 EDSD per EDM", async function () {
      const f = await loadFixture(ranOnce);
      const b = f.summary.buyback;
      const reserveAddr = f.deployment.contracts.BurnReserve;
      expect(b.id).to.equal("1");
      const bb = await f.reserve.getBuyback(1);
      expect(bb.state).to.equal(2n); // CLOSED
      expect(bb.edsdAmount).to.equal(usd(250));
      expect(bb.edmBought).to.equal(edmUnits(1000));
      expect(bb.edmBurned).to.equal(edmUnits(1000));
      expect(bb.priceE18).to.equal(ethers.parseUnits("0.25", 18));
      expect(bb.to).to.equal(b.to);
      expect(await f.reserve.buybackCount()).to.equal(1n);
      expect([...(await f.reserve.openBuybacks())]).to.deep.equal([]);
      // EDSD side: all fee money received was taken out and is covered
      expect(await f.edsd.balanceOf(reserveAddr)).to.equal(0n);
      expect(await f.edsd.balanceOf(b.to)).to.equal(usd(250));
      expect(await f.reserve.totalEdsdReceived()).to.equal(usd(250));
      expect(await f.reserve.totalEdsdWithdrawn()).to.equal(usd(250));
      expect(await f.reserve.totalEdsdCovered()).to.equal(usd(250));
      expect(await f.reserve.edsdOutstanding()).to.equal(0n);
      // EDM side: the bridged mock cannot be burned by a holder, so the EDM sits in the sink for good
      expect(await f.reserve.totalEdmBurned()).to.equal(edmUnits(1000));
      expect(await f.reserve.totalEdmSunk()).to.equal(edmUnits(1000));
      expect(await f.reserve.totalEdmDestroyedInSupply()).to.equal(0n);
      expect(await f.reserve.burnedBalance()).to.equal(edmUnits(1000));
      expect(await f.edm.balanceOf(f.deployment.burn.sink)).to.equal(edmUnits(1000));
      expect(await f.edm.balanceOf(f.signers[0].address)).to.equal(0n);
      expect(await f.edm.balanceOf(reserveAddr)).to.equal(0n);
      expect(await f.edm.totalSupply()).to.equal(edmUnits(1000));
      expect(await f.reserve.remainingBurnCapacity()).to.equal(edmUnits(400_000_000) - edmUnits(1000));
      expect(b.priceEdsdPerEdm).to.equal("0.25");
      expect(f.summary.balances.edmBurned.edm).to.equal("1000.0");
    });

    it("export: the DELIVERY record and its attestors are sent, and arrive in the mirror once relayed", async function () {
      const f = await loadFixture(ranOnce);
      const x = f.summary.export;
      const delivery = f.summary.milestones.find((m) => m.milestone === "DELIVERY");
      expect(x.wired).to.equal(true);
      expect(x.mirror).to.equal(f.deployment.export.mirror);
      expect(x.recordId).to.equal(delivery.recordId);
      expect(x.nonce).to.equal("1");
      expect(x.sentThroughMessenger).to.equal(true);
      // the demo reports, without asserting, that nothing has arrived before a relay
      expect(x.mirroredOnL1).to.equal(false);
      expect(await f.exporter.exportCount(delivery.recordId)).to.equal(1n);
      expect(await f.l2Messenger.sentCount()).to.equal(2n);
      expect(await f.mirror.isKnown(delivery.recordId)).to.equal(false);
      // relay both messages the way the L1 messenger would
      await f.l1Messenger.relayMessage(0, { gasLimit: 3_000_000 });
      await f.l1Messenger.relayMessage(1, { gasLimit: 3_000_000 });
      expect(await f.l1Messenger.successfulMessages(0)).to.equal(true);
      expect(await f.l1Messenger.successfulMessages(1)).to.equal(true);
      expect(await f.mirror.isValid(delivery.recordId)).to.equal(true);
      expect(await f.mirror.recordHashOf(delivery.recordId)).to.equal(await f.gate.recordHash(delivery.recordId));
      expect(await f.mirror.recordHashOf(delivery.recordId)).to.equal(x.recordHash);
      expect(await f.mirror.attestorsKnown(delivery.recordId)).to.equal(true);
      const [attestors] = await f.mirror.getRecordAttestors(delivery.recordId);
      expect([...attestors]).to.deep.equal([f.signers[3].address]); // the forwarder signed DELIVERY
    });

    it("runs a second time on the same chain: fresh order and device, totals add up", async function () {
      const f = await loadFixture(ranOnce);
      const second = await demoLib.runDemo(hre, f.deployment, { log: quiet });
      expect(second.failures).to.deep.equal([]);
      expect(second.ok).to.equal(true);
      expect(second.order.orderId).to.not.equal(f.summary.order.orderId);
      expect(second.energy.device.deviceId).to.not.equal(f.summary.energy.device.deviceId);
      expect(second.buyback.id).to.equal("2");
      expect(await f.edsd.balanceOf(f.signers[5].address)).to.equal(usd(500));
      expect(await f.edsd.balanceOf(f.deployment.contracts.BurnReserve)).to.equal(0n);
      expect(await f.reserve.totalEdsdCovered()).to.equal(usd(500));
      expect(await f.reserve.totalEdmBurned()).to.equal(edmUnits(2000));
      expect(await f.gate.recordCount()).to.equal(10n);
      expect(await f.certificate.certificateCount()).to.equal(2n);
      expect(await f.energyLedger.totalAvailable()).to.equal(50n);
      // the attestors were admitted by the deployment: the demo admitted nobody
      expect(second.transactions.some((t) => t.label.startsWith("admit "))).to.equal(false);
    });
  });

  describe("without a mirror", function () {
    it("skips the export, says why, and everything else passes", async function () {
      const f = await loadFixture(plainFixture);
      const summary = await demoLib.runDemo(hre, f.deployment, { log: quiet });
      expect(summary.failures).to.deep.equal([]);
      expect(summary.ok).to.equal(true);
      expect(summary.export.wired).to.equal(false);
      expect(summary.export.note).to.match(/skipped: the exporter has no mirror \(exportRecord reverts MirrorNotSet\(\)\)/);
      expect(summary.assertions.some((a) => a.label.includes("exported"))).to.equal(false);
      expect(await f.edsd.balanceOf(f.signers[5].address)).to.equal(usd(250));
      expect(await f.reserve.totalEdmBurned()).to.equal(edmUnits(1000));
      expect(await f.energyLedger.balanceOf(summary.energy.device.producer)).to.equal(25n);
    });

    it("admits the demo attestors itself when the deployment did not", async function () {
      const { deployment } = await deployLib.deployAll(hre, { log: quiet, demoAttestors: false });
      const summary = await demoLib.runDemo(hre, deployment, { log: quiet });
      expect(summary.ok).to.equal(true);
      expect(summary.transactions.filter((t) => t.label.startsWith("admit ")).length).to.equal(7);
    });
  });

  describe("with a real (burnable) EDM token", function () {
    it("stops before closing when the operator has no EDM, leaving the buyback open", async function () {
      const f = await loadFixture(burnableEdmFixture);
      await expect(demoLib.runDemo(hre, f.deployment, { log: quiet })).to.be.rejectedWith(/operator holds less than 1000\.0 EDM .* stays OPEN/);
      expect([...(await f.reserve.openBuybacks())]).to.deep.equal([1n]);
      expect(await f.reserve.edsdOutstanding()).to.equal(usd(250));
      expect(await f.reserve.totalEdmBurned()).to.equal(0n);
    });

    it("burns the operator's EDM out of the supply", async function () {
      const f = await loadFixture(burnableEdmFixture);
      await f.burnable.mint(f.signers[0].address, edmUnits(5000));
      const summary = await demoLib.runDemo(hre, f.deployment, { log: quiet });
      expect(summary.failures).to.deep.equal([]);
      expect(summary.buyback.edmIsMock).to.equal(false);
      expect(await f.reserve.totalEdmBurned()).to.equal(edmUnits(1000));
      expect(await f.reserve.totalEdmDestroyedInSupply()).to.equal(edmUnits(1000));
      expect(await f.reserve.totalEdmSunk()).to.equal(0n);
      expect(await f.burnable.totalSupply()).to.equal(edmUnits(4000));
      expect(await f.burnable.balanceOf(f.signers[0].address)).to.equal(edmUnits(4000));
    });
  });

  describe("refuses to start on a deployment it cannot use", function () {
    it("another chain, a missing contract, an address without code, a foreign burn reserve, a missing role", async function () {
      const f = await loadFixture(plainFixture);
      const run = (d) => demoLib.runDemo(hre, d, { log: quiet, addressFile: "addresses.json" });
      let d = structuredClone(f.deployment);
      d.chainId = 7410;
      await expect(run(d)).to.be.rejectedWith(/addresses\.json is for chain 7410, but this network is chain 741/);
      d = structuredClone(f.deployment);
      delete d.contracts.BurnReserve; // an address file written by the previous deploy script
      await expect(run(d)).to.be.rejectedWith(/no address for BurnReserve — it was written by an older Deploy\.s\.js/);
      d = structuredClone(f.deployment);
      d.contracts.EnergyLedger = f.signers[15].address;
      await expect(run(d)).to.be.rejectedWith(/EnergyLedger has no code at .* stale/);
      const before = await ethers.provider.getBlockNumber();
      expect(before).to.equal(f.deployment.blockNumber); // none of the refusals sent a transaction

      await f.settlement.setBurnReserve(f.signers[6].address);
      await expect(run(f.deployment)).to.be.rejectedWith(/TradeSettlement\.burnReserve is .* not the BurnReserve contract/);
      await f.settlement.setBurnReserve(f.deployment.contracts.BurnReserve);
      await f.energyApp.revokeRole(await f.energyApp.OPERATOR_ROLE(), f.signers[0].address);
      await expect(run(f.deployment)).to.be.rejectedWith(/is not an operator of EnergyApplication/);
    });
  });

  it("script/demo.js exports runDemo and does not run when required", function () {
    expect(wrapper.runDemo).to.equal(demoLib.runDemo);
  });
});
