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
const maxLib = available ? load("lib/export-max.js") : {};
const common = available ? load("lib/common.js") : {};
const wrapper = available ? load("demo.js") : {};
const maxWrapper = available ? load("demo-export-max.js") : {};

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
    feeRouter: await at("FeeRouter", c.FeeRouter),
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
      expect(summary.assertions.length).to.be.greaterThan(26);
      expect(summary.assertions.every((a) => a.ok)).to.equal(true);
      expect(lines.at(-1)).to.match(/^Demo complete: \d+ transactions, all \d+ checks passed\.$/);
      expect(lines.some((l) => l.includes("EXPECTATION FAILED"))).to.equal(false);
      // the token is shown by its public symbol (spec D-26): amounts in USDvf, never "EDSD" as a
      // displayed name (the guard's rule, test/naming/public-name.rules.js, applied to the output)
      expect(lines.some((l) => /lock of ON_BOARD \(controller TradeSettlement\): [\d,.]+ USDvf held for /.test(l))).to.equal(true);
      expect(lines.some((l) => /net\s+[\d,.]+ USDvf/.test(l))).to.equal(true);
      expect(lines.some((l) => /^\s+total supply\s+[\d,.]+ USDvf/.test(l))).to.equal(true);
      const shown = [];
      require("../naming/public-name.rules.js").scanMarkdown(lines.join("\n"), "demo output", shown);
      expect(shown.map((x) => x.text)).to.deep.equal([]);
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
        // ARRIVAL_QA is revoked on purpose at the end of the demo (see the export test); its key stays claimed
        expect(await f.gate.isValid(m.recordId), m.milestone).to.equal(m.milestone !== "ARRIVAL_QA");
        expect(await f.oneClaim.claimedBy(m.uniquenessKey), m.milestone).to.equal(m.recordId);
        // each tranche was a lock of TradeSettlement for the supplier, now released
        const lock = await f.edsd.getLock(f.deployment.contracts.TradeSettlement, await f.settlement.subjectOf(s.order.orderId, m.milestoneId));
        expect([lock.controller, lock.holder, lock.amount], m.milestone).to.deep.equal([f.deployment.contracts.TradeSettlement, s.order.supplier, gross]);
        expect(lock.state, m.milestone).to.equal(2n); // RELEASED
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

    it("failures: five rejected claims are on-chain and moved nothing", async function () {
      const f = await loadFixture(ranOnce);
      const s = f.summary;
      expect(s.rejected.map((r) => `${r.outcome} ${r.reason}`)).to.deep.equal([
        "FAIL_PENDING_FUNDS E_ORDER_NOT_FUNDED", "FAIL_SIG E_ROLE_NOT_ASSIGNED", "FAIL_SIG E_SIG_INVALID",
        "FAIL_SIG E_ATTESTOR_NOT_NETWORK_APPROVED",
        // the carbon verifier signing a meter window: refused at the network approval, before the role is even looked at
        "FAIL_SIG E_ATTESTOR_NOT_NETWORK_APPROVED",
      ]);
      const [unfunded, wrongRole, otherConsumer, notApproved, wrongMeter] = s.rejected;
      const rejectedTopic = f.settlement.interface.getEvent("SettlementRejected").topicHash;
      for (const r of [unfunded, wrongRole, otherConsumer, notApproved]) {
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
      // only the six passes became records: four milestones, one meter window, one serial binding
      expect(await f.gate.recordCount()).to.equal(6n);
    });

    it("protections: all eight are observed (USDvf closed by default), each as a recorded verdict, a revert or an unchanged fee", async function () {
      const f = await loadFixture(ranOnce);
      const s = f.summary;
      const c = f.deployment.contracts;
      expect(s.protections.map((p) => p.name)).to.have.members([...demoLib.PROTECTIONS, ...demoLib.CLOSED_PROTECTIONS]);
      expect(demoLib.protectionsFor({ transfersOpen: false, hasBridge: false, edsdBridged: false })).to.have.lengthOf(8);
      expect(s.protections.length).to.equal(8);
      expect(s.protections.filter((p) => !p.ok)).to.deep.equal([]);
      const by = (name) => s.protections.find((p) => p.name === name);
      const failedTopic = f.gate.interface.getEvent("ClaimFailed").topicHash;
      const gateFailure = async (txHash) => {
        const receipt = await ethers.provider.getTransactionReceipt(txHash);
        expect(receipt.status).to.equal(1);
        const log = receipt.logs.find((l) => l.address === c.PoVGate && l.topics[0] === failedTopic);
        const ev = f.gate.interface.parseLog(log);
        return [Number(ev.args.outcome), ev.args.reason];
      };

      // 1. a signature made for another consumer: the gate recorded FAIL_SIG (2) E_SIG_INVALID
      const other = by("signature made for another consumer");
      expect(other.kind).to.equal("recorded");
      expect([other.signedFor, other.presentedBy]).to.deep.equal([c.EnergyApplication, c.TradeSettlement]);
      expect(await gateFailure(other.txHash)).to.deep.equal([2, "E_SIG_INVALID"]);

      // 2. an attestor the network has not approved: admitted with the role, still refused
      const na = by("attestor not network-approved for a shared fact type");
      expect(na.kind).to.equal("recorded");
      expect(await gateFailure(na.txHash)).to.deep.equal([2, "E_ATTESTOR_NOT_NETWORK_APPROVED"]);
      expect(na.attestor).to.equal(common.devWallet(common.UNAPPROVED_DEMO_ATTESTOR.signerIndex).address);
      expect(await f.registry.isAttestorActive(common.APP_ID, na.attestor)).to.equal(true);
      expect(await f.registry.hasRole(common.APP_ID, na.attestor, common.ROLES.CUSTOMS)).to.equal(true);
      expect(await f.registry.isFactTypeAttestor(common.FACT_TYPES.BILL_OF_LADING, na.attestor)).to.equal(false);

      // 3. the fee rate was 1.00% while CUSTOMS settled; the order paid its fixed 0.50%; the rate is back
      const fee = by("fee rate changed after funding");
      expect(fee.kind).to.equal("unchanged");
      expect([fee.fixedRateBps, fee.changedRateBps, fee.fee]).to.deep.equal([50, 100, usd(100).toString()]);
      const FEE = await f.feeRouter.FEE_MILESTONE();
      const sets = await f.feeRouter.queryFilter(f.feeRouter.filters.GlobalFeeSet(FEE));
      expect(sets.map((e) => Number(e.args.rateBps))).to.deep.equal([50, 100, 50]); // constructor, changed, restored
      const customs = s.milestones.find((m) => m.milestone === "CUSTOMS");
      const customsReceipt = await ethers.provider.getTransactionReceipt(customs.txHash);
      expect(customsReceipt.blockNumber).to.be.greaterThan(sets[1].blockNumber);
      expect(customsReceipt.blockNumber).to.be.lessThan(sets[2].blockNumber);
      expect((await f.settlement.getReceipt(customs.receiptId)).fee).to.equal(usd(100)); // 0.50% of 20,000, not 200
      expect([...(await f.settlement.feeTermsOf(s.order.orderId))]).to.deep.equal([true, 50n, 150n]);
      expect([...(await f.feeRouter.feeTerms(s.order.corridorId, FEE))]).to.deep.equal([50n, 150n]);
      expect(s.feeTerms.fixedAtFunding).to.deep.equal({ rateBps: 50, cumulativeCapBps: 150 });

      // 4. a window before validFrom reverts — and still does
      const early = by("meter window before the device's validFrom");
      expect(early.kind).to.equal("revert");
      expect(early.revert).to.equal(`WindowBeforeValidFrom(${s.energy.device.deviceId}, ${early.windowStart}, ${early.validFrom})`);
      expect(early.validFrom).to.equal(s.energy.window.windowStart);
      await expect(f.energyApp.submitMeterWindow(s.energy.device.deviceId, early.windowStart, early.validFrom, 1250, 0, ethers.id("x"), []))
        .to.be.revertedWithCustomError(f.energyApp, "WindowBeforeValidFrom");

      // 5. a non-canonical serial reverts — and still does
      const bad = by("non-canonical registry serial");
      expect(bad.kind).to.equal("revert");
      expect(bad.revert).to.equal("SerialNotCanonical()");
      expect(bad.serial).to.equal(s.energy.serial.serial.toLowerCase().replace(/-/g, "/"));
      expect(await f.certificate.isCanonicalSerial(bad.serial)).to.equal(false);
      expect(await f.certificate.serialUsed(s.energy.serial.registryId, bad.serial)).to.equal(false);

      // 6. the period cap: 250 used of 10,000; one more unit than what is left is refused
      const cap = by("buyback beyond the period cap");
      expect(cap.kind).to.equal("revert");
      expect(cap.revert).to.equal(`PeriodCapExceeded(${usd(250)}, ${usd(9750) + 1n}, ${usd(10000)})`);
      expect(await f.reserve.withdrawnInPeriod()).to.equal(usd(250));
      expect(await f.reserve.periodAllowance()).to.equal(usd(9750));

      // 7. the price bound: 250 EDSD need 500 EDM; 1 base unit less is refused
      const price = by("buyback closed below the price bound");
      expect(price.kind).to.equal("revert");
      expect(price.revert).to.equal(`PriceAboveBound(${edmUnits(500) - 1n}, ${edmUnits(500)})`);
      expect(await f.reserve.minEdmFor(usd(250))).to.equal(edmUnits(500));
    });

    it("energy: device registered, 1,250 kWh verified → 125 ETT, one CLE minted, 25 ETT left", async function () {
      const f = await loadFixture(ranOnce);
      const e = f.summary.energy;
      const producer = e.device.producer;
      const device = await f.energyApp.getDevice(e.device.deviceId);
      expect(device.producer).to.equal(producer);
      expect(device.retired).to.equal(false);
      expect(device.validFrom).to.equal(BigInt(e.window.windowStart));
      expect(device.validUntil).to.equal(0n);
      expect(device.replaces).to.equal(ethers.ZeroHash);
      expect(device.metadataHash).to.equal(e.device.metadataHash);
      expect(await f.energyApp.deviceOfMetadata(e.device.metadataHash)).to.equal(e.device.deviceId);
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
      // the producer is part of the subject the meter operator signed
      expect(record.subject).to.equal(await f.energyApp.meterSubjectOf(e.device.deviceId, producer, e.window.windowStart, e.window.windowEnd, 1250));
      expect(record.subject).to.equal(e.window.subject);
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
      // bound to its registry serial through a PoV record of the energy application
      const sr = e.serial;
      expect(sr.serial).to.match(/^IREC-AE-\d+-\d+$/);
      expect(cert.serial).to.equal(sr.serial);
      expect(cert.registryId).to.equal(ethers.id("registry.I-REC"));
      expect(cert.bindRecordId).to.equal(sr.recordId);
      expect(await f.certificate.isCanonicalSerial(sr.serial)).to.equal(true);
      expect(await f.certificate.tokenOfSerial(sr.registryId, sr.serial)).to.equal(BigInt(e.cle.tokenId));
      const bindRecord = await f.gate.getRecord(sr.recordId);
      expect(bindRecord.schemaId).to.equal(f.deployment.energy.schemas.CLE_BIND);
      expect(bindRecord.consumer).to.equal(f.deployment.contracts.EnergyApplication);
      // the programme type is part of the subject the registry attestor signed
      expect(bindRecord.subject).to.equal(await f.energyApp.bindSubjectOf(e.cle.tokenId, sr.registryId, sr.serial, ethers.id("REC")));
      expect(bindRecord.subject).to.not.equal(await f.energyApp.bindSubjectOf(e.cle.tokenId, sr.registryId, sr.serial, ethers.id("GO")));
      expect(bindRecord.status).to.equal(1n);
      const [bindAttestors, bindRoles] = await f.gate.getRecordAttestors(sr.recordId);
      expect([...bindAttestors]).to.deep.equal([f.signers[9].address]);
      expect([...bindRoles]).to.deep.equal([ethers.id("REGISTRY")]);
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

    it("export: two records with their attestors and one revocation are sent, and arrive in the mirror once relayed", async function () {
      const f = await loadFixture(ranOnce);
      const x = f.summary.export;
      const delivery = f.summary.milestones.find((m) => m.milestone === "DELIVERY");
      const arrival = f.summary.milestones.find((m) => m.milestone === "ARRIVAL_QA");
      expect(x.wired).to.equal(true);
      expect(x.mirror).to.equal(f.deployment.export.mirror);
      expect(x.recordId).to.equal(delivery.recordId);
      expect(x.nonce).to.equal("1");
      expect(x.sentThroughMessenger).to.equal(true);
      expect(x.records.map((r) => [r.milestone, r.recordId, r.nonce, r.attestors])).to.deep.equal([
        ["DELIVERY", delivery.recordId, "1", 1], ["ARRIVAL_QA", arrival.recordId, "1", 2],
      ]);
      // the demo reports, without asserting, that nothing has arrived before a relay
      expect(x.mirroredOnL1).to.equal(false);
      expect(await f.exporter.exportCount(delivery.recordId)).to.equal(1n);
      // five messages: record + attestors, record + attestors, status
      expect(await f.l2Messenger.sentCount()).to.equal(5n);
      expect(await f.mirror.isKnown(delivery.recordId)).to.equal(false);

      // the revocation on L2: the record is REVOKED on the gate, the exporter has sent the new status
      const rv = x.revoked;
      expect(rv).to.include({
        milestone: "ARRIVAL_QA", recordId: arrival.recordId, nonce: "2", lastExportedStatus: "REVOKED", gateStatus: "REVOKED",
        staleBeforeStatusExport: true, staleAfterStatusExport: false, keyStillClaimed: true, milestoneStatus: "SETTLED", moneyUnchanged: true,
      });
      expect(await f.gate.isValid(arrival.recordId)).to.equal(false);
      expect((await f.gate.getRecord(arrival.recordId)).status).to.equal(2n); // REVOKED
      expect(await f.exporter.exportCount(arrival.recordId)).to.equal(2n);
      expect(await f.exporter.lastExportedStatus(arrival.recordId)).to.equal(2n);
      expect(await f.exporter.isStatusStale(arrival.recordId)).to.equal(false);
      const revokedEvents = await f.gate.queryFilter(f.gate.filters.RecordRevoked(arrival.recordId));
      expect(revokedEvents.length).to.equal(1);
      expect(revokedEvents[0].args.by).to.equal(f.signers[0].address);
      // revoked, not undone: the milestone stays settled, the fact stays spent, the gate would not verify the subject's fact again
      expect((await f.settlement.getMilestone(f.summary.order.orderId, arrival.milestoneId)).status).to.equal(2n); // SETTLED
      expect(await f.oneClaim.claimedBy(arrival.uniquenessKey)).to.equal(arrival.recordId);
      // both signers of the revoked record carry the reversal
      for (const signer of [f.signers[3], f.signers[4]]) {
        expect((await f.registry.getAttestor(f.deployment.trade.appId, signer.address)).reversalCount).to.equal(1n);
      }

      // relay the five messages the way the L1 messenger would, in order
      for (let i = 0; i < 5; i++) {
        await f.l1Messenger.relayMessage(i, { gasLimit: 3_000_000 });
        expect(await f.l1Messenger.successfulMessages(i), `message ${i}`).to.equal(true);
      }
      // record equals the gate's, field by field, for both
      for (const m of [delivery, arrival]) {
        const onL2 = await f.gate.getRecord(m.recordId);
        const onL1 = await f.mirror.getRecord(m.recordId);
        expect([...onL1], m.milestone).to.deep.equal([...onL2]);
        expect(onL1.length).to.equal(11);
        expect(await f.mirror.recordHashOf(m.recordId)).to.equal(await f.gate.recordHash(m.recordId));
        expect(await f.mirror.attestorsKnown(m.recordId)).to.equal(true);
        expect(await f.mirror.attestorsHashOf(m.recordId)).to.equal(onL2.attestorsHash);
        expect(await f.mirror.recordOf(onL2.appId, onL2.subject), m.milestone).to.equal(await f.gate.recordOf(onL2.appId, onL2.subject));
      }
      expect(await f.mirror.isValid(delivery.recordId)).to.equal(true);
      expect(await f.mirror.recordHashOf(delivery.recordId)).to.equal(x.recordHash);
      const [attestors] = await f.mirror.getRecordAttestors(delivery.recordId);
      expect([...attestors]).to.deep.equal([f.signers[3].address]); // the forwarder signed DELIVERY
      const [arrivalAttestors] = await f.mirror.getRecordAttestors(arrival.recordId);
      expect([...arrivalAttestors]).to.deep.equal([f.signers[3].address, f.signers[4].address]); // forwarder + QA lab
      // the revoked one is known and NOT valid on L1
      expect(await f.mirror.isKnown(arrival.recordId)).to.equal(true);
      expect(await f.mirror.isValid(arrival.recordId)).to.equal(false);
      expect(await f.mirror.statusOf(arrival.recordId)).to.equal(2n);
      expect(await f.mirror.lastNonce(arrival.recordId)).to.equal(2n);
    });

    it("export-max: a record with 16 attestors of 16 organisations is verified, exported and mirrored with all 16", async function () {
      const f = await loadFixture(ranOnce);
      const lines = [];
      const sentBefore = await f.l2Messenger.sentCount();
      const m = await maxLib.runExportMax(hre, f.deployment, { log: (l) => lines.push(l), l1Provider: ethers.provider });
      expect(m.failures).to.deep.equal([]);
      expect(m.ok).to.equal(true);
      expect(lines.at(-1)).to.match(/^Done: record 0x[0-9a-f]{64} with 16 attestors exported/);
      expect(m.attestorCount).to.equal(16);
      expect(new Set(m.attestors.map((a) => a.address)).size).to.equal(16);
      expect(new Set(m.attestors.map((a) => a.orgId)).size).to.equal(16);
      expect(new Set(m.attestors.map((a) => a.roleId)).size).to.equal(16);
      expect(m.attestors[0].address).to.equal(common.devWallet(20).address);
      // its own application and a local fact: no network approval is involved
      const schema = await f.registry.getSchema(maxLib.MAX_APP_ID, maxLib.MAX_SCHEMA_ID);
      expect(schema.requiredRoles.length).to.equal(16);
      expect([schema.minAttestations, schema.globalFact, schema.active]).to.deep.equal([16n, false, true]);
      expect(await f.registry.MAX_ATTESTATIONS()).to.equal(16n);
      expect(await f.registry.isConsumer(maxLib.MAX_APP_ID, f.signers[0].address)).to.equal(true);
      expect(await f.registry.isFactTypeAttestor(maxLib.MAX_FACT_TYPE, m.attestors[0].address)).to.equal(false);
      const record = await f.gate.getRecord(m.recordId);
      expect([record.appId, record.consumer, record.status]).to.deep.equal([maxLib.MAX_APP_ID, f.signers[0].address, 1n]);
      const [signedBy, roles] = await f.gate.getRecordAttestors(m.recordId);
      expect([...signedBy]).to.deep.equal(m.attestors.map((a) => a.address));
      expect([...roles]).to.deep.equal(m.attestors.map((a) => a.roleId));
      expect(m.export.mirroredOnL1).to.equal(false);
      expect(m.export.attestorsMinGasLimit).to.equal(5_560_000); // the per-call floor of 16 attestors

      // two more messages; relayed with exactly the gas the exporter asked for, both succeed
      expect((await f.l2Messenger.sentCount()) - sentBefore).to.equal(2n);
      const first = Number(sentBefore);
      await f.l1Messenger.relayWithExactGas(first);
      await f.l1Messenger.relayWithExactGas(first + 1);
      expect(await f.l1Messenger.successfulMessages(first)).to.equal(true);
      expect(await f.l1Messenger.successfulMessages(first + 1)).to.equal(true);
      expect(await f.l1Messenger.lastRelayGasUsed()).to.be.lessThan(5_560_000n); // receiveAttestors with 16 entries fits the floor
      expect(await f.mirror.isValid(m.recordId)).to.equal(true);
      expect([...(await f.mirror.getRecord(m.recordId))]).to.deep.equal([...record]);
      const [onL1, rolesOnL1] = await f.mirror.getRecordAttestors(m.recordId);
      expect([...onL1]).to.deep.equal(m.attestors.map((a) => a.address));
      expect([...rolesOnL1]).to.deep.equal(m.attestors.map((a) => a.roleId));
      expect(await f.mirror.attestorsHashOf(m.recordId)).to.equal(record.attestorsHash);

      // a second run reuses the application, the schema and the signers
      const again = await maxLib.runExportMax(hre, f.deployment, { log: quiet });
      expect(again.ok).to.equal(true);
      expect(again.recordId).to.not.equal(m.recordId);
      expect(again.transactions.map((t) => t.label.split(" ")[0].split("(")[0])).to.deep.equal(["PoVGate.verify", "exportRecord", "exportAttestors"]);
      expect(m.transactions.filter((t) => t.label.startsWith("admit ")).length).to.equal(16);
    });

    it("export-max refuses a deployment without a mirror, and its wrapper exports the same function", async function () {
      const f = await loadFixture(plainFixture);
      const block = await ethers.provider.getBlockNumber();
      await expect(maxLib.runExportMax(hre, f.deployment, { log: quiet })).to.be.rejectedWith(/the exporter has no mirror/);
      const d = structuredClone(f.deployment);
      d.chainId = 7410;
      await expect(maxLib.runExportMax(hre, d, { log: quiet })).to.be.rejectedWith(/is for chain 7410, but this network is chain 741/);
      expect(await ethers.provider.getBlockNumber()).to.equal(block);
      expect(maxWrapper.runExportMax).to.equal(maxLib.runExportMax);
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
      expect(await f.gate.recordCount()).to.equal(12n);
      expect(second.protections.filter((p) => !p.ok)).to.deep.equal([]);
      expect(second.protections.length).to.equal(8);
      // closed loop: the recipient, admitted by the first run, was removed to show the refusal again
      // and admitted again; the new supplier and off-ramp desk were admitted
      expect(second.closedLoop.removed.map((x) => x.account)).to.deep.equal([second.addresses.recipient]);
      expect(second.closedLoop.admitted.map((x) => x.account)).to.deep.equal([second.order.supplier, second.addresses.recipient, second.addresses.offRamp]);
      expect(second.protections.find((p) => p.name === "USDvf to an outsider (closed loop)").revert)
        .to.equal(`RecipientNotParticipant(${second.addresses.recipient})`);
      expect(await f.edsd.balanceOf(second.addresses.recipient)).to.equal(usd(50000));
      // the period cap counts both runs' buybacks: 500 of 10,000 used
      expect(await f.reserve.withdrawnInPeriod()).to.equal(usd(500));
      expect(second.protections.find((p) => p.name === "buyback beyond the period cap").revert)
        .to.equal(`PeriodCapExceeded(${usd(500)}, ${usd(9500) + 1n}, ${usd(10000)})`);
      // the fee rate is back at 0.50% after both runs
      expect([...(await f.feeRouter.feeTerms(ethers.ZeroHash, await f.feeRouter.FEE_MILESTONE()))]).to.deep.equal([50n, 150n]);
      expect(second.energy.serial.serial).to.not.equal(f.summary.energy.serial.serial);
      expect(await f.certificate.certificateCount()).to.equal(2n);
      expect(await f.energyLedger.totalAvailable()).to.equal(50n);
      // the attestors were admitted by the deployment and the unapproved broker by the first run:
      // the second run admitted and approved nobody
      expect(f.summary.transactions.filter((t) => t.label.startsWith("admit ")).map((t) => t.label)).to.have.lengthOf(1);
      expect(f.summary.transactions.filter((t) => t.label.startsWith("admit "))[0].label).to.match(/^admit unapproved customs broker/);
      expect(second.transactions.some((t) => t.label.startsWith("admit "))).to.equal(false);
      expect(second.transactions.some((t) => t.label.startsWith("network approval"))).to.equal(false);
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
      // nothing is revoked without the export: all four milestone records stay VALID
      expect(summary.export.revoked).to.equal(null);
      expect(summary.export.records).to.deep.equal([]);
      for (const m of summary.milestones) expect(await f.gate.isValid(m.recordId), m.milestone).to.equal(true);
      // the eight protections (USDvf closed) do not depend on the mirror
      expect(summary.protections.map((p) => p.ok)).to.deep.equal([true, true, true, true, true, true, true, true]);
      expect(await f.edsd.balanceOf(f.signers[5].address)).to.equal(usd(250));
      expect(await f.reserve.totalEdmBurned()).to.equal(edmUnits(1000));
      expect(await f.energyLedger.balanceOf(summary.energy.device.producer)).to.equal(25n);
    });

    it("admits the demo attestors itself when the deployment did not", async function () {
      const { deployment } = await deployLib.deployAll(hre, { log: quiet, demoAttestors: false });
      const summary = await demoLib.runDemo(hre, deployment, { log: quiet });
      expect(summary.ok).to.equal(true);
      // seven demo attestors and the unapproved broker; the seven are also approved by the network
      expect(summary.transactions.filter((t) => t.label.startsWith("admit ")).length).to.equal(8);
      expect(summary.transactions.filter((t) => t.label.startsWith("network approval")).length).to.equal(7);
      const f = await contractsOf(deployment);
      const s = await ethers.getSigners();
      expect(await f.registry.isFactTypeAttestor(common.FACT_TYPES.BILL_OF_LADING, s[2].address)).to.equal(true);
      expect(await f.registry.isFactTypeAttestor(common.ENERGY_FACT_TYPES.METER_WINDOW, s[7].address)).to.equal(true);
      expect(await f.registry.isFactTypeAttestor(common.ENERGY_FACT_TYPES.REGISTRY_SERIAL, s[9].address)).to.equal(true);
      expect(await f.registry.isFactTypeAttestor(common.FACT_TYPES.BILL_OF_LADING, common.devWallet(16).address)).to.equal(false);
    });
  });

  describe("the USDvf closed loop (D-30)", function () {
    async function ranOnce() {
      const f = await mirroredFixture();
      const lines = [];
      const summary = await demoLib.runDemo(hre, f.deployment, { log: (s) => lines.push(s), l1Provider: ethers.provider });
      return { ...f, summary, lines };
    }

    it("closed (default): the transfer to the outsider reverts RecipientNotParticipant; the admin admits supplier, recipient and off-ramp desk", async function () {
      const f = await loadFixture(ranOnce);
      const s = f.summary;
      expect(s.ok).to.equal(true);
      expect(await f.edsd.transfersOpen()).to.equal(false);
      expect(s.closedLoop.transfersOpen).to.equal(false);
      expect(s.closedLoop.removed).to.deep.equal([]);
      expect(s.closedLoop.admitted.map((x) => [x.account, x.as])).to.deep.equal([
        [s.order.supplier, "the supplier"], [s.addresses.recipient, "the transfer recipient"], [s.addresses.offRamp, "the off-ramp desk of the buyback"],
      ]);
      for (const who of [s.order.supplier, s.addresses.recipient, s.addresses.offRamp]) expect(await f.edsd.isParticipant(who), who).to.equal(true);
      const p = s.protections.find((x) => x.name === "USDvf to an outsider (closed loop)");
      expect(p).to.include({ kind: "revert", ok: true, revert: `RecipientNotParticipant(${s.addresses.recipient})`, to: s.addresses.recipient });
      // the order of the steps: supplier admitted before the funding, recipient after the refusal, desk before the buyback
      const at = (re) => s.transactions.findIndex((t) => re.test(t.label));
      expect(at(/admitParticipant\(.*the supplier/)).to.be.lessThan(at(/^fundOrder/));
      expect(at(/admitParticipant\(.*the transfer recipient/)).to.be.lessThan(at(/^supplier transfers/));
      expect(at(/admitParticipant\(.*the off-ramp desk/)).to.be.lessThan(at(/^openBuyback/));
      expect(f.lines.join("\n")).to.match(/recipient not a participant \(simulated, not sent\) reverts: RecipientNotParticipant\(/);
      // the money still reconciles: fees to the two system participants, the transfer to the admitted recipient
      expect(await f.edsd.balanceOf(s.addresses.recipient)).to.equal(usd(25000));
      expect(await f.edsd.balanceOf(s.addresses.offRamp)).to.equal(usd(250));
      expect(await f.edsd.balanceOf(f.deployment.accounts.treasury)).to.equal(usd(250));
    });

    it("open (EDSD_TRANSFERS=open): exactly the scenario before D-30 — seven protections, nobody admitted", async function () {
      const { deployment } = await deployLib.deployAll(hre, { log: quiet, edsdTransfers: "open" });
      const f = await contractsOf(deployment);
      const summary = await demoLib.runDemo(hre, deployment, { log: quiet });
      expect(summary.failures).to.deep.equal([]);
      expect(summary.closedLoop).to.deep.equal({ transfersOpen: true, admitted: [], removed: [] });
      expect(summary.protections.map((p) => p.name)).to.deep.equal(demoLib.protectionsFor({ transfersOpen: true, hasBridge: false, edsdBridged: false }));
      expect(summary.protections.map((p) => p.name)).to.have.members(demoLib.PROTECTIONS);
      expect(summary.transactions.some((t) => /Participant/.test(t.label))).to.equal(false);
      for (const who of [summary.order.supplier, summary.addresses.recipient, summary.addresses.offRamp]) {
        expect(await f.edsd.isParticipant(who), who).to.equal(false);
      }
      expect(await f.edsd.balanceOf(summary.addresses.recipient)).to.equal(usd(25000));
    });

    it("closed: refuses to start, sending nothing, when the signer is not EDSD's default admin", async function () {
      const f = await loadFixture(plainFixture);
      await f.edsd.beginDefaultAdminTransfer(f.signers[14].address);
      await f.edsd.connect(f.signers[14]).acceptDefaultAdminTransfer();
      const block = await ethers.provider.getBlockNumber();
      await expect(demoLib.runDemo(hre, f.deployment, { log: quiet }))
        .to.be.rejectedWith(/USDvf is closed \(D-30\) and 0x[0-9a-fA-F]{40} is not the default admin of the EDSD contract/);
      expect(await ethers.provider.getBlockNumber()).to.equal(block);
      // once the (new) admin opens USDvf, the signer no longer needs to be its admin
      await f.edsd.connect(f.signers[14]).openTransfers();
      const summary = await demoLib.runDemo(hre, f.deployment, { log: quiet });
      expect(summary.failures).to.deep.equal([]);
      expect(summary.protections).to.have.lengthOf(7);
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

    it("an admin it is not: FeeRouter handed over, another network admin, a disallowed registry or programme", async function () {
      const run = (d) => demoLib.runDemo(hre, d, { log: quiet });
      let f = await loadFixture(plainFixture);
      await f.energyApp.setEnergyProgramme(ethers.id("REC"), false);
      await expect(run(f.deployment)).to.be.rejectedWith(/does not allow the energy programme REC/);
      await f.energyApp.setEnergyProgramme(ethers.id("REC"), true);
      await f.energyApp.setRegistryAllowed(ethers.id("registry.I-REC"), false);
      await expect(run(f.deployment)).to.be.rejectedWith(/does not allow the registry I-REC/);
      await f.energyApp.setRegistryAllowed(ethers.id("registry.I-REC"), true);
      await f.registry.transferApplication(f.deployment.energy.appId, f.signers[14].address);
      await f.registry.connect(f.signers[14]).acceptApplication(f.deployment.energy.appId);
      await expect(run(f.deployment)).to.be.rejectedWith(/is not the owner of the energy application/);
      await f.registry.transferNetworkAdmin(f.signers[14].address);
      await f.registry.connect(f.signers[14]).acceptNetworkAdmin();
      await expect(run(f.deployment)).to.be.rejectedWith(/is not the network admin of PoVRegistry/);
      await f.feeRouter.beginDefaultAdminTransfer(f.signers[14].address);
      await f.feeRouter.connect(f.signers[14]).acceptDefaultAdminTransfer();
      await expect(run(f.deployment)).to.be.rejectedWith(/is not the admin of FeeRouter/);
    });

    it("a reserve whose period allowance is not below one buyback cannot show the period cap: the demo fails that check and says why", async function () {
      // (12,000 per period with at most 10,000 per buyback: 11,750 are left after the demo's 250)
      const { deployment } = await deployLib.deployAll(hre, { log: quiet, periodCap: ethers.parseUnits("12000", 6) });
      const summary = await demoLib.runDemo(hre, deployment, { log: quiet });
      expect(summary.ok).to.equal(false);
      const cap = summary.protections.find((p) => p.name === "buyback beyond the period cap");
      expect(cap.ok).to.equal(false);
      expect(cap.detail).to.match(/not demonstrable on this configuration/);
      expect(summary.protections.filter((p) => !p.ok).length).to.equal(1);
      expect(summary.failures.some((x) => x.includes("protection shown: buyback beyond the period cap"))).to.equal(true);
    });
  });

  it("script/demo.js exports runDemo and does not run when required", function () {
    expect(wrapper.runDemo).to.equal(demoLib.runDemo);
  });
});
