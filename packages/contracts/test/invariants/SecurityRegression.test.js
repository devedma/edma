// Security regression suite. Each block replays an attack that worked against the old
// SettlementController / PoVGate (see the review's PoC) or that the new design must rule out,
// and shows that it FAILS and that no money moves.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const h = require("../helpers/fixture");

const {
  id, u, Outcome, OrderStatus, MilestoneStatus, LockState, AttestorStatus,
  TRADE_APP, FACT_BOL, ON_BOARD, CUSTOMS, ARRIVAL_QA,
  SCHEMA_ON_BOARD, SCHEMA_CUSTOMS, SCHEMA_ARRIVAL_QA,
  ROLE_CARRIER, ROLE_CUSTOMS_BROKER, ROLE_QA_LAB, ROLE_PORT_AUTHORITY,
  ORG_CARRIER, PO_TOTAL, deployFixture, subjectOf, factOf, povOf,
  createOrder, createAndFund, claimFor, evidenceFor, settleWith, settleResult, settleOk, moneyState,
  signAttestation,
} = h;

describe("Security regression", function () {
  const ORDER1 = id("PO-1");
  const ORDER2 = id("PO-2-other-buyer");
  const REFUND = id("refund");

  /// Two funded $300k orders (30/40/30) for two suppliers, as in the review's PoC.
  async function twoFundedOrders() {
    const f = await deployFixture();
    await createAndFund(f, ORDER1, { supplier: f.supplier.address });
    await createAndFund(f, ORDER2, { supplier: f.supplier2.address });
    f.attackerContract = await (await ethers.getContractFactory("SettlementAttacker")).deploy();
    return f;
  }

  /// The attempt is rejected with (outcome, reason), without reverting, and nothing changes.
  async function expectNoRelease(f, orderId, mid, ev, outcome, reason, caller) {
    const before = await moneyState(f, [ORDER1, ORDER2]);
    const [settled, out, receiptId] = await settleResult(f, orderId, mid, ev, caller);
    expect(settled, "settled").to.equal(false);
    expect(out, "outcome").to.equal(outcome);
    expect(receiptId).to.equal(ethers.ZeroHash);
    const tx = await settleWith(f, orderId, mid, ev, caller);
    await expect(tx).to.emit(f.settlement, "SettlementRejected").withArgs(orderId, mid, outcome, reason);
    await expect(tx).to.not.emit(f.settlement, "MilestoneSettled");
    await expect(tx).to.not.emit(f.edsd, "Released");
    await expect(tx).to.not.emit(f.edsd, "Transfer");
    expect(await moneyState(f, [ORDER1, ORDER2]), "state after the attempt").to.deep.equal(before);
  }

  // ───────────────────────────────────────────────────────────────────────────
  describe("1. an attestation for ON_BOARD cannot release CUSTOMS", function () {
    it("the carrier's ON_BOARD attestation submitted for CUSTOMS → FAIL_SIG, nothing released", async function () {
      const f = await loadFixture(twoFundedOrders);
      const onBoard = await evidenceFor(f, ORDER1, ON_BOARD);
      // The submitter cannot choose subject or schema: settle(ORDER1, CUSTOMS) builds the CUSTOMS
      // claim itself, and the carrier never signed that.
      await expectNoRelease(f, ORDER1, CUSTOMS, onBoard, Outcome.FAIL_SIG, "E_SIG_INVALID", f.attacker);
      await expectNoRelease(f, ORDER1, ARRIVAL_QA, onBoard, Outcome.FAIL_INCOMPLETE, "E_INSUFFICIENT_ATTESTATIONS", f.attacker);
      expect((await f.settlement.getMilestone(ORDER1, CUSTOMS)).status).to.equal(MilestoneStatus.PENDING);
    });

    it("still fails after ON_BOARD has genuinely settled (the old F1)", async function () {
      const f = await loadFixture(twoFundedOrders);
      const { ev } = await settleOk(f, ORDER1, ON_BOARD);
      await expectNoRelease(f, ORDER1, CUSTOMS, ev, Outcome.FAIL_SIG, "E_SIG_INVALID", f.attacker);
      expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(u(89550)); // ON_BOARD only
      expect(await f.edsd.lockedOf(f.supplier.address)).to.equal(u(210000));
    });

    it("the carrier cannot satisfy the CUSTOMS schema even by signing the CUSTOMS claim", async function () {
      const f = await loadFixture(twoFundedOrders);
      // as its own role: the schema's required role is not covered
      const asCarrier = await evidenceFor(f, ORDER1, CUSTOMS, { signers: [[f.carrier, ROLE_CARRIER]] });
      await expectNoRelease(f, ORDER1, CUSTOMS, asCarrier, Outcome.FAIL_INCOMPLETE, "E_QUORUM_MISSING");
      // claiming the broker's role: it does not hold it
      const asBroker = await evidenceFor(f, ORDER1, CUSTOMS, { signers: [[f.carrier, ROLE_CUSTOMS_BROKER]] });
      await expectNoRelease(f, ORDER1, CUSTOMS, asBroker, Outcome.FAIL_SIG, "E_ROLE_NOT_ASSIGNED");
    });

    it("an attestation over the CUSTOMS subject but the ON_BOARD schema does not release CUSTOMS", async function () {
      const f = await loadFixture(twoFundedOrders);
      const ev = await evidenceFor(f, ORDER1, CUSTOMS, { schemaId: SCHEMA_ON_BOARD, signers: [[f.carrier, ROLE_CARRIER]] });
      await expectNoRelease(f, ORDER1, CUSTOMS, ev, Outcome.FAIL_SIG, "E_SIG_INVALID");
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe("2. evidence for order 1 cannot release a milestone of order 2", function () {
    it("order 1's ON_BOARD attestation submitted for order 2 → FAIL_SIG (the old F1b)", async function () {
      const f = await loadFixture(twoFundedOrders);
      const ev1 = await evidenceFor(f, ORDER1, ON_BOARD);
      await expectNoRelease(f, ORDER2, ON_BOARD, ev1, Outcome.FAIL_SIG, "E_SIG_INVALID", f.attacker);
      await expectNoRelease(f, ORDER2, CUSTOMS, ev1, Outcome.FAIL_SIG, "E_SIG_INVALID", f.attacker);

      // and after order 1 has genuinely settled
      await settleWith(f, ORDER1, ON_BOARD, ev1);
      await expectNoRelease(f, ORDER2, ON_BOARD, ev1, Outcome.FAIL_SIG, "E_SIG_INVALID", f.attacker);
      expect(await f.edsd.freeBalanceOf(f.supplier2.address)).to.equal(0n);
      expect(await f.edsd.lockedOf(f.supplier2.address)).to.equal(PO_TOTAL);
      expect((await f.settlement.getOrder(ORDER2)).feesCharged).to.equal(0n);
    });

    it("the full three-attestation evidence of order 1 releases nothing in order 2", async function () {
      const f = await loadFixture(twoFundedOrders);
      for (const mid of [ON_BOARD, CUSTOMS, ARRIVAL_QA]) {
        const { ev } = await settleOk(f, ORDER1, mid);
        const before = await moneyState(f, [ORDER2]);
        const [settled] = await settleResult(f, ORDER2, mid, ev, f.attacker);
        expect(settled).to.equal(false);
        await settleWith(f, ORDER2, mid, ev, f.attacker);
        expect(await moneyState(f, [ORDER2])).to.deep.equal(before);
      }
      expect((await f.settlement.getOrder(ORDER1)).status).to.equal(OrderStatus.COMPLETED);
      expect((await f.settlement.getOrder(ORDER2)).openCount).to.equal(3n);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe("3. replay of a settled milestone's attestations", function () {
    it("the same attestations submitted again by a different account do nothing", async function () {
      const f = await loadFixture(twoFundedOrders);
      const { ev } = await settleOk(f, ORDER1, ON_BOARD, { caller: f.stranger });
      const before = await moneyState(f, [ORDER1, ORDER2]);
      const carrierBefore = await f.registry.getAttestor(TRADE_APP, f.carrier.address);

      for (const who of [f.attacker, f.supplier, f.operator]) {
        await expect(settleWith(f, ORDER1, ON_BOARD, ev, who))
          .to.be.revertedWithCustomError(f.settlement, "MilestoneNotPending")
          .withArgs(ORDER1, ON_BOARD, MilestoneStatus.SETTLED);
      }
      // through a contract, too
      await expect(
        f.attackerContract.settleVia(await f.settlement.getAddress(), ORDER1, ON_BOARD, ev.povHash, ev.factHash, ev.attestations)
      ).to.be.revertedWithCustomError(f.settlement, "MilestoneNotPending");

      expect(await moneyState(f, [ORDER1, ORDER2])).to.deep.equal(before);
      expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(u(89550));
      expect(await f.settlement.receiptCount()).to.equal(1n);
      // the attestor's pass count cannot be inflated by replaying (old P-12 finding)
      const carrierAfter = await f.registry.getAttestor(TRADE_APP, f.carrier.address);
      expect(carrierAfter.passCount).to.equal(carrierBefore.passCount);
      expect(carrierAfter.passCount).to.equal(1n);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe("4. replay with a different factHash or povHash than the attestor signed", function () {
    it("changing either hash invalidates the signature → FAIL_SIG (the old F2)", async function () {
      const f = await loadFixture(twoFundedOrders);
      const now = await time.latest();
      // A long-lived attestation, so only the hash change is in play.
      const ev = await evidenceFor(f, ORDER1, ON_BOARD, { issuedAt: now, expiresAt: now + 365 * 86400 });

      const newFact = { ...ev, factHash: id("a fresh uniqueness key") };
      await expectNoRelease(f, ORDER1, ON_BOARD, newFact, Outcome.FAIL_SIG, "E_SIG_INVALID", f.attacker);
      const newPov = { ...ev, povHash: id("other evidence") };
      await expectNoRelease(f, ORDER1, ON_BOARD, newPov, Outcome.FAIL_SIG, "E_SIG_INVALID", f.attacker);
      const both = { ...ev, povHash: id("other evidence"), factHash: id("a fresh uniqueness key") };
      await expectNoRelease(f, ORDER1, ON_BOARD, both, Outcome.FAIL_SIG, "E_SIG_INVALID", f.attacker);
    });

    it("30 days later: a new factHash is still FAIL_SIG, and the signed hashes are now stale", async function () {
      const f = await loadFixture(twoFundedOrders);
      const now = await time.latest();
      const ev = await evidenceFor(f, ORDER1, ON_BOARD, { issuedAt: now, expiresAt: now + 365 * 86400 });
      await time.increase(30 * 86400);

      await expectNoRelease(f, ORDER1, ON_BOARD, { ...ev, factHash: id("K2") }, Outcome.FAIL_SIG, "E_SIG_INVALID", f.attacker);
      await expectNoRelease(f, ORDER1, ON_BOARD, { ...ev, povHash: id("P2") }, Outcome.FAIL_SIG, "E_SIG_INVALID", f.attacker);
      await expectNoRelease(f, ORDER1, ON_BOARD, ev, Outcome.FAIL_STALE, "E_STALE_ATTESTATION", f.attacker);
      expect(await f.edsd.lockedOf(f.supplier.address)).to.equal(PO_TOTAL);
    });

    it("after a milestone settled, its attestation with a new factHash cannot settle anything else", async function () {
      const f = await loadFixture(twoFundedOrders);
      const { ev } = await settleOk(f, ORDER1, ON_BOARD);
      const forged = { ...ev, factHash: id("K2") };
      await expect(settleWith(f, ORDER1, ON_BOARD, forged, f.attacker)).to.be.revertedWithCustomError(
        f.settlement,
        "MilestoneNotPending"
      );
      await expectNoRelease(f, ORDER1, CUSTOMS, forged, Outcome.FAIL_SIG, "E_SIG_INVALID", f.attacker);
      await expectNoRelease(f, ORDER2, ON_BOARD, forged, Outcome.FAIL_SIG, "E_SIG_INVALID", f.attacker);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe("5. stale and expired attestations", function () {
    it("older than the schema's max age → FAIL_STALE; re-dating it breaks the signature", async function () {
      const f = await loadFixture(twoFundedOrders);
      const now = await time.latest();
      const ev = await evidenceFor(f, ORDER1, ON_BOARD, { issuedAt: now, expiresAt: now + 365 * 86400 });
      await time.increase(h.MAX_AGE_ON_BOARD + 1);
      await expectNoRelease(f, ORDER1, ON_BOARD, ev, Outcome.FAIL_STALE, "E_STALE_ATTESTATION", f.attacker);

      // The submitter rewrites issuedAt to "now": issuedAt is inside the signature.
      const later = await time.latest();
      const redated = { ...ev, attestations: [{ ...ev.attestations[0], issuedAt: later }] };
      await expectNoRelease(f, ORDER1, ON_BOARD, redated, Outcome.FAIL_SIG, "E_SIG_INVALID", f.attacker);
      expect(await f.edsd.lockedOf(f.supplier.address)).to.equal(PO_TOTAL);
    });

    it("exactly at the max age it is still accepted; one second later it is not", async function () {
      const f = await loadFixture(twoFundedOrders);
      const now = await time.latest();
      const opts = { issuedAt: now, expiresAt: now + 365 * 86400 };
      const ev1 = await evidenceFor(f, ORDER1, ON_BOARD, opts);
      const ev2 = await evidenceFor(f, ORDER2, ON_BOARD, opts);
      await time.setNextBlockTimestamp(now + h.MAX_AGE_ON_BOARD);
      await expect(settleWith(f, ORDER1, ON_BOARD, ev1)).to.emit(f.settlement, "MilestoneSettled");
      await time.setNextBlockTimestamp(now + h.MAX_AGE_ON_BOARD + 1);
      await expect(settleWith(f, ORDER2, ON_BOARD, ev2))
        .to.emit(f.settlement, "SettlementRejected")
        .withArgs(ORDER2, ON_BOARD, Outcome.FAIL_STALE, "E_STALE_ATTESTATION");
      expect(await f.edsd.freeBalanceOf(f.supplier2.address)).to.equal(0n);
    });

    it("past expiresAt → FAIL_STALE; extending expiresAt breaks the signature", async function () {
      const f = await loadFixture(twoFundedOrders);
      const now = await time.latest();
      const ev = await evidenceFor(f, ORDER1, ON_BOARD, { issuedAt: now, expiresAt: now + 600 });
      await time.increase(601);
      await expectNoRelease(f, ORDER1, ON_BOARD, ev, Outcome.FAIL_STALE, "E_EXPIRED_ATTESTATION", f.attacker);

      const later = await time.latest();
      const extended = { ...ev, attestations: [{ ...ev.attestations[0], expiresAt: later + 3600 }] };
      await expectNoRelease(f, ORDER1, ON_BOARD, extended, Outcome.FAIL_SIG, "E_SIG_INVALID", f.attacker);
      const both = { ...ev, attestations: [{ ...ev.attestations[0], issuedAt: later, expiresAt: later + 3600 }] };
      await expectNoRelease(f, ORDER1, ON_BOARD, both, Outcome.FAIL_SIG, "E_SIG_INVALID", f.attacker);
    });

    it("one stale signature among two is enough to reject (ARRIVAL_QA)", async function () {
      const f = await loadFixture(twoFundedOrders);
      const claim = await claimFor(f, ORDER1, ARRIVAL_QA);
      const t0 = await time.latest();
      const old = await signAttestation(f.qaLab, f.gate, claim, ROLE_QA_LAB, t0, t0 + 365 * 86400);
      await time.increase(h.MAX_AGE_ARRIVAL + 1);
      const t1 = await time.latest();
      const fresh = await signAttestation(f.port, f.gate, claim, ROLE_PORT_AUTHORITY, t1, t1 + 3600);
      const ev = { povHash: claim.povHash, factHash: claim.factHash, attestations: [fresh, old] };
      await expectNoRelease(f, ORDER1, ARRIVAL_QA, ev, Outcome.FAIL_STALE, "E_STALE_ATTESTATION", f.attacker);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe("6. one fact, one claim", function () {
    it("the same bill of lading cannot settle ON_BOARD of two orders, but backs ON_BOARD and CUSTOMS of one", async function () {
      const f = await loadFixture(twoFundedOrders);
      const BOL = id("BL MAEU-123456789 / voyage 042E");

      // Order 1 ships on this bill of lading.
      await settleOk(f, ORDER1, ON_BOARD, { factHash: BOL });
      const key = await f.gate.uniquenessKeyFor(TRADE_APP, SCHEMA_ON_BOARD, BOL);
      expect(await f.ledger.isClaimed(key)).to.equal(true);

      // Order 2 presents the same bill of lading, with a genuine, fresh carrier signature.
      const dup = await evidenceFor(f, ORDER2, ON_BOARD, { factHash: BOL });
      await expectNoRelease(f, ORDER2, ON_BOARD, dup, Outcome.FAIL_DUPLICATE, "E_FACT_ALREADY_CLAIMED");
      // different evidence hash, same fact: still a duplicate
      const dup2 = await evidenceFor(f, ORDER2, ON_BOARD, { factHash: BOL, povHash: id("rescanned documents") });
      await expectNoRelease(f, ORDER2, ON_BOARD, dup2, Outcome.FAIL_DUPLICATE, "E_FACT_ALREADY_CLAIMED");
      expect(await f.edsd.freeBalanceOf(f.supplier2.address)).to.equal(0n);
      expect(await f.edsd.lockedOf(f.supplier2.address)).to.equal(PO_TOTAL);

      // The same bill of lading backs CUSTOMS of order 1: a different purpose, a different key.
      const { tx } = await settleOk(f, ORDER1, CUSTOMS, { factHash: BOL });
      await expect(tx).to.emit(f.settlement, "MilestoneSettled");
      expect(await f.gate.uniquenessKeyFor(TRADE_APP, SCHEMA_CUSTOMS, BOL)).to.not.equal(key);
      expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(u(89550) + u(119400));

      // ...and then CUSTOMS of order 2 is a duplicate as well.
      const dup3 = await evidenceFor(f, ORDER2, CUSTOMS, { factHash: BOL });
      await expectNoRelease(f, ORDER2, CUSTOMS, dup3, Outcome.FAIL_DUPLICATE, "E_FACT_ALREADY_CLAIMED");

      // Order 2 settles with its own bill of lading.
      await expect((await settleOk(f, ORDER2, ON_BOARD, { factHash: id("BL MAEU-999") })).tx).to.emit(
        f.settlement,
        "MilestoneSettled"
      );
    });

    it("a fact stays claimed after its record is revoked", async function () {
      const f = await loadFixture(twoFundedOrders);
      const BOL = id("BL-revoked");
      await settleOk(f, ORDER1, ON_BOARD, { factHash: BOL });
      const recordId = (await f.settlement.getMilestone(ORDER1, ON_BOARD)).recordId;
      await f.gate.connect(f.appOwner).revoke(recordId, "forged bill of lading");
      const dup = await evidenceFor(f, ORDER2, ON_BOARD, { factHash: BOL });
      await expectNoRelease(f, ORDER2, ON_BOARD, dup, Outcome.FAIL_DUPLICATE, "E_FACT_ALREADY_CLAIMED");
      // "paid slices remain paid", and the paid milestone cannot be settled a second time
      expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(u(89550));
      const again = await evidenceFor(f, ORDER1, ON_BOARD, { factHash: id("BL-other") });
      await expect(settleWith(f, ORDER1, ON_BOARD, again)).to.be.revertedWithCustomError(f.settlement, "MilestoneNotPending");
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe("7. an attestor admitted by a different application", function () {
    const APP_B = id("app.someone-else");

    async function withSecondApp() {
      const f = await twoFundedOrders();
      // Application B has its own attestor holding a role with the SAME name, and the same schema ids.
      await f.registry.connect(f.admin).registerApplication(APP_B, f.appBOwner.address, "Someone else's app");
      await f.registry.connect(f.appBOwner).admitAttestor(APP_B, f.foreignCarrier.address, id("org.b-carrier"), [ROLE_CARRIER, ROLE_CUSTOMS_BROKER]);
      await f.registry.connect(f.appBOwner).setSchema(APP_B, SCHEMA_ON_BOARD, {
        requiredRoles: [ROLE_CARRIER], minAttestations: 1, maxAgeSeconds: 3600,
        factType: id("B_LOCAL_FACT"), purpose: ON_BOARD, globalFact: false, active: true,
      });
      return f;
    }

    it("cannot satisfy the trade application's schema → FAIL_SIG / E_ATTESTOR_UNKNOWN", async function () {
      const f = await loadFixture(withSecondApp);
      expect(await f.registry.hasRole(APP_B, f.foreignCarrier.address, ROLE_CARRIER)).to.equal(true);
      expect(await f.registry.hasRole(TRADE_APP, f.foreignCarrier.address, ROLE_CARRIER)).to.equal(false);

      // It signs exactly the claim TradeSettlement builds (trade appId, right subject and schema).
      const ev = await evidenceFor(f, ORDER1, ON_BOARD, { signers: [[f.foreignCarrier, ROLE_CARRIER]] });
      await expectNoRelease(f, ORDER1, ON_BOARD, ev, Outcome.FAIL_SIG, "E_ATTESTOR_UNKNOWN", f.attacker);
      const ev2 = await evidenceFor(f, ORDER1, CUSTOMS, { signers: [[f.foreignCarrier, ROLE_CUSTOMS_BROKER]] });
      await expectNoRelease(f, ORDER1, CUSTOMS, ev2, Outcome.FAIL_SIG, "E_ATTESTOR_UNKNOWN", f.attacker);
    });

    it("an attestation it signed in its own application's space does not verify here", async function () {
      const f = await loadFixture(withSecondApp);
      // signed for TradeSettlement as consumer, so that the application is the only difference
      const ev = await evidenceFor(f, ORDER1, ON_BOARD, {
        appId: APP_B, signers: [[f.foreignCarrier, ROLE_CARRIER]], consumer: f.settlement,
      });
      await expectNoRelease(f, ORDER1, ON_BOARD, ev, Outcome.FAIL_SIG, "E_SIG_INVALID", f.attacker);
    });

    it("a PASS obtained in application B for the same subject releases nothing in the trade application", async function () {
      const f = await loadFixture(withSecondApp);
      await f.registry.connect(f.appBOwner).setConsumer(APP_B, await f.attackerContract.getAddress(), true);
      const claimB = await claimFor(f, ORDER1, ON_BOARD, { appId: APP_B, schemaId: SCHEMA_ON_BOARD });
      const now = await time.latest();
      // signed for the consumer that will call the gate: the attacker's contract
      const att = await signAttestation(f.foreignCarrier, f.gate, claimB, ROLE_CARRIER, now, now + 3600, f.attackerContract);

      const before = await moneyState(f, [ORDER1, ORDER2]);
      await f.attackerContract.verifyDirect(await f.gate.getAddress(), claimB, [att]);
      expect(await f.attackerContract.passes()).to.equal(1n); // B's record exists, in B's space
      expect(await f.gate.recordOf(APP_B, claimB.subject)).to.not.equal(ethers.ZeroHash);
      expect(await f.gate.recordOf(TRADE_APP, claimB.subject)).to.equal(ethers.ZeroHash);

      // Spending a pass on the trade milestone, in the same transaction as the old PoC did
      // (a second claim in B's space, with the attestation B's attestor signed for it):
      const claimB2 = { ...claimB, subject: subjectOf(ORDER1, CUSTOMS), factHash: id("another fact of B") };
      await expect(
        f.attackerContract.passThenSettle(
          await f.gate.getAddress(), await f.settlement.getAddress(),
          claimB2,
          [await signAttestation(f.foreignCarrier, f.gate, claimB2, ROLE_CARRIER, now, now + 3600, f.attackerContract)],
          ORDER1, ON_BOARD
        )
      ).to.not.be.reverted; // B's pass succeeds; the settle inside is rejected:
      const after = await moneyState(f, [ORDER1, ORDER2]);
      expect(after.holders).to.deep.equal(before.holders);
      expect(after.orders).to.deep.equal(before.orders);
      expect(after.totalLocked).to.equal(before.totalLocked);
      expect(after.receiptCount).to.equal(before.receiptCount);
      expect(await f.attackerContract.passes()).to.equal(2n);
      expect((await f.settlement.getMilestone(ORDER1, ON_BOARD)).status).to.equal(MilestoneStatus.PENDING);

      // And the genuine evidence still settles the milestone afterwards.
      await expect((await settleOk(f, ORDER1, ON_BOARD)).tx).to.emit(f.settlement, "MilestoneSettled");
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe("8. nobody but TradeSettlement can create records in the trade application's space", function () {
    it("an attacker contract and an EOA calling gate.verify with valid attestations revert", async function () {
      const f = await loadFixture(twoFundedOrders);
      const ev = await evidenceFor(f, ORDER1, ON_BOARD); // genuine, valid, fresh
      const gateAddr = await f.gate.getAddress();
      const before = await moneyState(f, [ORDER1, ORDER2]);

      for (const who of [f.attacker, f.supplier, f.operator, f.admin, f.appOwner, f.carrier]) {
        await expect(f.gate.connect(who).verify(ev.claim, ev.attestations))
          .to.be.revertedWithCustomError(f.gate, "NotConsumer")
          .withArgs(TRADE_APP, who.address);
      }
      await expect(f.attackerContract.connect(f.attacker).verifyDirect(gateAddr, ev.claim, ev.attestations))
        .to.be.revertedWithCustomError(f.gate, "NotConsumer")
        .withArgs(TRADE_APP, await f.attackerContract.getAddress());
      // the old PoC: pass for one milestone, then settle another, in one transaction
      await expect(
        f.attackerContract
          .connect(f.attacker)
          .passThenSettle(gateAddr, await f.settlement.getAddress(), ev.claim, ev.attestations, ORDER1, CUSTOMS)
      ).to.be.revertedWithCustomError(f.gate, "NotConsumer");
      await expect(
        f.attackerContract
          .connect(f.attacker)
          .passThenSettle(gateAddr, await f.settlement.getAddress(), ev.claim, ev.attestations, ORDER2, ON_BOARD)
      ).to.be.revertedWithCustomError(f.gate, "NotConsumer");

      expect(await moneyState(f, [ORDER1, ORDER2])).to.deep.equal(before);
      expect(await f.gate.recordCount()).to.equal(0n);
      expect(await f.gate.recordOf(TRADE_APP, subjectOf(ORDER1, ON_BOARD))).to.equal(ethers.ZeroHash);
      expect(await f.attackerContract.passes()).to.equal(0n);

      // The direct calls did not burn the evidence: the front door still works with it.
      await expect(settleWith(f, ORDER1, ON_BOARD, ev)).to.emit(f.settlement, "MilestoneSettled");
      const rec = await f.gate.getRecord(await f.gate.recordOf(TRADE_APP, subjectOf(ORDER1, ON_BOARD)));
      expect(rec.consumer).to.equal(await f.settlement.getAddress());
    });

    it("only the application owner can add a consumer; the attacker cannot make itself one", async function () {
      const f = await loadFixture(twoFundedOrders);
      const atk = await f.attackerContract.getAddress();
      for (const who of [f.attacker, f.admin, f.operator]) {
        await expect(f.registry.connect(who).setConsumer(TRADE_APP, atk, true)).to.be.revertedWithCustomError(
          f.registry,
          "NotApplicationOwner"
        );
      }
      expect(await f.registry.isConsumer(TRADE_APP, atk)).to.equal(false);
    });

    it("nobody but TradeSettlement can mint, release or reclaim EDSD", async function () {
      const f = await loadFixture(twoFundedOrders);
      const lockId = subjectOf(ORDER1, ON_BOARD);
      for (const who of [f.attacker, f.supplier, f.operator, f.admin]) {
        await expect(f.edsd.connect(who).release(lockId, [], [])).to.be.revertedWithCustomError(
          f.edsd,
          "AccessControlUnauthorizedAccount"
        );
        await expect(f.edsd.connect(who).reclaim(lockId, REFUND)).to.be.revertedWithCustomError(
          f.edsd,
          "AccessControlUnauthorizedAccount"
        );
        await expect(f.edsd.connect(who).mintLocked(who.address, id("x"), u(1), id("ref"))).to.be.revertedWithCustomError(
          f.edsd,
          "AccessControlUnauthorizedAccount"
        );
      }
      expect((await f.edsd.getLock(await f.settlement.getAddress(), lockId)).state).to.equal(LockState.LOCKED);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe("9. a suspended attestor cannot release funds", function () {
    it("suspended by the application → FAIL_REVOKED; the key cannot be reinstated; a NEW key of the organisation settles", async function () {
      const f = await loadFixture(twoFundedOrders);
      const ev = await evidenceFor(f, ORDER1, ON_BOARD); // signed while the carrier was active
      await f.registry.connect(f.appOwner).setAttestorStatus(TRADE_APP, f.carrier.address, AttestorStatus.SUSPENDED, "investigation");
      await expectNoRelease(f, ORDER1, ON_BOARD, ev, Outcome.FAIL_REVOKED, "E_ATTESTOR_NOT_ACTIVE", f.attacker);
      // a signature made after the suspension is no better
      const ev2 = await evidenceFor(f, ORDER1, ON_BOARD);
      await expectNoRelease(f, ORDER1, ON_BOARD, ev2, Outcome.FAIL_REVOKED, "E_ATTESTOR_NOT_ACTIVE", f.attacker);

      await time.increase(5);
      await expect(
        f.registry.connect(f.appOwner).setAttestorStatus(TRADE_APP, f.carrier.address, AttestorStatus.ACTIVE, "cleared")
      ).to.be.revertedWithCustomError(f.registry, "ReinstatementNotAllowed");
      // what the suspended key signed stays worthless (group 16); the carrier line comes back
      // with a new key (admitted by the application, approved by the network), which settles
      await f.registry.connect(f.appOwner).admitAttestor(TRADE_APP, f.foreignCarrier.address, ORG_CARRIER, [ROLE_CARRIER]);
      await f.registry.connect(f.admin).setFactTypeAttestor(FACT_BOL, f.foreignCarrier.address, true);
      await expectNoRelease(f, ORDER1, ON_BOARD, ev2, Outcome.FAIL_REVOKED, "E_ATTESTOR_NOT_ACTIVE", f.attacker);
      const fresh = await evidenceFor(f, ORDER1, ON_BOARD, { signers: [[f.foreignCarrier, ROLE_CARRIER]] });
      await expect(settleWith(f, ORDER1, ON_BOARD, fresh)).to.emit(f.settlement, "MilestoneSettled");
    });

    it("revoked by the application → FAIL_REVOKED, for good", async function () {
      const f = await loadFixture(twoFundedOrders);
      const ev = await evidenceFor(f, ORDER1, CUSTOMS);
      await f.registry.connect(f.appOwner).setAttestorStatus(TRADE_APP, f.broker.address, AttestorStatus.REVOKED, "fraud");
      await expectNoRelease(f, ORDER1, CUSTOMS, ev, Outcome.FAIL_REVOKED, "E_ATTESTOR_NOT_ACTIVE", f.attacker);
      await expect(
        f.registry.connect(f.appOwner).setAttestorStatus(TRADE_APP, f.broker.address, AttestorStatus.ACTIVE, "oops")
      ).to.be.revertedWithCustomError(f.registry, "AttestorIsRevoked");
    });

    it("suspended network-wide → FAIL_REVOKED, even though the application still lists it as active", async function () {
      const f = await loadFixture(twoFundedOrders);
      const ev = await evidenceFor(f, ORDER1, ON_BOARD);
      await f.registry.connect(f.admin).setNetworkSuspended(f.carrier.address, true, "key compromised");
      expect((await f.registry.getAttestor(TRADE_APP, f.carrier.address)).status).to.equal(AttestorStatus.ACTIVE);
      await expectNoRelease(f, ORDER1, ON_BOARD, ev, Outcome.FAIL_REVOKED, "E_ATTESTOR_NOT_ACTIVE", f.attacker);
      await expectNoRelease(f, ORDER2, ON_BOARD, await evidenceFor(f, ORDER2, ON_BOARD), Outcome.FAIL_REVOKED, "E_ATTESTOR_NOT_ACTIVE");
      // the application owner cannot lift a network suspension
      await expect(f.registry.connect(f.appOwner).setNetworkSuspended(f.carrier.address, false, "")).to.be.revertedWithCustomError(
        f.registry,
        "NotNetworkAdmin"
      );
    });

    it("one suspended attestor among two blocks a two-signature milestone", async function () {
      const f = await loadFixture(twoFundedOrders);
      const ev = await evidenceFor(f, ORDER1, ARRIVAL_QA);
      await f.registry.connect(f.admin).setNetworkSuspended(f.port.address, true, "key compromised");
      await expectNoRelease(f, ORDER1, ARRIVAL_QA, ev, Outcome.FAIL_REVOKED, "E_ATTESTOR_NOT_ACTIVE", f.attacker);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe("10. locked EDSD cannot leave the supplier's wallet before settlement", function () {
    it("by transfer, transferFrom, redemption, or any controller function called by the supplier", async function () {
      const f = await loadFixture(twoFundedOrders);
      const s = f.supplier;
      const edsd = f.edsd;
      // The worst case for the lock: the attacker is an admitted participant (D-30), so only the
      // lock rule stands between it and the locked USDvf.
      await edsd.connect(f.admin).admitParticipant(f.attacker.address);
      const before = await moneyState(f, [ORDER1, ORDER2]);

      for (const amount of [1n, u(90000), PO_TOTAL]) {
        await expect(edsd.connect(s).transfer(f.recipient.address, amount), `transfer ${amount}`).to.be.revertedWithCustomError(
          edsd,
          "InsufficientFreeBalance"
        );
        await expect(edsd.connect(s).transfer(f.attacker.address, amount)).to.be.revertedWithCustomError(edsd, "InsufficientFreeBalance");
      }
      // self-transfer does not launder the lock
      await expect(edsd.connect(s).transfer(s.address, 1n)).to.be.revertedWithCustomError(edsd, "InsufficientFreeBalance");

      // allowance path
      await edsd.connect(s).approve(f.attacker.address, ethers.MaxUint256);
      await expect(edsd.connect(f.attacker).transferFrom(s.address, f.attacker.address, 1n)).to.be.revertedWithCustomError(
        edsd,
        "InsufficientFreeBalance"
      );
      await expect(edsd.connect(f.attacker).transferFrom(s.address, f.attacker.address, PO_TOTAL)).to.be.revertedWithCustomError(
        edsd,
        "InsufficientFreeBalance"
      );
      await edsd.connect(s).approve(f.attacker.address, 0n);

      // redemption path
      await expect(edsd.connect(s).requestRedemption(1n, id("payout"))).to.be.revertedWithCustomError(edsd, "InsufficientFreeBalance");
      await expect(edsd.connect(s).requestRedemption(PO_TOTAL, id("payout"))).to.be.revertedWithCustomError(
        edsd,
        "InsufficientFreeBalance"
      );

      // controller functions
      const lockId = subjectOf(ORDER1, ON_BOARD);
      await expect(edsd.connect(s).release(lockId, [], [])).to.be.revertedWithCustomError(edsd, "AccessControlUnauthorizedAccount");
      await expect(edsd.connect(s).release(lockId, [s.address], [0n])).to.be.revertedWithCustomError(
        edsd,
        "AccessControlUnauthorizedAccount"
      );

      expect(await moneyState(f, [ORDER1, ORDER2])).to.deep.equal(before);
      expect(await edsd.balanceOf(s.address)).to.equal(PO_TOTAL);
      expect(await edsd.lockedOf(s.address)).to.equal(PO_TOTAL);
      expect(await edsd.freeBalanceOf(s.address)).to.equal(0n);
    });

    it("after one milestone settles only its net is movable; the rest stays locked", async function () {
      const f = await loadFixture(twoFundedOrders);
      await f.edsd.connect(f.admin).admitParticipant(f.attacker.address); // worst case, as above (D-30)
      await settleOk(f, ORDER1, ON_BOARD);
      const net = u(89550);
      await expect(f.edsd.connect(f.supplier).transfer(f.recipient.address, net + 1n)).to.be.revertedWithCustomError(
        f.edsd,
        "InsufficientFreeBalance"
      );
      await f.edsd.connect(f.supplier).approve(f.attacker.address, ethers.MaxUint256);
      await expect(
        f.edsd.connect(f.attacker).transferFrom(f.supplier.address, f.attacker.address, net + 1n)
      ).to.be.revertedWithCustomError(f.edsd, "InsufficientFreeBalance");
      await expect(f.edsd.connect(f.supplier).requestRedemption(net + 1n, id("payout"))).to.be.revertedWithCustomError(
        f.edsd,
        "InsufficientFreeBalance"
      );
      await f.edsd.connect(f.supplier).transfer(f.recipient.address, net);
      expect(await f.edsd.balanceOf(f.supplier.address)).to.equal(u(210000));
      expect(await f.edsd.lockedOf(f.supplier.address)).to.equal(u(210000));
      await expect(f.edsd.connect(f.supplier).transfer(f.recipient.address, 1n)).to.be.revertedWithCustomError(
        f.edsd,
        "InsufficientFreeBalance"
      );
    });

    it("free EDSD received from elsewhere does not unlock locked EDSD", async function () {
      const f = await loadFixture(twoFundedOrders);
      // supplier2 settles a milestone and sends its free EDSD to supplier 1, who is fully locked
      await settleOk(f, ORDER2, ON_BOARD);
      await f.edsd.connect(f.supplier2).transfer(f.supplier.address, u(1000));
      await expect(f.edsd.connect(f.supplier).transfer(f.recipient.address, u(1000) + 1n)).to.be.revertedWithCustomError(
        f.edsd,
        "InsufficientFreeBalance"
      );
      await f.edsd.connect(f.supplier).transfer(f.recipient.address, u(1000));
      expect(await f.edsd.lockedOf(f.supplier.address)).to.equal(PO_TOTAL);
      expect(await f.edsd.balanceOf(f.supplier.address)).to.equal(PO_TOTAL);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe("11. no funds without full funding", function () {
    it("settle on a CREATED (unfunded) order is rejected, with perfectly valid evidence", async function () {
      const f = await loadFixture(deployFixture);
      await createOrder(f, ORDER1);
      const before = await moneyState(f, [ORDER1]);
      for (const mid of [ON_BOARD, CUSTOMS, ARRIVAL_QA]) {
        const ev = await evidenceFor(f, ORDER1, mid);
        const [settled, outcome, receiptId] = await settleResult(f, ORDER1, mid, ev);
        expect([settled, outcome, receiptId]).to.deep.equal([false, BigInt(Outcome.FAIL_PENDING_FUNDS), ethers.ZeroHash]);
        const tx = await settleWith(f, ORDER1, mid, ev);
        await expect(tx)
          .to.emit(f.settlement, "SettlementRejected")
          .withArgs(ORDER1, mid, Outcome.FAIL_PENDING_FUNDS, "E_ORDER_NOT_FUNDED");
        await expect(tx).to.not.emit(f.gate, "ClaimPassed"); // no PoV record is created for an unfunded order
        await expect(tx).to.not.emit(f.edsd, "Transfer");
      }
      expect(await moneyState(f, [ORDER1])).to.deep.equal(before);
      expect(await f.edsd.totalSupply()).to.equal(0n);
      expect(await f.edsd.totalLocked()).to.equal(0n);
      expect(await f.gate.recordCount()).to.equal(0n);
      expect(await f.ledger.claimCount()).to.equal(0n);
      expect((await f.settlement.getOrder(ORDER1)).status).to.equal(OrderStatus.CREATED);
    });

    it("an order is funded in full or not at all: there is no partially funded state to settle against", async function () {
      const f = await loadFixture(deployFixture);
      await createOrder(f, ORDER1);
      // The only funding entry point mints every tranche in one transaction.
      await f.settlement.connect(f.operator).fundOrder(ORDER1, id("wire"));
      let lockedSum = 0n;
      for (const mid of await f.settlement.getMilestoneIds(ORDER1)) {
        const lock = await f.edsd.getLock(await f.settlement.getAddress(), subjectOf(ORDER1, mid));
        expect(lock.state).to.equal(LockState.LOCKED);
        expect(lock.holder).to.equal(f.supplier.address);
        expect(lock.amount).to.equal((await f.settlement.getMilestone(ORDER1, mid)).amount);
        lockedSum += lock.amount;
      }
      expect(lockedSum).to.equal(PO_TOTAL);
      expect(await f.edsd.totalSupply()).to.equal(PO_TOTAL);
      // What is released never exceeds what was minted for the milestone.
      await settleOk(f, ORDER1, ON_BOARD);
      expect(await f.edsd.totalSupply()).to.equal(PO_TOTAL);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe("12. accounting invariant under a random sequence of fund / settle / cancel", function () {
    function prng(seed) {
      let a = seed >>> 0;
      return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }

    const SCHEMAS = [SCHEMA_ON_BOARD, SCHEMA_CUSTOMS, SCHEMA_ARRIVAL_QA];

    async function run(seed, nOrders, nSteps) {
      const f = await loadFixture(deployFixture);
      const rnd = prng(seed);
      const int = (n) => Math.floor(rnd() * n);
      const pick = (arr) => arr[int(arr.length)];
      const suppliers = [f.supplier, f.supplier2, f.recipient];
      const sinks = [f.stranger, f.attacker];
      // The transfers of this run go to the two sinks: admitted (D-30), so that the accounting is what
      // is tested here. The closed loop under random sequences is in test/settlement/Stateful.test.js.
      await f.edsd.connect(f.admin).admitParticipants(sinks.map((x) => x.address));
      const holders = [...suppliers, ...sinks, f.treasury, f.burnReserve].map((x) => x.address);

      // Orders with random totals (deliberately not round), 1–5 milestones, random weights.
      const orders = [];
      for (let i = 0; i < nOrders; i++) {
        const orderId = id(`INV-${seed}-${i}`);
        const count = 1 + int(5);
        let left = 10000;
        const milestones = [];
        for (let j = 0; j < count; j++) {
          const remaining = count - j - 1;
          const w = j === count - 1 ? left : 1 + int(left - remaining);
          left -= w;
          milestones.push({ milestoneId: id(`M${j}`), weightBps: w, schemaId: pick(SCHEMAS) });
        }
        const totalValue = BigInt(1000 + int(5_000_000)) * 1_000_000n + BigInt(int(1_000_000));
        const supplier = pick(suppliers);
        await createOrder(f, orderId, { supplier: supplier.address, totalValue, milestones });
        orders.push({ orderId, totalValue, supplier, milestones });
      }

      const settledReceipts = [];
      let counts = { fund: 0, settle: 0, reject: 0, cancelMilestone: 0, cancelOrder: 0, transfer: 0, freeze: 0 };

      async function check(label) {
        const edsd = f.edsd;
        // (a) totalSupply == sum of the balances of everyone who can hold EDSD here
        let sum = 0n;
        for (const a of holders) {
          const bal = await edsd.balanceOf(a);
          expect(bal >= (await edsd.lockedOf(a)), `${label}: balance >= locked`).to.equal(true);
          sum += bal;
        }
        expect(await edsd.totalSupply(), `${label}: totalSupply == sum of balances`).to.equal(sum);
        expect(await edsd.balanceOf(await f.settlement.getAddress())).to.equal(0n);

        // (b) totalLocked == sum of PENDING milestone amounts of FUNDED orders
        let pending = 0n;
        const lockedBySupplier = {};
        let feesAll = 0n;
        let minted = 0n;
        for (const o of orders) {
          const ord = await f.settlement.getOrder(o.orderId);
          feesAll += ord.feesCharged;
          let open = 0n, amounts = 0n, orderFees = 0n;
          for (const m of o.milestones) {
            const ms = await f.settlement.getMilestone(o.orderId, m.milestoneId);
            amounts += ms.amount;
            const lock = await edsd.getLock(await f.settlement.getAddress(), subjectOf(o.orderId, m.milestoneId));
            if (Number(ms.status) === MilestoneStatus.PENDING) {
              open += 1n;
              if (Number(ord.status) === OrderStatus.FUNDED) {
                pending += ms.amount;
                lockedBySupplier[o.supplier.address] = (lockedBySupplier[o.supplier.address] ?? 0n) + ms.amount;
                expect(Number(lock.state), `${label}: pending milestone is locked`).to.equal(LockState.LOCKED);
                expect(lock.amount).to.equal(ms.amount);
              } else {
                expect(Number(lock.state), `${label}: unfunded milestone has no lock`).to.equal(LockState.NONE);
              }
            } else if (Number(ms.status) === MilestoneStatus.SETTLED) {
              expect(Number(lock.state)).to.equal(LockState.RELEASED);
              // (c) trancheGross == fee + netToSupplier for every settled milestone
              const r = await f.settlement.getReceipt(ms.receiptId);
              expect(r.trancheGross, `${label}: receipt gross`).to.equal(ms.amount);
              expect(r.fee + r.netToSupplier, `${label}: gross == fee + net`).to.equal(r.trancheGross);
              expect(r.treasuryAmount + r.burnReserveAmount).to.equal(r.fee);
              expect(r.burnReserveAmount).to.equal(r.fee / 2n);
              expect(await f.gate.isValid(ms.recordId), `${label}: settled milestone has a valid PoV record`).to.equal(true);
              expect((await f.gate.getRecord(ms.recordId)).subject).to.equal(subjectOf(o.orderId, m.milestoneId));
              orderFees += r.fee;
            } else {
              expect(Number(lock.state)).to.equal(LockState.RECLAIMED);
            }
          }
          expect(amounts, `${label}: tranches sum to the order total`).to.equal(o.totalValue);
          expect(ord.feesCharged, `${label}: feesCharged == sum of receipt fees`).to.equal(orderFees);
          expect(ord.feesCharged <= (o.totalValue * 150n) / 10000n).to.equal(true);
          if (Number(ord.status) === OrderStatus.FUNDED) {
            expect(ord.openCount, `${label}: openCount`).to.equal(open);
            expect(open > 0n).to.equal(true);
          }
          if (Number(ord.status) !== OrderStatus.CREATED && ord.paymentRef !== ethers.ZeroHash) minted += o.totalValue;
        }
        expect(await edsd.totalLocked(), `${label}: totalLocked == pending of funded orders`).to.equal(pending);
        for (const s of suppliers) {
          expect(await edsd.lockedOf(s.address), `${label}: lockedOf supplier`).to.equal(lockedBySupplier[s.address] ?? 0n);
        }
        // fees collected == fees recorded; supply == minted - reclaimed
        expect((await edsd.balanceOf(f.treasury.address)) + (await edsd.balanceOf(f.burnReserve.address))).to.equal(feesAll);
        expect(await edsd.totalSupply()).to.equal(minted - (await edsd.totalReclaimed()));
        expect(await f.settlement.receiptCount()).to.equal(BigInt(settledReceipts.length));
      }

      await check("start");

      for (let step = 0; step < nSteps; step++) {
        // Mostly act on orders that are still open, so the sequence stays busy to the end.
        let o = pick(orders);
        let ord = await f.settlement.getOrder(o.orderId);
        for (let tries = 0; tries < 6 && rnd() < 0.85; tries++) {
          const st = Number(ord.status);
          if (st === OrderStatus.CREATED || st === OrderStatus.FUNDED) break;
          o = pick(orders);
          ord = await f.settlement.getOrder(o.orderId);
        }
        const status = Number(ord.status);
        // ...and on a milestone that is still pending, when the order has one.
        let m = pick(o.milestones);
        let ms = await f.settlement.getMilestone(o.orderId, m.milestoneId);
        for (let tries = 0; tries < 6 && Number(ms.status) !== MilestoneStatus.PENDING; tries++) {
          m = pick(o.milestones);
          ms = await f.settlement.getMilestone(o.orderId, m.milestoneId);
        }
        const pendingMs = Number(ms.status) === MilestoneStatus.PENDING;
        const roll = rnd();
        const label = `seed ${seed} step ${step}`;

        if (status === OrderStatus.CREATED) {
          if (roll < 0.7) {
            await f.settlement.connect(f.operator).fundOrder(o.orderId, id(`pay-${step}`));
            counts.fund++;
          } else if (roll < 0.75) {
            await f.settlement.connect(f.operator).cancelOrder(o.orderId, ethers.ZeroHash);
            counts.cancelOrder++;
          } else {
            // settle attempt on an unfunded order: must be rejected
            const ev = await evidenceFor(f, o.orderId, m.milestoneId, { factHash: id(`fact-${o.orderId}-${m.milestoneId}`) });
            expect((await settleResult(f, o.orderId, m.milestoneId, ev))[0], label).to.equal(false);
            await settleWith(f, o.orderId, m.milestoneId, ev);
            counts.reject++;
          }
        } else if (status === OrderStatus.FUNDED && pendingMs) {
          if (roll < 0.5) {
            if (ms.frozen) await f.settlement.connect(f.operator).setFrozen(o.orderId, m.milestoneId, false, "");
            const ev = await evidenceFor(f, o.orderId, m.milestoneId, { factHash: id(`fact-${o.orderId}-${m.milestoneId}`) });
            const [settled, , receiptId] = await settleResult(f, o.orderId, m.milestoneId, ev);
            expect(settled, label).to.equal(true);
            await settleWith(f, o.orderId, m.milestoneId, ev, pick([f.stranger, f.attacker, o.supplier]));
            settledReceipts.push(receiptId);
            counts.settle++;
          } else if (roll < 0.65) {
            // bad evidence (wrong signer, or evidence of another milestone/order): rejected, nothing moves
            const other = pick(orders);
            const ev =
              rnd() < 0.5
                ? await evidenceFor(f, o.orderId, m.milestoneId, { signers: [[f.attacker, ROLE_CARRIER], [f.stranger, ROLE_QA_LAB]] })
                : await evidenceFor(f, other.orderId, pick(other.milestones).milestoneId, { subject: id("elsewhere") });
            const supplyBefore = await f.edsd.totalLocked();
            expect((await settleResult(f, o.orderId, m.milestoneId, ev))[0], label).to.equal(false);
            await settleWith(f, o.orderId, m.milestoneId, ev);
            expect(await f.edsd.totalLocked()).to.equal(supplyBefore);
            counts.reject++;
          } else if (roll < 0.78) {
            await f.settlement.connect(f.operator).cancelMilestone(o.orderId, m.milestoneId, id(`refund-${step}`));
            counts.cancelMilestone++;
          } else if (roll < 0.83) {
            await f.settlement.connect(f.operator).cancelOrder(o.orderId, id(`refund-${step}`));
            counts.cancelOrder++;
          } else {
            await f.settlement.connect(f.operator).setFrozen(o.orderId, m.milestoneId, !ms.frozen, "random");
            counts.freeze++;
          }
        } else {
          // Nothing to do on this order/milestone: a supplier moves some free EDSD instead,
          // and a transfer of more than its free balance must fail.
          const s = pick(suppliers);
          const free = await f.edsd.freeBalanceOf(s.address);
          await expect(f.edsd.connect(s).transfer(pick(sinks).address, free + 1n), label).to.be.reverted;
          if (free > 0n) {
            await f.edsd.connect(s).transfer(pick(sinks).address, BigInt(1 + int(Number(free > 1_000_000_000n ? 1_000_000_000n : free))));
            counts.transfer++;
          }
        }
        await check(label);
      }
      return counts;
    }

    for (const seed of [20261201, 7, 424242]) {
      it(`holds after every step (seed ${seed})`, async function () {
        this.timeout(300000);
        const counts = await run(seed, 10, 80);
        // the sequence really exercised each kind of action
        expect(counts.fund, "funded").to.be.greaterThan(3);
        expect(counts.settle, "settled").to.be.greaterThan(5);
        expect(counts.cancelMilestone + counts.cancelOrder, "cancelled").to.be.greaterThan(2);
        expect(counts.reject, "rejected").to.be.greaterThan(2);
      });
    }
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Groups 13–17: the internal adversarial review of 1 Dec 2026 (PoV core findings F-3, F-1,
  // F-2, F-4 and observation O-1), replayed against the trade application.
  const APP_X = id("app.allow-listed-rival");
  const S_X = id("schema.x.on_board");

  /// A second application that the network DID allow for BILL_OF_LADING (the premise of the
  /// review's findings), with a global ON_BOARD schema, its own carrier key and an EOA consumer.
  async function withAllowListedRival() {
    const f = await twoFundedOrders();
    await f.registry.connect(f.admin).registerApplication(APP_X, f.appBOwner.address, "Allow-listed rival");
    await f.registry.connect(f.admin).setFactTypeApplication(FACT_BOL, APP_X, true);
    await f.registry.connect(f.appBOwner).setConsumer(APP_X, f.attacker.address, true);
    await f.registry.connect(f.appBOwner).admitAttestor(APP_X, f.foreignCarrier.address, id("org.x"), [ROLE_CARRIER]);
    await f.registry.connect(f.appBOwner).setSchema(APP_X, S_X, {
      requiredRoles: [ROLE_CARRIER], minAttestations: 1, maxAgeSeconds: 3600,
      factType: FACT_BOL, purpose: ON_BOARD, globalFact: true, active: true,
    });
    return f;
  }

  /// The rival's claim on a bill of lading, signed by its own key for its own consumer.
  async function rivalClaim(f, factHash, schemaId = S_X) {
    const claim = { appId: APP_X, subject: id("rival subject"), schemaId, povHash: id("x"), factHash };
    const now = await time.latest();
    const atts = [await signAttestation(f.foreignCarrier, f.gate, claim, ROLE_CARRIER, now, now + 3600, f.attacker)];
    const res = await f.gate.connect(f.attacker).verify.staticCall(claim, atts);
    await f.gate.connect(f.attacker).verify(claim, atts);
    return res;
  }

  describe("13. an attestation is valid for one consumer only (review F-3)", function () {
    it("a second consumer of the trade application cannot take evidence signed for TradeSettlement, and cannot lock the milestone out", async function () {
      const f = await loadFixture(twoFundedOrders);
      // The application owner registers another module as a consumer of the trade application.
      await f.registry.connect(f.appOwner).setConsumer(TRADE_APP, f.attacker.address, true);
      const ev = await evidenceFor(f, ORDER1, ON_BOARD); // signed for the settlement contract
      const before = await moneyState(f, [ORDER1, ORDER2]);

      const res = await f.gate.connect(f.attacker).verify.staticCall(ev.claim, ev.attestations);
      expect(res.outcome).to.equal(Outcome.FAIL_SIG);
      expect(res.reason).to.equal("E_SIG_INVALID");
      await expect(f.gate.connect(f.attacker).verify(ev.claim, ev.attestations))
        .to.emit(f.gate, "ClaimFailed").withArgs(TRADE_APP, ev.claim.subject, ev.claim.schemaId, Outcome.FAIL_SIG, "E_SIG_INVALID");
      expect(await moneyState(f, [ORDER1, ORDER2])).to.deep.equal(before);
      expect(await f.ledger.isClaimed(res.uniquenessKey)).to.equal(false);
      expect((await f.registry.getAttestor(TRADE_APP, f.carrier.address)).failCount).to.equal(0n);

      // The milestone settles with the very same evidence; the record names TradeSettlement.
      await expect(settleWith(f, ORDER1, ON_BOARD, ev)).to.emit(f.settlement, "MilestoneSettled");
      const rec = await f.gate.getRecord(await f.gate.recordOf(TRADE_APP, subjectOf(ORDER1, ON_BOARD)));
      expect(rec.consumer).to.equal(await f.settlement.getAddress());
    });

    it("evidence signed for another consumer releases nothing through TradeSettlement", async function () {
      const f = await loadFixture(twoFundedOrders);
      await f.registry.connect(f.appOwner).setConsumer(TRADE_APP, f.attacker.address, true);
      for (const consumer of [f.attacker, f.gate, ethers.ZeroAddress]) {
        const ev = await evidenceFor(f, ORDER1, ON_BOARD, { consumer });
        await expectNoRelease(f, ORDER1, ON_BOARD, ev, Outcome.FAIL_SIG, "E_SIG_INVALID", f.attacker);
      }
      // one of the two ARRIVAL_QA signatures made for another consumer is enough to reject
      const good = await evidenceFor(f, ORDER1, ARRIVAL_QA);
      const other = await evidenceFor(f, ORDER1, ARRIVAL_QA, { consumer: f.attacker });
      const mixed = { ...good, attestations: [good.attestations[0], other.attestations[1]] };
      await expectNoRelease(f, ORDER1, ARRIVAL_QA, mixed, Outcome.FAIL_SIG, "E_SIG_INVALID", f.attacker);
    });
  });

  describe("14. an allow-listed application cannot occupy a shared fact with keys only it admitted (review F-1)", function () {
    it("the rival's claim on the pending settlement's bill of lading → FAIL_SIG / E_ATTESTOR_NOT_NETWORK_APPROVED; the settlement goes through", async function () {
      const f = await loadFixture(withAllowListedRival);
      const genuine = await evidenceFor(f, ORDER1, ON_BOARD); // its factHash is visible in the pending transaction
      const tradeKey = await f.gate.uniquenessKeyFor(TRADE_APP, SCHEMA_ON_BOARD, genuine.factHash);
      // same shared key: this is the claim that used to burn the fact
      expect(await f.gate.uniquenessKeyFor(APP_X, S_X, genuine.factHash)).to.equal(tradeKey);

      const before = await moneyState(f, [ORDER1, ORDER2]);
      const res = await rivalClaim(f, genuine.factHash);
      expect(res.outcome).to.equal(Outcome.FAIL_SIG);
      expect(res.reason).to.equal("E_ATTESTOR_NOT_NETWORK_APPROVED");
      expect(await f.ledger.isClaimed(tradeKey)).to.equal(false);
      expect(await moneyState(f, [ORDER1, ORDER2])).to.deep.equal(before);

      // The rival's owner cannot approve its own key; the trade application's owner cannot either.
      for (const signer of [f.appBOwner, f.attacker, f.appOwner]) {
        await expect(f.registry.connect(signer).setFactTypeAttestor(FACT_BOL, f.foreignCarrier.address, true))
          .to.be.revertedWithCustomError(f.registry, "NotNetworkAdmin");
      }
      expect((await rivalClaim(f, genuine.factHash)).reason).to.equal("E_ATTESTOR_NOT_NETWORK_APPROVED");

      await expect(settleWith(f, ORDER1, ON_BOARD, genuine)).to.emit(f.settlement, "MilestoneSettled");
      expect(await f.ledger.isClaimed(tradeKey)).to.equal(true);
      expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(u(89550));
      expect(await f.edsd.balanceOf(f.attacker.address)).to.equal(0n);
    });

    it("a trade attestor whose network approval is withdrawn stops releasing funds until it is restored — and then only with what it signs from then on (round 2, L-2)", async function () {
      const f = await loadFixture(twoFundedOrders);
      const ev = await evidenceFor(f, ORDER1, ON_BOARD);
      await f.registry.connect(f.admin).setFactTypeAttestor(FACT_BOL, f.carrier.address, false);
      await expectNoRelease(f, ORDER1, ON_BOARD, ev, Outcome.FAIL_SIG, "E_ATTESTOR_NOT_NETWORK_APPROVED", f.attacker);
      const during = await evidenceFor(f, ORDER1, ON_BOARD); // signed while the approval is withdrawn
      await time.increase(30);
      await f.registry.connect(f.admin).setFactTypeAttestor(FACT_BOL, f.carrier.address, true);
      for (const old of [ev, during]) {
        await expectNoRelease(f, ORDER1, ON_BOARD, old, Outcome.FAIL_STALE, "E_SIGNED_WHILE_INACTIVE", f.attacker);
      }
      await expect(settleWith(f, ORDER1, ON_BOARD, await evidenceFor(f, ORDER1, ON_BOARD))).to.emit(f.settlement, "MilestoneSettled");
    });
  });

  describe("15. the purposes of a shared fact type are the network's (review F-2)", function () {
    it("after a bill of lading settled ON_BOARD, an allow-listed rival with network-approved keys cannot reuse it under a purpose of its own spelling", async function () {
      const f = await loadFixture(withAllowListedRival);
      // give the rival everything short of the bypass: its key is approved by the network
      await f.registry.connect(f.admin).setFactTypeAttestor(FACT_BOL, f.foreignCarrier.address, true);
      const { ev } = await settleOk(f, ORDER1, ON_BOARD);

      // its registered-purpose schema is refused by One-Claim…
      const res = await rivalClaim(f, ev.factHash);
      expect(res.outcome).to.equal(Outcome.FAIL_DUPLICATE);
      expect(res.reason).to.equal("E_FACT_ALREADY_CLAIMED");

      // …and the twin schema with a made-up purpose cannot be created at all.
      const S_TWIN = id("schema.x.twin");
      for (const purpose of [id("on_board"), id("ON_BOARD.v2"), id("SHIPPED")]) {
        await expect(
          f.registry.connect(f.appBOwner).setSchema(APP_X, S_TWIN, {
            requiredRoles: [ROLE_CARRIER], minAttestations: 1, maxAgeSeconds: 3600,
            factType: FACT_BOL, purpose, globalFact: true, active: true,
          })
        ).to.be.revertedWithCustomError(f.registry, "SchemaPurposeNotRegistered");
      }
      for (const signer of [f.appBOwner, f.attacker, f.appOwner]) {
        await expect(f.registry.connect(signer).registerFactPurpose(FACT_BOL, id("on_board")))
          .to.be.revertedWithCustomError(f.registry, "NotNetworkAdmin");
      }
      const twin = await rivalClaim(f, ev.factHash, S_TWIN);
      expect(twin.reason).to.equal("E_SCHEMA_NOT_FOUND");
      expect(await f.gate.recordCount()).to.equal(1n); // the trade milestone's record, nothing else
      // The three purposes of the trade flow are registered, and nothing else is.
      for (const purpose of [ON_BOARD, CUSTOMS, ARRIVAL_QA]) {
        expect(await f.registry.isFactPurposeRegistered(FACT_BOL, purpose)).to.equal(true);
      }
      expect(await f.registry.isFactPurposeRegistered(FACT_BOL, id("on_board"))).to.equal(false);
    });
  });

  describe("16. signatures from a suspended period release nothing later (review F-4)", function () {
    it("signed while the carrier was suspended by the application — honestly dated or post-dated — releases nothing, ever: the key cannot be reinstated (round 2, L-1)", async function () {
      const f = await loadFixture(twoFundedOrders);
      const earlier = await evidenceFor(f, ORDER2, ON_BOARD); // signed before the suspension
      await f.registry.connect(f.appOwner).setAttestorStatus(TRADE_APP, f.carrier.address, AttestorStatus.SUSPENDED, "key leak?");
      const now = await time.latest();
      const during = await evidenceFor(f, ORDER1, ON_BOARD); // whoever holds the key signs now
      const postDated = await evidenceFor(f, ORDER1, ON_BOARD, { issuedAt: now + 600, expiresAt: now + 3000 });
      await expectNoRelease(f, ORDER1, ON_BOARD, during, Outcome.FAIL_REVOKED, "E_ATTESTOR_NOT_ACTIVE", f.attacker);
      await time.increase(60);
      await expect(
        f.registry.connect(f.appOwner).setAttestorStatus(TRADE_APP, f.carrier.address, AttestorStatus.ACTIVE, "cleared")
      ).to.be.revertedWithCustomError(f.registry, "ReinstatementNotAllowed");
      await time.increaseTo(now + 600);
      for (const ev of [during, postDated]) {
        await expectNoRelease(f, ORDER1, ON_BOARD, ev, Outcome.FAIL_REVOKED, "E_ATTESTOR_NOT_ACTIVE", f.attacker);
      }
      // also what it signed BEFORE the suspension
      await expectNoRelease(f, ORDER2, ON_BOARD, earlier, Outcome.FAIL_REVOKED, "E_ATTESTOR_NOT_ACTIVE", f.attacker);
    });

    it("signed during a network-wide suspension, submitted after it was lifted → FAIL_STALE, in a two-signature milestone too", async function () {
      const f = await loadFixture(twoFundedOrders);
      await f.registry.connect(f.admin).setNetworkSuspended(f.port.address, true, "key compromised");
      const during = await evidenceFor(f, ORDER1, ARRIVAL_QA);
      await time.increase(60);
      await f.registry.connect(f.admin).setNetworkSuspended(f.port.address, false, "rotated");
      // the lab's signature is fine, the port's (second) is from the suspended period
      await expectNoRelease(f, ORDER1, ARRIVAL_QA, during, Outcome.FAIL_STALE, "E_SIGNED_WHILE_INACTIVE", f.attacker);
      await expect(settleWith(f, ORDER1, ARRIVAL_QA, await evidenceFor(f, ORDER1, ARRIVAL_QA))).to.emit(f.settlement, "MilestoneSettled");
    });

    it("signed by a key before the application admitted it → FAIL_STALE once admitted", async function () {
      const f = await loadFixture(twoFundedOrders);
      const early = await evidenceFor(f, ORDER1, ON_BOARD, { signers: [[f.foreignCarrier, ROLE_CARRIER]] });
      await expectNoRelease(f, ORDER1, ON_BOARD, early, Outcome.FAIL_SIG, "E_ATTESTOR_UNKNOWN", f.attacker);
      await time.increase(60);
      await f.registry.connect(f.appOwner).admitAttestor(TRADE_APP, f.foreignCarrier.address, id("org.new-carrier"), [ROLE_CARRIER]);
      await f.registry.connect(f.admin).setFactTypeAttestor(FACT_BOL, f.foreignCarrier.address, true);
      await expectNoRelease(f, ORDER1, ON_BOARD, early, Outcome.FAIL_STALE, "E_SIGNED_WHILE_INACTIVE", f.attacker);
    });
  });

  describe("17. an attestor's fail counter cannot be inflated by replay (review O-1)", function () {
    it("an expired attestation resubmitted by anyone counts one failure, and no money moves", async function () {
      const f = await loadFixture(twoFundedOrders);
      const now = await time.latest();
      const ev = await evidenceFor(f, ORDER1, ON_BOARD, { issuedAt: now, expiresAt: now + 60 });
      await time.increase(120);
      for (let i = 0; i < 10; i++) await settleWith(f, ORDER1, ON_BOARD, ev, i % 2 ? f.attacker : f.stranger);
      expect((await f.registry.getAttestor(TRADE_APP, f.carrier.address)).failCount).to.equal(1n);
      expect(await f.edsd.lockedOf(f.supplier.address)).to.equal(PO_TOTAL); // no money moves
    });

    it("the attestations of a settled milestone cannot be turned into failures of the honest attestor", async function () {
      const f = await loadFixture(twoFundedOrders);
      // Order 2's carrier attestation settles its milestone…
      const { ev } = await settleOk(f, ORDER2, ON_BOARD);
      // …and a genuine, never-settled attestation for order 1 goes stale in somebody's mempool.
      const ev1 = await evidenceFor(f, ORDER1, ON_BOARD);
      await time.increase(h.MAX_AGE_ON_BOARD + 3601);
      // The settled milestone no longer reaches the gate at all…
      await expect(settleWith(f, ORDER2, ON_BOARD, ev, f.attacker)).to.be.revertedWithCustomError(f.settlement, "MilestoneNotPending");
      // …and the stale one counts once however often it is replayed.
      for (let i = 0; i < 25; i++) await settleWith(f, ORDER1, ON_BOARD, ev1, f.attacker);
      const info = await f.registry.getAttestor(TRADE_APP, f.carrier.address);
      expect(info.passCount).to.equal(1n);
      expect(info.failCount).to.equal(1n);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe("observations on the PoV core (documented behaviour, not one of the numbered groups)", function () {
    it("another registered application cannot occupy the trade application's bills of lading (the old squatting observation)", async function () {
      // Global fact types share one uniqueness space. Before the per-fact-type allow-list, any
      // application owner could publish its own global schema on BILL_OF_LADING / ON_BOARD, read
      // the factHash of a pending settlement and claim it first: the genuine settlement then
      // failed with FAIL_DUPLICATE. Now only applications the network allowed for the fact type
      // can define a global schema on it.
      const f = await loadFixture(twoFundedOrders);
      const APP_B = id("app.squatter");
      const S_B = id("schema.b");
      const S_B_LOCAL = id("schema.b.local");
      const gateAddr = await f.gate.getAddress();
      await f.registry.connect(f.admin).registerApplication(APP_B, f.appBOwner.address, "B");
      await f.registry.connect(f.appBOwner).setConsumer(APP_B, await f.attackerContract.getAddress(), true);
      await f.registry.connect(f.appBOwner).admitAttestor(APP_B, f.foreignCarrier.address, id("org.b"), [ROLE_CARRIER]);
      const bSchema = (globalFact) => ({
        requiredRoles: [ROLE_CARRIER], minAttestations: 1, maxAgeSeconds: 3600,
        factType: FACT_BOL, purpose: ON_BOARD, globalFact, active: true,
      });

      // 1. B is registered but not allowed for BILL_OF_LADING, and cannot allow itself.
      expect(await f.registry.isFactTypeAllowed(FACT_BOL, TRADE_APP)).to.equal(true);
      expect(await f.registry.isFactTypeAllowed(FACT_BOL, APP_B)).to.equal(false);
      for (const signer of [f.appBOwner, f.attacker, f.appOwner]) {
        await expect(f.registry.connect(signer).setFactTypeApplication(FACT_BOL, APP_B, true))
          .to.be.revertedWithCustomError(f.registry, "NotNetworkAdmin");
      }

      // 2. So it cannot create a global schema on the trade application's fact type.
      await expect(f.registry.connect(f.appBOwner).setSchema(APP_B, S_B, bSchema(true)))
        .to.be.revertedWithCustomError(f.registry, "SchemaFactTypeNotAllowed");
      expect((await f.registry.getSchema(APP_B, S_B)).requiredRoles.length).to.equal(0);

      const genuine = await evidenceFor(f, ORDER1, ON_BOARD); // its factHash is visible in the pending transaction
      const tradeKey = await f.gate.uniquenessKeyFor(TRADE_APP, SCHEMA_ON_BOARD, genuine.factHash);
      const sign = async (claim) => {
        const now = await time.latest();
        return [await signAttestation(f.foreignCarrier, f.gate, claim, ROLE_CARRIER, now, now + 3600, f.attackerContract)];
      };

      // 3. A claim under the schema that was never created fails and occupies nothing.
      const before = await moneyState(f, [ORDER1, ORDER2]);
      const claimB = { appId: APP_B, subject: id("anything"), schemaId: S_B, povHash: id("x"), factHash: genuine.factHash };
      await f.attackerContract.verifyDirect(gateAddr, claimB, await sign(claimB));
      expect(await f.attackerContract.passes()).to.equal(0n);
      expect(await f.ledger.isClaimed(tradeKey)).to.equal(false);
      expect(await moneyState(f, [ORDER1, ORDER2])).to.deep.equal(before);

      // 4. B cannot reuse one of the trade application's schema ids to get into the shared space
      //    either: schema ids live in the application's own space, and the same rule applies.
      await expect(f.registry.connect(f.appBOwner).setSchema(APP_B, SCHEMA_ON_BOARD, bSchema(true)))
        .to.be.revertedWithCustomError(f.registry, "SchemaFactTypeNotAllowed");
      await expect(f.registry.connect(f.appBOwner).setSchema(TRADE_APP, S_B, bSchema(true)))
        .to.be.revertedWithCustomError(f.registry, "NotApplicationOwner");

      // 5. What B can do is define a LOCAL schema of the same fact type and purpose and claim the
      //    same bill of lading under it. That claim lives in B's own uniqueness space...
      await f.registry.connect(f.appBOwner).setSchema(APP_B, S_B_LOCAL, bSchema(false));
      const claimLocal = { ...claimB, schemaId: S_B_LOCAL };
      await f.attackerContract.verifyDirect(gateAddr, claimLocal, await sign(claimLocal));
      expect(await f.attackerContract.passes()).to.equal(1n);
      const localKey = await f.gate.uniquenessKeyFor(APP_B, S_B_LOCAL, genuine.factHash);
      expect(localKey).to.not.equal(tradeKey);
      expect(await f.ledger.isClaimed(localKey)).to.equal(true);
      expect(await f.ledger.isClaimed(tradeKey)).to.equal(false);
      expect(await f.gate.recordOf(TRADE_APP, genuine.claim.subject)).to.equal(ethers.ZeroHash);
      // ...the local schema cannot be upgraded to a global one afterwards (schemas are immutable)...
      await expect(f.registry.connect(f.appBOwner).setSchema(APP_B, S_B_LOCAL, bSchema(true)))
        .to.be.revertedWithCustomError(f.registry, "SchemaExists");

      // 6. ...and it does not block the genuine settlement: the evidence signed before B's claim settles.
      const tx = await settleWith(f, ORDER1, ON_BOARD, genuine);
      await expect(tx).to.emit(f.settlement, "MilestoneSettled");
      expect((await f.settlement.getMilestone(ORDER1, ON_BOARD)).status).to.equal(MilestoneStatus.SETTLED);
      expect(await f.ledger.isClaimed(tradeKey)).to.equal(true);
      expect(await f.edsd.freeBalanceOf(f.supplier.address)).to.equal(u(89550));
      expect(await f.edsd.lockedOf(f.supplier.address)).to.equal(PO_TOTAL - u(90000));
      expect(await f.edsd.balanceOf(f.attacker.address)).to.equal(0n);
      expect(await f.edsd.balanceOf(await f.attackerContract.getAddress())).to.equal(0n);
    });
  });

  describe("18. USDvf cannot leave the closed loop (D-30), and nobody is trapped in it", function () {
    async function settledOnce() {
      const f = await twoFundedOrders();
      await settleOk(f, ORDER1, ON_BOARD);
      return f;
    }

    it("an outsider gets nothing by any path: transfer, approval + transferFrom, a contract pulling, a fee, a lock", async function () {
      const f = await loadFixture(settledOnce);
      const attackerContract = await f.attackerContract.getAddress();
      const before = await moneyState(f, [ORDER1, ORDER2]);
      await expect(f.edsd.connect(f.supplier).transfer(f.attacker.address, u(1)))
        .to.be.revertedWithCustomError(f.edsd, "RecipientNotParticipant").withArgs(f.attacker.address);
      await f.edsd.connect(f.supplier).approve(f.attacker.address, ethers.MaxUint256);
      await expect(f.edsd.connect(f.attacker).transferFrom(f.supplier.address, f.attacker.address, u(1)))
        .to.be.revertedWithCustomError(f.edsd, "RecipientNotParticipant");
      await expect(f.edsd.connect(f.attacker).transferFrom(f.supplier.address, attackerContract, u(1)))
        .to.be.revertedWithCustomError(f.edsd, "RecipientNotParticipant");
      // the admin pointing a fee at an outsider stops settlements; it does not pay the outsider
      await f.settlement.connect(f.admin).setTreasury(f.attacker.address);
      await expect(settleOk(f, ORDER1, CUSTOMS)).to.be.revertedWithCustomError(f.edsd, "RecipientNotParticipant");
      await f.settlement.connect(f.admin).setTreasury(f.treasury.address);
      // an order for the attacker cannot be funded
      await createOrder(f, id("PO-attacker"), { supplier: f.attacker.address });
      await expect(f.settlement.connect(f.operator).fundOrder(id("PO-attacker"), id("pay")))
        .to.be.revertedWithCustomError(f.edsd, "RecipientNotParticipant");
      // the attacker cannot admit itself or open the token
      await expect(f.edsd.connect(f.attacker).admitParticipant(f.attacker.address)).to.be.revertedWithCustomError(f.edsd, "AccessControlUnauthorizedAccount");
      await expect(f.edsd.connect(f.operator).openTransfers()).to.be.revertedWithCustomError(f.edsd, "AccessControlUnauthorizedAccount");
      expect(await f.edsd.balanceOf(f.attacker.address)).to.equal(0n);
      expect(await f.edsd.balanceOf(attackerContract)).to.equal(0n);
      expect(JSON.stringify(await moneyState(f, [ORDER1, ORDER2]))).to.equal(JSON.stringify(before));
    });

    it("the L2StandardBridge predeploy can never hold USDvf while closed", async function () {
      const f = await loadFixture(settledOnce);
      const bridge = ethers.getAddress("0x4200000000000000000000000000000000000010");
      await expect(f.edsd.connect(f.admin).admitParticipant(bridge)).to.be.revertedWithCustomError(f.edsd, "ParticipantNotAllowed");
      await expect(f.edsd.connect(f.supplier).transfer(bridge, u(1))).to.be.revertedWithCustomError(f.edsd, "RecipientNotParticipant");
      expect(await f.edsd.balanceOf(bridge)).to.equal(0n);
    });

    it("removing every participant traps nobody: each holder still redeems its whole free balance; the invariants hold", async function () {
      const f = await loadFixture(settledOnce);
      await f.edsd.connect(f.admin).grantRole(await f.edsd.REDEEMER_ROLE(), f.admin.address);
      const holders = [f.supplier, f.supplier2, f.treasury, f.burnReserve];
      await f.edsd.connect(f.admin).removeParticipants([...holders, f.recipient].map((x) => x.address));
      for (const who of holders) {
        expect(await f.edsd.balanceOf(who.address) >= await f.edsd.lockedOf(who.address)).to.equal(true);
        const free = await f.edsd.freeBalanceOf(who.address);
        if (free === 0n) continue;
        await f.edsd.connect(who).requestRedemption(free, id("exit"));
        await f.edsd.connect(f.admin).settleRedemption(await f.edsd.redemptionCount());
        expect(await f.edsd.freeBalanceOf(who.address)).to.equal(0n);
      }
      // what is still locked is unwound the usual way (reclaim through the settlement contract)
      await f.settlement.connect(f.operator).cancelOrder(ORDER1, REFUND);
      await f.settlement.connect(f.operator).cancelOrder(ORDER2, REFUND);
      expect(await f.edsd.totalLocked()).to.equal(0n);
      expect(await f.edsd.totalSupply()).to.equal(0n);
    });
  });
});
