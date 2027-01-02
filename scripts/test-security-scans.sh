#!/usr/bin/env bash
#
# Fixture tests for the security scanners, workflow lint gate, and scanner
# failure modes. Fixtures are temporary Git repositories; fake values are
# assembled at runtime so this test file never contains a matching secret or
# old-brand literal itself.
#
# Bash 3.2 compatible (macOS default).

set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
SECRET_SCAN="$ROOT/scripts/release/secret-scan.sh"
BOUNDARY="$ROOT/scripts/check-boundaries.sh"
WORKFLOWS="$ROOT/scripts/release/check-workflows.sh"

WORK=$(mktemp -d "${TMPDIR:-/tmp}/cottage-security-scans.XXXXXX")
cleanup() {
    rm -rf "$WORK"
}
trap cleanup EXIT

passed=0
failed=0

pass() {
    passed=$((passed + 1))
    printf 'ok: %s\n' "$1"
}

fail_test() {
    failed=$((failed + 1))
    printf 'FAIL: %s\n' "$1" >&2
}

make_repo() {
    local dir=$1
    mkdir -p "$dir"
    git -C "$dir" init -q
    git -C "$dir" config user.email "fixture@example.test"
    git -C "$dir" config user.name "Fixture"
    mkdir -p "$dir/scripts/release"
    cp "$ROOT/scripts/release/secret-scan-allowlist.txt" \
        "$dir/scripts/release/secret-scan-allowlist.txt"
    printf '{}\n' >"$dir/bun.lock"
    printf '# Fixture\n' >"$dir/README.md"
    mkdir -p "$dir/src"
    printf 'export const ok = true;\n' >"$dir/src/plain.ts"
}

commit_fixture() {
    local dir=$1
    git -C "$dir" add -A
    git -C "$dir" commit -qm fixture
}

expect_secret_fail() {
    local name=$1 dir=$2 needle=$3 output status=0
    output=$(cd "$dir" && bash "$SECRET_SCAN" 2>&1) || status=$?
    if [ "$status" -eq 0 ]; then
        fail_test "$name (secret scan passed unexpectedly)"
    elif ! grep -Fq "$needle" <<<"$output"; then
        fail_test "$name (missing '$needle' in output)"
    else
        pass "$name"
    fi
}

expect_boundary_fail() {
    local name=$1 dir=$2 needle=$3 output status=0
    output=$(cd "$dir" && bash "$BOUNDARY" 2>&1) || status=$?
    if [ "$status" -eq 0 ]; then
        fail_test "$name (boundary check passed unexpectedly)"
    elif ! grep -Fq "$needle" <<<"$output"; then
        fail_test "$name (missing '$needle' in output)"
    else
        pass "$name"
    fi
}

expect_boundary_pass() {
    local name=$1 dir=$2 output status=0
    output=$(cd "$dir" && bash "$BOUNDARY" 2>&1) || status=$?
    if [ "$status" -ne 0 ]; then
        fail_test "$name (boundary check failed: $(tail -5 <<<"$output"))"
    else
        pass "$name"
    fi
}

# ---------------------------------------------------------------------------
# Secret scan fixtures
# ---------------------------------------------------------------------------

REPO="$WORK/secret-fixtures"
make_repo "$REPO"

openai_prefix="sk-"
openai_key="${openai_prefix}proj-AbCdEf0123456789GhIjKlMn"
printf 'token = "%s"\n' "$openai_key" >"$REPO/.hidden-env"
commit_fixture "$REPO"
expect_secret_fail "secret scan catches sk-proj in a hidden file" "$REPO" ".hidden-env"

REPO="$WORK/secret-oauth"
make_repo "$REPO"
oauth_prefix="gh"
oauth_key="${oauth_prefix}o_AaBbCcDdEeFfGgHhIiJjKkLlMmNnOoPpQqRrSs"
printf 'oauth=%s\n' "$oauth_key" >"$REPO/src/oauth.txt"
commit_fixture "$REPO"
expect_secret_fail "secret scan catches GitHub OAuth tokens" "$REPO" "src/oauth.txt"

REPO="$WORK/secret-google"
make_repo "$REPO"
google_prefix="GOCS"
google_secret="${google_prefix}PX-AbCdEf0123456789GhIj"
printf 'client_secret=%s\n' "$google_secret" >"$REPO/src/google.txt"
commit_fixture "$REPO"
expect_secret_fail "secret scan catches Google OAuth client secrets" "$REPO" "src/google.txt"

REPO="$WORK/secret-slack"
make_repo "$REPO"
slack_prefix="https://hooks.sla"
slack_url="${slack_prefix}ck.com/services/T00000000/B00000000/AbCdEfGhIjKlMnOpQrStUvWx"
printf 'webhook=%s\n' "$slack_url" >"$REPO/src/slack.txt"
commit_fixture "$REPO"
expect_secret_fail "secret scan catches Slack webhooks" "$REPO" "src/slack.txt"

REPO="$WORK/secret-binary"
make_repo "$REPO"
key_prefix="gh"
binary_key="${key_prefix}p_AaBbCcDdEeFfGgHhIiJjKkLlMmNnOoPpQqRrSsTtUuVv"
{
    printf '\000\001\002binary\000'
    printf '%s' "$binary_key"
} >"$REPO/src/blob.bin"
commit_fixture "$REPO"
expect_secret_fail "secret scan catches a key embedded in a binary file" "$REPO" "src/blob.bin"

REPO="$WORK/secret-entropy"
make_repo "$REPO"
random_value="Q7mZ2vK9pLx4Rt8Yw3Bn6Hc1Fd5Jg0Ss2Ua9Eo7Ik4"
printf 'value=%s\n' "$random_value" >"$REPO/src/config.txt"
commit_fixture "$REPO"
expect_secret_fail "secret scan catches a generic high-entropy value" "$REPO" "src/config.txt"

REPO="$WORK/secret-entropy-index-only"
make_repo "$REPO"
random_value="Q7mZ2vK9pLx4Rt8Yw3Bn6Hc1Fd5Jg0Ss2Ua9Eo7Ik4"
printf 'value=%s\n' "$random_value" >"$REPO/src/config.txt"
git -C "$REPO" add -A
printf 'value=clean working copy\n' >"$REPO/src/config.txt"
expect_secret_fail "secret scan reads indexed content when working copy differs" "$REPO" "src/config.txt"

REPO="$WORK/secret-env-override"
make_repo "$REPO"
random_value="Q7mZ2vK9pLx4Rt8Yw3Bn6Hc1Fd5Jg0Ss2Ua9Eo7Ik4"
printf 'value=%s\n' "$random_value" >"$REPO/src/config.txt"
commit_fixture "$REPO"
printf 'src/config.txt\n' >"$WORK/env-allowlist.txt"
status=0
output=$(cd "$REPO" && SECRET_SCAN_ALLOWLIST="$WORK/env-allowlist.txt" bash "$SECRET_SCAN" 2>&1) || status=$?
if [ "$status" -eq 0 ] || ! grep -Fq "src/config.txt" <<<"$output"; then
    fail_test "secret scan ignores SECRET_SCAN_ALLOWLIST override"
else
    pass "secret scan ignores SECRET_SCAN_ALLOWLIST override"
fi

REPO="$WORK/secret-entropy-allowed"
make_repo "$REPO"
random_value="Q7mZ2vK9pLx4Rt8Yw3Bn6Hc1Fd5Jg0Ss2Ua9Eo7Ik4"
printf 'const fixture = "%s";\n' "$random_value" >"$REPO/src/config.test.ts"
commit_fixture "$REPO"
status=0
output=$(cd "$REPO" && bash "$SECRET_SCAN" 2>&1) || status=$?
if [ "$status" -ne 0 ]; then
    fail_test "secret scan allows an allowlisted test fixture ($(tail -3 <<<"$output"))"
else
    pass "secret scan allows an allowlisted test fixture"
fi

REPO="$WORK/secret-missing-allowlist"
make_repo "$REPO"
rm "$REPO/scripts/release/secret-scan-allowlist.txt"
commit_fixture "$REPO"
status=0
output=$(cd "$REPO" && bash "$SECRET_SCAN" 2>&1) || status=$?
if [ "$status" -eq 0 ] || ! grep -Fq "allowlist" <<<"$output"; then
    fail_test "secret scan fails closed when its allowlist is missing"
else
    pass "secret scan fails closed when its allowlist is missing"
fi

status=0
output=$(env PATH=/nonexistent /bin/bash "$SECRET_SCAN" 2>&1) || status=$?
if [ "$status" -eq 0 ]; then
    fail_test "secret scan fails closed when git is unavailable"
else
    pass "secret scan fails closed when git is unavailable"
fi

# ---------------------------------------------------------------------------
# Boundary scan fixtures
# ---------------------------------------------------------------------------

REPO="$WORK/boundary-old-brand"
make_repo "$REPO"
old_slug="ConfideAI/""confide"
old_domain="confide.""ai"
old_subdomain="ai.""confide"
{
    printf '%s\n' "$old_slug"
    printf '%s\n' "$old_domain"
    printf '%s\n' "$old_subdomain"
} >"$REPO/src/old-brand.txt"
commit_fixture "$REPO"
expect_boundary_fail "boundary check catches old brand names and origins" "$REPO" "src/old-brand.txt"

REPO="$WORK/boundary-hidden-binary"
make_repo "$REPO"
old_slug="ConfideAI/""confide"
printf '%s\n' "$old_slug" >"$REPO/.hidden-notes"
{
    printf '\000\001\002\000'
    printf '%s\n' "$old_slug"
} >"$REPO/src/old-brand.bin"
commit_fixture "$REPO"
expect_boundary_fail "boundary check catches old brand in a hidden file" "$REPO" ".hidden-notes"
expect_boundary_fail "boundary check catches old brand in a binary file" "$REPO" "src/old-brand.bin"

REPO="$WORK/boundary-email"
make_repo "$REPO"
personal="person@""personal-mailbox.dev"
printf 'contact: %s\n' "$personal" >"$REPO/src/contact.txt"
commit_fixture "$REPO"
expect_boundary_fail "boundary check catches a personal email address" "$REPO" "src/contact.txt"

REPO="$WORK/boundary-credentials"
make_repo "$REPO"
printf 'dummy\n' >"$REPO/src/app.cer"
printf 'dummy\n' >"$REPO/src/root.der"
printf 'dummy\n' >"$REPO/src/app.p7b"
printf 'dummy\n' >"$REPO/src/request.csr"
printf 'dummy\n' >"$REPO/src/id_ed25519"
commit_fixture "$REPO"
expect_boundary_fail "boundary check catches .cer files" "$REPO" "src/app.cer"
expect_boundary_fail "boundary check catches .der files" "$REPO" "src/root.der"
expect_boundary_fail "boundary check catches .p7b files" "$REPO" "src/app.p7b"
expect_boundary_fail "boundary check catches .csr files" "$REPO" "src/request.csr"
expect_boundary_fail "boundary check catches id_ed25519 keys" "$REPO" "src/id_ed25519"

REPO="$WORK/boundary-allowed"
make_repo "$REPO"
old_slug="ConfideAI/""confide"
personal="person@""personal-mailbox.dev"
allowed_hash="Q7mZ2vK9pLx4Rt8Yw3Bn6Hc1Fd5Jg0Ss2Ua9Eo7Ik4"
{
    printf 'Legal notice contact: %s\n' "$personal"
} >"$REPO/NOTICE"
printf 'export const fixture = "%s";\n' "$allowed_hash" >"$REPO/src/fixture.test.ts"
printf 'export const note = "%s";\n' "$personal" >"$REPO/src/personal.test.ts"
commit_fixture "$REPO"
expect_boundary_pass "boundary check allows legal notices and test fixtures" "$REPO"

REPO="$WORK/boundary-approved-origins"
make_repo "$REPO"
private_name="abhigya"
private_tld="ai"
private_domain="${private_name}.${private_tld}"
approved_host="app.cottage.${private_domain}"
legacy_host="cottage.${private_domain}"
{
    printf 'VITE_APP_ORIGIN=https://%s\n' "$approved_host"
    printf 'VITE_RELAY_WS_URLS=wss://%s/relay-ws/\n' "$approved_host"
    printf 'VITE_LEGACY_ORIGIN=https://%s\n' "$legacy_host"
    printf 'applinks:%s\n' "$approved_host"
    printf 'host = %s\n' "$approved_host"
} >"$REPO/src/origins.txt"
commit_fixture "$REPO"
expect_boundary_pass "boundary check allows the exact approved public origins" "$REPO"

REPO="$WORK/boundary-abhigya-lookalike"
make_repo "$REPO"
private_name="abhigya"
private_tld="ai"
private_domain="${private_name}.${private_tld}"
approved_host="app.cottage.${private_domain}"
printf 'https://%s.evil.example/\n' "$approved_host" >"$REPO/src/lookalike.txt"
commit_fixture "$REPO"
expect_boundary_fail "boundary check rejects an approved hostname lookalike" "$REPO" "src/lookalike.txt"

REPO="$WORK/boundary-abhigya-private"
make_repo "$REPO"
private_name="abhigya"
private_tld="ai"
private_domain="${private_name}.${private_tld}"
private_host="api.${private_domain}"
printf 'endpoint = "https://%s"\n' "$private_host" >"$REPO/src/private-host.txt"
commit_fixture "$REPO"
expect_boundary_fail "boundary check rejects an unrelated non-approved private host" "$REPO" "src/private-host.txt"

REPO="$WORK/boundary-abhigya-userinfo"
make_repo "$REPO"
private_name="abhigya"
private_tld="ai"
private_domain="${private_name}.${private_tld}"
approved_host="app.cottage.${private_domain}"
printf 'https://user:pass@%s/\n' "$approved_host" >"$REPO/src/userinfo.txt"
commit_fixture "$REPO"
expect_boundary_fail "boundary check rejects userinfo on the approved host" "$REPO" "src/userinfo.txt"

REPO="$WORK/boundary-abhigya-port"
make_repo "$REPO"
private_name="abhigya"
private_tld="ai"
private_domain="${private_name}.${private_tld}"
approved_host="app.cottage.${private_domain}"
printf 'https://%s:8443/\n' "$approved_host" >"$REPO/src/port.txt"
commit_fixture "$REPO"
expect_boundary_fail "boundary check rejects a nonstandard port on the approved host" "$REPO" "src/port.txt"

# ---------------------------------------------------------------------------
# Workflow lint gate failure modes
# ---------------------------------------------------------------------------

if command -v actionlint >/dev/null 2>&1; then
    ACTIONLINT=$(command -v actionlint)
else
    ACTIONLINT=""
fi

FAKEBIN="$WORK/fakebin"
mkdir -p "$FAKEBIN"
status=0
output=$(env PATH="$FAKEBIN:/usr/bin:/bin" bash "$WORKFLOWS" 2>&1) || status=$?
if [ "$status" -eq 0 ] || ! grep -Fq "actionlint is not installed" <<<"$output"; then
    fail_test "check-workflows fails closed when actionlint is missing (status $status)"
else
    pass "check-workflows fails closed when actionlint is missing"
fi

if [ -n "$ACTIONLINT" ]; then
    ln -s "$ACTIONLINT" "$FAKEBIN/actionlint"
    status=0
    output=$(env PATH="$FAKEBIN:/usr/bin:/bin" bash "$WORKFLOWS" 2>&1) || status=$?
    if [ "$status" -eq 0 ] || ! grep -Fq "shellcheck is not installed" <<<"$output"; then
        fail_test "check-workflows fails closed when shellcheck is missing (status $status)"
    else
        pass "check-workflows fails closed when shellcheck is missing"
    fi
else
    pass "check-workflows missing-actionlint failure check (actionlint unavailable on host)"
fi

# ---------------------------------------------------------------------------
# CI admin gate workflow policy fixtures
# ---------------------------------------------------------------------------

POLICY="$ROOT/scripts/release/check-ci-gate-policy.py"

make_policy_repo() {
    local dir=$1
    mkdir -p "$dir/.github/workflows"
    cp "$ROOT/.github/workflows/ci.yml" "$dir/.github/workflows/ci.yml"
}

expect_policy_fail() {
    local name=$1 dir=$2 needle=$3 output status=0
    output=$(cd "$dir" && python3 "$POLICY" "$dir" 2>&1) || status=$?
    if [ "$status" -eq 0 ]; then
        fail_test "$name (policy check passed unexpectedly)"
    elif ! grep -Fq "$needle" <<<"$output"; then
        fail_test "$name (missing '$needle' in output: $(tail -3 <<<"$output"))"
    else
        pass "$name"
    fi
}

if command -v python3 >/dev/null 2>&1; then
    REPO="$WORK/policy-valid"
    make_policy_repo "$REPO"
    status=0
    output=$(cd "$REPO" && python3 "$POLICY" "$REPO" 2>&1) || status=$?
    if [ "$status" -ne 0 ]; then
        fail_test "CI gate policy accepts the checked-in workflow ($(tail -3 <<<"$output"))"
    else
        pass "CI gate policy accepts the checked-in workflow"
    fi

    REPO="$WORK/policy-pull-request"
    make_policy_repo "$REPO"
    python3 - "$REPO/.github/workflows/ci.yml" <<'PY'
import sys
path = sys.argv[1]
text = open(path, encoding="utf-8").read()
old = "on:\n  push:\n    branches: [main]\n  issue_comment:\n    types: [created]\n"
assert old in text
open(path, "w", encoding="utf-8").write(text.replace(old, old + "  pull_request:\n", 1))
PY
    expect_policy_fail "CI gate policy rejects a direct pull_request trigger" "$REPO" "direct pull_request trigger is forbidden"

    REPO="$WORK/policy-pull-request-flow-list"
    make_policy_repo "$REPO"
    python3 - "$REPO/.github/workflows/ci.yml" <<'PY'
import sys
path = sys.argv[1]
text = open(path, encoding="utf-8").read()
old = "on:\n  push:\n    branches: [main]\n  issue_comment:\n    types: [created]\n"
assert old in text
open(path, "w", encoding="utf-8").write(text.replace(old, "on: [push, pull_request]\n", 1))
PY
    expect_policy_fail "CI gate policy rejects flow-style on: [push, pull_request]" "$REPO" "direct pull_request trigger is forbidden"

    REPO="$WORK/policy-pull-request-flow-map"
    make_policy_repo "$REPO"
    python3 - "$REPO/.github/workflows/ci.yml" <<'PY'
import sys
path = sys.argv[1]
text = open(path, encoding="utf-8").read()
old = "on:\n  push:\n    branches: [main]\n  issue_comment:\n    types: [created]\n"
assert old in text
open(path, "w", encoding="utf-8").write(text.replace(old, "on: {push: {branches: [main]}, pull_request: {}}\n", 1))
PY
    expect_policy_fail "CI gate policy rejects flow-style on: {pull_request: ...}" "$REPO" "direct pull_request trigger is forbidden"

    REPO="$WORK/policy-trusted-label"
    make_policy_repo "$REPO"
    printf '# ci-trusted\n' >>"$REPO/.github/workflows/ci.yml"
    expect_policy_fail "CI gate policy rejects the ci-trusted label" "$REPO" "ci-trusted runner label is forbidden"

    REPO="$WORK/policy-hosted-gate"
    make_policy_repo "$REPO"
    python3 - "$REPO/.github/workflows/ci.yml" <<'PY'
import sys
path = sys.argv[1]
text = open(path, encoding="utf-8").read()
old = "  gate:\n    name: Validate CI approval\n    runs-on: [self-hosted, ci, x64]\n"
assert old in text
open(path, "w", encoding="utf-8").write(text.replace(old, "  gate:\n    name: Validate CI approval\n    runs-on: ubuntu-24.04\n", 1))
PY
    expect_policy_fail "CI gate policy rejects a GitHub-hosted gate" "$REPO" "gate must use self-hosted ephemeral workers"

    REPO="$WORK/policy-hosted-job"
    make_policy_repo "$REPO"
    python3 - "$REPO/.github/workflows/ci.yml" <<'PY'
import sys
path = sys.argv[1]
text = open(path, encoding="utf-8").read()
old = "  verify:\n    name: Verify client\n    needs: [gate, workflow-hygiene, proxy-paths]\n    runs-on: [self-hosted, ci, x64]\n"
assert old in text
open(path, "w", encoding="utf-8").write(text.replace(old, "  verify:\n    name: Verify client\n    needs: [gate, workflow-hygiene, proxy-paths]\n    runs-on: ubuntu-24.04\n", 1))
PY
    expect_policy_fail "CI gate policy rejects a GitHub-hosted downstream job" "$REPO" "job 'verify' must use self-hosted ephemeral workers"

    REPO="$WORK/policy-phase1-later-dep"
    make_policy_repo "$REPO"
    python3 - "$REPO/.github/workflows/ci.yml" <<'PY'
import sys
path = sys.argv[1]
text = open(path, encoding="utf-8").read()
old = "  workflow-hygiene:\n    name: Workflow and secret hygiene\n    needs: gate\n"
assert old in text
open(path, "w", encoding="utf-8").write(text.replace(old, "  workflow-hygiene:\n    name: Workflow and secret hygiene\n    needs: [gate, verify]\n", 1))
PY
    expect_policy_fail "CI gate policy rejects a phase 1 job with a later-phase dependency" "$REPO" "job 'workflow-hygiene' has wrong needs"

    REPO="$WORK/policy-phase2-missing-phase1"
    make_policy_repo "$REPO"
    python3 - "$REPO/.github/workflows/ci.yml" <<'PY'
import sys
path = sys.argv[1]
text = open(path, encoding="utf-8").read()
old = "  verify:\n    name: Verify client\n    needs: [gate, workflow-hygiene, proxy-paths]\n"
assert old in text
open(path, "w", encoding="utf-8").write(text.replace(old, "  verify:\n    name: Verify client\n    needs: [gate, proxy-paths]\n", 1))
PY
    expect_policy_fail "CI gate policy rejects a phase 2 job missing a phase 1 prerequisite" "$REPO" "job 'verify' has wrong needs"

    REPO="$WORK/policy-phase3-missing-phase2"
    make_policy_repo "$REPO"
    python3 - "$REPO/.github/workflows/ci.yml" <<'PY'
import sys
path = sys.argv[1]
text = open(path, encoding="utf-8").read()
old = "  rust-main:\n    name: Verify main Cottage Rust crate\n    needs: [gate, workflow-hygiene, proxy-paths, verify, client-rust, build-agent-linux]\n"
assert old in text
open(path, "w", encoding="utf-8").write(text.replace(old, "  rust-main:\n    name: Verify main Cottage Rust crate\n    needs: [gate, workflow-hygiene, proxy-paths, verify, build-agent-linux]\n", 1))
PY
    expect_policy_fail "CI gate policy rejects a phase 3 job missing a phase 2 prerequisite" "$REPO" "job 'rust-main' has wrong needs"

    REPO="$WORK/policy-unknown-job"
    make_policy_repo "$REPO"
    printf '  mystery-job:\n    runs-on: [self-hosted, ci, x64]\n    needs: [gate]\n' >>"$REPO/.github/workflows/ci.yml"
    expect_policy_fail "CI gate policy rejects an unknown job in the workflow" "$REPO" "unknown job 'mystery-job'"

    REPO="$WORK/policy-secrets"
    make_policy_repo "$REPO"
    printf '%s\n' "# \${{ secrets.ANY_TOKEN }}" >>"$REPO/.github/workflows/ci.yml"
    expect_policy_fail "CI gate policy rejects repository secrets" "$REPO" "repository secrets are forbidden"

    REPO="$WORK/policy-checkout-ref"
    make_policy_repo "$REPO"
    python3 - "$REPO/.github/workflows/ci.yml" <<'PY'
import sys
path = sys.argv[1]
text = open(path, encoding="utf-8").read()
text = text.replace("          ref: ${{ needs.gate.outputs.sha }}\n", "", 1)
open(path, "w", encoding="utf-8").write(text)
PY
    expect_policy_fail "CI gate policy rejects an unpinned checkout ref" "$REPO" "must check out the validated SHA"

    REPO="$WORK/policy-malformed"
    make_policy_repo "$REPO"
    python3 - "$REPO/.github/workflows/ci.yml" <<'PY'
import sys
path = sys.argv[1]
text = open(path, encoding="utf-8").read()
text = text.replace('r"/ci(?: ([0-9a-f]{40}))?"', 'r"/ci(?: ([0-9a-f]{40}))?.*"', 1)
open(path, "w", encoding="utf-8").write(text)
PY
    expect_policy_fail "CI gate policy exercises malformed /ci rejection" "$REPO" "missing required check"

    REPO="$WORK/policy-non-admin"
    make_policy_repo "$REPO"
    python3 - "$REPO/.github/workflows/ci.yml" <<'PY'
import sys
path = sys.argv[1]
text = open(path, encoding="utf-8").read()
text = text.replace("if login.strip().lower() not in allowed:", "if False:", 1)
open(path, "w", encoding="utf-8").write(text)
PY
    expect_policy_fail "CI gate policy exercises non-admin rejection" "$REPO" "non-admin comment rejected"

    # Malformed /ci rejection when the literal pattern is loosened without
    # touching the static check text: mutate a copy after the static needle.
    REPO="$WORK/policy-malformed-behavior"
    make_policy_repo "$REPO"
    python3 - "$REPO/.github/workflows/ci.yml" <<'PY'
import sys
path = sys.argv[1]
text = open(path, encoding="utf-8").read()
needle = 'match = re.fullmatch(r"/ci(?: ([0-9a-f]{40}))?", body)'
replacement = 'match = re.fullmatch(r"/ci(?: ([0-9a-f]{40}))?.*", body)'
assert needle in text
open(path, "w", encoding="utf-8").write(text.replace(needle, replacement, 1))
PY
    expect_policy_fail "CI gate policy rejects permissive /ci parsing" "$REPO" "malformed body with extra text rejected"
else
    pass "CI gate policy fixtures (python3 unavailable on host)"
fi

if [ "$failed" -ne 0 ]; then
    printf '%d security scan test(s) failed, %d passed\n' "$failed" "$passed" >&2
    exit 1
fi
printf 'ok: %d security scan fixture tests passed\n' "$passed"
