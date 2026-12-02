// Safe Transaction Builder batch files, offline: build one, compute its `meta.checksum`, validate
// one against what the app's importer requires, and turn one into the transactions the app hands
// to the Safe (and the MultiSendCallOnly call the Safe interface makes of them).
//
// Implemented from the open-source app, read 2 Dec 2026: github.com/safe-global/safe-react-apps,
// commit 118f25df89f781631386e6b279d812dfc837204a, apps/tx-builder (package version 1.19.0):
//   src/lib/checksum.ts         serializeJSONObject (keys sorted, `undefined` → null) of the file with
//                               meta.name = null and WITHOUT meta.checksum, hashed by
//                               web3.utils.sha3 = keccak256 of the UTF-8 string. validateChecksum
//                               on import: a missing or different checksum shows "This batch
//                               contains some changed properties since you saved or downloaded it".
//   src/lib/storage.ts          importFile: JSON.parse; a single batch = an object with `meta` and
//                               `transactions` (anything else is taken as a library export { data }).
//   src/store/transactionLibraryContext.tsx
//                               validateTransactionsInBatch: every `value` a string, no number in
//                               contractInputsValues ("Make sure all numbers are encoded as strings");
//                               convertToProposedTransactions: when `data` is set it is used as is
//                               (raw = { to, value, data }, `to` NOT re-checksummed); otherwise
//                               contractMethod + contractInputsValues are encoded.
//   src/pages/CreateTransactions.tsx
//                               `batchFile.chainId !== chainInfo.chainId` (a STRING compare) opens
//                               "This batch is from another Chain".
//   src/store/transactionsContext.tsx
//                               submit = sdk.txs.send({ txs: raw[] }): the Safe interface turns more
//                               than one into MultiSendCallOnly.multiSend (DELEGATECALL).
// Nothing here talks to a network.
const { ethers } = require("ethers");

const TX_BUILDER_VERSION = "1.19.0"; // the app version this format was checked against
const SOURCE = "safe-global/safe-react-apps@118f25df89f781631386e6b279d812dfc837204a apps/tx-builder";

// --- checksum (src/lib/checksum.ts, byte for byte) -------------------------------------------
const stringifyReplacer = (_, value) => (value === undefined ? null : value);

function serializeJSONObject(json) {
  if (Array.isArray(json)) return `[${json.map((el) => serializeJSONObject(el)).join(",")}]`;
  if (typeof json === "object" && json !== null) {
    const keys = Object.keys(json).sort();
    let acc = `{${JSON.stringify(keys, stringifyReplacer)}`;
    for (let i = 0; i < keys.length; i++) acc += `${serializeJSONObject(json[keys[i]])},`;
    return `${acc}}`;
  }
  return `${JSON.stringify(json, stringifyReplacer)}`;
}

/// calculateChecksum of the app: the file as given (whatever meta.checksum it carries), meta.name null.
function calculateChecksum(batchFile) {
  const serialized = serializeJSONObject({ ...batchFile, meta: { ...batchFile.meta, name: null } });
  const h = ethers.keccak256(ethers.toUtf8Bytes(serialized));
  // web3.utils.sha3 returns null for the hash of the empty input; a serialized object is never empty.
  return h;
}

/// The checksum the importer expects in meta.checksum (validateChecksum: computed without it).
function expectedChecksum(batchFile) {
  const meta = { ...batchFile.meta };
  delete meta.checksum;
  return calculateChecksum({ ...batchFile, meta });
}

/// addChecksum of the app, applied to a file without a checksum: the file with meta.checksum set.
function withChecksum(batchFile) {
  const meta = { ...batchFile.meta };
  delete meta.checksum;
  const bare = { ...batchFile, meta };
  return { ...bare, meta: { ...meta, checksum: calculateChecksum(bare) } };
}

// --- building ----------------------------------------------------------------------------------
/// A batch file in the exact shape the app writes (createBatchFile), plus its checksum.
/// calls: [{ to, value?, data }]. `to` is checksummed here; `value` becomes a decimal string.
function buildBatchFile({ name, description = "", chainId, safe, owner = "", calls, createdAt = Date.now() }) {
  if (!name) throw new Error("a batch needs a name");
  if (!Array.isArray(calls) || calls.length === 0) throw new Error("a batch needs at least one call");
  return withChecksum({
    version: "1.0",
    chainId: String(BigInt(chainId)),
    createdAt: Number(createdAt),
    meta: {
      name,
      description,
      txBuilderVersion: TX_BUILDER_VERSION,
      createdFromSafeAddress: safe ? ethers.getAddress(safe) : "",
      createdFromOwnerAddress: owner ? ethers.getAddress(owner) : "",
    },
    transactions: calls.map((c) => {
      const data = ethers.hexlify(c.data || "0x");
      if (data === "0x" && !c.value) throw new Error(`call to ${c.to}: neither calldata nor value`);
      return { to: ethers.getAddress(c.to), value: BigInt(c.value || 0).toString(), data, contractMethod: null, contractInputsValues: null };
    }),
  });
}

// --- validation --------------------------------------------------------------------------------
// ethers.getAddress throws on mixed case with a wrong checksum: that is "not checksummed" too.
const isChecksummed = (a) => {
  if (typeof a !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(a)) return false;
  try { return ethers.getAddress(a) === a; } catch (_) { return false; }
};
const isHexData = (d) => typeof d === "string" && /^0x([0-9a-fA-F]{2})*$/.test(d);

/// Every rule a file must meet to load in the Transaction Builder without an error or a warning,
/// and to be what we mean it to be. Returns { ok, errors[], warnings[], checksum }.
///   opts.chainId   the chain of the Safe that will load it (string compare, as the app does)
///   opts.safe      the Safe the file is meant for (meta.createdFromSafeAddress must name it)
///   opts.requireChecksum (default true): a missing checksum makes the app warn → an error here
function validateBatchFile(input, opts = {}) {
  const errors = [], warnings = [];
  const err = (m) => errors.push(m), warn = (m) => warnings.push(m);
  let f = input;
  if (typeof input === "string") {
    try { f = JSON.parse(input); } catch (e) { return { ok: false, errors: [`not JSON: ${e.message}`], warnings }; }
  }
  if (!f || typeof f !== "object" || Array.isArray(f)) return { ok: false, errors: ["not a JSON object"], warnings };
  // storage.ts isSingleBatchFile: truthy meta and transactions, else the app imports it as a library export
  if (!f.meta || !f.transactions) return { ok: false, errors: ["no `meta` / `transactions`: the app would take it for a library export ({ data })"], warnings };

  if (f.version !== "1.0") err(`version must be the string "1.0" (is ${JSON.stringify(f.version)})`);
  if (typeof f.chainId !== "string" || !/^[1-9][0-9]*$/.test(f.chainId)) err(`chainId must be a decimal string (is ${JSON.stringify(f.chainId)})`);
  else if (opts.chainId !== undefined && f.chainId !== String(opts.chainId)) err(`chainId ${f.chainId} is not the Safe's chain ${opts.chainId} (the app: "This batch is from another Chain")`);
  if (typeof f.createdAt !== "number" || !Number.isSafeInteger(f.createdAt) || f.createdAt <= 0) err(`createdAt must be a positive integer of milliseconds (is ${JSON.stringify(f.createdAt)})`);
  else if (f.createdAt < 1.5e12 || f.createdAt > 4.1e12) warn(`createdAt ${f.createdAt} does not look like milliseconds since 1970`);

  const m = f.meta;
  if (typeof m !== "object" || Array.isArray(m)) err("meta must be an object");
  else {
    if (typeof m.name !== "string" || m.name.trim() === "") err("meta.name must be a non-empty string (the app shows it as the file name)");
    for (const k of ["description", "txBuilderVersion", "createdFromOwnerAddress"]) {
      if (m[k] !== undefined && typeof m[k] !== "string") err(`meta.${k} must be a string`);
    }
    if (m.createdFromSafeAddress === undefined || m.createdFromSafeAddress === "") {
      if (opts.safe) err("meta.createdFromSafeAddress is empty, expected the Safe " + opts.safe);
      else warn("meta.createdFromSafeAddress is empty");
    } else if (!isChecksummed(m.createdFromSafeAddress)) err(`meta.createdFromSafeAddress ${m.createdFromSafeAddress} is not a checksummed address`);
    else if (opts.safe && m.createdFromSafeAddress !== ethers.getAddress(opts.safe)) err(`meta.createdFromSafeAddress ${m.createdFromSafeAddress} is not the Safe ${opts.safe}`);
    if (m.createdFromOwnerAddress && !isChecksummed(m.createdFromOwnerAddress)) err(`meta.createdFromOwnerAddress ${m.createdFromOwnerAddress} is not a checksummed address`);
    if (m.checksum === undefined) {
      (opts.requireChecksum === false ? warn : err)("meta.checksum is missing: the app warns \"This batch contains some changed properties since you saved or downloaded it\"");
    } else if (typeof m.checksum !== "string" || !/^0x[0-9a-f]{64}$/.test(m.checksum)) err(`meta.checksum must be 0x + 64 lower-case hex digits (is ${JSON.stringify(m.checksum)})`);
  }

  if (!Array.isArray(f.transactions)) err("transactions must be an array");
  else {
    if (f.transactions.length === 0) err("transactions is empty");
    f.transactions.forEach((t, i) => {
      const at = `transactions[${i}]`;
      if (!t || typeof t !== "object" || Array.isArray(t)) return err(`${at} is not an object`);
      if (!isChecksummed(t.to)) err(`${at}.to ${JSON.stringify(t.to)} is not a checksummed address (the app passes it on as written)`);
      if (typeof t.value !== "string") err(`${at}.value must be a string (the app: "Make sure all numbers are encoded as strings")`);
      else if (!/^(0|[1-9][0-9]*)$/.test(t.value)) err(`${at}.value ${JSON.stringify(t.value)} must be a decimal number of wei`);
      else if (BigInt(t.value) >= 2n ** 256n) err(`${at}.value is above 2^256 - 1`);
      const hasData = t.data !== undefined && t.data !== null && t.data !== "";
      if (hasData) {
        if (!isHexData(t.data)) err(`${at}.data is not 0x-prefixed hex of whole bytes`);
        if (t.contractMethod) warn(`${at} has both data and contractMethod: the app uses data and ignores the method`);
      } else {
        const cm = t.contractMethod;
        if (!cm || typeof cm !== "object") err(`${at} has neither data nor contractMethod`);
        else {
          if (typeof cm.name !== "string" || !cm.name) err(`${at}.contractMethod.name missing`);
          if (!Array.isArray(cm.inputs)) err(`${at}.contractMethod.inputs must be an array`);
          if (typeof cm.payable !== "boolean") err(`${at}.contractMethod.payable must be a boolean`);
          const vals = t.contractInputsValues;
          if (Array.isArray(cm.inputs) && cm.inputs.length) {
            if (!vals || typeof vals !== "object") err(`${at}.contractInputsValues missing for ${cm.inputs.length} input(s)`);
            else for (const inp of cm.inputs) if (typeof vals[inp.name] !== "string") err(`${at}.contractInputsValues.${inp.name} must be a string`);
          }
          if (cm.payable === false && t.value !== "0") err(`${at} sends value to a non-payable method`);
        }
      }
      if (t.contractInputsValues && typeof t.contractInputsValues === "object" && Object.values(t.contractInputsValues).some((v) => typeof v === "number")) {
        err(`${at}.contractInputsValues holds a number (the app refuses the file)`);
      }
      if (hasData && isHexData(t.data) && t.data === "0x" && t.value === "0") warn(`${at} sends nothing (no data, no value)`);
    });
  }

  let checksum = null;
  if (m && typeof m === "object" && !Array.isArray(m)) {
    try {
      checksum = expectedChecksum(f);
      if (typeof m.checksum === "string" && /^0x[0-9a-f]{64}$/.test(m.checksum) && m.checksum !== checksum) {
        err(`meta.checksum ${m.checksum} does not match the content (${checksum}): the app warns "This batch contains some changed properties"`);
      }
    } catch (e) { err(`checksum not computable: ${e.message}`); }
  }
  return { ok: errors.length === 0, errors, warnings, checksum };
}

/// Throws with every finding unless the file is valid.
function assertValidBatchFile(input, opts = {}) {
  const r = validateBatchFile(input, opts);
  if (!r.ok) throw new Error(`invalid Transaction Builder file:\n  - ${r.errors.join("\n  - ")}`);
  return r;
}

// --- what the app sends ------------------------------------------------------------------------
/// convertToProposedTransactions(...).raw for a file whose transactions carry `data`
/// (the only kind this project writes): [{ to, value, data }].
function rawTransactions(batchFile) {
  return batchFile.transactions.map((t, i) => {
    if (!t.data) throw new Error(`transactions[${i}] has no data: encoding contractMethod is not implemented here`);
    return { to: t.to, value: t.value, data: t.data };
  });
}

/// What the Safe interface proposes for sdk.txs.send(raw[]): one call as it is (CALL), several as
/// MultiSendCallOnly.multiSend(packed) by DELEGATECALL. Returns { to, value, data, operation }.
function safeTransactionFor(raw, multiSendCallOnly) {
  if (raw.length === 1) return { to: raw[0].to, value: BigInt(raw[0].value), data: raw[0].data, operation: 0 };
  const packed = ethers.concat(raw.map((t) =>
    ethers.solidityPacked(["uint8", "address", "uint256", "uint256", "bytes"], [0, t.to, BigInt(t.value), ethers.dataLength(t.data), t.data])));
  const data = new ethers.Interface(["function multiSend(bytes transactions) payable"]).encodeFunctionData("multiSend", [packed]);
  return { to: ethers.getAddress(multiSendCallOnly), value: 0n, data, operation: 1 };
}

module.exports = {
  TX_BUILDER_VERSION, SOURCE, serializeJSONObject, calculateChecksum, expectedChecksum, withChecksum,
  buildBatchFile, validateBatchFile, assertValidBatchFile, rawTransactions, safeTransactionFor,
};
