#!/usr/bin/env bash
#
# Install and verify the signed Nitro pin used by an unsigned client release.
#
# The proxy release tags use `source_tag: core-proxy-v...`; a client release
# tag is `v...`. The shared release-pin library verifies the signed manifest
# and binds it in client mode: clean worktree, signature, canonical public key,
# non-placeholder, no dev/test markers, source_tag resolved through
# refs/tags/<tag>^{commit} to the manifest source_revision commit, and that
# source commit equal to or an ancestor of client HEAD. A client release does
# not need the proxy tag on client HEAD or a dual tag. Then it installs the
# pin, regenerates the client module, and runs the COTTAGE_RELEASE_BUILD=1
# build.
#
# Required inputs (paths):
#   COTTAGE_NITRO_MANIFEST
#   COTTAGE_NITRO_MANIFEST_SIGNATURE
#   COTTAGE_RELEASE_PUBLIC_KEY_FILE   public key only; never a private key
#
# Files are installed over the tracked placeholders in the working tree only.
# Never commit them.

set -euo pipefail

repo_root=$(cd "$(dirname "$0")/../.." && pwd)
service_dir="$repo_root/services/core-proxy"
cd "$repo_root"

fail() {
    printf 'stage-client-release-pin FAILED: %s\n' "$1" >&2
    exit 1
}
pass() { printf 'ok: %s\n' "$1"; }

manifest=${COTTAGE_NITRO_MANIFEST:-}
signature=${COTTAGE_NITRO_MANIFEST_SIGNATURE:-}
public_key_file=${COTTAGE_RELEASE_PUBLIC_KEY_FILE:-}
[ -n "$manifest" ] || fail "COTTAGE_NITRO_MANIFEST is required"
[ -f "$manifest" ] || fail "COTTAGE_NITRO_MANIFEST is missing: $manifest"
[ -n "$signature" ] || fail "COTTAGE_NITRO_MANIFEST_SIGNATURE is required"
[ -f "$signature" ] || fail "COTTAGE_NITRO_MANIFEST_SIGNATURE is missing: $signature"
[ -n "$public_key_file" ] || fail "COTTAGE_RELEASE_PUBLIC_KEY_FILE is required"
[ -f "$public_key_file" ] || fail "COTTAGE_RELEASE_PUBLIC_KEY_FILE is missing: $public_key_file"

GO=$(command -v go) || fail "go is not on PATH"
BUN=$(command -v bun) || fail "bun is not on PATH"

# Resolve inputs before changing directory so relative paths from the caller
# keep working.
manifest="$(cd "$(dirname "$manifest")" && pwd)/$(basename "$manifest")"
signature="$(cd "$(dirname "$signature")" && pwd)/$(basename "$signature")"
public_key_file="$(cd "$(dirname "$public_key_file")" && pwd)/$(basename "$public_key_file")"

work=$(mktemp -d "${TMPDIR:-/tmp}/cottage-client-pin.XXXXXX")
trap 'rm -rf "$work"' EXIT

# Shared binding verification in client mode: signature, canonical public key,
# non-placeholder, no dev/test markers, clean worktree, source_tag resolved
# through refs/tags/<tag>^{commit} to the source_revision commit, and that
# commit equal to or an ancestor of client HEAD. Client v* tags stay
# independent of proxy core-proxy-v* tags.
cd "$service_dir"
# shellcheck source=services/core-proxy/scripts/lib-release-pin.sh
source "$service_dir/scripts/lib-release-pin.sh"

verify_release_pin_bindings "$manifest" "$signature" "$public_key_file" "$work" client
pass "client release pin signature, source tag, and source ancestry verify"

cd "$repo_root"
install_file() {
    local source=$1 destination=$2 temp
    temp="$(dirname "$destination")/.$(basename "$destination").tmp.$$"
    cp "$source" "$temp"
    mv "$temp" "$destination"
}
install_file "$manifest" "$service_dir/measurements/nitro-manifest.json"
install_file "$signature" "$service_dir/measurements/nitro-manifest.sig.json"
install_file "$work/release-public-key.hex" "$service_dir/measurements/release-public-key.hex"
pass "installed the signed release pin in the working tree only"

"$BUN" scripts/generate-client-pins.ts
COTTAGE_RELEASE_BUILD=1 "$BUN" scripts/check-client-pins.ts
COTTAGE_RELEASE_BUILD=1 "$BUN" run build
pass "client release pin check and COTTAGE_RELEASE_BUILD=1 build passed"

printf '\nstage-client-release-pin passed: do not commit the installed pin files\n'
