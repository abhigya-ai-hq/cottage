#!/usr/bin/env bash
# shellcheck disable=SC2030,SC2031
#
# Negative and guard tests for the release-pin shell helpers. Uses only
# temporary directories and the public synthetic test vector; reads no private
# release key material.
#
# Test cases intentionally assign service_dir inside subshells to exercise
# scripts against isolated temporary repositories.

set -euo pipefail

service_dir=$(cd "$(dirname "$0")/.." && pwd)
cd "$service_dir"

GO=$(command -v go)
fail() {
    printf 'test-release-pin-guards FAILED: %s\n' "$1" >&2
    exit 1
}
pass() { :; }

# shellcheck source=lib-release-pin.sh
source "$service_dir/scripts/lib-release-pin.sh"

work=$(mktemp -d "${TMPDIR:-/tmp}/cottage-pin-guards.XXXXXX")
trap 'rm -rf "$work"' EXIT

# The public test-vector key must never be accepted as a release anchor even
# when the manifest is a valid non-placeholder release-looking payload signed
# by the adjoining public test seed.
if ( canonical_public_key_hex \
    "$service_dir/measurements/test-vectors/test-release-public-key.hex" \
    "$work/test-key.hex" ) >"$work/test-key.log" 2>&1; then
    fail "the public test-vector key was accepted as a release public key"
fi
grep -q "test-vector" "$work/test-key.log" \
    || fail "the test-vector key rejection did not explain itself: $(cat "$work/test-key.log")"
pass "public test-vector key is rejected"

# The full release verify script must reject the same key before any build.
if COTTAGE_NITRO_MANIFEST="$service_dir/measurements/test-vectors/nitro-manifest.test-release.json" \
    COTTAGE_NITRO_MANIFEST_SIGNATURE="$service_dir/measurements/test-vectors/nitro-manifest.test-release.sig.json" \
    COTTAGE_RELEASE_PUBLIC_KEY_FILE="$service_dir/measurements/test-vectors/test-release-public-key.hex" \
    "$service_dir/scripts/verify-release-pin.sh" >"$work/verify.log" 2>&1; then
    fail "verify-release-pin accepted the public test-vector key"
fi
grep -q "test-vector" "$work/verify.log" \
    || fail "verify-release-pin did not report the test-vector key: $(cat "$work/verify.log")"
pass "verify-release-pin rejects the public test-vector key"

# Clean-worktree guard: a clean committed worktree passes; an untracked or
# modified file fails; only the four installed pin paths are allowed when the
# prepare script opts in after installation.
repo="$work/repo"
mkdir -p "$repo/services/core-proxy/measurements" "$repo/src/m1/coreProxy"
git -C "$repo" init -q
git -C "$repo" config user.email guard-test@example.invalid
git -C "$repo" config user.name "Guard Test"
printf 'placeholder\n' >"$repo/services/core-proxy/measurements/nitro-manifest.json"
printf 'placeholder\n' >"$repo/services/core-proxy/measurements/nitro-manifest.sig.json"
printf 'placeholder\n' >"$repo/services/core-proxy/measurements/release-public-key.hex"
printf 'placeholder\n' >"$repo/src/m1/coreProxy/pinnedManifest.generated.ts"
git -C "$repo" add -A
git -C "$repo" commit -qm fixture

release_pin_lib="$service_dir/scripts/lib-release-pin.sh"
run_clean_check() {
    (
        fail() { printf '%s\n' "$1" >&2; exit 1; }
        pass() { :; }
        # shellcheck source=lib-release-pin.sh
        source "$release_pin_lib"
        service_dir="$repo"
        require_clean_release_worktree
    )
}

run_clean_check >"$work/clean.log" 2>&1 \
    || fail "clean committed worktree was rejected: $(cat "$work/clean.log")"
pass "clean committed worktree passes"

printf 'uncommitted\n' >"$repo/untracked.txt"
if run_clean_check >"$work/dirty.log" 2>&1; then
    fail "dirty worktree with an untracked file was accepted"
fi
grep -q "dirty" "$work/dirty.log" \
    || fail "dirty worktree rejection did not explain itself: $(cat "$work/dirty.log")"
rm "$repo/untracked.txt"
pass "dirty worktree is rejected"

printf 'real pin\n' >"$repo/services/core-proxy/measurements/nitro-manifest.json"
if run_clean_check >"$work/pin-dirty.log" 2>&1; then
    fail "dirty worktree was accepted without the post-install pin allowance"
fi
if ! COTTAGE_RELEASE_ALLOW_PIN_FILES_DIRTY=1 run_clean_check >"$work/pin-allowed.log" 2>&1; then
    fail "post-install pin allowance rejected only pin file changes: $(cat "$work/pin-allowed.log")"
fi
printf 'unrelated\n' >"$repo/src/m1/coreProxy/pinnedManifest.generated.ts"
printf 'placeholder\n' >"$repo/services/core-proxy/measurements/nitro-manifest.sig.json"
git -C "$repo" checkout -- services/core-proxy/measurements/nitro-manifest.sig.json
printf 'unrelated\n' >"$repo/README.local"
if COTTAGE_RELEASE_ALLOW_PIN_FILES_DIRTY=1 run_clean_check >"$work/pin-unrelated.log" 2>&1; then
    fail "post-install pin allowance accepted unrelated changes"
fi
rm "$repo/README.local"
pass "only installed pin paths are allowed when post-install allowance is set"

# Client pin staging must call the shared verification: the public test-vector
# key is rejected before any install.
repo_root=$(cd "$service_dir/../.." && pwd)
if COTTAGE_NITRO_MANIFEST="$service_dir/measurements/test-vectors/nitro-manifest.test-release.json" \
    COTTAGE_NITRO_MANIFEST_SIGNATURE="$service_dir/measurements/test-vectors/nitro-manifest.test-release.sig.json" \
    COTTAGE_RELEASE_PUBLIC_KEY_FILE="$service_dir/measurements/test-vectors/test-release-public-key.hex" \
    "$repo_root/scripts/release/stage-client-release-pin.sh" >"$work/stage-test-vector.log" 2>&1; then
    fail "stage-client-release-pin accepted the public test-vector key"
fi
grep -q "test-vector" "$work/stage-test-vector.log" \
    || fail "stage-client-release-pin did not report the test-vector key: $(cat "$work/stage-test-vector.log")"
pass "stage-client-release-pin uses shared verification and rejects the test-vector key"

# Full release verification rejects a placeholder manifest even with a
# syntactically valid non-test-vector key.
printf '{"version":1,"measurement":"unreleased-placeholder","placeholder":true,"pcrs":{}}\n' \
    >"$work/placeholder.json"
printf '{}\n' >"$work/placeholder.sig.json"
printf '%064d\n' 0 | tr '0' '1' >"$work/synthetic-key.hex"
if COTTAGE_NITRO_MANIFEST="$work/placeholder.json" \
    COTTAGE_NITRO_MANIFEST_SIGNATURE="$work/placeholder.sig.json" \
    COTTAGE_RELEASE_PUBLIC_KEY_FILE="$work/synthetic-key.hex" \
    "$service_dir/scripts/verify-release-pin.sh" >"$work/verify-placeholder.log" 2>&1; then
    fail "verify-release-pin accepted a placeholder manifest"
fi
grep -q "placeholder" "$work/verify-placeholder.log" \
    || fail "verify-release-pin did not explain the placeholder rejection: $(cat "$work/verify-placeholder.log")"
pass "verify-release-pin rejects placeholder manifests"

# Git binding fixtures for client and proxy modes. These are synthetic repos in
# a temporary directory only; the release scripts never select test fixtures.
binding_repo="$work/binding-repo"
mkdir -p "$binding_repo"
git -C "$binding_repo" init -q
git -C "$binding_repo" config user.email guard-test@example.invalid
git -C "$binding_repo" config user.name "Guard Test"
printf 'a\n' >"$binding_repo/file.txt"
git -C "$binding_repo" add file.txt
git -C "$binding_repo" commit -qm "source commit A"
commit_a=$(git -C "$binding_repo" rev-parse HEAD)
git -C "$binding_repo" tag core-proxy-v0.1.0
printf 'b\n' >"$binding_repo/file.txt"
git -C "$binding_repo" commit -qam "source commit B"
commit_b=$(git -C "$binding_repo" rev-parse HEAD)
git -C "$binding_repo" tag -a core-proxy-v0.2.0 -m "annotated proxy tag"
printf 'c\n' >"$binding_repo/file.txt"
git -C "$binding_repo" commit -qam "client commit C"
commit_c=$(git -C "$binding_repo" rev-parse HEAD)
git -C "$binding_repo" tag v1.0.0
short_a=${commit_a:0:7}
short_b=${commit_b:0:7}
short_c=${commit_c:0:7}

run_source_binding() {
    local repo=$1 rev=$2 tag=$3 mode=$4
    (
        fail() { printf '%s\n' "$1" >&2; exit 1; }
        pass() { :; }
        # shellcheck source=lib-release-pin.sh
        source "$release_pin_lib"
        service_dir="$repo"
        verify_release_pin_source_binding "$rev" "$tag" "$mode"
    )
}

expect_binding_pass() {
    local label=$1 repo=$2 rev=$3 tag=$4 mode=$5
    if ! run_source_binding "$repo" "$rev" "$tag" "$mode" >"$work/binding.log" 2>&1; then
        fail "$label was rejected: $(cat "$work/binding.log")"
    fi
    pass "$label"
}

expect_binding_reject() {
    local label=$1 repo=$2 rev=$3 tag=$4 mode=$5 pattern=$6
    if run_source_binding "$repo" "$rev" "$tag" "$mode" >"$work/binding.log" 2>&1; then
        fail "$label was accepted"
    fi
    grep -q "$pattern" "$work/binding.log" \
        || fail "$label rejection did not explain itself ($pattern): $(cat "$work/binding.log")"
    pass "$label"
}

# Client mode: source commit may be an ancestor of client HEAD, with a
# lightweight tag, an annotated tag, or a short source_revision SHA. Client
# v* tag on HEAD is independent of the proxy source_tag.
expect_binding_pass "client allows later HEAD with lightweight tag and short SHA" \
    "$binding_repo" "$short_a" "core-proxy-v0.1.0" client
expect_binding_pass "client allows later HEAD with annotated tag and short SHA" \
    "$binding_repo" "$short_b" "core-proxy-v0.2.0" client
expect_binding_reject "client rejects source_tag pointing at another commit" \
    "$binding_repo" "$commit_a" "core-proxy-v0.2.0" client "resolves to"
expect_binding_reject "client rejects a tagless/missing source_tag" \
    "$binding_repo" "$commit_c" "core-proxy-v0.9.9" client "tagless or missing"
expect_binding_reject "client rejects an invalid source_tag name" \
    "$binding_repo" "$commit_c" "../core-proxy-v0.1.0" client "valid git tag name"
expect_binding_reject "client rejects an invalid tag name" \
    "$binding_repo" "$commit_c" "core-proxy-v0.1.0..bad" client "valid git tag name"

# A descendant source commit is not an ancestor of client HEAD.
git -C "$binding_repo" checkout -qb future "$commit_c"
printf 'd\n' >"$binding_repo/file.txt"
git -C "$binding_repo" commit -qam "future client commit D"
commit_d=$(git -C "$binding_repo" rev-parse HEAD)
git -C "$binding_repo" tag core-proxy-v0.9.9
git -C "$binding_repo" checkout -q -
expect_binding_reject "client rejects a source commit after client HEAD" \
    "$binding_repo" "${commit_d:0:7}" "core-proxy-v0.9.9" client "not an ancestor"

# Dirty worktree is rejected in client mode even for an otherwise valid pin.
printf 'dirty\n' >"$binding_repo/untracked.txt"
expect_binding_reject "client rejects dirty worktree" \
    "$binding_repo" "$short_a" "core-proxy-v0.1.0" client "dirty"
rm "$binding_repo/untracked.txt"

# Proxy mode: manifest source_revision must equal HEAD and source_tag must be
# the expected proxy release tag exactly.
expect_binding_reject "proxy rejects a later HEAD than source_revision" \
    "$binding_repo" "$short_a" "core-proxy-v0.1.0" proxy "does not match git HEAD"
git -C "$binding_repo" tag core-proxy-v0.3.0
git -C "$binding_repo" tag -a core-proxy-v0.4.0 -m "second proxy tag"
COTTAGE_RELEASE_TAG=core-proxy-v0.3.0 run_source_binding \
    "$binding_repo" "$short_c" "core-proxy-v0.3.0" proxy >"$work/binding.log" 2>&1 \
    || fail "proxy exact HEAD/tag was rejected: $(cat "$work/binding.log")"
pass "proxy accepts exact HEAD with short SHA and expected tag"
COTTAGE_RELEASE_TAG=core-proxy-v0.4.0 run_source_binding \
    "$binding_repo" "$commit_c" "core-proxy-v0.4.0" proxy >"$work/binding.log" 2>&1 \
    || fail "proxy annotated tag exact HEAD was rejected: $(cat "$work/binding.log")"
pass "proxy accepts annotated expected tag"
if COTTAGE_RELEASE_TAG=core-proxy-v0.3.0 run_source_binding \
    "$binding_repo" "$short_c" "core-proxy-v0.4.0" proxy >"$work/binding.log" 2>&1; then
    fail "proxy accepted a wrong multiple-tag selection"
fi
grep -q "does not match expected release tag" "$work/binding.log" \
    || fail "proxy wrong tag rejection did not explain itself: $(cat "$work/binding.log")"
pass "proxy rejects wrong tag selection when HEAD has multiple tags"
if run_source_binding "$binding_repo" "$short_c" "core-proxy-v0.3.0" proxy >"$work/binding.log" 2>&1; then
    fail "proxy accepted an ambiguous untagged expectation"
fi
grep -q "multiple core-proxy-v" "$work/binding.log" \
    || fail "proxy ambiguous expected tag did not explain itself: $(cat "$work/binding.log")"
pass "proxy rejects ambiguous expected tag when HEAD has multiple proxy tags"
if COTTAGE_RELEASE_TAG=core-proxy-v0.3.0 run_source_binding \
    "$binding_repo" "$short_a" "core-proxy-v0.1.0" proxy >"$work/binding.log" 2>&1; then
    fail "proxy accepted source_revision that is not HEAD"
fi
grep -q "does not match git HEAD" "$work/binding.log" \
    || fail "proxy source_revision rejection did not explain itself: $(cat "$work/binding.log")"
pass "proxy rejects source_revision behind HEAD even with matching tag"

# End-to-end script tests: generate an ephemeral synthetic Ed25519 key in the
# test harness, sign a synthetic manifest, and exercise the real
# verify-release-pin.sh and stage-client-release-pin.sh entry points. These
# fixtures live only in this temporary directory and are never selectable by a
# release workflow.
# shellcheck disable=SC2034
BUN=$(command -v bun) || fail "bun is not on PATH: needed for client pin staging tests"

keygen_dir="$work/keygen"
mkdir -p "$keygen_dir"
cat >"$keygen_dir/main.go" <<'EOF'
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"os"
)

func main() {
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		panic(err)
	}
	if err := os.WriteFile(os.Args[1], private.Seed(), 0o600); err != nil {
		panic(err)
	}
	fmt.Print(hex.EncodeToString(public))
}
EOF
printf 'module guard-keygen\n\ngo 1.22\n' >"$keygen_dir/go.mod"
fixture_seed="$work/synthetic-fixture.seed"
fixture_pub_hex=$(cd "$keygen_dir" && "$GO" run . "$fixture_seed") || fail "could not generate synthetic fixture key"
[ "${#fixture_pub_hex}" -eq 64 ] || fail "synthetic fixture key did not produce 64 hex characters"

e2e_tool_service="$work/e2e-tool-service"
mkdir -p "$e2e_tool_service/measurements/tool"
cp "$service_dir/measurements/tool/"*.go "$e2e_tool_service/measurements/tool/"
printf 'module guard-fixture-tool\n\ngo 1.27\n' >"$e2e_tool_service/go.mod"

write_and_sign_fixture() {
    local dir=$1 revision=$2 tag=$3
    local image recipe lockfiles pcr
    image=$(printf 'cc%.0s' {1..32})
    recipe=$(printf '12%.0s' {1..32})
    lockfiles=$(printf '34%.0s' {1..32})
    pcr=$(printf 'ab%.0s' {1..48})
    mkdir -p "$dir"
    cat >"$dir/manifest.json" <<EOF
{
  "version": 1,
  "measurement": "release-guard-fixture-2026-01",
  "placeholder": false,
  "source_revision": "$revision",
  "image_sha256": "$image",
  "oci_image_digest": "sha256:$image",
  "source_tag": "$tag",
  "build_recipe_sha256": "$recipe",
  "lockfile_hashes": {
    "bun.lock": "$lockfiles"
  },
  "pcrs": {
    "0": "$pcr",
    "1": "$pcr",
    "2": "$pcr"
  }
}
EOF
    (cd "$e2e_tool_service" && \
        COTTAGE_RELEASE_SIGNING_KEY_FILE="$fixture_seed" \
        "$GO" run ./measurements/tool sign \
            --manifest "$dir/manifest.json" \
            --out "$dir/signature.json" \
            --key-id "release-guard-fixture-2026-01" >/dev/null) \
        || fail "could not sign synthetic fixture manifest"
    printf '%s\n' "$fixture_pub_hex" >"$dir/public-key.hex"
}

# Verify-release-pin end-to-end: a valid signed proxy pin at HEAD with the
# expected tag passes; a wrong expected tag and a moved HEAD fail closed.
verify_e2e="$work/verify-e2e-repo"
mkdir -p "$verify_e2e/services/core-proxy/scripts" \
    "$verify_e2e/services/core-proxy/measurements/tool"
cp "$service_dir/scripts/verify-release-pin.sh" "$verify_e2e/services/core-proxy/scripts/"
cp "$service_dir/scripts/lib-release-pin.sh" "$verify_e2e/services/core-proxy/scripts/"
cp "$service_dir/measurements/tool/"*.go "$verify_e2e/services/core-proxy/measurements/tool/"
printf 'module guard-fixture-tool\n\ngo 1.27\n' >"$verify_e2e/services/core-proxy/go.mod"
git -C "$verify_e2e" init -q
git -C "$verify_e2e" config user.email guard-test@example.invalid
git -C "$verify_e2e" config user.name "Guard Test"
printf 'fixture\n' >"$verify_e2e/file.txt"
git -C "$verify_e2e" add -A
git -C "$verify_e2e" commit -qm "fixture source commit"
verify_commit=$(git -C "$verify_e2e" rev-parse HEAD)
git -C "$verify_e2e" tag core-proxy-v1.2.3
write_and_sign_fixture "$work/verify-pin" "$verify_commit" "core-proxy-v1.2.3"
if ! COTTAGE_NITRO_MANIFEST="$work/verify-pin/manifest.json" \
    COTTAGE_NITRO_MANIFEST_SIGNATURE="$work/verify-pin/signature.json" \
    COTTAGE_RELEASE_PUBLIC_KEY_FILE="$work/verify-pin/public-key.hex" \
    COTTAGE_RELEASE_TAG=core-proxy-v1.2.3 \
    "$verify_e2e/services/core-proxy/scripts/verify-release-pin.sh" >"$work/verify-e2e-ok.log" 2>&1; then
    fail "verify-release-pin e2e positive failed: $(cat "$work/verify-e2e-ok.log")"
fi
grep -q "verify-release-pin passed" "$work/verify-e2e-ok.log" \
    || fail "verify-release-pin e2e positive did not report success: $(cat "$work/verify-e2e-ok.log")"
pass "verify-release-pin accepts a signed proxy pin at HEAD with expected tag"
if COTTAGE_NITRO_MANIFEST="$work/verify-pin/manifest.json" \
    COTTAGE_NITRO_MANIFEST_SIGNATURE="$work/verify-pin/signature.json" \
    COTTAGE_RELEASE_PUBLIC_KEY_FILE="$work/verify-pin/public-key.hex" \
    COTTAGE_RELEASE_TAG=core-proxy-v9.9.9 \
    "$verify_e2e/services/core-proxy/scripts/verify-release-pin.sh" >"$work/verify-e2e-tag.log" 2>&1; then
    fail "verify-release-pin e2e accepted a wrong expected release tag"
fi
grep -q "does not match expected release tag" "$work/verify-e2e-tag.log" \
    || fail "verify-release-pin e2e wrong-tag rejection did not explain itself: $(cat "$work/verify-e2e-tag.log")"
pass "verify-release-pin rejects a wrong expected release tag"
printf 'second\n' >>"$verify_e2e/file.txt"
git -C "$verify_e2e" commit -qam "moved HEAD"
if COTTAGE_NITRO_MANIFEST="$work/verify-pin/manifest.json" \
    COTTAGE_NITRO_MANIFEST_SIGNATURE="$work/verify-pin/signature.json" \
    COTTAGE_RELEASE_PUBLIC_KEY_FILE="$work/verify-pin/public-key.hex" \
    COTTAGE_RELEASE_TAG=core-proxy-v1.2.3 \
    "$verify_e2e/services/core-proxy/scripts/verify-release-pin.sh" >"$work/verify-e2e-head.log" 2>&1; then
    fail "verify-release-pin e2e accepted a manifest for a previous HEAD"
fi
grep -q "does not match git HEAD" "$work/verify-e2e-head.log" \
    || fail "verify-release-pin e2e moved-HEAD rejection did not explain itself: $(cat "$work/verify-e2e-head.log")"
pass "verify-release-pin rejects a manifest whose source_revision is not HEAD"

# Stage-client-release-pin end-to-end: a signed manifest whose source commit
# is an ancestor of client HEAD and whose source_tag is an independent
# core-proxy tag is staged and verified; dirty worktree, tagless, wrong-commit,
# and non-ancestor cases fail closed.
stage_e2e="$work/stage-e2e-repo"
mkdir -p "$stage_e2e/scripts/release" \
    "$stage_e2e/services/core-proxy/scripts" \
    "$stage_e2e/services/core-proxy/measurements/tool" \
    "$stage_e2e/src/m1/coreProxy"
cp "$repo_root/scripts/release/stage-client-release-pin.sh" "$stage_e2e/scripts/release/"
cp "$service_dir/scripts/lib-release-pin.sh" "$stage_e2e/services/core-proxy/scripts/"
cp "$service_dir/measurements/tool/"*.go "$stage_e2e/services/core-proxy/measurements/tool/"
printf 'module guard-fixture-tool\n\ngo 1.27\n' >"$stage_e2e/services/core-proxy/go.mod"
cp "$repo_root/scripts/generate-client-pins.ts" "$repo_root/scripts/client-pins.ts" \
    "$repo_root/scripts/check-client-pins.ts" "$stage_e2e/scripts/"
cp "$repo_root/src/m1/coreProxy/nitro.ts" "$repo_root/src/m1/coreProxy/bytes.ts" \
    "$repo_root/src/m1/coreProxy/strictJson.ts" "$repo_root/src/m1/coreProxy/errors.ts" \
    "$stage_e2e/src/m1/coreProxy/"
cp "$service_dir/measurements/nitro-manifest.json" \
    "$service_dir/measurements/nitro-manifest.sig.json" \
    "$service_dir/measurements/release-public-key.hex" \
    "$stage_e2e/services/core-proxy/measurements/"
cp "$repo_root/src/m1/coreProxy/pinnedManifest.generated.ts" "$stage_e2e/src/m1/coreProxy/"
cat >"$stage_e2e/package.json" <<'EOF'
{
  "name": "stage-fixture",
  "private": true,
  "type": "module",
  "scripts": {
    "build": "bun scripts/check-client-pins.ts"
  }
}
EOF
node_modules_dir=""
search_dir="$repo_root"
while [ "$search_dir" != "/" ] && [ -n "$search_dir" ]; do
    if [ -d "$search_dir/node_modules" ]; then
        node_modules_dir="$search_dir/node_modules"
        break
    fi
    search_dir=$(dirname "$search_dir")
done
if [ -n "$node_modules_dir" ]; then
    ln -s "$node_modules_dir" "$stage_e2e/node_modules"
fi
git -C "$stage_e2e" init -q
git -C "$stage_e2e" config user.email guard-test@example.invalid
git -C "$stage_e2e" config user.name "Guard Test"
git -C "$stage_e2e" add -A
git -C "$stage_e2e" commit -qm "placeholder base"
stage_source=$(git -C "$stage_e2e" rev-parse HEAD)
git -C "$stage_e2e" tag core-proxy-v2.3.4
printf 'client release head\n' >"$stage_e2e/client-release.txt"
git -C "$stage_e2e" add client-release.txt
git -C "$stage_e2e" commit -qm "client release head"
stage_head=$(git -C "$stage_e2e" rev-parse HEAD)
git -C "$stage_e2e" tag v9.9.9
write_and_sign_fixture "$work/stage-pin" "$stage_source" "core-proxy-v2.3.4"
if ! COTTAGE_NITRO_MANIFEST="$work/stage-pin/manifest.json" \
    COTTAGE_NITRO_MANIFEST_SIGNATURE="$work/stage-pin/signature.json" \
    COTTAGE_RELEASE_PUBLIC_KEY_FILE="$work/stage-pin/public-key.hex" \
    "$stage_e2e/scripts/release/stage-client-release-pin.sh" >"$work/stage-e2e-ok.log" 2>&1; then
    fail "stage-client-release-pin e2e positive failed: $(cat "$work/stage-e2e-ok.log")"
fi
grep -q "stage-client-release-pin passed" "$work/stage-e2e-ok.log" \
    || fail "stage-client-release-pin e2e positive did not report success: $(cat "$work/stage-e2e-ok.log")"
cmp -s "$work/stage-pin/manifest.json" "$stage_e2e/services/core-proxy/measurements/nitro-manifest.json" \
    || fail "stage-client-release-pin did not install the exact signed manifest"
cmp -s "$work/stage-pin/signature.json" "$stage_e2e/services/core-proxy/measurements/nitro-manifest.sig.json" \
    || fail "stage-client-release-pin did not install the exact signature"
cmp -s "$work/stage-pin/public-key.hex" "$stage_e2e/services/core-proxy/measurements/release-public-key.hex" \
    || fail "stage-client-release-pin did not install the canonical public key"
pass "stage-client-release-pin accepts a signed pin from an ancestor source commit with independent tags"

git -C "$stage_e2e" checkout -- .
printf 'dirty\n' >"$stage_e2e/untracked.txt"
if COTTAGE_NITRO_MANIFEST="$work/stage-pin/manifest.json" \
    COTTAGE_NITRO_MANIFEST_SIGNATURE="$work/stage-pin/signature.json" \
    COTTAGE_RELEASE_PUBLIC_KEY_FILE="$work/stage-pin/public-key.hex" \
    "$stage_e2e/scripts/release/stage-client-release-pin.sh" >"$work/stage-e2e-dirty.log" 2>&1; then
    fail "stage-client-release-pin e2e accepted a dirty worktree"
fi
grep -q "dirty" "$work/stage-e2e-dirty.log" \
    || fail "stage-client-release-pin e2e dirty rejection did not explain itself: $(cat "$work/stage-e2e-dirty.log")"
rm "$stage_e2e/untracked.txt"
pass "stage-client-release-pin rejects a dirty worktree through the script"

write_and_sign_fixture "$work/stage-pin-tagless" "$stage_source" "core-proxy-v8.8.8"
if COTTAGE_NITRO_MANIFEST="$work/stage-pin-tagless/manifest.json" \
    COTTAGE_NITRO_MANIFEST_SIGNATURE="$work/stage-pin-tagless/signature.json" \
    COTTAGE_RELEASE_PUBLIC_KEY_FILE="$work/stage-pin-tagless/public-key.hex" \
    "$stage_e2e/scripts/release/stage-client-release-pin.sh" >"$work/stage-e2e-tagless.log" 2>&1; then
    fail "stage-client-release-pin e2e accepted a tagless manifest"
fi
grep -q "tagless or missing" "$work/stage-e2e-tagless.log" \
    || fail "stage-client-release-pin e2e tagless rejection did not explain itself: $(cat "$work/stage-e2e-tagless.log")"
pass "stage-client-release-pin rejects a tagless source_tag through the script"

git -C "$stage_e2e" tag core-proxy-v8.8.9 "$stage_head"
write_and_sign_fixture "$work/stage-pin-wrongtag" "$stage_source" "core-proxy-v8.8.9"
if COTTAGE_NITRO_MANIFEST="$work/stage-pin-wrongtag/manifest.json" \
    COTTAGE_NITRO_MANIFEST_SIGNATURE="$work/stage-pin-wrongtag/signature.json" \
    COTTAGE_RELEASE_PUBLIC_KEY_FILE="$work/stage-pin-wrongtag/public-key.hex" \
    "$stage_e2e/scripts/release/stage-client-release-pin.sh" >"$work/stage-e2e-wrongtag.log" 2>&1; then
    fail "stage-client-release-pin e2e accepted a source_tag pointing at another commit"
fi
grep -q "resolves to" "$work/stage-e2e-wrongtag.log" \
    || fail "stage-client-release-pin e2e wrong-tag rejection did not explain itself: $(cat "$work/stage-e2e-wrongtag.log")"
pass "stage-client-release-pin rejects a source_tag that resolves to another commit"

git -C "$stage_e2e" tag core-proxy-v8.9.0 "$stage_head"
write_and_sign_fixture "$work/stage-pin-nonancestor" "$stage_head" "core-proxy-v8.9.0"
git -C "$stage_e2e" checkout -q "$stage_source"
if COTTAGE_NITRO_MANIFEST="$work/stage-pin-nonancestor/manifest.json" \
    COTTAGE_NITRO_MANIFEST_SIGNATURE="$work/stage-pin-nonancestor/signature.json" \
    COTTAGE_RELEASE_PUBLIC_KEY_FILE="$work/stage-pin-nonancestor/public-key.hex" \
    "$stage_e2e/scripts/release/stage-client-release-pin.sh" >"$work/stage-e2e-nonancestor.log" 2>&1; then
    fail "stage-client-release-pin e2e accepted a source commit after client HEAD"
fi
grep -q "not an ancestor" "$work/stage-e2e-nonancestor.log" \
    || fail "stage-client-release-pin e2e ancestry rejection did not explain itself: $(cat "$work/stage-e2e-nonancestor.log")"
pass "stage-client-release-pin rejects a source commit that is not an ancestor of client HEAD"

printf 'release pin guard tests passed\n'
