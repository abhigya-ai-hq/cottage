#!/usr/bin/env bash
#
# Assert that the checked-out HEAD is exactly the commit named by the release
# tag. Release checkouts use fully qualified refs/tags/<tag> refs; this guard
# catches any mismatch before a workflow consumes protected release inputs or
# builds/publishes artifacts.

set -euo pipefail

tag=${1:-${RELEASE_TAG:-}}
if [ -z "$tag" ]; then
    printf 'assert-release-tag FAILED: release tag is required\n' >&2
    exit 2
fi

root=$(git rev-parse --show-toplevel 2>/dev/null || true)
if [ -z "${root:-}" ]; then
    printf 'assert-release-tag FAILED: not inside a Git repository\n' >&2
    exit 2
fi

expected=$(git -C "$root" rev-parse --verify "refs/tags/$tag^{commit}") || {
    printf 'assert-release-tag FAILED: refs/tags/%s does not resolve to a commit\n' "$tag" >&2
    exit 1
}
actual=$(git -C "$root" rev-parse --verify "HEAD^{commit}") || {
    printf 'assert-release-tag FAILED: cannot resolve checked-out HEAD\n' >&2
    exit 1
}
if [ "$actual" != "$expected" ]; then
    printf 'assert-release-tag FAILED: HEAD %s does not match refs/tags/%s (%s)\n' \
        "$actual" "$tag" "$expected" >&2
    exit 1
fi
printf 'ok: checked-out HEAD is tag %s (%s)\n' "$tag" "$actual"
