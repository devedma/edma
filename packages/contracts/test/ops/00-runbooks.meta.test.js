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
//   5. every operator-tool command a runbook writes is one the tools accept: each
//      `script/ops/run.sh [wrapper options] <tool> [wrapper options] -- <options>` names a tool of
//      both script/ops/cli.js (TOOLS) and script/ops/run.sh, uses only the wrapper's options
//      before `--`, and only options of that tool after it (also in the short form
//      `<tool> -- <options>`); /out/… and /keys/… paths come with the wrapper's --out / --keys; and
//      on a page that writes such a command, every option standing alone in a code span is an
//      option of some operator tool or of the wrapper. The tool and option lists are read from the
//      code: TOOLS from cli.js, the wrapper's tools and options from run.sh, and whether a tool
//      accepts an option from cli.js's own parser (`main([tool, "--<opt>", "--help"])` prints
//      "unknown option --<opt>" for an option it does not have, and reads nothing).
//
// The runbooks live outside packages/contracts. scripts/docker-hardhat.sh mounts the repository's
// ops/ read-only at /ops (EDMA_OPS_DIR=/ops, EDMA_RUNBOOKS_DIR=/ops/runbooks), so the runbooks and
// ops/monitoring are both visible and every check runs:
//   scripts/docker-hardhat.sh --only "src test script" -- test test/ops/00-runbooks.meta.test.js
// Looked up in this order: $EDMA_OPS_DIR/runbooks, /ops/runbooks, the host checkout
// (../../../../ops), $EDMA_RUNBOOKS_DIR, $EDMA_OUT_DIR and $EDMA_OUT_DIR/runbooks (the old
// `--out ops/runbooks` / `--out ops` forms, still accepted). The rules are looked up the same way
// ($EDMA_OPS_DIR/monitoring, /ops/monitoring, the host checkout, ../monitoring beside the
// runbooks directory); if they are not visible the alert cross-check is skipped with a message
// (ops/test.sh still runs it). If the runbooks are not found the test FAILS.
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

/// The operator tools' interface, read from the code (see 5. above).
const OPS_TOOLS_DIR = path.resolve(__dirname, "../../script/ops");
function opsInterface() {
  const cli = require(path.join(OPS_TOOLS_DIR, "cli.js"));
  const runSh = fs.readFileSync(path.join(OPS_TOOLS_DIR, "run.sh"), "utf8");
  // the wrapper's tool check: `  verify-deployment|pause-all|… ) ;;`
  const caseLine = /^\s*((?:[a-z][\w-]*\|)+[a-z][\w-]*)\)\s*;;/m.exec(runSh);
  const wrapperTools = caseLine ? caseLine[1].split("|") : [];
  // the wrapper's options: the `--name)` labels of its argument loop; one takes a value when its
  // branch (up to the next label, `--)` included) reads "$2"
  const labels = [...runSh.matchAll(/^\s*(--[\w-]*)\)/gm)];
  const wrapperOptions = {};
  labels.forEach((m, i) => {
    if (m[1] === "--") return;
    const body = runSh.slice(m.index + m[0].length, i + 1 < labels.length ? labels[i + 1].index : runSh.length);
    wrapperOptions[m[1].slice(2)] = /"\$2"/.test(body);
  });
  const cache = new Map();
  /// Whether cli.js's parser accepts --<opt> for <tool>.
  async function accepts(tool, opt) {
    const key = `${tool} ${opt}`;
    if (!cache.has(key)) {
      const lines = [];
      await cli.main([tool, `--${opt}`, "--help"], { out: (l = "") => lines.push(String(l)) });
      cache.set(key, !lines.join("\n").includes(`unknown option --${opt}`));
    }
    return cache.get(key);
  }
  return { tools: cli.TOOLS, wrapperTools, wrapperOptions, accepts };
}

/// The commands of a page: every line of a fenced code block (backslash continuations joined,
/// `# comments` removed) and every inline code span of the prose.
function commandsOf(text) {
  const out = [];
  const prose = text.replace(/```[^\n]*\n([\s\S]*?)```/g, (_, body) => {
    for (const line of body.replace(/\\\n/g, " ").split("\n")) {
      const cmd = line.replace(/(^|\s)#.*$/, "").trim();
      if (cmd) out.push(cmd);
    }
    return "\n\n";
  });
  for (const m of prose.matchAll(/`([^`\n]+)`/g)) out.push(m[1].trim());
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

  it("the runbooks directory is reachable (scripts/docker-hardhat.sh mounts ops/ at /ops)", function () {
    expect(dir, "ops/runbooks not found: run with scripts/docker-hardhat.sh (it mounts ops/ at /ops), or set EDMA_OPS_DIR").to.not.equal(null);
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

  it("every operator-tool command and option in a runbook exists in the tools (script/ops/cli.js, script/ops/run.sh)", async function () {
    const ops = opsInterface();
    expect(ops.tools.length, "cli.js TOOLS").to.be.greaterThan(3);
    expect([...ops.wrapperTools].sort(), "the tools of run.sh and cli.js differ").to.deep.equal([...ops.tools].sort());
    expect(Object.keys(ops.wrapperOptions).length, "run.sh options not parsed").to.be.greaterThan(2);
    const isRunSh = (t) => t === "script/ops/run.sh" || t.endsWith("/script/ops/run.sh");
    const problems = [];
    const optionsToCheck = []; // [page, tool, option, command]
    let commands = 0;
    for (const page of pages) {
      const cmds = commandsOf(read(page));
      let pageHasTool = false;
      for (const cmd of cmds) {
        const tokens = cmd.split(/\s+/).filter(Boolean);
        // `script/ops/run.sh` alone names the file, not a command
        const at = tokens.length > 1 ? tokens.findIndex(isRunSh) : -1;
        let tool = null;
        let rest = null; // the tool's own arguments
        const wrapper = new Set();
        if (at >= 0) {
          commands++;
          let i = at + 1;
          for (; i < tokens.length && tokens[i] !== "--"; i++) {
            const t = tokens[i];
            if (t.startsWith("--")) {
              const name = t.slice(2).split("=")[0];
              if (!(name in ops.wrapperOptions)) problems.push(`${page}: \`${cmd}\`: run.sh has no option --${name}`);
              wrapper.add(name);
              if (ops.wrapperOptions[name] && !t.includes("=")) i++;
            } else if (tool === null) {
              tool = t;
            } else {
              problems.push(`${page}: \`${cmd}\`: "${t}" after the tool and before "--" (run.sh refuses it; tool arguments go after --)`);
            }
          }
          if (tool === null) problems.push(`${page}: \`${cmd}\`: no tool after script/ops/run.sh`);
          else if (/^<[^>]*>$/.test(tool)) tool = null; // the generic form `script/ops/run.sh <tool> -- <options>`
          else if (!ops.tools.includes(tool)) problems.push(`${page}: \`${cmd}\`: unknown tool ${tool} (cli.js: ${ops.tools.join(", ")})`);
          rest = tokens.slice(i + 1);
          const args = rest.join(" ");
          if (/(^|[\s=])\/out\//.test(args) && !wrapper.has("out")) problems.push(`${page}: \`${cmd}\`: writes to /out/ without the wrapper's --out <host dir>`);
          if (/(^|[\s=])\/keys\//.test(args) && !wrapper.has("keys")) problems.push(`${page}: \`${cmd}\`: reads /keys/ without the wrapper's --keys <host dir>`);
        } else {
          const j = tokens.findIndex((t) => ops.tools.includes(t));
          if (j >= 0) {
            tool = tokens[j];
            rest = tokens.slice(tokens[j + 1] === "--" ? j + 2 : j + 1);
            if (rest.some((t) => t.startsWith("--"))) commands++;
          }
        }
        if (tool && ops.tools.includes(tool)) {
          pageHasTool = true;
          for (const t of rest || []) {
            if (t.startsWith("--") && t !== "--") optionsToCheck.push([page, tool, t.slice(2).split("=")[0], cmd]);
          }
        }
      }
      // An option standing alone in a code span, on a page that writes operator-tool commands:
      // it must belong to some tool or to the wrapper.
      if (pageHasTool) {
        for (const cmd of cmds.filter((c) => c.startsWith("--"))) {
          for (const t of cmd.split(/\s+/).filter((x) => x.startsWith("--") && x !== "--")) {
            optionsToCheck.push([page, null, t.slice(2).split("=")[0], cmd]);
          }
        }
      }
    }
    let options = 0;
    for (const [page, tool, opt, cmd] of optionsToCheck) {
      options++;
      if (tool) {
        if (!(await ops.accepts(tool, opt))) problems.push(`${page}: \`${cmd}\`: ${tool} has no option --${opt}`);
      } else {
        let ok = opt in ops.wrapperOptions;
        for (const t of ops.tools) if (!ok) ok = await ops.accepts(t, opt);
        if (!ok) problems.push(`${page}: \`${cmd}\`: no operator tool and not script/ops/run.sh has the option --${opt}`);
      }
    }
    expect(problems, problems.join("\n")).to.deep.equal([]);
    expect(commands, "operator-tool commands found in the runbooks").to.be.greaterThan(20);
    expect(options, "operator-tool options found in the runbooks").to.be.greaterThan(40);
  });

  it("the README lists every page in the directory", function () {
    const readme = read("README.md");
    for (const page of pages.filter((p) => p !== "README.md")) {
      expect(readme, `README does not mention ${page}`).to.include(page);
    }
  });
});
