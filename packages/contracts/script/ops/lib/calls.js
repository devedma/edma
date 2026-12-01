// Write paths of the operator tools: a planned call, its dry-run listing, its Safe Transaction
// Builder batch and its sending. Every tool builds a list of calls first and then does exactly
// one of: print them (--dry-run), write them as Safe batches (--safe-batch <file>), send them
// (--send). The calldata printed, written and sent is the same bytes (`call.data`).
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const { same, short, msg, toJson, RefusedError } = require("./core");

/// A planned call. `sender` is the address that must send it (the role holder) and `senderRole`
/// what it is ("guardian", "admin", "application owner", "anyone").
function makeCall(ctx, { chain = "l2", contract, address, fn, args = [], sender, senderRole, note }) {
  const iface = new ethers.Interface(ctx.abis[contract]);
  const fragment = iface.getFunction(fn);
  if (!fragment) throw new Error(`${contract} has no function ${fn}`);
  const data = iface.encodeFunctionData(fragment, args);
  // The arguments as the calldata carries them (decoded back), so the listing is the calldata.
  const decoded = iface.decodeFunctionData(fragment, data);
  return {
    chain, chainId: chain === "l1" ? ctx.l1ChainId : ctx.chainId, contract, to: ethers.getAddress(address),
    function: fragment.format("sighash"), fn: fragment.name,
    args: fragment.inputs.map((input, i) => ({ name: input.name, type: input.type, value: stringify(decoded[i]) })),
    data, sender: sender ? ethers.getAddress(sender) : null, senderRole: senderRole || null, ...(note ? { note } : {}),
  };
}

function stringify(v) {
  if (typeof v === "bigint") return v.toString();
  if (Array.isArray(v)) return v.map(stringify);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, stringify(x)]));
  return v;
}

/// Simulate each call from its sender with eth_call (independently, against the latest state).
async function simulate(ctx, calls) {
  for (const c of calls) {
    const provider = c.chain === "l1" ? ctx.l1 : ctx.l2;
    if (!provider) { c.simulation = "not simulated: no provider for this chain"; continue; }
    if (c.dependsOnEarlier) { c.simulation = "not simulated: depends on an earlier call of this plan"; continue; }
    try {
      await provider.call({ to: c.to, data: c.data, from: c.sender || undefined });
      c.simulation = "ok";
    } catch (e) {
      c.simulation = `would revert: ${decodeRevert(ctx, e)}`;
    }
  }
  return calls;
}

function decodeRevert(ctx, e) {
  const data = e?.data || e?.error?.data || e?.info?.error?.data;
  if (typeof data === "string" && data.length >= 10) {
    for (const abi of Object.values(ctx.abis)) {
      try {
        const err = new ethers.Interface(abi).parseError(data);
        if (err) return `${err.name}(${err.args.map(String).join(", ")})`;
      } catch (_) { /* next */ }
    }
    return data.slice(0, 10);
  }
  return msg(e);
}

/// The human listing of a plan, exactly what --dry-run prints.
function renderCalls(calls, out) {
  calls.forEach((c, i) => {
    const args = c.args.map((a) => `${a.name || a.type}=${Array.isArray(a.value) ? `[${a.value.join(", ")}]` : a.value}`).join(", ");
    out(`  [${i + 1}] ${c.chain.toUpperCase()} (chain ${c.chainId})  ${c.contract}.${c.fn}(${args})`);
    out(`       target   ${c.to}`);
    out(`       function ${c.function}`);
    out(`       calldata ${c.data}`);
    out(`       sender   ${c.senderRole || "?"}${c.sender ? ` ${c.sender}` : ""}${c.simulation ? `   simulate: ${c.simulation}` : ""}`);
    if (c.note) out(`       note     ${c.note}`);
  });
}

/// Group calls by (chain, sender), keeping the plan order inside each group.
function groupBySender(calls) {
  const groups = [];
  for (const c of calls) {
    let g = groups.find((x) => x.chain === c.chain && same(x.sender, c.sender));
    if (!g) {
      g = { chain: c.chain, chainId: c.chainId, sender: c.sender, senderRole: c.senderRole, calls: [] };
      groups.push(g);
    }
    g.calls.push(c);
  }
  return groups;
}

/// One Safe Transaction Builder batch (the JSON its "Load" accepts): `data` carries the calldata;
/// `contractMethod` is null so the builder takes the bytes as they are. The readable listing is in
/// meta.description.
function safeBatchJson({ name, chainId, safe, calls, createdAt = Date.now() }) {
  return {
    version: "1.0",
    chainId: String(chainId),
    createdAt,
    meta: {
      name,
      description: [
        "Prepared by edma-contracts/packages/contracts/script/ops. Review every call before signing.",
        ...calls.map((c, i) => `${i + 1}. ${c.contract}.${c.fn}(${c.args.map((a) => (Array.isArray(a.value) ? `[${a.value.join(",")}]` : a.value)).join(", ")}) → ${c.to}`),
      ].join("\n"),
      txBuilderVersion: "1.16.5",
      createdFromSafeAddress: safe || "",
      createdFromOwnerAddress: "",
    },
    transactions: calls.map((c) => ({ to: c.to, value: "0", data: c.data, contractMethod: null, contractInputsValues: null })),
  };
}

/// Write one Safe batch per (chain, sender) group. One group → `file`; several → `file` with
/// `.<chain>-<sender>` before the extension. Returns [{ file, group }].
function writeSafeBatches(file, calls, name) {
  const groups = groupBySender(calls);
  const ext = path.extname(file) || ".json";
  const base = file.slice(0, file.length - path.extname(file).length);
  const written = [];
  for (const g of groups) {
    const target = groups.length === 1 ? file : `${base}.${g.chain}-${(g.sender || "anyone").toLowerCase()}${ext}`;
    fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
    fs.writeFileSync(target, toJson(safeBatchJson({ name, chainId: g.chainId, safe: g.sender, calls: g.calls })) + "\n");
    written.push({ file: target, chain: g.chain, chainId: g.chainId, sender: g.sender, senderRole: g.senderRole, count: g.calls.length });
  }
  return written;
}

/// Decode a Safe batch back into calls with the given ABIs: [{ to, contract, fn, args }].
/// `contractsByAddress`: address (lowercase) → contract name.
function decodeSafeBatch(json, abis, contractsByAddress) {
  return json.transactions.map((t) => {
    const name = contractsByAddress[t.to.toLowerCase()];
    if (!name) throw new Error(`unknown target ${t.to}`);
    const parsed = new ethers.Interface(abis[name]).parseTransaction({ data: t.data, value: BigInt(t.value || 0) });
    if (!parsed) throw new Error(`calldata of ${t.to} does not decode as ${name}`);
    return { to: ethers.getAddress(t.to), contract: name, fn: parsed.name, args: stringify([...parsed.args]) };
  });
}

/// Send `calls` with `signer`. Each call must name the signer's address as its sender (a role the
/// key does not hold is refused here, before anything is sent). mode "pipeline": consecutive
/// nonces, all sent before any receipt is awaited (the runbook's "back to back"); mode
/// "sequential": each receipt is awaited before the next call is sent.
async function sendCalls(calls, signer, { mode = "sequential", out = () => {} } = {}) {
  if (calls.length === 0) return [];
  const from = await signer.getAddress();
  const wrong = calls.filter((c) => c.sender && !same(c.sender, from));
  if (wrong.length) {
    throw new RefusedError(
      `the key ${from} is not the sender of ${wrong.length} call(s): ${wrong.map((c) => `${c.contract}.${c.fn} needs ${c.senderRole} ${c.sender}`).join("; ")}`
    );
  }
  let nonce = await signer.getNonce("pending");
  const results = [];
  const pending = [];
  for (const c of calls) {
    const r = { call: c, hash: null, status: null, error: null };
    results.push(r);
    try {
      const tx = await signer.sendTransaction({ to: c.to, data: c.data, nonce: nonce++ });
      r.hash = tx.hash;
      r.sentData = tx.data;
      r.sentTo = tx.to;
      out(`     sent ${c.contract}.${c.fn} → ${tx.hash}`);
      if (mode === "sequential") {
        const rec = await tx.wait();
        r.status = rec.status === 1 ? "ok" : "reverted";
        r.block = rec.blockNumber;
      } else {
        pending.push([r, tx]);
      }
    } catch (e) {
      r.error = msg(e);
      r.status = "failed";
      out(`     FAILED ${c.contract}.${c.fn}: ${r.error}`);
      nonce--; // the nonce was not used
      if (mode === "sequential") break;
    }
  }
  for (const [r, tx] of pending) {
    try {
      const rec = await tx.wait();
      r.status = rec.status === 1 ? "ok" : "reverted";
      r.block = rec.blockNumber;
    } catch (e) {
      r.status = "failed";
      r.error = msg(e);
    }
  }
  return results;
}

/// A signer from the environment, never from a command line: a private key in the variable named
/// by `keyEnv`, or an encrypted JSON keystore file whose password is in EDMA_OPS_KEYSTORE_PASSWORD.
async function signerFromEnv(provider, { keyEnv, keystore }) {
  if (keystore) {
    const password = process.env.EDMA_OPS_KEYSTORE_PASSWORD;
    if (password === undefined) throw new RefusedError("--keystore needs EDMA_OPS_KEYSTORE_PASSWORD in the environment");
    const w = await ethers.Wallet.fromEncryptedJson(fs.readFileSync(keystore, "utf8"), password);
    return w.connect(provider);
  }
  const key = keyEnv ? process.env[keyEnv] : undefined;
  if (!key) return null;
  return new ethers.Wallet(key.trim(), provider);
}

module.exports = {
  makeCall, simulate, renderCalls, groupBySender, safeBatchJson, writeSafeBatches, decodeSafeBatch, sendCalls, signerFromEnv, stringify,
};
