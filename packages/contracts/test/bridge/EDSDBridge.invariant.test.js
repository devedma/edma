// Supply accounting of the EDSD bridge under random activity.
//
// Invariant, checked after every step:
//   escrow := L2StandardBridge.deposits[EDSD][L1EDSD]
//   escrow == L1EDSD.totalSupply() + (sent L2→L1, not yet minted) + (burned on L1, not yet released on L2)
//   EDSD.balanceOf(L2 bridge) == escrow            (no other pair is used in this test)
//   EDSD.totalSupply() == everything ever minted   (bridging never mints or burns EDSD)
//   lockedOf(actor) never changes by bridging, and no actor's balance falls below it
// and, once every message has been delivered:  L1EDSD.totalSupply() == escrow.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { u, GAS, deployBridgeFixture, prng } = require("./_fixture");

describe("bridge / EDSD supply invariant (random deposits and withdrawals)", function () {
  const SEEDS = [1, 20261201, 741];
  const STEPS = 220;

  for (const seed of SEEDS) {
    it(`L1EDSD total supply == EDSD escrowed by the L2 bridge — seed ${seed}, ${STEPS} steps`, async function () {
      this.timeout(300_000);
      const f = await deployBridgeFixture();
      const r = prng(seed);
      const actors = [f.alice, f.bob, f.carol, f.operator];
      const locked = new Map(actors.map((a) => [a.address, 0n]));
      let minted = 0n;
      const pendingOut = new Map(); // index on the L2 messenger → amount (awaiting mint on L1)
      const pendingIn = new Map(); // index on the L1 messenger → amount (awaiting release on L2)
      const counts = {};
      const count = (k) => (counts[k] = (counts[k] || 0) + 1);
      const sum = (m) => [...m.values()].reduce((a, b) => a + b, 0n);
      for (const a of actors) await f.edsd.connect(a).approve(f.addr.l2Bridge, ethers.MaxUint256);

      const check = async (label) => {
        const escrow = await f.l2Bridge.deposits(f.addr.edsd, f.addr.l1Edsd);
        const l1Supply = await f.l1Edsd.totalSupply();
        expect(escrow, `${label}: escrow vs L1 supply + in transit`).to.equal(l1Supply + sum(pendingOut) + sum(pendingIn));
        expect(await f.edsd.balanceOf(f.addr.l2Bridge), `${label}: bridge balance`).to.equal(escrow);
        expect(await f.edsd.totalSupply(), `${label}: L2 total supply`).to.equal(minted);
        let l1Held = 0n;
        for (const a of actors) {
          expect(await f.edsd.lockedOf(a.address), `${label}: locked of ${a.address}`).to.equal(locked.get(a.address));
          expect(await f.edsd.balanceOf(a.address)).to.be.gte(locked.get(a.address));
          l1Held += await f.l1Edsd.balanceOf(a.address);
        }
        expect(l1Held, `${label}: L1 balances`).to.equal(l1Supply);
      };

      for (let step = 0; step < STEPS; step++) {
        const a = r.pick(actors);
        const edsdPaused = await f.edsd.paused();
        const l1Paused = await f.l1Edsd.paused();
        const op = r.int(100);
        if (op < 14) {
          // New money on L2: free or locked.
          if (edsdPaused) { count("mint skipped (paused)"); continue; }
          const amount = u(1 + r.int(5000));
          if (r.int(3) === 0) { await f.mintLocked(a, amount); locked.set(a.address, locked.get(a.address) + amount); count("mintLocked"); }
          else { await f.mintFree(a, amount); count("mintFree"); }
          minted += amount;
        } else if (op < 40) {
          // Bridge out: sometimes more than the free balance, which must revert.
          const free = await f.edsd.freeBalanceOf(a.address);
          const over = r.int(5) === 0;
          const amount = over ? free + 1n + BigInt(r.int(1000)) : free === 0n ? 0n : 1n + (BigInt(Math.floor(r.next() * 1e9)) * free) / 1_000_000_000n;
          const call = f.l2Bridge.connect(a).bridgeERC20To(f.addr.edsd, f.addr.l1Edsd, r.pick(actors).address, amount, GAS, "0x");
          if (edsdPaused) { await expect(call).to.be.revertedWithCustomError(f.edsd, "EnforcedPause"); count("out refused (EDSD paused)"); }
          else if (amount > free) {
            // With nothing locked EDSD answers with the plain ERC-20 error, otherwise with its own.
            await expect(call).to.be.reverted; count("out refused (above free balance)");
          } else { await call; pendingOut.set((await f.l2Messenger.sentCount()) - 1n, amount); count("out"); }
        } else if (op < 58) {
          // Deliver (or replay) one pending withdrawal on L1.
          if (pendingOut.size === 0) continue;
          const index = r.pick([...pendingOut.keys()]);
          await f.relayToL1(index);
          if (await f.l1Messenger.successfulMessages(index)) { expect(l1Paused).to.equal(false); pendingOut.delete(index); count("out delivered"); }
          else { expect(l1Paused).to.equal(true); expect(await f.l1Messenger.failedMessages(index)).to.equal(true); count("out failed (L1EDSD paused), replayable"); }
        } else if (op < 74) {
          // Bridge back.
          const bal = await f.l1Edsd.balanceOf(a.address);
          const over = r.int(6) === 0;
          const amount = over ? bal + 1n : bal === 0n ? 0n : 1n + (BigInt(Math.floor(r.next() * 1e9)) * bal) / 1_000_000_000n;
          const call = f.l1Bridge.connect(a).bridgeERC20To(f.addr.l1Edsd, f.addr.edsd, r.pick(actors).address, amount, GAS, "0x");
          if (l1Paused) { await expect(call).to.be.revertedWithCustomError(f.l1Edsd, "EnforcedPause"); count("in refused (L1EDSD paused)"); }
          else if (amount > bal) { await expect(call).to.be.revertedWithCustomError(f.l1Edsd, "ERC20InsufficientBalance"); count("in refused (above balance)"); }
          else { await call; pendingIn.set((await f.l1Messenger.sentCount()) - 1n, amount); count("in"); }
        } else if (op < 88) {
          // Deliver (or replay) one pending deposit on L2.
          if (pendingIn.size === 0) continue;
          const index = r.pick([...pendingIn.keys()]);
          await f.relayToL2(index);
          if (await f.l2Messenger.successfulMessages(index)) { expect(edsdPaused).to.equal(false); pendingIn.delete(index); count("in delivered"); }
          else { expect(edsdPaused).to.equal(true); expect(await f.l2Messenger.failedMessages(index)).to.equal(true); count("in failed (EDSD paused), replayable"); }
        } else if (op < 93) {
          // An L1 transfer between actors.
          const bal = await f.l1Edsd.balanceOf(a.address);
          if (bal === 0n || l1Paused) continue;
          await f.l1Edsd.connect(a).transfer(r.pick(actors).address, bal / 2n + 1n > bal ? bal : bal / 2n + 1n);
          count("L1 transfer");
        } else if (op < 97) {
          if (edsdPaused) { await f.edsd.connect(f.admin).unpause(); count("EDSD unpause"); }
          else { await f.edsd.connect(f.guardian).pause(); count("EDSD pause"); }
        } else {
          if (l1Paused) { await f.l1Edsd.connect(f.admin).unpause(); count("L1EDSD unpause"); }
          else { await f.l1Edsd.connect(f.guardian).pause(); count("L1EDSD pause"); }
        }
        await check(`seed ${seed} step ${step}`);
      }

      // Settle: unpause both, deliver everything still in transit (first delivery or replay).
      if (await f.edsd.paused()) await f.edsd.connect(f.admin).unpause();
      if (await f.l1Edsd.paused()) await f.l1Edsd.connect(f.admin).unpause();
      for (const index of [...pendingOut.keys()]) { await f.relayToL1(index); pendingOut.delete(index); }
      for (const index of [...pendingIn.keys()]) { await f.relayToL2(index); pendingIn.delete(index); }
      await check(`seed ${seed} settled`);
      expect(await f.l1Edsd.totalSupply()).to.equal(await f.l2Bridge.deposits(f.addr.edsd, f.addr.l1Edsd));
      expect(await f.l1Edsd.totalSupply()).to.equal(await f.edsd.balanceOf(f.addr.l2Bridge));

      // The run must have exercised the interesting paths.
      for (const k of ["out", "out delivered", "in", "in delivered", "out refused (above free balance)", "mintLocked"]) {
        expect(counts[k] || 0, `seed ${seed}: '${k}' never happened (${JSON.stringify(counts)})`).to.be.gt(0);
      }
    });
  }
});
