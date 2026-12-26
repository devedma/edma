// Rules of test/naming/public-name.test.js (kept apart so the scan can also be run with plain
// node: `node test/naming/public-name.rules.js <repo root>` prints every finding).
//
// The settlement token's PUBLIC name is "USD Verified", symbol "USDvf"; on Ethereum "USD Verified
// (bridged)", symbol "USDvf" (spec §14, decided 2 Dec 2026). "EDSD" stays the INTERNAL name: the
// contract, its interface, function/event/variable names, deployment keys, env variables, metric
// names. This scan fails when "EDSD" is DISPLAYED as the token's name on a human-facing surface.
//
// THE RULE
//   A. Forbidden everywhere on a scanned surface, code spans, code fences and comments included
//      (none of these is ever an identifier):
//        - "EDMA Settlement Dollar", "Bridged EDSD", the word "bEDSD";
//        - an amount followed by EDSD: a number not glued to a preceding letter (so the "1" of
//          `L1EDSD` is not one), optional decimals/thousands separators and k/M suffix, then
//          EDSD as a word — "1,000 EDSD", "250.00 EDSD", "10k EDSD";
//        - in a JS/TS template literal, an interpolation followed by the word EDSD
//          ("${fmt(x)} EDSD").
//   B. In prose and displayed strings, the word "EDSD" is forbidden unless it is an identifier.
//      "Prose" is: Markdown outside code spans (`…`) and code fences (``` … ```); the string
//      literals of scripts/tools (template literals without their ${…} parts); doc comments
//      (/** … */) of the SDK; non-comment lines of shell scripts; every string value of the
//      Grafana dashboards except PromQL (`expr`); the annotations/labels of the alert rules.
//      The word "EDSD" (case-sensitive, not part of a longer word: `L1EDSD`, `IEDSD`,
//      `EDSD_ADDRESS`, `BURN_MAX_BUYBACK_EDSD`, lower-case `edsd…` members never match) is an
//      identifier, and allowed, when:
//        1. it is preceded by "." "/" "-" "$" "#" or "@" (`contracts.EDSD`, `c.EDSD`, a path);
//        2. it is followed by "." and a letter, "(" or "[" (`EDSD.sol`, `EDSD.requestRedemption`,
//           `EDSD(admin, delay)`), or by "_" (excluded by the word rule anyway);
//        3. the word "contract" (or "contracts") directly precedes or follows it ("the EDSD
//           contract", "contract EDSD", "EDSD contract's");
//        3b. it is an argument of a call with several arguments: "(EDSD," or ", EDSD)"
//           (`deposits(EDSD, L1EDSD)` written without backticks);
//        4. the whole string literal is identifier-like (letters, digits, `_ . : / -` only, e.g.
//           getContractFactory("EDSD"), ["EDSD", "FeeRouter"]) — except when it is assigned to a
//           display field: `symbol`, `unit`, `ticker`, `currency`, `SYMBOL`, `UNIT`, `label`,
//           `legend`, `suffix` (so `symbol: "EDSD"` is caught); in a shell script, likewise a
//           variable assigned a quoted list of identifiers (EDMA_CONTRACTS="PoVGate EDSD …").
//      Everything else ("pays 250 EDSD", "EDSD is minted", "free EDSD", "EDSD (L2)") is a finding.
//   Not scanned: Solidity sources (NatSpec keeps EDSD as the contract name; titles were changed by
//   hand), tests, legacy/, review-poc/, generated verification bundles, deployment JSON files.
const fs = require("fs");
const path = require("path");

const ALWAYS = [
  { re: /EDMA Settlement Dollar/g, why: "old public name" },
  { re: /Bridged EDSD/g, why: "old bridged name" },
  { re: /\bbEDSD\b/g, why: "old bridged symbol" },
  { re: /(?<![A-Za-z_\d])\d(?:[\d,_']*\d)?(?:\.\d+)?\s?(?:k|K|M|m|bn)?\s+EDSD\b|(?<![A-Za-z_\d])\d(?:[\d,]*\d)?(?:\.\d+)?EDSD\b/g, why: "amount in EDSD" },
];
const TEMPLATE_AMOUNT = /\}\s*EDSD\b/g;
const DISPLAY_KEY = /(?:symbol|unit|ticker|currency|SYMBOL|UNIT|label|legend|suffix|Symbol|Unit)\s*["']?\s*[:=]\s*$/;
const WORD = /EDSD/g;

function isIdentifierUse(text, i) {
  const before = text[i - 1] || "";
  const after = text.slice(i + 4, i + 6);
  if (/[A-Za-z0-9_]/.test(before)) return true; // part of a longer word (L1EDSD, IEDSD, bEDSD is rule A)
  if (/[A-Za-z0-9_]/.test(after[0] || "")) return true; // EDSD_ADDRESS, EDSDs? (no: "EDSDs" is a word → identifier-ish, rare)
  if (/[./$#@-]/.test(before)) return true;
  if (/^\.[A-Za-z]/.test(after) || after[0] === "(" || after[0] === "[") return true;
  if (/\bcontracts?\s+$/.test(text.slice(Math.max(0, i - 12), i))) return true;
  if (/^\s+contract/.test(text.slice(i + 4, i + 14))) return true;
  // an argument of a call with several arguments: deposits(EDSD, L1EDSD), f(x, EDSD)
  if (before === "(" && after[0] === ",") return true;
  if (/,\s$/.test(text.slice(Math.max(0, i - 2), i)) && after[0] === ")") return true;
  return false;
}

function lineOf(text, index) {
  return text.slice(0, index).split("\n").length;
}

/// Findings of rule B in one prose segment. `offset` maps back to the file.
function proseFindings(seg, offset, full, out, file) {
  WORD.lastIndex = 0;
  let m;
  while ((m = WORD.exec(seg))) {
    if (!isIdentifierUse(seg, m.index)) {
      out.push({ file, line: lineOf(full, offset + m.index), rule: "B", text: context(seg, m.index) });
    }
  }
}

function context(s, i) {
  return s.slice(Math.max(0, i - 40), i + 44).replace(/\s+/g, " ").trim();
}

function alwaysFindings(text, file, out, extra = []) {
  for (const { re, why } of [...ALWAYS, ...extra]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) out.push({ file, line: lineOf(text, m.index), rule: `A (${why})`, text: context(text, m.index) });
  }
}

// ── Markdown ──────────────────────────────────────────────────────────────────────────────────
/// Replace code fences and code spans by spaces (same length, so offsets keep working).
function blankCode(md) {
  let s = md.replace(/^([ \t]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1\2[^\n]*$/gm, (b) => b.replace(/[^\n]/g, " "));
  s = s.replace(/(`+)[^`\n]*?\1/g, (b) => " ".repeat(b.length));
  // HTML <code>…</code> as well
  s = s.replace(/<code>[\s\S]*?<\/code>/g, (b) => b.replace(/[^\n]/g, " "));
  return s;
}
function scanMarkdown(text, file, out) {
  alwaysFindings(text, file, out);
  proseFindings(blankCode(text), 0, text, out, file);
}

// ── JS / TS ───────────────────────────────────────────────────────────────────────────────────
/// Walks a JS/TS source and yields string literals and comments with their offsets. A small
/// tokenizer, good enough for this repository: regex literals are recognised after the usual
/// preceding tokens.
function* jsTokens(src) {
  let i = 0;
  const n = src.length;
  let prevSignificant = "";
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === "/" && d === "/") {
      const j = src.indexOf("\n", i);
      const end = j < 0 ? n : j;
      yield { kind: "line-comment", start: i, end, text: src.slice(i, end) };
      i = end;
      continue;
    }
    if (c === "/" && d === "*") {
      const j = src.indexOf("*/", i + 2);
      const end = j < 0 ? n : j + 2;
      yield { kind: src[i + 2] === "*" ? "doc-comment" : "block-comment", start: i, end, text: src.slice(i, end) };
      i = end;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && src[j] !== c && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
      yield { kind: "string", start: i, end: j + 1, text: src.slice(i + 1, j) };
      i = j + 1;
      prevSignificant = "s";
      continue;
    }
    if (c === "`") {
      // template literal; ${…} parts are blanked (nested braces counted, nested strings skipped)
      let j = i + 1;
      let body = "";
      while (j < n && src[j] !== "`") {
        if (src[j] === "\\") { body += src[j] + (src[j + 1] || ""); j += 2; continue; }
        if (src[j] === "$" && src[j + 1] === "{") {
          let depth = 1;
          let k = j + 2;
          while (k < n && depth > 0) {
            const ch = src[k];
            if (ch === "{") depth++;
            else if (ch === "}") depth--;
            else if (ch === '"' || ch === "'" || ch === "`") {
              const q = ch; k++;
              while (k < n && src[k] !== q) k += src[k] === "\\" ? 2 : 1;
            }
            k++;
          }
          body += " ".repeat(k - j - 1) + "}"; // keep a "}" so TEMPLATE_AMOUNT sees "${…} EDSD"
          j = k;
          continue;
        }
        body += src[j];
        j++;
      }
      yield { kind: "template", start: i, end: j + 1, text: body };
      i = j + 1;
      prevSignificant = "s";
      continue;
    }
    if (c === "/" && /^$|[(,=:[!&|?{};+\-*%<>~^]$/.test(prevSignificant)) {
      // regex literal
      let j = i + 1;
      let inClass = false;
      while (j < n && src[j] !== "\n") {
        if (src[j] === "\\") { j += 2; continue; }
        if (src[j] === "[") inClass = true;
        else if (src[j] === "]") inClass = false;
        else if (src[j] === "/" && !inClass) break;
        j++;
      }
      i = j + 1;
      while (/[a-z]/.test(src[i] || "")) i++;
      prevSignificant = "r";
      continue;
    }
    if (!/\s/.test(c)) {
      if (/[A-Za-z0-9_$]/.test(c)) {
        let j = i;
        while (j < n && /[A-Za-z0-9_$]/.test(src[j])) j++;
        const word = src.slice(i, j);
        prevSignificant = /^(return|typeof|case|in|of|new|throw|else|do|void|delete|await|yield)$/.test(word) ? "(" : "w";
        i = j;
        continue;
      }
      prevSignificant = c;
    }
    i++;
  }
}

function scanJs(src, file, out, { docComments = false } = {}) {
  alwaysFindings(src, file, out);
  for (const t of jsTokens(src)) {
    if (t.kind === "string" || t.kind === "template") {
      if (t.kind === "template") {
        TEMPLATE_AMOUNT.lastIndex = 0;
        let m;
        while ((m = TEMPLATE_AMOUNT.exec(t.text))) out.push({ file, line: lineOf(src, t.start), rule: "A (amount in EDSD)", text: context(t.text, m.index) });
      }
      if (/^[A-Za-z0-9_.:/\-]*$/.test(t.text)) {
        if (t.text === "EDSD" && DISPLAY_KEY.test(src.slice(Math.max(0, t.start - 40), t.start))) {
          out.push({ file, line: lineOf(src, t.start), rule: "B (EDSD as a display value)", text: context(src, t.start) });
        }
        continue; // identifier-like literal (rule B.4)
      }
      proseFindings(t.text, t.start + 1, src, out, file);
    } else if (t.kind === "doc-comment" && docComments) {
      proseFindings(blankCode(t.text), t.start, src, out, file);
    }
  }
}

// ── shell ─────────────────────────────────────────────────────────────────────────────────────
function scanShell(src, file, out) {
  alwaysFindings(src, file, out);
  let offset = 0;
  for (const line of src.split("\n")) {
    let code = /^\s*#/.test(line) ? "" : line.replace(/\s#\s.*$/, "");
    // a variable assigned a list of identifiers (EDMA_CONTRACTS="PoVGate EDSD FeeRouter") is data
    code = code.replace(/^(\s*(?:export\s+|local\s+)?[A-Za-z_][A-Za-z0-9_]*=)"[A-Za-z0-9_ ]*"/, (b, head) => head + " ".repeat(b.length - head.length));
    // drop $VAR / ${VAR} references (identifiers)
    const shown = code.replace(/\$\{?[A-Za-z_][A-Za-z0-9_]*\}?/g, (b) => " ".repeat(b.length));
    proseFindings(blankCode(shown), offset, src, out, file);
    offset += line.length + 1;
  }
}

// ── Grafana dashboards, alert rules ───────────────────────────────────────────────────────────
function scanDashboard(src, file, out) {
  alwaysFindings(src, file, out);
  const walk = (v, key) => {
    if (typeof v === "string") {
      if (key === "expr" || key === "query" || key === "uid") return;
      proseFindings(v, 0, v, out, file);
    } else if (Array.isArray(v)) v.forEach((x) => walk(x, key));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  const before = out.length;
  walk(JSON.parse(src));
  for (let i = before; i < out.length; i++) out[i].line = "json";
}
function scanAlertRules(src, file, out) {
  alwaysFindings(src, file, out);
  let offset = 0;
  for (const line of src.split("\n")) {
    const isExpr = /^\s*(-\s*)?expr\s*:/.test(line) || /^\s*#/.test(line);
    if (!isExpr) proseFindings(blankCode(line), offset, src, out, file);
    offset += line.length + 1;
  }
}

// ── which files ───────────────────────────────────────────────────────────────────────────────
function walkFiles(dir, accept, skipDirs = []) {
  const res = [];
  if (!fs.existsSync(dir)) return res;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (["node_modules", ".git", "dist", "artifacts", "cache", "out", "coverage"].includes(e.name) || skipDirs.includes(e.name)) continue;
      res.push(...walkFiles(p, accept, skipDirs));
    } else if (accept(e.name, p)) res.push(p);
  }
  return res;
}

/// The surfaces, as [kind, absolute path] pairs, under the repository root `root`.
function surfaces(root) {
  const R = (...p) => path.join(root, ...p);
  const md = (n) => n.endsWith(".md");
  const js = (n) => /\.(js|mjs|cjs)$/.test(n);
  const list = [];
  const add = (kind, files) => files.forEach((f) => list.push([kind, f]));
  // Markdown: docs, READMEs, runbooks, monitoring, explorer, testnet, SDK README
  add("md", walkFiles(R("docs"), md));
  add("md", [R("README.md"), R("devnet", "README.md"), R("packages", "sdk", "README.md")].filter((f) => fs.existsSync(f)));
  add("md", walkFiles(R("packages", "contracts", "script"), md));
  add("md", walkFiles(R("ops"), md));
  add("md", walkFiles(R("testnet"), md));
  // Scripts and tools (string literals)
  add("js", walkFiles(R("packages", "contracts", "script"), js));
  add("js", walkFiles(R("ops", "monitoring", "chain-exporter", "src"), js));
  add("js", walkFiles(R("ops", "monitoring"), (n, p) => js(n) && !p.includes(`${path.sep}test${path.sep}`) && !p.includes("chain-exporter")));
  add("js", walkFiles(R("ops", "explorer", "scripts"), js));
  add("js", walkFiles(R("testnet"), (n, p) => js(n) && !p.includes(`${path.sep}test${path.sep}`)));
  add("js", walkFiles(R("packages", "dashboard", "src"), (n) => /\.(js|jsx)$/.test(n)));
  // SDK sources: string literals AND doc comments (shown in IDEs)
  add("ts-doc", walkFiles(R("packages", "sdk", "src"), (n) => /\.ts$/.test(n)));
  // Shell scripts
  add("sh", walkFiles(R("packages", "contracts", "script"), (n) => n.endsWith(".sh")));
  add("sh", walkFiles(R("testnet"), (n, p) => n.endsWith(".sh") && !p.includes(`${path.sep}test${path.sep}`)));
  add("sh", walkFiles(R("devnet"), (n) => n.endsWith(".sh")));
  add("sh", walkFiles(R("ops"), (n, p) => n.endsWith(".sh") && !p.includes(`${path.sep}test${path.sep}`)));
  // Dashboards and alert rules
  add("dashboard", walkFiles(R("ops", "monitoring", "grafana", "dashboards"), (n) => n.endsWith(".json")));
  add("alerts", walkFiles(R("ops", "monitoring", "prometheus", "rules"), (n) => /\.ya?ml$/.test(n)));
  return list;
}

function scanFile(kind, file, root) {
  const out = [];
  const src = fs.readFileSync(file, "utf8");
  const rel = path.relative(root, file);
  if (kind === "md") scanMarkdown(src, rel, out);
  else if (kind === "js") scanJs(src, rel, out);
  else if (kind === "ts-doc") scanJs(src, rel, out, { docComments: true });
  else if (kind === "sh") scanShell(src, rel, out);
  else if (kind === "dashboard") scanDashboard(src, rel, out);
  else if (kind === "alerts") scanAlertRules(src, rel, out);
  return out;
}

function scanAll(root) {
  const findings = [];
  const files = surfaces(root);
  for (const [kind, file] of files) findings.push(...scanFile(kind, file, root));
  return { files, findings };
}

/// The repository root: $EDMA_REPO_DIR (scripts/docker-hardhat.sh mounts the checkout read-only
/// at /repo), else the host checkout four levels up from this file.
function repoRoot() {
  const candidates = [process.env.EDMA_REPO_DIR, "/repo", path.resolve(__dirname, "../../../..")].filter(Boolean);
  return candidates.find((d) => fs.existsSync(path.join(d, "docs")) && fs.existsSync(path.join(d, "ops"))) || null;
}

module.exports = { jsTokens, scanAll, scanFile, scanMarkdown, scanJs, scanShell, scanDashboard, scanAlertRules, surfaces, repoRoot, isIdentifierUse };

if (require.main === module) {
  const root = process.argv[2] || repoRoot();
  const { files, findings } = scanAll(root);
  for (const f of findings) console.log(`${f.file}:${f.line}  [${f.rule}]  ${f.text}`);
  console.error(`${files.length} files scanned, ${findings.length} findings`);
}
