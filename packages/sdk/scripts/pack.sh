#!/bin/bash
# Pack @edma/sdk into an npm tarball an integrator can install from a file path. Docker only:
# nothing runs on the host. Nothing is published (the package is `private`; `npm pack` only
# writes the tarball).
#
#   packages/sdk/scripts/pack.sh           build from src/ and pack
#   packages/sdk/scripts/pack.sh --test    the same, then install the tarball into an empty
#                                          project in a clean node:22 container and check that
#                                          require("@edma/sdk") loads and that its types compile
#
# Output: packages/sdk/pack/edma-sdk-<version>.tgz (git-ignored), and its SHA-256 in
# packages/sdk/pack/edma-sdk-<version>.tgz.sha256. The tarball holds package.json, README.md
# and dist/ (JavaScript, .d.ts declarations, SOURCE_SHA256 of the sources it was built from).
# It is built fresh from src/ in the container — not from packages/sdk/dist — with the
# TypeScript compiler of the Docker volume `edma-contracts-work`. npm gives every file in the
# tarball the same fixed timestamp, so the same sources give the same tarball.
#
# The integrator:
#   npm install /path/to/edma-sdk-<version>.tgz      (ethers ^6.13 comes from their registry)
#
# --test needs the npm registry from inside the container for ethers (the only dependency).
# Without network access it says so and installs ethers from the Docker volume instead
# (EDMA_PACK_TEST_OFFLINE=1 forces that path).
set -euo pipefail

SDK="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$SDK/pack"
MODE="${1:-}"

if ! docker volume inspect edma-contracts-work >/dev/null 2>&1; then
  echo "Docker volume 'edma-contracts-work' (installed dependencies) is missing." >&2
  echo "Run devnet-reset.sh once, or see edma-l2/devnet-reset.sh for how it is populated." >&2
  exit 1
fi
case "$MODE" in ""|--test) ;; *) echo "usage: $0 [--test]" >&2; exit 2 ;; esac

mkdir -p "$OUT"
docker run --rm \
  -v "$SDK":/sdk:ro \
  -v "$OUT":/out \
  -v edma-contracts-work:/deps:ro \
  node:22 bash -c '
    set -e
    mkdir /tmp/sdk && cd /sdk && cp -r src tsconfig.json package.json README.md /tmp/sdk/ && cd /tmp/sdk
    ln -s /deps/node_modules node_modules
    # No source maps in the package: they would point at src/, which it does not contain.
    npx --no-install tsc -p . --sourceMap false
    cat $(ls src/*.ts | LC_ALL=C sort) | sha256sum | cut -d" " -f1 > dist/SOURCE_SHA256
    rm node_modules
    name=$(npm pack --silent --pack-destination /tmp 2>/dev/null | tail -1)
    cp "/tmp/$name" "/out/$name"
    (cd /out && sha256sum "$name" > "$name.sha256")
    echo "packed /out/$name ($(stat -c %s "/out/$name") bytes, sha256 $(cut -c1-16 "/out/$name.sha256")…)"
    tar -tzf "/out/$name" | sort | sed "s/^/  /"
  ' 2>&1 | grep -v "^npm notice" | sed "s#/out/#packages/sdk/pack/#g"

[ "$MODE" = "--test" ] || exit 0

VERSION="$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$SDK/package.json" | head -1)"
TARBALL="edma-sdk-$VERSION.tgz"
[ -f "$OUT/$TARBALL" ] || { echo "no $OUT/$TARBALL after packing" >&2; exit 1; }

echo
echo "── install test: npm install $TARBALL into an empty project (clean node:22 container)"
docker run --rm \
  -v "$OUT":/pack:ro \
  -v edma-contracts-work:/deps:ro \
  -e TARBALL="$TARBALL" \
  -e OFFLINE="${EDMA_PACK_TEST_OFFLINE:-}" \
  node:22 bash -c '
    set -e
    mkdir /tmp/app && cd /tmp/app
    npm init -y >/dev/null
    if [ -z "$OFFLINE" ] && npm install --no-audit --no-fund "/pack/$TARBALL" >/tmp/npm.log 2>&1; then
      echo "installed from the tarball; ethers $(node -p "JSON.parse(require(\"fs\").readFileSync(\"node_modules/ethers/package.json\")).version") from the npm registry"
    else
      [ -z "$OFFLINE" ] && { echo "npm install with the registry FAILED (no network?):"; tail -5 /tmp/npm.log; }
      echo "offline: ethers and its dependencies are taken from the Docker volume edma-contracts-work"
      rm -rf node_modules package-lock.json
      mkdir -p node_modules
      for d in ethers @adraffy @noble aes-js tslib ws @types undici-types; do
        [ -e "/deps/node_modules/$d" ] && cp -r "/deps/node_modules/$d" node_modules/
      done
      npm install --offline --no-audit --no-fund --no-package-lock "/pack/$TARBALL" >/tmp/npm.log 2>&1 \
        || { mkdir -p node_modules/@edma/sdk && tar -xzf "/pack/$TARBALL" -C node_modules/@edma/sdk --strip-components=1; echo "(npm refused offline; unpacked the tarball as npm would)"; }
    fi
    test -f node_modules/@edma/sdk/dist/index.d.ts
    node -e "
      const sdk = require(\"@edma/sdk\");
      const want = [\"EdmaClient\", \"GateClient\", \"RegistryClient\", \"BurnReserveClient\", \"EnergyClient\", \"ExporterClient\",
        \"MirrorClient\", \"EdsdBridgeClient\", \"EdmClient\", \"AttestorSigner\", \"EventIndexer\", \"waitForFinality\", \"scanLogs\",
        \"DeploymentKeyError\", \"EdmaRevertError\", \"povHashOf\", \"ABIS\", \"Outcome\"];
      const missing = want.filter((k) => sdk[k] === undefined);
      if (missing.length) { console.error(\"missing exports: \" + missing.join(\", \")); process.exit(1); }
      const version = require(\"@edma/sdk/package.json\").version;
      console.log(\"require(\\\"@edma/sdk\\\") ok: version \" + version + \", \" + Object.keys(sdk).length + \" exports, checked: \" + want.join(\" \"));
    "
    cat > check.ts <<EOF
import { EdmaClient, EventIndexer, waitForFinality, type WriteOptions, type IndexerCheckpoint, type TxResult } from "@edma/sdk";
const o: WriteOptions = { gasLimit: 500_000n, finality: "safe" };
let c: IndexerCheckpoint | null = null;
const f = (r: TxResult) => r.blockHash;
export { EdmaClient, EventIndexer, waitForFinality, o, c, f };
EOF
    node /deps/node_modules/typescript/bin/tsc --noEmit --strict --module commonjs --moduleResolution node --target ES2020 --lib ES2020 --skipLibCheck check.ts
    echo "TypeScript: the declarations of the installed package compile (tsc --strict)"
  ' 2>&1 | grep -v "^npm notice"
