// Deployed code size of every contract under src/ (test mocks excluded) against EIP-170.
//
// EDMA L2 enforces the Ethereum limit of 24,576 bytes of deployed code per contract (Hardhat's
// `allowUnlimitedContractSize` is false, and so is the chain). TradeSettlement carries a stricter
// budget of 22,500 bytes: above it, operator-only market functions move into its market module
// (TradeSettlementMarket, run by DELEGATECALL), which keeps room for later additions.
//
// The test compiles whatever sources the run includes and checks every artifact it finds, so a run
// over a subset of src/ checks that subset.
const { expect } = require("chai");
const { artifacts } = require("hardhat");

const EIP170_LIMIT = 24_576;
const TRADE_SETTLEMENT_BUDGET = 22_500;

describe("contract sizes (EIP-170)", function () {
  it("every deployable contract under src/ fits 24,576 bytes; sizes are printed", async function () {
    const names = (await artifacts.getAllFullyQualifiedNames()).filter(
      (n) => n.startsWith("src/") && !n.includes("/test/")
    );
    const sizes = [];
    for (const fq of names) {
      const a = await artifacts.readArtifact(fq);
      const size = (a.deployedBytecode.length - 2) / 2;
      if (size > 0) sizes.push([fq, size]);
    }
    sizes.sort((x, y) => y[1] - x[1]);
    for (const [fq, size] of sizes) console.log(`        ${String(size).padStart(6)}  ${fq}`);
    expect(sizes.length).to.be.greaterThan(0);
    const over = sizes.filter(([, size]) => size > EIP170_LIMIT);
    expect(over, "contracts above the EIP-170 limit").to.deep.equal([]);
  });

  it(`TradeSettlement stays within its budget of ${TRADE_SETTLEMENT_BUDGET} bytes; its market module fits EIP-170`, async function () {
    const size = async (name) => ((await artifacts.readArtifact(name)).deployedBytecode.length - 2) / 2;
    const ts = await size("TradeSettlement");
    const market = await size("TradeSettlementMarket");
    const edsd = await size("EDSD");
    console.log(`        TradeSettlement ${ts} bytes (budget ${TRADE_SETTLEMENT_BUDGET}), TradeSettlementMarket ${market}, EDSD ${edsd}`);
    expect(ts).to.be.at.most(TRADE_SETTLEMENT_BUDGET);
    expect(market).to.be.at.most(EIP170_LIMIT);
    expect(edsd).to.be.at.most(EIP170_LIMIT);
    // Init code (TradeSettlement's creation code embeds the module's): EIP-3860 limit.
    const initcode = ((await artifacts.readArtifact("TradeSettlement")).bytecode.length - 2) / 2;
    console.log(`        TradeSettlement init code ${initcode} bytes (limit 49,152)`);
    expect(initcode).to.be.at.most(2 * EIP170_LIMIT);
  });
});
