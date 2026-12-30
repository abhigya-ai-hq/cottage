#!/usr/bin/env bash
#
# Tests for scripts/release/check-client-version.sh using temporary fixtures.

set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
SCRIPT="$ROOT/scripts/release/check-client-version.sh"

work=$(mktemp -d "${TMPDIR:-/tmp}/cottage-client-version-test.XXXXXX")
trap 'rm -rf "$work"' EXIT

make_fixture() {
    local dir=$1
    mkdir -p "$dir/src-tauri/crates/cottage-agent"
    printf '{"version":"1.2.3"}\n' >"$dir/package.json"
    printf '{"version":"1.2.3"}\n' >"$dir/src-tauri/tauri.conf.json"
    cat >"$dir/src-tauri/Cargo.toml" <<'EOF'
[package]
name = "cottage"
version = "1.2.3"

[workspace]
members = ["crates/*"]
EOF
    cat >"$dir/src-tauri/crates/cottage-agent/Cargo.toml" <<'EOF'
[package]
name = "cottage-agent"
version = "1.2.3"
EOF
    cat >"$dir/src-tauri/Cargo.lock" <<'EOF'
[[package]]
name = "cottage"
version = "1.2.3"

[[package]]
name = "cottage-agent"
version = "1.2.3"
EOF
}

expect_ok() {
    local label=$1 dir=$2
    if ! bash "$SCRIPT" v1.2.3 "$dir" >"$work/out" 2>"$work/err"; then
        printf 'FAIL: %s should pass: %s\n' "$label" "$(cat "$work/err")" >&2
        exit 1
    fi
}

expect_fail() {
    local label=$1 dir=$2
    if bash "$SCRIPT" v1.2.3 "$dir" >"$work/out" 2>"$work/err"; then
        printf 'FAIL: %s should fail\n' "$label" >&2
        exit 1
    fi
    [ -s "$work/err" ] || {
        printf 'FAIL: %s did not explain the failure\n' "$label" >&2
        exit 1
    }
}

fixture="$work/pass"
make_fixture "$fixture"
expect_ok "matching versions" "$fixture"

cp -R "$fixture" "$work/package"
sed -i.bak 's/1.2.3/1.2.4/' "$work/package/package.json"
expect_fail "package.json mismatch" "$work/package"

cp -R "$fixture" "$work/tauri"
sed -i.bak 's/1.2.3/1.2.4/' "$work/tauri/src-tauri/tauri.conf.json"
expect_fail "tauri.conf.json mismatch" "$work/tauri"

cp -R "$fixture" "$work/cargo"
sed -i.bak 's/version = "1.2.3"/version = "1.2.4"/' "$work/cargo/src-tauri/crates/cottage-agent/Cargo.toml"
expect_fail "workspace crate mismatch" "$work/cargo"

cp -R "$fixture" "$work/lock"
sed -i.bak '3s/1.2.3/1.2.4/' "$work/lock/src-tauri/Cargo.lock"
expect_fail "Cargo.lock mismatch" "$work/lock"

cp -R "$fixture" "$work/tag"
sed -i.bak 's/1.2.3/1.2.3/' "$work/tag/package.json"
if bash "$SCRIPT" v1.2.4 "$work/tag" >"$work/out" 2>"$work/err"; then
    printf 'FAIL: tag mismatch should fail\n' >&2
    exit 1
fi

printf 'test-client-version passed\n'
