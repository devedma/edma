// Round 3 — ATTEMPTED, NOT BROKEN: the EDSD bridge under everything the settlement side can do
// to a holder while messages are in flight. test/bridge/EDSDBridge.invariant.test.js covers
// deposits, withdrawals and the two token pauses; this run adds what it leaves out:
//   - locks released (with a fee) and reclaimed mid-flight, on actors AND on the bridge address
//     itself (a lock whose holder is the L2StandardBridge);
//   - redemptions requested, settled (burn) and rejected mid-flight;
//   - a second L1 token that names EDSD as its remote (a hostile pair with its own escrow);
//   - the L1 bridge pause and the L1 messenger/portal pause (SuperchainConfig), besides the
//     pauses of EDSD and L1EDSD; failed messages replayed in random order by random callers.
// Checked after every step:
//   deposits[EDSD][L1EDSD] == L1EDSD.totalSupply + in transit (both directions)      (same for the hostile pair)
//   EDSD.balanceOf(L2 bridge) == both escrows + locked on the bridge + released-to-bridge strays
//   EDSD.totalSupply == minted − reclaimed − redeemed;  totalLocked == sum of open locks
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { id, u, GAS, RELAY_GAS, deployBridgeFixture, prng } = require("../bridge/_fixture");

describe("ROUND 3 — attempted, not broken: EDSD bridge supply invariant under locks, reclaims, redemptions, a hostile pair and four pauses", function () {
  for (const seed of [3, 20261201]) {
    it(`L1EDSD.totalSupply == L2 escrow of the pair, nothing lost or duplicated by any replay order — seed ${seed}, 260 steps`, async function () {
      this.timeout(600_000);
      const f = await deployBridgeFixture();
      const r = prng(seed);
      const actors = [f.alice, f.bob, f.carol, f.operator];
      const bridgeAddr = f.addr.l2Bridge;
      // The hostile pair: another mintable L1 token whose remote is EDSD, admin = the attacker.
      const fake = await (await ethers.getContractFactory("L1EDSD")).deploy(
        f.addr.l1Bridge, f.addr.edsd, "Fake EDSD", "fEDSD", f.stranger.address, 0
      );
      const fakeAddr = await fake.getAddress();
      const pairs = { real: { token: f.l1Edsd, addr: f.addr.l1Edsd }, fake: { token: fake, addr: fakeAddr } };
      for (const a of actors) await f.edsd.connect(a).approve(bridgeAddr, ethers.MaxUint256);

      let minted = 0n, reclaimed = 0n, redeemed = 0n, stray = 0n;
      const locks = []; // {lockId, holder, amount, open}
      const redemptions = []; // {idNum, amount, open}
      const pendingOut = { real: new Map(), fake: new Map() };
      const pendingIn = { real: new Map(), fake: new Map() };
      const counts = {};
      const count = (k) => (counts[k] = (counts[k] || 0) + 1);
      const sum = (m) => [...m.values()].reduce((a, b) => a + b, 0n);
      const tryTx = async (p) => { try { await (await p).wait(); return true; } catch { return false; } };

      const check = async (label) => {
        let escrows = 0n;
        for (const k of ["real", "fake"]) {
          const escrow = await f.l2Bridge.deposits(f.addr.edsd, pairs[k].addr);
          expect(escrow, `${label}: ${k} escrow`).to.equal((await pairs[k].token.totalSupply()) + sum(pendingOut[k]) + sum(pendingIn[k]));
          escrows += escrow;
        }
        const lockedOnBridge = locks.filter((l) => l.open && l.holder === bridgeAddr).reduce((a, l) => a + l.amount, 0n);
        expect(await f.edsd.lockedOf(bridgeAddr), `${label}: locked on bridge`).to.equal(lockedOnBridge);
        expect(await f.edsd.balanceOf(bridgeAddr), `${label}: bridge balance`).to.equal(escrows + lockedOnBridge + stray);
        expect(await f.edsd.totalSupply(), `${label}: L2 supply`).to.equal(minted - reclaimed - redeemed);
        expect(await f.edsd.totalLocked(), `${label}: totalLocked`).to.equal(locks.filter((l) => l.open).reduce((a, l) => a + l.amount, 0n));
      };

      // Everybody starts with free and locked EDSD; the bridge address starts with a lock too.
      for (const holder of [...actors.map((x) => x.address), bridgeAddr]) {
        if (holder !== bridgeAddr) { await f.mintFree(holder, u(3000)); minted += u(3000); }
        const lockId = await f.mintLocked(holder, u(1500));
        locks.push({ lockId, holder, amount: u(1500), open: true });
        minted += u(1500);
      }
      await check(`seed ${seed} start`);

      for (let step = 0; step < 260; step++) {
        const a = r.pick(actors);
        const k = r.int(4) === 0 ? "fake" : "real";
        const op = r.int(100);
        if (op < 12) {
          if (await f.edsd.paused()) continue;
          const amount = u(1 + r.int(4000));
          const holder = r.int(6) === 0 ? bridgeAddr : a.address;
          if (r.int(2) === 0 || holder === bridgeAddr) {
            const lockId = await f.mintLocked(holder, amount);
            locks.push({ lockId, holder, amount, open: true });
            count(holder === bridgeAddr ? "lock on the bridge" : "mintLocked");
          } else { await f.mintFree(a, amount); count("mintFree"); }
          minted += amount;
        } else if (op < 20) {
          const open = locks.filter((l) => l.open);
          if (open.length === 0 || (await f.edsd.paused())) continue;
          const l = r.pick(open);
          const fee = l.amount / 200n;
          const recipient = r.pick(actors.filter((x) => x.address !== l.holder)).address;
          await f.edsd.connect(f.minter).release(l.lockId, [recipient], [fee]);
          l.open = false;
          if (l.holder === bridgeAddr) { stray += l.amount - fee; count("release to the bridge (stray)"); } else count("release");
        } else if (op < 27) {
          const open = locks.filter((l) => l.open);
          if (open.length === 0) continue;
          const l = r.pick(open);
          await f.edsd.connect(f.minter).reclaim(l.lockId, id("refund")); // works while paused
          l.open = false; reclaimed += l.amount;
          count(l.holder === bridgeAddr ? "reclaim on the bridge" : "reclaim");
        } else if (op < 45) {
          const free = await f.edsd.freeBalanceOf(a.address);
          const amount = r.int(5) === 0 ? free + 1n : free === 0n ? 0n : 1n + (BigInt(Math.floor(r.next() * 1e9)) * free) / 1_000_000_000n;
          const ok = await tryTx(f.l2Bridge.connect(a).bridgeERC20To(f.addr.edsd, pairs[k].addr, r.pick(actors).address, amount, GAS, "0x", { gasLimit: 1_000_000 }));
          if (ok) { pendingOut[k].set((await f.l2Messenger.sentCount()) - 1n, amount); count(`out (${k})`); }
          else { expect(amount > free || (await f.edsd.paused())).to.equal(true); count("out refused"); }
        } else if (op < 60) {
          if (pendingOut[k].size === 0) continue;
          const index = r.pick([...pendingOut[k].keys()]);
          await tryTx(f.l1Messenger.connect(r.pick(actors)).relayMessage(index, { gasLimit: RELAY_GAS })); // reverts while the portal is paused
          if (await f.l1Messenger.successfulMessages(index)) { pendingOut[k].delete(index); count("out delivered"); }
          else count((await f.l1Messenger.failedMessages(index)) ? "out failed, replayable" : "out not finalized (portal paused)");
        } else if (op < 72) {
          const bal = await pairs[k].token.balanceOf(a.address);
          const amount = r.int(6) === 0 ? bal + 1n : bal === 0n ? 0n : 1n + (BigInt(Math.floor(r.next() * 1e9)) * bal) / 1_000_000_000n;
          const ok = await tryTx(f.l1Bridge.connect(a).bridgeERC20To(pairs[k].addr, f.addr.edsd, r.pick(actors).address, amount, GAS, "0x", { gasLimit: 1_000_000 }));
          if (ok) { pendingIn[k].set((await f.l1Messenger.sentCount()) - 1n, amount); count(`in (${k})`); }
          else count("in refused");
        } else if (op < 84) {
          if (pendingIn[k].size === 0) continue;
          const index = r.pick([...pendingIn[k].keys()]);
          await tryTx(f.l2Messenger.connect(r.pick(actors)).relayMessage(index, { gasLimit: RELAY_GAS }));
          if (await f.l2Messenger.successfulMessages(index)) { pendingIn[k].delete(index); count("in delivered"); }
          else count("in failed, replayable");
        } else if (op < 90) {
          // Redemption mid-flight: request, then settle (burn) or reject an earlier one.
          const open = redemptions.filter((x) => x.open);
          if (open.length && r.int(2) === 0) {
            const x = r.pick(open);
            if (r.int(2) === 0) { if (await tryTx(f.edsd.connect(f.admin).settleRedemption(x.idNum))) { x.open = false; redeemed += x.amount; count("redemption settled"); } }
            else { await f.edsd.connect(f.admin).rejectRedemption(x.idNum, "no"); x.open = false; count("redemption rejected"); }
          } else {
            const free = await f.edsd.freeBalanceOf(a.address);
            if (free === 0n || (await f.edsd.paused())) continue;
            const amount = free / 3n + 1n;
            await f.edsd.connect(a).requestRedemption(amount, id("payout"));
            redemptions.push({ idNum: await f.edsd.redemptionCount(), amount, open: true });
            count("redemption requested");
          }
        } else {
          // Pauses: lift one that is on more often than a new one is set, so that the run is
          // not paused most of the time.
          const state = [await f.edsd.paused(), await f.l1Edsd.paused(), await f.l1Bridge.paused(), await f.l1Messenger.paused()];
          const on = state.map((p, i) => (p ? i : -1)).filter((i) => i >= 0);
          const which = on.length && r.int(3) !== 0 ? r.pick(on) : r.int(4);
          if (which === 0) { state[0] ? await f.edsd.connect(f.admin).unpause() : await f.edsd.connect(f.guardian).pause(); count("EDSD pause toggled"); }
          else if (which === 1) { state[1] ? await f.l1Edsd.connect(f.admin).unpause() : await f.l1Edsd.connect(f.guardian).pause(); count("L1EDSD pause toggled"); }
          else if (which === 2) { await f.l1Bridge.setPaused(!state[2]); count("L1 bridge pause toggled"); }
          else { await f.l1Messenger.setPaused(!state[3]); count("L1 messenger pause toggled"); }
        }
        await check(`seed ${seed} step ${step}`);
      }

      // Everything unpaused: every message still in transit is delivered, by a stranger.
      if (await f.edsd.paused()) await f.edsd.connect(f.admin).unpause();
      if (await f.l1Edsd.paused()) await f.l1Edsd.connect(f.admin).unpause();
      await f.l1Bridge.setPaused(false);
      await f.l1Messenger.setPaused(false);
      for (const k of ["real", "fake"]) {
        for (const index of [...pendingOut[k].keys()]) { await f.relayToL1(index); expect(await f.l1Messenger.successfulMessages(index)).to.equal(true); pendingOut[k].delete(index); }
        for (const index of [...pendingIn[k].keys()]) { await f.relayToL2(index); expect(await f.l2Messenger.successfulMessages(index)).to.equal(true); pendingIn[k].delete(index); }
      }
      await check(`seed ${seed} settled`);
      expect(await f.l1Edsd.totalSupply()).to.equal(await f.l2Bridge.deposits(f.addr.edsd, f.addr.l1Edsd));
      expect(await fake.totalSupply()).to.equal(await f.l2Bridge.deposits(f.addr.edsd, fakeAddr));
      for (const key of ["out (real)", "out delivered", "in (real)", "in delivered", "out failed, replayable", "reclaim", "release"]) {
        expect(counts[key] || 0, `seed ${seed}: '${key}' never happened (${JSON.stringify(counts)})`).to.be.gt(0);
      }
    });
  }
});
