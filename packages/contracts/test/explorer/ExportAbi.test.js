// script/export-abi.js, the ABI tables of the block explorer (edma-explorer/frontend/src/lib/abi.json),
// against the compiled contracts. Above all: TradeSettlement's market module (TradeSettlementMarket,
// run by DELEGATECALL) emits and reverts at the TradeSettlement address, so every event and custom
// error of the module must be decodable as TradeSettlement's, the way the SDK decodes them.
const { expect } = require("chai");
const hre = require("hardhat");
const { CONTRACTS, buildAbiTables } = require("../../script/export-abi");
const SDK = require("../sdk/gen-abis");

describe("export-abi.js (explorer ABI tables)", function () {
  this.timeout(120_000);
  let out;
  let market;
  let settlement;

  before(async function () {
    out = await buildAbiTables();
    market = (await hre.artifacts.readArtifact("TradeSettlementMarket")).abi;
    settlement = (await hre.artifacts.readArtifact("TradeSettlement")).abi;
  });

  const topicOf = (item) => hre.ethers.EventFragment.from(item).topicHash;
  const selectorOf = (item) => hre.ethers.ErrorFragment.from(item).selector;

  it("exports every contract the SDK carries, the market module included", function () {
    const exported = CONTRACTS.map((c) => c.name);
    for (const name of SDK.CONTRACTS) expect(exported, name).to.include(name);
    for (const name of SDK.CONTRACTS) expect(out.contracts, name).to.have.property(name);
  });

  it("lists TradeSettlementMarket in the settlement layer, delegated by TradeSettlement, from its own artifact", function () {
    expect(out.contracts.TradeSettlementMarket).to.deep.equal({
      layer: "settlement",
      delegatedBy: "TradeSettlement",
      artifacts: [{ name: "TradeSettlementMarket", source: "src/settlement/TradeSettlementMarket.sol" }],
    });
    expect(out.contracts.TradeSettlement).to.deep.equal({
      layer: "settlement",
      artifacts: [{ name: "TradeSettlement", source: "src/settlement/TradeSettlement.sol" }],
    });
    const names = Object.keys(out.contracts);
    expect(names.indexOf("TradeSettlement")).to.be.lessThan(names.indexOf("TradeSettlementMarket"));
  });

  it("decodes every event of the market module as TradeSettlement's, with the same inputs", function () {
    const events = market.filter((i) => i.type === "event");
    expect(events.length).to.be.greaterThan(5);
    for (const ev of events) {
      const entry = out.events[topicOf(ev)];
      expect(entry, ev.name).to.exist;
      expect(entry.name).to.equal(ev.name);
      expect(entry.contracts, ev.name).to.include.members(["TradeSettlement", "TradeSettlementMarket"]);
      expect(entry.contracts.indexOf("TradeSettlement"), `${ev.name}: TradeSettlement named before the module`)
        .to.be.lessThan(entry.contracts.indexOf("TradeSettlementMarket"));
      expect(entry.byContract?.TradeSettlement, `${ev.name}: no differing inputs for TradeSettlement`).to.equal(undefined);
    }
    for (const name of ["MarketOrderCreated", "MarketMilestoneSet", "AllocationOffered", "AllocationAccepted", "AllocationRevoked", "MilestonesAmended", "MilestoneReplaced"]) {
      const entry = Object.values(out.events).find((e) => e.name === name);
      expect(entry, name).to.exist;
      expect(entry.contracts, name).to.include("TradeSettlement");
    }
  });

  it("decodes every custom error of the market module as TradeSettlement's, its own two included", function () {
    const errors = market.filter((i) => i.type === "error");
    for (const er of errors) {
      const entry = out.errors[selectorOf(er)];
      expect(entry, er.name).to.exist;
      expect(entry.name).to.equal(er.name);
      expect(entry.contracts, er.name).to.include.members(["TradeSettlement", "TradeSettlementMarket"]);
      expect(entry.contracts.indexOf("TradeSettlement"), `${er.name}: TradeSettlement named before the module`)
        .to.be.lessThan(entry.contracts.indexOf("TradeSettlementMarket"));
      expect(entry.byContract?.TradeSettlement, `${er.name}: no differing inputs for TradeSettlement`).to.equal(undefined);
    }
    // Not in TradeSettlement's own ABI: they reach the explorer only through the module.
    const own = new Set(settlement.filter((i) => i.type === "error").map((i) => i.name));
    for (const name of ["NotWholeCents", "OnlyDelegateCall"]) {
      expect(own.has(name), `${name} is not declared by TradeSettlement itself`).to.equal(false);
      const entry = Object.values(out.errors).find((e) => e.name === name);
      expect(entry, name).to.exist;
      expect(entry.contracts, name).to.include.members(["TradeSettlement", "TradeSettlementMarket"]);
    }
  });

  it("attributes no module function to TradeSettlement that TradeSettlement does not declare", function () {
    const own = new Set(settlement.filter((i) => i.type === "function").map((i) => hre.ethers.FunctionFragment.from(i).selector));
    for (const [selector, entry] of Object.entries(out.functions)) {
      if (entry.contracts.includes("TradeSettlement")) expect(own.has(selector), entry.sig).to.equal(true);
    }
    // The market entry points are TradeSettlement's own functions (they forward to the module).
    for (const name of ["createMarketOrder", "fundMarketOrder", "allocate", "acceptAllocation", "revokeAllocation", "amendMilestones", "marketModule"]) {
      const entry = Object.values(out.functions).find((f) => f.name === name);
      expect(entry, name).to.exist;
      expect(entry.contracts, name).to.include("TradeSettlement");
    }
  });

  it("builds although two test mocks declare different enums named Mode (not exported); used enums are listed", function () {
    // ReentrantEDSDMock and ReentrantMarketEDSDMock (src/settlement/test) each declare `Mode`.
    expect(out.enums).to.not.have.property("Mode");
    expect(Object.keys(out.enums).length).to.be.greaterThan(0);
    for (const [name, members] of Object.entries(out.enums)) {
      expect(members, name).to.be.an("array").that.is.not.empty;
    }
  });

  it("keeps TradeSettlement's own events unattributed to the module", function () {
    const moduleTopics = new Set(market.filter((i) => i.type === "event").map(topicOf));
    for (const ev of settlement.filter((i) => i.type === "event")) {
      const entry = out.events[topicOf(ev)];
      expect(entry.contracts, ev.name).to.include("TradeSettlement");
      if (!moduleTopics.has(topicOf(ev))) expect(entry.contracts, ev.name).to.not.include("TradeSettlementMarket");
    }
  });
});
