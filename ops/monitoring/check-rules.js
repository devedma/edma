#!/usr/bin/env node
"use strict";
// Consistency checks that promtool cannot do (run by ops/test.sh in a node container):
//  - every alert has severity critical|warning and runbook_url ops/runbooks/<alertname>.md, that
//    file exists, and every alert-named page in ops/runbooks/ has its alert
//  - every edma:threshold:* an alert uses is defined in thresholds.yml
//  - every edma_* metric used in alerts and dashboards is produced by the chain exporter, every
//    edma_keeper_* metric by the keeper (packages/contracts/script/keeper/lib.js)
// Prints the alert list (name, severity) on success. `--list` prints only the runbook file names.
const fs = require("fs");
const path = require("path");

const here = __dirname;
const read = (p) => fs.readFileSync(path.join(here, p), "utf8");
const alerts = read("prometheus/rules/alerts.yml");
const thresholds = read("prometheus/rules/thresholds.yml");
const exporterSrc = fs.readdirSync(path.join(here, "chain-exporter/src")).map((f) => read(`chain-exporter/src/${f}`)).join("\n");
const keeperLib = path.join(here, "../../packages/contracts/script/keeper/lib.js");
const keeperSrc = fs.existsSync(keeperLib) ? fs.readFileSync(keeperLib, "utf8") : null;
const dashboards = fs.readdirSync(path.join(here, "grafana/dashboards")).map((f) => read(`grafana/dashboards/${f}`)).join("\n");

const errors = [];
const blocks = alerts.split(/\n\s+- alert: /).slice(1);
const list = [];
for (const b of blocks) {
  const name = b.split("\n")[0].trim();
  const sev = /severity: (\w+)/.exec(b);
  const rb = /runbook_url: (\S+)/.exec(b);
  if (!sev || !["critical", "warning"].includes(sev[1])) errors.push(`${name}: severity missing or not critical|warning`);
  if (!rb || rb[1] !== `ops/runbooks/${name}.md`) errors.push(`${name}: runbook_url must be ops/runbooks/${name}.md (is ${rb && rb[1]})`);
  if (!/summary: /.test(b) || !/description: /.test(b)) errors.push(`${name}: summary and description required`);
  list.push([name, sev && sev[1]]);
}
const names = list.map(([n]) => n);
if (new Set(names).size !== names.length) errors.push("duplicate alert names");

// Runbook pages, both directions: every runbook_url names a file that exists in ops/runbooks/
// (runbook_url is repository-relative: ops/runbooks/<alertname>.md), and every page there that is
// not README.md, emergency-*.md or routine-*.md belongs to an alert of alerts.yml.
const runbooks = path.join(here, "../runbooks");
if (!fs.existsSync(runbooks)) {
  errors.push(`runbooks directory not found at ${runbooks}: cannot check that runbook_url targets exist`);
} else {
  for (const b of blocks) {
    const name = b.split("\n")[0].trim();
    const rb = /runbook_url: (\S+)/.exec(b);
    if (rb && rb[1].startsWith("ops/runbooks/") && !fs.existsSync(path.join(here, "..", rb[1].slice("ops/".length)))) {
      errors.push(`${name}: runbook_url ${rb[1]} does not exist`);
    }
  }
  const known = new Set(names);
  for (const f of fs.readdirSync(runbooks).filter((f) => f.endsWith(".md"))) {
    if (f === "README.md" || f.startsWith("emergency-") || f.startsWith("routine-")) continue;
    if (!known.has(f.slice(0, -3))) errors.push(`ops/runbooks/${f} is named like an alert page but alerts.yml has no alert ${f.slice(0, -3)}`);
  }
}

const defined = new Set([...thresholds.matchAll(/record: (edma:threshold:\w+)/g)].map((m) => m[1]));
for (const m of alerts.matchAll(/edma:threshold:\w+/g)) if (!defined.has(m[0])) errors.push(`undefined threshold ${m[0]}`);

const produced = new Set([...exporterSrc.matchAll(/"(edma_[a-z0-9_]+)"/g)].map((m) => m[1]));
const keeperProduced = keeperSrc ? new Set([...keeperSrc.matchAll(/"(edma_keeper_[a-z0-9_]+)"/g)].map((m) => m[1])) : null;
const used = new Set([...(alerts + dashboards).matchAll(/\b(edma_[a-z0-9_]*[a-z0-9])\b/g)].map((m) => m[1]));
for (const m of used) {
  if (m.startsWith("edma_keeper_")) {
    if (keeperProduced && !keeperProduced.has(m)) errors.push(`metric ${m} is not produced by the keeper`);
  } else if (!produced.has(m)) errors.push(`metric ${m} is not produced by the chain exporter`);
}

if (errors.length) {
  for (const e of errors) console.error("FAIL " + e);
  process.exit(1);
}
if (process.argv.includes("--list")) {
  for (const [n] of list) console.log(`ops/runbooks/${n}.md`);
} else {
  console.log(`alert rules consistent: ${list.length} alerts, each with its runbook page (${list.filter((x) => x[1] === "critical").length} critical, ${list.filter((x) => x[1] === "warning").length} warning), ${defined.size} thresholds, ${used.size} edma metrics used, all produced${keeperProduced ? "" : " (keeper source not found: keeper metrics not checked)"}`);
}
