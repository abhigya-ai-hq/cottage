#!/usr/bin/env bash
#
# Sign the Nitro measurement manifest with the release Ed25519 key.
#
# The private key is read only from the file named by
# COTTAGE_RELEASE_SIGNING_KEY_FILE (raw 32-byte seed, or standard/base64url
# base64 of the 32-byte seed). It is never printed and must never be committed
# or placed in CI artifacts.
#
# Usage:
#   COTTAGE_RELEASE_SIGNING_KEY_FILE=/secure/release-seed \
#     ./scripts/sign-manifest.sh --manifest path/to/measurement-manifest.json \
#       --out path/to/measurement-manifest.sig.json --key-id release-2026-01

set -euo pipefail

service_dir=$(cd "$(dirname "$0")/.." && pwd)
cd "$service_dir"

GO=$(command -v go) || {
    printf 'sign-manifest FAILED: go is not on PATH\n' >&2
    exit 1
}

exec "$GO" run ./measurements/tool sign "$@"
