#!/usr/bin/env bash
#
# Verify a signed Nitro release pin without needing a private signing key.
#
# Inputs (paths relative to services/core-proxy unless absolute):
#   COTTAGE_NITRO_MANIFEST            release manifest (default measurements/nitro-manifest.json)
#   COTTAGE_NITRO_MANIFEST_SIGNATURE  detached signature JSON (default measurements/nitro-manifest.sig.json)
#   COTTAGE_RELEASE_PUBLIC_KEY_FILE   public key, raw/base64/base64url/64 lowercase hex
#                                     (default measurements/release-public-key.hex)
# Optional real-world bindings, checked only when supplied:
#   COTTAGE_OCI_IMAGE_DIGEST          published image digest (sha256:<64>)
#   COTTAGE_EIF_SHA256                measured EIF digest (64 lowercase hex)
#   COTTAGE_EIF_FILE                  path to the EIF file to hash and compare
#   COTTAGE_VERIFY_CLIENT_PINS=1      also require the generated TS pin module in sync
#                                     and signed (automatic for the default tracked pins)
#   COTTAGE_RELEASE_TAG / RELEASE_TAG / RELEASING_TAG
#                                     expected proxy release tag; when unset the
#                                     unique core-proxy-v* tag at HEAD is used
#
# This script fails closed for placeholders, dev/test markers, invalid JSON,
# bad signatures, wrong keys, dirty worktrees, source_revision/source_tag
# mismatches (source_revision must equal HEAD and source_tag must equal the
# expected proxy release tag), and supplied digest mismatches. It never prints
# key material.

set -euo pipefail

service_dir=$(cd "$(dirname "$0")/.." && pwd)
cd "$service_dir"

fail() {
    printf 'verify-release-pin FAILED: %s\n' "$1" >&2
    exit 1
}
pass() { printf 'ok: %s\n' "$1"; }

# shellcheck source=lib-release-pin.sh
source "$service_dir/scripts/lib-release-pin.sh"

# shellcheck disable=SC2034
GO=$(command -v go) || fail "go is not on PATH: install Go 1.27 or set PATH"
work=$(mktemp -d "${TMPDIR:-/tmp}/cottage-verify-pin.XXXXXX")
trap 'rm -rf "$work"' EXIT

custom_inputs=false
[ -z "${COTTAGE_NITRO_MANIFEST:-}" ] || custom_inputs=true
[ -z "${COTTAGE_NITRO_MANIFEST_SIGNATURE:-}" ] || custom_inputs=true
[ -z "${COTTAGE_RELEASE_PUBLIC_KEY_FILE:-}" ] || custom_inputs=true

manifest=${COTTAGE_NITRO_MANIFEST:-measurements/nitro-manifest.json}
signature=${COTTAGE_NITRO_MANIFEST_SIGNATURE:-measurements/nitro-manifest.sig.json}
public_key_file=${COTTAGE_RELEASE_PUBLIC_KEY_FILE:-measurements/release-public-key.hex}

verify_release_pin_bindings "$manifest" "$signature" "$public_key_file" "$work" proxy
pass "release pin inputs are valid"

if [ "$custom_inputs" = false ] || [ "${COTTAGE_VERIFY_CLIENT_PINS:-}" = "1" ]; then
    BUN=$(command -v bun) || fail "bun is not on PATH: needed to verify the generated client pin module"
    repo_root=$(cd "$service_dir/../.." && pwd)
    (cd "$repo_root" && COTTAGE_RELEASE_BUILD=1 "$BUN" scripts/check-client-pins.ts) \
        || fail "the generated client pin module is out of sync or not a valid signed release pin"
    pass "generated client pin module is in sync and verifies as a signed release pin"
else
    pass "custom pin inputs verified; run bun scripts/generate-client-pins.ts and COTTAGE_RELEASE_BUILD=1 bun scripts/check-client-pins.ts after installing"
fi

printf '\nverify-release-pin passed\n'
