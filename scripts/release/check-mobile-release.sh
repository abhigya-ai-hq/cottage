#!/usr/bin/env bash
#
# Mobile release preflight. Refuses an iOS or Android release when the hosted
# association files, iOS associated-domains entitlement, or audited privacy
# manifest are missing or empty. Desktop builds are not gated by this script.
#
# Usage:
#   scripts/release/check-mobile-release.sh --target <ios|android|desktop|all>
#
# This script never creates or fills in release values. The AASA and assetlinks
# files must carry the real Apple Team ID / Android signing fingerprint values,
# and PrivacyInfo.xcprivacy must be added only after the binary API audit.
# Hosted files live at:
#   https://app.cottage.abhigya.ai/.well-known/apple-app-site-association
#   https://app.cottage.abhigya.ai/.well-known/assetlinks.json

set -euo pipefail

usage() {
    printf 'usage: %s --target <ios|android|desktop|all>\n' "${0##*/}" >&2
}

target=""
while [ "$#" -gt 0 ]; do
    case "$1" in
        --target)
            if [ "$#" -lt 2 ]; then
                printf 'check-mobile-release FAILED: --target needs a value\n' >&2
                usage
                exit 2
            fi
            target=$2
            shift 2
            ;;
        --target=*)
            target=${1#--target=}
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            printf 'check-mobile-release FAILED: unknown argument: %s\n' "$1" >&2
            usage
            exit 2
            ;;
    esac
done

case "$target" in
    ios|android|desktop|all) ;;
    "")
        printf 'check-mobile-release FAILED: --target is required\n' >&2
        usage
        exit 2
        ;;
    *)
        printf 'check-mobile-release FAILED: unknown target %s\n' "$target" >&2
        usage
        exit 2
        ;;
esac

if [ "$target" = "desktop" ]; then
    printf 'SKIP: desktop target is not gated by mobile release checks\n'
    exit 0
fi

if [ -n "${MOBILE_RELEASE_ROOT:-}" ]; then
    ROOT=$MOBILE_RELEASE_ROOT
else
    ROOT=$(git rev-parse --show-toplevel 2>/dev/null || true)
    if [ -z "${ROOT:-}" ]; then
        ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
    fi
fi

if [ ! -d "$ROOT" ]; then
    printf 'check-mobile-release FAILED: repository root does not exist: %s\n' "$ROOT" >&2
    exit 2
fi

if ! command -v node >/dev/null 2>&1; then
    printf 'check-mobile-release FAILED: node is required to validate release association files\n' >&2
    exit 2
fi

failures=0

fail() {
    printf 'check-mobile-release FAILED: %s\n' "$1" >&2
    failures=$((failures + 1))
}

ok() {
    printf 'ok: %s\n' "$1"
}

validate_aasa() {
    local path=$1
    node -e '
        const fs = require("node:fs");
        let parsed;
        try {
            parsed = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        } catch (error) {
            console.error("invalid JSON: " + error.message);
            process.exit(1);
        }
        const details = parsed && parsed.applinks && parsed.applinks.details;
        const nonEmptyString = (value) => typeof value === "string" && value.trim().length > 0;
        const hasRealDetail = Array.isArray(details) && details.some((detail) => {
            if (!detail || typeof detail !== "object") return false;
            return (
                nonEmptyString(detail.appID) ||
                (Array.isArray(detail.appIDs) && detail.appIDs.length > 0) ||
                (Array.isArray(detail.components) && detail.components.length > 0)
            );
        });
        if (!Array.isArray(details) || details.length === 0 || !hasRealDetail) {
            console.error("applinks.details is empty or has no appID/appIDs/components entries");
            process.exit(1);
        }
    ' "$path" >/dev/null 2>&1
}

validate_assetlinks() {
    local path=$1
    node -e '
        const fs = require("node:fs");
        let parsed;
        try {
            parsed = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        } catch (error) {
            console.error("invalid JSON: " + error.message);
            process.exit(1);
        }
        const fingerprint = /^([0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2}$/;
        const valid = Array.isArray(parsed) && parsed.some((entry) => {
            if (!entry || typeof entry !== "object") return false;
            const relations = entry.relation;
            const target = entry.target;
            if (!Array.isArray(relations) || !relations.includes("delegate_permission/common.handle_all_urls")) return false;
            if (!target || typeof target !== "object") return false;
            if (target.namespace !== "android_app" || target.package_name !== "ai.cottage.app") return false;
            const fingerprints = target.sha256_cert_fingerprints;
            return Array.isArray(fingerprints) && fingerprints.length > 0 &&
                fingerprints.every((value) => typeof value === "string" && fingerprint.test(value));
        });
        if (!valid) {
            console.error("expected at least one Android app link entry for ai.cottage.app with a SHA-256 fingerprint");
            process.exit(1);
        }
    ' "$path" >/dev/null 2>&1
}

check_privacy_manifest() {
    local root=$1
    local manifest="$root/src-tauri/gen/apple/Cottage_iOS/PrivacyInfo.xcprivacy"
    local relative="src-tauri/gen/apple/Cottage_iOS/PrivacyInfo.xcprivacy"
    if [ ! -s "$manifest" ]; then
        fail "$relative is missing or empty; add the audited Apple privacy manifest after the binary API audit"
        return
    fi
    ok "$relative is present"
}

check_ios() {
    local aasa="$ROOT/public/.well-known/apple-app-site-association"
    local aasa_rel="public/.well-known/apple-app-site-association"
    if [ ! -s "$aasa" ]; then
        fail "$aasa_rel is missing or empty; publish the real Apple Team ID and bundle ID details"
    elif validate_aasa "$aasa"; then
        ok "$aasa_rel has non-empty applinks.details"
    else
        fail "$aasa_rel must contain real non-empty applinks.details for ai.cottage.app"
    fi

    local entitlements="$ROOT/src-tauri/gen/apple/Cottage_iOS/Cottage_iOS.entitlements"
    local entitlements_rel="src-tauri/gen/apple/Cottage_iOS/Cottage_iOS.entitlements"
    if [ ! -s "$entitlements" ]; then
        fail "$entitlements_rel is missing or empty"
    elif ! grep -Fq 'com.apple.developer.associated-domains' "$entitlements"; then
        fail "$entitlements_rel is missing the com.apple.developer.associated-domains entitlement"
    elif ! grep -Fq 'applinks:app.cottage.abhigya.ai' "$entitlements"; then
        fail "$entitlements_rel must list applinks:app.cottage.abhigya.ai"
    else
        ok "$entitlements_rel declares applinks:app.cottage.abhigya.ai"
    fi

    check_privacy_manifest "$ROOT"
}

check_android() {
    local assetlinks="$ROOT/public/.well-known/assetlinks.json"
    local assetlinks_rel="public/.well-known/assetlinks.json"
    if [ ! -s "$assetlinks" ]; then
        fail "$assetlinks_rel is missing or empty; publish the real Android signing certificate SHA-256 fingerprint"
    elif validate_assetlinks "$assetlinks"; then
        ok "$assetlinks_rel has a non-empty ai.cottage.app entry"
    else
        fail "$assetlinks_rel must contain a real non-empty ai.cottage.app relation with a SHA-256 fingerprint"
    fi

    check_privacy_manifest "$ROOT"
}

case "$target" in
    ios)
        check_ios
        ;;
    android)
        check_android
        ;;
    all)
        check_ios
        check_android
        ;;
esac

if [ "$failures" -ne 0 ]; then
    printf 'check-mobile-release FAILED: %d problem(s) for target %s\n' "$failures" "$target" >&2
    exit 1
fi
printf 'check-mobile-release passed for target %s\n' "$target"
