#!/usr/bin/env bash
#
# Double-build check for one pinned proxy Dockerfile. Builds the same target
# twice with --no-cache and deterministic flags, then compares the image IDs.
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

work=$(mktemp -d "${TMPDIR:-/tmp}/cottage-repro.XXXXXX")
trap 'rm -rf "$work"' EXIT

epoch=${SOURCE_DATE_EPOCH:-0}

build_once() {
    local label=$1
    shift
    "$DOCKER" build \
        --no-cache \
        --provenance=false \
        --sbom=false \
        --iidfile "$work/$label.iid" \
        -f "$dockerfile" \
        --build-arg "SOURCE_DATE_EPOCH=$epoch" \
        "$@" .
}

printf 'reproducibility: first clean build of %s (SOURCE_DATE_EPOCH=%s)\n' "$target" "$epoch"
build_once first "$@"
printf 'reproducibility: second clean build of %s\n' "$target"
build_once second "$@"

first_id=$(tr -d '[:space:]' <"$work/first.iid")
second_id=$(tr -d '[:space:]' <"$work/second.iid")
[ -n "$first_id" ] || {
    printf 'verify-reproducible-build FAILED: first build wrote no image ID\n' >&2
    exit 1
}
[ "$first_id" = "$second_id" ] || {
    printf 'verify-reproducible-build FAILED: image IDs differ\n  first:  %s\n  second: %s\n' "$first_id" "$second_id" >&2
    exit 1
}
printf 'ok: two clean builds of %s produced the same image ID %s\n' "$target" "$first_id"
