// Round 3 of the internal adversarial review — finding 04 (an order whose supplier is the
// L2StandardBridge), as a regression test: the review's proof of concept
// (review-poc/round3/04) replayed against the real predeploy address. Fix: `createOrder`
// rejects a supplier in the OP Stack predeploy range 0x4200…0000–0x4200…07ff, the EDSD contract
// and the settlement contract itself (`SupplierNotAllowed`).
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const { id, OrderStatus, deployFixture, createOrder, createAndFund } = require("../helpers/fixture");

const L2_STANDARD_BRIDGE = "0x4200000000000000000000000000000000000010";
const L2_CROSS_DOMAIN_MESSENGER = "0x4200000000000000000000000000000000000007";
const L2_TO_L1_MESSAGE_PASSER = "0x4200000000000000000000000000000000000016";
const FIRST = "0x4200000000000000000000000000000000000000";
const LAST = "0x42000000000000000000000000000000000007ff";

describe("ROUND 3 regression — a system contract cannot be an order's supplier", function () {
  it("04: the PoC's order (supplier = the L2StandardBridge predeploy) is refused; so is every address of the predeploy range, EDSD and the settlement contract", async function () {
    const f = await loadFixture(deployFixture);
    const { settlement, edsd } = f;
    const refused = [
      L2_STANDARD_BRIDGE, L2_CROSS_DOMAIN_MESSENGER, L2_TO_L1_MESSAGE_PASSER, FIRST, LAST,
      "0x4200000000000000000000000000000000000400",
      await edsd.getAddress(), await settlement.getAddress(),
    ];
    for (const [i, supplier] of refused.entries()) {
      await expect(createOrder(f, id(`r3.order.system.${i}`), { supplier }), supplier)
        .to.be.revertedWithCustomError(settlement, "SupplierNotAllowed").withArgs(ethers.getAddress(supplier));
    }
    expect(await settlement.orderCount()).to.equal(0n);
  });

  it("04: addresses just outside the range are ordinary suppliers (the check is the range, nothing wider)", async function () {
    const f = await loadFixture(deployFixture);
    const { settlement } = f;
    const accepted = [
      "0x4200000000000000000000000000000000000800",
      "0x41ffffffffffffffffffffffffffffffffffffff",
      "0x4200000000000000000000000000000000010000",
      "0x4300000000000000000000000000000000000010",
    ];
    // USDvf is closed (D-30): suppliers are admitted first; EDSD accepts these too (same range rule).
    await f.edsd.connect(f.admin).admitParticipants(accepted);
    for (const [i, supplier] of accepted.entries()) {
      const order = id(`r3.order.ok.${i}`);
      await createAndFund(f, order, { supplier });
      expect((await settlement.getOrder(order)).status).to.equal(OrderStatus.FUNDED);
    }
  });
});
