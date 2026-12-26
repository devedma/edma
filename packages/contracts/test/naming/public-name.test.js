// GUARD — the settlement token is shown to the world as "USD Verified" / USDvf (on Ethereum
// "USD Verified (bridged)" / USDvf), spec §14 D-26 (2 Dec 2026). "EDSD" stays the internal name
// (contract, functions, keys, env variables, metrics) until a later rename before the external
// audit. This test scans the human-facing surfaces of the repository and fails if "EDSD" is
// displayed there as the token's name. The exact rule, and the list of surfaces, are at the top
// of ./public-name.rules.js; run `node test/naming/public-name.rules.js <repo root>` to list
// every finding on the host.
//
// The surfaces live outside packages/contracts: scripts/docker-hardhat.sh mounts the checkout
// read-only at /repo (EDMA_REPO_DIR=/repo). On the host the checkout four levels up is used.
// If neither is found the test FAILS (never a silent skip).
const fs = require("fs");
const path = require("path");
const { expect } = require("chai");
const R = require("./public-name.rules.js");

describe("naming: the token's public name on human-facing surfaces", function () {
  describe("the rule", function () {
    const md = (text) => { const out = []; R.scanMarkdown(text, "x.md", out); return out.map((f) => f.rule); };
    const js = (text) => { const out = []; R.scanJs(text, "x.js", out); return out.map((f) => f.rule); };
    const sh = (text) => { const out = []; R.scanShell(text, "x.sh", out); return out.map((f) => f.rule); };

    it("catches EDSD displayed as the token: amounts, prose, log strings, display constants, old names", function () {
      expect(md("The supplier holds 1,000 EDSD.")).to.have.length.greaterThan(0);
      expect(md("```\nfee 250.00 EDSD\n```")).to.deep.equal(["A (amount in EDSD)"]); // even in an example output
      expect(md("`10k EDSD`")).to.deep.equal(["A (amount in EDSD)"]);
      expect(md("Free EDSD is an ordinary ERC-20.")).to.deep.equal(["B"]);
      expect(md("the bridged bEDSD")).to.deep.equal(["A (old bridged symbol)"]);
      expect(md("EDMA Settlement Dollar")).to.deep.equal(["A (old public name)"]);
      expect(js("log(`fee ${usd(x)} EDSD`);")).to.include("A (amount in EDSD)");
      expect(js('throw new Error("EDSD is paused");')).to.deep.equal(["B"]);
      expect(js('const fmt = { symbol: "EDSD" };')).to.deep.equal(["B (EDSD as a display value)"]);
      expect(js("const name = 'Bridged EDSD (EDMA L2)';")).to.include("A (old bridged name)");
      expect(sh('echo "bridged 5 EDSD"')).to.include("A (amount in EDSD)");
      expect(sh('say "the EDSD withdrawal"')).to.deep.equal(["B"]);
    });

    it("allows EDSD as an identifier", function () {
      expect(md("Call `EDSD.requestRedemption` on `contracts.EDSD`; see `EDSD.sol`.")).to.deep.equal([]);
      expect(md("```js\nconst t = await ethers.getContractAt(\"EDSD\", c.EDSD);\n```")).to.deep.equal([]);
      expect(md("contracts.EDSD, EDSD.sol, EDSD.pause(), IEDSD, L1EDSD, EDSD_ADDRESS, L1_EDSD_NAME, edsdTotals, EdsdBridgeClient")).to.deep.equal([]);
      expect(md("the EDSD contract is paused; contract EDSD; deposits(EDSD, L1EDSD)")).to.deep.equal([]);
      expect(md("USDvf on L2 and USD Verified (bridged) on Ethereum, 1,000 USDvf")).to.deep.equal([]);
      expect(js('const t = await ethers.getContractAt("EDSD", c.EDSD); const names = ["EDSD", "FeeRouter"];')).to.deep.equal([]);
      expect(js("// 250 EDSD in a plain comment is still an amount")).to.deep.equal(["A (amount in EDSD)"]);
      expect(js("// the EDSD contract, in a plain comment, is not scanned")).to.deep.equal([]);
      expect(sh('EDMA_CONTRACTS="PoVGate EDSD FeeRouter"\nexport EDSD_ADDRESS; echo "$EDSD_ADDRESS"')).to.deep.equal([]);
    });
  });

  describe("the repository", function () {
    const root = R.repoRoot();

    it("finds the checkout (docs, ops, SDK, testnet, scripts)", function () {
      expect(root, "repository root not found: run through scripts/docker-hardhat.sh (mounts it at /repo) or from the checkout").to.be.a("string");
      for (const p of ["docs/EDMA_L2_Specification.md", "ops/runbooks", "packages/sdk/README.md", "packages/contracts/script/lib/demo.js", "testnet"]) {
        expect(fs.existsSync(path.join(root, p)), p).to.equal(true);
      }
    });

    it("scans every surface kind and finds no displayed EDSD", function () {
      expect(root).to.be.a("string");
      const { files, findings } = R.scanAll(root);
      const rel = files.map(([kind, f]) => [kind, path.relative(root, f)]);
      const has = (kind, p) => rel.some(([k, f]) => k === kind && f === p);
      expect(has("md", "docs/EDMA_L2_Specification.md")).to.equal(true);
      expect(has("md", "packages/sdk/README.md")).to.equal(true);
      expect(has("md", "ops/runbooks/emergency-pause.md")).to.equal(true);
      expect(has("js", "packages/contracts/script/lib/demo.js")).to.equal(true);
      expect(has("ts-doc", "packages/sdk/src/burn.ts")).to.equal(true);
      expect(has("dashboard", "ops/monitoring/grafana/dashboards/edma-protocol.json")).to.equal(true);
      expect(has("alerts", "ops/monitoring/prometheus/rules/alerts.yml")).to.equal(true);
      expect(rel.some(([k]) => k === "sh")).to.equal(true);
      expect(files.length).to.be.greaterThan(100);
      expect(findings.map((f) => `${f.file}:${f.line} [${f.rule}] ${f.text}`)).to.deep.equal([]);
    });
  });
});
