#!/bin/bash
# The Docker volume edma-contracts-work: the installed node_modules that compile and deploy the
# contracts and run the keeper and relayer. To take the tested ones to another Mac:
#   bin/deps-volume.sh pack <file.tgz>     on the old Mac: node_modules only, no secret
#   bin/deps-volume.sh unpack <file.tgz>   on the new Mac: into an EMPTY volume
#   bin/deps-volume.sh install             without the old Mac: npm install in Docker (internet)
#   bin/deps-volume.sh check               versions against EDMA_DEPS_VERSIONS (config/host.env)
. "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"
# shellcheck disable=SC1091
. "$TESTNET_DIR/versions.env"
VOL=edma-contracts-work; IMAGE="$NODE_IMAGE"
here() { docker volume inspect "$VOL" >/dev/null 2>&1; }
in_volume() { docker run --rm --network none --memory 512m -v "$VOL:/deps$1" "${@:2}"; }
check() {
  here || die "missing"
  # shellcheck disable=SC2016
  in_volume :ro -e WANT="$EDMA_DEPS_VERSIONS" "$IMAGE" node -e '
    const bad = [], want = process.env.WANT.split(" ");
    for (const w of want) {
      const [name, version] = [w.slice(0, w.lastIndexOf("=")), w.slice(w.lastIndexOf("=") + 1)];
      let have = "missing"; try { have = require(`/deps/node_modules/${name}/package.json`).version; } catch {}
      if (have !== version) bad.push(`${name} ${have}, tested with ${version}`);
    }
    console.log(bad.length ? bad.join("; ") : want.join(", ")); process.exit(bad.length ? 1 : 0);'
}
fresh() { ! here || die "volume $VOL exists already (bin/deps-volume.sh check); nothing was changed"; docker volume create "$VOL" >/dev/null; trap 'echo; half' INT; }
file="${2:-}"
sum() { info "$file: SHA-256 $(shasum -a 256 "$file" | cut -d' ' -f1)   (must be the same on both Macs)"; }
half() { die "not complete. Remove the volume this command made, then run it again: docker volume rm $VOL"; }
case "${1:-}" in
  check) check ;;
  pack) [ -n "$file" ] && [ ! -e "$file" ] || die "usage: $0 pack <new file.tgz>"
    check >/dev/null || die "the versions differ from the tested ones: $0 check"
    in_volume :ro "$IMAGE" tar czf - -C /deps node_modules > "$file"; sum ;;
  unpack) [ -f "$file" ] || die "usage: $0 unpack <file.tgz>"
    sum; fresh; { in_volume "" -i "$IMAGE" tar xzf - -C /deps < "$file" && check; } || half ;;
  install) fresh
    # shellcheck disable=SC2016
    docker run --rm --memory 2g -v "$EDMA_REPO_DIR:/src:ro" -v "$VOL:/deps" -w /deps -e WANT="$EDMA_DEPS_VERSIONS" "$IMAGE" bash -ec '
      (cd /src && cp --parents package.json packages/*/package.json /deps/)
      npm install --no-audit --no-fund; npm install --no-save --no-audit --no-fund $(printf "%s" "$WANT" | sed -E "s/=([0-9])/@\1/g")'
    check ;;
  *) die "usage: $0 check | pack <file.tgz> | unpack <file.tgz> | install" ;;
esac
