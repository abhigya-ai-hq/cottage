#!/usr/bin/env bash
#
# Validate real release inputs, install them over the tracked placeholder pin
# files in the working tree, and run client/proxy release build checks.
#
# Required inputs (paths relative to services/core-proxy unless absolute):
#   COTTAGE_NITRO_MANIFEST            signed release manifest
#   COTTAGE_NITRO_MANIFEST_SIGNATURE  detached Ed25519 signature JSON
#   COTTAGE_RELEASE_PUBLIC_KEY_FILE   release public key (never a private key);
#                                     raw/base64/base64url/64 lowercase hex
# Optional real-world bindings, checked when supplied:
#   COTTAGE_OCI_IMAGE_DIGEST          published image digest (sha256:<64>)
#   COTTAGE_EIF_SHA256                measured EIF digest (64 lowercase hex)
#   COTTAGE_EIF_FILE                  path to the EIF file to hash and compare
#
# Installed tracked files:
#   measurements/nitro-manifest.json      exact signed manifest bytes
#   measurements/nitro-manifest.sig.json  exact signature sidecar bytes
#   measurements/release-public-key.hex   64 lowercase hex public key + newline
#   src/m1/coreProxy/pinnedManifest.generated.ts  regenerated embedded TS pins
#
# Real release pins must never be committed to the public repository. Restore
# the placeholder pin files before committing. Missing, placeholder, dev/test,
# unsigned, or invalid inputs fail closed before any file is replaced. Private
# key material is never read or printed.

set -euo pipefail

service_dir=$(cd "$(dirname "$0")/.." && pwd)
repo_root=$(cd "$service_dir/../.." && pwd)
cd "$service_dir"

fail() {
    printf 'prepare-release-pin FAILED: %s\n' "$1" >&2
    exit 1
}
pass() { printf 'ok: %s\n' "$1"; }

# shellcheck source=lib-release-pin.sh
source "$service_dir/scripts/lib-release-pin.sh"

manifest=${COTTAGE_NITRO_MANIFEST:-}
signature=${COTTAGE_NITRO_MANIFEST_SIGNATURE:-}
public_key_file=${COTTAGE_RELEASE_PUBLIC_KEY_FILE:-}
[ -n "$manifest" ] || fail "COTTAGE_NITRO_MANIFEST is required"
[ -f "$manifest" ] || fail "COTTAGE_NITRO_MANIFEST is missing: $manifest"
[ -n "$signature" ] || fail "COTTAGE_NITRO_MANIFEST_SIGNATURE is required"
[ -f "$signature" ] || fail "COTTAGE_NITRO_MANIFEST_SIGNATURE is missing: $signature"
[ -n "$public_key_file" ] || fail "COTTAGE_RELEASE_PUBLIC_KEY_FILE is required"
[ -f "$public_key_file" ] || fail "COTTAGE_RELEASE_PUBLIC_KEY_FILE is missing: $public_key_file"

# shellcheck disable=SC2034
GO=$(command -v go) || fail "go is not on PATH: install Go 1.27 or set PATH"
CARGO=$(command -v cargo) || fail "cargo is not on PATH: install Rust or set PATH"
BUN=$(command -v bun) || fail "bun is not on PATH: needed to regenerate and build client pins"

work=$(mktemp -d "${TMPDIR:-/tmp}/cottage-prepare-pin.XXXXXX")
manifest_dest="$service_dir/measurements/nitro-manifest.json"
signature_dest="$service_dir/measurements/nitro-manifest.sig.json"
key_dest="$service_dir/measurements/release-public-key.hex"
generated_dest="$repo_root/src/m1/coreProxy/pinnedManifest.generated.ts"
installed=false
succeeded=false
cleanup() {
    local status=$?
    if [ "$installed" = true ] && [ "$succeeded" != true ]; then
        cp "$work/originals/nitro-manifest.json" "$manifest_dest" 2>/dev/null || true
        cp "$work/originals/nitro-manifest.sig.json" "$signature_dest" 2>/dev/null || true
        cp "$work/originals/release-public-key.hex" "$key_dest" 2>/dev/null || true
        cp "$work/originals/pinnedManifest.generated.ts" "$generated_dest" 2>/dev/null || true
        printf 'prepare-release-pin: restored original pin files after failure\n' >&2
    fi
    rm -rf "$work"
    return "$status"
}
trap cleanup EXIT

verify_release_pin_bindings "$manifest" "$signature" "$public_key_file" "$work"
pass "release inputs verify as a non-placeholder signed release pin"

mkdir -p "$work/originals"
cp "$manifest_dest" "$work/originals/nitro-manifest.json"
cp "$signature_dest" "$work/originals/nitro-manifest.sig.json"
cp "$key_dest" "$work/originals/release-public-key.hex"
cp "$generated_dest" "$work/originals/pinnedManifest.generated.ts"

# Install only after validation succeeded. Preserve exact manifest/sidecar
# bytes; write the canonical lowercase public key hex.
install_file() {
    local source=$1 destination=$2 temp
    temp=$(dirname "$destination")/.$(basename "$destination").tmp.$$
    cp "$source" "$temp"
    mv "$temp" "$destination"
}
installed=true
install_file "$manifest" "$manifest_dest"
install_file "$signature" "$signature_dest"
install_file "$VERIFIED_KEY_HEX_FILE" "$key_dest"
pass "installed release pin files in the working tree"

(cd "$repo_root" && "$BUN" scripts/generate-client-pins.ts) \
    || fail "could not regenerate the embedded client pin module"
pass "regenerated the embedded client pin module"

# Verify the installed tracked files and generated TS module, not the
# caller's input paths.
COTTAGE_RELEASE_ALLOW_PIN_FILES_DIRTY=1 \
COTTAGE_NITRO_MANIFEST="" \
COTTAGE_NITRO_MANIFEST_SIGNATURE="" \
COTTAGE_RELEASE_PUBLIC_KEY="" \
COTTAGE_RELEASE_PUBLIC_KEY_FILE="" \
    "$service_dir/scripts/verify-release-pin.sh" \
    || fail "installed release pin did not verify"
pass "installed release pin verifies, including the generated client pin module"

(cd "$repo_root" && COTTAGE_RELEASE_BUILD=1 "$BUN" run build) \
    || fail "release client build failed with the installed pin"
pass "release client build passed with the installed pin"

# Compile against the installed tracked pin files, not caller override paths.
(cd "$service_dir" && \
    COTTAGE_NITRO_MANIFEST="" \
    COTTAGE_NITRO_MANIFEST_SIGNATURE="" \
    COTTAGE_RELEASE_PUBLIC_KEY="" \
    COTTAGE_RELEASE_PUBLIC_KEY_FILE="" \
    "$CARGO" check --locked -p cottage-local-proxy --no-default-features --features nitro --quiet) \
    || fail "Nitro local-proxy check failed with the installed pin"
pass "Nitro local-proxy build check passed with the installed pin"

succeeded=true
printf '\nprepare-release-pin passed: real release pins are installed only in the working tree; do not commit them\n'
