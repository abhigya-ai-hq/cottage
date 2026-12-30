#!/usr/bin/env bash
#
# Release-profile check for the attested proxy.
#
# A release may only be built in Nitro mode. This script builds the dev and off
# binaries as positive controls, builds the release binaries, and fails when a
# release binary still carries a dev or off trust hook. Every forbidden pattern
# has a control that proves the check can actually see it:
#
#   dev core   -> dev-measurement-v1, COTTAGE_SESSION_PRIVATE_KEY, COTTAGE_KAGI_BASE_URL
#   dev proxy  -> dev-measurement-v1, COTTAGE_DEV_ROOT
#   off core   -> COTTAGE_OFF_PRIVATE_KEY
#   off proxy  -> COTTAGE_OFF_PUBLIC_KEY
#   mock Kagi  -> Deterministic mock search result, mock_kagi_started
#
# The dev root public key has no control in a binary because no binary embeds
# it: the dev root arrives in COTTAGE_DEV_ROOT at runtime. For that pattern the
# control is the vector file, which does contain the key, so the matcher is
# proven against a real occurrence.
#
# The Nitro manifest is either the in-repo placeholder (the release proxy must
# refuse it at startup) or a non-placeholder release manifest. For a release
# manifest, this script requires a detached Ed25519 signature and the pinned
# release public key (COTTAGE_RELEASE_PUBLIC_KEY_FILE), verifies the signature
# chain with the Go tool, and only then builds the Nitro proxy with the signed
# manifest, signature, and public key embedded. It never needs the private
# signing key.

set -euo pipefail

service_dir=$(cd "$(dirname "$0")/.." && pwd)
cd "$service_dir"

work=$(mktemp -d "${TMPDIR:-/tmp}/cottage-release.XXXXXX")
trap 'rm -rf "$work"' EXIT

step() { printf '\n== %s\n' "$1"; }
fail() {
    printf 'check-release FAILED: %s\n' "$1" >&2
    exit 1
}
pass() { printf 'ok: %s\n' "$1"; }

contains() {
    # -a treats the binary as text; the pattern is a fixed string. LC_ALL=C
    # keeps a non-UTF-8 byte from turning into a locale error.
    LC_ALL=C grep -a -q -F -- "$2" "$1"
}

contains_file() {
    # Exact byte-sequence match on raw files. Convert both sides to
    # space-separated per-byte hex so NUL and newline bytes are preserved and
    # the pattern is never split into grep -f alternatives.
    local haystack=$1 pattern=$2 needle haystack_hex
    [ -s "$pattern" ] || return 1
    needle=$(LC_ALL=C od -An -v -tx1 "$pattern" | tr -s ' \n' ' ')
    [ -n "$needle" ] || return 1
    haystack_hex=$(LC_ALL=C od -An -v -tx1 "$haystack" | tr -s ' \n' ' ')
    LC_ALL=C grep -a -q -F -- "$needle" <<<"$haystack_hex"
}

forbidden_pattern() {
    # $1 binary, $2 pattern, $3 label
    if contains "$1" "$2"; then
        fail "$(basename "$1") contains the forbidden string '$2' ($3)"
    fi
}

step "locate the toolchains"
GO=$(command -v go) || fail "go is not on PATH: install Go 1.27 or set PATH"
CARGO=$(command -v cargo) || fail "cargo is not on PATH: install Rust or set PATH"
export CARGO_TERM_COLOR="${CARGO_TERM_COLOR:-never}"
pass "go: $GO"
pass "cargo: $CARGO"

step "build the dev binaries (positive control)"
"$GO" build -o "$work/core-dev" ./core/cmd/core
"$CARGO" build --locked --release -p cottage-local-proxy --no-default-features --features dev --quiet
proxy_dev="$service_dir/target/release/cottage-local-proxy"
[ -x "$proxy_dev" ] || fail "the dev proxy binary is missing"

contains "$work/core-dev" "dev-measurement-v1" \
    || fail "the dev core does not contain dev-measurement-v1: the check is not looking at the right bytes"
contains "$work/core-dev" "COTTAGE_SESSION_PRIVATE_KEY" \
    || fail "the dev core does not contain the dev key override"
contains "$proxy_dev" "dev-measurement-v1" \
    || fail "the dev proxy does not contain dev-measurement-v1: the check is not looking at the right bytes"
contains "$proxy_dev" "COTTAGE_DEV_ROOT" \
    || fail "the dev proxy does not contain COTTAGE_DEV_ROOT"
contains "$work/core-dev" "COTTAGE_KAGI_BASE_URL" \
    || fail "the dev core does not contain the dev Kagi base URL override"
"$GO" build -o "$work/mock-kagi" ./mocks/cmd/mock-kagi
contains "$work/mock-kagi" "Deterministic mock search result" \
    || fail "the mock Kagi binary does not contain the mock search marker"
contains "$work/mock-kagi" "mock_kagi_started" \
    || fail "the mock Kagi binary does not contain the mock server marker"
pass "the dev binaries carry the dev measurement, the dev hooks, and the dev Kagi override; the mock carries its markers"

step "build the off binaries (positive control for the off hooks)"
"$GO" build -tags off -o "$work/core-off" ./core/cmd/core
"$CARGO" build --locked -p cottage-local-proxy --no-default-features --features off --quiet
proxy_off="$service_dir/target/debug/cottage-local-proxy"
[ -x "$proxy_off" ] || fail "the off proxy binary is missing"

contains "$work/core-off" "COTTAGE_OFF_PRIVATE_KEY" \
    || fail "the off core does not contain COTTAGE_OFF_PRIVATE_KEY"
contains "$proxy_off" "COTTAGE_OFF_PUBLIC_KEY" \
    || fail "the off proxy does not contain COTTAGE_OFF_PUBLIC_KEY"
pass "the off binaries carry the off hooks"

step "pin the dev root seed and public key from the published vector"
vector=spec/vectors/dev-attestation.json
field() {
    sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" "$vector" | head -1
}
seed_hex=$(field root_seed_hex)
seed_b64url=$(field root_seed_b64url)
seed_b64=$(field root_seed_b64)
public_b64url=$(field root_public_key_b64)
public_b64=$(field root_public_key_b64_std)
public_hex=$(field root_public_key_hex)
for value in "$seed_hex" "$seed_b64url" "$seed_b64" \
    "$public_b64url" "$public_b64" "$public_hex"; do
    [ -n "$value" ] || fail "$vector is missing one of the root encodings"
    # The vector itself is the positive control: every pattern must match the
    # file that really contains it.
    contains "$vector" "$value" \
        || fail "a dev root pattern does not match its own vector file: $value"
done
pass "seed and public key are pinned in hex, base64url, and base64"

# Decode hex to raw bytes with bash printf alone: no optional interpreter, so
# the raw-byte checks always run. Each \ooo escape writes one byte verbatim.
hex_to_raw() {
    local hex=$1 out=$2 i byte
    : >"$out"
    for ((i = 0; i < ${#hex}; i += 2)); do
        byte=${hex:i:2}
        printf '%b' "\\$(printf '%03o' "0x$byte")" >>"$out"
    done
}
hex_to_raw "$seed_hex" "$work/seed.raw"
hex_to_raw "$public_hex" "$work/root.pub"
for raw in "$work/seed.raw" "$work/root.pub"; do
    [ "$(wc -c <"$raw" | tr -d ' ')" -eq 32 ] \
        || fail "the raw-byte decoder did not produce 32 bytes for $(basename "$raw")"
    cp "$raw" "$raw.copy"
    contains_file "$raw.copy" "$raw" \
        || fail "the raw-byte matcher does not find the bytes it just decoded"
done
# A pattern containing a newline byte must match the whole sequence, never
# split into line alternatives (which would false-pass on either fragment).
printf 'pre\npost' >"$work/newline-pattern"
printf 'aapre\npostbb' >"$work/newline-positive"
printf 'aapre xx postbb' >"$work/newline-negative"
contains_file "$work/newline-positive" "$work/newline-pattern" \
    || fail "the raw-byte matcher missed a newline-containing pattern"
if contains_file "$work/newline-negative" "$work/newline-pattern"; then
    fail "the raw-byte matcher split a newline-containing pattern into alternatives"
fi
pass "the raw seed and public key bytes are checked too (always required)"

# shellcheck source=lib-release-pin.sh
source "$service_dir/scripts/lib-release-pin.sh"

step "inspect the pinned Nitro manifest"
manifest=${COTTAGE_NITRO_MANIFEST:-measurements/nitro-manifest.json}
inspect_manifest_to_file "$manifest" "$work/manifest.inspect"
manifest_is_placeholder=$(manifest_value "$work/manifest.inspect" placeholder)
manifest_signature=""
release_public_key_file=""
if [ "$manifest_is_placeholder" = "true" ]; then
    [ "$(manifest_value "$work/manifest.inspect" measurement)" = "unreleased-placeholder" ] \
        || fail "the placeholder manifest must carry the unreleased-placeholder measurement"
    pass "the pinned Nitro manifest is the in-repo dev placeholder: a release build must refuse it"
else
    [ "$manifest_is_placeholder" = "false" ] || fail "the Nitro manifest has no valid placeholder field"
    pass "a non-placeholder Nitro manifest is pinned: a release build must verify against it"

    step "verify the signed Nitro manifest release chain"
    manifest_signature=${COTTAGE_NITRO_MANIFEST_SIGNATURE:-measurements/nitro-manifest.sig.json}
    [ -f "$manifest_signature" ] \
        || fail "the non-placeholder Nitro manifest needs a detached signature: $manifest_signature (set COTTAGE_NITRO_MANIFEST_SIGNATURE)"
    public_key_file=${COTTAGE_RELEASE_PUBLIC_KEY_FILE:-}
    [ -n "$public_key_file" ] \
        || fail "the non-placeholder Nitro manifest needs COTTAGE_RELEASE_PUBLIC_KEY_FILE (the release Ed25519 public key; never a private key)"
    verify_release_pin_bindings "$manifest" "$manifest_signature" "$public_key_file" "$work"
    # Cargo runs the build script with local-proxy/ as its working directory,
    # so pass absolute paths for the manifest and its sidecar.
    manifest="$(cd "$(dirname "$manifest")" && pwd)/$(basename "$manifest")"
    manifest_signature="$(cd "$(dirname "$manifest_signature")" && pwd)/$(basename "$manifest_signature")"
    release_public_key_file="$VERIFIED_KEY_HEX_FILE"
    pass "the Nitro manifest signature verifies against the pinned release public key"
fi

step "build the release binaries (nitro only)"
"$GO" build -tags nitro -o "$work/core-release" ./core/cmd/core
if [ "$manifest_is_placeholder" = true ]; then
    "$CARGO" build --locked --release -p cottage-local-proxy --no-default-features --features nitro --quiet
else
    # The non-placeholder release build pins the manifest, its detached
    # signature, and the release public key. No private key is needed.
    COTTAGE_NITRO_MANIFEST="$manifest" \
        COTTAGE_NITRO_MANIFEST_SIGNATURE="$manifest_signature" \
        COTTAGE_RELEASE_PUBLIC_KEY_FILE="$release_public_key_file" \
        COTTAGE_RELEASE_PUBLIC_KEY="" \
        "$CARGO" build --locked --release -p cottage-local-proxy --no-default-features --features nitro --quiet
fi
proxy_release="$service_dir/target/release/cottage-local-proxy"
[ -x "$proxy_release" ] || fail "the release proxy binary is missing"

step "the release binaries carry no dev or off trust"
for binary in "$work/core-release" "$proxy_release"; do
    forbidden_pattern "$binary" "dev-measurement-v1" "dev measurement"
    forbidden_pattern "$binary" "COTTAGE_DEV_ROOT" "dev root hook"
    forbidden_pattern "$binary" "COTTAGE_SESSION_PRIVATE_KEY" "session key override"
    forbidden_pattern "$binary" "COTTAGE_OFF_PRIVATE_KEY" "off session key override"
    forbidden_pattern "$binary" "COTTAGE_OFF_PUBLIC_KEY" "off public key hook"
    forbidden_pattern "$binary" "COTTAGE_KAGI_BASE_URL" "dev Kagi base URL override"
    forbidden_pattern "$binary" "Deterministic mock search result" "mock Kagi search marker"
    forbidden_pattern "$binary" "mock_kagi_started" "mock Kagi server marker"
    forbidden_pattern "$binary" "$seed_hex" "dev root seed (hex)"
    forbidden_pattern "$binary" "$seed_b64url" "dev root seed (base64url)"
    forbidden_pattern "$binary" "$seed_b64" "dev root seed (base64)"
    forbidden_pattern "$binary" "$public_b64url" "dev root public key (base64url)"
    forbidden_pattern "$binary" "$public_b64" "dev root public key (base64)"
    forbidden_pattern "$binary" "$public_hex" "dev root public key (hex)"
    if contains_file "$binary" "$work/seed.raw"; then
        fail "$(basename "$binary") embeds the dev root seed bytes"
    fi
    if contains_file "$binary" "$work/root.pub"; then
        fail "$(basename "$binary") embeds the dev root public key bytes"
    fi
done
pass "no dev measurement, no dev root seed or key, no key overrides, no dev Kagi override or mock marker, in either release binary"

if [ "$manifest_is_placeholder" = true ]; then
    step "the release proxy refuses the placeholder manifest"
    if COTTAGE_CORE_URL="http://127.0.0.1:1" COTTAGE_LISTEN="127.0.0.1:0" "$proxy_release" >"$work/placeholder.log" 2>&1; then
        fail "the release proxy started with the placeholder manifest"
    fi
    grep -q "startup_failed" "$work/placeholder.log" \
        || fail "the release proxy failed without reporting a startup failure: $(cat "$work/placeholder.log")"
    pass "a placeholder manifest is rejected at startup"
fi

step "the release core refuses to start without a Tinfoil key"
if COTTAGE_LISTEN="127.0.0.1:0" \
    COTTAGE_ENTITLEMENT_PUBLIC_KEY="$(printf '0%.0s' $(seq 1 43))" \
    "$work/core-release" >"$work/core.log" 2>&1; then
    fail "the release core started without a Tinfoil API key"
fi
grep -q "TINFOIL_API_KEY" "$work/core.log" \
    || fail "the release core failed for an unexpected reason: $(cat "$work/core.log")"
pass "the release core fails closed without an upstream key"

printf '\ncheck-release passed\n'
