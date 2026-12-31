#!/usr/bin/env bash
#
# Double-build check for one pinned proxy Dockerfile. Builds the same target
# twice with --no-cache and deterministic flags, then compares the image IDs.
# The image exporter rewrites layer timestamps to SOURCE_DATE_EPOCH; image
# config timestamps alone do not make layer tarballs reproducible.
# Requires Docker BuildKit (the default in modern Docker). Not run by
# check-release.sh or CI: invoke manually on a runner with Docker and access to
# the pinned base images.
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
second_tag=""
built_tag=""
built_id=""

cleanup() {
    if [ -n "$second_tag" ]; then
        "$DOCKER" image rm "$second_tag" >/dev/null 2>&1 || true
    fi
}
trap cleanup EXIT

build_once() {
    local label=$1
    shift
    built_tag="${tag_prefix}:${label}-$$"
    "$DOCKER" build \
        --no-cache \
        --provenance=false \
        --sbom=false \
        --output "type=image,name=${built_tag},rewrite-timestamp=true,unpack=false" \
        -f "$dockerfile" \
        --build-arg "SOURCE_DATE_EPOCH=$epoch" \
        "$@" .
    built_id=$("$DOCKER" image inspect --format '{{.Id}}' "$built_tag" 2>/dev/null || true)
    if [[ ! "$built_id" =~ ^sha256:[0-9a-f]{64}$ ]]; then
        printf 'verify-reproducible-build FAILED: build produced no image ID\n' >&2
        exit 1
    fi
}

printf 'reproducibility: first clean build of %s (SOURCE_DATE_EPOCH=%s)\n' "$target" "$epoch"
build_once first "$@"
first_id=$built_id
printf 'reproducibility: second clean build of %s\n' "$target"
build_once second "$@"
second_tag=$built_tag
second_id=$built_id

[ "$first_id" = "$second_id" ] || {
    printf 'verify-reproducible-build FAILED: image IDs differ\n  first:  %s\n  second: %s\n' "$first_id" "$second_id" >&2
    exit 1
}
# Keep first_tag attached: removing the last tag also removes the image, and the
# release workflow tags and inspects this ID after the script exits.
"$DOCKER" image inspect "$first_id" >/dev/null
printf 'ok: two clean builds of %s produced the same image ID %s\n' "$target" "$first_id"
