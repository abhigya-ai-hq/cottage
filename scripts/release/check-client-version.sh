#!/usr/bin/env bash
#
# Verify that a client release tag matches every version source:
#   - package.json
#   - src-tauri/tauri.conf.json
#   - src-tauri/Cargo.toml [package] version
#   - src-tauri/crates/*/Cargo.toml [package] versions (workspace members)
#   - src-tauri/Cargo.lock packages for the root crate and workspace members
#
# Usage:
#   scripts/release/check-client-version.sh <vX.Y.Z[-...]> [repo-root]
#
# Requires node (or bun) to parse JSON. Fails closed on missing or differing
# versions.

set -euo pipefail

tag=${1:-}
root=${2:-}
if [ -z "$tag" ]; then
    printf 'usage: %s <vX.Y.Z> [repo-root]\n' "$0" >&2
    exit 2
fi
if [[ ! "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([-.+][0-9A-Za-z.-]+)?$ ]]; then
    printf 'check-client-version FAILED: invalid client release tag: %s\n' "$tag" >&2
    exit 1
fi
expected=${tag#v}

if [ -z "$root" ]; then
    root=$(git rev-parse --show-toplevel 2>/dev/null || true)
fi
if [ -z "${root:-}" ] || [ ! -d "$root" ]; then
    printf 'check-client-version FAILED: repository root is missing\n' >&2
    exit 2
fi
cd "$root"

if command -v node >/dev/null 2>&1; then
    json_version() {
        node -e '
            const fs = require("node:fs");
            const value = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
            if (typeof value.version !== "string") process.exit(1);
            process.stdout.write(value.version);
        ' "$1"
    }
elif command -v bun >/dev/null 2>&1; then
    json_version() {
        bun -e '
            const value = JSON.parse(await Bun.file(Bun.argv[1]).text());
            if (typeof value.version !== "string") process.exit(1);
            process.stdout.write(value.version);
        ' "$1"
    }
else
    printf 'check-client-version FAILED: node or bun is required\n' >&2
    exit 2
fi

failures=0
fail() {
    printf 'check-client-version FAILED: %s\n' "$1" >&2
    failures=$((failures + 1))
}

package_version=$(json_version package.json) || package_version=""
if [ "$package_version" != "$expected" ]; then
    fail "package.json version '$package_version' does not match release tag $tag (expected '$expected')"
fi

tauri_version=$(json_version src-tauri/tauri.conf.json) || tauri_version=""
if [ "$tauri_version" != "$expected" ]; then
    fail "src-tauri/tauri.conf.json version '$tauri_version' does not match release tag $tag (expected '$expected')"
fi

cargo_package_field() {
    local file=$1 field=$2
    awk -v wanted="$field" '
        /^\[package\]/ { in_package = 1; next }
        /^\[/ { in_package = 0 }
        in_package && $0 ~ "^" wanted "[[:space:]]*=" {
            value = $0
            sub("^" wanted "[[:space:]]*=[[:space:]]*\"", "", value)
            sub(/".*$/, "", value)
            print value
            exit
        }
    ' "$file"
}

cargo_version=$(cargo_package_field src-tauri/Cargo.toml version)
if [ "$cargo_version" != "$expected" ]; then
    fail "src-tauri/Cargo.toml package version '$cargo_version' does not match release tag $tag (expected '$expected')"
fi

member_names=()
for member in src-tauri/crates/*/Cargo.toml; do
    [ -f "$member" ] || continue
    member_version=$(cargo_package_field "$member" version)
    member_name=$(cargo_package_field "$member" name)
    if [ -z "$member_name" ]; then
        fail "$member is missing a package name"
        continue
    fi
    member_names+=("$member_name")
    if [ "$member_version" != "$expected" ]; then
        fail "$member version '$member_version' does not match release tag $tag (expected '$expected')"
    fi
done

lock_file="src-tauri/Cargo.lock"
if [ ! -f "$lock_file" ]; then
    fail "$lock_file is missing"
else
    lock_packages=("cottage")
    for name in "${member_names[@]}"; do
        lock_packages+=("$name")
    done
    for name in "${lock_packages[@]}"; do
        lock_version=$(awk -v wanted="$name" '
            /^\[\[package\]\]/ { in_package = 1; pkg_name = ""; pkg_version = ""; next }
            /^\[/ { in_package = 0 }
            in_package && /^name[[:space:]]*=/ {
                value = $0
                sub(/^name[[:space:]]*=[[:space:]]*"/, "", value)
                sub(/".*$/, "", value)
                pkg_name = value
            }
            in_package && /^version[[:space:]]*=/ {
                value = $0
                sub(/^version[[:space:]]*=[[:space:]]*"/, "", value)
                sub(/".*$/, "", value)
                pkg_version = value
                if (pkg_name == wanted) { print pkg_version; exit }
            }
        ' "$lock_file")
        if [ -z "$lock_version" ]; then
            fail "$lock_file is missing a package entry for $name"
        elif [ "$lock_version" != "$expected" ]; then
            fail "$lock_file package $name version '$lock_version' does not match release tag $tag (expected '$expected')"
        fi
    done
fi

if [ "$failures" -ne 0 ]; then
    printf 'check-client-version FAILED: %d version mismatch(es)\n' "$failures" >&2
    exit 1
fi
printf 'ok: client version %s matches tag %s in package.json, tauri.conf.json, Cargo.toml, workspace crates, and Cargo.lock\n' \
    "$expected" "$tag"
