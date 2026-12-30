#!/usr/bin/env bash
#
# Opt-in live Tinfoil check.
#
# Offline checks never contact Tinfoil. This script runs only when the operator
# sets TINFOIL_LIVE_TEST=1 and TINFOIL_API_KEY. It builds the nitro core binary,
# verifies a real Tinfoil router, and sends one minimal chat request. Output is
# limited to status, route, model, and timing; never the key, request body, or
# response body. Set TINFOIL_LIVE_MODEL to choose another model.

set -euo pipefail

service_dir=$(cd "$(dirname "$0")/.." && pwd)
cd "$service_dir"

if [ "${TINFOIL_LIVE_TEST:-}" != "1" ] || [ -z "${TINFOIL_API_KEY:-}" ]; then
    echo "skip: live Tinfoil check is opt-in; set TINFOIL_LIVE_TEST=1 and TINFOIL_API_KEY"
    exit 0
fi

GO=$(command -v go) || {
    echo "tinfoil-live FAILED: go is not on PATH: install Go 1.27 or set PATH" >&2
    exit 1
}
model="${TINFOIL_LIVE_MODEL:-gpt-oss-120b}"

work=$(mktemp -d "${TMPDIR:-/tmp}/cottage-tinfoil-live.XXXXXX")
trap 'rm -rf "$work"' EXIT

echo "building nitro core binary"
"$GO" build -tags nitro -o "$work/core" ./core/cmd/core

echo "verifying real Tinfoil router and sending minimal chat (model=$model)"
TINFOIL_LIVE_TEST=1 \
    TINFOIL_API_KEY="$TINFOIL_API_KEY" \
    TINFOIL_LIVE_MODEL="$model" \
    "$GO" test -tags nitro -run '^TestTinfoilLiveUpstream$' -count=1 -v ./core
