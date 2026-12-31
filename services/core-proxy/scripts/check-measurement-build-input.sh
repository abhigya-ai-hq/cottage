#!/usr/bin/env bash
#
# Validate an owner-supplied measurement manifest as a proxy release build
# input. This is build/reproducibility metadata only, not a client trust anchor
# or connection policy; client trust uses signed release policies and pinned
# roots as documented in docs/release-trust.md.
#
# Rejects placeholder manifests, missing required inspected fields, and
# placeholder/dev/test/synthetic/fixture marker classes in every inspected
# measurement field. The raw manifest is also checked for known fixture marker
# literals. Writes the `measurements/tool inspect` fields to --inspect-out when
# requested so callers can verify source binding without a second Go run.

set -euo pipefail

service_dir=$(cd "$(dirname "$0")/.." && pwd)

fail() {
    printf 'check-measurement-build-input FAILED: %s\n' "$1" >&2
    exit 1
}

usage() {
    printf 'usage: %s --manifest <path> [--inspect-out <path>]\n' "$0" >&2
}

manifest=""
inspect_out=""
while [ $# -gt 0 ]; do
    case "$1" in
        --manifest|--inspect-out)
            [ $# -ge 2 ] || {
                usage
                fail "$1 needs a value"
            }
            if [ "$1" = "--manifest" ]; then
                manifest=$2
            else
                inspect_out=$2
            fi
            shift 2
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            usage
            fail "unknown argument: $1"
            ;;
    esac
done

[ -n "$manifest" ] || fail "--manifest is required"
[ -f "$manifest" ] || fail "measurement manifest is missing: $manifest"
manifest="$(cd "$(dirname "$manifest")" && pwd)/$(basename "$manifest")"

if [ -n "$inspect_out" ]; then
    inspect_dir=$(dirname "$inspect_out")
    mkdir -p "$inspect_dir"
    inspect_out="$(cd "$inspect_dir" && pwd)/$(basename "$inspect_out")"
fi

work=$(mktemp -d "${TMPDIR:-/tmp}/cottage-measurement-input.XXXXXX")
trap 'rm -rf "$work"' EXIT

cd "$service_dir"
GO=$(command -v go) || fail "go is not on PATH: install Go 1.27 or set PATH"
"$GO" run ./measurements/tool inspect --manifest "$manifest" \
    >"$work/manifest.inspect" 2>"$work/manifest.err" || {
    fail "measurement manifest is invalid: $(cat "$work/manifest.err")"
}

if [ -n "$inspect_out" ]; then
    cp "$work/manifest.inspect" "$inspect_out"
fi

field() {
    sed -n "s/^$1=//p" "$work/manifest.inspect" | head -1
}

placeholder=$(field placeholder)
[ "$placeholder" = "false" ] \
    || fail "measurement manifest must be non-placeholder with placeholder=false (got '${placeholder:-missing}')"

marker_pattern='(^|[^a-z0-9])(placeholder|synthetic|test[-_]?only|non[-_]?production|fixture|dev)([^a-z0-9]|$)'
for key in measurement source_revision image_sha256 oci_image_digest source_tag build_recipe_sha256; do
    value=$(field "$key")
    [ -n "$value" ] || fail "measurement manifest is missing inspected field $key"
    if grep -Eiq -- "$marker_pattern" <<<"$value"; then
        fail "measurement manifest field $key carries a placeholder/dev/test/synthetic/fixture marker: $value"
    fi
done

lockfiles=$(field lockfile_count)
case "$lockfiles" in
    ''|0|*[!0-9]*) fail "measurement manifest must carry at least one lockfile hash" ;;
esac

known_fixture_pattern='unreleased-placeholder|dev-measurement-v1|synthetic-test-release|test-only-synthetic-key|placeholder-not-a-release-key|non_production|non-production'
if grep -Eiq -- "$known_fixture_pattern" "$manifest"; then
    fail "measurement manifest carries a known placeholder/test/synthetic/fixture marker"
fi

printf 'ok: measurement manifest is non-placeholder with no dev/test/synthetic/fixture markers in inspected fields\n'
