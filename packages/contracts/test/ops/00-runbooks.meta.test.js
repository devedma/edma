// META — keeps edma-contracts/ops/runbooks/ from rotting:
//   1. every function a runbook names as `Contract.function(` exists in that contract's compiled
//      ABI (EDMA contracts), or in the short list of OP Stack functions below, each verified on
//      the rehearsal chain or taken from the op-contracts v9.0.0 source (marked);
//   2. every drill a runbook cites (`**Drill:**` paragraph: backticked test/ops files and the
//      quoted test titles) exists — a quoted title must be the start of an `it(` title in one of
//      the cited files;
//   3. every emergency procedure cites a drill, except the two that operate OP Stack services;
//   4. alerts ↔ pages, both directions, against ops/monitoring/prometheus/rules/alerts.yml: every
//      alert has its <AlertName>.md, not a stub, stating the alert's `for:` and `severity:` as the
//      rule has them and citing every edma:threshold:* its expression uses (each cited threshold
//      exists in thresholds.yml, and a "(default N" after it equals the recorded value); every
//      page that is not README / emergency-* / routine-* is named after an alert.
//      (ops/monitoring/check-rules.js, run by ops/test.sh, checks the same two directions.)
//
// The runbooks live outside packages/contracts, which is all scripts/docker-hardhat.sh mounts by
// default. Found, in this order: $EDMA_OPS_DIR/runbooks, /ops/runbooks (the wrapper's read-only
// mount of edma-contracts/ops), the host checkout (../../../../ops), $EDMA_RUNBOOKS_DIR, and
// $EDMA_OUT_DIR (the documented workaround, `--out ops/runbooks`) and $EDMA_OUT_DIR/runbooks
// (`--out ops`, which also makes the rules visible):
//   scripts/docker-hardhat.sh --out ops/runbooks --only "src test script" -- test test/ops/00-runbooks.meta.test.js
// The rules are looked up the same way ($EDMA_OPS_DIR/monitoring, /ops/monitoring, the host
// checkout, ../monitoring beside the runbooks directory). With `--out ops/runbooks` alone the
// rules are NOT visible: the alert cross-check is then skipped with a message (ops/test.sh still
// runs it); everything else runs. If the runbooks are not found the test FAILS.
const fs = require("fs");
const path = require("path");
const { expect } = require("chai");
const hre = require("hardhat");

const isRunbooks = (dir) => {
  const readme = path.join(dir, "README.md");
  return fs.existsSync(readme) && fs.readFileSync(readme, "utf8").startsWith("# EDMA L2 — operations runbooks");
};
const hostOps = path.resolve(__dirname, "../../../../ops");

function runbooksDir() {
  const candidates = [
    process.env.EDMA_OPS_DIR && path.join(process.env.EDMA_OPS_DIR, "runbooks"),
    "/ops/runbooks",
    path.join(hostOps, "runbooks"),
    process.env.EDMA_RUNBOOKS_DIR,
    process.env.EDMA_OUT_DIR,
    process.env.EDMA_OUT_DIR && path.join(process.env.EDMA_OUT_DIR, "runbooks"), // --out ops
  ].filter(Boolean);
  return candidates.find(isRunbooks) || null;
}

function rulesDir(runbooks) {
  const candidates = [
    process.env.EDMA_OPS_DIR && path.join(process.env.EDMA_OPS_DIR, "monitoring/prometheus/rules"),
    "/ops/monitoring/prometheus/rules",
    path.join(hostOps, "monitoring/prometheus/rules"),
    runbooks && path.resolve(runbooks, "../monitoring/prometheus/rules"),
  ].filter(Boolean);
  return candidates.find((d) => fs.existsSync(path.join(d, "alerts.yml")) && fs.existsSync(path.join(d, "thresholds.yml"))) || null;
}

/// The alerts of alerts.yml, parsed the way ops/monitoring/check-rules.js does (no YAML library).
function parseAlerts(text) {
  return text.split(/\n\s+- alert: /).slice(1).map((b) => {
    const exprEnd = b.search(/\n\s+for: /);
    return {
      name: b.split("\n")[0].trim(),
      for: (/\n\s+for: (\S+)/.exec(b) || [])[1],
      severity: (/severity: (\w+)/.exec(b) || [])[1],
      runbook: (/runbook_url: (\S+)/.exec(b) || [])[1],
      thresholds: [...new Set([...b.slice(0, exprEnd < 0 ? b.length : exprEnd).matchAll(/edma:threshold:\w+/g)].map((m) => m[0]))],
    };
  });
}

/// { "edma:threshold:x": "60", … } from thresholds.yml (`record:` followed by `expr: vector(N)`).
function parseThresholds(text) {
  const out = {};
  for (const m of text.matchAll(/record: (edma:threshold:\w+)\s*\n\s*expr: vector\(([\d.]+)\)/g)) out[m[1]] = m[2];
  return out;
}

const isAlertPage = (n) => n.endsWith(".md") && n !== "README.md" && !n.startsWith("emergency-") && !n.startsWith("routine-");

/// EDMA contracts: checked against hre.artifacts (the compiled ABIs).
const EDMA_CONTRACTS = [
  "PoVRegistry", "PoVGate", "OneClaimLedger", "EDSD", "TradeSettlement", "FeeRouter", "BurnReserve",
  "EnergyApplication", "EnergyLedger", "EnergyCertificate", "PoVExporter", "PoVMirror",
  "L1EDSD", "L2EDM", "L1EDMBurnLedger",
];

/// OP Stack contracts (not compiled here). R = answered or simulated by eth_call on the
/// op-contracts v9.0.0 rehearsal chain (1 Dec 2026); S = op-contracts v9.0.0 source only;
/// U = used by script/relay or script/keeper against that chain.
const OP_FUNCTIONS = {
  AnchorStateRegistry: {
    blacklistDisputeGame: "R", updateRetirementTimestamp: "R", setRespectedGameType: "R", isGameBlacklisted: "R",
    isGameProper: "R", isGameRespected: "R", isGameFinalized: "R", isGameClaimValid: "R", isGameRetired: "U",
    disputeGameFinalityDelaySeconds: "R", retirementTimestamp: "R", respectedGameType: "R", paused: "R", setAnchorState: "S",
  },
  SuperchainConfig: { pause: "R", unpause: "S", extend: "S", paused: "R", guardian: "R", pauseExpiry: "R", expiration: "R" },
  OptimismPortal: { paused: "R", guardian: "R", anchorStateRegistry: "R", ethLockbox: "R", proofMaturityDelaySeconds: "R" },
  DisputeGameFactory: { gameCount: "R", gameAtIndex: "R" },
  L1CrossDomainMessenger: { relayMessage: "U", paused: "R", failedMessages: "U", successfulMessages: "U" },
  L2CrossDomainMessenger: { relayMessage: "U", failedMessages: "U" },
  L2StandardBridge: { bridgeERC20: "U", bridgeERC20To: "U", deposits: "U" },
  L1StandardBridge: { bridgeERC20To: "U" },
};

/// Emergency pages that operate OP Stack services and therefore have no Hardhat drill.
const NO_DRILL = ["emergency-wrong-output-proposal.md", "emergency-chain.md"];

describe("META runbooks — names, drills and alert pages", function () {
  const dir = runbooksDir();
  const pages = dir ? fs.readdirSync(dir).filter((n) => n.endsWith(".md")).sort() : [];
  const read = (n) => fs.readFileSync(path.join(dir, n), "utf8");

  it("the runbooks directory is reachable (mount it with --out ops/runbooks)", function () {
    expect(dir, "ops/runbooks not found: run with scripts/docker-hardhat.sh --out ops/runbooks …").to.not.equal(null);
    expect(pages.length).to.be.greaterThan(20);
  });

  it("every Contract.function( named in a runbook exists in the compiled ABI or in the verified OP Stack list", async function () {
    const abis = {};
    for (const name of EDMA_CONTRACTS) {
      const art = await hre.artifacts.readArtifact(name);
      abis[name] = new Set(art.abi.filter((x) => x.type === "function").map((x) => x.name));
    }
    const problems = [];
    let checked = 0;
    for (const page of pages) {
      const text = read(page);
      for (const m of text.matchAll(/(?<![\w.<])([A-Z][A-Za-z0-9_]*)\.([a-zA-Z_][A-Za-z0-9_]*)\(/g)) {
        const [, contract, fn] = m;
        checked++;
        if (abis[contract]) {
          if (!abis[contract].has(fn)) problems.push(`${page}: ${contract}.${fn}( is not in the ABI of ${contract}`);
        } else if (OP_FUNCTIONS[contract]) {
          if (!OP_FUNCTIONS[contract][fn]) problems.push(`${page}: ${contract}.${fn}( is not in the verified OP Stack list`);
        } else {
          problems.push(`${page}: unknown contract name in ${contract}.${fn}(`);
        }
      }
    }
    expect(problems, problems.join("\n")).to.deep.equal([]);
    expect(checked).to.be.greaterThan(150);
  });

  it("every cited drill exists: each quoted title starts an it( title of a cited test/ops file", function () {
    const opsDir = __dirname;
    const titlesOf = (file) => {
      const src = fs.readFileSync(path.join(opsDir, path.basename(file)), "utf8");
      return [...src.matchAll(/\bit\(\s*"((?:[^"\\]|\\.)*)"/g)].map((x) => x[1]);
    };
    const problems = [];
    let cited = 0;
    for (const page of pages) {
      const text = read(page);
      for (const para of text.matchAll(/\*\*Drill:\*\*([\s\S]*?)(?:\n\s*\n|$)/g)) {
        const body = para[1];
        const files = [...body.matchAll(/`(test\/ops\/[\w.-]+\.test\.js)`/g)].map((x) => x[1]);
        // A paragraph that cites no file ("none — …") has nothing to check.
        const quoted = files.length === 0 ? [] : [...body.matchAll(/"([^"]+)"/g)].map((x) => x[1]);
        for (const f of files) {
          if (!fs.existsSync(path.join(opsDir, path.basename(f)))) problems.push(`${page}: cites missing file ${f}`);
        }
        const titles = files.filter((f) => fs.existsSync(path.join(opsDir, path.basename(f)))).flatMap(titlesOf);
        for (const q of quoted) {
          cited++;
          if (!titles.some((t) => t.startsWith(q))) problems.push(`${page}: no drill titled "${q}…" in ${files.join(", ")}`);
        }
      }
    }
    expect(problems, problems.join("\n")).to.deep.equal([]);
    expect(cited).to.be.greaterThan(25);
  });

  it("every emergency procedure cites a drill (except the OP Stack service procedures, which say why not)", function () {
    for (const page of pages.filter((p) => p.startsWith("emergency-"))) {
      const text = read(page);
      expect(text, page).to.match(/\*\*Drill:\*\*/);
      if (NO_DRILL.includes(page)) {
        expect(text, page).to.match(/\*\*Drill:\*\*\s*none/);
      } else {
        expect(text, page).to.match(/\*\*Drill:\*\*\s*`test\/ops\//);
      }
    }
  });

  it("every alert page has meaning, trigger, check, act, verify and escalation, and no stub text", function () {
    const alertPages = pages.filter(isAlertPage);
    expect(alertPages.length, "no alert pages").to.be.greaterThan(30);
    for (const page of alertPages) {
      const text = read(page);
      expect(text.startsWith(`# Alert: ${page.slice(0, -3)}\n`), `${page} must start with "# Alert: ${page.slice(0, -3)}"`).to.equal(true);
      for (const h of ["**Meaning:**", "**Fires when:**", "## Check", "## Act", "## Verify", "## Escalate", "## Do NOT"]) {
        expect(text, `${page} lacks ${h}`).to.include(h);
      }
      expect(text, page).to.not.match(/\b(TODO|TBD|FIXME|stub|lorem)\b/i);
      expect(text.length, page).to.be.greaterThan(900);
    }
  });

  describe("alerts.yml ↔ alert pages", function () {
    const rules = dir ? rulesDir(dir) : null;
    const alerts = rules ? parseAlerts(fs.readFileSync(path.join(rules, "alerts.yml"), "utf8")) : [];
    const thresholds = rules ? parseThresholds(fs.readFileSync(path.join(rules, "thresholds.yml"), "utf8")) : {};
    let told = false;
    beforeEach(function () {
      if (!rules) {
        if (!told) console.log("      (skipped: ops/monitoring is not visible in this container. Mount edma-contracts/ops at /ops,"
          + " or set EDMA_OPS_DIR; ops/test.sh runs the same cross-check through ops/monitoring/check-rules.js)");
        told = true;
        this.skip();
      }
    });

    it("every alert of alerts.yml has <AlertName>.md, stating its `for:` and `severity:` and citing each threshold its expression uses", function () {
      expect(alerts.length, "no alerts parsed").to.be.greaterThan(30);
      const problems = [];
      for (const a of alerts) {
        const page = `${a.name}.md`;
        if (a.runbook !== `ops/runbooks/${page}`) problems.push(`${a.name}: runbook_url is ${a.runbook}`);
        if (!pages.includes(page)) {
          problems.push(`${a.name}: no page ${page}`);
          continue;
        }
        const text = read(page);
        if (!text.includes(`\`for: ${a.for}\``)) problems.push(`${page}: does not state \`for: ${a.for}\` (alerts.yml)`);
        if (!text.includes(`\`severity: ${a.severity}\``)) problems.push(`${page}: does not state \`severity: ${a.severity}\` (alerts.yml)`);
        for (const t of a.thresholds) if (!text.includes(`\`${t}\``)) problems.push(`${page}: does not cite \`${t}\`, which the alert uses`);
      }
      expect(problems, problems.join("\n")).to.deep.equal([]);
    });

    it("every page named like an alert has an alert in alerts.yml", function () {
      const names = new Set(alerts.map((a) => a.name));
      const orphans = pages.filter(isAlertPage).filter((p) => !names.has(p.slice(0, -3)));
      expect(orphans, `pages without an alert: ${orphans.join(", ")}`).to.deep.equal([]);
    });

    it("every edma:threshold:* a runbook cites exists, and a value written as \"(default N\" equals thresholds.yml", function () {
      expect(Object.keys(thresholds).length, "no thresholds parsed").to.be.greaterThan(20);
      const problems = [];
      let checkedValues = 0;
      for (const page of pages) {
        const text = read(page);
        for (const m of text.matchAll(/`(edma:threshold:\w+)`(\s*\(default ([\d.,]+))?/g)) {
          if (!(m[1] in thresholds)) {
            problems.push(`${page}: ${m[1]} is not defined in thresholds.yml`);
          } else if (m[3] !== undefined) {
            checkedValues++;
            if (Number(m[3].replace(/,/g, "")) !== Number(thresholds[m[1]])) {
              problems.push(`${page}: ${m[1]} written as default ${m[3]}, thresholds.yml has ${thresholds[m[1]]}`);
            }
          }
        }
      }
      expect(problems, problems.join("\n")).to.deep.equal([]);
      expect(checkedValues).to.be.greaterThan(10);
    });
  });

  it("the README lists every page in the directory", function () {
    const readme = read("README.md");
    for (const page of pages.filter((p) => p !== "README.md")) {
      expect(readme, `README does not mention ${page}`).to.include(page);
    }
  });
});
