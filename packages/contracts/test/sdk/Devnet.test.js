// @edma/sdk against the RUNNING local devnet (op-geth, chain 741), read-only. Skipped unless
// Hardhat runs with `--network edma_devnet`:
//
//   scripts/docker-hardhat.sh --devnet --only "src test/sdk" -- test test/sdk/Devnet.test.js --network edma_devnet
//
// Nothing is deployed and NO transaction is sent: every check is an eth_call, an eth_getLogs or
// a block read, and attestations are signed locally with the devnet's public dev keys. The
// addresses come from deployments/devnet/addresses.json (EDMA_DEVNET_ADDRESSES overrides the
// path). What it shows that the Hardhat tests cannot: the simulations (`simulateSettle`, the
// gate's `simulateVerifyAs` made AS the consumer contract, `checkTransfer`), the EventIndexer on
// op-geth's "safe" head, and `waitForFinality` on op-geth's safe / finalized heads.
const { expect } = require("chai");
const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");
const sdk = require("./_sdk");

const ON_DEVNET = network.name === "edma_devnet";
const FILE = process.env.EDMA_DEVNET_ADDRESSES || path.resolve(__dirname, "..", "..", "..", "..", "deployments", "devnet", "addresses.json");

(ON_DEVNET ? describe : describe.skip)(
  ON_DEVNET ? "SDK on the running devnet (read-only)" : "SDK on the running devnet (read-only) — SKIPPED: run with --devnet and --network edma_devnet",
  function () {
    this.timeout(180_000);
    let d, provider, trade, gate, registry, sentBefore;
    const keys = () => network.config.accounts.map((k) => new ethers.Wallet(k, ethers.provider));

    before(async function () {
      if (!fs.existsSync(FILE)) throw new Error(`no address file at ${FILE}`);
      d = JSON.parse(fs.readFileSync(FILE, "utf8"));
      provider = ethers.provider;
      trade = sdk.EdmaClient.fromDeployment(d, provider);
      gate = sdk.GateClient.fromDeployment(d, provider);
      registry = sdk.RegistryClient.fromDeployment(d, provider);
      // the dev keys' nonces: compared at the end, to show nothing was sent
      sentBefore = await Promise.all(keys().map((w) => provider.getTransactionCount(w.address)));
    });

    after(async function () {
      if (!sentBefore) return;
      const sentAfter = await Promise.all(keys().map((w) => provider.getTransactionCount(w.address)));
      expect(sentAfter, "a dev key sent a transaction during the read-only devnet test").to.deep.equal(sentBefore);
    });

    it("the address file is this chain's: chain id, code at every contract, the trade application", async function () {
      expect(Number((await provider.getNetwork()).chainId)).to.equal(d.chainId);
      expect(d.chainId).to.equal(741);
      for (const [name, address] of Object.entries(d.contracts)) {
        expect(await provider.getCode(address), name).to.not.equal("0x");
      }
      expect(await trade.appId()).to.equal(d.trade.appId);
      const pause = await trade.pauseState();
      console.log(`      devnet head ${await provider.getBlockNumber()}, deployment block ${d.blockNumber}, pause ${JSON.stringify(pause)}`);
    });

    it("EventIndexer on the safe head finds the orders; waitForFinality on safe and finalized", async function () {
      const ix = sdk.EventIndexer.fromDeployment(d, provider, { contracts: ["TradeSettlement"], chunkSize: 50 });
      const first = await ix.poll(null);
      const safe = await provider.getBlock("safe");
      const finalized = await provider.getBlock("finalized");
      const latest = await provider.getBlock("latest");
      console.log(`      heads: latest ${latest.number}, safe ${safe.number}, finalized ${finalized.number}`);
      expect(first.reorg).to.equal(null);
      expect(first.toBlock).to.be.at.most(safe.number);
      expect(first.fromBlock).to.equal(d.blockNumber);
      const created = first.events.filter((e) => e.name === "OrderCreated");
      console.log(`      indexer: ${first.events.length} TradeSettlement events in blocks ${first.fromBlock}..${first.toBlock}, ${created.length} orders, caughtUp ${first.caughtUp}`);
      expect(created.length).to.be.greaterThan(0);
      const second = await ix.poll(first.checkpoint);
      expect(second.reorg).to.equal(null);

      // the block of the first order, against op-geth's safe and finalized heads
      const e = created[0];
      const reached = await sdk.waitForFinality(provider, { blockNumber: e.blockNumber, blockHash: e.blockHash, txHash: e.txHash }, "safe", { pollIntervalMs: 1000, timeoutMs: 60_000 });
      expect(reached.headNumber).to.be.at.least(e.blockNumber);
      if (finalized.number >= e.blockNumber) {
        const fin = await sdk.waitForFinality(provider, e, "finalized", { timeoutMs: 10_000 });
        console.log(`      block ${e.blockNumber} of the first order: safe (head ${reached.headNumber}) and finalized (head ${fin.headNumber})`);
      } else {
        console.log(`      block ${e.blockNumber} of the first order: safe (head ${reached.headNumber}); not finalized yet (finalized head ${finalized.number})`);
      }
      // a wrong hash at that height is a reorganisation
      let reorg = null;
      try {
        await sdk.waitForFinality(provider, { blockNumber: e.blockNumber, blockHash: ethers.ZeroHash }, "safe", { timeoutMs: 5000 });
      } catch (error) {
        reorg = error;
      }
      expect(reorg).to.be.instanceOf(sdk.TransactionReorgedError);
    });

    it("simulations: simulateSettle (pending milestone if any, settled milestone, unknown order), simulateVerifyAs TradeSettlement, checkTransfer", async function () {
      const ix = sdk.EventIndexer.fromDeployment(d, provider, { contracts: ["TradeSettlement"], head: "latest", events: ["OrderCreated"] });
      const orders = (await ix.scan()).map((e) => e.args.orderId);
      const attestorKeys = new Map(keys().map((w) => [w.address, w]));
      const issuedAt = await trade.latestBlockTimestamp();

      /** Attestations for a claim by the deployment's demo attestors holding the schema's roles. */
      async function sign(claim) {
        const schema = await registry.getSchema(claim.appId, claim.schemaId);
        const out = [];
        for (const roleId of schema.requiredRoles) {
          const a = d.trade.attestors.find((x) => x.roleId === roleId);
          if (!a || !attestorKeys.has(a.address)) throw new Error(`no dev key for role ${roleId}`);
          const signer = new sdk.AttestorSigner(attestorKeys.get(a.address), d.chainId, d.contracts.PoVGate, d.contracts.TradeSettlement);
          out.push(await signer.attest(claim, roleId, { issuedAt }));
        }
        return out;
      }

      let simulatedPending = false;
      let simulatedSettledOne = false;
      for (const orderId of orders) {
        const order = await trade.getOrder(orderId);
        for (const milestoneId of await trade.getMilestoneIds(orderId)) {
          const m = await trade.getMilestone(orderId, milestoneId);
          const povHash = sdk.povHashOf({ devnetReadOnlyCheck: orderId, milestone: milestoneId });
          const factHash = ethers.id(`devnet-read-only:${orderId}:${milestoneId}`);
          if (m.status === sdk.MilestoneStatus.PENDING && order.status === sdk.OrderStatus.FUNDED && !simulatedPending) {
            const claim = await trade.claimFor(orderId, milestoneId, povHash, factHash);
            const sim = await trade.simulateSettle(orderId, milestoneId, povHash, factHash, await sign(claim));
            console.log(`      simulateSettle(pending ${milestoneId.slice(0, 10)}… of ${orderId.slice(0, 10)}…): settled ${sim.settled}, ${sim.outcomeName} ${sim.reason} (from ${sim.reasonFrom}) at block ${sim.blockNumber}`);
            expect(sim.blockNumber).to.be.a("number");
            simulatedPending = true;
          } else if (m.status === sdk.MilestoneStatus.SETTLED && !simulatedSettledOne) {
            let error = null;
            try {
              await trade.simulateSettle(orderId, milestoneId, povHash, factHash, []);
            } catch (e) {
              error = e;
            }
            expect(error).to.be.instanceOf(sdk.EdmaRevertError);
            console.log(`      simulateSettle(settled milestone): reverts ${error.errorName}`);
            expect(error.errorName).to.equal("MilestoneNotPending");
            simulatedSettledOne = true;
          }
        }
      }
      if (!simulatedPending) console.log("      (no PENDING milestone of a FUNDED order on the devnet: the pending-milestone simulation did not run)");
      expect(simulatedSettledOne).to.equal(true);

      let unknown = null;
      try {
        await trade.simulateSettle(ethers.id("devnet-read-only:no-such-order"), ethers.id("ON_BOARD"), ethers.ZeroHash, ethers.ZeroHash, []);
      } catch (e) {
        unknown = e;
      }
      expect(unknown).to.be.instanceOf(sdk.EdmaRevertError);
      expect(unknown.errorName).to.equal("OrderNotFound");

      // The gate, called AS TradeSettlement (eth_call from the contract's address), for a fresh
      // subject: PASS with the right attestors, a named rejection with a wrong role.
      const claim = {
        appId: d.trade.appId,
        subject: ethers.id(`devnet-read-only:subject:${issuedAt}`),
        schemaId: d.trade.schemas.ON_BOARD,
        povHash: sdk.povHashOf({ devnetReadOnlyCheck: issuedAt }),
        factHash: ethers.id(`devnet-read-only:fact:${issuedAt}`),
      };
      const good = await gate.simulateVerifyAs(d.contracts.TradeSettlement, claim, await sign(claim));
      console.log(`      simulateVerifyAs TradeSettlement (ON_BOARD, demo attestors): ${good.outcomeName} ${good.reason}`);
      expect(good.passed).to.equal(true);
      const stranger = new sdk.AttestorSigner(ethers.Wallet.createRandom(), d.chainId, d.contracts.PoVGate, d.contracts.TradeSettlement);
      const bad = await gate.simulateVerifyAs(d.contracts.TradeSettlement, claim, [await stranger.attest(claim, d.trade.attestors[0].roleId, { issuedAt })]);
      console.log(`      simulateVerifyAs with an unknown attestor: ${bad.outcomeName} ${bad.reason}`);
      expect(bad.passed).to.equal(false);
      expect(bad.reason).to.match(/^E_/);

      // checkTransfer: simulated as the treasury (eth_call with `from`), to a participant
      const [participant] = d.closedLoop.participants.filter((p) => p !== d.trade.treasury);
      const check = await trade.checkTransfer(participant, 1n, d.trade.treasury);
      console.log(`      checkTransfer(treasury → ${participant}, 0.000001 USDvf): ok ${check.ok}${check.ok ? "" : ` ${check.errorName}`}, simulated ${check.simulated}`);
      expect(check.simulated).to.equal(true);
      const outsider = await trade.checkTransfer(ethers.Wallet.createRandom().address, 1n, d.trade.treasury);
      console.log(`      checkTransfer(treasury → a non-participant): ok ${outsider.ok} ${outsider.errorName}`);
      if (!(await trade.transfersOpen())) expect(outsider.errorName).to.equal("RecipientNotParticipant");
    });
  }
);
