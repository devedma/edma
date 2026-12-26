// script/ops verify-deployment against the production-shaped deployment of test/ops/_drill.js.
const fs = require("fs");
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const T = require("./_tools");

const base = async () => T.deployProduction();

T.describeTools("OPS TOOL verify-deployment", function () {
  this.timeout(600000);

  it("clean after the hand-over: with the address file rewritten, or the stale deploy-time file plus --after-handover or --admin <Safe>, nothing is found", async function () {
    const f = await loadFixture(base);
    for (const [dep, extra] of [[f.accepted, []], [f.deployment, ["--after-handover"]], [f.deployment, ["--admin", f.safe.address]]]) {
      const r = await T.run(["verify-deployment", "--json", "--from-block", "0", ...extra], { dep });
      expect(r.json.findings, JSON.stringify(r.json.findings, null, 1)).to.deep.equal([]);
      expect(r.code).to.equal(0);
      expect(r.json.wiring.failed).to.deep.equal([]);
      expect(r.json.pendingHandovers).to.deep.equal([]);
      expect(r.json.holders.EDSD.DEFAULT_ADMIN_ROLE).to.deep.equal([f.safe.address]);
      expect(r.json.holders.EDSD.CONTROLLER_ROLE).to.deep.equal([await f.settlement.getAddress()]);
      expect(r.json.holders.TradeSettlement.OPERATOR_ROLE).to.deep.equal([f.operator.address]);
    }
    // the scan start found without --from-block: the PoVRegistry's creation block
    const r = await T.run(["verify-deployment", "--json"], { dep: f.accepted });
    expect(r.code).to.equal(0);
    expect(r.json.roleScan.how).to.match(/first block with code/);
  });

  it("the stale deploy-time file alone is reported (it names the deployer as admin) and --write-current writes the file as the chain has it, which then verifies clean", async function () {
    const f = await loadFixture(base);
    const out = T.tmpFile("addresses.current.json");
    const r = await T.run(["verify-deployment", "--json", "--from-block", "0", "--write-current", out], { dep: f.deployment });
    expect(r.code).to.equal(1);
    expect(T.errors(r.json).some((m) => /wiring: EDSD.defaultAdmin == admin/.test(m))).to.equal(true);
    expect(T.errors(r.json).some((m) => /EDSD.DEFAULT_ADMIN_ROLE is held by .*not an expected holder/.test(m))).to.equal(true);
    const cur = JSON.parse(fs.readFileSync(out, "utf8"));
    expect(cur.accounts.admin).to.equal(f.safe.address);
    expect(cur.accounts.pendingAdmin).to.equal(null);
    expect(cur.accounts.applicationOwner).to.equal(f.safe.address);
    expect(cur.roles.EDSD.DEFAULT_ADMIN_ROLE).to.deep.equal([f.safe.address]);
    expect(cur.roles.EDSD.PAUSER_ROLE).to.deep.equal([f.guardian.address]);
    const again = await T.run(["verify-deployment", "--json", "--from-block", "0"], { dep: cur });
    expect(again.json.findings).to.deep.equal([]);
    expect(again.code).to.equal(0);
  });

  it("an extra role holder granted outside the deploy passes verifyWiring but is flagged from the RoleGranted scan; a revoked one disappears", async function () {
    const f = await loadFixture(base);
    await f.edsd.connect(f.safe).grantRole(await f.edsd.CONTROLLER_ROLE(), f.stranger.address);
    await f.burnReserve.connect(f.safe).grantRole(await f.burnReserve.OPERATOR_ROLE(), f.newOperator.address);
    const r = await T.run(["verify-deployment", "--json", "--from-block", "0"], { dep: f.accepted });
    expect(r.json.wiring.failed).to.deep.equal([]); // verifyWiring cannot see them (README "Gaps" 2)
    expect(r.code).to.equal(1);
    expect(T.errors(r.json)).to.include(`EDSD.CONTROLLER_ROLE is held by ${f.stranger.address}, which is not an expected holder`);
    expect(T.errors(r.json)).to.include(`BurnReserve.OPERATOR_ROLE is held by ${f.newOperator.address}, which is not an expected holder`);
    expect(r.json.holders.EDSD.CONTROLLER_ROLE).to.include(f.stranger.address);
    await f.edsd.connect(f.safe).revokeRole(await f.edsd.CONTROLLER_ROLE(), f.stranger.address);
    const r2 = await T.run(["verify-deployment", "--json", "--from-block", "0"], { dep: f.accepted });
    expect(T.errors(r2.json)).to.deep.equal([`BurnReserve.OPERATOR_ROLE is held by ${f.newOperator.address}, which is not an expected holder`]);
    // the same holder listed as expected in expected-roles.json: clean
    const exp = T.tmpFile("expected-roles.json");
    fs.writeFileSync(exp, JSON.stringify({ admin: f.safe.address, extraRoleHolders: { BurnReserve: { OPERATOR_ROLE: [f.newOperator.address] } } }));
    const r3 = await T.run(["verify-deployment", "--json", "--from-block", "0", "--expected", exp], { dep: f.deployment });
    expect(r3.json.findings).to.deep.equal([]);
  });

  it("pending hand-overs (default admin, network admin, application) are listed, with the registry's other powers: guardian, consumers", async function () {
    const f = await loadFixture(base);
    await f.feeRouter.connect(f.safe).beginDefaultAdminTransfer(f.safe2.address);
    await f.registry.connect(f.safe).transferNetworkAdmin(f.safe2.address);
    await f.registry.connect(f.safe).transferApplication(f.TRADE_APP, f.safe2.address);
    await f.registry.connect(f.safe).setConsumer(f.ENERGY_APP, f.stranger.address, true);
    await f.registry.connect(f.safe).setGuardian(f.newGuardian.address);
    const r = await T.run(["verify-deployment", "--json", "--from-block", "0"], { dep: f.accepted });
    expect(r.code).to.equal(1);
    const what = r.json.pendingHandovers.map((p) => `${p.what} by ${p.by}`);
    expect(what).to.include(`FeeRouter.acceptDefaultAdminTransfer() by ${f.safe2.address}`);
    expect(what).to.include(`PoVRegistry.acceptNetworkAdmin() by ${f.safe2.address}`);
    expect(what.some((w) => w.startsWith(`PoVRegistry.acceptApplication(${f.TRADE_APP}`) && w.endsWith(f.safe2.address))).to.equal(true);
    const e = T.errors(r.json);
    expect(e).to.include(`energy application has an unexpected consumer ${f.stranger.address}`);
    expect(e).to.include(`PoVRegistry.guardian is ${f.newGuardian.address}, expected ${f.guardian.address}`);
    expect(e.some((m) => /^pending hand-over: FeeRouter.acceptDefaultAdminTransfer/.test(m))).to.equal(true);
    // a rotation under way that is expected: --pending-admin makes the admin hand-overs warnings
    const r2 = await T.run(["verify-deployment", "--json", "--from-block", "0", "--admin", f.safe.address, "--pending-admin", f.safe2.address], { dep: f.accepted });
    expect(r2.json.findings.filter((x) => x.severity === "warning").map((x) => x.message))
      .to.include(`expected hand-over still pending: PoVRegistry.acceptNetworkAdmin() by ${f.safe2.address}`);
  });

  it("a paused contract and the deployer holding a role are findings; the human output names them", async function () {
    const f = await loadFixture(base);
    await f.burnReserve.connect(f.guardian).pause();
    await f.settlement.connect(f.safe).grantRole(await f.settlement.OPERATOR_ROLE(), f.deployer.address);
    const r = await T.run(["verify-deployment", "--from-block", "0"], { dep: f.accepted });
    expect(r.code).to.equal(1);
    expect(r.text).to.include("✗ BurnReserve is not paused");
    expect(r.text).to.include(`the deployer ${f.deployer.address} still holds TradeSettlement.OPERATOR_ROLE`);
    expect(r.text).to.match(new RegExp(`TradeSettlement.OPERATOR_ROLE: .*${f.deployer.address} \\[NOT EXPECTED\\]`));
  });

  it("usage errors exit 2: a file for another chain, an unknown option, a bad address", async function () {
    const f = await loadFixture(base);
    const other = { ...structuredClone(f.accepted), chainId: 1 };
    expect((await T.run(["verify-deployment"], { dep: other })).code).to.equal(2);
    expect((await T.run(["verify-deployment", "--nope"], { dep: f.accepted })).code).to.equal(2);
    expect((await T.run(["verify-deployment", "--admin", "0x1234"], { dep: f.accepted })).code).to.equal(2);
  });

  it("the command-line path with the SDK's ABIs (as script/ops/run.sh uses them) gives the same result as the compiled artifacts", async function () {
    const sdk = process.env.EDMA_SDK_DIR;
    if (!sdk || !fs.existsSync(`${sdk}/dist/abis.js`)) this.skip();
    const f = await loadFixture(base);
    await f.edsd.connect(f.safe).grantRole(await f.edsd.CONTROLLER_ROLE(), f.stranger.address);
    const lines = [];
    const code = await T.ops().cli.main(["verify-deployment", "--json", "--from-block", "0", "--sdk-dir", sdk],
      { deployment: f.accepted, l2: ethers.provider, l1: ethers.provider, out: (l) => lines.push(l) });
    const viaSdk = JSON.parse(lines.join("\n"));
    const viaArtifacts = (await T.run(["verify-deployment", "--json", "--from-block", "0"], { dep: f.accepted })).json;
    expect(code).to.equal(1);
    expect(viaSdk.findings).to.deep.equal(viaArtifacts.findings);
    expect(viaSdk.wiring.total).to.equal(viaArtifacts.wiring.total);
  });
});
