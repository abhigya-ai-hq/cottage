#!/usr/bin/env bash
#
# Verify that the signed release manifest binds the measured core image, and
# record the other release image digests separately.
#
# Inputs:
#   --manifest <path>             release manifest (strict schema)
#   --core-digest <digest>        built/pushed core registry digest; compared
#                                 with the manifest oci_image_digest
#   --local-proxy-digest <digest> built/pushed local-proxy registry digest;
#                                 recorded only, never compared to the manifest
#   --gateway-digest <digest>     optional gateway registry digest; recorded
#                                 only
#   --out <path>                  optional JSON digest summary for release assets
#
# Registry digest inputs accept either sha256:<64 lowercase hex> or bare 64
# lowercase hex and are normalized to sha256:<64 lowercase hex>. The manifest
# value itself stays strict sha256:<64 lowercase hex>.
#
# The manifest oci_image_digest binds only the measured core image. The
# local-proxy image embeds the signed manifest, so comparing its digest to the
# manifest value would be circular and is never done. local-proxy and gateway
# digests are emitted separately on stdout and, when requested, to --out.
#
# stdout: key=value digest summary (safe to save as a release asset)
# stderr: diagnostics
# Fails closed on missing, placeholder, invalid, or mismatched inputs.

set -euo pipefail
export LC_ALL=C

service_dir=$(cd "$(dirname "$0")/.." && pwd)
cd "$service_dir"

fail() {
    printf 'verify-release-images FAILED: %s\n' "$1" >&2
    exit 1
}

usage() {
    printf 'usage: %s --manifest <path> --core-digest <digest> --local-proxy-digest <digest> [--gateway-digest <digest>] [--out <path>]\n' "$0" >&2
}

manifest=""
core_input=""
local_proxy_input=""
gateway_input=""
out=""

while [ $# -gt 0 ]; do
    case "$1" in
        --manifest|--core-digest|--local-proxy-digest|--gateway-digest|--out)
            [ $# -ge 2 ] || {
                usage
                fail "$1 needs a value"
            }
            case "$1" in
                --manifest) manifest=$2 ;;
                --core-digest) core_input=$2 ;;
                --local-proxy-digest) local_proxy_input=$2 ;;
                --gateway-digest) gateway_input=$2 ;;
                --out) out=$2 ;;
            esac
            shift 2
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            usage
            fail "unknown argument: $1"
            ;;
    esac
done

[ -n "$manifest" ] || fail "--manifest is required"
[ -n "$core_input" ] || fail "--core-digest is required"
[ -n "$local_proxy_input" ] || fail "--local-proxy-digest is required (recorded separately, never compared to the manifest)"
[ -f "$manifest" ] || fail "the manifest file is missing: $manifest"

GO=$(command -v go) || fail "go is not on PATH: install Go 1.27 or set PATH"
work=$(mktemp -d "${TMPDIR:-/tmp}/cottage-release-images.XXXXXX")
out_tmp=""
cleanup() {
    [ -z "$out_tmp" ] || rm -f "$out_tmp"
    rm -rf "$work"
}
trap cleanup EXIT

# Strict manifest schema/format validation is done by the measurement tool.
"$GO" run ./measurements/tool inspect --manifest "$manifest" \
    >"$work/manifest.inspect" 2>"$work/manifest.err" || {
    fail "the manifest is invalid: $(cat "$work/manifest.err")"
}

manifest_field() {
    sed -n "s/^$1=//p" "$work/manifest.inspect" | head -1
}

placeholder=$(manifest_field placeholder)
[ "$placeholder" = "false" ] \
    || fail "the manifest must be a non-placeholder release manifest (placeholder=${placeholder:-missing})"

manifest_oci=$(manifest_field oci_image_digest)
[ -n "$manifest_oci" ] || fail "the manifest is missing oci_image_digest"
case "$manifest_oci" in
    sha256:*) manifest_hex=${manifest_oci#sha256:} ;;
    *) fail "manifest oci_image_digest must be sha256:<64 lowercase hex>: $manifest_oci" ;;
esac
case "$manifest_hex" in
    *[!0-9a-f]*) fail "manifest oci_image_digest must be sha256:<64 lowercase hex>: $manifest_oci" ;;
esac
[ "${#manifest_hex}" -eq 64 ] \
    || fail "manifest oci_image_digest must be sha256:<64 lowercase hex>: $manifest_oci"

normalize_digest() {
    local label=$1 value=$2 hex
    case "$value" in
        sha256:*) hex=${value#sha256:} ;;
        *) hex=$value ;;
    esac
    case "$hex" in
        *[!0-9a-f]*) fail "$label is not a lowercase hex SHA-256 digest: $value" ;;
    esac
    [ "${#hex}" -eq 64 ] \
        || fail "$label must be sha256:<64 lowercase hex> or bare 64 lowercase hex: $value"
    printf 'sha256:%s\n' "$hex"
}

core_digest=$(normalize_digest "--core-digest" "$core_input")
local_proxy_digest=$(normalize_digest "--local-proxy-digest" "$local_proxy_input")
if [ -n "$gateway_input" ]; then
    gateway_digest=$(normalize_digest "--gateway-digest" "$gateway_input")
else
    gateway_digest=""
fi

# oci_image_digest binds only the measured core image. Never compare the
# manifest value with the local-proxy image: that image embeds the manifest.
[ "$manifest_oci" = "$core_digest" ] \
    || fail "manifest oci_image_digest $manifest_oci does not match core image digest $core_digest"

if [ -n "$out" ]; then
    out_dir=$(dirname "$out")
    [ -d "$out_dir" ] || fail "output directory is missing: $out_dir"
    out_tmp="$out.tmp.$$"
    if [ -n "$gateway_digest" ]; then
        gateway_json="\"$gateway_digest\""
    else
        gateway_json="null"
    fi
    {
        printf '{\n'
        printf '  "manifest_oci_image_digest": "%s",\n' "$manifest_oci"
        printf '  "core_digest": "%s",\n' "$core_digest"
        printf '  "local_proxy_digest": "%s",\n' "$local_proxy_digest"
        printf '  "gateway_digest": %s\n' "$gateway_json"
        printf '}\n'
    } >"$out_tmp"
    mv "$out_tmp" "$out"
    out_tmp=""
fi

printf 'manifest_oci_image_digest=%s\n' "$manifest_oci"
printf 'core_digest=%s\n' "$core_digest"
printf 'local_proxy_digest=%s\n' "$local_proxy_digest"
printf 'gateway_digest=%s\n' "$gateway_digest"

printf 'ok: manifest oci_image_digest matches the core image digest\n' >&2
printf 'ok: local-proxy digest recorded separately (not compared to the manifest)\n' >&2
if [ -n "$gateway_digest" ]; then
    printf 'ok: gateway digest recorded separately (not compared to the manifest)\n' >&2
fi
printf '\nverify-release-images passed\n' >&2
