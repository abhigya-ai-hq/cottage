#!/usr/bin/env bash
#
# Tests for verify-release-images.sh. Uses only temporary directories and the
# public synthetic test-vector manifest; reads no private release key material.

set -euo pipefail

service_dir=$(cd "$(dirname "$0")/.." && pwd)
script="$service_dir/scripts/verify-release-images.sh"
fixture="$service_dir/measurements/test-vectors/nitro-manifest.test-release.json"

fail() {
    printf 'test-release-images FAILED: %s\n' "$1" >&2
    exit 1
}
pass() { :; }

work=$(mktemp -d "${TMPDIR:-/tmp}/cottage-release-images-test.XXXXXX")
trap 'rm -rf "$work"' EXIT

core_hex=$(printf 'e%.0s' {1..64})
other_hex=$(printf 'd%.0s' {1..64})
core="sha256:$core_hex"
other="sha256:$other_hex"

manifest="$work/manifest.json"
cp "$fixture" "$manifest"
grep -q "\"oci_image_digest\": \"$core\"" "$manifest" \
    || fail "the test-vector manifest does not carry the expected oci_image_digest"

expect_ok() {
    local label=$1
    shift
    if ! "$script" "$@" >"$work/out" 2>"$work/err"; then
        fail "$label should pass: $(cat "$work/err")"
    fi
}

expect_fail() {
    local label=$1
    shift
    if "$script" "$@" >"$work/out" 2>"$work/err"; then
        fail "$label should fail"
    fi
    [ -s "$work/err" ] || fail "$label did not report an error"
}

# Matching core with prefixed inputs passes.
expect_ok "matching prefixed core" \
    --manifest "$manifest" \
    --core-digest "$core" \
    --out "$work/image-digests.json"
grep -q "^manifest_oci_image_digest=$core$" "$work/out" || fail "summary missing manifest digest"
grep -q "^core_digest=$core$" "$work/out" || fail "summary missing core digest"
grep -q "\"core_digest\": \"$core\"" "$work/image-digests.json" \
    || fail "JSON summary missing core digest"
pass "matching prefixed core passes"

# Bare 64-hex registry digest inputs are accepted and normalized.
expect_ok "matching bare core" \
    --manifest "$manifest" \
    --core-digest "$core_hex"
grep -q "^core_digest=$core$" "$work/out" || fail "bare core digest was not normalized"
[ ! -e "$work/no-out.json" ] || fail "unexpected output file"
pass "bare core input is accepted and normalized"

# Core mismatch fails closed.
expect_fail "core mismatch" \
    --manifest "$manifest" \
    --core-digest "$other"
grep -q "does not match core image digest" "$work/err" \
    || fail "core mismatch failure did not name the core binding: $(cat "$work/err")"
pass "core mismatch fails"

# Missing required inputs or manifest digest fail closed.
expect_fail "missing manifest flag" \
    --core-digest "$core"
expect_fail "missing core flag" \
    --manifest "$manifest"
expect_fail "empty core digest" \
    --manifest "$manifest" --core-digest ""
expect_fail "missing manifest file" \
    --manifest "$work/absent.json" --core-digest "$core"

missing_digest_manifest="$work/missing-digest.json"
sed '/"oci_image_digest"/d' "$fixture" >"$missing_digest_manifest"
expect_fail "manifest missing oci_image_digest" \
    --manifest "$missing_digest_manifest" --core-digest "$core"
grep -q "oci_image_digest" "$work/err" \
    || fail "missing manifest digest failure did not explain itself: $(cat "$work/err")"

placeholder_manifest="$service_dir/measurements/nitro-manifest.json"
expect_fail "placeholder manifest" \
    --manifest "$placeholder_manifest" --core-digest "$core"
grep -q "placeholder" "$work/err" \
    || fail "placeholder manifest failure did not explain itself: $(cat "$work/err")"
pass "missing and placeholder inputs fail"

# Invalid registry digest formats fail closed.
short_hex=${core_hex:1}
long_hex="${core_hex}a"
upper_hex=$(printf 'E%.0s' {1..64})
expect_fail "short core hex" \
    --manifest "$manifest" --core-digest "sha256:$short_hex"
expect_fail "long core hex" \
    --manifest "$manifest" --core-digest "$long_hex"
expect_fail "uppercase core hex" \
    --manifest "$manifest" --core-digest "sha256:$upper_hex"
expect_fail "non-hex core digest" \
    --manifest "$manifest" --core-digest "sha256:$(printf 'g%.0s' {1..64})"
expect_fail "wrong core prefix" \
    --manifest "$manifest" --core-digest "sha512:$core_hex"
pass "invalid registry digest formats fail"

# Invalid manifest schema/digest formats fail closed; the manifest stays strict
# sha256:<64 lowercase hex> and rejects unknown fields.
bare_manifest="$work/bare-manifest.json"
sed "s/sha256:$core_hex/$core_hex/" "$fixture" >"$bare_manifest"
expect_fail "manifest digest without prefix" \
    --manifest "$bare_manifest" --core-digest "$core"
grep -q "sha256:" "$work/err" \
    || fail "bare manifest digest failure did not explain the strict format: $(cat "$work/err")"

upper_manifest="$work/upper-manifest.json"
sed "s/$core_hex/$upper_hex/" "$fixture" >"$upper_manifest"
expect_fail "manifest uppercase digest" \
    --manifest "$upper_manifest" --core-digest "$core"

unknown_field_manifest="$work/unknown-field.json"
sed 's/"version": 1,/"version": 1, "extra": true,/' "$fixture" >"$unknown_field_manifest"
expect_fail "manifest with unknown field" \
    --manifest "$unknown_field_manifest" --core-digest "$core"

short_manifest="$work/short-manifest.json"
sed "s/$core_hex/$short_hex/" "$fixture" >"$short_manifest"
expect_fail "manifest short digest" \
    --manifest "$short_manifest" --core-digest "sha256:$short_hex"
pass "invalid manifest schema/digest formats fail"

printf 'test-release-images passed\n'
