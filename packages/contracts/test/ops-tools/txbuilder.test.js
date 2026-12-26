// Safe Transaction Builder files (script/ops/lib/txbuilder.js): the checksum recomputed exactly as
// the open-source app does it (upstream test vector), every import rule, the two generators of
// this repository (script/ops safeBatchJson, testnet/smoke txBuilderJson), the offline checker
// CLI, and — when a rehearsal has run in this checkout — the hand-over file it wrote.
// No network, no chain needed beyond Hardhat's in-process one.
const fs = require("fs");
const path = require("path");
const { expect } = require("chai");
const { ethers } = require("hardhat");
const T = require("./_tools");

const opsDir = path.resolve(__dirname, "../../script/ops");
const available = fs.existsSync(path.join(opsDir, "lib/txbuilder.js"));
const describeIf = available ? describe : describe.skip;
const tb = () => require(path.join(opsDir, "lib/txbuilder.js"));

// apps/tx-builder/src/lib/checksum.test.js at safe-react-apps@118f25d (the app's own vector)
const UPSTREAM = {
  version: "1.0", chainId: "4", createdAt: 1646321521061,
  meta: { name: "test batch file", txBuilderVersion: "1.4.0", checksum: "", createdFromSafeAddress: "0xDF8a1Ce35c9a6ACE153B4e0767942f1E2291a1Aa", createdFromOwnerAddress: "0x49d4450977E2c95362C13D3a31a09311E0Ea26A6" },
  transactions: [
    { to: "0x49d4450977E2c95362C13D3a31a09311E0Ea26A6", value: "0", contractMethod: { inputs: [{ internalType: "address", name: "paramAddress", type: "address" }], name: "testAddress", payable: false }, contractInputsValues: { paramAddress: "0x49d4450977E2c95362C13D3a31a09311E0Ea26A6" } },
    { to: "0x49d4450977E2c95362C13D3a31a09311E0Ea26A6", value: "0", contractMethod: { inputs: [{ internalType: "bool", name: "paramBool", type: "bool" }], name: "testBool", payable: false }, contractInputsValues: { paramAddress: "", paramBool: "false" } },
    { to: "0x49d4450977E2c95362C13D3a31a09311E0Ea26A6", value: "2000000000000000000", data: "0x42f4579000000000000000000000000049d4450977e2c95362c13d3a31a09311e0ea26a6" },
  ],
};
const UPSTREAM_CHECKSUM = "0x4ecbfd364aa6759983915644e73f8bd411e85a2dc306f252a387c2728c4db64c";

const SAFE = "0x8356679D24a21f32208E36cA33EFad46B0Ae3B5a";
const A = "0xE34f7b6c622A10Fa98f51f522071131645D7d036";
const B = "0x0e45a56492fF44D04159b1E8773C766A83499754";
const ACCEPT = "0xcefc1429";
const sample = () => tb().buildBatchFile({ name: "EDMA admin handover (accept)", chainId: 7410, safe: SAFE, createdAt: 1796224990716, calls: [{ to: A.toLowerCase(), data: ACCEPT }, { to: B, data: ACCEPT }] });
const clone = (x) => JSON.parse(JSON.stringify(x));
const errorsOf = (f, opts = {}) => tb().validateBatchFile(typeof f === "string" ? f : JSON.stringify(f), opts).errors;

describeIf("Safe Transaction Builder files (script/ops/lib/txbuilder.js)", function () {
  it("recomputes the app's checksum of its own test vector byte for byte (key order irrelevant, transaction order relevant)", function () {
    expect(tb().calculateChecksum(UPSTREAM)).to.equal(UPSTREAM_CHECKSUM);
    const reversed = Object.fromEntries(Object.keys(UPSTREAM).reverse().map((k) => [k, k === "meta" ? Object.fromEntries(Object.keys(UPSTREAM.meta).reverse().map((m) => [m, UPSTREAM.meta[m]])) : UPSTREAM[k]]));
    expect(tb().calculateChecksum(reversed)).to.equal(UPSTREAM_CHECKSUM);
    const swapped = clone(UPSTREAM);
    swapped.transactions.reverse();
    expect(tb().calculateChecksum(swapped)).to.not.equal(UPSTREAM_CHECKSUM);
    // the serialization itself, as the app writes it
    expect(tb().serializeJSONObject({ b: [1, "x"], a: { d: null, c: undefined } })).to.equal('{["a","b"]{["c","d"]null,null,},[1,"x"],}');
  });

  it("a built file has the app's shape and a checksum the importer accepts: chainId a string, createdAt a number, `to` checksummed, value a decimal string, data as given", function () {
    const f = sample();
    expect(Object.keys(f)).to.deep.equal(["version", "chainId", "createdAt", "meta", "transactions"]);
    expect(f.version).to.equal("1.0");
    expect(f.chainId).to.equal("7410");
    expect(f.createdAt).to.equal(1796224990716);
    expect(f.meta).to.include({ name: "EDMA admin handover (accept)", txBuilderVersion: "1.19.0", createdFromSafeAddress: SAFE, createdFromOwnerAddress: "" });
    expect(f.meta.checksum).to.match(/^0x[0-9a-f]{64}$/);
    expect(f.transactions[0]).to.deep.equal({ to: A, value: "0", data: ACCEPT, contractMethod: null, contractInputsValues: null });
    // what the importer recomputes after JSON round trip (validateChecksum: without meta.checksum)
    const parsed = JSON.parse(JSON.stringify(f, null, 2));
    expect(tb().expectedChecksum(parsed)).to.equal(f.meta.checksum);
    const r = tb().validateBatchFile(JSON.stringify(f, null, 2), { chainId: "7410", safe: SAFE });
    expect(r.errors).to.deep.equal([]);
    expect(r.warnings).to.deep.equal([]);
    expect(r.ok).to.equal(true);
    // the app excludes meta.name from the checksum (a renamed batch keeps its checksum)
    const renamed = clone(f);
    renamed.meta.name = "renamed";
    expect(errorsOf(renamed)).to.deep.equal([]);
    // a value and a value-only transfer
    const v = tb().buildBatchFile({ name: "v", chainId: "7410", safe: SAFE, calls: [{ to: A, value: 10n ** 30n }] });
    expect(v.transactions[0]).to.include({ value: "1000000000000000000000000000000", data: "0x" });
    expect(() => tb().buildBatchFile({ name: "e", chainId: 7410, safe: SAFE, calls: [{ to: A, data: "0x" }] })).to.throw("neither calldata nor value");
    expect(() => tb().buildBatchFile({ name: "e", chainId: 7410, safe: SAFE, calls: [] })).to.throw("at least one call");
  });

  it("every import rule fails on a broken file", function () {
    const cases = [
      ["no checksum (the app warns: changed properties)", (f) => { delete f.meta.checksum; }, "meta.checksum is missing"],
      ["a changed call (checksum mismatch)", (f) => { f.transactions[1].data = "0xcefc1428"; }, "does not match the content"],
      ["a changed address (checksum mismatch)", (f) => { f.meta.createdFromSafeAddress = A; }, "does not match the content"],
      ["checksum in upper case", (f) => { f.meta.checksum = f.meta.checksum.toUpperCase().replace("0X", "0x"); }, "64 lower-case hex"],
      ["version 1", (f) => { f.version = 1; }, "version must be"],
      ["chainId a number", (f) => { f.chainId = 7410; }, "chainId must be a decimal string"],
      ["chainId in hex", (f) => { f.chainId = "0x1cf2"; }, "chainId must be a decimal string"],
      ["createdAt a string", (f) => { f.createdAt = "1796224990716"; }, "createdAt must be"],
      ["meta.name empty", (f) => { f.meta.name = ""; }, "meta.name"],
      ["createdFromSafeAddress lower case", (f) => { f.meta.createdFromSafeAddress = SAFE.toLowerCase(); }, "not a checksummed address"],
      ["`to` lower case", (f) => { f.transactions[0].to = A.toLowerCase(); }, "not a checksummed address"],
      ["`to` with a wrong checksum", (f) => { f.transactions[0].to = A.replace("E34f", "e34F"); }, "not a checksummed address"],
      ["value a number", (f) => { f.transactions[0].value = 0; }, "numbers are encoded as strings"],
      ["value in hex", (f) => { f.transactions[0].value = "0x0"; }, "decimal number of wei"],
      ["value with a sign", (f) => { f.transactions[0].value = "-1"; }, "decimal number of wei"],
      ["data odd-length", (f) => { f.transactions[0].data = "0xcefc142"; }, "whole bytes"],
      ["data without 0x", (f) => { f.transactions[0].data = "cefc1429"; }, "whole bytes"],
      ["neither data nor method", (f) => { delete f.transactions[0].data; }, "neither data nor contractMethod"],
      ["no transactions", (f) => { f.transactions = []; }, "transactions is empty"],
      ["contract input as a number", (f) => { delete f.transactions[0].data; f.transactions[0].contractMethod = { name: "x", inputs: [{ name: "n", type: "uint256", internalType: "uint256" }], payable: false }; f.transactions[0].contractInputsValues = { n: 1 }; }, "holds a number"],
    ];
    for (const [label, breakIt, expected] of cases) {
      const f = clone(sample());
      breakIt(f);
      const errs = errorsOf(f, { chainId: "7410", safe: SAFE });
      expect(errs.join(" | "), label).to.include(expected);
    }
    expect(errorsOf(sample(), { chainId: "741" }).join()).to.include("another Chain");
    expect(errorsOf(sample(), { safe: A }).join()).to.include(`is not the Safe ${A}`);
    expect(errorsOf("{ not json").join()).to.include("not JSON");
    expect(errorsOf({ data: {} }).join()).to.include("library export");
    // the app's own vector: checksum computed with `checksum: ""` present, so its file does NOT
    // validate as such (the importer removes the key first); with the key removed it does.
    const up = clone(UPSTREAM);
    up.meta.checksum = UPSTREAM_CHECKSUM;
    expect(errorsOf(up).join()).to.include("does not match");
    expect(errorsOf(tb().withChecksum(UPSTREAM))).to.deep.equal([]);
  });

  it("the file is executed as the app hands it over: raw {to, value, data}; several → MultiSendCallOnly.multiSend by DELEGATECALL, one → a plain CALL", function () {
    const f = sample();
    const raw = tb().rawTransactions(f);
    expect(raw).to.deep.equal([{ to: A, value: "0", data: ACCEPT }, { to: B, value: "0", data: ACCEPT }]);
    const MSCO = "0xA1dabEF33b3B82c7814B6D82A79e50F4AC44102B";
    const tx = tb().safeTransactionFor(raw, MSCO);
    expect(tx.operation).to.equal(1);
    expect(tx.to).to.equal(MSCO);
    const [packed] = new ethers.Interface(["function multiSend(bytes transactions)"]).decodeFunctionData("multiSend", tx.data);
    const one = ethers.solidityPacked(["uint8", "address", "uint256", "uint256", "bytes"], [0, A, 0, 4, ACCEPT]);
    expect(ethers.dataSlice(packed, 0, ethers.dataLength(one))).to.equal(one);
    expect(ethers.dataLength(packed)).to.equal(2 * (1 + 20 + 32 + 32 + 4));
    const single = tb().safeTransactionFor(raw.slice(0, 1), MSCO);
    expect(single).to.deep.equal({ to: A, value: 0n, data: ACCEPT, operation: 0 });
  });

  it("script/ops safeBatchJson writes a valid, checksummed file per (chain, sender)", function () {
    const calls = require(path.join(opsDir, "lib/calls.js"));
    const planned = [A, B].map((to) => ({ chain: "l2", chainId: 7410, contract: "EDSD", fn: "unpause", to, args: [], data: "0x3f4ba83a", sender: SAFE }));
    const f = calls.safeBatchJson({ name: "unpause-all", chainId: 7410, safe: SAFE, calls: planned, createdAt: 1796224990716 });
    expect(tb().validateBatchFile(JSON.stringify(f), { chainId: "7410", safe: SAFE }).errors).to.deep.equal([]);
    expect(f.meta.description).to.include(`1. EDSD.unpause() → ${A}`);
    const file = T.tmpFile("b.json");
    const written = calls.writeSafeBatches(file, planned, "unpause-all");
    expect(written).to.have.length(1);
    const r = require(path.join(opsDir, "txbuilder-check.js"));
    const out = [];
    expect(r.main(["--chain-id", "7410", "--safe", SAFE, file], (l) => out.push(l))).to.equal(0);
    expect(out[0]).to.match(/^OK /);
    // the CLI fails a file without checksum, and on usage errors
    const bad = JSON.parse(fs.readFileSync(file, "utf8"));
    delete bad.meta.checksum;
    fs.writeFileSync(file, JSON.stringify(bad));
    const out2 = [];
    expect(r.main([file], (l) => out2.push(l))).to.equal(1);
    expect(out2.join("\n")).to.include("meta.checksum is missing");
    expect(r.main([], () => {})).to.equal(2);
    expect(r.main(["--chain-id", "x", file], () => {})).to.equal(2);
  });

  it("testnet/smoke txBuilderJson (the rehearsal's hand-over file) builds through the same module", function () {
    const repo = process.env.EDMA_REPO_DIR;
    const lib = repo && path.join(repo, "testnet/smoke/lib.js");
    if (!lib || !fs.existsSync(lib)) return this.skip();
    const src = fs.readFileSync(lib, "utf8");
    expect(src).to.include('require("/contracts/script/ops/lib/txbuilder.js")'); // the module, not a copy
    expect(src).to.include("txbuilder().buildBatchFile(");
    expect(src).to.not.match(/version: "1\.0", chainId: String\(chainId\)/);
  });

  it("the hand-over file of the last rehearsal in this checkout (testnet/.run), when there is one, is valid", function () {
    const repo = process.env.EDMA_REPO_DIR;
    const file = repo && path.join(repo, "testnet/.run/edma/safe-handover.txbuilder.json");
    if (!file || !fs.existsSync(file)) return this.skip();
    const prereq = JSON.parse(fs.readFileSync(path.join(repo, "testnet/.run/edma/prereq.json"), "utf8"));
    const r = tb().validateBatchFile(fs.readFileSync(file, "utf8"), { chainId: "7410", safe: prereq.safe });
    expect(r.errors).to.deep.equal([]);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).transactions).to.have.length(8);
  });
});
