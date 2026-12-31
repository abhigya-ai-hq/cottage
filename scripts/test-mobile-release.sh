#!/usr/bin/env bash
#
# Exercise scripts/release/check-mobile-release.sh with temporary fixtures.
# All values below exist only inside a mktemp directory and are never committed
# or treated as real Apple/Android release values.

set -euo pipefail

ROOT=$(git rev-parse --show-toplevel 2>/dev/null || true)
if [ -z "${ROOT:-}" ]; then
    ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
fi
CHECK="$ROOT/scripts/release/check-mobile-release.sh"

TMP=$(mktemp -d "${TMPDIR:-/tmp}/cottage-mobile-release.XXXXXX")
trap 'rm -rf "$TMP"' EXIT

passed=0

make_aasa() {
    local root=$1
    mkdir -p "$root/public/.well-known"
    cat > "$root/public/.well-known/apple-app-site-association" <<'JSON'
{
  "applinks": {
    "apps": [],
    "details": [
      {
        "appID": "TESTTEAMID.ai.cottage.app",
        "components": [
          {
            "/": "/chat/*",
            "comment": "temporary test fixture only"
          }
        ]
      }
    ]
  }
}
JSON
}

make_entitlements() {
    local root=$1
    mkdir -p "$root/src-tauri/gen/apple/Cottage_iOS"
    cat > "$root/src-tauri/gen/apple/Cottage_iOS/Cottage_iOS.entitlements" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>com.apple.developer.associated-domains</key>
	<array>
		<string>applinks:app.cottage.abhigya.ai</string>
	</array>
</dict>
</plist>
PLIST
}

make_privacy() {
    local root=$1
    mkdir -p "$root/src-tauri/gen/apple/Cottage_iOS"
    cat > "$root/src-tauri/gen/apple/Cottage_iOS/PrivacyInfo.xcprivacy" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>NSPrivacyTracking</key>
	<false/>
</dict>
</plist>
PLIST
}

make_assetlinks() {
    local root=$1
    mkdir -p "$root/public/.well-known"
    cat > "$root/public/.well-known/assetlinks.json" <<'JSON'
[
  {
    "relation": ["delegate_permission/common.handle_all_urls"],
    "target": {
      "namespace": "android_app",
      "package_name": "ai.cottage.app",
      "sha256_cert_fingerprints": [
        "00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00"
      ]
    }
  }
]
JSON
}

expect_pass() {
    local name=$1
    local root=$2
    local target=$3
    local output status
    set +e
    output=$(MOBILE_RELEASE_ROOT="$root" bash "$CHECK" --target "$target" 2>&1)
    status=$?
    set -e
    if [ "$status" -ne 0 ]; then
        printf 'FAIL: %s (expected pass, exit %s)\n%s\n' "$name" "$status" "$output" >&2
        exit 1
    fi
    printf 'ok: %s\n' "$name"
    passed=$((passed + 1))
}

expect_fail() {
    local name=$1
    local root=$2
    local target=$3
    local needle=$4
    local output status
    set +e
    output=$(MOBILE_RELEASE_ROOT="$root" bash "$CHECK" --target "$target" 2>&1)
    status=$?
    set -e
    if [ "$status" -eq 0 ]; then
        printf 'FAIL: %s (expected failure, exited 0)\n%s\n' "$name" "$output" >&2
        exit 1
    fi
    if ! grep -Fq "$needle" <<<"$output"; then
        printf 'FAIL: %s (missing message %s)\n%s\n' "$name" "$needle" "$output" >&2
        exit 1
    fi
    printf 'ok: %s\n' "$name"
    passed=$((passed + 1))
}

# Desktop is never blocked by mobile prerequisites.
mkdir -p "$TMP/empty"
expect_pass "desktop target skips mobile checks" "$TMP/empty" "desktop"

# iOS failures.
mkdir -p "$TMP/ios-no-aasa"
make_entitlements "$TMP/ios-no-aasa"
make_privacy "$TMP/ios-no-aasa"
expect_fail "ios fails on missing AASA" "$TMP/ios-no-aasa" "ios" "apple-app-site-association is missing or empty"

mkdir -p "$TMP/ios-empty-aasa/public/.well-known"
printf '{\n  "applinks": {\n    "apps": [],\n    "details": []\n  }\n}\n' > "$TMP/ios-empty-aasa/public/.well-known/apple-app-site-association"
make_entitlements "$TMP/ios-empty-aasa"
make_privacy "$TMP/ios-empty-aasa"
expect_fail "ios fails on empty AASA details" "$TMP/ios-empty-aasa" "ios" "real non-empty applinks.details"

mkdir -p "$TMP/ios-no-entitlement"
make_aasa "$TMP/ios-no-entitlement"
make_privacy "$TMP/ios-no-entitlement"
expect_fail "ios fails on missing entitlement" "$TMP/ios-no-entitlement" "ios" "Cottage_iOS.entitlements is missing or empty"

mkdir -p "$TMP/ios-no-associated-domains/src-tauri/gen/apple/Cottage_iOS"
make_aasa "$TMP/ios-no-associated-domains"
make_privacy "$TMP/ios-no-associated-domains"
cat > "$TMP/ios-no-associated-domains/src-tauri/gen/apple/Cottage_iOS/Cottage_iOS.entitlements" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>com.apple.developer.applesignin</key>
	<array>
		<string>Default</string>
	</array>
</dict>
</plist>
PLIST
expect_fail "ios fails on entitlement without associated domains" "$TMP/ios-no-associated-domains" "ios" "missing the com.apple.developer.associated-domains entitlement"

mkdir -p "$TMP/ios-no-privacy"
make_aasa "$TMP/ios-no-privacy"
make_entitlements "$TMP/ios-no-privacy"
expect_fail "ios fails on missing privacy manifest" "$TMP/ios-no-privacy" "ios" "PrivacyInfo.xcprivacy is missing or empty"

mkdir -p "$TMP/ios-good"
make_aasa "$TMP/ios-good"
make_entitlements "$TMP/ios-good"
make_privacy "$TMP/ios-good"
expect_pass "ios passes with complete fixtures" "$TMP/ios-good" "ios"

# Android failures.
mkdir -p "$TMP/android-empty-assetlinks/public/.well-known"
printf '[]\n' > "$TMP/android-empty-assetlinks/public/.well-known/assetlinks.json"
make_privacy "$TMP/android-empty-assetlinks"
expect_fail "android fails on empty assetlinks" "$TMP/android-empty-assetlinks" "android" "real non-empty ai.cottage.app relation"

mkdir -p "$TMP/android-no-assetlinks"
make_privacy "$TMP/android-no-assetlinks"
expect_fail "android fails on missing assetlinks" "$TMP/android-no-assetlinks" "android" "assetlinks.json is missing or empty"

mkdir -p "$TMP/android-no-privacy"
make_assetlinks "$TMP/android-no-privacy"
expect_fail "android fails on missing privacy manifest" "$TMP/android-no-privacy" "android" "PrivacyInfo.xcprivacy is missing or empty"

mkdir -p "$TMP/android-good"
make_assetlinks "$TMP/android-good"
make_privacy "$TMP/android-good"
expect_pass "android passes with complete fixtures" "$TMP/android-good" "android"

mkdir -p "$TMP/all-good"
make_aasa "$TMP/all-good"
make_entitlements "$TMP/all-good"
make_assetlinks "$TMP/all-good"
make_privacy "$TMP/all-good"
expect_pass "all target passes with complete fixtures" "$TMP/all-good" "all"

mkdir -p "$TMP/all-missing"
make_aasa "$TMP/all-missing"
make_entitlements "$TMP/all-missing"
expect_fail "all target fails when android prerequisites are missing" "$TMP/all-missing" "all" "assetlinks.json is missing or empty"

printf 'test-mobile-release passed: %d cases\n' "$passed"
