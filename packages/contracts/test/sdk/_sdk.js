// Loads the built @edma/sdk for the tests. Not a test file.
//
// What is tested is the real build output of packages/sdk (tsc, run in Docker by
// packages/sdk/scripts/build.sh), never a re-implementation. The danger of testing a build is
// testing an OLD one: somebody edits packages/sdk/src, forgets to rebuild, and the tests pass
// against the previous code. This loader refuses to do that.
//
// The build carries a fingerprint of the sources it was made from: dist/SOURCE_SHA256, the
// SHA-256 of all src/*.ts files concatenated in byte order of their names. Before loading, the
// fingerprint is recomputed from the sources and compared, WHENEVER THE SOURCES CAN BE SEEN:
//
//   1. EDMA_SDK_DIR is set (scripts/docker-hardhat.sh mounts packages/sdk read-only into the
//      test container and names the path in this variable): the sources are $EDMA_SDK_DIR/src
//      and the build that is loaded is $EDMA_SDK_DIR/dist — the package itself, not a copy.
//   2. Otherwise, if packages/sdk sits next to packages/contracts (the tests run in a full
//      checkout): the sources are packages/sdk/src and the build loaded is test/sdk/dist.
//   3. Otherwise the sources are not visible (a container that holds only packages/contracts
//      and was not given the mount). The copy in test/sdk/dist is loaded. If the caller passed
//      EDMA_SDK_SOURCE_SHA256 (packages/sdk/scripts/test.sh computes it on the host), the build
//      must carry exactly that fingerprint; with neither, a notice is printed that the guard
//      could not run.
//
// A mismatch is an error that says what to do; no test runs.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const BUILD_COMMAND = "packages/sdk/scripts/build.sh";

/** SHA-256 over the contents of src/*.ts, concatenated in byte order of the file names. */
function sourceFingerprint(srcDir) {
  const files = fs
    .readdirSync(srcDir)
    .filter((f) => f.endsWith(".ts"))
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  if (files.length === 0) throw new Error(`@edma/sdk: no TypeScript sources in ${srcDir}`);
  const hash = crypto.createHash("sha256");
  for (const f of files) hash.update(fs.readFileSync(path.join(srcDir, f)));
  return hash.digest("hex");
}

/** The fingerprint a build carries; fails clearly when the build or the file is missing. */
function buildFingerprint(distDir) {
  if (!fs.existsSync(path.join(distDir, "index.js"))) {
    throw new Error(`@edma/sdk: no build in ${distDir}. Build the SDK first: ${BUILD_COMMAND} (it runs tsc in Docker).`);
  }
  const file = path.join(distDir, "SOURCE_SHA256");
  if (!fs.existsSync(file)) {
    throw new Error(
      `@edma/sdk: the build in ${distDir} has no SOURCE_SHA256 fingerprint, so it cannot be told ` +
        `whether it matches the sources. Rebuild: ${BUILD_COMMAND}`
    );
  }
  return fs.readFileSync(file, "utf8").trim();
}

function stale(distDir, built, wanted, wantedFrom) {
  return new Error(
    "@edma/sdk: STALE BUILD — the tests would run against old code.\n" +
      `  build:    ${distDir}  (made from sources ${built.slice(0, 12)}…)\n` +
      `  sources:  ${wantedFrom}  (now ${wanted.slice(0, 12)}…)\n` +
      `packages/sdk/src changed after the last build. Rebuild, then run the tests again:\n` +
      `  ${BUILD_COMMAND}`
  );
}

/** Let a build that lives outside this package resolve `ethers` to the copy the tests use. */
function shareNodeModules() {
  // .../node_modules/ethers/lib.commonjs/index.js → .../node_modules
  let nodeModules = path.dirname(require.resolve("ethers"));
  while (path.basename(nodeModules) !== "node_modules") {
    const parent = path.dirname(nodeModules);
    if (parent === nodeModules) return; // not under a node_modules directory: nothing to share
    nodeModules = parent;
  }
  const current = (process.env.NODE_PATH || "").split(path.delimiter).filter(Boolean);
  if (!current.includes(nodeModules)) {
    process.env.NODE_PATH = [nodeModules, ...current].join(path.delimiter);
    require("module").Module._initPaths();
  }
}

function load() {
  const localDist = path.join(__dirname, "dist");
  const mounted = process.env.EDMA_SDK_DIR;

  // 1. The package itself is mounted: check it against its own sources and load it.
  if (mounted) {
    const srcDir = path.join(mounted, "src");
    const distDir = path.join(mounted, "dist");
    if (!fs.existsSync(srcDir)) {
      throw new Error(`@edma/sdk: EDMA_SDK_DIR=${mounted} has no src/ directory (it must be packages/sdk)`);
    }
    const built = buildFingerprint(distDir);
    const wanted = sourceFingerprint(srcDir);
    if (built !== wanted) throw stale(distDir, built, wanted, srcDir);
    shareNodeModules();
    return { sdk: require(path.join(distDir, "index.js")), origin: { dist: distDir, checked: "sources", fingerprint: built } };
  }

  // 2. A full checkout: packages/sdk/src is next door.
  const siblingSrc = path.resolve(__dirname, "..", "..", "..", "sdk", "src");
  if (fs.existsSync(siblingSrc)) {
    const built = buildFingerprint(localDist);
    const wanted = sourceFingerprint(siblingSrc);
    if (built !== wanted) throw stale(localDist, built, wanted, siblingSrc);
    return { sdk: require(path.join(localDist, "index.js")), origin: { dist: localDist, checked: "sources", fingerprint: built } };
  }

  // 3. Only the copy is visible.
  const built = buildFingerprint(localDist);
  const expected = (process.env.EDMA_SDK_SOURCE_SHA256 || "").trim();
  if (expected) {
    if (built !== expected) throw stale(localDist, built, expected, "EDMA_SDK_SOURCE_SHA256 (computed by the caller)");
    return { sdk: require(path.join(localDist, "index.js")), origin: { dist: localDist, checked: "fingerprint", fingerprint: built } };
  }
  console.warn(
    `@edma/sdk: stale-build guard NOT active (packages/sdk/src is not visible here and no ` +
      `EDMA_SDK_DIR / EDMA_SDK_SOURCE_SHA256 was given). Loaded ${localDist}, built from sources ` +
      `${built.slice(0, 12)}…; if packages/sdk/src changed since, run ${BUILD_COMMAND} first.`
  );
  return { sdk: require(path.join(localDist, "index.js")), origin: { dist: localDist, checked: "none", fingerprint: built } };
}

const { sdk, origin } = load();

module.exports = sdk;
// Where the build under test came from and how it was checked (not enumerable: `sdk` stays the
// package's own exports). Used by test/sdk/Loader.test.js.
Object.defineProperty(module.exports, "__origin", { value: origin, enumerable: false, configurable: true });
Object.defineProperty(module.exports, "__loader", {
  value: { sourceFingerprint, buildFingerprint, load },
  enumerable: false,
  configurable: true,
});
