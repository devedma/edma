// The stale-build guard of test/sdk/_sdk.js: the tests must never run against a build of
// @edma/sdk that was made from other sources than the ones on disk.
const { expect } = require("chai");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const sdk = require("./_sdk");

const { sourceFingerprint, buildFingerprint, load } = sdk.__loader;

describe("SDK test loader: the build under test matches the sources", function () {
  let dir;
  const saved = {};

  /** A miniature packages/sdk: two sources and a "build" that exports a marker. */
  function makePackage(marker) {
    const root = fs.mkdtempSync(path.join(dir, "sdk-"));
    fs.mkdirSync(path.join(root, "src"));
    fs.mkdirSync(path.join(root, "dist"));
    fs.writeFileSync(path.join(root, "src", "b.ts"), "export const b = 2;\n");
    fs.writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(root, "src", "notes.md"), "not a source\n");
    fs.writeFileSync(path.join(root, "dist", "index.js"), `module.exports = { marker: ${JSON.stringify(marker)} };\n`);
    fs.writeFileSync(path.join(root, "dist", "SOURCE_SHA256"), sourceFingerprint(path.join(root, "src")) + "\n");
    return root;
  }

  before(function () {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "edma-sdk-loader-"));
    for (const name of ["EDMA_SDK_DIR", "EDMA_SDK_SOURCE_SHA256"]) saved[name] = process.env[name];
  });

  afterEach(function () {
    for (const name of Object.keys(saved)) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  it("the SDK these tests run against was checked against its sources (or a fingerprint) before loading", function () {
    const origin = sdk.__origin;
    expect(origin.fingerprint).to.match(/^[0-9a-f]{64}$/);
    expect(buildFingerprint(origin.dist)).to.equal(origin.fingerprint);
    // In the project's test container packages/sdk is mounted (EDMA_SDK_DIR) and the package itself is loaded.
    if (saved.EDMA_SDK_DIR) {
      expect(origin.checked).to.equal("sources");
      expect(origin.dist).to.equal(path.join(saved.EDMA_SDK_DIR, "dist"));
      expect(sourceFingerprint(path.join(saved.EDMA_SDK_DIR, "src"))).to.equal(origin.fingerprint);
      // The copy kept for containers without the mount is the same build.
      const copy = path.join(__dirname, "dist");
      if (fs.existsSync(path.join(copy, "SOURCE_SHA256"))) expect(buildFingerprint(copy)).to.equal(origin.fingerprint);
    } else {
      expect(["sources", "fingerprint", "none"]).to.include(origin.checked);
    }
    // `require("./_sdk")` is the package's own exports: the two extra names are not enumerable.
    expect(Object.keys(sdk)).to.not.include("__origin");
    expect(Object.keys(sdk)).to.not.include("__loader");
    expect(typeof sdk.EdmaClient).to.equal("function");
  });

  it("the fingerprint is the SHA-256 of src/*.ts concatenated in byte order of the file names (as build.sh computes it)", function () {
    const root = makePackage("fp");
    const expected = crypto
      .createHash("sha256")
      .update(fs.readFileSync(path.join(root, "src", "a.ts")))
      .update(fs.readFileSync(path.join(root, "src", "b.ts")))
      .digest("hex");
    expect(sourceFingerprint(path.join(root, "src"))).to.equal(expected);
    // Byte order, not locale order: "Z.ts" sorts before "a.ts".
    fs.writeFileSync(path.join(root, "src", "Z.ts"), "export const z = 0;\n");
    const withZ = crypto.createHash("sha256");
    for (const f of ["Z.ts", "a.ts", "b.ts"]) withZ.update(fs.readFileSync(path.join(root, "src", f)));
    expect(sourceFingerprint(path.join(root, "src"))).to.equal(withZ.digest("hex"));
    expect(() => sourceFingerprint(path.join(root, "dist"))).to.throw("no TypeScript sources");
  });

  it("EDMA_SDK_DIR: a build that matches its sources is loaded from the mounted package itself", function () {
    const root = makePackage("mounted");
    process.env.EDMA_SDK_DIR = root;
    const loaded = load();
    expect(loaded.sdk).to.deep.equal({ marker: "mounted" });
    expect(loaded.origin).to.deep.equal({
      dist: path.join(root, "dist"), checked: "sources", fingerprint: sourceFingerprint(path.join(root, "src")),
    });
  });

  it("EDMA_SDK_DIR: ANY change of the sources after the build stops the tests with a message that says what to do", function () {
    const edits = [
      (root) => fs.appendFileSync(path.join(root, "src", "a.ts"), "// edited\n"), // a file edited
      (root) => fs.writeFileSync(path.join(root, "src", "c.ts"), "export const c = 3;\n"), // a file added
      (root) => fs.unlinkSync(path.join(root, "src", "b.ts")), // a file removed
      (root) => fs.writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1;"), // one byte less
    ];
    for (const edit of edits) {
      const root = makePackage("stale");
      process.env.EDMA_SDK_DIR = root;
      expect(load().sdk.marker).to.equal("stale");
      edit(root);
      let message = "";
      try {
        load();
      } catch (e) {
        message = e.message;
      }
      expect(message).to.contain("STALE BUILD");
      expect(message).to.contain("the tests would run against old code");
      expect(message).to.contain(path.join(root, "dist"));
      expect(message).to.contain(path.join(root, "src"));
      expect(message).to.contain("packages/sdk/scripts/build.sh");
    }
  });

  it("EDMA_SDK_DIR: a missing build, a build without a fingerprint and a wrong directory are each named", function () {
    const noBuild = makePackage("x");
    fs.unlinkSync(path.join(noBuild, "dist", "index.js"));
    process.env.EDMA_SDK_DIR = noBuild;
    expect(() => load()).to.throw("no build in");
    const noFingerprint = makePackage("x");
    fs.unlinkSync(path.join(noFingerprint, "dist", "SOURCE_SHA256"));
    process.env.EDMA_SDK_DIR = noFingerprint;
    expect(() => load()).to.throw("has no SOURCE_SHA256 fingerprint");
    process.env.EDMA_SDK_DIR = path.join(dir, "nowhere");
    expect(() => load()).to.throw("has no src/ directory");
  });

  it("without the mount: the copy must carry the fingerprint the caller computed (EDMA_SDK_SOURCE_SHA256)", function () {
    delete process.env.EDMA_SDK_DIR;
    const copy = path.join(__dirname, "dist");
    const sibling = path.resolve(__dirname, "..", "..", "..", "sdk", "src");
    if (!fs.existsSync(path.join(copy, "index.js")) || fs.existsSync(sibling)) this.skip();
    const built = buildFingerprint(copy);
    process.env.EDMA_SDK_SOURCE_SHA256 = built;
    expect(load().origin).to.deep.equal({ dist: copy, checked: "fingerprint", fingerprint: built });
    process.env.EDMA_SDK_SOURCE_SHA256 = "0".repeat(64);
    expect(() => load()).to.throw("STALE BUILD");
  });
});
