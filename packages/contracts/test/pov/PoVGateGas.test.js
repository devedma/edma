// Gas of PoVGate.verify on the PASS path, the cost every consumer pays for a record.
//
// Measured on a warm system (the attestors already have a pass, counters are non-zero). The
// ceilings fail the build if a change makes a PASS noticeably dearer. What a shared ("global")
// schema costs over a local one is (a) the fact-type allow-list read in `claimContext`, once per
// claim, and (b) the network's approval of each attestor for the fact type: one more storage
// slot read per attestation inside the same `attestorContext` call.
//
// Figures (hardhat, optimizer 200 runs, viaIR), two attestations, EOA consumer, whole transaction:
//                       before the review fixes     after (1 Dec 2026)
//   local schema                 417,514               420,131   (+1.3k per attestation)
//   global schema                422,023               429,138   (+3.6k per attestation)
// `attestorContext` alone: 11,000 → 12,092 (local) / 14,726 (global).
// The fail-counter note (one storage write per failing attestation, the first time it fails)
// is on the failure path only: a PASS writes exactly the slots it wrote before. A failing
// verification costs 128k the first time and 82k on a replay (it was 86k every time).
const { expect } = require("chai");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const {
  id, Outcome, ROLE_INSPECTOR, ROLE_CARRIER, SCHEMA_ON_BOARD, SCHEMA_GLOBAL, makeClaim, attest, deployWithApps,
} = require("./_fixture");

// About 12% above the dearer case.
const CEILING_PASS_TWO_ATTESTATIONS = 480_000;
// A global schema may cost this much more than a local one: once per claim, and per attestation
// (one cold slot each).
const GLOBAL_EXTRA_PER_CLAIM = 6_000n;
const GLOBAL_EXTRA_PER_ATTESTATION = 3_000n;

describe("PoVGate.verify gas", function () {
  async function warm() {
    const f = await deployWithApps();
    for (const [i, schemaId] of [SCHEMA_ON_BOARD, SCHEMA_GLOBAL].entries()) {
      await pass(f, makeClaim({ schemaId, subject: id("warm." + i), factHash: id("warm.fact." + i) }));
    }
    return f;
  }

  async function atts(f, claim) {
    return [
      await attest(f.gate, f.inspector, claim, ROLE_INSPECTOR),
      await attest(f.gate, f.carrier, claim, ROLE_CARRIER),
    ];
  }

  async function pass(f, claim) {
    const a = await atts(f, claim);
    const res = await f.gate.connect(f.consumer).verify.staticCall(claim, a);
    expect(res.outcome, res.reason).to.equal(Outcome.PASS);
    return (await (await f.gate.connect(f.consumer).verify(claim, a)).wait()).gasUsed;
  }

  it("a PASS with two attestations stays under its ceiling; a global schema costs one slot read per attestation more", async function () {
    const f = await loadFixture(warm);
    const local = await pass(f, makeClaim({ schemaId: SCHEMA_ON_BOARD }));
    const global = await pass(f, makeClaim({ schemaId: SCHEMA_GLOBAL, subject: id("subject.g"), factHash: id("fact.g") }));
    console.log(`        verify PASS, 2 attestations: local schema ${local} gas, global schema ${global} gas`);
    expect(local).to.be.lessThan(CEILING_PASS_TWO_ATTESTATIONS);
    expect(global).to.be.lessThan(CEILING_PASS_TWO_ATTESTATIONS);
    expect(global - local).to.be.lessThan(GLOBAL_EXTRA_PER_CLAIM + 2n * GLOBAL_EXTRA_PER_ATTESTATION);
  });

  it("a failing attestation is noted once: the first failure pays one storage write, a replay does not", async function () {
    const f = await loadFixture(warm);
    const claim = makeClaim();
    const now = await time.latest();
    const expired = [
      await attest(f.gate, f.inspector, claim, ROLE_INSPECTOR, { issuedAt: now, expiresAt: now + 1 }),
      await attest(f.gate, f.carrier, claim, ROLE_CARRIER),
    ];
    await time.increase(5);
    const first = (await (await f.gate.connect(f.consumer).verify(claim, expired)).wait()).gasUsed;
    const replay = (await (await f.gate.connect(f.consumer).verify(claim, expired)).wait()).gasUsed;
    console.log(`        verify FAIL (expired attestation): first time ${first} gas, replay ${replay} gas`);
    expect(replay).to.be.lessThan(first);
    expect((await f.registry.getAttestor(claim.appId, f.inspector.address)).failCount).to.equal(1n);
  });
});
