"use strict";
// A minimal Prometheus text-format (0.0.4) builder. No dependency.

function escapeLabel(v) {
  return String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

class Snapshot {
  constructor() {
    this.families = new Map(); // name -> { help, type, samples: [[labels, value]] }
  }

  /// Adds one sample. A null, undefined or non-finite value is dropped (the series is absent,
  /// which is what an alert on a missing reading should see, not a fake zero).
  add(name, help, type, labels, value) {
    if (value === null || value === undefined) return;
    const n = typeof value === "bigint" ? Number(value) : Number(value);
    if (!Number.isFinite(n)) return;
    let f = this.families.get(name);
    if (!f) {
      f = { help, type, samples: [] };
      this.families.set(name, f);
    }
    f.samples.push([labels || {}, n]);
  }

  gauge(name, help, labels, value) {
    this.add(name, help, "gauge", labels, value);
  }

  counter(name, help, labels, value) {
    this.add(name, help, "counter", labels, value);
  }

  /// The value of one sample (tests and internal cross-checks).
  get(name, labels = {}) {
    const f = this.families.get(name);
    if (!f) return undefined;
    const want = Object.entries(labels);
    const s = f.samples.find(([l]) => want.every(([k, v]) => String(l[k]) === String(v)));
    return s ? s[1] : undefined;
  }

  render() {
    const out = [];
    for (const [name, f] of this.families) {
      out.push(`# HELP ${name} ${f.help}`, `# TYPE ${name} ${f.type}`);
      for (const [labels, value] of f.samples) {
        const keys = Object.keys(labels);
        const l = keys.length ? "{" + keys.map((k) => `${k}="${escapeLabel(labels[k])}"`).join(",") + "}" : "";
        out.push(`${name}${l} ${value}`);
      }
    }
    return out.join("\n") + "\n";
  }
}

module.exports = { Snapshot, escapeLabel };
