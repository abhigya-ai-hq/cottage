#!/usr/bin/env bash
#
# Double-build check for one pinned proxy Dockerfile. Builds the same target
# twice with --no-cache and deterministic flags, then compares the image IDs.
# The image exporter rewrites layer timestamps to SOURCE_DATE_EPOCH; image
# config timestamps alone do not make layer tarballs reproducible.
# Requires Docker BuildKit with the docker driver (local image store), because
# the verified image must be inspectable here and by the caller. On success the
# image remains tagged cottage-repro-<target>:first-<pid>; use an ephemeral
# runner or prune that tag afterward. Not run by check-release.sh or CI:
# invoke manually on a runner with Docker and access to the pinned base images.
#
# Usage:
#   ./scripts/verify-reproducible-build.sh <core|gateway|local-proxy|mocks> \
#     [extra docker build arguments...]
#
# Examples:
#   ./scripts/verify-reproducible-build.sh core --build-arg MODE=nitro
#   ./scripts/verify-reproducible-build.sh gateway
#   ./scripts/verify-reproducible-build.sh local-proxy --build-arg MODE=dev
#   ./scripts/verify-reproducible-build.sh mocks
#
# For a release local-proxy build, pass the same manifest/signature/public-key
# build args to both builds. Build args can include secrets? Do not pass private
# signing keys; only public release inputs are ever needed.

set -euo pipefail

service_dir=$(cd "$(dirname "$0")/.." && pwd)
cd "$service_dir"

target=${1:-}
case "$target" in
    core|gateway|local-proxy|mocks) shift ;;
    *)
        printf 'usage: %s <core|gateway|local-proxy|mocks> [docker build args...]\n' "$0" >&2
        exit 2
        ;;
esac

DOCKER=$(command -v docker) || {
    printf 'verify-reproducible-build FAILED: docker is not on PATH\n' >&2
    exit 1
}
dockerfile="build/Dockerfile.$target"
[ -f "$dockerfile" ] || {
    printf 'verify-reproducible-build FAILED: missing %s\n' "$dockerfile" >&2
    exit 1
}

epoch=${SOURCE_DATE_EPOCH:-0}
tag_prefix="cottage-repro-${target}"
first_tag=""
second_tag=""
built_tag=""
built_id=""

cleanup() {
    local status=$?
    if [ "$status" -ne 0 ] && [ -n "$first_tag" ]; then
        "$DOCKER" image rm "$first_tag" >/dev/null 2>&1 || true
    fi
    if [ -n "$second_tag" ]; then
        "$DOCKER" image rm "$second_tag" >/dev/null 2>&1 || true
    fi
}
trap cleanup EXIT

build_once() {
    local label=$1
    shift
    built_tag="${tag_prefix}:${label}-$$"
    case "$label" in
        first) first_tag=$built_tag ;;
        second) second_tag=$built_tag ;;
    esac
    "$DOCKER" build \
        --no-cache \
        --provenance=false \
        --sbom=false \
        --output "type=image,name=${built_tag},rewrite-timestamp=true,unpack=false" \
        -f "$dockerfile" \
        --build-arg "SOURCE_DATE_EPOCH=$epoch" \
        "$@" .
    if ! built_id=$("$DOCKER" image inspect --format '{{.Id}}' "$built_tag"); then
        printf 'verify-reproducible-build FAILED: no local image for tag %s (the active builder must export to the local Docker image store)\n' "$built_tag" >&2
        exit 1
    fi
    if [[ ! "$built_id" =~ ^sha256:[0-9a-f]{64}$ ]]; then
        printf 'verify-reproducible-build FAILED: invalid image ID %s for tag %s\n' "$built_id" "$built_tag" >&2
        exit 1
    fi
}

printf 'reproducibility: first clean build of %s (SOURCE_DATE_EPOCH=%s)\n' "$target" "$epoch"
build_once first "$@"
first_id=$built_id
printf 'reproducibility: second clean build of %s\n' "$target"
build_once second "$@"
second_id=$built_id

[ "$first_id" = "$second_id" ] || {
    printf 'verify-reproducible-build FAILED: image IDs differ\n  first:  %s\n  second: %s\n' "$first_id" "$second_id" >&2
    exit 1
}
# Keep first_tag attached on success: removing the last tag also removes the
# image, and the release workflow tags and inspects this ID after the script
# exits. Cleanup runs on an ephemeral runner; local runs can prune the tag.
if ! "$DOCKER" image inspect "$first_id" >/dev/null 2>&1; then
    printf 'verify-reproducible-build FAILED: retained image %s is missing after cleanup\n' "$first_id" >&2
    exit 1
fi
printf 'ok: two clean builds of %s produced the same image ID %s\n' "$target" "$first_id"
