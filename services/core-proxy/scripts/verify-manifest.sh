#!/usr/bin/env bash
#
# Verify the detached Ed25519 signature and payload of the Nitro measurement
# manifest. Uses only the public key and never needs a private signing key.
#
# Usage:
#   ./scripts/verify-manifest.sh --manifest path/to/measurement-manifest.json \
#     --signature path/to/measurement-manifest.sig.json \
#     --public-key-file path/to/measurement-public-key.hex
#
# The public key file may hold raw 32 bytes, standard/base64url base64, or 64
# lowercase hex characters (the tracked measurement fixture format).

set -euo pipefail

service_dir=$(cd "$(dirname "$0")/.." && pwd)
cd "$service_dir"

GO=$(command -v go) || {
    printf 'verify-manifest FAILED: go is not on PATH\n' >&2
    exit 1
}

work=$(mktemp -d "${TMPDIR:-/tmp}/cottage-verify-manifest.XXXXXX")
trap 'rm -rf "$work"' EXIT

hex_to_raw() {
    local hex=$1 out=$2 i byte
    : >"$out"
    for ((i = 0; i < ${#hex}; i += 2)); do
        byte=${hex:i:2}
        printf '%b' "\\$(printf '%03o' "0x$byte")" >>"$out"
    done
}

args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
    case "${args[$i]}" in
        --public-key-file)
            next=$((i + 1))
            [ "$next" -lt "${#args[@]}" ] || {
                printf 'verify-manifest FAILED: --public-key-file needs a path\n' >&2
                exit 1
            }
            keyfile=${args[next]}
            hex=$("$GO" run ./measurements/tool key-to-hex --public-key-file "$keyfile" 2>"$work/key.err") || {
                # Preserve the tool's own error for invalid/rejected keys.
                args[next]=$keyfile
                break
            }
            hex_to_raw "$hex" "$work/release-public-key.raw"
            args[next]=$work/release-public-key.raw
            i=$next
            ;;
        --public-key-file=*)
            keyfile=${args[i]#--public-key-file=}
            hex=$("$GO" run ./measurements/tool key-to-hex --public-key-file "$keyfile" 2>"$work/key.err") || {
                break
            }
            hex_to_raw "$hex" "$work/release-public-key.raw"
            args[i]="--public-key-file=$work/release-public-key.raw"
            ;;
    esac
done

status=0
"$GO" run ./measurements/tool verify "${args[@]}" || status=$?
exit "$status"
