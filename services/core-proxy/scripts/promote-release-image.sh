#!/usr/bin/env bash
#
# Preflight or promote one verified registry image to an immutable release tag.
#
# Usage:
#   promote-release-image.sh --image <repo> --tag <release-tag> \
#     --digest sha256:<64hex> [--image-id sha256:<64hex>] [--preflight]
#   promote-release-image.sh --image <repo> --tag <release-tag> --preflight-state
#
# Behavior:
#   - Inspects the release tag and separates "absent" (registry 404/no such
#     manifest) from registry/auth errors and network errors. Unknown errors
#     fail closed instead of being treated as an absent tag.
#   - --preflight-state only checks registry access and tag state (absent or
#     existing) without a digest; it never pushes.
#   - --preflight only checks whether the tag is absent or already resolves to
#     the verified digest; it never pushes. A different existing digest fails.
#   - Default promote: absent tag is tagged from the verified local image ID,
#     pushed, and the pushed digest must equal --digest. An existing tag that
#     resolves to the same verified digest is an idempotent retry success and
#     is not pushed again. A different existing digest fails closed.
#
# DOCKER may point at a fake docker binary in tests.

set -euo pipefail

usage() {
    printf 'usage: %s --image <repo> --tag <tag> --digest sha256:<64hex> [--image-id sha256:<64hex>] [--preflight] | --preflight-state\n' "$0" >&2
}

fail() {
    printf 'promote-release-image FAILED: %s\n' "$1" >&2
    exit 1
}

image=""
tag=""
digest=""
image_id=""
preflight=false
preflight_state=false

while [ "$#" -gt 0 ]; do
    case "$1" in
        --image | --tag | --digest | --image-id)
            [ "$#" -ge 2 ] || {
                usage
                fail "$1 needs a value"
            }
            case "$1" in
                --image) image=$2 ;;
                --tag) tag=$2 ;;
                --digest) digest=$2 ;;
                --image-id) image_id=$2 ;;
            esac
            shift 2
            ;;
        --preflight)
            preflight=true
            shift
            ;;
        --preflight-state)
            preflight_state=true
            shift
            ;;
        -h | --help)
            usage
            exit 0
            ;;
        *)
            usage
            fail "unknown argument: $1"
            ;;
    esac
done

[ -n "$image" ] || fail "--image is required"
case "$image" in
    *@* | *:*) fail "--image must be a repository name without a tag or digest: $image" ;;
esac
[ -n "$tag" ] || fail "--tag is required"
case "$tag" in
    *[!A-Za-z0-9._+-]*) fail "--tag contains invalid characters: $tag" ;;
esac
if [ "$preflight_state" = true ]; then
    if [ "$preflight" = true ]; then
        fail "--preflight and --preflight-state cannot be combined"
    fi
    if [ -n "$image_id" ]; then
        fail "--image-id is not used with --preflight-state"
    fi
else
    case "$digest" in
        sha256:*) digest_hex=${digest#sha256:} ;;
        *) fail "--digest must be sha256:<64 lowercase hex>: $digest" ;;
    esac
    case "$digest_hex" in
        *[!0-9a-f]*) fail "--digest must be sha256:<64 lowercase hex>: $digest" ;;
    esac
    [ "${#digest_hex}" -eq 64 ] || fail "--digest must be sha256:<64 lowercase hex>: $digest"
    if [ "$preflight" = false ]; then
        case "$image_id" in
            sha256:*) image_id_hex=${image_id#sha256:} ;;
            *) fail "--image-id must be sha256:<64 lowercase hex> for promotion: $image_id" ;;
        esac
        case "$image_id_hex" in
            *[!0-9a-f]*) fail "--image-id must be sha256:<64 lowercase hex>: $image_id" ;;
        esac
        [ "${#image_id_hex}" -eq 64 ] || fail "--image-id must be sha256:<64 lowercase hex>: $image_id"
    fi
fi

DOCKER=${DOCKER:-docker}
command -v "$DOCKER" >/dev/null 2>&1 || fail "docker is not available: $DOCKER"

ref="$image:$tag"

# Classify an inspect failure:
#   1 = tag absent (only explicit not-found responses)
#   2 = registry/auth error
#   3 = network/transport error
#   4 = unknown (fail closed)
classify_inspect_failure() {
    local output=$1 lower
    lower=$(printf '%s' "$output" | tr '[:upper:]' '[:lower:]')
    case "$lower" in
        *unauthorized* | *"authentication required"* | *"denied"* | \
            *"403 forbidden"* | *insufficient_scope* | *"login required"*)
            return 2
            ;;
    esac
    case "$lower" in
        *"no such host"* | *"dial tcp"* | *"i/o timeout"* | *"connection refused"* | \
            *"connection reset"* | *"network is unreachable"* | *"context deadline exceeded"* | \
            *"tls:"* | *eof* | *"server misbehaving"* | *"bad gateway"* | \
            *"service unavailable"* | *"gateway timeout"* | *"no route to host"* | \
            *"temporary failure"*)
            return 3
            ;;
    esac
    case "$lower" in
        *"no such manifest"* | *"manifest unknown"* | *"not found"* | \
            *"name unknown"* | *"repository name not known"* | *"does not exist"*)
            return 1
            ;;
    esac
    return 4
}

# Returns 0 when the tag exists, 1 when it is absent; fails on auth, network,
# or unknown errors.
tag_exists() {
    local output status=0 classification=0
    output=$("$DOCKER" manifest inspect "$ref" 2>&1) || status=$?
    if [ "$status" -eq 0 ]; then
        return 0
    fi
    classify_inspect_failure "$output" || classification=$?
    case "$classification" in
        1) return 1 ;;
        2) fail "registry/auth error inspecting $ref (not treated as absent): $output" ;;
        3) fail "network error inspecting $ref (not treated as absent): $output" ;;
        *) fail "could not determine whether $ref exists (not treated as absent): $output" ;;
    esac
}

resolve_existing_digest() {
    local resolved=""
    resolved=$("$DOCKER" buildx imagetools inspect "$ref" --format '{{.Manifest.Digest}}' 2>/dev/null | tr -d '[:space:]') || resolved=""
    case "$resolved" in
        sha256:????????????????????????????????????????????????????????????????)
            printf '%s\n' "$resolved"
            return 0
            ;;
        *) ;;
    esac
    local verbose=""
    verbose=$("$DOCKER" manifest inspect -v "$ref" 2>/dev/null) || verbose=""
    if [ -n "$verbose" ]; then
        if command -v python3 >/dev/null 2>&1; then
            resolved=$(printf '%s' "$verbose" | python3 -c '
import json
import sys

try:
    data = json.load(sys.stdin)
except Exception:
    sys.exit(1)
if isinstance(data, list):
    data = data[0] if data else {}
if not isinstance(data, dict):
    sys.exit(1)
descriptor = data.get("Descriptor")
if not isinstance(descriptor, dict):
    descriptor = data.get("descriptor")
if not isinstance(descriptor, dict):
    sys.exit(1)
digest = descriptor.get("digest")
if not isinstance(digest, str):
    sys.exit(1)
sys.stdout.write(digest)
') || resolved=""
        else
            resolved=$(printf '%s\n' "$verbose" | sed -n '/"Descriptor"/,/}/ s/.*"digest"[[:space:]]*:[[:space:]]*"\(sha256:[0-9a-f]\{64\}\)".*/\1/p' | head -1)
        fi
    fi
    case "$resolved" in
        sha256:????????????????????????????????????????????????????????????????)
            printf '%s\n' "$resolved"
            return 0
            ;;
        *) ;;
    esac
    fail "could not resolve the existing digest for $ref"
}

if tag_exists; then
    if [ "$preflight_state" = true ]; then
        printf 'ok: %s exists; digest binding will be checked after staging\n' "$ref"
        exit 0
    fi
    existing=$(resolve_existing_digest)
    if [ "$existing" = "$digest" ]; then
        if [ "$preflight" = true ]; then
            printf 'ok: %s already resolves to the verified digest %s (idempotent retry allowed)\n' \
                "$ref" "$digest"
        else
            printf 'ok: %s already resolves to the verified digest %s; no push needed\n' \
                "$ref" "$digest"
        fi
        exit 0
    fi
    fail "existing immutable tag $ref resolves to $existing, expected verified digest $digest"
fi

if [ "$preflight" = true ] || [ "$preflight_state" = true ]; then
    printf 'ok: %s is absent (safe to promote)\n' "$ref"
    exit 0
fi

local_id=$("$DOCKER" image inspect --format '{{.Id}}' "$image_id" 2>/dev/null) || local_id=""
[ "$local_id" = "$image_id" ] \
    || fail "verified local image $image_id is not present in the local Docker store"
"$DOCKER" tag "$image_id" "$ref"
tagged_id=$("$DOCKER" image inspect --format '{{.Id}}' "$ref" 2>/dev/null) || tagged_id=""
[ "$tagged_id" = "$image_id" ] \
    || fail "tag $ref points to $tagged_id, expected verified image ID $image_id"

push_log=$(mktemp "${TMPDIR:-/tmp}/cottage-promote.XXXXXX")
if ! "$DOCKER" push "$ref" >"$push_log" 2>&1; then
    cat "$push_log" >&2
    rm -f "$push_log"
    fail "pushing immutable tag $ref failed"
fi
cat "$push_log" >&2
promoted=$(sed -n 's/.*digest: \(sha256:[0-9a-f]\{64\}\).*/\1/p' "$push_log" | tail -1)
rm -f "$push_log"
[ "$promoted" = "$digest" ] \
    || fail "pushed tag $ref resolved to ${promoted:-unknown}, expected verified digest $digest"
printf 'ok: promoted %s -> %s\n' "$ref" "$digest"
